import type { Pool } from "pg";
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
 * 清空所有表（迁移先跑过）。对账本用全表清空：它不走按行移除的路径，
 * 不会触发 0001 迁移加的只插入触发器。
 */
export async function truncateAll(pool: Pool): Promise<void> {
  await pool.query(
    // open_phase_config 不清（同 categories / tier_rules：迁移写入的配置）。
    "TRUNCATE jobs, job_photos, job_payments, top_ups, assignments, ratings, warranty_claims, warranty_repairs, warranty_recovery_events, warranty_disputes, warranty_dispute_verdict_rejections, disputes, dispute_loss_events, dispute_verdict_rejections, no_show_verdict_events, bad_faith_flag_events, worker_ban_events, audit_log, ledger_entries, gateway_refunds, gateway_refund_shortfalls, gateway_refund_parts, gateway_refund_registrations, gateway_refund_events, gateway_refund_voids, guarantee_offline_transfers, job_refunded_notices, payout_line_results, payout_lines, payouts, additional_bonuses, recovery_actions, system_state, users, worker_profiles, worker_bank_accounts, auto_grab_rules, worker_availability, worker_credentials, worker_identity_verifications, worker_identity_retention_holds, job_push_deliveries, otp_challenges, chat_messages, organizations, organization_members, notifications, job_open_phases, requester_worker_marks, content_translations RESTART IDENTITY",
  );
}
