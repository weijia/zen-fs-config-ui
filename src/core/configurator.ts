/**
 * SyncGroupConfiguratorCore — the framework-agnostic heart of the widget.
 *
 * Manages state, talks to zen-fs-config, and renders DOM into the given
 * container. Used by both the Web Component and the React wrapper.
 */
import type {
  IConfigRepo,
  AppDataGroup,
  BackendDescriptor,
  AppDataGroupDescriptor,
  BackendSyncState,
  SyncPairStatus,
  BackendConflictInfo,
  ConnectResult,
} from 'zen-fs-config';
import { localPrimaryType, dataGroupLocalStoreName, deleteDataGroupLocalStore } from 'zen-fs-config';
import {
  LOCAL_PRIMARY_BADGE_TEXT,
  LOCAL_PRIMARY_BADGE_TITLE,
  LOCAL_PRIMARY_STORE_TITLE,
  LOCAL_BACKEND_TYPES as LOCAL_PRIMARY_LOCAL_TYPES,
  localPrimaryTypeLabel,
} from './local-primary-labels.js';
import type {
  CoreProps,
  GroupMode,
  CoreEventName,
  CoreEventMap,
  CoreEventListener,
  BackendMetadata,
  BackendInfo,
} from '../types.js';
import {
  connectGroup,
  getConfigBackends,
  addConfigBackend,
  removeConfigBackend,
  retryConfigBackend,
  supportsBackendRetry,
  setConfigBackendPaused,
  getDataGroups,
  getAppDataGroup,
  addDataBackend,
  removeDataBackend,
  retryDataBackend,
  setDataBackendPaused,
  createDataGroup,
  removeAppDataGroupBackend,
  addAppDataGroupBackend,
  removeAppDataGroup,
  listDataBackends,
  getBackendMetadataList,
  detectLegacyAppDataGroup,
  migrateLegacyAppDataGroup,
  getConfigGroupDescriptor,
  updateConfigGroupName,
  updateDataGroupName,
  replaceConfigBackend,
  replaceDataGroupBackend,
  clearLocalSyncConfig,
  getBackendConflicts,
  resolveBackendConflict,
  getIdentityCandidates,
  isIdentityUnsettled,
  setGroupInstanceId,
  type ConflictCapableHandle,
  type IdentityCandidateInfo,
  type SetGroupInstanceIdOutcome,
  type LegacyAppDataGroupMatch,
} from './api.js';
import { validateGroupName, GROUP_NAME_MAX_LENGTH } from './group-name.js';
import { describeLocalStoreDeletion, localStoreDeleteHintText } from './data-group-removal.js';
import { el, on, clear } from './render.js';
import { STYLES } from './styles.js';
import { openBackendForm, type SubmitUi } from './views/backend-form.js';
import {
  PaceTracker,
  formatPace,
  formatWaitLine,
  readWaitSnapshot,
  type WaitSnapshot,
} from './wait-progress.js';
import { openInitConfirm } from './views/init-confirm.js';
import { serializeBackend } from './config-string.js';
import {
  wrapConnectionAsAppRepo,
  getUiConnection,
  requireV2Api,
  type AppRepoLike,
  type UiConnection,
} from './v2-api.js';

/** UI version — injected by tsup from package.json at build time. */
declare const __APP_VERSION__: string;

/**
 * 「本地存储」类后端：某台设备上的数据本体/缓存，不能当副本加进组里。
 * 集合定义放在 local-primary-labels（含 IndexedDBPath，见那里的注释）。
 */
const LOCAL_BACKEND_TYPES = LOCAL_PRIMARY_LOCAL_TYPES;

const STORAGE_KEY = 'zenfs-config-ui:backend';

/** How often the per-group status lines are re-read from the live group. */
const STATUS_REFRESH_MS = 2000;

/** Format a timestamp as `hh:mm:ss` (local time, 24h). */
function fmtClock(ts?: number): string {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return '—';
  }
}

/**
 * Aggregate a group's sync-pair statuses into one compact line:
 * `同步对 N（监听 M） · 空闲/同步中 · 最近检查 hh:mm:ss · 累计 K 次 · 上轮 +a ~b -c skip:d · 冲突 n`.
 *
 * `lastError` is returned separately so the main line stays stable; it is a
 * sticky per-pair record (zen-fs-sync >= 0.4.17) and is not cleared by a
 * clean sync.
 */
export function formatSyncStatuses(statuses: Map<string, SyncPairStatus>): {
  text: string;
  error?: { message: string; timestamp: number };
} {
  if (statuses.size === 0) {
    return { text: '同步对 0 · 无可用远端后端（仅本地）' };
  }
  let syncing = false;
  let syncingPairs = 0;
  let bestProgress: { processed: number; total?: number; phase?: string; currentPath?: string } | undefined;
  let bestRatio = -1;
  let watching = 0;
  let lastCheck = 0;
  let totalSyncs = 0;
  let created = 0;
  let updated = 0;
  let deleted = 0;
  let skipped = 0;
  let conflicts = 0;
  let lastError: { message: string; timestamp: number } | undefined;
  for (const st of statuses.values()) {
    if (String(st.state) === 'syncing') {
      syncing = true;
      syncingPairs += 1;
      // 多个后端同时同步时取进度最靠后的那个：平均数会让数字来回跳。
      const p = st.progress;
      if (p && typeof p.processed === 'number') {
        const ratio = typeof p.total === 'number' && p.total > 0 ? p.processed / p.total : -1;
        if (ratio >= bestRatio) {
          bestRatio = ratio;
          bestProgress = {
            processed: p.processed,
            total: typeof p.total === 'number' ? p.total : undefined,
            phase: p.phase,
            currentPath: p.currentPath,
          };
        }
      }
    }
    if (st.watching) watching += 1;
    if (st.lastCheckTime) lastCheck = Math.max(lastCheck, st.lastCheckTime);
    totalSyncs += st.totalSyncs || 0;
    const r = st.lastResult;
    if (r) {
      lastCheck = Math.max(lastCheck, r.timestamp || 0);
      created += r.filesCreated || 0;
      updated += r.filesUpdated || 0;
      deleted += r.filesDeleted || 0;
      skipped += r.filesSkipped || 0;
      conflicts += (r.conflicts || []).length;
    }
    if (st.lastError) lastError = st.lastError;
  }
  // 同步态一行说清三件事：几个后端在跑、跑到第几个文件、正在处理哪个文件。
  let syncState = syncing ? '同步中' : '空闲';
  if (syncing) {
    if (syncingPairs > 1) syncState += ` ${syncingPairs} 个后端`;
    if (bestProgress) {
      const total = bestProgress.total;
      if (bestProgress.phase === 'detect') {
        // 走树比清单时库侧不按条目发事件，这里如实说，不显示 0/0。
        syncState += ' 比对两端清单';
      } else if (typeof total === 'number' && total > 0) {
        syncState += ` ${bestProgress.processed}/${total} 文件`;
        if (bestProgress.phase === 'hook') syncState += '（收尾）';
      } else {
        syncState += ` 已处理 ${bestProgress.processed} 个条目`;
      }
      if (bestProgress.currentPath) {
        syncState += `（现在处理 ${shortenPath(bestProgress.currentPath)}）`;
      }
    }
  }
  const text = [
    `同步对 ${statuses.size}（监听 ${watching}）`,
    syncState,
    `最近检查 ${fmtClock(lastCheck)}`,
    `累计 ${totalSyncs} 次`,
    `上轮 +${created} ~${updated} -${deleted} skip:${skipped}`,
    `冲突 ${conflicts}`,
  ].join(' · ');
  return { text, error: lastError };
}

/** 单个后端的同步进度徽标文案；拿不到总数时只报已处理数，不编百分比。 */
export function formatBackendSyncProgress(p: {
  processed: number;
  total?: number;
  phase?: string;
  currentPath?: string;
}): string {
  // detect 阶段库侧不按条目发事件（processed 恒为 0），报 0/0 只会像卡住。
  if (p.phase === 'detect') return '⟳ 比对清单';
  if (p.phase === 'hook') return '⟳ 收尾';
  if (typeof p.total === 'number' && p.total > 0) {
    return `⟳ ${p.processed}/${p.total} 文件`;
  }
  return `⟳ 已处理 ${p.processed}`;
}

/** 首轮同步（元数据落地）的状态形状；旧版本库没有这个字段。 */
interface FirstSyncLike {
  state: 'pending' | 'done' | 'error';
  startedAt?: number;
  finishedAt?: number;
  message?: string;
}

/**
 * 首轮同步在单个后端行上的徽标。
 *
 * zen-fs-config ≥ 0.14 的 `addBackend()` 立刻返回，首轮同步在后台跑，所以
 * 「刚加好后端」这段时间必须有个地方说明「它还在落地」，否则用户会以为没反应。
 * `done` 不占位：那本来就是常态，不该长期挂个徽标。
 */
export function formatFirstSyncBadge(
  firstSync?: FirstSyncLike | null,
  syncProgress?: { processed: number; total?: number; phase?: string; currentPath?: string } | null,
): { text: string; title: string; kind: 'syncing' | 'error' } | null {
  if (!firstSync || firstSync.state === 'done') return null;
  if (firstSync.state === 'error') {
    return {
      text: '⚠ 首轮同步失败',
      title: `元数据没落地：${firstSync.message ?? '未知原因'}（同步对仍在，之后照常轮询）`,
      kind: 'error',
    };
  }
  if (syncProgress) {
    return {
      text: formatBackendSyncProgress(syncProgress),
      title: syncProgress.currentPath ? `正在处理 ${syncProgress.currentPath}` : '这一轮正在同步的文件数',
      kind: 'syncing',
    };
  }
  return {
    text: '⏳ 首轮同步中',
    title: '首次同步在后台跑；组信息那行会显示最近进展',
    kind: 'syncing',
  };
}

/** 首轮同步失败的后端（后端本身还在，只是元数据没落地）。 */
export function collectFirstSyncFailures(
  states?: Map<string, BackendSyncState> | null,
): FailedBackend[] {
  if (!states) return [];
  const failed: FailedBackend[] = [];
  for (const state of states.values()) {
    const fs = (state as BackendSyncState & { firstSync?: FirstSyncLike }).firstSync;
    if (fs?.state === 'error') {
      failed.push({ id: state.backendId, message: fs.message ?? '首轮同步失败' });
    }
  }
  return failed;
}

/** 一个组内置本地主存储的库名（浏览器里就是 IndexedDB 库名）。 */
export function localStoreNameFor(kind: 'config' | 'data', appId: string, groupId: string): string {
  // 配置组的库与数据组不同前缀；`default` 数据组沿用旧库名（没有 -<id> 后缀）——
  // 这是迁移兼容，写错就会让人以为「本地数据丢了」。
  return kind === 'config'
    ? `zen-fs-config-config-${appId}`
    : dataGroupLocalStoreName(appId, groupId || 'default');
}

/** 长路径压成「…/末两级」，够认出在处理什么，又不把一行撑爆。 */export function shortenPath(path: string, max = 32): string {
  if (!path) return '';
  const parts = path.split('/').filter(Boolean);
  const tail = parts.length > 2 ? parts.slice(-2).join('/') : parts.join('/');
  const shown = tail || path;
  return shown.length > max ? `…${shown.slice(-(max - 1))}` : shown;
}

/** One backend that could not be connected, so it has no sync pair. */
export interface FailedBackend {
  id: string;
  message: string;
}

/**
 * Config-sync repo augmented with the per-backend state API. It exists on
 * newer zen-fs-config releases; the optional call keeps this UI working with
 * cores that only expose `getSyncStatuses()`.
 */
type RepoWithBackendSyncState = IConfigRepo & {
  getBackendSyncStates?(): Map<string, BackendSyncState>;
};

/**
 * Collect descriptors that failed to connect. They have no sync pair, so
 * `getSyncStatuses()` alone would understate the backends a card lists.
 */
export function collectFailedBackends(
  states?: Map<string, BackendSyncState> | null,
): FailedBackend[] {
  if (!states) return [];
  const failed: FailedBackend[] = [];
  for (const state of states.values()) {
    if (state.error) {
      failed.push({ id: state.backendId, message: state.error.message });
    }
  }
  return failed;
}

/** 库侧 `BackendSyncState.progress` 的形状（旧版本库里没有这个字段）。 */
interface BackendProgressLike {
  phase?: string;
  done?: number;
  total?: number;
  detail?: string;
  at?: number;
}

/** 库侧 `BackendSyncState.syncProgress` 的形状（zen-fs-sync ≥ 0.4.25 才有）。 */
interface SyncProgressLike {
  processed?: number;
  total?: number;
  phase?: string;
  currentPath?: string;
  at?: number;
}

function describeBackendProgress(p: BackendProgressLike): string {
  if (p.detail) return p.detail;
  switch (p.phase) {
    case 'cache':
      return '读本地缓存';
    case 'tree':
      return '拉取远端树';
    case 'preload': {
      const done = p.done ?? 0;
      const total = p.total ?? 0;
      return total > 0 ? `预载内容 ${done}/${total}` : `预载内容 ${done}`;
    }
    default:
      return '推进中';
  }
}

/** 超过这个时长没刷新的进度不再显示（这一段已经结束或已停摆）。 */
const PROGRESS_STALE_MS = 30_000;

/**
 * 把各后端最近一次建实例进展汇成一行文案：「Gitee 预载内容 318/532」。
 *
 * 判死口径在库里（连续 1 分钟没有进展才失败），这里只负责把「还在动」这件事
 * 显示出来 —— 手机上一个要预载几百个文件的仓库跑几分钟是正常的。
 */
export function formatBackendProgress(
  states: Map<string, BackendSyncState> | undefined,
): string | undefined {
  if (!states) return undefined;
  const now = Date.now();
  let best: { text: string; at: number } | undefined;
  const consider = (at: number | undefined, text: string): void => {
    if (typeof at !== 'number') return;
    // 首轮同步失败不是「进行中」，由徽标和状态行明细单独说
    if (now - at > PROGRESS_STALE_MS) return;
    if (!best || at > best.at) best = { text, at };
  };
  for (const state of states.values()) {
    // ① 建实例阶段：读缓存 / 拉远端树 / 预载内容
    const p = (state as BackendSyncState & { progress?: BackendProgressLike }).progress;
    if (p) consider(p.at, `${state.backendId} ${describeBackendProgress(p)}`);
    // ② 首轮同步阶段（zen-fs-config ≥ 0.14 在后台跑）：比对清单 / 逐条目 N/M
    const sp = (state as BackendSyncState & { syncProgress?: SyncProgressLike }).syncProgress;
    if (sp) {
      consider(sp.at, `${state.backendId} 首轮同步 · ${formatBackendSyncProgress({
        processed: sp.processed ?? 0,
        total: sp.total,
        phase: sp.phase,
        currentPath: sp.currentPath,
      })}`);
    } else {
      // ③ 连 syncProgress 都还没有的 pending：如实说「在跑、已经多久」
      const fs = (state as BackendSyncState & { firstSync?: FirstSyncLike }).firstSync;
      if (fs?.state === 'pending') {
        const secs = Math.max(0, Math.round((now - (fs.startedAt ?? now)) / 1000));
        consider(now, `${state.backendId} 首轮同步中 · 已 ${secs}s`);
      }
    }
  }
  return best?.text;
}

export interface GroupStatusSnapshot {
  statuses: Map<string, SyncPairStatus>;
  failed: FailedBackend[];
  /** 后台建对尚未完成：UI 不能把「0 个同步对」当成「没有远端」。 */
  pending?: boolean;
  /** 建对结束后的结果摘要（就绪/跳过/失败计数，或后台异常）。 */
  replicaNote?: string;
  /**
   * 建实例期间的最近一次进展，例如「Gitee 预载 318/532」。
   *
   * 有进度说明远端**还在推进**（手机冷缓存下载整仓库要几分钟），不要显示成卡住。
   */
  progressNote?: string;
}

/** `connect()` 结果里 defer 模式的副本就绪回执（库侧类型：ReplicaSetupSummary）。 */
export interface ReplicaSetupSummaryLike {
  ready: string[];
  skipped: { backendId: string; reason: string }[];
  failed: { backendId: string; error: unknown }[];
}

/** 一个因「归属别的同步组」被跳过的后端（组类型不匹配 / instanceId 不一致）。 */
export interface SkippedBackend {
  backendId: string;
  reason: string;
}

/**
 * Everything one group card needs, regardless of whether it is the config
 * group or a data group. `kind` only switches the card's own sections (local
 * primary row, legacy notice, delete-group action) — the status line, name
 * editor and backend rows are shared.
 */
interface GroupCardSpec {
  kind: 'config' | 'data';
  /** Stable identifier: `config` for the config group, the data group id otherwise. */
  id: string;
  name: string | null;
  backends: BackendDescriptor[];
  /** Status reader; must never instantiate a group. */
  read: () => GroupStatusSnapshot | null;
  /** Same per-backend state used to label individual failed backend rows. */
  readStates?: () => Map<string, BackendSyncState> | undefined;
  /** Reason shown when the group has no live instance in this session. */
  unavailable?: string;
  /**
   * 因归属别的同步组（kind / id / instanceId 不一致）而被跳过的后端。
   * 有内容时卡片会渲染「同步边界冲突」块：两侧身份全部展示 + 可执行的对齐动作。
   */
  readConflicts?: () => BackendConflictInfo[];
  /** 冲突解决动作需要拿到本组当前的句柄。 */
  readHandle?: () => ConflictCapableHandle | null;
  /** The config group renders the implicit local primary as a read-only row. */
  showLocalPrimary?: boolean;
  onAddBackend: () => void;
  onRemoveBackend?: (backendId: string) => void;
  onEditBackend?: (backend: BackendDescriptor) => void;
  /** 暂停 / 恢复某个后端在**本机**的同步（第二个参数是目标状态）。 */
  onPauseBackend?: (backendId: string, paused: boolean) => void;
  /**
   * 给「有描述符、但没有同步对」的后端再推一次连接（库层 `retryBackend`）。
   * 建对是一次性动作，失败后不会自己重试——按钮是那条唯一的恢复路径。
   * 旧版库没这个能力时不传，卡片上也不显示按钮。
   */
  onRetryBackend?: (backendId: string) => void;
  /**
   * 删除整组。`deleteLocalStore` 由卡片上的勾选项给出（默认 false）：
   * 组描述符删掉后本机库会变成孤儿库，用户明确勾选时才连本机数据一起删。
   */
  onRemoveGroup?: (options: { deleteLocalStore: boolean }) => void;
  /** Config-specific block (e.g. legacy group migration) appended to the card. */
  configExtras?: () => HTMLElement | null;
}

/** Suffix shown on the status line when some descriptors have no pair. */
export function formatBackendFailureSummary(failed: FailedBackend[]): string {
  return failed.length === 0 ? '' : ` · ${failed.length} 个后端未建立同步对`;
}

/** 后台建对结果的一行摘要；没有结果（未开 defer / 尚未结束）时返回 undefined。 */
export function formatReplicaSetupNote(
  summary: ReplicaSetupSummaryLike | null,
  error: string | null,
): string | undefined {
  if (error) return `后台建对失败 · ${error.slice(0, 160)}`;
  if (!summary) return undefined;
  const parts = [`后台建对 就绪 ${summary.ready.length}`];
  if (summary.skipped.length > 0) {
    const reasons = summary.skipped
      .map((s) => `${s.backendId}: ${String(s.reason).slice(0, 100)}`)
      .join('；');
    parts.push(`跳过 ${summary.skipped.length}（${reasons}）`);
  }
  if (summary.failed.length > 0) {
    parts.push(`失败 ${summary.failed.length}（${summary.failed.map((f) => f.backendId).join('、')}）`);
  }
  return parts.join(' · ');
}

/** instanceId 太长，展示时保留前 8 位（完整值放在 title 里）。 */
export function shortInstanceId(instanceId: string | undefined): string {
  if (!instanceId) return '（无）';
  return instanceId.length > 8 ? `${instanceId.slice(0, 8)}…` : instanceId;
}

/** 一侧身份的可读串：kind · id · instanceId（实例 ID 给全值，便于跨环境核对）。 */
export function formatIdentity(
  identity: { kind?: string; id?: string; instanceId?: string } | null | undefined,
): string {
  if (!identity) return '（读不到 group.json）';
  const parts = [
    `kind=${identity.kind ?? '（无）'}`,
    `id=${identity.id ?? '（无）'}`,
    `实例 ID=${identity.instanceId ?? '（无）'}`,
  ];
  return parts.join(' · ');
}

/** Detail lines naming each backend that failed to connect. */
export function formatBackendFailureDetail(failed: FailedBackend[]): string {
  return failed
    .map((f) => `未建立同步对：${f.id} · ${String(f.message).slice(0, 120)}`)
    .join('\n');
}

interface StatusRowRef {
  textEl: HTMLElement;
  detailEl: HTMLElement;
  read: () => GroupStatusSnapshot | null;
  /** Set when the group has no live instance in this session. */
  unavailable?: string;
}

/**
 * 订阅一个组实例的同步对事件（`zen-fs-config` 的 `onSyncEvent`）。
 * 老版本库没有该方法时返回 null（调用方静默跳过，行为与之前一致）。
 * 独立成函数是为了能脱离 DOM 单测。
 */
export function subscribeGroupSyncEvents(
  group: unknown,
  onEvent: (event: CoreEventMap['sync']) => void,
): (() => void) | null {
  if (!group || typeof group !== 'object') return null;
  const withEvents = group as {
    onSyncEvent?: (handler: (event: CoreEventMap['sync']) => void) => () => void;
  };
  if (typeof withEvents.onSyncEvent !== 'function') return null;
  const unsubscribe = withEvents.onSyncEvent(onEvent);
  return typeof unsubscribe === 'function' ? unsubscribe : () => { /* no-op */ };
}

export class SyncGroupConfiguratorCore {
  private container: HTMLElement;
  private props: CoreProps;
  private destroyed = false;

  private mode: GroupMode = 'initial';
  private connecting = false;
  private backgroundConnecting = false;
  private error: string | null = null;

  private repo: IConfigRepo | null = null;
  private dataGroup: AppDataGroup | null = null;
  /** V2 AppRepo for the current connection, if V2 was used or the host passed one. */
  private appRepo: AppRepoLike | null = null;
  /** 同步对事件（repo + 每个数据组）的取消订阅函数。 */
  private syncEventUnsubscribers: Array<() => void> = [];
  /** 已挂过事件的组实例，避免同一实例重复订阅。 */
  private syncEventGroups = new WeakSet<object>();

  private configBackends: BackendDescriptor[] = [];
  /** 配置同步组里可当账号来源的后端（listAccountBackends 结果，供表单下拉）。 */
  private accountBackends: { id: string; label: string }[] = [];
  private dataGroups: AppDataGroupDescriptor[] = [];
  private dataBackends: BackendDescriptor[] = [];
  /** Display name of the config-sync group (null → default title). */
  private configGroupName: string | null = null;
  /**
   * Inline display-name editor state. `target` is `'config'` for the
   * config-sync group or a data-group id. Kept in memory only.
   */
  private groupNameEdit: {
    target: string;
    value: string;
    error: string | null;
    saving: boolean;
  } | null = null;
  /**
   * Live data-group instances loaded by `connect()` (keyed by group id). Only
   * these can report real sync status; a descriptor without an entry is shown
   * as「未连接」— the UI never instantiates a group just to render a status.
   */
  private groupInstances: Map<string, AppDataGroup> = new Map();
  private groupUnavailable: Map<string, string> = new Map();
  /** 后台远端阶段（建实例/定身份/建对）尚未结束的数据组 id。 */
  private pendingDataGroups: Set<string> = new Set();
  /** 每个数据组的「远端阶段完成」promise，用于避免重复登记。 */
  private dataGroupReady: Map<string, Promise<void>> = new Map();
  private statusRefs: StatusRowRef[] = [];
  private statusTimer: number | null = null;
  /** connect() 已返回、副本仍在后台校验/建对。 */
  private replicasPending = false;
  private replicaReadyPromise: Promise<ReplicaSetupSummaryLike> | null = null;
  private replicaSummary: ReplicaSetupSummaryLike | null = null;
  private replicaError: string | null = null;
  /** Legacy `app-data` group created by older dir-struct-gen versions. */
  private legacyAppData: LegacyAppDataGroupMatch | null = null;

  private metadata: BackendMetadata[] = [];
  private styleEl: HTMLStyleElement | null = null;
  private showForm = false;
  private formContainer: HTMLElement | null = null;
  private formKind: 'backend' | 'data-group' | 'data-group-backend' = 'backend';
  private formTargetDataGroup: string | null = null;

  private listeners: Map<CoreEventName, Set<CoreEventListener>> = new Map();

  constructor(container: HTMLElement, props: CoreProps) {
    this.container = container;
    this.container.classList.add('zfui-root');
    this.props = { ...props };
    this.injectStyles();
    this.logVersion();
  }

  // ── Version logging ──────────────────────────────────────────────────

  private logVersion(): void {
    const uiVersion = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev';
    console.log(
      `%c[zen-fs-config-ui] v${uiVersion}%c (appId=${this.props.appId})`,
      'color:#2563eb;font-weight:bold',
      'color:inherit',
    );
  }

  // ── BackendInfo persistence ─────────────────────────────────────────
  // zen-fs-config saves backend descriptors on the remote itself
  // (/.meta/backends/*.json). The UI only needs to persist the
  // *connection info* (BackendInfo: type + options) so it knows which
  // remote to reconnect to after a page refresh.
  //
  // In sandbox iframes (about:srcdoc), localStorage is ephemeral — each
  // iframe recreation starts fresh. We try multiple storage layers:
  // localStorage → sessionStorage → cookie. If all fail, the user must
  // pass backend-type/backend-options as HTML attributes.

  private saveBackendInfo(info: BackendInfo): void {
    const str = JSON.stringify(info);
    const key = STORAGE_KEY;
    // Layer 1: localStorage (works in production)
    try {
      localStorage.setItem(key, str);
      console.log(`[zen-fs-config-ui] saveBackendInfo: saved to localStorage (key=${key}, type=${info.type}, ${str.length} chars)`);
      return;
    } catch (e) {
      console.log(`[zen-fs-config-ui] saveBackendInfo: localStorage failed (${e instanceof Error ? e.message : e}), trying sessionStorage`);
    }
    // Layer 2: sessionStorage (might survive in some sandboxes)
    try {
      sessionStorage.setItem(key, str);
      console.log(`[zen-fs-config-ui] saveBackendInfo: saved to sessionStorage (key=${key}, type=${info.type}, ${str.length} chars)`);
      return;
    } catch (e) {
      console.log(`[zen-fs-config-ui] saveBackendInfo: sessionStorage failed (${e instanceof Error ? e.message : e}), trying cookie`);
    }
    // Layer 3: cookie (limited size but might persist)
    try {
      document.cookie = `${key}=${encodeURIComponent(str)};path=/;max-age=31536000`;
      console.log(`[zen-fs-config-ui] saveBackendInfo: saved to cookie (key=${key}, type=${info.type}, ${str.length} chars)`);
      return;
    } catch (e) {
      console.log(`[zen-fs-config-ui] saveBackendInfo: cookie failed (${e instanceof Error ? e.message : e})`);
    }
    console.warn(`[zen-fs-config-ui] saveBackendInfo: ALL storage layers failed — BackendInfo (type=${info.type}) NOT persisted`);
  }

  private loadBackendInfo(): BackendInfo | null {
    const key = STORAGE_KEY;
    // Layer 1: localStorage
    try {
      const raw = localStorage.getItem(key);
      if (raw) {
        console.log(`[zen-fs-config-ui] loadBackendInfo: found in localStorage (key=${key}, ${raw.length} chars)`);
        return this.parseBackendInfo(raw, 'localStorage');
      }
      console.log(`[zen-fs-config-ui] loadBackendInfo: localStorage empty (key=${key})`);
    } catch (e) {
      console.log(`[zen-fs-config-ui] loadBackendInfo: localStorage access failed (${e instanceof Error ? e.message : e})`);
    }
    // Layer 2: sessionStorage
    try {
      const raw = sessionStorage.getItem(key);
      if (raw) {
        console.log(`[zen-fs-config-ui] loadBackendInfo: found in sessionStorage (key=${key}, ${raw.length} chars)`);
        return this.parseBackendInfo(raw, 'sessionStorage');
      }
      console.log(`[zen-fs-config-ui] loadBackendInfo: sessionStorage empty (key=${key})`);
    } catch (e) {
      console.log(`[zen-fs-config-ui] loadBackendInfo: sessionStorage access failed (${e instanceof Error ? e.message : e})`);
    }
    // Layer 3: cookie
    try {
      const match = document.cookie.match(/zenfs-config-ui:backend=([^;]+)/);
      if (match) {
        const raw = decodeURIComponent(match[1]);
        console.log(`[zen-fs-config-ui] loadBackendInfo: found in cookie (key=${key}, ${raw.length} chars)`);
        return this.parseBackendInfo(raw, 'cookie');
      }
      console.log(`[zen-fs-config-ui] loadBackendInfo: cookie not found (key=${key})`);
    } catch (e) {
      console.log(`[zen-fs-config-ui] loadBackendInfo: cookie access failed (${e instanceof Error ? e.message : e})`);
    }
    console.log(`[zen-fs-config-ui] loadBackendInfo: no saved BackendInfo found in any storage layer`);
    return null;
  }

  private parseBackendInfo(raw: string, source: string): BackendInfo | null {
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.type && parsed?.options) {
        console.log(`[zen-fs-config-ui] loadBackendInfo: parsed OK (source=${source}, type=${parsed.type})`);
        return parsed;
      }
      console.warn(`[zen-fs-config-ui] loadBackendInfo: parsed data invalid (source=${source}, missing type/options)`, parsed);
    } catch (e) {
      console.warn(`[zen-fs-config-ui] loadBackendInfo: JSON parse failed (source=${source}, ${e instanceof Error ? e.message : e})`);
    }
    return null;
  }

  private clearBackendInfo(): void {
    const key = STORAGE_KEY;
    console.log(`[zen-fs-config-ui] clearBackendInfo: clearing all storage layers (key=${key})`);
    try { localStorage.removeItem(key); console.log(`  localStorage: cleared`); } catch (e) { console.log(`  localStorage: failed (${e instanceof Error ? e.message : e})`); }
    try { sessionStorage.removeItem(key); console.log(`  sessionStorage: cleared`); } catch (e) { console.log(`  sessionStorage: failed (${e instanceof Error ? e.message : e})`); }
    try {
      document.cookie = `${key}=;path=/;max-age=0`;
      console.log(`  cookie: cleared`);
    } catch (e) { console.log(`  cookie: failed (${e instanceof Error ? e.message : e})`); }
  }

  // ── Lifecycle ────────────────────────────────────────────────────────

  async mount(): Promise<void> {
    if (this.props.repo) {
      await this.mountV2(this.props.repo);
      return;
    }
    this.metadata = getBackendMetadataList().filter(
      (m) => !LOCAL_BACKEND_TYPES.has(m.type),
    );
    if (this.props.backendInfo) {
      await this.connect(this.props.backendInfo);
    } else {
      const saved = this.loadBackendInfo();
      if (saved) {
        // Restore: connect in background, zen-fs-config will read the
        // full backend list from the remote's /.meta/backends/.
        this.backgroundConnecting = true;
        this.render();
        this.waitForBackendRegistration(saved.type).then(() => {
          void this.connect(saved, true);
        });
      } else {
        await this.connect(undefined);
      }
    }
  }

  /**
   * V2 mount path. With a host-provided repo it only reads the raw connection
   * behind it; without one it calls connectV2() and lets the UI own the
   * connection. The returned AppRepo is also emitted in the `connected`
   * event and exposed via getAppRepo().
   */
  async mountV2(repo?: AppRepoLike): Promise<AppRepoLike | null> {
    this.metadata = getBackendMetadataList().filter(
      (m) => !LOCAL_BACKEND_TYPES.has(m.type),
    );
    this.connecting = true;
    this.error = null;
    this.replicasPending = false;
    this.replicaSummary = null;
    this.replicaReadyPromise = null;
    this.replicaError = null;
    this.clearSyncEventSubscriptions();
    this.render();

    try {
      let appRepo: AppRepoLike;
      let connection: UiConnection;
      if (repo) {
        appRepo = repo;
        connection = getUiConnection(repo);
      } else {
        const api = requireV2Api();
        // Only pass keys that are actually set: connectV2() caches by the
        // normalized option object, and {nodeId: undefined} must normalize to
        // exactly the same key as the host's connectV2(appId).
        const options: {
          nodeId?: string;
          backendInfo?: { type: string; options: Record<string, unknown> };
        } = {};
        if (this.props.nodeId !== undefined) options.nodeId = this.props.nodeId;
        if (this.props.backendInfo !== undefined) options.backendInfo = this.props.backendInfo;
        appRepo = await api.connectV2(this.props.appId, options);
        connection = api.getUiConnection(appRepo);
      }
      if (connection.appId !== this.props.appId) {
        throw new Error(
          `AppRepo belongs to "${connection.appId}", not "${this.props.appId}"`,
        );
      }
      this.appRepo = appRepo;
      await this.applyConnection(connection, this.props.backendInfo, appRepo);
      return appRepo;
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.emit('error', { message: this.error });
      this.render();
      return null;
    } finally {
      this.connecting = false;
      this.render();
    }
  }

  /**
   * Polls until the backend type is registered, then resolves.
   * In browser <script> usage, registration may happen after mount()
   * due to script load timing. Times out after 10s.
   */
  private waitForBackendRegistration(type: string): Promise<void> {
    const check = () => {
      const all = getBackendMetadataList();
      if (all.some(m => m.type === type)) return true;
      // Also check internal registry (includes InMemory, IndexedDB)
      return all.some(m => m.type === type);
    };
    if (check()) {
      console.log(`[zen-fs-config-ui] waitForBackendRegistration: type=${type} already registered`);
      return Promise.resolve();
    }
    console.log(`[zen-fs-config-ui] waitForBackendRegistration: type=${type} not registered yet, polling...`);
    return new Promise<void>((resolve) => {
      const interval = setInterval(() => {
        if (check()) {
          clearInterval(interval);
          clearTimeout(timeout);
          console.log(`[zen-fs-config-ui] waitForBackendRegistration: type=${type} now registered`);
          resolve();
        }
      }, 100);
      const timeout = setTimeout(() => {
        clearInterval(interval);
        console.warn(`[zen-fs-config-ui] waitForBackendRegistration: timed out waiting for type=${type}`);
        resolve(); // resolve anyway so connect() can attempt (and show error if truly unregistered)
      }, 10000);
    });
  }

  update(props: Partial<CoreProps>): void {
    this.props = { ...this.props, ...props };
    if (props.backendInfo && this.mode === 'initial') {
      void this.connect(props.backendInfo);
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.stopStatusTimer();
    this.clearSyncEventSubscriptions();
    clear(this.container);
    if (this.styleEl) this.styleEl.remove();
    this.listeners.clear();
  }

  /**
   * Snapshot the current live repo / dataGroup so a host app can re-resolve the
   * data group after backend-added / data-group-created events without waiting for
   * a fresh `connected` event. Mirrors the payload emitted by `connected`.
   */
  getConnection(): CoreEventMap['connected'] | null {
    if (!this.repo && !this.dataGroup) return null;
    return {
      groupType: this.mode,
      repo: this.repo ?? undefined,
      dataGroup: this.dataGroup ?? undefined,
      appRepo: this.appRepo ?? undefined,
    };
  }

  /** The AppRepo associated with the current connection (V2 path), if any. */
  getAppRepo(): AppRepoLike | null {
    return this.appRepo;
  }

  /** Re-read config backends and data-group descriptors, then re-render. */
  async refresh(): Promise<void> {
    if (this.repo) {
      await this.loadConfigBackends();
      await this.loadDataGroups();
    }
    this.render();
  }

  // ── Events ───────────────────────────────────────────────────────────

  /**
   * 订阅一个组实例的同步对事件（`zen-fs-config` 的 `onSyncEvent`）。
   * 老版本库没有该方法时静默跳过，行为与之前一致。
   */
  private subscribeSyncEvents(group: unknown): void {
    if (!group || typeof group !== 'object') return;
    if (this.syncEventGroups.has(group as object)) return;
    const unsubscribe = subscribeGroupSyncEvents(group, (event) => {
      if (this.destroyed) return;
      this.emit('sync', event);
      // `backend:ready` 是首轮同步的收尾信号（成功或失败都可能）：这时后端行的
      // 「首轮同步中」徽标必须立刻换掉，所以重渲染一次；其余事件只刷状态行，
      // 免得每个文件一条事件就整页重建。
      if ((event as { type?: string }).type === 'backend:ready') {
        this.render();
        return;
      }
      // 事件到达即刷新状态行，不必等 2 秒轮询。
      this.updateStatusRows();
    });
    if (!unsubscribe) return;
    this.syncEventGroups.add(group as object);
    this.syncEventUnsubscribers.push(unsubscribe);
  }

  private clearSyncEventSubscriptions(): void {
    for (const unsubscribe of this.syncEventUnsubscribers) {
      try { unsubscribe(); } catch { /* ignore */ }
    }
    this.syncEventUnsubscribers = [];
    this.syncEventGroups = new WeakSet<object>();
  }

  /**
   * 建实例这类「可能几十秒」的等待里，把真实进展喂给表单提示行。
   *
   * 数据来源只有一处：该组自己的 `getBackendSyncStates()`（zen-fs-config 在拉远端树、
   * 每下完一个文件时写 `progress`）。所以：
   *  - 能读到 → 报阶段与 N/M（预载内容 12/340）；
   *  - 读不到 → 只报「已等待 Ns」，不编阶段、不编百分比；
   *  - 长时间没新进展 → 按库侧同一口径提示（60s 无进展才判失败），不提前说失败。
   * 返回 stop()，调用方在 await 结束后必须调用。
   */
  private watchBackendCreation(opts: {
    ui: SubmitUi;
    backendId?: string;
    states?: () => Map<string, BackendSyncState> | undefined;
    fallback?: (elapsedMs: number) => string;
  }): () => void {
    const startedAt = Date.now();
    let snap: WaitSnapshot | null = null;
    // 首轮同步可能跑上千秒：除了「跑到第几个文件」，还要让人看见它每秒在动。
    const pace = new PaceTracker();
    const tick = (): void => {
      const now = Date.now();
      const elapsed = now - startedAt;
      if (opts.states && opts.backendId) {
        try {
          const next = readWaitSnapshot(opts.states(), opts.backendId, now);
          if (next) snap = next;
        } catch {
          /* 组在切换中被销毁：保留上一帧 */
        }
      }
      if (snap?.stage === 'pairing' && typeof snap.done === 'number' && !snap.quietPhase) {
        pace.push(snap.done, now);
      }
      if (snap) {
        const paceText = snap.stage === 'pairing'
          ? formatPace(pace.perSecond(), pace.etaMs(snap.done ?? 0, snap.total))
          : '';
        opts.ui.setHint(formatWaitLine(snap, elapsed, paceText));
      } else if (opts.fallback) {
        opts.ui.setHint(opts.fallback(elapsed));
      } else {
        opts.ui.setHint(formatWaitLine(null, elapsed));
      }
    };
    tick();
    const timer = setInterval(tick, 500);
    return () => clearInterval(timer);
  }

  on<K extends CoreEventName>(name: K, listener: CoreEventListener<K>): void {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name)!.add(listener as CoreEventListener);
  }

  off<K extends CoreEventName>(name: K, listener: CoreEventListener<K>): void {
    this.listeners.get(name)?.delete(listener as CoreEventListener);
  }

  private emit<K extends CoreEventName>(name: K, data: CoreEventMap[K]): void {
    this.listeners.get(name)?.forEach(fn => fn(data));
  }

  // ── Connection ───────────────────────────────────────────────────────

  private async connect(backendInfo?: BackendInfo, isBackground = false): Promise<void> {
    if (isBackground) {
      this.backgroundConnecting = true;
    } else {
      this.connecting = true;
    }
    this.error = null;
    this.appRepo = null;
    this.replicasPending = false;
    this.replicaSummary = null;
    this.replicaReadyPromise = null;
    this.replicaError = null;
    this.clearSyncEventSubscriptions();
    this.render();

    try {
      let result: Awaited<ReturnType<typeof connectGroup>>;
      try {
        result = await connectGroup(this.props.appId, backendInfo, this.props.nodeId, {
          deferReplicaSetup: true,
        });
      } catch (err) {
        // 空库：必须由用户决定初始化成哪种组，代码不猜（§3.1.1）。
        const needsInit = (err as { code?: string })?.code === 'NEEDS_INIT';
        if (!needsInit || !backendInfo || isBackground) throw err;
        const choice = await openInitConfirm({ backendType: backendInfo.type });
        if (!choice) throw err;
        result = await connectGroup(this.props.appId, backendInfo, this.props.nodeId, {
          initGroupType: choice,
          deferReplicaSetup: true,
        });
      }

      await this.applyConnection(result, backendInfo);
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      if (backendInfo && !isBackground) this.clearBackendInfo();
      this.emit('error', { message: this.error });
    } finally {
      this.connecting = false;
      this.backgroundConnecting = false;
      this.render();
    }
  }

  /**
   * Apply a raw config-sync connection to the UI state. Shared by the legacy
   * connect() path and mountV2(). `appRepo` is passed by mountV2 so the exact
   * host AppRepo is preserved; the legacy path derives one when possible.
   */
  private async applyConnection(
    result: ConnectResult,
    backendInfo?: BackendInfo,
    appRepo?: AppRepoLike,
  ): Promise<void> {
    // 新库的 defer 模式：connect 先返回（信号①），副本随后在后台校验建对。
    // 旧 npm 版没有这两个字段，取值一律按可选处理。
    const widened = result as ConnectResult & {
      replicasPending?: boolean;
      whenReplicasReady?: Promise<ReplicaSetupSummaryLike>;
    };
    this.replicasPending = widened.replicasPending === true;
    this.replicaSummary = null;
    this.replicaReadyPromise = this.replicasPending
      ? (widened.whenReplicasReady ?? null)
      : null;

    // Capture the live group instances that connect() already loaded. The UI
    // never instantiates a group on its own — missing groups render as
    //「未连接」with the actual reason instead of fabricated numbers.
    this.groupInstances = new Map();
    this.groupUnavailable = new Map();
    for (const g of result.appDataGroups ?? []) {
      if (g) {
        this.groupInstances.set(g.groupId, g);
        this.subscribeSyncEvents(g);
      }
    }
    if (result.dataGroup) {
      this.groupInstances.set(result.dataGroup.groupId, result.dataGroup);
      this.subscribeSyncEvents(result.dataGroup);
    }

    this.appRepo = appRepo
      ?? wrapConnectionAsAppRepo({ ...result, appId: this.props.appId });

    if (result.repo) {
      this.repo = result.repo;
      this.subscribeSyncEvents(result.repo);
      this.mode = 'config-sync';
      await this.loadConfigBackends();
      await this.loadDataGroups();
      if (backendInfo) this.saveBackendInfo(backendInfo);
    } else if (result.dataGroup) {
      this.dataGroup = result.dataGroup;
      this.mode = 'data-sync';
      // zen-fs-config reads the backend list from the remote.
      this.dataBackends = listDataBackends(result.dataGroup);
      if (backendInfo) this.saveBackendInfo(backendInfo);
    }

    this.emit('connected', {
      groupType: this.mode,
      backendId: backendInfo ? this.dataBackends[0]?.id ?? this.configBackends[0]?.id : undefined,
      // Live object references for host apps (e.g. dir-struct-gen) to
      // grab the data group's `fs` and manage the app's data-sync group.
      repo: this.repo ?? undefined,
      dataGroup: this.dataGroup ?? undefined,
      appRepo: this.appRepo ?? undefined,
      backendInfo: backendInfo ?? this.props.backendInfo ?? undefined,
    });

    // 信号②：后台建对完成后把状态行从「远端校验中」切回真实计数。
    if (this.replicasPending) void this.awaitReplicasReady();
    // 数据组同理：每个组实例的远端阶段（建对）也放到了后台，完成后刷新状态行。
    for (const group of this.groupInstances.values()) {
      this.trackDataGroupPending(group);
    }
    if (this.dataGroup) this.trackDataGroupPending(this.dataGroup);
  }

  /**
   * 数据组的远端阶段（建实例 / 定身份 / 建对 / 首同步）在库侧已放到后台。
   * 这里登记它的完成信号：完成前状态行显示「远端校验中」，完成后自动刷新成
   * 真实同步对计数，不需要用户关掉再打开面板。
   */
  private trackDataGroupPending(group: AppDataGroup): void {
    if (this.destroyed) return;
    const fn = (group as { whenBackendsReady?: () => Promise<void> }).whenBackendsReady;
    if (typeof fn !== 'function') return;
    const id = group.groupId;
    const promise = fn.call(group);
    if (this.dataGroupReady.get(id) === promise) return;
    this.dataGroupReady.set(id, promise);
    this.pendingDataGroups.add(id);
    void promise
      .catch(() => { /* 库内部已兜住，失败详情在 backendStates 里 */ })
      .finally(() => {
        this.dataGroupReady.delete(id);
        this.pendingDataGroups.delete(id);
        if (!this.destroyed) this.updateStatusRows();
      });
  }

  private async awaitReplicasReady(): Promise<void> {
    const pending = this.replicaReadyPromise;
    if (!pending) {
      this.replicasPending = false;
      this.updateStatusRows();
      return;
    }
    let summary: ReplicaSetupSummaryLike | null = null;
    let failure: string | null = null;
    try {
      summary = await pending;
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }
    if (this.destroyed) return;
    this.replicaSummary = summary;
    this.replicaError = failure;
    this.replicasPending = false;
    this.replicaReadyPromise = null;
    this.updateStatusRows();
    // 有打开的表单时不要整页重建，避免打断输入；否则重渲染一次让后端行
    // 的「未连接」标签随真实 pair 一起更新。
    if (!this.formContainer) this.render();
  }

  private async loadConfigBackends(): Promise<void> {
    if (!this.repo) return;
    try {
      this.configBackends = await getConfigBackends(this.repo);
    } catch {
      this.configBackends = [];
    }
    try {
      const accounts = await this.repo.listAccountBackends();
      this.accountBackends = accounts.map((b) => ({
        id: b.id,
        label: `${b.type} · ${b.id}${b.description ? ` · ${b.description}` : ''}`,
      }));
    } catch {
      this.accountBackends = [];
    }
    try {
      const descriptor = await getConfigGroupDescriptor(this.repo);
      this.configGroupName = descriptor?.name?.trim() || null;
    } catch {
      this.configGroupName = null;
    }
  }

  private async loadDataGroups(): Promise<void> {
    if (!this.repo) return;
    try {
      this.dataGroups = await getDataGroups(this.repo);
    } catch {
      this.dataGroups = [];
    }
    // Reconcile live instances with descriptors. Descriptors without a live
    // instance are reported as 未连接 (no stats) — never silently created here.
    const ids = new Set(this.dataGroups.map((d) => d.id));
    for (const id of [...this.groupInstances.keys()]) {
      if (!ids.has(id)) this.groupInstances.delete(id);
    }
    this.groupUnavailable = new Map();
    for (const d of this.dataGroups) {
      const existing = this.groupInstances.get(d.id);
      if (existing) {
        // 已在会话里的实例：远端建对可能还在后台跑，先登记完成信号。
        this.trackDataGroupPending(existing);
        continue;
      }
      // 描述符已登记、但本次会话没有实例：多数情况是连接时配置组还没同步完
      // （连接与拉取的时序问题）。这里对**已存在**的描述符补载一次——
      // 仍是「只加载、不创建」，失败才降级成「未连接」。
      try {
        const healed = await this.repo.getAppDataGroup(d.id);
        if (healed) {
          this.groupInstances.set(healed.groupId, healed);
          this.trackDataGroupPending(healed);
          continue;
        }
      } catch {
        /* 仍然加载不出来：保留未连接状态与原因 */
      }
      this.groupUnavailable.set(
        d.id,
        '该组未在当前会话实例化（连接时加载失败或仅存在于描述符中），暂无实时状态',
      );
    }
    this.legacyAppData = detectLegacyAppDataGroup(this.dataGroups);
  }

  /**
   * Explicit, user-triggered migration of the legacy `app-data` group.
   * Copies its RemoteStorage backend into `default`, then removes only the
   * `app-data` descriptor. Remote files are not deleted.
   */
  private async handleMigrateLegacyAppData(): Promise<void> {
    if (!this.repo || !this.legacyAppData) return;
    try {
      // Keep a local backup of the descriptor for manual recovery.
      try {
        localStorage.setItem(
          'zenfs-config-ui:legacy-app-data-backup',
          JSON.stringify({ at: Date.now(), match: this.legacyAppData }),
        );
      } catch {
        // storage may be unavailable; migration itself is still safe
      }
      const result = await migrateLegacyAppDataGroup(this.repo);
      await this.loadDataGroups();
      if (result.migrated) {
        this.error = null;
        console.log(
          `[zenfs-config-ui] legacy app-data group migrated to "${result.targetGroupId}" (remote files untouched)`,
        );
        // The host app may still hold the removed group's `fs`; re-emit the
        // connection so it can swap to the migrated group immediately.
        let migratedGroup: AppDataGroup | undefined;
        try {
          migratedGroup = await this.repo.getAppDataGroup(result.targetGroupId);
          if (migratedGroup) this.groupInstances.set(migratedGroup.groupId, migratedGroup);
        } catch {
          migratedGroup = undefined;
        }
        this.emit('connected', {
          groupType: this.mode,
          repo: this.repo,
          dataGroup: migratedGroup,
          backendInfo: this.props.backendInfo,
        });
      }
      this.render();
    } catch (err) {
      this.error = `清理旧版 app-data 组失败: ${err instanceof Error ? err.message : String(err)}`;
      console.error('[zenfs-config-ui] migrate legacy app-data FAILED:', err);
      this.render();
    }
  }

  // ── Actions ──────────────────────────────────────────────────────────

  async handleAddBackend(): Promise<void> {
    this.metadata = getBackendMetadataList().filter(
      (m) => !LOCAL_BACKEND_TYPES.has(m.type),
    );
    this.formKind = 'backend';
    this.showForm = true;
    this.render();
  }

  /** Add a remote backend to an existing data-sync group (config-sync view). */
  async handleAddDataGroupBackend(): Promise<void> {
    this.metadata = getBackendMetadataList().filter(
      (m) => !LOCAL_BACKEND_TYPES.has(m.type),
    );
    this.formKind = 'data-group-backend';
    this.showForm = true;
    this.render();
  }

  private openInlineForm(): void {
    if (!this.formContainer) return;
    const isDataGroup = this.formKind === 'data-group';
    const isGroupBackend = this.formKind === 'data-group-backend';
    const formTitle = isDataGroup
      ? '新增数据同步组'
      : isGroupBackend
        ? `添加后端到 ${this.formTargetDataGroup ?? ''}`
        : '添加后端';
    openBackendForm({
      metadataList: this.metadata,
      container: this.formContainer,
      mode: 'inline',
      title: formTitle,
      allowAccountReuse: isDataGroup || isGroupBackend,
      allowAccountReference: isDataGroup || isGroupBackend,
      allowReadOnlyMirror: isDataGroup || isGroupBackend,
      accountBackends: this.accountBackends,
      onSubmit: async (result, ui) => {
        const credential = result.accountBackendId
          ? {
              accountBackendId: result.accountBackendId,
              ...(result.credentialMode ? { credentialMode: result.credentialMode } : {}),
              ...(result.accessMode === 'ro' ? { accessMode: 'ro' as const } : {}),
            }
          : result.accessMode === 'ro'
            ? { accessMode: 'ro' as const }
            : {};
        if (isDataGroup) {
          if (!this.repo) return;
          // 建组要顺带把后端实例建起来（拉远端树 / 预载）：这段时间组句柄还没有，
          // 读不到 backendStates，只能如实报「已等待 Ns」，不编阶段。
          const stop = this.watchBackendCreation({
            ui,
            fallback: (ms) => `正在创建数据同步组并连接后端 · 已等待 ${Math.round(ms / 1000)}s`,
          });
          const created = await (async () => {
            try {
              return await this.repo!.createAppDataGroup(result.id, [{
                id: result.id,
                type: result.type,
                options: result.options,
                description: result.description,
                ...credential,
              }], { allowSharedRoot: true });
            } finally {
              stop();
            }
          })();
          this.groupInstances.set(created.groupId, created);
          this.subscribeSyncEvents(created);
          await this.loadDataGroups();
          this.emit('data-group-created', { groupId: result.id, dataGroup: created });
        } else if (isGroupBackend && this.repo && this.formTargetDataGroup) {
          // zen-fs-config >= 0.7 treats the group's own .meta/backends/ as the
          // authoritative list; the descriptor is only a bootstrap copy. Add
          // through the live instance when we have one, and only fall back to
          // the descriptor when the group is not instantiated in this session.
          const live = this.groupInstances.get(this.formTargetDataGroup);
          const stop = this.watchBackendCreation({
            ui,
            backendId: result.id,
            states: () => {
              const g = this.groupInstances.get(this.formTargetDataGroup!) as
                | { getBackendSyncStates?: () => Map<string, BackendSyncState> }
                | undefined;
              return g?.getBackendSyncStates?.();
            },
          });
          try {
            if (live) {
              await (live as any).addBackend(
                result.id,
                result.type,
                result.options,
                result.description,
                credential,
              );
            } else {
              await addAppDataGroupBackend(
                this.repo,
                this.formTargetDataGroup,
                result.id,
                result.type,
                result.options,
                result.description,
                credential,
              );
            }
          } finally {
            stop();
          }
          await this.loadDataGroups();
          this.emit('backend-added', { backendId: result.id, type: result.type, groupType: 'data-sync' });
        } else if (this.mode === 'config-sync' && this.repo) {
          const stop = this.watchBackendCreation({
            ui,
            backendId: result.id,
            states: () => this.repo?.getBackendSyncStates?.(),
          });
          try {
            await addConfigBackend(this.repo, result.id, result.type, result.options, result.description);
          } finally {
            stop();
          }
          await this.loadConfigBackends();
          // Save BackendInfo if this is the first remote backend.
          if (this.configBackends.length === 1) {
            this.saveBackendInfo({ type: result.type, options: result.options });
          }
          this.emit('backend-added', { backendId: result.id, type: result.type, groupType: 'config-sync' });
        } else if (this.mode === 'data-sync' && this.dataGroup) {
          const stop = this.watchBackendCreation({
            ui,
            backendId: result.id,
            states: () => this.dataGroup?.getBackendSyncStates?.(),
          });
          try {
            await addDataBackend(this.dataGroup, result.id, result.type, result.options, result.description);
          } finally {
            stop();
          }
          this.dataBackends = listDataBackends(this.dataGroup);
          // Save BackendInfo so we can reconnect after refresh.
          // The first remote backend added becomes the connection point.
          this.saveBackendInfo({ type: result.type, options: result.options });
          this.emit('backend-added', { backendId: result.id, type: result.type, groupType: 'data-sync' });
        } else {
          // Initial mode: connect to the new backend.
          // zen-fs-config will save the backend list on the remote.
          const info: BackendInfo = { type: result.type, options: result.options };
          this.saveBackendInfo(info);
          this.mode = 'data-sync';
          this.showForm = false;
          this.dataBackends = [{ id: result.id, type: result.type, options: result.options, description: result.description }];
          this.render();
          void this.connect(info, true);
          return;
        }
        this.showForm = false;
        this.render();
      },
      onCancel: () => {
        this.showForm = false;
        this.render();
      },
    });
  }

  async handleRemoveBackend(id: string): Promise<void> {
    try {
      if (this.mode === 'config-sync' && this.repo) {
        await removeConfigBackend(this.repo, id);
        await this.loadConfigBackends();
        if (this.configBackends.length === 0) this.clearBackendInfo();
      } else if (this.mode === 'data-sync' && this.dataGroup) {
        await removeDataBackend(this.dataGroup, id);
        this.dataBackends = listDataBackends(this.dataGroup);
        if (this.dataBackends.length <= 1) {
          this.clearBackendInfo();
          this.mode = 'initial';
          this.dataGroup = null;
          this.dataBackends = [];
        }
      }
      this.emit('backend-removed', { backendId: id });
      this.render();
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.render();
    }
  }

  /**
   * 「⚠ 未建立同步对」→ 再推一次连接。
   *
   * 建对是一次性动作：Gitee 来一发 `Failed to fetch` 之后就什么都不再发生。
   * 这里调库层的 `retryBackend`（旧版库没有 → 卡片上不出现这个按钮）：
   * 已有同步对时它是空操作，描述符没了/本机暂停时会如实报错。
   */
  async handleRetryBackend(id: string, groupId?: string): Promise<void> {
    try {
      if (groupId) {
        if (!this.repo) return;
        // 重试要作用在活着的实例上：本页没加载这个组就现取一个。
        let live = this.groupInstances.get(groupId);
        if (!live) {
          live = await getAppDataGroup(this.repo, groupId);
          this.groupInstances.set(groupId, live);
        }
        await retryDataBackend(live, id);
        await this.loadDataGroups();
      } else if (this.mode === 'data-sync' && this.dataGroup) {
        await retryDataBackend(this.dataGroup, id);
        this.dataBackends = listDataBackends(this.dataGroup);
      } else if (this.repo) {
        await retryConfigBackend(this.repo, id);
        await this.loadConfigBackends();
      }
      this.emit('backend-retried', { backendId: id });
      this.render();
    } catch (err) {
      console.error('[zenfs-config-ui] retry backend FAILED:', id, err);
      this.error = err instanceof Error ? err.message : String(err);
      this.render();
    }
  }

  /**
   * 暂停 / 恢复某个后端在**本机**的同步。
   *
   * 暂停是本地事实（`.meta/local/paused-backends.json`），恢复时库层会立即做
   * 一次全量对账，所以这里只需要刷新列表即可看到状态变化。
   */
  async handlePauseBackend(id: string, paused: boolean): Promise<void> {
    try {
      if (this.mode === 'config-sync' && this.repo) {
        await setConfigBackendPaused(this.repo, id, paused);
        await this.loadConfigBackends();
      } else if (this.mode === 'data-sync' && this.dataGroup) {
        await setDataBackendPaused(this.dataGroup, id, paused);
        this.dataBackends = listDataBackends(this.dataGroup);
      }
      this.emit('backend-paused', { backendId: id, paused });
      this.render();
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.render();
    }
  }

  /** Pause / resume a data-group backend from the config-sync overview. */
  private async handlePauseDataGroupBackend(
    groupId: string,
    backendId: string,
    paused: boolean,
  ): Promise<void> {
    try {
      if (!this.repo) return;
      // 暂停要作用在活着的同步对上，所以必须有组实例：本页没加载就现取一个。
      let live = this.groupInstances.get(groupId);
      if (!live) {
        live = await getAppDataGroup(this.repo, groupId);
        this.groupInstances.set(groupId, live);
      }
      await setDataBackendPaused(live, backendId, paused);
      await this.loadDataGroups();
      this.render();
    } catch (err) {
      console.error('[zenfs-config-ui] pause data-group backend FAILED:', err);
      this.error = err instanceof Error ? err.message : String(err);
      this.render();
    }
  }

  /** Remove a backend from a data-sync group while in config-sync overview. */
  private async handleRemoveDataGroupBackend(groupId: string, backendId: string): Promise<void> {
    try {
      if (!this.repo) return;
      console.log('[zenfs-config-ui] remove data-group backend:', groupId, backendId);
      const dgs = await getDataGroups(this.repo);
      const dg = dgs.find((d) => d.id === groupId);
      if (!dg) {
        this.error = `数据同步组 ${groupId} 不存在`;
        this.render();
        return;
      }
      // Prefer the live instance: removeBackend() drops the pair AND clears the
      // per-backend error state, so the status line stops reporting a backend
      // that is no longer listed. It also handles descriptors that never got a
      // pair (e.g. createBackend failed), which the descriptor-only path cannot.
      const live = this.groupInstances.get(groupId);
      if (live) {
        await live.removeBackend(backendId);
      } else {
        // Group is not instantiated in this session — edit the descriptor only.
        await removeAppDataGroupBackend(this.repo, groupId, backendId);
      }
      console.log('[zenfs-config-ui] descriptor updated, backends now:', dg.backends.filter(b => b.id !== backendId).map(b => b.id));
      await this.loadDataGroups();
      this.render();
    } catch (err) {
      console.error('[zenfs-config-ui] remove data-group backend FAILED:', err);
      this.error = err instanceof Error ? err.message : String(err);
      this.render();
    }
  }

  /**
   * Delete an entire data-sync group (dispose instance + remove descriptor),
   * and — only when explicitly asked — also drop this machine's local store.
   *
   * 顺序：删组描述符 → dispose 本页该组实例 → 再删本机库。库先删会被同页连接
   * 阻塞（deleteDatabase 一直挂起），所以必须等 dispose 完成。
   */
  private async handleRemoveDataGroup(
    groupId: string,
    options: { deleteLocalStore?: boolean } = {},
  ): Promise<void> {
    try {
      if (!this.repo) return;
      console.log('[zenfs-config-ui] remove data-group:', groupId, options);
      await removeAppDataGroup(this.repo, groupId);
      const instance = this.groupInstances.get(groupId);
      this.groupInstances.delete(groupId);
      this.groupUnavailable.delete(groupId);
      if (instance) {
        try {
          await instance.dispose();
        } catch (err) {
          console.warn('[zenfs-config-ui] data-group dispose 失败（继续）:', err);
        }
      }
      if (options.deleteLocalStore) {
        const result = await deleteDataGroupLocalStore(this.props.appId, groupId);
        console.log('[zenfs-config-ui] delete local store:', result);
        const hint = describeLocalStoreDeletion(result);
        this.error = null;
        if (hint) window.alert(hint);
      }
      await this.loadDataGroups();
      this.render();
    } catch (err) {
      console.error('[zenfs-config-ui] remove data-group FAILED:', err);
      this.error = err instanceof Error ? err.message : String(err);
      this.render();
    }
  }

  async handleAddDataGroup(): Promise<void> {
    if (!this.repo) return;
    this.metadata = getBackendMetadataList().filter(
      (m) => !LOCAL_BACKEND_TYPES.has(m.type),
    );
    this.formKind = 'data-group';
    this.showForm = true;
    this.render();
  }

  // ── Rendering ────────────────────────────────────────────────────────

  // ── Group display names (descriptor-only) ────────────────────────────

  private isEditingGroupName(target: string): boolean {
    return this.groupNameEdit?.target === target;
  }

  private startGroupNameEdit(target: string, current: string): void {
    this.error = null;
    this.groupNameEdit = { target, value: current, error: null, saving: false };
    this.render();
    const input = this.container.querySelector<HTMLInputElement>('.zfui-group-name-input');
    input?.focus();
    input?.select();
  }

  private cancelGroupNameEdit(): void {
    this.groupNameEdit = null;
    this.error = null;
    this.render();
  }

  /** Inline editor used by both the config-sync header and data-group cards. */
  private buildGroupNameEditor(target: string, current: string, label: string): HTMLElement {
    const edit = this.groupNameEdit;
    const wrap = el('div', { className: 'zfui-group-name-edit' });
    const input = el('input', {
      className: 'zfui-form-input zfui-group-name-input',
      type: 'text',
      maxlength: String(GROUP_NAME_MAX_LENGTH),
      placeholder: `组名（最多 ${GROUP_NAME_MAX_LENGTH} 个字符）`,
      'aria-label': label,
    });
    input.value = current;
    const errorEl = el('span', { className: 'zfui-group-name-error' }, edit?.error ?? '');
    const saveBtn = el('button', {
      className: 'zfui-btn zfui-btn-primary zfui-btn-sm',
      type: 'button',
    }, '保存') as HTMLButtonElement;
    const cancelBtn = el('button', {
      className: 'zfui-btn zfui-btn-secondary zfui-btn-sm',
      type: 'button',
    }, '取消') as HTMLButtonElement;
    if (edit?.saving) {
      saveBtn.disabled = true;
      cancelBtn.disabled = true;
      saveBtn.textContent = '保存中...';
    }
    const save = () => { void this.handleSaveGroupName(target, input.value, errorEl); };
    on(input, 'input', () => {
      if (this.groupNameEdit) this.groupNameEdit.value = input.value;
      errorEl.textContent = '';
    });
    on(input, 'keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter') { e.preventDefault(); save(); }
      if (e.key === 'Escape') { e.preventDefault(); this.cancelGroupNameEdit(); }
    });
    on(saveBtn, 'click', save);
    on(cancelBtn, 'click', () => this.cancelGroupNameEdit());
    wrap.appendChild(input);
    wrap.appendChild(saveBtn);
    wrap.appendChild(cancelBtn);
    wrap.appendChild(errorEl);
    return wrap;
  }

  /**
   * Persist a display name. Only the descriptor changes (user requirement:
   * 只改描述符，不动 pair、不动本地/远端数据). Sync pairs, local stores and
   * remote data are untouched, so existing pairs keep working.
   */
  private async handleSaveGroupName(
    target: string,
    rawValue: string,
    errorEl?: HTMLElement,
  ): Promise<void> {
    if (!this.repo || !this.groupNameEdit) return;
    const validation = validateGroupName(rawValue);
    if (!validation.ok) {
      this.groupNameEdit.value = rawValue;
      this.groupNameEdit.error = validation.error;
      if (errorEl) errorEl.textContent = validation.error;
      return;
    }
    this.groupNameEdit.value = rawValue;
    this.groupNameEdit.saving = true;
    this.groupNameEdit.error = null;
    try {
      if (target === 'config') {
        await updateConfigGroupName(this.repo, validation.name);
        this.configGroupName = validation.name;
      } else {
        await updateDataGroupName(this.repo, target, validation.name);
        await this.loadDataGroups();
      }
      this.groupNameEdit = null;
      this.error = null;
      // Re-render this widget only — card titles and status rows update
      // immediately, without reloading the page.
      this.render();
    } catch (err) {
      const message = `保存组名失败：${err instanceof Error ? err.message : String(err)}`;
      console.error('[zenfs-config-ui] rename group FAILED:', err);
      this.error = message;
      if (this.groupNameEdit) {
        this.groupNameEdit.saving = false;
        this.groupNameEdit.error = message;
      }
      this.render();
    }
  }

  // ── Backend parameter editing (destructive: rebuilds the pair) ───────

  private openBackendParamEditor(
    kind: 'config' | 'data',
    groupId: string | null,
    backend: { id: string; type: string; options?: Record<string, unknown>; description?: string },
  ): void {
    const oldOptions = backend.options ?? {};
    const oldDescription = backend.description;
    const isData = kind === 'data';
    const oldCredential = backend as {
      accountBackendId?: string;
      credentialMode?: 'inline' | 'config';
      accessMode?: 'rw' | 'ro';
    };
    openBackendForm({
      metadataList: this.metadata,
      defaultType: backend.type,
      allowAccountReuse: isData,
      allowAccountReference: isData,
      allowReadOnlyMirror: isData,
      accountBackends: isData ? this.accountBackends : undefined,
      initial: {
        id: backend.id,
        type: backend.type,
        options: oldOptions,
        description: oldDescription,
        ...(isData && oldCredential.accountBackendId
          ? { accountBackendId: oldCredential.accountBackendId }
          : {}),
        ...(isData && oldCredential.credentialMode
          ? { credentialMode: oldCredential.credentialMode }
          : {}),
        ...(isData && oldCredential.accessMode === 'ro'
          ? { accessMode: 'ro' as const }
          : {}),
      },
      notice:
        '修改参数等于换一个远端目标：旧同步对会拆掉并重建；旧远端已有数据不会自动迁移到新目标；'
        + '保存后会立即对新目标做一次初始同步。后端 id 保持不变。'
        + '敏感字段默认脱敏（只显示后 4 位），直接输入可覆盖，留空表示保持原值。'
        + '若新参数与已有后端指向同一远端（类型+参数完全相同），保存会被拒绝并提示重复的后端 id。'
        + (isData ? '选择「连接时引用账号」后，本后端不再保存 token/owner，改为每次连接时从配置同步组读取。' : ''),
      confirm: { label: '我已知晓：改参数会重建同步对，旧远端数据不会自动迁移' },
      submitLabel: '确认修改并重建同步对',
      onSubmit: async (result, ui) => {
        // Blank secret fields are omitted by the form, so merging keeps them.
        const merged: Record<string, unknown> = { ...oldOptions, ...result.options };
        let credential: {
          accountBackendId?: string | null;
          credentialMode?: 'inline' | 'config';
          accessMode?: 'rw' | 'ro';
        } | undefined;
        if (result.accountBackendId) {
          credential = {
            accountBackendId: result.accountBackendId,
            credentialMode: result.credentialMode === 'config' ? 'config' : 'inline',
          };
          if (result.credentialMode === 'config') {
            // 引用模式：账号字段不留在描述符里（与核心的剥离规则一致，
            // 也让旧版核心（只会 merge、不会剥离）不把凭据写回磁盘）。
            const accountFields = getBackendMetadataList()
              .find((m) => m.type === backend.type)?.accountFields ?? [];
            for (const field of accountFields) delete merged[field];
          }
        } else if (isData && oldCredential.credentialMode === 'config') {
          // 清掉引用 = 转回 inline：必须自己填账号字段，否则连接会失败。
          credential = { accountBackendId: null, credentialMode: 'inline' };
        }
        if (result.accessMode === 'ro') {
          credential = { ...(credential ?? {}), accessMode: 'ro' };
        } else if (isData && oldCredential.accessMode === 'ro') {
          // 取消只读 = 恢复双向；显式传 rw 让核心删除该字段。
          credential = { ...(credential ?? {}), accessMode: 'rw' };
        }
        delete merged.accountBackendId;
        delete merged.credentialMode;
        delete merged.accessMode;
        const description = result.description || oldDescription;
        // 改参数 = 拆旧对 + 重新建实例：同样可能几十秒，进度取自该后端自己的
        // backendStates（建实例阶段）；组句柄在就报阶段，不在就只报等待时长。
        const stop = this.watchBackendCreation({
          ui,
          backendId: backend.id,
          states: () => {
            const g = (isData
              ? (groupId ? this.groupInstances.get(groupId) : undefined) ?? this.dataGroup
              : this.repo) as { getBackendSyncStates?: () => Map<string, BackendSyncState> } | null | undefined;
            return g?.getBackendSyncStates?.();
          },
        });
        try {
          await this.handleSaveBackendParams(
            kind,
            groupId,
            backend.id,
            backend.type,
            merged,
            description,
            credential,
          );
        } finally {
          stop();
        }
      },
      onCancel: () => { /* nothing to undo — cancel leaves everything as-is */ },
    });
  }

  private async handleSaveBackendParams(
    kind: 'config' | 'data',
    groupId: string | null,
    id: string,
    type: string,
    options: Record<string, unknown>,
    description?: string,
    credential?: { accountBackendId?: string | null; credentialMode?: 'inline' | 'config' },
  ): Promise<void> {
    if (!this.repo) throw new Error('配置仓库未连接');
    if (kind === 'data' && !groupId) throw new Error('缺少数据组 id');
    try {
      if (kind === 'config') {
        await replaceConfigBackend(this.repo, id, type, options, description);
        await this.loadConfigBackends();
      } else {
        const updated = await replaceDataGroupBackend(
          this.repo,
          groupId!,
          id,
          type,
          options,
          description,
          credential,
        );
        this.groupInstances.set(groupId!, updated);
        if (this.dataGroup && this.dataGroup.groupId === groupId) {
          this.dataGroup = updated;
          this.dataBackends = listDataBackends(updated);
        }
        await this.loadDataGroups();
      }
      this.error = null;
      // Refresh cards + status rows in place; no full page reload.
      this.render();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[zenfs-config-ui] update backend params FAILED:', err);
      this.error = `更新后端参数失败：${message}`;
      this.render();
      // Rethrow so the modal stays open and shows the error inline.
      throw err;
    }
  }

  private injectStyles(): void {
    this.styleEl = document.createElement('style');
    this.styleEl.textContent = STYLES;
    const root = this.container.getRootNode();
    if (root instanceof Document) {
      root.head.appendChild(this.styleEl);
    } else {
      (root as ShadowRoot).prepend(this.styleEl);
    }
  }

  render(): void {
    if (this.destroyed) return;
    // Rows from the previous render point at detached nodes; rebuild them.
    this.statusRefs = [];
    clear(this.container);

    // 只有「什么都没有」时才显示纯 loading：一旦本地 repo / 组 / 后端清单到位，
    // 就把界面渲染出来，连接与后台建对只体现为顶部状态，不再挡住整块面板。
    const hasAnyState = !!this.repo || !!this.dataGroup
      || this.configBackends.length > 0 || this.dataBackends.length > 0
      || this.dataGroups.length > 0;
    if (this.connecting && !hasAnyState) {
      this.container.appendChild(this.buildLoadingView('正在连接后端'));
      return;
    }

    if (this.backgroundConnecting && this.mode === 'initial' && !hasAnyState) {
      this.container.appendChild(this.buildLoadingView('正在恢复后端连接'));
      return;
    }

    if (this.error && this.mode === 'initial' && !hasAnyState) {
      this.container.appendChild(this.buildErrorView());
      return;
    }

    // Header
    const header = el('div', { className: 'zfui-header' });
    const titleText = this.mode === 'config-sync'
      ? '同步组'
      : this.mode === 'data-sync' ? '数据同步组' : '同步组';
    const titleRow = el('div', { className: 'zfui-title-row' });
    titleRow.appendChild(el('h1', { className: 'zfui-title' }, titleText));
    header.appendChild(el('div', {}, [
      titleRow,
      el('div', { className: 'zfui-subtitle' }, this.getSubtitle()),
    ]));
    if (this.backgroundConnecting || this.connecting) {
      header.appendChild(el('span', {
        style: 'font-size:11px;color:#6b7280;flex-shrink:0',
      }, '⟳ 同步中...'));
    }
    this.container.appendChild(header);

    if (this.error) {
      this.container.appendChild(el('div', { className: 'zfui-error' }, this.error));
    }

    if (this.mode === 'config-sync') {
      this.container.appendChild(this.buildConfigSyncView());
    } else if (this.mode === 'data-sync') {
      this.container.appendChild(this.buildDataSyncView());
    } else {
      this.container.appendChild(this.buildInitialView());
    }

    // Inline form
    if (this.showForm) {
      this.formContainer = el('div', { className: 'zfui-form-slot' });
      this.container.appendChild(this.formContainer);
      this.openInlineForm();
    } else {
      this.formContainer = null;
    }

    this.updateStatusRows();
    this.ensureStatusTimer();
  }

  private getSubtitle(): string {
    if (this.mode === 'config-sync' && this.configBackends.length === 0) {
      return '当前仅本地存储 (IndexedDB)，未连接远程后端';
    }
    if (this.mode === 'data-sync' && this.dataBackends.length === 0) {
      return '本地存储模式，可添加远程后端进行数据同步';
    }
    return '';
  }

  // ── Views ────────────────────────────────────────────────────────────

  private buildInitialView(): HTMLElement {
    const section = el('div', { className: 'zfui-section' });
    section.appendChild(el('div', { className: 'zfui-section-title' }, '🔧 后端'));

    const list = el('ul', { className: 'zfui-backend-list' });
    list.appendChild(this.buildLocalBackendItem());
    section.appendChild(list);

    const addBtn = el('button', { className: 'zfui-btn zfui-btn-primary' }, '+ 添加后端');
    on(addBtn, 'click', () => { void this.handleAddBackend(); });
    section.appendChild(addBtn);

    return section;
  }

  /** Unified group list: the config group plus every data group, one card each. */
  private buildConfigSyncView(): HTMLElement {
    const section = el('div', { className: 'zfui-section' });
    section.appendChild(el('div', { className: 'zfui-section-title' }, '🔗 同步组'));

    const list = el('div', { className: 'zfui-group-list' });
    // 1) Config group (kind=config): the only card with the local primary row
    //    and the config-specific legacy-migration block.
    list.appendChild(this.buildGroupCard({
      kind: 'config',
      id: 'config',
      name: this.configGroupName,
      backends: this.configBackends,
      showLocalPrimary: true,
      // The config group's own status covers its replica pairs
      // (local primary ↔ each config backend).
      read: () => {
        if (!this.repo) return null;
        const states = this.readConfigBackendStates();
        return {
          statuses: this.repo.getSyncStatuses(),
          failed: collectFailedBackends(states),
          pending: this.replicasPending,
          replicaNote: this.replicasPending ? undefined : formatReplicaSetupNote(
            this.replicaSummary,
            this.replicaError,
          ),
          progressNote: formatBackendProgress(states),
        };
      },
      readStates: () => this.readConfigBackendStates(),
      readConflicts: () => getBackendConflicts(this.repo),
      readHandle: () => this.repo,
      onAddBackend: () => { void this.handleAddBackend(); },
      onRemoveBackend: (id) => { void this.handleRemoveBackend(id); },
      onEditBackend: (b) => this.openBackendParamEditor('config', null, b),
      onPauseBackend: (id, paused) => { void this.handlePauseBackend(id, paused); },
      onRetryBackend: supportsBackendRetry(this.repo)
        ? (id) => { void this.handleRetryBackend(id); }
        : undefined,
      configExtras: () => this.buildLegacyAppDataNotice(),
    }));

    // 2) Data groups (kind=data): same card component, data-only actions.
    for (const dg of this.dataGroups) {
      const live = () => this.groupInstances.get(dg.id);
      const instance = live();
      list.appendChild(this.buildGroupCard({
        kind: 'data',
        id: dg.id,
        name: dg.name ?? null,
        // The descriptor under `.config/app-data-groups/` is only a bootstrap
        // copy and can lag behind; the group's `.meta/backends/` wins whenever
        // the group is instantiated in this session.
        backends: instance ? listDataBackends(instance) : dg.backends,
        // 数据组也自带隐式本地主存储（本机 IndexedDB）：它是组的 source，
        // 不写出来就没法知道「没有任何远端后端时数据存在哪」。
        showLocalPrimary: true,
        // Each data-group card reads its OWN live instance's status, so two
        // groups never share numbers (their sync engines are separate).
        read: () => {
          const group = live();
          if (!group) return null;
          const states = group.getBackendSyncStates();
          return {
            statuses: group.getSyncStatuses(),
            failed: collectFailedBackends(states),
            pending: this.pendingDataGroups.has(dg.id),
            progressNote: formatBackendProgress(states),
          };
        },
        readStates: () => live()?.getBackendSyncStates(),
        unavailable: live() ? undefined : this.groupUnavailable.get(dg.id),
        readConflicts: () => getBackendConflicts(live() ?? null),
        readHandle: () => live() ?? null,
        onAddBackend: () => {
          this.formTargetDataGroup = dg.id;
          void this.handleAddDataGroupBackend();
        },
        onRemoveBackend: (id) => { void this.handleRemoveDataGroupBackend(dg.id, id); },
        onEditBackend: (b) => this.openBackendParamEditor('data', dg.id, b),
        onPauseBackend: (id, paused) => { void this.handlePauseDataGroupBackend(dg.id, id, paused); },
        onRetryBackend: supportsBackendRetry(live())
          ? (id) => { void this.handleRetryBackend(id, dg.id); }
          : undefined,
        onRemoveGroup: (opts) => { void this.handleRemoveDataGroup(dg.id, opts); },
      }));
    }

    if (this.dataGroups.length === 0) {
      list.appendChild(el('div', { className: 'zfui-empty' }, '暂无数据同步组'));
    }
    section.appendChild(list);

    const addDgBtn = el('button', { className: 'zfui-btn zfui-btn-primary' }, '+ 新增数据同步组');
    on(addDgBtn, 'click', () => { void this.handleAddDataGroup(); });
    section.appendChild(addDgBtn);
    section.appendChild(this.buildLocalResetBlock());

    return section;
  }

  /** Standalone data-sync group rendered through the same card component. */
  private buildDataSyncView(): HTMLElement {
    const section = el('div', { className: 'zfui-section' });
    section.appendChild(el('div', { className: 'zfui-section-title' }, '🔗 数据同步组'));

    const group = this.dataGroup;
    const list = el('div', { className: 'zfui-group-list' });
    list.appendChild(this.buildGroupCard({
      kind: 'data',
      id: group?.groupId ?? 'default',
      name: null,
      backends: this.dataBackends,
      // Standalone data-sync mode keeps its read-only local primary row.
      showLocalPrimary: true,
      read: () => {
        if (!group) return null;
        const states = group.getBackendSyncStates();
        return {
          statuses: group.getSyncStatuses(),
          failed: collectFailedBackends(states),
          pending: this.pendingDataGroups.has(group.groupId),
          progressNote: formatBackendProgress(states),
        };
      },
      readStates: () => group?.getBackendSyncStates(),
      readConflicts: () => getBackendConflicts(group ?? null),
      readHandle: () => group ?? null,
      onAddBackend: () => { void this.handleAddBackend(); },
      onRemoveBackend: (id) => { void this.handleRemoveBackend(id); },
      onEditBackend: (b) => this.openBackendParamEditor('data', group?.groupId ?? 'default', b),
      onPauseBackend: (id, paused) => { void this.handlePauseBackend(id, paused); },
      onRetryBackend: supportsBackendRetry(group)
        ? (id) => { void this.handleRetryBackend(id); }
        : undefined,
    }));
    section.appendChild(list);
    section.appendChild(this.buildLocalResetBlock());

    return section;
  }

  /** Read the config repo's per-backend state when the core provides it. */
  private readConfigBackendStates(): Map<string, BackendSyncState> | undefined {
    return (this.repo as RepoWithBackendSyncState | null)?.getBackendSyncStates?.();
  }

  /**
   * One card for any sync group. Shared parts — kind badge, display name +
   * inline rename, unified status line, backend rows with failure labels,
   * add/remove actions — are always rendered; `kind` only adds the
   * config-specific block and the data-group delete action.
   */
  private buildGroupCard(spec: GroupCardSpec): HTMLElement {
    const isConfig = spec.kind === 'config';
    const card = el('div', { className: `zfui-group-card zfui-group-card-${spec.kind}` });

    const nameRow = el('div', { className: 'zfui-group-name-row' });
    nameRow.appendChild(el('span', {
      className: `zfui-badge zfui-group-kind zfui-group-kind-${spec.kind}`,
    }, isConfig ? '⚙ 配置组' : '📦 数据组'));
    const fallbackName = isConfig ? '配置同步组' : spec.id;
    if (this.isEditingGroupName(spec.id)) {
      nameRow.appendChild(el('div', { className: 'zfui-group-card-name' }, spec.name || fallbackName));
      nameRow.appendChild(this.buildGroupNameEditor(
        spec.id,
        spec.name ?? '',
        isConfig ? '配置同步组名称' : '数据同步组名称',
      ));
    } else {
      nameRow.appendChild(el('div', { className: 'zfui-group-card-name' }, spec.name || fallbackName));
      if (spec.name) nameRow.appendChild(el('span', { className: 'zfui-group-id' }, `id: ${spec.id}`));
      const editNameBtn = el('button', {
        className: 'zfui-btn zfui-btn-secondary zfui-btn-sm zfui-group-name-btn',
        type: 'button',
        title: '编辑该组的显示名称（只改描述符，不影响后端与同步）',
      }, '编辑');
      on(editNameBtn, 'click', () => this.startGroupNameEdit(spec.id, spec.name ?? ''));
      nameRow.appendChild(editNameBtn);
    }
    card.appendChild(nameRow);
    card.appendChild(el('div', { className: 'zfui-group-kind-hint' },
      isConfig
        ? '承载配置与元数据：nodes / shared / .config / .meta'
        : '承载本组应用数据；.meta 仅保存墓碑、版本与冲突'));

    // Unified status line: pair counts plus every descriptor that failed to
    // connect (a failed backend has no pair and would otherwise be invisible).
    card.appendChild(this.buildStatusRow(spec.read, spec.unavailable));

    const conflicts = spec.readConflicts?.() ?? [];
    if (conflicts.length > 0) {
      card.appendChild(this.buildBoundaryConflictBlock(spec, conflicts));
    }

    const identityBlock = this.buildIdentityCandidateBlock(spec);
    if (identityBlock) card.appendChild(identityBlock);

    const states = spec.readStates?.();
    const list = el('ul', { className: 'zfui-backend-list' });
    if (spec.showLocalPrimary) {
      list.appendChild(this.buildLocalBackendItem(
        localStoreNameFor(isConfig ? 'config' : 'data', this.props.appId, spec.id),
      ));
    }
    if (spec.backends.length === 0) {
      list.appendChild(el('li', {
        className: 'zfui-backend-item',
        style: 'color:#9ca3af;font-size:12px',
      }, '（无后端）'));
    } else {
      for (const b of spec.backends) {
        // Per-backend state tells us whether each *listed* descriptor actually
        // got a sync pair (a backend whose options are invalid gets none).
        list.appendChild(this.buildBackendItem(
          b.id, b.type, b.options ?? {}, b.description, true,
          spec.onRemoveBackend ? () => spec.onRemoveBackend!(b.id) : undefined,
          states?.get(b.id)?.error,
          spec.onEditBackend ? () => spec.onEditBackend!(b) : undefined,
          b.paused === true,
          spec.onPauseBackend ? (next) => spec.onPauseBackend!(b.id, next) : undefined,
          states?.get(b.id)?.syncProgress,
          (states?.get(b.id) as { firstSync?: FirstSyncLike } | undefined)?.firstSync,
          spec.onRetryBackend ? () => spec.onRetryBackend!(b.id) : undefined,
          Boolean(states?.get(b.id)?.pairId),
        ));
      }
    }
    card.appendChild(list);

    if (isConfig && spec.configExtras) {
      const extra = spec.configExtras();
      if (extra) card.appendChild(extra);
    }

    const actions = el('div', { className: 'zfui-group-card-actions' });
    let removeConfirm: HTMLElement | null = null;
    const addBtn = el('button', { className: 'zfui-btn zfui-btn-primary' }, '+ 添加后端');
    on(addBtn, 'click', () => spec.onAddBackend());
    actions.appendChild(addBtn);

    if (spec.onRemoveGroup) {
      const storeName = localStoreNameFor(spec.kind, this.props.appId, spec.id);
      const removeGroupBtn = el('button', { className: 'zfui-btn zfui-btn-danger' }, '🗑 删除组');

      // 内联确认条（替代 window.confirm）：确认文案和「同时删除本机库」都要
      // 能同时看见——confirm 弹窗里塞不了勾选项，而这件事有不可逆后果。
      const confirmBox = el('div', {
        className: 'zfui-group-remove-confirm',
        style: 'display:none;margin-top:8px;padding:10px 12px;border:1px solid #fecaca;'
          + 'background:#fef2f2;border-radius:6px;font-size:12px;line-height:1.7;color:#7f1d1d;',
      });
      confirmBox.appendChild(el('div', { style: 'font-weight:600;margin-bottom:4px;' },
        `删除数据同步组「${spec.name ?? spec.id}」？`));
      for (const line of [
        '· 远端（Gitee / RemoteStorage 等）里的这份组登记会被删除，其它设备也会失去该组配置',
        '· 组内后端的数据文件不会被搬运或删除',
      ]) {
        confirmBox.appendChild(el('div', {}, line));
      }

      const localWrap = el('label', {
        style: 'display:flex;gap:6px;align-items:flex-start;margin:6px 0 8px;cursor:pointer;',
      });
      const localCb = el('input', { type: 'checkbox', style: 'margin-top:3px;' }) as HTMLInputElement;
      localCb.checked = false; // 默认不勾：删本机数据不可逆
      const localText = el('div', {}, localStoreDeleteHintText(storeName));
      localWrap.appendChild(localCb);
      localWrap.appendChild(localText);
      confirmBox.appendChild(localWrap);

      const btnRow = el('div', { style: 'display:flex;gap:8px;' });
      const okBtn = el('button', { className: 'zfui-btn zfui-btn-danger' }, '确定删除');
      const cancelBtn = el('button', { className: 'zfui-btn' }, '取消');
      btnRow.appendChild(okBtn);
      btnRow.appendChild(cancelBtn);
      confirmBox.appendChild(btnRow);

      const hideConfirm = () => {
        confirmBox.setAttribute('style', 'display:none;margin-top:8px;padding:10px 12px;'
          + 'border:1px solid #fecaca;background:#fef2f2;border-radius:6px;font-size:12px;'
          + 'line-height:1.7;color:#7f1d1d;');
        localCb.checked = false;
        okBtn.removeAttribute('disabled');
        okBtn.textContent = '确定删除';
      };

      on(removeGroupBtn, 'click', () => {
        confirmBox.setAttribute('style', 'display:block;margin-top:8px;padding:10px 12px;'
          + 'border:1px solid #fecaca;background:#fef2f2;border-radius:6px;font-size:12px;'
          + 'line-height:1.7;color:#7f1d1d;');
        removeGroupBtn.setAttribute('disabled', '');
      });
      on(cancelBtn, 'click', () => {
        hideConfirm();
        removeGroupBtn.removeAttribute('disabled');
      });
      on(okBtn, 'click', () => {
        okBtn.setAttribute('disabled', '');
        okBtn.textContent = '删除中…';
        spec.onRemoveGroup!({ deleteLocalStore: localCb.checked });
      });

      actions.appendChild(removeGroupBtn);
      removeConfirm = confirmBox;
    }
    card.appendChild(actions);
    if (removeConfirm) card.appendChild(removeConfirm);

    return card;
  }

  /**
   * 「实例身份候选」块：把本组身份的所有来源摊开（本地 / 引导副本 / 每个远端根），
   * 由用户决定使用哪个值。只有候选互相矛盾时才出现，绝不静默择一。
   */
  private buildIdentityCandidateBlock(spec: GroupCardSpec): HTMLElement | null {
    const handle = spec.readHandle?.() ?? null;
    const candidates = getIdentityCandidates(handle);
    const current = handle?.getGroupInstanceId?.();
    const unsettled = isIdentityUnsettled(handle);

    // 只有一个值且没有分歧 → 不需要用户裁决，不占版面。
    const distinct = Array.from(new Set(candidates.map((c) => c.instanceId)));
    if (candidates.length === 0 || (!unsettled && distinct.length <= 1)) return null;

    const notice = el('div', {
      className: 'zfui-group-notice zfui-group-identity',
      style: 'border:1px solid #f59e0b;background:#fffbeb;padding:12px;border-radius:6px;margin:8px 0;',
    });
    notice.appendChild(el('div', { className: 'zfui-section-title', style: 'color:#b45309' },
      `⚠️ 实例 ID 不一致 · ${distinct.length} 个不同值，需要你决定`));

    notice.appendChild(el('div', {
      style: 'font-size:12px;color:#92400e;line-height:1.7;margin-bottom:8px',
    }, '同一个逻辑组（kind 与 id 相同）在不同的设备/环境里各自生成过实例 ID，'
      + '这些值散布在本地描述符、配置组的引导副本和各个远端根的 `.meta/group.json` 里。'
      + '实例 ID 决定「谁可以同步这个远端根」，不一致会导致后端被跳过。'
      + '下面把每个来源的原始值都列出来（不做任何自动选择）；'
      + '由你决定本组用哪个值，改写范围也由你选。'));

    // 表格：来源 / 持有者 / 完整实例 ID
    const table = el('div', { style: 'font-size:12px;color:#78350f;line-height:1.7' });
    for (const c of candidates) {
      const owner = c.source === 'local'
        ? '本机本地 .meta/group.json'
        : c.source === 'bootstrap'
          ? '配置组引导副本 .config/app-data-groups'
          : `远端根 ${c.backendId ?? '?'}`;
      const isCurrent = !!current && c.instanceId === current;
      const row = el('div', {
        style: `display:flex;gap:8px;flex-wrap:wrap;padding:3px 0;border-top:1px dashed #fcd34d${isCurrent ? ';font-weight:600' : ''}`,
      });
      row.appendChild(el('span', { style: 'min-width:150px' }, owner));
      row.appendChild(el('span', {
        style: 'font-family:ui-monospace,SFMono-Regular,Menlo,monospace',
        title: c.instanceId,
      }, c.instanceId));
      if (c.rootCount > 1) row.appendChild(el('span', { style: 'color:#b45309' }, `（${c.rootCount} 个根持有）`));
      if (isCurrent) row.appendChild(el('span', { style: 'color:#059669' }, '← 本组当前使用'));
      table.appendChild(row);
    }
    notice.appendChild(table);

    notice.appendChild(el('div', {
      style: 'font-size:12px;color:#92400e;line-height:1.7;margin:8px 0',
    }, '选择某个值后：本组立即改用它；「同时统一所有根」会把本组所有 kind/id 相同的远端根一起写成该值'
      + '（kind 或 id 不同的根一律不动，并会逐根告诉你结果）。改写远端会覆盖 `group.json`，但不动任何数据文件。'));

    // 每个不同值一组按钮
    const groups = new Map<string, IdentityCandidateInfo[]>();
    for (const c of candidates) {
      const list = groups.get(c.instanceId) ?? [];
      list.push(c);
      groups.set(c.instanceId, list);
    }

    for (const [value, owners] of groups) {
      const rowBox = el('div', {
        style: 'border-top:1px dashed #fcd34d;padding:8px 0;display:flex;gap:8px;flex-wrap:wrap;align-items:center',
      });
      rowBox.appendChild(el('div', {
        style: 'font-size:12px;color:#78350f;flex:1 1 260px;line-height:1.6',
      }, `${shortInstanceId(value)} · 来自 ${owners.map((c) => c.source === 'remote' ? `远端根 ${c.backendId}` : c.source === 'bootstrap' ? '引导副本' : '本地').join('、')}`));

      const adoptLocal = el('button', {
        className: 'zfui-btn zfui-btn-secondary zfui-btn-sm',
        type: 'button',
      }, '本组设为该值（不改远端）');
      on(adoptLocal, 'click', () => {
        void this.handleSetInstanceId(spec, value, false, candidates);
      });
      rowBox.appendChild(adoptLocal);

      const adoptAll = el('button', {
        className: 'zfui-btn zfui-btn-danger zfui-btn-sm',
        type: 'button',
      }, '设为该值并统一本组所有根');
      on(adoptAll, 'click', () => {
        void this.handleSetInstanceId(spec, value, true, candidates);
      });
      rowBox.appendChild(adoptAll);

      if (value === current) {
        rowBox.appendChild(el('div', { style: 'font-size:12px;color:#059669' }, '本组已在用'));
      }
      notice.appendChild(rowBox);
    }

    return notice;
  }

  /**
   * 用户确认后设置本组实例 ID。确认框里列出「将写入哪里」和「会影响哪些根」，
   * 执行后逐根汇报成功/失败（不做任何静默改写）。
   */
  private async handleSetInstanceId(
    spec: GroupCardSpec,
    instanceId: string,
    rewriteRoots: boolean,
    candidates: IdentityCandidateInfo[],
  ): Promise<void> {
    const roots = candidates.filter((c) => c.source === 'remote' && c.backendId);
    const changedRoots = rewriteRoots
      ? roots.filter((r) => r.instanceId !== instanceId).map((r) => `· 远端根 ${r.backendId}（${shortInstanceId(r.instanceId)} → ${shortInstanceId(instanceId)}）`)
      : [];
    const lines = [
      `组：${spec.kind === 'config' ? '配置组' : '数据组'} ${spec.name || spec.id}（id=${spec.id}）`,
      `目标实例 ID：${instanceId}`,
      '',
      '写入范围：',
      '· 本机 .meta/group.json（本组的身份）',
      '· 配置组引导副本里的 instanceId（下次重建时沿用它）',
      rewriteRoots
        ? (changedRoots.length > 0
          ? '· 以下远端根会被改写：\n' + changedRoots.join('\n')
          : '· 远端根已经是该值，不会重复写入')
        : '· 远端根不改动（仅本组使用该值，远端不一致时对应后端仍会被跳过）',
      '',
      '远端改写只覆盖 .meta/group.json，不搬运、不删除任何数据文件。',
      '确定执行吗？',
    ];
    const confirmFn = (msg: string) => window.confirm(msg);
    if (!confirmFn(lines.join('\n'))) return;

    const result: SetGroupInstanceIdOutcome = await setGroupInstanceId(spec.readHandle?.() ?? null, instanceId, { rewriteRoots });
    const detail = this.formatInstanceIdOutcome(result, instanceId);
    if (!result.ok) {
      window.alert(detail);
      return;
    }
    window.alert(`${detail}\n\n页面将刷新并重新连接。`);
    window.location.reload();
  }

  private formatInstanceIdOutcome(result: SetGroupInstanceIdOutcome, instanceId: string): string {
    const lines = [result.ok ? `已把本组实例 ID 设为 ${instanceId}` : `设置实例 ID 失败：${result.reason ?? '未知原因'}`];
    if (result.roots.length > 0) {
      lines.push('远端根结果：');
      for (const r of result.roots) {
        lines.push(r.ok
          ? `✔ ${r.backendId}${r.before && r.before !== instanceId ? `（${shortInstanceId(r.before)} → ${shortInstanceId(instanceId)}）` : '（已是该值，未重复写）'}`
          : `✘ ${r.backendId}：${r.reason ?? '未知原因'}`);
      }
    }
    return lines.join('\n');
  }

  /**
   * 「同步边界冲突」提示：本组有后端因为远端根属于另一个同步组（组类型不匹配
   * 或 instanceId 不一致）而被跳过。给出原因清单 + 清除本页配置的入口。
   */
  private buildBoundaryConflictBlock(
    spec: GroupCardSpec,
    conflicts: BackendConflictInfo[],
  ): HTMLElement {
    const notice = el('div', {
      className: 'zfui-group-notice zfui-group-conflict',
      style: 'border:1px solid #dc2626;background:#fef2f2;padding:12px;border-radius:6px;margin:8px 0;',
    });
    notice.appendChild(el('div', { className: 'zfui-section-title', style: 'color:#b91c1c' },
      `⚠️ 同步边界冲突 · ${conflicts.length} 个后端已跳过`));
    notice.appendChild(el('div', {
      style: 'font-size:12px;color:#991b1b;line-height:1.7;margin-bottom:8px',
    }, '`.meta/group.json` 里的身份决定「谁可以同步这个远端根」。判定依次看：'
      + 'kind（config/data 组类型）→ id（组标识）→ instanceId（实例身份 UUID，每台设备/每个 origin 各自生成）。'
      + '任一项不一致，后端就会被跳过，不会搬运或删除任何远端文件。'
      + '如果几个应用只是同一份数据的不同前端，可以点「加入同一个共享根」：各写各的 alias、保留各自身份，不修改远端 group.json。'
      + '下面把两侧身份全部列出；能就地对齐的给按钮（改写前会再确认一次），不能的会写明原因。'));

    for (const c of conflicts) {
      const row = el('div', {
        style: 'border-top:1px dashed #fca5a5;padding:8px 0;font-size:12px;color:#7f1d1d;line-height:1.7',
      });
      row.appendChild(el('div', { style: 'font-weight:600' }, `后端 ${c.backendId}`));
      row.appendChild(el('div', { style: 'color:#b91c1c' }, `原因：${c.reason}`));
      row.appendChild(el('div', {}, `远端根：${formatIdentity(c.remote)}`));
      row.appendChild(el('div', {}, `本组：${formatIdentity(c.local)}`));

      const actions = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin-top:6px' });
      if (c.canJoinSharedRoot) {
        const join = el('button', { className: 'zfui-btn zfui-btn-secondary zfui-btn-sm' },
          '加入同一个共享根（保留本组身份）');
        join.title = '在远端 .meta/aliases/ 写一份本组 alias；不改远端 group.json。'
          + '加入后两个组会共同同步这个远端根里的同一份数据。';
        on(join, 'click', () => {
          void this.handleResolveConflict(spec, c, 'join-shared-root');
        });
        actions.appendChild(join);
      }
      if (c.canAdoptRemoteInstance) {
        const adopt = el('button', { className: 'zfui-btn zfui-btn-secondary zfui-btn-sm' },
          '采用远端实例身份（只改本组 instanceId）');
        on(adopt, 'click', () => {
          void this.handleResolveConflict(spec, c, 'adopt-remote-instance');
        });
        actions.appendChild(adopt);
      }
      if (c.canRewriteRemoteIdentity) {
        const rewrite = el('button', { className: 'zfui-btn zfui-btn-danger zfui-btn-sm' },
          '把远端身份改写成本组（改远端 group.json）');
        on(rewrite, 'click', () => {
          void this.handleResolveConflict(spec, c, 'rewrite-remote-identity');
        });
        actions.appendChild(rewrite);
      }
      if (!c.canJoinSharedRoot && !c.canAdoptRemoteInstance && !c.canRewriteRemoteIdentity) {
        actions.appendChild(el('div', { style: 'color:#7f1d1d' },
          '两侧 kind 或 id 无法相互对齐（或远端身份读不完整），本页不给自动改写：'
          + '请给本组换一个专属的远端根，或到占用该根的那个组里解除绑定。'));
      }
      row.appendChild(actions);
      notice.appendChild(row);
    }

    const foot = el('div', { style: 'margin-top:8px;font-size:12px;color:#7f1d1d;line-height:1.7' },
      '另一种做法：彻底放弃本页的本地身份，清除本页同步组配置后重新连接（会重建本地库，远端文件不动）。');
    notice.appendChild(foot);
    const btn = el('button', { className: 'zfui-btn zfui-btn-danger' }, '🧹 清除本页同步组配置');
    on(btn, 'click', () => {
      void this.handleClearLocalConfig({
        kind: spec.kind,
        groupId: spec.id,
        skipped: conflicts.map((c) => ({ backendId: c.backendId, reason: c.reason })),
      });
    });
    notice.appendChild(btn);
    return notice;
  }

  /**
   * 用户点按钮后：把两侧身份与影响范围完整摊开并要求确认，再调用库层对齐。
   * 采用远端身份 = 只改本组 instanceId（本地库、id、kind 都不变，无损）。
   * 改写远端身份 = 直接把远端 `/.meta/group.json` 的 kind/id/instanceId 覆盖成本组的值。
   */
  private async handleResolveConflict(
    spec: GroupCardSpec,
    conflict: BackendConflictInfo,
    mode: 'adopt-remote-instance' | 'rewrite-remote-identity' | 'join-shared-root',
  ): Promise<void> {
    const lines = [
      `后端 ${conflict.backendId} 的远端根与「${spec.kind} 组 ${spec.id}」身份不一致。`,
      '',
      `远端根：${formatIdentity(conflict.remote)}`,
      `本组：${formatIdentity(conflict.local)}`,
      '',
      mode === 'adopt-remote-instance'
        ? '将执行：采用远端实例身份 —— 只把本组的 instanceId 改成远端的值，本地库、组 id、kind 保持不变，远端文件不改动。'
        : mode === 'join-shared-root'
          ? '将执行：把本组作为 alias 加入这个共享根 —— 只写本组自己的 `.meta/aliases/{instanceId}.json`，'
            + '保留本组和远端各自的 instanceId，不改远端 `group.json`。加入后两个组会共同同步这个远端根里的同一份数据。'
          : '将执行：把远端 `/.meta/group.json` 的 kind / id / instanceId 覆盖成本组的值 —— 这会改写远端根的身份，'
            + '原本认领它的那个同步组将不再能同步它（对方之后会看到同样的冲突提示）。远端文件内容不改动。',
      '',
      '执行后本页会刷新并重新连接该后端。确定继续？',
    ];
    if (!window.confirm(lines.join('\n'))) return;

    const result = await resolveBackendConflict(spec.readHandle?.() ?? null, conflict.backendId, mode);
    if (!result.ok) {
      window.alert(`身份对齐失败，未做任何改动：\n${result.reason ?? '未知原因'}`);
      return;
    }
    window.alert(mode === 'join-shared-root'
      ? '已写入 alias。页面将刷新并重新连接该后端。'
      : '已对齐身份。页面将刷新并重新连接该后端。');
    window.location.reload();
  }

  /**
   * 区块底部的「重置本页配置」入口：给没有冲突提示、但本地状态已经乱掉的页面
   * 留一条人工出路（例如上次删除被其它标签页 blocked）。
   */
  private buildLocalResetBlock(): HTMLElement {
    const wrap = el('div', {
      className: 'zfui-local-reset',
      style: 'margin-top:12px;padding:10px 12px;border:1px dashed #cbd5e1;border-radius:6px;'
        + 'font-size:12px;color:#475569;line-height:1.7;',
    });
    wrap.appendChild(el('div', { style: 'font-weight:600;margin-bottom:4px;color:#334155' },
      '本页配置异常？'));
    wrap.appendChild(el('div', { style: 'margin-bottom:8px' },
      '清除本页（当前浏览器）的同步组配置：配置组与全部数据组的本地 IndexedDB、本页保存的后端信息。'
      + '远端副本不受影响，刷新后重新选择后端即可。'));
    const btn = el('button', { className: 'zfui-btn zfui-btn-secondary zfui-btn-sm' }, '🧹 清除本页同步组配置');
    on(btn, 'click', () => { void this.handleClearLocalConfig(null); });
    wrap.appendChild(btn);
    return wrap;
  }

  /**
   * 清除本页该应用的同步组配置。
   *
   * 顺序很重要：先 dispose 已打开的组（否则同页面的 deleteDatabase 会一直
   * blocked），再删库，最后清 localStorage / sessionStorage / cookie 里的后端信息
   * 与重建登记，然后刷新。
   */
  private async handleClearLocalConfig(
    context: { kind: 'config' | 'data'; groupId: string; skipped: SkippedBackend[] } | null,
  ): Promise<void> {
    const appId = this.props.appId;
    const groupIds = this.dataGroups.map((d) => d.id);
    const lines = [
      `将清除本页（当前浏览器）的同步组配置：`,
      `· 配置组本地副本：zen-fs-config-config-${appId}`,
      `· 数据组本地副本：${groupIds.length === 0 ? '（无）' : groupIds.map((id) => `zen-fs-config-data-${appId}-${id}`).join('、')}`,
      `· 本页保存的后端信息与本地存储重建登记`,
      '',
      '本操作会先停止本页的同步、断开所有组，再只删本地副本；',
      '远端 Gitee / RemoteStorage 等副本不会被删除，也不会被搬运。',
      '要删除「组」本身（含远端登记）请用卡片上的「🗑 删除组」。',
      '清除后页面会刷新，需要重新选择或填写后端配置。',
    ];
    if (context) {
      lines.push('', `触发原因：组 ${context.groupId} 有 ${context.skipped.length} 个后端与远端组边界不一致`);
      for (const s of context.skipped) lines.push(`  · ${s.backendId}：${s.reason}`);
    }
    lines.push('', '确定继续？');
    if (!window.confirm(lines.join('\n'))) return;

    this.stopStatusTimer();
    await this.disposeAllGroups();

    let result;
    try {
      result = await clearLocalSyncConfig(appId, {
        groupIds,
        extraStorageKeys: [STORAGE_KEY],
      });
    } catch (err) {
      window.alert(`清除失败：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    // sessionStorage / cookie 层的后端信息也一并清掉（localStorage 已由上面处理）。
    this.clearBackendInfo();

    if (!result.ok) {
      window.alert(
        `已删除 ${result.databases.filter((d) => d.deleted).length} 个本地库，`
        + `但以下库删除失败（通常是被其它标签页占用）：\n${result.failed.join('\n')}\n\n`
        + '请关闭其它打开本应用的标签页，然后刷新页面再试。',
      );
      return;
    }
    window.location.reload();
  }

  /**
   * 断开本页所有已打开的组（删除本地库前必须做，否则会 blocked）。
   *
   * 顺序（决定语义）：先停同步、再拆连接、最后才删库。
   * 配置组的 `dispose()` 会停掉 syncEngine / watch / 待推送定时器，并等
   * 进行中的同步结束；不先停就这么删库，同步可能仍在跑，把「本页清理」
   * 变成「远端也跟着变」。数据组同样先 dispose 再删。
   */
  private async disposeAllGroups(): Promise<void> {
    this.stopStatusTimer();
    if (this.repo) {
      try {
        await this.repo.dispose();
      } catch (err) {
        console.warn('[zen-fs-config-ui] 配置组 dispose 失败（继续删除本地库）:', err);
      }
      this.repo = null;
    }
    const groups = new Set<AppDataGroup>();
    for (const g of this.groupInstances.values()) groups.add(g);
    if (this.dataGroup) groups.add(this.dataGroup);
    for (const g of groups) {
      try {
        await g.dispose();
      } catch (err) {
        console.warn('[zen-fs-config-ui] dispose 失败（继续删除本地库）:', err);
      }
    }
    this.groupInstances.clear();
    this.dataGroup = null;
  }

  /** Legacy `app-data` notice — a config-group-only block. */
  private buildLegacyAppDataNotice(): HTMLElement | null {
    if (!this.legacyAppData) return null;
    const notice = el('div', {
      className: 'zfui-group-notice',
      style: 'border:1px solid #f59e0b;background:#fffbeb;padding:12px;border-radius:6px;margin-bottom:8px;',
    });
    notice.appendChild(el('div', { className: 'zfui-section-title' }, '⚠️ 检测到旧版遗留数据组'));
    notice.appendChild(el('div', {
      style: 'font-size:12px;color:#92400e;line-height:1.6;margin-bottom:8px',
    }, '旧版 dir-struct-gen 自动创建的 app-data 组（后端 rs-app）仍保存在配置里。可将其后端迁移到 default 组后删除该组；只删除本地描述符，不会删除远端 app_data/folders 中的文件，上传仍可继续。'));
    const migrateBtn = el('button', { className: 'zfui-btn zfui-btn-danger' }, '迁移并清理');
    let confirming = false;
    on(migrateBtn, 'click', () => {
      if (confirming) {
        confirming = false;
        migrateBtn.textContent = '迁移并清理';
        void this.handleMigrateLegacyAppData();
      } else {
        confirming = true;
        migrateBtn.textContent = '确定迁移?';
        window.setTimeout(() => {
          confirming = false;
          migrateBtn.textContent = '迁移并清理';
        }, 3000);
      }
    });
    notice.appendChild(migrateBtn);
    return notice;
  }

  // ── Per-group sync status ────────────────────────────────────────────

  /**
   * Build a status row bound to one group. `read` is called repeatedly (timer
   * + manual refresh) and must never instantiate a group — it only reads from
   * an already-live instance, or returns null when there is none.
   */
  private buildStatusRow(
    read: () => GroupStatusSnapshot | null,
    unavailable?: string,
  ): HTMLElement {
    const wrap = el('div', { className: 'zfui-status-block' });
    const line = el('div', { className: 'zfui-status-line' });
    const textEl = el('span', {}, '读取同步状态…');
    const refreshBtn = el('button', {
      className: 'zfui-status-refresh',
      type: 'button',
      title: '重新读取本组同步状态（不会触发同步）',
    }, '↻ 刷新状态');
    on(refreshBtn, 'click', () => this.updateStatusRows());
    line.appendChild(textEl);
    line.appendChild(refreshBtn);
    const detailEl = el('div', { className: 'zfui-status-detail' });
    wrap.appendChild(line);
    wrap.appendChild(detailEl);
    this.statusRefs.push({ textEl, detailEl, read, unavailable });
    return wrap;
  }

  /** Refresh all visible status rows from their live group instances. */
  private updateStatusRows(): void {
    if (this.destroyed) return;
    for (const ref of this.statusRefs) {
      if (ref.unavailable) {
        ref.textEl.textContent = `未连接 · ${ref.unavailable}`;
        ref.textEl.parentElement?.classList.add('err');
        ref.detailEl.textContent = '';
        continue;
      }
      let snapshot: GroupStatusSnapshot | null = null;
      try {
        snapshot = ref.read();
      } catch (err) {
        ref.textEl.textContent = '同步状态读取失败 · '
          + (err instanceof Error ? err.message : String(err));
        ref.textEl.parentElement?.classList.add('err');
        ref.detailEl.textContent = '';
        continue;
      }
      if (!snapshot) {
        ref.textEl.textContent = '未连接 · 该组没有当前会话的实例，暂无实时状态';
        ref.textEl.parentElement?.classList.add('err');
        ref.detailEl.textContent = '';
        continue;
      }
      if (snapshot.pending) {
        // 信号①已到、信号②未到：明确说明「本地可用、远端在校验」。
        // 有进展就把它显示出来 —— 手机冷缓存要预载整仓库内容，慢不等于坏。
        const progress = snapshot.progressNote;
        ref.textEl.textContent = progress
          ? `远端校验中 · ${progress}`
          : '远端校验中 · connect 已返回，副本尚未建对';
        ref.textEl.parentElement?.classList.remove('err');
        ref.detailEl.textContent = progress
          ? '本地配置可正常读写；远端仍在推进，连续 1 分钟没有进展才算失败。'
          : '本地配置可正常读写；后台完成远端身份校验后再建同步对。';
        continue;
      }
      const { text, error } = formatSyncStatuses(snapshot.statuses);
      const failed = snapshot.failed;
      // A backend that failed to connect has no pair, so the pair count alone
      // would silently understate what the card lists. Name it explicitly.
      if (failed.length > 0) {
        ref.textEl.parentElement?.classList.add('err');
      } else {
        ref.textEl.parentElement?.classList.remove('err');
      }
      ref.textEl.textContent = text + formatBackendFailureSummary(failed);
      const detailParts: string[] = [];
      if (snapshot.replicaNote) detailParts.push(snapshot.replicaNote);
      if (snapshot.progressNote) detailParts.push(`进行中：${snapshot.progressNote}`);
      if (failed.length > 0) detailParts.push(formatBackendFailureDetail(failed));
      if (error) detailParts.push(`最后错误 ${fmtClock(error.timestamp)} · ${String(error.message).slice(0, 120)}`);
      ref.detailEl.textContent = detailParts.join('\n');
    }
  }

  private ensureStatusTimer(): void {
    if (this.statusTimer !== null || this.destroyed || this.statusRefs.length === 0) return;
    this.statusTimer = window.setInterval(() => this.updateStatusRows(), STATUS_REFRESH_MS);
  }

  private stopStatusTimer(): void {
    if (this.statusTimer !== null) {
      window.clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
  }

  /**
   * 整块面板的纯 loading：首次连上之前本来就没别的信息，至少把已等待时长摊开，
   * 免得只有一个静止的文案让人以为卡死了。文案本身不编阶段（这时候也拿不到）。
   */
  private buildLoadingView(label: string): HTMLElement {
    const node = el('div', { className: 'zfui-loading' });
    const text = document.createTextNode(`${label}...`);
    node.appendChild(text);
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      // 下一次 render 会 clear(container)：节点断连就自己停，避免叠定时器。
      if (!node.isConnected) {
        window.clearInterval(timer);
        return;
      }
      const secs = Math.floor((Date.now() - startedAt) / 1000);
      text.data = secs >= 3 ? `${label}... 已等待 ${secs}s` : `${label}...`;
    }, 1000);
    return node;
  }

  private buildErrorView(): HTMLElement {
    const section = el('div', { className: 'zfui-section' });
    section.appendChild(el('div', {
      className: 'zfui-error',
      style: 'white-space:pre-wrap;line-height:1.7',
    }, `连接失败: ${this.error}`));
    const actions = el('div', { className: 'zfui-error-actions' });
    const retryBtn = el('button', { className: 'zfui-btn zfui-btn-primary' }, '重试');
    on(retryBtn, 'click', () => { void this.connect(this.props.backendInfo); });
    actions.appendChild(retryBtn);
    section.appendChild(actions);
    return section;
  }

  // ── Shared builders ──────────────────────────────────────────────────

  private buildLocalBackendItem(storeName?: string): HTMLElement {
    const li = el('li', { className: 'zfui-backend-item zfui-backend-item-primary' });
    const info = el('div', {}, [
      el('span', { className: 'zfui-backend-name' }, 'local-idb'),
      el('span', { className: 'zfui-backend-type' }, localPrimaryTypeLabel(localPrimaryType())),
      el('span', {
        className: 'zfui-badge zfui-badge-primary',
        style: 'margin-left:8px',
        title: LOCAL_PRIMARY_BADGE_TITLE,
      }, LOCAL_PRIMARY_BADGE_TEXT),
    ]);
    if (storeName) {
      // 每个组都有自己的本机库（浏览器里是 IndexedDB），名字按组隔离；写出来才能
      // 判断「数据在哪个库」「清本页配置会清掉什么」。
      info.appendChild(el('div', {
        className: 'zfui-local-store',
        style: 'font-size:11px;color:#9ca3af;margin-top:2px',
        title: LOCAL_PRIMARY_STORE_TITLE,
      }, `本机库 ${storeName}`));
    }
    li.appendChild(info);
    return li;
  }

  private buildBackendItem(
    id: string,
    type: string,
    options: Record<string, unknown>,
    description: string | undefined,
    removable: boolean,
    onRemove?: (id: string) => void,
    syncError?: { message: string; timestamp: number },
    onEdit?: () => void,
    paused = false,
    onPause?: (paused: boolean) => void,
    syncProgress?: { processed: number; total?: number; phase?: string; currentPath?: string },
    firstSync?: FirstSyncLike,
    onRetry?: () => void,
    hasPair = false,
  ): HTMLElement {
    const meta = this.metadata.find(m => m.type === type);
    const label = meta ? `${meta.icon} ${meta.label}` : type;

    // 暂停中的后端不该显示成「错误」：它没在同步，但也没坏。
    const showError = Boolean(syncError) && !paused;
    // 有 pair 还报 error = 某轮同步失败（下一轮照常跑），和「压根没建起同步对」
    // 是两件事：后者才需要（也只能）重试一次连接。
    const noPair = !hasPair;
    const errorHeadline = noPair ? '未建立同步对' : '同步出错（同步对还在）';
    const li = el('li', {
      className: [
        'zfui-backend-item',
        showError ? 'zfui-backend-item-error' : '',
        paused ? 'zfui-backend-item-paused' : '',
      ].filter(Boolean).join(' '),
      title: showError ? `${errorHeadline}：${syncError!.message}` : undefined,
    });
    const info = el('div', {}, [
      el('span', { className: 'zfui-backend-name' }, id),
      el('span', { className: 'zfui-backend-type' }, label),
    ]);
    if (paused) {
      info.appendChild(el('span', {
        className: 'zfui-badge zfui-badge-paused',
        title: '只在本机暂停：不写描述符、不随同步传到其它设备',
      }, '⏸ 已暂停（本机）'));
    }
    if (showError) {
      info.appendChild(el('span', { className: 'zfui-badge zfui-badge-error' }, noPair ? '⚠ 未建立同步对' : '⚠ 同步出错'));
    }
    // 首轮同步（元数据落地）：zen-fs-config ≥ 0.14 里它在 addBackend 返回之后
    // 继续在后台跑，所以这里既要显示「还在同步」，也要显示「哪一轮失败了」。
    const firstSyncBadge = paused || showError ? null : formatFirstSyncBadge(firstSync, syncProgress);
    if (firstSyncBadge) {
      info.appendChild(el('span', {
        className: firstSyncBadge.kind === 'error' ? 'zfui-badge zfui-badge-error' : 'zfui-badge zfui-badge-syncing',
        title: firstSyncBadge.title,
      }, firstSyncBadge.text));
    } else if (syncProgress && !paused && !showError) {
      // 旧版库只有 syncProgress、没有 firstSync 时的兼容路径
      info.appendChild(el('span', {
        className: 'zfui-badge zfui-badge-syncing',
        title: syncProgress.currentPath
          ? `正在处理 ${syncProgress.currentPath}`
          : '这一轮正在同步的文件数',
      }, formatBackendSyncProgress(syncProgress)));
    }
    if (description) {
      info.appendChild(el('div', { style: 'font-size:11px;color:#9ca3af;margin-top:2px' }, description));
    }
    if (showError) {
      info.appendChild(el('div', {
        className: 'zfui-backend-error-detail',
        title: syncError!.message,
      }, `${errorHeadline}：${String(syncError!.message).slice(0, 160)}`));
      if (noPair && onRetry) {
        info.appendChild(el('div', {
          style: 'font-size:11px;color:#9ca3af;margin-top:2px',
        }, '建对是一次性动作，失败后不会自动重试：点右侧「重试连接」再推一次。'));
      }
    } else if (firstSync?.state === 'error') {
      // 同步对还在（之后照常轮询），只是这一轮元数据没落地：单独说清，别混成「连不上」
      info.appendChild(el('div', {
        className: 'zfui-backend-error-detail',
        style: 'color:#b45309',
        title: firstSync.message ?? '首轮同步失败',
      }, `首轮同步失败：${String(firstSync.message ?? '未知原因').slice(0, 160)}`));
    }
    li.appendChild(info);

    const actions = el('div', { className: 'zfui-backend-item-actions' });

    // 「未建立同步对」的唯一恢复路径：库里没有自动重试，只有这个手动一推。
    if (showError && noPair && onRetry) {
      const retryBtn = el('button', {
        className: 'zfui-btn zfui-btn-sm zfui-btn-primary zfui-retry-btn',
        title: '重新连一次这个后端（网络好了以后点这里）',
      }, '🔁 重试连接');
      on(retryBtn, 'click', () => {
        retryBtn.disabled = true;
        retryBtn.textContent = '⏳ 重试中…';
        onRetry();
      });
      actions.appendChild(retryBtn);
    }

    const cfgStr = serializeBackend(type, id, options, description);

    // 始终展示可分享的配置串（只读），方便手动复制 / 在另一端粘贴重连。
    const strInput = el('input', {
      className: 'zfui-cfg-str',
      type: 'text',
    }) as HTMLInputElement;
    strInput.value = cfgStr;
    strInput.readOnly = true;
    strInput.spellcheck = false;
    strInput.title = '配置字符串：可分享或在另一端粘贴以重连';
    li.appendChild(strInput);

    const copyBtn = el('button', {
      className: 'zfui-btn zfui-btn-sm zfui-btn-secondary',
      title: '复制配置字符串（连接信息，可分享/重连）',
    }, '📋 复制配置串');
    let hintEl: HTMLElement | null = null;
    on(copyBtn, 'click', async () => {
      try {
        await navigator.clipboard.writeText(cfgStr);
        copyBtn.textContent = '✓ 已复制';
        setTimeout(() => { copyBtn.textContent = '📋 复制配置串'; }, 1500);
      } catch {
        if (!hintEl) {
          hintEl = el('div', { className: 'zfui-copy-hint' }, cfgStr);
          li.appendChild(hintEl);
          setTimeout(() => { hintEl?.remove(); hintEl = null; }, 5000);
        }
      }
    });
    actions.appendChild(copyBtn);

    if (onEdit && !paused) {
      const editBtn = el('button', {
        className: 'zfui-btn zfui-btn-sm zfui-btn-secondary',
        title: '编辑后端参数（更换远端目标并重建同步对）',
      }, '编辑参数');
      on(editBtn, 'click', onEdit);
      actions.appendChild(editBtn);
    }

    if (onPause) {
      const pauseBtn = el('button', {
        className: 'zfui-btn zfui-btn-sm zfui-btn-secondary zfui-pause-btn',
        title: paused
          ? '恢复同步：立即做一次全量对账，把暂停期间的差异补齐'
          : '暂停这个后端在本机的同步（不写描述符、不影响其它设备；随时可恢复）',
      }, paused ? '▶ 恢复' : '⏸ 暂停');
      on(pauseBtn, 'click', () => onPause(!paused));
      actions.appendChild(pauseBtn);
    }

    if (removable) {
      let confirming = false;
      const removeBtn = el('button', { className: 'zfui-btn zfui-btn-sm zfui-btn-danger' }, '删除');
      on(removeBtn, 'click', () => {
        if (!confirming) {
          confirming = true;
          removeBtn.textContent = '确定?';
          removeBtn.classList.add('zfui-btn-danger-active');
          setTimeout(() => {
            confirming = false;
            removeBtn.textContent = '删除';
            removeBtn.classList.remove('zfui-btn-danger-active');
          }, 3000);
        } else {
          if (onRemove) onRemove(id);
          else void this.handleRemoveBackend(id);
        }
      });
      actions.appendChild(removeBtn);
    }

    li.appendChild(actions);
    return li;
  }
}
