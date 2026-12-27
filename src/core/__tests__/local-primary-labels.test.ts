/**
 * 本地主存储的文案口径。
 *
 * 它既是「数据存在哪」的答案，也容易被写成「跟同步无关」——那是错的：
 * 数据从它同步出去，每个远端后端都是它的副本。这里把口径钉住，防止回流。
 */
import { describe, it, expect } from 'vitest';
import {
  LOCAL_PRIMARY_BADGE_TEXT,
  LOCAL_PRIMARY_BADGE_TITLE,
  LOCAL_PRIMARY_STORE_TITLE,
} from '../local-primary-labels';

describe('本地主存储文案', () => {
  it('徽标说清它是数据本体，不说「不参与同步」', () => {
    expect(LOCAL_PRIMARY_BADGE_TEXT).toContain('数据本体');
    expect(LOCAL_PRIMARY_BADGE_TEXT).not.toContain('不参与同步');
  });

  it('悬停说明讲清「同步对＝本地库 ↔ 后端（双向）」', () => {
    expect(LOCAL_PRIMARY_BADGE_TITLE).toContain('同步对＝本地库 ↔ 后端');
    expect(LOCAL_PRIMARY_BADGE_TITLE).toContain('双向');
    expect(LOCAL_PRIMARY_BADGE_TITLE).toContain('不跨设备复制');
  });

  it('库名说明不再用含糊的 source 措辞', () => {
    expect(LOCAL_PRIMARY_STORE_TITLE).toContain('数据本体');
    expect(LOCAL_PRIMARY_STORE_TITLE).not.toContain('不参与同步');
  });
});
