/**
 * 字典文案不支持下划线插值：`{name}` 占位符在页面里替换。用 split/join
 * 而不是 String.replace，值里的 `$` 等字符不会被当作替换模式；同一占位符
 * 出现多次会全部替换。
 */
export function fillTemplate(
  template: string,
  values: Record<string, string>,
): string {
  let result = template;
  for (const [name, value] of Object.entries(values)) {
    result = result.split(`{${name}}`).join(value);
  }
  return result;
}
