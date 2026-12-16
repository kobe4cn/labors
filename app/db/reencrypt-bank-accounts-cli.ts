// npm run db:reencrypt-bank-accounts 的 CLI 入口（#1645 建，#1669 去掉
// worker_bank_accounts 的回填，#1721 加上 payout_lines 的回填与轮换）：
// 密钥轮换后手动用当前密钥重新加密 worker_bank_accounts 的密文，并把
// payout_lines 的明文行回填成密文加掩码、旧密文行轮换。只手动执行，Web
// 进程和调度进程都不跑它。要在带开发依赖的仓库检出里执行（生产镜像没有
// tsx 和 app/ 源码），跑法见 docs/runbook.md
// 「Worker 银行账号加密：密钥轮换、部署顺序与回滚（#1329、#1669）」一节。
// 旧版 CLI 不认识 payout_lines，生产回填必须用带 #1721 的版本跑。
import { reencryptBankAccounts } from "./reencrypt-bank-accounts";

import { closeServerRepository, getServerPool } from "./repository.server";

try {
  const result = await reencryptBankAccounts(getServerPool());
  // 失败的行要先人工修正再重跑（docs/runbook.md）：有失败算这次没跑完。
  if (
    result.bankAccounts.failed.length > 0 ||
    result.payoutLines.failed.length > 0
  ) {
    process.exitCode = 1;
  }
} catch {
  // 只打固定文案：pg 的报错信息会带查询参数（完整账号），不能打出来。
  // 实际原因按 runbook 排查：数据库连接、BANK_ACCOUNT_ENCRYPTION_KEYS 配置。
  console.error(
    "银行账号密钥轮换失败：处理中断，未完成。请检查数据库连接与 BANK_ACCOUNT_ENCRYPTION_KEYS 配置后重跑",
  );
  process.exitCode = 1;
} finally {
  await closeServerRepository();
}
