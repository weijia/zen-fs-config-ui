/**
 * 同步进度文案（zen-fs-sync ≥ 0.4.25 的逐条目进度）。
 *
 * 这三条是「别把没发生的事说成发生了」的边界：
 *  1. 有进度 → 说清跑到第几个文件；
 *  2. 老版本上游没有进度 → 只说「同步中」，不编百分比；
 *  3. 收尾阶段（钩子）切换文案但不回退数字。
 */
import { describe, it, expect } from 'vitest';
import {
  formatSyncStatuses,
  formatBackendSyncProgress,
  formatFirstSyncBadge,
  formatBackendProgress,
  collectFirstSyncFailures,
  shortenPath,
} from '../configurator';
import { SyncPairState } from 'zen-fs-sync';
import type { BackendSyncState, SyncPairStatus } from 'zen-fs-config';

function status(over: Partial<SyncPairStatus> = {}): SyncPairStatus {
  return {
    pairId: 'p1',
    sourceName: 'local',
    targetName: 'RemoteStorage(me)',
    state: SyncPairState.Syncing,
    watching: true,
    paused: false,
    totalSyncs: 3,
    ...over,
  } as SyncPairStatus;
}

describe('formatSyncStatuses · 进度', () => {
  it('同步中且带进度时给出 已处理/总数 文件', () => {
    const { text } = formatSyncStatuses(new Map([
      ['p1', status({ progress: { phase: 'apply', processed: 12, total: 40 } })],
    ]));
    expect(text).toContain('同步中 12/40 文件');
    expect(text).toContain('同步对 1');
  });

  it('多个后端同时同步时报个数，并取最靠后的进度', () => {
    const { text } = formatSyncStatuses(new Map([
      ['p1', status({ progress: { phase: 'apply', processed: 3, total: 40 } })],
      ['p2', status({ pairId: 'p2', progress: { phase: 'apply', processed: 30, total: 40 } })],
    ]));
    expect(text).toContain('同步中 2 个后端 30/40 文件');
  });

  it('上游没给进度时只说「同步中」，不伪造数字', () => {
    const { text } = formatSyncStatuses(new Map([['p1', status({ progress: undefined })]]));
    expect(text).toContain('同步中');
    expect(text).not.toMatch(/\d+\/\d+/);
  });

  it('收尾（hook）阶段保留数字并标出收尾', () => {
    const { text } = formatSyncStatuses(new Map([
      ['p1', status({ progress: { phase: 'hook', processed: 40, total: 40 } })],
    ]));
    expect(text).toContain('40/40 文件（收尾）');
  });

  it('空闲时不出现进度字样', () => {
    const { text } = formatSyncStatuses(new Map([
      ['p1', status({ state: SyncPairState.Watching, progress: undefined })],
    ]));
    expect(text).toContain('空闲');
    expect(text).not.toContain('文件');
  });

  it('比对清单（detect）阶段说清是什么阶段，不显示 0/0', () => {
    const { text } = formatSyncStatuses(new Map([
      ['p1', status({ progress: { phase: 'detect', processed: 0 } })],
    ]));
    expect(text).toContain('比对两端清单');
    expect(text).not.toMatch(/\d+\/\d+/);
  });

  it('首轮同步要说清正在处理哪个文件（长路径压成末两级）', () => {
    const { text } = formatSyncStatuses(new Map([
      ['p1', status({ progress: { phase: 'apply', processed: 9, total: 1200, currentPath: 'stocks/2026/12/000001.json' } })],
    ]));
    expect(text).toContain('9/1200 文件');
    expect(text).toContain('现在处理 12/000001.json');
  });
});

describe('formatBackendSyncProgress', () => {
  it('有总数时给 N/M', () => {
    expect(formatBackendSyncProgress({ processed: 2, total: 5 })).toBe('⟳ 2/5 文件');
  });

  it('没有总数时只报已处理数', () => {
    expect(formatBackendSyncProgress({ processed: 7 })).toBe('⟳ 已处理 7');
  });

  it('比对清单阶段不显示 0，收尾阶段单独标出', () => {
    expect(formatBackendSyncProgress({ processed: 0, phase: 'detect' })).toBe('⟳ 比对清单');
    expect(formatBackendSyncProgress({ processed: 40, total: 40, phase: 'hook' })).toBe('⟳ 收尾');
  });
});

describe('shortenPath', () => {
  it('保留末两级，太长才从前面截', () => {
    expect(shortenPath('a/b/c/d.json')).toBe('c/d.json');
    expect(shortenPath('x.json')).toBe('x.json');
    const long = shortenPath('a/very-long-directory-name/another-long-one/file.json', 20);
    expect(long.startsWith('…')).toBe(true);
    expect(long.length).toBe(20);
  });
});

/**
 * 首轮同步（元数据落地）在 addBackend 返回之后才跑完，UI 必须能说清
 * 「它还在跑」「它失败了」——但 done 是常态，不该长期占个徽标。
 */
describe('formatFirstSyncBadge', () => {
  it('没有 firstSync（旧版库）时不出徽标', () => {
    expect(formatFirstSyncBadge(undefined)).toBeNull();
    expect(formatFirstSyncBadge(null, { processed: 3 })).toBeNull();
  });

  it('done 不占位', () => {
    expect(formatFirstSyncBadge({ state: 'done' })).toBeNull();
  });

  it('pending 且已有逐条目进度时显示 N/M', () => {
    expect(formatFirstSyncBadge({ state: 'pending' }, { processed: 128, total: 1200, phase: 'apply' }))
      .toMatchObject({ kind: 'syncing', text: '⟳ 128/1200 文件' });
  });

  it('pending 但还没进度时只说「首轮同步中」，不编数字', () => {
    const badge = formatFirstSyncBadge({ state: 'pending' });
    expect(badge?.kind).toBe('syncing');
    expect(badge?.text).toBe('⏳ 首轮同步中');
    expect(badge?.text).not.toMatch(/\d/);
  });

  it('error 时给出失败徽标，并说明同步对还在', () => {
    const badge = formatFirstSyncBadge({ state: 'error', message: '远端拒绝读取' });
    expect(badge?.kind).toBe('error');
    expect(badge?.text).toContain('首轮同步失败');
    expect(badge?.title).toContain('远端拒绝读取');
    expect(badge?.title).toContain('照常轮询');
  });
});

function backendState(over: Partial<BackendSyncState> & Record<string, unknown> = {}): BackendSyncState {
  return { backendId: 'b1', pairId: 'p1', ...over } as BackendSyncState;
}

describe('formatBackendProgress · 首轮同步也算「进行中」', () => {
  it('有 syncProgress 时按首轮同步口径报 N/M', () => {
    const text = formatBackendProgress(new Map([
      ['b1', backendState({ syncProgress: { processed: 128, total: 1200, phase: 'apply', at: Date.now() } } as never)],
    ]));
    expect(text).toBe('b1 首轮同步 · ⟳ 128/1200 文件');
  });

  it('只有 pending、还没有条目进度时报已等待时长', () => {
    const text = formatBackendProgress(new Map([
      ['b1', backendState({ firstSync: { state: 'pending', startedAt: Date.now() - 7_000 } } as never)],
    ]));
    expect(text).toContain('b1 首轮同步中');
    expect(text).toMatch(/已 \d+s/);
  });

  it('首轮同步失败不算「进行中」', () => {
    const text = formatBackendProgress(new Map([
      ['b1', backendState({ firstSync: { state: 'error', message: 'x', startedAt: Date.now() } } as never)],
    ]));
    expect(text).toBeUndefined();
    expect(collectFirstSyncFailures(new Map([
      ['b1', backendState({ firstSync: { state: 'error', message: '远端拒绝读取' } } as never)],
    ]))).toEqual([{ id: 'b1', message: '远端拒绝读取' }]);
  });

  it('太久没更新的进度不再显示（那一段已经结束或停摆）', () => {
    const text = formatBackendProgress(new Map([
      ['b1', backendState({ syncProgress: { processed: 5, total: 9, at: Date.now() - 120_000 } } as never)],
    ]));
    expect(text).toBeUndefined();
  });
});
