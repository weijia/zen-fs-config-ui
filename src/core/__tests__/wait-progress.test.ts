/**
 * 「连接中」期间的可视化：这些用例锁的是「别编」。
 *
 * 三条边界：
 *  1. 没进展就说没进展（只报已等待秒数），不编阶段、不编百分比；
 *  2. 有进展就报真实阶段与 N/M，total 缺失时只报已处理数；
 *  3. 「多久没动静」按库侧口径提示，但绝不提前宣布失败。
 */
import { describe, it, expect } from 'vitest';
import {
  PaceTracker,
  describeBackendPhase,
  describeSyncPhase,
  formatDuration,
  formatPace,
  formatWaitLine,
  readWaitSnapshot,
  STALL_HINT_MS,
  IDLE_TIMEOUT_MS,
} from '../wait-progress';
import type { BackendSyncState } from 'zen-fs-config';

const states = (entries: Record<string, Partial<BackendSyncState>>): Map<string, BackendSyncState> =>
  new Map(Object.entries(entries).map(([id, v]) => [id, { backendId: id, ...v } as BackendSyncState]));

describe('describeBackendPhase', () => {
  it('预载带分母，缺分母只报已处理数', () => {
    expect(describeBackendPhase({ phase: 'preload', done: 12, total: 340 })).toBe('预载内容 12/340');
    expect(describeBackendPhase({ phase: 'preload', done: 7 })).toBe('预载内容 7');
  });

  it('阶段文案与库侧一致', () => {
    expect(describeBackendPhase({ phase: 'cache' })).toBe('读本地缓存');
    expect(describeBackendPhase({ phase: 'tree' })).toBe('拉取远端树');
    expect(describeBackendPhase({ phase: 'other' })).toBe('推进中');
  });

  it('detail 优先', () => {
    expect(describeBackendPhase({ phase: 'tree', detail: '正在读 group.json' })).toBe('正在读 group.json');
  });

  it('没有进展信息就返回空串（不编）', () => {
    expect(describeBackendPhase(null)).toBe('');
    expect(describeBackendPhase(undefined)).toBe('');
  });
});

describe('describeSyncPhase', () => {
  it('apply 报 N/M，缺 total 只报已处理', () => {
    expect(describeSyncPhase({ phase: 'apply', processed: 37, total: 210 })).toBe('同步 37/210 文件');
    expect(describeSyncPhase({ phase: 'apply', processed: 37 })).toBe('已处理 37 个条目');
  });

  it('detect 不假装有百分比', () => {
    expect(describeSyncPhase({ phase: 'detect', processed: 0 })).toBe('比对两端清单（这一阶段不报条目数）');
  });

  it('hook 说成收尾', () => {
    expect(describeSyncPhase({ phase: 'hook', processed: 40, total: 40 })).toBe('收尾：墓碑与确认');
  });
});

describe('readWaitSnapshot', () => {
  const now = 1_000_000;

  it('状态表里还没有这个后端 → null（调用方只说在等）', () => {
    expect(readWaitSnapshot(states({}), 'gitee', now)).toBeNull();
    expect(readWaitSnapshot(undefined, 'gitee', now)).toBeNull();
  });

  it('有 progress → 阶段 + 比例 + 距上次进展', () => {
    const s = readWaitSnapshot(
      states({ gitee: { progress: { phase: 'preload', done: 30, total: 120, at: now - 2_000 } } }),
      'gitee',
      now,
    );
    expect(s?.stage).toBe('creating');
    expect(s?.label).toBe('预载内容 30/120');
    expect(s?.ratio).toBeCloseTo(0.25, 5);
    expect(s?.idleMs).toBe(2_000);
    expect(s?.stalled).toBe(false);
  });

  it('超过 15s 没新进展 → 标记 stalled，但不是失败', () => {
    const s = readWaitSnapshot(
      states({ gitee: { progress: { phase: 'tree', at: now - STALL_HINT_MS - 1 } } }),
      'gitee',
      now,
    );
    expect(s?.stalled).toBe(true);
    expect(s?.stage).toBe('creating');
  });

  it('没有 total 时 ratio 为 null，不猜百分比', () => {
    const s = readWaitSnapshot(
      states({ gitee: { progress: { phase: 'preload', done: 5, at: now } } }),
      'gitee',
      now,
    );
    expect(s?.ratio).toBeNull();
    expect(s?.label).toBe('预载内容 5');
  });

  it('已建同步对 → pairing（首轮同步），不报建实例阶段', () => {
    const s = readWaitSnapshot(
      states({ gitee: { pairId: 'pair-1', progress: { phase: 'preload', done: 1, total: 2, at: now } } }),
      'gitee',
      now,
    );
    expect(s?.stage).toBe('pairing');
  });

  it('有 error → error 并带原因', () => {
    const s = readWaitSnapshot(
      states({ gitee: { error: { message: '401 Unauthorized', timestamp: now } } }),
      'gitee',
      now,
    );
    expect(s?.stage).toBe('error');
    expect(s?.error).toBe('401 Unauthorized');
  });
});

describe('formatWaitLine', () => {
  it('没有任何进展时只说等了多久', () => {
    expect(formatWaitLine(null, 8_400)).toBe('正在建立后端连接 · 已等待 8s');
  });

  it('有阶段就报阶段 + 已等待', () => {
    const snap = { stage: 'creating' as const, label: '预载内容 12/340', ratio: 0.03, idleMs: 500, stalled: false };
    expect(formatWaitLine(snap, 23_000)).toBe('预载内容 12/340 · 已等待 23s');
  });

  it('长时间没动静时补充说明，并引用库侧判失败口径', () => {
    const snap = { stage: 'creating' as const, label: '拉取远端树', ratio: null, idleMs: 18_000, stalled: true };
    const line = formatWaitLine(snap, 40_000);
    expect(line).toContain('拉取远端树');
    expect(line).toContain('已 18s 没有新进展');
    expect(line).toContain(`${Math.round(IDLE_TIMEOUT_MS / 1000)}s 无进展才判断失败`);
  });

  it('已建对时说首轮同步，而不是建实例', () => {
    const snap = { stage: 'pairing' as const, label: '', ratio: null, idleMs: 0, stalled: false };
    expect(formatWaitLine(snap, 5_000)).toBe('后端已连上，正在首轮同步 · 已等待 5s');
  });

  it('失败时说失败原因', () => {
    const snap = { stage: 'error' as const, label: '', ratio: null, idleMs: 0, stalled: false, error: '404' };
    expect(formatWaitLine(snap, 3_000)).toBe('创建失败：404');
  });

  it('首轮同步上千秒时：文件数、速率、剩余、当前文件、已等待全都要在', () => {
    const snap = {
      stage: 'pairing' as const,
      label: '同步 412/1200 文件',
      ratio: 0.34,
      idleMs: 800,
      stalled: false,
      currentPath: 'docs/2026/a.json',
    };
    const line = formatWaitLine(snap, 1_030_000, '约 1.2 个/秒，预计还需 11m');
    expect(line).toContain('同步 412/1200 文件');
    expect(line).toContain('约 1.2 个/秒，预计还需 11m');
    expect(line).toContain('正在处理 docs/2026/a.json');
    expect(line).toContain('已等待 17m10s');
  });

  it('首轮同步卡住时提示「没有新条目」，但不说失败', () => {
    const snap = {
      stage: 'pairing' as const,
      label: '同步 412/1200 文件',
      ratio: 0.34,
      idleMs: 20_000,
      stalled: true,
      currentPath: 'big.json',
    };
    const line = formatWaitLine(snap, 120_000);
    expect(line).toContain('已 20s 没有新条目');
    expect(line).not.toContain('失败：');
  });
});

describe('readWaitSnapshot · 首轮同步（syncProgress）', () => {
  const now = 5_000_000;

  it('apply 阶段报 N/M 与当前文件，ratio 可用', () => {
    const s = readWaitSnapshot(
      states({
        gitee: {
          pairId: 'p1',
          syncProgress: { phase: 'apply', processed: 30, total: 120, currentPath: 'a/b.json', at: now - 1_000 },
        },
      }),
      'gitee',
      now,
    );
    expect(s?.stage).toBe('pairing');
    expect(s?.label).toBe('同步 30/120 文件');
    expect(s?.ratio).toBeCloseTo(0.25, 5);
    expect(s?.currentPath).toBe('a/b.json');
    expect(s?.done).toBe(30);
    expect(s?.total).toBe(120);
    expect(s?.stalled).toBe(false);
  });

  it('detect 阶段如实说「不报条目数」，且不算卡住', () => {
    const s = readWaitSnapshot(
      states({ gitee: { pairId: 'p1', syncProgress: { phase: 'detect', processed: 0, at: now - 60_000 } } }),
      'gitee',
      now,
    );
    expect(s?.label).toBe('比对两端清单（这一阶段不报条目数）');
    expect(s?.quietPhase).toBe(true);
    expect(s?.stalled).toBe(false);
    expect(s?.ratio).toBeNull();
  });

  it('apply 阶段长时间没新条目才算 stalled', () => {
    const s = readWaitSnapshot(
      states({
        gitee: {
          pairId: 'p1',
          syncProgress: { phase: 'apply', processed: 5, total: 100, at: now - STALL_HINT_MS - 1 },
        },
      }),
      'gitee',
      now,
    );
    expect(s?.stalled).toBe(true);
  });
});

describe('formatDuration', () => {
  it('秒 / 分秒 / 时分', () => {
    expect(formatDuration(8_400)).toBe('8s');
    expect(formatDuration(59_600)).toBe('1m');
    expect(formatDuration(200_000)).toBe('3m20s');
    expect(formatDuration(1_030_000)).toBe('17m10s');
    expect(formatDuration(3_930_000)).toBe('1h05m');
  });
});

describe('PaceTracker · 速率与预计剩余', () => {
  it('两次有推进的采样才给速度，重复上报不算新样本', () => {
    const pace = new PaceTracker();
    pace.push(0, 0);
    pace.push(0, 1_000); // 同一个数字，丢掉
    expect(pace.perSecond()).toBeNull();
    pace.push(20, 10_000);
    expect(pace.perSecond()).toBeCloseTo(2, 5);
    expect(pace.etaMs(20, 100)).toBeCloseTo(40_000, 0);
  });

  it('没有总数就不给 ETA，不给假百分比', () => {
    const pace = new PaceTracker();
    pace.push(0, 0);
    pace.push(20, 10_000);
    expect(pace.etaMs(20, undefined)).toBeNull();
  });

  it('窗口内的旧样本会被裁掉，只反映最近的速度', () => {
    const pace = new PaceTracker();
    pace.push(0, 0);
    pace.push(1, 1_000);   // 很慢的一段
    pace.push(101, 40_000); // 30s 后已经 101 条：窗口滑走慢样本
    expect(pace.perSecond()).toBeCloseTo(100 / 39, 2);
  });

  it('formatPace：速度够慢时换成「个/分」，没速度就空串', () => {
    expect(formatPace(null, null)).toBe('');
    expect(formatPace(1.24, 660_000)).toBe('约 1.2 个/秒，预计还需 11m');
    expect(formatPace(0.05, null)).toBe('约 3 个/分');
  });
});
