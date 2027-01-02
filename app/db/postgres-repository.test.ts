import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Pool, type PoolClient } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { AdditionalBonusDuplicateError } from "../core/additional-bonus";
import { effectiveFeeRates } from "../core/fee-rates";
import { PNG_BYTES } from "../test/photo-bytes";
import { autoGrabRule } from "../core/auto-grab-rule";
import { openPhasePushRule } from "../core/open-phase-push-rule";
import {
  checkInOpensAt,
  isCheckInTooEarlyError,
} from "../core/check-in-rejected";
import type { Marketplace } from "../core/marketplace";
import {
  createMarketplace,
  NothingToPayError,
  PayoutPreviewChangedError,
} from "../core/marketplace";
import {
  isJobPriceChangedError,
  type PublishJobInput,
} from "../core/marketplace/jobs";
import { isGrabRejectedError } from "../core/marketplace/assignments";
import { createMarketplaceContext } from "../core/marketplace/context";
import { preconditionOf } from "../core/marketplace/shared";
import {
  respondToLatestVariation,
  VARIATION_RESPONSE_WINDOW_MS,
} from "../core/variation";
import { createRecoveryActionCommands } from "../core/marketplace/recovery-actions";
import { RecoveryActionError, type RecoveryAction } from "../core/recovery-actions";
import {
  PayoutLineAlreadySettledError,
  recordPayoutBatchResult,
  recordPayoutResult,
} from "../core/payout-result";
import { getServerMarketplace } from "../core/marketplace.server";
import { closeServerPhotoStore } from "../photos/photo-store.server";
import { s3Env, startS3Stub, type S3Stub } from "../../scripts/s3-stub";
import { createAdvanceScheduler } from "../advance-scheduler.server";
import { newJobPushRule } from "../core/new-job-push-rule";
import { MAX_PAYMENT_LIMIT_CENTS } from "../core/payment-limit";
import { PRESET_CATEGORIES } from "../core/category";
import { PRESET_CREDENTIAL_TYPES } from "../core/credential-type";
import { DEFAULT_TIER_RULES, TIERS } from "../core/tier";
import {
  DEFAULT_AUTO_GRAB_CONFIG,
  DEFAULT_OPEN_PHASE_CONFIG,
} from "../core/ports/open-phase";
import { createOtpService } from "../auth/otp-service";
import { balances, type NewLedgerEntry } from "../core/ledger";
import {
  externalRefundsByIntent,
  jobLedgerRows,
} from "../operator/job-ledger";
import { offsetExternalRefunds } from "../requester/external-refund-offset";
import { refundLineDisplay } from "../requester/refund-status";
import { refundDispatchRule } from "../core/refund-dispatch";
import { recordGatewayRefundEvent } from "../core/gateway-refund-events";
import type { GatewayRefundStatus } from "../core/ports";
import { succeededExternalByIntent } from "../core/refund-ledger";
import { abandonmentVariationRefundEntries } from "../core/abandonment-variation-refund";
import { variationApprovalEntries } from "../core/marketplace/acceptance";
import {
  failureReasonForSettledIntent,
  paymentReconcileRule,
} from "../core/payment-reconcile";
import { outstandingRecovery } from "../core/recovery";
import { planPayout } from "../core/payout-summary";
import {
  FAKE_REFUND_CREATED_AT,
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
} from "../core/fakes";
import { withInstantPayment } from "../core/fakes/instant-payment";
import type {
  Assignment,
  AutoGrabRule,
  Category,
  CategoryFeeField,
  Clock,
  ExternalRefundRegistration,
  ExternalRefundRegistrationResult,
  GatewayRefundReplayHold,
  JobFundingSource,
  NewJob,
  NewPayoutBatchLine,
  NotificationEvent,
  RatingSide,
  Repository,
  Translator,
  User,
} from "../core/ports";
import {
  JobPhotosAlreadySavedError,
  OrganizationNzbnTakenError,
  RefundAlreadyCompletedError,
  RefundBalanceInsufficientError,
} from "../core/ports";
import { repositoryContract } from "../core/repository-contract";
import { createChat } from "../core/chat";
import {
  cacheKeyOf,
  createBatchContentTranslator,
  createContentTranslator,
  sourceHashOf,
} from "../core/translation";
import { commandsFor, type PublishJobCommand } from "../auth/commands";
import { createOrganizations } from "../core/organization";
import { JOB_OPENED_CHANNEL, notifyJobListChanged } from "./job-events";
import {
  EXCLUSIVE_LOCK_NAMESPACE,
  GRAB_LOCK_TIMEOUT_MS,
  isDbBusyError,
  isUniqueViolationOn,
  PostgresRepository,
} from "./postgres-repository";
import { SmsNotifier } from "../core/sms-notifier";
import { afterCommit, currentAmbientTx } from "./ambient-transaction";
import * as schema from "./schema";
import { PostgresAuditLog } from "./postgres-audit-log";
import { PostgresChatStore } from "./postgres-chat-store";
import { PostgresTranslationCache } from "./postgres-translation-cache";
import { PostgresWarrantyClaimStore } from "./postgres-warranty-claim-store";
import { PostgresDisputeStore } from "./postgres-dispute-store";
import { PostgresIdentityVerificationStore } from "./postgres-identity-verification-store";
import { PostgresNotifier } from "./postgres-notifier";
import {
  createDisputes,
  DisputeAlreadyExistsError,
  type DisputeRecord,
  type DisputeVerdictRejection,
  type NoShowVerdictEvent,
} from "../core/dispute";
import { disputeStoreContract } from "../core/dispute-contract";
import { disputePendingPageContract } from "../core/dispute-pending-page-contract";
import {
  ID_NUMBER_ENC,
  identityVerificationStoreContract,
  LEGAL_NAME_ENC,
  VISA_NUMBER_ENC,
} from "../core/identity-verification-contract";
import {
  AuditEntryInvalidError,
  type AuditAction,
  type AuditEntry,
} from "../core/audit-log";
import { auditLogContract } from "../core/audit-log-contract";
import { workerBanContract } from "../core/worker-ban-contract";
import {
  activeBanFromEvents,
  type WorkerBanEvent,
} from "../core/worker-ban-state";
import { notifierContract } from "../core/notifier-contract";
import {
  createWarrantyClaims,
  GuaranteeAmountError,
  guaranteePaidForJob,
  warrantyClaimTimeoutRule,
  WarrantyClaimAlreadyOpenError,
  WarrantyClaimStateError,
  WarrantyDisputeAlreadyExistsError,
  warrantyRepairTimeoutRule,
  type GuaranteeCap,
  type NewWarrantyClaim,
  type NewWarrantyDispute,
  type NewWarrantyRepair,
  type WarrantyClaim,
  type WarrantyDispute,
  type WarrantyDisputeVerdictRejection,
} from "../core/warranty-claim";
import { warrantyClaimStoreContract } from "../core/warranty-claim-contract";
import { RECOVERY_STALE_MS, recoveryStaleRule } from "../core/recovery";
import { runMigrations } from "./migrate";
import { checkDatabase } from "../scheduler.server";
import {
  closeServerRepository,
  createServerPool,
  getServerRepository,
} from "./repository.server";
import { ACCOUNTS, seed } from "./seed";
import { ensureSeedVerified, pgSeedIdentity } from "./seed-identity";
import { localDayKey } from "../i18n/datetime";
import { commitLogin, getCurrentUser } from "../auth/session.server";
import type { Route as HomeRoute } from "../routes/+types/home";
import type { Route as LoginRoute } from "../routes/+types/login";
import type { Route as LogoutRoute } from "../routes/+types/logout";
import { loader as homeLoader } from "../routes/home";
import { loader as loginLoader } from "../routes/login";
import { action as logoutAction } from "../routes/logout";
import type { Route as CategoriesRoute } from "../routes/+types/operator.categories";
import type { Route as CategoryRoute } from "../routes/+types/operator.categories.$categoryId";
import type { Route as CategoryNewRoute } from "../routes/+types/operator.categories.new";
import type { Route as PayoutsRoute } from "../routes/+types/operator.payouts";
import { loader as payoutsLoader } from "../routes/operator.payouts";
import { loader as categoriesLoader } from "../routes/operator.categories";
import { loader as categoryLoader } from "../routes/operator.categories.$categoryId";
import { loader as categoryNewLoader } from "../routes/operator.categories.new";
import { describePg, pgTestUrl, truncateAll } from "./test-db";
import {
  loadBonusCandidates,
  type BonusCandidateSources,
} from "../operator/bonus-candidates.server";
import { createPgListener } from "./pg-listener";
import type { ListenerTimers } from "./pg-listener";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  fullWidthDigits,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { expireLatestBan } from "../../scripts/dev-expire-ban";
import {
  PRODUCTION_BANK_ACCOUNT_KEYS,
  testBankAccountKey,
} from "../test/bank-account-keys";
import { saveWorkerBankAccountFixture } from "../test/worker-routes";
import { maskNzBankAccount } from "../worker/bank-account";
import {
  DEV_BANK_ACCOUNT_ENCRYPTION_KEYS,
  decryptBankAccountNumber,
  decryptSensitiveText,
  encryptBankAccountNumber,
  encryptSensitiveText,
} from "../worker/bank-account-crypto.server";
import {
  approveIdentityVerification,
  rejectIdentityVerification,
} from "../core/identity-review";
import type { IdentityVerificationWriteResult } from "../core/identity-verification";
import { reencryptBankAccounts } from "./reencrypt-bank-accounts";
import { runRestoreCheck, withReadOnly } from "./restore-check";
import {
  backfillRefund,
  REFUND_BACKFILL_REJECTION_MESSAGES,
} from "./refund-backfill";

const GRAB_AT = new Date("2026-01-05T08:30:00.000Z");
const OTP_NOW = new Date("2026-01-05T08:00:00.000Z");

/** 从最后一条发出的短信里取出 6 位验证码明文（只有 SmsSender 能见到明文）。 */
function lastCode(sms: FakeSmsSender): string {
  const match = sms.sent.at(-1)?.message.match(/(\d{6})/);
  if (!match) {
    throw new Error("短信里找不到 6 位验证码");
  }
  return match[1];
}

function openJob(title: string): NewJob {
  return {
    requesterId: "requester-1",
    title,
    description: { text: "并发用例的 Job", lang: "zh" },
    price: 10_000,
    timeWindow: {
      start: new Date("2026-01-05T09:00:00.000Z"),
      end: new Date("2026-01-05T12:00:00.000Z"),
    },
    status: "open",
    publishedAt: new Date("2026-01-01T08:00:00.000Z"),
  };
}

// isDbBusyError（#3751）是纯函数，不需要 PG：锁等待超时 / 语句超时 /
// 序列化失败 / 死锁四个 code 和 pg-pool 的池耗尽消息都要识别成忙
//（Drizzle 包一层 cause 也要看到）；普通 Error 与唯一约束冲突不能
// 误判成忙——「已被抢」之外的约束冲突要照旧走原来的处理，不被吞成 503。
describe("isDbBusyError（#3751）", () => {
  it.each(["55P03", "57014", "40001", "40P01"])(
    "code %s 算忙",
    (code) => {
      expect(
        isDbBusyError(Object.assign(new Error("pg error"), { code })),
      ).toBe(true);
    },
  );

  it("Drizzle 包一层 cause（DrizzleQueryError → pg 错误）也算忙", () => {
    const pg = Object.assign(new Error("could not obtain lock"), {
      code: "55P03",
    });
    expect(isDbBusyError(new Error("Failed query", { cause: pg }))).toBe(true);
  });

  it("pg-pool 池耗尽的取连接超时消息算忙（没有 code，只能按消息认）", () => {
    expect(
      isDbBusyError(new Error("timeout exceeded when trying to connect")),
    ).toBe(true);
  });

  it("池耗尽错误被包一层 cause 也算忙", () => {
    const poolTimeout = new Error("timeout exceeded when trying to connect");
    expect(
      isDbBusyError(new Error("Failed query", { cause: poolTimeout })),
    ).toBe(true);
  });

  it("普通 Error 不是忙", () => {
    expect(isDbBusyError(new Error("boom"))).toBe(false);
  });

  it("唯一约束冲突（23505）不是忙", () => {
    const violation = Object.assign(new Error("duplicate key value"), {
      code: "23505",
      constraint: "assignments_one_pending_per_worker",
    });
    expect(isDbBusyError(violation)).toBe(false);
  });

  it("cause 超过两层不再找（与 isPgViolationOn 同口径）", () => {
    const pg = Object.assign(new Error("could not obtain lock"), {
      code: "55P03",
    });
    const threeDeep = new Error("a", {
      cause: new Error("b", { cause: new Error("c", { cause: pg }) }),
    });
    expect(isDbBusyError(threeDeep)).toBe(false);
  });
});

describePg("迁移", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("重复运行迁移不报错（幂等）", async () => {
    await runMigrations(pool);
  });

  it("建出 Marketplace Core 与账号的八张表", async () => {
    const result = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    );
    const names = result.rows.map((row) => row.table_name);
    expect(names).toEqual(
      expect.arrayContaining([
        "jobs",
        "job_photos",
        "categories",
        "assignments",
        "ratings",
        "tier_rules",
        "ledger_entries",
        "payouts",
        "system_state",
        "users",
        "otp_challenges",
        "notifications",
        "open_phase_config",
        "auto_grab_config",
        "auto_grab_rules",
        "worker_availability",
        "job_open_phases",
        "requester_worker_marks",
        "additional_bonuses",
        "recovery_actions",
        "bad_faith_flag_events",
      ]),
    );
  });

  // #3354（#3299）：按 Worker 的查询走 worker_id 开头的索引——
  // assignments 的是 0119 的 (worker_id, status)（#3322，前导列覆盖本票
  // 需求，不再另建索引），requester_worker_marks 的是本票新加的单列
  // 索引（#3355 的 listRequesterMarksForWorker 按它一次取全部标记）。
  it("迁移给 assignments 与 requester_worker_marks 建了 worker_id 开头的索引（#3354）", async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE indexname IN
          ('assignments_worker_id_status_idx',
           'requester_worker_marks_worker_id_idx')
        ORDER BY indexname`,
    );
    expect(rows.map((row) => row.indexdef)).toEqual([
      "CREATE INDEX assignments_worker_id_status_idx ON public.assignments USING btree (worker_id, status)",
      "CREATE INDEX requester_worker_marks_worker_id_idx ON public.requester_worker_marks USING btree (worker_id)",
    ]);
  });

  // #3485（#3299）：抢单列表 listActiveOpenJobPhases 按
  // (favorite_until > now OR priority_until > now) 读生效阶段，两个
  // 截止时间列各一个单列 btree 索引（OR 条件走 BitmapOr）。
  it("迁移给 job_open_phases 的两个截止时间列建了索引（#3485）", async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE indexname IN
          ('job_open_phases_favorite_until_idx',
           'job_open_phases_priority_until_idx')
        ORDER BY indexname`,
    );
    expect(rows.map((row) => row.indexdef)).toEqual([
      "CREATE INDEX job_open_phases_favorite_until_idx ON public.job_open_phases USING btree (favorite_until)",
      "CREATE INDEX job_open_phases_priority_until_idx ON public.job_open_phases USING btree (priority_until)",
    ]);
  });

  // #3540（#3519 拆 2）：后台到期规则（#3541）与定位保留清理（#3542）
  // 的两个窄查询端口各走一个索引：status 条件走 (status, seq)，验收
  // 时间条件走部分索引（只收 accepted_at 非空的行，绝大多数未验收行
  // 不进索引）。断言的是建出来的索引定义本身，不只是 schema 声明。
  it("迁移给 assignments 的 status 与 accepted_at 建了索引（#3540）", async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE indexname IN
          ('assignments_accepted_at_idx',
           'assignments_status_seq_idx')
        ORDER BY indexname`,
    );
    expect(rows.map((row) => row.indexdef)).toEqual([
      "CREATE INDEX assignments_accepted_at_idx ON public.assignments USING btree (accepted_at) WHERE (accepted_at IS NOT NULL)",
      "CREATE INDEX assignments_status_seq_idx ON public.assignments USING btree (status, seq)",
    ]);
  });

  // #3602：#3545 的奖金候选月份窄查询对 no_show_at / abandoned_at 各
  // 有一个 IS NOT NULL 时间条件，与 accepted_at 的条件 OR 在一起。没有
  // 对应的部分索引时规划器只能按 seq 全表扫描逐行过滤；断言建出来的
  // 部分索引定义本身（谓词也要一致，查询里的显式 IS NOT NULL 才能蕴含
  // 它们）。
  it("迁移给 assignments 的 no_show_at 与 abandoned_at 建了部分索引（#3602）", async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE indexname IN
          ('assignments_abandoned_at_idx',
           'assignments_no_show_at_idx')
        ORDER BY indexname`,
    );
    expect(rows.map((row) => row.indexdef)).toEqual([
      "CREATE INDEX assignments_abandoned_at_idx ON public.assignments USING btree (abandoned_at) WHERE (abandoned_at IS NOT NULL)",
      "CREATE INDEX assignments_no_show_at_idx ON public.assignments USING btree (no_show_at) WHERE (no_show_at IS NOT NULL)",
    ]);
  });

  // #3574：按账户读账本分录的两个 (account, seq) 索引。断言建出来的
  // 索引定义本身，不只是 schema 声明。
  it("迁移给 ledger_entries 的 from_account 与 to_account 建了索引（#3574）", async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE indexname IN
          ('ledger_entries_from_account_seq_idx',
           'ledger_entries_to_account_seq_idx')
        ORDER BY indexname`,
    );
    expect(rows.map((row) => row.indexdef)).toEqual([
      "CREATE INDEX ledger_entries_from_account_seq_idx ON public.ledger_entries USING btree (from_account, seq)",
      "CREATE INDEX ledger_entries_to_account_seq_idx ON public.ledger_entries USING btree (to_account, seq)",
    ]);
  });

  // #3623（#3616 拆 1）：Requester 侧列表按 requester_id 等值过滤 +
  // ORDER BY published_at DESC, id ASC 切页的索引。断言建出来的索引
  // 定义本身：列序、DESC 都要与查询一致，规划器才免排序。pg_indexes
  // 把 DESC 时默认的 NULLS FIRST 省略不打印（迁移里的显式 NULLS FIRST
  // 是写给 drizzle-kit 的，见 schema.ts 注释），断言按它的输出写。
  it("迁移给 jobs 的 requester_id 与 published_at 建了索引（#3623）", async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE indexname = 'jobs_requester_published_at_id_idx'`,
    );
    expect(rows.map((row) => row.indexdef)).toEqual([
      "CREATE INDEX jobs_requester_published_at_id_idx ON public.jobs USING btree (requester_id, published_at DESC, id)",
    ]);
  });

  // #3110：迁移给存量行补的默认值是 custom——实际查库验证（迁移跑过
  // 之后 information_schema 里的列默认值）。
  it("auto_grab_rules.slot_mode 迁移默认值是 custom（#3110）", async () => {
    const result = await pool.query<{ column_default: string | null }>(
      `SELECT column_default FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'auto_grab_rules' AND column_name = 'slot_mode'`,
    );
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!.column_default).toBe("'custom'::text");
  });

  it("assignments 新增可空数组列 before_photo_refs，旧单值列 before_photo_ref 原样保留（#20 决定 3-B）", async () => {
    const result = await pool.query<{
      column_name: string;
      data_type: string;
      udt_name: string;
      is_nullable: string;
    }>(
      `SELECT column_name, data_type, udt_name, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'assignments'
         AND column_name IN ('before_photo_refs', 'before_photo_ref')`,
    );
    expect(result.rows).toEqual([
      {
        column_name: "before_photo_ref",
        data_type: "text",
        udt_name: "text",
        is_nullable: "YES",
      },
      {
        column_name: "before_photo_refs",
        data_type: "ARRAY",
        udt_name: "_text",
        is_nullable: "YES",
      },
    ]);
  });

  it("assignments 新增可空数组列 before_photo_captured_at（timestamptz[]），已有行保持 NULL（#412）", async () => {
    const result = await pool.query<{
      column_name: string;
      data_type: string;
      udt_name: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, udt_name, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'assignments'
         AND column_name IN ('before_photo_captured_at')`,
    );
    expect(result.rows).toEqual([
      {
        column_name: "before_photo_captured_at",
        data_type: "ARRAY",
        udt_name: "_timestamptz",
        is_nullable: "YES",
        column_default: null,
      },
    ]);
    // 已有行保持 NULL：迁移只加列，不写值（#412 拆 2/5 的验收 1）。
    // 造一行「加列之前就存在」的旧数据（只给 NOT NULL 列赋值），
    // 迁移后新列应是 NULL。行自带清理，不污染其他用例。
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at, variations)
       VALUES ('migration-before-captured-at', 'job-migration-bca', 'worker-1', 'requester-1', 'grabbed', $1, '[]'::jsonb)`,
      [GRAB_AT],
    );
    try {
      const values = await pool.query<{
        before_photo_captured_at: unknown;
      }>(
        `SELECT before_photo_captured_at FROM assignments
         WHERE id = 'migration-before-captured-at'`,
      );
      expect(values.rows).toEqual([{ before_photo_captured_at: null }]);
    } finally {
      await pool.query(
        "DELETE FROM assignments WHERE id = 'migration-before-captured-at'",
      );
    }
  });

  it("ledger_entries 只允许插入：改写与移除都被拒绝", async () => {
    await pool.query(
      `INSERT INTO ledger_entries (id, at, from_account, to_account, amount, memo)
       VALUES ('migration-check', now(), 'REQUESTER:r1', 'FEE', 500, 'migration check')`,
    );
    await expect(
      pool.query("UPDATE ledger_entries SET memo = 'x' WHERE id = 'migration-check'"),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query("DELETE FROM ledger_entries WHERE id = 'migration-check'"),
    ).rejects.toThrow(/append-only/);
    // 触发器拒的是整条语句，行原样保留（amount 走原生 SQL 是 bigint 字符串）。
    const after = await pool.query(
      "SELECT id, from_account, to_account, amount, memo FROM ledger_entries WHERE id = 'migration-check'",
    );
    expect(after.rows).toEqual([
      {
        id: "migration-check",
        from_account: "REQUESTER:r1",
        to_account: "FEE",
        amount: "500",
        memo: "migration check",
      },
    ]);
    // 全表清空不触发行级触发器，清回测试数据。
    await truncateAll(pool);
  });

  // additional_bonuses 的只追加触发器与金额 CHECK（#1017，触发器在
  // 迁移 0046 里手写，不进 snapshot，只能靠用例锁住）。
  it("additional_bonuses 只允许插入：改写与移除都被拒绝；amount ≤ 0 被 CHECK 拒", async () => {
    // worker_id / operator_id 有 users 外键，先插两行用户
    await pool.query(
      `INSERT INTO users (id, phone, role, created_at) VALUES
         ('bonus-migration-worker', '+64219991001', 'worker', now()),
         ('bonus-migration-operator', '+64219991002', 'operator', now())`,
    );
    await pool.query(
      `INSERT INTO additional_bonuses (id, worker_id, amount, reason, operator_id, created_at)
       VALUES ('bonus-migration-check', 'bonus-migration-worker', 500, 'migration check', 'bonus-migration-operator', now())`,
    );
    await expect(
      pool.query(
        "UPDATE additional_bonuses SET amount = 600 WHERE id = 'bonus-migration-check'",
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query("DELETE FROM additional_bonuses WHERE id = 'bonus-migration-check'"),
    ).rejects.toThrow(/append-only/);
    // 触发器拒的是整条语句，行原样保留；amount ≤ 0 进不了表
    const after = await pool.query(
      "SELECT id, amount FROM additional_bonuses WHERE id = 'bonus-migration-check'",
    );
    expect(after.rows).toEqual([{ id: "bonus-migration-check", amount: "500" }]);
    await expect(
      pool.query(
        `INSERT INTO additional_bonuses (id, worker_id, amount, reason, operator_id, created_at)
         VALUES ('bonus-zero', 'bonus-migration-worker', 0, 'x', 'bonus-migration-operator', now())`,
      ),
    ).rejects.toThrow(/additional_bonuses_amount_check/);
    await expect(
      pool.query(
        `INSERT INTO additional_bonuses (id, worker_id, amount, reason, operator_id, created_at)
         VALUES ('bonus-negative', 'bonus-migration-worker', -1, 'x', 'bonus-migration-operator', now())`,
      ),
    ).rejects.toThrow(/additional_bonuses_amount_check/);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM additional_bonuses WHERE id IN ('bonus-zero', 'bonus-negative')",
        )
      ).rows[0].n,
    ).toBe(0);
    await truncateAll(pool);
  });

  // recovery_actions 的只追加触发器与 kind / 金额 CHECK（#1024，触发器在
  // 迁移 0047 里手写，不进 snapshot，只能靠用例锁住）。
  it("recovery_actions 只允许插入：改写与移除都被拒绝；kind 与金额由 CHECK 兜底", async () => {
    // worker_id / operator_id 有 users 外键，先插两行用户
    await pool.query(
      `INSERT INTO users (id, phone, role, created_at) VALUES
         ('recovery-migration-worker', '+64219992001', 'worker', now()),
         ('recovery-migration-operator', '+64219992002', 'operator', now())`,
    );
    const insert = (id: string, kind: string, amount: number | null) =>
      pool.query(
        `INSERT INTO recovery_actions (id, worker_id, kind, amount, reason, operator_id, at)
         VALUES ($1, 'recovery-migration-worker', $2, $3, 'migration check', 'recovery-migration-operator', now())`,
        [id, kind, amount],
      );
    // 合法组合：催收中不带金额、核销带正金额
    await insert("recovery-collecting", "collecting", null);
    await insert("recovery-write-off", "write_off", 500);
    await expect(
      pool.query(
        "UPDATE recovery_actions SET amount = 600 WHERE id = 'recovery-write-off'",
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query(
        "DELETE FROM recovery_actions WHERE id = 'recovery-write-off'",
      ),
    ).rejects.toThrow(/append-only/);
    // 触发器拒的是整条语句，行原样保留
    const after = await pool.query(
      "SELECT id, kind, amount FROM recovery_actions ORDER BY id",
    );
    expect(after.rows).toEqual([
      { id: "recovery-collecting", kind: "collecting", amount: null },
      { id: "recovery-write-off", kind: "write_off", amount: "500" },
    ]);
    // 核销 / 收回缺金额或金额 ≤ 0、催收中带金额都进不了表
    await expect(
      insert("recovery-write-off-null", "write_off", null),
    ).rejects.toThrow(/recovery_actions_amount_check/);
    await expect(
      insert("recovery-collection-zero", "collection", 0),
    ).rejects.toThrow(/recovery_actions_amount_check/);
    await expect(
      insert("recovery-collecting-amount", "collecting", 500),
    ).rejects.toThrow(/recovery_actions_amount_check/);
    // 非法 kind 同时违反两条 CHECK（金额 CHECK 只认三种 kind），PG 报
    // 哪一条取决于检查顺序，这里只锁「被拒」
    await expect(insert("recovery-bad-kind", "refund", 500)).rejects.toThrow(
      /recovery_actions_(kind|amount)_check/,
    );
    expect(
      (await pool.query("SELECT count(*)::int AS n FROM recovery_actions"))
        .rows[0].n,
    ).toBe(2);
    await truncateAll(pool);
  });

  // category_fee_changes 的只追加触发器与 field CHECK（#3053，触发器在
  // 迁移 0108 里手写，不进 snapshot，只能靠用例锁住；写法照上面的
  // recovery_actions 用例）。
  it("category_fee_changes 只允许插入：改写与移除都被拒绝；field 由 CHECK 兜底", async () => {
    const repo = new PostgresRepository(pool);
    // category_id 有 categories 外键，先用仓库建一个 Category（categories
    // 不进 truncateAll，用随机 id，不与其他用例的行混）。
    const category = await repo.saveCategory({
      id: `test-${crypto.randomUUID()}`,
      sortOrder: 906,
      callOutFee: 4_000,
      minPhotos: 2,
      warrantyDays: 7,
      serviceFeeRate: { bps: 300, fixed: 0 },
      evidenceType: "before-after",
      active: true,
    });
    const insert = (field: string) =>
      pool.query(
        `INSERT INTO category_fee_changes (category_id, field, old_value, new_value, operator_id)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, 'operator-1')`,
        [
          category.id,
          field,
          JSON.stringify({ mode: "global" }),
          JSON.stringify({ mode: "custom", bps: 120, fixed: 40 }),
        ],
      );
    await insert("service_fee");
    await expect(
      pool.query(
        "UPDATE category_fee_changes SET new_value = $1::jsonb WHERE category_id = $2",
        [
          JSON.stringify({ mode: "custom", bps: 999, fixed: 0 }),
          category.id,
        ],
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query(
        "DELETE FROM category_fee_changes WHERE category_id = $1",
        [category.id],
      ),
    ).rejects.toThrow(/append-only/);
    // 触发器拒的是整条语句，行原样保留、值未变。
    const after = await pool.query(
      `SELECT category_id, field, old_value, new_value
       FROM category_fee_changes WHERE category_id = $1`,
      [category.id],
    );
    expect(after.rows).toEqual([
      {
        category_id: category.id,
        field: "service_fee",
        old_value: { mode: "global" },
        new_value: { mode: "custom", bps: 120, fixed: 40 },
      },
    ]);
    // field 只允许两个费率字段（CHECK 兜底，名称等非费率字段进不了表）。
    await expect(insert("names")).rejects.toThrow(
      /category_fee_changes_field_check/,
    );
  });

  // guarantee_offline_transfers 的只追加触发器与金额 CHECK（#3055，触发器
  // 在迁移 0109 里手写，不进 snapshot，只能靠用例锁住；写法照上面的
  // category_fee_changes 用例）。
  it("guarantee_offline_transfers 只允许插入：改写与移除都被拒绝；金额由 CHECK 兜底", async () => {
    const repo = new PostgresRepository(pool);
    // ledger_entry_id 有 ledger_entries 外键，先用仓库造一条真实分录
    const entry = await repo.appendLedgerEntry({
      at: new Date("2026-06-01T00:00:00.000Z"),
      from: "SECURED:job-got-migration",
      to: "REQUESTER:requester-1",
      amount: 12_345,
      jobId: "job-got-migration",
      memo: "Guarantee refund",
    });
    const insert = (amount: number) =>
      pool.query(
        `INSERT INTO guarantee_offline_transfers
           (id, ledger_entry_id, job_id, amount, transfer_date, bank_reference, note, operator_id, at)
         VALUES ($1, $2, 'job-got-migration', $3, '2026-06-03', 'BK-0001', '', 'operator-1', now())`,
        [crypto.randomUUID(), entry.id, amount],
      );
    await insert(12_345);
    await expect(
      pool.query(
        "UPDATE guarantee_offline_transfers SET bank_reference = 'BK-0002' WHERE ledger_entry_id = $1",
        [entry.id],
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query(
        "DELETE FROM guarantee_offline_transfers WHERE ledger_entry_id = $1",
        [entry.id],
      ),
    ).rejects.toThrow(/append-only/);
    // 触发器拒的是整条语句，行原样保留、值未变（transfer_date 转文本，
    // 免受 pg 驱动对 date 列的解析影响）。
    const after = await pool.query(
      `SELECT ledger_entry_id, job_id, amount, transfer_date::text AS transfer_date, bank_reference, note
       FROM guarantee_offline_transfers WHERE ledger_entry_id = $1`,
      [entry.id],
    );
    expect(after.rows).toEqual([
      {
        ledger_entry_id: entry.id,
        job_id: "job-got-migration",
        amount: "12345",
        transfer_date: "2026-06-03",
        bank_reference: "BK-0001",
        note: "",
      },
    ]);
    // 登记金额必须为正（CHECK 兜底）。
    await expect(insert(0)).rejects.toThrow(
      /guarantee_offline_transfers_amount_check/,
    );
  });

  // 保存 Category 与插入变更行同一事务（#3053）：变更行被拒（这里用
  // field CHECK 冲突制造）时 Category 也不能落，不留半份改动。
  it("saveCategoryWithFeeChanges：变更行被拒时整个事务回滚，Category 不保存", async () => {
    const repo = new PostgresRepository(pool);
    const categoryId = `test-${crypto.randomUUID()}`;
    // field 的类型不允许非法值，这里模拟调用方绕过类型传入非费率字段。
    const badField = "names" as CategoryFeeField;
    // 错误被 Drizzle 包成 Failed query，约束在 cause 里（同 saveCategory
    // 的 evidence_type 用例）。
    await expect(
      repo.saveCategoryWithFeeChanges(
        {
          id: categoryId,
          sortOrder: 906,
          callOutFee: 4_000,
          minPhotos: 2,
          warrantyDays: 7,
          serviceFeeRate: { bps: 300, fixed: 0 },
          evidenceType: "before-after",
          active: true,
        },
        [
          {
            categoryId,
            field: badField,
            oldValue: { mode: "global" },
            newValue: { mode: "off" },
            operatorId: "operator-1",
          },
        ],
      ),
    ).rejects.toMatchObject({
      cause: { code: "23514", constraint: "category_fee_changes_field_check" },
    });
    expect(await repo.getCategory(categoryId)).toBeUndefined();
    expect(await repo.listCategoryFeeChanges(categoryId)).toEqual([]);
  });

  // payout_line_results 用例的造数（原生 SQL，不经仓库层）：一名 Worker、
  // 一名财务 Operator、批次 plr-payout 与它的一行 plr-line。
  async function insertPayoutLineFixture(): Promise<void> {
    await pool.query(
      `INSERT INTO users (id, phone, role, created_at) VALUES
         ('plr-migration-worker', '+64219992011', 'worker', now()),
         ('plr-migration-operator', '+64219992012', 'operator', now())`,
    );
    await pool.query(
      `INSERT INTO payouts (id, seq, at, operator_id, lines)
       VALUES ('plr-payout', 9001, now(), 'plr-migration-operator', '[]'::jsonb)`,
    );
    await pool.query(
      `INSERT INTO payout_lines (id, payout_id, line_no, worker_id, amount, recovered, account_name, account_number_ciphertext, account_number_masked, payable_entry_ids, status)
       VALUES ('plr-line', 'plr-payout', 1, 'plr-migration-worker', 100, 0, 'A', 'v1:plr-line-fixture', '01-••••-••••90-12', '[]'::jsonb, 'paid')`,
    );
  }

  /** 给批次行 plr-line 插一条登记，操作人是上面的财务 Operator。 */
  const insertLineResult = (
    id: string,
    outcome: string,
    reason: string | null,
  ) =>
    pool.query(
      `INSERT INTO payout_line_results (id, payout_line_id, outcome, reason, operator_id, at)
       VALUES ($1, 'plr-line', $2, $3, 'plr-migration-operator', now())`,
      [id, outcome, reason],
    );

  // payout_line_results 的只追加触发器与 outcome / 原因 CHECK（#1311，触发器
  // 在迁移 0056 里手写，不进 snapshot，只能靠用例锁住）。
  it("payout_line_results 只允许插入：改写与移除都被拒绝；outcome 与原因搭配由 CHECK 兜底", async () => {
    await insertPayoutLineFixture();
    await insertLineResult("plr-paid", "paid", null);
    await expect(
      pool.query(
        "UPDATE payout_line_results SET outcome = 'failed', reason = 'x' WHERE id = 'plr-paid'",
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query("DELETE FROM payout_line_results WHERE id = 'plr-paid'"),
    ).rejects.toThrow(/append-only/);
    await expect(insertLineResult("plr-paid-reason", "paid", "x")).rejects.toThrow(
      /payout_line_results_reason_check/,
    );
    await expect(
      insertLineResult("plr-failed-no-reason", "failed", null),
    ).rejects.toThrow(/payout_line_results_reason_check/);
    await expect(insertLineResult("plr-bad-outcome", "pending", null)).rejects.toThrow(
      /payout_line_results_(outcome|reason)_check/,
    );
    expect(
      (await pool.query("SELECT id, outcome FROM payout_line_results")).rows,
    ).toEqual([{ id: "plr-paid", outcome: "paid" }]);
    await truncateAll(pool);
  });

  // payout_line_results.payout_line_id 的 UNIQUE（#1393）：一行只登记一次。
  // 走 core / 仓库层时条件更新先挡下重复登记，碰不到这条约束；绕过它们
  // 直接写库时由它兜底。迁移 0059 由 drizzle-kit 按 schema 生成。
  it("payout_line_results.payout_line_id 唯一：同一个批次行的第二条登记被拒绝（23505），先登记的原样保留", async () => {
    // 清数据放进 finally：断言失败（第二条登记被放进表）时留下同一个批次行
    // 的两条登记，下次加这条 UNIQUE 的迁移在本地库上就跑不过。
    try {
      await truncateAll(pool);
      await insertPayoutLineFixture();
      await insertLineResult("plr-unique-first", "failed", "Account closed");
      // 第二条其余列都合法（已转账不带原因），只因 payout_line_id 重复被拒。
      await expect(
        insertLineResult("plr-unique-second", "paid", null),
      ).rejects.toMatchObject({
        code: "23505",
        constraint: "payout_line_results_payout_line_id_unique",
      });
      expect(
        (
          await pool.query(
            "SELECT id, payout_line_id, outcome FROM payout_line_results",
          )
        ).rows,
      ).toEqual([
        { id: "plr-unique-first", payout_line_id: "plr-line", outcome: "failed" },
      ]);
    } finally {
      await truncateAll(pool);
    }
  });

  // bad_faith_flag_events 的只追加触发器与 action CHECK（#1322，触发器在
  // 迁移 0057 里手写，不进 snapshot，只能靠用例锁住）。不设外键：
  // requester_id 可能是 orgId（ADR 0007），operator_id / assignment_id 同理。
  it("bad_faith_flag_events 只允许插入：改写与移除都被拒绝；action 与 NOT NULL 由 CHECK 兜底", async () => {
    // 下面按 seq 断言：先清表并重置序列，不受之前用例（PostgresDisputeStore
    // 的并发撤销会留 16 行）留下的行影响
    await truncateAll(pool);
    const insert = (sql: string) =>
      pool.query(
        `INSERT INTO bad_faith_flag_events
           (requester_id, action, assignment_id, operator_id, reason, at)
         VALUES ${sql}`,
      );
    // 合法组合：打标记（带来源 Assignment）与撤销（不针对某一单）
    await insert("('org-1', 'flag', 'assignment-1', 'operator-1', 'Dodges payment', now())");
    await insert("('org-1', 'revoke', NULL, 'operator-2', 'Dispute was legitimate', now())");
    await expect(
      pool.query(
        "UPDATE bad_faith_flag_events SET reason = 'rewritten' WHERE action = 'flag'",
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query("DELETE FROM bad_faith_flag_events WHERE action = 'revoke'"),
    ).rejects.toThrow(/append-only/);
    // 触发器拒的是整条语句，两行原样保留
    const after = await pool.query(
      "SELECT seq, requester_id, action, assignment_id, operator_id, reason FROM bad_faith_flag_events ORDER BY seq",
    );
    expect(after.rows).toEqual([
      { seq: "1", requester_id: "org-1", action: "flag", assignment_id: "assignment-1", operator_id: "operator-1", reason: "Dodges payment" },
      { seq: "2", requester_id: "org-1", action: "revoke", assignment_id: null, operator_id: "operator-2", reason: "Dispute was legitimate" },
    ]);
    // action 只认 flag / revoke
    await expect(
      insert("('org-1', 'ban', NULL, 'operator-1', 'x', now())"),
    ).rejects.toThrow(/bad_faith_flag_events_action_check/);
    // 对象、操作人、理由、时刻都不能为空（23502）
    for (const badRow of [
      "(NULL, 'flag', NULL, 'operator-1', 'x', now())",
      "('org-1', 'flag', NULL, NULL, 'x', now())",
      "('org-1', 'flag', NULL, 'operator-1', NULL, now())",
      "('org-1', 'flag', NULL, 'operator-1', 'x', NULL)",
    ]) {
      await expect(insert(badRow)).rejects.toMatchObject({ code: "23502" });
    }
    expect(
      (await pool.query("SELECT count(*)::int AS n FROM bad_faith_flag_events")).rows[0].n,
    ).toBe(2);
    await truncateAll(pool);
  });

  // worker_ban_events 的只追加触发器与 action CHECK（#1937，触发器在
  // 迁移 0073 里手写，不进 snapshot，只能靠用例锁住）。worker_id 设外键
  // users：Ban 只针对真实存在的 Worker。
  it("worker_ban_events 只允许插入：改写与移除都被拒绝；action 与外键由数据库兜底", async () => {
    await truncateAll(pool);
    // 外键要真实存在的 Worker：先建人，再直插事件（绕过 core 的路径由
    // CHECK / 触发器 / 外键兜底，这里验证的正是这层）
    await pool.query(
      "INSERT INTO users (id, phone, role, created_at) VALUES ('worker-ban-t', '+64219999901', 'worker', now())",
    );
    const insert = (sql: string) =>
      pool.query(
        `INSERT INTO worker_ban_events
           (worker_id, action, operator_id, reason, expires_at, at)
         VALUES ${sql}`,
      );
    // 合法组合：下 Ban（可带到期日）与解除（expires_at 为 NULL）
    await insert("('worker-ban-t', 'ban', 'operator-1', 'Repeated no-shows', now(), now())");
    await insert("('worker-ban-t', 'unban', 'operator-2', 'Appeal upheld', NULL, now())");
    await expect(
      pool.query(
        "UPDATE worker_ban_events SET reason = 'rewritten' WHERE action = 'ban'",
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query("DELETE FROM worker_ban_events WHERE action = 'unban'"),
    ).rejects.toThrow(/append-only/);
    // 触发器拒的是整条语句，两行原样保留（审计可按 seq 复原）
    const after = await pool.query(
      "SELECT seq, worker_id, action, operator_id, reason, expires_at FROM worker_ban_events ORDER BY seq",
    );
    expect(after.rows).toHaveLength(2);
    expect(after.rows[0]).toMatchObject({
      worker_id: "worker-ban-t",
      action: "ban",
      operator_id: "operator-1",
      reason: "Repeated no-shows",
    });
    expect(after.rows[1]).toMatchObject({
      action: "unban",
      expires_at: null,
    });
    // action 只认 ban / unban
    await expect(
      insert("('worker-ban-t', 'flag', 'operator-1', 'x', NULL, now())"),
    ).rejects.toThrow(/worker_ban_events_action_check/);
    // worker_id 必须是真实存在的用户（23503）
    await expect(
      insert("('ghost-worker', 'ban', 'operator-1', 'x', NULL, now())"),
    ).rejects.toMatchObject({ code: "23503" });
    // 对象、操作人、理由、时刻都不能为空（23502）
    for (const badRow of [
      "(NULL, 'ban', 'operator-1', 'x', NULL, now())",
      "('worker-ban-t', 'ban', NULL, 'x', NULL, now())",
      "('worker-ban-t', 'ban', 'operator-1', NULL, NULL, now())",
      "('worker-ban-t', 'ban', 'operator-1', 'x', NULL, NULL)",
    ]) {
      await expect(insert(badRow)).rejects.toMatchObject({ code: "23502" });
    }
    expect(
      (await pool.query("SELECT count(*)::int AS n FROM worker_ban_events")).rows[0].n,
    ).toBe(2);
    await truncateAll(pool);
  });

  // gateway_refund_shortfalls 的表结构（#1036，迁移 0058 由 drizzle-kit 按
  // schema 生成）：这里锁住落到库里的约束——主键是指向 ledger_entries 的
  // 外键、金额列是 bigint 且 NOT NULL；重复写靠主键 + ON CONFLICT DO
  // NOTHING 幂等并保留第一次。契约用例只能从端口看出「不报错、不重复」，
  // 看不出留下的是哪一次的金额，所以在这里直接查表。
  it("gateway_refund_shortfalls：列如票面（主键外键、bigint NOT NULL），外键与主键由数据库兜底，重复写保留第一次", async () => {
    // ledger_entries 只允许插入：用例中途失败时行尾的清空跑不到，固定 id
    // 下次重跑会撞主键，所以 id 带上每次运行不同的前缀，断言也只看这些行
    const key = `grs-${crypto.randomUUID()}`;
    const entryId = `${key}-entry`;
    const entry2Id = `${key}-entry-2`;
    const insertEntry = (id: string) =>
      pool.query(
        `INSERT INTO ledger_entries (id, at, from_account, to_account, amount, job_id, memo)
         VALUES ($1, now(), 'SECURED:grs-job', 'REQUESTER:grs-requester', 15000, 'grs-job', 'Refund Secured Amount')`,
        [id],
      );
    await insertEntry(entryId);

    const columns = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
    }>(
      `SELECT column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'gateway_refund_shortfalls'
       ORDER BY ordinal_position`,
    );
    expect(columns.rows).toEqual([
      { column_name: "ledger_entry_id", data_type: "text", is_nullable: "NO" },
      { column_name: "job_id", data_type: "text", is_nullable: "NO" },
      {
        column_name: "payment_intent_id",
        data_type: "text",
        is_nullable: "NO",
      },
      { column_name: "entry_amount", data_type: "bigint", is_nullable: "NO" },
      {
        column_name: "refunded_amount",
        data_type: "bigint",
        is_nullable: "NO",
      },
      { column_name: "shortfall", data_type: "bigint", is_nullable: "NO" },
      {
        column_name: "created_at",
        data_type: "timestamp with time zone",
        is_nullable: "NO",
      },
    ]);

    const insert = (ledgerEntryId: string, shortfall: string | null) =>
      pool.query(
        `INSERT INTO gateway_refund_shortfalls
           (ledger_entry_id, job_id, payment_intent_id, entry_amount, refunded_amount, shortfall, created_at)
         VALUES ($1, 'grs-job', 'pi_grs_1', 15000, 0, $2, now())`,
        [ledgerEntryId, shortfall],
      );
    // 外键：差额必须挂在一条真实存在的分录上
    await expect(insert(`${key}-no-such-entry`, "15000")).rejects.toThrow(
      /violates foreign key constraint "gateway_refund_shortfalls_ledger_entry_id_ledger_entries_id_fk"/,
    );
    // NOT NULL：金额列不能为空（以 shortfall 为代表，其余列靠上面的列清单）
    await expect(insert(entryId, null)).rejects.toThrow(
      /null value in column "shortfall" of relation "gateway_refund_shortfalls"/,
    );
    // 主键：一条分录最多一条差额记录
    await insert(entryId, "15000");
    await expect(insert(entryId, "1")).rejects.toThrow(
      /duplicate key value violates unique constraint "gateway_refund_shortfalls_pkey"/,
    );

    // 仓库方法重复写不报错，留下的是第一次的金额
    await insertEntry(entry2Id);
    const repo = new PostgresRepository(pool);
    const first = {
      ledgerEntryId: entry2Id,
      jobId: "grs-job",
      paymentIntentId: "pi_grs_1",
      entryAmount: 15000,
      refundedAmount: 12000,
      shortfall: 3000,
    };
    await repo.recordGatewayRefundShortfall(first);
    await repo.recordGatewayRefundShortfall({
      ...first,
      refundedAmount: 15000,
      shortfall: 0,
    });
    expect(
      (
        await pool.query(
          "SELECT ledger_entry_id, entry_amount, refunded_amount, shortfall FROM gateway_refund_shortfalls WHERE ledger_entry_id LIKE $1 ORDER BY ledger_entry_id",
          [`${key}-%`],
        )
      ).rows,
    ).toEqual([
      {
        ledger_entry_id: entryId,
        entry_amount: "15000",
        refunded_amount: "0",
        shortfall: "15000",
      },
      {
        ledger_entry_id: entry2Id,
        entry_amount: "15000",
        refunded_amount: "12000",
        shortfall: "3000",
      },
    ]);
    await truncateAll(pool);
  });

  it("迁移 0032：users.lang 旧值 zh-TW 改成 zh-CN，其余值不动（#584）", async () => {
    // 存量 zh-TW 用户按简体显示：迁移只改写这一个值（#584 用户决定）。
    // zh-CN / en / NULL 的行必须原样保留，不能整列覆盖。
    await pool.query(
      `INSERT INTO users (id, phone, role, lang, created_at) VALUES
         ('migration-lang-tw', '+64219999001', 'worker', 'zh-TW', now()),
         ('migration-lang-cn', '+64219999002', 'worker', 'zh-CN', now()),
         ('migration-lang-en', '+64219999003', 'worker', 'en', now()),
         ('migration-lang-null', '+64219999004', 'worker', NULL, now())`,
    );
    // beforeAll 的 runMigrations 已经跑过一遍这条迁移；这里对插入的
    // 存量行重放同一句，同时证明它幂等、不依赖只跑一次的顺序。
    await pool.query(
      readFileSync("drizzle/0032_users_lang_zh_tw_to_zh_cn.sql", "utf8"),
    );
    const result = await pool.query<{ id: string; lang: string | null }>(
      "SELECT id, lang FROM users WHERE id LIKE 'migration-lang-%' ORDER BY id",
    );
    expect(result.rows).toEqual([
      { id: "migration-lang-cn", lang: "zh-CN" },
      { id: "migration-lang-en", lang: "en" },
      { id: "migration-lang-null", lang: null },
      { id: "migration-lang-tw", lang: "zh-CN" },
    ]);
    await truncateAll(pool);
  });

  it("getUser：users.lang 存的旧值 zh-TW 读出为 zh-CN（#679，0032 之后新写入的存量行）", async () => {
    await pool.query(
      `INSERT INTO users (id, phone, role, lang, created_at) VALUES
         ('late-lang-tw', '+64219999005', 'worker', 'zh-TW', now())`,
    );
    expect((await new PostgresRepository(pool).getUser("late-lang-tw"))?.lang).toBe("zh-CN");
    await truncateAll(pool);
  });

  it("迁移：top_ups 新增可空列 applied_at，已有 status='applied' 的行回填成 updated_at，pending / void / refunded 的行保持 NULL，其他列不变（#3779）", async () => {
    // beforeAll 的 runMigrations 已经加过这一列；这里在事务里把它删掉，
    // 还原迁移之前的形状，对造出来的存量行重放迁移原文（写法同 0063 的
    // 用例）。PG 的 DDL 可以回滚，finally 里 ROLLBACK 恢复原状。按内容
    // 找迁移而不是按编号：落地前 rebase 后编号可能变。
    const files = readdirSync("drizzle").filter(
      (name) =>
        name.endsWith(".sql") &&
        readFileSync(`drizzle/${name}`, "utf8").includes(
          'ALTER TABLE "top_ups" ADD COLUMN "applied_at"',
        ),
    );
    expect(files, "drizzle/ 下应有且只有一个给 top_ups 加 applied_at 的迁移").toHaveLength(1);
    const statements = readFileSync(`drizzle/${files[0]}`, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim());
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE top_ups DROP COLUMN applied_at");
      await client.query(`
        INSERT INTO users (id, phone, role, created_at) VALUES
          ('migration-topup-requester', '+64219999015', 'requester', '2026-12-01T10:00:00Z');
        INSERT INTO jobs (id, requester_id, title, description, price, status, time_window_start, time_window_end, published_at) VALUES
          ('migration-topup-job', 'migration-topup-requester', '搬桌子', '{"text":"搬桌子","lang":"zh-CN"}', 10000, 'open', '2026-12-02T09:00:00Z', '2026-12-02T12:00:00Z', '2026-12-01T10:05:00Z');
        INSERT INTO top_ups (id, job_id, kind, new_price, amount, fee, payment_intent_id, status, refund_reference, created_at, updated_at) VALUES
          ('migration-topup-applied', 'migration-topup-job', 'price_change', 12000, 2000, 106, 'pi_migration_topup_applied', 'applied', NULL, '2026-12-20T09:00:00Z', '2026-12-20T09:30:00Z'),
          ('migration-topup-pending', 'migration-topup-job', 'price_change', 12000, 2000, 106, 'pi_migration_topup_pending', 'pending', NULL, '2026-12-21T09:00:00Z', '2026-12-21T09:00:00Z'),
          ('migration-topup-void', 'migration-topup-job', 'price_change', 12000, 2000, 106, 'pi_migration_topup_void', 'void', NULL, '2026-12-21T10:00:00Z', '2026-12-21T10:05:00Z'),
          ('migration-topup-refunded', 'migration-topup-job', 'price_change', 12000, 2000, 106, 'pi_migration_topup_refunded', 'refunded', 're_migration_topup', '2026-12-21T11:00:00Z', '2026-12-21T11:05:00Z');
      `);
      // 迁移前整行留底（此时表里还没有 applied_at 列）。测试库里可能还有
      // 别的用例留下的行，一并留底：回填只按 status 判定，与行是谁插的无关
      const before = await client.query("SELECT * FROM top_ups ORDER BY id");
      const mine = (rows: Record<string, unknown>[]) =>
        rows.filter((row) => String(row.id).startsWith("migration-topup-"));
      expect(mine(before.rows).map((row) => row.status)).toEqual([
        "applied",
        "pending",
        "refunded",
        "void",
      ]);
      for (const statement of statements) {
        await client.query(statement);
      }

      const after = await client.query("SELECT * FROM top_ups ORDER BY id");
      // 整行逐字段比对：applied 行只多出 applied_at = updated_at，其余三行
      // 只多出 NULL，别的列（含 updated_at、refund_reference）都不变
      expect(after.rows).toEqual(
        before.rows.map((row) => ({
          ...row,
          applied_at: row.status === "applied" ? row.updated_at : null,
        })),
      );
      const byId = new Map(mine(after.rows).map((row) => [row.id, row]));
      expect(byId.get("migration-topup-applied")?.applied_at).toEqual(
        new Date("2026-12-20T09:30:00Z"),
      );
      expect(
        ["pending", "refunded", "void"].map(
          (suffix) => byId.get(`migration-topup-${suffix}`)?.applied_at,
        ),
      ).toEqual([null, null, null]);
      // 列可空：之后的行不写 applied_at 也落得进去
      const column = await client.query(
        `SELECT data_type, is_nullable FROM information_schema.columns
         WHERE table_name = 'top_ups' AND column_name = 'applied_at'`,
      );
      expect(column.rows).toEqual([
        { data_type: "timestamp with time zone", is_nullable: "YES" },
      ]);
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  });

  // #3796（#3733 拆 2，ACC-021）：assignments 加可空列 accepted_by（验收
  // 的操作成员的 userId）。只加列：可空、无默认值、不加约束、不回填。
  it("assignments.accepted_by 是 text、可空、没有默认值（#3796）", async () => {
    const result = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'assignments'
         AND column_name = 'accepted_by'`,
    );
    expect(result.rows).toEqual([
      {
        column_name: "accepted_by",
        data_type: "text",
        is_nullable: "YES",
        column_default: null,
      },
    ]);
    // 没有任何约束落在这列上（CHECK / UNIQUE / 外键 / NOT NULL 都算）
    const constraints = await pool.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
       WHERE conrelid = 'public.assignments'::regclass
         AND EXISTS (
           SELECT 1
           FROM unnest(conkey) AS key(attnum)
           JOIN pg_attribute AS attribute
             ON attribute.attrelid = conrelid AND attribute.attnum = key.attnum
           WHERE attribute.attname = 'accepted_by'
         )`,
    );
    expect(constraints.rows).toEqual([]);
  });

  it("迁移：assignments 新增可空列 accepted_by，在已有数据上跑过；已有行只多出 NULL、别的列不变（不回填）（#3796）", async () => {
    // beforeAll 的 runMigrations 已经加过这一列；这里在事务里把它删掉，
    // 还原迁移之前的形状，对造出来的存量行重放迁移原文（写法同 #3779
    // 的用例）。PG 的 DDL 可以回滚，finally 里 ROLLBACK 恢复原状。按
    // 内容找迁移而不是按编号：落地前 rebase 后编号可能变。
    const files = readdirSync("drizzle").filter(
      (name) =>
        name.endsWith(".sql") &&
        readFileSync(`drizzle/${name}`, "utf8").includes(
          'ALTER TABLE "assignments" ADD COLUMN "accepted_by"',
        ),
    );
    expect(files, "drizzle/ 下应有且只有一个给 assignments 加 accepted_by 的迁移").toHaveLength(1);
    const statements = readFileSync(`drizzle/${files[0]}`, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim());
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE assignments DROP COLUMN accepted_by");
      // 迁移之前的两行：一行刚 Grab；一行打回过一次、已手动验收（打回
      // 记录是旧口径，没有 rejectedBy）。只给加列前就有的列赋值。
      await client.query(`
        INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at, variations, rejections, accepted_at, acceptance_method) VALUES
          ('migration-accepted-by-grabbed', 'job-migration-accepted-by-1', 'worker-migration-accepted-by', 'org-migration-accepted-by', 'grabbed', '2026-01-05T08:30:00Z', '[]', '[]', NULL, NULL),
          ('migration-accepted-by-accepted', 'job-migration-accepted-by-2', 'worker-migration-accepted-by', 'org-migration-accepted-by', 'accepted', '2026-01-05T08:30:00Z', '[]',
           '[{"reason":{"text":"Not clean enough","lang":"en"},"photoRefs":[],"rejectedAt":"2026-01-06T11:00:00.000Z"}]'::jsonb,
           '2026-01-06T15:00:00Z', 'manual');
      `);
      // 迁移前整行留底（此时表里还没有 accepted_by 列）。测试库里可能
      // 还有别的用例留下的行，一并留底：迁移不该动任何一行。
      const before = await client.query("SELECT * FROM assignments ORDER BY id");
      const mine = before.rows.filter((row) =>
        String(row.id).startsWith("migration-accepted-by-"),
      );
      expect(mine.map((row) => [row.id, row.status])).toEqual([
        ["migration-accepted-by-accepted", "accepted"],
        ["migration-accepted-by-grabbed", "grabbed"],
      ]);

      for (const statement of statements) {
        await client.query(statement);
      }

      // 整行逐字段比对：每行只多出 accepted_by = NULL（已验收的旧数据
      // 也不回填），别的列都不变
      const after = await client.query("SELECT * FROM assignments ORDER BY id");
      expect(after.rows).toEqual(
        before.rows.map((row) => ({ ...row, accepted_by: null })),
      );
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  });

  it("旧数据（accepted_by 为 NULL、打回记录没有 rejectedBy）经 getAssignment 读回不带这两键，其余照常读出（#3796）", async () => {
    // 照迁移前的形状直插（不写 accepted_by；rejections 是旧口径的 jsonb）
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at, rejections, accepted_at, acceptance_method) VALUES
        ('old-accepted-by', 'job-old-accepted-by', 'worker-old-accepted-by', 'org-old-accepted-by', 'accepted', '2026-01-05T08:30:00Z',
         '[{"reason":{"text":"Not clean enough","lang":"en"},"photoRefs":[],"rejectedAt":"2026-01-06T11:00:00.000Z","evidencePhotoRefs":["photo-old"],"evidenceSubmittedAt":"2026-01-06T10:00:00.000Z"}]'::jsonb,
         '2026-01-06T15:00:00Z', 'manual')`,
    );
    try {
      const read = await new PostgresRepository(pool).getAssignment(
        "old-accepted-by",
      );
      expect(read).toEqual({
        id: "old-accepted-by",
        jobId: "job-old-accepted-by",
        workerId: "worker-old-accepted-by",
        requesterId: "org-old-accepted-by",
        status: "accepted",
        grabbedAt: new Date("2026-01-05T08:30:00.000Z"),
        variations: [],
        rejections: [
          {
            reason: { text: "Not clean enough", lang: "en" },
            photoRefs: [],
            rejectedAt: new Date("2026-01-06T11:00:00.000Z"),
            evidencePhotoRefs: ["photo-old"],
            evidenceSubmittedAt: new Date("2026-01-06T10:00:00.000Z"),
          },
        ],
        acceptedAt: new Date("2026-01-06T15:00:00.000Z"),
        acceptanceMethod: "manual",
      });
      // 旧数据口径：两个键都不带（不能是值为 undefined / null 的键）
      expect(read).toBeDefined();
      expect("acceptedBy" in read!).toBe(false);
      expect("rejectedBy" in read!.rejections[0]!).toBe(false);
    } finally {
      await pool.query("DELETE FROM assignments WHERE id = 'old-accepted-by'");
    }
  });

  it("迁移 0063：还有未加密的行时守卫中止（报错文案完整、明文仍在）；补上密文和掩码后跑成功，明文列删除（#1669）", async () => {
    // beforeAll 的 runMigrations 已经删掉明文列；这里在事务里把它加回来、
    // 两列放开 NOT NULL，还原 expand 阶段（0061）之后、0063 之前的形状，
    // 再对造出来的存量行重放 0063。PG 的 DDL 可以回滚，finally 里
    // ROLLBACK 恢复原状，不影响后面的用例。
    const statements = readFileSync(
      "drizzle/0063_drop_bank_account_plaintext.sql",
      "utf8",
    )
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim());
    expect(statements).toHaveLength(4);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "ALTER TABLE worker_bank_accounts ADD COLUMN account_number text",
      );
      await client.query(
        "ALTER TABLE worker_bank_accounts ALTER COLUMN account_number_ciphertext DROP NOT NULL",
      );
      await client.query(
        "ALTER TABLE worker_bank_accounts ALTER COLUMN account_number_masked DROP NOT NULL",
      );
      await client.query(
        `INSERT INTO users (id, phone, role, created_at)
         VALUES ('migration-bank-plain', '+64219999006', 'worker', now())`,
      );
      // 未加密的行：只有明文，密文列、掩码列都是 NULL。
      await client.query(
        `INSERT INTO worker_bank_accounts (user_id, account_name, account_number, updated_at)
         VALUES ('migration-bank-plain', 'A Ngata', '12-3456-7654367-000', '2026-12-14T08:00:00.000Z')`,
      );

      // ① 守卫：有未加密的行就 RAISE EXCEPTION，文案完整比对。失败后事务
      // 已中止，SAVEPOINT 把失败包住，回滚到保存点后事务还能继续。
      const guardError = {
        message:
          "worker_bank_accounts 有未加密的行，先运行 npm run db:reencrypt-bank-accounts",
        code: "P0001",
      };
      await client.query("SAVEPOINT before_guard");
      await expect(client.query(statements[0] as string)).rejects.toMatchObject(
        guardError,
      );
      await client.query("ROLLBACK TO SAVEPOINT before_guard");
      // 守卫的每个分支单独实测（#1669 验收补充）：只缺密文、只缺掩码、
      // 密文或掩码是空串（旧 CLI 把空串也当未加密）都要中止。
      for (const [ciphertext, masked] of [
        [null, "12-••••"],
        ["v1:guard", null],
        ["", "12-••••"],
        ["v1:guard", ""],
      ] as const) {
        await client.query("SAVEPOINT guard_branch");
        await client.query(
          `UPDATE worker_bank_accounts
           SET account_number_ciphertext = $1, account_number_masked = $2
           WHERE user_id = 'migration-bank-plain'`,
          [ciphertext, masked],
        );
        await expect(
          client.query(statements[0] as string),
        ).rejects.toMatchObject(guardError);
        await client.query("ROLLBACK TO SAVEPOINT guard_branch");
      }

      // 守卫中止 = 后面的 SET NOT NULL / DROP 都没跑：明文列和它的值还在。
      const before = await client.query<{ account_number: string }>(
        "SELECT account_number FROM worker_bank_accounts WHERE user_id = 'migration-bank-plain'",
      );
      expect(before.rows[0]?.account_number).toBe("12-3456-7654367-000");

      // 补上密文和掩码（守卫只查非空，用占位密文即可），再整篇重放。
      await client.query(
        `UPDATE worker_bank_accounts
         SET account_number_ciphertext = 'v1:guard', account_number_masked = '12-••••'
         WHERE user_id = 'migration-bank-plain'`,
      );
      for (const statement of statements) {
        await client.query(statement);
      }

      // ③ 明文列已不存在；②两列 NOT NULL。
      const columns = await client.query<{
        column_name: string;
        is_nullable: string;
      }>(
        `SELECT column_name, is_nullable FROM information_schema.columns
         WHERE table_name = 'worker_bank_accounts' ORDER BY column_name`,
      );
      expect(columns.rows.map((row) => row.column_name)).not.toContain(
        "account_number",
      );
      const nullable = new Map(
        columns.rows.map((row) => [row.column_name, row.is_nullable]),
      );
      expect(nullable.get("account_number_ciphertext")).toBe("NO");
      expect(nullable.get("account_number_masked")).toBe("NO");
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  });

  it("迁移 0067：还有未加密或缺掩码的行时守卫中止（报错文案完整、明文仍在）；补齐后跑成功，明文列删除（#1762）", async () => {
    // beforeAll 的 runMigrations 已经删掉明文列；这里在事务里把它加回来、
    // 两列放开 NOT NULL，还原 expand 阶段（0066）之后、0067 之前的形状，
    // 再对造出来的存量行重放 0067。PG 的 DDL 可以回滚，finally 里
    // ROLLBACK 恢复原状，不影响后面的用例（写法照上面的 0063）。
    const statements = readFileSync(
      "drizzle/0067_drop_payout_lines_plaintext.sql",
      "utf8",
    )
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim());
    expect(statements).toHaveLength(4);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "ALTER TABLE payout_lines ADD COLUMN account_number text",
      );
      await client.query(
        "ALTER TABLE payout_lines ALTER COLUMN account_number_ciphertext DROP NOT NULL",
      );
      await client.query(
        "ALTER TABLE payout_lines ALTER COLUMN account_number_masked DROP NOT NULL",
      );
      // payout_lines 带 users / payouts 的外键：先造 Worker 和批次。
      await client.query(
        `INSERT INTO users (id, phone, role, created_at)
         VALUES ('migration-line-worker', '+64219999007', 'worker', now())`,
      );
      await client.query(
        `INSERT INTO payouts (id, at, operator_id, lines)
         VALUES ('migration-line-payout', now(), 'operator-1', '[]'::jsonb)`,
      );
      // 未加密的行：只有明文，密文列、掩码列都是 NULL。
      await client.query(
        `INSERT INTO payout_lines (id, payout_id, line_no, worker_id, amount, status, account_name, account_number, payable_entry_ids)
         VALUES ('migration-line-plain', 'migration-line-payout', 1, 'migration-line-worker', 100, 'paid', 'A Ngata', '12-3456-7654367-000', '[]'::jsonb)`,
      );

      // ① 守卫：有未加密或缺掩码的行就 RAISE EXCEPTION，文案完整比对。
      // 失败后事务已中止，SAVEPOINT 把失败包住，回滚到保存点后事务还能
      // 继续。
      const guardError = {
        message:
          "payout_lines 有未加密或缺掩码的行，先用 0067 之前版本的 npm run db:reencrypt-bank-accounts 回填；有密文但掩码为 NULL 的行先把密文置为 NULL 再重跑，见 docs/runbook.md",
        code: "P0001",
      };
      await client.query("SAVEPOINT before_guard");
      await expect(client.query(statements[0] as string)).rejects.toMatchObject(
        guardError,
      );
      await client.query("ROLLBACK TO SAVEPOINT before_guard");
      // 守卫的每个分支单独实测：密文为 NULL；有密文但掩码为 NULL（验收
      // 要求的两种情况）；密文或掩码是空串（同 0063 一起拦，decided 评论）。
      for (const [ciphertext, masked] of [
        [null, "12-••••"],
        ["v1:guard", null],
        ["", "12-••••"],
        ["v1:guard", ""],
      ] as const) {
        await client.query("SAVEPOINT guard_branch");
        await client.query(
          `UPDATE payout_lines
           SET account_number_ciphertext = $1, account_number_masked = $2
           WHERE id = 'migration-line-plain'`,
          [ciphertext, masked],
        );
        await expect(
          client.query(statements[0] as string),
        ).rejects.toMatchObject(guardError);
        await client.query("ROLLBACK TO SAVEPOINT guard_branch");
      }

      // 守卫中止 = 后面的 SET NOT NULL / DROP 都没跑：明文列和它的值还在。
      const before = await client.query<{ account_number: string }>(
        "SELECT account_number FROM payout_lines WHERE id = 'migration-line-plain'",
      );
      expect(before.rows[0]?.account_number).toBe("12-3456-7654367-000");

      // 补上密文和掩码（守卫只查非空，用占位密文即可），再整篇重放。
      await client.query(
        `UPDATE payout_lines
         SET account_number_ciphertext = 'v1:guard', account_number_masked = '12-••••'
         WHERE id = 'migration-line-plain'`,
      );
      for (const statement of statements) {
        await client.query(statement);
      }

      // ③ 明文列已不存在；②两列 NOT NULL。
      const columns = await client.query<{
        column_name: string;
        is_nullable: string;
      }>(
        `SELECT column_name, is_nullable FROM information_schema.columns
         WHERE table_name = 'payout_lines' ORDER BY column_name`,
      );
      expect(columns.rows.map((row) => row.column_name)).not.toContain(
        "account_number",
      );
      const nullable = new Map(
        columns.rows.map((row) => [row.column_name, row.is_nullable]),
      );
      expect(nullable.get("account_number_ciphertext")).toBe("NO");
      expect(nullable.get("account_number_masked")).toBe("NO");
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  });
});

// 所有连测试库的用例都只能放在这一个文件里（有守卫测试
// app/db/pg-test-isolation.test.ts）：Vitest 多文件并行，拆开的话
// 会互相 TRUNCATE 掉对方的数据。
describePg("PostgresRepository 契约", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  repositoryContract("PostgresRepository", async () => ({
    repo: new PostgresRepository(pool),
    reset: () => truncateAll(pool),
  }));

  // Worker Ban 同理（app/core/worker-ban-contract.ts，#1937）：InMemory
  // 侧在 fakes.test.ts。
  workerBanContract("PostgresRepository Worker Ban", async () => ({
    repo: new PostgresRepository(pool),
    reset: () => truncateAll(pool),
  }));

  // Audit Log（app/core/audit-log-contract.ts，#3098）：InMemory 侧在
  // audit-log.test.ts。
  auditLogContract("PostgresAuditLog", async () => ({
    log: new PostgresAuditLog(pool),
    reset: () => truncateAll(pool),
    // 造历史记录（#3333 recordView 窗口去重用例）：audit_log 只追加
    // （触发器拒 UPDATE / DELETE），历史时刻只能在插入时指定 occurred_at
    // （先例：下面「时间区间 [from, to)」用例）。now() 是本条语句自己的
    // 时刻，减去 msAgo 毫秒即「msAgo 之前」。
    seedAt: async (entry, msAgo) => {
      await pool.query(
        `INSERT INTO audit_log (
           id, occurred_at, actor_kind, actor_user_id, action,
           subject_type, subject_id, object_type, object_id,
           scope_organization_id, reason
         ) VALUES (
           gen_random_uuid(), now() - ($1 * interval '1 millisecond'),
           $2, $3, $4, $5, $6, $7, $8, $9, $10
         )`,
        [
          msAgo,
          entry.actor.kind,
          entry.actor.kind === "user" ? entry.actor.userId : null,
          entry.action,
          entry.subject?.type ?? null,
          entry.subject?.id ?? null,
          entry.object?.type ?? null,
          entry.object?.id ?? null,
          entry.scopeOrganizationId ?? null,
          entry.reason ?? null,
        ],
      );
    },
  }));

  // recordView（#3333）PG 专属部分：窗口去重行为由合约锁，这里锁查询
  // 次数——一次 SELECT 加一次 INSERT，不随条目数增长（#1101）；全部被
  // 去重时只有 SELECT、不发 INSERT。
  describe("PostgresAuditLog.recordView 查询次数（PG 专属，#3333）", () => {
    let log: PostgresAuditLog;

    const viewEntry = (userId: string, subjectId: string): AuditEntry => ({
      actor: { kind: "user", userId },
      action: "identityPhoto.view",
      subject: { type: "user", id: subjectId },
      object: { type: "identityVerification", id: "iv-1" },
      scopeOrganizationId: null,
      reason: null,
    });

    beforeEach(async () => {
      await truncateAll(pool);
      log = new PostgresAuditLog(pool);
    });

    it("查库次数是常数：3 条条目也是一次 SELECT 加一次 INSERT", async () => {
      const query = vi.spyOn(pool, "query");
      try {
        await log.recordView([
          viewEntry("operator-1", "worker-1"),
          viewEntry("operator-1", "worker-2"),
          viewEntry("operator-2", "worker-1"),
        ]);
        // mockRestore 会清掉调用记录，次数断言必须在 restore 之前
        expect(query).toHaveBeenCalledTimes(2);
      } finally {
        query.mockRestore();
      }
      const count = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM audit_log",
      );
      // 批内不同键的三条都落库
      expect(count.rows[0]!.n).toBe(3);
    });

    it("全部被去重：只有一次 SELECT，不发 INSERT、不落行", async () => {
      await log.recordView([viewEntry("operator-1", "worker-1")]);
      const query = vi.spyOn(pool, "query");
      try {
        await log.recordView([viewEntry("operator-1", "worker-1")]);
        // mockRestore 会清掉调用记录，次数断言必须在 restore 之前
        expect(query).toHaveBeenCalledTimes(1);
      } finally {
        query.mockRestore();
      }
      const count = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM audit_log",
      );
      expect(count.rows[0]!.n).toBe(1);
    });
  });

  // runAudited（#3173，语义同 #3099）：业务写经 currentAmbientTx() 与审计
  // 行同事务提交；条目校验在 fn 返回之后做，审计插入失败连业务写一起
  // 回滚；嵌套调用直接抛错且外层不留行。InMemory 不模拟事务，由合约覆盖。
  describe("PostgresAuditLog.runAudited（#3099）", () => {
    let log: PostgresAuditLog;
    let repo: PostgresRepository;

    const auditEntry = (overrides: Partial<AuditEntry> = {}): AuditEntry => ({
      actor: { kind: "user", userId: "operator-1" },
      action: "identity.approve",
      subject: { type: "user", id: "worker-1" },
      object: null,
      scopeOrganizationId: null,
      reason: null,
      ...overrides,
    });

    /** 业务写：经环境事务往 notifications 插一行（无外键，直接插）。 */
    const writeBusinessRow = async (id: string): Promise<void> => {
      await currentAmbientTx()!.insert(schema.notifications).values({
        id,
        userId: "audit-user-1",
        kind: "jobGrabbed",
        params: { jobId: "job-1" },
        createdAt: new Date("2026-03-01T09:00:00.000Z"),
      });
    };

    const notificationCount = async (id: string): Promise<number> =>
      Number(
        (
          await pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM notifications WHERE id = $1",
            [id],
          )
        ).rows[0]!.n,
      );

    const auditCount = async (action: string): Promise<number> =>
      Number(
        (
          await pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM audit_log WHERE action = $1",
            [action],
          )
        ).rows[0]!.n,
      );

    const auditCountOfSubject = async (subjectId: string): Promise<number> =>
      Number(
        (
          await pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM audit_log WHERE action = 'worker.ban' AND subject_id = $1",
            [subjectId],
          )
        ).rows[0]!.n,
      );

    /** Ban 事件行（worker_ban_events）与对应审计行的 xmin：判断是否同一事务写入。 */
    const banEventCount = async (workerId: string): Promise<number> =>
      Number(
        (
          await pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM worker_ban_events WHERE worker_id = $1",
            [workerId],
          )
        ).rows[0]!.n,
      );

    const banEventXmin = async (workerId: string): Promise<string> =>
      (
        await pool.query<{ x: string }>(
          "SELECT xmin::text AS x FROM worker_ban_events WHERE worker_id = $1",
          [workerId],
        )
      ).rows[0]!.x;

    const auditXminOfSubject = async (subjectId: string): Promise<string> =>
      (
        await pool.query<{ x: string }>(
          "SELECT xmin::text AS x FROM audit_log WHERE action = 'worker.ban' AND subject_id = $1",
          [subjectId],
        )
      ).rows[0]!.x;

    beforeEach(async () => {
      await truncateAll(pool);
      log = new PostgresAuditLog(pool);
      repo = new PostgresRepository(pool);
    });

    it("fn 里经 currentAmbientTx 写的一行和审计行一起提交", async () => {
      let fnRan = false;
      const result = await log.runAudited(
        (workerId) => [auditEntry({ subject: { type: "user", id: workerId } })],
        async () => {
          fnRan = true;
          await writeBusinessRow("n-committed");
          return "worker-1";
        },
      );
      expect(fnRan).toBe(true);
      expect(result).toBe("worker-1");
      expect(await notificationCount("n-committed")).toBe(1);
      expect(await auditCount("identity.approve")).toBe(1);
      // 同一事务：两行的 xmin（写入事务号）相同，审计不能走另一个连接
      const xmin = await pool.query<{ x: string }>(
        "SELECT xmin::text AS x FROM notifications WHERE id = 'n-committed' UNION ALL SELECT xmin::text FROM audit_log",
      );
      expect(xmin.rows).toHaveLength(2);
      expect(xmin.rows[0]!.x).toBe(xmin.rows[1]!.x);
    });

    it("fn 抛错：业务写和审计行都不在", async () => {
      await expect(
        log.runAudited(() => [auditEntry()], async () => {
          await writeBusinessRow("n-fn-threw");
          throw new Error("business boom");
        }),
      ).rejects.toThrow("business boom");
      expect(await notificationCount("n-fn-threw")).toBe(0);
      expect(await auditCount("identity.approve")).toBe(0);
    });

    it("审计插入失败（不在 AUDIT_ACTIONS 里的动作码）：fn 已执行，fn 写的行被回滚", async () => {
      let fnRan = false;
      await expect(
        log.runAudited(
          [auditEntry({ action: "not.an.action" as AuditAction })],
          async () => {
            fnRan = true;
            await writeBusinessRow("n-invalid-action");
            return "worker-1";
          },
        ),
      ).rejects.toThrow(AuditEntryInvalidError);
      // 校验发生在 fn 之后：fn 确实跑过、行确实写过，才谈得上被回滚
      expect(fnRan).toBe(true);
      expect(await notificationCount("n-invalid-action")).toBe(0);
      expect(await auditCount("identity.approve")).toBe(0);
    });

    it("嵌套调用直接抛错，外层写的行也被回滚", async () => {
      await expect(
        log.runAudited(() => [auditEntry()], async () => {
          await writeBusinessRow("n-outer");
          await log.runAudited(() => [auditEntry()], async () => "inner");
          return "outer";
        }),
      ).rejects.toThrow("runAudited 不能嵌套");
      expect(await notificationCount("n-outer")).toBe(0);
      expect(await auditCount("identity.approve")).toBe(0);
    });

    // ---- runAudited × PostgresRepository 的业务写（#3174）：banWorker
    // 走 this.db.transaction（BANW 锁的原子段），在环境事务里是
    // savepoint，业务写与审计行同事务提交 / 回滚。----

    const BAN_AT = new Date("2026-01-05T10:00:00.000Z");
    const banOf = (workerId: string): Promise<boolean> =>
      repo.banWorker({
        workerId,
        operatorId: "operator-1",
        reason: "违规接单",
        expiresAt: null,
        at: BAN_AT,
      });
    const banEntries = (workerId: string): AuditEntry[] => [
      auditEntry({ action: "worker.ban", subject: { type: "user", id: workerId } }),
    ];

    it("runAudited 包 banWorker：业务成功，Ban 事件行和审计行都在、审计行由环境事务提交（xmin = 该事务 txid）", async () => {
      const worker = await repo.createUser({ phone: "+64211100001", role: "worker" });
      let txid = "";
      const result = await log.runAudited(banEntries, async () => {
        expect(await banOf(worker.id)).toBe(true);
        const { rows } = await currentAmbientTx()!.execute<{ x: string }>(
          "select txid_current()::text as x",
        );
        txid = rows[0]!.x;
        return worker.id;
      });
      expect(result).toBe(worker.id);
      expect(await banEventCount(worker.id)).toBe(1);
      expect(await auditCountOfSubject(worker.id)).toBe(1);
      // 审计行写在外层深度，xmin 就是环境事务的 txid（不能是别的连接上
      // 的另一笔事务）。Ban 事件行在 this.db.transaction 的 savepoint 里
      // 写，xmin 是子事务 xid、与外层 txid 必然不同——「Ban 事件与审计
      // 同事务提交」由下面的回滚用例（审计插入失败 → Ban 事件被回滚）
      // 证明，比 xmin 相等更强
      expect(await auditXminOfSubject(worker.id)).toBe(txid);
    });

    it("runAudited 包 banWorker：业务抛错（Worker 不存在），Ban 事件行和审计行都不在", async () => {
      const worker = await repo.createUser({ phone: "+64211100002", role: "worker" });
      await expect(
        log.runAudited(banEntries, async () => {
          await banOf("user-gone");
          return worker.id;
        }),
      ).rejects.toThrow("banWorker: worker user-gone not found");
      expect(await banEventCount("user-gone")).toBe(0);
      expect(await auditCountOfSubject(worker.id)).toBe(0);
      expect(await auditCount("worker.ban")).toBe(0);
    });

    it("runAudited 包 banWorker：审计插入失败（非法动作码），Ban 事件被回滚", async () => {
      const worker = await repo.createUser({ phone: "+64211100003", role: "worker" });
      await expect(
        log.runAudited(
          [
            auditEntry({
              action: "not.an.action" as AuditAction,
              subject: { type: "user", id: worker.id },
            }),
          ],
          async () => {
            // fn 已执行：Ban 事件先写进环境事务，之后才被审计回滚带走
            expect(await banOf(worker.id)).toBe(true);
            return worker.id;
          },
        ),
      ).rejects.toThrow(AuditEntryInvalidError);
      expect(await banEventCount(worker.id)).toBe(0);
      expect(await auditCount("worker.ban")).toBe(0);
    });

    it("runAudited 包 banWorker：entries 回调返回 []，只有 Ban 事件行", async () => {
      const worker = await repo.createUser({ phone: "+64211100004", role: "worker" });
      await log.runAudited(() => [], async () => {
        expect(await banOf(worker.id)).toBe(true);
        return worker.id;
      });
      expect(await banEventCount(worker.id)).toBe(1);
      // 没有条目就不插入：整张审计表都是空的
      expect(await auditCount("worker.ban")).toBe(0);
      expect(await auditCount("identity.approve")).toBe(0);
    });

    // ---- runAudited × processRecovery（#3315，路由写法见 #3282 /
    // app/routes/operator.recoveries.tsx）：processRecovery 在环境事务里
    // 取 exclusive("payout") 的事务级锁，处理记录、账本分录与审计行同事务
    // 提交 / 回滚。----

    const RECOVERY_NOW = new Date("2026-12-08T08:00:00.000Z");
    const recoveryCommandsOf = (target: PostgresRepository) =>
      createRecoveryActionCommands(
        createMarketplaceContext({
          clock: new FakeClock(RECOVERY_NOW),
          repo: target,
          payments: new FakePaymentGateway(),
          notifier: new FakeNotifier(),
          photos: new InMemoryPhotoStore(),
          sms: new FakeSmsSender(),
        }),
      );
    /** 种一笔 Guarantee 赔付欠款（RECOVERY:<w> → GUARANTEE），返回 Worker 与 Operator id。 */
    const seedRecovery = async (suffix: string, amount: number) => {
      const worker = await repo.createUser({ phone: `+6421120${suffix}1`, role: "worker" });
      const operator = await repo.createUser({
        phone: `+6421120${suffix}2`,
        role: "operator",
        operatorPermission: "finance",
      });
      await repo.appendLedgerEntry({
        at: new Date(RECOVERY_NOW.getTime() - 24 * 60 * 60_000),
        from: `RECOVERY:${worker.id}`,
        to: "GUARANTEE",
        amount,
        memo: "Guarantee refund recovery",
      });
      return { workerId: worker.id, operatorId: operator.id };
    };
    const writeOffEntries = (r: RecoveryAction): AuditEntry[] => [
      auditEntry({
        action: "recovery.writeOff",
        subject: { type: "user", id: r.workerId },
        object: { type: "recovery", id: r.id },
        reason: "Worker left NZ; debt uncollectable",
      }),
    ];
    const recoveryActionRows = async (workerId: string) =>
      (
        await pool.query<{ id: string; kind: string; amount: number }>(
          "SELECT id, kind, amount::int AS amount FROM recovery_actions WHERE worker_id = $1",
          [workerId],
        )
      ).rows;
    const ledgerCount = async (): Promise<number> =>
      Number(
        (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM ledger_entries"))
          .rows[0]!.n,
      );

    it("runAudited 包 processRecovery（核销）：成功时处理记录、账本分录、recovery.writeOff 审计各一条，审计指向这条处理记录", async () => {
      const { workerId, operatorId } = await seedRecovery("01", 10_000);
      const ledgerBefore = await ledgerCount();

      const action = await log.runAudited(writeOffEntries, () =>
        recoveryCommandsOf(repo).processRecovery({
          workerId,
          kind: "write_off",
          amount: "40",
          reason: "Worker left NZ; debt uncollectable",
          operatorId,
        }),
      );

      expect(await recoveryActionRows(workerId)).toEqual([
        { id: action.id, kind: "write_off", amount: 4_000 },
      ]);
      expect(await ledgerCount()).toBe(ledgerBefore + 1);
      expect(await auditCount("recovery.writeOff")).toBe(1);
      const { rows } = await pool.query<{ subject_id: string; object_id: string }>(
        "SELECT subject_id, object_id FROM audit_log WHERE action = 'recovery.writeOff'",
      );
      expect(rows).toEqual([{ subject_id: workerId, object_id: action.id }]);
    });

    it("runAudited 包 processRecovery：金额超过欠款（core 拒绝）时整体回滚，无处理记录、账本不变、无审计记录", async () => {
      const { workerId, operatorId } = await seedRecovery("02", 10_000);
      const ledgerBefore = await ledgerCount();

      await expect(
        log.runAudited(writeOffEntries, () =>
          recoveryCommandsOf(repo).processRecovery({
            workerId,
            kind: "write_off",
            amount: "100.01",
            reason: "Worker left NZ; debt uncollectable",
            operatorId,
          }),
        ),
      ).rejects.toMatchObject({ code: "exceeds_outstanding" });

      expect(await recoveryActionRows(workerId)).toEqual([]);
      expect(await ledgerCount()).toBe(ledgerBefore);
      expect(await auditCount("recovery.writeOff")).toBe(0);
    });

    it("runAudited 包 processRecovery：处理已写入后审计插入失败（非法动作码），处理记录与账本分录一起回滚、无审计记录", async () => {
      const { workerId, operatorId } = await seedRecovery("03", 10_000);
      const ledgerBefore = await ledgerCount();
      let processed = false;

      await expect(
        log.runAudited(
          (r: RecoveryAction) => [
            auditEntry({
              action: "not.an.action" as AuditAction,
              subject: { type: "user", id: r.workerId },
            }),
          ],
          async () => {
            const action = await recoveryCommandsOf(repo).processRecovery({
              workerId,
              kind: "write_off",
              amount: "40",
              reason: "Worker left NZ; debt uncollectable",
              operatorId,
            });
            processed = true;
            return action;
          },
        ),
      ).rejects.toThrow(AuditEntryInvalidError);

      // fn 已成功写入（不是 core 拒绝），之后才被审计失败回滚带走
      expect(processed).toBe(true);
      expect(await recoveryActionRows(workerId)).toEqual([]);
      expect(await ledgerCount()).toBe(ledgerBefore);
      const { rows } = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM audit_log",
      );
      expect(rows[0]!.n).toBe(0);
    });

    it("runAudited 里调 exclusive（#3267）：fn 执行，业务写与审计一起提交且同事务", async () => {
      // 另开一条连接试拿同一把锁（会话级 try）：拿到的要在 finally 里放掉。
      // 锁若被拿在池上自动提交的连接里（而不是环境事务的 Db 上），语句一结束
      // 就释放，fn 返回后这里会拿到锁，断言变红。
      const probe = await pool.connect();
      let probeHeld = 0;
      const tryLock = async () => {
        const r = await probe.query<{ ok: boolean }>(
          "SELECT pg_try_advisory_lock($1, hashtext($2)) AS ok",
          [EXCLUSIVE_LOCK_NAMESPACE, "labors:payout"],
        );
        const ok = r.rows[0]!.ok;
        if (ok) probeHeld += 1;
        return ok;
      };
      try {
        await log.runAudited(
          (workerId) => [
            auditEntry({ subject: { type: "user", id: workerId } }),
          ],
          async () => {
            await repo.exclusive("payout", async () => {
              await writeBusinessRow("n-exclusive-committed");
              // fn 里：环境事务拿着锁
              expect(await tryLock()).toBe(false);
            });
            // fn 返回后、runAudited 提交前：锁仍由环境事务持有
            expect(await tryLock()).toBe(false);
            return "worker-1";
          },
        );
        // 提交后锁随事务释放
        expect(await tryLock()).toBe(true);
      } finally {
        for (; probeHeld > 0; probeHeld -= 1) {
          await probe
            .query("SELECT pg_advisory_unlock($1, hashtext($2))", [
              EXCLUSIVE_LOCK_NAMESPACE,
              "labors:payout",
            ])
            .catch(() => {});
        }
        probe.release();
      }
      expect(await notificationCount("n-exclusive-committed")).toBe(1);
      expect(await auditCount("identity.approve")).toBe(1);
      // 同一事务：锁内的业务写与审计行 xmin 相同，锁语句没把写劈去别的连接
      const xmin = await pool.query<{ x: string }>(
        "SELECT xmin::text AS x FROM notifications WHERE id = 'n-exclusive-committed' UNION ALL SELECT xmin::text FROM audit_log",
      );
      expect(xmin.rows).toHaveLength(2);
      expect(xmin.rows[0]!.x).toBe(xmin.rows[1]!.x);
    });

    it("runAudited 里 exclusive 的 fn 抛错：业务写与审计一起回滚，锁随事务释放", async () => {
      await expect(
        log.runAudited(
          (workerId) => [
            auditEntry({ subject: { type: "user", id: workerId } }),
          ],
          async () => {
            await repo.exclusive("payout", async () => {
              await writeBusinessRow("n-exclusive-rolled-back");
              throw new Error("exclusive 的 fn 失败");
            });
            return "worker-1";
          },
        ),
      ).rejects.toThrow("exclusive 的 fn 失败");
      expect(await notificationCount("n-exclusive-rolled-back")).toBe(0);
      expect(await auditCount("identity.approve")).toBe(0);
      // 回滚后锁已释放：同一 key 的下一次调用照常完成（后到者等待、不报错）
      await log.runAudited(
        (workerId) => [auditEntry({ subject: { type: "user", id: workerId } })],
        async () => {
          await repo.exclusive("payout", async () => {
            await writeBusinessRow("n-exclusive-after-rollback");
          });
          return "worker-1";
        },
      );
      expect(await notificationCount("n-exclusive-after-rollback")).toBe(1);
    });

    it("runAudited 里调 exclusive、审计条目非法：审计校验失败连锁内的业务写一起回滚", async () => {
      await expect(
        log.runAudited(
          [auditEntry({ action: "not.an.action" as AuditAction })],
          async () => {
            await repo.exclusive("payout", async () => {
              await writeBusinessRow("n-exclusive-audit-invalid");
            });
            return "worker-1";
          },
        ),
      ).rejects.toThrow(AuditEntryInvalidError);
      expect(await notificationCount("n-exclusive-audit-invalid")).toBe(0);
      expect(await auditCount("identity.approve")).toBe(0);
    });

    it("runAudited 里同 key 先后两次拿锁：第二次直接执行（事务内重入），都提交", async () => {
      const ran: string[] = [];
      await log.runAudited(
        (workerId) => [auditEntry({ subject: { type: "user", id: workerId } })],
        async () => {
          await repo.exclusive("payout", async () => {
            ran.push("first");
            await writeBusinessRow("n-reentrant-first");
          });
          await repo.exclusive("payout", async () => {
            ran.push("second");
            await writeBusinessRow("n-reentrant-second");
          });
          return "worker-1";
        },
      );
      expect(ran).toEqual(["first", "second"]);
      expect(await notificationCount("n-reentrant-first")).toBe(1);
      expect(await notificationCount("n-reentrant-second")).toBe(1);
      expect(await auditCount("identity.approve")).toBe(1);
    });

    it("runAudited 里换另一个 key 抛错，文案固定；业务写与审计都不留", async () => {
      await expect(
        log.runAudited(
          (workerId) => [
            auditEntry({ subject: { type: "user", id: workerId } }),
          ],
          async () => {
            await repo.exclusive("payout", async () => {
              await writeBusinessRow("n-key-switch");
            });
            await repo.exclusive("advance", async () => "never");
            return "worker-1";
          },
        ),
      ).rejects.toThrow(
        "同一环境事务只能拿一把 exclusive 锁：已持有 payout，又请求 advance",
      );
      expect(await notificationCount("n-key-switch")).toBe(0);
      expect(await auditCount("identity.approve")).toBe(0);
      // 抛错后事务回滚、锁随事务释放：环境事务之外照常再拿同一把锁
      // （老分支、独立锁连接）
      await expect(
        repo.exclusive("payout", async () => "reacquired"),
      ).resolves.toBe("reacquired");
    });

    it("环境事务内外同 key 互斥（#3267）：另一池在事务外持 exclusive(advance) 时事务内阻塞，事务内持锁未提交时事务外阻塞", async () => {
      const pool2 = new Pool({ connectionString: pgTestUrl() });
      const repo2 = new PostgresRepository(pool2);
      try {
        // 方向一：repo2 事务外持锁
        let releaseOuter!: () => void;
        const outerGate = new Promise<void>((r) => (releaseOuter = r));
        let outerEntered!: () => void;
        const entered = new Promise<void>((r) => (outerEntered = r));
        const outer = repo2.exclusive("advance", async () => {
          outerEntered();
          await outerGate;
        });
        await entered;
        let settled = false;
        const inner = log
          .runAudited([auditEntry()], async () =>
            repo.exclusive("advance", async () => "in"),
          )
          .finally(() => (settled = true));
        await new Promise((r) => setTimeout(r, 400));
        expect(settled).toBe(false);
        releaseOuter();
        await outer;
        await expect(inner).resolves.toBe("in");
        // 方向二：repo 事务内持锁（fn 返回后，提交前仍持有）
        let releaseTx!: () => void;
        const txGate = new Promise<void>((r) => (releaseTx = r));
        let txEntered!: () => void;
        const txIn = new Promise<void>((r) => (txEntered = r));
        const tx = log.runAudited([auditEntry()], async () => {
          await repo.exclusive("advance", async () => undefined);
          txEntered();
          await txGate;
          return "tx";
        });
        await txIn;
        let settled2 = false;
        const out2 = repo2
          .exclusive("advance", async () => "out")
          .finally(() => (settled2 = true));
        await new Promise((r) => setTimeout(r, 400));
        expect(settled2).toBe(false);
        releaseTx();
        await tx;
        await expect(out2).resolves.toBe("out");
      } finally {
        await pool2.end();
      }
    });

    it("同进程两个环境事务（#3267）：A 先后两次拿同 key、其间 B 排队等锁，A 的重入不进排队、不互相卡死", async () => {
      let gateA!: () => void;
      const gate = new Promise<void>((r) => (gateA = r));
      let aFirstDone!: () => void;
      const aFirst = new Promise<void>((r) => (aFirstDone = r));
      const a = log.runAudited([auditEntry()], async () => {
        await repo.exclusive("payout", async () => undefined);
        aFirstDone();
        await gate;
        await repo.exclusive("payout", async () => undefined);
        return "a";
      });
      await aFirst;
      const b = log.runAudited([auditEntry()], async () =>
        repo.exclusive("payout", async () => "b"),
      );
      await new Promise((r) => setTimeout(r, 300));
      gateA();
      const r = await Promise.race([
        Promise.all([a, b]).then(() => "ok"),
        new Promise((res) => setTimeout(() => res("hang"), 3000)),
      ]);
      expect(r).toBe("ok");
    }, 10000);

    it("环境事务里 exclusive 的 fn 内再拿同 key（#3267）：直接执行，不挂死", async () => {
      const r = await Promise.race([
        log.runAudited([auditEntry()], async () =>
          repo.exclusive("payout", async () =>
            repo.exclusive("payout", async () => "nested"),
          ),
        ),
        new Promise((res) => setTimeout(() => res("hang"), 3000)),
      ]);
      expect(r).toBe("nested");
    }, 10000);

    it("环境事务里的 exclusive 在另一条连接占住同一把锁时一直阻塞，锁释放后完成（#3267）", async () => {
      // 确定性占锁（写法照 claimJob 的 #479 用例）：另开一条连接拿
      // EXCLUSIVE_LOCK_NAMESPACE + hashtext("labors:payout") 的双 int
      // 事务级锁——锁键与实现逐字一致，实现换了键这条就变红。
      const holder = await pool.connect();
      let released = false;
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
          EXCLUSIVE_LOCK_NAMESPACE,
          "labors:payout",
        ]);

        let settled = false;
        const pending = log
          .runAudited(
            (workerId) => [
              auditEntry({ subject: { type: "user", id: workerId } }),
            ],
            async () => {
              await repo.exclusive("payout", async () => {
                await writeBusinessRow("n-exclusive-blocked");
              });
              return "worker-1";
            },
          )
          .finally(() => {
            settled = true;
          });
        // 不同 key 的锁键不同，不被这把锁挡住：证明挡人的正是这一把锁
        await log.runAudited(
          (workerId) => [
            auditEntry({ subject: { type: "user", id: workerId } }),
          ],
          async () => {
            await repo.exclusive("advance", async () => {
              await writeBusinessRow("n-advance-not-blocked");
            });
            return "worker-2";
          },
        );
        expect(await notificationCount("n-advance-not-blocked")).toBe(1);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(settled).toBe(false);

        await holder.query("ROLLBACK");
        released = true;
        await pending;
        // 锁释放后完成：业务写与审计一起提交（后到者等待、不报错）
        expect(await notificationCount("n-exclusive-blocked")).toBe(1);
        expect(await auditCount("identity.approve")).toBe(2);
      } finally {
        if (!released) {
          await holder.query("ROLLBACK").catch(() => {});
        }
        holder.release();
      }
    });

    it("两个 runAudited 交错（A 开事务即让出、B 提交后 A 再写）：A 恢复后写回自己的事务，两组四个 xmin 互不相同", async () => {
      const workerA = await repo.createUser({ phone: "+64211100005", role: "worker" });
      const workerB = await repo.createUser({ phone: "+64211100006", role: "worker" });
      // 两个闸门：A 开事务即让出通知 B 开始；B 完整提交后放行 A 继续写
      let bMayStart = () => {};
      const startedA = new Promise<void>((resolve) => {
        bMayStart = resolve;
      });
      let resumeA = () => {};
      const bCommitted = new Promise<void>((resolve) => {
        resumeA = resolve;
      });

      const runA = log.runAudited(banEntries, async () => {
        bMayStart();
        await bCommitted;
        // B 提交之后再写：AsyncLocalStorage 下仍落回 A 自己的事务；
        // 换成模块全局变量，这里会落进 B 的（已提交的）执行器而变红
        await banOf(workerA.id);
        return workerA.id;
      });
      const runB = log.runAudited(banEntries, async () => {
        await startedA;
        await banOf(workerB.id);
        return workerB.id;
      });

      await expect(runB).resolves.toBe(workerB.id);
      resumeA();
      await expect(runA).resolves.toBe(workerA.id);

      expect(await banEventCount(workerA.id)).toBe(1);
      expect(await banEventCount(workerB.id)).toBe(1);
      expect(await auditCount("worker.ban")).toBe(2);
      // 两组写各自落在两笔互不相干的事务里：四个 xmin 全都不同（Ban 行
      // 在 savepoint 里写，xmin 是各自外层事务的子事务 xid；审计行在外层
      // 写，xmin 是各自外层事务的 txid——组内「同事务提交 / 回滚」由
      // 上面的四则用例和下面的交错回滚用例证明，savepoint 子事务语义
      // 下组内 xmin 不可能相等，不能拿它当相等断言）
      const xmins = [
        await banEventXmin(workerA.id),
        await banEventXmin(workerB.id),
        await auditXminOfSubject(workerA.id),
        await auditXminOfSubject(workerB.id),
      ];
      expect(new Set(xmins).size).toBe(4);
    });

    it("两个 runAudited 交错（A 在 B 的事务未提交时写）、A 的审计插入失败回滚：A 的 Ban 行不留下，B 的审计行与 Ban 行仍在", async () => {
      const workerA = await repo.createUser({ phone: "+64211100007", role: "worker" });
      const workerB = await repo.createUser({ phone: "+64211100008", role: "worker" });
      let bMayStart = () => {};
      const startedA = new Promise<void>((resolve) => {
        bMayStart = resolve;
      });
      // A 在 B 的事务还开着时写（B 已进 fn、未提交）：换成「进出时保存 /
      // 恢复」的模块全局变量，A 的 Ban 行会落进 B 的事务、随 B 提交而变红
      let aMayWrite = () => {};
      const bInside = new Promise<void>((resolve) => {
        aMayWrite = resolve;
      });
      let bMayWrite = () => {};
      const aWrote = new Promise<void>((resolve) => {
        bMayWrite = resolve;
      });

      const runA = log.runAudited(
        [
          auditEntry({
            action: "not.an.action" as AuditAction,
            subject: { type: "user", id: workerA.id },
          }),
        ],
        async () => {
          bMayStart();
          await bInside;
          await banOf(workerA.id);
          bMayWrite();
          return workerA.id;
        },
      );
      let txidOfB = "";
      const runB = log.runAudited(banEntries, async () => {
        await startedA;
        aMayWrite();
        await aWrote;
        await banOf(workerB.id);
        const { rows } = await currentAmbientTx()!.execute<{ x: string }>(
          "select txid_current()::text as x",
        );
        txidOfB = rows[0]!.x;
        return workerB.id;
      });

      await expect(runA).rejects.toThrow(AuditEntryInvalidError);
      await expect(runB).resolves.toBe(workerB.id);

      // A：业务写已被审计失败连带回滚
      expect(await banEventCount(workerA.id)).toBe(0);
      expect(await auditCountOfSubject(workerA.id)).toBe(0);
      // B：不受 A 回滚影响，Ban 行与审计行都在；审计行的 xmin 就是 B
      // 自己环境事务的 txid，不是 A 的事务
      expect(await banEventCount(workerB.id)).toBe(1);
      expect(await auditCountOfSubject(workerB.id)).toBe(1);
      expect(await auditXminOfSubject(workerB.id)).toBe(txidOfB);
    });

    // ---- NOTIFY（#3174）：环境事务里 Repository 发的 pg_notify 改在
    // 事务里发（提交才投递、回滚不投递）。----
    /** 同上面 #1107 / #2191 的 describe：另开一条连接 LISTEN，收集 payload。 */
    async function startListening(): Promise<{
      jobIds: string[];
      stop: () => Promise<void>;
    }> {
      const client = new Client({ connectionString: pgTestUrl() });
      const jobIds: string[] = [];
      client.on("error", () => {});
      await client.connect();
      await client.query(`LISTEN ${JOB_OPENED_CHANNEL}`);
      client.on("notification", (message) => {
        if (message.channel === JOB_OPENED_CHANNEL) {
          jobIds.push(message.payload ?? "");
        }
      });
      return { jobIds, stop: () => client.end() };
    }

    it("runAudited 里 claimJob 提交：pg_notify 在事务里发、提交后投递", async () => {
      const listener = await startListening();
      try {
        const job = await repo.saveJob(openJob("环境事务 Grab 通知"));
        await log.runAudited(() => [], async () => {
          expect(await repo.claimJob(job.id, "worker-1", GRAB_AT)).toBeDefined();
          return job.id;
        });
        await vi.waitFor(() => expect(listener.jobIds).toEqual([job.id]));
      } finally {
        await listener.stop();
      }
    });

    it("runAudited 里 claimJob 回滚（非法动作码）：pg_notify 不投递，对照组提交时收到", async () => {
      const listener = await startListening();
      try {
        const rolledBack = await repo.saveJob(openJob("环境事务 Grab 回滚不通知"));
        await expect(
          log.runAudited(
            [auditEntry({ action: "not.an.action" as AuditAction })],
            async () => {
              await repo.claimJob(rolledBack.id, "worker-1", GRAB_AT);
              return rolledBack.id;
            },
          ),
        ).rejects.toThrow(AuditEntryInvalidError);
        // 整个环境事务回滚：Job 回到 open、没有 Assignment 留下
        expect((await repo.getJob(rolledBack.id))?.status).toBe("open");
        expect(
          (await repo.listAssignments()).filter(
            (a) => a.jobId === rolledBack.id,
          ),
        ).toHaveLength(0);
        // 事务里发的 pg_notify 随回滚被 PG 丢弃
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(listener.jobIds).toEqual([]);
        // 对照组：正常提交的 claimJob 照常投递
        const committed = await repo.saveJob(openJob("环境事务 Grab 对照"));
        await log.runAudited(() => [], async () => {
          expect(
            await repo.claimJob(committed.id, "worker-2", GRAB_AT),
          ).toBeDefined();
          return committed.id;
        });
        await vi.waitFor(() =>
          expect(listener.jobIds).toEqual([committed.id]),
        );
      } finally {
        await listener.stop();
      }
    });
  });

  // 合约里的 [from, to) 用例在 PG 上锁不住边界：now() 精度是微秒，读回的
  // occurredAt 被 JS Date 截到毫秒，拿它当 from/to 时严格与非严格比较
  // 结果一样。这里用原生 SQL 写入毫秒对齐的 occurred_at，让恰好等于
  // from 的行必须在、恰好等于 to 的行必须不在（#3098 review）。
  it("PostgresAuditLog 时间区间 [from, to)：恰好等于 from 的行在结果里，恰好等于 to 的行不在", async () => {
    await truncateAll(pool);
    for (const [at, reason] of [
      ["2026-03-01T09:00:00.000Z", "t0"],
      ["2026-03-01T09:00:01.000Z", "t1"],
      ["2026-03-01T09:00:02.000Z", "t2"],
    ]) {
      await pool.query(
        `INSERT INTO audit_log (id, occurred_at, actor_kind, actor_user_id, action, reason)
         VALUES (gen_random_uuid(), $1, 'system', NULL, 'payout.run', $2)`,
        [at, reason],
      );
    }
    const result = await new PostgresAuditLog(pool).list(
      {
        from: new Date("2026-03-01T09:00:01.000Z"),
        to: new Date("2026-03-01T09:00:02.000Z"),
      },
      { page: 1, pageSize: 10 },
    );
    expect(result.total).toBe(1);
    expect(result.rows.map((r) => r.reason)).toEqual(["t1"]);
    expect(result.rows[0].occurredAt.toISOString()).toBe(
      "2026-03-01T09:00:01.000Z",
    );
    await truncateAll(pool);
  });

  // audit_log 只追加（触发器在迁移 0107 / 0122 手写，不进 snapshot，只能
  // 靠用例锁住）：UPDATE 与 DELETE 被行级触发器拒（AUD-014 后全表清空
  // 由 0122 的语句级触发器拒），报错文本都是 audit_log is append-only。
  it("audit_log 只允许插入：改写、移除与全表清空都被拒绝，报错文本 audit_log is append-only", async () => {
    await truncateAll(pool);
    const log = new PostgresAuditLog(pool);
    await log.record([
      {
        actor: { kind: "user", userId: "operator-1" },
        action: "worker.ban",
        subject: { type: "user", id: "worker-1" },
        object: null,
        scopeOrganizationId: null,
        reason: null,
      },
    ]);
    await expect(
      pool.query("UPDATE audit_log SET action = 'worker.unban'"),
    ).rejects.toThrow(/audit_log is append-only/);
    await expect(
      pool.query("DELETE FROM audit_log"),
    ).rejects.toThrow(/audit_log is append-only/);
    // 行级触发器不拦全表清空（AUD-014），由 0122 的语句级触发器挡住
    await expect(pool.query("TRUNCATE audit_log")).rejects.toThrow(
      /audit_log is append-only/,
    );
    // 触发器拒的是整条语句，记录原样保留
    const after = await pool.query(
      "SELECT actor_kind, actor_user_id, action, subject_type, subject_id FROM audit_log",
    );
    expect(after.rows).toEqual([
      {
        actor_kind: "user",
        actor_user_id: "operator-1",
        action: "worker.ban",
        subject_type: "user",
        subject_id: "worker-1",
      },
    ]);
    await truncateAll(pool);
  });

  // fee_rate_schedules 只追加（触发器在迁移 0112 手写，不进 snapshot，
  // 只能靠用例锁住；ADR 0033 决定 3）：UPDATE 与 DELETE 都被拒，报错文本
  // fee_rate_schedules is append-only；追加（含同刻撤销）与 effectiveFeeRates
  // 读取不变；TRUNCATE 不触发行级触发器，清库不受影响。
  it("fee_rate_schedules 只允许插入：改写与移除都被拒绝，报错文本 fee_rate_schedules is append-only", async () => {
    await truncateAll(pool);
    const repo = new PostgresRepository(pool);
    // 本表跨轮次留在共享测试库（truncateAll 不清，触发器也不许按行删）：
    // 生效时刻取本次运行唯一的远期时刻（毫秒级不撞残留行），下面按
    // effectiveFeeRates 挑胜者的断言才不会被残留行干扰。
    const effectiveFrom = new Date(Date.UTC(2100, 0, 1) + Date.now());
    const appended = await repo.appendFeeRateSchedule({
      effectiveFrom,
      rates: {
        serviceFee: { bps: 100, fixed: 5 },
        paymentFee: { bps: 200, fixed: 6 },
      },
      createdBy: "operator-1",
      createdAt: new Date(effectiveFrom.getTime() - 86_400_000),
    });
    // 追加的行与迁移写的 initial 行都改不动、删不掉
    for (const id of [appended.id, "initial"]) {
      await expect(
        pool.query(
          "UPDATE fee_rate_schedules SET service_fee_bps = 1 WHERE id = $1",
          [id],
        ),
      ).rejects.toThrow(/fee_rate_schedules is append-only/);
      await expect(
        pool.query("DELETE FROM fee_rate_schedules WHERE id = $1", [id]),
      ).rejects.toThrow(/fee_rate_schedules is append-only/);
    }
    // 触发器拒的是整条语句，行原样保留，生效费率照常取追加的一条
    const schedules = await repo.listFeeRateSchedules();
    expect(schedules.find((schedule) => schedule.id === appended.id)).toEqual(
      appended,
    );
    expect(schedules[0]).toMatchObject({ id: "initial" });
    expect(effectiveFeeRates(schedules, new Date(effectiveFrom.getTime() + 1))).toEqual(
      {
        serviceFee: { bps: 100, fixed: 5 },
        paymentFee: { bps: 200, fixed: 6 },
      },
    );

    // 同刻追加新行（撤销语义）：INSERT 不受影响，生效值取后录的一条
    const revoked = await repo.appendFeeRateSchedule({
      effectiveFrom: appended.effectiveFrom,
      rates: {
        serviceFee: { bps: 300, fixed: 7 },
        paymentFee: { bps: 400, fixed: 8 },
      },
      createdAt: new Date(appended.createdAt.getTime() + 1),
    });
    const reread = await repo.listFeeRateSchedules();
    expect(
      reread.find((schedule) => schedule.id === revoked.id),
    ).toBeDefined();
    expect(effectiveFeeRates(reread, new Date(effectiveFrom.getTime() + 1))).toEqual({
      serviceFee: { bps: 300, fixed: 7 },
      paymentFee: { bps: 400, fixed: 8 },
    });

    // 清库不走行级触发器：TRUNCATE 在事务里可执行，ROLLBACK 还原行。
    // 必须用同一条连接：pool.query 每次可能拿到不同连接，TRUNCATE 落到
    // 事务外会自动提交，把共享库的整张表（含 initial）真清掉。
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("TRUNCATE fee_rate_schedules");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    const after = await repo.listFeeRateSchedules();
    expect(
      after.find((schedule) => schedule.id === appended.id),
    ).toBeDefined();
    expect(
      after.find((schedule) => schedule.id === revoked.id),
    ).toBeDefined();
    // 本表不进 truncateAll，清其余表照常执行
    await truncateAll(pool);
  });

  // CHECK 兜底直接 SQL 的写入（core 校验挡适配器路径，CHECK 挡绕过
  // core 的路径，#216 口径）。
  it("audit_log 的 CHECK：system 带操作人、user 缺操作人、数据主体缺半边、类型不在清单都插不进去", async () => {
    await truncateAll(pool);
    const insert = (sql: string) =>
      pool.query(
        `INSERT INTO audit_log (id, actor_kind, actor_user_id, action, subject_type, subject_id)
         VALUES ${sql}`,
      );
    const systemRow = "(gen_random_uuid(), 'system', NULL, 'payout.run', NULL, NULL)";
    // 合法基线：system 不带操作人、不带数据主体，插得进去
    await insert(systemRow);
    // system 带操作人（AC：actor_kind=system 却带 actor_user_id 的行插不进去）
    await expect(
      insert("(gen_random_uuid(), 'system', 'u1', 'payout.run', NULL, NULL)"),
    ).rejects.toThrow(/audit_log_actor_check/);
    // user 缺操作人
    await expect(
      insert("(gen_random_uuid(), 'user', NULL, 'payout.run', NULL, NULL)"),
    ).rejects.toThrow(/audit_log_actor_check/);
    // actor_kind 只认 user / system（这行同时违反两个 actor CHECK，
    // PG 只报其中一个，断言并集）
    await expect(
      insert("(gen_random_uuid(), 'robot', NULL, 'payout.run', NULL, NULL)"),
    ).rejects.toThrow(/audit_log_actor_(kind_)?check/);
    // 数据主体只带 type 不带 id（同空或同不空）
    await expect(
      insert(
        "(gen_random_uuid(), 'system', NULL, 'payout.run', 'user', NULL)",
      ),
    ).rejects.toThrow(/audit_log_subject_check/);
    // 只带 id 不带 type 同样被拒
    await expect(
      insert(
        "(gen_random_uuid(), 'system', NULL, 'payout.run', NULL, 'u1')",
      ),
    ).rejects.toThrow(/audit_log_subject_check/);
    // subject_type 只认 user / organization
    await expect(
      insert(
        "(gen_random_uuid(), 'system', NULL, 'payout.run', 'job', 'job-1')",
      ),
    ).rejects.toThrow(/audit_log_subject_type_check/);
    // 合法基线那一条还在
    expect(
      (await pool.query("SELECT count(*)::int AS n FROM audit_log")).rows[0].n,
    ).toBe(1);
    await truncateAll(pool);
  });
});

// dev-expire-ban.ts（#2073）的 PG 用例：让指定 Worker 当前这条带未来到期日
// 的 Ban 立刻到期。对只追加的 worker_ban_events（触发器在迁移 0073）做
// 「读最后一条、判断、追加」，触发器、事务与 advisory lock 的行为只有真实
// PostgreSQL 对得上。夹具直接用 SQL 建 Worker 与 Ban 事件（不走
// repo.banWorker：命令层会拒绝「已被 Ban 再 Ban」，夹具要能摆出 CLI 要求的
// 「最新一条是带未来到期日的 ban」形状）。连测试库的用例只能放在本文件
// （pg-test-isolation.test.ts 的守卫，#129）；CLI 的输出与退出码在
// scripts/dev-expire-ban.test.ts 与 dev-expire-ban-cli.test.ts。
describePg("dev-expire-ban：让指定 Worker 的 Ban 到期（PG，#2073）", () => {
  let pool: Pool;

  const NOW = new Date("2026-12-18T10:00:00.000Z");
  const HOUR = 3_600_000;
  /** 夹具 Worker（号段不与 e2e / 种子共用；truncateAll 每例清库）。 */
  const WORKER_A = { id: "expire-ban-worker-a", phone: "+64219990001" };
  const WORKER_B = { id: "expire-ban-worker-b", phone: "+64219990002" };
  const REQUESTER = { id: "expire-ban-requester", phone: "+64219990003" };
  const OPERATOR_ID = "expire-ban-operator";
  const REASON_A = "Repeated no-shows #2073";

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  /** 建账号（最小列：id、phone、role、created_at；seq 等列有默认值）。 */
  async function seedUser(
    account: { id: string; phone: string },
    role: "worker" | "requester" = "worker",
  ): Promise<void> {
    await pool.query(
      "insert into users (id, phone, role, created_at) values ($1, $2, $3, $4)",
      [account.id, account.phone, role, new Date(NOW.getTime() - 86_400_000)],
    );
  }

  /** 追加一条 ban / unban 事件，返回 seq。 */
  async function seedBanEvent(input: {
    workerId: string;
    action?: "ban" | "unban";
    reason?: string;
    expiresAt?: Date | null;
    at: Date;
  }): Promise<number> {
    const row = await pool.query<{ seq: string }>(
      "insert into worker_ban_events (worker_id, action, operator_id, reason, expires_at, at) values ($1, $2, $3, $4, $5, $6) returning seq",
      [
        input.workerId,
        input.action ?? "ban",
        OPERATOR_ID,
        input.reason ?? REASON_A,
        input.expiresAt ?? null,
        input.at,
      ],
    );
    return Number(row.rows[0]!.seq);
  }

  /** 读回该 Worker 的全部事件（按 seq 升序），形状同 activeBanFromEvents 入参。 */
  async function eventsOf(workerId: string): Promise<WorkerBanEvent[]> {
    const rows = await pool.query<{
      seq: string;
      action: string;
      operator_id: string;
      reason: string;
      expires_at: Date | null;
      at: Date;
    }>(
      "select seq, action, operator_id, reason, expires_at, at from worker_ban_events where worker_id = $1 order by seq",
      [workerId],
    );
    return rows.rows.map((row) => ({
      seq: Number(row.seq),
      workerId,
      action: row.action as WorkerBanEvent["action"],
      operatorId: row.operator_id,
      reason: row.reason,
      expiresAt: row.expires_at === null ? null : new Date(row.expires_at),
      at: new Date(row.at),
    }));
  }

  async function eventCount(workerId: string): Promise<number> {
    const row = await pool.query<{ n: number }>(
      "select count(*)::int as n from worker_ban_events where worker_id = $1",
      [workerId],
    );
    return row.rows[0]!.n;
  }

  describe("成功：只追加一条已到期的事件", () => {
    it("最新一条是带未来到期日的 ban：追加 expires_at 已过去的事件，旧事件一字不动，状态变成未 Ban", async () => {
      await seedUser(WORKER_A);
      const firstSeq = await seedBanEvent({
        workerId: WORKER_A.id,
        expiresAt: new Date(NOW.getTime() + HOUR),
        at: new Date(NOW.getTime() - HOUR),
      });

      const result = await expireLatestBan(pool, WORKER_A.phone, NOW);

      expect(result).toEqual({ ok: true, seq: firstSeq + 1 });
      const events = await eventsOf(WORKER_A.id);
      expect(events).toHaveLength(2);
      // 旧事件不动（只追加，GLOSSARY「Ban」的审计记录）。
      expect(events[0]).toEqual({
        seq: firstSeq,
        workerId: WORKER_A.id,
        action: "ban",
        operatorId: OPERATOR_ID,
        reason: REASON_A,
        expiresAt: new Date(NOW.getTime() + HOUR),
        at: new Date(NOW.getTime() - HOUR),
      });
      // 新事件照抄 worker / operator / reason，expires_at = now - 1 秒。
      expect(events[1]).toEqual({
        seq: firstSeq + 1,
        workerId: WORKER_A.id,
        action: "ban",
        operatorId: OPERATOR_ID,
        reason: REASON_A,
        expiresAt: new Date(NOW.getTime() - 1000),
        at: NOW,
      });
      // 到期后按当前时刻判定：不再有生效中的 Ban（Worker 能重新 Grab）。
      expect(activeBanFromEvents(events, NOW)).toBeNull();
    });

    it("只碰指定的 Worker：另一个 Worker 的 Ban 不受影响", async () => {
      await seedUser(WORKER_A);
      await seedUser(WORKER_B);
      const expiresB = new Date(NOW.getTime() + 2 * HOUR);
      await seedBanEvent({
        workerId: WORKER_A.id,
        expiresAt: new Date(NOW.getTime() + HOUR),
        at: new Date(NOW.getTime() - HOUR),
      });
      await seedBanEvent({
        workerId: WORKER_B.id,
        reason: "Other worker reason",
        expiresAt: expiresB,
        at: new Date(NOW.getTime() - HOUR),
      });

      const result = await expireLatestBan(pool, WORKER_A.phone, NOW);

      expect(result).toEqual({ ok: true, seq: expect.any(Number) });
      const eventsB = await eventsOf(WORKER_B.id);
      expect(eventsB).toHaveLength(1);
      expect(eventsB[0]!.reason).toBe("Other worker reason");
      const banB = activeBanFromEvents(eventsB, NOW);
      expect(banB).not.toBeNull();
      expect(banB!.expiresAt).toEqual(expiresB);
    });
  });

  // #2207 代理验收补充：与命令层（banWorker / unbanWorker）用同一把
  // advisory lock，「读最后一条 → 判断 → 追加」不被插进来。另一个连接先
  // 拿住锁并在锁内追加 unban：expireLatestBan 必须等锁释放后再读，读到
  // unban 就拒；不拿锁的实现会读到旧的 ban 并追加
  it("命令层持有同一把锁时排队：锁内追加的 unban 提交后才读，返回 no_active_expiring_ban、不追加", async () => {
    await seedUser(WORKER_A);
    await seedBanEvent({
      workerId: WORKER_A.id,
      expiresAt: new Date(NOW.getTime() + HOUR),
      at: new Date(NOW.getTime() - HOUR),
    });
    const holder = await pool.connect();
    let released = false;
    try {
      await holder.query("BEGIN");
      // 命名空间与实现的 WORKER_BAN_LOCK_NAMESPACE（"BANW"）一致
      await holder.query(
        "SELECT pg_advisory_xact_lock($1::int, hashtext($2))",
        [0x4241_4e57, WORKER_A.id],
      );
      await holder.query(
        "INSERT INTO worker_ban_events (worker_id, action, operator_id, reason, expires_at, at) VALUES ($1, 'unban', $2, 'Lifted early', NULL, $3)",
        [WORKER_A.id, OPERATOR_ID, NOW],
      );
      let settled = false;
      const pending = expireLatestBan(pool, WORKER_A.phone, NOW).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      await holder.query("COMMIT");
      released = true;

      expect(await pending).toEqual({
        ok: false,
        reason: "no_active_expiring_ban",
      });
      const events = await eventsOf(WORKER_A.id);
      expect(events.map((e) => e.action)).toEqual(["ban", "unban"]);
    } finally {
      if (!released) await holder.query("ROLLBACK").catch(() => {});
      holder.release();
    }
  });

  describe("失败：最新事件不是带未来到期日的 ban，报错且不写库", () => {
    it.each([
      {
        // 命令层写的 unban 不带 expires_at，这里故意带上未来的到期日：
        // 「action 不是 ban」这条检查必须单独挡住这一形状，去掉它（只看
        // expires_at）这条用例要变红。
        name: "最新事件是 unban（带了未来的到期日也拒）",
        seed: () =>
          seedBanEvent({
            workerId: WORKER_A.id,
            action: "unban",
            expiresAt: new Date(NOW.getTime() + HOUR),
            at: NOW,
          }),
      },
      {
        name: "最新事件是不带到期日的 ban",
        seed: () =>
          seedBanEvent({ workerId: WORKER_A.id, expiresAt: null, at: NOW }),
      },
      {
        name: "最新事件的 ban 已经到期",
        seed: () =>
          seedBanEvent({
            workerId: WORKER_A.id,
            expiresAt: new Date(NOW.getTime() - HOUR),
            at: new Date(NOW.getTime() - 2 * HOUR),
          }),
      },
    ])("$name：返回 no_active_expiring_ban，事件条数不变", async ({ seed }) => {
      await seedUser(WORKER_A);
      await seedBanEvent({
        workerId: WORKER_A.id,
        expiresAt: new Date(NOW.getTime() + HOUR),
        at: new Date(NOW.getTime() - HOUR),
      });
      await seed();

      const result = await expireLatestBan(pool, WORKER_A.phone, NOW);

      expect(result).toEqual({ ok: false, reason: "no_active_expiring_ban" });
      expect(await eventCount(WORKER_A.id)).toBe(2);
      // 最后一条还是夹具里那条（CLI 没有追加自己的事件）。
      const events = await eventsOf(WORKER_A.id);
      expect(events.at(-1)!.reason).toBe(REASON_A);
    });
  });

  describe("失败：查不到 Worker，报错且不写库", () => {
    it("手机号未注册：返回 no_worker，不写事件", async () => {
      await seedUser(WORKER_A);

      await seedBanEvent({
        workerId: WORKER_A.id,
        expiresAt: new Date(NOW.getTime() + HOUR),
        at: new Date(NOW.getTime() - HOUR),
      });

      const result = await expireLatestBan(pool, "+64219999999", NOW);

      expect(result).toEqual({ ok: false, reason: "no_worker" });
      // 查全表（#2207 代理验收补充）：库里有一条可到期的 Ban，也不能被动
      const rows = await pool.query(
        "select count(*)::int as n from worker_ban_events",
      );
      expect(rows.rows[0]!.n).toBe(1);
    });

    it("手机号是 Requester：返回 no_worker，不写库（Ban 只针对 Worker）", async () => {
      await seedUser(REQUESTER, "requester");

      const result = await expireLatestBan(pool, REQUESTER.phone, NOW);

      expect(result).toEqual({ ok: false, reason: "no_worker" });
      const rows = await pool.query(
        "select count(*)::int as n from worker_ban_events",
      );
      expect(rows.rows[0]!.n).toBe(0);
    });
  });

  describe("expireLatestBan × 恶意输入用例集", () => {
    beforeEach(async () => {
      // 库里有可到期的 Ban：恶意输入也一条不动。
      await seedUser(WORKER_A);
      await seedBanEvent({
        workerId: WORKER_A.id,
        expiresAt: new Date(NOW.getTime() + HOUR),
        at: new Date(NOW.getTime() - HOUR),
      });
    });

    // 每个类别一个 it.each：一律 invalid_phone，不查库、不写事件。
    it.each(controlChars)(
      "$label：返回 invalid_phone，不写库",
      async ({ value }) => {
        const result = await expireLatestBan(pool, value, NOW);

        expect(result).toEqual({ ok: false, reason: "invalid_phone" });
        expect(await eventCount(WORKER_A.id)).toBe(1);
      },
    );

    it.each(slashBackslash)(
      "$label：返回 invalid_phone，不写库",
      async ({ value }) => {
        const result = await expireLatestBan(pool, value, NOW);

        expect(result).toEqual({ ok: false, reason: "invalid_phone" });
        expect(await eventCount(WORKER_A.id)).toBe(1);
      },
    );

    it.each(protocolAndAt)(
      "$label：返回 invalid_phone，不写库",
      async ({ value }) => {
        const result = await expireLatestBan(pool, value, NOW);

        expect(result).toEqual({ ok: false, reason: "invalid_phone" });
        expect(await eventCount(WORKER_A.id)).toBe(1);
      },
    );

    // 票面点名的全角数字（#2207 代理验收补充）
    it.each(fullWidthDigits)(
      "$label：返回 invalid_phone，不写库",
      async ({ value }) => {
        const result = await expireLatestBan(pool, value, NOW);

        expect(result).toEqual({ ok: false, reason: "invalid_phone" });
        expect(await eventCount(WORKER_A.id)).toBe(1);
      },
    );

    it.each(nonAsciiLookalikes)(
      "$label：返回 invalid_phone，不写库",
      async ({ value }) => {
        const result = await expireLatestBan(pool, value, NOW);

        expect(result).toEqual({ ok: false, reason: "invalid_phone" });
        expect(await eventCount(WORKER_A.id)).toBe(1);
      },
    );

    it.each(emptyAndLong)(
      "$label：返回 invalid_phone，不写库",
      async ({ value }) => {
        const result = await expireLatestBan(pool, value, NOW);

        expect(result).toEqual({ ok: false, reason: "invalid_phone" });
        expect(await eventCount(WORKER_A.id)).toBe(1);
      },
    );

    it.each(nonStrings)(
      "$label：返回 invalid_phone，不抛错，不写库",
      async ({ value }) => {
        const result = await expireLatestBan(pool, value, NOW);

        expect(result).toEqual({ ok: false, reason: "invalid_phone" });
        expect(await eventCount(WORKER_A.id)).toBe(1);
      },
    );
  });
});

// listAutoGrabsSince 给每天上限与两单间隔的核对用（#1997，#1998 接进
// 调度规则），#1101：列表查询的查库次数必须是常数，不是对全表逐条查。
describePg("listAutoGrabsSince 查库次数（PG 专属，#1997）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  it("查库次数是常数，不随 Assignment 数量增长", async () => {
    // 造 3 条自动成交（同 Worker 时间窗错开，避开重叠拦截）
    const windows: Array<[number, number]> = [
      [9, 10],
      [11, 12],
      [13, 14],
    ];
    for (const [start, end] of windows) {
      const job = await repo.saveJob({
        requesterId: "requester-1",
        title: `自动单 ${start}`,
        description: { text: "d", lang: "en" },
        price: 10_000,
        timeWindow: {
          start: new Date(`2026-01-05T${String(start).padStart(2, "0")}:00:00.000Z`),
          end: new Date(`2026-01-05T${String(end).padStart(2, "0")}:00:00.000Z`),
        },
        status: "open",
        publishedAt: new Date("2026-01-01T08:00:00.000Z"),
      });
      const claimed = await repo.claimJob(job.id, "worker-1", new Date("2026-01-05T08:30:00.000Z"), undefined, undefined, { auto: true });
      expect(claimed?.autoGrabbedAt).toEqual(new Date("2026-01-05T08:30:00.000Z"));
    }
    const query = vi.spyOn(pool, "query");
    try {
      const grabs = await repo.listAutoGrabsSince(new Date("2026-01-01T00:00:00.000Z"));
      expect(grabs).toHaveLength(3);
      // 一条 WHERE auto_grabbed_at >= since 查询拿全部，不随数据量增长
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });
});

// No-show 规则（#2546）每轮各调一次 listOverdueGrabbedAssignments 与
// listUnresolvedNoShows，#1101：查库次数是常数，不随 Job / Assignment 数增长。
describePg("No-show 查询的查库次数（PG 专属，#2546）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  /** 造 count 张 grabbed 的 Job（每张不同 Worker），偶数下标判成 No-show。 */
  async function seed(from: number, count: number): Promise<void> {
    for (let n = from; n < from + count; n += 1) {
      const job = await repo.saveJob({
        requesterId: "requester-1",
        title: `Job ${n}`,
        description: { text: "d", lang: "en" },
        price: 10_000,
        timeWindow: {
          start: new Date("2026-01-05T09:00:00.000Z"),
          end: new Date("2026-01-05T12:00:00.000Z"),
        },
        status: "open",
        publishedAt: new Date("2026-01-01T08:00:00.000Z"),
      });
      const claimed = await repo.claimJob(job.id, `worker-${n}`, new Date("2026-01-05T08:30:00.000Z"));
      if (claimed === undefined) throw new Error(`claim ${n} 失败`);
      if (n % 2 === 0) {
        const written = await repo.transitionAssignment(
          { ...claimed, status: "withdrawn", noShowAt: new Date("2026-01-05T09:30:00.000Z") },
          { status: "grabbed", rejections: 0, variations: 0, variationPending: false, disputed: false },
        );
        if (written === undefined) throw new Error(`No-show ${n} 没写成`);
      }
    }
  }

  async function countQueries(run: () => Promise<unknown[]>, expectedRows: number) {
    const query = vi.spyOn(pool, "query");
    try {
      expect(await run()).toHaveLength(expectedRows);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  }

  it("两条查询各一次查库，Job / Assignment 从 2 条增到 8 条仍是一次", async () => {
    const now = new Date("2026-01-05T10:00:00.000Z");
    await seed(0, 2);
    await countQueries(() => repo.listOverdueGrabbedAssignments(now), 1);
    await countQueries(() => repo.listUnresolvedNoShows(), 1);

    await seed(2, 6);
    await countQueries(() => repo.listOverdueGrabbedAssignments(now), 4);
    await countQueries(() => repo.listUnresolvedNoShows(), 4);
  });
});

// photos 路由（#3543）按 ref 反查 Assignment 的 PG 专属部分：一条 SQL
// 匹配五处引用、只回一行；ref 形状不合法时端口守卫直接返回，不查库
//（契约用例只断言返回 undefined，「不查库」由这里的 pool.query 计数锁住）。
describePg("findAssignmentByPhotoRef 查库次数（PG 专属，#3543）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  it("命中是一条查询；查不到也是一条；形状不合法的 ref 不查库", async () => {
    // 造一条带 evidence.photoRefs 的 Assignment（ref 用合法 UUID：
    // 端口守卫与路由同一份 isValidPhotoRef）。
    const job = await repo.saveJob({
      requesterId: "requester-1",
      title: "照片反查",
      description: { text: "d", lang: "en" },
      price: 10_000,
      timeWindow: {
        start: new Date("2026-01-05T09:00:00.000Z"),
        end: new Date("2026-01-05T12:00:00.000Z"),
      },
      status: "open",
      publishedAt: new Date("2026-01-01T08:00:00.000Z"),
    });
    const claimed = await repo.claimJob(
      job.id,
      "worker-1",
      new Date("2026-01-05T08:30:00.000Z"),
    );
    if (claimed === undefined) throw new Error("claim 失败");
    const ref = "3f2504e0-4f89-11d3-9a0c-0305e82c3303";
    const submitted = {
      ...claimed,
      status: "evidenceSubmitted" as const,
      evidence: {
        photoRefs: [ref],
        note: { text: "all done", lang: "en" },
        submittedAt: new Date("2026-01-05T11:40:00.000Z"),
      },
    };
    expect(
      await repo.transitionAssignment(submitted, {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      }),
    ).toEqual(submitted);

    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.findAssignmentByPhotoRef(ref)).toEqual(submitted);
      expect(query).toHaveBeenCalledTimes(1);
      // 查不到：格式合法但没人引用，仍只查一次。
      expect(
        await repo.findAssignmentByPhotoRef(
          "3f2504e0-4f89-11d3-9a0c-0305e82c3306",
        ),
      ).toBeUndefined();
      expect(query).toHaveBeenCalledTimes(2);
      // 形状不合法：守卫直接返回，一次查询都不加。
      for (const bad of ["\u0000photo", "photo/1", "photo／1", "", "x".repeat(300)]) {
        expect(await repo.findAssignmentByPhotoRef(bad)).toBeUndefined();
      }
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      query.mockRestore();
    }
  });
});

// getReliabilities（#3544）改走的按工人批量读取的 PG 专属部分：一条 SQL
// 查出全部请求工人的行；workerIds 为空、形状全不合法时端口守卫直接返回，
// 不查库（契约用例只断言返回 []，「不查库」由这里的 pool.query 计数锁住）。
describePg("listAssignmentsForWorkers 查库次数（PG 专属，#3544）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  it("两个工人是一条查询；空数组与形状全不合法不查库；混合时仍是一条", async () => {
    const window1 = {
      start: new Date("2026-01-05T09:00:00.000Z"),
      end: new Date("2026-01-05T12:00:00.000Z"),
    };
    const job1 = await repo.saveJob({
      requesterId: "requester-1",
      title: "批量读工人一",
      description: { text: "d", lang: "en" },
      price: 10_000,
      timeWindow: window1,
      status: "open",
      publishedAt: new Date("2026-01-01T08:00:00.000Z"),
    });
    const claimed1 = await repo.claimJob(
      job1.id,
      "worker-1",
      new Date("2026-01-05T08:30:00.000Z"),
    );
    if (claimed1 === undefined) throw new Error("claim 失败");
    const job2 = await repo.saveJob({
      requesterId: "requester-1",
      title: "批量读工人二",
      description: { text: "d", lang: "en" },
      price: 10_000,
      timeWindow: {
        start: new Date("2026-01-06T09:00:00.000Z"),
        end: new Date("2026-01-06T12:00:00.000Z"),
      },
      status: "open",
      publishedAt: new Date("2026-01-01T08:00:00.000Z"),
    });
    const claimed2 = await repo.claimJob(
      job2.id,
      "worker-2",
      new Date("2026-01-06T08:30:00.000Z"),
    );
    if (claimed2 === undefined) throw new Error("claim 失败");

    const query = vi.spyOn(pool, "query");
    try {
      expect(
        await repo.listAssignmentsForWorkers(["worker-1", "worker-2"]),
      ).toEqual([claimed1, claimed2]);
      expect(query).toHaveBeenCalledTimes(1);
      // 空数组：不查库，返回 []。
      expect(await repo.listAssignmentsForWorkers([])).toEqual([]);
      expect(query).toHaveBeenCalledTimes(1);
      // 形状全不合法（控制字符、斜杠、全角斜杠、空串、超长串）：不查库。
      for (const bad of [
        ["\u0000worker"],
        ["worker/1"],
        ["worker／1"],
        [""],
        ["x".repeat(129)],
      ]) {
        expect(await repo.listAssignmentsForWorkers(bad)).toEqual([]);
      }
      expect(query).toHaveBeenCalledTimes(1);
      // 混合合法与非法：仍是一条查询，非法的忽略、合法的照常查出。
      expect(
        await repo.listAssignmentsForWorkers([
          "\u0000worker",
          "worker/1",
          "worker-2",
        ]),
      ).toEqual([claimed2]);
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      query.mockRestore();
    }
  });
});

// 网关外退款登记（#1995 拆 2/5）的 PG 专属部分：只追加触发器（手写在
// 迁移 0080，不进 snapshot，只能靠用例锁住）、审计行内容、列表查库次数，
// 以及并发时预检没看到、插入撞唯一约束 / 主键也映射成业务结果。
describePg("网关外退款登记（PG 专属，#2092）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  const AT = new Date("2026-06-02T09:30:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  async function refundEntry(jobId = "job-1") {
    return repo.appendLedgerEntry({
      at: AT,
      from: `SECURED:${jobId}`,
      to: "REQUESTER:requester-1",
      amount: 12_345,
      jobId,
      memo: "Refund Secured Amount",
    });
  }

  function registration(ledgerEntryId: string, refundId = "re_manual_1") {
    return {
      ledgerEntryId,
      jobId: "job-1",
      paymentIntentId: "pi_test_1",
      amount: 12_345,
      refundId,
      reason: "Refunded in Stripe dashboard",
      operatorId: "operator-1",
      at: AT,
    };
  }

  async function registrationRows() {
    const { rows } = await pool.query(
      `SELECT ledger_entry_id, job_id, payment_intent_id, amount, refund_id, reason, operator_id, at
       FROM gateway_refund_registrations ORDER BY refund_id`,
    );
    return rows;
  }

  it("成功时审计表落一行（列逐个对上），gateway_refunds.created_at 等于登记时刻", async () => {
    const entry = await refundEntry();
    expect(await repo.registerExternalRefund(registration(entry.id))).toEqual({ ok: true });
    expect(await registrationRows()).toEqual([
      {
        ledger_entry_id: entry.id,
        job_id: "job-1",
        payment_intent_id: "pi_test_1",
        amount: "12345",
        refund_id: "re_manual_1",
        reason: "Refunded in Stripe dashboard",
        operator_id: "operator-1",
        at: AT,
      },
    ]);
    const { rows } = await pool.query(
      "SELECT reference, created_at FROM gateway_refunds WHERE ledger_entry_id = $1",
      [entry.id],
    );
    expect(rows).toEqual([{ reference: "re_manual_1", created_at: AT }]);
  });

  it("gateway_refund_registrations 只允许插入：改写与移除都被拒绝，行原样保留", async () => {
    const entry = await refundEntry();
    await repo.registerExternalRefund(registration(entry.id));
    const before = await registrationRows();
    expect(before).toHaveLength(1);
    await expect(
      pool.query("UPDATE gateway_refund_registrations SET reason = 'x'"),
    ).rejects.toThrow(/gateway_refund_registrations is append-only/);
    await expect(
      pool.query("DELETE FROM gateway_refund_registrations"),
    ).rejects.toThrow(/gateway_refund_registrations is append-only/);
    expect(await registrationRows()).toEqual(before);
  });

  it("非唯一约束的写库错误（如分录不存在撞外键）走脱敏错误：不带 reason，两表都不写", async () => {
    const secretReason = "secret-reason-text";
    const caught = await repo
      .registerExternalRefund({
        ...registration("ledger-entry-does-not-exist"),
        reason: secretReason,
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error;
    expect(error.name).toBe("RedactedDbError");
    expect(error.message).not.toContain(secretReason);
    expect(error.stack ?? "").not.toContain(secretReason);
    expect(await registrationRows()).toEqual([]);
    const { rows } = await pool.query("SELECT 1 FROM gateway_refunds");
    expect(rows).toEqual([]);
  });

  it("listRegistrableRefundEntries 一条 SQL，不随分录数增长", async () => {
    for (let i = 0; i < 3; i += 1) {
      await refundEntry();
      await refundEntry("job-2");
    }
    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.listRegistrableRefundEntries("job-1")).toHaveLength(3);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });

  /**
   * 另一个连接先插入冲突行但不提交：registerExternalRefund 的预检看不到
   * 它（READ COMMITTED），插入时卡在唯一索引上；确认卡住后提交另一个
   * 连接，插入随之撞唯一约束 / 主键——模拟两个登记并发、都过了预检。
   */
  async function raceAgainst(
    conflictSql: string,
    params: unknown[],
    entryId: string,
    input: ExternalRefundRegistration = registration(entryId),
  ) {
    const other = await pool.connect();
    try {
      await other.query("BEGIN");
      await other.query(conflictSql, params);
      const otherPid = (
        await other.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      ).rows[0].pid;
      const result = repo.registerExternalRefund(input);
      await vi.waitFor(async () => {
        const { rows } = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND pid <> $1 AND wait_event_type = 'Lock'`,
          [otherPid],
        );
        expect(rows[0].n).toBe(1);
      }, { timeout: 5_000 });
      await other.query("COMMIT");
      return await result;
    } finally {
      await other.query("ROLLBACK").catch(() => {});
      other.release();
    }
  }

  it("并发：另一边先提交了同一退款号的登记——撞 refund_id 唯一约束返回 duplicateRefundId，本次两张表都不写", async () => {
    const mine = await refundEntry();
    const theirs = await refundEntry();
    const result = await raceAgainst(
      `INSERT INTO gateway_refund_registrations
         (id, ledger_entry_id, job_id, payment_intent_id, amount, refund_id, reason, operator_id, at)
       VALUES ('reg-other', $1, 'job-1', 'pi_test_1', 12345, 're_manual_1', 'other', 'operator-2', now())`,
      [theirs.id],
      mine.id,
    );
    expect(result).toEqual({ ok: false, reason: "duplicateRefundId" });
    expect(await registrationRows()).toHaveLength(1);
    expect(await repo.listGatewayRefunds()).toEqual([]);
  });

  it("并发：另一边先提交了这条分录的网关退款——撞 gateway_refunds 未作废行的部分唯一索引返回 alreadyRecorded，审计行随事务回滚", async () => {
    const entry = await refundEntry();
    const result = await raceAgainst(
      `INSERT INTO gateway_refunds (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at)
       VALUES ($1, 'job-1', 'pi_test_1', 12345, 're_dispatched', now())`,
      [entry.id],
      entry.id,
    );
    expect(result).toEqual({ ok: false, reason: "alreadyRecorded" });
    expect(await registrationRows()).toEqual([]);
    expect((await repo.listGatewayRefunds()).map((r) => r.reference)).toEqual([
      "re_dispatched",
    ]);
  });

  it("并发：带 shortfall 登记时另一边先提交了这条分录的差额——最后一步撞 gateway_refund_shortfalls 主键返回 alreadyRecorded，前两张表的行随事务回滚（#2274）", async () => {
    const entry = await refundEntry();
    const result = await raceAgainst(
      `INSERT INTO gateway_refund_shortfalls (ledger_entry_id, job_id, payment_intent_id, entry_amount, refunded_amount, shortfall, created_at)
       VALUES ($1, 'job-1', 'pi_test_1', 12345, 10000, 2345, now())`,
      [entry.id],
      entry.id,
      {
        ...registration(entry.id),
        amount: 12_000,
        shortfall: { entryAmount: 12_345, refundedAmount: 12_000, shortfall: 345 },
      },
    );
    expect(result).toEqual({ ok: false, reason: "alreadyRecorded" });
    expect(await registrationRows()).toEqual([]);
    expect(await repo.listGatewayRefunds()).toEqual([]);
    const { rows } = await pool.query(
      "SELECT refunded_amount FROM gateway_refund_shortfalls",
    );
    expect(rows).toEqual([{ refunded_amount: "10000" }]);
  });

  it("带 shortfall 时非唯一约束的写库错误（分录不存在撞外键）走脱敏错误，三张表都不写（#2274）", async () => {
    const caught = await repo
      .registerExternalRefund({
        ...registration("ledger-entry-does-not-exist"),
        amount: 12_000,
        shortfall: { entryAmount: 12_345, refundedAmount: 12_000, shortfall: 345 },
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe("RedactedDbError");
    expect(await registrationRows()).toEqual([]);
    expect((await pool.query("SELECT 1 FROM gateway_refunds")).rows).toEqual([]);
    expect(
      (await pool.query("SELECT 1 FROM gateway_refund_shortfalls")).rows,
    ).toEqual([]);
  });

  it("带 shortfall 成功时差额行的 created_at 等于登记时刻（#2274）", async () => {
    const entry = await refundEntry();
    expect(
      await repo.registerExternalRefund({
        ...registration(entry.id),
        amount: 12_000,
        shortfall: { entryAmount: 12_345, refundedAmount: 12_000, shortfall: 345 },
      }),
    ).toEqual({ ok: true });
    const { rows } = await pool.query(
      "SELECT created_at FROM gateway_refund_shortfalls WHERE ledger_entry_id = $1",
      [entry.id],
    );
    expect(rows).toEqual([{ created_at: AT }]);
  });
});

// 网关退款作废（#2342，refund.failed 重新派发的存储层）的 PG 专属部分：
// 只追加触发器（手写在迁移 0085，不进 snapshot，只能靠用例锁住）、
// 作废记录行的列内容、voided_at 与部分唯一索引的直接行为。
describePg("网关退款作废（PG 专属，#2342）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  const RECORDED_AT = new Date("2026-06-02T09:00:00.000Z");
  const VOID_AT = new Date("2026-06-03T10:00:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  async function refundEntry(jobId = "job-void") {
    return repo.appendLedgerEntry({
      at: RECORDED_AT,
      from: `SECURED:${jobId}`,
      to: "REQUESTER:requester-1",
      amount: 12_345,
      jobId,
      memo: "Refund Secured Amount",
    });
  }

  async function recordRefund(ledgerEntryId: string, reference: string) {
    await repo.recordGatewayRefund({
      ledgerEntryId,
      jobId: "job-void",
      paymentIntentId: "pi_void",
      amount: 12_345,
      reference,
      createdAt: RECORDED_AT,
    });
  }

  async function voidRows() {
    const { rows } = await pool.query(
      `SELECT id, ledger_entry_id, refund_id, amount, refunded_at, operator_id, reason, at
       FROM gateway_refund_voids ORDER BY at`,
    );
    return rows;
  }

  it("作废成功：voided_at 写进 gateway_refunds，作废记录行的列逐个对上（refunded_at 是原 created_at）", async () => {
    const entry = await refundEntry();
    await recordRefund(entry.id, "re_void_ok");

    expect(
      await repo.voidGatewayRefund({
        ledgerEntryId: entry.id,
        refundId: "re_void_ok",
        operatorId: "operator-1",
        reason: "refund.failed, redispatch",
        at: VOID_AT,
      }),
    ).toBe(true);

    expect(
      (
        await pool.query(
          "SELECT voided_at FROM gateway_refunds WHERE ledger_entry_id = $1",
          [entry.id],
        )
      ).rows,
    ).toEqual([{ voided_at: VOID_AT }]);
    expect(await voidRows()).toEqual([
      {
        id: expect.any(String),
        ledger_entry_id: entry.id,
        refund_id: "re_void_ok",
        amount: "12345",
        refunded_at: RECORDED_AT,
        operator_id: "operator-1",
        reason: "refund.failed, redispatch",
        at: VOID_AT,
      },
    ]);
  });

  it("返回 false（退款号不匹配 / 已作废 / 没发过）时不多写作废记录", async () => {
    const entry = await refundEntry();
    await recordRefund(entry.id, "re_void_once");
    expect(
      await repo.voidGatewayRefund({
        ledgerEntryId: entry.id,
        refundId: "re_other",
        operatorId: "operator-1",
        reason: "mismatch",
        at: VOID_AT,
      }),
    ).toBe(false);
    // 退款号不匹配：行原样，没写 voided_at、没写作废记录
    expect(
      (
        await pool.query(
          "SELECT voided_at, reference FROM gateway_refunds WHERE ledger_entry_id = $1",
          [entry.id],
        )
      ).rows,
    ).toEqual([{ voided_at: null, reference: "re_void_once" }]);
    expect(await voidRows()).toEqual([]);

    // 真作废一次，再作废同一行（已作废）返回 false，不追加第二条记录
    expect(
      await repo.voidGatewayRefund({
        ledgerEntryId: entry.id,
        refundId: "re_void_once",
        operatorId: "operator-1",
        reason: "refund.failed",
        at: VOID_AT,
      }),
    ).toBe(true);
    expect(
      await repo.voidGatewayRefund({
        ledgerEntryId: entry.id,
        refundId: "re_void_once",
        operatorId: "operator-1",
        reason: "already voided",
        at: VOID_AT,
      }),
    ).toBe(false);
    const other = await refundEntry("job-void-never");
    expect(
      await repo.voidGatewayRefund({
        ledgerEntryId: other.id,
        refundId: "re_never",
        operatorId: "operator-1",
        reason: "never dispatched",
        at: VOID_AT,
      }),
    ).toBe(false);

    expect(await voidRows()).toHaveLength(1);
  });

  // #2355 代理验收补充：作废标记与作废记录在同一事务里——作废记录写不
  // 进去时 voided_at 一并回滚；抛出的错误剥掉 Operator 填的 reason
  // （#1307 红线）。临时触发器在插入时报错，报错信息里故意带上 reason。
  it("作废记录插入失败：整体回滚（voided_at 仍为空、作废表为空），错误信息不带 reason（#2355 代理验收补充）", async () => {
    const entry = await refundEntry();
    await recordRefund(entry.id, "re_void_atomic");
    await pool.query(`CREATE FUNCTION qa_void_insert_fails() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'insert blocked: %', NEW.reason; END; $$`);
    await pool.query(`CREATE TRIGGER qa_void_insert_fails_trigger
      BEFORE INSERT ON gateway_refund_voids
      FOR EACH ROW EXECUTE FUNCTION qa_void_insert_fails()`);
    try {
      const error = await repo
        .voidGatewayRefund({
          ledgerEntryId: entry.id,
          refundId: "re_void_atomic",
          operatorId: "operator-1",
          reason: "secret-operator-note",
          at: VOID_AT,
        })
        .then(
          () => undefined,
          (caught: unknown) => caught,
        );
      expect(error).toBeInstanceOf(Error);
      expect(String((error as Error).message)).not.toContain(
        "secret-operator-note",
      );
      expect(String((error as Error).stack)).not.toContain(
        "secret-operator-note",
      );
    } finally {
      await pool.query(
        "DROP TRIGGER qa_void_insert_fails_trigger ON gateway_refund_voids",
      );
      await pool.query("DROP FUNCTION qa_void_insert_fails()");
    }
    expect(
      (
        await pool.query(
          "SELECT voided_at FROM gateway_refunds WHERE ledger_entry_id = $1",
          [entry.id],
        )
      ).rows,
    ).toEqual([{ voided_at: null }]);
    expect(await voidRows()).toEqual([]);
  });

  it("gateway_refund_voids 只允许插入：改写与移除都被拒绝，行原样保留", async () => {
    const entry = await refundEntry();
    await recordRefund(entry.id, "re_void_audit");
    expect(
      await repo.voidGatewayRefund({
        ledgerEntryId: entry.id,
        refundId: "re_void_audit",
        operatorId: "operator-1",
        reason: "refund.failed",
        at: VOID_AT,
      }),
    ).toBe(true);
    const before = await voidRows();
    expect(before).toHaveLength(1);

    await expect(
      pool.query("UPDATE gateway_refund_voids SET reason = 'x'"),
    ).rejects.toThrow(/gateway_refund_voids is append-only/);
    await expect(
      pool.query("DELETE FROM gateway_refund_voids"),
    ).rejects.toThrow(/gateway_refund_voids is append-only/);
    expect(await voidRows()).toEqual(before);
  });

  it("部分唯一索引只约束未作废行：作废后同一分录能再插一条；两条未作废撞新索引名", async () => {
    const entry = await refundEntry();
    await recordRefund(entry.id, "re_void_first");
    expect(
      await repo.voidGatewayRefund({
        ledgerEntryId: entry.id,
        refundId: "re_void_first",
        operatorId: "operator-1",
        reason: "refund.failed",
        at: VOID_AT,
      }),
    ).toBe(true);

    // 作废后同一分录写进新行：部分唯一索引不看作废行
    await pool.query(
      `INSERT INTO gateway_refunds (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at)
       VALUES ($1, 'job-void', 'pi_void', 12345, 're_void_second', $2)`,
      [entry.id, VOID_AT],
    );
    expect(
      (
        await pool.query(
          "SELECT reference, voided_at FROM gateway_refunds WHERE ledger_entry_id = $1 ORDER BY created_at",
          [entry.id],
        )
      ).rows,
    ).toEqual([
      { reference: "re_void_first", voided_at: VOID_AT },
      { reference: "re_void_second", voided_at: null },
    ]);

    // 两条未作废的行撞的是部分唯一索引（迁移 0085 去掉了主键，索引名
    // 改了之后冲突映射要跟上）
    const third = await refundEntry("job-void-third");
    await recordRefund(third.id, "re_void_third");
    await expect(
      pool.query(
        `INSERT INTO gateway_refunds (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at)
         VALUES ($1, 'job-void', 'pi_void', 12345, 're_void_dup', $2)`,
        [third.id, VOID_AT],
      ),
    ).rejects.toThrow(/gateway_refunds_active_entry_unique/);
  });
});

// 拆分路径（gateway_refund_parts）的作废与可作废退款列表（#2343）的 PG
// 专属部分：契约用例锁行为一致，这里锁作废记录行的列内容（金额取 part
// 金额、refunded_at 取 part 的 created_at）、部分唯一索引只约束未作废
// 行的直接行为，以及 listVoidableGatewayRefunds 的查库次数。
describePg("网关退款拆分的作废与列表（PG 专属，#2343）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  const RECORDED_AT = new Date("2026-06-02T09:00:00.000Z");
  const VOID_AT = new Date("2026-06-03T10:00:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  async function refundEntry(jobId = "job-pvoid") {
    return repo.appendLedgerEntry({
      at: RECORDED_AT,
      from: `SECURED:${jobId}`,
      to: "REQUESTER:requester-1",
      amount: 12_345,
      jobId,
      memo: "Refund Secured Amount",
    });
  }

  async function insertPart(
    ledgerEntryId: string,
    paymentIntentId: string,
    reference: string,
    amount = 4_000,
    createdAt: Date = RECORDED_AT,
  ) {
    await pool.query(
      `INSERT INTO gateway_refund_parts (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at)
       VALUES ($1, 'job-pvoid', $2, $3, $4, $5)`,
      [ledgerEntryId, paymentIntentId, amount, reference, createdAt],
    );
  }

  async function voidRows() {
    const { rows } = await pool.query(
      `SELECT ledger_entry_id, refund_id, amount, refunded_at, operator_id, reason, at
       FROM gateway_refund_voids ORDER BY at`,
    );
    return rows;
  }

  it("作废 part：voided_at 写进 gateway_refund_parts，作废记录的金额取 part 金额、refunded_at 取 part 的 created_at", async () => {
    const entry = await refundEntry();
    await insertPart(entry.id, "pi_pvoid", "re_pvoid_part", 4_000);

    expect(
      await repo.voidGatewayRefund({
        ledgerEntryId: entry.id,
        refundId: "re_pvoid_part",
        operatorId: "operator-9",
        reason: "refund.failed, redispatch",
        at: VOID_AT,
      }),
    ).toBe(true);

    expect(
      (
        await pool.query(
          "SELECT voided_at FROM gateway_refund_parts WHERE ledger_entry_id = $1",
          [entry.id],
        )
      ).rows,
    ).toEqual([{ voided_at: VOID_AT }]);
    // 分录金额 12_345、part 金额 4_000：作废记录记的是 part 的 4_000
    expect(await voidRows()).toEqual([
      {
        ledger_entry_id: entry.id,
        refund_id: "re_pvoid_part",
        amount: "4000",
        refunded_at: RECORDED_AT,
        operator_id: "operator-9",
        reason: "refund.failed, redispatch",
        at: VOID_AT,
      },
    ]);
  });

  it("退款号不匹配 / 已作废 / 没发过：parts 不作废、不多写作废记录", async () => {
    const entry = await refundEntry();
    await insertPart(entry.id, "pi_pvoid", "re_pvoid_once", 4_000);
    expect(
      await repo.voidGatewayRefund({
        ledgerEntryId: entry.id,
        refundId: "re_pvoid_other_refund",
        operatorId: "operator-1",
        reason: "refund.failed",
        at: VOID_AT,
      }),
    ).toBe(false);
    expect(
      (
        await pool.query(
          "SELECT voided_at FROM gateway_refund_parts WHERE ledger_entry_id = $1",
          [entry.id],
        )
      ).rows,
    ).toEqual([{ voided_at: null }]);
    expect(await voidRows()).toEqual([]);

    // 作废过的 part 再作废一次：同样返回 false、不多写
    expect(
      await repo.voidGatewayRefund({
        ledgerEntryId: entry.id,
        refundId: "re_pvoid_once",
        operatorId: "operator-1",
        reason: "refund.failed",
        at: VOID_AT,
      }),
    ).toBe(true);
    expect(
      await repo.voidGatewayRefund({
        ledgerEntryId: entry.id,
        refundId: "re_pvoid_once",
        operatorId: "operator-1",
        reason: "refund.failed",
        at: VOID_AT,
      }),
    ).toBe(false);
    expect(await voidRows()).toHaveLength(1);
  });

  it("部分唯一索引只约束未作废行：作废后同一 (分录, PI) 能再插；两条未作废撞新索引名", async () => {
    const entry = await refundEntry();
    await insertPart(entry.id, "pi_pvoid", "re_pvoid_first", 4_000);
    expect(
      await repo.voidGatewayRefund({
        ledgerEntryId: entry.id,
        refundId: "re_pvoid_first",
        operatorId: "operator-1",
        reason: "refund.failed",
        at: VOID_AT,
      }),
    ).toBe(true);

    // 作废后同一组键写进新 part：部分唯一索引不看作废行
    await insertPart(entry.id, "pi_pvoid", "re_pvoid_second", 3_000, VOID_AT);
    expect(
      (
        await pool.query(
          "SELECT reference, voided_at FROM gateway_refund_parts WHERE ledger_entry_id = $1 ORDER BY created_at",
          [entry.id],
        )
      ).rows,
    ).toEqual([
      { reference: "re_pvoid_first", voided_at: VOID_AT },
      { reference: "re_pvoid_second", voided_at: null },
    ]);

    // 两条未作废的行撞的是部分唯一索引（迁移 0086 去掉了复合主键，
    // 索引名改了之后 registerExternalRefundPart 的冲突映射要跟上）
    await expect(
      insertPart(entry.id, "pi_pvoid", "re_pvoid_dup", 2_000),
    ).rejects.toThrow(/gateway_refund_parts_active_unique/);
  });

  it("listVoidableGatewayRefunds 查库次数是常数，不随全平台退款数增长", async () => {
    const entry = await refundEntry();
    await insertPart(entry.id, "pi_pvoid", "re_pvoid_count", 4_000);
    const query = vi.spyOn(pool, "query");
    try {
      const rows = await repo.listVoidableGatewayRefunds("job-pvoid");
      expect(rows).toHaveLength(1);
      // 一条 UNION ALL 查询拿全部，不随数据量增长（#1101）
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });
});

// 按分录批量查已作废退款号（#2374）的 PG 专属部分：契约锁两边行为一致，
// 这里锁查库次数——一次查询拿全部分录的作废号，不随分录数增长；空列表
// 不发 SQL。作废记录直接种（append-only 表，INSERT 放行）。
describePg("按分录批量查已作废退款号（PG 专属，#2374）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  const RECORDED_AT = new Date("2026-06-02T09:00:00.000Z");
  const VOID_AT = new Date("2026-06-03T10:00:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  async function refundEntry(jobId = "job-vref") {
    return repo.appendLedgerEntry({
      at: RECORDED_AT,
      from: `SECURED:${jobId}`,
      to: "REQUESTER:requester-1",
      amount: 12_345,
      jobId,
      memo: "Refund Secured Amount",
    });
  }

  async function insertVoid(ledgerEntryId: string, refundId: string) {
    await pool.query(
      `INSERT INTO gateway_refund_voids
         (id, ledger_entry_id, refund_id, amount, refunded_at, operator_id, reason, at)
       VALUES ($1, $2, $3, 12345, $4, 'operator-9', 'refund.failed, redispatch', $4)`,
      [crypto.randomUUID(), ledgerEntryId, refundId, VOID_AT],
    );
  }

  it("迁移给 gateway_refund_voids(ledger_entry_id) 建了索引", async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE tablename = 'gateway_refund_voids'
          AND indexname = 'gateway_refund_voids_ledger_entry_id_idx'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].indexdef).toBe(
      "CREATE INDEX gateway_refund_voids_ledger_entry_id_idx ON public.gateway_refund_voids USING btree (ledger_entry_id)",
    );
  });

  it("查库次数是常数：1 条和多条分录都是 1 次，空列表 0 次", async () => {
    const entryA = await refundEntry("job-vref-a");
    const entryB = await refundEntry("job-vref-b");
    await insertVoid(entryA.id, "re_vref_a");
    await insertVoid(entryB.id, "re_vref_b");

    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.listGatewayRefundVoidedReferences([entryA.id])).toEqual(
        new Map([[entryA.id, new Set(["re_vref_a"])]]),
      );
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();

      const both = await repo.listGatewayRefundVoidedReferences([
        entryA.id,
        entryB.id,
      ]);
      expect(both).toEqual(
        new Map([
          [entryA.id, new Set(["re_vref_a"])],
          [entryB.id, new Set(["re_vref_b"])],
        ]),
      );
      // 一条 IN 查询拿全部分录，不随分录数增长（#1101）
      expect(query).toHaveBeenCalledTimes(1);

      // 空列表直接返回，不发 SQL
      expect(await repo.listGatewayRefundVoidedReferences([])).toEqual(
        new Map(),
      );
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });
});

// 按分录批量统计作废次数（REF-039，#3697）的 PG 专属部分：契约锁两边
// 行为一致，这里锁查库次数——一次查询拿全部分录的作废次数，不随分录数
// 增长；空列表不发 SQL。作废记录直接种（append-only 表，INSERT 放行）。
describePg("按分录批量统计作废次数（PG 专属，REF-039）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  const RECORDED_AT = new Date("2026-06-02T09:00:00.000Z");
  const VOID_AT = new Date("2026-06-03T10:00:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  async function refundEntry(jobId = "job-vcount") {
    return repo.appendLedgerEntry({
      at: RECORDED_AT,
      from: `SECURED:${jobId}`,
      to: "REQUESTER:requester-1",
      amount: 12_345,
      jobId,
      memo: "Refund Secured Amount",
    });
  }

  async function insertVoid(ledgerEntryId: string, refundId: string) {
    await pool.query(
      `INSERT INTO gateway_refund_voids
         (id, ledger_entry_id, refund_id, amount, refunded_at, operator_id, reason, at)
       VALUES ($1, $2, $3, 12345, $4, 'operator-9', 'refund.failed, redispatch', $4)`,
      [crypto.randomUUID(), ledgerEntryId, refundId, VOID_AT],
    );
  }

  it("查库次数是常数：1 条和多条分录都是 1 次，空列表 0 次", async () => {
    const entryA = await refundEntry("job-vcount-a");
    const entryB = await refundEntry("job-vcount-b");
    await insertVoid(entryA.id, "re_vcount_a");
    await insertVoid(entryB.id, "re_vcount_b1");
    await insertVoid(entryB.id, "re_vcount_b2");

    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.countGatewayRefundVoids([entryA.id])).toEqual(
        new Map([[entryA.id, { refunds: 1, parts: new Map() }]]),
      );
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();

      const both = await repo.countGatewayRefundVoids([entryA.id, entryB.id]);
      expect(both).toEqual(
        new Map([
          [entryA.id, { refunds: 1, parts: new Map() }],
          [
            entryB.id,
            { refunds: 2, parts: new Map() },
          ],
        ]),
      );
      // 一条 IN 查询拿全部分录，不随分录数增长（#1101）
      expect(query).toHaveBeenCalledTimes(1);

      // 空列表直接返回，不发 SQL
      expect(await repo.countGatewayRefundVoids([])).toEqual(new Map());
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });
});

// 已作废退款号重放的限频和退避状态（#3690 拆 2，#3765）的 PG 专属部分：
// 契约锁两边行为一致，这里锁落到库里的东西——表结构（主键是指向
// ledger_entries 的外键、其余列 NOT NULL）、外键由数据库兜底、同一分录
// 写两次表里确实只有一行，以及查库次数：一条查询拿全部分录，不随分录
// 数增长；空列表与全是脏 id 不发 SQL。
describePg("已作废退款号重放的限频和退避状态（gateway_refund_replay_holds）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  const RECORDED_AT = new Date("2026-06-02T09:00:00.000Z");
  const ALERTED_AT = new Date("2026-06-03T10:00:00.000Z");
  const NEXT_ATTEMPT_AT = new Date("2026-06-03T10:10:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  async function refundEntry(jobId = "job-replay-hold") {
    return repo.appendLedgerEntry({
      at: RECORDED_AT,
      from: `SECURED:${jobId}`,
      to: "REQUESTER:requester-1",
      amount: 12_345,
      jobId,
      memo: "Refund Secured Amount",
    });
  }

  function holdOf(ledgerEntryId: string): GatewayRefundReplayHold {
    return {
      ledgerEntryId,
      refundId: "re_replay",
      alertedAt: new Date(ALERTED_AT),
      nextAttemptAt: new Date(NEXT_ATTEMPT_AT),
      attempts: 1,
    };
  }

  it("迁移建出来的表如票面：ledger_entry_id 是主键、外键指向 ledger_entries(id)，其余列 NOT NULL", async () => {
    const columns = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
    }>(
      `SELECT column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'gateway_refund_replay_holds'
       ORDER BY ordinal_position`,
    );
    expect(columns.rows).toEqual([
      { column_name: "ledger_entry_id", data_type: "text", is_nullable: "NO" },
      { column_name: "refund_id", data_type: "text", is_nullable: "NO" },
      {
        column_name: "alerted_at",
        data_type: "timestamp with time zone",
        is_nullable: "NO",
      },
      {
        column_name: "next_attempt_at",
        data_type: "timestamp with time zone",
        is_nullable: "NO",
      },
      { column_name: "attempts", data_type: "integer", is_nullable: "NO" },
    ]);

    // 主键与外键都在这张表上。PG 的标识符上限 63 字节：迁移里的外键名
    // 有 64 个字符，库里被截成 …_f（先例：gateway_refund_registrations、
    // guarantee_offline_transfers 的外键），所以这里写截断后的名字
    const constraints = await pool.query<{
      conname: string;
      contype: string;
      columns: string;
      referenced_table: string | null;
    }>(
      `SELECT k.conname, k.contype,
              (SELECT string_agg(a.attname, ',' ORDER BY array_position(k.conkey, a.attnum))
                 FROM pg_attribute a
                WHERE a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)) AS columns,
              CASE WHEN k.confrelid = 0 THEN NULL ELSE k.confrelid::regclass::text END AS referenced_table
       FROM pg_constraint k
       WHERE k.conrelid = 'gateway_refund_replay_holds'::regclass
       ORDER BY k.contype DESC`,
    );
    expect(constraints.rows).toEqual([
      {
        conname: "gateway_refund_replay_holds_pkey",
        contype: "p",
        columns: "ledger_entry_id",
        referenced_table: null,
      },
      {
        conname: "gateway_refund_replay_holds_ledger_entry_id_ledger_entries_id_f",
        contype: "f",
        columns: "ledger_entry_id",
        referenced_table: "ledger_entries",
      },
    ]);
  });

  it("外键由数据库兜底：分录不存在就写不进去（23503），不留半行；表上没有只追加触发器", async () => {
    const caught = await repo
      .saveGatewayRefundReplayHold(holdOf("replay-hold-no-such-entry"))
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(sqlstateOf(caught)).toBe("23503");
    // 约束名是库里截断后的 63 字节（见上面建表结构的用例）
    expect(caught).toHaveProperty(
      "cause.constraint",
      "gateway_refund_replay_holds_ledger_entry_id_ledger_entries_id_f",
    );
    expect(
      (await pool.query("SELECT ledger_entry_id FROM gateway_refund_replay_holds")).rows,
    ).toEqual([]);

    // 没有只追加触发器：直接 UPDATE 放行（丢了最多多告警一次的状态，
    // 不进账本）
    const triggers = await pool.query<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger
       WHERE tgrelid = 'gateway_refund_replay_holds'::regclass AND NOT tgisinternal`,
    );
    expect(triggers.rows).toEqual([]);
  });

  it("同一分录写两次表里只有一行，留下的是第二次的值；别的分录的行不动", async () => {
    const entryA = await refundEntry("job-replay-hold-a");
    const entryB = await refundEntry("job-replay-hold-b");
    await repo.saveGatewayRefundReplayHold(holdOf(entryA.id));
    await repo.saveGatewayRefundReplayHold(holdOf(entryB.id));
    await repo.saveGatewayRefundReplayHold({
      ledgerEntryId: entryA.id,
      refundId: "re_replay_round_2",
      alertedAt: new Date("2026-06-05T12:00:00.000Z"),
      nextAttemptAt: new Date("2026-06-05T12:20:00.000Z"),
      attempts: 2,
    });

    const { rows } = await pool.query<{
      ledger_entry_id: string;
      refund_id: string;
      alerted_at: Date;
      next_attempt_at: Date;
      attempts: number;
    }>(
      "SELECT ledger_entry_id, refund_id, alerted_at, next_attempt_at, attempts FROM gateway_refund_replay_holds",
    );
    expect(rows).toHaveLength(2);
    const byEntry = new Map(rows.map((row) => [row.ledger_entry_id, row]));
    expect(byEntry.get(entryA.id)).toEqual({
      ledger_entry_id: entryA.id,
      refund_id: "re_replay_round_2",
      alerted_at: new Date("2026-06-05T12:00:00.000Z"),
      next_attempt_at: new Date("2026-06-05T12:20:00.000Z"),
      attempts: 2,
    });
    expect(byEntry.get(entryB.id)).toEqual({
      ledger_entry_id: entryB.id,
      refund_id: "re_replay",
      alerted_at: ALERTED_AT,
      next_attempt_at: NEXT_ATTEMPT_AT,
      attempts: 1,
    });
  });

  it("查库次数是常数：1 条和多条分录都是 1 次，空列表与全是脏 id 0 次", async () => {
    const entryA = await refundEntry("job-replay-hold-a");
    const entryB = await refundEntry("job-replay-hold-b");
    await repo.saveGatewayRefundReplayHold(holdOf(entryA.id));
    await repo.saveGatewayRefundReplayHold(holdOf(entryB.id));

    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.listGatewayRefundReplayHolds([entryA.id])).toEqual(
        new Map([[entryA.id, holdOf(entryA.id)]]),
      );
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();

      const both = await repo.listGatewayRefundReplayHolds([
        entryA.id,
        entryB.id,
      ]);
      expect(both).toEqual(
        new Map([
          [entryA.id, holdOf(entryA.id)],
          [entryB.id, holdOf(entryB.id)],
        ]),
      );
      // 一条 IN 查询拿全部分录，不随分录数增长（#1101）
      expect(query).toHaveBeenCalledTimes(1);

      // 空列表直接返回，不发 SQL
      expect(await repo.listGatewayRefundReplayHolds([])).toEqual(new Map());
      // 整理后全是脏 id（含 NUL 的串会让 PG 抛错）同样不发 SQL
      expect(
        await repo.listGatewayRefundReplayHolds([
          "entry\u00001",
          "entry/1",
          "entry／1",
        ]),
      ).toEqual(new Map());
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });
});

// Job 照片（#2264）的 PG 专属部分：两次写入都过了「本单已有照片」的预检
// 时，后到的批量 insert 撞主键 (job_id, position)，要转成
// JobPhotosAlreadySavedError 而不是脱敏后的原始错误。契约里的并发用例在
// 连接池上未必真能交错，这里用另一个连接的未提交插入确定地造出竞态。
describePg("saveJobPhotoRefs 并发撞主键（PG 专属，#2264）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  it("另一边先提交了同一 Job 的照片：本次抛 JobPhotosAlreadySavedError，只留另一边那批", async () => {
    const job = await repo.saveJob(openJob("photo race"));
    const other = await pool.connect();
    try {
      await other.query("BEGIN");
      await other.query(
        "INSERT INTO job_photos (job_id, ref, position) VALUES ($1, 'photo/jp-theirs', 0)",
        [job.id],
      );
      const otherPid = (
        await other.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      ).rows[0].pid;
      // 立刻挂上处理：COMMIT 之后，本次 insert 的报错可能比 COMMIT 的
      // 应答先回来，那时还没 await 它就成了未处理的 rejection，整轮测试
      // 会被 Vitest 判失败（#2298 的 CI 碰到过）。
      const outcome = repo.saveJobPhotoRefs(job.id, ["photo/jp-mine"]).then(
        () => undefined,
        (error: unknown) => error,
      );
      // 等本次的 insert 卡在主键上（预检已经过了，看不到未提交的行）。
      await vi.waitFor(async () => {
        const { rows } = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND pid <> $1 AND wait_event_type = 'Lock'`,
          [otherPid],
        );
        expect(rows[0].n).toBe(1);
      }, { timeout: 5_000 });
      await other.query("COMMIT");
      expect(await outcome).toBeInstanceOf(JobPhotosAlreadySavedError);
    } finally {
      await other.query("ROLLBACK").catch(() => {});
      other.release();
    }
    expect(await repo.listJobPhotoRefs(job.id)).toEqual(["photo/jp-theirs"]);
    expect(await repo.findJobIdByPhotoRef("photo/jp-mine")).toBeUndefined();
  });

  it("registerExternalRefundPart：另一边先提交了同一 (分录, PI) 的 part 时，本次撞未作废行的部分唯一索引按 alreadyRecorded 返回、不抛错，审计表不留本次的行（#2305 代理验收）", async () => {
    const job = await repo.saveJob(openJob("part race"));
    const entry = await repo.appendLedgerEntry({
      at: new Date("2026-06-02T09:30:00.000Z"),
      from: `SECURED:${job.id}`,
      to: "REQUESTER:requester-1",
      amount: 10_000,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });
    const other = await pool.connect();
    try {
      await other.query("BEGIN");
      await other.query(
        `INSERT INTO gateway_refund_parts (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at)
         VALUES ($1, $2, 'pi_part_race', 4000, 're_part_race_theirs', now())`,
        [entry.id, job.id],
      );
      const otherPid = (
        await other.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      ).rows[0].pid;
      // 立刻挂上处理，理由同上一条照片用例。
      const outcome = repo
        .registerExternalRefundPart({
          ledgerEntryId: entry.id,
          jobId: job.id,
          paymentIntentId: "pi_part_race",
          amount: 4_000,
          refundId: "re_part_race_mine",
          reason: "站外退款",
          operatorId: "operator-1",
          at: new Date("2026-06-02T10:00:00.000Z"),
        })
        .then(
          (result) => result,
          (error: unknown) => error,
        );
      // 等本次的 part 插入卡在未作废行的部分唯一索引上（预检看不到未提交的行，已过）。
      await vi.waitFor(
        async () => {
          const { rows } = await pool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND pid <> $1 AND wait_event_type = 'Lock'`,
            [otherPid],
          );
          expect(rows[0].n).toBe(1);
        },
        { timeout: 5_000 },
      );
      await other.query("COMMIT");
      expect(await outcome).toEqual({ ok: false, reason: "alreadyRecorded" });
    } finally {
      await other.query("ROLLBACK").catch(() => {});
      other.release();
    }
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM gateway_refund_registrations WHERE refund_id = 're_part_race_mine'",
    );
    expect(rows[0].n).toBe(0);
  });
});

// listPendingRefundEntries（#1014）的 PG 专属部分：退款派发每轮的输入
// 改为按条件查，一条 SQL，查库次数不随分录数增长（口径同
// listRegistrableRefundEntries 那条「一条 SQL」用例）。
describePg("listPendingRefundEntries（PG 专属，#1014）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  const AT = new Date("2026-06-02T09:30:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  /** 一张付款记录带 PI 的 Job 加一条退款形状的分录，返回分录 id。 */
  async function seedPending(n: number) {
    const job = await repo.saveJobAwaitingPayment(openJob(`待派发 ${n}`), {
      price: 10_000,
      fee: 500,
    });
    await repo.setJobPaymentIntent(job.id, `pi_pending_${n}`);
    const entry = await repo.appendLedgerEntry({
      at: AT,
      from: `SECURED:${job.id}`,
      to: "REQUESTER:requester-1",
      amount: 12_345,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });
    return entry.id;
  }

  it("一条 SQL，不随分录数增长；不是正整数的 limit 不发 SQL", async () => {
    const first = await seedPending(1);
    const second = await seedPending(2);
    const third = await seedPending(3);
    const query = vi.spyOn(pool, "query");
    try {
      // 按写入顺序（seq）取，全量在 limit 之内；3 条分录恰好一次查询
      expect(
        (await repo.listPendingRefundEntries(50)).map((entry) => entry.id),
      ).toEqual([first, second, third]);
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();

      // 分录翻倍：seed 的写入语句不算，方法自己仍是一次查询
      const fourth = await seedPending(4);
      const fifth = await seedPending(5);
      const sixth = await seedPending(6);
      query.mockClear();
      expect(
        (await repo.listPendingRefundEntries(50)).map((entry) => entry.id),
      ).toEqual([first, second, third, fourth, fifth, sixth]);
      expect(query).toHaveBeenCalledTimes(1);

      // 不是正整数的 limit：直接空数组，不发 SQL
      expect(await repo.listPendingRefundEntries(0)).toEqual([]);
      expect(await repo.listPendingRefundEntries(-2)).toEqual([]);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });
});

// #3298 的 PG 专属部分：jobRefunded 通知占位表在两池并发下同一键只占
// 一次；两个调度进程同时各派发一轮时，每个退满的 Job 恰好发一条
// jobRefunded——即 STR-008 / STR-011 看到的重复通知被占位挡住。InMemory
// 单线程没有真并发，只在 PG 跑。
describePg("claimJobRefundedNotice 与两进程并发派发（PG，#3298）", () => {
  let poolA: Pool;
  let poolB: Pool;
  let repoA: PostgresRepository;
  let repoB: PostgresRepository;
  const AT = new Date("2026-06-02T09:30:00.000Z");

  beforeAll(async () => {
    poolA = new Pool({ connectionString: pgTestUrl() });
    poolB = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(poolA);
    await runMigrations(poolB);
    repoA = new PostgresRepository(poolA);
    repoB = new PostgresRepository(poolB);
  });

  beforeEach(async () => {
    await truncateAll(poolA);
  });

  afterAll(async () => {
    await poolA.end();
    await poolB.end();
  });

  /**
   * 一张付款已结算的 Job 加一条待派发的退款分录：意图建在传入的网关
   * 替身上再回填 job_payments，两个进程共用同一替身时重放同一幂等键
   * 返回同一笔退款（对齐 Stripe）。
   */
  async function seedPending(n: number, payments: FakePaymentGateway) {
    const intent = await payments.createPaymentIntent({
      jobId: `job-holder-${n}`,
      amount: 10_500,
    });
    await payments.succeed(intent.id);
    const job = await repoA.saveJobAwaitingPayment(openJob(`待派发 ${n}`), {
      price: 10_000,
      fee: 500,
    });
    await repoA.setJobPaymentIntent(job.id, intent.id);
    const entry = await repoA.appendLedgerEntry({
      at: AT,
      from: `SECURED:${job.id}`,
      to: "REQUESTER:requester-1",
      amount: 10_000,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });
    return { jobId: job.id, entryId: entry.id, intentId: intent.id };
  }

  /**
   * 一张付款已结算的 Job 加两条待派发的退款分录（#3432 错开窗口用）：
   * A 限量一条一条派、B 一轮全派，两个进程取到的待派发窗口不同——旧
   * 算法各自按「本轮最后一条分录」算键会对同一 Job 占位两次；新算法
   * claim 时在库内取该 Job 最后一条退款分录，键相同。
   */
  async function seedTwoEntries(payments: FakePaymentGateway) {
    const intent = await payments.createPaymentIntent({
      jobId: "job-holder-staggered",
      amount: 10_500,
    });
    await payments.succeed(intent.id);
    const job = await repoA.saveJobAwaitingPayment(openJob("错开窗口"), {
      price: 10_000,
      fee: 500,
    });
    await repoA.setJobPaymentIntent(job.id, intent.id);
    const first = await repoA.appendLedgerEntry({
      at: AT,
      from: `SECURED:${job.id}`,
      to: "REQUESTER:requester-1",
      amount: 8_000,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });
    const second = await repoA.appendLedgerEntry({
      at: AT,
      from: `SECURED:${job.id}`,
      to: "REQUESTER:requester-1",
      amount: 2_000,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });
    return {
      jobId: job.id,
      entryIds: [first.id, second.id],
      intentId: intent.id,
    };
  }

  it("两池并发 claim 同一 Job（Promise.all）恰好一个拿到键，占位只落一行", async () => {
    const payments = new FakePaymentGateway();
    const { jobId, entryId, intentId } = await seedPending(1, payments);
    // 分录先退满（落退款记录），claim 的「还有待派发分录」放行，才走到占位
    await repoA.recordGatewayRefund({
      ledgerEntryId: entryId,
      jobId,
      paymentIntentId: intentId,
      amount: 10_000,
      reference: `re_claim_${intentId}`,
      createdAt: AT,
    });

    // 不依赖谁先到：键由仓库在 claim 时从库内取（该 Job 最后一条分录
    // id），两池算出的键相同，恰好一个拿到非 null
    const [a, b] = await Promise.all([
      repoA.claimJobRefundedNotice(jobId),
      repoB.claimJobRefundedNotice(jobId),
    ]);
    expect([a, b].filter((key) => key !== null)).toEqual([entryId]);
    // 落败的一方之后再 claim 也是 null；占位恰好一行
    expect(await repoB.claimJobRefundedNotice(jobId)).toBeNull();
    const rows = await poolA.query(
      "select job_id, last_entry_id from job_refunded_notices",
    );
    expect(rows.rows).toEqual([{ job_id: jobId, last_entry_id: entryId }]);
  });

  it("两池并发 reclaim 同一条失败占位（Promise.all）恰好一个成功，之后失败列表为空（#3433）", async () => {
    const payments = new FakePaymentGateway();
    const { jobId, entryId, intentId } = await seedPending(2, payments);
    await repoA.recordGatewayRefund({
      ledgerEntryId: entryId,
      jobId,
      paymentIntentId: intentId,
      amount: 10_000,
      reference: `re_reclaim_${intentId}`,
      createdAt: AT,
    });
    const key = await repoA.claimJobRefundedNotice(jobId);
    expect(key).toBe(entryId);
    await repoA.markJobRefundedNoticeFailed(jobId, key!);

    // 单条条件 UPDATE（failed_at is not null）带行锁：并发进程恰好一
    // 个清到（true），另一个拿到 0 行（false），不会重复发
    const [a, b] = await Promise.all([
      repoA.reclaimJobRefundedNotice(jobId, key!),
      repoB.reclaimJobRefundedNotice(jobId, key!),
    ]);
    // 排序断言只锁「恰好一个 true」，不依赖谁先到
    expect([a, b].sort()).toEqual([false, true]);
    // 占回之后失败列表为空；键仍在占位表里，claim 不会重新占位
    expect(await repoA.listFailedJobRefundedNotices(10)).toEqual([]);
    expect(await repoB.claimJobRefundedNotice(jobId)).toBeNull();
    // failed_at 清回 NULL：失败标记没有残留
    const rows = await poolA.query(
      "select failed_at from job_refunded_notices where job_id = $1",
      [jobId],
    );
    expect(rows.rows).toEqual([{ failed_at: null }]);
  });

  it("还有待派发分录时 claim 不写占位：job_refunded_notices 行数为 0，退满后才有占位（#3513）", async () => {
    const payments = new FakePaymentGateway();
    const { jobId, entryId, intentId } = await seedPending(4, payments);

    // 还有待派发分录：claim 返回 null，也不写占位。契约 handle 拿不到
    // 连接池，行数断言在这里做：去掉「还有待派发就不占位」的检查，
    // 第一次 claim 就会插行，这条断言变红
    expect(await repoA.claimJobRefundedNotice(jobId)).toBeNull();
    const before = await poolA.query<{ n: number }>(
      "select count(*)::int as n from job_refunded_notices where job_id = $1",
      [jobId],
    );
    expect(before.rows[0].n).toBe(0);

    // 对照：分录退满后再 claim 才占位，行数变 1——保证上面的 0 不是
    // 空过（比如查询本身写错）
    await repoA.recordGatewayRefund({
      ledgerEntryId: entryId,
      jobId,
      paymentIntentId: intentId,
      amount: 10_000,
      reference: `re_claim_${intentId}`,
      createdAt: AT,
    });
    expect(await repoA.claimJobRefundedNotice(jobId)).toBe(entryId);
    const after = await poolA.query<{ n: number }>(
      "select count(*)::int as n from job_refunded_notices where job_id = $1",
      [jobId],
    );
    expect(after.rows[0].n).toBe(1);
  });

  it("两个调度进程同时各派发一轮：每个退满的 Job 恰好一条 jobRefunded，退款只落一笔", async () => {
    // 两个进程共用同一网关替身：第二个进程的重放拿到同一笔退款、落库
    // 被 ON CONFLICT 吞掉，两边都能走完轮次、都到占位——通知恰好一条
    // 靠的就是占位
    const payments = new FakePaymentGateway();
    const seeded = [
      await seedPending(2, payments),
      await seedPending(3, payments),
    ];
    const notifierA = new FakeNotifier();
    const notifierB = new FakeNotifier();
    const ruleA = refundDispatchRule({
      repo: repoA,
      payments,
      notifier: notifierA,
    });
    const ruleB = refundDispatchRule({
      repo: repoB,
      payments,
      notifier: notifierB,
    });

    await Promise.all([ruleA(AT), ruleB(AT)]);

    // 每个退满的 Job 在两个进程合计恰好一条，收件人是 Requester 本人
    const notices = [...notifierA.items, ...notifierB.items];
    expect(notices).toHaveLength(2);
    const refunds = notices.filter((item) => item.event.kind === "jobRefunded");
    expect(refunds).toHaveLength(2);
    for (const { jobId } of seeded) {
      expect(
        refunds
          .filter(
            (item) =>
              item.event.kind === "jobRefunded" && item.event.jobId === jobId,
          )
          .map(({ userId, event }) => ({ userId, event })),
      ).toEqual([
        { userId: "requester-1", event: { kind: "jobRefunded", jobId } },
      ]);
    }
    // 每条分录的退款只落一笔；占位恰好两行（每 Job 一行）
    const outcomes = await repoA.listGatewayRefundOutcomes(
      seeded.map((seed) => seed.jobId),
    );
    expect(outcomes.refunds).toHaveLength(2);
    expect(outcomes.refunds.map((refund) => refund.ledgerEntryId).sort()).toEqual(
      seeded.map((seed) => seed.entryId).sort(),
    );
    const rows = await poolA.query("select job_id from job_refunded_notices");
    expect(rows.rows).toHaveLength(2);
  });

  it("publish 抛错标失败后，下一轮重发恰好一条，再推一轮不重发（PG，#3434）", async () => {
    const payments = new FakePaymentGateway();
    const { jobId } = await seedPending(6, payments);
    const notifier = new FakeNotifier();
    const rule = refundDispatchRule({ repo: repoA, payments, notifier });
    vi.spyOn(notifier, "publish").mockRejectedValueOnce(
      new TypeError("sink down"),
    );

    // 第一轮：占位成功但 publish 抛错，通知标失败，0 条
    await rule(AT);
    expect(notifier.items).toHaveLength(0);

    // 第二轮：重新占回并重发，恰好一条，收件人是 Requester 本人
    await rule(AT);
    expect(
      notifier.items.map(({ userId, event }) => ({ userId, event })),
    ).toEqual([{ userId: "requester-1", event: { kind: "jobRefunded", jobId } }]);

    // 第三轮：不再重发
    await rule(AT);
    expect(notifier.items).toHaveLength(1);
  });

  it("错开窗口（A 取完 limit=1 窗口、发网关前 B 整轮跑完，A 再接着处理）同一 Job：恰好一条 jobRefunded，每条分录退款只落一笔、网关各调用一次", async () => {
    // 顺序确定、不靠时序：A 取到只含第一条分录的窗口、读完本轮状态后，
    // B 整轮退完两条分录并占位，A 再接着处理、claim。旧算法（调用方传本轮
    // 最后一条分录作键）下 A 的键是第一条、B 的是第二条，必定两条通知；
    // 新算法两边的键都是库里第二条分录，恰好一条
    const payments = new FakePaymentGateway();
    const seeded = await seedTwoEntries(payments);
    const notifierA = new FakeNotifier();
    const notifierB = new FakeNotifier();
    const ruleB = refundDispatchRule({
      repo: repoB,
      payments,
      notifier: notifierB,
    });
    // 卡点放在 A 的网关调用前，而不是 listPendingRefundEntries 返回前：
    // A 在取窗口之后还会读本轮的资金来源、已拆退记录，若 B 在这之前跑完，
    // A 按「PaymentIntent 剩余可退额」算出的金额和 B 用同一幂等键发的
    // 那笔不同，网关拒绝重放、A 整条被挡、根本不 claim，测不到去重键。
    // 卡在网关调用前：A 已按 B 跑之前的库状态备齐本轮数据，重放与 B 那笔
    // 一致，落记录被 ON CONFLICT 吞掉，A 走完轮次、一定走到 claim
    let bRan = false;
    const paymentsA: FakePaymentGateway = Object.assign(
      Object.create(payments) as FakePaymentGateway,
      {
        refund: async (...args: Parameters<FakePaymentGateway["refund"]>) => {
          if (!bRan) {
            bRan = true;
            await ruleB(AT);
          }
          return payments.refund(...args);
        },
      },
    );
    const ruleA = refundDispatchRule({
      repo: repoA,
      payments: paymentsA,
      notifier: notifierA,
      limit: 1,
    });

    await ruleA(AT);
    expect(bRan).toBe(true);

    // 恰好一条 jobRefunded，收件人是 Requester 本人
    const notices = [...notifierA.items, ...notifierB.items];
    const refunds = notices
      .filter((item) => item.event.kind === "jobRefunded")
      .map(({ userId, event }) => ({ userId, event }));
    expect(refunds).toEqual([
      {
        userId: "requester-1",
        event: { kind: "jobRefunded", jobId: seeded.jobId },
      },
    ]);
    // 退款只落一笔：每条分录恰好一行未作废的 gateway_refunds
    const rows = await poolA.query(
      "select ledger_entry_id from gateway_refunds where voided_at is null",
    );
    expect(rows.rows.map((row) => row.ledger_entry_id).sort()).toEqual(
      [...seeded.entryIds].sort(),
    );
    // 每条分录的网关退款调用各 1 次：替身按幂等键重放，重放不记调用
    expect(payments.refunds.map((call) => call.ledgerEntryId).sort()).toEqual(
      [...seeded.entryIds].sort(),
    );
  });

  it("A limit=1、B 默认两轮 Promise.all 并发派发同一 Job：恰好一条 jobRefunded，每条分录退款只落一笔、网关各调用一次", async () => {
    // 两个进程共用同一网关替身：重放按幂等键拿到同一笔退款。旧算法下
    // A 的键是本轮（第一条）分录、B 的是第二条，两边都能占位，同一 Job
    // 收到两条通知；新算法两边的键都是库里第二条分录，恰好一条
    const payments = new FakePaymentGateway();
    const seeded = await seedTwoEntries(payments);
    const notifierA = new FakeNotifier();
    const notifierB = new FakeNotifier();
    const ruleA = refundDispatchRule({
      repo: repoA,
      payments,
      notifier: notifierA,
      limit: 1,
    });
    const ruleB = refundDispatchRule({
      repo: repoB,
      payments,
      notifier: notifierB,
    });

    // A 的 limit=1 要两轮才派完两条分录；两轮都让两个进程同时跑
    await Promise.all([ruleA(AT), ruleB(AT)]);
    await Promise.all([ruleA(AT), ruleB(AT)]);

    // 恰好一条 jobRefunded，收件人是 Requester 本人
    const notices = [...notifierA.items, ...notifierB.items];
    const refunds = notices
      .filter((item) => item.event.kind === "jobRefunded")
      .map(({ userId, event }) => ({ userId, event }));
    expect(refunds).toEqual([
      {
        userId: "requester-1",
        event: { kind: "jobRefunded", jobId: seeded.jobId },
      },
    ]);
    // 退款只落一笔：每条分录恰好一行未作废的 gateway_refunds
    const rows = await poolA.query(
      "select ledger_entry_id from gateway_refunds where voided_at is null",
    );
    expect(rows.rows.map((row) => row.ledger_entry_id).sort()).toEqual(
      [...seeded.entryIds].sort(),
    );
    // 每条分录的网关退款调用各 1 次：替身按幂等键重放，重放不记调用
    expect(payments.refunds.map((call) => call.ledgerEntryId).sort()).toEqual(
      [...seeded.entryIds].sort(),
    );
  });

  it("快照撕裂（B 的 due 含 e1、outcomes 已见 A 落的 e1）：恰好一条 jobRefunded，e1 不留退避，每条分录一行退款、网关各调用一次（#4027）", async () => {
    // 上一条用例靠 CI 时序偶发的交错，这里用 barrier 钉死：A 的
    // recordGatewayRefund 等 B 的 listPendingRefundEntries 返回后才落库；
    // B 的 listGatewayRefundOutcomes 等 A 落完才读。B 的 due 里还有 e1，
    // outcomes 却已见 A 落的 e1——旧逻辑 B 按扣过 e1 的余额退 e1，同键
    // 不同金额撞 idempotency_error、写 Job 级退避，两轮都没人占位。只改
    // 这两个实例上的方法，只在第一轮生效
    const payments = new FakePaymentGateway();
    const seeded = await seedTwoEntries(payments);
    const [e1] = seeded.entryIds;
    let releaseBListed!: () => void;
    const bListed = new Promise<void>((resolve) => {
      releaseBListed = resolve;
    });
    let releaseARecorded!: () => void;
    const aRecorded = new Promise<void>((resolve) => {
      releaseARecorded = resolve;
    });
    let aHooked = false;
    let bListHooked = false;
    let bOutcomesHooked = false;
    const hookedA = Object.create(repoA) as PostgresRepository;
    hookedA.recordGatewayRefund = async (record) => {
      if (aHooked) {
        return repoA.recordGatewayRefund(record);
      }
      aHooked = true;
      await bListed;
      await repoA.recordGatewayRefund(record);
      releaseARecorded();
    };
    const hookedB = Object.create(repoB) as PostgresRepository;
    hookedB.listPendingRefundEntries = async (limit, now) => {
      const result = await repoB.listPendingRefundEntries(limit, now);
      if (!bListHooked) {
        bListHooked = true;
        releaseBListed();
      }
      return result;
    };
    hookedB.listGatewayRefundOutcomes = async (jobIds) => {
      if (!bOutcomesHooked) {
        bOutcomesHooked = true;
        await aRecorded;
      }
      return repoB.listGatewayRefundOutcomes(jobIds);
    };
    const notifierA = new FakeNotifier();
    const notifierB = new FakeNotifier();
    const ruleA = refundDispatchRule({
      repo: hookedA,
      payments,
      notifier: notifierA,
      limit: 1,
    });
    const ruleB = refundDispatchRule({
      repo: hookedB,
      payments,
      notifier: notifierB,
    });
    // 本文件没有全局的 restoreAllMocks：替身在两轮跑完后当场还原
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await Promise.all([ruleA(AT), ruleB(AT)]);
      await Promise.all([ruleA(AT), ruleB(AT)]);
    } finally {
      error.mockRestore();
    }

    // barrier 都走到了：确实造出了撕裂的快照
    expect([aHooked, bListHooked, bOutcomesHooked]).toEqual([true, true, true]);
    const refunds = [...notifierA.items, ...notifierB.items]
      .filter((item) => item.event.kind === "jobRefunded")
      .map(({ userId, event }) => ({ userId, event }));
    expect(refunds).toEqual([
      {
        userId: "requester-1",
        event: { kind: "jobRefunded", jobId: seeded.jobId },
      },
    ]);
    // 每条分录恰好一行 gateway_refunds（含作废的也只有一行）
    const rows = await poolA.query(
      "select ledger_entry_id from gateway_refunds",
    );
    expect(rows.rows.map((row) => row.ledger_entry_id).sort()).toEqual(
      [...seeded.entryIds].sort(),
    );
    // e1 没有被误记退避
    const attempts = await poolA.query(
      "select ledger_entry_id from refund_dispatch_attempts where ledger_entry_id = $1",
      [e1],
    );
    expect(attempts.rows).toEqual([]);
    // 网关每条分录只调用一次
    expect(payments.refunds.map((call) => call.ledgerEntryId).sort()).toEqual(
      [...seeded.entryIds].sort(),
    );
  });
});

// #3719（#3656 拆 4，场景验收）：网关外先退 50.00 再取消 129.70 的单，
// 派发和两个读侧在 PG 上金额一致——派发按可退余额封顶退 79.70、差额
// 照写 40.30 / 6.00 / 3.70；运营流水 Totals 把差额拆成网关外已退 50.00
// + 剩余差额 0；发单方详情同口径抵扣后三行全部已退。单侧行为 InMemory
// 已覆盖（refund-dispatch.test.ts 的 #3717 用例），这里只补三处串起来
// 的一致性。只测不改：三处不一致就是前面子票的缺陷。
describePg("多来源分录的换键计数：键只往前推，整条退完才清退避记录（PG，#3776 人审 N1）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  // 分录产生的时刻与三轮派发的时间（第 2 轮是第 1 轮的 10 秒退避到点）
  const ENTRY_AT = new Date("2026-06-02T09:30:00.000Z");
  const ROUND_1_AT = new Date("2026-06-02T10:00:00.000Z");
  const ROUND_2_AT = new Date("2026-06-02T10:00:10.000Z");
  const ROUND_3_AT = new Date("2026-06-02T10:00:30.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await pool.end();
  });

  /**
   * Top-up X（实收 1_262）在前、首次付款 Y 在后的分录 2_000（拆成
   * X 1_262 + Y 738），跑完第 1 轮：X 用原键被答余额不足，换键计数推到
   * 1。之后网关不再报余额不足（X 原键上缓存的拒绝还在，同 Stripe）
   */
  async function afterRoundOne(payments: FakePaymentGateway) {
    const initial = await payments.createPaymentIntent({
      jobId: "job-n1",
      amount: 10_500,
    });
    await payments.succeed(initial.id);
    const job = await repo.saveJobAwaitingPayment(openJob("多来源分录"), {
      price: 10_000,
      fee: 500,
    });
    await repo.setJobPaymentIntent(job.id, initial.id);
    expect(await repo.settleJobPayment(job.id, "succeeded", [])).toBe(true);
    // Top-up 在分录产生之前生效：分录按来源拆着退
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: 11_200,
      amount: 1_200,
      fee: 62,
    });
    const topUpIntent = await payments.createTopUpPaymentIntent({
      jobId: job.id,
      topUpId: topUp.id,
      amount: 1_262,
    });
    await payments.succeed(topUpIntent.id);
    await repo.setTopUpPaymentIntent(topUp.id, topUpIntent.id);
    await repo.applyTopUpPriceChange(
      topUp.id,
      { status: "open", price: 10_000 },
      [],
      new Date(ENTRY_AT.getTime() - 60_000),
    );
    const entry = await repo.appendLedgerEntry({
      at: ENTRY_AT,
      from: `SECURED:${job.id}`,
      to: "REQUESTER:requester-1",
      amount: 2_000,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });
    payments.rejectRefundsFor(
      topUpIntent.id,
      new RefundBalanceInsufficientError("balance_insufficient"),
    );
    const notifier = new FakeNotifier();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refund = vi.spyOn(payments, "refund");
    /** 某个来源第 n 把键：n = 0 是原键 */
    const keyOf = (paymentIntentId: string, n: number) =>
      `${entry.id}:${paymentIntentId}${n > 0 ? `:b${n}` : ""}`;
    /** 调网关的入参，按调用顺序：[PI, 金额, 幂等键] */
    const calls = () =>
      refund.mock.calls.map(([input]) => [
        input.paymentIntentId,
        input.amount,
        input.idempotencyKey,
      ]);
    /** 网关侧真实建出的退款：[PI, 金额, 幂等键]，按建出的顺序 */
    const gatewayRefunds = () =>
      payments.refunds.map((item) => [
        item.paymentIntentId,
        item.amount,
        item.idempotencyKey,
      ]);
    /** 账上落了的 parts：[PI, 金额] */
    const parts = async () =>
      (await repo.listGatewayRefundParts([job.id])).map((part) => [
        part.paymentIntentId,
        part.amount,
      ]);
    const runAt = (at: Date) =>
      refundDispatchRule({ repo, payments, notifier })(at);

    // 第 1 轮：只有 X 用原键调了一次，被答余额不足
    await runAt(ROUND_1_AT);
    expect(calls()).toEqual([[topUpIntent.id, 1_262, keyOf(topUpIntent.id, 0)]]);
    expect(await repo.getRefundDispatchAttempt(entry.id)).toEqual({
      attempts: 1,
      nextAttemptAt: ROUND_2_AT,
      lastErrorKind: "balance_insufficient",
      balanceRetryN: 1,
    });
    // 充值：网关不再报余额不足
    payments.clearRefundRejections();
    return {
      jobId: job.id,
      entryId: entry.id,
      topUpIntentId: topUpIntent.id,
      initialIntentId: initial.id,
      notifier,
      error,
      refund,
      keyOf,
      calls,
      gatewayRefunds,
      parts,
      runAt,
    };
  }

  /** 两种情形里整条分录退完之后应有的样子：网关与账上各一笔、键不回退 */
  async function expectEachSourceRefundedOnce(
    probe: Awaited<ReturnType<typeof afterRoundOne>>,
  ) {
    const { topUpIntentId, initialIntentId, keyOf } = probe;
    const xKey1 = keyOf(topUpIntentId, 1);
    const yKey1 = keyOf(initialIntentId, 1);
    // 网关上每个来源只有一笔退款，都是 :b1 那把键建出来的：Y 的原键从
    // 没用过（第 1 轮失败的是 X）
    expect(probe.gatewayRefunds()).toEqual([
      [topUpIntentId, 1_262, xKey1],
      [initialIntentId, 738, yKey1],
    ]);
    expect(await probe.parts()).toEqual([
      [topUpIntentId, 1_262],
      [initialIntentId, 738],
    ]);
    // 整条分录退完，退避记录才清掉
    expect(await repo.getRefundDispatchAttempt(probe.entryId)).toBeNull();
    // 没转失败：没有 refund-failed 告警
    expect(
      probe.error.mock.calls
        .map(([message]) => String(message))
        .filter((line) => line.startsWith("[ops-alert] refund-failed")),
    ).toEqual([]);
    expect(
      probe.notifier.items.map((item) => ({
        userId: item.userId,
        event: item.event,
      })),
    ).toEqual([
      { userId: "requester-1", event: { kind: "jobRefunded", jobId: probe.jobId } },
    ]);
  }

  it("X 用 :b1 退成后，Y 用 :b1 在网关上已退成但调用超时：退避记录留在计数 1，下一轮 Y 仍用 :b1 重放补落记录；X、Y 在网关上各只有一笔退款", async () => {
    const payments = new FakePaymentGateway();
    const probe = await afterRoundOne(payments);
    const { topUpIntentId, initialIntentId, keyOf, entryId, jobId } = probe;
    const xKey1 = keyOf(topUpIntentId, 1);
    const yKey1 = keyOf(initialIntentId, 1);
    const roundOne = [topUpIntentId, 1_262, keyOf(topUpIntentId, 0)];

    // 第 2 轮：X 用 :b1 退成、落 part。Y 用 :b1 在网关上也建出了退款，
    // 但调用方拿到的是超时（钱可能其实已经退出去）
    const realRefund = FakePaymentGateway.prototype.refund;
    let timedOut = false;
    probe.refund.mockImplementation(async (input) => {
      const result = await realRefund.call(payments, input);
      if (input.paymentIntentId === initialIntentId && !timedOut) {
        timedOut = true;
        throw new Error("gateway timeout");
      }
      return result;
    });
    await probe.runAt(ROUND_2_AT);
    expect(probe.calls()).toEqual([
      roundOne,
      [topUpIntentId, 1_262, xKey1],
      [initialIntentId, 738, yKey1],
    ]);
    // 账上只落了 X 的 part；Y 在网关上有一笔、账上还没有
    expect(await probe.parts()).toEqual([[topUpIntentId, 1_262]]);
    expect(
      probe.error.mock.calls.map(([message]) => String(message)),
    ).toContain(
      `refund dispatch failed for entry ${entryId} (job ${jobId}, paymentIntent ${initialIntentId}): Error`,
    );
    // X 落了 part 不能把整条分录的退避记录清掉（Y 还没退完）；Y 的超时
    // 重新记的这一行，换键计数也必须还在 1——落回 0 的话下一轮 Y 会用
    // 从没用过的原键，而 :b1 那笔钱已经退了
    expect(await repo.getRefundDispatchAttempt(entryId)).toEqual({
      attempts: 2,
      nextAttemptAt: ROUND_3_AT,
      lastErrorKind: "Error",
      balanceRetryN: 1,
    });

    // 第 3 轮：只重试 Y，用的还是 :b1——网关重放那笔已建出的退款
    await probe.runAt(ROUND_3_AT);
    expect(probe.calls()).toEqual([
      roundOne,
      [topUpIntentId, 1_262, xKey1],
      [initialIntentId, 738, yKey1],
      [initialIntentId, 738, yKey1],
    ]);
    await expectEachSourceRefundedOnce(probe);
  });

  it("X 用 :b1 退成后，Y 用 :b1 在网关上退成了、但落 part 失败：退避记录不清，下一轮 Y 仍用 :b1 重放补落记录；X、Y 在网关上各只有一笔退款", async () => {
    const payments = new FakePaymentGateway();
    const probe = await afterRoundOne(payments);
    const { topUpIntentId, initialIntentId, keyOf, entryId, jobId } = probe;
    const xKey1 = keyOf(topUpIntentId, 1);
    const yKey1 = keyOf(initialIntentId, 1);
    const roundOne = [topUpIntentId, 1_262, keyOf(topUpIntentId, 0)];

    // 第 2 轮：X 的 part 落库成功；Y 在网关上退成了，轮到它落 part 时
    // 数据库报错（X 那次放行，Y 那次失败）
    const realRecord = repo.recordGatewayRefundPart.bind(repo);
    vi.spyOn(repo, "recordGatewayRefundPart")
      .mockImplementationOnce((input) => realRecord(input))
      .mockRejectedValueOnce(new Error("db down"));
    await probe.runAt(ROUND_2_AT);
    expect(probe.calls()).toEqual([
      roundOne,
      [topUpIntentId, 1_262, xKey1],
      [initialIntentId, 738, yKey1],
    ]);
    expect(await probe.parts()).toEqual([[topUpIntentId, 1_262]]);
    expect(
      probe.error.mock.calls.map(([message]) => String(message)),
    ).toContain(
      `refund succeeded but record failed for entry ${entryId} (job ${jobId}, paymentIntent ${initialIntentId}, reference ${payments.refunds[1]?.reference}): Error`,
    );
    // X 落了 part 不能把整条分录的退避记录清掉：Y 的 :b1 那笔钱已经退
    // 了，记录一清，下一轮 Y 就按计数 0 用从没用过的原键再退一次。这
    // 种情形没有新的失败可记，全靠这一行没被清
    expect(await repo.getRefundDispatchAttempt(entryId)).toEqual({
      attempts: 1,
      nextAttemptAt: ROUND_2_AT,
      lastErrorKind: "balance_insufficient",
      balanceRetryN: 1,
    });

    // 第 3 轮（下次时间已过）：只重试 Y，用的还是 :b1——网关重放那笔
    // 已建出的退款
    await probe.runAt(ROUND_3_AT);
    expect(probe.calls()).toEqual([
      roundOne,
      [topUpIntentId, 1_262, xKey1],
      [initialIntentId, 738, yKey1],
      [initialIntentId, 738, yKey1],
    ]);
    await expectEachSourceRefundedOnce(probe);
  });
});

describePg("网关外退款后取消：三处金额一致（PG，#3719）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  const NOW = new Date("2026-06-02T09:30:00.000Z");
  // 派发要在取消之后：分录 at 是取消时刻（NOW），规则只派 at 不晚于
  // now 的分录。
  const DISPATCH_AT = new Date("2026-06-02T10:30:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  /** 订单 120.00 / 6.00 / 3.70 并确认付款（造数口径同
   *  refund-dispatch.test.ts 的 setupPaidWithPaymentFee）。时间窗要在
   *  FakeClock 之后，取消与派发不撞过期。 */
  async function seedPaidWithPaymentFee(
    marketplace: ReturnType<typeof withInstantPayment>,
    payments: FakePaymentGateway,
  ) {
    const job = await repo.saveJobAwaitingPayment(
      {
        requesterId: "requester-1",
        title: "网关外退款后取消",
        description: { text: "External refund then cancel", lang: "en" },
        price: 12_000,
        timeWindow: {
          start: new Date("2026-06-03T09:00:00.000Z"),
          end: new Date("2026-06-03T12:00:00.000Z"),
        },
        status: "pendingPayment" as const,
        publishedAt: NOW,
      },
      { price: 12_000, fee: 600, paymentFee: 370 },
    );
    const intent = await payments.createPaymentIntent({
      jobId: job.id,
      amount: 12_970,
    });
    await repo.setJobPaymentIntent(job.id, intent.id);
    await payments.succeed(intent.id);
    await marketplace.confirmJobPayment(job.id, intent.id);
    return { job, intentId: intent.id };
  }

  it("网关外退 50.00 再取消：派发退 79.70、差额 4030/600/370，运营 Totals 与发单方详情同口径，恰好一条 jobRefunded", async () => {
    const clock = new FakeClock(NOW);
    const payments = new FakePaymentGateway();
    const notifier = new FakeNotifier();
    // 默认没有 dueRules：cancelJob 只记账，派发由下面的规则调用推进，
    // 与 e2e 的 advanceRefundsWithInbox 分开造数互不影响。
    const marketplace = withInstantPayment(
      createMarketplace({
        clock,
        repo,
        payments,
        notifier,
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      }),
    );
    const { job, intentId } = await seedPaidWithPaymentFee(
      marketplace,
      payments,
    );
    // 取消前网关外已 succeeded 退 50.00（Stripe 后台手工退、事件先到）
    await repo.recordGatewayRefundEvent({
      refundId: "re_external_3719",
      paymentIntentId: intentId,
      amount: 5_000,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    await marketplace.cancelJob("requester-1", job.id);
    await refundDispatchRule({ repo, payments, notifier })(DISPATCH_AT);

    // 派发侧：共退 129.70 − 50.00 = 79.70，差额写法不变
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([7_970]);
    const entries = await repo.listLedgerEntriesForJob(job.id);
    const entryByMemo = (memo: string) => {
      const entry = entries.find((item) => item.memo === memo);
      if (entry === undefined) {
        throw new Error(`账本里缺退款分录 ${memo}：${job.id}`);
      }
      return entry;
    };
    const priceEntry = entryByMemo("Refund Secured Amount");
    const feeEntry = entryByMemo("Refund Service Fee");
    const payfeeEntry = entryByMemo("Refund Payment Fee");
    // PG 的读出按主键序，与写入先后无关：按 entryAmount 排齐再比，
    // 内容与写法（记录形状）才是不变的部分
    const byEntryAmount = (a: { entryAmount: number }, b: { entryAmount: number }) =>
      a.entryAmount - b.entryAmount;
    expect(
      (await repo.listGatewayRefundOutcomes([job.id])).shortfalls.sort(
        byEntryAmount,
      ),
    ).toEqual(
      [
        {
          ledgerEntryId: priceEntry.id,
          jobId: job.id,
          paymentIntentId: intentId,
          entryAmount: 12_000,
          refundedAmount: 7_970,
          shortfall: 4_030,
        },
        {
          ledgerEntryId: feeEntry.id,
          jobId: job.id,
          paymentIntentId: intentId,
          entryAmount: 600,
          refundedAmount: 0,
          shortfall: 600,
        },
        {
          ledgerEntryId: payfeeEntry.id,
          jobId: job.id,
          paymentIntentId: intentId,
          entryAmount: 370,
          refundedAmount: 0,
          shortfall: 370,
        },
      ].sort(byEntryAmount),
    );

    // 运营流水 Totals（jobLedgerRows，参数组装照运营 loader）：
    // refunded 7970 + 网关外已退 5000 = 12970，剩余差额 0
    const outcomes = await repo.listGatewayRefundOutcomes([job.id]);
    const parts = await repo.listGatewayRefundParts([job.id]);
    const offlineTransfers = await repo.listGuaranteeOfflineTransfers([
      job.id,
    ]);
    const events = await repo.listGatewayRefundEvents();
    const externalRefundIds = new Set(
      events
        .filter((event) => event.origin === "external")
        .map((event) => event.refundId),
    );
    const ledgerOutcomes = { ...outcomes, parts, offlineTransfers };
    const topUpAtMs = new Set<number>();
    const { totals } = jobLedgerRows(
      job.id,
      entries,
      ledgerOutcomes,
      [],
      externalRefundIds,
      topUpAtMs,
      externalRefundsByIntent(events, ledgerOutcomes),
    );
    expect(totals.refundedCents).toBe(7_970);
    expect(totals.refundedOutsidePlatformCents).toBe(5_000);
    expect(totals.refundShortfallCents).toBe(0);

    // 发单方详情同口径（succeededExternalByIntent + offsetExternalRefunds，
    // 配对照路由的私有 refundLineOf / shortfallIntentOf 按 ledgerEntryId
    // 自配）：三行抵扣额依次 4030 / 600 / 370，平台已退 7970 + Stripe
    // 直接退回 5000 = 12970
    const refundByEntry = (entryId: string) =>
      outcomes.refunds.find((record) => record.ledgerEntryId === entryId);
    const shortfallByEntry = (entryId: string) =>
      outcomes.shortfalls.find((record) => record.ledgerEntryId === entryId);
    const lineOf = (entry: { id: string; amount: number }) => ({
      display: refundLineDisplay(
        entry.amount,
        refundByEntry(entry.id),
        shortfallByEntry(entry.id),
      ),
      paymentIntentId: shortfallByEntry(entry.id)?.paymentIntentId ?? null,
    });
    const lines = [lineOf(priceEntry), lineOf(feeEntry), lineOf(payfeeEntry)];
    const recordedReferences = new Set([
      ...outcomes.refunds.map((record) => record.reference),
      ...parts.map((part) => part.reference),
    ]);
    const [jobPrice, serviceFee, paymentFee] = offsetExternalRefunds(
      lines,
      succeededExternalByIntent(events, recordedReferences),
    );
    expect(jobPrice.refundedCents - lines[0].display.refundedCents).toBe(4_030);
    expect(serviceFee.refundedCents - lines[1].display.refundedCents).toBe(600);
    expect(paymentFee.refundedCents - lines[2].display.refundedCents).toBe(370);
    expect(
      jobPrice.refundedCents + serviceFee.refundedCents + paymentFee.refundedCents,
    ).toBe(12_970);
    expect(
      jobPrice.refundedCents +
        serviceFee.refundedCents +
        paymentFee.refundedCents -
        lines.reduce((sum, line) => sum + line.display.refundedCents, 0),
    ).toBe(5_000);

    // 恰好一条 jobRefunded（差额被全部吸收也照发，#3717）；items 是
    // 完整 Notification，投影成 { userId, event } 再比（同 #3298 用例）
    expect(notifier.items).toHaveLength(1);
    expect(
      notifier.items.map(({ userId, event }) => ({ userId, event })),
    ).toEqual([
      { userId: "requester-1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);
  });

  it("派发轮只写了部分差额时 webhook 推来 E 的 succeeded：另有分录还待派发，占不到位、那一刻不发，轮末恰好一条（PG，#3979）", async () => {
    const clock = new FakeClock(NOW);
    const payments = new FakePaymentGateway();
    const notifier = new FakeNotifier();
    const marketplace = withInstantPayment(
      createMarketplace({
        clock,
        repo,
        payments,
        notifier,
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      }),
    );
    const { job, intentId } = await seedPaidWithPaymentFee(
      marketplace,
      payments,
    );
    // 开轮时网关外退款 E 还是 pending（事件先到、没确认）：封顶口径里
    // pending 也算已退，三条分录都退不满、各落一条差额
    await repo.recordGatewayRefundEvent({
      refundId: "re_external_3979",
      paymentIntentId: intentId,
      amount: 5_000,
      origin: "external",
      status: "pending",
      at: NOW,
    });
    await marketplace.cancelJob("requester-1", job.id);

    // 第一条差额落库之后、后两条分录派发之前，webhook 推来 E 的
    // succeeded。webhook 入口这时读到的差额（只有第一条）已被 E 全部
    // 吸收、也没有在途退款，会一直走到占位：靠「还有待派发分录就不
    // 插」占不到位。断言不写在 spy 里（recordShortfall 会把抛错吞掉），
    // 结果记到外面变量
    const recordShortfall = repo.recordGatewayRefundShortfall.bind(repo);
    const shortfallSpy = vi.spyOn(repo, "recordGatewayRefundShortfall");
    // 占位的返回值按先后记下：webhook 入口那次、轮末那次
    const claim = repo.claimJobRefundedNotice.bind(repo);
    const claimed: (string | null)[] = [];
    const claimSpy = vi.spyOn(repo, "claimJobRefundedNotice");
    claimSpy.mockImplementation(async (jobId) => {
      const claimedId = await claim(jobId);
      claimed.push(claimedId);
      return claimedId;
    });
    let notifiedAfterFirstShortfall: number | undefined;
    shortfallSpy.mockImplementation(async (record) => {
      await recordShortfall(record);
      if (shortfallSpy.mock.calls.length === 1) {
        await recordGatewayRefundEvent(
          { repo, notify: { repo, notifier } },
          {
            refundId: "re_external_3979",
            paymentIntentId: intentId,
            amount: 5_000,
            status: "succeeded",
            at: DISPATCH_AT,
          },
        );
        notifiedAfterFirstShortfall = notifier.items.length;
      }
    });
    try {
      await refundDispatchRule({ repo, payments, notifier })(DISPATCH_AT);
    } finally {
      // repo 在同一组用例间共用，spy 不能留给后面的用例
      shortfallSpy.mockRestore();
      claimSpy.mockRestore();
    }

    const payfeeEntry = (await repo.listLedgerEntriesForJob(job.id)).find(
      (entry) => entry.memo === "Refund Payment Fee",
    );
    // 价格行只退出 7970，三条分录的差额 4030 / 600 / 370 合计 5000，正好被 E 吸收
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([7_970]);
    expect(
      (await repo.listGatewayRefundOutcomes([job.id])).shortfalls
        .map((record) => record.shortfall)
        .sort((a, b) => a - b),
    ).toEqual([370, 600, 4_030]);

    // webhook 入口那次占位：返回 null、不发。去掉 claim 里的「还有待派
    // 发分录就不插」，这里会拿到键、通知数变成 1
    expect(notifiedAfterFirstShortfall).toBe(0);
    // 占位的键是 seq 最大的分录，不是最先落差额的那条
    expect(payfeeEntry).toBeDefined();
    expect(claimed).toEqual([null, payfeeEntry?.id]);

    // 轮末差额全部吸收，派发轮占到位、恰好发一条；webhook 那次没占过位
    // 才轮得到它。items 投影成 { userId, event } 再比（同 #3719 用例）
    expect(
      notifier.items.map(({ userId, event }) => ({ userId, event })),
    ).toEqual([
      { userId: "requester-1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);
  });

  // #3985：webhook 入口不在 exclusive("advance") 锁里，「读已登记的退款
  // 号、判差额已吸收」与「占位」之间，财务可能把这笔 succeeded 的网关外
  // 退款 E 登记到同一张 Job 另一条待派发分录上。登记之后 E 的钱记在那条
  // 分录上、差额又露出来，入口手上还是登记前读出的 reference——占位语句
  // 要自己发现库里的 reference 对不上、不插行。真实写库 + 真实占位语句，
  // 只在 PG 跑；入口把读出的集合带进占位（调用侧）见
  // gateway-refund-events.test.ts 的 #3985 用例
  it("webhook 入口读完 reference 之后、占位之前，财务把 E 登记到另一条待派发分录上：占位不插行、不发，之后带一致的集合仍占得到（PG，#3985）", async () => {
    const clock = new FakeClock(NOW);
    const payments = new FakePaymentGateway();
    const notifier = new FakeNotifier();
    const marketplace = withInstantPayment(
      createMarketplace({
        clock,
        repo,
        payments,
        notifier,
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      }),
    );
    const { job, intentId } = await seedPaidWithPaymentFee(
      marketplace,
      payments,
    );
    const external = {
      refundId: "re_external_3985",
      paymentIntentId: intentId,
      amount: 5_000,
    };
    // 开轮时 E 还是 pending：封顶后平台退 7970，三条分录的差额
    // 4030 / 600 / 370 合计 5000（同 #3719 用例）
    await repo.recordGatewayRefundEvent({
      ...external,
      origin: "external",
      status: "pending",
      at: NOW,
    });
    await marketplace.cancelJob("requester-1", job.id);
    await refundDispatchRule({ repo, payments, notifier })(DISPATCH_AT);
    // E 没确认，差额不算吸收：轮末不发、不占位
    expect(notifier.items).toEqual([]);
    const platformReference = (await repo.listGatewayRefundOutcomes([job.id]))
      .refunds[0]?.reference;
    if (platformReference === undefined) {
      throw new Error(`派发轮没有落下平台退款：${job.id}`);
    }
    // 同一张 Job 另一条待派发分录 X（5.00）：轮末之后才出现，财务把 E 登
    // 记到它上面
    const later = await repo.appendLedgerEntry({
      at: DISPATCH_AT,
      from: `SECURED:${job.id}`,
      to: "REQUESTER:requester-1",
      amount: 5_000,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });

    // 造窗口：spy 占位，第一次调用原实现之前先把 E 登记到 X 上——登记
    // 提交在入口「读 reference」与「占位」之间。登记之后 X 不再待派发，
    // 没有 reference 条件的话占位语句其余条件都满足、会插行、会发。每次
    // 占位收到的集合与登记结果都记到外面变量再断言：入口把通知这一步
    // 的抛错吞掉，写在 spy 里的断言失败不会让用例变红；mockRestore 会清
    // 掉 mock.calls
    const claim = repo.claimJobRefundedNotice.bind(repo);
    const claimSpy = vi.spyOn(repo, "claimJobRefundedNotice");
    const received: (readonly string[] | undefined)[] = [];
    let registration: ExternalRefundRegistrationResult | undefined;
    claimSpy.mockImplementation(async (jobId, references) => {
      received.push(references);
      if (received.length === 1) {
        registration = await repo.registerExternalRefund({
          ledgerEntryId: later.id,
          jobId,
          paymentIntentId: intentId,
          amount: external.amount,
          refundId: external.refundId,
          reason: "Stripe 后台手工退的款",
          operatorId: "operator-1",
          at: DISPATCH_AT,
        });
      }
      return claim(jobId, references);
    });
    try {
      await recordGatewayRefundEvent(
        { repo, notify: { repo, notifier } },
        { ...external, status: "succeeded", at: DISPATCH_AT },
      );
    } finally {
      // repo 在同一组用例间共用，spy 不能留给后面的用例
      claimSpy.mockRestore();
    }

    // 入口只占了一次位，带的 reference 只有平台退款那一笔（它读到的集
    // 合）；窗口里的登记确实落了库（库里这时是平台退款 + E）
    expect(received).toEqual([[platformReference]]);
    expect(registration).toEqual({ ok: true });
    // 占位语句发现对不上：不插行、不发
    expect(notifier.items).toEqual([]);
    const notices = await pool.query(
      "select count(*)::int as count from job_refunded_notices where job_id = $1",
      [job.id],
    );
    expect(notices.rows).toEqual([{ count: 0 }]);
    // 占位没写：带着登记后的集合再来仍占得到位，键是 seq 最大的退款分
    // 录（X）——不会因为窗口里那一轮被占过而永远漏发
    expect(
      await repo.claimJobRefundedNotice(job.id, [
        platformReference,
        external.refundId,
      ]),
    ).toBe(later.id);
  });
});

// 并发注册同一 NZBN（#3300，UAT ORG-004）：应用层的「已存在」检查和
// 插入不在同一个原子操作里会漏，organizations_nzbn_unique 是唯一判定
// 点。InMemory 单线程没有真并发，只在 PG 跑（用例名单独列出）。
describePg("并发注册同一 NZBN（PG 专属，#3300）", () => {
  let poolA: Pool;
  let poolB: Pool;

  beforeAll(async () => {
    poolA = new Pool({ connectionString: pgTestUrl() });
    poolB = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(poolA);
  });

  beforeEach(async () => {
    await truncateAll(poolA);
    // 预热两个池的连接（理由同 #375 的两池用例）：poolB 的第一条查询
    // 要先建连接，落在另一方提交之后，竞态会被连接延迟掩盖。
    await Promise.all([poolA.query("SELECT 1"), poolB.query("SELECT 1")]);
  });

  afterAll(async () => {
    await poolA.end();
    await poolB.end();
  });

  it("两池并发 createOrganizationWithAdmin 同一 NZBN（Promise.allSettled）：恰好一次成功，落败方抛 OrganizationNzbnTakenError，组织与成员行各只有一行", async () => {
    const repoA = new PostgresRepository(poolA);
    const repoB = new PostgresRepository(poolB);
    // organization_members 的外键到 users：admin 先建好（同 #247 用例）。
    const admin = await repoA.createUser({
      phone: "+64219993050",
      role: "requester",
    });
    const input = {
      name: "UAT Race Ltd",
      nzbn: "9429039990001",
      createdAt: new Date("2026-12-08T08:00:00.000Z"),
    };

    const results = await Promise.allSettled([
      repoA.createOrganizationWithAdmin(input, admin.id),
      repoB.createOrganizationWithAdmin(input, admin.id),
    ]);

    // 不依赖哪次先落锁：一次成功、一次以业务错误落败（不是 500）。
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      OrganizationNzbnTakenError,
    );

    // 表里该 NZBN 只有 1 行，成员表也只有 1 行（事务回滚到行级）。
    const orgRows = await poolA.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM organizations WHERE nzbn = $1",
      [input.nzbn],
    );
    expect(orgRows.rows[0].n).toBe(1);
    const memberRows = await poolA.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM organization_members",
    );
    expect(memberRows.rows[0].n).toBe(1);
    // admin 名下可见的还是成功那一家。
    expect(await repoA.listOrganizationsForUser(admin.id)).toHaveLength(1);
  });
});

// gateway_refund_events（#2128）的 PG 专属部分：同一退款号的事件并发
// 到达时只落一行（InMemory 单线程没有真并发，只在 PG 跑）。
describePg("gateway_refund_events 并发写（PG 专属，#2128）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  const AT = new Date("2026-06-02T09:30:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  it("同一 refundId 两个首次事件并发写：只落一行，只有一方拿到 previousStatus undefined，另一方拿到先落的 status（#2143 代理验收补充）", async () => {
    // 先并发空转几次预热连接池（同 #1432 用例：冷池下后几个事务排不到
    // 真并发，挡不出竞争）
    await Promise.all(
      [1, 2, 3, 4, 5, 6].map(() => repo.listGatewayRefundEvents()),
    );
    // 多跑几轮，两种落地顺序都会出现；每轮都要满足同一组断言
    for (let round = 0; round < 8; round++) {
      const refundId = `re_concurrent_${round}`;
      const [pending, succeeded] = await Promise.all([
        repo.recordGatewayRefundEvent({
          refundId,
          paymentIntentId: "pi_test_1",
          amount: 12_345,
          origin: "platform",
          status: "pending",
          at: AT,
        }),
        repo.recordGatewayRefundEvent({
          refundId,
          paymentIntentId: "pi_test_1",
          amount: 12_345,
          origin: "platform",
          status: "succeeded",
          at: new Date(AT.getTime() + 1_000),
        }),
      ]);
      // 先落的一方拿到 undefined，后到的一方拿到先落那一方的 status
      const results = [
        { written: "pending", ...pending },
        { written: "succeeded", ...succeeded },
      ];
      const first = results.filter((r) => r.previousStatus === undefined);
      expect(first).toHaveLength(1);
      expect(
        results.find((r) => r.previousStatus !== undefined)?.previousStatus,
      ).toBe(first[0].written);
    }

    const listed = await repo.listGatewayRefundEvents();
    expect(listed).toHaveLength(8);
    // succeeded 的事件时间更晚：不论哪边先落，最终都停在 succeeded
    expect(new Set(listed.map((event) => event.status))).toEqual(
      new Set(["succeeded"]),
    );
  });

  it("终态（failed）落定后再并发写入：status 仍是 failed、updated_at 不变", async () => {
    await repo.recordGatewayRefundEvent({
      refundId: "re_terminal",
      paymentIntentId: "pi_test_1",
      amount: 12_345,
      origin: "platform",
      status: "failed",
      at: AT,
    });
    await Promise.all([
      repo.recordGatewayRefundEvent({
        refundId: "re_terminal",
        paymentIntentId: "pi_test_1",
        amount: 12_345,
        origin: "platform",
        status: "succeeded",
        at: new Date(AT.getTime() + 1_000),
      }),
      repo.recordGatewayRefundEvent({
        refundId: "re_terminal",
        paymentIntentId: "pi_test_1",
        amount: 12_345,
        origin: "external",
        status: "pending",
        at: new Date(AT.getTime() + 2_000),
      }),
    ]);

    const listed = await repo.listGatewayRefundEvents();
    expect(listed).toHaveLength(1);
    expect(listed[0].status).toBe("failed");
    expect(listed[0].updatedAt).toEqual(AT);
    expect(listed[0].origin).toBe("platform");
  });

  it("pending 落定后两条 failed 并发写：只有一方满足首次转失败（写入前不是终态、写入后是），两方返回的 status 都是 failed（#2159 代理验收补充）", async () => {
    await Promise.all(
      [1, 2, 3, 4, 5, 6].map(() => repo.listGatewayRefundEvents()),
    );
    for (let round = 0; round < 8; round++) {
      const refundId = `re_failed_race_${round}`;
      await repo.recordGatewayRefundEvent({
        refundId,
        paymentIntentId: "pi_test_1",
        amount: 12_345,
        origin: "platform",
        status: "pending",
        at: AT,
      });
      const failedEvent = {
        refundId,
        paymentIntentId: "pi_test_1",
        amount: 12_345,
        origin: "platform" as const,
        status: "failed" as const,
        at: new Date(AT.getTime() + 1_000),
      };
      const results = await Promise.all([
        repo.recordGatewayRefundEvent(failedEvent),
        repo.recordGatewayRefundEvent(failedEvent),
      ]);
      expect(results.map((r) => r.status)).toEqual(["failed", "failed"]);
      expect(results.map((r) => r.previousStatus).sort()).toEqual([
        "failed",
        "pending",
      ]);
    }
  });
});

// listAbandonedWorkers 给自动分配排除放弃者用（#1999），#1101：查库
// 次数必须是常数，不是对全表逐条查。
describePg("listAbandonedWorkers 查库次数（PG 专属，#1999）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  it("多张 Job 一次查出，空数组不发查询", async () => {
    // 造 3 条放弃：同一 Worker 时间窗错开（已放弃的行不参与重叠拦截），
    // claim 后走 transition 转 withdrawn + abandonedAt（Job 回 open）。
    const jobIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const startHour = 9 + i * 4;
      const job = await repo.saveJob({
        requesterId: "requester-1",
        title: `放弃单 ${i}`,
        description: { text: "d", lang: "en" },
        price: 10_000,
        timeWindow: {
          start: new Date(`2026-01-05T${String(startHour).padStart(2, "0")}:00:00.000Z`),
          end: new Date(`2026-01-05T${String(startHour + 1).padStart(2, "0")}:00:00.000Z`),
        },
        status: "open",
        publishedAt: new Date("2026-01-01T08:00:00.000Z"),
      });
      const claimed = await repo.claimJob(
        job.id,
        "worker-1",
        new Date("2026-01-05T08:30:00.000Z"),
      );
      if (claimed === undefined) throw new Error("claimJob 意外返回 undefined");
      const abandonedAt = new Date(`2026-01-05T09:0${i}:00.000Z`);
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...claimed, status: "withdrawn", abandonedAt },
          { status: "grabbed", rejections: 0, variations: 0, variationPending: false, disputed: false },
          "open",
          [],
        ),
      ).toBeDefined();
      jobIds.push(job.id);
    }
    const query = vi.spyOn(pool, "query");
    try {
      const abandoned = await repo.listAbandonedWorkers(jobIds);
      expect(abandoned).toHaveLength(3);
      // 一条 WHERE job_id IN (...) AND abandoned_at IS NOT NULL 拿全部，
      // 不随 Job 或 Worker 数量增长
      expect(query).toHaveBeenCalledTimes(1);
      // 空数组不发 SQL
      expect(await repo.listAbandonedWorkers([])).toEqual([]);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });
});

// listLatestJobsForWorkers 给 Favorite / Block 名单页一次取齐每位
// Worker 的最近一张 Job 用（#2259），#1101：查库次数必须是常数，
// 不是逐个 Worker 查。
describePg("listLatestJobsForWorkers 查库次数（PG 专属，#2259）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  it("多张 Job 多个 Worker 一次查出（1 条 SQL），workerIds 为空、形状不合法、ownerId 形状不合法都不发查询", async () => {
    // 同一 Worker 两张 Job 窗口错开（绕开 Time Window 重叠拦截），
    // 验证取的是最近那张；另加一个 Worker 湊两个结果。
    const at = (hhmm: string) => new Date(`2026-01-05T${hhmm}:00.000Z`);
    const saveJob = (n: number, startHour: number) =>
      repo.saveJob({
        requesterId: "requester-1",
        title: `最近一张 ${n}`,
        description: { text: "d", lang: "en" },
        price: 10_000,
        timeWindow: {
          start: new Date(`2026-01-05T${String(startHour).padStart(2, "0")}:00:00.000Z`),
          end: new Date(`2026-01-05T${String(startHour + 1).padStart(2, "0")}:00:00.000Z`),
        },
        status: "open",
        publishedAt: new Date("2026-01-01T08:00:00.000Z"),
      });
    const earlier = await saveJob(1, 9);
    const later = await saveJob(2, 13);
    const other = await saveJob(3, 9);
    expect(await repo.claimJob(earlier.id, "worker-1", at("08:00"))).toBeDefined();
    expect(await repo.claimJob(later.id, "worker-1", at("08:20"))).toBeDefined();
    expect(await repo.claimJob(other.id, "worker-2", at("08:10"))).toBeDefined();

    const query = vi.spyOn(pool, "query");
    try {
      const latest = await repo.listLatestJobsForWorkers(
        "requester-1",
        ["worker-1", "worker-2"],
      );
      expect(latest.get("worker-1")).toEqual({
        jobId: later.id,
        title: "最近一张 2",
        grabbedAt: at("08:20"),
        requesterId: "requester-1",
      });
      expect(latest.get("worker-2")?.jobId).toBe(other.id);
      expect(latest.size).toBe(2);
      // 一条 DISTINCT ON 查询拿全部，不随 Worker 或 Job 数量增长
      expect(query).toHaveBeenCalledTimes(1);

      // workerIds 为空不发 SQL
      expect(await repo.listLatestJobsForWorkers("requester-1", [])).toEqual(
        new Map(),
      );
      expect(query).toHaveBeenCalledTimes(1);

      // 形状不合法的 id 直接过滤、不报错：混着合法的一起查，合法的
      // 照常返回；只剩不合法的返回空 Map，不发 SQL
      const mixed = await repo.listLatestJobsForWorkers("requester-1", [
        "worker-1",
        "worker-1\n",
        "",
      ]);
      expect(mixed.size).toBe(1);
      expect(mixed.has("worker-1")).toBe(true);
      expect(query).toHaveBeenCalledTimes(2);
      expect(
        await repo.listLatestJobsForWorkers("requester-1", ["worker-1\n", ""]),
      ).toEqual(new Map());
      expect(query).toHaveBeenCalledTimes(2);

      // ownerId 形状不合法直接空 Map，不发 SQL
      expect(
        await repo.listLatestJobsForWorkers("requester-1\n", ["worker-1"]),
      ).toEqual(new Map());
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      query.mockRestore();
    }
  });

  // #2263：带 orgIds（本人发布的 Organization Job 也算）仍是一条
  // DISTINCT ON 查询，形状不合法的 orgId 不进 SQL。
  it("带 orgIds 仍是 1 条 SQL，不合法的 orgId 不进 SQL（#2263）", async () => {
    const at = (hhmm: string) => new Date(`2026-01-05T${hhmm}:00.000Z`);
    const ORG_ID = "a4b3c2d1-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
    const saveJob = (
      n: number,
      requesterId: string,
      startHour: number,
      publishedBy?: string,
    ) =>
      repo.saveJob({
        requesterId,
        ...(publishedBy === undefined ? {} : { publishedBy }),
        title: `最近一张 ${n}`,
        description: { text: "d", lang: "en" },
        price: 10_000,
        timeWindow: {
          start: new Date(`2026-01-05T${String(startHour).padStart(2, "0")}:00:00.000Z`),
          end: new Date(`2026-01-05T${String(startHour + 1).padStart(2, "0")}:00:00.000Z`),
        },
        status: "open",
        publishedAt: new Date("2026-01-01T08:00:00.000Z"),
      });
    const personal = await saveJob(1, "requester-1", 9);
    const orgJob = await saveJob(2, ORG_ID, 13, "requester-1");
    expect(await repo.claimJob(personal.id, "worker-1", at("08:00"))).toBeDefined();
    expect(await repo.claimJob(orgJob.id, "worker-1", at("08:20"))).toBeDefined();

    const query = vi.spyOn(pool, "query");
    try {
      // orgIds 里混着形状不合法的：过滤后照常查，Org Job 是最近一张。
      const latest = await repo.listLatestJobsForWorkers(
        "requester-1",
        ["worker-1"],
        [ORG_ID, "worker-1\n", ""],
      );
      expect(latest.get("worker-1")).toEqual({
        jobId: orgJob.id,
        title: "最近一张 2",
        grabbedAt: at("08:20"),
        requesterId: ORG_ID,
      });
      expect(query).toHaveBeenCalledTimes(1);
      // 形状不合法的 orgId 没进 SQL 文本或参数。
      for (const call of query.mock.calls) {
        expect(JSON.stringify(call)).not.toContain("worker-1\n");
      }

      // orgIds 滤完为空：只按个人 Job 查，Org Job 不算，仍 1 条 SQL。
      expect(
        await repo.listLatestJobsForWorkers("requester-1", ["worker-1"], [
          "worker-1\n",
        ]),
      ).toEqual(
        new Map([
          [
            "worker-1",
            {
              jobId: personal.id,
              title: "最近一张 1",
              grabbedAt: at("08:00"),
              requesterId: "requester-1",
            },
          ],
        ]),
      );
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      query.mockRestore();
    }
  });
});

// listLatestJobsForWorkersByOwner 给 Favorite / Block 名单页按 (Worker,
// 所属方) 一次取齐各自的最近一张 Job 用（#3896），#1101：查库次数必须是
// 常数，不逐个 Worker、也不逐个所属方查。
describePg("listLatestJobsForWorkersByOwner 查库次数（PG 专属，#3896）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  it("每位 Worker、每个所属方各一条，始终 1 条 SQL，Worker 或 Job 变多次数不变；空列表与形状不合法的 id 不发查询", async () => {
    const ORG_ID = "a4b3c2d1-f1a0-4b8c-9d0e-1f2a3b4c5d6e";
    const base = Date.parse("2026-01-05T08:00:00.000Z");
    type Item = {
      jobId: string;
      title: string;
      grabbedAt: Date;
      requesterId: string;
    };
    // 期望结果跟着建单同步维护：每个 (workerId, 所属方) 下只有最近一张
    //（后建的后 Grab，覆盖前一张）。
    const expected = new Map<string, Map<string, Item>>();
    let n = 0;
    /** 第 n 张 Job 被这位 Worker 接下：时间窗与 Grab 时刻都随 n 递增
     *  （同一 Worker 的时间窗互不重叠，否则仓库层 Grab 会拒）。
     *  recorded 为 false 的是不该进结果的无关数据。 */
    async function saveClaimedJob(
      requesterId: string,
      publishedBy: string | undefined,
      workerId: string,
      recorded = true,
    ): Promise<void> {
      n += 1;
      const job = await repo.saveJob({
        requesterId,
        ...(publishedBy === undefined ? {} : { publishedBy }),
        title: `最近一张 ${n}`,
        description: { text: "d", lang: "en" },
        price: 10_000,
        timeWindow: {
          start: new Date(base + n * 3_600_000),
          end: new Date(base + (n + 1) * 3_600_000),
        },
        status: "open",
        publishedAt: new Date("2026-01-01T08:00:00.000Z"),
      });
      const grabbedAt = new Date(base + n * 60_000);
      expect(await repo.claimJob(job.id, workerId, grabbedAt)).toBeDefined();
      if (!recorded) {
        return;
      }
      let byOwner = expected.get(workerId);
      if (byOwner === undefined) {
        byOwner = new Map();
        expected.set(workerId, byOwner);
      }
      byOwner.set(requesterId, {
        jobId: job.id,
        title: job.title,
        grabbedAt,
        requesterId,
      });
    }

    // 小数据：worker-1 有个人单与企业单各一张，worker-2 只有企业单。
    await saveClaimedJob("requester-1", undefined, "worker-1");
    await saveClaimedJob(ORG_ID, "requester-1", "worker-1");
    await saveClaimedJob(ORG_ID, "requester-1", "worker-2");
    const firstWorkerIds = ["worker-1", "worker-2"];

    const query = vi.spyOn(pool, "query");
    /** run 期间 pool 发了几条查询（种数据期间 spy 也在计数，所以比前后
     *  差值）。 */
    async function queriesDuring(run: () => Promise<unknown>) {
      const before = query.mock.calls.length;
      await run();
      return query.mock.calls.length - before;
    }
    try {
      const small = await repo.listLatestJobsForWorkersByOwner(
        "requester-1",
        firstWorkerIds,
        [ORG_ID],
      );
      expect(small).toEqual(expected);
      // 一条 DISTINCT ON 查询拿全部。
      expect(await queriesDuring(() =>
        repo.listLatestJobsForWorkersByOwner(
          "requester-1",
          firstWorkerIds,
          [ORG_ID],
        ),
      )).toBe(1);

      // 大数据（量比上面大一个量级）：两位 Worker 名下各再多 10 张个人
      // 单与 10 张企业单、名单里再多 20 位 Worker（各一张企业单），另加
      // 20 位不在名单里的 Worker 接别人的个人单。
      for (let i = 0; i < 10; i += 1) {
        await saveClaimedJob("requester-1", undefined, "worker-1");
        await saveClaimedJob(ORG_ID, "requester-1", "worker-1");
        await saveClaimedJob(ORG_ID, "requester-1", "worker-2");
        await saveClaimedJob(
          "requester-9",
          undefined,
          `worker-unrelated-${i}`,
          false,
        );
      }
      const extraWorkerIds = Array.from(
        { length: 20 },
        (_, i) => `worker-extra-${i}`,
      );
      for (const workerId of extraWorkerIds) {
        await saveClaimedJob(ORG_ID, "requester-1", workerId);
      }
      const allWorkerIds = [...firstWorkerIds, ...extraWorkerIds];

      // 结果是每个 (Worker, 所属方) 下最近的那张，次数仍是 1。
      const big = await repo.listLatestJobsForWorkersByOwner(
        "requester-1",
        allWorkerIds,
        [ORG_ID],
      );
      expect(big).toEqual(expected);
      expect(big.size).toBe(22);
      expect(big.get("worker-1")?.size).toBe(2);
      expect(big.has("worker-unrelated-0")).toBe(false);
      const afterBig = query.mock.calls.length;
      expect(
        await queriesDuring(() =>
          repo.listLatestJobsForWorkersByOwner(
            "requester-1",
            allWorkerIds,
            [ORG_ID],
          ),
        ),
      ).toBe(1);

      // 空列表、形状不合法的 workerId / ownerId：空 Map，不发 SQL。
      expect(
        await repo.listLatestJobsForWorkersByOwner("requester-1", []),
      ).toEqual(new Map());
      expect(
        await repo.listLatestJobsForWorkersByOwner("requester-1", [
          "worker-1\n",
          "",
        ]),
      ).toEqual(new Map());
      expect(
        await repo.listLatestJobsForWorkersByOwner("requester-1\n", [
          "worker-1",
        ]),
      ).toEqual(new Map());
      expect(query.mock.calls.length).toBe(afterBig + 1);

      // workerIds、orgIds 里混着形状不合法的：过滤后照常查，仍 1 条
      // SQL；不合法的串不进 SQL 文本或参数。
      let mixed: Map<string, Map<string, unknown>> | undefined;
      expect(
        await queriesDuring(async () => {
          mixed = await repo.listLatestJobsForWorkersByOwner(
            "requester-1",
            ["worker-1", "worker-1\n", ""],
            [ORG_ID, "worker-1\n", ""],
          );
        }),
      ).toBe(1);
      expect(mixed).toEqual(new Map([["worker-1", expected.get("worker-1")]]));
      for (const call of query.mock.calls.slice(afterBig + 1)) {
        expect(JSON.stringify(call)).not.toContain("worker-1\n");
      }
    } finally {
      query.mockRestore();
    }
  });
});

// listJobOpenPhases 给自动抢单规则一次查出多张 Job 的开放阶段用
//（#2077），#1101：查库次数必须是常数，不是逐张查。
describePg("listJobOpenPhases 查库次数（PG 专属，#2077）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  it("多张 Job 一次查出，空数组不发查询", async () => {
    const jobIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const job = await repo.saveJob({
        requesterId: "requester-1",
        title: `开放阶段 ${i}`,
        description: { text: "d", lang: "en" },
        price: 10_000,
        timeWindow: {
          start: new Date("2026-01-05T09:00:00.000Z"),
          end: new Date("2026-01-05T10:00:00.000Z"),
        },
        status: "open",
        publishedAt: new Date("2026-01-01T08:00:00.000Z"),
      });
      await repo.saveJobOpenPhase(job.id, {
        favoriteUntil: new Date("2026-01-01T08:30:00.000Z"),
        priorityUntil: new Date("2026-01-01T08:40:00.000Z"),
      });
      jobIds.push(job.id);
    }
    const query = vi.spyOn(pool, "query");
    try {
      const phases = await repo.listJobOpenPhases(jobIds);
      expect(phases.size).toBe(3);
      // 一条 WHERE job_id IN (...) 拿全部，不随 open Job 数量增长
      expect(query).toHaveBeenCalledTimes(1);
      // 空数组不发 SQL
      expect(await repo.listJobOpenPhases([])).toEqual(new Map());
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });
});

// 开放阶段的边界可能来自 SQL now()（微秒精度，管不住插库来源与存量
// 行）：JS Date 只有毫秒，读回截断后与库里的值做等值比较永远对不上，
// 标记写不进去，规则每轮重推、调度被自己的 NOTIFY 唤醒成紧循环
//（#3690 拆 1）。markJobOpenPhasePushed 按毫秒截断比较——去掉
// date_trunc 本块变红。微秒只在 PG 专属测：契约在 InMemory 上表达
// 不出（repository-contract.ts 的「边界值不一致时不写」只测整毫秒）。
describePg("markJobOpenPhasePushed 边界带微秒（PG 专属，#3690）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  let clock: FakeClock;
  let notifier: FakeNotifier;

  const NOW = new Date("2026-12-08T08:00:00.000Z");
  const FAVORITE_UNTIL = new Date("2026-12-08T08:10:00.000Z");
  const PRIORITY_UNTIL = new Date("2026-12-08T08:20:00.000Z");
  // 规则的推进时刻：已跨过两个边界。
  const ROUND_1 = new Date("2026-12-08T08:30:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
    clock = new FakeClock(ROUND_1);
    notifier = new FakeNotifier();
  });

  /** 一张已首轮推送的 open Job，阶段边界用原生 SQL 加上 micros 微秒，
      模拟 SQL now() 直接写入的来源（saveJobOpenPhase 只收 JS Date，
      只能存整毫秒）。返回 jobId。 */
  async function jobWithMicrosecondPhase(
    micros: number,
  ): Promise<string> {
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const job = await repo.saveJob({
      requesterId: requester.id,
      title: "微秒边界",
      description: { text: "d", lang: "en" },
      price: 10_000,
      timeWindow: {
        start: new Date("2026-12-09T09:00:00.000Z"),
        end: new Date("2026-12-09T12:00:00.000Z"),
      },
      status: "open",
      publishedAt: NOW,
      // 首轮推送在两个边界之前：边界对它是「待推」。
      newJobPushedAt: new Date("2026-12-08T08:05:00.000Z"),
    });
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: FAVORITE_UNTIL,
      priorityUntil: PRIORITY_UNTIL,
    });
    await pool.query(
      "UPDATE job_open_phases SET favorite_until = favorite_until + interval '1 microsecond' * $1, priority_until = priority_until + interval '1 microsecond' * $1 WHERE job_id = $2",
      [micros, job.id],
    );
    return job.id;
  }

  /** 组装推送规则，onPhaseAdvanced 用 spy（生产接线里它发 NOTIFY，
      不再调它 = 不再发信号）；run(now) 推进一轮。 */
  function makeRule(): {
    run: (now: Date) => Promise<void>;
    advanced: ReturnType<typeof vi.fn>;
  } {
    const advanced = vi.fn();
    const rule = openPhasePushRule({
      repo,
      notifier,
      clock,
      onPhaseAdvanced: advanced,
    });
    return { run: (now: Date) => rule(now), advanced };
  }

  it.each([
    { micros: 123456, label: "123456 微秒" },
    { micros: 123999, label: "123999 微秒（读回截断不四舍五入）" },
  ])(
    "边界带微秒（$label）：一轮推送后两列标记写入，再推进不再调 onPhaseAdvanced",
    async ({ micros }) => {
      const jobId = await jobWithMicrosecondPhase(micros);

      const { run, advanced } = makeRule();
      await run(ROUND_1);
      expect(advanced).toHaveBeenCalledTimes(1);
      const { rows } = await pool.query(
        "SELECT favorite_pushed_at, priority_pushed_at FROM job_open_phases WHERE job_id = $1",
        [jobId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].favorite_pushed_at).not.toBeNull();
      expect(rows[0].priority_pushed_at).not.toBeNull();

      // 时钟拨过边界之后再推进两轮：标记已在，没有待推边界——不调
      // onPhaseAdvanced（不发 NOTIFY），调度器不被自己唤醒空转。
      const round2 = new Date("2026-12-08T09:00:00.000Z");
      clock.set(round2);
      await run(round2);
      const round3 = new Date("2026-12-08T09:30:00.000Z");
      clock.set(round3);
      await run(round3);
      expect(advanced).toHaveBeenCalledTimes(1);
      expect(notifier.items).toHaveLength(0);
    },
  );

  it("123999 微秒读回截断到 .123（不四舍五入），截断值就是标记的比较值", async () => {
    const jobId = await jobWithMicrosecondPhase(123999);
    const phase = await repo.getJobOpenPhase(jobId);
    expect(phase?.favoriteUntil?.toISOString()).toBe(
      "2026-12-08T08:10:00.123Z",
    );
    expect(phase?.priorityUntil?.toISOString()).toBe(
      "2026-12-08T08:20:00.123Z",
    );
  });
});

// listActiveOpenJobPhases（#3485，#3299）：抢单列表每个请求读一遍生效
// 阶段，表随历史单增长，计划必须走两个截止时间列的新索引（BitmapOr），
// 不许对 job_open_phases 全表扫。契约用例只看返回结果，这里 spy 连接池
// 拿到 SQL 与参数，原样送 EXPLAIN 锁住计划——去掉 schema 上的索引声明
// 该用例变红（迁移也没了，断言的索引名不出现）。
describePg("listActiveOpenJobPhases EXPLAIN（PG 专属，#3485）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  // 压测时刻：造数与调用共用，过期 / 生效相对它取值。
  const NOW = new Date("2026-12-29T12:00:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  it("EXPLAIN 计划走两个截止时间索引、job_open_phases 无 Seq Scan", async () => {
    // 表里先有规模：4040 张 open Job，4040 条阶段记录——4000 条已过期
    //（历史单的常态）+ 40 条生效。jobs 全 open：非 open 的 Job 多了
    // 规划器可能改走 jobs_open_seq_idx + job_open_phases_pkey 嵌套循
    // 环，两个新索引就照不到。时间相对 NOW 取值，与调用的 now 参数同
    // 口径，规划器按真实值从统计里估出「生效 ≈ 1%」。
    await pool.query(
      `INSERT INTO users (id, phone, role, created_at)
       VALUES ('explain-requester', '+64210009999', 'requester', $1)`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO jobs (id, requester_id, title, description, price, status,
          time_window_start, time_window_end, published_at)
       SELECT 'explain-job-' || g, 'explain-requester', '压测',
          '{"text":"d","lang":"en"}', 10000, 'open', $1, $1, $1
       FROM generate_series(1, 4040) AS g`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO job_open_phases (job_id, favorite_until, priority_until)
       SELECT 'explain-job-' || g,
          $1::timestamptz - interval '1 day', $1::timestamptz - interval '1 day'
       FROM generate_series(1, 4000) AS g`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO job_open_phases (job_id, favorite_until, priority_until)
       SELECT 'explain-job-' || (4000 + g),
          $1::timestamptz + interval '1 day', $1::timestamptz + interval '2 days'
       FROM generate_series(1, 40) AS g`,
      [NOW],
    );
    // ANALYZE 刷新统计：truncate 后 reltuples 归 0，不刷新规划器看不见规模差
    await pool.query("ANALYZE jobs, job_open_phases");

    const query = vi.spyOn(pool, "query");
    let sql: { text: string; values: unknown[] } | undefined;
    try {
      const phases = await repo.listActiveOpenJobPhases(NOW);
      // mockRestore 会清掉调用记录：次数与 SQL、参数都得先取
      expect(query).toHaveBeenCalledTimes(1);
      const [call] = query.mock.calls;
      assert(call !== undefined);
      sql = sqlAndValuesOf(call);
      // 返回值就是那 40 条生效阶段
      expect(phases.size).toBe(40);
    } finally {
      query.mockRestore();
    }
    assert(sql !== undefined);

    // EXPLAIN 用 pool.connect() 拿到的同一个 client：SET LOCAL 只在事务里
    // 生效；也不能走 pool.query——那会被 spy 记进调用次数。关 enable_seqscan
    // 把「全表扫」这条路堵死，逼计划在索引之间表态（#1399 同款写法）；
    // 不关 enable_bitmapscan，本查询的 OR 条件要 BitmapOr。
    const client = await pool.connect();
    const nodeTypes: string[] = [];
    const indexNames: string[] = [];
    const relationNames: string[] = [];
    let rolledBack = false;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      const explained = await client.query<{ "QUERY PLAN": unknown }>(
        `EXPLAIN (FORMAT JSON) ${sql.text}`,
        sql.values,
      );
      await client.query("ROLLBACK");
      rolledBack = true;
      const plan = explained.rows[0]?.["QUERY PLAN"];
      assert(Array.isArray(plan));
      // EXPLAIN (FORMAT JSON) 顶层是数组，根节点在元素的 Plan 键里
      const [entry] = plan;
      assert(typeof entry === "object" && entry !== null && "Plan" in entry);
      collectPlanNodes(entry.Plan, nodeTypes, indexNames, relationNames);
    } finally {
      // EXPLAIN 半路抛错也不能把开着一个事务的连接还回池（写法同 #1608
      // 用例：行锁没放开先 ROLLBACK）
      if (!rolledBack) await client.query("ROLLBACK").catch(() => {});
      client.release();
    }

    // 否定断言之前先断言索引名确实出现：计划坏了（比如改走 pkey 嵌套
    // 循环）不能让「没有 Seq Scan」空过
    expect(indexNames).toContain("job_open_phases_favorite_until_idx");
    expect(indexNames).toContain("job_open_phases_priority_until_idx");
    // job_open_phases 不许出现 Seq Scan
    expect(relationNames).toHaveLength(nodeTypes.length);
    const seqScanOnPhases = nodeTypes.filter(
      (type, i) =>
        type === "Seq Scan" && relationNames[i] === "job_open_phases",
    );
    expect(seqScanOnPhases).toEqual([]);
  });
});

// listOpenJobsStartingBy（#3617，#3615 拆 1）：到期 / 提醒规则每个 tick
// 读一遍 start ≤ until 的开放单，表随历史单增长，计划必须走
// jobs_open_time_window_start_idx，不许对 jobs 全表扫（#3485 同款写法）。
describePg("listOpenJobsStartingBy EXPLAIN（PG 专属，#3617）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  // 压测时刻：造数与调用共用，start 相对它取值。
  const NOW = new Date("2026-12-29T12:00:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  it("EXPLAIN 计划走 jobs_open_time_window_start_idx", async () => {
    // 表里先有规模：4040 张 open Job——4000 张 start 在 until 之后（还
    // 没到期的常态）+ 40 张已到。全 open：混进非 open 单，规划器可能
    // 改走 jobs_open_seq_idx 过滤，新索引就照不到。时间相对 NOW 取值，
    // 与调用的 until 参数同口径，规划器按真实值从统计里估出「已到
    // ≈ 1%」，40 行加排序比扫 4040 行便宜。
    await pool.query(
      `INSERT INTO users (id, phone, role, created_at)
       VALUES ('explain-requester', '+64210009998', 'requester', $1)`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO jobs (id, requester_id, title, description, price, status,
          time_window_start, time_window_end, published_at)
       SELECT 'explain-job-' || g, 'explain-requester', '压测',
          '{"text":"d","lang":"en"}', 10000, 'open',
          $1::timestamptz + interval '1 day', $1::timestamptz + interval '2 days', $1
       FROM generate_series(1, 4000) AS g`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO jobs (id, requester_id, title, description, price, status,
          time_window_start, time_window_end, published_at)
       SELECT 'explain-job-' || (4000 + g), 'explain-requester', '压测',
          '{"text":"d","lang":"en"}', 10000, 'open', $1, $1, $1
       FROM generate_series(1, 40) AS g`,
      [NOW],
    );
    // ANALYZE 刷新统计：truncate 后 reltuples 归 0，不刷新规划器看不见规模差
    await pool.query("ANALYZE jobs");

    const query = vi.spyOn(pool, "query");
    let sql: { text: string; values: unknown[] } | undefined;
    try {
      const jobs = await repo.listOpenJobsStartingBy(NOW);
      // mockRestore 会清掉调用记录：次数与 SQL、参数都得先取
      expect(query).toHaveBeenCalledTimes(1);
      const [call] = query.mock.calls;
      assert(call !== undefined);
      sql = sqlAndValuesOf(call);
      // 返回值就是那 40 张已到的单
      expect(jobs).toHaveLength(40);
    } finally {
      query.mockRestore();
    }
    assert(sql !== undefined);

    // EXPLAIN 用 pool.connect() 拿到的同一个 client：SET LOCAL 只在事务里
    // 生效；也不能走 pool.query——那会被 spy 记进调用次数。关 enable_seqscan
    // 把「全表扫」这条路堵死，逼计划在索引之间表态（#1399 同款写法）。
    const client = await pool.connect();
    const indexNames: string[] = [];
    const nodeTypes: string[] = [];
    let rolledBack = false;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      const explained = await client.query<{ "QUERY PLAN": unknown }>(
        `EXPLAIN (FORMAT JSON) ${sql.text}`,
        sql.values,
      );
      await client.query("ROLLBACK");
      rolledBack = true;
      const plan = explained.rows[0]?.["QUERY PLAN"];
      assert(Array.isArray(plan));
      // EXPLAIN (FORMAT JSON) 顶层是数组，根节点在元素的 Plan 键里
      const [entry] = plan;
      assert(typeof entry === "object" && entry !== null && "Plan" in entry);
      collectPlanNodes(entry.Plan, nodeTypes, indexNames);
    } finally {
      // EXPLAIN 半路抛错也不能把开着一个事务的连接还回池（写法同 #1608
      // 用例：行锁没放开先 ROLLBACK）
      if (!rolledBack) await client.query("ROLLBACK").catch(() => {});
      client.release();
    }

    // 去掉 schema 上的索引声明（迁移也没了）这个断言就变红：不是「计划
    // 里有随便什么索引」，必须是这一个。
    expect(indexNames).toContain("jobs_open_time_window_start_idx");
  });

  it("getJobsByIds 空数组不发查询，四个窄读方法各只发一条查询（#1101）", async () => {
    const saved = await repo.saveJob(openJob("窄读查库次数"));
    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.getJobsByIds([])).toEqual([]);
      expect(query).not.toHaveBeenCalled();

      expect(await repo.getJobsByIds([saved.id])).toHaveLength(1);
      expect(query).toHaveBeenCalledTimes(1);
      await repo.listOpenJobsStartingBy(new Date("2026-12-30T00:00:00.000Z"));
      expect(query).toHaveBeenCalledTimes(2);
      await repo.listJobsByStatus("open");
      expect(query).toHaveBeenCalledTimes(3);
      await repo.listOpenJobsNotPushed();
      expect(query).toHaveBeenCalledTimes(4);
    } finally {
      query.mockRestore();
    }
  });
});

// listRequesterJobsPage（#3623，#3616 拆 1）：Requester 侧列表按
// requester_id 等值 + ORDER BY published_at DESC, id ASC 切页，表随
// 历史单增长，计划必须走 jobs_requester_published_at_id_idx，不许对
// jobs 全表扫或全表排序（#3485 同款写法）。
describePg("listRequesterJobsPage EXPLAIN（PG 专属，#3623）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  // 压测时刻：造数与调用共用。
  const NOW = new Date("2026-12-29T12:00:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  it("EXPLAIN 计划走 jobs_requester_published_at_id_idx，共两条查询（count + 本页）", async () => {
    // 表里先有规模：4040 张 Job——目标 Requester 只占 40 张，其余 4000
    // 张分给三个别的发布主体（企业列表的常态：一个主体只占全表一小
    // 部分）。目标单全 open：混进 paymentFailed 隐藏单会改变选择率估算，
    // 那部分口径由契约用例锁。时间相对 NOW 取值，规划器按真实统计
    // 估出「该主体 ≈ 1%」：走 jobs_requester_published_at_id_idx 只看
    // 40 个索引项且顺序天然对；走 jobs_published_at_id_idx 要扫 4040
    // 项才凑得齐 LIMIT，成本更高。
    await pool.query(
      `INSERT INTO users (id, phone, role, created_at)
       SELECT 'explain-requester-' || g, '+6421000999' || g, 'requester', $1
       FROM generate_series(0, 3) AS g`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO jobs (id, requester_id, title, description, price, status,
          time_window_start, time_window_end, published_at)
       SELECT 'explain-job-' || g,
          'explain-requester-' || (1 + (g % 3)), '压测',
          '{"text":"d","lang":"en"}', 10000, 'open',
          $1::timestamptz + interval '1 day', $1::timestamptz + interval '2 days',
          $1::timestamptz + (g % 3600) * interval '1 second'
       FROM generate_series(1, 4000) AS g`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO jobs (id, requester_id, title, description, price, status,
          time_window_start, time_window_end, published_at)
       SELECT 'explain-job-target-' || g, 'explain-requester-0', '压测',
          '{"text":"d","lang":"en"}', 10000, 'open',
          $1::timestamptz + interval '1 day', $1::timestamptz + interval '2 days',
          $1::timestamptz + (g % 3600) * interval '1 second'
       FROM generate_series(1, 40) AS g`,
      [NOW],
    );
    // ANALYZE 刷新统计：truncate 后 reltuples 归 0，不刷新规划器看不见规模差
    await pool.query("ANALYZE jobs");

    const query = vi.spyOn(pool, "query");
    let pageSql: { text: string; values: unknown[] } | undefined;
    try {
      const page = await repo.listRequesterJobsPage({
        requesterIds: ["explain-requester-0"],
        limit: 50,
        offset: 0,
      });
      // 查库次数固定（#1101）：count 一条、本页一条。
      expect(query).toHaveBeenCalledTimes(2);
      const [, pageCall] = query.mock.calls;
      assert(pageCall !== undefined);
      pageSql = sqlAndValuesOf(pageCall);
      // 返回值就是那 40 张单
      expect(page.jobs).toHaveLength(40);
      expect(page.total).toBe(40);
    } finally {
      query.mockRestore();
    }
    assert(pageSql !== undefined);

    // EXPLAIN 用 pool.connect() 拿到的同一个 client：SET LOCAL 只在事务里
    // 生效；也不能走 pool.query——那会被 spy 记进调用次数。关 enable_seqscan
    // 把「全表扫」这条路堵死，逼计划在索引之间表态（#1399 同款写法）。
    const client = await pool.connect();
    const indexNames: string[] = [];
    const nodeTypes: string[] = [];
    let rolledBack = false;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      const explained = await client.query<{ "QUERY PLAN": unknown }>(
        `EXPLAIN (FORMAT JSON) ${pageSql.text}`,
        pageSql.values,
      );
      await client.query("ROLLBACK");
      rolledBack = true;
      const plan = explained.rows[0]?.["QUERY PLAN"];
      assert(Array.isArray(plan));
      // EXPLAIN (FORMAT JSON) 顶层是数组，根节点在元素的 Plan 键里
      const [entry] = plan;
      assert(typeof entry === "object" && entry !== null && "Plan" in entry);
      collectPlanNodes(entry.Plan, nodeTypes, indexNames);
    } finally {
      // EXPLAIN 半路抛错也不能把开着一个事务的连接还回池（写法同 #1608
      // 用例：行锁没放开先 ROLLBACK）
      if (!rolledBack) await client.query("ROLLBACK").catch(() => {});
      client.release();
    }

    // 去掉 schema 上的索引声明（迁移也没了）这个断言就变红：不是「计划
    // 里有随便什么索引」，必须是这一个。
    expect(indexNames).toContain("jobs_requester_published_at_id_idx");
  });

  it("非法参数抛 RangeError 且不查库（#3623）", async () => {
    const query = vi.spyOn(pool, "query");
    try {
      await expect(
        repo.listRequesterJobsPage({ requesterIds: [], limit: 10, offset: 0 }),
      ).rejects.toThrow(RangeError);
      await expect(
        repo.listRequesterJobsPage({
          requesterIds: ["explain-requester-0"],
          limit: 0,
          offset: 0,
        }),
      ).rejects.toThrow(RangeError);
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
  });
});

describePg("listOpenDisputesPage EXPLAIN（PG 专属，#3794）", () => {
  let pool: Pool;
  let store: PostgresWarrantyClaimStore;

  // 压测时刻：造数与调用共用。
  const NOW = new Date("2026-12-30T12:00:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    store = new PostgresWarrantyClaimStore(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  it("EXPLAIN 计数与分页都走 warranty_disputes_open_seq_idx，共两条查询（count + 本页）", async () => {
    // 表里先有规模：520 条质保 Dispute——500 条已结案（历史行的常态，
    // 会一直累积）+ 20 条未结案。部分索引只收未结案的 20 条，规划器按
    // 真实统计估出「未结案 ≈ 4%」：走 warranty_disputes_open_seq_idx 只
    // 看 20 个索引项；走 warranty_disputes_seq_unique 要扫 520 项才凑得
    // 齐 LIMIT（count 更是全索引扫）。每条 Dispute 独立一条 Assignment /
    // Claim 链（claim_id 唯一，每个 Claim 至多一次）；claim 之外不设外键
    // 的列（job_id）填链上同号的值，满足 NOT NULL 即可。
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at)
       SELECT 'exw-assign-' || g, 'exw-job-' || g, 'worker-1', 'requester-1',
          'accepted', $1::timestamptz
       FROM generate_series(1, 520) AS g`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO warranty_claims (id, assignment_id, job_id, requester_id,
          worker_id, description, status, raised_at, closed_at)
       SELECT 'exw-claim-' || g, 'exw-assign-' || g, 'exw-job-' || g,
          'requester-1', 'worker-1', '{"en":"fix it"}'::jsonb, 'closed',
          $1::timestamptz, $1::timestamptz
       FROM generate_series(1, 520) AS g`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO warranty_disputes (id, claim_id, assignment_id, job_id,
          raised_by, raised_at, statement, resolved_at)
       SELECT 'exw-dispute-' || g, 'exw-claim-' || g, 'exw-assign-' || g,
          'exw-job-' || g, 'requester-1', $1::timestamptz,
          '{"en":"bad repair"}'::jsonb,
          CASE WHEN g <= 500 THEN $1::timestamptz + interval '1 day' END
       FROM generate_series(1, 520) AS g`,
      [NOW],
    );
    // ANALYZE 刷新统计：truncate 后 reltuples 归 0，不刷新规划器看不见规模差
    await pool.query("ANALYZE warranty_disputes");

    const query = vi.spyOn(pool, "query");
    let countSql: { text: string; values: unknown[] } | undefined;
    let pageSql: { text: string; values: unknown[] } | undefined;
    try {
      const page = await store.listOpenDisputesPage({ limit: 10, offset: 0 });
      // 查库次数固定（#1101）：count 一条、本页一条。
      expect(query).toHaveBeenCalledTimes(2);
      const [countCall, pageCall] = query.mock.calls;
      assert(countCall !== undefined);
      assert(pageCall !== undefined);
      countSql = sqlAndValuesOf(countCall);
      pageSql = sqlAndValuesOf(pageCall);
      // 返回值就是那 20 条未结案里的第一页：500 条已结案不进索引也不进计数
      expect(page.disputes).toHaveLength(10);
      expect(page.total).toBe(20);
    } finally {
      query.mockRestore();
    }
    assert(countSql !== undefined);
    assert(pageSql !== undefined);

    // EXPLAIN 用 pool.connect() 拿到的同一个 client：SET LOCAL 只在事务里
    // 生效；也不能走 pool.query——那会被 spy 记进调用次数。关 enable_seqscan
    // 把「全表扫」这条路堵死，逼计划在索引之间表态（#1399 同款写法）。
    const client = await pool.connect();
    const explainPlan = async (statement: { text: string; values: unknown[] }) => {
      const explained = await client.query<{ "QUERY PLAN": unknown }>(
        `EXPLAIN (FORMAT JSON) ${statement.text}`,
        statement.values,
      );
      const plan = explained.rows[0]?.["QUERY PLAN"];
      assert(Array.isArray(plan));
      // EXPLAIN (FORMAT JSON) 顶层是数组，根节点在元素的 Plan 键里
      const [entry] = plan;
      assert(typeof entry === "object" && entry !== null && "Plan" in entry);
      const nodeTypes: string[] = [];
      const indexNames: string[] = [];
      collectPlanNodes(entry.Plan, nodeTypes, indexNames);
      return { nodeTypes, indexNames };
    };
    const plans: Array<[string, Awaited<ReturnType<typeof explainPlan>>]> = [];
    let rolledBack = false;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      plans.push(["count", await explainPlan(countSql)]);
      plans.push(["本页", await explainPlan(pageSql)]);
      await client.query("ROLLBACK");
      rolledBack = true;
    } finally {
      // EXPLAIN 半路抛错也不能把开着一个事务的连接还回池（写法同 #1608
      // 用例：行锁没放开先 ROLLBACK）
      if (!rolledBack) await client.query("ROLLBACK").catch(() => {});
      client.release();
    }

    for (const [label, plan] of plans) {
      // 去掉 schema 上的索引声明（迁移也没了）这个断言就变红：已有
      // seq 唯一索引也能做到「没有 Seq Scan」（走它加 Filter），必须
      // 点名这一个——计数查询期望新索引上的 Index Only / Bitmap 扫描。
      expect(plan.indexNames).toContain("warranty_disputes_open_seq_idx");
      // 两条查询都只碰 warranty_disputes：这张表上不允许任何 Seq Scan
      expect(`${label}: ${plan.nodeTypes.join(",")}`).not.toContain("Seq Scan");
    }
  });
});

// 按单读账本分录走索引（#3513，PG 专属）：ledger_entries 原本只有 id 主
// 键和 seq 唯一索引，claimJobRefundedNotice、listRegistrableRefundEntries
// 按 job_id 过滤都全表扫；账本只追加不删，规模线性增长。EXPLAIN 断言走
// ledger_entries_job_id_seq_idx（#3485 同款写法）。
describePg("claimJobRefundedNotice / listRegistrableRefundEntries EXPLAIN（PG 专属，#3513）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  const AT = new Date("2026-06-02T09:30:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  /** 5 万条退款形状分录分散到 5000 个 job_id（每单 10 条）：统计里单
   *  个 job_id 只占 0.02%，规划器该走索引而不是全表；两用例共用。 */
  async function seedLedger(): Promise<string> {
    await pool.query(
      `INSERT INTO ledger_entries (id, at, from_account, to_account, amount, job_id, memo)
       SELECT 'explain-entry-' || g, $1,
          'SECURED:explain-job-' || ((g % 5000) + 1), 'REQUESTER:requester-1',
          1000, 'explain-job-' || ((g % 5000) + 1), 'Refund Secured Amount'
       FROM generate_series(1, 50000) AS g`,
      [AT],
    );
    // ANALYZE 刷新统计：truncate 后 reltuples 归 0，不刷新规划器看不见规模差
    await pool.query("ANALYZE ledger_entries");
    return "explain-job-1";
  }

  /** 在 client 事务里 EXPLAIN（SET LOCAL 只在事务里生效，#3485 同款）：
   *  关 seqscan 和 bitmapscan（disableBitmapScan=false 时不关，inArray
   *  可能走 BitmapOr，#3485 同款），逼计划在索引之间表态，必须走本票
   *  的索引。 */
  async function explainPlan(
    sql: { text: string; values: unknown[] },
    disableBitmapScan = true,
  ) {
    const client = await pool.connect();
    const nodeTypes: string[] = [];
    const indexNames: string[] = [];
    const relationNames: string[] = [];
    let rolledBack = false;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      if (disableBitmapScan) {
        await client.query("SET LOCAL enable_bitmapscan = off");
      }
      const explained = await client.query<{ "QUERY PLAN": unknown }>(
        `EXPLAIN (FORMAT JSON) ${sql.text}`,
        sql.values,
      );
      await client.query("ROLLBACK");
      rolledBack = true;
      const plan = explained.rows[0]?.["QUERY PLAN"];
      assert(Array.isArray(plan));
      const [entry] = plan;
      assert(typeof entry === "object" && entry !== null && "Plan" in entry);
      collectPlanNodes(entry.Plan, nodeTypes, indexNames, relationNames);
    } finally {
      // EXPLAIN 半路抛错也不能把开着一个事务的连接还回池（写法同 #1608
      // 用例：行锁没放开先 ROLLBACK）
      if (!rolledBack) await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
    return { nodeTypes, indexNames, relationNames };
  }

  /** 断言计划走 ledger_entries_job_id_seq_idx 且 ledger_entries 上没有
   *  Seq Scan：先断言索引名确实出现，计划坏了不能让否定断言空过。 */
  function expectPlanUsesJobIdIndex({
    nodeTypes,
    indexNames,
    relationNames,
  }: {
    nodeTypes: string[];
    indexNames: string[];
    relationNames: string[];
  }) {
    expect(indexNames).toContain("ledger_entries_job_id_seq_idx");
    expect(relationNames).toHaveLength(nodeTypes.length);
    const seqScanOnLedger = nodeTypes.filter(
      (type, i) => type === "Seq Scan" && relationNames[i] === "ledger_entries",
    );
    expect(seqScanOnLedger).toEqual([]);
  }

  /** spy 出方法的 SQL 文本与参数（#3485 同款：mockRestore 清调用记录，
   *  次数与 SQL、参数都得在 try 里先取）。 */
  async function sqlOf(repoCall: () => Promise<unknown>) {
    const query = vi.spyOn(pool, "query");
    try {
      await repoCall();
      expect(query).toHaveBeenCalledTimes(1);
      const [call] = query.mock.calls;
      assert(call !== undefined);
      return sqlAndValuesOf(call);
    } finally {
      query.mockRestore();
    }
  }

  it("claimJobRefundedNotice 的 SQL 走 job_id 索引、ledger_entries 无 Seq Scan", async () => {
    const jobId = await seedLedger();
    const sql = await sqlOf(() => repo.claimJobRefundedNotice(jobId));
    expectPlanUsesJobIdIndex(await explainPlan(sql));
  });

  it("listRegistrableRefundEntries 的 SQL 走 job_id 索引、ledger_entries 无 Seq Scan", async () => {
    const jobId = await seedLedger();
    const sql = await sqlOf(() => repo.listRegistrableRefundEntries(jobId));
    expectPlanUsesJobIdIndex(await explainPlan(sql));
  });

  // #3572：按单读账本分录，同走 ledger_entries_job_id_seq_idx。等值
  // 条件连 bitmapscan 一起关（更严）；inArray 可能走 BitmapOr，只关
  // seqscan（#3485 同款）。
  it("listLedgerEntriesForJob 的 SQL 走 job_id 索引、ledger_entries 无 Seq Scan（#3572）", async () => {
    const jobId = await seedLedger();
    const sql = await sqlOf(() => repo.listLedgerEntriesForJob(jobId));
    expectPlanUsesJobIdIndex(await explainPlan(sql));
  });

  it("listLedgerEntriesForJobs 的 SQL 走 job_id 索引、ledger_entries 无 Seq Scan（#3572）", async () => {
    const jobId = await seedLedger();
    const sql = await sqlOf(() =>
      repo.listLedgerEntriesForJobs([jobId, "explain-job-2"]),
    );
    expectPlanUsesJobIdIndex(await explainPlan(sql, false));
  });

  // 空数组、全非法 id、非法 jobId：返回 [] 且不发查询（#3572，契约
  // 只断结果，发不发查询只有 PG 侧能 spy）。
  it("listLedgerEntriesForJobs 空数组 / 全非法 jobIds、listLedgerEntriesForJob 非法 jobId 不发查询（#3572）", async () => {
    await seedLedger();
    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.listLedgerEntriesForJobs([])).toEqual([]);
      expect(
        await repo.listLedgerEntriesForJobs([
          "\u0000job",
          "job/1",
          "job／1",
          "",
          "x".repeat(129),
        ]),
      ).toEqual([]);
      expect(await repo.listLedgerEntriesForJob("\u0000job")).toEqual([]);
      expect(await repo.listLedgerEntriesForJob("")).toEqual([]);
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
  });
});

// 按账户读账本分录走索引（#3574，PG 专属）：工人收入页、工人订单列表、
// Recovery 规则按 from / to 账户过滤并按 seq 排序，没有索引就是全表扫；
// 账本只追加不删，规模线性增长。OR 查询两列各走一个 (account, seq) 索引
// （BitmapOr 合并，#3485 同款写法）。
describePg("listLedgerEntriesForAccounts EXPLAIN（PG 专属，#3574）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  const AT = new Date("2026-06-02T09:30:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  /** 5 万条分录分散到 5000 个 worker（每账户 10 条，from、to 两列各
   *  约一半）：奇数行是验收转入（to = PAYABLE:<w>），偶数行是打款
   *  （from = PAYABLE:<w>，无 jobId）。查一个账户等于命中两列各 0.02%，
   *  规划器该对两列各走一个索引 BitmapOr 合并，而不是全表。 */
  async function seedLedgerForAccounts(): Promise<string> {
    await pool.query(
      `INSERT INTO ledger_entries (id, at, from_account, to_account, amount, job_id, memo)
       SELECT 'explain-account-' || g, $1,
          CASE WHEN g % 2 = 0
            THEN 'PAYABLE:explain-worker-' || ((g % 5000) + 1)
            ELSE 'SECURED:explain-job-' || ((g % 5000) + 1) END,
          CASE WHEN g % 2 = 0
            THEN 'PAYOUT_PENDING:explain-worker-' || ((g % 5000) + 1)
            ELSE 'PAYABLE:explain-worker-' || ((g % 5000) + 1) END,
          1000,
          CASE WHEN g % 2 = 0 THEN NULL ELSE 'explain-job-' || ((g % 5000) + 1) END,
          'acceptance transfer / payout'
       FROM generate_series(1, 50000) AS g`,
      [AT],
    );
    // ANALYZE 刷新统计：truncate 后 reltuples 归 0，不刷新规划器看不见规模差
    await pool.query("ANALYZE ledger_entries");
    return "explain-worker-1";
  }

  /** 在 client 事务里 EXPLAIN（SET LOCAL 只在事务里生效）：只关
   *  seqscan，不能关 bitmapscan——OR 一般走 BitmapOr。 */
  async function explainPlan(sql: { text: string; values: unknown[] }) {
    const client = await pool.connect();
    const nodeTypes: string[] = [];
    const indexNames: string[] = [];
    const relationNames: string[] = [];
    let rolledBack = false;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      const explained = await client.query<{ "QUERY PLAN": unknown }>(
        `EXPLAIN (FORMAT JSON) ${sql.text}`,
        sql.values,
      );
      await client.query("ROLLBACK");
      rolledBack = true;
      const plan = explained.rows[0]?.["QUERY PLAN"];
      assert(Array.isArray(plan));
      const [entry] = plan;
      assert(typeof entry === "object" && entry !== null && "Plan" in entry);
      collectPlanNodes(entry.Plan, nodeTypes, indexNames, relationNames);
    } finally {
      if (!rolledBack) await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
    return { nodeTypes, indexNames, relationNames };
  }

  /** spy 出方法的 SQL 文本与参数（#3485 同款）。 */
  async function sqlOf(repoCall: () => Promise<unknown>) {
    const query = vi.spyOn(pool, "query");
    try {
      await repoCall();
      expect(query).toHaveBeenCalledTimes(1);
      const [call] = query.mock.calls;
      assert(call !== undefined);
      return sqlAndValuesOf(call);
    } finally {
      query.mockRestore();
    }
  }

  it("listLedgerEntriesForAccounts 的 SQL 走 from / to 两个账户索引、ledger_entries 无 Seq Scan（#3574）", async () => {
    const worker = await seedLedgerForAccounts();
    const sql = await sqlOf(() =>
      repo.listLedgerEntriesForAccounts([`PAYABLE:${worker}`]),
    );
    // 否定断言之前先断言两个索引名确实出现：计划坏了（比如改走 pkey
    // 嵌套循环）不能让「没有 Seq Scan」空过
    const { nodeTypes, indexNames, relationNames } =
      await explainPlan(sql);
    expect(indexNames).toContain("ledger_entries_from_account_seq_idx");
    expect(indexNames).toContain("ledger_entries_to_account_seq_idx");
    expect(relationNames).toHaveLength(nodeTypes.length);
    const seqScanOnLedger = nodeTypes.filter(
      (type, i) => type === "Seq Scan" && relationNames[i] === "ledger_entries",
    );
    expect(seqScanOnLedger).toEqual([]);
  });

  // 空数组：返回 [] 且不发查询（#3574，契约只断结果，发不发查询只有
  // PG 侧能 spy）。
  it("listLedgerEntriesForAccounts 空数组不发查询（#3574）", async () => {
    await seedLedgerForAccounts();
    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.listLedgerEntriesForAccounts([])).toEqual([]);
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
  });
});

// browseOpenJobs 的快照语义（#3360，#3299）：候选与本页完整行必须读
// 同一个 REPEATABLE READ 快照，且事务是 read only。内存 fake 没有
// 事务，契约演不出这两条，只有 PG 能锁住。
describePg("browseOpenJobs 同一快照与 read only（PG 专属，#3360）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  const NOW = new Date("2026-01-05T10:00:00.000Z");

  function openPlumbingJob(title: string): NewJob {
    return {
      ...openJob(title),
      category: {
        categoryId: "plumbing",
        callOutFee: 8_000,
        minPhotos: 2,
        warrantyDays: 90,
        serviceFeeRate: { bps: 500, fixed: 30 },
        evidenceType: "before-after",
      },
    };
  }

  it("categoryIds 为空时不查库（不开事务、不发查询）", async () => {
    const query = vi.spyOn(pool, "query");
    const connect = vi.spyOn(pool, "connect");
    try {
      const { result, pageJobs } = await repo.browseOpenJobs(
        [],
        NOW,
        ({ candidates, activePhases }) => ({
          pageIds: [],
          result: { candidates, activePhases },
        }),
      );
      expect(result.candidates).toEqual([]);
      expect(result.activePhases.size).toBe(0);
      expect(pageJobs).toEqual([]);
      // 事务路径走 pool.connect，普通查询走 pool.query：两条路都不许走。
      expect(query).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
      connect.mockRestore();
    }
  });

  it("pick 执行的位置被并发改成非 open 的单：完整行仍是快照里的 open 版本，不丢单", async () => {
    const first = await repo.saveJob(openPlumbingJob("快照第一张"));
    const second = await repo.saveJob(openPlumbingJob("快照第二张"));

    const blocker = new Client({ connectionString: pgTestUrl() });
    await blocker.connect();
    try {
      // 用 job_open_phases 的 ACCESS EXCLUSIVE 把事务停在「候选已读、
      // 阶段/完整行未读」的位置：候选查询只碰 jobs 不受影响，下一条
      // （开放阶段）会排队等锁。锁在事务开启前占好，快照一定还没定。
      await blocker.query("begin");
      await blocker.query(
        "lock table job_open_phases in access exclusive mode",
      );

      const browse = repo.browseOpenJobs(["plumbing"], NOW, ({
        candidates,
      }) => ({ pageIds: candidates.map((c) => c.id), result: null }));
      // 等事务真的停在等锁上（有别的外来后端在 Lock 等待）：此刻之后
      // 提交的改动必然落在两次读取之间，不会早于快照。
      await vi.waitFor(
        async () => {
          const { rows } = await pool.query(
            "select 1 from pg_stat_activity where wait_event_type = 'Lock' and pid <> pg_backend_pid()",
          );
          expect(rows.length).toBeGreaterThan(0);
        },
        { timeout: 5_000 },
      );
      // 在 pick 执行的位置把 first 改成非 open 并提交。REPEATABLE READ
      // 的快照在候选查询时已定：完整行必须读回 open 版本；换成按每条
      // 语句各读一次（read committed）就会读到 grabbed 而变红。
      await pool.query("update jobs set status = 'grabbed' where id = $1", [
        first.id,
      ]);
      await blocker.query("commit");

      const { pageJobs } = await browse;
      // 不丢单：两张都取回，顺序跟候选（seq）一致，内容是快照版本。
      expect(pageJobs.map((j) => j.id)).toEqual([first.id, second.id]);
      expect(pageJobs.map((j) => j.status)).toEqual(["open", "open"]);
      expect(pageJobs.map((j) => j.title)).toEqual([
        "快照第一张",
        "快照第二张",
      ]);
      // 改动本身确实提交了（getJob 在事务外读）：不是没改成功。
      expect((await repo.getJob(first.id))?.status).toBe("grabbed");
    } finally {
      await blocker.query("rollback").catch(() => {});
      await blocker.end();
    }
  });

  it("事务是 read only：事务内执行写语句报错，且不留副作用", async () => {
    // 单连接池：pick 里排队的写语句就是这条事务连接上的下一条语句，
    // 等于在事务内执行写语句——read only 的事务必须拒掉它。
    const clients: PoolClient[] = [];
    const single = new Pool({ connectionString: pgTestUrl(), max: 1 });
    single.on("connect", (client) => clients.push(client));
    try {
      await truncateAll(single);
      const singleRepo = new PostgresRepository(single);
      const job = await singleRepo.saveJob(openPlumbingJob("只读事务"));
      expect(clients.length).toBe(1);

      // 写语句的失败原因由 pick 里同步挂上的 catch 记下来：pg 错误若先
      // rejected、断言后到，Node 会当成 unhandled rejection 让用例报错。
      let settleInjected!: (error: unknown) => void;
      const injectedError = new Promise<unknown>((resolve) => {
        settleInjected = resolve;
      });
      const browse = singleRepo.browseOpenJobs(["plumbing"], NOW, ({
        candidates,
      }) => {
        clients[0]!
          .query("update jobs set status = 'grabbed' where id = $1", [job.id])
          .then(() => {
            throw new Error("事务内的写语句不该成功");
          })
          .catch(settleInjected);
        return { pageIds: candidates.map((c) => c.id), result: null };
      });
      // 先等 browse 失败：此刻 pick 必然已执行、注入的写语句必然已结束
      // （后续查询都排在它后面）。写语句被拒（25006：cannot execute
      // UPDATE in a read-only transaction），整条 browse 随之失败（后续
      // 查询撞上 aborted）。
      await expect(browse).rejects.toThrow();
      expect(String(await injectedError)).toMatch(/read-only transaction/);
      // 没有副作用：Job 还是 open。去掉 accessMode: "read only" 时这条
      // 写语句会成功，用例变红。
      expect((await singleRepo.getJob(job.id))?.status).toBe("open");
    } finally {
      await single.end();
    }
  });

  it("环境事务里的未提交行不可见：browseOpenJobs 用 baseDb 开独立事务，不在 runAudited 的环境事务里退化成 savepoint（#3365）", async () => {
    const log = new PostgresAuditLog(pool);
    const committed = await repo.saveJob(openPlumbingJob("已提交的开放单"));
    let uncommittedId = "";
    const seen = await log.runAudited(
      [
        {
          actor: { kind: "user", userId: "operator-1" },
          action: "identity.approve",
          subject: { type: "user", id: "worker-1" },
          object: null,
          scopeOrganizationId: null,
          reason: null,
        },
      ],
      async () => {
        // 环境事务还开着时：先经 repo 写一张新开放单（落在环境事务上、
        // 尚未提交），再调 browseOpenJobs 收候选 id。
        const uncommitted = await repo.saveJob(
          openPlumbingJob("环境事务里未提交的单"),
        );
        uncommittedId = uncommitted.id;
        const { result } = await repo.browseOpenJobs(
          ["plumbing"],
          NOW,
          ({ candidates }) => ({
            pageIds: candidates.map((c) => c.id),
            result: candidates.map((c) => c.id),
          }),
        );
        // baseDb 的独立快照看不到环境事务（另一条连接）未提交的写：
        // 候选里只有已提交的那张。改回 this.db.transaction 会退化成同一
        // 连接上的 savepoint——未提交行就在同一事务里，会出现在候选里，
        // 用例变红（事务里已有写语句时 SET READ ONLY 也会直接报错）。
        expect(result).toEqual([committed.id]);
        expect(result).not.toContain(uncommittedId);
        return result;
      },
    );
    // 事后：环境事务提交成功，两张单都落库（未提交单确实写进去了，
    // 上面的断言不是因为它写失败而空过）。
    expect(seen).toEqual([committed.id]);
    expect((await repo.getJob(committed.id))?.status).toBe("open");
    expect((await repo.getJob(uncommittedId))?.status).toBe("open");
  });
});

// listAssignmentsForJobs EXPLAIN（#3539）：No-show 规则的后台查询（取消
// 前按到期候选 Job 核对当前 Assignment）走 assignments_job_id_seq_idx、
// assignments 无 Seq Scan——去掉 schema 上的索引声明（0111）该用例变红。
describePg("listAssignmentsForJobs EXPLAIN（PG 专属，#3539）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  const NOW = new Date("2026-12-29T12:00:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  it("EXPLAIN 计划走 assignments_job_id_seq_idx、assignments 无 Seq Scan；任何状态都在、seq 升序", async () => {
    // 表里先有规模：4040 张 Job 各一条 Assignment（历史单的常态），目标
    // Job（explain-job-0）三条——withdrawn 且放弃的旧行、No-show 行、
    // 在用的 grabbed 行。查询只碰 assignments，jobs 用 open 即可。
    await pool.query(
      `INSERT INTO users (id, phone, role, created_at)
       VALUES ('explain-requester', '+64210009999', 'requester', $1),
              ('explain-worker', '+64210009998', 'worker', $1)`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO jobs (id, requester_id, title, description, price, status,
          time_window_start, time_window_end, published_at)
       SELECT 'explain-job-' || g, 'explain-requester', '压测',
          '{"text":"d","lang":"en"}', 10000, 'open', $1, $1, $1
       FROM generate_series(0, 4040) AS g`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at)
       SELECT 'explain-a-noise-' || g, 'explain-job-' || g,
          'explain-worker', 'explain-requester', 'withdrawn', $1
       FROM generate_series(1, 4040) AS g`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status,
          grabbed_at, abandoned_at, no_show_at)
       VALUES
         ('explain-a-old', 'explain-job-0', 'explain-worker',
          'explain-requester', 'withdrawn', $1, $1, NULL),
         ('explain-a-noshow', 'explain-job-0', 'explain-worker',
          'explain-requester', 'withdrawn', $1, NULL, $1),
         ('explain-a-live', 'explain-job-0', 'explain-worker',
          'explain-requester', 'grabbed', $1, NULL, NULL)`,
      [NOW],
    );
    // ANALYZE 刷新统计：truncate 后 reltuples 归 0，不刷新规划器看不见规模差
    await pool.query("ANALYZE assignments");

    const query = vi.spyOn(pool, "query");
    let sql: { text: string; values: unknown[] } | undefined;
    try {
      const rows = await repo.listAssignmentsForJobs(["explain-job-0"]);
      // 一条查询；语义与 fake 一致（#3539）：任何状态都在（放弃旧行、
      // No-show 行），seq 升序（写入顺序），别的 Job 的行不出现。
      expect(rows.map((row) => row.id)).toEqual([
        "explain-a-old",
        "explain-a-noshow",
        "explain-a-live",
      ]);
      expect(query).toHaveBeenCalledTimes(1);
      const [call] = query.mock.calls;
      assert(call !== undefined);
      sql = sqlAndValuesOf(call);
    } finally {
      query.mockRestore();
    }
    assert(sql !== undefined);

    // EXPLAIN 用 pool.connect() 拿到的同一个 client：SET LOCAL 只在事务里
    // 生效；也不能走 pool.query——那会被 spy 记进调用次数。关
    // enable_seqscan 把「全表扫」这条路堵死，逼计划在索引之间表态
    //（#3485 同款写法）；不关 enable_bitmapscan，inArray 可能走 BitmapOr。
    const client = await pool.connect();
    const nodeTypes: string[] = [];
    const indexNames: string[] = [];
    const relationNames: string[] = [];
    let rolledBack = false;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      const explained = await client.query<{ "QUERY PLAN": unknown }>(
        `EXPLAIN (FORMAT JSON) ${sql.text}`,
        sql.values,
      );
      await client.query("ROLLBACK");
      rolledBack = true;
      const plan = explained.rows[0]?.["QUERY PLAN"];
      assert(Array.isArray(plan));
      // EXPLAIN (FORMAT JSON) 顶层是数组，根节点在元素的 Plan 键里
      const [entry] = plan;
      assert(typeof entry === "object" && entry !== null && "Plan" in entry);
      collectPlanNodes(entry.Plan, nodeTypes, indexNames, relationNames);
    } finally {
      // EXPLAIN 半路抛错也不能把开着一个事务的连接还回池（写法同 #1608
      // 用例：行锁没放开先 ROLLBACK）
      if (!rolledBack) await client.query("ROLLBACK").catch(() => {});
      client.release();
    }

    // 否定断言之前先断言索引名确实出现：计划坏了（比如改走 pkey 嵌套
    // 循环）不能让「没有 Seq Scan」空过
    expect(indexNames).toContain("assignments_job_id_seq_idx");
    // assignments 不许出现 Seq Scan
    expect(relationNames).toHaveLength(nodeTypes.length);
    const seqScanOnAssignments = nodeTypes.filter(
      (type, i) => type === "Seq Scan" && relationNames[i] === "assignments",
    );
    expect(seqScanOnAssignments).toEqual([]);
  });
});

// listAssignmentsByStatusOrIds EXPLAIN（#3540）：后台到期规则（#3541）
// 的窄查询，status 条件走 assignments_status_seq_idx（0126）、id 条件
// 走主键，assignments 无 Seq Scan。
describePg("listAssignmentsByStatusOrIds EXPLAIN（PG 专属，#3540）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  const NOW = new Date("2026-12-29T12:00:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  it("EXPLAIN 计划走 assignments_status_seq_idx 与主键、assignments 无 Seq Scan；一次调用只发一条 SQL、seq 升序", async () => {
    // 表里先有规模：4040 张 Job 各一条 withdrawn 的噪声 Assignment（都
    // 不在查询的状态集合里），目标行三条——grabbed 的在用行（状态侧
    // 命中）、withdrawn 的放弃行与 No-show 行（只由 id 侧命中，锁
    // 「ids 不受状态限制」）。
    await pool.query(
      `INSERT INTO users (id, phone, role, created_at)
       VALUES ('explain-requester', '+64210009999', 'requester', $1),
              ('explain-worker', '+64210009998', 'worker', $1)`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO jobs (id, requester_id, title, description, price, status,
          time_window_start, time_window_end, published_at)
       SELECT 'explain-job-' || g, 'explain-requester', '压测',
          '{"text":"d","lang":"en"}', 10000, 'open', $1, $1, $1
       FROM generate_series(0, 4040) AS g`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at)
       SELECT 'explain-a-noise-' || g, 'explain-job-' || g,
          'explain-worker', 'explain-requester', 'withdrawn', $1
       FROM generate_series(1, 4040) AS g`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status,
          grabbed_at, abandoned_at, no_show_at)
       VALUES
         ('explain-a-live', 'explain-job-0', 'explain-worker',
          'explain-requester', 'grabbed', $1, NULL, NULL),
         ('explain-a-old', 'explain-job-0', 'explain-worker',
          'explain-requester', 'withdrawn', $1, $1, NULL),
         ('explain-a-noshow', 'explain-job-0', 'explain-worker',
          'explain-requester', 'withdrawn', $1, NULL, $1)`,
      [NOW],
    );
    // ANALYZE 刷新统计：truncate 后 reltuples 归 0，不刷新规划器看不见规模差
    await pool.query("ANALYZE assignments");

    const query = vi.spyOn(pool, "query");
    let sql: { text: string; values: unknown[] } | undefined;
    try {
      const rows = await repo.listAssignmentsByStatusOrIds(
        ["grabbed"],
        ["explain-a-old", "explain-a-noshow"],
      );
      // 一条查询；语义与 fake 一致（#3540）：状态侧带回在用行，ids 侧
      // 带回放弃行与 No-show 行（withdrawn），seq 升序与传入顺序无关。
      expect(rows.map((row) => row.id)).toEqual([
        "explain-a-live",
        "explain-a-old",
        "explain-a-noshow",
      ]);
      expect(query).toHaveBeenCalledTimes(1);
      const [call] = query.mock.calls;
      assert(call !== undefined);
      sql = sqlAndValuesOf(call);
    } finally {
      query.mockRestore();
    }
    assert(sql !== undefined);

    // EXPLAIN 用 pool.connect() 拿到的同一个 client：SET LOCAL 只在事务里
    // 生效；也不能走 pool.query——那会被 spy 记进调用次数。关
    // enable_seqscan 把「全表扫」这条路堵死，逼计划在索引之间表态
    //（#3485 同款写法）；不关 enable_bitmapscan，OR 两侧走 BitmapOr。
    const client = await pool.connect();
    const nodeTypes: string[] = [];
    const indexNames: string[] = [];
    const relationNames: string[] = [];
    let rolledBack = false;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      const explained = await client.query<{ "QUERY PLAN": unknown }>(
        `EXPLAIN (FORMAT JSON) ${sql.text}`,
        sql.values,
      );
      await client.query("ROLLBACK");
      rolledBack = true;
      const plan = explained.rows[0]?.["QUERY PLAN"];
      assert(Array.isArray(plan));
      const [entry] = plan;
      assert(typeof entry === "object" && entry !== null && "Plan" in entry);
      collectPlanNodes(entry.Plan, nodeTypes, indexNames, relationNames);
    } finally {
      if (!rolledBack) await client.query("ROLLBACK").catch(() => {});
      client.release();
    }

    // 否定断言之前先断言索引名确实出现：status 侧走新索引（0126）、
    // id 侧走主键；计划坏了（比如改走单一索引 + 过滤）不能空过。
    expect(indexNames).toContain("assignments_status_seq_idx");
    expect(indexNames).toContain("assignments_pkey");
    // assignments 不许出现 Seq Scan
    expect(relationNames).toHaveLength(nodeTypes.length);
    const seqScanOnAssignments = nodeTypes.filter(
      (type, i) => type === "Seq Scan" && relationNames[i] === "assignments",
    );
    expect(seqScanOnAssignments).toEqual([]);
  });

  it("statuses 与 ids 都为空、或 ids 全非法时不发 SQL（#3540）", async () => {
    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.listAssignmentsByStatusOrIds([], [])).toEqual([]);
      expect(
        await repo.listAssignmentsByStatusOrIds([], ["a\0b", "", "job／1"]),
      ).toEqual([]);
      expect(query).toHaveBeenCalledTimes(0);
    } finally {
      query.mockRestore();
    }
  });
});

// listAssignmentsAcceptedBeforeOrIds EXPLAIN（#3540）：定位保留清理
// （#3542）的窄查询，验收时间条件走部分索引 assignments_accepted_at_idx
//（0126）、id 条件走主键，assignments 无 Seq Scan。
describePg("listAssignmentsAcceptedBeforeOrIds EXPLAIN（PG 专属，#3540）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  const NOW = new Date("2026-12-29T12:00:00.000Z");
  const CUTOFF = new Date("2026-12-01T00:00:00.000Z");
  // 截止前一天：严格早于截止（不是恰好等于），「≤」退化成「=」时抓得住。
  const BEFORE_CUTOFF = new Date(CUTOFF.getTime() - 24 * 60 * 60 * 1000);

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    repo = new PostgresRepository(pool);
  });

  it("EXPLAIN 计划走 assignments_accepted_at_idx 与主键、assignments 无 Seq Scan；一次调用只发一条 SQL、seq 升序", async () => {
    // 表里先有规模：4040 条未验收（accepted_at 为空）的噪声 Assignment
    // ——部分索引（WHERE accepted_at IS NOT NULL）不收它们，时间条件
    // 全靠新索引。目标行三条，分散在三个 Job（在岗唯一索引一个 Job 只
    // 放一条 accepted_at 为空的行）：截止前的已验收行、截止后的已验收
    // 行（不该回来）、accepted_at 为空但被 ids 命中的在用行。
    await pool.query(
      `INSERT INTO users (id, phone, role, created_at)
       VALUES ('explain-requester', '+64210009999', 'requester', $1),
              ('explain-worker', '+64210009998', 'worker', $1)`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO jobs (id, requester_id, title, description, price, status,
          time_window_start, time_window_end, published_at)
       SELECT 'explain-job-' || g, 'explain-requester', '压测',
          '{"text":"d","lang":"en"}', 10000, 'open', $1, $1, $1
       FROM generate_series(0, 4044) AS g`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at)
       SELECT 'explain-a-noise-' || g, 'explain-job-' || g,
          'explain-worker', 'explain-requester', 'grabbed', $1
       FROM generate_series(5, 4044) AS g`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status,
          grabbed_at, accepted_at)
       VALUES
         ('explain-a-before', 'explain-job-0', 'explain-worker',
          'explain-requester', 'accepted', $1, $2),
         ('explain-a-after', 'explain-job-1', 'explain-worker',
          'explain-requester', 'accepted', $1, $3),
         ('explain-a-live', 'explain-job-2', 'explain-worker',
          'explain-requester', 'grabbed', $1, NULL)`,
      [NOW, BEFORE_CUTOFF, NOW],
    );
    // ANALYZE 刷新统计：truncate 后 reltuples 归 0，不刷新规划器看不见规模差
    await pool.query("ANALYZE assignments");

    const query = vi.spyOn(pool, "query");
    let sql: { text: string; values: unknown[] } | undefined;
    try {
      const rows = await repo.listAssignmentsAcceptedBeforeOrIds(CUTOFF, [
        "explain-a-live",
      ]);
      // 一条查询；语义与 fake 一致（#3540）：截止前的已验收行走时间侧，
      // 在用行（accepted_at 为空）走 ids 侧；截止后的已验收行不在
      //（ids 里没有它）；seq 升序与传入顺序无关。
      expect(rows.map((row) => row.id)).toEqual([
        "explain-a-before",
        "explain-a-live",
      ]);
      expect(query).toHaveBeenCalledTimes(1);
      const [call] = query.mock.calls;
      assert(call !== undefined);
      sql = sqlAndValuesOf(call);
    } finally {
      query.mockRestore();
    }
    assert(sql !== undefined);

    // EXPLAIN 用 pool.connect() 拿到的同一个 client：SET LOCAL 只在事务里
    // 生效；也不能走 pool.query——那会被 spy 记进调用次数。关
    // enable_seqscan 把「全表扫」这条路堵死；不关 enable_bitmapscan，
    // OR 两侧走 BitmapOr。
    const client = await pool.connect();
    const nodeTypes: string[] = [];
    const indexNames: string[] = [];
    const relationNames: string[] = [];
    let rolledBack = false;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      const explained = await client.query<{ "QUERY PLAN": unknown }>(
        `EXPLAIN (FORMAT JSON) ${sql.text}`,
        sql.values,
      );
      await client.query("ROLLBACK");
      rolledBack = true;
      const plan = explained.rows[0]?.["QUERY PLAN"];
      assert(Array.isArray(plan));
      const [entry] = plan;
      assert(typeof entry === "object" && entry !== null && "Plan" in entry);
      collectPlanNodes(entry.Plan, nodeTypes, indexNames, relationNames);
    } finally {
      if (!rolledBack) await client.query("ROLLBACK").catch(() => {});
      client.release();
    }

    // 否定断言之前先断言索引名确实出现：时间侧走部分索引（0126）、
    // id 侧走主键；计划坏了（比如改走 pkey 全索引扫 + 过滤）不能空过。
    expect(indexNames).toContain("assignments_accepted_at_idx");
    expect(indexNames).toContain("assignments_pkey");
    // assignments 不许出现 Seq Scan
    expect(relationNames).toHaveLength(nodeTypes.length);
    const seqScanOnAssignments = nodeTypes.filter(
      (type, i) => type === "Seq Scan" && relationNames[i] === "assignments",
    );
    expect(seqScanOnAssignments).toEqual([]);
  });

  it("acceptedBefore 与 ids 都为空、或 ids 全非法时不发 SQL（#3540）", async () => {
    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.listAssignmentsAcceptedBeforeOrIds(undefined, [])).toEqual(
        [],
      );
      expect(
        await repo.listAssignmentsAcceptedBeforeOrIds(undefined, [
          "a\0b",
          "",
          "job／1",
        ]),
      ).toEqual([]);
      expect(query).toHaveBeenCalledTimes(0);
    } finally {
      query.mockRestore();
    }
  });
});

// savePayoutWithLines 的事务性（#1307，PG 专属）：任一批次行写失败
// 整批回滚。内存 fake 没有 FK，契约演不出回滚，只有 PG 能锁住。
describePg("savePayoutWithLines 回滚与查询次数（PG 专属）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  const lineFor = (workerId: string) => ({
    workerId,
    amount: 12_345,
    recovered: 0,
    accountName: "A Ngata",
    accountNumber: "01-0123-4567890-012",
    payableEntryIds: ["entry-1"],
  });

  const pendingEntry = (workerId: string): NewLedgerEntry => ({
    at: new Date("2026-01-01T08:00:00.000Z"),
    from: `PAYABLE:${workerId}`,
    to: `PAYOUT_PENDING:${workerId}`,
    amount: 12_345,
    memo: "Payout batch pending",
  });

  it("一行写失败（worker FK 对不上）整批回滚：批次、批次行、账本条目都不留", async () => {
    const worker = await repo.createUser({
      phone: "+64211234531",
      role: "worker",
    });
    await expect(
      repo.savePayoutWithLines(
        { at: new Date("2026-01-01T08:00:00.000Z"), operatorId: "operator-1" },
        [lineFor(worker.id), lineFor("no-such-worker")],
        [pendingEntry(worker.id), pendingEntry("no-such-worker")],
      ),
    ).rejects.toThrow();
    // 半批不留：payouts 与 payout_lines 都没有这一批，账本条目随事务
    // 回滚（#1308：不能有停在 PAYOUT_PENDING 却没有批次的钱）
    expect(await repo.listPayouts()).toEqual([]);
    expect(await repo.listPayoutLines()).toEqual([]);
    expect(await repo.listLedgerEntries()).toEqual([]);
  });

  it("行写失败抛出的错误只带 SQLSTATE 与约束名，不带账号、户名（隐私红线）", async () => {
    const worker = await repo.createUser({
      phone: "+64211234533",
      role: "worker",
    });
    const secretLine = {
      workerId: "no-such-worker",
      amount: 6_789,
      recovered: 0,
      accountName: "Secret Holder",
      accountNumber: "12-3456-7890123-045",
      payableEntryIds: ["entry-9"],
    };
    let caught: unknown;
    try {
      await repo.savePayoutWithLines(
        { at: new Date("2026-01-01T08:00:00.000Z"), operatorId: "operator-1" },
        [lineFor(worker.id), secretLine],
        [pendingEntry(worker.id)],
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error;
    expect(error).toMatchObject({
      code: "23503",
      constraint: "payout_lines_worker_id_users_id_fk",
    });
    // 原始 DrizzleQueryError 不挂 cause：整只打日志也带不出 params
    expect(error.cause).toBeUndefined();
    for (const text of [String(error), error.message, error.stack ?? ""]) {
      for (const secret of [
        secretLine.accountNumber,
        secretLine.accountName,
        "01-0123-4567890-012",
        "A Ngata",
      ]) {
        expect(text).not.toContain(secret);
      }
    }
    // 整批回滚
    expect(await repo.listPayouts()).toEqual([]);
    expect(await repo.listPayoutLines()).toEqual([]);
    expect(await repo.listLedgerEntries()).toEqual([]);
  });

  // payout_lines 的存储层兜底（#1307）：唯一约束与 CHECK 在迁移里，
  // 绕过 Repository 直接写库也进不来（写法同上面 additional_bonuses）。
  it("payout_lines 约束：重复 (payout_id, line_no) 23505；非法 status、amount ≤ 0、recovered < 0、payable_entry_ids 非数组 23514", async () => {
    await pool.query(
      `INSERT INTO users (id, phone, role, created_at)
       VALUES ('payout-line-worker', '+64219993001', 'worker', now())`,
    );
    await pool.query(
      `INSERT INTO payouts (id, at, operator_id, lines)
       VALUES ('payout-line-batch', now(), 'operator-1', '[]'::jsonb)`,
    );
    const insert = (
      id: string,
      lineNo: number,
      overrides: {
        status?: string;
        amount?: number;
        recovered?: number;
        payableEntryIds?: string;
      } = {},
    ) =>
      pool.query(
        `INSERT INTO payout_lines (id, payout_id, line_no, worker_id, amount, recovered, status, account_name, account_number_ciphertext, account_number_masked, payable_entry_ids)
         VALUES ($1, 'payout-line-batch', $2, 'payout-line-worker', $3, $4, $5, 'A Ngata', 'v1:ct', '01-••••-••••90-12', $6::jsonb)`,
        [
          id,
          lineNo,
          overrides.amount ?? 100,
          overrides.recovered ?? 0,
          overrides.status ?? "pending",
          overrides.payableEntryIds ?? '["entry-1"]',
        ],
      );
    await insert("line-ok", 1);
    await expect(insert("line-dup", 1)).rejects.toMatchObject({
      code: "23505",
      constraint: "payout_lines_payout_id_line_no_unique",
    });
    await expect(
      insert("line-status", 2, { status: "refunded" }),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "payout_lines_status_check",
    });
    await expect(insert("line-zero", 3, { amount: 0 })).rejects.toMatchObject({
      code: "23514",
      constraint: "payout_lines_amount_check",
    });
    await expect(
      insert("line-negative", 4, { amount: -1 }),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "payout_lines_amount_check",
    });
    await expect(
      insert("line-recovered", 5, { recovered: -1 }),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "payout_lines_recovered_check",
    });
    await expect(
      insert("line-ids", 6, { payableEntryIds: '{"id": "entry-1"}' }),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "payout_lines_payable_entry_ids_check",
    });
    // 被拒的行都没进表，只剩合法的一行
    expect((await pool.query("SELECT id FROM payout_lines")).rows).toEqual([
      { id: "line-ok" },
    ]);
  });

  it("listPayoutLines、getPayoutBatch 与 getPayoutBatchMasked 查库次数是常数，不随批次数增长", async () => {
    const worker = await repo.createUser({
      phone: "+64211234532",
      role: "worker",
    });
    for (let i = 0; i < 3; i++) {
      await repo.savePayoutWithLines(
        { at: new Date("2026-01-01T08:00:00.000Z"), operatorId: "operator-1" },
        [lineFor(worker.id)],
        [],
      );
    }
    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.listPayoutLines()).toHaveLength(3);
      // 一次 join 查询拿全部批次行，不随批次数增长
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();
      const batchId = (await repo.listPayouts())[0].id;
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();
      expect(await repo.getPayoutBatch(batchId)).toBeDefined();
      // 批次一条 + 行一条，固定两条查询
      expect(query).toHaveBeenCalledTimes(2);
      query.mockClear();
      expect(await repo.getPayoutBatch("missing-batch")).toBeUndefined();
      // id 不存在：只查批次一条就返回
      expect(query).toHaveBeenCalledTimes(1);
      // 掩码读法（#1760）同样固定两条，id 不存在时一条。
      query.mockClear();
      expect(await repo.getPayoutBatchMasked(batchId)).toBeDefined();
      expect(query).toHaveBeenCalledTimes(2);
      query.mockClear();
      expect(await repo.getPayoutBatchMasked("missing-batch")).toBeUndefined();
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });

  it("listPayoutLinesForWorker 查库次数是常数，不随批次数增长（#1704）", async () => {
    const worker = await repo.createUser({
      phone: "+64211234534",
      role: "worker",
    });
    for (let i = 0; i < 3; i++) {
      await repo.savePayoutWithLines(
        { at: new Date("2026-01-01T08:00:00.000Z"), operatorId: "operator-1" },
        [lineFor(worker.id)],
        [],
      );
    }
    const query = vi.spyOn(pool, "query");
    try {
      // 一条 join 查询按 worker_id 过滤，不随批次数增长
      expect(await repo.listPayoutLinesForWorker(worker.id)).toHaveLength(3);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });
});

/**
 * 账号里每个数字串的全部 ≥ 4 位子窗口（`12-3456-7654367-000` 的 `3456`
 * 有 1 个、`7654367` 有 10 个）：密文里出现任何一个都是泄露了账号。
 * （原在 worker_bank_accounts 的密文用例里，#1719 的 payout_lines 密文
 * 用例共用同一份。）
 */
function digitFragmentsOf(accountNumber: string): string[] {
  const fragments: string[] = [];
  for (const run of accountNumber.match(/[0-9]{4,}/g) ?? []) {
    for (let length = 4; length <= run.length; length++) {
      for (let start = 0; start + length <= run.length; start++) {
        fragments.push(run.slice(start, start + length));
      }
    }
  }
  return fragments;
}

// savePayoutWithLines 的加密列（#1719，expand 第一步）：建批时与明文列
// 一起写密文列与掩码列；payouts.lines jsonb 从来没有账号字段（元素类型
// PayoutLine 只有 workerId / amount / recovered / reference），新批次恒写
// 空数组，不加密、不清理。明文列与读取路径本票不变（contract 票再删）。
describePg("savePayoutWithLines 写入密文列与掩码列；payouts.lines jsonb 无账号（#1719）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  // 用例里 stubEnv 了密钥，跑完还原，不漏给同文件后面的块。
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await pool.end();
  });

  it("建批行写入密文列与掩码列：解得回建批时的账号、掩码等于 maskNzBankAccount、密文不含明文片段", async () => {
    // 显式配一把版本 1 的密钥：密文列的 `v1:` 前缀断言要已知密钥。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", PRODUCTION_BANK_ACCOUNT_KEYS);
    const workerA = await repo.createUser({
      phone: "+64219991001",
      role: "worker",
    });
    const workerB = await repo.createUser({
      phone: "+64219991002",
      role: "worker",
    });
    const batchLines: NewPayoutBatchLine[] = [
      {
        workerId: workerA.id,
        amount: 12_345,
        recovered: 0,
        accountName: "A Ngata",
        accountNumber: "12-3456-7654367-000",
        payableEntryIds: ["entry-1"],
      },
      {
        workerId: workerB.id,
        amount: 5_000,
        recovered: 234,
        accountName: "B Rotorua",
        accountNumber: "03-0502-0123456-031",
        payableEntryIds: ["entry-2"],
      },
    ];
    const { payout } = await repo.savePayoutWithLines(
      { at: new Date("2026-12-16T08:00:00.000Z"), operatorId: "operator-1" },
      batchLines,
      [],
    );

    const stored = await pool.query<{
      worker_id: string;
      account_number_ciphertext: string;
      account_number_masked: string;
    }>(
      `SELECT worker_id, account_number_ciphertext, account_number_masked
       FROM payout_lines WHERE payout_id = $1 ORDER BY line_no`,
      [payout.id],
    );
    expect(stored.rows).toHaveLength(batchLines.length);
    for (const [index, row] of stored.rows.entries()) {
      const expected = batchLines[index]!;
      expect(row.account_number_ciphertext).toMatch(/^v1:/);
      // 密文以该行的 worker_id 作 AAD：本人的 id 解得回建批时的账号。
      expect(
        decryptBankAccountNumber(
          row.worker_id,
          row.account_number_ciphertext ?? "",
        ),
      ).toBe(expected.accountNumber);
      expect(row.account_number_masked).toBe(
        maskNzBankAccount(expected.accountNumber),
      );
      // 密文里不含账号的数字片段（密文是 base64，真撞上了重跑就过）。
      for (const fragment of digitFragmentsOf(expected.accountNumber)) {
        expect(row.account_number_ciphertext).not.toContain(fragment);
      }
    }
  });

  it("掩码读法读掩码列；完整账号不下发；掩码列 NOT NULL，写 NULL 被拒（#1722 验收补充，回退已随 0067 删除）", async () => {
    // 迁移 0067 起掩码列 NOT NULL、读法直接读列：掩码列有值时必须读列
    // 而不是现算，所以 A 行写一个与现算结果不同的哨兵值；B 行保持建批
    // 写入的掩码，断言读到的就是列里的值。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", PRODUCTION_BANK_ACCOUNT_KEYS);
    const workerA = await repo.createUser({
      phone: "+64219991011",
      role: "worker",
    });
    const workerB = await repo.createUser({
      phone: "+64219991012",
      role: "worker",
    });
    const accountB = "03-0502-0123456-031";
    const { payout } = await repo.savePayoutWithLines(
      { at: new Date("2026-12-16T08:00:00.000Z"), operatorId: "operator-1" },
      [
        {
          workerId: workerA.id,
          amount: 12_345,
          recovered: 0,
          accountName: "A Ngata",
          accountNumber: "12-3456-7654367-000",
          payableEntryIds: ["entry-1"],
        },
        {
          workerId: workerB.id,
          amount: 5_000,
          recovered: 0,
          accountName: "B Rotorua",
          accountNumber: accountB,
          payableEntryIds: ["entry-2"],
        },
      ],
      [],
    );
    const sentinel = "99-••••-•••••99-99";
    await pool.query(
      "UPDATE payout_lines SET account_number_masked = $2 WHERE payout_id = $1 AND worker_id = $3",
      [payout.id, sentinel, workerA.id],
    );
    // 掩码列 NOT NULL（迁移 0067）：绕过仓库层直接写 NULL 也进不来
    //（写法同 worker_bank_accounts 的 23502 用例）。
    await expect(
      pool.query(
        "UPDATE payout_lines SET account_number_masked = NULL WHERE payout_id = $1 AND worker_id = $2",
        [payout.id, workerB.id],
      ),
    ).rejects.toMatchObject({ code: "23502" });

    const lines = await repo.listPayoutLines();
    const byWorker = new Map(lines.map((line) => [line.workerId, line]));
    expect(byWorker.get(workerA.id)?.accountNumberMasked).toBe(sentinel);
    expect(byWorker.get(workerB.id)?.accountNumberMasked).toBe(
      maskNzBankAccount(accountB),
    );
    const workerLines = await repo.listPayoutLinesForWorker(workerB.id);
    expect(workerLines).toHaveLength(1);
    expect(workerLines[0]!.accountNumberMasked).toBe(
      maskNzBankAccount(accountB),
    );
    const workerALines = await repo.listPayoutLinesForWorker(workerA.id);
    expect(workerALines[0]!.accountNumberMasked).toBe(sentinel);
    for (const serialized of [
      JSON.stringify(lines),
      JSON.stringify(workerLines),
    ]) {
      expect(serialized).not.toContain(accountB);
      expect(serialized).not.toContain("0123456");
    }
  });

  it("payouts.lines jsonb 是空数组：直接查列，里面没有 accountNumber 等账号键（#1719）", async () => {
    const worker = await repo.createUser({
      phone: "+64219991003",
      role: "worker",
    });
    const { payout } = await repo.savePayoutWithLines(
      { at: new Date("2026-12-16T08:00:00.000Z"), operatorId: "operator-1" },
      [
        {
          workerId: worker.id,
          amount: 12_345,
          recovered: 0,
          accountName: "A Ngata",
          accountNumber: "01-0123-4567890-012",
          payableEntryIds: ["entry-1"],
        },
      ],
      [],
    );
    const stored = await pool.query<{ lines: unknown }>(
      `SELECT lines FROM payouts WHERE id = $1`,
      [payout.id],
    );
    expect(stored.rows[0]?.lines).toEqual([]);
    const serialized = JSON.stringify(stored.rows[0]?.lines);
    for (const key of [
      "accountNumber",
      "accountNumberCiphertext",
      "accountNumberMasked",
    ]) {
      expect(serialized).not.toContain(key);
    }
  });

  it("账号不是规范账号（2 位后缀）时建批在事务外被拒：批次、批次行、账本条目都不留，错误是加密模块的固定文案", async () => {
    await expect(
      repo.savePayoutWithLines(
        { at: new Date("2026-12-16T08:00:00.000Z"), operatorId: "operator-1" },
        [
          {
            workerId: "worker-1",
            amount: 12_345,
            recovered: 0,
            accountName: "A Ngata",
            accountNumber: "01-0123-4567890-12",
            payableEntryIds: ["entry-1"],
          },
        ],
        [],
      ),
    ).rejects.toThrow("银行账号加密失败：明文不是规范化的新西兰银行账号");
    expect(await repo.listPayouts()).toEqual([]);
    expect(await repo.listPayoutLines()).toEqual([]);
    expect(await repo.listLedgerEntries()).toEqual([]);
  });
});

// getJobTitles 的 SQL 形状（#1052）：契约只看结果，这里 spy 连接池证明
// 「一次调用最多一条 SQL、空数组一条都不发」——通知页按它保证一页只
// 查一次、不是 N+1。
describePg("getJobTitles SQL 次数（PG 专属）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("空数组不发 SQL；两张 Job 一次调用只发一条 SQL", async () => {
    const first = await repo.saveJob(openJob("标题查询甲"));
    const second = await repo.saveJob(openJob("标题查询乙"));
    const query = vi.spyOn(pool, "query");
    try {
      expect((await repo.getJobTitles([])).size).toBe(0);
      expect(query).not.toHaveBeenCalled();
      const titles = await repo.getJobTitles([
        first.id,
        second.id,
        "missing-job",
      ]);
      expect(titles.get(first.id)).toBe("标题查询甲");
      expect(titles.get(second.id)).toBe("标题查询乙");
      expect(titles.size).toBe(2);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });
});

// getUsersByIds 的 SQL 形状（#1396）：打款页把批次行、缺账户名单、执行人
// 的 id 合并去重后一次取回，这里 spy 连接池证明「一次调用最多一条 SQL、
// 空数组与全是非法 id 时一条都不发」。
describePg("getUsersByIds SQL 次数（PG 专属）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("空数组不发 SQL；两个用户一次调用只发一条 SQL", async () => {
    const first = await repo.createUser({ phone: "+64211234571", role: "worker" });
    const second = await repo.createUser({ phone: "+64211234572", role: "worker" });
    const query = vi.spyOn(pool, "query");
    try {
      expect((await repo.getUsersByIds([])).size).toBe(0);
      expect(query).not.toHaveBeenCalled();
      const users = await repo.getUsersByIds([
        first.id,
        second.id,
        "missing-user",
        "\u0000bad id",
        first.id,
      ]);
      expect(users.get(first.id)).toEqual(first);
      expect(users.get(second.id)).toEqual(second);
      expect(users.size).toBe(2);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });
});

// getLatestPublishedJobForRequester 的 SQL 次数（#2855，#1101）：地址补全
// 按它一次读出 Requester 最近一张已发布 Job，这里 spy 连接池证明「一次
// 调用一条 SQL、不随 Job 数增长；非法 id 不发 SQL」，并对 SQL 文本断言
// where / order by / limit 形状——把全表读进内存再过滤的写法（listJobs）
// 会变红。
describePg("getLatestPublishedJobForRequester SQL 次数（PG 专属）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("非法 id 不发 SQL；同一 Requester 多张 Job 一次调用只发一条 SQL", async () => {
    const saveJob = (n: number) =>
      repo.saveJob({
        requesterId: "requester-1",
        title: `最近一张 ${n}`,
        description: { text: "d", lang: "en" },
        price: 10_000,
        timeWindow: {
          start: new Date("2026-01-05T09:00:00.000Z"),
          end: new Date("2026-01-05T12:00:00.000Z"),
        },
        status: "open",
        publishedAt: new Date(
          new Date("2026-01-01T08:00:00.000Z").getTime() + n * 60_000,
        ),
      });
    await saveJob(1);
    await saveJob(2);
    const newest = await saveJob(3);

    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.getLatestPublishedJobForRequester("not an id")).toBeUndefined();
      expect(query).not.toHaveBeenCalled();

      const latest = await repo.getLatestPublishedJobForRequester("requester-1");
      expect(latest?.id).toBe(newest.id);
      expect(query).toHaveBeenCalledTimes(1);
      // 单看次数分不出「带 where/limit 的单条查询」和「读全表再过滤」
      // （两者都是 1 次 pool.query）：再对 SQL 文本断言形状（#2855）。
      const sqlText = JSON.stringify(query.mock.calls);
      expect(sqlText).toContain("requester_id");
      expect(sqlText).toContain("published_at");
      expect(sqlText).toContain("limit");
    } finally {
      query.mockRestore();
    }
  });
});

// listWorkersWithBan 的 SQL 形状（#1937，#1101）：运营列表按它一次读出
// 全部 Worker 及其当前 Ban 状态，这里 spy 连接池证明「一次调用一条 SQL、
// 不随 Worker 数增长」——每个 Worker 单独查最后一条事件的写法（N+1）会
// 变红。事件用 max(seq) 子查询 join 出来，没有事件的 Worker 也进结果。
describePg("listWorkersWithBan SQL 次数（PG 专属）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("三个 Worker（其中一个被 Ban）一次调用只发一条 SQL，Ban 状态正确", async () => {
    const first = await repo.createUser({ phone: "+64219999911", role: "worker", displayName: "Worker One" });
    const second = await repo.createUser({ phone: "+64219999912", role: "worker" });
    const banned = await repo.createUser({ phone: "+64219999913", role: "worker" });
    const expiresAt = new Date("2026-12-31T00:00:00.000Z");
    expect(
      await repo.banWorker({
        workerId: banned.id,
        operatorId: "operator-1",
        reason: "Repeated no-shows",
        expiresAt,
        at: GRAB_AT,
      }),
    ).toBe(true);

    const query = vi.spyOn(pool, "query");
    try {
      const rows = await repo.listWorkersWithBan(GRAB_AT);
      expect(query).toHaveBeenCalledTimes(1);
      expect(rows.map((r) => r.id).sort()).toEqual(
        [first.id, second.id, banned.id].sort(),
      );
      const byId = new Map(rows.map((r) => [r.id, r]));
      expect(byId.get(banned.id)?.ban).toEqual({
        reason: "Repeated no-shows",
        expiresAt,
        bannedAt: GRAB_AT,
        operatorId: "operator-1",
      });
      expect(byId.get(first.id)).toEqual({ id: first.id, name: "Worker One", ban: null });
      expect(byId.get(second.id)).toEqual({ id: second.id, name: null, ban: null });
    } finally {
      query.mockRestore();
    }
  });
});

// searchWorkersWithBan 的 SQL 形状（#3805，#1101）：运营 Workers 搜索按它
// 一次读出匹配的 Worker 及其当前 Ban 状态，这里 spy 连接池证明「一次调用
// 一条 SQL、不随 Worker 数增长；非法搜索词一条都不发」，并对 SQL 文本断言
// ilike … escape 的形状——筛选挪到内存里（读全表再过滤）或去掉 ESCAPE
// 子句都会变红。
describePg("searchWorkersWithBan SQL 次数（PG 专属）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  /** pool.query 一次调用的 SQL 文本（drizzle 传 { text } 配置对象与参数数组）。 */
  const sqlTextOf = (call: readonly unknown[]): string => {
    const [config] = call;
    if (typeof config === "string") return config;
    if (typeof config === "object" && config !== null && "text" in config) {
      return String(config.text);
    }
    throw new Error("unexpected pool.query call shape");
  };

  it("按显示名、按手机号后缀各搜一次：每次调用只发一条 SQL，显示名条件带 ilike 与 escape；结果与 Ban 状态正确", async () => {
    const first = await repo.createUser({ phone: "+64219999921", role: "worker", displayName: "Worker One" });
    const second = await repo.createUser({ phone: "+64219999922", role: "worker" });
    const banned = await repo.createUser({ phone: "+64219999923", role: "worker", displayName: "Wild % Card" });
    // 非 Worker：名字带同一片段、手机号后缀也相同，都不该进结果
    await repo.createUser({ phone: "+64219999924", role: "requester", displayName: "Worker One" });
    const expiresAt = new Date("2026-12-31T00:00:00.000Z");
    expect(
      await repo.banWorker({
        workerId: banned.id,
        operatorId: "operator-1",
        reason: "Repeated no-shows",
        expiresAt,
        at: GRAB_AT,
      }),
    ).toBe(true);

    const query = vi.spyOn(pool, "query");
    try {
      // 按显示名：三个 Worker 里只有一个名字带 worker
      const byName = await repo.searchWorkersWithBan(GRAB_AT, "worker one");
      expect(query).toHaveBeenCalledTimes(1);
      expect(byName).toEqual([{ id: first.id, name: "Worker One", ban: null }]);
      const nameSql = sqlTextOf(query.mock.calls[0]);
      expect(nameSql).toMatch(/\bilike\b/);
      expect(nameSql).toMatch(/\bescape\b/);
      // 搜索词不是数字：没有手机号后缀条件
      expect(nameSql).not.toMatch(/\blike\b/);
      // 搜索词不在 SQL 文本里（绑定参数），不会被拼进语句
      expect(nameSql).not.toContain("worker one");

      // 按手机号后缀：带出 Ban 状态；Requester 的同后缀手机号不命中
      const byDigits = await repo.searchWorkersWithBan(GRAB_AT, "99 923");
      expect(query).toHaveBeenCalledTimes(2);
      expect(byDigits).toEqual([
        {
          id: banned.id,
          name: "Wild % Card",
          ban: { reason: "Repeated no-shows", expiresAt, bannedAt: GRAB_AT, operatorId: "operator-1" },
        },
      ]);
      const digitsSql = sqlTextOf(query.mock.calls[1]);
      // 两条规则在同一条 SQL 里：手机号后缀 + 显示名
      expect(digitsSql).toMatch(/\blike\b/);
      expect(digitsSql).toMatch(/\bilike\b/);
      expect(digitsSql).toMatch(/\bescape\b/);
      expect(digitsSql).not.toContain("99923");

      // 通配符按字面匹配：只有一个「%」的 Worker 命中，带出它的 Ban
      expect(await repo.searchWorkersWithBan(GRAB_AT, "%")).toEqual([
        {
          id: banned.id,
          name: "Wild % Card",
          ban: { reason: "Repeated no-shows", expiresAt, bannedAt: GRAB_AT, operatorId: "operator-1" },
        },
      ]);
      expect(await repo.searchWorkersWithBan(GRAB_AT, "card")).toEqual([
        {
          id: banned.id,
          name: "Wild % Card",
          ban: { reason: "Repeated no-shows", expiresAt, bannedAt: GRAB_AT, operatorId: "operator-1" },
        },
      ]);
      // 到期之后同一搜索的 ban 为 null（判定按入参时刻，同 listWorkersWithBan）
      expect(await repo.searchWorkersWithBan(new Date("2027-01-01T00:00:00.000Z"), "%")).toEqual([
        { id: banned.id, name: "Wild % Card", ban: null },
      ]);
      // 没有匹配：仍是恰好一条 SQL（每次调用各一条）
      expect(await repo.searchWorkersWithBan(GRAB_AT, "nobody")).toEqual([]);
      expect(await repo.searchWorkersWithBan(GRAB_AT, "000")).toEqual([]);
      // 无显示名的 Worker 只能靠手机号后缀找到
      expect(await repo.searchWorkersWithBan(GRAB_AT, "99922")).toEqual([{ id: second.id, name: null, ban: null }]);
      // 上面 8 次调用各一条 SQL，不随 Worker 数增长
      expect(query).toHaveBeenCalledTimes(8);
    } finally {
      query.mockRestore();
    }
  });

  it("非法搜索词（空串、只有空白、超长、含控制字符、非字符串）抛 RangeError，一条 SQL 都不发", async () => {
    await repo.createUser({ phone: "+64219999931", role: "worker", displayName: "Worker One" });
    const bad: unknown[] = ["", "   ", "a".repeat(51), "\u0000", "a\tb", 42, null, undefined, {}];
    const query = vi.spyOn(pool, "query");
    try {
      for (const value of bad) {
        await expect(repo.searchWorkersWithBan(GRAB_AT, value as string)).rejects.toThrow(RangeError);
      }
      expect(query).not.toHaveBeenCalled();
      // 正好 50 个字符合法
      await expect(repo.searchWorkersWithBan(GRAB_AT, "a".repeat(50))).resolves.toEqual([]);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });
});

// getJobPayments 的 SQL 形状（#1409）：契约只看结果，这里 spy 连接池证明
// 「一次调用最多一条 SQL、空数组与全是非法 id 时一条都不发」——Requester
// 列表按它保证一页只查一次、不是 N+1，含 NUL 的串也不会冒成 PG 的
// invalid byte sequence 500。
describePg("getJobPayments SQL 次数（PG 专属）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("空数组不发 SQL；两张 Job 一次调用只发一条 SQL（混进不存在的 id 也是一条）", async () => {
    const first = await repo.saveJobAwaitingPayment(openJob("付款记录甲"), {
      price: 10_000,
      fee: 500,
    });
    const second = await repo.saveJobAwaitingPayment(openJob("付款记录乙"), {
      price: 20_000,
      fee: 1_000,
    });
    const query = vi.spyOn(pool, "query");
    try {
      const empty = await repo.getJobPayments([]);
      expect(empty.size).toBe(0);
      expect(query).not.toHaveBeenCalled();

      const payments = await repo.getJobPayments([
        first.id,
        second.id,
        "missing-job",
      ]);
      expect(payments.get(first.id)).toMatchObject({
        jobId: first.id,
        price: 10_000,
        fee: 500,
        status: "pending",
      });
      expect(payments.get(second.id)).toMatchObject({
        jobId: second.id,
        price: 20_000,
        fee: 1_000,
        status: "pending",
      });
      expect(payments.size).toBe(2);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });

  it("传进来的 id 全是形状非法的：一条 SQL 都不发，返回空 Map", async () => {
    const query = vi.spyOn(pool, "query");
    try {
      const payments = await repo.getJobPayments(["\u0000bad id", "bad/id"]);

      expect(payments.size).toBe(0);
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
  });
});

describePg("top_ups PG 专属：查库次数与金额 CHECK（#2030 验收）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("getTopUpsByJobIds：三张 Job 一次调用只发一条 SQL，不随 Job 数增长；空数组不发 SQL", async () => {
    const jobs = [];
    for (const title of ["补付甲", "补付乙", "补付丙"]) {
      const job = await repo.saveJob(openJob(title));
      await repo.savePendingTopUp({
        jobId: job.id,
        kind: "price_change",
        newPrice: job.price + 1_000,
        amount: 1_000,
        fee: 50,
      });
      jobs.push(job);
    }
    const query = vi.spyOn(pool, "query");
    try {
      expect((await repo.getTopUpsByJobIds([])).size).toBe(0);
      expect(query).not.toHaveBeenCalled();
      const byJob = await repo.getTopUpsByJobIds(jobs.map((job) => job.id));
      expect(byJob.size).toBe(3);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });

  it("金额 CHECK：差额为 0 或负、Service Fee 为负、新价不为正都被存储层拒绝，不落行", async () => {
    const job = await repo.saveJob(openJob("补付金额"));
    const base = {
      jobId: job.id,
      kind: "price_change" as const,
      newPrice: job.price + 1_000,
      amount: 1_000,
      fee: 50,
    };
    for (const bad of [
      { amount: 0 },
      { amount: -1_000 },
      { fee: -1 },
      { newPrice: 0 },
    ]) {
      // drizzle 把驱动错误包成 Failed query，约束名在 cause 里
      const error = await repo.savePendingTopUp({ ...base, ...bad }).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(String((error as { cause?: unknown } | undefined)?.cause)).toMatch(
        /top_ups_amount_check/,
      );
    }
    expect((await repo.getTopUpsByJobIds([job.id])).get(job.id) ?? []).toEqual(
      [],
    );
    // 对照：合法金额照常落库
    expect(await repo.savePendingTopUp(base)).toMatchObject({ amount: 1_000 });

    // Variation 一侧：下标为负被拒；new_price 为空、下标 0 照常落库
    const grabbed = await repo.saveJob(openJob("补付下标"));
    const assignment = await repo.claimJob(grabbed.id, "worker-1", GRAB_AT);
    assert(assignment !== undefined);
    const variation = {
      jobId: grabbed.id,
      kind: "variation" as const,
      assignmentId: assignment.id,
      amount: 500,
      fee: 25,
    };
    const negative = await repo
      .savePendingTopUp({ ...variation, variationIndex: -1 })
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(
      String((negative as { cause?: unknown } | undefined)?.cause),
    ).toMatch(/top_ups_amount_check/);
    expect(
      await repo.savePendingTopUp({ ...variation, variationIndex: 0 }),
    ).toMatchObject({ variationIndex: 0 });
  });
});

// clearJobCoordinates 的 SQL 次数（#1831）：契约只看结果，这里 spy 连接池
// 证明「空数组一条 SQL 都不发、一次调用只发一条 SQL」——定位清理的查库
// 次数不随 Job 数量增长。
describePg("clearJobCoordinates SQL 次数（PG 专属）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("空数组返回 0 且不发 SQL；两张带坐标的 Job 加一个不存在的 id 只发一条 SQL、返回 2", async () => {
    const coordinates = {
      addressLat: -36.8485,
      addressLng: 174.7633,
      dropoffLat: -36.8981,
      dropoffLng: 174.9135,
    };
    const first = await repo.saveJob({ ...openJob("坐标清理甲"), ...coordinates });
    const second = await repo.saveJob({ ...openJob("坐标清理乙"), ...coordinates });
    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.clearJobCoordinates([])).toBe(0);
      expect(query).not.toHaveBeenCalled();

      expect(
        await repo.clearJobCoordinates([first.id, second.id, "missing-job"]),
      ).toBe(2);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });
});

// listGatewayRefundOutcomes 的 SQL 次数（#1873）：契约只看结果，这里 spy
// 连接池证明「两张表各最多一条 SQL、空数组与全是非法 id 时一条都不发」
// ——Requester 详情页按 Job 一次取回退款与差额记录，查询次数不随全表
// 记录数增长（#1101）。
describePg("listGatewayRefundOutcomes SQL 次数（PG 专属）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("空数组不发 SQL；两个 Job 一次调用两张表各一条 SQL", async () => {
    const refundEntry = await repo.appendLedgerEntry({
      at: new Date("2026-01-01T08:00:00.000Z"),
      from: "SECURED:job-1",
      to: "REQUESTER:requester-1",
      amount: 12_345,
      jobId: "job-1",
      memo: "Refund Secured Amount",
    });
    await repo.recordGatewayRefund({
      ledgerEntryId: refundEntry.id,
      jobId: "job-1",
      paymentIntentId: "pi_test_1",
      amount: 12_345,
      reference: "refund-1",
    });
    const shortfallEntry = await repo.appendLedgerEntry({
      at: new Date("2026-01-01T08:00:00.000Z"),
      from: "SECURED:job-2",
      to: "REQUESTER:requester-1",
      amount: 15_000,
      jobId: "job-2",
      memo: "Refund Secured Amount",
    });
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: shortfallEntry.id,
      jobId: "job-2",
      paymentIntentId: "pi_test_2",
      entryAmount: 15_000,
      refundedAmount: 10_000,
      shortfall: 5_000,
    });

    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.listGatewayRefundOutcomes([])).toEqual({
        refunds: [],
        shortfalls: [],
      });
      expect(query).not.toHaveBeenCalled();

      // 全是非法形状的 id（含 NUL 的串会让 PG 抛 invalid byte sequence）
      // 也不发 SQL，按查无处理
      expect(
        await repo.listGatewayRefundOutcomes([
          "job\u00001",
          "job/1",
          "job／1",
        ]),
      ).toEqual({ refunds: [], shortfalls: [] });
      expect(query).not.toHaveBeenCalled();

      const outcomes = await repo.listGatewayRefundOutcomes([
        "job-1",
        "job-2",
        "missing-job",
      ]);
      expect(outcomes.refunds).toHaveLength(1);
      expect(outcomes.refunds[0].ledgerEntryId).toBe(refundEntry.id);
      expect(outcomes.shortfalls).toHaveLength(1);
      expect(outcomes.shortfalls[0].ledgerEntryId).toBe(shortfallEntry.id);
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      query.mockRestore();
    }
  });
});

// listWorkerTierInputs 的 SQL 次数（#1611）：契约只看结果，这里 spy 连接池
// 证明「一次调用固定四条 SQL、不随 Worker 数增长」——发布与加价重开时判
// 「有没有 Priority 候选」按它保证查库次数固定、不是 N+1。只查给定 Worker
// 的 listWorkerTierInputsFor（#3864）同样在这里 spy：空数组一次库都不碰。
describePg("listWorkerTierInputs / listWorkerTierInputsFor SQL 次数（PG 专属）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  /**
   * 一个有资料、带一条 Credential 的 Worker。withHistory 时另有一张
   * accepted 的单和一条 Requester 给的 5 分（写法照上面 clearAssignmentLocations
   * 的用例），让按 workerId / rateeId 分组的两条 SQL 都查得到行。返回 userId。
   */
  async function workerWithProfile(
    phone: string,
    n: number,
    withHistory: boolean,
  ): Promise<string> {
    const user = await repo.createUser({ phone, role: "worker" });
    await repo.saveWorkerProfile({
      userId: user.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 15,
      categoryIds: ["moving"],
      equipment: [],
    });
    await repo.createWorkerCredential({
      id: `wc-1611-sql-${n}`,
      workerId: user.id,
      typeId: "electrician",
      licenceNumber: `EW-1611-sql-${n}`,
      photoRef: `photo/wc-1611-sql-${n}`,
      status: "pending",
      submittedAt: new Date("2026-03-01T09:00:00.000Z"),
    });
    if (withHistory) {
      const job = await repo.saveJob(openJob(`Tier 输入次数 ${n}`));
      const claimed = await repo.claimJob(job.id, user.id, GRAB_AT);
      if (claimed === undefined) {
        throw new Error("前置 claimJob 意外返回 undefined");
      }
      const accepted: Assignment = {
        ...claimed,
        status: "accepted",
        acceptedAt: new Date("2026-01-05T12:10:00.000Z"),
      };
      expect(
        await repo.transitionAssignment(accepted, {
          status: "grabbed",
          rejections: 0,
          variations: 0,
          variationPending: false,
          disputed: false,
        }),
      ).toEqual(accepted);
      await repo.saveRating({
        assignmentId: accepted.id,
        raterSide: "requester",
        raterId: "requester-1",
        rateeId: user.id,
        score: 5,
        createdAt: new Date("2026-01-05T12:20:00.000Z"),
      });
    }
    return user.id;
  }

  it("一个 Worker 与三个 Worker 一次调用都是四条 SQL；数据照常读到", async () => {
    const alone = await workerWithProfile("+64211234581", 1, false);
    const query = vi.spyOn(pool, "query");
    try {
      const one = await repo.listWorkerTierInputs();
      expect(one.map((input) => input.userId)).toEqual([alone]);
      expect(query).toHaveBeenCalledTimes(4);

      // 再加两个人：分组查询有行了，SQL 条数不变（造数据的查询不计）。
      const rated = await workerWithProfile("+64211234582", 2, true);
      const third = await workerWithProfile("+64211234583", 3, false);
      query.mockClear();
      const three = await repo.listWorkerTierInputs();
      expect(query).toHaveBeenCalledTimes(4);

      // 顺序按 userId（UUID）不做保证，按集合比。
      expect(three.map((input) => input.userId).sort()).toEqual(
        [alone, rated, third].sort(),
      );
      const byUser = new Map(three.map((input) => [input.userId, input]));
      expect(byUser.get(rated)).toMatchObject({
        stats: { completedJobs: 1, averageRating: 5, ratingCount: 1 },
        credentials: [{ id: "wc-1611-sql-2" }],
      });
      expect(byUser.get(third)).toMatchObject({
        stats: { completedJobs: 0, averageRating: null, ratingCount: 0 },
        credentials: [{ id: "wc-1611-sql-3" }],
      });
    } finally {
      query.mockRestore();
    }
  });

  // #3864：只查给定 Worker 的版本。空数组一次库都不碰（契约只断返回
  // []）；非空时同样是固定四条 SQL，不随入参人数与全平台 Worker 数增长，
  // 且四条都带着同一份 id 数组——漏掉任何一条的过滤，那条就退化回全表
  // 聚合（结果照样对，只有 spy SQL 看得出来）。
  it("listWorkerTierInputsFor：空数组 0 次 SQL；1 个与 3 个 id 都是四条 SQL，每条都带 id 数组参数；结果等于整表读过滤到入参", async () => {
    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.listWorkerTierInputsFor([])).toEqual([]);
      expect(query).not.toHaveBeenCalled();

      // 仓库里另有三个有资料的人（含带统计的）；造数据的查询不计。
      const alone = await workerWithProfile("+64211234584", 4, false);
      const rated = await workerWithProfile("+64211234585", 5, true);
      const third = await workerWithProfile("+64211234586", 6, false);

      // 四条 SQL 各读一张表，最后一个参数都是入参的 id 数组（assignments、
      // ratings 两条前面还有 status / raterSide 参数）。
      const expectFourScopedSql = (ids: readonly string[]) => {
        expect(query).toHaveBeenCalledTimes(4);
        const sqls = query.mock.calls.map((call) => sqlAndValuesOf(call));
        for (const table of [
          "worker_profiles",
          "assignments",
          "ratings",
          "worker_credentials",
        ]) {
          const hits = sqls.filter((sql) => sql.text.includes(`"${table}"`));
          expect(hits, table).toHaveLength(1);
          expect(hits[0]?.values.at(-1), table).toEqual(ids);
        }
      };

      // 入参只给一个人（外加一个没资料的 id）：四条 SQL，读到的只有他。
      query.mockClear();
      const oneIds = [alone, "no-such-worker"];
      const one = await repo.listWorkerTierInputsFor(oneIds);
      expectFourScopedSql(oneIds);
      expect(one.map((input) => input.userId)).toEqual([alone]);
      expect(one[0]).toMatchObject({
        stats: { completedJobs: 0, averageRating: null, ratingCount: 0 },
        credentials: [{ id: "wc-1611-sql-4" }],
      });

      // 入参给三个人：SQL 条数不变，读到的只有这三个人。
      query.mockClear();
      const ids = [alone, rated, third];
      const three = await repo.listWorkerTierInputsFor(ids);
      expectFourScopedSql(ids);
      expect(three.map((input) => input.userId).sort()).toEqual(
        [...ids].sort(),
      );

      // 结果与整表读过滤到入参逐字段相同（顺序也同：按 userId 排）。
      expect(three).toEqual(
        (await repo.listWorkerTierInputs()).filter((input) =>
          ids.includes(input.userId),
        ),
      );
      const byUser = new Map(three.map((input) => [input.userId, input]));
      expect(byUser.get(rated)).toMatchObject({
        stats: { completedJobs: 1, averageRating: 5, ratingCount: 1 },
        credentials: [{ id: "wc-1611-sql-5" }],
      });
    } finally {
      query.mockRestore();
    }
  });
});

// listOrganizationsForUser 的 SQL 形状（#1162）：契约只看结果，这里 spy
// 连接池证明「userId 形状不对在查库前就返回空数组、合法调用只发一条
// SQL」——「我的工单」loader 按它保证不是 N+1，含 NUL 的串也不会冒成
// PG 的 invalid byte sequence 500。
describePg("listOrganizationsForUser SQL 形状与次数（PG 专属）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it.each(allMaliciousStrings)(
    "形状不对的 userId（$label）返回 []，pool.query 一次都没调",
    async ({ value }) => {
      const query = vi.spyOn(pool, "query");
      try {
        await expect(
          repo.listOrganizationsForUser(value),
        ).resolves.toEqual([]);
        expect(query).not.toHaveBeenCalled();
      } finally {
        query.mockRestore();
      }
    },
  );

  it("用户在两个 Organization 时一次调用只发一条 SQL，按加入顺序", async () => {
    const admin = await repo.createUser({
      phone: "+64211234588",
      role: "requester",
    });
    const member = await repo.createUser({
      phone: "+64211234589",
      role: "requester",
    });
    for (const [i, name] of ["形状查询甲", "形状查询乙"].entries()) {
      const org = await repo.createOrganization({
        name,
        // 同一 NZBN 只能建一家（#3300）：两家夹具各用一个 NZBN。
        nzbn: `942903568128${i}`,
        createdAt: new Date("2026-01-08T08:00:00.000Z"),
      });
      await repo.addOrganizationMember({
        orgId: org.id,
        userId: admin.id,
        role: "admin",
      });
      await repo.addOrganizationMember({
        orgId: org.id,
        userId: member.id,
        role: "member",
      });
    }
    const query = vi.spyOn(pool, "query");
    try {
      const orgs = await repo.listOrganizationsForUser(member.id);
      expect(orgs.map((o) => o.name)).toEqual(["形状查询甲", "形状查询乙"]);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });

  // 守卫是 isPlausibleUserId 不是 isValidOrgId：种子账号 id 形如
  // requester-1，不是 UUID，换成只认 UUID 的守卫会让这类用户永远查出 []。
  it("非 UUID 形状的 userId（requester-1 一类）照样查出所在 Organization", async () => {
    const user = await repo.createUser({
      id: "requester-org-1162",
      phone: "+64211234590",
      role: "requester",
    });
    const org = await repo.createOrganization({
      name: "非UUID用户组织",
      nzbn: "9429035681281",
      createdAt: new Date("2026-01-08T08:00:00.000Z"),
    });
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: user.id,
      role: "admin",
    });
    const orgs = await repo.listOrganizationsForUser(user.id);
    expect(orgs.map((o) => o.id)).toEqual([org.id]);
  });
});

// listOrganizationMembershipsForUser 的 SQL 形状（#1431）：发布页选择器
// 的数据源，和 listOrganizationsForUser 一样「userId 形状不对在查库前
// 就返回空数组、合法调用只发一条 SQL」——授权筛选在 core 内存里做，
// 不能对每个 Organization 再逐个查成员关系（N+1）。
describePg(
  "listOrganizationMembershipsForUser SQL 形状与次数（PG 专属）",
  () => {
    let pool: Pool;
    let repo: PostgresRepository;

    beforeAll(async () => {
      pool = new Pool({ connectionString: pgTestUrl() });
      await runMigrations(pool);
      repo = new PostgresRepository(pool);
    });

    beforeEach(async () => {
      await truncateAll(pool);
    });

    afterAll(async () => {
      await pool.end();
    });

    it.each(allMaliciousStrings)(
      "形状不对的 userId（$label）返回 []，pool.query 一次都没调",
      async ({ value }) => {
        const query = vi.spyOn(pool, "query");
        try {
          await expect(
            repo.listOrganizationMembershipsForUser(value),
          ).resolves.toEqual([]);
          expect(query).not.toHaveBeenCalled();
        } finally {
          query.mockRestore();
        }
      },
    );

    it("库里还有与本人无关的 Organization 时一次调用只发一条 SQL，按加入顺序带回组织行与成员行", async () => {
      const member = await repo.createUser({
        phone: "+64211234595",
        role: "requester",
      });
      // 与本人无关的 Organization 先造一批：次数不随 Organization 总数增长。
      // 同一 NZBN 只能建一家（#3300）：夹具里每家各用一个 NZBN。
      for (const [i, name] of ["无关组织甲", "无关组织乙", "无关组织丙"].entries()) {
        await repo.createOrganization({
          name,
          nzbn: `942903568128${i}`,
          createdAt: new Date("2026-01-09T08:00:00.000Z"),
        });
      }
      const ownOrgNames = ["本人组织甲", "本人组织乙"];
      for (const [i, name] of ownOrgNames.entries()) {
        const org = await repo.createOrganization({
          name,
          nzbn: `942903568129${i}`,
          createdAt: new Date("2026-01-09T09:00:00.000Z"),
        });
        await repo.addOrganizationMember({
          orgId: org.id,
          userId: member.id,
          role: "admin",
        });
      }
      const query = vi.spyOn(pool, "query");
      try {
        const memberships = await repo.listOrganizationMembershipsForUser(
          member.id,
        );
        expect(memberships.map((m) => m.organization.name)).toEqual(
          ownOrgNames,
        );
        expect(
          memberships.every((m) => m.member.userId === member.id),
        ).toBe(true);
        expect(query).toHaveBeenCalledTimes(1);
      } finally {
        query.mockRestore();
      }
    });
  },
);

// clearAssignmentLocations 的 8 列必须全部置 NULL（#462）：读回路径
// assignmentFromRow 是「四列全非 NULL 才算有定位」，只清一部分列时读回
// 也显示未提供定位、契约用例看不出来，这里用原始 SQL 直接查列。
describePg("clearAssignmentLocations 8 列置 NULL（PG 专属）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("清理后原始 SQL 查 8 列全部是 NULL", async () => {
    const job = await repo.saveJob(openJob("定位保存期限 8 列"));
    const claimed = await repo.claimJob(job.id, "worker-1", GRAB_AT);
    if (claimed === undefined) {
      throw new Error("前置 claimJob 意外返回 undefined");
    }
    const accepted: Assignment = {
      ...claimed,
      status: "accepted",
      acceptedAt: new Date("2026-01-05T12:10:00.000Z"),
      checkInLocation: {
        lat: -36.8485,
        lng: 174.7633,
        accuracyM: 13,
        capturedAt: new Date("2026-01-05T09:04:30.000Z"),
      },
      evidence: {
        photoRefs: ["photo-1"],
        note: { text: "all done", lang: "en" },
        submittedAt: new Date("2026-01-05T11:40:00.000Z"),
        location: {
          lat: -41.2865,
          lng: 174.7762,
          accuracyM: 0,
          capturedAt: new Date("2026-01-05T11:39:30.000Z"),
        },
      },
    };
    const saved = await repo.transitionAssignment(accepted, {
      status: "grabbed",
      rejections: 0,
      variations: 0,
      variationPending: false,
      disputed: false,
    });
    if (saved === undefined) {
      throw new Error("前置 transitionAssignment 意外返回 undefined");
    }

    expect(await repo.clearAssignmentLocations([accepted.id])).toBe(1);

    const { rows } = await pool.query(
      `SELECT check_in_lat, check_in_lng, check_in_accuracy_m, check_in_located_at,
              evidence_lat, evidence_lng, evidence_accuracy_m, evidence_located_at
         FROM assignments WHERE id = $1`,
      [accepted.id],
    );
    expect(rows).toHaveLength(1);
    for (const column of Object.values(rows[0])) {
      expect(column).toBeNull();
    }
  });

  it("带 bands 清理后距离档落库：只给一相时另一相列保持 NULL（#3325 第 7 项）", async () => {
    const makeAccepted = async (title: string, workerId: string) => {
      const job = await repo.saveJob(openJob(title));
      const claimed = await repo.claimJob(job.id, workerId, GRAB_AT);
      if (claimed === undefined) {
        throw new Error("前置 claimJob 意外返回 undefined");
      }
      const accepted: Assignment = {
        ...claimed,
        status: "accepted",
        acceptedAt: new Date("2026-01-05T12:10:00.000Z"),
        checkInLocation: {
          lat: -36.8485,
          lng: 174.7633,
          accuracyM: 13,
          capturedAt: new Date("2026-01-05T09:04:30.000Z"),
        },
        evidence: {
          photoRefs: ["photo-1"],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
          location: {
            lat: -41.2865,
            lng: 174.7762,
            accuracyM: 0,
            capturedAt: new Date("2026-01-05T11:39:30.000Z"),
          },
        },
      };
      const saved = await repo.transitionAssignment(accepted, {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      });
      if (saved === undefined) {
        throw new Error("前置 transitionAssignment 意外返回 undefined");
      }
      return accepted;
    };
    const both = await makeAccepted("距离档双相落库", "worker-1");
    const checkInOnly = await makeAccepted("距离档只给一相", "worker-2");

    expect(
      await repo.clearAssignmentLocations(
        [both.id, checkInOnly.id],
        new Map([
          [both.id, { checkIn: "within500m", evidence: "beyond2km" }],
          [checkInOnly.id, { checkIn: "unavailable" }],
        ]),
      ),
    ).toBe(2);

    const { rows } = await pool.query(
      `SELECT id, check_in_distance_band, evidence_distance_band,
              check_in_lat, evidence_located_at
         FROM assignments WHERE id = ANY($1) ORDER BY id`,
      [[both.id, checkInOnly.id]],
    );
    expect(rows).toHaveLength(2);
    const byId = new Map(rows.map((row) => [row.id as string, row]));
    expect(byId.get(both.id)?.check_in_distance_band).toBe("within500m");
    expect(byId.get(both.id)?.evidence_distance_band).toBe("beyond2km");
    // 该相没给值：距离档列保持 NULL，读回才无此键
    expect(byId.get(checkInOnly.id)?.check_in_distance_band).toBe("unavailable");
    expect(byId.get(checkInOnly.id)?.evidence_distance_band).toBeNull();
    // 8 列定位仍全 NULL
    expect(byId.get(both.id)?.check_in_lat).toBeNull();
    expect(byId.get(both.id)?.evidence_located_at).toBeNull();
  });

  it("距离档列拒绝白名单以外的值：CHECK 约束生效（#3325 第 7 项）", async () => {
    const job = await repo.saveJob(openJob("距离档 CHECK"));
    const claimed = await repo.claimJob(job.id, "worker-1", GRAB_AT);
    if (claimed === undefined) {
      throw new Error("前置 claimJob 意外返回 undefined");
    }

    const rejection = pool.query(
      `UPDATE assignments SET check_in_distance_band = '500m' WHERE id = $1`,
      [claimed.id],
    );
    await expect(rejection).rejects.toMatchObject({ code: "23514" });
    await expect(rejection).rejects.toThrow(
      /assignments_check_in_distance_band_check/,
    );

    const evidenceRejection = pool.query(
      `UPDATE assignments SET evidence_distance_band = '2km+' WHERE id = $1`,
      [claimed.id],
    );
    await expect(evidenceRejection).rejects.toMatchObject({ code: "23514" });
    await expect(evidenceRejection).rejects.toThrow(
      /assignments_evidence_distance_band_check/,
    );
  });
});

// getRating 的形状守卫（#588）：id 不过 isPlausibleId、side 不过
// isRatingSide 时必须在查库前就返回 undefined——不然含 NUL 的串会冒成
// PG 的 invalid byte sequence 500。spy 在 pool.query 上，去掉守卫就红。
describePg("getRating 非法 id / side 不发查询（PG 专属）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("含 NUL 的 assignmentId：返回 undefined，pool.query 一次都没调", async () => {
    const query = vi.spyOn(pool, "query");
    try {
      await expect(
        repo.getRating("a\u0000b", "worker"),
      ).resolves.toBeUndefined();
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
  });

  it("非法 raterSide（大小写不同）：返回 undefined，pool.query 一次都没调", async () => {
    const query = vi.spyOn(pool, "query");
    try {
      await expect(
        repo.getRating("missing", "Worker" as RatingSide),
      ).resolves.toBeUndefined();
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
  });
});

// #3299：getOrganizationNames 的空数组（与整理后全为脏 id 的数组）不发
// 查询——契约两侧同语义，但「不发查询」只能对 PG 断言（写法同上面的
// getRating）。
describePg("getOrganizationNames 不发查询的入参（PG 专属）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("空数组：返回空 Map，pool.query 一次都没调", async () => {
    const query = vi.spyOn(pool, "query");
    try {
      await expect(repo.getOrganizationNames([])).resolves.toEqual(new Map());
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
  });

  it("整理后全为形状非法的 id：返回空 Map，pool.query 一次都没调", async () => {
    const query = vi.spyOn(pool, "query");
    try {
      await expect(
        repo.getOrganizationNames(["a\u0000b", "", "org／1", "  "]),
      ).resolves.toEqual(new Map());
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
  });
});

// 预置 Category 由迁移写入（#173）：只跑迁移后 15 行就在库里，
// 参数与代码常量 PRESET_CATEGORIES 完全一致。categories 不进
// truncateAll，契约用例残留的 test- 行用 id 过滤掉。
describePg("categories 预置（迁移写入）", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("迁移后 listCategories 的预置 15 行等于 PRESET_CATEGORIES（按 sortOrder 升序）", async () => {
    const repo = new PostgresRepository(pool);
    const presetIds = new Set(PRESET_CATEGORIES.map((c) => c.id));
    const presets = (await repo.listCategories()).filter((c) =>
      presetIds.has(c.id),
    );
    // 迁移 0092 给已有行回填 No-show 宽限分钟默认 30（#2544）：预置
    // 定义本身不带该字段，读回都带默认值。
    const withGrace = PRESET_CATEGORIES.map((c) => ({
      ...c,
      noShowGraceMinutes: 30,
    }));
    expect(presets).toEqual(withGrace);
  });

  // 上一条只按预置 id 过滤，查不出迁移多插的行；这条要求除契约测试
  // 自建的 test- 行外一个不多、一个不少（#198），少插 / 多插 / 顺序错都会红。
  it("categories 除 test- 行外恰好 15 行且等于 PRESET_CATEGORIES", async () => {
    const repo = new PostgresRepository(pool);
    const rows = (await repo.listCategories()).filter(
      (c) => !c.id.startsWith("test-"),
    );
    expect(rows).toHaveLength(15);
    // No-show 宽限分钟（#2544）：迁移 0092 回填默认 30，读回都带。
    expect(rows).toEqual(
      PRESET_CATEGORIES.map((c) => ({ ...c, noShowGraceMinutes: 30 })),
    );
    // 迁移 0015 只加列不回填：预置 15 行的名称继续走 i18n 字典，
    // 读回不该有 names 键（#361）。迁移 0035 加列（#716）、0037 给四个
    // 持牌类预置写接单所需 Credential（#717），其余 11 行不设；
    // toEqual 分不清 undefined，得逐行查键。
    const licensed = new Set([
      "locksmith",
      "plumbing",
      "electrical",
      "gasfitting",
    ]);
    for (const row of rows) {
      expect(row).not.toHaveProperty("names");
      if (!licensed.has(row.id)) {
        expect(row).not.toHaveProperty("requiredCredential");
      }
    }
  });

  it("evidence_type 只允许 pickup-delivery / before-after：原生 SQL 与 saveCategory 都被拒绝", async () => {
    // 契约自建的行用 test- 前缀（categories 不进 truncateAll，见本文件头注释）。
    const id = `test-${crypto.randomUUID()}`;
    // NOT NULL 列全给：CHECK 在非空校验之后，任何列缺失都会先报别的错。
    const rejection = pool.query(
      `INSERT INTO categories (id, sort_order, call_out_fee, min_photos, warranty_days, fee_bps, fee_fixed, evidence_type)
       VALUES ($1, 99, 0, 1, 0, 0, 0, 'photo')`,
      [id],
    );
    await expect(rejection).rejects.toMatchObject({ code: "23514" });
    await expect(rejection).rejects.toThrow(/categories_evidence_type_check/);

    const repo = new PostgresRepository(pool);
    // saveCategory 的错误被 Drizzle 包成 Failed query，约束在 cause 里。
    await expect(
      repo.saveCategory({
        ...PRESET_CATEGORIES[0],
        id: `test-${crypto.randomUUID()}`,
        evidenceType: "x" as never,
      }),
    ).rejects.toMatchObject({
      cause: { code: "23514", constraint: "categories_evidence_type_check" },
    });
  });
});

// #2544 No-show 宽限分钟：迁移 0092 只新增带默认值的列，存量行与迁移前
// 形态的 INSERT 都靠列默认值得到 30；读取兜底见 core/no-show.ts。
describePg("PostgresRepository categories No-show 宽限分钟（迁移兼容）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("迁移前的存量行（不带该列的 INSERT）读回 noShowGraceMinutes 是 30", async () => {
    const id = `test-${crypto.randomUUID()}`;
    // 模拟迁移前的存量行：INSERT 不写新列——ADD COLUMN ... DEFAULT 30
    // NOT NULL 对存量行回填 30，迁移前形态的 INSERT 由列默认值补 30。
    await pool.query(
      `INSERT INTO categories (id, sort_order, call_out_fee, min_photos, warranty_days, fee_bps, fee_fixed, evidence_type)
       VALUES ($1, 99, 0, 1, 0, 0, 0, 'before-after')`,
      [id],
    );
    expect(await repo.getCategory(id)).toMatchObject({
      id,
      noShowGraceMinutes: 30,
    });
  });

  it("新列形状：no_show_grace_minutes 为 integer、NOT NULL、默认 30", async () => {
    const result = await pool.query<{
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_name = 'categories'
         AND column_name = 'no_show_grace_minutes'`,
    );
    expect(result.rows).toEqual([
      { data_type: "integer", is_nullable: "NO", column_default: "30" },
    ]);
  });
});

// #2884「跟随全局」标记：迁移 0102 新增 fee_follows_global（默认 false =
// 单独设置），并把仍是旧默认费率（fee_bps = 500 且 fee_fixed = 30）的行
// UPDATE 成 true。UPDATE 原句在 app/db/migration-safety.ts 的白名单里
// 精确放行（#2876 票面 2026-12-25 用户拍板）；这里是迁移后重放该句的
// 效果，验证条件只命中 500/30。
describePg("PostgresRepository categories 跟随全局标记（迁移 0102）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("新列形状：fee_follows_global 为 boolean、NOT NULL、默认 false", async () => {
    const result = await pool.query<{
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_name = 'categories'
         AND column_name = 'fee_follows_global'`,
    );
    expect(result.rows).toEqual([
      { data_type: "boolean", is_nullable: "NO", column_default: "false" },
    ]);
  });

  it("重放 0102 的 UPDATE 原句：只有 500/30 读回 feeFollowsGlobal: true，改过任一项的保持无键", async () => {
    const ids = [
      `test-${crypto.randomUUID()}`, // 仍是默认费率 500/30
      `test-${crypto.randomUUID()}`, // 改过基点：600/30
      `test-${crypto.randomUUID()}`, // 改过固定额：500/0
    ];
    try {
      // 原生 SQL 插入（不写新列，走列默认 false = 单独设置）。
      const rates: Array<[string, number, number]> = [
        [ids[0]!, 500, 30],
        [ids[1]!, 600, 30],
        [ids[2]!, 500, 0],
      ];
      for (const [id, bps, fixed] of rates) {
        await pool.query(
          `INSERT INTO categories (id, sort_order, call_out_fee, min_photos, warranty_days, fee_bps, fee_fixed, evidence_type)
           VALUES ($1, 99, 0, 1, 0, $2, $3, 'before-after')`,
          [id, bps, fixed],
        );
      }
      // 0102 的 UPDATE 原句（与 migration-safety.ts 白名单逐字一致）。
      await pool.query(
        'UPDATE "categories" SET "fee_follows_global" = true WHERE "fee_bps" = 500 AND "fee_fixed" = 30',
      );

      const readBack = await repo.listCategories();
      const onlyDefault = readBack.find((c) => c.id === ids[0]);
      expect(onlyDefault?.feeFollowsGlobal).toBe(true);

      const changedBps = readBack.find((c) => c.id === ids[1]);
      expect(changedBps).toBeDefined();
      expect(changedBps).not.toHaveProperty("feeFollowsGlobal");

      const changedFixed = readBack.find((c) => c.id === ids[2]);
      expect(changedFixed).toBeDefined();
      expect(changedFixed).not.toHaveProperty("feeFollowsGlobal");

      // 单行读回同语义（getCategory 与 categoryFromRow 同一路径）。
      expect((await repo.getCategory(ids[0]!))?.feeFollowsGlobal).toBe(true);
      expect(await repo.getCategory(ids[1]!)).not.toHaveProperty(
        "feeFollowsGlobal",
      );
    } finally {
      // categories 不在 truncateAll 里：测试新插的行自己清。
      await pool.query("DELETE FROM categories WHERE id = ANY($1)", [ids]);
    }
  });
});

// 重新放出两列（#2554，迁移 0094）：只加可空列，不回填——旧 Job 读回
// 不带两个键，新列 NULL。
describePg("PostgresRepository jobs 重新放出两列（迁移兼容）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("迁移前的存量 Job（不写两列的 INSERT）读回没有 reopenedAt / originalTimeWindowEnd，库里两列为 NULL", async () => {
    // 模拟迁移前的存量行：INSERT 不带两个新列（全 NULL）。
    await pool.query(
      `INSERT INTO jobs (id, requester_id, title, description, price, status, time_window_start, time_window_end, published_at)
       VALUES ('legacy-reopen', 'requester-1', '搬桌子', '{"text":"搬桌子","lang":"zh-CN"}', 10000, 'open',
               '2026-12-02T09:00:00Z', '2026-12-02T12:00:00Z', '2026-12-01T10:05:00Z')`,
    );
    const job = await repo.getJob("legacy-reopen");
    // 先断言读得回：getJob 返回 undefined 时下面两条 not.toHaveProperty 会假通过
    expect(job?.id).toBe("legacy-reopen");
    expect(job).not.toHaveProperty("reopenedAt");
    expect(job).not.toHaveProperty("originalTimeWindowEnd");

    const row = await pool.query<{ reopened_at: string | null; original_time_window_end: string | null }>(
      "SELECT reopened_at, original_time_window_end FROM jobs WHERE id = 'legacy-reopen'",
    );
    expect(row.rows).toEqual([
      { reopened_at: null, original_time_window_end: null },
    ]);
  });

  it("新列形状：reopened_at、original_time_window_end 都是可空的 timestamptz", async () => {
    const result = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
    }>(
      `SELECT column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_name = 'jobs'
         AND column_name IN ('reopened_at', 'original_time_window_end')`,
    );
    expect(result.rows.sort((a, b) => a.column_name.localeCompare(b.column_name))).toEqual([
      {
        column_name: "original_time_window_end",
        data_type: "timestamp with time zone",
        is_nullable: "YES",
      },
      { column_name: "reopened_at", data_type: "timestamp with time zone", is_nullable: "YES" },
    ]);
  });
});

// 预置 Credential 类型由迁移写入（#492）：只跑迁移后五行就在库里，
// 参数与代码常量 PRESET_CREDENTIAL_TYPES 完全一致。credential_types
// 不进 truncateAll（验收标准 3）：预置是长期数据，测试之间保留；
// 契约用例残留的 test- 行按 id 过滤掉。
describePg("credential_types 预置（迁移写入）", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("迁移后 credential_types 除 test- 行外恰好五行且等于 PRESET_CREDENTIAL_TYPES", async () => {
    const repo = new PostgresRepository(pool);
    const rows = (await repo.listCredentialTypes()).filter(
      (t) => !t.id.startsWith("test-"),
    );
    expect(rows).toHaveLength(5);
    expect(rows).toEqual([...PRESET_CREDENTIAL_TYPES]);
  });

  it("truncateAll 不清 credential_types：清空全部业务表后预置五行仍在", async () => {
    await truncateAll(pool);
    const repo = new PostgresRepository(pool);
    const rows = (await repo.listCredentialTypes()).filter(
      (t) => !t.id.startsWith("test-"),
    );
    expect(rows).toEqual([...PRESET_CREDENTIAL_TYPES]);
  });
});

// 预置 Tier 规则由迁移写入（#481）：只跑迁移后四行就在库里，数值与
// 代码常量 DEFAULT_TIER_RULES 完全一致（tier 是 text 主键，没有契约
// 测试会自建的行，不用过滤）。tier_rules 不进 truncateAll（同
// categories：迁移写入的配置），契约用例改过规则要在 finally 还原。
describePg("tier_rules 预置（迁移写入）", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("迁移后 listTierRules 恰好四行、等于 DEFAULT_TIER_RULES（从低到高）", async () => {
    const repo = new PostgresRepository(pool);
    expect(await repo.listTierRules()).toEqual([...DEFAULT_TIER_RULES]);
  });

  it("truncateAll 不清 tier_rules：清空全部业务表后默认四行仍在", async () => {
    await truncateAll(pool);
    const repo = new PostgresRepository(pool);
    expect(await repo.listTierRules()).toEqual([...DEFAULT_TIER_RULES]);
  });

  it("newcomer 行挪到物理顺序末尾后，读出仍按 TIERS 从低到高；结束后物理顺序复原", async () => {
    // PG 的 UPDATE 总是写新元组并追加到表尾（同值也不例外）：自赋值把
    // newcomer 挪到物理顺序最后，逻辑值不变。listTierRules 的排序在代码
    // 里按 TIERS 做（tier 是 text 主键，靠 PG 返回顺序只会得到码点序），
    // 这里锁住「物理顺序不决定读出顺序」。
    //
    // 挪完要还原物理顺序：tier_rules 不进 truncateAll，迁移预置的四行
    // 就是同 describe 里其他用例看到的初始状态。finally 里按开始前的
    // 物理顺序对四行各做一次同值 UPDATE，行依次追加回表尾，物理顺序
    // 复原（断言挪走 finally 里的还原会变红）。
    const physicalTiers = async () =>
      (await pool.query("select tier from tier_rules order by ctid")).rows.map(
        (row: { tier: string }) => row.tier,
      );
    const sameValueUpdate = (tier: string) =>
      pool.query(
        "update tier_rules set min_completed_jobs = min_completed_jobs, min_average_rating = min_average_rating, requires_credential = requires_credential, max_concurrent_assignments = max_concurrent_assignments where tier = $1",
        [tier],
      );
    const before = await physicalTiers();
    try {
      await sameValueUpdate("newcomer");
      const repo = new PostgresRepository(pool);
      expect((await repo.listTierRules()).map((rule) => rule.tier)).toEqual([
        ...TIERS,
      ]);
    } finally {
      for (const tier of before) {
        await sameValueUpdate(tier);
      }
    }
    expect(await physicalTiers()).toEqual(before);
  });
});

// 预置开放阶段配置由迁移写入（#735）：只跑迁移后行就在库里，数值与代码
// 常量 DEFAULT_OPEN_PHASE_CONFIG 完全一致。open_phase_config 不进
// truncateAll（同 tier_rules：迁移写入的配置），契约用例改过配置要在
// finally 还原。
describePg("open_phase_config 预置（迁移写入）", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  // 直接查表：getOpenPhaseConfig 在空表时回落代码常量，经 repo 读
  // 分不出默认值来自迁移还是回落（PR #856 审查）。
  const configRows = async () =>
    (
      await pool.query(
        "select id, favorite_minutes, priority_minutes from open_phase_config",
      )
    ).rows;

  it("迁移写入恰好一行默认配置，与 DEFAULT_OPEN_PHASE_CONFIG 一致", async () => {
    expect(await configRows()).toEqual([
      {
        id: 1,
        favorite_minutes: DEFAULT_OPEN_PHASE_CONFIG.favoriteMinutes,
        priority_minutes: DEFAULT_OPEN_PHASE_CONFIG.priorityMinutes,
      },
    ]);
    const repo = new PostgresRepository(pool);
    expect(await repo.getOpenPhaseConfig()).toEqual({
      ...DEFAULT_OPEN_PHASE_CONFIG,
    });
  });

  it("truncateAll 不清 open_phase_config：清空全部业务表后默认配置那一行仍在", async () => {
    await truncateAll(pool);
    expect(await configRows()).toEqual([
      {
        id: 1,
        favorite_minutes: DEFAULT_OPEN_PHASE_CONFIG.favoriteMinutes,
        priority_minutes: DEFAULT_OPEN_PHASE_CONFIG.priorityMinutes,
      },
    ]);
  });

  it("有预置行时 getOpenPhaseConfig 不打告警", async () => {
    const repo = new PostgresRepository(pool);
    // vite.config.ts 设了 disableConsoleIntercept: true，spy 要换成空实现
    // 并在结束时恢复，否则错误输出混进 Vitest 自己的报告。
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await repo.getOpenPhaseConfig();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("空表回落代码默认值并打一条含「默认」的告警", async () => {
    const repo = new PostgresRepository(pool);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await pool.query("delete from open_phase_config");
      expect(await repo.getOpenPhaseConfig()).toEqual({
        ...DEFAULT_OPEN_PHASE_CONFIG,
      });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain("默认");
    } finally {
      // 预置行必须紧跟着恢复（同一个 finally）：open_phase_config 不进
      // truncateAll，窗口拖长会让并行的别的用例读到空表。
      await repo.saveOpenPhaseConfig({ ...DEFAULT_OPEN_PHASE_CONFIG });
      errorSpy.mockRestore();
    }
  });
});

// 自动抢单默认配置由迁移写入（#1894），照 open_phase_config 预置那组：
// 只跑迁移后行就在库里，数值与代码常量 DEFAULT_AUTO_GRAB_CONFIG 完全一致。
// auto_grab_config 不进 truncateAll，契约用例改过配置要在 finally 还原。
describePg("auto_grab_config 预置（迁移写入）", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  // 直接查表：getAutoGrabConfig 在空表时回落代码常量，经 repo 读
  // 分不出默认值来自迁移还是回落。
  const configRows = async () =>
    (
      await pool.query(
        "select id, manual_grab_minutes, daily_cap, min_interval_minutes, min_reliability from auto_grab_config",
      )
    ).rows;

  const defaultRow = {
    id: 1,
    manual_grab_minutes: DEFAULT_AUTO_GRAB_CONFIG.manualGrabMinutes,
    daily_cap: DEFAULT_AUTO_GRAB_CONFIG.dailyCap,
    min_interval_minutes: DEFAULT_AUTO_GRAB_CONFIG.minIntervalMinutes,
    min_reliability: DEFAULT_AUTO_GRAB_CONFIG.minReliability,
  };

  it("迁移写入恰好一行默认配置，与 DEFAULT_AUTO_GRAB_CONFIG 一致", async () => {
    expect(await configRows()).toEqual([defaultRow]);
    const repo = new PostgresRepository(pool);
    expect(await repo.getAutoGrabConfig()).toEqual({
      ...DEFAULT_AUTO_GRAB_CONFIG,
    });
  });

  it("truncateAll 不清 auto_grab_config：清空全部业务表后默认配置那一行仍在", async () => {
    await truncateAll(pool);
    expect(await configRows()).toEqual([defaultRow]);
  });

  it("连续保存两次：表里仍只有一行，值是第二次保存的", async () => {
    const repo = new PostgresRepository(pool);
    const first = {
      manualGrabMinutes: 5,
      dailyCap: 7,
      minIntervalMinutes: 30,
      minReliability: 70,
    };
    const second = {
      manualGrabMinutes: 9,
      dailyCap: 11,
      minIntervalMinutes: 45,
      minReliability: 80,
    };
    try {
      await repo.saveAutoGrabConfig(first);
      await repo.saveAutoGrabConfig(second);
      expect(await configRows()).toEqual([
        {
          id: 1,
          manual_grab_minutes: 9,
          daily_cap: 11,
          min_interval_minutes: 45,
          min_reliability: 80,
        },
      ]);
    } finally {
      await repo.saveAutoGrabConfig({ ...DEFAULT_AUTO_GRAB_CONFIG });
    }
  });

  it("有预置行时 getAutoGrabConfig 不打告警", async () => {
    const repo = new PostgresRepository(pool);
    // vite.config.ts 设了 disableConsoleIntercept: true，spy 要换成空实现
    // 并在结束时恢复，否则错误输出混进 Vitest 自己的报告。
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await repo.getAutoGrabConfig();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("空表回落代码默认值并打一条含「默认」的告警", async () => {
    const repo = new PostgresRepository(pool);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await pool.query("delete from auto_grab_config");
      expect(await repo.getAutoGrabConfig()).toEqual({
        ...DEFAULT_AUTO_GRAB_CONFIG,
      });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain("默认");
    } finally {
      // 预置行必须紧跟着恢复（同一个 finally）：auto_grab_config 不进
      // truncateAll，窗口拖长会让并行的别的用例读到空表。
      await repo.saveAutoGrabConfig({ ...DEFAULT_AUTO_GRAB_CONFIG });
      errorSpy.mockRestore();
    }
  });
});

describePg("PostgresRepository 并发（ADR 0005 条件 UPDATE）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("两个 claimJob（Promise.all）抢同一 Job，只有一人拿到 Assignment，另一人得到 undefined", async () => {
    const job = await repo.saveJob(openJob("并发 Grab"));
    const results = await Promise.all([
      repo.claimJob(job.id, "worker-1", GRAB_AT),
      repo.claimJob(job.id, "worker-2", GRAB_AT),
    ]);
    const winner = results.find((r) => r !== undefined);
    expect(winner).toBeDefined();
    expect(results.filter((r) => r === undefined)).toHaveLength(1);
    expect(results.filter((r) => r !== undefined)).toHaveLength(1);

    const assignments = await repo.listAssignments();
    expect(assignments).toHaveLength(1);
    expect(assignments[0]).toEqual(winner);
    expect(await repo.getJob(job.id)).toEqual({ ...job, status: "grabbed" });
  });

  it("claimJob 先拿同一 Worker 的 advisory lock 再查重叠（#479）：锁被别的事务占着时阻塞、不同 Worker 不受影响，锁释放后照常完成", async () => {
    // Promise.all 的并发用例在 PG 上常常不交错（第二个事务新建连接时
    // 第一个已提交），去掉锁也能过；这里用另一条连接确定性地占住锁，
    // 断言 claimJob 真的在等它——去掉 pg_advisory_xact_lock 这条就变红。
    const held = await repo.saveJob(openJob("锁内被测的单"));
    const other = await repo.saveJob(openJob("另一名 Worker 的单"));
    const holder = await pool.connect();
    let released = false;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        "worker-1",
      ]);

      let settled = false;
      const pending = repo
        .claimJob(held.id, "worker-1", GRAB_AT)
        .finally(() => {
          settled = true;
        });
      // 不同 Worker 的锁键不同，不被这把锁挡住
      expect(
        await repo.claimJob(other.id, "worker-2", GRAB_AT),
      ).toBeDefined();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      expect((await repo.getJob(held.id))?.status).toBe("open");

      await holder.query("ROLLBACK");
      released = true;
      const claimed = await pending;
      expect(claimed?.workerId).toBe("worker-1");
      expect((await repo.getJob(held.id))?.status).toBe("grabbed");
    } finally {
      if (!released) {
        await holder.query("ROLLBACK");
      }
      holder.release();
    }
  });

  it("claimJob 设了 lock_timeout（#3751）：另一连接持 Job 行锁时约 3s 后以锁超时拒绝（isDbBusyError 为真），不会无限等待，Job 仍 open、无 Assignment", async () => {
    // 与 #479 / #854 同一手法：另一条连接确定性地占住目标 Job 的行锁，
    // claimJob 读 Job 的 FOR UPDATE 排在这把锁上——没设 lock_timeout 时
    // 它一直等到持锁事务提交（本测试里永远不提交），测试会挂到超时变红。
    const job = await repo.saveJob(openJob("锁等待超时的单"));
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT * FROM jobs WHERE id = $1 FOR UPDATE", [
        job.id,
      ]);

      const startedAt = Date.now();
      let rejection: unknown;
      await repo.claimJob(job.id, "worker-1", GRAB_AT).catch((error) => {
        rejection = error;
      });
      const elapsedMs = Date.now() - startedAt;
      // 确实等了 lock_timeout（GRAB_LOCK_TIMEOUT_MS = 3000）而不是秒拒：
      // 下限留 500ms 余量；上限 15s 证明没有无限等。
      expect(elapsedMs).toBeGreaterThanOrEqual(GRAB_LOCK_TIMEOUT_MS - 500);
      expect(elapsedMs).toBeLessThan(15_000);
      expect(rejection).toBeDefined();
      expect(isDbBusyError(rejection)).toBe(true);
      // 失败路径没有副作用：锁超时的事务已回滚，Job 仍 open。
      expect((await repo.getJob(job.id))?.status).toBe("open");
      expect(await repo.listAssignments()).toEqual([]);
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
    }
  }, 30_000);

  it("池耗尽的真实错误被 isDbBusyError 识别（#3751）：max 1 的池占住唯一连接后再 connect，超时错误没有 code 只有 pg-pool 那条消息", async () => {
    // 单独开一个小池：占满唯一的连接名额后，第二次 connect 在
    // connectionTimeoutMillis 后以「timeout exceeded when trying to
    // connect」拒绝——这就是 action 在池耗尽时实际拿到的错误形态。
    const tiny = new Pool({
      connectionString: pgTestUrl(),
      max: 1,
      connectionTimeoutMillis: 200,
    });
    const holder = await tiny.connect();
    try {
      let rejection: unknown;
      await tiny.connect().catch((error) => {
        rejection = error;
      });
      expect(rejection).toBeDefined();
      expect(isDbBusyError(rejection)).toBe(true);
      // 对照：这条消息的 Error 没有 code，走的是消息分支不是 code 分支。
      expect((rejection as { code?: string }).code).toBeUndefined();
    } finally {
      holder.release();
      await tiny.end();
    }
  });

  it("claimJob 读 Job 时锁行（#854）：改价事务持锁未提交时阻塞，提交后按新价比对抛 priceChanged，Job 仍 open、无 Assignment", async () => {
    // #961 审查提出的竞争：Worker 按价格 P 去 Grab，期间 Requester 把
    // 价格降到 P'。用另一条连接确定性地占住 Job 行（改价事务持锁不提
    // 交），断言 claimJob 真的在等它——提交后必须按新价 P' 比对而拒绝，
    // 不能按旧价 P（Worker 看到的价）占单。去掉实现里读 Job 的
    // .for("update") 这条就变红：claimJob 会返回 undefined（条件 UPDATE
    // 的 price 兜底抢空）而不是 priceChanged。
    const job = await repo.saveJob(openJob("改价竞争的单"));
    const holder = await pool.connect();
    let released = false;
    try {
      await holder.query("BEGIN");
      await holder.query("UPDATE jobs SET price = $1 WHERE id = $2", [
        4_000,
        job.id,
      ]);

      let settled = false;
      // 拒绝处理器必须在创建时就挂上：claimJob 可能在 COMMIT 的响应回到
      // 测试之前就 reject，晚挂会被 Vitest 记成未处理的拒绝而整轮失败。
      const outcome = repo
        .claimJob(job.id, "worker-1", GRAB_AT, undefined, job.price)
        .finally(() => {
          settled = true;
        })
        .then(
          (value) => {
            throw new Error(`claimJob 意外成功：${value?.id}`);
          },
          (error: unknown) => error,
        );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      expect((await repo.getJob(job.id))?.status).toBe("open");

      await holder.query("COMMIT");
      released = true;
      const rejection = await outcome;
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("priceChanged");
      }
      const after = await repo.getJob(job.id);
      expect(after?.status).toBe("open");
      expect(after?.price).toBe(4_000);
      expect(await repo.listAssignments()).toEqual([]);
    } finally {
      if (!released) {
        await holder.query("ROLLBACK");
      }
      holder.release();
    }
  });

  it("claimJob 在 BANW 锁后读 Ban（#1962）：另一事务锁内插入的 Ban 提交后，被阻塞的 claim 解锁后被拒（banned），Job 仍 open、无 Assignment", async () => {
    // 用另一条连接确定性地占住 BANW 锁（双 int 键，写法照上面的
    // banWorker #1937 用例），在锁内插入 Ban 再 COMMIT。claimJob 的
    // Worker 锁与读 Job 都不被它挡住，只有 BANW 那步在等：去掉
    // claimJob 里的取锁 + Ban 检查这条就变红（claim 会照常占单）。
    // 占锁事务必须 COMMIT——ROLLBACK 会丢掉 Ban，解锁后 claim 拿不到
    // 拒绝；Read Committed 下取锁语句返回后单独发一条 SELECT，才能
    // 读到刚提交的事件（不能并进取锁语句或 CTE）。
    const worker = await repo.createUser({
      phone: "+64219999904",
      role: "worker",
    });
    const job = await repo.saveJob(openJob("Ban 竞争的单"));
    const holder = await pool.connect();
    let released = false;
    try {
      await holder.query("BEGIN");
      // 命名空间与实现的 WORKER_BAN_LOCK_NAMESPACE（"BANW"）一致
      await holder.query("SELECT pg_advisory_xact_lock($1::int, hashtext($2))", [
        0x4241_4e57,
        worker.id,
      ]);
      await holder.query(
        "INSERT INTO worker_ban_events (worker_id, action, operator_id, reason, expires_at, at) VALUES ($1, 'ban', 'operator-1', 'Repeated no-shows', NULL, $2)",
        [worker.id, GRAB_AT.toISOString()],
      );

      let settled = false;
      // 拒绝处理器必须在创建时就挂上：claimJob 可能在 COMMIT 的响应回到
      // 测试之前就 reject，晚挂会被 Vitest 记成未处理的拒绝而整轮失败。
      const outcome = repo
        .claimJob(job.id, worker.id, GRAB_AT)
        .finally(() => {
          settled = true;
        })
        .then(
          (value) => {
            throw new Error(`claimJob 意外成功：${value?.id}`);
          },
          (error: unknown) => error,
        );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      expect((await repo.getJob(job.id))?.status).toBe("open");
      expect(await repo.listAssignments()).toEqual([]);

      await holder.query("COMMIT");
      released = true;
      const rejection = await outcome;
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("banned");
      }
      expect((await repo.getJob(job.id))?.status).toBe("open");
      expect(await repo.listAssignments()).toEqual([]);
    } finally {
      if (!released) {
        await holder.query("ROLLBACK");
      }
      holder.release();
    }
  });

  it("claimJobPush 带 dailyLimit 时先拿按 Worker 的 advisory xact lock 再计数（#648）：锁被别的事务占着时阻塞、不同 Worker 不受影响，锁释放后照常完成", async () => {
    // 双 int 键 (JOB_PUSH_LOCK_NAMESPACE, hashtext(workerId))：与 claimJob
    // 的单参数 hashtext(workerId)（#479）处在不同键空间。这里用另一条
    // 连接确定性地占住这把锁，断言 claimJobPush 真的在等它——去掉实现
    // 里的 pg_advisory_xact_lock 这条就变红（写法同上一条 #479 用例）。
    const worker = await repo.createUser({
      phone: "+64211234567",
      role: "worker",
    });
    const other = await repo.createUser({
      phone: "+64211234568",
      role: "worker",
    });
    const held = await repo.saveJob(openJob("锁内被测的推送"));
    const otherJob = await repo.saveJob(openJob("另一名 Worker 的推送"));
    const claim = (jobId: string, workerId: string) =>
      repo.claimJobPush({
        jobId,
        workerId,
        dayKey: "2026-01-05",
        sentAt: GRAB_AT,
        dailyLimit: 5,
      });
    const holder = await pool.connect();
    let released = false;
    try {
      await holder.query("BEGIN");
      // JOB_PUSH_LOCK_NAMESPACE = 0x5055_5348（postgres-repository.ts）。
      await holder.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
        0x50555348,
        worker.id,
      ]);

      let settled = false;
      const pending = claim(held.id, worker.id).finally(() => {
        settled = true;
      });
      // 不同 Worker 的锁键不同，不被这把锁挡住
      expect(await claim(otherJob.id, other.id)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);

      await holder.query("ROLLBACK");
      released = true;
      expect(await pending).toBe(true);
    } finally {
      if (!released) {
        await holder.query("ROLLBACK");
      }
      holder.release();
    }
  });

  it("两个 transitionAssignment（Promise.all）推进同一 Assignment，只有一次成功", async () => {
    const job = await repo.saveJob(openJob("并发推进"));
    const claimed = await repo.claimJob(job.id, "worker-1", GRAB_AT);
    if (claimed === undefined) {
      throw new Error("前置 claimJob 意外返回 undefined");
    }
    const advance = (n: number): Assignment => ({
      ...claimed,
      status: "checkedIn",
      checkedInAt: new Date(GRAB_AT.getTime() + n * 60_000),
      beforePhotoRef: `photo-${n}`,
    });
    const results = await Promise.all([
      repo.transitionAssignment(advance(1), {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      }),
      repo.transitionAssignment(advance(2), {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      }),
    ]);
    const winner = results.find((r) => r !== undefined);
    expect(winner).toBeDefined();
    expect(results.filter((r) => r === undefined)).toHaveLength(1);
    expect(results.filter((r) => r !== undefined)).toHaveLength(1);

    // 存储里正是成功那一次写入的值，失败的一次没有覆盖它。
    const stored = await repo.getAssignment(claimed.id);
    expect(stored).toEqual(winner);
    expect(stored?.status).toBe("checkedIn");
  });

  it("createOrganizationWithAdmin 原子性：成员插入被 PG 拒绝时组织行一起回滚（#247）", async () => {
    // PG 的 text 拒绝 \0：让第二步（成员插入）失败，第一步（组织行）
    // 必须随事务一起回滚，不能留下没有管理员的孤儿组织。
    await expect(
      repo.createOrganizationWithAdmin(
        { name: "孤儿组织", nzbn: "9429035681278", createdAt: OTP_NOW },
        "a\0b",
      ),
    ).rejects.toThrow();
    const { rows } = await pool.query<{ n: number }>(
      "select count(*)::int as n from organizations",
    );
    expect(rows[0].n).toBe(0);
  });

  it("同时替换付款方式（预热连接池，两边带同一个旧值作条件，#1318）：恰好一次 true、一次 false，库里是成功一方的值；解绑撞上替换同样只有一方成功", async () => {
    // 两个管理员都读到旧值 pm_old、再各写各的新付款方式：后到的 UPDATE
    // 在行锁上等待，拿到锁后重判「当前值 = pm_old」已不满足，盖不掉先
    // 到的一方（内存 fake 演不出行锁，只有 PG 能锁住）。
    await Promise.all([pool.query("select 1"), pool.query("select 1")]);
    const org = await repo.createOrganization({
      name: "并发替换付款方式",
      nzbn: "9429035681278",
      createdAt: OTP_NOW,
    });
    expect(await repo.setOrganizationStripeCustomer(org.id, "cus_1318")).toBe(
      true,
    );
    expect(
      await repo.setOrganizationPaymentMethod(org.id, "pm_old", null),
    ).toBe(true);
    const boundTo = async () =>
      (await repo.getOrganization(org.id))?.paymentMethod?.paymentMethodId;

    // ① 替换对替换。
    const replaced = await Promise.all([
      repo.setOrganizationPaymentMethod(org.id, "pm_a", "pm_old"),
      repo.setOrganizationPaymentMethod(org.id, "pm_b", "pm_old"),
    ]);
    expect(replaced.filter((written) => written)).toHaveLength(1);
    const winner = replaced[0] ? "pm_a" : "pm_b";
    expect(await boundTo()).toBe(winner);

    // ② 解绑对替换：双方都以为在用的是 winner，同样只有一方成功。
    const previous = winner;
    const mixed = await Promise.all([
      repo.setOrganizationPaymentMethod(org.id, null, previous),
      repo.setOrganizationPaymentMethod(org.id, "pm_c", previous),
    ]);
    expect(mixed.filter((written) => written)).toHaveLength(1);
    expect(await boundTo()).toBe(mixed[0] ? undefined : "pm_c");
    // Customer 两种结果下都原样保留。
    expect(await repo.getOrganizationStripeCustomerId(org.id)).toBe("cus_1318");
  });

  it("并发移除管理员（预热连接池，5 个 admin、10 轮 Promise.all）：每轮恰好 4 个 removed、1 个 lastAdmin，剩一个 admin（#184、#247）", async () => {
    // 预热连接池：5 个并发删除各占一条连接，冷启动时建连接的耗时会把
    // 并发错开成串行，测不出 organizations 行锁（#247 加固）。
    await Promise.all(
      Array.from({ length: 6 }, () => pool.query("select 1")),
    );

    for (let round = 0; round < 10; round++) {
      const org = await repo.createOrganization({
        name: `并发移除管理员 ${round}`,
        // 每轮一家：NZBN 唯一约束（#3300）下夹具不能复用同一 NZBN。
        nzbn: `9429035681${String(300 + round).padStart(3, "0")}`,
        createdAt: OTP_NOW,
      });
      // userId 先建好真实用户：#248 会给 organization_members 补外键。
      const admins: User[] = [];
      for (let i = 0; i < 5; i++) {
        admins.push(
          await repo.createUser({
            phone: `+6421${String(3000000 + round * 10 + i)}`,
            role: "requester",
          }),
        );
      }
      for (const admin of admins) {
        await repo.addOrganizationMember({
          orgId: org.id,
          userId: admin.id,
          role: "admin",
        });
      }

      const results = await Promise.all(
        admins.map((admin) =>
          repo.removeOrganizationMember(org.id, admin.id),
        ),
      );
      // 5 个事务被 organizations 行锁串行化：后到的重读看到前面的删除
      // 已提交，最后剩下的那个被拒成 lastAdmin，不会删成 0 个 admin。
      expect(results.filter((r) => r === "removed")).toHaveLength(4);
      expect(results.filter((r) => r === "lastAdmin")).toHaveLength(1);

      const members = await repo.listOrganizationMembers(org.id);
      expect(members).toHaveLength(1);
      expect(members[0].role).toBe("admin");
      expect(admins.some((a) => a.id === members[0].userId)).toBe(true);
    }
  });

  it("verifyCode 并发（新用户带角色）：同一个码恰好一次 ok、一次 no_challenge，只建一个用户（#115）", async () => {
    const sms = new FakeSmsSender();
    const otp = createOtpService({
      repo,
      clock: new FakeClock(OTP_NOW),
      sms,
    });
    await otp.requestCode("+64211234567");
    const code = lastCode(sms);

    const results = await Promise.all([
      otp.verifyCode("+64211234567", code, "worker"),
      otp.verifyCode("+64211234567", code, "worker"),
    ]);
    const okResults = results.filter((r) => r.ok);
    expect(okResults).toHaveLength(1);
    expect(
      results.filter((r) => !r.ok && r.reason === "no_challenge"),
    ).toHaveLength(1);
    if (!okResults[0]?.ok) {
      throw new Error("应当恰好有一个成功结果");
    }
    expect(await repo.getUserByPhone("+64211234567")).toEqual(
      okResults[0].user,
    );
    const { rows } = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM users WHERE phone = '+64211234567'",
    );
    expect(rows[0].count).toBe("1");
    const challenge = await pool.query(
      "SELECT count(*)::int AS count FROM otp_challenges WHERE phone = '+64211234567'",
    );
    expect(challenge.rows[0].count).toBe(0);
  });

  it("verifyCode 并发（已注册用户）：同一个码恰好一次 ok、一次 no_challenge（#115）", async () => {
    const existing = await repo.createUser({
      phone: "+64211234567",
      role: "requester",
    });
    const sms = new FakeSmsSender();
    const otp = createOtpService({
      repo,
      clock: new FakeClock(OTP_NOW),
      sms,
    });
    await otp.requestCode("+64211234567");
    const code = lastCode(sms);

    const results = await Promise.all([
      otp.verifyCode("+64211234567", code),
      otp.verifyCode("+64211234567", code),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(
      results.filter((r) => !r.ok && r.reason === "no_challenge"),
    ).toHaveLength(1);
    const okResults = results.filter((r) => r.ok);
    if (!okResults[0]?.ok) {
      throw new Error("应当恰好有一个成功结果");
    }
    expect(okResults[0].user).toEqual(existing);
    const { rows } = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM users WHERE phone = '+64211234567'",
    );
    expect(rows[0].count).toBe("1");
  });

  // #979：当天 09:00Z 起按小时取 Time Window（openJob 固定 [9,12)，
  // 下面两条并发用例要别的组合）。
  const windowFrom = (startHour: number, endHour: number) => {
    const at = (hour: number) =>
      new Date(
        new Date("2026-01-05T09:00:00.000Z").getTime() + (hour - 9) * 3_600_000,
      );
    return { start: at(startHour), end: at(endHour) };
  };

  type ClaimOutcome =
    | { ok: true; value: Assignment | undefined }
    | { ok: false; error: unknown };

  /**
   * 真正并发的两次 claimJob（#979）：Promise.all 的并发在 PG 上常常不
   * 交错（第二个事务新建连接时第一个已提交），这里用一条持 assignments
   * ACCESS EXCLUSIVE 表锁的连接当屏障。claimJob 的第一条语句是
   * advisory lock（不碰任何表，已核对），重叠查询才读 assignments：
   * 先到的同 Worker 事务（T1）卡在表锁上（wait_event = 'relation'），
   * 后到的（T2）卡在 T1 的 advisory lock 上（'advisory'）。轮询
   * pg_stat_activity 确认两个都卡住后再 ROLLBACK 同时放行：T1 提交后
   * T2 才拿得到锁、看得到 T1 刚提交的 Assignment，必然一成一败。
   * 去掉 claimJob 里的 pg_advisory_xact_lock 时两个事务都只被表锁
   * 挡住，放行后同时查到「无进行中 Assignment」，都成功，用例变红。
   */
  async function concurrentClaimsBehindBarrier(
    claimA: () => Promise<Assignment | undefined>,
    claimB: () => Promise<Assignment | undefined>,
  ): Promise<ClaimOutcome[]> {
    // 预热连接池（写法同 #247 的并发移除用例）：两个 claim、屏障连接
    // 和轮询查询都要连接，冷启动建连接的耗时会把并发错开成串行。
    await Promise.all(
      Array.from({ length: 6 }, () => pool.query("select 1")),
    );
    const settle = (claim: Promise<Assignment | undefined>) =>
      claim.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    const barrier = await pool.connect();
    let released = false;
    try {
      await barrier.query("BEGIN");
      await barrier.query("LOCK TABLE assignments IN ACCESS EXCLUSIVE MODE");
      // 屏障自己的 pid（pg_backend_pid 的既有写法）在轮询里排除掉。
      const barrierPid = (
        await barrier.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      ).rows[0].pid;
      const outcomes = [settle(claimA()), settle(claimB())];
      // 两个事务都卡在锁上才算「同时放行」：只数本库等锁的会话（排除
      // 屏障自己的 pid），不看 wait_event——有 advisory lock 时是一个
      // relation 加一个 advisory，去掉后是两个 relation，两种情况都要
      // 放行，让后面的「一成一败」断言自己去分对错（回归时红在业务
      // 断言上，不红在对实现细节的猜测上）。
      await vi.waitFor(async () => {
        const { rows } = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database()
             AND pid <> $1
             AND wait_event_type = 'Lock'`,
          [barrierPid],
        );
        expect(rows[0].n).toBe(2);
      }, { timeout: 5_000 });
      await barrier.query("ROLLBACK");
      released = true;
      return await Promise.all(outcomes);
    } finally {
      if (!released) {
        await barrier.query("ROLLBACK").catch(() => {});
      }
      barrier.release();
    }
  }

  it("同一 Worker 并发抢两张重叠单（屏障确认两个事务都卡住后同时放行，#479/#979）：恰好一成一败，被拒的是 timeWindowOverlap 且 Job 仍 open", async () => {
    const a = await repo.saveJob({
      ...openJob("并发重叠 A"),
      timeWindow: windowFrom(9, 12),
    });
    const b = await repo.saveJob({
      ...openJob("并发重叠 B"),
      timeWindow: windowFrom(10, 14),
    });

    const results = await concurrentClaimsBehindBarrier(
      () => repo.claimJob(a.id, "worker-1", GRAB_AT),
      () => repo.claimJob(b.id, "worker-1", GRAB_AT),
    );

    const succeeded = results.filter((r) => r.ok);
    const rejected = results.filter((r) => !r.ok);
    expect(succeeded).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(isGrabRejectedError(rejected[0].error)).toBe(true);
    if (isGrabRejectedError(rejected[0].error)) {
      expect(rejected[0].error.code).toBe("timeWindowOverlap");
    }
    // 哪张先落地不定，但成功的那张 grabbed、被拒的那张仍 open
    const after = await Promise.all([repo.getJob(a.id), repo.getJob(b.id)]);
    expect(after.filter((j) => j?.status === "grabbed")).toHaveLength(1);
    expect(after.filter((j) => j?.status === "open")).toHaveLength(1);
    expect(await repo.listAssignments()).toHaveLength(1);
  });

  it("只剩 1 个名额时同一 Worker 并发抢两张不重叠单（屏障确认两个事务都卡住后同时放行，#482/#979）：恰好一成一败，被拒的是 concurrencyLimit 且 Job 仍 open", async () => {
    const limits = { maxConcurrent: 2 };
    // 已有 1 张进行中（[9,10)），只剩 1 个名额；a、b（[10,11) 与
    // [11,12)）互不重叠、也不与已有的重叠。
    const held = await repo.saveJob({
      ...openJob("已持有的进行中单"),
      timeWindow: windowFrom(9, 10),
    });
    expect(
      await repo.claimJob(held.id, "worker-1", GRAB_AT, limits),
    ).toBeDefined();
    const a = await repo.saveJob({
      ...openJob("并发不重叠 A"),
      timeWindow: windowFrom(10, 11),
    });
    const b = await repo.saveJob({
      ...openJob("并发不重叠 B"),
      timeWindow: windowFrom(11, 12),
    });

    const results = await concurrentClaimsBehindBarrier(
      () => repo.claimJob(a.id, "worker-1", GRAB_AT, limits),
      () => repo.claimJob(b.id, "worker-1", GRAB_AT, limits),
    );

    const succeeded = results.filter((r) => r.ok);
    const rejected = results.filter((r) => !r.ok);
    expect(succeeded).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(isGrabRejectedError(rejected[0].error)).toBe(true);
    if (isGrabRejectedError(rejected[0].error)) {
      expect(rejected[0].error.code).toBe("concurrencyLimit");
    }
    const after = await Promise.all([repo.getJob(a.id), repo.getJob(b.id)]);
    expect(after.filter((j) => j?.status === "grabbed")).toHaveLength(1);
    expect(after.filter((j) => j?.status === "open")).toHaveLength(1);
    // 已持有的 1 张 + 成功的那张
    expect(await repo.listAssignments()).toHaveLength(2);
  });

  it("banWorker 先拿同一 Worker 的 advisory lock 再读最后一条事件（#1937）：锁被别的事务占着时阻塞、不同 Worker 不受影响，锁释放后照常完成", async () => {
    // 并发两次下 Ban 的「恰好一次成功」在契约用例里（PG 上常常不交错，
    // 去掉锁也可能过）；这里用另一条连接确定性地占住同一把锁，断言
    // banWorker 真的在等它——去掉 pg_advisory_xact_lock(BANW,
    // hashtext(workerId)) 这条就变红（写法照 claimJob 的 #479 用例）。
    const worker = await repo.createUser({
      phone: "+64219999902",
      role: "worker",
    });
    const other = await repo.createUser({
      phone: "+64219999903",
      role: "worker",
    });
    const holder = await pool.connect();
    let released = false;
    try {
      await holder.query("BEGIN");
      // 命名空间与实现的 WORKER_BAN_LOCK_NAMESPACE（"BANW"）一致
      await holder.query("SELECT pg_advisory_xact_lock($1::int, hashtext($2))", [
        0x4241_4e57,
        worker.id,
      ]);

      let settled = false;
      const pending = repo
        .banWorker({
          workerId: worker.id,
          operatorId: "operator-1",
          reason: "Repeated no-shows",
          expiresAt: null,
          at: GRAB_AT,
        })
        .finally(() => {
          settled = true;
        });
      // 不同 Worker 的锁键不同，不被这把锁挡住
      expect(
        await repo.banWorker({
          workerId: other.id,
          operatorId: "operator-1",
          reason: "Repeated no-shows",
          expiresAt: null,
          at: GRAB_AT,
        }),
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      expect(await repo.listWorkerBanEvents(worker.id)).toEqual([]);

      await holder.query("ROLLBACK");
      released = true;
      expect(await pending).toBe(true);
      expect(await repo.listWorkerBanEvents(worker.id)).toHaveLength(1);
    } finally {
      if (!released) {
        await holder.query("ROLLBACK");
      }
      holder.release();
    }
  });
});

// ChatStore 的 PostgreSQL 适配器：行为对齐 InMemoryChatStore
// （app/core/chat.test.ts 已按契约覆盖 core 层，这里验证真实库的
// 存取与 createChat 的端到端走通）。
describePg("PostgresChatStore", () => {
  const SENT_AT = new Date("2026-12-08T08:00:00.000Z");

  let pool: Pool;
  let store: PostgresChatStore;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    store = new PostgresChatStore(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("append 分配 id；listByAssignment 按插入顺序返回，且只含该 Assignment 的消息", async () => {
    const first = await store.append({
      assignmentId: "assignment-1",
      senderId: "requester-1",
      body: { text: "你好", lang: "zh-CN" },
      sentAt: SENT_AT,
    });
    await store.append({
      assignmentId: "assignment-2",
      senderId: "requester-1",
      body: { text: "另一个 Assignment 的消息", lang: "zh-CN" },
      sentAt: SENT_AT,
    });
    const second = await store.append({
      assignmentId: "assignment-1",
      senderId: "worker-1",
      body: { text: "多行\n正文", lang: "zh-CN" },
      sentAt: new Date(SENT_AT.getTime() + 1_000),
    });

    expect(typeof first.id).toBe("string");
    expect((await store.listByAssignment("assignment-1")).map((m) => m.id)).toEqual(
      [first.id, second.id],
    );
    expect(await store.listByAssignment("no-such-assignment")).toEqual([]);
  });

  it("中文、换行、反斜杠、全角字符按原样存取（NUL 之外的合法正文）", async () => {
    const text = "搬一台冰箱下楼\n地址在／奥克兰\\市中心\n// 备注";
    const saved = await store.append({
      assignmentId: "assignment-1",
      senderId: "worker-1",
      body: { text, lang: "zh-CN" },
      sentAt: SENT_AT,
    });

    expect(saved.body).toEqual({ text, lang: "zh-CN" });
    expect(await store.listByAssignment("assignment-1")).toEqual([saved]);
  });

  it("createChat 在 PostgreSQL 上端到端走通：发送、顺序、通知、NUL 在 core 挡掉", async () => {
    const repo = new PostgresRepository(pool);
    const job = await repo.saveJob(openJob("平台内聊天"));
    const claimed = await repo.claimJob(job.id, "worker-1", GRAB_AT);
    if (claimed === undefined) {
      throw new Error("前置 claimJob 意外返回 undefined");
    }

    const requester: User = {
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
      sessionVersion: 0,
      createdAt: SENT_AT,
    };
    const worker: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: SENT_AT,
    };
    const notifier = new FakeNotifier();
    const chat = createChat({
      clock: new FakeClock(SENT_AT),
      repo,
      store,
      notifier,
    });

    const first = await chat.send(worker, claimed.id, "你好\n冰箱已搬好");
    const second = await chat.send(requester, claimed.id, "收到，谢谢");

    expect(
      (await chat.list(requester, claimed.id)).map((m) => m.id),
    ).toEqual([first.id, second.id]);
    expect(notifier.items.map((n) => n.userId)).toEqual([
      "requester-1",
      "worker-1",
    ]);
    expect(notifier.items.map((n) => n.event)).toStrictEqual([
      { kind: "chatMessage", assignmentId: claimed.id, jobId: job.id },
      { kind: "chatMessage", assignmentId: claimed.id, jobId: job.id },
    ]);

    // NUL 在 core 层挡掉，不会以 500 的形式撞上 PostgreSQL
    await expect(chat.send(worker, claimed.id, "a\0b")).rejects.toThrow(
      /control/,
    );
  });
});

// 译文缓存的 PostgreSQL 适配器（#805；#2475 起只读写数据，不开事务、
// 不加锁）。core 层的 translateContent 契约在 app/core/translation.test.ts。
describePg("PostgresTranslationCache", () => {
  let pool: Pool;
  let cache: PostgresTranslationCache;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    cache = new PostgresTranslationCache(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  async function rowCount(): Promise<string> {
    const { rows } = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM content_translations",
    );
    return rows[0].count;
  }

  it("put 之后 getMany 读回译文，键是 cacheKeyOf(sourceHash, targetLang)；没写过的键不在结果里", async () => {
    await cache.put("hash-a", "zh-CN", "第一次的译文");

    const hits = await cache.getMany([
      { sourceHash: "hash-a", targetLang: "zh-CN" },
      { sourceHash: "hash-missing", targetLang: "zh-CN" },
    ]);

    expect([...hits.entries()]).toEqual([
      [cacheKeyOf("hash-a", "zh-CN"), "第一次的译文"],
    ]);
  });

  it("getMany 一次查出多条：sourceHash 或 targetLang 不同则互不命中", async () => {
    await cache.put("hash-c", "en", "c→en");
    await cache.put("hash-c", "zh-CN", "c→zh");
    await cache.put("hash-d", "en", "d→en");

    const hits = await cache.getMany([
      { sourceHash: "hash-c", targetLang: "en" },
      { sourceHash: "hash-c", targetLang: "zh-CN" },
      { sourceHash: "hash-d", targetLang: "en" },
      { sourceHash: "hash-d", targetLang: "zh-CN" },
    ]);

    expect(Object.fromEntries(hits)).toEqual({
      [cacheKeyOf("hash-c", "en")]: "c→en",
      [cacheKeyOf("hash-c", "zh-CN")]: "c→zh",
      [cacheKeyOf("hash-d", "en")]: "d→en",
    });
  });

  it("keys 为空时返回空 Map、不查库", async () => {
    const query = vi.spyOn(pool, "query");
    try {
      const hits = await cache.getMany([]);
      expect(hits.size).toBe(0);
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
  });

  it("并发两次 put 同一键不报错、只留一行（先写的为准）", async () => {
    await Promise.all([
      cache.put("hash-b", "en", "并发译文一"),
      cache.put("hash-b", "en", "并发译文二"),
    ]);

    expect(await rowCount()).toBe("1");
    const hits = await cache.getMany([{ sourceHash: "hash-b", targetLang: "en" }]);
    expect(["并发译文一", "并发译文二"]).toContain(
      hits.get(cacheKeyOf("hash-b", "en")),
    );
  });

  it("createContentTranslator + PostgresTranslationCache：Translator 被调用时连接池没有借出中的连接，成功后写入一行，第二次命中不再调", async () => {
    const seen: Array<{ total: number; idle: number }> = [];
    const translator: Translator = {
      translate: async (text, toLang) => {
        seen.push({ total: pool.totalCount, idle: pool.idleCount });
        return `[${toLang}] ${text}`;
      },
    };
    const translateContent = createContentTranslator(translator, cache);

    const first = await translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en");
    const second = await translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en");

    expect(first).toBe("[en] 修剪树篱");
    expect(second).toBe("[en] 修剪树篱");
    expect(seen).toHaveLength(1);
    // 查缓存已经借过连接（totalCount 至少 1），所以「total === idle」不会空过。
    expect(seen[0].total).toBeGreaterThan(0);
    expect(seen[0].total).toBe(seen[0].idle);
    expect(await rowCount()).toBe("1");
  });

  it("Translator 抛错时不写缓存：表里没有行，下次重试", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let calls = 0;
    const translateContent = createContentTranslator(
      {
        translate: async (text, toLang) => {
          calls += 1;
          if (calls === 1) {
            throw new Error("翻译服务失败");
          }
          return `[${toLang}] ${text}`;
        },
      },
      cache,
    );
    try {
      await expect(
        translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en"),
      ).resolves.toBeUndefined();
      expect(await rowCount()).toBe("0");

      await expect(
        translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en"),
      ).resolves.toBe("[en] 修剪树篱");
      expect(calls).toBe(2);
    } finally {
      error.mockRestore();
    }
  });

  // 列表一页批量取译文（#2476）：已有译文的行一次 SELECT 取出，查库
  // 次数固定为 1，不随行数增长；全部命中时不调 Translator。
  it("批量取 1 行已缓存标题：查库 1 次、不调 Translator、译文正确", async () => {
    await cache.put(
      sourceHashOf({ text: "Only title", lang: "en" }),
      "zh-CN",
      "[zh-CN] Only title",
    );
    let translatorCalls = 0;
    const translateMany = createBatchContentTranslator(
      {
        translate: async () => {
          translatorCalls += 1;
          return "不应翻";
        },
      },
      cache,
    );
    const query = vi.spyOn(pool, "query");
    try {
      const results = await translateMany(
        [{ text: "Only title", lang: "en" }],
        "zh-CN",
      );
      expect(results).toEqual(["[zh-CN] Only title"]);
      expect(query).toHaveBeenCalledTimes(1);
      expect(translatorCalls).toBe(0);
    } finally {
      query.mockRestore();
    }
  });

  it("批量取 5 行已缓存标题：查库仍是 1 次、不调 Translator、译文按输入顺序落位", async () => {
    const titles = ["Title one", "Title two", "Title three", "Title four", "Title five"];
    for (const title of titles) {
      await cache.put(
        sourceHashOf({ text: title, lang: "en" }),
        "zh-CN",
        `[zh-CN] ${title}`,
      );
    }
    let translatorCalls = 0;
    const translateMany = createBatchContentTranslator(
      {
        translate: async () => {
          translatorCalls += 1;
          return "不应翻";
        },
      },
      cache,
    );
    const query = vi.spyOn(pool, "query");
    try {
      const results = await translateMany(
        titles.map((title) => ({ text: title, lang: "en" })),
        "zh-CN",
      );
      expect(results).toEqual(titles.map((title) => `[zh-CN] ${title}`));
      expect(query).toHaveBeenCalledTimes(1);
      expect(translatorCalls).toBe(0);
    } finally {
      query.mockRestore();
    }
  });
});

// 约定测试（#2475）：Google 翻译不能在事务或锁里等——缓存适配器只读写
// 数据，不开事务、不用 advisory lock（上面的连接池断言管运行时，这条管源码）。
describe("PostgresTranslationCache 源码约定", () => {
  it("app/db/postgres-translation-cache.ts 不含 transaction( 和 advisory", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./postgres-translation-cache.ts", import.meta.url)),
      "utf8",
    );
    expect(source).not.toContain("transaction(");
    expect(source).not.toContain("advisory");
    // 确认读到的是适配器本身（文件挪走或读空时上面两条会空过）。
    expect(source).toContain("class PostgresTranslationCache");
  });
});

// #100 打回存储：迁移只新增列，迁移前的存量 Assignment 读回不受影响。
describePg("PostgresRepository 打回存储（迁移兼容）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("迁移前的存量 Assignment（不写新列）读回时 rejections 是空数组，无 disputedAt / reminderSentAt", async () => {
    // 模拟迁移前的存量行：INSERT 不带三个新列，rejections 靠列默认值回填
    // （ADD COLUMN ... NOT NULL DEFAULT '[]' 对存量行就是这个效果）。
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at, variations)
       VALUES ('legacy-1', 'job-legacy', 'worker-1', 'requester-1', 'grabbed', $1, '[]'::jsonb)`,
      [GRAB_AT],
    );
    const assignment = await repo.getAssignment("legacy-1");
    expect(assignment).toEqual({
      id: "legacy-1",
      jobId: "job-legacy",
      workerId: "worker-1",
      requesterId: "requester-1",
      status: "grabbed",
      grabbedAt: GRAB_AT,
      variations: [],
      rejections: [],
    });
  });

  it("新列形状：rejections 为 jsonb、非空、默认 []；disputed_at / reminder_sent_at 可空", async () => {
    const result = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_name = 'assignments'
         AND column_name IN ('rejections', 'disputed_at', 'reminder_sent_at')`,
    );
    const byName = new Map(result.rows.map((row) => [row.column_name, row]));
    expect(result.rows).toHaveLength(3);
    expect(byName.get("rejections")).toMatchObject({
      data_type: "jsonb",
      is_nullable: "NO",
    });
    expect(byName.get("rejections")?.column_default).toContain("[]");
    expect(byName.get("disputed_at")).toMatchObject({
      data_type: "timestamp with time zone",
      is_nullable: "YES",
    });
    expect(byName.get("reminder_sent_at")).toMatchObject({
      data_type: "timestamp with time zone",
      is_nullable: "YES",
    });
  });
});

// #241 定位列：迁移只新增 8 个可空列，迁移前的存量 Assignment 读回不受影响。
describePg("PostgresRepository 定位列存储（迁移兼容）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("迁移前的存量 Assignment（不写定位列，evidence jsonb 里也没有定位）读回没有 checkInLocation，evidence 上没有 location", async () => {
    // 模拟迁移前的存量行：INSERT 不带 8 个新列（全 NULL），evidence 是
    // 经 evidenceToJson 写出的形状（location 已剥掉）。
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at, checked_in_at, before_photo_ref, evidence, variations, rejections)
       VALUES ('legacy-geo', 'job-legacy', 'worker-1', 'requester-1', 'evidenceSubmitted', $1, $1, 'photo-before-1',
               $2::jsonb, '[]'::jsonb, '[]'::jsonb)`,
      [
        GRAB_AT,
        JSON.stringify({
          photoRefs: ["photo-1"],
          note: { text: "all done", lang: "en" },
          submittedAt: GRAB_AT.toISOString(),
        }),
      ],
    );
    const assignment = await repo.getAssignment("legacy-geo");
    expect(assignment).toEqual({
      id: "legacy-geo",
      jobId: "job-legacy",
      workerId: "worker-1",
      requesterId: "requester-1",
      status: "evidenceSubmitted",
      grabbedAt: GRAB_AT,
      checkedInAt: GRAB_AT,
      beforePhotoRef: "photo-before-1",
      evidence: {
        photoRefs: ["photo-1"],
        note: { text: "all done", lang: "en" },
        submittedAt: GRAB_AT,
      },
      variations: [],
      rejections: [],
    });
    // 「未提供定位」就是没有键：不是值为 undefined 的键
    expect(assignment).not.toHaveProperty("checkInLocation");
    expect(assignment?.evidence).not.toHaveProperty("location");
  });

  it("新列形状：8 个定位列都可空，经纬度 double precision、精度 integer、采集时间 timestamptz", async () => {
    const result = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
    }>(
      `SELECT column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_name = 'assignments'
         AND column_name IN ('check_in_lat', 'check_in_lng', 'check_in_accuracy_m', 'check_in_located_at',
                             'evidence_lat', 'evidence_lng', 'evidence_accuracy_m', 'evidence_located_at')`,
    );
    const byName = new Map(result.rows.map((row) => [row.column_name, row]));
    expect(result.rows).toHaveLength(8);
    for (const column of [
      "check_in_lat",
      "check_in_lng",
      "evidence_lat",
      "evidence_lng",
    ]) {
      expect(byName.get(column)).toMatchObject({
        data_type: "double precision",
        is_nullable: "YES",
      });
    }
    for (const column of ["check_in_accuracy_m", "evidence_accuracy_m"]) {
      expect(byName.get(column)).toMatchObject({
        data_type: "integer",
        is_nullable: "YES",
      });
    }
    for (const column of ["check_in_located_at", "evidence_located_at"]) {
      expect(byName.get(column)).toMatchObject({
        data_type: "timestamp with time zone",
        is_nullable: "YES",
      });
    }
  });
});

// seed 的 PostgreSQL 契约（#91 建，#129 从 seed.test.ts 挪进来）。
// afterEach 解掉 NODE_ENV stub，否则后面的块会在 production 下跑。
describePg("seed（PostgreSQL）", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await pool.end();
  });

  /** 断言全部种子账号都在，角色与手机号正确。 */
  async function expectAccountsSeeded(repo: PostgresRepository) {
    for (const account of ACCOUNTS) {
      const user = await repo.getUser(account.id);
      expect(user, account.id).toBeDefined();
      expect(user?.phone).toBe(account.phone);
      expect(user?.role).toBe(account.role);
    }
  }

  it("生产模式下抛错，users 表没有任何写入", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const repo = new PostgresRepository(pool);

    await expect(seed(repo)).rejects.toThrow(/生产环境禁止运行 seed/);

    const result = await pool.query<{ count: string }>(
      "SELECT count(*) FROM users",
    );
    expect(result.rows[0].count).toBe("0");
  });

  it("开发 / 测试环境下建出 5 个账号，重复执行幂等", async () => {
    const repo = new PostgresRepository(pool);

    await seed(repo);
    await seed(repo);

    await expectAccountsSeeded(repo);
    const result = await pool.query<{ count: string }>(
      "SELECT count(*) FROM users",
    );
    expect(result.rows[0].count).toBe(String(ACCOUNTS.length));
  });
});

// 两个独立连接池模拟两个进程：marketplace 各自的互斥（进程内
// promise 链）帮不上对方，只能靠数据库层的 advisory lock 串行。
describePg("两个进程（独立连接池）的 runPayout / advanceToNow 互斥", () => {
  const NOW = new Date("2026-12-08T08:00:00.000Z");

  let poolA: Pool;
  let poolB: Pool;
  let clock: FakeClock;
  let payments: FakePaymentGateway;

  beforeAll(async () => {
    poolA = new Pool({ connectionString: pgTestUrl() });
    poolB = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(poolA);
  });

  beforeEach(async () => {
    await truncateAll(poolA);
    // 预热两个池的连接：不预热的话 poolB 的第一条查询要先建连接，
    // 落在另一方的写入之后，竞态会被连接延迟掩盖而不是被互斥挡住。
    await Promise.all([poolA.query("SELECT 1"), poolB.query("SELECT 1")]);
    clock = new FakeClock(NOW);
    payments = new FakePaymentGateway();
  });

  afterAll(async () => {
    await Promise.all([poolA.end(), poolB.end()]);
  });

  /**
   * 用指定 Repository 建 Marketplace；支付网关两个进程共用，时钟默认
   * 共用、两池时钟不同时用 clockOverride 各传各的（#562）。
   */
  function marketplace(
    repo: Repository,
    dueRules?: Array<(now: Date) => Promise<void>>,
    clockOverride?: Clock,
  ): Marketplace {
    return withInstantPayment(createMarketplace({
      clock: clockOverride ?? clock,
      repo,
      payments,
      notifier: new FakeNotifier(),
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
      dueRules,
    }));
  }

  function publishInput(requesterId: string) {
    return {
      requesterId,
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      // 预置 id：PG 夹具不清空 categories（迁移 0007 写入预置）。
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2026-12-09T08:00:00.000Z"),
        end: new Date("2026-12-09T12:00:00.000Z"),
      },
    };
  }

  /** 在传入的 marketplace 上把一个 Job 从发布推进到 Acceptance。 */
  async function acceptedJob(
    market: Marketplace,
    requesterId: string,
    workerId: string,
  ) {
    const job = await market.publishJob(publishInput(requesterId));
    const assignment = await market.grab(workerId, job.id);
    // #1615：签到最早在 Time Window 开始前 1 小时，签到前拨到开放时刻
    //（时钟已在开放时刻之后则不动），签完恢复进 helper 时的时刻——
    // 后续流程与断言都锚定原来的时钟。
    const opensAt = checkInOpensAt(job.timeWindow);
    const clockBefore = clock.now();
    if (clockBefore.getTime() < opensAt.getTime()) {
      clock.set(opensAt);
    }
    await market.checkIn(workerId, assignment.id, {
      beforePhotos: [{
        data: new TextEncoder().encode("before-photo-bytes"),
        capturedAt: clock.now(),
      }],
    });
    clock.set(clockBefore);
    await market.submitCompletionEvidence(workerId, assignment.id, {
      photos: [
        {
          data: new TextEncoder().encode("after-photo-bytes-1"),
          capturedAt: clock.now(),
        },
        {
          data: new TextEncoder().encode("after-photo-bytes-2"),
          capturedAt: clock.now(),
        },
      ],
      note: { text: "Fridge moved.", lang: "en" },
    });
    await market.accept(requesterId, assignment.id);
    return job;
  }

  it("两池并发 runPayout（Promise.allSettled）只记一次账、只多 1 条批次，另一次抛 NothingToPayError 不写批次（#375）", async () => {
    const repoA = new PostgresRepository(poolA);
    const marketA = marketplace(repoA);
    const marketB = marketplace(new PostgresRepository(poolB));
    // runPayout 只给有银行账户的 Worker 建批（#1308）：payout_lines.worker_id
    // 外键到 users，先建用户再存账户。
    await repoA.createUser({ id: "w1", phone: "+64219993015", role: "worker" });
    await saveWorkerBankAccountFixture(repoA, "w1");
    await acceptedJob(marketA, "r1", "w1");
    const ledgerBefore = (await repoA.listLedgerEntries()).length;

    const results = await Promise.allSettled([
      marketA.runPayout("op-1"),
      marketB.runPayout("op-2"),
    ]);

    // 建批不调支付网关（#24、ADR 0015）
    expect(payments.payouts).toEqual([]);
    // 一次拿到全部应付，另一次没有应付；不依赖哪次先拿到锁
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      NothingToPayError,
    );
    const payouts = await repoA.listPayouts();
    expect(payouts).toHaveLength(1);
    // 新批次的 jsonb lines 为空，明细在批次行（待转账）。
    expect(payouts[0]!.lines).toEqual([]);
    expect(
      (await repoA.listPayoutLines()).map((line) => [
        line.workerId,
        line.amount,
        line.recovered,
        line.status,
      ]),
    ).toEqual([["w1", 10_000, 0, "pending"]]);
    const entriesAfter = await repoA.listLedgerEntries();
    expect(entriesAfter).toHaveLength(ledgerBefore + 1);
    // #1386：记到 PAYOUT_PENDING:w1 的只有一笔，金额就是 w1 的应付
    // 10_000——后到的那一次没有再记一笔，也没有记错金额。
    const pendingForW1 = entriesAfter.filter(
      (entry) => entry.to === "PAYOUT_PENDING:w1",
    );
    expect(pendingForW1).toHaveLength(1);
    expect(pendingForW1[0]!.amount).toBe(10_000);
    expect(balances(entriesAfter).get("PAYOUT_PENDING:w1")).toBe(10_000);
  });

  it("A 池预览后 B 池另入账一条应付：A 池带旧指纹的 runPayout 被拒，批次与账本分录条数都不变（#3531）", async () => {
    const repoA = new PostgresRepository(poolA);
    const marketA = marketplace(repoA);
    // B 池是另一个进程（独立连接池）：它看到的账本要等 A 池写入提交后。
    const marketB = marketplace(new PostgresRepository(poolB));
    await repoA.createUser({ id: "w1", phone: "+64219993018", role: "worker" });
    await saveWorkerBankAccountFixture(repoA, "w1");
    await acceptedJob(marketA, "r1", "w1");
    const preview = await marketA.previewPayout();
    // 前提防空过：预览确实有可入批的行，且带指纹
    expect(preview.lines).toHaveLength(1);
    expect(preview.fingerprint).toMatch(/^[0-9a-f]{64}$/);

    // B 池另入账一条应付分录（Additional Bonus 记 BONUS → PAYABLE:w1）；
    // additional_bonuses.operator_id 外键到 users，先建发放人。
    await repoA.createUser({
      id: "op-b",
      phone: "+64219993019",
      role: "operator",
    });
    await marketB.grantAdditionalBonus(
      "op-b",
      "w1",
      "1.00",
      "Thanks for the extra mile",
      "pg-3531-bonus",
    );
    const payoutsBefore = await repoA.listPayouts();
    const ledgerBefore = await repoA.listLedgerEntries();

    await expect(
      marketA.runPayout("op-1", { fingerprint: preview.fingerprint }),
    ).rejects.toBeInstanceOf(PayoutPreviewChangedError);

    // 被拒：库内批次、批次行、账本分录条数都不变
    expect(await repoA.listPayouts()).toHaveLength(payoutsBefore.length);
    expect(await repoA.listPayoutLines()).toHaveLength(0);
    expect(await repoA.listLedgerEntries()).toHaveLength(ledgerBefore.length);
    // 指纹一致后可照常建批：证明被拒的是指纹、不是别的原因
    const fresh = await marketA.previewPayout();
    const payout = await marketA.runPayout("op-1", {
      fingerprint: fresh.fingerprint,
    });
    expect((await repoA.getPayoutBatch(payout.id))!.lines).toHaveLength(1);
  });

  it("runPayout 建批写到第二行才失败：批次、批次行、账本条目整批回滚，条数和调用前一样（#1386）", async () => {
    const repoA = new PostgresRepository(poolA);
    const marketA = marketplace(repoA);
    await repoA.createUser({ id: "w1", phone: "+64219993016", role: "worker" });
    await repoA.createUser({ id: "w2", phone: "+64219993017", role: "worker" });
    await saveWorkerBankAccountFixture(repoA, "w1");
    await saveWorkerBankAccountFixture(repoA, "w2");
    await acceptedJob(marketA, "r1", "w1");
    await acceptedJob(marketA, "r1", "w2");

    /** 三张表按原生 SQL 数行数：listPayoutLines 内连接 payouts，读回方法
     *  漏掉的行（如没有批次的批次行）也藏不住。 */
    const countRows = async () =>
      (
        await poolA.query(
          `SELECT (SELECT count(*)::int FROM payouts) AS payouts,
                  (SELECT count(*)::int FROM payout_lines) AS payout_lines,
                  (SELECT count(*)::int FROM ledger_entries) AS ledger_entries`,
        )
      ).rows[0];

    const payoutsBefore = await repoA.listPayouts();
    const linesBefore = await repoA.listPayoutLines();
    const ledgerBefore = await repoA.listLedgerEntries();
    const countsBefore = await countRows();
    // 前提：还没有批次；两位 Worker 各有一笔 10_000 的应付，都进了计划
    //（计划行按 workerId 排序，w1 在 w2 前面）。
    expect(payoutsBefore).toHaveLength(0);
    expect(linesBefore).toHaveLength(0);
    expect(ledgerBefore.length).toBeGreaterThan(0);
    expect(countsBefore).toEqual({
      payouts: 0,
      payout_lines: 0,
      ledger_entries: ledgerBefore.length,
    });
    expect(
      planPayout(ledgerBefore).lines.map((line) => [line.workerId, line.amount]),
    ).toEqual([
      ["w1", 10_000],
      ["w2", 10_000],
    ]);

    // 触发器只挡 w2 的批次行：w1 那一行（连同批次、账本条目）已经写进
    // 事务才失败，断言三张表都没留，才能证明整批是一个事务。
    // truncateAll 不删触发器：建之前先清掉上次中途被杀可能留下的，建了
    // 之后在 finally 里删，测试库不能一直带着它。名字带 test_ 前缀，不跟
    // 迁移里的 *_append_only_trigger 重名。
    const dropFailW2Line = `
      DROP TRIGGER IF EXISTS test_1386_fail_w2_line ON payout_lines;
      DROP FUNCTION IF EXISTS test_1386_fail_w2_line();
    `;
    // savePayoutWithLines 把写库错误换成只带 SQLSTATE 与约束名的
    // RedactedDbError（#1307 隐私红线），触发器的文案到不了调用方：
    // 按触发器专用的 SQLSTATE 认这一次失败。
    const failW2LineSqlState = "P1386";
    await poolA.query(dropFailW2Line);
    try {
      await poolA.query(`
        CREATE FUNCTION test_1386_fail_w2_line() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.worker_id = 'w2' THEN
            RAISE EXCEPTION 'test_1386: w2 payout line must fail'
              USING ERRCODE = '${failW2LineSqlState}';
          END IF;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER test_1386_fail_w2_line
          BEFORE INSERT ON payout_lines
          FOR EACH ROW EXECUTE FUNCTION test_1386_fail_w2_line();
      `);
      await expect(marketA.runPayout("op-1")).rejects.toMatchObject({
        name: "RedactedDbError",
        code: failW2LineSqlState,
      });
      expect(await repoA.listPayouts()).toHaveLength(payoutsBefore.length);
      expect(await repoA.listPayoutLines()).toHaveLength(linesBefore.length);
      expect(await repoA.listLedgerEntries()).toHaveLength(ledgerBefore.length);
      expect(await countRows()).toEqual(countsBefore);
    } finally {
      await poolA.query(dropFailW2Line);
    }
  });

  // #1024：处理与扣回拿同一把 advisory lock（exclusive("payout")），锁内
  // 重读余额再判断——并发下不会多处理，Payout 扣回和核销加起来不超过欠款。
  function recoveryCommands(repo: Repository) {
    return createRecoveryActionCommands(
      createMarketplaceContext({
        clock,
        repo,
        payments,
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      }),
    );
  }

  /** 直接种一笔 Guarantee 赔付的欠款（RECOVERY:<w> → GUARANTEE，负余额）。 */
  async function seedRecoveryDebt(repo: Repository, workerId: string, amount: number) {
    await repo.appendLedgerEntry({
      at: new Date(NOW.getTime() - 24 * 60 * 60_000),
      from: `RECOVERY:${workerId}`,
      to: "GUARANTEE",
      amount,
      memo: "Guarantee refund recovery",
    });
  }

  it("两池并发各核销 100 元欠款（Promise.allSettled）：只有一路成功，账本只多一条、记录只有一条", async () => {
    const repoA = new PostgresRepository(poolA);
    const worker = await repoA.createUser({
      phone: "+64219993011",
      role: "worker",
    });
    const operator = await repoA.createUser({
      phone: "+64219993012",
      role: "operator",
      operatorPermission: "finance",
    });
    await seedRecoveryDebt(repoA, worker.id, 10_000);
    const ledgerBefore = (await repoA.listLedgerEntries()).length;

    const recA = recoveryCommands(repoA);
    const recB = recoveryCommands(new PostgresRepository(poolB));
    const results = await Promise.allSettled([
      recA.processRecovery({
        workerId: worker.id,
        kind: "write_off",
        amount: "100",
        reason: "Worker left NZ; debt uncollectable",
        operatorId: operator.id,
      }),
      recB.processRecovery({
        workerId: worker.id,
        kind: "collection",
        amount: "100",
        reason: "Bank transfer received outside the platform",
        operatorId: operator.id,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    // 后到者在锁内重读余额为 0 → no_outstanding
    expect(rejected[0].reason).toBeInstanceOf(RecoveryActionError);
    expect((rejected[0].reason as RecoveryActionError).code).toBe(
      "no_outstanding",
    );
    // 账本只多一条（先到者的核销 / 收回），处理记录只有一条
    expect(await repoA.listLedgerEntries()).toHaveLength(ledgerBefore + 1);
    expect(await repoA.listRecoveryActions()).toHaveLength(1);
    expect(outstandingRecovery(await repoA.listLedgerEntries(), worker.id)).toBe(
      0,
    );
  });

  it("一池 processRecovery、一池 runPayout 并发：Payout 扣回 + 核销/收回合计不超过欠款", async () => {
    const repoA = new PostgresRepository(poolA);
    const worker = await repoA.createUser({
      phone: "+64219993013",
      role: "worker",
    });
    // 没有银行账户的 Worker 不进批次，runPayout 会抛 NothingToPayError（#1308）
    await repoA.saveWorkerBankAccount(
      {
        userId: worker.id,
        accountName: "Worker",
        accountNumber: "12-3456-0000123-000",
      },
      NOW,
    );
    const operator = await repoA.createUser({
      phone: "+64219993014",
      role: "operator",
      operatorPermission: "finance",
    });
    // 欠款 100 元；PAYABLE 余额 100 元（应付），两种先后顺序都合法
    await seedRecoveryDebt(repoA, worker.id, 10_000);
    await repoA.appendLedgerEntry({
      at: NOW,
      from: "REQUESTER:requester-src",
      to: `PAYABLE:${worker.id}`,
      amount: 10_000,
      memo: "Acceptance",
    });
    const ledgerBefore = (await repoA.listLedgerEntries()).length;

    const recA = recoveryCommands(repoA);
    const marketB = marketplace(new PostgresRepository(poolB));
    const [, payoutResult] = await Promise.allSettled([
      recA.processRecovery({
        workerId: worker.id,
        kind: "write_off",
        amount: "100",
        reason: "Worker left NZ; debt uncollectable",
        operatorId: operator.id,
      }),
      marketB.runPayout("op-2"),
    ]);

    // Payout 必成功（应付始终 ≥ 0）；核销可能因后到余额 0 被拒
    expect(payoutResult.status).toBe("fulfilled");

    const entries = await repoA.listLedgerEntries();
    const sumInto = (from: string) =>
      entries
        .filter(
          (entry) =>
            entry.from === from && entry.to === `RECOVERY:${worker.id}`,
        )
        .reduce((total, entry) => total + entry.amount, 0);
    // 扣回：PAYABLE:<w> → RECOVERY:<w>；核销：WRITEOFF → RECOVERY:<w>
    const payoutDeducted = sumInto(`PAYABLE:${worker.id}`);
    const writtenOff = sumInto("WRITEOFF");
    const actions = await repoA.listRecoveryActions();
    // 两种顺序都合法，各自精确断言（谁先拿到锁取决于调度）：
    // - 先核销后 Payout：核销 10_000、扣回 0；账本 +2（核销 + 实付）。
    // - 先 Payout 后核销：扣回 floor(10_000 × 50%) = 5_000，核销 10_000 >
    //   剩余 5_000 被拒；账本 +2（扣回 + 实付）。
    // 两者之和都不超过欠款。
    if (actions.length === 1) {
      expect(writtenOff).toBe(10_000);
      expect(payoutDeducted).toBe(0);
    } else {
      expect(actions).toHaveLength(0);
      expect(writtenOff).toBe(0);
      expect(payoutDeducted).toBe(5_000);
    }
    expect(writtenOff + payoutDeducted).toBeLessThanOrEqual(10_000);
    expect(entries.length).toBe(ledgerBefore + 2);
  });

  it("两池并发 advanceToNow（Promise.all）：到期规则对同一时间点只执行一次", async () => {
    let calls = 0;
    const rule = async (_now: Date) => {
      calls += 1;
      // 短暂等待放大竞争窗口：后到者必须等规则跑完、拿到锁之后
      // 才能读 SystemState，从而走「时钟不动」分支不重复执行。
      await new Promise((resolve) => setTimeout(resolve, 25));
    };
    const marketA = marketplace(new PostgresRepository(poolA), [rule]);
    const marketB = marketplace(new PostgresRepository(poolB), [rule]);
    clock.advance(60_000);

    // Promise.all 会在任一次抛错时整体 reject：两次都不抛错是前提。
    await Promise.all([marketA.advanceToNow(), marketB.advanceToNow()]);

    expect(calls).toBe(1);
  });

  it("两池时钟不同（B 比 A 晚 1 秒）并发 advanceToNow：规则串行执行、从不重叠", async () => {
    clock.advance(60_000);
    // 两个进程各自用自己的时钟（生产里两台机器时钟本来就不一致），
    // B 比 A 快 1 秒。谁先拿到锁取决于调度，两个分支都要断言到。
    const clockA = new FakeClock(clock.now());
    const clockB = new FakeClock(new Date(clock.now().getTime() + 1_000));
    const T = clockA.now().getTime();

    let active = 0;
    let maxActive = 0;
    const nows: number[] = [];
    const rule = async (now: Date) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      nows.push(now.getTime());
      // 短暂等待放大竞争窗口：没有数据库锁的两边会在这里重叠执行
      await new Promise((resolve) => setTimeout(resolve, 25));
      active -= 1;
    };
    const marketA = marketplace(new PostgresRepository(poolA), [rule], clockA);
    const marketB = marketplace(new PostgresRepository(poolB), [rule], clockB);

    // 不能用 Promise.all：B 先拿锁时 A 会抛 clock moved backwards，
    // Promise.all 会把还没结束的另一次丢在半路
    const results = await Promise.allSettled([
      marketA.advanceToNow(),
      marketB.advanceToNow(),
    ]);
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );

    // 锁让两边串行：规则从不并发执行（去掉锁 maxActive 会是 2）
    expect(maxActive).toBe(1);
    // 同一时间点不重复执行：两边收到的 now 本来就不同，不应再有重复
    expect(new Set(nows).size).toBe(nows.length);
    // 先拿锁的一方必定成功（库是空的），至多一个 rejected，
    // 且只可能是时钟慢的 A 在 B 之后拿锁而抛的 clock moved backwards
    expect(rejected.length).toBeLessThanOrEqual(1);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(Error);
      expect((r.reason as Error).message).toMatch(/clock moved backwards/);
    }
    // A 先拿锁：A 按 T 跑一遍，B 拿锁后以自己的 T+1s 再跑一遍（按
    // now 幂等处理到期项，两边都不抛错）；
    // B 先拿锁：B 按 T+1s 跑一遍，A 拿锁后发现自己时钟早于已记录的
    // 推进时间，按回拨处理抛错、规则不再执行
    if (rejected.length === 0) {
      expect(nows).toEqual([T, T + 1_000]);
    } else {
      expect(nows).toEqual([T + 1_000]);
    }
    // 两种分支下最终记录的都是更晚的 T+1s
    const state = await new PostgresRepository(poolA).getSystemState();
    expect(state?.lastAdvancedAt.getTime()).toBe(T + 1_000);
  });

  it("时钟慢的实例在快的实例推进之后调用：抛 clock moved backwards、规则不再执行", async () => {
    clock.advance(60_000);
    const clockA = new FakeClock(clock.now());
    const clockB = new FakeClock(new Date(clock.now().getTime() + 1_000));
    const T = clockA.now().getTime();

    const nows: number[] = [];
    const rule = async (now: Date) => {
      nows.push(now.getTime());
    };
    const marketA = marketplace(new PostgresRepository(poolA), [rule], clockA);
    const marketB = marketplace(new PostgresRepository(poolB), [rule], clockB);

    // 已知缺口（时钟偏差的容忍处理见 #511 后续票）：这条把现状钉住，
    // 后续改行为时它会变红提醒更新。
    // 快的实例（B）先推进成功；慢的实例（A）随后调用，发现自己的
    // now 早于 B 已记录的推进时间，按回拨处理抛错，规则不再执行。
    await marketB.advanceToNow();
    await expect(marketA.advanceToNow()).rejects.toThrow(
      /clock moved backwards/,
    );

    expect(nows).toEqual([T + 1_000]);
  });

  // #1311：两池各自拿 exclusive("payout") 登记同一行（一路已转账、一路
  // 失败）：只成功一次，后到者在锁里读到已登记状态抛冲突；账本只多先到
  // 者的条目，登记表只有一条，行状态与先到者的 outcome 一致。
  it("两池并发登记同一批次行（Promise.allSettled）：只成功一次，账本与登记表只记先到者（#1311）", async () => {
    const repoA = new PostgresRepository(poolA);
    const repoB = new PostgresRepository(poolB);
    const worker = await repoA.createUser({
      phone: "+64219993021",
      role: "worker",
    });
    const operator = await repoA.createUser({
      phone: "+64219993022",
      role: "operator",
      operatorPermission: "finance",
    });
    const { lines } = await repoA.savePayoutWithLines(
      { at: NOW, operatorId: operator.id },
      [
        {
          workerId: worker.id,
          amount: 9_000,
          recovered: 1_000,
          accountName: "A Ngata",
          accountNumber: "01-0123-4567890-012",
          payableEntryIds: ["entry-1"],
        },
      ],
      [],
    );
    const lineId = lines[0]!.id;
    const deps = (repo: Repository) => ({ repo, now: () => NOW });

    const results = await Promise.allSettled([
      recordPayoutResult(deps(repoA), {
        lineId,
        outcome: "paid",
        bankReference: "TRF-1",
        operatorId: operator.id,
      }),
      recordPayoutResult(deps(repoB), {
        lineId,
        outcome: "failed",
        reason: "Account closed",
        operatorId: operator.id,
      }),
    ]);

    const fulfilled = results.filter(
      (
        r,
      ): r is PromiseFulfilledResult<
        Awaited<ReturnType<typeof recordPayoutResult>>
      > => r.status === "fulfilled",
    );
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(PayoutLineAlreadySettledError);
    const winner = fulfilled[0].value.outcome;
    expect(await repoA.listPayoutLineResults()).toHaveLength(1);
    expect((await repoA.listPayoutLines())[0]!.status).toBe(winner);
    // 已转账 1 条账目；失败 2 条（退回应付 + 扣回反记）
    expect(await repoA.listLedgerEntries()).toHaveLength(
      winner === "paid" ? 1 : 2,
    );
  });

  // #3267：两个 runAudited 环境事务并发对同一 Payout 行登记（独立连接池
  // + 各自的 PostgresAuditLog，进程内 exclusiveTurns 排队帮不上对方，
  // 串行只能靠 advisory lock）：仍只成功一条，后到者在锁里读到已登记
  // 状态抛「已登记」；审计只有先到者一条随事务提交，后到者连业务写
  // 一起回滚、不留行。
  it("两个 runAudited 并发登记同一批次行（Promise.allSettled）：只成功一条且审计只有一条（#3267）", async () => {
    const repoA = new PostgresRepository(poolA);
    const repoB = new PostgresRepository(poolB);
    const logA = new PostgresAuditLog(poolA);
    const logB = new PostgresAuditLog(poolB);
    const worker = await repoA.createUser({
      phone: "+64219993061",
      role: "worker",
    });
    const operator = await repoA.createUser({
      phone: "+64219993062",
      role: "operator",
      operatorPermission: "finance",
    });
    const { lines } = await repoA.savePayoutWithLines(
      { at: NOW, operatorId: operator.id },
      [
        {
          workerId: worker.id,
          amount: 9_000,
          recovered: 1_000,
          accountName: "A Ngata",
          accountNumber: "01-0123-4567890-012",
          payableEntryIds: ["entry-1"],
        },
      ],
      [],
    );
    const lineId = lines[0]!.id;
    const deps = (repo: Repository) => ({ repo, now: () => NOW });
    const auditedEntries = (): AuditEntry[] => [
      {
        actor: { kind: "user", userId: operator.id },
        action: "payoutLine.recordResult",
        subject: { type: "user", id: worker.id },
        object: null,
        scopeOrganizationId: null,
        reason: null,
      },
    ];

    const results = await Promise.allSettled([
      logA.runAudited(auditedEntries, () =>
        recordPayoutResult(deps(repoA), {
          lineId,
          outcome: "paid",
          bankReference: "TRF-3267-A",
          operatorId: operator.id,
        }),
      ),
      logB.runAudited(auditedEntries, () =>
        recordPayoutResult(deps(repoB), {
          lineId,
          outcome: "failed",
          reason: "Account closed",
          operatorId: operator.id,
        }),
      ),
    ]);

    const fulfilled = results.filter(
      (
        r,
      ): r is PromiseFulfilledResult<
        Awaited<ReturnType<typeof recordPayoutResult>>
      > => r.status === "fulfilled",
    );
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(PayoutLineAlreadySettledError);
    const winner = fulfilled[0].value.outcome;
    expect((await repoA.listPayoutLines())[0]!.status).toBe(winner);
    expect(await repoA.listPayoutLineResults()).toHaveLength(1);
    expect(await repoA.listLedgerEntries()).toHaveLength(
      winner === "paid" ? 1 : 2,
    );
    // 审计只有一条：先到者的 entries 随其环境事务提交；后到者整事务
    // 回滚，连它 fn 里的写一起不留
    const auditRows = await poolA.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = $1",
      ["payoutLine.recordResult"],
    );
    expect(auditRows.rows[0]!.n).toBe(1);
  });

  // #1440：两池同时全批登记同一批次（一路已转账、一路失败）。core 的
  // exclusive("payout") 让两次串行：先到者登记全部行，后到者读到的行都
  // 已登记、全部跳过。每行只有一条登记记录，账本只有先到者的条目。
  it("两池并发全批登记同一批次（Promise.all）：先到者登记全部行，后到者全部跳过，每行只记一次（#1440）", async () => {
    const repoA = new PostgresRepository(poolA);
    const repoB = new PostgresRepository(poolB);
    const workerA = await repoA.createUser({
      phone: "+64219993040",
      role: "worker",
    });
    const workerB = await repoA.createUser({
      phone: "+64219993041",
      role: "worker",
    });
    const operator = await repoA.createUser({
      phone: "+64219993042",
      role: "operator",
      operatorPermission: "finance",
    });
    const { payout, lines } = await repoA.savePayoutWithLines(
      { at: NOW, operatorId: operator.id },
      [
        {
          workerId: workerA.id,
          amount: 9_000,
          recovered: 0,
          accountName: "A Ngata",
          accountNumber: "01-0123-4567890-012",
          payableEntryIds: ["entry-1"],
        },
        {
          workerId: workerB.id,
          amount: 4_000,
          recovered: 0,
          accountName: "B Tane",
          accountNumber: "02-0123-4567890-012",
          payableEntryIds: ["entry-2"],
        },
      ],
      [],
    );
    const deps = (repo: Repository) => ({ repo, now: () => NOW });

    const counts = await Promise.all([
      recordPayoutBatchResult(deps(repoA), {
        payoutId: payout.id,
        outcome: "paid",
        operatorId: operator.id,
      }),
      recordPayoutBatchResult(deps(repoB), {
        payoutId: payout.id,
        outcome: "failed",
        reason: "Account closed",
        operatorId: operator.id,
      }),
    ]);

    expect([...counts].sort((a, b) => b.recorded - a.recorded)).toEqual([
      { recorded: 2, skipped: 0 },
      { recorded: 0, skipped: 2 },
    ]);
    const winner = counts[0].recorded === 2 ? "paid" : "failed";
    const results = await repoA.listPayoutLineResults();
    expect(results.map((r) => r.payoutLineId).sort()).toEqual(
      lines.map((l) => l.id).sort(),
    );
    expect(results.every((r) => r.outcome === winner)).toBe(true);
    expect((await repoA.listPayoutLines()).map((l) => l.status)).toEqual([
      winner,
      winner,
    ]);
    // 已转账每行 1 条账目；失败每行 1 条退回应付（没有 Recovery 可反记）
    expect(await repoA.listLedgerEntries()).toHaveLength(2);
  });

  // 不经 core 的锁、直接在仓库层并发写：条件更新（status = pending）自己
  // 挡住第二次，不靠 advisory lock 兜底（接口注释的承诺）。
  it("两池直接并发 recordPayoutLineResult（不拿锁）：条件更新只放行一次，另一次抛冲突、什么都不写（#1311）", async () => {
    const repoA = new PostgresRepository(poolA);
    const repoB = new PostgresRepository(poolB);
    const worker = await repoA.createUser({
      phone: "+64219993023",
      role: "worker",
    });
    const operator = await repoA.createUser({
      phone: "+64219993024",
      role: "operator",
      operatorPermission: "finance",
    });
    const { lines } = await repoA.savePayoutWithLines(
      { at: NOW, operatorId: operator.id },
      [
        {
          workerId: worker.id,
          amount: 9_000,
          recovered: 0,
          accountName: "A Ngata",
          accountNumber: "01-0123-4567890-012",
          payableEntryIds: ["entry-1"],
        },
      ],
      [],
    );
    const entry = (memo: string): NewLedgerEntry => ({
      at: NOW,
      from: `PAYOUT_PENDING:${worker.id}`,
      to: `PAIDOUT:${worker.id}`,
      amount: 9_000,
      memo,
    });
    const results = await Promise.allSettled(
      [repoA, repoB].map((repo, index) =>
        repo.recordPayoutLineResult(
          {
            payoutLineId: lines[0]!.id,
            outcome: "paid",
            operatorId: operator.id,
            at: NOW,
          },
          [entry(`Payout paid ${index}`)],
        ),
      ),
    );
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(PayoutLineAlreadySettledError);
    expect(await repoA.listPayoutLineResults()).toHaveLength(1);
    expect(await repoA.listLedgerEntries()).toHaveLength(1);
  });

  // #1955：「暂停已通知」标记的条件 UPDATE（规则存在且标记为空才放行）。
  it("两池并发 markAutoGrabPauseNotified：条件更新恰好放行一次，一个 true 一个 false，之后 mark 仍得 false", async () => {
    const repoA = new PostgresRepository(poolA);
    const repoB = new PostgresRepository(poolB);
    const worker = await repoA.createUser({
      phone: "+64219993025",
      role: "worker",
    });
    await repoA.saveAutoGrabRule({
      workerId: worker.id,
      categoryIds: ["moving"],
      areaMode: "maxDistance",
      maxDistanceKm: 25,
      minPriceCents: 5000,
      days: [1, 2, 3, 4, 5],
      startTime: "08:00",
      endTime: "18:00",
      dailyCap: 3,
      minIntervalMinutes: 60,
      enabled: true,
    });
    const at = NOW;
    // 两池并发：条件更新只放行一个（同 #2658 的注，单池 Promise.all 在
    // PG 上不一定真交错，这里用两个独立连接池）。
    const results = await Promise.all([
      repoA.markAutoGrabPauseNotified(worker.id, at),
      repoB.markAutoGrabPauseNotified(worker.id, at),
    ]);
    expect(results.sort()).toEqual([false, true]);

    // 放行的那个已写入标记：之后（包括另一个池）再 mark 仍得 false。
    expect(await repoB.markAutoGrabPauseNotified(worker.id, at)).toBe(false);
    // clear 之后重新放行：清的正是这一条标记。
    await repoA.clearAutoGrabPauseNotified(worker.id);
    expect(await repoB.markAutoGrabPauseNotified(worker.id, at)).toBe(true);
  });
});

describePg("transitionAssignmentWithEntries 事务回滚（#99）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  function acceptanceEntry(jobId: string): NewLedgerEntry {
    return {
      at: new Date(GRAB_AT.getTime() + 4 * 60 * 60_000),
      from: `SECURED:${jobId}`,
      to: "PAYABLE:worker-1",
      amount: 10_000,
      jobId,
      memo: "Acceptance",
    };
  }

  it("账本写入在事务内失败：状态更新一起回滚，重试从原状态重做、只记一条", async () => {
    const job = await repo.saveJob(openJob("原子 Acceptance"));
    const claimed = await repo.claimJob(job.id, "worker-1", GRAB_AT);
    if (claimed === undefined) {
      throw new Error("前置 claimJob 意外返回 undefined");
    }
    const submitted: Assignment = {
      ...claimed,
      status: "evidenceSubmitted",
      evidence: {
        photoRefs: ["photo-1"],
        note: { text: "all done", lang: "en" },
        submittedAt: new Date(GRAB_AT.getTime() + 3 * 60 * 60_000),
      },
    };
    await repo.transitionAssignment(submitted, {
      status: "grabbed",
      rejections: 0,
      variations: 0,
      variationPending: false,
      disputed: false,
    });

    const accepted: Assignment = {
      ...submitted,
      status: "accepted",
      acceptedAt: acceptanceEntry(job.id).at,
    };
    // amount 超出 bigint 范围：INSERT 在事务内真实失败（真实故障，不是
    // 注入；此时上面的状态 UPDATE 已在事务里执行过，必须一起回滚）
    await expect(
      repo.transitionAssignmentWithEntries(
        accepted,
        {
          status: "evidenceSubmitted",
          rejections: 0,
          variations: 0,
          variationPending: false,
          disputed: false,
        },
        [
          {
            ...acceptanceEntry(job.id),
            amount: 10_000_000_000_000_000_000,
          },
        ],
      ),
    ).rejects.toThrow(/ledger_entries/);

    // 状态更新跟着回滚：仍是 evidenceSubmitted、账本一条都没有
    expect((await repo.getAssignment(claimed.id))?.status).toBe(
      "evidenceSubmitted",
    );
    expect(await repo.listLedgerEntries()).toEqual([]);

    // 重试（金额合法）：两步一起落库
    const done = await repo.transitionAssignmentWithEntries(
      accepted,
      {
        status: "evidenceSubmitted",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
      [acceptanceEntry(job.id)],
    );
    expect(done?.status).toBe("accepted");
    const entries = await repo.listLedgerEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      memo: "Acceptance",
      from: `SECURED:${job.id}`,
      to: "PAYABLE:worker-1",
      amount: job.price,
    });
  });
});

// transitionAssignmentAndJobWithEntries（#629，#963 免责退出也走这里）
// 的记账失败回滚：PG 侧此前只有 Fake 有这条（#1064 review 提出），
// 真实故障用超出 bigint 的 amount 让 INSERT 失败，写法同上 #99 的用例。
describePg("transitionAssignmentAndJobWithEntries 事务回滚（#629）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  // 免责退出的两笔结算（callOutSettlementEntries 的形状）：先
  // Call-out Fee 给 Worker，余额退 Requester。
  function settlementEntries(jobId: string, at: Date): NewLedgerEntry[] {
    return [
      {
        at,
        from: `SECURED:${jobId}`,
        to: "PAYABLE:worker-1",
        amount: 4_000,
        jobId,
        memo: "Call-out Fee",
      },
      {
        at,
        from: `SECURED:${jobId}`,
        to: "REQUESTER:requester-1",
        amount: 8_000,
        jobId,
        memo: "Refund",
      },
    ];
  }

  it("账本写入在事务内失败：Job 与 Assignment 的状态更新一起回滚，重试从原状态重做、三处一起落库", async () => {
    const job = await repo.saveJob(openJob("原子 免责退出"));
    const claimed = await repo.claimJob(job.id, "worker-1", GRAB_AT);
    if (claimed === undefined) {
      throw new Error("前置 claimJob 意外返回 undefined");
    }
    const expected = {
      status: "grabbed" as const,
      rejections: 0,
      variations: 0,
      variationPending: false,
      disputed: false,
    };
    const withdrawnAt = new Date(GRAB_AT.getTime() + 60 * 60_000);
    const withdrawn: Assignment = {
      ...claimed,
      status: "withdrawn",
      variations: [
        {
          amount: job.price,
          status: "rejected",
          note: { text: "Extra stairs", lang: "en" },
          proposedAt: withdrawnAt,
          respondedAt: withdrawnAt,
          withdrawnAt,
        },
      ],
    };

    // 第二笔 Refund 的 amount 超出 bigint 范围：INSERT 在事务内真实
    // 失败（真实故障，不是注入；此时 Job 与 Assignment 的 UPDATE 都
    // 已在事务里执行过，必须一起回滚）
    await expect(
      repo.transitionAssignmentAndJobWithEntries(
        withdrawn,
        expected,
        "cancelled",
        [
          settlementEntries(job.id, withdrawnAt)[0],
          {
            ...settlementEntries(job.id, withdrawnAt)[1],
            amount: 10_000_000_000_000_000_000,
          },
        ],
      ),
    ).rejects.toThrow(/ledger_entries/);

    // 两处状态更新跟着回滚：Assignment 仍 grabbed、Job 仍 grabbed、
    // 账本一条都没有
    expect((await repo.getAssignment(claimed.id))?.status).toBe("grabbed");
    expect((await repo.getJob(job.id))?.status).toBe("grabbed");
    expect(await repo.listLedgerEntries()).toEqual([]);

    // 重试（金额合法）：Assignment 转 withdrawn、Job 转 cancelled
    //（不回 open）、两笔账按顺序一起落
    const done = await repo.transitionAssignmentAndJobWithEntries(
      withdrawn,
      expected,
      "cancelled",
      settlementEntries(job.id, withdrawnAt),
    );
    expect(done?.status).toBe("withdrawn");
    expect((await repo.getJob(job.id))?.status).toBe("cancelled");
    expect(await repo.listLedgerEntries()).toEqual([
      { ...settlementEntries(job.id, withdrawnAt)[0], id: expect.any(String) },
      { ...settlementEntries(job.id, withdrawnAt)[1], id: expect.any(String) },
    ]);
  });
});

// settleJobPayment 的记账失败回滚（#517）：真实故障用超出 bigint 的
// amount 让 INSERT 失败（写法同上 #99 的用例），fake 侧的注入钩子
// （failNextLedgerAppend）在 app/core/fakes.test.ts。
describePg("settleJobPayment 事务回滚（#517）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  function secureEntries(jobId: string): NewLedgerEntry[] {
    const at = new Date("2026-01-03T08:00:00.000Z");
    return [
      {
        at,
        from: "REQUESTER:requester-1",
        to: `SECURED:${jobId}`,
        amount: 10_000,
        jobId,
        memo: "Secure Job price",
      },
      {
        at,
        from: "REQUESTER:requester-1",
        to: "FEE",
        amount: 530,
        jobId,
        memo: "Service Fee",
      },
    ];
  }

  it("账本写入在事务内失败：Job 与付款记录一起回滚，重试从 pendingPayment 重做、只记两笔", async () => {
    const job = await repo.saveJobAwaitingPayment(openJob("待付款结算回滚"), {
      price: 10_000,
      fee: 530,
    });

    // amount 超出 bigint 范围：INSERT 在事务内真实失败（真实故障，不是
    // 注入；此时 Job 与付款记录的 UPDATE 已在事务里执行过，必须一起回滚）
    await expect(
      repo.settleJobPayment(job.id, "succeeded", [
        { ...secureEntries(job.id)[0], amount: 10_000_000_000_000_000_000 },
      ]),
    ).rejects.toThrow(/ledger_entries/);

    // 三样都跟着回滚：Job 仍是 pendingPayment、付款记录仍是 pending、
    // 账本一条都没有
    expect((await repo.getJob(job.id))?.status).toBe("pendingPayment");
    expect((await repo.getJobPayment(job.id))?.status).toBe("pending");
    expect(await repo.listLedgerEntries()).toEqual([]);

    // 重试（金额合法）：三步一起落库
    expect(
      await repo.settleJobPayment(job.id, "succeeded", secureEntries(job.id)),
    ).toBe(true);
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect((await repo.getJobPayment(job.id))?.status).toBe("succeeded");
    expect(await repo.listLedgerEntries()).toHaveLength(2);
  });

  it("listPendingPaymentsWithoutIntent（PG）：customer_id 或 payment_method_id 任一为空的脏行不返回，只返回两列齐备的记录（#1127）", async () => {
    const valid = await repo.saveJobAwaitingPayment(openJob("两列齐备"), {
      price: 10_000,
      fee: 530,
      customer: { customerId: "cus_pg_valid", paymentMethodId: "pm_pg_valid" },
    });
    const onlyCustomer = await repo.saveJobAwaitingPayment(openJob("只有 customer"), {
      price: 10_000,
      fee: 530,
      customer: { customerId: "cus_pg_half", paymentMethodId: "pm_pg_drop" },
    });
    const onlyMethod = await repo.saveJobAwaitingPayment(openJob("只有 method"), {
      price: 10_000,
      fee: 530,
      customer: { customerId: "cus_pg_drop", paymentMethodId: "pm_pg_half" },
    });
    await pool.query(
      "UPDATE job_payments SET payment_method_id = NULL WHERE job_id = $1",
      [onlyCustomer.id],
    );
    await pool.query(
      "UPDATE job_payments SET customer_id = NULL WHERE job_id = $1",
      [onlyMethod.id],
    );

    const listed = await repo.listPendingPaymentsWithoutIntent();
    expect(listed.map((p) => p.jobId)).toEqual([valid.id]);
  });
});

// applyTopUpPriceChange 的事务回滚（#1985）：真实故障用超出 bigint 的
// amount 让 INSERT 失败（写法同上 settleJobPayment 的 #517 用例），
// fake 侧的注入钩子（failNextLedgerAppend）在 app/core/fakes.test.ts。
// 改价、记账、转 applied 三步在同一事务里：账本写入失败时一起回滚，
// pending 槽位也空出来（同槽位能再次「新建或沿用」）。
describePg("applyTopUpPriceChange 事务回滚（#1985）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  // applyTopUpPriceChange 的生效时间（#2087 review）：显式传入，不再用宿主机时间
  const APPLIED_AT = new Date("2026-01-03T08:30:00.000Z");
  function topUpEntries(jobId: string): NewLedgerEntry[] {
    const at = new Date("2026-01-03T08:00:00.000Z");
    return [
      {
        at,
        from: "REQUESTER:requester-1",
        to: `SECURED:${jobId}`,
        amount: 2_000,
        jobId,
        memo: "Top-up Secured Amount",
      },
      {
        at,
        from: "REQUESTER:requester-1",
        to: "FEE",
        amount: 106,
        jobId,
        memo: "Top-up Service Fee",
      },
    ];
  }

  it("账本写入在事务内失败：Job 价格、Top-up 状态一起回滚，pending 槽位还在；重试从改价重做、只记两笔", async () => {
    const job = await repo.saveJob(openJob("Top-up 结算回滚"));
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: 12_000,
      amount: 2_000,
      fee: 106,
    });

    // amount 超出 bigint 范围：INSERT 在事务内真实失败（真实故障，不是
    // 注入；此时改价的 UPDATE 已在事务里执行过，必须一起回滚）
    await expect(
      repo.applyTopUpPriceChange(
        topUp.id,
        { status: "open", price: job.price },
        [{ ...topUpEntries(job.id)[0], amount: 10_000_000_000_000_000_000 }],
        APPLIED_AT,
      ),
    ).rejects.toThrow(/ledger_entries/);

    // 三样都跟着回滚：Job 价格没动、Top-up 还是 pending、账本一条没有
    expect(await repo.getJob(job.id)).toEqual(job);
    expect(await repo.getTopUp(topUp.id)).toEqual(topUp);
    expect(await repo.listLedgerEntries()).toEqual([]);

    // 回滚把 pending 槽位让了出来：同槽位「新建或沿用」拿到原笔
    expect(
      await repo.savePendingTopUp({
        jobId: job.id,
        kind: "price_change",
        newPrice: 12_000,
        amount: 2_000,
        fee: 106,
      }),
    ).toEqual(topUp);

    // 重试（金额合法）：三步一起落库
    expect(
      await repo.applyTopUpPriceChange(
        topUp.id,
        { status: "open", price: job.price },
        topUpEntries(job.id),
        APPLIED_AT,
      ),
    ).toBeDefined();
    expect((await repo.getJob(job.id))?.price).toBe(12_000);
    expect((await repo.getTopUp(topUp.id))?.status).toBe("applied");
    expect(await repo.listLedgerEntries()).toHaveLength(2);
  });
});

// applyVariationTopUp 的生效时间：显式传入（同上面 applyTopUpPriceChange）
const VARIATION_APPLIED_AT = new Date("2026-01-03T08:30:00.000Z");

describePg("applyVariationTopUp 事务回滚（#1989）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  function variationEntries(jobId: string, amount = 1_500, fee = 80) {
    const at = new Date("2026-01-03T08:00:00.000Z");
    return [
      {
        at,
        from: "REQUESTER:requester-1",
        to: `SECURED:${jobId}`,
        amount,
        jobId,
        memo: "Variation",
      },
      {
        at,
        from: "REQUESTER:requester-1",
        to: "FEE",
        amount: fee,
        jobId,
        memo: "Variation Service Fee",
      },
    ];
  }

  it("账本写入在事务内失败：Assignment 的 Variation、Top-up 状态一起回滚；重试三步一起落库", async () => {
    const job = await repo.saveJob(openJob("Variation Top-up 结算回滚"));
    const claimed = await repo.claimJob(job.id, "worker-1", GRAB_AT);
    assert(claimed !== undefined);
    const assignment = claimed;
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "variation",
      assignmentId: assignment.id,
      variationIndex: 0,
      amount: 1_500,
      fee: 80,
    });
    // 写入待批准的 Variation（形态同 proposeVariation 之后：storage 层
    // 没有 propose 命令，直接条件写入）
    const pending: Assignment = {
      ...assignment,
      variations: [
        {
          amount: 1_500,
          status: "pending",
          note: { text: "Extra room", lang: "en" },
          proposedAt: new Date("2026-01-02T10:00:00.000Z"),
        },
      ],
    };
    expect(
      await repo.transitionAssignment(
        pending,
        preconditionOf("grabbed", assignment),
      ),
    ).toEqual(pending);

    // amount 超出 bigint 范围：INSERT 在事务内真实失败（真实故障，不是
    // 注入；此时批准的 UPDATE 已在事务里执行过，必须一起回滚）
    await expect(
      repo.applyVariationTopUp(
        topUp.id,
        respondToLatestVariation(pending, "approved", VARIATION_APPLIED_AT),
        preconditionOf("grabbed", pending),
        [
          {
            ...variationEntries(job.id)[0],
            amount: 10_000_000_000_000_000_000,
          },
        ],
        VARIATION_APPLIED_AT,
      ),
    ).rejects.toThrow(/ledger_entries/);

    // 三样都跟着回滚：Variation 仍 pending、Top-up 仍 pending、账本一条没有
    expect(await repo.getAssignment(assignment.id)).toEqual(pending);
    expect(await repo.getTopUp(topUp.id)).toEqual(topUp);
    expect(await repo.listLedgerEntries()).toEqual([]);

    // 重试（金额合法）：批准、记账、转 applied 三步一起落库
    expect(
      await repo.applyVariationTopUp(
        topUp.id,
        respondToLatestVariation(pending, "approved", VARIATION_APPLIED_AT),
        preconditionOf("grabbed", pending),
        variationEntries(job.id),
        VARIATION_APPLIED_AT,
      ),
    ).toBeDefined();
    expect(
      (await repo.getAssignment(assignment.id))?.variations[0]?.status,
    ).toBe("approved");
    expect((await repo.getTopUp(topUp.id))?.status).toBe("applied");
    expect(await repo.listLedgerEntries()).toHaveLength(2);
  });
});

// 退款派发把补付退满后标 refunded 并写退款凭据（#3781，VAR-015 派发路
// 径）：开始前放弃时写的三条退款分录（abandonmentVariationRefundEntries）
// 经派发按资金来源退回，补付（amount + fee + paymentFee）退满那一刻标成
// refunded、refund_reference 写网关那笔退款的退款号；只退了一部分的、
// 这一笔没到账或不会到账的保持 applied。用 Variation 补付造数（补付不
// 分 kind，#3685 的决定），造法同上面的 #1989。派发直接调规则、不经
// advanceToNow：没有别的规则的日志混进来，「没打日志」的断言不空过。
/**
 * 「付款已结算（10_000 + 500）、已抢下的 Job + 一笔已生效的 Variation
 * 补付（实收 TOP_UP_TOTAL）」的造数与查询：退款派发（#3781）、退款
 * webhook（#3782）两组 PG 用例共用。pool、repo 由各组在 beforeAll 里
 * 建好，调用时才取。
 */
const TOP_UP_APPLIED_AT = new Date("2026-01-05T08:50:00.000Z");
// 补付实收 1_610：追加金额 1_500 + Service Fee 80 + 支付手续费 30
const TOP_UP_TOTAL = 1_500 + 80 + 30;

function topUpRefundFixtures(context: () => {
  pool: Pool;
  repo: PostgresRepository;
}) {
  // 发布 01-01 → 抢下 01-05 08:30 → 追加金额 08:40 提出 → 开始前放弃
  // 08:55 写退款分录
  const PROPOSED_AT = new Date("2026-01-05T08:40:00.000Z");
  const ABANDON_AT = new Date("2026-01-05T08:55:00.000Z");
  const TOP_UP = { amount: 1_500, fee: 80, paymentFee: 30 } as const;


/**
 * 一张付款已结算（10_000 + 500）、已抢下的 Job 加一笔已生效的
 * Variation 补付（实收 TOP_UP_TOTAL），并按「开始前放弃」的形状备好
 * 三条退款分录（追加金额、Service Fee、支付手续费各一条，at 都是
 * ABANDON_AT）。追加哪几条、什么时候追加由各用例决定。一张用例里造多张单时
 * 各用不同的 workerId（同一工人的进行中 Assignment 不能撞时间窗）。
 */
async function seedPaidVariationTopUp(
  payments: FakePaymentGateway,
  workerId = "worker-1",
) {
  const { repo } = context();
  const job = await repo.saveJobAwaitingPayment(
    openJob("补付退满标 refunded"),
    { price: 10_000, fee: 500 },
  );
  const initialIntent = await payments.createPaymentIntent({
    jobId: job.id,
    amount: 10_500,
  });
  await repo.setJobPaymentIntent(job.id, initialIntent.id);
  await payments.succeed(initialIntent.id);
  const paidAt = new Date("2026-01-01T08:05:00.000Z");
  expect(
    await repo.settleJobPayment(job.id, "succeeded", [
      {
        at: paidAt,
        from: "REQUESTER:requester-1",
        to: `SECURED:${job.id}`,
        amount: 10_000,
        jobId: job.id,
        memo: "Secure Job price",
      },
      {
        at: paidAt,
        from: "REQUESTER:requester-1",
        to: "FEE",
        amount: 500,
        jobId: job.id,
        memo: "Service Fee",
      },
    ]),
  ).toBe(true);
  const claimed = await repo.claimJob(job.id, workerId, GRAB_AT);
  assert(claimed !== undefined);
  const assignment = claimed;
  const pendingTopUp = await repo.savePendingTopUp({
    jobId: job.id,
    kind: "variation",
    assignmentId: assignment.id,
    variationIndex: 0,
    amount: TOP_UP.amount,
    fee: TOP_UP.fee,
    paymentFee: TOP_UP.paymentFee,
  });
  // 补付的收款意图按 topUpId 幂等（#1986），与首次付款那笔互不命中
  const topUpIntent = await payments.createTopUpPaymentIntent({
    jobId: job.id,
    topUpId: pendingTopUp.id,
    amount: TOP_UP_TOTAL,
  });
  await payments.succeed(topUpIntent.id);
  await repo.setTopUpPaymentIntent(pendingTopUp.id, topUpIntent.id);
  // 写入待批准的 Variation（形态同 proposeVariation 之后）：storage 层
  // 没有 propose 命令，直接条件写入（口径同上面的 #1989）
  const pending: Assignment = {
    ...assignment,
    variations: [
      {
        amount: TOP_UP.amount,
        status: "pending",
        note: { text: "Extra room", lang: "en" },
        proposedAt: PROPOSED_AT,
      },
    ],
  };
  expect(
    await repo.transitionAssignment(
      pending,
      preconditionOf("grabbed", assignment),
    ),
  ).toEqual(pending);
  expect(
    await repo.applyVariationTopUp(
      pendingTopUp.id,
      respondToLatestVariation(pending, "approved", TOP_UP_APPLIED_AT),
      preconditionOf("grabbed", pending),
      variationApprovalEntries({
        requesterId: "requester-1",
        jobId: job.id,
        ...TOP_UP,
        at: TOP_UP_APPLIED_AT,
      }),
      TOP_UP_APPLIED_AT,
    ),
  ).toBeDefined();
  const topUp = await repo.getTopUp(pendingTopUp.id);
  assert(topUp !== undefined);
  const refundEntries = abandonmentVariationRefundEntries({
    topUps: [topUp],
    assignmentId: assignment.id,
    requesterId: "requester-1",
    jobId: job.id,
    at: ABANDON_AT,
  });
  return {
    job,
    initialIntentId: initialIntent.id,
    topUpIntentId: topUpIntent.id,
    topUpId: topUp.id,
    refundEntries,
  };
}

/** top_ups 这一行的三列：status、refund_reference（没写过是 NULL）、applied_at。 */
async function topUpRow(topUpId: string) {
  const { pool } = context();
  const result = await pool.query<{
    status: string;
    refund_reference: string | null;
    applied_at: Date;
  }>(
    "select status, refund_reference, applied_at from top_ups where id = $1",
    [topUpId],
  );
  expect(result.rows).toHaveLength(1);
  return result.rows[0];
}

/** 一笔来源里断言关心的五项（kind、PI、实收、已退、生效时间）。 */
const sourceShape = (source: JobFundingSource) =>
  [
    source.kind,
    source.paymentIntentId,
    source.amount,
    source.refunded,
    source.effectiveAt,
  ] as const;

  const sourcesOf = async (jobId: string) =>
    (await context().repo.getJobFundingSources([jobId])).get(jobId)!;

const appliedRow = {
  status: "applied",
  refund_reference: null,
  applied_at: TOP_UP_APPLIED_AT,
};

  return { seedPaidVariationTopUp, topUpRow, sourceShape, sourcesOf, appliedRow };
}

describePg("退款派发把补付退满后标 refunded（PG，#3781）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  const { seedPaidVariationTopUp, topUpRow, sourceShape, sourcesOf, appliedRow } =
    topUpRefundFixtures(() => ({ pool, repo }));
  // 发布 01-01 → 抢下 01-05 08:30 → 追加金额 08:40 提出、08:50 生效 →
  // 开始前放弃 08:55 写退款分录 → 派发 09:30 → Stripe 的 refund.created
  // 09:35（派发之后、下一轮派发之前）
  const DISPATCH_AT = new Date("2026-01-05T09:30:00.000Z");
  const EVENT_AT = new Date("2026-01-05T09:35:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterEach(() => {
    // repo 跨用例共用：用例里 spy 在它上面的方法要还原，不然调用计数
    // 与替身实现会漏到下一个用例
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await pool.end();
  });

  /** 网关上按调用顺序的退款：[PI id, 金额]。 */
  const gatewayRefunds = (payments: FakePaymentGateway) =>
    payments.refunds.map((refund) => [
      refund.paymentIntentId,
      refund.amount,
    ]);

  /** 这张单落库的 part：[金额, 网关状态]，金额从大到小；没有事件行时状态为空。 */
  const partStates = async (jobId: string) =>
    (await repo.listGatewayRefundParts([jobId]))
      .sort((a, b) => b.amount - a.amount)
      .map((part) => [part.amount, part.gatewayStatus] as const);

  // Stripe 的 refund.created（webhook 路由调用的就是 recordGatewayRefundEvent，
  // repo、topUps 都是真实仓储）：给网关上这几笔退款各投一条 succeeded 事件
  //（带分录 id，即 origin 为 platform）。#3981 起 part 没有事件就算在途，
  // 跨轮次的用例要在下一轮派发之前把上一轮那几笔的事件投进来（真实链路
  // 里 Stripe 在派发后几秒内就投）
  const deliverRefundCreated = async (
    ...refunds: readonly FakePaymentGateway["refunds"][number][]
  ): Promise<void> => {
    for (const refund of refunds) {
      if (refund.ledgerEntryId === null) {
        throw new Error(`refund ${refund.reference} has no ledger entry id`);
      }
      await recordGatewayRefundEvent(
        { repo, topUps: repo },
        {
          refundId: refund.reference,
          paymentIntentId: refund.paymentIntentId,
          amount: refund.amount,
          status: "succeeded",
          ledgerEntryId: refund.ledgerEntryId,
          at: EVENT_AT,
        },
      );
    }
  };

  it("开始前放弃的三条退款分录一轮派发全部退回：补付标成 refunded、refund_reference 是退满那一笔网关退款的退款号、applied_at 不变；标之前与之后 getJobFundingSources 里这笔来源的 amount、refunded、effectiveAt 一致（验收 1）", async () => {
    const payments = new FakePaymentGateway();
    const seeded = await seedPaidVariationTopUp(payments);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 退前：补付 applied、没有退款凭据；两笔来源的已退都是 0
    expect(await topUpRow(seeded.topUpId)).toEqual(appliedRow);
    const sourcesBefore = await sourcesOf(seeded.job.id);
    expect(sourcesBefore.map(sourceShape)).toEqual([
      ["top_up", seeded.topUpIntentId, TOP_UP_TOTAL, 0, TOP_UP_APPLIED_AT],
      ["initial_payment", seeded.initialIntentId, 10_500, 0, expect.any(Date)],
    ]);
    // 标 refunded 的那一刻（这笔补付的 part 都已落、状态还没改）抓一份
    // 来源快照
    const markOriginal = repo.markTopUpRefunded.bind(repo);
    const atMark: {
      row: Awaited<ReturnType<typeof topUpRow>>;
      sources: ReturnType<typeof sourceShape>[];
    }[] = [];
    const mark = vi
      .spyOn(repo, "markTopUpRefunded")
      .mockImplementation(async (id, reference) => {
        atMark.push({
          row: await topUpRow(id),
          sources: (await sourcesOf(seeded.job.id)).map(sourceShape),
        });
        return markOriginal(id, reference);
      });
    for (const entry of seeded.refundEntries) {
      await repo.appendLedgerEntry(entry);
    }
    const rule = refundDispatchRule({
      repo,
      payments,
      notifier: new FakeNotifier(),
    });

    await rule(DISPATCH_AT);

    // 三条分录的钱都从补付那笔 PI 退：1_500 + 80 + 30 = 1_610，首次付款
    // 没动
    expect(gatewayRefunds(payments)).toEqual([
      [seeded.topUpIntentId, 1_500],
      [seeded.topUpIntentId, 80],
      [seeded.topUpIntentId, 30],
    ]);
    const reference = payments.refunds.at(-1)!.reference;
    // 恰好标一次，退款号是网关那笔退款的；只改 status 与
    // refund_reference，applied_at 原样
    expect(mark.mock.calls).toEqual([[seeded.topUpId, reference]]);
    expect(await topUpRow(seeded.topUpId)).toEqual({
      status: "refunded",
      refund_reference: reference,
      applied_at: TOP_UP_APPLIED_AT,
    });
    // 标之前（标记那一刻）、之后一致：标成 refunded 不改这笔来源的
    // amount、refunded、effectiveAt（#3779：退满的补付仍是已生效的资金
    // 来源，已退是实收 1_610）
    const topUpSourceAfter = [
      "top_up",
      seeded.topUpIntentId,
      TOP_UP_TOTAL,
      TOP_UP_TOTAL,
      TOP_UP_APPLIED_AT,
    ] as const;
    const initialSource = [
      "initial_payment",
      seeded.initialIntentId,
      10_500,
      0,
      expect.any(Date),
    ] as const;
    expect(atMark).toEqual([
      { row: appliedRow, sources: [topUpSourceAfter, initialSource] },
    ]);
    expect((await sourcesOf(seeded.job.id)).map(sourceShape)).toEqual([
      topUpSourceAfter,
      initialSource,
    ]);
    // 与退前比：amount 与生效时间不变（已退从 0 变成 1_610 是退款本身）
    expect(
      (await sourcesOf(seeded.job.id)).map(
        (source) => [source.amount, source.effectiveAt] as const,
      ),
    ).toEqual(
      sourcesBefore.map(
        (source) => [source.amount, source.effectiveAt] as const,
      ),
    );
    expect(error).not.toHaveBeenCalled();
  });

  it("第一轮只派发追加金额那一条分录：补付保持 applied、refund_reference 为空；那笔的 refund.created 到了（#3981：上一轮的 part 没有事件就算在途）；第二轮余下两条分录把补付退满后标成 refunded、退款号是退满那一笔的；再跑一轮不重复写、不报错、退款号不被覆盖（验收 2）", async () => {
    const payments = new FakePaymentGateway();
    const seeded = await seedPaidVariationTopUp(payments);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const mark = vi.spyOn(repo, "markTopUpRefunded");
    const rule = refundDispatchRule({
      repo,
      payments,
      notifier: new FakeNotifier(),
    });
    const [amountEntry, feeEntry, paymentFeeEntry] = seeded.refundEntries;

    // 第一轮：只退了 1_500（实收 1_610）
    await repo.appendLedgerEntry(amountEntry);
    await rule(DISPATCH_AT);
    expect(gatewayRefunds(payments)).toEqual([[seeded.topUpIntentId, 1_500]]);
    expect(await topUpRow(seeded.topUpId)).toEqual(appliedRow);
    expect(mark).not.toHaveBeenCalled();
    // 只退了一部分：这笔的事件到了也不标
    await deliverRefundCreated(payments.refunds[0]!);
    expect(await partStates(seeded.job.id)).toEqual([[1_500, "succeeded"]]);
    expect(mark).not.toHaveBeenCalled();

    // 第二轮：余下两条分录 80 + 30 把补付退满
    await repo.appendLedgerEntry(feeEntry);
    await repo.appendLedgerEntry(paymentFeeEntry);
    await rule(DISPATCH_AT);
    expect(gatewayRefunds(payments)).toEqual([
      [seeded.topUpIntentId, 1_500],
      [seeded.topUpIntentId, 80],
      [seeded.topUpIntentId, 30],
    ]);
    // 这一轮的两笔还没事件：按网关同步成功的返回值计入已到账，加上上一
    // 轮那笔事件确认的 1_500 够实收
    expect(await partStates(seeded.job.id)).toEqual([
      [1_500, "succeeded"],
      [80, undefined],
      [30, undefined],
    ]);
    const reference = payments.refunds.at(-1)!.reference;
    const refundedRow = {
      status: "refunded",
      refund_reference: reference,
      applied_at: TOP_UP_APPLIED_AT,
    };
    expect(mark.mock.calls).toEqual([[seeded.topUpId, reference]]);
    expect(await topUpRow(seeded.topUpId)).toEqual(refundedRow);
    expect((await sourcesOf(seeded.job.id)).map(sourceShape)).toEqual([
      ["top_up", seeded.topUpIntentId, TOP_UP_TOTAL, TOP_UP_TOTAL, TOP_UP_APPLIED_AT],
      ["initial_payment", seeded.initialIntentId, 10_500, 0, expect.any(Date)],
    ]);

    // 再跑一轮：三条分录都退满进了已处理集合，不再标、退款号不被覆盖、
    // 不报错
    await rule(DISPATCH_AT);
    expect(gatewayRefunds(payments)).toHaveLength(3);
    expect(mark).toHaveBeenCalledTimes(1);
    expect(await topUpRow(seeded.topUpId)).toEqual(refundedRow);
    expect(error).not.toHaveBeenCalled();
  });

  // #3981 的两条口径接到真实仓储上跑：part 的网关状态是 gateway_refund_parts
  // LEFT JOIN gateway_refund_events 查出来的，没有事件行就不带
  it("上一轮那笔的 refund.created 还没到：第二轮把余下两条分录退满、三笔合计够实收也不标（part 已写、没有事件算在途）；再跑一轮也不标；Stripe 的 refund.created 逐笔到了，最后一笔到了才标、退款号是它的；之后派发一轮不重复标（#3981 验收标准 1、2）", async () => {
    const payments = new FakePaymentGateway();
    const seeded = await seedPaidVariationTopUp(payments);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const mark = vi.spyOn(repo, "markTopUpRefunded");
    const rule = refundDispatchRule({
      repo,
      payments,
      notifier: new FakeNotifier(),
    });
    const [amountEntry, feeEntry, paymentFeeEntry] = seeded.refundEntries;

    // 第一轮：只退了 1_500（实收 1_610）
    await repo.appendLedgerEntry(amountEntry);
    await rule(DISPATCH_AT);
    expect(gatewayRefunds(payments)).toEqual([[seeded.topUpIntentId, 1_500]]);
    expect(await partStates(seeded.job.id)).toEqual([[1_500, undefined]]);

    // 第二轮：余下两条分录 80 + 30 也同步成功，三笔名义上够实收。第一轮
    // 那笔 part 还没有任何事件，分不清是同步成功、事件没到，还是网关回
    // 了 pending、事件写入失败——按在途算，不计入已到账：不标
    await repo.appendLedgerEntry(feeEntry);
    await repo.appendLedgerEntry(paymentFeeEntry);
    await rule(DISPATCH_AT);
    expect(gatewayRefunds(payments)).toEqual([
      [seeded.topUpIntentId, 1_500],
      [seeded.topUpIntentId, 80],
      [seeded.topUpIntentId, 30],
    ]);
    expect(await partStates(seeded.job.id)).toEqual([
      [1_500, undefined],
      [80, undefined],
      [30, undefined],
    ]);
    expect(await topUpRow(seeded.topUpId)).toEqual(appliedRow);
    expect(mark).not.toHaveBeenCalled();

    // 再派发一轮：三条分录都退满进了已处理集合，没有新事件进来，还是不标
    await rule(DISPATCH_AT);
    expect(gatewayRefunds(payments)).toHaveLength(3);
    expect(mark).not.toHaveBeenCalled();

    // Stripe 的 refund.created 逐笔到了：前两笔到了时还有没事件的 part，
    // 这两笔的 succeeded 事件不标
    await deliverRefundCreated(payments.refunds[0]!);
    await deliverRefundCreated(payments.refunds[1]!);
    expect(await partStates(seeded.job.id)).toEqual([
      [1_500, "succeeded"],
      [80, "succeeded"],
      [30, undefined],
    ]);
    expect(await topUpRow(seeded.topUpId)).toEqual(appliedRow);
    expect(mark).not.toHaveBeenCalled();

    // 最后一笔的事件到了：三笔都确认、合计 1_610 够实收，标 refunded，
    // 退款号是这一笔的
    const reference = payments.refunds.at(-1)!.reference;
    const refundedRow = {
      status: "refunded",
      refund_reference: reference,
      applied_at: TOP_UP_APPLIED_AT,
    };
    await deliverRefundCreated(payments.refunds[2]!);
    expect(mark.mock.calls).toEqual([[seeded.topUpId, reference]]);
    expect(await topUpRow(seeded.topUpId)).toEqual(refundedRow);
    expect((await sourcesOf(seeded.job.id)).map(sourceShape)).toEqual([
      ["top_up", seeded.topUpIntentId, TOP_UP_TOTAL, TOP_UP_TOTAL, TOP_UP_APPLIED_AT],
      ["initial_payment", seeded.initialIntentId, 10_500, 0, expect.any(Date)],
    ]);

    // 之后派发一轮：不再标、退款号不被覆盖、全程不报错
    await rule(DISPATCH_AT);
    expect(gatewayRefunds(payments)).toHaveLength(3);
    expect(mark).toHaveBeenCalledTimes(1);
    expect(await topUpRow(seeded.topUpId)).toEqual(refundedRow);
    expect(error).not.toHaveBeenCalled();
  });

  // 追加金额那一笔（三条里最先发的）没到账或不会到账的两种形状。网关回
  // pending 时网关上留着那笔 pending 的退款对象；同步 failed 是网关根本
  // 没开这笔退款，所以网关上只有余下两笔。
  const unsettledFirstRefund = [
    {
      name: "网关回 pending",
      arrange: (payments: FakePaymentGateway) => payments.nextRefundPending(),
      gatewayRefundStates: [
        [1_500, "pending"],
        [80, "succeeded"],
        [30, "succeeded"],
      ],
    },
    {
      name: "网关同步返回 failed",
      arrange: (payments: FakePaymentGateway) =>
        vi.spyOn(payments, "refund").mockResolvedValueOnce({
          reference: "re_sync_failed_1",
          status: "failed",
          createdAt: FAKE_REFUND_CREATED_AT,
        }),
      gatewayRefundStates: [
        [80, "succeeded"],
        [30, "succeeded"],
      ],
    },
  ] as const;

  it.each(unsettledFirstRefund)(
    "三条分录一轮派发、追加金额那一笔退款$name：补付保持 applied、refund_reference 为空（验收 2）",
    async ({ arrange, gatewayRefundStates }) => {
      const payments = new FakePaymentGateway();
      const seeded = await seedPaidVariationTopUp(payments);
      // 同步 failed 的财务告警由 #2974 的用例断言，这里用替身吞掉
      vi.spyOn(console, "error").mockImplementation(() => {});
      const mark = vi.spyOn(repo, "markTopUpRefunded");
      for (const entry of seeded.refundEntries) {
        await repo.appendLedgerEntry(entry);
      }
      arrange(payments);
      const rule = refundDispatchRule({
        repo,
        payments,
        notifier: new FakeNotifier(),
      });

      await rule(DISPATCH_AT);

      // 余下两条分录 80 + 30 确定到账，合计 110，远没到实收 1_610
      expect(
        (await payments.listRefunds(seeded.topUpIntentId)).map(
          (refund) => [refund.amount, refund.status] as const,
        ),
      ).toEqual(gatewayRefundStates);
      expect(await topUpRow(seeded.topUpId)).toEqual(appliedRow);
      expect(mark).not.toHaveBeenCalled();
    },
  );

  it("最后一笔退款成功但落 part 失败：这一轮不标；前两笔的 refund.created 到了（#3981）；下一轮重放核对一致、补落 part 后补付标成 refunded、退款号是网关原来那笔；再跑一轮不重复写、不报错、退款号不被覆盖（验收 2，reconcile 补记路径）", async () => {
    const payments = new FakePaymentGateway();
    const seeded = await seedPaidVariationTopUp(payments);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const entry of seeded.refundEntries) {
      await repo.appendLedgerEntry(entry);
    }
    const mark = vi.spyOn(repo, "markTopUpRefunded");
    const rule = refundDispatchRule({
      repo,
      payments,
      notifier: new FakeNotifier(),
    });

    // 第一轮：三笔退款都在网关上成功了，前两笔落了 part、第三笔落 part
    // 失败（真实场景里缺口拖过 24 小时，幂等键过期）。只挡第三次落库：
    // 用计数的 mockImplementation，mockRejectedValueOnce 只能挡第一次
    const recordOriginal = repo.recordGatewayRefundPart.bind(repo);
    let recordAttempts = 0;
    vi.spyOn(repo, "recordGatewayRefundPart").mockImplementation(
      async (input) => {
        recordAttempts += 1;
        if (recordAttempts === 3) {
          throw new Error("db down");
        }
        return recordOriginal(input);
      },
    );
    await rule(DISPATCH_AT);
    expect(gatewayRefunds(payments)).toEqual([
      [seeded.topUpIntentId, 1_500],
      [seeded.topUpIntentId, 80],
      [seeded.topUpIntentId, 30],
    ]);
    // 钱都退了，但最后一笔没有落库的 part 就没有可写的退款号：这一轮
    // 不标
    expect(await topUpRow(seeded.topUpId)).toEqual(appliedRow);
    expect(mark).not.toHaveBeenCalled();
    // 第一轮只打了「退款成功、落记录失败」那一行
    expect(error.mock.calls).toHaveLength(1);

    // Stripe 给已落 part 的前两笔的 refund.created 到了（#3981：part 没有
    // 事件就算在途，不投的话第二轮只把补落的第三笔计入已到账）
    await deliverRefundCreated(...payments.refunds.slice(0, 2));
    expect(await partStates(seeded.job.id)).toEqual([
      [1_500, "succeeded"],
      [80, "succeeded"],
    ]);

    // 第二轮：重放最后一笔撞「已全额退款」，核对一致，按网关原来那笔
    // 退款补落 part
    payments.failNextRefund(new RefundAlreadyCompletedError());
    await rule(DISPATCH_AT);
    const reference = payments.refunds.at(-1)!.reference;
    expect(gatewayRefunds(payments)).toHaveLength(3);
    expect(
      (
        await pool.query(
          "select payment_intent_id, amount::int as amount, reference from gateway_refund_parts where voided_at is null order by amount desc",
        )
      ).rows,
    ).toEqual([
      { payment_intent_id: seeded.topUpIntentId, amount: 1_500, reference: expect.any(String) },
      { payment_intent_id: seeded.topUpIntentId, amount: 80, reference: expect.any(String) },
      { payment_intent_id: seeded.topUpIntentId, amount: 30, reference },
    ]);
    // 补落的第三笔还没事件：核对一致就按本轮同步成功计入已到账
    expect(await partStates(seeded.job.id)).toEqual([
      [1_500, "succeeded"],
      [80, "succeeded"],
      [30, undefined],
    ]);
    const refundedRow = {
      status: "refunded",
      refund_reference: reference,
      applied_at: TOP_UP_APPLIED_AT,
    };
    expect(mark.mock.calls).toEqual([[seeded.topUpId, reference]]);
    expect(await topUpRow(seeded.topUpId)).toEqual(refundedRow);
    // 核对补记这一步没报错：日志还是第一轮那一行
    expect(error.mock.calls).toHaveLength(1);

    // 再跑一轮：三条分录都退满进了已处理集合，不再标、退款号不被覆盖、
    // 不报错
    await rule(DISPATCH_AT);
    expect(gatewayRefunds(payments)).toHaveLength(3);
    expect(mark).toHaveBeenCalledTimes(1);
    expect(await topUpRow(seeded.topUpId)).toEqual(refundedRow);
    expect(error.mock.calls).toHaveLength(1);
  });
});

// 退款 webhook 把退满的补付标 refunded（#3782，VAR-015 webhook 路径）：
// 上一组走派发路径（#3781），这里把 webhook 路由调用的 Core 函数
// recordGatewayRefundEvent 接到真实的 PostgresRepository 上跑（repo、
// topUps 都是它）。只退一部分、事件 pending / failed、补付没生效、PI
// 不属于补付这些不标的形状由 core 与路由的用例覆盖。
describePg("退款 webhook 把退满的补付标 refunded（PG，#3782）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  const { seedPaidVariationTopUp, topUpRow, sourcesOf, appliedRow } =
    topUpRefundFixtures(() => ({ pool, repo }));
  // 派发、Stripe 后台手工退款都在补付生效（01-05 08:50）之后
  const DISPATCH_AT = new Date("2026-01-05T09:30:00.000Z");
  const EVENT_AT = new Date("2026-01-05T09:40:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await pool.end();
  });

  /** webhook 路由里那次调用：repo、topUps 都是真实仓储。 */
  const webhookRefund = (event: {
    refundId: string;
    paymentIntentId: string;
    amount: number;
    status?: GatewayRefundStatus;
    ledgerEntryId?: string;
    /** 不给就是 EVENT_AT。 */
    at?: Date;
  }) =>
    recordGatewayRefundEvent(
      { repo, topUps: repo },
      { status: "succeeded", at: EVENT_AT, ...event },
    );

  it("Stripe 后台手工把补付全额退回（external、succeeded）：事件落库后补付标成 refunded、refund_reference 是这条退款的退款号、applied_at 不变；来源的实收与生效时间不变，已退是实收（#3782 验收标准 1）", async () => {
    const payments = new FakePaymentGateway();
    const seeded = await seedPaidVariationTopUp(payments);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const charged = (source: JobFundingSource) =>
      [source.amount, source.effectiveAt] as const;
    expect(await topUpRow(seeded.topUpId)).toEqual(appliedRow);
    const chargedBefore = (await sourcesOf(seeded.job.id)).map(charged);

    await webhookRefund({
      refundId: "re_external_3782",
      paymentIntentId: seeded.topUpIntentId,
      amount: TOP_UP_TOTAL,
    });

    expect(await topUpRow(seeded.topUpId)).toEqual({
      status: "refunded",
      refund_reference: "re_external_3782",
      applied_at: TOP_UP_APPLIED_AT,
    });
    expect(
      (
        await pool.query(
          "select payment_intent_id, amount::int as amount, origin, status from gateway_refund_events",
        )
      ).rows,
    ).toEqual([
      {
        payment_intent_id: seeded.topUpIntentId,
        amount: TOP_UP_TOTAL,
        origin: "external",
        status: "succeeded",
      },
    ]);
    // 标之前、之后一致：amount、生效时间不变；已退从 0 变成实收是退款本身
    expect((await sourcesOf(seeded.job.id)).map(charged)).toEqual(chargedBefore);
    expect(
      (await sourcesOf(seeded.job.id)).map((source) => [source.kind, source.refunded]),
    ).toEqual([
      ["top_up", TOP_UP_TOTAL],
      ["initial_payment", 0],
    ]);
    expect(error).not.toHaveBeenCalled();
  });

  it("派发路径（#3781）先标过、退款事件后到：三条退款的事件（platform、succeeded）到达两次都不再标，refund_reference 仍是派发写的那笔、不报错（#3782 验收标准 1）", async () => {
    const payments = new FakePaymentGateway();
    const seeded = await seedPaidVariationTopUp(payments);
    for (const entry of seeded.refundEntries) {
      await repo.appendLedgerEntry(entry);
    }
    await refundDispatchRule({
      repo,
      payments,
      notifier: new FakeNotifier(),
    })(DISPATCH_AT);
    const refundedRow = {
      status: "refunded",
      refund_reference: payments.refunds.at(-1)!.reference,
      applied_at: TOP_UP_APPLIED_AT,
    };
    expect(await topUpRow(seeded.topUpId)).toEqual(refundedRow);
    const mark = vi.spyOn(repo, "markTopUpRefunded");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    // 派发发出的三笔退款各有一条事件，每条到达两次
    for (const _ of [1, 2]) {
      for (const refund of payments.refunds) {
        await webhookRefund({
          refundId: refund.reference,
          paymentIntentId: seeded.topUpIntentId,
          amount: refund.amount,
          ledgerEntryId: refund.ledgerEntryId ?? undefined,
        });
      }
    }

    expect(mark).not.toHaveBeenCalled();
    expect(await topUpRow(seeded.topUpId)).toEqual(refundedRow);
    expect(error).not.toHaveBeenCalled();
  });

  it("退款先 succeeded、补付被标成 refunded，之后这笔退款转成 failed：补付撤回 applied——退款凭据清空、applied_at 不变、账本分录不增；同一事件重投不再动（PG，#3952）", async () => {
    const seeded = await seedPaidVariationTopUp(new FakePaymentGateway());
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const event = {
      refundId: "re_turned_failed_3952",
      paymentIntentId: seeded.topUpIntentId,
      amount: TOP_UP_TOTAL,
    };
    const appliedTopUp = await repo.getTopUp(seeded.topUpId);
    assert(appliedTopUp !== undefined);
    const ledgerCount = async () =>
      (
        await pool.query<{ n: number }>(
          "select count(*)::int as n from ledger_entries",
        )
      ).rows[0]?.n;
    const entriesBefore = await ledgerCount();

    await webhookRefund(event);
    expect(await topUpRow(seeded.topUpId)).toEqual({
      status: "refunded",
      refund_reference: "re_turned_failed_3952",
      applied_at: TOP_UP_APPLIED_AT,
    });

    const failed = {
      ...event,
      status: "failed" as const,
      at: new Date("2026-01-05T09:50:00.000Z"),
    };
    await webhookRefund(failed);
    // Stripe 对 failed 事件的重投
    await webhookRefund(failed);

    // 整行回到标记之前，只有 updated_at 是撤回的时间；退款凭据的键已消失
    expect(await repo.getTopUp(seeded.topUpId)).toEqual({
      ...appliedTopUp,
      updatedAt: expect.any(Date),
    });
    expect(await ledgerCount()).toBe(entriesBefore);
    // 只有首次转失败的告警（重投不再告警），撤回自己不打日志
    expect(error.mock.calls.map((args) => String(args[0]))).toEqual([
      `[ops-alert] refund-failed refundId=re_turned_failed_3952 paymentIntentId=${seeded.topUpIntentId} origin=external`,
    ]);
  });

  // #3981 打回：作废重派后新派那笔同步成功、事件还没落库（part 的网关
  // 状态为空）。撤回只认 pending / requires_action 是在途，没有事件的
  // part 按已到账计——不然 Stripe 重投旧那笔的 failed 事件时会把派发刚
  // 标的 refunded 错撤回 applied，之后放弃时多退。旧那笔作废后
  // gateway_refund_parts 不再返回它，靠的是真实 SQL
  it("作废重派后新派那笔同步成功、事件还没落库：Stripe 重投旧那笔的 failed 事件时补付保持 refunded、退款凭据还是重派那笔，不撤回；新派那笔真的失败才撤回（PG，#3981 打回）", async () => {
    const payments = new FakePaymentGateway();
    const seeded = await seedPaidVariationTopUp(payments);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const rule = refundDispatchRule({
      repo,
      payments,
      notifier: new FakeNotifier(),
    });
    for (const entry of seeded.refundEntries) {
      await repo.appendLedgerEntry(entry);
    }
    /** 这张单未作废的 part：[金额, 网关状态]，金额从大到小；没有事件行时状态为空。 */
    const partStates = async () =>
      (await repo.listGatewayRefundParts([seeded.job.id]))
        .sort((a, b) => b.amount - a.amount)
        .map((part) => [part.amount, part.gatewayStatus] as const);
    /** 网关上这笔退款的平台事件（带分录 id，即 origin 为 platform）。 */
    const platformEvent = (
      refund: (typeof payments)["refunds"][number],
      status: GatewayRefundStatus,
      at: Date,
    ) =>
      webhookRefund({
        refundId: refund.reference,
        paymentIntentId: seeded.topUpIntentId,
        amount: refund.amount,
        status,
        ledgerEntryId: refund.ledgerEntryId ?? undefined,
        at,
      });

    // 第一轮：三条分录（1_500 + 80 + 30）都从补付同步退出去，派发当场
    // 标 refunded，凭据是退满那一笔
    await rule(DISPATCH_AT);
    const [first] = payments.refunds;
    const completing = payments.refunds.at(-1)!.reference;
    expect(await topUpRow(seeded.topUpId)).toEqual({
      status: "refunded",
      refund_reference: completing,
      applied_at: TOP_UP_APPLIED_AT,
    });

    // Stripe 的 refund.created（succeeded）逐笔到了：三笔都有事件，补付不变
    for (const refund of payments.refunds) {
      await platformEvent(refund, "succeeded", EVENT_AT);
    }
    expect(await partStates()).toEqual([
      [1_500, "succeeded"],
      [80, "succeeded"],
      [30, "succeeded"],
    ]);

    // 1_500 那笔在网关上失败、webhook 收到 failed：已确认的已退不够实收，
    // 撤回 applied（这一步是对的）
    await platformEvent(
      first!,
      "failed",
      new Date("2026-01-05T09:50:00.000Z"),
    );
    expect(await topUpRow(seeded.topUpId)).toEqual(appliedRow);
    // 钱在网关侧回到 PaymentIntent 上，重派的 1_500 才退得出去
    payments.failRefund(first!.reference);

    // 满 24 小时后 Operator 作废 1_500 那笔，下一轮重派：网关同步成功，
    // 新 part 落库、事件还没到（状态为空）；派发当场再标 refunded，凭据
    // 是重派的那笔。作废记在派发给 1_500 那笔的分录上（分录的 id 是落库
    // 时才有的，取派发传给网关的那个）
    const firstEntryId = first!.ledgerEntryId;
    assert(firstEntryId !== null);
    expect(
      await repo.voidGatewayRefund({
        ledgerEntryId: firstEntryId,
        refundId: first!.reference,
        operatorId: "op-finance",
        reason: "Refund failed on Stripe",
        at: new Date("2026-01-06T09:50:00.000Z"),
      }),
    ).toBe(true);
    payments.expireIdempotencyKeys();
    await rule(new Date("2026-01-06T10:30:00.000Z"));
    const reissued = payments.refunds.at(-1)!;
    expect(reissued).toMatchObject({
      paymentIntentId: seeded.topUpIntentId,
      amount: 1_500,
    });
    expect(reissued.reference).not.toBe(first!.reference);
    expect(await partStates()).toEqual([
      [1_500, undefined],
      [80, "succeeded"],
      [30, "succeeded"],
    ]);
    const refundedByRedispatch = {
      status: "refunded",
      refund_reference: reissued.reference,
      applied_at: TOP_UP_APPLIED_AT,
    };
    expect(await topUpRow(seeded.topUpId)).toEqual(refundedByRedispatch);

    // Stripe 重投旧那笔的 failed 事件：新 part 没有事件，按已到账计——
    // 已确认的仍够实收，不撤回
    const revert = vi.spyOn(repo, "revertTopUpRefund");
    await platformEvent(
      first!,
      "failed",
      new Date("2026-01-06T10:40:00.000Z"),
    );
    expect(revert).not.toHaveBeenCalled();
    expect(await topUpRow(seeded.topUpId)).toEqual(refundedByRedispatch);

    // 对照：重派那笔后来在网关上真的失败、failed 事件到了——这时才撤回
    await platformEvent(
      reissued,
      "failed",
      new Date("2026-01-06T10:50:00.000Z"),
    );
    expect(revert.mock.calls).toEqual([[seeded.topUpId]]);
    expect(await topUpRow(seeded.topUpId)).toEqual(appliedRow);
  });
});

// runbook「补付已退满但仍是 applied」（#3782）的预检 / 修复 / 回滚 SQL：
// 从 docs/runbook.md 原样读出来执行（#3952 加固：普通备份表、UPDATE …
// RETURNING 记下实际改到的行、口径同 settledTopUpRefund）。存量按 #3782
// 之前的路径造：事件只落库、不标。
describePg("runbook「补付已退满但仍是 applied」的预检 / 修复 / 回滚 SQL（#3782、#3952）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  const { seedPaidVariationTopUp, topUpRow, appliedRow } =
    topUpRefundFixtures(() => ({ pool, repo }));
  // 备份表是普通表：不随会话消失，每条用例前后都清掉，不留到别的用例
  const FIX_TABLE = "top_ups_refunded_fix_3782";
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 5, 9, minute));
  /** 一条退款事件的业务字段。 */
  type RefundEvent = {
    refundId: string;
    paymentIntentId: string;
    amount: number;
    status: GatewayRefundStatus;
    /** 带了记为 platform（派发发出、metadata 带分录 id 的退款）。 */
    ledgerEntryId?: string;
  };
  /** 预检结果（也是修复名单）的一行。 */
  type ListRow = {
    id: string;
    job_id: string;
    payment_intent_id: string;
    charged: number;
    refunded: number;
    no_event_refunded: number;
    refund_reference: string | null;
    updated_at: Date;
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
    await dropFixTable(pool);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await pool.end();
  });

  /** 小节里的四个 ```sql 代码块：预检、修复、回滚、删备份表。 */
  function runbookSql(): {
    precheckSql: string;
    fixSql: string;
    rollbackSql: string;
    dropSql: string;
  } {
    const runbook = readFileSync(
      new URL("../../docs/runbook.md", import.meta.url),
      "utf8",
    );
    const heading = "### 补付已退满但仍是 applied（UAT 存量修复，#3782）";
    // 小节在：标题找得到
    const start = runbook.indexOf(heading);
    expect(start).toBeGreaterThanOrEqual(0);
    const rest = runbook.slice(start + heading.length);
    const nextHeading = rest.search(/\n#{2,3} /);
    const section = nextHeading === -1 ? rest : rest.slice(0, nextHeading);
    const blocks = [...section.matchAll(/```sql\n([\s\S]*?)```/g)].map(
      (match) => match[1],
    );
    expect(blocks).toHaveLength(4);
    // 语句之间不留多余的空语句（#3952：原来是 ORDER BY t.id;;）
    for (const sql of blocks) {
      expect(sql).not.toContain(";;");
    }
    return {
      precheckSql: blocks[0] ?? "",
      fixSql: blocks[1] ?? "",
      rollbackSql: blocks[2] ?? "",
      dropSql: blocks[3] ?? "",
    };
  }

  /** top_ups 这一行的状态、退款凭据、生效时间、更新时间。 */
  async function rowWithUpdatedAt(topUpId: string) {
    const result = await pool.query<{
      status: string;
      refund_reference: string | null;
      applied_at: Date;
      updated_at: Date;
    }>(
      "select status, refund_reference, applied_at, updated_at from top_ups where id = $1",
      [topUpId],
    );
    expect(result.rows).toHaveLength(1);
    return result.rows[0];
  }

  /** #3782 之前的 webhook 路径：事件只落库，不标补付。 */
  const recordOnly = (at: Date, event: RefundEvent) =>
    recordGatewayRefundEvent({ repo }, { ...event, at });
  /** 现在的 webhook 路径：落库之外，退满的标 refunded、不再退满的撤回。 */
  const webhook = (at: Date, event: RefundEvent) =>
    recordGatewayRefundEvent({ repo, topUps: repo }, { ...event, at });

  async function dropFixTable(db: Pick<Pool, "query">): Promise<void> {
    await db.query(`DROP TABLE IF EXISTS ${FIX_TABLE}`);
  }

  async function fixTableExists(db: Pick<Pool, "query">): Promise<boolean> {
    const result = await db.query<{ present: boolean }>(
      "select to_regclass($1) is not null as present",
      [FIX_TABLE],
    );
    return result.rows[0]?.present === true;
  }

  /** 备份表里的名单（含 fixed 标记），按 id 排序。 */
  async function fixTableRows(db: Pick<Pool, "query">) {
    const result = await db.query<ListRow & { fixed: boolean }>(
      `select id, job_id, payment_intent_id, charged, refunded, no_event_refunded, refund_reference, updated_at, fixed from ${FIX_TABLE} order by id`,
    );
    return result.rows;
  }

  /** 备份表里修复实际改到的行（回滚只还原这些）。 */
  async function fixedIds(db: Pick<Pool, "query">): Promise<string[]> {
    const result = await db.query<{ id: string }>(
      `select id from ${FIX_TABLE} where fixed order by id`,
    );
    return result.rows.map((row) => row.id);
  }

  it("备份表是普通表（换个连接也看得到，已存在时重跑修复整个事务回滚）；修复只改名单里仍是 applied 的行、实际改到的记成 fixed；回滚只还原 fixed 的行（含原 updated_at），不动被代码标掉的、也不动修复之后又被代码改过退款凭据的；最后 DROP 备份表（#3782 验收标准 2、#3952 验收标准 3）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // 第一张存量：退满但没标，两笔网关外退款 610 + 1_000 = 1_610
    const backlog = await seedPaidVariationTopUp(
      new FakePaymentGateway(),
      "worker-1",
    );
    await recordOnly(at(0), {
      refundId: "re_manual_old_3782",
      paymentIntentId: backlog.topUpIntentId,
      amount: 610,
      status: "succeeded",
    });
    await recordOnly(at(5), {
      refundId: "re_manual_new_3782",
      paymentIntentId: backlog.topUpIntentId,
      amount: 1_000,
      status: "succeeded",
    });
    // 第二张存量：名单存进备份表之后、改之前，Stripe 重投了那条 succeeded
    // 事件、被 webhook 标掉了。退款凭据和名单里算出来的是同一个退款号
    const markedByCode = await seedPaidVariationTopUp(
      new FakePaymentGateway(),
      "worker-4",
    );
    const single = {
      refundId: "re_manual_single_3782",
      paymentIntentId: markedByCode.topUpIntentId,
      amount: TOP_UP_TOTAL,
    };
    await recordOnly(at(0), { ...single, status: "succeeded" });
    // 第三张存量：修复改到之后，那笔退款才在网关失败
    const reDispatched = await seedPaidVariationTopUp(
      new FakePaymentGateway(),
      "worker-5",
    );
    const first = {
      refundId: "re_manual_first_3782",
      paymentIntentId: reDispatched.topUpIntentId,
      amount: TOP_UP_TOTAL,
    };
    await recordOnly(at(0), { ...first, status: "succeeded" });

    const { precheckSql, fixSql, rollbackSql, dropSql } = runbookSql();
    const client = await pool.connect();
    try {
      const precheck = (await client.query<ListRow>(precheckSql)).rows;
      // 名单正好是三张存量单
      expect(precheck.map((row) => row.id).sort()).toEqual(
        [backlog.topUpId, markedByCode.topUpId, reDispatched.topUpId].sort(),
      );
      expect(precheck.find((row) => row.id === backlog.topUpId)).toEqual({
        id: backlog.topUpId,
        job_id: backlog.job.id,
        payment_intent_id: backlog.topUpIntentId,
        charged: TOP_UP_TOTAL,
        refunded: TOP_UP_TOTAL,
        no_event_refunded: 0,
        // 两笔里最新一条 succeeded 的
        refund_reference: "re_manual_new_3782",
        updated_at: expect.any(Date),
      });
      expect(
        precheck.find((row) => row.id === reDispatched.topUpId),
      ).toMatchObject({
        charged: TOP_UP_TOTAL,
        refunded: TOP_UP_TOTAL,
        no_event_refunded: 0,
        refund_reference: "re_manual_first_3782",
      });
      const rowBefore = await rowWithUpdatedAt(backlog.topUpId);
      // 修复 SQL 在「名单已存进备份表、还没改」处切开
      const splitAt = fixSql.indexOf("WITH changed AS (");
      expect(splitAt).toBeGreaterThan(0);
      await client.query(fixSql.slice(0, splitAt));
      // 名单和预检是同一条查询：备份表里的行就是预检结果，外加 fixed 标记
      expect(await fixTableRows(client)).toEqual(
        precheck.map((row) => ({ ...row, fixed: false })),
      );
      // 改之前第二张单被代码标掉了（Stripe 重投 succeeded 事件）
      await webhook(at(40), { ...single, status: "succeeded" });
      const codeMarkedRow = {
        status: "refunded",
        refund_reference: "re_manual_single_3782",
        applied_at: TOP_UP_APPLIED_AT,
      };

      await client.query(fixSql.slice(splitAt));

      // 备份表是普通表：提交之后换个连接（断线重连之后）也看得到，
      // 回滚不依赖原来那个会话
      expect(await fixTableExists(pool)).toBe(true);

      expect(await topUpRow(backlog.topUpId)).toEqual({
        status: "refunded",
        refund_reference: "re_manual_new_3782",
        applied_at: TOP_UP_APPLIED_AT,
      });
      // 修复确实动了 updated_at，回滚恢复它才有意义
      expect(
        (await rowWithUpdatedAt(backlog.topUpId)).updated_at.getTime(),
      ).toBeGreaterThan(
        rowBefore.updated_at.getTime(),
      );
      expect(await topUpRow(markedByCode.topUpId)).toEqual(codeMarkedRow);
      // 实际改到的只有另外两张：被代码标掉的那张不在其中
      expect((await fixedIds(client)).sort()).toEqual(
        [backlog.topUpId, reDispatched.topUpId].sort(),
      );

      // 修复之后第三张单又被代码动了：那笔退款在网关失败，webhook 撤回
      await webhook(at(45), { ...first, status: "failed" });
      expect(await topUpRow(reDispatched.topUpId)).toEqual(appliedRow);
      // 重新派发成功：代码重新标上，退款凭据是新那笔的
      expect(
        await repo.markTopUpRefunded(
          reDispatched.topUpId,
          "re_manual_newer_3782",
        ),
      ).toBe(true);
      const reMarkedRow = {
        status: "refunded",
        refund_reference: "re_manual_newer_3782",
        applied_at: TOP_UP_APPLIED_AT,
      };

      await client.query(rollbackSql);

      expect(await rowWithUpdatedAt(backlog.topUpId)).toEqual(rowBefore);
      // 被代码标掉的、修复之后又被代码改过的都不碰
      expect(await topUpRow(markedByCode.topUpId)).toEqual(codeMarkedRow);
      expect(await topUpRow(reDispatched.topUpId)).toEqual(reMarkedRow);
      // 回滚之后第一张单回到了待修名单；另两张已被代码标掉，不再列
      expect(
        (await client.query<ListRow>(precheckSql)).rows.map((row) => row.id),
      ).toEqual([backlog.topUpId]);
      // 回滚之后备份表还在：回滚之后才轮到删它。还没删时重跑修复，
      // CREATE TABLE 报错、整个事务回滚，什么都不改
      expect(await fixTableExists(client)).toBe(true);
      await expect(client.query(fixSql)).rejects.toThrow(/already exists/);
      await client.query("ROLLBACK");
      expect(await rowWithUpdatedAt(backlog.topUpId)).toEqual(rowBefore);
      expect(await topUpRow(markedByCode.topUpId)).toEqual(codeMarkedRow);
      expect(await topUpRow(reDispatched.topUpId)).toEqual(reMarkedRow);

      await client.query(dropSql);

      expect(await fixTableExists(client)).toBe(false);
    } finally {
      // 断言失败时事务可能还开着：先回滚再清表
      await client.query("ROLLBACK");
      await dropFixTable(client);
      client.release();
    }
  });

  it("预检口径同 settledTopUpRefund：只退一部分的、靠没登记的平台退款事件凑数的、登记过的网关外退款（落库记录和事件是同一笔，只算一次）、failed / canceled 的退款、没生效的补付都不列；修复也不动这些行（#3782 验收标准 2、#3952）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // 对照组：退满但没标的存量，预检修的就是这种
    const backlog = await seedPaidVariationTopUp(
      new FakePaymentGateway(),
      "worker-1",
    );
    await recordOnly(at(0), {
      refundId: "re_manual_single_3782",
      paymentIntentId: backlog.topUpIntentId,
      amount: TOP_UP_TOTAL,
      status: "succeeded",
    });
    // 只退了一部分（1_000，实收 1_610）
    const partial = await seedPaidVariationTopUp(
      new FakePaymentGateway(),
      "worker-2",
    );
    await recordOnly(at(0), {
      refundId: "re_partial_3782",
      paymentIntentId: partial.topUpIntentId,
      amount: 1_000,
      status: "succeeded",
    });
    // 同一笔 PI 上还有一条没落 part 的平台退款事件（610）：代码口径不认
    // 没登记的平台退款，合起来仍不到 1_610
    await recordOnly(at(2), {
      refundId: "re_platform_3782",
      paymentIntentId: partial.topUpIntentId,
      amount: 610,
      status: "succeeded",
      ledgerEntryId: "le_unrecorded_3782",
    });
    // 登记过的网关外退款（1_000）：落库记录和它的 succeeded 事件是同一
    // 笔退款，只算一次；算两次就是 2_000，会被错列
    const registered = await seedPaidVariationTopUp(
      new FakePaymentGateway(),
      "worker-6",
    );
    const [registeredEntry] = registered.refundEntries;
    assert(registeredEntry !== undefined);
    await repo.recordGatewayRefund({
      ledgerEntryId: (await repo.appendLedgerEntry(registeredEntry)).id,
      jobId: registered.job.id,
      paymentIntentId: registered.topUpIntentId,
      amount: 1_000,
      reference: "re_registered_3782",
      createdAt: at(1),
    });
    await recordOnly(at(2), {
      refundId: "re_registered_3782",
      paymentIntentId: registered.topUpIntentId,
      amount: 1_000,
      status: "succeeded",
    });
    expect(
      (await repo.listGatewayRefundOutcomes([registered.job.id])).refunds,
    ).toMatchObject([
      {
        reference: "re_registered_3782",
        amount: 1_000,
        gatewayStatus: "succeeded",
      },
    ]);
    // 没生效的补付（pending）上退满了：由发起方处理，不在这里修
    const pendingTopUp = await repo.savePendingTopUp({
      jobId: partial.job.id,
      kind: "price_change",
      newPrice: 15_000,
      amount: 1_500,
      fee: 80,
      paymentFee: 30,
    });
    await repo.setTopUpPaymentIntent(pendingTopUp.id, "pi_pending_3782");
    await recordOnly(at(0), {
      refundId: "re_pending_3782",
      paymentIntentId: "pi_pending_3782",
      amount: TOP_UP_TOTAL,
      status: "succeeded",
    });
    // 派发时落了 part、之后三笔退款两笔 failed、一笔 canceled 的存量：
    // 合起来虽是 1_610，一分都不计入已退
    const failedGateway = new FakePaymentGateway();
    const failedRefund = await seedPaidVariationTopUp(
      failedGateway,
      "worker-3",
    );
    // 按 #3781 之前的行为造——派发不标（把标记挡掉）
    for (const entry of failedRefund.refundEntries) {
      await repo.appendLedgerEntry(entry);
    }
    const mark = vi
      .spyOn(repo, "markTopUpRefunded")
      .mockResolvedValue(false);
    await refundDispatchRule({
      repo,
      payments: failedGateway,
      notifier: new FakeNotifier(),
    })(at(30));
    mark.mockRestore();
    expect(await topUpRow(failedRefund.topUpId)).toEqual(appliedRow);
    expect(failedGateway.refunds).toHaveLength(3);
    for (const [index, refund] of failedGateway.refunds.entries()) {
      await recordOnly(at(35), {
        refundId: refund.reference,
        paymentIntentId: failedRefund.topUpIntentId,
        amount: refund.amount,
        status: index === 2 ? "canceled" : "failed",
      });
    }

    const { precheckSql, fixSql } = runbookSql();
    const client = await pool.connect();
    try {
      const precheck = (await client.query<ListRow>(precheckSql)).rows;
      // 只列对照组那一行
      expect(precheck.map((row) => row.id)).toEqual([backlog.topUpId]);

      await client.query(fixSql);

      expect(await topUpRow(backlog.topUpId)).toEqual({
        status: "refunded",
        refund_reference: "re_manual_single_3782",
        applied_at: TOP_UP_APPLIED_AT,
      });
      for (const untouched of [partial, registered, failedRefund]) {
        expect(await topUpRow(untouched.topUpId)).toEqual(appliedRow);
      }
      expect(await topUpRow(pendingTopUp.id)).toMatchObject({
        status: "pending",
      });
      expect(await fixedIds(client)).toEqual([backlog.topUpId]);
    } finally {
      await client.query("ROLLBACK");
      await dropFixTable(client);
      client.release();
    }
  });

  /**
   * 按「派发落了三条 part（#3781 之前的行为：不标）」造存量，返回每条
   * part 的退款号、分录 id 和金额。三条里最新的（按 created_at）退款号
   * 字典序最小：只按退款号排序会取错。
   */
  async function seedPartsWithoutEvents(
    seeded: Awaited<ReturnType<typeof seedPaidVariationTopUp>>,
  ) {
    const parts = [
      { reference: "re_noevent_c_3952", createdAt: at(0) },
      { reference: "re_noevent_b_3952", createdAt: at(5) },
      { reference: "re_noevent_a_3952", createdAt: at(10) },
    ];
    const stored: {
      reference: string;
      ledgerEntryId: string;
      amount: number;
    }[] = [];
    for (const [index, entry] of seeded.refundEntries.entries()) {
      const part = parts[index];
      assert(part !== undefined);
      const record = {
        reference: part.reference,
        ledgerEntryId: (await repo.appendLedgerEntry(entry)).id,
        amount: entry.amount,
      };
      stored.push(record);
      await repo.recordGatewayRefundPart({
        ledgerEntryId: record.ledgerEntryId,
        jobId: seeded.job.id,
        paymentIntentId: seeded.topUpIntentId,
        amount: record.amount,
        reference: record.reference,
        createdAt: part.createdAt,
      });
    }
    return stored;
  }

  it("没有网关事件的未作废 part 退满时照样列出（兜底 #3981 口径收紧后漏标的存量）：refund_reference 取这些 part 里最新一条的退款号、no_event_refunded 标出要人到 Stripe 核对的金额；修复照名单标、退款凭据是 part 的退款号（#3952）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const seeded = await seedPaidVariationTopUp(
      new FakePaymentGateway(),
      "worker-1",
    );
    const parts = await seedPartsWithoutEvents(seeded);
    // 前提：三条 part 都没作废、都在补付的 PI 上，库里一条退款事件都没有
    expect(
      (await repo.listGatewayRefundParts([seeded.job.id])).map((part) => [
        part.paymentIntentId,
        part.amount,
        part.gatewayStatus,
      ]),
    ).toEqual(
      parts.map((part) => [seeded.topUpIntentId, part.amount, undefined]),
    );
    expect(
      (await pool.query("select count(*)::int as n from gateway_refund_events"))
        .rows[0]?.n,
    ).toBe(0);

    const { precheckSql, fixSql } = runbookSql();
    const client = await pool.connect();
    try {
      const precheck = (await client.query<ListRow>(precheckSql)).rows;
      expect(precheck).toEqual([
        {
          id: seeded.topUpId,
          job_id: seeded.job.id,
          payment_intent_id: seeded.topUpIntentId,
          charged: TOP_UP_TOTAL,
          refunded: TOP_UP_TOTAL,
          // 已退的金额全部没有网关事件佐证：执行前要人到 Stripe 核对
          no_event_refunded: TOP_UP_TOTAL,
          refund_reference: "re_noevent_a_3952",
          updated_at: expect.any(Date),
        },
      ]);

      await client.query(fixSql);

      expect(await topUpRow(seeded.topUpId)).toEqual({
        status: "refunded",
        refund_reference: "re_noevent_a_3952",
        applied_at: TOP_UP_APPLIED_AT,
      });
      expect(await fixedIds(client)).toEqual([seeded.topUpId]);
    } finally {
      await client.query("ROLLBACK");
      await dropFixTable(client);
      client.release();
    }
  });

  it("没有网关事件的 part 和有事件的 part 混在同一笔 PI 上：合计照样算退满，no_event_refunded 只标出没有事件的那部分，退款号取有事件的那笔（#3952）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const seeded = await seedPaidVariationTopUp(
      new FakePaymentGateway(),
      "worker-1",
    );
    const parts = await seedPartsWithoutEvents(seeded);
    // 最旧的那条 part（追加金额）的 succeeded 事件到了，另外两条还没到
    const [eventBacked, ...withoutEvent] = parts;
    assert(eventBacked !== undefined);
    await recordOnly(at(12), {
      refundId: eventBacked.reference,
      paymentIntentId: seeded.topUpIntentId,
      amount: eventBacked.amount,
      status: "succeeded",
      ledgerEntryId: eventBacked.ledgerEntryId,
    });
    const withoutEventTotal = withoutEvent.reduce(
      (sum, part) => sum + part.amount,
      0,
    );
    // 前提：确实是一部分有事件、一部分没有
    expect(withoutEventTotal).toBeGreaterThan(0);
    expect(withoutEventTotal).toBeLessThan(TOP_UP_TOTAL);

    const { precheckSql } = runbookSql();
    const client = await pool.connect();
    try {
      expect((await client.query<ListRow>(precheckSql)).rows).toEqual([
        {
          id: seeded.topUpId,
          job_id: seeded.job.id,
          payment_intent_id: seeded.topUpIntentId,
          charged: TOP_UP_TOTAL,
          refunded: TOP_UP_TOTAL,
          no_event_refunded: withoutEventTotal,
          refund_reference: eventBacked.reference,
          updated_at: expect.any(Date),
        },
      ]);
    } finally {
      client.release();
    }
  });

  it.each(["pending", "requires_action"] as const)("这笔 PI 上已确认的已经退满，另有一笔网关外退款还是 %s：不列（同代码口径，有在途的不标）；它确认成功之后再列，退款号是它（#3952）", async (status) => {
    const seeded = await seedPaidVariationTopUp(
      new FakePaymentGateway(),
      "worker-1",
    );
    await recordOnly(at(0), {
      refundId: "re_settled_3952",
      paymentIntentId: seeded.topUpIntentId,
      amount: TOP_UP_TOTAL,
      status: "succeeded",
    });
    const inFlight = {
      refundId: `re_${status}_3952`,
      paymentIntentId: seeded.topUpIntentId,
      amount: 100,
    };
    await recordOnly(at(5), { ...inFlight, status });

    const { precheckSql, fixSql } = runbookSql();
    const client = await pool.connect();
    try {
      expect((await client.query(precheckSql)).rows).toEqual([]);
      // 照名单修复：名单是空的，补付不动、备份表里也没有行
      await client.query(fixSql);
      expect(await topUpRow(seeded.topUpId)).toEqual(appliedRow);
      expect(await fixTableRows(client)).toEqual([]);

      // 在途的那笔确认成功（同一个退款号，状态改掉）
      await recordOnly(at(10), { ...inFlight, status: "succeeded" });
      expect(
        (await client.query<ListRow>(precheckSql)).rows,
      ).toMatchObject([
        {
          id: seeded.topUpId,
          refunded: TOP_UP_TOTAL + 100,
          no_event_refunded: 0,
          refund_reference: `re_${status}_3952`,
        },
      ]);
    } finally {
      await client.query("ROLLBACK");
      await dropFixTable(client);
      client.release();
    }
  });

  it("落库记录的最新状态还是 pending 的 PI 不列（在途的金额不计，这笔补付也不列）：确认成功之后再列，退款号取最新一条 succeeded 事件的（#3952）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const seeded = await seedPaidVariationTopUp(
      new FakePaymentGateway(),
      "worker-1",
    );
    // 网关外已确认的 1_610：不算在途的那些时已经退满
    await recordOnly(at(0), {
      refundId: "re_settled_3952",
      paymentIntentId: seeded.topUpIntentId,
      amount: TOP_UP_TOTAL,
      status: "succeeded",
    });
    // 派发落了三条 part（#3781 之前的行为：不标），网关对这三笔都回 pending
    const references = [
      "re_part_pending_1_3952",
      "re_part_pending_2_3952",
      "re_part_pending_3_3952",
    ];
    // 三笔派发出的退款：退款号和对应分录的 id
    const dispatched: {
      reference: string;
      ledgerEntryId: string;
      amount: number;
    }[] = [];
    for (const [index, entry] of seeded.refundEntries.entries()) {
      const stored = await repo.appendLedgerEntry(entry);
      const reference = references[index];
      assert(reference !== undefined);
      await repo.recordGatewayRefundPart({
        ledgerEntryId: stored.id,
        jobId: seeded.job.id,
        paymentIntentId: seeded.topUpIntentId,
        amount: entry.amount,
        reference,
        createdAt: at(2),
      });
      await recordOnly(at(3), {
        refundId: reference,
        paymentIntentId: seeded.topUpIntentId,
        amount: entry.amount,
        status: "pending",
        ledgerEntryId: stored.id,
      });
      dispatched.push({
        reference,
        ledgerEntryId: stored.id,
        amount: entry.amount,
      });
    }

    const { precheckSql, fixSql } = runbookSql();
    const client = await pool.connect();
    try {
      expect((await client.query(precheckSql)).rows).toEqual([]);
      // 照名单修复：名单是空的，补付不动、备份表里也没有行
      await client.query(fixSql);
      expect(await topUpRow(seeded.topUpId)).toEqual(appliedRow);
      expect(await fixTableRows(client)).toEqual([]);

      // 在途的三笔都确认成功
      for (const [index, refund] of dispatched.entries()) {
        await recordOnly(at(10 + index), {
          refundId: refund.reference,
          paymentIntentId: seeded.topUpIntentId,
          amount: refund.amount,
          status: "succeeded",
          ledgerEntryId: refund.ledgerEntryId,
        });
      }
      expect(
        (await client.query<ListRow>(precheckSql)).rows,
      ).toMatchObject([
        {
          id: seeded.topUpId,
          refunded: TOP_UP_TOTAL * 2,
          no_event_refunded: 0,
          refund_reference: "re_part_pending_3_3952",
        },
      ]);
    } finally {
      await client.query("ROLLBACK");
      await dropFixTable(client);
      client.release();
    }
  });
});

// Job 进入可抢状态（open）时的 NOTIFY（#1107 拆 1/3）：另开一条
// LISTEN 连接收集 job_opened，断言提交之后才投递、payload 是 jobId。
// 负面用例都在同一窗口里补一个正面事件（收到另一张 Job 的通知），
// 证明监听在场——「没收到」不是 LISTEN 没挂上导致的空过。
describePg("Job 进入 open 时 NOTIFY（#1107）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  function secureEntries(jobId: string): NewLedgerEntry[] {
    const at = new Date("2026-01-03T08:00:00.000Z");
    return [
      {
        at,
        from: "REQUESTER:requester-1",
        to: `SECURED:${jobId}`,
        amount: 10_000,
        jobId,
        memo: "Secure Job price",
      },
      {
        at,
        from: "REQUESTER:requester-1",
        to: "FEE",
        amount: 530,
        jobId,
        memo: "Service Fee",
      },
    ];
  }

  /** 另开一条连接 LISTEN job_opened，返回收集到的 jobId 列表。必须挂
   * on("error")：不挂的话连接错误变成未处理事件，会让进程退出。 */
  async function startListening(): Promise<{
    jobIds: string[];
    stop: () => Promise<void>;
  }> {
    const client = new Client({ connectionString: pgTestUrl() });
    const jobIds: string[] = [];
    client.on("error", () => {});
    await client.connect();
    await client.query(`LISTEN ${JOB_OPENED_CHANNEL}`);
    client.on("notification", (message) => {
      if (message.channel === JOB_OPENED_CHANNEL) {
        jobIds.push(message.payload ?? "");
      }
    });
    return { jobIds, stop: () => client.end() };
  }

  it("settleJobPayment(succeeded) 提交后发 NOTIFY，payload 是 jobId", async () => {
    const listener = await startListening();
    try {
      const job = await repo.saveJobAwaitingPayment(openJob("付款成功通知"), {
        price: 10_000,
        fee: 530,
      });
      expect(
        await repo.settleJobPayment(job.id, "succeeded", secureEntries(job.id)),
      ).toBe(true);
      await vi.waitFor(() => expect(listener.jobIds).toEqual([job.id]));
    } finally {
      await listener.stop();
    }
  });

  it("settleJobPayment(failed) 落成 paymentFailed，不发 NOTIFY", async () => {
    const listener = await startListening();
    try {
      const failedJob = await repo.saveJobAwaitingPayment(
        openJob("付款失败不通知"),
        { price: 10_000, fee: 530 },
      );
      expect(await repo.settleJobPayment(failedJob.id, "failed", [])).toBe(
        true,
      );
      expect((await repo.getJob(failedJob.id))?.status).toBe("paymentFailed");

      // 同一窗口的正面事件照常到达：监听在场，failed 确实没发
      const okJob = await repo.saveJobAwaitingPayment(openJob("付款成功对照"), {
        price: 10_000,
        fee: 530,
      });
      await repo.settleJobPayment(
        okJob.id,
        "succeeded",
        secureEntries(okJob.id),
      );
      await vi.waitFor(() => expect(listener.jobIds).toEqual([okJob.id]));
      expect(listener.jobIds).not.toContain(failedJob.id);
    } finally {
      await listener.stop();
    }
  });

  it("#517 记账失败整个事务回滚：收不到 NOTIFY，提交成功的重试只发一条", async () => {
    const listener = await startListening();
    try {
      const job = await repo.saveJobAwaitingPayment(openJob("回滚不通知"), {
        price: 10_000,
        fee: 530,
      });
      // amount 超出 bigint：INSERT 在事务内真实失败，UPDATE 一起回滚
      await expect(
        repo.settleJobPayment(job.id, "succeeded", [
          { ...secureEntries(job.id)[0], amount: 10_000_000_000_000_000_000 },
        ]),
      ).rejects.toThrow(/ledger_entries/);
      expect((await repo.getJob(job.id))?.status).toBe("pendingPayment");

      // 重试成功：只有这一次（提交之后）的通知
      expect(
        await repo.settleJobPayment(job.id, "succeeded", secureEntries(job.id)),
      ).toBe(true);
      await vi.waitFor(() => expect(listener.jobIds).toEqual([job.id]));
    } finally {
      await listener.stop();
    }
  });

  it("webhook 乱序恢复 recoverFailedJobPayment 成功后发 NOTIFY", async () => {
    const listener = await startListening();
    try {
      const job = await repo.saveJobAwaitingPayment(openJob("乱序恢复通知"), {
        price: 10_000,
        fee: 530,
      });
      await repo.setJobPaymentIntent(job.id, "pi_notify_recover");
      expect(await repo.settleJobPayment(job.id, "failed", [])).toBe(true);
      expect(
        await repo.recoverFailedJobPayment(
          job.id,
          "pi_notify_recover",
          secureEntries(job.id),
        ),
      ).toBe(true);
      expect((await repo.getJob(job.id))?.status).toBe("open");
      await vi.waitFor(() => expect(listener.jobIds).toEqual([job.id]));
    } finally {
      await listener.stop();
    }
  });

  it("开工前放弃、Job 回到 open 时发 NOTIFY（推送规则不再推的单也要这条）", async () => {
    const listener = await startListening();
    try {
      const job = await repo.saveJob(openJob("放弃回到 open 通知"));
      const claimed = await repo.claimJob(job.id, "worker-1", GRAB_AT);
      assert(claimed !== undefined);
      const moved = await repo.transitionAssignmentAndJobWithEntries(
        { ...claimed, status: "withdrawn", abandonedAt: GRAB_AT },
        {
          status: "grabbed",
          rejections: 0,
          variations: 0,
          variationPending: false,
          disputed: false,
        },
        "open",
        [],
      );
      expect(moved?.status).toBe("withdrawn");
      expect((await repo.getJob(job.id))?.status).toBe("open");
      // 两条都是 job.id：#2191 起 Grab 成功也发一条，回到 open 再发一条
      await vi.waitFor(() => expect(listener.jobIds).toEqual([job.id, job.id]));
    } finally {
      await listener.stop();
    }
  });

  it("放弃后 Job 转 expired / cancelled 时不发 NOTIFY", async () => {
    const listener = await startListening();
    try {
      const precondition = {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      } as const;
      // 开工后放弃：Job → expired
      const expiredJob = await repo.saveJob(openJob("放弃转过期不通知"));
      const expiredClaim = await repo.claimJob(
        expiredJob.id,
        "worker-1",
        GRAB_AT,
      );
      assert(expiredClaim !== undefined);
      const expired = await repo.transitionAssignmentAndJobWithEntries(
        { ...expiredClaim, status: "withdrawn", abandonedAt: GRAB_AT },
        precondition,
        "expired",
        [],
      );
      expect(expired?.status).toBe("withdrawn");
      expect((await repo.getJob(expiredJob.id))?.status).toBe("expired");

      // 取消已 Grab 的 Job：Job → cancelled
      const cancelledJob = await repo.saveJob(openJob("取消不通知"));
      const cancelledClaim = await repo.claimJob(
        cancelledJob.id,
        "worker-2",
        GRAB_AT,
      );
      assert(cancelledClaim !== undefined);
      const cancelled = await repo.transitionAssignmentAndJobWithEntries(
        { ...cancelledClaim, status: "withdrawn" },
        precondition,
        "cancelled",
        [],
      );
      expect(cancelled?.status).toBe("withdrawn");
      expect((await repo.getJob(cancelledJob.id))?.status).toBe("cancelled");

      // 正面事件锚在同一窗口：回到 open 的转移照常通知
      const openJobRow = await repo.saveJob(openJob("放弃回到 open 对照"));
      const openClaim = await repo.claimJob(openJobRow.id, "worker-3", GRAB_AT);
      assert(openClaim !== undefined);
      await repo.transitionAssignmentAndJobWithEntries(
        { ...openClaim, status: "withdrawn", abandonedAt: GRAB_AT },
        precondition,
        "open",
        [],
      );
      // #2191 起 Grab 成功也发一条：expiredJob、cancelledJob 各自的
      // Grab 信号在列，但转 expired / cancelled 本身不发——各自只出现
      // 一次（来自 Grab），openJobRow 两条（Grab + 回到 open）
      await vi.waitFor(() =>
        expect(listener.jobIds).toEqual([
          expiredJob.id,
          cancelledJob.id,
          openJobRow.id,
          openJobRow.id,
        ]),
      );
    } finally {
      await listener.stop();
    }
  });

  it("没落成 open（重复结算 false / 恢复 false / Assignment 条件不符）都不发 NOTIFY", async () => {
    const listener = await startListening();
    try {
      // webhook 重投：第二次 settle 更新 0 行返回 false，只有第一次的通知
      const settled = await repo.saveJobAwaitingPayment(openJob("重投不重发"), {
        price: 10_000,
        fee: 530,
      });
      await repo.setJobPaymentIntent(settled.id, "pi_notify_dup");
      expect(
        await repo.settleJobPayment(
          settled.id,
          "succeeded",
          secureEntries(settled.id),
        ),
      ).toBe(true);
      await vi.waitFor(() => expect(listener.jobIds).toEqual([settled.id]));
      expect(
        await repo.settleJobPayment(
          settled.id,
          "succeeded",
          secureEntries(settled.id),
        ),
      ).toBe(false);

      // Job 已是 open（不是 paymentFailed）：恢复返回 false
      expect(
        await repo.recoverFailedJobPayment(
          settled.id,
          "pi_notify_dup",
          secureEntries(settled.id),
        ),
      ).toBe(false);

      // Assignment 前置条件不符（rejections 对不上）：整体回滚返回 undefined
      const grabbedJob = await repo.saveJob(openJob("条件不符不通知"));
      const claim = await repo.claimJob(grabbedJob.id, "worker-1", GRAB_AT);
      assert(claim !== undefined);
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...claim, status: "withdrawn", abandonedAt: GRAB_AT },
          {
            status: "grabbed",
            rejections: 1,
            variations: 0,
            variationPending: false,
            disputed: false,
          },
          "open",
          [],
        ),
      ).toBeUndefined();
      expect((await repo.getJob(grabbedJob.id))?.status).toBe("grabbed");

      // Job 已不是 grabbed（先转 expired，不发）：再转 open 时 Job 条件
      // 不符，事务内 return undefined（不走 Assignment 的哨兵错误）
      const precondition = {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      } as const;
      const expiredJob = await repo.saveJob(openJob("已过期再转不通知"));
      const expiredClaim = await repo.claimJob(
        expiredJob.id,
        "worker-2",
        GRAB_AT,
      );
      assert(expiredClaim !== undefined);
      const withdrawn = {
        ...expiredClaim,
        status: "withdrawn",
        abandonedAt: GRAB_AT,
      } as const;
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          withdrawn,
          precondition,
          "expired",
          [],
        ),
      ).toBeDefined();
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          withdrawn,
          precondition,
          "open",
          [],
        ),
      ).toBeUndefined();
      expect((await repo.getJob(expiredJob.id))?.status).toBe("expired");

      // 正面锚点：它到了，说明前面三步若发过也早该到了
      const anchor = await repo.saveJobAwaitingPayment(openJob("锚点"), {
        price: 10_000,
        fee: 530,
      });
      await repo.settleJobPayment(
        anchor.id,
        "succeeded",
        secureEntries(anchor.id),
      );
      // #2191 起 Grab 成功也发一条：grabbedJob、expiredJob 的 Grab 信号
      // 在列，但前置不符回滚与转 expired 本身不发；settled 只有一条
      //（重投 false）、anchor 是最后的正面锚点
      await vi.waitFor(() =>
        expect(listener.jobIds).toEqual([
          settled.id,
          grabbedJob.id,
          expiredJob.id,
          anchor.id,
        ]),
      );
    } finally {
      await listener.stop();
    }
  });

  it("pg_notify 失败只记日志：settle 仍返回 true、Job 照常 open", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // drizzle 的事务走从池里借出的 client，不经过 pool.query：这个
    // spy 只拦得住 notifyJobListChanged 的 pg_notify。
    const original = pool.query.bind(pool);
    const querySpy = vi.spyOn(pool, "query");
    querySpy.mockImplementation(async (text: unknown, values?: unknown[]) => {
      if (typeof text === "string" && text.includes("pg_notify")) {
        const failure = new Error("pg_notify 不可用");
        failure.name = "PgNotifyDown";
        throw failure;
      }
      return original(text as string, values as unknown[]);
    });
    try {
      const job = await repo.saveJobAwaitingPayment(openJob("通知失败照常"), {
        price: 10_000,
        fee: 530,
      });
      expect(
        await repo.settleJobPayment(job.id, "succeeded", secureEntries(job.id)),
      ).toBe(true);
      expect((await repo.getJob(job.id))?.status).toBe("open");

      // 日志只写 jobId 和错误名（完整文案 + 恰一次），pg_notify 恰好
      // 被拦一次（业务事务的 SQL 没有被这个 spy 拦下）
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        `notify job_opened failed (jobId=${job.id}): PgNotifyDown`,
      );
      const notified = querySpy.mock.calls.filter(
        (call) => typeof call[0] === "string" && call[0].includes("pg_notify"),
      );
      expect(notified).toHaveLength(1);
    } finally {
      querySpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

// 抢单列表变化的 NOTIFY（#2191，#1108 拆 1/5）：Grab、取消 / 过期
// 下架、改价（含 Top-up 涨价）也让抢单列表变化，同一个 channel、
// payload 仍是 jobId、都在事务提交后发。写失败 / 回滚、以及只写推送
// 标记这类 status 与价格都没变的写入（调度进程会自己走
// transitionOpenJobWithEntries 写标记）不发，否则调度进程被自己的
// 写入再触发一轮。
describePg("抢单列表变化的 NOTIFY（#2191）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  /** 同上面 #1107 的 describe：另开一条连接 LISTEN，收集 payload。 */
  async function startListening(): Promise<{
    jobIds: string[];
    stop: () => Promise<void>;
  }> {
    const client = new Client({ connectionString: pgTestUrl() });
    const jobIds: string[] = [];
    client.on("error", () => {});
    await client.connect();
    await client.query(`LISTEN ${JOB_OPENED_CHANNEL}`);
    client.on("notification", (message) => {
      if (message.channel === JOB_OPENED_CHANNEL) {
        jobIds.push(message.payload ?? "");
      }
    });
    return { jobIds, stop: () => client.end() };
  }

  const APPLIED_AT = new Date("2026-01-05T09:00:00.000Z");
  function topUpEntries(jobId: string): NewLedgerEntry[] {
    const at = new Date("2026-01-05T08:55:00.000Z");
    return [
      {
        at,
        from: "REQUESTER:requester-1",
        to: `SECURED:${jobId}`,
        amount: 2_000,
        jobId,
        memo: "Top-up Secured Amount",
      },
      {
        at,
        from: "REQUESTER:requester-1",
        to: "FEE",
        amount: 106,
        jobId,
        memo: "Top-up Service Fee",
      },
    ];
  }

  it("claimJob 成功（Job 被 Grab）提交后发 NOTIFY，payload 是 jobId", async () => {
    const listener = await startListening();
    try {
      const job = await repo.saveJob(openJob("Grab 通知"));
      const claimed = await repo.claimJob(job.id, "worker-1", GRAB_AT);
      expect(claimed?.status).toBe("grabbed");
      await vi.waitFor(() => expect(listener.jobIds).toEqual([job.id]));
    } finally {
      await listener.stop();
    }
  });

  it("claimJob 抢空（已被抢走）与比价失败回滚都不发 NOTIFY", async () => {
    const listener = await startListening();
    try {
      const job = await repo.saveJob(openJob("抢空不通知"));
      expect(await repo.claimJob(job.id, "worker-1", GRAB_AT)).toBeDefined();
      // 抢单冲突：条件 UPDATE 更新 0 行，返回 undefined，不写不通知
      expect(await repo.claimJob(job.id, "worker-2", GRAB_AT)).toBeUndefined();
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
      // 只有第一笔抢到的 Assignment，失败的抢空没有留下写入
      expect(
        (await repo.listAssignments()).filter((a) => a.jobId === job.id),
      ).toHaveLength(1);

      // 比价失败：GrabRejectedError 在事务内抛错回滚，Job 保持 open、
      // 没有 Assignment
      const priceJob = await repo.saveJob(openJob("比价失败不通知"));
      await expect(
        repo.claimJob(priceJob.id, "worker-3", GRAB_AT, undefined, 999),
      ).rejects.toThrow(/price changed/);
      expect((await repo.getJob(priceJob.id))?.status).toBe("open");
      expect(
        (await repo.listAssignments()).filter((a) => a.jobId === priceJob.id),
      ).toHaveLength(0);

      // 正面锚点：另一张单的 Grab 信号到了，说明上面三步若发过也早该到了
      const anchor = await repo.saveJob(openJob("抢空对照"));
      await repo.claimJob(anchor.id, "worker-4", GRAB_AT);
      await vi.waitFor(() =>
        expect(listener.jobIds).toEqual([job.id, anchor.id]),
      );
    } finally {
      await listener.stop();
    }
  });

  it("transitionOpenJobWithEntries 取消、过期、改价各发一条 NOTIFY", async () => {
    const listener = await startListening();
    try {
      // 取消（open → cancelled，业务侧 app/core/marketplace/jobs.ts）
      const cancelledJob = await repo.saveJob(openJob("取消通知"));
      const cancelled = await repo.transitionOpenJobWithEntries(
        { ...cancelledJob, status: "cancelled" },
        { status: "open", price: cancelledJob.price },
        [],
      );
      expect(cancelled?.status).toBe("cancelled");

      // 过期下架（open → expired，业务侧 app/core/job-expiry.ts）
      const expiredJob = await repo.saveJob(openJob("过期通知"));
      const expired = await repo.transitionOpenJobWithEntries(
        { ...expiredJob, status: "expired" },
        { status: "open", price: expiredJob.price },
        [],
      );
      expect(expired?.status).toBe("expired");

      // 改价（status 不变、价格变了，业务侧降价 app/core/marketplace/jobs.ts）
      const changedJob = await repo.saveJob(openJob("降价通知"));
      const changed = await repo.transitionOpenJobWithEntries(
        { ...changedJob, price: changedJob.price - 1_000 },
        { status: "open", price: changedJob.price },
        [],
      );
      expect(changed?.price).toBe(changedJob.price - 1_000);
      expect(changed?.status).toBe("open");

      await vi.waitFor(() =>
        expect(listener.jobIds).toEqual([
          cancelledJob.id,
          expiredJob.id,
          changedJob.id,
        ]),
      );
    } finally {
      await listener.stop();
    }
  });

  it("transitionOpenJobWithEntries 只写推送标记（status 与价格都没变）不发 NOTIFY", async () => {
    const listener = await startListening();
    try {
      // 调度进程的推送规则（app/core/new-job-push-rule.ts）推完就写
      // 这个标记：发了会被自己的写入再触发一轮扫描
      const job = await repo.saveJob(openJob("只写标记不通知"));
      const marked = await repo.transitionOpenJobWithEntries(
        { ...job, newJobPushedAt: GRAB_AT },
        { status: "open", price: job.price },
        [],
      );
      expect(marked?.newJobPushedAt).toEqual(GRAB_AT);
      expect(marked?.status).toBe("open");

      // 正面锚点：同一窗口取消的信号照常到达
      const anchor = await repo.saveJob(openJob("只写标记对照"));
      await repo.transitionOpenJobWithEntries(
        { ...anchor, status: "cancelled" },
        { status: "open", price: anchor.price },
        [],
      );
      await vi.waitFor(() => expect(listener.jobIds).toEqual([anchor.id]));
    } finally {
      await listener.stop();
    }
  });

  it("transitionOpenJobWithEntries 条件没命中（返回 undefined）不发 NOTIFY", async () => {
    const listener = await startListening();
    try {
      const job = await repo.saveJob(openJob("条件不符不通知"));
      // 期望价格与当前不符：条件 UPDATE 更新 0 行，什么都不写
      expect(
        await repo.transitionOpenJobWithEntries(
          { ...job, status: "cancelled" },
          { status: "open", price: job.price + 500 },
          [],
        ),
      ).toBeUndefined();
      expect((await repo.getJob(job.id))?.status).toBe("open");

      // 正面锚点：同一窗口取消的信号照常到达
      const anchor = await repo.saveJob(openJob("条件不符对照"));
      await repo.transitionOpenJobWithEntries(
        { ...anchor, status: "cancelled" },
        { status: "open", price: anchor.price },
        [],
      );
      await vi.waitFor(() => expect(listener.jobIds).toEqual([anchor.id]));
    } finally {
      await listener.stop();
    }
  });

  it("applyTopUpPriceChange 改价成功提交后发 NOTIFY", async () => {
    const listener = await startListening();
    try {
      const job = await repo.saveJob(openJob("Top-up 涨价通知"));
      const topUp = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "price_change",
        newPrice: job.price + 2_000,
        amount: 2_000,
        fee: 106,
      });
      const changed = await repo.applyTopUpPriceChange(
        topUp.id,
        { status: "open", price: job.price },
        topUpEntries(job.id),
        APPLIED_AT,
      );
      expect(changed?.price).toBe(job.price + 2_000);
      await vi.waitFor(() => expect(listener.jobIds).toEqual([job.id]));
    } finally {
      await listener.stop();
    }
  });

  it("applyTopUpPriceChange 条件没命中与记账失败回滚都不发 NOTIFY", async () => {
    const listener = await startListening();
    try {
      const job = await repo.saveJob(openJob("Top-up 不通知"));
      const topUp = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "price_change",
        newPrice: job.price + 2_000,
        amount: 2_000,
        fee: 106,
      });
      // 条件 UPDATE 没命中（期望价与当前不符）：返回 undefined
      expect(
        await repo.applyTopUpPriceChange(
          topUp.id,
          { status: "open", price: job.price + 500 },
          topUpEntries(job.id),
          APPLIED_AT,
        ),
      ).toBeUndefined();
      // 记账在事务内真实失败（amount 超出 bigint）：整体回滚
      await expect(
        repo.applyTopUpPriceChange(
          topUp.id,
          { status: "open", price: job.price },
          [{ ...topUpEntries(job.id)[0], amount: 10_000_000_000_000_000_000 }],
          APPLIED_AT,
        ),
      ).rejects.toThrow(/ledger_entries/);
      expect((await repo.getJob(job.id))?.price).toBe(job.price);
      expect((await repo.getTopUp(topUp.id))?.status).toBe("pending");

      // 正面锚点：重试成功（金额合法）的信号到了，说明上面两步若发过也早该到了
      expect(
        await repo.applyTopUpPriceChange(
          topUp.id,
          { status: "open", price: job.price },
          topUpEntries(job.id),
          APPLIED_AT,
        ),
      ).toBeDefined();
      await vi.waitFor(() => expect(listener.jobIds).toEqual([job.id]));
    } finally {
      await listener.stop();
    }
  });

  it("pg_notify 失败只记日志：claimJob 仍返回 Assignment、Job 照常 grabbed", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // drizzle 的事务走从池里借出的 client，不经过 pool.query：这个
    // spy 只拦得住 notifyJobListChanged 的 pg_notify。
    const original = pool.query.bind(pool);
    const querySpy = vi.spyOn(pool, "query");
    querySpy.mockImplementation(async (text: unknown, values?: unknown[]) => {
      if (typeof text === "string" && text.includes("pg_notify")) {
        const failure = new Error("pg_notify 不可用");
        failure.name = "PgNotifyDown";
        throw failure;
      }
      return original(text as string, values as unknown[]);
    });
    try {
      const job = await repo.saveJob(openJob("Grab 通知失败照常"));
      const claimed = await repo.claimJob(job.id, "worker-1", GRAB_AT);
      expect(claimed?.status).toBe("grabbed");
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");

      // 日志只写 jobId 和错误名（完整文案 + 恰一次），pg_notify 恰好
      // 被拦一次（业务事务的 SQL 没有被这个 spy 拦下）
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        `notify job_opened failed (jobId=${job.id}): PgNotifyDown`,
      );
      const notified = querySpy.mock.calls.filter(
        (call) => typeof call[0] === "string" && call[0].includes("pg_notify"),
      );
      expect(notified).toHaveLength(1);
    } finally {
      querySpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

// recordAdditionalBonus 的失败回滚（#1017）：真实故障分两处注入——①
// bonus INSERT 本身失败（金额超出 bigint，写法同 settleJobPayment 的
// #517 用例）；②账本 INSERT 失败（临时给 ledger_entries 加 CHECK 拒绝
// BONUS 账户）。注入手段不在 port 上，契约测不了，fake 侧在
// app/core/fakes.test.ts 用 failNextLedgerAppend 各测各的。
describePg("recordAdditionalBonus 事务回滚（#1017）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  let workerId: string;
  let operatorId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
    const worker = await repo.createUser({
      phone: "+64219992001",
      role: "worker",
    });
    const operator = await repo.createUser({
      phone: "+64219992002",
      role: "operator",
      operatorPermission: "finance",
    });
    workerId = worker.id;
    operatorId = operator.id;
  });

  afterAll(async () => {
    await pool.end();
  });

  function newBonus() {
    return {
      workerId,
      amount: 4_500,
      reason: "Tier: senior, weekly reward",
      operatorId,
      at: new Date("2026-01-05T08:00:00.000Z"),
      idempotencyKey: null,
    };
  }

  async function bonusRowCount(): Promise<number> {
    const result = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM additional_bonuses",
    );
    return result.rows[0].n;
  }

  it("① bonus INSERT 失败（workerId 不存在，外键拒绝）：账本也没有条目", async () => {
    // 账本没有指向 users 的外键，只有 bonus 那一步会失败：不管实现里两步
    // 谁先谁后，只要不在同一事务里，账本就会留下一条孤儿条目。
    await expect(
      repo.recordAdditionalBonus({ ...newBonus(), workerId: "no-such-worker" }),
    ).rejects.toThrow(/additional_bonuses/);
    expect(await bonusRowCount()).toBe(0);
    expect(await repo.listLedgerEntries()).toEqual([]);
  });

  it("② 账本 INSERT 失败：additional_bonuses 也没有行", async () => {
    // 临时约束只挡 BONUS 账户（NOT VALID：不校验既有行），finally 里
    // 恢复，进程中途被杀也不能让测试库一直缺约束。
    await pool.query(
      `ALTER TABLE ledger_entries ADD CONSTRAINT tmp_no_bonus
       CHECK (from_account <> 'BONUS') NOT VALID`,
    );
    try {
      // 报错信息是 drizzle 包装的「Failed query: insert into "ledger_entries"
      // …」（约束名在 cause 里，写法同 #517 用例按表名匹配）：失败落在
      // 第二步账本 INSERT 上。
      await expect(repo.recordAdditionalBonus(newBonus())).rejects.toThrow(
        /ledger_entries/,
      );
      expect(await bonusRowCount()).toBe(0);
      expect(await repo.listLedgerEntries()).toEqual([]);
    } finally {
      await pool.query(`ALTER TABLE ledger_entries DROP CONSTRAINT tmp_no_bonus`);
    }

    // 约束恢复后重试：两边一起落库，只记一次
    const { bonus, entry } = await repo.recordAdditionalBonus(newBonus());
    expect(await bonusRowCount()).toBe(1);
    const entries = await repo.listLedgerEntries();
    expect(entries).toEqual([entry]);
    expect(entry.memo).toBe(`additional-bonus:${bonus.id}`);
  });

  // 幂等键（#1222）：重复键第二笔整体回滚（唯一索引拒绝），Bonus 记录
  // 条数用 port 外的 SQL 数（契约测不了）；键为 null 互不冲突。
  it("③ 同一 idempotencyKey 第二次抛 AdditionalBonusDuplicateError：记录与账本都不多；键为 null 互不冲突、读出 null", async () => {
    const key = "bonus-2026-W51-worker";
    const first = await repo.recordAdditionalBonus({
      ...newBonus(),
      idempotencyKey: key,
    });
    await expect(
      repo.recordAdditionalBonus({ ...newBonus(), idempotencyKey: key }),
    ).rejects.toBeInstanceOf(AdditionalBonusDuplicateError);
    expect(first.bonus.idempotencyKey).toBe(key);
    expect(await bonusRowCount()).toBe(1);
    const entries = await repo.listLedgerEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].memo).toBe(`additional-bonus:${first.bonus.id}`);

    const nullA = await repo.recordAdditionalBonus(newBonus());
    const nullB = await repo.recordAdditionalBonus(newBonus());
    expect(await bonusRowCount()).toBe(3);
    // 行映射总带属性（#1281）：null 列读出 null，不是缺属性
    expect(nullA.bonus).toHaveProperty("idempotencyKey", null);
    expect(nullB.bonus).toHaveProperty("idempotencyKey", null);
  });
});

// recordRecoveryAction 的失败回滚（#1024，ADR 0012）：处理记录与账本
// 条目必须同一事务。真实故障两处注入——①账本 INSERT 失败（amount 超出
// bigint，写法同 settleJobPayment 的 #517 用例）；②处理记录 INSERT 失败
// （workerId 不存在，外键拒绝）。注入手段不在 port 上，契约测不了，
// fake 侧在 app/core/fakes.test.ts 用 failNextLedgerAppend 各测各的。
describePg("recordRecoveryAction 事务回滚（#1024）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  let workerId: string;
  let operatorId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
    const worker = await repo.createUser({
      phone: "+64219993001",
      role: "worker",
    });
    const operator = await repo.createUser({
      phone: "+64219993002",
      role: "operator",
      operatorPermission: "finance",
    });
    workerId = worker.id;
    operatorId = operator.id;
  });

  afterAll(async () => {
    await pool.end();
  });

  function newAction() {
    return {
      workerId,
      kind: "write_off",
      amount: 4_500,
      reason: "Worker left NZ; debt uncollectable",
      operatorId,
      at: new Date("2026-01-05T08:00:00.000Z"),
    } as const;
  }

  async function actionRowCount(): Promise<number> {
    const result = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM recovery_actions",
    );
    return result.rows[0].n;
  }

  it("① 账本 INSERT 失败（amount 超出 bigint）：处理记录也没有", async () => {
    const action = newAction();
    await expect(
      repo.recordRecoveryAction(
        { ...action, amount: 10_000_000_000_000_000_000 },
        {
          at: action.at,
          from: "WRITEOFF",
          to: `RECOVERY:${workerId}`,
          amount: 10_000_000_000_000_000_000,
          memo: "Recovery write-off",
        },
      ),
    ).rejects.toThrow(/ledger_entries/);

    expect(await actionRowCount()).toBe(0);
    expect(await repo.listRecoveryActions()).toEqual([]);
    expect(await repo.listLedgerEntries()).toEqual([]);
  });

  it("② 处理记录 INSERT 失败（workerId 不存在，外键拒绝）：账本也没有条目", async () => {
    const action = newAction();
    // 账本没有指向 users 的外键，只有处理记录那一步会失败：只要两步
    // 不在同一事务里，账本就会留下一条孤儿条目。
    await expect(
      repo.recordRecoveryAction(
        { ...action, workerId: "no-such-worker" },
        {
          at: action.at,
          from: "WRITEOFF",
          to: "RECOVERY:no-such-worker",
          amount: 4_500,
          memo: "Recovery write-off",
        },
      ),
    ).rejects.toThrow(/recovery_actions/);

    expect(await actionRowCount()).toBe(0);
    expect(await repo.listLedgerEntries()).toEqual([]);
  });

  it("重试（两步都合法）：一起落库，账本条目在前、处理记录按 seq 可读回", async () => {
    const action = newAction();
    const saved = await repo.recordRecoveryAction(action, {
      at: action.at,
      from: "WRITEOFF",
      to: `RECOVERY:${workerId}`,
      amount: 4_500,
      memo: "Recovery write-off",
    });
    expect(await actionRowCount()).toBe(1);
    const entries = await repo.listLedgerEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      from: "WRITEOFF",
      to: `RECOVERY:${workerId}`,
      amount: 4_500,
    });
    expect(await repo.listRecoveryActions()).toEqual([saved]);
  });
});

// recordPayoutLineResult 的三步（条件 UPDATE 改行状态 → 插账本 → 插登记）
// 在同一个事务里（ADR 0015）：后两步任一步失败，行不能停在已登记的状
// 态上。走 core 时入参先被校验、operatorId 来自会话，写库失败只能直接
// 调仓库层造出来（写法同 recordRecoveryAction 事务回滚）。
describePg("recordPayoutLineResult 事务回滚（#1393）", () => {
  const AT = new Date("2026-12-14T08:00:00.000Z");
  let pool: Pool;
  let repo: PostgresRepository;
  let workerId: string;
  let operatorId: string;
  let lineId: string;
  /** 建批时记的 PAYOUT_PENDING 条目：登记失败前后账本应与它完全相同。 */
  let entriesBefore: Awaited<ReturnType<PostgresRepository["listLedgerEntries"]>>;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
    const worker = await repo.createUser({
      phone: "+64219993031",
      role: "worker",
    });
    const operator = await repo.createUser({
      phone: "+64219993032",
      role: "operator",
      operatorPermission: "finance",
    });
    workerId = worker.id;
    operatorId = operator.id;
    const { lines } = await repo.savePayoutWithLines(
      { at: AT, operatorId },
      [
        {
          workerId,
          amount: 9_000,
          recovered: 0,
          accountName: "A Ngata",
          accountNumber: "01-0123-4567890-012",
          payableEntryIds: ["entry-1"],
        },
      ],
      [
        {
          at: AT,
          from: `PAYABLE:${workerId}`,
          to: `PAYOUT_PENDING:${workerId}`,
          amount: 9_000,
          memo: "Payout pending",
        },
      ],
    );
    lineId = lines[0]!.id;
    entriesBefore = await repo.listLedgerEntries();
  });

  afterAll(async () => {
    await pool.end();
  });

  /** 已转账的登记，账目同 core 的 resultEntries：一条 PAYOUT_PENDING → PAIDOUT。 */
  function paidResult() {
    return {
      payoutLineId: lineId,
      outcome: "paid",
      bankReference: "TRF-1",
      operatorId,
      at: AT,
    } as const;
  }

  function paidEntry(amount: number): NewLedgerEntry {
    return {
      at: AT,
      from: `PAYOUT_PENDING:${workerId}`,
      to: `PAIDOUT:${workerId}`,
      amount,
      memo: "Payout paid",
    };
  }

  /** 失败之后什么都没留下：行仍待登记，账本与登记表与建批时一样。 */
  async function expectNothingWritten(): Promise<void> {
    expect(await repo.listPayoutLines()).toEqual([
      expect.objectContaining({ id: lineId, status: "pending" }),
    ]);
    expect(await repo.listLedgerEntries()).toEqual(entriesBefore);
    expect(await repo.listPayoutLineResults()).toEqual([]);
    // 另按原生 SQL 数行数：读回方法漏掉的行（如孤儿账本条目）也藏不住。
    const counts = await pool.query(
      `SELECT (SELECT count(*)::int FROM payout_line_results) AS results,
              (SELECT count(*)::int FROM ledger_entries) AS entries`,
    );
    expect(counts.rows[0]).toEqual({
      results: 0,
      entries: entriesBefore.length,
    });
  }

  it("① 账本 INSERT 失败（amount 超出 bigint）：行仍是 pending，登记表没有行、账本没有新条目", async () => {
    // 2 ** 63 刚好超出 bigint 上限，PostgreSQL 报 22003（数值越界）。
    await expect(
      repo.recordPayoutLineResult(paidResult(), [paidEntry(2 ** 63)]),
    ).rejects.toMatchObject({ name: "RedactedDbError", code: "22003" });

    await expectNothingWritten();
  });

  it("② 登记 INSERT 失败（operatorId 不存在，外键拒绝）：行仍是 pending，账本没有新条目、登记表没有行", async () => {
    // 账本没有指向 users 的外键：走到登记那一步时，改行状态与插账本都
    // 已执行，只靠整个事务回滚才不留半截。
    await expect(
      repo.recordPayoutLineResult(
        { ...paidResult(), operatorId: "no-such-operator" },
        [paidEntry(9_000)],
      ),
    ).rejects.toMatchObject({
      name: "RedactedDbError",
      code: "23503",
      constraint: "payout_line_results_operator_id_users_id_fk",
    });

    await expectNothingWritten();
  });

  it("③ 改正入参后重试：行状态、账目、登记一起落库", async () => {
    // 两种失败各来一次（同 ① ②）：回滚后行仍是 pending，重试时条件更新放行。
    await expect(
      repo.recordPayoutLineResult(paidResult(), [paidEntry(2 ** 63)]),
    ).rejects.toMatchObject({ code: "22003" });
    await expect(
      repo.recordPayoutLineResult(
        { ...paidResult(), operatorId: "no-such-operator" },
        [paidEntry(9_000)],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    await expectNothingWritten();

    const saved = await repo.recordPayoutLineResult(paidResult(), [
      paidEntry(9_000),
    ]);
    expect(saved).toMatchObject({
      payoutLineId: lineId,
      outcome: "paid",
      bankReference: "TRF-1",
      operatorId,
      at: AT,
    });
    expect(await repo.listPayoutLines()).toEqual([
      expect.objectContaining({ id: lineId, status: "paid" }),
    ]);
    const entries = await repo.listLedgerEntries();
    expect(entries).toEqual([
      ...entriesBefore,
      expect.objectContaining({
        from: `PAYOUT_PENDING:${workerId}`,
        to: `PAIDOUT:${workerId}`,
        amount: 9_000,
      }),
    ]);
    expect(await repo.listPayoutLineResults()).toEqual([saved]);
  });
});

describePg("服务端 Repository 单例重启", () => {
  beforeAll(async () => {
    // 只为建表，跑完就关：单例会自己另建池，不共用这里的连接。
    const pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    await pool.end();
  });

  afterAll(async () => {
    await closeServerRepository();
  });

  it("closeServerRepository 关池后再取是新实例，仍能按 id 读到已保存的 Job", async () => {
    const first = getServerRepository();
    // 单例：关掉之前重复取，拿到的是同一个实例。
    expect(getServerRepository()).toBe(first);
    const job = await first.saveJob(openJob("重启"));

    await closeServerRepository();
    const second = getServerRepository();

    expect(second).not.toBe(first);
    expect(await second.getJob(job.id)).toEqual(job);
  });
});

describePg("服务端 Marketplace 组装的 Job 过期接线（#393）", () => {
  let pool: Pool;
  let stub: S3Stub | undefined;

  beforeAll(async () => {
    // 本用例自己的查询池；marketplace / repository 单例另经 getServerPool
    // 共用一个池，不与这里的连接混用（同「服务端 Repository 单例重启」）。
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    stub = await startS3Stub();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    // 组装经 getServerSmsSender 读 AWS_SMS_*（#1454：开发和生产都要求 3 个
    // 必填项，没有日志退路）。4 个变量都显式给值：留 undefined 的话它会去读
    // 宿主机的 .env，CI 里没有这个文件、开发者本地可能有。SMS_ALLOWLIST
    // 同理（#2470：非生产时它为 undefined 也会读 .env），给空串即「没配」。
    vi.stubEnv("AWS_SMS_REGION", "ap-southeast-2");
    vi.stubEnv("AWS_SMS_ACCESS_KEY_ID", "test-key");
    vi.stubEnv("AWS_SMS_SECRET_ACCESS_KEY", "test-secret");
    vi.stubEnv("AWS_SMS_ORIGINATION_IDENTITY", "");
    vi.stubEnv("SMS_ALLOWLIST", "");
    // 照片存储只有 S3 一条路（#1357，#1302 的 D3）：组装经 getServerPhotoStore
    // 读 4 个必填的 S3_*，指向本 describe 的 beforeAll 起的进程内桩
    //（E1）。同样 5 个变量都显式给值，不去读宿主机的 .env。
    if (stub === undefined) {
      throw new Error("S3 桩还没起：beforeAll 没跑");
    }
    for (const [name, value] of Object.entries(s3Env(stub))) {
      vi.stubEnv(name, value);
    }
  });

  afterEach(() => {
    // 失败也要恢复：假 Date 泄漏会影响本文件其他用例的 new Date()，
    // stub 的环境变量会泄漏给后面读 AWS_SMS_* / S3_* 的用例。
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    // marketplace 单例经 getServerRepository 持有的池
    await closeServerRepository();
    // 照片存储单例持有连到桩的 S3 客户端：先销毁它，再关桩（同
    // scripts/s3-stub.test.ts）。
    await closeServerPhotoStore();
    await stub?.close();
    await pool.end();
  });

  it("getServerMarketplace().advanceToNow() 把 Time Window 已开始的 open Job 标成 expired，ledger_entries 追加三笔退款（含支付手续费，#2967）", async () => {
    // serverClock 只读系统时间，不能注入：fake Date 推过 Time Window 开始。
    // 只 fake Date，pg 的查询不走计时器。publishJob 拒绝 start 在过去的
    // Job，先在假定的「现在」发布，再推到 start。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T08:00:00.000Z"));
    const marketplace = getServerMarketplace();
    const job = await marketplace.publishJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 15_000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2026-12-10T09:00:00.000Z"),
        end: new Date("2026-12-10T12:00:00.000Z"),
      },
    });

    vi.setSystemTime(new Date("2026-12-10T09:00:00.000Z"));
    await marketplace.advanceToNow();

    const status = await pool.query<{ status: string }>(
      "SELECT status FROM jobs WHERE id = $1",
      [job.id],
    );
    expect(status.rows[0]?.status).toBe("expired");

    const refunds = await pool.query<{
      from_account: string;
      to_account: string;
      amount: number;
      memo: string;
    }>(
      // amount 是 bigint 列，raw pg 会读成字符串，这里转成数字再断言
      "SELECT from_account, to_account, amount::int AS amount, memo FROM ledger_entries WHERE memo LIKE 'Refund %' ORDER BY seq",
    );
    expect(refunds.rows).toHaveLength(3);
    // 15000 的 Service Fee 是 750（general-repair 跟随全局，生效 5% + $0）：价格与 Service Fee 分两笔退，
    // 支付手续费（初始费率 2.7% + 30c：15750 × 2.7% ≈ 425 + 30 = 455）另起一笔退（#2967）
    expect(refunds.rows[0]).toMatchObject({
      from_account: `SECURED:${job.id}`,
      to_account: "REQUESTER:requester-1",
      amount: 15_000,
      memo: "Refund Secured Amount",
    });
    expect(refunds.rows[1]).toMatchObject({
      from_account: "FEE",
      to_account: "REQUESTER:requester-1",
      amount: 750,
      memo: "Refund Service Fee",
    });
    expect(refunds.rows[2]).toMatchObject({
      from_account: "PAYMENT_FEE",
      to_account: "REQUESTER:requester-1",
      amount: 455,
      memo: "Refund Payment Fee",
    });
  });
});

describePg("连接池的空闲连接被服务端断开（#210）", () => {
  let pool: Pool;
  let admin: Pool;

  beforeAll(() => {
    const url = pgTestUrl();
    if (!url) {
      // describePg 已保证有 DATABASE_URL 才跑，这里只是收窄类型。
      throw new Error("DATABASE_URL 未设置");
    }
    pool = createServerPool(url);
    // 管理池只用来执行 pg_terminate_backend：只按 pid 终止那一条连接，
    // 不按 datname 批量终止，否则会误伤同文件其他用例的连接。
    admin = new Pool({ connectionString: url });
  });

  afterAll(async () => {
    await pool.end();
    await admin.end();
  });

  it("进程不退出：池只记一行不含连接串的日志，后续查询照常成功", async () => {
    // vite.config.ts 设了 disableConsoleIntercept: true，spy 要换成空实现
    // 并在结束时恢复，否则错误输出混进 Vitest 自己的报告。
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 借出一条连接拿到 backend pid 后释放，让它回到池里空闲。
      const client = await pool.connect();
      const pid = (
        await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      ).rows[0].pid;
      client.release();

      await admin.query("SELECT pg_terminate_backend($1)", [pid]);

      await vi.waitFor(() => {
        expect(errorSpy).toHaveBeenCalled();
      });
      const logged = errorSpy.mock.calls
        .map((call) => call.map(String).join(" "))
        .join("\n");
      const url = pgTestUrl();
      if (url) {
        // 连接串含密码，日志里不能出现整串，也不能单独漏出密码。
        expect(logged).not.toContain(url);
        const password = new URL(url).password;
        if (password) {
          expect(logged).not.toContain(password);
        }
      }

      // 数据库仍可用：被杀的是那条空闲连接，进程没崩，下一个查询重新建连。
      const again = await pool.query<{ ok: number }>("SELECT 1 AS ok");
      expect(again.rows[0].ok).toBe(1);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

// #373：Payout 执行期间（exclusive 借出的锁连接）数据库断连不能让
// 进程退出。pg-pool 把连接借出时会摘掉自己的 idle error 监听
//（_acquireClient 里 removeListener），借出期间这条连接被服务端断开
//（数据库重启、网络闪断）而借出方没挂 error 监听时，就是未处理的
// 'error' 事件，整个 Web 进程直接退出。withExclusiveLock
// 在借出期间挂了监听：这里对两个窗口各造一次断连——等 advisory lock
// 时（正卡在 pg_advisory_xact_lock 上）、fn 执行中（锁连接 idle in
// transaction）——断言进程不退出、调用方拿到 reject、坏连接不回池。
describePg("exclusive 锁连接被服务端断开（#373）", () => {
  let url: string;
  let admin: Pool;

  beforeAll(() => {
    const testUrl = pgTestUrl();
    if (!testUrl) {
      throw new Error("DATABASE_URL 未设置");
    }
    url = testUrl;
    // 管理池只用来查 pg_stat_activity、执行 pg_terminate_backend（#210）。
    admin = new Pool({ connectionString: url });
  });

  afterAll(async () => {
    await admin.end();
  });

  /** 给一条连接串加 application_name：用 pg_stat_activity 按名字圈出
      要杀的连接——同库里可能还有别的用例（含并行 worker）的连接在等锁，
      不能只按「在等 advisory lock」挑，按名字只命中被测的那条。 */
  function withApplicationName(app: string): string {
    return (
      url +
      (url.includes("?") ? "&" : "?") +
      "application_name=" +
      encodeURIComponent(app)
    );
  }

  /** 借出期间没挂 error 监听时，'error' 事件会变成 uncaughtException /
      unhandledRejection 让进程退出：用例里临时挂监听兜住、数下来，结束时
      断言一个都没收到（监听挂着时这两项都收不到）。 */
  function captureProcessCrashes(): {
    crashed: unknown[];
    restore: () => void;
  } {
    const crashed: unknown[] = [];
    const onUncaught = (error: Error) => {
      crashed.push(error);
    };
    const onRejection = (reason: unknown) => {
      crashed.push(reason);
    };
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onRejection);
    return {
      crashed,
      restore: () => {
        process.off("uncaughtException", onUncaught);
        process.off("unhandledRejection", onRejection);
      },
    };
  }

  it("等 advisory lock 时连接被杀：进程不退出，调用方拿到 reject", async () => {
    // vite.config.ts 设了 disableConsoleIntercept: true，spy 要换成空实现
    // 并在结束时恢复，否则错误输出混进 Vitest 自己的报告（写法同 #210）。
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const capture = captureProcessCrashes();
    // holder 先用真实键占住同名锁（走 exclusive 的生产路径，不在测试里
    // 抄键值），fn 挂起不结束，被测仓库的锁连接就一直等在锁上。
    const holderPool = createServerPool(
      withApplicationName(`exclusive-holder-${process.pid}`),
    );
    let releaseHolder!: () => void;
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    const holderRun = new PostgresRepository(holderPool).exclusive("payout", () =>
      holderGate.then(() => "holder done"),
    );
    const victimPool = createServerPool(
      withApplicationName(`exclusive-victim-lock-${process.pid}`),
    );
    try {
      // 等 holder 真拿到锁（其连接 idle in transaction）再起被测调用，
      // 否则两条连接谁先抢到锁不保证，被测那条可能不处在等锁窗口。
      await vi.waitFor(async () => {
        const holding = await admin.query(
          `SELECT pid FROM pg_stat_activity
           WHERE application_name = $1
             AND state = 'idle in transaction'`,
          [`exclusive-holder-${process.pid}`],
        );
        expect(holding.rows).toHaveLength(1);
      });

      const victimRun = new PostgresRepository(victimPool).exclusive(
        "payout",
        () => Promise.resolve("victim done"),
      );
      const pid = await vi.waitFor(async () => {
        const { rows } = await admin.query<{ pid: number }>(
          `SELECT pid FROM pg_stat_activity
           WHERE application_name = $1 AND wait_event = 'advisory'`,
          [`exclusive-victim-lock-${process.pid}`],
        );
        expect(rows).toHaveLength(1);
        return rows[0].pid;
      });
      await admin.query("SELECT pg_terminate_backend($1)", [pid]);

      // 调用方拿到 reject：正等锁的查询随连接一起失败。
      await expect(victimRun).rejects.toThrow();
      // 锁连接的 error 事件被监听接住（记日志），进程没有退出。
      await vi.waitFor(() => {
        expect(errorSpy).toHaveBeenCalled();
      });
      expect(capture.crashed).toHaveLength(0);
      // 日志里不能出现整串连接串，也不能单独漏出密码（同 #210）。
      const victimUrl = withApplicationName(
        `exclusive-victim-lock-${process.pid}`,
      );
      const logged = errorSpy.mock.calls
        .map((call) => call.map(String).join(" "))
        .join("\n");
      expect(logged).not.toContain(victimUrl);
      const password = new URL(victimUrl).password;
      if (password) {
        expect(logged).not.toContain(password);
      }
      // 池没被坏连接毒到：下一个查询重新建连。
      const again = await victimPool.query<{ ok: number }>("SELECT 1 AS ok");
      expect(again.rows[0].ok).toBe(1);
    } finally {
      capture.restore();
      errorSpy.mockRestore();
      // 先结束 holder 的事务（锁释放、连接回池），池才关得掉。
      releaseHolder();
      await holderRun.catch(() => {});
      await holderPool.end();
      await victimPool.end();
    }
  });

  it("fn 执行中锁连接被杀：进程不退出，COMMIT 失败、调用方拿到 reject", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const capture = captureProcessCrashes();
    const app = `exclusive-victim-fn-${process.pid}`;
    const victimPool = createServerPool(withApplicationName(app));
    try {
      let releaseVictim!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseVictim = resolve;
      });
      const run = new PostgresRepository(victimPool).exclusive("payout", () =>
        gate.then(() => "done"),
      );
      // 锁连接此时 idle in transaction（BEGIN、锁都过了，fn 还没结束）。
      const pid = await vi.waitFor(async () => {
        const { rows } = await admin.query<{ pid: number }>(
          `SELECT pid FROM pg_stat_activity
           WHERE application_name = $1
             AND state = 'idle in transaction'
             AND query LIKE '%pg_advisory_xact_lock%'`,
          [app],
        );
        expect(rows).toHaveLength(1);
        return rows[0].pid;
      });
      await admin.query("SELECT pg_terminate_backend($1)", [pid]);
      // 连接被杀：error 事件进了监听（记日志），进程没有退出。
      await vi.waitFor(() => {
        expect(errorSpy).toHaveBeenCalled();
      });
      expect(capture.crashed).toHaveLength(0);

      // fn 结束后的 COMMIT 落在死连接上，失败上抛，调用方拿到 reject。
      releaseVictim();
      await expect(run).rejects.toThrow();
      // 坏连接已报废（release 带 error），池的下一个查询重新建连。
      const again = await victimPool.query<{ ok: number }>("SELECT 1 AS ok");
      expect(again.rows[0].ok).toBe(1);
    } finally {
      capture.restore();
      errorSpy.mockRestore();
      await victimPool.end();
    }
  });
});

// #1167（#1107 拆 3/3）：调度进程 LISTEN job_opened。用真实 PG 验证
// NOTIFY → LISTEN → trigger 一轮推进 → newJobPushRule 推送的全链路：
// 发布后秒级推送（不用等定时扫描）、断线（pg_terminate_backend）自动
// 重连并补跑、stop 之后不再重连。调度器用 createAdvanceScheduler 且
// intervalMs: 0（start 不开定时器）：测试里收到推送就只能来自 NOTIFY
// 触发的轮次，「不用等定时扫描」由此得证。时钟用 FakeClock：advanceToNow
// 时钟不动时幂等返回（advance.ts），每次期望推送之前都要先拨动时钟。
describePg("调度进程 LISTEN 新 Job 通知（#1167）", () => {
  let pool: Pool;
  let admin: Pool;
  let repo: PostgresRepository;
  let clock: FakeClock;
  let pushNotifier: FakeNotifier;

  // Auckland 周日 21:00（照 new-job-push-rule.test.ts）：baseProfile 不设
  // 免打扰时段，这个时刻照推；Time Window 离 NOW 48 小时，不会触发过期
  // 规则。Category 用 general-repair（预置、不要求 Credential）。
  const NOW = new Date("2026-12-08T08:00:00.000Z");
  const START = new Date("2026-12-10T08:00:00.000Z");
  const END = new Date("2026-12-10T12:00:00.000Z");

  beforeAll(async () => {
    const testUrl = pgTestUrl();
    if (!testUrl) {
      throw new Error("DATABASE_URL 未设置");
    }
    pool = new Pool({ connectionString: testUrl });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
    // 管理池只用来发 NOTIFY、查 pg_stat_activity、执行 pg_terminate_backend。
    admin = new Pool({ connectionString: testUrl });
  });

  beforeEach(async () => {
    await truncateAll(pool);
    clock = new FakeClock(NOW);
    pushNotifier = new FakeNotifier();
  });

  afterAll(async () => {
    await Promise.all([pool.end(), admin.end()]);
  });

  /** 给连接串加 application_name：用 pg_stat_activity 按名字圈出 listener
      自己的那条连接（写法同 #373 的同名 helper）。 */
  function withApplicationName(app: string): string {
    const url = pgTestUrl();
    if (!url) {
      throw new Error("DATABASE_URL 未设置");
    }
    return (
      url +
      (url.includes("?") ? "&" : "?") +
      "application_name=" +
      encodeURIComponent(app)
    );
  }

  /** listener 当前在库里的连接数（重连会换 pid，只按 application_name 数）。 */
  async function countListenerConnections(app: string): Promise<number> {
    const { rows } = await admin.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM pg_stat_activity WHERE application_name = $1",
      [app],
    );
    return Number(rows[0]?.n ?? "0");
  }

  /** 新 Job 推送规则要的 Worker 资料（照 new-job-push-rule.test.ts 的
      baseProfile：Mount Eden → Ōtāhuhu 约 10.51 km，三项过滤全匹配）。
      不设 quietStart / quietEnd，NOW 时刻不落免打扰时段。 */
  async function workerWithProfile(phone: string): Promise<User> {
    const user = await repo.createUser({ phone, role: "worker" });
    await repo.saveWorkerProfile({
      userId: user.id,
      homeSuburb: "Mount Eden",
      homeCity: "Auckland",
      radiusKm: 15,
      categoryIds: ["general-repair"],
      equipment: ["ute", "trailer", "car"],
    });
    return user;
  }

  function publishInput(requesterId: string, title: string): PublishJobInput {
    return {
      requesterId,
      title,
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      // 预置 Category（truncateAll 不清 categories），不要求 Credential。
      categoryId: "general-repair",
      timeWindow: { start: START, end: END },
      address: {
        street: "2/15 Queen St",
        suburb: "Ōtāhuhu",
        city: "Auckland",
        postcode: "1062",
      },
      requiredEquipment: ["ute", "trailer"],
    };
  }

  /** 组装 marketplace：withInstantPayment 让发布立即确认成 open（进
      NOTIFY 的路径与生产 Fake 网关一致），dueRules 只注入 newJobPushRule，
      推送落 pushNotifier（站内通知），与推进用的通知渠道分开。 */
  function buildMarketplace(): Marketplace {
    return withInstantPayment(
      createMarketplace({
        clock,
        repo,
        payments: new FakePaymentGateway(),
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
        dueRules: [newJobPushRule({ repo, notifier: pushNotifier, clock })],
      }),
    );
  }

  function listen(opts: {
    app: string;
    onNotify: () => void;
    retryMs?: number;
    logs?: string[];
    timers?: ListenerTimers;
  }) {
    return createPgListener({
      connectionString: withApplicationName(opts.app),
      channel: JOB_OPENED_CHANNEL,
      onNotify: opts.onNotify,
      retryMs: opts.retryMs,
      timers: opts.timers,
      log: (line) => {
        opts.logs?.push(line);
        // 不让断线日志混进 Vitest 报告（disableConsoleIntercept）。
      },
    });
  }

  it("收到 NOTIFY 就调 onNotify，一条一次", async () => {
    const onNotify = vi.fn();
    const listener = listen({
      app: `pg-listener-dispatch-${process.pid}`,
      onNotify,
    });
    try {
      await listener.ready;
      await admin.query("SELECT pg_notify($1, $2)", [
        JOB_OPENED_CHANNEL,
        "job-1",
      ]);
      await admin.query("SELECT pg_notify($1, $2)", [
        JOB_OPENED_CHANNEL,
        "job-2",
      ]);
      await vi.waitFor(() => expect(onNotify).toHaveBeenCalledTimes(2));
    } finally {
      await listener.stop();
    }
  });

  it("onNotify 抛错只记日志，不拖垮监听，后续通知照常分发", async () => {
    let calls = 0;
    const logs: string[] = [];
    const listener = listen({
      app: `pg-listener-throw-${process.pid}`,
      onNotify: () => {
        calls += 1;
        if (calls === 1) throw new Error("boom");
      },
      logs,
    });
    try {
      await listener.ready;
      await admin.query("SELECT pg_notify($1, $2)", [JOB_OPENED_CHANNEL, "j1"]);
      await vi.waitFor(() => expect(calls).toBe(1));
      expect(logs.join("\n")).toContain("onNotify 调用抛错");
      // 第二条照常分发
      await admin.query("SELECT pg_notify($1, $2)", [JOB_OPENED_CHANNEL, "j2"]);
      await vi.waitFor(() => expect(calls).toBe(2));
    } finally {
      await listener.stop();
    }
  });

  it("stop 之后连接关闭且不再重连，NOTIFY 不再分发", async () => {
    const onNotify = vi.fn();
    const app = `pg-listener-stop-${process.pid}`;
    // 记下挂起的重连定时器：「stop 后不再重连」直接断言没有挂起的定时器，
    // 不靠真实等待一段时间再看有没有新连接。
    const pending = new Set<unknown>();
    const timers: ListenerTimers = {
      setTimeout: (callback, ms) => {
        const handle = setTimeout(() => {
          pending.delete(handle);
          callback();
        }, ms);
        pending.add(handle);
        return handle;
      },
      clearTimeout: (handle) => {
        pending.delete(handle);
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      },
    };
    const listener = listen({ app, onNotify, retryMs: 20, timers });
    try {
      await listener.ready;
      await vi.waitFor(async () => {
        expect(await countListenerConnections(app)).toBe(1);
      });
      await listener.stop();
      await vi.waitFor(async () => {
        expect(await countListenerConnections(app)).toBe(0);
      });
      // 连接关掉（end 事件已到）之后没有挂起的重连
      expect(pending.size).toBe(0);
      await admin.query("SELECT pg_notify($1, $2)", [
        JOB_OPENED_CHANNEL,
        "after-stop",
      ]);
      expect(onNotify).not.toHaveBeenCalled();
      // 幂等：再 stop 一次不抛错
      await listener.stop();
    } finally {
      await listener.stop();
    }
  });

  it("发布后 NOTIFY 触发一轮推进，Worker 秒级收到推送；发布本身不同步推送，一个 Job 只推一轮", async () => {
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const worker = await workerWithProfile("+64210000002");
    const market = buildMarketplace();
    const scheduler = createAdvanceScheduler({
      advance: () => market.advanceToNow(),
      intervalMs: 0,
    });
    const onNotify = vi.fn(() => scheduler.trigger());
    const listener = listen({
      app: `pg-listener-ac1-${process.pid}`,
      onNotify,
    });
    try {
      await listener.ready;
      // 预跑一轮：把 system_state 推进到当前时刻，之后时钟不动的轮次
      // 幂等返回（advance.ts）
      clock.advance(1000);
      await market.advanceToNow();
      // 先拨动时钟再发布：NOTIFY 触发的那轮会看到新时刻，执行推送规则
      clock.advance(60_000);
      const job = await market.publishJob(
        publishInput(requester.id, "Move a fridge"),
      );
      // 发布同步返回时收件箱为空：推送不在发布请求里执行（#649 的决定），
      // NOTIFY 触发的轮次还要多趟查库才可能推送，赶在 publishJob 返回前
      // 完成不了，这个断言是确定的。
      expect(pushNotifier.items).toHaveLength(0);
      await vi.waitFor(() => expect(pushNotifier.items).toHaveLength(1));
      expect(
        pushNotifier.items.map((n) => ({ userId: n.userId, event: n.event })),
      ).toEqual([
        {
          userId: worker.id,
          event: { kind: "newJobAvailable", jobId: job.id },
        },
      ]);
      // 只推一轮：trigger 再来一轮，Job 已标 newJobPushedAt，不重推
      clock.advance(60_000);
      scheduler.trigger();
      await scheduler.stop();
      expect(pushNotifier.items).toHaveLength(1);
    } finally {
      await listener.stop();
    }
  });

  it("连接被 pg_terminate_backend 断开：断开期间发布的 Job 由重连后的补跑推送，重连后再发布靠 NOTIFY 推送", async () => {
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const worker = await workerWithProfile("+64210000002");
    const market = buildMarketplace();
    const scheduler = createAdvanceScheduler({
      advance: () => market.advanceToNow(),
      intervalMs: 0,
    });
    const app = `pg-listener-ac2-${process.pid}`;
    const onNotify = vi.fn(() => scheduler.trigger());
    const logs: string[] = [];
    // 退避 250ms：发布赶在重连之前完成，job1 的 NOTIFY 确定发到了没有
    // 监听的 channel 上，推送只能来自重连后的补跑。
    const listener = listen({ app, onNotify, retryMs: 250, logs });
    try {
      await listener.ready;
      // 先跑一轮把 system_state 推进到当前时刻：之后的轮次时钟不动就
      // 幂等返回，推送只能来自「时钟被拨动后的那一轮」
      clock.advance(1000);
      await market.advanceToNow();
      // 断开前拨动时钟：重连补跑的那轮会看到新时刻，执行推送规则
      clock.advance(60_000);
      const { rows } = await admin.query<{ pid: number }>(
        "SELECT pid FROM pg_stat_activity WHERE application_name = $1",
        [app],
      );
      expect(rows).toHaveLength(1);
      await admin.query("SELECT pg_terminate_backend($1)", [rows[0].pid]);
      // 断开期间发布：NOTIFY 丢了
      const job1 = await market.publishJob(
        publishInput(requester.id, "Fridge move"),
      );
      // 重连成功（同一 application_name 的连接回来了），补跑推送 job1
      await vi.waitFor(async () => {
        expect(await countListenerConnections(app)).toBe(1);
      });
      await vi.waitFor(() => expect(pushNotifier.items).toHaveLength(1));
      expect(
        pushNotifier.items.map((n) => ({ userId: n.userId, event: n.event })),
      ).toEqual([
        {
          userId: worker.id,
          event: { kind: "newJobAvailable", jobId: job1.id },
        },
      ]);
      // 断线有日志且不带连接串（脱敏约束）
      expect(logs.join("\n")).toContain("重连成功");
      for (const line of logs) {
        expect(line).not.toContain(withApplicationName(app));
      }

      // (b) 重连后再发布一张新 Job：NOTIFY → trigger → 推送照常工作
      clock.advance(60_000);
      const job2 = await market.publishJob(
        publishInput(requester.id, "Second fridge"),
      );
      await vi.waitFor(() => expect(pushNotifier.items).toHaveLength(2));
      expect(pushNotifier.items[1]?.event).toMatchObject({
        kind: "newJobAvailable",
        jobId: job2.id,
      });
      // 每个 Job 只推一轮：job1 只有一条
      expect(
        pushNotifier.items.filter(
          (n) =>
            n.event.kind === "newJobAvailable" && n.event.jobId === job1.id,
        ),
      ).toHaveLength(1);
    } finally {
      await listener.stop();
      await scheduler.stop();
    }
  });
});

// #216：operator_permission 的两条 CHECK 约束与读回 fail-closed。
// 约束挡不住的脏值（约束被 DROP 后的存量行）不能让用户页面 500，
// 读回时对白名单外的值不放 operatorPermission 键（按普通运营对待）。
describePg("users.operator_permission 的 CHECK 与 fail-closed", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("CHECK 约束：operator 带白名单外权限、非 operator 带权限都被拒绝", async () => {
    // operator + 'admin'：违反 operator_permission 取值白名单。
    const badPermission = pool.query(
      `INSERT INTO users (id, phone, role, operator_permission, created_at)
       VALUES ('op-admin', '+64211234501', 'operator', 'admin', now())`,
    );
    await expect(badPermission).rejects.toMatchObject({ code: "23514" });
    await expect(badPermission).rejects.toThrow(
      /users_operator_permission_check/,
    );

    // worker + 'general'：权限只对 operator 有效（ADR 0006）。
    const wrongRole = pool.query(
      `INSERT INTO users (id, phone, role, operator_permission, created_at)
       VALUES ('worker-perm', '+64211234502', 'worker', 'general', now())`,
    );
    await expect(wrongRole).rejects.toMatchObject({ code: "23514" });
    await expect(wrongRole).rejects.toThrow(
      /users_operator_permission_role_check/,
    );

    // 约束不挡合法行：operator + 白名单内权限、普通用户不设权限。
    await expect(
      pool.query(
        `INSERT INTO users (id, phone, role, operator_permission, created_at)
         VALUES ('op-finance', '+64211234503', 'operator', 'finance', now())`,
      ),
    ).resolves.toBeDefined();
    await expect(
      pool.query(
        `INSERT INTO users (id, phone, role, created_at) VALUES ('worker-plain', '+64211234504', 'worker', now())`,
      ),
    ).resolves.toBeDefined();
  });

  it("读回 fail-closed：脏值不抛错、不放 operatorPermission 键，财务命令 403", async () => {
    // 模拟约束缺失时的脏数据（#373 隔离改造）：不再在共享测试库的
    // public 上裸 DROP / ADD 约束——进程中途被杀会一直缺约束。改在
    // max:1 的独立池上开事务做：pg 归还连接时不结束事务，同池的后续
    // 查询（含 drizzle 仓库）复用同一条在事务里的连接，看得到未提交的
    // 脏行；结束 ROLLBACK 恢复约束、脏行消失。进程被杀时连接断开，
    // 服务端自动回滚，public 的 CHECK 从没真被 DROP 过。
    const txPool = new Pool({ connectionString: pgTestUrl(), max: 1 });
    const txRepo = new PostgresRepository(txPool);
    await txPool.query("BEGIN");
    let user: User | undefined;
    try {
      await txPool.query(
        `ALTER TABLE users DROP CONSTRAINT users_operator_permission_check`,
      );
      await txPool.query(
        `INSERT INTO users (id, phone, role, operator_permission, created_at)
         VALUES ('op-dirty', '+64211234505', 'operator', 'admin', now())`,
      );
      // 脏值不能让用户加载抛错（否则每个页面都 500），只是没有这个键。
      user = await txRepo.getUser("op-dirty");
      expect(user).not.toHaveProperty("operatorPermission");
      expect(await txRepo.getUserByPhone("+64211234505")).not.toHaveProperty(
        "operatorPermission",
      );

      // 没有权限键 = 普通运营：财务命令照常 403（denyIfNotFinance）。
      const commands = commandsFor(user!, marketplace(txRepo));
      for (const call of [
        () => commands.runPayout(),
        () => commands.getLedger(),
      ]) {
        let caught: unknown;
        try {
          await call();
        } catch (error) {
          caught = error;
        }
        expect(caught).not.toBeUndefined();
        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      }
    } finally {
      await txPool.query("ROLLBACK");
      await txPool.end();
    }

    // ROLLBACK 后 public 的约束在、脏行不在（隔离改造没破坏结构）。
    const constraint = await pool.query(
      `SELECT 1 FROM pg_constraint WHERE conname = 'users_operator_permission_check'`,
    );
    expect(constraint.rowCount).toBe(1);
    expect(await repo.getUser("op-dirty")).toBeUndefined();
  });

  /** 用本 describePg 的仓库建 Marketplace（照「两阶段提交」describePg 的 helper）。 */
  function marketplace(repo: Repository): Marketplace {
    return withInstantPayment(createMarketplace({
      clock: new FakeClock(OTP_NOW),
      repo,
      payments: new FakePaymentGateway(),
      notifier: new FakeNotifier(),
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
    }));
  }
});

// #3201：改价并发落败在 PG 侧同样按「调用方确认时的旧价」拒绝（#784），
// 与 InMemory 契约一致（三条场景两边共用）。不包 withInstantPayment：
// 立即到账会把错误的 Top-up 立刻生效，测「不留 pending」必须关掉。
describePg("changeJobPrice 的 expectedPrice 并发拒绝（#3201）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  function marketplace(): Marketplace {
    return createMarketplace({
      clock: new FakeClock(OTP_NOW),
      repo,
      payments: new FakePaymentGateway(),
      notifier: new FakeNotifier(),
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
    });
  }

  function publishInput(requesterId: string): PublishJobInput {
    return {
      requesterId,
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 12_000,
      // 预置 id：PG 夹具不清空 categories（迁移写入预置）。
      categoryId: "general-repair",
      // 发布引导（#1436）：窗口起点距 OTP_NOW（2026-01-05）不超过 60 天。
      timeWindow: {
        start: new Date("2026-01-20T08:00:00.000Z"),
        end: new Date("2026-01-20T12:00:00.000Z"),
      },
    };
  }

  async function topUpsOf(jobId: string) {
    return (await repo.getTopUpsByJobIds([jobId])).get(jobId) ?? [];
  }

  it("并发降到 60 生效后再提交降到 70（expectedPrice=12000）：抛 JobPriceChangedError，top_ups 里没有 pending 的 price_change", async () => {
    const market = marketplace();
    const job = await market.publishJob(publishInput("r1"));
    await market.confirmJobPayment(job.id);
    // 并发方先赢：120 → 60。
    await market.changeJobPrice("r1", job.id, 6_000);
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    const rejection = await market
      .changeJobPrice("r1", job.id, 7_000, undefined, 12_000)
      .then(
        () => {
          throw new Error("expected the stale-price change to be rejected");
        },
        (error: unknown) => error,
      );
    expect(isJobPriceChangedError(rejection)).toBe(true);

    expect((await market.getJob(job.id))?.price).toBe(6_000);
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
    expect(await topUpsOf(job.id)).toEqual([]);
  });

  it("带 expectedPrice 的正常加价（与当前价一致）：照旧记 pending 的 price_change Top-up", async () => {
    const market = marketplace();
    const job = await market.publishJob(publishInput("r1"));
    await market.confirmJobPayment(job.id);

    const result = await market.changeJobPrice(
      "r1",
      job.id,
      13_000,
      undefined,
      12_000,
    );

    expect(result.kind).toBe("topUpPending");
    const topUps = await topUpsOf(job.id);
    expect(topUps).toHaveLength(1);
    expect(topUps[0]).toMatchObject({
      kind: "price_change",
      status: "pending",
      newPrice: 13_000,
    });
    expect((await market.getJob(job.id))?.price).toBe(12_000);
  });

  it("带 expectedPrice 的正常降价（与当前价一致）：照旧立即生效", async () => {
    const market = marketplace();
    const job = await market.publishJob(publishInput("r1"));
    await market.confirmJobPayment(job.id);

    const result = await market.changeJobPrice(
      "r1",
      job.id,
      11_000,
      undefined,
      12_000,
    );

    expect(result.kind).toBe("changed");
    expect((await market.getJob(job.id))?.price).toBe(11_000);
  });
});

// #3558：Stripe webhook 判付款失败与超时对账先后到达（webhook 不再依赖
// 重放补写原因码），两种顺序下 job_payments.failure_reason 都写同一个码
// ——两边共用 failureReasonForSettledIntent；后到的一方不覆盖，settleJobPayment
// 只在本次结算生效时写（#1121）。webhook 方式 = failJobPayment 带映射出的
// 原因码（路由 failed 分支同款调用）；对账方式 = paymentReconcileRule 的
// due 单推进（dueRules 里同款调用）。不包 withInstantPayment：Job 要停在
// pendingPayment 才轮得到这两条路径。
describePg("webhook 与对账先后判付款失败：原因码同一、后到不覆盖（#3558）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  // 对账只处理越过 min(Time Window 开始, publishedAt + 24h) 的单：发布
  // （OTP_NOW 2026-01-05）+ 24h 早于窗口起点（2026-01-20），截止即
  // 2026-01-06，时钟拨到它之后。
  const PAST_DEADLINE = new Date("2026-01-07T08:00:00.000Z");

  function marketplace(payments = new FakePaymentGateway()): Marketplace {
    return createMarketplace({
      clock: new FakeClock(OTP_NOW),
      repo,
      payments,
      notifier: new FakeNotifier(),
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
    });
  }

  function publishInput(): PublishJobInput {
    return {
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 12_000,
      categoryId: "general-repair",
      // 发布引导（#1436）：窗口起点距 OTP_NOW 不超过 60 天。
      timeWindow: {
        start: new Date("2026-01-20T08:00:00.000Z"),
        end: new Date("2026-01-20T12:00:00.000Z"),
      },
    };
  }

  /** 两种失败终态及映射出的原因码（failureReasonForSettledIntent 的口径）。 */
  const FAILED_END_STATES = [
    { status: "requires_payment_method" as const, reason: "card_declined" },
    { status: "canceled" as const, reason: "payment_canceled" },
  ];

  /**
   * 造一张 pendingPayment、付款记录带 intent 的单，网关意图已到目标
   * 失败终态。发布（个人付款分支）自己就会建意图并把 id 补存进付款
   * 记录，Fake 不带 customer 时停在 requires_payment_method；要
   * canceled 就用 fail(id) 把这条意图推过去。
   */
  async function seedJobWithFailedIntent(
    payments: FakePaymentGateway,
    status: "requires_payment_method" | "canceled",
  ): Promise<{ jobId: string; intentId: string }> {
    const job = await marketplace(payments).publishJob(publishInput());
    const intentId = (await repo.getJobPayment(job.id))?.paymentIntentId;
    if (intentId === undefined) {
      throw new Error("publishJob did not persist a payment intent id");
    }
    if (status === "canceled") {
      await payments.fail(intentId);
    }
    return { jobId: job.id, intentId };
  }

  /** webhook 方式：路由 failed 分支同款调用（原因码由共用映射出）。 */
  async function webhookStyleFail(
    payments: FakePaymentGateway,
    jobId: string,
    intentId: string,
    status: "requires_payment_method" | "canceled",
  ): Promise<void> {
    await marketplace(payments).failJobPayment(
      jobId,
      intentId,
      failureReasonForSettledIntent(status),
    );
  }

  /** 对账方式：超时规则按网关状态与同一映射推进。 */
  async function reconcileStyleFail(payments: FakePaymentGateway): Promise<void> {
    await paymentReconcileRule({
      repo,
      payments,
      settle: () => marketplace(payments),
    })(PAST_DEADLINE);
  }

  function alertLines(spy: { mock: { calls: unknown[][] } }): string[] {
    return spy.mock.calls
      .map((call) => call.join(" "))
      .filter((line) => line.startsWith("[ops-alert]"));
  }

  it.each(FAILED_END_STATES)(
    "顺序 A（webhook 先、对账后）：$status 的单两边写同一个码 $reason、账本 0 行",
    async ({ status, reason }) => {
      const payments = new FakePaymentGateway();
      const { jobId, intentId } = await seedJobWithFailedIntent(payments, status);
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});

      await webhookStyleFail(payments, jobId, intentId, status);
      await reconcileStyleFail(payments);

      expect(await repo.getJobPayment(jobId)).toMatchObject({
        status: "failed",
        failureReason: reason,
      });
      expect(await repo.listLedgerEntries()).toEqual([]);
      // 两步都没走岔：岔了会打 mismatch / reconcile 告警
      expect(alertLines(alert)).toEqual([]);
    },
  );

  it.each(FAILED_END_STATES)(
    "顺序 B（对账先、webhook 后）：$status 的单两边写同一个码 $reason、账本 0 行",
    async ({ status, reason }) => {
      const payments = new FakePaymentGateway();
      const { jobId, intentId } = await seedJobWithFailedIntent(payments, status);
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});

      await reconcileStyleFail(payments);
      await webhookStyleFail(payments, jobId, intentId, status);

      expect(await repo.getJobPayment(jobId)).toMatchObject({
        status: "failed",
        failureReason: reason,
      });
      expect(await repo.listLedgerEntries()).toEqual([]);
      expect(alertLines(alert)).toEqual([]);
    },
  );

  it("后到方不覆盖：先写成 requires_action（发布时口径），webhook / 对账后到码不变", async () => {
    const payments = new FakePaymentGateway();
    const { jobId, intentId } = await seedJobWithFailedIntent(payments, "canceled");
    // 发布时口径先把码写成 requires_action（Job 随之转 paymentFailed）
    expect(
      await repo.settleJobPayment(jobId, "failed", [], "requires_action"),
    ).toBe(true);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    await webhookStyleFail(payments, jobId, intentId, "canceled");
    await reconcileStyleFail(payments);

    expect((await repo.getJobPayment(jobId))?.failureReason).toBe(
      "requires_action",
    );
    expect(await repo.listLedgerEntries()).toEqual([]);
    expect(alertLines(alert)).toEqual([]);
  });
});

// #248：organizations / organization_members 的数据库兜底约束。core 层
// （app/core/organization.ts）先挡非法输入，这里的 CHECK 与外键是第二道
// 防线（ADR 0005），直接用 SQL 绕过 core 插入验证数据库会拒绝。
describePg("organizations / organization_members 的 CHECK 与外键", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  /** 先放一行合法组织，让后续插入不被 nzbn 约束先挡。 */
  async function insertValidOrg(id: string): Promise<void> {
    await pool.query(
      `INSERT INTO organizations (id, name, nzbn, created_at)
       VALUES ($1, 'Kiwi Plumbing Ltd', '9429035681278', now())`,
      [id],
    );
  }

  it("CHECK：nzbn 非 13 位 ASCII 数字、gst_number 非 8–9 位 ASCII 数字都被拒绝", async () => {
    const badNzbn = pool.query(
      `INSERT INTO organizations (id, name, nzbn, created_at)
       VALUES ('org-bad-nzbn', 'Kiwi Plumbing Ltd', 'abc', now())`,
    );
    await expect(badNzbn).rejects.toMatchObject({ code: "23514" });
    await expect(badNzbn).rejects.toThrow(/organizations_nzbn_format/);

    // 全角数字不是 ASCII 数字：PG 正则用 [0-9]，与 core 的 ASCII-only 等价。
    const wideNzbn = pool.query(
      `INSERT INTO organizations (id, name, nzbn, created_at)
       VALUES ('org-wide-nzbn', 'Kiwi Plumbing Ltd', '１２３４５６７８９０１２３', now())`,
    );
    await expect(wideNzbn).rejects.toThrow(/organizations_nzbn_format/);

    const badGst = pool.query(
      `INSERT INTO organizations (id, name, nzbn, gst_number, created_at)
       VALUES ('org-bad-gst', 'Kiwi Plumbing Ltd', '9429035681278', '12', now())`,
    );
    await expect(badGst).rejects.toMatchObject({ code: "23514" });
    await expect(badGst).rejects.toThrow(/organizations_gst_number_format/);
  });

  it("CHECK：organization_members.role 只能是 admin / member", async () => {
    await insertValidOrg("org-ok");
    const badRole = pool.query(
      `INSERT INTO organization_members (org_id, user_id, role)
       VALUES ('org-ok', 'user-x', 'superuser')`,
    );
    await expect(badRole).rejects.toMatchObject({ code: "23514" });
    await expect(badRole).rejects.toThrow(/organization_members_role_check/);
  });

  it("CHECK：payment_limit_cents 只能是 NULL 或正整数（#864）", async () => {
    const user = await repo.createUser({
      phone: "+64211234503",
      role: "requester",
    });
    await insertValidOrg("org-ok");
    await pool.query(
      `INSERT INTO organization_members (org_id, user_id, role)
       VALUES ('org-ok', $1, 'member')`,
      [user.id],
    );

    // 0 和负数被 CHECK 拒绝。
    const zero = pool.query(
      `UPDATE organization_members SET payment_limit_cents = 0
       WHERE org_id = 'org-ok' AND user_id = $1`,
      [user.id],
    );
    await expect(zero).rejects.toMatchObject({ code: "23514" });
    await expect(zero).rejects.toThrow(
      /organization_members_payment_limit_positive/,
    );

    const negative = pool.query(
      `UPDATE organization_members SET payment_limit_cents = -1
       WHERE org_id = 'org-ok' AND user_id = $1`,
      [user.id],
    );
    await expect(negative).rejects.toMatchObject({ code: "23514" });
    await expect(negative).rejects.toThrow(
      /organization_members_payment_limit_positive/,
    );

    // NULL（未授权）和正整数放行。
    await expect(
      pool.query(
        `UPDATE organization_members SET payment_limit_cents = 500000
         WHERE org_id = 'org-ok' AND user_id = $1`,
        [user.id],
      ),
    ).resolves.toBeDefined();
    await expect(
      pool.query(
        `UPDATE organization_members SET payment_limit_cents = NULL
         WHERE org_id = 'org-ok' AND user_id = $1`,
        [user.id],
      ),
    ).resolves.toBeDefined();
  });

  it("外键：org_id / user_id 指向不存在的行都被拒绝", async () => {
    const user = await repo.createUser({
      phone: "+64211234501",
      role: "requester",
    });
    await insertValidOrg("org-ok");

    const missingOrg = pool.query(
      `INSERT INTO organization_members (org_id, user_id, role)
       VALUES ('missing-org', $1, 'member')`,
      [user.id],
    );
    await expect(missingOrg).rejects.toMatchObject({ code: "23503" });
    await expect(missingOrg).rejects.toThrow(
      /organization_members_org_id_organizations_id_fk/,
    );

    const missingUser = pool.query(
      `INSERT INTO organization_members (org_id, user_id, role)
       VALUES ('org-ok', 'missing-user', 'member')`,
    );
    await expect(missingUser).rejects.toMatchObject({ code: "23503" });
    await expect(missingUser).rejects.toThrow(
      /organization_members_user_id_users_id_fk/,
    );
  });

  it("合法行放行：nzbn 13 位、gst_number 空或 8–9 位、成员指向真实行", async () => {
    const user = await repo.createUser({
      phone: "+64211234502",
      role: "requester",
    });
    await expect(
      pool.query(
        `INSERT INTO organizations (id, name, nzbn, gst_number, created_at)
         VALUES ('org-a', 'A Ltd', '9429035681278', '12345678', now())`,
      ),
    ).resolves.toBeDefined();
    await expect(
      pool.query(
        `INSERT INTO organizations (id, name, nzbn, created_at)
         VALUES ('org-b', 'B Ltd', '9429035681279', now())`,
      ),
    ).resolves.toBeDefined();
    await expect(
      pool.query(
        `INSERT INTO organization_members (org_id, user_id, role)
         VALUES ('org-a', $1, 'admin')`,
        [user.id],
      ),
    ).resolves.toBeDefined();
  });
});

// #250 AC3 用例的夹具：照 app/auth/commands.test.ts 的 publishInput /
// expectForbidden。
const ORG_NOW = new Date("2026-12-08T08:00:00.000Z");

function orgPublishInput(): PublishJobCommand {
  return {
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price: 10_000,
    categoryId: "general-repair",
    timeWindow: {
      start: new Date("2026-12-09T08:00:00.000Z"),
      end: new Date("2026-12-09T12:00:00.000Z"),
    },
  };
}

/** 命令层抛 data(null, {status:403})，不是 PG 原始错误。 */
async function expectForbidden(label: string, call: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await call();
  } catch (error) {
    caught = error;
  }
  expect(caught, label).not.toBeUndefined();
  expect((caught as { init?: ResponseInit }).init?.status, label).toBe(403);
}

// #250 AC3：PG 的 text 拒绝含 NUL 的串，命令层不先挡就会冒出 PG 原始
// 错误（本文件 createOrganizationWithAdmin 原子性用例已证明）。迁移 0013 的外键要求 actor 和成员都是真实用户，先建。
describePg("PostgreSQL：命令层的非法 id 不冒成 PG 原始错误（#250 AC3）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  function setupPg() {
    const clock = new FakeClock(ORG_NOW);
    const payments = new FakePaymentGateway();
    const marketplace = withInstantPayment(createMarketplace({
      clock,
      repo,
      payments,
      notifier: new FakeNotifier(),
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
    }));
    const organizations = createOrganizations({ repo, clock, payments });
    return { marketplace, payments, organizations };
  }

  it("orgId 含 NUL：addOrganizationMember 与以 Org 名义发布都是 403，不是 PG 原始错误，不扣款", async () => {
    const { marketplace, payments, organizations } = setupPg();
    const requesterUser = await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const requester = commandsFor(requesterUser, marketplace, organizations);

    await expectForbidden("addOrganizationMember 的 orgId 含 NUL", () =>
      requester.addOrganizationMember("a\u0000b", "+64210000011"),
    );
    await expectForbidden("以 Org 名义发布的 orgId 含 NUL", () =>
      requester.publishJob({ ...orgPublishInput(), onBehalfOf: "a\u0000b" }),
    );
  });

  it("orgId 含 NUL：发起绑定付款方式与读掩码也是 403，不是 PG 原始错误，不碰网关（#1242）", async () => {
    const { marketplace, payments, organizations } = setupPg();
    const requesterUser = await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const requester = commandsFor(requesterUser, marketplace, organizations);

    // 命令层必须先过 isValidOrgId：内存 fake 对任何 orgId 都返回查无
    // 成员（403），只有 PG 会因 NUL 抛原始错误——去掉校验这条才会变红。
    await expectForbidden("发起绑定的 orgId 含 NUL", () =>
      requester.startOrganizationPaymentMethodSetup("a\u0000b"),
    );
    await expectForbidden("读掩码的 orgId 含 NUL", () =>
      requester.getOrganizationPaymentMethodSummary("a\u0000b"),
    );
    expect(payments.customers.size).toBe(0);
    expect(payments.setupIntents.size).toBe(0);
  });

  it("以 Org 名义发布（PG 仓库）：requesterId 是 orgId、publishedBy 落库，扣款方是 orgId（AC2）", async () => {
    const { marketplace, payments, organizations } = setupPg();
    const userA = await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const userB = await repo.createUser({
      id: "requester-2",
      phone: "+64210000011",
      role: "requester",
    });
    const a = commandsFor(userA, marketplace, organizations);
    const org = await a.registerOrganization({
      name: "Acme Ltd",
      nzbn: "1234567890123",
    });
    await a.addOrganizationMember(org.id, userB.phone);
    // #866 起普通 Member 以 org 名义发布要管理员先授权（ADR 0010），
    // 否则 403；上限给最大值，本用例只验 PG 仓库的落库路径。
    await a.setOrganizationMemberPaymentLimit(
      org.id,
      userB.id,
      String(MAX_PAYMENT_LIMIT_CENTS),
    );
    // #1125 起以 org 名义发布要 Organization 已绑定付款方式（否则 409）：
    // 先有 Customer 才能写付款方式（#1120 的仓库约束）。
    await repo.setOrganizationStripeCustomer(org.id, "cus_pg_test");
    await repo.setOrganizationPaymentMethod(org.id, "pm_pg_test", null);
    const b = commandsFor(userB, marketplace, organizations);

    const job = await b.publishJob({ ...orgPublishInput(), onBehalfOf: org.id });
    expect(job.requesterId).toBe(org.id);
    expect(job.publishedBy).toBe("requester-2");
    // 价格 10_000 + general-repair 的 Service Fee（预置跟随全局 #2884，5% + $0 = 500）
    // + 支付手续费（#2959，全局 270/30：10500 × 270‰ + 30 = 314）：发布只
    // 创建挂在 Job 上的收款意图，金额是三项合计。
    expect(payments.paymentIntents).toMatchObject([
      { jobId: job.id, amount: 10_814 },
    ]);
    await expect(repo.getJob(job.id)).resolves.toMatchObject({
      requesterId: org.id,
      publishedBy: "requester-2",
    });
    // 发布那一刻用的付款方式落进付款记录（#1125，重放 #1127 用）
    await expect(repo.getJobPayment(job.id)).resolves.toMatchObject({
      customer: { customerId: "cus_pg_test", paymentMethodId: "pm_pg_test" },
    });
  });
});

// WarrantyClaimStore 的 PostgreSQL 适配器（#355）：契约用例与
// InMemoryWarrantyClaimStore（app/core/warranty-claim.test.ts）同一组，
// 加真实库上的端到端与并发插入——partial unique index（迁移 0014）是
// 「同一 Assignment 至多一张未结 Claim」并发下的最终防线。生产组装
//（commandsFor 接入）在 #356，这里跑通 core + 适配器。
const CLAIM_NOW = new Date("2026-12-08T08:00:00.000Z");

function assert(condition: boolean): asserts condition {
  if (!condition) {
    throw new Error("assertion failed");
  }
}

/** 从 spy 记录里按运行时形状取出 SQL 文本与参数：pg 驱动对 select 调
 *  的是 query(config, params)，config.text 是占位符形式的 SQL；rowMode、
 *  types 是驱动配置，不带去 EXPLAIN。pool.query 重载多、mock.calls 推
 *  不出类型，这里不用 as 断言，形状不对就抛错。（#1399 引入，#3485 起
 *  各 EXPLAIN 用例共用，放文件顶层。） */
function sqlAndValuesOf(call: unknown[]): {
  text: string;
  values: unknown[];
} {
  const [config, values] = call;
  if (
    typeof config !== "object" ||
    config === null ||
    !("text" in config) ||
    typeof config.text !== "string"
  ) {
    throw new Error(
      `spy 记录不是 query(config, params) 形状：${JSON.stringify(config)}`,
    );
  }
  if (!Array.isArray(values)) {
    throw new Error("spy 记录缺第 2 个实参（参数数组）");
  }
  return { text: config.text, values };
}

/** 递归收集 EXPLAIN 计划每个节点的 Node Type 与 Index Name（节点没有
 *  Index Name 记空串，两个数组按节点下标对齐）；relationNames 传入时
 *  同时收 Relation Name，与 nodeTypes 下标对齐（判断 Seq Scan 扫的是
 *  哪张表用，#3485）。 */
function collectPlanNodes(
  node: unknown,
  nodeTypes: string[],
  indexNames: string[],
  relationNames?: string[],
): void {
  if (
    typeof node !== "object" ||
    node === null ||
    !("Node Type" in node) ||
    typeof node["Node Type"] !== "string"
  ) {
    throw new Error(`查询计划节点缺 Node Type：${JSON.stringify(node)}`);
  }
  nodeTypes.push(node["Node Type"]);
  const indexName = "Index Name" in node ? node["Index Name"] : "";
  indexNames.push(typeof indexName === "string" ? indexName : "");
  if (relationNames) {
    // 与 nodeTypes 按下标对齐：没有 Relation Name 的节点（Hash、BitmapOr
    // 等）记空串，否则下标错位，Seq Scan 会对到别的表名或 undefined
    const relation = "Relation Name" in node ? node["Relation Name"] : "";
    relationNames.push(typeof relation === "string" ? relation : "");
  }
  if ("Plans" in node && Array.isArray(node.Plans)) {
    for (const child of node.Plans) {
      collectPlanNodes(child, nodeTypes, indexNames, relationNames);
    }
  }
}

describePg("PostgresWarrantyClaimStore（#355）", () => {
  let pool: Pool;
  let store: PostgresWarrantyClaimStore;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    store = new PostgresWarrantyClaimStore(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  /**
   * 契约用例用固定的 assignment id 直接插 Claim
   *（warranty-claim-contract.ts 的 newClaim），先把对应的 Assignment 行
   * 备好满足外键；真实流程里 Assignment 一定先于 Claim 存在。
   */
  async function seedContractAssignments() {
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at)
       VALUES
         ('assignment-1', 'job-1', 'worker-1', 'requester-1', 'accepted', $1),
         ('assignment-2', 'job-2', 'worker-1', 'requester-1', 'accepted', $1),
         ('assignment-3', 'job-3', 'worker-1', 'requester-1', 'accepted', $1),
         ('assignment-4', 'job-4', 'worker-1', 'requester-1', 'accepted', $1)`,
      [CLAIM_NOW],
    );
  }

  warrantyClaimStoreContract("PostgresWarrantyClaimStore", async () => ({
    store,
    // transitionWithEntries（#331）写下的账：用共享同一 pool 的仓库读。
    ledger: () => new PostgresRepository(pool).listLedgerEntries(),
    // 质保 Dispute 驳回留痕只存不显示（#3242，port 上没有读）：契约用例
    // 直接 SQL 读表，可空列 NULL 读回时不带该键；按写入顺序。
    verdictRejections: async (): Promise<WarrantyDisputeVerdictRejection[]> => {
      const { rows } = await pool.query<{
        dispute_id: string;
        claim_id: string;
        verdict_kind: WarrantyDisputeVerdictRejection["verdictKind"];
        amount_cents: string | null;
        submitted_by: string;
        submitted_at: Date;
        rejected_by: string;
        rejected_at: Date;
      }>(
        "SELECT dispute_id, claim_id, verdict_kind, amount_cents, submitted_by, submitted_at, rejected_by, rejected_at FROM warranty_dispute_verdict_rejections ORDER BY seq",
      );
      return rows.map((row) => ({
        disputeId: row.dispute_id,
        claimId: row.claim_id,
        verdictKind: row.verdict_kind,
        // bigint 裸查回来是字符串，转回 core 的分（number）
        ...(row.amount_cents === null
          ? {}
          : { amountCents: Number(row.amount_cents) }),
        submittedBy: row.submitted_by,
        submittedAt: row.submitted_at,
        rejectedBy: row.rejected_by,
        rejectedAt: row.rejected_at,
      }));
    },
    reset: seedContractAssignments,
  }));

  // #3862：recoveryEventsForWorkers 是奖金候选页 225 人的 Recovery 事件的
  // 批量读，查库次数必须是常数——一条查询拿全部候选人的事件，不随人数
  // 或全平台事件数增长（改回逐人查会随人数线性涨）。契约用例只断言返回
  // 空 Map，「空数组与非法 id 不碰存储」由这里的 pool.query 计数锁住；
  // 混入含 NUL 的 id 时不滤掉会让 PG 抛 22021。写法同
  // lossEventsForWorkers（#3861）。
  it("recoveryEventsForWorkers 查库次数是常数：1 个和多个工人都是 1 次，空数组与全是非法 id 0 次；混合时仍是 1 次（#3862 验收标准 1）", async () => {
    const RECOVERY_AT = new Date("2026-12-11T09:00:00.000Z");
    // Recovery 事件只追加、不设外键，这里直接按行插入（不走 Claim 流转）。
    await pool.query(
      `INSERT INTO warranty_recovery_events (claim_id, worker_id, cause, source, at)
       VALUES ('claim-1', 'worker-1', 'refused', 'guarantee', $1),
              ('claim-2', 'worker-2', 'timedOut', 'reassignedRepair', $1)`,
      [RECOVERY_AT],
    );
    const eventOfWorker1 = [
      {
        claimId: "claim-1",
        workerId: "worker-1",
        cause: "refused",
        source: "guarantee",
        at: RECOVERY_AT,
      },
    ];
    const eventOfWorker2 = [
      {
        claimId: "claim-2",
        workerId: "worker-2",
        cause: "timedOut",
        source: "reassignedRepair",
        at: RECOVERY_AT,
      },
    ];

    const query = vi.spyOn(pool, "query");
    try {
      expect(await store.recoveryEventsForWorkers(["worker-1"])).toEqual(
        new Map([["worker-1", eventOfWorker1]]),
      );
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();

      // 多个工人（有事件的、没事件的、重复传的）：仍是一条查询
      expect(
        await store.recoveryEventsForWorkers([
          "worker-2",
          "worker-9",
          "worker-1",
          "worker-2",
        ]),
      ).toEqual(
        new Map([
          ["worker-1", eventOfWorker1],
          ["worker-2", eventOfWorker2],
        ]),
      );
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();

      expect(await store.recoveryEventsForWorkers([])).toEqual(new Map());
      expect(
        await store.recoveryEventsForWorkers(["a\0b", "../x", "x".repeat(500)]),
      ).toEqual(new Map());
      expect(query).toHaveBeenCalledTimes(0);
      query.mockClear();

      // 逐类单独传也一样：每一类恶意输入都在查库之前被滤掉。去掉
      // isPlausibleId 过滤后，含 NUL 的抛 22021，其余各类各多 1 次查库。
      for (const { label, value } of allMaliciousStrings) {
        expect(
          await store.recoveryEventsForWorkers([value]),
          label,
        ).toEqual(new Map());
        expect(query, label).toHaveBeenCalledTimes(0);
      }
      query.mockClear();

      // 混合：非法的被忽略，合法的照常查出，仍是一条查询、不抛错
      expect(
        await store.recoveryEventsForWorkers(["a\0b", "worker-2", "../x"]),
      ).toEqual(new Map([["worker-2", eventOfWorker2]]));
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });

  // #1568：listByAssignment / listByWorker 给 Worker 的 Assignment 详情页
  //（#1569）和列表徽章（#1570）用，查库次数必须是常数。契约只看结果，
  // 这里 spy 连接池证明「id 形状不对在查库前就返回空数组、合法调用只发
  // 一条 SQL」（写法同 listOrganizationsForUser）。
  /** PG 专属用例的 Claim，字段同契约的 newClaim；worker-1 之外要显式传。 */
  function claimOf(assignmentId: string, workerId = "worker-1"): NewWarrantyClaim {
    return {
      assignmentId,
      jobId: `job-${assignmentId}`,
      requesterId: "requester-1",
      workerId,
      description: { text: "Leaking again", lang: "en" },
      status: "open",
      raisedAt: CLAIM_NOW,
    };
  }

  /** #1594：该 Assignment 上的一张 Claim（refused）另派给被另派的新 Worker。 */
  async function seedRepairFor(assignmentId: string, workerId = "worker-2") {
    const claim = await store.insert(claimOf(assignmentId));
    await store.transition(claim.id, ["open"], {
      status: "refused",
      respondedAt: CLAIM_NOW,
    });
    await store.assignRepair(
      claim.id,
      ["refused", "timedOut"],
      { status: "reassigned" },
      {
        claimId: claim.id,
        jobId: `job-${assignmentId}`,
        workerId,
        fee: 5_000,
        status: "assigned",
        assignedBy: "operator-1",
        assignedAt: CLAIM_NOW,
      },
      { jobId: `job-${assignmentId}`, limit: 10_000 },
    );
    return claim;
  }

  // 返修单先落一张（#1594 的 listRepairsByWorker），证明空数组不是「没数据」。
  it.each(allMaliciousStrings)(
    "listByAssignment / listByWorker / listRepairsByWorker：形状不对的 id（$label）返回 []，pool.query 一次都没调（#1568 / #1594 验收标准 2）",
    async ({ value }) => {
      await seedContractAssignments();
      await store.insert(claimOf("assignment-1"));
      await seedRepairFor("assignment-2");
      const query = vi.spyOn(pool, "query");
      try {
        await expect(store.listByAssignment(value)).resolves.toEqual([]);
        await expect(store.listByWorker(value)).resolves.toEqual([]);
        await expect(store.listRepairsByWorker(value)).resolves.toEqual([]);
        expect(query).not.toHaveBeenCalled();
      } finally {
        query.mockRestore();
      }
    },
  );

  it("listByAssignment / listByWorker 一次调用只发一条 SQL，不随 Claim 数增长（#1568 验收标准 2）", async () => {
    await seedContractAssignments();
    // assignment-1 两张（一张已 refused、一张未结），都归 worker-1；
    // worker-1 在 assignment-2 上还有一张，worker-2 在 assignment-3、4 上各一张
    const ended = await store.insert(claimOf("assignment-1"));
    await store.transition(ended.id, ["open"], {
      status: "refused",
      respondedAt: CLAIM_NOW,
    });
    const open = await store.insert(claimOf("assignment-1"));
    const onAssignment2 = await store.insert(claimOf("assignment-2"));
    await store.insert(claimOf("assignment-3", "worker-2"));
    await store.insert(claimOf("assignment-4", "worker-2"));

    const query = vi.spyOn(pool, "query");
    try {
      const byAssignment = await store.listByAssignment("assignment-1");
      expect(query).toHaveBeenCalledTimes(1);
      expect(byAssignment.map((claim) => claim.id)).toEqual([ended.id, open.id]);
      query.mockClear();

      const ofWorker1 = await store.listByWorker("worker-1");
      expect(query).toHaveBeenCalledTimes(1);
      expect(ofWorker1.map((claim) => claim.id)).toEqual([
        ended.id,
        open.id,
        onAssignment2.id,
      ]);
      query.mockClear();

      expect(await store.listByWorker("worker-2")).toHaveLength(2);
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();

      expect(await store.listByAssignment("assignment-4")).toHaveLength(1);
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();

      // 没有 Claim 的 id 同样只发一条
      expect(await store.listByWorker("worker-nobody")).toEqual([]);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });

  // #1594：listRepairsByWorker 给 Worker 列表的返修分组用，查库次数同样是
  // 常数——返修单 1 张和 3 张时都只发一条 SQL（inner join 一次带上 Claim，
  // 不逐条查）。
  it("listRepairsByWorker：返修单 1 张和 3 张时一次调用都只发一条 SQL，每条带上的 Claim 就是 repair.claimId 那张（#1594 验收标准 2）", async () => {
    await seedContractAssignments();
    const query = vi.spyOn(pool, "query");
    try {
      const first = await seedRepairFor("assignment-1");
      const claimIds = [first.id];
      query.mockClear();
      const withOne = await store.listRepairsByWorker("worker-2");
      expect(query).toHaveBeenCalledTimes(1);
      expect(withOne.map((entry) => entry.repair.claimId)).toEqual(claimIds);
      expect(withOne.map((entry) => entry.claim.id)).toEqual(claimIds);

      claimIds.push(
        (await seedRepairFor("assignment-2")).id,
        (await seedRepairFor("assignment-3")).id,
      );
      // 别人的返修单不计入
      await seedRepairFor("assignment-4", "worker-3");
      query.mockClear();
      const withThree = await store.listRepairsByWorker("worker-2");
      expect(query).toHaveBeenCalledTimes(1);
      // 最新派的在前；每条带上它自己的 Claim
      const newestFirst = [...claimIds].reverse();
      expect(withThree.map((entry) => entry.repair.claimId)).toEqual(newestFirst);
      expect(withThree.map((entry) => entry.claim.id)).toEqual(newestFirst);

      query.mockClear();
      expect(await store.listRepairsByWorker("worker-3")).toHaveLength(1);
      expect(query).toHaveBeenCalledTimes(1);

      // 没有返修单的 Worker 同样只发一条
      query.mockClear();
      expect(await store.listRepairsByWorker("worker-nobody")).toEqual([]);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });

  /**
   * 用本节的池建 Marketplace；PG 预置 categories 由迁移 0007 写入。
   * dueRules（#758 起超时 e2e 用）照生产组装注册 Warranty 超时规则。
   */
  function marketplace(
    clock: FakeClock,
    dueRules?: Array<(now: Date) => Promise<void>>,
  ): Marketplace {
    return withInstantPayment(createMarketplace({
      clock,
      repo: new PostgresRepository(pool),
      payments: new FakePaymentGateway(),
      notifier: new FakeNotifier(),
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
      dueRules,
    }));
  }

  async function acceptedAssignment(clock: FakeClock) {
    const market = marketplace(clock);
    const job = await market.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2026-12-09T08:00:00.000Z"),
        end: new Date("2026-12-09T12:00:00.000Z"),
      },
    });
    const assignment = await market.grab("w1", job.id);
    // #1615：签到最早在 Time Window 开始前 1 小时，签到前拨到开放时刻
    //（时钟已在开放时刻之后则不动），签完恢复进 helper 时的时刻——
    // 后续流程与断言都锚定原来的时钟。
    const opensAt = checkInOpensAt(job.timeWindow);
    const clockBefore = clock.now();
    if (clockBefore.getTime() < opensAt.getTime()) {
      clock.set(opensAt);
    }
    await market.checkIn("w1", assignment.id, {
      beforePhotos: [{
        data: new TextEncoder().encode("before-photo-bytes"),
        capturedAt: clock.now(),
      }],
    });
    clock.set(clockBefore);
    await market.submitCompletionEvidence("w1", assignment.id, {
      photos: [
        {
          data: new TextEncoder().encode("after-photo-bytes-1"),
          capturedAt: clock.now(),
        },
        {
          data: new TextEncoder().encode("after-photo-bytes-2"),
          capturedAt: clock.now(),
        },
      ],
      note: { text: "Fridge moved.", lang: "en" },
    });
    await market.accept("r1", assignment.id);
    return { job, assignment };
  }

  it("端到端：accepted Assignment 上 raise → accept → submitRepair → confirm，状态、时间戳与中文正文原样落库", async () => {
    const clock = new FakeClock(CLAIM_NOW);
    const { assignment } = await acceptedAssignment(clock);
    const claims = createWarrantyClaims({
      clock,
      repo: new PostgresRepository(pool),
      store,
      // 质保期 Dispute 的照片上传（#1334）：门槛里用内存存储
      photos: new InMemoryPhotoStore(),
    });

    const raised = await claims.raise("r1", assignment.id, {
      text: "水龙头又漏了／麻烦再看一下",
      lang: "zh-CN",
    });
    clock.advance(60_000);
    await claims.accept("w1", raised.id);
    clock.advance(60_000);
    await claims.submitRepair("w1", raised.id, { photos: [PNG_BYTES] });
    clock.advance(60_000);
    await claims.confirm("r1", raised.id);

    const closed = await store.get(raised.id);
    expect(closed?.status).toBe("closed");
    expect(closed?.description).toEqual({
      text: "水龙头又漏了／麻烦再看一下",
      lang: "zh-CN",
    });
    expect(closed?.raisedAt).toEqual(CLAIM_NOW);
    expect(closed?.respondedAt).toEqual(new Date(CLAIM_NOW.getTime() + 60_000));
    expect(closed?.repairSubmittedAt).toEqual(
      new Date(CLAIM_NOW.getTime() + 120_000),
    );
    expect(closed?.closedAt).toEqual(new Date(CLAIM_NOW.getTime() + 180_000));
    expect(await claims.listPending()).toEqual([]);
  });

  it("并发两次 raise（两个连接）：partial unique index 只放一张过，另一张转成业务错误，库里只有一张未结 Claim", async () => {
    const clock = new FakeClock(CLAIM_NOW);
    const { job, assignment } = await acceptedAssignment(clock);

    const poolB = new Pool({ connectionString: pgTestUrl() });
    try {
      const storeB = new PostgresWarrantyClaimStore(poolB);
      const newClaim = {
        assignmentId: assignment.id,
        jobId: job.id,
        requesterId: "r1",
        workerId: "w1",
        description: { text: "Leaking again", lang: "en" },
        status: "open" as const,
        raisedAt: CLAIM_NOW,
      };
      const results = await Promise.allSettled([
        store.insert(newClaim),
        storeB.insert(newClaim),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const failure = rejected[0];
      assert(failure?.status === "rejected");
      expect(failure.reason).toBeInstanceOf(WarrantyClaimAlreadyOpenError);
      const saved = fulfilled[0];
      assert(saved?.status === "fulfilled");
      expect((await store.findOpenByAssignment(assignment.id))?.id).toBe(
        saved.value.id,
      );
    } finally {
      await poolB.end();
    }
  });

  it("reassigned 期间两个连接同时 insert（#1685）：两张都被拒，库里仍只有另派的那一张", async () => {
    const clock = new FakeClock(CLAIM_NOW);
    const { job, assignment } = await acceptedAssignment(clock);
    const repo = new PostgresRepository(pool);
    // 被指派的另一名 Worker 要是真实存在的账号（core 用 getUser 校验角色）
    await repo.createUser({
      id: "worker-repair",
      phone: "+64219942001",
      role: "worker",
    });
    const claims = createWarrantyClaims({
      clock,
      repo,
      store,
      photos: new InMemoryPhotoStore(),
    });
    const raised = await claims.raise("r1", assignment.id, {
      text: "Tap is leaking again.",
      lang: "en",
    });
    await claims.refuse("w1", raised.id);
    await claims.assignRepair("op-finance", raised.id, "worker-repair", "50.00");
    expect((await store.get(raised.id))?.status).toBe("reassigned");

    const poolB = new Pool({ connectionString: pgTestUrl() });
    try {
      const storeB = new PostgresWarrantyClaimStore(poolB);
      const newClaim = {
        assignmentId: assignment.id,
        jobId: job.id,
        requesterId: "r1",
        workerId: "w1",
        description: { text: "Leaking again", lang: "en" },
        status: "open" as const,
        raisedAt: CLAIM_NOW,
      };
      const results = await Promise.allSettled([
        store.insert(newClaim),
        storeB.insert(newClaim),
      ]);
      // reassigned 也在挡住发起的状态集合里：两张全部被拒
      const rejected = results.filter((r) => r.status === "rejected");
      expect(rejected).toHaveLength(2);
      for (const failure of rejected) {
        assert(failure?.status === "rejected");
        expect(failure.reason).toBeInstanceOf(WarrantyClaimAlreadyOpenError);
      }
      // 失败路径不留写入：该 Assignment 仍只有另派的那一张
      const claimsOnAssignment = await store.listByAssignment(assignment.id);
      expect(claimsOnAssignment.map((claim) => claim.id)).toEqual([raised.id]);
    } finally {
      await poolB.end();
    }
  });

  it("取消另派后两个连接同时 insert（#1685）：partial unique index 只放一张过，库里只有一张未结 Claim", async () => {
    const clock = new FakeClock(CLAIM_NOW);
    const { job, assignment } = await acceptedAssignment(clock);
    const repo = new PostgresRepository(pool);
    await repo.createUser({
      id: "worker-repair",
      phone: "+64219942001",
      role: "worker",
    });
    const claims = createWarrantyClaims({
      clock,
      repo,
      store,
      photos: new InMemoryPhotoStore(),
    });
    const raised = await claims.raise("r1", assignment.id, {
      text: "Tap is leaking again.",
      lang: "en",
    });
    await claims.refuse("w1", raised.id);
    await claims.assignRepair("op-finance", raised.id, "worker-repair", "50.00");
    // 取消另派：Claim 退回 refused，挡住发起的状态清掉了
    await claims.cancelRepair("op-finance", raised.id);
    expect((await store.get(raised.id))?.status).toBe("refused");

    const poolB = new Pool({ connectionString: pgTestUrl() });
    try {
      const storeB = new PostgresWarrantyClaimStore(poolB);
      const newClaim = {
        assignmentId: assignment.id,
        jobId: job.id,
        requesterId: "r1",
        workerId: "w1",
        description: { text: "Leaking again", lang: "en" },
        status: "open" as const,
        raisedAt: CLAIM_NOW,
      };
      const results = await Promise.allSettled([
        store.insert(newClaim),
        storeB.insert(newClaim),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const failure = rejected[0];
      assert(failure?.status === "rejected");
      expect(failure.reason).toBeInstanceOf(WarrantyClaimAlreadyOpenError);
      const saved = fulfilled[0];
      assert(saved?.status === "fulfilled");
      // 库里正好两张：退回 refused 的旧张 + 并发下只成一张的新张
      const claimsOnAssignment = await store.listByAssignment(assignment.id);
      expect(claimsOnAssignment.map((claim) => claim.id)).toEqual([
        raised.id,
        saved.value.id,
      ]);
      expect((await store.findOpenByAssignment(assignment.id))?.id).toBe(
        saved.value.id,
      );
    } finally {
      await poolB.end();
    }
  });

  it("refused 的 Claim 被另派与同一 Assignment 再发起并发（#1685）：两个连接恰好一边成功，挡住发起的 Claim 只有一张", async () => {
    const clock = new FakeClock(CLAIM_NOW);
    const { job, assignment } = await acceptedAssignment(clock);
    const repo = new PostgresRepository(pool);
    await repo.createUser({
      id: "worker-repair",
      phone: "+64219942001",
      role: "worker",
    });
    const claims = createWarrantyClaims({
      clock,
      repo,
      store,
      photos: new InMemoryPhotoStore(),
    });
    const raised = await claims.raise("r1", assignment.id, {
      text: "Tap is leaking again.",
      lang: "en",
    });
    await claims.refuse("w1", raised.id);

    const poolB = new Pool({ connectionString: pgTestUrl() });
    try {
      const storeB = new PostgresWarrantyClaimStore(poolB);
      const [assigned, inserted] = await Promise.allSettled([
        claims.assignRepair("op-finance", raised.id, "worker-repair", "50.00"),
        storeB.insert({
          assignmentId: assignment.id,
          jobId: job.id,
          requesterId: "r1",
          workerId: "w1",
          description: { text: "Leaking again", lang: "en" },
          status: "open" as const,
          raisedAt: CLAIM_NOW,
        }),
      ]);
      // 恰好一边成功；输的一边各按自己的错误类型拒
      expect(
        [assigned, inserted].filter((r) => r.status === "fulfilled"),
      ).toHaveLength(1);
      if (assigned.status === "rejected") {
        expect(assigned.reason).toBeInstanceOf(WarrantyClaimStateError);
        expect((await store.get(raised.id))?.status).toBe("refused");
        expect(await store.getRepairByClaim(raised.id)).toBeUndefined();
      } else {
        assert(inserted.status === "rejected");
        expect(inserted.reason).toBeInstanceOf(WarrantyClaimAlreadyOpenError);
      }
      const blocking = (await store.listByAssignment(assignment.id)).filter(
        (claim) =>
          ["open", "accepted", "repairSubmitted", "reassigned"].includes(
            claim.status,
          ),
      );
      expect(blocking).toHaveLength(1);
    } finally {
      await poolB.end();
    }
  });

  it("发起插入撞上持 Assignment 锁、正推进 reassigned 的指派：排队等锁后转 WarrantyClaimAlreadyOpenError，不死锁", async () => {
    // 确定性复现 #1685 并发用例在 CI 上偶发的死锁：屏障事务照 assignRepair
    // 的顺序先锁 Assignment 行，等插入确实卡在锁上，再把 refused 推进
    // reassigned 并提交。插入若不先锁 Assignment 行，就会先在 partial
    // unique index 里占位、再卡在外键检查上，屏障的 UPDATE 反过来等它
    // ——PG 报 deadlock detected，两边之一失败。屏障用裸 SQL 只模拟加锁
    // 顺序与状态推进，不走 assignRepair 全流程（不写返修单）。
    const clock = new FakeClock(CLAIM_NOW);
    const { job, assignment } = await acceptedAssignment(clock);
    const repo = new PostgresRepository(pool);
    const claims = createWarrantyClaims({
      clock,
      repo,
      store,
      photos: new InMemoryPhotoStore(),
    });
    const raised = await claims.raise("r1", assignment.id, {
      text: "Tap is leaking again.",
      lang: "en",
    });
    await claims.refuse("w1", raised.id);

    const barrier = await pool.connect();
    const poolB = new Pool({ connectionString: pgTestUrl() });
    let open = false;
    try {
      await barrier.query("BEGIN");
      open = true;
      await barrier.query(
        "SELECT id FROM assignments WHERE id = $1 FOR UPDATE",
        [assignment.id],
      );
      const barrierPid = (
        await barrier.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      ).rows[0].pid;
      const inserted = new PostgresWarrantyClaimStore(poolB)
        .insert({
          assignmentId: assignment.id,
          jobId: job.id,
          requesterId: "r1",
          workerId: "w1",
          description: { text: "Leaking again", lang: "en" },
          status: "open" as const,
          raisedAt: CLAIM_NOW,
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      await vi.waitFor(
        async () => {
          const { rows } = await pool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database()
               AND pid <> $1
               AND wait_event_type = 'Lock'`,
            [barrierPid],
          );
          expect(rows[0].n).toBe(1);
        },
        { timeout: 5_000 },
      );
      await barrier.query(
        "UPDATE warranty_claims SET status = 'reassigned' WHERE id = $1",
        [raised.id],
      );
      await barrier.query("COMMIT");
      open = false;
      expect(await inserted).toBeInstanceOf(WarrantyClaimAlreadyOpenError);
      expect((await store.get(raised.id))?.status).toBe("reassigned");
      expect(await store.listByAssignment(assignment.id)).toHaveLength(1);
    } finally {
      if (open) await barrier.query("ROLLBACK").catch(() => {});
      barrier.release();
      await poolB.end();
    }
  });

  it("端到端 + 并发（#331）：refused 的 Claim 两个连接同时 guarantee，恰好一个成功，账本只多两条", async () => {
    const clock = new FakeClock(CLAIM_NOW);
    const { assignment } = await acceptedAssignment(clock);
    const repo = new PostgresRepository(pool);
    const claims = createWarrantyClaims({
      clock,
      repo,
      store,
      photos: new InMemoryPhotoStore(),
    });
    const raised = await claims.raise("r1", assignment.id, {
      text: "Tap is leaking again.",
      lang: "en",
    });
    await claims.refuse("w1", raised.id);
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    const poolB = new Pool({ connectionString: pgTestUrl() });
    try {
      const storeB = new PostgresWarrantyClaimStore(poolB);
      const claimsB = createWarrantyClaims({
        clock,
        repo: new PostgresRepository(poolB),
        store: storeB,
        photos: new InMemoryPhotoStore(),
      });
      const results = await Promise.allSettled([
        claims.guarantee("op-finance", raised.id, "80.00"),
        claimsB.guarantee("op-finance", raised.id, "80.00"),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const failure = rejected[0];
      assert(failure?.status === "rejected");
      expect(failure.reason).toBeInstanceOf(WarrantyClaimStateError);
    } finally {
      await poolB.end();
    }

    const guaranteed = await store.get(raised.id);
    expect(guaranteed?.status).toBe("guaranteed");
    // 执行 Operator 落在 Claim 上（R5-19），不进分录 memo
    expect(guaranteed?.guaranteedBy).toBe("op-finance");
    // 只有一次赔付的账：两条（Guarantee 赔付 + Recovery），没有第三次写入。
    const entries = await repo.listLedgerEntries();
    expect(entries).toHaveLength(ledgerBefore + 2);
    const [payout, recovery] = entries.slice(-2);
    expect(payout).toMatchObject({
      from: "GUARANTEE",
      to: "REQUESTER:r1",
      amount: 8_000,
      jobId: raised.jobId,
    });
    expect(payout.memo).toBe(
      `Guarantee payout for warranty claim ${raised.id}`,
    );
    expect(recovery).toMatchObject({
      from: "RECOVERY:w1",
      to: "GUARANTEE",
      amount: 8_000,
      jobId: raised.jobId,
    });
  });

  it("端到端 + 并发（#1337 拆 4c-1）：提交驳回裁决后两个连接同时财务确认，恰好一个成功，账本一条不多", async () => {
    const clock = new FakeClock(CLAIM_NOW);
    const { assignment } = await acceptedAssignment(clock);
    const repo = new PostgresRepository(pool);
    const claims = createWarrantyClaims({
      clock,
      repo,
      store,
      photos: new InMemoryPhotoStore(),
    });
    const raised = await claims.raise("r1", assignment.id, {
      text: "Tap is leaking again.",
      lang: "en",
    });
    await claims.refuse("w1", raised.id);
    await claims.raiseDispute("r1", raised.id, {
      statement: { text: "Refused but the tap still leaks.", lang: "en" },
      photos: [],
    });
    const submitted = await claims.submitDisputeVerdict("op-1", raised.id, {
      kind: "reject",
    });
    assert(submitted.submittedAt !== undefined);
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    const poolB = new Pool({ connectionString: pgTestUrl() });
    try {
      const [first, second] = await Promise.all([
        store.confirmDispute(submitted.id, {
          confirmedBy: "op-finance-1",
          expectedSubmittedAt: submitted.submittedAt,
          resolvedAt: clock.now(),
        }),
        new PostgresWarrantyClaimStore(poolB).confirmDispute(submitted.id, {
          confirmedBy: "op-finance-2",
          expectedSubmittedAt: submitted.submittedAt,
          resolvedAt: clock.now(),
        }),
      ]);
      // 恰好一个拿到确认后的记录，另一个在行锁后重判条件得 0 行拿
      // undefined（确认是终局动作，不存在第二次写入）
      expect([first, second].filter((r) => r !== undefined)).toHaveLength(1);
    } finally {
      await poolB.end();
    }

    const stored = await store.getDisputeByClaim(raised.id);
    const winner = stored?.confirmedBy;
    expect(winner === "op-finance-1" || winner === "op-finance-2").toBe(true);
    expect(stored?.submittedBy).toBe("op-1");
    expect(stored?.resolvedAt).toBeInstanceOf(Date);
    // 确认只留痕：账本一条不多（驳回结案不写账，验收标准 1）
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
  });

  it("「同一人」的判断在条件 UPDATE 里、不先读再写（#1337 拆 4c-1）：确认的 UPDATE 等行锁期间提交人被改成确认人本人，放行后重新判定，返回 undefined、确认留痕不动", async () => {
    await seedContractAssignments();
    const claim = await store.insert(claimOf("assignment-1"));
    const refused = await store.transition(claim.id, ["open"], {
      status: "refused",
      respondedAt: CLAIM_NOW,
    });
    assert(refused !== undefined);
    const dispute = await store.insertDispute({
      claimId: refused.id,
      assignmentId: "assignment-1",
      jobId: `job-${"assignment-1"}`,
      raisedBy: "requester-1",
      raisedAt: CLAIM_NOW,
      statement: { text: "Refused but the tap still leaks", lang: "en" },
      photoRefs: [],
    });
    // 提交时是另一个人：先读再写的实现会按这份快照放行，等到行锁之后
    // 照常写入确认。去掉 confirmDispute 的 where 里的 submitted_by <>
    // confirmedBy（改成先 SELECT 再判断），这条用例变红。
    await store.submitDisputeVerdict(dispute.id, {
      kind: "reject",
      submittedBy: "op-2",
      submittedAt: CLAIM_NOW,
    });
    const ledger = new PostgresRepository(pool);
    const ledgerBefore = await ledger.listLedgerEntries();
    // 确认走独立的连接池并带 application_name：同库里可能还有别的用例
    //（含并行 worker）的连接在等锁，按名字只数被测的这一条（写法照
    // Job Dispute 的 #1608 验收标准 3 用例）。
    const APP = "warranty-dispute-four-eyes";
    const poolB = new Pool({
      connectionString: pgTestUrl(),
      max: 1,
      application_name: APP,
    });
    const lockerPool = new Pool({ connectionString: pgTestUrl(), max: 1 });
    type ConfirmOutcome =
      | { ok: true; value: WarrantyDispute | undefined }
      | { ok: false; error: unknown };
    try {
      const storeB = new PostgresWarrantyClaimStore(poolB);
      // 预热连接（写法同 #247 的并发用例）：冷启动建连接的耗时会错开并发
      await poolB.query("select 1");
      const locker = await lockerPool.connect();
      let outcome: Promise<ConfirmOutcome> | undefined;
      let released = false;
      try {
        // 另一条连接把提交人改成确认人本人，先不提交：持有这一行的锁
        await locker.query("BEGIN");
        await locker.query(
          "UPDATE warranty_disputes SET submitted_by = 'op-finance' WHERE id = $1",
          [dispute.id],
        );
        outcome = storeB
          .confirmDispute(dispute.id, {
            confirmedBy: "op-finance",
            expectedSubmittedAt: CLAIM_NOW,
            resolvedAt: CLAIM_NOW,
          })
          .then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          );
        // 确认的 UPDATE 卡在行锁上，才说明判断落在写入这一步
        await vi.waitFor(async () => {
          const { rows } = await pool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE application_name = $1 AND wait_event_type = 'Lock'`,
            [APP],
          );
          expect(rows[0].n).toBe(1);
        }, { timeout: 5_000 });
        await locker.query("COMMIT");
        released = true;

        // 放行后按改过的提交人重新判定：拒绝，什么都不写
        expect(await outcome).toEqual({ ok: true, value: undefined });
        const after = await store.getDisputeByClaim(refused.id);
        expect(after?.submittedBy).toBe("op-finance");
        expect(after?.confirmedBy).toBeUndefined();
        expect(after?.resolvedAt).toBeUndefined();
        expect(await ledger.listLedgerEntries()).toEqual(ledgerBefore);
      } finally {
        if (!released) {
          await locker.query("ROLLBACK").catch(() => {});
        }
        locker.release();
        // 行锁放开后确认才结束：不论成败都等它，不留悬空的事务
        await outcome?.catch(() => {});
      }
    } finally {
      await Promise.all([poolB.end(), lockerPool.end()]);
    }
  });

  it("端到端 + 并发（#421）：同一 Assignment 两张 Claim 各 60.00 同时 guarantee，累计上限只放一个过，合计不超 Job 价格", async () => {
    const clock = new FakeClock(CLAIM_NOW);
    const { assignment } = await acceptedAssignment(clock);
    const repo = new PostgresRepository(pool);
    const claims = createWarrantyClaims({
      clock,
      repo,
      store,
      photos: new InMemoryPhotoStore(),
    });
    // 两张都到 refused（refused 不算未结，第二张能开）
    const first = await claims.raise("r1", assignment.id, {
      text: "Tap is leaking again.",
      lang: "en",
    });
    await claims.refuse("w1", first.id);
    const second = await claims.raise("r1", assignment.id, {
      text: "Still leaking.",
      lang: "en",
    });
    await claims.refuse("w1", second.id);

    // 两个连接同时对不同 Claim 各赔 60.00（单次都低于 100.00 上限）：
    // 没有 Assignment 行锁时两个事务都读到已赔 0，双双成功共赔 120.00。
    // 先预热 poolB：冷连接的握手延迟能到几百毫秒，会让第二个事务在
    // 第一个提交之后才开始，race 根本不发生。
    const poolB = new Pool({ connectionString: pgTestUrl() });
    try {
      await poolB.query("select 1");
      const storeB = new PostgresWarrantyClaimStore(poolB);
      const claimsB = createWarrantyClaims({
        clock,
        repo: new PostgresRepository(poolB),
        store: storeB,
        photos: new InMemoryPhotoStore(),
      });
      const results = await Promise.allSettled([
        claims.guarantee("op-finance", first.id, "60.00"),
        claimsB.guarantee("op-finance", second.id, "60.00"),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const failure = rejected[0];
      assert(failure?.status === "rejected");
      expect(failure.reason).toBeInstanceOf(GuaranteeAmountError);
    } finally {
      await poolB.end();
    }

    // 该 Job 的 Guarantee 赔付合计 = 60.00，不超过上限 100.00（Job 价格）
    const payoutTotal = guaranteePaidForJob(
      await repo.listLedgerEntries(),
      first.jobId,
    );
    expect(payoutTotal).toBe(6_000);
  });

  it("端到端（#459）：指派 → 新 Worker 提交 → Requester 确认关闭 Claim，返修费两条账，整条流程账本平衡", async () => {
    const clock = new FakeClock(CLAIM_NOW);
    const { assignment } = await acceptedAssignment(clock);
    const repo = new PostgresRepository(pool);
    // 被指派的另一名 Worker 要是真实存在的账号（core 用 getUser 校验角色）
    await repo.createUser({
      id: "worker-repair",
      phone: "+64219942001",
      role: "worker",
    });
    const claims = createWarrantyClaims({
      clock,
      repo,
      store,
      photos: new InMemoryPhotoStore(),
    });
    const raised = await claims.raise("r1", assignment.id, {
      text: "Tap is leaking again.",
      lang: "en",
    });
    await claims.refuse("w1", raised.id);
    await claims.assignRepair("op-finance", raised.id, "worker-repair", "80.00");
    // 指派不记账：确认前账本只有发布 / 验收的条目
    const entriesBefore = await repo.listLedgerEntries();
    const before = balances(entriesBefore);
    expect([...before.values()].reduce((a, b) => a + b, 0)).toBe(0);

    // 提交也不记账（费用在确认后才入账，#332 决定 3A）
    await claims.submitAssignedRepair("worker-repair", raised.id);
    expect(await repo.listLedgerEntries()).toHaveLength(entriesBefore.length);
    clock.advance(60_000);
    const closed = await claims.confirm("r1", raised.id);

    expect(closed.status).toBe("closed");
    expect(closed.closedAt).toEqual(clock.now());
    expect(await store.getRepairByClaim(raised.id)).toMatchObject({
      status: "completed",
      completedAt: clock.now(),
    });

    // 整条流程账本平衡（验收 3）：总和 0、GUARANTEE 一出一进净 0、
    // 新 Worker 的 PAYABLE 等于返修费、原 Worker 的 RECOVERY 为负的返修费
    const after = balances(await repo.listLedgerEntries());
    expect([...after.values()].reduce((a, b) => a + b, 0)).toBe(0);
    expect(after.get("GUARANTEE")).toBe(before.get("GUARANTEE") ?? 0);
    expect(after.get("PAYABLE:worker-repair")).toBe(
      (before.get("PAYABLE:worker-repair") ?? 0) + 8_000,
    );
    expect(after.get("RECOVERY:w1")).toBe(
      (before.get("RECOVERY:w1") ?? 0) - 8_000,
    );
  });

  it("端到端（#758）：指派 → 满 5 个工作日超时（Claim 退回 refused）→ 再派 → 提交 → 确认，超时不记账、确认才记两条", async () => {
    const clock = new FakeClock(CLAIM_NOW);
    const { assignment } = await acceptedAssignment(clock);
    const repo = new PostgresRepository(pool);
    await repo.createUser({
      id: "worker-repair",
      phone: "+64219942001",
      role: "worker",
    });
    const claims = createWarrantyClaims({
      clock,
      repo,
      store,
      photos: new InMemoryPhotoStore(),
    });
    const raised = await claims.raise("r1", assignment.id, {
      text: "Tap is leaking again.",
      lang: "en",
    });
    await claims.refuse("w1", raised.id);
    await claims.assignRepair("op-finance", raised.id, "worker-repair", "80.00");
    const first = await store.getRepairByClaim(raised.id);
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    // 满 5 个工作日（周二 2026-12-08 → 下周二 2026-12-15，隔一个周末），
    // advanceToNow 的 dueRules 把仍是 assigned 的返修单标为 timedOut
    clock.set(new Date("2026-12-15T08:00:00.000Z"));
    await marketplace(clock, [
      warrantyClaimTimeoutRule({ store }),
      warrantyRepairTimeoutRule({ store }),
    ]).advanceToNow();

    const repair = await store.getRepairByClaim(raised.id);
    expect(repair).toMatchObject({
      id: first?.id,
      status: "timedOut",
      endedAt: clock.now(),
    });
    // 指派前是 refused：Claim 退回 refused、closedAt 仍为空、不记账
    const claim = await store.get(raised.id);
    expect(claim?.status).toBe("refused");
    expect(claim?.closedAt).toBeUndefined();
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);

    // 被超时的旧单不能再提交；释放占用后同额度再派，读回新单
    await expect(
      claims.submitAssignedRepair("worker-repair", raised.id),
    ).rejects.toThrow(WarrantyClaimStateError);
    clock.advance(60_000);
    await claims.assignRepair("op-finance", raised.id, "worker-repair", "80.00");
    const second = await store.getRepairByClaim(raised.id);
    expect(second?.status).toBe("assigned");
    expect(second?.id).not.toBe(first?.id);

    clock.advance(60_000);
    await claims.submitAssignedRepair("worker-repair", raised.id);
    clock.advance(60_000);
    const closed = await claims.confirm("r1", raised.id);

    expect(closed.status).toBe("closed");
    expect(await store.getRepairByClaim(raised.id)).toMatchObject({
      status: "completed",
      completedAt: clock.now(),
    });
    // 只有确认时的两条账（PAYABLE + Recovery）：超时与再派本身都不记账；
    // 金额取再派那张单的 fee（80.00）。
    const entries = await repo.listLedgerEntries();
    expect(entries).toHaveLength(ledgerBefore + 2);
    const [paid, recovery] = entries.slice(-2);
    expect(paid).toMatchObject({
      from: "GUARANTEE",
      to: "PAYABLE:worker-repair",
      amount: 8_000,
      jobId: raised.jobId,
    });
    expect(recovery).toMatchObject({
      from: "RECOVERY:w1",
      to: "GUARANTEE",
      amount: 8_000,
      jobId: raised.jobId,
    });
  });

  it("端到端（#759）：另派返修确认后原 Worker 的 Recovery 满 90 天未扣回，advanceToNow 在返修单上写 recoveryEscalatedAt，Claim 仍是 closed", async () => {
    const clock = new FakeClock(CLAIM_NOW);
    const { assignment } = await acceptedAssignment(clock);
    const repo = new PostgresRepository(pool);
    await repo.createUser({
      id: "worker-repair",
      phone: "+64219942001",
      role: "worker",
    });
    const claims = createWarrantyClaims({
      clock,
      repo,
      store,
      photos: new InMemoryPhotoStore(),
    });
    const raised = await claims.raise("r1", assignment.id, {
      text: "Tap is leaking again.",
      lang: "en",
    });
    await claims.refuse("w1", raised.id);
    await claims.assignRepair("op-finance", raised.id, "worker-repair", "80.00");
    await claims.submitAssignedRepair("worker-repair", raised.id);
    await claims.confirm("r1", raised.id);
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    // 确认写的 RECOVERY:w1 欠款（起点是那条账）满 90 天：advanceToNow
    // 只在返修单上落升级标记，Claim 仍是 closed（#460 决定 Q2 = A）
    clock.set(new Date(CLAIM_NOW.getTime() + RECOVERY_STALE_MS));
    await marketplace(clock, [
      recoveryStaleRule({ repo, store }),
    ]).advanceToNow();

    const staleAt = clock.now();
    expect(await store.getRepairByClaim(raised.id)).toMatchObject({
      status: "completed",
      recoveryEscalatedAt: staleAt,
    });
    expect((await store.get(raised.id))?.status).toBe("closed");
    // 升级只是标记：不写账、不推进 Claim
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
    // 已升级的返修单不再被列出
    expect(await store.listEscalatableRepairs()).toEqual([]);
  });

  it("端到端 + 并发（#459）：reassigned 且已提交的 Claim 两个连接同时确认，恰好一个成功，账本只多两条", async () => {
    const clock = new FakeClock(CLAIM_NOW);
    const { assignment } = await acceptedAssignment(clock);
    const repo = new PostgresRepository(pool);
    await repo.createUser({
      id: "worker-repair",
      phone: "+64219942001",
      role: "worker",
    });
    const claims = createWarrantyClaims({
      clock,
      repo,
      store,
      photos: new InMemoryPhotoStore(),
    });
    const raised = await claims.raise("r1", assignment.id, {
      text: "Tap is leaking again.",
      lang: "en",
    });
    await claims.refuse("w1", raised.id);
    await claims.assignRepair("op-finance", raised.id, "worker-repair", "80.00");
    await claims.submitAssignedRepair("worker-repair", raised.id);
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    // completeRepair 与 assignRepair / guarantee 一样先无条件锁 Assignment
    // 行：两个确认在同一把锁上排队，后到的读不到 reassigned，按状态错误
    // 拒。先预热 poolB（同 #421：冷连接的握手延迟能让 race 不发生）。
    const poolB = new Pool({ connectionString: pgTestUrl() });
    try {
      await poolB.query("select 1");
      const storeB = new PostgresWarrantyClaimStore(poolB);
      const claimsB = createWarrantyClaims({
        clock,
        repo: new PostgresRepository(poolB),
        store: storeB,
        photos: new InMemoryPhotoStore(),
      });
      const results = await Promise.allSettled([
        claims.confirm("r1", raised.id),
        claimsB.confirm("r1", raised.id),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const failure = rejected[0];
      assert(failure?.status === "rejected");
      expect(failure.reason).toBeInstanceOf(WarrantyClaimStateError);
    } finally {
      await poolB.end();
    }

    // 只有一次确认的账（PAYABLE + Recovery 两条），Claim 关闭、返修单完成
    expect((await store.get(raised.id))?.status).toBe("closed");
    expect((await store.getRepairByClaim(raised.id))?.status).toBe("completed");
    const entries = await repo.listLedgerEntries();
    expect(entries).toHaveLength(ledgerBefore + 2);
    const [paid, recovery] = entries.slice(-2);
    expect(paid).toMatchObject({
      from: "GUARANTEE",
      to: "PAYABLE:worker-repair",
      amount: 8_000,
      jobId: raised.jobId,
    });
    expect(recovery).toMatchObject({
      from: "RECOVERY:w1",
      to: "GUARANTEE",
      amount: 8_000,
      jobId: raised.jobId,
    });
  });

  it("端到端 + 并发（#458）：同一 Assignment 两张 Claim，一个连接指派返修、另一个连接 Guarantee 退款各 60.00，累计上限只放一个过（占用互相串行）", async () => {
    const clock = new FakeClock(CLAIM_NOW);
    const { assignment } = await acceptedAssignment(clock);
    const repo = new PostgresRepository(pool);
    // 被指派的另一名 Worker 要是真实存在的账号（core 用 getUser 校验角色）
    await repo.createUser({
      id: "worker-repair",
      phone: "+64219942001",
      role: "worker",
    });
    const claims = createWarrantyClaims({
      clock,
      repo,
      store,
      photos: new InMemoryPhotoStore(),
    });
    // 两张都到 refused（refused 不算未结，第二张能开）
    const first = await claims.raise("r1", assignment.id, {
      text: "Tap is leaking again.",
      lang: "en",
    });
    await claims.refuse("w1", first.id);
    const second = await claims.raise("r1", assignment.id, {
      text: "Still leaking.",
      lang: "en",
    });
    await claims.refuse("w1", second.id);

    // 指派与退款各占 60.00（单次都低于 100.00 上限）：assignRepair 无条件
    // 锁 Assignment 行、guarantee 带 cap 时锁同一行，两边在同一把锁上
    // 排队，后到的事务读到先到的占用，恰好只放一个过。先预热 poolB
    //（同 #421：冷连接的握手延迟能让 race 根本不发生）。
    const poolB = new Pool({ connectionString: pgTestUrl() });
    try {
      await poolB.query("select 1");
      const storeB = new PostgresWarrantyClaimStore(poolB);
      const claimsB = createWarrantyClaims({
        clock,
        repo: new PostgresRepository(poolB),
        store: storeB,
        photos: new InMemoryPhotoStore(),
      });
      const results = await Promise.allSettled([
        claims.assignRepair("op-finance", first.id, "worker-repair", "60.00"),
        claimsB.guarantee("op-finance", second.id, "60.00"),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const failure = rejected[0];
      assert(failure?.status === "rejected");
      expect(failure.reason).toBeInstanceOf(GuaranteeAmountError);
    } finally {
      await poolB.end();
    }

    // 该 Job 的 Guarantee 占用合计 = 60.00，不超过上限 100.00（Job 价格）：
    // 过的是指派就是一张 60.00 返修单（不记账），过的是退款就是两条账。
    const payoutTotal = guaranteePaidForJob(
      await repo.listLedgerEntries(),
      first.jobId,
    );
    const repair = await store.getRepairByClaim(first.id);
    if (repair !== undefined) {
      expect(repair).toMatchObject({ fee: 6_000, status: "assigned" });
      expect((await store.get(first.id))?.status).toBe("reassigned");
      expect((await store.get(second.id))?.status).toBe("refused");
      expect(payoutTotal).toBe(0);
    } else {
      expect(payoutTotal).toBe(6_000);
      expect((await store.get(second.id))?.status).toBe("guaranteed");
      expect((await store.get(first.id))?.status).toBe("refused");
    }
  });

  it("退款裁决确认超累计上限（#3186）：GuaranteeAmountError 带 remainingCents，扣掉另一张 Claim 的进行中返修占用，Dispute 不结案、账本不变", async () => {
    const clock = new FakeClock(CLAIM_NOW);
    const { assignment } = await acceptedAssignment(clock);
    const repo = new PostgresRepository(pool);
    await repo.createUser({
      id: "worker-repair",
      phone: "+64219942001",
      role: "worker",
    });
    const claims = createWarrantyClaims({
      clock,
      repo,
      store,
      photos: new InMemoryPhotoStore(),
    });
    const first = await claims.raise("r1", assignment.id, {
      text: "Tap is leaking again.",
      lang: "en",
    });
    await claims.refuse("w1", first.id);
    const second = await claims.raise("r1", assignment.id, {
      text: "Still leaking.",
      lang: "en",
    });
    await claims.refuse("w1", second.id);
    await claims.raiseDispute("r1", second.id, {
      statement: { text: "Refused again.", lang: "en" },
      photos: [],
    });
    const submitted = await claims.submitDisputeVerdict("op-1", second.id, {
      kind: "refund",
      amount: "40.00",
    });
    assert(submitted.submittedAt !== undefined);
    // first 派返修 70.00（未确认、不记账，只占额度）：上限 100.00 − 占用
    // 70.00 = 剩余 30.00 < 40.00
    await claims.assignRepair("op-finance", first.id, "worker-repair", "70.00");
    const ledgerBefore = await repo.listLedgerEntries();

    const caught = await claims
      .confirmDisputeVerdict("op-finance", second.id, submitted.submittedAt)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(caught).toBeInstanceOf(GuaranteeAmountError);
    expect((caught as GuaranteeAmountError).remainingCents).toBe(3_000);
    expect((await store.getDisputeByClaim(second.id))?.resolvedAt).toBeUndefined();
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("权限列空值 / 脏值的 Operator：assignWarrantyRepair 按最小权限（general）403（#458 AC1）", async () => {
    const clock = new FakeClock(CLAIM_NOW);
    const market = marketplace(clock);
    const repo = new PostgresRepository(pool);
    // 门面带全第四个参数：403 只能来自命令层的财务检查（denyIfNotFinance），
    // 不是「未接 WarrantyClaims」的 403。
    const warrantyClaims = createWarrantyClaims({
      clock,
      repo,
      store,
      photos: new InMemoryPhotoStore(),
    });

    /** 读回用户后走门面调 assignWarrantyRepair，断言 403。 */
    async function expectAssignRepairForbidden(id: string) {
      const user = await repo.getUser(id);
      assert(user !== undefined);
      const commands = commandsFor(user, market, undefined, warrantyClaims);
      let caught: unknown;
      try {
        await commands.assignWarrantyRepair(
          "00000000-0000-4000-8000-000000000000",
          "worker-2",
          "1.00",
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).not.toBeUndefined();
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      // 没有权限键 = 按普通运营对待，财务命令不放行
      expect(user).not.toHaveProperty("operatorPermission");
    }

    // NULL（未设权限）走 createUser，不用去约束。
    await repo.createUser({
      id: "op-assign-null",
      phone: "+64219943001",
      role: "operator",
    });
    await expectAssignRepairForbidden("op-assign-null");

    // 脏值：CHECK 约束挡不住的存量行（约束被 DROP 后塞进去的）。
    const dirty = ["Finance", " finance", "admin"] as const;
    await pool.query(
      `ALTER TABLE users DROP CONSTRAINT users_operator_permission_check`,
    );
    try {
      for (const [index, permission] of dirty.entries()) {
        await pool.query(
          `INSERT INTO users (id, phone, role, operator_permission, created_at)
           VALUES ($1, $2, 'operator', $3, now())`,
          [`op-assign-dirty-${index}`, `+6421994310${index + 1}`, permission],
        );
        await expectAssignRepairForbidden(`op-assign-dirty-${index}`);
      }
    } finally {
      // 脏行清掉、约束加回去（ADD 校验全表，脏行在场加不回）。
      await truncateAll(pool);
      await pool.query(
        `ALTER TABLE users ADD CONSTRAINT users_operator_permission_check
         CHECK (operator_permission IS NULL OR operator_permission IN ('general', 'finance'))`,
      );
    }
  });

  it("Recovery 处理四个命令：权限列空值 / 脏值按最小权限（general）403，finance 放行（#1025，ADR 0006）", async () => {
    const clock = new FakeClock(CLAIM_NOW);
    const market = marketplace(clock);
    const repo = new PostgresRepository(pool);
    // 欠款先造好（账本列没有外键），worker 用户也真实存在：门禁若被
    // 去掉，处理会真写 recovery_actions（worker_id / operator_id 有
    // users 外键），测试才守得住。
    await repo.createUser({
      id: "worker-1",
      phone: "+64219944001",
      role: "worker",
    });
    await repo.appendLedgerEntry({
      at: CLAIM_NOW,
      from: "RECOVERY:worker-1",
      to: "GUARANTEE",
      amount: 15_000,
      memo: "Guarantee refund recovery",
    });

    // finance 放行：处理记录多一条，operatorId 是会话用户
    const finance = await repo.createUser({
      id: "op-recovery-fin",
      phone: "+64219944002",
      role: "operator",
      operatorPermission: "finance",
    });
    const writeOff = await commandsFor(finance, market).writeOffRecovery(
      "worker-1",
      "10.00",
      "核销",
    );
    expect(writeOff.operatorId).toBe("op-recovery-fin");
    const actionsAfterFinance = await repo.listRecoveryActions();
    expect(actionsAfterFinance).toHaveLength(1);
    const ledgerAfterFinance = (await repo.listLedgerEntries()).length;

    /** 读回用户后走门面调四个命令，断言 403 且账本 / 处理记录不变。 */
    async function expectRecoveryForbidden(id: string) {
      const user = await repo.getUser(id);
      assert(user !== undefined);
      const commands = commandsFor(user, market);
      const calls = [
        ["listRecoveries", () => commands.listRecoveries()],
        [
          "writeOffRecovery",
          () => commands.writeOffRecovery("worker-1", "10.00", "核销"),
        ],
        [
          "collectRecovery",
          () => commands.collectRecovery("worker-1", "10.00", "收回"),
        ],
        [
          "markRecoveryCollecting",
          () => commands.markRecoveryCollecting("worker-1", "催收中"),
        ],
      ] as const;
      for (const [label, call] of calls) {
        let caught: unknown;
        try {
          await call();
        } catch (error) {
          caught = error;
        }
        expect(caught, `${label} 应被拒`).not.toBeUndefined();
        expect((caught as { init?: ResponseInit }).init?.status, label).toBe(
          403,
        );
      }
      // 403 发生在进 core 之前：账本与处理记录一条都不多
      expect(await repo.listRecoveryActions()).toEqual(actionsAfterFinance);
      expect(await repo.listLedgerEntries()).toHaveLength(ledgerAfterFinance);
      // 没有权限键 = 按普通运营对待，财务命令不放行
      expect(user).not.toHaveProperty("operatorPermission");
    }

    // NULL（未设权限）走 createUser，不用去约束。
    await repo.createUser({
      id: "op-recovery-null",
      phone: "+64219944003",
      role: "operator",
    });
    await expectRecoveryForbidden("op-recovery-null");

    // 脏值：CHECK 约束挡不住的存量行（约束被 DROP 后塞进去的）。
    // FINANCE（大小写不同）与两端空格是 #1025 补的两种近形脏值。
    const dirty = ["FINANCE", " finance ", "admin"] as const;
    await pool.query(
      `ALTER TABLE users DROP CONSTRAINT users_operator_permission_check`,
    );
    try {
      for (const [index, permission] of dirty.entries()) {
        await pool.query(
          `INSERT INTO users (id, phone, role, operator_permission, created_at)
           VALUES ($1, $2, 'operator', $3, now())`,
          [`op-recovery-dirty-${index}`, `+6421994410${index + 1}`, permission],
        );
        await expectRecoveryForbidden(`op-recovery-dirty-${index}`);
      }
    } finally {
      // 脏行清掉、约束加回去（ADD 校验全表，脏行在场加不回）。
      await truncateAll(pool);
      await pool.query(
        `ALTER TABLE users ADD CONSTRAINT users_operator_permission_check
         CHECK (operator_permission IS NULL OR operator_permission IN ('general', 'finance'))`,
      );
    }
  });

  // ---- assignRepair × runAudited（#3175）：store 的
  // this.db.transaction（原子段）在环境事务里是 savepoint，指派 / 状态与
  // 审计行同事务提交 / 回滚（ADR 0027「存储」）。----
  const warrantyAuditEntry = (action: AuditAction, subjectId: string): AuditEntry => ({
    actor: { kind: "user", userId: "operator-1" },
    action,
    subject: { type: "user", id: subjectId },
    object: null,
    scopeOrganizationId: null,
    reason: null,
  });

  /** 备好一条 refused 的 Claim（assignRepair 的前置状态）与它的 Assignment。 */
  async function seedRefusedClaim(assignmentId: string) {
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at)
       VALUES ($1, $1, 'worker-1', 'requester-1', 'accepted', $2)`,
      [assignmentId, CLAIM_NOW],
    );
    const claim = await store.insert(claimOf(assignmentId));
    await store.transition(claim.id, ["open"], {
      status: "refused",
      respondedAt: CLAIM_NOW,
    });
    return claim;
  }

  const assignRepairOf = (claim: WarrantyClaim) =>
    store.assignRepair(
      claim.id,
      ["refused", "timedOut"],
      { status: "reassigned" },
      {
        claimId: claim.id,
        jobId: claim.jobId,
        workerId: "worker-2",
        fee: 5_000,
        status: "assigned",
        assignedBy: "operator-1",
        assignedAt: CLAIM_NOW,
      },
      { jobId: claim.jobId, limit: 10_000 },
    );

  it("runAudited 里 assignRepair：指派与审计行同事务提交（#3175 验收 2）", async () => {
    const claim = await seedRefusedClaim("assignment-wa-audit-ok");
    const log = new PostgresAuditLog(pool);
    let assigned: WarrantyClaim | undefined;
    await log.runAudited(
      [warrantyAuditEntry("warrantyRepair.assign", "worker-2")],
      async () => {
        assigned = await assignRepairOf(claim);
        return assigned;
      },
    );
    // 业务方法确实执行过：Claim 推进 reassigned，返修行落库
    expect(assigned?.status).toBe("reassigned");
    const repairs = await pool.query<{ worker_id: string }>(
      "SELECT worker_id FROM warranty_repairs WHERE claim_id = $1",
      [claim.id],
    );
    expect(repairs.rows).toEqual([{ worker_id: "worker-2" }]);
    const audit = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'warrantyRepair.assign'",
    );
    expect(audit.rows[0]!.n).toBe(1);
  });

  it("runAudited 里 assignRepair：审计插入失败（非法动作码），指派被回滚（Claim 仍是 refused、没有返修行）（#3175 验收 2）", async () => {
    const claim = await seedRefusedClaim("assignment-wa-audit-bad");
    const log = new PostgresAuditLog(pool);
    let assigned: WarrantyClaim | undefined;
    await expect(
      log.runAudited(
        [warrantyAuditEntry("not.an.action" as AuditAction, "worker-2")],
        async () => {
          assigned = await assignRepairOf(claim);
          return assigned;
        },
      ),
    ).rejects.toThrow(AuditEntryInvalidError);
    // 业务方法确实执行成功过：下面查到的 refused 是回滚造成的，不是没写
    expect(assigned?.status).toBe("reassigned");
    const claims = await pool.query<{ status: string }>(
      "SELECT status FROM warranty_claims WHERE id = $1",
      [claim.id],
    );
    expect(claims.rows[0]!.status).toBe("refused");
    const repairs = await pool.query(
      "SELECT 1 FROM warranty_repairs WHERE claim_id = $1",
      [claim.id],
    );
    expect(repairs.rows).toHaveLength(0);
    const audit = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'warrantyRepair.assign'",
    );
    expect(audit.rows[0]!.n).toBe(0);
  });
});

// Notifier 的 PostgreSQL 适配器（#538）：契约用例与 FakeNotifier
// （app/core/fakes.test.ts）同一组，加「重启后仍在」（新实例读回）与
// Grab 写进 PG 的端到端。生产组装的接线（getServerNotifier 注入
// getServerMarketplace）在 app/core/marketplace.server.test.ts。
const NOTIFY_NOW = new Date("2026-12-11T08:00:00.000Z");

describePg("PostgresNotifier（#538）", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  notifierContract("PostgresNotifier", async () => ({
    // 每个用例新建实例：通知只在库里，不依赖进程内状态。
    notifier: new PostgresNotifier(pool),
    reset: () => truncateAll(pool),
    // 坏行只能直接落库造出来（写入侧有白名单，publish 进不去）：一行
    // kind 认不出，一行 kind 合法但 params 缺字段（#1795）。
    insertBadRows: async (userId: string) => {
      await pool.query(
        `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
          ('n-bad-kind-' || $1, $1, 'futureKind', '{}'::jsonb, now()),
          ('n-bad-params-' || $1, $1, 'jobGrabbed', '{}'::jsonb, now())`,
        [userId],
      );
    },
  }));

  it("重启后仍在：实例 A 写入并标已读，新实例 B 读到同样的通知、已读状态和未读数", async () => {
    const a = new PostgresNotifier(pool, () => NOTIFY_NOW);
    await a.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
    const written = (await a.listFor("u1", { limit: 50 }))[0];
    expect(await a.markRead("u1", written.id)).toBe(true);

    // 新实例模拟重启后的进程：数据库还是同一个，适配器是新建的。
    const b = new PostgresNotifier(pool, () => NOTIFY_NOW);
    expect(await b.listFor("u1", { limit: 50 })).toEqual([
      {
        id: written.id,
        userId: "u1",
        event: { kind: "jobGrabbed", jobId: "job-1" },
        createdAt: NOTIFY_NOW,
        readAt: NOTIFY_NOW,
      },
    ]);
    expect(await b.unreadCount("u1")).toBe(0);
  });

  it("jobPaymentFailed 事件写进 PG 并按 kind 读回（#692，#518 验收 1）", async () => {
    const notifier = new PostgresNotifier(pool, () => NOTIFY_NOW);
    await notifier.publish("u1", { kind: "jobPaymentFailed", jobId: "job-1" });

    const written = (await notifier.listFor("u1", { limit: 50 }))[0];
    expect(written).toEqual({
      id: expect.any(String),
      userId: "u1",
      event: { kind: "jobPaymentFailed", jobId: "job-1" },
      createdAt: NOTIFY_NOW,
      readAt: null,
    });
  });

  it("jobPaymentSucceeded 事件写进 PG 并按 kind 读回（#858，验收 1）", async () => {
    const notifier = new PostgresNotifier(pool, () => NOTIFY_NOW);
    await notifier.publish("u1", {
      kind: "jobPaymentSucceeded",
      jobId: "job-1",
    });

    const written = (await notifier.listFor("u1", { limit: 50 }))[0];
    expect(written).toEqual({
      id: expect.any(String),
      userId: "u1",
      event: { kind: "jobPaymentSucceeded", jobId: "job-1" },
      createdAt: NOTIFY_NOW,
      readAt: null,
    });
  });

  it("jobPaymentSucceeded 的 params 缺 jobId：跳过坏行并记 badParams 日志（#858，验收 1）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", { kind: "chatMessage", assignmentId: "a-1" });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES ('n-ps-empty', 'u1', 'jobPaymentSucceeded', '{}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([{ kind: "chatMessage", assignmentId: "a-1" }]);
      // 日志只有行 id 和原因类别，不含 params 内容
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls).toEqual([
        ["notification row n-ps-empty: badParams"],
      ]);
    } finally {
      error.mockRestore();
    }
  });

  it("evidenceRejected 事件写进 PG 并按 kind 读回（#1175，验收 1）", async () => {
    const notifier = new PostgresNotifier(pool, () => NOTIFY_NOW);
    await notifier.publish("u1", {
      kind: "evidenceRejected",
      jobId: "job-1",
      assignmentId: "a-1",
      disputed: true,
    });

    const written = (await notifier.listFor("u1", { limit: 50 }))[0];
    expect(written).toEqual({
      id: expect.any(String),
      userId: "u1",
      event: {
        kind: "evidenceRejected",
        jobId: "job-1",
        assignmentId: "a-1",
        disputed: true,
      },
      createdAt: NOTIFY_NOW,
      readAt: null,
    });
  });

  it("evidenceRejected 的坏参数（assignmentId 非字符串、disputed 是 \"true\"）：跳过坏行并记 badParams 日志（#1175，验收 1）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", { kind: "chatMessage", assignmentId: "a-1" });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
        ('n-er-asg', 'u1', 'evidenceRejected', '{"jobId":"job-1","assignmentId":42,"disputed":false}'::jsonb, now()),
        ('n-er-disputed', 'u1', 'evidenceRejected', '{"jobId":"job-1","assignmentId":"a-1","disputed":"true"}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([{ kind: "chatMessage", assignmentId: "a-1" }]);
      // 日志只有行 id 和原因类别，不含 params 内容。两行同一 now()
      // 插入，读回顺序不定，排序后比对。
      expect(error).toHaveBeenCalledTimes(2);
      expect(error.mock.calls.map((call) => call[0]).sort()).toEqual(
        [
          "notification row n-er-asg: badParams",
          "notification row n-er-disputed: badParams",
        ].sort(),
      );
    } finally {
      error.mockRestore();
    }
  });

  // #1809：chatMessage 的 jobId 是后加的可选字段。旧行（params 没有
  // jobId）和 jobId 不是字符串的行都还能读出，读回只有 assignmentId，
  // 不当 badParams 丢掉；新行带 jobId 存取后保留。
  it("chatMessage 的 jobId 可选：旧行与 jobId 非字符串的行读回只有 assignmentId，新行保留 jobId（#1809）", async () => {
    const notifier = new PostgresNotifier(pool);
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
        ('n-cm-old', 'u1', 'chatMessage', '{"assignmentId":"a-1"}'::jsonb, now()),
        ('n-cm-bad', 'u1', 'chatMessage', '{"assignmentId":"a-1","jobId":42}'::jsonb, now())`,
    );

    expect(
      (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
    ).toStrictEqual([
      { kind: "chatMessage", assignmentId: "a-1" },
      { kind: "chatMessage", assignmentId: "a-1" },
    ]);

    await notifier.publish("u1", {
      kind: "chatMessage",
      assignmentId: "a-2",
      jobId: "job-2",
    });
    // 新的在前：publish 的新行带 jobId，两行旧行为不变
    expect(
      (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
    ).toStrictEqual([
      { kind: "chatMessage", assignmentId: "a-2", jobId: "job-2" },
      { kind: "chatMessage", assignmentId: "a-1" },
      { kind: "chatMessage", assignmentId: "a-1" },
    ]);
  });

  // #1449：付款需要验证的通知带 jobId（查标题）和 orgId（决定跳到哪个
  // Organization 的付款方式页），读回时两个字段都要在。
  it("paymentVerificationRequired 事件写进 PG 并按 kind 读回，findFor 也读得出（#1449，验收 1、2）", async () => {
    const notifier = new PostgresNotifier(pool, () => NOTIFY_NOW);
    await notifier.publish("u1", {
      kind: "paymentVerificationRequired",
      jobId: "job-1",
      orgId: "org-1",
    });

    const written = (await notifier.listFor("u1", { limit: 50 }))[0];
    expect(written).toEqual({
      id: expect.any(String),
      userId: "u1",
      event: {
        kind: "paymentVerificationRequired",
        jobId: "job-1",
        orgId: "org-1",
      },
      createdAt: NOTIFY_NOW,
      readAt: null,
    });

    // 点击通知走 findFor：读不回就没有跳转目标，通知页会把点击当 404。
    expect(await notifier.findFor("u1", written.id)).toEqual(written);
  });

  it("paymentVerificationRequired 的坏参数（缺 orgId、orgId 非字符串、缺 jobId）：跳过坏行并记 badParams 日志（#1449）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", { kind: "chatMessage", assignmentId: "a-1" });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
        ('n-pvr-no-org', 'u1', 'paymentVerificationRequired', '{"jobId":"job-1"}'::jsonb, now()),
        ('n-pvr-org-num', 'u1', 'paymentVerificationRequired', '{"jobId":"job-1","orgId":42}'::jsonb, now()),
        ('n-pvr-no-job', 'u1', 'paymentVerificationRequired', '{"orgId":"org-1"}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([{ kind: "chatMessage", assignmentId: "a-1" }]);
      // 日志只有行 id 和原因类别，不含 params 内容。三行同一 now()
      // 插入，读回顺序不定，排序后比对。
      expect(error).toHaveBeenCalledTimes(3);
      expect(error.mock.calls.map((call) => call[0]).sort()).toEqual(
        [
          "notification row n-pvr-no-org: badParams",
          "notification row n-pvr-org-num: badParams",
          "notification row n-pvr-no-job: badParams",
        ].sort(),
      );
    } finally {
      error.mockRestore();
    }
  });

  // #1778 的六个新 kind：写进 PG 时 params 不合法（缺字段、类型错）的
  // 行按坏行跳过并记 badParams 日志，不会让整页报错；与写入侧
  // pickNotificationEvent 的校验对称。
  it("新 kind 的坏参数（缺字段、布尔值是字符串、字段是数字）：跳过坏行并记 badParams 日志（#1778）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", { kind: "chatMessage", assignmentId: "a-1" });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
        ('n-vp-num', 'u1', 'variationProposed', '{"jobId":"job-1","assignmentId":42}'::jsonb, now()),
        ('n-vr-str', 'u1', 'variationResponded', '{"jobId":"job-1","assignmentId":"a-1","approved":"true"}'::jsonb, now()),
        ('n-do-miss', 'u1', 'disputeOpened', '{"jobId":"job-1"}'::jsonb, now()),
        ('n-dr-null', 'u1', 'disputeResolved', '{"jobId":null,"assignmentId":"a-1"}'::jsonb, now()),
        ('n-cr-miss', 'u1', 'credentialReviewed', '{"credentialId":"cred-1"}'::jsonb, now()),
        ('n-cr-num', 'u1', 'credentialReviewed', '{"credentialId":42,"verified":true}'::jsonb, now()),
        ('n-idv-miss', 'u1', 'identityVerificationReviewed', '{"verified":true}'::jsonb, now()),
        ('n-idv-str', 'u1', 'identityVerificationReviewed', '{"verificationId":"idv-1","verified":"yes"}'::jsonb, now()),
        ('n-ab-num', 'u1', 'assignmentAbandoned', '{"jobId":"job-1","assignmentId":42}'::jsonb, now()),
        ('n-abe-miss', 'u1', 'assignmentAbandonedExpired', '{"assignmentId":"a-1"}'::jsonb, now()),
        ('n-ag-miss', 'u1', 'autoGrabbed', '{"jobId":"job-1"}'::jsonb, now()),
        ('n-nsw-miss', 'u1', 'assignmentNoShowWorker', '{"jobId":"job-1"}'::jsonb, now()),
        ('n-ns-num', 'u1', 'assignmentNoShow', '{"jobId":42,"assignmentId":"a-1"}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([{ kind: "chatMessage", assignmentId: "a-1" }]);
      // 日志只有行 id 和原因类别，不含 params 内容。各行同一 now() 插入，
      // 读回顺序不定，排序后比对。
      expect(error).toHaveBeenCalledTimes(13);
      expect(error.mock.calls.map((call) => call[0]).sort()).toEqual(
        [
          "notification row n-vp-num: badParams",
          "notification row n-vr-str: badParams",
          "notification row n-do-miss: badParams",
          "notification row n-dr-null: badParams",
          "notification row n-cr-miss: badParams",
          "notification row n-cr-num: badParams",
          "notification row n-idv-miss: badParams",
          "notification row n-idv-str: badParams",
          "notification row n-ab-num: badParams",
          "notification row n-abe-miss: badParams",
          "notification row n-ag-miss: badParams",
          "notification row n-nsw-miss: badParams",
          "notification row n-ns-num: badParams",
        ].sort(),
      );
    } finally {
      error.mockRestore();
    }
  });

  // 到期未付款的两个 kind（VAR-009，#3688 拆 1）：读回校验与写入侧
  // （pickNotificationEvent）对称——缺 jobId / assignmentId 或不是字符串
  // 的行按坏行跳过并记 badParams 日志，同批好行照常返回。
  it("variationExpiredUnpaid 的坏参数（缺 jobId、assignmentId 是数字）：跳过坏行并记 badParams 日志，好行照常返回（#3759）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", {
      kind: "variationExpiredUnpaidRequester",
      jobId: "job-veu-ok",
      assignmentId: "a-veu-ok",
    });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
        ('n-veu-miss-j', 'u1', 'variationExpiredUnpaidRequester', '{"assignmentId":"a-veu1"}'::jsonb, now()),
        ('n-veu-num-a', 'u1', 'variationExpiredUnpaidWorker', '{"jobId":"job-veu2","assignmentId":42}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([
        {
          kind: "variationExpiredUnpaidRequester",
          jobId: "job-veu-ok",
          assignmentId: "a-veu-ok",
        },
      ]);
      // 日志只有行 id 和原因类别，不含 params 内容。两行同一 now()
      // 插入，读回顺序不定，排序后比对。
      expect(error).toHaveBeenCalledTimes(2);
      expect(error.mock.calls.map((call) => call[0]).sort()).toEqual(
        [
          "notification row n-veu-miss-j: badParams",
          "notification row n-veu-num-a: badParams",
        ].sort(),
      );
    } finally {
      error.mockRestore();
    }
  });

  // #2732 的两个 No-show 申诉裁定 kind：读回侧与写入侧对称校验，
  // overturned 必须是布尔、jobId / assignmentId 必须是字符串；坏行跳过并
  // 记 badParams 日志，同批好行照常返回。
  it("No-show 申诉裁定 kind 的坏参数（overturned 是字符串、缺字段）：跳过坏行并记 badParams 日志，好行照常返回（#2732）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", {
      kind: "noShowAppealResolved",
      jobId: "job-1",
      assignmentId: "a-1",
      overturned: false,
    });
    await notifier.publish("u1", {
      kind: "noShowOverturnedRequester",
      jobId: "job-1",
      assignmentId: "a-1",
    });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
        ('n-nsar-str', 'u1', 'noShowAppealResolved', '{"jobId":"job-1","assignmentId":"a-1","overturned":"true"}'::jsonb, now()),
        ('n-nsar-miss-ov', 'u1', 'noShowAppealResolved', '{"jobId":"job-1","assignmentId":"a-1"}'::jsonb, now()),
        ('n-nsar-miss-a', 'u1', 'noShowAppealResolved', '{"jobId":"job-1","overturned":true}'::jsonb, now()),
        ('n-nsor-miss-j', 'u1', 'noShowOverturnedRequester', '{"assignmentId":"a-1"}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const events = (await notifier.listFor("u1", { limit: 50 })).map(
        (n) => n.event,
      );
      expect(events).toHaveLength(2);
      expect(events).toEqual(
        expect.arrayContaining([
          {
            kind: "noShowAppealResolved",
            jobId: "job-1",
            assignmentId: "a-1",
            overturned: false,
          },
          {
            kind: "noShowOverturnedRequester",
            jobId: "job-1",
            assignmentId: "a-1",
          },
        ]),
      );
      // 各坏行同一 now() 插入，读回顺序不定，排序后比对。
      expect(error).toHaveBeenCalledTimes(4);
      expect(error.mock.calls.map((call) => call[0]).sort()).toEqual(
        [
          "notification row n-nsar-str: badParams",
          "notification row n-nsar-miss-ov: badParams",
          "notification row n-nsar-miss-a: badParams",
          "notification row n-nsor-miss-j: badParams",
        ].sort(),
      );
    } finally {
      error.mockRestore();
    }
  });

  // #2752 的工作权利到期 kind：读回侧与写入侧对称校验，visaExpiresOn
  // 必须是存在的 YYYY-MM-DD；坏行跳过并记 badParams 日志，同批好行照常
  // 返回。
  it("workRightsExpired 的坏参数（缺日期、数字、2027-02-30、2027-2-3）：跳过坏行并记 badParams 日志，好行照常返回（#2752）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", {
      kind: "workRightsExpired",
      visaExpiresOn: "2027-03-12",
    });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
        ('n-wre-miss', 'u1', 'workRightsExpired', '{}'::jsonb, now()),
        ('n-wre-num', 'u1', 'workRightsExpired', '{"visaExpiresOn":20270312}'::jsonb, now()),
        ('n-wre-30feb', 'u1', 'workRightsExpired', '{"visaExpiresOn":"2027-02-30"}'::jsonb, now()),
        ('n-wre-1digit', 'u1', 'workRightsExpired', '{"visaExpiresOn":"2027-2-3"}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([{ kind: "workRightsExpired", visaExpiresOn: "2027-03-12" }]);
      expect(error).toHaveBeenCalledTimes(4);
      expect(error.mock.calls.map((call) => call[0]).sort()).toEqual(
        [
          "notification row n-wre-miss: badParams",
          "notification row n-wre-num: badParams",
          "notification row n-wre-30feb: badParams",
          "notification row n-wre-1digit: badParams",
        ].sort(),
      );
    } finally {
      error.mockRestore();
    }
  });

  it("workRightsExpired 的合法事件写进 PG 读回往返，落库的 params 只有签证到期日（#2752）", async () => {
    const notifier = new PostgresNotifier(pool, () => NOTIFY_NOW);
    await notifier.publish("u1", {
      kind: "workRightsExpired",
      visaExpiresOn: "2027-03-12",
    });

    expect(
      (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
    ).toEqual([{ kind: "workRightsExpired", visaExpiresOn: "2027-03-12" }]);
    // 点击通知走 findFor：读不回就没有跳转目标，通知页会把点击当 404。
    const first = (await notifier.listFor("u1", { limit: 50 }))[0];
    expect(await notifier.findFor("u1", first.id)).toEqual(first);
    // 落库的 params 只有签证到期日：签证号码、证件号码不进库（#27 红线）。
    const { rows } = await pool.query(
      `SELECT params FROM notifications WHERE user_id = 'u1' AND kind = 'workRightsExpired'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].params).toEqual({ visaExpiresOn: "2027-03-12" });
  });

  // #2850 的 Warranty Claim 四个 kind：读回侧与写入侧对称校验，布尔
  // 字段不是 boolean 的行按坏行跳过并记 badParams 日志，同批好行照常
  // 返回。
  it("Warranty Claim 的坏参数（accepted 是字符串、assignedRepair 是数字、缺 claimId）：跳过坏行并记 badParams 日志，好行照常返回（#2850）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", {
      kind: "warrantyClaimResponded",
      jobId: "job-wc-ok",
      claimId: "claim-wc-ok",
      accepted: false,
    });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
        ('n-wcr-str', 'u1', 'warrantyClaimResponded', '{"jobId":"job-wc1","claimId":"claim-wc1","accepted":"yes"}'::jsonb, now()),
        ('n-wcc-num', 'u1', 'warrantyClaimClosed', '{"jobId":"job-wc2","assignmentId":"a-wc2","claimId":"claim-wc2","assignedRepair":1}'::jsonb, now()),
        ('n-wcr-miss-c', 'u1', 'warrantyClaimResponded', '{"jobId":"job-wc3","accepted":true}'::jsonb, now()),
        ('n-wrs-miss-c', 'u1', 'warrantyRepairSubmitted', '{"jobId":"job-wc4"}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([
        {
          kind: "warrantyClaimResponded",
          jobId: "job-wc-ok",
          claimId: "claim-wc-ok",
          accepted: false,
        },
      ]);
      expect(error).toHaveBeenCalledTimes(4);
      expect(error.mock.calls.map((call) => call[0]).sort()).toEqual(
        [
          "notification row n-wcr-str: badParams",
          "notification row n-wcc-num: badParams",
          "notification row n-wcr-miss-c: badParams",
          "notification row n-wrs-miss-c: badParams",
        ].sort(),
      );
    } finally {
      error.mockRestore();
    }
  });

  // 另派返修（WAR-046，#3663）：读回校验与写入侧（pickNotificationEvent）
  // 对称——缺 jobId / claimId 或不是字符串的行按坏行跳过并记 badParams
  // 日志，同批好行照常返回。
  it("warrantyRepairReassigned 的坏参数（缺 jobId、claimId 是数字）：跳过坏行并记 badParams 日志，好行照常返回（#3663）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", {
      kind: "warrantyRepairReassigned",
      jobId: "job-wrr-ok",
      claimId: "claim-wrr-ok",
    });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
        ('n-wrr-miss-j', 'u1', 'warrantyRepairReassigned', '{"claimId":"claim-wrr1"}'::jsonb, now()),
        ('n-wrr-num-c', 'u1', 'warrantyRepairReassigned', '{"jobId":"job-wrr2","claimId":7}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([
        {
          kind: "warrantyRepairReassigned",
          jobId: "job-wrr-ok",
          claimId: "claim-wrr-ok",
        },
      ]);
      expect(error).toHaveBeenCalledTimes(2);
      expect(error.mock.calls.map((call) => call[0]).sort()).toEqual(
        [
          "notification row n-wrr-miss-j: badParams",
          "notification row n-wrr-num-c: badParams",
        ].sort(),
      );
    } finally {
      error.mockRestore();
    }
  });

  it("Warranty Claim 的四个 kind 写进 PG 读回往返，落库的 params 只有声明的 id 与布尔值（#2850）", async () => {
    const notifier = new PostgresNotifier(pool, () => NOTIFY_NOW);
    await notifier.publish("u1", {
      kind: "warrantyClaimRaised",
      jobId: "job-wc5",
      assignmentId: "a-wc5",
      claimId: "claim-wc5",
    });
    await notifier.publish("u1", {
      kind: "warrantyClaimResponded",
      jobId: "job-wc6",
      claimId: "claim-wc6",
      accepted: true,
    });
    await notifier.publish("u1", {
      kind: "warrantyRepairSubmitted",
      jobId: "job-wc7",
      claimId: "claim-wc7",
    });
    await notifier.publish("u1", {
      kind: "warrantyClaimClosed",
      jobId: "job-wc8",
      assignmentId: "a-wc8",
      claimId: "claim-wc8",
      assignedRepair: true,
    });

    expect(
      (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
    ).toEqual([
      {
        kind: "warrantyClaimClosed",
        jobId: "job-wc8",
        assignmentId: "a-wc8",
        claimId: "claim-wc8",
        assignedRepair: true,
      },
      {
        kind: "warrantyRepairSubmitted",
        jobId: "job-wc7",
        claimId: "claim-wc7",
      },
      {
        kind: "warrantyClaimResponded",
        jobId: "job-wc6",
        claimId: "claim-wc6",
        accepted: true,
      },
      {
        kind: "warrantyClaimRaised",
        jobId: "job-wc5",
        assignmentId: "a-wc5",
        claimId: "claim-wc5",
      },
    ]);
    // 点击通知走 findFor：读不回就没有跳转目标，通知页会把点击当 404。
    const first = (await notifier.listFor("u1", { limit: 50 }))[0];
    expect(await notifier.findFor("u1", first.id)).toEqual(first);
    // 落库的 params 只有声明的 id 与布尔值：Claim 描述原文、姓名、金额
    // 不进库（#27 红线）。
    const { rows } = await pool.query(
      `SELECT kind, params FROM notifications WHERE user_id = 'u1' AND kind LIKE 'warranty%' ORDER BY kind`,
    );
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => r.params)).toEqual([
      { jobId: "job-wc8", assignmentId: "a-wc8", claimId: "claim-wc8", assignedRepair: true },
      { jobId: "job-wc5", assignmentId: "a-wc5", claimId: "claim-wc5" },
      { jobId: "job-wc6", claimId: "claim-wc6", accepted: true },
      { jobId: "job-wc7", claimId: "claim-wc7" },
    ]);
  });

  // #2885 的退款已原路退回 kind：读回侧与写入侧对称校验，params 缺
  // jobId 或不是字符串的行按坏行跳过并记 badParams 日志，同批好行照常
  // 返回。
  it("jobRefunded 的坏参数（缺 jobId、jobId 是数字）：跳过坏行并记 badParams 日志，好行照常返回（#2885）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", { kind: "jobRefunded", jobId: "job-r-ok" });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
        ('n-jr-miss', 'u1', 'jobRefunded', '{}'::jsonb, now()),
        ('n-jr-num', 'u1', 'jobRefunded', '{"jobId":42}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([{ kind: "jobRefunded", jobId: "job-r-ok" }]);
      expect(error).toHaveBeenCalledTimes(2);
      expect(error.mock.calls.map((call) => call[0]).sort()).toEqual(
        [
          "notification row n-jr-miss: badParams",
          "notification row n-jr-num: badParams",
        ].sort(),
      );
    } finally {
      error.mockRestore();
    }
  });

  it("jobRefunded 写进 PG 读回往返，落库的 params 只有 jobId（#2885）", async () => {
    const notifier = new PostgresNotifier(pool, () => NOTIFY_NOW);
    await notifier.publish("u1", { kind: "jobRefunded", jobId: "job-r1" });

    expect(
      (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
    ).toEqual([{ kind: "jobRefunded", jobId: "job-r1" }]);
    // 点击通知走 findFor：读不回就没有跳转目标，通知页会把点击当 404。
    const first = (await notifier.listFor("u1", { limit: 50 }))[0];
    expect(await notifier.findFor("u1", first.id)).toEqual(first);
    // 落库的 params 只有 jobId：退款金额不进库（#27 红线，金额与状态
    // 在 Job 详情页看）。
    const { rows } = await pool.query(
      `SELECT params FROM notifications WHERE user_id = 'u1' AND kind = 'jobRefunded'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].params).toEqual({ jobId: "job-r1" });
  });

  // #2897 的 No-show 自动取消 kind：读回侧与写入侧对称校验，params 缺
  // jobId 或不是字符串的行按坏行跳过并记 badParams 日志，同批好行照常
  // 返回。
  it("jobNoShowAutoCancelled 的坏参数（缺 jobId、jobId 是数字）：跳过坏行并记 badParams 日志，好行照常返回（#2897）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", {
      kind: "jobNoShowAutoCancelled",
      jobId: "job-ns-ok",
    });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
        ('n-ns-miss', 'u1', 'jobNoShowAutoCancelled', '{}'::jsonb, now()),
        ('n-ns-num', 'u1', 'jobNoShowAutoCancelled', '{"jobId":42}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([{ kind: "jobNoShowAutoCancelled", jobId: "job-ns-ok" }]);
      expect(error).toHaveBeenCalledTimes(2);
      expect(error.mock.calls.map((call) => call[0]).sort()).toEqual(
        [
          "notification row n-ns-miss: badParams",
          "notification row n-ns-num: badParams",
        ].sort(),
      );
    } finally {
      error.mockRestore();
    }
  });

  it("jobNoShowAutoCancelled 写进 PG 读回往返，落库的 params 只有 jobId（#2897）", async () => {
    const notifier = new PostgresNotifier(pool, () => NOTIFY_NOW);
    await notifier.publish("u1", {
      kind: "jobNoShowAutoCancelled",
      jobId: "job-ns1",
    });

    expect(
      (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
    ).toEqual([{ kind: "jobNoShowAutoCancelled", jobId: "job-ns1" }]);
    // 点击通知走 findFor：读不回就没有跳转目标，通知页会把点击当 404。
    const first = (await notifier.listFor("u1", { limit: 50 }))[0];
    expect(await notifier.findFor("u1", first.id)).toEqual(first);
    // 落库的 params 只有 jobId：扣分、取消原因不进库（#27 红线，取消
    // 状态与退款进度在 Job 详情页看）。
    const { rows } = await pool.query(
      `SELECT params FROM notifications WHERE user_id = 'u1' AND kind = 'jobNoShowAutoCancelled'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].params).toEqual({ jobId: "job-ns1" });
  });

  // #3195 的 Guarantee 线下转账已退款 kind：读回侧与写入侧对称校验，
  // params 缺 jobId 或不是字符串的行按坏行跳过并记 badParams 日志，同批
  // 好行照常返回。
  it("jobRefundedOffline 的坏参数（缺 jobId、jobId 是数字）：跳过坏行并记 badParams 日志，好行照常返回（#3195）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", {
      kind: "jobRefundedOffline",
      jobId: "job-ro-ok",
    });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
        ('n-ro-miss', 'u1', 'jobRefundedOffline', '{}'::jsonb, now()),
        ('n-ro-num', 'u1', 'jobRefundedOffline', '{"jobId":42}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([{ kind: "jobRefundedOffline", jobId: "job-ro-ok" }]);
      expect(error).toHaveBeenCalledTimes(2);
      expect(error.mock.calls.map((call) => call[0]).sort()).toEqual(
        [
          "notification row n-ro-miss: badParams",
          "notification row n-ro-num: badParams",
        ].sort(),
      );
    } finally {
      error.mockRestore();
    }
  });

  // #3313 的无人抢单过期 kind：读回侧与写入侧对称校验，坏行跳过并记
  // badParams 日志，同批好行照常返回。
  it("jobExpiredUnclaimed 的坏参数（缺 jobId、jobId 是数字）：跳过坏行并记 badParams 日志，好行照常返回（#3313）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", {
      kind: "jobExpiredUnclaimed",
      jobId: "job-eu-ok",
    });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
        ('n-eu-miss', 'u1', 'jobExpiredUnclaimed', '{}'::jsonb, now()),
        ('n-eu-num', 'u1', 'jobExpiredUnclaimed', '{"jobId":42}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([{ kind: "jobExpiredUnclaimed", jobId: "job-eu-ok" }]);
      expect(error.mock.calls.map((call) => call[0]).sort()).toEqual(
        [
          "notification row n-eu-miss: badParams",
          "notification row n-eu-num: badParams",
        ].sort(),
      );
    } finally {
      error.mockRestore();
    }
  });

  it("jobRefundedOffline 写进 PG 读回往返，落库的 params 只有 jobId（#3195）", async () => {
    const notifier = new PostgresNotifier(pool, () => NOTIFY_NOW);
    await notifier.publish("u1", {
      kind: "jobRefundedOffline",
      jobId: "job-ro1",
    });

    expect(
      (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
    ).toEqual([{ kind: "jobRefundedOffline", jobId: "job-ro1" }]);
    // 点击通知走 findFor：读不回就没有跳转目标，通知页会把点击当 404。
    const first = (await notifier.listFor("u1", { limit: 50 }))[0];
    expect(await notifier.findFor("u1", first.id)).toEqual(first);
    // 落库的 params 只有 jobId：退款金额、银行流水号不进库（#27 红线，
    // 金额与状态在 Job 详情页看）。
    const { rows } = await pool.query(
      `SELECT params FROM notifications WHERE user_id = 'u1' AND kind = 'jobRefundedOffline'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].params).toEqual({ jobId: "job-ro1" });
  });

  // #3026 的发单方取消 kind：读回侧与写入侧对称校验，params 缺字段或
  // 类型不对的行按坏行跳过并记 badParams 日志，同批好行照常返回。
  it("jobCancelledByRequester 的坏参数（缺 jobId、callOutPaid 是字符串）：跳过坏行并记 badParams 日志，好行照常返回（#3026）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", {
      kind: "jobCancelledByRequester",
      jobId: "job-cr-ok",
      assignmentId: "assignment-cr-ok",
      callOutPaid: false,
    });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
        ('n-cr-miss', 'u1', 'jobCancelledByRequester', '{"assignmentId":"a","callOutPaid":false}'::jsonb, now()),
        ('n-cr-str', 'u1', 'jobCancelledByRequester', '{"jobId":"job-cr-x","assignmentId":"a","callOutPaid":"yes"}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([
        {
          kind: "jobCancelledByRequester",
          jobId: "job-cr-ok",
          assignmentId: "assignment-cr-ok",
          callOutPaid: false,
        },
      ]);
      expect(error).toHaveBeenCalledTimes(2);
      expect(error.mock.calls.map((call) => call[0]).sort()).toEqual(
        [
          "notification row n-cr-miss: badParams",
          "notification row n-cr-str: badParams",
        ].sort(),
      );
    } finally {
      error.mockRestore();
    }
  });

  it("jobCancelledByRequester 写进 PG 读回往返，落库的 params 只有 id 和布尔值（#3026）", async () => {
    const notifier = new PostgresNotifier(pool, () => NOTIFY_NOW);
    await notifier.publish("u1", {
      kind: "jobCancelledByRequester",
      jobId: "job-cr1",
      assignmentId: "assignment-cr1",
      callOutPaid: true,
    });

    expect(
      (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
    ).toEqual([
      {
        kind: "jobCancelledByRequester",
        jobId: "job-cr1",
        assignmentId: "assignment-cr1",
        callOutPaid: true,
      },
    ]);
    // 点击通知走 findFor：读不回就没有跳转目标，通知页会把点击当 404。
    const first = (await notifier.listFor("u1", { limit: 50 }))[0];
    expect(await notifier.findFor("u1", first.id)).toEqual(first);
    // 落库的 params 只有 id 和布尔值：金额不进库（#27 红线，金额与状态
    // 在 Assignment 详情页看，#3027）。
    const { rows } = await pool.query(
      `SELECT params FROM notifications WHERE user_id = 'u1' AND kind = 'jobCancelledByRequester'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].params).toEqual({
      jobId: "job-cr1",
      assignmentId: "assignment-cr1",
      callOutPaid: true,
    });
  });

  it("payoutTransferred 的坏参数（缺 payoutLineId、payoutLineId 是数字）：跳过坏行并记 badParams 日志，好行照常返回（#2900）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", {
      kind: "payoutTransferred",
      payoutLineId: "payout-line-ok",
    });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
        ('n-pt-miss', 'u1', 'payoutTransferred', '{}'::jsonb, now()),
        ('n-pt-num', 'u1', 'payoutTransferred', '{"payoutLineId":42}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([{ kind: "payoutTransferred", payoutLineId: "payout-line-ok" }]);
      expect(error).toHaveBeenCalledTimes(2);
      expect(error.mock.calls.map((call) => call[0]).sort()).toEqual(
        [
          "notification row n-pt-miss: badParams",
          "notification row n-pt-num: badParams",
        ].sort(),
      );
    } finally {
      error.mockRestore();
    }
  });

  it("payoutTransferred 写进 PG 读回往返，落库的 params 只有 payoutLineId（#2900）", async () => {
    const notifier = new PostgresNotifier(pool, () => NOTIFY_NOW);
    await notifier.publish("u1", {
      kind: "payoutTransferred",
      payoutLineId: "payout-line-1",
    });

    expect(
      (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
    ).toEqual([{ kind: "payoutTransferred", payoutLineId: "payout-line-1" }]);
    // 点击通知走 findFor：读不回就没有跳转目标，通知页会把点击当 404。
    const first = (await notifier.listFor("u1", { limit: 50 }))[0];
    expect(await notifier.findFor("u1", first.id)).toEqual(first);
    // 落库的 params 只有 payoutLineId：金额、账号、流水号不进库
    // （#27 红线，收入页已有这些信息，ADR 0015）。
    const { rows } = await pool.query(
      `SELECT params FROM notifications WHERE user_id = 'u1' AND kind = 'payoutTransferred'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].params).toEqual({ payoutLineId: "payout-line-1" });
  });

  it("payoutFailed 的坏参数（缺 amount、amount 是字符串 / 负数 / 小数）：跳过坏行并记 badParams 日志，好行照常返回（#2919）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", {
      kind: "payoutFailed",
      payoutLineId: "payout-line-ok",
      amount: 12345,
    });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES
        ('n-pf-miss', 'u1', 'payoutFailed', '{"payoutLineId":"x"}'::jsonb, now()),
        ('n-pf-str', 'u1', 'payoutFailed', '{"payoutLineId":"x","amount":"120"}'::jsonb, now()),
        ('n-pf-neg', 'u1', 'payoutFailed', '{"payoutLineId":"x","amount":-120}'::jsonb, now()),
        ('n-pf-frac', 'u1', 'payoutFailed', '{"payoutLineId":"x","amount":120.5}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([
        { kind: "payoutFailed", payoutLineId: "payout-line-ok", amount: 12345 },
      ]);
      expect(error).toHaveBeenCalledTimes(4);
      expect(error.mock.calls.map((call) => call[0]).sort()).toEqual(
        [
          "notification row n-pf-miss: badParams",
          "notification row n-pf-str: badParams",
          "notification row n-pf-neg: badParams",
          "notification row n-pf-frac: badParams",
        ].sort(),
      );
    } finally {
      error.mockRestore();
    }
  });

  it("payoutFailed 写进 PG 读回往返，落库的 params 只有 payoutLineId 和 amount（#2919）", async () => {
    const notifier = new PostgresNotifier(pool, () => NOTIFY_NOW);
    await notifier.publish("u1", {
      kind: "payoutFailed",
      payoutLineId: "payout-line-2",
      amount: 12345,
    });

    expect(
      (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
    ).toEqual([
      { kind: "payoutFailed", payoutLineId: "payout-line-2", amount: 12345 },
    ]);
    // 点击通知走 findFor：读不回就没有跳转目标，通知页会把点击当 404。
    const first = (await notifier.listFor("u1", { limit: 50 }))[0];
    expect(await notifier.findFor("u1", first.id)).toEqual(first);
    // 落库的 params 只有 payoutLineId 与 amount（金额进事件是 #27 红线
    // 的例外，票面明确要求）：账号、户名、失败原因、流水号不进库
    // （ADR 0015）。
    const { rows } = await pool.query(
      `SELECT params FROM notifications WHERE user_id = 'u1' AND kind = 'payoutFailed'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].params).toEqual({ payoutLineId: "payout-line-2", amount: 12345 });
  });

  it("新 kind 的合法事件写进 PG 并按 kind 读回，findFor 也读得出（#1778）", async () => {
    const notifier = new PostgresNotifier(pool, () => NOTIFY_NOW);
    const events: NotificationEvent[] = [
      { kind: "variationProposed", jobId: "job-1", assignmentId: "a-1" },
      {
        kind: "variationResponded",
        jobId: "job-1",
        assignmentId: "a-1",
        approved: true,
      },
      { kind: "disputeOpened", jobId: "job-1", assignmentId: "a-1" },
      { kind: "disputeResolved", jobId: "job-1", assignmentId: "a-1" },
      { kind: "credentialReviewed", credentialId: "cred-1", verified: false },
      // 身份核验的审核结果（#2516）：只带 verificationId 与 verified。
      {
        kind: "identityVerificationReviewed",
        verificationId: "idv-1",
        verified: true,
      },
      { kind: "assignmentAbandoned", jobId: "job-1", assignmentId: "a-1" },
      { kind: "assignmentAbandonedExpired", jobId: "job-1", assignmentId: "a-1" },
      // 自动抢单的两个 kind（#1951）：autoGrabPaused 没有 params。
      { kind: "autoGrabbed", jobId: "job-1", assignmentId: "a-1" },
      { kind: "autoGrabPaused" },
      // Ban 的两个 kind（#2011）：没有 params（理由、到期日不进通知）。
      { kind: "workerBanned" },
      { kind: "workerUnbanned" },
      // No-show 的两个 kind（#2612）：只带 jobId 与 assignmentId。
      { kind: "assignmentNoShowWorker", jobId: "job-1", assignmentId: "a-1" },
      { kind: "assignmentNoShow", jobId: "job-2", assignmentId: "a-2" },
      // 到期未付款的两个 kind（VAR-009，#3688 拆 1）：与
      // variationProposed 同形，只带 jobId 与 assignmentId。
      {
        kind: "variationExpiredUnpaidRequester",
        jobId: "job-1",
        assignmentId: "a-1",
      },
      {
        kind: "variationExpiredUnpaidWorker",
        jobId: "job-1",
        assignmentId: "a-1",
      },
    ];
    for (const event of events) {
      await notifier.publish("u1", event);
    }

    const written = (await notifier.listFor("u1", { limit: 50 })).map(
      (n) => n.event,
    );
    expect(written).toEqual([
      {
        kind: "variationExpiredUnpaidWorker",
        jobId: "job-1",
        assignmentId: "a-1",
      },
      {
        kind: "variationExpiredUnpaidRequester",
        jobId: "job-1",
        assignmentId: "a-1",
      },
      { kind: "assignmentNoShow", jobId: "job-2", assignmentId: "a-2" },
      { kind: "assignmentNoShowWorker", jobId: "job-1", assignmentId: "a-1" },
      { kind: "workerUnbanned" },
      { kind: "workerBanned" },
      { kind: "autoGrabPaused" },
      { kind: "autoGrabbed", jobId: "job-1", assignmentId: "a-1" },
      {
        kind: "assignmentAbandonedExpired",
        jobId: "job-1",
        assignmentId: "a-1",
      },
      { kind: "assignmentAbandoned", jobId: "job-1", assignmentId: "a-1" },
      {
        kind: "identityVerificationReviewed",
        verificationId: "idv-1",
        verified: true,
      },
      { kind: "credentialReviewed", credentialId: "cred-1", verified: false },
      { kind: "disputeResolved", jobId: "job-1", assignmentId: "a-1" },
      { kind: "disputeOpened", jobId: "job-1", assignmentId: "a-1" },
      {
        kind: "variationResponded",
        jobId: "job-1",
        assignmentId: "a-1",
        approved: true,
      },
      { kind: "variationProposed", jobId: "job-1", assignmentId: "a-1" },
    ]);

    // 点击通知走 findFor：读不回就没有跳转目标，通知页会把点击当 404。
    const first = (await notifier.listFor("u1", { limit: 50 }))[0];
    expect(await notifier.findFor("u1", first.id)).toEqual(first);
  });

  it("库里有认不出的 kind：跳过坏行并记一条日志，其余行照常返回（#653）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
    // 直接混进一行 kind 是未来版本的：params 里有内容也不该进日志。
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES ('n-unknown', 'u1', 'futureKind', '{"jobId":"job-leak"}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([{ kind: "jobGrabbed", jobId: "job-1" }]);
      // 日志只有行 id 和原因类别，不含 params 内容
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls).toEqual([
        ["notification row n-unknown: unknownKind"],
      ]);
    } finally {
      error.mockRestore();
    }
  });

  it("库里 params 缺字段：同样跳过坏行并记一条日志，其余行照常返回（#653）", async () => {
    const notifier = new PostgresNotifier(pool);
    await notifier.publish("u1", { kind: "chatMessage", assignmentId: "a-1" });
    // jobGrabbed 需要 params.jobId：只放别的字段或什么都不放就是坏行。
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES ('n-bad-params', 'u1', 'jobGrabbed', '{}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (await notifier.listFor("u1", { limit: 50 })).map((n) => n.event),
      ).toEqual([{ kind: "chatMessage", assignmentId: "a-1" }]);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls).toEqual([
        ["notification row n-bad-params: badParams"],
      ]);
    } finally {
      error.mockRestore();
    }
  });

  it("listPageFor 一页混有多条坏行：items 少于 limit 但 nextCursor 仍指向本页原始窗口的最后一行（坏行），翻页拿得到后面的好行（#992）", async () => {
    const notifier = new PostgresNotifier(pool);
    // seq 从旧到新：job-1、job-2（好）、n-bad-a、n-bad-b（坏）、job-3（好）。
    // limit 3 的原始窗口（新的在前）= job-3、n-bad-b、n-bad-a，两条是坏行：
    // 按解析后的条数判断会以为没有下一页，后面的好行就再也翻不到了。
    await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
    await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-2" });
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES ('n-bad-a', 'u1', 'jobGrabbed', '{}'::jsonb, now())`,
    );
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES ('n-bad-b', 'u1', 'jobGrabbed', '{}'::jsonb, now())`,
    );
    await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-3" });

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const page1 = await notifier.listPageFor("u1", { limit: 3 });
      expect(page1.items.map((n) => n.event)).toEqual([
        { kind: "jobGrabbed", jobId: "job-3" },
      ]);
      // 游标是第 3 条原始行（坏行 n-bad-a）的 id：不是 null（按解析后
      // 条数判断的错法）、不是解析后的最后一条（job-3）、也不是第 4 条
      // 原始行（job-2，before 严格小于会把 job-2 漏掉）。
      expect(page1.nextCursor).toBe("n-bad-a");

      const page2 = await notifier.listPageFor("u1", {
        limit: 3,
        before: page1.nextCursor ?? undefined,
      });
      expect(page2.items.map((n) => n.event)).toEqual([
        { kind: "jobGrabbed", jobId: "job-2" },
        { kind: "jobGrabbed", jobId: "job-1" },
      ]);
      expect(page2.nextCursor).toBeNull();
    } finally {
      error.mockRestore();
    }
  });

  it("listPageFor 一个窗口 21 条原始行全是坏行：第一页 items 为空但 nextCursor 仍指向本页原始窗口最后一行，翻页拿得到后面的好行（#992）", async () => {
    const notifier = new PostgresNotifier(pool);
    // 先落 2 条好行（seq 更小），再批量插 21 条坏行（g 越大 seq 越大、
    // 越新）：第一页 limit 20 的原始行窗口 n-bad-21 … n-bad-2 全是坏行，
    // items 为空——但库里还有更早的好行，nextCursor 不能是 null。
    await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
    await notifier.publish("u1", { kind: "chatMessage", assignmentId: "a-1" });
    await pool.query(`
      INSERT INTO notifications (id, user_id, kind, params, created_at)
      SELECT 'n-bad-' || g, 'u1', 'jobGrabbed', '{}'::jsonb, now()
      FROM generate_series(1, 21) AS g
    `);

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const page1 = await notifier.listPageFor("u1", { limit: 20 });
      expect(page1.items).toEqual([]);
      // 第 20 条原始行是 n-bad-2（新的在前，21 条坏行里第二旧的那条）；
      // 错取第 21 条（n-bad-1）当游标会把那一行永久漏掉。
      expect(page1.nextCursor).toBe("n-bad-2");

      const page2 = await notifier.listPageFor("u1", {
        limit: 20,
        before: page1.nextCursor ?? undefined,
      });
      expect(page2.items.map((n) => n.event)).toEqual([
        { kind: "chatMessage", assignmentId: "a-1" },
        { kind: "jobGrabbed", jobId: "job-1" },
      ]);
      expect(page2.nextCursor).toBeNull();
    } finally {
      error.mockRestore();
    }
  });

  it("findFor 碰上坏行：同样记一条日志并返回 undefined（#653）", async () => {
    await pool.query(
      `INSERT INTO notifications (id, user_id, kind, params, created_at) VALUES ('n-unknown', 'u2', 'futureKind', '{}'::jsonb, now())`,
    );

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const found = await new PostgresNotifier(pool).findFor(
        "u2",
        "n-unknown",
      );
      expect(found).toBeUndefined();
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls).toEqual([
        ["notification row n-unknown: unknownKind"],
      ]);
    } finally {
      error.mockRestore();
    }
  });

  /** 生产组装同款接线（getServerMarketplace 给 marketplace 注 PostgresNotifier）。 */
  function marketplace(): Marketplace {
    return withInstantPayment(createMarketplace({
      clock: new FakeClock(NOTIFY_NOW),
      repo: new PostgresRepository(pool),
      payments: new FakePaymentGateway(),
      notifier: new PostgresNotifier(pool),
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
    }));
  }

  it("Grab 的通知写进 PG：notifications 表里能查到给 Requester 的 jobGrabbed", async () => {
    const market = marketplace();
    // categories 由迁移预置，不用先建用户（notifications 无外键）。
    const job = await market.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2026-12-11T09:00:00.000Z"),
        end: new Date("2026-12-11T12:00:00.000Z"),
      },
    });
    await market.grab("w1", job.id);

    const result = await pool.query<{ kind: string; params: { jobId: string } }>(
      "SELECT kind, params FROM notifications WHERE user_id = 'r1'",
    );
    expect(result.rows).toEqual([
      { kind: "jobGrabbed", params: { jobId: job.id } },
    ]);
  });

  // ---- publish × runAudited（#3175）：站内通知与审计行同一个环境事务
  //（ADR 0027「存储」），业务回滚时不留通知。----
  const notifierAuditEntries = (action: AuditAction, subjectId: string): AuditEntry[] => [
    {
      actor: { kind: "user", userId: "operator-1" },
      action,
      subject: { type: "user", id: subjectId },
      object: null,
      scopeOrganizationId: null,
      reason: null,
    },
  ];

  it("runAudited 里 publish：通知与审计行同事务提交（#3175 验收 1）", async () => {
    const notifier = new PostgresNotifier(pool, () => NOTIFY_NOW);
    const log = new PostgresAuditLog(pool);
    let published = false;
    await log.runAudited(
      notifierAuditEntries("warrantyRepair.assign", "u-audit-ok"),
      async () => {
        await notifier.publish("u-audit-ok", {
          kind: "jobGrabbed",
          jobId: "job-1",
        });
        published = true;
      },
    );
    // publish 确实执行过：通知与审计行都在
    expect(published).toBe(true);
    const notifications = await pool.query<{ kind: string }>(
      "SELECT kind FROM notifications WHERE user_id = 'u-audit-ok'",
    );
    expect(notifications.rows).toEqual([{ kind: "jobGrabbed" }]);
    const audit = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'warrantyRepair.assign'",
    );
    expect(audit.rows[0]!.n).toBe(1);
  });

  it("runAudited 里 publish：审计插入失败（非法动作码），通知被回滚（#3175 验收 1）", async () => {
    const notifier = new PostgresNotifier(pool, () => NOTIFY_NOW);
    const log = new PostgresAuditLog(pool);
    let published = false;
    await expect(
      log.runAudited(
        notifierAuditEntries("not.an.action" as AuditAction, "u-audit-bad"),
        async () => {
          await notifier.publish("u-audit-bad", {
            kind: "jobGrabbed",
            jobId: "job-1",
          });
          published = true;
        },
      ),
    ).rejects.toThrow(AuditEntryInvalidError);
    // publish 确实执行过：下面查不到通知是回滚造成的，不是没写
    expect(published).toBe(true);
    const notifications = await pool.query(
      "SELECT 1 FROM notifications WHERE user_id = 'u-audit-bad'",
    );
    expect(notifications.rows).toHaveLength(0);
    const audit = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'warrantyRepair.assign'",
    );
    expect(audit.rows[0]!.n).toBe(0);
  });

  // ---- publish × afterCommit（#3237）：短信离开平台，事务回滚撤不回来；
  // runAudited 里经 SmsNotifier publish 的短信延迟到提交后才发，回滚不发。----
  const SMS_PHONE = "+64210000002";
  const NEW_JOB_SMS_TEXT =
    "A new job is available to grab. Open Worko to check details.";

  function smsNotifierOver(sms: FakeSmsSender) {
    return new SmsNotifier({
      inner: new PostgresNotifier(pool, () => NOTIFY_NOW),
      users: new PostgresRepository(pool),
      sms,
      clock: new FakeClock(NOTIFY_NOW),
      deferUntilCommit: afterCommit,
    });
  }

  it("runAudited 里经 SmsNotifier publish：事务提交后短信发一次，提交前一条不发（#3237 验收 1）", async () => {
    const log = new PostgresAuditLog(pool);
    const sms = new FakeSmsSender();
    const smsNotifier = smsNotifierOver(sms);
    const worker = await new PostgresRepository(pool).createUser({
      phone: SMS_PHONE,
      role: "worker",
    });
    let sentInside = -1;
    await log.runAudited(
      notifierAuditEntries("warrantyRepair.assign", worker.id),
      async () => {
        await smsNotifier.publish(worker.id, {
          kind: "newJobAvailable",
          jobId: "job-sms-1",
        });
        // 事务还没提交：短信必须一条都没发（延迟证明）
        sentInside = sms.sent.length;
      },
    );
    expect(sentInside).toBe(0);
    // 提交后恰好发一条，文案按用户语言（未设 lang 回落 en）
    expect(sms.sent).toEqual([{ phone: SMS_PHONE, message: NEW_JOB_SMS_TEXT }]);
    // 站内通知与审计行照常在同一个事务里提交
    const notifications = await pool.query(
      "SELECT 1 FROM notifications WHERE user_id = $1",
      [worker.id],
    );
    expect(notifications.rows).toHaveLength(1);
    const audit = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'warrantyRepair.assign'",
    );
    expect(audit.rows[0]!.n).toBe(1);
  });

  it("runAudited 里经 SmsNotifier publish：审计写失败回滚，站内通知不落、短信不发（#3237 验收 2）", async () => {
    const log = new PostgresAuditLog(pool);
    const sms = new FakeSmsSender();
    const smsNotifier = smsNotifierOver(sms);
    const worker = await new PostgresRepository(pool).createUser({
      phone: SMS_PHONE,
      role: "worker",
    });
    let published = false;
    await expect(
      log.runAudited(
        notifierAuditEntries("not.an.action" as AuditAction, worker.id),
        async () => {
          await smsNotifier.publish(worker.id, {
            kind: "newJobAvailable",
            jobId: "job-sms-2",
          });
          published = true;
        },
      ),
    ).rejects.toThrow(AuditEntryInvalidError);
    // publish 确实执行过：短信不发是回滚丢弃回调造成的，不是没走到
    expect(published).toBe(true);
    expect(sms.sent).toHaveLength(0);
    const notifications = await pool.query(
      "SELECT 1 FROM notifications WHERE user_id = $1",
      [worker.id],
    );
    expect(notifications.rows).toHaveLength(0);
    const audit = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'warrantyRepair.assign'",
    );
    expect(audit.rows[0]!.n).toBe(0);
  });

  it("不在 runAudited 里经 SmsNotifier publish：短信照旧立即发，publish 等短信发完才返回（#3237 验收 1③）", async () => {
    // 真异步的短信渠道：sendSms 先让出 10ms 再记录。FakeSmsSender 在第一个
    // await 之前就同步 push，fire-and-forget 也会是绿的，证明不了 publish
    // 等到了短信发完
    class SlowSmsSender extends FakeSmsSender {
      override async sendSms(phone: string, message: string): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, 10));
        await super.sendSms(phone, message);
      }
    }
    const sms = new SlowSmsSender();
    const smsNotifier = smsNotifierOver(sms);
    const worker = await new PostgresRepository(pool).createUser({
      phone: SMS_PHONE,
      role: "worker",
    });
    await smsNotifier.publish(worker.id, {
      kind: "newJobAvailable",
      jobId: "job-sms-3",
    });
    expect(sms.sent).toEqual([{ phone: SMS_PHONE, message: NEW_JOB_SMS_TEXT }]);
    const notifications = await pool.query(
      "SELECT 1 FROM notifications WHERE user_id = $1",
      [worker.id],
    );
    expect(notifications.rows).toHaveLength(1);
  });

  it("afterCommit 回调抛错：runAudited 照常 resolve、已提交的行都在，错误只进日志（#3237 验收 3）", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = new PostgresAuditLog(pool);
    const notifier = new PostgresNotifier(pool, () => NOTIFY_NOW);
    try {
      const result = await log.runAudited(
        notifierAuditEntries("warrantyRepair.assign", "u-after-commit"),
        async () => {
          // 业务写照常（直接走站内通知，同上面 #3175 的用例）
          await notifier.publish("u-after-commit", {
            kind: "jobGrabbed",
            jobId: "job-1",
          });
          await afterCommit(() => {
            throw new Error("同步抛错");
          });
          await afterCommit(async () => {
            throw new Error("异步抛错");
          });
          return "done";
        },
      );
      // 回调抛错不影响返回值与已提交的行
      expect(result).toBe("done");
      const notifications = await pool.query(
        "SELECT 1 FROM notifications WHERE user_id = 'u-after-commit'",
      );
      expect(notifications.rows).toHaveLength(1);
      const audit = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM audit_log WHERE action = 'warrantyRepair.assign'",
      );
      expect(audit.rows[0]!.n).toBe(1);
      // 两个失败回调各记一条日志：完整文案只到错误名，不带 message
      expect(errorSpy).toHaveBeenCalledTimes(2);
      expect(errorSpy.mock.calls.map((call) => call[0])).toEqual([
        "afterCommit callback failed: Error",
        "afterCommit callback failed: Error",
      ]);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

// DisputeStore 的 PostgreSQL 适配器（#423）：契约用例与
// InMemoryDisputeStore（app/core/dispute.test.ts）同一组，加真实库上的
// 并发创建——assignment_id 主键是「每个 Assignment 至多一条 Dispute」
// 并发下的最终防线。命令层接入（commandsFor）在 #424，这里跑通 core +
// 适配器。
const DISPUTE_NOW = new Date("2026-12-11T08:00:00.000Z");

describePg("PostgresDisputeStore（#423）", () => {
  let pool: Pool;
  let store: PostgresDisputeStore;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    store = new PostgresDisputeStore(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  /**
   * 契约用例用固定的 assignment id 直接 create（dispute-contract.ts 的
   * newRecord），先把对应的 Assignment 行备好满足外键；真实流程里
   * Assignment 一定先于 Dispute 记录存在。
   */
  async function seedContractAssignments() {
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at, disputed_at, no_show_at)
       VALUES
         ('assignment-1', 'job-1', 'worker-1', 'requester-1', 'disputed', $1, $1, NULL),
         ('assignment-2', 'job-2', 'worker-1', 'requester-1', 'disputed', $1, $1, NULL),
         ('assignment-3', 'job-3', 'worker-1', 'requester-1', 'withdrawn', $1, NULL, $1),
         ('assignment-4', 'job-4', 'worker-1', 'requester-1', 'withdrawn', $1, NULL, $1)`,
      [DISPUTE_NOW],
    );
  }

  disputeStoreContract("PostgresDisputeStore", async () => ({
    store,
    // confirmWithEntries 写下的账：用共享同一 pool 的仓库读。
    ledger: () => new PostgresRepository(pool).listLedgerEntries(),
    // 驳回留痕只存不显示（#433 决定过；#3667 起 port 上有按单读，这个
    // 全量读法只给契约用例核对写入内容）：契约用例直接 SQL 读表，可空
    // 列 NULL 读回时不带该键（对齐 recordFromRow）。
    verdictRejections: async (): Promise<DisputeVerdictRejection[]> => {
      const { rows } = await pool.query<{
        assignment_id: string;
        verdict_kind: DisputeVerdictRejection["verdictKind"];
        worker_bps: number | null;
        submitted_by: string;
        submitted_at: Date;
        rejected_by: string;
        rejected_at: Date;
        reason: string | null;
      }>(
        "SELECT assignment_id, verdict_kind, worker_bps, submitted_by, submitted_at, rejected_by, rejected_at, reason FROM dispute_verdict_rejections ORDER BY seq",
      );
      return rows.map((row) => ({
        assignmentId: row.assignment_id,
        verdictKind: row.verdict_kind,
        ...(row.worker_bps === null ? {} : { workerBps: row.worker_bps }),
        submittedBy: row.submitted_by,
        submittedAt: row.submitted_at,
        rejectedBy: row.rejected_by,
        rejectedAt: row.rejected_at,
        ...(row.reason === null ? {} : { reason: row.reason }),
      }));
    },
    // No-show 裁定审计事件只存不显示（#2559，port 上没有读）：契约用例
    // 直接 SQL 读表，按写入顺序。
    noShowVerdictEvents: async (): Promise<NoShowVerdictEvent[]> => {
      const { rows } = await pool.query<{
        assignment_id: string;
        verdict_kind: NoShowVerdictEvent["verdictKind"];
        operator_id: string;
        at: Date;
      }>(
        "SELECT assignment_id, verdict_kind, operator_id, at FROM no_show_verdict_events ORDER BY seq",
      );
      return rows.map((row) => ({
        assignmentId: row.assignment_id,
        verdictKind: row.verdict_kind,
        operatorId: row.operator_id,
        at: row.at,
      }));
    },
    reset: seedContractAssignments,
    // 契约用例没有发布 / Grab 流程，Assignment 行按 id 直接 SQL 读写
    setAssignmentStatus: async (id, status) => {
      const result = await pool.query(
        "UPDATE assignments SET status = $2 WHERE id = $1",
        [id, status],
      );
      if (result.rowCount === 0) {
        throw new Error(`assignment ${id} is not seeded`);
      }
    },
    assignmentStatus: async (id) => {
      const { rows } = await pool.query<{ status: string }>(
        "SELECT status FROM assignments WHERE id = $1",
        [id],
      );
      return rows[0]?.status;
    },
  }));

  // #3813：reason 是加出来的可空列。列的形状（text、可空、无默认值）和
  // 「加列之前就有的旧留痕」读回不带 reason 键，只有 PG 端验得到：直接
  // SQL 插一行不写 reason 的留痕（旧代码写入的形状），再按单读出。
  it("dispute_verdict_rejections.reason（#3813）：可空的 text、没有默认值；加列之前的旧留痕读回不带 reason 键", async () => {
    const columns = await pool.query<{
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name = 'dispute_verdict_rejections'
         AND column_name = 'reason'`,
    );
    expect(columns.rows).toEqual([
      { data_type: "text", is_nullable: "YES", column_default: null },
    ]);

    await seedContractAssignments();
    // 只插入触发器只挡 UPDATE / DELETE：照旧代码的列清单直接插入
    await pool.query(
      `INSERT INTO dispute_verdict_rejections
         (assignment_id, verdict_kind, submitted_by, submitted_at, rejected_by, rejected_at)
       VALUES ('assignment-1', 'payWorker', 'operator-1', $1, 'operator-finance', $1)`,
      [DISPUTE_NOW],
    );
    expect(await store.verdictRejectionsFor("assignment-1")).toStrictEqual([
      {
        assignmentId: "assignment-1",
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        submittedAt: DISPUTE_NOW,
        rejectedBy: "operator-finance",
        rejectedAt: DISPUTE_NOW,
      },
    ]);
  });

  // listPendingAcceptancePage 的契约（#3626）：与 InMemoryDisputeStore
  // 共用同一组用例，Assignment 行用真实仓库建（saveJob / claimJob /
  // transitionAssignment），每条用例前 truncate。
  disputePendingPageContract(
    "PostgresDisputeStore.listPendingAcceptancePage（#3626 契约）",
    async () => ({
      store,
      repo: new PostgresRepository(pool),
      reset: async () => {
        await truncateAll(pool);
      },
    }),
  );

  // #3626：契约锁两边行为一致，这里锁查库次数与计划——count + 本页至多
  // 两条（不随 Assignment / Dispute 总数增长），limit = 0 只发 count，
  // 非法参数不碰库。
  it("listPendingAcceptancePage 查库次数固定：本页 2 次、limit = 0 只发 1 次 count、非法参数 0 次", async () => {
    await seedContractAssignments();
    await store.create({
      assignmentId: "assignment-1",
      jobId: "job-1",
      photoRefs: [],
    });
    const query = vi.spyOn(pool, "query");
    try {
      const page = await store.listPendingAcceptancePage({ limit: 1, offset: 0 });
      // assignment-1（disputed + 记录未结案）与 assignment-2（disputed
      // 无记录）都待处理，只取本页 1 行
      expect(page.total).toBe(2);
      expect(page.entries).toHaveLength(1);
      expect(query).toHaveBeenCalledTimes(2);
      query.mockClear();
      const totalOnly = await store.listPendingAcceptancePage({
        limit: 0,
        offset: 0,
      });
      expect(totalOnly).toEqual({ entries: [], total: 2 });
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();
      await expect(
        store.listPendingAcceptancePage({ limit: -1, offset: 0 }),
      ).rejects.toThrow(RangeError);
      expect(query).toHaveBeenCalledTimes(0);
    } finally {
      query.mockRestore();
    }
  });

  // #3667 / #1101：契约锁两边行为一致，这里锁查库次数——一条按
  // (assignment_id, seq) 索引的查询拿全部，不随留痕数或全平台 Dispute
  // 数增长；非法 id 不发 SQL。
  it("verdictRejectionsFor 查库次数固定：有留痕 1 次、非法 id 0 次（#3667）", async () => {
    // 局部常量（写法同下面 Bad-faith 用例的 REVOKED_AT，2026-12-11 NZDT）。
    const rejectedAt = new Date("2026-12-11T10:00:00.000Z");
    const resubmittedAt = new Date("2026-12-11T11:00:00.000Z");
    await seedContractAssignments();
    await pool.query(
      `INSERT INTO dispute_verdict_rejections
         (assignment_id, verdict_kind, worker_bps, submitted_by, submitted_at, rejected_by, rejected_at)
       VALUES
         ('assignment-1', 'payWorker', NULL, 'operator-1', $1, 'operator-finance', $2),
         ('assignment-1', 'split', 5000, 'operator-2', $3, 'operator-finance', $2),
         ('assignment-2', 'payWorker', NULL, 'operator-1', $1, 'operator-finance', $2)`,
      [DISPUTE_NOW, rejectedAt, resubmittedAt],
    );

    const query = vi.spyOn(pool, "query");
    try {
      // 本单两条按 seq 升序；可空列 NULL 读回不带 workerBps 键
      expect(await store.verdictRejectionsFor("assignment-1")).toEqual([
        {
          assignmentId: "assignment-1",
          verdictKind: "payWorker",
          submittedBy: "operator-1",
          submittedAt: DISPUTE_NOW,
          rejectedBy: "operator-finance",
          rejectedAt: rejectedAt,
        },
        {
          assignmentId: "assignment-1",
          verdictKind: "split",
          workerBps: 5000,
          submittedBy: "operator-2",
          submittedAt: resubmittedAt,
          rejectedBy: "operator-finance",
          rejectedAt: rejectedAt,
        },
      ]);
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();

      expect(await store.verdictRejectionsFor("a\0b")).toEqual([]);
      expect(query).toHaveBeenCalledTimes(0);
    } finally {
      query.mockRestore();
    }
  });

  // #2692 / #1101：契约锁两边行为一致，这里锁查库次数——一条 IN 查询拿全部
  // id，不随 id 数或全平台裁定事件数增长；空列表与滤完为空都不发 SQL。
  it("overturnedNoShowAssignmentIds 查库次数是常数：1 个和多个 id 都是 1 次，空列表 0 次（#2692）", async () => {
    await seedContractAssignments();
    await pool.query(
      `INSERT INTO no_show_verdict_events (assignment_id, verdict_kind, operator_id, at)
       VALUES ('assignment-3', 'noShowOverturned', 'operator-1', $1),
              ('assignment-4', 'noShowOverturned', 'operator-1', $1)`,
      [DISPUTE_NOW],
    );

    const query = vi.spyOn(pool, "query");
    try {
      expect(await store.overturnedNoShowAssignmentIds(["assignment-3"])).toEqual(
        new Set(["assignment-3"]),
      );
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();

      expect(
        await store.overturnedNoShowAssignmentIds([
          "assignment-3",
          "assignment-4",
          "assignment-1",
        ]),
      ).toEqual(new Set(["assignment-3", "assignment-4"]));
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();

      expect(await store.overturnedNoShowAssignmentIds([])).toEqual(
        new Set<string>(),
      );
      expect(await store.overturnedNoShowAssignmentIds(["a\0b"])).toEqual(
        new Set<string>(),
      );
      expect(query).toHaveBeenCalledTimes(0);
    } finally {
      query.mockRestore();
    }
  });

  // #3651 / #1101：契约锁两边行为一致，这里锁查库次数——一条 IN 查询拿全部
  // id，不随 id 数或全平台 Dispute 数增长；空列表与滤完为空都不发 SQL。
  it("resolvedAssignmentIds 查库次数是常数：1 个和多个 id 都是 1 次，空列表与非法 id 0 次（#3651）", async () => {
    // 确认时刻（写法同下面确认用例的局部常量，2026-12-11 NZDT 上午）。
    const CONFIRMED_AT = new Date("2026-12-11T09:00:00.000Z");
    await seedContractAssignments();
    // 已结案的 rejection（assignment-1）与已裁定的 noShow 申诉
    //（assignment-3，resolved_at 也有值但 kind 不同）：一次 SQL 种好
    await pool.query(
      `INSERT INTO disputes (assignment_id, job_id, kind, verdict_kind, submitted_by, submitted_at, confirmed_by, confirmed_at, resolved_at)
       VALUES ('assignment-1', 'job-1', 'rejection', 'refundRequester', 'operator-1', $1, 'operator-finance', $2, $2)`,
      [DISPUTE_NOW, CONFIRMED_AT],
    );
    await pool.query(
      `INSERT INTO disputes (assignment_id, job_id, kind, verdict_kind, submitted_by, submitted_at, resolved_at)
       VALUES ('assignment-3', 'job-3', 'noShow', 'noShowOverturned', 'operator-1', $1, $1)`,
      [DISPUTE_NOW],
    );

    const query = vi.spyOn(pool, "query");
    try {
      expect(await store.resolvedAssignmentIds(["assignment-1"])).toEqual(
        new Set(["assignment-1"]),
      );
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();

      expect(
        await store.resolvedAssignmentIds([
          "assignment-1",
          "assignment-3",
          "assignment-missing",
        ]),
      ).toEqual(new Set(["assignment-1"]));
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();

      expect(await store.resolvedAssignmentIds([])).toEqual(
        new Set<string>(),
      );
      expect(await store.resolvedAssignmentIds(["a\0b"])).toEqual(
        new Set<string>(),
      );
      expect(query).toHaveBeenCalledTimes(0);
    } finally {
      query.mockRestore();
    }
  });

  // #3861：lossEventsForWorkers 是奖金候选页 225 人的败诉事件的批量读，
  // 查库次数必须是常数——一条查询拿全部候选人的事件，不随人数或全平台
  // 事件数增长（改回逐人查会随人数线性涨）。契约用例只断言返回空 Map，
  // 「空数组与非法 id 不碰存储」由这里的 pool.query 计数锁住；混入含
  // NUL 的 id 时不滤掉会让 PG 抛 22021。
  it("lossEventsForWorkers 查库次数是常数：1 个和多个工人都是 1 次，空数组与全是非法 id 0 次；混合时仍是 1 次（#3861）", async () => {
    await seedContractAssignments();
    const LOSS_AT = new Date("2026-12-11T09:00:00.000Z");
    await pool.query(
      `INSERT INTO dispute_loss_events (assignment_id, worker_id, at)
       VALUES ('assignment-1', 'worker-1', $1), ('assignment-2', 'worker-2', $1)`,
      [LOSS_AT],
    );
    const eventOfWorker1 = [
      { workerId: "worker-1", assignmentId: "assignment-1", at: LOSS_AT },
    ];
    const eventOfWorker2 = [
      { workerId: "worker-2", assignmentId: "assignment-2", at: LOSS_AT },
    ];

    const query = vi.spyOn(pool, "query");
    try {
      expect(await store.lossEventsForWorkers(["worker-1"])).toEqual(
        new Map([["worker-1", eventOfWorker1]]),
      );
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();

      // 多个工人（有事件的、没事件的、重复传的）：仍是一条查询
      expect(
        await store.lossEventsForWorkers([
          "worker-2",
          "worker-9",
          "worker-1",
          "worker-2",
        ]),
      ).toEqual(
        new Map([
          ["worker-1", eventOfWorker1],
          ["worker-2", eventOfWorker2],
        ]),
      );
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();

      expect(await store.lossEventsForWorkers([])).toEqual(new Map());
      expect(
        await store.lossEventsForWorkers(["a\0b", "../x", "x".repeat(500)]),
      ).toEqual(new Map());
      expect(query).toHaveBeenCalledTimes(0);
      query.mockClear();

      // 逐类单独传也一样：每一类恶意输入都在查库之前被滤掉。去掉
      // isPlausibleId 过滤后，含 NUL 的抛 22021，其余各类各多 1 次查库。
      for (const { label, value } of allMaliciousStrings) {
        expect(
          await store.lossEventsForWorkers([value]),
          label,
        ).toEqual(new Map());
        expect(query, label).toHaveBeenCalledTimes(0);
      }
      query.mockClear();

      // 混合：非法的被忽略，合法的照常查出，仍是一条查询、不抛错
      expect(
        await store.lossEventsForWorkers(["a\0b", "worker-2", "../x"]),
      ).toEqual(new Map([["worker-2", eventOfWorker2]]));
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });

  it("disputes.kind 列 NOT NULL、默认 'rejection'（#2559）：已有行由默认值回填", async () => {
    const result = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'disputes'
         AND column_name = 'kind'`,
    );
    expect(result.rows).toEqual([
      {
        column_name: "kind",
        data_type: "text",
        is_nullable: "NO",
        column_default: "'rejection'::text",
      },
    ]);
  });

  it("disputes 约束（#2559）：非法 kind、非法 verdict 得 23514；六个合法 verdict 都能写入", async () => {
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at)
       SELECT 'd-a-' || g, 'job-d-' || g, 'worker-1', 'requester-1', 'withdrawn', now()
       FROM generate_series(1, 12) AS g`,
    );
    const insert = (
      n: number,
      kind: string,
      verdict: string | null,
    ): Promise<unknown> =>
      pool.query(
        "INSERT INTO disputes (assignment_id, job_id, kind, verdict_kind) VALUES ($1, $2, $3, $4)",
        [`d-a-${n}`, `job-d-${n}`, kind, verdict],
      );
    // 非法 kind（近形写法不认）
    await expect(insert(1, "no_show", null)).rejects.toMatchObject({
      code: "23514",
      constraint: "disputes_kind_check",
    });
    // 非法 verdict：旧集合外、新集合外的值都不认。两条 CHECK 互相独立，
    // kind 与 verdict 的组合（如 rejection + noShowOverturned）约束不挡，
    // 一致性由写入路径保证（openNoShowAppeal / resolveNoShowAppeal）。
    await expect(insert(2, "rejection", "overturned")).rejects.toMatchObject({
      code: "23514",
      constraint: "disputes_verdict_kind_check",
    });
    // 六个合法 verdict 都能写入（存储层兜底的集合）
    const verdicts = [
      "payWorker",
      "refundRequester",
      "split",
      "rework",
      "noShowOverturned",
      "noShowUpheld",
    ];
    for (const [i, verdict] of verdicts.entries()) {
      await insert(5 + i, i < 4 ? "rejection" : "noShow", verdict);
    }
    const stored = await pool.query<{ kind: string; verdict_kind: string }>(
      "SELECT kind, verdict_kind FROM disputes WHERE assignment_id LIKE 'd-a-%' ORDER BY seq",
    );
    expect(stored.rows).toEqual([
      { kind: "rejection", verdict_kind: "payWorker" },
      { kind: "rejection", verdict_kind: "refundRequester" },
      { kind: "rejection", verdict_kind: "split" },
      { kind: "rejection", verdict_kind: "rework" },
      { kind: "noShow", verdict_kind: "noShowOverturned" },
      { kind: "noShow", verdict_kind: "noShowUpheld" },
    ]);
  });

  it("「同一人」的判断在条件 UPDATE 里、不先读再写（#1608 验收标准 3）：确认的 UPDATE 等行锁期间提交人被改成确认人本人，放行后重新判定，返回 undefined、账本与确认留痕都不动", async () => {
    await seedContractAssignments();
    await store.create({ assignmentId: "assignment-1", jobId: "job-1", photoRefs: [] });
    // 提交时是另一个人：先读再写的实现会按这份快照放行，等到行锁之后
    // 照常写入确认。去掉 confirmWithEntries 的 where 里的 submitted_by <>
    // confirmedBy（改成先 SELECT 再判断），这条用例变红。
    await store.submitVerdict("assignment-1", {
      verdictKind: "payWorker",
      submittedBy: "operator-2",
      submittedAt: DISPUTE_NOW,
    });
    const ledger = new PostgresRepository(pool);
    const ledgerBefore = await ledger.listLedgerEntries();
    // 确认走独立的连接池并带 application_name：同库里可能还有别的用例
    //（含并行 worker）的连接在等锁，按名字只数被测的这一条。
    const APP = "dispute-four-eyes";
    const poolB = new Pool({
      connectionString: pgTestUrl(),
      max: 1,
      application_name: APP,
    });
    const lockerPool = new Pool({ connectionString: pgTestUrl(), max: 1 });
    const entry: NewLedgerEntry = {
      at: DISPUTE_NOW,
      from: "SECURED:job-1",
      to: "PAYABLE:worker-1",
      amount: 10_000,
      jobId: "job-1",
      memo: "Dispute: Pay Worker",
    };
    const CONFIRMED_AT = new Date("2026-12-11T09:00:00.000Z");
    type ConfirmOutcome =
      | { ok: true; value: DisputeRecord | undefined }
      | { ok: false; error: unknown };
    try {
      const storeB = new PostgresDisputeStore(poolB);
      // 预热连接（写法同 #247 的并发用例）：冷启动建连接的耗时会错开并发
      await poolB.query("select 1");
      const locker = await lockerPool.connect();
      let outcome: Promise<ConfirmOutcome> | undefined;
      let released = false;
      try {
        // 另一条连接把提交人改成确认人本人，先不提交：持有这一行的锁
        await locker.query("BEGIN");
        await locker.query(
          `UPDATE disputes SET submitted_by = 'operator-1' WHERE assignment_id = 'assignment-1'`,
        );
        outcome = storeB
          .confirmWithEntries(
            "assignment-1",
            { confirmedBy: "operator-1", confirmedAt: CONFIRMED_AT, resolvedAt: CONFIRMED_AT, expectedSubmittedAt: DISPUTE_NOW },
            [entry],
          )
          .then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          );
        // 确认的条件 UPDATE 卡在行锁上，才说明判断落在写入这一步
        await vi.waitFor(async () => {
          const { rows } = await pool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE application_name = $1 AND wait_event_type = 'Lock'`,
            [APP],
          );
          expect(rows[0].n).toBe(1);
        }, { timeout: 5_000 });
        await locker.query("COMMIT");
        released = true;

        // 放行后按改过的提交人重新判定：拒绝，什么都不写
        expect(await outcome).toEqual({ ok: true, value: undefined });
        const after = await store.get("assignment-1");
        expect(after?.submittedBy).toBe("operator-1");
        expect(after?.confirmedBy).toBeUndefined();
        expect(after?.confirmedAt).toBeUndefined();
        expect(after?.resolvedAt).toBeUndefined();
        expect(await ledger.listLedgerEntries()).toEqual(ledgerBefore);
      } finally {
        if (!released) {
          await locker.query("ROLLBACK").catch(() => {});
        }
        locker.release();
        // 行锁放开后确认才结束：不论成败都等它，不留悬空的事务
        await outcome?.catch(() => {});
      }
    } finally {
      await Promise.all([poolB.end(), lockerPool.end()]);
    }
  });

  it("确认先等 Assignment 行锁、放行后按最新状态重新判定（#785 验收标准 2）：锁期间原子 Rework 把单子退回 rejected，确认看到非 disputed 返回 undefined，账本与确认留痕都不动", async () => {
    await seedContractAssignments();
    await store.create({ assignmentId: "assignment-1", jobId: "job-1", photoRefs: [] });
    await store.submitVerdict("assignment-1", {
      verdictKind: "payWorker",
      submittedBy: "operator-2",
      submittedAt: DISPUTE_NOW,
    });
    const ledger = new PostgresRepository(pool);
    const ledgerBefore = await ledger.listLedgerEntries();
    // 确认走独立的连接池并带 application_name（写法同上面的四眼用例）
    const APP = "dispute-confirm-assignment-lock";
    const poolB = new Pool({
      connectionString: pgTestUrl(),
      max: 1,
      application_name: APP,
    });
    const lockerPool = new Pool({ connectionString: pgTestUrl(), max: 1 });
    const entry: NewLedgerEntry = {
      at: DISPUTE_NOW,
      from: "SECURED:job-1",
      to: "PAYABLE:worker-1",
      amount: 10_000,
      jobId: "job-1",
      memo: "Dispute: Pay Worker",
    };
    const CONFIRMED_AT = new Date("2026-12-11T09:00:00.000Z");
    type ConfirmOutcome =
      | { ok: true; value: DisputeRecord | undefined }
      | { ok: false; error: unknown };
    try {
      const storeB = new PostgresDisputeStore(poolB);
      // 预热连接（写法同 #247 的并发用例）：冷启动建连接的耗时会错开并发
      await poolB.query("select 1");
      const locker = await lockerPool.connect();
      let outcome: Promise<ConfirmOutcome> | undefined;
      let released = false;
      try {
        // 模拟原子 Rework 先拿到锁：退回 rejected 已提交、确认才来。
        // 先 BEGIN 持锁不提交，确认的锁查询卡在行锁上，才说明加锁在
        // 事务开头、和 Rework 转移用同一把锁
        await locker.query("BEGIN");
        await locker.query(
          `UPDATE assignments SET status = 'rejected' WHERE id = 'assignment-1'`,
        );
        outcome = storeB
          .confirmWithEntries(
            "assignment-1",
            { confirmedBy: "operator-finance", confirmedAt: CONFIRMED_AT, resolvedAt: CONFIRMED_AT, expectedSubmittedAt: DISPUTE_NOW },
            [entry],
            { workerId: "worker-1", assignmentId: "assignment-1", at: CONFIRMED_AT },
          )
          .then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          );
        await vi.waitFor(async () => {
          const { rows } = await pool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE application_name = $1 AND wait_event_type = 'Lock'`,
            [APP],
          );
          expect(rows[0].n).toBe(1);
        }, { timeout: 5_000 });
        await locker.query("COMMIT");
        released = true;

        // 放行后按最新提交的 status 重新判定：已不是 disputed，拒绝，
        // 账本、败诉事件与确认留痕都不写
        expect(await outcome).toEqual({ ok: true, value: undefined });
        const after = await store.get("assignment-1");
        expect(after?.submittedAt).toEqual(DISPUTE_NOW);
        expect(after?.confirmedAt).toBeUndefined();
        expect(after?.resolvedAt).toBeUndefined();
        expect(await ledger.listLedgerEntries()).toEqual(ledgerBefore);
        expect(await store.lossEventsForWorker("worker-1")).toEqual([]);
      } finally {
        if (!released) {
          await locker.query("ROLLBACK").catch(() => {});
        }
        locker.release();
        // 行锁放开后确认才结束：不论成败都等它，不留悬空的事务
        await outcome?.catch(() => {});
      }
    } finally {
      await Promise.all([poolB.end(), lockerPool.end()]);
    }
  });

  it("并发两次 create（两个连接）：主键只放一条过，另一条转成业务错误", async () => {
    await seedContractAssignments();
    const poolB = new Pool({ connectionString: pgTestUrl() });
    try {
      const storeB = new PostgresDisputeStore(poolB);
      const record = {
        assignmentId: "assignment-1",
        jobId: "job-1",
        photoRefs: [],
      };
      const results = await Promise.allSettled([
        store.create(record),
        storeB.create(record),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const failure = results.find((r) => r.status === "rejected");
      assert(failure?.status === "rejected");
      expect(failure.reason).toBeInstanceOf(DisputeAlreadyExistsError);
      expect((await store.get("assignment-1"))?.jobId).toBe("job-1");
    } finally {
      await poolB.end();
    }
  });

  // ---- Bad-faith Flag（#1322，#438 拆 1/3）：PG 专属 ----
  const FLAG_REASON = "Raised the dispute only to dodge payment";
  const REVOKE_REASON = "Evidence shows the dispute was legitimate";
  const REVOKED_AT = new Date("2026-12-11T10:00:00.000Z");

  /** 备一行 Assignment、建 Dispute 记录并带标记提交裁决：requesterId 之后处于标记状态。 */
  async function flagOf(suffix: string, requesterId: string): Promise<void> {
    const assignmentId = `assignment-${suffix}`;
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at)
       VALUES ($1, $2, 'worker-1', $3, 'disputed', $4)`,
      [assignmentId, `job-${suffix}`, requesterId, DISPUTE_NOW],
    );
    await store.create({ assignmentId, jobId: `job-${suffix}`, photoRefs: [] });
    const submitted = await store.submitVerdict(
      assignmentId,
      { verdictKind: "payWorker", submittedBy: "operator-1", submittedAt: DISPUTE_NOW },
      { requesterId, reason: FLAG_REASON },
    );
    expect(submitted?.verdictKind).toBe("payWorker");
  }

  it("并发两次 revokeBadFaithFlag（两个连接、多轮）：每轮恰好一次成功，事件都是 [flag, revoke]（#1322 验收标准 3）", async () => {
    const poolB = new Pool({ connectionString: pgTestUrl() });
    try {
      const storeB = new PostgresDisputeStore(poolB);
      // 每轮换一个 Requester 才能反复打标记；多跑几轮，两个连接读到同一
      // 个「最后一条是 flag」的窗口每轮都要被 advisory lock 挡住
      for (let round = 1; round <= 8; round++) {
        const requesterId = `requester-concurrent-${round}`;
        await flagOf(`concurrent-${round}`, requesterId);
        const results = await Promise.allSettled([
          store.revokeBadFaithFlag({ requesterId, operatorId: "operator-2", reason: REVOKE_REASON, at: REVOKED_AT }),
          storeB.revokeBadFaithFlag({ requesterId, operatorId: "operator-3", reason: REVOKE_REASON, at: REVOKED_AT }),
        ]);
        // 输的那一次不抛错：拿到锁后读到「最后一条已是 revoke」，返回 false
        const outcomes = results.map((r) => (r.status === "fulfilled" ? r.value : r.reason));
        expect([...outcomes].sort(), `第 ${round} 轮`).toEqual([false, true]);
        const events = await store.badFaithFlagEventsFor(requesterId);
        expect(events.map((event) => event.action), `第 ${round} 轮`).toEqual(["flag", "revoke"]);
      }
      // 表里只有这 8 个 Requester 的 16 条事件
      expect((await pool.query("SELECT count(*)::int AS n FROM bad_faith_flag_events")).rows[0].n).toBe(16);
    } finally {
      await poolB.end();
    }
  });

  it("revokeBadFaithFlag：requesterId 含 NUL 返回 false、不发 SQL、表里没有行（不冒成 PG 原始错误）", async () => {
    const query = vi.spyOn(pool, "query");
    try {
      expect(
        await store.revokeBadFaithFlag({
          requesterId: "bad\u0000id",
          operatorId: "operator-2",
          reason: REVOKE_REASON,
          at: REVOKED_AT,
        }),
      ).toBe(false);
      expect(query).toHaveBeenCalledTimes(0);
    } finally {
      query.mockRestore();
    }
    expect((await pool.query("SELECT count(*)::int AS n FROM bad_faith_flag_events")).rows[0].n).toBe(0);
  });

  // ---- revokeBadFaithFlag × runAudited（#3174）：store 的
  // this.db.transaction（BADF 锁的原子段）在环境事务里是 savepoint，
  // 撤销与审计行同事务提交 / 回滚。----
  const auditEntryFor = (action: AuditAction, subjectId: string): AuditEntry => ({
    actor: { kind: "user", userId: "operator-1" },
    action,
    subject: { type: "user", id: subjectId },
    object: null,
    scopeOrganizationId: null,
    reason: null,
  });
  const revokeOf = (requesterId: string): Promise<boolean> =>
    store.revokeBadFaithFlag({
      requesterId,
      operatorId: "operator-2",
      reason: REVOKE_REASON,
      at: REVOKED_AT,
    });
  const auditCountOfSubject = async (subjectId: string): Promise<number> =>
    Number(
      (
        await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM audit_log WHERE action = 'badFaithFlag.revoke' AND subject_id = $1",
          [subjectId],
        )
      ).rows[0]!.n,
    );

  it("runAudited 里 revokeBadFaithFlag：撤销与审计行同事务提交（审计行 xmin = 环境事务 txid）", async () => {
    const requesterId = "requester-audit-revoke";
    await flagOf("audit-revoke", requesterId);
    const log = new PostgresAuditLog(pool);
    let txid = "";
    const result = await log.runAudited(
      () => [auditEntryFor("badFaithFlag.revoke", requesterId)],
      async () => {
        const revoked = await revokeOf(requesterId);
        const { rows } = await currentAmbientTx()!.execute<{ x: string }>(
          "select txid_current()::text as x",
        );
        txid = rows[0]!.x;
        return revoked;
      },
    );
    expect(result).toBe(true);
    const events = await store.badFaithFlagEventsFor(requesterId);
    expect(events.map((event) => event.action)).toEqual(["flag", "revoke"]);
    expect(await auditCountOfSubject(requesterId)).toBe(1);
    // 审计行写在外层深度，xmin 就是环境事务的 txid（不能是别的连接上的
    // 另一笔事务）。revoke 事件行在 store 的 this.db.transaction
    // （BADF 锁）savepoint 里写，xmin 是子事务 xid、与外层 txid 必然
    // 不同；「撤销与审计同事务提交」由下面的回滚用例证明
    const auditXmin = await pool.query<{ x: string }>(
      "SELECT xmin::text AS x FROM audit_log WHERE action = 'badFaithFlag.revoke' AND subject_id = $1",
      [requesterId],
    );
    expect(auditXmin.rows[0]!.x).toBe(txid);
  });

  it("runAudited 里 revokeBadFaithFlag：审计插入失败（非法动作码），撤销被回滚（标记仍在）", async () => {
    const requesterId = "requester-audit-rollback";
    await flagOf("audit-rollback", requesterId);
    const log = new PostgresAuditLog(pool);
    await expect(
      log.runAudited(
        [auditEntryFor("not.an.action" as AuditAction, requesterId)],
        async () => revokeOf(requesterId),
      ),
    ).rejects.toThrow(AuditEntryInvalidError);
    // revoke 事件被连带回滚：最后一条仍是 flag，Requester 还在标记状态
    const events = await store.badFaithFlagEventsFor(requesterId);
    expect(events.map((event) => event.action)).toEqual(["flag"]);
    expect(await auditCountOfSubject(requesterId)).toBe(0);
  });

  it("submitVerdict 带 flag、写事件时 PG 报错：整个事务回滚，裁决没提交、表里没有行（裁决与事件同一事务）", async () => {
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at)
       VALUES ('assignment-atomic', 'job-atomic', 'worker-1', 'requester-atomic', 'disputed', $1)`,
      [DISPUTE_NOW],
    );
    await store.create({
      assignmentId: "assignment-atomic",
      jobId: "job-atomic",
      photoRefs: [],
    });
    // 理由含 NUL 绕过门面校验直达存储：裁决的条件 UPDATE 先成功，插事件时
    // PG 拒收 NUL；裁决若不在同一事务里就会单独留下
    await expect(
      store.submitVerdict(
        "assignment-atomic",
        {
          verdictKind: "payWorker",
          submittedBy: "operator-1",
          submittedAt: DISPUTE_NOW,
        },
        { requesterId: "requester-atomic", reason: "bad\u0000reason" },
      ),
    ).rejects.toThrow();
    expect((await store.get("assignment-atomic"))?.verdictKind).toBeUndefined();
    expect(
      (await pool.query("SELECT count(*)::int AS n FROM bad_faith_flag_events"))
        .rows[0].n,
    ).toBe(0);
    // 回滚后还能正常提交
    const retried = await store.submitVerdict(
      "assignment-atomic",
      {
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        submittedAt: DISPUTE_NOW,
      },
      { requesterId: "requester-atomic", reason: FLAG_REASON },
    );
    expect(retried?.verdictKind).toBe("payWorker");
    expect(
      (await store.badFaithFlagEventsFor("requester-atomic")).map(
        (e) => e.action,
      ),
    ).toEqual(["flag"]);
  });

  // badFaithFlagEventsFor（#1399，#1322 验收标准 3 后半句）：契约用例只
  // 看返回结果，这里 spy 连接池锁住「一次调用只发一条 SQL」，再把这条
  // SQL 原样送 EXPLAIN，锁住计划走 (requester_id, seq) 索引、没有
  // Seq Scan 与 Sort——证据页每个请求查一次，不随事件表变大退化成全表
  // 扫。仓库第一条 EXPLAIN 用例：#1322 实测只关 enable_seqscan 时小表
  // 走 Sort + Bitmap Heap Scan，必须连 enable_bitmapscan 一起关。
  // （sqlAndValuesOf / collectPlanNodes 在文件顶层，#3485 起共用。）

  it("badFaithFlagEventsFor：一次调用只发一条 SQL，EXPLAIN 计划走 requester_id_seq 索引、无 Seq Scan 与 Sort（#1399）", async () => {
    // 表里先有规模：300 条别的 Requester 的噪声事件（表不设外键，直接
    // SQL 种）。真数据量下 pkey 全索引扫 + 过滤的成本远高于复合索引，
    // 计划选择才稳定——只有 2 行的小表上规划器会在两个索引之间摇摆，
    // 全量跑时踩过：pkey 扫同样无 Sort，索引名断言却对不上。
    await pool.query(
      `INSERT INTO bad_faith_flag_events (requester_id, action, operator_id, reason, at)
       SELECT 'requester-noise-' || g, 'flag', 'operator-noise', '噪音事件', $1
       FROM generate_series(1, 300) AS g`,
      [DISPUTE_NOW],
    );
    // 种子数据在 spy 之前写好：同一个 Requester 两次裁决，两条 flag 事件
    await flagOf("plan-1", "requester-plan");
    await flagOf("plan-2", "requester-plan");
    // ANALYZE 刷新统计：truncate 后 reltuples 归 0，不刷新规划器看不见规模差
    await pool.query("ANALYZE bad_faith_flag_events");
    const query = vi.spyOn(pool, "query");
    let sql: { text: string; values: unknown[] } | undefined;
    try {
      const events = await store.badFaithFlagEventsFor("requester-plan");
      // mockRestore 会清掉调用记录：次数与 SQL、参数都得先取
      expect(query).toHaveBeenCalledTimes(1);
      const [call] = query.mock.calls;
      assert(call !== undefined);
      sql = sqlAndValuesOf(call);
      // 返回值就是种进去的事件，按发生顺序（seq 升序）排列
      expect(events.map((event) => event.action)).toEqual(["flag", "flag"]);
      expect(events.map((event) => event.assignmentId)).toEqual([
        "assignment-plan-1",
        "assignment-plan-2",
      ]);
      expect(events.map((event) => event.requesterId)).toEqual([
        "requester-plan",
        "requester-plan",
      ]);
    } finally {
      query.mockRestore();
    }
    assert(sql !== undefined);
    // EXPLAIN 用 pool.connect() 拿到的同一个 client：SET LOCAL 只在事务里
    // 生效；也不能走 pool.query——那会被 spy 记进调用次数
    const client = await pool.connect();
    const nodeTypes: string[] = [];
    const indexNames: string[] = [];
    let rolledBack = false;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      await client.query("SET LOCAL enable_bitmapscan = off");
      const explained = await client.query<{ "QUERY PLAN": unknown }>(
        `EXPLAIN (FORMAT JSON) ${sql.text}`,
        sql.values,
      );
      await client.query("ROLLBACK");
      rolledBack = true;
      const plan = explained.rows[0]?.["QUERY PLAN"];
      assert(Array.isArray(plan));
      // EXPLAIN (FORMAT JSON) 顶层是数组，根节点在元素的 Plan 键里
      const [entry] = plan;
      assert(typeof entry === "object" && entry !== null && "Plan" in entry);
      collectPlanNodes(entry.Plan, nodeTypes, indexNames);
    } finally {
      // EXPLAIN 半路抛错也不能把开着一个事务的连接还回池（写法同 #1608
      // 用例：行锁没放开先 ROLLBACK）
      if (!rolledBack) await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
    // 否定断言之前先断言索引名确实出现：计划坏了（比如全表扫）不能让
    // 「没有 Seq Scan / Sort」空过
    expect(indexNames).toContain("bad_faith_flag_events_requester_id_seq_idx");
    expect(nodeTypes).not.toContain("Seq Scan");
    expect(nodeTypes).not.toContain("Sort");
  });
});

// listPendingAcceptancePage EXPLAIN（#3626）：争议待处理分页的窄查询，
// 候选集从「disputed 的行 ∪ 有 rework_ordered_at 或 kind=noShow 记录的
// 行」出发、去重后按主键回表，assignments 不许全表扫（Watch out：5 万
// 行量级，扫全表随存量变慢）。
describePg("listPendingAcceptancePage EXPLAIN（PG 专属，#3626）", () => {
  let pool: Pool;
  let store: PostgresDisputeStore;

  const NOW = new Date("2026-12-29T12:00:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    store = new PostgresDisputeStore(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  it("EXPLAIN 计划候选走 assignments_status_seq_idx、回表走主键，assignments 无全表扫；一次调用只发两条 SQL", async () => {
    // 表里先有规模：4040 条噪声 Assignment 各配一张 Job（部分 accepted，
    // 接近存量构成），目标行四条——Rework 未结案与 No-show 申诉未裁定
    // （记录侧命中）、disputed 无记录（status 侧命中）、第二次打回后
    // disputed 且记录还留着 Rework（两侧同中，UNION 去重不重复出行）。
    await pool.query(
      `INSERT INTO users (id, phone, role, created_at)
       VALUES ('explain-requester', '+64210009999', 'requester', $1),
              ('explain-worker', '+64210009998', 'worker', $1)`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO jobs (id, requester_id, title, description, price, status,
          time_window_start, time_window_end, published_at)
       SELECT 'explain-job-' || g, 'explain-requester', '压测',
          '{"text":"d","lang":"en"}', 10000, 'open', $1, $1, $1
       FROM generate_series(0, 4043) AS g`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at)
       SELECT 'explain-a-noise-' || g, 'explain-job-' || g,
          'explain-worker', 'explain-requester',
          CASE WHEN g % 25 = 0 THEN 'accepted' ELSE 'withdrawn' END, $1
       FROM generate_series(1, 4040) AS g`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status,
          grabbed_at, disputed_at, no_show_at)
       VALUES
         ('explain-a-rework', 'explain-job-0', 'explain-worker',
          'explain-requester', 'rejected', $1, NULL, NULL),
         ('explain-a-noshow', 'explain-job-4041', 'explain-worker',
          'explain-requester', 'withdrawn', $1, NULL, $1),
         ('explain-a-disputed', 'explain-job-4042', 'explain-worker',
          'explain-requester', 'disputed', $1, $1, NULL),
         ('explain-a-back', 'explain-job-4043', 'explain-worker',
          'explain-requester', 'disputed', $1, $1, NULL)`,
      [NOW],
    );
    await pool.query(
      `INSERT INTO disputes (assignment_id, job_id, kind, rework_ordered_at)
       VALUES ('explain-a-rework', 'explain-job-0', 'rejection', $1),
              ('explain-a-noshow', 'explain-job-4041', 'noShow', NULL),
              ('explain-a-back', 'explain-job-4043', 'rejection', $1)`,
      [NOW],
    );
    // ANALYZE 刷新统计：truncate 后 reltuples 归 0，不刷新规划器看不见规模差
    await pool.query("ANALYZE assignments");
    await pool.query("ANALYZE disputes");

    const query = vi.spyOn(pool, "query");
    let pageSql: { text: string; values: unknown[] } | undefined;
    try {
      const page = await store.listPendingAcceptancePage({
        limit: 200,
        offset: 0,
      });
      // count + 本页各一条；本页 SQL 取第二条去 EXPLAIN
      expect(page.total).toBe(4);
      expect(page.entries.map((entry) => entry.assignment.id)).toEqual([
        "explain-a-rework",
        "explain-a-noshow",
        "explain-a-disputed",
        "explain-a-back",
      ]);
      expect(query).toHaveBeenCalledTimes(2);
      const [countCall, pageCall] = query.mock.calls;
      assert(countCall !== undefined);
      assert(pageCall !== undefined);
      pageSql = sqlAndValuesOf(pageCall);
    } finally {
      query.mockRestore();
    }
    assert(pageSql !== undefined);

    // EXPLAIN 用 pool.connect() 拿到的同一个 client：SET LOCAL 只在事务里
    // 生效；半路抛错也不能把开着一个事务的连接还回池（写法同 #3540）。
    // 故意不关 enable_seqscan：候选收窄的查询在默认设置下就没有全表扫，
    // 写回「全表扫再过滤」的回归会被这里当场抓住。
    const client = await pool.connect();
    const nodeTypes: string[] = [];
    const indexNames: string[] = [];
    const relationNames: string[] = [];
    let rolledBack = false;
    try {
      await client.query("BEGIN");
      const explained = await client.query<{ "QUERY PLAN": unknown }>(
        `EXPLAIN (FORMAT JSON) ${pageSql.text}`,
        pageSql.values,
      );
      await client.query("ROLLBACK");
      rolledBack = true;
      const plan = explained.rows[0]?.["QUERY PLAN"];
      assert(Array.isArray(plan));
      const [entry] = plan;
      assert(typeof entry === "object" && entry !== null && "Plan" in entry);
      collectPlanNodes(entry.Plan, nodeTypes, indexNames, relationNames);
    } finally {
      if (!rolledBack) await client.query("ROLLBACK").catch(() => {});
      client.release();
    }

    // 否定断言之前先断言索引名确实出现：计划坏了（比如全表扫）不能让
    // 「没有全表扫」空过。status 侧取候选、主键回表，两个都必须在。
    expect(indexNames).toContain("assignments_status_seq_idx");
    expect(indexNames).toContain("assignments_pkey");
    // assignments 上的扫描节点只许两类：按 status 索引取候选、按主键
    // 回表。Seq Scan、以及走其他索引的 Index Scan（比如改回 OR 候选后
    // 沿 seq 索引整表过一遍）都不许有；Bitmap Heap Scan 只是取堆层的
    // 节点，驱动的 Bitmap Index Scan 子节点自带索引名，单独核对。
    expect(relationNames).toHaveLength(nodeTypes.length);
    const fullScansOnAssignments = nodeTypes.filter((type, i) => {
      if (relationNames[i] !== "assignments") {
        return false;
      }
      if (type === "Seq Scan") {
        return true;
      }
      if (type === "Index Scan") {
        return (
          indexNames[i] !== "assignments_pkey" &&
          indexNames[i] !== "assignments_status_seq_idx"
        );
      }
      return false;
    });
    expect(fullScansOnAssignments).toEqual([]);
  });
});

// 身份核验存储（#2530 写入与读取、#2531 状态推导与按 ref / 批量查询，
// 父票 #2513）：PG 契约接在唯一允许连测试库的本文件里（#129 守卫），
// InMemory 同一套用例在 identity-verification-contract.ts；直接对库
// 插入的两条用例验证部分唯一索引与 verified 必须带密文的 CHECK 兜底，
// verifiedWorkerIds 的查库次数用例验证批量查询只发一条 SQL。
describePg("PostgresIdentityVerificationStore（#2530）", () => {
  let pool: Pool;
  let store: PostgresIdentityVerificationStore;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    store = new PostgresIdentityVerificationStore(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  /** 契约用例的 worker 有 users 外键，先插三行 Worker 用户。 */
  async function seedContractWorkers() {
    await pool.query(
      `INSERT INTO users (id, phone, role, created_at) VALUES
         ('worker-1', '+6421000001', 'worker', now()),
         ('worker-2', '+6421000002', 'worker', now()),
         ('worker-3', '+6421000003', 'worker', now())`,
    );
  }

  /** 提交一条核验记录，verified 时通过审核（写两项假密文）。 */
  async function seedVerification(
    id: string,
    workerId: string,
    verified: boolean,
    expiresOn: string,
  ): Promise<void> {
    const submitted = await store.submit({
      id,
      workerId,
      documentType: "nz_driver_licence",
      expiresOn,
      idPhotoRef: `identity/id-photo-${id}.jpg`,
      selfieRef: `identity/selfie-${id}.jpg`,
      submittedAt: new Date("2026-12-11T08:00:00.000Z"),
    });
    if (!submitted.ok) throw new Error("submit 应该成功");
    if (!verified) return;
    const reviewed = await store.review(id, {
      verified: true,
      reviewerId: "operator-1",
      at: new Date("2026-12-11T09:00:00.000Z"),
      legalNameEnc: LEGAL_NAME_ENC,
      idNumberEnc: ID_NUMBER_ENC,
    });
    if (!reviewed.ok) throw new Error("review 应该成功");
  }

  identityVerificationStoreContract("PostgresIdentityVerificationStore", async () => ({
    store,
    reset: seedContractWorkers,
  }));

  it("submit 写库出错抛 RedactedDbError，message / stack 不带证件照 ref（#1307）", async () => {
    const idPhotoRef = "identity/secret-id-photo-redact.jpg";
    const selfieRef = "identity/secret-selfie-redact.jpg";
    const caught = await store
      .submit({
        id: "iv-redact",
        workerId: "no-such-worker",
        documentType: "passport",
        expiresOn: "2027-06-30",
        idPhotoRef,
        selfieRef,
        submittedAt: new Date("2026-12-11T08:00:00.000Z"),
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error & { code?: string };
    expect(error.name).toBe("RedactedDbError");
    expect(error.code).toBe("23503");
    for (const text of [error.message, error.stack ?? ""]) {
      expect(text).not.toContain(idPhotoRef);
      expect(text).not.toContain(selfieRef);
    }
  });

  it("部分唯一索引兜并发：直接插第二条 pending 撞 23505", async () => {
    await seedContractWorkers();
    const first = await store.submit({
      id: "iv-1",
      workerId: "worker-1",
      documentType: "nz_driver_licence",
      expiresOn: "2027-06-30",
      idPhotoRef: "identity/id-photo-iv-1.jpg",
      selfieRef: "identity/selfie-iv-1.jpg",
      submittedAt: new Date("2026-12-11T08:00:00.000Z"),
    });
    expect(first.ok).toBe(true);
    await expect(
      pool.query(
        `INSERT INTO worker_identity_verifications
           (id, worker_id, document_type, expires_on, id_photo_ref, selfie_ref, status, submitted_at)
         VALUES ('iv-2', 'worker-1', 'passport', '2027-01-31', 'p.jpg', 's.jpg', 'pending', now())`,
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });

  // 工作权利 CHECK（#2751，迁移 0097）：类型限三值；签发国只有护照件可
  // 非空；open_work_visa 的 verified 必须带签证到期日与签证号密文，
  // citizen / resident_visa 的这两列必须为空；存量风格（新列全 NULL）
  // 与待审核的 open_work_visa 都能插。绕过 Store 直接 SQL 插入，断言
  // 撞的正是新加的约束。
  it("工作权利 CHECK（#2751）：非法类型、非护照的签发国、签证字段与类型 / 状态不一致都撞 23514，合法与存量风格能插", async () => {
    await seedContractWorkers();
    const insert = (
      id: string,
      overrides: {
        documentType?: string;
        status?: string;
        workRightsType?: string;
        passportCountry?: string;
        visaExpiresOn?: string;
        visaNumberEnc?: string;
      } = {},
    ) =>
      pool.query(
        `INSERT INTO worker_identity_verifications
           (id, worker_id, document_type, expires_on, id_photo_ref, selfie_ref, status, submitted_at,
            legal_name_enc, id_number_enc, work_rights_type, passport_country, visa_expires_on, visa_number_enc)
         VALUES ($1, 'worker-1', $2, '2027-06-30', 'p.jpg', 's.jpg', $3, now(),
                 $4, $5, $6, $7, $8, $9)`,
        [
          id,
          overrides.documentType ?? "passport",
          overrides.status ?? "verified",
          LEGAL_NAME_ENC,
          ID_NUMBER_ENC,
          overrides.workRightsType ?? null,
          overrides.passportCountry ?? null,
          overrides.visaExpiresOn ?? null,
          overrides.visaNumberEnc ?? null,
        ],
      );
    // 违例：各撞在新加的 CHECK 上（错误带约束名，见 payout_lines 的先例）。
    await expect(
      insert("iv-bogus-type", { workRightsType: "robot" }),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "worker_identity_verifications_work_rights_type_check",
    });
    await expect(
      insert("iv-country-on-licence", {
        documentType: "nz_driver_licence",
        passportCountry: "nz",
      }),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "worker_identity_verifications_passport_country_check",
    });
    await expect(
      insert("iv-bogus-country", { passportCountry: "jp" }),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "worker_identity_verifications_passport_country_check",
    });
    await expect(
      insert("iv-open-verified-missing-visa", {
        workRightsType: "open_work_visa",
      }),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "worker_identity_verifications_work_rights_visa_fields_check",
    });
    await expect(
      insert("iv-citizen-with-visa", {
        workRightsType: "citizen",
        visaExpiresOn: "2027-09-30",
        visaNumberEnc: VISA_NUMBER_ENC,
      }),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "worker_identity_verifications_work_rights_visa_fields_check",
    });
    // 合法：verified + open_work_visa 两签证字段齐全。
    await insert("iv-open-verified-ok", {
      workRightsType: "open_work_visa",
      passportCountry: "nz",
      visaExpiresOn: "2027-09-30",
      visaNumberEnc: VISA_NUMBER_ENC,
    });
    // 合法：pending + open_work_visa（签证字段还没录入，CHECK 不约束）。
    await insert("iv-open-pending", {
      status: "pending",
      workRightsType: "open_work_visa",
      passportCountry: "au",
    });
    // 合法：存量风格——新列全 NULL 的 verified 记录（迁移前的行）。
    await insert("iv-legacy-nulls");
    // 合法：citizen + 签发国（护照件）。
    await insert("iv-citizen-ok", { workRightsType: "citizen", passportCountry: "nz" });
    const rows = await pool.query(
      "SELECT id FROM worker_identity_verifications ORDER BY id",
    );
    expect(rows.rows.map((row: { id: string }) => row.id)).toEqual([
      "iv-citizen-ok",
      "iv-legacy-nulls",
      "iv-open-pending",
      "iv-open-verified-ok",
    ]);
  });

  it("Operator 通过（#2593）：两列落库的是不含明文、当前密钥用 workerId 解得回的密文，expires_on 是 Operator 改过的值，读回的通知 verified: true", async () => {
    await seedContractWorkers();
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", DEV_BANK_ACCOUNT_ENCRYPTION_KEYS);
    try {
      await seedVerification("iv-ok", "worker-1", false, "2027-06-30");
      const notifier = new PostgresNotifier(pool);
      const legalName = "Aroha Te Rangi";
      const idNumber = "DL123456";

      const result = await approveIdentityVerification(
        { store, notifier, encrypt: encryptSensitiveText },
        "operator-1",
        "iv-ok",
        {
          expiresOn: "2031-05-06",
          legalName,
          idNumber,
          workRightsType: "citizen",
          visaExpiresOn: undefined,
          visaNumber: undefined,
        },
        new Date("2026-12-22T05:00:00.000Z"),
      );

      expect(result.ok).toBe(true);
      const { rows } = await pool.query<{
        status: string;
        legal_name_enc: string;
        id_number_enc: string;
        expires_on: string;
      }>(
        `SELECT status, legal_name_enc, id_number_enc, expires_on::text AS expires_on
           FROM worker_identity_verifications WHERE id = 'iv-ok'`,
      );
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.status).toBe("verified");
      expect(row.expires_on).toBe("2031-05-06");
      expect(row.legal_name_enc).not.toContain(legalName);
      expect(row.id_number_enc).not.toContain(idNumber);
      expect(decryptSensitiveText("legalName", "worker-1", row.legal_name_enc)).toBe(legalName);
      expect(decryptSensitiveText("idNumber", "worker-1", row.id_number_enc)).toBe(idNumber);
      expect(
        (await notifier.listFor("worker-1", { limit: 50 })).map((n) => n.event),
      ).toEqual([
        { kind: "identityVerificationReviewed", verificationId: "iv-ok", verified: true },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("Operator 驳回（#2593）：读回的 identityVerificationReviewed 通知 verified 仍是 false（不被当成 truthy 读丢）", async () => {
    await seedContractWorkers();
    await seedVerification("iv-no", "worker-2", false, "2027-06-30");
    const notifier = new PostgresNotifier(pool);

    const result = await rejectIdentityVerification(
      { store, notifier },
      "operator-1",
      "iv-no",
      "Photo is blurry",
      new Date("2026-12-22T05:00:00.000Z"),
    );

    expect(result.ok).toBe(true);
    const events = (await notifier.listFor("worker-2", { limit: 50 })).map((n) => n.event);
    expect(events).toEqual([
      { kind: "identityVerificationReviewed", verificationId: "iv-no", verified: false },
    ]);
  });

  it("verified_needs_ciphertext 的 CHECK：直接插已通过但缺密文的行被拒", async () => {
    await seedContractWorkers();
    await expect(
      pool.query(
        `INSERT INTO worker_identity_verifications
           (id, worker_id, document_type, expires_on, id_photo_ref, selfie_ref, status, submitted_at)
         VALUES ('iv-3', 'worker-1', 'passport', '2027-01-31', 'p.jpg', 's.jpg', 'verified', now())`,
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("verifiedWorkerIds 查库次数是常数：传 1 个和 3 个 id 都只发一条 SQL，空数组不发", async () => {
    await seedContractWorkers();
    // worker-1 通过且有效期在「今天」之后；worker-2 已通过但昨天过期；
    // worker-3 待审核——期望结果只有 worker-1。
    const TODAY = "2027-01-15";
    await seedVerification("iv-1", "worker-1", true, "2027-06-30");
    await seedVerification("iv-2", "worker-2", true, "2027-01-14");
    await seedVerification("iv-3", "worker-3", false, "2027-06-30");
    const query = vi.spyOn(pool, "query");
    try {
      const one = await store.verifiedWorkerIds(["worker-1"], TODAY);
      expect(one).toEqual(new Set(["worker-1"]));
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();
      const three = await store.verifiedWorkerIds(
        ["worker-1", "worker-2", "worker-3", "worker-missing"],
        TODAY,
      );
      expect(three).toEqual(new Set(["worker-1"]));
      // 一条 WHERE worker_id IN (...) AND status='verified' AND expires_on >= today
      // 查询拿全部，不随传入 id 数量增长（#1101）。
      expect(query).toHaveBeenCalledTimes(1);
      query.mockClear();
      const empty = await store.verifiedWorkerIds([], TODAY);
      expect(empty.size).toBe(0);
      // 空数组直接返回空集，不发 SQL。
      expect(query).toHaveBeenCalledTimes(0);
    } finally {
      query.mockRestore();
    }
  });

  // 证件照保留规则的跨表口径（#2524）：「最后一次活动」与「未结案件」
  // 涉及 assignments / disputes / warranty_claims / warranty_disputes /
  // warranty_repairs 五张表，InMemory 实现拿不到，只在 PG 用例覆盖。
  // 审核时间固定为 seedVerification 写的 2026-12-11T09:00Z：满 12 个月
  // 的 cutoff 用 2030 年（一切更早的时间都到期）。
  const FAR_CUTOFF = new Date("2030-01-01T00:00:00.000Z");

  /** 直接插一条 Assignment（造「最后一次活动」与 Dispute / Claim 外键用）。 */
  async function seedAssignment(
    id: string,
    workerId: string,
    status: string,
    times: {
      grabbedAt?: Date;
      checkedInAt?: Date;
      acceptedAt?: Date;
      disputedAt?: Date;
      abandonedAt?: Date;
    } = {},
  ): Promise<void> {
    await pool.query(
      `INSERT INTO assignments
         (id, job_id, worker_id, requester_id, status, grabbed_at, accepted_at, disputed_at, abandoned_at, variations, checked_in_at)
       VALUES ($1, $2, $3, 'requester-1', $4, $5, $6, $7, $8, '[]'::jsonb, $9)`,
      [
        id,
        `job-${id}`,
        workerId,
        status,
        times.grabbedAt ?? new Date("2026-02-01T00:00:00.000Z"),
        times.acceptedAt ?? null,
        times.disputedAt ?? null,
        times.abandonedAt ?? null,
        times.checkedInAt ?? null,
      ],
    );
  }

  /** 插一张指定状态的 Warranty Claim（assignment 外键要 Assignment 行）。 */
  async function seedWarrantyClaim(
    id: string,
    assignmentId: string,
    workerId: string,
    status: string,
    closedAt?: Date,
  ): Promise<void> {
    await pool.query(
      `INSERT INTO warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description, status, raised_at, closed_at)
       VALUES ($1, $2, $3, 'requester-1', $4, '{"en":"fix it"}'::jsonb, $5, $6, $7)`,
      [
        id,
        assignmentId,
        `job-${assignmentId}`,
        workerId,
        status,
        new Date("2026-03-02T00:00:00.000Z"),
        closedAt ?? null,
      ],
    );
  }

  /** 提交并通过一条带工作权利证明文件的核验（护照件 + citizen，#2755）。 */
  async function seedVerificationWithProof(
    id: string,
    workerId: string,
    reviewedAt = new Date("2026-12-11T09:00:00.000Z"),
  ): Promise<void> {
    const submitted = await store.submit({
      id,
      workerId,
      documentType: "passport",
      expiresOn: "2030-06-30",
      idPhotoRef: `identity/id-photo-${id}.jpg`,
      selfieRef: `identity/selfie-${id}.jpg`,
      submittedAt: new Date("2026-12-11T08:00:00.000Z"),
      workRightsType: "citizen",
      workRightsProofRef: `work-rights-proof-${id}.jpg`,
    });
    if (!submitted.ok) throw new Error("submit 应该成功");
    const reviewed = await store.review(id, {
      verified: true,
      reviewerId: "operator-1",
      at: reviewedAt,
      legalNameEnc: LEGAL_NAME_ENC,
      idNumberEnc: ID_NUMBER_ENC,
    });
    if (!reviewed.ok) throw new Error("review 应该成功");
  }

  it("只有审核时间的 Worker：cutoff ≥ 审核时间（恰好相等也算）进候选，差一天不进；按 workerId 升序、遵守 limit", async () => {
    await seedContractWorkers();
    await seedVerification("iv-1", "worker-2", true, "2030-06-30");
    await seedVerification("iv-2", "worker-1", true, "2030-06-30");
    await seedVerification("iv-3", "worker-3", true, "2030-06-30");
    // cutoff 恰好等于审核时间（≤ 即到期，边界相等算满 12 个月）
    expect(
      await store.idPhotoPurgeDueWorkerIds(
        new Date("2026-12-11T09:00:00.000Z"),
        10,
      ),
    ).toEqual(["worker-1", "worker-2", "worker-3"]);
    // 差一天：不进候选
    expect(
      await store.idPhotoPurgeDueWorkerIds(
        new Date("2026-12-10T09:00:00.000Z"),
        10,
      ),
    ).toEqual([]);
    expect(
      await store.idPhotoPurgeDueWorkerIds(
        new Date("2026-12-11T09:00:00.000Z"),
        2,
      ),
    ).toEqual(["worker-1", "worker-2"]);
  });

  it("Assignment 验收时间比审核时间晚：最后一次活动取最大值——cutoff 落在验收之前不删，越过验收之后删除", async () => {
    await seedContractWorkers();
    await seedVerification("iv-1", "worker-1", true, "2030-06-30");
    // 验收时间 2027-01-10 比审核时间（2026-12-11）晚：最后一次活动取两者最大
    await seedAssignment("a-1", "worker-1", "accepted", {
      acceptedAt: new Date("2027-01-10T00:00:00.000Z"),
    });
    // cutoff 已过审核时间（审核满 12 个月）、还没到验收时间（最后一次
    // 活动不满 12 个月）：不删
    expect(
      await store.idPhotoPurgeDueWorkerIds(
        new Date("2027-01-09T00:00:00.000Z"),
        10,
      ),
    ).toEqual([]);
    // cutoff 到了验收时间（恰好相等）：删
    expect(
      await store.idPhotoPurgeDueWorkerIds(
        new Date("2027-01-10T00:00:00.000Z"),
        10,
      ),
    ).toEqual(["worker-1"]);
  });

  it("抢单时间算活动：抢过的单之后被取消（withdrawn、没有任何结束时间）也按 grabbed_at 计最后一次活动，不会早删", async () => {
    await seedContractWorkers();
    await seedVerification("iv-1", "worker-1", true, "2030-06-30");
    // 审核 2026-12-11；2027-03-01 抢单，之后单被取消：没有 accepted_at /
    // abandoned_at / Variation 退出时间，只剩 grabbed_at。
    await seedAssignment("a-1", "worker-1", "withdrawn", {
      grabbedAt: new Date("2027-03-01T00:00:00.000Z"),
    });
    // cutoff 过了审核时间、没到抢单时间：不删（漏算 grabbed_at 会在这里早删）
    expect(
      await store.idPhotoPurgeDueWorkerIds(
        new Date("2027-02-28T00:00:00.000Z"),
        10,
      ),
    ).toEqual([]);
    // cutoff 到了抢单时间：删
    expect(
      await store.idPhotoPurgeDueWorkerIds(
        new Date("2027-03-01T00:00:00.000Z"),
        10,
      ),
    ).toEqual(["worker-1"]);
  });

  it("Check-in 时间算活动：Check-in 晚于抢单与审核时，按 checked_in_at 计", async () => {
    await seedContractWorkers();
    await seedVerification("iv-1", "worker-1", true, "2030-06-30");
    await seedAssignment("a-1", "worker-1", "withdrawn", {
      grabbedAt: new Date("2027-03-01T00:00:00.000Z"),
      checkedInAt: new Date("2027-04-01T00:00:00.000Z"),
    });
    expect(
      await store.idPhotoPurgeDueWorkerIds(new Date("2027-03-31T00:00:00.000Z"), 10),
    ).toEqual([]);
    expect(
      await store.idPhotoPurgeDueWorkerIds(new Date("2027-04-01T00:00:00.000Z"), 10),
    ).toEqual(["worker-1"]);
  });

  it("Requester 取消已抢的单（withdrawn 不写结束时间）：按该 Job 上最晚的账目时间计，不会按抢单时间早删", async () => {
    await seedContractWorkers();
    await seedVerification("iv-1", "worker-1", true, "2030-06-30");
    await seedAssignment("a-1", "worker-1", "withdrawn", {
      grabbedAt: new Date("2027-03-01T00:00:00.000Z"),
    });
    // 取消在 2027-06-01 记账（Call-out Fee / 退款），Assignment 上不留时间
    await pool.query(
      `INSERT INTO ledger_entries (id, at, from_account, to_account, amount, job_id, memo)
       VALUES ('le-2524-cancel', $1, 'SECURED:job-a-1', 'REQUESTER:requester-1', 15000, 'job-a-1', 'Refund Secured Amount')`,
      [new Date("2027-06-01T00:00:00.000Z")],
    );
    // 别的 Job 上更晚的账目不算这个 Worker 的活动
    await pool.query(
      `INSERT INTO ledger_entries (id, at, from_account, to_account, amount, job_id, memo)
       VALUES ('le-2524-other', $1, 'SECURED:job-x', 'REQUESTER:requester-1', 15000, 'job-x', 'Refund Secured Amount')`,
      [new Date("2028-01-01T00:00:00.000Z")],
    );
    expect(
      await store.idPhotoPurgeDueWorkerIds(new Date("2027-05-31T00:00:00.000Z"), 10),
    ).toEqual([]);
    expect(
      await store.idPhotoPurgeDueWorkerIds(new Date("2027-06-01T00:00:00.000Z"), 10),
    ).toEqual(["worker-1"]);
  });

  it("进行中的 Assignment（grabbed、未 abandoned）不删；abandoned 后按 abandoned_at 计", async () => {
    await seedContractWorkers();
    await seedVerification("iv-1", "worker-1", true, "2030-06-30");
    await seedAssignment("a-1", "worker-1", "grabbed");
    expect(await store.idPhotoPurgeDueWorkerIds(FAR_CUTOFF, 10)).toEqual([]);
    await pool.query(
      `UPDATE assignments SET abandoned_at = $1 WHERE id = 'a-1'`,
      [new Date("2027-05-01T00:00:00.000Z")],
    );
    expect(
      await store.idPhotoPurgeDueWorkerIds(new Date("2027-04-30T00:00:00.000Z"), 10),
    ).toEqual([]);
    expect(
      await store.idPhotoPurgeDueWorkerIds(new Date("2027-05-01T00:00:00.000Z"), 10),
    ).toEqual(["worker-1"]);
  });

  it.each(["reassigned", "recoveryEscalated"])(
    "Warranty Claim 处于 %s 算未结，不删",
    async (status) => {
      await seedContractWorkers();
      await seedVerification("iv-1", "worker-1", true, "2030-06-30");
      await seedAssignment("a-1", "worker-1", "accepted", {
        acceptedAt: new Date("2026-03-01T00:00:00.000Z"),
      });
      await seedWarrantyClaim("wc-1", "a-1", "worker-1", status);
      expect(await store.idPhotoPurgeDueWorkerIds(FAR_CUTOFF, 10)).toEqual([]);
    },
  );

  it("未结 Dispute 不删（没有 disputes 行与 resolved_at 为空都算未结）；结案满 12 个月后删除", async () => {
    await seedContractWorkers();
    await seedVerification("iv-1", "worker-1", true, "2030-06-30");
    await seedAssignment("a-1", "worker-1", "disputed", {
      disputedAt: new Date("2026-06-01T00:00:00.000Z"),
    });
    // disputed 但还没有 disputes 行：算未结，不删
    expect(await store.idPhotoPurgeDueWorkerIds(FAR_CUTOFF, 10)).toEqual([]);
    // disputes 行有了但没结案（resolved_at 为空）：不删
    await pool.query(
      `INSERT INTO disputes (assignment_id, job_id) VALUES ('a-1', 'job-a-1')`,
    );
    expect(await store.idPhotoPurgeDueWorkerIds(FAR_CUTOFF, 10)).toEqual([]);
    // 结案：resolved_at 满 12 个月后进候选
    await pool.query(
      `UPDATE disputes SET resolved_at = $1 WHERE assignment_id = 'a-1'`,
      [new Date("2026-01-01T00:00:00.000Z")],
    );
    expect(await store.idPhotoPurgeDueWorkerIds(FAR_CUTOFF, 10)).toEqual([
      "worker-1",
    ]);
  });

  it("未结 Warranty Claim（open）不删；closed 满 12 个月后删除", async () => {
    await seedContractWorkers();
    await seedVerification("iv-1", "worker-1", true, "2030-06-30");
    await seedAssignment("a-1", "worker-1", "accepted", {
      acceptedAt: new Date("2026-03-01T00:00:00.000Z"),
    });
    await seedWarrantyClaim("wc-1", "a-1", "worker-1", "open");
    expect(await store.idPhotoPurgeDueWorkerIds(FAR_CUTOFF, 10)).toEqual([]);
    await pool.query(
      `UPDATE warranty_claims SET status = 'closed', closed_at = $1 WHERE id = 'wc-1'`,
      [new Date("2026-04-01T00:00:00.000Z")],
    );
    expect(await store.idPhotoPurgeDueWorkerIds(FAR_CUTOFF, 10)).toEqual([
      "worker-1",
    ]);
  });

  it("未结质保期 Dispute（warranty_disputes.resolved_at 为空）不删；结案后删除", async () => {
    await seedContractWorkers();
    await seedVerification("iv-1", "worker-1", true, "2030-06-30");
    await seedAssignment("a-1", "worker-1", "accepted", {
      acceptedAt: new Date("2026-03-01T00:00:00.000Z"),
    });
    // Claim 本身已关（closed_at 满 12 个月），挡住它的是质保期 Dispute
    await seedWarrantyClaim("wc-1", "a-1", "worker-1", "closed",
      new Date("2025-06-01T00:00:00.000Z"));
    await pool.query(
      `INSERT INTO warranty_disputes (id, claim_id, assignment_id, job_id, raised_by, raised_at, statement)
       VALUES ('wd-1', 'wc-1', 'a-1', 'job-a-1', 'requester-1', $1, '{"en":"bad repair"}'::jsonb)`,
      [new Date("2025-06-02T00:00:00.000Z")],
    );
    expect(await store.idPhotoPurgeDueWorkerIds(FAR_CUTOFF, 10)).toEqual([]);
    await pool.query(
      `UPDATE warranty_disputes SET resolved_at = $1 WHERE id = 'wd-1'`,
      [new Date("2025-07-01T00:00:00.000Z")],
    );
    expect(await store.idPhotoPurgeDueWorkerIds(FAR_CUTOFF, 10)).toEqual([
      "worker-1",
    ]);
  });

  it("另派返修单进行中（assigned / submitted）的 Worker 不删；completed 满 12 个月后删除", async () => {
    await seedContractWorkers();
    await seedVerification("iv-1", "worker-1", true, "2030-06-30");
    await seedAssignment("a-1", "worker-1", "accepted", {
      acceptedAt: new Date("2026-03-01T00:00:00.000Z"),
    });
    // Claim 已关（closed_at 满 12 个月），挡住它的是进行中的返修单
    await seedWarrantyClaim("wc-1", "a-1", "worker-1", "closed",
      new Date("2025-01-01T00:00:00.000Z"));
    await pool.query(
      `INSERT INTO warranty_repairs (id, claim_id, job_id, worker_id, fee, status, assigned_by, assigned_at)
       VALUES ('wr-1', 'wc-1', 'job-a-1', 'worker-1', 5000, 'assigned', 'operator-1', $1)`,
      [new Date("2025-02-01T00:00:00.000Z")],
    );
    expect(await store.idPhotoPurgeDueWorkerIds(FAR_CUTOFF, 10)).toEqual([]);
    await pool.query(
      `UPDATE warranty_repairs SET status = 'completed', completed_at = $1 WHERE id = 'wr-1'`,
      [new Date("2025-03-01T00:00:00.000Z")],
    );
    expect(await store.idPhotoPurgeDueWorkerIds(FAR_CUTOFF, 10)).toEqual([
      "worker-1",
    ]);
  });

  // 工作权利证明与证件照同一保留规则（#2755，ADR 0023）：候选查询放宽
  // 到「有未删证件照或未删证明」后的 PG 口径。
  it("工作权利证明（#2755）：证件照已删、证明未删仍是候选；候选行的审核时间取最大值——更晚记录满 12 个月才删（只会晚删、不会早删）", async () => {
    await seedContractWorkers();
    // iv-1：普通记录（无证明 ref），2026-12-11 审核——旧口径会按它提前删
    await seedVerification("iv-1", "worker-1", true, "2030-06-30");
    // iv-2：证件照已删、证明未删，2027-06-01 审核——放宽后这行也进统计
    await seedVerificationWithProof(
      "iv-2",
      "worker-1",
      new Date("2027-06-01T00:00:00.000Z"),
    );
    await store.markIdPhotoDeleted("iv-2", new Date("2026-12-12T00:00:00.000Z"));
    // 只看未删证件照的旧口径在这里就会删；放宽后按全部候选行的最大审核
    // 时间，必须等到证明记录满 12 个月
    expect(
      await store.idPhotoPurgeDueWorkerIds(new Date("2027-05-31T00:00:00.000Z"), 10),
    ).toEqual([]);
    expect(
      await store.idPhotoPurgeDueWorkerIds(new Date("2027-06-01T00:00:00.000Z"), 10),
    ).toEqual(["worker-1"]);
  });

  it("工作权利证明（#2755）：带未结 Dispute 的 Worker 不删证明；结案后进候选", async () => {
    await seedContractWorkers();
    await seedVerificationWithProof("iv-1", "worker-1");
    // 证件照先删、证明未删：放宽后的候选查询靠证明 ref 选中这个 Worker
    await store.markIdPhotoDeleted("iv-1", new Date("2027-01-01T00:00:00.000Z"));
    await seedAssignment("a-1", "worker-1", "disputed", {
      disputedAt: new Date("2026-06-01T00:00:00.000Z"),
    });
    await pool.query(
      `INSERT INTO disputes (assignment_id, job_id) VALUES ('a-1', 'job-a-1')`,
    );
    // 未结 Dispute（resolved_at 为空）：证明同样不删
    expect(await store.idPhotoPurgeDueWorkerIds(FAR_CUTOFF, 10)).toEqual([]);
    // 结案后进候选
    await pool.query(
      `UPDATE disputes SET resolved_at = $1 WHERE assignment_id = 'a-1'`,
      [new Date("2026-01-01T00:00:00.000Z")],
    );
    expect(await store.idPhotoPurgeDueWorkerIds(FAR_CUTOFF, 10)).toEqual([
      "worker-1",
    ]);
  });

  it("idPhotoPurgeDueWorkerIds 查库次数是常数：候选一条 SQL，不随 Worker 数增长", async () => {
    await seedContractWorkers();
    await seedVerification("iv-1", "worker-1", true, "2030-06-30");
    await seedVerification("iv-2", "worker-2", true, "2030-06-30");
    await seedVerification("iv-3", "worker-3", true, "2030-06-30");
    const query = vi.spyOn(pool, "query");
    try {
      expect(
        await store.idPhotoPurgeDueWorkerIds(FAR_CUTOFF, 200),
      ).toEqual(["worker-1", "worker-2", "worker-3"]);
      // 候选一条 SQL；之后才对到期的 Worker 逐个查待删照片（每批最多 200）。
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });

  // ---- review × runAudited（#3175）：审核写与审计行同事务提交 / 回滚
  //（ADR 0027「存储」）。submit 捕获唯一冲突转 already-pending——环境
  // 事务里不能靠捕获数据库错误再继续写（getter 注释里的局限），所以
  // submit 在 runAudited 外面先落库。----
  const idvAuditEntries = (action: AuditAction, workerId: string): AuditEntry[] => [
    {
      actor: { kind: "user", userId: "operator-1" },
      action,
      subject: { type: "user", id: workerId },
      object: null,
      scopeOrganizationId: null,
      reason: null,
    },
  ];

  const rejectOf = (id: string) =>
    store.review(id, {
      verified: false,
      reason: "Photo is blurry",
      reviewerId: "operator-1",
      at: new Date("2026-12-11T09:00:00.000Z"),
    });

  it("runAudited 里 review：审核与审计行同事务提交（#3175 验收 2）", async () => {
    await seedContractWorkers();
    await seedVerification("iv-audit-ok", "worker-1", false, "2027-06-30");
    const log = new PostgresAuditLog(pool);
    let result: IdentityVerificationWriteResult | undefined;
    await log.runAudited(
      idvAuditEntries("identity.reject", "worker-1"),
      async () => {
        result = await rejectOf("iv-audit-ok");
        return result;
      },
    );
    // review 确实执行过：审核成功、记录推进 rejected
    expect(result?.ok).toBe(true);
    const rows = await pool.query<{ status: string }>(
      "SELECT status FROM worker_identity_verifications WHERE id = 'iv-audit-ok'",
    );
    expect(rows.rows[0]!.status).toBe("rejected");
    const audit = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'identity.reject'",
    );
    expect(audit.rows[0]!.n).toBe(1);
  });

  it("runAudited 里 review：审计插入失败（非法动作码），审核被回滚（记录仍是 pending）（#3175 验收 2）", async () => {
    await seedContractWorkers();
    await seedVerification("iv-audit-bad", "worker-2", false, "2027-06-30");
    const log = new PostgresAuditLog(pool);
    let result: IdentityVerificationWriteResult | undefined;
    await expect(
      log.runAudited(
        idvAuditEntries("not.an.action" as AuditAction, "worker-2"),
        async () => {
          result = await rejectOf("iv-audit-bad");
          return result;
        },
      ),
    ).rejects.toThrow(AuditEntryInvalidError);
    // review 确实执行成功过：下面查到的 pending 是回滚造成的，不是没写
    expect(result?.ok).toBe(true);
    const rows = await pool.query<{ status: string }>(
      "SELECT status FROM worker_identity_verifications WHERE id = 'iv-audit-bad'",
    );
    expect(rows.rows[0]!.status).toBe("pending");
    const audit = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'identity.reject'",
    );
    expect(audit.rows[0]!.n).toBe(0);
  });
});

// #629、#2555：abandoned_at / no_show_at 存储与放宽后的唯一约束——每个
// Job 至多一条「在岗」的 Assignment 由部分唯一索引
// assignments_job_id_live_unique（WHERE abandoned_at IS NULL AND
// no_show_at IS NULL）保证，已放弃或已判 No-show 的都不占位，Job 能再被
// Grab。用裸 SQL 插入，直接对着库验证约束行为。
describePg("PostgresRepository abandoned_at / no_show_at 与部分唯一索引（#629、#2555）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  /** 裸 SQL 插一条 Assignment（默认在岗：两个时刻都不写）。 */
  async function insertAssignment(
    id: string,
    jobId: string,
    abandonedAt?: Date,
    noShowAt?: Date,
  ): Promise<void> {
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at, variations, rejections, abandoned_at, no_show_at)
       VALUES ($1, $2, 'worker-1', 'requester-1', 'withdrawn', $3, '[]'::jsonb, '[]'::jsonb, $4, $5)`,
      [id, jobId, GRAB_AT, abandonedAt ?? null, noShowAt ?? null],
    );
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("两条在岗（abandoned_at 与 no_show_at 都为空）的 Assignment 指向同一 Job 撞 assignments_job_id_live_unique", async () => {
    await insertAssignment("a-1", "job-1");
    let caught: unknown;
    try {
      await insertAssignment("a-2", "job-1");
    } catch (error) {
      caught = error;
    }
    expect(caught, "第二条在岗的 Assignment 不该插得进去").toBeDefined();
    expect(
      isUniqueViolationOn(caught, "assignments_job_id_live_unique"),
    ).toBe(true);
  });

  it("其中一条有 abandoned_at 时不撞：已放弃的不占唯一索引位", async () => {
    await insertAssignment("a-1", "job-1", new Date("2026-01-05T10:00:00.000Z"));
    await insertAssignment("a-2", "job-1");
    const rows = await pool.query<{ id: string; abandoned_at: Date | null }>(
      "SELECT id, abandoned_at FROM assignments WHERE job_id = $1 ORDER BY seq",
      ["job-1"],
    );
    expect(rows.rows.map((row) => row.id)).toEqual(["a-1", "a-2"]);
  });

  it("其中一条有 no_show_at 时不撞：已判 No-show 的不占唯一索引位（#2555）", async () => {
    await insertAssignment(
      "a-1",
      "job-1",
      undefined,
      new Date("2026-01-05T10:00:00.000Z"),
    );
    await insertAssignment("a-2", "job-1");
    const rows = await pool.query<{
      id: string;
      abandoned_at: Date | null;
      no_show_at: Date | null;
    }>(
      "SELECT id, abandoned_at, no_show_at FROM assignments WHERE job_id = $1 ORDER BY seq",
      ["job-1"],
    );
    expect(rows.rows.map((row) => row.id)).toEqual(["a-1", "a-2"]);
    expect(rows.rows[0].abandoned_at).toBeNull();
    expect(rows.rows[0].no_show_at?.getTime()).toBe(
      new Date("2026-01-05T10:00:00.000Z").getTime(),
    );
    expect(rows.rows[1].abandoned_at).toBeNull();
    expect(rows.rows[1].no_show_at).toBeNull();
  });

  it("迁移 0095 给 assignments 建了带两项条件的部分唯一索引，旧索引已删（#2555）", async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE tablename = 'assignments'
          AND indexname = 'assignments_job_id_live_unique'`,
    );
    expect(rows).toHaveLength(1);
    // PG 会把条件规范化成双括号形式
    expect(rows[0].indexdef).toContain(
      "WHERE ((abandoned_at IS NULL) AND (no_show_at IS NULL))",
    );
    const gone = await pool.query(
      `SELECT 1 FROM pg_indexes
        WHERE tablename = 'assignments'
          AND indexname = 'assignments_job_id_active_unique'`,
    );
    expect(gone.rows).toHaveLength(0);
  });

  it("裸 SQL 插入的旧行（不带 abandoned_at）读回不带这个键，有值的读回带", async () => {
    await insertAssignment("legacy-1", "job-legacy");
    await insertAssignment(
      "gone-1",
      "job-gone",
      new Date("2026-01-05T10:00:00.000Z"),
    );
    const legacy = await repo.getAssignment("legacy-1");
    expect(legacy?.status).toBe("withdrawn");
    expect(legacy).not.toHaveProperty("abandonedAt");
    const abandoned = await repo.getAssignment("gone-1");
    expect(abandoned?.abandonedAt?.getTime()).toBe(
      new Date("2026-01-05T10:00:00.000Z").getTime(),
    );
  });
});

// #815（AC3② 的 PG 侧）：免责退出的并发在真条件 UPDATE（事务内
// updateAssignmentWhere，0 行返回 undefined）下也只成功一次、只记一次
// 账——两个连接（独立连接池，模拟两个实例）同时退出同一个 Assignment，
// 先提交的事务锁住行，后到的条件更新在新行版本上匹配 0 行，Core 抛
// 「已不再满足」。写法照「两个进程」describePg（预热连接池，不假定
// 排第一个的会赢）。
describePg("withdrawAfterRejectedVariation 并发（两个连接，#815）", () => {
  const NOW = new Date("2026-12-08T08:00:00.000Z");

  let poolA: Pool;
  let poolB: Pool;
  let clock: FakeClock;

  beforeAll(async () => {
    poolA = new Pool({ connectionString: pgTestUrl() });
    poolB = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(poolA);
  });

  beforeEach(async () => {
    await truncateAll(poolA);
    // 预热两个池的连接：不预热的话 poolB 的第一条查询要先建连接，
    // 落在另一方的写入之后，竞态会被连接延迟掩盖而不是被条件更新挡住。
    await Promise.all([poolA.query("SELECT 1"), poolB.query("SELECT 1")]);
    clock = new FakeClock(NOW);
  });

  afterAll(async () => {
    await Promise.all([poolA.end(), poolB.end()]);
  });

  function marketplace(repo: Repository): Marketplace {
    return withInstantPayment(createMarketplace({
      clock,
      repo,
      payments: new FakePaymentGateway(),
      notifier: new FakeNotifier(),
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
      dueRules: [],
    }));
  }

  /** 发布 → 窗口内带定位签到（Call-out Fee 才非 0）→ 提出 → 被拒。 */
  async function rejectedVariationAssignment(repo: Repository) {
    const market = marketplace(repo);
    const job = await market.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      // 预置 id：PG 夹具不清空 categories（迁移写入预置）。
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2026-12-09T08:00:00.000Z"),
        end: new Date("2026-12-09T12:00:00.000Z"),
      },
    });
    const assignment = await market.grab("w1", job.id);
    // No-show 截止（开始 + 30 分钟宽限）之前的窗口内时刻（#2547）
    const checkedInAt = new Date("2026-12-09T08:15:00.000Z");
    clock.set(checkedInAt);
    // 照片带拍摄时间（#666）：取 clock.now()（= checkedInAt），在核对窗口内
    await market.checkIn("w1", assignment.id, {
      beforePhotos: [{
        data: new TextEncoder().encode("before-photo-bytes"),
        capturedAt: clock.now(),
      }],
      location: {
        lat: -36.848461,
        lng: 174.763331,
        accuracyM: 12.6,
        capturedAt: checkedInAt,
      },
    });
    await market.proposeVariation("w1", assignment.id, {
      amount: 2_500,
      note: { text: "Tap replacement", lang: "en" },
    });
    await market.rejectVariation("r1", assignment.id);
    return { job, assignment };
  }

  it("两个连接同时退出：恰好一个成功，状态 withdrawn、只记一套账（Call-out Fee / Refund 各一笔）", async () => {
    const repoA = new PostgresRepository(poolA);
    const { job, assignment } = await rejectedVariationAssignment(repoA);
    const ledgerBefore = (await repoA.listLedgerEntries()).length;

    const marketA = marketplace(repoA);
    const marketB = marketplace(new PostgresRepository(poolB));
    const results = await Promise.allSettled([
      marketA.withdrawAfterRejectedVariation("w1", assignment.id),
      marketB.withdrawAfterRejectedVariation("w1", assignment.id),
    ]);

    // 不假定排第一个的会赢：只断言恰好一成功一失败（失败方要么前置
    // 检查已读不到 checkedIn、要么条件更新 0 行，都抛普通 Error）。
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((await repoA.getAssignment(assignment.id))?.status).toBe(
      "withdrawn",
    );
    // Job 也只转一次（#963）：cancelled 是终值
    expect((await repoA.getJob(job.id))?.status).toBe("cancelled");
    // 只多一套：窗口内带定位签到过，Call-out Fee（general-repair 快照
    // 4_000）与 Refund（10_000 − 4_000）各恰好一笔，不是空的「≤1」断言。
    const added = (await repoA.listLedgerEntries()).slice(ledgerBefore);
    expect(added.filter((e) => e.memo === "Call-out Fee")).toEqual([
      expect.objectContaining({
        from: `SECURED:${job.id}`,
        to: "PAYABLE:w1",
        amount: 4_000,
      }),
    ]);
    expect(added.filter((e) => e.memo === "Refund")).toEqual([
      expect.objectContaining({
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: 6_000,
      }),
    ]);
    expect(added).toHaveLength(2);
  });
});

// #1618：签到过早由 Core 拒绝。PG 仓库没有单独的签到 SQL（只做条件
// 写入），规则只在 Core 的 checkIn；这里走 market-over-PG 验证拒绝后
// 库里不留任何痕迹：Assignment 仍是 grabbed、checked_in_at 为空、照片
// 未上传（桩 store 无 put）、账本不新增。
describePg("checkIn 早于开放时刻被 Core 拒绝，库里不留痕迹（#1618）", () => {
  const NOW = new Date("2026-12-08T08:00:00.000Z");

  let pool: Pool;
  let clock: FakeClock;
  let photos: InMemoryPhotoStore;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
    clock = new FakeClock(NOW);
    photos = new InMemoryPhotoStore();
  });

  afterAll(async () => {
    await pool.end();
  });

  it("opensAt − 1ms 签到：抛 CheckInTooEarlyError，Assignment 仍 grabbed、checked_in_at 为空", async () => {
    const repo = new PostgresRepository(pool);
    const market = withInstantPayment(createMarketplace({
      clock,
      repo,
      payments: new FakePaymentGateway(),
      notifier: new FakeNotifier(),
      photos,
      sms: new FakeSmsSender(),
      dueRules: [],
    }));
    const job = await market.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      // 预置 id：PG 夹具不清空 categories（迁移写入预置）。
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2026-12-09T08:00:00.000Z"),
        end: new Date("2026-12-09T12:00:00.000Z"),
      },
    });
    const assignment = await market.grab("w1", job.id);
    const opensAt = checkInOpensAt(job.timeWindow);
    clock.set(new Date(opensAt.getTime() - 1));
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    const rejected = await market
      .checkIn("w1", assignment.id, {
        beforePhotos: [{
          data: new TextEncoder().encode("before-photo-bytes"),
          capturedAt: clock.now(),
        }],
      })
      .catch((error: unknown) => error);
    expect(isCheckInTooEarlyError(rejected)).toBe(true);

    // 库里仍是 grabbed、checked_in_at 为空（照 #629 的裸 SQL 查法）
    const rows = await pool.query<{
      status: string;
      checked_in_at: Date | null;
    }>("SELECT status, checked_in_at FROM assignments WHERE id = $1", [
      assignment.id,
    ]);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]?.status).toBe("grabbed");
    expect(rows.rows[0]?.checked_in_at).toBeNull();

    // 不上传照片、不记账（发布后的 Secured + Service Fee 之外不新增）
    expect(photos.puts).toEqual([]);
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
  });
});

// #339：users.operator_permission 为空值 / 脏值的 Operator 按 general 对待
// （读回 fail-closed，见 postgres-repository.ts 的 userFromRow），Category
// 两个路由（requireOperator 不传 permission）都放行且正常返回数据。用真
// PostgreSQL 造脏值：CHECK 约束只是兜底，脏值行插在独立 schema 里的
// shadow users（LIKE 建表不带 CHECK），单例池临时用 search_path 命中它
// （#373 隔离改造：不再在共享测试库的 public 上裸 DROP / ADD 约束——
// loader 走单例池，看不到别的连接未提交的行，事务里 ALTER 还会锁表，
// 只能换 schema），finally 里 DROP SCHEMA；NULL 走 createUser，不用造
// 脏值。放在本文件而不是路由目录：连测试库的用例只能放这里（#129
// 守卫），loader 走真的 getServerRepository 单例。
describePg("Category 路由门禁：权限列空值 / 脏值按 general 放行", () => {
  let pool: Pool;

  /** 脏权限值：CHECK 约束挡不住的存量行（约束被 DROP 后塞进去的）。 */
  const permissionCases = [
    { label: "NULL（未设权限）", permission: null },
    { label: "Finance（大小写不同）", permission: "Finance" },
    { label: "空格开头（' finance'）", permission: " finance" },
    { label: "两端空格（' finance '）", permission: " finance " },
    { label: "admin（白名单外）", permission: "admin" },
  ] as const;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  beforeEach(async () => {
    // truncateAll 不清 categories：迁移预置的 Category 留着给 loader 读。
    await truncateAll(pool);
  });

  afterAll(async () => {
    await closeServerRepository();
    await pool.end();
  });

  /** 登录后调两个 loader，断言都放行且返回了数据。 */
  async function assertBothLoadersAllow(cookie: string): Promise<void> {
    const list = (await categoriesLoader({
      request: new Request("http://x/operator/categories", {
        headers: { Cookie: cookie },
      }),
      params: {},
      context: {},
    } as CategoriesRoute.LoaderArgs)) as { rows: { id: string }[] };

    // categories 不清库，可能比迁移预置的 15 条多，只锁「有 plumbing、
    // 至少 15 条」。
    expect(list.rows.map((row) => row.id)).toContain("plumbing");
    expect(list.rows.length).toBeGreaterThanOrEqual(15);

    const detail = (await categoryLoader({
      request: new Request("http://x/operator/categories/plumbing", {
        headers: { Cookie: cookie },
      }),
      params: { categoryId: "plumbing" },
      context: {},
    } as CategoryRoute.LoaderArgs)) as {
      id: string;
      values: Record<string, string>;
    };

    // 本票测门禁，参数值只锁形状（cents 转两位小数的表单串）不锁具体值。
    expect(detail.id).toBe("plumbing");
    expect(detail.values.callOutFee).toMatch(/^\d+\.\d{2}$/);

    // 新增页（#364）：loader 只返回界面语言，锁形状不锁具体值。
    const newPage = (await categoryNewLoader({
      request: new Request("http://x/operator/categories/new", {
        headers: { Cookie: cookie },
      }),
      context: {},
    } as CategoryNewRoute.LoaderArgs)) as { lang: string };

    expect(newPage.lang).toMatch(/^(en|zh-CN)$/);
  }

  it.each(permissionCases)(
    "权限值 $label：列表页与详情页都放行并返回数据",
    async ({ permission }) => {
      const id = "op-cat-pg";
      const phone = "+64219933801";
      if (permission === null) {
        await getServerRepository().createUser({ id, phone, role: "operator" });
        const cookie = await commitLogin(new Request("http://x/"), id);
        await assertBothLoadersAllow(cookie);
        return;
      }
      // 独立 schema 造脏值（#373 隔离改造）：不再在共享测试库的 public
      // 上裸 DROP / ADD 约束。loader 走 getServerRepository 单例池，
      // 看不到别的连接未提交的行、事务里 ALTER 还会锁表卡死，所以用
      // 不了「读回 fail-closed」的事务写法，只能在 shadow schema 里放
      // 一张不带 CHECK 的 users（LIKE 建表不复制 CHECK），把单例池的
      // DATABASE_URL 临时指到 search_path 命中它的连接串：loader 读
      // users 先命中 shadow 表，categories 等落回 public。finally 里
      // 恢复 env、关单例池、DROP SCHEMA；进程中途被杀时 public 的
      // CHECK 约束从没被动过。schema 名带进程号和随机后缀防并行互撞。
      const schema = `cat_gate_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
      await pool.query(`CREATE SCHEMA ${schema}`);
      await pool.query(
        `CREATE TABLE ${schema}.users (LIKE public.users INCLUDING DEFAULTS)`,
      );
      const base = pgTestUrl() as string;
      const shadowUrl =
        base +
        (base.includes("?") ? "&" : "?") +
        "options=" +
        encodeURIComponent(`-c search_path=${schema},public`);
      const originalUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL = shadowUrl;
      await closeServerRepository();
      try {
        await pool.query(
          `INSERT INTO ${schema}.users (id, phone, role, operator_permission, created_at)
           VALUES ($1, $2, 'operator', $3, now())`,
          [id, phone, permission],
        );
        // commitLogin 也走单例池读 users（取 sv），必须在 env 切换之后调。
        const cookie = await commitLogin(new Request("http://x/"), id);
        await assertBothLoadersAllow(cookie);
      } finally {
        process.env.DATABASE_URL = originalUrl;
        await closeServerRepository();
        await pool.query(`DROP SCHEMA ${schema} CASCADE`);
      }
    },
  );
});

// #374：/operator/payouts 的财务门禁——权限列空值 / 脏值（CHECK 约束挡不住
// 的存量行）按最小权限（general）处理，页面与 .data 请求都 403。路由测试
// 的 mock 用户类型只收 "general" | "finance"，脏值只能在真库上造（写法照
// 上面的「Category 路由门禁」describePg）。
describePg("Payout 路由门禁：权限列空值 / 脏值按最小权限 403", () => {
  let pool: Pool;

  /** 脏权限值：CHECK 约束挡不住的存量行（约束被 DROP 后塞进去的）。 */
  const permissionCases = [
    { label: "NULL（未设权限）", permission: null },
    { label: "Finance（大小写不同）", permission: "Finance" },
    { label: "空格开头（' finance'）", permission: " finance" },
    { label: "两端空格（' finance '）", permission: " finance " },
    { label: "admin（白名单外）", permission: "admin" },
  ] as const;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await closeServerRepository();
    await pool.end();
  });

  /** 登录后分别用页面与 .data 请求调 /operator/payouts 的 loader，断言 403。 */
  async function expectPayoutsForbidden(id: string): Promise<void> {
    const cookie = await commitLogin(new Request("http://x/"), id);
    for (const url of [
      "http://x/operator/payouts",
      "http://x/operator/payouts.data",
    ]) {
      let caught: unknown;
      try {
        await payoutsLoader({
          request: new Request(url, { headers: { Cookie: cookie } }),
          params: {},
          context: {},
        } as PayoutsRoute.LoaderArgs);
      } catch (error) {
        caught = error;
      }
      expect(caught).not.toBeUndefined();
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  }

  it.each(permissionCases)(
    "权限值 $label：页面与 .data 都 403",
    async ({ permission }) => {
      const id = "op-payouts-pg";
      const phone = "+64219941801";
      if (permission === null) {
        await getServerRepository().createUser({ id, phone, role: "operator" });
        await expectPayoutsForbidden(id);
        return;
      }
      // 断言要在窗口里跑：ADD CONSTRAINT 会校验全表，脏行必须在场测完
      // loader、在加回约束前删掉（写法同「读回 fail-closed」）。
      await pool.query(
        `ALTER TABLE users DROP CONSTRAINT users_operator_permission_check`,
      );
      try {
        await pool.query(
          `INSERT INTO users (id, phone, role, operator_permission, created_at)
           VALUES ($1, $2, 'operator', $3, now())`,
          [id, phone, permission],
        );
        await expectPayoutsForbidden(id);
      } finally {
        // 删掉本用例的脏行再把约束加回去：ADD 会校验全表，脏行在场加不回。
        await pool.query(`DELETE FROM users WHERE id = $1`, [id]);
        await pool.query(
          `ALTER TABLE users ADD CONSTRAINT users_operator_permission_check
           CHECK (operator_permission IS NULL OR operator_permission IN ('general', 'finance'))`,
        );
      }
    },
  );
});

// #1524、AUTH-039（#3740）：首页 / 登录页 loader 遇到脏角色值（users.role
// 是没有 CHECK 的 text 列）时不重定向——/ 渲染异常说明与退出登录入口、
// /login 不论带不带 redirectTo 都渲染同一组说明（跳去角色首页会被
// requireRole 403、跳回 / 又只是介绍页原地打转）。路由测试用内存 fake
// 造不出脏行，只能在真库上造；按 #129 守卫放在本文件（原先写在
// app/routes/home.test.tsx，和本文件并行时会被互相 TRUNCATE）。
describePg("home / login loader：角色值是脏值时不重定向（#1524、AUTH-039）", () => {
  let pool: Pool;

  // 列上没有 CHECK、但不在 UserRole 里的取值；每个用例一个新号码（phone 唯一）。
  const dirtyUsers = [
    { id: "home-dirty-admin", phone: "+64219915241", role: "admin", label: "白名单外的值" },
    { id: "home-dirty-case", phone: "+64219915242", role: "Worker", label: "大小写不同" },
    { id: "home-dirty-empty", phone: "+64219915243", role: "", label: "空串" },
  ] as const;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await closeServerRepository();
    await pool.end();
  });

  /** 绕过 Repository 的入参类型，把 role 原样写进没有 CHECK 的列。 */
  async function insertUser(id: string, phone: string, role: string) {
    await pool.query(
      "INSERT INTO users (id, phone, role, created_at) VALUES ($1, $2, $3, now())",
      [id, phone, role],
    );
  }

  /** 跑首页 loader 并接住抛出的 Response（重定向）；没抛时返回 loader 的返回值。 */
  async function runHomeLoader(cookie: string): Promise<unknown> {
    try {
      return await homeLoader({
        request: new Request("http://x/", { headers: { Cookie: cookie } }),
        params: {},
        context: {},
      } as HomeRoute.LoaderArgs);
    } catch (error) {
      return error;
    }
  }

  // 与下面脏角色同一套插入方式 + 会话 cookie：合法角色照常 302，说明
  // 脏角色的 null 不是因为 cookie 没认出用户而空过。
  it("对照：同样方式插入的合法角色 worker 照常 302 到 /worker/jobs", async () => {
    await insertUser("home-pg-worker", "+64219915240", "worker");
    const cookie = await commitLogin(new Request("http://x/"), "home-pg-worker");

    const caught = await runHomeLoader(cookie);

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/worker/jobs");
  });

  it.each(dirtyUsers)(
    "users.role 是$label（$role）：home loader 不重定向，返回 invalidRole: true",
    async ({ id, phone, role }) => {
      await insertUser(id, phone, role);
      const cookie = await commitLogin(new Request("http://x/"), id);
      // 先确认这条 cookie 确实是已登录、且角色就是脏值本身（没被读回时改写）。
      const user = await getCurrentUser(
        new Request("http://x/", { headers: { Cookie: cookie } }),
      );
      expect(user?.id).toBe(id);
      expect(user?.role).toBe(role);

      await expect(runHomeLoader(cookie)).resolves.toEqual({
        invalidRole: true,
      });
    },
  );

  /** 跑登录页 loader 并接住抛出的 Response（重定向）；没抛时返回返回值。 */
  async function runLoginLoader(
    cookie?: string,
    redirectTo?: string,
  ): Promise<unknown> {
    const url = redirectTo === undefined
      ? "http://x/login"
      : `http://x/login?redirectTo=${encodeURIComponent(redirectTo)}`;
    try {
      return await loginLoader({
        request: new Request(url, {
          headers: cookie === undefined ? {} : { Cookie: cookie },
        }),
        params: {},
        context: {},
      } as LoginRoute.LoaderArgs);
    } catch (error) {
      return error;
    }
  }

  it("对照：合法角色访问 /login 仍 302 到角色首页", async () => {
    await insertUser("home-pg-worker-login", "+64219915244", "worker");
    const cookie = await commitLogin(
      new Request("http://x/login"),
      "home-pg-worker-login",
    );

    const caught = await runLoginLoader(cookie);

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/worker/jobs");
  });

  it.each(dirtyUsers)(
    "users.role 是$label（$role）：/login 不论带不带 redirectTo 都不跳转，返回 invalidRole: true",
    async ({ id, phone, role }) => {
      await insertUser(id, phone, role);
      const cookie = await commitLogin(new Request("http://x/login"), id);

      // 不带 redirectTo：返回说明数据而不是 302（静默跳回 / 是本票要消灭的
      // 原地打转）。
      const plain = await runLoginLoader(cookie);
      expect(plain).not.toBeInstanceOf(Response);
      expect(plain).toMatchObject({ invalidRole: true, redirectTo: "/" });

      // 带 redirectTo（站内目标）：同样不跳。跳去 /worker/jobs 会被
      // requireRole 403，同样是静默把人赶走。
      const targeted = await runLoginLoader(cookie, "/worker/jobs");
      expect(targeted).not.toBeInstanceOf(Response);
      expect(targeted).toMatchObject({
        invalidRole: true,
        redirectTo: "/worker/jobs",
      });
    },
  );

  it("脏角色会话 POST /logout：302 回 /、Set-Cookie 清会话，之后是未登录结果", async () => {
    await insertUser("home-dirty-logout", "+64219915245", "admin");
    const cookie = await commitLogin(new Request("http://x/"), "home-dirty-logout");

    // 退出前是脏角色的 invalidRole 页面。
    await expect(runHomeLoader(cookie)).resolves.toEqual({ invalidRole: true });

    const response = (await logoutAction({
      request: new Request("http://x/logout", {
        method: "POST",
        headers: { Origin: "http://x", Cookie: cookie },
      }),
      params: {},
      context: {},
    } as LogoutRoute.ActionArgs)) as Response;

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/");
    const cleared = response.headers.get("Set-Cookie")!;
    expect(cleared).toContain("labors_session=");
    // 清掉后的 cookie 认不出用户（写法同 app/routes/login.test.ts 的
    // /logout action 用例）。
    await expect(
      getCurrentUser(new Request("http://x/", { headers: { Cookie: cleared } })),
    ).resolves.toBeUndefined();

    // 退出后再访问 home loader：不带 cookie 一样的未登录结果。
    await expect(runHomeLoader(cleared)).resolves.toEqual({
      invalidRole: false,
    });
  });
});

describePg("checkDatabase 启动连库检查（#788，PG 专属）", () => {
  /** 把 log 的调用拼成一段文本，供「不含连接串和密码」断言用。 */
  function loggedText(log: ReturnType<typeof vi.fn>): string {
    return log.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
  }

  it("连接成功：返回 true，不记日志", async () => {
    const pool = createServerPool(pgTestUrl()!);
    try {
      const log = vi.fn();
      await expect(checkDatabase(pool, log)).resolves.toBe(true);
      expect(log).not.toHaveBeenCalled();
    } finally {
      await pool.end();
    }
  });

  it("密码错误：返回 false，日志不含连接串和密码", async () => {
    const url = pgTestUrl()!;
    const wrong = new URL(url);
    // 发出去的错误密码取一个不会和用户名、库名撞上的值：断言它不进日志。
    const sentPassword = "wrong-pw-788-7f3a";
    wrong.password = sentPassword;
    const pool = createServerPool(wrong.toString());
    const log = vi.fn();
    try {
      await expect(checkDatabase(pool, log)).resolves.toBe(false);
      const logged = loggedText(log);
      expect(logged).toContain("连库检查失败");
      // pg 认证失败的 message 带用户名、不带密码，但这里只断言日志：
      // 不能出现整条连接串，也不能单独漏出真密码。
      expect(logged).not.toContain(url);
      expect(logged).not.toContain(sentPassword);
      // 真密码也不能漏；但 pg 认证失败的 message 本来就带用户名，真密码和
      // 用户名相同（CI 的 labors:labors）时这条断言分不清，跳过。
      const real = new URL(url);
      if (real.password && real.password !== real.username) {
        expect(logged).not.toContain(real.password);
      }
    } finally {
      await pool.end();
    }
  });

  it("连上了但查询卡住：在超时内返回 false，日志一行固定文案", async () => {
    const client = new Client({ connectionString: pgTestUrl() });
    await client.connect();
    // SELECT 1 不碰表，锁表卡不住它；改用同一连接上排队的慢查询占住：
    // pg 的 Client 一条连接同时只跑一条查询，SELECT 1 在队列里等，
    // 而 query_timeout 的定时器从 query() 调用就开始计时
    // （pg/lib/client.js），到点以 Query read timeout 失败，不必等
    // sleep 结束。
    const sleep = client.query("SELECT pg_sleep(2)");
    const log = vi.fn();
    try {
      const started = Date.now();
      await expect(checkDatabase(client, log, 200)).resolves.toBe(false);
      // 200 毫秒超时，远小于 sleep 的 2 秒：超时兜底生效的判据。
      expect(Date.now() - started).toBeLessThan(2000);
      expect(log).toHaveBeenCalledTimes(1);
      expect(String(log.mock.calls[0]?.[0])).toBe(
        "[scheduler] 连库检查失败：Error: Query read timeout",
      );
    } finally {
      // sleep 还在跑：等它结束再关连接，不留慢查询拖垮同库的其他用例。
      await sleep.catch(() => undefined);
      await client.end();
    }
  });
});

/** 取错误（或其 cause，drizzle 会把 pg 错误包进去）上的 SQLSTATE。 */
function sqlstateOf(error: unknown): string | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }
  for (const candidate of [error, error.cause]) {
    if (candidate instanceof Error) {
      const code = "code" in candidate ? candidate.code : undefined;
      if (typeof code === "string") {
        return code;
      }
    }
  }
  return undefined;
}

// getSystemState 的 per-查询语句超时（#791 的 /healthz）：system_state 被
// 另一个连接 ACCESS EXCLUSIVE 锁住（迁移期间会发生）时，带超时的读取在
// 超时后以 SQLSTATE 57014 失败，不会无限等待；不传参数的调用不受影响。
describePg("getSystemState 语句超时（#791）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("表被锁：带超时的读取在超时后以 57014 reject；解锁后不带参数照常返回", async () => {
    // 先查一次证明无锁时读得到（truncate 后没有行，undefined）。
    expect(await repo.getSystemState()).toBeUndefined();

    const blocker = new Client({ connectionString: pgTestUrl() });
    await blocker.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("LOCK TABLE system_state IN ACCESS EXCLUSIVE MODE");

      const failure = await repo
        .getSystemState({ statementTimeoutMs: 200 })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(failure).toBeInstanceOf(Error);
      expect(sqlstateOf(failure)).toBe("57014");

      await blocker.query("ROLLBACK");
    } finally {
      // 无论成败都释放连接：锁不释放会拖垮同库的其他用例。
      await blocker.end();
    }

    // 不传参数的调用行为不变：锁释放后照常返回。
    expect(await repo.getSystemState()).toBeUndefined();
  });
});

// worker_bank_accounts 的 PG 专属验证（#1305）：存储层约束、非法形状 userId
// 不查库、非 FK 写库错误（如含 NUL 触发 22021）剥离账号与户名、list 查询次数常数。
describePg("worker_bank_accounts 约束、脱敏与查询次数（PG 专属）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  // 下面换了加密密钥的用例靠它恢复：密钥配置漏到别的用例里，别的用例会
  // 用错误的密钥加解密。
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await pool.end();
  });

  it("形状不合法的 userId：get 与 save 都不发 SQL（pool.query 一次不调）", async () => {
    const query = vi.spyOn(pool, "query");
    try {
      for (const badId of ["", "bad\0id", "../worker-1", "a".repeat(129)]) {
        expect(await repo.getWorkerBankAccount(badId)).toBeUndefined();
        await expect(
          repo.saveWorkerBankAccount(
            {
              userId: badId,
              accountName: "A Ngata",
              accountNumber: "12-3456-7654367-000",
            },
            new Date("2026-12-14T08:00:00.000Z"),
          ),
        ).rejects.toThrow("saveWorkerBankAccount: user not found");
      }
      expect(query).toHaveBeenCalledTimes(0);
    } finally {
      query.mockRestore();
    }
  });

  it("非 UUID 形状的种子 userId（worker-1 一类）可正常读写", async () => {
    await repo.createUser({
      id: "worker-bank-1305",
      phone: "+64219991305",
      role: "worker",
    });
    const at = new Date("2026-12-14T08:00:00.000Z");
    const saved = await repo.saveWorkerBankAccount(
      {
        userId: "worker-bank-1305",
        accountName: "A Ngata",
        accountNumber: "12-3456-7654367-000",
      },
      at,
    );
    expect(await repo.getWorkerBankAccount("worker-bank-1305")).toEqual(saved);
  });

  it("非 FK 的底层写库错误（如含 NUL 字节触发 22021）走脱敏错误：只留 SQLSTATE，不带账号、户名和 cause", async () => {
    const worker = await repo.createUser({
      phone: "+64219991306",
      role: "worker",
    });
    const secretAccount = "12-3456-7654367-000";
    const secretName = "Secret\0Holder";
    const caught = await repo
      .saveWorkerBankAccount(
        {
          userId: worker.id,
          accountName: secretName,
          accountNumber: secretAccount,
        },
        new Date("2026-12-14T08:00:00.000Z"),
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error;
    expect(error.name).toBe("RedactedDbError");
    expect(error).toMatchObject({ code: "22021" });
    expect(error.cause).toBeUndefined();
    for (const text of [String(error), error.message, error.stack ?? ""]) {
      expect(text).not.toContain(secretAccount);
      expect(text).not.toContain("Secret");
      expect(text).not.toContain("Holder");
    }
    // 失败时不留半截数据。
    expect(await repo.getWorkerBankAccount(worker.id)).toBeUndefined();
  });

  it("getWorkerBankAccount 查库次数是常数（1 次），不随账户数增长", async () => {
    const at = new Date("2026-12-14T08:00:00.000Z");
    let targetId = "";
    for (let i = 1; i <= 3; i++) {
      const worker = await repo.createUser({
        phone: `+6421999136${i}`,
        role: "worker",
      });
      targetId = worker.id;
      await repo.saveWorkerBankAccount(
        {
          userId: worker.id,
          accountName: `Worker ${i}`,
          accountNumber: `12-3456-765436${i}-000`,
        },
        at,
      );
    }
    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.getWorkerBankAccount(targetId)).toBeDefined();
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });

  it("listWorkerBankAccounts 查库次数是常数（1 次），不随账户数增长", async () => {
    const at = new Date("2026-12-14T08:00:00.000Z");
    for (let i = 1; i <= 3; i++) {
      const worker = await repo.createUser({
        phone: `+6421999131${i}`,
        role: "worker",
      });
      await repo.saveWorkerBankAccount(
        {
          userId: worker.id,
          accountName: `Worker ${i}`,
          accountNumber: `12-3456-765436${i}-000`,
        },
        at,
      );
    }
    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.listWorkerBankAccounts()).toHaveLength(3);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });

  it("worker_bank_accounts 表约束：PK 唯一（23505）、FK→users（23503）、各列 NOT NULL（23502）", async () => {
    await pool.query(
      `INSERT INTO users (id, phone, role, created_at)
       VALUES ('bank-worker-1', '+64219991320', 'worker', now())`,
    );
    await pool.query(
      `INSERT INTO worker_bank_accounts (user_id, account_name, account_number_ciphertext, account_number_masked, updated_at)
       VALUES ('bank-worker-1', 'A Ngata', 'v1:ct-1', '12-••••-•••••36-00', now())`,
    );
    // 重复主键 23505
    await expect(
      pool.query(
        `INSERT INTO worker_bank_accounts (user_id, account_name, account_number_ciphertext, account_number_masked, updated_at)
         VALUES ('bank-worker-1', 'Other', 'v1:ct-2', '03-••••-••••••-31', now())`,
      ),
    ).rejects.toMatchObject({ code: "23505" });
    // 不存在的 user_id 撞外键 23503
    await expect(
      pool.query(
        `INSERT INTO worker_bank_accounts (user_id, account_name, account_number_ciphertext, account_number_masked, updated_at)
         VALUES ('no-such-user', 'A Ngata', 'v1:ct-1', '12-••••-•••••36-00', now())`,
      ),
    ).rejects.toMatchObject({
      code: "23503",
      constraint: "worker_bank_accounts_user_id_users_id_fk",
    });
    // 各非空列 NOT NULL 23502
    await pool.query(
      `INSERT INTO users (id, phone, role, created_at)
       VALUES ('bank-worker-2', '+64219991321', 'worker', now())`,
    );
    for (const badSql of [
      `INSERT INTO worker_bank_accounts (user_id, account_name, account_number_ciphertext, account_number_masked, updated_at) VALUES ('bank-worker-2', NULL, 'v1:ct-1', '12-••••-•••••36-00', now())`,
      `INSERT INTO worker_bank_accounts (user_id, account_name, account_number_ciphertext, account_number_masked, updated_at) VALUES ('bank-worker-2', 'A Ngata', NULL, '12-••••-•••••36-00', now())`,
      `INSERT INTO worker_bank_accounts (user_id, account_name, account_number_ciphertext, account_number_masked, updated_at) VALUES ('bank-worker-2', 'A Ngata', 'v1:ct-1', NULL, now())`,
      `INSERT INTO worker_bank_accounts (user_id, account_name, account_number_ciphertext, account_number_masked, updated_at) VALUES ('bank-worker-2', 'A Ngata', 'v1:ct-1', '12-••••-•••••36-00', NULL)`,
    ]) {
      await expect(pool.query(badSql)).rejects.toMatchObject({ code: "23502" });
    }
    expect(
      (await pool.query("SELECT user_id FROM worker_bank_accounts")).rows,
    ).toEqual([{ user_id: "bank-worker-1" }]);
  });

  it("worker_bank_accounts 已没有明文列 account_number（information_schema.columns，#1669）", async () => {
    const columns = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'worker_bank_accounts' ORDER BY column_name`,
    );
    const names = columns.rows.map((row) => row.column_name);
    expect(names).not.toContain("account_number");
    expect(names).toEqual(
      expect.arrayContaining([
        "user_id",
        "account_name",
        "account_number_ciphertext",
        "account_number_masked",
        "updated_at",
      ]),
    );
  });

  it("saveWorkerBankAccount 写入密文列与掩码列；覆盖写时两列跟着换（#1461）", async () => {
    // 显式配一把版本 1 的密钥：密文列的 `v1:` 前缀断言要已知密钥。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", PRODUCTION_BANK_ACCOUNT_KEYS);
    const worker = await repo.createUser({
      phone: "+64219991330",
      role: "worker",
    });
    const readRow = async () => {
      const result = await pool.query<{
        account_number_ciphertext: string;
        account_number_masked: string;
      }>(
        `SELECT account_number_ciphertext, account_number_masked
         FROM worker_bank_accounts WHERE user_id = $1`,
        [worker.id],
      );
      expect(result.rows).toHaveLength(1);
      const row = result.rows[0];
      if (!row) throw new Error("expected one worker_bank_accounts row");
      return row;
    };
    /** 密文列的断言：`v1:` 开头、是这个 Worker 的这个账号加密来的、不含账号的数字片段。 */
    const expectCiphertextOf = (
      ciphertext: string | null,
      accountNumber: string,
    ) => {
      expect(ciphertext).toMatch(/^v1:/);
      // 解得开、解出来就是这一行明文列的账号：密文以 userId 作 AAD。
      expect(decryptBankAccountNumber(worker.id, ciphertext ?? "")).toBe(
        accountNumber,
      );
      const fragments = digitFragmentsOf(accountNumber);
      expect(fragments.length).toBeGreaterThan(0);
      for (const fragment of fragments) {
        // 密文是 base64，理论上可能碰巧出现某个片段（每份约 2e-5）；真撞上
        // 了重跑就过，不是泄露。本文件不能为了固定 iv 去 mock node:crypto。
        expect(ciphertext).not.toContain(fragment);
      }
    };

    // 新增（insert）。
    const first = "12-3456-7654367-000";
    await repo.saveWorkerBankAccount(
      { userId: worker.id, accountName: "A Ngata", accountNumber: first },
      new Date("2026-12-14T08:00:00.000Z"),
    );
    const inserted = await readRow();
    expectCiphertextOf(inserted.account_number_ciphertext, first);
    expect(inserted.account_number_masked).toBe(maskNzBankAccount(first));

    // 覆盖写（on conflict update）：两列都换成新账号的，旧密文不留在行里。
    const second = "03-0502-0123456-031";
    await repo.saveWorkerBankAccount(
      { userId: worker.id, accountName: "Mere Smith", accountNumber: second },
      new Date("2026-12-15T09:30:00.000Z"),
    );
    const updated = await readRow();
    expect(updated.account_number_ciphertext).not.toBe(
      inserted.account_number_ciphertext,
    );
    expectCiphertextOf(updated.account_number_ciphertext, second);
    expect(updated.account_number_masked).toBe(maskNzBankAccount(second));
  });

  it("保存和读取仍然通过（#1669，明文列已删）：密文落库、get / list 只给掩码、ForPayout 解出完整账号", async () => {
    // 显式配一把版本 1 的密钥：密文列的 `v1:` 前缀断言要已知密钥。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", PRODUCTION_BANK_ACCOUNT_KEYS);
    const worker = await repo.createUser({
      phone: "+64219991341",
      role: "worker",
    });
    const at = new Date("2026-12-14T08:00:00.000Z");
    const saved = await repo.saveWorkerBankAccount(
      {
        userId: worker.id,
        accountName: "Mere Smith",
        accountNumber: "03-0502-0123456-031",
      },
      at,
    );
    // 密文落库：直接查库确认（v1 前缀、解得回原账号），掩码按规范账号算。
    const stored = await pool.query<{
      account_number_ciphertext: string;
      account_number_masked: string;
    }>(
      "SELECT account_number_ciphertext, account_number_masked FROM worker_bank_accounts WHERE user_id = $1",
      [worker.id],
    );
    expect(stored.rows[0]?.account_number_ciphertext).toMatch(/^v1:/);
    expect(
      decryptBankAccountNumber(
        worker.id,
        stored.rows[0]?.account_number_ciphertext ?? "",
      ),
    ).toBe("03-0502-0123456-031");
    expect(stored.rows[0]?.account_number_masked).toBe(
      maskNzBankAccount("03-0502-0123456-031"),
    );

    // 掩码读取：get / list / save 的返回值一致，只带掩码不带完整账号。
    const expected = {
      userId: worker.id,
      accountName: "Mere Smith",
      accountNumberMasked: maskNzBankAccount("03-0502-0123456-031"),
      updatedAt: at,
    };
    expect(saved).toEqual(expected);
    expect(await repo.getWorkerBankAccount(worker.id)).toEqual(expected);
    expect(await repo.listWorkerBankAccounts()).toEqual([expected]);

    // 完整账号只有这一个解密读取入口（#1463）。
    expect(await repo.listWorkerBankAccountsForPayout()).toEqual([
      {
        userId: worker.id,
        accountName: "Mere Smith",
        accountNumber: "03-0502-0123456-031",
        updatedAt: at,
      },
    ]);
  });

  it("普通读取（get / list / save 的 returning）发出的 SQL 里不含密文列（#1379 评论）", async () => {
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", PRODUCTION_BANK_ACCOUNT_KEYS);
    const worker = await repo.createUser({
      phone: "+64219991342",
      role: "worker",
    });
    const at = new Date("2026-12-14T08:00:00.000Z");
    await repo.saveWorkerBankAccount(
      {
        userId: worker.id,
        accountName: "A Ngata",
        accountNumber: "12-3456-7654367-000",
      },
      at,
    );
    const query = vi.spyOn(pool, "query");
    try {
      await repo.getWorkerBankAccount(worker.id);
      await repo.listWorkerBankAccounts();
      await repo.saveWorkerBankAccount(
        {
          userId: worker.id,
          accountName: "Mere Smith",
          accountNumber: "03-0502-0123456-031",
        },
        at,
      );
      // 三种普通读取各发一条 SQL：拿到文本断言，不能只看返回对象的键。
      const sqlTexts = query.mock.calls.map((call) => {
        const first = call[0];
        return typeof first === "string"
          ? first
          : (first as { text: string }).text;
      });
      expect(sqlTexts).toHaveLength(3);
      const [getSql, listSql, saveSql] = sqlTexts as [string, string, string];
      // get / list 是纯读取：整句 SQL 都不碰密文列。
      expect(getSql).not.toContain("account_number_ciphertext");
      expect(listSql).not.toContain("account_number_ciphertext");
      // save 要写密文列（INSERT / on conflict set 里有它），但 returning
      // 不许把密文取回来：只比对 returning 之后的投影。
      const returningAt = saveSql.toLowerCase().indexOf("returning");
      expect(returningAt).toBeGreaterThan(-1);
      expect(saveSql.slice(returningAt)).not.toContain(
        "account_number_ciphertext",
      );
    } finally {
      query.mockRestore();
    }
  });

  it("listWorkerBankAccountsForPayout 查库次数是常数（1 次），不随账户数增长", async () => {
    const at = new Date("2026-12-14T08:00:00.000Z");
    for (let i = 1; i <= 2; i++) {
      const worker = await repo.createUser({
        phone: `+6421999134${i}`,
        role: "worker",
      });
      await repo.saveWorkerBankAccount(
        {
          userId: worker.id,
          accountName: `Worker ${i}`,
          accountNumber: `12-3456-765436${i}-000`,
        },
        at,
      );
    }
    const query = vi.spyOn(pool, "query");
    try {
      expect(await repo.listWorkerBankAccountsForPayout()).toHaveLength(2);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });

  it("换一把密钥读取：listWorkerBankAccountsForPayout 抛解密失败的固定文案，不带账号、户名、密文，也不挂 cause", async () => {
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", PRODUCTION_BANK_ACCOUNT_KEYS);
    const worker = await repo.createUser({
      phone: "+64219991351",
      role: "worker",
    });
    const secretAccount = "12-3456-7654367-000";
    const secretName = "Secret Holder";
    await repo.saveWorkerBankAccount(
      { userId: worker.id, accountName: secretName, accountNumber: secretAccount },
      new Date("2026-12-14T08:00:00.000Z"),
    );
    const stored = await pool.query<{
      account_number_ciphertext: string | null;
    }>(
      "SELECT account_number_ciphertext FROM worker_bank_accounts WHERE user_id = $1",
      [worker.id],
    );
    const ciphertext = stored.rows[0]?.account_number_ciphertext ?? "";

    // 同一个版本号、换一把密钥：密文解不开。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", testBankAccountKey(1, 0x22));
    const caught = await repo.listWorkerBankAccountsForPayout().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error;
    expect(error.message).toBe(
      "银行账号解密失败：密钥不对、密文被篡改，或不属于这个 Worker",
    );
    expect(error.cause).toBeUndefined();
    for (const text of [String(error), error.message, error.stack ?? ""]) {
      expect(text).not.toContain(secretAccount);
      expect(text).not.toContain("Secret");
      expect(text).not.toContain("Holder");
      expect(text).not.toContain(ciphertext);
    }

    // 换回原来的密钥就能读：只是解密失败，行没有被改动。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", PRODUCTION_BANK_ACCOUNT_KEYS);
    expect(await repo.listWorkerBankAccountsForPayout()).toEqual([
      {
        userId: worker.id,
        accountName: secretName,
        accountNumber: secretAccount,
        updatedAt: new Date("2026-12-14T08:00:00.000Z"),
      },
    ]);
  });
});

// 银行账号密钥轮换 CLI 的连库用例（#1645 建，#1669 / #1762 先后去掉
// worker_bank_accounts 与 payout_lines 的回填）：连测试库的用例只能放在
// 本文件（#129），纯函数 planBankAccountRow 的用例留在
// reencrypt-bank-accounts.test.ts。
describePg("reencryptBankAccounts（银行账号密钥轮换）", () => {
  // 密钥值一眼能认出是哪一把（0x11 重复 32 次的 base64）。
  const KEYS_V1 = testBankAccountKey(1, 0x11);
  const KEYS_V2_FIRST = `${testBankAccountKey(2, 0x22)},${KEYS_V1}`;
  const KEYS_V2_FIRST_WITH_OTHER_V1 = `${testBankAccountKey(2, 0x22)},${testBankAccountKey(1, 0x33)}`;

  const ACCOUNT_A = "12-3456-7654367-000";
  const ACCOUNT_B = "03-0502-0123456-031";
  const ACCOUNT_C = "06-0901-0234567-004";

  // 轮换路径上会遇到的加解密固定文案（加解密模块的 message，不带账号）。
  const MALFORMED_CIPHERTEXT = "银行账号解密失败：密文格式不对";
  const UNKNOWN_KEY_VERSION = "银行账号解密失败：密文用的密钥版本没有配置";
  const AUTH_FAILED =
    "银行账号解密失败：密钥不对、密文被篡改，或不属于这个 Worker";


  /** 游标用例里各 Worker 的原账号（按 user_id）。 */
  function rowPlainOf(userId: string): string {
    switch (userId) {
      case "cursor-a-good":
        return ACCOUNT_A;
      case "cursor-c-rot":
        return ACCOUNT_B;
      case "cursor-e-good":
        return ACCOUNT_C;
      default:
        throw new Error(`unexpected user ${userId}`);
    }
  }

  let pool: Pool;
  let phoneSeq = 0;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
    // 每个用例自己 stub 密钥（换密钥的用例再覆盖），不依赖宿主机 .env。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V1);
  });

  // 下面换了加密密钥的用例靠它恢复：密钥配置漏到别的用例里，别的用例会
  // 用错误的密钥加解密。
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await pool.end();
  });

  /** 建一个 Worker 用户，手机号用例内递增保证唯一。 */
  async function insertUser(userId: string): Promise<void> {
    phoneSeq += 1;
    await pool.query(
      "INSERT INTO users (id, phone, role, created_at) VALUES ($1, $2, 'worker', now())",
      [userId, `+64219997${String(1000 + phoneSeq)}`],
    );
  }

  /**
   * 直接写一行 worker_bank_accounts。明文列已在 0063 删除（#1669），密文
   * 和掩码都必填；密文不是当前版本的行就是轮换候选，掩码传任意非空值。
   */
  async function insertBankRow(
    userId: string,
    ciphertext: string,
    masked: string,
  ): Promise<void> {
    await insertUser(userId);
    await pool.query(
      `INSERT INTO worker_bank_accounts
        (user_id, account_name, account_number_ciphertext, account_number_masked, updated_at)
       VALUES ($1, 'A Ngata', $2, $3, '2026-12-14T08:00:00.000Z')`,
      [userId, ciphertext, masked],
    );
  }

  async function readBankRow(userId: string): Promise<{
    account_number_ciphertext: string;
    account_number_masked: string;
  }> {
    const result = await pool.query<{
      account_number_ciphertext: string;
      account_number_masked: string;
    }>(
      "SELECT account_number_ciphertext, account_number_masked FROM worker_bank_accounts WHERE user_id = $1",
      [userId],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`expected one worker_bank_accounts row for ${userId}`);
    return row;
  }

  async function readAllRows(): Promise<
    Array<{
      user_id: string;
      account_number_ciphertext: string;
      account_number_masked: string;
    }>
  > {
    const result = await pool.query<{
      user_id: string;
      account_number_ciphertext: string;
      account_number_masked: string;
    }>(
      "SELECT user_id, account_number_ciphertext, account_number_masked FROM worker_bank_accounts ORDER BY user_id",
    );
    return result.rows;
  }

  it("密文版本不是当前版本：先解密密文再用当前密钥重新加密，前缀变成新版本", async () => {
    const legacyCiphertext = encryptBankAccountNumber(
      "reencrypt-rotate-1",
      ACCOUNT_A,
    );
    expect(legacyCiphertext).toMatch(/^v1:/);
    await insertBankRow("reencrypt-rotate-1", legacyCiphertext, maskNzBankAccount(ACCOUNT_A));

    // 新密钥放第一项，旧密钥留在后面（轮换配置）。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
    const result = await reencryptBankAccounts(pool);
    expect(result).toEqual({
      bankAccounts: { rotated: 1, failed: [] },
      payoutLines: { rotated: 0, failed: [] },
      identityVerifications: { rotated: 0, failed: [] },
    });

    const row = await readBankRow("reencrypt-rotate-1");
    expect(row.account_number_ciphertext).toMatch(/^v2:/);
    // 随机 iv：确实是重新加密，不是原密文。
    expect(row.account_number_ciphertext).not.toBe(legacyCiphertext);
    expect(
      decryptBankAccountNumber(
        "reencrypt-rotate-1",
        row.account_number_ciphertext,
      ),
    ).toBe(ACCOUNT_A);
    // 掩码跟着密文一起换，按解出来的明文重算。
    expect(row.account_number_masked).toBe(maskNzBankAccount(ACCOUNT_A));
  });

  it("轮换后全表掩码列都是 maskNzBankAccount(解密明文) 的结果（逐行比对，旧行的旧掩码被重写）", async () => {
    // 三行都是 v1 密文；掩码故意写成错值：轮换要按解密明文重算掩码覆盖它。
    const staleMasked = "00-0000-0000000-000";
    await insertBankRow(
      "reencrypt-mask-1",
      encryptBankAccountNumber("reencrypt-mask-1", ACCOUNT_A),
      staleMasked,
    );
    await insertBankRow(
      "reencrypt-mask-2",
      encryptBankAccountNumber("reencrypt-mask-2", ACCOUNT_B),
      staleMasked,
    );
    await insertBankRow(
      "reencrypt-mask-3",
      encryptBankAccountNumber("reencrypt-mask-3", ACCOUNT_C),
      staleMasked,
    );

    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
    const result = await reencryptBankAccounts(pool);
    expect(result).toEqual({
      bankAccounts: { rotated: 3, failed: [] },
      payoutLines: { rotated: 0, failed: [] },
      identityVerifications: { rotated: 0, failed: [] },
    });

    const rows = await readAllRows();
    expect(rows).toHaveLength(3);
    const plainByUser = new Map([
      ["reencrypt-mask-1", ACCOUNT_A],
      ["reencrypt-mask-2", ACCOUNT_B],
      ["reencrypt-mask-3", ACCOUNT_C],
    ]);
    for (const row of rows) {
      const plaintext = plainByUser.get(row.user_id) as string;
      expect(
        decryptBankAccountNumber(row.user_id, row.account_number_ciphertext),
      ).toBe(plaintext);
      expect(row.account_number_masked).toBe(maskNzBankAccount(plaintext));
      // 掩码列打点格式：银行 2 位明文 + 全打点的支行 / 账号 + 后缀末 2 位。
      expect(row.account_number_masked).toMatch(
        /^[0-9]{2}-•{4}-•{5}[0-9]{2}-[0-9]{2}$/,
      );
      expect(row.account_number_masked).not.toBe(staleMasked);
    }
  });

  it("前缀按版本号整段匹配：当前版本 1 时 v10 的密文照样轮换（v1 不会误匹配 v10）", async () => {
    const KEY_V10 = testBankAccountKey(10, 0x44);
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", `${KEY_V10},${KEYS_V1}`);
    const v10Ciphertext = encryptBankAccountNumber(
      "reencrypt-v10-1",
      ACCOUNT_A,
    );
    expect(v10Ciphertext.startsWith("v10:")).toBe(true);
    await insertBankRow("reencrypt-v10-1", v10Ciphertext, maskNzBankAccount(ACCOUNT_A));

    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", `${KEYS_V1},${KEY_V10}`);
    const result = await reencryptBankAccounts(pool);
    expect(result).toEqual({
      bankAccounts: { rotated: 1, failed: [] },
      payoutLines: { rotated: 0, failed: [] },
      identityVerifications: { rotated: 0, failed: [] },
    });

    const row = await readBankRow("reencrypt-v10-1");
    expect(row.account_number_ciphertext.startsWith("v1:")).toBe(true);
    expect(
      decryptBankAccountNumber(
        "reencrypt-v10-1",
        row.account_number_ciphertext,
      ),
    ).toBe(ACCOUNT_A);
  });

  it("锁行后重新判断：Web 端并发写入了当前版本密文，脚本等锁后跳过这一行、不覆盖", async () => {
    // 候选行：v1 密文（当前版本是 2，本来要被轮换）。先用 beforeEach 的
    // KEYS_V1 加密再切到 V2 在前——反过来生成的就是 v2 密文，进不了候选
    // 查询，脚本不等锁，用例对「锁后重判」恒绿（#1669 验收补充）。
    const staleCiphertext = encryptBankAccountNumber(
      "reencrypt-race-1",
      ACCOUNT_A,
    );
    expect(staleCiphertext.startsWith("v1:")).toBe(true);
    await insertBankRow("reencrypt-race-1", staleCiphertext, maskNzBankAccount(ACCOUNT_A));
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
    const webCiphertext = encryptBankAccountNumber(
      "reencrypt-race-1",
      ACCOUNT_B,
    );
    const web = await pool.connect();
    try {
      // 模拟 Web 端保存：先锁住这一行并写入当前版本密文，暂不提交。
      await web.query("BEGIN");
      await web.query(
        "SELECT 1 FROM worker_bank_accounts WHERE user_id = $1 FOR UPDATE",
        ["reencrypt-race-1"],
      );
      await web.query(
        "UPDATE worker_bank_accounts SET account_number_ciphertext = $2, account_number_masked = $3 WHERE user_id = $1",
        [
          "reencrypt-race-1",
          webCiphertext,
          maskNzBankAccount(ACCOUNT_B),
        ],
      );
      // 脚本此时取到的候选里还有这一行（未提交的写入对它不可见），处理时
      // 卡在行锁上。
      const webPid = (
        await web.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      ).rows[0].pid;
      const running = reencryptBankAccounts(pool);
      // 确认脚本真的卡在这一行的锁上再提交（不靠固定等待）：候选行不对
      // 时脚本不会等锁，这里超时变红。
      await vi.waitFor(
        async () => {
          const { rows } = await pool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database()
               AND pid <> $1
               AND wait_event_type = 'Lock'`,
            [webPid],
          );
          expect(rows[0].n).toBe(1);
        },
        { timeout: 5_000 },
      );
      await web.query("COMMIT");

      const result = await running;
      expect(result).toEqual({
        bankAccounts: { rotated: 0, failed: [] },
        payoutLines: { rotated: 0, failed: [] },
        identityVerifications: { rotated: 0, failed: [] },
      });
    } finally {
      web.release();
    }
    const row = await readBankRow("reencrypt-race-1");
    expect(row.account_number_ciphertext).toBe(webCiphertext);
    expect(row.account_number_masked).toBe(maskNzBankAccount(ACCOUNT_B));
  });

  it("重复执行幂等：第二次两个计数都是 0，行不再被改写", async () => {
    await insertBankRow(
      "reencrypt-idem-1",
      encryptBankAccountNumber("reencrypt-idem-1", ACCOUNT_A),
      maskNzBankAccount(ACCOUNT_A),
    );

    // 旧版本密文在轮换配置下被换写成当前版本（密文、掩码都换）。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
    const first = await reencryptBankAccounts(pool);
    expect(first).toEqual({
      bankAccounts: { rotated: 1, failed: [] },
      payoutLines: { rotated: 0, failed: [] },
      identityVerifications: { rotated: 0, failed: [] },
    });
    const afterFirst = await readBankRow("reencrypt-idem-1");

    const second = await reencryptBankAccounts(pool);
    expect(second).toEqual({
      bankAccounts: { rotated: 0, failed: [] },
      payoutLines: { rotated: 0, failed: [] },
      identityVerifications: { rotated: 0, failed: [] },
    });
    expect(await readBankRow("reencrypt-idem-1")).toEqual(afterFirst);
  });

  it("已是当前版本的行跳过：不重新加密，掩码列也不重写", async () => {
    const ciphertext = encryptBankAccountNumber(
      "reencrypt-skip-1",
      ACCOUNT_A,
    );
    const masked = maskNzBankAccount(ACCOUNT_A);
    await insertBankRow("reencrypt-skip-1", ciphertext, masked);

    const result = await reencryptBankAccounts(pool);
    expect(result).toEqual({
      bankAccounts: { rotated: 0, failed: [] },
      payoutLines: { rotated: 0, failed: [] },
      identityVerifications: { rotated: 0, failed: [] },
    });

    expect(await readBankRow("reencrypt-skip-1")).toEqual({
      account_number_ciphertext: ciphertext,
      account_number_masked: masked,
    });
  });

  it("处理失败的行计入 failed（不打账号、不回填明文）：其余行照常轮换，console 输出只有计数和固定文案", async () => {
    // 密文格式不对（v0 不是合法版本号）→ 轮换路径上解密抛固定文案。
    await insertBankRow("reencrypt-bad-ct", "v0:not-a-ciphertext", maskNzBankAccount(ACCOUNT_A));
    // 对照行：v1 密文，正常轮换。
    await insertBankRow(
      "reencrypt-good-1",
      encryptBankAccountNumber("reencrypt-good-1", ACCOUNT_A),
      maskNzBankAccount(ACCOUNT_A),
    );
    // 轮换配置：v1 密文不是当前版本，好行要轮换、坏行走 failed。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);

    // 走默认参数（console.log / console.error），按完整调用参数断言。
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    let result: Awaited<ReturnType<typeof reencryptBankAccounts>>;
    let logCalls: Array<Array<string>>;
    let errorCalls: Array<Array<string>>;
    try {
      result = await reencryptBankAccounts(pool);
      // mockRestore 会清掉 mock.calls，先在这里取。
      logCalls = log.mock.calls;
      errorCalls = errorLog.mock.calls;
    } finally {
      log.mockRestore();
      errorLog.mockRestore();
    }
    expect(result).toEqual({
      bankAccounts: { rotated: 1, failed: ["reencrypt-bad-ct"] },
      payoutLines: { rotated: 0, failed: [] },
      identityVerifications: { rotated: 0, failed: [] },
    });

    // 失败行不动：密文、掩码都原样。
    expect(await readBankRow("reencrypt-bad-ct")).toEqual({
      account_number_ciphertext: "v0:not-a-ciphertext",
      account_number_masked: maskNzBankAccount(ACCOUNT_A),
    });
    expect((await readBankRow("reencrypt-good-1")).account_number_masked).toBe(
      maskNzBankAccount(ACCOUNT_A),
    );

    // 固定文案逐条比对：失败的行只打 userId 和文案，不打账号、密文。
    expect(errorCalls).toEqual([
      [`reencrypt-bad-ct：${MALFORMED_CIPHERTEXT}`],
    ]);
    expect(logCalls).toEqual([
      ["worker_bank_accounts：已轮换 1 行，失败 1 行"],
      ["payout_lines：已轮换 0 行，失败 0 行"],
      ["worker_identity_verifications：已轮换 0 行，失败 0 行"],
    ]);
  });

  it("密文格式不对、密钥版本没配置、解密失败都计入 failed：其余行照常处理，log / error 完整参数里没有账号、密文、密钥", async () => {
    // 密文格式不对（v0 不是合法版本号）。
    await insertBankRow("reencrypt-f-malformed", "v0:not-a-ciphertext", maskNzBankAccount(ACCOUNT_A));
    // 密钥版本没配置：真密文改前缀成 v99。
    const v99Ciphertext = encryptBankAccountNumber(
      "reencrypt-f-unknown",
      ACCOUNT_B,
    ).replace(/^v1:/, "v99:");
    await insertBankRow("reencrypt-f-unknown", v99Ciphertext, maskNzBankAccount(ACCOUNT_B));
    // 解密失败：v1 密文是用另一把密钥加密的（轮换后旧密钥丢了、配了错的）。
    const wrongKeyCiphertext = await (async () => {
      vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V1);
      return encryptBankAccountNumber("reencrypt-f-auth", ACCOUNT_C);
    })();
    await insertBankRow("reencrypt-f-auth", wrongKeyCiphertext, maskNzBankAccount(ACCOUNT_C));
    // 对照行：v1 密文、密钥与配置里的 v1（0x33）一致，轮换成功。
    const goodCiphertext = await (async () => {
      vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", testBankAccountKey(1, 0x33));
      return encryptBankAccountNumber("reencrypt-rot-ok-1", ACCOUNT_A);
    })();
    await insertBankRow("reencrypt-rot-ok-1", goodCiphertext, maskNzBankAccount(ACCOUNT_A));

    // 运行时的配置：v2 是当前加密密钥，v1 留 0x33 那把只用于解密。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST_WITH_OTHER_V1);

    const log = vi.fn<(line: string) => void>();
    const errorLog = vi.fn<(line: string) => void>();
    const result = await reencryptBankAccounts(
      pool,
      log,
      errorLog,
      500,
    );
    // 处理顺序按 user_id：f-auth < f-malformed < f-unknown < rot-ok-1。
    expect(result).toEqual({
      bankAccounts: {
        rotated: 1,
        failed: [
          "reencrypt-f-auth",
          "reencrypt-f-malformed",
          "reencrypt-f-unknown",
        ],
      },
      payoutLines: { rotated: 0, failed: [] },
      identityVerifications: { rotated: 0, failed: [] },
    });

    // 固定文案与调用次数逐条比对：日志只报轮换数和失败数（#1669）。
    expect(errorLog.mock.calls).toEqual([
      [`reencrypt-f-auth：${AUTH_FAILED}`],
      [`reencrypt-f-malformed：${MALFORMED_CIPHERTEXT}`],
      [`reencrypt-f-unknown：${UNKNOWN_KEY_VERSION}`],
    ]);
    expect(log.mock.calls).toEqual([
      ["worker_bank_accounts：已轮换 1 行，失败 3 行"],
      ["payout_lines：已轮换 0 行，失败 0 行"],
      ["worker_identity_verifications：已轮换 0 行，失败 0 行"],
    ]);

    // 完整参数里没有账号、密文片段、密钥材料（console.log / console.error
    // 都要查：pg / 加解密的报错都可能从这里带出敏感值）。
    const keyMaterial = Buffer.alloc(32, 0x22).toString("base64");
    const secrets = [
      ACCOUNT_A,
      ACCOUNT_B,
      ACCOUNT_C,
      wrongKeyCiphertext,
      goodCiphertext,
      v99Ciphertext,
      keyMaterial,
    ];
    for (const call of [...log.mock.calls, ...errorLog.mock.calls]) {
      for (const arg of call) {
        for (const secret of secrets) {
          expect(arg).not.toContain(secret);
        }
      }
    }

    // 失败行不动（密文、掩码原样），对照行重新加密成 v2、掩码按明文重算。
    expect(await readBankRow("reencrypt-f-malformed")).toEqual({
      account_number_ciphertext: "v0:not-a-ciphertext",
      account_number_masked: maskNzBankAccount(ACCOUNT_A),
    });
    expect(await readBankRow("reencrypt-f-unknown")).toEqual({
      account_number_ciphertext: v99Ciphertext,
      account_number_masked: maskNzBankAccount(ACCOUNT_B),
    });
    expect(await readBankRow("reencrypt-f-auth")).toEqual({
      account_number_ciphertext: wrongKeyCiphertext,
      account_number_masked: maskNzBankAccount(ACCOUNT_C),
    });
    const rotatedRow = await readBankRow("reencrypt-rot-ok-1");
    expect(
      decryptBankAccountNumber(
        "reencrypt-rot-ok-1",
        rotatedRow.account_number_ciphertext,
      ),
    ).toBe(ACCOUNT_A);
    expect(rotatedRow.account_number_masked).toBe(maskNzBankAccount(ACCOUNT_A));
  });

  it("批大小小于行数：游标推进正确，失败行不会造成死循环", async () => {
    await insertBankRow(
      "cursor-a-good",
      encryptBankAccountNumber("cursor-a-good", ACCOUNT_A),
      maskNzBankAccount(ACCOUNT_A),
    );
    await insertBankRow("cursor-b-bad-ct", "v0:not-a-ciphertext", maskNzBankAccount(ACCOUNT_B));
    const v1Ciphertext = encryptBankAccountNumber("cursor-c-rot", ACCOUNT_B);
    await insertBankRow("cursor-c-rot", v1Ciphertext, maskNzBankAccount(ACCOUNT_B));
    const v99Ciphertext = encryptBankAccountNumber("cursor-d-bad-ct", ACCOUNT_C).replace(/^v1:/, "v99:");
    await insertBankRow("cursor-d-bad-ct", v99Ciphertext, maskNzBankAccount(ACCOUNT_C));
    await insertBankRow(
      "cursor-e-good",
      encryptBankAccountNumber("cursor-e-good", ACCOUNT_C),
      maskNzBankAccount(ACCOUNT_C),
    );

    // 批大小 2：5 行分 3 批，失败行（b、d）也占批次，靠游标推进过去。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
    const result = await reencryptBankAccounts(pool, console.log, console.error, 2);
    expect(result).toEqual({
      bankAccounts: {
        rotated: 3,
        failed: ["cursor-b-bad-ct", "cursor-d-bad-ct"],
      },
      payoutLines: { rotated: 0, failed: [] },
      identityVerifications: { rotated: 0, failed: [] },
    });

    const rows = await readAllRows();
    expect(rows).toHaveLength(5);
    const byUser = new Map(rows.map((row) => [row.user_id, row]));
    // 成功的三行都换成当前版本密文、掩码按解密明文重算。
    for (const userId of ["cursor-a-good", "cursor-c-rot", "cursor-e-good"]) {
      const row = byUser.get(userId);
      expect(row?.account_number_ciphertext).toMatch(/^v2:/);
      expect(
        decryptBankAccountNumber(
          userId,
          row?.account_number_ciphertext as string,
        ),
      ).toBe(rowPlainOf(userId));
      expect(row?.account_number_masked).toBe(
        maskNzBankAccount(rowPlainOf(userId)),
      );
    }
    // 失败的两行原样。
    expect(byUser.get("cursor-b-bad-ct")).toEqual({
      user_id: "cursor-b-bad-ct",
      account_number_ciphertext: "v0:not-a-ciphertext",
      account_number_masked: maskNzBankAccount(ACCOUNT_B),
    });
    expect(byUser.get("cursor-d-bad-ct")).toEqual({
      user_id: "cursor-d-bad-ct",
      account_number_masked: maskNzBankAccount(ACCOUNT_C),
      account_number_ciphertext: v99Ciphertext,
    });
  });
});


// payout_lines 的轮换连库用例（#1721）：明文列已在迁移 0067 删除（#1762），
// 脚本只处理密文列，掩码列不动；回填用例随明文列一起删除。
describePg("reencryptBankAccounts 的 payout_lines（密钥轮换，#1721；#1762 起无回填）", () => {
  const KEYS_V1 = testBankAccountKey(1, 0x11);
  const KEYS_V2_FIRST = `${testBankAccountKey(2, 0x22)},${KEYS_V1}`;

  const ACCOUNT_A = "12-3456-7654367-000";
  const ACCOUNT_B = "03-0502-0123456-031";

  let pool: Pool;
  let phoneSeq = 0;
  let payoutSeq = 0;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V1);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await pool.end();
  });

  async function insertWorker(userId: string): Promise<void> {
    phoneSeq += 1;
    await pool.query(
      "INSERT INTO users (id, phone, role, created_at) VALUES ($1, $2, 'worker', now())",
      [userId, `+64219887${String(1000 + phoneSeq)}`],
    );
  }

  /**
   * 建 Worker、批次与一行 payout_lines（裸 SQL：块里没有走 core 建批的
   * helper）。id 用有序的固定串：游标按 id 字符串推进，批大小用例靠它
   * 断言顺序。明文列已删（迁移 0067）：密文与掩码必写，不传时按当前
   * 密钥（beforeEach 的 KEYS_V1）现算。
   */
  async function insertLine(
    lineId: string,
    userId: string,
    accountNumber: string,
    options: { ciphertext?: string; masked?: string } = {},
  ): Promise<void> {
    await insertWorker(userId);
    payoutSeq += 1;
    const payoutId = `payout-${payoutSeq}`;
    await pool.query(
      "INSERT INTO payouts (id, at, operator_id, lines) VALUES ($1, now(), $2, '[]'::jsonb)",
      [payoutId, userId],
    );
    await pool.query(
      `INSERT INTO payout_lines
        (id, payout_id, line_no, worker_id, amount, status, account_name,
         account_number_ciphertext, account_number_masked, payable_entry_ids)
       VALUES ($1, $2, 1, $3, 100, 'paid', 'A Ngata', $4, $5, '[]'::jsonb)`,
      [
        lineId,
        payoutId,
        userId,
        options.ciphertext ?? encryptBankAccountNumber(userId, accountNumber),
        options.masked ?? maskNzBankAccount(accountNumber),
      ],
    );
  }

  async function readLine(lineId: string): Promise<{
    account_number_ciphertext: string;
    account_number_masked: string;
  }> {
    const result = await pool.query<{
      account_number_ciphertext: string;
      account_number_masked: string;
    }>(
      `SELECT account_number_ciphertext, account_number_masked
       FROM payout_lines WHERE id = $1`,
      [lineId],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`expected one payout_lines row for ${lineId}`);
    return row;
  }

  it("payout_lines 已没有明文列 account_number，密文与掩码列 NOT NULL；新建的批次行只有密文和掩码（#1762）", async () => {
    // information_schema：明文列不存在、两列 NOT NULL（写法照
    // worker_bank_accounts 的 0063 列断言）。
    const columns = await pool.query<{
      column_name: string;
      is_nullable: string;
    }>(
      `SELECT column_name, is_nullable FROM information_schema.columns
       WHERE table_name = 'payout_lines' ORDER BY column_name`,
    );
    const names = columns.rows.map((row) => row.column_name);
    expect(names).not.toContain("account_number");
    expect(names).toEqual(
      expect.arrayContaining([
        "account_name",
        "account_number_ciphertext",
        "account_number_masked",
      ]),
    );
    const nullable = new Map(
      columns.rows.map((row) => [row.column_name, row.is_nullable]),
    );
    expect(nullable.get("account_number_ciphertext")).toBe("NO");
    expect(nullable.get("account_number_masked")).toBe("NO");

    // 新建的批次行（走仓库层建批）：密文解得回建批时的账号、密文里不含
    // 账号的数字片段、掩码是掩码函数的值。
    const repo = new PostgresRepository(pool);
    const worker = await repo.createUser({
      phone: "+642198879991",
      role: "worker",
    });
    const { lines } = await repo.savePayoutWithLines(
      { at: new Date("2026-12-16T08:00:00.000Z"), operatorId: "operator-1" },
      [
        {
          workerId: worker.id,
          amount: 12_345,
          recovered: 0,
          accountName: "A Ngata",
          accountNumber: ACCOUNT_A,
          payableEntryIds: ["entry-1"],
        },
      ],
      [],
    );
    expect(lines).toHaveLength(1);
    const row = await readLine(lines[0]!.id);
    expect(
      decryptBankAccountNumber(worker.id, row.account_number_ciphertext),
    ).toBe(ACCOUNT_A);
    expect(row.account_number_masked).toBe(maskNzBankAccount(ACCOUNT_A));
    for (const fragment of digitFragmentsOf(ACCOUNT_A)) {
      expect(row.account_number_ciphertext).not.toContain(fragment);
    }
  });

  it("轮换：旧版本密文用当前密钥重新加密，掩码不变，解密结果一致", async () => {
    // beforeEach 的 KEYS_V1 下加密出 v1 密文，再切到 v2 在前的轮换配置。
    const legacyCiphertext = encryptBankAccountNumber(
      "pl-worker-rot",
      ACCOUNT_B,
    );
    expect(legacyCiphertext).toMatch(/^v1:/);
    // 掩码故意写成错值：轮换只写密文列，掩码要保持原样不被重算覆盖。
    await insertLine("pl-rot-1", "pl-worker-rot", ACCOUNT_B, {
      ciphertext: legacyCiphertext,
      masked: "00-0000-0000000-000",
    });

    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
    const result = await reencryptBankAccounts(pool);
    expect(result).toEqual({
      bankAccounts: { rotated: 0, failed: [] },
      payoutLines: { rotated: 1, failed: [] },
      identityVerifications: { rotated: 0, failed: [] },
    });

    const row = await readLine("pl-rot-1");
    expect(row.account_number_ciphertext).toMatch(/^v2:/);
    expect(row.account_number_ciphertext).not.toBe(legacyCiphertext);
    expect(
      decryptBankAccountNumber(
        "pl-worker-rot",
        row.account_number_ciphertext,
      ),
    ).toBe(ACCOUNT_B);
    // 掩码不变（与 worker_bank_accounts 的轮换不同，那里按明文重算）。
    expect(row.account_number_masked).toBe("00-0000-0000000-000");
  });

  it("锁行后重新判断：并发已写入当前版本密文，脚本等锁后跳过这一行、不覆盖（#1721 验收补充）", async () => {
    // 候选行：密文是旧版本（本来要轮换）。另一个连接先锁住这一行、写入
    // 当前版本密文，暂不提交；脚本取到候选后卡在行锁上，提交后锁行重判
    // 应当跳过。去掉重判时会拿过期的结论继续处理，这里变红。
    await insertLine("pl-race-1", "pl-worker-race", ACCOUNT_A, {
      ciphertext: encryptBankAccountNumber("pl-worker-race", ACCOUNT_A).replace(
        /^v1:/,
        "v0:",
      ),
      masked: maskNzBankAccount(ACCOUNT_A),
    });
    const otherCiphertext = encryptBankAccountNumber(
      "pl-worker-race",
      ACCOUNT_A,
    );
    const other = await pool.connect();
    try {
      await other.query("BEGIN");
      await other.query(
        "SELECT 1 FROM payout_lines WHERE id = $1 FOR UPDATE",
        ["pl-race-1"],
      );
      await other.query(
        `UPDATE payout_lines
         SET account_number_ciphertext = $2, account_number_masked = $3
         WHERE id = $1`,
        ["pl-race-1", otherCiphertext, maskNzBankAccount(ACCOUNT_A)],
      );
      const otherPid = (
        await other.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      ).rows[0].pid;
      const running = reencryptBankAccounts(pool);
      // 确认脚本真的卡在这一行的锁上再提交（不靠固定等待）。
      await vi.waitFor(
        async () => {
          const { rows } = await pool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database()
               AND pid <> $1
               AND wait_event_type = 'Lock'`,
            [otherPid],
          );
          expect(rows[0].n).toBe(1);
        },
        { timeout: 5_000 },
      );
      await other.query("COMMIT");

      const result = await running;
      expect(result).toEqual({
        bankAccounts: { rotated: 0, failed: [] },
        payoutLines: { rotated: 0, failed: [] },
        identityVerifications: { rotated: 0, failed: [] },
      });
    } finally {
      other.release();
    }
    const row = await readLine("pl-race-1");
    expect(row.account_number_ciphertext).toBe(otherCiphertext);
    expect(row.account_number_masked).toBe(maskNzBankAccount(ACCOUNT_A));
  });

  it("轮换失败（密文解不开）计入 failed 写行 id、整行不动，日志不含账号；失败行在批中间时游标照常推进（#1721 验收补充）", async () => {
    // 轮换以密文为准：SELECT 不读别的列作回填来源，解不开就按行计入
    // failed。失败行放在批大小 2 的第 2 行：游标若停在批首或用 >=，
    // 失败行会被处理两次。
    await insertLine("pl-f-a", "pl-wf-a", ACCOUNT_A);
    // AAD 用了别人的 worker_id：v1 前缀合法，但在本行 worker_id 下解不开。
    const wrongAadCiphertext = encryptBankAccountNumber(
      "pl-wf-other",
      ACCOUNT_B,
    );
    await insertLine("pl-f-b", "pl-wf-b", ACCOUNT_B, {
      ciphertext: wrongAadCiphertext,
      masked: maskNzBankAccount(ACCOUNT_B),
    });
    const legacyCiphertext = encryptBankAccountNumber("pl-wf-c", ACCOUNT_A);
    await insertLine("pl-f-c", "pl-wf-c", ACCOUNT_A, {
      ciphertext: legacyCiphertext,
      masked: maskNzBankAccount(ACCOUNT_A),
    });
    await insertLine("pl-f-d", "pl-wf-d", ACCOUNT_B);
    const failedBefore = await readLine("pl-f-b");

    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
    const log = vi.fn<(line: string) => void>();
    const errors: string[] = [];
    const result = await reencryptBankAccounts(
      pool,
      log,
      (line) => errors.push(line),
      2,
    );
    expect(result).toEqual({
      bankAccounts: { rotated: 0, failed: [] },
      payoutLines: { rotated: 3, failed: ["pl-f-b"] },
      identityVerifications: { rotated: 0, failed: [] },
    });
    expect(await readLine("pl-f-b")).toEqual(failedBefore);
    expect(errors).toHaveLength(1);
    expect(errors[0].startsWith("pl-f-b：")).toBe(true);
    expect(errors[0]).not.toContain("pl-wf-b");
    expect(errors[0]).not.toContain(ACCOUNT_B.replaceAll("-", ""));
    expect(errors[0]).not.toContain(ACCOUNT_B);
    // 汇总日志是新文案（无「回填」），完整比对；参数里没有账号。
    expect(log.mock.calls).toEqual([
      ["worker_bank_accounts：已轮换 0 行，失败 0 行"],
      ["payout_lines：已轮换 3 行，失败 1 行"],
      ["worker_identity_verifications：已轮换 0 行，失败 0 行"],
    ]);
    for (const call of log.mock.calls) {
      for (const arg of call) {
        expect(arg).not.toContain(ACCOUNT_A);
        expect(arg).not.toContain(ACCOUNT_B);
      }
    }
    // 轮换成功的行掩码不变（保持插入时的值）。
    expect((await readLine("pl-f-c")).account_number_masked).toBe(
      maskNzBankAccount(ACCOUNT_A),
    );
  });

  it("前缀按版本号整段匹配：当前版本 1 时 v10 的密文照样轮换（#1721 验收补充）", async () => {
    const KEY_V10 = testBankAccountKey(10, 0x44);
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", `${KEY_V10},${KEYS_V1}`);
    const v10Ciphertext = encryptBankAccountNumber("pl-worker-v10", ACCOUNT_A);
    expect(v10Ciphertext.startsWith("v10:")).toBe(true);
    await insertLine("pl-v10-1", "pl-worker-v10", ACCOUNT_A, {
      ciphertext: v10Ciphertext,
      masked: maskNzBankAccount(ACCOUNT_A),
    });

    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", `${KEYS_V1},${KEY_V10}`);
    const result = await reencryptBankAccounts(pool);
    expect(result).toEqual({
      bankAccounts: { rotated: 0, failed: [] },
      payoutLines: { rotated: 1, failed: [] },
      identityVerifications: { rotated: 0, failed: [] },
    });
    const row = await readLine("pl-v10-1");
    expect(row.account_number_ciphertext).toMatch(/^v1:/);
    expect(
      decryptBankAccountNumber(
        "pl-worker-v10",
        row.account_number_ciphertext,
      ),
    ).toBe(ACCOUNT_A);
  });

  it("批大小小于行数：游标推进正确，不死循环", async () => {
    await insertLine("pl-c-a", "pl-w-a", ACCOUNT_A);
    await insertLine("pl-c-b", "pl-w-b", ACCOUNT_B);
    const legacyCiphertext = encryptBankAccountNumber("pl-w-c", ACCOUNT_A);
    await insertLine("pl-c-c", "pl-w-c", ACCOUNT_A, {
      ciphertext: legacyCiphertext,
      masked: maskNzBankAccount(ACCOUNT_A),
    });
    await insertLine("pl-c-d", "pl-w-d", ACCOUNT_B);

    // 批大小 2：4 行分 2 批，按 id 顺序 a、b、c、d 全部轮换完。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
    const result = await reencryptBankAccounts(pool, console.log, console.error, 2);
    expect(result).toEqual({
      bankAccounts: { rotated: 0, failed: [] },
      payoutLines: { rotated: 4, failed: [] },
      identityVerifications: { rotated: 0, failed: [] },
    });

    // 四行都是当前版本密文；掩码除 c 行是插入时的原值外都按明文算。
    for (const [lineId, userId, plain] of [
      ["pl-c-a", "pl-w-a", ACCOUNT_A],
      ["pl-c-b", "pl-w-b", ACCOUNT_B],
      ["pl-c-c", "pl-w-c", ACCOUNT_A],
      ["pl-c-d", "pl-w-d", ACCOUNT_B],
    ] as const) {
      const row = await readLine(lineId);
      expect(row.account_number_ciphertext).toMatch(/^v2:/);
      expect(
        decryptBankAccountNumber(userId, row.account_number_ciphertext),
      ).toBe(plain);
      expect(row.account_number_masked).toBe(maskNzBankAccount(plain));
    }
  });
});

// worker_identity_verifications 两列密文（legal_name_enc / id_number_enc，
// #2591 建表）的轮换连库用例（#2609）：加密与银行账号同一套密钥与密文
// 格式、AAD 带字段域（#2608）。连测试库的用例只能放在本文件（#129），
// 纯函数 planBankAccountRow 的用例在 reencrypt-bank-accounts.test.ts。
describePg(
  "reencryptBankAccounts 的 worker_identity_verifications（密钥轮换，#2607）",
  () => {
    const KEYS_V1 = testBankAccountKey(1, 0x11);
    const KEYS_V2_FIRST = `${testBankAccountKey(2, 0x22)},${KEYS_V1}`;
    const KEYS_ONLY_V2 = testBankAccountKey(2, 0x22);

    const LEGAL_NAME = "Aroha Te Rangi";
    const ID_NUMBER = "DL123456";

    // 轮换路径上会遇到的加解密固定文案（敏感文本一族的 message，不带
    // 明文、密文）。
    const SENSITIVE_MALFORMED = "敏感文本解密失败：密文格式不对";
    const SENSITIVE_AUTH_FAILED =
      "敏感文本解密失败：密钥不对、密文被篡改，或不属于这个用户";

    let pool: Pool;
    let phoneSeq = 0;

    beforeAll(async () => {
      pool = new Pool({ connectionString: pgTestUrl() });
      await runMigrations(pool);
    });

    beforeEach(async () => {
      await truncateAll(pool);
      // 每个用例自己 stub 密钥（换密钥的用例再覆盖），不依赖宿主机 .env。
      vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V1);
    });

    // 换密钥的用例靠它恢复：密钥配置漏到别的用例里，别的用例会解不开。
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    afterAll(async () => {
      await pool.end();
    });

    async function insertWorker(userId: string): Promise<void> {
      phoneSeq += 1;
      await pool.query(
        "INSERT INTO users (id, phone, role, created_at) VALUES ($1, $2, 'worker', now())",
        [userId, `+64219886${String(1000 + phoneSeq)}`],
      );
    }

    /**
     * 裸 SQL 写一行 worker_identity_verifications：id 用有序的固定串
     * （游标按 id 字符串推进，批大小用例靠它断言顺序）。两列密文不传时
     * 按当前密钥（beforeEach 的 KEYS_V1）现算，显式传 null 写 NULL。
     * verified 行要满足 CHECK（verified 时两列都非空），单列或全空
     * 密文的行用 pending（CHECK 只管 verified）。
     */
    async function insertVerification(
      rowId: string,
      userId: string,
      options: {
        status?: "pending" | "verified";
        legalNameEnc?: string | null;
        idNumberEnc?: string | null;
      } = {},
    ): Promise<void> {
      await insertWorker(userId);
      const status = options.status ?? "verified";
      const legalNameEnc =
        options.legalNameEnc === undefined
          ? encryptSensitiveText("legalName", userId, LEGAL_NAME)
          : options.legalNameEnc;
      const idNumberEnc =
        options.idNumberEnc === undefined
          ? encryptSensitiveText("idNumber", userId, ID_NUMBER)
          : options.idNumberEnc;
      await pool.query(
        `INSERT INTO worker_identity_verifications
          (id, worker_id, document_type, expires_on, id_photo_ref, selfie_ref,
           status, submitted_at, legal_name_enc, id_number_enc)
         VALUES ($1, $2, 'nz_driver_licence', '2031-05-06', $3, $4, $5, now(), $6, $7)`,
        [
          rowId,
          userId,
          `identity/id-photo-${rowId}.jpg`,
          `identity/selfie-${rowId}.jpg`,
          status,
          legalNameEnc,
          idNumberEnc,
        ],
      );
    }

    async function readVerification(rowId: string): Promise<{
      worker_id: string;
      legal_name_enc: string | null;
      id_number_enc: string | null;
    }> {
      const result = await pool.query<{
        worker_id: string;
        legal_name_enc: string | null;
        id_number_enc: string | null;
      }>(
        `SELECT worker_id, legal_name_enc, id_number_enc
         FROM worker_identity_verifications WHERE id = $1`,
        [rowId],
      );
      const row = result.rows[0];
      if (!row) {
        throw new Error(
          `expected one worker_identity_verifications row for ${rowId}`,
        );
      }
      return row;
    }

    it("密文版本不是当前版本：两列都用当前密钥重新加密，只留新密钥也能解回原文，前缀变成新版本", async () => {
      await insertVerification("iv-rot-1", "ivw-rot-1");
      const before = await readVerification("iv-rot-1");
      expect(before.legal_name_enc).toMatch(/^v1:/);
      expect(before.id_number_enc).toMatch(/^v1:/);

      // 新密钥放第一项，旧密钥留在后面（轮换配置）。
      vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
      const result = await reencryptBankAccounts(pool);
      expect(result).toEqual({
        bankAccounts: { rotated: 0, failed: [] },
        payoutLines: { rotated: 0, failed: [] },
        identityVerifications: { rotated: 1, failed: [] },
      });

      const row = await readVerification("iv-rot-1");
      expect(row.legal_name_enc).toMatch(/^v2:/);
      expect(row.id_number_enc).toMatch(/^v2:/);
      // 随机 iv：确实是重新加密，不是原密文。
      expect(row.legal_name_enc).not.toBe(before.legal_name_enc);
      expect(row.id_number_enc).not.toBe(before.id_number_enc);
      // 只留新密钥（删掉旧密钥）仍能解回：runbook 的轮换终点。
      vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_ONLY_V2);
      expect(
        decryptSensitiveText("legalName", "ivw-rot-1", row.legal_name_enc),
      ).toBe(LEGAL_NAME);
      expect(
        decryptSensitiveText("idNumber", "ivw-rot-1", row.id_number_enc),
      ).toBe(ID_NUMBER);
    });

    it("只有一列非空：非空列照常轮换，NULL 列保持 NULL、不解不写不算失败", async () => {
      // 单列密文的行 CHECK 只允许 pending（verified 要两列都非空）。
      await insertVerification("iv-null-legal", "ivw-null-a", {
        status: "pending",
        legalNameEnc: null,
      });
      await insertVerification("iv-null-id", "ivw-null-b", {
        status: "pending",
        idNumberEnc: null,
      });

      vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
      const result = await reencryptBankAccounts(pool);
      expect(result).toEqual({
        bankAccounts: { rotated: 0, failed: [] },
        payoutLines: { rotated: 0, failed: [] },
        identityVerifications: { rotated: 2, failed: [] },
      });

      const legalOnly = await readVerification("iv-null-legal");
      expect(legalOnly.legal_name_enc).toBeNull();
      expect(legalOnly.id_number_enc).toMatch(/^v2:/);
      expect(
        decryptSensitiveText("idNumber", "ivw-null-a", legalOnly.id_number_enc),
      ).toBe(ID_NUMBER);
      const idOnly = await readVerification("iv-null-id");
      expect(idOnly.legal_name_enc).toMatch(/^v2:/);
      expect(idOnly.id_number_enc).toBeNull();
      expect(
        decryptSensitiveText("legalName", "ivw-null-b", idOnly.legal_name_enc),
      ).toBe(LEGAL_NAME);
    });

    it("逐列判断：一列已是当前版本、另一列不是，只轮换旧的那列，已新的一列原样", async () => {
      vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
      const currentLegal = encryptSensitiveText("legalName", "ivw-mixed-1", LEGAL_NAME);
      expect(currentLegal).toMatch(/^v2:/);
      vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V1);
      const legacyIdNumber = encryptSensitiveText("idNumber", "ivw-mixed-1", ID_NUMBER);
      expect(legacyIdNumber).toMatch(/^v1:/);
      await insertVerification("iv-mixed-1", "ivw-mixed-1", {
        legalNameEnc: currentLegal,
        idNumberEnc: legacyIdNumber,
      });

      vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
      const result = await reencryptBankAccounts(pool);
      expect(result).toEqual({
        bankAccounts: { rotated: 0, failed: [] },
        payoutLines: { rotated: 0, failed: [] },
        identityVerifications: { rotated: 1, failed: [] },
      });

      const row = await readVerification("iv-mixed-1");
      // legal_name 本来就是当前版本：原样保留，不重写。
      expect(row.legal_name_enc).toBe(currentLegal);
      expect(row.id_number_enc).toMatch(/^v2:/);
      expect(
        decryptSensitiveText("idNumber", "ivw-mixed-1", row.id_number_enc),
      ).toBe(ID_NUMBER);
    });

    it("已是当前版本的行跳过：两列都不重写；两列都 NULL 的行不是候选", async () => {
      await insertVerification("iv-skip-1", "ivw-skip-1");
      // pending 行两列为 NULL（存储命令保证）：候选条件挑不中它。
      await insertVerification("iv-skip-null", "ivw-skip-2", {
        status: "pending",
        legalNameEnc: null,
        idNumberEnc: null,
      });
      const before = await readVerification("iv-skip-1");
      const beforeNull = await readVerification("iv-skip-null");

      const result = await reencryptBankAccounts(pool);
      expect(result).toEqual({
        bankAccounts: { rotated: 0, failed: [] },
        payoutLines: { rotated: 0, failed: [] },
        identityVerifications: { rotated: 0, failed: [] },
      });
      expect(await readVerification("iv-skip-1")).toEqual(before);
      expect(await readVerification("iv-skip-null")).toEqual(beforeNull);
    });

    it("一行任一列失败计入 failed（整行不动，另一列也不写）、别的行照常轮换；日志只打行 id 加固定文案，不含明文和密文", async () => {
      await insertVerification("iv-f-a", "ivw-f-a");
      // legal_name 密文格式不对（v0 不是合法版本号）→ 解密抛固定文案。
      await insertVerification("iv-f-b", "ivw-f-b", {
        legalNameEnc: "v0:not-a-ciphertext",
      });
      await insertVerification("iv-f-c", "ivw-f-c");
      // id_number 密文的 AAD 用了别人的 worker_id：v1 前缀合法，但在本行
      // worker_id 下解不开——legal_name 已解密成功，也要整行不写。
      const wrongAadIdNumber = encryptSensitiveText(
        "idNumber",
        "ivw-f-other",
        ID_NUMBER,
      );
      await insertVerification("iv-f-d", "ivw-f-d", {
        idNumberEnc: wrongAadIdNumber,
      });
      const beforeB = await readVerification("iv-f-b");
      const beforeD = await readVerification("iv-f-d");
      // 库里每一行的密文都收进来：输出里一个都不许出现。
      const storedCiphertexts = (
        await Promise.all(
          ["iv-f-a", "iv-f-b", "iv-f-c", "iv-f-d"].map(readVerification),
        )
      ).flatMap((row) =>
        [row.legal_name_enc, row.id_number_enc].filter(
          (value): value is string => value !== null,
        ),
      );
      expect(storedCiphertexts).toHaveLength(8);

      // 批大小 2：失败行（b、d）在批中间，靠游标推进过去，不重试。
      vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
      const log = vi.fn<(line: string) => void>();
      const errors: string[] = [];
      const result = await reencryptBankAccounts(
        pool,
        log,
        (line) => errors.push(line),
        2,
      );
      expect(result).toEqual({
        bankAccounts: { rotated: 0, failed: [] },
        payoutLines: { rotated: 0, failed: [] },
        identityVerifications: {
          rotated: 2,
          failed: ["iv-f-b", "iv-f-d"],
        },
      });
      // 失败的行整行不动：格式不对的 legal_name 原样、成功的 id_number
      // 也不写（d 行 legal_name 已解出，同样不写）。
      expect(await readVerification("iv-f-b")).toEqual(beforeB);
      expect(await readVerification("iv-f-d")).toEqual(beforeD);

      // 固定文案逐条比对：失败的行只打行 id 和文案，不打 worker_id、
      // 明文、密文。
      expect(errors).toEqual([
        `iv-f-b：${SENSITIVE_MALFORMED}`,
        `iv-f-d：${SENSITIVE_AUTH_FAILED}`,
      ]);
      // 汇总日志三张表各一行，完整比对（不放宽）。
      expect(log.mock.calls).toEqual([
        ["worker_bank_accounts：已轮换 0 行，失败 0 行"],
        ["payout_lines：已轮换 0 行，失败 0 行"],
        ["worker_identity_verifications：已轮换 2 行，失败 2 行"],
      ]);
      for (const line of [...log.mock.calls.flat(), ...errors]) {
        expect(line).not.toContain(LEGAL_NAME);
        expect(line).not.toContain(ID_NUMBER);
        expect(line).not.toContain("ivw-f");
        expect(line).not.toContain(wrongAadIdNumber);
        expect(line).not.toContain("v0:not-a-ciphertext");
      }
      for (const ciphertext of storedCiphertexts) {
        for (const line of [...log.mock.calls.flat(), ...errors]) {
          expect(line).not.toContain(ciphertext);
        }
      }

      // 轮换成功的两行都是当前版本、解得回原文。
      for (const [rowId, userId] of [
        ["iv-f-a", "ivw-f-a"],
        ["iv-f-c", "ivw-f-c"],
      ] as const) {
        const row = await readVerification(rowId);
        expect(row.legal_name_enc).toMatch(/^v2:/);
        expect(row.id_number_enc).toMatch(/^v2:/);
        expect(
          decryptSensitiveText("legalName", userId, row.legal_name_enc),
        ).toBe(LEGAL_NAME);
        expect(
          decryptSensitiveText("idNumber", userId, row.id_number_enc),
        ).toBe(ID_NUMBER);
      }
    });

    it("批大小小于行数：游标跨批推进正确，不死循环", async () => {
      await insertVerification("iv-c-a", "ivw-c-a");
      await insertVerification("iv-c-b", "ivw-c-b");
      await insertVerification("iv-c-c", "ivw-c-c");
      await insertVerification("iv-c-d", "ivw-c-d");

      // 批大小 2：4 行分 2 批，按 id 顺序 a、b、c、d 全部轮换完。
      vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
      const result = await reencryptBankAccounts(pool, console.log, console.error, 2);
      expect(result).toEqual({
        bankAccounts: { rotated: 0, failed: [] },
        payoutLines: { rotated: 0, failed: [] },
        identityVerifications: { rotated: 4, failed: [] },
      });

      for (const [rowId, userId] of [
        ["iv-c-a", "ivw-c-a"],
        ["iv-c-b", "ivw-c-b"],
        ["iv-c-c", "ivw-c-c"],
        ["iv-c-d", "ivw-c-d"],
      ] as const) {
        const row = await readVerification(rowId);
        expect(row.legal_name_enc).toMatch(/^v2:/);
        expect(row.id_number_enc).toMatch(/^v2:/);
        expect(
          decryptSensitiveText("legalName", userId, row.legal_name_enc),
        ).toBe(LEGAL_NAME);
        expect(
          decryptSensitiveText("idNumber", userId, row.id_number_enc),
        ).toBe(ID_NUMBER);
      }
    });
  },
);

// restore-check.ts 的 PG 测试（#1803）：插一套测试数据后，命令每一节的
// 输出与照 docs/runbook.md「恢复后核对清单」原文手写的 SQL 结果逐一
// toEqual（两边都经 pg 驱动，类型一致）；只读事务里执行写语句被数据库
// 拒绝（SQLSTATE 25006）。放在本文件是因为连测试库的用例只能在这里（#129）。
describePg("runRestoreCheck：每一节与 runbook 手写 SQL 一致", () => {
  let pool: Pool;

  beforeAll(() => {
    pool = new Pool({ connectionString: pgTestUrl() });
  });

  afterAll(async () => {
    await pool.end();
  });

  /**
   * 一套有各节都有非空结果的测试数据：两个 Job 的托管与完工、两条待派发
   * 退款（SECURED / FEE 来源各一）、有网关退款与差额记录的退款（不算待
   * 派发）、parts 拆满额与只拆一部分的退款各一条、打款与奖励分录，两张
   * 表的密文行 v2 / v3 各一条。账本行数 12，seq 由 RESTART IDENTITY 后的
   * bigserial 依次给出。
   */
  async function insertFixture(): Promise<void> {
    await pool.query(`
      INSERT INTO users (id, phone, role, created_at) VALUES
        ('rc-w1', '+64210000901', 'worker', '2026-12-01T10:00:00Z'),
        ('rc-w2', '+64210000902', 'worker', '2026-12-01T10:00:00Z'),
        ('rc-r1', '+64210000903', 'requester', '2026-12-01T10:00:00Z'),
        ('rc-op1', '+64210000904', 'operator', '2026-12-01T10:00:00Z');
      INSERT INTO jobs (id, requester_id, title, description, price, status, time_window_start, time_window_end, published_at) VALUES
        ('rc-j1', 'rc-r1', '搬桌子', '{"text":"搬桌子","lang":"zh-CN"}', 10000, 'open', '2026-12-02T09:00:00Z', '2026-12-02T12:00:00Z', '2026-12-01T10:05:00Z'),
        ('rc-j2', 'rc-r1', '修门', '{"text":"修门","lang":"zh-CN"}', 8000, 'open', '2026-12-03T09:00:00Z', '2026-12-03T12:00:00Z', '2026-12-01T10:06:00Z');
      INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at) VALUES
        ('rc-a1', 'rc-j1', 'rc-w1', 'rc-r1', 'accepted', '2026-12-01T11:00:00Z');
      INSERT INTO ledger_entries (id, at, from_account, to_account, amount, job_id, memo) VALUES
        ('rc-e1', '2026-12-01T10:10:00Z', 'REQUESTER:rc-r1', 'SECURED:rc-j1', 11000, 'rc-j1', '托管 j1'),
        ('rc-e2', '2026-12-01T12:00:00Z', 'SECURED:rc-j1', 'PAYABLE:rc-w1', 10000, 'rc-j1', '完工'),
        ('rc-e3', '2026-12-01T12:00:00Z', 'SECURED:rc-j1', 'FEE', 1000, 'rc-j1', '服务费'),
        ('rc-e4', '2026-12-02T10:10:00Z', 'REQUESTER:rc-r1', 'SECURED:rc-j2', 9300, 'rc-j2', '托管 j2'),
        ('rc-e5', '2026-12-02T12:00:00Z', 'SECURED:rc-j2', 'REQUESTER:rc-r1', 8800, 'rc-j2', '过期退款（待派发）'),
        ('rc-e6', '2026-12-02T12:01:00Z', 'FEE', 'REQUESTER:rc-r1', 300, 'rc-j1', '费用退款（已登记网关退款）'),
        ('rc-e7', '2026-12-02T12:02:00Z', 'SECURED:rc-j2', 'REQUESTER:rc-r1', 500, 'rc-j2', '退款差额（已登记 shortfall）'),
        ('rc-e8', '2026-12-03T09:00:00Z', 'PAYABLE:rc-w1', 'PAIDOUT:rc-w1', 4000, NULL, '打款'),
        ('rc-e9', '2026-12-03T09:00:00Z', 'BONUS', 'PAYABLE:rc-w2', 200, NULL, '奖励'),
        ('rc-e10', '2026-12-03T09:01:00Z', 'FEE', 'REQUESTER:rc-r1', 100, 'rc-j2', '费用退款（待派发）'),
        ('rc-e11', '2026-12-03T09:02:00Z', 'SECURED:rc-j2', 'REQUESTER:rc-r1', 600, 'rc-j2', '过期退款（parts 拆满额，不算待派发）'),
        ('rc-e12', '2026-12-03T09:03:00Z', 'FEE', 'REQUESTER:rc-r1', 700, 'rc-j2', '费用退款（parts 只拆一部分，仍待派发）');
      INSERT INTO gateway_refunds (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at) VALUES
        ('rc-e6', 'rc-j1', 'pi_rc_1', 300, 're_rc_1', '2026-12-02T13:00:00Z');
      INSERT INTO gateway_refund_shortfalls (ledger_entry_id, job_id, payment_intent_id, entry_amount, refunded_amount, shortfall, created_at) VALUES
        ('rc-e7', 'rc-j2', 'pi_rc_2', 500, 300, 200, '2026-12-02T13:01:00Z');
      -- 拆退按资金来源记 gateway_refund_parts（ADR 0018）：rc-e11 拆到两笔
      -- PaymentIntent 上合计满额，rc-e12 只拆了一部分。rc-e6 不写 parts，
      -- 同一笔 PI 的 300 只在 gateway_refunds 记一次（同一笔钱只记一次）。
      INSERT INTO gateway_refund_parts (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at) VALUES
        ('rc-e11', 'rc-j2', 'pi_rc_3', 400, 're_rc_3', '2026-12-03T10:00:00Z'),
        ('rc-e11', 'rc-j2', 'pi_rc_4', 200, 're_rc_4', '2026-12-03T10:00:01Z'),
        ('rc-e12', 'rc-j2', 'pi_rc_3', 300, 're_rc_5', '2026-12-03T10:01:00Z');
      INSERT INTO payouts (id, at, operator_id, lines) VALUES ('rc-p1', '2026-12-03T08:00:00Z', 'rc-op1', '[]');
      INSERT INTO payout_lines (id, payout_id, line_no, worker_id, amount, account_name, account_number_ciphertext, account_number_masked, payable_entry_ids) VALUES
        ('rc-pl1', 'rc-p1', 1, 'rc-w1', 4000, 'W One', 'v2:iv:tag:ct', '…1234', '["rc-e2"]'),
        ('rc-pl2', 'rc-p1', 2, 'rc-w2', 200, 'W Two', 'v3:iv:tag:ct', '…5678', '[]');
      INSERT INTO payout_line_results (id, at, payout_line_id, outcome, operator_id) VALUES
        ('rc-plr1', '2026-12-03T09:30:00Z', 'rc-pl1', 'paid', 'rc-op1');
      INSERT INTO recovery_actions (id, at, worker_id, kind, reason, operator_id) VALUES
        ('rc-ra1', '2026-12-03T09:40:00Z', 'rc-w2', 'collecting', '催收中', 'rc-op1');
      INSERT INTO additional_bonuses (id, created_at, worker_id, amount, reason, operator_id) VALUES
        ('rc-ab1', '2026-12-03T09:45:00Z', 'rc-w2', 200, '好评奖励', 'rc-op1');
      INSERT INTO worker_bank_accounts (user_id, account_name, account_number_ciphertext, account_number_masked, updated_at) VALUES
        ('rc-w1', 'W One', 'v2:iv:tag:ct', '…1234', '2026-12-01T10:01:00Z'),
        ('rc-w2', 'W Two', 'v3:iv:tag:ct', '…5678', '2026-12-01T10:02:00Z');
      INSERT INTO top_ups (id, job_id, kind, new_price, amount, fee, created_at, updated_at) VALUES
        ('rc-tu1', 'rc-j1', 'price_change', 12000, 2000, 200, '2026-12-01T11:30:00Z', '2026-12-01T11:31:00Z');
    `);
  }

  /** rc-e6 的 seq：--max-seq 取它，让它前面的分录（1–6 行）落入限定范围。 */
  async function fixtureMaxSeq(): Promise<number> {
    const { rows } = await pool.query(
      "SELECT seq FROM ledger_entries WHERE id = 'rc-e6'",
    );
    // 裸 pg 查询的 bigserial 回来是字符串，这里转成数字再传给 runRestoreCheck。
    const seq = Number(rows[0]?.seq);
    if (!Number.isInteger(seq) || seq <= 0) {
      throw new Error("夹具缺 rc-e6 分录");
    }
    return seq;
  }

  /** 照 runbook 原文手写的第 1 步：16 张表行数。 */
  function handwrittenRowCounts(): Promise<{ rows: unknown[] }> {
    return pool.query(
      "SELECT 'users' AS t, count(*) AS count FROM users " +
        "UNION ALL SELECT 'jobs', count(*) FROM jobs " +
        "UNION ALL SELECT 'assignments', count(*) FROM assignments " +
        "UNION ALL SELECT 'ledger_entries', count(*) FROM ledger_entries " +
        "UNION ALL SELECT 'payouts', count(*) FROM payouts " +
        "UNION ALL SELECT 'payout_lines', count(*) FROM payout_lines " +
        "UNION ALL SELECT 'payout_line_results', count(*) FROM payout_line_results " +
        "UNION ALL SELECT 'job_payments', count(*) FROM job_payments " +
        "UNION ALL SELECT 'gateway_refunds', count(*) FROM gateway_refunds " +
        "UNION ALL SELECT 'gateway_refund_shortfalls', count(*) FROM gateway_refund_shortfalls " +
        "UNION ALL SELECT 'gateway_refund_parts', count(*) FROM gateway_refund_parts " +
        "UNION ALL SELECT 'gateway_refund_voids', count(*) FROM gateway_refund_voids " +
        "UNION ALL SELECT 'recovery_actions', count(*) FROM recovery_actions " +
        "UNION ALL SELECT 'additional_bonuses', count(*) FROM additional_bonuses " +
        "UNION ALL SELECT 'worker_bank_accounts', count(*) FROM worker_bank_accounts " +
        "UNION ALL SELECT 'top_ups', count(*) FROM top_ups " +
        "ORDER BY t",
    );
  }

  /** 照 runbook 原文手写的第 2、3 步（带 seq <= max 限定，max 为空查全量）。 */
  async function handwrittenLedgerSections(
    max: number | undefined,
  ): Promise<{ prefix: unknown[]; balances: unknown[] }> {
    const where = max === undefined ? "" : ` WHERE seq <= ${max}`;
    const prefix = await pool.query(
      `SELECT max(seq) AS max_seq, count(*) AS entry_count, sum(amount) AS amount_sum FROM ledger_entries${where}`,
    );
    const balances = await pool.query(
      `WITH movements AS (SELECT from_account AS account, -amount AS delta FROM ledger_entries${where} UNION ALL SELECT to_account AS account, amount AS delta FROM ledger_entries${where}) SELECT account, sum(delta) AS balance FROM movements GROUP BY account ORDER BY account`,
    );
    return { prefix: prefix.rows, balances: balances.rows };
  }

  /** 照 runbook 原文手写的待派发退款查询（含 parts 合计不满额；退款与 parts 只算未作废的行）。 */
  function handwrittenPendingRefunds(): Promise<{
    rows: Record<string, unknown>[];
  }> {
    return pool.query(
      "SELECT e.id, e.job_id, e.amount, e.at FROM ledger_entries e " +
        "WHERE e.job_id IS NOT NULL AND e.to_account LIKE 'REQUESTER:%' " +
        "AND (e.from_account LIKE 'SECURED:%' OR e.from_account = 'FEE') " +
        "AND NOT EXISTS (SELECT 1 FROM gateway_refunds r WHERE r.ledger_entry_id = e.id AND r.voided_at IS NULL) " +
        "AND NOT EXISTS (SELECT 1 FROM gateway_refund_shortfalls s WHERE s.ledger_entry_id = e.id) " +
        "AND (SELECT coalesce(sum(p.amount),0) FROM gateway_refund_parts p WHERE p.ledger_entry_id = e.id AND p.voided_at IS NULL) < e.amount " +
        "ORDER BY e.seq",
    );
  }

  /** 照 runbook「密钥轮换」第 5 步手写的旧版本行数（v3）。 */
  function handwrittenOldVersionRows(): Promise<{ rows: unknown[] }> {
    return pool.query(
      "SELECT 'worker_bank_accounts' AS t, count(*) AS count FROM worker_bank_accounts " +
        "WHERE account_number_ciphertext NOT LIKE 'v3:%' " +
        "UNION ALL SELECT 'payout_lines', count(*) FROM payout_lines " +
        "WHERE account_number_ciphertext IS NULL OR account_number_ciphertext NOT LIKE 'v3:%' " +
        "ORDER BY t",
    );
  }

  beforeEach(async () => {
    await truncateAll(pool);
    await insertFixture();
  });

  it("不带选项：四节，逐节等于手写 SQL 的结果", async () => {
    const sections = await withReadOnly(pool, (client) =>
      runRestoreCheck(client),
    );

    expect(sections.map((section) => section.title)).toEqual([
      "行数核对",
      "账本前缀",
      "账户余额",
      "待派发退款",
    ]);

    // 行数核对：16 行，测试数据涉及到的表行数非零（先验地断言几行，
    // 防 toEqual 与同样空的手写 SQL 空过）。
    expect(sections[0].rows).toHaveLength(16);
    expect(sections[0].rows).toEqual((await handwrittenRowCounts()).rows);
    const counts = Object.fromEntries(
      sections[0].rows.map((row) => [row.t, row.count]),
    );
    expect(counts).toMatchObject({
      users: "4",
      jobs: "2",
      assignments: "1",
      ledger_entries: "12",
      payout_lines: "2",
      gateway_refunds: "1",
      gateway_refund_parts: "3",
      top_ups: "1",
    });

    // 账本前缀（全量）：12 条；合计是金额列的代数和（全是正数），
    // 不是 0——runbook 写明「合计不是 0 是正常的，平衡看下一步」。
    const { prefix, balances } = await handwrittenLedgerSections(undefined);
    expect(sections[1].rows).toEqual(prefix);
    expect(sections[1].rows[0]).toMatchObject({
      max_seq: "12",
      entry_count: "12",
      amount_sum: "46500",
    });

    // 账户余额：托管、打款、费用等账户逐一与手写 SQL 一致。
    expect(sections[2].rows).toEqual(balances);
    const balanceOf = Object.fromEntries(
      sections[2].rows.map((row) => [row.account, row.balance]),
    );
    expect(balanceOf).toMatchObject({
      "SECURED:rc-j1": "0",
      "SECURED:rc-j2": "-600",
      "PAYABLE:rc-w1": "6000",
      "PAIDOUT:rc-w1": "4000",
      "REQUESTER:rc-r1": "-9300",
    });

    // 待派发退款：没登记网关退款 / 差额的两条（rc-e5、rc-e10）加上
    // parts 只拆了一部分的 rc-e12；parts 拆满额的 rc-e11 不算待派发。
    // toEqual 只保证两边一致，两边同时漏掉新条件时仍会全同，所以再按
    // 分录 id 逐条断言在不在结果里。
    const pendingRows = await handwrittenPendingRefunds();
    expect(sections[3].rows).toEqual(pendingRows.rows);
    expect(pendingRows.rows.map((row) => row.id)).toEqual([
      "rc-e5",
      "rc-e10",
      "rc-e12",
    ]);
    const pendingIds = sections[3].rows.map((row) => row.id);
    expect(pendingIds).toContain("rc-e12");
    expect(pendingIds).not.toContain("rc-e11");
    expect(pendingIds).toEqual(["rc-e5", "rc-e10", "rc-e12"]);
  });

  it("带 --max-seq 与 --key-version：五节，账本两节按 seq 限定、旧版本按 v3 前缀", async () => {
    const maxSeq = await fixtureMaxSeq();
    const sections = await withReadOnly(pool, (client) =>
      runRestoreCheck(client, { maxSeq, keyVersion: 3 }),
    );

    expect(sections.map((section) => section.title)).toEqual([
      "行数核对",
      "账本前缀",
      "账户余额",
      "待派发退款",
      "旧版本行数",
    ]);

    // 行数与待派发退款不随 maxSeq 限定；账本两节只数到 rc-e6 的 seq。
    expect(sections[0].rows).toEqual((await handwrittenRowCounts()).rows);
    expect(sections[3].rows).toEqual((await handwrittenPendingRefunds()).rows);
    const { prefix, balances } = await handwrittenLedgerSections(maxSeq);
    expect(sections[1].rows).toEqual(prefix);
    expect(sections[1].rows[0]).toMatchObject({ entry_count: "6" });
    expect(sections[2].rows).toEqual(balances);
    // 前缀里 rc-e7～rc-e12 不计入：REQUESTER 余额只剩前 6 条的进出。
    const limitedBalanceOf = Object.fromEntries(
      sections[2].rows.map((row) => [row.account, row.balance]),
    );
    expect(limitedBalanceOf).toMatchObject({ "REQUESTER:rc-r1": "-11200" });
    expect(Object.keys(limitedBalanceOf)).not.toContain("PAIDOUT:rc-w1");

    // 旧版本行数（v3）：两张表各 1 行 v2 密文；payout_lines 无 NULL 行。
    expect(sections[4].rows).toEqual((await handwrittenOldVersionRows()).rows);
    const oldVersions = Object.fromEntries(
      sections[4].rows.map((row) => [row.t, row.count]),
    );
    expect(oldVersions).toEqual({
      payout_lines: "1",
      worker_bank_accounts: "1",
    });
  });

  // #2344：作废的网关退款 / part 不算已处理。rc-e13 的首次退款已作废、
  // 没有新退款；rc-e12 另有一条作废的 400 part，算上它 parts 合计正好满额
  // （300 + 400 = 700）。撤掉任一处 voided_at IS NULL，对应分录就从这一节
  // 消失。
  it("作废了首次退款的分录、作废 part 补不满额的分录都出现在待派发退款里（#2344）", async () => {
    await pool.query(`
      INSERT INTO ledger_entries (id, at, from_account, to_account, amount, job_id, memo) VALUES
        ('rc-e13', '2026-12-03T09:04:00Z', 'SECURED:rc-j2', 'REQUESTER:rc-r1', 900, 'rc-j2', '过期退款（首次退款已作废，待重新派发）');
      INSERT INTO gateway_refunds (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at, voided_at) VALUES
        ('rc-e13', 'rc-j2', 'pi_rc_2', 900, 're_rc_13', '2026-12-03T10:02:00Z', '2026-12-03T11:00:00Z');
      INSERT INTO gateway_refund_parts (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at, voided_at) VALUES
        ('rc-e12', 'rc-j2', 'pi_rc_4', 400, 're_rc_12v', '2026-12-03T10:03:00Z', '2026-12-03T11:01:00Z');
      INSERT INTO gateway_refund_voids (id, ledger_entry_id, refund_id, amount, refunded_at, operator_id, reason, at) VALUES
        ('rc-v1', 'rc-e13', 're_rc_13', 900, '2026-12-03T10:02:00Z', 'rc-op1', 'refund.failed', '2026-12-03T11:00:00Z'),
        ('rc-v2', 'rc-e12', 're_rc_12v', 400, '2026-12-03T10:03:00Z', 'rc-op1', 'refund.failed', '2026-12-03T11:01:00Z');
    `);

    const sections = await withReadOnly(pool, (client) =>
      runRestoreCheck(client),
    );

    expect(sections[3].title).toBe("待派发退款");
    expect(sections[3].rows).toEqual((await handwrittenPendingRefunds()).rows);
    expect(sections[3].rows.map((row) => row.id)).toEqual([
      "rc-e5",
      "rc-e10",
      "rc-e12",
      "rc-e13",
    ]);
    // 行数核对带上作废记录表。
    const counts = Object.fromEntries(
      sections[0].rows.map((row) => [row.t, row.count]),
    );
    expect(counts).toMatchObject({
      gateway_refunds: "2",
      gateway_refund_parts: "4",
      gateway_refund_voids: "2",
    });
  });

  it("只读事务里执行 INSERT 被数据库拒绝（SQLSTATE 25006），且没有写入", async () => {
    await expect(
      withReadOnly(pool, async (client) => {
        await client.query(
          "INSERT INTO ledger_entries (id, from_account, to_account, amount, memo) VALUES ('rc-x', 'A', 'B', 1, '写')",
        );
      }),
    ).rejects.toMatchObject({ code: "25006" });

    const { rows } = await pool.query(
      "SELECT count(*) AS count FROM ledger_entries",
    );
    expect(rows[0].count).toBe("12");
  });

  it("withReadOnly 返回 run 的结果；run 抛错时原样上抛、连接归还后池仍可用", async () => {
    await expect(
      withReadOnly(pool, async (client) => {
        const { rows } = await client.query("SELECT 1 AS one");
        return rows[0].one;
      }),
    ).resolves.toBe(1);

    await expect(
      withReadOnly(pool, async () => {
        throw new Error("boom-1803");
      }),
    ).rejects.toThrow("boom-1803");

    // run 抛错后事务已回滚、连接已归还：同一个池还能正常跑查询。
    await expect(pool.query("SELECT 1 AS one")).resolves.toBeTruthy();
    const { rows } = await pool.query(
      "SELECT count(*) AS count FROM ledger_entries",
    );
    expect(rows[0].count).toBe("12");
  });
});

describePg("migrate-cli：连上测试库跑迁移（#1750）", () => {
  // migrate-cli.ts 有顶层 await，不能 import；照 migrate-cli.test.ts 用 tsx
  // 子进程跑。迁移目录按相对路径 drizzle 读，cwd 必须是仓库根；环境变量只
  // 给 PATH / HOME 与显式连接串，不读宿主机 .env。
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const runMigrateCli = (databaseUrl: string) => {
    const result = spawnSync(
      join(root, "node_modules", ".bin", "tsx"),
      [join(root, "app", "db", "migrate-cli.ts")],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          DATABASE_URL: databaseUrl,
        },
      },
    );
    if (result.error) throw result.error;
    return {
      status: result.status ?? -1,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  };
  const expected = {
    status: 0,
    stdout: "迁移完成：未跑的迁移已全部执行\n",
    stderr: "",
  };

  it(
    "第一次退出码 0，stdout 恰好一条成功文案；再跑一次仍是 0（幂等）",
    () => {
      const databaseUrl = pgTestUrl() ?? "";

      expect(runMigrateCli(databaseUrl)).toEqual(expected);
      expect(runMigrateCli(databaseUrl)).toEqual(expected);
    },
    // 真库上跑两遍迁移（第二遍是空跑），加 advisory lock 排队的余量。
    120_000,
  );
});

// backfillRefund（#1826，父票 #1806）：真库上逐项校验拒绝（两张退款表行数不变）
// 与预演 / confirm 的写入结果（逐列断言）。只能放在本文件（#129 守卫）。
const REFUND_AT = new Date("2026-12-17T03:04:05.000Z");

describePg("backfillRefund：逐项校验与写入", () => {
  let pool: Pool;

  beforeAll(() => {
    pool = new Pool({ connectionString: pgTestUrl() });
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    await pool.query(`
      INSERT INTO users (id, phone, role, created_at) VALUES
        ('rb-r1', '+64210000911', 'requester', '2026-12-01T10:00:00Z');
      INSERT INTO jobs (id, requester_id, title, description, price, status, time_window_start, time_window_end, published_at) VALUES
        ('rb-j1', 'rb-r1', '搬桌子', '{"text":"搬桌子","lang":"zh-CN"}', 10000, 'open', '2026-12-02T09:00:00Z', '2026-12-02T12:00:00Z', '2026-12-01T10:05:00Z'),
        ('rb-j2', 'rb-r1', '修门', '{"text":"修门","lang":"zh-CN"}', 8000, 'open', '2026-12-03T09:00:00Z', '2026-12-03T12:00:00Z', '2026-12-01T10:06:00Z'),
        ('rb-j3', 'rb-r1', '修窗', '{"text":"修窗","lang":"zh-CN"}', 5000, 'open', '2026-12-04T09:00:00Z', '2026-12-04T12:00:00Z', '2026-12-01T10:07:00Z');
      INSERT INTO job_payments (job_id, payment_intent_id, price, fee, status, created_at) VALUES
        ('rb-j1', 'pi_rb_1', 10000, 1000, 'succeeded', '2026-12-01T10:05:30Z'),
        ('rb-j2', NULL, 8000, 700, 'pending', '2026-12-01T10:06:30Z');
      INSERT INTO ledger_entries (id, at, from_account, to_account, amount, job_id, memo) VALUES
        ('rb-e1', '2026-12-02T10:00:00Z', 'SECURED:rb-j1', 'REQUESTER:rb-r1', 11000, 'rb-j1', '取消退款（可补录）'),
        ('rb-e2', '2026-12-02T10:01:00Z', 'SECURED:rb-j2', 'PAYABLE:rb-w1', 8000, 'rb-j2', '完工打款（不是退款分录）'),
        ('rb-e3', '2026-12-02T10:02:00Z', 'FEE', 'REQUESTER:rb-r1', 1000, 'rb-j2', '费用退款（付款记录没有 intent）'),
        ('rb-e4', '2026-12-02T10:03:00Z', 'SECURED:rb-j3', 'REQUESTER:rb-r1', 5000, 'rb-j3', '过期退款（没有付款记录）'),
        ('rb-e5', '2026-12-02T10:04:00Z', 'PAYABLE:rb-w1', 'REQUESTER:rb-r1', 2000, 'rb-j1', 'from_account 不是 SECURED:/FEE（不是退款分录，该单有 intent）'),
        ('rb-e6', '2026-12-02T10:05:00Z', 'SECURED:rb-j1', 'REQUESTER:rb-r1', 3000, NULL, 'job_id 为空（不是退款分录）'),
        ('rb-e8', '2026-12-02T10:05:30Z', 'SECURED:rb-j1', 'REQUESTER:rb-r1', 3000, '', 'job_id 是空串（不是退款分录）'),
        ('rb-e7', '2026-12-02T10:06:00Z', 'FEE', 'REQUESTER:rb-r1', 1000, 'rb-j1', '费用退款（可补录，该单有 intent）');
    `);
  });

  /** 两张退款表的行数：拒绝用例断言它不变。 */
  async function refundRowCounts(): Promise<{ refunds: number; shortfalls: number }> {
    const refunds = Number(
      (await pool.query("SELECT count(*) AS c FROM gateway_refunds")).rows[0].c,
    );
    const shortfalls = Number(
      (await pool.query("SELECT count(*) AS c FROM gateway_refund_shortfalls")).rows[0].c,
    );
    return { refunds, shortfalls };
  }

  it.each([
    ["分录不存在", "rb-missing", 11000],
    ["分录不是退款分录（to_account 是 PAYABLE:）", "rb-e2", 8000],
    ["分录不是退款分录（from_account 不是 SECURED:/FEE）", "rb-e5", 2000],
    ["分录不是退款分录（job_id 为空）", "rb-e6", 3000],
    ["没有付款记录", "rb-e4", 5000],
    ["付款记录还没有 payment_intent_id", "rb-e3", 1000],
    ["金额为 0", "rb-e1", 0],
    ["金额超过分录金额", "rb-e1", 11001],
    ["金额为负", "rb-e1", -1],
    ["金额不是整数", "rb-e1", 1.5],
  ] as const)(
    "拒绝（%s）：退出原因正确，两张退款表行数不变",
    async (_name, entryId, amount) => {
      const before = await refundRowCounts();

      const result = await backfillRefund(
        pool,
        { ledgerEntryId: entryId, refundId: "re_test_reject", amount, refundedAt: REFUND_AT },
        { confirm: true },
      );

      // 具体原因由下一组用例逐项锁；这里锁「被拒且两张表没写」。
      expect(result).toEqual({ ok: false, reason: expect.any(String) });
      expect(await refundRowCounts()).toEqual(before);
    },
  );

  // 前一组锁「被拒且没写」，这一组逐项锁具体拒绝原因：改坏某一项校验
  // （例如删掉 notRefundEntry 判断）只有对应的用例会变红。
  it.each([
    // 金额逐行写明，不按 reason 推：金额 0 与超过分录金额各自锁一条。
    ["分录不存在 → entryNotFound", "rb-missing", 1, "entryNotFound"],
    ["不是退款分录 → notRefundEntry", "rb-e2", 1, "notRefundEntry"],
    ["没有付款记录 → paymentMissing", "rb-e4", 1, "paymentMissing"],
    ["没有 intent → paymentIntentMissing", "rb-e3", 1, "paymentIntentMissing"],
    ["金额 0 → amountOutOfRange", "rb-e1", 0, "amountOutOfRange"],
    ["金额超过分录 → amountOutOfRange", "rb-e1", 11001, "amountOutOfRange"],
  ] as const)("拒绝原因逐项对应（%s）", async (_name, entryId, amount, reason) => {
    const result = await backfillRefund(
      pool,
      { ledgerEntryId: entryId, refundId: "re_test_reason", amount, refundedAt: REFUND_AT },
      { confirm: true },
    );
    expect(result).toEqual({ ok: false, reason });
  });

  // to_account 是 REQUESTER: 时，只靠 from_account 与 job_id 两个条件挡下：
  // 改坏其中任一判断（例如把 from_account 判断换成 false、删掉 job_id
  // 为空的判断）这里会变红。rb-e5 的单有 intent、金额在范围内，没有
  // 别的校验能替它挡。
  it.each([
    ["from_account 既不以 SECURED: 开头也不是 FEE", "rb-e5", 2000],
    ["job_id 为空", "rb-e6", 3000],
    // NULL 由 typeof 挡下，空串才锁得住 jobId.length === 0 这一条。
    ["job_id 是空串", "rb-e8", 3000],
  ] as const)(
    "不是退款分录（%s）：notRefundEntry，两张退款表行数不变",
    async (_name, entryId, amount) => {
      const before = await refundRowCounts();

      const result = await backfillRefund(
        pool,
        { ledgerEntryId: entryId, refundId: "re_test_notrefund", amount, refundedAt: REFUND_AT },
        { confirm: true },
      );

      expect(result).toEqual({ ok: false, reason: "notRefundEntry" });
      expect(await refundRowCounts()).toEqual(before);
    },
  );

  it("from_account 是 FEE 的费用退款：confirm 后写入 gateway_refunds", async () => {
    const result = await backfillRefund(
      pool,
      { ledgerEntryId: "rb-e7", refundId: "re_test_fee", amount: 1000, refundedAt: REFUND_AT },
      { confirm: true },
    );

    expect(result).toEqual({
      ok: true,
      dryRun: false,
      shortfall: undefined,
      refund: {
        ledgerEntryId: "rb-e7",
        jobId: "rb-j1",
        paymentIntentId: "pi_rb_1",
        amount: 1000,
        reference: "re_test_fee",
        createdAt: REFUND_AT,
      },
    });
    const refunds = (
      await pool.query("SELECT ledger_entry_id, amount, reference FROM gateway_refunds")
    ).rows;
    expect(refunds).toEqual([{ ledger_entry_id: "rb-e7", amount: "1000", reference: "re_test_fee" }]);
    expect(await refundRowCounts()).toEqual({ refunds: 1, shortfalls: 0 });
  });

  it("已有 gateway_refunds 记录：拒绝且不再新写", async () => {
    await pool.query(
      "INSERT INTO gateway_refunds (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at) VALUES ('rb-e1', 'rb-j1', 'pi_rb_1', 11000, 're_old_1', '2026-12-16T00:00:00Z')",
    );
    const before = await refundRowCounts();

    const result = await backfillRefund(
      pool,
      { ledgerEntryId: "rb-e1", refundId: "re_test_dup", amount: 11000, refundedAt: REFUND_AT },
      { confirm: true },
    );

    expect(result).toEqual({ ok: false, reason: "alreadyInGatewayRefunds" });
    expect(await refundRowCounts()).toEqual(before);
  });

  it("已有 gateway_refund_shortfalls 记录：拒绝且不再新写", async () => {
    await pool.query(
      "INSERT INTO gateway_refund_shortfalls (ledger_entry_id, job_id, payment_intent_id, entry_amount, refunded_amount, shortfall, created_at) VALUES ('rb-e1', 'rb-j1', 'pi_rb_1', 11000, 6000, 5000, '2026-12-16T00:00:00Z')",
    );
    const before = await refundRowCounts();

    const result = await backfillRefund(
      pool,
      { ledgerEntryId: "rb-e1", refundId: "re_test_dup", amount: 6000, refundedAt: REFUND_AT },
      { confirm: true },
    );

    expect(result).toEqual({ ok: false, reason: "alreadyInShortfalls" });
    expect(await refundRowCounts()).toEqual(before);
  });

  // 按资金来源拆退的分录（#2087）只写 parts：补录写进 gateway_refunds 会让
  // 派发规则把整条分录当已处理、剩下的来源不再退，所以拆了一部分也要拒绝
  // （#2118 代理验收）。
  it("已有 gateway_refund_parts 记录（只拆了一部分）：拒绝且两张表都不写", async () => {
    await pool.query(
      "INSERT INTO gateway_refund_parts (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at) VALUES ('rb-e1', 'rb-j1', 'pi_rb_topup', 4000, 're_part_1', '2026-12-16T00:00:00Z')",
    );
    const before = await refundRowCounts();

    const result = await backfillRefund(
      pool,
      {
        ledgerEntryId: "rb-e1",
        refundId: "re_test_part",
        amount: 7000,
        refundedAt: REFUND_AT,
      },
      { confirm: true },
    );

    expect(result).toEqual({ ok: false, reason: "alreadyInRefundParts" });
    expect(await refundRowCounts()).toEqual(before);
  });

  // #2344：作废的 gateway_refunds / gateway_refund_parts 行不算「已有记录」。
  // 只有作废行时照常补录；同一分录另有未作废行时仍按原来的固定文案拒绝。
  // 撤掉 refund-backfill.ts 里任一处 voided_at IS NULL，前两条变红。
  it("只有作废的 gateway_refunds 行：照常补录，新行未作废、作废行原样保留（#2344）", async () => {
    await pool.query(
      "INSERT INTO gateway_refunds (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at, voided_at) VALUES ('rb-e1', 'rb-j1', 'pi_rb_1', 11000, 're_voided_1', '2026-12-16T00:00:00Z', '2026-12-16T01:00:00Z')",
    );

    const result = await backfillRefund(
      pool,
      {
        ledgerEntryId: "rb-e1",
        refundId: "re_test_after_void",
        amount: 11000,
        refundedAt: REFUND_AT,
      },
      { confirm: true },
    );

    expect(result).toMatchObject({ ok: true, dryRun: false });
    const rows = (
      await pool.query(
        "SELECT reference, voided_at FROM gateway_refunds WHERE ledger_entry_id = 'rb-e1' ORDER BY created_at",
      )
    ).rows;
    expect(rows).toEqual([
      { reference: "re_voided_1", voided_at: new Date("2026-12-16T01:00:00Z") },
      { reference: "re_test_after_void", voided_at: null },
    ]);
  });

  it("只有作废的 gateway_refund_parts 行：照常补录进 gateway_refunds，parts 不动（#2344）", async () => {
    await pool.query(
      "INSERT INTO gateway_refund_parts (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at, voided_at) VALUES ('rb-e1', 'rb-j1', 'pi_rb_1', 4000, 're_part_voided', '2026-12-16T00:00:00Z', '2026-12-16T01:00:00Z')",
    );

    const result = await backfillRefund(
      pool,
      {
        ledgerEntryId: "rb-e1",
        refundId: "re_test_after_part_void",
        amount: 11000,
        refundedAt: REFUND_AT,
      },
      { confirm: true },
    );

    expect(result).toMatchObject({ ok: true, dryRun: false });
    expect(
      (
        await pool.query(
          "SELECT ledger_entry_id, reference FROM gateway_refunds",
        )
      ).rows,
    ).toEqual([
      { ledger_entry_id: "rb-e1", reference: "re_test_after_part_void" },
    ]);
    expect(
      (await pool.query("SELECT count(*)::int AS n FROM gateway_refund_parts"))
        .rows[0].n,
    ).toBe(1);
  });

  it.each([
    [
      "gateway_refunds",
      "INSERT INTO gateway_refunds (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at, voided_at) VALUES ('rb-e1', 'rb-j1', 'pi_rb_1', 11000, 're_v', '2026-12-16T00:00:00Z', '2026-12-16T01:00:00Z'), ('rb-e1', 'rb-j1', 'pi_rb_1', 11000, 're_active', '2026-12-16T02:00:00Z', NULL)",
      "alreadyInGatewayRefunds",
      "补录被拒：gateway_refunds 已有这条分录的记录",
    ],
    [
      "gateway_refund_parts",
      "INSERT INTO gateway_refund_parts (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at, voided_at) VALUES ('rb-e1', 'rb-j1', 'pi_rb_1', 4000, 're_pv', '2026-12-16T00:00:00Z', '2026-12-16T01:00:00Z'), ('rb-e1', 'rb-j1', 'pi_rb_1', 4000, 're_pactive', '2026-12-16T02:00:00Z', NULL)",
      "alreadyInRefundParts",
      "补录被拒：gateway_refund_parts 已有这条分录的记录（按资金来源拆退的分录不用补录命令，见 runbook「refund succeeded but record failed」）",
    ],
  ] as const)(
    "%s 除作废行外还有未作废行：仍拒绝，文案不变，两张表不写（#2344）",
    async (_table, insertSql, reason, message) => {
      await pool.query(insertSql);
      const before = await refundRowCounts();

      const result = await backfillRefund(
        pool,
        {
          ledgerEntryId: "rb-e1",
          refundId: "re_test_mixed",
          amount: 11000,
          refundedAt: REFUND_AT,
        },
        { confirm: true },
      );

      expect(result).toEqual({ ok: false, reason });
      expect(REFUND_BACKFILL_REJECTION_MESSAGES[reason]).toBe(message);
      expect(await refundRowCounts()).toEqual(before);
    },
  );

  // 拆分路径的第一笔就没落下记录时还没有 parts：路径按分录定（分录 at
  // 之前已 applied、带 PI 的 Top-up），口径同 refund-dispatch（#2118 代理验收）。
  it("分录产生前这单已有生效的 Top-up（还没有 parts）：拒绝且两张表都不写", async () => {
    // 直写的 applied 行带上 applied_at（= updated_at，同迁移 0136 的回填，
    // #3779）：补录改按 applied_at 认定已生效（#3780）后它仍是已生效的 Top-up
    await pool.query(
      "INSERT INTO top_ups (id, job_id, kind, new_price, amount, fee, payment_intent_id, status, created_at, updated_at, applied_at) VALUES ('rb-tu1', 'rb-j1', 'price_change', 12000, 2000, 0, 'pi_rb_topup', 'applied', '2026-12-02T09:00:00Z', '2026-12-02T10:00:00Z', '2026-12-02T10:00:00Z')",
    );
    const before = await refundRowCounts();

    const result = await backfillRefund(
      pool,
      {
        ledgerEntryId: "rb-e1",
        refundId: "re_test_split",
        amount: 11000,
        refundedAt: REFUND_AT,
      },
      { confirm: true },
    );

    expect(result).toEqual({ ok: false, reason: "fundingSplitEntry" });
    expect(await refundRowCounts()).toEqual(before);
  });

  // 生效后退满标成 refunded（#3781 / #3782）：口径同 isEffectiveTopUp——
  // 状态是 refunded 但 applied_at 不为空，仍是已生效的 Top-up。updated_at
  // 特意写比分录晚（markTopUpRefunded 写墙钟时间）：按旧口径（status =
  // 'applied'、比 updated_at）这笔会漏判成原路径，补录就写到首付的 PI 上。
  it("分录产生前已生效、之后退满（refunded）的 Top-up：仍拒绝为 fundingSplitEntry，和 applied 时一样，两张表都不写", async () => {
    await pool.query(
      "INSERT INTO top_ups (id, job_id, kind, new_price, amount, fee, payment_intent_id, status, refund_reference, created_at, updated_at, applied_at) VALUES ('rb-tu1', 'rb-j1', 'price_change', 12000, 2000, 0, 'pi_rb_topup', 'refunded', 're_rb_topup', '2026-12-02T09:00:00Z', '2026-12-20T00:00:00Z', '2026-12-02T10:00:00Z')",
    );
    const before = await refundRowCounts();

    const result = await backfillRefund(
      pool,
      {
        ledgerEntryId: "rb-e1",
        refundId: "re_test_split_refunded",
        amount: 11000,
        refundedAt: REFUND_AT,
      },
      { confirm: true },
    );

    expect(result).toEqual({ ok: false, reason: "fundingSplitEntry" });
    expect(await refundRowCounts()).toEqual(before);
  });

  // 反面：Top-up 晚于分录生效、还是 pending、没有 PI、或没生效就退回
  // （refunded 但 applied_at 为空），这条分录仍走原路径，补录照常写入。
  // 生效过的行带 applied_at（= updated_at，同迁移 0136 的回填，#3779），
  // 排除的原因只剩时间、状态、PI、applied_at 之一。
  it.each([
    ["晚于分录生效", "applied", "'pi_rb_topup'", "2026-12-02T10:00:01Z", "'2026-12-02T10:00:01Z'"],
    ["还是 pending", "pending", "'pi_rb_topup'", "2026-12-02T09:30:00Z", "NULL"],
    ["applied 但没有 PI", "applied", "NULL", "2026-12-02T09:30:00Z", "'2026-12-02T09:30:00Z'"],
    // updated_at 早于分录、带 PI：只看状态列表（refunded 算生效）或拿
    // updated_at 顶替 applied_at 都会把它误判成拆分路径。
    ["未生效就退回（refunded、applied_at 为空）", "refunded", "'pi_rb_topup'", "2026-12-02T09:30:00Z", "NULL"],
  ] as const)(
    "Top-up %s：不算拆分路径，补录照常写入 gateway_refunds",
    async (_name, status, intent, updatedAt, appliedAt) => {
      await pool.query(
        `INSERT INTO top_ups (id, job_id, kind, new_price, amount, fee, payment_intent_id, status, created_at, updated_at, applied_at) VALUES ('rb-tu1', 'rb-j1', 'price_change', 12000, 2000, 0, ${intent}, '${status}', '2026-12-02T09:00:00Z', '${updatedAt}', ${appliedAt})`,
      );

      const result = await backfillRefund(
        pool,
        {
          ledgerEntryId: "rb-e1",
          refundId: "re_test_orig",
          amount: 11000,
          refundedAt: REFUND_AT,
        },
        { confirm: true },
      );

      expect(result).toMatchObject({ ok: true, dryRun: false });
      expect(await refundRowCounts()).toEqual({ refunds: 1, shortfalls: 0 });
    },
  );

  it("预演（不带 confirm）全额：返回将写入的一行，两张表行数不变", async () => {
    const result = await backfillRefund(
      pool,
      { ledgerEntryId: "rb-e1", refundId: "re_test_dry", amount: 11000, refundedAt: REFUND_AT },
      { confirm: false },
    );

    expect(result).toEqual({
      ok: true,
      dryRun: true,
      shortfall: undefined,
      refund: {
        ledgerEntryId: "rb-e1",
        jobId: "rb-j1",
        paymentIntentId: "pi_rb_1",
        amount: 11000,
        reference: "re_test_dry",
        createdAt: REFUND_AT,
      },
    });
    expect(await refundRowCounts()).toEqual({ refunds: 0, shortfalls: 0 });
  });

  it("预演（不带 confirm）部分退款：返回将写入的两行，两张表行数不变", async () => {
    const result = await backfillRefund(
      pool,
      { ledgerEntryId: "rb-e1", refundId: "re_test_dry2", amount: 6000, refundedAt: REFUND_AT },
      { confirm: false },
    );

    expect(result).toEqual({
      ok: true,
      dryRun: true,
      refund: expect.objectContaining({ amount: 6000, reference: "re_test_dry2" }),
      shortfall: {
        ledgerEntryId: "rb-e1",
        jobId: "rb-j1",
        paymentIntentId: "pi_rb_1",
        entryAmount: 11000,
        refundedAmount: 6000,
        shortfall: 5000,
        createdAt: REFUND_AT,
      },
    });
    expect(await refundRowCounts()).toEqual({ refunds: 0, shortfalls: 0 });
  });

  it("confirm 全额：只写 gateway_refunds 一行，逐列与入参一致", async () => {
    const result = await backfillRefund(
      pool,
      { ledgerEntryId: "rb-e1", refundId: "re_test_full", amount: 11000, refundedAt: REFUND_AT },
      { confirm: true },
    );

    expect(result).toEqual({
      ok: true,
      dryRun: false,
      shortfall: undefined,
      refund: {
        ledgerEntryId: "rb-e1",
        jobId: "rb-j1",
        paymentIntentId: "pi_rb_1",
        amount: 11000,
        reference: "re_test_full",
        createdAt: REFUND_AT,
      },
    });

    const refunds = (
      await pool.query(
        "SELECT ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at FROM gateway_refunds",
      )
    ).rows;
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toEqual({
      ledger_entry_id: "rb-e1",
      job_id: "rb-j1",
      payment_intent_id: "pi_rb_1",
      // pg 对 bigint 返回字符串
      amount: "11000",
      reference: "re_test_full",
      created_at: REFUND_AT,
    });
    expect(await refundRowCounts()).toEqual({ refunds: 1, shortfalls: 0 });
  });

  it("confirm 部分退款：gateway_refunds 与 gateway_refund_shortfalls 各一行，shortfall 是差额、created_at 都是退款时间", async () => {
    const result = await backfillRefund(
      pool,
      { ledgerEntryId: "rb-e1", refundId: "re_test_part", amount: 6000, refundedAt: REFUND_AT },
      { confirm: true },
    );

    expect(result).toEqual({
      ok: true,
      dryRun: false,
      refund: expect.objectContaining({ amount: 6000 }),
      shortfall: expect.objectContaining({ shortfall: 5000 }),
    });

    const refunds = (await pool.query("SELECT amount, reference, created_at FROM gateway_refunds")).rows;
    expect(refunds).toHaveLength(1);
    expect(Number(refunds[0].amount)).toBe(6000);
    expect(refunds[0].reference).toBe("re_test_part");
    expect((refunds[0].created_at as Date).toISOString()).toBe(REFUND_AT.toISOString());

    const shortfalls = (
      await pool.query(
        "SELECT ledger_entry_id, job_id, payment_intent_id, entry_amount, refunded_amount, shortfall, created_at FROM gateway_refund_shortfalls",
      )
    ).rows;
    expect(shortfalls).toHaveLength(1);
    expect(shortfalls[0]).toEqual({
      ledger_entry_id: "rb-e1",
      job_id: "rb-j1",
      payment_intent_id: "pi_rb_1",
      entry_amount: "11000",
      refunded_amount: "6000",
      shortfall: "5000",
      created_at: REFUND_AT,
    });
    expect(await refundRowCounts()).toEqual({ refunds: 1, shortfalls: 1 });
  });
});

describePg("自动抢单调度规则与手动 Grab 并发（#1953）", () => {
  let pool: Pool;
  let repo: PostgresRepository;
  let clock: FakeClock;
  let autoNotifier: FakeNotifier;

  // 照 auto-grab-rule.test.ts：Auckland 21:00 发布，Time Window 在 48
  // 小时后、同一 Auckland 本地日的 11:00–12:00（周五），落在规则时段
  // 09:00–18:00 内。
  const NOW = new Date("2026-12-08T08:00:00.000Z");
  const START = new Date("2026-12-10T22:00:00.000Z");
  const END = new Date("2026-12-10T23:00:00.000Z");

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
    clock = new FakeClock(NOW);
    autoNotifier = new FakeNotifier();
  });

  afterAll(async () => {
    await pool.end();
  });

  /** 候选 Worker：Mount Eden 资料（到 Ōtāhuhu 约 10.51 km，半径内）。
      general-repair 不要求 Credential，qualifiedCategoryIds 天然合格。 */
  async function candidateWorker(phone: string): Promise<User> {
    const user = await repo.createUser({ phone, role: "worker" });
    await repo.saveWorkerProfile({
      userId: user.id,
      homeSuburb: "Mount Eden",
      homeCity: "Auckland",
      radiusKm: 15,
      categoryIds: ["general-repair"],
      equipment: ["ute", "trailer", "car"],
    });
    return user;
  }

  /** 启用的 serviceArea 规则：general-repair、价格 ≥ 50、全周 09:00–18:00。 */
  function ruleFor(workerId: string): AutoGrabRule {
    return {
      workerId,
      categoryIds: ["general-repair"],
      areaMode: "serviceArea",
      minPriceCents: 5000,
      days: [0, 1, 2, 3, 4, 5, 6],
      startTime: "09:00",
      endTime: "18:00",
      dailyCap: 3,
      minIntervalMinutes: 60,
      enabled: true,
    };
  }

  /** skilled Tier 历史（照 auto-grab-rule.test.ts 的 giveCompletedJobs）：
      10 张过去窗口、两两不重叠的 accepted 单 + 一条 Requester 4.0 评分。 */
  async function giveSkilledHistory(workerId: string, requesterId: string): Promise<void> {
    let lastAssignmentId: string | undefined;
    for (let i = 0; i < 10; i += 1) {
      const day = new Date(NOW.getTime() - (i + 1) * 24 * 3600_000);
      const job = await repo.saveJob({
        requesterId,
        title: `history-${i}`,
        description: { text: "history", lang: "en" },
        price: 10_000,
        timeWindow: { start: day, end: new Date(day.getTime() + 3600_000) },
        status: "open",
        publishedAt: day,
      });
      const claimed = await repo.claimJob(job.id, workerId, day);
      if (claimed === undefined) {
        throw new Error(`前置 claimJob 意外返回 undefined（${i}）`);
      }
      const next = await repo.transitionAssignment(
        { ...claimed, status: "accepted", acceptedAt: day },
        {
          status: "grabbed",
          rejections: 0,
          variations: 0,
          variationPending: false,
          disputed: false,
        },
      );
      if (next === undefined) {
        throw new Error(`前置 transitionAssignment 意外返回 undefined（${i}）`);
      }
      lastAssignmentId = next.id;
    }
    if (lastAssignmentId === undefined) {
      throw new Error("前置历史单缺失");
    }
    await repo.saveRating({
      assignmentId: lastAssignmentId,
      raterSide: "requester",
      raterId: requesterId,
      rateeId: workerId,
      score: 4,
      createdAt: NOW,
    });
  }

  function publishInput(requesterId: string): PublishJobInput {
    return {
      requesterId,
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      // 预置 Category（truncateAll 不清 categories），不要求 Credential。
      categoryId: "general-repair",
      timeWindow: { start: START, end: END },
      address: {
        street: "2/15 Queen St",
        suburb: "Ōtāhuhu",
        city: "Auckland",
        postcode: "1062",
      },
      requiredEquipment: ["ute", "trailer"],
    };
  }

  /** marketplace：withInstantPayment 让发布立即确认成 open；不注
      dueRules——规则由用例直接驱动，才能和手动 Grab 真并发（走
      advanceToNow 会把两者排成先后，抢不到同一原子段）。 */
  function buildMarketplace(): Marketplace {
    return withInstantPayment(
      createMarketplace({
        clock,
        repo,
        payments: new FakePaymentGateway(),
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      }),
    );
  }

  /** 到期时刻的规则那一轮：无 Favorite / Priority 候选，阶段压缩、
      手动时段从发布起算，发布 + 2 分钟整（manualGrabMinutes 默认 2）
      到期。 */
  function dueRound(marketplace: Marketplace): Promise<void> {
    return autoGrabRule({
      repo,
      notifier: autoNotifier,
      settle: () => marketplace,
    })(new Date(NOW.getTime() + 2 * 60_000));
  }

  /** 用另一条连接锁住 Job 行（写法同 #479）：claimJob 在原子段开头
      SELECT … FOR UPDATE，锁着时两边都停在原子段门口，回滚放行后才
      真正竞争同一段条件 UPDATE——不是靠调度的运气交错。 */
  async function holdJobRow(jobId: string): Promise<{
    release: () => Promise<void>;
    holderPid: number;
  }> {
    const holder = await pool.connect();
    let released = false;
    // 幂等：try 里放行一次，finally 兜底再调是空操作。
    const release = async (): Promise<void> => {
      if (released) {
        return;
      }
      released = true;
      await holder.query("ROLLBACK");
      holder.release();
    };
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM jobs WHERE id = $1 FOR UPDATE", [jobId]);
      const holderPid = (
        await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      ).rows[0].pid;
      return { release, holderPid };
    } catch (error) {
      await release();
      throw error;
    }
  }

  /** 用例超时要长过两段锁等待轮询（各 5 秒）：轮询等不到时报的是计数
      断言、finally 能放锁，而不是用例先超时、持锁连接一直挂着拖住后面
      的 truncate。 */
  const LOCK_WAIT_TEST_TIMEOUT_MS = 20_000;

  /** 轮询等本库里停在锁上的会话数到 expected（写法同 #479 的屏障）：
      排除持锁连接自己的 pid、限定 current_database()，并行的其他 PG
      用例不干扰计数。只看 wait_event_type = 'Lock'，不细分 wait_event
      （等行锁时可能是 tuple，也可能是 transactionid）。规则一轮在
      claimJob 之前有很多批量读，什么时候停到门口只能轮询，不能靠固定
      等待。 */
  async function waitForLockWaiters(holderPid: number, expected: number): Promise<void> {
    await vi.waitFor(async () => {
      const { rows } = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database()
           AND pid <> $1
           AND wait_event_type = 'Lock'`,
        [holderPid],
      );
      expect(rows[0].n).toBe(expected);
    }, { timeout: 5_000 });
  }

  /** 持锁期间的停靠核对：本库正好两个会话停在锁上，这张 Job 仍 open、
      还没有它的 Assignment——两边都真的停在原子段门口。claimJob 若不等
      Job 行锁就占单，先到的一方会在这里已经占单（锁等待数也到不了 2），
      这条断言变红。只去掉 SELECT 的 FOR UPDATE 拦不住这条：后面的条件
      UPDATE 照样等在同一把行锁上。 */
  async function expectBothParked(jobId: string, holderPid: number): Promise<void> {
    await waitForLockWaiters(holderPid, 2);
    expect((await repo.getJob(jobId))?.status).toBe("open");
    expect(
      (await repo.listAssignments()).some(
        (assignment) => assignment.jobId === jobId,
      ),
    ).toBe(false);
  }

  it("规则先到、手动 Grab 后到：规则成交，恰好一条 autoGrabbed，手动 Grab 得『no longer open』，账本分录不变", async () => {
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await candidateWorker("+64210000002");
    await giveSkilledHistory(worker.id, requester.id);
    await repo.saveAutoGrabRule(ruleFor(worker.id));
    const manualWorker = await repo.createUser({ phone: "+64210000003", role: "worker" });
    const marketplace = buildMarketplace();
    const job = await marketplace.publishJob(publishInput(requester.id));
    const entriesBefore = await repo.listLedgerEntries();

    const { release, holderPid } = await holdJobRow(job.id);
    let ruleRound: Promise<void>;
    let manualGrab: Promise<Assignment>;
    try {
      // 规则先出发：批量读、筛候选都在锁外完成，claimJob 停在原子段门口。
      ruleRound = dueRound(marketplace);
      // 规则已停在锁上（锁等待数 1）才放手动 Grab 出发：先后由锁等待
      // 证明，不靠固定等待的运气。
      await waitForLockWaiters(holderPid, 1);
      // 手动 Grab 后出发，同样停进门里。
      manualGrab = marketplace.grab(manualWorker.id, job.id);
      await expectBothParked(job.id, holderPid);
      await release();
      await Promise.allSettled([ruleRound, manualGrab]);
    } finally {
      await release();
    }

    // 原子占单：恰好一条 Assignment，Job 到 grabbed。
    const assignments = (await repo.listAssignments()).filter(
      (assignment) => assignment.jobId === job.id,
    );
    expect(assignments).toHaveLength(1);
    const assignment = assignments[0]!;
    expect(assignment.workerId).toBe(worker.id);
    expect((await repo.getJob(job.id))?.status).toBe("grabbed");
    // 和手动 Grab 一样不写账本分录：成交前后逐条相等。
    expect(await repo.listLedgerEntries()).toEqual(entriesBefore);
    // 成交后恰好一条 autoGrabbed 给 Worker，jobId 与 assignmentId 都对。
    expect(autoNotifier.items.map((n) => ({ userId: n.userId, event: n.event }))).toEqual([
      {
        userId: worker.id,
        event: { kind: "autoGrabbed", jobId: job.id, assignmentId: assignment.id },
      },
    ]);
    // 手动 Grab 拿不到占单，按既定错误被拒。
    await expect(manualGrab).rejects.toThrow("no longer open");
  }, LOCK_WAIT_TEST_TIMEOUT_MS);

  it("手动 Grab 先到、规则后到：手动成交，无 autoGrabbed，规则整轮正常返回（单张 Job 失败不冒出），账本分录不变", async () => {
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await candidateWorker("+64210000002");
    await giveSkilledHistory(worker.id, requester.id);
    await repo.saveAutoGrabRule(ruleFor(worker.id));
    const manualWorker = await repo.createUser({ phone: "+64210000003", role: "worker" });
    const marketplace = buildMarketplace();
    const job = await marketplace.publishJob(publishInput(requester.id));
    const entriesBefore = await repo.listLedgerEntries();

    const { release, holderPid } = await holdJobRow(job.id);
    let manualGrab: Promise<Assignment>;
    let ruleRound: Promise<void>;
    try {
      // 手动 Grab 先出发，停在原子段门口。
      manualGrab = marketplace.grab(manualWorker.id, job.id);
      // 手动 Grab 已停在锁上（锁等待数 1）才放规则出发。
      await waitForLockWaiters(holderPid, 1);
      // 规则后出发，同样停进门里。
      ruleRound = dueRound(marketplace);
      await expectBothParked(job.id, holderPid);
      await release();
      await Promise.allSettled([manualGrab, ruleRound]);
    } finally {
      await release();
    }

    const assignments = (await repo.listAssignments()).filter(
      (assignment) => assignment.jobId === job.id,
    );
    expect(assignments).toHaveLength(1);
    expect(assignments[0]!.workerId).toBe(manualWorker.id);
    expect((await repo.getJob(job.id))?.status).toBe("grabbed");
    expect(await repo.listLedgerEntries()).toEqual(entriesBefore);
    // 手动赢：没有 autoGrabbed；「Job 已被抢走」兜在这一单上，规则整轮
    // 正常返回（其他 Job 不受影响）。
    expect(autoNotifier.items).toEqual([]);
    expect(await ruleRound).toBeUndefined();
  }, LOCK_WAIT_TEST_TIMEOUT_MS);
});

/**
 * PostgresWarrantyClaimStore 的 PG 专属用例（#1981）：契约用例（InMemory
 * 与 PG 共有）在上面的契约段，这里补只有真实库能锁住的
 * 部分——两个连接并发发起 Dispute / 发起 vs 另派返修的互斥靠行锁（Web
 * 进程不能用进程内锁，#1981 Watch out），以及 listDisputesByAssignment
 * 的查库次数（验收标准 2）。
 */

describePg("PostgresWarrantyClaimStore 并发加固（#1981）", () => {
  const NOW = CLAIM_NOW;
  let pool: Pool;
  let store: PostgresWarrantyClaimStore;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    store = new PostgresWarrantyClaimStore(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  /**
   * Claim / Dispute 的外键只看 assignments 行（warranty_claims.job_id 与
   * warranty_disputes.job_id 都不设外键），直接插 Assignment 满足外键；
   * 真实流程里 Assignment 一定先于 Claim 存在（写法同契约的
   * seedContractAssignments）。
   */
  async function seedAssignment(id: string) {
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at)
       VALUES ($1, $2, 'worker-1', 'requester-1', 'accepted', $3)`,
      [id, `job-${id}`, NOW],
    );
  }

  /** 字段同契约的 newClaim。 */
  function claimOf(assignmentId: string): NewWarrantyClaim {
    return {
      assignmentId,
      jobId: `job-${assignmentId}`,
      requesterId: "requester-1",
      workerId: "worker-1",
      description: { text: "Leaking again", lang: "en" },
      status: "open",
      raisedAt: NOW,
    };
  }

  /** 验收标准的起点：refused 的 Claim（Dispute 只能对它发起）。 */
  async function seedRefusedClaim(
    assignmentId: string,
  ): Promise<WarrantyClaim> {
    const claim = await store.insert(claimOf(assignmentId));
    const refused = await store.transition(claim.id, ["open"], {
      status: "refused",
      respondedAt: NOW,
    });
    assert(refused !== undefined);
    return refused;
  }

  function disputeOf(claim: WarrantyClaim): NewWarrantyDispute {
    return {
      claimId: claim.id,
      assignmentId: claim.assignmentId,
      jobId: claim.jobId,
      raisedBy: "requester-1",
      raisedAt: NOW,
      statement: { text: "Refused but the tap still leaks", lang: "en" },
      photoRefs: [],
    };
  }

  function repairOf(claim: WarrantyClaim): NewWarrantyRepair {
    return {
      claimId: claim.id,
      jobId: claim.jobId,
      workerId: "worker-repair",
      fee: 5_000,
      status: "assigned",
      assignedBy: "operator-1",
      assignedAt: NOW,
    };
  }

  function capOf(claim: WarrantyClaim): GuaranteeCap {
    return { jobId: claim.jobId, limit: 10_000 };
  }

  function ledger() {
    // transitionWithEntries（#331）写下的账：用共享同一 pool 的仓库读。
    return new PostgresRepository(pool).listLedgerEntries();
  }

  // ---- 验收标准 1：并发发起，claim_id 唯一约束兜底 ----

  it("并发两次 insertDispute（两个连接）：先锁 Assignment 行，claim_id 唯一约束只放一张过，另一张转成 WarrantyDisputeAlreadyExistsError", async () => {
    await seedAssignment("assignment-1");
    const claim = await seedRefusedClaim("assignment-1");

    const poolB = new Pool({ connectionString: pgTestUrl() });
    try {
      const storeB = new PostgresWarrantyClaimStore(poolB);
      const results = await Promise.allSettled([
        store.insertDispute(disputeOf(claim)),
        storeB.insertDispute(disputeOf(claim)),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const failure = rejected[0];
      assert(failure?.status === "rejected");
      expect(failure.reason).toBeInstanceOf(WarrantyDisputeAlreadyExistsError);
      // 只成的那条读得回，未结案的也只有一条
      const saved = fulfilled[0];
      assert(saved?.status === "fulfilled");
      expect((await store.getDisputeByClaim(claim.id))?.id).toBe(
        saved.value.id,
      );
      expect(await store.listOpenDisputes()).toHaveLength(1);
    } finally {
      await poolB.end();
    }
  });

  // ---- 验收标准 3：发起 vs 另派返修在同一把 Assignment 行锁上互斥 ----

  it("insertDispute 先在 Assignment 行锁上排队：锁被另一事务占着时不落库；对方改掉 Claim 状态并提交后，锁后复查拒绝（确定性，不靠时序）", async () => {
    await seedAssignment("assignment-1");
    const claim = await seedRefusedClaim("assignment-1");

    const holder = await pool.connect();
    try {
      // 模拟另派返修先拿到同一行锁：占着锁、在锁内把 Claim 改成 reassigned
      await holder.query("BEGIN");
      await holder.query(
        "SELECT id FROM assignments WHERE id = $1 FOR UPDATE",
        ["assignment-1"],
      );
      await holder.query(
        "UPDATE warranty_claims SET status = 'reassigned' WHERE id = $1",
        [claim.id],
      );

      const poolB = new Pool({ connectionString: pgTestUrl() });
      try {
        const storeB = new PostgresWarrantyClaimStore(poolB);
        let settled = false;
        const pending = storeB.insertDispute(disputeOf(claim)).finally(() => {
          settled = true;
        });
        pending.catch(() => {});
        // 锁没放：发起必须在锁上等着，既没完成也没落库
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(settled).toBe(false);

        await holder.query("COMMIT");
        // 锁放了：发起拿到锁后复查看到 reassigned，抛状态错误、不插行
        await expect(pending).rejects.toBeInstanceOf(WarrantyClaimStateError);
        expect(await store.getDisputeByClaim(claim.id)).toBeUndefined();
      } finally {
        await poolB.end();
      }
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
    }
  });

  it("refused 的 Claim 上发起 Dispute 与另派返修并发（两个连接，多轮）：恰好一边成功，账本始终为空", async () => {
    for (let round = 0; round < 4; round++) {
      const assignmentId = `assignment-${round + 1}`;
      await seedAssignment(assignmentId);
      const claim = await seedRefusedClaim(assignmentId);

      const poolB = new Pool({ connectionString: pgTestUrl() });
      try {
        const storeB = new PostgresWarrantyClaimStore(poolB);
        // 前两轮两边同时起跑，谁先拿到行锁都算数；后两轮让另派先起跑、
        // 等它先占上 Assignment 行锁再发起——「另派赢了」的分支（发起在
        // 锁后复查看到 reassigned）只有这个顺序才走得到，缺了锁后复查
        // 时这几轮必然两边都成功、用例变红。
        const biasAssign = round >= 2;
        const assignPromise = storeB.assignRepair(
          claim.id,
          ["refused", "timedOut"],
          { status: "reassigned" },
          repairOf(claim),
          capOf(claim),
        );
        if (biasAssign) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const disputePromise = store.insertDispute(disputeOf(claim));
        const [disputeResult, assignResult] = await Promise.allSettled([
          disputePromise,
          assignPromise,
        ]);
        assert(disputeResult !== undefined && assignResult !== undefined);
        if (disputeResult.status === "fulfilled") {
          // 发起赢了：另派返回 undefined（PG 的拒绝路径是条件 UPDATE
          // 撞 NOT EXISTS 后 0 行返回 undefined，不抛错），Claim 保持
          // refused、没有返修单
          assert(assignResult.status === "fulfilled");
          expect(assignResult.value).toBeUndefined();
          expect((await store.get(claim.id))?.status).toBe("refused");
          expect(await store.getRepairByClaim(claim.id)).toBeUndefined();
        } else {
          // 另派赢了：发起被拒——锁后复查 Claim 已是 reassigned，
          // 抛 core 的状态错误
          assert(disputeResult.status === "rejected");
          expect(disputeResult.reason).toBeInstanceOf(WarrantyClaimStateError);
          assert(assignResult.status === "fulfilled");
          expect(assignResult.value?.status).toBe("reassigned");
          expect((await store.getRepairByClaim(claim.id))?.status).toBe(
            "assigned",
          );
        }
        // 两条路径都不记账，账本始终为空
        expect(await ledger()).toEqual([]);
      } finally {
        await poolB.end();
      }
    }
  });

  // ---- 验收标准 2：listDisputesByAssignment 的查库次数 ----

  it("listDisputesByAssignment：1 条、3 条、空 Assignment 一次调用都只发一条 SQL（验收标准 2）", async () => {
    for (const id of ["assignment-1", "assignment-2", "assignment-3"]) {
      await seedAssignment(id);
    }
    // assignment-1 三条（同一 Assignment 的多张 Claim 各带一条，前面的
    // 先结案腾位），assignment-2 一条，assignment-3 空
    const claimIds: string[] = [];
    for (const round of [0, 1, 2]) {
      const claim = await seedRefusedClaim("assignment-1");
      await store.insertDispute(disputeOf(claim));
      claimIds.push(claim.id);
      if (round < 2) {
        await store.transition(claim.id, ["refused"], { status: "closed" });
      }
    }
    const one = await seedRefusedClaim("assignment-2");
    await store.insertDispute(disputeOf(one));

    // 造数据完再装 spy：计数的只有被测调用
    const query = vi.spyOn(pool, "query");
    try {
      const rows3 = await store.listDisputesByAssignment("assignment-1");
      expect(query).toHaveBeenCalledTimes(1);
      expect(rows3.map((row) => row.dispute.claimId)).toEqual(claimIds);
      query.mockClear();

      const rows1 = await store.listDisputesByAssignment("assignment-2");
      expect(query).toHaveBeenCalledTimes(1);
      expect(rows1.map((row) => row.dispute.claimId)).toEqual([one.id]);
      query.mockClear();

      // 空的：一条 SQL，返回 []
      expect(await store.listDisputesByAssignment("assignment-3")).toEqual([]);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });

  // ---- 验收标准 3：顺序路径（未结案拦下 / resolved_at 写上后放行）----

  it("assignRepair：Claim 有未结案的 Dispute 返回 undefined，状态、返修单、账本都不动；resolved_at 写上后不拦（验收标准 3）", async () => {
    await seedAssignment("assignment-1");
    const claim = await seedRefusedClaim("assignment-1");
    await store.insertDispute(disputeOf(claim));
    const ledgerBefore = await ledger();

    const blocked = await store.assignRepair(
      claim.id,
      ["refused", "timedOut"],
      { status: "reassigned" },
      repairOf(claim),
      capOf(claim),
    );
    expect(blocked).toBeUndefined();
    expect((await store.get(claim.id))?.status).toBe("refused");
    expect(await store.getRepairByClaim(claim.id)).toBeUndefined();
    expect(await ledger()).toEqual(ledgerBefore);

    // 结案的 Dispute 不拦（验收标准 3）：直接把 resolved_at 写上造数据
    //（裁决与确认流程是 #1337 拆 2-4，还没有走存储的路径）
    await pool.query(
      "UPDATE warranty_disputes SET resolved_at = $1 WHERE claim_id = $2",
      [NOW, claim.id],
    );
    const reassigned = await store.assignRepair(
      claim.id,
      ["refused", "timedOut"],
      { status: "reassigned" },
      repairOf(claim),
      capOf(claim),
    );
    expect(reassigned?.status).toBe("reassigned");
    expect((await store.getRepairByClaim(claim.id))?.status).toBe("assigned");
  });

  it("rejectDisputeVerdict 写下的留痕只允许插入：改写与移除都被拒绝，行原样保留（#3242）", async () => {
    await seedAssignment("assignment-1");
    const claim = await seedRefusedClaim("assignment-1");
    const dispute = await store.insertDispute(disputeOf(claim));
    await store.submitDisputeVerdict(dispute.id, {
      kind: "refund",
      amountCents: 1_000,
      submittedBy: "op-1",
      submittedAt: NOW,
    });
    const rejected = await store.rejectDisputeVerdict(dispute.id, {
      rejectedBy: "op-2",
      expectedSubmittedAt: NOW,
      rejectedAt: NOW,
    });
    assert(rejected !== undefined);

    await expect(
      pool.query(
        "UPDATE warranty_dispute_verdict_rejections SET rejected_by = 'op-x'",
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query("DELETE FROM warranty_dispute_verdict_rejections"),
    ).rejects.toThrow(/append-only/);
    // 触发器拒的是整条语句，行原样保留（amount_cents 走原生 SQL 是
    // bigint 字符串）
    const after = await pool.query(
      "SELECT dispute_id, claim_id, verdict_kind, amount_cents, submitted_by, rejected_by FROM warranty_dispute_verdict_rejections",
    );
    expect(after.rows).toHaveLength(1);
    expect(after.rows[0]).toEqual({
      dispute_id: dispute.id,
      claim_id: claim.id,
      verdict_kind: "refund",
      amount_cents: "1000",
      submitted_by: "op-1",
      rejected_by: "op-2",
    });
  });

  it("留痕与清列在同一个事务里（#3242）：留痕插入被表的 CHECK 拒时整个驳回回滚，裁决四列原样、留痕也没有", async () => {
    await seedAssignment("assignment-1");
    const claim = await seedRefusedClaim("assignment-1");
    const dispute = await store.insertDispute(disputeOf(claim));
    await store.submitDisputeVerdict(dispute.id, {
      kind: "refund",
      amountCents: 1_000,
      submittedBy: "op-1",
      submittedAt: NOW,
    });
    // 绕过 core 造出 verdict_kind = 'refund' 但 amount_cents 为 NULL 的
    // 坏行：留痕表的 CHECK（refund 必须带金额）会拒这次的留痕插入。
    // 留痕与清列不在同一个事务里的实现（先清列后插留痕、或各自提交）
    // 会把四列清掉——这条用例变红。
    await pool.query(
      "UPDATE warranty_disputes SET amount_cents = NULL WHERE id = $1",
      [dispute.id],
    );

    // 留痕插入撞 CHECK，驳回整体报错（报错文案被 drizzle 包装，不比对外
    // 层文本；回滚状态看下面的断言）
    await expect(
      store.rejectDisputeVerdict(dispute.id, {
        rejectedBy: "op-2",
        expectedSubmittedAt: NOW,
        rejectedAt: NOW,
      }),
    ).rejects.toThrow();
    // 裁决四列原样（没被清）
    const after = await pool.query<{
      verdict_kind: string | null;
      submitted_by: string | null;
    }>(
      "SELECT verdict_kind, submitted_by FROM warranty_disputes WHERE id = $1",
      [dispute.id],
    );
    expect(after.rows[0]?.verdict_kind).toBe("refund");
    expect(after.rows[0]?.submitted_by).toBe("op-1");
    const rejectionRows = await pool.query(
      "SELECT * FROM warranty_dispute_verdict_rejections",
    );
    expect(rejectionRows.rows).toEqual([]);
  });

  it("submit 列被绕过 core 改坏（verdict_kind 置 NULL 但提交人、时刻还在）时驳回按没提交过处理：返回 undefined、四列没被清、也不留痕（fail-closed，#3242）", async () => {
    await seedAssignment("assignment-1");
    const claim = await seedRefusedClaim("assignment-1");
    const dispute = await store.insertDispute(disputeOf(claim));
    await store.submitDisputeVerdict(dispute.id, {
      kind: "reject",
      submittedBy: "op-1",
      submittedAt: NOW,
    });
    // 绕过 core 只把 verdict_kind 改成 NULL：表的 CHECK 挡不住这个组合
    //（旧的单条 UPDATE 只看 submitted_at / submitted_by，会把四列清掉）；
    // 留痕表的 verdict_kind 是 NOT NULL，没法照抄这种坏行，新实现锁内
    // 判「没提交过」，什么都不写（写法同 PostgresDisputeStore 的 #2559
    // 收窄，fail-closed）。
    await pool.query(
      "UPDATE warranty_disputes SET verdict_kind = NULL WHERE id = $1",
      [dispute.id],
    );

    const rejected = await store.rejectDisputeVerdict(dispute.id, {
      rejectedBy: "op-2",
      expectedSubmittedAt: NOW,
      rejectedAt: NOW,
    });
    expect(rejected).toBeUndefined();
    const after = await pool.query<{ submitted_at: Date | null }>(
      "SELECT submitted_at FROM warranty_disputes WHERE id = $1",
      [dispute.id],
    );
    expect(after.rows[0]?.submitted_at).toEqual(NOW);
    const rejectionRows = await pool.query(
      "SELECT * FROM warranty_dispute_verdict_rejections",
    );
    expect(rejectionRows.rows).toEqual([]);
  });
});

// notifyJobListChanged 是 PostgresRepository 与调度进程开放阶段推送规则
// （#1230 / #1231）共用的「列表有变化」信号：真的经 PG 发到 job_opened、
// payload 是 jobId；发送失败只记日志、不抛（不能拖垮调用它的规则 / 业务
// 方法）。只用 pg_notify，不碰任何表，所以不跑迁移、不清表。
describePg("notifyJobListChanged 发出 job_opened NOTIFY（#1231）", () => {
  let pool: Pool;

  beforeAll(() => {
    pool = new Pool({ connectionString: pgTestUrl() });
  });

  afterAll(async () => {
    await pool.end();
  });

  it("另开连接 LISTEN job_opened，收到 payload 为 jobId 的通知", async () => {
    const client = new Client({ connectionString: pgTestUrl() });
    // 不挂 error 监听时连接错误会变成未处理事件、让进程退出。
    client.on("error", () => {});
    const received: { channel: string; payload: string | undefined }[] = [];
    try {
      await client.connect();
      await client.query(`LISTEN ${JOB_OPENED_CHANNEL}`);
      client.on("notification", (message) => {
        received.push({ channel: message.channel, payload: message.payload });
      });
      await notifyJobListChanged(pool, "job-phase-1");
      await vi.waitFor(() =>
        expect(received).toEqual([
          { channel: "job_opened", payload: "job-phase-1" },
        ]),
      );
    } finally {
      await client.end();
    }
  });
});

// 种子 / e2e 的核验记录写入（#2518）：ensureSeedVerified 经 pgSeedIdentity
// 落库。放在唯一允许连测试库的本文件（#129 守卫）——实现指引写的
// seed-identity.test.ts 会踩守卫，见本票 sandcastle:decided 评论。
describePg("seed 的核验记录（#2518：ensureSeedVerified / pgSeedIdentity）", () => {
  let pool: Pool;
  let identity: ReturnType<typeof pgSeedIdentity>;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    identity = pgSeedIdentity(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("ensureSeedVerified 写一条 verified、未过期且证件照已删的记录，再调一次不新增（幂等）", async () => {
    // worker_id 有指向 users 的外键：先建 Worker（写法照上面的契约夹具）。
    await pool.query(
      "INSERT INTO users (id, phone, role, created_at) VALUES ('seed-identity-worker-1', '+6421000001', 'worker', now())",
    );
    const now = new Date();
    await ensureSeedVerified(identity, "seed-identity-worker-1", now);

    const today = localDayKey(now);
    const latest = await identity.store.latestFor("seed-identity-worker-1");
    expect(latest?.status).toBe("verified");
    // #2756：工作权利写入的是新西兰公民（PG 路径同 InMemory）。
    expect(latest?.workRightsType).toBe("citizen");
    // 到期日是今天加 5 年，晚于今天（未过期）。
    expect(latest && latest.expiresOn > today).toBe(true);
    // 占位 photo ref 是非 UUID 的固定值（seed- 前缀 + Worker id）。
    expect(latest?.idPhotoRef).toBe("seed-id-photo-seed-identity-worker-1");
    expect(latest?.selfieRef).toBe("seed-selfie-seed-identity-worker-1");
    // markIdPhotoDeleted 落库：id_photo_deleted_at 已置上。
    expect(latest?.idPhotoDeletedAt).toBeDefined();

    // 幂等：已是 verified 且未过期，再调一次不提交新记录。
    await ensureSeedVerified(identity, "seed-identity-worker-1", new Date());
    const count = await pool.query(
      "SELECT count(*)::int AS n FROM worker_identity_verifications WHERE worker_id = $1",
      ["seed-identity-worker-1"],
    );
    expect(count.rows[0].n).toBe(1);
  });
});

// 大 id 列表走单个数组参数（#3789 拆 1，#3860）：奖金候选页按 Worker 收集
// 的 Assignment / Job id 当月约 6000 个，`IN ($1, $2, …)` 一个 id 一个绑定
// 参数，参数个数随 id 数线性涨，超过 PG 单条语句 65,535 个绑定参数的上限
// 直接报错；改成 `= ANY($n::text[])` 后整份 id 列表是同一个参数。这里用
// 70,000 个形状合法但不存在的 id 调用（要能过 plausibleIds /
// isPlausibleId 的形状过滤，否则会被先滤掉、测不到绑定参数上限），断言：
// 不报错、只返回真实存在的行、id 列表只占一个绑定参数。守卫 #129：连库
// 用例放本文件。
describePg("大 id 列表走单个数组参数（#3789）", () => {
  /** 超过 PG 单条语句 65,535 个绑定参数的上限（改前必报错）。 */
  const BIG = 70_000;
  const AT = new Date("2026-11-10T08:00:00.000Z");
  /** 与 Assignment 各个时刻都不重叠的月份窗口：只让 id 条件命中。 */
  const OUTSIDE = {
    from: new Date("2030-01-01T00:00:00.000Z"),
    to: new Date("2030-02-01T00:00:00.000Z"),
  };
  let pool: Pool;
  let repo: PostgresRepository;
  let store: PostgresDisputeStore;
  /** Recovery 事件的批量读（#3862）与败诉事件同一个池。 */
  let claimStore: PostgresWarrantyClaimStore;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
    store = new PostgresDisputeStore(pool);
    claimStore = new PostgresWarrantyClaimStore(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  /** 形状合法（[A-Za-z0-9_-]，过得了 plausibleIds / isPlausibleId）但
   *  不存在的 id。 */
  function missingIds(prefix: string): string[] {
    return Array.from({ length: BIG }, (_, n) => `${prefix}-missing-${n}`);
  }

  /** 调一次被测方法，返回结果和它发出的那一条 SQL（文本与参数）。 */
  async function runOnce<T>(call: () => Promise<T>) {
    const query = vi.spyOn(pool, "query");
    try {
      const result = await call();
      expect(query).toHaveBeenCalledTimes(1);
      const [first] = query.mock.calls;
      assert(first !== undefined);
      return { result, ...sqlAndValuesOf(first) };
    } finally {
      query.mockRestore();
    }
  }

  /** SQL 里「列 = ANY($n::text[])」条件的个数。 */
  function arrayConditions(text: string): number {
    return (text.match(/= ANY\(\$\d+::text\[\]\)/g) ?? []).length;
  }

  /** SQL 的参数里除日期、裁定类型这类 fixed 个固定参数外，每份 id 列表
   *  是同一个数组参数：参数个数等于 fixed + 列表个数（不再是每份列表一个
   *  id 一个参数），数组内容与传入的一致。 */
  function expectArrayParams(
    sql: { text: string; values: unknown[] },
    fixed: number,
    ...lists: string[][]
  ) {
    expect(arrayConditions(sql.text)).toBe(lists.length);
    expect(sql.values).toHaveLength(fixed + lists.length);
    expect(sql.values.filter((value) => Array.isArray(value))).toEqual(lists);
  }

  /** 三张 Job 各一条 Assignment；每张 Job 各两条带 jobId 的分录，另有
   *  一条不带 jobId；裁定事件：甲、丙误判成立（计入），乙维持（不计入）。
   *  只返回 id，用例按 id 断言。 */
  async function seed() {
    const jobIds: string[] = [];
    const assignmentIds: string[] = [];
    const entryIdsByJob: string[][] = [];
    for (const [n, name] of ["甲", "乙", "丙"].entries()) {
      const job = await repo.saveJob(openJob(`大 id 列表 ${name}`));
      jobIds.push(job.id);
      // 三张 Job 是同一个 Time Window：各换一名 Worker，不然时间重叠被拒。
      const assignment = await repo.claimJob(job.id, `worker-${n}`, AT);
      assert(assignment !== undefined);
      assignmentIds.push(assignment.id);
      const entryIds: string[] = [];
      for (const memo of ["托管进账", "全额退款"]) {
        const entry = await repo.appendLedgerEntry({
          at: new Date(AT.getTime() + entryIds.length * 1000),
          from: `SECURED:${job.id}`,
          to: "REQUESTER:requester-1",
          amount: 1000 + n,
          jobId: job.id,
          memo,
        });
        entryIds.push(entry.id);
      }
      entryIdsByJob.push(entryIds);
    }
    await repo.appendLedgerEntry({
      at: new Date(AT.getTime() + 10_000),
      from: "SECURED:not-in-any-list",
      to: "REQUESTER:requester-1",
      amount: 999,
      memo: "不带 jobId 的分录",
    });
    await pool.query(
      `INSERT INTO no_show_verdict_events (assignment_id, verdict_kind, operator_id, at)
       VALUES ($1, 'noShowOverturned', 'operator-1', $4),
              ($2, 'noShowUpheld', 'operator-1', $4),
              ($3, 'noShowOverturned', 'operator-1', $4)`,
      [assignmentIds[0], assignmentIds[1], assignmentIds[2], AT],
    );
    return { jobIds, assignmentIds, entryIdsByJob };
  }

  it("getJobsByIds：70,000 个 id 不报错，只返回真实存在的 Job，id 列表只占一个绑定参数", async () => {
    const { jobIds } = await seed();
    // 真实 id 夹在不存在 id 的中间、重复传一次：只有 Job 甲、乙在列表里
    //（丙不在），重复的 id 不重复返回，按 seq 升序。
    const ids = [jobIds[0], ...missingIds("job"), jobIds[1], jobIds[0]];
    const { result, ...sql } = await runOnce(() => repo.getJobsByIds(ids));

    expect(result.map((job) => job.id)).toEqual([jobIds[0], jobIds[1]]);
    expectArrayParams(sql, 0, ids);
  });

  it("listLedgerEntriesForJobs：70,000 个 jobId 不报错，只返回这些 Job 的分录，jobId 列表只占一个绑定参数", async () => {
    const { jobIds, entryIdsByJob } = await seed();
    // 只有 Job 甲、丙在列表里（乙不在）；不带 jobId 的分录不匹配。
    const jobIdsAsked = [jobIds[0], ...missingIds("ledger"), jobIds[2]];
    const { result, ...sql } = await runOnce(() =>
      repo.listLedgerEntriesForJobs(jobIdsAsked),
    );

    expect(result.map((entry) => entry.id)).toEqual([
      ...entryIdsByJob[0],
      ...entryIdsByJob[2],
    ]);
    expectArrayParams(sql, 0, jobIdsAsked);
  });

  it("listAssignmentsForBonusMonth：70,000 个 id、70,000 个 jobId 各自和同时传入都不报错，只返回列表里的 Assignment，每个列表只占一个绑定参数", async () => {
    const { jobIds, assignmentIds } = await seed();
    const ids = [...missingIds("assignment"), assignmentIds[0]];
    const jobIdsAsked = [jobIds[1], ...missingIds("job")];
    // 月份窗口落在所有 Assignment 之外：时间条件一条都不命中，只看 id /
    // jobId 条件。6 个固定参数是三段时间条件的 from / to。
    const byIds = await runOnce(() =>
      repo.listAssignmentsForBonusMonth({
        ...OUTSIDE,
        ids,
        jobIds: [],
      }),
    );
    expect(byIds.result.map((assignment) => assignment.id)).toEqual([
      assignmentIds[0],
    ]);
    expectArrayParams(byIds, 6, ids);

    const byJobIds = await runOnce(() =>
      repo.listAssignmentsForBonusMonth({
        ...OUTSIDE,
        ids: [],
        jobIds: jobIdsAsked,
      }),
    );
    expect(byJobIds.result.map((assignment) => assignment.id)).toEqual([
      assignmentIds[1],
    ]);
    expectArrayParams(byJobIds, 6, jobIdsAsked);

    const byBoth = await runOnce(() =>
      repo.listAssignmentsForBonusMonth({
        ...OUTSIDE,
        ids,
        jobIds: jobIdsAsked,
      }),
    );
    expect(byBoth.result.map((assignment) => assignment.id)).toEqual([
      assignmentIds[0],
      assignmentIds[1],
    ]);
    expectArrayParams(byBoth, 6, ids, jobIdsAsked);
  });

  it("overturnedNoShowAssignmentIds：70,000 个 id 不报错，只返回列表里误判成立的 Assignment，id 列表只占一个绑定参数", async () => {
    const { assignmentIds } = await seed();
    // 只有 Assignment 甲（误判成立）、乙（维持）在列表里：丙也是误判
    // 成立但不在列表里，不返回。
    const ids = [assignmentIds[0], ...missingIds("verdict"), assignmentIds[1]];
    const { result, ...sql } = await runOnce(() =>
      store.overturnedNoShowAssignmentIds(ids),
    );

    expect([...result]).toEqual([assignmentIds[0]]);
    // 1 个固定参数是裁定类型 verdict_kind。
    expectArrayParams(sql, 1, ids);
  });

  it("lossEventsForWorkers：70,000 个 id 不报错，只返回列表里工人的败诉事件，id 列表只占一个绑定参数（#3861）", async () => {
    const { assignmentIds } = await seed();
    // 败诉事件：甲（worker-0）、丙（worker-2）各一条，乙（worker-1）没有。
    await pool.query(
      `INSERT INTO dispute_loss_events (assignment_id, worker_id, at)
       VALUES ($1, 'worker-0', $3), ($2, 'worker-2', $3)`,
      [assignmentIds[0], assignmentIds[2], AT],
    );
    // 只有甲、乙在列表里（丙不在）：返回甲的一条；乙没有事件，不出现在
    // Map 里。
    const ids = ["worker-0", ...missingIds("loss"), "worker-1"];
    const { result, ...sql } = await runOnce(() =>
      store.lossEventsForWorkers(ids),
    );

    expect(result).toEqual(
      new Map([
        [
          "worker-0",
          [{ workerId: "worker-0", assignmentId: assignmentIds[0], at: AT }],
        ],
      ]),
    );
    expectArrayParams(sql, 0, ids);
  });

  it("recoveryEventsForWorkers：70,000 个 id 不报错，只返回列表里工人的 Recovery 事件，id 列表只占一个绑定参数（#3862）", async () => {
    const { assignmentIds } = await seed();
    // Recovery 事件：甲（worker-0）、丙（worker-2）各一条，乙（worker-1）
    // 没有。事件只追加、不设外键，claim_id 借用 Assignment id 当区分值。
    await pool.query(
      `INSERT INTO warranty_recovery_events (claim_id, worker_id, cause, source, at)
       VALUES ($1, 'worker-0', 'refused', 'guarantee', $3),
              ($2, 'worker-2', 'timedOut', 'guarantee', $3)`,
      [assignmentIds[0], assignmentIds[2], AT],
    );
    // 只有甲、乙在列表里（丙不在）：返回甲的一条；乙没有事件，不出现在
    // Map 里。
    const ids = ["worker-0", ...missingIds("recovery"), "worker-1"];
    const { result, ...sql } = await runOnce(() =>
      claimStore.recoveryEventsForWorkers(ids),
    );

    expect(result).toEqual(
      new Map([
        [
          "worker-0",
          [
            {
              claimId: assignmentIds[0],
              workerId: "worker-0",
              cause: "refused",
              source: "guarantee",
              at: AT,
            },
          ],
        ],
      ]),
    );
    expectArrayParams(sql, 0, ids);
  });
});

// loadBonusCandidates 的 PG 集成测试（#2818；守卫 #129 规定连库用例只能
// 放本文件）：起真库，按 5 条条件造一组数据（每人各踩中一条被排除的条
// 件，剩下的入名单），断言最终行、合计与「查库次数固定」（验收标准 3）：
// 名单的全量读取各一次，Assignment 在名单加载走按月的窄查询 1 次
//（#3545，不整表读）+ 批量 Reliability 内部按工人批量读 1 次（#3544），
// Tier 输入改成只按候选人的 id 读（#3864，listWorkerTierInputsFor 1 次），
// 不随数据量增长。
describePg("loadBonusCandidates（#2818 Bonus 候选名单，PG）", () => {
  // 2026-12-07 15:00（NZDT）：报表在月末次周跑的时点，目标月份是 2026-11
  //（defaultBonusMonth 的口径）。12 月的事件都是「本月」，用来验证条件
  // 2–5 按目标月份筛，本月的新劣迹不排除上月的名单。
  const MONTH = "2026-11";
  const NOW = new Date("2026-12-07T02:00:00.000Z");

  let pool: Pool;
  let repo: PostgresRepository;
  let clock: FakeClock;
  let disputes: ReturnType<typeof createDisputes>;

  // 查库计数（验收标准 3）：直接盖在共享 repo 实例上（遮住原型方法），
  // 名单加载与批量 Reliability 内部的读取都经过同一个计数器；造数的命令
  // 不用这些读方法，计数只反映 loadBonusCandidates 本身。整表读
  //（listAssignments / listJobs / listLedgerEntries / disputesListAll）与
  // GUARANTEE 全户读（listLedgerEntriesForAccounts，#3863 换成按月窄读）
  // 留在计数里、断言 0 次（#3545、#3620、#3863 去掉）。Tier 输入的整表
  // 聚合（listWorkerTierInputs，#3864 换成只查候选人的窄读）同理。
  const calls: Record<string, number> = {
    listAssignments: 0,
    listAssignmentsForBonusMonth: 0,
    listAssignmentsForWorkers: 0,
    listJobs: 0,
    listLedgerEntries: 0,
    getJobsByIds: 0,
    listLedgerEntriesForJobs: 0,
    listLedgerEntriesForAccounts: 0,
    listGuaranteeRefundEntriesBetween: 0,
    listWorkersWithBan: 0,
    listWorkerTierInputs: 0,
    listWorkerTierInputsFor: 0,
    listTierRules: 0,
    disputesListAll: 0,
    disputesListFinanceConfirmedRefundsBetween: 0,
    disputesOverturnedNoShowAssignmentIds: 0,
    getReliabilities: 0,
  };
  let reliabilitiesIds: string[] = [];
  // Tier 窄读（#3864）收到的 Worker id。
  let tierInputIds: string[] = [];

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
    const patchable = repo as unknown as Record<string, unknown>;
    for (const method of [
      "listAssignments",
      "listAssignmentsForBonusMonth",
      "listAssignmentsForWorkers",
      "listJobs",
      "listLedgerEntries",
      "getJobsByIds",
      "listLedgerEntriesForJobs",
      "listLedgerEntriesForAccounts",
      "listGuaranteeRefundEntriesBetween",
      "listWorkersWithBan",
      "listWorkerTierInputs",
      "listTierRules",
    ] as const) {
      const original = repo[method] as (...args: unknown[]) => unknown;
      patchable[method] = (...args: unknown[]) => {
        calls[method] += 1;
        return original.apply(repo, args);
      };
    }
    // Tier 窄读（#3864）除了计数，还记下收到的 Worker id（同 getReliabilities）。
    const listWorkerTierInputsFor = repo.listWorkerTierInputsFor.bind(repo);
    patchable.listWorkerTierInputsFor = (workerIds: readonly string[]) => {
      calls.listWorkerTierInputsFor += 1;
      tierInputIds = [...workerIds];
      return listWorkerTierInputsFor(workerIds);
    };
    clock = new FakeClock(NOW);
    disputes = createDisputes({
      clock,
      repo,
      store: new PostgresDisputeStore(pool),
      photos: new InMemoryPhotoStore(),
    });
  });

  beforeEach(async () => {
    for (const key of Object.keys(calls)) calls[key] = 0;
    reliabilitiesIds = [];
    tierInputIds = [];
    await truncateAll(pool);
    await seedScenario();
  });

  afterAll(async () => {
    // truncateAll 不清 tier_rules：下面的用例把 skilled 档降到 2 单，
    // 不恢复会留在共用测试库里，让后续「listTierRules 返回默认四行」变红。
    await repo.saveTierRules(DEFAULT_TIER_RULES.map((rule) => ({ ...rule })));
    await pool.end();
  });

  /** publish → grab 的半张单，返回快照供后续条件转移。 */
  async function seedGrabbed(
    workerId: string,
    price: number,
    window: { start: Date; end: Date },
    publishedAt: Date,
    grabbedAt: Date,
  ): Promise<Assignment> {
    const job = await repo.saveJob({
      requesterId: "requester-1",
      title: "Bonus scenario",
      description: { text: "seed", lang: "en" },
      price,
      timeWindow: window,
      status: "open",
      publishedAt,
    });
    const claimed = await repo.claimJob(job.id, workerId, grabbedAt);
    if (claimed === undefined) {
      throw new Error(`claim failed for ${workerId}`);
    }
    return claimed;
  }

  const FROM_GRABBED = {
    status: "grabbed" as const,
    rejections: 0,
    variations: 0,
    variationPending: false,
    disputed: false,
  };

  async function seedScenario(): Promise<void> {
    // Worker 都要真建（listWorkersWithBan 从 users 出显示名与 Ban）。
    const workers: Array<[id: string, displayName: string]> = [
      ["w-ok", "Olive Okay"],
      ["w-low", "Low Reliability"],
      ["w-noshow", "No Show Nova"],
      ["w-abandon", "Wasteful Wanda"],
      ["w-dispute", "Disputed Dan"],
      ["w-guarantee", "Guaranteed Gwen"],
      ["w-banned", "Banned Bob"],
      ["w-susp", "Suspended Sue"],
    ];
    for (const [n, [id, displayName]] of workers.entries()) {
      await repo.createUser({
        id,
        phone: `+642200000${n + 1}`,
        role: "worker",
        displayName,
      });
    }
    // 裁决的提交与确认是两个人（四眼原则，#1512）。
    await repo.createUser({ id: "op-gen-1", phone: "+6423000001", role: "operator" });
    await repo.createUser({
      id: "op-fin-1",
      phone: "+6423000002",
      role: "operator",
      operatorPermission: "finance",
    });

    // Tier 规则降到「skilled = 2 完成单」：不然 seed 十张单才能测出
    // 非 newcomer 的 Tier。其余三档不动（门槛单调仍成立）。
    const rules = DEFAULT_TIER_RULES.map((rule) => ({ ...rule }));
    rules[1] = {
      tier: "skilled",
      minCompletedJobs: 2,
      minAverageRating: null,
      requiresCredential: false,
      maxConcurrentAssignments: 5,
    };
    await repo.saveTierRules(rules);
    // 只有 w-ok 存资料：Tier 输入（#3864 起走 listWorkerTierInputsFor）只
    // 返回有资料的人，w-low 落到零统计兜底（newcomer）。
    await repo.saveWorkerProfile({
      userId: "w-ok",
      homeSuburb: "Mount Eden",
      homeCity: "Auckland",
      radiusKm: 15,
      categoryIds: ["general-repair"],
      equipment: [],
    });

    // —— 11 月（NZDT = UTC+13）：所有「完成」都在目标月份 ——
    const publishedNov = new Date("2026-11-14T22:00:00.000Z");
    const grabbedNov = new Date("2026-11-14T23:00:00.000Z");
    const novWindow = {
      start: new Date("2026-11-19T20:00:00.000Z"),
      end: new Date("2026-11-19T23:00:00.000Z"),
    };

    // w-ok：2 张完成单（11 月 20 / 24 日，NZ 本地），Service Fee 净入账
    // 700 + 250（j-ok1 有一笔转出 100 的退费，按净额算）。
    const aOk1 = await seedGrabbed("w-ok", 10_000, novWindow, publishedNov, grabbedNov);
    await repo.transitionAssignment(
      { ...aOk1, status: "accepted", acceptedAt: new Date("2026-11-19T22:00:00.000Z") },
      FROM_GRABBED,
    );
    const aOk2 = await seedGrabbed(
      "w-ok",
      5_000,
      {
        start: new Date("2026-11-23T20:00:00.000Z"),
        end: new Date("2026-11-23T23:00:00.000Z"),
      },
      publishedNov,
      grabbedNov,
    );
    await repo.transitionAssignment(
      { ...aOk2, status: "accepted", acceptedAt: new Date("2026-11-23T22:00:00.000Z") },
      FROM_GRABBED,
    );

    // w-low：1 张完成单 + 12 月两次弃单（afterStart，各扣 30 → 40 分，
    // reliabilityLow 不排除）。
    const aLow = await seedGrabbed("w-low", 8_000, novWindow, publishedNov, grabbedNov);
    await repo.transitionAssignment(
      { ...aLow, status: "accepted", acceptedAt: new Date("2026-11-19T21:00:00.000Z") },
      FROM_GRABBED,
    );

    // w-noshow：1 张完成单 + 11 月一张被判 No-show（条件 2 排除）。
    const aNoShow = await seedGrabbed("w-noshow", 6_000, novWindow, publishedNov, grabbedNov);
    await repo.transitionAssignment(
      { ...aNoShow, status: "accepted", acceptedAt: new Date("2026-11-19T22:00:00.000Z") },
      FROM_GRABBED,
    );
    const aNoShowRow = await seedGrabbed(
      "w-noshow",
      3_000,
      {
        start: new Date("2026-11-20T20:00:00.000Z"),
        end: new Date("2026-11-20T23:00:00.000Z"),
      },
      publishedNov,
      grabbedNov,
    );
    await repo.transitionAssignment(
      {
        ...aNoShowRow,
        status: "withdrawn",
        noShowAt: new Date("2026-11-20T22:30:00.000Z"),
      },
      FROM_GRABBED,
    );

    // w-abandon：1 张完成单 + 11 月一次弃单（条件 3 排除，任何档位）。
    const aAbandon = await seedGrabbed("w-abandon", 7_000, novWindow, publishedNov, grabbedNov);
    await repo.transitionAssignment(
      { ...aAbandon, status: "accepted", acceptedAt: new Date("2026-11-19T22:00:00.000Z") },
      FROM_GRABBED,
    );
    const aAbandonRow = await seedGrabbed(
      "w-abandon",
      3_000,
      {
        start: new Date("2026-11-20T20:00:00.000Z"),
        end: new Date("2026-11-20T23:00:00.000Z"),
      },
      publishedNov,
      grabbedNov,
    );
    await repo.transitionAssignment(
      {
        ...aAbandonRow,
        status: "withdrawn",
        abandonedAt: new Date("2026-11-21T21:00:00.000Z"),
      },
      FROM_GRABBED,
    );

    // w-dispute：1 张完成单，11 月被裁决全退 Requester 且财务确认
    //（条件 4 的 Acceptance 一半；提交与确认是两个人）。
    const aDisp = await seedGrabbed("w-dispute", 9_000, novWindow, publishedNov, grabbedNov);
    const aDispAccepted = await repo.transitionAssignment(
      { ...aDisp, status: "accepted", acceptedAt: new Date("2026-11-19T22:00:00.000Z") },
      FROM_GRABBED,
    );
    if (aDispAccepted === undefined) throw new Error("accept failed for w-dispute");
    const aDispDisputed = await repo.transitionAssignment(
      {
        ...aDispAccepted,
        status: "disputed",
        disputedAt: new Date("2026-11-24T21:00:00.000Z"),
      },
      {
        status: "accepted",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
    );
    if (aDispDisputed === undefined) throw new Error("dispute transition failed");
    clock.set(new Date("2026-11-25T21:00:00.000Z"));
    await disputes.ensure(aDispDisputed.id);
    await disputes.submitMoneyVerdict("op-gen-1", aDispDisputed.id, {
      kind: "refundRequester",
    });
    clock.set(new Date("2026-11-26T21:00:00.000Z"));
    await disputes.confirmVerdict("op-fin-1", aDispDisputed.id);

    // w-guarantee：1 张完成单 + 11 月质保期 Guarantee 赔付 Requester
    //（条件 4 的质保一半，GUARANTEE → REQUESTER:*）。
    const aGua = await seedGrabbed(
      "w-guarantee",
      12_000,
      {
        start: new Date("2026-11-17T20:00:00.000Z"),
        end: new Date("2026-11-17T23:00:00.000Z"),
      },
      publishedNov,
      grabbedNov,
    );
    await repo.transitionAssignment(
      { ...aGua, status: "accepted", acceptedAt: new Date("2026-11-17T22:00:00.000Z") },
      FROM_GRABBED,
    );

    // w-banned：1 张完成单 + 11 月末被无限期 Ban（条件 5 的 Ban 一半）。
    const aBan = await seedGrabbed("w-banned", 4_000, novWindow, publishedNov, grabbedNov);
    await repo.transitionAssignment(
      { ...aBan, status: "accepted", acceptedAt: new Date("2026-11-19T22:00:00.000Z") },
      FROM_GRABBED,
    );
    await repo.banWorker({
      workerId: "w-banned",
      operatorId: "op-gen-1",
      reason: "scenario",
      expiresAt: null,
      at: new Date("2026-11-28T20:00:00.000Z"),
    });

    // w-susp：1 张完成单 + 12 月 7 天内 3 次弃单 → 停接到 12 月 13 日，
    // NOW（12 月 7 日）仍在停接期（条件 5 的停接一半）。
    const aSusp = await seedGrabbed("w-susp", 5_000, novWindow, publishedNov, grabbedNov);
    await repo.transitionAssignment(
      { ...aSusp, status: "accepted", acceptedAt: new Date("2026-11-19T22:00:00.000Z") },
      FROM_GRABBED,
    );

    // —— 12 月（本月）的弃单：只影响 Reliability，不影响 11 月名单 ——
    const publishedDec = new Date("2026-12-01T22:00:00.000Z");
    const grabbedDec = new Date("2026-12-01T23:00:00.000Z");
    async function seedDecemberAbandon(
      workerId: string,
      start: Date,
      abandonedAt: Date,
    ): Promise<void> {
      const claimed = await seedGrabbed(
        workerId,
        1_000,
        { start, end: new Date(start.getTime() + 3 * 60 * 60 * 1000) },
        publishedDec,
        grabbedDec,
      );
      await repo.transitionAssignment(
        { ...claimed, status: "withdrawn", abandonedAt },
        FROM_GRABBED,
      );
    }
    // w-low：两次 afterStart（窗口开始后弃），扣 60 → 40 分。
    await seedDecemberAbandon(
      "w-low",
      new Date("2026-12-04T19:00:00.000Z"),
      new Date("2026-12-04T20:00:00.000Z"),
    );
    await seedDecemberAbandon(
      "w-low",
      new Date("2026-12-06T19:00:00.000Z"),
      new Date("2026-12-06T20:00:00.000Z"),
    );
    // w-susp：7 天内第三次，停接到 12 月 13 日。
    await seedDecemberAbandon(
      "w-susp",
      new Date("2026-12-03T19:00:00.000Z"),
      new Date("2026-12-03T20:00:00.000Z"),
    );
    await seedDecemberAbandon(
      "w-susp",
      new Date("2026-12-04T19:00:00.000Z"),
      new Date("2026-12-04T20:00:00.000Z"),
    );
    await seedDecemberAbandon(
      "w-susp",
      new Date("2026-12-05T19:00:00.000Z"),
      new Date("2026-12-05T20:00:00.000Z"),
    );

    // —— 账本：Service Fee 按净入账，j-ok1 的退费把净额压到 700 ——
    await repo.appendLedgerEntry({
      at: new Date("2026-11-20T23:00:00.000Z"),
      from: `SECURED:${aOk1.jobId}`,
      to: "FEE",
      amount: 800,
      jobId: aOk1.jobId,
      memo: "service fee",
    });
    await repo.appendLedgerEntry({
      at: new Date("2026-11-20T23:30:00.000Z"),
      from: "FEE",
      to: "REQUESTER:requester-1",
      amount: 100,
      jobId: aOk1.jobId,
      memo: "fee refund",
    });
    await repo.appendLedgerEntry({
      at: new Date("2026-11-24T23:00:00.000Z"),
      from: `SECURED:${aOk2.jobId}`,
      to: "FEE",
      amount: 250,
      jobId: aOk2.jobId,
      memo: "service fee",
    });
    await repo.appendLedgerEntry({
      at: new Date("2026-11-20T23:00:00.000Z"),
      from: `SECURED:${aLow.jobId}`,
      to: "FEE",
      amount: 123,
      jobId: aLow.jobId,
      memo: "service fee",
    });
    // 质保期赔付（确认时刻即出账时刻，账本只追加）。
    await repo.appendLedgerEntry({
      at: new Date("2026-11-27T22:00:00.000Z"),
      from: "GUARANTEE",
      to: "REQUESTER:requester-1",
      amount: 12_000,
      jobId: aGua.jobId,
      memo: "guarantee payout",
    });
  }

  /** 生产默认来源（repo 已带计数），disputes 与批量 Reliability 也计数。 */
  function sourcesWithCounters(): BonusCandidateSources {
    const marketplace = createMarketplace({
      clock,
      repo,
      payments: new FakePaymentGateway(),
      notifier: new FakeNotifier(),
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
    });
    return {
      repo,
      disputes: {
        listFinanceConfirmedRefundsBetween: (from, to) => {
          calls.disputesListFinanceConfirmedRefundsBetween += 1;
          return disputes.listFinanceConfirmedRefundsBetween(from, to);
        },
        overturnedNoShowAssignmentIds: (ids) => {
          calls.disputesOverturnedNoShowAssignmentIds += 1;
          return disputes.overturnedNoShowAssignmentIds(ids);
        },
      },
      marketplace: {
        getReliabilities: (workerIds) => {
          calls.getReliabilities += 1;
          reliabilitiesIds = [...workerIds];
          return marketplace.getReliabilities(workerIds);
        },
      },
    };
  }

  it("按 5 条条件筛出 11 月名单：2 行、合计与查库次数固定（验收标准 1–3）", async () => {
    const result = await loadBonusCandidates(MONTH, NOW, "en", sourcesWithCounters());

    // 入名单：w-ok（2 完成单、skilled、Fee 净额 950）与 w-low（1 完成单、
    // 40 分 reliabilityLow 照常展示、newcomer）。被排除：w-noshow（条件 2）、
    // w-abandon（条件 3）、w-dispute 与 w-guarantee（条件 4 两半）、
    // w-banned 与 w-susp（条件 5 两半）。
    expect(result.rows).toEqual([
      {
        workerId: "w-ok",
        displayName: "Olive Okay",
        tier: "skilled",
        reliabilityScore: 100,
        completedCount: 2,
        jobPriceTotal: 15_000,
        serviceFeeTotal: 950,
      },
      {
        workerId: "w-low",
        displayName: "Low Reliability",
        tier: "newcomer",
        reliabilityScore: 40,
        completedCount: 1,
        jobPriceTotal: 8_000,
        serviceFeeTotal: 123,
      },
    ]);
    expect(result.totals).toEqual({
      workers: 2,
      completedCount: 3,
      jobPriceTotal: 23_000,
      serviceFeeTotal: 1_073,
    });

    // 查库次数固定（验收标准 3）：窄读各一次；Assignment 共 2 次（名单
    // 加载走按月的窄查询 1 次——#3545 不再整表读——+ 批量 Reliability
    // 内部改走的按工人批量读 1 次，#3544，不按人数重读）。getJobsByIds
    // 共 2 次：候选范围的 Job 1 次（#3620）+ 批量 Reliability 里放弃
    // 分档要的 Job 整批 1 次（#3621，次数与放弃记录条数无关）。整表读
    //（listAssignments / listJobs / listLedgerEntries / disputesListAll）与
    // GUARANTEE 全户读（listLedgerEntriesForAccounts，#3863 换成当月窄读
    // listGuaranteeRefundEntriesBetween 1 次）留在计数里、断言 0 次
    //（#3545、#3620、#3863 去掉）。Tier 输入同理：整表聚合
    // listWorkerTierInputs 0 次，只查候选人的 listWorkerTierInputsFor 1 次
    //（#3864）。
    expect(calls).toEqual({
      listAssignments: 0,
      listAssignmentsForBonusMonth: 1,
      listAssignmentsForWorkers: 1,
      listJobs: 0,
      listLedgerEntries: 0,
      getJobsByIds: 2,
      listLedgerEntriesForJobs: 1,
      listLedgerEntriesForAccounts: 0,
      listGuaranteeRefundEntriesBetween: 1,
      listWorkersWithBan: 1,
      listWorkerTierInputs: 0,
      listWorkerTierInputsFor: 1,
      listTierRules: 1,
      disputesListAll: 0,
      disputesListFinanceConfirmedRefundsBetween: 1,
      disputesOverturnedNoShowAssignmentIds: 1,
      getReliabilities: 1,
    });
    // 批量 Reliability 查通过了条件 1–4 与 Ban 的人：w-susp 的「停接单」
    //（条件 5）要拿到 Reliability 的 grabBlock 才能判，也在查询里；名单
    // 行里被排除发生在 bonusCandidatesFor（上面的 rows 断言已锁）。
    expect([...reliabilitiesIds].sort()).toEqual(["w-low", "w-ok", "w-susp"]);
    // Tier 输入（#3864）与批量 Reliability 是同一批候选人的 id（同一个
    // 数组、同一个 Promise.all）：不是全部 Worker——w-ok 的 skilled 档要靠
    // 这一次读回来的统计，上面的 rows 已锁。
    expect(tierInputIds).toEqual(reliabilitiesIds);
    expect([...tierInputIds].sort()).toEqual(["w-low", "w-ok", "w-susp"]);
  });

  it("月份超出范围直接抛错，一次库都不读", async () => {
    await expect(
      loadBonusCandidates("2025-11", NOW, "en", sourcesWithCounters()),
    ).rejects.toThrow("loadBonusCandidates: month is not a bonus month");
    expect(Object.values(calls)).toEqual([
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
  });

  it("加 100 条别的月份、别的 Job 的 Assignment，调用表与名单不变（#3545）", async () => {
    const before = await loadBonusCandidates(MONTH, NOW, "en", sourcesWithCounters());
    const callsBefore = { ...calls };

    // 100 条 12 月（目标月份之外）新 Job、新 Worker 的完成单：时间一侧
    // 命中不了，id / jobId 也不在任何参数里——窄查询带不回它们，查库
    // 次数不随全表行数增长（#1101），名单也不变。
    const noiseAt = new Date("2026-12-10T20:00:00.000Z");
    await repo.createUser({
      id: "w-noise",
      phone: "+6422000099",
      role: "worker",
      displayName: "Noise Nelly",
    });
    for (const slot of Array.from({ length: 100 }, (_, i) => i)) {
      const job = await repo.saveJob({
        requesterId: "requester-1",
        title: "Bonus noise",
        description: { text: "noise", lang: "en" },
        price: 1_000,
        timeWindow: {
          start: noiseAt,
          end: new Date(noiseAt.getTime() + 3_600_000),
        },
        status: "open",
        publishedAt: noiseAt,
      });
      const claimed = await repo.claimJob(job.id, "w-noise", noiseAt);
      if (claimed === undefined) {
        throw new Error(`noise claim ${slot} failed`);
      }
      await repo.transitionAssignment(
        { ...claimed, status: "accepted", acceptedAt: noiseAt },
        FROM_GRABBED,
      );
    }

    for (const key of Object.keys(calls)) calls[key] = 0;
    const after = await loadBonusCandidates(MONTH, NOW, "en", sourcesWithCounters());
    expect(calls).toEqual(callsBefore);
    expect(after).toEqual(before);
  });
});

// categories 的支付手续费三列（#3042）：模式与费率的列层面行为只有
// PostgreSQL 对得上（fake 没有列），「非 custom 模式两列归 0」API 读不
// 出，用直连 SQL 断言。categories 不在 truncateAll 里（迁移写入的配置，
// 见 test-db.ts），测试行用唯一 id 并在 finally 里删掉恢复。
describePg("categories 支付手续费模式三列（PG 专属，#3042）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  // 只断言预置行、排除 test-% 测试行：categories 不在 truncateAll 里，
  // 合约用例建的 `test-<uuid>` 行会一直留在库里；合约用例中途失败一次
  // 就会留下一行 custom / off，以后的票存的测试行也一样，扫整张表会让
  // 这条用例从此一直红。
  it("迁移后存量行（预置类目，排除残留的 test-% 测试行）读回没有 paymentFeeMode / paymentFeeRate 两个键，列都是默认值", async () => {
    const presets = (await repo.listCategories()).filter(
      (category) => !category.id.startsWith("test-"),
    );
    expect(presets.length).toBeGreaterThan(0);
    for (const category of presets) {
      expect(category).not.toHaveProperty("paymentFeeMode");
      expect(category).not.toHaveProperty("paymentFeeRate");
    }
    const result = await pool.query(
      "SELECT count(*)::int AS total, count(*) FILTER (WHERE payment_fee_mode <> 'global')::int AS not_global, count(*) FILTER (WHERE payment_fee_bps <> 0 OR payment_fee_fixed <> 0)::int AS not_zero FROM categories WHERE id NOT LIKE 'test-%'",
    );
    expect(result.rows[0]).toEqual({ total: presets.length, not_global: 0, not_zero: 0 });
  });

  it("非 custom 模式两列费率写 0：off 与改存不带键后 payment_fee_bps / fixed 都是 0", async () => {
    const id = `test-${crypto.randomUUID()}`;
    const base: Category = {
      id,
      sortOrder: 904,
      callOutFee: 4_000,
      minPhotos: 2,
      warrantyDays: 7,
      serviceFeeRate: { bps: 300, fixed: 0 },
      evidenceType: "before-after",
      active: true,
    };
    const columns = async () =>
      (
        await pool.query(
          "SELECT payment_fee_mode, payment_fee_bps, payment_fee_fixed FROM categories WHERE id = $1",
          [id],
        )
      ).rows[0];
    try {
      await repo.createCategory({
        ...base,
        paymentFeeMode: "custom",
        paymentFeeRate: { bps: 120, fixed: 40 },
      });
      expect(await columns()).toEqual({
        payment_fee_mode: "custom",
        payment_fee_bps: 120,
        payment_fee_fixed: 40,
      });

      // 存 off：模式列 off、两列归 0。
      await repo.saveCategory({ ...base, paymentFeeMode: "off" });
      expect(await columns()).toEqual({
        payment_fee_mode: "off",
        payment_fee_bps: 0,
        payment_fee_fixed: 0,
      });

      // 从 custom 改存成不带键（跟随全局）：模式列回到 global、两列归 0
      // （不保留上一次 custom 的 120/40）。
      await repo.saveCategory({
        ...base,
        paymentFeeMode: "custom",
        paymentFeeRate: { bps: 120, fixed: 40 },
      });
      expect((await columns()).payment_fee_mode).toBe("custom");
      await repo.saveCategory(base);
      expect(await columns()).toEqual({
        payment_fee_mode: "global",
        payment_fee_bps: 0,
        payment_fee_fixed: 0,
      });
    } finally {
      await pool.query("DELETE FROM categories WHERE id = $1", [id]);
    }
  });

  it("CHECK 兜底：非法模式与负数费率都被拒", async () => {
    await expect(
      pool.query(
        "INSERT INTO categories (id, sort_order, call_out_fee, min_photos, warranty_days, fee_bps, fee_fixed, evidence_type, active, payment_fee_mode) VALUES ('test-bad-mode', 904, 0, 1, 7, 0, 0, 'before-after', true, 'bogus')",
      ),
    ).rejects.toThrow(/categories_payment_fee_mode_check/);
    await expect(
      pool.query(
        "INSERT INTO categories (id, sort_order, call_out_fee, min_photos, warranty_days, fee_bps, fee_fixed, evidence_type, active, payment_fee_bps) VALUES ('test-bad-bps', 904, 0, 1, 7, 0, 0, 'before-after', true, -1)",
      ),
    ).rejects.toThrow(/categories_payment_fee_bps_check/);
    await expect(
      pool.query(
        "INSERT INTO categories (id, sort_order, call_out_fee, min_photos, warranty_days, fee_bps, fee_fixed, evidence_type, active, payment_fee_fixed) VALUES ('test-bad-fixed', 904, 0, 1, 7, 0, 0, 'before-after', true, -1)",
      ),
    ).rejects.toThrow(/categories_payment_fee_fixed_check/);
    // 三条都撞 CHECK 没插进去，确认没有残留。
    const leftover = await pool.query(
      "SELECT count(*)::int AS n FROM categories WHERE id LIKE 'test-bad-%'",
    );
    expect(leftover.rows[0].n).toBe(0);
  });
});

describePg("Variation 到期未付款：推进与提交完工凭证写 expiredUnpaid、通知双方（PG 专属，VAR-009 #3688）", () => {
  let pool: Pool;
  // 签到开放（Time Window 开始前 1 小时）之后、Time Window 开始之前
  const NOW = new Date("2026-12-09T07:30:00.000Z");
  const EXPIRED_UNPAID_KINDS = [
    "variationExpiredUnpaidRequester",
    "variationExpiredUnpaidWorker",
  ];

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  /**
   * 库里这几个 kind 的通知（user_id + kind，排序稳定）：到期未付款要逐人、
   * 逐 kind 断言条数，比整份名单，多发、少发、发给谁不对都会红。
   */
  async function notificationsOf(kinds: readonly string[]) {
    const result = await pool.query(
      "SELECT user_id, kind FROM notifications WHERE kind = ANY($1::text[]) ORDER BY user_id, kind",
      [kinds],
    );
    return result.rows.map((row: { user_id: string; kind: string }) => ({
      userId: row.user_id,
      kind: row.kind,
    }));
  }

  /**
   * 提出 Variation 的 checkedIn Assignment（发单方 r1、工人 w1）；approve
   * 为 true 时再批准但不付款。不包 withInstantPayment：批准只记待补付，
   * 停在「已批准、没到账」的中间态（ADR 0018）。notifier 用真的
   * PostgresNotifier，通知落库后按表断言。
   */
  async function variationOn(approve: boolean) {
    const clock = new FakeClock(NOW);
    const payments = new FakePaymentGateway();
    const repo = new PostgresRepository(pool);
    await repo.createUser({
      id: "r1",
      phone: "+64219994001",
      role: "requester",
    });
    await repo.createUser({
      id: "w1",
      phone: "+64219994002",
      role: "worker",
    });
    const marketplace = createMarketplace({
      clock,
      repo,
      payments,
      notifier: new PostgresNotifier(pool, () => clock.now()),
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
    });
    const job = await marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2026-12-09T08:00:00.000Z"),
        end: new Date("2026-12-09T12:00:00.000Z"),
      },
    });
    await marketplace.confirmJobPayment(job.id);
    const assignmentId = (await marketplace.grab("w1", job.id)).id;
    await marketplace.checkIn("w1", assignmentId, {
      beforePhotos: [
        {
          data: new TextEncoder().encode("before-photo-bytes"),
          capturedAt: clock.now(),
        },
      ],
    });
    await marketplace.proposeVariation("w1", assignmentId, {
      amount: 2_500,
      note: { text: "Stairs involved, needs a second mover", lang: "en" },
    });
    let topUpId: string | undefined;
    let paymentIntentId: string | undefined;
    if (approve) {
      const result = await marketplace.approveVariation("r1", assignmentId);
      if (result.kind !== "topUpPending" || result.topUp.paymentIntentId === undefined) {
        throw new Error(`expected a pending Top-up, got ${result.kind}`);
      }
      topUpId = result.topUp.id;
      paymentIntentId = result.topUp.paymentIntentId;
    }
    return { marketplace, repo, payments, clock, job, assignmentId, topUpId, paymentIntentId };
  }

  it("已批准未付款的 Variation 到期推进：状态 expiredUnpaid、账本分录不变、发单方和工人各恰一条对应 kind、没有 variationResponded，Top-up 作废且 PI 取消", async () => {
    const { marketplace, repo, payments, clock, job, assignmentId, topUpId, paymentIntentId } =
      await variationOn(true);
    if (topUpId === undefined || paymentIntentId === undefined) {
      throw new Error("fixture did not leave a pending Top-up with a PI");
    }
    const ledgerBefore = await repo.listLedgerEntries();
    const querySpy = vi.spyOn(repo, "getTopUpsByJobIds");

    clock.advance(VARIATION_RESPONSE_WINDOW_MS);
    await marketplace.advanceToNow();

    const current = await repo.getAssignment(assignmentId);
    expect(current?.status).toBe("checkedIn");
    expect(current?.variations[0]?.status).toBe("expiredUnpaid");
    expect(current?.variations[0]?.respondedAt).toEqual(clock.now());
    // 分录条数与内容都与推进前逐字相等
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await notificationsOf(EXPIRED_UNPAID_KINDS)).toEqual([
      { userId: "r1", kind: "variationExpiredUnpaidRequester" },
      { userId: "w1", kind: "variationExpiredUnpaidWorker" },
    ]);
    expect(await notificationsOf(["variationResponded"])).toEqual([]);
    expect((await repo.getTopUp(topUpId))?.status).toBe("void");
    expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe("canceled");
    // 一轮推进只批量查一次 Top-up（#1101）
    expect(querySpy).toHaveBeenCalledTimes(1);
    expect(querySpy.mock.calls[0]?.[0]).toEqual([job.id]);

    // 下一轮推进（多实例 / 重启）不会再碰它：不重发通知、不再查 Top-up
    await marketplace.advanceToNow();
    expect(await repo.getAssignment(assignmentId)).toEqual(current);
    expect(await notificationsOf(EXPIRED_UNPAID_KINDS)).toHaveLength(2);
    expect(querySpy).toHaveBeenCalledTimes(1);
  });

  it("没批准、单纯超时未回应的仍写 rejected：只给工人发 variationResponded，没有到期未付款通知（参照）", async () => {
    const { marketplace, repo, clock, assignmentId } = await variationOn(false);

    clock.advance(VARIATION_RESPONSE_WINDOW_MS);
    await marketplace.advanceToNow();

    expect((await repo.getAssignment(assignmentId))?.variations[0]?.status).toBe("rejected");
    expect(await notificationsOf(["variationResponded"])).toEqual([
      { userId: "w1", kind: "variationResponded" },
    ]);
    expect(await notificationsOf(EXPIRED_UNPAID_KINDS)).toEqual([]);
  });

  it("超时还没推进就提交完工凭证：同一次转移里写 expiredUnpaid 并通知双方，提交成功，没有 variationResponded", async () => {
    const { marketplace, repo, clock, assignmentId } = await variationOn(true);

    clock.advance(VARIATION_RESPONSE_WINDOW_MS);
    const next = await marketplace.submitCompletionEvidence("w1", assignmentId, {
      photos: [
        {
          data: new TextEncoder().encode("after-photo-bytes-1"),
          capturedAt: clock.now(),
        },
        {
          data: new TextEncoder().encode("after-photo-bytes-2"),
          capturedAt: clock.now(),
        },
      ],
      note: { text: "Fridge moved.", lang: "en" },
    });

    expect(next.status).toBe("evidenceSubmitted");
    expect(next.variations[0]?.status).toBe("expiredUnpaid");
    expect(await repo.getAssignment(assignmentId)).toEqual(next);
    expect(await notificationsOf(EXPIRED_UNPAID_KINDS)).toEqual([
      { userId: "r1", kind: "variationExpiredUnpaidRequester" },
      { userId: "w1", kind: "variationExpiredUnpaidWorker" },
    ]);
    expect(await notificationsOf(["variationResponded"])).toEqual([]);
  });
});
