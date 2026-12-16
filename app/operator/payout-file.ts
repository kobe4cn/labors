// Payout 批次的付款文件（#1310，ADR 0015）：第一版不做自动转账，财务触发
// Run payout 后按批次导出 CSV，上传网银做批量付款或对照着手工转账。
// 文件是 UTF-8 带 BOM（Excel 直接打开中文不乱码），列依次是收款户名、
// 银行账号、金额、Particulars / Code / Reference。Reference 用
// `P<批次序号>-<行号>`：新西兰银行这几个栏位各限 12 字符，放不下 uuid。
// 户名与账号是建批时存的 Worker 自填快照，当不可信文本处理：先防公式
// 注入（首位是 = + - @ TAB CR 的前面加 '），再按 RFC 4180 转义——顺序
// 反过来的话，加引号后的字段首字符是引号，公式前缀就被盖住了。
// 本模块是纯函数：不碰会话和仓库，路由（app/routes/operator.payouts.
// $payoutId*）自己先过财务门禁再调用。
import type { Cents } from "../core/money";
import type { Payout, PayoutBatchLineForExport } from "../core/ports";

export const PAYOUT_PARTICULARS = "Labors";
export const PAYOUT_CODE = "Payout";

const CSV_HEADER =
  "Payee name,Account number,Amount,Particulars,Code,Reference";

/** 表格软件会把这些字符开头的格子当公式算（OWASP 公式注入）。 */
const FORMULA_PREFIX = /^[=+\-@\t\r]/;

/** RFC 4180：含逗号、双引号、CR、LF 的字段必须整格加双引号。 */
const NEEDS_QUOTES = /["",\r\n]/;

/** 批次行的 Reference：P<批次序号>-<行号>。 */
export function payoutReference(seq: number, lineNo: number): string {
  return `P${seq}-${lineNo}`;
}

/**
 * 一个 CSV 字段。非字符串当空串（不强转成字符串）：账号、户名以外
 * 的值传进来也不该变成 "42" 一类的文本。
 */
export function csvField(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  const text = FORMULA_PREFIX.test(value) ? `'${value}` : value;
  if (!NEEDS_QUOTES.test(text)) {
    return text;
  }
  return `"${text.replaceAll('"', '""')}"`;
}

/** 付款文件里的金额：两位小数的元（12345 → 123.45），不带货币符号和千分位。 */
export function payoutAmount(cents: Cents): string {
  return `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

/** 整个付款文件：BOM + 表头 + 按 lineNo 升序的行，行尾 CRLF。 */
export function buildPayoutCsv(
  payout: Pick<Payout, "seq">,
  lines: ReadonlyArray<
    Pick<
      PayoutBatchLineForExport,
      "lineNo" | "amount" | "accountName" | "accountNumber"
    >
  >,
): string {
  const rows = [...lines]
    .sort((a, b) => a.lineNo - b.lineNo)
    .map((line) =>
      [
        csvField(line.accountName),
        csvField(line.accountNumber),
        payoutAmount(line.amount),
        PAYOUT_PARTICULARS,
        PAYOUT_CODE,
        payoutReference(payout.seq, line.lineNo),
      ].join(","),
    );
  return `﻿${[CSV_HEADER, ...rows].join("\r\n")}\r\n`;
}
