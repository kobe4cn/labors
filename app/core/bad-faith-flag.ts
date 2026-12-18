import type { BadFaithFlagEvent } from "./dispute";

/**
 * Requester 当前是否处于 Bad-faith Flag 标记中（#439，GLOSSARY「Bad-faith
 * Flag」）：只看 seq 最大的那条事件——flag = 标记中；revoke 或没有事件 =
 * 未标记（口径同 BadFaithFlagEvent 的注释）。不靠数 flag / revoke 条数，
 * 也不假定输入按 seq 排好序。
 */
export function isBadFaithFlagActive(
  events: readonly BadFaithFlagEvent[],
): boolean {
  let latest: BadFaithFlagEvent | undefined;
  for (const event of events) {
    if (latest === undefined || event.seq > latest.seq) {
      latest = event;
    }
  }
  return latest?.action === "flag";
}
