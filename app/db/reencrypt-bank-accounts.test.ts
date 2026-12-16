import { describe, expect, it } from "vitest";

import { planBankAccountRow } from "./reencrypt-bank-accounts";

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

// planPayoutLineRow（payout_lines 的逐行判断，#1721）已在 #1762 删掉：
// 明文列在迁移 0067 删除后没有回填来源，payout_lines 与 worker_bank_accounts
// 共用 planBankAccountRow，上面的用例同时覆盖两张表。
