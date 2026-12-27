/**
 * 「正在连接/添加后端」这段时间的可视化（纯函数，好测）。
 *
 * 背景：首次添加远端后端时，`addBackend()` 要先把后端实例建起来 —— 拉远端树、
 * 预载内容 —— 然后还会**等首轮同步跑完**（`syncMetaToReplicas()` → `flush()`）。
 * 这一整段在冷缓存 + 移动网络下可以是几十秒，上千文件的仓库更久。这段时间里
 * 界面上只有一句「连接中...」，用户分不清「在跑」还是「卡死」，也不知道
 * 到底还剩多少。
 *
 * 事实来源只有两个字段（都在 `getBackendSyncStates()` 里，属于该后端自己）：
 *  - `progress`     建实例阶段：读本地缓存 / 拉取远端树 / 预载 N/M；
 *  - `syncProgress` 首轮同步阶段：detect（比对清单）/ apply（逐条目 N/M）/ hook。
 *
 * 所以：
 *  - 有哪个就报哪个的真实数字，两个都没有就什么都不编，只说在等；
 *  - 「多久没动静」按库里同一个口径说话（无进展 60s 才判失败），不自己提前宣布失败；
 *  - 速率/预计剩余只在有两次以上采样、而且确实推进过时才给。
 */
import type { BackendSyncState } from 'zen-fs-config';

/** 与 zen-fs-config 的 DEFAULT_IDLE_TIMEOUT_MS 一致：连续这么久没进展才判失败。 */
export const IDLE_TIMEOUT_MS = 60_000;
/** 超过这么久没新进展，界面上要明说「没有新进展」，但不说失败。 */
export const STALL_HINT_MS = 15_000;
/** 速率/预计剩余的采样窗口：太旧的速度不代表现在的远端。 */
export const PACE_WINDOW_MS = 30_000;

export interface WaitSnapshot {
  /** 'creating' 建实例中 / 'pairing' 已建对（首轮同步）/ 'error' 失败 */
  stage: 'creating' | 'pairing' | 'error';
  /** 「预载内容 12/340」「同步 37/210 文件」这类阶段文案；没有进展时为空串 */
  label: string;
  /** 0~1；没有 total 时为 null（不伪造） */
  ratio: number | null;
  /** 距最后一次进展的毫秒数（没有进展时为 0） */
  idleMs: number;
  /** 是否要提示「已 Ns 没有新条进展」 */
  stalled: boolean;
  /** 同步阶段当前正在处理的条目（相对路径），没有就是空串 */
  currentPath?: string;
  /** 这一阶段是否「本来就不会有新事件」（detect 走树时不发条目进度） */
  quietPhase?: boolean;
  /** 已处理条目数 / 总数（拿不到就是 undefined），给速率与 ETA 用 */
  done?: number;
  total?: number;
  error?: string;
}

interface BackendProgressLike {
  phase?: string;
  done?: number;
  total?: number;
  detail?: string;
  at?: number;
}

interface SyncProgressLike {
  phase?: string;
  processed?: number;
  total?: number;
  currentPath?: string;
  at?: number;
}

/** 把 zen-fs-config 的 BackendProgress 翻成一句人话（不依赖库版本，老库也能用）。 */
export function describeBackendPhase(info?: BackendProgressLike | null): string {
  if (!info) return '';
  if (info.detail) return info.detail;
  switch (info.phase) {
    case 'cache':
      return '读本地缓存';
    case 'tree':
      return '拉取远端树';
    case 'preload': {
      const done = info.done ?? 0;
      const total = info.total ?? 0;
      return total > 0 ? `预载内容 ${done}/${total}` : `预载内容 ${done}`;
    }
    default:
      return '推进中';
  }
}

/**
 * 把这一轮同步的进度翻成人话。
 *
 * detect 阶段是「走两端目录树比清单」，zen-fs-sync 刻意不按条目发事件
 * （processed 恒为 0），所以这里如实说明「不报条目数」，而不是显示 0/0。
 */
export function describeSyncPhase(info?: SyncProgressLike | null): string {
  if (!info) return '';
  const processed = info.processed ?? 0;
  const total = info.total;
  switch (info.phase) {
    case 'detect':
      return '比对两端清单（这一阶段不报条目数）';
    case 'apply':
      return typeof total === 'number' && total > 0
        ? `同步 ${processed}/${total} 文件`
        : `已处理 ${processed} 个条目`;
    case 'hook':
      return '收尾：墓碑与确认';
    default:
      return `已处理 ${processed} 个条目`;
  }
}

/**
 * 读一次「这个后端现在在干什么」。
 * 返回 null 表示后端状态表里还没有它（连描述符都没落地）——调用方只说「在等」。
 */
export function readWaitSnapshot(
  states: Map<string, BackendSyncState> | undefined,
  backendId: string,
  now: number = Date.now(),
): WaitSnapshot | null {
  const st = states?.get(backendId);
  if (!st) return null;
  if (st.error) {
    return { stage: 'error', label: '', ratio: null, idleMs: 0, stalled: false, error: st.error.message };
  }
  if (st.pairId) {
    // 实例已建好、同步对也在：接下来是首轮同步，进度看 syncProgress。
    const sp = st.syncProgress as SyncProgressLike | undefined;
    if (!sp) {
      return { stage: 'pairing', label: '', ratio: null, idleMs: 0, stalled: false };
    }
    const total = typeof sp.total === 'number' && sp.total > 0 ? sp.total : undefined;
    const processed = typeof sp.processed === 'number' ? sp.processed : 0;
    const idleMs = typeof sp.at === 'number' ? Math.max(0, now - sp.at) : 0;
    const quiet = sp.phase === 'detect';
    return {
      stage: 'pairing',
      label: describeSyncPhase(sp),
      ratio: total !== undefined ? Math.min(1, Math.max(0, processed / total)) : null,
      idleMs,
      // detect 阶段本来就一条事件都不发，不能算「卡住」。
      stalled: !quiet && idleMs >= STALL_HINT_MS,
      currentPath: sp.currentPath ?? '',
      quietPhase: quiet,
      done: processed,
      total,
    };
  }
  const p = st.progress as BackendProgressLike | undefined;
  if (!p) {
    return { stage: 'creating', label: '', ratio: null, idleMs: 0, stalled: false };
  }
  const total = typeof p.total === 'number' && p.total > 0 ? p.total : undefined;
  const done = typeof p.done === 'number' ? p.done : undefined;
  const idleMs = typeof p.at === 'number' ? Math.max(0, now - p.at) : 0;
  return {
    stage: 'creating',
    label: describeBackendPhase(p),
    ratio: total && done !== undefined ? Math.min(1, Math.max(0, done / total)) : null,
    idleMs,
    stalled: idleMs >= STALL_HINT_MS,
    done,
    total,
  };
}

/** 一秒不差地读：`45s` / `3m20s` / `1h02m`。上千秒的等待必须看得懂。 */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return s === 0 ? `${m}m` : `${m}m${s}s`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${h}h${String(mm).padStart(2, '0')}m`;
}

/**
 * 速率与预计剩余：只认滑动窗口里的首次/末次「真的推进了」的采样。
 *
 * 刻意不用瞬时速度：同步是「读一个、写一个」的串行节奏，瞬时速度会在 0 和很大
 * 之间乱跳；用窗口内的平均值更不会骗人。样本不够或没有推进就返回 null。
 */
export class PaceTracker {
  private samples: { done: number; at: number }[] = [];

  reset(): void {
    this.samples = [];
  }

  /** 记一次采样；`done` 必须是「已处理条目数」这种单调量。 */
  push(done: number, at: number): void {
    if (!Number.isFinite(done) || !Number.isFinite(at)) return;
    const last = this.samples[this.samples.length - 1];
    if (last && last.done === done) return; // 同一个数字重复上报不算新样本
    this.samples.push({ done, at });
    while (this.samples.length > 2 && at - this.samples[0].at > PACE_WINDOW_MS) {
      this.samples.shift();
    }
  }

  /** 条/秒；窗口内没有推进时返回 null。 */
  perSecond(): number | null {
    if (this.samples.length < 2) return null;
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    const dt = last.at - first.at;
    const dn = last.done - first.done;
    if (dt <= 0 || dn <= 0) return null;
    return dn / (dt / 1000);
  }

  /** 预计剩余毫秒；速率未知、也没有总数时返回 null。 */
  etaMs(done: number, total?: number): number | null {
    if (typeof total !== 'number' || total <= 0) return null;
    const rate = this.perSecond();
    if (!rate || rate <= 0) return null;
    const left = total - done;
    if (left <= 0) return 0;
    return (left / rate) * 1000;
  }
}

/** 速率/剩余的中文短句；给不出来就给空串（宁可不显示，也不编）。 */
export function formatPace(perSecond: number | null, etaMs: number | null): string {
  if (!perSecond || perSecond <= 0) return '';
  const rate = perSecond >= 1 ? `${perSecond.toFixed(1)} 个/秒` : `${(perSecond * 60).toFixed(0)} 个/分`;
  if (etaMs === null || etaMs <= 0) return `约 ${rate}`;
  return `约 ${rate}，预计还需 ${formatDuration(etaMs)}`;
}

/**
 * 一行给用户看的等待说明。
 * @param elapsedMs 从点下「连接」到现在
 * @param snap      最近一次快照（可能是 null：还没任何进展）
 * @param pace      速率/ETA 文案（可选，没有就只说阶段与已等待）
 */
export function formatWaitLine(
  snap: WaitSnapshot | null,
  elapsedMs: number,
  pace?: string,
): string {
  if (snap?.stage === 'error') return `创建失败：${snap.error ?? '未知错误'}`;
  const waited = `已等待 ${formatDuration(elapsedMs)}`;
  if (snap?.stage === 'pairing') {
    if (!snap.label) return `后端已连上，正在首轮同步 · ${waited}`;
    const parts = [snap.label];
    if (pace) parts.push(pace);
    if (snap.currentPath) parts.push(`正在处理 ${snap.currentPath}`);
    parts.push(waited);
    if (snap.stalled) {
      parts.push(`已 ${formatDuration(snap.idleMs)} 没有新条目（${Math.round(IDLE_TIMEOUT_MS / 1000)}s 无进展才判断失败）`);
    }
    return parts.join(' · ');
  }
  if (!snap || !snap.label) {
    // 没有阶段信息：只说等了多久，不编阶段、不编百分比。
    return `正在建立后端连接 · ${waited}`;
  }
  const parts = [snap.label, waited];
  if (snap.stalled) {
    parts.push(`已 ${formatDuration(snap.idleMs)} 没有新进展（${Math.round(IDLE_TIMEOUT_MS / 1000)}s 无进展才判断失败）`);
  }
  return parts.join(' · ');
}
