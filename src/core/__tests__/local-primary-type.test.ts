import { describe, expect, it } from 'vitest';
import { getBackendMetadataList } from '../api.js';
import { isLocalBackendType, localPrimaryTypeLabel } from '../local-primary-labels.js';

describe('isLocalBackendType', () => {
  it('IndexedDB / IndexedDBPath / InMemory 都算本地存储', () => {
    expect(isLocalBackendType('IndexedDB')).toBe(true);
    expect(isLocalBackendType('IndexedDBPath')).toBe(true);
    expect(isLocalBackendType('InMemory')).toBe(true);
  });

  it('远端后端不算本地存储', () => {
    for (const type of ['RemoteStorage', 'WebDAV', 'S3', 'Gitee']) {
      expect(isLocalBackendType(type)).toBe(false);
    }
  });
});

describe('localPrimaryTypeLabel', () => {
  it('两种浏览器库写法不同，避免同屏看成同一个库', () => {
    expect(localPrimaryTypeLabel('IndexedDB')).toBe('IndexedDB');
    expect(localPrimaryTypeLabel('IndexedDBPath')).toBe('IndexedDB（按路径存）');
    expect(localPrimaryTypeLabel('IndexedDBPath')).not.toBe(localPrimaryTypeLabel('IndexedDB'));
  });

  it('未知类型原样显示，不编造名字', () => {
    expect(localPrimaryTypeLabel('WeirdStore')).toBe('WeirdStore');
  });
});

describe('添加后端的候选列表', () => {
  it('不会把本地存储类型当远端后端提供出来（含 path-keyed 库）', () => {
    // 与 configurator.mount/handleAddBackend 里的过滤口径一致：
    // 本地类型是数据本体，不能当副本加入组。
    const offered = getBackendMetadataList()
      .map((m) => m.type)
      .filter((type) => !isLocalBackendType(type));
    expect(offered).not.toContain('IndexedDB');
    expect(offered).not.toContain('IndexedDBPath');
    expect(offered).not.toContain('InMemory');
  });
});
