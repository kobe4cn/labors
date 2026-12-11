// npm run db:purge-locations 的 CLI 入口（#464 定位保存期限 3/3）：手动
// 清理到期的定位，生产环境（NODE_ENV=production）也允许运行。要在带开发
// 依赖的仓库检出里执行（生产镜像没有 tsx 和 app/ 源码），跑法见
// docs/runbook.md「定位保存期限清理」一节。
import { runLocationPurge } from "../core/location-retention";

import { PostgresDisputeStore } from "./postgres-dispute-store";
import {
  closeServerRepository,
  getServerPool,
  getServerRepository,
} from "./repository.server";

try {
  // Dispute store 与 Repository 共享 getServerPool 的同一个连接池，
  // closeServerRepository 一并关掉。
  const repo = getServerRepository();
  const disputes = new PostgresDisputeStore(getServerPool());
  await runLocationPurge({ repo, disputes }, new Date(), console.log);
} catch (error) {
  // 只打 message：getServerPool 的错误信息不含连接串，错误对象和 stack
  // 可能带，不能整个打出来。
  const message = error instanceof Error ? error.message : String(error);
  console.error(`定位清理失败：${message}`);
  process.exitCode = 1;
} finally {
  await closeServerRepository();
}
