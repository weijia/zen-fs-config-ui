/**
 * UI 层的暂停入口：只是把「本机暂停」转发给库，并对旧版库明确报错。
 *
 * 这里盯两件事：
 * 1. 新版库 → 原样调用 `setBackendPaused(id, paused)`（配置组与数据组各一个入口）；
 * 2. 旧版库（没有该方法）→ 抛出可读错误，而不是静默什么都不做
 *    （静默失败会让用户以为点了暂停，实际还在同步）。
 */
import { describe, it, expect } from 'vitest';
import { setConfigBackendPaused, setDataBackendPaused } from '../api';

describe('setConfigBackendPaused', () => {
  it('forwards to the core implementation', async () => {
    const calls: Array<[string, boolean]> = [];
    const repo = {
      setBackendPaused: async (id: string, paused: boolean) => { calls.push([id, paused]); },
    };
    await setConfigBackendPaused(repo as any, 'gitee', true);
    await setConfigBackendPaused(repo as any, 'gitee', false);
    expect(calls).toEqual([['gitee', true], ['gitee', false]]);
  });

  it('fails loudly when the core is too old to pause', async () => {
    await expect(setConfigBackendPaused({} as any, 'gitee', true))
      .rejects.toThrow(/不支持暂停同步/);
  });
});

describe('setDataBackendPaused', () => {
  it('forwards to the core implementation', async () => {
    const calls: Array<[string, boolean]> = [];
    const group = {
      setBackendPaused: async (id: string, paused: boolean) => { calls.push([id, paused]); },
    };
    await setDataBackendPaused(group as any, 'remote-1', true);
    expect(calls).toEqual([['remote-1', true]]);
  });

  it('fails loudly when the core is too old to pause', async () => {
    await expect(setDataBackendPaused({} as any, 'remote-1', true))
      .rejects.toThrow(/不支持暂停同步/);
  });
});
