/**
 * 「⚠ 未建立同步对」的手动重试入口（UI 侧）。
 *
 * 建对是一次性动作：Gitee 来一发 `Failed to fetch` 之后，既没有定时重试、
 * 也没有自动重连 —— 卡片上这个按钮就是唯一的恢复路径。这里盯三件事：
 * 1. 新版库 → 原样转发 `retryBackend(id)`（配置组、数据组各一个入口）；
 * 2. 旧版库（没有该方法）→ 抛出可读错误，且 `supportsBackendRetry()` 为 false
 *    （卡片据此不画按钮，而不是画一个点了必报错的按钮）；
 * 3. 源码锁：按钮只在「有错误 + 没有同步对」时出现，绝不冒充「重连一下就好」。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  retryConfigBackend,
  retryDataBackend,
  supportsBackendRetry,
} from '../api';

describe('retryConfigBackend', () => {
  it('forwards to the core implementation', async () => {
    const calls: string[] = [];
    const repo = { retryBackend: async (id: string) => { calls.push(id); } };
    await retryConfigBackend(repo as any, 'gitee-1');
    expect(calls).toEqual(['gitee-1']);
  });

  it('fails loudly when the core is too old to retry', async () => {
    await expect(retryConfigBackend({} as any, 'gitee-1'))
      .rejects.toThrow(/不支持重试连接/);
  });

  it('propagates the core error (descriptor gone / paused) instead of swallowing it', async () => {
    const repo = { retryBackend: async () => { throw new Error('后端 "gitee-1" 在本机处于暂停状态：先恢复再重试'); } };
    await expect(retryConfigBackend(repo as any, 'gitee-1')).rejects.toThrow(/暂停/);
  });
});

describe('retryDataBackend', () => {
  it('forwards to the core implementation', async () => {
    const calls: string[] = [];
    const group = { retryBackend: async (id: string) => { calls.push(id); } };
    await retryDataBackend(group as any, 'remote-1');
    expect(calls).toEqual(['remote-1']);
  });

  it('fails loudly when the core is too old to retry', async () => {
    await expect(retryDataBackend({} as any, 'remote-1'))
      .rejects.toThrow(/不支持重试连接/);
  });
});

describe('supportsBackendRetry', () => {
  it('is a feature detect, not a guess', () => {
    expect(supportsBackendRetry({ retryBackend: async () => {} })).toBe(true);
    expect(supportsBackendRetry({})).toBe(false);
    expect(supportsBackendRetry(null)).toBe(false);
    expect(supportsBackendRetry(undefined)).toBe(false);
  });
});

describe('重试按钮的显示条件（源码锁）', () => {
  const src = readFileSync(new URL('../configurator.ts', import.meta.url), 'utf8');

  it('按钮只在「有错误 + 没有同步对」时渲染', () => {
    expect(src).toContain('if (showError && noPair && onRetry)');
  });

  it('有 pair 的错误不叫「未建立同步对」，也不给重试（那是某一轮同步失败）', () => {
    expect(src).toContain("const errorHeadline = noPair ? '未建立同步对' : '同步出错（同步对还在）'");
    // 有 pair 时库层 retryBackend 是空操作，画按钮等于骗人
    expect(src).toContain('const noPair = !hasPair');
  });

  it('把「不会自动重试」写在按钮旁边，不让人以为点了才开始重试', () => {
    expect(src).toContain('建对是一次性动作，失败后不会自动重试');
  });

  it('三个卡片入口都做了能力探测（旧版库不出现按钮）', () => {
    const occurrences = src.split('onRetryBackend: supportsBackendRetry').length - 1;
    expect(occurrences).toBe(3);
  });
});
