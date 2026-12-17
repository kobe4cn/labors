// AddressFinder 候选 id 的形状校验（#1833；#1899 放宽）：发布表单按 id
// 回查详情的入口校验。纯函数、不 import .server 模块：资源路由（请求期
// 校验联想参数）与发布页 action（发布时回查坐标）共用这一份，同一种
// 校验全仓只有一份。

// AddressFinder 的候选 id（pxid，形如 2-.F.1W.p.0Bnrq 或 2-.1.6.m.V$H）：
// 上游不保证字符集，可打印 ASCII、不含空白。
const ID_PATTERN = /^[\x21-\x7E]{1,64}$/;

/**
 * 候选 id 校验：只认 pxid 形状（可打印 ASCII（0x21–0x7E）、不含空白，
 * 1–64 位；#1899 放宽——真实地址的 pxid 可能带 $）。形状不对按「没选中
 * 候选」处理，返回 undefined。不 trim——空白本身就是形状错误。放行的
 * 串只经 URLSearchParams 进上游查询串（app/address/addressfinder.server.ts
 * 的 callUpstream），不进 URL 路径 / HTML 字符串 / 日志 / 数据库，
 * `/ \ : @ ? # %` 这类标点不构成威胁。
 */
export function parseLookupId(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  return ID_PATTERN.test(v) ? v : undefined;
}
