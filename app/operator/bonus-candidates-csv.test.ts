// Bonus 候选名单 CSV 的用例（#2871）：BOM、表头、CRLF、金额两位小数
// 不带货币符号、末行 Total，以及显示名以 = 开头时的公式注入防护（同
// payout-file 的口径，见 app/test/malicious-inputs.test.ts 的接线）。
import { describe, expect, it } from "vitest";

import type { BonusCandidatesResult } from "../core/bonus-candidates";
import { buildBonusCandidatesCsv } from "./bonus-candidates-csv";

const BOM = "﻿";

const MONTH = "2026-11";

function result(rows: BonusCandidatesResult["rows"]): BonusCandidatesResult {
  return {
    rows,
    totals: rows.reduce(
      (accumulator, row) => ({
        workers: accumulator.workers + 1,
        completedCount: accumulator.completedCount + row.completedCount,
        jobPriceTotal: accumulator.jobPriceTotal + row.jobPriceTotal,
        serviceFeeTotal: accumulator.serviceFeeTotal + row.serviceFeeTotal,
      }),
      { workers: 0, completedCount: 0, jobPriceTotal: 0, serviceFeeTotal: 0 },
    ),
  };
}

describe("buildBonusCandidatesCsv", () => {
  it("空名单：BOM + 表头 + Total 行，CRLF 结尾", () => {
    const csv = buildBonusCandidatesCsv(MONTH, result([]));

    expect(csv).toBe(
      `${BOM}Month,Worker,Tier,Reliability,Completed assignments,Job price total,Service Fee total\r\nTotal,,,,0,0.00,0.00\r\n`,
    );
  });

  it("两行名单：月份列相同，金额两位小数不带货币符号，末行 Total 是三列合计", () => {
    const csv = buildBonusCandidatesCsv(MONTH, result([
      {
        workerId: "worker-1",
        displayName: "Worker 1",
        tier: "senior",
        reliabilityScore: 96,
        completedCount: 3,
        jobPriceTotal: 123_45,
        serviceFeeTotal: 6_00,
      },
      {
        workerId: "worker-2",
        displayName: "Worker 2",
        tier: "newcomer",
        reliabilityScore: 71,
        completedCount: 1,
        jobPriceTotal: 100_00,
        serviceFeeTotal: 2_50,
      },
    ]));

    const lines = csv.split("\r\n");
    expect(lines).toHaveLength(5);
    expect(lines[4]).toBe("");
    expect(lines[0]).toBe(
      `${BOM}Month,Worker,Tier,Reliability,Completed assignments,Job price total,Service Fee total`,
    );
    expect(lines[1]).toBe(
      "2026-11,Worker 1,Senior,96,3,123.45,6.00",
    );
    expect(lines[2]).toBe(
      "2026-11,Worker 2,Newcomer,71,1,100.00,2.50",
    );
    expect(lines[3]).toBe("Total,,,,4,223.45,8.50");
  });

  it("显示名以 = 开头：前面加 '，不被表格软件当公式（OWASP 公式注入）", () => {
    const csv = buildBonusCandidatesCsv(MONTH, result([
      {
        workerId: "worker-x",
        displayName: "=cmd|' /C calc'!A0",
        tier: "skilled",
        reliabilityScore: 50,
        completedCount: 1,
        jobPriceTotal: 10_00,
        serviceFeeTotal: 0,
      },
    ]));

    const lines = csv.split("\r\n");
    expect(lines[1]).toContain("'=cmd|' /C calc'!A0");
    // 公式前缀加了引号后整格不再含逗号，也不需要 RFC 4180 引号包裹。
    expect(lines[1]?.startsWith("2026-11,'=cmd|' /C calc'!A0,Skilled,50,1,10.00,0.00")).toBe(
      true,
    );
  });

  it("显示名含逗号：整格 RFC 4180 引号包裹，解回来仍是一列", () => {
    const csv = buildBonusCandidatesCsv(MONTH, result([
      {
        workerId: "worker-y",
        displayName: "Li, Wei",
        tier: "certified",
        reliabilityScore: 88,
        completedCount: 2,
        jobPriceTotal: 50_00,
        serviceFeeTotal: 1_25,
      },
    ]));

    const lines = csv.split("\r\n");
    expect(lines[1]).toBe(
      "2026-11,\"Li, Wei\",Certified,88,2,50.00,1.25",
    );
  });
});
