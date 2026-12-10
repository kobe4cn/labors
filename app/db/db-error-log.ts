import { DrizzleQueryError } from "drizzle-orm";

/**
 * 把错误格式化成可以安全打进服务端日志的文本（#257）。
 *
 * drizzle（0.45）的 DrizzleQueryError 的 message 是
 * `Failed query: <sql>\nparams: <params>`，stack 开头同样带 params：
 * 直接打 error / error.message / error.stack 会把查询参数（手机号等
 * 个人信息）带进日志（.sandcastle/PROJECT.md 隐私红线）。所以对
 * DrizzleQueryError 只输出 SQL 模板（占位符形式）加 cause 的 code /
 * message；cause 只取这两个字段——pg 的 DatabaseError.detail 可能是
 * `Key (phone)=(+64…)`，不能打整个对象。其他错误也截掉 `\nparams:`
 * 及之后的内容兜底（比如 drizzle 包了一层没被 instanceof 认出的场景）。
 *
 * 只减少日志里的个人信息，不新增任何输出。
 */
export function formatErrorForLog(error: unknown): string {
  if (error instanceof DrizzleQueryError) {
    return `[db] 查询失败：${error.query}（${formatCause(error.cause)}）`;
  }
  return cutParams(`${nameAndMessage(error)}\n${stackOf(error)}`);
}

/** cause 只取 code 和 message；AggregateError（pg 多地址失败）取内层各条。 */
function formatCause(cause: unknown): string {
  if (!(cause instanceof Error)) {
    return cause === undefined ? "无底层错误信息" : `cause（${typeof cause}）`;
  }
  const errors =
    cause instanceof AggregateError
      ? cause.errors.filter((inner): inner is Error => inner instanceof Error)
      : [cause];
  if (errors.length === 0) {
    return "无底层错误信息";
  }
  return errors
    .map((inner) => {
      const code = (inner as { code?: unknown }).code;
      return typeof code === "string" ? `${code}: ${inner.message}` : inner.message;
    })
    .join("; ");
}

function nameAndMessage(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  // 整只 String() 不可控（对象可能带自定义 toString），只报类型。
  return `非 Error 值（${typeof error}）`;
}

function stackOf(error: unknown): string {
  return error instanceof Error ? (error.stack ?? "") : "";
}

/** 截掉 `\nparams:` 及之后的内容；drizzle 之外的对象拼进 message 时兜底。 */
function cutParams(text: string): string {
  const at = text.indexOf("\nparams:");
  return at >= 0 ? text.slice(0, at) : text;
}
