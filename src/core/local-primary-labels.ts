/**
 * 组内置本地主存储（`local-idb`）在界面上的说法。
 *
 * 它是这一组的**数据本体**：页面读写都落在这里，每个远端后端都是它的副本，
 * 同步对的两端就是「本地库 ↔ 该后端」（双向）。旧文案写成
 * `隐式 source · 不参与同步`，读起来像「它跟同步无关」——正好说反了：
 * 数据就是从它同步出去的。它「不参与」的只有一件事：不作为副本登记到后端清单、
 * 不跨设备复制（每台设备各有一份自己的本地库）。
 */
export const LOCAL_PRIMARY_BADGE_TEXT = '数据本体 · 各设备各一份';

export const LOCAL_PRIMARY_BADGE_TITLE =
  '页面读写都落在它上面；每个远端后端都是它的副本，同步对＝本地库 ↔ 后端（双向）。'
  + '它不进后端清单、不能删除，也不跨设备复制——每台设备各有一份自己的本地库。';

export const LOCAL_PRIMARY_STORE_TITLE =
  '该组的内置本地主存储（数据本体 / 离线缓存），不出现在组描述符里';

/**
 * 「本地存储」类后端：某台设备上的数据本体/缓存，不能当副本加进组里。
 *
 * `IndexedDBPath` 必须一起挡——它是 path-keyed 布局的浏览器库，同样是本地存储；
 * 漏掉它，用户就能把本地库当远端加进组，卡片上于是多出一行「IndexedDB」。
 */
export const LOCAL_BACKEND_TYPES: ReadonlySet<string> = new Set([
  'IndexedDB',
  'IndexedDBPath',
  'InMemory',
]);

/** 这个后端类型是否属于「本地存储」（不能作为副本添加）。 */
export function isLocalBackendType(type: string): boolean {
  return LOCAL_BACKEND_TYPES.has(type);
}

/**
 * 本地主存储的**实际布局**说法。
 *
 * `IndexedDB`（老布局：inode 表 + 内容）与 `IndexedDBPath`（按路径存：一个路径
 * 一条记录）是两个不同的浏览器库，同屏出现时如果都只写「IndexedDB」，用户会
 * 以为是同一个库画了两遍。这里把差别写出来，且不改「数据本体」这层语义。
 */
export function localPrimaryTypeLabel(type: string): string {
  switch (type) {
    case 'IndexedDB':
      return 'IndexedDB';
    case 'IndexedDBPath':
      return 'IndexedDB（按路径存）';
    case 'InMemory':
      return '内存（重启即失）';
    case 'Folder':
      return '本地文件夹';
    default:
      return type;
  }
}

