import type { Client, Pool } from "pg";
import { describe } from "vitest";

/**
 * PostgreSQL 测试的共用 helper（后续子票的适配器测试也用）。
 * 连接串只从 DATABASE_URL 读：沙箱由 sandpipe 注入，本地从 .env 读，
 * 不写死地址（ADR 0005、#6 的决定）。
 */

export function pgTestUrl(): string | undefined {
  return process.env.DATABASE_URL;
}

if (!pgTestUrl()) {
  // 每个测试文件只加载一次本模块，提示只会打一行。
  console.warn("DATABASE_URL 未设置，跳过 PostgreSQL 测试");
}

/** 有 PostgreSQL 时才跑的 describe；没设 DATABASE_URL 时整组跳过。 */
export const describePg = describe.skipIf(!pgTestUrl());

/**
 * audit_log 挡全表清空的触发器（0122 迁移加，AUD-014）在不在：旧库还没跑
 * 0122 时跳过禁用，不报错。按名字查 pg_class / pg_trigger，不 cast regclass
 * ——表还不存在时 cast 会直接抛错。
 */
async function auditLogNoTruncateTriggerExists(
  client: Pick<Client, "query">,
): Promise<boolean> {
  const result = await client.query(
    "SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relname = 'audit_log' AND t.tgname = 'audit_log_no_truncate_trigger'",
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * 清空所有表（迁移先跑过）。对账本用全表清空：它不走按行移除的路径，
 * 不会触发 0001 迁移加的只插入触发器。audit_log 的清空走 0122 加的语句级
 * 触发器：在本事务里先 DISABLE、清完再 ENABLE，DDL 随事务提交，出错
 * ROLLBACK 不会把禁用状态留在测试库里；TRUNCATE 与两条 ALTER 都在同一条
 * 连接上执行（DISABLE 持有 audit_log 的排他锁，换连接会等锁到死锁）。
 */
export async function truncateAll(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const hasTrigger = await auditLogNoTruncateTriggerExists(client);
    if (hasTrigger) {
      await client.query(
        "ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_truncate_trigger",
      );
    }
    await client.query(
      // open_phase_config 不清（同 categories / tier_rules：迁移写入的配置）。
      "TRUNCATE jobs, job_photos, job_payments, top_ups, assignments, ratings, warranty_claims, warranty_repairs, warranty_recovery_events, warranty_disputes, warranty_dispute_verdict_rejections, disputes, dispute_loss_events, dispute_verdict_rejections, no_show_verdict_events, bad_faith_flag_events, worker_ban_events, audit_log, ledger_entries, gateway_refunds, gateway_refund_shortfalls, gateway_refund_parts, gateway_refund_registrations, gateway_refund_events, gateway_refund_voids, gateway_refund_replay_holds, refund_dispatch_attempts, guarantee_offline_transfers, job_refunded_notices, payout_line_results, payout_lines, payouts, additional_bonuses, recovery_actions, system_state, users, worker_profiles, worker_bank_accounts, auto_grab_rules, worker_availability, worker_credentials, worker_identity_verifications, worker_identity_retention_holds, job_push_deliveries, otp_challenges, chat_messages, organizations, organization_members, notifications, job_open_phases, requester_worker_marks, content_translations RESTART IDENTITY",
    );
    if (hasTrigger) {
      await client.query(
        "ALTER TABLE audit_log ENABLE TRIGGER audit_log_no_truncate_trigger",
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
