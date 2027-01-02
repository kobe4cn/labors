// /requester/jobs/:jobId 的 loader / action 契约（#143 loader 门禁 + #239
// 验收）：未登录 302 到 /login、Worker 403（布局 loader 与页面 loader 并行
// 跑，本页 loader 自己挡）；本人的单正常返回（Service Fee 取账本 FEE
// 净额），别人的单与不存在的 id 走同一个 404，响应里不带该单的任何内容。
// #239：待验收（evidenceSubmitted）时 loader 下发验收数据（照片 src、
// 定位、完工说明、Worker 应付）；accept action 成功 → accepted，状态不对
// → 409（不回显 Core 的英文 message），别人的单 / 不存在的 id → 404，
// 跨站 POST → 403 且不动状态。#394：open 时 loader 下发 canEdit /
// paymentAvailable，cancelled 下发退款金额；action 按 intent 分发
// changePrice / cancel——加价被网关开关挡成字段错误，非法新价返回字段
// 错误且不扣款不记账，非 open 的伪造 POST 409。repository.server /
// marketplace.server 都换成内存 fake，夹具复用 app/test/worker-routes.ts。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JPEG_BYTES, PNG_BYTES, utf8 } from "../test/photo-bytes";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";

import { InMemoryAuditLog } from "../core/audit-log";
import type { AuditEntry, AuditLogListResult } from "../core/audit-log";
import type { LedgerEntry } from "../core/ledger";
import type { Marketplace } from "../core/marketplace";
import {
  externalRefundsByIntent,
  jobLedgerRows,
  type JobLedgerRefundStatus,
  type JobLedgerRow,
} from "../operator/job-ledger";
import {
  FakeNotifier,
  InMemoryRepository,
  InMemoryPhotoStore,
} from "../core/fakes";
import { InMemoryIdentityVerificationStore } from "../core/identity-verification";
import {
  ID_NUMBER_ENC,
  LEGAL_NAME_ENC,
} from "../core/identity-verification-contract";
import {
  InMemoryTranslationCache,
  RecordingTranslator,
} from "../core/fakes/translation";
import type {
  Assignment,
  CategorySnapshot,
  Job,
  JobStatus,
  PhotoStore,
} from "../core/ports";
import type { JobPaymentStatus } from "../core/ports/job";
import type { Translator } from "../core/ports";
// 409 并发用例直接 new：resetModules 之后这里的 class 与路由侧不是同一个，
// Core 靠 name 兜底识别（isRatingAlreadyExistsError），无需同实例。
import { RatingAlreadyExistsError } from "../core/ports";
import { preconditionOf } from "../core/marketplace/shared";
import { GUARANTEE_PAYOUT_MEMO_PREFIX } from "../core/guarantee-refund";
import { netForJob } from "../core/job-refund";
import { PAYMENT_FEE_ACCOUNT } from "../core/payment-fee";
import { refundDispatchRule } from "../core/refund-dispatch";
import type { FeeRefundView } from "../requester/dispute-status";
import { noShowAutoCancelAt } from "../core/no-show-auto-cancel";
import type { SpokenLanguageId } from "../core/spoken-language";
import { noShowAutoCancelRule } from "../core/no-show-auto-cancel-rule";
import { noShowRule } from "../core/no-show-rule";
import { VariationRejectedError } from "../core/variation-rejected";
import { checkInOpensAt } from "../core/check-in-rejected";
import type { TranslateContent } from "../core/translation";
import type { Disputes } from "../core/dispute";
import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import { PRESET_CATEGORIES, snapshotOf } from "../core/category";
import { roundDistanceKm } from "../core/distance-rounding";
import { haversineKm } from "../core/geo";
import { lookupSuburb } from "../core/nz-suburbs";
import { formatDateTime } from "../i18n/datetime";
import { jobExpiryRule } from "../core/job-expiry";
import {
  InMemoryWarrantyClaimStore,
  WarrantyClaimAccessError,
  type WarrantyClaim,
  type WarrantyClaims,
  type WarrantyClaimStatus,
} from "../core/warranty-claim";
import { MAX_PHOTO_BYTES } from "../worker/evidence-form";
import type { Route } from "./+types/requester.jobs.$jobId";
import type { DistanceBand } from "../core/ports";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { countingProxy } from "../test/counting-proxy";
import {
  atCheckInOpen,
  catchThrown,
  resetWorkerRouteState,
  seedOpenJob,
  seedOrganization,
  seedWorkerRouteUsers,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";
// zh-CN 阅读者的 lang cookie（值是签名的，不能手拼 lang=zh-CN）。
import { serializeLangCookie } from "../i18n/lang.server";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

// #3105（Audit Log 8/11）：本文件的 repository mock 不导出 getServerPool，
// 审计断言换内存实现（写法同 operator.audit-log.test.ts 的 vi.hoisted
// state）。tick 递进让每条记录发生时刻互不相同。
const auditState = vi.hoisted(() => {
  const NOW_MS = Date.parse("2026-12-27T05:00:00Z");
  return {
    nowMs: NOW_MS,
    audit: undefined as InstanceType<typeof InMemoryAuditLog> | undefined,
    tick: 0,
  };
});

vi.mock("../core/audit-log.server", async () => {
  const { InMemoryAuditLog } = await import("../core/audit-log");
  return {
    getServerAuditLog: () =>
      (auditState.audit ??= new InMemoryAuditLog({
        now: () => new Date(auditState.nowMs + auditState.tick++ * 1000),
      })),
  };
});

/** 全部审计（首页 50 条，本文件的用例条数都远不到）。补写审计的断言
 *  （#3105、#3709）共用。 */
function auditList() {
  return auditState.audit!.list({}, { page: 1, pageSize: 50 });
}

type AuditSnapshot = AuditLogListResult;

/** after 比 before 多出来的审计行（按 id 比，不依赖 list 的倒序位置）。 */
function addedAuditRows(
  before: AuditSnapshot,
  after: AuditSnapshot,
): AuditSnapshot["rows"] {
  const beforeIds = new Set(before.rows.map((row) => row.id));
  return after.rows.filter((row) => !beforeIds.has(row.id));
}

/** 详情页退款卡下发的数据（#1875，#2335）：每行按网关结果拆 Refunded /
 *  Refund processing / 终态差额三格，只有金额、没有网关原始记录。
 *  paymentFee 是支付手续费一行（ADR 0033，#2996）：旧单三格都是 0。 */
interface RefundCardData {
  jobPrice: {
    refundedCents: number;
    processingCents: number;
    notAutoRefundedCents: number;
  };
  serviceFee: {
    refundedCents: number;
    processingCents: number;
    notAutoRefundedCents: number;
  };
  paymentFee: {
    refundedCents: number;
    processingCents: number;
    notAutoRefundedCents: number;
  };
  /** 网关外已退合计（#3718）：三行抵扣额之和，抵扣只从「不会自动退
   *  回」挪进「已退」。没有网关外退款时为 0。 */
  externalRefundedCents: number;
}

/** 详情页发布时金额卡（#695 拆 4d-4）下发的数据：只有 Grab 前取消的
 *  单非 null。 */
interface OriginalAmountsData {
  jobPriceCents: number;
  serviceFeeCents: number;
}

// 内容翻译（#807）：写法照 assignments.$assignmentId.chat.test.ts——
// 仓储 mock 模块不导出 getServerPool，不 mock translator 的话 loader 调
// getServerContentTranslator 会崩。translator / cache 挂在 vi.hoisted
// 对象上，组装出的 translateContent memo 在这里（与生产同构：懒加载
// 单例）；beforeEach 重置。
const mockTranslation = vi.hoisted(
  (): {
    translator: Translator | undefined;
    cache: InMemoryTranslationCache | undefined;
    content: TranslateContent | undefined;
  } => ({ translator: undefined, cache: undefined, content: undefined }),
);

vi.mock("../translate/translator.server", async () => {
  const { createContentTranslator } = await import("../core/translation");
  return {
    getServerContentTranslator: () => {
      mockTranslation.content ??= createContentTranslator(
        mockTranslation.translator ?? new RecordingTranslator(),
        mockTranslation.cache ?? new InMemoryTranslationCache(),
      );
      return mockTranslation.content;
    },
  };
});

async function loadRoutes() {
  vi.resetModules();
  const requesterJobDetail = await import("./requester.jobs.$jobId");
  const { commitLogin } = await import("../auth/session.server");
  const { getServerMarketplace, getServerDisputes, getServerWarrantyClaims } =
    await import("../core/marketplace.server");
  return {
    requesterJobDetail,
    commitLogin,
    marketplace: getServerMarketplace(),
    // #1542：造数（直接发起 Claim）用，与 action 里 commandsFor 传的是
    // 同一个单例（共用 repo / clock / Claim store）。
    warrantyClaims: getServerWarrantyClaims(),
    // #431 拆 1/2 起 escalate 的造数 / 断言用：与 action 里
    // commandsFor 传的是同一个单例（共用 repo / clock / disputeStore）。
    disputes: getServerDisputes(),
  };
}

function getDetailLoaderArgs(
  jobId: string,
  headers: Record<string, string> = {},
  url = `http://x/requester/jobs/${jobId}`,
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    params: { jobId },
    context: {},
  } as Route.LoaderArgs;
}

/** createRoutesStub 渲染整页（布局 + 页面两层，写法同
 *  requester.jobs.$jobId.render.test.tsx 的 renderDetail）；本文件是
 *  .ts，用 createElement 挂。布局在用例里动态 import（loadRoutes 已
 *  resetModules；静态 import 会抢在 mock 夹具前拉起真实 server 模块）。 */
function renderDetail(
  Page: ComponentType,
  Layout: ComponentType,
  loaderData: unknown,
): string {
  const jobId =
    typeof (loaderData as { jobId?: unknown }).jobId === "string"
      ? (loaderData as { jobId: string }).jobId
      : "job-1";
  const Stub = createRoutesStub([
    {
      id: "routes/requester",
      path: "/requester",
      Component: Layout,
      children: [
        {
          id: "routes/requester.jobs.$jobId",
          path: "jobs/:jobId",
          Component: Page,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: [`/requester/jobs/${jobId}`],
      hydrationData: {
        loaderData: {
          "routes/requester": { lang: "en" },
          "routes/requester.jobs.$jobId": loaderData,
        },
      },
    }),
  );
}

beforeEach(() => {
  resetWorkerRouteState();
  // 默认 RecordingTranslator：多数用例只关心「没有译文」；要断言调用
  // 次数 / 替换抛错实现的用例在 loader 第一次调用之前自己换（#807）。
  mockTranslation.translator = new RecordingTranslator();
  mockTranslation.cache = new InMemoryTranslationCache();
  mockTranslation.content = undefined;
  // #3105：每个用例一份全新审计（单例不能等 getServerAuditLog 首次调用
  // 才创建，mock 里的 ??= 与这里共用同一份）。
  auditState.tick = 0;
  auditState.audit = new InMemoryAuditLog({
    now: () => new Date(auditState.nowMs + auditState.tick++ * 1000),
  });
});

/** requester-1 的测试单 + 一条 FEE 账本条目；返回建好的 Job。 */
async function seedMyJob(repo: InMemoryRepository) {
  await repo.createUser({
    id: "requester-1",
    phone: "+64210000001",
    role: "requester",
  });
  const mine = await repo.saveJob({
    requesterId: "requester-1",
    title: "Garden tidy-up",
    description: { text: "Mow the lawn", lang: "en" },
    price: 12000,
    timeWindow: {
      start: new Date("2027-01-08T20:00:00Z"),
      end: new Date("2027-01-08T22:00:00Z"),
    },
    status: "open",
    publishedAt: new Date("2027-01-01T00:00:00Z"),
  });
  // 发布时收的 Service Fee：900 分进 FEE 账户（ADR 0004 价格透明）。
  await repo.appendLedgerEntry({
    at: new Date("2027-01-01T00:00:00Z"),
    from: "REQUESTER:requester-1",
    to: "FEE",
    amount: 900,
    jobId: mine.id,
    memo: "Service fee on publish",
  });
  return mine;
}

/**
 * Organization 名下的测试单（#767 拆 2+3）：seedOrganization 让 requester-1
 * 当 admin，requester-2（普通 requester）按用例需要加入（member）或不
 * 加入。返回 `{ org, job }`。
 */
async function seedOrgJob(member: boolean) {
  await seedWorkerRouteUsers(workerRouteState.repo!);
  await workerRouteState.repo!.createUser({
    id: "requester-2",
    phone: "+64210000009",
    role: "requester",
  });
  const org = await seedOrganization(workerRouteState.repo!);
  if (member) {
    await workerRouteState.repo!.addOrganizationMember({
      orgId: org.id,
      userId: "requester-2",
      role: "member",
    });
  }
  const job = await seedOpenJob(workerRouteState.repo!, undefined, {
    requesterId: org.id,
    publishedBy: "requester-1",
  });
  return { org, job };
}

/** 企业单（seedOrgJob(true)）上 worker-1 已 Grab，带 Org Admin
 *  （requester-1）与普通成员（requester-2）的登录 cookie。assignment 是
 *  本单在用的那条（#3709 审计条目的对象）。#3708 / #3709 的 describe 共用。 */
async function grabbedOrgJob() {
  const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
  const { org, job } = await seedOrgJob(true);
  const assignment = await marketplace.grab("worker-1", job.id);
  // seedOrganization 让 requester-1 当 admin；requester-2 是 member。
  const adminCookie = await commitLogin(
    new Request("http://x/"),
    "requester-1",
  );
  const memberCookie = await commitLogin(
    new Request("http://x/"),
    "requester-2",
  );
  return {
    requesterJobDetail,
    repo: workerRouteState.repo!,
    org,
    job,
    assignment,
    adminCookie,
    memberCookie,
  };
}

/** 造 Organization（requester-1 当 admin）与 requester-2；member 为 false
 * 时不把 requester-2 加进去（非成员用例）。 */
async function seedOrgUsers(member = true) {
  const repo = workerRouteState.repo!;
  await seedWorkerRouteUsers(repo);
  await repo.createUser({
    id: "requester-2",
    phone: "+64210000009",
    role: "requester",
  });
  const org = await seedOrganization(repo);
  if (member) {
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "requester-2",
      role: "member",
    });
  }
  return org;
}

/** Organization 名义的 open Job（Member 的改价 / 取消用例）：走
 * marketplace 发布（写法同 publishMyJob），发布完成扣款与 SECURED /
 * FEE 记账——seedOpenJob 直接 saveJob 两者皆缺，改价 / 取消会被
 * assertSecuredMatchesPrice 拒，不能当正例。 */
async function seedOrgOpenJob(
  marketplace: Marketplace,
  member = true,
) {
  const org = await seedOrgUsers(member);
  const job = await marketplace.publishJob({
    requesterId: org.id,
    publishedBy: "requester-1",
    title: "Garden tidy-up",
    description: { text: "Mow the lawn", lang: "en" },
    price: 12000,
    categoryId: "general-repair",
    timeWindow: {
      start: new Date("2027-01-11T20:00:00Z"),
      end: new Date("2027-01-11T22:00:00Z"),
    },
    address: {
      street: "12 Main Street",
      suburb: "Mt Wellington",
      city: "Auckland",
      postcode: "1060",
    },
  });
  return { org, job };
}

/** 签到定位（#165 原生字段，normalizeGeoFix 校验；FakeClock 是 2027-01-10T08:00Z）。 */
const CHECK_IN_LOCATION = {
  lat: -36.8485,
  lng: 174.7633,
  accuracyM: 25,
  capturedAt: new Date("2027-01-10T07:00:00Z"),
};

/**
 * 测试照片统一带拍摄时间（#666）：取 workerRouteState 时钟的当前时刻，
 * 一定在 [grabbedAt − 容差, 提交时刻 + 容差] 的核对窗口内；故意越界的
 * 用例自带对象形式，不走这里。
 */
const withCapture = (data: Uint8Array | string) => ({
  data: typeof data === "string" ? new TextEncoder().encode(data) : data,
  capturedAt: workerRouteState.clock!.now(),
});

/** 完工凭证定位（晚于签到、早于服务端时钟）。 */
const EVIDENCE_LOCATION = {
  lat: -36.8491,
  lng: 174.764,
  accuracyM: 30,
  capturedAt: new Date("2027-01-10T07:30:00Z"),
};

/**
 * requester-1 的单推进到待验收（#239）：worker-1 抢单、签到（带定位）、
 * 提交完工凭证（两张照片 + 说明 + 定位）。推进写法同
 * worker.assignments.$assignmentId.test.ts 的 seedAcceptedAssignment。
 * requesterId（#767 拆 2+3）传 orgId 时是 Organization 名义的单。
 * category（#3773）：给了就用这份发布快照发布（如两项费率都是 0/0 的
 * 单），不给用 seedOpenJob 的默认快照。
 */
async function seedEvidenceSubmitted(
  marketplace: Marketplace,
  requesterId?: string,
  category?: CategorySnapshot,
) {
  await seedWorkerRouteUsers(workerRouteState.repo!);
  const job = await seedOpenJob(workerRouteState.repo!, category, {
    requesterId,
  });
  const grabbed = await marketplace.grab("worker-1", job.id);
  await atCheckInOpen(workerRouteState.clock!, job, () =>
    marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
      location: CHECK_IN_LOCATION,
    }),
  );
  const assignment = await marketplace.submitCompletionEvidence(
    "worker-1",
    grabbed.id,
    {
      photos: [withCapture(new Uint8Array([2])), withCapture(new Uint8Array([3]))],
      note: { text: "All done.", lang: "en" },
      location: EVIDENCE_LOCATION,
    },
  );
  return { job, assignment };
}

/**
 * requester-1 的单推进到有待批准 Variation（#601）：worker-1 抢单、签到
 * （带定位）后提出追加 NZ$25 的 Variation。审批只在 Check-in 之后、
 * 提交完工之前进行（Core 的 ensureVariationRespondable）。
 * requesterId（#767 拆 2+3）传 orgId 时是 Organization 名义的单。
 */
async function seedPendingVariation(
  marketplace: Marketplace,
  requesterId?: string,
) {
  await seedWorkerRouteUsers(workerRouteState.repo!);
  const job = await seedOpenJob(workerRouteState.repo!, undefined, {
    requesterId,
  });
  const grabbed = await marketplace.grab("worker-1", job.id);
  const checkedIn = await atCheckInOpen(workerRouteState.clock!, job, () =>
    marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
      location: CHECK_IN_LOCATION,
    }),
  );
  const proposed = await marketplace.proposeVariation("worker-1", checkedIn.id, {
    amount: 2500,
    note: { text: "Stairs", lang: "en" },
  });
  return { job, assignment: proposed };
}

/**
 * requester-1 的单被 worker-1 抢到后放弃（Time Window 开始前，Job 回
 * open）、worker-2 重新 Grab（#775）：一张 Job 从此有两条 Assignment，
 * 被放弃的旧记录排在前面（listAssignments 按插入顺序）。返回
 * `{ job, abandoned, assignment }`，assignment 是 worker-2 的在用记录。
 */
async function seedAbandonedAndRegrabbed(marketplace: Marketplace) {
  await seedWorkerRouteUsers(workerRouteState.repo!);
  const job = await seedOpenJob(workerRouteState.repo!);
  const abandoned = await marketplace.grab("worker-1", job.id);
  await marketplace.abandon("worker-1", abandoned.id);
  const assignment = await marketplace.grab("worker-2", job.id);
  return { job, abandoned, assignment };
}

/**
 * #775 的前提推进：放弃后重新 Grab 的单由 worker-2 推进到待验收
 *（写法同 seedEvidenceSubmitted，换 worker-2 与多出的放弃步骤）。
 */
async function seedRegrabbedEvidenceSubmitted(marketplace: Marketplace) {
  const { job, abandoned, assignment } = await seedAbandonedAndRegrabbed(
    marketplace,
  );
  await atCheckInOpen(workerRouteState.clock!, job, () =>
    marketplace.checkIn("worker-2", assignment.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
      location: CHECK_IN_LOCATION,
    }),
  );
  const submitted = await marketplace.submitCompletionEvidence(
    "worker-2",
    assignment.id,
    {
      photos: [withCapture(new Uint8Array([2])), withCapture(new Uint8Array([3]))],
      note: { text: "All done.", lang: "en" },
      location: EVIDENCE_LOCATION,
    },
  );
  return { job, abandoned, assignment: submitted };
}

/**
 * requester-1 的单推进到等待裁决（disputed，#431 拆 1/2）：seedEvidenceSubmitted
 * → Requester 打回 → Worker 提起 Dispute。accept / escalate 冲突用例的起点。
 * category 原样传给 seedEvidenceSubmitted。
 */
async function seedDisputedJob(
  marketplace: Marketplace,
  requesterId?: string,
  category?: CategorySnapshot,
) {
  const { job, assignment } = await seedEvidenceSubmitted(
    marketplace,
    requesterId,
    category,
  );
  await marketplace.reject(requesterId ?? "requester-1", assignment.id, {
    reason: { text: "Not clean.", lang: "en" },
    photos: [new Uint8Array([7, 7])],
  });
  const disputed = await marketplace.raiseDispute("worker-1", assignment.id);
  return { job, assignment: disputed };
}

/**
 * requester-1 的单推进到 Rework 后 Worker 再交证据（#431 拆 1/2，#549）：
 * seedDisputedJob 的前半 → Operator 下 Rework → Worker 返工交证据
 * （status = evidenceSubmitted，记录里 reworkOrderedAt 已设、disputedAt
 * 保留）。escalate 用例的公共起点。造数走 marketplace 命令和 disputes
 * 门面（与生产同构：单例、共用 repo / clock，见 worker-routes.ts）。
 */
async function seedReworkSubmitted(
  marketplace: Marketplace,
  disputes: Pick<Disputes, "orderRework">,
  requesterId?: string,
) {
  const { job, assignment } = await seedDisputedJob(marketplace, requesterId);
  await disputes.orderRework("operator-1", assignment.id);
  const submitted = await marketplace.submitCompletionEvidence(
    "worker-1",
    assignment.id,
    {
      photos: [withCapture(new Uint8Array([4])), withCapture(new Uint8Array([5]))],
      note: { text: "Done again.", lang: "en" },
      location: EVIDENCE_LOCATION,
    },
  );
  return { job, assignment: submitted };
}

/** action 的参数（POST 本路由；默认同站 Origin，写法同 worker 端）。
 * #401 起 intent 必填：验收显式带 intent=accept。 */
function acceptActionArgs(
  jobId: string,
  headers: Record<string, string> = {},
): Route.ActionArgs {
  return {
    request: new Request(`http://x/requester/jobs/${jobId}`, {
      method: "post",
      headers: { Origin: "http://x", ...headers },
      body: new URLSearchParams({ intent: "accept" }),
    }),
    params: { jobId },
    context: {},
  } as Route.ActionArgs;
}

/** 直读仓库里 Assignment 的状态（不经过被测路由）。 */
async function assignmentStatus(assignmentId: string): Promise<string> {
  const found = await workerRouteState.repo!.getAssignment(assignmentId);
  expect(found).toBeDefined();
  return found!.status;
}


/**
 * #1452：dev 不设 PAYMENT_GATEWAY、配三个 sk_test_ 假值时，真实的
 * isPaymentCollectionAvailable 给出什么（marketplace.server 在本文件被
 * mock，这里取真实模块只问这一个开关；#1993 拆 1/3 起详情页的加价 /
 * 批准入口语用它）。用例结束前要 vi.unstubAllEnvs()。
 */
async function realCollectionAvailableWithStripeGateway(): Promise<boolean> {
  vi.stubEnv("PAYMENT_GATEWAY", "");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
  vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_fake");
  const actual = await vi.importActual<typeof import("../core/marketplace.server")>(
    "../core/marketplace.server",
  );
  return actual.isPaymentCollectionAvailable();
}

describe("/requester/jobs/:jobId loader：角色门禁", () => {
  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    const { requesterJobDetail } = await loadRoutes();

    const caught = await catchThrown(() =>
      requesterJobDetail.loader(getDetailLoaderArgs("job-1")),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/requester/jobs/job-1"),
    );
  });

  it("Worker 登录：403", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await workerRouteState.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.loader(getDetailLoaderArgs("job-1", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // #601：Operator 两种权限档位对本页都是 403（requireRole 在 loader 最前，
  // 与权限无关），页面请求与 .data 请求走同一个 loader。
  it("Operator 登录（普通运营）：403", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await workerRouteState.repo!.createUser({
      id: "operator-2",
      phone: "+64210000005",
      role: "operator",
      operatorPermission: "general",
    });
    const cookie = await commitLogin(new Request("http://x/"), "operator-2");

    const caught = await catchThrown(() =>
      requesterJobDetail.loader(getDetailLoaderArgs("job-1", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it.each([
    { id: "worker-1", label: "Worker" },
    { id: "operator-1", label: "Operator（财务）" },
  ])(".data 请求：$label 登录同样 403", async ({ id }) => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), id);

    const caught = await catchThrown(() =>
      requesterJobDetail.loader(
        getDetailLoaderArgs("job-1", { Cookie: cookie }, "http://x/requester/jobs/job-1.data"),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });
});

describe("/requester/jobs/:jobId loader：本人的单", () => {
  it("正常返回：标题、描述、状态、格式化时间窗口、Job 价格与账本 FEE 的 Service Fee", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const mine = await seedMyJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(mine.id, { Cookie: cookie }),
    )) as {
      title: string;
      description: { text: string; lang: string };
      status: string;
      timeWindowText: string;
      jobPriceCents: number;
      serviceFeeCents: number;
    };

    expect(data.title).toBe("Garden tidy-up");
    expect(data.description).toEqual({ text: "Mow the lawn", lang: "en" });
    expect(data.status).toBe("open");
    // 新西兰本地时间（Pacific/Auckland，1 月是 NZDT +13）：9 Jan 2027 9:00–11:00。
    expect(data.timeWindowText).toBe("9 Jan 2027, 9:00 am – 11:00 am");
    expect(data.jobPriceCents).toBe(12000);
    expect(data.serviceFeeCents).toBe(900);
  });

  // #2266：照片地址按 saveJobPhotoRefs 的顺序下发（ref 故意不按字典序
  // 排，排序或倒序都会变红）；只下发拼好的 /photos/<ref>。
  it("photoSrcs 按 saveJobPhotoRefs 的顺序下发 /photos/<ref>；没有照片的单为 []", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    const mine = await seedMyJob(repo);
    const refs = [
      "9b2c1e4a-0000-4000-8000-000000000003",
      "1a2b3c4d-0000-4000-8000-000000000001",
      "5e6f7a8b-0000-4000-8000-000000000002",
    ];
    await repo.saveJobPhotoRefs(mine.id, refs);
    const bare = await repo.saveJob({
      requesterId: "requester-1",
      title: "No photos",
      description: { text: "Nothing attached", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const withPhotos = (await requesterJobDetail.loader(
      getDetailLoaderArgs(mine.id, { Cookie: cookie }),
    )) as { photoSrcs: string[] };
    const withoutPhotos = (await requesterJobDetail.loader(
      getDetailLoaderArgs(bare.id, { Cookie: cookie }),
    )) as { photoSrcs: string[] };

    expect(withPhotos.photoSrcs).toEqual(refs.map((ref) => `/photos/${ref}`));
    expect(withoutPhotos.photoSrcs).toEqual([]);
  });

  // #1890 拆 1/2：地址行按四字段顺序拼好下发；坐标数值是隐私数据
  //（ADR 0017），连 JSON 序列化后的 loader 返回值里都不能出现——
  // 页面 HTML 与 .data 都由它序列化而来，锁住这里就锁住了两处。
  it("送货单下发拼好的取货与送达地址，返回值 JSON 里没有该单的四个坐标数值", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const delivery = await repo.saveJob({
      requesterId: "requester-1",
      title: "Fridge delivery",
      description: { text: "Deliver a fridge", lang: "en" },
      price: 20000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
      category: snapshotOf(
        PRESET_CATEGORIES.find((category) => category.id === "delivery")!,
      ),
      addressStreet: "12 Main Street",
      addressSuburb: "Parnell",
      addressCity: "Auckland",
      addressPostcode: "1010",
      dropoffStreet: "8 Queen Street",
      dropoffSuburb: "Auckland Central",
      dropoffCity: "Auckland",
      dropoffPostcode: "1010",
      // 坐标取不易撞的值：验收区照片水印会带 Worker 的定位数值（别的
      // 值），这里只断言本单自己的四个坐标（不上传验收照片，水印根本
      // 不出现，断言更干净）。
      addressLat: -36.912345,
      addressLng: 174.678901,
      dropoffLat: -36.851234,
      dropoffLng: 174.763321,
    });
    // 否定断言的前提（#1101）：库里的单确实带着这四个坐标，fake 丢坐标时
    // 下面的 JSON 断言不会静默空过。
    const stored = await repo.getJob(delivery.id);
    expect([
      stored?.addressLat,
      stored?.addressLng,
      stored?.dropoffLat,
      stored?.dropoffLng,
    ]).toEqual([-36.912345, 174.678901, -36.851234, 174.763321]);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await requesterJobDetail.loader(
      getDetailLoaderArgs(delivery.id, { Cookie: cookie }),
    );
    const view = data as {
      pickupAddress: string | null;
      dropoffAddress: string | null;
    };

    expect(view.pickupAddress).toBe("12 Main Street, Parnell, Auckland, 1010");
    expect(view.dropoffAddress).toBe(
      "8 Queen Street, Auckland Central, Auckland, 1010",
    );
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain("-36.912345");
    expect(serialized).not.toContain("174.678901");
    expect(serialized).not.toContain("-36.851234");
    expect(serialized).not.toContain("174.763321");
  });

  it("非送货单下发取货地址，送达地址固定 null", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    // 非送货单故意把四个 dropoff* 也填上：锁住「非送货类不下发送达地址」
    // 这道门本身，而不是靠送达列为空碰巧拼出 null。
    const mine = await repo.saveJob({
      requesterId: "requester-1",
      title: "Tap repair",
      description: { text: "Fix a leaking tap", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
      category: snapshotOf(
        PRESET_CATEGORIES.find((category) => category.id === "general-repair")!,
      ),
      addressStreet: "12 Main Street",
      addressSuburb: "Mt Wellington",
      addressCity: "Auckland",
      addressPostcode: "1060",
      dropoffStreet: "8 Queen Street",
      dropoffSuburb: "Auckland Central",
      dropoffCity: "Auckland",
      dropoffPostcode: "1010",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const view = (await requesterJobDetail.loader(
      getDetailLoaderArgs(mine.id, { Cookie: cookie }),
    )) as { pickupAddress: string | null; dropoffAddress: string | null };

    expect(view.pickupAddress).toBe(
      "12 Main Street, Mt Wellington, Auckland, 1060",
    );
    expect(view.dropoffAddress).toBeNull();
  });

  it("地址缺个别字段时跳过该列，不出现悬空逗号", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const partial = await repo.saveJob({
      requesterId: "requester-1",
      title: "Shelf assembly",
      description: { text: "Assemble a shelf", lang: "en" },
      price: 8000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
      // 故意缺 Suburb（写入侧保证四列齐全，这里钉住拼接函数的防御：
      // 少一列也不出 , , 或行首行尾逗号）。
      addressStreet: "3 Harbour Road",
      addressCity: "Wellington",
      addressPostcode: "6011",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const view = (await requesterJobDetail.loader(
      getDetailLoaderArgs(partial.id, { Cookie: cookie }),
    )) as { pickupAddress: string | null; dropoffAddress: string | null };

    expect(view.pickupAddress).toBe("3 Harbour Road, Wellington, 6011");
    expect(view.dropoffAddress).toBeNull();
  });

  it("状态取 Assignment 的 status（有 Assignment 时优先于 Job.status）", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const mine = await seedMyJob(workerRouteState.repo!);
    await workerRouteState.repo!.claimJob(
      mine.id,
      "worker-9",
      new Date("2027-01-02T00:00:00Z"),
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(mine.id, { Cookie: cookie }),
    )) as { status: string };

    expect(data.status).toBe("grabbed");
  });

  // #775：被放弃的旧记录不参与取数——放弃后没人重新 Grab 时状态回
  // Job 的 open；重新 Grab 后取在用新记录的 grabbed。
  it("原 Worker 放弃后回 open，别的 Worker 重新 Grab 后显示 grabbed（#775）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const abandoned = await marketplace.grab("worker-1", job.id);
    await marketplace.abandon("worker-1", abandoned.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const afterAbandon = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { status: string };
    expect(afterAbandon.status).toBe("open");

    await marketplace.grab("worker-2", job.id);
    const afterRegrab = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { status: string };
    expect(afterRegrab.status).toBe("grabbed");
  });

  // #775：loader 自己取的 Assignment 也必须是在用新记录——status 来自
  // requesterJobRows，不能证明这一点；验收区只在取到 worker-2 的
  // evidenceSubmitted 记录时才下发（误取旧 withdrawn 记录则为 null）。
  it("放弃后重新 Grab 并提交凭证：验收区取自新 Assignment（worker-2 的凭证）（#775）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedRegrabbedEvidenceSubmitted(
      marketplace,
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      acceptance: { evidencePhotoSrcs: string[]; noteText: string } | null;
    };

    expect(data.status).toBe("evidenceSubmitted");
    expect(data.acceptance).not.toBeNull();
    expect(data.acceptance!.evidencePhotoSrcs).toEqual(
      assignment.evidence!.photoRefs.map((ref) => `/photos/${ref}`),
    );
    expect(data.acceptance!.noteText).toBe("All done.");
  });
});

// #1529 聊天入口 2/3：Job 有未放弃的 Assignment 时，详情页页头的「聊天」
// 链接。href 由 loader 拼好下发（只下发拼好的链接，不另外下发裸的
// assignmentId）；本人与 Organization 的 Member（admin / member）都能
// 看到。不看 Job 状态，只看有没有未放弃的 Assignment——门禁不在这里
// 加：详情页的归属门与聊天页的 canViewAssignmentNow 是同一条规则。
describe("/requester/jobs/:jobId loader：聊天入口（#1529）", () => {
  it("本人的单被 Grab：chatHref 指向在用 Assignment 的聊天页", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const assignment = await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { status: string; chatHref: string | null };

    expect(data.status).toBe("grabbed");
    // 地址取 Grab 返回的 Assignment id：loader 改去读别的字段拼就变红。
    expect(data.chatHref).toBe(`/assignments/${assignment.id}/chat`);
  });

  it("Organization Member 打开被 Grab 的组织单：chatHref 同样指向在用 Assignment 的聊天页", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { org, job } = await seedOrgJob(true);
    const assignment = await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      organizationName: string | null;
      chatHref: string | null;
    };

    // 前提：走的是 Member 代看的放行路径（onBehalfOf 有值），不是本人的单。
    expect(data.organizationName).toBe(org.name);
    expect(data.status).toBe("grabbed");
    expect(data.chatHref).toBe(`/assignments/${assignment.id}/chat`);
  });

  it("没有 Assignment 的 open 单：chatHref 为 null（不显示入口）", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const mine = await seedMyJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(mine.id, { Cookie: cookie }),
    )) as { status: string; chatHref: string | null };

    expect(data.status).toBe("open");
    expect(data.chatHref).toBeNull();
  });

  it("只有已放弃 Assignment 的单：chatHref 为 null（被放弃的记录不算）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const abandoned = await marketplace.grab("worker-1", job.id);
    await marketplace.abandon("worker-1", abandoned.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { status: string; chatHref: string | null };

    // 前提：这张单上确实有一条 Assignment，但已放弃（页面状态回 open）。
    // grab 返回的是放弃前的快照，要回库重读才看得到 abandonedAt。
    const abandonedRow = await workerRouteState.repo!.getAssignment(
      abandoned.id,
    );
    expect(abandonedRow?.abandonedAt).toBeInstanceOf(Date);
    expect(data.status).toBe("open");
    expect(data.chatHref).toBeNull();
  });

  // #775：一张 Job 可能有多条 Assignment，入口只认未放弃的那条。
  it("放弃后别的 Worker 重新 Grab：chatHref 指向新 Assignment，不是被放弃的那条", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, abandoned, assignment } = await seedAbandonedAndRegrabbed(
      marketplace,
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { status: string; chatHref: string | null };

    expect(data.status).toBe("grabbed");
    expect(data.chatHref).toBe(`/assignments/${assignment.id}/chat`);
    expect(data.chatHref).not.toBe(`/assignments/${abandoned.id}/chat`);
  });

  // #2685：入口在 No-show / Job 已取消时改成「查看聊天记录」，grabbed 和
  // accepted 仍是「聊天」（accepted 的聊天页本身只读，但入口文案不变）。
  it("loader：No-show 或 Job 已取消时 chatHistoryOnly=true，grabbed / accepted 为 false（#2685）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    type ChatEntry = {
      status: string;
      chatHref: string | null;
      chatHistoryOnly: boolean;
    };
    const load = async (jobId: string) =>
      (await requesterJobDetail.loader(
        getDetailLoaderArgs(jobId, { Cookie: cookie }),
      )) as ChatEntry;

    // accepted：聊天页只读，但入口文案仍是「聊天」。先造：同一 Worker
    // 手上有 grabbed 单时再 Grab 会撞时间窗。
    const { job: acceptedJob } = await seedAcceptedJob(marketplace);
    const accepted = await load(acceptedJob.id);
    expect(accepted.status).toBe("accepted");
    expect(accepted.chatHref).not.toBeNull();
    expect(accepted.chatHistoryOnly).toBe(false);

    // No-show：条件更新把 grabbed 推到 withdrawn + noShowAt（同 seedNoShow）。
    const noShowJob = await seedOpenJob(workerRouteState.repo!);
    const noShowGrab = await marketplace.grab("worker-1", noShowJob.id);
    await workerRouteState.repo!.transitionAssignment(
      {
        ...noShowGrab,
        status: "withdrawn",
        noShowAt: new Date("2027-01-11T20:30:00Z"),
      },
      preconditionOf("grabbed", noShowGrab),
    );
    const noShow = await load(noShowJob.id);
    expect(noShow.chatHref).toBe(`/assignments/${noShowGrab.id}/chat`);
    expect(noShow.chatHistoryOnly).toBe(true);

    // Job 已取消：Grab 后走真实取消流程；取消后入口仍在。
    const cancelledJob = await seedOpenJob(workerRouteState.repo!);
    const cancelledGrab = await marketplace.grab("worker-1", cancelledJob.id);
    await marketplace.cancelJob("requester-1", cancelledJob.id);
    const cancelled = await load(cancelledJob.id);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.chatHref).toBe(`/assignments/${cancelledGrab.id}/chat`);
    expect(cancelled.chatHistoryOnly).toBe(true);

    // grabbed：还没只读。
    const grabbedJob = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", grabbedJob.id);
    const grabbed = await load(grabbedJob.id);
    expect(grabbed.status).toBe("grabbed");
    expect(grabbed.chatHistoryOnly).toBe(false);

  });
});

// #695 决定 Q1=A（#1411）：待付款、支付失败的单还没记账（账本里没有
// 分录），详情页 loader 下发的两格是付款记录的 price 和 fee，不是账本
// 净额 0；这两种状态不给改价 / 取消入口（入口只认 open）。
describe("/requester/jobs/:jobId loader：待付款 / 支付失败的单金额取付款记录（#695 Q1=A）", () => {
  const PRICE = 50_000;
  const FEE = 2_500;

  /** 走待付款流程落一张 requester-1 的单；failed 时再结算成支付失败
   *（一条分录都不记）。 */
  async function seedUnpaidJob(failed: boolean): Promise<Job> {
    const repo = workerRouteState.repo!;
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const job = await repo.saveJobAwaitingPayment(
      {
        requesterId: "requester-1",
        title: "Fence painting",
        description: { text: "Pay first", lang: "en" },
        price: PRICE,
        timeWindow: {
          start: new Date("2027-01-08T20:00:00Z"),
          end: new Date("2027-01-08T22:00:00Z"),
        },
        status: "open",
        publishedAt: new Date("2027-01-04T00:00:00Z"),
      },
      { price: PRICE, fee: FEE },
    );
    if (failed) {
      await repo.settleJobPayment(job.id, "failed", []);
    }
    return job;
  }

  it.each([
    { failed: false, status: "pendingPayment", canPay: true },
    { failed: true, status: "paymentFailed", canPay: false },
  ])(
    "$status：下发的状态与两格金额是付款记录的，不给改价 / 取消入口",
    async ({ failed, status, canPay }) => {
      const { requesterJobDetail, commitLogin } = await loadRoutes();
      const job = await seedUnpaidJob(failed);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const data = (await requesterJobDetail.loader(
        getDetailLoaderArgs(job.id, { Cookie: cookie }),
      )) as {
        status: string;
        jobPriceCents: number;
        serviceFeeCents: number;
        publishServiceFeeCents: number;
        canEdit: boolean;
        canCancel: boolean;
        canPay: boolean;
      };

      expect(data).toMatchObject({
        status,
        jobPriceCents: PRICE,
        serviceFeeCents: FEE,
        publishServiceFeeCents: FEE,
        canEdit: false,
        canCancel: false,
      });
      // #1482：去付款入口只给本人待付款的单（支付失败的单付款页不放行）。
      expect(data.canPay).toBe(canPay);
    },
  );
});

// #1482：详情页「去付款」入口的判定。canPay 只看两点——Job 是
// pendingPayment、且是本人的单（onBehalfOf 为空）：付款页对 Organization
// 名义的单一律 404（ADR 0007），Member 代看时不给按钮；paymentFailed 的单
// 付款页不放行（302 回详情），同样不给（上一组 it.each 已断言）。
describe("/requester/jobs/:jobId loader：去付款（#1482）", () => {
  it("open 的单：canPay false", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { status: string; canPay: boolean };

    expect(data.status).toBe("open");
    expect(data.canPay).toBe(false);
  });

  it("Organization Member 代看待付款单：canPay false（按钮不显示）", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    await repo.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const org = await seedOrganization(repo);
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "requester-2",
      role: "member",
    });
    // Organization 名义的待付款单：requesterId 是 orgId、publishedBy 是
    // 发布它的 Member（ADR 0007）。
    const job = await repo.saveJobAwaitingPayment(
      {
        requesterId: org.id,
        publishedBy: "requester-1",
        title: "Garden tidy-up",
        description: { text: "Mow the lawn", lang: "en" },
        price: 12_000,
        timeWindow: {
          start: new Date("2027-01-11T20:00:00Z"),
          end: new Date("2027-01-11T22:00:00Z"),
        },
        status: "open",
        publishedAt: new Date("2027-01-10T08:00:00Z"),
      },
      { price: 12_000, fee: 600 },
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      canPay: boolean;
      organizationName: string | null;
    };

    // 单本身是 pendingPayment，但付款页对 Organization 名义的单一律 404，
    // 按钮不下发。
    expect(data.status).toBe("pendingPayment");
    expect(data.organizationName).not.toBeNull();
    expect(data.canPay).toBe(false);
  });
});

// #1874（#1852 拆 3/6）：付款回跳的自动等待。URL 带 ?paid=1（付款页
// return_url 拼的，Stripe 回跳时还会追加自己的参数）且是本人待付款的单、
// 付款记录仍是 pending 时下发 awaitingPaymentConfirmation: true，组件据此
// 在浏览器端每 2 秒重新取数等 webhook；其余一律 false——非回跳打开行为
// 不变，乱序（付款记录先于 Job 推进，#1011 审查）、已付款、Organization
// 代看（canPay false）都不等待。
describe("/requester/jobs/:jobId loader：付款回跳的自动等待（#1874）", () => {
  /** 一张停在 pendingPayment 的单 + pending 付款记录（requester-1 个人，
   *  写法同上面 #695 组的 seedUnpaidJob）。 */
  async function seedAwaitingPayment(): Promise<Job> {
    const repo = workerRouteState.repo!;
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    return repo.saveJobAwaitingPayment(
      {
        requesterId: "requester-1",
        title: "Fence painting",
        description: { text: "Pay first", lang: "en" },
        price: 12_000,
        timeWindow: {
          start: new Date("2027-01-08T20:00:00Z"),
          end: new Date("2027-01-08T22:00:00Z"),
        },
        status: "open",
        publishedAt: new Date("2027-01-04T00:00:00Z"),
      },
      { price: 12_000, fee: 600 },
    );
  }

  /** 乱序用例（#1011 审查、#3406）的测试口：只改付款记录状态、不动
   *  Job；deleteJobPayment 造「待付款但还没补 Payment Intent」的异常单。
   *  写法同 app/routes/requester.jobs.$jobId.pay.test.ts 的
   *  PayRouteRepository。 */
  class PaymentAheadRepository extends InMemoryRepository {
    async setJobPaymentStatus(
      jobId: string,
      status: JobPaymentStatus,
    ): Promise<void> {
      const payment = this.jobPayments.get(jobId);
      if (payment !== undefined) {
        this.jobPayments.set(jobId, { ...payment, status });
      }
    }

    deleteJobPayment(jobId: string): void {
      this.jobPayments.delete(jobId);
    }
  }

  it("带 paid=1 且付款记录仍是 pending：awaitingPaymentConfirmation true", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const job = await seedAwaitingPayment();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(
        job.id,
        { Cookie: cookie },
        `http://x/requester/jobs/${job.id}?paid=1&redirect_status=succeeded&payment_intent=pi_1`,
      ),
    )) as { canPay: boolean; awaitingPaymentConfirmation: boolean };

    expect(data.canPay).toBe(true);
    expect(data.awaitingPaymentConfirmation).toBe(true);
    // 归属门的 1 次（#695）之外只多查这 1 次付款记录，不随轮询增长。
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;
    await requesterJobDetail.loader(
      getDetailLoaderArgs(
        job.id,
        { Cookie: cookie },
        `http://x/requester/jobs/${job.id}?paid=1`,
      ),
    );
    expect(repoCounted.calls.getJobPayment).toBe(2);
  });

  it("不带 paid（非回跳打开）：false，也不多查付款记录", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const job = await seedAwaitingPayment();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { awaitingPaymentConfirmation: boolean };

    expect(data.awaitingPaymentConfirmation).toBe(false);
    // 归属门为待付款单查的那 1 次（#695 的两格金额）之外不多查：轮询只
    // 在浏览器端，loader 不留定时任务。
    expect(repoCounted.calls.getJobPayment).toBe(1);
  });

  it("paid=0（脏值只认字面 1）：false", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const job = await seedAwaitingPayment();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(
        job.id,
        { Cookie: cookie },
        `http://x/requester/jobs/${job.id}?paid=0`,
      ),
    )) as { awaitingPaymentConfirmation: boolean };

    expect(data.awaitingPaymentConfirmation).toBe(false);
  });

  it("带 paid=1 但付款记录已 succeeded（webhook 未到的乱序，#3406）：true，进入确认中", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const repo = new PaymentAheadRepository();
    workerRouteState.repo = repo;
    const job = await seedAwaitingPayment();
    await repo.setJobPaymentStatus(job.id, "succeeded");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(
        job.id,
        { Cookie: cookie },
        `http://x/requester/jobs/${job.id}?paid=1`,
      ),
    )) as { canPay: boolean; awaitingPaymentConfirmation: boolean };

    // Job 还停在 pendingPayment（canPay true），付款记录已推进成
    // succeeded：webhook 马上就到（#3406 推翻 #1011 审查的旧口径），
    // 进入确认中让页面继续自动刷新，不露出 Pay now。
    expect(data.canPay).toBe(true);
    expect(data.awaitingPaymentConfirmation).toBe(true);
  });

  it("带 paid=1 但付款记录已 failed：false（Job 即将转 paymentFailed）", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const repo = new PaymentAheadRepository();
    workerRouteState.repo = repo;
    const job = await seedAwaitingPayment();
    await repo.setJobPaymentStatus(job.id, "failed");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(
        job.id,
        { Cookie: cookie },
        `http://x/requester/jobs/${job.id}?paid=1`,
      ),
    )) as { canPay: boolean; awaitingPaymentConfirmation: boolean };

    expect(data.canPay).toBe(true);
    expect(data.awaitingPaymentConfirmation).toBe(false);
  });

  it("带 paid=1 但没有付款记录（待付款但还没补 Payment Intent 的异常单）：false", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const repo = new PaymentAheadRepository();
    workerRouteState.repo = repo;
    const job = await seedAwaitingPayment();
    repo.deleteJobPayment(job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(
        job.id,
        { Cookie: cookie },
        `http://x/requester/jobs/${job.id}?paid=1`,
      ),
    )) as { canPay: boolean; awaitingPaymentConfirmation: boolean };

    expect(data.canPay).toBe(true);
    expect(data.awaitingPaymentConfirmation).toBe(false);
  });

  it("带 paid=1 但单已付款（open）：false", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(
        job.id,
        { Cookie: cookie },
        `http://x/requester/jobs/${job.id}?paid=1`,
      ),
    )) as { status: string; awaitingPaymentConfirmation: boolean };

    expect(data.status).toBe("open");
    expect(data.awaitingPaymentConfirmation).toBe(false);
  });

  it("Organization Member 代看带 paid=1：false，也不查付款记录", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    await repo.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const org = await seedOrganization(repo);
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "requester-2",
      role: "member",
    });
    const job = await repo.saveJobAwaitingPayment(
      {
        requesterId: org.id,
        publishedBy: "requester-1",
        title: "Garden tidy-up",
        description: { text: "Mow the lawn", lang: "en" },
        price: 12_000,
        timeWindow: {
          start: new Date("2027-01-11T20:00:00Z"),
          end: new Date("2027-01-11T22:00:00Z"),
        },
        status: "open",
        publishedAt: new Date("2027-01-10T08:00:00Z"),
      },
      { price: 12_000, fee: 600 },
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");
    const repoCounted = countingProxy(repo);
    workerRouteState.repo = repoCounted.proxy;

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(
        job.id,
        { Cookie: cookie },
        `http://x/requester/jobs/${job.id}?paid=1`,
      ),
    )) as { canPay: boolean; awaitingPaymentConfirmation: boolean };

    // canPay false（付款页对 Organization 名义的单一律 404）：不轮询，
    // 付款记录只有归属门查的那 1 次。
    expect(data.canPay).toBe(false);
    expect(data.awaitingPaymentConfirmation).toBe(false);
    expect(repoCounted.calls.getJobPayment).toBe(1);
  });
});

// #2809：以 Organization 名义发布（publishedBy 有值）的 pendingPayment 单
// 走离线扣款（ADR 0010），扣款结果靠 webhook 推进——loader 下发
// orgChargeProcessing: true，组件据此把状态签换成「付款处理中」并每 2 秒
// 重新取数；个人发布的待付款单（publishedBy 没有）不受影响，仍是 false。
describe("/requester/jobs/:jobId loader：Organization 名义的扣款处理中（#2809）", () => {
  /** 以 Organization 名义发布、停在 pendingPayment 的单（publishedBy 是
   *  发布的 Member，写法照上面 #1874 组的代看用例）。 */
  async function seedOrgAwaitingPayment(
    repo: InMemoryRepository,
  ): Promise<Job> {
    await seedWorkerRouteUsers(repo);
    await repo.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const org = await seedOrganization(repo);
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "requester-2",
      role: "member",
    });
    return repo.saveJobAwaitingPayment(
      {
        requesterId: org.id,
        publishedBy: "requester-2",
        title: "Garden tidy-up",
        description: { text: "Mow the lawn", lang: "en" },
        price: 12_000,
        timeWindow: {
          start: new Date("2027-01-11T20:00:00Z"),
          end: new Date("2027-01-11T22:00:00Z"),
        },
        status: "open",
        publishedAt: new Date("2027-01-10T08:00:00Z"),
      },
      { price: 12_000, fee: 600 },
    );
  }

  it("Organization 名义、Member 代看自己的单：orgChargeProcessing true，canPay false", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    const job = await seedOrgAwaitingPayment(repo);
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { canPay: boolean; orgChargeProcessing: boolean };

    // 扣款由平台向 Organization 的付款方式发起，付款页对这种单一律
    // 404（ADR 0007），canPay false；等 webhook 的期间下发 true。
    expect(data.canPay).toBe(false);
    expect(data.orgChargeProcessing).toBe(true);
  });

  it("个人发布的待付款单：orgChargeProcessing false，行为不变", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    // 个人待付款单（requester-1，publishedBy 没有），写法同 #1874 组的
    // seedAwaitingPayment。
    const repo = workerRouteState.repo!;
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const job = await repo.saveJobAwaitingPayment(
      {
        requesterId: "requester-1",
        title: "Fence painting",
        description: { text: "Pay first", lang: "en" },
        price: 12_000,
        timeWindow: {
          start: new Date("2027-01-08T20:00:00Z"),
          end: new Date("2027-01-08T22:00:00Z"),
        },
        status: "open",
        publishedAt: new Date("2027-01-04T00:00:00Z"),
      },
      { price: 12_000, fee: 600 },
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { canPay: boolean; orgChargeProcessing: boolean };

    expect(data.canPay).toBe(true);
    expect(data.orgChargeProcessing).toBe(false);
  });
});

/**
 * 重新发布（#637）的两种过期起点：开工后 Abandonment（withdrawn +
 * abandonedAt >= timeWindow.start，Job 直接 expired）与开工前放弃后
 * 没人抢、到点过期（abandonedAt < start，jobExpiryRule 推进）。写法照
 * #775 的用例（seedWorkerRouteUsers + seedOpenJob + marketplace 命令）。
 * Time Window 开始是 2027-01-11T20:00Z，假时钟起点 2027-01-10T08:00Z，
 * 前进 36 小时到开始。
 */
describe("/requester/jobs/:jobId loader：重新发布（#637）", () => {
  const HOUR_MS = 3_600_000;

  it("开工后放弃、Job 过期：canRepublish 与 abandonedAfterStart 都为 true", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", job.id);
    workerRouteState.clock!.advance(36 * HOUR_MS + 60_000);
    await marketplace.abandon("worker-1", grabbed.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      canRepublish: boolean;
      abandonedAfterStart: {
        status: "refunded" | "processing" | "partial";
        refundedCents: number;
        notAutoRefundedCents: number;
      } | null;
      canCopy: boolean;
    };

    expect(data.status).toBe("expired");
    expect(data.canRepublish).toBe(true);
    // 过期单已有「重新发布」链接（同一个 ?from= href），canCopy 排除
    // expired（#3095）：同一页不出现两条去发布页的链接。
    expect(data.canCopy).toBe(false);
    // seedOpenJob 没有账本分录（没托管过钱）：放弃退款分录不存在，
    // 没有钱在途就不夸大成处理中（#1876，status 为 refunded）。
    expect(data.abandonedAfterStart).toEqual({
      status: "refunded",
      refundedCents: 0,
      notAutoRefundedCents: 0,
    });
  });

  // #2161：开工后放弃的单，旧记录上可能还挂着待批准 Variation——路由
  // 按 abandonedAt 筛掉旧记录后，loader 不下发验收区 / Variation / 评分，
  // accept / rate / approveVariation 都按冲突处理，旧记录与账本、网关
  // 不受影响（#903 验收时转到 #634 的后续）。
  it("开工后放弃（旧记录挂着待批准 Variation）：loader 不下发验收 / Variation / 评分，accept / rate / approveVariation 均 409", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedPendingVariation(marketplace);
    // 推到 Time Window 开始后 1 分钟（时钟起点 2027-01-10T08:00Z，
    // start 2027-01-11T20:00Z，写法同上面的用例）。Variation 在
    // start−1h 提出，此刻只过 61 分钟，不会因满 2 小时被视为 rejected。
    workerRouteState.clock!.advance(36 * HOUR_MS + 60_000);
    const abandoned = await marketplace.abandon("worker-1", assignment.id);
    // 前提：Job 已过期、只剩一条已放弃的记录（grab / abandon 返回的是
    // 快照，回库重读核对，见 :796 注释）。
    expect((await workerRouteState.repo!.getJob(job.id))?.status).toBe(
      "expired",
    );
    expect(await assignmentStatus(abandoned.id)).toBe("withdrawn");
    const before = await workerRouteState.repo!.getAssignment(abandoned.id);
    expect(before?.abandonedAt).toBeInstanceOf(Date);
    const ledgerBefore = (await jobLedger(job.id)).length;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      acceptance: unknown;
      variation: unknown;
      variationIndex: number | null;
      pendingVariationFeeCents: number | null;
      myRating: number | null;
      variationActionable: boolean;
      canRate: boolean;
    };
    expect(data.status).toBe("expired");
    expect(data.acceptance).toBeNull();
    expect(data.variation).toBeNull();
    expect(data.variationIndex).toBeNull();
    expect(data.pendingVariationFeeCents).toBeNull();
    expect(data.myRating).toBeNull();
    expect(data.variationActionable).toBe(false);
    expect(data.canRate).toBe(false);

    // 没有在用 Assignment：accept 按「单不在待验收」409，rate 带合法
    // 分数（否则先被 400 拦下）、approveVariation 不带 variationIndex。
    const acceptResult = (await requesterJobDetail.action(
      acceptActionArgs(job.id, { Cookie: cookie }),
    )) as { data: { conflict: boolean }; init: ResponseInit };
    expect(acceptResult.init.status).toBe(409);
    expect(acceptResult.data).toEqual({ conflict: true });

    const rateResult = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "rate", score: "4" },
        { Cookie: cookie },
      ),
    )) as unknown as {
      data: { conflict: boolean; intent?: string };
      init: ResponseInit;
    };
    expect(rateResult.init.status).toBe(409);
    expect(rateResult.data).toEqual({ conflict: true, intent: "rate" });

    const approveResult = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "approveVariation" },
        { Cookie: cookie },
      ),
    )) as unknown as {
      data: { conflict: boolean; intent?: string };
      init: ResponseInit;
    };
    expect(approveResult.init.status).toBe(409);
    expect(approveResult.data).toEqual({
      conflict: true,
      intent: "approveVariation",
    });

    // 三次调用都停在 409 门：旧记录（含待批准的 Variation）原样保留，
    // 账本与网关收支不动（seedOpenJob 没账本，按前后条数比）。
    const after = await workerRouteState.repo!.getAssignment(abandoned.id);
    expect(after?.status).toBe(before?.status);
    expect(after?.abandonedAt).toEqual(before?.abandonedAt);
    expect(after?.variations).toEqual(before?.variations);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it("恰好在 timeWindow.start 时刻放弃：abandonedAfterStart 为 true（边界含等号）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", job.id);
    // 前进整 36 小时：时钟正好停在 Time Window 开始（2027-01-11T20:00Z）。
    workerRouteState.clock!.advance(36 * HOUR_MS);
    expect(workerRouteState.clock!.now().getTime()).toBe(
      job.timeWindow.start.getTime(),
    );
    await marketplace.abandon("worker-1", grabbed.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      abandonedAfterStart: {
        status: "refunded" | "processing" | "partial";
        refundedCents: number;
        notAutoRefundedCents: number;
      } | null;
    };

    expect(data.status).toBe("expired");
    expect(data.abandonedAfterStart).toEqual({
      status: "refunded",
      refundedCents: 0,
      notAutoRefundedCents: 0,
    });
  });

  it("另一张单开工后被放弃：本单（没有 Assignment、到点过期）abandonedAfterStart 仍为 false", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const job = await seedOpenJob(repo);
    const other = await seedOpenJob(repo);
    // 另一张单：开工后放弃，直接 expired，留下 withdrawn + abandonedAt
    // >= start 的 Assignment（与本单同一 Time Window）。
    const grabbed = await marketplace.grab("worker-2", other.id);
    workerRouteState.clock!.advance(36 * HOUR_MS + 60_000);
    await marketplace.abandon("worker-2", grabbed.id);
    // 本单没人抢，按 jobExpiryRule 的同一份条件推到 expired（写法同下
    // 一个用例）。
    const current = await repo.getJob(job.id);
    expect(current?.status).toBe("open");
    await repo.transitionOpenJobWithEntries(
      { ...current!, status: "expired" },
      { status: "open", price: current!.price },
      [],
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const otherData = (await requesterJobDetail.loader(
      getDetailLoaderArgs(other.id, { Cookie: cookie }),
    )) as {
      status: string;
      abandonedAfterStart: {
        status: "refunded" | "processing" | "partial";
        refundedCents: number;
        notAutoRefundedCents: number;
      } | null;
    };
    expect(otherData.status).toBe("expired");
    expect(otherData.abandonedAfterStart).toEqual({
      status: "refunded",
      refundedCents: 0,
      notAutoRefundedCents: 0,
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      canRepublish: boolean;
      abandonedAfterStart: {
        status: "refunded" | "processing" | "partial";
        refundedCents: number;
        notAutoRefundedCents: number;
      } | null;
    };

    expect(data.status).toBe("expired");
    expect(data.canRepublish).toBe(true);
    expect(data.abandonedAfterStart).toBeNull();
  });

  it("开工前放弃、之后没人抢、到点过期：只显示链接（abandonedAfterStart false）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", job.id);
    // Time Window 开始前放弃：Job 回 open（#631），账上托管原样保留。
    await marketplace.abandon("worker-1", grabbed.id);
    workerRouteState.clock!.advance(36 * HOUR_MS + 60_000);
    // 到点过期是 advanceToNow 里注入的 jobExpiryRule（#391）干的：
    // worker-routes 的测试 Marketplace 不注入 dueRules，这里按规则的
    // 同一份条件写（transitionOpenJobWithEntries）把单推到 expired，
    // 造出「开工前放弃、之后没人抢而过期」的状态（规则本身的行为在
    // job-expiry.test.ts 覆盖，loader 只读状态与 Assignment）。
    const current = await workerRouteState.repo!.getJob(job.id);
    expect(current?.status).toBe("open");
    await workerRouteState.repo!.transitionOpenJobWithEntries(
      { ...current!, status: "expired" },
      { status: "open", price: current!.price },
      [],
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { status: string; canRepublish: boolean; abandonedAfterStart: {
        status: "refunded" | "processing" | "partial";
        refundedCents: number;
        notAutoRefundedCents: number;
      } | null };

    expect(data.status).toBe("expired");
    expect(data.canRepublish).toBe(true);
    expect(data.abandonedAfterStart).toBeNull();
  });

  it("open 的单：canRepublish / canPay 都 false，canCopy true（#3095）", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { status: string; canRepublish: boolean; canCopy: boolean; abandonedAfterStart: {
        status: "refunded" | "processing" | "partial";
        refundedCents: number;
        notAutoRefundedCents: number;
      } | null };

    expect(data.status).toBe("open");
    expect(data.canRepublish).toBe(false);
    // 本人的非过期单都有「再发一单」入口（#3095）：发布页 ?from= 只比对
    // 归属、不看状态，open 的单预填照常生效。
    expect(data.canCopy).toBe(true);
    expect(data.abandonedAfterStart).toBeNull();
  });

  it("Organization Member 代看过期单：canRepublish false（链接不显示）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    await repo.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const org = await seedOrganization(repo);
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "requester-2",
      role: "member",
    });
    const job = await marketplace.publishJob({
      requesterId: org.id,
      publishedBy: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 12000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      address: {
        street: "12 Main Street",
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: "1060",
      },
    });
    const grabbed = await marketplace.grab("worker-1", job.id);
    workerRouteState.clock!.advance(36 * HOUR_MS + 60_000);
    await marketplace.abandon("worker-1", grabbed.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      canRepublish: boolean;
      abandonedAfterStart: {
        status: "refunded" | "processing" | "partial";
        refundedCents: number;
        notAutoRefundedCents: number;
      } | null;
      organizationName: string | null;
    };

    // Member 代看（onBehalfOf）：单本身是 expired，但链接不下发。
    expect(data.status).toBe("expired");
    expect(data.organizationName).not.toBeNull();
    expect(data.canRepublish).toBe(false);
    // 这单用 marketplace.publishJob 发布（托管过钱）：放弃退回的分录已
    // 在账本、网关记录还没有，处理中为 true（#1876）。
    expect(data.abandonedAfterStart).toEqual({
      status: "processing",
      refundedCents: 0,
      notAutoRefundedCents: 0,
    });
  });

  // #3095 起 Member 代看的非过期单不给「再发一单」；#3334 放宽为本企业
  // 有发单权限的成员（admin、带 paymentLimitCents 键的 Member）可以，
  // 普通 Member（无 paymentLimitCents 键）仍不给——发布页 ?from= 对他
  // 不预填，点了只会看到空表单。
  it("无发单权限的 Member（无 paymentLimitCents 键）代看本企业 open 单：canCopy false（#3334）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    await repo.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const org = await seedOrganization(repo);
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "requester-2",
      role: "member",
    });
    const job = await marketplace.publishJob({
      requesterId: org.id,
      publishedBy: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 12000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      address: {
        street: "12 Main Street",
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: "1060",
      },
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { status: string; canRepublish: boolean; canCopy: boolean };

    expect(data.status).toBe("open");
    expect(data.canRepublish).toBe(false);
    expect(data.canCopy).toBe(false);
  });

  // #3334：本企业有发单权限的成员看到「再发一单」。canPublishOnBehalf
  // 看成员行的角色或 paymentLimitCents 键（归属门刚查到的 access.member，
  // 不另查库）；权限门测试要「去掉检查就变红」：去掉 canCopy 里的
  // canPublishOnBehalf 条件这两条会变 true 失败。
  it("管理员代看本企业 open 单：canCopy true（#3334）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const org = await seedOrganization(repo);
    const job = await marketplace.publishJob({
      requesterId: org.id,
      publishedBy: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 12000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      address: {
        street: "12 Main Street",
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: "1060",
      },
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { status: string; canRepublish: boolean; canCopy: boolean };

    expect(data.status).toBe("open");
    expect(data.canRepublish).toBe(false);
    expect(data.canCopy).toBe(true);
  });

  it("已授权的 Member（paymentLimitCents 键在）代看本企业 open 单：canCopy true（#3334）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    await repo.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const org = await seedOrganization(repo);
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "requester-2",
      role: "member",
    });
    // 授权只有 setOrganizationMemberPaymentLimit 一个入口（fake 与 PG
    // 同一口径：addOrganizationMember 不带授权）。
    expect(
      await repo.setOrganizationMemberPaymentLimit(
        org.id,
        "requester-2",
        500_000,
      ),
    ).toBe(true);
    const job = await marketplace.publishJob({
      requesterId: org.id,
      publishedBy: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 12000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      address: {
        street: "12 Main Street",
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: "1060",
      },
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { status: string; canRepublish: boolean; canCopy: boolean };

    expect(data.status).toBe("open");
    expect(data.canCopy).toBe(true);
  });

  // 排除规则（#3095）对有发单权限的成员同样生效：expired 已有「重新发布」
  // 链接、paymentFailed 只读卡已有不带 ?from= 的新单链接，同一页不出现
  // 两条去发布页的链接。
  it("管理员代看本企业 expired 单：canCopy false（#3334）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const org = await seedOrganization(repo);
    const job = await marketplace.publishJob({
      requesterId: org.id,
      publishedBy: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 12000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      address: {
        street: "12 Main Street",
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: "1060",
      },
    });
    const grabbed = await marketplace.grab("worker-1", job.id);
    workerRouteState.clock!.advance(36 * 3_600_000 + 60_000);
    await marketplace.abandon("worker-1", grabbed.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { status: string; canRepublish: boolean; canCopy: boolean };

    expect(data.status).toBe("expired");
    expect(data.canRepublish).toBe(false);
    expect(data.canCopy).toBe(false);
  });

  it("管理员代看本企业 paymentFailed 单：canCopy false（#3334）", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const org = await seedOrganization(repo);
    const job = await repo.saveJobAwaitingPayment(
      {
        requesterId: org.id,
        title: "Fence painting",
        description: { text: "Pay first", lang: "en" },
        price: 50_000,
        timeWindow: {
          start: new Date("2027-01-08T20:00:00Z"),
          end: new Date("2027-01-08T22:00:00Z"),
        },
        status: "open",
        publishedAt: new Date("2027-01-04T00:00:00Z"),
      },
      { price: 50_000, fee: 2_500 },
    );
    await repo.settleJobPayment(job.id, "failed", []);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { status: string; canPay: boolean; canCopy: boolean };

    expect(data.status).toBe("paymentFailed");
    expect(data.canCopy).toBe(false);
  });

  // #3334：企业单 loader 不查可发单名单——权限按归属门已带出的
  // access.member 判（canPublishOnBehalf），listOrganizationMemberships
  // ForUser 不因详情页多查（该查询只在发布页 loader 用，#1101）。
  it("企业单 loader 不调 listOrganizationMembershipsForUser（#3334）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const org = await seedOrganization(repo);
    const job = await marketplace.publishJob({
      requesterId: org.id,
      publishedBy: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 12000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      address: {
        street: "12 Main Street",
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: "1060",
      },
    });
    let membershipCalls = 0;
    const original = repo.listOrganizationMembershipsForUser.bind(repo);
    repo.listOrganizationMembershipsForUser = async (userId) => {
      membershipCalls += 1;
      return original(userId);
    };
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { canCopy: boolean };

    // 先确认确实放行了（断言非空过），再数查库次数。
    expect(data.canCopy).toBe(true);
    expect(membershipCalls).toBe(0);
  });

  // #3095：支付失败的单不给「再发一单」——那张只读卡已有一条不带 ?from=
  // 的新单链接（#1414，故意不预填），canCopy 排除 paymentFailed，同一页
  // 不出现两条去发布页的链接（本票 sandcastle:decided 拍板选 A）。
  it("支付失败的单：canCopy false（#3095）", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const job = await repo.saveJobAwaitingPayment(
      {
        requesterId: "requester-1",
        title: "Fence painting",
        description: { text: "Pay first", lang: "en" },
        price: 50_000,
        timeWindow: {
          start: new Date("2027-01-08T20:00:00Z"),
          end: new Date("2027-01-08T22:00:00Z"),
        },
        status: "open",
        publishedAt: new Date("2027-01-04T00:00:00Z"),
      },
      { price: 50_000, fee: 2_500 },
    );
    await repo.settleJobPayment(job.id, "failed", []);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { status: string; canPay: boolean; canCopy: boolean };

    expect(data.status).toBe("paymentFailed");
    expect(data.canPay).toBe(false);
    expect(data.canCopy).toBe(false);
  });
});

describe("/requester/jobs/:jobId loader：404", () => {
  it("别人的单：404，抛出的值里不含该单标题", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await workerRouteState.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await workerRouteState.repo!.saveJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.loader(
        getDetailLoaderArgs(theirs.id, { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    // 404 是 data(null, ...)：整个抛出值序列化后都不该出现该单的内容。
    expect(JSON.stringify(caught)).not.toContain("Someone else's job");
    expect(JSON.stringify(caught)).not.toContain("Not yours");
  });

  // #1912：#1890 给详情页加了取货 / 送达地址，地址（ADR 0017 连坐标都是
  // 隐私数据）只给有权的人看。别人的送货单带全套地址字段与坐标，页面请求
  // 与 .data 请求走同一个 loader：都是与不存在的 id 逐字相同的 404
  //（data(null, ...)），序列化后没有该单的街道与坐标数值。
  it("别人的送货单（页面请求）：404，抛出的值里不含该单街道与坐标", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await repo.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await repo.saveJob({
      requesterId: "requester-2",
      title: "Someone else's fridge delivery",
      description: { text: "Not yours", lang: "en" },
      price: 20000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
      category: snapshotOf(
        PRESET_CATEGORIES.find((category) => category.id === "delivery")!,
      ),
      addressStreet: "77 Restricted Lane",
      addressSuburb: "Grey Lynn",
      addressCity: "Auckland",
      addressPostcode: "1021",
      dropoffStreet: "9 Private Way",
      dropoffSuburb: "Remuera",
      dropoffCity: "Auckland",
      dropoffPostcode: "1050",
      addressLat: -36.811111,
      addressLng: 174.722222,
      dropoffLat: -36.833333,
      dropoffLng: 174.804444,
    });
    // 否定断言的前提（#1101）：库里确实存了取货 / 送达街道与四个坐标，
    // fake 丢字段时下面的「不含」不会静默空过。
    const stored = await repo.getJob(theirs.id);
    expect(stored?.addressStreet).toBe("77 Restricted Lane");
    expect(stored?.dropoffStreet).toBe("9 Private Way");
    expect([
      stored?.addressLat,
      stored?.addressLng,
      stored?.dropoffLat,
      stored?.dropoffLng,
    ]).toEqual([-36.811111, 174.722222, -36.833333, 174.804444]);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.loader(
        getDetailLoaderArgs(theirs.id, { Cookie: cookie }),
      ),
    );
    const missing = await catchThrown(() =>
      requesterJobDetail.loader(
        getDetailLoaderArgs("nonexistent", { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    // 与不存在的 id 是同一个响应（序列化后逐字相同），不区分两者。
    const serialized = JSON.stringify(caught);
    expect(serialized).toBe(JSON.stringify(missing));
    expect(serialized).not.toContain("77 Restricted Lane");
    expect(serialized).not.toContain("9 Private Way");
    for (const value of [-36.811111, 174.722222, -36.833333, 174.804444]) {
      expect(serialized).not.toContain(String(value));
    }
  });

  it("别人的送货单（.data 请求）：同样 404，与不存在的 id 同响应，不含该单街道与坐标", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await repo.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await repo.saveJob({
      requesterId: "requester-2",
      title: "Someone else's sofa delivery",
      description: { text: "Not yours", lang: "en" },
      price: 20000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
      category: snapshotOf(
        PRESET_CATEGORIES.find((category) => category.id === "delivery")!,
      ),
      addressStreet: "41 Hidden Court",
      addressSuburb: "Mount Albert",
      addressCity: "Auckland",
      addressPostcode: "1025",
      dropoffStreet: "6 Secluded Rise",
      dropoffSuburb: "Mission Bay",
      dropoffCity: "Auckland",
      dropoffPostcode: "1071",
      addressLat: -36.855555,
      addressLng: 174.716666,
      dropoffLat: -36.822222,
      dropoffLng: 174.827777,
    });
    const stored = await repo.getJob(theirs.id);
    expect(stored?.addressStreet).toBe("41 Hidden Court");
    expect(stored?.dropoffStreet).toBe("6 Secluded Rise");
    expect([
      stored?.addressLat,
      stored?.addressLng,
      stored?.dropoffLat,
      stored?.dropoffLng,
    ]).toEqual([-36.855555, 174.716666, -36.822222, 174.827777]);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.loader(
        getDetailLoaderArgs(
          theirs.id,
          { Cookie: cookie },
          `http://x/requester/jobs/${theirs.id}.data`,
        ),
      ),
    );
    const missing = await catchThrown(() =>
      requesterJobDetail.loader(
        getDetailLoaderArgs(
          "nonexistent",
          { Cookie: cookie },
          "http://x/requester/jobs/nonexistent.data",
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    const serialized = JSON.stringify(caught);
    expect(serialized).toBe(JSON.stringify(missing));
    expect(serialized).not.toContain("41 Hidden Court");
    expect(serialized).not.toContain("6 Secluded Rise");
    for (const value of [-36.855555, 174.716666, -36.822222, 174.827777]) {
      expect(serialized).not.toContain(String(value));
    }
  });

  it("不存在的 jobId：同样 404（jobs.id 是 text，任意字符串只是查不到）", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await seedMyJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.loader(
        getDetailLoaderArgs("nonexistent", { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  // 含 NUL 等控制字符的 id 在 PG 侧是 invalid byte sequence 的 500（#325），
  // repository 层按「不存在」挡下后应与上面走同一个 404；页面请求与
  // .data 请求走的是同一个 loader。
  it.each(controlChars)(
    "控制字符的 jobId（$label）：同样 404",
    async ({ value }) => {
      const { requesterJobDetail, commitLogin } = await loadRoutes();
      await seedMyJob(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const caught = await catchThrown(() =>
        requesterJobDetail.loader(
          getDetailLoaderArgs(value, { Cookie: cookie }),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    },
  );

  // #767 拆 2+3：Organization 名下的单放行给 Member（admin / member 都
  // 放行，成员关系实时查）；非成员与不存在的 id 同一个 404，响应里不含
  // 该单内容。造数用 seedOrgJob。
  it("非成员打开 Organization 的单（页面请求）：404，与不存在的 id 同响应，抛出值里不含该单标题", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const { job } = await seedOrgJob(false);
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    const caught = await catchThrown(() =>
      requesterJobDetail.loader(
        getDetailLoaderArgs(job.id, { Cookie: cookie }),
      ),
    );
    const missing = await catchThrown(() =>
      requesterJobDetail.loader(
        getDetailLoaderArgs("nonexistent", { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    // 与不存在的 id 是同一个响应（序列化后逐字相同），不区分两者。
    expect(JSON.stringify(caught)).toBe(JSON.stringify(missing));
    expect(JSON.stringify(caught)).not.toContain("Garden tidy-up");
    // #1912：seedOpenJob 的单自带取货地址，非成员拿 404 也拿不到地址。
    expect(JSON.stringify(caught)).not.toContain("12 Main Street");
    expect(JSON.stringify(caught)).not.toContain("Mt Wellington");
  });

  it("非成员打开 Organization 的单（.data 请求）：同样 404，与不存在的 id 同响应，不含该单地址", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const { job } = await seedOrgJob(false);
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    const caught = await catchThrown(() =>
      requesterJobDetail.loader(
        getDetailLoaderArgs(job.id, { Cookie: cookie }, `http://x/requester/jobs/${job.id}.data`),
      ),
    );
    const missing = await catchThrown(() =>
      requesterJobDetail.loader(
        getDetailLoaderArgs("nonexistent", { Cookie: cookie }, "http://x/requester/jobs/nonexistent.data"),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(JSON.stringify(caught)).toBe(JSON.stringify(missing));
    expect(JSON.stringify(caught)).not.toContain("12 Main Street");
    expect(JSON.stringify(caught)).not.toContain("Mt Wellington");
  });

  it("Member 打开 Organization 的单：正常返回该单内容、Organization 名与取货地址", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const { org, job } = await seedOrgJob(true);
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      title: string;
      status: string;
      organizationName: string | null;
      jobPriceCents: number;
      pickupAddress: string | null;
    };

    expect(data.title).toBe("Garden tidy-up");
    expect(data.status).toBe("open");
    expect(data.jobPriceCents).toBe(12000);
    expect(data.organizationName).toBe(org.name);
    // #1912：Organization Member 代看（ADR 0007 走现有门）同样拿到地址行
    //（seedOpenJob 的四字段按 ", " 拼好；非送货单没有送达地址）。
    expect(data.pickupAddress).toBe("12 Main Street, Mt Wellington, Auckland, 1060");
  });

  it("Member 打开 Organization 的单：同样拿到按顺序的 photoSrcs（#2266）", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const { job } = await seedOrgJob(true);
    const refs = [
      "c0ffee00-0000-4000-8000-000000000002",
      "0badf00d-0000-4000-8000-000000000001",
    ];
    await workerRouteState.repo!.saveJobPhotoRefs(job.id, refs);
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { photoSrcs: string[] };

    expect(data.photoSrcs).toEqual(refs.map((ref) => `/photos/${ref}`));
  });

  it("admin 打开 Organization 的单：同样放行（本人不是 Job 的 requesterId）", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const { job } = await seedOrgJob(true);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { title: string; organizationName: string | null };

    expect(data.title).toBe("Garden tidy-up");
    expect(data.organizationName).not.toBeNull();
  });
});

/** loader 下发的验收数据形状（#239；GeoFix 的 capturedAt 已转 ISO 字符串）。 */
type AcceptanceData = {
  beforePhotoSrcs: string[];
  checkInLocation:
    | { lat: number; lng: number; accuracyM: number; capturedAt: string }
    | null;
  // 定位核对行（#1901）：只有状态与取整后的数字。purged（#3325 第 7
  // 项，4/4）是定位已清理、只剩距离档。
  checkInDistance:
    | { kind: "exact"; meters: number; mismatch: boolean }
    | { kind: "estimate"; km: number | "<1" }
    | { kind: "noLocation" }
    | { kind: "unknown" }
    | { kind: "purged"; band: DistanceBand };
  /** 距离档（#3325 第 7 项，4/4）：定位已清理时水印用；没有值时无键。 */
  checkInLocationBand?: DistanceBand;
  evidencePhotoSrcs: string[];
  /** 每张照片自己的拍摄时间（#412）：键是照片 src、值是 ISO 字符串；
   * 没有拍摄时间的照片（旧数据）没有键。 */
  photoCapturedAt: Record<string, string>;
  noteText: string;
  evidenceLocation:
    | { lat: number; lng: number; accuracyM: number; capturedAt: string }
    | null;
  evidenceDistance:
    | { kind: "exact"; meters: number; mismatch: boolean }
    | { kind: "estimate"; km: number | "<1" }
    | { kind: "noLocation" }
    | { kind: "unknown" }
    | { kind: "purged"; band: DistanceBand };
  evidenceLocationBand?: DistanceBand;
  payableCents: number;
};

describe("/requester/jobs/:jobId loader：待验收数据（#239）", () => {
  it("打回过的单：loader 照常返回，序列化后没有运营事件记录的 events 键（#3319）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    await marketplace.reject("requester-1", assignment.id, {
      reason: { text: "Not clean.", lang: "en" },
      photos: [new Uint8Array([7, 7])],
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Record<string, unknown>;

    // 先断言 loader 返回成功（打回不影响发单方页面的正常下发），再锁
    // 「不显示打回理由」：运营事件记录（含打回理由）根本不下发给发单方，
    // 序列化后没有 events 键。
    expect(typeof data.status).toBe("string");
    expect(JSON.parse(JSON.stringify(data))).not.toHaveProperty("events");
  });

  it("evidenceSubmitted：下发照片 src、定位（ISO 字符串）、完工说明与 Worker 应付", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { acceptance: AcceptanceData | null };

    expect(result.acceptance).not.toBeNull();
    const acceptance = result.acceptance!;
    // checkIn 现在只写新列（#408），1 张就是新列那 1 张。
    expect(acceptance.beforePhotoSrcs).toEqual(
      assignment.beforePhotoRefs!.map((ref) => `/photos/${ref}`),
    );
    // 定位要过 JSON 序列化：capturedAt 是 ISO 字符串，不是 Date。
    expect(acceptance.checkInLocation).toEqual({
      ...CHECK_IN_LOCATION,
      capturedAt: "2027-01-10T07:00:00.000Z",
    });
    expect(acceptance.evidencePhotoSrcs).toEqual(
      assignment.evidence!.photoRefs.map((ref) => `/photos/${ref}`),
    );
    // 每张照片自己的拍摄时间（#412）：Check-in 照片和完工照片各按自己的
    // ref 下发，值是 ISO 字符串（不是 Date）。withCapture 取的是测试时钟
    // 的当前时刻，是确定值。
    const capturedIso = workerRouteState.clock!.now().toISOString();
    expect(acceptance.photoCapturedAt).toEqual({
      // Check-in 照片在开放签到时刻拍（#1617 夹具拨钟），完工照片在
      // 拨回后的时钟时刻拍。
      [`/photos/${assignment.beforePhotoRefs![0]}`]: checkInOpensAt(
        job.timeWindow,
      ).toISOString(),
      ...Object.fromEntries(
        assignment.evidence!.photoRefs.map((ref) => [`/photos/${ref}`, capturedIso]),
      ),
    });
    expect(acceptance.noteText).toBe("All done.");
    expect(acceptance.evidenceLocation).toEqual({
      ...EVIDENCE_LOCATION,
      capturedAt: "2027-01-10T07:30:00.000Z",
    });
    // 定位核对行（#1901，ADR 0017）：种子单没有精确坐标，两行都是按
    // Mt Wellington 的 suburb 中心点估算（施工类两相都对比 Job 地址），
    // 不判定 Mismatch；km 已按列表距离同一口径取整，原始浮点与坐标
    // 不下发。
    expect(acceptance.checkInDistance).toEqual({
      kind: "estimate",
      km: roundDistanceKm(
        haversineKm(
          lookupSuburb("Mt Wellington", "Auckland")!,
          CHECK_IN_LOCATION,
        ),
      ),
    });
    expect(acceptance.evidenceDistance).toEqual({
      kind: "estimate",
      km: roundDistanceKm(
        haversineKm(
          lookupSuburb("Mt Wellington", "Auckland")!,
          EVIDENCE_LOCATION,
        ),
      ),
    });
    expect(acceptance.payableCents).toBe(12000);
  });

  it("Check-in 照片合并读取（#407）：新列 2 张时 beforePhotoSrcs 有 2 项", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", job.id);
    // checkIn 命令现在直接写新列（#408）：一次交 2 张（种子里
    // seedEvidenceSubmitted 只交 1 张，这里内联种 2 张）。
    const checkedIn = await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1])), withCapture(new Uint8Array([2]))],
        location: CHECK_IN_LOCATION,
      }),
    );
    await marketplace.submitCompletionEvidence("worker-1", grabbed.id, {
      photos: [withCapture(new Uint8Array([3])), withCapture(new Uint8Array([4]))],
      note: { text: "All done.", lang: "en" },
      location: EVIDENCE_LOCATION,
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { acceptance: AcceptanceData | null };

    expect(result.acceptance).not.toBeNull();
    expect(result.acceptance!.beforePhotoSrcs).toEqual(
      checkedIn.beforePhotoRefs!.map((ref) => `/photos/${ref}`),
    );
    // 拍摄时间（#412）按 ref 对应：2 张 Check-in + 2 张完工照片，四张
    // 各有一项，键正好是下发的四个照片 src。
    const acceptance = result.acceptance!;
    const capturedIso = workerRouteState.clock!.now().toISOString();
    expect(Object.keys(acceptance.photoCapturedAt).sort()).toEqual(
      [
        ...acceptance.beforePhotoSrcs,
        ...acceptance.evidencePhotoSrcs,
      ].sort(),
    );
    expect(acceptance.photoCapturedAt).toEqual({
      // Check-in 照片在开放签到时刻拍（#1617 夹具拨钟），完工照片在
      // 拨回后的时钟时刻拍。
      ...Object.fromEntries(
        acceptance.beforePhotoSrcs.map((src) => [
          src,
          checkInOpensAt(job.timeWindow).toISOString(),
        ]),
      ),
      ...Object.fromEntries(
        acceptance.evidencePhotoSrcs.map((src) => [src, capturedIso]),
      ),
    });
  });

  it("拍摄时间按 ref 对应、不按合并后的下标（#412）：旧单值 beforePhotoRef 排在最前也不让新列的照片错位，它自己没有时间", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    // 旧数据 + 新数据混排：旧单值列 1 张（没有时间），新列 2 张各有时间，
    // 完工照片 2 张各有时间。合并后的顺序是「旧、新 1、新 2」，按合并
    // 下标配对会把新列的时间整体错位一格。
    const LEGACY_REF = "legacy-before-ref";
    const CHECK_IN_TIMES = [
      new Date("2027-01-10T06:40:00.000Z"),
      new Date("2027-01-10T06:45:00.000Z"),
    ];
    const EVIDENCE_TIMES = [
      new Date("2027-01-10T07:10:00.000Z"),
      new Date("2027-01-10T07:15:00.000Z"),
    ];
    const overwritten = await workerRouteState.repo!.transitionAssignment(
      {
        ...assignment,
        beforePhotoRef: LEGACY_REF,
        beforePhotoRefs: ["before-new-1", "before-new-2"],
        beforePhotoCapturedAt: CHECK_IN_TIMES,
        evidence: {
          ...assignment.evidence!,
          photoRefs: ["after-1", "after-2"],
          photoCapturedAt: EVIDENCE_TIMES,
        },
      },
      {
        status: "evidenceSubmitted",
        rejections: assignment.rejections.length,
        variations: assignment.variations.length,
        variationPending: false,
        disputed: false,
      },
    );
    expect(overwritten).toBeDefined();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { acceptance: AcceptanceData | null };

    expect(result.acceptance).not.toBeNull();
    const acceptance = result.acceptance!;
    expect(acceptance.beforePhotoSrcs).toEqual([
      `/photos/${LEGACY_REF}`,
      "/photos/before-new-1",
      "/photos/before-new-2",
    ]);
    expect(acceptance.photoCapturedAt).toEqual({
      "/photos/before-new-1": CHECK_IN_TIMES[0].toISOString(),
      "/photos/before-new-2": CHECK_IN_TIMES[1].toISOString(),
      "/photos/after-1": EVIDENCE_TIMES[0].toISOString(),
      "/photos/after-2": EVIDENCE_TIMES[1].toISOString(),
    });
  });

  it("旧数据没有拍摄时间（#412）：只有旧单值 beforePhotoRef、两组都没有时间键时，photoCapturedAt 是空对象", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    // 旧数据的形状：Check-in 只有单值列 beforePhotoRef，没有新列、没有
    // 两组的拍摄时间键。
    const overwritten = await workerRouteState.repo!.transitionAssignment(
      {
        ...assignment,
        beforePhotoRef: "legacy-before-ref",
        beforePhotoRefs: undefined,
        beforePhotoCapturedAt: undefined,
        evidence: {
          ...assignment.evidence!,
          photoRefs: ["legacy-after-1", "legacy-after-2"],
          photoCapturedAt: undefined,
        },
      },
      {
        status: "evidenceSubmitted",
        rejections: assignment.rejections.length,
        variations: assignment.variations.length,
        variationPending: false,
        disputed: false,
      },
    );
    expect(overwritten).toBeDefined();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { acceptance: AcceptanceData | null };

    expect(result.acceptance).not.toBeNull();
    const acceptance = result.acceptance!;
    // 夹具确实是旧数据的形状：照片照常下发（Check-in 1 张 + 完工 2 张）。
    expect(acceptance.beforePhotoSrcs).toEqual(["/photos/legacy-before-ref"]);
    expect(acceptance.evidencePhotoSrcs).toEqual([
      "/photos/legacy-after-1",
      "/photos/legacy-after-2",
    ]);
    // 没有任何一张照片有拍摄时间。
    expect(acceptance.photoCapturedAt).toEqual({});
  });

  it("带已批准 Variation 时 payableCents 计入（Job 价格 + 已批准金额）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    // 审批 Variation 的流程在后续票（#18 拆票），直接写进仓库模拟已批准
    //（写法同 marketplace.test.ts「带已批准 Variation 时 Acceptance 记账」）。
    const NOW = new Date("2026-12-08T08:00:00.000Z");
    await workerRouteState.repo!.transitionAssignment(
      {
        ...assignment,
        variations: [
          {
            amount: 2500,
            status: "approved",
            note: { text: "Stairs", lang: "en" },
            proposedAt: NOW,
            respondedAt: NOW,
          },
          {
            amount: 999,
            status: "pending",
            note: { text: "Second mover", lang: "en" },
            proposedAt: NOW,
          },
        ],
      },
      {
        status: "evidenceSubmitted",
        rejections: assignment.rejections.length,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { acceptance: AcceptanceData | null };

    expect(result.acceptance!.payableCents).toBe(14500);
  });

  it("非待验收（grabbed）：acceptance 为 null", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { acceptance: AcceptanceData | null };

    expect(result.acceptance).toBeNull();
  });
});

/** loader 下发的已验收只读完工凭证（#2437）：照片 src 与定位的形状同
 * acceptance（GeoFix 已串行化、capturedAt 是 ISO 字符串）；没有验收卡
 * 的距离行、金额与表单字段。距离档（#3325 第 7 项，4/4）可选：定位已
 * 清理时水印用。 */
type CompletionEvidenceData = {
  beforePhotoSrcs: string[];
  checkInLocation:
    | { lat: number; lng: number; accuracyM: number; capturedAt: string }
    | null;
  checkInLocationBand?: DistanceBand;
  evidencePhotoSrcs: string[];
  photoCapturedAt: Record<string, string>;
  noteText: string;
  translatedNoteText?: string;
  evidenceLocation:
    | { lat: number; lng: number; accuracyM: number; capturedAt: string }
    | null;
  evidenceLocationBand?: DistanceBand;
};

/** 序列化后的 loader 数据里出现过的全部对象键（递归，含数组元素）：
 * 断言「不下发坐标」用——先确认签到进度存在，再查整份数据里有没有
 * 坐标键。 */
function objectKeysOf(value: unknown, into: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) {
      objectKeysOf(item, into);
    }
  } else if (typeof value === "object" && value !== null) {
    for (const [key, inner] of Object.entries(value)) {
      into.push(key);
      objectKeysOf(inner, into);
    }
  }
  return into;
}

describe("/requester/jobs/:jobId loader：签到进度卡（#3834，CHK-001/007）", () => {
  type ProgressResult = {
    checkInProgress: {
      checkedInAtText: string | null;
      checkInDistance: unknown;
    } | null;
    acceptance: unknown;
  };

  /** requester-1 的单推进到已签到、还没交完工证据：worker-1 抢单、带
   * 定位签到（写法同 seedEvidenceSubmitted，去掉提交完工凭证一步）。
   * coords 给了就写成 Job 的精确坐标，用来造 Location Mismatch。 */
  async function seedCheckedIn(
    marketplace: Marketplace,
    coords?: { addressLat: number; addressLng: number },
  ) {
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!, undefined, { coords });
    const grabbed = await marketplace.grab("worker-1", job.id);
    const assignment = await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      }),
    );
    return { job, assignment };
  }

  /** 以 requester-1 登录后的 cookie 调 loader，只取与签到进度有关的
   * 三块数据。 */
  async function loadProgress(
    requesterJobDetail: typeof import("./requester.jobs.$jobId"),
    jobId: string,
    cookie: string,
  ) {
    return (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as ProgressResult;
  }

  it("还没签到（grabbed）：不下发签到进度（checkInProgress 为 null）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } =
      await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await loadProgress(requesterJobDetail, job.id, cookie);

    // 键存在、值是 null：页面据此不渲染签到卡。
    expect(result).toHaveProperty("checkInProgress", null);
    expect(result.checkInProgress).toBeNull();
  });

  it("已签到未交证据、Job 没有精确坐标：下发签到时间（新西兰本地时间）与按 suburb 的估算距离，验收区仍为 null", async () => {
    const { requesterJobDetail, commitLogin, marketplace } =
      await loadRoutes();
    const { job, assignment } = await seedCheckedIn(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await loadProgress(requesterJobDetail, job.id, cookie);

    expect(assignment.status).toBe("checkedIn");
    // 签到在开放签到的时刻（夹具拨钟到 2027-01-11T19:00Z，新西兰夏令时
    // UTC+13 是 12 Jan 8:00 am）：时间按新西兰时区格式化，不是 UTC。
    expect(assignment.checkedInAt).toEqual(new Date("2027-01-11T19:00:00Z"));
    // 形状用 toEqual 锁死：进度里只有格式化好的时间与距离行，没有坐标。
    expect(result.checkInProgress).toEqual({
      checkedInAtText: "12 Jan 2027, 8:00 am",
      // 口径同验收区的签到距离行（#1901）：没有精确坐标按 Mt Wellington
      // 的 suburb 中心点估算，不判定 Mismatch。
      checkInDistance: {
        kind: "estimate",
        km: roundDistanceKm(
          haversineKm(
            lookupSuburb("Mt Wellington", "Auckland")!,
            CHECK_IN_LOCATION,
          ),
        ),
      },
    });
    // 验收区照旧等完工证据：这时还是 null。
    expect(result.acceptance).toBeNull();
    // 坐标是隐私数据（ADR 0017）：整份下发的数据里没有坐标键。
    const keys = objectKeysOf(JSON.parse(JSON.stringify(result)));
    for (const key of ["lat", "lng", "checkInLocation", "accuracyM"]) {
      expect(keys).not.toContain(key);
    }
  });

  it("已签到未交证据、离 Job 精确坐标超过 500 米：距离行带 Location Mismatch", async () => {
    const { requesterJobDetail, commitLogin, marketplace } =
      await loadRoutes();
    // Job 地址离签到定位（CHECK_IN_LOCATION）约 1 公里。
    const { job } = await seedCheckedIn(marketplace, {
      addressLat: -36.8485,
      addressLng: 174.775,
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await loadProgress(requesterJobDetail, job.id, cookie);

    expect(result.checkInProgress).toEqual({
      checkedInAtText: "12 Jan 2027, 8:00 am",
      // 精确距离是取整后的米数（原始浮点与坐标不出 loader），带标记时
      // 至少 501。
      checkInDistance: { kind: "exact", meters: 1041, mismatch: true },
    });
    expect(result.acceptance).toBeNull();
    const keys = objectKeysOf(JSON.parse(JSON.stringify(result)));
    for (const key of ["lat", "lng", "checkInLocation", "accuracyM"]) {
      expect(keys).not.toContain(key);
    }
  });

  it("签到时间按阅读者语言格式化（zh-CN）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } =
      await loadRoutes();
    const { job } = await seedCheckedIn(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const langCookie = await serializeLangCookie("zh-CN");

    const result = await loadProgress(
      requesterJobDetail,
      job.id,
      `${cookie}; ${langCookie}`,
    );

    expect(result.checkInProgress?.checkedInAtText).toBe("2027年1月12日 08:00");
  });

  it("交了完工证据（evidenceSubmitted）：签到进度收回，签到距离只在验收区出现一次", async () => {
    const { requesterJobDetail, commitLogin, marketplace } =
      await loadRoutes();
    const { job } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await loadProgress(requesterJobDetail, job.id, cookie);

    expect(result.checkInProgress).toBeNull();
    // 验收区的签到距离行照旧在（同一口径）。
    expect(result.acceptance).toMatchObject({
      checkInDistance: {
        kind: "estimate",
        km: roundDistanceKm(
          haversineKm(
            lookupSuburb("Mt Wellington", "Auckland")!,
            CHECK_IN_LOCATION,
          ),
        ),
      },
    });
  });
});

describe("/requester/jobs/:jobId loader：已验收的只读完工凭证（#2437）", () => {
  it("accepted：下发开工前 1 张、完工 2 张照片 src、拍摄时间、定位与完工说明；acceptance 为 null", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedAcceptedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      acceptance: AcceptanceData | null;
      completionEvidence: CompletionEvidenceData | null;
    };

    // 已验收不出验收和打回表单：acceptance 仍是 null（已有用例依赖）。
    expect(result.acceptance).toBeNull();
    expect(result.completionEvidence).not.toBeNull();
    const evidence = result.completionEvidence!;
    // 张数与库里一致：种子里开工前 1 张、完工 2 张。
    expect(evidence.beforePhotoSrcs).toEqual(
      assignment.beforePhotoRefs!.map((ref) => `/photos/${ref}`),
    );
    expect(evidence.evidencePhotoSrcs).toEqual(
      assignment.evidence!.photoRefs.map((ref) => `/photos/${ref}`),
    );
    // 定位要过 JSON 序列化：capturedAt 是 ISO 字符串，不是 Date。
    expect(evidence.checkInLocation).toEqual({
      ...CHECK_IN_LOCATION,
      capturedAt: "2027-01-10T07:00:00.000Z",
    });
    expect(evidence.evidenceLocation).toEqual({
      ...EVIDENCE_LOCATION,
      capturedAt: "2027-01-10T07:30:00.000Z",
    });
    // 每张照片自己的拍摄时间（#412）：键是照片 src、值是 ISO 字符串，
    // 口径与验收卡一致（Check-in 照片在开放签到时刻拍）。
    const capturedIso = workerRouteState.clock!.now().toISOString();
    expect(evidence.photoCapturedAt).toEqual({
      [`/photos/${assignment.beforePhotoRefs![0]}`]: checkInOpensAt(
        job.timeWindow,
      ).toISOString(),
      ...Object.fromEntries(
        assignment.evidence!.photoRefs.map((ref) => [
          `/photos/${ref}`,
          capturedIso,
        ]),
      ),
    });
    expect(evidence.noteText).toBe("All done.");
    // 只读块没有验收卡的定位核对行、Worker 应付与表单字段（ADR 0017：
    // 距离行不进只读块）。
    const json = JSON.stringify(result.completionEvidence);
    expect(json).not.toContain("Distance");
    expect(json).not.toContain("payableCents");
    expect(json).not.toContain("canReject");
  });

  // 定位按保留期清理（#3325 第 7 项，4/4）：坐标删了、距离档还在。
  // 写入口径同 app/core/location-retention.ts（测试直接调 fake repo 的
  // clearAssignmentLocations，1/4 的接口）。
  it("accepted、定位已清理：completionEvidence 带距离档给水印用，仍不下发距离行数据（序列化不含 Distance）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedAcceptedJob(marketplace);
    const cleared = await workerRouteState.repo!.clearAssignmentLocations(
      [assignment.id],
      new Map([
        [assignment.id, { checkIn: "within500m", evidence: "beyond2km" }],
      ]),
    );
    // 两组定位都确实清掉了（各记一档）。
    expect(cleared).toBe(1);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      acceptance: AcceptanceData | null;
      completionEvidence: CompletionEvidenceData | null;
    };

    expect(result.acceptance).toBeNull();
    const evidence = result.completionEvidence!;
    // 距离档原样下发（枚举字符串，不含坐标）。
    expect(evidence.checkInLocationBand).toBe("within500m");
    expect(evidence.evidenceLocationBand).toBe("beyond2km");
    // 坐标确实清了：定位串行化后没有值。
    expect(evidence.checkInLocation).toBeUndefined();
    expect(evidence.evidenceLocation).toBeUndefined();
    // 只读块不下发距离行（ADR 0017）。键名是 LocationBand 不是
    // DistanceBand——有意避开既有的「不含 Distance」红线断言（档位
    // 是枚举、不是距离行数据）。
    const json = JSON.stringify(result.completionEvidence);
    expect(json).not.toContain("Distance");
    expect(json).toContain("checkInLocationBand");
    expect(json).toContain("evidenceLocationBand");
  });

  it("待验收、定位已清理：acceptance 两栏距离行是 purged（距离档）、带同源距离档；completionEvidence 为 null", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    await workerRouteState.repo!.clearAssignmentLocations(
      [assignment.id],
      new Map([
        [assignment.id, { checkIn: "500mTo2km", evidence: "unavailable" }],
      ]),
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      acceptance: AcceptanceData | null;
      completionEvidence: CompletionEvidenceData | null;
    };

    expect(result.completionEvidence).toBeNull();
    const acceptance = result.acceptance!;
    // 两栏距离行都是 purged：只有距离档，没有距离数字与 Mismatch。
    expect(acceptance.checkInDistance).toEqual({
      kind: "purged",
      band: "500mTo2km",
    });
    expect(acceptance.evidenceDistance).toEqual({
      kind: "purged",
      band: "unavailable",
    });
    // 距离档与距离行同源（水印显示同一段文案）。
    expect(acceptance.checkInLocationBand).toBe("500mTo2km");
    expect(acceptance.evidenceLocationBand).toBe("unavailable");
    // 清理后 loader 里没有坐标可下发。
    expect(acceptance.checkInLocation).toBeUndefined();
    expect(acceptance.evidenceLocation).toBeUndefined();
  });

  it("accepted、未清理（对照）：completionEvidence 不带距离档键——没有值时不放键", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedAcceptedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { completionEvidence: CompletionEvidenceData | null };

    const json = JSON.stringify(result.completionEvidence);
    expect(json).not.toContain("LocationBand");
  });

  it("evidenceSubmitted：completionEvidence 为 null，acceptance 照旧下发", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      acceptance: AcceptanceData | null;
      completionEvidence: CompletionEvidenceData | null;
    };

    expect(result.acceptance).not.toBeNull();
    expect(result.completionEvidence).toBeNull();
  });

  it("accepted、阅读者语言与说明原文不同：完工说明带译文，Translator 多收到说明这一次调用", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedAcceptedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const langCookie = await serializeLangCookie("zh-CN");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: `${cookie}; ${langCookie}` }),
    )) as { completionEvidence: CompletionEvidenceData | null };

    expect(result.completionEvidence!.noteText).toBe("All done.");
    expect(result.completionEvidence!.translatedNoteText).toBe(
      "[zh-CN] All done.",
    );
    // 标题、描述之外只多说明这一次翻译调用（串行，#806）。
    expect(translator.calls.at(-1)).toEqual({
      text: "All done.",
      toLang: "zh-CN",
    });
  });
});

/** loader 下发的裁决状态形状（#824；只放算好的种类和退款 cents；全退
 *  另带两项费用的退回情况，#3773）。 */
type DisputeData =
  | { kind: "awaitingOperator" }
  | { kind: "reworkOrdered" }
  | { kind: "reworkSubmitted" }
  | {
      kind: "resolved";
      verdictKind: string;
      refundCents: number;
      serviceFee?: FeeRefundView;
      paymentFee?: FeeRefundView;
    }
  | null;

describe("/requester/jobs/:jobId loader：裁决状态（#824）", () => {
  it("等待裁决（disputed、没有 Dispute 记录）：awaitingOperator", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedDisputedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { dispute: DisputeData };

    expect(result.dispute).toEqual({ kind: "awaitingOperator" });
  });

  // Worker 写了 Dispute 说明的单（#1331，#1315 决定 B）：说明只给写的
  // Worker 本人看，Requester 页不下发——loader 数据里没有原文，也没有
  // statement / raisedBy 键。zh-CN 阅读者一并锁定：这时 loader 会去翻
  // 标题、描述，说明不在翻译之列。
  const WORKER_STATEMENT = "Hedges were not trimmed.";

  it.each(["en", "zh-CN"] as const)(
    "有 Dispute 说明的 disputed 单（%s 阅读者）：仍 awaitingOperator，loader 数据不含说明原文、statement、raisedBy",
    async (readerLang) => {
      const translator = new RecordingTranslator();
      mockTranslation.translator = translator;
      const { requesterJobDetail, commitLogin, marketplace, disputes } =
        await loadRoutes();
      const { job, assignment } = await seedDisputedJob(marketplace);
      await disputes.recordRaise("worker-1", assignment.id, {
        statement: { text: WORKER_STATEMENT, lang: "en" },
        photos: [],
      });
      // 先确认记录里确实有说明和发起人（否则「不下发」恒真），再断言
      // loader 没有把它们带出来。
      const record = await disputes.get(assignment.id);
      expect(record?.raisedBy).toBe("worker-1");
      expect(record?.statement).toEqual({
        text: WORKER_STATEMENT,
        lang: "en",
      });
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const langCookie =
        readerLang === "zh-CN" ? `; ${await serializeLangCookie("zh-CN")}` : "";

      const result = (await requesterJobDetail.loader(
        getDetailLoaderArgs(job.id, { Cookie: `${cookie}${langCookie}` }),
      )) as { jobId: string; dispute: DisputeData };

      // 先确认读到的是这张单、且仍在等待裁决，再做「不包含」断言。
      expect(result.jobId).toBe(job.id);
      expect(result.dispute).toEqual({ kind: "awaitingOperator" });
      const json = JSON.stringify(result);
      expect(json).not.toContain(WORKER_STATEMENT);
      expect(json).not.toContain("statement");
      expect(json).not.toContain("raisedBy");
      if (readerLang === "zh-CN") {
        // zh-CN 阅读者确实走到了翻译（标题、描述），说明一次都没翻。
        expect(translator.calls.length).toBeGreaterThan(0);
        expect(translator.calls.map((call) => call.text)).not.toContain(
          WORKER_STATEMENT,
        );
      }
    },
  );

  it("Rework 已下、Worker 还没返工（rejected + reworkOrderedAt）：reworkOrdered", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job, assignment } = await seedDisputedJob(marketplace);
    await disputes.orderRework("operator-1", assignment.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { dispute: DisputeData };

    expect(result.dispute).toEqual({ kind: "reworkOrdered" });
  });

  it("Rework 后 Worker 再交证据：reworkSubmitted；escalate 之后变 awaitingOperator", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job, assignment } = await seedReworkSubmitted(
      marketplace,
      disputes,
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const before = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { dispute: DisputeData };
    expect(before.dispute).toEqual({ kind: "reworkSubmitted" });

    // 点「交 Operator 终裁」后（action 成功 302），重读 loader 应显示
    // 等待 Operator 裁决（escalate 不写记录、保留 reworkOrderedAt）。
    await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "escalate" }, { Cookie: cookie }),
    );

    const after = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { dispute: DisputeData };
    expect(after.dispute).toEqual({ kind: "awaitingOperator" });
  });

  it("资金裁决已提交、财务还没确认：仍 awaitingOperator（结案只看 resolvedAt）", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job, assignment } = await seedDisputedJob(marketplace);
    await disputes.submitMoneyVerdict("operator-1", assignment.id, {
      kind: "refundRequester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { dispute: DisputeData };

    expect(result.dispute).toEqual({ kind: "awaitingOperator" });
  });

  it("全付 Worker 确认结案：resolved，退款为 0", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job, assignment } = await seedDisputedJob(marketplace);
    await disputes.submitMoneyVerdict("operator-2", assignment.id, {
      kind: "payWorker",
    });
    await disputes.confirmVerdict("operator-1", assignment.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { dispute: DisputeData };

    expect(result.dispute).toEqual({
      kind: "resolved",
      verdictKind: "payWorker",
      refundCents: 0,
    });
  });

  it("全退确认结案：resolved，退款取账本里给 Requester 的分录；两项费用不退、金额与账本一致（#3773）", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job, assignment } = await seedDisputedJob(marketplace);
    // 夹具里的单没走过付款：照发布付款时的三笔分录补上账本（价格进
    // 托管、Service Fee 进 FEE、Payment Fee 进 PAYMENT_FEE，写法同
    // app/core/marketplace/jobs.ts），两项费用才有「不退多少」可言。
    const repo = workerRouteState.repo!;
    const paidAt = new Date("2027-01-10T08:00:00.000Z");
    for (const entry of [
      { to: `SECURED:${job.id}`, amount: 12000, memo: "Secured Amount" },
      { to: "FEE", amount: 630, memo: "Service Fee" },
      { to: PAYMENT_FEE_ACCOUNT, amount: 390, memo: "Payment Fee" },
    ]) {
      await repo.appendLedgerEntry({
        at: paidAt,
        from: `REQUESTER:${job.requesterId}`,
        jobId: job.id,
        ...entry,
      });
    }
    await disputes.submitMoneyVerdict("operator-2", assignment.id, {
      kind: "refundRequester",
    });
    await disputes.confirmVerdict("operator-1", assignment.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { dispute: DisputeData };

    // 不退的金额 = 本 Job 账本里留在 FEE / PAYMENT_FEE 的净额（裁决只写
    // 一笔 Job 金额给 Requester，没有费用的反向分录）。
    const jobEntries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id,
    );
    const net = netForJob(job.id, jobEntries);

    expect(result.dispute).toEqual({
      kind: "resolved",
      verdictKind: "refundRequester",
      refundCents: 12000,
      serviceFee: { kind: "notRefunded", cents: 630 },
      paymentFee: { kind: "notRefunded", cents: 390 },
    });
    expect(result.dispute).toEqual({
      kind: "resolved",
      verdictKind: "refundRequester",
      refundCents: 12000,
      serviceFee: { kind: "notRefunded", cents: net.feeNet },
      paymentFee: { kind: "notRefunded", cents: net.paymentFeeNet },
    });
    // 全退只动 Job 金额：账本里只有一笔裁决分录，没有从 FEE /
    // PAYMENT_FEE 出去的分录。
    const rulingEntries = jobEntries.filter((entry) =>
      entry.memo.startsWith("Dispute: "),
    );
    expect(rulingEntries).toEqual([
      expect.objectContaining({
        from: `SECURED:${job.id}`,
        to: `REQUESTER:${job.requesterId}`,
        amount: 12000,
        memo: "Dispute: Refund Requester",
      }),
    ]);
    expect(
      jobEntries.filter(
        (entry) =>
          entry.from === "FEE" || entry.from === PAYMENT_FEE_ACCOUNT,
      ),
    ).toEqual([]);
  });

  it("全退确认结案、两项费用发布时都不收（快照费率 0/0）：两项都下发 notCharged，不是金额（#3773）", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    // 两项费率都是 0/0（不收）的单：发布快照在发布时定下、事后改不了，
    // 用这份快照发布再推进到 Dispute。
    const snapshot = snapshotOf(
      PRESET_CATEGORIES.find((category) => category.id === "general-repair")!,
    );
    snapshot.serviceFeeRate = { bps: 0, fixed: 0 };
    snapshot.paymentFeeRate = { bps: 0, fixed: 0 };
    const { job, assignment } = await seedDisputedJob(
      marketplace,
      undefined,
      snapshot,
    );
    await disputes.submitMoneyVerdict("operator-2", assignment.id, {
      kind: "refundRequester",
    });
    await disputes.confirmVerdict("operator-1", assignment.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { dispute: DisputeData };

    expect(result.dispute).toEqual({
      kind: "resolved",
      verdictKind: "refundRequester",
      refundCents: 12000,
      serviceFee: { kind: "notCharged" },
      paymentFee: { kind: "notCharged" },
    });
  });

  it("拆分确认结案：resolved，退款是 Requester 份额（NZ$120 按 4:6 拆，退 7200）", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job, assignment } = await seedDisputedJob(marketplace);
    await disputes.submitMoneyVerdict("operator-2", assignment.id, {
      kind: "split",
      workerBps: 4000,
    });
    await disputes.confirmVerdict("operator-1", assignment.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { dispute: DisputeData };

    expect(result.dispute).toEqual({
      kind: "resolved",
      verdictKind: "split",
      refundCents: 7200,
    });
  });

  it("第一次打回（rejected、没有记录）：dispute 为 null", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    await marketplace.reject("requester-1", assignment.id, {
      reason: { text: "Not clean.", lang: "en" },
      photos: [new Uint8Array([7, 7])],
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { dispute: DisputeData };

    expect(result.dispute).toBeNull();
  });

  it("没有 Assignment（open）：dispute 为 null（不读 Disputes）", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { dispute: DisputeData };

    expect(result.dispute).toBeNull();
  });
});

describe("/requester/jobs/:jobId loader：内容翻译（#807）", () => {
  /** requester-1 的中文单推进到待验收：标题 / 描述 / 完工说明原文都是
   * zh-CN，阅读者（requester-1）没设 lang、默认 en。 */
  async function seedChineseEvidenceSubmitted(marketplace: Marketplace) {
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await workerRouteState.repo!.saveJob({
      requesterId: "requester-1",
      title: "花园整理",
      description: { text: "修剪草坪并运走", lang: "zh-CN" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
    });
    const grabbed = await marketplace.grab("worker-1", job.id);
    await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      }),
    );
    const assignment = await marketplace.submitCompletionEvidence(
      "worker-1",
      grabbed.id,
      {
        photos: [withCapture(new Uint8Array([2])), withCapture(new Uint8Array([3]))],
        note: { text: "全部完成", lang: "zh-CN" },
        location: EVIDENCE_LOCATION,
      },
    );
    return { job, assignment };
  }

  it("阅读者语言与原文不同：标题、描述、完工说明都带译文，Translator 依次收到正文和目标语言", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedChineseEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      title: string;
      translatedTitle?: string;
      description: { text: string; lang: string };
      translatedDescription?: string;
      acceptance: { noteText: string; translatedNoteText?: string } | null;
    };

    expect(result.title).toBe("花园整理");
    expect(result.translatedTitle).toBe("[en] 花园整理");
    expect(result.description).toEqual({
      text: "修剪草坪并运走",
      lang: "zh-CN",
    });
    expect(result.translatedDescription).toBe("[en] 修剪草坪并运走");
    expect(result.acceptance!.noteText).toBe("全部完成");
    expect(result.acceptance!.translatedNoteText).toBe("[en] 全部完成");
    // 串行（#806 的决定：翻译缓存在事务里占连接，不并发）。
    expect(translator.calls).toEqual([
      { text: "花园整理", toLang: "en" },
      { text: "修剪草坪并运走", toLang: "en" },
      { text: "全部完成", toLang: "en" },
    ]);
  });

  /** 标题英文、描述中文的双语 open 单（#3677）：标题按内容识别为 en。 */
  async function seedBilingualOpenJob() {
    await seedWorkerRouteUsers(workerRouteState.repo!);
    return workerRouteState.repo!.saveJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "修剪草坪并运走", lang: "zh-CN" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
    });
  }

  // 标题语言按标题内容单独识别（#3677，#3648 拆 3）：标题英文、描述
  // 中文的双语单。zh-CN 阅读者：标题以 en 为源翻成 zh-CN（有译文才挂
  // 机翻标记）、描述同语言不翻；en 阅读者：标题不翻（无译文、不挂
  // 标记）、描述仍按 description.lang 翻成 en。
  it("标题英文、描述中文：标题按自己的语言翻（en 阅读者无标题译文），描述仍按 description.lang", async () => {
    const translator = mockTranslation.translator = new RecordingTranslator();
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const job = await seedBilingualOpenJob();

    await workerRouteState.repo!.updateUserLang("requester-1", "zh-CN");
    const zhCookie = await commitLogin(new Request("http://x/"), "requester-1");
    const zh = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: zhCookie }),
    )) as {
      title: string;
      translatedTitle?: string;
      translatedDescription?: string;
    };
    expect(zh.title).toBe("Garden tidy-up");
    expect(zh.translatedTitle).toBe("[zh-CN] Garden tidy-up");
    expect(zh.translatedDescription).toBeUndefined();
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
    ]);

    await workerRouteState.repo!.updateUserLang("requester-1", "en");
    const enCookie = await commitLogin(new Request("http://x/"), "requester-1");
    const en = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: enCookie }),
    )) as {
      title: string;
      translatedTitle?: string;
      translatedDescription?: string;
    };
    expect(en.title).toBe("Garden tidy-up");
    expect(en.translatedTitle).toBeUndefined();
    expect(en.translatedDescription).toBe("[en] 修剪草坪并运走");
    // 调用列表是 zh-CN 轮的标题一次 + 本轮的描述一次：en 轮标题同语言、
    // 没有再调 Translator。
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
      { text: "修剪草坪并运走", toLang: "en" },
    ]);
  });

  it("Translator 抛错：loader 照常返回（页面 200），译文字段都是 undefined", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mockTranslation.translator = {
      translate: async () => {
        throw new Error("boom");
      },
    };
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedChineseEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // translateContent 把翻译失败收口成 undefined，loader 不往外抛。
    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      title: string;
      translatedTitle?: string;
      description: { text: string; lang: string };
      translatedDescription?: string;
      acceptance: { noteText: string; translatedNoteText?: string } | null;
    };

    expect(result.title).toBe("花园整理");
    expect(result.description).toEqual({
      text: "修剪草坪并运走",
      lang: "zh-CN",
    });
    expect(result.acceptance!.noteText).toBe("全部完成");
    expect(result.translatedTitle).toBeUndefined();
    expect(result.translatedDescription).toBeUndefined();
    expect(result.acceptance!.translatedNoteText).toBeUndefined();
    // 标题、描述、验收说明各翻译失败一次：每次恰好记一行 console.error，
    // 文案固定、不带正文（#1361）。
    expect(error.mock.calls).toEqual([
      ["内容翻译失败，显示原文（Error）"],
      ["内容翻译失败，显示原文（Error）"],
      ["内容翻译失败，显示原文（Error）"],
    ]);
    error.mockRestore();
  });
});

describe("/requester/jobs/:jobId action：确认验收（#239）", () => {
  it("确认后 302 回本页，Assignment 推进到 accepted，账本记 Acceptance", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      acceptActionArgs(job.id, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    expect(await assignmentStatus(assignment.id)).toBe("accepted");
    // accept 只记一笔 SECURED→PAYABLE（ADR 0004，不扣 Retention）。
    const acceptance = (await workerRouteState.repo!.listLedgerEntries()).filter(
      (entry) => entry.memo === "Acceptance",
    );
    expect(acceptance).toHaveLength(1);
    expect(acceptance[0]).toMatchObject({
      from: `SECURED:${job.id}`,
      to: "PAYABLE:worker-1",
      amount: 12000,
    });
  });

  // #775：原 Worker 放弃、worker-2 重新 Grab 后，accept 作用于在用的
  // 新记录——改前的 find 不过滤旧记录，必命中排在前面的 withdrawn 那
  // 条而返回 409。
  it("放弃后重新 Grab 的单确认验收：新 Assignment 推进到 accepted，旧记录仍 withdrawn（#775）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, abandoned, assignment } = await seedRegrabbedEvidenceSubmitted(
      marketplace,
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      acceptActionArgs(job.id, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    expect(await assignmentStatus(assignment.id)).toBe("accepted");
    expect(await assignmentStatus(abandoned.id)).toBe("withdrawn");
  });

  it("重复验收：返回 409（conflict），不回显 Core 的英文 message", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    await requesterJobDetail.action(
      acceptActionArgs(job.id, { Cookie: cookie }),
    );

    const result = (await requesterJobDetail.action(
      acceptActionArgs(job.id, { Cookie: cookie }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    expect(JSON.stringify(result)).not.toContain("cannot");
    expect(await assignmentStatus(assignment.id)).toBe("accepted");
  });

  it("别人的单：抛出 404（与 loader 同一个门）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedEvidenceSubmitted(marketplace);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await workerRouteState.repo!.saveJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        acceptActionArgs(theirs.id, { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(JSON.stringify(caught)).not.toContain("Someone else's job");
  });

  it("不存在的 jobId：同样抛出 404", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        acceptActionArgs("nonexistent", { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  it("跨站 POST（外站 Origin）：抛出 403，状态不推进", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // 403 是 throw 给 ErrorBoundary 的（#226），不是 return。
    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        acceptActionArgs(job.id, {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await assignmentStatus(assignment.id)).toBe("evidenceSubmitted");
    // 失败路径无副作用：没记账。
    expect(
      (await workerRouteState.repo!.listLedgerEntries()).filter(
        (entry) => entry.memo === "Acceptance",
      ),
    ).toEqual([]);
  });
});

describe("/requester/jobs/:jobId action：交 Operator 终裁（#431 拆 1/2）", () => {
  it("Rework 后再交证据：302 回本页，Assignment 回到 disputed，不动账", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job, assignment } = await seedReworkSubmitted(
      marketplace,
      disputes,
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = await jobLedger(job.id);

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "escalate" }, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    expect(await assignmentStatus(assignment.id)).toBe("disputed");
    // escalate 本身不动钱：终裁提交不记账（裁决确认才写账本，#660 同款）。
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });

  // assignmentId 只在服务端按 jobId 找，表单里带的一律忽略（#935 验收补测：
  // 原用例都不带 assignmentId，「优先取表单、没有才退回服务端」的变异存活）。
  it("表单里夹带别的 assignmentId：忽略，仍按本单的 Assignment 交终裁", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job, assignment } = await seedReworkSubmitted(
      marketplace,
      disputes,
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "escalate", assignmentId: "no-such-assignment" },
        { Cookie: cookie },
      ),
    );

    expect((result as Response).status).toBe(302);
    expect(await assignmentStatus(assignment.id)).toBe("disputed");
  });

  it("返工没交（仍在 rejected）：409（conflict + intent: escalate），不回显 Core 的英文 message、不动状态不动账", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job, assignment } = await seedDisputedJob(marketplace);
    // Rework 已下、Worker 还没返工交证据：Assignment 还在 rejected。
    await disputes.orderRework("operator-1", assignment.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = await jobLedger(job.id);

    const result = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "escalate" }, { Cookie: cookie }),
    )) as { data: { conflict: boolean; intent?: string }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ conflict: true, intent: "escalate" });
    expect(JSON.stringify(result)).not.toContain("does not allow");
    expect(await assignmentStatus(assignment.id)).toBe("rejected");
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });

  it("别人的单（页面请求）：抛出 404（与 loader 同一个门）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedEvidenceSubmitted(marketplace);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await workerRouteState.repo!.saveJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(
          theirs.id,
          { intent: "escalate" },
          { Cookie: cookie },
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(JSON.stringify(caught)).not.toContain("Someone else's job");
  });

  it("别人的单（.data 请求）：同样 404", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedEvidenceSubmitted(marketplace);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await workerRouteState.repo!.saveJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(
          theirs.id,
          { intent: "escalate" },
          { Cookie: cookie },
          `http://x/requester/jobs/${theirs.id}.data`,
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(JSON.stringify(caught)).not.toContain("Someone else's job");
  });

  it("等待裁决（disputed）：accept 与 escalate 都 409，账本分录数不变、Assignment 不变（验收标准 3）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedDisputedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = await jobLedger(job.id);
    const assignmentBefore = await workerRouteState.repo!.getAssignment(
      assignment.id,
    );

    const acceptResult = (await requesterJobDetail.action(
      acceptActionArgs(job.id, { Cookie: cookie }),
    )) as { data: { conflict: boolean }; init: ResponseInit };
    expect(acceptResult.init.status).toBe(409);
    expect(acceptResult.data.conflict).toBe(true);

    const escalateResult = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "escalate" }, { Cookie: cookie }),
    )) as { data: { conflict: boolean; intent?: string }; init: ResponseInit };
    expect(escalateResult.init.status).toBe(409);
    expect(escalateResult.data).toEqual({ conflict: true, intent: "escalate" });

    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
    expect(
      await workerRouteState.repo!.getAssignment(assignment.id),
    ).toEqual(assignmentBefore);
  });

  it("结案（resolvedAt 有值）：accept 与 escalate 都 409，账本分录数不变、Assignment 不变（验收标准 3）", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job, assignment } = await seedDisputedJob(marketplace);
    // 终裁流程：资金类裁决 + 财务确认（operator-1 是 finance 权限；
    // 四眼原则 #1608：提交换成 operator-2）。
    // 确认后 Assignment 仍停在 disputed（#22 决定 2A），结案以 Dispute
    // 记录的 resolvedAt 为准。
    await disputes.submitMoneyVerdict("operator-2", assignment.id, {
      kind: "payWorker",
    });
    const confirmed = await disputes.confirmVerdict(
      "operator-1",
      assignment.id,
    );
    expect(confirmed.resolvedAt).toBeDefined();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = await jobLedger(job.id);
    const assignmentBefore = await workerRouteState.repo!.getAssignment(
      assignment.id,
    );

    const acceptResult = (await requesterJobDetail.action(
      acceptActionArgs(job.id, { Cookie: cookie }),
    )) as { data: { conflict: boolean }; init: ResponseInit };
    expect(acceptResult.init.status).toBe(409);
    expect(acceptResult.data.conflict).toBe(true);

    const escalateResult = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "escalate" }, { Cookie: cookie }),
    )) as { data: { conflict: boolean; intent?: string }; init: ResponseInit };
    expect(escalateResult.init.status).toBe(409);
    expect(escalateResult.data).toEqual({ conflict: true, intent: "escalate" });

    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
    expect(
      await workerRouteState.repo!.getAssignment(assignment.id),
    ).toEqual(assignmentBefore);
  });
});

/** multipart POST 的 action 参数（打回 #768 的 intent=reject）：body 是
 * FormData、照片走 File（写法同 worker.assignments.$assignmentId.test.ts
 * 的 assignmentActionArgs；上面的 formActionArgs 是 urlencoded 版）。 */
function multipartActionArgs(
  jobId: string,
  fd: FormData,
  headers: Record<string, string> = {},
): Route.ActionArgs {
  return {
    request: new Request(`http://x/requester/jobs/${jobId}`, {
      method: "post",
      headers: { Origin: "http://x", ...headers },
      body: fd,
    }),
    params: { jobId },
    context: {},
  } as Route.ActionArgs;
}

/** 一张照片文件（与 worker 端路由测试的照片夹具同一形状）：默认是
 * 类型 image/jpeg 的 jpg；type 可换（#1402 核对白名单外的类型）。 */
function rejectPhoto(
  bytes: Uint8Array<ArrayBuffer> = JPEG_BYTES,
  type = "image/jpeg",
): File {
  return new File([bytes], "a.jpg", { type });
}

/** 打回表单：默认一张照片 + 指定理由（reason 传 null 表示不写该字段；
 * photoCount = 0 时只留调用方自己 append 的照片字段）。rejectionCount 是
 * 页面加载时的打回条数（#990 页面过期防护），默认 "0"（第一轮）；传
 * null 表示不写该字段。 */
function rejectForm(
  reason: string | File | null = "Corner not cleaned",
  photoCount = 1,
  rejectionCount: string | null = "0",
): FormData {
  const fd = new FormData();
  fd.append("intent", "reject");
  if (rejectionCount !== null) {
    fd.append("rejectionCount", rejectionCount);
  }
  if (reason !== null) {
    fd.append("reason", reason);
  }
  for (let i = 0; i < photoCount; i += 1) {
    fd.append("photos", rejectPhoto());
  }
  return fd;
}

describe("/requester/jobs/:jobId action：打回（#768）", () => {
  /** 公共推进 + 登录，返回 action 调用所需的一切。 */
  async function seedForReject() {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return {
      requesterJobDetail,
      commitLogin,
      marketplace,
      disputes,
      job,
      assignment,
      cookie,
    };
  }

  /** 直读仓库里这条 Assignment 的打回记录（失败路径断言「没写进去」用）。 */
  async function rejectionCount(assignmentId: string): Promise<number> {
    const found = await workerRouteState.repo!.getAssignment(assignmentId);
    return found?.rejections.length ?? 0;
  }

  it("打回：302 回本页，Assignment 进入 rejected，理由与照片 ref 落进 rejections，不动账（ADR 0004）", async () => {
    const { requesterJobDetail, job, assignment, cookie } =
      await seedForReject();
    const ledgerBefore = (await jobLedger(job.id)).length;
    // 打回用的照片仓库换成可读回的实例（#990）：核对存进去的字节。
    const photos = new InMemoryPhotoStore();
    workerRouteState.photos = photos;
    const fd = rejectForm("Corner not cleaned", 0);
    fd.append("photos", rejectPhoto());

    const result = await requesterJobDetail.action(
      multipartActionArgs(job.id, fd, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    const stored = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(stored?.status).toBe("rejected");
    expect(stored?.disputedAt).toBeUndefined();
    // lang 取当前界面语言（未设偏好的 requester 默认 en）。
    expect(stored?.rejections).toHaveLength(1);
    expect(stored?.rejections[0].reason).toEqual({
      text: "Corner not cleaned",
      lang: "en",
    });
    expect(stored?.rejections[0].photoRefs).toHaveLength(1);
    // PhotoStore 里存的就是上传的那几个字节（不是空的、不是别的照片）。
    const saved = await photos.get(stored!.rejections[0].photoRefs[0]);
    expect(saved?.data).toEqual(JPEG_BYTES);
    // contentType 按魔数识别（ACC-015）：真实 JPEG 存 image/jpeg。
    expect(saved?.contentType).toBe("image/jpeg");
    expect(photos.puts).toHaveLength(1);
    expect(photos.puts[0]).toStrictEqual({
      ref: stored!.rejections[0].photoRefs[0],
      contentType: "image/jpeg",
    });
    expect(stored?.rejections[0].rejectedAt).toBeDefined();
    // 打回不动账本：钱只在 Acceptance 时从 SECURED 转 PAYABLE。
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  /** 打回一张指定字节与 File.type 的照片，返回响应、照片仓库与落库的
   *  Assignment（#1402 / ACC-015）。 */
  async function rejectPhotoOfType(bytes: Uint8Array<ArrayBuffer>, type: string) {
    const { requesterJobDetail, job, assignment, cookie } =
      await seedForReject();
    const photos = new InMemoryPhotoStore();
    workerRouteState.photos = photos;
    const fd = rejectForm("Corner not cleaned", 0);
    fd.append("photos", rejectPhoto(bytes, type));

    const result = await requesterJobDetail.action(
      multipartActionArgs(job.id, fd, { Cookie: cookie }),
    );
    const stored = await workerRouteState.repo!.getAssignment(assignment.id);
    return { result, photos, stored };
  }

  // 存储的 contentType 按魔数识别（ACC-015）：不再直通客户端 File.type
  //（#1402 的口径已收窄）——字节认得出类型就按字节存，客户端报什么、
  // 报不出都一样；认不出字节的请求整单 400，到不了存储。
  it.each([
    { label: "image/jpeg", type: "image/jpeg", expected: "image/jpeg" },
    { label: "text/html（客户端报的，不听）", type: "text/html", expected: "image/jpeg" },
    { label: "空串（浏览器认不出类型）", type: "", expected: "image/jpeg" },
  ])(
    "打回的照片字节是 JPEG、File.type 是 $label：照片存储里的 contentType 是 $expected",
    async ({ type, expected }) => {
      const { result, photos, stored } = await rejectPhotoOfType(JPEG_BYTES, type);

      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(302);
      expect(stored?.status).toBe("rejected");
      expect(stored?.rejections).toHaveLength(1);
      expect(stored?.rejections[0].photoRefs).toHaveLength(1);
      const ref = stored!.rejections[0].photoRefs[0];
      // 恰好上传了一张，就是 rejections 里引用的那张
      expect(photos.puts).toHaveLength(1);
      expect(photos.puts[0].ref).toBe(ref);
      expect(photos.puts[0].contentType).toBe(expected);
      const saved = await photos.get(ref);
      expect(saved?.contentType).toBe(expected);
      // 字节原样存下
      expect(saved?.data).toEqual(JPEG_BYTES);
    },
  );

  it.each([
    { label: "PNG", bytes: PNG_BYTES, expected: "image/png" },
  ])(
    "打回的照片字节是 $label、File.type 报错：存储里的 contentType 仍按字节（$expected）",
    async ({ bytes, expected }) => {
      const { photos, stored } = await rejectPhotoOfType(bytes, "text/plain");

      expect(stored?.status).toBe("rejected");
      expect(photos.puts[0].contentType).toBe(expected);
    },
  );

  // 理由是自由文本：反斜杠、`//` 开头、全角字符和中文都是正常输入，
  // 照原文保存（同 marketplace.test.ts 的打回用例）。
  it("理由里的反斜杠、双斜杠、全角字符与中文：照原样存进 rejections[].reason.text", async () => {
    const { requesterJobDetail, job, assignment, cookie } =
      await seedForReject();
    const reason = "a\\b //evil ＼没打扫干净／";

    await requesterJobDetail.action(
      multipartActionArgs(job.id, rejectForm(reason), { Cookie: cookie }),
    );

    const stored = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(stored?.status).toBe("rejected");
    expect(stored?.rejections[0].reason).toEqual({ text: reason, lang: "en" });
  });

  // 表单不提交 assignmentId（服务端按 jobId 取在用的 Assignment）：夹带
  // 伪造字段不改变作用对象。
  it("表单夹带 assignmentId 字段：被忽略，仍作用于本单在用的 Assignment", async () => {
    const { requesterJobDetail, job, assignment, cookie } =
      await seedForReject();
    const fd = rejectForm();
    fd.append("assignmentId", "someone-elses-assignment");

    await requesterJobDetail.action(
      multipartActionArgs(job.id, fd, { Cookie: cookie }),
    );

    expect(await assignmentStatus(assignment.id)).toBe("rejected");
  });

  // 照片四类错误码（collectPhotos，与 Worker 完工表单同一套）。400 不调
  // Core：状态停在 evidenceSubmitted、rejections 为空。
  it.each([
    {
      label: `超过 MAX_PHOTOS（11 张）`,
      build: () => rejectForm("Redo please", 11),
      code: "tooMany",
    },
    {
      label: "0 张（没有 photos 字段）",
      build: () => rejectForm("Redo please", 0),
      code: "required",
    },
    {
      label: "单张超过 MAX_PHOTO_BYTES",
      build: () => {
        const fd = rejectForm("Redo please", 0);
        fd.append(
          "photos",
          rejectPhoto(new Uint8Array(MAX_PHOTO_BYTES + 1)),
        );
        return fd;
      },
      code: "tooLarge",
    },
    {
      label: "条目是字符串（篡改的请求体）",
      build: () => {
        const fd = rejectForm("Redo please", 0);
        fd.append("photos", "not-a-file");
        return fd;
      },
      code: "invalid",
    },
    {
      label: "字节不是图片（伪装 image/png 的文本，ACC-015）",
      build: () => {
        const fd = rejectForm("Redo please", 0);
        fd.append(
          "photos",
          rejectPhoto(utf8("definitely not an image"), "image/png"),
        );
        return fd;
      },
      code: "notImage",
    },
  ])("照片 $label：400 photo $code，不调 Core（状态不推进、rejections 空）", async ({ build, code }) => {
    const { requesterJobDetail, job, assignment, cookie } =
      await seedForReject();

    const result = (await requesterJobDetail.action(
      multipartActionArgs(job.id, build(), { Cookie: cookie }),
    )) as {
      data: { fieldErrors: { photo: string } };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.photo).toBe(code);
    expect(await assignmentStatus(assignment.id)).toBe("evidenceSubmitted");
    expect(await rejectionCount(assignment.id)).toBe(0);
  });

  // 照片字节认不出图片类型（ACC-015）：PhotoStore 也不写（puts 为空）。
  it("打回的照片是伪装成 image/png 的文本字节：400，PhotoStore 无写入", async () => {
    const { requesterJobDetail, job, cookie } = await seedForReject();
    const photos = new InMemoryPhotoStore();
    workerRouteState.photos = photos;
    const fd = rejectForm("Redo please", 0);
    fd.append("photos", rejectPhoto(utf8("definitely not an image"), "image/png"));

    const result = (await requesterJobDetail.action(
      multipartActionArgs(job.id, fd, { Cookie: cookie }),
    )) as { init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(photos.puts).toHaveLength(0);
  });

  // 理由逐类（矩阵全量在 app/requester/reject-form.test.ts；这里每类取
  // 代表值，断言走完整 action 不冒 500、不调 Core）。控制字符夹在正常
  // 文本中间（单独的 TAB/LF/CR 会被判空成 required，另由空白用例覆盖）。
  it.each([
    ...["\t", "\n", "\r", "\u0000", "\u007F"].map((value) => ({
      label: "控制字符",
      value: `a${value}b`,
      code: "invalidCharacters",
    })),
    { label: "空串", value: "", code: "required" },
    { label: "只有空白", value: " \t ", code: "required" },
    {
      label: `超过 ${MAX_REJECTION_REASON_LENGTH} 字`,
      value: "a".repeat(MAX_REJECTION_REASON_LENGTH + 1),
      code: "tooLong",
    },
  ])("理由是$label：400 reason $code，不调 Core（状态不推进、rejections 空）", async ({ value, code }) => {
    const { requesterJobDetail, job, assignment, cookie } =
      await seedForReject();

    const result = (await requesterJobDetail.action(
      multipartActionArgs(job.id, rejectForm(value), { Cookie: cookie }),
    )) as {
      data: { fieldErrors: { reason: string } };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.reason).toBe(code);
    expect(await assignmentStatus(assignment.id)).toBe("evidenceSubmitted");
    expect(await rejectionCount(assignment.id)).toBe(0);
  });

  it.each([
    { label: "reason 是 File（篡改的请求体）", build: () => rejectForm(new File([new Uint8Array([9])], "r.txt")) },
    { label: "reason 缺失", build: () => rejectForm(null) },
  ])("$label：400 reason required，不调 Core", async ({ build }) => {
    const { requesterJobDetail, job, assignment, cookie } =
      await seedForReject();

    const result = (await requesterJobDetail.action(
      multipartActionArgs(job.id, build(), { Cookie: cookie }),
    )) as {
      data: { fieldErrors: { reason: string } };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.reason).toBe("required");
    expect(await assignmentStatus(assignment.id)).toBe("evidenceSubmitted");
    expect(await rejectionCount(assignment.id)).toBe(0);
  });

  it("已验收后再打回：409（conflict + intent=reject），不回显 Core 的英文 message", async () => {
    const { requesterJobDetail, job, assignment, cookie } =
      await seedForReject();
    await requesterJobDetail.action(
      acceptActionArgs(job.id, { Cookie: cookie }),
    );

    const result = (await requesterJobDetail.action(
      multipartActionArgs(job.id, rejectForm(), { Cookie: cookie }),
    )) as unknown as {
      data: { conflict: boolean; intent: string };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ conflict: true, intent: "reject" });
    expect(JSON.stringify(result)).not.toContain("cannot");
    expect(await assignmentStatus(assignment.id)).toBe("accepted");
    expect(await rejectionCount(assignment.id)).toBe(0);
  });

  // reworkSubmitted 虽然也是 evidenceSubmitted，但 disputedAt 已设：再打回
  // 会直接进第二次 Dispute，Core 在 ensureRejectable 挡，这里预判 409。
  it("Rework 后再交证据（disputedAt 已设）：409，不再写新的打回记录", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job, assignment } = await seedReworkSubmitted(
      marketplace,
      disputes,
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const before = await rejectionCount(assignment.id);

    const result = (await requesterJobDetail.action(
      multipartActionArgs(job.id, rejectForm(), { Cookie: cookie }),
    )) as unknown as {
      data: { conflict: boolean; intent: string };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ conflict: true, intent: "reject" });
    expect(await assignmentStatus(assignment.id)).toBe("evidenceSubmitted");
    expect(await rejectionCount(assignment.id)).toBe(before);
  });

  it("等待裁决（disputed）：409，状态不动", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedDisputedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const before = await rejectionCount(assignment.id);

    const result = (await requesterJobDetail.action(
      multipartActionArgs(job.id, rejectForm(), { Cookie: cookie }),
    )) as unknown as {
      data: { conflict: boolean; intent: string };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ conflict: true, intent: "reject" });
    expect(await assignmentStatus(assignment.id)).toBe("disputed");
    expect(await rejectionCount(assignment.id)).toBe(before);
  });

  it("跨站 POST（外站 Origin）：抛出 403，状态不推进、不写打回记录", async () => {
    const { requesterJobDetail, job, assignment, cookie } =
      await seedForReject();

    // 403 是 throw 给 ErrorBoundary 的（#226），不是 return。
    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        multipartActionArgs(job.id, rejectForm(), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await assignmentStatus(assignment.id)).toBe("evidenceSubmitted");
    expect(await rejectionCount(assignment.id)).toBe(0);
  });

  it("Worker 提交 intent=reject：403，状态不推进", async () => {
    const { requesterJobDetail, job, assignment, commitLogin } =
      await seedForReject();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        multipartActionArgs(job.id, rejectForm(), { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await assignmentStatus(assignment.id)).toBe("evidenceSubmitted");
    expect(await rejectionCount(assignment.id)).toBe(0);
  });
});

/**
 * 打回第二轮的起点（#990）：seedEvidenceSubmitted → Requester 第一次打回
 * （rejected，rejections 1 条）→ Worker 返工重交（evidenceSubmitted，
 * disputedAt 未设）。此时再打回不是返工，而是直接进 Dispute。
 */
async function seedSecondRound(marketplace: Marketplace) {
  const { job, assignment } = await seedEvidenceSubmitted(marketplace);
  await marketplace.reject("requester-1", assignment.id, {
    reason: { text: "Not clean.", lang: "en" },
    photos: [new Uint8Array([7, 7])],
  });
  const resubmitted = await marketplace.submitCompletionEvidence(
    "worker-1",
    assignment.id,
    {
      photos: [withCapture(new Uint8Array([4])), withCapture(new Uint8Array([5]))],
      note: { text: "Done again.", lang: "en" },
      location: EVIDENCE_LOCATION,
    },
  );
  return { job, assignment: resubmitted };
}

/** 409 conflict 的返回形状（打回各用例共用的类型断言）。 */
type RejectConflictResult = {
  data: { conflict: boolean; intent: string };
  init: ResponseInit;
};

/** 记录 put 调用次数的照片仓库；onPut 在每次 put 之前执行（用来模拟
 * 上传耗时期间状态被别处推进）。 */
class ScriptedPhotoStore implements PhotoStore {
  readonly inner = new InMemoryPhotoStore();
  putCount = 0;
  constructor(private readonly onPut: () => Promise<void> = async () => {}) {}
  async put(data: Uint8Array | string, contentType?: string): Promise<string> {
    this.putCount += 1;
    await this.onPut();
    return this.inner.put(data, contentType);
  }
  get(ref: string) {
    return this.inner.get(ref);
  }
  delete(ref: string) {
    return this.inner.delete(ref);
  }
}

describe("/requester/jobs/:jobId loader：打回表单数据（#768 / #990）", () => {
  it("普通待验收单：canReject 为 true，第一轮（rejectionRound=first，rejectionCount=0）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      acceptance: {
        canReject: boolean;
        rejectionRound: string;
        rejectionCount: number;
      } | null;
    };

    expect(result.acceptance?.canReject).toBe(true);
    expect(result.acceptance?.rejectionRound).toBe("first");
    expect(result.acceptance?.rejectionCount).toBe(0);
  });

  it("打回过一次、返工后重交：canReject 仍为 true，但下发第二轮标记（rejectionRound=dispute，rejectionCount=1）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedSecondRound(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      acceptance: {
        canReject: boolean;
        rejectionRound: string;
        rejectionCount: number;
      } | null;
    };

    expect(result.acceptance?.canReject).toBe(true);
    expect(result.acceptance?.rejectionRound).toBe("dispute");
    expect(result.acceptance?.rejectionCount).toBe(1);
  });

  it("reworkSubmitted（disputedAt 已设）：canReject 为 false", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job } = await seedReworkSubmitted(marketplace, disputes);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { acceptance: { canReject: boolean } | null };

    expect(result.acceptance).not.toBeNull();
    expect(result.acceptance?.canReject).toBe(false);
  });
});

/** loader 下发的一条打回记录（#1614）：时间已在服务端按阅读者语言格式化。 */
type RejectionView = {
  reason: string;
  reasonLang: string;
  translatedReason?: string;
  rejectedAtText: string;
  photos: Array<{ src: string }>;
};

describe("/requester/jobs/:jobId loader：打回记录（#1614）", () => {
  /** 读直写进仓库的打回记录（不经过被测路由），用来逐条比对。 */
  async function storedRejections(assignmentId: string) {
    const found = await workerRouteState.repo!.getAssignment(assignmentId);
    expect(found).toBeDefined();
    return found!.rejections;
  }

  it("没打回过：rejections 为空数组", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { rejections: RejectionView[] };

    expect(result.rejections).toEqual([]);
  });

  it("打回一次：一条记录，含原因原文与原文语言、打回时间、打回照片的 /photos/<ref>；不带打回时完工照片的快照", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    const rejected = await marketplace.reject("requester-1", assignment.id, {
      reason: { text: "Not clean.", lang: "en" },
      photos: [new Uint8Array([7, 7])],
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { rejections: RejectionView[] };

    const stored = rejected.rejections[0]!;
    expect(result.rejections).toHaveLength(1);
    expect(result.rejections[0]).toEqual({
      reason: "Not clean.",
      reasonLang: "en",
      // 阅读者语言（默认 en）与原文相同：没有译文键。
      rejectedAtText: formatDateTime(stored.rejectedAt, "en"),
      // 只下发打回照片（1 张）：打回时完工照片的快照 evidencePhotoRefs
      //（2 张）不下发。
      photos: stored.photoRefs.map((ref) => ({ src: `/photos/${ref}` })),
    });
    expect(result.rejections[0]!.photos).toHaveLength(1);
    expect(stored.evidencePhotoRefs).toHaveLength(2);
  });

  it("打回两次（第二次打回进入 disputed）：两条按打回先后排列，各自的原因和照片对应", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    // 第一次打回：理由 "Not clean."、照片 1 张。
    const { job, assignment } = await seedSecondRound(marketplace);
    const disputed = await marketplace.reject("requester-1", assignment.id, {
      reason: { text: "Still dirty.", lang: "en" },
      photos: [new Uint8Array([8, 8]), new Uint8Array([9, 9])],
    });
    expect(disputed.status).toBe("disputed");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { rejections: RejectionView[] };

    const stored = await storedRejections(disputed.id);
    expect(stored).toHaveLength(2);
    expect(result.rejections).toHaveLength(2);
    // 顺序：第一次打回在前，第二次在后（不倒序）。
    expect(result.rejections.map((entry) => entry.reason)).toEqual([
      "Not clean.",
      "Still dirty.",
    ]);
    // 每条的照片恰好是这次打回自己的 photoRefs（第二次 2 张，与第一次
    // 的 1 张不同，换错条目会变红）。
    expect(result.rejections.map((entry) => entry.photos)).toEqual(
      stored.map((rejection) =>
        rejection.photoRefs.map((ref) => ({ src: `/photos/${ref}` })),
      ),
    );
    expect(result.rejections[0]!.photos).toHaveLength(1);
    expect(result.rejections[1]!.photos).toHaveLength(2);
    expect(result.rejections[1]).toEqual({
      reason: "Still dirty.",
      reasonLang: "en",
      rejectedAtText: formatDateTime(stored[1]!.rejectedAt, "en"),
      photos: stored[1]!.photoRefs.map((ref) => ({ src: `/photos/${ref}` })),
    });
  });

  it("阅读者语言与原文不同：每条原因带译文，排在标题、描述的译文之后，按打回先后逐条串行 await（#806）", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedSecondRound(marketplace);
    // 第二次打回的理由是中文：阅读者（zh-CN）与它同语言，不带译文。
    await marketplace.reject("requester-1", assignment.id, {
      reason: { text: "还是不干净", lang: "zh-CN" },
      photos: [new Uint8Array([8, 8])],
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, {
        Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
      }),
    )) as { rejections: RejectionView[] };

    expect(result.rejections).toHaveLength(2);
    expect(result.rejections[0]!.reasonLang).toBe("en");
    expect(result.rejections[0]!.translatedReason).toBe("[zh-CN] Not clean.");
    expect(result.rejections[1]!.reason).toBe("还是不干净");
    expect(result.rejections[1]!.reasonLang).toBe("zh-CN");
    // 第二条与阅读者同语言：没有译文键。
    expect(result.rejections[1]).not.toHaveProperty("translatedReason");
    // 打回时间是留在页上的历史记录：按阅读者语言格式化。
    const stored = await storedRejections(assignment.id);
    expect(result.rejections[0]!.rejectedAtText).toBe(
      formatDateTime(stored[0]!.rejectedAt, "zh-CN"),
    );
    // 串行：标题 → 描述 → 两条打回原因（按先后；第二条同语言不调翻译），
    // 同一时刻最多一个在跑。
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
      { text: "Mow the lawn", toLang: "zh-CN" },
      { text: "Not clean.", toLang: "zh-CN" },
    ]);
    expect(translator.maxInFlight).toBe(1);
  });

  it("两条打回原因都要翻译：翻译仍逐条串行（同一时刻最多一条在跑，#806）", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    // seedSecondRound 的第一次打回是 en，这里补第二次（disputed）也是 en：
    // 两条原因都要调翻译，并发改坏（Promise.all）只有这个场景才测得出
    // ——现有「阅读者语言与原文不同」用例的第二条与阅读者同语言、不调
    // 翻译，maxInFlight 恒为 1。
    const { job, assignment } = await seedSecondRound(marketplace);
    await marketplace.reject("requester-1", assignment.id, {
      reason: { text: "Still dirty.", lang: "en" },
      photos: [new Uint8Array([8, 8])],
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, {
        Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
      }),
    )) as { rejections: RejectionView[] };

    expect(result.rejections).toHaveLength(2);
    expect(result.rejections.map((entry) => entry.translatedReason)).toEqual([
      "[zh-CN] Not clean.",
      "[zh-CN] Still dirty.",
    ]);
    // 串行：标题 → 描述 → 两条打回原因（按先后）。
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
      { text: "Mow the lawn", toLang: "zh-CN" },
      { text: "Not clean.", toLang: "zh-CN" },
      { text: "Still dirty.", toLang: "zh-CN" },
    ]);
    expect(translator.maxInFlight).toBe(1);
  });
});

describe("/requester/jobs/:jobId action：打回第二轮与页面过期（#990）", () => {
  it("第二轮打回（页面带回 rejectionCount=1）：302，Assignment 进入 disputed、disputedAt 已设，rejections 2 条", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedSecondRound(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      multipartActionArgs(job.id, rejectForm("Still dirty", 1, "1"), {
        Cookie: cookie,
      }),
    );

    expect((result as Response).status).toBe(302);
    const stored = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(stored?.status).toBe("disputed");
    expect(stored?.disputedAt).toBeDefined();
    expect(stored?.rejections).toHaveLength(2);
    expect(stored?.rejections[1].reason).toEqual({
      text: "Still dirty",
      lang: "en",
    });
  });

  it.each([
    {
      label: "页面是第一轮（0）、实际已打回过一次",
      seen: "0" as string | null,
    },
    { label: "缺少 rejectionCount 字段", seen: null },
    { label: "rejectionCount 不是数字串", seen: "1abc" },
  ])(
    "$label：409（conflict + intent=reject），rejections 不变、照片没写入",
    async ({ seen }) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      const { job, assignment } = await seedSecondRound(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const photos = new ScriptedPhotoStore();
      workerRouteState.photos = photos;

      const result = (await requesterJobDetail.action(
        multipartActionArgs(job.id, rejectForm("Still dirty", 1, seen), {
          Cookie: cookie,
        }),
      )) as unknown as RejectConflictResult;

      expect(result.init.status).toBe(409);
      expect(result.data).toEqual({ conflict: true, intent: "reject" });
      const stored = await workerRouteState.repo!.getAssignment(assignment.id);
      expect(stored?.status).toBe("evidenceSubmitted");
      expect(stored?.rejections).toHaveLength(1);
      expect(photos.putCount).toBe(0);
    },
  );

  it("第一轮页面带回的 1（页面比实际超前）：同样 409，状态不动", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.action(
      multipartActionArgs(job.id, rejectForm("Redo", 1, "1"), {
        Cookie: cookie,
      }),
    )) as unknown as RejectConflictResult;

    expect(result.init.status).toBe(409);
    expect(await assignmentStatus(assignment.id)).toBe("evidenceSubmitted");
    expect(
      (await workerRouteState.repo!.getAssignment(assignment.id))?.rejections,
    ).toHaveLength(0);
  });

  // Core 调用期间（照片上传耗时）状态被推进：替身在 put 时把 Assignment
  // 改掉，Core 落地前的重查抛普通 Error，路由重读后判定不可再打回 → 409。
  it.each([
    {
      label: "期间已验收（accepted）",
      mutate: (a: Assignment): Assignment => ({ ...a, status: "accepted" }),
      status: "accepted",
    },
    {
      label: "期间已被打回（rejected）",
      mutate: (a: Assignment): Assignment => ({ ...a, status: "rejected" }),
      status: "rejected",
    },
  ])(
    "catch 路径：$label → 409，rejections 不变",
    async ({ mutate, status }) => {
      const { requesterJobDetail, job, assignment, cookie } =
        await seedForRejectPlain();
      const repo = workerRouteState.repo!;
      const photos = new ScriptedPhotoStore(async () => {
        const current = (await repo.getAssignment(assignment.id))!;
        await repo.transitionAssignment(mutate(current), {
          status: "evidenceSubmitted",
          rejections: current.rejections.length,
          variations: current.variations.length,
          variationPending: false,
          disputed: false,
        });
      });
      workerRouteState.photos = photos;

      const result = (await requesterJobDetail.action(
        multipartActionArgs(job.id, rejectForm(), { Cookie: cookie }),
      )) as unknown as RejectConflictResult;

      expect(photos.putCount).toBe(1);
      expect(result.init.status).toBe(409);
      expect(result.data).toEqual({ conflict: true, intent: "reject" });
      const stored = await repo.getAssignment(assignment.id);
      expect(stored?.status).toBe(status);
      expect(stored?.rejections).toHaveLength(0);
    },
  );

  it("catch 路径：Core 抛错但重读后仍可打回（如照片仓库故障）→ 原样抛出，不吞成 409", async () => {
    const { requesterJobDetail, job, assignment, cookie } =
      await seedForRejectPlain();
    const failure = new Error("photo store unavailable");
    workerRouteState.photos = new ScriptedPhotoStore(async () => {
      throw failure;
    });

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        multipartActionArgs(job.id, rejectForm(), { Cookie: cookie }),
      ),
    );

    expect(caught).toBe(failure);
    expect(await assignmentStatus(assignment.id)).toBe("evidenceSubmitted");
  });

  // 预判命中时不读照片：11 张（超上限，读了会 400 tooMany）的打回落在
  // 不可打回的单上，必须先 409。
  it.each([
    { label: "已验收（accepted）", kind: "accepted" as const },
    { label: "等待裁决（disputed）", kind: "disputed" as const },
  ])(
    "预判不读照片：11 张照片打回 $label 的单 → 409 而不是 400",
    async ({ kind }) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      const seeded =
        kind === "accepted"
          ? await seedEvidenceSubmitted(marketplace)
          : await seedDisputedJob(marketplace);
      const jobId = seeded.job.id;
      const assignmentId = seeded.assignment.id;
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      if (kind === "accepted") {
        await requesterJobDetail.action(
          acceptActionArgs(jobId, { Cookie: cookie }),
        );
      }
      const before = (await workerRouteState.repo!.getAssignment(assignmentId))!
        .rejections.length;

      // rejectionCount 带当前真实条数：只让状态预判来挡，不靠页面过期比对。
      const result = (await requesterJobDetail.action(
        multipartActionArgs(
          jobId,
          rejectForm("Redo please", 11, String(before)),
          {
            Cookie: cookie,
          },
        ),
      )) as unknown as RejectConflictResult;

      expect(result.init.status).toBe(409);
      expect(result.data).toEqual({ conflict: true, intent: "reject" });
      expect(await assignmentStatus(assignmentId)).toBe(kind);
      expect(
        (await workerRouteState.repo!.getAssignment(assignmentId))!.rejections,
      ).toHaveLength(before);
    },
  );

  it("zh-CN 语言偏好下打回：保存的理由 lang 是 zh-CN", async () => {
    const { requesterJobDetail, job, assignment, cookie } =
      await seedForRejectPlain();
    await workerRouteState.repo!.updateUserLang("requester-1", "zh-CN");

    await requesterJobDetail.action(
      multipartActionArgs(job.id, rejectForm("角落没打扫"), { Cookie: cookie }),
    );

    const stored = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(stored?.status).toBe("rejected");
    expect(stored?.rejections[0].reason).toEqual({
      text: "角落没打扫",
      lang: "zh-CN",
    });
  });

  it("越权：另一个 Requester 打回 → 404，rejections 与照片都没变化", async () => {
    const { requesterJobDetail, commitLogin, job, assignment } =
      await seedForRejectPlain();
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const otherCookie = await commitLogin(
      new Request("http://x/"),
      "requester-2",
    );
    const photos = new ScriptedPhotoStore();
    workerRouteState.photos = photos;

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        multipartActionArgs(job.id, rejectForm(), { Cookie: otherCookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await assignmentStatus(assignment.id)).toBe("evidenceSubmitted");
    expect(
      (await workerRouteState.repo!.getAssignment(assignment.id))?.rejections,
    ).toHaveLength(0);
    expect(photos.putCount).toBe(0);
  });
});

/** 公共推进 + 登录（第一轮的待验收单），同打回 describe 里的 seedForReject。 */
async function seedForRejectPlain() {
  const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
  const { job, assignment } = await seedEvidenceSubmitted(marketplace);
  const cookie = await commitLogin(new Request("http://x/"), "requester-1");
  return { requesterJobDetail, commitLogin, job, assignment, cookie };
}

/**
 * requester-1 经 marketplace 发布的单（#394 改价 / 取消的正例）：发布走完
 * 扣款与 SECURED / FEE 记账，也带 Category 快照。seedMyJob / seedOpenJob
 * 直接 saveJob，两者皆缺，改价 / 取消会被 Core 拒
 * （assertSecuredMatchesPrice），不能当正例。
 */
async function publishMyJob(marketplace: Marketplace): Promise<Job> {
  await seedWorkerRouteUsers(workerRouteState.repo!);
  return marketplace.publishJob({
    requesterId: "requester-1",
    title: "Garden tidy-up",
    description: { text: "Mow the lawn", lang: "en" },
    price: 12000,
    categoryId: "general-repair",
    timeWindow: {
      start: new Date("2027-01-11T20:00:00Z"),
      end: new Date("2027-01-11T22:00:00Z"),
    },
    address: {
      street: "12 Main Street",
      suburb: "Mt Wellington",
      city: "Auckland",
      postcode: "1060",
    },
  });
}

/** 本 Job 账本里 memo 是 "Refund Secured Amount" / "Refund Service Fee"
 * 的分录，按写入先后（降价的差价分录与 Grab 前取消的整单退款同 memo，
 * 调用方自己按金额或分录 id 区分）。降价退款卡与 Variation 退款卡两组
 * loader 用例共用（#3702、#3883）。 */
async function plainRefundEntries(jobId: string) {
  return (await workerRouteState.repo!.listLedgerEntries()).filter(
    (entry) =>
      entry.jobId === jobId &&
      (entry.memo === "Refund Secured Amount" ||
        entry.memo === "Refund Service Fee"),
  );
}

/** 带 urlencoded 表单的 action 参数（改价 / 取消的 POST）；.data 请求把
 * URL 换成 <pathname>.data（写法同 operator.categories.$categoryId.test.ts）。 */
function formActionArgs(
  jobId: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
  url = `http://x/requester/jobs/${jobId}`,
): Route.ActionArgs {
  return {
    request: new Request(url, {
      method: "post",
      headers: { Origin: "http://x", ...headers },
      body: new URLSearchParams(fields),
    }),
    params: { jobId },
    context: {},
  } as Route.ActionArgs;
}

/** 重复键 / File 等非字符串字段的 action 参数（formActionArgs 只收
 *  Record<string,string>，写法照 operator.categories.$categoryId.test.ts）。
 *  #2706（重新放出后延长）与 #3709（标记 / 撤销工人的审计）的 describe 共用。 */
function rawFormActionArgs(
  jobId: string,
  build: (form: FormData) => void,
  headers: Record<string, string> = {},
  url = `http://x/requester/jobs/${jobId}`,
): Route.ActionArgs {
  const form = new FormData();
  build(form);
  return {
    request: new Request(url, {
      method: "post",
      headers: { Origin: "http://x", ...headers },
      body: form,
    }),
    params: { jobId },
    context: {},
  } as Route.ActionArgs;
}

/** 该 Job 的账本分录（失败路径断言「不动账」用）。 */
function jobLedger(jobId: string): Promise<{ memo: string; amount: number }[]> {
  return workerRouteState
    .repo!.listLedgerEntries()
    .then((entries) =>
      entries
        .filter((entry) => entry.jobId === jobId)
        .map((entry) => ({ memo: entry.memo, amount: entry.amount })),
    );
}

/** 网关上 Top-up 的收款意图数（#2041：加价走 Top-up 的 PI）。 */
function topUpIntentCount(): number {
  return workerRouteState.gateway!.paymentIntents.filter(
    (intent) => intent.topUpId !== undefined,
  ).length;
}

/** 这张 Job 名下 pending 的 Price Change Top-up（#2124 的跳转与下发断言
 *  用；ADR 0018 一次只有一笔，找不到是 undefined）。 */
async function pendingPriceChangeTopUp(jobId: string) {
  return (await workerRouteState.repo!.getTopUpsByJobIds([jobId]))
    .get(jobId)
    ?.find(
      (topUp) => topUp.kind === "price_change" && topUp.status === "pending",
    );
}

/** 这张 Job 名下 pending 的 Variation Top-up（#2186 的跳付款页断言用；
 *  ADR 0018 一次只有一笔，找不到是 undefined）。 */
async function pendingVariationTopUp(jobId: string) {
  return (await workerRouteState.repo!.getTopUpsByJobIds([jobId]))
    .get(jobId)
    ?.find(
      (topUp) => topUp.kind === "variation" && topUp.status === "pending",
    );
}

/**
 * 非法新价的共用断言：400 + invalidPrice 字段错误，价格、扣款、账本都
 * 不动（去掉 action 里的判定这些用例就会变红）。
 */
async function expectInvalidPriceRejected(
  route: Awaited<ReturnType<typeof loadRoutes>>,
  job: Job,
  price: string,
): Promise<void> {
  const cookie = await route.commitLogin(new Request("http://x/"), "requester-1");
  const ledgerBefore = (await jobLedger(job.id)).length;

  const result = (await route.requesterJobDetail.action(
    formActionArgs(job.id, { intent: "changePrice", price }, { Cookie: cookie }),
  )) as {
    data: { fieldErrors: { price: string } };
    init: ResponseInit;
  };

  expect(result.init.status).toBe(400);
  expect(result.data.fieldErrors.price).toBe("invalidPrice");
  expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
  expect(topUpIntentCount()).toBe(0);
  expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
}

describe("/requester/jobs/:jobId loader：改价 / 取消数据（#394）", () => {
  it("open：canEdit true、canCancel true、预估金额 null（确认块照旧用价格明细）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      canEdit: boolean;
      canCancel: boolean;
      cancelCheckedIn: boolean;
      cancelCallOutFeeCents: number | null;
      cancelRefundCents: number | null;
      paymentAvailable: boolean;
      refund: unknown;
    };

    expect(data.canEdit).toBe(true);
    // open（Grab 前）也可以取消（#784 起取消入口不只 open）。
    expect(data.canCancel).toBe(true);
    // 预估金额只在 grabbed / checkedIn 下发（#784）：open 时确认块
    // 照旧用 Job 价格 / Service Fee 两行。
    expect(data.cancelCheckedIn).toBe(false);
    expect(data.cancelCallOutFeeCents).toBeNull();
    expect(data.cancelRefundCents).toBeNull();
    expect(data.paymentAvailable).toBe(true);
    expect(data.refund).toBeNull();
  });

  it("已被 Grab：canEdit false（改价入口不显示）、canCancel true，预估退整笔托管净额（#784）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      canEdit: boolean;
      canCancel: boolean;
      cancelCheckedIn: boolean;
      cancelCallOutFeeCents: number | null;
      cancelRefundCents: number | null;
    };

    expect(data.canEdit).toBe(false);
    expect(data.canCancel).toBe(true);
    // 没 Check-in：Call-out Fee 为 0，退整笔托管净额（= job.price 12000）。
    expect(data.cancelCheckedIn).toBe(false);
    expect(data.cancelCallOutFeeCents).toBe(0);
    expect(data.cancelRefundCents).toBe(12000);
  });

  it("checkedIn（窗口内带定位签到）：预估 Call-out Fee 4000、退回 8000，与实际取消结果一致（#784）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    // 推进时钟到时间窗内再带定位签到（写法同 #893 的 postGrabCancel
    // 用例）：签到时刻落在 [start, end] 且带定位才拿得到 Call-out Fee。
    workerRouteState.clock!.advance(36.25 * 3600_000);
    await marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
      location: {
        lat: -36.8485,
        lng: 174.7633,
        accuracyM: 25,
        capturedAt: workerRouteState.clock!.now(),
      },
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      canEdit: boolean;
      canCancel: boolean;
      cancelCheckedIn: boolean;
      cancelCallOutFeeCents: number | null;
      cancelRefundCents: number | null;
    };

    expect(data.canEdit).toBe(false);
    expect(data.canCancel).toBe(true);
    expect(data.cancelCheckedIn).toBe(true);
    // general-repair 的 Call-out Fee 4000（上限 job.price 12000），
    // 余额 8000 退回：算法必须与 Core 的 cancelJob 一致。
    expect(data.cancelCallOutFeeCents).toBe(4000);
    expect(data.cancelRefundCents).toBe(8000);

    // 预估与实际取消的结果一致：提交后 postGrabCancel 按账本算出的
    // 两个金额就是确认块里预估的那两个（loader 的预估不能另起算法）。
    const cancelled = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }),
    )) as Response;
    expect(cancelled.status).toBe(302);
    const after = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      postGrabCancel: {
        refundCents: number;
        callOutFeeCents: number;
      } | null;
    };
    expect(after.postGrabCancel).toEqual({
      refundCents: data.cancelRefundCents,
      callOutFeeCents: data.cancelCallOutFeeCents,
      serviceFeeCents: 600,
      // publishMyJob 的付款带 PAYMENT_FEE 分录：支付手续费 370（#3020）。
      paymentFeeCents: 370,
      // 网关退款没推进：应退金额全部处理中，已退为 0（#1876）。
      refundedCents: 0,
      processingCents: data.cancelRefundCents,
      notAutoRefundedCents: 0,
    });
  });

  it("checkedIn 但签到不带定位：预估 Call-out Fee 0、退回全额，与实际取消一致（#2810）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    // 推进时钟到时间窗内，但签到不带定位（#165：拿不到定位时不传）：
    // callOutFeeFor 的前提不满足，这次取消不付 Call-out Fee。
    workerRouteState.clock!.advance(36.25 * 3600_000);
    await marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      canCancel: boolean;
      cancelCheckedIn: boolean;
      cancelCallOutFeeCents: number | null;
      cancelRefundCents: number | null;
    };

    expect(data.canCancel).toBe(true);
    expect(data.cancelCheckedIn).toBe(true);
    // 不付 Call-out Fee：退回托管净额全额（general-repair，Job 价格 12000）。
    expect(data.cancelCallOutFeeCents).toBe(0);
    expect(data.cancelRefundCents).toBe(12000);

    // 预估与实际取消的结果一致（同一函数 postGrabCancelSplit）。
    const cancelled = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }),
    )) as Response;
    expect(cancelled.status).toBe(302);
    const after = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      postGrabCancel: {
        refundCents: number;
        callOutFeeCents: number;
      } | null;
    };
    expect(after.postGrabCancel).toEqual({
      refundCents: data.cancelRefundCents,
      callOutFeeCents: data.cancelCallOutFeeCents,
      serviceFeeCents: 600,
      paymentFeeCents: 370,
      refundedCents: 0,
      processingCents: data.cancelRefundCents,
      notAutoRefundedCents: 0,
    });
  });

  it("收款开关关着：paymentAvailable false（加价入口隐藏，action 也会拒）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    workerRouteState.paymentCollectionAvailable = false;
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { paymentAvailable: boolean };

    expect(data.paymentAvailable).toBe(false);
  });

  it("cancelled：refund 下发 Job 价格、整笔退掉的 Service Fee 与支付手续费三行（ADR 0033，#2996）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.cancelJob("requester-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    // general-repair 跟随全局（#2884），生效 5% + NZ$0：12000 → 600，
    // 支付手续费初始费率 370（#2967），取消整单三项一起退（ADR 0033）。
    expect(data.refund).toEqual({
      // 还没有网关退款记录（调度没推进）：应退金额全部显示为处理中
      //（#1875）。
      jobPrice: { refundedCents: 0, processingCents: 12000, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 0, processingCents: 600, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
    // 三行之和与账本三笔退款分录（含 PAYMENT_FEE→REQUESTER 的 Refund
    // Payment Fee）之和一致：12970。
    const refundSum = (await workerRouteState.repo!.listLedgerEntries())
      .filter(
        (entry) =>
          entry.jobId === job.id &&
          entry.to.startsWith("REQUESTER:") &&
          entry.memo.startsWith("Refund "),
      )
      .reduce((sum, entry) => sum + entry.amount, 0);
    expect(refundSum).toBe(12_970);
    expect(
      data.refund!.jobPrice.processingCents +
        data.refund!.serviceFee.processingCents +
        data.refund!.paymentFee.processingCents,
    ).toBe(refundSum);
  });

  it("cancelled：没有支付手续费退款分录的旧单（手工入账）paymentFee 三格都是 0（#2996）", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    // seedMyJob 直接 saveJob：没有付款记录、没有支付手续费分录，手工补
    // 托管与 Service Fee 的退款分录（照 refundEntriesForJob 的两种 memo）。
    const job = await seedMyJob(repo);
    const at = new Date("2027-01-01T00:00:00Z");
    await repo.appendLedgerEntry({
      at,
      from: "REQUESTER:requester-1",
      to: `SECURED:${job.id}`,
      amount: 12000,
      jobId: job.id,
      memo: "Secured Amount",
    });
    await repo.appendLedgerEntry({
      at,
      from: "REQUESTER:requester-1",
      to: "FEE",
      amount: 600,
      jobId: job.id,
      memo: "Service Fee",
    });
    await repo.appendLedgerEntry({
      at,
      from: `SECURED:${job.id}`,
      to: "REQUESTER:requester-1",
      amount: 12000,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });
    await repo.appendLedgerEntry({
      at,
      from: "FEE",
      to: "REQUESTER:requester-1",
      amount: 600,
      jobId: job.id,
      memo: "Refund Service Fee",
    });
    const current = await repo.getJob(job.id);
    await repo.updateJob({ ...current!, status: "cancelled" });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    // 两行照旧；支付手续费一行三格都是 0（页面不显示第三行）。
    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 0, processingCents: 12000, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 0, processingCents: 600, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
  });

  /** 取消一张单并返回退款分录的 id（Job 价格、Service Fee、支付手续费
   *  各一），供按 ledgerEntryId 造网关退款 / 差额记录（#1875）。 */
  async function cancelledWithRefundEntryIds() {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.cancelJob("requester-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const entries = (await workerRouteState.repo!.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id && entry.memo.startsWith("Refund "),
    );
    const byMemo = (memo: string) =>
      entries.filter((entry) => entry.memo === memo).at(-1)!.id;
    return {
      requesterJobDetail,
      cookie,
      jobId: job.id,
      priceEntryId: byMemo("Refund Secured Amount"),
      feeEntryId: byMemo("Refund Service Fee"),
      paymentFeeEntryId: byMemo("Refund Payment Fee"),
    };
  }

  /** 按资金来源拆退（#2087）只写 gateway_refund_parts、不写
   *  gateway_refunds：直接给分录写 part，不用真造 Top-up（#2090）。 */
  async function recordPart(
    ledgerEntryId: string,
    jobId: string,
    paymentIntentId: string,
    amount: number,
  ) {
    await workerRouteState.repo!.recordGatewayRefundPart({
      ledgerEntryId,
      jobId,
      paymentIntentId,
      amount,
      reference: `re_${ledgerEntryId}_${paymentIntentId}`,
      createdAt: new Date("2026-12-18T00:00:00Z"),
    });
  }

  it("gateway_refund_parts 每条分录按资金来源退满：三行都显示 Refunded、处理中为 0（#2090，#2996）", async () => {
    const {
      requesterJobDetail,
      cookie,
      jobId,
      priceEntryId,
      feeEntryId,
      paymentFeeEntryId,
    } = await cancelledWithRefundEntryIds();
    // 价格和 Service Fee 两条分录各自拆到两笔 PI，各自和自己的分录金额比；
    // 支付手续费分录整笔一笔退（#2996）。
    await recordPart(priceEntryId, jobId, "pi_original", 10000);
    await recordPart(priceEntryId, jobId, "pi_top_up", 2000);
    await recordPart(feeEntryId, jobId, "pi_original", 500);
    await recordPart(feeEntryId, jobId, "pi_top_up", 130);
    await recordPart(paymentFeeEntryId, jobId, "pi_original", 370);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 600, processingCents: 0, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 370, processingCents: 0, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
    // parts 只把汇总金额带进 loader 数据，网关原始字段不下发。
    expect(JSON.stringify(data.refund)).not.toContain("paymentIntentId");
    expect(JSON.stringify(data.refund)).not.toContain("pi_");
    expect(JSON.stringify(data.refund)).not.toContain("re_");
  });

  it("gateway_refund_parts 某笔 PI 还没退：该行仍处理中，处理中金额等于差额（#2090）", async () => {
    const { requesterJobDetail, cookie, jobId, priceEntryId, feeEntryId } =
      await cancelledWithRefundEntryIds();
    // 价格分录只退了原始 PI 的 10000，Top-up 那笔 2000 还没退。
    await recordPart(priceEntryId, jobId, "pi_original", 10000);
    await recordPart(feeEntryId, jobId, "pi_original", 500);
    await recordPart(feeEntryId, jobId, "pi_top_up", 130);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 10000, processingCents: 2000, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 600, processingCents: 0, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
  });

  it("gateway_refund_parts 与 shortfall 同时存在：以 shortfall 的已退金额为准，差额按终态（#2090，#2335）", async () => {
    const { requesterJobDetail, cookie, jobId, priceEntryId } =
      await cancelledWithRefundEntryIds();
    await recordPart(priceEntryId, jobId, "pi_original", 10000);
    await recordPart(priceEntryId, jobId, "pi_top_up", 1000);
    await workerRouteState.repo!.recordGatewayRefundShortfall({
      ledgerEntryId: priceEntryId,
      jobId,
      paymentIntentId: "pi_top_up",
      entryAmount: 12000,
      refundedAmount: 9000,
      shortfall: 3000,
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 9000, processingCents: 0, notAutoRefundedCents: 3000 },
      serviceFee: { refundedCents: 0, processingCents: 600, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
  });

  it("gateway_refunds 有三条分录的记录：refund 三行都按实际退款金额显示 Refunded（#1875，#2996）", async () => {
    const {
      requesterJobDetail,
      cookie,
      jobId,
      priceEntryId,
      feeEntryId,
      paymentFeeEntryId,
    } = await cancelledWithRefundEntryIds();
    const repo = workerRouteState.repo!;
    await repo.recordGatewayRefund({
      ledgerEntryId: priceEntryId,
      jobId,
      paymentIntentId: "pi_1",
      amount: 12000,
      reference: "re_1",
    });
    await repo.recordGatewayRefund({
      ledgerEntryId: feeEntryId,
      jobId,
      paymentIntentId: "pi_1",
      amount: 600,
      reference: "re_2",
    });
    await repo.recordGatewayRefund({
      ledgerEntryId: paymentFeeEntryId,
      jobId,
      paymentIntentId: "pi_1",
      amount: 370,
      reference: "re_3",
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 600, processingCents: 0, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 370, processingCents: 0, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
    // 只下发两格金额：网关原始记录（paymentIntentId、reference）和
    // shortfall 等内部字样不进 Requester 页面（#1875）。
    expect(JSON.stringify(data.refund)).not.toContain("paymentIntentId");
    expect(JSON.stringify(data.refund)).not.toContain("reference");
    expect(JSON.stringify(data.refund)).not.toContain("shortfall");
    expect(JSON.stringify(data.refund)).not.toContain("ledgerEntryId");
  });

  // #2946：网关退款已发出、但 gateway_refund_events 里该退款号还是
  // pending 时，这笔退款按「还没退」处理——金额显示在处理中，不出现
  // Refunded；Stripe 确认 succeeded 后才进 Refunded。
  it("网关退款在 Stripe 上还是 pending（refund.updated pending 事件）：该行全部显示处理中，不显示 Refunded（#2946）", async () => {
    const { requesterJobDetail, cookie, jobId, priceEntryId } =
      await cancelledWithRefundEntryIds();
    const repo = workerRouteState.repo!;
    await repo.recordGatewayRefund({
      ledgerEntryId: priceEntryId,
      jobId,
      paymentIntentId: "pi_1",
      amount: 12000,
      reference: "re_pending",
    });
    // webhook 先写下 pending（#2945 派发时也写）：确认前不算已退
    await repo.recordGatewayRefundEvent({
      refundId: "re_pending",
      paymentIntentId: "pi_1",
      amount: 12000,
      origin: "platform",
      status: "pending",
      at: new Date("2026-12-18T00:00:00Z"),
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 0, processingCents: 12000, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 0, processingCents: 600, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
    // 状态词与 gatewayStatus 字段不下发（#1875：内部字样不进页面）
    expect(JSON.stringify(data.refund)).not.toContain("gatewayStatus");
    expect(JSON.stringify(data.refund)).not.toContain("pending");

    // Stripe 确认 succeeded（created 更晚的 refund.updated）后刷新：
    // 价格行翻 Refunded，其余两行没有网关记录、照旧处理中
    await repo.recordGatewayRefundEvent({
      refundId: "re_pending",
      paymentIntentId: "pi_1",
      amount: 12000,
      origin: "platform",
      status: "succeeded",
      at: new Date("2026-12-18T00:01:00Z"),
    });
    const confirmed = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };
    expect(confirmed.refund).toEqual({
      jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 0, processingCents: 600, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
  });

  it("拆分路径的 part 在 Stripe 上还是 pending：该笔金额不算已退，整行显示处理中（#2946）", async () => {
    const { requesterJobDetail, cookie, jobId, priceEntryId } =
      await cancelledWithRefundEntryIds();
    const repo = workerRouteState.repo!;
    await repo.recordGatewayRefundPart({
      ledgerEntryId: priceEntryId,
      jobId,
      paymentIntentId: "pi_original",
      amount: 12000,
      reference: "re_part_pending",
      createdAt: new Date("2026-12-18T00:00:00Z"),
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_part_pending",
      paymentIntentId: "pi_original",
      amount: 12000,
      origin: "platform",
      status: "pending",
      at: new Date("2026-12-18T00:00:00Z"),
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    // part 还没被 Stripe 确认：不进已退合计，整行落在处理中
    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 0, processingCents: 12000, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 0, processingCents: 600, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });

    // 确认 succeeded 后：价格行翻 Refunded，其余两行照旧处理中
    await repo.recordGatewayRefundEvent({
      refundId: "re_part_pending",
      paymentIntentId: "pi_original",
      amount: 12000,
      origin: "platform",
      status: "succeeded",
      at: new Date("2026-12-18T00:01:00Z"),
    });
    const confirmed = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };
    expect(confirmed.refund).toEqual({
      jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 0, processingCents: 600, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
  });

  // #2975：failed / canceled 的退款没退成（等运营作废后重新派发），原
  // 路径与拆分路径（parts）同一口径——全部金额落在处理中，不算已退。
  it.each(["failed", "canceled"] as const)(
    "网关退款 / 拆分 part 的最新状态是 %s：没退成，两行都显示处理中，不算已退（#2975）",
    async (status) => {
      const { requesterJobDetail, cookie, jobId, priceEntryId, feeEntryId } =
        await cancelledWithRefundEntryIds();
      const repo = workerRouteState.repo!;
      await repo.recordGatewayRefund({
        ledgerEntryId: priceEntryId,
        jobId,
        paymentIntentId: "pi_1",
        amount: 12000,
        reference: "re_terminal",
      });
      await repo.recordGatewayRefundPart({
        ledgerEntryId: feeEntryId,
        jobId,
        paymentIntentId: "pi_original",
        amount: 600,
        reference: "re_part_terminal",
        createdAt: new Date("2026-12-18T00:00:00Z"),
      });
      for (const [refundId, paymentIntentId, amount] of [
        ["re_terminal", "pi_1", 12000],
        ["re_part_terminal", "pi_original", 600],
      ] as const) {
        await repo.recordGatewayRefundEvent({
          refundId,
          paymentIntentId,
          amount,
          origin: "platform",
          status,
          at: new Date("2026-12-18T00:00:00Z"),
        });
      }

      const data = (await requesterJobDetail.loader(
        getDetailLoaderArgs(jobId, { Cookie: cookie }),
      )) as { refund: RefundCardData | null };

      expect(data.refund).toEqual({
        jobPrice: { refundedCents: 0, processingCents: 12000, notAutoRefundedCents: 0 },
        serviceFee: { refundedCents: 0, processingCents: 600, notAutoRefundedCents: 0 },
        paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
        externalRefundedCents: 0,
      });
      expect(JSON.stringify(data.refund)).not.toContain(status);
    },
  );

  // #2975：开工后放弃的退款提示同一口径——派发同步返回 failed 时不
  // 算已退，提示停在 processing（改前这类退款被当已退、提示会翻成
  // refunded）；运营作废并重新派发成功后才回到 refunded。
  it("开工后放弃：派发同步返回 failed 时提示停在 processing，不算已退（#2975）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const repo = workerRouteState.repo!;
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    const clock = workerRouteState.clock!;
    clock.advance(job.timeWindow.start.getTime() - clock.now().getTime() + 60_000);
    await marketplace.abandon("worker-1", grabbed.id);
    // 派发同步回 failed（#2974 的结果）：退款记录照常落库，事件落 failed。
    vi.spyOn(workerRouteState.gateway!, "refund").mockResolvedValue({
      reference: "re_abandon_failed",
      status: "failed",
      createdAt: new Date("2027-01-10T08:01:00Z"),
    });
    // 首次转失败的告警不进测试输出；restore 拿回来，别把后续用例的
    // 真实报错也吞了。
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    await refundDispatchRule({ repo, payments: workerRouteState.gateway! })(
      clock.now(),
    );
    alert.mockRestore();

    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      abandonedAfterStart: {
        status: "refunded" | "processing" | "partial";
        refundedCents: number;
        notAutoRefundedCents: number;
      } | null;
    };

    // 这笔退款没有真的退出去：提示不算已退（refundedCents 为 0），
    // 停在处理中；有差额记录才会进 notAutoRefundedCents。
    expect(data.abandonedAfterStart).toEqual({
      status: "processing",
      refundedCents: 0,
      notAutoRefundedCents: 0,
    });
  });

  it("gateway_refund_shortfalls 有记录（封顶部分退款）：已退部分 Refunded、差额按终态下发，不算处理中（#1875，#2335）", async () => {
    const { requesterJobDetail, cookie, jobId, priceEntryId } =
      await cancelledWithRefundEntryIds();
    // 部分退款：refund 退了 9000，shortfall 记差额 3000（#1036 的写法）。
    await workerRouteState.repo!.recordGatewayRefund({
      ledgerEntryId: priceEntryId,
      jobId,
      paymentIntentId: "pi_1",
      amount: 9000,
      reference: "re_1",
    });
    await workerRouteState.repo!.recordGatewayRefundShortfall({
      ledgerEntryId: priceEntryId,
      jobId,
      paymentIntentId: "pi_1",
      entryAmount: 12000,
      refundedAmount: 9000,
      shortfall: 3000,
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 9000, processingCents: 0, notAutoRefundedCents: 3000 },
      serviceFee: { refundedCents: 0, processingCents: 600, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
  });

  it("只有 shortfall、refundedAmount 为 0（可退余额为 0）：该行全部按终态下发，不算处理中（#1875，#2335）", async () => {
    const { requesterJobDetail, cookie, jobId, priceEntryId } =
      await cancelledWithRefundEntryIds();
    await workerRouteState.repo!.recordGatewayRefundShortfall({
      ledgerEntryId: priceEntryId,
      jobId,
      paymentIntentId: "pi_1",
      entryAmount: 12000,
      refundedAmount: 0,
      shortfall: 12000,
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 12000 },
      serviceFee: { refundedCents: 0, processingCents: 600, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
  });

  // #3127（REF-036）：取消前有人在 Stripe 后台对该单的 PaymentIntent
  // 做了退款（origin=external，不挂在退款分录上），取消后派发按 PI 可
  // 退余额封顶、只退了剩下的部分，其余写成差额记录。发单方实际已拿回，
  // 差额按退款卡行序抵扣成「已退」。
  /** j029 形状的差额记录：平台派发按可退余额封顶只退出去 1300，三行
   *  各有差额（Job price 12000 / Service Fee 600 / Payment Fee 370）。 */
  async function recordJ029Shortfalls(
    jobId: string,
    priceEntryId: string,
    feeEntryId: string,
    paymentFeeEntryId: string,
  ) {
    const repo = workerRouteState.repo!;
    for (const [ledgerEntryId, refundedAmount, shortfall] of [
      [priceEntryId, 1300, 10700],
      [feeEntryId, 0, 600],
      [paymentFeeEntryId, 0, 370],
    ] as const) {
      await repo.recordGatewayRefundShortfall({
        ledgerEntryId,
        jobId,
        paymentIntentId: "pi_1",
        entryAmount: refundedAmount + shortfall,
        refundedAmount,
        shortfall,
      });
    }
  }

  it("网关外 succeeded 退款抵扣差额：三行都已退、没有 will not be refunded，已退合计 = 平台派发 + 网关外退款（#3127，j029 形状）", async () => {
    const { requesterJobDetail, cookie, jobId, priceEntryId, feeEntryId, paymentFeeEntryId } =
      await cancelledWithRefundEntryIds();
    await recordJ029Shortfalls(jobId, priceEntryId, feeEntryId, paymentFeeEntryId);
    // 取消前有人在 Stripe 后台网关外退了 11670（webhook 落 origin=
    // external，不挂在退款分录上），额度正好覆盖三行差额 10700 + 600 + 370
    await workerRouteState.repo!.recordGatewayRefundEvent({
      refundId: "re_external_dashboard",
      paymentIntentId: "pi_1",
      amount: 11670,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 600, processingCents: 0, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 370, processingCents: 0, notAutoRefundedCents: 0 },
      externalRefundedCents: 11670,
    });
    // 已退合计与实际到账一致：平台派发 1300 + 网关外 11670
    //（externalRefundedCents 就是网关外那部分）
    expect(
      data.refund!.jobPrice.refundedCents +
        data.refund!.serviceFee.refundedCents +
        data.refund!.paymentFee.refundedCents,
    ).toBe(1300 + 11670);
  });

  it("网关外退 5000、平台封顶只退 7970：externalRefundedCents 5000，平台已退 + 网关外 = 退款合计 12970（#3718 例）", async () => {
    // 议题例子的形状：付款 120.00 / 6.00 / 3.70，取消前在 Stripe 后台
    // 网关外退了 50.00，平台派发按可退余额封顶只退 79.70（差额 50.00
    // 记在 Job 价格行）。Refunded 卡合计 129.70 = 平台已退 79.70 +
    // 已在 Stripe 直接退回 50.00。
    const { requesterJobDetail, cookie, jobId, priceEntryId, feeEntryId, paymentFeeEntryId } =
      await cancelledWithRefundEntryIds();
    const repo = workerRouteState.repo!;
    // 平台派发：价格行封顶只退出去 7000（差额 5000），Service Fee 与
    // 支付手续费整笔退掉。
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: priceEntryId,
      jobId,
      paymentIntentId: "pi_1",
      entryAmount: 12000,
      refundedAmount: 7000,
      shortfall: 5000,
    });
    await repo.recordGatewayRefund({
      ledgerEntryId: feeEntryId,
      jobId,
      paymentIntentId: "pi_original",
      amount: 600,
      reference: "re_fee_full",
    });
    await repo.recordGatewayRefund({
      ledgerEntryId: paymentFeeEntryId,
      jobId,
      paymentIntentId: "pi_original",
      amount: 370,
      reference: "re_payment_fee_full",
    });
    // 网关外退 5000（origin=external），恰好抵掉价格行的差额。
    await repo.recordGatewayRefundEvent({
      refundId: "re_external_issue_example",
      paymentIntentId: "pi_1",
      amount: 5000,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    // 三行全部已退（合计 12970），其中 5000 是网关外退的。
    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 600, processingCents: 0, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 370, processingCents: 0, notAutoRefundedCents: 0 },
      externalRefundedCents: 5000,
    });
    // 平台已退（合计 − 网关外）= 79.70，两者之和等于退款合计。
    expect(
      data.refund!.jobPrice.refundedCents +
        data.refund!.serviceFee.refundedCents +
        data.refund!.paymentFee.refundedCents -
        data.refund!.externalRefundedCents,
    ).toBe(7970);
  });

  it("网关外退款只够抵第一行：按 Job price → Service Fee → Payment Fee 顺序，只抵 Job price（#3323）", async () => {
    const { requesterJobDetail, cookie, jobId, priceEntryId, feeEntryId, paymentFeeEntryId } =
      await cancelledWithRefundEntryIds();
    await recordJ029Shortfalls(jobId, priceEntryId, feeEntryId, paymentFeeEntryId);
    // 网关外退 10700：只够抵第一行（Job price）的差额，后两行不动。
    // 行序换掉的话额度会被后两行吃掉，这里变红。
    await workerRouteState.repo!.recordGatewayRefundEvent({
      refundId: "re_external_first_line",
      paymentIntentId: "pi_1",
      amount: 10700,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 600 },
      paymentFee: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 370 },
      externalRefundedCents: 10700,
    });
  });

  it("同一 PI 的额度在行间递减，不重复抵扣（#3323）", async () => {
    const { requesterJobDetail, cookie, jobId, priceEntryId, feeEntryId, paymentFeeEntryId } =
      await cancelledWithRefundEntryIds();
    await recordJ029Shortfalls(jobId, priceEntryId, feeEntryId, paymentFeeEntryId);
    // 网关外退 10800：抵完第一行剩 100，只抵 Service Fee 差额的前 100。
    // 若每行各自用完整额度抵一次，serviceFee 会是 {600, 0, 0}，这里变红。
    await workerRouteState.repo!.recordGatewayRefundEvent({
      refundId: "re_external_decrement",
      paymentIntentId: "pi_1",
      amount: 10800,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 100, processingCents: 0, notAutoRefundedCents: 500 },
      paymentFee: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 370 },
      // 抵扣合计 = 10700（价格行全额抵掉）+ 100（Service Fee 行抵掉
      // 的部分），剩余额度 0，不是没用掉的 100。
      externalRefundedCents: 10800,
    });
  });

  it.each(["pending", "requires_action", "failed", "canceled"] as const)(
    "网关外退款最新状态是 %s：还没退到账，差额显示与没有网关外退款时一致（#3127，#2975 方案 A 不变）",
    async (status) => {
      const { requesterJobDetail, cookie, jobId, priceEntryId, feeEntryId, paymentFeeEntryId } =
        await cancelledWithRefundEntryIds();
      await recordJ029Shortfalls(jobId, priceEntryId, feeEntryId, paymentFeeEntryId);
      await workerRouteState.repo!.recordGatewayRefundEvent({
        refundId: "re_external_unsettled",
        paymentIntentId: "pi_1",
        amount: 11670,
        origin: "external",
        status,
        at: new Date("2026-12-18T00:00:00Z"),
      });

      const data = (await requesterJobDetail.loader(
        getDetailLoaderArgs(jobId, { Cookie: cookie }),
      )) as { refund: RefundCardData | null };

      // 与现在一致：已退只有平台派发的 1300，其余按终态「不会自动退回」
      expect(data.refund).toEqual({
        jobPrice: { refundedCents: 1300, processingCents: 0, notAutoRefundedCents: 10700 },
        serviceFee: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 600 },
        paymentFee: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 370 },
        externalRefundedCents: 0,
      });
    },
  );

  it("网关外退款的退款号等于已登记 gateway_refunds 的 reference：不重复计算（#3127）", async () => {
    // 财务已登记的网关外退款（#2093）写 gateway_refunds（reference =
    // 退款号）+ 差额记录，4000 已经算进该行「已退」；同一退款号的事件
    // 也是 origin=external、succeeded，不能再抵一次。
    const { requesterJobDetail, cookie, jobId, priceEntryId } =
      await cancelledWithRefundEntryIds();
    const repo = workerRouteState.repo!;
    await repo.recordGatewayRefund({
      ledgerEntryId: priceEntryId,
      jobId,
      paymentIntentId: "pi_1",
      amount: 4000,
      reference: "re_ext_registered",
    });
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: priceEntryId,
      jobId,
      paymentIntentId: "pi_1",
      entryAmount: 12000,
      refundedAmount: 4000,
      shortfall: 8000,
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_ext_registered",
      paymentIntentId: "pi_1",
      amount: 4000,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    // 重复计算的话已退会变成 8000、差额只剩 4000
    expect(data.refund!.jobPrice).toEqual({
      refundedCents: 4000,
      processingCents: 0,
      notAutoRefundedCents: 8000,
    });
  });

  it("网关外退款的退款号等于已登记 part 的 reference：不重复计算（#3127）", async () => {
    // 拆分路径登记的（registerExternalRefundPart，#2274）：part 的
    // reference 也是退款号，同样不能抵到别的行上。
    const { requesterJobDetail, cookie, jobId, priceEntryId, feeEntryId } =
      await cancelledWithRefundEntryIds();
    const repo = workerRouteState.repo!;
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: priceEntryId,
      jobId,
      paymentIntentId: "pi_1",
      entryAmount: 12000,
      refundedAmount: 0,
      shortfall: 12000,
    });
    await recordPart(feeEntryId, jobId, "pi_1", 600);
    await repo.recordGatewayRefundEvent({
      refundId: `re_${feeEntryId}_pi_1`,
      paymentIntentId: "pi_1",
      amount: 600,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    // 600 已算进 serviceFee 行（parts 合计已退），不再抵到价格行的差额上：
    // 重复计算的话 jobPrice 会变成 {600, 0, 11400}
    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 12000 },
      serviceFee: { refundedCents: 600, processingCents: 0, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
  });

  it("有网关外退款抵扣时 loader 数据里也没有网关原始字段（#3127）", async () => {
    const { requesterJobDetail, cookie, jobId, priceEntryId, feeEntryId, paymentFeeEntryId } =
      await cancelledWithRefundEntryIds();
    await recordJ029Shortfalls(jobId, priceEntryId, feeEntryId, paymentFeeEntryId);
    await workerRouteState.repo!.recordGatewayRefundEvent({
      refundId: "re_external_leak_probe",
      paymentIntentId: "pi_1",
      amount: 11670,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    // 退款卡只有三格金额：内部字样与退款号都不下发（loader 数据里
    // originalAmounts 含「original」子串，「origin」只在退款卡子树上查）
    const refundJson = JSON.stringify(data.refund);
    expect(refundJson).not.toContain("refundId");
    expect(refundJson).not.toContain("paymentIntentId");
    expect(refundJson).not.toContain("origin");
    expect(refundJson).not.toContain("re_external_leak_probe");
    // 别的区块也没有把内部字样带出去
    const dataJson = JSON.stringify(data);
    expect(dataJson).not.toContain("paymentIntentId");
    expect(dataJson).not.toContain("refundId");
  });

  it("有差额记录的退款卡查库次数：listExternalGatewayRefundEvents 恰好 1 次、全表 listGatewayRefundEvents 0 次（#3127）", async () => {
    // 造数（含差额与网关外事件）之后才换计数代理，计数只算 loader 的查询
    const { requesterJobDetail, cookie, jobId, priceEntryId, feeEntryId, paymentFeeEntryId } =
      await cancelledWithRefundEntryIds();
    await recordJ029Shortfalls(jobId, priceEntryId, feeEntryId, paymentFeeEntryId);
    await workerRouteState.repo!.recordGatewayRefundEvent({
      refundId: "re_external_counted",
      paymentIntentId: "pi_1",
      amount: 11670,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });

    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;

    await requesterJobDetail.loader(getDetailLoaderArgs(jobId, { Cookie: cookie }));

    // 只按本 Job 差额分录的 PI 一次查询，次数不随全表数据量增长（#1101）
    expect(repoCounted.calls.listExternalGatewayRefundEvents).toBe(1);
    // countingProxy 只记调用过的方法：断言 0 时取 ?? 0。
    expect(repoCounted.calls.listGatewayRefundEvents ?? 0).toBe(0);
  });

  // Grab 后取消卡的网关外退款抵扣（#3187）：平台派发按可退余额封顶只退
  // 了一部分、其余写成差额记录时，取消前有人在 Stripe 后台网关外退的款
  // 要按行序抵扣成「已退」，与 #3127 的退款卡同一口径。
  interface PostGrabCancelData {
    refundedCents: number;
    processingCents: number;
    notAutoRefundedCents: number;
  }
  interface AbandonedAfterStartData {
    status: "refunded" | "processing" | "partial";
    refundedCents: number;
    notAutoRefundedCents: number;
  }
  /** 给 Grab 后取消的单造差额记录：派发只退 1300，其余 10700 写成差额。 */
  async function recordCancelShortfall(jobId: string, refundEntryId: string) {
    await workerRouteState.repo!.recordGatewayRefundShortfall({
      ledgerEntryId: refundEntryId,
      jobId,
      paymentIntentId: "pi_1",
      entryAmount: 12000,
      refundedAmount: 1300,
      shortfall: 10700,
    });
  }

  it("Grab 后取消：网关外 succeeded 退款抵扣差额，全额抵扣时没有 will not be refunded，已退 + 不会自动退回之和不变（#3187）", async () => {
    const { requesterJobDetail, cookie, jobId, refundEntryId } =
      await cancelledAfterGrabWithRefundEntryId();
    await recordCancelShortfall(jobId, refundEntryId);
    // 取消前有人在 Stripe 后台网关外退了 10700，正好覆盖全部差额。
    await workerRouteState.repo!.recordGatewayRefundEvent({
      refundId: "re_external_cancel_full",
      paymentIntentId: "pi_1",
      amount: 10700,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { postGrabCancel: PostGrabCancelData | null };

    expect(data.postGrabCancel).not.toBeNull();
    // 差额全部抵成已退：1300 + 10700；两格之和不变
    expect(data.postGrabCancel!.refundedCents).toBe(12000);
    expect(data.postGrabCancel!.processingCents).toBe(0);
    expect(data.postGrabCancel!.notAutoRefundedCents).toBe(0);
    expect(
      data.postGrabCancel!.refundedCents +
        data.postGrabCancel!.notAutoRefundedCents,
    ).toBe(12000);
  });

  it("Grab 后取消：网关外退款不够抵全部差额，封顶到该行差额，其余仍是不会自动退回（#3187）", async () => {
    const { requesterJobDetail, cookie, jobId, refundEntryId } =
      await cancelledAfterGrabWithRefundEntryId();
    await recordCancelShortfall(jobId, refundEntryId);
    await workerRouteState.repo!.recordGatewayRefundEvent({
      refundId: "re_external_cancel_partial",
      paymentIntentId: "pi_1",
      amount: 5000,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { postGrabCancel: PostGrabCancelData | null };

    expect(data.postGrabCancel).not.toBeNull();
    // 已退 = 平台派发 1300 + 网关外 5000，剩余差额 5700；两格之和不变
    expect(data.postGrabCancel!.refundedCents).toBe(6300);
    expect(data.postGrabCancel!.notAutoRefundedCents).toBe(5700);
    expect(
      data.postGrabCancel!.refundedCents +
        data.postGrabCancel!.notAutoRefundedCents,
    ).toBe(12000);
  });

  it.each(["pending", "requires_action", "failed", "canceled"] as const)(
    "Grab 后取消：网关外退款最新状态是 %s，差额显示与没有网关外退款时一致（#3187）",
    async (status) => {
      const { requesterJobDetail, cookie, jobId, refundEntryId } =
        await cancelledAfterGrabWithRefundEntryId();
      await recordCancelShortfall(jobId, refundEntryId);
      await workerRouteState.repo!.recordGatewayRefundEvent({
        refundId: "re_external_cancel_unsettled",
        paymentIntentId: "pi_1",
        amount: 10700,
        origin: "external",
        status,
        at: new Date("2026-12-18T00:00:00Z"),
      });

      const data = (await requesterJobDetail.loader(
        getDetailLoaderArgs(jobId, { Cookie: cookie }),
      )) as { postGrabCancel: PostGrabCancelData | null };

      expect(data.postGrabCancel).not.toBeNull();
      // 还没退到账：不抵扣，已退只有平台派发的 1300
      expect(data.postGrabCancel!.refundedCents).toBe(1300);
      expect(data.postGrabCancel!.processingCents).toBe(0);
      expect(data.postGrabCancel!.notAutoRefundedCents).toBe(10700);
    },
  );

  it("Grab 后取消有差额记录时查库次数：listExternalGatewayRefundEvents 恰好 1 次、listGatewayRefundEvents 0 次（#3187）", async () => {
    // 造数（含差额与网关外事件）之后才换计数代理，计数只算 loader 的查询
    const { requesterJobDetail, cookie, jobId, refundEntryId } =
      await cancelledAfterGrabWithRefundEntryId();
    await recordCancelShortfall(jobId, refundEntryId);
    await workerRouteState.repo!.recordGatewayRefundEvent({
      refundId: "re_external_cancel_counted",
      paymentIntentId: "pi_1",
      amount: 10700,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });

    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;

    await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    );

    // 与退款卡共用一次按 PI 的查询（#3127），不新增查库
    expect(repoCounted.calls.listExternalGatewayRefundEvents).toBe(1);
    // countingProxy 只记调用过的方法：断言 0 时取 ?? 0。
    expect(repoCounted.calls.listGatewayRefundEvents ?? 0).toBe(0);
  });

  // 开工后放弃提示的网关外退款抵扣（#3187）：抵扣后差额为 0 时提示恢复
  // 「已退回」，仍有剩余差额才保持 partial。
  /** 开工后放弃一张单并返回放弃退款分录，供按 ledgerEntryId 造网关记录。 */
  async function abandonedWithRefundEntry() {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const repo = workerRouteState.repo!;
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    const clock = workerRouteState.clock!;
    clock.advance(
      job.timeWindow.start.getTime() - clock.now().getTime() + 60_000,
    );
    await marketplace.abandon("worker-1", grabbed.id);
    const entry = (await repo.listLedgerEntries())
      .filter(
        (candidate) =>
          candidate.jobId === job.id &&
          candidate.memo === "Refund Secured Amount (Abandonment)",
      )
      .at(-1)!;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { requesterJobDetail, cookie, jobId: job.id, entry };
  }

  /** 给开工后放弃的单造差额记录：派发只退 1000，其余写成差额。 */
  async function recordAbandonShortfall(jobId: string, entryAmount: number) {
    const entry = (
      await workerRouteState.repo!.listLedgerEntries()
    )
      .filter(
        (candidate) =>
          candidate.jobId === jobId &&
          candidate.memo === "Refund Secured Amount (Abandonment)",
      )
      .at(-1)!;
    await workerRouteState.repo!.recordGatewayRefundShortfall({
      ledgerEntryId: entry.id,
      jobId,
      paymentIntentId: "pi_1",
      entryAmount,
      refundedAmount: 1000,
      shortfall: entryAmount - 1000,
    });
  }

  it("开工后放弃：网关外 succeeded 退款抵扣后差额为 0，提示恢复已退回而不是 partial（#3187）", async () => {
    const { requesterJobDetail, cookie, jobId, entry } =
      await abandonedWithRefundEntry();
    await recordAbandonShortfall(jobId, entry.amount);
    // 平台派发只退了 1000，网关外退的正好覆盖其余差额。
    await workerRouteState.repo!.recordGatewayRefundEvent({
      refundId: "re_external_abandon_full",
      paymentIntentId: "pi_1",
      amount: entry.amount - 1000,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { abandonedAfterStart: AbandonedAfterStartData | null };

    expect(data.abandonedAfterStart).not.toBeNull();
    expect(data.abandonedAfterStart!.status).toBe("refunded");
    expect(data.abandonedAfterStart!.refundedCents).toBe(entry.amount);
    expect(data.abandonedAfterStart!.notAutoRefundedCents).toBe(0);
  });

  it("开工后放弃：网关外退款不够抵全部差额，抵扣后仍有剩余，提示保持 partial（#3187）", async () => {
    const { requesterJobDetail, cookie, jobId, entry } =
      await abandonedWithRefundEntry();
    await recordAbandonShortfall(jobId, entry.amount);
    await workerRouteState.repo!.recordGatewayRefundEvent({
      refundId: "re_external_abandon_partial",
      paymentIntentId: "pi_1",
      amount: 3000,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { abandonedAfterStart: AbandonedAfterStartData | null };

    expect(data.abandonedAfterStart).not.toBeNull();
    // 已退 = 平台派发 1000 + 网关外 3000，剩余差额保持 partial
    expect(data.abandonedAfterStart!.status).toBe("partial");
    expect(data.abandonedAfterStart!.refundedCents).toBe(4000);
    expect(data.abandonedAfterStart!.notAutoRefundedCents).toBe(
      entry.amount - 4000,
    );
  });

  it.each(["pending", "requires_action", "failed", "canceled"] as const)(
    "开工后放弃：网关外退款最新状态是 %s，提示与没有网关外退款时一致（#3187）",
    async (status) => {
      const { requesterJobDetail, cookie, jobId, entry } =
        await abandonedWithRefundEntry();
      await recordAbandonShortfall(jobId, entry.amount);
      await workerRouteState.repo!.recordGatewayRefundEvent({
        refundId: "re_external_abandon_unsettled",
        paymentIntentId: "pi_1",
        amount: entry.amount - 1000,
        origin: "external",
        status,
        at: new Date("2026-12-18T00:00:00Z"),
      });

      const data = (await requesterJobDetail.loader(
        getDetailLoaderArgs(jobId, { Cookie: cookie }),
      )) as { abandonedAfterStart: AbandonedAfterStartData | null };

      expect(data.abandonedAfterStart).not.toBeNull();
      // 还没退到账：不抵扣，与现在一致——partial、已退只有平台派发的 1000
      expect(data.abandonedAfterStart!.status).toBe("partial");
      expect(data.abandonedAfterStart!.refundedCents).toBe(1000);
      expect(data.abandonedAfterStart!.notAutoRefundedCents).toBe(
        entry.amount - 1000,
      );
    },
  );

  it("开工后放弃有差额记录时查库次数：listExternalGatewayRefundEvents 恰好 1 次、listGatewayRefundEvents 0 次（#3187）", async () => {
    // 造数（含差额与网关外事件）之后才换计数代理，计数只算 loader 的查询
    const { requesterJobDetail, cookie, jobId, entry } =
      await abandonedWithRefundEntry();
    await recordAbandonShortfall(jobId, entry.amount);
    await workerRouteState.repo!.recordGatewayRefundEvent({
      refundId: "re_external_abandon_counted",
      paymentIntentId: "pi_1",
      amount: entry.amount - 1000,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });

    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;

    await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    );

    // 与退款卡共用一次按 PI 的查询（#3127），不新增查库
    expect(repoCounted.calls.listExternalGatewayRefundEvents).toBe(1);
    // countingProxy 只记调用过的方法：断言 0 时取 ?? 0。
    expect(repoCounted.calls.listGatewayRefundEvents ?? 0).toBe(0);
  });

  /** Grab 后取消一张单并返回退款分录（memo "Refund"）的 id，供按
   *  ledgerEntryId 造网关退款 / 差额记录（#1876）。没 Check-in 就取消：
   *  托管净额 12000 一笔退回（Call-out Fee 为 0 不写分录）。 */
  async function cancelledAfterGrabWithRefundEntryId() {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const cancelled = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }),
    )) as Response;
    expect(cancelled.status).toBe(302);
    const entries = (await workerRouteState.repo!.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id && entry.memo === "Refund",
    );
    expect(entries.map((entry) => entry.amount)).toEqual([12000]);
    return {
      requesterJobDetail,
      cookie,
      jobId: job.id,
      refundEntryId: entries[0]!.id,
    };
  }

  it("Grab 后取消：gateway_refunds 有退款分录的记录后，postGrabCancel 按已退实际金额显示（#1876）", async () => {
    const { requesterJobDetail, cookie, jobId, refundEntryId } =
      await cancelledAfterGrabWithRefundEntryId();
    await workerRouteState.repo!.recordGatewayRefund({
      ledgerEntryId: refundEntryId,
      jobId,
      paymentIntentId: "pi_1",
      amount: 12000,
      reference: "re_1",
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as {
      postGrabCancel: {
        refundCents: number;
        callOutFeeCents: number;
        serviceFeeCents: number;
        paymentFeeCents: number;
        refundedCents: number;
        processingCents: number;
        notAutoRefundedCents: number;
      } | null;
    };

    // 网关退了整笔：已退 12000、处理中 0；Call-out Fee（没 Check-in）
    // 与 Service Fee（Grab 后不退）两行照旧；支付手续费 Grab 后不退，
    // 取账本 PAYMENT_FEE 净额：这张单只有发布时的 Payment Fee 分录 370、
    // 没批准过 Variation，净额就是 370（#3020）。
    expect(data.postGrabCancel).toEqual({
      refundCents: 12000,
      callOutFeeCents: 0,
      serviceFeeCents: 600,
      paymentFeeCents: 370,
      refundedCents: 12000,
      processingCents: 0,
      notAutoRefundedCents: 0,
    });
  });

  it("Grab 后取消：部分退款（shortfall 记差额）已退与终态差额分开下发，不再算处理中（#1876，#2335）", async () => {
    const { requesterJobDetail, cookie, jobId, refundEntryId } =
      await cancelledAfterGrabWithRefundEntryId();
    // 部分退款：网关退了 9000，shortfall 记差额 3000（#1036 的写法）。
    await workerRouteState.repo!.recordGatewayRefund({
      ledgerEntryId: refundEntryId,
      jobId,
      paymentIntentId: "pi_1",
      amount: 9000,
      reference: "re_1",
    });
    await workerRouteState.repo!.recordGatewayRefundShortfall({
      ledgerEntryId: refundEntryId,
      jobId,
      paymentIntentId: "pi_1",
      entryAmount: 12000,
      refundedAmount: 9000,
      shortfall: 3000,
    });

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as {
      postGrabCancel: {
        refundedCents: number;
        processingCents: number;
        notAutoRefundedCents: number;
      } | null;
    };

    // 差额是终止状态：差额进 notAutoRefundedCents、processingCents 归 0
    //（#2335），去掉 notAutoRefundedCents 的累加这条就会红。
    expect(data.postGrabCancel).toEqual({
      refundCents: 12000,
      callOutFeeCents: 0,
      serviceFeeCents: 600,
      // publishMyJob 的付款带 PAYMENT_FEE 分录：支付手续费 370（#3020）。
      paymentFeeCents: 370,
      refundedCents: 9000,
      processingCents: 0,
      notAutoRefundedCents: 3000,
    });
  });

  it("开工后放弃：网关退款全部到账后 abandonedAfterStart.processing 翻回 false（#1876）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const repo = workerRouteState.repo!;
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    const clock = workerRouteState.clock!;
    clock.advance(job.timeWindow.start.getTime() - clock.now().getTime() + 60_000);
    await marketplace.abandon("worker-1", grabbed.id);
    // 网关把放弃退款分录（memo "Refund Secured Amount (Abandonment)"）
    // 退了整笔。
    const entry = (await repo.listLedgerEntries())
      .filter(
        (candidate) =>
          candidate.jobId === job.id &&
          candidate.memo === "Refund Secured Amount (Abandonment)",
      )
      .at(-1)!;
    await repo.recordGatewayRefund({
      ledgerEntryId: entry.id,
      jobId: job.id,
      paymentIntentId: "pi_1",
      amount: entry.amount,
      reference: "re_1",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      abandonedAfterStart: {
        status: "refunded" | "processing" | "partial";
        refundedCents: number;
        notAutoRefundedCents: number;
      } | null;
    };

    // 钱已退完：status 翻回 refunded，页面恢复「已退回」的现有文案。
    expect(data.abandonedAfterStart).toEqual({
      status: "refunded",
      refundedCents: entry.amount,
      notAutoRefundedCents: 0,
    });
  });

  it("Grab 后取消：gateway_refund_parts 某笔 PI 还没退时已退与处理中按 parts 合计拆开（#2121 代理验收补充）", async () => {
    const { requesterJobDetail, cookie, jobId, refundEntryId } =
      await cancelledAfterGrabWithRefundEntryId();
    // 按资金来源拆退只写 parts：原始 PI 退了 10000，Top-up 那笔 2000 还没退
    await recordPart(refundEntryId, jobId, "pi_original", 10000);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as {
      postGrabCancel: {
        refundedCents: number;
        processingCents: number;
        notAutoRefundedCents: number;
      } | null;
    };

    expect(data.postGrabCancel).toEqual({
      refundCents: 12000,
      callOutFeeCents: 0,
      serviceFeeCents: 600,
      paymentFeeCents: 370,
      refundedCents: 10000,
      processingCents: 2000,
      notAutoRefundedCents: 0,
    });
  });

  it("开工后放弃：gateway_refund_parts 合计不足时仍是处理中，退满后翻回 false（#2121 代理验收补充）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const repo = workerRouteState.repo!;
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    const clock = workerRouteState.clock!;
    clock.advance(
      job.timeWindow.start.getTime() - clock.now().getTime() + 60_000,
    );
    await marketplace.abandon("worker-1", grabbed.id);
    const entry = (await repo.listLedgerEntries())
      .filter(
        (candidate) =>
          candidate.jobId === job.id &&
          candidate.memo === "Refund Secured Amount (Abandonment)",
      )
      .at(-1)!;
    expect(entry.amount).toBeGreaterThan(1);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const load = async () =>
      (
        (await requesterJobDetail.loader(
          getDetailLoaderArgs(job.id, { Cookie: cookie }),
        )) as {
          abandonedAfterStart: {
            status: "refunded" | "processing" | "partial";
            refundedCents: number;
            notAutoRefundedCents: number;
          } | null;
        }
      ).abandonedAfterStart;

    // 只退了原始 PI 那一部分：还在处理中（没有差额记录，不算终态，#2335）
    await recordPart(entry.id, job.id, "pi_original", entry.amount - 1);
    expect(await load()).toEqual({
      status: "processing",
      refundedCents: entry.amount - 1,
      notAutoRefundedCents: 0,
    });

    // Top-up 那笔也退了，parts 合计满额：页面恢复「已退回」
    await recordPart(entry.id, job.id, "pi_top_up", 1);
    expect(await load()).toEqual({
      status: "refunded",
      refundedCents: entry.amount,
      notAutoRefundedCents: 0,
    });
  });

  it("开工后放弃：只退了部分（shortfall 记差额）按终态下发已退与差额，不再算处理中（#1876，#2335）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const repo = workerRouteState.repo!;
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    const clock = workerRouteState.clock!;
    clock.advance(
      job.timeWindow.start.getTime() - clock.now().getTime() + 60_000,
    );
    await marketplace.abandon("worker-1", grabbed.id);
    const entry = (await repo.listLedgerEntries())
      .filter(
        (candidate) =>
          candidate.jobId === job.id &&
          candidate.memo === "Refund Secured Amount (Abandonment)",
      )
      .at(-1)!;
    // 网关只退了 1000，shortfall 记下其余差额。
    await repo.recordGatewayRefund({
      ledgerEntryId: entry.id,
      jobId: job.id,
      paymentIntentId: "pi_1",
      amount: 1000,
      reference: "re_1",
    });
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: entry.id,
      jobId: job.id,
      paymentIntentId: "pi_1",
      entryAmount: entry.amount,
      refundedAmount: 1000,
      shortfall: entry.amount - 1000,
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      abandonedAfterStart: {
        status: "refunded" | "processing" | "partial";
        refundedCents: number;
        notAutoRefundedCents: number;
      } | null;
    };

    // 还有差额：不能说「已退回」，但差额是终态——按 partial 下发已退与
    // 差额两个金额，processingCents 归 0（#2335）。
    expect(entry.amount).toBeGreaterThan(1000);
    expect(data.abandonedAfterStart).toEqual({
      status: "partial",
      refundedCents: 1000,
      notAutoRefundedCents: entry.amount - 1000,
    });
  });

  it("降价再取消：Service Fee 退款取最后一条 Refund Service Fee，不是把退款分录加总", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    // 降价到 11000：先退 Service Fee 差额 50（memo 也是 Refund Service Fee）。
    await marketplace.changeJobPrice("requester-1", job.id, 11000);
    await marketplace.cancelJob("requester-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };

    // 取消退的是净额 550（= 11000 的费率重算），不是 50 + 550 的和；
    // 支付手续费降价不重算，照发布时的 370 整笔退（ADR 0033）。
    expect(data.refund).toEqual({
      // 网关退款同样还没派发：应退金额全部显示为处理中（#1875）。
      jobPrice: { refundedCents: 0, processingCents: 11000, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 0, processingCents: 550, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
  });

  it("cancelled：originalAmounts 下发付款记录里的发布价与 Service Fee（#695 拆 4d-4）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.cancelJob("requester-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { originalAmounts: OriginalAmountsData | null };

    // 有付款记录时取它的 price / fee / paymentFee（12000 → 600 → 370），
    // 发布时的金额（#3020：支付手续费一并下发）。
    expect(data.originalAmounts).toEqual({
      jobPriceCents: 12000,
      serviceFeeCents: 600,
      paymentFeeCents: 370,
    });
  });

  it("cancelled：没有付款记录时回落账本，Secured Amount 与 Service Fee（to FEE）各取第一条（#695）", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    // seedMyJob 直接 saveJob：没有付款记录，FEE 分录的 memo 是
    // "Service fee on publish"（回落规则不认），要自己造正确 memo 的分录。
    const job = await seedMyJob(repo);
    const at = new Date("2027-01-01T00:00:00Z");
    await repo.appendLedgerEntry({
      at,
      from: "REQUESTER:requester-1",
      to: `SECURED:${job.id}`,
      amount: 12000,
      jobId: job.id,
      memo: "Secured Amount",
    });
    await repo.appendLedgerEntry({
      at,
      from: "REQUESTER:requester-1",
      to: "FEE",
      amount: 600,
      jobId: job.id,
      memo: "Service Fee",
    });
    const current = await repo.getJob(job.id);
    await repo.updateJob({ ...current!, status: "cancelled" });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { originalAmounts: OriginalAmountsData | null };

    // 回落取到的是正确 memo 的分录，不是 "Service fee on publish" 的 900；
    // 造的分录里没有 Payment Fee（旧快照平台承担），支付手续费按 0（#3020）。
    expect(data.originalAmounts).toEqual({
      jobPriceCents: 12000,
      serviceFeeCents: 600,
      paymentFeeCents: 0,
    });
  });

  it("降价再取消：originalAmounts 仍是发布时的金额，退款区照旧（#695）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.changeJobPrice("requester-1", job.id, 11000);
    await marketplace.cancelJob("requester-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      refund: RefundCardData | null;
      originalAmounts: OriginalAmountsData | null;
    };

    // 改价不改付款记录：显示的仍是发布时的 12000 / 600。
    expect(data.originalAmounts).toEqual({
      jobPriceCents: 12000,
      serviceFeeCents: 600,
      // 降价不改付款记录（也没写 Top-up 的 Payment Fee 分录）：
      // 支付手续费仍是发布时的 370（#3020）。
      paymentFeeCents: 370,
    });
    // 退款区照旧：退的是取消时的净额 11000 / 550，加支付手续费 370（#1875）。
    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 0, processingCents: 11000, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 0, processingCents: 550, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
  });

  it("Grab 前取消的单查库次数：getJobPayment 恰好 1 次（#695 拆 4d-4）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.cancelJob("requester-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;

    await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    );

    expect(repoCounted.calls.getJobPayment).toBe(1);
    // 没有差额记录就不查网关外事件（#3127）：现有查库次数不变
    expect(repoCounted.calls.listExternalGatewayRefundEvents ?? 0).toBe(0);
  });

  it("Grab 后取消的单查库次数：listGatewayRefundOutcomes、listGatewayRefundParts 各恰好 1 次（#1876、#2090）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const cancelled = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }),
    )) as Response;
    expect(cancelled.status).toBe(302);
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { postGrabCancel: unknown };

    // 退款卡的每行都按这一条查询的网关结果对账；条数不随行数或账本增长。
    expect(data.postGrabCancel).not.toBeNull();
    expect(repoCounted.calls.listGatewayRefundOutcomes).toBe(1);
    // 按资金来源拆退的 parts 也只多这一条固定查询（#2090）。
    expect(repoCounted.calls.listGatewayRefundParts).toBe(1);
  });

  it("open / 到点过期 / Grab 后取消的单都不查付款记录（#695 拆 4d-4）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    // 三张单的数据都在换计数代理之前造好：计数只算 loader 的查询。
    const open = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    // 到点过期（没人抢，#1574 的单也有退款卡，但不查付款记录）。
    const expired = await publishMyJob(marketplace);
    await expireByRule(expired);
    // Grab 后取消（postGrabCancel 按账本下发，不需要付款记录）。
    const grabbed = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", grabbed.id);
    const cancelled = (await requesterJobDetail.action(
      formActionArgs(grabbed.id, { intent: "cancel" }, { Cookie: cookie }),
    )) as Response;
    expect(cancelled.status).toBe(302);

    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;

    await requesterJobDetail.loader(
      getDetailLoaderArgs(open.id, { Cookie: cookie }),
    );
    // countingProxy 只记调用过的方法：断言 0 时取 ?? 0。
    expect(repoCounted.calls.getJobPayment ?? 0).toBe(0);

    await requesterJobDetail.loader(
      getDetailLoaderArgs(expired.id, { Cookie: cookie }),
    );
    expect(repoCounted.calls.getJobPayment ?? 0).toBe(0);

    await requesterJobDetail.loader(
      getDetailLoaderArgs(grabbed.id, { Cookie: cookie }),
    );
    expect(repoCounted.calls.getJobPayment ?? 0).toBe(0);
  });

  it("expired：originalAmounts 下发 null（#1574 的过期单不在本票范围）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await expireByRule(job);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { originalAmounts: OriginalAmountsData | null };

    expect(data.originalAmounts).toBeNull();
  });

  /** 把一张 open 的单按真实的过期规则（jobExpiryRule，#391）推到 expired：
   *  过期时按账本净额写 Job 价格、Service Fee、支付手续费三笔退款分录。测试的
   *  Marketplace 不注入 dueRules，所以直接调规则（规则自己不拿 advance
   *  锁，锁在 advanceToNow 里）。 */
  async function expireByRule(job: Job) {
    const current = await workerRouteState.repo!.getJob(job.id);
    expect(current?.status).toBe("open");
    await jobExpiryRule({
      repo: workerRouteState.repo!,
      notifier: new FakeNotifier(),
    })(job.timeWindow.start);
  }

  it("过期（没人抢、到点过期）：refund 下发账本里的 Job 价格与整笔退掉的 Service Fee（#1574）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await expireByRule(job);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      abandonedAfterStart: {
        status: "refunded" | "processing" | "partial";
        refundedCents: number;
        notAutoRefundedCents: number;
      } | null;
      refund: RefundCardData | null;
    };

    expect(data.status).toBe("expired");
    expect(data.abandonedAfterStart).toBeNull();
    // 金额取自账本的退款分录（过期整单退，含 Service Fee）：12000 与 600，
    // 支付手续费退款 370（初始费率，#2967）照三行一起下发（ADR 0033，
    // #2996）。
    const entries = (await workerRouteState.repo!.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id && entry.memo.startsWith("Refund "),
    );
    expect(entries.map((entry) => [entry.memo, entry.amount])).toEqual([
      ["Refund Secured Amount", 12000],
      ["Refund Service Fee", 600],
      ["Refund Payment Fee", 370],
    ]);
    expect(data.refund).toEqual({
      // 还没有网关退款记录（调度没推进）：应退金额全部显示为处理中
      //（#1875）。
      jobPrice: { refundedCents: 0, processingCents: 12000, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 0, processingCents: 600, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
  });

  it("降价后过期：refund 三项都取最后一条退款分录（过期那笔），不是改价的那笔、也不加总（#1574，#2996）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    // 降价到 11000：先退价差 1000、Service Fee 差额 50（memo 与过期退款
    // 相同）；到点过期再退剩下的 11000 与 550。
    await marketplace.changeJobPrice("requester-1", job.id, 11000);
    await expireByRule(job);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      refund: RefundCardData | null;
    };

    expect(data.status).toBe("expired");
    expect(data.refund).toEqual({
      // 网关退款同样还没派发：应退金额全部显示为处理中（#1875）；支付
      // 手续费降价不重算，照发布时的 370 整笔退（ADR 0033）。
      jobPrice: { refundedCents: 0, processingCents: 11000, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 0, processingCents: 550, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
  });

  it("开工前放弃、回到 open、没人再抢而过期：refund 照样下发整单退款（Service Fee 也退，#1574）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    // 开工前放弃：Job 回 open（不退款），之后到点过期按整单退。本单有
    // 一条 withdrawn 的 Assignment，但不是开工后放弃，照样显示退款卡。
    const grabbed = await marketplace.grab("worker-1", job.id);
    await marketplace.abandon("worker-1", grabbed.id);
    await expireByRule(job);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      abandonedAfterStart: {
        status: "refunded" | "processing" | "partial";
        refundedCents: number;
        notAutoRefundedCents: number;
      } | null;
      refund: RefundCardData | null;
    };

    expect(data.status).toBe("expired");
    expect(data.abandonedAfterStart).toBeNull();
    expect(data.refund).toEqual({
      // 还没有网关退款记录（调度没推进）：应退金额全部显示为处理中
      //（#1875）；支付手续费一并退（ADR 0033，#2996）。
      jobPrice: { refundedCents: 0, processingCents: 12000, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 0, processingCents: 600, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
  });

  it("开工后放弃而过期：refund 为 null（Service Fee 不退，只显示重新发布提示，#1574）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    // 时钟拨到开工之后再放弃：Job 直接 expired，退回 Job 价格的分录
    // memo 是 "Refund Secured Amount (Abandonment)"，Service Fee 不退。
    const clock = workerRouteState.clock!;
    clock.advance(job.timeWindow.start.getTime() - clock.now().getTime() + 60_000);
    await marketplace.abandon("worker-1", grabbed.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      abandonedAfterStart: {
        status: "refunded" | "processing" | "partial";
        refundedCents: number;
        notAutoRefundedCents: number;
      } | null;
      refund: unknown;
    };

    expect(data.status).toBe("expired");
    // 托管过钱（publishMyJob）：放弃退回的分录已在账本、网关记录还没有，
    // 处理中为 true（#1876）。
    expect(data.abandonedAfterStart).toEqual({
      status: "processing",
      refundedCents: 0,
      notAutoRefundedCents: 0,
    });
    // ADR 0004：开工后放弃只退 Job 价格，不显示「Job 价格 + Service Fee
    // 两行」的退款卡——那会让人以为 Service Fee 也退了。
    expect(data.refund).toBeNull();
  });

  it("降价后开工再放弃而过期：refund 仍为 null（账本里有降价写的同 memo 退款分录，靠 abandonedAfterStart 挡住，#1574）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    // 降价写的两种退款分录 memo 与过期整单退相同；之后 Worker 抢单、
    // 开工后放弃，Job 过期。
    await marketplace.changeJobPrice("requester-1", job.id, 11000);
    const grabbed = await marketplace.grab("worker-1", job.id);
    const clock = workerRouteState.clock!;
    clock.advance(job.timeWindow.start.getTime() - clock.now().getTime() + 60_000);
    await marketplace.abandon("worker-1", grabbed.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // 账本里确实有 memo 不带后缀的退款分录（降价的价差 1000、Service Fee
    // 差额 50）：只按 memo 找会把它当成过期整单退。
    const entries = (await workerRouteState.repo!.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id && entry.memo.startsWith("Refund "),
    );
    expect(entries.map((entry) => [entry.memo, entry.amount])).toEqual([
      ["Refund Secured Amount", 1000],
      ["Refund Service Fee", 50],
      ["Refund Secured Amount (Abandonment)", 11000],
    ]);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      abandonedAfterStart: {
        status: "refunded" | "processing" | "partial";
        refundedCents: number;
        notAutoRefundedCents: number;
      } | null;
      refund: unknown;
    };

    expect(data.status).toBe("expired");
    expect(data.abandonedAfterStart).toEqual({
      status: "processing",
      refundedCents: 0,
      notAutoRefundedCents: 0,
    });
    // ADR 0004：开工后放弃的单不显示退款卡，哪怕账本里有降价的两笔退款。
    expect(data.refund).toBeNull();
  });

  it("Grab 后取消：loader 状态显示 cancelled、refund 为 null、postGrabCancel 按账本下发（#782、#893）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const cancelled = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }),
    )) as Response;
    expect(cancelled.status).toBe(302);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      refund: unknown;
      postGrabCancel: {
        refundCents: number;
        callOutFeeCents: number;
        serviceFeeCents: number;
      } | null;
      originalAmounts: OriginalAmountsData | null;
    };

    expect(data.status).toBe("cancelled");
    // 不能按 job.price 显示整笔退回：Grab 后 Service Fee 不退（ADR 0004），
    // 按 Grab 前算法算出来的金额是错的，退款区不下发（#782）。
    expect(data.refund).toBeNull();
    // 发布时金额卡（#695）只给 Grab 前取消的单：Grab 后取消不渲染。
    expect(data.originalAmounts).toBeNull();
    // 取消金额卡（#893）：金额全部取自账本——没 Check-in 就取消时
    // Call-out Fee 为 0（账本不写这笔分录），退回整笔托管净额 12000，
    // Service Fee 取账本 FEE 净额 600（发布时收的）。
    expect(data.postGrabCancel).toEqual({
      refundCents: 12000,
      callOutFeeCents: 0,
      serviceFeeCents: 600,
      paymentFeeCents: 370,
      // 网关退款没推进：应退金额全部处理中（#1876）。
      refundedCents: 0,
      processingCents: 12000,
      notAutoRefundedCents: 0,
    });
  });

  it("Check-in 在窗口内带定位后取消：postGrabCancel 的 Call-out Fee 大于 0，退回加 Call-out Fee 等于托管净额（#893）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    // 把时钟推进到时间窗内（2027-01-11T20:30Z）再带定位签到：签到时间
    // 落在 [start, end] 且带定位才拿得到 Call-out Fee（callOutFeeFor），
    // 写法照 worker.assignments.$assignmentId.test.ts 的
    // seedSecuredCheckedInAssignment({ checkInInWindowWithLocation })。
    workerRouteState.clock!.advance(36.25 * 3600_000);
    await marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
      location: {
        lat: -36.8485,
        lng: 174.7633,
        accuracyM: 25,
        capturedAt: workerRouteState.clock!.now(),
      },
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const cancelled = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }),
    )) as Response;
    expect(cancelled.status).toBe(302);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      postGrabCancel: {
        refundCents: number;
        callOutFeeCents: number;
        serviceFeeCents: number;
      } | null;
    };

    // general-repair 的 Call-out Fee 4000（上限 job.price 12000），
    // 余额 8000 退回：退回 + Call-out Fee = 托管净额，Service Fee 600 不退。
    expect(data.postGrabCancel).toEqual({
      refundCents: 8000,
      callOutFeeCents: 4000,
      serviceFeeCents: 600,
      paymentFeeCents: 370,
      // 网关退款没推进：应退金额全部处理中（#1876）。
      refundedCents: 0,
      processingCents: 8000,
      notAutoRefundedCents: 0,
    });
    expect(data.postGrabCancel!.callOutFeeCents).toBeGreaterThan(0);
  });

  it("Abandonment 回 open 后再取消：按 Grab 前处理，refund 照常下发（已放弃的 Assignment 不算，#782）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    // Abandonment 命令在后续子票：直接用存储方法模拟「开始前放弃、Job 回 open」
    // （#629 的存储基础），Assignment 置 withdrawn 并带 abandonedAt。
    const repo = workerRouteState.repo!;
    const abandoned = await repo.transitionAssignmentAndJobWithEntries(
      { ...grabbed, status: "withdrawn", abandonedAt: new Date() },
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
    expect(abandoned).toBeDefined();
    await marketplace.cancelJob("requester-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      refund: RefundCardData | null;
      postGrabCancel: unknown;
    };

    expect(data.status).toBe("cancelled");
    expect(data.refund).not.toBeNull();
    // 还没有网关退款记录：应退金额全部显示为处理中（#1875）。
    expect(data.refund?.jobPrice).toEqual({
      refundedCents: 0,
      processingCents: 12000,
      notAutoRefundedCents: 0,
    });
    // 已放弃的 Assignment 不算「Grab 后取消」：没有取消金额卡（#893）。
    expect(data.postGrabCancel).toBeNull();
  });

  it("免责退出（withdrawAfterRejectedVariation）后：Job 按 cancelled 显示，取消金额卡三项等于账本（#1065，#963）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    // 把时钟推进到时间窗内（2027-01-11T20:30Z）再带定位签到：签到时间
    // 落在 [start, end] 且带定位才拿得到 Call-out Fee（写法同上一条 #893）。
    workerRouteState.clock!.advance(36.25 * 3600_000);
    await marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
      location: {
        lat: -36.8485,
        lng: 174.7633,
        accuracyM: 25,
        capturedAt: workerRouteState.clock!.now(),
      },
    });
    // 免责退出的前提：最后一条 Variation 已被拒（提出再拒绝）。
    await marketplace.proposeVariation("worker-1", grabbed.id, {
      amount: 2500,
      note: { text: "Stairs", lang: "en" },
    });
    await marketplace.rejectVariation("requester-1", grabbed.id);
    const withdrawn = await marketplace.withdrawAfterRejectedVariation(
      "worker-1",
      grabbed.id,
    );
    expect(withdrawn.status).toBe("withdrawn");

    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      postGrabCancel: {
        refundCents: number;
        callOutFeeCents: number;
        serviceFeeCents: number;
        refundedCents: number;
        processingCents: number;
        notAutoRefundedCents: number;
      } | null;
    };

    // #963 起免责退出的 Job 同事务转 cancelled：详情页按已取消显示。
    expect(data.status).toBe("cancelled");
    // 取消金额卡三项逐项对账本：Refund 与 Call-out Fee 按 memo 合计，
    // Service Fee 是 FEE 账户净额（发布时 600；被拒的 Variation 不记账）。
    const ledger = await jobLedger(job.id);
    const refundFromLedger = ledger
      .filter((e) => e.memo === "Refund")
      .reduce((sum, e) => sum + e.amount, 0);
    const callOutFromLedger = ledger
      .filter((e) => e.memo === "Call-out Fee")
      .reduce((sum, e) => sum + e.amount, 0);
    expect(refundFromLedger).toBeGreaterThan(0);
    expect(callOutFromLedger).toBeGreaterThan(0);
    // FEE 净额（to FEE 加、from FEE 减），与 row.serviceFeeCents 同源。
    const jobEntries = (
      await workerRouteState.repo!.listLedgerEntries()
    ).filter((e) => e.jobId === job.id);
    const feeNet =
      jobEntries
        .filter((e) => e.to === "FEE")
        .reduce((sum, e) => sum + e.amount, 0) -
      jobEntries
        .filter((e) => e.from === "FEE")
        .reduce((sum, e) => sum + e.amount, 0);
    expect(feeNet).toBeGreaterThan(0);
    expect(data.postGrabCancel).toEqual({
      refundCents: refundFromLedger,
      callOutFeeCents: callOutFromLedger,
      serviceFeeCents: feeNet,
      // publishMyJob 的付款带 PAYMENT_FEE 分录：支付手续费 370（#3020）。
      paymentFeeCents: 370,
      // 网关退款没推进：应退金额全部处理中（#1876）。
      refundedCents: 0,
      processingCents: refundFromLedger,
      notAutoRefundedCents: 0,
    });
    // 具体金额锚定（general-repair：Call-out Fee 4000，余额 8000 退回）。
    expect(data.postGrabCancel).toEqual({
      refundCents: 8000,
      callOutFeeCents: 4000,
      serviceFeeCents: 600,
      paymentFeeCents: 370,
      refundedCents: 0,
      processingCents: 8000,
      notAutoRefundedCents: 0,
    });

    // 不下发 Worker 的联系方式：整个 loader 数据里没有 worker-1 的电话。
    expect(JSON.stringify(data)).not.toContain("+64210000002");

    // 对免责退出过的 Job 再调 cancelJob：Core 报错，路由按「已不能取消」
    // 409（conflict + intent=cancel），不再产生任何账本写入（#1064 review）。
    const ledgerCountBefore = ledger.length;
    const again = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "cancel", cancelPhase: "cancelled" },
        { Cookie: cookie },
      ),
    )) as { init: ResponseInit; data: { conflict: boolean; intent?: string } };
    expect(again.init.status).toBe(409);
    expect(again.data).toEqual({ conflict: true, intent: "cancel" });
    expect(await jobLedger(job.id)).toHaveLength(ledgerCountBefore);
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
      "cancelled",
    );
  });

  // 降价退款行的 loader 接线（#3702 review）：排除 refundCard 已用的分录
  // id、网关结果查询条件加上「降价分组非空」、开工后放弃而过期的单不误
  // 丢降价组。三条用例分别锁住这几处（纯函数测试覆盖不到路由里的接线）。
  type PriceReductionLine = {
    cents: number;
    refundedCents: number;
    processingCents: number;
    notAutoRefundedCents: number;
    /** #3850：同 PI 上 succeeded 网关外退款对本行的抵扣额。 */
    externalRefundedCents: number;
  };
  type PriceReductionLoaderData = {
    status: string;
    refund: RefundCardData | null;
    priceReductionRefunds: {
      atMs: number;
      atText: string;
      jobPrice: PriceReductionLine | null;
      serviceFee: PriceReductionLine | null;
      totalCents: number;
    }[];
  };

  it("open 单降价一次：恰好一组、金额等于两条分录；派发 succeeded 后两行全额已退（#3702）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    // 12000 → 11000：退价差 1000、Service Fee 差额 600 − 550 = 50。
    await marketplace.changeJobPrice("requester-1", job.id, 11000);
    const entries = await plainRefundEntries(job.id);
    expect(entries.map((entry) => [entry.memo, entry.amount])).toEqual([
      ["Refund Secured Amount", 1000],
      ["Refund Service Fee", 50],
    ]);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const before = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as PriceReductionLoaderData;

    expect(before.status).toBe("open");
    expect(before.refund).toBeNull();
    expect(before.priceReductionRefunds).toHaveLength(1);
    expect(before.priceReductionRefunds[0]).toMatchObject({
      atMs: new Date(entries[0]!.at).getTime(),
      jobPrice: { cents: 1000, refundedCents: 0, processingCents: 1000, notAutoRefundedCents: 0 },
      serviceFee: { cents: 50, refundedCents: 0, processingCents: 50, notAutoRefundedCents: 0 },
      totalCents: 1050,
    });

    // 派发：spy 成 succeeded（fake 上 publish 的 intent 不是 succeeded，
    // 真实替身会拒退；写法同 #2975 那组用例）。
    vi.spyOn(workerRouteState.gateway!, "refund").mockResolvedValue({
      reference: "re_price_drop",
      status: "succeeded",
      createdAt: new Date("2027-01-10T08:01:00Z"),
    });
    await refundDispatchRule({
      repo: workerRouteState.repo!,
      payments: workerRouteState.gateway!,
    })(workerRouteState.clock!.now());

    const after = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as PriceReductionLoaderData;

    // open 单的 refundCard 是 null：网关结果查询必须因降价分组触发，
    // 否则两行一直显示处理中。
    expect(after.priceReductionRefunds).toHaveLength(1);
    expect(after.priceReductionRefunds[0]!.jobPrice).toEqual({
      cents: 1000,
      refundedCents: 1000,
      processingCents: 0,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    });
    expect(after.priceReductionRefunds[0]!.serviceFee).toEqual({
      cents: 50,
      refundedCents: 50,
      processingCents: 0,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    });
  });

  it("降价后再取消：降价仍只有一组、金额是差额，取消写的整单分录不进来；refund 卡等于取消分录（#3702）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.changeJobPrice("requester-1", job.id, 11000);
    await marketplace.cancelJob("requester-1", job.id);
    // 账本里同 memo 的四条：降价 1000 / 50，取消 11000 / 550（FakeClock
    // 不走，两组 at 可能相同——只能靠排除 refundCard 用到的 id 区分）。
    const entries = await plainRefundEntries(job.id);
    expect(entries.map((entry) => [entry.memo, entry.amount])).toEqual([
      ["Refund Secured Amount", 1000],
      ["Refund Service Fee", 50],
      ["Refund Secured Amount", 11000],
      ["Refund Service Fee", 550],
    ]);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as PriceReductionLoaderData;

    expect(data.status).toBe("cancelled");
    expect(data.priceReductionRefunds).toHaveLength(1);
    expect(data.priceReductionRefunds[0]).toMatchObject({
      jobPrice: { cents: 1000, refundedCents: 0, processingCents: 1000, notAutoRefundedCents: 0 },
      serviceFee: { cents: 50, refundedCents: 0, processingCents: 50, notAutoRefundedCents: 0 },
      totalCents: 1050,
    });
    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 0, processingCents: 11000, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 0, processingCents: 550, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
  });

  it("先降价、再 Grab、开工后放弃而过期：降价那组照样列出（#3702）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.changeJobPrice("requester-1", job.id, 11000);
    const grabbed = await marketplace.grab("worker-1", job.id);
    const clock = workerRouteState.clock!;
    clock.advance(job.timeWindow.start.getTime() - clock.now().getTime() + 60_000);
    await marketplace.abandon("worker-1", grabbed.id);
    // 开工后放弃直接 expired，退 Job 价格的分录 memo 带 "(Abandonment)"
    // 后缀，不写同 memo 的整单退款：账本里同 memo 的只有降价那两条。
    const entries = await plainRefundEntries(job.id);
    expect(entries.map((entry) => [entry.memo, entry.amount])).toEqual([
      ["Refund Secured Amount", 1000],
      ["Refund Service Fee", 50],
    ]);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as PriceReductionLoaderData;

    expect(data.status).toBe("expired");
    expect(data.refund).toBeNull();
    // 放弃退的 11000 不冒充降价行，降价那组也不能被丢掉。
    expect(data.priceReductionRefunds).toHaveLength(1);
    expect(data.priceReductionRefunds[0]).toMatchObject({
      jobPrice: { cents: 1000 },
      serviceFee: { cents: 50 },
      totalCents: 1050,
    });
  });

  // 网关外退款对降价退款行的读时抵扣（#3850）：降价退派发失败（差额
  // 记录）后，运营又在 Stripe 后台对同一 PaymentIntent 直接退了这笔，
  // 降价卡要与原退款卡同一口径——succeeded 的网关外退款按行抵扣成
  // 「已在 Stripe 直接退回」，pending 的不抵。
  /** 给降价的两条差价分录各写一条差额记录（分文未退，全成差额）。 */
  async function recordPriceReductionShortfalls(jobId: string) {
    const repo = workerRouteState.repo!;
    for (const entry of await plainRefundEntries(jobId)) {
      await repo.recordGatewayRefundShortfall({
        ledgerEntryId: entry.id,
        jobId,
        paymentIntentId: "pi_1",
        entryAmount: entry.amount,
        refundedAmount: 0,
        shortfall: entry.amount,
      });
    }
  }

  it("降价退款派发失败 + 同 PI 上 succeeded 网关外退款 10.50：两行都抵成已在 Stripe 直接退回，没有不会自动退回（#3850）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    // 12000 → 11000：降价退 1000 + 50，两行合计 10.50。
    await marketplace.changeJobPrice("requester-1", job.id, 11000);
    await recordPriceReductionShortfalls(job.id);
    // 运营在 Stripe 后台对同一 PI 网关外退了 10.50（succeeded）。
    await workerRouteState.repo!.recordGatewayRefundEvent({
      refundId: "re_external_price_reduction_full",
      paymentIntentId: "pi_1",
      amount: 1050,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as PriceReductionLoaderData;

    expect(data.status).toBe("open");
    expect(data.refund).toBeNull();
    expect(data.priceReductionRefunds).toHaveLength(1);
    // 抵扣后两行全额已退（externalRefundedCents 记下网关外抵扣的部分），
    // 「不会自动退回」清零。
    expect(data.priceReductionRefunds[0]!.jobPrice).toEqual({
      cents: 1000,
      refundedCents: 1000,
      processingCents: 0,
      notAutoRefundedCents: 0,
      externalRefundedCents: 1000,
    });
    expect(data.priceReductionRefunds[0]!.serviceFee).toEqual({
      cents: 50,
      refundedCents: 50,
      processingCents: 0,
      notAutoRefundedCents: 0,
      externalRefundedCents: 50,
    });
  });

  it("同 PI 上只有 pending 的网关外退款：降价卡仍显示不会自动退回，没有已在 Stripe 直接退回（#3850）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.changeJobPrice("requester-1", job.id, 11000);
    await recordPriceReductionShortfalls(job.id);
    await workerRouteState.repo!.recordGatewayRefundEvent({
      refundId: "re_external_price_reduction_pending",
      paymentIntentId: "pi_1",
      amount: 1050,
      origin: "external",
      status: "pending",
      at: new Date("2026-12-18T00:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as PriceReductionLoaderData;

    expect(data.priceReductionRefunds).toHaveLength(1);
    // pending 不抵：差额原样保留，没有网关外已退。
    expect(data.priceReductionRefunds[0]!.jobPrice).toMatchObject({
      cents: 1000,
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 1000,
      externalRefundedCents: 0,
    });
    expect(data.priceReductionRefunds[0]!.serviceFee).toMatchObject({
      cents: 50,
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 50,
      externalRefundedCents: 0,
    });
  });

  it("降价与取消都有差额、网关外退款只够补一处：抵给时间在前的降价卡，原退款卡仍有不会自动退回，两卡抵扣合计不超外部金额（#3850）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.changeJobPrice("requester-1", job.id, 11000);
    await marketplace.cancelJob("requester-1", job.id);
    // 同 memo 四条：降价 1000 / 50，取消 11000 / 550（FakeClock 不走，
    // at 相同——排序靠的是「降价在前」的固定行序，不靠 at）。
    const entries = await plainRefundEntries(job.id);
    const repo = workerRouteState.repo!;
    // 两边各写一条差额记录，同一 PI：降价卡缺口 1050，原退款卡缺口 11000。
    for (const entry of entries) {
      await repo.recordGatewayRefundShortfall({
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: "pi_1",
        entryAmount: entry.amount,
        refundedAmount: 0,
        shortfall: entry.amount,
      });
    }
    // 网关外退款 10.50：只够补降价卡一处。若行序反过来（原退款卡在前），
    // 这 1050 会被取消的价格行吃掉，下面的降价卡断言变红。
    await repo.recordGatewayRefundEvent({
      refundId: "re_external_price_reduction_split",
      paymentIntentId: "pi_1",
      amount: 1050,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as PriceReductionLoaderData;

    // 降价卡全额抵掉。
    expect(data.priceReductionRefunds[0]).toMatchObject({
      jobPrice: {
        refundedCents: 1000,
        notAutoRefundedCents: 0,
        externalRefundedCents: 1000,
      },
      serviceFee: {
        refundedCents: 50,
        notAutoRefundedCents: 0,
        externalRefundedCents: 50,
      },
    });
    // 原退款卡一行未抵：价格行仍是「不会自动退回」，卡的网关外抵扣为 0
    //（Service Fee 行同样写了差额记录，也只是保留自己的缺口）。
    expect(data.refund).toEqual({
      jobPrice: {
        refundedCents: 0,
        processingCents: 0,
        notAutoRefundedCents: 11000,
      },
      serviceFee: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 550 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
    // 合计抵扣不超过网关外退款金额（不重复计）。
    expect(
      (data.priceReductionRefunds[0]!.jobPrice?.externalRefundedCents ?? 0) +
        (data.priceReductionRefunds[0]!.serviceFee?.externalRefundedCents ??
          0) +
        (data.refund?.externalRefundedCents ?? 0),
    ).toBe(1050);
  });

  it("降价退款卡也有差额记录时，listExternalGatewayRefundEvents 仍恰好调用 1 次（#3850）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.changeJobPrice("requester-1", job.id, 11000);
    await recordPriceReductionShortfalls(job.id);
    await workerRouteState.repo!.recordGatewayRefundEvent({
      refundId: "re_external_price_reduction_counted",
      paymentIntentId: "pi_1",
      amount: 1050,
      origin: "external",
      status: "succeeded",
      at: new Date("2026-12-18T00:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // 造数（含网关外事件）之后才换计数代理，计数只算 loader 的查询。
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;

    await requesterJobDetail.loader(getDetailLoaderArgs(job.id, { Cookie: cookie }));

    expect(repoCounted.calls.listExternalGatewayRefundEvents).toBe(1);
    // countingProxy 只记调用过的方法：断言 0 时取 ?? 0。
    expect(repoCounted.calls.listGatewayRefundEvents ?? 0).toBe(0);
  });
});

/** 发布（general-repair 跟随全局（#2884），生效 5% + $0，FEE 600）→ Grab → 拨过
 *  No-show 截止（窗口开始 2027-01-11T20:00Z + 默认宽限 30 分钟）并跑
 *  一轮 noShowRule 判定，时钟停在判定时刻 20:30Z：距窗口结束 22:00Z
 *  90 分钟，正好等于重新放出门槛（宽限 30 + 路程 60，#2660 用）。没有
 *  No-show 种子数据，照 marketplace.test.ts「No-show 判定后再签到被拒…
 *  （#2547）」的写法自己造。#2602、#2660 两个 describe 共用。 */
async function noShowJudgedJob(opts: { paymentFeeOff?: boolean } = {}) {
  const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
  // #3582：paymentFeeOff 时在发布前把 general-repair 的支付手续费关掉
  //（写法照 marketplace.test.ts 的 0/0 用例），快照跟着发布时点走。
  if (opts.paymentFeeOff) {
    const generalRepair = await workerRouteState.repo!.getCategory(
      "general-repair",
    );
    await workerRouteState.repo!.saveCategory({
      ...generalRepair!,
      paymentFeeMode: "off",
    });
  }
  const job = await publishMyJob(marketplace);
  const grabbed = await marketplace.grab("worker-1", job.id);
  workerRouteState.clock!.set(new Date("2027-01-11T20:30:00Z"));
  await noShowRule({
    repo: workerRouteState.repo!,
    notifier: new FakeNotifier(),
  })(
    workerRouteState.clock!.now(),
  );
  const judged = await workerRouteState.repo!.getAssignment(grabbed.id);
  expect(judged?.status).toBe("withdrawn");
  expect(judged?.noShowAt).toBeDefined();
  const cookie = await commitLogin(new Request("http://x/"), "requester-1");
  return { requesterJobDetail, commitLogin, marketplace, job, grabbed, cookie };
}

// #2734：No-show 误判申诉成立后，Requester 详情页下发裁定时间与时间线
//（No-show 节点 + 申诉成立节点），完整 No-show 卡置 null、不再查重新
// 放出；dispute 为 null（requesterDisputeView 对 noShow 行返回 none），
// 页面不出现「等待运营裁决」。裁定维持时照旧。裁定走 Core 的
// openNoShowAppeal / resolveNoShowAppeal（与 Operator 页同一命令），
// 写法照 Worker 页 #2729 的 loaderAfterResolve。
describe("/requester/jobs/:jobId：No-show 误判成立（#2734）", () => {
  const T_RESOLVED = new Date("2027-01-12T22:00:00Z"); // 13 Jan 2027, 11:00 am NZDT

  /** 判定后由 Worker 发起申诉、Operator 裁定（verdict）。 */
  async function judgedWithVerdict(
    verdict: "noShowOverturned" | "noShowUpheld",
  ) {
    const { requesterJobDetail, marketplace, job, grabbed, cookie } =
      await noShowJudgedJob();
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().openNoShowAppeal("worker-1", grabbed.id, {
      text: "I was there, check-in kept failing.",
      lang: "en",
    });
    // 裁定走 raw store（与 Worker 页 #2729 同写法）：显式 at，裁定时刻
    // 不依赖时钟；getServerDisputes 与 disputeStore 是同一个单例。
    await workerRouteState.disputeStore!.resolveNoShowAppeal(grabbed.id, {
      verdict,
      operatorId: "operator-1",
      at: T_RESOLVED,
    });
    return { requesterJobDetail, marketplace, job, grabbed, cookie };
  }

  it("误判成立、Job 仍 grabbed：下发裁定时间与两个时间线节点，完整卡置 null，不查重新放出，dispute 为 null、canRate 为 false", async () => {
    const { requesterJobDetail, job, cookie } =
      await judgedWithVerdict("noShowOverturned");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      noShow: { noShowAtText: string } | null;
      noShowOverturnedAtText: string | null;
      noShowTimeline:
        | { label: string; state: string; time?: string }[]
        | null;
      noShowCancelledAtText: string | null;
      noShowReopenedAtText: string | null;
      canReopen: boolean;
      reopen: unknown;
      dispute: { kind: string } | null;
      canRate: boolean;
      workerAvatarSrc: string | null;
    };

    // 裁定时间与两个时间线节点（判定时刻来自 noShowJudgedJob 的时钟
    // 2027-01-11T20:30Z = 12 Jan 2027, 9:30 am NZDT；T_RESOLVED 格式
    // 与 Worker 页 #2729 同串）。
    expect(data.noShowOverturnedAtText).toBe("13 Jan 2027, 11:00 am");
    expect(data.noShowTimeline).toEqual([
      { label: "No-show", state: "failed", time: "12 Jan 2027, 9:30 am" },
      { label: "Appeal upheld", state: "done", time: "13 Jan 2027, 11:00 am" },
    ]);
    // 完整卡数据置 null：时限、退款金额与按钮都不再下发。
    expect(data.noShow).toBeNull();
    expect(data.noShowCancelledAtText).toBeNull();
    expect(data.noShowReopenedAtText).toBeNull();
    // 判定单的门槛本来正好满足（noShowJudgedJob 停在判定时刻）——为
    // false 证明 loader 跳过了 canReopenAfterNoShow / reopenOptions 查询。
    expect(data.canReopen).toBe(false);
    expect(data.reopen).toBeNull();
    // 不因 resolvedAt 被当作资金类结案：dispute 为 null（不渲染「等待
    // 运营裁决」）、评分与自拍窗口照旧关闭（withdrawn 不受 resolvedAt
    // 影响，回归断言）。
    expect(data.dispute).toBeNull();
    expect(data.canRate).toBe(false);
    expect(data.workerAvatarSrc).toBeNull();
  });

  it("裁定维持、Job 仍 grabbed：没有撤销标记与时间线，完整卡照旧下发，dispute 为 null", async () => {
    const { requesterJobDetail, job, cookie } =
      await judgedWithVerdict("noShowUpheld");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      noShow: { noShowAtText: string } | null;
      noShowOverturnedAtText: string | null;
      noShowTimeline: { label: string }[] | null;
      dispute: { kind: string } | null;
      canRate: boolean;
    };

    expect(data.noShowOverturnedAtText).toBeNull();
    expect(data.noShowTimeline).toBeNull();
    // 完整卡照旧：时限、退款金额和按钮都下发。
    expect(data.noShow).not.toBeNull();
    expect(data.noShow?.noShowAtText).toBe("12 Jan 2027, 9:30 am");
    // 维持裁定同样不进资金类视图（noShow 行整体不进，#2734）。
    expect(data.dispute).toBeNull();
    expect(data.canRate).toBe(false);
  });

  it("误判成立、Job 已取消：照样下发撤销标记与时间线，已取消说明不再下发，dispute 为 null", async () => {
    const { requesterJobDetail, marketplace, job, cookie } =
      await judgedWithVerdict("noShowOverturned");
    // 现实时序：自动取消在判定后 2 小时（窗口结束更早，取 22:00Z），
    // 申诉在其后的 7 天窗口内裁定。时钟还在判定时刻，先取消再裁定。
    await marketplace.cancelJob("requester-1", job.id);
    const cancelled = await workerRouteState.repo!.getJob(job.id);
    expect(cancelled?.status).toBe("cancelled");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      noShow: { noShowAtText: string } | null;
      noShowOverturnedAtText: string | null;
      noShowTimeline: { label: string }[] | null;
      noShowCancelledAtText: string | null;
      dispute: { kind: string } | null;
    };

    // Job 已取消：状态签照旧显示 Job 状态（decided 选 A），但卡片仍是
    // 撤销卡——裁定时间与时间线照常下发，已取消说明不再出现。
    expect(data.status).toBe("cancelled");
    expect(data.noShowOverturnedAtText).toBe("13 Jan 2027, 11:00 am");
    expect(data.noShowTimeline).not.toBeNull();
    expect(data.noShow).toBeNull();
    expect(data.noShowCancelledAtText).toBeNull();
    expect(data.dispute).toBeNull();
  });
});

describe("/requester/jobs/:jobId：No-show 后取消（#2602）", () => {
  it("已判 No-show 的 grabbed 单：loader 下发 canCancel true、cancelNoShow true，金额为 SECURED / FEE 净额两笔", async () => {
    const { requesterJobDetail, job, cookie } = await noShowJudgedJob();

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      canCancel: boolean;
      cancelNoShow: boolean;
      cancelCheckedIn: boolean;
      cancelCallOutFeeCents: number | null;
      cancelRefundCents: number | null;
      cancelFeeNetCents: number | null;
      cancelPhase: string | null;
    };

    expect(data.canCancel).toBe(true);
    expect(data.cancelNoShow).toBe(true);
    // Worker 没 Check-in：Call-out Fee 为 0，SECURED 净额整笔退、FEE
    // 净额另退（与 Core 的 cancelNoShowJob 的 refundEntriesForJob 一致）。
    expect(data.cancelCheckedIn).toBe(false);
    expect(data.cancelCallOutFeeCents).toBe(0);
    expect(data.cancelRefundCents).toBe(12000);
    expect(data.cancelFeeNetCents).toBe(600);
    // 确认块带回的阶段：No-show 单的 row.status 是 withdrawn，原样带回，
    // action 与自己比对（一致就不 409）。
    expect(data.cancelPhase).toBe("withdrawn");
  });

  it("不是本人的 No-show 单照旧 404，不下发取消数据", async () => {
    const { requesterJobDetail, commitLogin, job } = await noShowJudgedJob();
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const otherCookie = await commitLogin(
      new Request("http://x/"),
      "requester-2",
    );

    const caught = await catchThrown(() =>
      requesterJobDetail.loader(
        getDetailLoaderArgs(job.id, { Cookie: otherCookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    // 404 不带该单的任何内容。
    expect(JSON.stringify(caught)).not.toContain(job.id);
  });

  it("提交取消：302，Job 变 cancelled，SECURED 与 FEE 全额退；之后 loader 的 postGrabCancel 是 null（#2602）", async () => {
    const { requesterJobDetail, marketplace, job, cookie } =
      await noShowJudgedJob();

    const cancelled = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "cancel", cancelPhase: "withdrawn" },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(cancelled.status).toBe(302);

    // Core 的取消结果：Job cancelled、SECURED 与 FEE 各退一笔（分录的
    // from/to 路由在 Core 的 cancelNoShowJob 测试里已逐字段断言）。
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
      "cancelled",
    );
    expect(await jobLedger(job.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          memo: "Refund Secured Amount",
          amount: 12000,
        }),
        expect.objectContaining({
          memo: "Refund Service Fee",
          amount: 600,
        }),
      ]),
    );

    // 取消后的页面：没有「退款 0」的 Grab 后取消金额卡（postGrabCancel
    // 按 noShowAt 排除）；退款卡换成三行全退（#2603，refundCardAmounts
    // 把 No-show 行视为非当前 Assignment），金额与取消前确认块一致。
    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      postGrabCancel: unknown;
      refund: {
        jobPrice: { refundedCents: number };
        serviceFee: { refundedCents: number };
        paymentFee: { refundedCents: number };
      } | null;
    };
    expect(data.status).toBe("cancelled");
    expect(data.postGrabCancel).toBeNull();
    // 网关还没退（测试里没有退款派发记录）：三行都是处理中，金额各是
    // SECURED / FEE / 支付手续费净额（页面显示 Refund processing 区）。
    expect(data.refund).toEqual({
      jobPrice: {
        refundedCents: 0,
        processingCents: 12000,
        notAutoRefundedCents: 0,
      },
      serviceFee: {
        refundedCents: 0,
        processingCents: 600,
        notAutoRefundedCents: 0,
      },
      paymentFee: {
        refundedCents: 0,
        processingCents: 370,
        notAutoRefundedCents: 0,
      },
      externalRefundedCents: 0,
    });
  });

  it("No-show 卡片合计与账本一致：取消后 SECURED / FEE / PAYMENT_FEE 三笔退款分录合计等于 loader 卡片的退款合计（#3445）", async () => {
    const { requesterJobDetail, job, cookie } = await noShowJudgedJob();

    // 取消前先取卡片数据：页面「退款合计」就是 noShow 三行相加，取消后
    // 账本的退款分录合计要与之相等（同一入口的唯一断言口径，#3445）。
    const before = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      noShow: {
        refundCents: number;
        serviceFeeCents: number;
        paymentFeeCents: number;
      } | null;
    };
    expect(before.noShow).not.toBeNull();
    const cardTotal =
      before.noShow!.refundCents +
      before.noShow!.serviceFeeCents +
      before.noShow!.paymentFeeCents;

    // 确认框带回 cancelPhase 与 cancelPrice（照页面提交的字段）。
    const cancelled = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        {
          intent: "cancel",
          cancelPhase: "withdrawn",
          cancelPrice: "12000",
        },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(cancelled.status).toBe(302);

    // 三笔退款分录逐笔断言（含支付手续费），合计等于卡片合计。
    const refunds = (await jobLedger(job.id)).filter((entry) =>
      entry.memo.startsWith("Refund "),
    );
    expect(refunds).toEqual([
      { memo: "Refund Secured Amount", amount: 12000 },
      { memo: "Refund Service Fee", amount: 600 },
      { memo: "Refund Payment Fee", amount: 370 },
    ]);
    expect(refunds.reduce((sum, entry) => sum + entry.amount, 0)).toBe(
      cardTotal,
    );
  });

  it("已判 No-show 的 grabbed 单：loader 下发 noShow 卡数据（判定时间、自动取消时限、三行退款金额）（#2603、#3366）", async () => {
    const { requesterJobDetail, job, cookie, grabbed } = await noShowJudgedJob();

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      noShow: {
        noShowAtText: string;
        autoCancelAtText: string;
        refundCents: number;
        serviceFeeCents: number;
        paymentFeeCents: number;
      } | null;
    };

    // 判定时间来自 noShowAt（noShowRule 跑的时钟时刻），自动取消时限是
    // min(noShowAt + 2h, timeWindow.end)。判定在 2027-01-11T20:30Z，窗口
    // 结束在 22:00Z：+2h 的 22:30Z 晚于窗口结束，取 22:00Z。支付手续费
    // 净额（#3366：卡片列出 Payment Fee 行）与退款区同口径（netForJob，
    // 上面取消后的 refund 区也是 370）。
    expect(data.noShow).toEqual({
      noShowAtText: expect.any(String),
      autoCancelAtText: expect.any(String),
      refundCents: 12000,
      serviceFeeCents: 600,
      paymentFeeCents: 370,
    });
    const judged = await workerRouteState.repo!.getAssignment(grabbed.id);
    const expectedAutoCancelAt = noShowAutoCancelAt(
      judged!.noShowAt!,
      (await workerRouteState.repo!.getJob(job.id))!,
    );
    expect(data.noShow?.autoCancelAtText).toBe(
      formatDateTime(expectedAutoCancelAt, "en"),
    );
    expect(data.noShow?.noShowAtText).toBe(
      formatDateTime(judged!.noShowAt!, "en"),
    );
  });

  it("没有 No-show 的 grabbed 单：noShow 是 null，不显示卡片（#2603）", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { noShow: unknown };

    expect(data.noShow).toBeNull();
  });

  it("页面过期：打开后单已取消，提交取消返回 409 且没有新分录（#2602）", async () => {
    const { requesterJobDetail, marketplace, job, cookie } =
      await noShowJudgedJob();
    // 打开页面后（另一个请求里）单已被取消：cancelPhase 还是 withdrawn，
    // row.status 变成 cancelled，比对不一致 → 409，无新副作用。
    await marketplace.cancelJob("requester-1", job.id);
    const ledgerCountBefore = (await jobLedger(job.id)).length;

    const stale = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "cancel", cancelPhase: "withdrawn" },
        { Cookie: cookie },
      ),
    )) as { init: ResponseInit; data: { conflict: boolean; intent?: string } };

    expect(stale.init.status).toBe(409);
    expect(stale.data).toEqual({
      conflict: true,
      intent: "cancelStale",
      reason: "phase",
    });
    expect(await jobLedger(job.id)).toHaveLength(ledgerCountBefore);
  });
});

describe("/requester/jobs/:jobId：No-show 取消后的说明（#2684）", () => {
  it("自动取消后：loader 下发 noShowCancelledAtText（判定时间）、noShow 变 null、canReopen false，数据不含工人手机号与名字", async () => {
    const { requesterJobDetail, job, grabbed, cookie } =
      await noShowJudgedJob();
    // seed 里 worker-1 没有名字：给它一个，下面才能断言名字不外泄。
    const workerName = "Tama Ngata";
    await workerRouteState.repo!.updateUserDisplayName("worker-1", workerName);
    // 跑一轮自动取消（#2553）：时刻取 noShowAutoCancelAt（判定后 2 小时
    // 与窗口结束取较早者——本单窗口 22:00Z 结束，取 22:00Z）。
    const judged = await workerRouteState.repo!.getAssignment(grabbed.id);
    const jobRow = (await workerRouteState.repo!.getJob(job.id))!;
    await noShowAutoCancelRule({ repo: workerRouteState.repo! })(
      noShowAutoCancelAt(judged!.noShowAt!, jobRow),
    );
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
      "cancelled",
    );

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      noShow: unknown;
      noShowCancelledAtText: string | null;
      canReopen: boolean;
      workerAvatarSrc: string | null;
    };
    const serialized = JSON.stringify(data);

    // 卡片只剩判定时间：noShow（时限、金额、按钮的数据）变 null，放出
    // 门禁也关闭（Job 已取消，没有放出可言）。
    expect(data.noShow).toBeNull();
    expect(data.canReopen).toBe(false);
    expect(data.noShowCancelledAtText).toBe(
      formatDateTime(judged!.noShowAt!, "en"),
    );
    // 头像在 withdrawn 时不可见（#2510 同口径）。
    expect(data.workerAvatarSrc).toBeNull();
    // 隐私（#2510 同口径）：序列化后的 loader 数据不含工人手机号、名字
    // 与 id，页面无从显示工人身份。
    expect(serialized).not.toContain("+64210000002");
    expect(serialized).not.toContain(workerName);
    expect(serialized).not.toContain("worker-1");
  });

  it("手动取消后：同样下发 noShowCancelledAtText，noShow 变 null、canReopen false", async () => {
    const { requesterJobDetail, job, grabbed, cookie } =
      await noShowJudgedJob();
    const judged = await workerRouteState.repo!.getAssignment(grabbed.id);
    const cancelled = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "cancel", cancelPhase: "withdrawn" },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(cancelled.status).toBe(302);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      noShow: unknown;
      noShowCancelledAtText: string | null;
      canReopen: boolean;
    };

    expect(data.status).toBe("cancelled");
    expect(data.noShow).toBeNull();
    expect(data.canReopen).toBe(false);
    expect(data.noShowCancelledAtText).toBe(
      formatDateTime(judged!.noShowAt!, "en"),
    );
  });

  it("收过支付手续费的单取消后：loader 的 paymentFeeCents 仍 > 0，页面说明写明 Payment Fee 也全退（#3582）", async () => {
    const { requesterJobDetail, job, cookie } = await noShowJudgedJob();
    const { default: RequesterLayout } = await import("./requester");
    const cancelled = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "cancel", cancelPhase: "withdrawn" },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(cancelled.status).toBe(302);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      noShow: unknown;
      noShowCancelledAtText: string | null;
      paymentFeeCents: number;
    };
    expect(data.noShow).toBeNull();
    // 判断依据是收过的手续费毛额（row.paymentFeeCents，#3582）：取消后
    // "Refund Payment Fee" 只冲掉净额（netForJob），毛额不归零。
    expect(data.paymentFeeCents).toBeGreaterThan(0);

    const html = renderDetail(
      requesterJobDetail.default,
      RequesterLayout,
      data,
    );
    expect(html).toContain("Garden tidy-up");
    expect(html).toContain(
      "This job has been cancelled. The job price, Service Fee and Payment Fee will be refunded in full.",
    );
    // 旧键（不含 Payment Fee）不再出现：只提两项会让人以为手续费没退。
    expect(html).not.toContain(
      "This job has been cancelled. The job price and Service Fee will be refunded in full.",
    );
  });

  it("支付手续费为 0/0 的单取消后：loader 的 paymentFeeCents 是 0，页面说明不提支付手续费（#3582）", async () => {
    const { requesterJobDetail, job, cookie } = await noShowJudgedJob({
      paymentFeeOff: true,
    });
    const { default: RequesterLayout } = await import("./requester");
    const cancelled = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "cancel", cancelPhase: "withdrawn" },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(cancelled.status).toBe(302);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      noShow: unknown;
      noShowCancelledAtText: string | null;
      paymentFeeCents: number;
    };
    expect(data.noShow).toBeNull();
    expect(data.paymentFeeCents).toBe(0);

    const html = renderDetail(
      requesterJobDetail.default,
      RequesterLayout,
      data,
    );
    expect(html).toContain("Garden tidy-up");
    expect(html).toContain(
      "This job has been cancelled. The job price and Service Fee will be refunded in full.",
    );
    expect(html).not.toContain(
      "This job has been cancelled. The job price, Service Fee and Payment Fee will be refunded in full.",
    );
  });

  it("工人免责退出（没有 No-show）后取消：noShowCancelledAtText 是 null", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    // 免责退出的前提：时间窗内带定位签到，最后一条 Variation 被拒（写法
    // 同上面的 #1065 / #963 用例）。
    workerRouteState.clock!.advance(36.25 * 3600_000);
    await marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
      location: {
        lat: -36.8485,
        lng: 174.7633,
        accuracyM: 25,
        capturedAt: workerRouteState.clock!.now(),
      },
    });
    await marketplace.proposeVariation("worker-1", grabbed.id, {
      amount: 2500,
      note: { text: "Stairs", lang: "en" },
    });
    await marketplace.rejectVariation("requester-1", grabbed.id);
    await marketplace.withdrawAfterRejectedVariation("worker-1", grabbed.id);

    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      noShowCancelledAtText: string | null;
    };

    // 工人主动退出：Assignment 是 withdrawn 但没有 noShowAt，不显示
    // No-show 说明。
    expect(data.status).toBe("cancelled");
    expect(data.noShowCancelledAtText).toBeNull();
  });

  it("Grab 后普通取消（Assignment 还是 grabbed）：noShowCancelledAtText 是 null", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const cancelled = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }),
    )) as Response;
    expect(cancelled.status).toBe(302);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      noShowCancelledAtText: string | null;
    };

    expect(data.status).toBe("cancelled");
    expect(data.noShowCancelledAtText).toBeNull();
  });

  it("No-show 后重新放出（Job 回 open）：那条 No-show 记录仍是当前 Assignment，noShowCancelledAtText 仍是 null", async () => {
    const { requesterJobDetail, job, grabbed, cookie } =
      await noShowJudgedJob();
    const redirect = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "reopen" }, { Cookie: cookie }),
    )) as Response;
    expect(redirect.status).toBe(302);
    // 放出后还没有新 Grab：withdrawn + noShowAt 那条记录仍是当前
    // Assignment，条件只看 Assignment 就会误显示「已取消」说明。
    const kept = await workerRouteState.repo!.getAssignment(grabbed.id);
    expect(kept?.status).toBe("withdrawn");
    expect(kept?.noShowAt).toBeDefined();

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      status: string;
      noShowCancelledAtText: string | null;
    };

    // 限定 cancelled（#2660：放出后卡片消失）。
    expect(data.status).toBe("open");
    expect(data.noShowCancelledAtText).toBeNull();
  });
});

describe("/requester/jobs/:jobId：No-show 后重新放出（#2660）", () => {
  it("门槛恰好满足：loader 下发 canReopen true；提交 intent=reopen → 302 回详情，单回 open、reopenedAt 有值，No-show 行原样保留、账本不动；重读 loader：canReopen false、卡片数据变 null", async () => {
    const { requesterJobDetail, job, grabbed, cookie } =
      await noShowJudgedJob();
    const ledgerBefore = await jobLedger(job.id);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { canReopen: boolean; noShow: unknown };
    expect(data.canReopen).toBe(true);
    expect(data.noShow).not.toBeNull();

    const redirect = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "reopen" }, { Cookie: cookie }),
    )) as Response;
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);

    const reopened = (await workerRouteState.repo!.getJob(job.id))!;
    expect(reopened.status).toBe("open");
    expect(reopened.reopenedAt).toBeDefined();
    // A1（No-show 行）原样保留：withdrawn + noShowAt 不动，不新建行。
    const kept = await workerRouteState.repo!.getAssignment(grabbed.id);
    expect(kept?.status).toBe("withdrawn");
    expect(kept?.noShowAt).toBeDefined();
    // 重新放出不动账本（ADR 0022：不涉及钱）。
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);

    // 放出后单已不是 grabbed：卡片数据与 canReopen 都不再下发。
    const after = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { canReopen: boolean; noShow: unknown };
    expect(after.canReopen).toBe(false);
    expect(after.noShow).toBeNull();
  });

  it("差 1 分钟过门槛：loader canReopen false、卡片数据还在（卡片显示、不发按钮的口径）；强行提交 intent=reopen → 409 conflict+intent=reopen，单仍是 grabbed、reopenedAt 不存在、账本不动", async () => {
    const { requesterJobDetail, job, grabbed, cookie } =
      await noShowJudgedJob();
    workerRouteState.clock!.set(new Date("2027-01-11T21:01:00Z"));
    const ledgerBefore = await jobLedger(job.id);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { canReopen: boolean; noShow: unknown };
    expect(data.canReopen).toBe(false);
    expect(data.noShow).not.toBeNull();

    const conflict = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "reopen" }, { Cookie: cookie }),
    )) as { init: ResponseInit; data: { conflict: boolean; intent?: string } };
    expect(conflict.init.status).toBe(409);
    expect(conflict.data).toEqual({ conflict: true, intent: "reopen" });

    const stuck = (await workerRouteState.repo!.getJob(job.id))!;
    expect(stuck.status).toBe("grabbed");
    expect(stuck.reopenedAt).toBeUndefined();
    const kept = await workerRouteState.repo!.getAssignment(grabbed.id);
    expect(kept?.status).toBe("withdrawn");
    expect(kept?.noShowAt).toBeDefined();
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });

  // AC2：重新放出只认 Job 的 Requester。Worker / Operator 的 POST 在
  // requireRole 就被 403（页面与 .data 是同一个 action）；别人的单 404。
  it("Worker 提交 intent=reopen（页面与 .data 请求）：403，单、Assignment、账本都不动", async () => {
    const { requesterJobDetail, commitLogin, job, grabbed } =
      await noShowJudgedJob();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const ledgerBefore = await jobLedger(job.id);

    for (const url of [
      `http://x/requester/jobs/${job.id}`,
      `http://x/requester/jobs/${job.id}.data`,
    ]) {
      const caught = await catchThrown(() =>
        requesterJobDetail.action(
          formActionArgs(job.id, { intent: "reopen" }, { Cookie: cookie }, url),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }

    const unchanged = (await workerRouteState.repo!.getJob(job.id))!;
    expect(unchanged.status).toBe("grabbed");
    expect(unchanged.reopenedAt).toBeUndefined();
    expect(await assignmentStatus(grabbed.id)).toBe("withdrawn");
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });

  it.each([
    { id: "operator-1", label: "Operator（财务）" },
    { id: "operator-2", label: "Operator（普通运营）" },
  ])(
    "$label 提交 intent=reopen（页面与 .data 请求）：403，单、Assignment、账本都不动",
    async ({ id }) => {
      const { requesterJobDetail, commitLogin, job, grabbed } =
        await noShowJudgedJob();
      if (id === "operator-2") {
        await workerRouteState.repo!.createUser({
          id: "operator-2",
          phone: "+64210000005",
          role: "operator",
          operatorPermission: "general",
        });
      }
      const cookie = await commitLogin(new Request("http://x/"), id);
      const ledgerBefore = await jobLedger(job.id);

      for (const url of [
        `http://x/requester/jobs/${job.id}`,
        `http://x/requester/jobs/${job.id}.data`,
      ]) {
        const caught = await catchThrown(() =>
          requesterJobDetail.action(
            formActionArgs(
              job.id,
              { intent: "reopen" },
              { Cookie: cookie },
              url,
            ),
          ),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      }

      const unchanged = (await workerRouteState.repo!.getJob(job.id))!;
      expect(unchanged.status).toBe("grabbed");
      expect(unchanged.reopenedAt).toBeUndefined();
      expect(await assignmentStatus(grabbed.id)).toBe("withdrawn");
      expect(await jobLedger(job.id)).toEqual(ledgerBefore);
    },
  );

  it("别人的单（intent=reopen，页面与 .data 请求）：404，单、Assignment、账本都不动", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await marketplace.publishJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      address: {
        street: "12 Main Street",
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: "1060",
      },
    });
    const grabbed = await marketplace.grab("worker-1", theirs.id);
    workerRouteState.clock!.set(new Date("2027-01-11T20:30:00Z"));
    await noShowRule({
      repo: workerRouteState.repo!,
      notifier: new FakeNotifier(),
    })(workerRouteState.clock!.now());
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = await jobLedger(theirs.id);

    for (const url of [
      `http://x/requester/jobs/${theirs.id}`,
      `http://x/requester/jobs/${theirs.id}.data`,
    ]) {
      const caught = await catchThrown(() =>
        requesterJobDetail.action(
          formActionArgs(
            theirs.id,
            { intent: "reopen" },
            { Cookie: cookie },
            url,
          ),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    }

    const unchanged = (await workerRouteState.repo!.getJob(theirs.id))!;
    expect(unchanged.status).toBe("grabbed");
    expect(unchanged.reopenedAt).toBeUndefined();
    expect(await assignmentStatus(grabbed.id)).toBe("withdrawn");
    expect(await jobLedger(theirs.id)).toEqual(ledgerBefore);
  });
});

// 会说的语言（#2814，UAT 第四轮 Q4）：loader 只在有对接 Worker 卡片
// （canMarkWorker 同口径）时查一次资料，下发按 SPOKEN_LANGUAGE_IDS 顺序
// 排好的 id 数组；语言不是身份信息（用户 2026-12-25 在 #2814 确认），
// 下发数据不带 workerId 或名字。没有对接 Worker（未 Grab、重新放出后
// 没人再 Grab）时不查库、值为 null，页面不渲染这一行。
describe("/requester/jobs/:jobId loader：会说的语言（#2814）", () => {
  /** 给 worker-1 的资料夹具补一组会说的语言（写进已有资料，不动其余字段）。 */
  async function seedSpokenLanguages(values: readonly SpokenLanguageId[]) {
    const existing = await workerRouteState.repo!.getWorkerProfile("worker-1");
    if (existing === undefined) throw new Error("worker-1 没有资料夹具");
    await workerRouteState.repo!.saveWorkerProfile({
      ...existing,
      spokenLanguages: [...values],
    });
  }

  it("已被 Grab：下发按 SPOKEN_LANGUAGE_IDS 顺序排好的数组（存储乱序不泄露），不带 workerId", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", job.id);
    // 存储时故意乱序（真实表单按白名单顺序提交，这里验证 loader 不依赖
    // 存储顺序）：读回来必须是 en、zh、ko。
    await seedSpokenLanguages(["zh", "ko", "en"]);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { workerSpokenLanguages: string[]; canMarkWorker: boolean };

    expect(data.canMarkWorker).toBe(true);
    expect(data.workerSpokenLanguages).toEqual(["en", "zh", "ko"]);
    // 页面不下发 Worker 信息（#739 同口径）：workerId 不出现在返回里。
    expect(JSON.stringify(data)).not.toContain("worker-1");
  });

  it("已被 Grab、没填语言：下发空数组", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { workerSpokenLanguages: string[] | null };

    expect(data.workerSpokenLanguages).toEqual([]);
  });

  it("已被 Grab：恰好查一次 getWorkerProfile（查库次数与全表数据量无关）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", job.id);
    await seedSpokenLanguages(["en"]);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;

    await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    );

    expect(repoCounted.calls.getWorkerProfile).toBe(1);
  });

  it("未被 Grab：null，也不查 getWorkerProfile", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await seedSpokenLanguages(["en"]);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { workerSpokenLanguages: unknown; canMarkWorker: boolean };

    expect(data.canMarkWorker).toBe(false);
    expect(data.workerSpokenLanguages).toBeNull();
    // 未调用时计数键不存在（countingProxy 首次调用才建键）。
    expect(repoCounted.calls.getWorkerProfile ?? 0).toBe(0);
  });

  it("重新放出、还没人再 Grab：null，也不查 getWorkerProfile（canMarkWorker 同口径）", async () => {
    const routes = await noShowJudgedJob();
    const redirect = (await routes.requesterJobDetail.action(
      formActionArgs(
        routes.job.id,
        { intent: "reopen" },
        { Cookie: routes.cookie },
      ),
    )) as Response;
    expect(redirect.status).toBe(302);
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;

    const data = (await routes.requesterJobDetail.loader(
      getDetailLoaderArgs(routes.job.id, { Cookie: routes.cookie }),
    )) as { workerSpokenLanguages: unknown; canMarkWorker: boolean };

    expect(data.canMarkWorker).toBe(false);
    expect(data.workerSpokenLanguages).toBeNull();
    expect(repoCounted.calls.getWorkerProfile ?? 0).toBe(0);
  });
});

// 重新放出后的详情页口径（#2687）：工人卡片（收藏 / 拉黑）与 markWorker
// action 换成列表行的 currentAssignmentForRow——重新放出、还没人再 Grab
// （Job open、当前是带 noShowAt 的 A1）时工人卡片隐藏、强行 POST 409；
// 再次 Grab（要用另一个 Worker，A1 已被 #2659 永久拒）后卡片与聊天入口
// 都指向 A2。聊天入口本身不换口径：重新放出后仍指向 A1 的只读历史
//（chatHistoryOnly true），普通单不受影响。
describe("/requester/jobs/:jobId：重新放出后的工人卡片与聊天入口（#2687）", () => {
  /** noShowJudgedJob 之上补一步 intent=reopen：Job 回 open、A1 原样。 */
  async function reopenedNoShowJob() {
    const routes = await noShowJudgedJob();
    const redirect = (await routes.requesterJobDetail.action(
      formActionArgs(routes.job.id, { intent: "reopen" }, { Cookie: routes.cookie }),
    )) as Response;
    expect(redirect.status).toBe(302);
    return routes;
  }

  type Detail = {
    canMarkWorker: boolean;
    workerAvatarSrc: string | null;
    chatHref: string | null;
    chatHistoryOnly: boolean;
    noShowReopenedAtText: string | null;
  };

  it("重新放出、还没人再 Grab：canMarkWorker false（工人卡片隐藏）、头像不下发，聊天入口仍是 A1 的「查看聊天记录」，noShowReopenedAtText 下发判定时间", async () => {
    const { requesterJobDetail, job, grabbed, cookie } =
      await reopenedNoShowJob();

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Detail;

    expect(data.canMarkWorker).toBe(false);
    expect(data.workerAvatarSrc).toBeNull();
    expect(data.chatHref).toBe(`/assignments/${grabbed.id}/chat`);
    expect(data.chatHistoryOnly).toBe(true);
    // 判定时刻 2027-01-11T20:30Z = NZDT 本地 1 月 12 日 9:30 am。
    expect(data.noShowReopenedAtText).toBe("12 Jan 2027, 9:30 am");
    // 不下发 workerId 或工人名字（#739 同口径）。
    expect(JSON.stringify(data)).not.toContain("worker-");
  });

  it("重新放出后没人再 Grab、到点过期（REF-012）：状态签 expired，工人卡片不下发", async () => {
    const { requesterJobDetail, job, cookie } = await reopenedNoShowJob();

    // 过期规则只处理 open 的 Job：重新放出的单到（可能延长后的）窗口
    // 结束仍没人 Grab 就过期（#2556）。A1（withdrawn + noShowAt）原样
    // 留着，但它不该再把详情页拉回「工人已退出」。
    await jobExpiryRule({
      repo: workerRouteState.repo!,
      notifier: new FakeNotifier(),
    })(
      (await workerRouteState.repo!.getJob(job.id))!.timeWindow.end,
    );
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
      "expired",
    );

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Detail & {
      status: string;
      refund: {
        jobPrice: { processingCents: number };
        serviceFee: { processingCents: number };
        paymentFee: { processingCents: number };
      } | null;
    };

    // REF-012：状态取 Job 的 expired，不取回 A1 的 withdrawn。
    expect(data.status).toBe("expired");
    // 工人卡片（收藏 / 拉黑）不显示，头像不下发。
    expect(data.canMarkWorker).toBe(false);
    expect(data.workerAvatarSrc).toBeNull();
    // 整单含 Service Fee 退款已入账：退款卡三行按应退金额下发。
    expect(data.refund).toEqual({
      jobPrice: { refundedCents: 0, processingCents: 12000, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 0, processingCents: 600, notAutoRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      externalRefundedCents: 0,
    });
    // No-show 的重新放出说明卡（#2687）只在 Job 回 open 时下发。
    expect(data.noShowReopenedAtText).toBeNull();
    // 不下发 workerId 或工人名字（#739 同口径）。
    expect(JSON.stringify(data)).not.toContain("worker-");
  });

  it("另一个 Worker（worker-2）再次 Grab（A2）：canMarkWorker true、头像随 A2 下发，聊天入口恢复「聊天」指向 A2，noShowReopenedAtText 变 null", async () => {
    const { requesterJobDetail, commitLogin, marketplace, job, grabbed, cookie } =
      await reopenedNoShowJob();
    // 两个 Worker 都有核验记录、各自不同的 selfieRef：头像换成 A2 的
    // Worker（worker-2）才证明卡片真的指向 A2 而不是旧 A1。
    const store = (workerRouteState.identityStore ??=
      new InMemoryIdentityVerificationStore());
    for (const [workerId, ref] of [
      ["worker-1", "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b"],
      ["worker-2", "0f8fad5b-d9cb-469f-a165-70867728950e"],
    ] as const) {
      const submitted = await store.submit({
        id: `iv-reopen-${workerId}`,
        workerId,
        documentType: "nz_driver_licence",
        expiresOn: "2030-01-01",
        idPhotoRef: ref,
        selfieRef: ref,
        submittedAt: new Date("2027-01-01T00:00:00Z"),
      });
      if (!submitted.ok) throw new Error("seedIdentity: submit failed");
      const reviewed = await store.review(`iv-reopen-${workerId}`, {
        verified: true,
        reviewerId: "operator-general",
        at: new Date("2027-01-02T00:00:00Z"),
        legalNameEnc: LEGAL_NAME_ENC,
        idNumberEnc: ID_NUMBER_ENC,
      });
      if (!reviewed.ok) throw new Error(`seedIdentity: review failed ${reviewed.error}`);
    }
    // A1 已判 No-show：worker-1 被 #2659 永久拒，必须用 worker-2。
    const a2 = await marketplace.grab("worker-2", job.id);
    expect(a2.id).not.toBe(grabbed.id);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Detail;

    expect(data.canMarkWorker).toBe(true);
    expect(data.workerAvatarSrc).toBe(
      "/photos/0f8fad5b-d9cb-469f-a165-70867728950e",
    );
    expect(data.chatHref).toBe(`/assignments/${a2.id}/chat`);
    expect(data.chatHistoryOnly).toBe(false);
    expect(data.noShowReopenedAtText).toBeNull();
    // A1 的 Worker 标记状态不因新 Grab 出现在页面上（workerMark 是
    // requester-1 对 A2 Worker 的标记，未标记即 null）。
    expect(
      (data as Detail & { workerMark: string | null }).workerMark,
    ).toBeNull();
  });

  it("普通单（没有 No-show）：canMarkWorker true、聊天入口「聊天」、noShowReopenedAtText 为 null——不受本票改动影响", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Detail;

    expect(data.canMarkWorker).toBe(true);
    expect(data.workerAvatarSrc).toBeNull();
    expect(data.chatHref).toBe(`/assignments/${grabbed.id}/chat`);
    expect(data.chatHistoryOnly).toBe(false);
    expect(data.noShowReopenedAtText).toBeNull();
  });

  it("放出未 Grab 时强行 POST intent=markWorker：409 conflict，A1 的 Worker 没有被写入标记", async () => {
    const { requesterJobDetail, job, cookie } = await reopenedNoShowJob();

    const conflict = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "markWorker", kind: "favorite" },
        { Cookie: cookie },
      ),
    )) as { init: ResponseInit; data: { conflict: boolean; intent?: string } };

    expect(conflict.init.status).toBe(409);
    expect(conflict.data).toEqual({ conflict: true, intent: "markWorker" });
    // A1 的 Worker（worker-1）没有被标记（旧口径取第一条未 Abandon 的
    // Assignment 时这里会被写上 favorite）。
    expect(
      await workerRouteState.repo!.getRequesterMark("requester-1", "worker-1"),
    ).toBeUndefined();
    expect(
      await workerRouteState.repo!.getRequesterMark("requester-1", "worker-2"),
    ).toBeUndefined();
  });

  it("再次 Grab（A2）后 POST markWorker：标记记在 A2 的 worker-2 名下，A1 的 worker-1 仍无标记", async () => {
    const { requesterJobDetail, marketplace, job, cookie } =
      await reopenedNoShowJob();
    await marketplace.grab("worker-2", job.id);

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "markWorker", kind: "block" },
        { Cookie: cookie },
      ),
    );

    expect((result as Response).status).toBe(302);
    expect(
      await workerRouteState.repo!.getRequesterMark("requester-1", "worker-2"),
    ).toBe("block");
    // A1 的 Worker 不被殃及（旧口径取第一条未 Abandon 的 Assignment 时
    // block 会落在 worker-1 头上）。
    expect(
      await workerRouteState.repo!.getRequesterMark("requester-1", "worker-1"),
    ).toBeUndefined();
  });
});

// No-show 卡片的延长重新放出（#2706）：门槛不满足但延长到 earliestEnd
// （now + 宽限 + 60 分钟）就满足时给提示与结束时间输入框；newEnd 是
// 不可信输入，格式 / 存在性由 parseReopenEnd 挡成 400，越界（早于当前
// 结束时间、超原结束 + 12 小时上限）由 Core 的 ReopenEndInvalidError
// 映射 400——都在调命令之前或 Core 写入之前，Job 不动。
describe("/requester/jobs/:jobId：No-show 后延长重新放出（#2706）", () => {
  /** 判定后把时钟拨到 20:31Z：距结束 22:00Z 剩 89 分钟 < 宽限 30 +
   *  路程 60，门槛不满足；earliestEnd = 22:01Z（本地 1 月 12 日 11:01，NZDT +13），
   *  上限 = 原结束 22:00Z + 12 小时 = 次日 10:00Z（本地 23:00），可以
   *  延长。 */
  async function extendableNoShowJob() {
    const state = await noShowJudgedJob();
    workerRouteState.clock!.set(new Date("2027-01-11T20:31:00Z"));
    return state;
  }

  /** newEnd 被拒（400 / 403 / 404）后的不变式：单、Assignment、账本。 */
  async function expectJobUnchanged(jobId: string, grabbedId: string) {
    const unchanged = (await workerRouteState.repo!.getJob(jobId))!;
    expect(unchanged.status).toBe("grabbed");
    expect(unchanged.reopenedAt).toBeUndefined();
    expect(unchanged.timeWindow.end).toEqual(
      new Date("2027-01-11T22:00:00.000Z"),
    );
    const kept = await workerRouteState.repo!.getAssignment(grabbedId);
    expect(kept?.status).toBe("withdrawn");
    expect(kept?.noShowAt).toBeDefined();
  }

  it("可延长：loader 下发 kind extend 的提示与输入框（min / max / 默认值都是 X 或上限的本地墙钟、已取整到分钟）、canReopen false；提交 newEnd = X → 302 回详情，单回 open、结束时间变成 22:01Z、originalTimeWindowEnd 写原值，Time Window 显示新结束时间", async () => {
    const { requesterJobDetail, job, grabbed, cookie } =
      await extendableNoShowJob();
    const ledgerBefore = await jobLedger(job.id);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      canReopen: boolean;
      reopen: {
        kind: string;
        hint: string;
        inputMin: string;
        inputMax: string;
        inputValue: string;
      } | null;
      timeWindowText: string;
    };
    expect(data.canReopen).toBe(false);
    expect(data.reopen?.kind).toBe("extend");
    expect(data.reopen?.hint).toContain("11:01 am");
    expect(data.reopen?.inputMin).toBe("2027-01-12T11:01");
    expect(data.reopen?.inputMax).toBe("2027-01-12T23:00");
    expect(data.reopen?.inputValue).toBe("2027-01-12T11:01");

    const redirect = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "reopen", newEnd: "2027-01-12T11:01" },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);

    const reopened = (await workerRouteState.repo!.getJob(job.id))!;
    expect(reopened.status).toBe("open");
    expect(reopened.reopenedAt).toBeDefined();
    expect(reopened.timeWindow.end).toEqual(
      new Date("2027-01-11T22:01:00.000Z"),
    );
    expect(reopened.originalTimeWindowEnd).toEqual(
      new Date("2027-01-11T22:00:00.000Z"),
    );
    // No-show 行（A1）原样保留，账本一笔没写。
    const kept = await workerRouteState.repo!.getAssignment(grabbed.id);
    expect(kept?.status).toBe("withdrawn");
    expect(kept?.noShowAt).toBeDefined();
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);

    // 详情页 Time Window 显示新的结束时间（11:01 am，本地 NZDT）。
    const after = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { timeWindowText: string; reopen: unknown };
    expect(after.timeWindowText).toContain("11:01 am");
    // 放出后卡片消失：reopen 不再下发。
    expect(after.reopen).toBeNull();
  });

  it("上限也不够（时钟拨过原结束 + 12 小时 − 89 分钟）：loader 下发 kind impossible、没有输入框字段", async () => {
    const { requesterJobDetail, job, cookie } = await noShowJudgedJob();
    // earliestEnd = now + 90 分钟 > maxEnd（2027-01-12T10:00Z）。
    workerRouteState.clock!.set(new Date("2027-01-12T08:31:00Z"));

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      canReopen: boolean;
      reopen: { kind: string; text: string } | null;
    };
    expect(data.canReopen).toBe(false);
    expect(data.reopen?.kind).toBe("impossible");
    expect(data.reopen?.text).toContain("11:00 pm");
    expect(JSON.stringify(data.reopen)).not.toContain("inputMin");
  });

  it("门槛已满足（时钟停在 20:30Z，剩 90 分钟 = 宽限 30 + 路程 60）：loader 下发 canReopen true、reopen null，不给延长提示与输入框（只留 #2660 的按钮）", async () => {
    const { requesterJobDetail, job, cookie } = await noShowJudgedJob();

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { canReopen: boolean; reopen: unknown };
    expect(data.canReopen).toBe(true);
    expect(data.reopen).toBeNull();
  });

  it("newEnd 早于当前结束时间（Core earlier）→ 400 error=reopenEnd，单、Assignment、账本都不动", async () => {
    const { requesterJobDetail, job, grabbed, cookie } =
      await extendableNoShowJob();
    const ledgerBefore = await jobLedger(job.id);

    const rejected = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "reopen", newEnd: "2027-01-12T10:59" },
        { Cookie: cookie },
      ),
    )) as { init: ResponseInit; data: { error?: string } };
    expect(rejected.init.status).toBe(400);
    expect(rejected.data).toEqual({ error: "reopenEnd" });

    await expectJobUnchanged(job.id, grabbed.id);
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });

  it("newEnd 超上限 1 分钟（本地 2027-01-12T23:01 = 10:01Z > maxEnd 10:00Z，Core tooLate）→ 400 error=reopenEndTooLate 带 maxEndText（#2816 X11），单、Assignment、账本都不动", async () => {
    const { requesterJobDetail, job, grabbed, cookie } =
      await extendableNoShowJob();
    const ledgerBefore = await jobLedger(job.id);

    const rejected = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "reopen", newEnd: "2027-01-12T23:01" },
        { Cookie: cookie },
      ),
    )) as { init: ResponseInit; data: { error?: string; maxEndText?: string } };
    expect(rejected.init.status).toBe(400);
    // maxEnd（原结束 22:00Z + 12 小时 = 2027-01-12T10:00Z）按阅读者语言
    //（默认 en cookie）格式化：奥克兰 12 Jan 23:00 NZDT +13。
    expect(rejected.data).toEqual({
      error: "reopenEndTooLate",
      maxEndText: "12 Jan 2027, 11:00 pm",
    });

    await expectJobUnchanged(job.id, grabbed.id);
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });

  it("newEnd 超上限（zh-CN 阅读者）：maxEndText 按中文格式化，仍是 400 reopenEndTooLate（#2816 X11）", async () => {
    const { requesterJobDetail, job, grabbed, cookie } =
      await extendableNoShowJob();
    const zhCookie = await serializeLangCookie("zh-CN");

    const rejected = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "reopen", newEnd: "2027-01-12T23:01" },
        { Cookie: `${cookie}; ${zhCookie}` },
      ),
    )) as { init: ResponseInit; data: { error?: string; maxEndText?: string } };
    expect(rejected.init.status).toBe(400);
    expect(rejected.data).toEqual({
      error: "reopenEndTooLate",
      maxEndText: "2027年1月12日 23:00",
    });
    await expectJobUnchanged(job.id, grabbed.id);
  });

  it.each([
    { label: "日历上不存在的日期 2027-02-30", value: "2027-02-30T10:00" },
    { label: "夏令时拨快跳过的时刻 2027-09-26T02:30", value: "2027-09-26T02:30" },
    { label: "带秒的时刻", value: "2027-01-12T11:01:30" },
    { label: "全角数字", value: "２０２７-01-11T11:01" },
  ])("newEnd $label → 400，单不动", async ({ value }) => {
    const { requesterJobDetail, job, grabbed, cookie } =
      await extendableNoShowJob();
    const rejected = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "reopen", newEnd: value },
        { Cookie: cookie },
      ),
    )) as { init: ResponseInit };
    expect(rejected.init.status).toBe(400);
    await expectJobUnchanged(job.id, grabbed.id);
  });

  // 恶意输入类别照 app/test/malicious-inputs.ts：每类取一条，断言 400
  // 且 Job 不动（parseReopenEnd 返回 null 的路径）。
  it.each([
    { label: "控制字符", value: controlChars[0]!.value },
    { label: "反斜杠和斜杠组合", value: slashBackslash[0]!.value },
    { label: "协议和 @ 形式", value: protocolAndAt[0]!.value },
    { label: "非 ASCII 近形字符", value: nonAsciiLookalikes[0]!.value },
    ...emptyAndLong.map((c) => ({ label: `空串 / 超长：${c.label}`, value: c.value })),
  ])("newEnd 恶意输入（$label）→ 400，单不动", async ({ value }) => {
    const { requesterJobDetail, job, grabbed, cookie } =
      await extendableNoShowJob();
    const rejected = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "reopen", newEnd: value },
        { Cookie: cookie },
      ),
    )) as { init: ResponseInit };
    expect(rejected.init.status).toBe(400);
    await expectJobUnchanged(job.id, grabbed.id);
  });

  it("newEnd 非字符串：File → 400；重复键（多值字段）→ 400，单都不动", async () => {
    const { requesterJobDetail, job, grabbed, cookie } =
      await extendableNoShowJob();
    const ledgerBefore = await jobLedger(job.id);

    const filePosted = (await requesterJobDetail.action(
      rawFormActionArgs(job.id, (form) => {
        form.append("intent", "reopen");
        form.append(
          "newEnd",
          new File(["evil"], "evil.txt", { type: "text/plain" }),
        );
      }, { Cookie: cookie }),
    )) as { init: ResponseInit };
    expect(filePosted.init.status).toBe(400);

    const duplicated = (await requesterJobDetail.action(
      rawFormActionArgs(job.id, (form) => {
        form.append("intent", "reopen");
        form.append("newEnd", "2027-01-12T11:01");
        form.append("newEnd", "2027-01-12T11:02");
      }, { Cookie: cookie }),
    )) as { init: ResponseInit };
    expect(duplicated.init.status).toBe(400);

    await expectJobUnchanged(job.id, grabbed.id);
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });

  it("没有 newEnd 字段时按不延长处理（#2660 口径）：门槛不满足 → 409 conflict，单不动", async () => {
    const { requesterJobDetail, job, grabbed, cookie } =
      await extendableNoShowJob();

    const conflict = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "reopen" }, { Cookie: cookie }),
    )) as { init: ResponseInit; data: { conflict: boolean; intent?: string } };
    expect(conflict.init.status).toBe(409);
    expect(conflict.data).toEqual({ conflict: true, intent: "reopen" });
    await expectJobUnchanged(job.id, grabbed.id);
  });

  it("门槛已满足时带 newEnd 也按延长处理：newEnd = 上限（本地 2027-01-12T23:00）→ 302，结束时间变成上限", async () => {
    const { requesterJobDetail, job, cookie } = await noShowJudgedJob();

    const redirect = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "reopen", newEnd: "2027-01-12T23:00" },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(redirect.status).toBe(302);
    const reopened = (await workerRouteState.repo!.getJob(job.id))!;
    expect(reopened.status).toBe("open");
    expect(reopened.timeWindow.end).toEqual(
      new Date("2027-01-12T10:00:00.000Z"),
    );
  });

  // 门禁沿用 #2660：只认 Job 的 Requester。带 newEnd 的 POST 在
  // requireRole 就被 403（页面与 .data 是同一个 action）；别人的单 404。
  it("Worker 带 newEnd 提交（页面与 .data 请求）：403，单、Assignment、账本都不动", async () => {
    const { requesterJobDetail, commitLogin, job, grabbed } =
      await noShowJudgedJob();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const ledgerBefore = await jobLedger(job.id);

    for (const url of [
      `http://x/requester/jobs/${job.id}`,
      `http://x/requester/jobs/${job.id}.data`,
    ]) {
      const caught = await catchThrown(() =>
        requesterJobDetail.action(
          formActionArgs(
            job.id,
            { intent: "reopen", newEnd: "2027-01-12T11:01" },
            { Cookie: cookie },
            url,
          ),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }

    await expectJobUnchanged(job.id, grabbed.id);
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });

  it.each([
    { id: "operator-1", label: "Operator（财务）" },
    { id: "operator-2", label: "Operator（普通运营）" },
  ])(
    "$label 带 newEnd 提交（页面与 .data 请求）：403，单、Assignment、账本都不动",
    async ({ id }) => {
      const { requesterJobDetail, commitLogin, job, grabbed } =
        await noShowJudgedJob();
      if (id === "operator-2") {
        await workerRouteState.repo!.createUser({
          id: "operator-2",
          phone: "+64210000005",
          role: "operator",
          operatorPermission: "general",
        });
      }
      const cookie = await commitLogin(new Request("http://x/"), id);
      const ledgerBefore = await jobLedger(job.id);

      for (const url of [
        `http://x/requester/jobs/${job.id}`,
        `http://x/requester/jobs/${job.id}.data`,
      ]) {
        const caught = await catchThrown(() =>
          requesterJobDetail.action(
            formActionArgs(
              job.id,
              { intent: "reopen", newEnd: "2027-01-12T11:01" },
              { Cookie: cookie },
              url,
            ),
          ),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      }

      await expectJobUnchanged(job.id, grabbed.id);
      expect(await jobLedger(job.id)).toEqual(ledgerBefore);
    },
  );

  it("别人的单带 newEnd 提交（页面与 .data 请求）：404，单、Assignment、账本都不动", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await marketplace.publishJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      address: {
        street: "12 Main Street",
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: "1060",
      },
    });
    const grabbed = await marketplace.grab("worker-1", theirs.id);
    workerRouteState.clock!.set(new Date("2027-01-11T20:30:00Z"));
    await noShowRule({
      repo: workerRouteState.repo!,
      notifier: new FakeNotifier(),
    })(workerRouteState.clock!.now());
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = await jobLedger(theirs.id);

    for (const url of [
      `http://x/requester/jobs/${theirs.id}`,
      `http://x/requester/jobs/${theirs.id}.data`,
    ]) {
      const caught = await catchThrown(() =>
        requesterJobDetail.action(
          formActionArgs(
            theirs.id,
            { intent: "reopen", newEnd: "2027-01-12T11:01" },
            { Cookie: cookie },
            url,
          ),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    }

    await expectJobUnchanged(theirs.id, grabbed.id);
    expect(await jobLedger(theirs.id)).toEqual(ledgerBefore);
  });
});

/** 需要把真实时钟钉住的 describe 用的时刻（#3859 同类隐患）：早于夹具
 * FakeClock 的 2027-01-10，即这些用例编写时的真实时钟所处的区间。 */
const REAL_NOW_PIN = new Date("2027-01-01T00:00:00Z");

describe("/requester/jobs/:jobId loader：Variation 展示数据（#602）", () => {
  // loader / action 判 Variation 过期、质保期是否结束用真实时钟（new Date()），
  // 造数走夹具 FakeClock（2027-01-10 起）：真实日期一晚于夹具时刻，
  // Variation 就算过期、质保期就算结束。钉在 REAL_NOW_PIN（只伪造 Date）。
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(REAL_NOW_PIN);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** loader 下发的 Variation 展示字段（#602；#809 拆 3/3 补英文版本）。 */
  type VariationLoaderData = {
    variation: {
      amount: number;
      noteText: string;
      noteLang: string;
      noteEn?: string;
      translatedNote?: string;
      status: string;
    } | null;
    variationIndex: number | null;
    variationActionable: boolean;
    pendingVariationFeeCents: number | null;
    pendingVariationPaymentFeeCents: number | null;
    approvedVariationCents: number;
    variationServiceFeeCents: number;
    variationPaymentFeeCents: number;
    publishServiceFeeCents: number;
    serviceFeeCents: number;
  };

  /**
   * 发布过的单（账本里有发布时的 Service Fee 600）推进到有待批准
   * Variation：worker-1 抢单、签到（带定位）后提出追加 NZ$25。区别于
   * #601 的 seedPendingVariation（seedOpenJob 不写发布费分录）：本组
   * 用例要断言发布时的 Service Fee 与追加部分分开。
   */
  async function seedPendingVariationOnPublishedJob(marketplace: Marketplace) {
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    const checkedIn = await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      }),
    );
    const proposed = await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 2500,
      note: { text: "Stairs", lang: "en" },
    });
    return { job, assignment: proposed };
  }

  /**
   * #809 拆 3/3：原文非英文、带英文版本的待批准 Variation（worker-1
   * 抢单、签到后提出）。走发布路径建单，与上面的种子同构。
   */
  async function seedPendingVariationWithNoteEn(marketplace: Marketplace) {
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    const checkedIn = await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      }),
    );
    const proposed = await marketplace.proposeVariation(
      "worker-1",
      checkedIn.id,
      {
        amount: 2500,
        note: { text: "需要额外搬运楼梯上的家具", lang: "zh-CN" },
        noteEn: "Extra furniture carry up the stairs",
      },
    );
    return { job, assignment: proposed };
  }

  it("待批准：下发最后一条（金额 / 说明 / 状态），可回应，追加 Service Fee 只收比例部分", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedPendingVariationOnPublishedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as VariationLoaderData;

    expect(data.variation).toEqual({
      amount: 2500,
      noteText: "Stairs",
      noteLang: "en",
      status: "pending",
    });
    // 第一条：序号 0，批准 / 拒绝表单带回给 action 比对（#602 验收）。
    expect(data.variationIndex).toBe(0);
    expect(data.variationActionable).toBe(true);
    // general-repair 快照 500bps + 固定 30：追加 2500 的 Service Fee 只收
    // 比例部分 125（#18 的决定）。
    expect(data.pendingVariationFeeCents).toBe(125);
    // 支付手续费（#2994，ADR 0033 §6）：基数是追加金额 + 追加 Service
    // Fee（2625），比例与固定额都收（与 Variation Service Fee 只收比例
    // 的口径不同）。默认排期 270/30：2625 × 2.7% = 70.875 → 71，加固定
    // 30 得 101——批准后建 PaymentIntent 就是这个数的三项合计。
    expect(data.pendingVariationPaymentFeeCents).toBe(101);
    // 还没有已批准的：四个汇总字段都是 0 / 发布净额。
    expect(data.approvedVariationCents).toBe(0);
    expect(data.variationServiceFeeCents).toBe(0);
    expect(data.publishServiceFeeCents).toBe(600);
    expect(data.serviceFeeCents).toBe(600);
  });

  it("待批准：发布快照没有 paymentFeeRate（旧单）时支付手续费为 null，追加 Service Fee 照算", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    // ADR 0033 §5 的旧 Job：发布快照没有 paymentFeeRate 键（种子时从
    // snapshotOf 的快照里删掉），批准路径 paymentFeeFor 按 0 收。
    const snapshot = snapshotOf(
      PRESET_CATEGORIES.find((category) => category.id === "general-repair")!,
    );
    delete snapshot.paymentFeeRate;
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!, snapshot);
    const grabbed = await marketplace.grab("worker-1", job.id);
    const checkedIn = await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      }),
    );
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 2500,
      note: { text: "Stairs", lang: "en" },
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as VariationLoaderData;

    // 追加 Service Fee 照算（快照有 serviceFeeRate）；支付手续费没有
    // 费率键，loader 下发 null（卡片不显示这一行、合计为两项）。
    expect(data.pendingVariationFeeCents).toBe(125);
    expect(data.pendingVariationPaymentFeeCents).toBeNull();
  });

  it("待批准（原文非英文、带 noteEn）：下发英文版本；en 阅读者不翻原文（#809 拆 3/3）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedPendingVariationWithNoteEn(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as VariationLoaderData;

    // 英文版本与原文（含语言）下发；en 阅读者不翻原文：提出时缓存的
    // 译文基本等于 noteEn，展开后英文会出现两遍（#809 拆 3/3 代拍板）。
    expect(data.variation).toEqual({
      amount: 2500,
      noteText: "需要额外搬运楼梯上的家具",
      noteLang: "zh-CN",
      noteEn: "Extra furniture carry up the stairs",
      status: "pending",
    });
    expect(data.variation!.translatedNote).toBeUndefined();
  });

  it("待批准（带 noteEn）：zh-CN 阅读者与原文同语言，translatedNote 为空（#809 拆 3/3）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedPendingVariationWithNoteEn(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, {
        Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
      }),
    )) as VariationLoaderData;

    // 原文就是阅读者语言：同语言不调翻译，译文自然为空。
    expect(data.variation!.noteEn).toBe("Extra furniture carry up the stairs");
    expect(data.variation!.translatedNote).toBeUndefined();
  });

  it("待批准（原文英文、无 noteEn）：zh-CN 阅读者拿到原文译文，不下发 noteEn（#809 拆 3/3）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedPendingVariationOnPublishedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, {
        Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
      }),
    )) as VariationLoaderData;

    // 没有 noteEn 的 Variation（原文英文 / 旧数据）照旧：原文加按
    // 阅读者语言的译文，没有英文版本键。
    expect(data.variation).toEqual({
      amount: 2500,
      noteText: "Stairs",
      noteLang: "en",
      translatedNote: "[zh-CN] Stairs",
      status: "pending",
    });
    expect(data.variation!.noteEn).toBeUndefined();
  });

  it("批准后：publishServiceFeeCents 不变，追加金额与追加 Service Fee 分开下发（ADR 0004）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedPendingVariationOnPublishedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "approveVariation" }, { Cookie: cookie }),
    );

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as VariationLoaderData;

    expect(data.variation).toEqual({
      amount: 2500,
      noteText: "Stairs",
      noteLang: "en",
      status: "approved",
    });
    expect(data.variationActionable).toBe(false);
    expect(data.pendingVariationFeeCents).toBeNull();
    // 追加金额与追加 Service Fee 各自下发；发布时的 Service Fee 不把
    // 追加部分算进去（直接用 row.serviceFeeCents 会得 755，两笔混成
    // 一个数违反 ADR 0004）。
    expect(data.approvedVariationCents).toBe(2500);
    expect(data.variationServiceFeeCents).toBe(125);
    expect(data.publishServiceFeeCents).toBe(600);
    expect(data.serviceFeeCents).toBe(725);
  });

  it("拒绝后：下发 rejected，被拒的不计入追加金额与追加 Service Fee", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedPendingVariationOnPublishedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "rejectVariation" }, { Cookie: cookie }),
    );

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as VariationLoaderData;

    expect(data.variation).toEqual({
      amount: 2500,
      noteText: "Stairs",
      noteLang: "en",
      status: "rejected",
    });
    expect(data.variationActionable).toBe(false);
    expect(data.pendingVariationFeeCents).toBeNull();
    expect(data.approvedVariationCents).toBe(0);
    expect(data.variationServiceFeeCents).toBe(0);
    expect(data.publishServiceFeeCents).toBe(600);
  });

  it("追加金额需要取整时与 Core 记账同一口径（2510 × 5% = 125.5 → 126）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      }),
    );
    await marketplace.proposeVariation("worker-1", grabbed.id, {
      amount: 2510,
      note: { text: "Stairs", lang: "en" },
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as VariationLoaderData;
    expect(data.pendingVariationFeeCents).toBe(126);

    // 批准后账本里的追加 Service Fee 与页面批准前显示的一致。
    await marketplace.approveVariation("requester-1", grabbed.id);
    const after = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as VariationLoaderData;
    expect(after.variationServiceFeeCents).toBe(126);
    expect(after.publishServiceFeeCents).toBe(600);
  });

  it("已批准 30 元 Variation：支付手续费取账本已收（115），价格区合计 + 小计 = 已收款 162.35（#3012）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      }),
    );
    await marketplace.proposeVariation("worker-1", grabbed.id, {
      amount: 3000,
      note: { text: "Stairs", lang: "en" },
    });
    await marketplace.approveVariation("requester-1", grabbed.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as VariationLoaderData & {
      jobPriceCents: number;
      paymentFeeCents: number;
    };

    // 追加 3000：追加 Service Fee 150（5%，只收比例）；支付手续费按
    // 账本已收（批准路径记的分录，不按当前费率重算）：(3000 + 150) ×
    // 2.7% = 85.05 → 85，加固定 30 分 = 115。
    expect(data.approvedVariationCents).toBe(3000);
    expect(data.variationServiceFeeCents).toBe(150);
    expect(data.variationPaymentFeeCents).toBe(115);
    // 价格区合计是发布口径（12000 + 600 + 首付款支付手续费 370 =
    // 12970，追加 Service Fee 不混进价格区）；加上各 Variation 小计
    // 3265 = 16235，等于运营资金流水「已收款」（首次 + Variation
    // Top-up 两笔实付之和）。
    expect(
      data.jobPriceCents + data.publishServiceFeeCents + data.paymentFeeCents,
    ).toBe(12_970);
    expect(
      data.jobPriceCents +
        data.publishServiceFeeCents +
        data.paymentFeeCents +
        data.approvedVariationCents +
        data.variationServiceFeeCents +
        data.variationPaymentFeeCents,
    ).toBe(16_235);
  });

  it("两笔不同金额的已批准 Variation：支付手续费按每笔实收之和（115 + 172），不按合计金额重套费率（#3012）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      }),
    );
    for (const amount of [3000, 5000]) {
      await marketplace.proposeVariation("worker-1", grabbed.id, {
        amount,
        note: { text: "Stairs", lang: "en" },
      });
      await marketplace.approveVariation("requester-1", grabbed.id);
    }
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as VariationLoaderData;

    // 每笔 Top-up 单独收（D3）：30 元 → 115，50 元 → (5000 + 250) × 2.7%
    // = 141.75 → 142 + 30 = 172；合计 287。按合计 8400 重套费率会得到
    // 257（固定 30 分只算一次），与实际扣款不符。
    expect(data.approvedVariationCents).toBe(8000);
    expect(data.variationServiceFeeCents).toBe(400);
    expect(data.variationPaymentFeeCents).toBe(287);
  });

  it("旧快照没有 paymentFeeRate（平台承担）的单：批准后支付手续费为 0（无分录），小计两项（#3012）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const snapshot = snapshotOf(
      PRESET_CATEGORIES.find((category) => category.id === "general-repair")!,
    );
    delete snapshot.paymentFeeRate;
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!, snapshot);
    const grabbed = await marketplace.grab("worker-1", job.id);
    await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      }),
    );
    await marketplace.proposeVariation("worker-1", grabbed.id, {
      amount: 2500,
      note: { text: "Stairs", lang: "en" },
    });
    // 批准时 paymentFee 为 0、账本不写支付手续费分录：求和为 0，页面
    // 不显示这一行；小计照常显示（= 追加金额 + 追加 Service Fee）。
    await marketplace.approveVariation("requester-1", grabbed.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as VariationLoaderData;

    expect(data.variationPaymentFeeCents).toBe(0);
    expect(data.approvedVariationCents).toBe(2500);
    expect(data.variationServiceFeeCents).toBe(125);
  });

  it("两个 Assignment 各批过一笔 Variation（A1 开始前放弃后重 Grab）：三项只算当前 Assignment，小计 = 该笔实付（#3014）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    // 同一个签到窗口里走完两轮（atCheckInOpen 退出会把钟拨回，advance
    // 必须在回调里）：A1 = worker-1 批准 30 元后仍在开始前放弃——Job 回
    // open、A1 的三项由放弃退款分录退回（#3048）；A2 = worker-2 重新 Grab、批准 50 元。两笔批准之间
    // advance(1000)：分录 at 与 respondedAt 是同一个 now，隔不开就归属
    // 不到当前 Assignment。
    await atCheckInOpen(workerRouteState.clock!, job, async () => {
      const first = await marketplace.grab("worker-1", job.id);
      await marketplace.checkIn("worker-1", first.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      });
      await marketplace.proposeVariation("worker-1", first.id, {
        amount: 3000,
        note: { text: "Stairs", lang: "en" },
      });
      await marketplace.approveVariation("requester-1", first.id);
      await marketplace.abandon("worker-1", first.id);
      workerRouteState.clock!.advance(1000);
      const second = await marketplace.grab("worker-2", job.id);
      await marketplace.checkIn("worker-2", second.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      });
      await marketplace.proposeVariation("worker-2", second.id, {
        amount: 5000,
        note: { text: "Sanding", lang: "en" },
      });
      await marketplace.approveVariation("requester-1", second.id);
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as VariationLoaderData;

    // 三项都出自 A2 那笔 50 元 Variation：追加 5000、追加 Service Fee
    // 250（5%）、支付手续费 (5000 + 250) × 2.7% = 141.75 → 142 + 固定
    // 30 = 172；小计 5422 = A2 Top-up 的 amount + fee + paymentFee。
    // A1 那笔的 150 / 115 混进来就会得到 400 / 287 / 5687。
    expect(data.approvedVariationCents).toBe(5000);
    expect(data.variationServiceFeeCents).toBe(250);
    expect(data.variationPaymentFeeCents).toBe(172);
    expect(
      data.approvedVariationCents +
        data.variationServiceFeeCents +
        data.variationPaymentFeeCents,
    ).toBe(5422);
    // 价格区的发布 Service Fee 仍是发布时的 600：FEE 净额 850（1000 −
    // A1 放弃退回的 150，#3048）减全单追加 Service Fee 净额（150 + 250
    // − 150）。
    expect(data.publishServiceFeeCents).toBe(600);
  });

  it("满 2 小时未回应、推进还没跑到：variationActionable false（不显示按钮）", async () => {
    // loader 按 new Date() 判断超时（与 action 同源）：系统时间与 fake
    // clock 同步拨动，登录也在同一时间线上（写法同 #601 的超时用例）。
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2027-01-10T08:00:00Z"));
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      workerRouteState.clock!.set(new Date("2027-01-10T08:00:00Z"));
      const { job } = await seedPendingVariationOnPublishedJob(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      workerRouteState.clock!.advance(3 * 60 * 60 * 1000);
      vi.setSystemTime(workerRouteState.clock!.now());

      const data = (await requesterJobDetail.loader(
        getDetailLoaderArgs(job.id, { Cookie: cookie }),
      )) as VariationLoaderData;

      // 视为已拒绝：库里仍是 pending，但按「已拒绝」展示（#602 验收：
      // 否则页面既无待批准卡也无已拒绝卡）；不显示按钮，fee 为 null。
      expect(data.variation?.status).toBe("rejected");
      expect(data.variationActionable).toBe(false);
      expect(data.pendingVariationFeeCents).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("没有 Category 快照的旧单：variationActionable true 但追加 Service Fee 为 null（只渲染拒绝）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // legacy 旧 Job 对 Worker 不可见（#387）：直接 claim 成为本单 Worker
    //（写法同 worker.jobs.$jobId.test.ts 的旧单用例）。
    const job = await seedOpenJob(workerRouteState.repo!, undefined, {
      legacy: true,
    });
    const claimed = await workerRouteState.repo!.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    expect(claimed).toBeDefined();
    // claimJob 的 grabbedAt 是 09:00Z，签到时钟拨到开放签到时刻（#1617
    // 为 #1618 打前站），照片拍摄时间（clock.now()）落在核对窗口内
    //（#666，见 worker-routes 夹具注释）。
    workerRouteState.clock!.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("worker-1", claimed!.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
      location: CHECK_IN_LOCATION,
    });
    await marketplace.proposeVariation("worker-1", claimed!.id, {
      amount: 2500,
      note: { text: "Stairs", lang: "en" },
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as VariationLoaderData;

    expect(data.variationActionable).toBe(true);
    // 没有 Category 快照算不出追加 Service Fee（批准也必然失败）：
    // 下发 null，页面不渲染「批准」。
    expect(data.pendingVariationFeeCents).toBeNull();
  });

  it("没有 Variation（open）：variation null，汇总字段都是 0 / 发布净额", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as VariationLoaderData;

    expect(data.variation).toBeNull();
    expect(data.variationActionable).toBe(false);
    expect(data.pendingVariationFeeCents).toBeNull();
    expect(data.approvedVariationCents).toBe(0);
    expect(data.variationServiceFeeCents).toBe(0);
    expect(data.publishServiceFeeCents).toBe(600);
  });
});

// 开始前放弃退回的 Variation 下发（#3049，#3015 拆 2/4）：#3048 在放弃
// 时写的三条退款分录按 at 分组下发（一次放弃一组，三项金额 + 合计 +
// 各行网关状态），同时把前任 Assignment 已退款的那笔 Variation 单独下发
//（方案 A：进「已批准 Variation」一节、不进小计）。
describe("/requester/jobs/:jobId loader：开始前放弃退回的 Variation（#3049）", () => {
  /** 一行退款的三格（同 RefundCardData 的行，外加账面金额 cents）。
   * #3883 起每行另带 externalRefundedCents：同 PI 上 succeeded 网关外
   *  退款对本行的抵扣额。 */
  type VariationRefundLine = {
    cents: number;
    refundedCents: number;
    processingCents: number;
    notAutoRefundedCents: number;
    externalRefundedCents: number;
  };
  /** #3883：同页降价退款卡的一组（行形状同 Variation 行；支付手续费降价
   * 不退，只有两行）。 */
  type PriceReductionGroup = {
    jobPrice: VariationRefundLine | null;
    serviceFee: VariationRefundLine | null;
  };
  /** #3883：Variation 退款卡与降价退款卡同时有差额记录的用例读这两组。 */
  type OffsetLoaderData = {
    variationAbandonmentRefunds: VariationRefundGroup[];
    priceReductionRefunds: PriceReductionGroup[];
  };
  /** variationAbandonmentRefunds 的一组（loader 数据过 JSON 序列化，
   * at 是 atMs 数字与格式化好的 atText，没有 Date）。 */
  type VariationRefundGroup = {
    atMs: number;
    atText: string;
    amount: VariationRefundLine | null;
    serviceFee: VariationRefundLine | null;
    paymentFee: VariationRefundLine | null;
    totalCents: number;
  };
  type AbandonmentVariationLoaderData = {
    variationAbandonmentRefunds: VariationRefundGroup[];
    refundedVariationsOfPriorAssignments: { amountCents: number }[];
    postGrabCancel: {
      refundCents: number;
      callOutFeeCents: number;
      serviceFeeCents: number;
    } | null;
  };

  /**
   * worker-1 抢单、签到、批准一笔 Variation 后在开始前放弃（#3048 写
   * 三条退款分录、Job 回 open）。在 atCheckInOpen 里走完（advance 必须
   * 在回调里），返回放弃时刻（分录 at 与 abandonedAt 的同一个 now）。
   * beforeGrab 在抢单之前执行（#3883：Grab 前先降价，让降价分录排在
   * 放弃的分录前面）。
   */
  async function approveVariationThenAbandon(
    marketplace: Marketplace,
    amount: number,
    beforeGrab?: (job: Job) => Promise<void>,
  ): Promise<{ job: Job; abandonedAt: Date }> {
    const job = await publishMyJob(marketplace);
    await beforeGrab?.(job);
    let abandonedAt = new Date(0);
    await atCheckInOpen(workerRouteState.clock!, job, async () => {
      const grabbed = await marketplace.grab("worker-1", job.id);
      await marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      });
      await marketplace.proposeVariation("worker-1", grabbed.id, {
        amount,
        note: { text: "Stairs", lang: "en" },
      });
      await marketplace.approveVariation("requester-1", grabbed.id);
      await marketplace.abandon("worker-1", grabbed.id);
      abandonedAt = workerRouteState.clock!.now();
    });
    return { job, abandonedAt };
  }

  it("A1 批准 30 元后开始前放弃：一组三项分录（未派发时整组处理中）、合计 3265；前任已退款的 Variation 下发（验收标准 1、2）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, abandonedAt } = await approveVariationThenAbandon(
      marketplace,
      3000,
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as AbandonmentVariationLoaderData;

    expect(data.variationAbandonmentRefunds).toHaveLength(1);
    const group = data.variationAbandonmentRefunds[0]!;
    // 三项出自 A1 那笔 30 元 Top-up：追加 3000、追加 Service Fee 150
    //（5%）、支付手续费 (3000 + 150) × 2.7% = 85.05 → 85 + 固定 30 =
    // 115；合计 3265。退款还没派发（没有网关记录）时三格全进处理中
    //（refundLineDisplay 的「都没有」口径）。
    expect(group.amount).toEqual({
      cents: 3000,
      refundedCents: 0,
      processingCents: 3000,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    });
    expect(group.serviceFee).toEqual({
      cents: 150,
      refundedCents: 0,
      processingCents: 150,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    });
    expect(group.paymentFee).toEqual({
      cents: 115,
      refundedCents: 0,
      processingCents: 115,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    });
    expect(group.totalCents).toBe(3265);
    // 组头的时间是放弃时刻（分录 at 与 abandonedAt 同一个 now），时间在
    // 服务端按阅读者语言格式化成串。
    expect(group.atMs).toBe(abandonedAt.getTime());
    expect(group.atText).toBe(formatDateTime(abandonedAt, "en"));
    // 「已批准 Variation」一节的前任行：A1 那笔的追加金额（方案 A，
    // 不进当前 Assignment 的小计）。
    expect(data.refundedVariationsOfPriorAssignments).toEqual([
      { amountCents: 3000 },
    ]);
  });

  it("旧单（快照没有 paymentFeeRate）批准后开始前放弃：组里没有支付手续费行，合计两项（#3048 某项为 0 不写分录）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const snapshot = snapshotOf(
      PRESET_CATEGORIES.find((category) => category.id === "general-repair")!,
    );
    delete snapshot.paymentFeeRate;
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!, snapshot);
    const grabbed = await marketplace.grab("worker-1", job.id);
    await atCheckInOpen(workerRouteState.clock!, job, async () => {
      await marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      });
      await marketplace.proposeVariation("worker-1", grabbed.id, {
        amount: 2500,
        note: { text: "Stairs", lang: "en" },
      });
      await marketplace.approveVariation("requester-1", grabbed.id);
      await marketplace.abandon("worker-1", grabbed.id);
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as AbandonmentVariationLoaderData;

    expect(data.variationAbandonmentRefunds).toHaveLength(1);
    const group = data.variationAbandonmentRefunds[0]!;
    // 支付手续费实收为 0（批准时没收款、账本没分录）：行是 null，页面
    // 不显示这一行；合计只有追加金额与追加 Service Fee 两项。
    expect(group.amount).toEqual({
      cents: 2500,
      refundedCents: 0,
      processingCents: 2500,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    });
    expect(group.serviceFee).toEqual({
      cents: 125,
      refundedCents: 0,
      processingCents: 125,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    });
    expect(group.paymentFee).toBeNull();
    expect(group.totalCents).toBe(2625);
    expect(data.refundedVariationsOfPriorAssignments).toEqual([
      { amountCents: 2500 },
    ]);
  });

  it("三条分录派发同步 failed：三行仍按处理中下发（#2975 口径）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await approveVariationThenAbandon(marketplace, 3000);
    vi.spyOn(workerRouteState.gateway!, "refund").mockResolvedValue({
      reference: "re_sync_failed",
      status: "failed",
      createdAt: new Date("2027-01-10T08:01:00Z"),
    });
    // 首次转失败的告警不进测试输出。
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    await refundDispatchRule({
      repo: workerRouteState.repo!,
      payments: workerRouteState.gateway!,
    })(workerRouteState.clock!.now());
    alert.mockRestore();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as AbandonmentVariationLoaderData;

    // failed 的网关退款不算已退（钱没到账）：三行仍是全额处理中，等
    // 运营作废后重新派发。
    expect(data.variationAbandonmentRefunds).toHaveLength(1);
    const group = data.variationAbandonmentRefunds[0]!;
    expect(group.amount).toEqual({
      cents: 3000,
      refundedCents: 0,
      processingCents: 3000,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    });
    expect(group.serviceFee).toEqual({
      cents: 150,
      refundedCents: 0,
      processingCents: 150,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    });
    expect(group.paymentFee).toEqual({
      cents: 115,
      refundedCents: 0,
      processingCents: 115,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    });
  });

  it("作废并重新派发 succeeded：三行翻回已退（验收标准 2）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await approveVariationThenAbandon(marketplace, 3000);
    const repo = workerRouteState.repo!;
    vi.spyOn(workerRouteState.gateway!, "refund").mockResolvedValue({
      reference: "re_sync_failed",
      status: "failed",
      createdAt: new Date("2027-01-10T08:01:00Z"),
    });
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    await refundDispatchRule({ repo, payments: workerRouteState.gateway! })(
      workerRouteState.clock!.now(),
    );
    alert.mockRestore();

    // 作废要等退款发出满 24 小时（#2276）；三条分录各作废一次（三条
    // 都不作废的话，剩下那行停在处理中翻不回已退）。
    workerRouteState.clock!.advance(25 * 60 * 60 * 1000);
    const entries = (await repo.listLedgerEntries()).filter(
      (entry) =>
        entry.jobId === job.id && entry.memo.startsWith("Refund Variation"),
    );
    expect(entries).toHaveLength(3);
    for (const ledgerEntryId of entries.map((entry) => entry.id)) {
      await marketplace.voidGatewayRefund({
        jobId: job.id,
        ledgerEntryId,
        refundId: "re_sync_failed",
        reason: "Bank rejected the refund; re-dispatching",
        operatorId: "operator-1",
      });
    }

    // 下一轮重新派发：spy 改回 succeeded（publish 的即时付款在 fake 上
    // 留的 intent 不是 succeeded，真实替身会拒退；sync 成功不写事件，
    // 与「Stripe 确认成功」在显示上同一条路），三行都显示已退。
    vi.spyOn(workerRouteState.gateway!, "refund").mockResolvedValue({
      reference: "re_redispatched",
      status: "succeeded",
      createdAt: new Date("2027-01-11T09:01:00Z"),
    });
    await refundDispatchRule({ repo, payments: workerRouteState.gateway! })(
      workerRouteState.clock!.now(),
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as AbandonmentVariationLoaderData;

    expect(data.variationAbandonmentRefunds).toHaveLength(1);
    const group = data.variationAbandonmentRefunds[0]!;
    expect(group.amount).toEqual({
      cents: 3000,
      refundedCents: 3000,
      processingCents: 0,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    });
    expect(group.serviceFee).toEqual({
      cents: 150,
      refundedCents: 150,
      processingCents: 0,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    });
    expect(group.paymentFee).toEqual({
      cents: 115,
      refundedCents: 115,
      processingCents: 0,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    });
    expect(group.totalCents).toBe(3265);
  });

  it("放弃后再被取消（A2 被 Grab 后取消）：Variation 退款组与取消退款卡金额互不串（验收标准 4）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await approveVariationThenAbandon(marketplace, 3000);
    // Job 回 open 后 worker-2 重新 Grab（没有 Variation），Requester 取消
    //：取消结算只拆「Grab 后取消」的两笔分录（Call-out Fee / Refund），
    // memo 都不是 Refund Variation (Abandonment) 三个，组不再多出一组。
    await marketplace.grab("worker-2", job.id);
    await marketplace.cancelJob("requester-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as AbandonmentVariationLoaderData;

    // Variation 退款组还是 A1 那一组：3000 / 150 / 115、合计 3265，
    // 取消的 12000 退款不混进来。
    expect(data.variationAbandonmentRefunds).toHaveLength(1);
    const group = data.variationAbandonmentRefunds[0]!;
    expect(group.amount).toEqual({
      cents: 3000,
      refundedCents: 0,
      processingCents: 3000,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    });
    expect(group.serviceFee?.cents).toBe(150);
    expect(group.paymentFee?.cents).toBe(115);
    expect(group.totalCents).toBe(3265);
    // 取消退款卡是取消结算自己的数：A2 没签到（没有 Call-out Fee），
    // 托管净额 12000（A1 的 Variation 已在放弃时退掉）全退；Service Fee
    // 行是 FEE 净额 600（A1 退回的 150 已回到 FEE）。
    expect(data.postGrabCancel).not.toBeNull();
    expect(data.postGrabCancel!.refundCents).toBe(12000);
    expect(data.postGrabCancel!.callOutFeeCents).toBe(0);
    expect(data.postGrabCancel!.serviceFeeCents).toBe(600);
  });

  it("批准 Variation 后、开工后放弃（按 SECURED 净额退，没有 #3048 三条分录）：两组数据都是空数组，前任 Variation 不标已退款", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    await atCheckInOpen(workerRouteState.clock!, job, async () => {
      await marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      });
      await marketplace.proposeVariation("worker-1", grabbed.id, {
        amount: 3000,
        note: { text: "Stairs", lang: "en" },
      });
      await marketplace.approveVariation("requester-1", grabbed.id);
      // 推过 Time Window 开始时间再放弃：开工后放弃同样把 Assignment
      // 写成 withdrawn 并带 abandonedAt，但钱按 SECURED 净额退，不写
      // Refund Variation (Abandonment) 三条分录。
      workerRouteState.clock!.advance(24 * 3600_000);
      await marketplace.abandon("worker-1", grabbed.id);
    });
    const abandoned = (await workerRouteState.repo!.listAssignments()).find(
      (candidate) => candidate.id === grabbed.id,
    );
    expect(abandoned?.status).toBe("withdrawn");
    expect(abandoned?.abandonedAt).toBeDefined();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as AbandonmentVariationLoaderData;

    // 放弃时刻对不上任何一组 Variation 退款分录：不出退款卡，那笔已批准
    // 的 Variation 也不能被标成「已退款（工人开工前放弃）」。
    expect(data.variationAbandonmentRefunds).toEqual([]);
    expect(data.refundedVariationsOfPriorAssignments).toEqual([]);
  });

  it("只批准、没放弃的单（没有退款分录）：两组数据都是空数组（验收标准 5）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    await atCheckInOpen(workerRouteState.clock!, job, async () => {
      await marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      });
      await marketplace.proposeVariation("worker-1", grabbed.id, {
        amount: 3000,
        note: { text: "Stairs", lang: "en" },
      });
      await marketplace.approveVariation("requester-1", grabbed.id);
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as AbandonmentVariationLoaderData;

    // 批准过 Variation 但没放弃：没有退款分录就没有退款卡，前任行也
    // 没有（Variation 还在当前 Assignment 名下）。
    expect(data.variationAbandonmentRefunds).toEqual([]);
    expect(data.refundedVariationsOfPriorAssignments).toEqual([]);
  });

  it("有放弃退款分录的单查库次数：listGatewayRefundOutcomes、listGatewayRefundParts 各恰好 1 次（#1876 同一口径）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await approveVariationThenAbandon(marketplace, 3000);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;

    await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    );

    // 三行的网关状态按这一条查询的记录对账；条数不随行数或账本增长。
    expect(repoCounted.calls.listGatewayRefundOutcomes).toBe(1);
    expect(repoCounted.calls.listGatewayRefundParts).toBe(1);
  });

  // 网关外退款对 Variation 退款行的读时抵扣（#3883，#3882 审核发现）：
  // 开始前放弃退回的 Variation 卡原先不参与抵扣，与运营账本页
  //（app/operator/job-ledger.ts）可能对不上。放弃后 Job 回 open、还能降
  // 价：两处退款都有差额记录时，同一 PI 上的 succeeded 网关外退款按账
  // 本分录先后抵扣（两侧同一口径）；pending 的不抵。
  /** 本 Job 的退款分录：开始前放弃的三条（3000 / 150 / 115）与降价的
   * 两条（1000 / 50），各按写入先后。 */
  async function refundEntriesOf(jobId: string) {
    const variation = (await workerRouteState.repo!.listLedgerEntries()).filter(
      (entry) =>
        entry.jobId === jobId && entry.memo.startsWith("Refund Variation"),
    );
    return { variation, reduction: await plainRefundEntries(jobId) };
  }

  /** 给这些退款分录各写一条差额记录（分文未退、全成差额），都挂在首次
   * 付款的 pi_1 上（refund-dispatch 的口径：有 Top-up 的 Job，差额都挂
   * 首次付款的 PI）。 */
  async function recordShortfallsFor(
    jobId: string,
    entries: readonly LedgerEntry[],
  ) {
    for (const entry of entries) {
      await workerRouteState.repo!.recordGatewayRefundShortfall({
        ledgerEntryId: entry.id,
        jobId,
        paymentIntentId: "pi_1",
        entryAmount: entry.amount,
        refundedAmount: 0,
        shortfall: entry.amount,
      });
    }
  }

  /** 运营在 Stripe 后台对首次付款的 PI（pi_1）直接退了一笔。 */
  async function recordExternalRefund(opts: {
    refundId: string;
    amount: number;
    status: "succeeded" | "pending";
  }) {
    await workerRouteState.repo!.recordGatewayRefundEvent({
      paymentIntentId: "pi_1",
      origin: "external",
      at: new Date("2026-12-18T00:00:00Z"),
      ...opts,
    });
  }

  /** 开始前放弃在前、降价在后：放弃后把钟拨到放弃时刻之后、开工之前
   * 再降价。atCheckInOpen 结束时把钟拨回了放弃之前，不拨的话降价分录
   * 的时刻比放弃早，分录先后就反了。 */
  async function abandonThenReducePrice(marketplace: Marketplace) {
    const { job, abandonedAt } = await approveVariationThenAbandon(
      marketplace,
      3000,
    );
    workerRouteState.clock!.set(new Date(abandonedAt.getTime() + 60_000));
    await marketplace.changeJobPrice("requester-1", job.id, 11000);
    return job;
  }

  /** 各卡各行 externalRefundedCents 之和：同一笔网关外退款只能抵一处，
   *  合计不超过登记的外部金额。 */
  const externalTotal = (data: OffsetLoaderData) =>
    [
      ...data.variationAbandonmentRefunds.flatMap((group) => [
        group.amount,
        group.serviceFee,
        group.paymentFee,
      ]),
      ...data.priceReductionRefunds.flatMap((group) => [
        group.jobPrice,
        group.serviceFee,
      ]),
    ].reduce((sum, line) => sum + (line?.externalRefundedCents ?? 0), 0);

  /** 运营账本页的口径：app/operator/job-ledger.ts 的两个纯函数，入参照
   *  operator.jobs.$jobId.ledger 的 loader（本单没有付工人的分录，
   *  payoutLines 传空）。返回网关外退款抵到的 [分录 id, 抵扣额]。 */
  async function operatorOffsetRows(jobId: string) {
    const repo = workerRouteState.repo!;
    const [{ refunds, shortfalls }, parts, offlineTransfers] =
      await Promise.all([
        repo.listGatewayRefundOutcomes([jobId]),
        repo.listGatewayRefundParts([jobId]),
        repo.listGuaranteeOfflineTransfers([jobId]),
      ]);
    const outcomes = { refunds, shortfalls, parts, offlineTransfers };
    const events = await repo.listExternalGatewayRefundEvents([
      ...new Set(shortfalls.map((record) => record.paymentIntentId)),
    ]);
    const { rows } = jobLedgerRows(
      jobId,
      (await repo.listLedgerEntries()).filter(
        (entry) => entry.jobId === jobId,
      ),
      outcomes,
      [],
      new Set(events.map((event) => event.refundId)),
      new Set(),
      externalRefundsByIntent(events, outcomes),
    );
    return rows.flatMap((row) => {
      const offset = row.refund?.refundedOutsideGatewayCents ?? 0;
      return offset > 0 ? [[row.id, offset] as const] : [];
    });
  }

  it("放弃在前、降价在后，两处退款都记了差额：succeeded 网关外退款 10.50 只够补一处，先抵分录在前的 Variation 行，降价卡仍有不会自动退回；与运营账本页落在同一条分录（#3883）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await abandonThenReducePrice(marketplace);
    const { variation, reduction } = await refundEntriesOf(job.id);
    // 账本先后：放弃的三条（30 / 1.50 / 1.15）在前，降价的两条（10 /
    // 0.50）在后。
    expect(variation.map((entry) => entry.amount)).toEqual([3000, 150, 115]);
    expect(reduction.map((entry) => entry.amount)).toEqual([1000, 50]);
    expect(variation.at(-1)!.at.getTime()).toBeLessThan(
      reduction[0]!.at.getTime(),
    );
    await recordShortfallsFor(job.id, [...variation, ...reduction]);
    await recordExternalRefund({
      refundId: "re_external_variation_first",
      amount: 1050,
      status: "succeeded",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as OffsetLoaderData;

    // 10.50 全部抵给分录在前的 Variation 追加金额行（缺口 30）。Variation
    // 行不参与抵扣、或仍按「降价在前」的固定行序的话，这 10.50 会被降价
    // 两行吃掉，这一段与下一段互换、断言变红。
    expect(data.variationAbandonmentRefunds).toHaveLength(1);
    expect(data.variationAbandonmentRefunds[0]!.amount).toEqual({
      cents: 3000,
      refundedCents: 1050,
      processingCents: 0,
      notAutoRefundedCents: 1950,
      externalRefundedCents: 1050,
    });
    expect(data.variationAbandonmentRefunds[0]!.serviceFee).toEqual({
      cents: 150,
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 150,
      externalRefundedCents: 0,
    });
    expect(data.variationAbandonmentRefunds[0]!.paymentFee).toEqual({
      cents: 115,
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 115,
      externalRefundedCents: 0,
    });
    // 降价卡一行未抵：两行仍是「不会自动退回」。
    expect(data.priceReductionRefunds).toHaveLength(1);
    expect(data.priceReductionRefunds[0]!.jobPrice).toEqual({
      cents: 1000,
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 1000,
      externalRefundedCents: 0,
    });
    expect(data.priceReductionRefunds[0]!.serviceFee).toEqual({
      cents: 50,
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 50,
      externalRefundedCents: 0,
    });
    // 各卡抵扣合计等于网关外退款金额（同一笔只抵一处）。
    expect(externalTotal(data)).toBe(1050);
    // 运营账本页同一口径：这笔也落在 Variation 追加金额那条分录上。
    expect(await operatorOffsetRows(job.id)).toEqual([
      [variation[0]!.id, 1050],
    ]);
  });

  it("Grab 前先降价、之后才放弃：同一笔网关外退款先抵分录在前的降价卡，Variation 卡不抵——顺序跟分录先后走，不是按卡种写死（#3883）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await approveVariationThenAbandon(
      marketplace,
      3000,
      async (job) => {
        await marketplace.changeJobPrice("requester-1", job.id, 11000);
      },
    );
    const { variation, reduction } = await refundEntriesOf(job.id);
    // 降价发生在抢单前，放弃发生在签到开放之后：降价的分录在前。
    expect(reduction.at(-1)!.at.getTime()).toBeLessThan(
      variation[0]!.at.getTime(),
    );
    await recordShortfallsFor(job.id, [...variation, ...reduction]);
    await recordExternalRefund({
      refundId: "re_external_price_reduction_first",
      amount: 1050,
      status: "succeeded",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as OffsetLoaderData;

    // 降价卡全额抵掉。
    expect(data.priceReductionRefunds[0]).toMatchObject({
      jobPrice: { refundedCents: 1000, externalRefundedCents: 1000 },
      serviceFee: { refundedCents: 50, externalRefundedCents: 50 },
    });
    // Variation 卡一行未抵：三行仍是「不会自动退回」。
    expect(data.variationAbandonmentRefunds[0]).toMatchObject({
      amount: { refundedCents: 0, notAutoRefundedCents: 3000, externalRefundedCents: 0 },
      serviceFee: { refundedCents: 0, notAutoRefundedCents: 150, externalRefundedCents: 0 },
      paymentFee: { refundedCents: 0, notAutoRefundedCents: 115, externalRefundedCents: 0 },
    });
    expect(externalTotal(data)).toBe(1050);
    // 运营账本页同样抵给降价的两条分录。
    expect(await operatorOffsetRows(job.id)).toEqual([
      [reduction[0]!.id, 1000],
      [reduction[1]!.id, 50],
    ]);
  });

  it("同 PI 上只有 pending 的网关外退款：Variation 卡与降价卡都原样显示不会自动退回，externalRefundedCents 全为 0（#3883）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await abandonThenReducePrice(marketplace);
    const { variation, reduction } = await refundEntriesOf(job.id);
    await recordShortfallsFor(job.id, [...variation, ...reduction]);
    await recordExternalRefund({
      refundId: "re_external_variation_pending",
      amount: 1050,
      status: "pending",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as OffsetLoaderData;

    // pending 不抵：两卡的差额原样保留，没有网关外已退。
    expect(data.variationAbandonmentRefunds[0]).toMatchObject({
      amount: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 3000, externalRefundedCents: 0 },
      serviceFee: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 150, externalRefundedCents: 0 },
      paymentFee: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 115, externalRefundedCents: 0 },
    });
    expect(data.priceReductionRefunds[0]).toMatchObject({
      jobPrice: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 1000, externalRefundedCents: 0 },
      serviceFee: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 50, externalRefundedCents: 0 },
    });
    expect(externalTotal(data)).toBe(0);
  });

  it("只有 Variation 退款卡有差额记录时也查网关外退款：listExternalGatewayRefundEvents 仍恰好调用 1 次（#3883）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await approveVariationThenAbandon(marketplace, 3000);
    const { variation, reduction } = await refundEntriesOf(job.id);
    expect(reduction).toEqual([]);
    await recordShortfallsFor(job.id, variation);
    await recordExternalRefund({
      refundId: "re_external_variation_only",
      amount: 3265,
      status: "succeeded",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    // 造数（含网关外事件）之后才换计数代理，计数只算 loader 的查询。
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as OffsetLoaderData;

    // 查询条件里没有「有 Variation 退款分组」的话这里是 0。
    expect(repoCounted.calls.listExternalGatewayRefundEvents).toBe(1);
    // 32.65 恰好是三行之和：三行全额抵成已在 Stripe 直接退回，没有
    // 「不会自动退回」。
    expect(data.variationAbandonmentRefunds[0]).toMatchObject({
      amount: { refundedCents: 3000, notAutoRefundedCents: 0, externalRefundedCents: 3000 },
      serviceFee: { refundedCents: 150, notAutoRefundedCents: 0, externalRefundedCents: 150 },
      paymentFee: { refundedCents: 115, notAutoRefundedCents: 0, externalRefundedCents: 115 },
    });
    expect(data.priceReductionRefunds).toEqual([]);
    expect(externalTotal(data)).toBe(3265);
  });
});

// Dispute 全额退款的工单金额行（#3903，#3902 审核发现）：财务确认裁决
// 那一刻账本里就有 SECURED → REQUESTER 的全退分录，钱要等
// refund-dispatch 派发。原先详情页这一行只看分录金额、确认就写「已退」；
// 现在和别的退款卡同一口径：按网关结果拆成已退 / 处理中 / 不会自动退
// 回，有差额记录时同样参与网关外退款抵扣。夹具里的单没有
// PaymentIntent，走真实派发会直接进差额，所以状态一律用 repo 直接写。
describe("/requester/jobs/:jobId loader：Dispute 全额退款的工单金额行（#3903）", () => {
  /** 工单金额行的下发形状：分录金额 + 三格网关结果 + 网关外抵扣额
   *  （与降价退款卡、Variation 退款卡的每行相同）。 */
  type JobAmountRefundLine = {
    cents: number;
    refundedCents: number;
    processingCents: number;
    notAutoRefundedCents: number;
    externalRefundedCents: number;
  };
  type DisputeRefundLoaderData = {
    disputeJobAmountRefund: JobAmountRefundLine | null;
    priceReductionRefunds: { jobPrice: JobAmountRefundLine | null }[];
    dispute: Record<string, unknown> | null;
  };
  /** 造网关记录时要用的三样东西。 */
  type RecordContext = {
    repo: InMemoryRepository;
    jobId: string;
    entry: LedgerEntry;
  };
  type Loaded = Pick<
    Awaited<ReturnType<typeof loadRoutes>>,
    "requesterJobDetail" | "commitLogin"
  >;
  /** 夹具里单的 Job 价格（付款分录照 #3773 的全退用例补）。 */
  const JOB_AMOUNT = 12000;
  /** 全退分录在夹具里对应的 PaymentIntent（差额记录与网关事件都挂它）。 */
  const DISPUTE_INTENT = "pi_dispute";
  const EVENT_AT = new Date("2027-01-10T09:00:00Z");

  /** 全退结案的单（起点同 #3773 的全退用例）：补上付款分录、提交并
   *  确认全退裁决，返回账本里写下的那条全退分录。 */
  async function confirmedFullRefund(
    marketplace: Marketplace,
    disputes: Pick<Disputes, "submitMoneyVerdict" | "confirmVerdict">,
  ) {
    const { job, assignment } = await seedDisputedJob(marketplace);
    const repo = workerRouteState.repo!;
    const paidAt = new Date("2027-01-10T08:00:00.000Z");
    for (const entry of [
      { to: `SECURED:${job.id}`, amount: JOB_AMOUNT, memo: "Secured Amount" },
      { to: "FEE", amount: 630, memo: "Service Fee" },
      { to: PAYMENT_FEE_ACCOUNT, amount: 390, memo: "Payment Fee" },
    ]) {
      await repo.appendLedgerEntry({
        at: paidAt,
        from: `REQUESTER:${job.requesterId}`,
        jobId: job.id,
        ...entry,
      });
    }
    await disputes.submitMoneyVerdict("operator-2", assignment.id, {
      kind: "refundRequester",
    });
    await disputes.confirmVerdict("operator-1", assignment.id);
    const entry = (await repo.listLedgerEntries()).find(
      (candidate) =>
        candidate.jobId === job.id &&
        candidate.memo === "Dispute: Refund Requester",
    );
    expect(entry, "全退裁决应写出一条给 Requester 的分录").toBeDefined();
    return { job, entry: entry! };
  }

  /** 给一条退款分录记差额：分文未退、全额成差额（都挂全退分录的 PI）。 */
  async function recordShortfall({ repo, jobId, entry }: RecordContext) {
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: entry.id,
      jobId,
      paymentIntentId: DISPUTE_INTENT,
      entryAmount: entry.amount,
      refundedAmount: 0,
      shortfall: entry.amount,
    });
  }

  /** 给全退分录落一笔网关退款，并落它的事件（写法同派发：记录 + 事件）。 */
  async function recordGatewayRefundWithEvent(
    { repo, jobId, entry }: RecordContext,
    reference: string,
    status: "succeeded" | "failed",
  ) {
    await repo.recordGatewayRefund({
      ledgerEntryId: entry.id,
      jobId,
      paymentIntentId: DISPUTE_INTENT,
      amount: entry.amount,
      reference,
    });
    await repo.recordGatewayRefundEvent({
      refundId: reference,
      paymentIntentId: DISPUTE_INTENT,
      amount: entry.amount,
      origin: "platform",
      status,
      at: EVENT_AT,
    });
  }

  /** 运营在 Stripe 后台对全退分录的 PI 直接退了一笔（origin=external）。 */
  async function recordExternalRefund(amount: number) {
    await workerRouteState.repo!.recordGatewayRefundEvent({
      refundId: "re_external_dispute",
      paymentIntentId: DISPUTE_INTENT,
      amount,
      origin: "external",
      status: "succeeded",
      at: EVENT_AT,
    });
  }

  /** 页面请求与 .data 请求各跑一次 loader，返回两份下发。 */
  async function loadPageAndData(loaded: Loaded, jobId: string) {
    const cookie = await loaded.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );
    const load = async (url: string) =>
      (await loaded.requesterJobDetail.loader(
        getDetailLoaderArgs(jobId, { Cookie: cookie }, url),
      )) as DisputeRefundLoaderData;
    return {
      page: await load(`http://x/requester/jobs/${jobId}`),
      data: await load(`http://x/requester/jobs/${jobId}.data`),
    };
  }

  /** 运营账本页（app/operator/job-ledger.ts）的本单资金流水行：入参照
   *  operator.jobs.$jobId.ledger 的 loader（本单没有付工人的分录，
   *  payoutLines 传空）。 */
  async function operatorRowsOf(jobId: string): Promise<JobLedgerRow[]> {
    const repo = workerRouteState.repo!;
    const [{ refunds, shortfalls }, parts, offlineTransfers] =
      await Promise.all([
        repo.listGatewayRefundOutcomes([jobId]),
        repo.listGatewayRefundParts([jobId]),
        repo.listGuaranteeOfflineTransfers([jobId]),
      ]);
    const outcomes = { refunds, shortfalls, parts, offlineTransfers };
    const events = await repo.listExternalGatewayRefundEvents([
      ...new Set(shortfalls.map((record) => record.paymentIntentId)),
    ]);
    const { rows } = jobLedgerRows(
      jobId,
      (await repo.listLedgerEntries()).filter(
        (entry) => entry.jobId === jobId,
      ),
      outcomes,
      [],
      new Set(events.map((event) => event.refundId)),
      new Set(),
      externalRefundsByIntent(events, outcomes),
    );
    return rows;
  }

  /** 五种网关结果下工单金额行（发单方）与同一条分录的退款状态（运营
   *  账本页）各自的形状。两侧口径不同：发单方把网关 failed / canceled
   *  算处理中（#2975），运营侧单列 failed；运营侧的网关外抵扣额不减
   *  差额（#3716），发单方抵进「已退」。 */
  const GATEWAY_RESULTS: {
    state: string;
    record: (context: RecordContext) => Promise<void>;
    line: Omit<JobAmountRefundLine, "cents">;
    operator: JobLedgerRefundStatus;
  }[] = [
    {
      state: "待派发",
      record: async () => {},
      line: {
        refundedCents: 0,
        processingCents: JOB_AMOUNT,
        notAutoRefundedCents: 0,
        externalRefundedCents: 0,
      },
      operator: {
        state: "awaitingDispatch",
        refundedCents: 0,
        processingCents: JOB_AMOUNT,
        notAutoRefundedCents: 0,
        failedCents: 0,
        dispatchedCents: 0,
        offlineTransferCents: 0,
      },
    },
    {
      state: "已退",
      record: (context) =>
        recordGatewayRefundWithEvent(context, "re_dispute_refunded", "succeeded"),
      line: {
        refundedCents: JOB_AMOUNT,
        processingCents: 0,
        notAutoRefundedCents: 0,
        externalRefundedCents: 0,
      },
      operator: {
        state: "refunded",
        refundedCents: JOB_AMOUNT,
        processingCents: 0,
        notAutoRefundedCents: 0,
        failedCents: 0,
        dispatchedCents: 0,
        offlineTransferCents: 0,
      },
    },
    {
      state: "失败",
      record: (context) =>
        recordGatewayRefundWithEvent(context, "re_dispute_failed", "failed"),
      line: {
        refundedCents: 0,
        processingCents: JOB_AMOUNT,
        notAutoRefundedCents: 0,
        externalRefundedCents: 0,
      },
      operator: {
        state: "failed",
        refundedCents: 0,
        processingCents: 0,
        notAutoRefundedCents: 0,
        failedCents: JOB_AMOUNT,
        dispatchedCents: 0,
        offlineTransferCents: 0,
      },
    },
    {
      state: "记了差额",
      record: recordShortfall,
      line: {
        refundedCents: 0,
        processingCents: 0,
        notAutoRefundedCents: JOB_AMOUNT,
        externalRefundedCents: 0,
      },
      operator: {
        state: "shortfall",
        refundedCents: 0,
        processingCents: 0,
        notAutoRefundedCents: JOB_AMOUNT,
        failedCents: 0,
        dispatchedCents: 0,
        offlineTransferCents: 0,
      },
    },
    {
      state: "记了差额、其中一部分被网关外退款抵扣",
      record: async (context) => {
        await recordShortfall(context);
        await recordExternalRefund(5000);
      },
      line: {
        refundedCents: 5000,
        processingCents: 0,
        notAutoRefundedCents: 7000,
        externalRefundedCents: 5000,
      },
      operator: {
        state: "shortfall",
        refundedCents: 0,
        processingCents: 0,
        notAutoRefundedCents: JOB_AMOUNT,
        failedCents: 0,
        dispatchedCents: 0,
        offlineTransferCents: 0,
        refundedOutsideGatewayCents: 5000,
      },
    },
  ];

  for (const { state, record, line, operator } of GATEWAY_RESULTS) {
    it(`全退分录${state}：页面请求与 .data 请求的工单金额行都按网关结果下发，三格之和等于分录金额，并与运营账本页同一条分录的退款状态一致（#3903）`, async () => {
      const loaded = await loadRoutes();
      const { job, entry } = await confirmedFullRefund(
        loaded.marketplace,
        loaded.disputes,
      );
      await record({ repo: workerRouteState.repo!, jobId: job.id, entry });

      const { page, data } = await loadPageAndData(loaded, job.id);
      // 页面请求与 .data 请求下发同一行；金额就是分录金额。
      const expected = { cents: JOB_AMOUNT, ...line };
      expect(page.disputeJobAmountRefund).toEqual(expected);
      expect(data.disputeJobAmountRefund).toEqual(expected);
      for (const result of [page, data]) {
        const row = result.disputeJobAmountRefund!;
        expect(
          row.refundedCents + row.processingCents + row.notAutoRefundedCents,
        ).toBe(JOB_AMOUNT);
      }
      // 金额与裁决视图里的退款金额同出账本的那条分录。
      expect(page.dispute).toMatchObject({
        kind: "resolved",
        verdictKind: "refundRequester",
        refundCents: JOB_AMOUNT,
      });

      // 运营账本页上同一条分录：状态与各金额各自到位……
      const operatorRow = (await operatorRowsOf(job.id)).find(
        (row) => row.id === entry.id,
      );
      expect(operatorRow?.refund).toEqual(operator);
      // ……并按两侧口径互相对上：发单方处理中 = 运营处理中 + 失败，
      // 发单方已退 = 运营已退 + 网关外抵扣；运营侧的抵扣额不减差额，
      // 发单方从「不会自动退回」里挪走（#3716）。
      const refund = operatorRow!.refund!;
      const row = page.disputeJobAmountRefund!;
      const outside = refund.refundedOutsideGatewayCents ?? 0;
      expect(row.processingCents).toBe(
        refund.processingCents + refund.failedCents,
      );
      expect(row.refundedCents).toBe(refund.refundedCents + outside);
      expect(row.notAutoRefundedCents).toBe(
        refund.notAutoRefundedCents - outside,
      );
      expect(row.externalRefundedCents).toBe(outside);
    });
  }

  it("没有 Dispute 全退分录的单：工单金额行下发 null", async () => {
    const loaded = await loadRoutes();
    const job = await publishMyJob(loaded.marketplace);

    const { page, data } = await loadPageAndData(loaded, job.id);

    expect(page.disputeJobAmountRefund).toBeNull();
    expect(data.disputeJobAmountRefund).toBeNull();
  });

  it("全退分录记了差额才查网关外退款：有差额时网关结果与网关外退款各恰好查 1 次，没有差额时不查网关外退款（#3903）", async () => {
    const loaded = await loadRoutes();
    const { job, entry } = await confirmedFullRefund(
      loaded.marketplace,
      loaded.disputes,
    );
    const cookie = await loaded.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );
    // 造数之后才换计数代理，计数只算 loader 的查询。
    const countedLoad = async () => {
      const repoCounted = countingProxy(workerRouteState.repo!);
      workerRouteState.repo = repoCounted.proxy;
      await loaded.requesterJobDetail.loader(
        getDetailLoaderArgs(job.id, { Cookie: cookie }),
      );
      return repoCounted.calls;
    };

    // 待派发：网关结果查 1 次；没有差额记录就没有要抵扣的，不查（没
    // 调用过的方法不在计数里）。
    const noShortfall = await countedLoad();
    expect(noShortfall.listGatewayRefundOutcomes).toBe(1);
    expect(noShortfall.listGatewayRefundParts).toBe(1);
    expect(noShortfall.listExternalGatewayRefundEvents ?? 0).toBe(0);

    await recordShortfall({
      repo: workerRouteState.repo!,
      jobId: job.id,
      entry,
    });
    await recordExternalRefund(5000);
    const withShortfall = await countedLoad();
    expect(withShortfall.listGatewayRefundOutcomes).toBe(1);
    expect(withShortfall.listExternalGatewayRefundEvents).toBe(1);
  });

  it("全退分录与降价退款都有差额：同一笔网关外退款只抵一次，按分录先后先抵在前的降价行、全退行只抵剩余，与运营账本页落在同两条分录上（#3903）", async () => {
    const loaded = await loadRoutes();
    const { job, entry } = await confirmedFullRefund(
      loaded.marketplace,
      loaded.disputes,
    );
    const repo = workerRouteState.repo!;
    const context = { repo, jobId: job.id, entry };
    // 降价退款的全退分录之前（写法同 marketplace.changeJobPrice 的
    // Job 价格那条，10.00），两条都记了差额、挂在同一个 PI 上。
    const reduction = await repo.appendLedgerEntry({
      at: new Date(entry.at.getTime() - 60_000),
      from: `SECURED:${job.id}`,
      to: `REQUESTER:${job.requesterId}`,
      jobId: job.id,
      amount: 1000,
      memo: "Refund Secured Amount",
    });
    await recordShortfall({ ...context, entry: reduction });
    await recordShortfall(context);
    // 运营在 Stripe 后台退了 10.50：先补降价行的 10.00，只剩 0.50 给全退行。
    await recordExternalRefund(1050);

    const { page, data } = await loadPageAndData(loaded, job.id);

    // 全退行如果另起一次抵扣（不跟降价卡共用额度），会再从 10.50 里
    // 抵走 10.50，这里的 0.50 与下面的合计都变红。
    const expected = {
      cents: JOB_AMOUNT,
      refundedCents: 50,
      processingCents: 0,
      notAutoRefundedCents: 11950,
      externalRefundedCents: 50,
    };
    expect(page.disputeJobAmountRefund).toEqual(expected);
    expect(data.disputeJobAmountRefund).toEqual(expected);
    expect(page.priceReductionRefunds).toHaveLength(1);
    expect(page.priceReductionRefunds[0]!.jobPrice).toEqual({
      cents: 1000,
      refundedCents: 1000,
      processingCents: 0,
      notAutoRefundedCents: 0,
      externalRefundedCents: 1000,
    });
    expect(
      page.priceReductionRefunds[0]!.jobPrice!.externalRefundedCents +
        page.disputeJobAmountRefund!.externalRefundedCents,
    ).toBe(1050);

    // 运营账本页同一口径：两笔抵扣落在同两条分录上。
    const offsets = (await operatorRowsOf(job.id)).flatMap((row) => {
      const offset = row.refund?.refundedOutsideGatewayCents ?? 0;
      return offset > 0 ? [[row.id, offset] as const] : [];
    });
    expect(offsets).toEqual([
      [reduction.id, 1000],
      [entry.id, 50],
    ]);
  });
});

// 待补付的下发（#2124，ADR 0018）：open 的单有 pending 的 Price Change
// Top-up 时下发 { id, newPrice }，页面在旧价旁显示「待补付」、新价格与
// 去付款链接；applied / Job 不是 open 不下发。
describe("/requester/jobs/:jobId loader：待补付（#2124）", () => {
  it("open 的单有 pending 的 Price Change Top-up：下发 { id, newPrice }", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    workerRouteState.instantPayment = false;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const raised = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        {
          Cookie: cookie,
        },
      ),
    )) as Response;
    expect(raised.status).toBe(302);
    const pending = await pendingPriceChangeTopUp(job.id);
    expect(pending).toBeDefined();

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      pendingTopUp: {
        id: string;
        newPrice: number;
        stale: boolean;
        canPay: boolean;
        totalCents: number;
      } | null;
    };

    // 个人单的发单方：canPay true；totalCents 是差额 + Service Fee +
    // 支付手续费（#2964：1000 + 50 + 58，费率差值固定 30 分发布时已收；
    // paymentFee = 1050 × 2.7% = 28.35 → 28 + 30 = 58），确认框写明
    // 金额用（#2353）。
    expect(data.pendingTopUp).toEqual({
      id: pending!.id,
      newPrice: 13000,
      stale: false,
      canPay: true,
      totalCents: 1108,
    });
    // 价格本身仍是旧价（补付到账前 Job 按旧价开放，ADR 0018）。
    expect(
      (data as unknown as { jobPriceCents: number }).jobPriceCents,
    ).toBe(12000);
  });

  it("补付期间降过价：pendingTopUp 带 stale true（页面不再给付款链接，只给放弃）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    workerRouteState.instantPayment = false;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const raised = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        {
          Cookie: cookie,
        },
      ),
    )) as Response;
    expect(raised.status).toBe(302);
    // 降价走 Core（不调网关），pending 的 Top-up 原样留着——现价 + 差额
    // 已不等于 newPrice（11000 + 1000 ≠ 13000）。
    const lowered = await marketplace.changeJobPrice(
      "requester-1",
      job.id,
      11_000,
    );
    expect(lowered.kind).toBe("changed");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      pendingTopUp: {
        id: string;
        newPrice: number;
        stale: boolean;
        canPay: boolean;
        totalCents: number;
      } | null;
    };

    expect(data.pendingTopUp).toEqual({
      id: (await pendingPriceChangeTopUp(job.id))!.id,
      newPrice: 13000,
      stale: true,
      canPay: true,
      totalCents: 1108,
    });
  });

  // 补付权限（#2353，ADR 0010）：详情页按 canPay 决定给按钮还是给提示。
  // Organization 单走 marketplace 发布（seedOpenJob 缺扣款与记账，改价会
  // 被 assertSecuredMatchesPrice 拒，所以用文件顶层的 seedOrgOpenJob）；
  // general-repair 跟随全局（#2884，5% + $0、支付手续费 2.7% + 30 分）：
  // 加价 $120 → $150，两项新总额 15000 + 750 = 15750，paymentFee =
  // 15750 × 2.7% = 425.25 → 425 + 30 = 455，三项合计 16205。
  it("Organization 单：admin 与额度足够的 Member canPay true", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const repo = workerRouteState.repo!;
    const { org, job } = await seedOrgOpenJob(marketplace);
    workerRouteState.instantPayment = false;
    const adminCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );
    const raised = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "150.00" },
        { Cookie: adminCookie },
      ),
    )) as Response;
    expect(raised.status).toBe(302);
    const pending = await pendingPriceChangeTopUp(job.id);
    expect(pending).toBeDefined();

    const adminData = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: adminCookie }),
    )) as {
      pendingTopUp: {
        id: string;
        newPrice: number;
        canPay: boolean;
        totalCents: number;
      } | null;
    };
    // admin 不限额：canPay true；totalCents 是差额 + Service Fee +
    // 支付手续费（3000 + 150 + 115：差额部分的 Service Fee 按快照费率
    // 算差值，固定 30 分发布时已收，不计入差额；paymentFee = 3150 ×
    // 2.7% = 85.05 → 85 + 30 = 115，#2964）。
    expect(adminData.pendingTopUp).toEqual({
      id: pending!.id,
      newPrice: 15000,
      stale: false,
      canPay: true,
      totalCents: 3265,
    });

    // 额度恰好等于三项合计（16205）：不算超，放行（#2964）。
    await repo.setOrganizationMemberPaymentLimit(org.id, "requester-2", 16205);
    const memberCookie = await commitLogin(
      new Request("http://x/"),
      "requester-2",
    );
    const memberData = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: memberCookie }),
    )) as { pendingTopUp: { canPay: boolean; totalCents: number } | null };
    expect(memberData.pendingTopUp).toEqual({
      id: pending!.id,
      newPrice: 15000,
      stale: false,
      canPay: true,
      totalCents: 3265,
    });
  });

  it("Organization 单：额度不够或没有额度的 Member canPay false", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const repo = workerRouteState.repo!;
    const { org, job } = await seedOrgOpenJob(marketplace);
    workerRouteState.instantPayment = false;
    const adminCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );
    const raised = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "150.00" },
        { Cookie: adminCookie },
      ),
    )) as Response;
    expect(raised.status).toBe(302);

    const memberCookie = await commitLogin(
      new Request("http://x/"),
      "requester-2",
    );
    // 额度差 1 分（16204 < 三项合计 16205，#2964）：拦下。
    await repo.setOrganizationMemberPaymentLimit(org.id, "requester-2", 16204);
    const limited = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: memberCookie }),
    )) as { pendingTopUp: { canPay: boolean } | null };
    expect(limited.pendingTopUp).not.toBeNull();
    expect(limited.pendingTopUp!.canPay).toBe(false);

    // 清空额度（键不存在）：同样按不能付处理（#2351 的口径）。
    await repo.setOrganizationMemberPaymentLimit(org.id, "requester-2", null);
    const unLimited = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: memberCookie }),
    )) as { pendingTopUp: { canPay: boolean } | null };
    expect(unLimited.pendingTopUp!.canPay).toBe(false);
  });

  it("Top-up applied 后：不下发 pendingTopUp", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    // 立即到账口径（夹具默认）：加价即 applied。
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        {
          Cookie: cookie,
        },
      ),
    );

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { pendingTopUp: { id: string } | null; jobPriceCents: number };

    expect(data.pendingTopUp).toBeNull();
    expect(data.jobPriceCents).toBe(13000);
  });

  it("被 Grab 后：不下发 pendingTopUp（库里还留着 pending）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    workerRouteState.instantPayment = false;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        {
          Cookie: cookie,
        },
      ),
    );
    await pendingPriceChangeTopUp(job.id).then((pending) =>
      expect(pending).toBeDefined(),
    );
    await marketplace.grab("worker-1", job.id);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { pendingTopUp: { id: string } | null };

    expect(data.pendingTopUp).toBeNull();
  });

  it("查库次数：open 只多一次 getTopUpsByJobIds，被 Grab 后不查（#1101）", async () => {
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(repoCounted.proxy);
    const job = await publishMyJob(marketplace);
    workerRouteState.instantPayment = false;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const raised = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        {
          Cookie: cookie,
        },
      ),
    )) as Response;
    expect(raised.status).toBe(302);

    const countLoader = async () => {
      repoCounted.reset();
      await requesterJobDetail.loader(
        getDetailLoaderArgs(job.id, { Cookie: cookie }),
      );
      return { ...repoCounted.calls };
    };
    const open = await countLoader();
    expect(open.getTopUpsByJobIds).toBe(1);

    await marketplace.grab("worker-1", job.id);
    const grabbed = await countLoader();
    expect(grabbed.getTopUpsByJobIds).toBeUndefined();
  });
});

describe("/requester/jobs/:jobId action：放弃补付（#2294）", () => {
  // 夹具：关掉立即到账加价（写法同上面 #2124 的 loader 用例），留一笔
  // pending 的 Price Change Top-up；返回提交 abandonTopUp 要用的 cookie。
  async function seedPendingTopUp(routes: Awaited<ReturnType<typeof loadRoutes>>) {
    const { requesterJobDetail, commitLogin, marketplace } = routes;
    const job = await publishMyJob(marketplace);
    workerRouteState.instantPayment = false;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const raised = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        {
          Cookie: cookie,
        },
      ),
    )) as Response;
    expect(raised.status).toBe(302);
    const pending = await pendingPriceChangeTopUp(job.id);
    expect(pending).toBeDefined();
    return { job, cookie, pending: pending! };
  }

  it("放弃补付：Top-up 转 void、PI 取消，302 回本页，「待补付」消失、价格仍是旧价", async () => {
    const routes = await loadRoutes();
    const { requesterJobDetail } = routes;
    const { job, cookie, pending } = await seedPendingTopUp(routes);
    const ledgerBefore = await jobLedger(job.id);
    const cancelSpy = vi.spyOn(
      workerRouteState.gateway!,
      "cancelPaymentIntent",
    );
    expect(pending.paymentIntentId).toBeDefined();

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "abandonTopUp" },
        { Cookie: cookie },
      ),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      `/requester/jobs/${job.id}`,
    );
    // 先取消 PI 再作废（#2293）：取消的是这一笔的 PI。
    expect(cancelSpy).toHaveBeenCalledWith(pending.paymentIntentId);
    expect(await workerRouteState.repo!.getTopUp(pending.id)).toMatchObject({
      status: "void",
    });
    // 价格与账本不动（ADR 0018：补付期间 Job 按旧价开放）。
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
    // 跳回详情页：「待补付」不再下发。
    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { pendingTopUp: unknown };
    expect(data.pendingTopUp).toBeNull();
  });

  it("网关说 PI 已扣款成功（放弃失败）：409 topUpError=abandonFailed，「待补付」仍在、价格不动、不记账", async () => {
    const routes = await loadRoutes();
    const { requesterJobDetail } = routes;
    const { job, cookie, pending } = await seedPendingTopUp(routes);
    // Requester 正在付款的竞态：取消回 succeeded，作废不了（#2293）。
    await workerRouteState.gateway!.succeed(pending.paymentIntentId!);
    const ledgerBefore = await jobLedger(job.id);

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "abandonTopUp" },
        { Cookie: cookie },
      ),
    );

    // 不是 302：页面不跳、「待补付」仍在，只显示一行错误提示。
    expect(result).not.toBeInstanceOf(Response);
    const data = result as {
      data: { topUpError: string };
      init: ResponseInit;
    };
    expect(data.init.status).toBe(409);
    expect(data.data.topUpError).toBe("abandonFailed");
    // Top-up 留 pending（晚到的钱由 confirmTopUp 生效或退回），价格与
    // 账本都不动。
    expect(await workerRouteState.repo!.getTopUp(pending.id)).toMatchObject({
      status: "pending",
    });
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });

  it("补付已被 webhook 推进成 applied 后再放弃（带 topUpId）：409 topUpError=abandonFailed，不静默跳回、价格与账本不动（#3407）", async () => {
    const routes = await loadRoutes();
    const { requesterJobDetail, marketplace } = routes;
    const { job, cookie, pending } = await seedPendingTopUp(routes);
    // webhook 抢先到账（与 webhook 同一命令 confirmTopUp）：价格推进成
    // 新价、写了账本分录。Core 那时再放弃会抛「没有 pending」。
    await marketplace.confirmTopUp(pending.id, pending.paymentIntentId!);
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(13000);
    const ledgerAfterWebhook = await jobLedger(job.id);

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "abandonTopUp", topUpId: pending.id },
        { Cookie: cookie },
      ),
    );

    // 不是 302：页面不跳，409 带机器码让详情页显示「无法放弃」。
    expect(result).not.toBeInstanceOf(Response);
    const data = result as {
      data: { topUpError: string };
      init: ResponseInit;
    };
    expect(data.init.status).toBe(409);
    expect(data.data.topUpError).toBe("abandonFailed");
    // 价格与账本都是 webhook 留下的样子，放弃请求一个字都不动。
    expect(await workerRouteState.repo!.getTopUp(pending.id)).toMatchObject({
      status: "applied",
    });
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(13000);
    expect(await jobLedger(job.id)).toEqual(ledgerAfterWebhook);
    // 详情页不再下发待补付（applied 不下发），提示靠 409 数据渲染。
    const detail = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { pendingTopUp: unknown };
    expect(detail.pendingTopUp).toBeNull();
  });

  // 生效后退满（#3781 / #3782 把补付标成 refunded）：这笔钱入过账、
  // 价格在生效那一刻已经变过，「无法放弃」的提示不能因为之后退了钱就
  // 消失。markTopUpRefunded 把 updatedAt 改成当前时间、appliedAt 原样保留
  // ——只认 status = applied 的话这里会静默 302 跳回本页。
  it("补付生效后又退满（refunded）再放弃（带 topUpId）：和 applied 时一样 409 topUpError=abandonFailed，价格与账本不动（#3780）", async () => {
    const routes = await loadRoutes();
    const { requesterJobDetail, marketplace } = routes;
    const { job, cookie, pending } = await seedPendingTopUp(routes);
    const repo = workerRouteState.repo!;
    // webhook 抢先到账（与 webhook 同一命令 confirmTopUp）：价格推进成
    // 新价、写了账本分录。
    await marketplace.confirmTopUp(pending.id, pending.paymentIntentId!);
    // 之后整笔退满：标成 refunded，生效时刻 appliedAt 留着不动。
    expect(await repo.markTopUpRefunded(pending.id, "re_topup_1")).toBe(true);
    // 前提：状态是 refunded 且生效过（appliedAt 不为空）——只有状态、
    // 没有 appliedAt 的 refunded 走的是另一条用例（幂等回退 302）。
    expect(await repo.getTopUp(pending.id)).toMatchObject({
      status: "refunded",
      appliedAt: expect.any(Date),
    });
    const priceAfterRefund = (await repo.getJob(job.id))!.price;
    const ledgerAfterRefund = await jobLedger(job.id);

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "abandonTopUp", topUpId: pending.id },
        { Cookie: cookie },
      ),
    );

    // 不是 302：页面不跳，和 applied 时一样 409 带机器码。
    expect(result).not.toBeInstanceOf(Response);
    const data = result as {
      data: { topUpError: string };
      init: ResponseInit;
    };
    expect(data.init.status).toBe(409);
    expect(data.data.topUpError).toBe("abandonFailed");
    // 放弃请求一个字都不动：补付仍是 refunded，价格与账本都是提交前的样子。
    expect(await repo.getTopUp(pending.id)).toMatchObject({
      status: "refunded",
    });
    expect((await repo.getJob(job.id))!.price).toBe(priceAfterRefund);
    expect(await jobLedger(job.id)).toEqual(ledgerAfterRefund);
    // 详情页也不下发待补付（refunded 不下发），提示靠 409 数据渲染。
    const detail = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { pendingTopUp: unknown };
    expect(detail.pendingTopUp).toBeNull();
  });

  it("topUpId 指向别的 Job 的 applied 补付：仍 302 回本页，不泄露别人补付的状态（#3407）", async () => {
    const routes = await loadRoutes();
    const { requesterJobDetail, marketplace } = routes;
    const { job, cookie, pending } = await seedPendingTopUp(routes);
    // 本单这笔也先被 webhook 推进成 applied（Core 抛「没有 pending」），
    // 提交时却带别的 Job 的 applied 补付 id：别人的单，409 与否都不能
    // 借这里泄露。
    await marketplace.confirmTopUp(pending.id, pending.paymentIntentId!);
    const other = await publishMyJob(marketplace);
    const raised = (await requesterJobDetail.action(
      formActionArgs(
        other.id,
        { intent: "changePrice", price: "140.00" },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(raised.status).toBe(302);
    const otherPending = await pendingPriceChangeTopUp(other.id);
    expect(otherPending).toBeDefined();
    await marketplace.confirmTopUp(
      otherPending!.id,
      otherPending!.paymentIntentId!,
    );

    const result = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "abandonTopUp", topUpId: otherPending!.id },
        { Cookie: cookie },
      ),
    )) as Response;

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    // 本单这笔照旧是 applied，别的单的补付也没被动过。
    expect(await workerRouteState.repo!.getTopUp(pending.id)).toMatchObject({
      status: "applied",
    });
    expect(
      await workerRouteState.repo!.getTopUp(otherPending!.id),
    ).toMatchObject({ status: "applied" });
  });

  it("topUpId 为空串或查不到：忽略，照旧按幂等回退 302 回本页（#3407）", async () => {
    const routes = await loadRoutes();
    const { requesterJobDetail } = routes;
    const { job, cookie, pending } = await seedPendingTopUp(routes);
    // 先成功放弃（这笔已 void），再带垃圾 topUpId 重复提交。
    const first = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "abandonTopUp" }, { Cookie: cookie }),
    )) as Response;
    expect(first.status).toBe(302);

    for (const topUpId of ["", "no-such-top-up"]) {
      const result = (await requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "abandonTopUp", topUpId },
          { Cookie: cookie },
        ),
      )) as Response;
      expect(result.status).toBe(302);
      expect(result.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    }
    expect(await workerRouteState.repo!.getTopUp(pending.id)).toMatchObject({
      status: "void",
    });
  });

  // 反面（#3780）：没生效就退回的补付状态也是 refunded，但没有
  // appliedAt——钱没入过账、价格没变，没有「无法放弃」可提示。只看状态
  // 列表（refunded 算生效）会把它误判成 409。
  it("没生效就退回的补付（refunded、appliedAt 为空）带 topUpId 再放弃：不受影响，照旧幂等回退 302 回本页（#3780）", async () => {
    const routes = await loadRoutes();
    const { requesterJobDetail } = routes;
    const { job, cookie, pending } = await seedPendingTopUp(routes);
    const repo = workerRouteState.repo!;
    // 一直没到账生效，钱直接退回：pending → refunded，不经过 applied。
    expect(await repo.markTopUpRefunded(pending.id, "re_topup_2")).toBe(true);
    // 前提：状态是 refunded 但从没生效（appliedAt 没有键）。
    expect(await repo.getTopUp(pending.id)).toMatchObject({
      status: "refunded",
    });
    expect((await repo.getTopUp(pending.id))!.appliedAt).toBeUndefined();
    const ledgerBefore = await jobLedger(job.id);

    const result = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "abandonTopUp", topUpId: pending.id },
        { Cookie: cookie },
      ),
    )) as Response;

    // 和 void、查不到一样按幂等成功回本页，不是 409。
    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    expect(await repo.getTopUp(pending.id)).toMatchObject({
      status: "refunded",
    });
    expect((await repo.getJob(job.id))!.price).toBe(12000);
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });

  it("带的 topUpId 已 applied、但本单又有新的 pending 且网关取消抛错：照常抛出，不映射成「已付款」（#3407 审核补充）", async () => {
    const routes = await loadRoutes();
    const { requesterJobDetail, marketplace } = routes;
    const { job, cookie, pending } = await seedPendingTopUp(routes);
    await marketplace.confirmTopUp(pending.id, pending.paymentIntentId!);
    const raisedAgain = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "150.00" },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(raisedAgain.status).toBe(302);
    const second = await pendingPriceChangeTopUp(job.id);
    expect(second).toBeDefined();
    vi.spyOn(
      workerRouteState.gateway!,
      "cancelPaymentIntent",
    ).mockRejectedValueOnce(new Error("gateway down"));

    await expect(
      requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "abandonTopUp", topUpId: pending.id },
          { Cookie: cookie },
        ),
      ),
    ).rejects.toThrow("gateway down");
    expect(await workerRouteState.repo!.getTopUp(second!.id)).toMatchObject({
      status: "pending",
    });
  });

  it("网关取消抛未知错误、这笔仍是 pending：照常抛出，不当成功跳回（#2350 代理验收补充）", async () => {
    const routes = await loadRoutes();
    const { requesterJobDetail } = routes;
    const { job, cookie, pending } = await seedPendingTopUp(routes);
    vi.spyOn(
      workerRouteState.gateway!,
      "cancelPaymentIntent",
    ).mockRejectedValueOnce(new Error("gateway down"));

    await expect(
      requesterJobDetail.action(
        formActionArgs(job.id, { intent: "abandonTopUp" }, { Cookie: cookie }),
      ),
    ).rejects.toThrow("gateway down");
    expect(await workerRouteState.repo!.getTopUp(pending.id)).toMatchObject({
      status: "pending",
    });
  });

  it("重复提交（这笔已不是 pending）：302 回本页，价格与账本不动", async () => {
    const routes = await loadRoutes();
    const { requesterJobDetail } = routes;
    const { job, cookie, pending } = await seedPendingTopUp(routes);
    const first = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "abandonTopUp" },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(first.status).toBe(302);

    // 第二次提交：Core 抛「没有可放弃的 pending」，路由重读后已没有
    // pending → 幂等成功，302 回本页。
    const second = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "abandonTopUp" },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(second.status).toBe(302);
    expect(second.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    expect(await workerRouteState.repo!.getTopUp(pending.id)).toMatchObject({
      status: "void",
    });
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
  });

  it("加价撞上一笔失效的待补付（补付期间降过价）：409 topUpError=abandonFirst，不跳付款页", async () => {
    const routes = await loadRoutes();
    const { requesterJobDetail, marketplace } = routes;
    const { job, cookie } = await seedPendingTopUp(routes);
    // 降价让那笔 pending 失效（11000 + 1000 ≠ 13000），再加价回 130：
    // Core 拒绝沿用（差额对不上，TopUpAlreadyPendingError）。
    const lowered = await marketplace.changeJobPrice(
      "requester-1",
      job.id,
      11_000,
    );
    expect(lowered.kind).toBe("changed");
    const pending = await pendingPriceChangeTopUp(job.id);
    expect(pending).toBeDefined();
    const intentsBefore = topUpIntentCount();

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        {
          Cookie: cookie,
        },
      ),
    );

    // 不是 302 到付款页（那笔已付不出去，付款页也不下发表单）。
    expect(result).not.toBeInstanceOf(Response);
    const data = result as {
      data: { topUpError: string };
      init: ResponseInit;
    };
    expect(data.init.status).toBe(409);
    expect(data.data.topUpError).toBe("abandonFirst");
    // 没有为这次加价另建 PI；那笔 Top-up 仍 pending，价格不动。
    expect(topUpIntentCount()).toBe(intentsBefore);
    expect(await workerRouteState.repo!.getTopUp(pending!.id)).toMatchObject({
      status: "pending",
    });
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(11000);
  });

  it.each([
    { id: "worker-1", label: "Worker" },
    { id: "operator-1", label: "Operator（财务）" },
    { id: "operator-2", label: "Operator（普通运营）" },
  ])(
    "$label 提交 intent=abandonTopUp（页面与 .data 请求）：403，Top-up 仍 pending、不取消 PI",
    async ({ id }) => {
      const routes = await loadRoutes();
      const { requesterJobDetail, commitLogin } = routes;
      const { job, pending } = await seedPendingTopUp(routes);
      // seedWorkerRouteUsers 只建 finance 档的 operator-1：general 档的
      // operator-2 在这里补（requireRole 与权限无关，两种档位都是 403）。
      if (id === "operator-2") {
        await workerRouteState.repo!.createUser({
          id: "operator-2",
          phone: "+64210000005",
          role: "operator",
          operatorPermission: "general",
        });
      }
      const cookie = await commitLogin(new Request("http://x/"), id);
      const cancelSpy = vi.spyOn(
        workerRouteState.gateway!,
        "cancelPaymentIntent",
      );

      for (const url of [
        `http://x/requester/jobs/${job.id}`,
        `http://x/requester/jobs/${job.id}.data`,
      ]) {
        const caught = await catchThrown(() =>
          requesterJobDetail.action(
            formActionArgs(
              job.id,
              { intent: "abandonTopUp" },
              { Cookie: cookie },
              url,
            ),
          ),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      }

      // 门禁挡在网关之前：没有取消 PI，Top-up 仍是 pending，价格不动。
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(await workerRouteState.repo!.getTopUp(pending.id)).toMatchObject({
        status: "pending",
      });
      expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
    },
  );

  it("别人的单（intent=abandonTopUp，页面与 .data 请求）：同样 404，Top-up 不动、不取消 PI", async () => {
    const routes = await loadRoutes();
    const { requesterJobDetail, commitLogin, marketplace } = routes;
    // requester-2 的单：关掉立即到账加价，留一笔 pending 的 Top-up。
    // 先 publishMyJob 铺种子用户（写法同门禁 describe 的别人的单用例）。
    await publishMyJob(marketplace);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await marketplace.publishJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      address: {
        street: "12 Main Street",
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: "1060",
      },
    });
    workerRouteState.instantPayment = false;
    const theirsCookie = await commitLogin(
      new Request("http://x/"),
      "requester-2",
    );
    const raised = (await requesterJobDetail.action(
      formActionArgs(
        theirs.id,
        { intent: "changePrice", price: "130.00" },
        {
          Cookie: theirsCookie,
        },
      ),
    )) as Response;
    expect(raised.status).toBe(302);
    const pending = await pendingPriceChangeTopUp(theirs.id);
    expect(pending).toBeDefined();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const cancelSpy = vi.spyOn(
      workerRouteState.gateway!,
      "cancelPaymentIntent",
    );

    for (const url of [
      `http://x/requester/jobs/${theirs.id}`,
      `http://x/requester/jobs/${theirs.id}.data`,
    ]) {
      const caught = await catchThrown(() =>
        requesterJobDetail.action(
          formActionArgs(
            theirs.id,
            { intent: "abandonTopUp" },
            { Cookie: cookie },
            url,
          ),
        ),
      );
      // 沿用归属门口径：别人的单一律 404，不泄露 Job 存在。
      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      expect(JSON.stringify(caught)).not.toContain("Someone else's job");
    }

    expect(cancelSpy).not.toHaveBeenCalled();
    expect(await workerRouteState.repo!.getTopUp(pending!.id)).toMatchObject({
      status: "pending",
    });
    expect(
      (await workerRouteState.repo!.getJob(theirs.id))!.price,
    ).toBe(9000);
  });
});

describe("/requester/jobs/:jobId action：改价（#394）", () => {
  it("降价：302 回本页，价格更新、账本记两笔退款差额、不向网关收款", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "110.00" },
        {
          Cookie: cookie,
        },
      ),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(11000);
    // 价差 -1000、费差 -50（11000 的费率重算是 550，已收 600）。
    expect(await jobLedger(job.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          memo: "Refund Secured Amount",
          amount: 1000,
        }),
        expect.objectContaining({ memo: "Refund Service Fee", amount: 50 }),
      ]),
    );
    // 降价不调网关：只有发布那笔扣款。
    expect(topUpIntentCount()).toBe(0);
  });

  it("加价：302 回本页，Top-up 的 PI 收价差 + 费差 + 支付手续费（Fake 网关立即到账），账本记三笔补付（#2964）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        {
          Cookie: cookie,
        },
      ),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(13000);
    // 价差 1000 + 费差 50（13000 的费率重算是 650，已收 600）+
    // paymentFee = 1050 × 2.7% = 28.35 → 28 + 30 = 58，建一笔 Top-up
    // 的 PI，金额三项合计 1108（#2041：加价不再离线扣款）。
    expect(
      workerRouteState
        .gateway!.paymentIntents.filter((intent) => intent.topUpId !== undefined)
        .map((intent) => ({ jobId: intent.jobId, amount: intent.amount })),
    ).toEqual([{ jobId: job.id, amount: 1108 }]);
    expect(await jobLedger(job.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ memo: "Secured Amount", amount: 1000 }),
        expect.objectContaining({ memo: "Service Fee", amount: 50 }),
        // 支付手续费 58 与发布那笔（370）金额不同，能区分是加价补的。
        expect.objectContaining({ memo: "Payment Fee", amount: 58 }),
      ]),
    );
  });

  // #2124：加价只记待补付（#2041，ADR 0018）时跳付款页的 ?topUp= 分支，
  // 不再 302 回本页。关掉 #2123 在夹具加的 instantPayment 开关留一笔
  // pending 的 Top-up（写法同 requester.jobs.$jobId.pay.test.ts）。
  it("加价（关掉立即到账）：302 到这笔 Top-up 的付款页 ?topUp=，价格不动、账本不记补付", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    workerRouteState.instantPayment = false;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = await jobLedger(job.id);

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        {
          Cookie: cookie,
        },
      ),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    // 跳付款页（#2123 的 ?topUp= 分支）：参数是库里 pending 的那一笔。
    const pending = await pendingPriceChangeTopUp(job.id);
    expect(response.headers.get("Location")).toBe(
      `/requester/jobs/${job.id}/pay?topUp=${pending!.id}`,
    );
    // 只记了待补付（ADR 0018）：价格、账本都还是旧的。
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
    expect(topUpIntentCount()).toBe(1);
  });

  it("已有另一笔待补付且新价不同（TopUpAlreadyPendingError）：409 topUpError=pendingFirst 带那笔的新价，不跳付款页、不另建 PI、账本不变", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    workerRouteState.instantPayment = false;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    // 第一笔：改到 130 记 pending 的 Top-up、建它的 PI。
    const first = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        {
          Cookie: cookie,
        },
      ),
    )) as Response;
    expect(first.status).toBe(302);
    const intentsAfterFirst = topUpIntentCount();
    expect(intentsAfterFirst).toBe(1);
    const ledgerBefore = await jobLedger(job.id);

    // 再改到 140：Core 拒绝沿用（ADR 0018 一次只有一笔），且目标价与
    // 那笔待补付不同——留在详情页 409 提示先付款或放弃，不静默跳到
    // 130 那笔的付款页（PCH-007）。
    const second = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "140.00" },
        {
          Cookie: cookie,
        },
      ),
    );

    expect(second).not.toBeInstanceOf(Response);
    const conflict = second as {
      data: { topUpError: string; pendingNewPrice: number };
      init: ResponseInit;
    };
    expect(conflict.init.status).toBe(409);
    expect(conflict.data.topUpError).toBe("pendingFirst");
    // 提示带的是那笔待补付的目标价（13000），不是这次输入的 140。
    expect(conflict.data.pendingNewPrice).toBe(13000);
    // 没有为第二次加价另建 PI；价格不动、仍只有第一笔 pending 的
    // Top-up、账本不变（不建第二笔补付）。
    expect(topUpIntentCount()).toBe(intentsAfterFirst);
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
    const topUps = (
      await workerRouteState.repo!.getTopUpsByJobIds([job.id])
    ).get(job.id)!;
    expect(topUps).toHaveLength(1);
    expect(topUps.map((topUp) => topUp.status)).toEqual(["pending"]);
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });

  it("同一价格再提交（撞上目标价相同的待补付）：仍 302 到同一笔的付款页，不另建 Top-up", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    workerRouteState.instantPayment = false;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = await jobLedger(job.id);
    const first = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        {
          Cookie: cookie,
        },
      ),
    )) as Response;
    expect(first.status).toBe(302);
    const firstLocation = new URL(first.headers.get("Location")!, "http://x");
    expect(firstLocation.pathname).toBe(`/requester/jobs/${job.id}/pay`);
    const intentsAfterFirst = topUpIntentCount();
    expect(intentsAfterFirst).toBe(1);

    // 重复提交同一价格：Core 沿用那笔待补付（差额、手续费都对得上，
    // 不抛 TopUpAlreadyPendingError），照旧跳同一笔的付款页继续付款。
    const repeat = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        {
          Cookie: cookie,
        },
      ),
    )) as Response;

    expect(repeat.status).toBe(302);
    const repeatLocation = new URL(repeat.headers.get("Location")!, "http://x");
    expect(repeatLocation.pathname).toBe(`/requester/jobs/${job.id}/pay`);
    expect(repeatLocation.searchParams.get("topUp")).toBe(
      firstLocation.searchParams.get("topUp"),
    );
    // 不另建 Top-up 或 PI；价格不动、那笔仍 pending、账本不变。
    expect(topUpIntentCount()).toBe(intentsAfterFirst);
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
    expect(
      (await workerRouteState.repo!.getTopUpsByJobIds([job.id]))
        .get(job.id)!
        .map((topUp) => topUp.status),
    ).toEqual(["pending"]);
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });

  it("收款开关关着时加价：400 priceIncreaseUnavailable，不扣款、不记账、价格不动", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    workerRouteState.paymentCollectionAvailable = false;
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    const result = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        {
          Cookie: cookie,
        },
      ),
    )) as {
      data: { fieldErrors: { price: string }; priceValue: string };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.price).toBe("priceIncreaseUnavailable");
    expect(result.data.priceValue).toBe("130.00");
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
    expect(topUpIntentCount()).toBe(0);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it("#1452：dev 走 Stripe 网关（PAYMENT_GATEWAY 置空、sk_test_ 假值）时收款开关打开：加价放行，302 到付款页 ?topUp=（#1993 拆 1/3）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    workerRouteState.instantPayment = false;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = await jobLedger(job.id);
    try {
      // 模拟「Stripe 网关、非 Fake」：收款开关按真实实现给出 true（密钥
      // 配齐、dev 放行测试密钥）。
      workerRouteState.paymentCollectionAvailable =
        await realCollectionAvailableWithStripeGateway();
      expect(workerRouteState.paymentCollectionAvailable).toBe(true);

      const result = await requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "changePrice", price: "130.00" },
          {
            Cookie: cookie,
          },
        ),
      );

      expect(result).toBeInstanceOf(Response);
      const response = result as Response;
      expect(response.status).toBe(302);
      const pending = await pendingPriceChangeTopUp(job.id);
      expect(response.headers.get("Location")).toBe(
        `/requester/jobs/${job.id}/pay?topUp=${pending!.id}`,
      );
      // 只记了待补付（ADR 0018）：价格、账本都还是旧的。
      expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
      expect(await jobLedger(job.id)).toEqual(ledgerBefore);
      expect(topUpIntentCount()).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("新价等于原价：400 priceUnchanged，不动数据", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    const result = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "120.00" },
        {
          Cookie: cookie,
        },
      ),
    )) as {
      data: { fieldErrors: { price: string } };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.price).toBe("priceUnchanged");
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  // 金额是不可信输入：共用恶意用例集逐类别断言（#394 验收标准 2），
  // 金额字段另加全角数字近形（fullWidthDigits）。
  it.each([
    ...controlChars,
    ...slashBackslash,
    ...protocolAndAt,
    ...nonAsciiLookalikes,
    ...emptyAndLong,
    ...fullWidthDigits,
  ])("非法新价（$label）：400 invalidPrice，不扣款、不记账", async ({ value }) => {
    const route = await loadRoutes();
    const job = await publishMyJob(route.marketplace);

    await expectInvalidPriceRejected(route, job, value);
  });

  it.each([
    { price: "-50.00", label: "负数" },
    { price: "150.505", label: "三位小数" },
    { price: "1000000.01", label: "超上限" },
    { price: "0", label: "价格 0" },
    { price: "1e3", label: "科学计数法" },
  ])("边界外新价（$label）：返回对应字段错误，不动数据", async ({ price }) => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    const result = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "changePrice", price }, {
        Cookie: cookie,
      }),
    )) as {
      data: { fieldErrors: { price: string } };
      init: ResponseInit;
    };
    const expected: Record<string, string> = {
      "-50.00": "invalidPrice",
      "150.505": "invalidPrice",
      "1000000.01": "priceTooHigh",
      "0": "priceNotPositive",
      "1e3": "invalidPrice",
    };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.price).toBe(expected[price]);
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
    expect(topUpIntentCount()).toBe(0);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it("price 字段不是字符串（缺字段）：400 invalidPrice，不动数据", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "changePrice" }, { Cookie: cookie }),
    )) as {
      data: { fieldErrors: { price: string } };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.price).toBe("invalidPrice");
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
  });

  it("price 字段是 File：400 invalidPrice，不调命令", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const form = new FormData();
    form.set("intent", "changePrice");
    form.set("price", new File(["150"], "price.txt"));

    const result = (await requesterJobDetail.action({
      request: new Request(`http://x/requester/jobs/${job.id}`, {
        method: "post",
        headers: { Origin: "http://x", Cookie: cookie },
        body: form,
      }),
      params: { jobId: job.id },
      context: {},
    } as Route.ActionArgs)) as {
      data: { fieldErrors: { price: string } };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.price).toBe("invalidPrice");
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
  });

  it("已被 Grab：伪造 POST 返回 409（conflict + intent），不回显 Core 的英文 message、不动数据", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    const result = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "110.00" },
        {
          Cookie: cookie,
        },
      ),
    )) as {
      data: { conflict: boolean; intent?: string };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(409);
    // 状态真的变了（已被抢）：reason 是 phase（#3435），不带当前价，
    // 页面仍用原来的通用 editConflict 文案（渲染测试另断言）。
    expect(result.data).toEqual({
      conflict: true,
      intent: "changePrice",
      reason: "phase",
    });
    expect(JSON.stringify(result)).not.toContain("cannot");
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
    expect(topUpIntentCount()).toBe(0);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it.each(["delete", "", "ACCEPT"])(
    "未知 intent（%s）：400，不动数据",
    async (intent) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      const job = await publishMyJob(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const ledgerBefore = (await jobLedger(job.id)).length;

      const caught = await catchThrown(() =>
        requesterJobDetail.action(
          formActionArgs(job.id, { intent }, { Cookie: cookie }),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
      expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
      expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
    },
  );

  it("intent 是 File：400，不动数据", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const form = new FormData();
    form.set("intent", new File(["cancel"], "intent.txt"));

    const caught = await catchThrown(() =>
      requesterJobDetail.action({
        request: new Request(`http://x/requester/jobs/${job.id}`, {
          method: "post",
          headers: { Origin: "http://x", Cookie: cookie },
          body: form,
        }),
        params: { jobId: job.id },
        context: {},
      } as Route.ActionArgs),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe("open");
  });

  it("降价与降价并发：落败方重读价格已变 → 409 conflict（changePrice），不 500、不动数据（PCH-018）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;
    const repo = workerRouteState.repo!;
    // 并发注入在 Core 的写库方法里（Core 自己会重读 Job，注入在命令层
    // 测不到落败分支）：先还原原方法，再让并发降价（100.00）先赢，最后
    // 用旧前置条件（price 120.00）调原方法 → 返回 undefined → Core 抛
    // is no longer open。不还原会把并发降价也弄成抛错或递归。
    const original = repo.transitionOpenJobWithEntries.bind(repo);
    repo.transitionOpenJobWithEntries = async (
      ...args: Parameters<typeof original>
    ) => {
      repo.transitionOpenJobWithEntries = original;
      await marketplace.changeJobPrice("requester-1", job.id, 10000);
      return original(...args);
    };
    try {
      const result = (await requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "changePrice", price: "110.00" },
          { Cookie: cookie },
        ),
      )) as {
        data: { conflict: boolean; intent?: string };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(409);
      // 状态仍是 open、价格被并发方改走（PCH-018）：reason 是 price，
      // 带服务端重读的当前价 10000（#3435）。
      expect(result.data).toEqual({
        conflict: true,
        intent: "changePrice",
        reason: "price",
        currentPrice: 10000,
      });
      expect(JSON.stringify(result)).not.toContain("no longer open");
    } finally {
      repo.transitionOpenJobWithEntries = original;
    }
    // 落败方不动数据：价格是并发方写的 100.00；账本只多并发降价自己的
    // 两条退款分录（Secured Amount 20.00 + Service Fee 差额），没有别的。
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(10000);
    const entries = await jobLedger(job.id);
    expect(entries).toHaveLength(ledgerBefore + 2);
    const added = entries.slice(ledgerBefore);
    expect(
      added
        .filter((entry) => entry.memo === "Refund Secured Amount")
        .map((entry) => entry.amount),
    ).toEqual([2000]);
    expect(added.some((entry) => entry.memo === "Refund Service Fee")).toBe(
      true,
    );
  });

  // #3201：改价并发落败按「页面确认时的旧价」拒绝（#784），不用 Core
  // 重读到的价格重新判断加价降价——降价请求（降到 70）不会变成加价、
  // 留下待补付的 Top-up（#3134 验收发现的原始场景）。
  it("并发降价在 action 读价之后、Core 重读之前生效：Core 抛 JobPriceChangedError → 409 conflict，不建 Top-up（#3201）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    // 不关立即到账，落败方（改坏时）记下的 Top-up 会被立刻生效，断言
    // 不到「不留 pending」。
    workerRouteState.instantPayment = false;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;
    const repo = workerRouteState.repo!;
    // 注入点在 repo.getJob（Core changeJobPrice 自己会重读）：第一次是
    // action 归属门的读（价格还是 120，与 expectedPrice 一致），原样
    // 放行；第二次是 Core 的重读——先还原，让并发降价（60）先赢，再把
    // 新价读出去。不还原会把并发调用也注入成递归。
    const original = repo.getJob.bind(repo);
    let actionRead = false;
    repo.getJob = async (...args: Parameters<typeof original>) => {
      if (!actionRead) {
        actionRead = true;
        return original(...args);
      }
      repo.getJob = original;
      await marketplace.changeJobPrice("requester-1", job.id, 6000);
      return original(...args);
    };
    try {
      const result = (await requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "changePrice", price: "70.00", expectedPrice: "12000" },
          { Cookie: cookie },
        ),
      )) as {
        data: { conflict: boolean; intent?: string };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(409);
      // Core 抛 JobPriceChangedError（#3201）：reason 是 price，当前价
      // 用错误上的 recordedPrice（Core 重读到的 6000，#3435）。
      expect(result.data).toEqual({
        conflict: true,
        intent: "changePrice",
        reason: "price",
        currentPrice: 6000,
      });
      // 不回显 Core 的英文 message（「… cents, now …」）。
      expect(JSON.stringify(result)).not.toContain("cents, now");
    } finally {
      repo.getJob = original;
    }
    // 落败方不动数据：价格是并发方写的 60.00；没有 Top-up 的收款意图、
    // 没有 pending 的 price_change Top-up；账本只多并发降价自己的两条
    // 退款分录，落败方一条没写。
    expect((await repo.getJob(job.id))!.price).toBe(6000);
    expect(topUpIntentCount()).toBe(0);
    expect(await pendingPriceChangeTopUp(job.id)).toBeUndefined();
    const entries = await jobLedger(job.id);
    expect(entries).toHaveLength(ledgerBefore + 2);
    expect(entries.slice(ledgerBefore).map((entry) => entry.memo).sort()).toEqual(
      ["Refund Secured Amount", "Refund Service Fee"],
    );
  });

  it("并发降价在提交前已生效（页面按 120 确认、action 读到 60）：409 conflict，不建 Top-up（#3201）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    workerRouteState.instantPayment = false;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    // 并发方先赢：120 → 60。
    await marketplace.changeJobPrice("requester-1", job.id, 6000);
    const ledgerBefore = (await jobLedger(job.id)).length;

    const result = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "70.00", expectedPrice: "12000" },
        { Cookie: cookie },
      ),
    )) as {
      data: { conflict: boolean; intent?: string };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(409);
    // 并发改价在提交前已生效（#3201）：reason 是 price，当前价是 action
    // 自己读到的 6000（#3435）。
    expect(result.data).toEqual({
      conflict: true,
      intent: "changePrice",
      reason: "price",
      currentPrice: 6000,
    });
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(6000);
    expect(topUpIntentCount()).toBe(0);
    expect(await pendingPriceChangeTopUp(job.id)).toBeUndefined();
    // 409 在扣款、记账之前返回：账本只有并发降价自己的分录。
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  // expectedPrice 是不可信输入（#3201）：存在但不合法 400，不动任何
  // 数据（代表值即可，parseExpectedPriceCents 本身已在
  // app/core/expected-price.test.ts 接过整套用例集）。字段缺失保持
  // 现状：本文件其余改价用例都不带这个字段，行为不变。
  const invalidExpectedPrices: { label: string; value: string | File }[] = [
    { label: "TAB", value: "\t" },
    { label: "LF", value: "\n" },
    { label: "CR", value: "\r" },
    { label: "NUL", value: "\u0000" },
    { label: "DEL", value: "\u007F" },
    { label: "反斜杠", value: "\\" },
    { label: "// 开头", value: "//12000" },
    { label: "全角数字", value: "１２０００" },
    { label: "空串", value: "" },
    { label: "超长串", value: "1".repeat(10_000) },
    { label: "负数", value: "-12000" },
    { label: "小数", value: "120.00" },
    { label: "前导零", value: "012000" },
    { label: "非字符串（File）", value: new File(["12000"], "expected.txt") },
  ];
  it.each(invalidExpectedPrices)(
    "expectedPrice 不合法（$label）→ 400，价格、账本、top_ups 都不变（#3201）",
    async ({ value }) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      const job = await publishMyJob(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const ledgerBefore = (await jobLedger(job.id)).length;
      const form = new FormData();
      form.set("intent", "changePrice");
      form.set("price", "70.00");
      form.set("expectedPrice", value);

      const result = (await requesterJobDetail.action({
        request: new Request(`http://x/requester/jobs/${job.id}`, {
          method: "post",
          headers: { Origin: "http://x", Cookie: cookie },
          body: form,
        }),
        params: { jobId: job.id },
        context: {},
      } as Route.ActionArgs)) as {
        data: { invalidExpectedPrice?: boolean };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data.invalidExpectedPrice).toBe(true);
      // 不动任何数据：价格、账本、Top-up 与收款意图全都不变。
      expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
      expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
      expect(topUpIntentCount()).toBe(0);
      expect(await pendingPriceChangeTopUp(job.id)).toBeUndefined();
    },
  );
});

// #3007：详情页价格区的「支付手续费」是这张单所有成功付款实际收取的
// 支付手续费之和（首付款与各笔改价 Top-up 到账都写同名 "Payment Fee"
// memo，求和），三项合计等于发单方实付。
describe("/requester/jobs/:jobId loader：支付手续费按实际已收合计（#3007）", () => {
  it("加价 Top-up 到账的单：支付手续费是首付款与 Top-up 两笔之和（370 + 87 = 457），三项合计等于实付", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    // 加价 $120 → $140（Fake 网关立即到账、自动入账）：差额 2000 +
    // Service Fee 差 100，paymentFee = 2100 × 2.7% = 56.7 → 57，加固定
    // 30 分 = 87。
    const raised = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "140.00" },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(raised.status).toBe(302);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      jobPriceCents: number;
      serviceFeeCents: number;
      paymentFeeCents: number;
    };

    expect(data.paymentFeeCents).toBe(457);
    expect(data.serviceFeeCents).toBe(700);
    // 价格区三项合计 = 发单方实付（两笔 PaymentIntent 之和）。
    expect(data.jobPriceCents + data.serviceFeeCents + data.paymentFeeCents).toBe(
      15157,
    );
  });

  it("降价（不退支付手续费）的单：支付手续费仍是首付款那笔 370", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const lowered = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "110.00" },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(lowered.status).toBe(302);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      jobPriceCents: number;
      serviceFeeCents: number;
      paymentFeeCents: number;
    };

    // 降价只退 Secured 与 Service Fee 差额（FEE 净额 600 − 50 = 550），
    // 不产生 PAYMENT_FEE 分录，支付手续费不变。
    expect(data.paymentFeeCents).toBe(370);
    expect(data.serviceFeeCents).toBe(550);
    expect(data.jobPriceCents).toBe(11000);
  });

  it("旧快照没有 paymentFeeRate（平台承担）的单：支付手续费为 0，不渲染这一行", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const snapshot = snapshotOf(
      PRESET_CATEGORIES.find((category) => category.id === "general-repair")!,
    );
    delete snapshot.paymentFeeRate;
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!, snapshot);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { paymentFeeCents: number };

    // 没有支付手续费分录，为 0（price-breakdown 判 > 0 才渲染这一行）。
    expect(data.paymentFeeCents).toBe(0);
  });
});

describe("/requester/jobs/:jobId action：取消（#394）", () => {
  it("取消：302 回本页，Job 变 cancelled、账本记整单退款、不向网关收款", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
      "cancelled",
    );
    // 整单退款（#11 人的决定：Grab 前取消含 Service Fee）。
    expect(await jobLedger(job.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          memo: "Refund Secured Amount",
          amount: 12000,
        }),
        expect.objectContaining({ memo: "Refund Service Fee", amount: 600 }),
      ]),
    );
    expect(topUpIntentCount()).toBe(0);
  });

  it("已取消：伪造 POST 返回 409（conflict + intent），不再退款", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.cancelJob("requester-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    const result = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }),
    )) as {
      data: { conflict: boolean; intent?: string };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    expect(result.data.intent).toBe("cancel");
    expect(JSON.stringify(result)).not.toContain("cannot");
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it("已被 Grab：伪造 POST 照常取消（#632）——302 跳回详情，Job 转 cancelled、Assignment 转 withdrawn，只退 Job 价格（Service Fee 不退）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    expect(await assignmentStatus(grabbed.id)).toBe("withdrawn");
    // 只追加一笔 Refund（Job 价格 12_000），Service Fee 不退
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore + 1);
    expect((await jobLedger(job.id)).at(-1)).toEqual({
      memo: "Refund",
      amount: 12_000,
    });
  });

  it("evidenceSubmitted：POST intent=cancel 得 409（conflict + intent），不是 500、不动账（#784）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    const result = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }),
    )) as {
      data: { conflict: boolean; intent?: string };
      init: ResponseInit;
    };

    // evidenceSubmitted 已不能取消（canCancel 只到 checkedIn）：冲突提示
    // 而不是把 Core 的错冒成 500；Job 仍 grabbed、Assignment 仍
    // evidenceSubmitted、账本不动。
    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    expect(result.data.intent).toBe("cancel");
    expect(JSON.stringify(result)).not.toContain("cannot");
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
      "grabbed",
    );
    expect(await assignmentStatus(assignment.id)).toBe("evidenceSubmitted");
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  // #3539：取消 catch 里的重读不再整表 listAssignments，换成
  // listAssignmentsForJobs([job.id])。换上计数仓库后，加 100 条别的 Job
  // 的 Assignment 前后整份 repo 调用表一致——回归成整表读时变红。
  it("取消出错重读不再整表读取（#3539）：加 100 条别的 Job 的 Assignment 前后整份 repo 调用一致；listAssignments 0 次，listAssignmentsForJobs 只收本 Job", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;
    // 计数代理换上后，路由侧的直读（开头 loadRequesterJobAccess 与 catch
    // 里的重读）都走代理；marketplace 造数命令已捕获原仓库，不计入。
    const repo = workerRouteState.repo!;
    const counted = countingProxy(repo);
    workerRouteState.repo = counted.proxy;
    const forJobsSpy = vi.spyOn(repo, "listAssignmentsForJobs");
    const runAction = async () => {
      counted.reset();
      return (await requesterJobDetail.action(
        formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }),
      )) as {
        data: { conflict: boolean; intent?: string };
        init: ResponseInit;
      };
    };

    const first = await runAction();
    // evidenceSubmitted 不能取消：走 catch 的重读，409 conflict。
    expect(first.init.status).toBe(409);
    expect(first.data.intent).toBe("cancel");
    const few = { ...counted.calls };
    // access 读 1 次 + Core cancelJob 自己的核对读 1 次（#3299 起按 Job）
    // + catch 重读 1 次，全是按 Job 读；整表 listAssignments 0 次。
    expect(few.listAssignmentsForJobs).toBe(3);
    expect(few.listAssignments).toBeUndefined();

    // 100 条别的 Job 的 Assignment：别的 Requester 的单（不该进 jobIds）
    // 逐张被 worker-noise 直接走仓库层 Grab，slot 错开时间窗（#479 的
    // 重叠拦截按工人算）。
    for (const slot of Array.from({ length: 100 }, (_, i) => i + 1)) {
      const offset = slot * 3 * 3_600_000;
      const otherJob = await repo.saveJob({
        requesterId: "requester-noise",
        title: `Someone else's job ${slot}`,
        description: { text: "Not yours", lang: "en" },
        price: 9000,
        timeWindow: {
          start: new Date(new Date("2027-02-08T20:00:00Z").getTime() + offset),
          end: new Date(new Date("2027-02-08T22:00:00Z").getTime() + offset),
        },
        status: "open",
        publishedAt: new Date("2027-01-01T00:00:00Z"),
      });
      const claimed = await repo.claimJob(
        otherJob.id,
        "worker-noise",
        new Date("2027-02-09T00:00:00Z"),
      );
      if (claimed === undefined) {
        throw new Error(`claimJob(第 ${slot} 张) 意外返回 undefined`);
      }
    }

    const again = await runAction();
    expect(again.init.status).toBe(409);
    const many = { ...counted.calls };
    expect(many).toEqual(few);
    // 传入的 jobIds 每次都只有本 Job（两轮各 3 次），100 张别人的单不在里面。
    expect(forJobsSpy.mock.calls.map((call) => call[0])).toEqual([
      [job.id],
      [job.id],
      [job.id],
      [job.id],
      [job.id],
      [job.id],
    ]);
    // 失败路径无副作用：账本没动。
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it("Grab 后取消时其他错误不被吞成 409：cancelJob 抛错且状态仍可取消 → 原样抛出（#784）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;
    // 让 Core 的 cancelJob 在写入前抛一个与状态无关的错（存储故障一类）：
    // 路由与测试共用 workerRouteState.repo，包住取消要写的那个方法。
    // Assignment 仍是 grabbed——重读后仍可取消，不能把这种错吞成 409
    //（去掉「重读后仍可取消才 409」的判断，本用例会红：旧逻辑对 Grab
    // 后的任何错误都返回 409）。
    const repo = workerRouteState.repo!;
    const original = repo.transitionAssignmentAndJobWithEntries.bind(repo);
    repo.transitionAssignmentAndJobWithEntries = async () => {
      throw new Error("storage exploded");
    };
    try {
      const caught = await catchThrown(() =>
        requesterJobDetail.action(
          formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }),
        ),
      );
      expect((caught as Error).message).toBe("storage exploded");
    } finally {
      repo.transitionAssignmentAndJobWithEntries = original;
    }
    // 状态没被动过：Job 仍 grabbed、Assignment 仍 grabbed、账本不动。
    expect((await repo.getJob(job.id))!.status).toBe("grabbed");
    expect(await assignmentStatus(grabbed.id)).toBe("grabbed");
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });
});

describe("/requester/jobs/:jobId：取消确认块的阶段核对（#784 审查）", () => {
  /** 推进时钟到时间窗内、带定位签到：Call-out Fee 4000（写法同上面
   * checkedIn 预估用例）。 */
  async function checkInInWindow(
    marketplace: Marketplace,
    assignmentId: string,
  ) {
    workerRouteState.clock!.advance(36.25 * 3600_000);
    await marketplace.checkIn("worker-1", assignmentId, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
      location: {
        lat: -36.8485,
        lng: 174.7633,
        accuracyM: 25,
        capturedAt: workerRouteState.clock!.now(),
      },
    });
  }

  async function cancelPhaseOf(
    requesterJobDetail: Awaited<
      ReturnType<typeof loadRoutes>
    >["requesterJobDetail"],
    jobId: string,
    cookie: string,
  ) {
    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { canCancel: boolean; cancelPhase: string | null };
    return data;
  }

  it("loader 下发 cancelPhase：open → open、grabbed → grabbed、checkedIn → checkedIn", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    expect(
      await cancelPhaseOf(requesterJobDetail, job.id, cookie),
    ).toMatchObject({
      canCancel: true,
      cancelPhase: "open",
    });
    const grabbed = await marketplace.grab("worker-1", job.id);
    expect(
      (await cancelPhaseOf(requesterJobDetail, job.id, cookie)).cancelPhase,
    ).toBe("grabbed");
    await checkInInWindow(marketplace, grabbed.id);
    expect(
      (await cancelPhaseOf(requesterJobDetail, job.id, cookie)).cancelPhase,
    ).toBe("checkedIn");
  });

  it("evidenceSubmitted：canCancel false、cancelPhase null（不多放取消入口）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    expect(
      await cancelPhaseOf(requesterJobDetail, job.id, cookie),
    ).toMatchObject({
      canCancel: false,
      cancelPhase: null,
    });
  });

  it("cancelled：canCancel false、cancelPhase null", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.cancelJob("requester-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    expect(
      await cancelPhaseOf(requesterJobDetail, job.id, cookie),
    ).toMatchObject({
      canCancel: false,
      cancelPhase: null,
    });
  });

  it("打开页面时还没签到、提交前 Worker 已签到：409 cancelStale，不取消、不付 Call-out Fee；重读后按新阶段确认才取消", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const seen = await cancelPhaseOf(requesterJobDetail, job.id, cookie);
    expect(seen.cancelPhase).toBe("grabbed");

    await checkInInWindow(marketplace, grabbed.id);
    const ledgerBefore = (await jobLedger(job.id)).length;

    const stale = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "cancel", cancelPhase: seen.cancelPhase! },
        { Cookie: cookie },
      ),
    )) as { data: { conflict: boolean; intent?: string }; init: ResponseInit };
    expect(stale.init.status).toBe(409);
    expect(stale.data).toEqual({
      conflict: true,
      intent: "cancelStale",
      reason: "phase",
    });
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
      "grabbed",
    );
    expect(await assignmentStatus(grabbed.id)).toBe("checkedIn");
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);

    const fresh = await cancelPhaseOf(requesterJobDetail, job.id, cookie);
    expect(fresh.cancelPhase).toBe("checkedIn");
    const done = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "cancel", cancelPhase: fresh.cancelPhase! },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(done.status).toBe(302);
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
      "cancelled",
    );
  });

  it("打开页面时还是 open、提交前已被 Grab：409 cancelStale，Job 仍 grabbed、账本不动", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    await marketplace.grab("worker-1", job.id);
    const ledgerBefore = (await jobLedger(job.id)).length;

    const stale = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "cancel", cancelPhase: "open" },
        { Cookie: cookie },
      ),
    )) as { data: { conflict: boolean; intent?: string }; init: ResponseInit };
    expect(stale.init.status).toBe(409);
    expect(stale.data.intent).toBe("cancelStale");
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
      "grabbed",
    );
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it("批准过 Variation 后：预估退款 + Call-out Fee = 托管净额（价格 + 追加），且与实际取消结果一致", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    // 走 publishMyJob（发布时扣款进 SECURED）：seedPendingVariation 的
    // Job 是直写仓库的，托管里只有追加的那笔。
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    await checkInInWindow(marketplace, grabbed.id);
    await marketplace.proposeVariation("worker-1", grabbed.id, {
      amount: 2500,
      note: { text: "Stairs", lang: "en" },
    });
    await marketplace.approveVariation("requester-1", grabbed.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      cancelPhase: string | null;
      cancelCallOutFeeCents: number | null;
      cancelRefundCents: number | null;
    };
    expect(data.cancelPhase).toBe("checkedIn");
    // 托管净额 = 12000 + 追加 2500，不能按 job.price 推算。
    expect(data.cancelRefundCents! + data.cancelCallOutFeeCents!).toBe(14500);

    const done = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "cancel", cancelPhase: "checkedIn" },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(done.status).toBe(302);
    const after = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      postGrabCancel: { refundCents: number; callOutFeeCents: number } | null;
    };
    expect(after.postGrabCancel).toMatchObject({
      refundCents: data.cancelRefundCents,
      callOutFeeCents: data.cancelCallOutFeeCents,
    });
  });

  it("已批准 Variation（2510）后在 Grab 后取消：postGrabCancel 三项精确等于账本（#1065，ADR 0004）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    await checkInInWindow(marketplace, grabbed.id);
    // 2510 在 12000 的单上合法（#642 累计上限是 Job 价格）。
    await marketplace.proposeVariation("worker-1", grabbed.id, {
      amount: 2510,
      note: { text: "Extra trips", lang: "en" },
    });
    await marketplace.approveVariation("requester-1", grabbed.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    // 取消前：Grab 后弹窗的「Payment Fee (not refunded)」取 PAYMENT_FEE
    // 净额（netForJob），含 Variation Payment Fee：370 + 101 = 471（#3020）。
    const before = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { cancelPaymentFeeNetCents: number | null };
    expect(before.cancelPaymentFeeNetCents).toBe(471);
    const cancelled = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "cancel", cancelPhase: "checkedIn" },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(cancelled.status).toBe(302);

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      postGrabCancel: {
        refundCents: number;
        callOutFeeCents: number;
        serviceFeeCents: number;
        paymentFeeCents: number;
      } | null;
    };

    // 托管净额 = 12000 + 2510（FEE 不进 SECURED）：Call-out Fee 4000，
    // 余额 10510 退回；Service Fee = 发布时 600 + 追加 2510×5%（126）=
    // 726，是 FEE 账户净额（to FEE 加、from FEE 减，同 job-rows 的
    // 口径），Grab 后一律不退（ADR 0004）。三项用 toEqual 精确断言，
    // 多退或少退一分都变红。
    const entries = await workerRouteState.repo!.listLedgerEntries();
    const feeNet = entries
      .filter((e) => e.jobId === job.id && e.to === "FEE")
      .reduce((sum, e) => sum + e.amount, 0) -
      entries
        .filter((e) => e.jobId === job.id && e.from === "FEE")
        .reduce((sum, e) => sum + e.amount, 0);
    expect(data.postGrabCancel).toEqual({
      refundCents: 10510,
      callOutFeeCents: 4000,
      serviceFeeCents: 726,
      // 支付手续费 = PAYMENT_FEE 账户净额（netForJob，#3020）：发布时
      // 370 + Variation 补付时写的 "Variation Payment Fee" 101 = 471，
      // Grab 后都不退（ADR 0033 §6），与 Service Fee 用 FEE 净额同口径。
      paymentFeeCents: 471,
      // 网关退款没推进：应退金额全部处理中（#1876）。
      refundedCents: 0,
      processingCents: 10510,
      notAutoRefundedCents: 0,
    });
    expect(
      data.postGrabCancel!.refundCents + data.postGrabCancel!.callOutFeeCents,
    ).toBe(14510);
    // 退回 + Call-out Fee 等于托管净额（转入 SECURED:<jobId> 的合计），且大于
    // job.price：批准过 Variation 的单不能按价格推算。
    const securedIn = entries
      .filter((e) => e.jobId === job.id && e.to === `SECURED:${job.id}`)
      .reduce((sum, e) => sum + e.amount, 0);
    expect(
      data.postGrabCancel!.refundCents + data.postGrabCancel!.callOutFeeCents,
    ).toBe(securedIn);
    expect(securedIn).toBeGreaterThan(job.price);
    expect(data.postGrabCancel!.serviceFeeCents).toBe(feeNet);
    expect(feeNet).toBe(726);
    const paymentFeeNet = entries
      .filter((e) => e.jobId === job.id && e.to === "PAYMENT_FEE")
      .reduce((sum, e) => sum + e.amount, 0) -
      entries
        .filter((e) => e.jobId === job.id && e.from === "PAYMENT_FEE")
        .reduce((sum, e) => sum + e.amount, 0);
    expect(data.postGrabCancel!.paymentFeeCents).toBe(paymentFeeNet);
  });

  it("已批准 Variation（2510）后开工后放弃：abandonedPaymentFeeCents 取 PAYMENT_FEE 净额（含 Variation Payment Fee，#3020）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    await checkInInWindow(marketplace, grabbed.id);
    await marketplace.proposeVariation("worker-1", grabbed.id, {
      amount: 2510,
      note: { text: "Extra trips", lang: "en" },
    });
    await marketplace.approveVariation("requester-1", grabbed.id);
    await marketplace.abandon("worker-1", grabbed.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      abandonedAfterStart: unknown;
      abandonedPaymentFeeCents: number | null;
    };

    // 提示里不退的支付手续费 = 发布时 370 + Variation Payment Fee 101，
    // 与账本 PAYMENT_FEE 净额一致（不是价格区的发布时金额）。
    const entries = await workerRouteState.repo!.listLedgerEntries();
    const paymentFeeNet = entries
      .filter((e) => e.jobId === job.id && e.to === "PAYMENT_FEE")
      .reduce((sum, e) => sum + e.amount, 0) -
      entries
        .filter((e) => e.jobId === job.id && e.from === "PAYMENT_FEE")
        .reduce((sum, e) => sum + e.amount, 0);
    expect(data.abandonedAfterStart).not.toBeNull();
    expect(data.abandonedPaymentFeeCents).toBe(471);
    expect(data.abandonedPaymentFeeCents).toBe(paymentFeeNet);
  });

  it.each(["open", "checkedIn"] as const)(
    "%s 时取消遇到与状态无关的错误：原样抛出，不吞成 409",
    async (phase) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      const job = await publishMyJob(marketplace);
      if (phase === "checkedIn") {
        const grabbed = await marketplace.grab("worker-1", job.id);
        await checkInInWindow(marketplace, grabbed.id);
      }
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const repo = workerRouteState.repo!;
      // 两条取消路径的写库方法都包住：Grab 前走 transitionOpenJobWithEntries，
      // Grab 后走 transitionAssignmentAndJobWithEntries。
      const originals = {
        a: repo.transitionAssignmentAndJobWithEntries.bind(repo),
        j: repo.transitionOpenJobWithEntries.bind(repo),
      };
      const explode = async () => {
        throw new Error("storage exploded");
      };
      repo.transitionAssignmentAndJobWithEntries = explode;
      repo.transitionOpenJobWithEntries = explode;
      try {
        const caught = await catchThrown(() =>
          requesterJobDetail.action(
            formActionArgs(
              job.id,
              { intent: "cancel", cancelPhase: phase },
              { Cookie: cookie },
            ),
          ),
        );
        expect((caught as Error).message).toBe("storage exploded");
      } finally {
        repo.transitionAssignmentAndJobWithEntries = originals.a;
        repo.transitionOpenJobWithEntries = originals.j;
      }
    },
  );

  async function cancelPriceOf(
    requesterJobDetail: Awaited<
      ReturnType<typeof loadRoutes>
    >["requesterJobDetail"],
    jobId: string,
    cookie: string,
  ) {
    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(jobId, { Cookie: cookie }),
    )) as { cancelPrice: number };
    return data.cancelPrice;
  }

  it("loader 下发 cancelPrice：页面加载时的 job.price（分）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    expect(await cancelPriceOf(requesterJobDetail, job.id, cookie)).toBe(12000);
  });

  it("打开页面后先降价（12000→8000）、后到的取消带旧价 12000：409 cancelStale，Job 仍 open/8000、账本不动", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    expect(await cancelPriceOf(requesterJobDetail, job.id, cookie)).toBe(12000);
    await marketplace.changeJobPrice("requester-1", job.id, 8000);
    const ledgerBefore = (await jobLedger(job.id)).length;

    const stale = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "cancel", cancelPrice: "12000" },
        { Cookie: cookie },
      ),
    )) as {
      data: { conflict: boolean; intent?: string; reason?: string };
      init: ResponseInit;
    };
    expect(stale.init.status).toBe(409);
    expect(stale.data.intent).toBe("cancelStale");
    expect(stale.data.reason).toBe("price");
    expect(await workerRouteState.repo!.getJob(job.id)).toMatchObject({
      status: "open",
      price: 8000,
    });
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it("两段式：409 后重读拿到新价 8000，按 8000 确认才取消成功、按 8000 退款", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    await marketplace.changeJobPrice("requester-1", job.id, 8000);

    const first = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "cancel", cancelPrice: "12000" },
        { Cookie: cookie },
      ),
    )) as { init: ResponseInit };
    expect(first.init.status).toBe(409);

    expect(await cancelPriceOf(requesterJobDetail, job.id, cookie)).toBe(8000);
    const done = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "cancel", cancelPrice: "8000" },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(done.status).toBe(302);
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
      "cancelled",
    );
    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };
    expect(data.refund?.jobPrice.processingCents).toBe(8000);
  });

  it("价格未变时带 cancelPrice=12000 取消照常成功、按 12000 退款", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const done = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "cancel", cancelPrice: "12000" },
        { Cookie: cookie },
      ),
    )) as Response;
    expect(done.status).toBe(302);
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
      "cancelled",
    );
    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { refund: RefundCardData | null };
    expect(data.refund?.jobPrice.processingCents).toBe(12000);
  });

  // 比较是精确字符串相等：控制字符、全角近形、超长串等其余恶意输入
  // 全部落到不相等 → 409，各挑代表锁住（#3200 验收列的五类之外补的）。
  it.each([
    "abc",
    "-1",
    "120.5",
    "12000.0",
    "",
    "12000\n",
    "\u0000",
    "１２０００",
    "12000 ".padEnd(300, "0"),
  ])(
    "cancelPrice 非法值 %s：409 cancelStale、Job 仍 open、不动数据",
    async (bad) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      const job = await publishMyJob(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const ledgerBefore = (await jobLedger(job.id)).length;

      const stale = (await requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "cancel", cancelPrice: bad },
          { Cookie: cookie },
        ),
      )) as { data: { intent?: string; reason?: string }; init: ResponseInit };
      expect(stale.init.status).toBe(409);
      expect(stale.data.intent).toBe("cancelStale");
      // 带的是 cancelPrice：落败原因是价格变化（#3324）。
      expect(stale.data.reason).toBe("price");
      expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
        "open",
      );
      expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
    },
  );

  it("不带 cancelPrice（非页面调用方）照常取消，行为不变", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const done = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }),
    )) as Response;
    expect(done.status).toBe(302);
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
      "cancelled",
    );
  });
});

describe("/requester/jobs/:jobId action：取消在并发中落败（CAN-024、PCH-018）", () => {
  // 两个用例共用的断言组：落败方拿到 409 cancelStale（reason 标落败原因，
  // #3324：只有价格变化才是 "price"），Job 是并发方写入的值，账本条数
  // 只多并发方自己的分录（expectedLedgerAfter），网关退款没被落败的
  // 取消调过（Core 抛错时账本未写、网关未调用）。expectedCurrentStatus
  // （#3828）：阶段落败时服务端重读到的当前 Job 状态——页面据此点明「现在
  // 是 X 状态」；传了就断言 currentStatus 恰好是它，没传就断言响应里没有
  // 这个键（价格落败、以及 route 开头的早退都不带）。
  async function expectCancelStale(
    action: () => Promise<unknown>,
    jobId: string,
    expectedLedgerAfter: number,
    refundSpy: ReturnType<typeof vi.spyOn>,
    expectedReason: "phase" | "price",
    expectedCurrentStatus?: JobStatus,
  ) {
    const result = (await action()) as {
      data: {
        conflict: boolean;
        intent?: string;
        reason?: string;
        currentStatus?: JobStatus;
      };
      init: ResponseInit;
    };
    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    expect(result.data.intent).toBe("cancelStale");
    expect(result.data.reason).toBe(expectedReason);
    if (expectedCurrentStatus === undefined) {
      expect("currentStatus" in result.data).toBe(false);
    } else {
      expect(result.data.currentStatus).toBe(expectedCurrentStatus);
    }
    expect(JSON.stringify(result)).not.toContain("concurrent");
    const latest = await workerRouteState.repo!.getJob(jobId)!;
    expect(latest).toBeDefined();
    expect(await jobLedger(jobId)).toHaveLength(expectedLedgerAfter);
    expect(refundSpy).not.toHaveBeenCalled();
    return latest!;
  }

  it("Core cancelJob 读价前被降价（页面按 120 确认、Core 重读到 60）：409 cancelStale（price）、网关 refund 未调用（#3316）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;
    const refundSpy = vi
      .spyOn(workerRouteState.gateway!, "refund")
      .mockResolvedValue({
        reference: "re_not_called",
        status: "succeeded",
        createdAt: new Date("2027-01-11T21:00:00Z"),
      });
    const repo = workerRouteState.repo!;
    // 注入点在 repo.getJob（Core cancelJob 自己会重读）：第一次是 action
    // 归属门的读（价格还是 120，与 cancelPrice 一致），原样放行；第二次
    // 是 Core 的读价——先还原，让并发降价（60）先赢，再把新价读出去。
    // 不还原会把并发调用也注入成递归。
    const original = repo.getJob.bind(repo);
    let actionRead = false;
    repo.getJob = async (...args: Parameters<typeof original>) => {
      if (!actionRead) {
        actionRead = true;
        return original(...args);
      }
      repo.getJob = original;
      await marketplace.changeJobPrice("requester-1", job.id, 6000);
      return original(...args);
    };
    try {
      const latest = await expectCancelStale(
        () =>
          requesterJobDetail.action(
            formActionArgs(
              job.id,
              { intent: "cancel", cancelPrice: "12000" },
              { Cookie: cookie },
            ),
          ),
        job.id,
        ledgerBefore + 2,
        refundSpy,
        // 阶段没变、只有价格变：价格落败用专用文案（#3324）。
        "price",
      );
      // Job 是并发降价写的 open / 60.00；新增的两条分录是并发降价自己的
      // 退款，没有取消退款。
      expect(latest.status).toBe("open");
      expect(latest.price).toBe(6000);
    } finally {
      repo.getJob = original;
    }
  });

  it("No-show 后取消与重新放出并发：取消落败时重读状态已变 → 409 cancelStale，Job 变 open、账本与网关不动（CAN-024）", async () => {
    const { requesterJobDetail, marketplace, job, cookie } =
      await noShowJudgedJob();
    const ledgerBefore = (await jobLedger(job.id)).length;
    const refundSpy = vi
      .spyOn(workerRouteState.gateway!, "refund")
      .mockResolvedValue({
        reference: "re_not_called",
        status: "succeeded",
        createdAt: new Date("2027-01-11T21:00:00Z"),
      });
    const repo = workerRouteState.repo!;
    // 并发注入在 Core 的写库方法里：先还原原方法，再让并发「重新放出」
    // 先赢（Job grabbed → open），最后用旧前置条件（Job 还是 grabbed）
    // 调原方法 → 返回 undefined → Core 抛 concurrent state change。
    const original = repo.transitionAssignmentAndJobWithEntries.bind(repo);
    repo.transitionAssignmentAndJobWithEntries = async (
      ...args: Parameters<typeof original>
    ) => {
      repo.transitionAssignmentAndJobWithEntries = original;
      await marketplace.reopenAfterNoShow("requester-1", job.id);
      return original(...args);
    };
    try {
      const latest = await expectCancelStale(
        () =>
          requesterJobDetail.action(
            formActionArgs(
              job.id,
              { intent: "cancel", cancelPhase: "withdrawn" },
              { Cookie: cookie },
            ),
          ),
        job.id,
        ledgerBefore,
        refundSpy,
        // 重新放出先赢：阶段变了，按阶段文案（#3324），带重读到的 open。
        "phase",
        "open",
      );
      // Job 是并发方「重新放出」写的 open、价格不变。
      expect(latest.status).toBe("open");
      expect(latest.price).toBe(job.price);
    } finally {
      repo.transitionAssignmentAndJobWithEntries = original;
    }
  });

  it("No-show 后取消与重新放出并发：路由读完状态后、Core 读状态前重新放出先赢 → 409 cancelStale 带当前状态 open，Job 仍 open、账本不变、没有取消通知（CAN-024，#3828）", async () => {
    const { requesterJobDetail, marketplace, job, cookie } =
      await noShowJudgedJob();
    const ledgerBefore = await jobLedger(job.id);
    const refundSpy = vi
      .spyOn(workerRouteState.gateway!, "refund")
      .mockResolvedValue({
        reference: "re_not_called",
        status: "succeeded",
        createdAt: new Date("2027-01-11T21:00:00Z"),
      });
    // 通知基线：先断言夹具的通知列表可读，再比前后的条数与种类。
    const notificationsBefore = workerRouteState.notifier?.items;
    expect(notificationsBefore).toBeDefined();
    const repo = workerRouteState.repo!;
    // 注入点在 repo.getJob（写法同上面 #3316 的用例）：第 1 次是 action
    // 归属门的读（No-show 单：Job grabbed、行 withdrawn，cancelPhase 对得
    // 上），原样放行；第 2 次是 Core cancelJob 的读——先还原（重新放出
    // 自己也调 getJob，不还原会递归），再让「重新放出」先赢（Job
    // grabbed → open），最后把 open 读出去。不带期望状态时 Core 按重读到
    // 的 open 分派，会把这张单按 open 单整单退款。
    const original = repo.getJob.bind(repo);
    let actionRead = false;
    let reopened = false;
    repo.getJob = async (...args: Parameters<typeof original>) => {
      if (!actionRead) {
        actionRead = true;
        return original(...args);
      }
      repo.getJob = original;
      await marketplace.reopenAfterNoShow("requester-1", job.id);
      reopened = true;
      return original(...args);
    };
    try {
      const latest = await expectCancelStale(
        () =>
          requesterJobDetail.action(
            formActionArgs(
              job.id,
              { intent: "cancel", cancelPhase: "withdrawn" },
              { Cookie: cookie },
            ),
          ),
        job.id,
        ledgerBefore.length,
        refundSpy,
        // 重新放出先赢：阶段变了，按阶段文案（#3324），带重读到的 open。
        "phase",
        "open",
      );
      // 注入确实触发过（否则上面的断言只是空过）。
      expect(reopened).toBe(true);
      expect(latest.status).toBe("open");
      expect(latest.price).toBe(job.price);
      // 账本一条都没多：没有取消退款分录，重新放出也不动账。
      expect(await jobLedger(job.id)).toEqual(ledgerBefore);
      // 没有发出取消通知（No-show 取消本来就不发 jobCancelledByRequester，
      // 以总条数不变为主）。
      const notifications = workerRouteState.notifier!.items;
      expect(notifications).toHaveLength(notificationsBefore!.length);
      expect(
        notifications.filter(
          (notification) =>
            notification.event.kind === "jobCancelledByRequester",
        ),
      ).toHaveLength(0);
    } finally {
      repo.getJob = original;
    }
  });

  it("No-show 页面打开后、提交取消前另一边已经重新放出：路由开头就早退 409 cancelStale（不带当前状态），Job 仍 open、账本不变（CAN-024，#3828）", async () => {
    const { requesterJobDetail, marketplace, job, cookie } =
      await noShowJudgedJob();
    // 开两个标签页手动复现时走的是这条路径：重新放出在取消请求进来之前
    // 就已完成，路由开头一读就对不上 cancelPhase，不进 Core。早退不带
    // currentStatus（#3828 定的取向），页面用通用过期文案。
    await marketplace.reopenAfterNoShow("requester-1", job.id);
    const ledgerBefore = await jobLedger(job.id);
    const refundSpy = vi
      .spyOn(workerRouteState.gateway!, "refund")
      .mockResolvedValue({
        reference: "re_not_called",
        status: "succeeded",
        createdAt: new Date("2027-01-11T21:00:00Z"),
      });
    const latest = await expectCancelStale(
      () =>
        requesterJobDetail.action(
          formActionArgs(
            job.id,
            // 页面是 No-show 时打开的：带回来的 cancelPhase 仍是 withdrawn。
            { intent: "cancel", cancelPhase: "withdrawn" },
            { Cookie: cookie },
          ),
        ),
      job.id,
      ledgerBefore.length,
      refundSpy,
      "phase",
    );
    expect(latest.status).toBe("open");
    expect(latest.price).toBe(job.price);
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });

  it("open 单取消在路由读完状态后、Core 读状态前被抢单：409 cancelStale 带当前状态 grabbed，Job 仍 grabbed、Assignment 与账本不动、不付 Call-out Fee（CAN-024，#3828）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = await jobLedger(job.id);
    const refundSpy = vi
      .spyOn(workerRouteState.gateway!, "refund")
      .mockResolvedValue({
        reference: "re_not_called",
        status: "succeeded",
        createdAt: new Date("2027-01-11T21:00:00Z"),
      });
    const repo = workerRouteState.repo!;
    // 同上，注入点在 repo.getJob：第 1 次（action 归属门的读，open、
    // cancelPhase 与 cancelPrice 都对得上）放行，第 2 次（Core 的读）之前
    // 让 worker-1 抢单先赢（open → grabbed）。不带期望状态时 Core 按
    // 重读到的 grabbed 走 Grab 后取消：页面确认的是 open 单全额退款，实
    // 际却付了 Call-out Fee、Assignment 转 withdrawn。
    const original = repo.getJob.bind(repo);
    let actionRead = false;
    let grabbedId: string | undefined;
    repo.getJob = async (...args: Parameters<typeof original>) => {
      if (!actionRead) {
        actionRead = true;
        return original(...args);
      }
      repo.getJob = original;
      grabbedId = (await marketplace.grab("worker-1", job.id)).id;
      return original(...args);
    };
    try {
      const latest = await expectCancelStale(
        () =>
          requesterJobDetail.action(
            formActionArgs(
              job.id,
              {
                intent: "cancel",
                cancelPhase: "open",
                cancelPrice: String(job.price),
              },
              { Cookie: cookie },
            ),
          ),
        job.id,
        ledgerBefore.length,
        refundSpy,
        "phase",
        "grabbed",
      );
      // 注入确实触发过；Job 是抢单写的 grabbed，Assignment 还是 grabbed
      //（没被取消成 withdrawn），账本一条都没多（没有退款、没有 Call-out
      // Fee）。
      expect(grabbedId).toBeDefined();
      expect(latest.status).toBe("grabbed");
      expect(latest.price).toBe(job.price);
      expect(await assignmentStatus(grabbedId!)).toBe("grabbed");
      expect(await jobLedger(job.id)).toEqual(ledgerBefore);
    } finally {
      repo.getJob = original;
    }
  });

  it("重新放出后又被他人再抢单时取消：取消落败时重读当前 Assignment 已换人 → 409 cancelStale，Job 仍 grabbed、价格不变、账本与网关不动（#3317）", async () => {
    const { requesterJobDetail, marketplace, job, cookie } =
      await noShowJudgedJob();
    const ledgerBefore = (await jobLedger(job.id)).length;
    const refundSpy = vi
      .spyOn(workerRouteState.gateway!, "refund")
      .mockResolvedValue({
        reference: "re_not_called",
        status: "succeeded",
        createdAt: new Date("2027-01-11T21:00:00Z"),
      });
    const repo = workerRouteState.repo!;
    // 并发注入在 Core 的写库方法里：先还原原方法，再让并发「重新放出 +
    // worker-2 再抢单」先赢（Job grabbed → open → grabbed、价格不变、
    // 当前 Assignment 换人），最后用旧前置条件（Job 还是 grabbed）调原
    // 方法 → #2657 的仓储条件（同一 Job 上有更新的未放弃 Assignment）拒
    // 写 → Core 抛 concurrent state change。重读时 Job 状态与价格都和
    // 提交时相同，只比这两样区分不出，会把落败当真正的下游故障抛 500。
    const original = repo.transitionAssignmentAndJobWithEntries.bind(repo);
    repo.transitionAssignmentAndJobWithEntries = async (
      ...args: Parameters<typeof original>
    ) => {
      repo.transitionAssignmentAndJobWithEntries = original;
      await marketplace.reopenAfterNoShow("requester-1", job.id);
      await marketplace.grab("worker-2", job.id);
      return original(...args);
    };
    try {
      const latest = await expectCancelStale(
        () =>
          requesterJobDetail.action(
            formActionArgs(
              job.id,
              { intent: "cancel", cancelPhase: "withdrawn" },
              { Cookie: cookie },
            ),
          ),
        job.id,
        ledgerBefore,
        refundSpy,
        "phase",
        // Job 状态没变（仍 grabbed），换的是当前 Assignment：带重读到的
        // grabbed。
        "grabbed",
      );
      // Job 是并发方「再抢单」写回的 grabbed、价格不变。
      expect(latest.status).toBe("grabbed");
      expect(latest.price).toBe(job.price);
    } finally {
      repo.transitionAssignmentAndJobWithEntries = original;
    }
  });

  it("open 单取消与降价并发：取消落败时重读价格已变 → 409 cancelStale，价格变 100.00、账本与网关不动（PCH-018）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;
    const refundSpy = vi
      .spyOn(workerRouteState.gateway!, "refund")
      .mockResolvedValue({
        reference: "re_not_called",
        status: "succeeded",
        createdAt: new Date("2027-01-11T21:00:00Z"),
      });
    const repo = workerRouteState.repo!;
    const original = repo.transitionOpenJobWithEntries.bind(repo);
    repo.transitionOpenJobWithEntries = async (
      ...args: Parameters<typeof original>
    ) => {
      repo.transitionOpenJobWithEntries = original;
      await marketplace.changeJobPrice("requester-1", job.id, 10000);
      return original(...args);
    };
    try {
      const latest = await expectCancelStale(
        () =>
          requesterJobDetail.action(
            formActionArgs(
              job.id,
              { intent: "cancel", cancelPhase: "open" },
              { Cookie: cookie },
            ),
          ),
        job.id,
        ledgerBefore + 2,
        refundSpy,
        // 阶段没变、只有价格变：价格落败用专用文案（#3203、#3324）。
        "price",
      );
      // 价格是并发降价写的 100.00；新增的两条分录是并发降价自己的
      // 退款（Secured Amount 20.00 + Service Fee 差额），没有取消退款。
      expect(latest.status).toBe("open");
      expect(latest.price).toBe(10000);
      const added = (await jobLedger(job.id)).slice(ledgerBefore);
      expect(
        added
          .filter((entry) => entry.memo === "Refund Secured Amount")
          .map((entry) => entry.amount),
      ).toEqual([2000]);
      expect(
        added.some((entry) => entry.memo === "Refund Service Fee"),
      ).toBe(true);
    } finally {
      repo.transitionOpenJobWithEntries = original;
    }
  });
});

describe("/requester/jobs/:jobId action：批准 / 拒绝 Variation（#601）", () => {
  // loader / action 判 Variation 过期、质保期是否结束用真实时钟（new Date()），
  // 造数走夹具 FakeClock（2027-01-10 起）：真实日期一晚于夹具时刻，
  // Variation 就算过期、质保期就算结束。钉在 REAL_NOW_PIN（只伪造 Date）。
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(REAL_NOW_PIN);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 直读仓库里该 Assignment 最后一条 Variation 的状态。 */
  async function latestVariationStatus(assignmentId: string) {
    const found = await workerRouteState.repo!.getAssignment(assignmentId);
    return found!.variations.at(-1)?.status;
  }

  it("批准：302 回本页，Variation 变 approved，补付进 SECURED、追加 Service Fee 记账，不扣款（Fake 网关立即到账，#2186）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedPendingVariation(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "approveVariation" }, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    expect(await latestVariationStatus(assignment.id)).toBe("approved");
    // general-repair 快照 500bps+30：追加 2500 的 Service Fee 只收比例
    // 部分 125（#18 的决定），随补付一起在到账时记账（#2185）。
    expect(await jobLedger(job.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          memo: "Variation",
          amount: 2500,
        }),
        expect.objectContaining({
          memo: "Variation Service Fee",
          amount: 125,
        }),
      ]),
    );
    // 不扣款（#2186：批准只记待补付），补付走 Top-up 的 PI——
    // withInstantPayment 模拟 webhook，到账即生效。
    expect(topUpIntentCount()).toBe(1);
  });

  // #775：原 Worker 放弃、worker-2 重新 Grab 后，审批作用于在用的新
  // 记录——改前的 find 不过滤旧记录，必命中排在前面的 withdrawn 那条
  // 而返回 409。
  it("放弃后重新 Grab 的单批准 Variation：新 Assignment 的 Variation 变 approved（#775）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedAbandonedAndRegrabbed(marketplace);
    const checkedIn = await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-2", assignment.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      }),
    );
    await marketplace.proposeVariation("worker-2", checkedIn.id, {
      amount: 2500,
      note: { text: "Stairs", lang: "en" },
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "approveVariation" }, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    expect(await latestVariationStatus(checkedIn.id)).toBe("approved");
  });

  it.each(["approveVariation", "rejectVariation"] as const)(
    "页面过期（带回的 variationIndex 不是当前最后一条）：%s 返回 409，不扣款、不记账、新那条仍待批准",
    async (intent) => {
      const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
      const { job, assignment } = await seedPendingVariation(marketplace);
      // 页面停在第 0 条时它被拒，Worker 又提了金额不同的第 1 条。
      await marketplace.rejectVariation("requester-1", assignment.id);
      await marketplace.proposeVariation("worker-1", assignment.id, {
        amount: 9000,
        note: { text: "Different job", lang: "en" },
      });
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const ledgerBefore = (await jobLedger(job.id)).length;

      const result = (await requesterJobDetail.action(
        formActionArgs(job.id, { intent, variationIndex: "0" }, { Cookie: cookie }),
      )) as unknown as {
        data: { conflict: boolean; intent?: string };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(409);
      expect(result.data).toEqual({ conflict: true, intent });
      expect(await latestVariationStatus(assignment.id)).toBe("pending");
      expect(topUpIntentCount()).toBe(0);
      expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
    },
  );

  it("带回的 variationIndex 与当前最后一条相符：照常批准（302、不扣款）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedPendingVariation(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "approveVariation", variationIndex: "0" },
        { Cookie: cookie },
      ),
    );

    expect((result as Response).status).toBe(302);
    expect(await latestVariationStatus(assignment.id)).toBe("approved");
    // 不扣款（#2186：补付走 Top-up 的 PI，Fake 网关下到账即生效）。
    expect(topUpIntentCount()).toBe(1);
  });

  it("拒绝：302 回本页，Variation 变 rejected，不扣款、不记账", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedPendingVariation(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "rejectVariation" }, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    expect(await latestVariationStatus(assignment.id)).toBe("rejected");
    expect(topUpIntentCount()).toBe(0);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it.each(["approveVariation", "rejectVariation"] as const)(
    "checkedIn 但没有待批准 Variation 时提交（intent=%s）：409（conflict + intent），不扣款、不记账",
    async (intent) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const job = await seedOpenJob(workerRouteState.repo!);
      const grabbed = await marketplace.grab("worker-1", job.id);
      await atCheckInOpen(workerRouteState.clock!, job, () =>
        marketplace.checkIn("worker-1", grabbed.id, {
          beforePhotos: [withCapture(new Uint8Array([1]))],
          location: CHECK_IN_LOCATION,
        }),
      );
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const ledgerBefore = (await jobLedger(job.id)).length;

      const result = (await requesterJobDetail.action(
        formActionArgs(job.id, { intent }, { Cookie: cookie }),
      )) as { data: { conflict: boolean; intent?: string }; init: ResponseInit };

      expect(result.init.status).toBe(409);
      expect(result.data.conflict).toBe(true);
      expect(result.data.intent).toBe(intent);
      expect(await assignmentStatus(grabbed.id)).toBe("checkedIn");
      expect(topUpIntentCount()).toBe(0);
      expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
    },
  );

  it.each(["approveVariation", "rejectVariation"] as const)(
    "已回应过后再次提交（intent=%s）：409，不扣款、不记账、不另建 PI",
    async (intent) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      const { job, assignment } = await seedPendingVariation(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      await requesterJobDetail.action(
        formActionArgs(job.id, { intent }, { Cookie: cookie }),
      );
      const ledgerBefore = (await jobLedger(job.id)).length;
      // approveVariation 首次提交已建补付 PI：再次提交不得再建新 PI。
      const intentsBefore = topUpIntentCount();

      const result = (await requesterJobDetail.action(
        formActionArgs(job.id, { intent }, { Cookie: cookie }),
      )) as { data: { conflict: boolean; intent?: string }; init: ResponseInit };

      expect(result.init.status).toBe(409);
      expect(result.data.conflict).toBe(true);
      expect(result.data.intent).toBe(intent);
      expect(topUpIntentCount()).toBe(intentsBefore);
      expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
    },
  );

  it.each(["approveVariation", "rejectVariation"] as const)(
    "open 还没有 Assignment 时提交（intent=%s）：409（conflict + intent），不动数据",
    async (intent) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      const job = await publishMyJob(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const ledgerBefore = (await jobLedger(job.id)).length;

      const result = (await requesterJobDetail.action(
        formActionArgs(job.id, { intent }, { Cookie: cookie }),
      )) as { data: { conflict: boolean; intent?: string }; init: ResponseInit };

      expect(result.init.status).toBe(409);
      expect(result.data.conflict).toBe(true);
      expect(result.data.intent).toBe(intent);
      expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
        "open",
      );
      expect(topUpIntentCount()).toBe(0);
      expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
    },
  );

  it("满 2 小时未回应、推进还没跑到时批准：409（视为已拒绝），不扣款、不记账（#529）", async () => {
    // 路由按 new Date() 判断是否超时（生产时钟同源）：系统时间与 fake
    // clock 同步拨动，登录也在同一时间线上。
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2027-01-10T08:00:00Z"));
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      workerRouteState.clock!.set(new Date("2027-01-10T08:00:00Z"));
      const { job, assignment } = await seedPendingVariation(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const ledgerBefore = (await jobLedger(job.id)).length;
      workerRouteState.clock!.advance(3 * 60 * 60 * 1000);
      vi.setSystemTime(workerRouteState.clock!.now());

      const result = (await requesterJobDetail.action(
        formActionArgs(job.id, { intent: "approveVariation" }, { Cookie: cookie }),
      )) as { data: { conflict: boolean; intent?: string }; init: ResponseInit };

      expect(result.init.status).toBe(409);
      expect(result.data).toEqual({ conflict: true, intent: "approveVariation" });
      expect(topUpIntentCount()).toBe(0);
      expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  // #643 起批准时也校验累计上限；#727 把它从 500 收成明确的 409。正常
  // 流程走不到超限（提出时已校验，#642）：直接写库造数据。
  it("批准时超出累计上限（已批准 + 本笔 > Job 价格，只超 1 分）：409 + variationRejected，不带 conflict、不回显英文 message，不扣款、不记账（#727）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedPendingVariation(marketplace);
    // 本笔 2500 之前插一条已批准的 9501（9501 + 2500 = 12001，Job 价格
    // 12000，只超 1 分，放宽阈值哪怕 1 分也会被抓到），本笔仍是最后一条
    // pending。
    const pending = assignment.variations[assignment.variations.length - 1];
    const overwritten = await workerRouteState.repo!.transitionAssignment(
      {
        ...assignment,
        variations: [
          {
            amount: 9501,
            status: "approved",
            note: { text: "Extra movers", lang: "en" },
            proposedAt: pending.proposedAt,
            respondedAt: pending.proposedAt,
          },
          ...assignment.variations.slice(-1),
        ],
      },
      preconditionOf("checkedIn", assignment),
    );
    expect(overwritten).toBeDefined();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    const result = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "approveVariation" }, { Cookie: cookie }),
    )) as { data: unknown; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data).toStrictEqual({
      variationRejected: "cumulativeCapExceeded",
      intent: "approveVariation",
    });
    // 不带 conflict 键（页面按它显示「状态已变」的冲突文案），也不回显
    // Core 的英文 message。
    expect(result.data).not.toHaveProperty("conflict");
    expect(JSON.stringify(result.data)).not.toContain(
      new VariationRejectedError("cumulativeCapExceeded").message,
    );
    expect(topUpIntentCount()).toBe(0);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
    // Variation 保持原状：前一条仍 approved、本笔仍 pending，Assignment 仍 checkedIn。
    const current = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(current?.status).toBe("checkedIn");
    expect(current?.variations.map((v) => v.status)).toEqual([
      "approved",
      "pending",
    ]);
  });

  // 累计上限不计 rejected（variationCapExceeded 只数 status !== "rejected"，
  // app/core/variation.ts）：前面有一条单独看就超过 Job 价格的 rejected
  // 大额 Variation，本笔 pending 不超限，照常批准（#2162）。
  it("前面有 rejected 的大额 Variation（不计入累计上限）：本笔 pending 照常批准（302、变 approved、不扣款，#2186）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedPendingVariation(marketplace);
    // rejected 一条 12001（单独看就超过 Job 价格 12000）：若上限把它计入，
    // 本笔 2500 必然被判超限、批准 409，本用例就会红。
    const pending = assignment.variations[assignment.variations.length - 1];
    const overwritten = await workerRouteState.repo!.transitionAssignment(
      {
        ...assignment,
        variations: [
          {
            amount: 12001,
            status: "rejected",
            note: { text: "Extra movers", lang: "en" },
            proposedAt: pending.proposedAt,
            respondedAt: pending.proposedAt,
          },
          ...assignment.variations.slice(-1),
        ],
      },
      preconditionOf("checkedIn", assignment),
    );
    expect(overwritten).toBeDefined();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "approveVariation" },
        { Cookie: cookie },
      ),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    expect(await latestVariationStatus(assignment.id)).toBe("approved");
    // 批准不再直接扣款：先记待补付（ADR 0018），Fake 网关经
    // withInstantPayment 立即到账生效，补付 2500 + 追加 Service Fee 125
    // + 支付手续费 101（(2_500 + 125) × 2.7% ≈ 71，加固定 30，#2965）
    // 走 PI（general-repair 快照 500bps+30 只收比例部分）。
    expect(topUpIntentCount()).toBe(1);
    expect(await jobLedger(job.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ memo: "Variation", amount: 2500 }),
        expect.objectContaining({
          memo: "Variation Service Fee",
          amount: 125,
        }),
        expect.objectContaining({
          memo: "Variation Payment Fee",
          amount: 101,
        }),
      ]),
    );
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore + 3);
  });

  // 只映射 cumulativeCapExceeded：VariationRejectedError 的另一个码是提出
  // 时的拒绝码，批准走不到——mock 仓库在 Core 的 approveVariation 读
  // Assignment 时抛出，确认路由不会把它也当成超限。
  it("批准时 Core 抛出别的 VariationRejectedError 码（englishVersionUnavailable）：不映射成超限，错误原样抛出，不扣款、不记账（#727）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedPendingVariation(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;
    vi.spyOn(workerRouteState.repo!, "getAssignment").mockRejectedValueOnce(
      new VariationRejectedError("englishVersionUnavailable"),
    );

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(job.id, { intent: "approveVariation" }, {
          Cookie: cookie,
        }),
      ),
    );

    expect(caught).toBeInstanceOf(VariationRejectedError);
    expect(caught).toMatchObject({ code: "englishVersionUnavailable" });
    expect(topUpIntentCount()).toBe(0);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
    expect(await latestVariationStatus(assignment.id)).toBe("pending");
  });

  it("网关建补付 PI 失败（仍可回应）：错误原样抛出，Variation 仍 pending，不记账，待补付留着可重试（#2186）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedPendingVariation(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;
    // 批准不再直接扣款（ADR 0018）：失败点改为建补付 PI。
    vi.spyOn(
      workerRouteState.gateway!,
      "createTopUpPaymentIntent",
    ).mockRejectedValueOnce(
      new Error("payment gateway createTopUpPaymentIntent failed"),
    );

    await expect(
      requesterJobDetail.action(
        formActionArgs(job.id, { intent: "approveVariation" }, { Cookie: cookie }),
      ),
    ).rejects.toThrow("payment gateway createTopUpPaymentIntent failed");

    expect(await latestVariationStatus(assignment.id)).toBe("pending");
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
    // 先记的待补付留在原地：再批准时同槽位沿用它重试建 PI，不重复记。
    const pending = await pendingVariationTopUp(job.id);
    expect(pending).toBeDefined();
    expect(topUpIntentCount()).toBe(0);
  });

  it("收款开关关着时批准：503，不扣款、不记账", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedPendingVariation(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    workerRouteState.paymentCollectionAvailable = false;
    const ledgerBefore = (await jobLedger(job.id)).length;

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(job.id, { intent: "approveVariation" }, {
          Cookie: cookie,
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(503);
    expect(await latestVariationStatus(assignment.id)).toBe("pending");
    expect(topUpIntentCount()).toBe(0);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it("#1452：dev 走 Stripe 网关（PAYMENT_GATEWAY 置空、sk_test_ 假值）时收款开关打开：批准放行，302 到付款页 ?topUp=（#1993 拆 1/3）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedPendingVariation(marketplace);
    workerRouteState.instantPayment = false;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = await jobLedger(job.id);
    try {
      // 模拟「Stripe 网关、非 Fake」：收款开关按真实实现给出 true（密钥
      // 配齐、dev 放行测试密钥）。
      workerRouteState.paymentCollectionAvailable =
        await realCollectionAvailableWithStripeGateway();
      expect(workerRouteState.paymentCollectionAvailable).toBe(true);

      const result = await requesterJobDetail.action(
        formActionArgs(job.id, { intent: "approveVariation" }, {
          Cookie: cookie,
        }),
      );

      expect(result).toBeInstanceOf(Response);
      const response = result as Response;
      expect(response.status).toBe(302);
      const pending = await pendingVariationTopUp(job.id);
      expect(response.headers.get("Location")).toBe(
        `/requester/jobs/${job.id}/pay?topUp=${pending!.id}`,
      );
      // 只记了待补付（ADR 0018）：Variation 未批、账本不记补付。
      expect(await latestVariationStatus(assignment.id)).toBe("pending");
      expect(await jobLedger(job.id)).toEqual(ledgerBefore);
      expect(topUpIntentCount()).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("收款开关关着时拒绝：仍成功（拒绝不扣款、不查网关）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedPendingVariation(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    workerRouteState.paymentCollectionAvailable = false;

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "rejectVariation" }, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect(await latestVariationStatus(assignment.id)).toBe("rejected");
    expect(topUpIntentCount()).toBe(0);
  });

  it("缺失 intent（空 urlencoded 表单）：400，不动数据", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedPendingVariation(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    const caught = await catchThrown(() =>
      requesterJobDetail.action({
        request: new Request(`http://x/requester/jobs/${job.id}`, {
          method: "post",
          headers: { Origin: "http://x", Cookie: cookie },
          body: new URLSearchParams(),
        }),
        params: { jobId: job.id },
        context: {},
      } as Route.ActionArgs),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
    expect(await latestVariationStatus(assignment.id)).toBe("pending");
    expect(topUpIntentCount()).toBe(0);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it("缺失 intent（无 content-type 的空 POST）：400", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedPendingVariation(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.action({
        request: new Request(`http://x/requester/jobs/${job.id}`, {
          method: "post",
          headers: { Origin: "http://x", Cookie: cookie },
        }),
        params: { jobId: job.id },
        context: {},
      } as Route.ActionArgs),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
  });

  it.each([
    { id: "worker-1", label: "Worker" },
    { id: "operator-1", label: "Operator（财务）" },
    { id: "operator-2", label: "Operator（普通运营）" },
  ])(
    "$label 提交 intent=approveVariation / rejectVariation（页面与 .data 请求）：403，不扣款、不记账",
    async ({ id }) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      const { job } = await seedPendingVariation(marketplace);
      // seedWorkerRouteUsers 只建 finance 档的 operator-1：general 档的
      // operator-2 在这里补（requireRole 与权限无关，两种档位都是 403）。
      if (id === "operator-2") {
        await workerRouteState.repo!.createUser({
          id: "operator-2",
          phone: "+64210000005",
          role: "operator",
          operatorPermission: "general",
        });
      }
      const cookie = await commitLogin(new Request("http://x/"), id);
      const ledgerBefore = (await jobLedger(job.id)).length;

      for (const intent of ["approveVariation", "rejectVariation"] as const) {
        for (const url of [
          `http://x/requester/jobs/${job.id}`,
          `http://x/requester/jobs/${job.id}.data`,
        ]) {
          const caught = await catchThrown(() =>
            requesterJobDetail.action(
              formActionArgs(job.id, { intent }, { Cookie: cookie }, url),
            ),
          );
          expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
        }
      }

      expect(
        (await workerRouteState.repo!.getAssignment(
          (await workerRouteState.repo!.listAssignments())[0].id,
        ))!.variations.at(-1)?.status,
      ).toBe("pending");
      expect(topUpIntentCount()).toBe(0);
      expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
    },
  );

  it("别人的单（intent=approveVariation）：抛出 404，响应不带该单内容、不动数据", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedPendingVariation(marketplace);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await marketplace.publishJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      address: {
        street: "12 Main Street",
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: "1060",
      },
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(theirs.id, { intent: "approveVariation" }, {
          Cookie: cookie,
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(JSON.stringify(caught)).not.toContain("Someone else's job");
    expect(
      (await workerRouteState.repo!.listAssignments()).find(
        (a) => a.jobId === theirs.id,
      ),
    ).toBeUndefined();
    expect(topUpIntentCount()).toBe(0);
  });

  // 批准先记待补付（ADR 0018）：关掉 Fake 网关的立即到账，Core 返回
  // topUpPending，路由跳付款页（写法照加价的 ?topUp= 分支，#2123）。
  it("批准（关掉立即到账）：302 到付款页 ?topUp=，Variation 仍 pending，账本不记补付（#2186）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedPendingVariation(marketplace);
    workerRouteState.instantPayment = false;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = await jobLedger(job.id);

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "approveVariation" }, {
        Cookie: cookie,
      }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    // 跳付款页：参数是库里 pending 的那一笔 Variation Top-up。
    const pending = await pendingVariationTopUp(job.id);
    expect(response.headers.get("Location")).toBe(
      `/requester/jobs/${job.id}/pay?topUp=${pending!.id}`,
    );
    // 只记了待补付（ADR 0018）：Variation 未批、账本不记补付。
    expect(await latestVariationStatus(assignment.id)).toBe("pending");
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
    expect(topUpIntentCount()).toBe(1);
    // 差额与对应的 Service Fee 分开记（plumbing 5% 只收比例部分）。
    expect(pending).toMatchObject({ amount: 2500, fee: 125 });
  });

  // 同一条 Variation 再点一次批准（页面重复提交）：Core 沿用同一笔
  // 待补付，路由照旧跳它的付款页，不新建 Top-up 和 PI。
  it("同一条 Variation 再点一次批准：仍 302 到同一笔的付款页，不新建 Top-up 和 PI（#2186）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedPendingVariation(marketplace);
    workerRouteState.instantPayment = false;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const first = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "approveVariation" }, {
        Cookie: cookie,
      }),
    )) as Response;
    expect(first.status).toBe(302);
    const firstTopUpId = new URL(first.headers.get("Location")!, "http://x")
      .searchParams.get("topUp");
    expect(firstTopUpId).not.toBeNull();

    const second = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "approveVariation" }, {
        Cookie: cookie,
      }),
    )) as Response;

    expect(second.status).toBe(302);
    expect(second.headers.get("Location")).toBe(
      `/requester/jobs/${job.id}/pay?topUp=${firstTopUpId}`,
    );
    // 还是那一笔 Top-up、还是那一个 PI；Variation 仍 pending。
    expect(await pendingVariationTopUp(job.id)).toMatchObject({
      id: firstTopUpId,
      status: "pending",
    });
    expect(topUpIntentCount()).toBe(1);
    expect(await latestVariationStatus(assignment.id)).toBe("pending");
  });

  // 槽位被别的金额占着（并发双开的另一单先落库）：Core 抛
  // TopUpAlreadyPendingError，路由跳已有那一笔的付款页而不是 500
  // （写法照加价的同款用例；槽位按 assignmentId+variationIndex）。
  it("批准撞上金额对不上的已有待补付（TopUpAlreadyPendingError）：302 到那一笔的付款页，不是 500，不另建 PI（#2186）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedPendingVariation(marketplace);
    workerRouteState.instantPayment = false;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = await jobLedger(job.id);
    // 同槽位（assignmentId + variationIndex 0）先落一笔金额不同的
    // pending：批准时 Core 沿用它但金额对不上，抛 TopUpAlreadyPendingError。
    const seeded = await workerRouteState.repo!.savePendingTopUp({
      jobId: job.id,
      kind: "variation",
      assignmentId: assignment.id,
      variationIndex: 0,
      amount: 999,
      fee: 5,
    });

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "approveVariation" }, {
        Cookie: cookie,
      }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      `/requester/jobs/${job.id}/pay?topUp=${seeded.id}`,
    );
    // 不另建 PI；那一笔仍是 pending，Variation 与账本都不动。
    expect(topUpIntentCount()).toBe(0);
    expect(await pendingVariationTopUp(job.id)).toMatchObject({
      id: seeded.id,
      amount: 999,
      fee: 5,
    });
    expect(await latestVariationStatus(assignment.id)).toBe("pending");
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });
});

describe("/requester/jobs/:jobId action：改价 / 取消的门禁（#394）", () => {
  it("Worker 提交 intent=cancel：403，不扣款、不记账", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe("open");
    expect(topUpIntentCount()).toBe(0);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it("Operator 提交 intent=changePrice（.data 请求）：403，不扣款、不记账", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "changePrice", price: "110.00" },
          { Cookie: cookie },
          `http://x/requester/jobs/${job.id}.data`,
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
    expect(topUpIntentCount()).toBe(0);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it("别人的单（intent=cancel，页面请求）：抛出 404，响应不带该单内容、不动数据", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await publishMyJob(marketplace);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await marketplace.publishJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      address: {
        street: "12 Main Street",
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: "1060",
      },
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(theirs.id, { intent: "cancel" }, { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(JSON.stringify(caught)).not.toContain("Someone else's job");
    expect((await workerRouteState.repo!.getJob(theirs.id))!.status).toBe(
      "open",
    );
    expect(topUpIntentCount()).toBe(0);
  });

  it("别人的单（intent=changePrice，.data 请求）：同样 404", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await publishMyJob(marketplace);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await marketplace.publishJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      address: {
        street: "12 Main Street",
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: "1060",
      },
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(
          theirs.id,
          { intent: "changePrice", price: "110.00" },
          { Cookie: cookie },
          `http://x/requester/jobs/${theirs.id}.data`,
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect((await workerRouteState.repo!.getJob(theirs.id))!.price).toBe(9000);
  });

  it("跨站 POST（外站 Origin，intent=cancel）：抛出 403，状态不动、不记账", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "cancel" },
          { Cookie: cookie, Origin: "https://evil.example" },
        ),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe("open");
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it("跨站 POST（外站 Origin，intent=changePrice）：抛出 403，不扣款、不记账", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "changePrice", price: "110.00" },
          { Cookie: cookie, Origin: "https://evil.example" },
        ),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
    expect(topUpIntentCount()).toBe(0);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  // Grab 后取消（#784）的门禁：与上面 open 单的用例同口径，但 Job 已被
  // Grab——挡住的不只是「整单退款」，还有 Grab 后取消的另两种资金后果
  //（只退 Job 价格、付 Call-out Fee），断言连 Assignment 都不动。

  /** requester-1 的单推进到 grabbed（#784 门禁用例的共同起点）。 */
  async function grabbedMyJob(marketplace: Marketplace) {
    const job = await publishMyJob(marketplace);
    const assignment = await marketplace.grab("worker-1", job.id);
    return { job, assignment };
  }

  it("已被 Grab：Worker 提交 intent=cancel（页面与 .data 请求）：403，状态、Assignment、账本都不动", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await grabbedMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    for (const url of [
      `http://x/requester/jobs/${job.id}`,
      `http://x/requester/jobs/${job.id}.data`,
    ]) {
      const caught = await catchThrown(() =>
        requesterJobDetail.action(
          formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }, url),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }

    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
      "grabbed",
    );
    expect(await assignmentStatus(assignment.id)).toBe("grabbed");
    expect(topUpIntentCount()).toBe(0);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it("已被 Grab：Operator 提交 intent=cancel（页面与 .data 请求）：403，状态、Assignment、账本都不动", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await grabbedMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");
    const ledgerBefore = (await jobLedger(job.id)).length;

    for (const url of [
      `http://x/requester/jobs/${job.id}`,
      `http://x/requester/jobs/${job.id}.data`,
    ]) {
      const caught = await catchThrown(() =>
        requesterJobDetail.action(
          formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }, url),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }

    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
      "grabbed",
    );
    expect(await assignmentStatus(assignment.id)).toBe("grabbed");
    expect(topUpIntentCount()).toBe(0);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it("已被 Grab：别人的单（intent=cancel，页面请求）：抛出 404，状态、Assignment、账本都不动", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await marketplace.publishJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      address: {
        street: "12 Main Street",
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: "1060",
      },
    });
    const assignment = await marketplace.grab("worker-1", theirs.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const ledgerBefore = (await jobLedger(theirs.id)).length;

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(theirs.id, { intent: "cancel" }, { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(JSON.stringify(caught)).not.toContain("Someone else's job");
    expect((await workerRouteState.repo!.getJob(theirs.id))!.status).toBe(
      "grabbed",
    );
    expect(await assignmentStatus(assignment.id)).toBe("grabbed");
    expect(topUpIntentCount()).toBe(0);
    expect(await jobLedger(theirs.id)).toHaveLength(ledgerBefore);
  });
});

/** 该 Assignment 的 Worker（worker-1）名下的评分汇总（断言「写入 / 没写入」用）。 */
function workerRatingSummary() {
  return workerRouteState.repo!.ratingSummaryFor("worker-1");
}

/** requester-1 的单推进到 accepted（#590 Requester 评分的前提）。 */
async function seedAcceptedJob(
  marketplace: Marketplace,
  requesterId?: string,
) {
  const { job, assignment } = await seedEvidenceSubmitted(marketplace, requesterId);
  return {
    job,
    assignment: await marketplace.accept(requesterId ?? "requester-1", assignment.id),
  };
}

describe("/requester/jobs/:jobId loader：评分数据（#591）", () => {
  it("accepted 未评分：canRate 为 true，myRating 为 null", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedAcceptedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { canRate: boolean; myRating: number | null };

    expect(result.canRate).toBe(true);
    expect(result.myRating).toBeNull();
  });

  it("评分后（rate 4）：myRating 为 4；返回 JSON 不含 raterId、rateeId", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedAcceptedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const rated = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "rate", score: "4" }, { Cookie: cookie }),
    );
    expect((rated as Response).status).toBe(302);

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { myRating: number | null };

    // 只下发本方打的分数（隐私：不展开 Rating 对象）。
    expect(result.myRating).toBe(4);
    expect(JSON.stringify(result)).not.toContain("raterId");
    expect(JSON.stringify(result)).not.toContain("rateeId");
  });

  it("非 accepted（evidenceSubmitted）：canRate 为 false，myRating 为 null", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { canRate: boolean; myRating: number | null };

    expect(result.canRate).toBe(false);
    expect(result.myRating).toBeNull();
  });

  // #850：GLOSSARY「Rating」——Acceptance 通过或 Dispute 结案（resolvedAt
  // 已设）后双方都可评。结案 = 资金裁决 + 财务确认（口径同 #824）。

  it("Dispute 已结案（财务已确认）未评分：canRate 为 true，myRating 为 null（#850）", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job, assignment } = await seedDisputedJob(marketplace);
    await disputes.submitMoneyVerdict("operator-2", assignment.id, {
      kind: "payWorker",
    });
    await disputes.confirmVerdict("operator-1", assignment.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { canRate: boolean; myRating: number | null };

    expect(result.canRate).toBe(true);
    expect(result.myRating).toBeNull();
  });

  it("Dispute 已结案后评分（rate 4）：myRating 为 4；返回 JSON 不含 raterId、rateeId（#850）", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job, assignment } = await seedDisputedJob(marketplace);
    await disputes.submitMoneyVerdict("operator-2", assignment.id, {
      kind: "payWorker",
    });
    await disputes.confirmVerdict("operator-1", assignment.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const rated = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "rate", score: "4" }, { Cookie: cookie }),
    );
    // 结案的 disputed 单 Core 也接受（isRatable），302 落分、不动状态。
    expect((rated as Response).status).toBe(302);
    expect(await assignmentStatus(assignment.id)).toBe("disputed");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { canRate: boolean; myRating: number | null };

    expect(result.canRate).toBe(true);
    expect(result.myRating).toBe(4);
    // 只下发本方打的分数（隐私：不展开 Rating 对象），也不带 Dispute 细节。
    expect(JSON.stringify(result)).not.toContain("raterId");
    expect(JSON.stringify(result)).not.toContain("rateeId");
    expect(JSON.stringify(result)).not.toContain("resolvedAt");
  });

  it("只提交了资金裁决、财务还没确认：canRate 为 false，myRating 为 null（#850）", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job, assignment } = await seedDisputedJob(marketplace);
    await disputes.submitMoneyVerdict("operator-1", assignment.id, {
      kind: "refundRequester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { canRate: boolean; myRating: number | null };

    expect(result.canRate).toBe(false);
    expect(result.myRating).toBeNull();
  });

  it("Dispute 未结案（disputed、没有裁决记录）：canRate 为 false，myRating 为 null（#850）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedDisputedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { canRate: boolean; myRating: number | null };

    expect(result.canRate).toBe(false);
    expect(result.myRating).toBeNull();
  });

  it("accepted 状态下别人的单（页面与 .data 请求）：404，响应不带该单评分", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await workerRouteState.repo!.saveJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
    });
    // 推进到 accepted 并让 requester-2 评过分：404 门在评分查询之前，
    // 别人的评分一个字段也不能漏出去。
    const grabbed = await marketplace.grab("worker-1", theirs.id);
    await atCheckInOpen(workerRouteState.clock!, theirs, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      }),
    );
    const submitted = await marketplace.submitCompletionEvidence(
      "worker-1",
      grabbed.id,
      {
        photos: [withCapture(new Uint8Array([2])), withCapture(new Uint8Array([3]))],
        note: { text: "All done.", lang: "en" },
        location: EVIDENCE_LOCATION,
      },
    );
    const accepted = await marketplace.accept("requester-2", submitted.id);
    await marketplace.rateAssignment({
      raterId: "requester-2",
      side: "requester",
      assignmentId: accepted.id,
      score: 2,
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caughts: unknown[] = [];
    for (const suffix of ["", ".data"]) {
      const caught = await catchThrown(() =>
        requesterJobDetail.loader({
          request: new Request(`http://x/requester/jobs/${theirs.id}${suffix}`, {
            headers: { Cookie: cookie },
          }),
          params: { jobId: theirs.id },
          context: {},
        } as Route.LoaderArgs),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      caughts.push(caught);
    }
    expect(JSON.stringify(caughts)).not.toContain("Someone else's job");
    expect(JSON.stringify(caughts)).not.toContain("requester-2");
  });
});

describe("/requester/jobs/:jobId action：给 Worker 评分（#590）", () => {
  it("accepted 的单提交 intent=rate&score=4：302 回本页，评分落一行、记到该 Assignment 的 Worker 名下", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedAcceptedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "rate", score: "4" },
        { Cookie: cookie },
      ),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    // 落下的一行：requester 方（raterSide requester、raterId 是 Job 的
    // requesterId）、被评方是该 Assignment 的 workerId（#590 验收标准 1）。
    const stored = await workerRouteState.repo!.getRating(
      assignment.id,
      "requester",
    );
    expect(stored).toMatchObject({
      score: 4,
      raterId: "requester-1",
      rateeId: "worker-1",
    });
    // count=1 且 average=4：恰好一行、分数 4（Worker 方评才会记到
    // requester-1 名下）。
    expect(await workerRatingSummary()).toEqual({ average: 4, count: 1 });
    // 评分不动单子状态。
    expect(await assignmentStatus(assignment.id)).toBe("accepted");
  });

  // #775：原 Worker 放弃、worker-2 重新 Grab 并验收后，评分记到在用
  // 新记录的 worker-2 名下——改前的 find 不过滤旧记录，必命中排在前
  // 面的 withdrawn 那条而返回 409。
  it("放弃后重新 Grab 的单评分：302 回本页，评分落在新 Assignment 的 worker-2 名下（#775）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedRegrabbedEvidenceSubmitted(
      marketplace,
    );
    await marketplace.accept("requester-1", assignment.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "rate", score: "4" },
        { Cookie: cookie },
      ),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    const stored = await workerRouteState.repo!.getRating(
      assignment.id,
      "requester",
    );
    expect(stored).toMatchObject({
      score: 4,
      raterId: "requester-1",
      rateeId: "worker-2",
    });
  });

  it("没有 Assignment 的 Job 提交评分：409（conflict），不写库", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "rate", score: "4" },
        { Cookie: cookie },
      ),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    expect(await workerRatingSummary()).toEqual({ average: null, count: 0 });
  });

  it.each(["grabbed", "checkedIn", "evidenceSubmitted"] as const)(
    "%s 提交评分：409（conflict），不写库",
    async (status) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const job = await seedOpenJob(workerRouteState.repo!);
      const grabbed = await marketplace.grab("worker-1", job.id);
      let assignmentId = grabbed.id;
      if (status !== "grabbed") {
        const checkedIn = await atCheckInOpen(
          workerRouteState.clock!,
          job,
          () =>
            marketplace.checkIn("worker-1", grabbed.id, {
              beforePhotos: [withCapture(new Uint8Array([1]))],
            }),
        );
        if (status === "evidenceSubmitted") {
          const submitted = await marketplace.submitCompletionEvidence(
            "worker-1",
            checkedIn.id,
            {
              photos: [withCapture(new Uint8Array([2])), withCapture(new Uint8Array([3]))],
              note: { text: "All done.", lang: "en" },
            },
          );
          assignmentId = submitted.id;
        }
      }
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const result = (await requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "rate", score: "4" },
          { Cookie: cookie },
        ),
      )) as { data: { conflict: boolean }; init: ResponseInit };

      expect(result.init.status).toBe(409);
      expect(result.data.conflict).toBe(true);
      expect(await assignmentStatus(assignmentId)).toBe(status);
      expect(await workerRatingSummary()).toEqual({ average: null, count: 0 });
    },
  );

  it("同一 Job 第二次评分：409，评分不重复落库", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedAcceptedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const first = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "rate", score: "4" },
        { Cookie: cookie },
      ),
    );
    expect((first as Response).status).toBe(302);

    const second = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "rate", score: "5" },
        { Cookie: cookie },
      ),
    )) as { data: { conflict: boolean; intent?: string }; init: ResponseInit };

    expect(second.init.status).toBe(409);
    expect(second.data.conflict).toBe(true);
    // #591：评分的 409 带 intent: "rate"，组件按它显示评分专用的冲突文案。
    expect(second.data.intent).toBe("rate");
    expect(JSON.stringify(second)).not.toContain("already");
    // 仍是第一次那一行（分数 4），第二次没写进去。
    expect(await workerRatingSummary()).toEqual({ average: 4, count: 1 });
  });

  it("并发撞唯一约束（saveRating 抛 RatingAlreadyExistsError）：409 且 intent 为 rate（#850）", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    const { job, assignment } = await seedDisputedJob(marketplace);
    await disputes.submitMoneyVerdict("operator-2", assignment.id, {
      kind: "payWorker",
    });
    await disputes.confirmVerdict("operator-1", assignment.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    // Core 会把仓库的 RatingAlreadyExistsError 换成 alreadyRated 的
    // RatingRejectedError，路由再映射 409：mock 仓库抛错，测整条链路
    //（写法同 worker.assignments.$assignmentId 的 #849 用例）。
    vi.spyOn(workerRouteState.repo!, "saveRating").mockRejectedValueOnce(
      new RatingAlreadyExistsError(),
    );

    const result = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "rate", score: "4" },
        { Cookie: cookie },
      ),
    )) as unknown as {
      data: { conflict: boolean; intent: string };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ conflict: true, intent: "rate" });
    expect(await workerRatingSummary()).toEqual({ average: null, count: 0 });
  });

  it("别人的单（页面与 .data 请求）：合法分数与非法分数都 404，不写库", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedAcceptedJob(marketplace);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await workerRouteState.repo!.saveJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // 分数校验在归属门之后：别的 Requester 连非法分数也是 404（与看不
    // 到这张 Job 一致），不是 400。
    const caughts: unknown[] = [];
    for (const score of ["4", "abc"]) {
      for (const suffix of ["", ".data"]) {
        const caught = await catchThrown(() =>
          requesterJobDetail.action(
            formActionArgs(
              theirs.id,
              { intent: "rate", score },
              { Cookie: cookie },
              `http://x/requester/jobs/${theirs.id}${suffix}`,
            ),
          ),
        );

        expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
        caughts.push(caught);
      }
    }
    // 响应不带该单的任何内容（写法同 accept 的 404 用例）。
    expect(JSON.stringify(caughts)).not.toContain("Someone else's job");
    expect(await workerRatingSummary()).toEqual({ average: null, count: 0 });
  });

  it("不存在的 jobId 提交评分：同样抛出 404", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedAcceptedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(
          "nonexistent",
          { intent: "rate", score: "4" },
          { Cookie: cookie },
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await workerRatingSummary()).toEqual({ average: null, count: 0 });
  });

  it.each([
    ...controlChars,
    ...slashBackslash,
    ...protocolAndAt,
    ...nonAsciiLookalikes,
    ...emptyAndLong,
    ...fullWidthDigits,
    ...invisibleAndBidi,
  ])("非法分数（$label）：400，不写库", async ({ value }) => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedAcceptedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "rate", score: value },
        { Cookie: cookie },
      ),
    )) as { data: { fieldErrors: { score: string } }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.score).toBe("invalid");
    expect(await workerRatingSummary()).toEqual({ average: null, count: 0 });
  });

  it.each(["0", "6", "3.5", " 3", "+3", "3e0", "0x3"] as const)(
    "越界 / 数字近形分数 %s：400，不写库（Number() 会放行的也要挡）",
    async (score) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      const { job } = await seedAcceptedJob(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const result = (await requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "rate", score },
          { Cookie: cookie },
        ),
      )) as { data: { fieldErrors: { score: string } }; init: ResponseInit };

      expect(result.init.status).toBe(400);
      expect(result.data.fieldErrors.score).toBe("invalid");
      expect(await workerRatingSummary()).toEqual({ average: null, count: 0 });
    },
  );

  it.each([
    ["缺 score 字段", (fd: FormData) => fd],
    [
      "重复 score 字段",
      (fd: FormData) => {
        // 先放一个合法值再追加第二个：getAll 拿到两个，必须拒。
        fd.append("score", "4");
        fd.append("score", "3");
        return fd;
      },
    ],
    [
      "score 是 File",
      (fd: FormData) => {
        fd.append(
          "score",
          new File([new Uint8Array([1])], "score.bin", {
            type: "application/octet-stream",
          }),
        );
        return fd;
      },
    ],
  ] as const)("非字符串形态（%s）：400，不写库", async (_, tamper) => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedAcceptedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // formActionArgs 的请求体是 URLSearchParams，发不出重复字段和
    // File，这里自己拼 FormData（写法同「intent 是 File」用例）。
    const fd = new FormData();
    fd.append("intent", "rate");

    const result = (await requesterJobDetail.action({
      request: new Request(`http://x/requester/jobs/${job.id}`, {
        method: "post",
        headers: { Origin: "http://x", Cookie: cookie },
        body: tamper(fd),
      }),
      params: { jobId: job.id },
      context: {},
    } as Route.ActionArgs)) as {
      data: { fieldErrors: { score: string } };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.score).toBe("invalid");
    expect(await workerRatingSummary()).toEqual({ average: null, count: 0 });
  });
});

describe("/requester/jobs/:jobId loader：Favorite / Block 标记（#739）", () => {
  it("open（没有 Assignment）：canMarkWorker false、workerMark null，不下发任何 workerId", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { canMarkWorker: boolean; workerMark: string | null };

    expect(data.canMarkWorker).toBe(false);
    expect(data.workerMark).toBeNull();
    // 页面不下发 Worker 信息（#739 Watch out）：workerId 不出现在返回里。
    expect(JSON.stringify(data)).not.toContain("worker-1");
  });

  it("有 Assignment 未标记：canMarkWorker true、workerMark null，不下发 workerId", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { canMarkWorker: boolean; workerMark: string | null };

    expect(data.canMarkWorker).toBe(true);
    expect(data.workerMark).toBeNull();
    expect(JSON.stringify(data)).not.toContain("worker-1");
  });

  it("已标记：workerMark 是 favorite；换成 block 后重读是 block（互斥，每次现查）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const load = () =>
      requesterJobDetail.loader(
        getDetailLoaderArgs(job.id, { Cookie: cookie }),
      ) as Promise<{ canMarkWorker: boolean; workerMark: string | null }>;

    await workerRouteState
      .repo!.setRequesterMark("requester-1", "worker-1", "favorite");
    expect((await load()).workerMark).toBe("favorite");

    // 后写覆盖 kind（#874 的互斥语义）：标记不缓存，重读就是新值。
    await workerRouteState
      .repo!.setRequesterMark("requester-1", "worker-1", "block");
    expect((await load()).workerMark).toBe("block");
  });
});

describe("/requester/jobs/:jobId：企业单的工人标记（#3708）", () => {
  it("成员在企业单 POST 拉黑：标记记到企业名下并记标记人，个人名下没有新行；同一企业另一成员打开该企业单，loader 显示这条企业标记（AC1）", async () => {
    const { requesterJobDetail, repo, org, job, adminCookie, memberCookie } =
      await grabbedOrgJob();

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "markWorker", kind: "block" },
        { Cookie: memberCookie },
      ),
    );

    expect((result as Response).status).toBe(302);
    expect(await repo.listRequesterMarks(org.id)).toEqual([
      {
        ownerId: org.id,
        workerId: "worker-1",
        kind: "block",
        createdAt: expect.any(Date),
        markedBy: "requester-2",
      },
    ]);
    expect(await repo.listRequesterMarks("requester-2")).toEqual([]);

    // 另一成员（admin requester-1）打开同一张单：读的是企业名下的标记。
    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: adminCookie }),
    )) as { workerMark: string | null; canChangeWorkerMark: boolean };
    expect(data.workerMark).toBe("block");
    // Org Admin 能改、撤任何一条企业标记 → 下发 true。
    expect(data.canChangeWorkerMark).toBe(true);
  });

  it("个人单上的标记仍写到 user.id 名下（marked_by NULL），企业名下没有新行（AC1）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const repo = workerRouteState.repo!;
    const org = await seedOrgUsers(true);
    const personalJob = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", personalJob.id);
    const adminCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const result = await requesterJobDetail.action(
      formActionArgs(
        personalJob.id,
        { intent: "markWorker", kind: "favorite" },
        { Cookie: adminCookie },
      ),
    );

    expect((result as Response).status).toBe(302);
    expect(await repo.listRequesterMarks("requester-1")).toEqual([
      {
        ownerId: "requester-1",
        workerId: "worker-1",
        kind: "favorite",
        createdAt: expect.any(Date),
        markedBy: null,
      },
    ]);
    expect(await repo.listRequesterMarks(org.id)).toEqual([]);
  });

  it("普通成员对别人做的企业标记 POST 改写 / 撤销：403（页面与 .data 请求），标记行不变", async () => {
    const { requesterJobDetail, repo, org, job, memberCookie } =
      await grabbedOrgJob();
    // 基线：admin requester-1 以企业名义标的（含标记人）。
    await repo.setRequesterMark(org.id, "worker-1", "favorite", "requester-1");
    const baseline = await repo.listRequesterMarks(org.id);

    for (const fields of [
      { intent: "markWorker", kind: "block" },
      { intent: "unmarkWorker" },
    ] as Record<string, string>[]) {
      for (const url of [
        `http://x/requester/jobs/${job.id}`,
        `http://x/requester/jobs/${job.id}.data`,
      ]) {
        const caught = await catchThrown(() =>
          requesterJobDetail.action(
            formActionArgs(job.id, fields, { Cookie: memberCookie }, url),
          ),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      }
    }
    await expect(repo.listRequesterMarks(org.id)).resolves.toEqual(baseline);
  });

  it("普通成员新建、改写、撤销自己的企业标记：都放行，标记人记本人", async () => {
    const { requesterJobDetail, repo, org, job, memberCookie } =
      await grabbedOrgJob();
    const post = (fields: Record<string, string>) =>
      requesterJobDetail.action(
        formActionArgs(job.id, fields, { Cookie: memberCookie }),
      ) as Promise<Response>;

    expect((await post({ intent: "markWorker", kind: "block" })).status).toBe(
      302,
    );
    await expect(repo.listRequesterMarks(org.id)).resolves.toMatchObject([
      { ownerId: org.id, markedBy: "requester-2", kind: "block" },
    ]);
    // 改写自己的标记（block → favorite）不受限。
    expect((await post({ intent: "markWorker", kind: "favorite" })).status).toBe(
      302,
    );
    await expect(repo.listRequesterMarks(org.id)).resolves.toMatchObject([
      { ownerId: org.id, markedBy: "requester-2", kind: "favorite" },
    ]);
    // 撤销自己的标记不受限。
    expect((await post({ intent: "unmarkWorker" })).status).toBe(302);
    await expect(repo.listRequesterMarks(org.id)).resolves.toEqual([]);
  });

  it("Org Admin 对成员做的企业标记 POST 改写 / 撤销：放行，覆盖写换成自己的标记人", async () => {
    const { requesterJobDetail, repo, org, job, adminCookie } =
      await grabbedOrgJob();
    await repo.setRequesterMark(org.id, "worker-1", "favorite", "requester-2");

    const overwritten = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "markWorker", kind: "block" },
        { Cookie: adminCookie },
      ),
    );
    expect((overwritten as Response).status).toBe(302);
    await expect(repo.listRequesterMarks(org.id)).resolves.toEqual([
      {
        ownerId: org.id,
        workerId: "worker-1",
        kind: "block",
        createdAt: expect.any(Date),
        markedBy: "requester-1",
      },
    ]);

    const removed = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "unmarkWorker" }, { Cookie: adminCookie }),
    );
    expect((removed as Response).status).toBe(302);
    await expect(repo.listRequesterMarks(org.id)).resolves.toEqual([]);
  });

  it("已被移出企业的成员 POST 改写 / 撤销：路由归属门 404（页面都进不了）、库不变；命令层的 403 由 app/auth/commands.test.ts 覆盖", async () => {
    const { requesterJobDetail, repo, org, job, memberCookie } =
      await grabbedOrgJob();
    await repo.setRequesterMark(org.id, "worker-1", "favorite", "requester-1");
    const baseline = await repo.listRequesterMarks(org.id);
    await repo.removeOrganizationMember(org.id, "requester-2");

    for (const fields of [
      { intent: "markWorker", kind: "block" },
      { intent: "unmarkWorker" },
    ] as Record<string, string>[]) {
      const caught = await catchThrown(() =>
        requesterJobDetail.action(
          formActionArgs(job.id, fields, { Cookie: memberCookie }),
        ),
      );
      // 归属门在命令之前：被移出者拿不到 access（404，不暴露该单）。
      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    }
    await expect(repo.listRequesterMarks(org.id)).resolves.toEqual(baseline);
  });

  it("普通成员看别人做的企业标记：loader 下发标记状态与 canChangeWorkerMark false（AC3 的数据口径）", async () => {
    const { requesterJobDetail, repo, org, job, memberCookie } =
      await grabbedOrgJob();
    await repo.setRequesterMark(org.id, "worker-1", "block", "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: memberCookie }),
    )) as { workerMark: string | null; canChangeWorkerMark: boolean };
    expect(data.workerMark).toBe("block");
    expect(data.canChangeWorkerMark).toBe(false);
    // 标记人不出 loader（不下发 markedBy 字段）。
    expect(JSON.stringify(data)).not.toContain("markedBy");
  });
});

describe("/requester/jobs/:jobId：企业单上标记 / 撤销工人的审计（#3709）", () => {
  /** 发 POST 的账号：who 进用例名，cookie 选登录态，userId 是审计的执行人。 */
  const MEMBER = {
    who: "成员",
    cookie: "memberCookie",
    userId: "requester-2",
  } as const;
  const ADMIN = {
    who: "Org Admin",
    cookie: "adminCookie",
    userId: "requester-1",
  } as const;

  /** 审计恰好多一条 entry：总数 +1，多出来的只有一行且整行相符（只有
   *  id 与发生时刻由存储分配）。路由不补写 → 0 行，变红；多写 → 2 行，
   *  变红；字段错（执行人、范围、对象）→ 整行比对，变红。 */
  async function expectOneMoreAudit(
    before: AuditSnapshot,
    entry: AuditEntry,
  ): Promise<void> {
    const after = await auditList();
    expect(after.total).toBe(before.total + 1);
    const added = addedAuditRows(before, after);
    expect(added).toHaveLength(1);
    expect(added[0]).toEqual({
      ...entry,
      id: expect.any(String),
      occurredAt: expect.any(Date),
    });
  }

  /** 审计条数不变（个人单、被拒的请求）：一行不多、一行不少。 */
  async function expectAuditUnchanged(before: AuditSnapshot): Promise<void> {
    const after = await auditList();
    expect(after.total).toBe(before.total);
    expect(addedAuditRows(before, after)).toEqual([]);
    expect(addedAuditRows(after, before)).toEqual([]);
  }

  /** 企业单工单页的 POST：按账号带 cookie，其余同 formActionArgs。结果带
   *  location（302 的目标），「成功但什么都不变」的用例靠它确认回的是
   *  工单页而不是登录页。 */
  function postAs(
    seeded: Awaited<ReturnType<typeof grabbedOrgJob>>,
    actor: typeof MEMBER | typeof ADMIN,
    fields: Record<string, string>,
    url?: string,
  ) {
    return runActionWithLocation(
      seeded.requesterJobDetail,
      formActionArgs(
        seeded.job.id,
        fields,
        { Cookie: seeded[actor.cookie] },
        url,
      ),
    );
  }

  /** requester-1 的个人单上 worker-1 已 Grab。requester-1 同时是某个
   *  Organization 的 Org Admin（seedOrgUsers）：个人单的归属仍是本人，
   *  操作者是企业成员这一点不该让个人单写审计。 */
  async function grabbedPersonalJob() {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedOrgUsers(true);
    const job = await publishMyJob(marketplace);
    const assignment = await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return {
      requesterJobDetail,
      repo: workerRouteState.repo!,
      job,
      assignment,
      cookie,
    };
  }

  it.each([
    { actor: MEMBER, kind: "favorite" },
    { actor: MEMBER, kind: "block" },
    { actor: ADMIN, kind: "block" },
  ] as const)(
    "$actor.who：在企业单工单页标记（$kind）→ 302，审计恰好多一条 requesterMark.set（执行人本人、主体 Worker、对象当前 Assignment、范围 orgId）",
    async ({ actor, kind }) => {
      const seeded = await grabbedOrgJob();
      const before = await auditList();
      // 造数不写审计：0 → 1 才叫「恰好多一条」。
      expect(before.total).toBe(0);

      const result = await postAs(seeded, actor, {
        intent: "markWorker",
        kind,
      });

      expect(result.status).toBe(302);
      // 标记照常记到企业名下、标记人是本人（审计以标记成功为前提）。
      await expect(
        seeded.repo.listRequesterMarks(seeded.org.id),
      ).resolves.toEqual([
        {
          ownerId: seeded.org.id,
          workerId: "worker-1",
          kind,
          createdAt: expect.any(Date),
          markedBy: actor.userId,
        },
      ]);
      await expectOneMoreAudit(before, {
        actor: { kind: "user", userId: actor.userId },
        action: "requesterMark.set",
        subject: { type: "user", id: "worker-1" },
        object: { type: "assignment", id: seeded.assignment.id },
        scopeOrganizationId: seeded.org.id,
        reason: null,
      });
    },
  );

  it("成员改写自己做的企业标记（block → favorite）：302，再恰好多一条 requesterMark.set（覆盖写也算一次标记）", async () => {
    const seeded = await grabbedOrgJob();
    expect(
      (await postAs(seeded, MEMBER, { intent: "markWorker", kind: "block" }))
        .status,
    ).toBe(302);
    const before = await auditList();
    expect(before.total).toBe(1);

    const rewritten = await postAs(seeded, MEMBER, {
      intent: "markWorker",
      kind: "favorite",
    });

    expect(rewritten.status).toBe(302);
    await expect(
      seeded.repo.listRequesterMarks(seeded.org.id),
    ).resolves.toMatchObject([
      { ownerId: seeded.org.id, workerId: "worker-1", kind: "favorite" },
    ]);
    await expectOneMoreAudit(before, {
      actor: { kind: "user", userId: "requester-2" },
      action: "requesterMark.set",
      subject: { type: "user", id: "worker-1" },
      object: { type: "assignment", id: seeded.assignment.id },
      scopeOrganizationId: seeded.org.id,
      reason: null,
    });
  });

  // #3912：审计只记真实发生的变化。企业名下已是同 kind 的标记时再标
  // 一次，照常 302，但不写 requesterMark.set。第三行是已知偏差：Admin 重标
  // 成员做的同 kind 标记，markedBy 被覆盖成本人，按口径同样不写审计。
  it.each([
    { actor: MEMBER, kind: "favorite", madeBy: "requester-2", whose: "自己做的" },
    { actor: MEMBER, kind: "block", madeBy: "requester-2", whose: "自己做的" },
    { actor: ADMIN, kind: "block", madeBy: "requester-2", whose: "成员做的" },
  ] as const)(
    "$actor.who：在企业单工单页对同 kind 的企业标记再标一次（$whose，$kind）→ 302 回工单页，审计条数不变（没有真实变化不写 requesterMark.set）",
    async ({ actor, kind, madeBy }) => {
      const seeded = await grabbedOrgJob();
      await seeded.repo.setRequesterMark(
        seeded.org.id,
        "worker-1",
        kind,
        madeBy,
      );
      // 前提：企业名下已是同 kind 的标记，否则这条用例测的不是「再标一次」。
      await expect(
        seeded.repo.getRequesterMark(seeded.org.id, "worker-1"),
      ).resolves.toBe(kind);
      const before = await auditList();
      expect(before.total).toBe(0);

      const result = await postAs(seeded, actor, {
        intent: "markWorker",
        kind,
      });

      // 回的是工单页而不是登录页：同 kind 重标不写审计（成员重标自己做的
      // 标记时连标记行都不变），只看 302 分不清「成功」和「没登录」。
      expect(result.status).toBe(302);
      expect(result.location).toBe(`/requester/jobs/${seeded.job.id}`);
      // 命令照常跑：标记还在、kind 不变，标记人是本次操作人。
      await expect(
        seeded.repo.listRequesterMarks(seeded.org.id),
      ).resolves.toEqual([
        {
          ownerId: seeded.org.id,
          workerId: "worker-1",
          kind,
          createdAt: expect.any(Date),
          markedBy: actor.userId,
        },
      ]);
      await expectAuditUnchanged(before);
    },
  );

  it.each([
    { actor: MEMBER, madeBy: "requester-2", mark: "自己做的企业标记" },
    { actor: ADMIN, madeBy: "requester-2", mark: "成员做的企业标记" },
  ] as const)(
    "$actor.who：在企业单工单页撤销$mark → 302，审计恰好多一条 requesterMark.remove（执行人本人、主体 Worker、对象当前 Assignment、范围 orgId）",
    async ({ actor, madeBy }) => {
      const seeded = await grabbedOrgJob();
      await seeded.repo.setRequesterMark(
        seeded.org.id,
        "worker-1",
        "favorite",
        madeBy,
      );
      const before = await auditList();
      expect(before.total).toBe(0);

      const result = await postAs(seeded, actor, { intent: "unmarkWorker" });

      expect(result.status).toBe(302);
      await expect(
        seeded.repo.listRequesterMarks(seeded.org.id),
      ).resolves.toEqual([]);
      await expectOneMoreAudit(before, {
        actor: { kind: "user", userId: actor.userId },
        action: "requesterMark.remove",
        subject: { type: "user", id: "worker-1" },
        object: { type: "assignment", id: seeded.assignment.id },
        scopeOrganizationId: seeded.org.id,
        reason: null,
      });
    },
  );

  // #3912：审计只记真实发生的变化。企业名下没有标记时撤销是 no-op
  //（仓储删 0 行），照常返回成功，但不写 requesterMark.remove。
  it.each([{ actor: MEMBER }, { actor: ADMIN }] as const)(
    "$actor.who：在企业单工单页撤销，但企业名下没有标记 → 302 回工单页，审计条数不变（没有真实变化不写 requesterMark.remove）",
    async ({ actor }) => {
      const seeded = await grabbedOrgJob();
      // 前提：企业名下确实没有标记，否则这条用例测的不是 no-op。
      await expect(
        seeded.repo.getRequesterMark(seeded.org.id, "worker-1"),
      ).resolves.toBeUndefined();
      const before = await auditList();
      expect(before.total).toBe(0);

      const result = await postAs(seeded, actor, { intent: "unmarkWorker" });

      // 回的是工单页而不是登录页：请求带着登录态走完了命令（no-op 本身
      // 不改任何状态，只看 302 分不清「成功」和「没登录」）。
      expect(result.status).toBe(302);
      expect(result.location).toBe(`/requester/jobs/${seeded.job.id}`);
      await expect(
        seeded.repo.listRequesterMarks(seeded.org.id),
      ).resolves.toEqual([]);
      await expectAuditUnchanged(before);
    },
  );

  /** 别人做的企业标记上普通成员会被拒的两个 intent（#3708 的 403 用例
   *  同一组），这里看审计。 */
  const REWRITE_OR_REMOVE_CASES: {
    verb: string;
    fields: Record<string, string>;
  }[] = [
    { verb: "改写", fields: { intent: "markWorker", kind: "block" } },
    { verb: "撤销", fields: { intent: "unmarkWorker" } },
  ];

  it.each(REWRITE_OR_REMOVE_CASES)(
    "普通成员（$verb）别人做的企业标记：403（页面与 .data 请求），标记行不变，审计一条不写",
    async ({ fields }) => {
      const seeded = await grabbedOrgJob();
      // 基线：admin requester-1 以企业名义标的（含标记人）。
      await seeded.repo.setRequesterMark(
        seeded.org.id,
        "worker-1",
        "favorite",
        "requester-1",
      );
      const baseline = await seeded.repo.listRequesterMarks(seeded.org.id);
      const before = await auditList();

      for (const url of [
        `http://x/requester/jobs/${seeded.job.id}`,
        `http://x/requester/jobs/${seeded.job.id}.data`,
      ]) {
        const result = await runAction(
          seeded.requesterJobDetail,
          formActionArgs(
            seeded.job.id,
            fields,
            { Cookie: seeded.memberCookie },
            url,
          ),
        );
        expect(result.status, url).toBe(403);
      }
      await expect(
        seeded.repo.listRequesterMarks(seeded.org.id),
      ).resolves.toEqual(baseline);
      await expectAuditUnchanged(before);
    },
  );

  /** 403 之外的拒绝路径：400 在命令里抛、409 在调命令之前返回、404 在
   *  路由归属门（取 access 时）抛。 */
  const OTHER_REJECTED_CASES: {
    rejected: string;
    fields: Record<string, string>;
    status: number;
    removed: boolean;
  }[] = [
    {
      rejected: "kind 不在白名单",
      fields: { intent: "markWorker", kind: "bogus" },
      status: 400,
      removed: false,
    },
    {
      rejected: "页面过期（markWorkerSeq 与当前不符）",
      fields: { intent: "markWorker", kind: "block", markWorkerSeq: "2" },
      status: 409,
      removed: false,
    },
    {
      rejected: "已被移出企业的成员（路由归属门）",
      fields: { intent: "markWorker", kind: "block" },
      status: 404,
      removed: true,
    },
  ];

  it.each(OTHER_REJECTED_CASES)(
    "企业单上被拒的请求不写审计：$rejected → $status，企业名下没有标记，审计条数不变",
    async ({ fields, status, removed }) => {
      const seeded = await grabbedOrgJob();
      if (removed) {
        await seeded.repo.removeOrganizationMember(seeded.org.id, "requester-2");
      }
      const before = await auditList();

      const result = await postAs(seeded, MEMBER, fields);

      expect(result.status).toBe(status);
      await expect(
        seeded.repo.listRequesterMarks(seeded.org.id),
      ).resolves.toEqual([]);
      await expectAuditUnchanged(before);
    },
  );

  // kind 的恶意输入（类别照 app/test/malicious-inputs.ts，每类取一条）：
  // 命令层白名单挡成 400——不是 5xx，也不留副作用（没标记、没审计）。
  // kind 本身的校验是 #739 / #2687 的，这里看的是被挡后审计不落。
  it.each([
    { label: "控制字符", value: controlChars[0]!.value },
    { label: "反斜杠和斜杠组合", value: slashBackslash[0]!.value },
    { label: "协议和 @ 形式", value: protocolAndAt[0]!.value },
    { label: "非 ASCII 近形字符", value: nonAsciiLookalikes[0]!.value },
    ...emptyAndLong.map((c) => ({
      label: `空串 / 超长：${c.label}`,
      value: c.value,
    })),
  ])(
    "企业单上 kind 是恶意输入（$label）：400，不写标记也不写审计",
    async ({ value }) => {
      const seeded = await grabbedOrgJob();
      const before = await auditList();

      const result = await postAs(seeded, MEMBER, {
        intent: "markWorker",
        kind: value,
      });

      expect(result.status).toBe(400);
      await expect(
        seeded.repo.listRequesterMarks(seeded.org.id),
      ).resolves.toEqual([]);
      await expectAuditUnchanged(before);
    },
  );

  it("企业单上 kind 是 File、或带两个 kind（多值字段）：400，不写标记也不写审计", async () => {
    const seeded = await grabbedOrgJob();
    const before = await auditList();
    const postRaw = (build: (form: FormData) => void) =>
      runAction(
        seeded.requesterJobDetail,
        rawFormActionArgs(
          seeded.job.id,
          (form) => {
            form.append("intent", "markWorker");
            build(form);
          },
          { Cookie: seeded.memberCookie },
        ),
      );

    const filePosted = await postRaw((form) =>
      form.append(
        "kind",
        new File(["evil"], "evil.txt", { type: "text/plain" }),
      ),
    );
    expect(filePosted.status).toBe(400);

    const duplicated = await postRaw((form) => {
      form.append("kind", "favorite");
      form.append("kind", "block");
    });
    expect(duplicated.status).toBe(400);

    await expect(
      seeded.repo.listRequesterMarks(seeded.org.id),
    ).resolves.toEqual([]);
    await expectAuditUnchanged(before);
  });

  it.each(["favorite", "block"] as const)(
    "个人单上标记（%s）：302，标记写到个人名下（不记标记人），审计条数不变",
    async (kind) => {
      const seeded = await grabbedPersonalJob();
      const before = await auditList();
      expect(before.total).toBe(0);

      const result = await runAction(
        seeded.requesterJobDetail,
        formActionArgs(
          seeded.job.id,
          { intent: "markWorker", kind },
          { Cookie: seeded.cookie },
        ),
      );

      expect(result.status).toBe(302);
      await expect(
        seeded.repo.listRequesterMarks("requester-1"),
      ).resolves.toEqual([
        {
          ownerId: "requester-1",
          workerId: "worker-1",
          kind,
          createdAt: expect.any(Date),
          markedBy: null,
        },
      ]);
      await expectAuditUnchanged(before);
    },
  );

  it("个人单上撤销：302，标记删掉，审计条数不变（先标记再撤销，两步都不写）", async () => {
    const seeded = await grabbedPersonalJob();
    const before = await auditList();
    const post = (fields: Record<string, string>) =>
      runAction(
        seeded.requesterJobDetail,
        formActionArgs(seeded.job.id, fields, { Cookie: seeded.cookie }),
      );

    expect((await post({ intent: "markWorker", kind: "favorite" })).status).toBe(
      302,
    );
    await expect(seeded.repo.listRequesterMarks("requester-1")).resolves.toHaveLength(
      1,
    );
    await expectAuditUnchanged(before);

    expect((await post({ intent: "unmarkWorker" })).status).toBe(302);
    await expect(seeded.repo.listRequesterMarks("requester-1")).resolves.toEqual(
      [],
    );
    await expectAuditUnchanged(before);
  });
});

describe("/requester/jobs/:jobId loader：Worker 头像（#2522）", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const HOUR_MS = 60 * 60 * 1000;
  const SELFIE_REF = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

  /** worker-1 一条核验记录；verified 为 true 时再审核通过。 */
  async function seedIdentity(verified: boolean) {
    const store = (workerRouteState.identityStore ??=
      new InMemoryIdentityVerificationStore());
    const submitted = await store.submit({
      id: "iv-avatar-1",
      workerId: "worker-1",
      documentType: "nz_driver_licence",
      expiresOn: "2030-01-01",
      idPhotoRef: "0f8fad5b-d9cb-469f-a165-70867728950e",
      selfieRef: SELFIE_REF,
      submittedAt: new Date("2027-01-01T00:00:00Z"),
    });
    if (!submitted.ok) throw new Error("seedIdentity: submit failed");
    if (!verified) return;
    const reviewed = await store.review("iv-avatar-1", {
      verified: true,
      reviewerId: "operator-general",
      at: new Date("2027-01-02T00:00:00Z"),
      legalNameEnc: LEGAL_NAME_ENC,
      idNumberEnc: ID_NUMBER_ENC,
    });
    if (!reviewed.ok) throw new Error(`seedIdentity: review failed ${reviewed.error}`);
  }

  /** 把这张 Assignment 推成 accepted，acceptedAt 取给定时刻。 */
  async function acceptAt(assignment: Assignment, acceptedAt: Date) {
    const saved = await workerRouteState.repo!.transitionAssignment(
      { ...assignment, status: "accepted", acceptedAt },
      preconditionOf(assignment.status, assignment),
    );
    if (saved === undefined) throw new Error("acceptAt: transition failed");
  }

  type AvatarData = { canMarkWorker: boolean; workerAvatarSrc: string | null };

  it("本单 Requester 在 Grab 后：workerAvatarSrc 为 /photos/<selfieRef>，不下发 workerId", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedIdentity(true);
    const job = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as AvatarData;

    expect(data.canMarkWorker).toBe(true);
    expect(data.workerAvatarSrc).toBe(`/photos/${SELFIE_REF}`);
    // 头像是 ADR 0021 的唯一例外：仍不下发 workerId 等身份信息。
    expect(JSON.stringify(data)).not.toContain("worker-1");
  });

  it("Organization Member 打开被 Grab 的组织单：同样看到头像", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedIdentity(true);
    const { org, job } = await seedOrgJob(true);
    await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as AvatarData & { organizationName: string | null };

    // 前提：走的是 Member 代看的放行路径。
    expect(data.organizationName).toBe(org.name);
    expect(data.workerAvatarSrc).toBe(`/photos/${SELFIE_REF}`);
  });

  it("验收后 6 天 23 小时：窗口内，仍有头像", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedIdentity(true);
    const job = await publishMyJob(marketplace);
    const assignment = await marketplace.grab("worker-1", job.id);
    await acceptAt(assignment, new Date(Date.now() - (7 * DAY_MS - HOUR_MS)));
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as AvatarData;

    expect(data.workerAvatarSrc).toBe(`/photos/${SELFIE_REF}`);
  });

  it("验收后第 8 天：Worker 区块仍在，但 workerAvatarSrc 为 null", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedIdentity(true);
    const job = await publishMyJob(marketplace);
    const assignment = await marketplace.grab("worker-1", job.id);
    await acceptAt(assignment, new Date(Date.now() - 8 * DAY_MS));
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as AvatarData;

    expect(data.canMarkWorker).toBe(true);
    expect(data.workerAvatarSrc).toBeNull();
  });

  it("还没被 Grab 的 Job：workerAvatarSrc 为 null", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedIdentity(true);
    const job = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as AvatarData;

    expect(data.canMarkWorker).toBe(false);
    expect(data.workerAvatarSrc).toBeNull();
  });

  it("Worker 只有待审核的核验（没有 verified）：workerAvatarSrc 为 null", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedIdentity(false);
    const job = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as AvatarData;

    expect(data.canMarkWorker).toBe(true);
    expect(data.workerAvatarSrc).toBeNull();
  });

  // #2646：disputed 的窗口终点是 Dispute 的 resolvedAt + 7×24h（#2510
  // 拍板），下面两条互为对照。resolvedAt 由 confirmVerdict 按 clock.now()
  // 写，假时钟起点在 2027-01-10（worker-routes.ts），比 loader 用的真实
  // new Date() 晚——不拨钟 resolvedAt 就在未来、窗口永远开着（用例空
  // 过），所以结案前先把钟拨到真实时刻往回推。
  it("disputed 结案 6 天：窗口内，仍有头像", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    await seedIdentity(true);
    const { job, assignment } = await seedDisputedJob(marketplace);
    workerRouteState.clock!.set(new Date(Date.now() - 6 * DAY_MS));
    await disputes.submitMoneyVerdict("operator-2", assignment.id, {
      kind: "payWorker",
    });
    await disputes.confirmVerdict("operator-1", assignment.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // 前提：结案已落库、Assignment 仍停在 disputed（不写 acceptedAt）。
    const record = await disputes.get(assignment.id);
    expect(record?.resolvedAt).toBeDefined();
    expect(await assignmentStatus(assignment.id)).toBe("disputed");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as AvatarData;

    expect(data.canMarkWorker).toBe(true);
    expect(data.workerAvatarSrc).toBe(`/photos/${SELFIE_REF}`);
  });

  it("disputed 结案第 8 天：Worker 区块仍在，但 workerAvatarSrc 为 null", async () => {
    const { requesterJobDetail, commitLogin, marketplace, disputes } =
      await loadRoutes();
    await seedIdentity(true);
    const { job, assignment } = await seedDisputedJob(marketplace);
    workerRouteState.clock!.set(new Date(Date.now() - 8 * DAY_MS));
    await disputes.submitMoneyVerdict("operator-2", assignment.id, {
      kind: "payWorker",
    });
    await disputes.confirmVerdict("operator-1", assignment.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // 前提：结案已落库、Assignment 仍停在 disputed（不写 acceptedAt）。
    const record = await disputes.get(assignment.id);
    expect(record?.resolvedAt).toBeDefined();
    expect(await assignmentStatus(assignment.id)).toBe("disputed");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as AvatarData;

    expect(data.canMarkWorker).toBe(true);
    expect(data.workerAvatarSrc).toBeNull();
  });

  it("withdrawn（Grab 后取消、未放弃）：Worker 区块仍在，但 workerAvatarSrc 为 null", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedIdentity(true);
    const job = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", job.id);
    // Grab 后取消（#19）：Assignment → withdrawn、不写 abandonedAt，
    // 属于免责退出，窗口直接关。
    await marketplace.cancelJob("requester-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as AvatarData;

    expect(data.canMarkWorker).toBe(true);
    expect(data.workerAvatarSrc).toBeNull();
  });
});

describe("/requester/jobs/:jobId action：markWorker / unmarkWorker（#739）", () => {
  /** requester-1 发布、worker-1 接下的单（有未放弃 Assignment）。 */
  async function seedGrabbedJob(marketplace: Marketplace): Promise<Job> {
    const job = await publishMyJob(marketplace);
    await marketplace.grab("worker-1", job.id);
    return job;
  }

  /** requester-1 名下当前标记（没有时 undefined）。 */
  async function myMark(): Promise<string | undefined> {
    return workerRouteState.repo!.getRequesterMark("requester-1", "worker-1");
  }

  it.each(["favorite", "block"] as const)(
    "标记 %s：302 重定向、标记落在接单的 worker-1 上",
    async (kind) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      const job = await seedGrabbedJob(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const result = await requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "markWorker", kind },
          { Cookie: cookie },
        ),
      );

      expect((result as Response).status).toBe(302);
      expect((result as Response).headers.get("location")).toBe(
        `/requester/jobs/${job.id}`,
      );
      expect(await myMark()).toBe(kind);
    },
  );

  it("block 覆盖 favorite（互斥，后写覆盖 kind），unmark 后标记消失", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await seedGrabbedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const post = (fields: Record<string, string>) =>
      requesterJobDetail.action(
        formActionArgs(job.id, fields, { Cookie: cookie }),
      );

    await post({ intent: "markWorker", kind: "favorite" });
    await post({ intent: "markWorker", kind: "block" });
    expect(await myMark()).toBe("block");

    const unmarked = await post({ intent: "unmarkWorker" });
    expect((unmarked as Response).status).toBe(302);
    expect(await myMark()).toBeUndefined();
  });

  it("没有标记时 unmark：302（no-op），不写库", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await seedGrabbedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "unmarkWorker" }, { Cookie: cookie }),
    );

    expect((result as Response).status).toBe(302);
    expect(await myMark()).toBeUndefined();
  });

  it.each(["BLOCK", "", "ban", " block"] as const)(
    "未知 kind %s：400，不写库（命令层白名单）",
    async (kind) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      const job = await seedGrabbedJob(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const caught = await catchThrown(() =>
        requesterJobDetail.action(
          formActionArgs(
            job.id,
            { intent: "markWorker", kind },
            { Cookie: cookie },
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
      expect(await myMark()).toBeUndefined();
    },
  );

  it.each([
    ["缺 kind 字段", (fd: FormData) => fd],
    [
      "重复 kind 字段",
      (fd: FormData) => {
        // 先放一个合法值再追加第二个：getAll 拿到两个，必须拒（不能
        // 静默取第一个，否则 kind=favorite&kind=block 会绕过）。
        fd.append("kind", "favorite");
        fd.append("kind", "block");
        return fd;
      },
    ],
    [
      "kind 是 File",
      (fd: FormData) => {
        fd.append(
          "kind",
          new File([new Uint8Array([1])], "kind.bin", {
            type: "application/octet-stream",
          }),
        );
        return fd;
      },
    ],
  ] as const)("非字符串形态（%s）：400，不写库", async (_, tamper) => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await seedGrabbedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // formActionArgs 的请求体是 URLSearchParams，发不出重复字段和
    // File，这里自己拼 FormData（写法同评分的 tamper 用例）。
    const fd = new FormData();
    fd.append("intent", "markWorker");

    const caught = await catchThrown(() =>
      requesterJobDetail.action({
        request: new Request(`http://x/requester/jobs/${job.id}`, {
          method: "post",
          headers: { Origin: "http://x", Cookie: cookie },
          body: tamper(fd),
        }),
        params: { jobId: job.id },
        context: {},
      } as Route.ActionArgs),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
    expect(await myMark()).toBeUndefined();
  });

  it("表单夹带 workerId=worker-2：被忽略，标记仍落在接单的 worker-1 上", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await seedGrabbedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "markWorker", kind: "block", workerId: "worker-2" },
        { Cookie: cookie },
      ),
    );

    expect((result as Response).status).toBe(302);
    expect(await myMark()).toBe("block");
    expect(
      await workerRouteState.repo!.getRequesterMark("requester-1", "worker-2"),
    ).toBeUndefined();
  });

  it.each([
    { id: "worker-1", label: "Worker" },
    { id: "operator-1", label: "Operator（财务）" },
    { id: "operator-2", label: "Operator（普通运营）" },
  ])(
    "$label 提交 markWorker / unmarkWorker（页面与 .data 请求）：403，不写库",
    async ({ id }) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      const job = await seedGrabbedJob(marketplace);
      // seedWorkerRouteUsers 只建 finance 档的 operator-1：general 档的
      // operator-2 在这里补（requireRole 与权限无关，两种档位都是 403）。
      if (id === "operator-2") {
        await workerRouteState.repo!.createUser({
          id: "operator-2",
          phone: "+64210000005",
          role: "operator",
          operatorPermission: "general",
        });
      }
      const cookie = await commitLogin(new Request("http://x/"), id);

      for (const fields of [
        { intent: "markWorker", kind: "favorite" },
        { intent: "unmarkWorker" },
      ] as Record<string, string>[]) {
        for (const url of [
          `http://x/requester/jobs/${job.id}`,
          `http://x/requester/jobs/${job.id}.data`,
        ]) {
          const caught = await catchThrown(() =>
            requesterJobDetail.action(
              formActionArgs(job.id, { ...fields }, { Cookie: cookie }, url),
            ),
          );
          expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
        }
      }

      expect(await myMark()).toBeUndefined();
    },
  );

  it("别人的单（intent=markWorker）：抛出 404，响应不带该单内容、不写库", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    // 登录用的 requester-1 与接单的 worker-1（publishMyJob 的用户集）。
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await marketplace.publishJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      address: {
        street: "12 Main Street",
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: "1060",
      },
    });
    await marketplace.grab("worker-1", theirs.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(
          theirs.id,
          { intent: "markWorker", kind: "block" },
          { Cookie: cookie },
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(JSON.stringify(caught)).not.toContain("Someone else's job");
    expect(await myMark()).toBeUndefined();
  });

  it.each(["markWorker", "unmarkWorker"] as const)(
    "没有 Assignment 的 Job（open）提交 %s：409（conflict + intent），不写库",
    async (intent) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      const job = await publishMyJob(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const result = (await requesterJobDetail.action(
        formActionArgs(
          job.id,
          intent === "markWorker"
            ? { intent, kind: "favorite" }
            : { intent },
          { Cookie: cookie },
        ),
      )) as { data: { conflict: boolean; intent?: string }; init: ResponseInit };

      expect(result.init.status).toBe(409);
      expect(result.data.conflict).toBe(true);
      expect(result.data.intent).toBe(intent);
      expect(await myMark()).toBeUndefined();
    },
  );
});

describe("/requester/jobs/:jobId markWorker / unmarkWorker：页面过期防护（#739 验收）", () => {
  it("loader 下发本单 Assignment 条数 markWorkerSeq：放弃后别人重新接单，条数从 1 变 2", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const load = () =>
      requesterJobDetail.loader(
        getDetailLoaderArgs(job.id, { Cookie: cookie }),
      ) as Promise<{ markWorkerSeq: number }>;

    const first = await marketplace.grab("worker-1", job.id);
    expect((await load()).markWorkerSeq).toBe(1);
    await marketplace.abandon("worker-1", first.id);
    await marketplace.grab("worker-2", job.id);
    expect((await load()).markWorkerSeq).toBe(2);
  });

  it.each([
    ["markWorker", { kind: "block" }],
    ["unmarkWorker", {}],
  ] as const)(
    "页面打开后换了接单的人（带回的 markWorkerSeq 过期）：%s 返回 409，新旧 Worker 的标记都不变",
    async (intent, extra) => {
      const { requesterJobDetail, commitLogin, marketplace } =
        await loadRoutes();
      const { job } = await seedAbandonedAndRegrabbed(marketplace);
      const repo = workerRouteState.repo!;
      // unmark 的基线：新接单的 worker-2 已被收藏，过期的「取消」不能删掉它。
      if (intent === "unmarkWorker") {
        await repo.setRequesterMark("requester-1", "worker-2", "favorite");
      }
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const result = await requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent, markWorkerSeq: "1", ...extra },
          { Cookie: cookie },
        ),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(409);
      expect((result as { data?: unknown }).data).toMatchObject({
        conflict: true,
        intent,
      });
      expect(await repo.getRequesterMark("requester-1", "worker-1")).toBe(
        undefined,
      );
      expect(await repo.getRequesterMark("requester-1", "worker-2")).toBe(
        intent === "unmarkWorker" ? "favorite" : undefined,
      );
    },
  );

  it("带回的 markWorkerSeq 与当前相符：照常标到当前接单的 worker-2（302）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job } = await seedAbandonedAndRegrabbed(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "markWorker", kind: "block", markWorkerSeq: "2" },
        { Cookie: cookie },
      ),
    );

    expect((result as Response).status).toBe(302);
    const repo = workerRouteState.repo!;
    expect(await repo.getRequesterMark("requester-1", "worker-2")).toBe(
      "block",
    );
    expect(
      await repo.getRequesterMark("requester-1", "worker-1"),
    ).toBeUndefined();
  });
});

/**
 * Organization 名义的 Job 的操作放行（#767 拆 2+3 部分 2）：Member
 *（requester-2，普通成员）在详情页的各操作以 { onBehalfOf: orgId } 发到
 * 命令层并写库；非成员与被移出者下一次打开或提交都得 404、不写库
 *（成员关系实时查，ADR 0007）。markWorker / unmarkWorker 保持个人名义
 *（归 #740），不在本 describe。
 */
describe("/requester/jobs/:jobId action：Organization 的单（Member 以 onBehalfOf 操作，#767 拆 2+3）", () => {
  /** Member（requester-2）的会话 cookie（commitLogin 从 loadRoutes 解构）。 */
  async function memberCookie(
    commitLogin: (
      request: Request,
      userId: string,
    ) => Promise<string>,
  ) {
    return commitLogin(new Request("http://x/"), "requester-2");
  }

  // #3421：详情页下发加价权限标志 canIncreasePrice，与服务端命令层的
  // paymentLimitFor 同一条规则（canPublishOnBehalf：判 paymentLimitCents
  // 键在不在，额度为 0 也是已授权）。个人单 access.member 为 undefined，
  // 一律 true。页面与 .data 请求走同一 loader，同一标志都要测。删掉
  // loader 里的字段或把键判断改成真值判断，这里的用例会红。
  // 「额度为 0 也算已授权」的行造不进存储（setter 与 PG 的 CHECK 都拒
  // 非正数），由 canPublishOnBehalf 的单测锁住（organization.test.ts）。
  it("admin 打开本企业 open 单：canIncreasePrice true（页面与 .data 请求）", async () => {
    for (const suffix of ["", ".data"] as const) {
      resetWorkerRouteState();
      const { requesterJobDetail, marketplace, commitLogin } =
        await loadRoutes();
      const { job } = await seedOrgOpenJob(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const data = (await requesterJobDetail.loader(
        getDetailLoaderArgs(
          job.id,
          { Cookie: cookie },
          `http://x/requester/jobs/${job.id}${suffix}`,
        ),
      )) as { status: string; canIncreasePrice: boolean };

      expect(data.status, suffix).toBe("open");
      expect(data.canIncreasePrice, suffix).toBe(true);
    }
  });

  it("无额度 Member（无 paymentLimitCents 键）打开本企业 open 单：canIncreasePrice false（页面与 .data 请求）", async () => {
    for (const suffix of ["", ".data"] as const) {
      resetWorkerRouteState();
      const { requesterJobDetail, marketplace, commitLogin } =
        await loadRoutes();
      const { job } = await seedOrgOpenJob(marketplace);
      const cookie = await memberCookie(commitLogin);

      const data = (await requesterJobDetail.loader(
        getDetailLoaderArgs(
          job.id,
          { Cookie: cookie },
          `http://x/requester/jobs/${job.id}${suffix}`,
        ),
      )) as { status: string; canIncreasePrice: boolean };

      expect(data.status, suffix).toBe("open");
      expect(data.canIncreasePrice, suffix).toBe(false);
    }
  });

  it("有额度的 Member 打开本企业 open 单：canIncreasePrice true（页面与 .data 请求）", async () => {
    for (const suffix of ["", ".data"] as const) {
      resetWorkerRouteState();
      const { requesterJobDetail, marketplace, commitLogin } =
        await loadRoutes();
      const { org, job } = await seedOrgOpenJob(marketplace);
      await workerRouteState
        .repo!.setOrganizationMemberPaymentLimit(org.id, "requester-2", 20000);
      const cookie = await memberCookie(commitLogin);

      const data = (await requesterJobDetail.loader(
        getDetailLoaderArgs(
          job.id,
          { Cookie: cookie },
          `http://x/requester/jobs/${job.id}${suffix}`,
        ),
      )) as { status: string; canIncreasePrice: boolean };

      expect(data.status, suffix).toBe("open");
      expect(data.canIncreasePrice, suffix).toBe(true);
    }
  });

  it("个人单（requester-1 自己的 open 单）：canIncreasePrice true（不误伤个人 Requester，页面与 .data 请求）", async () => {
    for (const suffix of ["", ".data"] as const) {
      resetWorkerRouteState();
      const { requesterJobDetail, commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const job = await seedOpenJob(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const data = (await requesterJobDetail.loader(
        getDetailLoaderArgs(
          job.id,
          { Cookie: cookie },
          `http://x/requester/jobs/${job.id}${suffix}`,
        ),
      )) as { status: string; canIncreasePrice: boolean };

      expect(data.status, suffix).toBe("open");
      expect(data.canIncreasePrice, suffix).toBe(true);
    }
  });

  it("Member 改价：302 回本页，价格更新、账本记两笔退款差额（onBehalfOf）", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const { job } = await seedOrgOpenJob(marketplace);
    const cookie = await memberCookie(commitLogin);

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "110.00" },
        { Cookie: cookie },
      ),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      `/requester/jobs/${job.id}`,
    );
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(11000);
    // 降价两笔退款差额（写法同本人的降价用例）：Job 价格差额 1000 +
    // Service Fee 差额 50。
    expect(await jobLedger(job.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          memo: "Refund Secured Amount",
          amount: 1000,
        }),
        expect.objectContaining({ memo: "Refund Service Fee", amount: 50 }),
      ]),
    );
  });

  // #2124：加价跳付款页对 Organization 名义同样成立（admin 无单张上限，
  // onBehalfOf 进同一分支）。#1993 拆 1/3：入口改按收款开关，「Stripe
  // 网关、非 Fake」（收款开关开）时同样放行。
  it("加价（关掉立即到账，收款开关开）：302 到这笔 Top-up 的付款页 ?topUp=，价格不动（onBehalfOf）", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const { job } = await seedOrgOpenJob(marketplace);
    workerRouteState.instantPayment = false;
    workerRouteState.paymentCollectionAvailable = true;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        { Cookie: cookie },
      ),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    const pending = await pendingPriceChangeTopUp(job.id);
    expect(pending).toBeDefined();
    expect(response.headers.get("Location")).toBe(
      `/requester/jobs/${job.id}/pay?topUp=${pending!.id}`,
    );
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
    expect(topUpIntentCount()).toBe(1);
  });

  // #2350 代理验收补充：放弃补付以 Organization 名义走 onBehalfOf；漏传时
  // Core 按本人比对 job.requesterId，Member 放弃会抛错。
  it("Member 放弃补付：302 回本页，Top-up 转 void、PI 取消、价格不动（onBehalfOf）", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const { job } = await seedOrgOpenJob(marketplace);
    workerRouteState.instantPayment = false;
    const adminCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );
    const raised = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        { Cookie: adminCookie },
      ),
    )) as Response;
    expect(raised.status).toBe(302);
    const pending = await pendingPriceChangeTopUp(job.id);
    expect(pending).toBeDefined();
    // #2351 起放弃补付按付款权限放行：给 requester-2 恰好等于三项合计
    //（13000 + 650 + paymentFee 399 = 14049，paymentFee =
    // 13650 × 2.7% = 368.55 → 369 + 30，#2964）的上限，等于上限放行。
    await workerRouteState.repo!.setOrganizationMemberPaymentLimit(
      job.requesterId,
      "requester-2",
      14_049,
    );
    const cancelSpy = vi.spyOn(
      workerRouteState.gateway!,
      "cancelPaymentIntent",
    );

    const result = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "abandonTopUp" },
        { Cookie: await memberCookie(commitLogin) },
      ),
    )) as Response;

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    expect(cancelSpy).toHaveBeenCalledWith(pending!.paymentIntentId);
    expect(await workerRouteState.repo!.getTopUp(pending!.id)).toMatchObject({
      status: "void",
    });
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
  });

  // #2351：Organization 名下 Job 的 Price Change 补付，只有 admin 或上限
  // 够付新总额的 Member 能放弃。每轮重置内存仓库，页面与 .data 各测一次；
  // 表单里夹带的大额上限字段不被读取（上限每次现查成员行）。
  it.each([
    ["没被授予上限的普通 Member", null],
    ["上限比三项合计少 1 分的 Member", 14_048],
  ] as const)(
    "%s 放弃补付：403，Top-up 仍 pending、PI 未取消（页面与 .data 请求，#2351）",
    async (_label, limit) => {
      for (const suffix of ["", ".data"]) {
        resetWorkerRouteState();
        const { requesterJobDetail, marketplace, commitLogin } =
          await loadRoutes();
        const { org, job } = await seedOrgOpenJob(marketplace);
        workerRouteState.instantPayment = false;
        const raised = (await requesterJobDetail.action(
          formActionArgs(
            job.id,
            { intent: "changePrice", price: "130.00" },
            {
              Cookie: await commitLogin(new Request("http://x/"), "requester-1"),
            },
          ),
        )) as Response;
        expect(raised.status, suffix).toBe(302);
        const pending = await pendingPriceChangeTopUp(job.id);
        expect(pending, suffix).toBeDefined();
        if (limit !== null) {
          await workerRouteState.repo!.setOrganizationMemberPaymentLimit(
            org.id,
            "requester-2",
            limit,
          );
        }
        const cookie = await memberCookie(commitLogin);
        const cancelSpy = vi.spyOn(
          workerRouteState.gateway!,
          "cancelPaymentIntent",
        );

        const caught = await catchThrown(() =>
          requesterJobDetail.action(
            formActionArgs(
              job.id,
              {
                intent: "abandonTopUp",
                paymentLimitCents: "99999999",
                limitCents: "99999999",
              },
              { Cookie: cookie },
              `http://x/requester/jobs/${job.id}${suffix}`,
            ),
          ),
        );

        expect((caught as { init?: ResponseInit }).init?.status, suffix).toBe(
          403,
        );
        expect(cancelSpy, suffix).toHaveBeenCalledTimes(0);
        expect(
          await workerRouteState.repo!.getTopUp(pending!.id),
          suffix,
        ).toMatchObject({ status: "pending" });
        expect(
          (await workerRouteState.repo!.getJob(job.id))!.price,
          suffix,
        ).toBe(12000);
        cancelSpy.mockRestore();
      }
    },
  );

  it("admin 放弃 Organization 名下的补付：302 回本页，Top-up 转 void、PI 取消（不限额，#2351）", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const { job } = await seedOrgOpenJob(marketplace);
    workerRouteState.instantPayment = false;
    const adminCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );
    const raised = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        { Cookie: adminCookie },
      ),
    )) as Response;
    expect(raised.status).toBe(302);
    const pending = await pendingPriceChangeTopUp(job.id);
    expect(pending).toBeDefined();
    const cancelSpy = vi.spyOn(
      workerRouteState.gateway!,
      "cancelPaymentIntent",
    );

    const result = (await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "abandonTopUp" }, { Cookie: adminCookie }),
    )) as Response;

    expect(result.status).toBe(302);
    expect(cancelSpy).toHaveBeenCalledWith(pending!.paymentIntentId);
    expect(await workerRouteState.repo!.getTopUp(pending!.id)).toMatchObject({
      status: "void",
    });
  });

  // #2154 代理验收补充：已有一笔待补付时，未授权 Member 再加价先拿到
  // 403，不会被 TopUpAlreadyPendingError 引到那一笔的付款页（Core 先查
  // 付款权限、再记 Top-up；顺序调反时这条变红）。
  it("已有待补付时未授权 Member 加价：403 paymentNotAuthorized，不跳付款页、不另记 Top-up（onBehalfOf）", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const { job } = await seedOrgOpenJob(marketplace);
    workerRouteState.instantPayment = false;
    const adminCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );
    const first = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "130.00" },
        { Cookie: adminCookie },
      ),
    )) as Response;
    expect(first.status).toBe(302);
    const pending = await pendingPriceChangeTopUp(job.id);
    expect(pending).toBeDefined();

    const result = (await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "changePrice", price: "140.00" },
        { Cookie: await memberCookie(commitLogin) },
      ),
    )) as {
      data: { fieldErrors: { price: string } };
      init: ResponseInit;
    };

    expect(result).not.toBeInstanceOf(Response);
    expect(result.init.status).toBe(403);
    expect(result.data.fieldErrors.price).toBe("paymentNotAuthorized");
    expect(topUpIntentCount()).toBe(1);
    expect(
      (await workerRouteState.repo!.getTopUpsByJobIds([job.id]))
        .get(job.id)!
        .map((topUp) => topUp.id),
    ).toEqual([pending!.id]);
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
  });

  // 页面请求与 .data 请求各测一次（#1038 部分 2 验收标准）：每轮重置
  // 内存仓库并重新 seed，两轮互不影响。
  it("未授权 Member（上限为 NULL）加价：403 paymentNotAuthorized，不扣款、不记账、价格不变、回显输入（#1038 决定 B；页面与 .data 请求）", async () => {
    for (const suffix of ["", ".data"]) {
      resetWorkerRouteState();
      const { requesterJobDetail, marketplace, commitLogin } =
        await loadRoutes();
      const { job } = await seedOrgOpenJob(marketplace);
      const cookie = await memberCookie(commitLogin);
      const ledgerBefore = (await jobLedger(job.id)).length;

      const result = (await requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "changePrice", price: "130.00" },
          { Cookie: cookie },
          `http://x/requester/jobs/${job.id}${suffix}`,
        ),
      )) as {
        data: { fieldErrors: { price: string }; priceValue: string };
        init: ResponseInit;
      };

      // seedOrgUsers 只把 requester-2 加成普通成员、不设上限：加价是
      // 权限问题 403（不是 #867 的金额问题 400）。删掉命令层的 0 上限
      // 或路由层的映射，这里的断言都会变红。
      expect(result.init.status, suffix).toBe(403);
      expect(result.data.fieldErrors.price, suffix).toBe("paymentNotAuthorized");
      expect(result.data.priceValue, suffix).toBe("130.00");
      expect((await workerRouteState.repo!.getJob(job.id))!.price, suffix).toBe(
        12000,
      );
      expect(await jobLedger(job.id), suffix).toHaveLength(ledgerBefore);
    }
  });

  it("已授权 Member 加价超本人上限：400 paymentLimitExceeded，不扣款、不记账、价格不变、回显输入（#867；页面与 .data 请求）", async () => {
    for (const suffix of ["", ".data"]) {
      resetWorkerRouteState();
      const { requesterJobDetail, marketplace, commitLogin } =
        await loadRoutes();
      const { org, job } = await seedOrgOpenJob(marketplace);
      // 先授权：上限比新总额（130.00 + 650 = 13650）少 1 分。
      await workerRouteState
        .repo!.setOrganizationMemberPaymentLimit(org.id, "requester-2", 13_649);
      const cookie = await memberCookie(commitLogin);
      const ledgerBefore = (await jobLedger(job.id)).length;

      const result = (await requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "changePrice", price: "130.00" },
          { Cookie: cookie },
          `http://x/requester/jobs/${job.id}${suffix}`,
        ),
      )) as {
        data: { fieldErrors: { price: string }; priceValue: string };
        init: ResponseInit;
      };

      expect(result.init.status, suffix).toBe(400);
      expect(result.data.fieldErrors.price, suffix).toBe("paymentLimitExceeded");
      expect(result.data.priceValue, suffix).toBe("130.00");
      expect((await workerRouteState.repo!.getJob(job.id))!.price, suffix).toBe(
        12000,
      );
      expect(await jobLedger(job.id), suffix).toHaveLength(ledgerBefore);
    }
  });

  // 命令层的 403 不只来自「未授权加价」：路由核对成员关系之后、命令层
  // 实时查成员之前被移出 Organization，requesterIdFor 也抛 403——降价时
  // 不能映射成「没有加价的权限」，照旧原样抛出（#1137 审查意见 2）。
  it("降价时命令层 403（核对后被移出 Organization）：不映射成 paymentNotAuthorized，原样抛出、价格不变", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const { org, job } = await seedOrgOpenJob(marketplace);
    const cookie = await memberCookie(commitLogin);
    const ledgerBefore = (await jobLedger(job.id)).length;
    const repo = workerRouteState.repo!;
    // 第一次查成员行（路由的访问核对）照常；第二次（命令层）之前移出。
    const realGetMember = repo.getOrganizationMember.bind(repo);
    let calls = 0;
    vi.spyOn(repo, "getOrganizationMember").mockImplementation(
      async (orgId, userId) => {
        calls += 1;
        if (calls === 2) {
          expect(await repo.removeOrganizationMember(org.id, "requester-2")).toBe(
            "removed",
          );
        }
        return realGetMember(orgId, userId);
      },
    );

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "changePrice", price: "110.00" },
          { Cookie: cookie },
        ),
      ),
    );

    expect(calls).toBeGreaterThanOrEqual(2);
    expect(
      (caught as { data?: { fieldErrors?: { price?: string } } } | undefined)
        ?.data?.fieldErrors?.price,
    ).not.toBe("paymentNotAuthorized");
    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect((await repo.getJob(job.id))!.price).toBe(12000);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it("Member 取消：302 回本页，Job 变 cancelled、账本记整单退款（onBehalfOf）", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const { job } = await seedOrgOpenJob(marketplace);
    const cookie = await memberCookie(commitLogin);
    const ledgerBefore = (await jobLedger(job.id)).length;

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "cancel" }, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      `/requester/jobs/${job.id}`,
    );
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
      "cancelled",
    );
    // open 单取消记整单三笔退款（Job 价格 + Service Fee + 支付手续费，#2967）。
    expect(await jobLedger(job.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          memo: "Refund Secured Amount",
          amount: 12000,
        }),
        expect.objectContaining({ memo: "Refund Service Fee", amount: 600 }),
        expect.objectContaining({ memo: "Refund Payment Fee", amount: 370 }),
      ]),
    );
    expect((await jobLedger(job.id)).length).toBe(ledgerBefore + 3);
  });

  it("Member 确认验收：302 回本页，Assignment 推进 accepted、账本记 Acceptance（onBehalfOf）", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const org = await seedOrgUsers();
    const { job, assignment } = await seedEvidenceSubmitted(
      marketplace,
      org.id,
    );
    const cookie = await memberCookie(commitLogin);
    const ledgerBefore = (await jobLedger(job.id)).length;

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "accept" }, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect(await assignmentStatus(assignment.id)).toBe("accepted");
    const entries = await jobLedger(job.id);
    expect(entries.length).toBeGreaterThan(ledgerBefore);
    expect(entries.some((e) => e.memo === "Acceptance")).toBe(true);
  });

  it("Member 打回：302 回本页，Assignment 进入 rejected、rejections 记 1 条（onBehalfOf，#768 合进来后补接）", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const org = await seedOrgUsers();
    const { job, assignment } = await seedEvidenceSubmitted(
      marketplace,
      org.id,
    );
    const cookie = await memberCookie(commitLogin);
    const ledgerBefore = (await jobLedger(job.id)).length;

    const result = await requesterJobDetail.action(
      multipartActionArgs(job.id, rejectForm(), { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    const stored = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(stored?.status).toBe("rejected");
    expect(stored?.rejections).toHaveLength(1);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  it("Member 评分：302 回本页，评分记到该 Assignment 的 Worker 名下（raterId 是 orgId）", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const org = await seedOrgUsers();
    const { job, assignment } = await seedAcceptedJob(marketplace, org.id);
    const cookie = await memberCookie(commitLogin);

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "rate", score: "5" },
        { Cookie: cookie },
      ),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    const stored = await workerRouteState.repo!.getRating(
      assignment.id,
      "requester",
    );
    // onBehalfOf 的名义是 orgId（ADR 0007：Organization 名下的 Job 存的
    // requesterId 就是 orgId，评分的 raterId 与它一致）。
    expect(stored).toMatchObject({
      score: 5,
      raterId: org.id,
      rateeId: "worker-1",
    });
  });

  it.each(["approveVariation", "rejectVariation"] as const)(
    "Member %s：302 回本页，Variation 状态更新（onBehalfOf）",
    async (intent) => {
      const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
      const org = await seedOrgUsers();
      const { job, assignment } = await seedPendingVariation(
        marketplace,
        org.id,
      );
      const cookie = await memberCookie(commitLogin);
      // 生产外网关可用（fake 网关）：批准先记待补付、立即到账（#2186）。
      // 网关不可用的拦截与本人单共用，不在本 describe 重复。

      const result = await requesterJobDetail.action(
        formActionArgs(job.id, { intent }, { Cookie: cookie }),
      );

      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(302);
      const latest = await workerRouteState.repo!.getAssignment(assignment.id);
      expect(latest!.variations.at(-1)!.status).toBe(
        intent === "approveVariation" ? "approved" : "rejected",
      );
      if (intent === "approveVariation") {
        // 批准不再直接扣款：补付走 Top-up PI（Fake 网关立即到账）。
        expect(topUpIntentCount()).toBe(1);
      }
    },
  );

  it("Member 交 Operator 终裁：302 回本页，Assignment 回 disputed（onBehalfOf）", async () => {
    const { requesterJobDetail, marketplace, disputes, commitLogin } = await loadRoutes();
    const org = await seedOrgUsers();
    const { job, assignment } = await seedReworkSubmitted(
      marketplace,
      disputes,
      org.id,
    );
    const cookie = await memberCookie(commitLogin);

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "escalate" }, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect(await assignmentStatus(assignment.id)).toBe("disputed");
  });

  it("非成员提交（intent=changePrice）：404，不写库、不扣款", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const { job } = await seedOrgOpenJob(marketplace, false);
    const cookie = await memberCookie(commitLogin);
    const ledgerBefore = (await jobLedger(job.id)).length;

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "changePrice", price: "110.00" },
          { Cookie: cookie },
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });

  // 成员关系实时查（ADR 0007）：被移出后下一次打开或提交都 404、不写库。
  it("Member 被移出后：loader 与 action（页面与 .data）都 404，不写库", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const { org, job } = await seedOrgOpenJob(marketplace);
    const cookie = await memberCookie(commitLogin);
    // 发布时已记的 SECURED / FEE 账是基线：移出后的提交不能再多一笔。
    const ledgerBefore = (await jobLedger(job.id)).length;

    // 移出前 Member 能打开（对照：不是登录或路由本身的问题）。
    const before = await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    );
    expect((before as { organizationName: string | null }).organizationName).toBe(
      org.name,
    );

    const removal = await workerRouteState.repo!.removeOrganizationMember(
      org.id,
      "requester-2",
    );
    expect(removal).toBe("removed");

    const loaderCaught = await catchThrown(() =>
      requesterJobDetail.loader(
        getDetailLoaderArgs(job.id, { Cookie: cookie }),
      ),
    );
    const loaderDataCaught = await catchThrown(() =>
      requesterJobDetail.loader(
        getDetailLoaderArgs(job.id, { Cookie: cookie }, `http://x/requester/jobs/${job.id}.data`),
      ),
    );
    expect((loaderCaught as { init?: ResponseInit }).init?.status).toBe(404);
    expect((loaderDataCaught as { init?: ResponseInit }).init?.status).toBe(404);

    const actionCaught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "changePrice", price: "110.00" },
          { Cookie: cookie },
        ),
      ),
    );
    const actionDataCaught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "changePrice", price: "110.00" },
          { Cookie: cookie },
          `http://x/requester/jobs/${job.id}.data`,
        ),
      ),
    );
    expect((actionCaught as { init?: ResponseInit }).init?.status).toBe(404);
    expect((actionDataCaught as { init?: ResponseInit }).init?.status).toBe(404);
    expect((await workerRouteState.repo!.getJob(job.id))!.price).toBe(12000);
    expect(await jobLedger(job.id)).toHaveLength(ledgerBefore);
  });
});

// ---------------------------------------------------------------------------
// 质保区块 / Warranty Claim（#1542，#1484 拆 1/2）：Requester 在已验收的
// Job 详情页发起 Claim。失败路径逐条断言 Claim store 里没有新增记录
// （直读 store，不经过路由）。#1543（拆 2/2）起区块列出这个 Assignment 的
// 全部 Claim（含已结束的），发起表单仍按「有没有未结束的 Claim」显示。
// ---------------------------------------------------------------------------
const ALL_CLAIM_STATUSES: readonly WarrantyClaimStatus[] = [
  "open",
  "accepted",
  "repairSubmitted",
  "closed",
  "refused",
  "timedOut",
  "guaranteed",
  "recoveryEscalated",
  "reassigned",
];

/** Claim store 里的全部 Claim（按插入顺序）。store 还没建过时是空数组。 */
async function allClaims(): Promise<WarrantyClaim[]> {
  const store = workerRouteState.warrantyClaimStore;
  if (store === undefined) {
    return [];
  }
  return store.listByStatuses(ALL_CLAIM_STATUSES);
}

/** loader 下发的质保区块里的一张 Claim（#1543）：id 只给列表项当 React
 *  key；没有译文时不放 translatedDescriptionText 键。#1978 起每张还带
 *  这张 Claim 的 Dispute 状态（无记录是 null）与 canRaiseDispute。
 *  #2804 起原 Worker 已提交返修且带照片的还带 repairPhotos 与 repairNote
 *  （没有说明是 null）。 */
type LoaderClaim = {
  id: string;
  descriptionText: string;
  translatedDescriptionText?: string;
  raisedAtText: string;
  status: WarrantyClaimStatus;
  displayStatus: WarrantyClaimStatus | "reassignedRepairSubmitted";
  canConfirm: boolean;
  dispute: { pending: boolean } | null;
  canRaiseDispute: boolean;
  repairPhotos?: Array<{ src: string }>;
  repairNote?: { lang: string; original: string; translated?: string } | null;
  // Guarantee 赔付（#3038）：只有 guaranteed 的 Claim 下发；null 是没
  // 对上分录（兜底用原状态文案），status null 是存量分录；
  // offlineTransferred 是财务已登记线下转账（#3059）。
  guaranteeRefund?: {
    amountCents: number;
    status: "refunded" | "offlineTransferred" | "processing" | null;
  } | null;
};

/** loader 下发的质保区块：claims 是这个 Assignment 的全部 Claim，按发起
 *  时间倒序（#1543）；canRaise = 在质保期内且其中没有未结束的 Claim。 */
type LoaderWarranty = {
  endsOnText: string;
  canRaise: boolean;
  /** Guarantee 已赔满（#3320）：canRaise false 时按它区分「额度用尽」
   *  与「质保期已结束」两种文案。 */
  guaranteeExhausted: boolean;
  claims: LoaderClaim[];
};

/** loader 下发的 Claim 列表压成 [说明原文, 状态]（断言顺序和内容用）。 */
function claimSummary(warranty: LoaderWarranty | null): string[][] {
  return (warranty?.claims ?? []).map((claim) => [
    claim.descriptionText,
    claim.status,
  ]);
}

/** 把一张 open 的 Claim 按命令链关掉（#1543 造已结束的 Claim）：原
 *  Worker（seedWorkerRouteUsers 的 worker-1）接受、提交返修，Requester
 *  确认 → closed。 */
async function closeClaim(
  warrantyClaims: WarrantyClaims,
  claim: WarrantyClaim,
): Promise<void> {
  const accepted = await warrantyClaims.accept("worker-1", claim.id);
  const submitted = await warrantyClaims.submitRepair("worker-1", accepted.id, { photos: [PNG_BYTES] });
  await warrantyClaims.confirm("requester-1", submitted.id);
}

type JobDetailModule = typeof import("./requester.jobs.$jobId");

/** loader 下发的 warranty（质保区块数据）。 */
async function loadWarranty(
  requesterJobDetail: JobDetailModule,
  jobId: string,
  cookie: string,
): Promise<LoaderWarranty | null> {
  const result = (await requesterJobDetail.loader(
    getDetailLoaderArgs(jobId, { Cookie: cookie }),
  )) as unknown as { warranty: LoaderWarranty | null };
  return result.warranty;
}

/**
 * action 的结果归一成 { status, body, location }：return 的 data()、throw 的
 * 403 Response 与 data() 都算数；其余异常（如 Core 的普通 Error 冒上来）按
 * 500 记——恶意输入用例靠它抓住「路由没先挡」。location 只在结果是
 * Response 时取 Location 头（重定向目标），其余为 null。
 */
async function runActionWithLocation(
  requesterJobDetail: JobDetailModule,
  args: Route.ActionArgs,
): Promise<{ status: number; body: unknown; location: string | null }> {
  const outcomeOf = (response: Response) => ({
    status: response.status,
    body: null,
    location: response.headers.get("Location"),
  });
  const thrownToOutcome = (error: unknown) => {
    if (error instanceof Response) {
      return outcomeOf(error);
    }
    const { data: body, init } = (error ?? {}) as {
      data?: unknown;
      init?: ResponseInit;
    };
    if (init?.status === undefined) {
      return { status: 500, body: null, location: null };
    }
    return { status: init.status, body: body ?? null, location: null };
  };
  try {
    const result = (await requesterJobDetail.action(args)) as unknown;
    if (result instanceof Response) {
      return outcomeOf(result);
    }
    const { data: body, init } = result as { data: unknown; init?: ResponseInit };
    return { status: init?.status ?? 200, body, location: null };
  } catch (error) {
    return thrownToOutcome(error);
  }
}

/**
 * 同 runActionWithLocation，但不带 location（整体比对 { status, body } 的
 * 用例都走它，返回里不能多出字段）。「成功但什么都不变」的 302 用例改用
 * runActionWithLocation 断言回的是工单页：没带登录态时 requireRole 打去
 * /login 也是 302，只看 status 会让「审计条数不变」空过（#3912）。
 */
async function runAction(
  requesterJobDetail: JobDetailModule,
  args: Route.ActionArgs,
): Promise<{ status: number; body: unknown }> {
  const { status, body } = await runActionWithLocation(requesterJobDetail, args);
  return { status, body };
}

/** requester-1 的单：换成指定 Category 发布后推进到已验收（general-repair
 * 之外 Category 的质保天数不同，如 rubbish-removal 是 0 天）。 */
async function seedAcceptedJobOfCategory(
  marketplace: Marketplace,
  categoryId: string,
) {
  const category = PRESET_CATEGORIES.find((c) => c.id === categoryId);
  if (category === undefined) {
    throw new Error(`预置里没有 ${categoryId}`);
  }
  await seedWorkerRouteUsers(workerRouteState.repo!);
  const job = await seedOpenJob(workerRouteState.repo!, snapshotOf(category));
  const grabbed = await marketplace.grab("worker-1", job.id);
  await atCheckInOpen(workerRouteState.clock!, job, () =>
    marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
      location: CHECK_IN_LOCATION,
    }),
  );
  const submitted = await marketplace.submitCompletionEvidence(
    "worker-1",
    grabbed.id,
    {
      // 预置 Category 最少 2 张完工照片。
      photos: [withCapture(new Uint8Array([2])), withCapture(new Uint8Array([3]))],
      note: { text: "All done.", lang: "en" },
      location: EVIDENCE_LOCATION,
    },
  );
  return {
    job,
    assignment: await marketplace.accept("requester-1", submitted.id),
  };
}

/** 给账号建会话；账号不存在时先建（requester-2 一类）。 */
async function commitLoginFor(
  userId: string,
  create?: { phone: string; role: "requester" | "worker" | "operator" },
) {
  const { commitLogin } = await loadRoutes();
  if (create !== undefined && (await workerRouteState.repo!.getUser(userId)) === undefined) {
    await workerRouteState.repo!.createUser({ id: userId, ...create });
  }
  return commitLogin(new Request("http://x/"), userId);
}

describe("/requester/jobs/:jobId action：发起 Warranty Claim（#1542）", () => {
  // loader / action 判 Variation 过期、质保期是否结束用真实时钟（new Date()），
  // 造数走夹具 FakeClock（2027-01-10 起）：真实日期一晚于夹具时刻，
  // Variation 就算过期、质保期就算结束。钉在 REAL_NOW_PIN（只伪造 Date）。
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(REAL_NOW_PIN);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const DESCRIPTION = "Tap in the kitchen is still dripping";
  const CLAIM_FIELDS = { intent: "raiseWarrantyClaim", description: DESCRIPTION };

  // loader 的「现在」是生产时钟 new Date()：系统时间跟着 fake clock 走，
  // 登录也在同一条时间线上（写法同 #601 的超时用例），否则把系统时间
  // 拨到质保期外时会话先过期，loader 302 去登录页。
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 已验收（30 天质保）+ requester-1 的会话；调用起系统时间 = fake clock。 */
  async function seedAcceptedWithCookie() {
    const routes = await loadRoutes();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    const { job } = await seedAcceptedJob(routes.marketplace);
    const cookie = await routes.commitLogin(new Request("http://x/"), "requester-1");
    return { ...routes, job, cookie };
  }

  const post = (
    requesterJobDetail: JobDetailModule,
    jobId: string,
    description: string,
    cookie: string,
  ) =>
    runAction(
      requesterJobDetail,
      formActionArgs(
        jobId,
        { intent: "raiseWarrantyClaim", description },
        { Cookie: cookie },
      ),
    );

  it("质保期内发起：302 回本页，Claim 落库为 open、说明记原文与界面语言；loader 随后下发这张 Claim、不再给表单", async () => {
    const { requesterJobDetail, job, cookie } = await seedAcceptedWithCookie();
    // 发起前：在期内、没有未结束 Claim，给表单。
    expect(await loadWarranty(requesterJobDetail, job.id, cookie)).toMatchObject({
      canRaise: true,
      claims: [],
    });

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, CLAIM_FIELDS, { Cookie: cookie }),
    );
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      `/requester/jobs/${job.id}`,
    );

    const claims = await allClaims();
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({
      status: "open",
      requesterId: "requester-1",
      jobId: job.id,
      description: { text: DESCRIPTION, lang: "en" },
    });

    const warranty = await loadWarranty(requesterJobDetail, job.id, cookie);
    expect(warranty).toMatchObject({
      canRaise: false,
      claims: [{ descriptionText: DESCRIPTION, status: "open" }],
    });
    expect(warranty!.claims[0]!.raisedAtText).not.toBe("");
    // 只下发格式化好的串和状态（#1543 起 id 也下发，只给列表项当 React
    // key）：键集合固定，不带 Date、workerId、requesterId、assignmentId
    // 或整条 Claim。
    expect(Object.keys(warranty!).sort()).toEqual([
      "canRaise",
      "claims",
      "endsOnText",
      // #3320：额度用尽标记，canRaise false 时区分两种文案。
      "guaranteeExhausted",
    ]);
    // #1978 起每张 Claim 还带 dispute（这条没有 Dispute，null）和
    // canRaiseDispute（open 不在可争议的状态，false）。
    expect(warranty!.claims[0]).toMatchObject({
      dispute: null,
      canRaiseDispute: false,
    });
    expect(Object.keys(warranty!.claims[0]!).sort()).toEqual([
      "canConfirm",
      "canRaiseDispute",
      "descriptionText",
      "displayStatus",
      "dispute",
      "id",
      "raisedAtText",
      "status",
    ]);
    // 到期日是展示串（日期），不是 ISO 时刻。
    expect(warranty!.endsOnText).not.toMatch(/T\d{2}:|\.\d{3}Z$/);
  });

  it("zh-CN 阅读者：到期日与发起时间按中文格式下发；说明是用户内容，原文不变", async () => {
    const { requesterJobDetail, job, cookie } = await seedAcceptedWithCookie();
    await requesterJobDetail.action(
      formActionArgs(job.id, CLAIM_FIELDS, { Cookie: cookie }),
    );
    const zhCookie = `${cookie}; ${await serializeLangCookie("zh-CN")}`;
    const en = await loadWarranty(requesterJobDetail, job.id, cookie);
    const zh = await loadWarranty(requesterJobDetail, job.id, zhCookie);
    expect(en).not.toBeNull();
    expect(zh).not.toBeNull();
    expect(zh!.endsOnText).not.toBe(en!.endsOnText);
    expect(zh!.claims[0]!.raisedAtText).not.toBe(en!.claims[0]!.raisedAtText);
    expect(zh!.claims[0]!.descriptionText).toBe(DESCRIPTION);
  });

  it("界面语言是 zh-CN 时发起：Claim 记的原文语言是 zh-CN", async () => {
    const { requesterJobDetail, job, cookie } = await seedAcceptedWithCookie();
    const outcome = await post(
      requesterJobDetail,
      job.id,
      "水龙头还在滴水",
      `${cookie}; ${await serializeLangCookie("zh-CN")}`,
    );
    expect(outcome.status).toBe(302);
    expect((await allClaims())[0].description).toEqual({
      text: "水龙头还在滴水",
      lang: "zh-CN",
    });
  });

  it("跨站 POST（外站 Origin）：抛出 403，不落库", async () => {
    const { requesterJobDetail, job, cookie } = await seedAcceptedWithCookie();

    const outcome = await runAction(
      requesterJobDetail,
      formActionArgs(job.id, CLAIM_FIELDS, {
        Cookie: cookie,
        Origin: "https://evil.example",
      }),
    );
    expect(outcome.status).toBe(403);
    expect(await allClaims()).toHaveLength(0);
  });

  it.each(["worker-1", "operator-1"] as const)(
    "%s 提交（页面请求与 .data 请求）：403，不落库",
    async (userId) => {
      const { requesterJobDetail, job } = await seedAcceptedWithCookie();
      const cookie = await commitLoginFor(userId);
      const dataUrl = `http://x/requester/jobs/${job.id}.data`;

      expect(
        (await runAction(requesterJobDetail, formActionArgs(job.id, CLAIM_FIELDS, { Cookie: cookie }))).status,
      ).toBe(403);
      expect(
        (await runAction(requesterJobDetail, formActionArgs(job.id, CLAIM_FIELDS, { Cookie: cookie }, dataUrl)))
          .status,
      ).toBe(403);
      expect(await allClaims()).toHaveLength(0);
    },
  );

  it("别的 Requester 提交：抛出 404（与 loader 同一个门），响应不带说明、不落库", async () => {
    const { requesterJobDetail, job } = await seedAcceptedWithCookie();
    const cookie = await commitLoginFor("requester-2", {
      phone: "+64210000009",
      role: "requester",
    });

    const outcome = await post(requesterJobDetail, job.id, DESCRIPTION, cookie);
    expect(outcome.status).toBe(404);
    expect(JSON.stringify(outcome.body ?? {})).not.toContain("Tap");
    expect(await allClaims()).toHaveLength(0);
  });

  it("不存在的 Job：抛出 404，不落库", async () => {
    const { requesterJobDetail, cookie } = await seedAcceptedWithCookie();

    const outcome = await post(requesterJobDetail, "nonexistent", DESCRIPTION, cookie);
    expect(outcome.status).toBe(404);
    expect(await allClaims()).toHaveLength(0);
  });

  describe.each([
    ["控制字符", controlChars],
    ["反斜杠与斜杠", slashBackslash],
    ["协议与 @", protocolAndAt],
    ["非 ASCII 近形字符", nonAsciiLookalikes],
    ["空串与超长", emptyAndLong],
  ] as const)("说明字段过恶意输入用例集：%s", (_, cases) => {
    it.each([...cases])(
      "$label：返回字段错误或按普通文本落库，不 500",
      async ({ value }) => {
        const { requesterJobDetail, job, cookie } = await seedAcceptedWithCookie();

        const outcome = await post(requesterJobDetail, job.id, value, cookie);
        // 路由没先挡时 Core 的 validateClaimDescription 抛普通 Error
        //（500）：这里必须不是 500。
        expect(outcome.status).not.toBe(500);
        const claims = await allClaims();
        if (outcome.status === 400) {
          // 400 只带固定错误码：不回显提交的说明。
          const body = outcome.body as { fieldErrors: { description: string } };
          expect(body).toEqual({ fieldErrors: { description: expect.any(String) } });
          expect(["required", "invalidCharacters", "tooLong"]).toContain(
            body.fieldErrors.description,
          );
          if (value.trim() !== "") {
            expect(JSON.stringify(outcome.body)).not.toContain(value.trim());
          }
          expect(claims).toHaveLength(0);
          return;
        }
        // 普通文本（斜杠、协议、@、近形字符）：302，原样（trim 后）落一条。
        expect(outcome.status).toBe(302);
        expect(claims).toHaveLength(1);
        expect(claims[0].description.text).toBe(value.trim());
      },
    );
  });

  it("控制字符逐条都是 400 字段错误（required / invalidCharacters），不落库", async () => {
    const { requesterJobDetail, job, cookie } = await seedAcceptedWithCookie();
    const codes = new Set<string>();
    for (const { value } of controlChars) {
      const outcome = await post(requesterJobDetail, job.id, value, cookie);
      expect(outcome.status).toBe(400);
      codes.add(
        (outcome.body as { fieldErrors: { description: string } }).fieldErrors
          .description,
      );
    }
    // 单独的 TAB/LF/CR trim 后为空 → required；夹在文本里的 → invalidCharacters。
    expect(codes).toEqual(new Set(["required", "invalidCharacters"]));
    expect(await allClaims()).toHaveLength(0);
  });

  it("空或超过 500 字：400 字段错误（required / tooLong），不落库；恰好 500 字放行", async () => {
    const { requesterJobDetail, job, cookie } = await seedAcceptedWithCookie();

    expect(await post(requesterJobDetail, job.id, "", cookie)).toEqual({
      status: 400,
      body: { fieldErrors: { description: "required" } },
    });
    expect(await post(requesterJobDetail, job.id, "   ", cookie)).toEqual({
      status: 400,
      body: { fieldErrors: { description: "required" } },
    });
    expect(await post(requesterJobDetail, job.id, "a".repeat(501), cookie)).toEqual({
      status: 400,
      body: { fieldErrors: { description: "tooLong" } },
    });
    expect(await allClaims()).toHaveLength(0);

    const longest = "a".repeat(500);
    expect((await post(requesterJobDetail, job.id, longest, cookie)).status).toBe(302);
    expect((await allClaims())[0].description.text).toBe(longest);
  });

  it("说明是文件条目（multipart 的 File，非字符串）：400 required，不落库", async () => {
    const { requesterJobDetail, job, cookie } = await seedAcceptedWithCookie();
    const fd = new FormData();
    fd.set("intent", "raiseWarrantyClaim");
    fd.set(
      "description",
      new File(["not a description"], "note.txt", { type: "text/plain" }),
    );

    expect(
      await runAction(
        requesterJobDetail,
        multipartActionArgs(job.id, fd, { Cookie: cookie }),
      ),
    ).toEqual({ status: 400, body: { fieldErrors: { description: "required" } } });
    expect(await allClaims()).toHaveLength(0);
  });

  it("表单缺说明字段：400 required，不落库", async () => {
    const { requesterJobDetail, job, cookie } = await seedAcceptedWithCookie();

    expect(
      await runAction(
        requesterJobDetail,
        formActionArgs(job.id, { intent: "raiseWarrantyClaim" }, { Cookie: cookie }),
      ),
    ).toEqual({ status: 400, body: { fieldErrors: { description: "required" } } });
    expect(await allClaims()).toHaveLength(0);
  });

  it("未验收的 Job（evidenceSubmitted）：409 notAccepted，不落库、不动状态", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    expect(await post(requesterJobDetail, job.id, DESCRIPTION, cookie)).toEqual({
      status: 409,
      body: { conflict: true, intent: "raiseWarrantyClaim", reason: "notAccepted" },
    });
    expect(await assignmentStatus(assignment.id)).toBe("evidenceSubmitted");
    expect(await allClaims()).toHaveLength(0);
  });

  it("open 的单（没有在用 Assignment，伪造 POST）：409 notAccepted，不落库", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!, undefined, {
      requesterId: "requester-1",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    // 对照：这单属于 requester-1（loader 放行），不是 404 的路径。
    expect(
      ((await requesterJobDetail.loader(
        getDetailLoaderArgs(open.id, { Cookie: cookie }),
      )) as { jobId: string }).jobId,
    ).toBe(open.id);

    expect(await post(requesterJobDetail, open.id, DESCRIPTION, cookie)).toEqual({
      status: 409,
      body: { conflict: true, intent: "raiseWarrantyClaim", reason: "notAccepted" },
    });
    expect(await allClaims()).toHaveLength(0);
  });

  it("质保期外（时钟推过到期日）：409 periodEnded，不落库；loader 仍显示区块但不给表单", async () => {
    const routes = await loadRoutes();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    const { job } = await seedAcceptedJob(routes.marketplace);
    // general-repair 快照 30 天质保：推 31 天，到期次日的 NZ 00:00 已过。
    // 会话有时效：过了期再登录，免得先被登出（302 去登录页）。
    workerRouteState.clock!.advance(31 * 24 * 3600_000);
    vi.setSystemTime(workerRouteState.clock!.now());
    const cookie = await routes.commitLogin(new Request("http://x/"), "requester-1");
    const { requesterJobDetail } = routes;

    expect(await post(requesterJobDetail, job.id, DESCRIPTION, cookie)).toEqual({
      status: 409,
      body: { conflict: true, intent: "raiseWarrantyClaim", reason: "periodEnded" },
    });
    expect(await allClaims()).toHaveLength(0);

    // loader 的「现在」是生产时钟 new Date()（上面已同步拨动）：仍显示
    // 区块和到期日，但不给表单。
    const warranty = await loadWarranty(requesterJobDetail, job.id, cookie);
    expect(warranty).toMatchObject({ canRaise: false, claims: [] });
    expect(warranty!.endsOnText).not.toBe("");
  });

  it("已有未结束的 Claim：409 alreadyOpen，不新增记录", async () => {
    const { requesterJobDetail, marketplace, warrantyClaims, commitLogin } = await loadRoutes();
    const { job, assignment } = await seedAcceptedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    await warrantyClaims.raise("requester-1", assignment.id, {
      text: "First claim",
      lang: "en",
    });

    expect(await post(requesterJobDetail, job.id, DESCRIPTION, cookie)).toEqual({
      status: 409,
      body: { conflict: true, intent: "raiseWarrantyClaim", reason: "alreadyOpen" },
    });
    const claims = await allClaims();
    expect(claims).toHaveLength(1);
    expect(claims[0].description.text).toBe("First claim");
  });

  /** requester-1 已验收的单 + 一张另派返修中的 Claim（reassigned，写法同
   *  确认侧的 seedReassignedWithCookie）+ requester-1 的会话。 */
  async function seedReassignedWithCookie() {
    const routes = await loadRoutes();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    const { job, assignment } = await seedAcceptedJob(routes.marketplace);
    const raised = await routes.warrantyClaims.raise(
      "requester-1",
      assignment.id,
      { text: DESCRIPTION, lang: "en" },
    );
    await routes.warrantyClaims.refuse("worker-1", raised.id);
    await routes.warrantyClaims.assignRepair(
      "operator-1",
      raised.id,
      "worker-2",
      "50",
    );
    const cookie = await routes.commitLogin(new Request("http://x/"), "requester-1");
    return { ...routes, job, claim: raised, cookie };
  }

  it("Claim 是 reassigned（另派返修中）：409 alreadyOpen，不新增记录（#1685）", async () => {
    const { requesterJobDetail, job, claim, cookie } =
      await seedReassignedWithCookie();

    expect(await post(requesterJobDetail, job.id, DESCRIPTION, cookie)).toEqual({
      status: 409,
      body: { conflict: true, intent: "raiseWarrantyClaim", reason: "alreadyOpen" },
    });
    const claims = await allClaims();
    expect(claims).toHaveLength(1);
    expect(claims[0].id).toBe(claim.id);
    expect(claims[0].status).toBe("reassigned");
  });

  it("Guarantee 额度用尽：409 guaranteeExhausted，不新增记录（#3647）", async () => {
    const { requesterJobDetail, marketplace, warrantyClaims, commitLogin } =
      await loadRoutes();
    const { job, assignment } = await seedAcceptedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    // 赔满（种子 Job 价 120.00，无 Variation，上限 = Worker 到手价）：
    // 先提一张 Claim 让 Worker 拒绝，再由 Operator 全额 Guarantee 赔付。
    // guaranteed 不挡再发起（不在 RAISE_BLOCKING_CLAIM_STATUSES 里），
    // 没加额度检查时这里会放行并新建 open 的 Claim。
    const raised = await warrantyClaims.raise("requester-1", assignment.id, {
      text: DESCRIPTION,
      lang: "en",
    });
    await warrantyClaims.refuse("worker-1", raised.id);
    const paid = await warrantyClaims.guarantee(
      "operator-1",
      raised.id,
      "120.00",
    );
    expect(paid.status).toBe("guaranteed");
    const claimsBefore = await allClaims();
    expect(claimsBefore).toHaveLength(1);

    expect(await post(requesterJobDetail, job.id, DESCRIPTION, cookie)).toEqual({
      status: 409,
      body: {
        conflict: true,
        intent: "raiseWarrantyClaim",
        reason: "guaranteeExhausted",
      },
    });
    expect(await allClaims()).toEqual(claimsBefore);
  });

  it("loader：Claim 是 reassigned 时 canRaise false，取消另派后回到 true（#1699）", async () => {
    const { requesterJobDetail, warrantyClaims, job, claim, cookie } =
      await seedReassignedWithCookie();

    // reassigned：canRaise 为 false（不发「质保已结束」提示），Claim 列表
    // 照常下发，区块还在。
    const reassigned = await loadWarranty(requesterJobDetail, job.id, cookie);
    expect(reassigned).toMatchObject({ canRaise: false });
    expect(reassigned!.claims.map((c) => c.id)).toEqual([claim.id]);

    // 取消另派：Claim 退回 refused（仍在列表），表单回来。
    await warrantyClaims.cancelRepair("operator-1", claim.id);
    const afterCancel = await loadWarranty(requesterJobDetail, job.id, cookie);
    expect(afterCancel).toMatchObject({ canRaise: true });
    expect(afterCancel!.claims.map((c) => c.status)).toEqual(["refused"]);
  });

  // Guarantee 额度（#3320）：该 Job 已赔合计 = Worker 到手价时额度用尽，
  // canRaise false、guaranteeExhausted true；只赔一部分时表单照旧。
  it("loader：Guarantee 已赔满时 canRaise false、guaranteeExhausted true；赔一部分时仍是 true（#3320）", async () => {
    const { requesterJobDetail, marketplace, warrantyClaims, commitLogin } =
      await loadRoutes();
    // 赔满：refused 的 Claim 平台 Guarantee 按上限全额赔付（Job 价格
    // 120.00，种子没有 Variation，Worker 到手价 = 120.00）。
    const full = await seedAcceptedJob(marketplace);
    const fullClaim = await warrantyClaims.raise("requester-1", full.assignment.id, {
      text: DESCRIPTION,
      lang: "en",
    });
    await warrantyClaims.refuse("worker-1", fullClaim.id);
    await warrantyClaims.guarantee("operator-1", fullClaim.id, "120.00");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const exhausted = await loadWarranty(requesterJobDetail, full.job.id, cookie);
    expect(exhausted).toMatchObject({
      canRaise: false,
      guaranteeExhausted: true,
    });

    // 只赔一部分（50.00）：额度还有剩，canRaise 仍是 true。
    const partial = await seedAcceptedJob(marketplace);
    const partialClaim = await warrantyClaims.raise(
      "requester-1",
      partial.assignment.id,
      { text: DESCRIPTION, lang: "en" },
    );
    await warrantyClaims.refuse("worker-1", partialClaim.id);
    await warrantyClaims.guarantee("operator-1", partialClaim.id, "50.00");

    const remaining = await loadWarranty(requesterJobDetail, partial.job.id, cookie);
    expect(remaining).toMatchObject({
      canRaise: true,
      guaranteeExhausted: false,
    });

    // 质保期已过（30 天质保，推 31 天后重新登录）：赔满的单也不标额度
    // 用尽，页面仍显示「质保期已结束」。
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      workerRouteState.clock!.advance(31 * 24 * 3600_000);
      vi.setSystemTime(workerRouteState.clock!.now());
      const later = await commitLogin(new Request("http://x/"), "requester-1");
      expect(
        await loadWarranty(requesterJobDetail, full.job.id, later),
      ).toMatchObject({ canRaise: false, guaranteeExhausted: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("loader：另派返修确认完成（closed）后 canRaise true（#1699）", async () => {
    const { requesterJobDetail, warrantyClaims, job, claim, cookie } =
      await seedReassignedWithCookie();
    await warrantyClaims.submitAssignedRepair("worker-2", claim.id);
    await warrantyClaims.confirm("requester-1", claim.id);

    const confirmed = await loadWarranty(requesterJobDetail, job.id, cookie);
    expect(confirmed).toMatchObject({ canRaise: true });
    expect(confirmed!.claims.map((c) => c.status)).toEqual(["closed"]);
  });

  it("取消另派（Claim 退回 refused）后同一 POST 发起成功：302，新 Claim 落库为 open（#1685）", async () => {
    const { requesterJobDetail, warrantyClaims, job, claim, cookie } =
      await seedReassignedWithCookie();
    await warrantyClaims.cancelRepair("operator-1", claim.id);

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, CLAIM_FIELDS, { Cookie: cookie }),
    );
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      `/requester/jobs/${job.id}`,
    );

    const claims = await allClaims();
    expect(claims).toHaveLength(2);
    expect(claims[0].id).toBe(claim.id);
    expect(claims[0].status).toBe("refused");
    expect(claims[1].id).not.toBe(claim.id);
    expect(claims[1].status).toBe("open");
  });

  it("另派返修确认完成（Claim 变 closed）后同一 POST 发起成功：302（#1685）", async () => {
    const { requesterJobDetail, warrantyClaims, job, claim, cookie } =
      await seedReassignedWithCookie();
    await warrantyClaims.submitAssignedRepair("worker-2", claim.id);
    const confirmed = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "confirmWarrantyRepair", claimId: claim.id },
        { Cookie: cookie },
      ),
    );
    expect((confirmed as Response).status).toBe(302);

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, CLAIM_FIELDS, { Cookie: cookie }),
    );
    expect((result as Response).status).toBe(302);
    const claims = await allClaims();
    expect(claims).toHaveLength(2);
    expect(claims[0].id).toBe(claim.id);
    expect(claims[0].status).toBe("closed");
    expect(claims[1].id).not.toBe(claim.id);
    expect(claims[1].status).toBe("open");
  });

  describe("Organization 的单（ADR 0007）", () => {
    /** 造 Organization（requester-1 当 admin）与 requester-2，并在
     * Organization 名下验收一张单；member 为 false 时不加 requester-2。 */
    async function seedOrgAcceptedJob(member: boolean) {
      const routes = await loadRoutes();
      const repo = workerRouteState.repo!;
      await seedWorkerRouteUsers(repo);
      await repo.createUser({
        id: "requester-2",
        phone: "+64210000009",
        role: "requester",
      });
      const org = await seedOrganization(repo);
      if (member) {
        await repo.addOrganizationMember({
          orgId: org.id,
          userId: "requester-2",
          role: "member",
        });
      }
      const { job, assignment } = await seedEvidenceSubmitted(routes.marketplace, org.id);
      await routes.marketplace.accept(org.id, assignment.id);
      const cookie = await routes.commitLogin(new Request("http://x/"), "requester-2");
      return { ...routes, org, job, cookie };
    }

    it("Member 发起：302，Claim 的 requesterId 是 orgId（以 Organization 名义）", async () => {
      const { requesterJobDetail, org, job, cookie } = await seedOrgAcceptedJob(true);

      expect((await post(requesterJobDetail, job.id, DESCRIPTION, cookie)).status).toBe(302);
      const claims = await allClaims();
      expect(claims).toHaveLength(1);
      expect(claims[0].requesterId).toBe(org.id);
      // 区块里显示的就是这张（Member 打开同一页）。
      expect(await loadWarranty(requesterJobDetail, job.id, cookie)).toMatchObject({
        canRaise: false,
        claims: [{ descriptionText: DESCRIPTION, status: "open" }],
      });
    });

    it("非成员提交：404，不落库", async () => {
      const { requesterJobDetail, job, cookie } = await seedOrgAcceptedJob(false);

      expect((await post(requesterJobDetail, job.id, DESCRIPTION, cookie)).status).toBe(404);
      expect(await allClaims()).toHaveLength(0);
    });
  });
});

describe("/requester/jobs/:jobId action：确认返修完成（#1583）", () => {
  const DESCRIPTION = "Tap in the kitchen is still dripping";
  // 表单带 intent 和 claimId（#1595 起确认入口放宽到另派返修已提交的
  // Claim：同一单可能同时有一张 repairSubmitted 和一张 reassigned 的，
  // 服务端不能只按 jobId 猜，按 claimId 在本单的 Claim 里找）。
  const confirmFields = (claimId: string) => ({
    intent: "confirmWarrantyRepair",
    claimId,
  });
  // 不带 claimId 的旧表单（#1583 的页面形状）：#1595 起不再可确认。
  const LEGACY_CONFIRM_FIELDS = { intent: "confirmWarrantyRepair" };
  const CONFLICT = {
    status: 409,
    body: { conflict: true, intent: "confirmWarrantyRepair" },
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  /** requester-1 已验收的单（30 天质保）+ requester-1 的会话，系统时间 =
   *  fake clock（写法同发起的 seedAcceptedWithCookie）。until 是 Claim 停在
   *  的那一步：none 没发起过，raise 是 open，accept 是 accepted，submit 是
   *  repairSubmitted（#1583 的前提：Requester 发起、原 Worker 接受并提交
   *  返修）。 */
  async function seedClaimWithCookie(
    until: "none" | "raise" | "accept" | "submit",
  ) {
    const routes = await loadRoutes();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    const { job, assignment } = await seedAcceptedJob(routes.marketplace);
    let claim: WarrantyClaim | undefined;
    if (until !== "none") {
      const raised = await routes.warrantyClaims.raise(
        "requester-1",
        assignment.id,
        { text: DESCRIPTION, lang: "en" },
      );
      claim = raised;
      if (until !== "raise") {
        await routes.warrantyClaims.accept("worker-1", raised.id);
        if (until === "submit") {
          await routes.warrantyClaims.submitRepair("worker-1", raised.id, { photos: [PNG_BYTES] });
        }
      }
    }
    const cookie = await routes.commitLogin(new Request("http://x/"), "requester-1");
    return { ...routes, job, assignment, claim, cookie };
  }

  /** 把一张停在 until 的 Claim 推进到「另派返修已提交」（#1595 的前提）：
   *  原 Worker 拒绝返修 → 财务 Operator 另派 worker-2、返修费 NZ$50 →
   *  worker-2 提交。Claim 变 reassigned，返修单变 submitted（指派和提交
   *  都不记账，Requester 确认后才入账）。 */
  async function reassignToWorker2(warrantyClaims: WarrantyClaims, claim: WarrantyClaim) {
    await warrantyClaims.refuse("worker-1", claim.id);
    await warrantyClaims.assignRepair("operator-1", claim.id, "worker-2", "50");
    await warrantyClaims.submitAssignedRepair("worker-2", claim.id);
  }

  /** 两种可确认的 Claim（#1595 起确认入口放宽）：原 Worker 返修已提交
   *  （repairSubmitted，不动钱）、另派返修已提交（reassigned + 最新返修单
   *  submitted，确认时记返修费两条账）。 */
  const CONFIRMABLE = [
    "repairSubmitted",
    "reassignedRepairSubmitted",
  ] as const;
  type Confirmable = (typeof CONFIRMABLE)[number];

  /** requester-1 已验收的单 + 一张 kind 的可确认 Claim + requester-1 的
   *  会话（系统时间 = fake clock）。 */
  async function seedConfirmableWithCookie(kind: Confirmable) {
    const seeded = await seedClaimWithCookie(
      kind === "repairSubmitted" ? "submit" : "raise",
    );
    if (kind === "reassignedRepairSubmitted") {
      await reassignToWorker2(seeded.warrantyClaims, seeded.claim!);
    }
    return { ...seeded, claim: seeded.claim! };
  }

  const confirm = (
    requesterJobDetail: JobDetailModule,
    jobId: string,
    claimId: string,
    cookie: string,
    url?: string,
  ) =>
    runAction(
      requesterJobDetail,
      formActionArgs(jobId, confirmFields(claimId), { Cookie: cookie }, url),
    );

  /** 这张 Job 账本分录的账户与金额（断言返修费两条账用）。 */
  async function jobLedgerAccounts(jobId: string) {
    return workerRouteState
      .repo!.listLedgerEntries()
      .then((entries) =>
        entries
          .filter((entry) => entry.jobId === jobId)
          .map((entry) => ({
            from: entry.from,
            to: entry.to,
            amount: entry.amount,
          })),
      );
  }

  /** 确认被拒之后的库（拒绝的用例共用）：Claim 仍是 status、closedAt 为
   *  空，这张 Job 的账本逐条不变。没有 Claim（claimId 为空）时一条都没
   *  新增。 */
  async function expectNotConfirmed(
    jobId: string,
    claimId: string | undefined,
    status: WarrantyClaimStatus,
    ledgerBefore: Awaited<ReturnType<typeof jobLedger>>,
  ) {
    if (claimId === undefined) {
      expect(await allClaims()).toHaveLength(0);
    } else {
      const claim = await workerRouteState.warrantyClaimStore!.get(claimId);
      expect(claim?.status).toBe(status);
      expect(claim?.closedAt).toBeUndefined();
    }
    expect(await jobLedger(jobId)).toEqual(ledgerBefore);
  }

  /** 另派返修被拒之后的库：Claim 仍是 reassigned、closedAt 为空，最新返
   *  修单仍是 submitted，这张 Job 的账本逐条不变（#1595 的权限与冲突用例
   *  共用）。 */
  async function expectReassignedNotConfirmed(
    jobId: string,
    claimId: string,
    ledgerBefore: Awaited<ReturnType<typeof jobLedger>>,
  ) {
    const store = workerRouteState.warrantyClaimStore!;
    const claim = await store.get(claimId);
    expect(claim?.status).toBe("reassigned");
    expect(claim?.closedAt).toBeUndefined();
    expect((await store.getRepairByClaim(claimId))?.status).toBe("submitted");
    expect(await jobLedger(jobId)).toEqual(ledgerBefore);
  }

  /** kind 的可确认 Claim 被拒之后的库（两种共用）。 */
  async function expectConfirmableNotConfirmed(
    kind: Confirmable,
    jobId: string,
    claimId: string,
    ledgerBefore: Awaited<ReturnType<typeof jobLedger>>,
  ) {
    if (kind === "repairSubmitted") {
      await expectNotConfirmed(jobId, claimId, "repairSubmitted", ledgerBefore);
    } else {
      await expectReassignedNotConfirmed(jobId, claimId, ledgerBefore);
    }
  }

  it("确认：302 回本页，Claim 变 closed、closedAt 已写入；loader 仍下发这张 Claim（status 为 closed）、期内重新给发起表单；账本与 Job / Assignment 都不变", async () => {
    const { requesterJobDetail, job, assignment, claim, cookie } =
      await seedClaimWithCookie("submit");
    const ledgerBefore = await jobLedger(job.id);
    expect(ledgerBefore.length).toBeGreaterThan(0);
    // 确认前：区块里是 repairSubmitted 的这张（可确认），不给发起表单。
    expect(await loadWarranty(requesterJobDetail, job.id, cookie)).toMatchObject({
      canRaise: false,
      claims: [
        {
          descriptionText: DESCRIPTION,
          status: "repairSubmitted",
          displayStatus: "repairSubmitted",
          canConfirm: true,
        },
      ],
    });

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, confirmFields(claim!.id), { Cookie: cookie }),
    );
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      `/requester/jobs/${job.id}`,
    );

    const closed = await workerRouteState.warrantyClaimStore!.get(claim!.id);
    expect(closed?.status).toBe("closed");
    expect(closed?.closedAt).toEqual(workerRouteState.clock!.now());
    expect(closed?.requesterId).toBe("requester-1");
    // 原 Worker 返修不涉及资金（ADR 0004）：账本逐条不变，Job 与
    // Assignment 都不动。
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
    const jobAfter = await workerRouteState.repo!.getJob(job.id);
    const assignmentAfter = await workerRouteState.repo!.getAssignment(
      assignment.id,
    );
    expect(jobAfter?.status).toBe("grabbed");
    expect(assignmentAfter).toMatchObject({
      status: "accepted",
      acceptedAt: assignment.acceptedAt,
    });

    const warranty = await loadWarranty(requesterJobDetail, job.id, cookie);
    expect(warranty).toMatchObject({
      canRaise: true,
      claims: [{ id: claim!.id, descriptionText: DESCRIPTION, status: "closed" }],
    });
    // 下发的键集合同确认前：id 只给列表项当 React key（#1543），不带
    // closedAt、整条 Claim 或各方 id。#1595 起多 displayStatus（显示用的
    // 状态）和 canConfirm（是否带确认按钮）两个派生字段；#1978 起再多
    // dispute（closed 的这条没有 Dispute，null）与 canRaiseDispute
    //（closed 不在可争议的状态，false）。
    expect(warranty!.claims[0]).toMatchObject({
      displayStatus: "closed",
      canConfirm: false,
      dispute: null,
      canRaiseDispute: false,
    });
    expect(Object.keys(warranty!.claims[0]!).sort()).toEqual([
      "canConfirm",
      "canRaiseDispute",
      "descriptionText",
      "displayStatus",
      "dispute",
      "id",
      "raisedAtText",
      "status",
    ]);
    expect(JSON.stringify(warranty)).not.toContain("requester-1");
    expect(JSON.stringify(warranty)).not.toContain("worker-1");
  });

  // 门禁（#1595 起两种可确认的 Claim 都要挡）：原 Worker 返修已提交、
  // 另派返修已提交各跑一遍，被挡时 Claim、返修单、账本都不动。
  it.each(CONFIRMABLE)(
    "跨站 POST（外站 Origin，%s）：抛出 403，Claim 不变、账本不变",
    async (kind) => {
      const { requesterJobDetail, job, claim, cookie } =
        await seedConfirmableWithCookie(kind);
      const ledgerBefore = await jobLedger(job.id);

      const outcome = await runAction(
        requesterJobDetail,
        formActionArgs(job.id, confirmFields(claim.id), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      );
      expect(outcome.status).toBe(403);
      await expectConfirmableNotConfirmed(kind, job.id, claim.id, ledgerBefore);
    },
  );

  // 不该进的角色（路由是 requireRole("requester")）：Worker、两档 Operator
  //（operator-1 是 finance；operator-2 是 general，现建）各一次，乘以两种
  // 可确认的 Claim。
  const DENIED = CONFIRMABLE.flatMap((kind) =>
    ["worker-1", "operator-1", "operator-2"].map(
      (userId) => [kind, userId] as const,
    ),
  );

  it.each(DENIED)(
    "%s：%s 提交（页面请求与 .data 请求）：403，Claim 不变、账本不变",
    async (kind, userId) => {
      const { requesterJobDetail, job, claim } =
        await seedConfirmableWithCookie(kind);
      const ledgerBefore = await jobLedger(job.id);
      const cookie = await commitLoginFor(
        userId,
        userId === "operator-2"
          ? { phone: "+64210000005", role: "operator" }
          : undefined,
      );
      const dataUrl = `http://x/requester/jobs/${job.id}.data`;

      expect((await confirm(requesterJobDetail, job.id, claim.id, cookie)).status).toBe(403);
      expect((await confirm(requesterJobDetail, job.id, claim.id, cookie, dataUrl)).status).toBe(403);
      await expectConfirmableNotConfirmed(kind, job.id, claim.id, ledgerBefore);
    },
  );

  it.each(CONFIRMABLE)(
    "别的 Requester 提交（%s）：抛出 404（与 loader 同一个门），响应不带说明、Claim 不变、账本不变",
    async (kind) => {
      const { requesterJobDetail, job, claim } =
        await seedConfirmableWithCookie(kind);
      const ledgerBefore = await jobLedger(job.id);
      const cookie = await commitLoginFor("requester-2", {
        phone: "+64210000009",
        role: "requester",
      });

      const outcome = await confirm(requesterJobDetail, job.id, claim.id, cookie);
      expect(outcome.status).toBe(404);
      expect(JSON.stringify(outcome.body ?? {})).not.toContain("Tap");
      await expectConfirmableNotConfirmed(kind, job.id, claim.id, ledgerBefore);
    },
  );

  it("不存在的 Job：抛出 404，不落库", async () => {
    const { requesterJobDetail, claim, cookie } = await seedClaimWithCookie("submit");

    expect((await confirm(requesterJobDetail, "nonexistent", claim!.id, cookie)).status).toBe(404);
    expect(await allClaims()).toHaveLength(1);
  });

  // claimId 只在本单的 Claim 里找（#1595）：换成同一 Requester 另一张单的
  // Claim（能过 Core 的归属比对）不算找到——409，两张 Claim 都不变，两张
  // 单的账本都不动（另派已提交的那张若落到 Core 会记返修费两条账）。
  it.each(CONFIRMABLE)(
    "表单带别单的 claimId（%s）：409，两张 Claim 都不变、两张单的账本不变",
    async (kind) => {
      const { requesterJobDetail, warrantyClaims, marketplace, job, claim, cookie } =
        await seedConfirmableWithCookie(kind);
      // requester-1 的另一张单，同样停在 kind。
      const other = await seedAcceptedJob(marketplace);
      const otherRaised = await warrantyClaims.raise(
        "requester-1",
        other.assignment.id,
        { text: DESCRIPTION, lang: "en" },
      );
      if (kind === "repairSubmitted") {
        await warrantyClaims.accept("worker-1", otherRaised.id);
        await warrantyClaims.submitRepair("worker-1", otherRaised.id, { photos: [PNG_BYTES] });
      } else {
        await reassignToWorker2(warrantyClaims, otherRaised);
      }
      const ledgerBefore = await jobLedger(job.id);
      const otherLedgerBefore = await jobLedger(other.job.id);

      expect(
        await confirm(requesterJobDetail, job.id, otherRaised.id, cookie),
      ).toEqual(CONFLICT);
      await expectConfirmableNotConfirmed(kind, job.id, claim.id, ledgerBefore);
      await expectConfirmableNotConfirmed(
        kind,
        other.job.id,
        otherRaised.id,
        otherLedgerBefore,
      );
    },
  );

  // 确认入口放宽到「reassigned 且返修单 submitted」（#1595，#1488 拆 3/3）。
  // 下面锁的是路由自己的防线：返修单不是 submitted 时路由先认状态、不调
  // 命令（Core 的 confirm 遇到 reassigned 走另派确认 #459，会记账）。
  describe("确认另派返修（#1595）", () => {
    const FEE = 5000;

    /** 已验收的单 + 一张 Claim 停在「原 Worker 已拒绝、已另派 worker-2
     *  （返修费 NZ$50）」，系统时间 = fake clock，带 requester-1 的会话。 */
    async function seedReassignedWithCookie() {
      const seeded = await seedClaimWithCookie("raise");
      const { warrantyClaims, claim } = seeded;
      await warrantyClaims.refuse("worker-1", claim!.id);
      await warrantyClaims.assignRepair("operator-1", claim!.id, "worker-2", "50");
      return { ...seeded, claim: claim! };
    }

    it("reassigned 且返修单 submitted：302 回本页，Claim 变 closed、返修单变 completed，返修费两条账入账（GUARANTEE → PAYABLE:worker-2、RECOVERY:worker-1 → GUARANTEE，各 5000 恰好一条）", async () => {
      const { requesterJobDetail, job, assignment, claim, cookie } =
        await seedConfirmableWithCookie("reassignedRepairSubmitted");
      const store = workerRouteState.warrantyClaimStore!;
      // 指派、提交都不记账：确认前这张 Job 的账本与验收后相同。
      const ledgerBefore = await jobLedgerAccounts(job.id);
      expect(ledgerBefore.length).toBeGreaterThan(0);
      expect(ledgerBefore.filter((entry) => entry.amount === FEE && entry.to.startsWith("PAYABLE:worker-2"))).toHaveLength(0);

      const result = await requesterJobDetail.action(
        formActionArgs(job.id, confirmFields(claim.id), { Cookie: cookie }),
      );
      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(302);
      expect((result as Response).headers.get("Location")).toBe(
        `/requester/jobs/${job.id}`,
      );

      const closed = await store.get(claim.id);
      expect(closed?.status).toBe("closed");
      expect(closed?.closedAt).toEqual(workerRouteState.clock!.now());
      expect(closed?.requesterId).toBe("requester-1");
      expect(closed?.workerId).toBe("worker-1");
      const repair = await store.getRepairByClaim(claim.id);
      expect(repair?.status).toBe("completed");
      expect(repair?.workerId).toBe("worker-2");
      // 返修费由平台 Guarantee 出钱付给新 Worker、向原 Worker 记等额
      // Recovery（ADR 0004 边界 3：不从原 Worker 的 Job 价格里扣留）：原来
      // 的分录逐条不变，新增的恰好这两条。
      const ledgerAfter = await jobLedgerAccounts(job.id);
      expect(ledgerAfter.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
      expect(ledgerAfter.slice(ledgerBefore.length)).toEqual([
        { from: "GUARANTEE", to: "PAYABLE:worker-2", amount: FEE },
        { from: "RECOVERY:worker-1", to: "GUARANTEE", amount: FEE },
      ]);
      // Job / Assignment 都不动。
      expect((await workerRouteState.repo!.getJob(job.id))?.status).toBe("grabbed");
      expect(
        await workerRouteState.repo!.getAssignment(assignment.id),
      ).toMatchObject({ status: "accepted", acceptedAt: assignment.acceptedAt });

      const warranty = await loadWarranty(requesterJobDetail, job.id, cookie);
      expect(warranty).toMatchObject({
        canRaise: true,
        claims: [{ id: claim.id, descriptionText: DESCRIPTION, status: "closed" }],
      });
      expect(warranty!.claims[0]).toMatchObject({
        displayStatus: "closed",
        canConfirm: false,
      });
      // 不下发票据号、Worker id 之类的字段。
      expect(JSON.stringify(warranty)).not.toContain("worker-2");
      expect(JSON.stringify(warranty)).not.toContain("PAYABLE");
    });

    it("reassigned 且返修单 submitted：区块里显示状态 reassignedRepairSubmitted、带确认按钮（canConfirm 为 true）", async () => {
      const { requesterJobDetail, job, claim, cookie } =
        await seedConfirmableWithCookie("reassignedRepairSubmitted");

      const warranty = await loadWarranty(requesterJobDetail, job.id, cookie);
      expect(warranty?.claims).toHaveLength(1);
      expect(warranty!.claims[0]).toMatchObject({
        id: claim.id,
        status: "reassigned",
        displayStatus: "reassignedRepairSubmitted",
        canConfirm: true,
      });
    });

    // 返修单 cancelled / timedOut 而 Claim 仍是 reassigned：正常命令造不出来
    //（releaseRepair 会把 Claim 退回 refused / timedOut），直接改 store 读
    // 出来的数据（换掉 getRepairByClaim 的返回值）。
    it.each(["assigned", "cancelled", "timedOut"] as const)(
      "reassigned 但返修单是 %s：409，路由不调命令、不记账，Claim 仍是 reassigned、返修单不变",
      async (repairStatus) => {
        const { requesterJobDetail, warrantyClaims, job, claim, cookie } =
          await seedReassignedWithCookie();
        const store = workerRouteState.warrantyClaimStore!;
        if (repairStatus !== "assigned") {
          const repair = (await store.getRepairByClaim(claim.id))!;
          vi.spyOn(store, "getRepairByClaim").mockResolvedValue({
            ...repair,
            status: repairStatus,
          });
        }
        // 路由必须自己认状态：去掉路由里的判断，命令会被调到（Core 再
        // 拒绝时同样返回 409，所以这里直接断言命令没被调用）。
        const confirmSpy = vi.spyOn(warrantyClaims, "confirm");
        const ledgerBefore = await jobLedger(job.id);

        expect(await confirm(requesterJobDetail, job.id, claim.id, cookie)).toEqual(
          CONFLICT,
        );
        expect(confirmSpy).not.toHaveBeenCalled();
        const claimAfter = await store.get(claim.id);
        expect(claimAfter?.status).toBe("reassigned");
        expect(claimAfter?.closedAt).toBeUndefined();
        expect((await store.getRepairByClaim(claim.id))?.status).toBe(repairStatus);
        expect(await jobLedger(job.id)).toEqual(ledgerBefore);
      },
    );

    it.each(["assigned", "cancelled", "timedOut"] as const)(
      "reassigned 但返修单是 %s：区块里状态仍是 reassigned、不带确认按钮",
      async (repairStatus) => {
        const { requesterJobDetail, job, claim, cookie } =
          await seedReassignedWithCookie();
        const store = workerRouteState.warrantyClaimStore!;
        if (repairStatus !== "assigned") {
          const repair = (await store.getRepairByClaim(claim.id))!;
          vi.spyOn(store, "getRepairByClaim").mockResolvedValue({
            ...repair,
            status: repairStatus,
          });
        }

        const warranty = await loadWarranty(requesterJobDetail, job.id, cookie);
        expect(warranty?.claims).toHaveLength(1);
        expect(warranty!.claims[0]).toMatchObject({
          id: claim.id,
          status: "reassigned",
          displayStatus: "reassigned",
          canConfirm: false,
        });
      },
    );

    it.each(CONFIRMABLE)(
      "表单不带 claimId（%s，#1583 的旧页面）：409，Claim 不变、账本不变",
      async (kind) => {
        const { requesterJobDetail, job, claim, cookie } =
          await seedConfirmableWithCookie(kind);
        const ledgerBefore = await jobLedger(job.id);

        const outcome = await runAction(
          requesterJobDetail,
          formActionArgs(job.id, LEGACY_CONFIRM_FIELDS, { Cookie: cookie }),
        );
        expect(outcome).toEqual(CONFLICT);
        await expectConfirmableNotConfirmed(kind, job.id, claim.id, ledgerBefore);
      },
    );

    it.each([
      ...controlChars,
      ...slashBackslash,
      ...protocolAndAt,
      ...nonAsciiLookalikes,
      ...emptyAndLong,
    ])("非法 claimId（$label）：409，不查库、不记账", async ({ value }) => {
      const { requesterJobDetail, job, claim, cookie } =
        await seedConfirmableWithCookie("reassignedRepairSubmitted");
      const store = workerRouteState.warrantyClaimStore!;
      const listSpy = vi.spyOn(store, "listByAssignment");
      const repairSpy = vi.spyOn(store, "getRepairByClaim");
      const ledgerBefore = await jobLedger(job.id);

      const outcome = await runAction(
        requesterJobDetail,
        formActionArgs(
          job.id,
          { intent: "confirmWarrantyRepair", claimId: value },
          { Cookie: cookie },
        ),
      );
      expect(outcome).toEqual(CONFLICT);
      expect(listSpy).not.toHaveBeenCalled();
      expect(repairSpy).not.toHaveBeenCalled();
      await expectReassignedNotConfirmed(job.id, claim.id, ledgerBefore);
    });

    it("表单带两个 claimId 字段（同一个值重复）：409，不查库、不记账", async () => {
      const { requesterJobDetail, job, claim, cookie } =
        await seedConfirmableWithCookie("reassignedRepairSubmitted");
      const store = workerRouteState.warrantyClaimStore!;
      const listSpy = vi.spyOn(store, "listByAssignment");
      const ledgerBefore = await jobLedger(job.id);

      const outcome = await runAction(requesterJobDetail, {
        request: new Request(`http://x/requester/jobs/${job.id}`, {
          method: "post",
          headers: { Origin: "http://x", Cookie: cookie },
          body: new URLSearchParams([
            ["intent", "confirmWarrantyRepair"],
            ["claimId", claim.id],
            ["claimId", claim.id],
          ]),
        }),
        params: { jobId: job.id },
        context: {},
      } as Route.ActionArgs);
      expect(outcome).toEqual(CONFLICT);
      expect(listSpy).not.toHaveBeenCalled();
      await expectReassignedNotConfirmed(job.id, claim.id, ledgerBefore);
    });

    it("loader 只对 reassigned 的 Claim 取返修单：原 Worker 返修已提交（repairSubmitted）的不取", async () => {
      const own = await seedConfirmableWithCookie("repairSubmitted");
      const store = workerRouteState.warrantyClaimStore!;
      const repairSpy = vi.spyOn(store, "getRepairByClaim");
      await loadWarranty(own.requesterJobDetail, own.job.id, own.cookie);
      expect(repairSpy).not.toHaveBeenCalled();
    });

    it("loader 对另派已提交的 Claim 恰好取一次返修单", async () => {
      const { requesterJobDetail, job, claim, cookie } =
        await seedConfirmableWithCookie("reassignedRepairSubmitted");
      const store = workerRouteState.warrantyClaimStore!;
      const repairSpy = vi.spyOn(store, "getRepairByClaim");
      await loadWarranty(requesterJobDetail, job.id, cookie);
      expect(repairSpy).toHaveBeenCalledTimes(1);
      expect(repairSpy).toHaveBeenCalledWith(claim.id);
    });

    it("并发落败（路由预检时还是另派已提交，调 Core 前已被别处确认）：409，不重复记账", async () => {
      const { requesterJobDetail, warrantyClaims, job, claim, cookie } =
        await seedConfirmableWithCookie("reassignedRepairSubmitted");
      const store = workerRouteState.warrantyClaimStore!;
      const staleClaim = (await store.get(claim.id))!;
      const staleRepair = (await store.getRepairByClaim(claim.id))!;
      // 路由预检读到的仍是另派已提交的快照；库里已被别处确认（记过一次
      // 返修费两条账），Core 重读后抛 WarrantyClaimStateError。
      vi.spyOn(store, "listByAssignment").mockResolvedValue([staleClaim]);
      vi.spyOn(store, "getRepairByClaim").mockResolvedValue(staleRepair);
      await warrantyClaims.confirm("requester-1", claim.id);
      const closedAt = (await store.get(claim.id))?.closedAt;
      const ledgerBefore = await jobLedger(job.id);

      expect(await confirm(requesterJobDetail, job.id, claim.id, cookie)).toEqual(
        CONFLICT,
      );
      const claimAfter = await store.get(claim.id);
      expect(claimAfter?.status).toBe("closed");
      expect(claimAfter?.closedAt).toEqual(closedAt);
      expect(await jobLedger(job.id)).toEqual(ledgerBefore);
      expect(
        (await jobLedgerAccounts(job.id)).filter((entry) => entry.amount === FEE),
      ).toHaveLength(2);
    });

    it("同一张单还有一张已拒绝的旧 Claim：按 claimId 只关另派的那张，旧 Claim 不动（#1685 起 repairSubmitted 与 reassigned 并存造不出来，第二张只能在另派前开好、停到 refused）", async () => {
      const seeded = await seedClaimWithCookie("raise");
      const { requesterJobDetail, warrantyClaims, job, assignment, cookie } =
        seeded;
      const claim = seeded.claim!;
      // 第一张先到 refused（不挡发起），同一 Assignment 才能再开一张；
      // 第二张也只能停到 refused——reassigned 挡住再发起（#1685）后，
      // 「原 Worker 提交的第二张」要等另派的那张关掉才发得出来。
      await warrantyClaims.refuse("worker-1", claim.id);
      const older = await warrantyClaims.raise(
        "requester-1",
        assignment.id,
        { text: "The cabinet door is loose", lang: "en" },
      );
      await warrantyClaims.refuse("worker-1", older.id);
      await warrantyClaims.assignRepair("operator-1", claim.id, "worker-2", "50");
      await warrantyClaims.submitAssignedRepair("worker-2", claim.id);
      // 指派、提交都不记账：确认前这张 Job 的账本里没有返修费。
      const ledgerBefore = await jobLedgerAccounts(job.id);
      expect(ledgerBefore.filter((entry) => entry.amount === FEE)).toHaveLength(0);

      // 另派的那张可确认；refused 的旧张在列但确认不了（fake clock 下两张
      // raisedAt 相同，顺序落到按 id 比对，不在这里断言顺序）。
      const warranty = await loadWarranty(requesterJobDetail, job.id, cookie);
      expect(warranty!.claims).toHaveLength(2);
      expect(
        Object.fromEntries(
          warranty!.claims.map((view) => [
            view.id,
            [view.status, view.displayStatus, view.canConfirm],
          ]),
        ),
      ).toEqual({
        [claim.id]: ["reassigned", "reassignedRepairSubmitted", true],
        [older.id]: ["refused", "refused", false],
      });

      // 对 refused 的旧张发确认：409，两张状态与账本都不动。
      const store = workerRouteState.warrantyClaimStore!;
      expect(
        await confirm(requesterJobDetail, job.id, older.id, cookie),
      ).toEqual(CONFLICT);
      expect((await store.get(older.id))?.status).toBe("refused");
      expect((await store.get(claim.id))?.status).toBe("reassigned");
      expect(await jobLedgerAccounts(job.id)).toEqual(ledgerBefore);

      // 按 claimId 确认另派的那张：只关它，refused 的旧张不动。
      expect(
        (await confirm(requesterJobDetail, job.id, claim.id, cookie)).status,
      ).toBe(302);
      expect((await store.get(claim.id))?.status).toBe("closed");
      expect((await store.get(older.id))?.status).toBe("refused");
      // 返修费两条账这时才入账，此前没有别的写入。
      const accounts = await jobLedgerAccounts(job.id);
      expect(accounts.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
      expect(accounts.slice(-2)).toEqual([
        { from: "GUARANTEE", to: "PAYABLE:worker-2", amount: FEE },
        { from: "RECOVERY:worker-1", to: "GUARANTEE", amount: FEE },
      ]);
    });
  });

  // 下面锁的是路由自己的另一道防线（命令层的拒绝）。

  it("命令层判定非本人（归属门之后才变，WarrantyClaimAccessError）：404，不报 500，Claim 不变", async () => {
    const { requesterJobDetail, warrantyClaims, job, claim, cookie } =
      await seedClaimWithCookie("submit");
    const ledgerBefore = await jobLedger(job.id);
    vi.spyOn(warrantyClaims, "confirm").mockRejectedValue(
      new WarrantyClaimAccessError("claim", claim!.id),
    );

    expect(await confirm(requesterJobDetail, job.id, claim!.id, cookie)).toEqual({
      status: 404,
      body: null,
    });
    await expectNotConfirmed(job.id, claim!.id, "repairSubmitted", ledgerBefore);
  });

  describe("Organization 的单（ADR 0007）", () => {
    /** 造 Organization（requester-1 当 admin）与 requester-2（member 为
     *  false 时不加），在 Organization 名下验收一张单，并以 Organization
     *  名义发起、推进到 kind（原 Worker 返修已提交 / 另派返修已提交）。 */
    async function seedOrgConfirmable(member: boolean, kind: Confirmable) {
      const routes = await loadRoutes();
      const repo = workerRouteState.repo!;
      await seedWorkerRouteUsers(repo);
      await repo.createUser({
        id: "requester-2",
        phone: "+64210000009",
        role: "requester",
      });
      const org = await seedOrganization(repo);
      if (member) {
        await repo.addOrganizationMember({
          orgId: org.id,
          userId: "requester-2",
          role: "member",
        });
      }
      const { job, assignment } = await seedEvidenceSubmitted(routes.marketplace, org.id);
      await routes.marketplace.accept(org.id, assignment.id);
      const claim = await routes.warrantyClaims.raise(org.id, assignment.id, {
        text: DESCRIPTION,
        lang: "en",
      });
      if (kind === "repairSubmitted") {
        await routes.warrantyClaims.accept("worker-1", claim.id);
        await routes.warrantyClaims.submitRepair("worker-1", claim.id, { photos: [PNG_BYTES] });
      } else {
        await reassignToWorker2(routes.warrantyClaims, claim);
      }
      const cookie = await routes.commitLogin(new Request("http://x/"), "requester-2");
      return { ...routes, org, job, claim, cookie };
    }

    it.each(CONFIRMABLE)(
      "Member 确认（%s）：302，Claim 变 closed（以 Organization 名义，归属比对的是 orgId）；区块里仍是这张",
      async (kind) => {
        const { requesterJobDetail, org, job, claim, cookie } =
          await seedOrgConfirmable(true, kind);
        const ledgerBefore = await jobLedgerAccounts(job.id);

        expect((await confirm(requesterJobDetail, job.id, claim.id, cookie)).status).toBe(302);
        const closed = await workerRouteState.warrantyClaimStore!.get(claim.id);
        expect(closed?.status).toBe("closed");
        expect(closed?.requesterId).toBe(org.id);
        expect(closed?.closedAt).toEqual(workerRouteState.clock!.now());
        expect(await loadWarranty(requesterJobDetail, job.id, cookie)).toMatchObject({
          claims: [{ descriptionText: DESCRIPTION, status: "closed" }],
        });
        if (kind === "repairSubmitted") {
          // 原 Worker 返修不动钱：账本不变。
          expect(await jobLedgerAccounts(job.id)).toEqual(ledgerBefore);
        } else {
          // 另派返修：返修费两条账入账，原有分录不变。
          const ledgerAfter = await jobLedgerAccounts(job.id);
          expect(ledgerAfter.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(ledgerAfter.slice(ledgerBefore.length)).toEqual([
            { from: "GUARANTEE", to: "PAYABLE:worker-2", amount: 5000 },
            { from: "RECOVERY:worker-1", to: "GUARANTEE", amount: 5000 },
          ]);
        }
      },
    );

    it.each(CONFIRMABLE)(
      "非成员提交（%s）：404，Claim 不变、账本不变",
      async (kind) => {
        const { requesterJobDetail, job, claim, cookie } =
          await seedOrgConfirmable(false, kind);
        const ledgerBefore = await jobLedger(job.id);

        expect((await confirm(requesterJobDetail, job.id, claim.id, cookie)).status).toBe(404);
        await expectConfirmableNotConfirmed(kind, job.id, claim.id, ledgerBefore);
      },
    );
  });

  it.each([
    ["open", "raise"],
    ["accepted", "accept"],
  ] as const)("Claim 还是 %s：409（确认专用的冲突数据），Claim 不变、账本不变", async (status, until) => {
    const { requesterJobDetail, job, claim, cookie } =
      await seedClaimWithCookie(until);
    const ledgerBefore = await jobLedger(job.id);

    expect(await confirm(requesterJobDetail, job.id, claim!.id, cookie)).toEqual(CONFLICT);
    await expectNotConfirmed(job.id, claim!.id, status, ledgerBefore);
  });

  it("没有 Claim（已验收、没发起过）：409，不落库、账本不变", async () => {
    const { requesterJobDetail, job, cookie } = await seedClaimWithCookie("none");
    const ledgerBefore = await jobLedger(job.id);

    expect(
      await confirm(requesterJobDetail, job.id, "no-such-claim", cookie),
    ).toEqual(CONFLICT);
    await expectNotConfirmed(job.id, undefined, "open", ledgerBefore);
  });

  it("已经 closed 后重复确认：409，closedAt 不被改写、账本不变", async () => {
    const { requesterJobDetail, job, claim, cookie } =
      await seedClaimWithCookie("submit");
    expect((await confirm(requesterJobDetail, job.id, claim!.id, cookie)).status).toBe(302);
    const closedAt = (await workerRouteState.warrantyClaimStore!.get(claim!.id))
      ?.closedAt;
    // 拨动时钟：重复确认若落到 Core，closedAt 会被改写成别的时刻。
    workerRouteState.clock!.advance(60_000);
    vi.setSystemTime(workerRouteState.clock!.now());
    const ledgerBefore = await jobLedger(job.id);

    expect(await confirm(requesterJobDetail, job.id, claim!.id, cookie)).toEqual(CONFLICT);
    const claimAfter = await workerRouteState.warrantyClaimStore!.get(claim!.id);
    expect(claimAfter?.status).toBe("closed");
    expect(claimAfter?.closedAt).toEqual(closedAt);
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });

  it("open 的单（没有在用 Assignment，伪造 POST）：409，不落库", async () => {
    const { requesterJobDetail, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!, undefined, {
      requesterId: "requester-1",
    });
    const cookie = await commitLoginFor("requester-1");

    expect(await confirm(requesterJobDetail, open.id, "no-such-claim", cookie)).toEqual(CONFLICT);
    expect(await allClaims()).toHaveLength(0);
  });

  it("并发落败（路由预检时还是 repairSubmitted，调 Core 前已被别处确认）：409，不报 500", async () => {
    const { requesterJobDetail, warrantyClaims, job, claim, cookie } =
      await seedClaimWithCookie("submit");
    const store = workerRouteState.warrantyClaimStore!;
    const submitted = await store.get(claim!.id);
    // 路由预检读到的仍是提交中的快照；库里已被别处确认，Core 重读后在
    // 状态前置判断处抛 WarrantyClaimStateError（没走到 move() 的条件更新
    // 落败那一支；两支抛同一个错误名，路由映射相同）。
    vi.spyOn(store, "listByAssignment").mockResolvedValue([submitted!]);
    await warrantyClaims.confirm("requester-1", claim!.id);
    const closedAt = (await store.get(claim!.id))?.closedAt;
    const ledgerBefore = await jobLedger(job.id);

    expect(await confirm(requesterJobDetail, job.id, claim!.id, cookie)).toEqual(CONFLICT);
    const claimAfter = await store.get(claim!.id);
    expect(claimAfter?.status).toBe("closed");
    expect(claimAfter?.closedAt).toEqual(closedAt);
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });
});

// ---------------------------------------------------------------------------
// 质保期 Dispute（#1978，#1335 拆 1/2）：Requester 在详情页的质保卡里对
// refused / timedOut、还在质保期内、还没有 Dispute 的 Claim 发起 Dispute
//（说明 + 0–5 张照片），交 Operator 裁决。失败路径逐条断言 Dispute 没有
// 落库（直读 store，不经过路由）。
// ---------------------------------------------------------------------------
describe("/requester/jobs/:jobId action：发起质保期 Dispute（#1978）", () => {
  const STATEMENT = "Still leaking after the repair visit";
  const disputeFields = (claimId: string) => ({
    intent: "raiseWarrantyDispute",
    claimId,
    statement: STATEMENT,
  });
  const CONFLICT = {
    status: 409,
    body: { conflict: true, intent: "raiseWarrantyDispute" },
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  /** store 里这张 Claim 的 Dispute（没有是 undefined）。 */
  function disputeOf(claimId: string) {
    return workerRouteState.warrantyClaimStore?.getDisputeByClaim(claimId);
  }

  /** 已验收（30 天质保）+ 一张 refused 的 Claim + requester-1 的会话；
   *  调用起系统时间 = fake clock（写法同发起 Claim 的
   *  seedAcceptedWithCookie）。 */
  async function seedRefusedWithCookie() {
    const routes = await loadRoutes();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    const { job, assignment } = await seedAcceptedJob(routes.marketplace);
    const claim = await routes.warrantyClaims.raise(
      "requester-1",
      assignment.id,
      { text: "Tap in the kitchen is still dripping", lang: "en" },
    );
    await routes.warrantyClaims.refuse("worker-1", claim.id);
    const cookie = await routes.commitLogin(new Request("http://x/"), "requester-1");
    return { ...routes, job, assignment, claim, cookie };
  }

  it("refused 的 Claim 发起：302 回本页，Dispute 落库（说明记原文与界面语言、0 张照片）、Claim 状态与账本不变；loader 随后下发 pending 的 Dispute、收起表单", async () => {
    const { requesterJobDetail, job, claim, cookie } =
      await seedRefusedWithCookie();

    // 发起前：canRaiseDispute 为 true、还没有 Dispute。
    expect(
      await loadWarranty(requesterJobDetail, job.id, cookie),
    ).toMatchObject({
      claims: [
        { id: claim.id, status: "refused", dispute: null, canRaiseDispute: true },
      ],
    });
    const ledgerBefore = await jobLedger(job.id);

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, disputeFields(claim.id), { Cookie: cookie }),
    );
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      `/requester/jobs/${job.id}`,
    );

    const dispute = await disputeOf(claim.id);
    expect(dispute).toMatchObject({
      claimId: claim.id,
      assignmentId: claim.assignmentId,
      jobId: job.id,
      raisedBy: "requester-1",
      statement: { text: STATEMENT, lang: "en" },
      photoRefs: [],
    });
    // 发起不改 Claim 状态、不动账本（#432 决定 2A）。
    expect(
      (await workerRouteState.warrantyClaimStore!.get(claim.id))?.status,
    ).toBe("refused");
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);

    // loader：这张 Claim 带上 pending 的 Dispute、canRaiseDispute 变
    // false；Claim 的键集合不变（不下发整条 Dispute 记录）。
    const warranty = await loadWarranty(requesterJobDetail, job.id, cookie);
    expect(warranty!.claims[0]).toMatchObject({
      id: claim.id,
      status: "refused",
      dispute: { pending: true },
      canRaiseDispute: false,
    });
    expect(Object.keys(warranty!.claims[0]!).sort()).toEqual([
      "canConfirm",
      "canRaiseDispute",
      "descriptionText",
      "displayStatus",
      "dispute",
      "id",
      "raisedAtText",
      "status",
    ]);
  });

  it("Dispute 已裁决（resolvedAt 有值）：loader 下发 pending=false、不再带「发起 Dispute」表单（#1978）", async () => {
    const { requesterJobDetail, job, claim, cookie } =
      await seedRefusedWithCookie();
    const raised = await requesterJobDetail.action(
      formActionArgs(job.id, disputeFields(claim.id), { Cookie: cookie }),
    );
    expect((raised as Response).status).toBe(302);

    // 裁决入口由后续子票接上（#1337）；这里把已落库的 Dispute 读出来、
    // 补上 resolvedAt 再交给 loader，锁定「pending 按 resolvedAt 判断」。
    const store = workerRouteState.warrantyClaimStore!;
    const rows = await store.listDisputesByAssignment(claim.assignmentId);
    expect(rows).toHaveLength(1);
    vi.spyOn(store, "listDisputesByAssignment").mockResolvedValue(
      rows.map(({ dispute, claim: row }) => ({
        dispute: { ...dispute, resolvedAt: new Date() },
        claim: row,
      })),
    );

    const warranty = await loadWarranty(requesterJobDetail, job.id, cookie);
    expect(warranty!.claims).toHaveLength(1);
    expect(warranty!.claims[0]).toMatchObject({
      id: claim.id,
      status: "refused",
      dispute: { pending: false },
      canRaiseDispute: false,
    });
  });

  it("界面语言是 zh-CN 时发起：Dispute 说明记的原文语言是 zh-CN", async () => {
    const { requesterJobDetail, job, claim, cookie } =
      await seedRefusedWithCookie();
    const zhCookie = `${cookie}; ${await serializeLangCookie("zh-CN")}`;

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "raiseWarrantyDispute", claimId: claim.id, statement: "修完还在漏水" },
        { Cookie: zhCookie },
      ),
    );
    expect((result as Response).status).toBe(302);
    expect(await disputeOf(claim.id)).toMatchObject({
      statement: { text: "修完还在漏水", lang: "zh-CN" },
    });
  });

  it("带一张照片：302，Dispute 记下照片 ref（put 在 Core 里做，路由不碰 photo-store）", async () => {
    const { requesterJobDetail, job, claim, cookie } =
      await seedRefusedWithCookie();
    const fd = new FormData();
    fd.set("intent", "raiseWarrantyDispute");
    fd.set("claimId", claim.id);
    fd.set("statement", STATEMENT);
    fd.append(
      "photos",
      new File([JPEG_BYTES], "leak.jpg", { type: "image/jpeg" }),
    );

    const result = await runAction(
      requesterJobDetail,
      multipartActionArgs(job.id, fd, { Cookie: cookie }),
    );
    expect(result.status).toBe(302);
    const dispute = await disputeOf(claim.id);
    expect(dispute?.photoRefs).toHaveLength(1);
    expect(dispute?.photoRefs[0]).toMatch(/^photo-/);
  });

  it("跨站 POST（外站 Origin）：403，不落库", async () => {
    const { requesterJobDetail, job, claim, cookie } =
      await seedRefusedWithCookie();

    const outcome = await runAction(
      requesterJobDetail,
      formActionArgs(job.id, disputeFields(claim.id), {
        Cookie: cookie,
        Origin: "https://evil.example",
      }),
    );
    expect(outcome.status).toBe(403);
    expect(await disputeOf(claim.id)).toBeUndefined();
  });

  it.each(["worker-1", "operator-1"] as const)(
    "%s 提交（页面请求与 .data 请求）：403，不落库",
    async (userId) => {
      const { requesterJobDetail, job, claim } = await seedRefusedWithCookie();
      const cookie = await commitLoginFor(userId);
      const dataUrl = `http://x/requester/jobs/${job.id}.data`;

      expect(
        (
          await runAction(
            requesterJobDetail,
            formActionArgs(job.id, disputeFields(claim.id), { Cookie: cookie }),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await runAction(
            requesterJobDetail,
            formActionArgs(job.id, disputeFields(claim.id), { Cookie: cookie }, dataUrl),
          )
        ).status,
      ).toBe(403);
      expect(await disputeOf(claim.id)).toBeUndefined();
    },
  );

  it("别的 Requester 提交：404（与 loader 同一个门），不落库、响应不带说明", async () => {
    const { requesterJobDetail, job, claim } = await seedRefusedWithCookie();
    const cookie = await commitLoginFor("requester-2", {
      phone: "+64210000009",
      role: "requester",
    });

    const outcome = await runAction(
      requesterJobDetail,
      formActionArgs(job.id, disputeFields(claim.id), { Cookie: cookie }),
    );
    expect(outcome.status).toBe(404);
    expect(JSON.stringify(outcome.body ?? {})).not.toContain("Still leaking");
    expect(await disputeOf(claim.id)).toBeUndefined();
  });

  it("本人另一张单的 claimId 提交到这张单：404，不落库（表单只作用于本单）", async () => {
    const { requesterJobDetail, marketplace, claim, cookie } =
      await seedRefusedWithCookie();
    const { job: otherJob } = await seedAcceptedJob(marketplace);

    const outcome = await runAction(
      requesterJobDetail,
      formActionArgs(otherJob.id, disputeFields(claim.id), { Cookie: cookie }),
    );
    expect(outcome.status).toBe(404);
    expect(await disputeOf(claim.id)).toBeUndefined();
  });

  it("别的 Requester 在自己的单上提交本单 Claim 的 claimId：404，不落库", async () => {
    const { requesterJobDetail, marketplace, claim } =
      await seedRefusedWithCookie();
    const cookie = await commitLoginFor("requester-2", {
      phone: "+64210000009",
      role: "requester",
    });
    const { job: ownJob } = await seedAcceptedJob(marketplace, "requester-2");

    const outcome = await runAction(
      requesterJobDetail,
      formActionArgs(ownJob.id, disputeFields(claim.id), { Cookie: cookie }),
    );
    expect(outcome.status).toBe(404);
    expect(await disputeOf(claim.id)).toBeUndefined();
  });

  it("不存在的 Job：404，不落库", async () => {
    const { requesterJobDetail, claim, cookie } = await seedRefusedWithCookie();

    const outcome = await runAction(
      requesterJobDetail,
      formActionArgs("nonexistent", disputeFields(claim.id), { Cookie: cookie }),
    );
    expect(outcome.status).toBe(404);
    expect(await disputeOf(claim.id)).toBeUndefined();
  });

  describe.each([
    ["控制字符", controlChars],
    ["反斜杠与斜杠", slashBackslash],
    ["非 ASCII 近形字符", nonAsciiLookalikes],
    ["空串与超长", emptyAndLong],
  ] as const)("claimId 过恶意输入用例集：%s", (_, cases) => {
    it.each([...cases])("$label：404（形状不合法按不存在拒），不落库", async ({ value }) => {
      const { requesterJobDetail, job, claim, cookie } =
        await seedRefusedWithCookie();

      const outcome = await runAction(
        requesterJobDetail,
        formActionArgs(
          job.id,
          { intent: "raiseWarrantyDispute", claimId: value, statement: STATEMENT },
          { Cookie: cookie },
        ),
      );
      expect(outcome.status).toBe(404);
      // 真实的那张 Claim 没有被写进 Dispute。
      expect(await disputeOf(claim.id)).toBeUndefined();
    });
  });

  it("claimId 是文件条目（multipart 的 File）、缺失、重复字段：都是 404，不落库", async () => {
    const { requesterJobDetail, job, claim, cookie } =
      await seedRefusedWithCookie();
    const post = async (setClaimId: (fd: FormData) => void) => {
      const fd = new FormData();
      fd.set("intent", "raiseWarrantyDispute");
      fd.set("statement", STATEMENT);
      setClaimId(fd);
      return runAction(
        requesterJobDetail,
        multipartActionArgs(job.id, fd, { Cookie: cookie }),
      );
    };

    expect(
      (
        await post((fd) =>
          fd.set("claimId", new File(["c1"], "c.txt", { type: "text/plain" })),
        )
      ).status,
    ).toBe(404);
    expect((await post(() => {})).status).toBe(404);
    // 恰好一个字符串才算数：重复字段（getAll 有两个）同样拒。
    expect(
      (
        await post((fd) => {
          fd.set("claimId", claim.id);
          fd.append("claimId", claim.id);
        })
      ).status,
    ).toBe(404);
    expect(await disputeOf(claim.id)).toBeUndefined();
  });

  describe.each([
    ["控制字符", controlChars],
    ["反斜杠与斜杠", slashBackslash],
    ["协议与 @", protocolAndAt],
    ["非 ASCII 近形字符", nonAsciiLookalikes],
    ["空串与超长", emptyAndLong],
  ] as const)("说明字段过恶意输入用例集：%s", (_, cases) => {
    it.each([...cases])(
      "$label：返回字段错误或按普通文本落库，不 500",
      async ({ value }) => {
        const { requesterJobDetail, job, claim, cookie } =
          await seedRefusedWithCookie();

        const outcome = await runAction(
          requesterJobDetail,
          formActionArgs(
            job.id,
            { intent: "raiseWarrantyDispute", claimId: claim.id, statement: value },
            { Cookie: cookie },
          ),
        );
        // 路由没先挡时 Core 的 validateDisputeRaiseInput 抛普通 Error
        //（500）：这里必须不是 500。
        expect(outcome.status).not.toBe(500);
        const dispute = await disputeOf(claim.id);
        if (outcome.status === 400) {
          // 400 只带固定错误码：不回显提交的说明。
          const body = outcome.body as {
            fieldErrors: { disputeStatement: string };
          };
          expect(body).toEqual({
            fieldErrors: { disputeStatement: expect.any(String) },
          });
          expect(["required", "invalidCharacters", "tooLong"]).toContain(
            body.fieldErrors.disputeStatement,
          );
          if (value.trim() !== "") {
            expect(JSON.stringify(outcome.body)).not.toContain(value.trim());
          }
          expect(dispute).toBeUndefined();
          return;
        }
        // 普通文本（斜杠、协议、@、近形字符）：302，原样（trim 后）落库；
        // 说明可以分行，CR / CRLF 先归一成 LF（#1328 / #1374）。
        expect(outcome.status).toBe(302);
        expect(dispute).toMatchObject({
          statement: { text: value.trim().replace(/\r\n?/g, "\n") },
        });
      },
    );
  });

  it("说明缺失或是文件条目（multipart 的 File）：400 required，不落库", async () => {
    const { requesterJobDetail, job, claim, cookie } =
      await seedRefusedWithCookie();
    const post = async (setStatement: (fd: FormData) => void) => {
      const fd = new FormData();
      fd.set("intent", "raiseWarrantyDispute");
      fd.set("claimId", claim.id);
      setStatement(fd);
      return runAction(
        requesterJobDetail,
        multipartActionArgs(job.id, fd, { Cookie: cookie }),
      );
    };

    expect((await post(() => {})).status).toBe(400);
    const withFile = await post((fd) =>
      fd.set("statement", new File(["not a statement"], "s.txt", { type: "text/plain" })),
    );
    expect(withFile).toEqual({
      status: 400,
      body: { fieldErrors: { disputeStatement: "required" } },
    });
    expect(await disputeOf(claim.id)).toBeUndefined();
  });

  it("照片字段的错误：字符串条目 400 invalid、超过 5 张 400 tooMany，都不落库", async () => {
    const { requesterJobDetail, job, claim, cookie } =
      await seedRefusedWithCookie();
    const postWithPhotos = async (photos: FormDataEntryValue[]) => {
      const fd = new FormData();
      fd.set("intent", "raiseWarrantyDispute");
      fd.set("claimId", claim.id);
      fd.set("statement", STATEMENT);
      for (const photo of photos) {
        fd.append("photos", photo);
      }
      return runAction(
        requesterJobDetail,
        multipartActionArgs(job.id, fd, { Cookie: cookie }),
      );
    };
    const file = () => new File([new Uint8Array([1])], "a.jpg", { type: "image/jpeg" });

    expect(
      await postWithPhotos(["tampered-string", file()]),
    ).toEqual({ status: 400, body: { fieldErrors: { disputePhoto: "invalid" } } });
    expect(
      await postWithPhotos(Array.from({ length: 6 }, file)),
    ).toEqual({ status: 400, body: { fieldErrors: { disputePhoto: "tooMany" } } });
    expect(await disputeOf(claim.id)).toBeUndefined();
  });

  /** 已验收（30 天质保）+ requester-1 的会话（不带 Claim：open /
   *  timedOut 的冲突用例自己发起并推状态）。 */
  async function seedAcceptedWithCookie() {
    const routes = await loadRoutes();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    const { job, assignment } = await seedAcceptedJob(routes.marketplace);
    const cookie = await routes.commitLogin(new Request("http://x/"), "requester-1");
    return { ...routes, job, assignment, cookie };
  }

  it("Claim 还没被拒（open）：409 冲突，不落库", async () => {
    const { requesterJobDetail, warrantyClaims, job, assignment, cookie } =
      await seedAcceptedWithCookie();
    const claim = await warrantyClaims.raise("requester-1", assignment.id, {
      text: "Tap in the kitchen is still dripping",
      lang: "en",
    });

    // 对照：open 时 loader 不给发起表单。
    expect(await loadWarranty(requesterJobDetail, job.id, cookie)).toMatchObject({
      claims: [{ id: claim.id, status: "open", canRaiseDispute: false }],
    });
    expect(
      await runAction(
        requesterJobDetail,
        formActionArgs(job.id, disputeFields(claim.id), { Cookie: cookie }),
      ),
    ).toEqual(CONFLICT);
    expect(await disputeOf(claim.id)).toBeUndefined();
  });

  it("质保期外（时钟推过到期日）：409 冲突，不落库；loader 收起表单", async () => {
    const routes = await loadRoutes();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    const { job, assignment } = await seedAcceptedJob(routes.marketplace);
    const claim = await routes.warrantyClaims.raise("requester-1", assignment.id, {
      text: "Tap in the kitchen is still dripping",
      lang: "en",
    });
    await routes.warrantyClaims.refuse("worker-1", claim.id);
    // general-repair 快照 30 天质保：推 31 天，到期次日的 NZ 00:00 已过。
    // 会话有时效：过了期再登录，免得先被登出（302 去登录页）。
    workerRouteState.clock!.advance(31 * 24 * 3600_000);
    vi.setSystemTime(workerRouteState.clock!.now());
    const cookie = await routes.commitLogin(new Request("http://x/"), "requester-1");
    const { requesterJobDetail } = routes;

    expect(
      await runAction(
        requesterJobDetail,
        formActionArgs(job.id, disputeFields(claim.id), { Cookie: cookie }),
      ),
    ).toEqual(CONFLICT);
    expect(await disputeOf(claim.id)).toBeUndefined();
    expect(await loadWarranty(requesterJobDetail, job.id, cookie)).toMatchObject({
      claims: [{ id: claim.id, canRaiseDispute: false }],
    });
  });

  it("已有 Dispute（重复发起）：409 冲突，原记录不被改写", async () => {
    const { requesterJobDetail, warrantyClaims, job, claim, cookie } =
      await seedRefusedWithCookie();
    await warrantyClaims.raiseDispute("requester-1", claim.id, {
      statement: { text: "First dispute", lang: "en" },
      photos: [],
    });
    const raisedAt = (await disputeOf(claim.id))?.raisedAt;
    // 拨动时钟：重复发起若落到 Core，raisedAt 会被改写成别的时刻。
    workerRouteState.clock!.advance(60_000);
    vi.setSystemTime(workerRouteState.clock!.now());

    expect(
      await runAction(
        requesterJobDetail,
        formActionArgs(job.id, disputeFields(claim.id), { Cookie: cookie }),
      ),
    ).toEqual(CONFLICT);
    const dispute = await disputeOf(claim.id);
    expect(dispute?.statement).toEqual({ text: "First dispute", lang: "en" });
    expect(dispute?.raisedAt).toEqual(raisedAt);
  });

  it("timedOut 的 Claim 发起：302（超时与被拒一样可争议），Dispute 落库", async () => {
    const { requesterJobDetail, warrantyClaims, job, assignment, cookie } =
      await seedAcceptedWithCookie();
    const claim = await warrantyClaims.raise("requester-1", assignment.id, {
      text: "Tap in the kitchen is still dripping",
      lang: "en",
    });
    // 5 个工作日超时规则（warrantyClaimTimeoutRule）推到点的那次写入：
    // 同一个前置状态（open）与同一组字段，直接走 store 的条件更新。
    await workerRouteState.warrantyClaimStore!.transition(
      claim.id,
      ["open"],
      { status: "timedOut", closedAt: workerRouteState.clock!.now() },
    );
    expect(await loadWarranty(requesterJobDetail, job.id, cookie)).toMatchObject({
      claims: [{ id: claim.id, status: "timedOut", canRaiseDispute: true }],
    });

    expect(
      (
        await runAction(
          requesterJobDetail,
          formActionArgs(job.id, disputeFields(claim.id), { Cookie: cookie }),
        )
      ).status,
    ).toBe(302);
    expect(await disputeOf(claim.id)).toMatchObject({
      claimId: claim.id,
      raisedBy: "requester-1",
    });
  });

  describe("Organization 的单（ADR 0007）", () => {
    /** 造 Organization（requester-1 当 admin）与 requester-2，并在
     * Organization 名下验收一张单、发起并拒绝一张 Claim；member 为
     * false 时不加 requester-2。 */
    async function seedOrgRefused(member: boolean) {
      const routes = await loadRoutes();
      const repo = workerRouteState.repo!;
      await seedWorkerRouteUsers(repo);
      await repo.createUser({
        id: "requester-2",
        phone: "+64210000009",
        role: "requester",
      });
      const org = await seedOrganization(repo);
      if (member) {
        await repo.addOrganizationMember({
          orgId: org.id,
          userId: "requester-2",
          role: "member",
        });
      }
      const { job, assignment } = await seedEvidenceSubmitted(routes.marketplace, org.id);
      await routes.marketplace.accept(org.id, assignment.id);
      const claim = await routes.warrantyClaims.raise(org.id, assignment.id, {
        text: "Tap in the kitchen is still dripping",
        lang: "en",
      });
      await routes.warrantyClaims.refuse("worker-1", claim.id);
      const cookie = await routes.commitLogin(new Request("http://x/"), "requester-2");
      return { ...routes, org, job, claim, cookie };
    }

    it("Member 代发：302，Dispute 的 raisedBy 是 orgId（以 Organization 名义）", async () => {
      const { requesterJobDetail, org, job, claim, cookie } =
        await seedOrgRefused(true);

      expect(
        (
          await runAction(
            requesterJobDetail,
            formActionArgs(job.id, disputeFields(claim.id), { Cookie: cookie }),
          )
        ).status,
      ).toBe(302);
      expect(await disputeOf(claim.id)).toMatchObject({
        raisedBy: org.id,
        statement: { text: STATEMENT },
      });
      // 区块里这张 Claim 也带上 pending 的 Dispute（Member 打开同一页）。
      expect(await loadWarranty(requesterJobDetail, job.id, cookie)).toMatchObject({
        claims: [{ id: claim.id, dispute: { pending: true }, canRaiseDispute: false }],
      });
    });

    it("非成员提交：404，不落库", async () => {
      const { requesterJobDetail, job, claim, cookie } =
        await seedOrgRefused(false);

      expect(
        (
          await runAction(
            requesterJobDetail,
            formActionArgs(job.id, disputeFields(claim.id), { Cookie: cookie }),
          )
        ).status,
      ).toBe(404);
      expect(await disputeOf(claim.id)).toBeUndefined();
    });
  });
});

describe("/requester/jobs/:jobId loader：质保区块（#1542）", () => {
  it("未验收的 Job（evidenceSubmitted）：warranty 为 null（不显示区块）", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const { job } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    expect(await loadWarranty(requesterJobDetail, job.id, cookie)).toBeNull();
  });

  it("open 的 Job：warranty 为 null", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await publishMyJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    expect(await loadWarranty(requesterJobDetail, open.id, cookie)).toBeNull();
  });

  it("没有质保的 Category（rubbish-removal，0 天）：已验收也是 null", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const { job } = await seedAcceptedJobOfCategory(marketplace, "rubbish-removal");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    expect(await loadWarranty(requesterJobDetail, job.id, cookie)).toBeNull();
  });

  it("有未结束的 Claim：下发说明、发起时间与状态，canRaise 为 false；不发起新的也不读 Worker 身份", async () => {
    const { requesterJobDetail, marketplace, warrantyClaims, commitLogin } = await loadRoutes();
    const { job, assignment } = await seedAcceptedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    await warrantyClaims.raise("requester-1", assignment.id, {
      text: "First claim",
      lang: "en",
    });

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as unknown as { warranty: LoaderWarranty | null };
    expect(result.warranty).toMatchObject({
      canRaise: false,
      claims: [{ descriptionText: "First claim", status: "open" }],
    });
    const serialized = JSON.stringify(result.warranty);
    for (const secret of ["worker-1", "requester-1", assignment.id, '"raisedAt"']) {
      expect(serialized).not.toContain(secret);
    }
  });

  // #1583：Requester 确认返修后关闭的 Claim（closed）仍留在列表里，又不
  // 算未结束的 Claim——期内可以再发起，出期后不可以。列表本身的形状
  //（列出全部、新的在前、下发 id）由 #1543 的用例覆盖，这里不重复。
  describe("确认返修后关闭的 Claim（#1583）", () => {
    const DESCRIPTION = "Tap in the kitchen is still dripping";

    afterEach(() => {
      vi.useRealTimers();
    });

    /** requester-1 已验收的单（general-repair，30 天质保）与 requester-1
     * 的会话，系统时间 = fake clock（写法同 action 的 seedClaimWithCookie）：
     * loader 的「现在」是生产时钟 new Date()，不跟着 fake clock 走就已经
     * 出了质保期，canRaise 恒为 false，分不出「期内但没有未结束的
     * Claim」。 */
    async function seedAcceptedInWarranty() {
      const routes = await loadRoutes();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(workerRouteState.clock!.now());
      const { job, assignment } = await seedAcceptedJob(routes.marketplace);
      const cookie = await routes.commitLogin(new Request("http://x/"), "requester-1");
      return { ...routes, job, assignment, cookie };
    }

    it("Requester 确认返修后（closed）：仍下发这张 Claim，status 为 closed；期内没有未结束的 Claim，canRaise 为 true，出期后变 false 而 Claim 照旧下发", async () => {
      const { requesterJobDetail, job, assignment, warrantyClaims, cookie, commitLogin } =
        await seedAcceptedInWarranty();
      const claim = await warrantyClaims.raise(
        "requester-1",
        assignment.id,
        { text: DESCRIPTION, lang: "en" },
      );
      await warrantyClaims.accept("worker-1", claim.id);
      await warrantyClaims.submitRepair("worker-1", claim.id, { photos: [PNG_BYTES] });
      await warrantyClaims.confirm("requester-1", claim.id);
      const inPeriod = await loadWarranty(requesterJobDetail, job.id, cookie);

      expect(inPeriod).toMatchObject({
        canRaise: true,
        claims: [{ id: claim.id, descriptionText: DESCRIPTION, status: "closed" }],
      });
      // 同 open 的用例：只下发格式化好的串和状态。
      const serialized = JSON.stringify(inPeriod);
      for (const secret of ["worker-1", "requester-1", assignment.id, '"raisedAt"']) {
        expect(serialized).not.toContain(secret);
      }

      // 出了质保期：不能再发起（区块另给「已结束」提示，#1543 起与列表
      // 并存），列表里关闭的这张照旧下发。推 31 天（写法同发起的期外
      // 用例）；会话有时效，过了期再登录。
      workerRouteState.clock!.advance(31 * 24 * 3600_000);
      vi.setSystemTime(workerRouteState.clock!.now());
      const laterCookie = await commitLogin(new Request("http://x/"), "requester-1");
      expect(await loadWarranty(requesterJobDetail, job.id, laterCookie)).toMatchObject({
        canRaise: false,
        claims: [{ id: claim.id, descriptionText: DESCRIPTION, status: "closed" }],
      });
    });
  });

  // 返修凭证（#2804，UAT R4 G4）：原 Worker 已提交返修的 Claim 给确认
  // 按钮之前，Requester 要看到 Worker 交的返修照片和返修说明（说明按
  // 阅读者语言给译文、可看原文，同 Claim 说明）。
  describe("返修凭证（#2804）", () => {
    const NOTE = "已更换漏水接头";

    afterEach(() => {
      vi.useRealTimers();
    });

    /** requester-1 已验收的单 + 原 Worker 已提交返修（2 张照片 + 中文
     *  说明）的 Claim + requester-1 的会话，系统时间 = fake clock（写法
     *  同上面确认返修后的用例）。 */
    async function seedRepairSubmittedWithCookie() {
      const routes = await loadRoutes();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(workerRouteState.clock!.now());
      const { job, assignment } = await seedAcceptedJob(routes.marketplace);
      const claim = await routes.warrantyClaims.raise(
        "requester-1",
        assignment.id,
        { text: "Tap in the kitchen is still dripping", lang: "en" },
      );
      await routes.warrantyClaims.accept("worker-1", claim.id);
      await routes.warrantyClaims.submitRepair("worker-1", claim.id, {
        photos: [PNG_BYTES, PNG_BYTES],
        note: { text: NOTE, lang: "zh-CN" },
      });
      const cookie = await routes.commitLogin(new Request("http://x/"), "requester-1");
      return { ...routes, job, claim, cookie };
    }

    it("repairSubmitted 且带照片：loader 下发恰好 2 条 /photos/ 开头的 src 与说明（原文和译文）；译文串行翻译（maxInFlight 为 1）", async () => {
      const { requesterJobDetail, job, claim, cookie } =
        await seedRepairSubmittedWithCookie();

      const warranty = await loadWarranty(requesterJobDetail, job.id, cookie);
      const [view] = warranty?.claims ?? [];
      expect(view).toMatchObject({ id: claim.id, status: "repairSubmitted" });
      expect(view?.repairPhotos?.map((photo) => photo.src)).toMatchObject([
        expect.stringMatching(/^\/photos\//),
        expect.stringMatching(/^\/photos\//),
      ]);
      expect(new Set(view?.repairPhotos?.map((photo) => photo.src)).size).toBe(2);
      // 说明：原文不变，译文按阅读者语言（en）给（RecordingTranslator 的
      // `[en] 原文` 形状）。
      expect(view?.repairNote).toEqual({
        lang: "zh-CN",
        original: NOTE,
        translated: "[en] 已更换漏水接头",
      });
      // 说明与 Claim 说明一样逐条串行 await（#806）：翻译请求数 = 说明
      // 1 次（Claim 说明同语言不调），同时在跑的至多 1。
      const translator = mockTranslation.translator;
      if (!(translator instanceof RecordingTranslator)) {
        throw new Error("翻译替身不是 RecordingTranslator");
      }
      expect(translator.calls).toEqual([{ text: NOTE, toLang: "en" }]);
      expect(translator.maxInFlight).toBe(1);
    });

    it("没有返修照片的 Claim（open）：不带 repairPhotos / repairNote 两个字段", async () => {
      const routes = await loadRoutes();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(workerRouteState.clock!.now());
      const { job, assignment } = await seedAcceptedJob(routes.marketplace);
      await routes.warrantyClaims.raise("requester-1", assignment.id, {
        text: "Tap in the kitchen is still dripping",
        lang: "en",
      });
      const cookie = await routes.commitLogin(new Request("http://x/"), "requester-1");

      const warranty = await loadWarranty(routes.requesterJobDetail, job.id, cookie);
      const [view] = warranty?.claims ?? [];
      expect(view?.status).toBe("open");
      expect(view).not.toHaveProperty("repairPhotos");
      expect(view).not.toHaveProperty("repairNote");
    });

    it("另派返修已提交的 reassigned：能确认但不带这两个字段（返修凭证只认原 Worker 提交的）", async () => {
      const routes = await loadRoutes();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(workerRouteState.clock!.now());
      const { job, assignment } = await seedAcceptedJob(routes.marketplace);
      const raised = await routes.warrantyClaims.raise(
        "requester-1",
        assignment.id,
        { text: "Tap in the kitchen is still dripping", lang: "en" },
      );
      await routes.warrantyClaims.refuse("worker-1", raised.id);
      await routes.warrantyClaims.assignRepair("operator-1", raised.id, "worker-2", "50");
      await routes.warrantyClaims.submitAssignedRepair("worker-2", raised.id);
      const cookie = await routes.commitLogin(new Request("http://x/"), "requester-1");

      const warranty = await loadWarranty(routes.requesterJobDetail, job.id, cookie);
      const [view] = warranty?.claims ?? [];
      expect(view).toMatchObject({
        status: "reassigned",
        displayStatus: "reassignedRepairSubmitted",
        canConfirm: true,
      });
      expect(view).not.toHaveProperty("repairPhotos");
      expect(view).not.toHaveProperty("repairNote");
    });
  });
});

describe("/requester/jobs/:jobId loader：质保区块列出全部 Claim（#1543，#1484 拆 2/2）", () => {
  // loader / action 判 Variation 过期、质保期是否结束用真实时钟（new Date()），
  // 造数走夹具 FakeClock（2027-01-10 起）：真实日期一晚于夹具时刻，
  // Variation 就算过期、质保期就算结束。钉在 REAL_NOW_PIN（只伪造 Date）。
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(REAL_NOW_PIN);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const DAY_MS = 24 * 60 * 60 * 1000;

  it("一张已结束 + 一张未结束：按发起时间倒序下发两张和各自状态，canRaise 为 false；别的 Assignment 的 Claim 不出现（验收标准 1）", async () => {
    const { requesterJobDetail, marketplace, warrantyClaims, commitLogin } =
      await loadRoutes();
    const { job, assignment } = await seedAcceptedJob(marketplace);
    const first = await warrantyClaims.raise("requester-1", assignment.id, {
      text: "First claim, fixed",
      lang: "en",
    });
    await closeClaim(warrantyClaims, first);
    // 隔开一天再发起第二张：两张的发起时间不同，顺序断言才分得清
    // 「按发起时间倒序」和「按写入顺序」。
    workerRouteState.clock!.advance(DAY_MS);
    const second = await warrantyClaims.raise("requester-1", assignment.id, {
      text: "Second claim, still open",
      lang: "en",
    });
    // 别的单的 Claim：同一 Requester 另一张单一张、别的 Requester 一张。
    const other = await seedAcceptedJob(marketplace);
    await warrantyClaims.raise("requester-1", other.assignment.id, {
      text: "Same requester, other job",
      lang: "en",
    });
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const foreign = await seedAcceptedJob(marketplace, "requester-2");
    await warrantyClaims.raise("requester-2", foreign.assignment.id, {
      text: "Other requester's job",
      lang: "en",
    });
    expect(await allClaims()).toHaveLength(4);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as unknown as { warranty: LoaderWarranty | null };
    // 区块数据存在且只有这一份；两张新的在前，状态各是各的。
    expect(result.warranty).not.toBeNull();
    expect(result.warranty!.canRaise).toBe(false);
    expect(claimSummary(result.warranty)).toEqual([
      ["Second claim, still open", "open"],
      ["First claim, fixed", "closed"],
    ]);
    // 发起时间按展示串下发：每条带自己的发起时间（隔开了一天，两张的
    // 文案不同，不会都显示同一张的时间）。
    expect(result.warranty!.claims.map((claim) => claim.raisedAtText)).toEqual([
      formatDateTime(second.raisedAt, "en"),
      formatDateTime(first.raisedAt, "en"),
    ]);
    // 别的 Assignment 的 Claim 不出现；也不下发 workerId、requesterId、
    // assignmentId 或 Date（键集合由 #1542 的用例钉住）。
    const serialized = JSON.stringify(result.warranty);
    for (const secret of [
      "Same requester, other job",
      "Other requester's job",
      "worker-1",
      "requester-1",
      "requester-2",
      assignment.id,
      other.assignment.id,
      foreign.assignment.id,
      '"raisedAt"',
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("只有已结束的 Claim 且仍在质保期：列出这张，发起表单照旧给；再发起后两张都在、新的在前、表单消失", async () => {
    const { requesterJobDetail, marketplace, warrantyClaims, commitLogin } =
      await loadRoutes();
    const { job, assignment } = await seedAcceptedJob(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const first = await warrantyClaims.raise("requester-1", assignment.id, {
      text: "First claim, fixed",
      lang: "en",
    });
    await closeClaim(warrantyClaims, first);

    // 表单的显示规则不变：只看有没有未结束的 Claim，已结束的不拦。
    const before = await loadWarranty(requesterJobDetail, job.id, cookie);
    expect(before).toMatchObject({ canRaise: true });
    expect(claimSummary(before)).toEqual([["First claim, fixed", "closed"]]);

    workerRouteState.clock!.advance(DAY_MS);
    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "raiseWarrantyClaim", description: "Second claim" },
        { Cookie: cookie },
      ),
    );
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);

    const after = await loadWarranty(requesterJobDetail, job.id, cookie);
    expect(after).toMatchObject({ canRaise: false });
    expect(claimSummary(after)).toEqual([
      ["Second claim", "open"],
      ["First claim, fixed", "closed"],
    ]);
  });

  it("顺序按发起时间倒序、同一时刻按 id：和写入顺序无关", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const { job, assignment } = await seedAcceptedJob(marketplace);
    // 直接往 Claim store 写四张已结束的（写入顺序 X → Y → Z → W）：
    // 发起时间 X 最早、Y 最新，Z 和 W 同一时刻居中。
    const base = workerRouteState.clock!.now().getTime();
    const at = (days: number) => new Date(base + days * DAY_MS);
    const ended = (text: string, raisedAt: Date) =>
      workerRouteState.warrantyClaimStore!.insert({
        assignmentId: assignment.id,
        jobId: job.id,
        requesterId: "requester-1",
        workerId: "worker-1",
        description: { text, lang: "en" },
        status: "closed",
        raisedAt,
      });
    const x = await ended("X", at(1));
    const y = await ended("Y", at(3));
    const z = await ended("Z", at(2));
    const w = await ended("W", at(2));
    // 同一时刻的两张按 id 升序（这里用码点序算期望值，不照抄实现）。
    const sameMoment = [z, w].sort((left, right) =>
      left.id < right.id ? -1 : 1,
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const warranty = await loadWarranty(requesterJobDetail, job.id, cookie);
    // 写入顺序是 X Y Z W、倒过来是 W Z Y X，都不是期望值。
    expect(
      warranty!.claims.map((claim) => [claim.descriptionText, claim.id]),
    ).toEqual([
      ["Y", y.id],
      [sameMoment[0]!.description.text, sameMoment[0]!.id],
      [sameMoment[1]!.description.text, sameMoment[1]!.id],
      ["X", x.id],
    ]);
  });
});

describe("/requester/jobs/:jobId loader：Guarantee 赔付金额与退款状态（#3038）", () => {
  const PAYOUT = 10000;

  /** 已验收 + guaranteed 的 Claim + 新格式赔付分录的单与会话：发布走
   *  marketplace（publishMyJob，付款记录带 PaymentIntent）——退款派发
   *  只派带 PI 的 Job 的分录（#1014 条件③），seedOpenJob 直写库的单
   *  派不动。分录、网关退款记录由各用例自己续造（#3037 的派发侧已测，
   *  这里造读侧输入）。legacy 为 true 时分录用 #3035 之前的存量格式。 */
  async function seedGuaranteedClaim(options?: { legacy?: boolean }) {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);
    await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      }),
    );
    const evidence = await marketplace.submitCompletionEvidence(
      "worker-1",
      grabbed.id,
      {
        photos: [withCapture(new Uint8Array([2])), withCapture(new Uint8Array([3]))],
        note: { text: "All done.", lang: "en" },
        location: EVIDENCE_LOCATION,
      },
    );
    const assignment = await marketplace.accept("requester-1", evidence.id);
    const claim = await workerRouteState.warrantyClaimStore!.insert({
      assignmentId: assignment.id,
      jobId: job.id,
      requesterId: "requester-1",
      workerId: "worker-1",
      description: { text: "Still broken", lang: "en" },
      status: "guaranteed",
      raisedAt: workerRouteState.clock!.now(),
    });
    const payout = await workerRouteState.repo!.appendLedgerEntry({
      at: workerRouteState.clock!.now(),
      from: "GUARANTEE",
      to: "REQUESTER:requester-1",
      amount: PAYOUT,
      jobId: job.id,
      memo: options?.legacy
        ? `${GUARANTEE_PAYOUT_MEMO_PREFIX}${claim.id} by operator operator-1`
        : `${GUARANTEE_PAYOUT_MEMO_PREFIX}${claim.id}`,
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { requesterJobDetail, marketplace, job, claim, payout, cookie };
  }

  async function loadGuaranteeRefund(
    requesterJobDetail: JobDetailModule,
    jobId: string,
    cookie: string,
  ): Promise<unknown> {
    const warranty = await loadWarranty(requesterJobDetail, jobId, cookie);
    return warranty?.claims[0]?.guaranteeRefund;
  }

  it("网关退款 succeeded：guaranteed 行下发金额与 refunded；JSON 不含网关内部字样（验收标准 1）", async () => {
    const { requesterJobDetail, job, payout, cookie } =
      await seedGuaranteedClaim();
    const repo = workerRouteState.repo!;
    await repo.recordGatewayRefund({
      ledgerEntryId: payout.id,
      jobId: job.id,
      paymentIntentId: "pi_1",
      amount: PAYOUT,
      reference: "re_ok",
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_ok",
      paymentIntentId: "pi_1",
      amount: PAYOUT,
      origin: "platform",
      status: "succeeded",
      at: new Date("2027-01-11T00:00:00Z"),
    });

    const refundView = await loadGuaranteeRefund(
      requesterJobDetail,
      job.id,
      cookie,
    );
    expect(refundView).toEqual({ amountCents: PAYOUT, status: "refunded" });
    // 只下发金额与三态 status：网关内部字样不进 Requester 页面（#1875
    // 同一口径，写法照 :4747）。
    const serialized = JSON.stringify(
      await loadWarranty(requesterJobDetail, job.id, cookie),
    );
    for (const secret of [
      "paymentIntentId",
      "reference",
      "gatewayStatus",
      "ledgerEntryId",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("派发后退款还是 pending：status 是 processing（#2946，验收标准 1）", async () => {
    const { requesterJobDetail, job, payout, cookie } =
      await seedGuaranteedClaim();
    const repo = workerRouteState.repo!;
    await repo.recordGatewayRefund({
      ledgerEntryId: payout.id,
      jobId: job.id,
      paymentIntentId: "pi_1",
      amount: PAYOUT,
      reference: "re_pending",
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_pending",
      paymentIntentId: "pi_1",
      amount: PAYOUT,
      origin: "platform",
      status: "pending",
      at: new Date("2027-01-11T00:00:00Z"),
    });

    expect(
      await loadGuaranteeRefund(requesterJobDetail, job.id, cookie),
    ).toEqual({ amountCents: PAYOUT, status: "processing" });
  });

  it("网关退款 failed：status 也是 processing（#2975 方案 A，验收标准 1）", async () => {
    const { requesterJobDetail, job, payout, cookie } =
      await seedGuaranteedClaim();
    const repo = workerRouteState.repo!;
    await repo.recordGatewayRefund({
      ledgerEntryId: payout.id,
      jobId: job.id,
      paymentIntentId: "pi_1",
      amount: PAYOUT,
      reference: "re_failed",
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_failed",
      paymentIntentId: "pi_1",
      amount: PAYOUT,
      origin: "platform",
      status: "failed",
      at: new Date("2027-01-11T00:00:00Z"),
    });

    expect(
      await loadGuaranteeRefund(requesterJobDetail, job.id, cookie),
    ).toEqual({ amountCents: PAYOUT, status: "processing" });
  });

  it("网关退款 failed 且财务已登记线下转账：status 是 offlineTransferred，登记明细不进 loader 数据（#3059，验收标准 2）", async () => {
    const { requesterJobDetail, job, payout, cookie } =
      await seedGuaranteedClaim();
    const repo = workerRouteState.repo!;
    await repo.recordGatewayRefund({
      ledgerEntryId: payout.id,
      jobId: job.id,
      paymentIntentId: "pi_1",
      amount: PAYOUT,
      reference: "re_failed",
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_failed",
      paymentIntentId: "pi_1",
      amount: PAYOUT,
      origin: "platform",
      status: "failed",
      at: new Date("2027-01-11T00:00:00Z"),
    });
    await repo.recordGuaranteeOfflineTransfer({
      ledgerEntryId: payout.id,
      jobId: job.id,
      amount: PAYOUT,
      transferDate: "2027-01-12",
      bankReference: "BK-SECRET-REF-1",
      note: "offline-note-secret",
      operatorId: "operator-1",
      at: new Date("2027-01-12T03:00:00Z"),
    });

    const refundView = await loadGuaranteeRefund(
      requesterJobDetail,
      job.id,
      cookie,
    );
    expect(refundView).toEqual({
      amountCents: PAYOUT,
      status: "offlineTransferred",
    });
    // 只下发金额与状态：登记的银行参考号、备注、操作者、转账日期（键
    // 与值）都不进 Requester 页面（先断言 refundView 存在，否定断言才
    // 不空过，#1101）。
    expect(refundView).not.toBeNull();
    // 序列化整份 loader 数据（不只质保区块），登记关联用的分录 id 也不下发。
    const serialized = JSON.stringify(
      await requesterJobDetail.loader(
        getDetailLoaderArgs(job.id, { Cookie: cookie }),
      ),
    );
    for (const secret of [
      "bankReference",
      "operatorId",
      "transferDate",
      "ledgerEntryId",
      payout.id,
      "BK-SECRET-REF-1",
      "offline-note-secret",
      "2027-01-12",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("网关退款 failed 但未登记线下转账：status 仍是 processing（#3059，验收标准 2）", async () => {
    const { requesterJobDetail, job, payout, cookie } =
      await seedGuaranteedClaim();
    const repo = workerRouteState.repo!;
    await repo.recordGatewayRefund({
      ledgerEntryId: payout.id,
      jobId: job.id,
      paymentIntentId: "pi_1",
      amount: PAYOUT,
      reference: "re_failed",
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_failed",
      paymentIntentId: "pi_1",
      amount: PAYOUT,
      origin: "platform",
      status: "failed",
      at: new Date("2027-01-11T00:00:00Z"),
    });

    expect(
      await loadGuaranteeRefund(requesterJobDetail, job.id, cookie),
    ).toEqual({ amountCents: PAYOUT, status: "processing" });
  });

  it("还没有网关记录（派发器还没跑）：status 是 processing（验收标准 1）", async () => {
    const { requesterJobDetail, job, cookie } = await seedGuaranteedClaim();
    expect(
      await loadGuaranteeRefund(requesterJobDetail, job.id, cookie),
    ).toEqual({ amountCents: PAYOUT, status: "processing" });
  });

  it("存量「 by operator 」分录：下发金额、status 为 null（验收标准 1）", async () => {
    const { requesterJobDetail, job, cookie } = await seedGuaranteedClaim({
      legacy: true,
    });

    const warranty = await loadWarranty(requesterJobDetail, job.id, cookie);
    expect(warranty?.claims[0]?.guaranteeRefund).toEqual({
      amountCents: PAYOUT,
      status: null,
    });
  });

  it("guaranteed 但没有任何赔付分录：guaranteeRefund 是 null（页面兜底用原状态文案）", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const { job, assignment } = await seedAcceptedJob(marketplace);
    await workerRouteState.warrantyClaimStore!.insert({
      assignmentId: assignment.id,
      jobId: job.id,
      requesterId: "requester-1",
      workerId: "worker-1",
      description: { text: "Still broken", lang: "en" },
      status: "guaranteed",
      raisedAt: workerRouteState.clock!.now(),
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const warranty = await loadWarranty(requesterJobDetail, job.id, cookie);
    expect(warranty?.claims[0]?.guaranteeRefund).toBeNull();
  });

  it("不是 guaranteed 的 Claim 不带 guaranteeRefund 键", async () => {
    const { requesterJobDetail, marketplace, commitLogin } = await loadRoutes();
    const { job, assignment } = await seedAcceptedJob(marketplace);
    await workerRouteState.warrantyClaimStore!.insert({
      assignmentId: assignment.id,
      jobId: job.id,
      requesterId: "requester-1",
      workerId: "worker-1",
      description: { text: "Waiting", lang: "en" },
      status: "open",
      raisedAt: workerRouteState.clock!.now(),
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const warranty = await loadWarranty(requesterJobDetail, job.id, cookie);
    expect(warranty?.claims[0]).not.toHaveProperty("guaranteeRefund");
  });

  it("作废并重新派发 succeeded：status 翻回 refunded（验收标准 1）", async () => {
    const { requesterJobDetail, marketplace, job, payout, cookie } =
      await seedGuaranteedClaim();
    const repo = workerRouteState.repo!;
    const gateway = workerRouteState.gateway!;
    // 第一轮派发同步 failed（#2974 同一口径）：记录照常落库
    vi.spyOn(gateway, "refund").mockResolvedValue({
      reference: "re_sync_failed",
      status: "failed",
      createdAt: new Date("2027-01-10T08:01:00Z"),
    });
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    await refundDispatchRule({ repo, payments: gateway })(
      workerRouteState.clock!.now(),
    );
    alert.mockRestore();

    // 作废要等退款发出满 24 小时（#2276），再重派成功
    workerRouteState.clock!.advance(25 * 60 * 60 * 1000);
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: payout.id,
      refundId: "re_sync_failed",
      reason: "Bank rejected the refund; re-dispatching",
      operatorId: "operator-1",
    });
    gateway.expireIdempotencyKeys?.();
    vi.spyOn(gateway, "refund").mockResolvedValue({
      reference: "re_redispatched",
      status: "succeeded",
      createdAt: new Date("2027-01-11T09:01:00Z"),
    });
    await refundDispatchRule({ repo, payments: gateway })(
      workerRouteState.clock!.now(),
    );

    expect(
      await loadGuaranteeRefund(requesterJobDetail, job.id, cookie),
    ).toEqual({ amountCents: PAYOUT, status: "refunded" });
  });
});

describe("/requester/jobs/:jobId loader：质保区块的查库次数（#1542）", () => {
  it("该 Requester 名下 1 张和多张 Claim（别的单）时，loader 对仓库与 Claim store 的调用次数相同（listByAssignment 只 1 次）", async () => {
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;
    const storeCounted = countingProxy(
      new InMemoryWarrantyClaimStore(repoCounted.proxy),
    );
    workerRouteState.warrantyClaimStore = storeCounted.proxy;
    const { requesterJobDetail, commitLogin, marketplace, warrantyClaims } =
      await loadRoutes();
    // 账号经计数代理建：建账号的调用在造数后 reset，不计入 loader。
    await seedWorkerRouteUsers(repoCounted.proxy);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const viewed = await seedAcceptedJob(marketplace);
    await warrantyClaims.raise("requester-1", viewed.assignment.id, {
      text: "Viewed job's claim",
      lang: "en",
    });

    const countLoader = async () => {
      repoCounted.reset();
      storeCounted.reset();
      const loaded = (await requesterJobDetail.loader(
        getDetailLoaderArgs(viewed.job.id, { Cookie: cookie }),
      )) as unknown as { warranty: LoaderWarranty };
      return {
        repo: { ...repoCounted.calls },
        store: { ...storeCounted.calls },
        claimTexts: loaded.warranty.claims.map((claim) => claim.descriptionText),
      };
    };
    const withOne = await countLoader();

    // 多张：同一 Requester 另外 5 张已验收的单各有一张未结束 Claim。
    for (let i = 0; i < 5; i++) {
      const other = await seedAcceptedJob(marketplace);
      await warrantyClaims.raise("requester-1", other.assignment.id, {
        text: `Other job ${i}`,
        lang: "en",
      });
    }
    expect(await allClaims()).toHaveLength(6);
    const withSix = await countLoader();

    // 看的还是第一张单：区块里只有这一单自己的 Claim。
    expect(withSix.claimTexts).toEqual(["Viewed job's claim"]);
    expect(storeCounted.calls).toEqual(withOne.store);
    expect(repoCounted.calls).toEqual(withOne.repo);
    // #1978 起区块还查 Dispute：同样按 assignment 一次查回。
    expect(storeCounted.calls).toEqual({ listByAssignment: 1, listDisputesByAssignment: 1 });
  });

  // #1543 验收标准 3：Claim 数量变多的是「这一单自己的」——1 张（未结束）
  // 和 4 张（3 张已结束 + 1 张未结束）各跑一次 loader，对仓库与 Claim
  // store 的调用次数相同（listByAssignment 一次查回，不逐张查）。
  it("这一单自己的 Claim 从 1 张变 4 张时，loader 对仓库与 Claim store 的调用次数相同（#1543）", async () => {
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;
    const storeCounted = countingProxy(
      new InMemoryWarrantyClaimStore(repoCounted.proxy),
    );
    workerRouteState.warrantyClaimStore = storeCounted.proxy;
    const { requesterJobDetail, commitLogin, marketplace, warrantyClaims } =
      await loadRoutes();
    await seedWorkerRouteUsers(repoCounted.proxy);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const viewed = await seedAcceptedJob(marketplace);
    let current = await warrantyClaims.raise("requester-1", viewed.assignment.id, {
      text: "Claim 0",
      lang: "en",
    });

    const countLoader = async () => {
      repoCounted.reset();
      storeCounted.reset();
      const loaded = (await requesterJobDetail.loader(
        getDetailLoaderArgs(viewed.job.id, { Cookie: cookie }),
      )) as unknown as { warranty: LoaderWarranty };
      return {
        repo: { ...repoCounted.calls },
        store: { ...storeCounted.calls },
        claims: claimSummary(loaded.warranty),
      };
    };
    const withOne = await countLoader();
    expect(withOne.claims).toEqual([["Claim 0", "open"]]);

    // 三轮「关掉当前这张 → 再发起一张」：这一单名下变成 3 张 closed +
    // 1 张 open（直读 store 确认，不经路由）。
    for (let i = 1; i <= 3; i++) {
      // 隔开一天，四张的发起时间各不相同（同刻时按 id 排，分不出新旧）。
      workerRouteState.clock!.advance(24 * 60 * 60 * 1000);
      await closeClaim(warrantyClaims, current);
      current = await warrantyClaims.raise("requester-1", viewed.assignment.id, {
        text: `Claim ${i}`,
        lang: "en",
      });
    }
    const mine = (await allClaims()).filter(
      (claim) => claim.assignmentId === viewed.assignment.id,
    );
    expect(mine.map((claim) => claim.status)).toEqual([
      "closed",
      "closed",
      "closed",
      "open",
    ]);
    const withFour = await countLoader();

    // 四张都下发，新的在前。
    expect(withFour.claims).toEqual([
      ["Claim 3", "open"],
      ["Claim 2", "closed"],
      ["Claim 1", "closed"],
      ["Claim 0", "closed"],
    ]);
    expect(storeCounted.calls).toEqual(withOne.store);
    expect(repoCounted.calls).toEqual(withOne.repo);
    expect(storeCounted.calls).toEqual({ listByAssignment: 1, listDisputesByAssignment: 1 });
  });
});


// 隐藏支付失败的单（#1414，#695 决定 Q2=A）：Requester 详情页的
// intent=hide——成功 302 回列表并写 hiddenAt；状态不是 paymentFailed 的
// 单（open / pendingPayment / cancelled）409；Worker / Operator（两种
// 权限档）403；别人的单 404。重复 POST 已隐藏的单幂等 302。
describe("/requester/jobs/:jobId action：隐藏支付失败的单（#1414）", () => {
  const PRICE = 50_000;
  const FEE = 2_500;

  /** 走待付款流程落一张支付失败的单（照 loader 金额 describe 的
   *  seedUnpaidJob）：结算成 failed、一条账本分录都不记。owner 不传是
   *  requester-1 个人的单，传 requesterId / publishedBy 是 Organization
   *  名义的单（Member 代隐藏用例用）。 */
  async function seedFailedJob(
    owner: { requesterId: string; publishedBy?: string } = {
      requesterId: "requester-1",
    },
  ): Promise<Job> {
    const repo = workerRouteState.repo!;
    const job = await repo.saveJobAwaitingPayment(
      {
        ...owner,
        title: "Fence painting",
        description: { text: "Pay first", lang: "en" },
        price: PRICE,
        timeWindow: {
          start: new Date("2027-01-08T20:00:00Z"),
          end: new Date("2027-01-08T22:00:00Z"),
        },
        status: "open",
        publishedAt: new Date("2027-01-04T00:00:00Z"),
      },
      { price: PRICE, fee: FEE },
    );
    await repo.settleJobPayment(job.id, "failed", []);
    return job;
  }

  /** hiddenAt 的快捷断言源：readJob。 */
  function readJob(jobId: string): Promise<Job | undefined> {
    return workerRouteState.repo!.getJob(jobId);
  }

  it("本人 POST intent=hide：302 到 /requester/jobs，hiddenAt 有值，账本与付款记录不动", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedFailedJob();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "hide" }, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      "/requester/jobs",
    );
    const stored = await readJob(job.id);
    expect(stored?.status).toBe("paymentFailed");
    expect(stored?.hiddenAt).toBeInstanceOf(Date);
    // 支付失败的单没有账本分录，隐藏也不产生（照 #1413 的口径）。
    expect(await jobLedger(job.id)).toHaveLength(0);
    const payment = await workerRouteState.repo!.getJobPayment(job.id);
    expect(payment?.status).toBe("failed");
  });

  // loader 的 canHide（#1414 验收补）：渲染测试把 canHide 直接传进组件，
  // 这里锁住 loader 的判定本身——只有「paymentFailed 且未隐藏」为 true；
  // 待付款、open 与已隐藏的支付失败单都是 false。
  it("loader：canHide 只对未隐藏的支付失败单为 true（待付款、open、已隐藏都是 false）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const canHideOf = async (jobId: string) =>
      (
        (await requesterJobDetail.loader(
          getDetailLoaderArgs(jobId, { Cookie: cookie }),
        )) as { canHide: boolean }
      ).canHide;

    const failed = await seedFailedJob();
    expect(await canHideOf(failed.id)).toBe(true);

    const pending = await repo.saveJobAwaitingPayment(
      {
        requesterId: "requester-1",
        title: "Fence painting",
        description: { text: "Pay first", lang: "en" },
        price: PRICE,
        timeWindow: {
          start: new Date("2027-01-08T20:00:00Z"),
          end: new Date("2027-01-08T22:00:00Z"),
        },
        status: "open",
        publishedAt: new Date("2027-01-04T00:00:00Z"),
      },
      { price: PRICE, fee: FEE },
    );
    expect(await canHideOf(pending.id)).toBe(false);

    const open = await publishMyJob(marketplace);
    expect(await canHideOf(open.id)).toBe(false);

    await requesterJobDetail.action(
      formActionArgs(failed.id, { intent: "hide" }, { Cookie: cookie }),
    );
    expect((await readJob(failed.id))?.hiddenAt).toBeInstanceOf(Date);
    expect(await canHideOf(failed.id)).toBe(false);
  });

  it("已隐藏的单再 POST：照样 302（幂等），hiddenAt 不变", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedFailedJob();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "hide" }, { Cookie: cookie }),
    );
    const firstHiddenAt = (await readJob(job.id))?.hiddenAt;
    expect(firstHiddenAt).toBeInstanceOf(Date);

    const second = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "hide" }, { Cookie: cookie }),
    );

    expect(second).toBeInstanceOf(Response);
    expect((second as Response).status).toBe(302);
    expect((await readJob(job.id))?.hiddenAt?.getTime()).toBe(
      firstHiddenAt?.getTime(),
    );
  });

  it.each([
    {
      label: "open（Grab 前）",
      seed: async () => publishMyJob((await loadRoutes()).marketplace),
    },
    {
      label: "pendingPayment（待付款）",
      seed: async () => {
        const repo = workerRouteState.repo!;
        await repo.createUser({
          id: "requester-1",
          phone: "+64210000001",
          role: "requester",
        });
        return repo.saveJobAwaitingPayment(
          {
            requesterId: "requester-1",
            title: "Fence painting",
            description: { text: "Pay first", lang: "en" },
            price: PRICE,
            timeWindow: {
              start: new Date("2027-01-08T20:00:00Z"),
              end: new Date("2027-01-08T22:00:00Z"),
            },
            status: "open",
            publishedAt: new Date("2027-01-04T00:00:00Z"),
          },
          { price: PRICE, fee: FEE },
        );
      },
    },
    {
      label: "cancelled（Grab 前已取消）",
      seed: async () => {
        const { marketplace } = await loadRoutes();
        const job = await publishMyJob(marketplace);
        await marketplace.cancelJob("requester-1", job.id);
        return job;
      },
    },
  ])(
    "状态不是 paymentFailed（$label）：409 { conflict, intent: hide }，hiddenAt 仍为空",
    async ({ seed }) => {
      const { requesterJobDetail, commitLogin } = await loadRoutes();
      const job = await seed();
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const result = (await requesterJobDetail.action(
        formActionArgs(job.id, { intent: "hide" }, { Cookie: cookie }),
      )) as {
        data: { conflict: boolean; intent?: string };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(409);
      expect(result.data).toEqual({ conflict: true, intent: "hide" });
      expect(JSON.stringify(result)).not.toContain("hideable");
      expect((await readJob(job.id))?.hiddenAt).toBeUndefined();
    },
  );

  it("Member 代 Organization 隐藏（onBehalfOf）：302 回列表，hiddenAt 有值", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const org = await seedOrganization(workerRouteState.repo!);
    await workerRouteState.repo!.addOrganizationMember({
      orgId: org.id,
      userId: "requester-2",
      role: "member",
    });
    const job = await seedFailedJob({
      requesterId: org.id,
      publishedBy: "requester-1",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "hide" }, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      "/requester/jobs",
    );
    expect((await readJob(job.id))?.hiddenAt).toBeInstanceOf(Date);
  });

  it.each([
    { id: "worker-1", label: "Worker", permission: undefined },
    {
      id: "operator-1",
      label: "Operator（财务）",
      permission: undefined,
    },
  ])("$label POST intent=hide：页面请求 403，单子未被隐藏", async ({ id }) => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedFailedJob();
    const cookie = await commitLogin(new Request("http://x/"), id);

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(job.id, { intent: "hide" }, { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect((await readJob(job.id))?.hiddenAt).toBeUndefined();
  });

  it.each([
    { id: "worker-1", label: "Worker" },
    { id: "operator-1", label: "Operator（财务）" },
  ])("$label POST intent=hide：.data 请求同样 403，单子未被隐藏", async ({
    id,
  }) => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedFailedJob();
    const cookie = await commitLogin(new Request("http://x/"), id);

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        formActionArgs(
          job.id,
          { intent: "hide" },
          { Cookie: cookie },
          `http://x/requester/jobs/${job.id}.data`,
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect((await readJob(job.id))?.hiddenAt).toBeUndefined();
  });

  it("Operator（普通运营档）POST intent=hide：页面请求与 .data 请求都 403，单子未被隐藏", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // operator-1 是 finance（见 seedWorkerRouteUsers），普通运营档临时建。
    await workerRouteState.repo!.createUser({
      id: "operator-2",
      phone: "+64210000005",
      role: "operator",
      operatorPermission: "general",
    });
    const job = await seedFailedJob();
    const cookie = await commitLogin(new Request("http://x/"), "operator-2");

    for (const url of [
      `http://x/requester/jobs/${job.id}`,
      `http://x/requester/jobs/${job.id}.data`,
    ]) {
      const caught = await catchThrown(() =>
        requesterJobDetail.action(
          formActionArgs(job.id, { intent: "hide" }, { Cookie: cookie }, url),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
    expect((await readJob(job.id))?.hiddenAt).toBeUndefined();
  });

  it.each([
    { label: "页面请求", url: undefined },
    {
      label: ".data 请求",
      url: "http://x/requester/jobs/theirs.data",
    },
  ])(
    "别人的单（$label）：抛出 404，不带对方单内容、对方单未被隐藏",
    async ({ url }) => {
      const { requesterJobDetail, commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      await workerRouteState.repo!.createUser({
        id: "requester-2",
        phone: "+64210000009",
        role: "requester",
      });
      // 别人的支付失败单：requester-2 名义落库，requester-1 试图隐藏。
      const theirs = await seedFailedJob({ requesterId: "requester-2" });
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const caught = await catchThrown(() =>
        requesterJobDetail.action(
          formActionArgs(
            theirs.id,
            { intent: "hide" },
            { Cookie: cookie },
            url === undefined
              ? undefined
              : `http://x/requester/jobs/${theirs.id}.data`,
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      expect(JSON.stringify(caught)).not.toContain("Fence painting");
      expect((await readJob(theirs.id))?.hiddenAt).toBeUndefined();
    },
  );
});

// #2010（#1493 Q8 钉住）：Requester 侧看不出 Worker 被 Ban。Ban 存在
// 独立表 worker_ban_events，User 类型不带 Ban 字段；本页 loader 不读
// Ban，本用例锁住「加进去就变红」：只要 loader 数据多出 ban 相关键、
// 理由文本或任何与 Ban 前不同的值，这里就失败。
describe("/requester/jobs/:jobId loader：Worker 被 Ban 时 Requester 侧看不出（#2010）", () => {
  const BAN_REASON = "BAN-REASON-1504";
  // FakeClock 起点（app/test/worker-routes.ts），不设到期（持续到解除）。
  const BAN_AT = new Date("2027-01-10T08:00:00Z");

  /** 造一张已被 worker-1 Grab 的本人单（Grab 后 Job 进 grabbed）。 */
  async function seedGrabbedByWorker1(marketplace: Marketplace) {
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", job.id);
    return job;
  }

  /** 递归收集对象 / 数组里出现过的全部键（判「有没有 ban 相关键」用）。 */
  function collectKeys(value: unknown, into: string[] = []): string[] {
    if (value === null || typeof value !== "object") {
      return into;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        collectKeys(item, into);
      }
      return into;
    }
    for (const [key, item] of Object.entries(value)) {
      into.push(key);
      collectKeys(item, into);
    }
    return into;
  }

  it("本单 Worker 被 Ban（含理由）：loader 数据不含理由文本与 ban 相关键，字段集合与值和 Ban 前相同，渲染结果也不含理由", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { default: RequesterLayout } = await import("./requester");
    const job = await seedGrabbedByWorker1(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const before = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Record<string, unknown>;
    // Worker 信息确实在数据里（避免空过）：canMarkWorker / 聊天入口 /
    // 标记序号都由「有未放弃 Assignment」驱动，Ban 前必须已经为真。
    expect(before.canMarkWorker).toBe(true);
    expect(before.chatHref).toMatch(/^\/assignments\//);
    expect(before.markWorkerSeq).toBe(1);

    const ok = await workerRouteState.repo!.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: BAN_REASON,
      expiresAt: null,
      at: BAN_AT,
    });
    expect(ok).toBe(true);

    const after = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Record<string, unknown>;

    // 理由文本不出现在 loader 数据里。
    expect(JSON.stringify(after)).not.toContain(BAN_REASON);
    // ban 相关键一个都没有（abandonedAfterStart 含 "ban" 子串是
    // Abandonment 的键，不在此列；键名按整键比对）。
    const keys = collectKeys(after);
    expect(keys).not.toContain("ban");
    expect(keys).not.toContain("bannedAt");
    expect(keys).not.toContain("expiresAt");
    expect(keys).not.toContain("reason");
    // 与未 Ban 时下发的字段集合和值完全相同（Ban 前后两次 loader 对比）。
    expect(after).toEqual(before);

    // 渲染结果同样不含理由文本与提示区块（先断言页面渲染了标题，
    // 否定断言才不空过，#1101）。
    const html = renderDetail(requesterJobDetail.default, RequesterLayout, after);
    expect(html).toContain("Garden tidy-up");
    expect(html.match(/id="ban"/g) ?? []).toHaveLength(0);
    expect(html).not.toContain(BAN_REASON);
  });
});

// #2975（验收标准 2）：网关状态 failed / canceled 的退款在发单方详情页
// 归「退款处理中」——整页渲染的标题断言：钱没到账（派发同步返回
// failed、webhook refund.failed）不出现「已退款」卡；作废并重新派发
// 成功后才翻回「已退款」。loader 真跑、renderDetail 渲染整页（写法照
// 上面 Worker 被 Ban 的用例）。
describe("/requester/jobs/:jobId 页面：failed / canceled 退款显示「退款处理中」（#2975）", () => {
  /** 取消一张单并把两条退款分录都派发成同步 failed（#2974 的结果）。
   *  两笔都失败是刻意的：只 mock 第一笔的话 Service Fee 照常退成，页面
   *  仍会有一张「已退款」卡，「已退款」标题计数为 0 的断言就空过了。 */
  async function cancelledWithSyncFailedDispatch() {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.cancelJob("requester-1", job.id);
    vi.spyOn(workerRouteState.gateway!, "refund").mockResolvedValue({
      reference: "re_sync_failed",
      status: "failed",
      createdAt: new Date("2027-01-10T08:01:00Z"),
    });
    // 首次转失败的告警不进测试输出。
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    await refundDispatchRule({
      repo: workerRouteState.repo!,
      payments: workerRouteState.gateway!,
    })(workerRouteState.clock!.now());
    alert.mockRestore();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { requesterJobDetail, marketplace, job, cookie };
  }

  /** webhook `refund.failed`（落 platform 事件）后的单与会话：原路径
   *  （gateway_refunds）与拆分路径（parts）各一条 failed。 */
  async function cancelledWithFailedWebhookEvents() {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const job = await publishMyJob(marketplace);
    await marketplace.cancelJob("requester-1", job.id);
    const repo = workerRouteState.repo!;
    const entries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id && entry.memo.startsWith("Refund "),
    );
    const priceEntryId = entries
      .filter((entry) => entry.memo === "Refund Secured Amount")
      .at(-1)!.id;
    const feeEntryId = entries
      .filter((entry) => entry.memo === "Refund Service Fee")
      .at(-1)!.id;
    await repo.recordGatewayRefund({
      ledgerEntryId: priceEntryId,
      jobId: job.id,
      paymentIntentId: "pi_1",
      amount: 12000,
      reference: "re_webhook_failed",
    });
    await repo.recordGatewayRefundPart({
      ledgerEntryId: feeEntryId,
      jobId: job.id,
      paymentIntentId: "pi_original",
      amount: 600,
      reference: "re_part_webhook_failed",
      createdAt: new Date("2026-12-18T00:00:00Z"),
    });
    for (const [refundId, paymentIntentId, amount] of [
      ["re_webhook_failed", "pi_1", 12000],
      ["re_part_webhook_failed", "pi_original", 600],
    ] as const) {
      await repo.recordGatewayRefundEvent({
        refundId,
        paymentIntentId,
        amount,
        origin: "platform",
        status: "failed",
        at: new Date("2026-12-18T00:00:00Z"),
      });
    }
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { requesterJobDetail, job, cookie };
  }

  it("派发同步返回 failed：页面只有「退款处理中」标题，没有「已退款」（验收标准 2）", async () => {
    const { requesterJobDetail, job, cookie } =
      await cancelledWithSyncFailedDispatch();
    const { default: RequesterLayout } = await import("./requester");
    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Record<string, unknown>;

    const html = renderDetail(requesterJobDetail.default, RequesterLayout, data);
    // 页面确实渲染了这张单（否定断言不空过，#1101）：「退款处理中」
    // 标题恰好一个，「已退款」标题一个都没有。
    expect(html).toContain("Garden tidy-up");
    expect(html.match(/<h2[^>]*>Refund processing<\/h2>/g) ?? []).toHaveLength(1);
    expect(html.match(/<h2[^>]*>Refunded<\/h2>/g) ?? []).toHaveLength(0);
  });

  it("webhook refund.failed 之后：页面只有「退款处理中」标题，没有「已退款」（验收标准 2）", async () => {
    const { requesterJobDetail, job, cookie } =
      await cancelledWithFailedWebhookEvents();
    const { default: RequesterLayout } = await import("./requester");
    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Record<string, unknown>;

    const html = renderDetail(requesterJobDetail.default, RequesterLayout, data);
    expect(html).toContain("Garden tidy-up");
    expect(html.match(/<h2[^>]*>Refund processing<\/h2>/g) ?? []).toHaveLength(1);
    expect(html.match(/<h2[^>]*>Refunded<\/h2>/g) ?? []).toHaveLength(0);
  });

  it("作废并重新派发 succeeded：翻回「已退款」，处理中标题消失（#2975）", async () => {
    const { requesterJobDetail, marketplace, job, cookie } =
      await cancelledWithSyncFailedDispatch();
    const repo = workerRouteState.repo!;
    // 作废要等退款发出满 24 小时（#2276：Stripe 幂等键 24 小时后失效，
    // 提前作废会让重新派发拿回失败的旧退款号）。
    workerRouteState.clock!.advance(25 * 60 * 60 * 1000);
    const entries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id && entry.memo.startsWith("Refund "),
    );
    for (const ledgerEntryId of [
      entries.filter((entry) => entry.memo === "Refund Secured Amount").at(-1)!
        .id,
      entries.filter((entry) => entry.memo === "Refund Service Fee").at(-1)!.id,
      // 支付手续费分录的退款同样作废重派（ADR 0033，#2996）：不作废的
      // 话第三行停在处理中，页面翻不回「已退款」。
      entries.filter((entry) => entry.memo === "Refund Payment Fee").at(-1)!.id,
    ]) {
      await marketplace.voidGatewayRefund({
        jobId: job.id,
        ledgerEntryId,
        refundId: "re_sync_failed",
        reason: "Bank rejected the refund; re-dispatching",
        operatorId: "operator-1",
      });
    }

    // 下一轮重新派发：spy 改回 succeeded（publish 的即时付款在 fake 上
    // 留的 intent 不是 succeeded，真实替身会拒退；sync 成功不写事件，
    // 与「Stripe 确认成功」在显示上同一条路），新退款不带 failed 状态，
    // 三行都显示已退。
    vi.spyOn(workerRouteState.gateway!, "refund").mockResolvedValue({
      reference: "re_redispatched",
      status: "succeeded",
      createdAt: new Date("2027-01-11T09:01:00Z"),
    });
    await refundDispatchRule({ repo, payments: workerRouteState.gateway! })(
      workerRouteState.clock!.now(),
    );

    const { default: RequesterLayout } = await import("./requester");
    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Record<string, unknown>;
    const html = renderDetail(requesterJobDetail.default, RequesterLayout, data);
    expect(html.match(/<h2[^>]*>Refunded<\/h2>/g) ?? []).toHaveLength(1);
    expect(html.match(/<h2[^>]*>Refund processing<\/h2>/g) ?? []).toHaveLength(0);
  });
});

/**
 * Organization 成员管理与 Member 以组织身份对 Worker 的操作补写审计
 *（#3105，Audit Log 8/11）：6 个影响 Worker 记录的 intent（reopen /
 * rate / escalate / reject / raiseWarrantyClaim / raiseWarrantyDispute）
 * 在 Organization 名下的 Job 上成功后各写一条，范围是 orgId；同样的
 * 操作在个人 Job（onBehalfOf 为空）上不写。被拒 / 409 的 intent 不写。
 * 审计经 vi.mock 的内存实现断言完整字段：actor 是当前 Member，数据主体
 * 是 Assignment 的 Worker，对象是这条 Assignment，理由一律留空。
 */
describe("/requester/jobs/:jobId action：补写审计（#3105）", () => {
  const CASES = [
    { intent: "reopen", label: "重新放出", action: "noShow.reopen" },
    { intent: "rate", label: "评分", action: "worker.rate" },
    { intent: "escalate", label: "交终裁", action: "dispute.escalate" },
    { intent: "reject", label: "打回", action: "assignment.reject" },
    { intent: "raiseWarrantyClaim", label: "发起质保", action: "warrantyClaim.raise" },
    { intent: "raiseWarrantyDispute", label: "发起质保 Dispute", action: "warrantyDispute.raise" },
  ] as const;

  type CaseIntent = (typeof CASES)[number]["intent"];

  const CLAIM_DESCRIPTION = "Tap in the kitchen is still dripping";
  const CLAIM_FIELDS = {
    intent: "raiseWarrantyClaim",
    description: CLAIM_DESCRIPTION,
  };
  const STATEMENT = "Still leaking after the repair visit";

  /** Organization（requester-1 当 admin）+ Member（requester-2）：写法同
   *  各 describe 里的 seedOrgXxx。 */
  async function seedOrgWithMember(repo: InMemoryRepository) {
    await seedWorkerRouteUsers(repo);
    await repo.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const org = await seedOrganization(repo);
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "requester-2",
      role: "member",
    });
    return org;
  }

  /** 推过 No-show 截止并跑一轮判定，时钟停在 20:30Z：距窗口结束
   *  22:00Z 90 分钟，恰好满足重新放出门槛（写法同个人版
   *  noShowJudgedJob）。 */
  async function judgeNoShow(marketplace: Marketplace, jobId: string) {
    const grabbed = await marketplace.grab("worker-1", jobId);
    workerRouteState.clock!.set(new Date("2027-01-11T20:30:00Z"));
    await noShowRule({
      repo: workerRouteState.repo!,
      notifier: new FakeNotifier(),
    })(workerRouteState.clock!.now());
    const judged = await workerRouteState.repo!.getAssignment(grabbed.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeDefined();
    return grabbed;
  }

  /** Org 夹具：org.id 名下的单按 intent 推到对应状态，返回 action 调用
   *  与期望的审计对象（Assignment id）。Member 的会话在 post 的 Cookie 里。 */
  async function seedOrgCase(intent: CaseIntent) {
    const routes = await loadRoutes();
    const repo = workerRouteState.repo!;
    if (intent === "reopen") {
      // reopen 还没有 Org 版夹具：seedOrgOpenJob（走 marketplace 发布，
      // 扣款与记账齐全）+ No-show 判定。
      const { org, job } = await seedOrgOpenJob(routes.marketplace);
      const grabbed = await judgeNoShow(routes.marketplace, job.id);
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        "requester-2",
      );
      return {
        requesterJobDetail: routes.requesterJobDetail,
        orgId: org.id,
        assignmentId: grabbed.id,
        post: () =>
          formActionArgs(job.id, { intent: "reopen" }, { Cookie: cookie }),
      };
    }
    const org = await seedOrgWithMember(repo);
    if (intent === "reject") {
      const { job, assignment } = await seedEvidenceSubmitted(
        routes.marketplace,
        org.id,
      );
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        "requester-2",
      );
      return {
        requesterJobDetail: routes.requesterJobDetail,
        orgId: org.id,
        assignmentId: assignment.id,
        post: () =>
          multipartActionArgs(job.id, rejectForm(), { Cookie: cookie }),
      };
    }
    if (intent === "rate") {
      const { job, assignment } = await seedAcceptedJob(
        routes.marketplace,
        org.id,
      );
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        "requester-2",
      );
      return {
        requesterJobDetail: routes.requesterJobDetail,
        orgId: org.id,
        assignmentId: assignment.id,
        post: () =>
          formActionArgs(job.id, { intent: "rate", score: "5" }, { Cookie: cookie }),
      };
    }
    if (intent === "escalate") {
      const { job, assignment } = await seedReworkSubmitted(
        routes.marketplace,
        routes.disputes,
        org.id,
      );
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        "requester-2",
      );
      return {
        requesterJobDetail: routes.requesterJobDetail,
        orgId: org.id,
        assignmentId: assignment.id,
        post: () =>
          formActionArgs(job.id, { intent: "escalate" }, { Cookie: cookie }),
      };
    }
    if (intent === "raiseWarrantyClaim") {
      const { job, assignment } = await seedAcceptedJob(
        routes.marketplace,
        org.id,
      );
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        "requester-2",
      );
      return {
        requesterJobDetail: routes.requesterJobDetail,
        orgId: org.id,
        assignmentId: assignment.id,
        post: () =>
          formActionArgs(job.id, { ...CLAIM_FIELDS }, { Cookie: cookie }),
      };
    }
    // raiseWarrantyDispute：已验收 + 一张被 Worker 拒绝（refused）的
    // Claim（写法同质保 Dispute describe 的 seedOrgRefused）。
    const { job, assignment } = await seedAcceptedJob(
      routes.marketplace,
      org.id,
    );
    const claim = await routes.warrantyClaims.raise(org.id, assignment.id, {
      text: CLAIM_DESCRIPTION,
      lang: "en",
    });
    await routes.warrantyClaims.refuse("worker-1", claim.id);
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-2",
    );
    return {
      requesterJobDetail: routes.requesterJobDetail,
      orgId: org.id,
      assignmentId: assignment.id,
      post: () =>
        formActionArgs(
          job.id,
          {
            intent: "raiseWarrantyDispute",
            claimId: claim.id,
            statement: STATEMENT,
          },
          { Cookie: cookie },
        ),
    };
  }

  /** 个人单对照夹具：requester-1 自己的单（requesterId 缺省）+ 自己的
   *  会话，onBehalfOf 为空。 */
  async function seedPersonalCase(intent: CaseIntent) {
    const routes = await loadRoutes();
    if (intent === "reopen") {
      const job = await publishMyJob(routes.marketplace);
      const grabbed = await judgeNoShow(routes.marketplace, job.id);
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        "requester-1",
      );
      return {
        requesterJobDetail: routes.requesterJobDetail,
        post: () =>
          formActionArgs(job.id, { intent: "reopen" }, { Cookie: cookie }),
      };
    }
    if (intent === "reject") {
      const { job } = await seedEvidenceSubmitted(routes.marketplace);
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        "requester-1",
      );
      return {
        requesterJobDetail: routes.requesterJobDetail,
        post: () =>
          multipartActionArgs(job.id, rejectForm(), { Cookie: cookie }),
      };
    }
    if (intent === "rate") {
      const { job } = await seedAcceptedJob(routes.marketplace);
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        "requester-1",
      );
      return {
        requesterJobDetail: routes.requesterJobDetail,
        post: () =>
          formActionArgs(job.id, { intent: "rate", score: "5" }, { Cookie: cookie }),
      };
    }
    if (intent === "escalate") {
      const { job } = await seedReworkSubmitted(routes.marketplace, routes.disputes);
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        "requester-1",
      );
      return {
        requesterJobDetail: routes.requesterJobDetail,
        post: () =>
          formActionArgs(job.id, { intent: "escalate" }, { Cookie: cookie }),
      };
    }
    if (intent === "raiseWarrantyClaim") {
      const { job } = await seedAcceptedJob(routes.marketplace);
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        "requester-1",
      );
      return {
        requesterJobDetail: routes.requesterJobDetail,
        post: () =>
          formActionArgs(job.id, { ...CLAIM_FIELDS }, { Cookie: cookie }),
      };
    }
    const { job, assignment } = await seedAcceptedJob(routes.marketplace);
    const claim = await routes.warrantyClaims.raise(
      "requester-1",
      assignment.id,
      { text: CLAIM_DESCRIPTION, lang: "en" },
    );
    await routes.warrantyClaims.refuse("worker-1", claim.id);
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );
    return {
      requesterJobDetail: routes.requesterJobDetail,
      post: () =>
        formActionArgs(
          job.id,
          {
            intent: "raiseWarrantyDispute",
            claimId: claim.id,
            statement: STATEMENT,
          },
          { Cookie: cookie },
        ),
    };
  }

  it.each(CASES)(
    "Organization 的单 $label（$intent）：302，写 1 条动作 $action 的审计（数据主体 Worker、对象 Assignment、范围 orgId）",
    async ({ intent, action }) => {
      const seeded = await seedOrgCase(intent);

      const result = await runAction(seeded.requesterJobDetail, seeded.post());

      expect(result.status).toBe(302);
      const { rows, total } = await auditList();
      expect(total).toBe(1);
      expect(rows[0]).toMatchObject({
        actor: { kind: "user", userId: "requester-2" },
        action,
        subject: { type: "user", id: "worker-1" },
        object: { type: "assignment", id: seeded.assignmentId },
        scopeOrganizationId: seeded.orgId,
        reason: null,
      });
      expect(rows[0].occurredAt).toBeInstanceOf(Date);
    },
  );

  it.each(CASES)(
    "个人单 $label（$intent）：302，一条审计都不写",
    async ({ intent }) => {
      const seeded = await seedPersonalCase(intent);

      const result = await runAction(seeded.requesterJobDetail, seeded.post());

      expect(result.status).toBe(302);
      const { rows, total } = await auditList();
      expect(total).toBe(0);
      expect(rows).toEqual([]);
    },
  );

  it.each(CASES)(
    "被移出该 Organization、只在别的 Organization 里的用户 $label（$intent）：被拒（403/404），状态不变，一条审计都不写",
    async ({ intent }) => {
      const seeded = await seedOrgCase(intent);
      const repo = workerRouteState.repo!;
      await repo.removeOrganizationMember(seeded.orgId, "requester-2");
      // 跨企业：requester-2 是另一个 Organization 的管理员
      await repo.createOrganizationWithAdmin(
        { name: "Other Org Ltd", nzbn: "9429041234567", createdAt: new Date("2026-01-05T08:00:00Z") },
        "requester-2",
      );
      const before = await repo.getAssignment(seeded.assignmentId);

      const result = await runAction(seeded.requesterJobDetail, seeded.post());

      expect([403, 404]).toContain(result.status);
      expect(await repo.getAssignment(seeded.assignmentId)).toEqual(before);
      const { total } = await auditList();
      expect(total).toBe(0);
    },
  );

  it("被拒的 intent 不写审计：escalate 状态不符 409 → 0 条", async () => {
    const routes = await loadRoutes();
    const org = await seedOrgWithMember(workerRouteState.repo!);
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-2",
    );

    // escalate 的前置不符（还在待验收，没进过 Rework）：409，不写审计。
    const { job } = await seedEvidenceSubmitted(routes.marketplace, org.id);
    const conflict = await runAction(
      routes.requesterJobDetail,
      formActionArgs(job.id, { intent: "escalate" }, { Cookie: cookie }),
    );

    expect(conflict.status).toBe(409);
    expect(conflict.body).toEqual({ conflict: true, intent: "escalate" });
    const { rows, total } = await auditList();
    expect(total).toBe(0);
    expect(rows).toEqual([]);
  });

  it("被拒的 intent 不写审计：评分成功后重复评分 409 → 仍只有第 1 条", async () => {
    const routes = await loadRoutes();
    const org = await seedOrgWithMember(workerRouteState.repo!);
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-2",
    );
    const accepted = await seedAcceptedJob(routes.marketplace, org.id);

    const first = await runAction(
      routes.requesterJobDetail,
      formActionArgs(
        accepted.job.id,
        { intent: "rate", score: "5" },
        { Cookie: cookie },
      ),
    );
    expect(first.status).toBe(302);
    const again = await runAction(
      routes.requesterJobDetail,
      formActionArgs(
        accepted.job.id,
        { intent: "rate", score: "5" },
        { Cookie: cookie },
      ),
    );

    expect(again.status).toBe(409);
    const { rows, total } = await auditList();
    expect(total).toBe(1);
    expect(rows[0]).toMatchObject({
      action: "worker.rate",
      subject: { type: "user", id: "worker-1" },
    });
  });

  it("Organization 的单 重新放出时快照里找不到原 Assignment：fail-closed，409 conflict，不调命令（单仍 grabbed、reopenedAt 不存在），0 条审计", async () => {
    const seeded = await seedOrgCase("reopen");
    const repo = workerRouteState.repo!;
    const jobId = (await repo.getAssignment(seeded.assignmentId))!.jobId;
    // 只让 action 的归属门快照（loadRequesterJobAccess 按 Job 的
    // listAssignmentsForJobs，#3364 起不再走整表 listAssignments）读不到
    // 这条 Assignment；action 先过归属门再调命令，Once 桩被门的这一次
    // 读取消费，命令层自己的读取仍走真实存储——模拟快照与存储不一致时
    // 命令本可成功、审计却拿不到对象的情形。
    const realList = repo.listAssignmentsForJobs.bind(repo);
    vi.spyOn(repo, "listAssignmentsForJobs").mockImplementationOnce(
      async (jobIds) =>
        (await realList(jobIds)).filter((a) => a.id !== seeded.assignmentId),
    );

    const result = await runAction(seeded.requesterJobDetail, seeded.post());

    expect(result.status).toBe(409);
    expect(result.body).toEqual({ conflict: true, intent: "reopen" });
    const stuck = (await repo.getJob(jobId))!;
    expect(stuck.status).toBe("grabbed");
    expect(stuck.reopenedAt).toBeUndefined();
    const { rows, total } = await auditList();
    expect(total).toBe(0);
    expect(rows).toEqual([]);
  });
});

// #3640（第八轮 LEDG-031）：No-show 重新放出后新工人交凭证，发单方按
// 「当前 Assignment」的动作必须作用在新 Assignment（A2）上——旧行不写
// abandonedAt（与 Abandonment 互斥），按 `.find(abandonedAt === undefined)`
// 取行会拿到已判 No-show 的 A1，accept 等命令对 withdrawn 的 A1 全部
// 409，只能等 72 小时自动验收。
describe("/requester/jobs/:jobId：No-show 重新放出后新工人的动作作用在新 Assignment 上（#3640）", () => {
  const CLAIM_DESCRIPTION = "Tap in the kitchen is still dripping";

  /** noShowJudgedJob 之上补重新放出 + worker-2 再 Grab、签到（写法照
   * reopenedNoShowJob 与 seedRegrabbedEvidenceSubmitted，把放弃换成
   * No-show 判定）。noShowJudgedJob 的钟停在判定时刻（窗口结束前 90
   * 分钟），worker-2 的签到窗未关，不用再拨钟。返回值里 noShowGrabbed
   * 是旧 No-show 行（A1），checkedIn 是重新放出后的新行（A2）。 */
  async function seedNoShowRegrabbedCheckedIn() {
    const routes = await noShowJudgedJob();
    const redirect = (await routes.requesterJobDetail.action(
      formActionArgs(routes.job.id, { intent: "reopen" }, { Cookie: routes.cookie }),
    )) as Response;
    expect(redirect.status).toBe(302);
    const regrabbed = await routes.marketplace.grab("worker-2", routes.job.id);
    const checkedIn = await routes.marketplace.checkIn(
      "worker-2",
      regrabbed.id,
      {
        beforePhotos: [withCapture(new Uint8Array([1]))],
        location: CHECK_IN_LOCATION,
      },
    );
    return { ...routes, noShowGrabbed: routes.grabbed, checkedIn };
  }

  /** 上面的种子再由 worker-2 交完工凭证（assignment 是 A2）。 */
  async function seedNoShowRegrabbedEvidenceSubmitted() {
    const routes = await seedNoShowRegrabbedCheckedIn();
    const assignment = await routes.marketplace.submitCompletionEvidence(
      "worker-2",
      routes.checkedIn.id,
      {
        photos: [withCapture(new Uint8Array([2])), withCapture(new Uint8Array([3]))],
        note: { text: "All done.", lang: "en" },
        location: EVIDENCE_LOCATION,
      },
    );
    return { ...routes, assignment };
  }

  /** 旧 No-show 行（A1）保持原样：withdrawn、noShowAt 是判定时刻写入的
   *  那个值、abandonedAt 仍为空。每个用例的收尾断言都用它。 */
  async function expectOldRowUntouched(noShowGrabbedId: string): Promise<void> {
    const oldRow = await workerRouteState.repo!.getAssignment(noShowGrabbedId);
    expect(oldRow?.status).toBe("withdrawn");
    expect(oldRow?.noShowAt).toBeDefined();
    expect(oldRow?.abandonedAt).toBeUndefined();
  }

  it("确认验收：新 Assignment 推进到 accepted，旧 No-show 行不变，Acceptance 分录恰好 1 条、付给新工人", async () => {
    const { requesterJobDetail, job, noShowGrabbed, assignment, cookie } =
      await seedNoShowRegrabbedEvidenceSubmitted();
    const noShowAtBefore = (
      await workerRouteState.repo!.getAssignment(noShowGrabbed.id)
    )!.noShowAt;

    const result = await requesterJobDetail.action(
      acceptActionArgs(job.id, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    expect(await assignmentStatus(assignment.id)).toBe("accepted");
    const oldRow = await workerRouteState.repo!.getAssignment(noShowGrabbed.id);
    expect(oldRow?.noShowAt).toEqual(noShowAtBefore);
    await expectOldRowUntouched(noShowGrabbed.id);
    // 放款分录只写一次：金额是 Job 价格、从本单 SECURED 付给新工人
    // worker-2（ADR 0004：accept 只记一笔 SECURED→PAYABLE）。
    const acceptance = (await workerRouteState.repo!.listLedgerEntries()).filter(
      (entry) => entry.memo === "Acceptance" && entry.jobId === job.id,
    );
    expect(acceptance).toHaveLength(1);
    expect(acceptance[0]).toMatchObject({
      from: `SECURED:${job.id}`,
      to: "PAYABLE:worker-2",
      amount: (await workerRouteState.repo!.getJob(job.id))!.price,
    });
  });

  it("打回返工：新 Assignment 进入 rejected（rejections 记 1 条），旧 No-show 行不变", async () => {
    const { requesterJobDetail, job, noShowGrabbed, assignment, cookie } =
      await seedNoShowRegrabbedEvidenceSubmitted();

    const result = await requesterJobDetail.action(
      multipartActionArgs(job.id, rejectForm("Corner not cleaned"), {
        Cookie: cookie,
      }),
    );

    expect((result as Response).status).toBe(302);
    expect(await assignmentStatus(assignment.id)).toBe("rejected");
    const a2 = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(a2?.rejections).toHaveLength(1);
    await expectOldRowUntouched(noShowGrabbed.id);
  });

  it("交 Operator 终裁：新 Assignment 进入 disputed（Dispute 挂在 A2 上），旧 No-show 行不变、不动账", async () => {
    // escalate 的前提是返工后再交证据（写法照 seedReworkSubmitted：打回
    // → Worker 提 Dispute → Operator 下 Rework → Worker 重交）。
    const { requesterJobDetail, job, noShowGrabbed, assignment, cookie, marketplace } =
      await seedNoShowRegrabbedEvidenceSubmitted();
    await marketplace.reject("requester-1", assignment.id, {
      reason: { text: "Not clean.", lang: "en" },
      photos: [new Uint8Array([7, 7])],
    });
    await marketplace.raiseDispute("worker-2", assignment.id);
    // disputes 门面与 action 用的是同一个单例（写法同 loadRoutes）。
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().orderRework("operator-1", assignment.id);
    await marketplace.submitCompletionEvidence("worker-2", assignment.id, {
      photos: [withCapture(new Uint8Array([4])), withCapture(new Uint8Array([5]))],
      note: { text: "Done again.", lang: "en" },
      location: EVIDENCE_LOCATION,
    });
    const ledgerBefore = await jobLedger(job.id);

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "escalate" }, { Cookie: cookie }),
    );

    expect((result as Response).status).toBe(302);
    expect(await assignmentStatus(assignment.id)).toBe("disputed");
    const a2 = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(a2?.disputedAt).toBeDefined();
    const oldRow = await workerRouteState.repo!.getAssignment(noShowGrabbed.id);
    expect(oldRow?.disputedAt).toBeUndefined();
    await expectOldRowUntouched(noShowGrabbed.id);
    expect(await jobLedger(job.id)).toEqual(ledgerBefore);
  });

  it("评分：分数记在新 Assignment 上——loader（按当前 Assignment 读）myRating 为 4，旧 No-show 行不变", async () => {
    const {
      requesterJobDetail,
      job,
      noShowGrabbed,
      assignment,
      cookie,
      marketplace,
    } = await seedNoShowRegrabbedEvidenceSubmitted();
    await marketplace.accept("requester-1", assignment.id);

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "rate", score: "4" }, { Cookie: cookie }),
    );

    expect((result as Response).status).toBe(302);
    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { myRating: number | null };
    expect(data.myRating).toBe(4);
    await expectOldRowUntouched(noShowGrabbed.id);
  });

  it("批准 Variation：新 Assignment 的 Variation 变 approved，旧 No-show 行不变", async () => {
    const {
      requesterJobDetail,
      job,
      noShowGrabbed,
      checkedIn,
      cookie,
      marketplace,
    } = await seedNoShowRegrabbedCheckedIn();
    await marketplace.proposeVariation("worker-2", checkedIn.id, {
      amount: 2500,
      note: { text: "Stairs", lang: "en" },
    });

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "approveVariation" }, { Cookie: cookie }),
    );

    expect((result as Response).status).toBe(302);
    const a2 = await workerRouteState.repo!.getAssignment(checkedIn.id);
    expect(a2?.variations).toHaveLength(1);
    expect(a2?.variations[0]?.status).toBe("approved");
    await expectOldRowUntouched(noShowGrabbed.id);
  });

  it("拒绝 Variation：新 Assignment 的 Variation 变 rejected，旧 No-show 行不变", async () => {
    const {
      requesterJobDetail,
      job,
      noShowGrabbed,
      checkedIn,
      cookie,
      marketplace,
    } = await seedNoShowRegrabbedCheckedIn();
    await marketplace.proposeVariation("worker-2", checkedIn.id, {
      amount: 2500,
      note: { text: "Stairs", lang: "en" },
    });

    const result = await requesterJobDetail.action(
      formActionArgs(job.id, { intent: "rejectVariation" }, { Cookie: cookie }),
    );

    expect((result as Response).status).toBe(302);
    const a2 = await workerRouteState.repo!.getAssignment(checkedIn.id);
    expect(a2?.variations).toHaveLength(1);
    expect(a2?.variations[0]?.status).toBe("rejected");
    await expectOldRowUntouched(noShowGrabbed.id);
  });

  it("发起 Warranty Claim：Claim 落在新 Assignment（assignmentId 是 A2）上，旧 No-show 行不变", async () => {
    // loader 的「现在」是生产时钟 new Date()：系统时间跟着 fake clock 走
    //（写法同发起 Warranty Claim 的 seedAcceptedWithCookie）。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    const {
      requesterJobDetail,
      job,
      noShowGrabbed,
      assignment,
      cookie,
      marketplace,
    } = await seedNoShowRegrabbedEvidenceSubmitted();
    await marketplace.accept("requester-1", assignment.id);

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "raiseWarrantyClaim", description: CLAIM_DESCRIPTION },
        { Cookie: cookie },
      ),
    );

    expect((result as Response).status).toBe(302);
    const claims = await allClaims();
    expect(claims).toHaveLength(1);
    expect(claims[0]?.assignmentId).toBe(assignment.id);
    expect(claims[0]?.jobId).toBe(job.id);
    expect(claims[0]?.status).toBe("open");
    await expectOldRowUntouched(noShowGrabbed.id);
  });

  it("确认返修完成：Claim（挂在新 Assignment 上）变 closed、closedAt 已写入，旧 No-show 行不变", async () => {
    // 系统时间跟着 fake clock 走（写法同确认返修的 seedClaimWithCookie）。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    const {
      requesterJobDetail,
      job,
      noShowGrabbed,
      assignment,
      cookie,
      marketplace,
    } = await seedNoShowRegrabbedEvidenceSubmitted();
    const accepted = await marketplace.accept("requester-1", assignment.id);
    // Claim store 与 action 用的是同一个单例（共用 repo / clock，写法同
    // loadRoutes 的 warrantyClaims），经 marketplace.server 取。
    const { getServerWarrantyClaims } = await import("../core/marketplace.server");
    const warrantyClaims = getServerWarrantyClaims();
    const raised = await warrantyClaims.raise("requester-1", accepted.id, {
      text: CLAIM_DESCRIPTION,
      lang: "en",
    });
    const claimAccepted = await warrantyClaims.accept("worker-2", raised.id);
    await warrantyClaims.submitRepair("worker-2", claimAccepted.id, {
      photos: [PNG_BYTES],
    });

    const result = await requesterJobDetail.action(
      formActionArgs(
        job.id,
        { intent: "confirmWarrantyRepair", claimId: raised.id },
        { Cookie: cookie },
      ),
    );

    expect((result as Response).status).toBe(302);
    const claim = await workerRouteState.warrantyClaimStore!.get(raised.id);
    expect(claim?.status).toBe("closed");
    expect(claim?.closedAt).toBeDefined();
    expect(claim?.assignmentId).toBe(assignment.id);
    expect(await assignmentStatus(assignment.id)).toBe("accepted");
    await expectOldRowUntouched(noShowGrabbed.id);
  });

  afterEach(() => {
    vi.useRealTimers();
  });
});
