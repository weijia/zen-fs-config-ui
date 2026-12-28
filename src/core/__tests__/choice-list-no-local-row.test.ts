import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 回归锁：本机库（local-idb）行只允许由「组卡片」绘制。
 *
 * 0.6.19 起 `DataGroupChoiceList` 也画了一行同库名的 local-idb，而 0.6.20 起
 * 数据组卡片也画了一行，于是同一屏出现两行同库名的本地库，用户会以为
 * 「又多出来一个本地库」。这里用源码级断言锁住单一来源。
 */
describe('候选组列表不重复画本机库行', () => {
  const source = readFileSync(
    new URL('../../react/DataGroupChoiceList.tsx', import.meta.url),
    'utf8',
  );

  it('不再渲染 local-idb 那一行（只剩说明文字里的提及）', () => {
    // 行内会把 local-idb 画成 mono+dim 的标签，这是被删掉的那一段特征。
    expect(source).not.toMatch(/mono,\s*color:\s*c\.muted/);
    expect(source).not.toMatch(/labels\.localRow/);
    expect(source).not.toMatch(/cand\.localStore/);
  });

  it('说明文字仍指路：本机库写在下面对应组卡片里', () => {
    expect(source).toContain('每个组自己的本机库');
    expect(source).toContain('local-idb');
  });
});
