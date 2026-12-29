// 运营端表格里长 id 的缩短显示口径（#3306）：优先显示名字，没有名字
//（loadUserNames / orgNames 已回落到 id 本身）时改显前 8 位加「…」，
// 完整 id 由单元格的 title 属性悬停查看（筛选 URL 参数照旧用完整 id）。
// 纯函数，不碰 i18n；user-names 负责名字本身，这里只管「名字还是缩短
// id」。1440 宽下完整 UUID 逐字折行（#3234 审核、第七轮 G2），表格里
// 不再出现完整 UUID 文本。
/** 长于这个值的 id 缩短显示；种子账号 operator-1 这类短 id 原样。 */
const SHORT_ID_MAX_LENGTH = 12;

/** 长 id 取前 8 位加「…」，不超过 12 位的 id 原样返回。 */
export function shortId(id: string): string {
  return id.length > SHORT_ID_MAX_LENGTH ? `${id.slice(0, 8)}…` : id;
}

/**
 * 一格的显示串：label 是取名结果（名字或回落后的 id 本身）。label 与
 * id 相同说明没有名字，改显缩短 id；有名字时名字原样（名字碰巧和 id
 * 一样的概率可以忽略，照 userDisplayName 回落口径的相等判断）。
 */
export function labelOrShortId(label: string, id: string): string {
  return label === id ? shortId(id) : label;
}
