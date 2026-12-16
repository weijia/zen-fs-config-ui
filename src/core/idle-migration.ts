/**
 * 空闲驱动：把一个可分片的迁移游标摊到浏览器空闲时间上跑。
 *
 * 为什么需要：旧命名 `.x.version` 侧车迁移要逐目录 readdir + 逐条目 stat，
 * 本地 StoreFS 的读是 readwrite 事务，整棵树跑完在首屏窗口里就是几千个
 * 事务（实测 `config-dir-struct-gen` 3,423 个 / 70 s）。它是一次性改名，
 * 所以在启动路径上只交出游标，真正的遍历放到 `requestIdleCallback` 里
 * 分片做，每片预算几十毫秒。
 */

/** 只依赖 `step(budgetMs)` 的结构类型，避免 UI 包硬绑 zen-fs-config 的版本。 */
export interface IdleMigrationCursorLike {
  step(budgetMs?: number): Promise<{ done: boolean }>;
}

export interface DriveInIdleOptions {
  /** 每片的时间预算（毫秒）。默认 25。 */
  budgetMs?: number;
  /**
   * 两片之间的冷却（毫秒），默认 0。设成 1–2 秒是为了「真的空的时候才动」：
   * 本地 StoreFS 的读是 readwrite 事务，一次 stat 就是一次排队，连着走会
   * 和页面自己的取数抢同一条提交通道。
   */
  cooldownMs?: number;
  /** 排一次空闲回调，返回句柄；默认 requestIdleCallback（无则 setTimeout）。 */
  schedule?: (fn: () => void) => unknown;
  /** 取消排期；默认 cancelIdleCallback（无则 clearTimeout）。 */
  cancel?: (handle: unknown) => void;
  /** 每片跑完后的回调，便于打日志/打点。 */
  onStep?: (result: { done: boolean }) => void;
}

export interface IdleMigrationRun {
  /** 跑完（finished=true）或被 stop() 中断（finished=false）；出错则 reject。 */
  done: Promise<{ finished: boolean; steps: number }>;
  stop(): void;
}

const DEFAULT_BUDGET_MS = 25;

function defaultSchedule(fn: () => void): unknown {
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number })
    .requestIdleCallback;
  if (typeof ric === 'function') return ric(fn, { timeout: 1000 });
  return setTimeout(fn, 200);
}

function defaultCancel(handle: unknown): void {
  const cic = (globalThis as { cancelIdleCallback?: (h: number) => void }).cancelIdleCallback;
  if (typeof cic === 'function' && typeof handle === 'number') {
    cic(handle);
    return;
  }
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

/**
 * 开始在空闲时间推进游标。返回句柄：`done` 用于等待结果，`stop()` 用于
 * （例如页面隐藏时）暂停。`stop()` 之后不会再排下一次空闲回调。
 */
export function driveInIdle(
  cursor: IdleMigrationCursorLike,
  options: DriveInIdleOptions = {},
): IdleMigrationRun {
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
  const cooldownMs = Math.max(0, options.cooldownMs ?? 0);
  const schedule = options.schedule ?? defaultSchedule;
  const cancel = options.cancel ?? defaultCancel;

  let settled = false;
  let steps = 0;
  let handle: unknown = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resolveDone: (v: { finished: boolean; steps: number }) => void = () => {};
  let rejectDone: (err: unknown) => void = () => {};
  const done = new Promise<{ finished: boolean; steps: number }>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  function finish(finished: boolean): void {
    if (settled) return;
    settled = true;
    resolveDone({ finished, steps });
  }

  function queue(): void {
    if (settled) return;
    if (cooldownMs > 0) {
      // 冷却期不排空闲回调：否则页面每有一次空档就会立刻再跑一片。
      timer = setTimeout(() => {
        timer = null;
        queueIdle();
      }, cooldownMs);
      return;
    }
    queueIdle();
  }

  function queueIdle(): void {
    if (settled) return;
    handle = schedule(() => {
      handle = null;
      void tick();
    });
  }

  async function tick(): Promise<void> {
    if (settled) return;
    let result: { done: boolean };
    try {
      result = await cursor.step(budgetMs);
    } catch (err) {
      if (settled) return;
      settled = true;
      rejectDone(err);
      return;
    }
    steps += 1;
    if (settled) return;
    try {
      options.onStep?.(result);
    } catch {
      /* 打点失败不影响迁移 */
    }
    if (result?.done) {
      finish(true);
      return;
    }
    queue();
  }

  // 第一片不等冷却：宿主是在「首屏画完了」的时候喊的，直接排一次空闲回调。
  queueIdle();

  return {
    done,
    stop(): void {
      if (settled) return;
      if (timer != null) {
        clearTimeout(timer);
        timer = null;
      }
      if (handle != null) {
        cancel(handle);
        handle = null;
      }
      finish(false);
    },
  };
}

/** localStorage 里的「已迁移完」标记最小面（与 zen-fs-config 的 marker 同形）。 */
interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface LocalStorageMarker {
  isDone(): Promise<boolean>;
  markDone(): Promise<void>;
  /** 手动重跑用：清掉标记，下次启动重新分片扫一遍。 */
  reset(): Promise<void>;
}

const MARKER_PREFIX = 'zenfs:version-migration-done:';

/**
 * 按 appId 隔离的迁移完成标记。放在 localStorage（而不是本地 primary）：
 * 本地库只存 inode，没有适合放纯本地元数据的 KV，而且这个标记本身必须
 * 在远端之间共享同一个「已完成」判断。
 */
export function createLocalStorageMarker(
  appId: string,
  storage?: StorageLike,
): LocalStorageMarker {
  const key = `${MARKER_PREFIX}${appId}`;
  const store = (): StorageLike | null => {
    if (storage) return storage;
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
      return null;
    }
  };
  return {
    async isDone(): Promise<boolean> {
      try {
        return store()?.getItem(key) === '1';
      } catch {
        return false;
      }
    },
    async markDone(): Promise<void> {
      try {
        store()?.setItem(key, '1');
      } catch {
        /* 隐私模式：下次启动再扫一遍，不影响正确性 */
      }
    },
    async reset(): Promise<void> {
      try {
        store()?.removeItem(key);
      } catch {
        /* 同上 */
      }
    },
  };
}
