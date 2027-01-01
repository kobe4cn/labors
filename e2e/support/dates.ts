// e2e 造数用的日期（#3859 同类隐患）：不要在 spec 里按真实日历年 / 月
// 拼日期（`${new Date().getFullYear() + 1}-06-01` 这类），跨年、年末、
// 闰日、大小月都可能把日期推出业务上限或变成过去——2027-01-01 main 的
// 费率排期用例就因为「+1 年」超过「最多提前 366 天」挂了几个小时。
// 受「最多提前 N 天」「必须在未来」约束的日期一律相对当前时刻按天数算；
// 只要求「晚于今天」、又想固定月日好断言本地化展示的（证件有效期），
// 用 isoDateYearsAhead。app/conventions.test.ts 挡 spec 里新增的
// getFullYear() ± N 写法，本文件是唯一的豁免。

const DAY_MS = 86_400_000;

/** 距现在 days 天的日期（UTC 日，YYYY-MM-DD）。days 可为负。 */
export function isoDateDaysFromNow(days: number): string {
  return new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 10);
}

/** 当前 UTC 年份加 years（years ≥ 2，理由见 isoDateYearsAhead）。 */
export function calendarYearAhead(years: number): number {
  if (!Number.isInteger(years) || years < 2) {
    throw new Error(`calendarYearAhead: years must be an integer >= 2, got ${years}`);
  }
  return new Date(Date.now()).getUTCFullYear() + years;
}

/**
 * years 年后那一年的 monthDay（MM-DD），如 isoDateYearsAhead(3, "06-30")。
 * 只用于「晚于今天」即合法、没有上限的日期（证件 / 签证有效期：
 * app/operator/credential-review-form.ts 的 parseExpiryDate 只拒今天及更早）。
 *
 * 在任何时刻运行都合法：结果 ≥ (UTC 年 + 2)-01-01，比 UTC 当天至少晚
 * 一年，而 NZ / 运行机本地的「今天」与 UTC 日最多差一天，所以一定晚于
 * 今天（years = 1 时 UTC 12-31 / NZ 01-01 配上 "01-01" 会撞上今天，故
 * 要求 ≥ 2）。monthDay 拒绝 02-29（非闰年不存在）。
 */
export function isoDateYearsAhead(years: number, monthDay: string): string {
  if (!/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(monthDay) || monthDay === "02-29") {
    throw new Error(`isoDateYearsAhead: invalid month-day ${monthDay}`);
  }
  const iso = `${calendarYearAhead(years)}-${monthDay}`;
  if (new Date(`${iso}T00:00:00Z`).toISOString().slice(0, 10) !== iso) {
    throw new Error(`isoDateYearsAhead: ${iso} does not exist`);
  }
  return iso;
}
