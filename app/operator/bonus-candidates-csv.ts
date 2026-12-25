// Bonus 候选名单的 CSV（#2871，UAT 第四轮 Q5）：财务从名单页导出，列与
// 页面一致（月份 + Worker / Tier / Reliability / 完成单数 / Job 价格合计 /
// Service Fee 合计），表头固定英文。隐私最小化：只导出 Worker 显示名，
// 不导出 Worker id、手机号、银行账号（对照打款付款文件 payout-file，
// 那份才有账号）。文件是 UTF-8 带 BOM、行尾 CRLF（同 payout-file，
// Excel 直接打开不乱码）；每个单元格都经 csvField（公式注入防护 +
// RFC 4180 转义），金额用 payoutAmount（两位小数、不带货币符号）。
// Tier 在文件里固定英文（表头也是固定英文，不随请求语言变）。
// 本模块是纯函数：不碰会话和仓库，路由自己先过财务门禁再调用。
import type { Tier } from "../core/ports";
import type { BonusCandidatesResult } from "../core/bonus-candidates";
import { csvField, payoutAmount } from "./payout-file";

const CSV_HEADER =
  "Month,Worker,Tier,Reliability,Completed assignments,Job price total,Service Fee total";

/** Tier 的文件内英文写法（与 en 字典 operator.tiers.tier.* 一致）。 */
const TIER_LABEL: Record<Tier, string> = {
  newcomer: "Newcomer",
  skilled: "Skilled",
  senior: "Senior",
  certified: "Certified",
};

/** 整个名单文件：BOM + 表头 + 各行 + 末行 Total，行尾 CRLF。 */
export function buildBonusCandidatesCsv(
  month: string,
  result: BonusCandidatesResult,
): string {
  const rows = result.rows.map((row) =>
    [
      csvField(month),
      csvField(row.displayName),
      csvField(TIER_LABEL[row.tier]),
      csvField(String(row.reliabilityScore)),
      csvField(String(row.completedCount)),
      csvField(payoutAmount(row.jobPriceTotal)),
      csvField(payoutAmount(row.serviceFeeTotal)),
    ].join(","),
  );
  // 末行 Total：三项合计落在三个数值列，Worker / Tier / Reliability 留空
  // （入选人数没有对应的列，页面页头看）。
  const total = [
    csvField("Total"),
    "",
    "",
    "",
    csvField(String(result.totals.completedCount)),
    csvField(payoutAmount(result.totals.jobPriceTotal)),
    csvField(payoutAmount(result.totals.serviceFeeTotal)),
  ].join(",");
  return `﻿${[CSV_HEADER, ...rows, total].join("\r\n")}\r\n`;
}
