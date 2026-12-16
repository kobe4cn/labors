import { describe, expect, it } from "vitest";

import { planBankAccountRow, planPayoutLineRow } from "./reencrypt-bank-accounts";

// 连库的 reencryptBankAccounts 用例在 postgres-repository.test.ts（连测试库的用例
// 只能放在那个文件，见 pg-test-isolation.test.ts）。

describe("planBankAccountRow（逐行判断的纯函数）", () => {
  // 各段按严格 base64 现算（Buffer.alloc 的编码必然规范）：iv 12 字节、
  // tag 16 字节，手写字母凑段长会被 decodeBase64 的末尾比特检查挡掉。
  const WELL_FORMED_V1 = `v1:${Buffer.alloc(12, 1).toString("base64")}:${Buffer.alloc(16, 1).toString("base64")}:YQ==`;

  it("密文为空串也走轮换（由 decrypt 抛「密文格式不对」计入 failed，不回填明文——明文列已删，#1669）", () => {
    expect(planBankAccountRow("", 1)).toEqual({ action: "rotate", ciphertext: "" });
  });

  it("密文版本不是当前版本、格式不对、密钥版本没配置都轮换（由 decrypt 抛固定文案计入 failed）", () => {
    expect(planBankAccountRow(WELL_FORMED_V1.replace("v1:", "v2:"), 1)).toEqual(
      {
        action: "rotate",
        ciphertext: WELL_FORMED_V1.replace("v1:", "v2:"),
      },
    );
    // 格式不对（v0 不是合法版本号）→ 轮换路径上抛「密文格式不对」。
    expect(planBankAccountRow("v0:garbage", 1)).toEqual({
      action: "rotate",
      ciphertext: "v0:garbage",
    });
    // 版本没配置 → 轮换路径上抛「密文用的密钥版本没有配置」。
    expect(planBankAccountRow(WELL_FORMED_V1.replace("v1:", "v99:"), 1)).toEqual(
      {
        action: "rotate",
        ciphertext: WELL_FORMED_V1.replace("v1:", "v99:"),
      },
    );
  });

  it("已是当前版本的行跳过", () => {
    expect(planBankAccountRow(WELL_FORMED_V1, 1)).toEqual({ action: "skip" });
  });
});

describe("planPayoutLineRow（payout_lines 逐行判断的纯函数，#1721）", () => {
  // 与上面 planBankAccountRow 同一份现算密文：iv 12 字节、tag 16 字节。
  const WELL_FORMED_V1 = `v1:${Buffer.alloc(12, 1).toString("base64")}:${Buffer.alloc(16, 1).toString("base64")}:YQ==`;

  it("密文为 NULL 回填（明文列还在，用明文补密文加掩码，#1721）", () => {
    expect(planPayoutLineRow(null, 1)).toEqual({ action: "backfill" });
  });

  it("密文版本不是当前版本、格式不对、密钥版本没配置都轮换（由 decrypt 抛固定文案计入 failed）", () => {
    const older = WELL_FORMED_V1.replace("v1:", "v2:");
    expect(planPayoutLineRow(older, 1)).toEqual({
      action: "rotate",
      ciphertext: older,
    });
    // 格式不对（含空串）→ 轮换路径上抛「密文格式不对」。
    expect(planPayoutLineRow("v0:garbage", 1)).toEqual({
      action: "rotate",
      ciphertext: "v0:garbage",
    });
    expect(planPayoutLineRow("", 1)).toEqual({
      action: "rotate",
      ciphertext: "",
    });
    // 版本没配置 → 轮换路径上抛「密文用的密钥版本没有配置」。
    const unconfigured = WELL_FORMED_V1.replace("v1:", "v99:");
    expect(planPayoutLineRow(unconfigured, 1)).toEqual({
      action: "rotate",
      ciphertext: unconfigured,
    });
  });

  it("已是当前版本的行跳过", () => {
    expect(planPayoutLineRow(WELL_FORMED_V1, 1)).toEqual({ action: "skip" });
  });
});
