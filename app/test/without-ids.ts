/**
 * 「不含金额」这类断言先去掉文本里的随机 id 再查：id 是随机 UUID，
 * 可能碰巧带和金额相同的数字串（如 …2500），不去掉会偶发误报（#3853）。
 * 照 refund-dispatch.test.ts 的同名局部函数提升成共用 helper。
 */
export function withoutIds(
  text: string,
  ...ids: (string | null | undefined)[]
): string {
  let stripped = text;
  for (const id of ids) {
    if (id) stripped = stripped.replaceAll(id, "");
  }
  return stripped;
}
