import { describe, expect, it } from 'vitest';
import { describeLocalStoreDeletion, localStoreDeleteHintText } from '../data-group-removal.js';

describe('localStoreDeleteHintText', () => {
  it('把真实库名写进勾选项，并说明不勾的后果', () => {
    const text = localStoreDeleteHintText('zen-fs-config-data-bookkeeping');
    expect(text).toContain('zen-fs-config-data-bookkeeping');
    expect(text).toContain('同时删除本机库');
    expect(text).toContain('不勾则库会留在本机');
  });

  it('default 组沿用无后缀旧库名（不能误导成别的库）', () => {
    expect(localStoreDeleteHintText('zen-fs-config-data-bookkeeping'))
      .not.toContain('zen-fs-config-data-bookkeeping-default');
  });
});

describe('describeLocalStoreDeletion', () => {
  it('删成功不打扰用户', () => {
    expect(describeLocalStoreDeletion({
      storeName: 'zen-fs-config-data-bookkeeping',
      deleted: true,
      blocked: false,
    })).toBeNull();
  });

  it('被其它标签页占用时说明库名与处理办法', () => {
    const msg = describeLocalStoreDeletion({
      storeName: 'zen-fs-config-data-bookkeeping-t_replica',
      deleted: false,
      blocked: true,
    });
    expect(msg).toContain('zen-fs-config-data-bookkeeping-t_replica');
    expect(msg).toContain('其它页面占用');
    expect(msg).toContain('关闭其它打开本应用的标签页');
  });

  it('组已删但删库失败时，不谎报成功', () => {
    const msg = describeLocalStoreDeletion({
      storeName: 'zen-fs-config-data-bookkeeping-t_replica',
      deleted: false,
      blocked: false,
      error: 'QuotaExceededError',
    });
    expect(msg).toContain('组已删除');
    expect(msg).toContain('未能删除');
    expect(msg).toContain('QuotaExceededError');
  });

  it('没有 IndexedDB 的环境如实说明', () => {
    const msg = describeLocalStoreDeletion({
      storeName: 'zen-fs-config-data-x',
      deleted: false,
      blocked: false,
      unsupported: true,
    });
    expect(msg).toContain('没有 IndexedDB');
  });
});
