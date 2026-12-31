import { DrizzleQueryError } from "drizzle-orm";

/**
 * 把错误格式化成可以安全打进服务端日志的文本（#257）。
 *
 * drizzle（0.45）的 DrizzleQueryError 的 message 是
 * `Failed query: <sql>\nparams: <params>`，stack 开头同样带 params：
 * 直接打 error / error.message / error.stack 会把查询参数（手机号等
 * 个人信息）带进日志（.sandcastle/PROJECT.md 隐私红线）。所以对
 * DrizzleQueryError 只输出 SQL 模板（占位符形式）加脱敏后的 cause
 * （见 formatCause），再附最多 15 行调用栈帧（见 drizzleStackFrames，
 * #3621）——只有栈帧、不带带参数的 message；pg 的 DatabaseError.detail
 * 可能是 `Key (phone)=(+64…)`，不能打整个对象。其他错误也截掉
 * `\nparams:` 及之后的内容兜底（比如 drizzle 包了一层没被 instanceof
 * 认出的场景）。
 */
export function formatErrorForLog(error: unknown): string {
  if (error instanceof DrizzleQueryError) {
    return cutParams(
      `[db] 查询失败：${error.query}（${formatCause(error.cause)}）${drizzleStackFrames(error)}`,
    );
  }
  if (!(error instanceof Error)) {
    // 整只 String() 不可控（对象可能带自定义 toString），只报类型。
    return `非 Error 值（${typeof error}）`;
  }
  return cutParams(`${error.name}: ${error.message}\n${error.stack ?? ""}`);
}

/**
 * DrizzleQueryError 的栈帧（#3621）：stack 头部是 `${name}: ${message}`
 * （跨多行，message 自带 `Failed query: <sql>\nparams: <params>`），
 * 先确认 stack 以这段开头再整段截掉——参数是用户自由文本，可以伪造
 * `\n    at …` 行，只按行首过滤会把参数漏进日志；头部对不上（stack
 * 被改写等）就不附任何帧，宁缺勿泄。剩下只留以空白 + `at ` 开头的
 * 栈帧行、最多 15 行，给日志带上调用方位置而不带参数值。
 */
function drizzleStackFrames(error: DrizzleQueryError): string {
  const { stack } = error;
  if (stack === undefined) {
    return "";
  }
  const header = `${error.name}: ${error.message}`;
  if (!stack.startsWith(header)) {
    return "";
  }
  const frames = stack
    .slice(header.length)
    .split("\n")
    .filter((line) => /^\s+at /.test(line))
    .slice(0, 15);
  return frames.length === 0 ? "" : `\n${frames.join("\n")}`;
}

/** PG SQLSTATE：5 位大写字母 / 数字（22P02、23505…）；ECONNREFUSED 这类 Node 系统错误码不匹配。 */
const PG_SQLSTATE = /^[0-9A-Z]{5}$/;

/**
 * cause 只打 SQLSTATE / 系统错误码加（非 PG 时的）message；AggregateError
 * （pg 多地址失败）取内层各条。带 SQLSTATE 的 PG 错误不打 message——
 * 部分 PG 错误的 message 会回显参数原值（22P02 `invalid input syntax
 * for type uuid: "<原值>"`、22021 等），只打 code 加 constraint / table /
 * column 这几个只含库结构名的标识符字段（#327 方案 A）。detail 任何时候
 * 都不打（可能是 `Key (phone)=(+64…)`）。不带 SQLSTATE 的错误
 * （ECONNREFUSED 这类）不含用户输入，照旧输出 `code: message`。
 */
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
      const code = "code" in inner ? inner.code : undefined;
      if (typeof code !== "string") {
        return inner.message;
      }
      if (!PG_SQLSTATE.test(code)) {
        return `${code}: ${inner.message}`;
      }
      const parts = [code];
      // pg 的 DatabaseError 才带这几个标识符字段，只收字符串值。
      for (const key of ["constraint", "table", "column"] as const) {
        const value = identifierField(inner, key);
        if (value !== undefined) {
          parts.push(`${key}=${value}`);
        }
      }
      return parts.join(" ");
    })
    .join("; ");
}

/** 截掉 `\nparams:` 及之后的内容；drizzle 之外的对象拼进 message 时兜底。 */
function cutParams(text: string): string {
  const at = text.indexOf("\nparams:");
  return at >= 0 ? text.slice(0, at) : text;
}

/** 取 pg DatabaseError 上可能存在的标识符字段；不存在或非字符串返回 undefined。 */
function identifierField(
  inner: Error,
  key: "constraint" | "table" | "column",
): string | undefined {
  // Error 的类型上没声明这几个字段，逐个用 in 收窄后取（同上面取 code 的
  // 写法），取到的值先校验是字符串再给调用方输出。
  switch (key) {
    case "constraint":
      return "constraint" in inner && typeof inner.constraint === "string"
        ? inner.constraint
        : undefined;
    case "table":
      return "table" in inner && typeof inner.table === "string" ? inner.table : undefined;
    case "column":
      return "column" in inner && typeof inner.column === "string" ? inner.column : undefined;
  }
}
