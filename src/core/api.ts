/**
 * Thin wrapper around zen-fs-config so the core doesn't depend on exact
 * import paths and can be tested with mocks.
 */
import type {
  IConfigRepo,
  AppDataGroup,
  AppDataGroupDescriptor,
  AppDataBackendDescriptor,
  BackendDescriptor,
  ConfigSyncGroupDescriptor,
  SyncGroupType,
  ConnectOptions,
  ConnectResult,
  BackendConflictInfo,
  BackendConflictResolution,
  BackendConflictResolutionResult,
} from 'zen-fs-config';
import {
  connect,
  listBackendMetadata,
  LOCAL_IDB_BACKEND_ID,
  deleteDataGroupLocalStore,
  dataGroupLocalStoreName,
  isLocalStorageUnavailableError,
  purgeLocalSyncConfig,
  type BackendMetadata,
  type LocalStoreDeletionResult,
  type PurgeLocalSyncConfigOptions,
  type PurgeLocalSyncConfigResult,
} from 'zen-fs-config';
import type { BackendInfo } from '../types.js';
import {
  createLocalStorageMarker,
  driveInIdle,
  type IdleMigrationCursorLike,
  type IdleMigrationRun,
} from './idle-migration.js';

/** 迁移分片预算：一片 25 ms，足够走完几个目录又不至于掉帧。 */
const VERSION_MIGRATION_IDLE_BUDGET_MS = 25;

/**
 * 两片之间隔 250 ms。游标的预算按「目录条目」切（一条一条推进），
 * 所以一片顶多几十毫秒；冷却只是让它别把提交通道连着占满。
 */
const VERSION_MIGRATION_IDLE_COOLDOWN_MS = 250;

/** 等宿主发话再跑的侧车迁移游标（最新一次连接覆盖前一次）。 */
let pendingVersionMigration: IdleMigrationCursorLike | null = null;

/** 只依赖 `createVersionMigrationCursor` 的结构类型，避免 UI 包硬绑库版本。 */
interface CursorSource {
  createVersionMigrationCursor?: (marker?: unknown) => IdleMigrationCursorLike;
}

/**
 * 把一个「连接时没跑迁移」（`migrateVersionSidecars: false`）的 repo 的迁移
 * 游标登记进来，等宿主喊 `startDeferredVersionMigration()` 再分片跑。
 *
 * 返回 `false` 表示这版库还没有游标接口（或 repo 已关闭），调用方照常工作。
 */
export function scheduleVersionMigration(repo: unknown, opts: { appId: string }): boolean {
  const source = repo as CursorSource | null;
  if (!source || typeof source.createVersionMigrationCursor !== 'function') return false;
  try {
    pendingVersionMigration = source.createVersionMigrationCursor(
      createLocalStorageMarker(opts.appId),
    );
    return true;
  } catch (err) {
    console.warn('[zen-fs-config-ui] cannot register version sidecar migration:', err);
    return false;
  }
}

/**
 * 首屏画完之后，由宿主调用：把挂起的旧命名侧车迁移摊到空闲时间上跑。
 * 返回 `null` 表示这次没有待跑的东西（标记命中，或没连过库）。
 */
export function startDeferredVersionMigration(
  opts: { budgetMs?: number; cooldownMs?: number } = {},
): IdleMigrationRun | null {
  const cursor = pendingVersionMigration;
  if (!cursor) return null;
  pendingVersionMigration = null;
  const run = driveInIdle(cursor, {
    budgetMs: opts.budgetMs ?? VERSION_MIGRATION_IDLE_BUDGET_MS,
    cooldownMs: opts.cooldownMs ?? VERSION_MIGRATION_IDLE_COOLDOWN_MS,
  });
  run.done.catch((err) => {
    console.warn('[zen-fs-config-ui] legacy version sidecar migration failed:', err);
  });
  return run;
}

export interface ApiBackendDescriptor {
  id: string;
  type: string;
  options: Record<string, unknown>;
  description?: string;
}

/**
 * ConfigRepo exposes updateAppDataGroupDescriptor on the concrete class, but
 * the IConfigRepo interface does not declare it. This local interface lets the
 * descriptor-level data-group helpers call it through a typed assertion.
 */
export interface RepoWithAppDataGroups extends IConfigRepo {
  listAppDataGroups(): Promise<AppDataGroupDescriptor[]>;
  getAppDataGroup(id: string): Promise<AppDataGroup>;
  updateAppDataGroupDescriptor(id: string, backends: AppDataBackendDescriptor[]): Promise<void>;
  removeAppDataGroup(id: string): Promise<void>;
}

/**
 * Connect to a sync group. Auto-detects group type from the remote backend.
 *
 * 首次连接**不再**强行传 `groupType`：远端已有标记时按探测结果走；远端是空库时
 * `connect()` 抛 `NeedsInitError`，由上层询问用户后，带 `groupType`（用户已做出的
 * 显式选择）重调。命中 `Group type mismatch … config-sync` 时仍退回按 config-sync
 * 连接，由配置组内部去管数据组。
 */
export async function connectGroup(
  appId: string,
  backendInfo?: BackendInfo,
  nodeId?: string,
  opts?: { initGroupType?: SyncGroupType; deferReplicaSetup?: boolean },
): Promise<ConnectResult> {
  // `deferReplicaSetup` / `initGroupType` 是新增选项：本地 npm 版类型里还没有，
  // 因此按 Record 组装后整体收窄，旧版运行时会忽略未知键。
  const options: Record<string, unknown> = { backendInfo, nodeId };
  if (opts?.initGroupType) options.groupType = opts.initGroupType;
  if (opts?.deferReplicaSetup) options.deferReplicaSetup = true;
  // 旧命名 `.x.version` 侧车迁移是一次性改名，但它要逐目录遍历本地整棵树，
  // 而本地 StoreFS 的每次 stat 都是 readwrite 事务 —— 在首屏窗口里跑会挤占
  // 同一条提交通道。这里只把游标交给「待跑队列」，由宿主在首屏画完之后
  // 调 `startDeferredVersionMigration()` 分片推进。
  options.versionMigrationMarker = createLocalStorageMarker(appId);
  options.scheduleVersionMigration = (cursor: IdleMigrationCursorLike) => {
    pendingVersionMigration = cursor;
  };
  try {
    return await connect(appId, options as unknown as ConnectOptions);
  } catch (err) {
    const message = (err as Error)?.message ?? '';
    if (
      backendInfo
      && message.includes('Group type mismatch')
      && message.includes('config-sync')
    ) {
      return connect(appId, { backendInfo, nodeId, groupType: 'config-sync' });
    }
    throw err;
  }
}

/** Get the sync group type from a connect result. */
export function getGroupType(result: ConnectResult): SyncGroupType {
  return result.groupType;
}

/** List all registered backend types with form metadata. */
export function getBackendMetadataList(): BackendMetadata[] {
  return listBackendMetadata();
}

/**
 * Get the list of config-sync backends (excluding the local primary).
 */
export async function getConfigBackends(repo: IConfigRepo): Promise<BackendDescriptor[]> {
  const meta = await repo.getBackends();
  // zen-fs-config prepends the implicit local primary (`local-idb`) to the
  // descriptor list, but it is the sync *source* and never a removable
  // backend. The card renders it once as a read-only "隐式 source" row, so
  // drop it here to avoid a second, deletable duplicate entry.
  return (meta?.backends ?? []).filter((b) => b.id !== LOCAL_IDB_BACKEND_ID);
}

/**
 * Add a remote backend to the config-sync group as a replica.
 */
export async function addConfigBackend(
  repo: IConfigRepo,
  id: string,
  type: string,
  options: Record<string, unknown>,
  description?: string,
): Promise<void> {
  await repo.addBackend(id, type, options, description);
}

/**
 * Remove a remote replica backend from the config-sync group.
 */
export async function removeConfigBackend(repo: IConfigRepo, id: string): Promise<void> {
  await repo.removeBackend(id);
}

/**
 * 重新接一次某个「有描述符、但没建成同步对」的配置组后端。
 *
 * 建对是一次性动作：Gitee 之类来一发 `Failed to fetch`，pair 就不会被创建，
 * 之后也不会自己再重试。这里给用户一个手动的一推。
 * 旧版库没有该方法 → 明确报错，让用户升级（卡片上也会自动不显示按钮）。
 */
export async function retryConfigBackend(repo: IConfigRepo, id: string): Promise<void> {
  const handle = repo as unknown as { retryBackend?: (id: string) => Promise<void> };
  if (typeof handle.retryBackend !== 'function') {
    throw new Error('当前 zen-fs-config 版本不支持重试连接，请升级依赖后再试');
  }
  await handle.retryBackend(id);
}

/** 当前库是否支持 `retryBackend`（旧版没有 → 卡片上不显示「重试连接」）。 */
export function supportsBackendRetry(handle: unknown): boolean {
  return typeof (handle as { retryBackend?: unknown } | null | undefined)?.retryBackend === 'function';
}

/**
 * 暂停 / 恢复某个配置组后端在**本机**的同步。
 *
 * 暂停只影响这台设备（`.meta/local/paused-backends.json`），不会跟着同步到
 * 别的设备；恢复时库层会立即做一次全量对账。
 * 旧版本库没有该方法 → 明确报错，让用户升级，而不是静默无反应。
 */
export async function setConfigBackendPaused(
  repo: IConfigRepo,
  id: string,
  paused: boolean,
): Promise<void> {
  const handle = repo as unknown as { setBackendPaused?: (id: string, paused: boolean) => Promise<void> };
  if (typeof handle.setBackendPaused !== 'function') {
    throw new Error('当前 zen-fs-config 版本不支持暂停同步，请升级依赖后再试');
  }
  await handle.setBackendPaused(id, paused);
}

/**
 * List data-sync groups under a config-sync repo.
 */
export async function getDataGroups(repo: IConfigRepo): Promise<AppDataGroupDescriptor[]> {
  return repo.listAppDataGroups();
}

/**
 * Get a data-sync group handle (cached instance or load from descriptor).
 * Unlike createDataGroup, this never fails with "group already exists".
 */
export async function getAppDataGroup(repo: IConfigRepo, id: string): Promise<AppDataGroup> {
  return repo.getAppDataGroup(id);
}

/**
 * Delete an entire data-sync group (dispose its instance and remove its
 * descriptor from .meta/app-data-groups/{id}.json).
 */
export async function removeAppDataGroup(repo: IConfigRepo, groupId: string): Promise<void> {
  await (repo as RepoWithAppDataGroups).removeAppDataGroup(groupId);
}

/**
 * Add a backend to a data-sync group at the descriptor level.
 *
 * Like removeAppDataGroupBackend, this does NOT re-instantiate the group, so
 * it works deterministically even when the backend cannot be re-created.
 * Multiple remote backends can be added to the same group this way.
 */
export async function addAppDataGroupBackend(
  repo: IConfigRepo,
  groupId: string,
  backendId: string,
  type: string,
  options: Record<string, unknown>,
  description?: string,
  credential?: { accountBackendId?: string; credentialMode?: 'inline' | 'config'; accessMode?: 'rw' | 'ro' },
): Promise<void> {
  const groups = await repo.listAppDataGroups();
  const dg = groups.find((g) => g.id === groupId);
  if (!dg) throw new Error(`Data group "${groupId}" not found`);
  if (dg.backends.some((b) => b.id === backendId)) {
    throw new Error(`Backend "${backendId}" already exists in data group "${groupId}"`);
  }
  const next = [...dg.backends, {
    id: backendId,
    type,
    options,
    description,
    createdAt: Date.now(),
    ...(credential?.accountBackendId ? { accountBackendId: credential.accountBackendId } : {}),
    ...(credential?.credentialMode ? { credentialMode: credential.credentialMode } : {}),
    ...(credential?.accessMode === 'ro' ? { accessMode: 'ro' as const } : {}),
  }];
  await (repo as RepoWithAppDataGroups).updateAppDataGroupDescriptor(groupId, next);
}

/**
 * 引用模式（credentialMode=config）后端的账号生命周期入口。
 *
 * 旧核心没有这些方法：调用方必须先判断 `typeof repo.xxx === 'function'`，
 * 缺失时退回「改参数重建」的旧路径，不要假设它们一定存在。
 */
export function repoSupportsCredentialLifecycle(repo: IConfigRepo): boolean {
  const r = repo as unknown as Record<string, unknown>;
  return typeof r.refreshAppDataGroupCredentials === 'function'
    && typeof r.convertAppDataGroupCredentialMode === 'function'
    && typeof r.getAppDataGroupCredentialStaleness === 'function';
}

/** 检查哪些后端还连着「过期的账号」。空数组 = 全部最新。 */
export async function getAppDataGroupCredentialStaleness(
  repo: IConfigRepo,
  groupId: string,
): Promise<Array<{ backendId: string; accountBackendId?: string; reason: string }>> {
  const fn = (repo as any).getAppDataGroupCredentialStaleness;
  if (typeof fn !== 'function') return [];
  return fn.call(repo, groupId);
}

/** 用配置组里的最新账号重建引用后端的同步对。 */
export async function refreshDataGroupCredentials(
  repo: IConfigRepo,
  groupId: string,
  backendIds?: string[],
): Promise<string[]> {
  const fn = (repo as any).refreshAppDataGroupCredentials;
  if (typeof fn !== 'function') {
    throw new Error('当前核心版本不支持刷新引用账号（需要 zen-fs-config ≥ 0.11）');
  }
  const res = await fn.call(repo, groupId, backendIds);
  return (res?.refreshed ?? []) as string[];
}

/** 批量转换一个数据组后端的凭证来源。 */
export async function convertDataGroupCredentialMode(
  repo: IConfigRepo,
  groupId: string,
  target: 'config' | 'inline',
  options: { accountBackendIdByType?: Record<string, string>; backendIds?: string[] } = {},
): Promise<{ converted: string[]; skipped: Array<{ backendId: string; reason: string }> }> {
  const fn = (repo as any).convertAppDataGroupCredentialMode;
  if (typeof fn !== 'function') {
    throw new Error('当前核心版本不支持批量转换凭证来源（需要 zen-fs-config ≥ 0.11）');
  }
  return fn.call(repo, groupId, target, options);
}

/**
 * Remove a backend from a data-sync group at the descriptor level.
 *
 * This does NOT re-instantiate the group or its backends. Deleting via
 * getAppDataGroup().removeBackend() fails when a backend (e.g. an old Gitee
 * entry) cannot be re-instantiated, because init() skips failed backends and
 * removeBackend() then throws "Backend not found". Operating on the
 * .meta/app-data-groups/{id}.json descriptor directly is deterministic and
 * avoids that entire failure mode.
 */
export async function removeAppDataGroupBackend(
  repo: IConfigRepo,
  groupId: string,
  backendId: string,
): Promise<void> {
  const groups = await repo.listAppDataGroups();
  const dg = groups.find((g) => g.id === groupId);
  if (!dg) throw new Error(`Data group "${groupId}" not found`);
  if (!dg.backends.some((b) => b.id === backendId)) {
    throw new Error(`Backend "${backendId}" not found in data group "${groupId}"`);
  }
  const next = dg.backends.filter((b) => b.id !== backendId);
  await (repo as RepoWithAppDataGroups).updateAppDataGroupDescriptor(groupId, next);
}

/**
 * Create a new data-sync group under a config-sync repo.
 */
export async function createDataGroup(
  repo: IConfigRepo,
  id: string,
  backends: AppDataBackendDescriptor[],
  options?: { allowSharedRoot?: boolean },
): Promise<AppDataGroup> {
  return repo.createAppDataGroup(id, backends, options);
}

// ── Group display names (descriptor-only edits) ──────────────────────

/**
 * Read the config-sync group's own display descriptor. Absent until the user
 * renames it once; older repos simply return null.
 */
export async function getConfigGroupDescriptor(
  repo: IConfigRepo,
): Promise<ConfigSyncGroupDescriptor | null> {
  try {
    return await repo.getConfigSyncGroupDescriptor();
  } catch {
    return null;
  }
}

/**
 * Rename the config-sync group. Backends, sync pairs and remote data are
 * untouched — this only rewrites `.meta/config-sync-group.json`.
 */
export async function updateConfigGroupName(repo: IConfigRepo, name: string): Promise<void> {
  await repo.updateConfigSyncGroupDescriptor({ name });
}

/**
 * Rename a data-sync group. Backends, sync pairs and remote data are
 * untouched — this only rewrites its descriptor's `name` field.
 */
export async function updateDataGroupName(
  repo: IConfigRepo,
  groupId: string,
  name: string,
): Promise<void> {
  await repo.updateAppDataGroupName(groupId, name);
}

/**
 * Replace a config-sync backend's parameters in place. The old pair is torn
 * down and a new pair is created against the new target (initial sync runs
 * immediately). Old remote data is not migrated.
 */
export async function replaceConfigBackend(
  repo: IConfigRepo,
  id: string,
  type: string,
  options: Record<string, unknown>,
  description?: string,
): Promise<void> {
  await repo.replaceBackend(id, type, options, description);
}

/**
 * Replace a data-sync backend's parameters in place. Same semantics as
 * replaceConfigBackend. Returns the rebuilt live group handle.
 */
export async function replaceDataGroupBackend(
  repo: IConfigRepo,
  groupId: string,
  backendId: string,
  type: string,
  options: Record<string, unknown>,
  description?: string,
  credential?: { accountBackendId?: string | null; credentialMode?: 'inline' | 'config'; accessMode?: 'rw' | 'ro' },
): Promise<AppDataGroup> {
  // 旧核心没有 credential 参数：多传一个会被忽略，行为退回 inline。
  return (repo as any).replaceAppDataGroupBackend(
    groupId,
    backendId,
    type,
    options,
    description,
    credential,
  ) as Promise<AppDataGroup>;
}

// ── Legacy `app-data` group migration ────────────────────────────────

export interface LegacyAppDataGroupMatch {
  groupId: string;
  backend: AppDataBackendDescriptor;
}

/**
 * Detect the data group that older dir-struct-gen versions created
 * automatically: id `app-data` with a RemoteStorage backend `rs-app`.
 *
 * Newer versions never create it, but the descriptor was persisted in the
 * config-sync repo (local IndexedDB and/or remote `.meta/app-data-groups/`),
 * so it keeps showing up on every session. Detection is pure so it can be
 * unit-tested without a repo.
 */
export function detectLegacyAppDataGroup(
  groups: AppDataGroupDescriptor[],
): LegacyAppDataGroupMatch | null {
  const group = groups.find((g) => g.id === 'app-data');
  if (!group) return null;
  const backend = group.backends.find(
    (b) => b.id === 'rs-app' && b.type === 'RemoteStorage',
  );
  return backend ? { groupId: group.id, backend } : null;
}

/**
 * Explicit, non-destructive migration of the legacy group:
 *
 * 1. Ensure the `default` group exists (created without backends so no remote
 *    connection is attempted).
 * 2. Attach the `rs-app` RemoteStorage backend to the live `default` group
 *    instance (`addBackend`), so uploads keep working in the current session
 *    even if `app-data` was the only group — a descriptor-only copy would
 *    leave the instantiated group without its remote target until reload.
 * 3. Remove only the `app-data` descriptor; remote files stay untouched.
 *
 * After this, detection returns null, so the UI stops prompting on every
 * subsequent startup. Only call this from an explicit user action.
 */
export async function migrateLegacyAppDataGroup(
  repo: IConfigRepo,
): Promise<{ migrated: boolean; targetGroupId: string }> {
  const groups = await repo.listAppDataGroups();
  const found = detectLegacyAppDataGroup(groups);
  if (!found) return { migrated: false, targetGroupId: '' };

  const targetId = 'default';
  if (!groups.some((g) => g.id === targetId)) {
    // Empty group first: avoids instantiating the remote backend during
    // creation, which may fail when the remote is temporarily unreachable.
    await repo.createAppDataGroup(targetId, []);
  }

  // Attach through the live group instance: `addBackend` persists the
  // descriptor itself and wires the remote sync pair immediately, so the host
  // app can keep uploading without a reload.
  const targetGroup = await (repo as RepoWithAppDataGroups).getAppDataGroup(targetId);
  if (!targetGroup.listBackends().some((b) => b.id === found.backend.id)) {
    await targetGroup.addBackend(
      found.backend.id,
      found.backend.type,
      found.backend.options,
      found.backend.description,
    );
  }

  await removeAppDataGroup(repo, 'app-data');
  return { migrated: true, targetGroupId: targetId };
}

/**
 * Add a backend to a standalone data-sync group.
 */
export async function addDataBackend(
  dataGroup: AppDataGroup,
  id: string,
  type: string,
  options: Record<string, unknown>,
  description?: string,
): Promise<void> {
  await dataGroup.addBackend(id, type, options, description);
}

/**
 * Remove a backend from a standalone data-sync group.
 */
export async function removeDataBackend(dataGroup: AppDataGroup, id: string): Promise<void> {
  await dataGroup.removeBackend(id);
}

/**
 * 重新接一次某个数据组里「有描述符、但没建成同步对」的后端（语义同
 * `retryConfigBackend`）。
 */
export async function retryDataBackend(dataGroup: AppDataGroup, id: string): Promise<void> {
  const handle = dataGroup as unknown as { retryBackend?: (id: string) => Promise<void> };
  if (typeof handle.retryBackend !== 'function') {
    throw new Error('当前 zen-fs-config 版本不支持重试连接，请升级依赖后再试');
  }
  await handle.retryBackend(id);
}

/**
 * 暂停 / 恢复某个数据组后端在**本机**的同步（语义同 `setConfigBackendPaused`）。
 */
export async function setDataBackendPaused(
  dataGroup: AppDataGroup,
  id: string,
  paused: boolean,
): Promise<void> {
  const handle = dataGroup as unknown as { setBackendPaused?: (id: string, paused: boolean) => Promise<void> };
  if (typeof handle.setBackendPaused !== 'function') {
    throw new Error('当前 zen-fs-config 版本不支持暂停同步，请升级依赖后再试');
  }
  await handle.setBackendPaused(id, paused);
}

/**
 * List backends in a standalone data-sync group.
 *
 * The group's own `.meta/backends/` is the authority; `listBackends()` only
 * reflects the backends that managed to connect in this session. Prefer the
 * declared list so a temporarily unreachable backend still shows up.
 */
export function listDataBackends(dataGroup: AppDataGroup): BackendDescriptor[] {
  const declared = typeof dataGroup.listDeclaredBackends === 'function'
    ? dataGroup.listDeclaredBackends()
    : null;
  return declared && declared.length > 0 ? declared : dataGroup.listBackends();
}

// ── 本地数据组存储损坏：识别、提示、重建 ────────────────────────────

/** 面向用户的明确提示（页面直接展示，不再降级成“没有可用的数据同步组”）。 */
export const LOCAL_STORAGE_UNAVAILABLE_MESSAGE =
  '本地数据组存储已损坏，需要重建：该组的浏览器 IndexedDB 记录不可读。'
  + '重建会删除本地未同步的改动（远端数据不受影响），并从远端重新拉取。';

export interface DataGroupErrorInfo {
  kind: 'local-storage-unavailable' | 'other';
  /** 原始错误文本（含 name/code/message，不做概括）。 */
  message: string;
  /** 本地存储不可用时，可重建的目标库名。 */
  storeName?: string;
}

/** 把数据组实例化/读取错误分类：本地存储不可用必须可与普通错误区分。 */
export function describeDataGroupError(
  err: unknown,
  appId: string,
  groupId: string,
): DataGroupErrorInfo {
  if (isLocalStorageUnavailableError(err)) {
    return {
      kind: 'local-storage-unavailable',
      message: LOCAL_STORAGE_UNAVAILABLE_MESSAGE + '\n原始错误：' + errorText(err),
      storeName: dataGroupLocalStoreName(appId, groupId),
    };
  }
  return { kind: 'other', message: errorText(err) };
}

function errorText(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { name?: string; code?: string; message?: string; cause?: unknown };
    const head = [e.name, e.code, e.message].filter(Boolean).join(': ') || String(err);
    return e.cause ? head + ' ← ' + errorText(e.cause) : head;
  }
  return String(err);
}

export interface DataGroupFlushResult {
  attempted: boolean;
  ok: boolean;
  error: string | null;
}

/**
 * 重建前尽力把能推的推上去：只有数据组当前能实例化时才可能同步。
 * 不 dispose 已连好的组（避免在有活跃连接时删库）。
 */
export async function flushDataGroupBeforeRebuild(
  repo: IConfigRepo,
  groupId: string,
): Promise<DataGroupFlushResult> {
  const result: DataGroupFlushResult = { attempted: true, ok: false, error: null };
  try {
    const dg = await (repo as RepoWithAppDataGroups).getAppDataGroup(groupId);
    const syncNow = (dg as unknown as { syncNow?: () => Promise<unknown> }).syncNow;
    if (typeof syncNow !== 'function') {
      result.error = '该数据组没有 syncNow()，跳过重建前同步';
      return result;
    }
    await syncNow.call(dg);
    result.ok = true;
  } catch (err) {
    result.error = errorText(err);
  }
  return result;
}

const REBUILD_MARKER_PREFIX = 'zen-fs-config:rebuild-data-store:';

export interface PendingStoreRebuild {
  groupId: string;
  storeName: string;
  requestedAt: number;
}

/**
 * 登记“下次启动前重建该数据组本地存储”。
 *
 * 为什么不在当前页面直接删库：损坏的组在 init 时已经打开了 IndexedDB 连接，
 * 同一页面 deleteDatabase 会一直 `blocked`。刷新后旧连接随页面销毁，删除才会
 * 真正完成。页面应在挂载同步组组件**之前**调用
 * {@link runPendingDataGroupStorageRebuild}。
 */
export function scheduleDataGroupStorageRebuild(
  appId: string,
  groupId: string,
): PendingStoreRebuild {
  const pending: PendingStoreRebuild = {
    groupId,
    storeName: dataGroupLocalStoreName(appId, groupId),
    requestedAt: Date.now(),
  };
  const storage = safeLocalStorage();
  if (!storage) throw new Error('当前环境没有 localStorage：无法登记本地存储重建');
  storage.setItem(REBUILD_MARKER_PREFIX + appId + ':' + groupId, JSON.stringify(pending));
  return pending;
}

export interface StoreRebuildOutcome extends PendingStoreRebuild {
  deletion: LocalStoreDeletionResult;
  /** 删除完成后标记已清除（下次启动只需重新连接即可从远端拉取）。 */
  cleared: boolean;
}

/**
 * 启动时执行已登记的本地库删除（必须在任何组件连接该数据组之前调用）。
 * 只删本组独占库；被其它标签页占用时保留标记并如实返回 blocked。
 */
export async function runPendingDataGroupStorageRebuild(
  appId: string,
  options: { timeoutMs?: number } = {},
): Promise<StoreRebuildOutcome[]> {
  const storage = safeLocalStorage();
  if (!storage) return [];
  const prefix = REBUILD_MARKER_PREFIX + appId + ':';
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key && key.startsWith(prefix)) keys.push(key);
  }
  const outcomes: StoreRebuildOutcome[] = [];
  for (const key of keys) {
    let pending: PendingStoreRebuild;
    try {
      pending = JSON.parse(storage.getItem(key) || '{}') as PendingStoreRebuild;
    } catch {
      storage.removeItem(key);
      continue;
    }
    if (!pending.groupId) {
      storage.removeItem(key);
      continue;
    }
    const deletion = await deleteDataGroupLocalStore(appId, pending.groupId, options);
    const cleared = deletion.deleted;
    if (cleared) storage.removeItem(key);
    outcomes.push({ ...pending, deletion, cleared });
  }
  return outcomes;
}

function safeLocalStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/** 本页该应用的全部同步组 localStorage 标记键前缀（重建登记）。 */
export function rebuildMarkerKeys(appId: string): string[] {
  const storage = safeLocalStorage();
  if (!storage) return [];
  const prefix = REBUILD_MARKER_PREFIX + appId + ':';
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key && key.startsWith(prefix)) keys.push(key);
  }
  return keys;
}

export interface ClearLocalSyncConfigResult extends PurgeLocalSyncConfigResult {
  /** 删除失败（blocked / 超时）的库名，用于如实提示用户。 */
  failed: string[];
  /** 全部库都删掉了。 */
  ok: boolean;
}

/**
 * 清除本页该应用的同步组配置：配置组 + 全部数据组的 IndexedDB 本地库，
 * 以及调用方列出的 localStorage 键（后端信息 + 重建登记）。
 *
 * 调用前请先 dispose 已经打开的组，否则 deleteDatabase 会一直 blocked。
 * 远端副本不受影响。
 */
export async function clearLocalSyncConfig(
  appId: string,
  options: PurgeLocalSyncConfigOptions & { extraStorageKeys?: string[] } = {},
): Promise<ClearLocalSyncConfigResult> {
  const extraStorageKeys = [
    ...(options.extraStorageKeys ?? []),
    ...rebuildMarkerKeys(appId),
  ];
  const result = await purgeLocalSyncConfig(appId, { ...options, extraStorageKeys });
  const failed = result.databases.filter((d) => !d.deleted).map((d) => d.storeName);
  return { ...result, failed, ok: failed.length === 0 };
}

/**
 * 能提供「后端归属冲突」信息的句柄（结构上兼容 ConfigRepo / AppDataGroup）。
 * 老版本库可能缺 listBackendConflicts / resolveBackendConflict，因此全部可选。
 */
export interface ConflictCapableHandle {
  kind: 'config' | 'data';
  groupId: string;
  getGroupInstanceId?: () => string | undefined;
  listSkippedBackends?: () => { backendId: string; reason: string }[];
  listBackendConflicts?: () => BackendConflictInfo[];
  resolveBackendConflict?: (
    backendId: string,
    mode: BackendConflictResolution,
  ) => Promise<BackendConflictResolutionResult>;
  getIdentityCandidates?: () => IdentityCandidateInfo[];
  isIdentityUnsettled?: () => boolean;
  setGroupInstanceId?: (
    instanceId: string,
    options?: { rewriteRoots?: boolean },
  ) => Promise<SetGroupInstanceIdOutcome>;
}

/** 组实例身份的候选来源：本地描述符 / 引导副本 / 某个远端根。 */
export type IdentityCandidateSource = 'local' | 'bootstrap' | 'remote';

/**
 * 一条身份候选（同一值可能被多个根持有，用 `rootCount` 表示）。
 * 界面必须全部列出，由用户决定本组最终使用哪个值。
 */
export interface IdentityCandidateInfo {
  source: IdentityCandidateSource;
  /** 远端候选对应的后端 id（local / bootstrap 无此字段）。 */
  backendId?: string;
  instanceId: string;
  rootCount: number;
  kind?: 'config' | 'data';
  id?: string;
}

/** 逐个远端根的写回结果。 */
export interface GroupInstanceIdRootOutcome {
  backendId: string;
  ok: boolean;
  before?: string;
  reason?: string;
}

export interface SetGroupInstanceIdOutcome {
  ok: boolean;
  instanceId?: string;
  reason?: string;
  roots: GroupInstanceIdRootOutcome[];
}

/**
 * 读取某组的后端归属冲突（两侧 kind / id / instanceId + 可执行动作）。
 * 老版本库只提供 `listSkippedBackends()` 时降级成只有原因的结构。
 */
export function getBackendConflicts(handle: ConflictCapableHandle | null | undefined): BackendConflictInfo[] {
  if (!handle) return [];
  const structured = handle.listBackendConflicts;
  if (typeof structured === 'function') {
    try {
      return structured.call(handle) ?? [];
    } catch {
      /* 退回 skipped 视图 */
    }
  }
  const skipped = handle.listSkippedBackends?.() ?? [];
  return skipped.map((s) => ({
    backendId: s.backendId,
    reason: s.reason,
    remote: null,
    local: { kind: handle.kind, id: handle.groupId, instanceId: handle.getGroupInstanceId?.() },
    canAdoptRemoteInstance: false,
    canRewriteRemoteIdentity: false,
  }));
}

/** 用户确认后的身份对齐（采用远端实例身份 / 把远端改写成本组身份）。 */
export async function resolveBackendConflict(  handle: ConflictCapableHandle | null | undefined,
  backendId: string,
  mode: BackendConflictResolution,
): Promise<BackendConflictResolutionResult> {
  if (!handle) return { mode, ok: false, reason: '该组没有当前会话的实例，无法对齐' };
  const fn = handle.resolveBackendConflict;
  if (typeof fn !== 'function') {
    return { mode, ok: false, reason: '当前 zen-fs-config 版本不支持身份对齐，请升级依赖' };
  }
  return fn.call(handle, backendId, mode);
}

/** 本组身份的全部候选（本地 / 引导副本 / 每个远端根），老版本库返回空数组。 */
export function getIdentityCandidates(
  handle: ConflictCapableHandle | null | undefined,
): IdentityCandidateInfo[] {
  if (!handle || typeof handle.getIdentityCandidates !== 'function') return [];
  try {
    return handle.getIdentityCandidates() ?? [];
  } catch {
    return [];
  }
}

/** 候选是否互相矛盾（需要用户拍板）。老版本库没有该能力时按候选去重自行判断。 */
export function isIdentityUnsettled(handle: ConflictCapableHandle | null | undefined): boolean {
  if (!handle) return false;
  if (typeof handle.isIdentityUnsettled === 'function') {
    try {
      return handle.isIdentityUnsettled();
    } catch {
      /* 退回按候选判断 */
    }
  }
  const values = new Set(getIdentityCandidates(handle).map((c) => c.instanceId));
  return values.size > 1;
}

/**
 * 用户拍板后设置本组实例身份（唯一会改写远端 `group.json` 的入口）。
 * `rewriteRoots: true` 时逐根写回并把结果如实返回给界面。
 */
export async function setGroupInstanceId(
  handle: ConflictCapableHandle | null | undefined,
  instanceId: string,
  options: { rewriteRoots?: boolean } = {},
): Promise<SetGroupInstanceIdOutcome> {
  if (!handle) return { ok: false, reason: '该组没有当前会话的实例', roots: [] };
  const fn = handle.setGroupInstanceId;
  if (typeof fn !== 'function') {
    return { ok: false, reason: '当前 zen-fs-config 版本不支持设置实例 ID，请升级依赖', roots: [] };
  }
  return fn.call(handle, instanceId, options);
}
