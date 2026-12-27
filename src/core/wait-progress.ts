/**
 * 「正在连接/添加后端」这段时间的可视化（纯函数，好测）。
 *
 * 背景：首次添加远端后端时，`addBackend()` 要先把后端实例建起来 —— 拉远端树、
 * 预载内容，几百个文件在冷缓存 + 移动网络下几十秒很正常。这段时间里界面上
 * 只有一句「连接中...」，用户分不清「在跑」还是「卡死」。
 *
 * 事实来源只有一个：`group.getBackendSyncStates()` 里该后端的 `progress`
 * （zen-fs-config 的 recordBackendProgress 在每次阶段推进/每下完一个文件时写）。
 * 所以：
 *  - 有 `progress` 就报真实阶段与 N/M；
 *  - 没有 `progress`（还没开始、或老版本库不报）就什么都不编，只说在等；
 *  - 「多久没动静」按库里同一个口径说话（无进展 60s 才判失败），不自己提前宣布失败。
 */
import type { BackendSyncState } from 'zen-fs-config';

/** 与 zen-fs-config 的 DEFAULT_IDLE_TIMEOUT_MS 一致：连续这么久没进展才判失败。 */
export const IDLE_TIMEOUT_MS = 60_000;
/** 超过这么久没新进展，界面上要明说「没有新进展」，但不说失败。 */
export const STALL_HINT_MS = 15_000;

export interface WaitSnapshot {
  /** 'creating' 建实例中 / 'pairing' 已建对（首轮同步）/ 'error' 失败 */
  stage: 'creating' | 'pairing' | 'error';
  /** 「预载内容 12/340」「拉取远端树」这类阶段文案；没有进展时为空串 */
  label: string;
  /** 0~1；没有 total 时为 null（不伪造） */
  ratio: number | null;
  /** 距最后一次进展的毫秒数（没有进展时等于已等待时长，由调用方传入） */
  idleMs: number;
  /** 是否要提示「已 Ns 没有新进展」 */
  stalled: boolean;
  error?: string;
}

/** 把 zen-fs-config 的 BackendProgress 翻成一句人话（不依赖库版本，老库也能用）。 */
export function describeBackendPhase(info?: { phase?: string; done?: number; total?: number; detail?: string } | null): string {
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
    // 实例已建好、同步对也在：接下来是首轮同步，进度由 syncProgress 给，不在这里报。
    return { stage: 'pairing', label: '', ratio: null, idleMs: 0, stalled: false };
  }
  const p = st.progress;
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
  };
}

function secs(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${s}s`;
}

/**
 * 一行给用户看的等待说明。
 * @param elapsedMs 从点下「连接」到现在
 * @param snap      最近一次快照（可能是 null：还没任何进展）
 */
export function formatWaitLine(snap: WaitSnapshot | null, elapsedMs: number): string {
  if (snap?.stage === 'error') return `创建失败：${snap.error ?? '未知错误'}`;
  if (snap?.stage === 'pairing') return `后端已连上，正在做首轮同步 · 已等待 ${secs(elapsedMs)}`;
  if (!snap || !snap.label) {
    // 没有阶段信息：只说等了多久，不编阶段、不编百分比。
    return `正在建立后端连接 · 已等待 ${secs(elapsedMs)}`;
  }
  const parts = [snap.label, `已等待 ${secs(elapsedMs)}`];
  if (snap.stalled) {
    parts.push(`已 ${secs(snap.idleMs)} 没有新进展（${Math.round(IDLE_TIMEOUT_MS / 1000)}s 无进展才判断失败）`);
  }
  return parts.join(' · ');
}
