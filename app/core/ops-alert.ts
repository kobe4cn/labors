/**
 * 最小运维告警（#1032，真实收款 5e）：打一行 `[ops-alert]` 前缀的
 * console.error，交给日志平台按前缀和阈值告警。项目目前没有别的告警
 * 机制（没有 Sentry，也没有 alert 表；`Notifier` 只发给用户），Web 又是
 * 多实例、不能在进程里计数判断「持续失败」，所以每失败一次打一行，
 * 阈值交给日志平台。超时对账、旧 intent 被付款的兄弟票复用这个 helper。
 *
 * 字段值里的 C0 控制字符和 DEL（含 LF/CR）换成 ?、超长截断，保证输出
 * 永远只有一行——日志平台按行解析，多出的一行既会混进别的日志，也能
 * 被不可信输入用来伪造日志行。event 名与字段名是调用方代码里的常量，
 * 不做处理。
 */
const CONTROL_OR_DEL = /[\u0000-\u001F\u007F]/g;
const MAX_FIELD_VALUE_LENGTH = 200;

export function opsAlert(
  event: string,
  fields: Record<string, string> = {},
): void {
  const parts = Object.entries(fields).map(
    ([key, value]) =>
      `${key}=${value
        .replace(CONTROL_OR_DEL, "?")
        .slice(0, MAX_FIELD_VALUE_LENGTH)}`,
  );
  const fieldsText = parts.length > 0 ? ` ${parts.join(" ")}` : "";
  console.error(`[ops-alert] ${event}${fieldsText}`);
}
