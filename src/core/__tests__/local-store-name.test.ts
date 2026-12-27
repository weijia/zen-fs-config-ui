/**
 * 组内置本地主存储的库名。
 *
 * 这是「数据到底存在哪」的唯一答案，界面必须写对：
 *  - 配置组：`zen-fs-config-config-{appId}`；
 *  - 数据组：`zen-fs-config-data-{appId}-{groupId}`，但 **id 为 default 的组沿用
 *    旧库名 `zen-fs-config-data-{appId}`**（没有后缀）。写成带后缀会让人以为
 *    「本地数据不见了」。
 */
import { describe, it, expect } from 'vitest';
import { localStoreNameFor } from '../configurator';

describe('localStoreNameFor', () => {
  it('配置组用 config 前缀', () => {
    expect(localStoreNameFor('config', 'bookkeeping', 'config')).toBe('zen-fs-config-config-bookkeeping');
  });

  it('普通数据组按 groupId 隔离', () => {
    expect(localStoreNameFor('data', 'bookkeeping', 't_replica')).toBe(
      'zen-fs-config-data-bookkeeping-t_replica',
    );
  });

  it('default 数据组沿用旧库名（不带 -default 后缀）', () => {
    expect(localStoreNameFor('data', 'bookkeeping', 'default')).toBe('zen-fs-config-data-bookkeeping');
  });

  it('组 id 为空时按 default 处理', () => {
    expect(localStoreNameFor('data', 'golf', '')).toBe('zen-fs-config-data-golf');
  });
});
