/**
 * 「删除数据组」这件事的两块可测逻辑，故意抽成纯函数：
 *  1. 勾选「同时删除本机库」时的后果文案（库名必须写出来，否则用户不知道删的是什么）；
 *  2. 删库结果 → 要不要提示、提示什么（成功就别打扰，失败/被占用必须说清原因）。
 *
 * 语义边界：删除组描述符 ≠ 删除本机数据。不勾时本机库会留成孤儿库，
 * 所以默认值必须是 false，文案里也要写明「不勾则库会留在本机」。
 */

export interface LocalStoreDeletionLike {
  storeName: string;
  deleted: boolean;
  blocked: boolean;
  unsupported?: boolean;
  error?: string;
}

/** 勾选项后面的说明文字（含真实库名）。 */
export function localStoreDeleteHintText(storeName: string): string {
  return `同时删除本机库 ${storeName}`
    + '（本机这份数据会被删掉，之后只能从远端重新拉；不勾则库会留在本机）';
}

/**
 * 删库结果 → 给用户的提示；`null` 表示不需要弹（删成功，或组已删掉、库本来就不存在）。
 */
export function describeLocalStoreDeletion(result: LocalStoreDeletionLike): string | null {
  if (result.deleted) return null;
  if (result.blocked) {
    return `组已删除，但本机库 ${result.storeName} 被其它页面占用，尚未删除。\n\n`
      + '请关闭其它打开本应用的标签页，刷新后再清理（或重新勾选删除）。';
  }
  if (result.unsupported) {
    return `组已删除。当前环境没有 IndexedDB，本机库 ${result.storeName} 无从删除。`;
  }
  return `组已删除，但本机库 ${result.storeName} 未能删除：${result.error ?? '未知原因'}`;
}
