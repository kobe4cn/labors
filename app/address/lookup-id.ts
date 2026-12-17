// AddressFinder 候选 id 的形状校验（#1833）：发布表单按 id 回查详情的
// 入口校验。纯函数、不 import .server 模块：资源路由（请求期校验联想
// 参数）与发布页 action（发布时回查坐标）共用这一份，同一种校验全仓
// 只有一份。

// AddressFinder 的候选 id（pxid，形如 2-.F.1W.p.0Bnrq）。
const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * 候选 id 校验：只认 pxid 形状（字母数字、. _ -，1–64 位）。形状不对按
 * 「没选中候选」处理，返回 undefined。不 trim——空白本身就是形状错误。
 */
export function parseLookupId(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  return ID_PATTERN.test(v) ? v : undefined;
}
