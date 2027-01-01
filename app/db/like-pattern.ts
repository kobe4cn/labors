// LIKE / ILIKE 模式的通配符转义（#3805，#3736 拆 2/3）：把用户给的搜索词
// 拼进 `'%…%'` 之前调用，`%`、`_`、`\` 按字面匹配、不当通配符。与转义符
// 配套使用：SQL 里要写 `ESCAPE '\'`（PostgreSQL LIKE 的默认转义符也是
// 反斜杠，显式写出不依赖该默认值），转义符用绑定参数传（写成 SQL 字面量
// 受 standard_conforming_strings 影响）。这里只转义这三个字符：搜索词
// 的其余规范化（不含控制字符、长度上限）在 parseWorkerSearch 与
// assertWorkerSearchQuery。

/**
 * 转义 LIKE / ILIKE 模式里的通配符：`\`、`%`、`_` 各前加一个 `\`。
 * 三个字符在一次 replace 里同时匹配——replace 不会回头匹配替换出来的
 * `\`，所以 `\` 本身也只被转义一次。
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}
