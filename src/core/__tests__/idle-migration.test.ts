/**
 * 旧命名 `.x.version` 侧车迁移的空闲驱动。
 *
 * 背景：迁移要遍历本地整棵树的每个目录（每目录一次 readdir + 每条目一次
 * stat），本地 StoreFS 的读全是 readwrite 事务，实测首屏窗口里吃掉
 * `config-dir-struct-gen` 3,423 个事务 / 70 s。它是一次性改名，不该在
 * 启动路径上跑完，所以拆成「空闲时分片 step」。
 */
import { describe, it, expect, vi } from 'vitest';
import { driveInIdle, createLocalStorageMarker } from '../idle-migration.js';

/** 假游标：每步「处理」一目录，total 步后 done。 */
function fakeCursor(total: number, opts: { failAt?: number } = {}) {
  let calls = 0;
  const step = vi.fn(async (_budgetMs?: number) => {
    calls += 1;
    if (opts.failAt === calls) throw new Error('idb blew up');
    return { done: calls >= total, renamed: [], deleted: [], remoteDeleted: [], failed: [] };
  });
  return { cursor: { step }, step };
}

/** 手动泵：schedule 只把回调收集起来，由测试决定何时、跑几次。 */
function manualScheduler() {
  const queue: Array<{ id: number; fn: () => void }> = [];
  let seq = 0;
  return {
    schedule: (fn: () => void) => {
      const id = ++seq;
      queue.push({ id, fn });
      return id;
    },
    cancel: (id: unknown) => {
      const i = queue.findIndex((q) => q.id === id);
      if (i >= 0) queue.splice(i, 1);
    },
    pending: () => queue.length,
    /** 泵一次：执行最早排队的那个回调。 */
    pump: async () => {
      const item = queue.shift();
      if (item) item.fn();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

describe('driveInIdle', () => {
  it('每次空闲只调一次 step，并且只在未 done 时继续排期', async () => {
    const { cursor, step } = fakeCursor(3);
    const sched = manualScheduler();
    const run = driveInIdle(cursor as never, {
      budgetMs: 20,
      schedule: sched.schedule,
      cancel: sched.cancel,
    });

    expect(sched.pending()).toBe(1);
    expect(step).toHaveBeenCalledTimes(0);

    await sched.pump();
    expect(step).toHaveBeenCalledTimes(1);
    expect(step.mock.calls[0][0]).toBe(20);
    expect(sched.pending()).toBe(1);

    await sched.pump();
    expect(step).toHaveBeenCalledTimes(2);

    await sched.pump();
    expect(step).toHaveBeenCalledTimes(3);
    // done 之后不再排期
    expect(sched.pending()).toBe(0);

    await expect(run.done).resolves.toMatchObject({ finished: true, steps: 3 });
  });

  it('stop() 之后不再排下一次，未完成也如实返回', async () => {
    const { cursor, step } = fakeCursor(5);
    const sched = manualScheduler();
    const run = driveInIdle(cursor as never, { schedule: sched.schedule, cancel: sched.cancel });

    await sched.pump();
    expect(step).toHaveBeenCalledTimes(1);

    run.stop();
    await expect(run.done).resolves.toMatchObject({ finished: false, steps: 1 });
    expect(sched.pending()).toBe(0);

    // 停止后再来一次空闲回调也不能再走 step
    await sched.pump();
    expect(step).toHaveBeenCalledTimes(1);
  });

  it('step 抛错不吞也不无限重试：中断并把错误如实报出来', async () => {
    const { cursor, step } = fakeCursor(5, { failAt: 2 });
    const sched = manualScheduler();
    const run = driveInIdle(cursor as never, { schedule: sched.schedule, cancel: sched.cancel });

    await sched.pump();
    await sched.pump();

    await expect(run.done).rejects.toThrow(/idb blew up/);
    expect(step).toHaveBeenCalledTimes(2);
    expect(sched.pending()).toBe(0);
  });

  it('默认预算落在 20–30 ms 内，且 scheduler 缺省也能自己跑完', async () => {
    const { cursor, step } = fakeCursor(2);
    const run = driveInIdle(cursor as never);
    await run.done;
    expect(step).toHaveBeenCalledTimes(2);
    const budget = step.mock.calls[0][0] as number;
    expect(budget).toBeGreaterThanOrEqual(20);
    expect(budget).toBeLessThanOrEqual(30);
  });

  it('cooldownMs 让两片之间真的隔开：一次 step 之后不马上排下一次', async () => {
    const { cursor, step } = fakeCursor(5);
    const sched = manualScheduler();
    const run = driveInIdle(cursor as never, {
      budgetMs: 20,
      cooldownMs: 60,
      schedule: sched.schedule,
      cancel: sched.cancel,
    });

    await sched.pump();
    expect(step).toHaveBeenCalledTimes(1);
    // 冷却期内既没有空闲回调排队，也不会偷跑第二次
    expect(sched.pending()).toBe(0);

    await new Promise((r) => setTimeout(r, 100));
    expect(step).toHaveBeenCalledTimes(1);
    expect(sched.pending()).toBe(1);

    run.stop();
    await expect(run.done).resolves.toMatchObject({ finished: false, steps: 1 });
  });

  it('冷却期间 stop() 不会留下待跑的空闲回调', async () => {
    const { cursor, step } = fakeCursor(5);
    const sched = manualScheduler();
    const run = driveInIdle(cursor as never, {
      cooldownMs: 200,
      schedule: sched.schedule,
      cancel: sched.cancel,
    });
    await sched.pump();
    run.stop();
    await new Promise((r) => setTimeout(r, 260));
    expect(step).toHaveBeenCalledTimes(1);
    expect(sched.pending()).toBe(0);
  });
});

describe('createLocalStorageMarker', () => {
  it('没写过就是未完成；markDone 之后跨实例仍算完成', async () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };

    const first = createLocalStorageMarker('app-a', fakeStorage);
    expect(await first.isDone()).toBe(false);
    await first.markDone();
    expect(await first.isDone()).toBe(true);

    const again = createLocalStorageMarker('app-a', fakeStorage);
    expect(await again.isDone()).toBe(true);

    // 按 appId 隔离：别的组不受影响
    expect(await createLocalStorageMarker('app-b', fakeStorage).isDone()).toBe(false);
  });

  it('localStorage 不可用（隐私模式）时不抛错，退化成「未完成」', async () => {
    const broken = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('SecurityError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    const marker = createLocalStorageMarker('app-a', broken);
    expect(await marker.isDone()).toBe(false);
    await expect(marker.markDone()).resolves.toBeUndefined();
  });
});
