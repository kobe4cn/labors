// npm run db:reencrypt-bank-accounts 的 CLI 入口（#1645 建，#1669 去掉
// worker_bank_accounts 的回填，#1721 加过 payout_lines 的回填，#1762 又随
// 迁移 0067 删明文列去掉，#2609 加上 worker_identity_verifications 两列）：
// 只做密钥轮换——密钥轮换后手动用当前密钥重新加密 worker_bank_accounts、
// payout_lines 与 worker_identity_verifications 三张表的密文，不再回填。只
// 手动执行，Web 进程和调度进程都不跑它。与 operator-create-cli /
// restore-check-cli 同一份 vite.scheduler.config.ts 打进 build/scheduler
//（#1805）：生产用一次性任务跑，开发先 npm run build 再跑 npm script。
// 跑法见 docs/runbook.md
// 「Worker 银行账号加密：密钥轮换、部署顺序与回滚（#1329、#1669）」一节；
// payout_lines 上线（迁移 0067）之前的回填步骤见同节
//「payout_lines：部署 0067 之前（一次性）」小节。
import { reencryptBankAccounts } from "./reencrypt-bank-accounts";

import { closeServerRepository, getServerPool } from "./repository.server";

try {
  const result = await reencryptBankAccounts(getServerPool());
  // 失败的行要先人工修正再重跑（docs/runbook.md）：有失败算这次没跑完。
  if (
    result.bankAccounts.failed.length > 0 ||
    result.payoutLines.failed.length > 0 ||
    result.identityVerifications.failed.length > 0
  ) {
    process.exitCode = 1;
  }
} catch {
  // 只打固定文案：pg 的报错信息会带查询参数（账号、姓名、证件号的密文），
  // 不能打出来。实际原因按 runbook 排查：数据库连接、
  // BANK_ACCOUNT_ENCRYPTION_KEYS 配置。
  console.error(
    "银行账号与身份核验密钥轮换失败：处理中断，未完成。请检查数据库连接与 BANK_ACCOUNT_ENCRYPTION_KEYS 配置后重跑",
  );
  process.exitCode = 1;
} finally {
  await closeServerRepository();
}
