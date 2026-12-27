import { PostgresAuditLog } from "../db/postgres-audit-log";
import { getServerPool } from "../db/repository.server";
import type { AuditLog } from "./audit-log";

let auditLogSingleton: AuditLog | undefined;

/**
 * AuditLog 的服务端单例（#3173）：Postgres 适配器，与 Repository 共享
 * getServerPool 的同一个连接池；写法同 getServerIdentityVerificationStore。
 * 命令接入 runAudited 由各领域票接上。单独成文件：路由测试可以 vi.mock
 * 本模块换成 InMemoryAuditLog（写法同 operator.workers.test.ts），不用
 * 连库。
 */
export function getServerAuditLog(): AuditLog {
  if (auditLogSingleton === undefined) {
    auditLogSingleton = new PostgresAuditLog(getServerPool());
  }
  return auditLogSingleton;
}
