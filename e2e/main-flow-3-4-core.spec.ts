// 主链路 e2e 第 3 段（共 4 段，#3975）：核心流程。原 main-flow.spec.ts 的第
// 164–327 条用例，顺序和断言未改。四个文件按字母序 = 原来的用例顺序：
// main-flow-1-public-publish-org.spec.ts（未登录页、发布页、Organization）→
// main-flow-2-first-job-grab-chat.spec.ts（第一张 Job 的发布、抢单、通知、
// 聊天）→ 本文件 → main-flow-5-warranty-identity-audit.spec.ts（质保、
// 定位、身份核验、审计）。各文件都能在新库上单独跑：本文件的 beforeAll 先
// 查库，有就复用第 2 段留下的第一张 Job 等前置数据，没有就用 support/flow
// 的夹具现造；共用的手机号常量和 helper 在 support/main-flow-shared.ts。
//
// 主链路 e2e 场景（#194，2/3 见 #231）：跑在生产构建 + 临时库上，由
// npm run e2e（e2e/run.ts）编排。serial：步骤之间共享同一个临时库与
// 登录态，必须按顺序走。requester-1 / worker-1 各占一个 context（worker
// 必须单独 context，共用会顶掉 requester 的会话 cookie），整场各只登录
// 一次（发码 60 秒限频）。本票做 Requester 侧已有页面的真实断言：发布页
// 无支付入口、列表 / 详情的价格拆分、404 与 403；发布页的 UI 发布是
// test.fixme（需要在线支付网关，尚未开票），Job 由 support/flow 夹具发布。
// Worker 侧（#235）：可抢列表 → 详情抢单 → Assignment 详情 → 列表消失 →
// worker-2 看已被抢走的 closed 视图（#3424）→ requester 打开 worker 区 403。
// #232 起 Worker / Requester 的后续动作由 support/flow 夹具代做（Worker 端
// Check-in / Evidence 的 UI 已由 #320 落地、有自己的真实用例；#239 起
// Requester 端的确认验收也走 UI；#1094 起打回（Requester 详情页的打回
// 按钮）也走 UI）。Payout 也走 UI（#1309）：财务二次确认后执行（#375 的执行
// 按钮），打款页统计与历史行抽屉有真实断言。
import { readFile } from "node:fs/promises";
import {
  expect,
  test,
  type Locator,
  type Page,
  type Request,
} from "@playwright/test";
import { PRESET_CATEGORIES, snapshotOf } from "../app/core/category";
import { t, type Lang } from "../app/i18n";
import { fillTemplate } from "../app/i18n/template";
import { assertCents } from "../app/core/money";
import type { LedgerEntry } from "../app/core/ledger";
import { preconditionOf } from "../app/core/marketplace/shared";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { DEFAULT_NO_SHOW_GRACE_MINUTES } from "../app/core/no-show";
import { FakeNotifier } from "../app/core/fakes";
import { noShowRule } from "../app/core/no-show-rule";
import type { Assignment, GeoFix } from "../app/core/ports";
import { PostgresDisputeStore } from "../app/db/postgres-dispute-store";
import {
  PostgresIdentityVerificationStore,
} from "../app/db/postgres-identity-verification-store";
import { PostgresChatStore } from "../app/db/postgres-chat-store";
import {
  formatDateTime,
  formatDayKey,
  formatTimeWindow,
  localDayKey,
  TIME_ZONE,
} from "../app/i18n/datetime";
import { detectContentLang } from "../app/i18n/content-lang";
import { nzLocalToUtc } from "../app/i18n/nz-time";
import { formatNzd } from "../app/i18n/money";
import { parseExpiryDate } from "../app/operator/credential-review-form";
import { roundDistanceKm } from "../app/core/distance-rounding";
import { haversineKm } from "../app/core/geo";
import { lookupSuburb } from "../app/core/nz-suburbs";
import { sourceHashOf } from "../app/core/translation";
import {
  bonusMonthOptions,
  defaultBonusMonth,
} from "../app/core/bonus-candidates";
import { REWORK_WINDOW_MS } from "../app/core/acceptance";
import { maskNzBankAccount } from "../app/worker/bank-account";
import {
  decryptBankAccountNumber,
} from "../app/worker/bank-account-crypto.server";
import {
  advanceRefunds,
  backdateReworkOrder,
  disputes,
  e2ePhotoStore,
  marketplace,
  moveJobStartToSoon,
  pool,
  rawRepo,
  repo,
} from "./support/db";
import { cardOf, cell, rowsOf } from "./support/detail-rows";
import { resetFeeRateSchedules } from "../scripts/reuse-db";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login, loginSoon, LOGIN_SOON_TIMEOUT_MS } from "./support/login";
import {
  REQUESTER_PHONE,
  WORKER_PHONE,
  WORKER2_PHONE,
  expectJobStatus,
  demoOrganizationPaymentMethodPath,
  expectPaymentMethodPageForbidden,
  auditLogCount,
  openAuditLogFromNav,
  ledgerFinance,
  ledgerTotalsCard,
  ledgerTotalsRowCents,
  ledgerEntryCountOf,
  JOB_LIST_EVENTS_PATH,
  probeJobListEvents,
} from "./support/main-flow-shared";
import { submitNativeForm } from "./support/native-form";
import { clickNav, waitForHydration } from "./support/navigation";
import {
  guaranteeColumnCents,
  guaranteeReconCard,
} from "./support/reconciliation";
import { fullPageScreenshot } from "./support/screenshot";
import { chooseJobSort, gotoOpenJobCard } from "./support/job-toolbar";
import {
  abandon,
  approveVariationE2e,
  approveVariationWithInboxE2e,
  cancelE2eJob,
  changeE2eJobPrice,
  acceptAssignment,
  acceptWarrantyClaim,
  checkIn,
  grab,
  grabAndCheckIn,
  PLACEHOLDER_JPEG_PHOTO,
  PLACEHOLDER_PHOTO,
  publishE2eJob,
  publishE2eJobWithOpenWindow,
  publishE2eOverlappingJob,
  raiseE2eDisputeWithPhoto,
  raiseE2eWarrantyDisputeWithPhoto,
  raiseWarrantyClaim,
  refuseWarrantyClaim,
  rejectOnce,
  rejectVariation,
  orderRework,
  proposeVariation,
  proposeVariationWithNoteEn,
  seedE2eOrganization,
  submitE2eCredential,
  submitEvidence,
  rejectMoneyVerdict,
  submitMoneyVerdict,
  withdrawAfterRejectedVariation,
} from "./support/flow";
import { isoDateYearsAhead } from "./support/dates";

// #2515 身份核验照片用例的专用号：Worker、本单 Requester、Organization
// Member、无关 Requester（各登录一次，不与别的用例共用），以及不登录的
// Organization 管理员。
const IV_WORKER_PHONE = "+642100025150";

const IV_REQUESTER_PHONE = "+642100025151";

const IV_MEMBER_PHONE = "+642100025152";

const IV_OUTSIDER_PHONE = "+642100025153";

const IV_ORG_ADMIN_PHONE = "+642100025154";

// #3321 带待批准 Variation 放弃的专用 Worker（放弃扣分，不动 worker-1）。
const ABANDON_VARIATION_WORKER_PHONE = "+642100033212";

// #2871 Bonus 候选名单的专用号：当月完成 1 单的 Worker（repo 现建，不登录）
// 与现建的 general Operator（不复用 operator-2，避开 60 秒发码限频）。
const BONUS_WORKER_PHONE = "+642100028710";

const BONUS_GENERAL_OPERATOR_PHONE = "+642100028711";

// #2935 Category 编辑页费率只许财务改的专用号：现建的 finance Operator
//（不复用 operator-1，避开 60 秒发码限频）。
const FEE_FINANCE_OPERATOR_PHONE = "+642100029351";

// #2937 新建 Category 费率只许财务设的专用号：现建的 finance Operator
//（不复用 operator-1，避开 60 秒发码限频）。
const NEW_CATEGORY_FINANCE_OPERATOR_PHONE = "+642100029371";

// #3087 运营 Job 列表分页：库里不够 51 张单时，补的单挂在这个专用
// Requester 名下（不进 requester-1 等主链路账号的列表）。
const PAGER_FILLER_REQUESTER = {
  id: "requester-3087",
  phone: "+642100030871",
  role: "requester",
} as const;

// #3627 运营 Dispute 列表分页：待处理行挂在这些专用账号名下（repo /
// rawRepo 现建），不进主链路账号的列表与队列断言。filler 的
// publishedAt 同 #3087 落在 2020 年，不把别的用例的单挤出运营 Job
// 列表第 1 页；Operator 现建登录，不占用 operator-2 的会话。
const DISPUTES_PAGER_REQUESTER = {
  id: "requester-3627",
  phone: "+64210003626",
  role: "requester",
} as const;

const DISPUTES_PAGER_WORKER = {
  id: "worker-3627",
  phone: "+64210003627",
  role: "worker",
} as const;

const DISPUTES_PAGER_WARRANTY_WORKER = {
  id: "worker-3627w",
  phone: "+64210003628",
  role: "worker",
} as const;

const DISPUTES_PAGER_OPERATOR = {
  id: "operator-3627",
  phone: "+64210003629",
  role: "operator",
} as const;

// #3123 资金流水 Totals「Refund failed」：三笔网关退款都 failed 的取消单
// 挂在这个专用 Requester 名下（不进 requester-1 等主链路账号的列表）。
const LEDGER_REFUND_FAILED_REQUESTER = {
  id: "requester-3123",
  phone: "+642100031231",
  role: "requester",
} as const;

// #3057 Guarantee 线下转账登记：Guarantee 赔付失败的取消单挂在这个专用
// Requester 名下；赔付配对的 Recovery 记回记在专用 Worker 名下（没有应付，
// 后面的 Payout 扣不到它，不影响 worker-1 的 Recovery 断言）。
const OFFLINE_TRANSFER_REQUESTER = {
  id: "requester-3057",
  phone: "+642100030571",
  role: "requester",
} as const;

const OFFLINE_TRANSFER_WORKER = {
  id: "worker-3057",
  phone: "+642100030572",
  role: "worker",
} as const;

// #1213 在 Worker 详情页发起 Dispute 时写的说明，分两段（#1328 / #1374：
// 说明可以分行写，两段之间是 LF）。#810（Operator 证据页）和 #1330
//（Worker 详情页裁决卡）复用这条 Dispute，断言它按分行显示。
const RAISE_DISPUTE_STATEMENT_LINES = [
  "The work was finished as described.",
  "The marks were there before.",
] as const;

const RAISE_DISPUTE_STATEMENT = RAISE_DISPUTE_STATEMENT_LINES.join("\n");

/**
 * 断言卡片里的 Dispute 说明按分行显示（#1374）：两段各出现一次，落在
 * 同一个带 whitespace-pre-line 的段落里，段落之间是真实的换行。按文字
 * 匹配（getByText）会归一空白，区分不出换行和空格，所以换行另取段落的
 * innerText 比对（E2E 的翻译上游是回 503 的桩，卡片里只有原文这一个段落）。
 */
async function expectStatementWithLineBreaks(card: Locator): Promise<void> {
  for (const line of RAISE_DISPUTE_STATEMENT_LINES) {
    await expect(card.getByText(line)).toHaveCount(1);
  }
  const paragraph = card.locator("p.whitespace-pre-line");
  await expect(paragraph).toHaveCount(1);
  // 隐藏元素的 innerText 退回 textContent（照样含 \n），先锁住可见，
  // 换行断言才证明是按 whitespace-pre-line 渲染出来的。
  await expect(paragraph).toBeVisible();
  await expect
    .poll(() => paragraph.innerText())
    .toBe(RAISE_DISPUTE_STATEMENT);
}

const presetPlumbing = PRESET_CATEGORIES.find((c) => c.id === "plumbing");

if (!presetPlumbing) {
  throw new Error("PRESET_CATEGORIES 里没有 plumbing");
}

const plumbing = presetPlumbing;

// #337 停用 / 重新启用用 Painting：不动 Plumbing（主链路其他步骤依赖）。
const presetPainting = PRESET_CATEGORIES.find((c) => c.id === "painting");

if (!presetPainting) {
  throw new Error("PRESET_CATEGORIES 里没有 painting");
}

const painting = presetPainting;

// #2935 Category 编辑页费率权限用 Carpet cleaning：不动 Plumbing / Painting。
const presetCarpetCleaning = PRESET_CATEGORIES.find(
  (c) => c.id === "carpet-cleaning",
);

if (!presetCarpetCleaning) {
  throw new Error("PRESET_CATEGORIES 里没有 carpet-cleaning");
}

const carpetCleaning = presetCarpetCleaning;

/**
 * #1297：Operator 证据页的照片网格缩略图。照片 <img> 的 alt 是区块标题
 *（alt），包住它的链接的可访问名也来自这个 alt。断言：图片与链接各
 * count 个；第 i 个链接的 href 是第 i 张图的原图地址（/photos/<ref>），
 * 并且在新标签页打开（看完不丢证据页的滚动位置）。调用方保证 page 已
 * 登录 Operator、停在证据页、界面语言是英文。
 */
async function expectThumbnailLinks(page: Page, alt: string, count: number) {
  const images = page.getByRole("img", { name: alt, exact: true });
  const links = page.getByRole("link", { name: alt, exact: true });
  await expect(images).toHaveCount(count);
  await expect(links).toHaveCount(count);
  for (let index = 0; index < count; index += 1) {
    const src = await images.nth(index).getAttribute("src");
    if (src === null || !src.startsWith("/photos/")) {
      throw new Error(
        `「${alt}」第 ${index + 1} 张照片的 src 不是原图地址：${src}`,
      );
    }
    await expect(links.nth(index)).toHaveAttribute("href", src);
    await expect(links.nth(index)).toHaveAttribute("target", "_blank");
  }
}

/**
 * #1297：缩略图并排成网格、是方形（不再一张一行的大图）。alt 这一组
 * 照片都是方形，前两张顶边对齐、第二张在右边——调用方只对同一个照片
 * 组里有两张以上的区块调用（不同打回各是一组，不能跨组比）。
 */
async function expectThumbnailGrid(page: Page, alt: string) {
  const layout = await page
    .getByRole("img", { name: alt, exact: true })
    .evaluateAll((imgs) => {
      const rects = imgs.map((img) => img.getBoundingClientRect());
      const [first, second] = rects;
      if (first === undefined || second === undefined) {
        return null;
      }
      return {
        square: rects.every(
          (rect) => Math.abs(rect.width - rect.height) < 1,
        ),
        sideBySide:
          second.left > first.left && Math.abs(second.top - first.top) < 1,
      };
    });
  // 至少两张才谈得上「并排」：定位不到就报错，不让断言空过（#1101）。
  if (layout === null) {
    throw new Error(`「${alt}」照片不足两张，无法断言并排`);
  }
  expect(layout.square).toBe(true);
  expect(layout.sideBySide).toBe(true);
}

/**
 * 打款明细抽屉的逐行明细表（#2281，#2258 问题 3 选 A）：1280 宽下每个
 * 数据格的内容都在一行（不折行：内容 span 的 white-space 是 nowrap，高度
 * 不超过一行），表格外层是 DataTable 的 overflow-auto 容器、表格放不下时
 * 在容器内横滚；抽屉本身不被撑宽（仍是 w-96），页面没有横向滚动。
 */
async function expectDrawerLinesNoWrap(page: Page, drawer: Locator) {
  expect(page.viewportSize()?.width).toBe(1280);
  const cells = drawer.locator("tbody td");
  await expect(cells.first()).toBeVisible();
  const layout = await drawer.evaluate((dialog) => {
    const table = dialog.querySelector("table")!;
    const wrapper = table.parentElement!;
    return {
      drawerWidth: dialog.getBoundingClientRect().width,
      wrapperOverflowX: getComputedStyle(wrapper).overflowX,
      wrapperFitsDrawer:
        wrapper.getBoundingClientRect().right <=
        dialog.getBoundingClientRect().right,
      pageScrolls:
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
      cells: [...table.querySelectorAll("tbody td")].map((td) => {
        const span = td.querySelector(":scope > span");
        if (!span) return { text: td.textContent, nowrap: false, oneLine: false };
        const style = getComputedStyle(span);
        return {
          text: td.textContent,
          nowrap: style.whiteSpace === "nowrap",
          oneLine:
            span.getBoundingClientRect().height <= parseFloat(style.lineHeight),
        };
      }),
    };
  });
  expect(layout.cells.length).toBeGreaterThan(0);
  for (const cell of layout.cells) {
    expect(cell, String(cell.text)).toMatchObject({ nowrap: true, oneLine: true });
  }
  expect(layout.wrapperOverflowX).toBe("auto");
  expect(layout.wrapperFitsDrawer).toBe(true);
  expect(layout.drawerWidth).toBe(384);
  expect(layout.pageScrolls).toBe(false);
}

/**
 * 批次明细页已登记行的银行流水号（#2282，#2258 问题 4 选 A）：整段
 * 不折行——元素的 white-space 是 nowrap、高度不超过单行行高。1280 宽下
 * 「转账登记」列放不下时靠 DataTable 的 overflow-auto 容器横滚，流水号
 * 不从中间断开。
 */
async function expectReferenceOneLine(reference: Locator) {
  const check = await reference.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      text: el.textContent,
      nowrap: style.whiteSpace === "nowrap",
      oneLine: el.getBoundingClientRect().height <= parseFloat(style.lineHeight),
    };
  });
  expect(check.nowrap, String(check.text)).toBe(true);
  expect(check.oneLine, String(check.text)).toBe(true);
}

/** 文件 input 里当前各文件的 lastModified 串（#555 的比对基准）。 */
function fileInputLastModified(page: Page, selector: string) {
  return page.locator(selector).evaluate((input) =>
    Array.from((input as HTMLInputElement).files ?? []).map((file) =>
      String(file.lastModified),
    ),
  );
}

/**
 * 在页面里包一层 fetch 记录每次表单提交的 photoCapturedAt（#555）：开着
 * JS 时 React Router 用带 FormData 请求体的 Request 发 POST；Playwright
 * 拿不到带文件的 multipart 请求体（postDataBuffer 为 null，写法同 #320
 * 的旧坐标用例），所以照它一样在页面里 clone().formData() 记条目。
 */
async function installSubmissionRecorder(page: Page) {
  await page.evaluate(() => {
    const recorded: string[][] = [];
    (window as unknown as { __capturedAt: typeof recorded }).__capturedAt =
      recorded;
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (input instanceof Request && input.method === "POST") {
        try {
          const form = await input.clone().formData();
          recorded.push(
            form
              .getAll("photoCapturedAt")
              .filter((value): value is string => typeof value === "string"),
          );
        } catch {
          // 不是 FormData 的 POST 不记录。
        }
      }
      return originalFetch(input, init);
    };
  });
}

/** 读回 installSubmissionRecorder 记下的各次提交的 photoCapturedAt 值。 */
function recordedCapturedAt(page: Page): Promise<string[][]> {
  return page.evaluate(
    () =>
      (window as unknown as { __capturedAt?: string[][] }).__capturedAt ?? [],
  );
}

/** 运营 Job 列表的排序（STR-015）：publishedAt 倒序、同时间按 id 升序。
 *  直接从库里取全部 Job 排好，不经分页查询（断言的对照口径）。 */
async function operatorJobsInListOrder() {
  return [...(await rawRepo.listJobs())].sort(
    (a, b) =>
      b.publishedAt.getTime() - a.publishedAt.getTime() ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** 某张 Job 在运营列表（全部、每页 50 条）里所在页的链接（#3087）：主链路
 *  早先发的单跑到后面已不在第 1 页，按库里的排序算出页码再打开。 */
async function operatorJobsPageHrefOf(id: string): Promise<string> {
  const index = (await operatorJobsInListOrder()).findIndex(
    (job) => job.id === id,
  );
  expect(index).toBeGreaterThanOrEqual(0);
  const pageNo = Math.floor(index / 50) + 1;
  return pageNo === 1 ? "/operator/jobs" : `/operator/jobs?page=${pageNo}`;
}

/** fee_rate_schedules 表的总条数（#3810）：费率页多处非法的提交被拒后，
 *  用 expect.poll 断言不变。生效时刻在过去的排期若被误写会直接进历史、
 *  待生效行数看不出，所以数库里的条数。 */
async function feeRateScheduleCount(): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(
    `select count(*)::text as count from fee_rate_schedules`,
  );
  return Number(rows[0]?.count);
}

/** 打款页「Missing bank account」名单里，整条文本精确等于 names 之一的条目
 *  文本，按名单顺序（#3973）。名单是全库的：e2e 各 spec 共用一个库，排在
 *  本文前面的 spec 也会给没绑银行账户的 Worker 留下应付，用例不断言整份
 *  名单，只核对自己那几行——配 expect.poll 断言 toEqual(本用例条目的完整
 *  列表)，同时锁住「各恰好一条」和先后；toEqual([]) 就是都不在名单里。
 *  按整条文本比，不能用 hasText 字符串：那是子串、不分大小写，「Worker 1」
 *  会混进别的 spec 造的「Worker 10」（同 #1448 对账页的口径）。 */
async function missingAccountItemsFor(
  missing: Locator,
  names: readonly string[],
): Promise<string[]> {
  const texts = await missing.getByRole("listitem").allTextContents();
  return texts.map((text) => text.trim()).filter((text) => names.includes(text));
}

test.describe.serial("主链路（3/4）：核心流程", () => {
  let requesterPage: Page | undefined;
  let workerPage: Page | undefined;
  let worker2Page: Page | undefined;
  // Operator 整场共用一个 context（#337）：运营后台的两步共用 operator-2
  // 的登录，发码 60 秒限频下每个账号只登录一次。
  let operatorPage: Page | undefined;
  // #3007 运营 Job 资金流水页要 finance 权限，交叉核对详情页合计的专用
  // finance Operator（不复用 operator-1，避开 60 秒发码限频）：整场只
  // 登录一次，改价两步（降价、加价 webhook）复用同一个 page。
  let ledgerFinancePage: Page | undefined;
  /**
   * 第 2 段的第一张 Job（worker-1 抢到、还没 Check-in）的 id：serial 的
   * 用例之间共享，beforeAll 查到就复用、查不到就现造。
   */
  let jobId = "";
  /** 同一张 Job 的标题：通知文案插标题（#1052），取不到才回落编号。 */
  let jobTitle = "";
  /**
   * worker-1 抢第一张 Job 得到的 Assignment id（#235）：同上，beforeAll
   * 复用或现造。
   */
  let assignmentId = "";
  /** Dispute 支线的第二张 Job id（与第一张分开，accept 与 dispute 互斥）。 */
  let disputeJobId = "";
  /** Dispute 支线的 Assignment id（#824 的 Rework 支线夹具要用）。 */
  let disputeAssignmentId = "";
  /** Worker 主动发起 Dispute 的 Assignment id（#810 的译文断言要用）。 */
  let raiseDisputeAssignmentId = "";
  /**
   * requester-1 的 no-warranty open Job id（#739 拉黑过滤的断言用）：同
   * 上，beforeAll 复用或现造。
   */
  let noWarrantyJobId = "";
  // 打回 UI 用例留下的 rejected 单（#1173 的打回原因卡片复用它，不再另
  // 造单：rejected 的 SECURED 金额仍计入收入页 Locked in，多造一张单会
  // 改坏 #686 收入页用例的金额断言）。
  let rejectUiAssignmentId = "";
  // #376 用例执行 Payout 建出的批次（#1441 的逐行登记用它的批次行）。要等
  // #686 收入页用例断言完「待转账不算已打款」才能登记，所以登记步骤排在
  // #1295 用例之后。
  let payoutBatchId = "";
  let payoutLineId = "";
  // #1295 用例里被全额付款的 Worker：名下有一笔应付、没有银行账户，#1441
  // 另建一批（走「转账失败」）时给它存银行账户。
  let financeConfirmedWorkerId = "";
  // #2163：#1295 用例财务确认结案的单、#1609 用例只提交未确认的单——
  // Requester Job 页标题旁徽章分别是 Resolved 与 In dispute。
  let financeConfirmedJobId = "";
  let selfSubmittedRulingJobId = "";
  // 第 2 段（main-flow-2-first-job-grab-chat.spec.ts）跑完后留在库里的前置
  // 数据。单库整跑时查到就复用，不再发一张同名单：多出来的单会变成列表行
  // 和按单资金行，改坏后面的行数断言。查不到就现造：CI 和门槛把 e2e 分
  // 片、每片一个新库，本文件要在没有第 2 段的库上也能单独跑。查询条件照
  // 第 2 段跑完时的状态写：状态对不上的单不复用，宁可现造。

  /**
   * 第一张 Job（"E2E main flow job"）：worker-1 抢到、还没 Check-in，Job 与
   * Assignment 都是 grabbed；聊天里有第 2 段在 UI 上发的两条消息（#105）。
   * 限定 requester-1 和状态：别的 Requester 发过同名单（第 2 段 ?from= 的
   * 反例）。按 seq 取最早的一张。
   */
  async function reuseOrSeedFirstJob(): Promise<void> {
    const existing = await pool.query<{
      id: string;
      title: string;
      assignmentId: string;
    }>(
      `select j.id, j.title, a.id as "assignmentId"
         from jobs j join assignments a on a.job_id = j.id
         where j.requester_id = 'requester-1'
           and j.title = 'E2E main flow job'
           and j.status = 'grabbed'
           and a.worker_id = 'worker-1'
           and a.status = 'grabbed'
         order by j.seq
         limit 1`,
    );
    const found = existing.rows[0];
    if (found !== undefined) {
      jobId = found.id;
      jobTitle = found.title;
      assignmentId = found.assignmentId;
      return;
    }
    // 价格用 publishE2eJob 的默认值（NZ$120）：后面 Payout 的金额断言靠它。
    const job = await publishE2eJob("requester-1");
    const assignment = await grab("worker-1", job.id);
    jobId = job.id;
    jobTitle = job.title;
    assignmentId = assignment.id;
    // 夹具走 FakeNotifier、不写通知（单跑时这张单没有通知，后面的断言不
    // 依赖它），只补聊天页用例（#105）要读的两条消息。
    const chat = new PostgresChatStore(pool);
    await chat.append({
      assignmentId,
      senderId: "worker-1",
      body: { text: "Hello from worker", lang: "en" },
      sentAt: new Date(),
    });
    await chat.append({
      assignmentId,
      senderId: "requester-1",
      body: { text: "Hi from requester", lang: "en" },
      sentAt: new Date(),
    });
  }

  /**
   * requester-1 的 no-warranty 单（#329 / #689，delivery 类目）：还开着、
   * 没被 Grab，后面的详情页用例拿它当「还没被 Grab 的单」。
   */
  async function reuseOrSeedNoWarrantyJob(): Promise<void> {
    const existing = await pool.query<{ id: string }>(
      `select j.id from jobs j
         where j.requester_id = 'requester-1'
           and j.title = 'E2E no-warranty job'
           and j.status = 'open'
         order by j.seq
         limit 1`,
    );
    const found = existing.rows[0];
    noWarrantyJobId =
      found?.id ??
      (await publishE2eJob("requester-1", "E2E no-warranty job", "delivery"))
        .id;
  }

  /**
   * 第 2 段 #1182 用例造的组织单（"E2E org photo job"）：worker-1 已
   * Check-in 并提交完工证据（evidenceSubmitted）。证据页用例按标题找它
   * （#2174），打款页
   * 「Funds by assignment」的行数（#1706）里也有它一张。
   */
  async function reuseOrSeedOrgPhotoJob(): Promise<void> {
    const existing = await pool.query<{ id: string }>(
      `select a.id from assignments a join jobs j on j.id = a.job_id
         where j.title = 'E2E org photo job'
           and a.worker_id = 'worker-1'
           and a.status = 'evidenceSubmitted'
         order by a.seq
         limit 1`,
    );
    if (existing.rows[0] !== undefined) {
      return;
    }
    const organization = await seedE2eOrganization("E2E Photo Org Ltd");
    const orgJob = await publishE2eJob(organization.id, "E2E org photo job");
    const assignment = await grabAndCheckIn("worker-1", orgJob.id);
    await submitEvidence("worker-1", assignment.id);
  }

  /**
   * 登录后把界面语言定成英文：本文件的用例断言英文文案。按字母序排在前
   * 面的 error-pages.spec.ts 会把 worker-1 的 users.lang 留在 zh-CN；连跑
   * 时第 2 段的登录用例会切回英文，单跑时没有那一步，所以这里自己定。
   * 已是英文的账号只是把 users.lang 再写成同一个值。
   */
  async function loginInEnglish(
    page: Page,
    phone: string,
    redirectTo: string,
  ): Promise<void> {
    await loginSoon(page, phone, redirectTo);
    await switchLang(page, "en", redirectTo);
  }

  test.beforeAll(async ({ browser }) => {
    // 手建 context 要自己给 baseURL（config 的 use 只作用于默认 context）。
    requesterPage = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    workerPage = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    worker2Page = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    operatorPage = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    ledgerFinancePage = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    await reuseOrSeedFirstJob();
    await reuseOrSeedNoWarrantyJob();
    await reuseOrSeedOrgPhotoJob();

    // hook 的时限从 hook 开始算（之后 test.setTimeout 不会重置）：先给足预算
    // 再登录。三个账号并行：连跑时它们刚在第 2 段登过，要等发码 60 秒限频
    // 的窗口，并行等才装得进一个 hook 的预算。operator-2 不在这里登（用到
    // 的用例自己登）；finance 运营由 ledgerFinance 按需登录。
    test.setTimeout(LOGIN_SOON_TIMEOUT_MS);
    await Promise.all([
      loginInEnglish(requesterPage, REQUESTER_PHONE, "/requester/jobs"),
      loginInEnglish(workerPage, WORKER_PHONE, "/worker/jobs"),
      loginInEnglish(worker2Page, WORKER2_PHONE, "/worker/jobs"),
    ]);
  });

  test.afterAll(async () => {
    await requesterPage?.context().close();
    await workerPage?.context().close();
    await worker2Page?.context().close();
    await operatorPage?.context().close();
    await ledgerFinancePage?.context().close();
  });
  test("worker-2 抢单输给别人：页面开着时单被抢走，点按钮后变已被抢走的 closed 视图（#292、#3424）", async () => {
    // PR #292 评审阻断项：action 409 后框架默认不重读 loader，按钮曾停在
    // 可点的 Grab this job、没有任何提示。先打开详情，再由夹具代 worker-1
    // 抢走，worker-2 才点按钮；#3424 后重读返回 closed kind，页面整体
    // 切到 closed 视图，不再是 detail 里的禁用按钮。
    const page = worker2Page!;
    const raceJob = await publishE2eJob("requester-1", "E2E race job");
    await page.goto(`/worker/jobs/${raceJob.id}`);
    const grabButton = page.getByRole("button", { name: "Grab this job" });
    await expect(grabButton).toBeVisible();

    await grab("worker-1", raceJob.id);
    // 落败方拿 409 taken（#3751）：#3751 在 catch 里加了「数据库繁忙」
    // 分类（503 busy），已被抢必须先重读、仍判成 409，不能误判成 503，
    // 也不能冒 500。框架的数据请求带 .data 后缀，两种都认。
    const grabPost = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith(
          `/worker/jobs/${raceJob.id}`,
        ),
    );
    await grabButton.click();
    expect((await grabPost).status()).toBe(409);

    // 409 + shouldRevalidate 强制重读 loader：标题、「Grabbed」徽标、一句
    // 说明与「Back to jobs」入口，抢的 form 与一切按钮都消失。
    await expect(
      page.getByRole("heading", { level: 2, name: "E2E race job" }),
    ).toBeVisible();
    await expect(page.getByText("Grabbed", { exact: true })).toBeVisible();
    await expect(
      page.getByText("This job has been grabbed by someone else"),
    ).toBeVisible();
    const back = page.getByRole("link", { name: "Back to jobs" });
    await expect(back).toBeVisible();
    await expect(back).toHaveAttribute("href", "/worker/jobs");
    await expect(grabButton).toHaveCount(0);
    await expect(page.getByRole("button")).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/worker/jobs/${raceJob.id}$`));
  });

  // #3061（#3031 部分 2b）：详情页重新获得焦点时重新拉取 loader——单在
  // 页面开着时被别人抢走，不点按钮、不刷新，切回标签页（visibilitychange
  // 变 visible）与窗口 focus 先后到达只重读一次，页面变成已被抢走的
  // closed 视图（#3424 前是原位禁用的 Already grabbed 按钮）。标签页切换
  // 在无头浏览器里由页面内派发事件模拟：两个事件用 setTimeout 隔开，和
  // 真实浏览器一样是两个独立的任务。
  test("worker-2 页面开着时单被抢走：重新获得焦点后不点按钮就变 closed 视图，两个事件只重读一次（#3061、#3424）", async () => {
    const page = worker2Page!;
    const focusJob = await publishE2eJob("requester-1", "E2E refocus job");
    const detailPath = `/worker/jobs/${focusJob.id}`;
    await page.goto(detailPath);
    const grabButton = page.getByRole("button", { name: "Grab this job" });
    await expect(grabButton).toBeEnabled();

    // 抢单的是本用例专用的 Worker（现建，资料照 #3062 用例），不占
    // worker-1 的并发名额，也不改它后面收入页统计的金额。
    const rival = await repo.createUser({
      phone: "+642100030611",
      role: "worker",
    });
    await repo.saveWorkerProfile({
      userId: rival.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    await grab(rival.id, focusJob.id);
    // 没有焦点事件时页面不自己重读：仍是可点的 Grab this job。
    await expect(grabButton).toBeEnabled();

    const loaderRequests: string[] = [];
    const onRequest = (request: { url(): string }) => {
      if (new URL(request.url()).pathname === `${detailPath}.data`) {
        loaderRequests.push(request.url());
      }
    };
    page.on("request", onRequest);
    try {
      const reloaded = page.waitForResponse(
        (response) => new URL(response.url()).pathname === `${detailPath}.data`,
      );
      await page.evaluate(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await new Promise((resolve) => setTimeout(resolve, 0));
        window.dispatchEvent(new Event("focus"));
      });
      expect((await reloaded).status()).toBe(200);

      // 重读后 loader 返回 closed kind（#3424）：closed 视图替换掉抢的
      // form，页面上不再有任何按钮。
      await expect(
        page.getByRole("heading", { level: 2, name: "E2E refocus job" }),
      ).toBeVisible();
      await expect(page.getByText("Grabbed", { exact: true })).toBeVisible();
      await expect(
        page.getByText("This job has been grabbed by someone else"),
      ).toBeVisible();
      await expect(
        page.getByRole("link", { name: "Back to jobs" }),
      ).toBeVisible();
      await expect(grabButton).toHaveCount(0);
      await expect(page.getByRole("button")).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`${detailPath}$`));
      await expect.poll(() => loaderRequests.length).toBe(1);
    } finally {
      page.off("request", onRequest);
    }
  });

  // #1415 的沉淀在 #3424 后收窄：与本工人无关的已取消单走 closed 视图，
  // 不再是禁用的「No longer available」按钮（那个禁用态只留给本人有过
  // Assignment 的历史单，由 loader 单测覆盖）。写法同上面的「抢单输给
  // 别人」：先打开详情，再由夹具代 requester-1 取消，worker-2 才点按钮
  // —— action 重读后以 409 + unavailable 返回，shouldRevalidate 重读
  // loader，页面整体变已取消的 closed 视图。之后直接打开（只走 loader）
  // 与 zh-CN 都是同一个 closed 视图。
  test("worker-2 抢单时单已被取消：点按钮后变已取消的 closed 视图（不是 No longer available），zh-CN 同步（#1415、#3424）", async () => {
    const page = worker2Page!;
    const cancelledJob = await publishE2eJob(
      "requester-1",
      "E2E cancelled job",
    );
    const detailPath = `/worker/jobs/${cancelledJob.id}`;
    await page.goto(detailPath);
    const grabButton = page.getByRole("button", { name: "Grab this job" });
    await expect(grabButton).toBeVisible();

    await cancelE2eJob("requester-1", cancelledJob.id);
    await grabButton.click();

    // 409 + shouldRevalidate 强制重读 loader：标题、「Cancelled」徽标、
    // 一句说明与「Back to jobs」入口，抢的 form 与一切按钮都消失。
    await expect(
      page.getByRole("heading", { level: 2, name: "E2E cancelled job" }),
    ).toBeVisible();
    await expect(page.getByText("Cancelled", { exact: true })).toBeVisible();
    await expect(
      page.getByText("This job was cancelled and can no longer be grabbed"),
    ).toBeVisible();
    const back = page.getByRole("link", { name: "Back to jobs" });
    await expect(back).toBeVisible();
    await expect(grabButton).toHaveCount(0);
    await expect(page.getByRole("button")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "No longer available" }),
    ).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`${detailPath}$`));

    // 直接打开已取消的单（只走 loader）：同一个 closed 视图。
    await page.goto(detailPath);
    await expect(
      page.getByRole("heading", { level: 2, name: "E2E cancelled job" }),
    ).toBeVisible();
    await expect(page.getByText("Cancelled", { exact: true })).toBeVisible();
    await expect(page.getByRole("button")).toHaveCount(0);

    // zh-CN：徽标与说明是中文。断言完切回英文，不把语言偏好漏给后面的
    // 步骤（写法同 #572 的语言切换）。
    await switchLang(page, "zh-CN", detailPath);
    await expect(page.getByText("已取消", { exact: true })).toBeVisible();
    await expect(page.getByText("这个工单已取消，不能再抢")).toBeVisible();
    await expect(page.getByRole("link", { name: "返回抢单" })).toBeVisible();
    await expect(page.getByRole("button")).toHaveCount(0);
    await switchLang(page, "en", detailPath);
    await expect(page.getByText("Cancelled", { exact: true })).toBeVisible();
  });

  test("worker-2 抢单时价格已变：出现 priceChanged 提示并显示新价，留在详情页、按钮仍可点（#855）", async () => {
    // 先打开详情（页面上是旧价 $120.00 和带旧价的 hidden input），再由
    // 夹具代 requester-1 改价到 $150.00，worker-2 才点按钮：action 以
    // 409 + priceChanged 拦下，409 时 shouldRevalidate 重跑 loader，价格
    // 原位换成新价。
    const page = worker2Page!;
    const priceJob = await publishE2eJob("requester-1", "E2E price change job");
    await page.goto(`/worker/jobs/${priceJob.id}`);
    const grabButton = page.getByRole("button", { name: "Grab this job" });
    await expect(grabButton).toBeVisible();
    await expect(page.getByText("$120.00").first()).toBeVisible();

    await changeE2eJobPrice("requester-1", priceJob.id, 15000);
    await grabButton.click();

    await expect(page.getByRole("alert")).toContainText(
      "The price has changed. Please review the new price before grabbing.",
    );
    await expect(page.getByText("$150.00").first()).toBeVisible();
    await expect(page.getByText("$120.00")).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/worker/jobs/${priceJob.id}$`));
    await expect(grabButton).toBeEnabled();
  });

  test("worker-2 抢时间窗重叠的单：打开详情就写明与哪一单重叠，按钮禁用（#483，#746，#3118）", async () => {
    // worker-2 已 Grab 的单（夹具代抢）与这张单的 Time Window 完全重叠
    //（#479）：#746 起 loader 事先评估，按钮禁用（不再渲染可提交的
    // form）；#3118 起用写明是哪一单（标题 + 时间窗口）的具体说明替换
    // 通用重叠提示，页面上只有这一条 role=alert。Job 仍是 open，不是
    // Already grabbed。并发上限的提示走路由测试（e2e 的 newcomer 上限
    // 已放宽）。
    const page = worker2Page!;
    const held = await publishE2eJob("requester-1", "E2E overlap held job");
    await grab("worker-2", held.id);
    const overlap = await publishE2eOverlappingJob(
      "requester-1",
      held,
      "E2E overlap job",
    );
    const genericOverlap = t("en", "worker.jobDetail.grabRejected.timeWindowOverlap");
    const expectedWarning = (lang: Lang) =>
      fillTemplate(t(lang, "worker.jobDetail.overlapWarning.one"), {
        title: held.title,
        time: formatTimeWindow(held.timeWindow, lang),
      });

    await page.goto(`/worker/jobs/${overlap.id}`);
    const grabButton = page.getByRole("button", { name: "Grab this job" });
    const warning = page.getByTestId("overlap-warning");
    await expect(warning).toHaveText(expectedWarning("en"));
    await expect(page.getByRole("alert")).toHaveCount(1);
    await expect(page.getByText(genericOverlap)).toHaveCount(0);
    await expect(grabButton).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Already grabbed" }),
    ).toHaveCount(0);
    // 拦下不等于被抢走：刷新后这张单仍 open（提示与禁用态原样）。
    await page.reload();
    await expect(warning).toHaveText(expectedWarning("en"));
    await expect(grabButton).toBeDisabled();

    // 中文界面同一张单：「与你已接的「…」时间重叠（…）」，抢单按钮禁用。
    await switchLang(page, "zh-CN", `/worker/jobs/${overlap.id}`);
    await expect(warning).toHaveText(expectedWarning("zh-CN"));
    await expect(page.getByRole("button", { name: "抢单" })).toBeDisabled();
    await switchLang(page, "en", `/worker/jobs/${overlap.id}`);
    await expect(warning).toHaveText(expectedWarning("en"));
    // 不重叠时不出现说明、按钮可点由渲染测试覆盖（这里不另发单：后面
    // 的用例按 requester-1 名下的单数与金额合计断言）。
  });

  // #501：Job 要求 Credential 而 Worker 没有——详情页列出所需项，
  // #746 起原因事先评估：打开详情就显示 role=alert 的拦截提示（不再
  // 需要点 Grab 才暴露 409），alert 逐项给名称并附去 /worker/credentials
  // 申请的链接，按钮禁用。worker-2 整场没有 Credential，正好当「缺」的
  // 一方；「持有有效 Credential 后抢单成功」造已核验 Credential 要写库
  // 夹具，走路由测试（worker.jobs.$jobId.test.ts）。
  test("worker-2 缺所需 Credential：详情页事先显示拦截原因，按钮禁用（#501，#746）", async () => {
    const page = worker2Page!;
    const job = await publishE2eJob(
      "requester-1",
      "E2E credential job",
      undefined,
      ["electrician"],
    );

    await page.goto(`/worker/jobs/${job.id}`);
    const requiredHeading = page.getByRole("heading", {
      name: "Required credentials",
      exact: true,
    });
    await expect(requiredHeading).toBeVisible();
    // #746 起 alert 一打开就在、也列 Credential 名称，这里只在
    // Required credentials 区块里找，避免同名文本命中两处。
    await expect(
      page
        .locator("section")
        .filter({ has: requiredHeading })
        .getByText("Licensed Electrician"),
    ).toBeVisible();

    // 打开详情就看到原因（loader 事先评估），不用点按钮。
    const alert = page.getByRole("alert");
    await expect(alert).toContainText(
      "You don't have the credentials this job requires:",
    );
    await expect(alert).toContainText("Licensed Electrician");
    const applyLink = alert.getByRole("link", {
      name: "Apply for credentials",
    });
    await expect(applyLink).toHaveAttribute("href", "/worker/credentials");
    await expect(
      page.getByRole("button", { name: "Grab this job" }),
    ).toBeDisabled();

    // 拦下不是被抢走：刷新后这张单仍 open（提示与禁用态原样）。
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Grab this job" }),
    ).toBeDisabled();
    // #718：worker-2 缺 electrician，这张单不再出现在 /worker/jobs 可抢
    // 列表（服务端按 Credential 过滤；详情页直开仍可见，上面已验证）。
    await page.goto("/worker/jobs");
    // 先确认列表页本身渲染成功（loader 正常时才有这个 title），否定断言
    // 才不会在报错页上空过。
    await expect(page).toHaveTitle("Jobs · Worko");
    // 抢单页分页后（#3089）：逐页找到底，所有页都没有这张单。
    const card = await gotoOpenJobCard(page, job.id, { navigate: false });
    await expect(card).toHaveCount(0);
  });

  // #2808（UAT4 X4，票面 Browser check）：Job 要求 Van 而 Worker 只缺
  // Van——抢单列表照旧没有这张单，直链打开详情不再 404，改显示「Equipment
  // required」说明卡：列出 Van、有去 /worker/me 的按钮，不露出 Job 的
  // 标题、价格，也没有 Grab 按钮；页面与 .data 都 200，.data 只有 kind /
  // lang / missingEquipment；POST Grab 照旧 404。iPhone 15、Pixel 8 两种
  // 视口下说明卡都完整可见。点按钮进资料页勾上 Van 保存，回到同一链接
  // 看到完整详情和可点的 Grab 按钮。不在 Service Area（常驻 Christchurch）
  // 且同样缺 Van 的 Worker 打开同一链接仍是 404（页面与 .data）。现建
  // Requester 与两个 Worker（号段 +64210002808x），自带登录，不弄脏共享
  // 账号。夹具发布不带 requiredEquipment，发完直接改库补上 ["van"]。
  test("只缺 Equipment 的 Worker 直链打开 Job 看到说明卡，补上后看到详情可抢；不在 Service Area 仍 404（#2808）", async ({
    browser,
  }) => {
    const requester = await repo.createUser({
      phone: "+642100028080",
      role: "requester",
    });
    const noVanWorker = await repo.createUser({
      phone: "+642100028081",
      role: "worker",
    });
    const farWorker = await repo.createUser({
      phone: "+642100028082",
      role: "worker",
    });
    const allCategories = PRESET_CATEGORIES.map((category) => category.id);
    await repo.saveWorkerProfile({
      userId: noVanWorker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: allCategories,
      equipment: EQUIPMENT_IDS.filter((id) => id !== "van"),
    });
    await repo.saveWorkerProfile({
      userId: farWorker.id,
      homeSuburb: "Riccarton",
      homeCity: "Christchurch",
      radiusKm: 50,
      categoryIds: allCategories,
      equipment: ["car"],
    });
    const title = "E2E van required job";
    const job = await publishE2eJob(requester.id, title, "delivery");
    const updated = await pool.query(
      `update jobs set required_equipment = '["van"]'::jsonb where id = $1`,
      [job.id],
    );
    expect(updated.rowCount).toBe(1);
    const detailPath = `/worker/jobs/${job.id}`;

    /** 同源 fetch 页面、.data 与 POST Grab 的状态码（POST 带同源 Origin）。 */
    const statusesOf = (page: Page) =>
      page.evaluate(async (path) => {
        const pageRes = await fetch(path);
        const dataRes = await fetch(`${path}.data`);
        const grabRes = await fetch(path, {
          method: "POST",
          body: new FormData(),
        });
        return {
          page: pageRes.status,
          data: dataRes.status,
          dataBody: await dataRes.text(),
          grab: grabRes.status,
        };
      }, detailPath);

    const noVanContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      viewport: { width: 393, height: 852 },
    });
    const farContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await noVanContext.newPage();

      // 1. 抢单列表没有这张单（先确认列表页本身渲染成功）。
      await login(page, "+642100028081", "/worker/jobs");
      await expect(page).toHaveTitle("Jobs · Worko");
      // 抢单页分页后（#3089）：逐页找到底，所有页都没有这张单。
      await expect(
        await gotoOpenJobCard(page, job.id, { navigate: false }),
      ).toHaveCount(0);

      // 2. 直链打开：200，说明卡唯一，列出 Van，按钮链到 /worker/me；
      //    没有 Job 标题、价格，没有 Grab 按钮。
      const response = await page.goto(detailPath);
      expect(response?.status()).toBe(200);
      const card = page.getByRole("alert").filter({
        hasText: "Equipment required",
      });
      await expect(card).toHaveCount(1);
      await expect(card).toContainText(
        "This job needs the following equipment. Add it to your profile to see and grab the job:",
      );
      await expect(card.getByRole("listitem")).toHaveText(["Van"]);
      const addLink = card.getByRole("link", { name: "Add equipment" });
      await expect(addLink).toHaveAttribute("href", "/worker/me");
      await expect(page.getByText(title)).toHaveCount(0);
      await expect(page.getByText("NZ$")).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Grab this job" }),
      ).toHaveCount(0);
      // 两种手机视口下说明卡与按钮都完整落在视口里。
      for (const viewport of [
        { width: 393, height: 852 },
        { width: 412, height: 915 },
      ]) {
        await page.setViewportSize(viewport);
        await expect(card).toBeInViewport({ ratio: 1 });
        await expect(addLink).toBeInViewport({ ratio: 1 });
      }
      const missingStatuses = await statusesOf(page);
      expect(missingStatuses.page).toBe(200);
      expect(missingStatuses.data).toBe(200);
      expect(missingStatuses.dataBody).toContain("equipmentMissing");
      expect(missingStatuses.dataBody).not.toContain(title);
      expect(missingStatuses.dataBody).not.toContain("Mount Wellington");
      expect(missingStatuses.grab).toBe(404);

      // 3. 点按钮进资料页，勾上 Van 保存。
      await addLink.click();
      await expect(page).toHaveURL(/\/worker\/me$/);
      await page.getByRole("checkbox", { name: "Van", exact: true }).check();
      await page
        .getByRole("form", { name: "Service area", exact: true })
        .getByRole("button", { name: "Save", exact: true })
        .click();
      await expect(page.getByText("Saved.", { exact: true })).toBeVisible();

      // 4. 回到同一链接：完整详情（标题、价格）和可点的 Grab 按钮，没有说明卡。
      await page.goto(detailPath);
      await expect(page.getByText(title, { exact: true })).toBeVisible();
      await expect(page.getByText("NZ$120.00")).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Grab this job" }),
      ).toBeEnabled();
      await expect(
        page.getByRole("alert").filter({ hasText: "Equipment required" }),
      ).toHaveCount(0);

      // 5. 不在 Service Area 且缺 Van 的 Worker：页面与 .data 仍 404。
      const farPage = await farContext.newPage();
      await login(farPage, "+642100028082", "/worker/jobs");
      const farResponse = await farPage.goto(detailPath);
      expect(farResponse?.status()).toBe(404);
      await expect(farPage.getByText("Equipment required")).toHaveCount(0);
      const farStatuses = await statusesOf(farPage);
      expect(farStatuses.page).toBe(404);
      expect(farStatuses.data).toBe(404);
      expect(farStatuses.grab).toBe(404);
    } finally {
      await noVanContext.close();
      await farContext.close();
    }
  });

  test("requester-1 打开 /worker/jobs：403 错误页", async () => {
    const page = requesterPage!;
    const response = await page.goto("/worker/jobs");
    expect(response?.status()).toBe(403);
    await expect(
      page.getByRole("heading", { name: "You don't have access to this page" }),
    ).toBeVisible();
  });

  // 运营后台编辑 Category 参数（#180，票面 Browser check）：普通运营
  // operator-2 打开 Category 列表 → 进 Plumbing 编辑页 → 改 Call-out Fee
  // 保存 → 列表显示新值；再提交负数 → 留在编辑页、字段下报错、值回填、
  // 不写库。#719 起同一步骤覆盖接单所需 Credential：预选 Licensed
  // Plumber → 清成 Not required → 改回来，重进编辑页各断言选中值。
  //
  // 数据隔离：本步会把 Plumbing 的 Call-out Fee 改成 NZ$90.00，而 Plumbing
  // 是主链路其他步骤（发布 Job 等）可能依赖的预置 Category；复用库模式
  // （E2E_REUSE_DB=1）下 categories 表还不会被清空。所以开场把 Plumbing
  // 重置成迁移预置值（保证初始值是 80.00），收场（finally）再恢复，不把
  // 改动漏给后面的步骤或下一次运行。
  // #2545：预置 Category 不带 noShowGraceMinutes，saveCategory 缺省时
  // 保留旧值，所以重置 / 恢复要显式带上默认 30。
  const plumbingPreset = {
    ...plumbing,
    noShowGraceMinutes: DEFAULT_NO_SHOW_GRACE_MINUTES,
  };
  test("Operator 编辑 Category：改 Plumbing 的 Call-out Fee，合法值保存、负数被挡", async () => {
    const page = operatorPage!;
    await repo.saveCategory(plumbingPreset);
    try {
      await login(page, "+64210000005", "/operator/categories");

      const plumbingRow = page.getByRole("row", { name: /Plumbing/ });
      const editLink = plumbingRow.getByRole("link", { name: "Edit" });
      await expect(editLink).toHaveAttribute(
        "href",
        "/operator/categories/plumbing",
      );
      // #338：Edit 链接可点区域至少 44px（min-h-11）。
      await expect(editLink).toHaveCSS("min-height", "44px");

      // 进编辑页：初始值是预置的 NZ$80.00。
      await editLink.click();
      await expect(page).toHaveURL(/\/operator\/categories\/plumbing$/);
      const callOutFee = page.getByLabel("Call-out Fee");
      await expect(callOutFee).toHaveValue("80.00");

      // 改成 90 保存：跳回列表，Plumbing 行显示 NZ$90.00。
      await callOutFee.fill("90");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(page).toHaveURL(/\/operator\/categories$/);
      await expect(
        plumbingRow.getByRole("cell", { name: "NZ$90.00", exact: true }),
      ).toBeVisible();

      // 再进编辑页填负数：留在编辑页，字段下报错，输入框回填 -5。
      await plumbingRow.getByRole("link", { name: "Edit" }).click();
      await expect(page).toHaveURL(/\/operator\/categories\/plumbing$/);
      await expect(callOutFee).toHaveValue("90.00");
      await callOutFee.fill("-5");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(page.getByText("Enter a valid value.")).toBeVisible();
      await expect(page).toHaveURL(/\/operator\/categories\/plumbing$/);
      await expect(callOutFee).toHaveValue("-5");

      // 回列表：没有写库，Plumbing 仍是 NZ$90.00。
      await page.goto("/operator/categories");
      await expect(
        plumbingRow.getByRole("cell", { name: "NZ$90.00", exact: true }),
      ).toBeVisible();

      // #719（票面 Browser check）：接单所需 Credential 下拉。进编辑页：
      // 预选预置的 Licensed Plumber（plumbing → plumber）。
      await plumbingRow.getByRole("link", { name: "Edit" }).click();
      await expect(page).toHaveURL(/\/operator\/categories\/plumbing$/);
      const requiredCredential = page.getByLabel("Required credential");
      await expect(requiredCredential).toHaveValue("plumber");

      // 改成 Not required 保存：跳回列表；再进编辑页选中 Not required。
      await requiredCredential.selectOption("");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(page).toHaveURL(/\/operator\/categories$/);
      await plumbingRow.getByRole("link", { name: "Edit" }).click();
      await expect(page).toHaveURL(/\/operator\/categories\/plumbing$/);
      await expect(requiredCredential).toHaveValue("");

      // 改回 Licensed Plumber 保存：再进编辑页选中 plumber（finally 的
      // saveCategory(plumbing) 也会恢复这个预置值）。
      await requiredCredential.selectOption("plumber");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(page).toHaveURL(/\/operator\/categories$/);
      await plumbingRow.getByRole("link", { name: "Edit" }).click();
      await expect(page).toHaveURL(/\/operator\/categories\/plumbing$/);
      await expect(requiredCredential).toHaveValue("plumber");

      // #2545（票面 Browser check）：No-show 宽限分钟数。初始显示 30；
      // 改成 45 保存跳回列表，再进编辑页显示 45、仓储读回 45；填 -5
      // 保存留在编辑页、字段报错，重进编辑页仍是 45。
      const grace = page.getByLabel("No-show grace (minutes)");
      await expect(grace).toHaveValue("30");
      // #2666：字段下有 help 说明，写明含义和 0–240 的范围。
      await expect(
        page.getByText("Allowed range: 0 to 240 minutes."),
      ).toBeVisible();
      await grace.fill("45");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(page).toHaveURL(/\/operator\/categories$/);
      await plumbingRow.getByRole("link", { name: "Edit" }).click();
      await expect(page).toHaveURL(/\/operator\/categories\/plumbing$/);
      await expect(grace).toHaveValue("45");
      expect((await repo.getCategory("plumbing"))?.noShowGraceMinutes).toBe(45);

      await grace.fill("-5");
      await page.getByRole("button", { name: "Save changes" }).click();
      // #2666：宽限字段的报错写明 0–240 的范围，不再是通用文案。
      await expect(
        page.getByText("Enter a whole number from 0 to 240."),
      ).toBeVisible();
      await expect(page).toHaveURL(/\/operator\/categories\/plumbing$/);
      await expect(grace).toHaveAttribute("aria-invalid", "true");
      await page.goto("/operator/categories/plumbing");
      await expect(grace).toHaveValue("45");
      expect((await repo.getCategory("plumbing"))?.noShowGraceMinutes).toBe(45);
    } finally {
      await repo.saveCategory(plumbingPreset);
    }
  });

  // #2935（票面 Browser check，ADR 0033 第 7 条）：Category 编辑页的
  // Service Fee 只许财务改。普通运营 operator-2 打开跟随全局的 Carpet
  // cleaning：只读「Follows global rate: 5% + NZ$0.00」、区块里没有费率
  // 输入框；#3045 起往表单里塞任何一个费率字段提交一律 403、不写库，不带
  // 费率字段正常提交 302 照常保存（服务端拦截，不只靠前端隐藏）。
  // 财务（现建的专用号）看到单选、默认「跟随全局」且没有输入框；选「自
  // 定义」填 31 被挡在字段上不写库，填 6 / 0 保存读回单独设置 600/0；改回
  // 「跟随全局」保存读回跟随全局。支付手续费（#3045）：跟随全局 → 自定义
  // 3 / 0.50 → 关闭，各自读回，平台服务费不受影响；普通运营看关闭的只读
  // 文案；最后改回跟随全局。开场与 finally 都把 Carpet cleaning
  // 恢复成预置值（跟随全局），不把改动漏给后面的步骤。
  const carpetCleaningPreset = {
    ...carpetCleaning,
    noShowGraceMinutes: DEFAULT_NO_SHOW_GRACE_MINUTES,
  };
  test("Operator 编辑 Category 费率：普通运营只读且带费率字段 403，财务可设 Service Fee 与支付手续费（#2935 / #3045）", async ({
    browser,
  }) => {
    const page = operatorPage!;
    await repo.saveCategory(carpetCleaningPreset);
    await repo.createUser({
      phone: FEE_FINANCE_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });
    const financeContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const editUrl = "/operator/categories/carpet-cleaning";
      await page.goto(editUrl);
      if (page.url().includes("/login")) {
        await login(page, "+64210000005", editUrl);
      }

      // 1. 普通运营：只读跟随全局的当前全局费率，没有费率输入框与单选。
      await expect(
        page.getByText("Follows global rate: 5% + NZ$0.00", { exact: true }),
      ).toBeVisible();
      await expect(page.locator('input[name="feePercent"]')).toHaveCount(0);
      await expect(page.locator('input[name="feeFixed"]')).toHaveCount(0);
      await expect(page.locator('input[name="feeMode"]')).toHaveCount(0);

      // 支付手续费（#3045）：跟随全局时只读「Follows global: 2.7% + NZ$0.30」，
      // 没有支付手续费输入框与单选。
      await expect(
        page.getByText("Follows global: 2.7% + NZ$0.30", { exact: true }),
      ).toBeVisible();
      await expect(page.locator('input[name^="paymentFee"]')).toHaveCount(0);

      // 非财务带任何费率字段一律 403、什么都不写（#3045 收紧 #2935 的
      // 「忽略费率字段照存」）：用当前表单原样加一个费率键、同时改质保
      // 天数 POST，6 个费率键逐个试；再不带费率键正常提交，302 照常保存。
      const generalPost = (extra: Record<string, string>) =>
        page.evaluate(async (extra) => {
          const form = document
            .querySelector('input[name="warrantyDays"]')
            ?.closest("form");
          if (!form) throw new Error("找不到编辑表单");
          const body = new FormData(form);
          body.set("warrantyDays", "7");
          for (const [name, value] of Object.entries(extra)) {
            body.set(name, value);
          }
          const response = await fetch(location.pathname, {
            method: "POST",
            body,
            redirect: "manual",
          });
          return response.type === "opaqueredirect" ? 302 : response.status;
        }, extra);
      const beforeForbidden = await repo.getCategory("carpet-cleaning");
      const feeFields: Record<string, string>[] = [
        { feeMode: "custom" },
        { feePercent: "9" },
        { feeFixed: "1.00" },
        { paymentFeeMode: "off" },
        { paymentFeePercent: "3" },
        { paymentFeeFixed: "0.50" },
      ];
      for (const extra of feeFields) {
        expect(await generalPost(extra)).toBe(403);
      }
      expect(await repo.getCategory("carpet-cleaning")).toEqual(
        beforeForbidden,
      );
      expect(await generalPost({})).toBe(302);
      const afterGeneral = await repo.getCategory("carpet-cleaning");
      expect(afterGeneral?.warrantyDays).toBe(7);
      expect(afterGeneral?.feeFollowsGlobal).toBe(true);
      expect(afterGeneral?.serviceFeeRate).toEqual(
        carpetCleaning.serviceFeeRate,
      );
      expect(afterGeneral?.paymentFeeMode).toBeUndefined();

      // 2. 财务：单选默认「跟随全局」，不显示费率输入框。
      const finance = await financeContext.newPage();
      await login(finance, FEE_FINANCE_OPERATOR_PHONE, editUrl);
      // #3045 起支付手续费区块也有一个「Follow global rate」单选，按
      // name / value 取 Service Fee 这一组。
      const followGlobal = finance.locator(
        'input[name="feeMode"][value="global"]',
      );
      const feeCustom = finance.locator(
        'input[name="feeMode"][value="custom"]',
      );
      await expect(followGlobal).toBeChecked();
      await expect(feeCustom).not.toBeChecked();
      await expect(finance.locator('input[name="feePercent"]')).toHaveCount(0);
      await expect(finance.locator('input[name="feeFixed"]')).toHaveCount(0);
      await expect(
        finance.getByText("Current global rate: 5% + NZ$0.00", { exact: true }),
      ).toBeVisible();
      // #3308 票面 Browser check：平台服务费与支付手续费两组的自定义选项
      // 同叫「Custom」，页面上没有「Set separately」。
      const customRadios = finance.getByRole("radio", {
        name: "Custom",
        exact: true,
      });
      await expect(customRadios).toHaveCount(2);
      await expect(customRadios.nth(0)).toHaveAttribute("name", "feeMode");
      await expect(customRadios.nth(1)).toHaveAttribute(
        "name",
        "paymentFeeMode",
      );
      await expect(finance.getByText("Set separately")).toHaveCount(0);

      // 选「自定义」填 31%：留在编辑页、比例字段报错，不写库。
      await feeCustom.check();
      const feePercent = finance.getByLabel("Service Fee (%)");
      const feeFixed = finance.getByLabel("Service Fee (fixed)");
      await feePercent.fill("31");
      await feeFixed.fill("0");
      await finance.getByRole("button", { name: "Save changes" }).click();
      await expect(feePercent).toHaveAttribute("aria-invalid", "true");
      await expect(finance).toHaveURL(new RegExp(`${editUrl}$`));
      expect((await repo.getCategory("carpet-cleaning"))?.feeFollowsGlobal).toBe(
        true,
      );
      // #3809（FEE-016）：超上限的报错写明上限，经 aria-describedby 关联。
      await expect(feePercent).toHaveAccessibleDescription(
        /The percentage can be at most 30%\./,
      );
      // 比例改回合法、固定额填 11：固定额下报写明 NZ$10 的上限，比例不再标
      // 无效，仍不写库。
      await feePercent.fill("5");
      await feeFixed.fill("11");
      await finance.getByRole("button", { name: "Save changes" }).click();
      await expect(feeFixed).toHaveAttribute("aria-invalid", "true");
      await expect(feeFixed).toHaveAccessibleDescription(
        /The fixed amount can be at most NZ\$10\./,
      );
      await expect(feePercent).not.toHaveAttribute("aria-invalid", "true");
      await expect(finance).toHaveURL(new RegExp(`${editUrl}$`));
      expect((await repo.getCategory("carpet-cleaning"))?.feeFollowsGlobal).toBe(
        true,
      );
      await feeFixed.fill("0");

      // 3. 改填 6 / 0 保存：读回单独设置 600/0，重进页面选中「自定义」、
      //    比例 6、固定额 0.00。
      await feePercent.fill("6");
      await finance.getByRole("button", { name: "Save changes" }).click();
      await expect(finance).toHaveURL(/\/operator\/categories$/);
      const custom = await repo.getCategory("carpet-cleaning");
      expect(custom?.feeFollowsGlobal).not.toBe(true);
      expect(custom?.serviceFeeRate).toEqual({ bps: 600, fixed: 0 });
      await finance.goto(editUrl);
      await expect(feeCustom).toBeChecked();
      await expect(feePercent).toHaveValue("6");
      await expect(feeFixed).toHaveValue("0.00");

      // 4. 改回「跟随全局」保存：读回跟随全局，重进页面选中「跟随全局」。
      await followGlobal.check();
      await expect(finance.locator('input[name="feePercent"]')).toHaveCount(0);
      await finance.getByRole("button", { name: "Save changes" }).click();
      await expect(finance).toHaveURL(/\/operator\/categories$/);
      expect((await repo.getCategory("carpet-cleaning"))?.feeFollowsGlobal).toBe(
        true,
      );
      await finance.goto(editUrl);
      await expect(followGlobal).toBeChecked();

      // 5. 支付手续费（#3045 票面 Browser check）：单选停在「跟随全局」、
      //    旁边显示当前全局 2.7% + NZ$0.30；两个区块的单选按 name 分组。
      const paymentFeeGlobal = finance.locator(
        'input[name="paymentFeeMode"][value="global"]',
      );
      // #3308 起编辑页两个区块的选项文字都叫「Custom」，按 name / value
      // 取支付手续费这一组。
      const paymentFeeCustom = finance.locator(
        'input[name="paymentFeeMode"][value="custom"]',
      );
      const paymentFeeOff = finance.getByRole("radio", {
        name: "Not charged (covered by the platform)",
      });
      await expect(paymentFeeGlobal).toBeChecked();
      await expect(
        finance.getByText("Current global rate: 2.7% + NZ$0.30", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(finance.locator('input[name^="paymentFee"]:not([type="radio"])')).toHaveCount(0);

      // 选「自定义」填 3 / 0.50 保存：重进后停在自定义、输入框 3 和 0.50。
      await paymentFeeCustom.check();
      const paymentFeePercent = finance.getByLabel("Payment Fee (%)", { exact: true });
      const paymentFeeFixed = finance.getByLabel("Payment Fee (fixed)", { exact: true });
      await paymentFeePercent.fill("3");
      await paymentFeeFixed.fill("0.50");
      await finance.getByRole("button", { name: "Save changes" }).click();
      await expect(finance).toHaveURL(/\/operator\/categories$/);
      const paymentCustom = await repo.getCategory("carpet-cleaning");
      expect(paymentCustom?.paymentFeeMode).toBe("custom");
      expect(paymentCustom?.paymentFeeRate).toEqual({ bps: 300, fixed: 50 });
      expect(paymentCustom?.feeFollowsGlobal).toBe(true);
      await finance.goto(editUrl);
      await expect(paymentFeeCustom).toBeChecked();
      await expect(paymentFeePercent).toHaveValue("3");
      await expect(paymentFeeFixed).toHaveValue("0.50");

      // 改选「关闭」保存：重进后停在关闭、没有输入框，平台服务费仍跟随全局。
      await paymentFeeOff.check();
      await expect(paymentFeePercent).toHaveCount(0);
      await finance.getByRole("button", { name: "Save changes" }).click();
      await expect(finance).toHaveURL(/\/operator\/categories$/);
      expect((await repo.getCategory("carpet-cleaning"))?.paymentFeeMode).toBe(
        "off",
      );
      await finance.goto(editUrl);
      await expect(paymentFeeOff).toBeChecked();
      await expect(followGlobal).toBeChecked();
      // #3724：修改记录里支付手续费的 off 用长叫法，和单选项、只读项同一
      // 文案（服务费的 off 才用短叫法「Not charged」）。
      const feeHistory = finance
        .getByRole("table")
        .filter({ has: finance.getByRole("columnheader", { name: "Old → new" }) });
      const paymentFeeOffRow = feeHistory
        .getByRole("row")
        .filter({ has: finance.getByRole("cell", { name: "Payment Fee", exact: true }) })
        .filter({
          has: finance.getByRole("cell", {
            name: /→ Not charged \(covered by the platform\)$/,
          }),
        });
      await expect(paymentFeeOffRow).toHaveCount(1);
      await expect(
        finance.getByText("Current global rate: 5% + NZ$0.00", { exact: true }),
      ).toBeVisible();

      // 6. 普通运营看关闭：只读文字恰好是「Not charged (covered by the
      //    platform)」，不带费率；没有支付手续费输入框。
      await page.goto(editUrl);
      const paymentFeeLabel = page.getByText("Payment Fee", { exact: true });
      await expect(paymentFeeLabel).toHaveCount(1);
      await expect(
        paymentFeeLabel
          .locator("xpath=..")
          .getByText("Not charged (covered by the platform)", { exact: true }),
      ).toBeVisible();
      await expect(paymentFeeLabel.locator("xpath=..")).not.toContainText(
        "0% + NZ$0.00",
      );
      await expect(page.locator('input[name^="paymentFee"]')).toHaveCount(0);

      // 7. 财务改回「跟随全局」：库里不再带 paymentFeeMode 键。
      await finance.goto(editUrl);
      await paymentFeeGlobal.check();
      await finance.getByRole("button", { name: "Save changes" }).click();
      await expect(finance).toHaveURL(/\/operator\/categories$/);
      expect(
        (await repo.getCategory("carpet-cleaning"))?.paymentFeeMode,
      ).toBeUndefined();
    } finally {
      await financeContext.close();
      await repo.saveCategory(carpetCleaningPreset);
    }
  });

  // #1171（zh-CN 术语统一 4/5）：Operator 侧栏的「争议」清出字典。
  // 「Dispute」入口自 #1292 起也在真实侧栏（common.nav.operator.disputes
  // 的 zh-CN 值仍是 "Dispute"），这里断言 zh-CN 侧栏照常渲染、
  // 不再有「争议」；单跑（-g 过滤）时上一步的登录被跳过，落在 /login 才
  // 补登录。断言完切回英文，不把语言偏好漏给后面的步骤（同 #362 的写法）。
  test("Operator 侧栏 zh-CN：导航照常渲染，不再有「争议」（#1171）", async () => {
    const page = operatorPage!;
    await page.goto("/operator/categories");
    if (page.url().includes("/login")) {
      await login(page, "+64210000005", "/operator/categories");
    }
    await switchLang(page, "zh-CN", "/operator/categories");
    const nav = page.getByRole("navigation", { name: "运营主导航" });
    // 正向锚点（#1101）：先断言导航里的 zh 项目存在，再做否定断言。
    await expect(nav.getByRole("link", { name: "Credential 审核" })).toHaveCount(1);
    // #1545：general 档的侧栏同样有质保入口（zh-CN 文案「质保」）。
    await expect(
      nav.getByRole("link", { name: "质保", exact: true }),
    ).toHaveCount(1);
    await expect(nav).not.toContainText("争议");
    await switchLang(page, "en", "/operator/categories");
    await expect(
      page.getByRole("navigation", { name: "Operator main navigation" }),
    ).toHaveCount(1);
  });

  // #3046：Category 列表在 Service Fee 后加「Payment Fee」列，显示实际生效
  // 的支付手续费。主链路不改任何 Category 的支付手续费覆盖，Locksmith 跟随
  // 全局 2.7% + NZ$0.30；表头顺序与中英文格内文案都断言。单跑时落在
  // /login 才补登录；断言完切回英文，不把语言偏好漏给后面的步骤。
  test("Category 列表：Payment Fee 列显示实际生效的支付手续费，中英文（#3046）", async () => {
    const page = operatorPage!;
    await page.goto("/operator/categories");
    if (page.url().includes("/login")) {
      await login(page, "+64210000005", "/operator/categories");
    }
    const headers = page.locator("thead th");
    await expect(headers.filter({ hasText: "Payment Fee" })).toHaveCount(1);
    const headerTexts = await headers.allTextContents();
    expect(headerTexts.indexOf("Payment Fee")).toBe(
      headerTexts.indexOf("Service Fee") + 1,
    );
    const row = page.locator("tbody tr").filter({ hasText: "Locksmith" });
    await expect(row).toHaveCount(1);
    // #3383 起单元格里只显示短文案「Global · …」，完整整句在 title。
    await expect(row).toContainText("Global · 2.7% + NZ$0.30");
    await expect(
      row.getByTitle("Follows global (currently 2.7% + NZ$0.30)"),
    ).toHaveCount(1);
    await switchLang(page, "zh-CN", "/operator/categories");
    await expect(
      page.locator("thead th").filter({ hasText: "支付手续费" }),
    ).toHaveCount(1);
    const zhRow = page.locator("tbody tr").filter({ hasText: "开锁 / 换锁" });
    await expect(zhRow).toHaveCount(1);
    await expect(zhRow).toContainText("全局 · 2.7% + NZ$0.30");
    await expect(
      zhRow.getByTitle("跟随全局（当前 2.7% + NZ$0.30）"),
    ).toHaveCount(1);
    await switchLang(page, "en", "/operator/categories");
    await expect(page.locator("thead th").filter({ hasText: "Payment Fee" })).toHaveCount(1);
  });

  // #2949：zh-CN 下 Credential 保留英文（app/i18n/terms.ts），不再译成
  //「资质」。operator-2 沿用上一步的会话（单跑时落在 /login 才补登录），点
  // 侧栏「Credential 审核」进审核队列，<h1> 与页标题都是新文案、页面上没
  // 有「资质」；断言完切回英文，不把语言偏好漏给后面的步骤。
  test("Credential 审核页 zh-CN：导航进入后标题是「Credential 审核」，没有「资质」（#2949）", async () => {
    const page = operatorPage!;
    await page.goto("/operator/categories");
    if (page.url().includes("/login")) {
      await login(page, "+64210000005", "/operator/categories");
    }
    await switchLang(page, "zh-CN", "/operator/categories");
    const nav = page.getByRole("navigation", { name: "运营主导航" });
    await expect(nav.getByRole("link", { name: "Credential 审核" })).toHaveCount(1);
    await expect(nav).not.toContainText("资质");
    await nav.getByRole("link", { name: "Credential 审核" }).click();
    await expect(page).toHaveURL(/\/operator\/credentials$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Credential 审核" }),
    ).toBeVisible();
    await expect(page).toHaveTitle("Credential 审核 · Worko");
    await expect(
      page.getByRole("link", { name: "Credential 类型" }),
    ).toHaveAttribute("href", "/operator/credential-types");
    await expect(page.locator("body")).not.toContainText("资质");
    await switchLang(page, "en", "/operator/categories");
    await expect(
      page.getByRole("navigation", { name: "Operator main navigation" }),
    ).toHaveCount(1);
  });

  // #1316：Operator 不是 Requester，Organization 管理员的付款方式页同样 403
  //（页面与 .data）。operator-2 的会话沿用上一步（整场只登录一次）；单跑
  //（-g 过滤）时上一步的登录被跳过，落在 /login 才补登录。
  test("付款方式页：Operator 访问 403（#1316）", async () => {
    const page = operatorPage!;
    const path = await demoOrganizationPaymentMethodPath();
    await page.goto("/operator/categories");
    if (page.url().includes("/login")) {
      await login(page, "+64210000005", "/operator/categories");
    }
    await expectPaymentMethodPageForbidden(page, path);
  });

  // #2177：Operator 打开「我的 Organization」列表页与 .data 都是 403。
  // operator-2 沿用上一步的会话；单跑时落在 /login 才补登录。
  test("我的 Organization：Operator 访问页面与 .data 都是 403（#2177）", async () => {
    const page = operatorPage!;
    await page.goto("/operator/categories");
    if (page.url().includes("/login")) {
      await login(page, "+64210000005", "/operator/categories");
    }
    await expectPaymentMethodPageForbidden(page, "/requester/organizations");
    // #2178：注册页同样 403（页面与 .data）。
    await expectPaymentMethodPageForbidden(
      page,
      "/requester/organizations/new",
    );
  });

  // #2013（票面 Browser check）：Operator「Worker」只读列表。operator-2
  //（general）沿用上面的会话；单跑时落在 /login 才补登录。断言 Worker 2
  // 一行存在且唯一、状态未被 Ban，页面不下发手机号（ADR 0013）。
  test("Worker 列表：operator-2（general）看到 Worker 2 未被 Ban，不下发手机号（#2013）", async () => {
    const page = operatorPage!;
    const response = await page.goto("/operator/workers");
    if (page.url().includes("/login")) {
      await login(page, "+64210000005", "/operator/workers");
    } else {
      expect(response?.status()).toBe(200);
    }
    await expect(page.getByRole("heading", { name: "Workers", level: 1 })).toBeVisible();
    const row = page.getByRole("row", { name: /^Worker 2\b/ });
    await expect(row).toHaveCount(1);
    await expect(row.getByRole("cell").nth(1)).toHaveText("Not banned");
    const html = await page.content();
    expect(html).not.toContain(WORKER2_PHONE);
    expect(html).not.toContain(WORKER2_PHONE.replace("+64", "0"));
  });

  // #2014（票面 Browser check）：Worker 列表页行内下 Ban / 解除。票面写的
  // 是「Worker 2」行，但共享种子账号不能 Ban（后面步骤还要它 Grab），这里
  // 现建一个专用 Worker，在它那一行走同样四步：理由 + 后天下 Ban → 已被
  // Ban、到期日是后天；理由留空解除 → 理由错误、仍被 Ban；填理由解除 →
  // 未被 Ban、到期日「—」；到期日选今天 → 到期日错误、仍未被 Ban、不写入。
  // operator-2 沿用上面的会话；单跑时落在 /login 才补登录。
  test("Worker 列表：operator-2 行内下 Ban / 解除，空理由与今天到期被拒（#2014）", async () => {
    const page = operatorPage!;
    const banWorker = await repo.createUser({
      phone: "+64210002014",
      role: "worker",
      displayName: "Ban Target 2014",
    });
    const [y, m, d] = localDayKey(new Date()).split("-").map(Number);
    const todayNz = localDayKey(new Date());
    // 到期日取 NZ 后天、不取明天（#2299）：取值和提交之间跨过 NZ 午夜
    // 时，「明天」变成今天，服务端按「必须晚于今天」挡成 400
    const tomorrowNz = new Date(Date.UTC(y!, m! - 1, d! + 2))
      .toISOString()
      .slice(0, 10);

    await page.goto("/operator/workers");
    if (page.url().includes("/login")) {
      await login(page, "+64210000005", "/operator/workers");
    }
    const row = page.getByRole("row", { name: /^Ban Target 2014\b/ });
    await expect(row).toHaveCount(1);
    await expect(row.getByRole("cell").nth(1)).toHaveText("Not banned");
    await expect(row.getByText("The worker will see this reason.")).toBeVisible();

    // 1. 理由 + 后天下 Ban。
    await row.getByLabel("Reason").fill("测试 Ban");
    await row.getByLabel("Expiry date (optional)").fill(tomorrowNz);
    await row.getByRole("button", { name: "Ban", exact: true }).click();
    await expect(row.getByRole("cell").nth(1)).toHaveText("Banned");
    await expect(row.getByRole("cell").nth(2)).toHaveText(tomorrowNz);
    const afterBan = await repo.listWorkerBanEvents(banWorker.id);
    expect(afterBan).toHaveLength(1);
    expect(afterBan[0]).toMatchObject({
      action: "ban",
      operatorId: "operator-2",
      reason: "测试 Ban",
    });

    // 2. 理由留空解除：理由错误，仍被 Ban，不写入。
    await row.getByLabel("Reason").fill("");
    await row.getByRole("button", { name: "Unban", exact: true }).click();
    await expect(
      row.getByText(
        "The reason is invalid. Enter text that is not empty and contains no control characters.",
      ),
    ).toBeVisible();
    await expect(row.getByRole("cell").nth(1)).toHaveText("Banned");
    expect(await repo.listWorkerBanEvents(banWorker.id)).toHaveLength(1);

    // 3. 填理由解除。
    await row.getByLabel("Reason").fill("解除测试");
    await row.getByRole("button", { name: "Unban", exact: true }).click();
    await expect(row.getByRole("cell").nth(1)).toHaveText("Not banned");
    await expect(row.getByRole("cell").nth(2)).toHaveText("—");
    const afterUnban = await repo.listWorkerBanEvents(banWorker.id);
    expect(afterUnban).toHaveLength(2);
    expect(afterUnban[1]).toMatchObject({
      action: "unban",
      operatorId: "operator-2",
      reason: "解除测试",
    });

    // 4. 到期日选今天：到期日错误，仍未被 Ban，不写入。
    await row.getByLabel("Reason").fill("到期日测试");
    await row.getByLabel("Expiry date (optional)").fill(todayNz);
    await row.getByRole("button", { name: "Ban", exact: true }).click();
    await expect(
      row.getByText(
        "The expiry date is invalid. Enter a date after today in NZ time, or leave it empty.",
      ),
    ).toBeVisible();
    await expect(row.getByRole("cell").nth(1)).toHaveText("Not banned");
    expect(await repo.listWorkerBanEvents(banWorker.id)).toHaveLength(2);
  });

  // #2015（票面 Browser check）：Ban 历史详情页。票面写的是「Worker 2」，
  // 但共享种子账号不能 Ban，这里沿用上一步的专用 Worker（Ban Target
  // 2014）：它已有「测试 Ban（后天到期）→ 解除测试」两条事件（第 4 步
  // 今天到期被拒、没写入）。从列表点 Worker 名进详情页：地址是
  // /operator/workers/<id>，两行按时间顺序，操作人是 operator-2 的姓名，
  // 解除行到期列不适用显示「—」；页面不下发手机号。不存在的 id 得 404。
  test("Ban 历史详情：operator-2 从列表点 Worker 名进详情，按顺序看到下 Ban 与解除，不存在的 id 404（#2015）", async () => {
    const page = operatorPage!;
    const banWorker = await repo.getUserByPhone("+64210002014");
    expect(banWorker).toBeDefined();
    const [y, m, d] = localDayKey(new Date()).split("-").map(Number);
    // 到期日取 NZ 后天、不取明天（#2299）：取值和提交之间跨过 NZ 午夜
    // 时，「明天」变成今天，服务端按「必须晚于今天」挡成 400
    const tomorrowNz = new Date(Date.UTC(y!, m! - 1, d! + 2))
      .toISOString()
      .slice(0, 10);

    await page.goto("/operator/workers");
    if (page.url().includes("/login")) {
      await login(page, "+64210000005", "/operator/workers");
    }
    await page
      .getByRole("row", { name: /^Ban Target 2014\b/ })
      .getByRole("link", { name: "Ban Target 2014" })
      .click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/workers/${banWorker!.id}$`),
    );
    // #2699：h1 是 Worker 名字，「Ban history」降为 h2 区块标题。
    await expect(
      page.getByRole("heading", { name: "Ban Target 2014", level: 1 }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Ban history", level: 2 }),
    ).toBeVisible();
    await expect(page.getByText("Ban Target 2014", { exact: true })).toBeVisible();

    // #2820 起页面上还有 Reliability 明细表：只数 Ban 历史区块里的行。
    const rows = page
      .locator("div")
      .filter({ has: page.getByRole("heading", { name: "Ban history", level: 2 }) })
      .filter({ has: page.getByRole("table") })
      .last()
      .locator("tbody tr");
    await expect(rows).toHaveCount(2);
    const first = rows.nth(0).getByRole("cell");
    await expect(first.nth(0)).toHaveText("Ban");
    await expect(first.nth(1)).toHaveText("Operator 2");
    await expect(first.nth(3)).toHaveText("测试 Ban");
    await expect(first.nth(4)).toHaveText(tomorrowNz);
    const second = rows.nth(1).getByRole("cell");
    await expect(second.nth(0)).toHaveText("Unban");
    await expect(second.nth(1)).toHaveText("Operator 2");
    await expect(second.nth(3)).toHaveText("解除测试");
    await expect(second.nth(4)).toHaveText("—");
    const html = await page.content();
    expect(html).not.toContain("+64210002014");
    expect(html).not.toContain("0210002014");

    const notFound = await page.goto("/operator/workers/no-such-id");
    expect(notFound?.status()).toBe(404);
    await expect(
      page.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
  });

  // #604（票面 Browser check）：Operator 配置 Tier 规则。operator-2 在上一
  // 步已登录（发码 60 秒限频，整场只登录一次），这里直接复用会话。
  // run.ts 起场会把 newcomer 并发上限放宽到 10（#482 决定 A：主链路里
  // worker-1 同时进行中的单最多 5 张，默认 3 会中途撞 concurrencyLimit），
  // 所以开场看到的是 10 不是默认 3；收场把开场读到的规则原样写回去——
  // 写回默认 3 会挡住后面步骤的抢单，撤掉放宽由 run.ts 的 cleanup 做：
  // 复用库写回起场放宽前的快照（库里可能有自定义规则，不一定是默认），
  // 临时库直接 DROP，不用恢复。
  test("Operator 配置 Tier 规则：改完成单数保存生效、并发上限 0 被挡（#604）", async () => {
    const page = operatorPage!;
    const initialRules = await repo.listTierRules();
    try {
      // #485：Category 配置页页头有「Tier rules」入口；点进去 URL 是
      // /operator/tiers，顶部导航高亮 config（en 文案 "Settings"，非
      // payouts 路径即 config）。只读不改，不影响后面的保存步骤。
      await page.goto("/operator/categories");
      await page.getByRole("link", { name: "Tier rules" }).click();
      await expect(page).toHaveURL(/\/operator\/tiers$/);
      await expect(
        page
          .getByRole("navigation", { name: "Operator main navigation" })
          .getByRole("link", { name: "Settings" }),
      ).toHaveAttribute("aria-current", "page");

      // 开场：四行档位；newcomer 并发上限是 run.ts 放宽后的 10，skilled
      // 最少完成单数是默认 10。
      await page.goto("/operator/tiers");
      const newcomerMax = page.getByLabel(
        "Newcomer — Max. concurrent Assignments",
      );
      await expect(newcomerMax).toHaveValue("10");
      const skilledMin = page.getByLabel("Skilled — Min. completed Jobs");
      await expect(skilledMin).toHaveValue("10");
      await expect(
        page.getByRole("row", { name: /Certified/ }),
      ).toBeVisible();

      // skilled 最少完成单数改 12 保存：回本页无报错，输入框是 12，
      // 刷新（重新走 loader 现读）后仍是 12。
      await skilledMin.fill("12");
      // 等保存的 POST 返回再往下：点击后 URL、输入框、无报错三条断言在
      // 提交前就已成立，紧接的 page.goto 会打断还在路上的保存（CI 上
      // 读回 10，见 PR #702）。
      await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().method() === "POST" &&
            new URL(res.url()).pathname.startsWith("/operator/tiers"),
        ),
        page.getByRole("button", { name: "Save changes" }).click(),
      ]);
      await expect(page).toHaveURL(/\/operator\/tiers$/);
      await expect(skilledMin).toHaveValue("12");
      await expect(
        page.getByText("This value is outside the allowed range."),
      ).toHaveCount(0);
      await page.goto("/operator/tiers");
      await expect(skilledMin).toHaveValue("12");

      // newcomer 并发上限改 0：留在本页，字段下报错、输入框回填 0；
      // 刷新后仍是放宽值（没写库）。
      await newcomerMax.fill("0");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(
        page.getByText("This value is outside the allowed range."),
      ).toBeVisible();
      await expect(newcomerMax).toHaveValue("0");
      await page.goto("/operator/tiers");
      await expect(newcomerMax).toHaveValue("10");

      // #1159：newcomer 门槛字段（并发上限之外的三列）报专用文案，不再
      // 是 outOfRange 的「超出允许范围」。
      const newcomerMin = page.getByLabel("Newcomer — Min. completed Jobs");
      await newcomerMin.fill("5");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(
        page.getByText(
          "Newcomer is the fallback tier and cannot have requirements.",
        ),
      ).toBeVisible();
      await expect(
        page.getByText("This value is outside the allowed range."),
      ).toHaveCount(0);

      // 清回 0、勾 newcomer 的 Credential：仍只有这一条锁定错，skilled
      // 那一行不再连带报单调性错误。
      await newcomerMin.fill("0");
      await page.getByLabel("Newcomer — Credential required").check();
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(
        page.getByText(
          "Newcomer is the fallback tier and cannot have requirements.",
        ),
      ).toBeVisible();
      await expect(
        page.getByText(
          "A higher tier must not set a lower threshold than the tier below.",
        ),
      ).toHaveCount(0);
      await page.goto("/operator/tiers");
      await expect(newcomerMin).toHaveValue("0");
    } finally {
      // 恢复失败不能把 try 里原本的失败信息顶掉（测试本身的失败更该被
      // 看见），只记日志不抛；写回的仍是开场读到的 initialRules（不是
      // 默认值），写法同 e2e/run.ts 的 cleanup。
      try {
        await repo.saveTierRules(initialRules.map((rule) => ({ ...rule })));
      } catch (error) {
        console.error(`恢复 tier_rules 失败：${String(error)}`);
      }
    }
  });

  // #840（票面 Browser check）：运营导航加 Jobs 入口。operator-2 在上面
  // Tier 用例里已登录（发码 60 秒限频，整场只登录一次），复用会话；
  // finance 档「Jobs + Payouts 并存」由渲染测试覆盖
  // （app/routes/operator.render.test.tsx），这里不再多一次登录。
  test("Operator 导航：Jobs 入口两档都有、/operator/jobs 下高亮（#840）", async () => {
    const page = operatorPage!;
    const nav = page.getByRole("navigation", {
      name: "Operator main navigation",
    });
    // 导航项和页头标题同名（Jobs），断言限定在 navigation / heading 范围内。
    await page.goto("/operator/jobs");
    await expect(
      nav.getByRole("link", { name: "Jobs" }),
    ).toHaveAttribute("aria-current", "page");
    await expect(
      page.getByRole("heading", { level: 1, name: "Jobs" }),
    ).toBeVisible();

    // 点「Settings」到 /operator/categories：Settings 变当前项，Jobs 不再高亮。
    await nav.getByRole("link", { name: "Settings" }).click();
    await expect(page).toHaveURL(/\/operator\/categories$/);
    await expect(
      nav.getByRole("link", { name: "Settings" }),
    ).toHaveAttribute("aria-current", "page");
    await expect(
      nav.getByRole("link", { name: "Jobs" }),
    ).not.toHaveAttribute("aria-current", "page");
  });

  // #1059（票面 Browser check）：/operator/jobs 的表格/卡片切换点从 md 提到
  // xl（1280px）——1024 宽（有侧栏）表格放不下，改显卡片；1280 起恢复表格。
  // operator-2 复用上面的登录会话。表格和卡片各渲染一份同样的链接，断言
  // 按容器（table / ul）区分才不撞 strict mode。
  test("Operator Job 列表：1024 宽用卡片列表，1280 宽用表格（#1059）", async () => {
    const page = operatorPage!;
    const original = page.viewportSize();
    await page.setViewportSize({ width: 1024, height: 768 });
    try {
      // 主链路单此时已不在第 1 页（#3087 分页），打开它所在的那一页。
      await page.goto(await operatorJobsPageHrefOf(jobId));
      // 1024 宽：表格不显示，卡片列表里有这张单的标题链接。
      await expect(page.locator("table")).toBeHidden();
      await expect(
        page.locator(`ul a[href="/operator/jobs/${jobId}"]`),
      ).toBeVisible();

      // 1280 宽：表格显示、七个表头齐全，卡片列表不显示。
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(page.locator("table")).toBeVisible();
      for (const name of [
        "Title",
        "Category",
        "Location",
        "Time Window",
        "Job price",
        "Status",
        "Worker",
      ]) {
        await expect(
          page
            .locator("table")
            .getByRole("columnheader", { name, exact: true }),
        ).toBeVisible();
      }
      await expect(
        page.locator(`ul a[href="/operator/jobs/${jobId}"]`),
      ).toBeHidden();
    } finally {
      if (original) {
        await page.setViewportSize(original);
      }
    }
  });

  // #706（票面 Browser check）：运营后台 Job 详情页。operator-2 复用上面
  // 的登录会话（发码 60 秒限频，整场只登录一次）。夹具主链路单此时已被
  // worker-1 抢走、还没 Check-in：下单人电话是 requester-1 的，Worker
  // 区块有 worker-1 的电话、Tier、Assignment 状态（withdrawn 不算当前
  // Worker 的口径在 app/operator/job-detail.test.ts，这里只测页面呈现）。
  test("Operator Job 详情：列表点进详情，双方电话与当前 Worker，404（#706）", async () => {
    const page = operatorPage!;

    // 列表行标题链到详情（href 精确到这张单，避开同名行；列表在 PC 表格
    // 和手机卡片里各渲染一份链接，限定 table 才不撞 strict mode）。
    // 主链路单此时已不在第 1 页（#3087 分页），打开它所在的那一页。
    await page.goto(await operatorJobsPageHrefOf(jobId));
    await page.locator(`table a[href="/operator/jobs/${jobId}"]`).click();
    await expect(page).toHaveURL(`/operator/jobs/${jobId}`);

    // 需求描述原文 + 完整地址（street / suburb / city / postcode 拼一行）。
    await expect(
      page.getByText("Job published by the e2e main-flow fixture."),
    ).toBeVisible();
    await expect(
      page.getByText("1 Smoke Test Lane, Mount Wellington, Auckland 1060"),
    ).toBeVisible();

    // 下单人电话是 tel: 链接；Worker 区块按卡片标题圈定范围：worker-1
    // 电话、Tier、Assignment 状态（此时 Tier Newcomer、状态 Grabbed）。
    await expect(page.locator('a[href="tel:+64210000001"]')).toBeVisible();
    const workerCard = page.locator("div.bg-card", {
      has: page.getByRole("heading", { name: "Current worker" }),
    });
    await expect(
      workerCard.locator('a[href="tel:+64210000002"]'),
    ).toBeVisible();
    await expect(workerCard.getByText("Newcomer")).toBeVisible();
    await expect(workerCard.getByText("Grabbed")).toBeVisible();

    // #1031（票面 Browser check）：名字一栏。没写姓名时回落 userNameKey
    // 的种子文案；写上姓名后显示真实姓名（ADR 0013：姓名只对 Operator
    // 和本人可见，本页是唯一入口）。#1030 的 /account 还没合并，姓名由
    // 测试进程经 Repository 直写；收场清回 NULL（try/finally 兜住断言
    // 失败），后面的 payouts / credentials 用例仍断言「Worker 1」。
    const requesterCard = page.locator("div.bg-card", {
      has: page.getByRole("heading", { name: "Requester" }),
    });
    await expect(requesterCard.getByText("Requester 1")).toBeVisible();
    await expect(workerCard.getByText("Worker 1")).toBeVisible();
    await repo.updateUserDisplayName("requester-1", "Aroha Smith");
    await repo.updateUserDisplayName("worker-1", "Hemi Jones");
    try {
      await page.reload();
      await expect(requesterCard.getByText("Aroha Smith")).toBeVisible();
      await expect(workerCard.getByText("Hemi Jones")).toBeVisible();
    } finally {
      await repo.updateUserDisplayName("requester-1", null);
      await repo.updateUserDisplayName("worker-1", null);
    }

    // 不存在的 Job id：404 错误页（写法同 Requester 详情用例）。
    const missing = await page.goto("/operator/jobs/does-not-exist");
    expect(missing?.status()).toBe(404);
    await expect(
      page.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
  });

  // #3539（浏览器验收）：运营 Job 详情的 Assignment 改为只按本 Job 读
  //（listAssignmentsForJobs）。放弃后重抢的历史下，「Current worker」是
  // 重抢的 Worker、不是放弃的旧行；事件时间线里两次 Grab 与一次放弃都在
  //（放弃旧行仍被读出）。自带 Operator 与登录，不依赖前面用例的会话。
  test("Operator Job 详情：放弃后重抢，当前 Worker 是重抢者，时间线保留放弃旧行（#3539）", async ({
    browser,
  }) => {
    await repo.createUser({
      phone: "+64210035395",
      role: "operator",
      operatorPermission: "general",
    });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await context.newPage();
      const requester = await repo.createUser({
        phone: "+64210035390",
        role: "requester",
      });
      const first = await repo.createUser({
        phone: "+64210035391",
        role: "worker",
      });
      const second = await repo.createUser({
        phone: "+64210035392",
        role: "worker",
      });
      const job = await publishE2eJob(requester.id, "E2E 3539 abandon then regrab");
      const abandoned = await grab(first.id, job.id);
      await abandon(first.id, abandoned.id);
      await grab(second.id, job.id);

      await login(page, "+64210035395", `/operator/jobs/${job.id}`);
      const workerCard = page.locator("div.bg-card", {
        has: page.getByRole("heading", { name: "Current worker" }),
      });
      await expect(
        workerCard.locator('a[href="tel:+64210035392"]'),
      ).toBeVisible();
      await expect(
        workerCard.locator('a[href="tel:+64210035391"]'),
      ).toHaveCount(0);
      await expect(workerCard.getByText("Grabbed")).toBeVisible();
      const events = page.locator("div.bg-card", {
        has: page.getByRole("heading", { name: "Events" }),
      });
      await expect(events.getByRole("cell", { name: "Grab", exact: true })).toHaveCount(2);
      await expect(
        events.getByRole("cell", { name: "Abandoned", exact: true }),
      ).toHaveCount(1);
    } finally {
      await context.close();
    }
  });

  // #813（票面 Browser check）：Operator 外壳窄屏（< 1024px）侧栏默认
  // 收起，点顶栏 ☰ 以完整 240px 浮层展开，点遮罩或导航项后收起。
  // operator-2 在上面 Tier 用例里已登录（发码 60 秒限频，整场只登录一次），
  // 这里直接复用会话；不改任何配置，只切视口并在收场恢复原值。
  test("Operator 窄屏：侧栏默认隐藏，点 ☰ 展开浮层，点导航项或遮罩后收起（#813）", async () => {
    const page = operatorPage!;
    const original = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await page.goto("/operator/tiers");
      const nav = page.getByRole("navigation", {
        name: "Operator main navigation",
      });
      // 默认收起：侧栏不占位（max-lg:hidden）。
      await expect(nav).toBeHidden();

      // #814（票面 Browser check）：390 下页面本身不横向滚动，内容区
      // 占满屏宽。main 与 root.tsx 的外包层都是 overflow-y-auto，x 方向
      // 也被算成 auto，溢出只在这两层内部滚，document.scrollingElement
      // 查不出来，所以两层分别断言（返回 scrollWidth − clientWidth，溢出
      // 为正）；表格（约 700px：三个 w-36 输入格加勾选列）在 DataTable
      // 外层 overflow-auto 容器里自己横滚。
      const overflowOf = (locator: Locator) =>
        locator.evaluate((el) => el.scrollWidth - el.clientWidth);
      await expect
        .poll(() => overflowOf(page.locator("main")))
        .toBeLessThanOrEqual(0);
      const rootWrap = page.locator("body > div.flex.min-h-0");
      await expect.poll(() => overflowOf(rootWrap)).toBeLessThanOrEqual(0);
      const tableWrap = page.locator(
        "div.overflow-auto.rounded-control.border.border-border",
      );
      await expect.poll(() => overflowOf(tableWrap)).toBeGreaterThan(0);

      // 点窄屏 ☰（lg:hidden 那个；宽屏 ☰ 在 390px 下 display:none 不参与
      // 匹配）：浮层从左侧展开，完整 240px 带文字，后面有半透明遮罩。
      // ☰ 的 aria-label 随 mobileOpen 在 Expand / Collapse 文案间切换
      //（#813 起就是如此），所以按「已收起」状态的名字定义 locator，
      // 只在浮层收起后复用它（断言焦点回到 ☰、再次展开，#1057）。
      const expandButton = page.getByRole("button", { name: "Expand sidebar" });
      await expandButton.click();
      await expect(nav).toBeVisible();
      const box = await nav.boundingBox();
      expect(box).not.toBeNull();
      // 完整 240px（boundingBox 在 390px 视口下有 ±1px 的亚像素舍入，
      // 不用 toBeCloseTo(240, 0)；断言重点是没缩成 64px 图标条）。
      expect(box!.width).toBeGreaterThan(230);
      await expect(nav.getByRole("link", { name: "Settings" })).toBeVisible();
      const mask = page.locator("div.fixed.inset-0");
      await expect(mask).toBeVisible();

      // #1058：打开后焦点落在浮层里第一个导航项上（键盘用户不用 Tab
      // 走过整页才能到导航）；按 Esc 关闭后浮层隐藏，焦点还给 ☰。
      await expect(nav.getByRole("link").first()).toBeFocused();

      // #1150（拆 2/2）焦点陷阱：Shift+Tab 从第一个链接绕到最后一个，
      // Tab 回到第一个；连按 Tab 走完所有链接（每按一步焦点都不在 main
      // 里：列容器 inert + trap 手动处理首尾跳转，焦点不再漏到遮罩下面的
      // 内容或 root 里的语言切换器），走完回到第一个链接。
      const linkCount = await nav.getByRole("link").count();
      const focusedInMain = () =>
        page.evaluate(() => document.querySelectorAll("main :focus").length);
      await page.keyboard.press("Shift+Tab");
      await expect(nav.getByRole("link").last()).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(nav.getByRole("link").first()).toBeFocused();
      for (let step = 0; step < linkCount; step++) {
        await page.keyboard.press("Tab");
        await expect.poll(focusedInMain).toBe(0);
      }
      await expect(nav.getByRole("link").first()).toBeFocused();

      await page.keyboard.press("Escape");
      await expect(nav).toBeHidden();
      await expect(expandButton).toBeFocused();

      // 再展开，点遮罩：浮层收起。遮罩中心（x≈195）被 z-40 的侧栏浮层
      // 盖住，hit-target 检查过不去，点右侧未被盖住的区域（x=320）；
      // 关闭后焦点同样回到 ☰（#1058）。
      await expandButton.click();
      await expect(nav).toBeVisible();
      await mask.click({ position: { x: 320, y: 400 } });
      await expect(nav).toBeHidden();
      await expect(expandButton).toBeFocused();

      // 再展开，点导航项（Settings → /operator/categories）：跳到对应
      // 页面，浮层收起（整页导航后 mobileOpen 回到初值；整页跳转页面
      // 重载，不要求焦点回到 ☰，#1058）。
      await expandButton.click();
      await expect(nav).toBeVisible();
      await nav.getByRole("link", { name: "Settings" }).click();
      await expect(page).toHaveURL(/\/operator\/categories$/);
      await expect(nav).toBeHidden();
    } finally {
      // playwright.config.ts 只配了 Desktop Chrome：用完改回原视口，
      // 免得影响后面的用例。
      if (original) {
        await page.setViewportSize(original);
      }
    }
  });

  // #1150 护栏（拆 1/2）：1280 宽（lg 及以上）桌面布局不变——侧栏默认
  // 完整展开、窄屏 ☰ 不可见、遮罩不渲染；宽屏 ☰ 在 w-60 / w-16 间切换，
  // 焦点不被浮层逻辑抢走、主区域链接仍可聚焦。operator-2 复用上面的登录
  // 会话；Playwright 默认视口就是 1280，仍显式设置，避免以后改默认值后
  // 本用例失去意义。宽屏 ☰ 的可访问名称随折叠状态切换，用 /sidebar/ 匹配：
  // 1280 下窄屏 ☰（lg:hidden）不进可访问性树，任何时候都只匹配宽屏那一个。
  test("Operator 宽屏 1280：☰ 切换侧栏 w-60 / w-16，不出浮层和遮罩（#1150 护栏）", async () => {
    const page = operatorPage!;
    const original = page.viewportSize();
    await page.setViewportSize({ width: 1280, height: 800 });
    const desktopToggle = page.getByRole("button", { name: /sidebar/ });
    const mask = page.locator("div.fixed.inset-0");
    try {
      await page.goto("/operator/jobs");
      const nav = page.getByRole("navigation", {
        name: "Operator main navigation",
      });
      // 默认展开：侧栏完整 240px，宽屏 ☰ aria-expanded=true；窄屏 ☰
      // 在 1280 下不可见（0 匹配），遮罩只在 mobileOpen 时渲染。
      await expect(nav).toBeVisible();
      await expect(desktopToggle).toBeVisible();
      await expect(desktopToggle).toHaveAttribute("aria-expanded", "true");
      const box = await nav.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.width).toBeGreaterThan(230);
      await expect(
        page.getByRole("button", { name: "Expand sidebar" }),
      ).toHaveCount(0);
      await expect(mask).toHaveCount(0);

      // 焦点不被浮层逻辑抢走：焦点放在宽屏 ☰ 上再 Tab，先到同在顶栏右侧的
      // 「退出登录」（#1526，DOM 顺序在 ☰ 之后），再 Tab 进主区域第一个可聚焦
      // 元素（状态筛选的第一个链接），全程不被拉进侧栏导航。
      const firstFilterLink = page
        .getByRole("navigation", { name: "Filter by status" })
        .getByRole("link")
        .first();
      const signOut = page
        .locator("header")
        .getByRole("button", { name: "Sign out", exact: true });
      await desktopToggle.focus();
      await page.keyboard.press("Tab");
      await expect(signOut).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(firstFilterLink).toBeFocused();

      // 点宽屏 ☰：收成只剩图标（64px），aria-expanded 变 false，焦点留在
      // ☰ 上（原生点击行为），没有被浮层逻辑抢进导航；lg 下遮罩依然不渲染。
      await desktopToggle.click();
      await expect(desktopToggle).toHaveAttribute("aria-expanded", "false");
      await expect(desktopToggle).toBeFocused();
      const collapsed = await nav.boundingBox();
      expect(collapsed).not.toBeNull();
      expect(collapsed!.width).toBeLessThan(100);
      await expect(mask).toHaveCount(0);

      // 折叠后主区域链接仍可聚焦：焦点回 ☰ 再 Tab，经过顶栏「退出登录」后
      // 仍进主区域。
      await desktopToggle.focus();
      await page.keyboard.press("Tab");
      await expect(signOut).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(firstFilterLink).toBeFocused();

      // 再点宽屏 ☰：恢复展开（aria-expanded 变 true），宽度回到 240px，
      // 焦点仍在 ☰ 上，遮罩始终没有出现。
      await desktopToggle.click();
      await expect(desktopToggle).toHaveAttribute("aria-expanded", "true");
      await expect(desktopToggle).toBeFocused();
      const reopened = await nav.boundingBox();
      expect(reopened).not.toBeNull();
      expect(reopened!.width).toBeGreaterThan(230);
      await expect(mask).toHaveCount(0);
    } finally {
      // 失败路径可能停在折叠态：先点回展开再把视口还原（写法同上面
      // #813 用例），免得影响后面的用例。
      if ((await desktopToggle.getAttribute("aria-expanded")) === "false") {
        await desktopToggle.click();
      }
      if (original) {
        await page.setViewportSize(original);
      }
    }
  });

  // #737（票面 Browser check）：Operator 配置开放阶段时长。operator-2
  // 在上面 Tier 用例里已登录（发码 60 秒限频，整场只登录一次），这里直接
  // 复用会话。收场把开场读到的配置原样写回去——后面的票（按阶段开放
  // 抢单的可见性）要用这个配置，写回 30/10 之外的值会串场。
  test("Operator 配置开放阶段时长：改 Priority Window 保存生效、负数被挡（#737）", async () => {
    const page = operatorPage!;
    const initial = await repo.getOpenPhaseConfig();
    try {
      // #737：Category 配置页页头有「Open phases」入口；点进去 URL 是
      // /operator/open-phases。
      await page.goto("/operator/categories");
      await page.getByRole("link", { name: "Open phases" }).click();
      await expect(page).toHaveURL(/\/operator\/open-phases$/);

      // 开场：两个输入框显示迁移默认 30 / 10。
      const favorite = page.getByLabel("Favorite-only period (minutes)");
      const priority = page.getByLabel("Priority Window (minutes)");
      await expect(favorite).toHaveValue("30");
      await expect(priority).toHaveValue("10");
      // #1896 起本页有两张表单、两个「Save changes」（下方多了自动抢单
      // 一块）：把按钮收窄到时长表单，别让 strict mode 撞两个元素。
      const durationSave = page
        .locator("form")
        .filter({ has: page.getByLabel("Favorite-only period (minutes)") })
        .getByRole("button", { name: "Save changes" });

      // Priority Window 改 15 保存：回本页、刷新（重新走 loader 现读）
      // 后仍是 15。等保存的 POST 返回再往下（写法同上面 Tier 用例，
      // 紧接的 page.goto 会打断还在路上的保存）。
      await priority.fill("15");
      await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().method() === "POST" &&
            new URL(res.url()).pathname.startsWith("/operator/open-phases"),
        ),
        durationSave.click(),
      ]);
      await expect(page).toHaveURL(/\/operator\/open-phases$/);
      await expect(priority).toHaveValue("15");
      await expect(page.getByText("Enter a valid value.")).toHaveCount(0);
      await page.goto("/operator/open-phases");
      await expect(priority).toHaveValue("15");
      await expect(
        await repo.getOpenPhaseConfig(),
      ).toEqual({ ...initial, priorityMinutes: 15 });

      // Priority Window 输 -1：留在本页，字段下报错（-1 过不了
      // /^\d{1,4}$/，落 invalid 而不是 outOfRange）、输入框回填 -1、
      // aria-invalid；刷新后仍是 15（没写库）。
      await priority.fill("-1");
      await durationSave.click();
      await expect(page.getByText("Enter a valid value.")).toBeVisible();
      await expect(priority).toHaveValue("-1");
      await expect(priority).toHaveAttribute("aria-invalid", "true");
      await page.goto("/operator/open-phases");
      await expect(priority).toHaveValue("15");
    } finally {
      // 恢复失败不能把 try 里原本的失败信息顶掉，只记日志不抛（写法同
      // 上面 Tier 用例）。
      try {
        await repo.saveOpenPhaseConfig(initial);
      } catch (error) {
        console.error(`恢复 open_phase_config 失败：${String(error)}`);
      }
    }
  });

  // Worker 的 UI Check-in 与 Completion Evidence（#320，原 #238 的 fixme）：
  // 独立新工单（不动上面 UI 抢的 assignmentId，#301 的 Timeline 用例还要
  // 用它）。浏览器不给定位权限——getCurrentPosition 失败，正好验证
  // 「拿不到定位时不带定位照常提交」（#40 人工确认）。提交按钮会先采集
  // 定位再 requestSubmit，断言全用 web-first 等待，不等固定延时。
  test("Worker 在 UI 上 Check-in 并提交 Completion Evidence（#320）", async () => {
    const page = workerPage!;
    const formsJob = await publishE2eJob("requester-1", "E2E worker forms job");
    const formsAssignment = await grab("worker-1", formsJob.id);
    // #1619：还没到可签到时间（publishE2eJob 的开始时间在一天后）时，签到
    // 按钮置灰并提示可签到时间（跨天带日期）。
    await page.goto(`/worker/assignments/${formsAssignment.id}`);
    const checkInButton = page.getByRole("button", {
      name: "Check in",
      exact: true,
    });
    await expect(checkInButton).toHaveCount(1);
    await expect(checkInButton).toBeDisabled();
    await expect(
      page.getByText(
        /^Check-in opens at \d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
      ),
    ).toBeVisible();
    // 页面点击签到不经 flow.checkIn（#1616）：grab 之后先把 Time Window
    // 挪近，#1618 上线「最早在 Time Window 开始前 1 小时签到」后才不会被拒。
    // 挪近后刷新：按钮可用、提示消失（#1619）。
    await moveJobStartToSoon(formsJob.id);
    await page.goto(`/worker/assignments/${formsAssignment.id}`);
    await expect(checkInButton).toHaveCount(1);
    await expect(checkInButton).toBeEnabled();
    await expect(page.getByText(/^Check-in opens at /)).toHaveCount(0);

    const items = page.locator("ol li");
    // 1. 到场签到：上传一张 jpg 开工前照片（表单卡片消失、Timeline 已签到
    //    变 done）。
    await expect(items.nth(1)).toHaveAttribute("aria-current", "step");
    // 一次多选 2 张开工前照片（#408）：照片输入带 multiple。
    // 动文件控件前等 hydrate 翻面（#2642）：翻面前在原生 input 上设的文件
    // 会在重建后整个丢掉。
    await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
    await page.locator('input[name="photo"]').setInputFiles([
      PLACEHOLDER_JPEG_PHOTO,
      { ...PLACEHOLDER_JPEG_PHOTO, name: "placeholder-2.jpg" },
    ]);
    // #555：请求里每个非空文件带一个 photoCapturedAt，值是该文件的
    // lastModified（buffer 形式的 setInputFiles 是当前时间，落在核对窗
    // 口内）。先读回 input 里的期望值；提交完成（Timeline 前进）后读回
    // 页面里记录的提交逐值比对。
    await installSubmissionRecorder(page);
    const checkInLastModified = await fileInputLastModified(
      page,
      'input[name="photo"]',
    );
    await page.getByRole("button", { name: "Check in", exact: true }).click();
    await expect(items.nth(1)).not.toHaveAttribute("aria-current", "step");
    expect(await recordedCapturedAt(page)).toEqual([checkInLastModified]);
    for (const value of checkInLastModified) {
      expect(value).toMatch(/^\d{1,15}$/);
    }
    await expect(items.nth(1).locator("p").nth(1)).toHaveText(
      /^\d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    );
    await expect(items.nth(2)).toHaveAttribute("aria-current", "step");
    // 签到照片 2 张都显示出来；Worker 自己的照片不渲染「未提供定位」
    // (#40 2-A)。
    await expect(page.getByAltText("Photo before starting")).toHaveCount(2);
    await expect(page.getByText("Location not provided")).toHaveCount(0);
    // #1279 决定 1：照片没有定位时，Worker 页的水印只显示拍摄时间（en，
    // 奥克兰时区）。按元素逐个断言完整文字；时间取自 input 里的
    // lastModified（#555 的比对基准，也就是提交的 photoCapturedAt），
    // 不写死日期。Worker 外壳没有 <main>，页面上只有水印用 <img>。
    const watermarkLayers = page.locator('img[src^="/photos/"] + p');
    await expect(watermarkLayers).toHaveCount(2);
    await expect(watermarkLayers).toHaveText(
      checkInLastModified.map((value) =>
        formatDateTime(new Date(Number(value)), "en"),
      ),
    );
    // 签到表单已被完工表单替换。
    await expect(
      page.getByRole("button", { name: "Submit evidence" }),
    ).toBeVisible();

    // 2. 提交完工凭证：先只选一张照片 → 400，照片字段下出现 tooFew 文案
    //    （Category 最少张数，#405）；再按两张照片 + 说明提交（Timeline
    //    已提交完工凭证变 done）。
    // #2419：提交前完工照片控件下就提示本类别最少张数（general-repair
    // 快照 minPhotos=2），与下面 tooFew 文案里的 N 同源。
    await expect(
      page.getByText("This category requires at least 2 completion photos."),
    ).toBeVisible();
    await page.locator('input[name="photos"]').setInputFiles(PLACEHOLDER_PHOTO);
    await page
      .locator('textarea[name="note"]')
      .fill("Mowed and edged the lawn.");
    const firstLastModified = await fileInputLastModified(
      page,
      'input[name="photos"]',
    );
    await page.getByRole("button", { name: "Submit evidence" }).click();
    await expect(
      page.getByText(
        "Not enough photos. This category requires at least 2 photos. Please retake them.",
      ),
    ).toBeVisible();
    // 状态没推进：Timeline 仍停在「提交完工凭证」这一步。
    await expect(items.nth(2)).toHaveAttribute("aria-current", "step");
    await page.locator('input[name="photos"]').setInputFiles([
      PLACEHOLDER_PHOTO,
      PLACEHOLDER_PHOTO,
    ]);
    await page
      .locator('textarea[name="note"]')
      .fill("Mowed and edged the lawn.");
    // #555：重交那次只带这轮 2 个 photoCapturedAt，不残留上一轮的 1 个。
    const secondLastModified = await fileInputLastModified(
      page,
      'input[name="photos"]',
    );
    await page.getByRole("button", { name: "Submit evidence" }).click();
    await expect(items.nth(2)).not.toHaveAttribute("aria-current", "step");
    // 记录器从签到前就装着：三次提交依次是签到 2 张、完工 1 张、重交
    // 2 张——重交那次只带这轮的 2 个，不残留上一轮的 1 个。
    expect(await recordedCapturedAt(page)).toEqual([
      checkInLastModified,
      firstLastModified,
      secondLastModified,
    ]);
    await expect(items.nth(2).locator("p").nth(1)).toHaveText(
      /^\d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    );
    await expect(items.nth(3)).toHaveAttribute("aria-current", "step");
    // 说明按原文显示，已提交的照片不带「未提供定位」：两张完工照片都
    // 渲染出来（#405 起主流程交 2 张）。
    await expect(page.getByText("Mowed and edged the lawn.")).toBeVisible();
    await expect(
      page.getByAltText("Submitted evidence", { exact: true }),
    ).toHaveCount(2);
    await expect(page.getByText("Location not provided")).toHaveCount(0);
    // #1279：完工照片的水印同样只显示拍摄时间。页面顺序是 Check-in
    // 2 张在前、完工 2 张在后，各自对上自己那轮提交的 lastModified。
    await expect(watermarkLayers).toHaveCount(4);
    await expect(watermarkLayers).toHaveText(
      [...checkInLastModified, ...secondLastModified].map((value) =>
        formatDateTime(new Date(Number(value)), "en"),
      ),
    );
    // 完工表单消失：evidenceSubmitted 后没有可做的表单。
    await expect(
      page.getByRole("button", { name: "Submit evidence" }),
    ).toHaveCount(0);

    // 3. 状态推进后再次提交（直接 POST，与 UI 提交同形）：409，渲染出的
    //    页面带字典里的冲突文案（不回显 Core 的英文 message）。
    const origin = new URL(page.url()).origin;
    const again = await page.request.post(
      `/worker/assignments/${formsAssignment.id}`,
      {
        headers: { Origin: origin },
        multipart: {
          intent: "evidence",
          photos: PLACEHOLDER_PHOTO,
          note: "Trying again",
        },
      },
    );
    expect(again.status()).toBe(409);
    expect(await again.text()).toContain(
      "This assignment can no longer accept this. Please refresh the page.",
    );

    // 4. 直接打开签到照片的 /photos/<ref>：200，Content-Type 与上传的
    //    jpg 一致（照片已落到持久化存储，不只在内存里）。
    const beforePhotoSrc = await page
      .getByAltText("Photo before starting")
      .first()
      .getAttribute("src");
    expect(beforePhotoSrc).toMatch(/^\/photos\/[^/]+$/);
    const photo = await page.request.get(beforePhotoSrc!);
    expect(photo.status()).toBe(200);
    expect(photo.headers()["content-type"]).toBe(
      PLACEHOLDER_JPEG_PHOTO.mimeType,
    );
  });

  // No-show 截止后签到被拒（#2547）：截止 = Time Window 开始 + 宽限（预置
  // Category 30 分钟）。宽限内签到成功由上面 #320 的用例覆盖（挪近后在
  // 开始前签到）。这里把开始时间挪到 2 小时前：规则还没跑时页面点「Check
  // in」得 409、显示固定提示（#2550，中英各一次，不显示通用冲突文案），
  // Assignment 仍是 grabbed、没写照片和定位；跑一轮 noShowRule 判定后再
  // POST 签到仍是 409，单子停在 withdrawn；刷新后详情页显示 No-show 状态
  // 卡与时间线 No-show 节点（#2550），没有 Check-in 按钮和「已放弃」。
  // 用现建的 Worker、单开浏览器上下文（#2548 起 No-show 扣 40 Reliability：
  // 用 worker-1 会让它后面的 Reliability 断言和 Grab 都受影响）。
  test("截止后签到被拒：规则没跑与已判 No-show 都返回 409，不写照片与定位；No-show 状态卡与固定提示（#2547、#2550）", async ({
    browser,
  }) => {
    const lateWorker = await repo.createUser({
      phone: "+64210025471",
      role: "worker",
    });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
    await login(page, "+64210025471", "/worker/assignments");
    const lateJob = await publishE2eJob("requester-1", "E2E no-show late job");
    const lateAssignment = await grab(lateWorker.id, lateJob.id);
    // 中文固定提示用第二张单（#2550）：publishE2eJob 错开时间窗，同一
    // Worker 抢两张不冲突；两张都挪到截止之后。
    const lateZhJob = await publishE2eJob("requester-1", "E2E no-show late job zh");
    const lateZhAssignment = await grab(lateWorker.id, lateZhJob.id);
    const moved = await pool.query(
      "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '1 hour' where id = any($1)",
      [[lateJob.id, lateZhJob.id]],
    );
    expect(moved.rowCount).toBe(2);
    const genericConflictEn =
      "This assignment can no longer accept this. Please refresh the page.";
    const pastDeadlineEn = "The Check-in deadline has passed.";

    // 1. 已过截止、规则还没跑：按钮仍可点，提交得 409，显示固定提示
    //    （#2550），不显示通用冲突文案。
    await page.goto(`/worker/assignments/${lateAssignment.id}`);
    const checkInButton = page.getByRole("button", {
      name: "Check in",
      exact: true,
    });
    await expect(checkInButton).toBeEnabled();
    // 动文件控件前等 hydrate 翻面（写法同 #1403 用例）：翻面前在原生 input
    // 上设的文件会在重建后丢掉，提交时缺照片得 400 而不是 409。
    await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
    await page.locator('input[name="photo"]').setInputFiles(PLACEHOLDER_JPEG_PHOTO);
    const rejected = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith(
          `/worker/assignments/${lateAssignment.id}`,
        ),
    );
    await checkInButton.click();
    expect((await rejected).status()).toBe(409);
    await expect(page.getByRole("alert")).toHaveText(pastDeadlineEn);
    await expect(page.getByText(genericConflictEn)).toHaveCount(0);
    // 被拒后签到表单收起（#2663）：提示出现之后 Check-in 按钮消失。
    await expect(checkInButton).toHaveCount(0);
    await expect(page.locator('input[name="photo"]')).toHaveCount(0);
    const afterFirst = await repo.getAssignment(lateAssignment.id);
    expect(afterFirst?.status).toBe("grabbed");
    expect(afterFirst?.checkedInAt).toBeUndefined();
    expect(afterFirst?.beforePhotoRefs).toBeUndefined();
    expect(afterFirst?.checkInLocation).toBeUndefined();
    expect(afterFirst?.noShowAt).toBeUndefined();

    // 1b. 切到中文，在第二张单上重复：显示中文固定提示（#2550 decided：
    //     Check-in 按译名表译作「签到」），不显示中文通用冲突文案。
    await switchLang(page, "zh-CN", `/worker/assignments/${lateZhAssignment.id}`);
    const checkInButtonZh = page.getByRole("button", {
      name: "提交签到",
      exact: true,
    });
    await expect(checkInButtonZh).toBeEnabled();
    // 切语言后是整页加载，同样先等 hydrate 翻面再设文件。
    await expect(page.getByText("拍照", { exact: true })).toBeVisible();
    await page.locator('input[name="photo"]').setInputFiles(PLACEHOLDER_JPEG_PHOTO);
    const rejectedZh = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith(
          `/worker/assignments/${lateZhAssignment.id}`,
        ),
    );
    await checkInButtonZh.click();
    expect((await rejectedZh).status()).toBe(409);
    await expect(page.getByRole("alert")).toHaveText("签到截止时间已过");
    await expect(checkInButtonZh).toHaveCount(0);
    await expect(
      page.getByText("当前状态不能再进行这个操作，请刷新页面。"),
    ).toHaveCount(0);
    expect((await repo.getAssignment(lateZhAssignment.id))?.status).toBe(
      "grabbed",
    );
    await switchLang(page, "en", `/worker/assignments/${lateAssignment.id}`);
    await expect(checkInButton).toBeEnabled();

    // 2. 跑一轮 No-show 规则（生产里在调度进程的 advanceToNow 里跑）：
    //    判定 No-show，单子转 withdrawn。通知用不落库的 FakeNotifier：
    //    这里只验签到被拒，No-show 通知（#2613）不写进 PG，免得改动
    //    后面用例依赖的未读数。
    await noShowRule({ repo: rawRepo, notifier: new FakeNotifier() })(new Date());
    const judged = await repo.getAssignment(lateAssignment.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeInstanceOf(Date);

    // 3. 判定后再提交签到（与 UI 同形的 multipart）：仍是 409 冲突，不是
    //    500；Assignment 不变。
    const again = await page.evaluate(
      async ({ base64, mimeType }) => {
        const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
        const fd = new FormData();
        fd.append("intent", "checkIn");
        fd.append("photo", new File([bytes], "late.jpg", { type: mimeType }));
        fd.append("photoCapturedAt", String(Date.now()));
        const response = await fetch(location.pathname, {
          method: "POST",
          body: fd,
        });
        return { status: response.status, body: await response.text() };
      },
      {
        base64: PLACEHOLDER_JPEG_PHOTO.buffer.toString("base64"),
        mimeType: PLACEHOLDER_JPEG_PHOTO.mimeType,
      },
    );
    expect(again.status).toBe(409);
    expect(again.body).toContain(pastDeadlineEn);
    expect(again.body).not.toContain(genericConflictEn);
    const afterSecond = await repo.getAssignment(lateAssignment.id);
    expect(afterSecond?.status).toBe("withdrawn");
    expect(afterSecond?.checkedInAt).toBeUndefined();
    expect(afterSecond?.beforePhotoRefs).toBeUndefined();
    expect(afterSecond?.checkInLocation).toBeUndefined();
    // 刷新后签到表单消失，状态徽标是 No-show（#2663，同「我的任务」列表），
    // 不再是 Withdrawn。
    await page.reload();
    await expect(page.locator("h1 span span")).toHaveText("No-show");
    // 4. No-show 状态卡（#2550）：标题恰好一个，卡内有判定时间和
    //    「Reliability −40」（扣分取自配置）；先确认卡在，再断言没有
    //    Check-in 按钮。时间线有 No-show 节点、没有放弃节点。
    const noShowHeading = page.getByRole("heading", {
      name: "Marked as No-show",
      exact: true,
    });
    await expect(noShowHeading).toHaveCount(1);
    const noShowCard = page.locator("div", { has: noShowHeading }).last();
    await expect(noShowCard.getByText(/^Marked at/)).toContainText(
      /\d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    );
    await expect(noShowCard.getByText("Reliability −40", { exact: true })).toBeVisible();
    await expect(checkInButton).toHaveCount(0);
    const timeline = page.getByRole("list").first();
    await expect(timeline.getByText("No-show", { exact: true })).toBeVisible();
    await expect(timeline.getByText("Abandoned", { exact: true })).toHaveCount(0);
    // 时间线到 No-show 为止（#2663）：只有「已抢单」和 No-show 两个节点，
    // 后面没走到的「已签到」等节点不显示。
    await expect(timeline.getByRole("listitem")).toHaveCount(2);
    await expect(timeline.getByText("Checked in", { exact: true })).toHaveCount(0);
    // 中文：状态卡标题「已判定 No-show」、「判定时间」，时间线没有「已放弃」。
    await switchLang(page, "zh-CN", `/worker/assignments/${lateAssignment.id}`);
    await expect(
      page.getByRole("heading", { name: "已判定 No-show", exact: true }),
    ).toHaveCount(1);
    await expect(page.getByText(/^判定时间/)).toBeVisible();
    await expect(page.getByText("Reliability −40", { exact: true })).toBeVisible();
    await expect(page.getByText("已放弃")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "提交签到" })).toHaveCount(0);
    await expect(page.locator("h1 span span")).toHaveText("No-show");

    // 5. 「我的任务」列表的 No-show 徽章（#2551，票面 Browser check）：
    //    Completed 组里这张单的卡片恰好一张，徽章是 "No-show"，不再是
    //    "Withdrawn"；切到中文同一张卡仍是 "No-show"，不是「已退出」。
    //    对照（放弃的单在列表仍显示 Withdrawn / 已退出）由 #631 放弃
    //    用例的既有断言覆盖。上面规则把两张挪过截止的单都判了 No-show，
    //    这里按 href 只看其中一张卡。上一步停在中文详情页，先切回英文
    //    打开列表。
    await switchLang(page, "en", "/worker/assignments");
    const completedGroup = page.locator("section", {
      has: page.getByRole("heading", { name: "Completed" }),
    });
    const noShowListCard = completedGroup.locator(
      `a[href="/worker/assignments/${lateAssignment.id}"]`,
    );
    await expect(noShowListCard).toHaveCount(1);
    await expect(
      noShowListCard.getByText("No-show", { exact: true }),
    ).toBeVisible();
    await expect(
      noShowListCard.getByText("Withdrawn", { exact: true }),
    ).toHaveCount(0);
    await switchLang(page, "zh-CN", "/worker/assignments");
    const completedGroupZh = page.locator("section", {
      has: page.getByRole("heading", { name: "已完成" }),
    });
    const noShowListCardZh = completedGroupZh.locator(
      `a[href="/worker/assignments/${lateAssignment.id}"]`,
    );
    await expect(noShowListCardZh).toHaveCount(1);
    await expect(
      noShowListCardZh.getByText("No-show", { exact: true }),
    ).toBeVisible();
    await expect(
      noShowListCardZh.getByText("已退出", { exact: true }),
    ).toHaveCount(0);
    await switchLang(page, "en", "/worker/assignments");
    } finally {
      await context.close();
    }
  });

  // 送货类 Assignment 详情（#690，票面 Browser check）：本单 Worker 在
  // Acceptance 之前看到提货单号、送达地址、尺寸、重量；Check-in 区块
  // 换成「Pick up」，取货后照片卡显示取货照片与取货时间。非送货单的
  // 对照（仍是签到文案）由上面 #320 的用例覆盖（general-repair）。
  test("Worker 打开送货类 Assignment：送货信息可见，Check-in 是取货，取货后显示取货时间与照片（#690）", async () => {
    const page = workerPage!;
    const deliveryJob = await publishE2eJob(
      "requester-1",
      "E2E delivery pickup job",
      "delivery",
    );
    const deliveryAssignment = await grab("worker-1", deliveryJob.id);

    // #1849：挪近 Time Window 之前先看太早取货——「Pick up」置灰并提示
    // 可取货时间；绕过按钮直接 POST 取货（intent=checkIn，同一个签到
    // 命令）得 400、带同一句提示，Assignment 仍是 grabbed。
    await page.goto(`/worker/assignments/${deliveryAssignment.id}`);
    await expect(
      page.getByRole("button", { name: "Pick up", exact: true }),
    ).toBeDisabled();
    await expect(page.getByText(/^Pick-up opens at /)).toHaveText(
      /^Pick-up opens at \d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    );
    const tooEarly = await page.evaluate(
      async ({ base64, mimeType }) => {
        const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
        const fd = new FormData();
        fd.append("intent", "checkIn");
        fd.append("photo", new File([bytes], "pickup.jpg", { type: mimeType }));
        fd.append("photoCapturedAt", String(Date.now()));
        const response = await fetch(location.pathname, {
          method: "POST",
          body: fd,
        });
        return { status: response.status, body: await response.text() };
      },
      {
        base64: PLACEHOLDER_JPEG_PHOTO.buffer.toString("base64"),
        mimeType: PLACEHOLDER_JPEG_PHOTO.mimeType,
      },
    );
    expect(tooEarly.status).toBe(400);
    expect(tooEarly.body).toMatch(
      /Pick-up opens at \d{1,2} [A-Za-z]{3} 20\d\d/,
    );
    expect((await repo.getAssignment(deliveryAssignment.id))?.status).toBe(
      "grabbed",
    );
    await page.reload();
    await expect(page.locator("h1 span span")).toHaveText("Grabbed");

    // 同上（#1616）：页面点「Pick up」签到前先挪近 Time Window。
    await moveJobStartToSoon(deliveryJob.id);
    await page.goto(`/worker/assignments/${deliveryAssignment.id}`);

    // Acceptance 之前的送货信息（restricted 字段对本单 Worker 下发；
    // 取值来自 support/flow 的 delivery 载荷）。
    await expect(page.getByText("PM-48213")).toBeVisible();
    await expect(
      page.getByText("128 Ponsonby Road, Ponsonby, Auckland, 1011"),
    ).toBeVisible();
    await expect(
      page.getByText("12 lengths of 4.8 m timber"),
    ).toBeVisible();
    await expect(page.getByText("180 kg")).toBeVisible();
    // Check-in 区块换成取货：标题、按钮、照片标签；不再出现签到文案。
    await expect(
      page.getByRole("heading", { name: "Pick up" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Pick up", exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("Photo at pickup")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Check in", exact: true }),
    ).toHaveCount(0);

    // 取货：交一张取货照片（浏览器不给定位权限，不带定位照常提交）。
    const items = page.locator("ol li");
    // 动文件控件前等 hydrate 翻面（#2642）：翻面前在原生 input 上设的文件
    // 会在重建后整个丢掉。
    await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
    await page
      .locator('input[name="photo"]')
      .setInputFiles(PLACEHOLDER_JPEG_PHOTO);
    const pickupLastModified = await fileInputLastModified(
      page,
      'input[name="photo"]',
    );
    await page
      .getByRole("button", { name: "Pick up", exact: true })
      .click();
    // 照片卡是取货照片（alt），显示取货时间（标签与值同段，正则断言）；
    // Timeline 前进到下一步。
    await expect(
      page.getByAltText("Photo at pickup", { exact: true }),
    ).toHaveCount(1);
    // #1279：取货照片就是送货类的 Check-in 照片，没有定位时水印同样
    // 只显示拍摄时间（取自提交的 photoCapturedAt，不写死日期）。
    await expect(page.locator('img[src^="/photos/"] + p')).toHaveText(
      pickupLastModified.map((value) =>
        formatDateTime(new Date(Number(value)), "en"),
      ),
    );
    // #1060：取货后状态徽章与时间线第 2 个节点也是取货文案。徽章用
    // h1 里的嵌套 span 定位（时间线节点的 label、照片卡的时间标签
    // 文字也含「Picked up」，getByText 会撞 strict mode）。
    await expect(page.locator("h1 span span")).toHaveText("Picked up");
    await expect(items.nth(1)).toContainText("Picked up");
    await expect(
      page.locator('h3:has-text("Photo at pickup") + p'),
    ).toHaveText(
      /^Picked up\d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    );
    await expect(items.nth(1)).not.toHaveAttribute("aria-current", "step");
    await expect(items.nth(2)).toHaveAttribute("aria-current", "step");

    // #1063：列表页（/worker/assignments）同一单的徽章也换取货文案。
    // 定位收窄到该卡片——整卡是一个链接（标题与徽章都在 a 里），按
    // 标题找链接再在卡内断言，不用全页 getByText("Picked up")。
    await page.goto("/worker/assignments");
    const deliveryCard = page.getByRole("link", {
      name: /E2E delivery pickup job/,
    });
    await expect(deliveryCard).toContainText("Picked up");
    // 中文界面徽章是「已取货」。断言完切回英文，不把语言偏好漏给
    // 后面的步骤（同 #362 的写法）。
    await switchLang(page, "zh-CN", "/worker/assignments");
    await expect(deliveryCard).toContainText("已取货");
    await switchLang(page, "en", "/worker/assignments");

    // #1062：Requester 侧（列表 + 详情）送货类 checkedIn 的徽章也是取货
    // 文案（Requester 侧没有时间线，只有徽章）。列表里限定在该单的表格
    // 行内断言，避开同页其他单的徽章；详情页复用 expectJobStatus（h1 内
    // exact 定位）。
    const requester = requesterPage!;
    await requester.goto("/requester/jobs");
    await expect(
      requester
        .getByRole("row")
        .filter({ hasText: "E2E delivery pickup job" })
        .getByText("Picked up", { exact: true }),
    ).toBeVisible();
    await expectJobStatus(requester, deliveryJob.id, "Picked up");
  });

  // 在地图中打开 1b/2（#1549，#1522 的验收标准 3 拆出）：Worker 从底栏
  // Assignments 进「我的工单」，点进一张已 Grab、未 Acceptance 的送货类
  // Assignment——取货地址旁的链接是「Open pickup in Maps」、送达地址旁的
  // 链接是「Open drop-off in Maps」（#3833，EXE-008：两个链接的文字要分得
  // 开，无障碍名称就是各自的文字），href 是 Google Maps 的通用搜索地址
  //（query 是 URL 编码的完整地址），新标签页打开、noopener noreferrer；
  // 切 zh-CN 后文字是「在地图中打开取货地址」「在地图中打开送达地址」。
  // 不带用途的「Open in Maps」只给非送货单用，这个页面上应为 0。href 的
  // 期望值照夹具地址（support/flow.ts）手写编码，不在 spec 里调
  // mapSearchUrl 自证。
  // 不新建 Job / Assignment：worker-1 多 Grab 一张单会计入收入页的
  //「锁定中」，改坏 #686 用例写死的金额，还要占后面用例要用的并发名额。
  // 复用上面 #690 那张「E2E delivery pickup job」：它已取货（checkedIn）、
  // 未 Acceptance，链接只跟详细地址走，两个都显示；#690 结束时本页停在
  // /worker/assignments、语言是 en。
  test("Worker 从底栏进送货类 Assignment：取货、送达地址旁各有一个 Google Maps 链接，文字分别是「Open pickup in Maps」「Open drop-off in Maps」（#1549，#3833）", async () => {
    const page = workerPage!;
    const pickupAddress = "1 Smoke Test Lane, Mount Wellington, Auckland, 1060";
    const dropoffAddress = "128 Ponsonby Road, Ponsonby, Auckland, 1011";
    const pickupMapUrl =
      "https://www.google.com/maps/search/?api=1&query=1%20Smoke%20Test%20Lane%2C%20Mount%20Wellington%2C%20Auckland%2C%201060";
    const dropoffMapUrl =
      "https://www.google.com/maps/search/?api=1&query=128%20Ponsonby%20Road%2C%20Ponsonby%2C%20Auckland%2C%201011";
    // 两种语言下链接的无障碍名称（exact）。
    const linkNames = {
      en: {
        pickup: "Open pickup in Maps",
        dropoff: "Open drop-off in Maps",
        plain: "Open in Maps",
      },
      "zh-CN": {
        pickup: "在地图中打开取货地址",
        dropoff: "在地图中打开送达地址",
        plain: "在地图中打开",
      },
    } as const;

    // 入口：底栏 Assignments → 「我的工单」的列表卡（整卡是一个链接）→
    // 详情。Assignment id 从落地的地址取：后面切语言要回到同一页。
    await page.goto("/worker/jobs");
    await page
      .getByRole("navigation", { name: "Worker main navigation" })
      .getByRole("link", { name: "Assignments", exact: true })
      .click();
    await expect(page).toHaveURL(/\/worker\/assignments$/);
    const deliveryCard = page.getByRole("link", {
      name: /E2E delivery pickup job/,
    });
    await expect(deliveryCard).toHaveCount(1);
    await deliveryCard.click();
    await expect(page).toHaveURL(/\/worker\/assignments\/[^/]+$/);
    const assignmentPath = new URL(page.url()).pathname;
    await expect(
      page.getByRole("heading", { level: 1, name: /E2E delivery pickup job/ }),
    ).toBeVisible();

    // 两种语言各断言一遍：每行地址先按段首的标签定位到 <p> 并确认唯一，
    // 再按无障碍名称（exact）整页找取货、送达各自的链接，各恰好 1 个，
    // 并且各在自己的地址行里；断言 href、target、rel；不带用途的
    //「Open in Maps」为 0（两个链接已在上面断言存在，不会空过）；整页的
    // Google Maps 链接恰好两个，除这两个没有别的。
    const expectMapLinks = async (labels: {
      pickup: RegExp;
      dropoff: RegExp;
      names: (typeof linkNames)[keyof typeof linkNames];
    }) => {
      const pickupRow = page.locator("p", { hasText: labels.pickup });
      const dropoffRow = page.locator("p", { hasText: labels.dropoff });
      await expect(pickupRow).toHaveCount(1);
      await expect(dropoffRow).toHaveCount(1);
      await expect(pickupRow).toContainText(pickupAddress);
      await expect(dropoffRow).toContainText(dropoffAddress);
      const pickupByName = { name: labels.names.pickup, exact: true } as const;
      const dropoffByName = { name: labels.names.dropoff, exact: true } as const;
      const pickupLink = page.getByRole("link", pickupByName);
      const dropoffLink = page.getByRole("link", dropoffByName);
      await expect(pickupLink).toHaveCount(1);
      await expect(dropoffLink).toHaveCount(1);
      await expect(pickupRow.getByRole("link", pickupByName)).toHaveCount(1);
      await expect(dropoffRow.getByRole("link", dropoffByName)).toHaveCount(1);
      await expect(pickupLink).toHaveAttribute("href", pickupMapUrl);
      await expect(dropoffLink).toHaveAttribute("href", dropoffMapUrl);
      for (const link of [pickupLink, dropoffLink]) {
        await expect(link).toHaveAttribute("target", "_blank");
        await expect(link).toHaveAttribute("rel", "noopener noreferrer");
      }
      await expect(
        page.getByRole("link", { name: labels.names.plain, exact: true }),
      ).toHaveCount(0);
      await expect(
        page.locator('a[href^="https://www.google.com/maps/"]'),
      ).toHaveCount(2);
    };

    await expectMapLinks({
      pickup: /^Address/,
      dropoff: /^Drop-off address/,
      names: linkNames.en,
    });

    // 切 zh-CN：链接的文字换成中文，还在各自的地址行里、href 不变，页面上
    // 不再有英文的链接，也不有不带用途的「在地图中打开」。finally 切回英文
    // ——断言失败也不把语言偏好漏给后面的用例。
    try {
      await switchLang(page, "zh-CN", assignmentPath);
      await expectMapLinks({
        pickup: /^地址/,
        dropoff: /^送达地址/,
        names: linkNames["zh-CN"],
      });
      for (const name of [
        linkNames.en.plain,
        linkNames.en.pickup,
        linkNames.en.dropoff,
      ]) {
        await expect(page.getByRole("link", { name, exact: true })).toHaveCount(0);
      }
    } finally {
      await switchLang(page, "en", assignmentPath);
    }
    await expectMapLinks({
      pickup: /^Address/,
      dropoff: /^Drop-off address/,
      names: linkNames.en,
    });

    // 375 宽（票面要求的截图）：两个链接可见、内容区不横向滚动。
    const pickupMapLink = page.getByRole("link", {
      name: linkNames.en.pickup,
      exact: true,
    });
    const dropoffMapLink = page.getByRole("link", {
      name: linkNames.en.dropoff,
      exact: true,
    });
    const originalViewport = page.viewportSize();
    await page.setViewportSize({ width: 375, height: 812 });
    try {
      await expect(pickupMapLink).toBeVisible();
      await expect(dropoffMapLink).toBeVisible();
      // 溢出在外壳内容区内部滚，document 上查不出来：内容区是链接最近的
      // overflow 滚动容器，从链接 closest 往上找带 data-scroll-reset 的
      // 元素——页面有两个（root 的内容包裹层也带），不能用
      // document.querySelector 取第一个。先确认量到的元素有宽度——宽度
      // 为 0 时 scrollWidth − clientWidth 恒为 0，溢出断言会空过。
      const contentWidths = () =>
        pickupMapLink.evaluate((element) => {
          const content = element.closest("[data-scroll-reset]");
          if (content === null) {
            throw new Error("链接不在任何 [data-scroll-reset] 里");
          }
          return {
            client: content.clientWidth,
            overflow: content.scrollWidth - content.clientWidth,
          };
        });
      await expect
        .poll(async () => (await contentWidths()).client)
        .toBeGreaterThan(0);
      await expect
        .poll(async () => (await contentWidths()).overflow)
        .toBeLessThanOrEqual(0);
      // 已取货的单底部有固定操作栏，toBeVisible 不管遮挡：把送达地址
      // 那个链接滚到内容区中间再截图，两个链接都在操作栏上方。
      await dropoffMapLink.evaluate((element) =>
        element.scrollIntoView({ block: "center" }),
      );
      await expect(pickupMapLink).toBeInViewport();
      await expect(dropoffMapLink).toBeInViewport();
      await page.screenshot({
        path: "test-results/worker-1522-assignment-maps-375.png",
      });
    } finally {
      if (originalViewport) {
        await page.setViewportSize(originalViewport);
      }
    }
  });

  // 400 后重交不带旧定位（#320 验收 2，review 意见 1）：同一个完工表单
  // 第一次采集成功、因说明只有空白被打回 400；第二次采集失败时，隐藏的
  // location.* 必须是空串，不能沿用上一次的坐标。新开一个同 context 的
  // 页面（共享 worker-1 登录态），用 init script 替换 geolocation：第 1 次
  // 成功、之后都失败。
  test("Worker 完工表单 400 后重交、定位失败时不带上次的旧坐标（#320）", async () => {
    const page = await workerPage!.context().newPage();
    try {
      await page.addInitScript(() => {
        // Playwright 拿不到带文件的 multipart 请求体（postDataBuffer 为
        // null），所以在页面里包一层 fetch，记下每次提交的 location.lat。
        const seen: (string | null)[] = [];
        (window as unknown as { __locationLats: typeof seen }).__locationLats =
          seen;
        const originalFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          // React Router 提交时传的是带 FormData 请求体的 Request。
          if (input instanceof Request && input.method === "POST") {
            const lat = (await input.clone().formData()).get("location.lat");
            seen.push(typeof lat === "string" ? lat : null);
          }
          return originalFetch(input, init);
        };
        let calls = 0;
        const stub = {
          getCurrentPosition(
            success: PositionCallback,
            error?: PositionErrorCallback | null,
          ) {
            calls += 1;
            const call = calls;
            // 真实 API 总是异步回调；同步回调里 requestSubmit 会被忽略。
            setTimeout(() => {
              if (call === 1) {
                success({
                  coords: { latitude: -36.85, longitude: 174.76, accuracy: 12 },
                  timestamp: Date.now(),
                } as GeolocationPosition);
              } else {
                error?.({ code: 1, message: "denied" } as GeolocationPositionError);
              }
            }, 0);
          },
        };
        Object.defineProperty(Navigator.prototype, "geolocation", {
          configurable: true,
          get: () => stub,
        });
      });

      const staleJob = await publishE2eJob("requester-1", "E2E stale location job");
      const staleAssignment = await grabAndCheckIn("worker-1", staleJob.id);
      await page.goto(`/worker/assignments/${staleAssignment.id}`);

      const submittedLats = () =>
        page.evaluate(
          () =>
            (window as unknown as { __locationLats: (string | null)[] })
              .__locationLats,
        );

      // 1. 定位成功 + 说明只有空白 → 400 字段错误；这次提交带了 lat。
      // 动文件控件前等 hydrate 翻面（#2642）：goto 后翻面还没完成，翻面前
      // 在原生 input 上设的文件会在重建后整个丢掉。
      await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
      await page.locator('input[name="photos"]').setInputFiles([
        PLACEHOLDER_PHOTO,
        PLACEHOLDER_PHOTO,
      ]);
      await page.locator('textarea[name="note"]').fill("   ");
      await page.getByRole("button", { name: "Submit evidence" }).click();
      await expect(page.getByText("Please describe the work done.")).toBeVisible();
      await expect.poll(submittedLats).toEqual(["-36.85"]);

      // 2. 改好说明重交，这次定位失败 → location.lat 是空串，照常提交成功。
      await page.locator('input[name="photos"]').setInputFiles([
        PLACEHOLDER_PHOTO,
        PLACEHOLDER_PHOTO,
      ]);
      await page
        .locator('textarea[name="note"]')
        .fill("Fixed the tap after the first try.");
      await page.getByRole("button", { name: "Submit evidence" }).click();
      await expect.poll(submittedLats).toHaveLength(2);
      expect(await submittedLats()).toEqual(["-36.85", ""]);
      await expect(
        page.getByRole("button", { name: "Submit evidence" }),
      ).toHaveCount(0);
      await expect(
        page.getByText("Fixed the tap after the first try."),
      ).toBeVisible();
    } finally {
      await page.close();
    }
  });

  // 提交健壮性（#1851 验收 1）：采集回调里的 requestSubmit 被浏览器表单
  // 校验拦下时（定位期间必填说明被清空），onSubmit 不会跑、标记复位不会
  // 发生——不复位的话标记停在 true，下一次提交绕过采集、带着上一次的
  // 旧坐标直接提交。独立新工单（自己的 checkedIn 单），新开一个同
  // context 的页面（共享 worker-1 登录态）。定位桩把成功回调存起来由
  // 测试触发（真实 API 总是异步回调，同步回调里 requestSubmit 会被
  // 忽略），第 1 次给 A 坐标、第 2 次给 B 坐标。
  test("完工表单校验拦下 requestSubmit 后，下一次提交重新采集定位（#1851）", async () => {
    const page = await workerPage!.context().newPage();
    try {
      await page.addInitScript(() => {
        // Playwright 拿不到带文件的 multipart 请求体（postDataBuffer 为
        // null），所以在页面里包一层 fetch，记下每次提交的 location.lat。
        const seen: (string | null)[] = [];
        (window as unknown as { __locationLats: typeof seen }).__locationLats =
          seen;
        const originalFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          // React Router 提交时传的是带 FormData 请求体的 Request。
          if (input instanceof Request && input.method === "POST") {
            const lat = (await input.clone().formData()).get("location.lat");
            seen.push(typeof lat === "string" ? lat : null);
          }
          return originalFetch(input, init);
        };
        type Fix = { latitude: number; longitude: number; accuracy: number };
        const coordsByCall: Record<number, Fix> = {
          1: { latitude: -36.85, longitude: 174.76, accuracy: 12 },
          2: { latitude: -36.86, longitude: 174.77, accuracy: 15 },
        };
        const w = window as unknown as {
          __geoCalls: number;
          __releaseGeo: () => void;
        };
        w.__geoCalls = 0;
        let pending: (() => void) | null = null;
        w.__releaseGeo = () => {
          const fire = pending;
          pending = null;
          fire?.();
        };
        Object.defineProperty(Navigator.prototype, "geolocation", {
          configurable: true,
          get: () => ({
            getCurrentPosition(success: PositionCallback) {
              const call = ++w.__geoCalls;
              // 回调挂起等测试放行：放行前先把必填说明清空，让接下来的
              // requestSubmit 被浏览器校验拦下。
              pending = () =>
                success({
                  coords: coordsByCall[call],
                  timestamp: Date.now(),
                } as GeolocationPosition);
            },
          }),
        });
      });

      const retryJob = await publishE2eJob(
        "requester-1",
        "E2E resubmit location job",
      );
      const retryAssignment = await grabAndCheckIn("worker-1", retryJob.id);
      await page.goto(`/worker/assignments/${retryAssignment.id}`);

      const geoCalls = () =>
        page.evaluate(
          () => (window as unknown as { __geoCalls: number }).__geoCalls,
        );
      const submittedLats = () =>
        page.evaluate(
          () =>
            (window as unknown as { __locationLats: (string | null)[] })
              .__locationLats,
        );
      const releaseGeo = () =>
        page.evaluate(() =>
          (window as unknown as { __releaseGeo: () => void }).__releaseGeo(),
        );

      // 动文件控件前等 hydrate 翻面：翻面前的原生 input 上设的文件会在
      // 翻面重建后整个丢掉（写法同 #1403 用例）。
      await expect(page.getByText("Take photo", { exact: true })).toBeVisible();

      // 1. 表单填好（说明必填）点提交：第 1 次采集开始，成功回调挂起。
      await page.locator('input[name="photos"]').setInputFiles([
        PLACEHOLDER_PHOTO,
        PLACEHOLDER_PHOTO,
      ]);
      await page.locator('textarea[name="note"]').fill("First attempt.");
      await page.getByRole("button", { name: "Submit evidence" }).click();
      await expect.poll(geoCalls).toBe(1);

      // 2. 定位挂起期间清空说明再放行：requestSubmit 被浏览器校验拦下，
      //    这次提交根本不会发出（POST 记录保持为空），按钮回到可用。
      await page.locator('textarea[name="note"]').fill("");
      await releaseGeo();
      // 按钮回到可用说明回调已跑完（setLocating(false) 在 requestSubmit
      // 之前）；说明框处于 valueMissing 说明是被浏览器校验拦下的。
      await expect(
        page.getByRole("button", { name: "Submit evidence" }),
      ).toBeEnabled();
      await expect
        .poll(() =>
          page
            .locator('textarea[name="note"]')
            .evaluate((el) => (el as HTMLTextAreaElement).validity.valueMissing),
        )
        .toBe(true);
      expect(await submittedLats()).toEqual([]);

      // 3. 补回说明、只带 1 张照片（少于 Category 最少 2 张，#405）再点
      //    提交：重新采集（第 2 次），放行后带着新坐标发出这一次 POST——
      //    第一次的旧坐标不得出现，也只发出这一次 POST。服务端按
      //    tooFewPhotos 打回 400，状态留在 checkedIn（收尾把整单取消，
      //    withdrawn 不计入后面收入页的锁定中统计）。
      await page
        .locator('textarea[name="note"]')
        .fill("Resubmitted with a fresh location.");
      await page
        .locator('input[name="photos"]')
        .setInputFiles([PLACEHOLDER_PHOTO]);
      await page.getByRole("button", { name: "Submit evidence" }).click();
      await expect.poll(geoCalls).toBe(2);
      await releaseGeo();
      await expect.poll(submittedLats).toEqual(["-36.86"]);
      await expect(
        page.getByText(
          "Not enough photos. This category requires at least 2 photos. Please retake them.",
        ),
      ).toBeVisible();
      await cancelE2eJob("requester-1", retryJob.id);
    } finally {
      await page.close();
    }
  });

  // 提交健壮性（#1851 验收 2）：POST 还没返回（React Router 的
  // navigation 不在 idle）时提交按钮必须保持 disabled——只禁用「采集中」
  // 不够，采集结束到请求返回之间会重新可点。拦 .data POST 延迟放行来
  // 制造进行中的窗口：独立新工单（自己的 grabbed 单），点签到前先把
  // Time Window 挪近（#1619，不挪按钮置灰）。
  test("签到提交进行中按钮 disabled，放行后推进到完工表单（#1851）", async () => {
    const page = await workerPage!.context().newPage();
    // 第一个 .data 请求挂起等测试放行，之后的请求直通（放行后的
    // promise 已 resolve）。
    let requestArrived = false;
    let release!: () => void;
    const releaseRequest = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/*.data", async (route) => {
      requestArrived = true;
      await releaseRequest;
      await route.continue();
    });
    try {
      const gateJob = await publishE2eJob("requester-1", "E2E submit gate job");
      const gateAssignment = await grab("worker-1", gateJob.id);
      await moveJobStartToSoon(gateJob.id);
      await page.goto(`/worker/assignments/${gateAssignment.id}`);
      await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
      await page
        .locator('input[name="photo"]')
        .setInputFiles([PLACEHOLDER_JPEG_PHOTO]);
      const checkInButton = page.getByRole("button", {
        name: "Check in",
        exact: true,
      });
      await expect(checkInButton).toHaveCount(1);
      await expect(checkInButton).toBeEnabled();
      await checkInButton.click();

      // POST 已到路由层（定位已结束、请求进行中）：按钮 disabled 且在
      // 挂起窗口内保持 disabled。
      await expect.poll(() => requestArrived).toBe(true);
      await expect(checkInButton).toBeDisabled();
      release();

      // 放行后请求完成，页面推进到完工表单（签到后的下一状态）。
      await expect(
        page.getByRole("button", { name: "Submit evidence" }),
      ).toBeVisible();
      // 收尾把整单取消：assignment 转 withdrawn（不带 abandonedAt，不算
      // 放弃），locked-in 统计与后面的收入页用例不受影响。
      await cancelE2eJob("requester-1", gateJob.id);
    } finally {
      await page.close();
    }
  });

  // Worker 在 UI 上提出 Variation、Requester 批准 / 拒绝（#399 / #602）：
  // 独立新工单（自己的 checkedIn 单，不动主链路的 assignmentId；本测试
  // 收尾把 Variation 批准 / 拒绝掉，不在主链上留 pending 卡住完工提交）。
  // 提出不采集定位：普通表单直接提交；批准要收款开关打开（e2e 服务
  // 关着），由测试进程直调。
  test("Worker 在 UI 上提出 Variation、Requester 批准 / 拒绝（#399 / #602）", async () => {
    const page = workerPage!;
    const variationJob = await publishE2eJob(
      "requester-1",
      "E2E variation job",
    );
    const variationAssignment = await grabAndCheckIn("worker-1", variationJob.id);
    await page.goto(`/worker/assignments/${variationAssignment.id}`);

    // 1. checkedIn 且没有待批准：Variation 表单与完工凭证表单都在。
    await expect(
      page.getByRole("heading", { name: "Propose a variation" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Send for approval" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Submit evidence" }),
    ).toBeVisible();

    // 2. 金额填 abc 提交：金额字段下出现错误文案，表单留在原地，还没
    //    写入待批准项（完工表单不受影响）。
    await page.locator('input[name="variationAmount"]').fill("abc");
    await page
      .locator('textarea[name="variationNote"]')
      .fill("Need to replace the tap washer.");
    await page.getByRole("button", { name: "Send for approval" }).click();
    await expect(page.getByText("Enter a valid amount.")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Send for approval" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Submit evidence" }),
    ).toBeVisible();

    // 3. 改成 120.01（超出 Job 价格 $120.00 的累计上限，#644）提交：
    //    金额字段下出现可读提示，不写入待批准项（表单都还在）。
    await page.locator('input[name="variationAmount"]').fill("120.01");
    await page.getByRole("button", { name: "Send for approval" }).click();
    await expect(
      page.getByText("This change is too big. Ask the Requester to post a new Job."),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Variation awaiting approval" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Send for approval" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Submit evidence" }),
    ).toBeVisible();

    // 4. 改成 50 提交：待批准卡片显示金额与说明原文，Variation 表单与
    //    完工凭证表单都消失（#399：待批准期间不能提交完工）。
    await page.locator('input[name="variationAmount"]').fill("50");
    await page.getByRole("button", { name: "Send for approval" }).click();
    await expect(
      page.getByRole("heading", { name: "Variation awaiting approval" }),
    ).toBeVisible();
    await expect(page.getByText("NZ$50.00")).toBeVisible();
    await expect(
      page.getByText("Need to replace the tap washer."),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Send for approval" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Submit evidence" }),
    ).toHaveCount(0);

    // 4. Requester 详情页（#602）：待批准卡显示追加金额 NZ$50.00、说明
    //    原文、单独一行的追加 Service Fee NZ$2.50（只收比例部分：5%）。
    //    e2e 服务是生产构建、STRIPE_ALLOW_TEST_KEYS 置空，收款开关关着
    //    （#1993 拆 1/3 起入口与发布同一口径），「Approve」不渲染（loader
    //    的 paymentAvailable），只渲染「Reject」；价格区仍是发布时的两行。
    //    开关打开时卡片有「Approve」、没有下面那行说明，由 render 测试
    //    与 dev 服务的浏览器验收覆盖（e2e 服务开不了收款开关）。
    const requester = requesterPage!;
    // #784 起取消确认框（未打开的 <dialog>）也渲染退款 / Service Fee 金额，
    // 金额断言只认页面上可见的那一份。
    const shown = (amount: string) =>
      requester.getByText(amount).filter({ visible: true });
    // 提出后 Requester 收到站内通知 variationProposed（#1534 拆 2/9）：
    // 从通知页点进来，落在 Job 详情的 #variation 锚点上。
    await requester.goto("/requester/notifications");
    const variationNotice = requester.getByRole("button", {
      name: 'A Variation has been proposed for job "E2E variation job". Please review it.',
    });
    await expect(variationNotice).toHaveCount(1);
    await variationNotice.click();
    await expect(requester).toHaveURL(
      `/requester/jobs/${variationJob.id}#variation`,
    );
    await expect(
      requester.getByRole("heading", { name: "Variation from the worker" }),
    ).toBeVisible();
    // #variation 锚点（#1534 拆 2/9）：待批准时恰好一个，审批按钮在锚点里
    await expect(requester.locator("#variation")).toHaveCount(1);
    await expect(
      requester
        .locator("#variation")
        .getByRole("button", { name: "Reject" }),
    ).toBeVisible();
    await expect(shown("NZ$50.00")).toBeVisible();
    await expect(
      requester.getByText("Need to replace the tap washer."),
    ).toBeVisible();
    await expect(shown("NZ$2.50")).toBeVisible();
    // 待批准卡的支付手续费与合计（#2994，ADR 0033 §6）：基数是追加金额 +
    // 追加 Service Fee，比例与固定额都收——(5000 + 250) × 2.7% 取 142，
    // 加 30 得 NZ$1.72；合计 50 + 2.50 + 1.72 = NZ$54.22，等于批准后补付
    // PaymentIntent 的金额（第 5 步批准后账本 Variation Payment Fee 也是 172）。
    // 价格明细行没有 role：从行文案向上找一行，断言同行金额。
    const pendingCard = requester.locator("#variation");
    await expect(
      pendingCard.getByText("Payment Fee", { exact: true }).locator(".."),
    ).toContainText("NZ$1.72");
    await expect(
      pendingCard.getByText("Total due", { exact: true }).locator(".."),
    ).toContainText("NZ$54.22");
    await expect(
      requester.getByRole("button", { name: "Approve" }),
    ).toHaveCount(0);
    // 收款开关关着时（e2e 服务的情形），待批准卡片按钮区上方
    // 有一行说明（#1854）：暂不支持在线批准，可以拒绝或走聊天。
    await expect(
      requester
        .locator("#variation")
        .getByText(
          "Approving additional payment online isn't available yet. You can reject it, or use Chat to talk it through with the worker.",
          { exact: true },
        ),
    ).toBeVisible();
    await expect(shown("NZ$120.00")).toBeVisible();
    await expect(shown("NZ$6.00")).toBeVisible();

    // 4b. 收款开关关着时入口仍拒（#2186，ADR 0018 先记待补付；#1993 拆
    //    1/3 起入口判定改用收款开关）：
    //    绕过 UI 在页面里同源 POST intent=approveVariation，开关关着时
    //    action 在调命令前回 503，不记 Top-up、不跳付款页；刷新后 Variation
    //    仍是待批准，「Reject」还在。
    const approveStatus = await requester.evaluate(async (jobId) => {
      const body = new FormData();
      body.set("intent", "approveVariation");
      const response = await fetch(`/requester/jobs/${jobId}`, {
        method: "POST",
        body,
        redirect: "manual",
      });
      return response.status;
    }, variationJob.id);
    expect(approveStatus).toBe(503);
    await requester.goto(`/requester/jobs/${variationJob.id}`);
    await expect(
      requester.getByRole("heading", { name: "Variation from the worker" }),
    ).toBeVisible();
    await expect(
      requester
        .locator("#variation")
        .getByRole("button", { name: "Reject" }),
    ).toBeVisible();
    await expect(
      requester.getByText("Approved additional amount"),
    ).toHaveCount(0);

    // 5. 批准（#602）：UI 按钮要收款开关打开，由测试进程直调真实
    //    approveVariation（support/flow 夹具的通行做法），断言批准后的展示：
    //    Job 价格 NZ$120.00、发布时 Service Fee NZ$6.00、已批准的追加
    //    金额 NZ$50.00、追加的 Service Fee NZ$2.50 四行分开，没有合并成
    //    一个数（ADR 0004 第 4 条）；待批准卡与按钮都消失。
    await approveVariationE2e("requester-1", variationAssignment.id);
    await requester.goto(`/requester/jobs/${variationJob.id}`);
    await expect(
      requester.getByText("Approved additional amount"),
    ).toBeVisible();
    await expect(shown("NZ$50.00")).toBeVisible();
    await expect(shown("NZ$2.50")).toBeVisible();
    await expect(shown("NZ$120.00")).toBeVisible();
    await expect(shown("NZ$6.00")).toBeVisible();
    await expect(
      requester.getByRole("heading", { name: "Variation from the worker" }),
    ).toHaveCount(0);
    await expect(
      requester.getByRole("button", { name: "Reject" }),
    ).toHaveCount(0);

    // #3012：已批准 Variation 一节在追加两行之下另有支付手续费行与本节
    //    小计（D3 每笔 Variation Top-up 单独收，按账本已收：5000 + 250 =
    //    5250，5250 × 2.7% = 141.75 → 142，加固定 30 分 = 172）。小计 =
    //    50.00 + 2.50 + 1.72 = 54.22，只合计本节；上方合计应付仍是发布
    //    口径 129.70（价格区也有 "Payment Fee"，是首付款那笔 NZ$3.70，
    //    所以标签与金额断言都要用 #variation 限定）。
    const variationSection = requester.locator("#variation");
    await expect(
      variationSection.getByText("Payment Fee", { exact: true }),
    ).toBeVisible();
    await expect(
      variationSection.getByText("Payment Fee", { exact: true }).locator(".."),
    ).toContainText("NZ$1.72");
    await expect(
      variationSection.getByText("Subtotal", { exact: true }),
    ).toBeVisible();
    await expect(
      variationSection.getByText("Subtotal", { exact: true }).locator(".."),
    ).toContainText("NZ$54.22");
    await expect(
      requester.getByText("Total due").locator(".."),
    ).toContainText("NZ$129.70");

    // #3012 交叉核对：价格区合计 + Variation 小计 = 运营 Job 资金流水
    //    「已收款」（首次付款 12970 + Variation Top-up 实付 5422 =
    //    18392）。这张单没有退款，资金流水页的收款合计就是两笔之和。
    const finance = await ledgerFinance(ledgerFinancePage!);
    await finance.goto(`/operator/jobs/${variationJob.id}/ledger`);
    expect(
      await ledgerTotalsRowCents(ledgerTotalsCard(finance), "Collected"),
    ).toBe(18_392);

    // 中英文都要有（#3012）：中文同一张页面断言「支付手续费」「小计」、
    //    「合计应付」+ 小计与资金流水「收款合计」相等，断言完两个页面
    //    都切回英文（不把 zh-CN 漏给后面的步骤，写法同 #3007）。
    await switchLang(requester, "zh-CN", `/requester/jobs/${variationJob.id}`);
    await expect(
      variationSection.getByText("支付手续费", { exact: true }).locator(".."),
    ).toContainText("NZ$1.72");
    await expect(
      variationSection.getByText("小计", { exact: true }).locator(".."),
    ).toContainText("NZ$54.22");
    await expect(
      requester.getByText("合计应付").locator(".."),
    ).toContainText("NZ$129.70");
    await switchLang(
      finance,
      "zh-CN",
      `/operator/jobs/${variationJob.id}/ledger`,
    );
    expect(
      await ledgerTotalsRowCents(ledgerTotalsCard(finance), "收款合计"),
    ).toBe(18_392);
    await switchLang(finance, "en", `/operator/jobs/${variationJob.id}/ledger`);
    await switchLang(requester, "en", `/requester/jobs/${variationJob.id}`);

    // Worker 视图（#3012）：Variation 金额可见（先断言存在），页面没有
    //    "Payment Fee"——Worker 不展示平台收费。
    await page.goto(`/worker/assignments/${variationAssignment.id}`);
    await expect(
      page.getByText("NZ$50.00").filter({ visible: true }).first(),
    ).toBeVisible();
    await expect(page.getByText("Payment Fee")).toHaveCount(0);

    // 6. Worker 再提一条 NZ$20：Requester 在 UI 点「Reject」（拒绝不动
    //    钱、不要网关）→ 卡片变「Rejected」、无按钮；卡上保留被拒金额
    //    （#769 验收：写明被拒的是哪一笔），追加 Service Fee 行消失；已
    //    批准的两行与发布时 Service Fee 保持原值（拒绝不记账）。
    await page.goto(`/worker/assignments/${variationAssignment.id}`);
    await page.locator('input[name="variationAmount"]').fill("20");
    await page
      .locator('textarea[name="variationNote"]')
      .fill("Second small extra part.");
    await page.getByRole("button", { name: "Send for approval" }).click();
    await expect(
      page.getByRole("heading", { name: "Variation awaiting approval" }),
    ).toBeVisible();

    await requester.goto(`/requester/jobs/${variationJob.id}`);
    await expect(shown("NZ$20.00")).toBeVisible();
    await expect(shown("NZ$1.00")).toBeVisible();
    await requester.getByRole("button", { name: "Reject" }).click();
    await expect(requester.getByText("Rejected")).toBeVisible();
    // 拒绝后锚点仍在、仍然恰好一个，「已拒绝」在锚点里（#1534 拆 2/9）
    await expect(requester.locator("#variation")).toHaveCount(1);
    await expect(
      requester.locator("#variation").getByText("Rejected"),
    ).toBeVisible();
    await expect(
      requester.getByRole("button", { name: "Reject" }),
    ).toHaveCount(0);
    await expect(shown("NZ$20.00")).toHaveCount(1);
    await expect(shown("NZ$1.00")).toHaveCount(0);
    await expect(shown("NZ$50.00")).toBeVisible();
    await expect(shown("NZ$2.50")).toBeVisible();
    await expect(shown("NZ$6.00")).toBeVisible();

    // 7. 原文是 zh-CN、带英文版本的 Variation（#809 拆 3/3）：e2e 的翻译
    //    上游是回 503 的桩（#1359），UI 上用中文提出会被 #932 拒（拿不到
    //    英文版本），由
    //    测试进程直调真实 proposeVariation 显式带 noteEn。两页都以英文
    //    为准：主文字是英文版本、带「The English version is binding.」
    //    标注，中文原文收进「Original」展开区（en 阅读者不翻原文，没有
    //    「Machine translated」，英文不重复出现）。
    await proposeVariationWithNoteEn("worker-1", variationAssignment.id, {
      amount: 30,
      note: "需要把沙发搬上三楼。",
      noteEn: "Carry the sofa up to the third floor.",
    });
    await page.goto(`/worker/assignments/${variationAssignment.id}`);
    await expect(
      page.getByRole("heading", { name: "Variation awaiting approval" }),
    ).toBeVisible();
    await expect(
      page.getByText("Carry the sofa up to the third floor."),
    ).toBeVisible();
    await expect(
      page.getByText("The English version is binding.", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Machine translated")).toHaveCount(0);
    // 「Original」点击区在 393 宽手机视口下至少 44px（#3563，接 #3561）：
    // 量 summary 的实际高度；点它下沿（文字行外、44px 框内）也能展开，
    // 再点上沿收起。
    const workerViewport = page.viewportSize();
    await page.setViewportSize({ width: 393, height: 852 });
    try {
      const workerOriginal = page.getByText("Original", { exact: true });
      const workerBox = await workerOriginal.boundingBox();
      expect(workerBox?.height ?? 0).toBeGreaterThanOrEqual(44);
      await workerOriginal.click({
        position: { x: 10, y: (workerBox?.height ?? 44) - 3 },
      });
      await expect(page.getByText("需要把沙发搬上三楼。")).toBeVisible();
      await workerOriginal.click({ position: { x: 10, y: 3 } });
      await expect(page.getByText("需要把沙发搬上三楼。")).toBeHidden();
      await workerOriginal.click();
      await expect(page.getByText("需要把沙发搬上三楼。")).toBeVisible();
    } finally {
      if (workerViewport) await page.setViewportSize(workerViewport);
    }

    await requester.goto(`/requester/jobs/${variationJob.id}`);
    await expect(
      requester.getByRole("heading", { name: "Variation from the worker" }),
    ).toBeVisible();
    // 已批准金额区与待批准卡片同时显示（先批准过一笔、又提一笔）：锚点
    // 仍恰好一个、落在待批准卡片上（#1534 拆 2/9 的优先级）
    await expect(requester.locator("#variation")).toHaveCount(1);
    await expect(
      requester.locator("#variation").getByRole("button", { name: "Reject" }),
    ).toBeVisible();
    await expect(
      requester.getByText("Carry the sofa up to the third floor."),
    ).toBeVisible();
    await expect(
      requester.getByText("The English version is binding.", { exact: true }),
    ).toBeVisible();
    await expect(requester.getByText("Machine translated")).toHaveCount(0);
    // Requester 详情用同一个 VariationNoteText，点击区一起是 44px（#3563）。
    const requesterOriginal = requester.getByText("Original", { exact: true });
    expect(
      (await requesterOriginal.boundingBox())?.height ?? 0,
    ).toBeGreaterThanOrEqual(44);
    await requesterOriginal.click();
    await expect(requester.getByText("需要把沙发搬上三楼。")).toBeVisible();
    // 价格区的支付手续费只取首次付款（#2994）：第 5 步批准后账本多了一条
    // Variation Payment Fee（172），价格区仍是 NZ$3.70、合计 NZ$129.70。
    await expect(
      requester.getByText("Payment Fee", { exact: true }).first().locator(".."),
    ).toContainText("NZ$3.70");
    await expect(
      requester.getByText("Total due", { exact: true }).first().locator(".."),
    ).toContainText("NZ$129.70");
    // 第二张待批准卡（NZ$0.30）：追加 Service Fee NZ$0.02，支付手续费
    // (30 + 2) × 2.7% 取 1、加 30 得 NZ$0.31，合计 NZ$0.63。
    const sofaCard = requester.locator("#variation");
    await expect(
      sofaCard.getByText("Additional Service Fee", { exact: true }).locator(".."),
    ).toContainText("NZ$0.02");
    await expect(
      sofaCard.getByText("Payment Fee", { exact: true }).locator(".."),
    ).toContainText("NZ$0.31");
    await expect(
      sofaCard.getByText("Total due", { exact: true }).locator(".."),
    ).toContainText("NZ$0.63");
  });

  // 跨 Assignment 的已批准 Variation 一节（#3014）：A1 批过一笔 NZ$30.00
  // 后开工前放弃（Job 回 open，A1 那笔不延续到新 Assignment），A2 再批
  // 一笔 NZ$50.00。本节三项都只算当前 Assignment（A2）那一批：追加金额
  // NZ$50.00、追加 Service Fee NZ$2.50（不是全单 1.50 + 2.50 = 4.00）、
  // 支付手续费 NZ$1.72（不是全单 1.15 + 1.72 = 2.87），小计 NZ$54.22 =
  // A2 那笔 Top-up PaymentIntent。价格区发布 Service Fee 仍是 NZ$6.00
  // （A1 的追加 Service Fee 不混进来）。接单用两个专用 Worker（放弃要扣
  // Reliability，不动 worker-1/worker-2）；收尾 A2 留在岗、Job
  // 不取消（见收尾注释）。
  test("跨 Assignment 已批准 Variation：金额、Service Fee、支付手续费只算当前 Assignment，小计等于实际扣款（#3014）", async () => {
    const workers = [];
    for (const phone of ["+642100030141", "+642100030142"]) {
      const worker = await repo.createUser({ phone, role: "worker" });
      await repo.saveWorkerProfile({
        userId: worker.id,
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
        categoryIds: ["general-repair"],
        equipment: [...EQUIPMENT_IDS],
      });
      workers.push(worker);
    }
    const [first, second] = workers;
    const job = await publishE2eJob(
      "requester-1",
      "E2E cross-assignment variation job",
    );
    const a1 = await grabAndCheckIn(first!.id, job.id);
    await proposeVariation(first!.id, a1.id, {
      amount: 3000,
      note: "Extra parts needed.",
    });
    await approveVariationE2e("requester-1", a1.id);
    await abandon(first!.id, a1.id);
    const a2 = await grabAndCheckIn(second!.id, job.id);
    await proposeVariation(second!.id, a2.id, {
      amount: 5000,
      note: "Replace the tap washer.",
    });
    await approveVariationE2e("requester-1", a2.id);

    const requester = requesterPage!;
    // 单跑（-g 过滤）时共用页面没有会话（302），先补登。
    const probe = await requester.request.get(`/requester/jobs/${job.id}`, {
      maxRedirects: 0,
    });
    if (probe.status() === 302) {
      await login(requester, REQUESTER_PHONE, `/requester/jobs/${job.id}`);
    }
    await requester.goto(`/requester/jobs/${job.id}`);
    const section = requester.locator("#variation");
    await expect(
      section.getByText("Approved additional amount").locator(".."),
    ).toContainText("NZ$50.00");
    await expect(
      section
        .getByText("Additional Service Fee", { exact: true })
        .locator(".."),
    ).toContainText("NZ$2.50");
    await expect(
      section.getByText("Payment Fee", { exact: true }).locator(".."),
    ).toContainText("NZ$1.72");
    await expect(
      section.getByText("Subtotal", { exact: true }).locator(".."),
    ).toContainText("NZ$54.22");
    // 价格区：发布 Service Fee 仍是 NZ$6.00，合计应付仍是发布口径。
    await expect(
      requester.getByText("Service Fee", { exact: true }).first().locator(".."),
    ).toContainText("NZ$6.00");
    await expect(
      requester.getByText("Total due", { exact: true }).first().locator(".."),
    ).toContainText("NZ$129.70");

    // 收尾不取消：A1 那笔追加金额滞留在 SECURED（#3015），cancelJob 的
    // 「SECURED 净额 = Job 价格」检查会拒；A2 留在专用 Worker 名下签到中，
    // 不回 open、不进 worker-1/worker-2 的可抢列表。
  });

  // 开始前放弃退回的 Variation（#3049，#3015 拆 2/4，票面 Browser check）：
  // A1 签到、批准并付款一笔 NZ$30.00 的 Variation 后在 Time Window 开始
  // 前放弃，#3048 写三条退款分录（追加金额 NZ$30.00、追加 Service Fee
  // NZ$1.50、追加支付手续费 NZ$1.15，数值同上面 #3014 用例的 A1）。
  // 1. 从「我的 Job」点进详情：「Variation refunds」卡三行加合计 NZ$32.65，
  //    派发前各行「Refund processing」；
  // 2. advanceRefunds 后各行「Refunded」；
  // 3. A2 再 Grab 并批 NZ$50.00：「已批准 Variation」一节小计只算 A2
  //    （NZ$54.22），A1 那笔 NZ$30.00 另列一行带标签、不进小计；
  // 4. 切中文：卡片标题、三行与标签为中文，测完切回英文（requester-1
  //    是共用账号，后面用例按英文断言）。
  // 两个专用 Worker（放弃扣 Reliability，不动 worker-1/worker-2）；收尾
  // 不取消，理由同 #3014 用例。
  test("开始前放弃退回的 Variation：详情页 Variation 退款卡三行与合计、处理中→已退，已批准一节 A1 那笔带「已退款」标签不进小计，中英文（#3049）", async () => {
    const workers = [];
    for (const phone of ["+642100030491", "+642100030492"]) {
      const worker =
        (await repo.getUserByPhone(phone)) ??
        (await repo.createUser({ phone, role: "worker" }));
      await repo.saveWorkerProfile({
        userId: worker.id,
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
        categoryIds: ["general-repair"],
        equipment: [...EQUIPMENT_IDS],
      });
      workers.push(worker);
    }
    const [first, second] = workers;
    const title = "E2E variation abandonment refund job";
    const job = await publishE2eJob("requester-1", title);
    const a1 = await grabAndCheckIn(first!.id, job.id);
    await proposeVariation(first!.id, a1.id, {
      amount: 3000,
      note: "Extra parts needed.",
    });
    await approveVariationE2e("requester-1", a1.id);
    await abandon(first!.id, a1.id);

    const requester = requesterPage!;
    // 单跑（-g 过滤）时共用页面没有会话（302），先补登。
    const probe = await requester.request.get("/requester/jobs", {
      maxRedirects: 0,
    });
    if (probe.status() === 302) {
      await login(requester, REQUESTER_PHONE, "/requester/jobs");
    }

    // 1. 从「我的 Job」进入详情，退款派发前各行「Refund processing」。
    await requester.goto("/requester/jobs");
    await requester.getByRole("link", { name: title, exact: true }).click();
    await expect(requester).toHaveURL(`/requester/jobs/${job.id}`);
    const cardHeading = requester.getByRole("heading", {
      name: "Variation refunds",
      exact: true,
    });
    await expect(cardHeading).toHaveCount(1);
    const card = cardHeading.locator("..");
    const cardRow = (label: string) =>
      card.getByText(label, { exact: true }).locator("..");
    for (const [label, amount] of [
      ["Variation amount", "NZ$30.00"],
      ["Variation Service Fee", "NZ$1.50"],
      ["Variation Payment Fee", "NZ$1.15"],
    ] as const) {
      await expect(cardRow(label)).toContainText("Refund processing");
      await expect(cardRow(label)).toContainText(amount);
    }
    await expect(cardRow("Refund total")).toContainText("NZ$32.65");

    // 2. 派发退款（桩回 succeeded）后各行「Refunded」，金额不变。
    await advanceRefunds();
    await requester.reload();
    for (const [label, amount] of [
      ["Variation amount", "NZ$30.00"],
      ["Variation Service Fee", "NZ$1.50"],
      ["Variation Payment Fee", "NZ$1.15"],
    ] as const) {
      await expect(cardRow(label)).toContainText("Refunded");
      await expect(cardRow(label)).not.toContainText("Refund processing");
      await expect(cardRow(label)).toContainText(amount);
    }
    await expect(cardRow("Refund total")).toContainText("NZ$32.65");

    // 3. A2 再 Grab 并批一笔 NZ$50.00：小计只算 A2，A1 那笔带标签另列。
    const a2 = await grabAndCheckIn(second!.id, job.id);
    await proposeVariation(second!.id, a2.id, {
      amount: 5000,
      note: "Replace the tap washer.",
    });
    await approveVariationE2e("requester-1", a2.id);
    await requester.reload();
    const section = requester.locator("#variation");
    await expect(
      section.getByText("Approved additional amount").locator(".."),
    ).toContainText("NZ$50.00");
    await expect(
      section.getByText("Subtotal", { exact: true }).locator(".."),
    ).toContainText("NZ$54.22");
    const refundedRow = section
      .getByText("Refunded (worker abandoned before start)", { exact: true })
      .locator("..");
    await expect(refundedRow).toHaveCount(1);
    await expect(refundedRow).toContainText("NZ$30.00");

    // 4. 切中文：卡片标题、三行文案与标签为中文；测完切回英文。
    try {
      await switchLang(requester, "zh-CN", `/requester/jobs/${job.id}`);
      const zhHeading = requester.getByRole("heading", {
        name: "Variation 退款",
        exact: true,
      });
      await expect(zhHeading).toHaveCount(1);
      const zhCard = zhHeading.locator("..");
      for (const label of ["Variation 金额", "Variation 平台服务费", "Variation 支付手续费"]) {
        await expect(
          zhCard.getByText(label, { exact: true }).locator(".."),
        ).toContainText("已退");
      }
      await expect(
        zhCard.getByText("退款合计", { exact: true }).locator(".."),
      ).toContainText("NZ$32.65");
      await expect(
        requester
          .locator("#variation")
          .getByText("已退款（工人开工前放弃）", { exact: true })
          .locator(".."),
      ).toContainText("NZ$30.00");
    } finally {
      await switchLang(requester, "en", `/requester/jobs/${job.id}`);
    }
  });

  // Variation 批准 / 拒绝后通知 Worker，Assignment 详情显示「已批准」
  //（#1780，票面 Browser check）：独立新工单（不动主链路）。批准要网关，
  // UI 的「Approve」在 e2e 生产构建里不渲染，由测试进程直调真实
  // approveVariation，但站内通知照生产组装写进同一个库
  //（approveVariationWithInboxE2e），并断言短信出口 0 条；拒绝走
  // Requester 页面的「Reject」按钮（服务端真实通知渠道）。接单的是本
  // 用例现建的 Worker：这张单停在 checkedIn、带已批准的追加金额，用
  // worker-1 / worker-2 会改掉后面收入页用例的锁定金额。
  test("Variation 批准 / 拒绝后 Worker 收到站内通知，点开 Assignment 详情显示「已批准」（#1780）", async ({
    browser,
  }) => {
    const requester = requesterPage!;
    const notifyWorkerPhone = "+64211780001";
    const notifyWorker = await repo.createUser({
      phone: notifyWorkerPhone,
      role: "worker",
    });
    const workerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await workerContext.newPage();
    try {
      await login(page, notifyWorkerPhone, "/worker/jobs");
      const jobTitle = "E2E variation notify job";
      const notifyJob = await publishE2eJob("requester-1", jobTitle);
      const notifyAssignment = await grabAndCheckIn(
        notifyWorker.id,
        notifyJob.id,
      );
      const assignmentPath = `/worker/assignments/${notifyAssignment.id}`;
      await proposeVariation(notifyWorker.id, notifyAssignment.id, {
        amount: 4000,
        note: "Extra wall anchors needed.",
      });

      // 1. Requester 详情页先有待批准卡；批准后待批准卡消失，短信 0 条。
      await requester.goto(`/requester/jobs/${notifyJob.id}`);
      await expect(
        requester.getByRole("heading", { name: "Variation from the worker" }),
      ).toBeVisible();
      const { smsSent } = await approveVariationWithInboxE2e(
        "requester-1",
        notifyAssignment.id,
      );
      expect(smsSent).toBe(0);
      await requester.goto(`/requester/jobs/${notifyJob.id}`);
      await expect(requester.getByText("Approved additional amount")).toBeVisible();
      await expect(
        requester.getByRole("heading", { name: "Variation from the worker" }),
      ).toHaveCount(0);

      // 2. Worker 通知页：一条带 Job 标题的「已批准」通知。
      await page.goto("/worker/notifications");
      const approvedItem = page.getByRole("button", {
        name: `The Variation for job "${jobTitle}" was approved.`,
      });
      await expect(approvedItem).toHaveCount(1);

      // 3. 点开：跳到 Assignment 详情，「已批准」卡片（h3）恰好一个、带金额。
      await approvedItem.click();
      await expect(page).toHaveURL(assignmentPath);
      const approvedHeading = page.getByRole("heading", {
        level: 3,
        name: "Variation approved",
      });
      await expect(approvedHeading).toHaveCount(1);
      await expect(approvedHeading).toBeVisible();
      await expect(page.getByText("NZ$40.00")).toBeVisible();

      // 4. 再提一条：待批准卡出现，「已批准」卡片消失（最后一条是 pending）。
      await page.locator('input[name="variationAmount"]').fill("15");
      await page.locator('textarea[name="variationNote"]').fill("Second extra part.");
      await page.getByRole("button", { name: "Send for approval" }).click();
      await expect(
        page.getByRole("heading", { name: "Variation awaiting approval" }),
      ).toBeVisible();
      await expect(approvedHeading).toHaveCount(0);

      // 5. Requester 在页面上拒绝：Worker 收到「已拒绝」通知，点开后
      //    只有被拒卡片，没有「已批准」卡片。
      await requester.goto(`/requester/jobs/${notifyJob.id}`);
      await requester.getByRole("button", { name: "Reject" }).click();
      await expect(requester.getByRole("button", { name: "Reject" })).toHaveCount(0);
      await page.goto("/worker/notifications");
      const rejectedItem = page.getByRole("button", {
        name: `The Variation for job "${jobTitle}" was rejected.`,
      });
      await expect(rejectedItem).toHaveCount(1);
      await rejectedItem.click();
      await expect(page).toHaveURL(assignmentPath);
      await expect(
        page.getByRole("heading", { level: 3, name: "Variation rejected" }),
      ).toHaveCount(1);
      await expect(approvedHeading).toHaveCount(0);
    } finally {
      await workerContext.close();
    }
  });

  // Variation 被拒绝 → 免责退出（#403 拆 2/2，票面 Browser check）：独立
  // 新工单（不动主链路）。提出 / 拒绝的 UI 路径已由上面 #399 / #602 的
  // 用例覆盖，这里直调命令把单推到「最后一条被拒」，专测 Worker 页的
  // 被拒提示、免责退出按钮（Call-out Fee 为 0 → 「不支付」）与 withdrawn
  // 终态（徽标、时间线、「我的工单」分段）。超时视为拒绝的路径要等 2
  // 小时，e2e 测不了，只在路由测试里覆盖。
  test("Variation 被拒绝 → Worker 免责退出（#403 拆 2/2）", async () => {
    const page = workerPage!;
    const withdrawJob = await publishE2eJob("requester-1", "E2E withdraw job");
    const withdrawAssignment = await grabAndCheckIn("worker-1", withdrawJob.id);
    await proposeVariation("worker-1", withdrawAssignment.id, {
      amount: 5000,
      note: "Need to replace the tap washer.",
    });
    await rejectVariation("requester-1", withdrawAssignment.id);

    // 1. 被拒后的 Worker 详情页：被拒提示、免责退出按钮（e2e 夹具的
    //    签到不带定位、早于时间窗 → Call-out Fee 为 0，注明不支付）、
    //    完工凭证表单（继续按原价做）与提出 Variation 的表单同时都在，
    //    待批准卡片不再显示。
    await page.goto(`/worker/assignments/${withdrawAssignment.id}`);
    await expect(
      page.getByRole("heading", { name: "Variation rejected" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Withdraw without penalty" }),
    ).toBeVisible();
    // 卡片里的「不支付」那句（VAR-006 起确认框关闭态也渲染同一句，DOM
    // 里有两处：卡片在前，first() 取卡片那份）。
    await expect(
      page
        .getByText("No Call-out Fee is paid for withdrawing.")
        .first(),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Submit evidence" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Send for approval" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Variation awaiting approval" }),
    ).toHaveCount(0);

    // 2. 点「免责退出」：先弹确认框（VAR-006，#3758），点确认才真正提交。
    //    提交后状态徽标变灰色 x-circle，文案是「Withdrawn without
    //    penalty · Job cancelled」（#3130），退出按钮与两张表单都消失；时间线前两步 done、其余 upcoming
    //    （withdrawn 没有 current 步）。
    await page.getByRole("button", { name: "Withdraw without penalty" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Confirm withdrawal" })
      .click();
    await expect(
      page.getByText("Withdrawn without penalty · Job cancelled", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Withdraw without penalty" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Submit evidence" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Send for approval" }),
    ).toHaveCount(0);
    const steps = page.locator("ol li");
    await expect(steps).toHaveCount(5);
    await expect(steps.nth(0)).toContainText("Grabbed");
    await expect(steps.nth(0).locator("p").nth(1)).toHaveText(
      /^\d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    );
    await expect(steps.nth(1)).toContainText("Checked in");
    await expect(steps.nth(1).locator("p").nth(1)).toHaveText(
      /^\d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    );
    await expect(steps.nth(2)).toContainText("Evidence submitted");
    await expect(steps.nth(2)).not.toHaveAttribute("aria-current");
    // 前两步 done、其余 upcoming：按节点图标的状态色断言（done 用
    // success、upcoming 用 muted；label / 时间也带 muted 类，不算进来）。
    await expect(page.locator("ol li svg.text-success")).toHaveCount(2);
    await expect(page.locator("ol li svg.text-muted-foreground")).toHaveCount(3);

    // 3. 「我的工单」：这张单归到已完成一段，徽标灰色 neutral 的
    //    Withdrawn，不在进行中。
    await page.goto("/worker/assignments");
    const card = page.locator(
      `a[href="/worker/assignments/${withdrawAssignment.id}"]`,
    );
    await expect(card).toBeVisible();
    await expect(card.getByText("Withdrawn", { exact: true })).toBeVisible();
    const inProgress = page.locator("section", {
      has: page.getByRole("heading", { name: "In progress" }),
    });
    await expect(
      inProgress.locator(`a[href="/worker/assignments/${withdrawAssignment.id}"]`),
    ).toHaveCount(0);
  });

  // Variation 到期未付款（#3763，票面 Browser check）：独立新工单、现建
  // Worker（单停在 checkedIn，不动 worker-1 / worker-2 的在岗数与收入）。
  // 这里专测 Worker 页的渲染：提出 Variation 后直接把最后一条的 status
  // 改成 expiredUnpaid（Core 真正写入它的到期推进与通知由
  // top-up-variation-scenario 与 marketplace 单测覆盖，#3762）：「已过期
  // （未付款）」卡片与说明中英文各一份，不出现被拒卡片；到期未付款同被拒
  // （#3762 起 Core 的 latestVariationCountsAsRejected 放开），所以免责
  // 退出按钮在。再改回 rejected，被拒卡片与免责退出按钮照旧、新卡片消失。
  test("Variation 到期未付款：Worker 详情页显示「已过期（未付款）」与免责退出按钮，不显示被拒卡片，中英文（#3763）", async ({
    browser,
  }) => {
    const expiredWorkerPhone = "+64213763001";
    const expiredWorker = await repo.createUser({
      phone: expiredWorkerPhone,
      role: "worker",
    });
    const workerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await workerContext.newPage();
    try {
      const expiredJob = await publishE2eJob(
        "requester-1",
        "E2E variation expired unpaid job",
      );
      const expiredAssignment = await grabAndCheckIn(
        expiredWorker.id,
        expiredJob.id,
      );
      await proposeVariation(expiredWorker.id, expiredAssignment.id, {
        amount: 5000,
        note: "Need extra shelving brackets.",
      });
      const setLatestVariationStatus = async (status: string) => {
        const result = await pool.query(
          `update assignments set variations = jsonb_set(
             variations,
             array[(jsonb_array_length(variations) - 1)::text, 'status'],
             to_jsonb($2::text)
           )
           where id = $1 and jsonb_array_length(variations) > 0`,
          [expiredAssignment.id, status],
        );
        expect(result.rowCount).toBe(1);
      };
      await setLatestVariationStatus("expiredUnpaid");
      const assignmentPath = `/worker/assignments/${expiredAssignment.id}`;
      await login(page, expiredWorkerPhone, assignmentPath);

      // 1. 英文：标题与说明各一份，没有被拒卡片；免责退出按钮在。
      const expiredHeadingEn = page.getByRole("heading", {
        level: 3,
        name: "Expired (unpaid)",
      });
      await expect(expiredHeadingEn).toHaveCount(1);
      await expect(expiredHeadingEn).toBeVisible();
      await expect(
        page.getByText(
          "The requester didn't pay in time. This extra work won't be paid — please don't continue.",
          { exact: true },
        ),
      ).toHaveCount(1);
      await expect(
        page.getByRole("heading", { name: "Variation rejected" }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Withdraw without penalty" }),
      ).toHaveCount(1);

      // 2. 切到中文：「已过期（未付款）」与「不会付款，请勿继续」说明。
      await switchLang(page, "zh-CN", assignmentPath);
      const expiredHeadingZh = page.getByRole("heading", {
        level: 3,
        name: "已过期（未付款）",
      });
      await expect(expiredHeadingZh).toHaveCount(1);
      await expect(expiredHeadingZh).toBeVisible();
      await expect(
        page.getByText(
          "发单方未在期限内付款，这部分追加工作不会付款，请勿继续。",
          { exact: true },
        ),
      ).toHaveCount(1);
      await expect(
        page.getByRole("heading", { name: "Variation 已被拒绝" }),
      ).toHaveCount(0);
      await expect(page.getByRole("button", { name: "免责退出" })).toHaveCount(1);

      // 3. 最后一条改回 rejected：只剩原来的被拒卡片与免责退出按钮。
      await setLatestVariationStatus("rejected");
      await page.goto(assignmentPath);
      await expect(
        page.getByRole("heading", { level: 3, name: "Variation 已被拒绝" }),
      ).toBeVisible();
      await expect(page.getByRole("button", { name: "免责退出" })).toBeVisible();
      await expect(expiredHeadingZh).toHaveCount(0);
    } finally {
      await workerContext.close();
    }
  });

  // 放弃时待批准 Variation 改 rejected（#3321 浏览器验收沉淀）：现建 Worker
  //（放弃会扣 Reliability，不动 worker-1 的分数，下一用例要断言 95）夹具
  // 抢单签到（签到把窗口挪到 1 小时内，仍在开始前）、提出 Variation；UI 上
  // 看到待批准卡片后点「放弃这单」确认。放弃后列表卡片 Withdrawn；库里
  // 最后一条 Variation 是 rejected、带 respondedAt，Job 回 open。
  test("Worker 带待批准 Variation 放弃：Variation 改为 rejected、Job 回 open（#3321）", async ({
    browser,
  }) => {
    const worker = await repo.createUser({
      phone: ABANDON_VARIATION_WORKER_PHONE,
      role: "worker",
    });
    const job = await publishE2eJob("requester-1", "E2E abandon pending variation job");
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await proposeVariation(worker.id, assignment.id, {
      amount: 3000,
      note: "Extra green waste trailer load.",
    });

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, ABANDON_VARIATION_WORKER_PHONE, `/worker/assignments/${assignment.id}`);
      await expect(
        page.getByRole("heading", { name: "Variation awaiting approval" }),
      ).toBeVisible();

      // 弹窗按钮是纯 React onClick（hydrate 前点击直接丢，#3489）：login()
      // 等到 URL 就返回，标题是 SSR 出来的、可见不代表已 hydrate，先等水合
      // 接管再点（#3410 同因）。
      await waitForHydration(page);
      await page.getByRole("button", { name: "Abandon this assignment" }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Abandon this assignment" }).click();
      await expect(page).toHaveURL(/\/worker\/assignments\?abandoned=1$/);
      await expect(page.getByText("Assignment abandoned.")).toBeVisible();

      // 列表卡片 Withdrawn。不再开旧详情页：现建 Worker 没有 Service Area，
      // 放弃后 Job 回 open、不再是本单 Worker 例外，getJob 按不可见 404
      //（与 #3321 无关的既有可见性口径）。
      const card = page.locator(`a[href="/worker/assignments/${assignment.id}"]`);
      await expect(card.getByText("Withdrawn", { exact: true })).toBeVisible();

      const stored = await repo.getAssignment(assignment.id);
      expect(stored?.status).toBe("withdrawn");
      const last = stored?.variations.at(-1);
      expect(last?.status).toBe("rejected");
      expect(last?.respondedAt).toBeInstanceOf(Date);
      expect((await repo.getJob(job.id))?.status).toBe("open");
    } finally {
      await context.close();
    }
  });

  // Worker 放弃这单（#631 6/9，票面 Browser check 的主链路版）：夹具发布
  // （时间窗从明天起 → 距开工 ≥24 小时，轻度档）+ 夹具抢，UI 上打开
  // Assignment 详情点「放弃这单」→ 确认框显示轻度扣减文案 → 确认后 302
  // 到 /worker/assignments?abandoned=1 出现「已放弃」提示、这单不在
  // 进行中；再开旧详情页返回 200 显示 Withdrawn、时间线只有 Grabbed
  // done（#905）；Job 回 open，worker-2 的详情页按钮恢复 Grab this job。
  // #635 起另看「我的」页：Reliability 卡片记下这条轻度扣减。
  // 重度 / 最重两档与「开工后放弃会过期并退款」由路由测试覆盖（夹具
  // 的时间窗无法推进到开工后）。
  test("Worker 在 Assignment 详情放弃这单：确认框按档位提示，成功后列表显示已放弃（#631 6/9）", async () => {
    const page = workerPage!;
    const abandonJob = await publishE2eJob("requester-1", "E2E abandon job");
    const abandonAssignment = await grab("worker-1", abandonJob.id);

    // 1. 详情页有放弃入口；点开确认框，正文是轻度档文案（Reliability
    //    轻度扣减、不含「工单会过期」）。
    await page.goto(`/worker/assignments/${abandonAssignment.id}`);
    await page
      .getByRole("button", { name: "Abandon this assignment" })
      .click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText(
        "take a light deduction from your Reliability score",
      ),
    ).toBeVisible();
    await expect(dialog).not.toContainText("will expire");

    // 2. 确认：提交 intent=abandon，302 到 /worker/assignments?abandoned=1，
    //    顶部出现「已放弃」提示（旧详情页的验证在下面第 4 步）。
    await dialog
      .getByRole("button", { name: "Abandon this assignment" })
      .click();
    await expect(page).toHaveURL(/\/worker\/assignments\?abandoned=1$/);
    await expect(page.getByText("Assignment abandoned.")).toBeVisible();

    // 3. 这单不在进行中：归到已完成一段，徽章 Withdrawn。
    const card = page.locator(
      `a[href="/worker/assignments/${abandonAssignment.id}"]`,
    );
    await expect(card).toBeVisible();
    await expect(card.getByText("Withdrawn", { exact: true })).toBeVisible();
    const inProgress = page.locator("section", {
      has: page.getByRole("heading", { name: "In progress" }),
    });
    await expect(
      inProgress.locator(
        `a[href="/worker/assignments/${abandonAssignment.id}"]`,
      ),
    ).toHaveCount(0);

    // 4. （#905）原 Worker 再开旧详情页返回 200：状态是 Withdrawn、没有
    //    放弃入口；时间线只有 Grabbed 是 done（签到从没发生过，Checked
    //    in 不是 done），也没有 current 步。
    await page.goto(`/worker/assignments/${abandonAssignment.id}`);
    await expect(page.getByText("Withdrawn", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Abandon this assignment" }),
    ).toHaveCount(0);
    const steps = page.locator("ol li");
    await expect(steps).toHaveCount(5);
    await expect(steps.nth(0)).toContainText("Grabbed");
    await expect(steps.nth(0).locator("p").nth(1)).toHaveText(
      /^\d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    );
    await expect(steps.nth(1)).toContainText("Checked in");
    await expect(steps.nth(1)).not.toHaveAttribute("aria-current");
    await expect(page.locator("ol li svg.text-success")).toHaveCount(1);
    await expect(page.locator("ol li svg.text-muted-foreground")).toHaveCount(
      4,
    );

    // 5. Job 回 open：worker-2 的可抢详情页按钮恢复 Grab this job
    //    （放弃前是禁用的 Already grabbed）。
    const other = worker2Page!;
    await other.goto(`/worker/jobs/${abandonJob.id}`);
    await expect(
      other.getByRole("button", { name: "Grab this job" }),
    ).toBeEnabled();

    // 6. （#635）放弃的扣分进「我的」页：/worker/me 的 Reliability 卡片
    //    显示 95 分（100 − 轻度 5）、阈值 60、一条轻度放弃 −5（日期是
    //    新西兰当天），且无暂停 / 过低提示。暂停与低分两态由路由测试
    //    覆盖（要连弃三单 / 败诉事件，主链路造不出来）。
    await page.goto("/worker/me");
    const reliabilityCard = page
      .getByRole("heading", { level: 2, name: "Reliability", exact: true })
      .locator("..");
    await expect(reliabilityCard).toContainText("Reliability score");
    await expect(reliabilityCard).toContainText("95");
    await expect(reliabilityCard).toContainText("Minimum score to grab");
    await expect(reliabilityCard).toContainText("60");
    await expect(reliabilityCard).toContainText(
      `Light abandonment · ${formatDayKey(localDayKey(new Date()), "en")} · −5`,
    );
    await expect(
      reliabilityCard.getByText("too low to grab jobs"),
    ).toHaveCount(0);
    await expect(
      reliabilityCard.getByText("can't grab new jobs"),
    ).toHaveCount(0);

    // 7. （#1160）同一页的 Tier 卡片：当前档 Newcomer，并发上限是
    //    run.ts 放宽后的 10 不是默认 3——上限按 tierForWorker 顺带带回
    //    的当前档规则算（#1160 起「我的」页只读一次 Tier 规则），丢了
    //    规则会回落默认 3，这条断言就红。行定位写法同 #489 用例的 stat。
    const tierCard = page.getByRole("region", { name: "Tier", exact: true });
    // dd 在 Playwright 里不能按可访问名称取（definition 角色禁止命名），
    // 按「直接子 dt 整串等于标签」的那一行取它的 dd。
    const stat = (label: string) =>
      tierCard.locator(`div:has(> dt:text-is("${label}")) > dd`);
    await expect(stat("Current tier")).toHaveText("Newcomer");
    await expect(stat("Concurrent job limit")).toHaveText("10");
  });

  // No-show 计入 Reliability（#2548 票面 Browser check 的主链路版）：专门
  // 的 Worker（不动 worker-1 的分数，后面的用例还要它能 Grab）夹具抢一单，
  // 再照 no-show-rule 的写法把这条 Assignment 转 withdrawn、写 noShowAt
  // （主链路推进不到宽限截止，规则本身由单测覆盖）。「我的」页 Reliability
  // 卡片：分数 100 − 40 = 60，扣分记录恰好一条「No-show · 日期 · −40」；
  // 切到中文同一行仍是 No-show 与 −40。
  test("「我的」页 Reliability：No-show 扣 40，明细一行 No-show −40，中英文（#2548）", async ({
    browser,
  }) => {
    const worker = await repo.createUser({
      phone: "+64210025481",
      role: "worker",
    });
    const job = await publishE2eJob("requester-1", "E2E no-show reliability job");
    const assignment = await grab(worker.id, job.id);
    await repo.transitionAssignment(
      { ...assignment, status: "withdrawn", noShowAt: new Date() },
      preconditionOf("grabbed", assignment),
    );

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210025481", "/worker/me");
      const card = page
        .getByRole("heading", { level: 2, name: "Reliability", exact: true })
        .locator("..");
      const rows = card.locator("li");
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toHaveText(
        `No-show · ${formatDayKey(localDayKey(new Date()), "en")} · −40`,
      );
      await expect(card).toContainText("60");

      await switchLang(page, "zh-CN", "/worker/me");
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      const zhRows = page
        .getByRole("heading", { level: 2, name: "Reliability", exact: true })
        .locator("..")
        .locator("li");
      await expect(zhRows).toHaveCount(1);
      await expect(zhRows.first()).toHaveText(
        `No-show · ${formatDayKey(localDayKey(new Date()), "zh-CN")} · −40`,
      );
    } finally {
      await context.close();
    }
  });

  // Reliability 明细按时间倒序（#2693 票面 Browser check）：现建 Worker
  // （不动 worker-1 / worker-2 的分数），直插三条不同日期的 Recovery 扣分
  //（写法照 #1048 用例；表无外键），插入顺序故意打乱成 前 2 天、前 3 天、
  // 前 1 天。「我的」页明细恰好三行，按元素断言顺序：最近一天在第一行、
  // 最早一天在最后一行。
  test("「我的」页 Reliability 明细按事件时间倒序：最新在前（#2693）", async ({
    browser,
  }) => {
    const worker = await repo.createUser({
      phone: "+64210026931",
      role: "worker",
    });
    const DAY = 24 * 60 * 60 * 1000;
    const daysAgo = (n: number) => new Date(Date.now() - n * DAY);
    await pool.query(
      `insert into warranty_recovery_events (claim_id, worker_id, cause, source, at)
       values ('e2e-2693-b', $1, 'timedOut', 'guarantee', $2),
              ('e2e-2693-a', $1, 'refused', 'guarantee', $3),
              ('e2e-2693-c', $1, 'timedOut', 'guarantee', $4)`,
      [worker.id, daysAgo(2), daysAgo(3), daysAgo(1)],
    );

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210026931", "/worker/me");
      const rows = page
        .getByRole("heading", { level: 2, name: "Reliability", exact: true })
        .locator("..")
        .locator("li");
      const day = (n: number) => formatDayKey(localDayKey(daysAgo(n)), "en");
      await expect(rows).toHaveText([
        `Warranty repair timed out · ${day(1)} · −10`,
        `Warranty repair timed out · ${day(2)} · −10`,
        `Warranty repair refused · ${day(3)} · −20`,
      ]);
    } finally {
      await context.close();
    }
  });

  // 「我的」页表单报错关联到控件（#3695 浏览器验收沉淀，WRK-025/026）：
  // 现建一个没写资料的 Worker（不动种子 Worker）。短信偏好卡片直接保存：
  // action 回 profileRequired，短信 <form> 的 aria-describedby 指向这条
  // 提示（恰好一个元素），三个短信输入框不带 aria-invalid。资料表单半径
  // 填 999 保存：半径框 aria-invalid="true"，aria-describedby 指向的最后
  // 一个元素是 outOfRange 文案。
  test("「我的」页报错关联：短信表单 profileRequired 由 form 的 aria-describedby 指向，半径 outOfRange 关联到半径框（#3695）", async ({
    browser,
  }) => {
    await repo.createUser({ phone: "+64210036951", role: "worker" });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210036951", "/worker/me");
      const describedText = (target: Locator) =>
        target.evaluate((el) =>
          (el.getAttribute("aria-describedby") ?? "")
            .split(/\s+/)
            .filter(Boolean)
            .map((id) => document.getElementById(id)?.textContent ?? ""),
        );

      const smsForm = page.getByRole("form", { name: "Text alerts" });
      await expect(smsForm).not.toHaveAttribute("aria-describedby");
      await smsForm.getByRole("button", { name: "Save" }).click();
      const profileRequired =
        "Fill in your service area, categories and equipment above before setting text alerts.";
      await expect(smsForm.getByText(profileRequired)).toBeVisible();
      const smsErrorId = await smsForm.getAttribute("aria-describedby");
      expect(smsErrorId).toBeTruthy();
      await expect(page.locator(`[id="${smsErrorId}"]`)).toHaveCount(1);
      expect(await describedText(smsForm)).toEqual([profileRequired]);
      for (const label of [
        "Quiet hours start",
        "Quiet hours end",
        "Daily text limit",
      ]) {
        await expect(smsForm.getByLabel(label)).not.toHaveAttribute(
          "aria-invalid",
        );
      }

      const radius = page.getByLabel("Service radius (km)");
      await radius.fill("999");
      await radius
        .locator("xpath=ancestor::form")
        .getByRole("button", { name: "Save" })
        .click();
      await expect(radius).toHaveAttribute("aria-invalid", "true");
      await expect
        .poll(async () => (await describedText(radius)).at(-1))
        .toBe("The radius must be a whole number from 1 to 200.");
    } finally {
      await context.close();
    }
  });

  // Reliability 只读本人的 Assignment（#3356 浏览器验收沉淀，#3299）：
  // getReliability 改走 listAssignmentsForWorker 后，别人的扣分行不能
  // 算到自己头上、自己的也不能漏。两个现建 Worker（不动 worker-1 /
  // worker-2）各夹具抢一单，只给 B 记 No-show（写法同 #2548 用例）。
  // A 的「我的」页 Reliability 100、没有扣分行，抢单列表照常 200 能打开；
  // B 的 60、恰好一行 No-show −40。
  test("Reliability 只算本人 Assignment：别的 Worker 的 No-show 不计入，抢单列表照常打开（#3356）", async ({
    browser,
  }) => {
    const workerA = await repo.createUser({
      phone: "+64210033561",
      role: "worker",
    });
    const workerB = await repo.createUser({
      phone: "+64210033562",
      role: "worker",
    });
    const jobA = await publishE2eJob("requester-1", "E2E 3356 reliability job A");
    const jobB = await publishE2eJob("requester-1", "E2E 3356 reliability job B");
    await grab(workerA.id, jobA.id);
    const assignmentB = await grab(workerB.id, jobB.id);
    await repo.transitionAssignment(
      { ...assignmentB, status: "withdrawn", noShowAt: new Date() },
      preconditionOf("grabbed", assignmentB),
    );

    const reliabilityCard = (page: Page) =>
      page
        .getByRole("heading", { level: 2, name: "Reliability", exact: true })
        .locator("..");
    const score = (page: Page) =>
      reliabilityCard(page).locator(
        'div:has(> dt:text-is("Reliability score")) > dd',
      );

    const contextA = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const pageA = await contextA.newPage();
    try {
      await login(pageA, "+64210033561", "/worker/me");
      await expect(score(pageA)).toHaveText("100");
      await expect(reliabilityCard(pageA).locator("li")).toHaveCount(0);
      const jobsResponse = await pageA.goto("/worker/jobs");
      expect(jobsResponse?.status()).toBe(200);
      await expect(
        pageA.getByRole("heading", { level: 1, name: "Jobs", exact: true }),
      ).toBeVisible();
    } finally {
      await contextA.close();
    }

    const contextB = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const pageB = await contextB.newPage();
    try {
      await login(pageB, "+64210033562", "/worker/me");
      await expect(score(pageB)).toHaveText("60");
      const rows = reliabilityCard(pageB).locator("li");
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toHaveText(
        `No-show · ${formatDayKey(localDayKey(new Date()), "en")} · −40`,
      );
    } finally {
      await contextB.close();
    }
  });

  // 已撤销的 No-show 显示在工人扣分记录里（#3311 票面 Browser check）：
  // 现建 Worker（不动共享账号的分数），判 No-show 后由 Worker 申诉、
  // 裁定误判成立（命令层，写法同 no-show-appeal 的「裁定维持」用例）。
  // 「我的」页分数回到 100，明细恰好一行，分值处是「已撤销，已还 40 分」
  // 而不是 −40，中英文各一。
  test("「我的」页 Reliability：No-show 误判成立后明细显示已撤销、已还 40 分，分数 100，中英文（#3311）", async ({
    browser,
  }) => {
    const worker = await repo.createUser({
      phone: "+64210033111",
      role: "worker",
    });
    const job = await publishE2eJob("requester-1", "E2E overturned no-show reliability job");
    const assignment = await grab(worker.id, job.id);
    await repo.transitionAssignment(
      { ...assignment, status: "withdrawn", noShowAt: new Date() },
      preconditionOf("grabbed", assignment),
    );
    await disputes().openNoShowAppeal(worker.id, assignment.id, {
      text: "I was there on time.",
      lang: "en",
    });
    const resolved = await new PostgresDisputeStore(pool).resolveNoShowAppeal(
      assignment.id,
      { verdict: "noShowOverturned", operatorId: "operator-2", at: new Date() },
    );
    expect(resolved?.noShowVerdict).toBe("noShowOverturned");

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210033111", "/worker/me");
      const card = page
        .getByRole("heading", { level: 2, name: "Reliability", exact: true })
        .locator("..");
      await expect(
        card.getByRole("definition").first(),
      ).toHaveText("100");
      await expect(card.locator("li")).toHaveText([
        `No-show · ${formatDayKey(localDayKey(new Date()), "en")} · Overturned, 40 points refunded`,
      ]);

      await switchLang(page, "zh-CN", "/worker/me");
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      await expect(
        page
          .getByRole("heading", { level: 2, name: "Reliability", exact: true })
          .locator("..")
          .locator("li"),
      ).toHaveText([
        `No-show · ${formatDayKey(localDayKey(new Date()), "zh-CN")} · 已撤销，已还 40 分`,
      ]);
    } finally {
      await context.close();
    }
  });

  // 运营工人详情的扣分记录（#3804 票面 Browser check，WRK-036/WRK-064）：
  // 接上一步的现建 Worker（已有一条误判成立的 No-show），再给它判一条
  // 正常 No-show（不申诉）。operator-2 打开 /operator/workers/<id>：
  // Reliability 表恰好两行，已撤销行种类格带「Overturned / 已撤销」徽章、
  // 各格是弱化 token 类；正常扣分行（−40）没有徽章、没有弱化类。中英文
  // 各一，结束时把 operatorPage 的语言恢复成进来时的样子。
  test("运营工人详情 Reliability：已撤销 No-show 行带「Overturned / 已撤销」徽章并弱化，正常扣分行没有，中英文（#3804）", async () => {
    const page = operatorPage!;
    const worker = await repo.getUserByPhone("+64210033111");
    expect(worker).toBeDefined();
    const job = await publishE2eJob("requester-1", "E2E plain no-show operator detail job");
    const assignment = await grab(worker!.id, job.id);
    await repo.transitionAssignment(
      { ...assignment, status: "withdrawn", noShowAt: new Date() },
      preconditionOf("grabbed", assignment),
    );

    const detailPath = `/operator/workers/${worker!.id}`;
    await page.goto(detailPath);
    if (page.url().includes("/login")) {
      await login(page, "+64210000005", detailPath);
    }
    const originalLang = await page.locator("html").getAttribute("lang");
    const today = localDayKey(new Date());

    for (const { lang, badge, refunded } of [
      { lang: "en", badge: "Overturned", refunded: "Overturned, 40 points refunded" },
      { lang: "zh-CN", badge: "已撤销", refunded: "已撤销，已还 40 分" },
    ] as const) {
      await switchLang(page, lang, detailPath);
      await expect(page.locator("html")).toHaveAttribute("lang", lang);
      const table = page
        .locator("div")
        .filter({
          has: page.getByRole("heading", { level: 2, name: "Reliability", exact: true }),
        })
        .filter({ has: page.getByRole("table") })
        .last()
        .getByRole("table");
      const rows = table.locator("tbody tr");
      await expect(rows).toHaveCount(2);

      const overturnedRow = rows.filter({ hasText: refunded });
      await expect(overturnedRow).toHaveCount(1);
      const overturnedCells = overturnedRow.getByRole("cell");
      await expect(overturnedCells.nth(0)).toContainText("No-show");
      await expect(
        overturnedCells.nth(0).getByText(badge, { exact: true }),
      ).toHaveCount(1);
      for (const index of [0, 1, 2]) {
        await expect(
          overturnedCells.nth(index).locator(":scope > .text-muted-foreground"),
        ).toHaveCount(1);
      }
      await expect(overturnedCells.nth(1)).toHaveText(formatDayKey(today, lang));

      const plainRow = rows.filter({ hasText: "−40" });
      await expect(plainRow).toHaveCount(1);
      const plainCells = plainRow.getByRole("cell");
      await expect(plainCells.nth(0)).toHaveText("No-show");
      await expect(plainRow.getByText(badge, { exact: true })).toHaveCount(0);
      await expect(plainRow.locator(".text-muted-foreground")).toHaveCount(0);
    }

    if (originalLang !== "zh-CN") {
      await switchLang(page, "en", detailPath);
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
    }
  });

  // 开始后放弃通知 Requester（#1825 浏览器验收沉淀，真实触发）：夹具发一张
  // Time Window 3 秒后就开的单，由现建 Worker 抢（理由同免责退出用例：
  // withdrawn Assignment 会进 Worker 的列表、不共用 worker-1，也避开
  // worker-1 其他单的时间窗重叠），等真实墙钟越过 start 后在 UI 上放弃
  //（确认框是「工单会过期」的最重档文案）。Job 转 expired，requester-1
  // 恰好收到一条 assignmentAbandonedExpired、没有 assignmentAbandoned；
  // 通知页 en / zh-CN 文案带标题、写明已过期不会重新开放，点开到 Job
  // 详情、徽章 Expired。用例结束把这条通知标已读，不影响后面步骤的未读数。
  test("Worker 开始后放弃：Job 过期，requester-1 收到「已过期、不会重新开放」站内通知并跳到 Job 详情（#1825）", async ({
    browser,
  }) => {
    const title = "E2E abandon after start job";
    const job = await publishE2eJobWithOpenWindow("requester-1", title);
    const grabber = await repo.createUser({
      phone: "+64210000085",
      role: "worker",
    });
    const assignment = await grab(grabber.id, job.id);
    await expect
      .poll(() => Date.now())
      .toBeGreaterThan(job.timeWindow.start.getTime());

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const workerTab = await context.newPage();
    try {
      await login(
        workerTab,
        "+64210000085",
        `/worker/assignments/${assignment.id}`,
      );
      // networkidle 等 JS 加载完、hydration 结束再点（写法同 #3082）：登录跳转
      // 后立刻点，onClick 还没挂上，确认框不弹（#3278 分片后稳定复现）。
      await workerTab.waitForLoadState("networkidle");
      await workerTab
        .getByRole("button", { name: "Abandon this assignment" })
        .click();
      const dialog = workerTab.getByRole("dialog");
      await expect(dialog).toContainText("this job will expire");
      await dialog
        .getByRole("button", { name: "Abandon this assignment" })
        .click();
      await expect(workerTab).toHaveURL(/\/worker\/assignments\?abandoned=1$/);
    } finally {
      await context.close();
    }

    const { rows } = await pool.query<{ id: string; kind: string }>(
      `select id, kind from notifications
        where user_id = 'requester-1' and params->>'jobId' = $1`,
      [job.id],
    );
    expect(rows.map((r) => r.kind)).toEqual(["assignmentAbandonedExpired"]);

    const en = `The Worker abandoned job "${title}" after the Time Window started. The job has expired and will not reopen for grabbing. The Job price will be refunded to your original payment method; the Service Fee is not refunded.`;
    const zh = `工人在时间窗口开始后放弃了工单「${title}」，工单已过期，不会重新开放抢单。工单价格将原路退回，平台服务费不退。`;
    const page = requesterPage!;
    try {
      await page.goto("/requester/notifications");
      await expect(page.getByText(en, { exact: true })).toHaveCount(1);
      await switchLang(page, "zh-CN", "/requester/notifications");
      await expect(page.getByText(zh, { exact: true })).toHaveCount(1);
      await switchLang(page, "en", "/requester/notifications");

      await page
        .locator("main li")
        .filter({ hasText: en })
        .getByRole("button")
        .click();
      await expect(page).toHaveURL(`/requester/jobs/${job.id}`);
      await expect(page.getByText("Expired", { exact: true })).toBeVisible();

      // #1837 浏览器验收沉淀：只剩已放弃 Assignment 的单——详情页有开始后
      // 放弃的提示和重新发布链接，没有聊天入口（chatHref 只给在岗 Assignment）；
      // 列表页这一行状态是 Expired。
      const main = page.getByRole("main");
      // 放弃退款刚记账、网关还没派发：提示说处理中，不说「已退回」
      //（#1876）。
      await expect(
        main.getByText(
          "The worker abandoned this job after the start time. Your job price refund is being processed; the Service Fee and the Payment Fee (NZ$3.70) are not refunded. You can re-publish it with the same details.",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(
        main.getByRole("link", { name: "Re-publish this job" }),
      ).toHaveAttribute("href", `/requester/jobs/new?from=${job.id}`);
      await expect(main.locator('a[href$="/chat"]')).toHaveCount(0);

      await page.goto("/requester/jobs");
      const row = page.getByRole("row").filter({
        has: page.getByRole("link", { name: title, exact: true }),
      });
      await expect(row.getByText("Expired", { exact: true })).toBeVisible();

      // #3348 浏览器验收沉淀：点开后回到通知页，这一条已变为已读
      //（按钮不再带 data-unread）。
      await page.goto("/requester/notifications");
      const notice = page
        .locator("main li")
        .filter({ hasText: en })
        .getByRole("button");
      await expect(notice).toBeVisible();
      await expect(notice).not.toHaveAttribute("data-unread", "true");
    } finally {
      await pool.query(
        `update notifications set read_at = now() where id = any($1) and read_at is null`,
        [rows.map((r) => r.id)],
      );
    }
  });

  // 运营后台停用 / 重新启用 Category（#337，票面 Browser check）：普通运营
  // operator-2 在 Painting 编辑页点「停用」→ 列表状态变 Inactive；requester-1
  // 的发布页下拉不再出现 Painting；回来点「启用」→ 状态回 Active、下拉恢复。
  //
  // 数据隔离（同上一步）：复用库模式不清 categories 表，开场把 Painting
  // 重置成预置（启用），收场（finally）恢复启用——本场景前面的 #305 用例
  // 断言下拉有 16 个 option，serial 顺序下步骤跑完时 Painting 必须是启用。
  test("Operator 停用 / 重新启用 Category：停用后发布页下拉不再出现 Painting，启用后恢复", async () => {
    const page = operatorPage!;
    const requester = requesterPage!;
    await repo.saveCategory(painting);
    try {
      await page.goto("/operator/categories/painting");
      const paintingRow = page.getByRole("row", { name: /Painting/ });

      // 停用：跳回列表，Painting 行状态变 Inactive（exact：Active 是
      // Inactive 的子串）。
      await page.getByRole("button", { name: "Deactivate" }).click();
      await expect(page).toHaveURL(/\/operator\/categories$/);
      await expect(
        paintingRow.getByText("Inactive", { exact: true }),
      ).toBeVisible();

      // requester-1 的发布页下拉：没有 Painting（14 项 + placeholder 共 15 个 option）。
      const category = requester.getByLabel("Category");
      const options = category.locator("option");
      await requester.goto("/requester/jobs/new");
      await expect(options).toHaveCount(15);
      await expect(options.filter({ hasText: "Painting" })).toHaveCount(0);

      // 回编辑页启用：列表状态回 Active，下拉恢复 16 个 option。
      await page.goto("/operator/categories/painting");
      await page.getByRole("button", { name: "Activate" }).click();
      await expect(page).toHaveURL(/\/operator\/categories$/);
      await expect(
        paintingRow.getByText("Active", { exact: true }),
      ).toBeVisible();
      await requester.goto("/requester/jobs/new");
      await expect(options).toHaveCount(16);
      await expect(options.filter({ hasText: "Painting" })).toHaveCount(1);
    } finally {
      await repo.saveCategory(painting);
    }
  });

  // #365（票面验收 2）：整条路径——Operator 从列表页页头的「New category」
  // 入口进新增页建类目，Requester 在发布页下拉里看到并选中，夹具以这个
  // 类目发布 Job（生产构建没有支付网关，发布页 POST 503，UI 发布在 #414）。
  //
  // 数据隔离（同上一步）：categories 表跨轮次保留，key / 名称 / Job 标题都
  // 带 Date.now 的唯一后缀；收场（finally）把新类目停用——#305 断言下拉
  // 16 个 option、#337 断言 15/16 个，新类目不能留在下拉里（没有删除接口）。
  test("Operator 新增 Category：列表页入口进新增页建类目，Requester 发布页选中，夹具发布 Job（#365）", async () => {
    const suffix = Date.now().toString(36);
    const categoryId = `test-${suffix}`;
    const nameEn = `E2E Category ${suffix}`;
    const jobTitle = `E2E category job ${suffix}`;
    const operator = operatorPage!;
    const requester = requesterPage!;

    try {
      // 1. 列表页页头入口：链接指向 /operator/categories/new，点击进新增页。
      await operator.goto("/operator/categories");
      const newLink = operator.getByRole("link", { name: "New category" });
      await expect(newLink).toHaveAttribute("href", "/operator/categories/new");
      await newLink.click();
      await expect(operator).toHaveURL(/\/operator\/categories\/new$/);
      await expect(operator.getByLabel("Key (id)")).toBeVisible();

      // 2. 填 key（唯一后缀）、双语言名称和四个必填参数（evidenceType 有
      // 默认值、Price Guide 可留空）。Service Fee 只许财务设（#2937）：
      // operator-2 是普通运营，区块只有只读「Follows global rate」文案，
      // 没有费率输入框，新建的一律跟随全局。
      await operator.getByLabel("Key (id)").fill(categoryId);
      await operator.getByLabel("Name (English)").fill(nameEn);
      await operator.getByLabel("Name (简体中文)").fill(`端到端类目 ${suffix}`);
      await operator.getByLabel("Call-out Fee").fill("40");
      await expect(
        operator.getByText("Follows global rate: 5% + NZ$0.00", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(operator.locator('input[name="feePercent"]')).toHaveCount(0);
      await expect(operator.locator('input[name="feeFixed"]')).toHaveCount(0);
      await expect(operator.locator('input[name="feeMode"]')).toHaveCount(0);
      await operator.getByLabel("Min. photos").fill("2");
      await operator.getByLabel("Warranty (days)").fill("30");

      // 3. 提交：跳回列表，新行显示 en 名称（operator 界面语言是 en）。
      await operator.getByRole("button", { name: "Create category" }).click();
      await expect(operator).toHaveURL(/\/operator\/categories$/);
      await expect(
        operator.getByRole("row", { name: new RegExp(nameEn) }),
      ).toBeVisible();
      // 普通运营建的一律跟随全局（#2937 验收 1）：费率列用全局当前值占位。
      const created = await repo.getCategory(categoryId);
      expect(created?.feeFollowsGlobal).toBe(true);
      expect(created?.serviceFeeRate).toEqual({ bps: 500, fixed: 0 });

      // 3.5（#816）：同一个 id 再提交一次：停在新增页，id 字段下出现
      // 重复错误，其他输入保留刚填的值（400 回填），已有行不被覆盖。
      // 参数字段要填全：参数非法的 400 落在参数字段，走不到 duplicate。
      // 普通运营没有费率输入框（#2937），不用填。
      await operator.goto("/operator/categories/new");
      await operator.getByLabel("Key (id)").fill(categoryId);
      await operator.getByLabel("Name (English)").fill(`Duplicate ${suffix}`);
      await operator.getByLabel("Call-out Fee").fill("45");
      await operator.getByLabel("Min. photos").fill("2");
      await operator.getByLabel("Warranty (days)").fill("30");
      await operator.getByRole("button", { name: "Create category" }).click();
      await expect(operator).toHaveURL(/\/operator\/categories\/new$/);
      await expect(
        operator.getByText("This id already exists."),
      ).toBeVisible();
      await expect(operator.getByLabel("Key (id)")).toHaveValue(categoryId);
      await expect(operator.getByLabel("Name (English)")).toHaveValue(
        `Duplicate ${suffix}`,
      );
      await expect(operator.getByLabel("Call-out Fee")).toHaveValue("45");

      // 4. Requester 发布页下拉出现新类目（en 名称）并选中。
      const category = requester.getByLabel("Category");
      const option = category.locator(`option[value="${categoryId}"]`);
      await requester.goto("/requester/jobs/new");
      // networkidle 等水合（#3391）：goto 只等 load，水合前选的值会被
      // 受控 select 重置成空。
      await requester.waitForLoadState("networkidle");
      await expect(option).toHaveText(nameEn);
      await category.selectOption(categoryId);
      await expect(category).toHaveValue(categoryId);

      // 发布走夹具（生产构建发布 POST 503），断言快照类目是新建的、
      // 列表页出现这条 Job（写法同 201-215 行）。普通运营建的新类目
      // 跟随全局（#2937）：快照费率是全局当前值 500/0，不是表单残值。
      const job = await publishE2eJob("requester-1", jobTitle, categoryId);
      expect(job.category?.categoryId).toBe(categoryId);
      expect(job.category?.serviceFeeRate).toEqual({ bps: 500, fixed: 0 });
      await requester.goto("/requester/jobs");
      const row = requester
        .getByRole("table")
        .getByRole("row")
        .filter({ hasText: jobTitle });
      await expect(row).toBeVisible();
      await expect(row.getByRole("cell").nth(3)).toContainText("NZ$120.00");
    } finally {
      // 5. 停用新类目，不留给下一轮的下拉：优先走 UI（编辑页 Deactivate），
      // 页面流程走不通时（本用例中途失败）用 repo 直接停用兜底。
      try {
        await operator.goto(`/operator/categories/${categoryId}`);
        await operator.getByRole("button", { name: "Deactivate" }).click();
        await expect(operator).toHaveURL(/\/operator\/categories$/);
        await expect(
          operator
            .getByRole("row", { name: new RegExp(nameEn) })
            .getByText("Inactive", { exact: true }),
        ).toBeVisible();
      } catch {
        const saved = await repo.getCategory(categoryId);
        if (saved) {
          await repo.saveCategory({ ...saved, active: false });
        }
      }
    }
  });

  // #2937（票面 Browser check 2–3，验收 2，ADR 0033 第 7 条）：新建
  // Category 的 Service Fee 只许财务设。财务（现建的专用号）打开新建页：
  // 单选「跟随全局 / 自定义」（#3308 起统一叫法）默认「跟随全局」、没有费
  // 率输入框；选「自定义」才出现两个框，填 6 / 0 建类目，读回单独设置
  // 600/0，编辑页选中「自定义」、比例 6、固定额 0.00。再按默认「跟随全局」建一个（不填
  // 费率），读回跟随全局、费率用全局当前值 500/0 占位。普通运营的新建
  // 部分（只读、一律跟随全局）在上面 #365 用例里。key 带 Date.now 后缀，
  // finally 停用两个新类目（不留在发布页下拉里，同 #365）。
  test("Operator 新增 Category 费率：财务可选自定义 / 跟随全局（#2937）", async ({
    browser,
  }) => {
    const suffix = Date.now().toString(36);
    const customId = `test-fee-c-${suffix}`;
    const globalId = `test-fee-g-${suffix}`;
    await repo.createUser({
      phone: NEW_CATEGORY_FINANCE_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });
    const financeContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const finance = await financeContext.newPage();
      await login(
        finance,
        NEW_CATEGORY_FINANCE_OPERATOR_PHONE,
        "/operator/categories/new",
      );
      await expect(finance.getByLabel("Key (id)")).toBeVisible();

      // 1. 单选默认「跟随全局」，显示当前全局费率，没有费率输入框。
      // 编辑页 #3045 起还有支付手续费的「Follow global rate」单选，按
      // name / value 取 Service Fee 这一组（新建页只有这一组）。
      const followGlobal = finance.locator(
        'input[name="feeMode"][value="global"]',
      );
      const feeCustom = finance.locator(
        'input[name="feeMode"][value="custom"]',
      );
      await expect(followGlobal).toBeChecked();
      await expect(feeCustom).not.toBeChecked();
      await expect(
        finance.getByText("Current global rate: 5% + NZ$0.00", { exact: true }),
      ).toBeVisible();
      await expect(finance.locator('input[name="feePercent"]')).toHaveCount(0);
      await expect(finance.locator('input[name="feeFixed"]')).toHaveCount(0);

      // 2. 选「自定义」出现两个框，填 6 / 0 与其余必填字段提交。
      await feeCustom.check();
      const feePercent = finance.getByLabel("Service Fee (%)");
      const feeFixed = finance.getByLabel("Service Fee (fixed)");
      await expect(feePercent).toBeVisible();
      await expect(feeFixed).toBeVisible();
      await finance.getByLabel("Key (id)").fill(customId);
      await finance.getByLabel("Name (English)").fill(`E2E Fee Custom ${suffix}`);
      await finance.getByLabel("Call-out Fee").fill("40");
      await feePercent.fill("6");
      await feeFixed.fill("0");
      await finance.getByLabel("Min. photos").fill("2");
      await finance.getByLabel("Warranty (days)").fill("30");
      await finance.getByRole("button", { name: "Create category" }).click();
      await expect(finance).toHaveURL(/\/operator\/categories$/);
      const custom = await repo.getCategory(customId);
      expect(custom?.feeFollowsGlobal).not.toBe(true);
      expect(custom?.serviceFeeRate).toEqual({ bps: 600, fixed: 0 });

      // 编辑页：选中「自定义」，比例 6、固定额 0.00。
      await finance.goto(`/operator/categories/${customId}`);
      await expect(feeCustom).toBeChecked();
      await expect(feePercent).toHaveValue("6");
      await expect(feeFixed).toHaveValue("0.00");

      // 3. 按默认「跟随全局」再建一个，不填费率：读回跟随全局、500/0 占位。
      await finance.goto("/operator/categories/new");
      await expect(followGlobal).toBeChecked();
      await finance.getByLabel("Key (id)").fill(globalId);
      await finance.getByLabel("Name (English)").fill(`E2E Fee Global ${suffix}`);
      await finance.getByLabel("Call-out Fee").fill("40");
      await finance.getByLabel("Min. photos").fill("2");
      await finance.getByLabel("Warranty (days)").fill("30");
      await finance.getByRole("button", { name: "Create category" }).click();
      await expect(finance).toHaveURL(/\/operator\/categories$/);
      const global = await repo.getCategory(globalId);
      expect(global?.feeFollowsGlobal).toBe(true);
      expect(global?.serviceFeeRate).toEqual({ bps: 500, fixed: 0 });
      await finance.goto(`/operator/categories/${globalId}`);
      await expect(followGlobal).toBeChecked();
    } finally {
      await financeContext.close();
      for (const id of [customId, globalId]) {
        const saved = await repo.getCategory(id);
        if (saved) {
          await repo.saveCategory({ ...saved, active: false });
        }
      }
    }
  });

  // #493（Credential 2/11）：Operator（general 即可，ADR 0006 不分权限
  // 档位）在 /operator/credential-types 维护 Credential 类型——五个预置
  // 类型按 sortOrder 列出且状态为启用，新增（sortOrder 排最后、建为
  // 启用），行内停用 / 重新启用（刷新后保持），重复 id 报错并回填原值。
  //
  // 数据隔离：e2e 清库不清 credential_types（PRESERVED_TABLES，#492 预置
  // 只在迁移里），id 带 Date.now 后缀，并以 test- 开头：复用库也是 Vitest
  // 的测试库，postgres-repository.test.ts 的预置断言按 test- 前缀过滤残留
  // 行，非 test- 前缀的残留会让它失败。本用例不在收尾删行：e2e/run.ts
  // 复用库清表时删掉 credential_types 里 test- 前缀的行（同时覆盖 Vitest
  // 契约测试的残留，#1079），临时库每次新建，所以残留活不过一轮。同一轮
  // 内发布页（#500）的计数另按 value 过滤 test- 前缀。
  // 排序断言只比五个预置类型的相对顺序，
  // 不锁绝对行号（复用库里可能有历史残留行）。
  test("Operator 维护 Credential 类型：预置列表、新增、停用 / 启用、重复 id 报错（#493）", async () => {
    const suffix = Date.now().toString(36);
    const typeId = `test-e2e-cred-${suffix}`;
    const nameEn = `E2E Credential ${suffix}`;
    const nameZh = `端到端凭证 ${suffix}`;
    const operator = operatorPage!;
    // th 只写文字不挂 label，getByLabel 不会命中同名列头，只命中表单输入。
    const rowById = (id: string) =>
      operator.getByRole("table").getByRole("row").filter({ hasText: id });

    // 1. 五个预置类型都在（operator 界面语言是 en）、按 sortOrder 相对
    //    有序、状态启用。
    await operator.goto("/operator/credential-types");
    await expect(
      operator.getByRole("heading", { level: 1, name: "Credential types" }),
    ).toBeVisible();
    // #760：侧栏「资质审核」入口（general 档也有），credential 前缀的
    // 页面高亮这一项而不是 Settings。
    const operatorNav = operator.getByRole("navigation", {
      name: "Operator main navigation",
    });
    await expect(
      operatorNav.getByRole("link", { name: "Credential review" }),
    ).toHaveAttribute("aria-current", "page");
    await expect(
      operatorNav.getByRole("link", { name: "Settings" }),
    ).not.toHaveAttribute("aria-current");
    const presets = [
      ["electrician", "Licensed Electrician"],
      ["plumber", "Licensed Plumber"],
      ["gasfitter", "Licensed Gasfitter"],
      ["police-vetting", "Police Vetting"],
      ["public-liability", "Public Liability Insurance"],
    ] as const;
    for (const [id, name] of presets) {
      await expect(
        rowById(id).filter({ hasText: name }),
      ).toHaveCount(1);
    }
    const idOrder = await operator
      .getByRole("table")
      .getByRole("row")
      .evaluateAll((rows) =>
        rows.map((row) => row.querySelector("td")?.textContent ?? ""),
      );
    const positions = presets.map(([id]) => idOrder.indexOf(id));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    await expect(
      rowById("electrician").getByText("Active", { exact: true }),
    ).toBeVisible();

    // 2. 新增：id 带唯一后缀，两种语言名称都填，提交后新行启用且排最后
    //    （sortOrder = max + 1）；成功后表单清空（组件停在草稿上的话会
    //    留着旧 id 引导重复提交）。
    await operator.getByLabel("Key (id)").fill(typeId);
    await operator.getByLabel("Name (English)").fill(nameEn);
    await operator.getByLabel("Name (简体中文)").fill(nameZh);
    await operator.getByRole("button", { name: "Add type" }).click();
    const newRow = rowById(typeId);
    await expect(newRow).toBeVisible();
    await expect(newRow.getByText("Active", { exact: true })).toBeVisible();
    await expect(
      operator.getByRole("table").getByRole("row").last(),
    ).toContainText(typeId);
    await expect(operator.getByLabel("Key (id)")).toHaveValue("");
    await expect(operator.getByLabel("Name (English)")).toHaveValue("");
    await expect(operator.getByLabel("Name (简体中文)")).toHaveValue("");

    // 3. 停用 → Inactive；刷新后仍是 Inactive（库里的状态）；再启用恢复。
    await newRow.getByRole("button", { name: "Deactivate" }).click();
    await expect(newRow.getByText("Inactive", { exact: true })).toBeVisible();
    await operator.reload();
    await expect(newRow.getByText("Inactive", { exact: true })).toBeVisible();
    await newRow.getByRole("button", { name: "Activate" }).click();
    await expect(newRow.getByText("Active", { exact: true })).toBeVisible();

    // 4. 重复 id：400 报错文案、表单回填原值、列表不多出一行。
    await operator.getByLabel("Key (id)").fill(typeId);
    await operator.getByLabel("Name (English)").fill(nameEn);
    await operator.getByLabel("Name (简体中文)").fill(nameZh);
    await operator.getByRole("button", { name: "Add type" }).click();
    await expect(operator.getByText("This id already exists.")).toBeVisible();
    await expect(operator.getByLabel("Key (id)")).toHaveValue(typeId);
    await expect(operator.getByLabel("Name (English)")).toHaveValue(nameEn);
    await expect(newRow).toHaveCount(1);

    // 5. 400 之后表单仍可编辑：把 id 改成新的随机值再提交，输入框能改成
    //    新值（回填的两个名称保留），提交后新行出现、表单清空。
    const retryId = `test-e2e-cred-${suffix}-retry`;
    await operator.getByLabel("Key (id)").fill(retryId);
    await expect(operator.getByLabel("Key (id)")).toHaveValue(retryId);
    await expect(operator.getByLabel("Name (English)")).toHaveValue(nameEn);
    await expect(operator.getByLabel("Name (简体中文)")).toHaveValue(nameZh);
    await operator.getByRole("button", { name: "Add type" }).click();
    await expect(rowById(retryId)).toBeVisible();
    await expect(operator.getByText("This id already exists.")).toHaveCount(0);
    await expect(operator.getByLabel("Key (id)")).toHaveValue("");
    await expect(operator.getByLabel("Name (English)")).toHaveValue("");
    await expect(operator.getByLabel("Name (简体中文)")).toHaveValue("");

    // 6. 非法名称（超长）：错误文案落在名称输入框下并回填原值，列表不
    //    多出一行（#817 浏览器验收沉淀：跨站 403 改 throw 后，400 的
    //    回填 / 清空逻辑不变）。
    const longName = "L".repeat(81);
    await operator.getByLabel("Key (id)").fill(`test-e2e-cred-${suffix}-long`);
    await operator.getByLabel("Name (English)").fill(longName);
    await operator.getByLabel("Name (简体中文)").fill(nameZh);
    await operator.getByRole("button", { name: "Add type" }).click();
    await expect(
      operator.getByText("Keep the name within 80 characters."),
    ).toBeVisible();
    await expect(operator.getByLabel("Name (English)")).toHaveValue(longName);
    await expect(operator.getByLabel("Key (id)")).toHaveValue(
      `test-e2e-cred-${suffix}-long`,
    );
    await expect(rowById(`test-e2e-cred-${suffix}-long`)).toHaveCount(0);
  });

  // #395（票面验收 1）：Painting 配上 Price Guide 50–100 后，requester-1 的
  // 发布页选中 Painting、价格输入 30 → 输入框下方实时显示建议区间与偏低
  // 40% 提示；价格改回下限 50 → 偏低提示消失；换到没配区间的 Plumbing →
  // 区间也不显示。确认步骤（验收 2）需要支付网关才能走到「仍按此价发布」，
  // 生产构建没有网关、表单没有提交按钮，那条路径由组件渲染测试与浏览器
  // 验收覆盖。
  //
  // 数据隔离（同 #337）：复用库模式不清 categories 表，开场把 Painting 重置
  // 成预置（Price Guide NULL）再配上区间，收场（finally）恢复预置，不把
  // 区间漏给下一轮运行。
  test("发布页：Painting 配 Price Guide 后显示区间与偏低 40% 提示（#395）", async () => {
    const requester = requesterPage!;
    await repo.saveCategory({
      ...painting,
      priceGuide: { min: 5000, max: 10000 },
    });
    try {
      await requester.goto("/requester/jobs/new");
      // networkidle 等 JS 加载完、水合结束（#3391）：goto 只等 load，
      // 水合前选的值会被受控 select 重置成空，区间提示就按空 Category
      // 算；选完各断言一次值（#3461）兜底。
      await requester.waitForLoadState("networkidle");
      const category = requester.getByLabel("Category");
      await category.selectOption("painting");
      await expect(category).toHaveValue("painting");
      const price = requester.getByLabel("Job price");

      // 价格 30 对下限 50：区间 + 偏低 40%（(50-30)/50 四舍五入）。
      await price.fill("30");
      await expect(
        requester.getByText("Suggested price range: NZ$50.00–NZ$100.00"),
      ).toBeVisible();
      await expect(
        requester.getByText(/40% below the suggested minimum/),
      ).toBeVisible();

      // 价格改到下限 50：区间仍在、偏低提示消失。
      await price.fill("50");
      await expect(
        requester.getByText("Suggested price range: NZ$50.00–NZ$100.00"),
      ).toBeVisible();
      await expect(
        requester.getByText(/below the suggested minimum/),
      ).toHaveCount(0);

      // 换到没配区间的 Plumbing（预置 NULL）：区间也不显示。
      await category.selectOption("plumbing");
      await expect(category).toHaveValue("plumbing");
      await expect(
        requester.getByText(/Suggested price range:/),
      ).toHaveCount(0);
    } finally {
      await repo.saveCategory(painting);
    }
  });

  // #338：zh-CN 下 Plumbing 的中文名是「水暖」（#181 评审定的译名）。走真实
  // /lang action 切语言（support/lang），断言完切回英文，不把语言偏好漏给
  // 后面的步骤。品牌旁的小标签同页断言（#573：Ops / 运营走字典）。
  test("Operator Category 列表：zh-CN 下 Plumbing 显示「水暖」", async ({
    page,
  }) => {
    await login(page, "+64210000005", "/operator/categories");
    await expect(page.getByText("Ops", { exact: true })).toBeVisible();
    await switchLang(page, "zh-CN", "/operator/categories");
    await expect(page.getByText("运营", { exact: true })).toBeVisible();
    await expect(page.getByText("Ops", { exact: true })).toHaveCount(0);
    await expect(
      page.getByRole("row", { name: "水暖" }).getByRole("link", { name: "编辑" }),
    ).toBeVisible();
    await switchLang(page, "en", "/operator/categories");
    await expect(page.getByText("Ops", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("row", { name: /Plumbing/ }).getByRole("link", { name: "Edit" }),
    ).toBeVisible();
  });

  // #1170：Operator Job 列表 / 详情 zh-CN 术语统一——「Job 价格」→「工单
  // 价格」、「Worker」→「工人」、详情页「当前接单工人」。同上一条：走真实
  // /lang action 切语言，断言完切回英文，不把语言偏好漏给后面的步骤。
  // 表格在 xl（1280）起显示（#1059），桌面视口 1280 宽正好是表格；表头按
  // 元素断言（#1101），不整页搜「Job / Worker」（工单标题是英文用户内容）。
  test("Operator Job 列表 / 详情：zh-CN 显示「工单价格」「工人」「当前接单工人」", async ({
    page,
  }) => {
    await login(page, "+64210000005", "/operator/jobs");
    await switchLang(page, "zh-CN", "/operator/jobs");
    await expect(
      page.getByRole("columnheader", { name: "工单价格" }),
    ).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "工人" })).toBeVisible();
    await expect(
      page.getByRole("columnheader", { name: "Category" }),
    ).toBeVisible();
    // 旧文案的表头不再出现（只在表头范围里否定，标题列是用户内容不受影响）。
    await expect(
      page.getByRole("columnheader", { name: "Job 价格" }),
    ).toHaveCount(0);
    await expect(page.getByRole("columnheader", { name: "Worker" })).toHaveCount(0);

    // 详情页：用主链路那张单（此刻 worker-1 抢着、还是 grabbed，见下一条
    // #301），「当前接单工人」小节只在已有 Assignment 时渲染。不另发单：
    // 多一张没结的单会改掉后面 Worker 收入页写死的锁定中金额（#686）。
    await page.goto(`/operator/jobs/${jobId}`);
    await expect(
      page.getByRole("heading", { name: "当前接单工人" }),
    ).toBeVisible();
    await expect(page.getByText("工单价格", { exact: true })).toBeVisible();

    await switchLang(page, "en", "/operator/jobs");
    await expect(
      page.getByRole("columnheader", { name: "Worker" }),
    ).toBeVisible();
    await expect(
      page.getByRole("columnheader", { name: "Job price" }),
    ).toBeVisible();
  });

  // #1172（zh-CN 术语统一 5/5，票面 Browser check）：Worker 抢单列表、
  // Requester Job 详情、Operator Job 列表各截一张 zh-CN 图，确认没有英文
  // 常用术语混写。复用 serial 块里已登录的三个 context（发码 60 秒限频，
  // 不重新登录）；jobId 此刻还是 grabbed（#301 之后才验收），详情页正好
  // 显示「已抢单」。否定断言按 #1101 限定在字典元素上并逐元素扫：导航、
  // 顶栏标题、表头、状态徽章、术语标签——页面上的 Job 标题、描述、
  // Organization 名是英文用户内容，不能整页搜「Job」。断言完各切回英文，
  // 不把语言偏好漏给后面的步骤（同 #362 的写法）。
  test("三页 zh-CN：常用术语译成中文、字典元素无英文混写（#1172）", async () => {
    // 译名表「译成中文」栏的常用术语 + 旧译「档位」「争议」。
    const banned = [
      "Job",
      "Worker",
      "Requester",
      "Operator",
      "Assignment",
      "Grab",
      "档位",
      "争议",
    ];
    // 逐元素逐词扫：scope 只装字典文案（正例锚点已先行断言存在）。
    const sweep = async (label: string, scopes: Locator[]) => {
      const elements = (await Promise.all(scopes.map((s) => s.all()))).flat();
      expect(
        elements.length,
        `${label} 一个字典元素都没找到，断言会空过`,
      ).toBeGreaterThan(0);
      for (const el of elements) {
        for (const term of banned) {
          await expect(el, `${label} 的字典元素含 ${term}`).not.toContainText(
            term,
          );
        }
      }
    };

    // 1. worker-1 抢单列表：顶栏标题、主导航、卡片里的评分行都是字典文案。
    const worker = workerPage!;
    await switchLang(worker, "zh-CN", "/worker/jobs");
    const workerNav = worker.getByRole("navigation", { name: "工人主导航" });
    await expect(workerNav).toHaveCount(1);
    const workerTitle = worker.locator("header h1");
    await expect(workerTitle).toHaveText("可抢工单");
    const ratingLines = worker.locator("p").filter({ hasText: "发单方评分" });
    await expect(ratingLines.first()).toBeVisible();
    await sweep("worker /worker/jobs", [workerNav, workerTitle, ratingLines]);
    await worker.screenshot({
      path: "test-results/worker-1172-jobs-zh-CN.png",
    });
    await switchLang(worker, "en", "/worker/jobs");
    await expect(
      worker.getByRole("navigation", { name: "Worker main navigation" }),
    ).toHaveCount(1);

    // 2. requester-1 的 Job 详情（grabbed）：状态徽章、时间窗口行、价格
    //    拆分、「这位工人」小节；描述卡里是英文用户内容，不进扫描范围。
    //    Requester 侧 grabbed 的徽章是 Requester 视角文案「已有工人接单」
    //（#159，不是 Worker 视角的「已抢单」）。
    const requester = requesterPage!;
    await switchLang(requester, "zh-CN", `/requester/jobs/${jobId}`);
    const requesterNav = requester.getByRole("navigation", {
      name: "发单方主导航",
    });
    await expect(requesterNav).toHaveCount(1);
    const badge = requester
      .locator("h1")
      .getByText("已有工人接单", { exact: true });
    await expect(badge).toHaveCount(1);
    const priceLabels = requester
      .locator("span")
      .filter({ hasText: /工单价格|平台服务费|合计应付/ });
    await expect(
      priceLabels.filter({ hasText: "工单价格" }).first(),
    ).toBeVisible();
    const timeWindowLine = requester
      .locator("p")
      .filter({ hasText: "时间窗口" });
    await expect(timeWindowLine.first()).toBeVisible();
    const workerMarkTitle = requester
      .locator("h2")
      .filter({ hasText: "这位工人" });
    await expect(workerMarkTitle).toHaveCount(1);
    await sweep("requester 详情", [
      requesterNav,
      badge,
      timeWindowLine,
      priceLabels,
      workerMarkTitle,
      requester.getByRole("button", { name: "收藏这位工人" }),
      requester.getByRole("button", { name: "拉黑这位工人" }),
    ]);
    await requester.screenshot({
      path: "test-results/requester-1172-job-detail-zh-CN.png",
    });
    await switchLang(requester, "en", `/requester/jobs/${jobId}`);
    await expect(
      requester.getByRole("navigation", { name: "Requester main navigation" }),
    ).toHaveCount(1);

    // 3. operator 的 Job 列表（1280 宽正好是表格，#1059）：侧栏导航与
    //    表头按 <th> 逐个扫（#1101），不整页搜「Job」（标题列是用户内容）。
    const operator = operatorPage!;
    await switchLang(operator, "zh-CN", "/operator/jobs");
    const operatorNav = operator.getByRole("navigation", {
      name: "运营主导航",
    });
    await expect(operatorNav).toHaveCount(1);
    await expect(
      operator.getByRole("columnheader", { name: "工单价格" }),
    ).toBeVisible();
    await expect(
      operator.getByRole("columnheader", { name: "工人" }),
    ).toBeVisible();
    const headers = operator.locator("th");
    await expect(headers.first()).toBeVisible();
    await sweep("operator /operator/jobs", [operatorNav, headers]);
    await operator.screenshot({
      path: "test-results/operator-1172-jobs-zh-CN.png",
    });
    await switchLang(operator, "en", "/operator/jobs");
    await expect(
      operator.getByRole("columnheader", { name: "Worker" }),
    ).toBeVisible();
  });

  // Worker 视图（#301，票面 Browser check）：Assignment 详情的顶部
  // Timeline（5 节点、done 带时间、当前步 aria-current="step"）与底部
  // 导航「我的工单」的链接和高亮。本步骤跑在夹具推进第一张单之前：
  // 那张单还是 grabbed，正好是第 1 步要的「已签到是当前步」。
  test("Worker 视图：Assignment 详情 Timeline 与「我的工单」导航（#301）", async () => {
    const page = workerPage!;

    // 1. 刚抢的单（grabbed）：Timeline 在页面顶部（Time Window 卡片之前）。
    await page.goto(`/worker/assignments/${assignmentId}`);

    const items = page.locator("ol li");
    await expect(items).toHaveCount(5);
    await expect(items.nth(0)).toContainText("Grabbed");
    // done 节点带服务端格式化好的时间（奥克兰时区，en 串）。
    await expect(items.nth(0).locator("p").nth(1)).toHaveText(
      /^\d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    );
    await expect(items.nth(1)).toContainText("Checked in");
    await expect(items.nth(1)).toHaveAttribute("aria-current", "step");
    // 当前步不带时间：只有一个 label 段落。
    await expect(items.nth(1).locator("p")).toHaveCount(1);
    await expect(items.nth(2)).toContainText("Evidence submitted");
    await expect(items.nth(2)).not.toHaveAttribute("aria-current");
    await expect(items.nth(3)).toContainText("Accepted");
    await expect(items.nth(3)).not.toHaveAttribute("aria-current");
    await expect(items.nth(4)).toContainText("Paid out");
    await expect(items.nth(4)).not.toHaveAttribute("aria-current");
    // 顶部位置：Timeline 在 Time Window 卡片上方。限定 Time Window 开头
    // 的 <p>（getByText 的宽松子串匹配会连签到提示 Alert 的正文也命中——
    // 里面同样有「time window」一词，#2425）。
    const timelineBox = await page.locator("ol").boundingBox();
    const windowBox = await page
      .locator("p", { hasText: /^Time Window/ })
      .boundingBox();
    expect(timelineBox!.y).toBeLessThan(windowBox!.y);

    // 2. grabAndCheckIn 另造一张单（checkedIn）：已签到 done 带时间，
    //    已提交完工凭证是当前步。
    const timelineJob = await publishE2eJob("requester-1", "E2E timeline job");
    const checkedInAssignment = await grabAndCheckIn("worker-1", timelineJob.id);
    await page.goto(`/worker/assignments/${checkedInAssignment.id}`);

    await expect(items.nth(0)).toContainText("Grabbed");
    await expect(items.nth(0).locator("p").nth(1)).toHaveText(
      /^\d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    );
    await expect(items.nth(1)).toContainText("Checked in");
    await expect(items.nth(1).locator("p").nth(1)).toHaveText(
      /^\d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    );
    await expect(items.nth(2)).toContainText("Evidence submitted");
    await expect(items.nth(2)).toHaveAttribute("aria-current", "step");

    // 3. 底部导航的「我的工单」是当前项；点进去到列表页仍高亮。
    const myAssignments = page
      .locator("nav[aria-label]")
      .getByRole("link", { name: "Assignments", exact: true });
    await expect(myAssignments).toHaveAttribute("aria-current", "page");
    await myAssignments.click();
    await expect(page).toHaveURL(/\/worker\/assignments$/);
    await expect(myAssignments).toHaveAttribute("aria-current", "page");

    // 4. worker-2 打开第 1 步的 URL：别人的单，404 错误页。
    const worker2 = worker2Page!;
    const response = await worker2.goto(`/worker/assignments/${assignmentId}`);
    expect(response?.status()).toBe(404);
    await expect(
      worker2.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
  });

  // #239：Requester 在详情页点 UI 确认验收（原夹具 accept 的位置）。
  test("第一张 Job：worker-1 夹具推进到待验收，Requester 点 UI 确认验收（#239）", async () => {
    const page = requesterPage!;
    // 抢单已在 worker-1 的 UI 用例里做过（#235），这里接着那张 Assignment。
    // grabbed 在 Requester 侧是 Requester 视角文案（#159）。
    await expectJobStatus(page, jobId, "Worker assigned");

    // #159：时间窗口单独成块——描述 Card 不含时间窗口；时间窗口在自己
    // 的无标题 Card 里（中文覆盖见 requester.jobs.$jobId.render 测试）。
    const descriptionCard = page
      .locator("main .bg-card")
      .filter({ has: page.getByRole("heading", { name: "Description" }) });
    await expect(descriptionCard).toBeVisible();
    await expect(descriptionCard).not.toContainText("Time Window");
    const timeWindowCard = page
      .locator("main .bg-card")
      .filter({ has: page.getByText("Time Window", { exact: true }) });
    await expect(timeWindowCard.getByRole("heading")).toHaveCount(0);

    const checkedIn = await checkIn("worker-1", assignmentId);
    await expectJobStatus(page, jobId, "Checked in");

    const evidenceSubmitted = await submitEvidence("worker-1", assignmentId);
    await expectJobStatus(page, jobId, "Evidence submitted");

    // 待验收：详情页出现验收区——开工前 / 完工后照片与完工说明原文。
    await expect(
      page.getByRole("heading", { name: "Before start" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "After completion" }),
    ).toBeVisible();
    await expect(
      page.getByText("All done, photos attached."),
    ).toBeVisible();
    // 水印按完整文字断言（#412）：夹具不带定位、每张照片带自己的拍摄
    // 时间，对 Requester 显示「拍摄时间 · Location not provided」（#49
    // 决定 4 的「未提供定位」在后面）。夹具给 Check-in 1 张、完工 2 张
    // 照片各带时间，水印按页面顺序（开工前在前、完工后在后）逐个核对。
    const checkInTimes = checkedIn.beforePhotoCapturedAt ?? [];
    const evidenceTimes = evidenceSubmitted.evidence?.photoCapturedAt ?? [];
    expect(checkInTimes).toHaveLength(1);
    expect(evidenceTimes).toHaveLength(2);
    const watermarkLayers = page.locator('main img[src^="/photos/"] + p');
    await expect(watermarkLayers).toHaveCount(3);
    await expect(watermarkLayers).toHaveText([
      ...checkInTimes,
      ...evidenceTimes,
    ].map((at) => `${formatDateTime(at, "en")} · Location not provided`));
    // 不再有不带拍摄时间的「Location not provided」。
    await expect(
      page.getByText("Location not provided", { exact: true }),
    ).toHaveCount(0);
    // 定位没清理过（#3325 第 7 项，4/4）：水印仍是「未提供定位」（上面
    // 已逐字断言），验收卡上不出现距离档或「定位已按保留期清理」。
    await expect(page.getByText(/purged per retention policy/)).toHaveCount(0);

    // 验收区布局（#407）：sm（≥640）以上前后两栏并排——左栏开工前、
    // 右栏完工后，上边缘对齐；窄屏（390）时完工后一栏排到开工前下方。
    const beforeSection = page.getByRole("region", {
      name: "Before start",
      exact: true,
    });
    const afterSection = page.getByRole("region", {
      name: "After completion",
      exact: true,
    });
    const originalViewport = page.viewportSize();
    await page.setViewportSize({ width: 1280, height: 900 });
    try {
      await expect(beforeSection).toBeVisible();
      await expect(afterSection).toBeVisible();
      const wideBefore = await beforeSection.boundingBox();
      const wideAfter = await afterSection.boundingBox();
      expect(wideBefore).not.toBeNull();
      expect(wideAfter).not.toBeNull();
      expect(wideBefore!.x).toBeLessThan(wideAfter!.x);
      expect(wideAfter!.y).toBeCloseTo(wideBefore!.y, 0);

      await page.setViewportSize({ width: 390, height: 844 });
      await expect(
        page.getByRole("heading", { name: "Before start" }),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", { name: "After completion" }),
      ).toBeVisible();
      const narrowBefore = await beforeSection.boundingBox();
      const narrowAfter = await afterSection.boundingBox();
      expect(narrowBefore).not.toBeNull();
      expect(narrowAfter).not.toBeNull();
      expect(narrowAfter!.y).toBeGreaterThan(narrowBefore!.y);
    } finally {
      // 用完改回原视口，免得影响后面的步骤和用例。
      if (originalViewport) {
        await page.setViewportSize(originalViewport);
      }
    }

    // 二次确认弹窗写明将向 Worker 支付的金额：第一张 Job 价格
    // NZ$120.00、无 Variation（ADR 0004：不扣 Retention、不与 Service Fee
    // 合并展示）。
    await page
      .getByRole("button", { name: "Confirm acceptance" })
      .click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText("The worker will receive NZ$120.00"),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Confirm", exact: true }).click();

    // 确认后状态到 Accepted，验收卡与「确认验收」按钮消失；原位置换成
    // 只读「Completion evidence」块（#2437）：照片两栏与完工说明还在，
    // 距离行与打回表单不再出现。断言留在本页用 web-first 等待（POST +
    // 重验证由路由自己完成）：这里 goto 会抢在提交 fetch 发出前打断路由
    // 导航，POST 被浏览器取消、状态不推进。
    await expect(
      page.getByRole("heading", { level: 1 }).getByText("Accepted", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 2, name: "Completion evidence" }),
    ).toBeVisible();
    await expect(
      page.getByRole("region", { name: "After completion", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("All done, photos attached."),
    ).toBeVisible();
    // 待验收时验收卡里的两条距离行（#1901）随验收卡一起消失：只读块
    // 不渲染距离（ADR 0017）。两种文案都挡：exact 是「m / km away」、
    // estimate 是「about X km (estimated by suburb)」。
    await expect(
      page.getByText(/ m away| km away|estimated by suburb/),
    ).toHaveCount(0);
    // 只读块的照片水印与验收卡同一口径（#3325 第 7 项，4/4）：没清理过
    // 的单仍是「拍摄时间 · Location not provided」，不出现距离档或「定位
    // 已按保留期清理」。
    const readonlyWatermarks = page.locator('main img[src^="/photos/"] + p');
    await expect(readonlyWatermarks).toHaveCount(3);
    await expect(readonlyWatermarks).toHaveText([
      ...checkInTimes,
      ...evidenceTimes,
    ].map((at) => `${formatDateTime(at, "en")} · Location not provided`));
    await expect(page.getByText(/purged per retention policy/)).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Confirm acceptance" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Reject and request rework" }),
    ).toHaveCount(0);
  });

  // 我的工单列表（#300）：验收后这张单挪到「已完成」，「进行中」不再有
  // 它（此时 worker-1 名下还在进行中的有 race job 与 #301 步造的
  // E2E timeline job 两张，都不影响「这张单不在进行中」的断言）。
  test("worker-1 我的工单：验收后单挪到已完成（#300）", async () => {
    const page = workerPage!;
    await page.goto("/worker/assignments");

    const card = page.locator(`a[href="/worker/assignments/${assignmentId}"]`);
    await expect(card).toBeVisible();
    await expect(card.getByText("Accepted", { exact: true })).toBeVisible();
    // 分组按小节标题区分：这张单不在「进行中」小节里。
    const inProgress = page.locator("section", {
      has: page.getByRole("heading", { name: "In progress" }),
    });
    await expect(
      inProgress.locator(`a[href="/worker/assignments/${assignmentId}"]`),
    ).toHaveCount(0);
  });

  // 聊天页（#105，票面 Browser check）：accepted 后只读——历史消息仍可见，
  // 没有发送表单，显示只读提示。
  test("worker-1 聊天页：accepted 后只读，历史可见、无发送框（#105）", async () => {
    const page = workerPage!;
    await page.goto(`/assignments/${assignmentId}/chat`);

    await expect(page.getByText("Hello from worker")).toBeVisible();
    await expect(page.getByText("Hi from requester")).toBeVisible();
    await expect(
      page.getByText(
        "This assignment has been accepted. The chat is read-only.",
      ),
    ).toBeVisible();
    await expect(page.getByPlaceholder("Type a message")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Send" })).toHaveCount(0);
  });

  // 未结 Recovery 余额（#334，票面 Browser check）：种子数据与主链路都
  // 不产生 Recovery，照 Guarantee 赔付的真实记账记一对账：GUARANTEE →
  // REQUESTER（赔付）与 RECOVERY:<原w> → GUARANTEE（记回）各一条，净额
  // 恒为 0（app/core/reconciliation.ts 的口径）。只记 RECOVERY 半边的
  // 话 GUARANTEE 余额永久差着这一条，排在后面的 payout-walkthrough
  // 对账页四组差异全 0 的断言（#1634）会被它带红。
  test("worker-1 我的工单：显示未结 Recovery 余额，无欠款的 Worker 不显示（#334）", async () => {
    await repo.appendLedgerEntry({
      at: new Date(),
      from: "GUARANTEE",
      to: "REQUESTER:requester-1",
      amount: 1234,
      memo: "Guarantee payout for warranty claim (e2e fixture)",
    });
    await repo.appendLedgerEntry({
      at: new Date(),
      from: "RECOVERY:worker-1",
      to: "GUARANTEE",
      amount: 1234,
      memo: "Recovery for warranty claim (e2e fixture)",
    });

    const page = workerPage!;
    await switchLang(page, "zh-CN", "/worker/assignments");
    await expect(page.getByText("待扣回金额")).toBeVisible();
    await expect(page.getByText("这笔欠款会从你之后的打款里扣回：")).toBeVisible();
    await expect(page.getByText("NZ$12.34")).toBeVisible();
    await switchLang(page, "en", "/worker/assignments");
    await expect(page.getByText("Outstanding Recovery balance")).toBeVisible();
    await expect(page.getByText("NZ$12.34")).toBeVisible();

    const worker2 = worker2Page!;
    await worker2.goto("/worker/assignments");
    await expect(
      worker2.getByText("Outstanding Recovery balance"),
    ).toHaveCount(0);
    await expect(worker2.getByText("NZ$12.34")).toHaveCount(0);

    // #3560 拆 4：收入页的账本改按账户读（只读本人账户）后，真实 PG 上
    // Recovery 汇总卡仍读到本人这笔欠款；worker-2 的收入页不出现汇总卡、
    // 也不出现 worker-1 的欠款金额。
    await page.goto("/worker/earnings");
    await expect(
      page.getByText("Outstanding Recovery", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("NZ$12.34").first()).toBeVisible();
    await worker2.goto("/worker/earnings");
    await expect(worker2).toHaveURL(/\/worker\/earnings$/);
    await expect(
      worker2.getByText("Ready for payout", { exact: true }),
    ).toBeVisible();
    await expect(
      worker2.getByText("Outstanding Recovery", { exact: true }),
    ).toHaveCount(0);
    await expect(worker2.getByText("NZ$12.34")).toHaveCount(0);
  });

  // 质保到期日（#329，票面 Browser check）：验收后的 Assignment 详情显示
  // 到期日（general-repair 快照 30 天）。具体数值由 app/core/warranty.test.ts
  // 的纯函数用例与路由 loader 用例覆盖，这里断言标签与日期格式（#2419 起
  // 与 Requester 端同款本地化格式，不再是原始 dayKey）。
  test("worker-1 验收后的工单详情：显示质保到期日（#329）", async () => {
    const page = workerPage!;
    await page.goto(`/worker/assignments/${assignmentId}`);

    // 标签与日期是同一段落里的两个节点（段落文本「Warranty ends17 Jan 2027」），
    // 断言分开写。
    await expect(page.getByText("Warranty ends")).toBeVisible();
    await expect(page.getByText(/^\d{1,2} [A-Za-z]{3} \d{4}$/)).toBeVisible();
    // 地址（#577）：Acceptance 之后只剩 suburb 和 city，街道与 postcode
    // 不再出现，电话仍然没有。地址值是 <span> 的完整文本，用 exact: true
    // 精确匹配：postcode 泄露（span 变成「…, Auckland, 1060」）时匹配不
    // 上、这一步变红（#801）。标签与数值是同一段落里的两个节点（段落全
    // 文「AddressMount Wellington, Auckland」），getByText 的 exact 匹配
    // 的是元素全文、命中不了「Address」，标签改用锚定段首的 /^Address/
    // 匹配段落（grabbed 那一步同写法）。
    await expect(
      page.locator("p", { hasText: /^Address/ }),
    ).toBeVisible();
    await expect(
      page.getByText("Mount Wellington, Auckland", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("1 Smoke Test Lane")).toHaveCount(0);
    expect(await page.content()).not.toContain(REQUESTER_PHONE);
  });

  // 质保区块（#1542，#1484 拆 1/2，票面 Browser check）：Requester 打开
  // 已验收、在质保期内的 Job 详情，质保区块恰好一个，显示到期日和发起
  // 表单；填说明提交后区块换成这张 Claim，状态「Waiting for Worker
  // response」，表单消失；zh-CN 有译文。整场跑时用主链路那张单：发起
  // Claim 只写 warranty_claims 一行，不动 Job / Assignment / 账本，
  // Operator 的页面不读 Claim，后面的用例不受影响（另造一张已验收的单
  // 会让新 Worker 出现在 Payout 页的「缺银行账户」清单里；#3071 后该
  // 清单按 worker-1 过滤断言，多一行不影响，这里主要是少留杂数据）。
  // Worker 的 Assignment 详情读这张 Claim，由下一条用例（#1569）
  // 接着回应。
  test("requester-1 在已验收的工单详情发起 Warranty Claim：质保区块换成这张 Claim（#1542）", async () => {
    const page = requesterPage!;
    // 单跑（-g 过滤）时前面用例被跳过：没有主链路的单，自己造一张并用
    // worker-1 推进到已验收（单跑时没有别的用例的金额断言要顾）；落在
    // /login 才补登录。
    let claimJobId = jobId;
    if (claimJobId === "") {
      claimJobId = (
        await publishE2eJob("requester-1", "E2E warranty claim job")
      ).id;
      const assignment = await grabAndCheckIn("worker-1", claimJobId);
      await submitEvidence("worker-1", assignment.id);
      await acceptAssignment("requester-1", assignment.id);
    }
    const detailUrl = `/requester/jobs/${claimJobId}`;
    await page.goto(detailUrl);
    if (page.url().includes("/login")) {
      await login(page, REQUESTER_PHONE, detailUrl);
    }

    // 未验收的单没有质保区块、没有发起表单：用 requester-1 还开着的
    // no-warranty 单（#689 造的；单跑时没有这张，跳过这一步）。
    if (noWarrantyJobId !== "") {
      await page.goto(`/requester/jobs/${noWarrantyJobId}`);
      await expect(
        page.getByRole("heading", { name: "E2E no-warranty job" }),
      ).toBeVisible();
      await expect(page.getByLabel("What needs fixing")).toHaveCount(0);
    }

    // 已验收、在质保期内（general-repair 快照 30 天）、没有未结束的
    // Claim：二级标题「Warranty」恰好一个，区块里有到期日和发起表单
    //（说明输入框 + 提交按钮）。Card 的直接子元素是标题，上一级就是
    // 整张卡（写法同 Ruling status 卡）。
    await page.goto(detailUrl);
    const warrantyHeading = page.getByRole("heading", {
      level: 2,
      name: "Warranty",
      exact: true,
    });
    await expect(warrantyHeading).toHaveCount(1);
    const warrantyCard = warrantyHeading.locator("..");
    // 到期日是 NZ 本地日期（#329）；具体数值由 app/core/warranty.test.ts
    // 与路由用例覆盖，这里断言格式（en：「14 Jan 2027」）。
    await expect(
      warrantyCard.getByText(/^\d{1,2} [A-Z][a-z]{2} \d{4}$/),
    ).toBeVisible();
    await expect(warrantyCard.getByText("Warranty ends on")).toBeVisible();
    const description = warrantyCard.getByLabel("What needs fixing");
    await expect(description).toBeVisible();
    const submit = warrantyCard.getByRole("button", {
      name: "Request a Warranty Claim",
    });
    await expect(submit).toBeVisible();
    await expect(
      warrantyCard.getByText("Waiting for Worker response"),
    ).toHaveCount(0);

    // 填写说明并提交：重定向回本页，区块里出现这张 Claim（状态、发起
    // 时间、说明），发起表单消失。
    await description.fill("The kitchen tap is still dripping");
    await submit.click();
    await expect(page).toHaveURL(detailUrl);
    await expect(
      warrantyCard.getByText("Waiting for Worker response", { exact: true }),
    ).toBeVisible();
    await expect(
      warrantyCard.getByText("The kitchen tap is still dripping"),
    ).toBeVisible();
    await expect(warrantyCard.getByText(/^Requested on /)).toBeVisible();
    await expect(page.getByLabel("What needs fixing")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Request a Warranty Claim" }),
    ).toHaveCount(0);
    // 刷新后还是这张 Claim（已落库，表单不再出现）。
    await page.reload();
    await expect(warrantyHeading).toHaveCount(1);
    await expect(
      warrantyCard.getByText("Waiting for Worker response", { exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("What needs fixing")).toHaveCount(0);

    // zh-CN：标题「质保」恰好一个，状态「等待工人回应」，到期日、发起
    // 时间的标签都是中文，英文文案不出现（看完切回 en，不把语言偏好漏
    // 给后面的用例）。
    await switchLang(page, "zh-CN", detailUrl);
    const zhHeading = page.getByRole("heading", {
      level: 2,
      name: "质保",
      exact: true,
    });
    await expect(zhHeading).toHaveCount(1);
    const zhCard = zhHeading.locator("..");
    await expect(
      zhCard.getByText("等待工人回应", { exact: true }),
    ).toBeVisible();
    await expect(zhCard.getByText(/^质保到期日：/)).toBeVisible();
    await expect(zhCard.getByText(/^发起时间：/)).toBeVisible();
    await expect(zhCard.getByText("你发起的返修申请")).toBeVisible();
    // 说明是 Requester 自己写的内容，不翻译。
    await expect(
      zhCard.getByText("The kitchen tap is still dripping"),
    ).toBeVisible();
    await expect(page.getByText("Waiting for Worker response")).toHaveCount(0);
    await switchLang(page, "en", detailUrl);
    await expect(warrantyHeading).toHaveCount(1);
  });

  // Requester 在 Job 详情的质保区块发起一张 Claim（#1542 的发起表单）：
  // 没有未结束的 Claim 时发起表单才出现，提交后重定向回本页、表单换成
  // 这张 open 的 Claim。#1569 与 #1582 的用例共用。
  async function raiseWarrantyClaimOnJob(claimJobId: string): Promise<void> {
    const requester = requesterPage!;
    const requesterUrl = `/requester/jobs/${claimJobId}`;
    await requester.goto(requesterUrl);
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, requesterUrl);
    }
    const description = requester.getByLabel("What needs fixing");
    await expect(description).toBeVisible();
    await description.fill("The kitchen tap is still dripping");
    await requester
      .getByRole("button", { name: "Request a Warranty Claim" })
      .click();
    await expect(
      requester.getByText("Waiting for Worker response", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(requester.getByLabel("What needs fixing")).toHaveCount(0);
  }

  // 单跑（-g 过滤）时主链路的单还没造（jobId 为空）：自己造一张已验收的
  // 单（Requester 发布、worker-1 Grab、Check-in、提交完工证据、Requester
  // 验收，写法同 #1542 / #1569 的用例），Requester 发起一张 Claim，再由
  // worker-1 在 Assignment 详情推进到 until：accepted 是已接受返修（返修
  // 中，#1582 的「Submit repair」从这里开始），repairSubmitted 是已提交
  // 返修（#1583 的确认从这里开始）。page 是 worker-1 的页面。
  async function seedWarrantyJobUntil(
    page: Page,
    until: "accepted" | "repairSubmitted",
    title: string,
  ): Promise<{ jobId: string; assignmentId: string }> {
    const seededJobId = (await publishE2eJob("requester-1", title)).id;
    const assignment = await grabAndCheckIn("worker-1", seededJobId);
    await submitEvidence("worker-1", assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    await raiseWarrantyClaimOnJob(seededJobId);
    const detailUrl = `/worker/assignments/${assignment.id}`;
    await page.goto(detailUrl);
    if (page.url().includes("/login")) {
      await login(page, WORKER_PHONE, detailUrl);
    }
    await page.getByRole("button", { name: "Accept repair" }).click();
    await expect(
      page.getByText("Repair in progress", { exact: true }),
    ).toBeVisible();
    if (until === "repairSubmitted") {
      // 提交返修（#2925）：表单要照片（必填）。动文件控件前等 hydrate 翻面
      //（#2642）：翻面前在原生 input 上设的文件会在重建后整个丢掉。
      await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
      await page
        .locator('input[name="repairPhotos"]')
        .setInputFiles([PLACEHOLDER_PHOTO]);
      await page.getByRole("button", { name: "Submit repair" }).click();
      await expect(
        page.getByText("Repair submitted, waiting for the requester's review", {
          exact: true,
        }),
      ).toBeVisible();
    }
    return { jobId: seededJobId, assignmentId: assignment.id };
  }

  // 返修区块（#1569，#1486 拆 2/3，票面 Browser check）：原 Worker 打开
  // 已验收、有 open Claim 的 Assignment 详情，返修区块恰好一个，显示
  // 说明、状态「Waiting for your response」和「Accept repair」「Refuse」
  // 两个按钮。点「Refuse」变「Warranty Claim refused」、按钮消失；
  // Requester 再发起一张（refused 不算未结束的 Claim），区块里两条都有，
  // 按钮只跟在 open 的那条后面；点「Accept repair」变「Repair in
  // progress」；zh-CN 标题「返修」、状态「返修中」。拒绝也在主链路这张
  // 单上做（票面写的是另一张单）：另造一张已验收的单会多出一条 Payout，
  // 改坏后面收入 / Payout 页的断言。结束时这张单留下一张 accepted 的
  // Claim，不改 Job / Assignment / 账本，后面的用例不受影响。
  test("worker-1 在已验收的 Assignment 详情回应 Warranty Claim：拒绝、Requester 再发起、接受后返修中（#1569）", async () => {
    const page = workerPage!;
    // 单跑（-g 过滤）时前面用例被跳过：没有主链路的单，自己造一张并用
    // worker-1 推进到已验收（写法同 #1542 的用例）。
    let claimJobId = jobId;
    let claimAssignmentId = assignmentId;
    if (claimJobId === "") {
      claimJobId = (
        await publishE2eJob("requester-1", "E2E warranty response job")
      ).id;
      const assignment = await grabAndCheckIn("worker-1", claimJobId);
      await submitEvidence("worker-1", assignment.id);
      await acceptAssignment("requester-1", assignment.id);
      claimAssignmentId = assignment.id;
    }

    if (jobId === "") {
      await raiseWarrantyClaimOnJob(claimJobId);
    }

    const detailUrl = `/worker/assignments/${claimAssignmentId}`;
    await page.goto(detailUrl);
    if (page.url().includes("/login")) {
      await login(page, WORKER_PHONE, detailUrl);
    }

    // 返修区块恰好一个（三级标题「Warranty Claim」；Card 的直接子元素是
    // 标题，上一级就是整张卡）：open 的 Claim 那一条显示说明、状态
    // 「Waiting for your response」和两个按钮，各恰好一个。
    const blockTitle = page.getByRole("heading", {
      level: 3,
      name: "Warranty Claim",
      exact: true,
    });
    await expect(blockTitle).toHaveCount(1);
    const warrantyCard = blockTitle.locator("..");
    const claims = warrantyCard.getByRole("listitem");
    await expect(claims).toHaveCount(1);
    await expect(
      claims.getByText("Waiting for your response", { exact: true }),
    ).toBeVisible();
    await expect(
      claims.getByText("The kitchen tap is still dripping"),
    ).toBeVisible();
    const accept = page.getByRole("button", { name: "Accept repair" });
    const refuse = page.getByRole("button", { name: "Refuse", exact: true });
    await expect(accept).toHaveCount(1);
    await expect(refuse).toHaveCount(1);

    // 点「Refuse」：重定向回本页，这条 Claim 变「Warranty Claim refused」，
    // 两个按钮都消失；刷新后不变（已落库）。
    await refuse.click();
    await expect(
      claims.getByText("Warranty Claim refused", { exact: true }),
    ).toBeVisible();
    await expect(
      claims.getByText("Waiting for your response", { exact: true }),
    ).toHaveCount(0);
    await expect(accept).toHaveCount(0);
    await expect(refuse).toHaveCount(0);
    await page.reload();
    await expect(blockTitle).toHaveCount(1);
    await expect(
      claims.getByText("Warranty Claim refused", { exact: true }),
    ).toBeVisible();
    await expect(accept).toHaveCount(0);

    // Requester 再发起一张：区块里两条都有（按写入顺序，已拒绝的在前），
    // 按钮只跟在 open 的那条后面，已拒绝的那条没有。
    await raiseWarrantyClaimOnJob(claimJobId);
    await page.reload();
    await expect(blockTitle).toHaveCount(1);
    await expect(claims).toHaveCount(2);
    const refusedClaim = claims.nth(0);
    const openClaim = claims.nth(1);
    await expect(
      refusedClaim.getByText("Warranty Claim refused", { exact: true }),
    ).toBeVisible();
    await expect(refusedClaim.getByRole("button")).toHaveCount(0);
    await expect(
      openClaim.getByText("Waiting for your response", { exact: true }),
    ).toBeVisible();
    await expect(
      openClaim.getByText("The kitchen tap is still dripping"),
    ).toBeVisible();
    await expect(openClaim.getByRole("button")).toHaveCount(2);
    await expect(
      openClaim.getByRole("button", { name: "Accept repair" }),
    ).toHaveCount(1);
    await expect(
      openClaim.getByRole("button", { name: "Refuse", exact: true }),
    ).toHaveCount(1);

    // 点「Accept repair」：open 的那条变「Repair in progress」，两个按钮
    // 都消失；刷新后不变。
    await openClaim.getByRole("button", { name: "Accept repair" }).click();
    await expect(
      openClaim.getByText("Repair in progress", { exact: true }),
    ).toBeVisible();
    await expect(
      openClaim.getByText("Waiting for your response", { exact: true }),
    ).toHaveCount(0);
    await expect(accept).toHaveCount(0);
    await expect(refuse).toHaveCount(0);
    await page.reload();
    await expect(blockTitle).toHaveCount(1);
    await expect(
      openClaim.getByText("Repair in progress", { exact: true }),
    ).toBeVisible();
    await expect(accept).toHaveCount(0);

    // zh-CN：标题「返修」恰好一个，两条的状态都是中文（「已拒绝返修」
    // 「返修中」），英文标题和状态不出现（看完切回 en，不把语言偏好漏给
    // 后面的用例）。
    await switchLang(page, "zh-CN", detailUrl);
    const zhTitle = page.getByRole("heading", {
      level: 3,
      name: "返修",
      exact: true,
    });
    await expect(zhTitle).toHaveCount(1);
    const zhCard = zhTitle.locator("..");
    await expect(zhCard.getByText("返修中", { exact: true })).toBeVisible();
    await expect(
      zhCard.getByText("已拒绝返修", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Repair in progress")).toHaveCount(0);
    await expect(blockTitle).toHaveCount(0);
    await switchLang(page, "en", detailUrl);
    await expect(blockTitle).toHaveCount(1);
    await expect(
      openClaim.getByText("Repair in progress", { exact: true }),
    ).toBeVisible();
  });

  // 质保区块列出全部 Claim（#1543，#1484 拆 2/2，票面 Browser check）：
  // Requester 打开这张已验收的单，质保区块里有两条——上一条用例留下的
  // 一张已拒绝（先发起、已结束）和一张返修中（后发起、未结束）——新的
  // 在上，状态名各对；有未结束的 Claim，没有发起表单。zh-CN 标题
  //「质保」、状态「工人已接受返修」「工人拒绝返修」。只读，不改数据。
  test("requester-1 在已验收的工单详情看质保区块：列出全部 Claim（已结束 + 未结束），新的在上、没有发起表单（#1543）", async () => {
    const page = requesterPage!;
    // 单跑（-g 过滤）时前面用例被跳过：没有主链路的单，自己造一张并用
    // worker-1 推进到已验收，再留下一张已拒绝、一张返修中的 Claim（同上
    // 一条用例结束时的数据）。
    let claimJobId = jobId;
    if (claimJobId === "") {
      claimJobId = (
        await publishE2eJob("requester-1", "E2E warranty history job")
      ).id;
      const assignment = await grabAndCheckIn("worker-1", claimJobId);
      await submitEvidence("worker-1", assignment.id);
      await acceptAssignment("requester-1", assignment.id);
      const refused = await raiseWarrantyClaim(
        "requester-1",
        assignment.id,
        "The kitchen tap is still dripping",
      );
      await refuseWarrantyClaim("worker-1", refused.id);
      // 两张的发起时间至少差 1 毫秒：倒序才不落到「同刻按 id」。
      await expect
        .poll(() => Date.now())
        .toBeGreaterThan(refused.raisedAt.getTime());
      const accepted = await raiseWarrantyClaim(
        "requester-1",
        assignment.id,
        "The kitchen tap is still dripping",
      );
      await acceptWarrantyClaim("worker-1", accepted.id);
    }
    const detailUrl = `/requester/jobs/${claimJobId}`;
    await page.goto(detailUrl);
    if (page.url().includes("/login")) {
      await login(page, REQUESTER_PHONE, detailUrl);
    }

    // 二级标题「Warranty」恰好一个（Card 的直接子元素是标题，上一级
    // 就是整张卡），卡里恰好两条：新的在上——返修中（后发起）第一，
    // 已拒绝（先发起）第二；每条有自己的发起时间和说明。
    const warrantyHeading = page.getByRole("heading", {
      level: 2,
      name: "Warranty",
      exact: true,
    });
    await expect(warrantyHeading).toHaveCount(1);
    const warrantyCard = warrantyHeading.locator("..");
    const claims = warrantyCard.getByRole("listitem");
    await expect(claims).toHaveCount(2);
    const latestClaim = claims.nth(0);
    const earlierClaim = claims.nth(1);
    await expect(
      latestClaim.getByText("Worker accepted the repair", { exact: true }),
    ).toBeVisible();
    await expect(
      latestClaim.getByText("Worker declined the repair", { exact: true }),
    ).toHaveCount(0);
    await expect(
      earlierClaim.getByText("Worker declined the repair", { exact: true }),
    ).toBeVisible();
    await expect(
      earlierClaim.getByText("Worker accepted the repair", { exact: true }),
    ).toHaveCount(0);
    await expect(latestClaim.getByText(/^Requested on /)).toBeVisible();
    await expect(earlierClaim.getByText(/^Requested on /)).toBeVisible();
    await expect(
      latestClaim.getByText("The kitchen tap is still dripping"),
    ).toBeVisible();
    await expect(
      earlierClaim.getByText("The kitchen tap is still dripping"),
    ).toBeVisible();
    // 有未结束的 Claim：没有发起表单（说明框和提交按钮都不在）。
    await expect(page.getByLabel("What needs fixing")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Request a Warranty Claim" }),
    ).toHaveCount(0);

    // 刷新后还是两条、顺序不变（已落库）。
    await page.reload();
    await expect(warrantyHeading).toHaveCount(1);
    await expect(claims).toHaveCount(2);
    await expect(
      latestClaim.getByText("Worker accepted the repair", { exact: true }),
    ).toBeVisible();
    await expect(
      earlierClaim.getByText("Worker declined the repair", { exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("What needs fixing")).toHaveCount(0);

    // zh-CN：标题「质保」恰好一个，两条的状态都是中文、顺序不变，英文
    // 状态不出现（看完切回 en，不把语言偏好漏给后面的用例）。
    await switchLang(page, "zh-CN", detailUrl);
    const zhHeading = page.getByRole("heading", {
      level: 2,
      name: "质保",
      exact: true,
    });
    await expect(zhHeading).toHaveCount(1);
    const zhClaims = zhHeading.locator("..").getByRole("listitem");
    await expect(zhClaims).toHaveCount(2);
    await expect(
      zhClaims.nth(0).getByText("工人已接受返修", { exact: true }),
    ).toBeVisible();
    await expect(
      zhClaims.nth(1).getByText("工人拒绝返修", { exact: true }),
    ).toBeVisible();
    await expect(zhClaims.nth(0).getByText(/^发起时间：/)).toBeVisible();
    await expect(zhClaims.nth(1).getByText(/^发起时间：/)).toBeVisible();
    await expect(zhClaims.nth(0).getByText("你发起的返修申请")).toBeVisible();
    await expect(page.getByText("Worker accepted the repair")).toHaveCount(0);
    await expect(page.getByText("Worker declined the repair")).toHaveCount(0);
    await expect(page.getByLabel("需要返修的问题")).toHaveCount(0);
    await switchLang(page, "en", detailUrl);
    await expect(warrantyHeading).toHaveCount(1);
    await expect(claims).toHaveCount(2);
  });

  // 提交返修（#1582，#1487 拆 1/2，票面 Browser check）：原 Worker 在返修中
  // 的 Claim（上一条用例结束时留下的 accepted 那张）点「Submit repair」，
  // 这条变「Repair submitted, waiting for the requester's review」、按钮
  // 消失，刷新后不变；zh-CN 状态「已提交返修，等待对方确认」。原 Worker
  // 返修不动钱（ADR 0004）：Job / Assignment / 账本都不变。结束时这张单
  // 留下一张 repairSubmitted 的 Claim，后面的用例不受影响。
  test("worker-1 在返修中的 Warranty Claim 点「Submit repair」：已提交返修，等待对方确认（#1582）", async () => {
    const page = workerPage!;
    let submitJobId = jobId;
    let submitAssignmentId = assignmentId;
    if (jobId === "") {
      // 单跑（-g 过滤）时前面用例被跳过：自己造一张单，推进到返修中。
      const seeded = await seedWarrantyJobUntil(
        page,
        "accepted",
        "E2E warranty repair job",
      );
      submitJobId = seeded.jobId;
      submitAssignmentId = seeded.assignmentId;
    }

    const detailUrl = `/worker/assignments/${submitAssignmentId}`;
    await page.goto(detailUrl);
    if (page.url().includes("/login")) {
      await login(page, WORKER_PHONE, detailUrl);
    }

    // 返修区块恰好一个。这个单可能还有已结束的 Claim（整场跑时 #1569
    // 拒绝过一张），只看返修中的那条：状态「Repair in progress」，
    // 「Submit repair」按钮恰好一个，接受 / 拒绝不在。
    const blockTitle = page.getByRole("heading", {
      level: 3,
      name: "Warranty Claim",
      exact: true,
    });
    await expect(blockTitle).toHaveCount(1);
    const warrantyCard = blockTitle.locator("..");
    const claims = warrantyCard.getByRole("listitem");
    const inProgress = claims.filter({ hasText: "Repair in progress" });
    await expect(inProgress).toHaveCount(1);
    const submit = page.getByRole("button", { name: "Submit repair" });
    await expect(submit).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Accept repair" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Refuse", exact: true })).toHaveCount(0);

    // 原 Worker 返修不动钱（ADR 0004）：点之前记下这张 Job 的账本条数和
    // Job / Assignment 的状态（已验收的单 Job 仍是 grabbed、Assignment 是
    // accepted），提交后逐项比对。
    const ledgerBefore = await ledgerEntryCountOf(submitJobId);
    expect(ledgerBefore).toBeGreaterThan(0);
    const jobStatusBefore = (await repo.getJob(submitJobId))?.status;
    expect(jobStatusBefore).toBe("grabbed");
    expect((await repo.getAssignment(submitAssignmentId))?.status).toBe("accepted");

    // 点「Submit repair」：重定向回本页，这条 Claim 变「Repair
    // submitted, waiting for the requester's review」，按钮消失；刷新后
    // 不变（已落库）。提交返修（#2925）要照片（必填）：动文件控件前等
    // hydrate 翻面（#2642），选 1 张再提交。
    await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
    await page
      .locator('input[name="repairPhotos"]')
      .setInputFiles([PLACEHOLDER_PHOTO]);
    await submit.click();
    const submitted = claims.filter({
      hasText: "Repair submitted, waiting for the requester's review",
    });
    await expect(submitted).toHaveCount(1);
    await expect(inProgress).toHaveCount(0);
    await expect(submit).toHaveCount(0);
    await expect(warrantyCard.getByRole("button")).toHaveCount(0);
    await page.reload();
    await expect(blockTitle).toHaveCount(1);
    await expect(submitted).toHaveCount(1);
    await expect(submit).toHaveCount(0);

    // Job / Assignment / 账本都不变：账本条数相同，Job 仍是 grabbed、
    // Assignment 仍是 accepted。
    expect(await ledgerEntryCountOf(submitJobId)).toBe(ledgerBefore);
    expect((await repo.getJob(submitJobId))?.status).toBe(jobStatusBefore);
    expect((await repo.getAssignment(submitAssignmentId))?.status).toBe("accepted");

    // zh-CN：状态「已提交返修，等待对方确认」，没有「提交返修」按钮（看完
    // 切回 en，不把语言偏好漏给后面的用例）。
    await switchLang(page, "zh-CN", detailUrl);
    const zhTitle = page.getByRole("heading", {
      level: 3,
      name: "返修",
      exact: true,
    });
    await expect(zhTitle).toHaveCount(1);
    await expect(
      zhTitle
        .locator("..")
        .getByText("已提交返修，等待对方确认", { exact: true }),
    ).toHaveCount(1);
    await expect(
      page.getByText("Repair submitted, waiting for the requester's review"),
    ).toHaveCount(0);
    await expect(page.getByRole("button", { name: "提交返修" })).toHaveCount(0);
    await switchLang(page, "en", detailUrl);
    await expect(blockTitle).toHaveCount(1);
    await expect(submitted).toHaveCount(1);
  });

  // 确认返修完成（#1583，#1487 拆 2/2，票面 Browser check）：原 Worker 返修
  // 全程（Requester 发起 → Worker 接受 → Worker 提交返修 → Requester 确认）
  // 的最后一步，接着上一条用例留下的 repairSubmitted 的 Claim 做。Requester
  // 打开 Job 详情，质保区块列出这张单的全部 Claim（新的在前，#1543），
  // 第一条状态「Repair submitted, waiting for your review」、里面
  // 「Confirm repair is done」恰好一个；点它重定向回本页，这条状态变
  // 「Warranty Claim closed」、确认按钮消失，还在质保期内所以发起表单回来，
  // 刷新后不变；zh-CN 按钮是「确认返修完成」（确认前看）、状态「返修申请
  // 已关闭」。原 Worker 返修不动钱（ADR 0004）：账本条数不变，Job /
  // Assignment 状态不变。结束时这张 Claim 是 closed（不算未结束的 Claim），
  // 后面的用例不受影响。
  test("requester-1 在 Job 详情页点「Confirm repair is done」：Warranty Claim closed，质保期内的发起表单回来（#1583）", async () => {
    const requester = requesterPage!;
    let confirmJobId = jobId;
    let confirmAssignmentId = assignmentId;
    if (jobId === "") {
      // 单跑（-g 过滤）时前面用例被跳过：自己造一张单，走到 repairSubmitted。
      const seeded = await seedWarrantyJobUntil(
        workerPage!,
        "repairSubmitted",
        "E2E warranty confirm job",
      );
      confirmJobId = seeded.jobId;
      confirmAssignmentId = seeded.assignmentId;
    }

    const detailUrl = `/requester/jobs/${confirmJobId}`;
    await requester.goto(detailUrl);
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, detailUrl);
    }

    // 质保区块恰好一个（二级标题「Warranty」），列出这张单的全部 Claim、
    // 新的在前（#1543）。整场跑时这里有两张：repairSubmitted 的这张和
    // #1569 拒绝过的那张（说明文字相同，不能按说明定位）；单跑时只有一
    // 张。第一条状态「Repair submitted, waiting for your review」、说明是
    // 这张单的、「Confirm repair is done」在里面恰好一个；没有发起表单。
    const claimCount = jobId === "" ? 1 : 2;
    const warrantyHeading = requester.getByRole("heading", {
      level: 2,
      name: "Warranty",
      exact: true,
    });
    await expect(warrantyHeading).toHaveCount(1);
    const warrantyCard = warrantyHeading.locator("..");
    const claims = warrantyCard.getByRole("listitem");
    await expect(claims).toHaveCount(claimCount);
    const submitted = claims.nth(0);
    const submittedStatus = submitted.getByText(
      "Repair submitted, waiting for your review",
      { exact: true },
    );
    await expect(submittedStatus).toBeVisible();
    await expect(submitted.getByText("The kitchen tap is still dripping")).toBeVisible();
    const confirmButton = submitted.getByRole("button", {
      name: "Confirm repair is done",
    });
    await expect(confirmButton).toHaveCount(1);
    await expect(requester.getByLabel("What needs fixing")).toHaveCount(0);

    // zh-CN（确认前看）：按钮「确认返修完成」恰好一个、状态「已提交返修，
    // 等待你确认」，英文按钮不出现（看完切回 en）。
    await switchLang(requester, "zh-CN", detailUrl);
    const zhHeading = requester.getByRole("heading", {
      level: 2,
      name: "质保",
      exact: true,
    });
    await expect(zhHeading).toHaveCount(1);
    const zhClaims = zhHeading.locator("..").getByRole("listitem");
    await expect(zhClaims).toHaveCount(claimCount);
    await expect(
      zhClaims.nth(0).getByText("已提交返修，等待你确认", { exact: true }),
    ).toBeVisible();
    await expect(
      zhClaims.nth(0).getByRole("button", { name: "确认返修完成" }),
    ).toHaveCount(1);
    await expect(confirmButton).toHaveCount(0);
    await switchLang(requester, "en", detailUrl);
    await expect(confirmButton).toHaveCount(1);

    // 原 Worker 返修不动钱（ADR 0004）：点之前记下这张 Job 的账本条数和
    // Job / Assignment 的状态，确认后逐项比对。
    const ledgerBefore = await ledgerEntryCountOf(confirmJobId);
    expect(ledgerBefore).toBeGreaterThan(0);
    const jobStatusBefore = (await repo.getJob(confirmJobId))?.status;
    expect(jobStatusBefore).toBe("grabbed");
    expect((await repo.getAssignment(confirmAssignmentId))?.status).toBe("accepted");

    // 点「Confirm repair is done」：重定向回本页，状态变「Warranty Claim
    // closed」，按钮消失；还在质保期内，发起表单回来。刷新后不变（已落库）。
    await confirmButton.click();
    // 确认后还是第一条（列表不变，只是这条的状态变了）显示「Warranty
    // Claim closed」。确认按钮没了：整张卡里只剩发起表单的提交按钮。
    const closedStatus = claims.nth(0).getByText("Warranty Claim closed", {
      exact: true,
    });
    await expect(requester).toHaveURL(detailUrl);
    await expect(closedStatus).toBeVisible();
    await expect(claims).toHaveCount(claimCount);
    await expect(
      warrantyCard.getByText("Repair submitted, waiting for your review"),
    ).toHaveCount(0);
    await expect(confirmButton).toHaveCount(0);
    // 这条 closed 的 Claim 里不再有任何按钮；发起表单的提交按钮恰好一个。
    // 整场跑时第二条是 #1569 拒绝过的 Claim，质保期内可发起 Dispute
    // （#1978），它那一行带「Raise a Dispute」。
    await expect(claims.nth(0).getByRole("button")).toHaveCount(0);
    await expect(
      warrantyCard.getByRole("button", { name: "Request a Warranty Claim" }),
    ).toHaveCount(1);
    if (claimCount === 2) {
      await expect(
        claims.nth(1).getByRole("button", { name: "Raise a Dispute" }),
      ).toHaveCount(1);
    }
    await expect(requester.getByLabel("What needs fixing")).toBeVisible();
    await requester.reload();
    await expect(warrantyHeading).toHaveCount(1);
    await expect(claims).toHaveCount(claimCount);
    await expect(closedStatus).toBeVisible();
    await expect(confirmButton).toHaveCount(0);
    await expect(requester.getByLabel("What needs fixing")).toBeVisible();

    // 账本条数不变，Job 仍是 grabbed、Assignment 仍是 accepted。
    expect(await ledgerEntryCountOf(confirmJobId)).toBe(ledgerBefore);
    expect((await repo.getJob(confirmJobId))?.status).toBe(jobStatusBefore);
    expect((await repo.getAssignment(confirmAssignmentId))?.status).toBe("accepted");

    // zh-CN：状态「返修申请已关闭」，没有确认按钮，英文状态不出现（看完
    // 切回 en，不把语言偏好漏给后面的用例）。
    await switchLang(requester, "zh-CN", detailUrl);
    await expect(zhHeading).toHaveCount(1);
    await expect(zhClaims).toHaveCount(claimCount);
    await expect(
      zhClaims.nth(0).getByText("返修申请已关闭", { exact: true }),
    ).toBeVisible();
    await expect(
      requester.getByRole("button", { name: "确认返修完成" }),
    ).toHaveCount(0);
    await expect(requester.getByText("Warranty Claim closed")).toHaveCount(0);
    await switchLang(requester, "en", detailUrl);
    await expect(closedStatus).toBeVisible();
  });

  // Warranty Claim 四步站内通知（#2851，#2823 拆 2/3，票面 Browser check）：
  // 上面 #1542 / #1569 / #1582 / #1583 已经在界面上把主链路这张单的 Claim
  // 走完（发起、拒绝、再发起、接受、提交返修、确认），这里核对各步给对的人
  // 恰好各发了一条：发起 → worker-1（两次发起两条），拒绝 / 接受、提交返修 →
  // requester-1，确认关闭 → worker-1（assignedRepair 为 false）。再到两边的
  // 通知页看 en / zh-CN 文案，点开跳到 Assignment / Job 详情。单跑（-g 过滤）
  // 时前面用例被跳过：自己造一张单，界面上走发起、接受、提交、确认（没有
  // 拒绝那一步）。
  test("Warranty Claim 四步站内通知：发起与确认关闭发给 worker-1，接受 / 拒绝与提交返修发给 requester-1，en / zh-CN 文案、点开跳详情（#2851）", async () => {
    const requester = requesterPage!;
    const worker = workerPage!;
    const solo = jobId === "";
    let notifyJobId = jobId;
    let notifyAssignmentId = assignmentId;
    let notifyTitle = jobTitle;
    if (solo) {
      notifyTitle = "E2E warranty notify job";
      const seeded = await seedWarrantyJobUntil(
        worker,
        "repairSubmitted",
        notifyTitle,
      );
      notifyJobId = seeded.jobId;
      notifyAssignmentId = seeded.assignmentId;
      await requester.goto(`/requester/jobs/${notifyJobId}`);
      await requester
        .getByRole("button", { name: "Confirm repair is done" })
        .click();
      await expect(
        requester.getByText("Warranty Claim closed", { exact: true }),
      ).toBeVisible();
    }

    // 库里这张单的四类通知：收件人、kind、accepted / assignedRepair 逐条核对。
    const { rows } = await pool.query<{ line: string }>(
      `select user_id || ' ' || kind || ' ' ||
              coalesce(params->>'accepted', params->>'assignedRepair', '-') as line
         from notifications
        where kind = any($1) and params->>'jobId' = $2`,
      [
        [
          "warrantyClaimRaised",
          "warrantyClaimResponded",
          "warrantyRepairSubmitted",
          "warrantyClaimClosed",
        ],
        notifyJobId,
      ],
    );
    const expected = [
      "requester-1 warrantyClaimResponded true",
      "requester-1 warrantyRepairSubmitted -",
      "worker-1 warrantyClaimClosed false",
      "worker-1 warrantyClaimRaised -",
      ...(solo
        ? []
        : [
            "requester-1 warrantyClaimResponded false",
            "worker-1 warrantyClaimRaised -",
          ]),
    ].sort();
    expect(rows.map((r) => r.line).sort()).toEqual(expected);

    const assignmentPath = `/worker/assignments/${notifyAssignmentId}`;
    const jobPath = `/requester/jobs/${notifyJobId}`;
    const workerCases = [
      {
        en: `A warranty claim has been raised for job "${notifyTitle}". Please review it.`,
        zh: `工单「${notifyTitle}」有一张返修申请待你处理。`,
        count: solo ? 1 : 2,
      },
      {
        en: `The repair for job "${notifyTitle}" is confirmed done and the warranty claim is closed.`,
        zh: `工单「${notifyTitle}」的返修已确认完成，返修申请已关闭。`,
        count: 1,
      },
    ];
    const requesterCases = [
      {
        en: `The Worker accepted the warranty claim for job "${notifyTitle}".`,
        zh: `工人已接受工单「${notifyTitle}」的返修申请。`,
        count: 1,
      },
      {
        en: `The repair for job "${notifyTitle}" has been submitted. Please review it.`,
        zh: `工单「${notifyTitle}」的返修已提交，请确认。`,
        count: 1,
      },
      {
        en: `The Worker refused the warranty claim for job "${notifyTitle}"; an Operator will decide.`,
        zh: `工人已拒绝工单「${notifyTitle}」的返修申请，将由运营处理。`,
        count: solo ? 0 : 1,
      },
    ];

    const checkPage = async (
      page: Page,
      phone: string,
      listUrl: string,
      cases: { en: string; zh: string; count: number }[],
      href: string,
    ) => {
      await page.goto(listUrl);
      if (page.url().includes("/login")) {
        await login(page, phone, listUrl);
      }
      for (const c of cases) {
        await expect(page.getByText(c.en, { exact: true })).toHaveCount(c.count);
      }
      await switchLang(page, "zh-CN", listUrl);
      for (const c of cases) {
        await expect(page.getByText(c.zh, { exact: true })).toHaveCount(c.count);
      }
      await switchLang(page, "en", listUrl);
      // 点开：标记已读并跳到详情。
      for (const c of cases.filter((x) => x.count > 0)) {
        await page.goto(listUrl);
        await page
          .locator("ul li")
          .filter({ hasText: c.en })
          .first()
          .getByRole("button")
          .click();
        await expect(page).toHaveURL(href);
      }
    };

    await checkPage(
      worker,
      WORKER_PHONE,
      "/worker/notifications",
      workerCases,
      assignmentPath,
    );
    // 跳到的 Assignment 详情有返修区块，这张 Claim 已关闭。
    await expect(
      worker.getByRole("heading", { level: 3, name: "Warranty Claim", exact: true }),
    ).toBeVisible();
    await expect(
      worker.getByText("Warranty Claim closed", { exact: true }).first(),
    ).toBeVisible();

    await checkPage(
      requester,
      REQUESTER_PHONE,
      "/requester/notifications",
      requesterCases,
      jobPath,
    );
    await expect(
      requester.getByRole("heading", { level: 2, name: "Warranty", exact: true }),
    ).toBeVisible();
  });

  // 给 Requester 的评分（#589，票面 Browser check）：验收后的 Assignment
  // 详情出现 1–5 评分表单；提交后表单换成「已评分」与数字，刷新不变。
  // 评 3 分；这条是 worker-1 打给 Requester 的（被评方不是自己），下面
  // Tier 卡片的统计不受它影响。
  test("worker-1 验收后的工单详情：给 Requester 评分，提交后表单换成「已评分」（#589）", async () => {
    const page = workerPage!;
    await page.goto(`/worker/assignments/${assignmentId}`);

    await expect(
      page.getByRole("heading", { name: "Rate the requester" }),
    ).toBeVisible();
    const options = page.getByRole("radio", { name: /^[1-5]$/ });
    await expect(options).toHaveCount(5);
    await options.nth(2).check();
    await page.getByRole("button", { name: "Submit rating" }).click();

    // 提交后重定向回详情：表单消失，「已评分」段落与数字出现（段落是
    // 「Rated」文案 + 数字的两个节点，用 toContainText 断言数字）。
    const rated = page.getByText("Rated");
    await expect(rated).toBeVisible();
    await expect(rated).toContainText("3");
    await expect(page.getByRole("radio")).toHaveCount(0);
    // 刷新后仍是数字、没有表单（一次不可改）。
    await page.reload();
    await expect(page.getByText("Rated")).toContainText("3");
    await expect(page.getByRole("radio")).toHaveCount(0);
  });

  test("第二张 Job：打回 → 重交 → 第二次打回进入 Dispute", async () => {
    const page = requesterPage!;
    // accept 和 dispute 互斥：Dispute 支线用第二张 Job，不与第一张共用
    // Assignment。标题不同，列表页按标题断言才不会命中两行。
    const job = await publishE2eJob("requester-1", "E2E dispute job");
    disputeJobId = job.id;
    const assignment = await grabAndCheckIn("worker-1", disputeJobId);
    disputeAssignmentId = assignment.id;
    await submitEvidence("worker-1", assignment.id);

    await rejectOnce("requester-1", assignment.id);
    // 被打回的徽章是「Sent back」（#1259，原 Rejected）。
    await expectJobStatus(page, disputeJobId, "Sent back");

    // #1174 / #1288：打回一次后 Worker 详情页时间线 7 个节点，按时间先后
    // 是凭证 →「被打回」（done 带时间）→「返工待提交」（current）；还没有
    //「已转交运营裁决」。
    const worker = workerPage!;
    await worker.goto(`/worker/assignments/${assignment.id}`);
    const items = worker.locator("ol li");
    await expect(items).toHaveCount(7);
    await expect(items.nth(2)).toContainText("Evidence submitted");
    await expect(items.nth(4)).toContainText("Rework pending");
    await expect(items.nth(4)).toHaveAttribute("aria-current", "step");
    await expect(items.nth(3)).toContainText("Sent back");
    await expect(items.nth(3).locator("p").nth(1)).toHaveText(
      /^\d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    );
    await expect(
      worker.getByText("Referred to Operator for a decision"),
    ).toHaveCount(0);

    // #1214：第一次打回（没进过 Dispute）只有发起 Dispute 表单，没有
    // 裁决状态卡，也没有「终局」字样。
    await expect(
      worker.getByRole("heading", { name: "Raise a dispute" }),
    ).toBeVisible();
    await expect(
      worker.getByRole("button", { name: "Submit dispute" }),
    ).toHaveCount(1);
    await expect(
      worker.getByText("Waiting for the Operator's decision"),
    ).toHaveCount(0);

    // Rework：重交 Evidence 回到 evidenceSubmitted，第二次打回 → disputed。
    await submitEvidence("worker-1", assignment.id);
    await rejectOnce("requester-1", assignment.id);
    await expectJobStatus(page, disputeJobId, "In dispute");

    // #1174 / #1288：第二次打回直接进 Dispute 后时间线 8 个节点：重交的
    // 凭证 →「被打回」→「已转交运营裁决」（都 done 带时间，disputedAt 与
    // 第二次 rejectedAt 同一时刻）→「Dispute 中」（current），「已验收」
    // 不再是 current。
    await worker.reload();
    await expect(items).toHaveCount(8);
    await expect(items.nth(2)).toContainText("Evidence submitted");
    await expect(items.nth(3)).toContainText("Sent back");
    await expect(items.nth(4)).toContainText(
      "Referred to Operator for a decision",
    );
    await expect(items.nth(4).locator("p").nth(1)).toHaveText(
      /^\d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    );
    await expect(items.nth(5)).toContainText("In dispute");
    await expect(items.nth(5)).toHaveAttribute("aria-current", "step");
    await expect(items.nth(6)).toContainText("Accepted");
    await expect(items.nth(6)).not.toHaveAttribute("aria-current", "step");

    // #1214：disputed（还没有 Dispute 记录）显示裁决状态卡「等待 Operator
    // 裁决」，不提前露出「终局」，发起 Dispute 表单消失（与裁决卡互斥）。
    await expect(
      worker.getByRole("heading", {
        name: "Waiting for the Operator's decision",
      }),
    ).toBeVisible();
    await expect(worker.getByText("This decision is final.")).toHaveCount(0);
    await expect(
      worker.getByRole("button", { name: "Submit dispute" }),
    ).toHaveCount(0);
  });

  // #1210（票面 Browser check 1–3）：Operator Dispute 列表页（只读）。此刻
  // 库里唯一的待处理单就是上面两次打回自动进的 Dispute（没有 Dispute 记录）：
  // 表体恰好 1 行——已验收（acceptedAt 有值）和被拒（无 Dispute、无 Rework）
  // 的单都不列；行里是 Job 标题、状态徽章 In dispute，链接指向证据页
  // /operator/disputes/<assignmentId>（证据页本身在后续子票）。operator-2
  // 复用上面 Category 用例的登录会话（发码 60 秒限频，整场只登录一次）。
  test("Operator Dispute 列表：disputed 未结案的单、In dispute 徽章、证据页链接（#1210）", async () => {
    const page = operatorPage!;
    await page.goto("/operator/disputes");

    await expect(
      page.getByRole("heading", { level: 1, name: "Disputes" }),
    ).toBeVisible();
    // #1292（票面验收 2）：打开 Dispute 列表页时侧栏当前项是 Dispute
    // 入口（general 也显示，#22 决定 2A），不再是 config 的 Settings。
    const nav = page.getByRole("navigation", {
      name: "Operator main navigation",
    });
    await expect(
      nav.getByRole("link", { name: "Dispute", exact: true }),
    ).toHaveCount(1);
    await expect(
      nav.getByRole("link", { name: "Dispute", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    // 否定断言先锚定存在且唯一（#1101），再断言它不是当前项。
    await expect(
      nav.getByRole("link", { name: "Settings", exact: true }),
    ).toHaveCount(1);
    await expect(
      nav.getByRole("link", { name: "Settings", exact: true }),
    ).not.toHaveAttribute("aria-current", "page");
    const table = page.locator("table");
    await expect(
      table.getByRole("columnheader", { name: "Job", exact: true }),
    ).toBeVisible();
    await expect(
      table.getByRole("columnheader", { name: "Status", exact: true }),
    ).toBeVisible();

    const rows = table.locator("tbody tr");
    await expect(rows).toHaveCount(1);
    await expect(rows.nth(0)).toContainText("E2E dispute job");
    await expect(
      rows.nth(0).getByText("In dispute", { exact: true }),
    ).toBeVisible();
    // #1351：两次打回自动进的 Dispute，来源列显示「Rejected twice」。
    await expect(
      table.getByRole("columnheader", { name: "Origin", exact: true }),
    ).toBeVisible();
    await expect(
      rows.nth(0).getByRole("cell", { name: "Rejected twice", exact: true }),
    ).toBeVisible();
    await expect(
      rows.nth(0).getByRole("link", { name: "E2E dispute job" }),
    ).toHaveAttribute("href", `/operator/disputes/${disputeAssignmentId}`);
  });

  // #3627（#3616 拆 5）：运营 Dispute 列表服务端分页。此刻队列里已有上一
  // 条用例留下的待处理单（E2E dispute job，还没裁定），先从页面数出基线
  //（个位数，单页放得下），再补 50 条 Acceptance 行与 1 条未结案的质保行
  // 合计 51 条新的：Acceptance 直调 rawRepo 把 Assignment 转到 disputed
  //（与主链路「第二次打回自动进 Dispute」同一落点，isPendingAcceptanceDispute
  // 第一类），质保行走真实命令 raise → refuse → raiseDispute（写法同
  // operator.disputes.warranty.$claimId.test.ts 的 seedWarrantyDispute）。
  // 断言：第 1 页恰好 50 行、分页条「Page 1 of 2 · N total」；点「下一页」
  // URL 带 ?page=2，剩下的行都在，质保行恰在最后一页（阶段列 Warranty、
  // 状态与来源列都是「—」），两段拼页不重不漏；?page=99 越界压回最后一
  // 页、?page=abc 非法压回第 1 页。filler 的 Time Window 在 2020 年首尾
  // 相接（半开区间不算重叠，同一 Worker 连抢 50 张不撞 #479）、
  // publishedAt 同 #3087 逐分钟递增垫底；finally 里把 50 条 Assignment
  // 转成已验收、质保 Dispute 写 resolved_at，队列还原成基线，不污染后面
  // 的用例（写法同 no-show-appeal 结尾的裁定）。
  test("Operator Dispute 列表：?page= 服务端分页，Acceptance 与质保两段拼页（#3627）", async ({
    browser,
  }) => {
    for (const account of [
      DISPUTES_PAGER_REQUESTER,
      DISPUTES_PAGER_WORKER,
      DISPUTES_PAGER_WARRANTY_WORKER,
      DISPUTES_PAGER_OPERATOR,
    ]) {
      if ((await repo.getUser(account.id)) === undefined) {
        await repo.createUser(account);
      }
    }

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    const fillerAssignments: Assignment[] = [];
    let warrantyClaimId = "";
    try {
      await login(page, DISPUTES_PAGER_OPERATOR.phone, "/operator/disputes");
      // 基线：补数之前队列里已待处理的条数（整跑 = 上一条用例那 1 条；
      // 单跑 -g = 0）。count() 不自动等待，先等文档 load（SSR 整页到齐）
      // 再数，避免数在渲染完成之前。
      await page.waitForLoadState("load");
      const baseline = await page.locator("tbody tr").count();

      // 50 条 Acceptance filler：publishedAt 2020 年逐分钟递增（运营 Job
      // 列表排序垫底），Time Window 首尾相接（同一 Worker 不重叠）。
      const base = Date.UTC(2020, 0, 1);
      for (let i = 0; i < 50; i++) {
        const publishedAt = new Date(base + i * 60 * 1000);
        const saved = await rawRepo.saveJob({
          requesterId: DISPUTES_PAGER_REQUESTER.id,
          title: `E2E dispute pager job ${String(i + 1).padStart(2, "0")}`,
          description: {
            text: "Filler job for dispute pagination.",
            lang: "en",
          },
          price: 5000,
          timeWindow: {
            start: new Date(base + i * 2 * 60 * 60 * 1000),
            end: new Date(base + (i + 1) * 2 * 60 * 60 * 1000),
          },
          status: "open",
          publishedAt,
        });
        const grabbed = await rawRepo.claimJob(
          saved.id,
          DISPUTES_PAGER_WORKER.id,
          new Date(),
        );
        const disputed = await rawRepo.transitionAssignment(
          { ...grabbed!, status: "disputed", disputedAt: new Date() },
          preconditionOf("grabbed", grabbed!),
        );
        fillerAssignments.push(disputed!);
      }

      // 1 条未结案的质保期 Dispute：Job 带质保品类快照（carpet-cleaning，
      // warrantyDays 7），Assignment 直推到 accepted（acceptedAt 现在，
      // 恒在质保期内），raise → refuse → raiseDispute 走真实命令。
      const warrantyJob = await rawRepo.saveJob({
        requesterId: DISPUTES_PAGER_REQUESTER.id,
        title: "E2E warranty dispute pager job",
        description: {
          text: "Warranty row for dispute pagination.",
          lang: "en",
        },
        price: 5000,
        timeWindow: {
          start: new Date(base + 100 * 60 * 60 * 1000),
          end: new Date(base + 102 * 60 * 60 * 1000),
        },
        status: "open",
        publishedAt: new Date(base + 50 * 60 * 1000),
        category: snapshotOf(
          PRESET_CATEGORIES.find((c) => c.id === "carpet-cleaning")!,
        ),
      });
      const warrantyGrabbed = await rawRepo.claimJob(
        warrantyJob.id,
        DISPUTES_PAGER_WARRANTY_WORKER.id,
        new Date(),
      );
      const warrantyAccepted = await rawRepo.transitionAssignment(
        { ...warrantyGrabbed!, status: "accepted", acceptedAt: new Date() },
        preconditionOf("grabbed", warrantyGrabbed!),
      );
      const claim = await raiseWarrantyClaim(
        DISPUTES_PAGER_REQUESTER.id,
        warrantyAccepted!.id,
        "Tap leaking again",
      );
      await refuseWarrantyClaim(DISPUTES_PAGER_WARRANTY_WORKER.id, claim.id);
      await raiseE2eWarrantyDisputeWithPhoto(
        DISPUTES_PAGER_REQUESTER.id,
        claim.id,
        "Refused but still leaking",
      );
      warrantyClaimId = claim.id;

      // 总数 = 基线 + 51；基线 ≤ 49 时恰好两页（此刻至多 1，成立）。
      const total = baseline + 51;
      const pager = page.getByRole("navigation", { name: "Pagination" });
      const warrantyRow = page.getByRole("row", {
        name: /E2E warranty dispute pager job/,
      });

      // 第 1 页：恰好 50 行，分页条显示页码与总数；质保行排在所有
      // Acceptance 之后（#2027 起的顺序），不进第 1 页。
      await page.goto("/operator/disputes");
      await expect(page.locator("tbody tr")).toHaveCount(50);
      await expect(
        pager.getByText(`Page 1 of 2 · ${total} total`),
      ).toBeVisible();
      await expect(warrantyRow).toHaveCount(0);

      // 第 2 页：URL 带 ?page=2，剩下的行（含质保行）都在。
      await pager.getByRole("link", { name: "Next" }).click();
      await expect(page).toHaveURL(/\/operator\/disputes\?page=2$/);
      await expect(page.locator("tbody tr")).toHaveCount(total - 50);
      await expect(warrantyRow).toHaveCount(1);
      await expect(
        warrantyRow.getByRole("cell", { name: "Warranty", exact: true }),
      ).toBeVisible();
      // 质保行状态列与来源列都是「—」（#2027 / #1351）。
      await expect(
        warrantyRow.getByRole("cell", { name: "—" }),
      ).toHaveCount(2);

      // 越界 ?page=99 压回最后一页；非法 ?page=abc 压回第 1 页。
      await page.goto("/operator/disputes?page=99");
      await expect(
        pager.getByText(`Page 2 of 2 · ${total} total`),
      ).toBeVisible();
      await expect(page.locator("tbody tr")).toHaveCount(total - 50);
      await page.goto("/operator/disputes?page=abc");
      await expect(
        pager.getByText(`Page 1 of 2 · ${total} total`),
      ).toBeVisible();
      await expect(page.locator("tbody tr")).toHaveCount(50);
    } finally {
      await context.close();
      // 队列还原成基线：Acceptance filler 转成已验收（acceptedAt 有值即
      // 结案），质保 Dispute 写 resolved_at。断言中途失败也清理。
      for (const assignment of fillerAssignments) {
        await rawRepo.transitionAssignment(
          { ...assignment, status: "accepted", acceptedAt: new Date() },
          preconditionOf("disputed", assignment),
        );
      }
      if (warrantyClaimId !== "") {
        await pool.query(
          "update warranty_disputes set resolved_at = now() where claim_id = $1",
          [warrantyClaimId],
        );
      }
    }
  });

  // #2522（票面 Browser check）：Worker 头像就是核验通过的那张自拍。e2e
  // 自动写的种子核验记录 selfieRef 不是 UUID（不会显示），这里给 worker-1
  // 追加一条带真实照片的 verified 记录。Requester 详情页：disputed 未结案的
  // 单（窗口内）Worker 区块里有头像、图片读得回来；主单（已验收）把
  // acceptedAt 挪到 8 天前后区块仍在、头像消失（断言完还原，不影响后面的
  // 质保等步骤）；还没被 Grab 的单没有 Worker 区块也没有头像。Operator 的
  // Worker 详情页和 Dispute 证据页不受 7 天窗口限制，都有头像。
  test("Worker 头像：Requester 详情页窗口内显示、验收后第 8 天消失，Operator Worker 详情与 Dispute 证据页显示（#2522）", async () => {
    const photos = e2ePhotoStore();
    const idRef = await photos.put(PLACEHOLDER_JPEG_PHOTO.buffer, "image/jpeg");
    const selfieRef = await photos.put(
      PLACEHOLDER_JPEG_PHOTO.buffer,
      "image/jpeg",
    );
    const identity = new PostgresIdentityVerificationStore(pool);
    const recordId = crypto.randomUUID();
    const submitted = await identity.submit({
      id: recordId,
      workerId: "worker-1",
      documentType: "passport",
      expiresOn: isoDateYearsAhead(3, "01-01"),
      idPhotoRef: idRef,
      selfieRef,
      submittedAt: new Date(),
      // #2756：这条记录会成为 worker-1 的最新 verified，必须带工作权利
      //（公民），否则 worker-1 之后的 Grab 全被门槛拦下。
      workRightsType: "citizen",
    });
    expect(submitted.ok).toBe(true);
    const reviewed = await identity.review(recordId, {
      verified: true,
      reviewerId: "operator-1",
      at: new Date(),
      legalNameEnc:
        "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:U2VlZExlZ2FsTmFtZUNpcGhlcnRleHQ=",
      idNumberEnc:
        "v2:CCCCCCCCCCCCCCCC:DDDDDDDDDDDDDDDDDDDDDD==:U2VlZElkTnVtYmVyQ2lwaGVydGV4dA==",
    });
    expect(reviewed.ok).toBe(true);
    const avatarSrc = `/photos/${selfieRef}`;

    // Requester：disputed 未结案的单在窗口内，Worker 区块里有头像。
    const page = requesterPage!;
    const avatar = page.getByRole("img", { name: "Worker profile photo" });
    await page.goto(`/requester/jobs/${disputeJobId}`);
    await expect(
      page.getByRole("heading", { level: 2, name: "This worker" }),
    ).toBeVisible();
    await expect(avatar).toHaveCount(1);
    await expect(avatar).toHaveAttribute("src", avatarSrc);
    // 头像在 Worker 区块里：与区块标题同处一个容器。
    await expect(
      page
        .getByRole("heading", { level: 2, name: "This worker" })
        .locator("..")
        .getByRole("img", { name: "Worker profile photo" }),
    ).toHaveCount(1);
    await expect
      .poll(() =>
        avatar.evaluate((el) => (el as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
    const photoResponse = await page.request.get(avatarSrc);
    expect(photoResponse.status()).toBe(200);

    // 主单已验收：窗口内有头像；acceptedAt 挪到 8 天前后区块仍在、头像消失。
    await page.goto(`/requester/jobs/${jobId}`);
    await expect(
      page.getByRole("heading", { level: 2, name: "This worker" }),
    ).toBeVisible();
    await expect(avatar).toHaveAttribute("src", avatarSrc);
    const original = await pool.query<{ accepted_at: Date }>(
      "select accepted_at from assignments where id = $1",
      [assignmentId],
    );
    const acceptedAt = original.rows[0]?.accepted_at;
    expect(acceptedAt).toBeInstanceOf(Date);
    try {
      await pool.query(
        "update assignments set accepted_at = now() - interval '8 days' where id = $1",
        [assignmentId],
      );
      await page.reload();
      await expect(
        page.getByRole("heading", { level: 2, name: "This worker" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Favorite this worker" }),
      ).toBeVisible();
      await expect(avatar).toHaveCount(0);
    } finally {
      await pool.query(
        "update assignments set accepted_at = $2 where id = $1",
        [assignmentId, acceptedAt],
      );
    }

    // 还没被 Grab 的单：没有 Worker 区块，也没有头像。用 requester-1 还
    // 开着的 no-warranty 单（#689 造的），不另发单以免改动后面列表的行数。
    expect(noWarrantyJobId).not.toBe("");
    await page.goto(`/requester/jobs/${noWarrantyJobId}`);
    await expect(
      page.getByRole("heading", { name: "E2E no-warranty job" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 2, name: "This worker" }),
    ).toHaveCount(0);
    await expect(avatar).toHaveCount(0);

    // Operator：Worker 详情页与 Dispute 证据页都有头像（alt 带 Worker 名）。
    const operator = operatorPage!;
    const operatorAvatar = operator.getByRole("img", {
      name: /^Profile photo of .+/,
    });
    await operator.goto("/operator/workers/worker-1");
    await expect(operatorAvatar).toHaveCount(1);
    await expect(operatorAvatar).toHaveAttribute("src", avatarSrc);
    await operator.goto(`/operator/disputes/${disputeAssignmentId}`);
    await expect(operatorAvatar).toHaveCount(1);
    await expect(operatorAvatar).toHaveAttribute("src", avatarSrc);
  });

  // #1211（票面 Browser check 1–5）：Operator Dispute 证据页（只读，历史
  // 区块）。同一张 disputed 单：完工证据是重交后的（旧照片在打回的快照
  // 里）；两次打回各带打回照片与旧完工照片；Variation / 聊天两个空态，
  // Dispute 说明回落到最后一条打回（#2805）；zh-CN 区块标题变中文（断言完切回 en）。#1297：三组
  // 照片都是指向原图的网格缩略图（带 Dispute 照片的点开看原图在 #658
  // 的用例里）。operator-2 复用上面 Category 用例的登录会话。
  test("Operator Dispute 证据页：完工证据、两次打回（含旧照片）、两个空态、Dispute 说明回落到最后一条打回（#1211、#2805）", async () => {
    const page = operatorPage!;
    await page.goto(`/operator/disputes/${disputeAssignmentId}`);

    await expect(
      page.getByRole("heading", { level: 1, name: "E2E dispute job" }),
    ).toBeVisible();

    // #1292（票面验收 2）：证据页 /operator/disputes/<assignmentId> 下
    // 侧栏当前项仍是 Dispute 入口，不再回落到 config 的 Settings。
    const nav = page.getByRole("navigation", {
      name: "Operator main navigation",
    });
    await expect(
      nav.getByRole("link", { name: "Dispute", exact: true }),
    ).toHaveCount(1);
    await expect(
      nav.getByRole("link", { name: "Dispute", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    await expect(
      nav.getByRole("link", { name: "Settings", exact: true }),
    ).toHaveCount(1);
    await expect(
      nav.getByRole("link", { name: "Settings", exact: true }),
    ).not.toHaveAttribute("aria-current", "page");

    // 完工证据：说明原文 + 恰好 2 张照片；照片按 alt（= 区块标题）定位。
    await expect(
      page.getByRole("heading", { level: 2, name: "Completion evidence" }),
    ).toBeVisible();
    await expect(page.getByText("All done, photos attached.")).toBeVisible();
    await expect(
      page.getByRole("img", { name: "Completion evidence" }),
    ).toHaveCount(2);

    // 两次打回：理由各一次；打回照片共 2 张；旧完工照片快照共 4 张
    //（每条打回 2 张，#321）。#2805 起「Dispute 说明」也回落显示最后一条
    // 打回的理由，所以理由只在「打回」区块里数。
    const reworkCard = page
      .getByRole("heading", { level: 2, name: "Rework", exact: true })
      .locator("..");
    const rejections = reworkCard.getByText(
      "Part of the job is not finished as described, please redo it.",
    );
    await expect(rejections).toHaveCount(2);
    await expect(page.getByRole("img", { name: "Rework", exact: true })).toHaveCount(2);
    await expect(
      page.getByRole("img", {
        name: "Completion photos at the time of this rejection",
      }),
    ).toHaveCount(4);

    // #1297：照片是网格缩略图——每张 <img> 包在指向原图的链接里（链接
    // 的可访问名来自图片 alt），链接在新标签页打开；完工证据的 2 张方形
    // 缩略图并排（不再一张一行）。打回照片分属两次打回、每组一张，不跨
    // 组比并排。
    await expectThumbnailLinks(page, "Completion evidence", 2);
    await expectThumbnailLinks(page, "Rework", 2);
    await expectThumbnailLinks(
      page,
      "Completion photos at the time of this rejection",
      4,
    );
    await expectThumbnailGrid(page, "Completion evidence");

    // 有数据的三个区块不显示空态；没有数据的三个显示空态。
    await expect(
      page.getByText("No completion evidence submitted yet."),
    ).toHaveCount(0);
    await expect(
      page.getByText("No Rework has been ordered for this assignment."),
    ).toHaveCount(0);
    await expect(
      page.getByText("No variations on this assignment."),
    ).toBeVisible();
    await expect(
      page.getByText("No messages in this assignment."),
    ).toBeVisible();

    // #2805（UAT R4 G5，票面 Browser check 2）：两次打回自动进 Dispute、
    // 没有 Dispute 记录——「Dispute 说明」回落到最后一条打回：「Requester
    // 发起时填写的原因」标注、这条理由、恰好 1 张照片（打回时传的那张），
    // 不再是空态。先锚定说明存在，再断言空态不在（#1101）。
    const disputeCard = page
      .getByRole("heading", { level: 2, name: "Dispute statement" })
      .locator("..");
    await expect(
      disputeCard.getByText(
        "Reason the Requester gave when opening the Dispute",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      disputeCard.getByText(
        "Part of the job is not finished as described, please redo it.",
        { exact: true },
      ),
    ).toBeVisible();
    await expectThumbnailLinks(page, "Dispute statement", 1);
    await expect(
      page.getByText("No dispute record or statement yet."),
    ).toHaveCount(0);

    // #1212：裁决状态区块（只读）。这一单还没有 Dispute 记录：未裁决，
    // 区块里没有提交 / 确认留痕行。
    const rulingCard = page
      .getByRole("heading", { name: "Ruling status" })
      .locator("..");
    await expect(
      page.getByRole("heading", { name: "Ruling status" }),
    ).toBeVisible();
    await expect(rulingCard.getByText("Not ruled")).toBeVisible();
    await expect(rulingCard.getByText("Submitted by")).toHaveCount(0);
    await expect(rulingCard.getByText("Confirmed by")).toHaveCount(0);

    // zh-CN：区块标题与空态变中文，Dispute / Variation 保留英文；
    // 断言完切回 en，不把语言偏好漏给后面的用例。
    await switchLang(page, "zh-CN", `/operator/disputes/${disputeAssignmentId}`);
    await expect(
      page.getByRole("heading", { level: 2, name: "裁决状态" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 2, name: "完工凭证" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 2, name: "打回", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 2, name: "Variation" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 2, name: "Dispute 说明" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 2, name: "聊天记录" }),
    ).toBeVisible();
    // #2805：标注用 zh-CN 文案（Requester 按译名表译「发单方」），空态不出现。
    await expect(
      page.getByText("发单方发起时填写的原因", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("还没有 Dispute 记录或说明。")).toHaveCount(0);

    await switchLang(page, "en", `/operator/disputes/${disputeAssignmentId}`);
  });

  // #3337（#3325 第 7 项 3/4，票面 Browser check）：定位按保留期清理后，
  // Operator 的 Dispute 证据页「定位」一节和工单详情的事件记录按距离档
  // 显示。同一张 disputed 单先把两相坐标与距离档都置空（Worker 从未提供
  // 定位）：两页都是「未提供定位」；再写 check_in_distance_band =
  // within500m、evidence_distance_band = unavailable（清理后的样子）：
  // Check-in 显示「500 米内（定位已按保留期清理）」、完工显示「定位已按
  // 保留期清理」，不再出现「未提供定位」，.data 里不出 lat / lng（ADR
  // 0017）。改库前记下原值，finally 里还原，并切回 en，不漏给后面的用例。
  test("定位已按保留期清理：Dispute 证据页与工单详情显示距离档或「定位已按保留期清理」，从未提供仍是「未提供定位」（#3337）", async () => {
    const page = operatorPage!;
    const cols =
      "check_in_lat, check_in_lng, check_in_accuracy_m, check_in_located_at, evidence_lat, evidence_lng, evidence_accuracy_m, evidence_located_at, check_in_distance_band, evidence_distance_band";
    const { rows: saved } = await pool.query<Record<string, unknown>>(
      `select ${cols} from assignments where id = $1`,
      [disputeAssignmentId],
    );
    expect(saved).toHaveLength(1);
    const setBands = (checkIn: string | null, evidence: string | null) =>
      pool.query(
        `update assignments set check_in_lat = null, check_in_lng = null,
           check_in_accuracy_m = null, check_in_located_at = null,
           evidence_lat = null, evidence_lng = null,
           evidence_accuracy_m = null, evidence_located_at = null,
           check_in_distance_band = $2, evidence_distance_band = $3
         where id = $1`,
        [disputeAssignmentId, checkIn, evidence],
      );
    const evidencePath = `/operator/disputes/${disputeAssignmentId}`;
    const jobPath = `/operator/jobs/${disputeJobId}`;
    const locationRows = () => rowsOf(cardOf(page, "定位"));
    const eventsCard = () => cardOf(page, "事件记录");
    const checkInRow = () =>
      eventsCard().getByRole("row").filter({ hasText: "到场签到" });

    try {
      // 1. 从未提供定位（坐标与距离档都为空）：两页都是「未提供定位」。
      await setBands(null, null);
      await switchLang(page, "zh-CN", evidencePath);
      await expect(cell(locationRows(), "到场签到")).toHaveText("未提供定位");
      await expect(cell(locationRows(), "完工")).toHaveText("未提供定位");

      await page.goto(jobPath);
      await expect(checkInRow()).toHaveCount(1);
      await expect(checkInRow().getByRole("cell").last()).toHaveText(
        "未提供定位",
      );
      await expect(
        eventsCard().getByRole("cell", { name: "定位已按保留期清理" }),
      ).toHaveCount(0);

      // 2. 清理后保留距离档：within500m / unavailable。
      await setBands("within500m", "unavailable");
      await page.goto(evidencePath);
      await expect(cell(locationRows(), "到场签到")).toHaveText(
        "500 米内（定位已按保留期清理）",
      );
      await expect(cell(locationRows(), "完工")).toHaveText(
        "定位已按保留期清理",
      );
      await expect(
        cardOf(page, "定位").getByText("未提供定位"),
      ).toHaveCount(0);

      await page.goto(jobPath);
      await expect(checkInRow().getByRole("cell").last()).toHaveText(
        "500 米内（定位已按保留期清理）",
      );
      await expect(
        eventsCard().getByRole("cell", {
          name: "定位已按保留期清理",
          exact: true,
        }),
      ).toHaveCount(1);
      await expect(eventsCard().getByText("未提供定位")).toHaveCount(0);

      // ADR 0017：两页的 .data 里没有坐标字段。
      for (const path of [evidencePath, jobPath]) {
        const res = await page.request.get(`${path}.data`);
        expect(res.status()).toBe(200);
        expect(await res.text()).not.toMatch(/"(lat|lng)"/);
      }
    } finally {
      const s = saved[0]!;
      await pool.query(
        `update assignments set check_in_lat = $2, check_in_lng = $3,
           check_in_accuracy_m = $4, check_in_located_at = $5,
           evidence_lat = $6, evidence_lng = $7, evidence_accuracy_m = $8,
           evidence_located_at = $9, check_in_distance_band = $10,
           evidence_distance_band = $11
         where id = $1`,
        [
          disputeAssignmentId,
          s.check_in_lat,
          s.check_in_lng,
          s.check_in_accuracy_m,
          s.check_in_located_at,
          s.evidence_lat,
          s.evidence_lng,
          s.evidence_accuracy_m,
          s.evidence_located_at,
          s.check_in_distance_band,
          s.evidence_distance_band,
        ],
      );
      await switchLang(page, "en", evidencePath);
    }
  });

  // #824（票面 Browser check 1）：两次打回自动进入的 Dispute 没有 Dispute
  // 记录，Requester 详情页显示「等待 Operator 裁决」；等待裁决期间页面
  // 上没有「确认」也没有「交 Operator 终裁」（h2 的 accessible 名用
  // exact：h1 里也有 "dispute" 字样）。
  test("Dispute 详情页：显示等待 Operator 裁决，没有确认 / 终裁操作（#824）", async () => {
    const page = requesterPage!;
    await page.goto(`/requester/jobs/${disputeJobId}`);

    await expect(
      page.getByRole("heading", { name: "Dispute", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Waiting for the Operator's decision"),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Confirm acceptance" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Refer to the Operator" }),
    ).toHaveCount(0);
    // disputed 单也没有打回表单（canReject 为假，#1094）。
    await expect(
      page.getByRole("button", { name: "Reject and request rework" }),
    ).toHaveCount(0);
  });

  // #1168（票面 Browser check）：同一张 disputed 单切 zh-CN 后，裁决卡
  // 是「Dispute 裁决 / 等待运营裁决」，状态徽章「Dispute 中」，整页不出现
  // 英文 Worker / Operator（断言完切回 en，不把语言偏好漏给后面）。
  test("Dispute 详情页（zh-CN）：Dispute 裁决、等待运营裁决、徽章 Dispute 中（#1168）", async () => {
    const page = requesterPage!;
    await switchLang(page, "zh-CN", `/requester/jobs/${disputeJobId}`);

    await expect(
      page.getByRole("heading", { name: "Dispute 裁决" }),
    ).toBeVisible();
    await expect(page.getByText("等待运营裁决")).toBeVisible();
    await expect(page.getByText("Dispute 中")).toBeVisible();
    const body = await page.locator("body").innerText();
    expect(body).not.toContain("Operator");
    expect(body).not.toContain("Worker");
    expect(body).not.toContain("Requester");

    await switchLang(page, "en", `/requester/jobs/${disputeJobId}`);
  });

  // #824（票面 Browser check 2）：Operator 下 Rework、Worker 重交证据后，
  // 详情页只剩「确认」和「交 Operator 终裁」两个操作；点终裁后显示
  // 等待 Operator 裁决，两个按钮都消失。
  test("Rework 后重交证据：确认 / 交 Operator 终裁两个操作，终裁后按钮消失（#824）", async () => {
    // #1294（票面 Browser check）：disputed 单由 operator-2 在证据页选
    // 「Order Rework」提交 → 页面显示 Rework ordered、表单消失。这单是两次
    // 打回进的 Dispute，提交前没有「Rework 后交终裁」提示。之后 Worker
    // 重交证据回到待验收（reworkSubmitted）。
    const operatorEvidence = operatorPage!;
    await operatorEvidence.goto(`/operator/disputes/${disputeAssignmentId}`);
    const rulingCard = operatorEvidence
      .getByRole("heading", { name: "Ruling status" })
      .locator("..");
    const reworkOption = rulingCard.getByRole("radio", {
      name: "Order Rework",
    });
    await expect(reworkOption).toBeVisible();
    await expect(
      rulingCard.getByText("A Rework was ordered for this dispute"),
    ).toHaveCount(0);
    // #1350（票面 Browser check 3）：两次打回自动进的 Dispute 没有交终裁
    // 留痕，裁决区不渲染「Escalated by / Escalated at」两行。
    await expect(
      rulingCard.getByText("Escalated by", { exact: true }),
    ).toHaveCount(0);
    await expect(
      rulingCard.getByText("Escalated at", { exact: true }),
    ).toHaveCount(0);
    await reworkOption.check();
    await rulingCard.getByRole("button", { name: "Submit ruling" }).click();

    // #1212：Rework 留痕后证据页的裁决状态区块显示已要求 Rework，提交人
    // 是下 Rework 的 Operator 2，确认人、确认时间都还是「—」（重交证据不
    // 改变 Dispute 记录，区块只读）。
    await expect(rulingCard.getByText("Rework ordered")).toBeVisible();
    await expect(
      rulingCard.getByRole("button", { name: "Submit ruling" }),
    ).toHaveCount(0);
    await expect(rulingCard.getByText("Submitted by")).toBeVisible();
    await expect(rulingCard.getByText("Operator 2")).toBeVisible();
    await expect(rulingCard.getByText("—", { exact: true })).toHaveCount(2);

    await submitEvidence("worker-1", disputeAssignmentId);

    const page = requesterPage!;
    await page.goto(`/requester/jobs/${disputeJobId}`);
    await expect(
      page.getByRole("button", { name: "Confirm acceptance" }),
    ).toBeVisible();
    const escalate = page.getByRole("button", {
      name: "Refer to the Operator",
    });
    await expect(escalate).toBeVisible();
    // reworkSubmitted 也没有打回表单（canReject 为假，#1094）。
    await expect(
      page.getByRole("button", { name: "Reject and request rework" }),
    ).toHaveCount(0);

    await escalate.click();

    // 提交后 302 回本页重读 loader：显示等待 Operator 裁决，两个按钮都
    // 消失（验收区随状态一起消失）。
    await expect(
      page.getByText("Waiting for the Operator's decision"),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Confirm acceptance" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Refer to the Operator" }),
    ).toHaveCount(0);

    // #1210：escalate 回 disputed 的单（reworkOrderedAt 有值、resolvedAt
    // 为空）仍在待处理列表里，同一张 Assignment 只出现一行——先等上面
    // 的按钮断言走完（终裁已落库）再查列表。
    const operator = operatorPage!;
    await operator.goto("/operator/disputes");
    const disputeRows = operator.locator("table tbody tr");
    await expect(disputeRows).toHaveCount(1);
    await expect(disputeRows.nth(0)).toContainText("E2E dispute job");
    await expect(
      disputeRows.nth(0).getByText("In dispute", { exact: true }),
    ).toBeVisible();
    // #1351：Rework 后交终裁（escalatedAt 已留痕），来源列从「Rejected
    // twice」变成「Escalated after rework」。
    await expect(
      disputeRows
        .nth(0)
        .getByRole("cell", { name: "Escalated after rework", exact: true }),
    ).toBeVisible();
    await expect(
      disputeRows
        .nth(0)
        .getByRole("cell", { name: "Rejected twice", exact: true }),
    ).toHaveCount(0);
    await expect(
      disputeRows
        .nth(0)
        .getByRole("link", { name: "E2E dispute job" }),
    ).toHaveAttribute("href", `/operator/disputes/${disputeAssignmentId}`);
  });

  // #1293（票面 Browser check）：证据页的资金类裁决表单。此刻这张单是
  // escalate 回 disputed、仍未裁决的形态（reworkOrderedAt 有值）：表单
  // 出现、带 Rework 提示；选「按比例拆分」输全角 ３０ 提交报错且状态仍
  // 未裁决；改输 30 出现三行预览（基数 NZ$120.00，Worker 30% → NZ$36.00
  // + Requester NZ$84.00 = 基数），提交后变「待财务确认」、表单消失。
  // 提交只留痕（Assignment 保持 disputed），operator-2 复用登录会话。
  test("证据页资金类裁决表单：拆分校验、预览、提交后待财务确认（#1293）", async () => {
    const page = operatorPage!;
    await page.goto(`/operator/disputes/${disputeAssignmentId}`);

    const rulingCard = page
      .getByRole("heading", { name: "Ruling status" })
      .locator("..");
    await expect(rulingCard.getByText("Not ruled")).toBeVisible();
    await expect(
      rulingCard.getByText("A Rework was ordered for this dispute"),
    ).toBeVisible();
    // #1350：交终裁留痕（requester-1 在上一个用例点「Refer to the
    // Operator」交终裁）：裁决区多出「Escalated by / Escalated at」两行，
    // 人是 Requester 1、时间有值（只核对 en 格式，不写死日期，#1347 同款）。
    await expect(
      rulingCard.getByText("Escalated by", { exact: true }),
    ).toBeVisible();
    await expect(
      rulingCard
        .getByText("Escalated by", { exact: true })
        .locator("xpath=following-sibling::dd[1]"),
    ).toHaveText("Requester 1");
    await expect(
      rulingCard.getByText("Escalated at", { exact: true }),
    ).toBeVisible();
    await expect(
      rulingCard
        .getByText("Escalated at", { exact: true })
        .locator("xpath=following-sibling::dd[1]"),
    ).toHaveText(/^\d{1,2} [A-Z][a-z]{2} \d{4}, \d{1,2}:\d{2} (am|pm)$/);
    for (const option of [
      "Pay worker in full",
      "Refund requester in full",
      "Split by percentage",
    ]) {
      await expect(
        rulingCard.getByRole("radio", { name: option }),
      ).toBeVisible();
    }
    // 已下过 Rework 的单只剩资金类选项（#1294）。
    await expect(
      rulingCard.getByRole("radio", { name: "Order Rework" }),
    ).toHaveCount(0);

    // 全角 ３０ 提交：字段错误就近显示，状态仍是未裁决、表单还在。
    await rulingCard
      .getByRole("radio", { name: "Split by percentage" })
      .check();
    await rulingCard.getByLabel("Worker share (%)").fill("３０");
    await rulingCard.getByRole("button", { name: "Submit ruling" }).click();
    await expect(
      rulingCard.getByText(
        "Enter the worker share as a percentage more than 0 and less than 100",
      ),
    ).toBeVisible();
    await expect(rulingCard.getByText("Not ruled")).toBeVisible();

    // 改输合法的 30：三行预览出现，两边之和等于基数（Job 价格 12000 分）。
    await rulingCard.getByLabel("Worker share (%)").fill("30");
    await expect(rulingCard.getByText("Split base")).toBeVisible();
    await expect(rulingCard.getByText("NZ$120.00")).toBeVisible();
    await expect(rulingCard.getByText("Worker receives")).toBeVisible();
    await expect(rulingCard.getByText("NZ$36.00")).toBeVisible();
    await expect(rulingCard.getByText("Refunded to requester")).toBeVisible();
    await expect(rulingCard.getByText("NZ$84.00")).toBeVisible();

    // 提交后 PRG 回本页：待财务确认 + 裁决内容行（拆分 · Worker 份额
    // 30%），表单消失。
    await rulingCard.getByRole("button", { name: "Submit ruling" }).click();
    await expect(
      rulingCard.getByText("Pending finance confirmation"),
    ).toBeVisible();
    await expect(
      rulingCard.getByText("Split by percentage · Worker share 30%"),
    ).toBeVisible();
    await expect(
      rulingCard.getByRole("button", { name: "Submit ruling" }),
    ).toHaveCount(0);
    await expect(rulingCard.getByRole("radio")).toHaveCount(0);
    // #1295：裁决待财务确认时，general Operator 看不到财务确认按钮（先断言
    // 裁决区块存在且唯一，避免定位空过）。
    await expect(rulingCard).toHaveCount(1);
    await expect(
      rulingCard.getByRole("button", { name: "Confirm ruling" }),
    ).toHaveCount(0);
  });

  // #658：/photos/:ref 认得 Dispute 记录里的说明照片，按 Assignment 可见性
  // 放行。第二张 Job 是两次打回自动进的 Dispute（没有记录），这里另开一张：
  // 打回一次后 worker-1 带照片发起 Dispute（夹具走真实命令层），照片只在
  // disputes.photo_refs 里，不被任何 Assignment 引用——去掉路由 Dispute
  // 分支的可见性判断，worker-2 那条就会变红。本单 Requester、finance
  // Operator、别的 Requester 由 app/routes/photos.test.ts 覆盖。#1297 起
  // 同一张照片在 Operator 证据页上按网格缩略图点开看原图，也在这里断言。
  // #1401：rejectOnce 走真实打回命令存下的打回照片没有 contentType，读回
  // 按字节魔数识别成 image/png，同样在证据页上点开看原图——也在这里断言。
  test("Dispute 说明照片：本单 Worker 与 general Operator 200，别的 Worker 404（#658）", async () => {
    const job = await publishE2eJob("requester-1", "E2E dispute photo job");
    const assignment = await grabAndCheckIn("worker-1", job.id);
    await submitEvidence("worker-1", assignment.id);
    const rejected = await rejectOnce("requester-1", assignment.id);
    const ref = await raiseE2eDisputeWithPhoto("worker-1", assignment.id);

    const own = await workerPage!.request.get(`/photos/${ref}`);
    expect(own.status()).toBe(200);
    expect(own.headers()["content-type"]).toBe(PLACEHOLDER_JPEG_PHOTO.mimeType);

    const operator = await operatorPage!.request.get(`/photos/${ref}`);
    expect(operator.status()).toBe(200);
    expect(operator.headers()["content-type"]).toBe(
      PLACEHOLDER_JPEG_PHOTO.mimeType,
    );

    const outsider = await worker2Page!.request.get(`/photos/${ref}`);
    expect(outsider.status()).toBe(404);

    // #1297（票面 Browser check）：Dispute 照片在 Operator 证据页上是指向
    // 原图的缩略图（链接可访问名 = Dispute 说明区块标题，href 就是上面
    // 200 的那个地址）；点开在新标签页打开原图并解码成功，证据页自己
    // 留在原处（不丢滚动位置）。
    const page = operatorPage!;
    await page.goto(`/operator/disputes/${assignment.id}`);
    await expectThumbnailLinks(page, "Dispute statement", 1);
    // #2805（票面 Browser check 3）：Worker 发起（有 Dispute 记录）的单，
    //「Dispute 说明」仍是 Worker 的说明，没有「Requester 发起时填写的
    // 原因」标注。先锚定说明存在，再断言标注不在（#1101）。
    const statementCard = page
      .getByRole("heading", { level: 2, name: "Dispute statement" })
      .locator("..");
    await expect(
      statementCard.getByText(
        "The job was finished as described, see the photo.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      page.getByText("Reason the Requester gave when opening the Dispute"),
    ).toHaveCount(0);
    const thumbnail = page.getByRole("link", {
      name: "Dispute statement",
      exact: true,
    });
    await expect(thumbnail).toHaveAttribute("href", `/photos/${ref}`);
    const opened = page.waitForEvent("popup");
    await thumbnail.click();
    const original = await opened;
    await original.waitForLoadState("load");
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    expect(original.url()).toBe(`${origin}/photos/${ref}`);
    await expect
      .poll(() =>
        original
          .locator("img")
          .evaluate((el) => (el as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
    expect(page.url()).toBe(`${origin}/operator/disputes/${assignment.id}`);
    await original.close();

    // #1401（票面 Browser check）：上面的 rejectOnce 经真实打回命令存下
    // 一张打回照片（不带 contentType，只有字节）。/photos/:ref 按字节魔数
    // 识别成 image/png + nosniff；它在证据页「打回」区块是指向原图的
    // 缩略图，点开在新标签页直接显示原图并解码成功——改之前这个地址回
    // application/octet-stream，点开是下载。
    const rejectionRef = rejected.rejections.at(-1)?.photoRefs[0];
    if (rejectionRef === undefined) {
      throw new Error(`打回记录里没有照片 ref：${assignment.id}`);
    }
    const reworkPhoto = await page.request.get(`/photos/${rejectionRef}`);
    expect(reworkPhoto.status()).toBe(200);
    expect(reworkPhoto.headers()["content-type"]).toBe("image/png");
    expect(reworkPhoto.headers()["x-content-type-options"]).toBe("nosniff");
    // ref 带伪造扩展名不是合法的照片地址：404，不会按扩展名当图片或页面返回。
    const forgedExtension = await page.request.get(
      `/photos/${rejectionRef}.png`,
    );
    expect(forgedExtension.status()).toBe(404);

    await expectThumbnailLinks(page, "Rework", 1);
    const reworkThumbnail = page.getByRole("link", {
      name: "Rework",
      exact: true,
    });
    await expect(reworkThumbnail).toHaveAttribute(
      "href",
      `/photos/${rejectionRef}`,
    );
    const reworkOpened = page.waitForEvent("popup");
    await reworkThumbnail.click();
    const reworkOriginal = await reworkOpened;
    await reworkOriginal.waitForLoadState("load");
    expect(reworkOriginal.url()).toBe(`${origin}/photos/${rejectionRef}`);
    await expect
      .poll(() =>
        reworkOriginal
          .locator("img")
          .evaluate((el) => (el as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
    expect(page.url()).toBe(`${origin}/operator/disputes/${assignment.id}`);
    await reworkOriginal.close();
  });

  // #3543：/photos/:ref 的 Assignment 分支改为按 ref 反查一行
  //（findAssignmentByPhotoRef），不再整表读。用上面「第二张 Job」两次打回
  // 进 Dispute 的那条 Assignment（worker-1 / requester-1），它的照片 ref
  // 分布在签到（beforePhotoRefs）、当前完工证据（evidence.photoRefs）、
  // 打回照片（rejections[].photoRefs）和第一次提交的完工证据（只在
  // rejections[0].evidencePhotoRefs 里）四处：每张都给本单 Worker、本单
  // Requester、general Operator 200（image/png + nosniff + no-store），
  // 别的 Worker 404；页面与 .data 请求一致；不存在的合法 ref 404。
  // 旧列 beforePhotoRef、恶意 ref 与调用计数由契约测试与
  // app/routes/photos.test.ts 覆盖。
  test("Assignment 照片四处引用：本单 Worker、Requester、Operator 200，别的 Worker 404，页面与 .data 一致（#3543）", async () => {
    const assignment = await repo.getAssignment(disputeAssignmentId);
    if (assignment === undefined) {
      throw new Error(`找不到 Dispute 支线的 Assignment：${disputeAssignmentId}`);
    }
    const firstRejection = assignment.rejections[0];
    const refs = {
      before: assignment.beforePhotoRefs?.[0],
      evidence: assignment.evidence?.photoRefs[0],
      rejectionPhoto: firstRejection?.photoRefs[0],
      firstEvidence: firstRejection?.evidencePhotoRefs?.find(
        (r) => !(assignment.evidence?.photoRefs ?? []).includes(r),
      ),
    };
    for (const [where, ref] of Object.entries(refs)) {
      if (ref === undefined) {
        throw new Error(`Assignment 上缺 ${where} 照片：${disputeAssignmentId}`);
      }
    }

    const allowed = [workerPage!, requesterPage!, operatorPage!];
    for (const [where, ref] of Object.entries(refs)) {
      for (const page of allowed) {
        const res = await page.request.get(`/photos/${ref}`);
        expect(res.status(), `${where} ${page.url()}`).toBe(200);
        expect(res.headers()["content-type"]).toBe("image/png");
        expect(res.headers()["x-content-type-options"]).toBe("nosniff");
        expect(res.headers()["cache-control"]).toBe("private, no-store");
        const dataRes = await page.request.get(`/photos/${ref}.data`);
        expect(dataRes.status(), `${where} .data ${page.url()}`).toBe(200);
      }
      const outsider = await worker2Page!.request.get(`/photos/${ref}`);
      expect(outsider.status(), `${where} worker-2`).toBe(404);
      const outsiderData = await worker2Page!.request.get(
        `/photos/${ref}.data`,
      );
      expect(outsiderData.status(), `${where} worker-2 .data`).toBe(404);
    }

    const unknown = await requesterPage!.request.get(
      "/photos/00000000-0000-4000-8000-000000000000",
    );
    expect(unknown.status()).toBe(404);
  });

  // #2515（身份核验 3/14）：/photos/:ref 的身份核验照片分支。证件照只给
  // Operator，Worker 本人、别的 Worker、Requester 一律 404；自拍（头像）
  // 给 Operator，Requester（含 Organization 的 Member）只在这个 Worker
  // 有一条自己能看到的 Assignment、且在 selfieWindowOpen 窗口内时 200，
  // 验收后第 8 天起、abandoned（withdrawn）的单、无关 Requester 都 404，
  // Worker 本人也 404。账号全是本用例专用号（…25150–25154），不弄脏种子
  // 账号的列表与金额；验收窗口不走真实验收（会记账、改 Payout 相关断言），
  // 改 assignments 两列模拟后还原，最后两张单都由 Worker 开工前放弃、
  // Requester 取消，不留 open 单。两档 Operator、disputed 窗口与恶意 ref
  // 由 app/routes/photos.test.ts、app/core/selfie-access.test.ts 覆盖。
  test("身份核验照片：证件照只给 Operator，自拍按窗口给本单 Requester 与 Organization Member（#2515）", async ({
    browser,
  }) => {
    const worker = await repo.createUser({ phone: IV_WORKER_PHONE, role: "worker" });
    const requester = await repo.createUser({
      phone: IV_REQUESTER_PHONE,
      role: "requester",
    });
    const member = await repo.createUser({ phone: IV_MEMBER_PHONE, role: "requester" });
    await repo.createUser({ phone: IV_OUTSIDER_PHONE, role: "requester" });
    // 常驻 Ōtāhuhu 到默认地址（Mount Wellington）约 3.5 km，类目含夹具默认
    // 的 general-repair，Grab 走得通。
    await repo.saveWorkerProfile({
      userId: worker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: ["general-repair"],
      equipment: [...EQUIPMENT_IDS],
    });
    // Organization 的管理员也用专用号（不登录）：seedE2eOrganization 让
    // requester-1 当管理员，会多出一个组织、组织单进它的列表。
    const orgAdmin = await repo.createUser({
      phone: IV_ORG_ADMIN_PHONE,
      role: "requester",
    });
    const org = await repo.createOrganizationWithAdmin(
      {
        name: "E2E Identity Verification Org Ltd",
        nzbn: "9429039990012",
        createdAt: new Date(),
      },
      orgAdmin.id,
    );
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: member.id,
      role: "member",
    });

    // 核验记录：两张照片放进同一个 S3 桩，记录走真实 PG store。审核
    // 通过：Requester 只能看当前头像（seq 最大的 verified 记录的自拍，
    // #2597），pending 的自拍对 Requester 是 404。
    const photos = e2ePhotoStore();
    const idRef = await photos.put(PLACEHOLDER_JPEG_PHOTO.buffer, "image/jpeg");
    const selfieRef = await photos.put(
      PLACEHOLDER_JPEG_PHOTO.buffer,
      "image/jpeg",
    );
    const identity = new PostgresIdentityVerificationStore(pool);
    // #2597：当前头像之外的三种自拍——先通过一条（之后被替代的旧头像）、
    // 再驳回一条，当前头像那条最后通过；待审核的那条在当前头像之后提交。
    // 这三张对 Requester 都是 404，对 Operator 都是 200。
    const reviewEnc = {
      legalNameEnc:
        "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:U2VlZExlZ2FsTmFtZUNpcGhlcnRleHQ=",
      idNumberEnc:
        "v2:CCCCCCCCCCCCCCCC:DDDDDDDDDDDDDDDDDDDDDD==:U2VlZElkTnVtYmVyQ2lwaGVydGV4dA==",
    };
    const submitSelfie = async (
      outcome: "verified" | "rejected" | "pending",
    ) => {
      const id = crypto.randomUUID();
      const ref = await photos.put(PLACEHOLDER_JPEG_PHOTO.buffer, "image/jpeg");
      const result = await identity.submit({
        id,
        workerId: worker.id,
        documentType: "passport",
        expiresOn: isoDateYearsAhead(3, "01-01"),
        idPhotoRef: await photos.put(
          PLACEHOLDER_JPEG_PHOTO.buffer,
          "image/jpeg",
        ),
        selfieRef: ref,
        submittedAt: new Date(),
        // #2756：verified 的最新记录要带公民工作权利，Worker 后面的 Grab
        // 才不被门槛拦下（pending / rejected 的记录带不带都不影响判定）。
        workRightsType: "citizen",
      });
      expect(result.ok).toBe(true);
      if (outcome === "verified") {
        const review = await identity.review(id, {
          verified: true,
          reviewerId: "operator-1",
          at: new Date(),
          ...reviewEnc,
        });
        expect(review.ok).toBe(true);
      } else if (outcome === "rejected") {
        const review = await identity.review(id, {
          verified: false,
          reviewerId: "operator-1",
          at: new Date(),
          reason: "selfie blurry",
        });
        expect(review.ok).toBe(true);
      }
      return ref;
    };
    const supersededSelfieRef = await submitSelfie("verified");
    const rejectedSelfieRef = await submitSelfie("rejected");
    const recordId = crypto.randomUUID();
    const submitted = await identity.submit({
      id: recordId,
      workerId: worker.id,
      documentType: "passport",
      expiresOn: isoDateYearsAhead(3, "01-01"),
      idPhotoRef: idRef,
      selfieRef,
      submittedAt: new Date(),
      // #2756：当前头像这条是 worker 的最新 verified，带公民工作权利。
      workRightsType: "citizen",
    });
    expect(submitted.ok).toBe(true);
    const reviewed = await identity.review(recordId, {
      verified: true,
      reviewerId: "operator-1",
      at: new Date(),
      legalNameEnc:
        "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:U2VlZExlZ2FsTmFtZUNpcGhlcnRleHQ=",
      idNumberEnc:
        "v2:CCCCCCCCCCCCCCCC:DDDDDDDDDDDDDDDDDDDDDD==:U2VlZElkTnVtYmVyQ2lwaGVydGV4dA==",
    });
    expect(reviewed.ok).toBe(true);
    const pendingSelfieRef = await submitSelfie("pending");
    expect(await identity.currentAvatarRef(worker.id)).toBe(selfieRef);

    // 个人单（requester）与 Organization 单（member 可见）各一张，专用
    // Worker 都 Grab。新号在 Favorite / Priority Window 内只能等待，压到
    // 0 抢完立即还原（写法同 dropoff-area-before-grab）。
    const personalJob = await publishE2eJob(requester.id, "E2E identity selfie job");
    const orgJob = await publishE2eJob(org.id, "E2E identity selfie org job");
    const openPhase = await repo.getOpenPhaseConfig();
    await repo.saveOpenPhaseConfig({
      ...openPhase,
      favoriteMinutes: 0,
      priorityMinutes: 0,
    });
    const [personal, orgAssignment] = await (async () => {
      try {
        return [
          await grab(worker.id, personalJob.id),
          await grab(worker.id, orgJob.id),
        ] as const;
      } finally {
        await repo.saveOpenPhaseConfig(openPhase);
      }
    })();

    const contexts = await Promise.all(
      [0, 1, 2, 3].map(() =>
        browser.newContext({ baseURL: process.env.E2E_BASE_URL }),
      ),
    );
    try {
      const [workerSelf, requesterOwn, orgMember, outsider] = await Promise.all(
        contexts.map((c) => c.newPage()),
      );
      await login(workerSelf, IV_WORKER_PHONE, "/worker/jobs");
      await login(requesterOwn, IV_REQUESTER_PHONE, "/requester/jobs");
      await login(orgMember, IV_MEMBER_PHONE, "/requester/jobs");
      await login(outsider, IV_OUTSIDER_PHONE, "/requester/jobs");
      // 单跑（--grep）时前面的登录步骤没跑：落在 /login 才补登录。
      const operator = operatorPage!;
      await operator.goto("/operator/categories");
      if (operator.url().includes("/login")) {
        await login(operator, "+64210000005", "/operator/categories");
      }
      const otherWorker = worker2Page!;
      await otherWorker.goto("/worker/jobs");
      if (otherWorker.url().includes("/login")) {
        await login(otherWorker, WORKER2_PHONE, "/worker/jobs");
      }

      const statusOf = async (page: Page, ref: string, suffix = "") =>
        (await page.request.get(`/photos/${ref}${suffix}`)).status();

      // 证件照：Operator 200（真的是那张图），其余一律 404（页面与 .data）。
      const operatorId = await operator.request.get(`/photos/${idRef}`);
      expect(operatorId.status()).toBe(200);
      expect(operatorId.headers()["content-type"]).toBe("image/jpeg");
      for (const page of [workerSelf, otherWorker, requesterOwn, orgMember]) {
        expect(await statusOf(page, idRef)).toBe(404);
        expect(await statusOf(page, idRef, ".data")).toBe(404);
      }

      // 自拍：Operator、本单 Requester、Organization 单的 Member 200；
      // Worker 本人、别的 Worker、无关 Requester 404。拒绝时响应不带
      // workerId（body 只有 null）。
      for (const page of [operator, requesterOwn, orgMember]) {
        const res = await page.request.get(`/photos/${selfieRef}`);
        expect(res.status()).toBe(200);
        expect(res.headers()["content-type"]).toBe("image/jpeg");
      }
      expect(await statusOf(requesterOwn, selfieRef, ".data")).toBe(200);
      for (const page of [workerSelf, otherWorker, outsider]) {
        const res = await page.request.get(`/photos/${selfieRef}`);
        expect(res.status()).toBe(404);
        expect(await res.text()).not.toContain(worker.id);
        expect(await statusOf(page, selfieRef, ".data")).toBe(404);
      }

      // #2597：窗口内的 Requester / Member 只看当前头像；被替代的旧头像、
      // 被驳回、待审核的自拍一律 404（页面与 .data），Operator 都 200。
      for (const ref of [
        supersededSelfieRef,
        rejectedSelfieRef,
        pendingSelfieRef,
      ]) {
        for (const page of [requesterOwn, orgMember]) {
          expect(await statusOf(page, ref)).toBe(404);
          expect(await statusOf(page, ref, ".data")).toBe(404);
        }
        const res = await operator.request.get(`/photos/${ref}`);
        expect(res.status()).toBe(200);
        expect(res.headers()["content-type"]).toBe("image/jpeg");
      }

      // 验收窗口：验收后 6 天 23 小时仍 200，第 8 天 404；还原成 grabbed。
      const setAccepted = (ago: string) =>
        pool.query(
          `update assignments set status = 'accepted',
             accepted_at = now() - $2::interval where id = $1`,
          [personal.id, ago],
        );
      try {
        await setAccepted("6 days 23 hours");
        expect(await statusOf(requesterOwn, selfieRef)).toBe(200);
        await setAccepted("8 days");
        expect(await statusOf(requesterOwn, selfieRef)).toBe(404);
      } finally {
        await pool.query(
          `update assignments set status = 'grabbed', accepted_at = null
            where id = $1`,
          [personal.id],
        );
      }
      expect(await statusOf(requesterOwn, selfieRef)).toBe(200);

      // Organization 单开工前放弃（withdrawn + abandonedAt）：Member 404；
      // 个人单仍在岗，本单 Requester 仍 200。再放弃个人单：Requester 404。
      await abandon(worker.id, orgAssignment.id);
      expect(await statusOf(orgMember, selfieRef)).toBe(404);
      expect(await statusOf(requesterOwn, selfieRef)).toBe(200);
      await abandon(worker.id, personal.id);
      expect(await statusOf(requesterOwn, selfieRef)).toBe(404);
      // Operator 不受窗口影响。
      expect(await statusOf(operator, selfieRef)).toBe(200);
    } finally {
      for (const context of contexts) await context.close();
      // 放弃后两张单回到 open：取消掉，不留在别的 Worker 的可抢列表里。
      for (const [requesterId, job] of [
        [requester.id, personalJob],
        [org.id, orgJob],
      ] as const) {
        const current = await repo.getJob(job.id);
        if (current?.status === "open") await cancelE2eJob(requesterId, job.id);
      }
    }
  });

  // #1323（票面 Browser check）：证据页裁决表单的「恶意发起」勾选框与
  // 理由框。自造一张 Dispute（不复用 disputeAssignmentId，那张已被上一
  // 个用例裁成待确认）：勾选不填理由提交 → 表单报错、勾选保持、仍未
  // 裁决、库里没有 flag 事件；填理由提交 → 待财务确认、flag 事件落库
  //（operator-2 是 general，两种权限都能带勾选提交）。
  test("证据页恶意发起勾选：不填理由被拒且勾选保持，填理由提交后 flag 事件落库（#1323）", async () => {
    const job = await publishE2eJob("requester-1", "E2E bad faith flag job");
    const assignment = await grabAndCheckIn("worker-1", job.id);
    await submitEvidence("worker-1", assignment.id);
    await rejectOnce("requester-1", assignment.id);
    await raiseE2eDisputeWithPhoto("worker-1", assignment.id);

    const page = operatorPage!;
    await page.goto(`/operator/disputes/${assignment.id}`);
    // 单跑（-g 过滤）时前面用例的登录被跳过：落在 /login 才补登录。
    if (page.url().includes("/login")) {
      await login(page, "+64210000005", `/operator/disputes/${assignment.id}`);
    }
    const rulingCard = page
      .getByRole("heading", { name: "Ruling status" })
      .locator("..");
    await expect(rulingCard.getByText("Not ruled")).toBeVisible();

    // 勾选框只在选了资金类裁决后出现（选 Rework 时不下发）：先选全付。
    await rulingCard
      .getByRole("radio", { name: "Pay worker in full" })
      .check();
    const badFaith = rulingCard.getByRole("checkbox", {
      name: "Flag the requester for bad faith",
    });
    await badFaith.check();
    // 勾选后理由框出现。#2175（票面 Browser check）：理由框是单行 input，
    // 不是 textarea；只填空格提交（parseStrictText trim 后为空 → required）。
    const reasonBox = rulingCard.getByLabel("Reason for the bad-faith flag");
    await expect(reasonBox).toBeVisible();
    expect(await reasonBox.evaluate((el) => el.tagName)).toBe("INPUT");
    await reasonBox.fill("     ");
    await rulingCard.getByRole("button", { name: "Submit ruling" }).click();

    // 表单报错、勾选保持、仍未裁决（裁决与 flag 事件都不写）。文案是
    // 裁决 / 撤销理由共用的 required 键（#2175），#1324 拆 3/3 起措辞
    // 改成中性的「Enter a reason.」，两个表单同一句。
    await expect(rulingCard.getByText("Enter a reason.")).toBeVisible();
    await expect(badFaith).toBeChecked();
    await expect(rulingCard.getByText("Not ruled")).toBeVisible();
    const failedAttempts = await pool.query(
      `select 1 from bad_faith_flag_events where assignment_id = $1`,
      [assignment.id],
    );
    expect(failedAttempts.rowCount).toBe(0);

    // 填理由提交：待财务确认，表单消失。
    await rulingCard
      .getByLabel("Reason for the bad-faith flag")
      .fill("Photos are of a different property; dispute looks abusive.");
    await rulingCard.getByRole("button", { name: "Submit ruling" }).click();
    await expect(
      rulingCard.getByText("Pending finance confirmation"),
    ).toBeVisible();
    await expect(
      rulingCard.getByText("Pay worker in full", { exact: true }),
    ).toBeVisible();

    // flag 事件落库：这条 Dispute 恰好一条，来源是提交裁决的 operator-2。
    const { rows } = await pool.query<{
      requester_id: string;
      action: string;
      operator_id: string;
      reason: string;
    }>(
      `select requester_id, action, operator_id, reason
         from bad_faith_flag_events
        where assignment_id = $1`,
      [assignment.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      requester_id: "requester-1",
      action: "flag",
      operator_id: "operator-2",
      reason: "Photos are of a different property; dispute looks abusive.",
    });

    // #2174（票面 Browser check 1）：刷新后 Bad-faith Flag 卡片显示「Flagged」，
    // 记录表里有「Flag」行，操作人 Operator 2（种子预置名），带理由。
    // 总行数对齐 requester-1 的事件总数（#1324 拆 3/3）：卡片按 requester
    // 出全部历史，库里带着历史 Run 的行，「恰好一行」数行数站不住；本票
    // 的行按理由文本定位（验收标准 5）。被标记时撤销表单下发（#1324 拆
    // 3/3），交互细节在下一用例展开。
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Bad-faith flag", exact: true }),
    ).toHaveCount(1);
    const flagCard = cardOf(page, "Bad-faith flag");
    await expect(flagCard.getByText("Flagged", { exact: true })).toBeVisible();
    const flagTable = flagCard.getByRole("table");
    await expect(
      flagTable.getByRole("columnheader", { name: "Reason" }),
    ).toBeVisible();
    const history = await pool.query(
      `select 1 from bad_faith_flag_events where requester_id = 'requester-1'`,
    );
    await expect(flagTable.locator("tbody tr")).toHaveCount(
      history.rowCount ?? 0,
    );
    const thisFlagRow = flagTable
      .locator("tbody tr")
      .filter({
        hasText: "Photos are of a different property; dispute looks abusive.",
      })
      .first();
    await expect(thisFlagRow.getByRole("cell")).toHaveText([
      "Flag",
      "Operator 2",
      /\d{4}/,
      "Photos are of a different property; dispute looks abusive.",
    ]);
    await expect(flagCard.locator("form")).toHaveCount(1);
  });

  // #1324 拆 3/3（票面 Browser check）：撤销 Bad-faith Flag。从 Dispute
  // 列表页点进证据页（入口跟列表页验收走），复用上一条用例（#1323）标记
  // 的 requester-1；单跑（-g 过滤）时那单不存在，现造一份同样的被标记
  // 状态（#686 收入页基线的查库兜底写法）。
  test("证据页撤销 Bad-faith Flag：空理由报必填，填理由后回落 Not flagged、记录多一行 Revoke、表单消失（#1324 拆 3/3）", async () => {
    // requester-1 当前处于被标记状态、标题对得上的那张 Dispute 单（上一条
    // 用例刚留下的；历史 Run 的已撤销单被「最新事件是 flag」条件滤掉）。
    const flagged = await pool.query<{ id: string }>(
      `select a.id from assignments a join jobs j on j.id = a.job_id
        where j.title = 'E2E bad faith flag job'
          and a.requester_id = 'requester-1'
          and (
            select e.action from bad_faith_flag_events e
             where e.requester_id = a.requester_id
             order by e.seq desc limit 1
          ) = 'flag'
        limit 1`,
    );
    let assignmentId = flagged.rows[0]?.id;
    if (assignmentId === undefined) {
      const job = await publishE2eJob("requester-1", "E2E bad faith flag job");
      const assignment = await grabAndCheckIn("worker-1", job.id);
      await submitEvidence("worker-1", assignment.id);
      await rejectOnce("requester-1", assignment.id);
      await raiseE2eDisputeWithPhoto("worker-1", assignment.id);
      const operator = operatorPage!;
      await operator.goto(`/operator/disputes/${assignment.id}`);
      if (operator.url().includes("/login")) {
        await login(
          operator,
          "+64210000005",
          `/operator/disputes/${assignment.id}`,
        );
      }
      const rulingCard = operator
        .getByRole("heading", { name: "Ruling status" })
        .locator("..");
      await rulingCard
        .getByRole("radio", { name: "Pay worker in full" })
        .check();
      await rulingCard
        .getByRole("checkbox", { name: "Flag the requester for bad faith" })
        .check();
      await rulingCard
        .getByLabel("Reason for the bad-faith flag")
        .fill("Photos are of a different property; dispute looks abusive.");
      await rulingCard.getByRole("button", { name: "Submit ruling" }).click();
      await expect(
        rulingCard.getByText("Pending finance confirmation"),
      ).toBeVisible();
      assignmentId = assignment.id;
    }

    // 从 /operator/disputes 列表点进证据页：列表行按 Job 标题链到证据页。
    const page = operatorPage!;
    await page.goto("/operator/disputes");
    if (page.url().includes("/login")) {
      await login(page, "+64210000005", "/operator/disputes");
    }
    const listRow = page
      .locator("table tbody tr")
      .filter({
        has: page.locator(`a[href='/operator/disputes/${assignmentId}']`),
      })
      .first();
    await expect(listRow).toBeVisible();
    await listRow.getByRole("link", { name: "E2E bad faith flag job" }).click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/disputes/${assignmentId}$`),
    );

    // 已标记：徽章 Flagged、记录表里有 Flag 行、撤销表单在。
    const flagCard = cardOf(page, "Bad-faith flag");
    await expect(flagCard.getByText("Flagged", { exact: true })).toBeVisible();
    await expect(
      flagCard
        .locator("tbody tr")
        .filter({
          hasText: "Photos are of a different property; dispute looks abusive.",
        })
        .first(),
    ).toBeVisible();
    const revokeForm = flagCard.locator("form");
    await expect(revokeForm).toHaveCount(1);

    // 事件基线（按 requester_id 数：撤销事件不带 assignment_id）。
    const before = await pool.query(
      `select 1 from bad_faith_flag_events where requester_id = 'requester-1'`,
    );

    // 空理由提交：必填报错、表单还在、徽章不回落、事件不写。
    await flagCard.getByRole("button", { name: "Revoke flag" }).click();
    await expect(
      flagCard.getByText("Enter a reason.", { exact: true }),
    ).toBeVisible();
    await expect(flagCard.getByText("Flagged", { exact: true })).toBeVisible();
    await expect(flagCard.getByRole("textbox")).toBeVisible();
    const afterRequired = await pool.query(
      `select 1 from bad_faith_flag_events where requester_id = 'requester-1'`,
    );
    expect(afterRequired.rowCount).toBe(before.rowCount);

    // 填理由提交：PRG 落回本页带 badFaithRevoked=1，成功提示出现，徽章
    // 回落 Not flagged、记录多一行「Revoke」、撤销表单消失。
    const revokeReason =
      "Delivery photos confirmed the work was done; flag withdrawn.";
    await flagCard.getByLabel("Reason for revocation").fill(revokeReason);
    await flagCard.getByRole("button", { name: "Revoke flag" }).click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/disputes/${assignmentId}\\?badFaithRevoked=1`),
    );
    const revokedCard = cardOf(page, "Bad-faith flag");
    await expect(
      revokedCard.getByText("Not flagged", { exact: true }),
    ).toBeVisible();
    await expect(
      revokedCard.getByText("Flag revoked. This requester is no longer flagged."),
    ).toBeVisible();
    const rowsAfter = await pool.query(
      `select 1 from bad_faith_flag_events where requester_id = 'requester-1'`,
    );
    expect(rowsAfter.rowCount).toBe((before.rowCount ?? 0) + 1);
    await expect(revokedCard.locator("tbody tr")).toHaveCount(
      rowsAfter.rowCount ?? 0,
    );
    const revokeRow = revokedCard
      .locator("tbody tr")
      .filter({ hasText: revokeReason })
      .first();
    await expect(revokeRow.getByRole("cell")).toHaveText([
      "Revoke",
      "Operator 2",
      /\d{4}/,
      revokeReason,
    ]);
    await expect(revokedCard.locator("form")).toHaveCount(0);

    // 库里核对（验收标准 1）：最新事件是 revoke、操作人是提交的 operator-2、
    // 撤销事件不带 assignment_id（flag 事件才带）。
    const events = await pool.query<{
      action: string;
      operator_id: string;
      reason: string;
      assignment_id: string | null;
    }>(
      `select action, operator_id, reason, assignment_id
         from bad_faith_flag_events
        where requester_id = 'requester-1'
        order by seq desc limit 2`,
    );
    expect(events.rows[0]).toMatchObject({
      action: "revoke",
      operator_id: "operator-2",
      reason: revokeReason,
      assignment_id: null,
    });
    expect(events.rows[1]).toMatchObject({ action: "flag" });
  });

  // #2174（票面 Browser check 2）：没被标记过的 Requester（Organization 单的
  // Requester 是 orgId）的证据页，Bad-faith Flag 卡片只显示「Not flagged」
  // 与空态文案，没有记录表、没有撤销表单。复用 #1182 用例造的组织单；
  // 单跑（-g 过滤）时那单不存在，现造一张。
  test("证据页 Bad-faith Flag 卡片：未标记的 Requester 只显示 Not flagged，没有撤销表单（#2174）", async () => {
    const existing = await pool.query<{ id: string }>(
      `select a.id from assignments a join jobs j on j.id = a.job_id
        where j.title = 'E2E org photo job' limit 1`,
    );
    let assignmentId = existing.rows[0]?.id;
    if (assignmentId === undefined) {
      const organization = await seedE2eOrganization("E2E Photo Org Ltd");
      const orgJob = await publishE2eJob(organization.id, "E2E org photo job");
      assignmentId = (await grabAndCheckIn("worker-1", orgJob.id)).id;
    }

    const page = operatorPage!;
    await page.goto(`/operator/disputes/${assignmentId}`);
    if (page.url().includes("/login")) {
      await login(page, "+64210000005", `/operator/disputes/${assignmentId}`);
    }
    await expect(
      page.getByRole("heading", { name: "Bad-faith flag", exact: true }),
    ).toHaveCount(1);
    const flagCard = cardOf(page, "Bad-faith flag");
    await expect(
      flagCard.getByText("Not flagged", { exact: true }),
    ).toBeVisible();
    await expect(
      flagCard.getByText("No flag or revocation records.", { exact: true }),
    ).toBeVisible();
    await expect(flagCard.getByRole("table")).toHaveCount(0);
    await expect(flagCard.locator("form")).toHaveCount(0);
    await expect(flagCard.getByRole("textbox")).toHaveCount(0);
    await expect(flagCard.getByRole("button")).toHaveCount(0);
  });

  test.fixme("Requester 在详情页打回（打回按钮尚未开票，可关联 #138）", async () => {});

  // Requester 详情页的打回 UI（#1094，#768 落地的表单）：独立第三张
  // Job 用夹具推进到待验收（evidenceSubmitted），Requester 在页面填理由、
  // 附一张照片提交 → Assignment 进 Rework（徽章「Sent back」／被打回，
  // #1259），提交后 302 回本页，打回表单随验收区一起消失。
  test("第三张 Job：Requester 在详情页填理由附照片打回，状态变 Sent back（被打回）、表单消失（#768）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E reject UI job");
    const assignment = await grabAndCheckIn("worker-1", job.id);
    await submitEvidence("worker-1", assignment.id);

    await expectJobStatus(page, job.id, "Evidence submitted");

    await page
      .getByLabel("Reason for the rejection")
      .fill("The tap still leaks.");
    const rejectButton = page.getByRole("button", {
      name: "Reject and request rework",
    });
    await expect(rejectButton).toBeVisible();

    // #3136（ACC-015，票面 Browser check 1）：内容是纯文本、文件名 x.png、
    // Content-Type 伪装成 image/png 的照片，服务端按魔数认不出 → 400，
    // 页面停在打回表单、照片字段显示 notImage 提示（#3254），Assignment
    // 仍是 evidenceSubmitted、没有打回记录。
    await page.locator('input[name="photos"]').setInputFiles([
      {
        name: "x.png",
        mimeType: "image/png",
        buffer: Buffer.from("this is plain text, not an image\n"),
      },
    ]);
    const fakeRejected = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `/requester/jobs/${job.id}.data`,
    );
    await rejectButton.click();
    expect((await fakeRejected).status()).toBe(400);
    await expect(
      page.getByText("The file must be a JPG, PNG, WebP or HEIC image.", {
        exact: true,
      }),
    ).toBeVisible();
    // #3254：旧的含糊文案不再出现。
    await expect(
      page.getByText("The photo field is invalid.", { exact: true }),
    ).toHaveCount(0);
    await expect(rejectButton).toBeVisible();
    const afterFake = await pool.query<{
      status: string;
      rejections: unknown[];
    }>(`select status, rejections from assignments where id = $1`, [
      assignment.id,
    ]);
    expect(afterFake.rows[0]).toMatchObject({
      status: "evidenceSubmitted",
      rejections: [],
    });

    // 换成真实图片字节（票面 Browser check 2）：照常打回。
    await page
      .locator('input[name="photos"]')
      .setInputFiles([PLACEHOLDER_JPEG_PHOTO]);
    await rejectButton.click();

    // 提交后 302 回本页重读 loader：先等表单消失（避免抢在跳转前断言
    // 徽章），再确认 Job 状态是 Sent back（被打回，#1259）。
    await expect(rejectButton).toHaveCount(0);
    await expectJobStatus(page, job.id, "Sent back");
    // 留给 #1173 的打回原因卡片用例复用（见 rejectUiAssignmentId 注释）。
    rejectUiAssignmentId = assignment.id;
  });

  // 打回原因卡片（#1173）：被打回的单，Worker 在 Assignment 详情页看到
  // 最近一次打回的原因与照片。复用上一条打回 UI 用例（#768）留下的
  // rejected 单（不另造单：rejected 的 SECURED 金额仍计入收入页 Locked
  // in，多一张单会改坏 #686 收入页用例的金额断言）。e2e 的翻译上游是回
  // 503 的桩（#1359；#28 的回落），原因只显示原文；译文展示由路由测试的
  // mock translator 覆盖。照片上传走 UI 表单，具体显示验证照旧用 naturalWidth
  // 断言。
  test("打回原因卡片：Worker 详情页显示最近一次打回的原因与照片（#1173）", async () => {
    const page = workerPage!;
    await page.goto(`/worker/assignments/${rejectUiAssignmentId}`);

    // 卡片标题 + 原因原文（按元素断言：h3 是卡片标题，译文回落原文；
    // 原因是 #768 用例在打回表单里填的 "The tap still leaks."）。
    const cardTitle = page.getByRole("heading", { name: "Rejection reason" });
    await expect(cardTitle).toBeVisible();
    await expect(
      page.getByText("The tap still leaks.", { exact: true }),
    ).toBeVisible();

    // 打回照片真实渲染（alt 唯一：只有打回照片用「Rejection photo」）：
    // 先断言存在且唯一，再等它解码完成（naturalWidth > 0）。
    const rejectionPhoto = page.locator("img[alt='Rejection photo']");
    await expect(rejectionPhoto).toHaveCount(1);
    await expect
      .poll(() =>
        rejectionPhoto.evaluate((el) => (el as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
    // #1279：打回照片没有拍摄时间，Worker 页上仍不渲染水印文字层
    // （上面已断言照片存在且唯一，这里的 0 不会空过）。
    await expect(page.locator("img[alt='Rejection photo'] + p")).toHaveCount(
      0,
    );
  });

  // #1026（票面 Browser check）：Recovery 处理页 /operator/recoveries 的
  // 财务门禁。operator-2（general，前面 Category 用例已登录）：403 错误页。
  // finance 的完整处理流程在 #374 用例之后（operator-1 已登录、worker-1
  // 的 NZ$12.34 欠款还在，#376 的 Payout 才把它扣掉）。
  test("Recovery 页：general Operator 403（#1026）", async () => {
    const page = operatorPage!;
    // #1027：general 的侧栏没有 Recovery 入口。403 页走 root
    // ErrorBoundary、不渲染外壳，所以先在 general 能进的 Job 列表页看导航。
    await page.goto("/operator/jobs");
    const nav = page.getByRole("navigation", {
      name: "Operator main navigation",
    });
    await expect(
      nav.getByRole("link", { name: "Credential review" }),
    ).toHaveCount(1);
    // #1292（票面验收 1）：Dispute 入口两档权限都显示（general 在这里
    // 顺带断言；finance 在 #374 的 Payout 用例里断言）。
    await expect(
      nav.getByRole("link", { name: "Dispute", exact: true }),
    ).toHaveCount(1);
    await expect(
      nav.getByRole("link", { name: "Recovery", exact: true }),
    ).toHaveCount(0);
    // #1498：general 的侧栏同样没有对账入口（finance 在 #374 的 Payout
    // 用例里从这个入口进对账页）。
    await expect(
      nav.getByRole("link", { name: "Reconciliation", exact: true }),
    ).toHaveCount(0);
    await expect(
      nav.locator('a[href="/operator/reconciliation"]'),
    ).toHaveCount(0);

    // #2934（票面 Browser check 3）：general 的侧栏没有「Fee rates」，
    // 直接打开费率页是 403 错误页（.data 与其他角色由路由测试覆盖）。
    await expect(
      nav.getByRole("link", { name: "Fee rates", exact: true }),
    ).toHaveCount(0);
    await expect(nav.locator('a[href="/operator/fee-rates"]')).toHaveCount(0);

    const response = await page.goto("/operator/recoveries");
    expect(response?.status()).toBe(403);
    await expect(
      page.getByRole("heading", { name: "You don't have access to this page" }),
    ).toBeVisible();

    const feeRatesResponse = await page.goto("/operator/fee-rates");
    expect(feeRatesResponse?.status()).toBe(403);
    await expect(
      page.getByRole("heading", { name: "You don't have access to this page" }),
    ).toBeVisible();
  });

  // #2094（票面 Browser check 1）：网关外退款登记页只开放给财务 Operator。
  // 夹具发一张单再由 Requester 取消（走真实 cancelJob），账本里留下两条
  // 还没派发的退款分录（工单价格 NZ$120.00、平台服务费 NZ$6.00），这张
  // 单给下面 finance 的用例（#1026 之后）接着用。operator-2（general，
  // 前面 Category 用例已登录）：详情页没有入口，直接访问登记页与 .data
  // 都是 403。
  let refundRegistrationJobId: string | undefined;
  test("网关外退款登记：general Operator 看不到详情页入口，登记页 403（#2094）", async () => {
    const page = operatorPage!;
    const job = await publishE2eJob("requester-1", "E2E external refund job");
    await cancelE2eJob("requester-1", job.id);
    refundRegistrationJobId = job.id;

    await page.goto(`/operator/jobs/${job.id}`);
    // 否定断言前先断言页面主体唯一存在（标题、返回列表链接）。
    await expect(
      page.getByRole("heading", { level: 1, name: "E2E external refund job" }),
    ).toHaveCount(1);
    await expect(
      page.getByRole("main").getByRole("link", { name: "Back to jobs" }),
    ).toHaveCount(1);
    await expect(
      page.getByRole("link", { name: "Register external refunds" }),
    ).toHaveCount(0);
    await expect(
      page.locator(`a[href="/operator/jobs/${job.id}/refunds"]`),
    ).toHaveCount(0);

    const dataStatus = await page.evaluate(
      (url) => fetch(url).then((r) => r.status),
      `/operator/jobs/${job.id}/refunds.data`,
    );
    expect(dataStatus).toBe(403);
    const response = await page.goto(`/operator/jobs/${job.id}/refunds`);
    expect(response?.status()).toBe(403);
    await expect(
      page.getByRole("heading", { name: "You don't have access to this page" }),
    ).toBeVisible();
  });

  test("抢单列表 SSE 接口：未登录 401、Requester 与 general Operator 403，Worker 200 推流且 NOTIFY 只转发固定变化帧（#2192）", async ({
    browser,
  }) => {
    const anonymous = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const anonPage = await anonymous.newPage();
      await anonPage.goto("/login");
      const anon = await probeJobListEvents(anonPage);
      expect(anon.map((r) => r.status)).toEqual([401, 401]);
    } finally {
      await anonymous.close();
    }

    // requester-1（前面用例已登录；单跑时补登录）。
    const requester = requesterPage!;
    await requester.goto("/requester/jobs");
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, "/requester/jobs");
    }
    expect((await probeJobListEvents(requester)).map((r) => r.status)).toEqual([
      403, 403,
    ]);

    // operator-2（general，前面 Category / Dispute 用例已登录；单跑时补登录）。
    const operator = operatorPage!;
    await operator.goto("/operator/jobs");
    if (operator.url().includes("/login")) {
      await login(operator, "+64210000005", "/operator/jobs");
    }
    expect((await probeJobListEvents(operator)).map((r) => r.status)).toEqual([
      403, 403,
    ]);

    // worker-1：页面入口 200 + 三个响应头，.data 入口 404。
    const worker = workerPage!;
    await worker.goto("/worker/jobs");
    if (worker.url().includes("/login")) {
      await login(worker, WORKER_PHONE, "/worker/jobs");
    }
    const [page200, data404] = await probeJobListEvents(worker);
    expect(page200).toMatchObject({
      status: 200,
      cacheControl: "no-cache, no-transform",
      accelBuffering: "no",
    });
    expect(page200.contentType).toMatch(/^text\/event-stream/);
    expect(data404.status).toBe(404);

    // 开一条流持续读；LISTEN 在第一条连接时才惰性建立、ready 是异步的，
    // 所以轮询发 NOTIFY 直到收到第一帧（每次 NOTIFY 都会转发一帧）。
    await worker.evaluate(async (path) => {
      const controller = new AbortController();
      const response = await fetch(path, { signal: controller.signal });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      const state = { text: "", controller };
      (window as unknown as { __jobListEvents: typeof state }).__jobListEvents =
        state;
      void (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            state.text += decoder.decode(value, { stream: true });
          }
        } catch {
          // abort 后 read 抛错，正常结束。
        }
      })();
    }, JOB_LIST_EVENTS_PATH);
    const fakeJobId = "11111111-2222-3333-4444-555555555555";
    await expect
      .poll(async () => {
        await pool.query("SELECT pg_notify('job_opened', $1)", [fakeJobId]);
        return worker.evaluate(
          () =>
            (window as unknown as { __jobListEvents: { text: string } })
              .__jobListEvents.text,
        );
      })
      .toContain("data: changed\n\n");
    const received = await worker.evaluate(() => {
      const state = (
        window as unknown as {
          __jobListEvents: { text: string; controller: AbortController };
        }
      ).__jobListEvents;
      state.controller.abort();
      return state.text;
    });
    // 先是连接注释帧（#2193），之后只有固定变化帧（偶尔可能夹一帧心跳
    // 注释），不带 jobId 等业务数据。
    expect(received).not.toContain(fakeJobId);
    expect(received).toMatch(
      /^: connected\n\n(?:data: changed\n\n|: heartbeat\n\n)+$/,
    );
  });

  // #374（原 #50「Payout 视图：Operator 侧」的 fixme 拆出的只读部分）：
  // 打款页统计卡、空历史与财务门禁。主链路跑到这里恰好一张 Job 已验收
  //（第一张，NZ$120.00，SECURED 全额进 PAYABLE、无 Variation），但
  // worker-1 还没有银行账户：没有银行账户的 Worker 不入批（#1309，
  // ADR 0015），统计卡只算入批的行，此刻是 0；worker-1 单列在「缺银行
  // 账户」提示里，Run payout 不可用。页面执行的 Payout 与批次抽屉在
  // #376 的用例里。
  test("Payout 页：general Operator 403，finance 看到统计卡与空历史（#374）", async () => {
    const page = operatorPage!;
    // operator-2（general，前面 Category 用例已登录）：403 错误页。
    const response = await page.goto("/operator/payouts");
    expect(response?.status()).toBe(403);
    await expect(
      page.getByRole("heading", { name: "You don't have access to this page" }),
    ).toBeVisible();
    // #3268：general 直接 POST 两个财务命令（runPayout、grantBonus）都是
    // 403，audit_log 条数不变。在页面里用同源 fetch 提交（浏览器带 Origin，
    // 过得了跨站校验，挡下它的是财务门禁）。
    const auditCountBeforeGeneral = await auditLogCount();
    const generalStatuses = await page.evaluate(async () => {
      const post = async (fields: Record<string, string>) =>
        (
          await fetch("/operator/payouts", {
            method: "POST",
            body: new URLSearchParams(fields),
          })
        ).status;
      return [
        await post({ intent: "runPayout" }),
        await post({
          intent: "grantBonus",
          idempotencyKey: "e2e-3268-general",
          workerId: "worker-1",
          amount: "10.00",
          reason: "e2e-3268 general",
        }),
      ];
    });
    expect(generalStatuses).toEqual([403, 403]);
    await expect.poll(auditLogCount).toBe(auditCountBeforeGeneral);

    // operator-1（finance）。h1 的可访问名就是标题：「测试打款」徽章已删
    //（#1309，Run payout 在生产环境也建真实的批次）。
    await login(page, "+64210000004", "/operator/payouts");
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "Payouts & reconciliation",
        exact: true,
      }),
    ).toBeVisible();
    // #1292（票面验收 1）：finance 的侧栏同样有 Dispute 入口；当前页是
    // Payouts，Dispute 项不高亮。
    const financeNav = page.getByRole("navigation", {
      name: "Operator main navigation",
    });
    await expect(
      financeNav.getByRole("link", { name: "Dispute", exact: true }),
    ).toHaveCount(1);
    await expect(
      financeNav.getByRole("link", { name: "Dispute", exact: true }),
    ).not.toHaveAttribute("aria-current", "page");

    // #1498（票面 Browser check）：从侧栏「Reconciliation」进对账页。入口
    // 唯一，点开后它是当前项，「Payouts & reconciliation」不再高亮。
    const reconciliationLink = financeNav.getByRole("link", {
      name: "Reconciliation",
      exact: true,
    });
    await expect(reconciliationLink).toHaveCount(1);
    await reconciliationLink.click();
    await expect(page).toHaveURL(/\/operator\/reconciliation$/);
    await expect(reconciliationLink).toHaveAttribute("aria-current", "page");
    await expect(
      financeNav.getByRole("link", { name: "Payouts & reconciliation" }),
    ).not.toHaveAttribute("aria-current", "page");
    // 四组标题都在，按页面顺序；#1448 之后 Recovery 的后面还有一组
    //「缺银行账户的待付」。
    const groupTitles = [
      "Payouts pending transfer",
      "Paid out",
      "Guarantee",
      "Recovery",
      "Payables waiting on a bank account",
    ];
    for (const title of groupTitles) {
      await expect(
        page.getByRole("heading", { level: 2, name: title, exact: true }),
      ).toBeVisible();
    }
    await expect
      .poll(() => page.locator("main h2").allTextContents())
      .toEqual(groupTitles);
    const group = (title: string) =>
      page.locator("main div.rounded-card").filter({
        has: page.getByRole("heading", { level: 2, name: title, exact: true }),
      });
    // 主链路此刻还没有打款，四组都对得上：#334 的夹具照 Guarantee 赔付
    // 的真实记账记了一对账（GUARANTEE → REQUESTER 与 RECOVERY → GUARANTEE
    // 各一条），GUARANTEE 净额为 0，整页没有「Difference found」。
    for (const title of [
      "Payouts pending transfer",
      "Paid out",
      "Guarantee",
      "Recovery",
    ]) {
      await expect(group(title)).toHaveCount(1);
      await expect(group(title).getByText("Difference found")).toHaveCount(0);
    }
    await expect(page.getByText("Difference found")).toHaveCount(0);

    // #3335 之二（票面 Browser check）：Guarantee 组在差异表下面有两列
    // 「Refunded / Processing or failed」（#3039 的已赔付合计按退款状态
    // 拆开），两列之和等于库里 GUARANTEE → REQUESTER:* 分录合计（e2e 共用
    // 一个库，前面的 spec 也可能记过，按库里实际分录算，不写死；#334 的
    // 存量夹具与后面 #3058 的未登记 failed 都在里面，两列各自的绝对值
    // 不写死）。这两行只是展示：组内差异仍是 0、卡片不标红（上面的循环
    // 已断言没有「Difference found」，这里再断言卡片没有红边框）。切到
    // 中文后同两行显示「已退成功 / 处理中 / 失败」。
    const paidToRequesters = (await repo.listLedgerEntries())
      .filter(
        (entry) =>
          entry.from === "GUARANTEE" && entry.to.startsWith("REQUESTER:"),
      )
      .reduce((sum, entry) => sum + entry.amount, 0);
    const guaranteeCard = group("Guarantee");
    await expect(guaranteeCard).not.toHaveClass(/border-destructive/);
    await expect(guaranteeCard.getByRole("table")).toHaveCount(1);
    await expect(
      guaranteeCard.getByRole("table").locator("tbody tr td").last(),
    ).toHaveText(formatNzd(0, "en"));
    const guaranteeEn = await guaranteeColumnCents(guaranteeCard, "en");
    expect(guaranteeEn.refunded + guaranteeEn.pending).toBe(paidToRequesters);
    // 原单行「Paid to requesters」不再出现（上面已断言卡唯一，#3335 之二）。
    await expect(guaranteeCard.getByText("Paid to requesters")).toHaveCount(0);
    await switchLang(page, "zh-CN", "/operator/reconciliation");
    const guaranteeCardZh = guaranteeReconCard(page);
    await expect(guaranteeCardZh).toHaveCount(1);
    await expect(guaranteeCardZh).not.toHaveClass(/border-destructive/);
    await expect(guaranteeCardZh.getByText("已赔付给发单方")).toHaveCount(0);
    const guaranteeZh = await guaranteeColumnCents(guaranteeCardZh, "zh-CN");
    expect(guaranteeZh.refunded + guaranteeZh.pending).toBe(paidToRequesters);
    // 同一笔库，两种语言读到的两列一致。
    expect(guaranteeZh.refunded).toBe(guaranteeEn.refunded);
    expect(guaranteeZh.pending).toBe(guaranteeEn.pending);
    await switchLang(page, "en", "/operator/reconciliation");
    await expect(
      page.getByRole("heading", { level: 1, name: "Reconciliation" }),
    ).toBeVisible();

    // #1448：worker-1 有应付（第一张 Job 的 NZ$120.00）但还没有银行账户，
    // 不入批、统计卡也不计（#1309），财务在对账页的最后一组看得到：一行
    // 是这位 Worker 和金额，末行是合计。#3071：e2e 按文件名字母序串行、
    // 共用一个库，排在本文前面的 spec 也会给没绑银行账户的 Worker 留下
    // 应付，这里不再按整组行数断言，只按 worker-1 过滤核对本用例自己的行
    // （按单元格精确匹配，不能用 hasText：别的 spec 会造出「Worker 10」
    // 之类，模糊匹配会混进来）；合计随全库数据变，只断言唯一且在末行，
    // 金额不写死。这一组只是清单，没有对照值，不标红——整页仍然没有
    // 「Difference found」（上面的四组注释）。
    const waiting = group("Payables waiting on a bank account");
    await expect(waiting).toHaveCount(1);
    const waitingRows = waiting.getByRole("table").locator("tbody tr");
    const worker1Rows = waitingRows.filter({
      has: page.getByRole("cell", { name: "Worker 1", exact: true }),
    });
    await expect(worker1Rows).toHaveCount(1);
    await expect(worker1Rows.locator("td")).toHaveText([
      "Worker 1",
      "NZ$120.00",
    ]);
    const totalRows = waitingRows.filter({
      has: page.getByRole("cell", { name: "Total", exact: true }),
    });
    await expect(totalRows).toHaveCount(1);
    await expect(waitingRows.last().locator("td").first()).toHaveText("Total");
    await expect(waiting.getByText("Difference found")).toHaveCount(0);
    await expect(page.getByText("Difference found")).toHaveCount(0);

    // #2934（票面 Browser check 1、2）：finance 的侧栏有「Fee rates」，紧排
    // 在「Reconciliation」之后；点进去是只读费率页，「Currently effective」
    // 是迁移写入的初始全局费率：Service Fee 5% + NZ$0.00、Payment Fee
    // 2.7% + NZ$0.30（主链路没有追加排期，待生效为空）。
    await expect
      .poll(async () => {
        const hrefs = await financeNav
          .getByRole("link")
          .evaluateAll((links) => links.map((a) => a.getAttribute("href")));
        const at = hrefs.indexOf("/operator/reconciliation");
        return at >= 0 ? hrefs[at + 1] : null;
      })
      .toBe("/operator/fee-rates");
    const feeRatesLink = financeNav.getByRole("link", {
      name: "Fee rates",
      exact: true,
    });
    await expect(feeRatesLink).toHaveCount(1);
    await feeRatesLink.click();
    await expect(page).toHaveURL(/\/operator\/fee-rates$/);
    await expect(feeRatesLink).toHaveAttribute("aria-current", "page");
    await expect(
      page.getByRole("heading", { level: 1, name: "Fee rates", exact: true }),
    ).toBeVisible();
    const currentRates = page.locator("main div.rounded-card").filter({
      has: page.getByRole("heading", {
        level: 2,
        name: "Currently effective",
        exact: true,
      }),
    });
    await expect(currentRates.locator("dt")).toHaveText([
      "Service Fee",
      "Payment Fee",
    ]);
    await expect(currentRates.locator("dd")).toHaveText([
      "5% + NZ$0.00",
      "2.7% + NZ$0.30",
    ]);
    await expect(page.getByText("No scheduled changes.")).toBeVisible();

    // #2936（票面 Browser check 1–4）：财务排期 / 撤销 / 立即生效 / 超限。
    // 费率排期表不进 truncateAll 的整表清空（run.ts 开跑时只留 initial），
    // 改动会影响本次运行里后续用例的费用计算：撤销自己排的明天那条，立即
    // 生效那步之后再立即排回默认 5% + $0 / 2.7% + $0.30。
    const scheduleCard = page.locator("main div.rounded-card").filter({
      has: page.getByRole("heading", {
        level: 2,
        name: "Schedule a change",
        exact: true,
      }),
    });
    const pendingRows = page
      .locator("main div.rounded-card")
      .filter({
        has: page.getByRole("heading", {
          level: 2,
          name: "Scheduled, not yet effective",
          exact: true,
        }),
      })
      .locator("tbody tr");
    const serviceFeeOffBox = scheduleCard.getByRole("checkbox", {
      name: "Don't charge Service Fee",
      exact: true,
    });
    const paymentFeeOffBox = scheduleCard.getByRole("checkbox", {
      name: "Don't charge Payment Fee (covered by the platform)",
      exact: true,
    });
    const submitFeeRates = async (fields: {
      date?: string;
      time?: string;
      immediate?: boolean;
      serviceFeePercent: string;
      serviceFeeFixed: string;
      paymentFeePercent?: string;
      paymentFeeFixed?: string;
    }) => {
      const fill = (label: string, value: string) =>
        scheduleCard.getByLabel(label, { exact: true }).fill(value);
      await fill("Effective date (New Zealand time)", fields.date ?? "");
      await fill("Effective time (New Zealand time)", fields.time ?? "");
      await fill("Service Fee percent (%)", fields.serviceFeePercent);
      await fill("Service Fee fixed amount (NZ$)", fields.serviceFeeFixed);
      await fill("Payment Fee percent (%)", fields.paymentFeePercent ?? "2.7");
      await fill("Payment Fee fixed amount (NZ$)", fields.paymentFeeFixed ?? "0.30");
      await scheduleCard
        .getByRole("checkbox", { name: "Effective immediately" })
        .setChecked(fields.immediate ?? false);
      await scheduleCard.getByRole("button", { name: "Save changes" }).click();
    };

    // 1. 明天 10:00（新西兰时间）、Service Fee 6% + $0：?saved=1，待生效
    //    出现这一条，生效时刻按新西兰时间展示、录入人是 Operator 1。
    const tomorrowNz = new Intl.DateTimeFormat("en-CA", {
      timeZone: TIME_ZONE,
    }).format(new Date(Date.now() + 24 * 60 * 60 * 1000));
    const tomorrowTen = nzLocalToUtc(tomorrowNz, "10:00");
    expect(tomorrowTen).not.toBeNull();
    const tomorrowTenText = formatDateTime(tomorrowTen!, "en");
    await submitFeeRates({
      date: tomorrowNz,
      time: "10:00",
      serviceFeePercent: "6",
      serviceFeeFixed: "0",
    });
    await expect(page).toHaveURL(/\/operator\/fee-rates\?saved=1$/);
    await expect(
      page.getByText(
        "Saved. The schedule takes effect automatically at its effective time.",
      ),
    ).toBeVisible();
    await expect(pendingRows).toHaveCount(1);
    await expect(pendingRows.nth(0).locator("td").nth(0)).toHaveText(
      tomorrowTenText,
    );
    await expect(pendingRows.nth(0).locator("td").nth(1)).toHaveText(
      "6% + NZ$0.00",
    );
    await expect(pendingRows.nth(0).locator("td").nth(2)).toHaveText(
      "2.7% + NZ$0.30",
    );
    await expect(pendingRows.nth(0).locator("td").nth(3)).toHaveText(
      "Operator 1",
    );

    // 2. 撤销：原那条标「Superseded」、没有撤销按钮；同一生效时刻多出
    //    一条 5% + NZ$0.00（撤销前那一刻的生效值）。
    await pendingRows.nth(0).getByRole("button", { name: "Revoke" }).click();
    await expect(pendingRows).toHaveCount(2);
    const supersededRow = pendingRows.filter({ hasText: "6% + NZ$0.00" });
    await expect(supersededRow.getByText("Superseded")).toBeVisible();
    await expect(supersededRow.getByRole("button", { name: "Revoke" })).toHaveCount(0);
    const revokeRow = pendingRows.filter({ hasText: "5% + NZ$0.00" });
    await expect(revokeRow.locator("td").nth(0)).toHaveText(tomorrowTenText);
    await expect(revokeRow.getByText("Superseded")).toHaveCount(0);
    await expect(currentRates.locator("dd")).toHaveText([
      "5% + NZ$0.00",
      "2.7% + NZ$0.30",
    ]);

    // 3. 立即生效 Service Fee 0 + 0：当前生效显示短叫法「不收」（#3723）。
    await submitFeeRates({
      immediate: true,
      serviceFeePercent: "0",
      serviceFeeFixed: "0",
    });
    await expect(currentRates.locator("dd")).toHaveText([
      "Not charged",
      "2.7% + NZ$0.30",
    ]);
    // 历史表也按列分开叫法（#3723）：新增的这一行服务费列是短叫法
    //「Not charged」，整格没有「covered by the platform」。
    const serviceFeeOffHistoryRow = page
      .locator("main div.rounded-card")
      .filter({
        has: page.getByRole("heading", {
          level: 2,
          name: "History",
          exact: true,
        }),
      })
      .locator("tbody tr")
      .filter({
        has: page.locator("td:nth-child(2)", { hasText: /^Not charged$/ }),
      })
      .first();
    await expect(serviceFeeOffHistoryRow.locator("td").nth(1)).toHaveText(
      "Not charged",
    );
    await expect(serviceFeeOffHistoryRow.locator("td").nth(2)).toHaveText(
      "2.7% + NZ$0.30",
    );
    await expect(serviceFeeOffHistoryRow.locator("td").nth(3)).toHaveText(
      "Operator 1",
    );

    // 4. 一次提交三处非法（#3810，FEE-028）：生效时刻填昨天、Service Fee
    //    比例填 31、支付手续费比例填 abc——三个输入框同时标 invalid、各连
    //    各的报错（不再只显示一处）；没有新增排期：待生效行数、当前生效
    //    与库里的排期条数都不变。
    const feeRateSchedulesBefore = await feeRateScheduleCount();
    // 昨天的日期按新西兰时间算（同 tomorrowNz）：昨天任何时刻都早于现在。
    const yesterdayNz = new Intl.DateTimeFormat("en-CA", {
      timeZone: TIME_ZONE,
    }).format(new Date(Date.now() - 24 * 60 * 60 * 1000));
    await submitFeeRates({
      date: yesterdayNz,
      time: "11:00",
      serviceFeePercent: "31",
      serviceFeeFixed: "0",
      paymentFeePercent: "abc",
    });
    const dateInput = scheduleCard.getByLabel(
      "Effective date (New Zealand time)",
      { exact: true },
    );
    const percentInput = scheduleCard.getByLabel("Service Fee percent (%)", {
      exact: true,
    });
    const paymentPercentInput = scheduleCard.getByLabel(
      "Payment Fee percent (%)",
      { exact: true },
    );
    // toHaveAccessibleDescription 比对完整的固定文案：等 400 重渲染完、
    // 三个框各连上自己的报错才通过。
    await expect(dateInput).toHaveAttribute("aria-invalid", "true");
    await expect(dateInput).toHaveAccessibleDescription(
      "The effective time must not be in the past.",
    );
    await expect(percentInput).toHaveAttribute("aria-invalid", "true");
    await expect(percentInput).toHaveAccessibleDescription(
      "The percentage can be at most 30%.",
    );
    await expect(paymentPercentInput).toHaveAttribute("aria-invalid", "true");
    await expect(paymentPercentInput).toHaveAccessibleDescription(
      "Enter a non-negative number with at most two decimal places.",
    );
    // 三条报错各一处、可见（exact：不被别的文案顺带匹配到）。
    for (const message of [
      "The effective time must not be in the past.",
      "The percentage can be at most 30%.",
      "Enter a non-negative number with at most two decimal places.",
    ]) {
      const error = scheduleCard.getByText(message, { exact: true });
      await expect(error).toHaveCount(1);
      await expect(error).toBeVisible();
    }
    await expect(pendingRows).toHaveCount(2);
    // 生效时刻在过去的排期若被误写会立刻成为当前生效：当前值不变。
    await expect(currentRates.locator("dd")).toHaveText([
      "Not charged",
      "2.7% + NZ$0.30",
    ]);
    await expect.poll(feeRateScheduleCount).toBe(feeRateSchedulesBefore);

    //    只把支付手续费改回 2.7 再提交：这一格的报错消失，另两处仍在
    //    （各字段各报各的，不是一次提交整体报错）。
    await submitFeeRates({
      date: yesterdayNz,
      time: "11:00",
      serviceFeePercent: "31",
      serviceFeeFixed: "0",
    });
    // 否定断言前先确认框在（唯一、可见），定位不到时断言不空过。
    await expect(paymentPercentInput).toBeVisible();
    await expect(paymentPercentInput).toHaveValue("2.7");
    await expect(paymentPercentInput).not.toHaveAttribute(
      "aria-invalid",
      "true",
    );
    await expect(paymentPercentInput).toHaveAccessibleDescription("");
    await expect(
      scheduleCard.getByText(
        "Enter a non-negative number with at most two decimal places.",
        { exact: true },
      ),
    ).toHaveCount(0);
    await expect(dateInput).toHaveAttribute("aria-invalid", "true");
    await expect(percentInput).toHaveAttribute("aria-invalid", "true");
    await expect(pendingRows).toHaveCount(2);
    await expect.poll(feeRateScheduleCount).toBe(feeRateSchedulesBefore);

    // #3041（票面 Browser check）+ #3079：两项各一个「不收」勾选框（名称
    // 各带费用名，服务费短叫法、支付手续费长叫法，#3723）。从导航重新进入（外壳导航是普通 <a>，整页加载，清掉上面
    // 400 的回填）。此刻 Service Fee 当前生效是 0/0，但库里还挂着一条
    // 待生效的撤销行（明天 10:00 恢复 5% / 2.7%）：「不收」勾选框的默认
    // 勾选以最新一条待生效排期为准（#3079 decided 口径 A），两项都不勾、
    // 数字框都可填。数字框预填不变（#3041）：0/0 的项按当前生效回落默认
    // 5 / 0.00，另一项预填当前生效的 2.7 / 0.30。若实现错看当前生效
    //（口径 B），这里 serviceFeeOff 会被勾上，本用例红。
    await Promise.all([page.waitForEvent("load"), feeRatesLink.click()]);
    await expect(page).toHaveURL(/\/operator\/fee-rates$/);
    const numberBox = (label: string) =>
      scheduleCard.getByLabel(label, { exact: true });
    await expect(serviceFeeOffBox).not.toBeChecked();
    await expect(paymentFeeOffBox).not.toBeChecked();
    await expect(numberBox("Service Fee percent (%)")).toHaveValue("5");
    await expect(numberBox("Service Fee fixed amount (NZ$)")).toHaveValue("0.00");
    await expect(numberBox("Payment Fee percent (%)")).toHaveValue("2.7");
    await expect(numberBox("Payment Fee fixed amount (NZ$)")).toHaveValue("0.30");

    // 勾「支付手续费不收」：Payment Fee 两个框禁用，Service Fee 不受影响。
    // 禁用靠水合后的 onChange：先等 JS 加载完、hydration 结束再勾，
    // 否则水合前的勾选不触发 onChange，数字框不会变禁用（偶发失败）。
    await page.waitForLoadState("networkidle");
    await paymentFeeOffBox.check();
    await expect(numberBox("Payment Fee percent (%)")).toBeDisabled();
    await expect(numberBox("Payment Fee fixed amount (NZ$)")).toBeDisabled();
    await expect(numberBox("Service Fee percent (%)")).toBeEnabled();
    await expect(numberBox("Service Fee fixed amount (NZ$)")).toBeEnabled();

    // 平台服务费填 5% + 0、立即生效提交：Payment Fee 显示「不收」，
    // Service Fee 5%；历史表新增一行，录入人 Operator 1。
    await numberBox("Service Fee percent (%)").fill("5");
    await numberBox("Service Fee fixed amount (NZ$)").fill("0");
    await scheduleCard
      .getByRole("checkbox", { name: "Effective immediately" })
      .check();
    await scheduleCard.getByRole("button", { name: "Save changes" }).click();
    await expect(page).toHaveURL(/\/operator\/fee-rates\?saved=1$/);
    await expect(currentRates.locator("dd")).toHaveText([
      "5% + NZ$0.00",
      "Not charged (covered by the platform)",
    ]);
    const historyRows = page
      .locator("main div.rounded-card")
      .filter({
        has: page.getByRole("heading", {
          level: 2,
          name: "History",
          exact: true,
        }),
      })
      .locator("tbody tr");
    await expect(
      historyRows.filter({ hasText: "Not charged (covered by the platform)" }).filter({ hasText: "5% + NZ$0.00" }).locator("td").nth(3),
    ).toHaveText("Operator 1");

    // 提交成功是客户端导航（不整页加载）：表单也按新预填重置——Payment
    // fee 当前刚被改成 0/0，但仍以待生效撤销行（明天 10:00 恢复 2.7%）
    // 为准（#3079 decided 口径 A）：勾选框不勾、两个框可填，预填默认
    // 2.7 / 0.30（#3041：0/0 按当前生效回落默认值）；「立即生效」不勾，
    // 不留上次的勾选与输入。
    await expect(paymentFeeOffBox).not.toBeChecked();
    await expect(serviceFeeOffBox).not.toBeChecked();
    await expect(numberBox("Payment Fee percent (%)")).toBeEnabled();
    await expect(numberBox("Payment Fee percent (%)")).toHaveValue("2.7");
    await expect(numberBox("Payment Fee fixed amount (NZ$)")).toHaveValue("0.30");
    await expect(numberBox("Service Fee percent (%)")).toHaveValue("5");
    await expect(
      scheduleCard.getByRole("checkbox", { name: "Effective immediately" }),
    ).not.toBeChecked();

    // 再排一条：从导航重新进入，Payment Fee 当前是 0/0，「不收」勾选框
    // 仍以待生效撤销行（明天 10:00 恢复 2.7%）为准不勾（#3079 口径 A），
    // 预填默认 2.7 / 0.30（#3041）、两个框可填。
    await Promise.all([page.waitForEvent("load"), feeRatesLink.click()]);
    await expect(page).toHaveURL(/\/operator\/fee-rates$/);
    await expect(paymentFeeOffBox).not.toBeChecked();
    await expect(numberBox("Payment Fee percent (%)")).toBeEnabled();
    await expect(numberBox("Payment Fee percent (%)")).toHaveValue("2.7");
    await expect(numberBox("Payment Fee fixed amount (NZ$)")).toHaveValue("0.30");

    // 立即排回默认费率，后续用例的费用计算不受影响。
    await submitFeeRates({
      immediate: true,
      serviceFeePercent: "5",
      serviceFeeFixed: "0",
    });
    await expect(page).toHaveURL(/\/operator\/fee-rates\?saved=1$/);
    await expect(currentRates.locator("dd")).toHaveText([
      "5% + NZ$0.00",
      "2.7% + NZ$0.30",
    ]);

    // #3124（票面 Browser check，G4 FEE-012）：两名财务并发追加同一生效
    // 时刻的排期，createdAt 落在同一毫秒。夹具直接写库连追加两条（同一
    // effectiveFrom、同一 createdAt，后一条 seq 更大），整页重新进入：
    // 待生效区后插入的一条生效（不标「Superseded」、有 Revoke），先插入
    // 的一条标「Superseded」、没有 Revoke。生效时刻放在远期（2099），
    // 不影响后面用例的费用计算；断言完整表重置回 initial 行（只追加，#3138），后续 spec
    // 看到的生效费率不变（fee_rate_schedules 不在 truncateAll 里）。
    const tieEffectiveFrom = new Date("2099-03-01T00:00:00.000Z");
    const tieCreatedAt = new Date();
    const tieFirst = await repo.appendFeeRateSchedule({
      effectiveFrom: tieEffectiveFrom,
      rates: {
        serviceFee: { bps: 610, fixed: 0 },
        paymentFee: { bps: 270, fixed: 30 },
      },
      createdBy: "operator-1",
      createdAt: tieCreatedAt,
    });
    const tieSecond = await repo.appendFeeRateSchedule({
      effectiveFrom: tieEffectiveFrom,
      rates: {
        serviceFee: { bps: 620, fixed: 0 },
        paymentFee: { bps: 270, fixed: 30 },
      },
      createdBy: "operator-1",
      createdAt: tieCreatedAt,
    });
    try {
      await Promise.all([page.waitForEvent("load"), feeRatesLink.click()]);
      await expect(page).toHaveURL(/\/operator\/fee-rates$/);
      const tieRows = pendingRows.filter({
        hasText: formatDateTime(tieEffectiveFrom, "en"),
      });
      await expect(tieRows).toHaveCount(2);
      const tieFirstRow = tieRows.filter({ hasText: "6.1% + NZ$0.00" });
      const tieSecondRow = tieRows.filter({ hasText: "6.2% + NZ$0.00" });
      await expect(tieFirstRow.getByText("Superseded")).toBeVisible();
      await expect(
        tieFirstRow.getByRole("button", { name: "Revoke" }),
      ).toHaveCount(0);
      await expect(tieSecondRow.getByText("Superseded")).toHaveCount(0);
      await expect(
        tieSecondRow.getByRole("button", { name: "Revoke" }),
      ).toHaveCount(1);
    } finally {
      // 只追加（#3138）后不能按行 DELETE：整表重置为 initial（e2e 串行，
      // 各费率场景开头都会自行重置，清掉别的远期行无影响）。
      await resetFeeRateSchedules(pool);
    }

    // 回 Payout 页继续（下面的统计卡断言与 #1026 用例都从这页接着走）。
    await financeNav
      .getByRole("link", { name: "Payouts & reconciliation" })
      .click();
    await expect(page).toHaveURL(/\/operator\/payouts$/);
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "Payouts & reconciliation",
        exact: true,
      }),
    ).toBeVisible();

    // 三张统计卡只算入批的行（有银行账户的 Worker）：worker-1 此刻不在
    // 其中，待打款 NZ$0.00、Worker 0；上次打款占位。数值按卡片里的第二个
    //<p> 取，不按文本找 0 / 1。
    const cards = page.locator("div.grid > div");
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(0).locator("p").nth(1)).toHaveText("NZ$0.00");
    await expect(cards.nth(1).locator("p").nth(1)).toHaveText("0");
    await expect(cards.nth(2).locator("p").nth(1)).toHaveText("—");

    // 有应付、没有银行账户的 Worker 单列在提示里：worker-1 在其中（第一张
    // Job 的应付还留在 PAYABLE），Run payout 不可用。名单是全库的（#3973：
    // 排在本文前面的 spec 也会给没绑银行账户的 Worker 留下应付），不断言
    // 整份名单：先断言名单区块在，再只核对 worker-1 那一行恰好一条。
    const missing = page
      .getByRole("alert")
      .filter({ hasText: "Missing bank account" });
    await expect(missing).toHaveCount(1);
    await expect
      .poll(() => missingAccountItemsFor(missing, ["Worker 1"]))
      .toEqual(["Worker 1"]);
    const runButton = page.getByRole("button", { name: "Run payout" });
    await expect(runButton).toBeVisible();
    await expect(runButton).toBeDisabled();

    // 历史表格空状态（第一笔 Payout 到 #376 的用例才执行）。
    await expect(
      page.getByRole("heading", { name: "Payout history" }),
    ).toBeVisible();
    await expect(page.getByText("No payouts yet.")).toBeVisible();
  });

  // #1026（票面 Browser check）：Recovery 处理页的完整处理流程。夹具给
  // worker-2 造 NZ$50.00 欠款（worker-1 的 NZ$12.34 是 #334 造的，此刻
  // 还在，正好当对照行；#376 的 Payout 才把它扣掉）。核销 → 催收中 →
  // 收回，每步看行上余额与最新处理；全额收回后 worker-2 的行消失，
  // worker-1 的行还在（页面不是空状态）。夹具把 worker-2 的欠款全额
  // 清掉，不影响 #376 的 Payout 断言。
  test("Recovery 页：finance 核销 / 催收中 / 收回，全额后行消失（#1026）", async () => {
    const page = operatorPage!;
    // operator-1（finance，#374 用例末已登录）。欠款照 Guarantee 赔付的
    // 真实记账记一对账（#334 用例同款，GUARANTEE 净额恒为 0），只记
    // RECOVERY 半边会留在对账页的 Guarantee 组里带红后面的 spec。
    await repo.appendLedgerEntry({
      at: new Date(),
      from: "GUARANTEE",
      to: "REQUESTER:requester-1",
      amount: 5000,
      memo: "Guarantee payout for operator recoveries page (e2e fixture)",
    });
    await repo.appendLedgerEntry({
      at: new Date(),
      from: "RECOVERY:worker-2",
      to: "GUARANTEE",
      amount: 5000,
      memo: "Recovery for operator recoveries page (e2e fixture)",
    });

    // #1027：从侧栏入口进入（operator-1 在 #374 用例末已登录、停在
    // Payout 页）。入口唯一，点开后地址变成 /operator/recoveries、
    // 入口标 aria-current="page"，原来的当前项 Payouts 不再高亮。
    const nav = page.getByRole("navigation", {
      name: "Operator main navigation",
    });
    const recoveryLink = nav.getByRole("link", {
      name: "Recovery",
      exact: true,
    });
    await expect(recoveryLink).toHaveCount(1);
    await expect(
      nav.getByRole("link", { name: "Payouts & reconciliation" }),
    ).toHaveAttribute("aria-current", "page");
    await recoveryLink.click();
    await expect(page).toHaveURL(/\/operator\/recoveries$/);
    await expect(recoveryLink).toHaveAttribute("aria-current", "page");
    await expect(
      nav.getByRole("link", { name: "Payouts & reconciliation" }),
    ).not.toHaveAttribute("aria-current", "page");

    // worker-2 的行：欠款 NZ$50.00，最新处理是「—」（没有处理记录）。
    const row = page.getByRole("row", { name: /Worker 2/ });
    await expect(row).toBeVisible();
    await expect(row.getByText("NZ$50.00")).toBeVisible();
    await expect(row).not.toContainText("Collecting");

    // 核销 20.00：抽屉里填金额与原因 → 提交 → 抽屉关，行余额变
    // NZ$30.00，最新处理显示 Write-off NZ$20.00 与原因。
    await row.getByRole("button", { name: "Handle" }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toBeVisible();
    const writeOffForm = drawer.locator("form", {
      has: page.getByRole("button", { name: "Write off" }),
    });
    await writeOffForm.getByLabel("Amount").fill("20.00");
    await writeOffForm.getByLabel("Reason").fill("Negotiated settlement");
    await writeOffForm.getByRole("button", { name: "Write off" }).click();
    await expect(drawer).toBeHidden();
    await expect(row.getByText("NZ$30.00")).toBeVisible();
    await expect(row.getByText("Write-off")).toBeVisible();
    await expect(row.getByText("NZ$20.00")).toBeVisible();
    await expect(row.getByText("Negotiated settlement")).toBeVisible();

    // 催收中：只标状态不记金额（抽屉里没有金额输入框），余额不变
    //（NZ$30.00），最新处理变 Collecting 与原因。
    await row.getByRole("button", { name: "Handle" }).click();
    const collectingForm = drawer.locator("form", {
      has: page.getByRole("button", { name: "Mark as collecting" }),
    });
    await expect(collectingForm.getByLabel("Amount")).toHaveCount(0);
    await collectingForm.getByLabel("Reason").fill("Reminder letter sent");
    await collectingForm
      .getByRole("button", { name: "Mark as collecting" })
      .click();
    await expect(drawer).toBeHidden();
    await expect(row.getByText("NZ$30.00")).toBeVisible();
    await expect(row.getByText("Collecting")).toBeVisible();
    await expect(row.getByText("Reminder letter sent")).toBeVisible();

    // 收回 30.00：全额后 worker-2 的行消失（先断言它还在再断消失）；
    // worker-1 的行（NZ$12.34）还在，页面不是空状态。
    await row.getByRole("button", { name: "Handle" }).click();
    const collectionForm = drawer.locator("form", {
      has: page.getByRole("button", { name: "Record collection" }),
    });
    await collectionForm.getByLabel("Amount").fill("30.00");
    await collectionForm.getByLabel("Reason").fill("Paid in cash");
    await collectionForm
      .getByRole("button", { name: "Record collection" })
      .click();
    await expect(drawer).toBeHidden();
    await expect(row).toHaveCount(0);
    await expect(
      page.getByRole("row", { name: /Worker 1/ }).getByText("NZ$12.34"),
    ).toBeVisible();
  });

  // #2094（票面 Browser check 2–4）：operator-1（finance，#374 用例已登录）
  // 从详情页入口进登记页，两条分录各显示来源标签（#2196：Job price /
  // Service Fee，不显示账本 memo 原文）与金额；原因留空提交只在
  // 字段下提示、不弹确认框；填好退款号和原因后弹确认框，列出分录金额、
  // 退款号、原因，点取消后框关、两条分录都还在。成功登记要网关上真有这
  // 笔退款（e2e 的 Web 进程不连网关），由路由测试覆盖，这里不点确认。
  test("网关外退款登记：finance 从详情页进登记页，原因必填，确认框可取消（#2094）", async () => {
    const page = operatorPage!;
    const jobId = refundRegistrationJobId!;
    await page.goto(`/operator/jobs/${jobId}`);
    const entry = page.getByRole("link", { name: "Register external refunds" });
    await expect(entry).toHaveCount(1);
    await expect(entry).toHaveAttribute(
      "href",
      `/operator/jobs/${jobId}/refunds`,
    );
    await entry.click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/jobs/${jobId}/refunds$`),
    );
    const registrationHeading = page.getByRole("heading", {
      level: 2,
      name: "External refund registration",
    });
    await expect(registrationHeading).toBeVisible();

    // 只数登记表所在 Card 的行（标题的父元素就是 Card）：同页还有
    // 「失败的退款」区块（#2371），其空状态也渲染成一行 tbody tr。
    const registrationCard = registrationHeading.locator("..");
    const rows = registrationCard.locator("tbody tr");
    // 三条分录：工单价格、平台服务费、支付手续费（#2967 起退 Service Fee
    // 时一并退支付手续费，待登记候选自 #2966 起认 PAYMENT_FEE 出资）。
    await expect(rows).toHaveCount(3);
    // #2196：摘要列按分录来源显示本地化标签，不出现 memo 原文。
    await expect(
      page.getByRole("columnheader", { name: "Source", exact: true }),
    ).toHaveCount(1);
    const securedRow = rows.filter({
      has: page.getByRole("cell", { name: "Job price", exact: true }),
    });
    const feeRow = rows.filter({
      has: page.getByRole("cell", { name: "Service Fee", exact: true }),
    });
    const paymentFeeRow = rows.filter({
      has: page.getByRole("cell", { name: "Payment Fee", exact: true }),
    });
    await expect(
      rows.filter({ hasText: /Refund (Secured Amount|Service Fee)/ }),
    ).toHaveCount(0);
    await expect(securedRow).toHaveCount(1);
    await expect(securedRow).toContainText("NZ$120.00");
    await expect(feeRow).toHaveCount(1);
    await expect(feeRow).toContainText("NZ$6.00");
    // 支付手续费 = (12000 + 600) × 2.7% = 340.2 → 340 + 30 = 370。
    await expect(paymentFeeRow).toHaveCount(1);
    await expect(paymentFeeRow).toContainText("NZ$3.70");

    // 选工单价格那条分录，表单卡片出现。
    await securedRow.getByRole("button").click();
    const refundId = page.getByRole("textbox", { name: "Stripe refund id" });
    const reason = page.getByRole("textbox", { name: "Reason" });
    await expect(refundId).toBeVisible();
    const form = page.locator("form", { has: refundId });
    const dialog = page.getByRole("dialog");

    // 原因留空：字段下提示必填，不弹确认框。
    await refundId.fill("re_e2e2094");
    await form.getByRole("button", { name: "Register refund" }).click();
    await expect(form.getByText("A reason is required.")).toBeVisible();
    await expect(dialog).toHaveCount(0);

    // 填好原因：弹确认框，列出分录、金额、退款号、原因。
    await reason.fill("Refunded manually in Stripe dashboard");
    await form.getByRole("button", { name: "Register refund" }).click();
    await expect(dialog).toBeVisible();
    // 确认框的分录一项显示来源标签（#2196），不显示 memo 原文。
    await expect(
      dialog.getByRole("definition").filter({ hasText: /^Job price$/ }),
    ).toHaveCount(1);
    await expect(dialog).not.toContainText("Refund Secured Amount");
    await expect(dialog).toContainText("NZ$120.00");
    await expect(dialog).toContainText("re_e2e2094");
    await expect(dialog).toContainText("Refunded manually in Stripe dashboard");

    // 取消：框关，三条分录都还在。
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    await expect(rows).toHaveCount(3);
    await expect(securedRow).toHaveCount(1);

    // #2967 Browser check 3：切到 zh-CN，同一行显示「支付手续费」，
    // 工单价格 / 平台服务费仍各恰好一行。结束时切回 English，不影响
    // 后面的用例。
    await switchLang(page, "zh-CN", `/operator/jobs/${jobId}/refunds`);
    const zhCard = page
      .getByRole("heading", { level: 2, name: "网关外退款登记" })
      .locator("..");
    const zhRows = zhCard.locator("tbody tr");
    await expect(zhRows).toHaveCount(3);
    const zhPaymentFeeRow = zhRows.filter({
      has: page.getByRole("cell", { name: "支付手续费", exact: true }),
    });
    await expect(zhPaymentFeeRow).toHaveCount(1);
    await expect(zhPaymentFeeRow).toContainText("NZ$3.70");
    await expect(
      zhRows.filter({
        has: page.getByRole("cell", { name: "工单价格", exact: true }),
      }),
    ).toHaveCount(1);
    await expect(
      zhRows.filter({
        has: page.getByRole("cell", { name: "平台服务费", exact: true }),
      }),
    ).toHaveCount(1);
    await switchLang(page, "en", `/operator/jobs/${jobId}/refunds`);
    await expect(registrationHeading).toBeVisible();
  });

  // #2371（票面 Browser check）：登记页「失败的退款」区块与作废。网关
  // failed / canceled 事件只有真实 Stripe webhook 才会来，这里直接落库造
  // 数：上面那张单的工单价格分录落一笔 25 小时前发出、最新状态 failed 的
  // 平台退款，平台服务费分录落一笔 1 小时前发出、canceled 的。finance
  // （operator-1，沿用上一步会话）：区块正好两行；1 小时前那行按钮禁用并
  // 写明可作废时间；25 小时前那行填原因确认作废，出现成功提示、该行从
  // 区块消失，库里置了 voided_at 并追加一条作废记录。general Operator 的
  // 403 已由上面 #2094 的用例覆盖（同一 loader 门禁）。
  test("失败的退款：不满 24 小时按钮禁用，满 24 小时的填原因作废后从区块消失（#2371）", async () => {
    const page = operatorPage!;
    const jobId = refundRegistrationJobId!;
    const { rows: entries } = await pool.query<{ id: string; memo: string }>(
      `select id, memo from ledger_entries
        where job_id = $1 and memo in ('Refund Secured Amount', 'Refund Service Fee')`,
      [jobId],
    );
    const entryOf = (memo: string) => {
      const found = entries.find((entry) => entry.memo === memo);
      if (found === undefined) {
        throw new Error(`夹具缺少退款分录：${memo}`);
      }
      return found.id;
    };
    const hour = 60 * 60 * 1000;
    const oldRefundId = `re_e2e2371_old_${Date.now()}`;
    const newRefundId = `re_e2e2371_new_${Date.now()}`;
    const seeds = [
      {
        ledgerEntryId: entryOf("Refund Secured Amount"),
        refundId: oldRefundId,
        amount: assertCents(12000),
        at: new Date(Date.now() - 25 * hour),
        status: "failed" as const,
      },
      {
        ledgerEntryId: entryOf("Refund Service Fee"),
        refundId: newRefundId,
        amount: assertCents(600),
        at: new Date(Date.now() - 1 * hour),
        status: "canceled" as const,
      },
    ];
    for (const seed of seeds) {
      await repo.recordGatewayRefund({
        ledgerEntryId: seed.ledgerEntryId,
        jobId,
        paymentIntentId: "pi_e2e2371",
        amount: seed.amount,
        reference: seed.refundId,
        createdAt: seed.at,
      });
      await repo.recordGatewayRefundEvent({
        refundId: seed.refundId,
        paymentIntentId: "pi_e2e2371",
        amount: seed.amount,
        origin: "platform",
        status: seed.status,
        at: seed.at,
      });
    }

    await page.goto(`/operator/jobs/${jobId}`);
    await page.getByRole("link", { name: "Register external refunds" }).click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/jobs/${jobId}/refunds$`),
    );
    const failedHeading = page.getByRole("heading", {
      level: 2,
      name: "Failed refunds",
    });
    await expect(failedHeading).toBeVisible();
    // 标题的父元素就是区块 Card（同上面登记表的数法）。
    const failedCard = failedHeading.locator("..");
    const failedRows = failedCard.locator("tbody tr");
    await expect(failedRows).toHaveCount(2);
    const oldRow = failedRows.filter({ hasText: oldRefundId });
    const newRow = failedRows.filter({ hasText: newRefundId });
    await expect(oldRow).toContainText("NZ$120.00");
    await expect(oldRow).toContainText("Failed");
    await expect(newRow).toContainText("NZ$6.00");
    await expect(newRow).toContainText("Canceled");

    // 1 小时前那行：按钮禁用，旁边写明可作废时间。
    const voidName = "Void and re-dispatch";
    await expect(newRow.getByRole("button", { name: voidName })).toBeDisabled();
    await expect(newRow).toContainText(
      /less than 24 hours ago\. It can be voided after .+\./,
    );
    // 25 小时前那行：按钮可用，点开确认框。
    const oldButton = oldRow.getByRole("button", { name: voidName });
    await expect(oldButton).toBeEnabled();
    await oldButton.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(oldRefundId);
    await expect(dialog).toContainText("NZ$120.00");
    await dialog
      .getByRole("textbox", { name: "Reason" })
      .fill("Card closed, redispatch the refund");
    await dialog.getByRole("button", { name: "Confirm void" }).click();

    await expect(dialog).toBeHidden();
    await expect(
      failedCard.getByText("Voided. The next dispatch round will refund it again."),
    ).toBeVisible();
    await expect(failedRows).toHaveCount(1);
    await expect(oldRow).toHaveCount(0);
    await expect(newRow).toHaveCount(1);

    const voided = await pool.query<{ voided_at: Date | null }>(
      `select voided_at from gateway_refunds where reference = $1`,
      [oldRefundId],
    );
    expect(voided.rows[0]?.voided_at).not.toBeNull();
    const voids = await pool.query<{ operator_id: string }>(
      `select operator_id from gateway_refund_voids where refund_id = $1`,
      [oldRefundId],
    );
    expect(voids.rows.map((row) => row.operator_id)).toEqual(["operator-1"]);
  });

  // #3057（票面 Browser check）：Guarantee 赔付原路退款失败后，财务在
  // 登记页「Failed refunds」里登记已线下转账。专用 Requester 发一张单、
  // Grab 前取消（Service Fee 等退款分录），再照 Guarantee 赔付的真实记账
  // 记两对账（GUARANTEE → REQUESTER 与 RECOVERY:<w> → GUARANTEE，#334
  // 同款，GUARANTEE 净额恒为 0）；两条 Guarantee 分录与 Service Fee 分录
  // 各直写一笔 1 小时前发出、failed 的平台退款（写法同 #2371）。
  // operator-1（finance）：Guarantee 两行有登记表单、Service Fee 行没有；
  // 第一行填过去的日期、GT-0001、备注提交 → 成功提示，「Offline transfer
  // records」一行显示金额、日期、参考号、备注、登记人名字，该行离开
  // Failed refunds；第二行填明天 → 日期不合法提示，登记区块仍一行。
  test("Guarantee 线下转账登记：Guarantee 失败行有登记表单、Service Fee 行没有，登记后进新区块，未来日期被拒（#3057）", async () => {
    const page = operatorPage!;
    const requester = await repo.createUser(OFFLINE_TRANSFER_REQUESTER);
    const worker = await repo.createUser(OFFLINE_TRANSFER_WORKER);
    const job = await publishE2eJob(
      requester.id,
      "E2E 3057 guarantee offline transfer job",
    );
    await cancelE2eJob(requester.id, job.id);
    const guaranteeEntries: LedgerEntry[] = [];
    for (const amount of [4_500, 2_300]) {
      guaranteeEntries.push(
        await repo.appendLedgerEntry({
          at: new Date(),
          from: "GUARANTEE",
          to: `REQUESTER:${requester.id}`,
          amount: assertCents(amount),
          memo: "Guarantee payout for offline transfer (e2e fixture)",
          jobId: job.id,
        }),
      );
      await repo.appendLedgerEntry({
        at: new Date(),
        from: `RECOVERY:${worker.id}`,
        to: "GUARANTEE",
        amount: assertCents(amount),
        memo: "Recovery for offline transfer (e2e fixture)",
      });
    }
    const feeEntry = (await repo.listLedgerEntries()).find(
      (entry) => entry.jobId === job.id && entry.memo === "Refund Service Fee",
    );
    if (feeEntry === undefined) {
      throw new Error("夹具缺少 Service Fee 退款分录");
    }
    const at = new Date(Date.now() - 60 * 60 * 1000);
    const stamp = Date.now();
    const refundIds: string[] = [];
    for (const [index, entry] of [...guaranteeEntries, feeEntry].entries()) {
      const refundId = `re_e2e3057_${index}_${stamp}`;
      await repo.recordGatewayRefund({
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: "pi_e2e3057",
        amount: assertCents(entry.amount),
        reference: refundId,
        createdAt: at,
      });
      await repo.recordGatewayRefundEvent({
        refundId,
        paymentIntentId: "pi_e2e3057",
        amount: assertCents(entry.amount),
        origin: "platform",
        status: "failed",
        at,
      });
      refundIds.push(refundId);
    }
    const [firstId, secondId, feeId] = refundIds;

    await page.goto(`/operator/jobs/${job.id}/refunds`);
    const failedCard = page
      .getByRole("heading", { level: 2, name: "Failed refunds" })
      .locator("..");
    const failedRows = failedCard.locator("tbody tr");
    await expect(failedRows).toHaveCount(3);
    const firstRow = failedRows.filter({ hasText: firstId });
    const secondRow = failedRows.filter({ hasText: secondId });
    const feeRow = failedRows.filter({ hasText: feeId });
    const recordName = "Record offline transfer";
    // Guarantee 两行各有登记表单（不受 24 小时作废窗口影响）。
    await expect(firstRow).toContainText("NZ$45.00");
    await expect(firstRow.getByRole("button", { name: recordName })).toBeEnabled();
    await expect(secondRow.getByRole("button", { name: recordName })).toBeEnabled();
    // Service Fee 行只有作废，没有登记表单（先断言行存在且唯一）。
    await expect(feeRow).toHaveCount(1);
    await expect(feeRow).toContainText("NZ$6.00");
    await expect(feeRow.getByRole("button", { name: recordName })).toHaveCount(0);
    await expect(feeRow.getByLabel("Transfer date")).toHaveCount(0);

    const transfersCard = page
      .getByRole("heading", { level: 2, name: "Offline transfer records" })
      .locator("..");
    await expect(transfersCard).toContainText("No offline transfer records");

    // 第一行：过去的日期、GT-0001、备注 → 成功提示、新区块一行。
    await firstRow.getByLabel("Transfer date").fill("2026-12-01");
    await firstRow.getByLabel("Bank reference").fill("GT-0001");
    await firstRow.getByLabel("Note").fill("Paid by bank transfer");
    await firstRow.getByRole("button", { name: recordName }).click();
    await expect(page).toHaveURL(/\?saved=offlineTransfer$/);
    await expect(
      transfersCard.getByText(
        "Offline transfer recorded. The refund is treated as settled.",
      ),
    ).toBeVisible();
    const transferRows = transfersCard.locator("tbody tr");
    await expect(transferRows).toHaveCount(1);
    const cells = transferRows.first().getByRole("cell");
    await expect(cells.nth(0)).toHaveText("NZ$45.00");
    await expect(cells.nth(1)).toHaveText("2026-12-01");
    await expect(cells.nth(2)).toHaveText("GT-0001");
    await expect(cells.nth(3)).toHaveText("Paid by bank transfer");
    await expect(cells.nth(4)).toHaveText("Operator 1");
    // 已登记的行离开 Failed refunds，另两行还在。
    await expect(failedRows).toHaveCount(2);
    await expect(firstRow).toHaveCount(0);

    // 第二行：日期填 Auckland 明天 → 日期不合法提示，登记区块仍一行。
    const tomorrow = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Pacific/Auckland",
    }).format(new Date(Date.now() + 24 * 60 * 60 * 1000));
    await secondRow.getByLabel("Transfer date").fill(tomorrow);
    await secondRow.getByLabel("Bank reference").fill("GT-0002");
    await secondRow.getByRole("button", { name: recordName }).click();
    await expect(
      secondRow.getByText(
        "The transfer date must be an existing date not in the future.",
      ),
    ).toBeVisible();
    await expect(transferRows).toHaveCount(1);
    await expect(failedRows).toHaveCount(2);
    const recorded = await repo.listGuaranteeOfflineTransfers([job.id]);
    expect(recorded.map((row) => [row.ledgerEntryId, row.amount, row.operatorId])).toEqual([
      [guaranteeEntries[0]!.id, 4_500, "operator-1"],
    ]);
  });

  // #3270（票面验收标准 1、2，Browser check 沉淀）：登记页作废失败的网关
  // 退款，与业务同一事务补写审计，「Audit log」页可查。夹具同 #2371：
  // publishE2eJob + cancelE2eJob 留下 Service Fee 退款分录，直写一笔
  // 25 小时前发出、failed 的平台退款。finance（operator-1，沿用上一步
  // 会话）在登记页填原因作废 → audit_log 恰好 +1（expect.poll）→ 从外壳
  // 导航进审计页，对象为这张 Job 的「Gateway refund voided」一行：操作人
  // Operator 1、范围 Platform、理由同表单。个人单的数据主体是 Requester 1，
  // Organization 单（publishedBy 补成 requester-1，写法同 #2263）是该
  // Organization。
  test("退款登记页作废失败退款补写审计：个人单数据主体是 Requester 1、Organization 单是该 Organization（#3270）", async () => {
    const page = operatorPage!;
    const voidAndCheckAudit = async (
      job: Awaited<ReturnType<typeof publishE2eJob>>,
      expectedSubject: string,
      reason: string,
    ) => {
      const feeEntry = (await repo.listLedgerEntries()).find(
        (entry) => entry.jobId === job.id && entry.memo === "Refund Service Fee",
      );
      if (feeEntry === undefined) {
        throw new Error("夹具缺少 Service Fee 退款分录");
      }
      const refundId = `re_e2e3270_${job.id}`;
      const at = new Date(Date.now() - 25 * 60 * 60 * 1000);
      await repo.recordGatewayRefund({
        ledgerEntryId: feeEntry.id,
        jobId: job.id,
        paymentIntentId: "pi_e2e3270",
        amount: assertCents(feeEntry.amount),
        reference: refundId,
        createdAt: at,
      });
      await repo.recordGatewayRefundEvent({
        refundId,
        paymentIntentId: "pi_e2e3270",
        amount: assertCents(feeEntry.amount),
        origin: "platform",
        status: "failed",
        at,
      });

      await page.goto(`/operator/jobs/${job.id}`);
      await page.getByRole("link", { name: "Register external refunds" }).click();
      await expect(page).toHaveURL(
        new RegExp(`/operator/jobs/${job.id}/refunds$`),
      );
      const failedCard = page
        .getByRole("heading", { level: 2, name: "Failed refunds" })
        .locator("..");
      const row = failedCard.locator("tbody tr").filter({ hasText: refundId });
      await expect(row).toHaveCount(1);
      const before = await auditLogCount();
      await row.getByRole("button", { name: "Void and re-dispatch" }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await dialog.getByRole("textbox", { name: "Reason" }).fill(reason);
      await dialog.getByRole("button", { name: "Confirm void" }).click();
      await expect(dialog).toBeHidden();
      await expect(
        failedCard.getByText(
          "Voided. The next dispatch round will refund it again.",
        ),
      ).toBeVisible();
      await expect(row).toHaveCount(0);
      await expect.poll(auditLogCount).toBe(before + 1);

      await openAuditLogFromNav(page);
      // 对象列显缩短 id（UUID 前 8 位 + 「…」，#3306）。
      const objectText = `job ${job.id.slice(0, 8)}…`;
      const auditRow = page
        .getByRole("main")
        .getByRole("row")
        .filter({
          has: page.getByRole("cell", { name: objectText, exact: true }),
        })
        .filter({
          has: page.getByRole("cell", {
            name: "Gateway refund voided",
            exact: true,
          }),
        });
      await expect(auditRow).toHaveCount(1);
      // 七列：时间 / 操作人 / 动作 / 数据主体 / 对象 / 范围 / 理由。
      await expect(auditRow.getByRole("cell")).toHaveText([
        /\S/,
        "Operator 1",
        "Gateway refund voided",
        expectedSubject,
        objectText,
        "Platform",
        reason,
      ]);
    };

    const personalJob = await publishE2eJob(
      "requester-1",
      "E2E 3270 personal refund audit job",
    );
    await cancelE2eJob("requester-1", personalJob.id);
    await voidAndCheckAudit(
      personalJob,
      "Requester 1",
      "Card closed, redispatch (e2e-3270 personal)",
    );

    const orgName = "E2E Refund Audit Org Ltd";
    const organization = await seedE2eOrganization(orgName);
    const published = await publishE2eJob(
      organization.id,
      "E2E 3270 organization refund audit job",
    );
    const orgJob = await repo.updateJob({
      ...published,
      publishedBy: "requester-1",
    });
    await cancelE2eJob(organization.id, orgJob.id);
    await voidAndCheckAudit(
      orgJob,
      orgName,
      "Card closed, redispatch (e2e-3270 organization)",
    );
  });

  // #3123（票面 Browser check，G4 LEDG-005）：资金流水 Totals 的
  // 「Refunded to requester」只计实际退成功（#3427），失败 / 取消的
  // 网关退款不在其中、单列「Refund failed」。专用 Requester 发一张单、
  // Grab 前取消（三条退款分录：价格
  // 12000 + 平台服务费 600 + 支付手续费 370），三条各直写一笔 25 小时前
  // 发出、最新状态 failed 的平台退款（写法同 #2371）：合计卡退款 NZ$0.00、
  // 退款失败 NZ$129.70，中英文各看一遍。再到登记页把三笔逐一作废（UI），
  // 重新派发要真去 Stripe，这里直写三笔新的 succeeded 退款表示重派成功：
  // 退款回到 NZ$129.70，「Refund failed」行消失。财务用 #3007 的专用号
  //（ledgerFinance，自带登录）。
  test("资金流水合计：网关退款全部 failed 时退款合计为 0、单列退款失败合计；作废并重派成功后回到已退、失败行消失（#3123）", async () => {
    const page = await ledgerFinance(ledgerFinancePage!);
    const requester = await repo.createUser(LEDGER_REFUND_FAILED_REQUESTER);
    const job = await publishE2eJob(
      requester.id,
      "E2E 3123 all refunds failed job",
    );
    await cancelE2eJob(requester.id, job.id);
    const refundEntries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id && entry.to.startsWith("REQUESTER:"),
    );
    expect(refundEntries.map((entry) => entry.amount).sort()).toEqual([
      12_000, 370, 600,
    ]);
    const seedRefunds = async (
      status: "failed" | "succeeded",
      at: Date,
    ): Promise<string[]> => {
      const ids: string[] = [];
      for (const [index, entry] of refundEntries.entries()) {
        const refundId = `re_e2e3123_${status}_${index}_${Date.now()}`;
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId: job.id,
          paymentIntentId: "pi_e2e3123",
          amount: assertCents(entry.amount),
          reference: refundId,
          createdAt: at,
        });
        await repo.recordGatewayRefundEvent({
          refundId,
          paymentIntentId: "pi_e2e3123",
          amount: assertCents(entry.amount),
          origin: "platform",
          status,
          at,
        });
        ids.push(refundId);
      }
      return ids;
    };
    const failedIds = await seedRefunds(
      "failed",
      new Date(Date.now() - 25 * 60 * 60 * 1000),
    );

    const ledgerUrl = `/operator/jobs/${job.id}/ledger`;
    await page.goto(ledgerUrl);
    await expect(
      page.getByRole("heading", { name: "Funds ledger", exact: true }),
    ).toBeVisible();
    const totals = ledgerTotalsCard(page);
    await expect(totals).toHaveCount(1);
    expect(await ledgerTotalsRowCents(totals, "Collected")).toBe(12_970);
    expect(await ledgerTotalsRowCents(totals, "Refunded to requester")).toBe(0);
    expect(await ledgerTotalsRowCents(totals, "Refund failed")).toBe(12_970);

    await switchLang(page, "zh-CN", ledgerUrl);
    const zhTotals = ledgerTotalsCard(page);
    await expect(zhTotals).toHaveCount(1);
    expect(await ledgerTotalsRowCents(zhTotals, "退款合计")).toBe(0);
    expect(await ledgerTotalsRowCents(zhTotals, "退款失败合计")).toBe(12_970);
    await switchLang(page, "en", ledgerUrl);
    await expect(
      page.getByRole("heading", { name: "Funds ledger", exact: true }),
    ).toBeVisible();

    // 登记页「Failed refunds」区块三行，逐一填原因作废。
    await page.goto(`/operator/jobs/${job.id}/refunds`);
    const failedHeading = page.getByRole("heading", {
      level: 2,
      name: "Failed refunds",
    });
    await expect(failedHeading).toBeVisible();
    const failedRows = failedHeading.locator("..").locator("tbody tr");
    await expect(failedRows).toHaveCount(3);
    for (const [index, refundId] of failedIds.entries()) {
      const row = failedRows.filter({ hasText: refundId });
      await row.getByRole("button", { name: "Void and re-dispatch" }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toContainText(refundId);
      await dialog
        .getByRole("textbox", { name: "Reason" })
        .fill("Card closed, redispatch the refund");
      await dialog.getByRole("button", { name: "Confirm void" }).click();
      await expect(dialog).toBeHidden();
      await expect(row).toHaveCount(0);
      const remaining = failedIds.length - index - 1;
      if (remaining > 0) {
        await expect(failedRows).toHaveCount(remaining);
      }
    }
    // 三笔都作废后区块不渲染表格（#3451：空态不再是 tbody 的一行），
    // 只显示空态文案；先按元素确认区块标题唯一，再断言空表与空态。
    await expect(failedHeading).toHaveCount(1);
    await expect(failedRows).toHaveCount(0);
    await expect(
      failedHeading
        .locator("..")
        .getByText("No failed refunds", { exact: true }),
    ).toBeVisible();

    // 重派成功（直写）：退款回到合计，「Refund failed」行不渲染。
    await seedRefunds("succeeded", new Date());
    await page.goto(ledgerUrl);
    const afterTotals = ledgerTotalsCard(page);
    await expect(afterTotals).toHaveCount(1);
    expect(
      await ledgerTotalsRowCents(afterTotals, "Refunded to requester"),
    ).toBe(12_970);
    await expect(afterTotals.getByText("Collected", { exact: true })).toHaveCount(1);
    await expect(
      afterTotals.getByText("Refund failed", { exact: true }),
    ).toHaveCount(0);
  });

  // 账号页（#1030，Operator）：Operator 外壳（operator-1，finance）也能
  // 打开同一页，看到自己的姓名表单（为空）。
  test("账号页：Operator 外壳打开，姓名输入框为空（#1030）", async () => {
    const page = operatorPage!;
    await page.goto("/account");
    await expect(
      page.getByText(
        "Your display name is optional and only visible to you and Operators.",
      ),
    ).toBeVisible();
    await expect(page.getByLabel("Display name")).toHaveValue("");
    // 外壳是 Operator 的：侧栏有「Credential review」入口。
    await expect(
      page
        .getByRole("navigation", { name: "Operator main navigation" })
        .getByRole("link", { name: "Credential review" }),
    ).toBeVisible();
  });

  // #2013（票面 Browser check）：财务 Operator（operator-1，#374 用例末已
  // 登录）同样能打开 Worker 列表。
  test("Worker 列表：operator-1（finance）同样看到 Worker 列表（#2013）", async () => {
    const page = operatorPage!;
    const response = await page.goto("/operator/workers");
    expect(response?.status()).toBe(200);
    await expect(page.getByRole("heading", { name: "Workers", level: 1 })).toBeVisible();
    await expect(page.getByText("Finance", { exact: true })).toBeVisible();
    await expect(page.getByRole("row", { name: /^Worker 1\b/ })).toHaveCount(1);
    await expect(page.getByRole("row", { name: /^Worker 2\b/ })).toHaveCount(1);
  });

  // #376（历史行抽屉 + 页面执行的 Payout；原 #375 的执行打款并到这里）：
  // #1309 起生产构建也渲染「Run payout」，且不再因支付网关未接入而 503
  //（ADR 0015：只给有银行账户的 Worker 建「待转账」批次、账本记
  // PAYOUT_PENDING，不调网关），所以打款走真实的页面流程：二次确认弹窗
  // 写明 Worker 数与实付，确认后 POST 建批。此前主链路只有第一张 Job
  //（12000 分）被验收，worker-1 带 #334 用例记下的 1234 分 Recovery：批次
  // 行里 worker-1 的「实付 + 扣回」= Job 价格，证明验收不扣 Retention
  //（ADR 0004）、扣回只在 Payout 时发生。worker-1 的银行账户由测试进程
  // 直接写库（账号合法、虚构；页面填写走 #1306 的用例）。
  test("Payout 页：Run payout 二次确认后生成待转账批次，历史行与抽屉按批次行显示，批次链接进明细页并下载 CSV（#375、#376、#1308、#1309、#1310）", async () => {
    const page = operatorPage!;
    // operator-1（finance，#374 用例末已登录；发码 60 秒限频，不再登录）。
    // 绑账户之前先看一眼名单：worker-1 此刻还列在「缺银行账户」里，下面的
    // 「不在名单里」才有对照（同一条断言绑账户前成立、绑账户后反过来，
    // #3973）。
    await page.goto("/operator/payouts");
    const missing = page
      .getByRole("alert")
      .filter({ hasText: "Missing bank account" });
    await expect(missing).toHaveCount(1);
    await expect
      .poll(() => missingAccountItemsFor(missing, ["Worker 1"]))
      .toEqual(["Worker 1"]);

    await repo.saveWorkerBankAccount(
      {
        userId: "worker-1",
        accountName: "Worker 1",
        accountNumber: "12-3456-0000001-000",
      },
      new Date(),
    );

    // 有了银行账户：worker-1 从「缺银行账户」名单里消失，Run payout 可用。
    // 名单是全库的（#3973），别的 spec 留下的无账户应付还在，不断言整块
    // 消失；先等页面按新账户渲染完（Run payout 可用）再做否定断言。
    await page.goto("/operator/payouts");
    const runButton = page.getByRole("button", { name: "Run payout" });
    await expect(runButton).toBeEnabled();
    await expect
      .poll(() => missingAccountItemsFor(missing, ["Worker 1"]))
      .toEqual([]);

    // 二次确认弹窗（#375 人工决定 2）：Worker 数、应付与扣回分开列，实付
    // 是两者之差，确认按钮也写实付。
    const payoutsBefore = await repo.listPayouts();
    await runButton.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("Payable: NZ$120.00")).toBeVisible();
    await expect(dialog.getByText("Recovery deducted: -NZ$12.34")).toBeVisible();
    await expect(dialog.getByText("Actual payout: NZ$107.66")).toBeVisible();
    // #3329（POUT-037）：弹窗列出本批工人明细（工人 / 笔数 / 实付金额），
    // 每位工人一行；合计行金额等于实付总额与确认按钮金额。明细是全库可
    // 打款的 Worker（#3973），不断言总行数和「Workers to pay」，只核对
    // 本批 worker-1 那一行恰好一条、金额是它的实付。
    const confirmTable = dialog.getByRole("table");
    await expect(confirmTable.getByRole("columnheader")).toHaveText([
      "Worker",
      "Entries",
      "Amount",
    ]);
    const confirmRow = confirmTable
      .locator("tbody tr")
      .filter({ has: page.getByRole("cell", { name: "Worker 1", exact: true }) });
    await expect(confirmRow).toHaveCount(1);
    await expect(confirmRow.getByRole("cell").nth(2)).toHaveText("NZ$107.66");
    const confirmTotal = dialog.locator("p").filter({ hasText: /^Total/ });
    await expect(confirmTotal).toContainText("NZ$107.66");
    await dialog
      .getByRole("button", { name: "Confirm payout NZ$107.66" })
      .click();

    // 等提交回合完成（历史表格在 loader 重读到新批次后才出现），再查库；
    // 这里过早 goto 会打断还没发出的提交 POST（同 Cancel job 用例）。
    await expect(page.getByText("No payouts yet.")).toHaveCount(0);

    // 恰好新建一批，由页面上点确认的 operator-1 执行。
    const created = (await repo.listPayouts()).filter(
      (payout) => !payoutsBefore.some((before) => before.id === payout.id),
    );
    expect(created).toHaveLength(1);
    const payout = created[0]!;
    expect(payout.operatorId).toBe("operator-1");
    payoutBatchId = payout.id;

    // #3268（ADR 0027）：执行打款后按批次里不同的 Worker 各写一条
    // payout.run——本批只有 worker-1，恰好一条，整条字段只放 ID（不含
    // 金额与账号）。
    const { rows: payoutRunAudit } = await pool.query(
      `select actor_kind, actor_user_id, subject_type, subject_id, object_type,
              scope_organization_id, reason
         from audit_log where action = 'payout.run' and object_id = $1`,
      [payout.id],
    );
    expect(payoutRunAudit).toEqual([
      {
        actor_kind: "user",
        actor_user_id: "operator-1",
        subject_type: "user",
        subject_id: "worker-1",
        object_type: "payout",
        scope_organization_id: null,
        reason: null,
      },
    ]);

    // 批次行：worker-1 一行「待转账」，实付 NZ$107.66（12000 − 1234）+
    // 扣回 NZ$12.34 = Job 价格 NZ$120.00。账本记 PAYOUT_PENDING、不进
    // PAIDOUT（财务登记转账后才转入，#1311）。完整账号只从 getPayoutBatch
    // 读（#1722，ADR 0015；listPayoutLines 只剩掩码）——下面「页面不含
    // 账号」的断言以 export 行为对照。
    const lines =
      (await repo.getPayoutBatch(payout.id))?.lines ?? [];
    expect(lines).toHaveLength(1);
    payoutLineId = lines[0]!.id;
    expect(lines[0]).toMatchObject({
      workerId: "worker-1",
      status: "pending",
      amount: 10_766,
      recovered: 1_234,
      accountNumber: "12-3456-0000001-000",
    });
    // #1719（expand 阶段）：页面建批也双写密文列与掩码列——密文以该行
    // worker_id 作 AAD 解回建批时的账号、不含明文，掩码等于
    // maskNzBankAccount(账号)；payouts.lines jsonb 新批次只写 []，不含账号。
    const { rows: encryptedRows } = await pool.query<{
      ciphertext: string | null;
      masked: string | null;
      payoutLines: unknown;
    }>(
      `SELECT pl.account_number_ciphertext AS ciphertext,
              pl.account_number_masked AS masked,
              p.lines AS "payoutLines"
         FROM payout_lines pl JOIN payouts p ON p.id = pl.payout_id
        WHERE pl.id = $1`,
      [payoutLineId],
    );
    expect(encryptedRows).toHaveLength(1);
    const encryptedRow = encryptedRows[0]!;
    expect(encryptedRow.ciphertext).not.toBeNull();
    expect(encryptedRow.ciphertext).not.toContain("12-3456-0000001-000");
    expect(encryptedRow.ciphertext).not.toContain("1234560000001000");
    expect(
      decryptBankAccountNumber("worker-1", encryptedRow.ciphertext!),
    ).toBe("12-3456-0000001-000");
    expect(encryptedRow.masked).toBe(maskNzBankAccount("12-3456-0000001-000"));
    expect(encryptedRow.payoutLines).toEqual([]);
    const workerEntries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.to === "PAIDOUT:worker-1" || entry.to === "PAYOUT_PENDING:worker-1",
    );
    expect(workerEntries.map((entry) => [entry.to, entry.amount])).toEqual([
      ["PAYOUT_PENDING:worker-1", 10_766],
    ]);

    await page.goto("/operator/payouts");
    // 待打款清零：PAYABLE 已全部转出（统计卡第一张；确认按钮与抽屉合计
    // 也显示 0，不能整页按文本找）。
    const cards = page.locator("div.grid > div");
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(0)).toContainText("NZ$0.00");

    // 历史表格新增本次批次的一行：按批次行显示 1 个 Worker。三项合计
    //（#1443）：还没登记，整笔在「待转账」列，「已转账」与「转账失败」都是
    // NZ$0.00；批次链接在最后一格（第 7 格）。
    // 点开后抽屉能开能关（抽屉里也有表格，行定位限定在历史小节内）。
    const historySection = page.locator("section", {
      has: page.getByRole("heading", { name: "Payout history" }),
    });
    // 表头七列按顺序（#1443 方案 B）：原来的「总金额」一列拆成「已转账 /
    // 待转账 / 转账失败」三列，表头沿用行状态的文案。
    const historyRow = historySection.locator("tbody tr").first();
    await expect(historyRow).toBeVisible();
    await expect(historySection.getByRole("columnheader")).toHaveText([
      "Time",
      "Run by",
      "Workers",
      "Transferred",
      "Pending transfer",
      "Failed",
      "Batch",
    ]);
    await expect(historyRow.getByRole("cell")).toHaveCount(7);
    await expect(historyRow.getByRole("cell").nth(2)).toHaveText("1");
    await expect(historyRow.getByRole("cell").nth(3)).toHaveText("NZ$0.00");
    await expect(historyRow.getByRole("cell").nth(4)).toHaveText("NZ$107.66");
    await expect(historyRow.getByRole("cell").nth(5)).toHaveText("NZ$0.00");
    await historyRow.click();

    const drawer = page.getByRole("dialog");
    await expect(drawer).toBeVisible();
    await expect(
      drawer.getByRole("heading", { name: "Payout detail" }),
    ).toBeVisible();

    // worker-1 一行按批次行显示（#1309）：实付、扣回、状态「待转账」。
    const workerRow = drawer.getByRole("row").filter({ hasText: "Worker 1" });
    await expect(workerRow).toHaveCount(1);
    await expect(workerRow.getByRole("cell")).toHaveText([
      "Worker 1",
      "NZ$107.66",
      "NZ$12.34",
      "Pending transfer",
    ]);
    // #2281：1280 宽下明细格不折行，放不下时在抽屉内横滚。
    await expectDrawerLinesNoWrap(page, drawer);
    // 抽屉底部的三项合计（#1443 方案 B）：按元素断言三行的标签与金额，
    // 顺序是已转账、待转账、转账失败，与历史行三列是同一个数——整笔还在
    //「待转账」，「实付合计」是 NZ$0.00。两处各断言各的格：数值抄错一处
    // 就对不上另一处。标签与金额是每行 <p> 的头尾两个直接子 span：金额
    // 那个里面 <Money> 还有一层 span，`span:first-child` 会连它一起匹配
    //（6 个元素），所以用 `:scope >` 只取直接子元素。
    const drawerTotals = drawer.locator("p").filter({ hasText: /^Total/ });
    await expect(drawerTotals).toHaveCount(3);
    await expect(drawerTotals.locator(":scope > span:first-child")).toHaveText([
      "Total paid",
      "Total pending transfer",
      "Total failed",
    ]);
    await expect(drawerTotals.locator(":scope > span:last-child")).toHaveText([
      "NZ$0.00",
      "NZ$107.66",
      "NZ$0.00",
    ]);
    // 批次行带完整银行账号快照，打款页不下发（只有 #1310 的批次明细页与
    // CSV 才用）：整页不含账号的数字段。这条只适用于打款页，本用例后面
    // 进明细页后不再对整页断言。
    expect(await page.content()).not.toContain("0000001");
    // #1722（ADR 0015）：批次行只带掩码。打款页与对账页 loader 的真实出口
    // （.data，turbo-stream 序列化）同样不含建批用的完整账号，也没有
    // accountNumber 键；本批这一行还在「待转账」，对账页的待转账组正读它。
    for (const path of ["/operator/payouts", "/operator/reconciliation"]) {
      const res = await page.request.get(`${path}.data`);
      expect(res.status(), path).toBe(200);
      const body = await res.text();
      expect(body, path).not.toContain("12-3456-0000001-000");
      expect(body, path).not.toContain("0000001");
      expect(body, path).not.toContain('"accountNumber"');
    }

    // Esc 关抽屉；再点开用关闭按钮关。
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();

    await historyRow.click();
    await expect(drawer).toBeVisible();
    await drawer.getByRole("button", { name: "Close" }).click();
    await expect(drawer).toBeHidden();

    // 键盘打开：行聚焦后 Enter 也应打开抽屉。onKeyDown 不 preventDefault
    // 时 Enter 的默认激活会点到 showModal() 聚焦的关闭按钮，抽屉即开即关。
    // 聚焦用 evaluate 而非 Locator.focus()：后者的 CDP 聚焦路径下
    // page.keyboard 的可信 keydown 送不到页面（工具怪癖，真实浏览器的
    // Tab / 点击聚焦已人工在生产构建上验证正常）。
    await historyRow.evaluate((row) => row.focus());
    // toBeFocused 也充当按键前的落定：eval 聚焦后立刻 dispatch 可信
    // keydown 会撞上 CDP 聚焦提交的竞态（事件到了页面但 React 收不到），
    // 一次断言往返后按键稳定送达。
    await expect(historyRow).toBeFocused();
    // CDP 聚焦提交的竞态偶发让第一下可信 Enter 到不了页面（上面的
    // 工具怪癖，toBeFocused 的一次往返也不总够）：先用短超时探一次，
    // 没开就再按一下——第二下远离聚焦提交，稳定送达；开没开最终都由
    // 下面这条全超时断言说了算。
    await page.keyboard.press("Enter");
    await expect(drawer).toBeVisible({ timeout: 1500 }).catch(async () => {
      await page.keyboard.press("Enter");
    });
    await expect(drawer).toBeVisible();
    // 高度占满：UA 的 dialog:modal { max-height: calc(100% - 2em - 6px) }
    // 会把 h-dvh 封顶，抽屉底下露出一截遮罩。放在键盘打开之后断言：
    // 放在前面时 boundingBox 轮询会让后面的可信 Enter 送不到页面（同上
    // 的 CDP 聚焦怪癖）。
    const viewportHeight = page.viewportSize()!.height;
    await expect
      .poll(async () => (await drawer.boundingBox())?.height)
      .toBe(viewportHeight);
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();

    // #2281：zh-CN 界面下抽屉明细格同样不折行；验完切回 en，后面照旧按
    // 英文文案断言。切语言整页重载，也顺带清掉上面 Esc 关抽屉的还焦事件。
    await switchLang(page, "zh-CN", "/operator/payouts");
    await expect(page.locator("h1")).toHaveText("打款与对账");
    // historyRow 按英文标题「Payout history」定位，中文界面另取。
    await page
      .locator("section")
      .filter({ has: page.getByRole("heading", { name: "打款历史" }) })
      .locator("tbody tr")
      .first()
      .click();
    await expect(drawer.getByRole("heading", { name: "打款明细" })).toBeVisible();
    await expect(drawer.locator("tbody tr").first().getByRole("cell").nth(3)).toHaveText(
      "待转账",
    );
    await expectDrawerLinesNoWrap(page, drawer);
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await switchLang(page, "en", "/operator/payouts");
    await expect(page.locator("h1")).toHaveText("Payouts & reconciliation");

    // 批次链接（#1310）：历史行最后一格（七列，#1443 起是第 7 格）有且只有
    // 一个链接 P<seq>，指向批次明细页。行本身可点击（开抽屉），键盘激活链接时
    // Enter 的 keydown 不能被父行截走；聚焦与按键沿用上面 CDP 聚焦怪癖的
    // 写法（第一下没送到就再按一下，最终由下面的全超时断言说了算）。
    const batchPath = `/operator/payouts/${payout.id}`;
    const batchUrl = new RegExp(`${batchPath}$`);
    const batchLink = historyRow.getByRole("cell").nth(6).getByRole("link");
    await expect(batchLink).toHaveCount(1);
    await expect(batchLink).toHaveText(`P${payout.seq}`);
    await expect(batchLink).toHaveAttribute("href", batchPath);
    // Esc 关 dialog 时浏览器按规范先同步把焦点还给历史行，Drawer 的
    // onClose 在异步派发的 close 事件里再还焦一次；第二次可能晚于下面的
    // focus()，把焦点抢回历史行后没人再动它，toBeFocused 就一直不成立
    // （偶发，#1578）。单次断言挡不住这个后到事件，改成「聚焦 + 短超时
    // 断言」整体重试：被抢走就再聚焦一次。
    await expect(async () => {
      await batchLink.evaluate((link) => link.focus());
      await expect(batchLink).toBeFocused({ timeout: 500 });
    }).toPass();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(batchUrl, { timeout: 1500 }).catch(async () => {
      await page.keyboard.press("Enter");
    });
    await expect(page).toHaveURL(batchUrl);
    await expect(drawer).toBeHidden();

    // 明细页按元素断言：九列表头齐全（#1441 起末列是「转账登记」）；worker-1
    // 一行前八格依次是行号、建批时的户名快照、完整账号、实付、Worko /
    // Payout / P<seq>-1、「待转账」；表下合计 = 批次行之和。
    await expect(page.locator("h1")).toHaveText(`Payout batch P${payout.seq}`);
    const batchTables = page.getByRole("table");
    await expect(batchTables).toHaveCount(1);
    await expect(batchTables.locator("th")).toHaveText([
      "Line",
      "Payee name",
      "Account number",
      "Amount",
      "Particulars",
      "Code",
      "Reference",
      "Status",
      "Transfer record",
    ]);
    const batchRows = batchTables.locator("tbody tr");
    await expect(batchRows).toHaveCount(lines.length);
    const batchCells = batchRows.first().getByRole("cell");
    await expect(batchCells).toHaveCount(9);
    for (const [index, text] of [
      "1",
      "Worker 1",
      "12-3456-0000001-000",
      "NZ$107.66",
      "Worko",
      "Payout",
      `P${payout.seq}-1`,
      "Pending transfer",
    ].entries()) {
      await expect(batchCells.nth(index)).toHaveText(text);
    }
    // 账号在登记范围内的行（12-3456）不标「银行 / 支行号不在登记范围内」
    // （#1605）：上面账号格恰好是账号本身，全页也没有这个标记。
    await expect(page.getByTestId("branch-unregistered-badge")).toHaveCount(0);
    // 待转账的行有两个登记表单（#1441），各带自己的 hidden intent 与这一行
    // 的 lineId；「已转账」只收流水号、「转账失败」只收原因（已转账带原因
    // core 判 400）。登记步骤本身在 #1295 之后的 #1441 用例。
    const recordForms = batchCells.nth(8).locator("form");
    await expect(recordForms).toHaveCount(2);
    const [transferForm, failForm] = [recordForms.nth(0), recordForms.nth(1)];
    await expect(transferForm.locator("input[name=intent]")).toHaveValue(
      "line-paid",
    );
    await expect(transferForm.locator("input[name=lineId]")).toHaveValue(
      payoutLineId,
    );
    await expect(transferForm.locator("input[name=reference]")).toHaveCount(1);
    await expect(transferForm.locator("input[name=reason]")).toHaveCount(0);
    await expect(transferForm.getByRole("button")).toHaveText("Transferred");
    await expect(failForm.locator("input[name=intent]")).toHaveValue(
      "line-failed",
    );
    await expect(failForm.locator("input[name=lineId]")).toHaveValue(
      payoutLineId,
    );
    await expect(failForm.locator("input[name=reason]")).toHaveCount(1);
    await expect(failForm.locator("input[name=reference]")).toHaveCount(0);
    await expect(failForm.getByRole("button")).toHaveText("Transfer failed");
    const totalLabel = page.getByText("Total", { exact: true });
    await expect(totalLabel).toHaveCount(1);
    await expect(totalLabel.locator("..")).toHaveText("TotalNZ$107.66");

    // 生产构建上的响应头（路由的 headers 导出只在真实服务上生效）：明细页
    // 与 .data 不缓存；CSV 是 UTF-8 附件、文件名带批次号、不缓存。
    const documentResponse = await page.request.get(batchPath);
    expect(documentResponse.status()).toBe(200);
    expect(documentResponse.headers()["cache-control"]).toBe(
      "private, no-store",
    );
    const dataResponse = await page.request.get(`${batchPath}.data`);
    expect(dataResponse.status()).toBe(200);
    expect(dataResponse.headers()["cache-control"]).toBe(
      "private, no-store",
    );
    const csvResponse = await page.request.get(`${batchPath}/csv`);
    expect(csvResponse.status()).toBe(200);
    expect(csvResponse.headers()["content-type"]).toBe(
      "text/csv; charset=utf-8",
    );
    expect(csvResponse.headers()["content-disposition"]).toBe(
      `attachment; filename="payout-P${payout.seq}.csv"`,
    );
    expect(csvResponse.headers()["cache-control"]).toBe("no-store");

    // 点「Download CSV」真的触发下载（资源路由没有组件，按钮走整页请求）。
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("link", { name: "Download CSV" }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(`payout-P${payout.seq}.csv`);
    const savedPath = await download.path();
    if (!savedPath) {
      throw new Error("付款文件下载没有落盘");
    }
    const csvBytes = await readFile(savedPath);
    // UTF-8 带 BOM，按字节断言：text() 与默认的 TextDecoder 都会按 spec
    // 剥掉开头的 BOM，解码时要 ignoreBOM: true（保留 BOM）。
    expect([...csvBytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const csv = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      csvBytes,
    );
    // 表头固定；数据行与库里这一批的批次行逐一相同（按行号升序），金额
    // 是两位小数的元。
    const expectedRows = [...lines]
      .sort((a, b) => a.lineNo - b.lineNo)
      .map((line) =>
        [
          line.accountName,
          line.accountNumber,
          `${Math.trunc(line.amount / 100)}.${String(line.amount % 100).padStart(2, "0")}`,
          "Worko",
          "Payout",
          `P${payout.seq}-${line.lineNo}`,
        ].join(","),
      );
    expect(csv).toBe(
      `\uFEFF${[
        "Payee name,Account number,Amount,Particulars,Code,Reference",
        ...expectedRows,
      ].join("\r\n")}\r\n`,
    );
    expect(csv.split("\r\n")).toHaveLength(lines.length + 2);

    // 鼠标点链接同样进明细页、不开抽屉（onClick 不冒泡到行）。回到打款页
    // 收尾，后面的用例与下面的执行按钮断言还在 /operator/payouts。
    await page.goBack();
    await expect(historyRow).toBeVisible();
    await batchLink.click();
    await expect(page).toHaveURL(batchUrl);
    await expect(drawer).toBeHidden();
    await page.goBack();
    await expect(page).toHaveURL(/\/operator\/payouts$/);

    // 生产构建也渲染执行按钮（#1309，不再看网关）；应付已清零，此刻不可用。
    await expect(runButton).toBeVisible();
    await expect(runButton).toBeDisabled();
  });

  // #1396（票面 Browser check 的沉淀）：打款页三处名字（缺银行账户名单、
  // 历史行执行人、抽屉 Worker 列）按 displayName → 种子账号预置名 → 用户
  // id 本身的顺序取，不显示「Unknown user」，也不显示手机号（脱敏的也
  // 不显示）。接 #376 的用例：此刻应付已清零、历史里有 operator-1 建的
  // 一批（worker-1 一行）。缺账户名单用两个现建的非种子 Worker：一个设了
  // 姓名、一个没有姓名，各记一笔 Additional Bonus 的应付（BONUS →
  // PAYABLE，additional-bonus.ts 的同款记账），都没有银行账户。收尾时
  // 记反向分录把应付冲回 0、清掉写入的姓名：两个 Worker 不再出现在缺账户
  // 名单里，后面用例看到的打款页、对账页不变。
  test("Payout 页名字：缺银行账户名单、执行人、抽屉按 displayName → 种子预置名 → 用户 id 显示，没有 Unknown user 和手机号（#1396）", async () => {
    const page = operatorPage!;
    // operator-1（finance，#374 用例末已登录）。
    const namedPhone = "+64210000991";
    const unnamedPhone = "+64210000992";
    const named = await repo.createUser({ phone: namedPhone, role: "worker" });
    const unnamed = await repo.createUser({ phone: unnamedPhone, role: "worker" });
    await repo.updateUserDisplayName(named.id, "Aroha Ngata");
    const bonusIds = [named.id, unnamed.id];
    // 名单是全库的（#3973），只取这两个 Worker 的条目核对：缺账户名单按
    // workerId 排序（splitPayoutPlan 沿用 planPayout 的 localeCompare 顺序），
    // 有姓名的显示姓名，没有姓名的非种子账号显示它的 id。
    const expectedMissing = [...bonusIds]
      .sort((a, b) => a.localeCompare(b))
      .map((id) => (id === named.id ? "Aroha Ngata" : unnamed.id));
    for (const workerId of bonusIds) {
      await repo.appendLedgerEntry({
        at: new Date(),
        from: "BONUS",
        to: `PAYABLE:${workerId}`,
        amount: 500,
        memo: "Additional Bonus for payout names (e2e fixture #1396)",
      });
    }
    try {
      await page.goto("/operator/payouts");
      const missing = page
        .getByRole("alert")
        .filter({ hasText: "Missing bank account" });
      await expect(missing).toHaveCount(1);
      await expect
        .poll(() => missingAccountItemsFor(missing, expectedMissing))
        .toEqual(expectedMissing);

      // 历史行执行人：operator-1 没有姓名，走种子预置名。历史是全库的，
      // 不取第一行，按本用例的批次（#376 建的那一批）的链接定位。
      const historySection = page.locator("section", {
        has: page.getByRole("heading", { name: "Payout history" }),
      });
      const historyRow = historySection
        .locator("tbody tr")
        .filter({
          has: page.locator(`a[href="/operator/payouts/${payoutBatchId}"]`),
        });
      await expect(historyRow).toHaveCount(1);
      await expect(historyRow.getByRole("cell").nth(1)).toHaveText("Operator 1");

      // 整页（含抽屉）没有「Unknown user」，也没有两个新号码的任何片段
      //（国际写法前缀、本地写法、号码尾段）。先确认名单已渲染再做否定断言。
      const main = page.getByRole("main");
      await expect(main.getByText("Unknown user")).toHaveCount(0);
      const mainText = await main.innerText();
      for (const fragment of ["+6421", "021 000", "0000991", "0000992"]) {
        expect(mainText).not.toContain(fragment);
      }

      // 给 worker-1 与 operator-1 写姓名后刷新：执行人与抽屉的 Worker 列
      // 改显示姓名，不再是预置名。
      await repo.updateUserDisplayName("worker-1", "Hemi Jones");
      await repo.updateUserDisplayName("operator-1", "Mere Finance");
      await page.reload();
      await expect(historyRow.getByRole("cell").nth(1)).toHaveText("Mere Finance");
      await historyRow.click();
      const drawer = page.getByRole("dialog");
      await expect(drawer).toBeVisible();
      const drawerRows = drawer.locator("tbody tr");
      await expect(drawerRows).toHaveCount(1);
      await expect(drawerRows.first().getByRole("cell").first()).toHaveText(
        "Hemi Jones",
      );
      await expect(drawer.getByText("Worker 1")).toHaveCount(0);
      await expect(page.getByText("Unknown user")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(drawer).toBeHidden();
    } finally {
      await repo.updateUserDisplayName("worker-1", null);
      await repo.updateUserDisplayName("operator-1", null);
      for (const workerId of bonusIds) {
        await repo.appendLedgerEntry({
          at: new Date(),
          from: `PAYABLE:${workerId}`,
          to: "BONUS",
          amount: 500,
          memo: "Reverse Additional Bonus fixture (e2e #1396)",
        });
      }
    }

    // 冲回之后两个 Worker 不再有应付：从「缺银行账户」名单里消失（后面的
    // 用例照旧）。名单是全库的，别的 spec 留下的条目还在，不断言整块消失；
    // 同一条断言在 try 里等于这两个 Worker、冲回后为空，不是空过的否定断言。
    await page.goto("/operator/payouts");
    const missing = page
      .getByRole("alert")
      .filter({ hasText: "Missing bank account" });
    await expect
      .poll(() => missingAccountItemsFor(missing, expectedMissing))
      .toEqual([]);
    await expect(
      page.getByRole("button", { name: "Run payout" }),
    ).toBeDisabled();
  });

  // 免责退出（#1065，#403 拆 2/2 的支线、#963 起 Job 同事务转
  // cancelled）：Worker 在最后一个 Variation 被拒后退出。两侧详情页都
  // 按「已取消」显示，Requester 侧的取消金额卡三项与账本一致——
  // 退回 NZ$80.00（价格 − Call-out Fee）、Call-out Fee NZ$40.00（窗口内
  // 带定位 Check-in 才有，callOutFeeFor）、Service Fee NZ$6.00 不退
  // （ADR 0004）；被拒的 Variation 不记账，金额和
  // requester.jobs.$jobId.test.ts 的 loader 用例同一组数。页面上也不
  // 给 Worker 的联系方式。
  test("免责退出后：两侧详情页按已取消显示，取消金额卡与账本一致（#1065）", async ({
    browser,
  }) => {
    const page = requesterPage!;
    const job = await publishE2eJobWithOpenWindow(
      "requester-1",
      "E2E disclaimer withdrawal job",
    );
    // 抢单用现建的 Worker（理由同上面的 Grab 后取消用例）：withdrawn
    // Assignment 会进 Worker 的「已完成」列表，不共用 worker-1。
    const grabber = await repo.createUser({
      phone: "+64210000096",
      role: "worker",
    });
    const assignment = await grab(grabber.id, job.id);
    // Call-out Fee 只给「签到时刻在 Time Window 内 + 带定位」的签到
    // （callOutFeeFor；checkIn 本身不校验窗口）。窗口开在 3 秒后，
    // 等真实墙钟越过 start 再签到，不靠固定延时。
    await expect
      .poll(() => Date.now())
      .toBeGreaterThan(job.timeWindow.start.getTime());
    await checkIn(grabber.id, assignment.id, {
      lat: -36.9151,
      lng: 174.8549,
      accuracyM: 25,
      capturedAt: new Date(),
    });
    const proposed = await proposeVariation(grabber.id, assignment.id, {
      amount: 2500,
      note: "Extra stairs",
    });
    await rejectVariation("requester-1", proposed.id);
    await withdrawAfterRejectedVariation(grabber.id, assignment.id);

    // Requester 详情页：徽章 Cancelled（不是 Withdrawn / Worker
    // assigned），取消金额卡三项与账本一致。
    await expectJobStatus(page, job.id, "Cancelled");
    const cancelAmountsCard = page
      .getByText("Amounts after cancelling", { exact: true })
      .locator("..");
    await expect(cancelAmountsCard).toBeVisible();
    // 网关退款还没派发：应退金额显示处理中行（#1876）。
    await expect(cancelAmountsCard).toContainText("Job price refund processing");
    await expect(cancelAmountsCard).not.toContainText("Job price refunded");
    await expect(cancelAmountsCard).toContainText("NZ$80.00");
    await expect(cancelAmountsCard).toContainText(
      "Call-out Fee (paid to worker)",
    );
    await expect(cancelAmountsCard).toContainText("NZ$40.00");
    await expect(cancelAmountsCard).toContainText("Service Fee (not refunded)");
    await expect(cancelAmountsCard).toContainText("NZ$6.00");
    // 已取消的单不渲染 PriceBreakdown（#894）。
    await expect(page.getByText("Total due")).toHaveCount(0);
    // 不给 Worker 的联系方式：整页没有任何电话号码。
    await expect(page.getByText("+64")).toHaveCount(0);
    // 列表页这一行也按 Cancelled 显示（不再是 Withdrawn）。
    await page.goto("/requester/jobs");
    const row = page.getByRole("row", { name: /E2E disclaimer withdrawal job/ });
    await expect(row).toBeVisible();
    await expect(row.getByText("Cancelled", { exact: true })).toBeVisible();
    await expect(row.getByText("Withdrawn", { exact: true })).toHaveCount(0);

    // Worker 侧：新开 context 登录抢单的 Worker（写法同上面的非成员
    // 404 用例；新号码不撞 60 秒发码限频）。详情页徽章 Cancelled，
    // 地址只有 suburb + city，看不到完整街道地址（#577）。
    const workerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const withdrawnWorkerPage = await workerContext.newPage();
    try {
      await login(withdrawnWorkerPage, "+64210000096", "/");
      await withdrawnWorkerPage.goto(`/worker/jobs/${job.id}`);
      // Worker 详情页的徽章在顶部「到手金额 + 状态」块里（外壳 h1 是
      // 「Jobs」，单子标题是 h2），不能照 Requester 侧用 h1 定位；多个
      // 「Cancelled」命中时 strict 模式会让断言失败，不会空过。
      await expect(
        withdrawnWorkerPage.getByText("Cancelled", { exact: true }),
      ).toBeVisible();
      await expect(
        withdrawnWorkerPage.getByText("Mount Wellington, Auckland"),
      ).toBeVisible();
      await expect(
        withdrawnWorkerPage.getByText("1 Smoke Test Lane"),
      ).toHaveCount(0);
      await expect(withdrawnWorkerPage.getByText("+64")).toHaveCount(0);
    } finally {
      await workerContext.close();
    }
  });

  // #1169（票面 Browser check）：Operator 主体与评分字典的 zh-CN 术语
  // 统一。operator-1（finance，#376 用例末已登录，发码 60 秒限频不再
  // 登录）切 zh-CN：payouts 统计卡「待打款工人」、历史表头「工人数」，
  // 页面上不再有单独的「Worker」字典文案；tiers 页描述是含「工人 Tier」
  // 的新句子（不再有「档位」）；侧栏 aria-label 是「运营主导航」。放在
  // #376 之后：历史里有行、表头可见，待打款已清零。看完切回 en，不把
  // 语言偏好漏给后面的 #814 用例。
  test("Operator 页 zh-CN：字典不再混英文术语，「档位」改回 Tier（#1169）", async () => {
    const page = operatorPage!;
    await switchLang(page, "zh-CN", "/operator/payouts");

    const cards = page.locator("div.grid > div");
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(1)).toContainText("待打款工人");

    const historySection = page.locator("section", {
      has: page.getByRole("heading", { name: "打款历史" }),
    });
    await expect(
      historySection.getByRole("columnheader", { name: "工人数" }),
    ).toBeVisible();
    // 旧文案「待打款 Worker」「Worker 数」不再出现（种子账号显示名
    // Worker 1 是用户内容，不整页搜 Worker）。
    await expect(page.getByText("待打款 Worker")).toHaveCount(0);
    await expect(page.getByText("Worker 数")).toHaveCount(0);

    await page.goto("/operator/tiers");
    // 正面断言整句新描述：档位改回 Tier 后旧句子不会再现。
    await expect(
      page.getByText("设置四个工人 Tier 各自的晋升条件与并发接单上限。"),
    ).toBeVisible();
    await expect(page.getByText("档位")).toHaveCount(0);

    await expect(
      page.getByRole("navigation", { name: "运营主导航" }),
    ).toBeVisible();

    await switchLang(page, "en", "/operator/tiers");
  });

  // #814（票面 Browser check）：payouts 页 390 窄屏。operator-1（finance）
  // 在 #376 用例末已登录（发码 60 秒限频，不再登录），历史里已有 #376 造的
  // payout 行。断言与 #813 用例的 tiers 相同：main 与 root 外包层都不横向
  // 溢出，页面本身不出横向滚动；历史表格在 DataTable 的 overflow-auto
  // 容器里自己横滚。统计卡 grid 在 390 下单列堆叠，不参与横向溢出。
  test("Payout 页窄屏：内容占满屏宽，历史表格在容器内横滚（#814）", async () => {
    const page = operatorPage!;
    const original = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await page.goto("/operator/payouts");
      // 历史表有行（#376 造的 payout），页面确实在测有数据的布局。
      const historySection = page.locator("section", {
        has: page.getByRole("heading", { name: "Payout history" }),
      });
      await expect(historySection.locator("tbody tr").first()).toBeVisible();

      const overflowOf = (locator: Locator) =>
        locator.evaluate((el) => el.scrollWidth - el.clientWidth);
      await expect
        .poll(() => overflowOf(page.locator("main")))
        .toBeLessThanOrEqual(0);
      const rootWrap = page.locator("body > div.flex.min-h-0");
      await expect.poll(() => overflowOf(rootWrap)).toBeLessThanOrEqual(0);
      // 历史表格（较宽的金额 / 状态列）在容器内横滚。限定在历史区块内：
      // 确认弹窗（#3329 起带工人明细 DataTable）在 DOM 里排在前面。
      const tableWrap = historySection
        .locator("div.overflow-auto.rounded-control.border.border-border")
        .first();
      await expect.poll(() => overflowOf(tableWrap)).toBeGreaterThan(0);
    } finally {
      // 用完改回原视口，免得影响后面的用例（写法同 #813 用例）。
      if (original) {
        await page.setViewportSize(original);
      }
    }
  });

  // #2192：finance Operator 请求抢单列表 SSE 接口也是 403（页面与 .data）。
  // 放在 #374 之后：operatorPage 此刻登录的是 operator-1（finance）。
  test("抢单列表 SSE 接口：finance Operator 页面与 .data 都是 403（#2192）", async () => {
    const page = operatorPage!;
    const payouts = await page.goto("/operator/payouts");
    // 单跑（-g 过滤）时前面用例的登录被跳过：未登录（落在 /login）或此刻
    // 是 general（财务页 403）才补登录 operator-1。
    if (page.url().includes("/login") || payouts?.status() === 403) {
      await login(page, "+64210000004", "/operator/payouts");
    }
    // 确认此刻是 finance 档（财务页标题可见才是 finance）。
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "Payouts & reconciliation",
        exact: true,
      }),
    ).toBeVisible();
    expect((await probeJobListEvents(page)).map((r) => r.status)).toEqual([
      403, 403,
    ]);
  });

  // #2871（UAT 第四轮 Q5，票面 Browser check）：Bonus 候选名单页。放在
  // #2192 之后：operatorPage 此刻登录的是 operator-1（finance）。现建一个
  // Worker（专用号，不登录）在当月完成 1 单 Acceptance，名单里断言它这一行；
  // 主链路此前别的 Worker 也可能入选，所以页头合计按各行之和断言、CSV
  // 按页面上的每一行逐行比对。general Operator 用现建的专用号在独立
  // context 里登录（不复用 operator-2，避开 60 秒发码限频，也不动
  // operatorPage 的 finance 会话）。权限脏值、Worker / Requester 403、
  // 非法月份的恶意输入类别由 app/routes/operator.bonus-candidates.test.ts 覆盖。
  test("Bonus 候选名单：打款页链接进入，默认上月、13 个选项，当月名单与合计一致，CSV 与页面一致，general 403（#2871）", async ({
    browser,
  }) => {
    const page = operatorPage!;
    const bonusWorker = await repo.createUser({
      phone: BONUS_WORKER_PHONE,
      role: "worker",
      displayName: "E2E Bonus Worker",
    });
    await repo.createUser({
      phone: BONUS_GENERAL_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    const job = await publishE2eJob("requester-1", "E2E bonus candidate job");
    const assignment = await grabAndCheckIn(bonusWorker.id, job.id);
    await submitEvidence(bonusWorker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    // 该单在账本 FEE 账户的净入账（名单的 Service Fee 口径，#2818）。
    let feeCents = 0;
    for (const entry of await repo.listLedgerEntries()) {
      if (entry.jobId !== job.id) continue;
      if (entry.to === "FEE") feeCents += entry.amount;
      if (entry.from === "FEE") feeCents -= entry.amount;
    }
    const nzd = (cents: number) =>
      `NZ$${(cents / 100).toLocaleString("en-NZ", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`;

    const payouts = await page.goto("/operator/payouts");
    // 单跑（-g 过滤）时前面用例的登录被跳过：补登录 operator-1。
    if (page.url().includes("/login") || payouts?.status() === 403) {
      await login(page, "+64210000004", "/operator/payouts");
    }
    // 打款页页头的入口链接（验收标准 3）：按元素断言后点击进入。
    const entry = page
      .getByRole("main")
      .getByRole("link", { name: "Bonus candidates", exact: true });
    await expect(entry).toHaveAttribute("href", "/operator/bonus-candidates");
    await entry.click();
    await expect(page).toHaveURL(/\/operator\/bonus-candidates$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Bonus candidates" }),
    ).toBeVisible();

    // 月份下拉：默认 NZ 上一个自然月，选项是当月与往前 12 个月。
    const now = new Date();
    const monthSelect = page.getByLabel("Month");
    await expect(monthSelect).toHaveValue(defaultBonusMonth(now));
    await expect(monthSelect.locator("option")).toHaveText(
      bonusMonthOptions(now),
    );
    // 月份非法时回落到默认月份（页面不 400）。
    const invalid = await page.goto("/operator/bonus-candidates?month=2099-01");
    expect(invalid?.status()).toBe(200);
    await expect(monthSelect).toHaveValue(defaultBonusMonth(now));

    // 选当月并提交：新建 Worker 这一行完成 1 单，金额等于该单。
    const current = bonusMonthOptions(now)[0]!;
    await monthSelect.selectOption(current);
    await page.getByRole("button", { name: "View", exact: true }).click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/bonus-candidates\\?month=${current}$`),
    );
    const table = page.getByRole("main").locator("table");
    await expect(table.locator("thead th")).toHaveText([
      "Worker",
      "Tier",
      "Reliability",
      "Completed assignments",
      "Job price total",
      "Service Fee total (bonus pool reference)",
      "Actions",
    ]);
    const bonusRow = table.locator("tbody tr").filter({
      has: page.getByRole("cell", { name: "E2E Bonus Worker", exact: true }),
    });
    await expect(bonusRow.getByRole("cell")).toHaveText([
      "E2E Bonus Worker",
      "Newcomer",
      /^\d+$/,
      "1",
      nzd(job.price),
      nzd(feeCents),
      "Grant Bonus",
    ]);

    // 页头合计与各行之和一致。
    const rowCells = await table
      .locator("tbody tr")
      .evaluateAll((rows) =>
        rows.map((row) =>
          [...row.querySelectorAll("td")].map((td) => td.textContent ?? ""),
        ),
      );
    const centsOf = (text: string) =>
      Math.round(Number(text.replace(/[^\d.]/g, "")) * 100);
    const statValue = (label: string) =>
      page
        .getByRole("main")
        .locator("p")
        .filter({ hasText: label })
        .locator("xpath=following-sibling::p[1]");
    const sumCompleted = rowCells.reduce((s, r) => s + Number(r[3]), 0);
    const sumPrice = rowCells.reduce((s, r) => s + centsOf(r[4]!), 0);
    const sumFee = rowCells.reduce((s, r) => s + centsOf(r[5]!), 0);
    await expect(statValue("Workers on the list")).toHaveText(
      String(rowCells.length),
    );
    await expect(statValue("Completed assignments")).toHaveText(
      String(sumCompleted),
    );
    await expect(statValue("Job price total")).toHaveText(nzd(sumPrice));
    await expect(statValue("Service Fee total")).toHaveText(nzd(sumFee));

    // 「导出 CSV」：点击下载，文件表头 7 列，各行与页面一致，末行 Total；
    // 不含手机号。
    const exportLink = page.getByRole("link", { name: "Export CSV" });
    await expect(exportLink).toHaveAttribute(
      "href",
      `/operator/bonus-candidates/csv?month=${current}`,
    );
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      exportLink.click(),
    ]);
    expect(download.suggestedFilename()).toBe(
      `bonus-candidates-${current}.csv`,
    );
    const csv = await readFile((await download.path())!, "utf8");
    const amount = (cents: number) => (cents / 100).toFixed(2);
    expect(csv.startsWith("﻿")).toBe(true);
    expect(csv.slice(1).split("\r\n")).toEqual([
      "Month,Worker,Tier,Reliability,Completed assignments,Job price total,Service Fee total",
      ...rowCells.map((r) =>
        [
          current,
          r[0],
          r[1],
          r[2],
          r[3],
          amount(centsOf(r[4]!)),
          amount(centsOf(r[5]!)),
        ].join(","),
      ),
      `Total,,,,${sumCompleted},${amount(sumPrice)},${amount(sumFee)}`,
      "",
    ]);
    expect(csv).not.toContain("+6421");
    // 非法月份 400。
    const badCsv = await page.request.get(
      "/operator/bonus-candidates/csv?month=2099-01",
    );
    expect(badCsv.status()).toBe(400);

    // general Operator：页面、.data 与 CSV 都是 403。
    const generalContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const generalPage = await generalContext.newPage();
      await login(generalPage, BONUS_GENERAL_OPERATOR_PHONE, "/operator/jobs");
      const forbidden = await generalPage.goto("/operator/bonus-candidates");
      expect(forbidden?.status()).toBe(403);
      await expect(
        generalPage.getByRole("heading", {
          name: "You don't have access to this page",
        }),
      ).toBeVisible();
      for (const path of [
        "/operator/bonus-candidates.data",
        `/operator/bonus-candidates/csv?month=${current}`,
      ]) {
        expect((await generalPage.request.get(path)).status(), path).toBe(403);
      }
    } finally {
      await generalContext.close();
    }
  });

  // #497（Credential 6/11，票面 Browser check）：Operator 审核队列。
  // #374 起本 context 登录的是 operator-1（finance）——先断言 finance 也能
  // 打开审核页（两档都放行，#14 决定 5、ADR 0006），再由夹具造一条
  // worker-1 的 electrician（持牌电工）pending 申请，换 operator-2
  // （general）走完整审核：到期日填 NZ 今天被挡 400 且记录不动，改一年后
  // 通过、行退出队列。留下的 verified 记录只影响 certified 档（还差 50 单，
  // #489 的 Tier 卡断言不受影响）；worker_credentials 每轮开跑前会被
  // TRUNCATE，不残留。
  test("Operator 审核 Credential：finance 可开页，审核通过后申请退出队列（#497）", async () => {
    const page = operatorPage!;
    // operator-1（finance，#376 用例末已登录）：页面 200、空队列提示。
    const response = await page.goto("/operator/credentials");
    expect(response?.status()).toBe(200);
    await expect(
      page.getByRole("heading", { level: 1, name: "Credential review" }),
    ).toBeVisible();
    await expect(page.getByText("No pending applications.")).toBeVisible();
    // #760：侧栏「资质审核」入口在审核页处于选中（aria-current）。
    await expect(
      page
        .getByRole("navigation", { name: "Operator main navigation" })
        .getByRole("link", { name: "Credential review" }),
    ).toHaveAttribute("aria-current", "page");

    // 夹具造一条 pending 申请（真实仓库 + 同一个 S3 桩里的证件照片）。
    const licenceNumber = `E2E-EL-${Date.now().toString(36)}`;
    await submitE2eCredential("worker-1", "electrician", licenceNumber);

    // operator-2（general）：队列里出现这行申请（Worker、类型、执照号、
    // 提交时间、照片），页面头部有到类型页的链接。
    await login(page, "+64210000005", "/operator/credentials");
    // #760：general 档侧栏同样有「资质审核」入口且处于选中。
    await expect(
      page
        .getByRole("navigation", { name: "Operator main navigation" })
        .getByRole("link", { name: "Credential review" }),
    ).toHaveAttribute("aria-current", "page");
    await expect(
      page.getByRole("heading", { level: 2, name: "Licensed Electrician" }),
    ).toBeVisible();
    await expect(page.getByText("Worker 1", { exact: true })).toBeVisible();
    await expect(page.getByText(licenceNumber)).toBeVisible();
    const typesLink = page.getByRole("link", { name: "Credential types" });
    await expect(typesLink).toHaveAttribute(
      "href",
      "/operator/credential-types",
    );
    // 证件照片经 /photos/:ref 的 Operator 分支（#496）真的取回来（不是
    // 撕图占位）：naturalWidth > 0。
    const photo = page.getByRole("img", {
      name: "Worker 1 · Licensed Electrician",
    });
    await expect(photo).toBeVisible();
    await expect(photo).toHaveAttribute("src", /^\/photos\/[0-9a-f-]{36}$/);
    // <img> 有 CSS 尺寸，解码前就「可见」；evaluate 不重试，慢机上撞在
    // 解码前就假失败（#3489）。照上面 expectPhotosLoaded 的写法轮询。
    await expect
      .poll(() =>
        photo.evaluate((el) => (el as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);

    // 到期日填 NZ 今天：行内报错、申请仍在队列（记录不变）。
    const todayNz = localDayKey(new Date());
    const expiry = page.getByLabel("Expiry date");
    await expiry.fill(todayNz);
    await page.getByRole("button", { name: "Approve" }).click();
    await expect(
      page.getByText("Enter a future date in YYYY-MM-DD format."),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 2, name: "Licensed Electrician" }),
    ).toBeVisible();

    // 改成一年后（2 月 29 日的次年不存在时退到 3 月 1 日）：通过、行退出
    // 队列、空队列提示；库里 verified、到期时间是次日 NZ 00:00 的 UTC、
    // 审核人是登录的 operator-2。
    const [y, m, d] = todayNz.split("-").map(Number);
    const nextYearNz =
      m === 2 && d === 29 ? `${y + 1}-03-01` : `${y + 1}-${todayNz.slice(5)}`;
    await expiry.fill(nextYearNz);
    await page.getByRole("button", { name: "Approve" }).click();
    await expect(page.getByText("No pending applications.")).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 2, name: "Licensed Electrician" }),
    ).toHaveCount(0);
    const [reviewed] = await repo.listWorkerCredentials("worker-1");
    expect(reviewed.status).toBe("verified");
    expect(reviewed.reviewedBy).toBe("operator-2");
    // 到期日 = 所填日期次日 NZ 00:00 的 UTC：次日按 UTC 正午加一天取日期
    // 串（避开任何时区的日界），再经 nzLocalToUtc 折回。
    const nextDay = new Date(
      Date.parse(`${nextYearNz}T12:00:00Z`) + 24 * 60 * 60 * 1000,
    );
    expect(reviewed.expiresAt?.toISOString()).toBe(
      nzLocalToUtc(nextDay.toISOString().slice(0, 10), "00:00")?.toISOString(),
    );
  });

  // #1689（票面 Browser check 的沉淀）：审核页 Worker 名改用共用 helper，
  // 按 displayName → 种子预置名 → 用户 id 取，不再显示「Unknown user」，
  // 也不下发手机号。现建两个非种子 Worker（一个设了姓名、一个没有），各造
  // 一条 pending 申请（类型不同，按提交时间先后排）。接 #497 的用例：队列
  // 此刻为空，本 context 登录的是 operator-2（general，两档都能开审核页）；
  // 单跑时落在 /login 才补登录。收尾把两条申请驳回，队列恢复为空，后面的
  // 用例不受影响。
  test("Operator 审核 Credential：Worker 名按 displayName → 用户 id 显示，没有 Unknown user 和手机号（#1689）", async () => {
    const page = operatorPage!;
    const named = await repo.createUser({ phone: "+64210000981", role: "worker" });
    const unnamed = await repo.createUser({ phone: "+64210000982", role: "worker" });
    await repo.updateUserDisplayName(named.id, "Aroha Ngata");
    const suffix = Date.now().toString(36);
    const namedCredential = await submitE2eCredential(
      named.id,
      "electrician",
      `E2E-NAMED-${suffix}`,
    );
    const unnamedCredential = await submitE2eCredential(
      unnamed.id,
      "plumber",
      `E2E-UNNAMED-${suffix}`,
    );
    try {
      await page.goto("/operator/credentials");
      if (new URL(page.url()).pathname === "/login") {
        await login(page, "+64210000005", "/operator/credentials");
      }
      // 每条申请一个 <dl>（Worker / Credential / Licence no. 三组 dt+dd）：
      // 按「Credential」的 <dd> 找到这条申请，再取「Worker」那组的 <dd>
      //（按元素定位，不在整页文本里搜字）。
      const workerOf = (typeName: string) =>
        page
          .locator("dl")
          .filter({ has: page.locator("dd", { hasText: new RegExp(`^${typeName}$`) }) })
          .locator("div")
          .filter({ has: page.locator("dt", { hasText: /^Worker$/ }) })
          .locator("dd");
      await expect(workerOf("Licensed Electrician")).toHaveText("Aroha Ngata");
      await expect(workerOf("Licensed Plumber")).toHaveText(unnamed.id);

      const main = page.getByRole("main");
      await expect(main.getByText("Unknown user")).toHaveCount(0);
      const mainText = await main.innerText();
      for (const fragment of ["+6421", "021 000", "0000981", "0000982"]) {
        expect(mainText).not.toContain(fragment);
      }
    } finally {
      for (const credential of [namedCredential, unnamedCredential]) {
        await repo.reviewCredential(credential.id, {
          status: "rejected",
          reason: "照片模糊，请重拍证件页",
          reviewedBy: "operator-2",
          reviewedAt: new Date(),
        });
      }
    }
    await page.reload();
    await expect(page.getByText("No pending applications.")).toBeVisible();
  });

  // #1782（#1534 拆 5/9，浏览器验收沉淀）：Operator 在审核页通过 / 驳回
  // worker-1 的 Credential 后，库里各写一条 credentialReviewed 站内通知，
  // 只带 credentialId 与 verified；对已审核的记录再 POST（not-pending 409）
  // 不再多写。worker-1 的通知页最上面两条是驳回、通过的文案，点开跳到
  // /worker/credentials。夹具申请先后各造一条（先审完第一条再造第二条，
  // 避免同一毫秒撞 id）。收尾删掉这两条申请和本用例及 #497 审核留下的
  // credentialReviewed 通知，后面的 worker-1 用例不受影响。
  test("Operator 通过 / 驳回 Credential 后 worker-1 收到站内通知，点开跳到 /worker/credentials（#1782）", async () => {
    const operator = operatorPage!;
    const worker = workerPage!;
    const suffix = Date.now().toString(36);
    const created: string[] = [];
    const reviewedRows = async (credentialId: string) =>
      (
        await pool.query<{ user_id: string; params: Record<string, unknown> }>(
          `select user_id, params from notifications
           where kind = 'credentialReviewed' and params->>'credentialId' = $1`,
          [credentialId],
        )
      ).rows;
    try {
      const approved = await submitE2eCredential(
        "worker-1",
        "police-vetting",
        `E2E-PV-${suffix}`,
      );
      created.push(approved.id);
      await operator.goto("/operator/credentials");
      if (new URL(operator.url()).pathname === "/login") {
        await login(operator, "+64210000005", "/operator/credentials");
      }
      await expect(
        operator.getByRole("heading", { level: 2, name: "Police Vetting" }),
      ).toBeVisible();
      const [y, m, d] = localDayKey(new Date()).split("-").map(Number);
      const nextYear =
        m === 2 && d === 29
          ? `${y + 1}-03-01`
          : `${y + 1}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      await operator.getByLabel("Expiry date").fill(nextYear);
      await operator.getByRole("button", { name: "Approve" }).click();
      await expect(operator.getByText("No pending applications.")).toBeVisible();
      expect(await reviewedRows(approved.id)).toEqual([
        {
          user_id: "worker-1",
          params: { credentialId: approved.id, verified: true },
        },
      ]);

      const rejected = await submitE2eCredential(
        "worker-1",
        "public-liability",
        `E2E-PL-${suffix}`,
      );
      created.push(rejected.id);
      await operator.reload();
      await expect(
        operator.getByRole("heading", { level: 2, name: "Public Liability Insurance" }),
      ).toBeVisible();
      // #2799（UAT R4 G3）+ #2800：驳回必须带理由。页面理由框不填直接点
      // 「Reject」回 400，该行显示理由字段错误，记录仍是 pending、不写
      // 通知；空白理由同样 400。
      const rejectResponse = operator.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/operator/credentials"),
      );
      await operator.getByRole("button", { name: "Reject" }).click();
      expect((await rejectResponse).status()).toBe(400);
      await expect(
        operator.getByRole("heading", { level: 2, name: "Public Liability Insurance" }),
      ).toBeVisible();
      await expect(
        operator.getByText("Enter a reason for rejection."),
      ).toBeVisible();
      const blankStatus = await operator.evaluate(
        (id) =>
          fetch("/operator/credentials", {
            method: "POST",
            body: new URLSearchParams({ id, intent: "reject", reason: "   " }),
          }).then((r) => r.status),
        rejected.id,
      );
      expect(blankStatus).toBe(400);
      const pendingRow = await pool.query<{ status: string; reject_reason: string | null }>(
        "select status, reject_reason from worker_credentials where id = $1",
        [rejected.id],
      );
      expect(pendingRow.rows).toEqual([{ status: "pending", reject_reason: null }]);
      expect(await reviewedRows(rejected.id)).toEqual([]);

      // 在页面理由框填理由（前后有空白）再驳回：按 trim 后的原文落库，
      // 记录退出队列。`<Form>` 提交走 single-fetch 的 .data POST，成功
      // redirect 的 HTTP 状态是 202（302 只在原生整页导航可见）。
      await operator
        .getByLabel("Reason for rejection")
        .fill("  照片模糊，请重拍证件页  ");
      const rejectWithReason = operator.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/operator/credentials"),
      );
      await operator.getByRole("button", { name: "Reject" }).click();
      expect((await rejectWithReason).status()).toBe(202);
      const rejectedRow = await pool.query<{ status: string; reject_reason: string | null }>(
        "select status, reject_reason from worker_credentials where id = $1",
        [rejected.id],
      );
      expect(rejectedRow.rows).toEqual([
        { status: "rejected", reject_reason: "照片模糊，请重拍证件页" },
      ]);
      await expect(operator.getByText("No pending applications.")).toBeVisible();
      expect(await reviewedRows(rejected.id)).toEqual([
        {
          user_id: "worker-1",
          params: { credentialId: rejected.id, verified: false },
        },
      ]);

      // 已审核的记录再驳回一次：not-pending 409，通知不多写。
      const status = await operator.evaluate(
        (id) =>
          fetch("/operator/credentials", {
            method: "POST",
            body: new URLSearchParams({ id, intent: "reject", reason: "再驳回一次" }),
          }).then((r) => r.status),
        approved.id,
      );
      expect(status).toBe(409);
      expect(await reviewedRows(approved.id)).toHaveLength(1);

      // worker-1：通知页最新两条依次是驳回、通过；点开跳到 credentials 页。
      // 驳回文案带审核时填写的理由（#3034 1/2，按 trim 后的原文插值）。
      await worker.goto("/worker/notifications");
      if (new URL(worker.url()).pathname === "/login") {
        await login(worker, "+64210000002", "/worker/notifications");
      }
      const items = worker.locator("ul li");
      await expect(items.nth(0)).toContainText(
        "Your Credential was rejected: 照片模糊，请重拍证件页. Please update it and resubmit.",
      );
      await expect(items.nth(1)).toContainText("Your Credential has been verified.");
      await items.nth(1).getByRole("button").click();
      await expect(worker).toHaveURL(new RegExp(`/worker/credentials#cred-${approved.id}$`));
      await expect(
        worker.getByRole("region", { name: "Police Vetting" }).getByText("Verified"),
      ).toBeVisible();
      await worker.goto("/worker/notifications");
      await worker.locator("ul li").nth(0).getByRole("button").click();
      await expect(worker).toHaveURL(new RegExp(`/worker/credentials#cred-${rejected.id}$`));
      await expect(
        worker
          .getByRole("region", { name: "Public Liability Insurance" })
          .getByText("Rejected"),
      ).toBeVisible();

      // #3678（#3648 拆 4）：插进通知的理由不改原文句末标点。Operator 在
      // 页面上用自带 "." 的英文理由驳回一条 Gas Fitter 申请，worker-1 切到
      // zh-CN 看通知：理由原样保留 "."，后面不补「。」，也不把 "." 换成
      // 「。」；上一条中文理由末尾没有标点，照旧补模板的「。」。e2e 的翻
      // 译上游一律 503，没有译文、插原文。看完切回 en，不影响后面的用例。
      const gasReason = "Gas fitting licence has expired.";
      const gas = await submitE2eCredential(
        "worker-1",
        "gasfitter",
        `E2E-GF-${suffix}`,
      );
      created.push(gas.id);
      await operator.reload();
      await expect(
        operator.getByRole("heading", { level: 2, name: "Licensed Gasfitter" }),
      ).toBeVisible();
      await operator.getByLabel("Reason for rejection").fill(gasReason);
      const rejectGas = operator.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/operator/credentials"),
      );
      await operator.getByRole("button", { name: "Reject" }).click();
      expect((await rejectGas).status()).toBe(202);
      await expect(operator.getByText("No pending applications.")).toBeVisible();

      await worker.goto("/worker/notifications");
      await switchLang(worker, "zh-CN", "/worker/notifications");
      try {
        const zhItems = worker.locator("ul li");
        await expect(zhItems.nth(0).getByRole("button")).toContainText(
          `你的 Credential 已被驳回，理由：${gasReason}请更新后重新提交。`,
        );
        await expect(zhItems.nth(1).getByRole("button")).toContainText(
          "你的 Credential 已被驳回，理由：照片模糊，请重拍证件页。请更新后重新提交。",
        );
        await expect(worker.getByText(/expired\.。|expired。/)).toHaveCount(0);
      } finally {
        await switchLang(worker, "en", "/worker/notifications");
      }
      await expect(worker.locator("ul li").nth(0).getByRole("button")).toContainText(
        `Your Credential was rejected: ${gasReason} Please update it and resubmit.`,
      );
    } finally {
      await pool.query(
        `delete from notifications where user_id = 'worker-1' and kind = 'credentialReviewed'`,
      );
      await pool.query(`delete from worker_credentials where id = any($1)`, [created]);
    }
  });

  // #385（导航「我的」入口与顶栏标题）：/worker/jobs 顶栏标题是 Jobs、
  // 底部导航「我的」是链接；点进去后 URL、顶栏标题与当前项都切到「我的」。
  test("Worker 外壳导航：「我的」链接到 /worker/me，顶栏标题随页面切换（#385）", async () => {
    const page = workerPage!;
    await page.goto("/worker/jobs");

    // 顶栏 h1 限定在 header 里：/worker/me 上外壳与页面 PageHeader 各有
    // 一个同名 h1（#385 Watch out），不限定会触发 strict mode 报错。
    await expect(page.locator("header h1")).toHaveText("Jobs");
    const me = page
      .locator('nav[aria-label="Worker main navigation"]')
      .getByRole("link", { name: "Me", exact: true });
    await expect(me).toHaveAttribute("href", "/worker/me");

    await me.click();
    await expect(page).toHaveURL(/\/worker\/me$/);
    await expect(page.locator("header h1")).toHaveText("My settings");
    await expect(me).toHaveAttribute("aria-current", "page");
    const jobs = page
      .locator('nav[aria-label="Worker main navigation"]')
      .getByRole("link", { name: "Jobs", exact: true });
    await expect(jobs).not.toHaveAttribute("aria-current", "page");
    // 设置页本体渲染出来（资料表单可见）。
    await expect(page.getByLabel("Home suburb")).toBeVisible();
  });

  // 外壳导航 1/3（#797 起底栏不留禁用项；#910 恢复收入入口）：底栏 Jobs /
  // Assignments / Earnings / Me 四项链接、没有禁用项；页头标题按栏目
  // 切换：「我的工单」页显示 Assignments（与底栏当前项一致），收入页
  // 顶栏显示 Earnings 且底栏当前项是收入。
  test("Worker 外壳导航：底栏四项无禁用项，页头标题按栏目切换（#910）", async () => {
    const page = workerPage!;
    await page.goto("/worker/jobs");

    const nav = page.locator('nav[aria-label="Worker main navigation"]');
    await expect(nav.getByRole("link")).toHaveCount(4);
    await expect(nav.locator("[aria-disabled]")).toHaveCount(0);

    await page.goto("/worker/assignments");
    await expect(page.locator("header h1")).toHaveText("Assignments");
    await expect(
      nav.getByRole("link", { name: "Assignments", exact: true }),
    ).toHaveAttribute("aria-current", "page");

    // #910：从底栏「Earnings」进收入页，URL、当前项与页头标题都对上。
    const earnings = nav.getByRole("link", { name: "Earnings", exact: true });
    await earnings.click();
    await expect(page).toHaveURL(/\/worker\/earnings$/);
    await expect(earnings).toHaveAttribute("aria-current", "page");
    await expect(page.locator("header h1")).toHaveText("Earnings");
  });

  // #798（外壳导航 2/3）：Assignment 详情的返回按钮改成返回「我的工单」
  // 列表——点进第一张工单卡，按钮是新文案、指向 /worker/assignments，
  // 点击回列表；此时外壳（#797 的前缀判定）标题与底栏高亮仍归
  // 「我的工单」。
  test("Worker Assignment 详情：返回我的工单列表（#798）", async () => {
    const page = workerPage!;
    await page.goto("/worker/assignments");

    // 列表卡是整卡链接；底栏的 Assignments 链接没有尾部斜杠，不会命中。
    await page.locator('a[href^="/worker/assignments/"]').first().click();
    await expect(page).toHaveURL(/\/worker\/assignments\/[^/]+$/);
    await expect(page.locator("header h1")).toHaveText("Assignments");
    await expect(
      page
        .locator("nav[aria-label]")
        .getByRole("link", { name: "Assignments", exact: true }),
    ).toHaveAttribute("aria-current", "page");

    const back = page.getByRole("link", { name: "Back to my assignments" });
    await expect(back).toHaveAttribute("href", "/worker/assignments");
    await back.click();
    await expect(page).toHaveURL("/worker/assignments");
  });

  // #384（Worker 设置页 /worker/me）：主链路最后一步——此前 Job 都已
  // 验收 / 打款，之后没有别的步骤，这里改 worker-1 的可见性资料不影响
  // 前面用例，无需恢复种子值（票 Watch out）。种子资料（#387）：
  // Ōtāhuhu / Auckland / 50km / 全部 Category / 全部 Equipment。
  test("Worker 设置页：改资料保存生效，suburb 查不到报错不写库（#384）", async () => {
    const page = workerPage!;
    await page.goto("/worker/me");

    // 种子资料回显：标题、三个文本字段、15 项 Category 与 4 项 Equipment
    // 全部勾选。页面自己的 h1 在内容区，DOM 里排在顶栏 h1 之后（#385 起
    // 顶栏也显示同名标题，role 定位不限定会命中两个）。
    await expect(
      page.getByRole("heading", { level: 1, name: "My settings" }).last(),
    ).toBeVisible();
    const suburb = page.getByLabel("Home suburb");
    await expect(suburb).toHaveValue("Ōtāhuhu");
    await expect(page.getByLabel("City")).toHaveValue("Auckland");
    const radius = page.getByLabel("Service radius (km)");
    await expect(radius).toHaveValue("50");
    const categories = page.locator('input[name="categoryIds"]');
    await expect(categories).toHaveCount(15);
    for (let i = 0; i < 15; i++) {
      await expect(categories.nth(i)).toBeChecked();
    }
    const equipment = page.locator('input[name="equipment"]');
    await expect(equipment).toHaveCount(4);
    for (let i = 0; i < 4; i++) {
      await expect(equipment.nth(i)).toBeChecked();
    }

    // 只留第一个 Category、Equipment 只勾 Ute、半径改成 15，保存。
    // #651 起页面有两张表单、两个「Save」按钮：从「Service area」卡片
    // 所在的 form 圈出资料表单自己的保存按钮。
    const profileSave = page
      .getByRole("form", { name: "Service area", exact: true })
      .getByRole("button", { name: "Save", exact: true });
    for (let i = 1; i < 15; i++) {
      await categories.nth(i).uncheck();
    }
    for (const name of ["Car", "Van", "Trailer"]) {
      await page.getByRole("checkbox", { name, exact: true }).uncheck();
    }
    await radius.fill("15");
    await profileSave.click();
    await expect(page.getByText("Saved.", { exact: true })).toBeVisible();

    // 刷新后是刚保存的值（验收标准 1）。
    await page.reload();
    await expect(radius).toHaveValue("15");
    await expect(categories.first()).toBeChecked();
    await expect(categories.nth(1)).not.toBeChecked();
    await expect(
      page.getByRole("checkbox", { name: "Ute", exact: true }),
    ).toBeChecked();
    await expect(
      page.getByRole("checkbox", { name: "Car", exact: true }),
    ).not.toBeChecked();

    // suburb 查不到：字段下报错，不写库——刷新后仍是已保存的值。#2460
    // 起水合后城区换成 combobox（挂载时按回填重置值）：等水合完再输入，
    // 否则水合前填进 SSR 输入框的字会被换掉。
    await expect(suburb).toHaveAttribute("role", "combobox");
    await suburb.fill("Nowhere");
    await profileSave.click();
    await expect(
      page.getByText("We couldn't find this suburb and city combination."),
    ).toBeVisible();
    await page.reload();
    await expect(suburb).toHaveValue("Ōtāhuhu");
    await expect(radius).toHaveValue("15");

    // #3809（LAY-012）：半径填格式不对的值（abc、1.5）也报写明 1–200 的
    // 文案（经 aria-describedby 关联），不写库；en 填 abc、zh-CN 填 1.5，
    // 断言完切回英文。
    await expect(suburb).toHaveAttribute("role", "combobox");
    await radius.fill("abc");
    await profileSave.click();
    await expect(radius).toHaveAttribute("aria-invalid", "true");
    await expect(radius).toHaveAccessibleDescription(
      /The radius must be a whole number from 1 to 200\./,
    );
    await switchLang(page, "zh-CN", "/worker/me");
    const radiusZh = page.getByLabel("接单半径（km）");
    await expect(radiusZh).toHaveValue("15");
    await expect(page.getByLabel("常驻城区")).toHaveAttribute("role", "combobox");
    await radiusZh.fill("1.5");
    await page
      .getByRole("form", { name: "接单范围", exact: true })
      .getByRole("button", { name: "保存", exact: true })
      .click();
    await expect(radiusZh).toHaveAttribute("aria-invalid", "true");
    await expect(radiusZh).toHaveAccessibleDescription(
      /半径必须是 1 到 200 的整数。/,
    );
    await switchLang(page, "en", "/worker/me");
    await expect(radius).toHaveValue("15");
  });

  // #2459（资料页城区选择 1/4）：Worker 专用的城区名单资源路由
  // /worker/suburbs（只收 POST，城市不进 URL）。在浏览器里带各角色的会话
  // 直接 fetch：未登录 401、Requester / general Operator 403、跨站来源 400；
  // worker-1 按城市拿到 LINZ 城区名（Auckland 含 Manukau City Centre、不含
  // Takanini 的 Conifer Grove），大小写与首尾空格不影响，非法城市空列表，
  // 只回名称、Cache-Control: private, no-store。再在资料页伪造提交不存在
  // 的组合 Manukau + Auckland：action 400、字段报 notFound、不写库。放在
  // #384 之后：此时资料是 Ōtāhuhu / Auckland / 15km，本用例不改资料。
  const SUBURBS_PATH = "/worker/suburbs";
  async function postSuburbs(page: Page, cities: string[]) {
    return page.evaluate(
      async ({ path, cities }) => {
        const out: {
          city: string;
          status: number;
          cacheControl: string | null;
          body: unknown;
        }[] = [];
        for (const city of cities) {
          const form = new FormData();
          form.set("city", city);
          const response = await fetch(path, { method: "POST", body: form });
          const text = await response.text();
          out.push({
            city,
            status: response.status,
            cacheControl: response.headers.get("cache-control"),
            body: text === "" ? null : JSON.parse(text),
          });
        }
        return out;
      },
      { path: SUBURBS_PATH, cities },
    );
  }

  test("城区名单接口：未登录 401、Requester 与 Operator 403、跨站 Origin 400 / Referer 与无来源头 403，Worker 按城市拿 LINZ 城区名；资料页伪造 Manukau + Auckland 仍 notFound（#2459）", async ({
    browser,
  }) => {
    const anonymous = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const anonPage = await anonymous.newPage();
      await anonPage.goto("/login");
      const anon = await postSuburbs(anonPage, ["Auckland"]);
      expect(anon.map((r) => [r.status, r.body])).toEqual([[401, null]]);
    } finally {
      await anonymous.close();
    }

    const requester = requesterPage!;
    await requester.goto("/requester/jobs");
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, "/requester/jobs");
    }
    expect(
      (await postSuburbs(requester, ["Auckland"])).map((r) => [r.status, r.body]),
    ).toEqual([[403, null]]);

    const operator = operatorPage!;
    await operator.goto("/operator/jobs");
    if (operator.url().includes("/login")) {
      await login(operator, "+64210000005", "/operator/jobs");
    }
    expect(
      (await postSuburbs(operator, ["Auckland"])).map((r) => [r.status, r.body]),
    ).toEqual([[403, null]]);

    const page = workerPage!;
    await page.goto("/worker/me");
    if (page.url().includes("/login")) {
      await login(page, WORKER_PHONE, "/worker/me");
    }

    // 跨站（#3638）：带 worker-1 会话 cookie，外站 Origin / Origin: null →
    // 空体 400，与 /lang、/logout（#3637）一致；只带外站 Referer、不带任何
    // 来源头仍空体 403。名单不外泄（空体已覆盖）。
    const crossSiteCases: Array<[string, Record<string, string>, 400 | 403]> = [
      ["外站 Origin", { Origin: "https://evil.example" }, 400],
      ["Origin: null", { Origin: "null" }, 400],
      ["只带外站 Referer", { Referer: "https://evil.example/page" }, 403],
      ["不带任何来源头", {}, 403],
    ];
    for (const [label, headers, expected] of crossSiteCases) {
      const crossSite = await page.request.post(SUBURBS_PATH, {
        form: { city: "Auckland" },
        headers,
      });
      expect(crossSite.status(), `${label}：状态码`).toBe(expected);
      expect(await crossSite.text(), `${label}：空响应体`).toBe("");
    }

    const results = await postSuburbs(page, [
      "Auckland",
      "auckland",
      " Auckland ",
      "Atlantis",
      "<script>alert(1)</script>",
      "",
    ]);
    for (const r of results) {
      expect(r.status, r.city).toBe(200);
      expect(r.cacheControl, r.city).toBe("private, no-store");
      expect(Object.keys(r.body as object), r.city).toEqual(["suburbs"]);
    }
    const auckland = (results[0].body as { suburbs: unknown[] }).suburbs;
    expect(auckland.length).toBeGreaterThan(100);
    expect(auckland.every((s) => typeof s === "string")).toBe(true);
    expect(auckland).toContain("Manukau City Centre");
    expect(auckland).toContain("Ōtāhuhu");
    expect(auckland).not.toContain("Conifer Grove");
    expect(new Set(auckland).size).toBe(auckland.length);
    expect(results[1].body).toEqual(results[0].body);
    expect(results[2].body).toEqual(results[0].body);
    for (const r of results.slice(3)) {
      expect(r.body, r.city).toEqual({ suburbs: [] });
    }

    // 资料页伪造不存在的组合：Manukau 不是 LINZ 城区名（只有 Manukau City
    // Centre 等），action 400、字段下报 notFound，刷新后资料不变。#2460 起
    // 城市是下拉（已是 Auckland，#384 未改），只在城区 combobox 里输入
    // 查不到的写法，不点候选、直接保存。
    const suburb = page.getByLabel("Home suburb");
    await expect(suburb).toHaveValue("Ōtāhuhu");
    await expect(page.getByLabel("City")).toHaveValue("Auckland");
    await expect(suburb).toHaveAttribute("role", "combobox");
    await suburb.fill("Manukau");
    const actionResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST"
        && new URL(response.url()).pathname.startsWith("/worker/me"),
    );
    await page
      .getByRole("form", { name: "Service area", exact: true })
      .getByRole("button", { name: "Save", exact: true })
      .click();
    expect((await actionResponse).status()).toBe(400);
    await expect(
      page.getByText("We couldn't find this suburb and city combination."),
    ).toBeVisible();
    await expect(suburb).toHaveAttribute("aria-invalid", "true");
    await page.reload();
    await expect(suburb).toHaveValue("Ōtāhuhu");
    await expect(page.getByLabel("City")).toHaveValue("Auckland");
  });

  // #2460（资料页城区选择 2/4）：票面 Browser check，视口 390×844。
  // 旧资料的小写写法 otahuhu / auckland 回填成规范名并选中、不改直接保存
  // 成功；换城市清空城区、城区名单只含所选城市；Auckland 下输入 manu
  // 选中 Manukau City Centre 保存，抢单列表的常驻区域说明随之变化。
  // 收尾把资料恢复成 Ōtāhuhu / Auckland，不影响后面的用例。
  test("Worker 资料页：先选城市再选城区，旧写法回填规范名，换城市清空城区（#2460）", async () => {
    const page = workerPage!;
    await login(page, WORKER_PHONE, "/worker/me");
    const original = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await pool.query(
        `update worker_profiles set home_suburb = 'otahuhu', home_city = 'auckland' where user_id = 'worker-1'`,
      );
      await page.goto("/worker/me");
      const city = page.getByLabel("City");
      const suburb = page.getByLabel("Home suburb");
      // 水合后城市是下拉、城区是 combobox；回填成规范名。
      await expect(suburb).toHaveAttribute("role", "combobox");
      await expect(city).toHaveValue("Auckland");
      await expect(suburb).toHaveValue("Ōtāhuhu");
      const profileSave = page
        .getByRole("form", { name: "Service area", exact: true })
        .getByRole("button", { name: "Save", exact: true });
      await profileSave.click();
      await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
      const saved = await pool.query<{ home_suburb: string; home_city: string }>(
        `select home_suburb, home_city from worker_profiles where user_id = 'worker-1'`,
      );
      expect(saved.rows[0]).toEqual({ home_suburb: "Ōtāhuhu", home_city: "Auckland" });

      // 换 Wellington：城区清空；输入 te 出现 Te Aro，不出现 Auckland 城区。
      const options = page
        .getByRole("listbox", { name: "Suburb options" })
        .getByRole("option");
      const suburbsResponse = page.waitForResponse(
        (r) => new URL(r.url()).pathname.startsWith("/worker/suburbs"),
      );
      await city.selectOption("Wellington");
      await expect(suburb).toHaveValue("");
      await suburbsResponse;
      await suburb.fill("te");
      await expect(options.filter({ hasText: /^Te Aro$/ })).toBeVisible();
      await expect(options.filter({ hasText: /^Ōtāhuhu$/ })).toHaveCount(0);
      await expect(options.filter({ hasText: /^Mount Wellington$/ })).toHaveCount(0);

      // 换回 Auckland，输入 manu，选中 Manukau City Centre 保存。
      const aucklandResponse = page.waitForResponse(
        (r) => new URL(r.url()).pathname.startsWith("/worker/suburbs"),
      );
      await city.selectOption("Auckland");
      await expect(suburb).toHaveValue("");
      await aucklandResponse;
      await suburb.fill("manu");
      const manukau = options.filter({ hasText: /^Manukau City Centre$/ });
      await expect(manukau).toBeVisible();
      await expect(options.filter({ hasText: /^Te Aro$/ })).toHaveCount(0);
      await manukau.click();
      await expect(suburb).toHaveValue("Manukau City Centre");
      // 上一次保存的「Saved.」还在页面上：等这次资料表单的 POST 回来再查库。
      const secondSave = page.waitForResponse(
        (r) =>
          r.request().method() === "POST"
          && new URL(r.url()).pathname.startsWith("/worker/me"),
      );
      await profileSave.click();
      expect((await secondSave).status()).toBe(200);
      await expect(page.getByText("Saved.", { exact: true })).toBeVisible();

      // 存的是 LINZ 规范名，距离估算（lookupSuburb）查得到中心点。主链路
      // 走到这里时通常没有开放单，抢单列表空状态不显示常驻区域说明，
      // 列表里的距离由浏览器验收（演示数据）覆盖，这里只断言写库。
      const manukauSaved = await pool.query<{ home_suburb: string; home_city: string }>(
        `select home_suburb, home_city from worker_profiles where user_id = 'worker-1'`,
      );
      expect(manukauSaved.rows[0]).toEqual({
        home_suburb: "Manukau City Centre",
        home_city: "Auckland",
      });
      expect(lookupSuburb("Manukau City Centre", "Auckland")).toBeDefined();
    } finally {
      await pool.query(
        `update worker_profiles set home_suburb = 'Ōtāhuhu', home_city = 'Auckland' where user_id = 'worker-1'`,
      );
      if (original) {
        await page.setViewportSize(original);
      }
    }
  });

  // #651（/worker/me 短信推送卡片）：第二张独立表单——免打扰时段与
  // 每日短信上限。收尾在 #384 的资料表单测试之后：先设偏好、再改资料，
  // 验证两张表单互不覆盖；25:00 挡格式不写库；清空变回不限；zh-CN 有
  // 对应文案。种子资料此时已被 #384 改过（半径 15 等），不影响本用例。
  test("Worker 设置页：短信推送卡片设置免打扰与每日上限，与资料表单互不覆盖（#651）", async () => {
    const page = workerPage!;
    // 自带登录：主链路完整跑时 worker-1 已登录（再登一次无害，换个新
    // 会话 cookie）；单跑（playwright -g 过滤）时前置登录用例被跳过，
    // 不登录 /worker/me 会 302 到 /login。
    await login(page, WORKER_PHONE, "/worker/me");
    await page.goto("/worker/me");

    // 按表单的可访问名称圈出卡片：三个输入框初始为空（种子资料没设偏好）。
    const smsForm = page.getByRole("form", { name: "Text alerts", exact: true });
    const quietStart = smsForm.getByLabel("Quiet hours start");
    const quietEnd = smsForm.getByLabel("Quiet hours end");
    const dailyLimit = smsForm.getByLabel("Daily text limit");
    const smsSave = smsForm.getByRole("button", { name: "Save", exact: true });
    await expect(quietStart).toHaveValue("");
    await expect(quietEnd).toHaveValue("");
    await expect(dailyLimit).toHaveValue("");

    // 填 22:00 / 07:00 / 5 保存：卡片内出现已保存提示。
    await quietStart.fill("22:00");
    await quietEnd.fill("07:00");
    await dailyLimit.fill("5");
    await smsSave.click();
    await expect(page.getByText("Alert settings saved.")).toBeVisible();

    // 刷新后回显同样的值（验收标准 1）。
    await page.reload();
    await expect(quietStart).toHaveValue("22:00");
    await expect(quietEnd).toHaveValue("07:00");
    await expect(dailyLimit).toHaveValue("5");

    // 开始时刻改成 25:00：字段下出现格式错误，不写库——刷新后仍是 22:00。
    await quietStart.fill("25:00");
    await smsSave.click();
    await expect(
      page.getByText("Enter a time in 24-hour HH:MM format (00:00–23:59)."),
    ).toBeVisible();
    await page.reload();
    await expect(quietStart).toHaveValue("22:00");

    // #3310：每日上限填 -1 保存：字段下出现越界提示（不再是通用格式错误），
    // 输入框标 aria-invalid 并经 aria-describedby 关联错误；不写库——刷新后
    // 仍是 5。
    await dailyLimit.fill("-1");
    await smsSave.click();
    await expect(dailyLimit).toHaveAttribute("aria-invalid", "true");
    await expect(dailyLimit).toHaveAccessibleDescription(
      "The daily limit must be a whole number from 0 to 50.",
    );
    await page.reload();
    await expect(dailyLimit).toHaveValue("5");

    // 在资料卡片里改半径并保存：短信偏好不受影响（两张表单互不覆盖）。
    const radius = page.getByLabel("Service radius (km)");
    await radius.fill("30");
    await page
      .getByRole("form", { name: "Service area", exact: true })
      .getByRole("button", { name: "Save", exact: true })
      .click();
    await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
    await page.reload();
    await expect(radius).toHaveValue("30");
    await expect(quietStart).toHaveValue("22:00");
    await expect(quietEnd).toHaveValue("07:00");
    await expect(dailyLimit).toHaveValue("5");

    // 三项清空后保存：刷新后都是空（不限）。
    await quietStart.fill("");
    await quietEnd.fill("");
    await dailyLimit.fill("");
    await smsSave.click();
    await expect(page.getByText("Alert settings saved.")).toBeVisible();
    await page.reload();
    await expect(quietStart).toHaveValue("");
    await expect(quietEnd).toHaveValue("");
    await expect(dailyLimit).toHaveValue("");

    // zh-CN：卡片标题显示中文。看完切回 en：后面的 Tier 卡片用例
    //（#489）还在断言英文文案，lang cookie 是 context 级的。
    await switchLang(page, "zh-CN", "/worker/me");
    await expect(
      page.getByRole("heading", { name: "短信推送", exact: true }),
    ).toBeVisible();
    await switchLang(page, "en", "/worker/me");
  });

  // #1907（Auto-Grab Rule 设置页，#1113 拆 3/5）：从「我的」页的链接进
  // /worker/me/auto-grab；没存过规则时显示默认值（每天上限与间隔取平台
  // 参数）；勾一个 Category、最低价格 50 保存后出现 role="status" 成功
  // 提示并回显；每天上限超过平台上限时字段下报错、最低价格保留刚填的值、
  // 不写库。auto_grab_rules 每次 e2e 开场都会清空，起点是「没存过」。
  test("Worker Auto-Grab Rule 设置页：默认值、保存成功回显、超平台上限字段报错（#1907）", async () => {
    const page = workerPage!;
    // 自带登录：单跑（-g 过滤）时前置登录用例被跳过（#651 同款）。
    await login(page, WORKER_PHONE, "/worker/me");
    await page.goto("/worker/me");
    const config = await repo.getAutoGrabConfig();

    // 1. 「我的」页的链接进入本页，看到标题与默认值。
    const link = page.getByRole("link", { name: "Auto-Grab Rule", exact: true });
    await expect(link).toHaveAttribute("href", "/worker/me/auto-grab");
    await link.click();
    await expect(page).toHaveURL(/\/worker\/me\/auto-grab$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Auto-Grab Rule" }),
    ).toBeVisible();
    const dailyCap = page.getByLabel("Daily auto-grab cap");
    const interval = page.getByLabel(
      "Minimum interval between auto-grabs (minutes)",
    );
    const minPrice = page.getByLabel("Minimum Job price (NZ$)");
    await expect(dailyCap).toHaveValue(String(config.dailyCap));
    await expect(interval).toHaveValue(String(config.minIntervalMinutes));
    await expect(minPrice).toHaveValue("0");
    // #3114 起默认「跟随」，自定义星期水合后收起（隐藏元素不进无障碍树，
    // 按 name / value 定位）：默认值仍是周一到周五。
    for (const day of ["1", "2", "3", "4", "5"]) {
      await expect(
        page.locator(`input[name="days"][value="${day}"]`),
      ).toBeChecked();
    }
    for (const day of ["6", "0"]) {
      await expect(
        page.locator(`input[name="days"][value="${day}"]`),
      ).not.toBeChecked();
    }
    await expect(
      page.getByRole("radio", { name: "Service area", exact: true }),
    ).toBeChecked();
    // #3114：没存过规则时时段默认「跟随我的可工作时间」，自定义星期收起。
    await expect(
      page.getByRole("radio", { name: "Follow my availability", exact: true }),
    ).toBeChecked();
    await expect(page.locator('input[name="days"][value="1"]')).toBeHidden();
    const gardening = page.locator(
      'input[name="categoryIds"][value="gardening"]',
    );
    await expect(gardening).toHaveCount(1);
    await expect(page.locator('input[name="categoryIds"]:checked')).toHaveCount(
      0,
    );
    // #1908：种子 Worker 是 newcomer，启用开关禁用并显示原因；没启用过，
    // 不出现「已暂停」区域。资格达标后的启用 / 停用与「已暂停」由
    // app/routes/worker.me.auto-grab.test.ts 覆盖（#1113 最后一张子票走通）。
    const enableToggle = page.getByRole("checkbox", {
      name: "Enable Auto-Grab Rule",
      exact: true,
    });
    await expect(enableToggle).toBeDisabled();
    await expect(enableToggle).not.toBeChecked();
    await expect(
      page.getByText(
        "Newcomers cannot enable Auto-Grab yet: complete Jobs to reach a higher tier first.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(page.getByTestId("auto-grab-paused")).toHaveCount(0);

    // 2. 勾一个 Category、最低价格 50 保存：跳回本页出现成功提示并回显。
    const save = page.getByRole("button", { name: "Save", exact: true });
    await gardening.check();
    await minPrice.fill("50");
    await save.click();
    await expect(page).toHaveURL(/\/worker\/me\/auto-grab\?saved=1$/);
    await expect(page.getByRole("status")).toHaveText("Auto-Grab Rule saved.");
    await expect(minPrice).toHaveValue("50");
    await expect(gardening).toBeChecked();
    // #3114：默认跟随保存后库里 slotMode = availability，时段是表单默认值。
    expect(await repo.getAutoGrabRule("worker-1")).toMatchObject({
      slotMode: "availability",
      days: [1, 2, 3, 4, 5],
      startTime: "09:00",
      endTime: "17:00",
    });
    // 去掉 ?saved=1 重新打开：值来自库，没有成功提示。
    await page.goto("/worker/me/auto-grab");
    await expect(minPrice).toHaveValue("50");
    await expect(gardening).toBeChecked();
    await expect(page.getByRole("status")).toHaveCount(0);

    // 3. 每天上限填 99：字段下出现超平台上限的错误，最低价格保留 50。
    await dailyCap.fill("99");
    await save.click();
    await expect(dailyCap).toHaveAttribute("aria-invalid", "true");
    await expect(dailyCap).toHaveAccessibleDescription(
      /The daily cap cannot exceed the platform limit\./,
    );
    await expect(dailyCap).toHaveValue("99");
    await expect(minPrice).toHaveValue("50");
    // 不写库：重新打开仍是平台默认的每天上限。
    await page.goto("/worker/me/auto-grab");
    await expect(dailyCap).toHaveValue(String(config.dailyCap));

    // 4.（#3310）每天上限填 -1：字段下报「1 到平台上限」的越界提示。
    await dailyCap.fill("-1");
    await save.click();
    await expect(dailyCap).toHaveAttribute("aria-invalid", "true");
    await expect(dailyCap).toHaveAccessibleDescription(
      new RegExp(
        `Daily limit must be a whole number from 1 to ${config.dailyCap}\\.`,
      ),
    );

    // 5.（#3310）库里规则的上限等于平台上限时，平台上限调低 1（Operator
    // 改配置页由 operator-auto-grab-config.spec.ts 覆盖，这里直接写库）：
    // 输入框显示实际生效值，帮助文字标注原设置。auto_grab_config 不进
    // truncateAll，finally 写回。
    expect((await repo.getAutoGrabRule("worker-1"))?.dailyCap).toBe(
      config.dailyCap,
    );
    const lowered = config.dailyCap - 1;
    try {
      await repo.saveAutoGrabConfig({ ...config, dailyCap: lowered });
      await page.goto("/worker/me/auto-grab");
      await expect(dailyCap).toHaveValue(String(lowered));
      await expect(dailyCap).toHaveAccessibleDescription(
        `The platform limit is now ${lowered}; your previous setting of ${config.dailyCap} now applies as ${lowered}.`,
      );
    } finally {
      await repo.saveAutoGrabConfig(config);
    }
  });

  // #1963（票面 Browser check）：被 Ban 期间 Auto-Grab Rule 显示「已暂停」。
  // 种子 worker-1 是 newcomer：开场把 skilled 门槛临时降到 0（写法照
  // auto-grab-rule.spec.ts），直接存一条已启用的规则，再调仓库 banWorker
  // 下一个不设到期的 Ban（Operator 下 Ban 的页面还没有）。页面显示
  // 「Paused」+ Ban 说明、规则条件仍在（en / zh-CN 各一次）；解除 Ban 后
  // 刷新，已暂停区域消失、规则仍启用。finally 解除 Ban、停用规则、写回
  // tier_rules 快照（tier_rules 不进 truncateAll），切回 en。
  test("worker-1 被 Ban：Auto-Grab Rule 显示已暂停与 Ban 说明，解除后恢复（#1963）", async () => {
    const page = workerPage!;
    await login(page, WORKER_PHONE, "/worker/me");
    const tierSnapshot = await repo.listTierRules();
    const existing = await repo.getAutoGrabRule("worker-1");
    const rule = {
      workerId: "worker-1",
      categoryIds: ["gardening"],
      areaMode: "serviceArea" as const,
      minPriceCents: 5000,
      days: [1, 2, 3, 4, 5],
      startTime: "09:00",
      endTime: "17:00",
      dailyCap: (await repo.getAutoGrabConfig()).dailyCap,
      minIntervalMinutes: (await repo.getAutoGrabConfig()).minIntervalMinutes,
      ...existing,
      enabled: true,
    };
    let banned = false;
    try {
      await repo.saveTierRules(
        tierSnapshot.map((r) =>
          r.tier === "skilled"
            ? { ...r, minCompletedJobs: 0, minAverageRating: null }
            : r,
        ),
      );
      await repo.saveAutoGrabRule(rule);
      await repo.banWorker({
        workerId: "worker-1",
        operatorId: "operator-2",
        reason: "E2E ban for auto-grab check",
        expiresAt: null,
        at: new Date(),
      });
      banned = true;

      const enableToggle = page.getByRole("checkbox", {
        name: "Enable Auto-Grab Rule",
        exact: true,
      });
      const gardening = page.locator(
        'input[name="categoryIds"][value="gardening"]',
      );
      const paused = page.getByTestId("auto-grab-paused");

      // en：已暂停标题 + Ban 说明（不落进 newcomer 文案），规则仍启用、条件仍在。
      await page.goto("/worker/me/auto-grab");
      await expect(paused).toHaveCount(1);
      await expect(paused.getByText("Paused", { exact: true })).toBeVisible();
      await expect(
        paused.getByText(
          "You've been paused from grabbing new jobs.",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(page.getByText(/^Newcomers cannot/)).toHaveCount(0);
      await expect(enableToggle).toBeChecked();
      await expect(gardening).toBeChecked();
      await expect(page.getByLabel("Minimum Job price (NZ$)")).toHaveValue(
        String(rule.minPriceCents / 100),
      );
      await fullPageScreenshot(page, "test-results/worker-1963-auto-grab-banned-en.png");

      // zh-CN：「已暂停」+「你的账号已被平台暂停接单。」。
      await switchLang(page, "zh-CN", "/worker/me/auto-grab");
      await expect(paused.getByText("已暂停", { exact: true })).toBeVisible();
      await expect(
        paused.getByText("你的账号已被平台暂停接单。", { exact: true }),
      ).toBeVisible();
      await fullPageScreenshot(page, "test-results/worker-1963-auto-grab-banned-zh.png");

      // 解除 Ban 后刷新：已暂停区域消失，规则仍启用。
      await repo.unbanWorker({
        workerId: "worker-1",
        operatorId: "operator-2",
        reason: "E2E unban after auto-grab check",
        at: new Date(),
      });
      banned = false;
      await page.reload();
      await expect(
        page.getByRole("checkbox", { name: "启用 Auto-Grab Rule", exact: true }),
      ).toBeChecked();
      await expect(paused).toHaveCount(0);
      await expect(page.getByText("你的账号已被平台暂停接单。")).toHaveCount(0);
    } finally {
      // 恢复失败不能顶掉 try 里原本的失败信息，只记日志不抛。
      try {
        if (banned) {
          await repo.unbanWorker({
            workerId: "worker-1",
            operatorId: "operator-2",
            reason: "E2E unban after auto-grab check",
            at: new Date(),
          });
        }
        await repo.saveAutoGrabRule({ ...rule, enabled: false });
        await repo.saveTierRules(tierSnapshot);
        await switchLang(page, "en", "/worker/me");
      } catch (error) {
        console.error(`#1963 收尾失败：${String(error)}`);
      }
    }
  });

  // #3114（票面 Browser check）：Auto-Grab Rule 时段「跟随我的可工作时间」
  // /「自定义」。开场用仓库给 worker-1 存一条存量 custom 规则（周六、周日
  // 10:00–14:00）和一段可工作时间（周一 08:00–12:00）：打开页面选中
  // 「Custom」并回显原时段；点「Follow」后自定义输入收起、显示摘要与
  // 「Edit」链接；在自定义里先填开始晚于结束再切「Follow」保存——成功、
  // 库里 slotMode = availability 且时段保持原值；刷新后仍是「Follow」，
  // 切回「Custom」还原原时段，开始晚于结束时照旧报错、不写库；zh-CN 摘要
  // 用中文星期；清空可工作时间后显示「未设置、不限时段」提示。iPhone 15
  // 宽（393×852）。finally 写回规则与可工作时间、切回 en、恢复视口。
  test("worker-1 Auto-Grab Rule 时段跟随可工作时间 / 自定义（#3114）", async () => {
    const page = workerPage!;
    await login(page, WORKER_PHONE, "/worker/me");
    const previousViewport = page.viewportSize();
    const existingRule = await repo.getAutoGrabRule("worker-1");
    const existingAvailability = await repo.getWorkerAvailability("worker-1");
    const config = await repo.getAutoGrabConfig();
    const customRule = {
      workerId: "worker-1",
      categoryIds: ["gardening"],
      areaMode: "serviceArea" as const,
      minPriceCents: 0,
      days: [0, 6],
      startTime: "10:00",
      endTime: "14:00",
      dailyCap: config.dailyCap,
      minIntervalMinutes: config.minIntervalMinutes,
      enabled: false,
      slotMode: "custom" as const,
    };
    try {
      await page.setViewportSize({ width: 393, height: 852 });
      await repo.saveAutoGrabRule(customRule);
      await repo.saveWorkerAvailability({
        workerId: "worker-1",
        weekly: [{ day: 1, start: "08:00", end: "12:00" }],
        unavailableDates: [],
      });

      // 1. 底栏「Me」→「Auto-Grab Rule」：存量 custom 规则选中「Custom」，
      // 回显原星期与时段。
      await page.goto("/worker/me");
      const tabBar = page.locator('nav[aria-label="Worker main navigation"]');
      await tabBar.getByRole("link", { name: "Me", exact: true }).click();
      await expect(page).toHaveURL("/worker/me");
      await page.getByRole("link", { name: "Auto-Grab Rule", exact: true }).click();
      await expect(page).toHaveURL(/\/worker\/me\/auto-grab$/);
      const follow = page.getByRole("radio", {
        name: "Follow my availability",
        exact: true,
      });
      const custom = page.getByRole("radio", { name: "Custom", exact: true });
      // 按 name / value 定位：收起后隐藏的复选框不进无障碍树，getByRole
      // 的 toBeHidden 会因「找不到」而空过。
      const saturday = page.locator('input[name="days"][value="6"]');
      const monday = page.locator('input[name="days"][value="1"]');
      const startTime = page.getByLabel("Start time", { exact: true });
      const endTime = page.getByLabel("End time", { exact: true });
      const summary = page.getByText("Monday 08:00–12:00", { exact: true });
      const editLink = page.getByRole("link", { name: "Edit", exact: true });
      await expect(custom).toBeChecked();
      await expect(saturday).toBeVisible();
      await expect(saturday).toBeChecked();
      await expect(monday).not.toBeChecked();
      await expect(startTime).toHaveValue("10:00");
      await expect(endTime).toHaveValue("14:00");
      await expect(summary).toHaveCount(0);

      // 2. 先在自定义里填开始晚于结束，再点「Follow」：自定义输入收起，
      // 显示摘要和指向 /worker/me/availability 的「Edit」。
      await startTime.fill("20:00");
      await endTime.fill("07:00");
      await follow.check();
      await expect(saturday).toBeHidden();
      await expect(startTime).toBeHidden();
      await expect(summary).toBeVisible();
      await expect(editLink).toHaveAttribute("href", "/worker/me/availability");

      // 3. 跟随保存：成功提示、不报时段错误；库里 slotMode = availability，
      // 星期与时段保持原值。
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page).toHaveURL(/\/worker\/me\/auto-grab\?saved=1$/);
      await expect(page.getByRole("status")).toHaveText("Auto-Grab Rule saved.");
      expect(await repo.getAutoGrabRule("worker-1")).toMatchObject({
        slotMode: "availability",
        days: [0, 6],
        startTime: "10:00",
        endTime: "14:00",
      });
      // 同页跳到 ?saved=1 不整页刷新：自定义输入要随库里的值重置，不能
      // 还留着刚才手填的 20:00 / 07:00（#3114 浏览器验收观察）。
      await custom.check();
      await expect(saturday).toBeChecked();
      await expect(startTime).toHaveValue("10:00");
      await expect(endTime).toHaveValue("14:00");
      await follow.check();

      // 4. 刷新后仍是「Follow」；点「Custom」星期与起止时间出现并还原原值。
      await page.goto("/worker/me/auto-grab");
      await expect(follow).toBeChecked();
      await expect(summary).toBeVisible();
      await expect(saturday).toBeHidden();
      await custom.check();
      await expect(saturday).toBeVisible();
      await expect(saturday).toBeChecked();
      await expect(startTime).toHaveValue("10:00");
      await expect(endTime).toHaveValue("14:00");
      await expect(summary).toHaveCount(0);

      // 5. 自定义时原有时段校验照旧：开始晚于结束报错，不写库。
      await startTime.fill("15:00");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(endTime).toHaveAccessibleDescription(
        /The end time must be later than the start time\./,
      );
      expect(await repo.getAutoGrabRule("worker-1")).toMatchObject({
        slotMode: "availability",
        startTime: "10:00",
        endTime: "14:00",
      });

      // 6. zh-CN：「跟随我的可工作时间」选中，摘要用中文星期，「修改」链接。
      await switchLang(page, "zh-CN", "/worker/me/auto-grab");
      await expect(
        page.getByRole("radio", { name: "跟随我的可工作时间", exact: true }),
      ).toBeChecked();
      await expect(page.getByText("周一 08:00–12:00", { exact: true })).toBeVisible();
      await expect(
        page.getByRole("link", { name: "修改", exact: true }),
      ).toHaveAttribute("href", "/worker/me/availability");

      // 7. 清空可工作时间：跟随时显示「未设置、不限时段」提示，没有摘要。
      await repo.saveWorkerAvailability({
        workerId: "worker-1",
        weekly: [],
        unavailableDates: [],
      });
      await page.reload();
      await expect(
        page.getByText("你还没设置可工作时间，跟随时不限时段", { exact: true }),
      ).toBeVisible();
      await expect(page.getByText("周一 08:00–12:00", { exact: true })).toHaveCount(0);
      await switchLang(page, "en", "/worker/me/auto-grab");
      await expect(
        page.getByText(
          "You haven't set your availability yet; while following, there is no time restriction.",
          { exact: true },
        ),
      ).toBeVisible();
    } finally {
      // 恢复失败不能顶掉 try 里原本的失败信息，只记日志不抛。
      try {
        await repo.saveAutoGrabRule(existingRule ?? { ...customRule, enabled: false });
        await repo.saveWorkerAvailability(
          existingAvailability ?? {
            workerId: "worker-1",
            weekly: [],
            unavailableDates: [],
          },
        );
        await switchLang(page, "en", "/worker/me");
        if (previousViewport !== null) {
          await page.setViewportSize(previousViewport);
        }
      } catch (error) {
        console.error(`#3114 收尾失败：${String(error)}`);
      }
    }
  });

  // #1306（/worker/me 收款银行账户卡片，ADR 0015）：第三张独立表单。
  // 填户名和账号保存后，卡片只显示户名和掩码、账号输入框清空，整页
  //（含序列化进 <script> 的 loaderData / actionData）不含完整账号的
  // 数字段；位数不对时出现格式错误、掩码不变；换账号覆盖旧的；zh-CN
  // 有对应文案。起点可能是「未填写」（单跑），也
  // 可能已有 Payout 用例存的账户（完整主链路，#1308），见下方断言。
  test("Worker 设置页：收款银行账户卡片保存后只回显掩码，完整账号不进页面（#1306）", async () => {
    const page = workerPage!;
    // 自带登录：单跑（-g 过滤）时前置登录用例被跳过（#651 同款）。
    await login(page, WORKER_PHONE, "/worker/me");
    await page.goto("/worker/me");

    // 卡片从自己的标题圈出来。
    const form = page.getByRole("form", {
      name: "Bank account for payouts",
      exact: true,
    });
    const accountName = form.getByLabel("Account name", { exact: true });
    const accountNumber = form.getByLabel("Bank account number", {
      exact: true,
    });
    const bankSave = form.getByRole("button", { name: "Save", exact: true });
    const mask = page.getByText("12-••••-•••••67-00", { exact: true });

    // 起点：单跑（-g 过滤）时种子没有银行账户，卡片显示「未填写」；
    // 跑完整主链路时，前面的 Payout 用例已经在本页给 worker-1 存过一份
    // 账户（#1309，掩码 …01-000），卡片显示「已保存」。两种起点
    // 都不含本用例要保存的掩码。
    await expect(
      page
        .getByText("No bank account yet.")
        .or(page.getByText("Currently saved", { exact: true })),
    ).toBeVisible();
    await expect(mask).toHaveCount(0);
    await expect(accountNumber).toHaveValue("");

    // 填户名和账号保存：出现保存提示、户名和掩码（各一处），账号
    // 输入框清空。
    await accountName.fill("Test Worker");
    await accountNumber.fill("12-3456-7654367-00");
    await bankSave.click();
    await expect(page.getByText("Bank account saved.")).toBeVisible();
    await expect(mask).toHaveCount(1);
    await expect(
      form.getByText("Test Worker", { exact: true }),
    ).toBeVisible();
    await expect(accountNumber).toHaveValue("");
    // 完整账号的数字段不进页面：上面的可见断言等到 action 完成并重新
    // 加载之后才读整页源码（含序列化的 loaderData / actionData）。
    expect(await page.content()).not.toContain("7654367");

    // 刷新后仍是掩码，输入框为空（库里没有原始输入）。
    await page.reload();
    await expect(mask).toHaveCount(1);
    await expect(accountNumber).toHaveValue("");
    expect(await page.content()).not.toContain("7654367");

    // 位数不对：字段下出现格式错误，掩码不变，不写库。刷新后户名框预填
    // 已存的户名（#3310：改账号不用重填户名），账号框仍为空。
    await expect(accountName).toHaveValue("Test Worker");
    await accountNumber.fill("12-3456-765");
    await bankSave.click();
    await expect(
      form.getByText(
        "Enter the bank account number as BB-bbbb-AAAAAAA-SSS, for example 00-0000-0000000-000 (digits only).",
      ),
    ).toBeVisible();
    // 户名是合法的：这张表单只报账号格式这一处错。
    await expect(
      form.getByText("Enter the account name (1–50 characters)."),
    ).toHaveCount(0);
    await expect(mask).toHaveCount(1);
    await page.reload();
    await expect(mask).toHaveCount(1);

    // 换一个账号保存：户名沿用预填值，覆盖旧的（2 位后缀规范成 3 位）。
    await expect(accountName).toHaveValue("Test Worker");
    await accountNumber.fill("06-0901-1234567-02");
    await bankSave.click();
    await expect(
      page.getByText("06-••••-•••••67-02", { exact: true }),
    ).toBeVisible();
    await expect(mask).toHaveCount(0);

    // zh-CN：卡片标题显示中文。看完切回 en：后面的用例（#761 等）还在
    // 断言英文文案，lang cookie 是 context 级的。
    await switchLang(page, "zh-CN", "/worker/me");
    await expect(
      page.getByRole("heading", { name: "收款银行账户", exact: true }),
    ).toBeVisible();
    await switchLang(page, "en", "/worker/me");
  });

  // #1613（#1540 部分 3，UAT 小缺陷 4/5）：银行账户校验失败后保留刚填的
  // 户名和账号。带 JS 时账号框是受控输入，值留在 React 的 state 里，改代码
  // 前就是这样；无 JS 时表单是整页 POST，页面按 400 的响应重新渲染，账号框
  // 只能拿 action 的回显——所以另开一个关掉 JS 的 context 走一遍整页提交，
  // 那一段才是「去掉修复就变红」的 e2e。三条路径（带 JS、无 JS、zh-CN
  // 390 宽）都断言：格式错误挂在账号字段上（户名字段没有错），两个框仍
  // 是刚填的值。保存成功的路径都断言：只显示掩码、账号框清空、整页源码
  //（含序列化进 <script> 的 loaderData / actionData）不含完整账号的数字
  // 段。收尾把账户存回 #1306 用例留下的那一份，语言和视口切回原样。
  test("Worker 设置页：收款银行账户校验失败后户名和账号框保留刚填的值（带 JS、无 JS、zh-CN 390 宽三条路径），错误挂在账号字段；改对后保存成功只显示掩码、账号框清空（#1613）", async ({
    browser,
  }) => {
    const page = workerPage!;
    // 自带登录：单跑（-g 过滤）时前置登录用例被跳过（#651 同款）。登录后
    // 从导航进「我的」。
    await login(page, WORKER_PHONE, "/worker/jobs");
    await page
      .locator("nav[aria-label]")
      .getByRole("link", { name: "Me", exact: true })
      .click();
    await expect(page).toHaveURL(/\/worker\/me$/);

    const heading = page.getByRole("heading", {
      name: "Bank account for payouts",
      exact: true,
    });
    const form = page.getByRole("form", {
      name: "Bank account for payouts",
      exact: true,
    });
    const accountName = form.getByLabel("Account name", { exact: true });
    const accountNumber = form.getByLabel("Bank account number", {
      exact: true,
    });
    const bankSave = form.getByRole("button", { name: "Save", exact: true });
    const formatError = form.getByText(
      "Enter the bank account number as BB-bbbb-AAAAAAA-SSS, for example 00-0000-0000000-000 (digits only).",
    );
    const nameError = form.getByText(
      "Enter the account name (1–50 characters).",
    );
    // 带 JS 保存的账号（2 位后缀规范成 3 位）打点后的掩码。
    const savedMask = page.getByText("12-••••-•••••67-00", {
      exact: true,
    });

    // 起点：单跑时没有银行账户（「未填写」），完整主链路时 #1306 用例已存
    // 过一份（「已保存」）。等到页面渲染完、账号框是空的（已保存的账号不
    // 预填）再填。
    await expect(
      page
        .getByText("No bank account yet.")
        .or(page.getByText("Currently saved", { exact: true })),
    ).toBeVisible();
    await expect(accountNumber).toHaveValue("");

    // 带 JS：位数不对的账号提交后，字段下出现格式错误，两个框仍是刚填的值。
    await accountName.fill("Test Worker");
    await accountNumber.fill("12-3456-7654367");
    await bankSave.click();
    await expect(formatError).toBeVisible();
    // 错误只挂在账号字段上：账号框 aria-invalid，户名框没有。
    await expect(accountNumber).toHaveAttribute("aria-invalid", "true");
    await expect(nameError).toHaveCount(0);
    await expect(accountName).not.toHaveAttribute("aria-invalid");
    await expect(accountName).toHaveValue("Test Worker");
    await expect(accountNumber).toHaveValue("12-3456-7654367");

    // 改成合法账号再提交：保存成功，只显示掩码，账号框清空（保存后清掉
    // 刚敲的原串的 effect 在带 JS 的路径上才起作用），整页源码不含完整
    // 账号的数字段。
    await accountNumber.fill("12-3456-7654367-00");
    await bankSave.click();
    await expect(page.getByText("Bank account saved.")).toBeVisible();
    await expect(savedMask).toHaveCount(1);
    await expect(formatError).toHaveCount(0);
    await expect(accountNumber).toHaveValue("");
    expect(await page.content()).not.toContain("7654367");

    // 无 JS：新开一个关掉 JS 的 context，带上 worker-1 的会话 cookie（login
    // 辅助靠 page.evaluate，无 JS 下用不了，所以复用已登录 context 的
    // storageState）。表单是整页 POST，页面换成 400 的响应重新渲染。
    const noJsContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      javaScriptEnabled: false,
      storageState: await page.context().storageState(),
    });
    try {
      const noJs = await noJsContext.newPage();
      await noJs.goto("/worker/me");
      const noJsForm = noJs.getByRole("form", {
        name: "Bank account for payouts",
        exact: true,
      });
      const noJsName = noJsForm.getByLabel("Account name", {
        exact: true,
      });
      const noJsNumber = noJsForm.getByLabel("Bank account number", {
        exact: true,
      });
      const noJsSave = noJsForm.getByRole("button", {
        name: "Save",
        exact: true,
      });
      const noJsError = noJsForm.getByText(
        "Enter the bank account number as BB-bbbb-AAAAAAA-SSS, for example 00-0000-0000000-000 (digits only).",
      );
      // 起点是上面带 JS 保存的那一份：只有掩码，账号框不预填。
      await expect(noJs.getByText("Currently saved", { exact: true })).toBeVisible();
      await expect(
        noJs.getByText("12-••••-•••••67-00", { exact: true }),
      ).toHaveCount(1);
      await expect(noJsNumber).toHaveValue("");

      // 整页提交位数不对的账号：错误文案只在 400 的响应里才有，它出现
      // 说明页面已经换成响应；两个框保留刚提交的原串，错误挂在账号字段。
      await noJsName.fill("Test Worker");
      await noJsNumber.fill("12-3456-765");
      await noJsSave.click();
      await expect(noJsError).toBeVisible();
      await expect(noJsNumber).toHaveAttribute("aria-invalid", "true");
      await expect(noJsName).not.toHaveAttribute("aria-invalid");
      await expect(noJsName).toHaveValue("Test Worker");
      await expect(noJsNumber).toHaveValue("12-3456-765");
      // 失败不写库：上方仍是刚才保存的那一份的掩码。
      await expect(
        noJs.getByText("12-••••-•••••67-00", { exact: true }),
      ).toHaveCount(1);

      // 改对后再整页提交：保存成功，只显示掩码、账号框是空的，整页源码
      // 里没有完整账号的数字段。顺带把账户存回 #1306 用例留下的那一份。
      await noJsNumber.fill("06-0901-1234567-02");
      await noJsSave.click();
      await expect(noJs.getByText("Bank account saved.")).toBeVisible();
      await expect(
        noJs.getByText("06-••••-•••••67-02", { exact: true }),
      ).toHaveCount(1);
      await expect(noJsError).toHaveCount(0);
      await expect(noJsNumber).toHaveValue("");
      expect(await noJs.content()).not.toContain("1234567");
    } finally {
      await noJsContext.close();
    }

    // zh-CN + 390 宽（票面 Browser check 的另外两张截图）：切到 zh-CN、视口
    // 设成手机宽度，再提交一次位数不对的账号，错误文案是中文，仍只挂在
    // 账号字段上，两个框保留刚填的值。
    const originalViewport = page.viewportSize();
    await switchLang(page, "zh-CN", "/worker/me");
    const zhHeading = page.getByRole("heading", {
      name: "收款银行账户",
      exact: true,
    });
    await expect(zhHeading).toBeVisible();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      const zhForm = page.getByRole("form", {
        name: "收款银行账户",
        exact: true,
      });
      const zhName = zhForm.getByLabel("收款户名", { exact: true });
      const zhNumber = zhForm.getByLabel("银行账号", { exact: true });
      const zhSave = zhForm.getByRole("button", { name: "保存", exact: true });
      const zhFormatError = zhForm.getByText(
        "请按 BB-bbbb-AAAAAAA-SSS 的格式填写银行账号，例如 00-0000-0000000-000（只用数字）。",
      );

      await zhName.fill("Test Worker");
      await zhNumber.fill("12-3456-765");
      await zhSave.click();
      await expect(zhFormatError).toBeVisible();
      await expect(zhNumber).toHaveAttribute("aria-invalid", "true");
      await expect(zhName).not.toHaveAttribute("aria-invalid");
      await expect(zhName).toHaveValue("Test Worker");
      await expect(zhNumber).toHaveValue("12-3456-765");
      // 失败不写库：上方「已保存的账户」里仍是刚保存的那一份的掩码。
      await expect(
        page.getByText("06-••••-•••••67-02", { exact: true }),
      ).toHaveCount(1);

      // 切回英文：后面的用例（#761 等）还在断言英文文案。
      await switchLang(page, "en", "/worker/me");
      await expect(heading).toBeVisible();
    } finally {
      if (originalViewport) {
        await page.setViewportSize(originalViewport);
      }
    }
  });

  // #1606（#1511 拆 3/3）：「我的」页收款银行账户表单挡住不在登记范围内
  // 的银行 / 支行号——父票 Scenario 从入口走到报错的 e2e。Worker 从底部
  // 导航进「我的」，填一个位数正确、但支行号不在银行 12 区间内的账号
  //（12-9999-…：银行 12 只有 3000-3299、3400-3499、3600-3699）提交：
  // 账号字段下出现「这个银行 / 支行号不存在」的文案（恰好一处），页面上
  // 没有该账号的掩码，已保存的账户原样不变（没写库）。账号框按 #1613
  // 保留刚填的原串，不算回显掩码。「掩码不出现」先有对照再断言（#1101）：
  // 起点先记下页面上已有的掩码和「未填写 / 已保存」是哪一态，提交后逐项
  // 比对。完整主链路里起点是 #1306 / #1613 留下的账户，单跑（-g 过滤）
  // 时是「未填写」，两种起点走同一套断言。en、zh-CN 各截一张图，收尾切
  // 回 en（后面的用例断言英文）。本用例不保存任何账户，不改库；改对后
  // 保存成功的路径由上一个用例（#1613）在同一张表单上覆盖。
  test("Worker 设置页：从底部导航进「我的」，收款银行账户填支行号不在登记范围内的账号提交，账号字段下报「这个银行 / 支行号不存在」，页面上没有该账号的掩码、已保存的账户不变（#1606）", async () => {
    const page = workerPage!;
    // 自带登录：单跑（-g 过滤）时前置登录用例被跳过（#651 同款）。先落在
    // 抢单页，再点底部导航进「我的」——入口照父票 #1511 的 Scenario。
    await login(page, WORKER_PHONE, "/worker/jobs");
    await page
      .locator("nav[aria-label]")
      .getByRole("link", { name: "Me", exact: true })
      .click();
    await expect(page).toHaveURL(/\/worker\/me$/);

    const form = page.getByRole("form", {
      name: "Bank account for payouts",
      exact: true,
    });
    const accountName = form.getByLabel("Account name", { exact: true });
    const accountNumber = form.getByLabel("Bank account number", {
      exact: true,
    });
    const bankSave = form.getByRole("button", { name: "Save", exact: true });
    const unknownBranchError = form.getByText(
      "This bank / branch number doesn't exist. Please check it.",
    );
    const formatError = form.getByText(
      "Enter the bank account number as BB-bbbb-AAAAAAA-SSS, for example 00-0000-0000000-000 (digits only).",
    );
    const nameError = form.getByText(
      "Enter the account name (1–50 characters).",
    );
    // 「已保存」里的掩码（maskNzBankAccount 的形状：银行两位、后缀只留
    // 两位），以及提交 12-9999-0000001-00 之后不该出现的那一个。前面
    // Payout 用例给 worker-1 存过的 12-3456-0000001-000 的掩码只差后缀
    // 一位（…01-000），所以按整串精确匹配。
    const anyMask = page.getByText(/^\d{2}-••••-•••••\d{2}-\d{2}$/);
    const draftMask = page.getByText("12-••••-•••••01-00", {
      exact: true,
    });
    const savedLabel = page.getByText("Currently saved", { exact: true });
    const noneLabel = page.getByText("No bank account yet.");

    // 起点：等到卡片渲染出「未填写」或「已保存」、账号框是空的（已保存
    // 的账号不预填），记下掩码，再填。
    await expect(noneLabel.or(savedLabel)).toBeVisible();
    await expect(accountNumber).toHaveValue("");
    const hadSavedAccount = await savedLabel.isVisible();
    const masksBefore = await anyMask.allTextContents();
    expect(masksBefore).toHaveLength(hadSavedAccount ? 1 : 0);

    // 提交后的对照（两种语言各调一次，标签文案按语言传）：已保存的账户
    //（或「未填写」）原样不变，新账号的掩码没有出现。有已保存账户时先
    // 断言它的掩码恰好一处，后面的「不变」才不是空过。
    const expectSavedStateUnchanged = async (
      savedText: string,
      noneText: string,
    ) => {
      const saved = page.getByText(savedText, { exact: true });
      const none = page.getByText(noneText);
      if (hadSavedAccount) {
        await expect(saved).toBeVisible();
        await expect(none).toHaveCount(0);
        await expect(anyMask).toHaveCount(1);
      } else {
        await expect(none).toBeVisible();
        await expect(saved).toHaveCount(0);
        await expect(anyMask).toHaveCount(0);
      }
      expect(await anyMask.allTextContents()).toEqual(masksBefore);
      await expect(draftMask).toHaveCount(0);
    };

    // en：支行号不在登记范围内的账号提交后，错误文案只挂在账号字段下
    //（不是格式错误，户名字段没有错），两个框仍是刚填的值。
    await accountName.fill("Test Worker");
    await accountNumber.fill("12-9999-0000001-00");
    await bankSave.click();
    await expect(unknownBranchError).toHaveCount(1);
    await expect(unknownBranchError).toBeVisible();
    await expect(accountNumber).toHaveAttribute("aria-invalid", "true");
    await expect(accountName).not.toHaveAttribute("aria-invalid");
    await expect(formatError).toHaveCount(0);
    await expect(nameError).toHaveCount(0);
    await expect(accountName).toHaveValue("Test Worker");
    await expect(accountNumber).toHaveValue("12-9999-0000001-00");
    await expectSavedStateUnchanged("Currently saved", "No bank account yet.");
    // 整页截图（e2e/support/screenshot.ts）：票面要的报错状态。
    await fullPageScreenshot(
      page,
      "test-results/worker-me-1606-unknown-bank-branch-en.png",
    );

    // zh-CN：切语言会重新加载页面（400 的回显不在了），在中文表单上再
    // 提交一次同一个账号，文案是中文，其余断言同上。
    await switchLang(page, "zh-CN", "/worker/me");
    const zhHeading = page.getByRole("heading", {
      name: "收款银行账户",
      exact: true,
    });
    await expect(zhHeading).toBeVisible();
    try {
      const zhForm = page.getByRole("form", {
        name: "收款银行账户",
        exact: true,
      });
      const zhName = zhForm.getByLabel("收款户名", { exact: true });
      const zhNumber = zhForm.getByLabel("银行账号", { exact: true });
      const zhSave = zhForm.getByRole("button", { name: "保存", exact: true });
      const zhUnknownBranchError = zhForm.getByText(
        "这个银行 / 支行号不存在，请核对。",
      );
      await expect(zhNumber).toHaveValue("");
      await zhName.fill("Test Worker");
      await zhNumber.fill("12-9999-0000001-00");
      await zhSave.click();
      await expect(zhUnknownBranchError).toHaveCount(1);
      await expect(zhUnknownBranchError).toBeVisible();
      await expect(zhNumber).toHaveAttribute("aria-invalid", "true");
      await expect(zhName).not.toHaveAttribute("aria-invalid");
      await expect(zhName).toHaveValue("Test Worker");
      await expect(zhNumber).toHaveValue("12-9999-0000001-00");
      await expectSavedStateUnchanged("已保存的账户", "尚未填写银行账户。");
      await fullPageScreenshot(
        page,
        "test-results/worker-me-1606-unknown-bank-branch-zh-CN.png",
      );
    } finally {
      // 切回英文：后面的用例（#761 等）还在断言英文文案。
      await switchLang(page, "en", "/worker/me");
    }
    await expect(form).toBeVisible();
  });

  // #761（Credential 11b/11，「我的」页的「我的 Credential」链接与提醒
  // 标记）：/worker/me 的 PageHeader 下有「My credentials」链接。主链路
  // 跑到这里 #497 已给 worker-1 造了一条一年后到期的 verified
  // electrician（不在 30 天提醒期），链接旁不该出现「Needs attention」
  // 标记；提醒期的正反两态在路由测试里用假时钟覆盖（e2e 推不动系统
  // 时间）。单跑（-g 过滤）时 worker-1 没有 Credential，同样不提醒。
  test("Worker 设置页：「我的 Credential」链接进 credentials 页，无提醒时不出现标记（#761 #762）", async () => {
    const page = workerPage!;
    // 自带登录：单跑（-g 过滤）时前置登录用例被跳过，不登录会 302 到
    // /login（#651 同款）；主链路完整跑时再登一次无害。
    await login(page, WORKER_PHONE, "/worker/me");
    await page.goto("/worker/me");

    const link = page.getByRole("link", { name: "My credentials", exact: true });
    await expect(link).toHaveAttribute("href", "/worker/credentials");
    await expect(page.getByText("Needs attention")).toHaveCount(0);

    // 点击进 credentials 页：URL 与页面标题都切过去（标题与链接同名，
    // 用 heading role 定位区分）。
    await link.click();
    await expect(page).toHaveURL(/\/worker\/credentials$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "My credentials" }).first(),
    ).toBeVisible();

    // #762：credentials 页的外壳顶栏也切成本页标题（不再沿用「我的
    // 设置」），底栏仍高亮「我的」、「抢单」不高亮；header h1 限定在
    // 顶栏，与页面自己的 PageHeader 区分开。
    await expect(page.locator("header h1")).toHaveText("My credentials");
    const nav = page.locator("nav[aria-label]");
    await expect(
      nav.getByRole("link", { name: "Me", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    await expect(
      nav.getByRole("link", { name: "Jobs", exact: true }),
    ).not.toHaveAttribute("aria-current", "page");
  });

  // #489（Worker「我的」页的 Tier 卡片）：主链路跑到这里 worker-1 恰好
  // 一张 Job 已验收（第一张）——newcomer、1 单、暂无评分、并发上限 10
  // （e2e 编排按 #482 决定 A 把 newcomer 上限从默认 3 放宽到 10，卡片
  // 读的是实时规则）；下一档 skilled 还差 9 单、平均分需达到 4.0。前面
  // #589 的步骤是 worker-1 给 Requester 打分（被评方是 Requester），
  // 不进这张卡片（ratingSummaryFor 按 rateeId 聚合收到的评分）。
  // 卡片本身只读，不影响下面的资料表单。
  test("Worker 设置页：Tier 卡片显示当前档与升级缺口（#489）", async () => {
    const page = workerPage!;
    await page.goto("/worker/me");

    // 卡片外层 section 的可访问名称是「Tier」，按 region 圈出卡片再断言
    // 内容，避免整页文本误命中。
    const tierCard = page.getByRole("region", { name: "Tier", exact: true });
    await expect(tierCard).toContainText("Current tier");
    await expect(tierCard).toContainText("Newcomer");
    // 统计行的值按标签定位（已完成单数等多处都是「1」，整卡按文本找
    // 会命中多个元素）。
    // dd 在 Playwright 里不能按可访问名称取（definition 角色禁止命名），
    // 按「直接子 dt 整串等于标签」的那一行取它的 dd。
    const stat = (label: string) =>
      tierCard.locator(`div:has(> dt:text-is("${label}")) > dd`);
    await expect(stat("Completed jobs")).toHaveText("1");
    await expect(stat("Average rating")).toHaveText("No ratings yet");
    await expect(stat("Number of ratings")).toHaveText("0");
    await expect(stat("Concurrent job limit")).toHaveText("10");
    await expect(tierCard).toContainText("Next tier: Skilled");
    await expect(tierCard).toContainText("You still need to complete 9 more jobs");
    await expect(tierCard).toContainText("Your average rating needs to reach 4.0");
  });

  // Requester 给 Worker 的评分（#591，票面 Browser check）：验收后的 Job
  // 详情出现 1–5 评分表单（验收按钮只在待验收时出现，此时没有）；提交后
  // 表单换成「已评分」与数字，刷新不变。评 5 分；worker-1 在 #589 步已给
  // Requester 打过 3 分，两个方向的评分互不影响。必须放在上面 Tier 卡
  //（#489）之后：这步给 worker-1 名下落一条收到的评分，Tier 卡断言的是
  // 「暂无评分」。
  test("requester-1 验收后的工单详情：给 Worker 评分，提交后表单换成「已评分」（#591）", async () => {
    const page = requesterPage!;
    await page.goto(`/requester/jobs/${jobId}`);

    await expect(
      page.getByRole("heading", { name: "Rate the worker" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Confirm acceptance" }),
    ).toHaveCount(0);
    const options = page.getByRole("radio", { name: /^[1-5]$/ });
    await expect(options).toHaveCount(5);
    await options.nth(4).check();
    await page.getByRole("button", { name: "Submit rating" }).click();

    // 提交后重定向回详情：表单消失，「已评分」段落与数字出现（段落是
    // 「Rated」文案 + 数字的两个节点，用 toContainText 断言数字）。
    const rated = page.getByText("Rated");
    await expect(rated).toBeVisible();
    await expect(rated).toContainText("5");
    await expect(page.getByRole("radio")).toHaveCount(0);
    // 刷新后仍是数字、没有表单（一次不可改）。
    await page.reload();
    await expect(page.getByText("Rated")).toContainText("5");
    await expect(page.getByRole("radio")).toHaveCount(0);
  });

  // #620（Credential 4a/11，票面 Browser check）：Worker 自己的资质页。
  // 用 worker-2（自己的 context，早已登录）：主链路里 credential 记录只有
  // #497 给 worker-1 造的那条 verified，worker-2 的列表天然是空的——正好
  // 覆盖票面「页面显示没有记录」的空态；顺带断言 worker-1 的记录不出现
  // （「Worker 只能看到自己的记录」）。到期提醒 / 状态边界走路由测试的
  // 假时钟，不在这里造数据。
  test("Worker 资质页：空态，提交电工申请后列表出现 Under review（#620）", async () => {
    const page = worker2Page!;
    const response = await page.goto("/worker/credentials");
    expect(response?.status()).toBe(200);
    // #762 起外壳顶栏的 h1 也是本页标题：顶栏与页面 PageHeader 各一个。
    // Worker 外壳没有 <main> 可限定范围，直接断言恰好两个。
    await expect(
      page.getByRole("heading", { level: 1, name: "My credentials" }),
    ).toHaveCount(2);
    // 空态 + 隐私：没有 worker-1 的记录（记录卡标题是 h2，类型名还会出现在
    // 下拉 option 里，不能按整页文本找），也没有任何证件照片（无 img）。
    await expect(page.getByText("No credentials yet")).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 2, name: "Licensed Electrician" }),
    ).toHaveCount(0);
    await expect(page.locator("img")).toHaveCount(0);

    // 类型下拉只列启用的类型：预置的持牌电工在（停用与否由 #493 的步骤
    // 覆盖，跑到这里 Painting 类的启停不影响 credential 类型）。
    const type = page.getByLabel("Credential type");
    await expect(
      type.locator("option", { hasText: "Licensed Electrician" }),
    ).toHaveCount(1);

    // 提交一条申请（电工 + 执照号 + jpg 证件照，票面 Browser check 的
    // 输入）：302 回本页后列表出现一行 Under review，空态消失。
    await type.selectOption("electrician");
    await page.getByLabel("Licence number", { exact: true }).fill("EW 123456");
    await page.getByLabel("ID photo").setInputFiles(PLACEHOLDER_JPEG_PHOTO);
    await page.getByRole("button", { name: "Submit application" }).click();
    // 卡片是带可访问名称的 region（#730：section + aria-label=类型名），
    // 按 role 定位、不依赖 DOM 层级（EW 123456 还出现在表单的 helper
    // 文案里，不能按整页文本找；到这一步 worker-2 只有一张电工卡片，
    // 可访问名称不重复）。
    const card = page.getByRole("region", { name: "Licensed Electrician" });
    await expect(card).toContainText("Under review");
    await expect(card).toContainText("EW 123456");
    await expect(page.getByText("No credentials yet")).toHaveCount(0);
    // 提交成功后页面仍不显示证件照片（照片只给 Operator 看，#14 决定 4）。
    await expect(page.locator("img")).toHaveCount(0);
  });

  // #621（Credential 4b/11，票面 Browser check）：申请表单的逐项错误
  // 提示与提交成功后清空。顺着上一步（#620）的状态做：worker-2 刚成功
  // 提交了一条电工申请。
  test("Worker 资质页：表单逐项错误与提交成功后清空（#621）", async () => {
    const page = worker2Page!;
    const type = page.getByLabel("Credential type");
    const licence = page.getByLabel("Licence number", { exact: true });
    const photo = page.getByLabel("ID photo");

    // 上一步刚成功提交：表单已清空（#621 验收标准 2），可以直接再提交。
    await expect(licence).toHaveValue("");
    await expect(photo).toHaveValue("");

    // 同一类型再提交：duplicatePending 的表单级错误（role="alert"），
    // 校验失败不清空，执照号保留用户输入，列表仍只有一条电工记录。
    await type.selectOption("electrician");
    await licence.fill("EW 654321");
    await photo.setInputFiles(PLACEHOLDER_JPEG_PHOTO);
    await page.getByRole("button", { name: "Submit application" }).click();
    await expect(page.getByRole("alert")).toContainText(
      "You already have an application of this type under review",
    );
    await expect(licence).toHaveValue("EW 654321");
    await expect(
      page.getByRole("heading", { level: 2, name: "Licensed Electrician" }),
    ).toHaveCount(1);

    // 非法执照号（EW/123，斜杠不在白名单）：licenceInvalid 显示在执照号
    // 字段下（不再有表单级 role="alert"），输入保留，列表不变。
    await type.selectOption("plumber");
    await licence.fill("EW/123");
    await photo.setInputFiles(PLACEHOLDER_JPEG_PHOTO);
    await page.getByRole("button", { name: "Submit application" }).click();
    await expect(
      page.getByText("letters, numbers, spaces and hyphens"),
    ).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(licence).toHaveValue("EW/123");
    await expect(
      page.getByRole("heading", { level: 2, name: "Licensed Plumber" }),
    ).toHaveCount(0);

    // 照片不是图片（.txt 绕过 accept 限制，setInputFiles 不受 accept 约束）：
    // photoNotImage 显示在照片字段下，列表不变。
    await licence.fill("PL 1");
    await photo.setInputFiles({
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("not an image"),
    });
    await page.getByRole("button", { name: "Submit application" }).click();
    await expect(
      page.getByText("must be a JPG, PNG, WebP or HEIC image"),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 2, name: "Licensed Plumber" }),
    ).toHaveCount(0);
  });

  // 内容翻译（#807，票面 Browser check）：中文标题 / 描述 / 完工说明的
  // 单，英文界面的 Worker 与 Requester 打开三个详情页。E2E 的翻译上游
  // 是回 503 的桩（#1359），译文一律缺失：标题、描述、完工说明都只
  // 显示中文原文，不出现「机器翻译」标记和「查看原文」入口（#806 聊天
  // 消息同口径）。有译文时的显示由路由测试（mock translator）与 render
  // 测试覆盖，e2e 只锁上游失败的回落。放最后：新发的单不进前面用例的
  // 列表与统计断言；用 worker-2 抢单，不占 worker-1 的并发名额。
  test("中文内容的 Job：三个详情页显示中文原文，无翻译标记（#807）", async () => {
    const zhJob = await publishE2eJob(
      "requester-1",
      "搬运两张沙发到新公寓",
      "general-repair",
      undefined,
      { text: "需要把两张双人沙发从二楼搬到楼下的货车。", lang: "zh-CN" },
    );

    // Worker 的 Job 详情：标题（h2）与描述都是中文原文。
    const worker = worker2Page!;
    await worker.goto(`/worker/jobs/${zhJob.id}`);
    await expect(
      worker.getByRole("heading", { name: "搬运两张沙发到新公寓" }),
    ).toBeVisible();
    await expect(
      worker.getByText("需要把两张双人沙发从二楼搬到楼下的货车。"),
    ).toBeVisible();
    await expect(worker.getByText("Machine translated")).toHaveCount(0);
    await expect(worker.getByText("Show original")).toHaveCount(0);

    // 抢单 + 签到后交中文完工说明（夹具直调，lang 标 zh-CN）。
    const assignment = await grabAndCheckIn("worker-2", zhJob.id);
    await submitEvidence("worker-2", assignment.id, {
      text: "两张沙发已经搬完，没有刮伤。",
      lang: "zh-CN",
    });

    // Worker 的 Assignment 详情：标题与完工说明都是中文原文。
    await worker.goto(`/worker/assignments/${assignment.id}`);
    await expect(
      worker.getByRole("heading", { name: "搬运两张沙发到新公寓" }),
    ).toBeVisible();
    await expect(worker.getByText("两张沙发已经搬完，没有刮伤。")).toBeVisible();
    await expect(worker.getByText("Machine translated")).toHaveCount(0);
    await expect(worker.getByText("Show original")).toHaveCount(0);

    // Requester 的验收区：完工说明中文原文。
    const requester = requesterPage!;
    await requester.goto(`/requester/jobs/${zhJob.id}`);
    await expect(requester.getByText("两张沙发已经搬完，没有刮伤。")).toBeVisible();
    await expect(requester.getByText("Machine translated")).toHaveCount(0);
    await expect(requester.getByText("Show original")).toHaveCount(0);
  });

  // 内容翻译（#2682，票面 Browser check）：发单方工单列表的标题按阅读
  // 者语言显示译文，与详情页同口径。中文单的标题译文直接预置进
  // content_translations（上游是回 503 的桩，#1359；写法同 #2476 的
  // Worker 列表用例），requester-1 用英文界面打开列表：标题链接显示
  // 缓存里的英文译文（桌面视口只有 PC 表格的链接可见），不显示中文
  // 原文；详情页标题是同一条译文。切中文后列表显示原文。没有缓存译文
  // 的中文单照常显示原文、页面正常渲染（上游 503 不进错误边界）。结束
  // 删掉缓存、切回英文；新发的单放这里，不进前面用例的列表与统计断言。
  test("requester 列表：标题显示缓存里的译文且与详情页一致，无缓存时照常显示原文（#2682）", async () => {
    const page = requesterPage!;
    const cachedJob = await publishE2eJob(
      "requester-1",
      "E2E 装修垃圾清运",
      "general-repair",
      undefined,
      { text: "清运两袋装修垃圾。", lang: "zh-CN" },
    );
    const bareJob = await publishE2eJob(
      "requester-1",
      "E2E 阳台栏杆除锈",
      "general-repair",
      undefined,
      { text: "给阳台栏杆除锈刷漆。", lang: "zh-CN" },
    );
    const translated = "[E2E] renovation waste removal";
    const sourceHash = sourceHashOf({ text: "E2E 装修垃圾清运", lang: "zh-CN" });
    await pool.query(
      `insert into content_translations (source_hash, target_lang, translated, created_at)
       values ($1, 'en', $2, now())
       on conflict (source_hash, target_lang) do update set translated = excluded.translated`,
      [sourceHash, translated],
    );
    try {
      // requester-1 默认英文界面（列表标题链接：桌面视口下 PC 表格里
      // 恰好一个，手机卡片 md:hidden 不进可访问树）。单跑（--grep 过滤）
      // 时落在 /login 才补登录（写法同 #1595 / #1177 用例）。
      await page.goto("/requester/jobs");
      if (page.url().includes("/login")) {
        await login(page, REQUESTER_PHONE, "/requester/jobs");
      }
      const cachedLink = page.getByRole("link", { name: translated });
      await expect(cachedLink).toHaveCount(1);
      await expect(cachedLink).toHaveAttribute(
        "href",
        `/requester/jobs/${cachedJob.id}`,
      );
      await expect(page.getByText("E2E 装修垃圾清运")).toHaveCount(0);

      // 详情页同一标题：与列表完全相同的译文（同一 sourceHash、同一条
      // 缓存）。
      await page.goto(`/requester/jobs/${cachedJob.id}`);
      await expect(
        page.getByRole("heading", { name: translated }),
      ).toBeVisible();
      // #3303（JOB-052）：标题是机翻内容时，标题后带「Machine translated」
      // 标记（只有标题有缓存译文，描述没有，标记仍在 h1 里）。
      await expect(
        page
          .getByRole("heading", { level: 1 })
          .getByText("Machine translated", { exact: true }),
      ).toBeVisible();

      // 没有缓存译文的中文单（上游 503）：列表照常显示中文原文，页面
      // 正常渲染（「My jobs」标题还在，没有错误边界）。
      await page.goto("/requester/jobs");
      const bareLink = page.getByRole("link", { name: "E2E 阳台栏杆除锈" });
      await expect(bareLink).toHaveCount(1);
      await expect(bareLink).toHaveAttribute(
        "href",
        `/requester/jobs/${bareJob.id}`,
      );
      await expect(
        page.getByRole("heading", { level: 1, name: "My jobs" }),
      ).toBeVisible();

      // 切中文：列表显示中文原文，不出现英文译文。getByText 会同时命中
      // PC 表格与隐藏手机卡片两处，按链接的可访问名限定在表格里。
      await switchLang(page, "zh-CN", "/requester/jobs");
      await expect(
        page.getByRole("table").getByRole("link", { name: "E2E 装修垃圾清运" }),
      ).toBeVisible();
      await expect(page.getByText(translated)).toHaveCount(0);
    } finally {
      await pool.query(
        `delete from content_translations where source_hash = $1 and target_lang = 'en'`,
        [sourceHash],
      );
      await switchLang(page, "en", "/requester/jobs");
    }
    // 缓存删掉后英文界面回落中文原文（失败的译文不写缓存）。
    await expect(
      page.getByRole("table").getByRole("link", { name: "E2E 装修垃圾清运" }),
    ).toBeVisible();
  });

  // 内容翻译（#3373，票面验收标准 2）：机翻标记与「Show original」按
  // 字段判断。只给标题预置缓存译文（写法同 #2682），描述走回 503 的
  // 翻译桩（#1359）拿不到译文：Requester 详情页 h1 有标记，标题下方
  // 的「Show original」展开中文原标题；描述卡只有中文原文——无标记、
  // 无「Show original」（iPhone 15 截图为证）。Worker 的抢单详情 h2
  // 同样带标记、描述区同样干净。放最后：新发的单不进前面用例的列表
  // 与统计断言；结束删掉缓存。
  test("描述未翻译：只有标题带机翻标记和「Show original」，描述区只显示原文（#3373）", async ({
    browser,
  }) => {
    const title = "E2E 拆装书柜";
    const text = "把书柜拆成板子再搬进车库组装。";
    const translated = "[E2E] disassemble and assemble a bookcase";
    const job = await publishE2eJob(
      "requester-1",
      title,
      "general-repair",
      undefined,
      { text, lang: "zh-CN" },
    );
    const sourceHash = sourceHashOf({ text: title, lang: "zh-CN" });
    await pool.query(
      `insert into content_translations (source_hash, target_lang, translated, created_at)
       values ($1, 'en', $2, now())
       on conflict (source_hash, target_lang) do update set translated = excluded.translated`,
      [sourceHash, translated],
    );
    // iPhone 15（393×852、DPR 3）：票面指定的截图视口，写法同
    // distance-and-ban-display 的 DEVICES。
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      viewport: { width: 393, height: 852 },
      deviceScaleFactor: 3,
    });
    try {
      const page = await context.newPage();
      await login(page, REQUESTER_PHONE, `/requester/jobs/${job.id}`);

      // h1：英文译文 + 机翻标记（标记在 heading 里）。
      const h1 = page.getByRole("heading", { level: 1 });
      await expect(h1).toContainText(translated);
      await expect(
        h1.getByText("Machine translated", { exact: true }),
      ).toBeVisible();
      // 标题自己的「Show original」在页面上恰好一个，收起时中文标题
      // 不可见，展开后是原标题——证明它属于标题字段，不在描述卡里。
      const showOriginal = page.getByText("Show original", { exact: true });
      await expect(showOriginal).toHaveCount(1);
      await expect(page.getByText(title)).toBeHidden();
      await showOriginal.click();
      await expect(page.getByText(title)).toBeVisible();

      // 描述卡：只有中文原文（上游 503 没译文），无标记、无第二个
      //「Show original」。#3373 之前描述卡挂着标题的标记和展开区，
      // 被误读成描述是机翻。截这一屏作验收标准 2 的图。
      await expect(page.getByText(text)).toBeVisible();
      await expect(page.getByText("Machine translated")).toHaveCount(1);
      await expect(page.getByText("Show original")).toHaveCount(1);
      const requesterShot = "test-results/requester-3373-title-only-iphone15.png";
      await page.screenshot({ path: requesterShot });
      expect(await pngSize(requesterShot)).toEqual({ width: 393 * 3, height: 852 * 3 });

      // Worker 的抢单详情：h2 带标记；描述区只有中文原文，标记与
      //「Show original」仍只有标题那一处。
      const worker = await context.newPage();
      await login(worker, WORKER2_PHONE, `/worker/jobs/${job.id}`);
      const h2 = worker.getByRole("heading", { level: 2 });
      await expect(h2).toHaveCount(1);
      await expect(h2).toContainText(translated);
      await expect(
        h2.getByText("Machine translated", { exact: true }),
      ).toBeVisible();
      await expect(worker.getByText(text)).toBeVisible();
      await expect(worker.getByText("Machine translated")).toHaveCount(1);
      await expect(worker.getByText("Show original")).toHaveCount(1);
      const workerShot = "test-results/worker-3373-title-only-iphone15.png";
      await worker.screenshot({ path: workerShot });
      expect(await pngSize(workerShot)).toEqual({ width: 393 * 3, height: 852 * 3 });
    } finally {
      await pool.query(
        `delete from content_translations where source_hash = $1 and target_lang = 'en'`,
        [sourceHash],
      );
      await context.close();
    }
  });

  // 标题单独识别语言（#3677，#3648 拆 2，票面 Browser check）：英文标题、
  // 中文描述的单，Worker 抢单详情的标题按标题自己的语言（en）翻译，不再
  // 沿用描述的 zh-CN。上游是回 503 的桩（#1359），译文预置进
  // content_translations：以 en 为源、目标 zh-CN 的一条是正确译文；另预置
  // 「误把标题当 zh-CN、翻成 en」才会命中的一条作反证——en Worker 看到它
  // 就说明还在沿用描述语言。en Worker：h2 是英文原标题、没有「Machine
  // translated」；切 zh-CN：h2 是中文译文并带「机器翻译」。结束删缓存、
  // 切回英文；新发的单放这里，不进前面用例的列表与统计断言。
  test("Worker 抢单详情：英文标题、中文描述的单按标题语言翻译，en Worker 不挂机翻标记（#3677）", async ({
    browser,
  }) => {
    const title = "E2E Fix the garden gate latch";
    const text = "后院木门的门闩松了，需要重新固定并调整门铰链。";
    const zhTitle = "[E2E] 修理花园门闩";
    const wrongEn = "[E2E] title treated as Chinese";
    const job = await publishE2eJob(
      "requester-1",
      title,
      "general-repair",
      undefined,
      { text, lang: "zh-CN" },
    );
    const enSourceHash = sourceHashOf({ text: title, lang: "en" });
    const zhSourceHash = sourceHashOf({ text: title, lang: "zh-CN" });
    const upsert = `insert into content_translations (source_hash, target_lang, translated, created_at)
       values ($1, $2, $3, now())
       on conflict (source_hash, target_lang) do update set translated = excluded.translated`;
    await pool.query(upsert, [enSourceHash, "zh-CN", zhTitle]);
    await pool.query(upsert, [zhSourceHash, "en", wrongEn]);
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const worker = await context.newPage();
      await login(worker, WORKER2_PHONE, `/worker/jobs/${job.id}`);
      await switchLang(worker, "en", `/worker/jobs/${job.id}`);

      // en Worker：英文原标题，无机翻标记，反证译文不出现。
      const h2 = worker.getByRole("heading", { level: 2 });
      await expect(h2).toHaveCount(1);
      await expect(h2).toContainText(title);
      await expect(worker.getByText(text)).toBeVisible();
      await expect(worker.getByText("Machine translated")).toHaveCount(0);
      await expect(worker.getByText("Show original")).toHaveCount(0);
      await expect(worker.getByText(wrongEn)).toHaveCount(0);

      // zh-CN Worker：标题是以 en 为源的中文译文，标题旁带「机器翻译」。
      await switchLang(worker, "zh-CN", `/worker/jobs/${job.id}`);
      await expect(h2).toContainText(zhTitle);
      await expect(h2.getByText("机器翻译", { exact: true })).toBeVisible();
      await expect(worker.getByText("机器翻译")).toHaveCount(1);
    } finally {
      await pool.query(
        `delete from content_translations
         where (source_hash = $1 and target_lang = 'zh-CN')
            or (source_hash = $2 and target_lang = 'en')`,
        [enSourceHash, zhSourceHash],
      );
      const page = context.pages()[0];
      if (page !== undefined) await switchLang(page, "en", "/worker");
      await context.close();
    }
  });

  // 机翻译文对照原文规整（#3742，#3648 拆 6，I18N-012/018，票面 Browser
  // check）：上游是回 503 的桩（#1359），把真实 Google 翻译的「问题输出」
  // 原样预置进 content_translations，走缓存命中路径的规整（命中时也规整、
  // 不回写）。I18N-012：中文标题、en Worker，缓存里是首字母小写且末尾多
  // 句号的译文，h2 显示首字母大写、无句号，并带「Machine translated」。
  // I18N-018：标题「Clear the gutters <b>now</b>」、zh-CN Worker，缓存里
  // 是丢了开头 <b> 的「立即清理屋檐排水沟</b>」，h2 里不出现单独的 </b>，
  // 也没有真的 <b> 元素；展开「查看原文」是字面的原标题。iPhone 15 视口。
  // 结束删缓存、切回英文；新发的单放这里，不进前面用例的列表与统计断言。
  test("Worker 抢单详情：机翻标题对照原文规整——en 首字母大写去多余句号、不显示残缺标签（#3742）", async ({
    browser,
  }) => {
    const zhTitle = "修剪院子里的树篱并清理落叶";
    const enTitle = "Clear the gutters <b>now</b>";
    const zhJob = await publishE2eJob(
      "requester-1",
      zhTitle,
      "general-repair",
      undefined,
      { text: "院子里的树篱需要修剪整齐，落叶扫起来装袋带走。", lang: "zh-CN" },
    );
    const enJob = await publishE2eJob(
      "requester-1",
      enTitle,
      "general-repair",
      undefined,
      { text: "Clear leaves out of the front and back gutters.", lang: "en" },
    );
    const zhSourceHash = sourceHashOf({ text: zhTitle, lang: "zh-CN" });
    const enSourceHash = sourceHashOf({ text: enTitle, lang: "en" });
    const upsert = `insert into content_translations (source_hash, target_lang, translated, created_at)
       values ($1, $2, $3, now())
       on conflict (source_hash, target_lang) do update set translated = excluded.translated`;
    await pool.query(upsert, [
      zhSourceHash,
      "en",
      "trim the hedges in the yard and clear away the fallen leaves.",
    ]);
    await pool.query(upsert, [enSourceHash, "zh-CN", "立即清理屋檐排水沟</b>"]);
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      viewport: { width: 393, height: 852 },
      deviceScaleFactor: 3,
    });
    try {
      const worker = await context.newPage();
      await login(worker, WORKER2_PHONE, `/worker/jobs/${zhJob.id}`);
      await switchLang(worker, "en", `/worker/jobs/${zhJob.id}`);

      // I18N-012：首字母大写、末尾没有多出的句号，带机翻标记。
      const h2 = worker.getByRole("heading", { level: 2 });
      await expect(h2).toHaveCount(1);
      await expect(
        h2.getByText("Machine translated", { exact: true }),
      ).toBeVisible();
      await expect(h2).toHaveText(
        "Trim the hedges in the yard and clear away the fallen leavesMachine translated",
      );
      await worker.screenshot({
        path: "test-results/worker-3742-i18n012-iphone15.png",
      });

      // I18N-018：zh-CN Worker 看英文标题，残缺的 </b> 被删掉。
      await switchLang(worker, "zh-CN", `/worker/jobs/${enJob.id}`);
      await expect(h2.getByText("机器翻译", { exact: true })).toBeVisible();
      await expect(h2).toHaveText("立即清理屋檐排水沟机器翻译");
      await expect(h2).not.toContainText("<b>");
      await expect(h2).not.toContainText("</b>");
      await expect(h2.locator("b")).toHaveCount(0);
      // 原标题按字面文本显示（没有真的加粗元素）。
      await worker.getByText("查看原文", { exact: true }).click();
      await expect(worker.getByText(enTitle, { exact: true })).toBeVisible();
      await expect(worker.locator("body b")).toHaveCount(0);
      await worker.screenshot({
        path: "test-results/worker-3742-i18n018-iphone15.png",
      });

      // 命中时只规整显示、不回写：缓存里仍是上游原样的译文。
      const cached = await pool.query<{ translated: string }>(
        `select translated from content_translations
         where source_hash = $1 and target_lang = 'zh-CN'`,
        [enSourceHash],
      );
      expect(cached.rows[0]?.translated).toBe("立即清理屋檐排水沟</b>");
    } finally {
      await pool.query(
        `delete from content_translations
         where (source_hash = $1 and target_lang = 'en')
            or (source_hash = $2 and target_lang = 'zh-CN')`,
        [zhSourceHash, enSourceHash],
      );
      const page = context.pages()[0];
      if (page !== undefined) await switchLang(page, "en", "/worker");
      await context.close();
    }
  });

  // 标题单独识别语言（#3679，#3648 拆 3）：Requester 端同口径——英文标题、
  // 中文描述的单，发单方工单列表与 Job 详情的标题按标题自己的语言（en）
  // 翻译。上游是回 503 的桩（#1359），译文预置进 content_translations
  //（写法同上面 #3677 的 Worker 用例）：以 en 为源、目标 zh-CN 的一条是
  // 正确译文；「误把标题当 zh-CN、翻成 en」才会命中的一条作反证。en
  // Requester：列表链接与详情 h1 都是英文原标题、没有「Machine
  // translated」；切 zh-CN：列表链接与 h1 是中文译文，h1 带「机器翻译」。
  // 结束删缓存、切回英文；新发的单放这里，不进前面用例的列表与统计断言。
  test("Requester 列表与详情：英文标题、中文描述的单按标题语言翻译，en Requester 不挂机翻标记（#3679）", async ({
    browser,
  }) => {
    const title = "E2E Replace the laundry tap washer";
    const text = "洗衣房的水龙头一直滴水，需要更换垫圈。";
    const zhTitle = "[E2E] 更换洗衣房水龙头垫圈";
    const wrongEn = "[E2E] requester title treated as Chinese";
    const job = await publishE2eJob(
      "requester-1",
      title,
      "general-repair",
      undefined,
      { text, lang: "zh-CN" },
    );
    const enSourceHash = sourceHashOf({ text: title, lang: "en" });
    const zhSourceHash = sourceHashOf({ text: title, lang: "zh-CN" });
    const upsert = `insert into content_translations (source_hash, target_lang, translated, created_at)
       values ($1, $2, $3, now())
       on conflict (source_hash, target_lang) do update set translated = excluded.translated`;
    await pool.query(upsert, [enSourceHash, "zh-CN", zhTitle]);
    await pool.query(upsert, [zhSourceHash, "en", wrongEn]);
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await context.newPage();
      await login(page, REQUESTER_PHONE, "/requester/jobs");
      await switchLang(page, "en", "/requester/jobs");

      // en 列表：PC 表格里的标题链接是英文原文，反证译文不出现。
      const enLink = page
        .getByRole("table")
        .getByRole("link", { name: title, exact: true });
      await expect(enLink).toHaveAttribute("href", `/requester/jobs/${job.id}`);
      await expect(page.getByText(wrongEn)).toHaveCount(0);

      // en 详情：h1 是英文原标题，没有机翻标记（描述上游 503，也没有）。
      await page.goto(`/requester/jobs/${job.id}`);
      const h1 = page.getByRole("heading", { level: 1 });
      await expect(h1).toContainText(title);
      await expect(page.getByText(text)).toBeVisible();
      await expect(page.getByText("Machine translated")).toHaveCount(0);
      await expect(page.getByText(wrongEn)).toHaveCount(0);

      // zh-CN 详情：h1 是以 en 为源的中文译文，标题旁带「机器翻译」。
      await switchLang(page, "zh-CN", `/requester/jobs/${job.id}`);
      await expect(h1).toContainText(zhTitle);
      await expect(h1.getByText("机器翻译", { exact: true })).toBeVisible();
      await expect(page.getByText("机器翻译")).toHaveCount(1);

      // zh-CN 列表：标题链接是同一条中文译文，不再显示英文原文。
      await page.goto("/requester/jobs");
      const zhLink = page
        .getByRole("table")
        .getByRole("link", { name: zhTitle, exact: true });
      await expect(zhLink).toHaveAttribute("href", `/requester/jobs/${job.id}`);
      await expect(
        page.getByRole("table").getByRole("link", { name: title, exact: true }),
      ).toHaveCount(0);
    } finally {
      await pool.query(
        `delete from content_translations
         where (source_hash = $1 and target_lang = 'zh-CN')
            or (source_hash = $2 and target_lang = 'en')`,
        [enSourceHash, zhSourceHash],
      );
      const page = context.pages()[0];
      if (page !== undefined) await switchLang(page, "en", "/requester/jobs");
      await context.close();
    }
  });

  // UAT4 X1 / X7（#2806，票面 Browser check）：用户内容按文字识别原文语
  // 言。UI 发布要真去 Stripe 建 PaymentIntent，e2e 发不了（发单 action 的
  // 识别由 app/routes/requester.jobs.new.test.ts 覆盖），这里照 action 的
  // 写法用 detectContentLang(标题 + "\n" + 描述, 界面语言 en) 定语言，经
  // 夹具发一张中文单：存下来是 zh-CN。为了让「没有机器翻译」可区分，把
  // 「误记成 en 才会命中」的中文译文预置进 content_translations：语言记
  // 对了就不查缓存、只显示原文。中文界面下 Requester 详情页、Worker 详
  // 情页都显示原文，没有「机器翻译」「查看原文」。导航：中文界面桌面顶
  // 栏与手机底栏显示「企业」，iPhone 15（393×852）、Pixel 8（412×915）
  // 下底栏标签单行、不截断；切回英文是「Organization」。
  test("中文内容按文字识别为 zh-CN，中文界面不显示机器翻译；Requester 导航中文为「企业」（#2806）", async () => {
    const requester = requesterPage!;
    // 用 worker-2：worker-1 的资料在 #384 里已改成只剩第一个 Category，
    // general-repair 的单对它不可见（详情页 404）；同 #807 用例。
    const worker = worker2Page!;
    const title = "E2E 修理厨房水龙头";
    const text = "厨房水槽下面的水龙头一直滴水，需要更换垫圈。";
    const lang = detectContentLang(`${title}\n${text}`, "en");
    expect(lang).toBe("zh-CN");
    const job = await publishE2eJob(
      "requester-1",
      title,
      "general-repair",
      undefined,
      { text, lang },
    );
    expect(job.description.lang).toBe("zh-CN");
    const wrongHashes = [title, text].map((source) =>
      sourceHashOf({ text: source, lang: "en" }),
    );
    for (const [index, sourceHash] of wrongHashes.entries()) {
      await pool.query(
        `insert into content_translations (source_hash, target_lang, translated, created_at)
         values ($1, 'zh-CN', $2, now())
         on conflict (source_hash, target_lang) do update set translated = excluded.translated`,
        [sourceHash, `【E2E 误判译文 ${index}】`],
      );
    }
    const originalViewport = requester.viewportSize();
    try {
      await requester.goto("/requester/jobs");
      if (requester.url().includes("/login")) {
        await login(requester, REQUESTER_PHONE, "/requester/jobs");
      }
      await switchLang(requester, "zh-CN", `/requester/jobs/${job.id}`);
      await expect(
        requester.getByRole("heading", { level: 1, name: title }),
      ).toBeVisible();
      await expect(requester.getByText(text)).toBeVisible();
      await expect(requester.getByText("机器翻译")).toHaveCount(0);
      await expect(requester.getByText("查看原文")).toHaveCount(0);
      await expect(requester.getByText(/E2E 误判译文/)).toHaveCount(0);

      // 桌面顶栏与手机底栏（桌面视口下底栏隐藏，按 aria-label 定位）。
      const desktopNav = requester.getByRole("navigation", {
        name: t("zh-CN", "requester.shell.navLabel"),
      });
      await expect(
        desktopNav.getByRole("link", { name: "企业", exact: true }),
      ).toHaveAttribute("href", "/requester/organizations");
      const mobileOrgLink = requester.locator(
        `nav[aria-label="${t("zh-CN", "requester.shell.mobileNavLabel")}"] a[href="/requester/organizations"]`,
      );
      await expect(mobileOrgLink).toHaveText("企业");
      for (const viewport of [
        { width: 393, height: 852 },
        { width: 412, height: 915 },
      ]) {
        await requester.setViewportSize(viewport);
        await expect(mobileOrgLink).toBeVisible();
        // 单行、不截断：标签文字节点的高度不超过一行行高，内容宽度不超
        // 出盒子。
        const metrics = await mobileOrgLink.evaluate((link) => {
          const label = [...link.querySelectorAll("*")].find(
            (el) => el.children.length === 0 && el.textContent?.trim() === "企业",
          ) as HTMLElement | undefined;
          if (!label) return undefined;
          const style = getComputedStyle(label);
          return {
            height: label.getBoundingClientRect().height,
            lineHeight: parseFloat(style.lineHeight),
            scrollWidth: label.scrollWidth,
            clientWidth: label.clientWidth,
          };
        });
        expect(metrics).toBeDefined();
        expect(metrics!.height).toBeLessThanOrEqual(metrics!.lineHeight + 1);
        expect(metrics!.scrollWidth).toBeLessThanOrEqual(metrics!.clientWidth);
      }
      if (originalViewport) await requester.setViewportSize(originalViewport);

      // 单跑（--grep 过滤）时 Worker 页还没打开过，落在 /login 才补登录。
      await worker.goto("/worker/jobs");
      if (worker.url().includes("/login")) {
        await login(worker, WORKER2_PHONE, "/worker/jobs");
      }
      await switchLang(worker, "zh-CN", `/worker/jobs/${job.id}`);
      await expect(worker.getByText(text)).toBeVisible();
      await expect(worker.getByText("机器翻译")).toHaveCount(0);
      await expect(worker.getByText("查看原文")).toHaveCount(0);
      await expect(worker.getByText(/E2E 误判译文/)).toHaveCount(0);
    } finally {
      if (originalViewport) await requester.setViewportSize(originalViewport);
      await pool.query(
        `delete from content_translations where source_hash = any($1) and target_lang = 'zh-CN'`,
        [wrongHashes],
      );
      await switchLang(worker, "en", "/worker/jobs");
      await switchLang(requester, "en", "/requester/jobs");
    }
    // 英文界面：导航仍是「Organization」。
    await expect(
      requester
        .getByRole("navigation", { name: "Requester main navigation" })
        .getByRole("link", { name: "Organization", exact: true }),
    ).toHaveAttribute("href", "/requester/organizations");
    await expect(
      requester.locator(
        'nav[aria-label="Requester mobile navigation"] a[href="/requester/organizations"]',
      ),
    ).toHaveText("Organization");
  });

  // #839（票面 Browser check）：运营后台的只读 Job 列表与状态筛选。
  // operator-2 在上面 Tier 用例里已登录（发码 60 秒限频，整场只登录一
  // 次），直接复用会话。放最后：新发的单不进前面用例的列表与统计断
  // 言；用 worker-2 抢单，不占 worker-1 的并发名额（写法同上一条中文
  // 内容用例）。
  test("Operator Job 列表：全部 / 可抢 / 进行中筛选（#839）", async () => {
    const page = operatorPage!;
    const openJob = await publishE2eJob(
      "requester-1",
      "E2E operator list open job",
    );
    const goingJob = await publishE2eJob(
      "requester-1",
      "E2E operator list going job",
    );
    await grabAndCheckIn("worker-2", goingJob.id);

    // 列表页：标题、表头齐全，两张新单都在（All 是默认筛选）。
    await page.goto("/operator/jobs");
    await expect(
      page.getByRole("heading", { level: 1, name: "Jobs" }),
    ).toBeVisible();
    for (const header of [
      "Title",
      "Category",
      "Location",
      "Time Window",
      "Job price",
      "Status",
      "Worker",
    ]) {
      await expect(
        page.getByRole("columnheader", { name: header, exact: true }),
      ).toBeVisible();
    }
    const openRow = page.getByRole("row", {
      name: /E2E operator list open job/,
    });
    const goingRow = page.getByRole("row", {
      name: /E2E operator list going job/,
    });
    await expect(openRow).toBeVisible();
    // open 的单没人接：Worker 列是 Not assigned。
    await expect(openRow).toContainText("Not assigned");
    await expect(goingRow).toContainText("Assigned");

    // 筛选 Open：只剩可抢的单（checkedIn 的那张不在），链接带
    // aria-current。
    await page
      .getByRole("navigation", { name: "Filter by status" })
      .getByRole("link", { name: "Open" })
      .click();
    await expect(page).toHaveURL(/\/operator\/jobs\?status=open$/);
    await expect(
      page.getByRole("link", { name: "Open", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    await expect(openRow).toBeVisible();
    await expect(goingRow).toHaveCount(0);

    // 筛选 In progress：checkedIn 的那张在，open 的不在。
    await page
      .getByRole("navigation", { name: "Filter by status" })
      .getByRole("link", { name: "In progress" })
      .click();
    await expect(page).toHaveURL(/\/operator\/jobs\?status=inProgress$/);
    await expect(goingRow).toBeVisible();
    await expect(openRow).toHaveCount(0);

    // 白名单外的 ?status= 回落 All：两张都在。
    await page.goto("/operator/jobs?status=bogus");
    await expect(openRow).toBeVisible();
    await expect(goingRow).toBeVisible();
  });

  // #3087（票面 Browser check 的沉淀）：运营 Job 列表服务端分页。operator-2
  // （general）复用整场的会话，掉线才重登。库里不够 51 张单时补足：补的单
  // 挂在专用 Requester 名下、状态 cancelled、publishedAt 在 2020 年逐张
  // 递增——不进 Worker 可抢列表和别的 Requester 页，也不把后面各 spec
  // 新发的单挤出第 1 页（每页条数仍是 50，不改）。
  test("Operator Job 列表：?page= 分页条显示页码与总数，上一页与切换筛选回第 1 页（#3087）", async () => {
    const page = operatorPage!;
    await page.goto("/operator/jobs");
    if (page.url().includes("/login")) {
      await login(page, "+64210000005", "/operator/jobs");
    }

    const missing = 51 - (await rawRepo.listJobs()).length;
    if (missing > 0) {
      if ((await repo.getUser(PAGER_FILLER_REQUESTER.id)) === undefined) {
        await repo.createUser(PAGER_FILLER_REQUESTER);
      }
      const base = Date.UTC(2020, 0, 1);
      for (let i = 0; i < missing; i++) {
        const publishedAt = new Date(base + i * 60 * 1000);
        await rawRepo.saveJob({
          requesterId: PAGER_FILLER_REQUESTER.id,
          title: `E2E pager filler job ${i + 1}`,
          description: { text: "Filler job for operator pagination.", lang: "en" },
          price: 5000,
          timeWindow: {
            start: publishedAt,
            end: new Date(publishedAt.getTime() + 2 * 60 * 60 * 1000),
          },
          status: "cancelled",
          publishedAt,
        });
      }
    }
    // 总数与最新一张都从库里直接取（不经分页查询）：publishedAt 倒序、
    // 同时间按 id 升序，与列表排序同口径。
    const jobs = await operatorJobsInListOrder();
    const total = jobs.length;
    expect(total).toBeGreaterThan(50);
    const pages = Math.ceil(total / 50);
    const newest = jobs[0]!;

    const pager = page.getByRole("navigation", { name: "Pagination" });
    const statusFilter = page.getByRole("navigation", {
      name: "Filter by status",
    });

    // 第 2 页：分页条的 summary 是「Page 2 of N · T total」，T 是库里总数。
    await page.goto("/operator/jobs?page=2");
    await expect(pager.getByText(`Page 2 of ${pages} · ${total} total`)).toBeVisible();
    await expect
      .poll(() => page.getByRole("table").getByRole("row").count())
      .toBe(Math.min(50, total - 50) + 1);

    // 上一页：回到第 1 页的 URL 不带 page=1，表格第一行是最新发布的单。
    await pager.getByRole("link", { name: "Previous" }).click();
    await expect(page).toHaveURL(/\/operator\/jobs$/);
    await expect(pager.getByText(`Page 1 of ${pages} · ${total} total`)).toBeVisible();
    const firstRow = page.getByRole("table").getByRole("row").nth(1);
    await expect(firstRow.getByRole("link")).toHaveAttribute(
      "href",
      `/operator/jobs/${newest.id}`,
    );
    await expect(firstRow.getByRole("link")).toHaveText(newest.title);

    // 筛选 + 翻页后点「All」：筛选链接不带 page，回到全部的第 1 页。
    await page.goto("/operator/jobs?status=open&page=2");
    await expect(
      statusFilter.getByRole("link", { name: "Open", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    await statusFilter.getByRole("link", { name: "All", exact: true }).click();
    await expect(page).toHaveURL(/\/operator\/jobs$/);
    await expect(
      statusFilter.getByRole("link", { name: "All", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    await expect(pager.getByText(`Page 1 of ${pages} · ${total} total`)).toBeVisible();
  });

  // #3089（票面 Browser check 的沉淀）：Worker 抢单页服务端分页，每页 30。
  // 专用 Worker 常驻 Mornington / Dunedin（别的用例不在 Dunedin 发单），
  // 同 suburb 发 35 张单：第 1 页 30 张、第 2 页 5 张，数量与顺序都确定；
  // 离 Auckland 远超 50km，主链路其他 Worker 看不到，不会把它们的单挤出
  // 第 1 页。用例结束取消这 35 张单。地图瓦片一律 abort（不访问外网）。
  test("Worker 抢单页：?page= 分页，地图与列表同一页，切换视图或排序回第 1 页（#3089）", async ({
    browser,
  }) => {
    const pagerWorker = { id: "worker-3089", phone: "+642100030891", role: "worker" } as const;
    if ((await repo.getUser(pagerWorker.id)) === undefined) {
      await repo.createUser(pagerWorker);
    }
    await repo.saveWorkerProfile({
      userId: pagerWorker.id,
      homeSuburb: "Mornington",
      homeCity: "Dunedin",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    // publishE2eJob 按发布序号错开开始时间：发布顺序就是「开始时间」排序。
    const titles = Array.from(
      { length: 35 },
      (_, i) => `E2E worker pager job ${String(i + 1).padStart(2, "0")}`,
    );
    const jobs: { id: string }[] = [];
    for (const title of titles) {
      jobs.push(
        await publishE2eJob("requester-1", title, "general-repair", undefined, undefined, {
          suburb: "Mornington",
          city: "Dunedin",
        }),
      );
    }
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    await page.route("https://basemaps.linz.govt.nz/**", (route) => route.abort());
    const pager = page.getByRole("navigation", { name: "Pagination" });
    // 列表卡片标题（CardTitle 是 h2）：只认本用例的单。
    const cardTitles = page.getByRole("heading", {
      level: 2,
      name: /^E2E worker pager job \d+$/,
    });
    const frame = page.getByTestId("job-map");
    const cluster = (count: number) =>
      frame.getByRole("img", {
        name: `${count} jobs in Mornington, Dunedin: Repair & install`,
        exact: true,
      });
    try {
      await login(page, pagerWorker.phone, "/worker/jobs");

      // 第 1 页：30 张卡片，分页条「Page 1 of 2 · 35 total」。
      await expect(pager.getByText("Page 1 of 2 · 35 total")).toBeVisible();
      await expect(cardTitles).toHaveCount(30);
      await expect(cardTitles).toHaveText(titles.slice(0, 30));

      // 点「Next」：URL 变为 ?page=2，列表是第 31 张起的 5 张。
      await pager.getByRole("link", { name: "Next" }).click();
      await expect(page).toHaveURL(/\/worker\/jobs\?page=2$/);
      await expect(pager.getByText("Page 2 of 2 · 35 total")).toBeVisible();
      await expect(cardTitles).toHaveText(titles.slice(30));

      // 第 2 页切到地图：URL 是 ?view=map（不带 page），回到第 1 页，聚合点 30。
      await page
        .getByRole("navigation", { name: "View" })
        .getByRole("link", { name: "Map" })
        .click();
      await expect(page).toHaveURL(/\/worker\/jobs\?view=map$/);
      await expect(pager.getByText("Page 1 of 2 · 35 total")).toBeVisible();
      await expect(frame.locator(".leaflet-container")).toBeVisible();
      await expect(cluster(30)).toBeVisible();

      // 地图翻到第 2 页：?view=map&page=2，聚合点 5 = 列表第 2 页的行数。
      await pager.getByRole("link", { name: "Next" }).click();
      await expect(page).toHaveURL(/\/worker\/jobs\?view=map&page=2$/);
      await expect(pager.getByText("Page 2 of 2 · 35 total")).toBeVisible();
      await expect(cluster(5)).toBeVisible();
      await expect(cluster(30)).toHaveCount(0);

      // 列表第 2 页切排序：URL 不带 page，显示第 1 页（30 张）。
      await page.goto("/worker/jobs?page=2");
      await expect(cardTitles).toHaveCount(5);
      await chooseJobSort(page, "en", "distance");
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
      await expect(pager.getByText("Page 1 of 2 · 35 total")).toBeVisible();
      await expect(cardTitles).toHaveCount(30);

      // 越界页码压回最后一页。
      await page.goto("/worker/jobs?page=999");
      await expect(pager.getByText("Page 2 of 2 · 35 total")).toBeVisible();
      await expect(cardTitles).toHaveText(titles.slice(30));
    } finally {
      await context.close();
      for (const job of jobs) {
        await cancelE2eJob("requester-1", job.id);
      }
    }
  });

  // #686 拆 1/3（票面 Browser check 的沉淀）：Worker 收入页（#1708 起照
  // #1314 Scenario 从首页经 Worker 导航点「Earnings」进入）。跑到这里主链路
  // 的钱况：worker-1 第一张 Job 已验收
  // 且 #376 已执行 Payout（实付 10766、扣回 1234 全部还清欠款）；名下还
  // 挂着九张没结的单——race / forms / delivery / stale / timeline 五张
  // 进行中、dispute 与 dispute photo（#658）两张 disputed、variation 一张
  // checkedIn 且加价 5000、reject UI 一张 rejected（#1094，rejected 仍占锁定
  // 中），锁定中 = 12000×8 + 17000 = 113000；worker-2 是 overlap held（grabbed）
  // 与中文 Job（evidenceSubmitted）两张锁定中（#898 的三张放弃单排在
  // 后面，此时还没有；放弃后是 withdrawn，本来也不计入），加上 #839 的
  // operator list going job（checkedIn）一共三张，锁定中 = 36000。
  test("Worker 收入页：统计卡与 Payout 记录（待转账不算已打款），别人的金额不出现（#686 拆 1/3、#1308）", async () => {
    const page = workerPage!;
    await page.goto("/");
    await clickNav(page, /^Worker main navigation$/, /^Earnings$/);

    // #910 起外壳顶栏的 h1 也是本页标题：顶栏与页面 PageHeader 各一个。
    await expect(
      page.getByRole("heading", { level: 1, name: "Earnings" }),
    ).toHaveCount(2);
    const cards = page.locator("div.grid > div");
    // disputed 的单仍在锁定中（含 #658 带照片发起 Dispute 的那张
    // NZ$120.00、#1323 恶意发起勾选用例的那张 NZ$120.00；#1182 组织
    // 工单照片用例那张 evidenceSubmitted 的 NZ$120.00 也算在内）；
    // 欠款已被 #376 的 Payout 扣清：没有「未结 Recovery」这一项。
    await expect(cards).toHaveCount(4);
    await expect(cards.nth(0)).toContainText("Locked in assignments");
    await expect(cards.nth(0)).toContainText("NZ$1,370.00");
    await expect(cards.nth(1)).toContainText("Ready for payout");
    await expect(cards.nth(1)).toContainText("NZ$0.00");
    // 转账中（#1705）：#376 那一批还在「待转账」（PAYOUT_PENDING）。
    await expect(cards.nth(2)).toContainText("In transfer");
    await expect(cards.nth(2)).toContainText("NZ$107.66");
    // 已打款累计按 PAIDOUT 余额算（#1308）：财务还没登记转账，是 0。
    await expect(cards.nth(3)).toContainText("Total paid out");
    await expect(cards.nth(3)).toContainText("NZ$0.00");
    await expect(page.getByText("Outstanding Recovery")).toHaveCount(0);

    // 打款记录按批次行显示（#1705）：#376 那批待转账，一行
    //「Pending transfer」，实付 NZ$107.66、本次扣回 NZ$12.34。
    const historySection = page.locator("section", {
      has: page.getByRole("heading", { name: "Payout history" }),
    });
    await expect(
      page.getByRole("heading", { name: "Payout history" }),
    ).toBeVisible();
    await expect(historySection.locator("tbody tr")).toHaveCount(1);
    await expect(historySection.getByText("No payouts yet.")).toHaveCount(0);
    // 实付、本次扣回、状态按列断言，NZ$107.66 在统计卡里还有一份，
    // 不在 section 里整段搜字。
    const historyCells = historySection.locator("tbody tr").getByRole("cell");
    await expect(historyCells.nth(1)).toHaveText("NZ$107.66");
    await expect(historyCells.nth(2)).toHaveText("NZ$12.34");
    await expect(historyCells.nth(3)).toHaveText("Pending transfer");

    // 按单列表（#1706）：worker-1 十二行——已验收的 E2E main flow job
    // 的条目在 #376 那批的 pending 批次行里（转账中，金额是 Job 价格
    // NZ$120.00）；其余十一张（五张进行中、三张 disputed、一张
    // checkedIn、一张 rejected、#1182 一张 evidenceSubmitted）已锁定。
    await expect(
      page.getByRole("heading", { name: "Funds by assignment" }),
    ).toBeVisible();
    const fundsSection = page.locator("section", {
      has: page.getByRole("heading", { name: "Funds by assignment" }),
    });
    await expect(fundsSection.locator("tbody tr")).toHaveCount(12);
    // #2811：标题下注明行金额是这一单进账、分项相加等于行金额，Recovery
    // 扣回在打款批次里扣。
    await expect(
      fundsSection.getByText(
        "The amount on each row is what you will receive for that assignment; the items under it add up to it. Repair fee is what the platform Guarantee pays a reassigned worker for a warranty repair. Dispute ruling is what an operator awarded you when settling a dispute. Recovery deductions (taken in the payout batch) and Additional Bonuses are not listed per assignment and are counted only in the totals above.",
        { exact: true },
      ),
    ).toBeVisible();
    const mainFlowRow = fundsSection
      .getByRole("row")
      .filter({ hasText: "E2E main flow job" });
    await expect(mainFlowRow).toHaveCount(1);
    // #2811：已验收那一行的金额是这一单进账 NZ$120.00，金额下方带分项
    // 「Job price NZ$120.00」（无 Variation 等调整时只有工单价格一项），
    // 不按 #376 的扣回（NZ$12.34）减成实付 NZ$107.66。
    await expect(mainFlowRow.getByRole("cell").nth(1)).toContainText(
      "NZ$120.00",
    );
    await expect(mainFlowRow.getByRole("cell").nth(1)).toContainText(
      "Job price NZ$120.00",
    );
    await expect(mainFlowRow).not.toContainText("NZ$107.66");
    await expect(
      mainFlowRow.getByText("In transfer", { exact: true }),
    ).toBeVisible();
    await expect(
      fundsSection.getByText("Locked", { exact: true }),
    ).toHaveCount(11);
    // 全程没有 Retention 字样（#1314 Scenario）。
    await expect(page.getByText(/Retention/i)).toHaveCount(0);

    // #2811：zh-CN 下说明文案同样出现在按单列表区块里；看完切回 en。
    await switchLang(page, "zh-CN", "/worker/earnings");
    const zhFundsSection = page.locator("section", {
      has: page.getByRole("heading", { name: "按单资金状态" }),
    });
    await expect(
      zhFundsSection.getByText(
        "每行金额是这一单进账的金额，下方分项相加等于行金额。返修费是质保返修改派给其他工人时由平台 Guarantee 出资支付的费用；Dispute 裁决是运营就 Dispute 作出裁决后判给你的金额。Recovery 扣回（在打款批次里扣）和 Additional Bonus 不在按单列表里，只计入上方汇总。",
        { exact: true },
      ),
    ).toBeVisible();
    await switchLang(page, "en", "/worker/earnings");
    await expect(
      page.getByRole("heading", { name: "Funds by assignment" }),
    ).toBeVisible();

    // worker-2：只有自己锁定中的三张单，没有 worker-1 的金额与批次。
    const worker2 = worker2Page!;
    await worker2.goto("/worker/earnings");
    // 同上：顶栏与页内各一个 Earnings h1。
    await expect(
      worker2.getByRole("heading", { level: 1, name: "Earnings" }),
    ).toHaveCount(2);
    const worker2Cards = worker2.locator("div.grid > div");
    await expect(worker2Cards).toHaveCount(4);
    await expect(worker2Cards.nth(0)).toContainText("NZ$360.00");
    await expect(worker2Cards.nth(1)).toContainText("NZ$0.00");
    await expect(worker2Cards.nth(2)).toContainText("NZ$0.00");
    await expect(worker2Cards.nth(3)).toContainText("NZ$0.00");
    await expect(worker2.getByText("NZ$1,250.00")).toHaveCount(0);
    await expect(worker2.getByText("NZ$107.66")).toHaveCount(0);
    await expect(worker2.getByText("NZ$12.34")).toHaveCount(0);
    await expect(worker2.getByText("No payouts yet.")).toBeVisible();
    // 按单列表（#1706）：三张锁定中的单，没有 worker-1 的那一行。
    const worker2Funds = worker2.locator("section", {
      has: worker2.getByRole("heading", { name: "Funds by assignment" }),
    });
    await expect(worker2Funds.locator("tbody tr")).toHaveCount(3);
    await expect(
      worker2Funds.getByText("Locked", { exact: true }),
    ).toHaveCount(3);
    await expect(
      worker2Funds.getByRole("row").filter({ hasText: "E2E main flow job" }),
    ).toHaveCount(0);

    // requester 打开 Worker 收入页：403（门禁另有路由用例，主链路再看一眼
    // 真实响应）。
    const requester = requesterPage!;
    await requester.goto("/worker/earnings");
    await expect(requester.getByText("403")).toBeVisible();
  });

  // #1049 / #744（票面 Browser check 的沉淀）：Priority Window 内 Tier
  // 不够（waiting）的 Worker 列表卡片与详情页都显示「X 分钟后开放」，
  // 详情页 Grab 按钮禁用；拨过 priorityUntil 后提示消失、按钮可用。持有效 Credential 的 certified Worker 同一时刻能
  // 抢走。造数：门槛归零 + senior / certified 要求 Credential（写法照
  // #742 的 zeroBars），worker-1 现建一条一年后到期的 verified
  // electrician（#497 走 UI 核验的那条单跑 -g 时不一定存在）；夹具发布
  // 时库里没有 favorite、也没有 senior / certified 候选，两段都会被跳过
  //（#736 的规则），所以阶段记录发布后直接写库拨进 Priority Window。
  // 收尾恢复 tier_rules 起场快照（run.ts 的 cleanup 也会恢复一次）。
  // Category 用 delivery：#384 已把 worker-1 的 Category 改成只剩第一项
  //（delivery，半径 15km），general-repair 的单对它不可见（#387，详情页
  // 404）；Mount Wellington 仍在 15km 内，worker-2 是种子的全部 Category。
  test("worker-2 Priority Window 内显示「Opens in X min」且不能抢、窗口结束后可抢，certified 的 worker-1 同一时刻能抢（#1049 #744）", async () => {
    const originalRules = (await repo.listTierRules()).map((rule) => ({
      ...rule,
    }));
    try {
      await repo.saveTierRules(
        originalRules.map((rule) => ({
          ...rule,
          minCompletedJobs: 0,
          minAverageRating: null,
          requiresCredential:
            rule.tier === "senior" || rule.tier === "certified",
        })),
      );
      await repo.createWorkerCredential({
        id: "cred-e2e-open-phase",
        workerId: "worker-1",
        typeId: "electrician",
        licenceNumber: "EW-E2E-1049",
        photoRef: "photo-e2e-open-phase",
        status: "verified",
        expiresAt: new Date(Date.now() + 365 * 24 * 3_600_000),
        reviewedBy: "operator-1",
        reviewedAt: new Date(),
        submittedAt: new Date(),
      });
      const job = await publishE2eJob(
        "requester-1",
        "E2E priority window job",
        "delivery",
      );
      await repo.saveJobOpenPhase(job.id, {
        favoriteUntil: new Date(Date.now() - 60_000),
        priorityUntil: new Date(Date.now() + 10 * 60_000),
      });

      // 自带登录：单跑（-g 过滤）时前置登录用例被跳过（#651 同款）。
      const page = worker2Page!;
      await login(page, WORKER2_PHONE, "/worker/jobs");

      // #744：列表卡片显示「X 分钟后开放」。卡片按本 Job 的链接定位
      //（复用库时可能留着同名旧单）；剩余分钟向上取整，跨分钟边界时
      // 可能是 9，正则两种都放行。抢单页分页后（#3089）共用库里的单
      // 可能超过一页，逐页找到本单所在页再断言。
      const card = await gotoOpenJobCard(page, job.id);
      await expect(card).toBeVisible();
      await expect(card).toContainText(/Opens in (9|10) min/);

      // 详情页：同一条提示，Grab 按钮禁用（409 openPhase 的兜底由
      // 路由测试覆盖，e2e 不点禁用的按钮）。worker-2 此时没有别的不能
      // Grab 的原因（#898 的暂停用例排在本用例之后），#746 的事先评估
      // 只剩 openPhase，详情页显示「X 分钟后开放」。
      await page.goto(`/worker/jobs/${job.id}`);
      const grabButton = page.getByRole("button", { name: "Grab this job" });
      const opensHint = page.getByText(/Opens in \d+ min/);
      await expect(opensHint).toBeVisible();
      await expect(opensHint).toHaveText(/Opens in (9|10) min/);
      await expect(grabButton).toBeDisabled();

      // 把 priorityUntil 拨到过去再刷新：Priority Window 结束，按钮
      // 可用、提示消失（先正例再否定断言）。
      await repo.saveJobOpenPhase(job.id, {
        favoriteUntil: new Date(Date.now() - 120_000),
        priorityUntil: new Date(Date.now() - 60_000),
      });
      await page.reload();
      await expect(grabButton).toBeEnabled();
      await expect(opensHint).toHaveCount(0);

      // 拨回 Priority Window：worker-1（certified）照样能抢，Tier 够
      // 不受影响。
      await repo.saveJobOpenPhase(job.id, {
        favoriteUntil: new Date(Date.now() - 60_000),
        priorityUntil: new Date(Date.now() + 10 * 60_000),
      });

      // certified 的 worker-1 同一时刻能抢：302 到 Assignment 详情。
      await login(workerPage!, WORKER_PHONE, "/worker/jobs");
      await workerPage!.goto(`/worker/jobs/${job.id}`);
      await workerPage!
        .getByRole("button", { name: "Grab this job" })
        .click();
      await expect(workerPage!).toHaveURL(
        /\/worker\/assignments\/[0-9a-f-]+$/,
      );
    } finally {
      await repo.saveTierRules(originalRules);
    }
  });

  // #1213（票面 Browser check 1–3）：Worker 在详情页发起 Dispute。独立造
  // 一张首次被打回的单（rejected、没有 disputedAt；造数照「第二张 Job」
  // 只打回一次），不与已有 Dispute 支线共用。放在这里：本单从 rejected
  // 进 disputed 仍占收入页锁定中，排在 #686 收入页用例（写死锁定金额）和
  // #1210 Operator Dispute 列表用例（写死行数）之后才不改坏它们；又要
  // 排在 #898 之前：那条让 worker-2 三次放弃后被暂停抢单。Worker
  // 用 worker-2（同票面 Browser check）：worker-1 跑到这里名下没结的单
  // 已到 Tier 并发上限，抢不了新单。第 3 步的说明分两段（#1374，
  // #1328 用户已决定）：说明可以分行写，带换行的说明能提交。
  test("Worker 详情页发起 Dispute：空白说明字段旁报错，两段说明能提交、进 In dispute、表单消失（#1213，#1374）", async () => {
    const job = await publishE2eJob(
      "requester-1",
      "E2E worker raise dispute job",
    );
    const assignment = await grabAndCheckIn("worker-2", job.id);
    await submitEvidence("worker-2", assignment.id);
    await rejectOnce("requester-1", assignment.id);
    await expectJobStatus(requesterPage!, job.id, "Sent back");

    const page = worker2Page!;
    await page.goto(`/worker/assignments/${assignment.id}`);
    // 状态徽章在页面 PageHeader 的 h1 里（外壳顶栏的 h1 是栏目名，不含状态）。
    const badge = (status: string) =>
      page.getByRole("heading", { level: 1 }).getByText(status, { exact: true });
    const disputeForm = page.locator(
      'form:has(input[name="intent"][value="raiseDispute"])',
    );

    // 1. 表单可见。
    await expect(
      page.getByRole("heading", { name: "Raise a dispute" }),
    ).toBeVisible();
    await expect(disputeForm).toHaveCount(1);
    await expect(badge("Sent back")).toBeVisible();

    // 2. 说明只填空格：textarea 带 required，完全为空会被浏览器原生校验
    // 拦下、到不了服务端；纯空白能放行，服务端 parseFreeText 判成
    // required 返回 400，错误挂在说明字段旁（aria-describedby），状态不变。
    const statement = page.getByLabel("Describe what went wrong (required)");
    const submit = page.getByRole("button", { name: "Submit dispute" });
    await statement.fill("   ");
    await submit.click();
    await expect(statement).toHaveAccessibleDescription(
      "Please describe what went wrong.",
    );
    await expect(statement).toHaveAttribute("aria-invalid", "true");
    await expect(badge("Sent back")).toBeVisible();
    await expect(disputeForm).toHaveCount(1);

    // 3. 填好说明再提交：说明分两段（#1374，换行合法，不再报错）。等徽章
    // 变 In dispute（loader 重跑），表单消失；Requester 一侧同样是
    // In dispute。分行显示由 #810、#1330 两个用例断言。
    await statement.fill(RAISE_DISPUTE_STATEMENT);
    await submit.click();
    await expect(badge("In dispute")).toBeVisible();
    await expect(disputeForm).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: "Raise a dispute" }),
    ).toHaveCount(0);
    await expectJobStatus(requesterPage!, job.id, "In dispute");
    // #810 的译文断言用这条单：Dispute 说明是 worker-2 刚写的英文原文。
    raiseDisputeAssignmentId = assignment.id;
  });

  // #810（票面 Browser check）：Operator 证据页的 Dispute 说明与聊天按
  // 阅读者语言显示译文。E2E 给服务进程配了假的 Key、上游指向回 503 的
  // 桩（#1359）——拿不到译文，zh-CN 阅读者看到的也是英文原文，不出现
  // 「机器翻译」标记和「查看原文」入口（有译文的分支无法离线验证，路由 /
  // 渲染测试已覆盖）。
  // 排在 #1213 之后：复用它发起的 Dispute（说明英文、无照片）；此刻这条
  // 单未裁决，只读页面不加状态。operator-2 复用登录会话。说明是两段的
  // 英文原文（#1374：可以分行写），按分行显示。
  test("Operator 证据页 Dispute 说明与聊天：zh-CN 上游 503 时显示原文、无机器翻译标记（#810）", async () => {
    // worker-2 先在聊天里发一条英文消息：证据页的聊天区块才有内容可断言。
    const worker = worker2Page!;
    await worker.goto(`/assignments/${raiseDisputeAssignmentId}/chat`);
    const body = worker.getByPlaceholder("Type a message");
    await expect(body).toBeVisible();
    await body.fill("I can come back on Monday to clean it again.");
    await worker.getByRole("button", { name: "Send" }).click();
    await expect(
      worker
        .locator("li")
        .filter({ hasText: "I can come back on Monday to clean it again." }),
    ).toHaveCount(1);

    // operator-2 切到 zh-CN 打开证据页：说明与聊天正文都显示英文原文。
    const page = operatorPage!;
    await switchLang(
      page,
      "zh-CN",
      `/operator/disputes/${raiseDisputeAssignmentId}`,
    );
    await expect(
      page.getByRole("heading", { level: 2, name: "Dispute 说明" }),
    ).toBeVisible();
    const statementCard = page
      .getByRole("heading", { name: "Dispute 说明" })
      .locator("..");
    // 说明按分行显示（#1374）：两段各出现一次，中间是真实的换行
    //（卡片用 whitespace-pre-line 渲染说明）。
    await expectStatementWithLineBreaks(statementCard);
    await expect(page.getByText("机器翻译")).toHaveCount(0);
    await expect(page.getByText("查看原文")).toHaveCount(0);

    // 聊天区块：正文同样是原文、无标记；发送人显示为工人 2。
    const chatCard = page
      .getByRole("heading", { name: "聊天记录" })
      .locator("..");
    await expect(
      chatCard.getByText("I can come back on Monday to clean it again."),
    ).toBeVisible();
    await expect(chatCard.getByText("工人 2")).toBeVisible();

    // 断言完切回 en，不把语言偏好漏给后面的用例。
    await switchLang(
      page,
      "en",
      `/operator/disputes/${raiseDisputeAssignmentId}`,
    );
    await expect(
      page.getByRole("heading", { level: 2, name: "Dispute statement" }),
    ).toBeVisible();
  });

  // #1330（票面 Browser check）：Worker 详情页的裁决状态卡里显示 Worker
  // 自己写的 Dispute 说明。排在 #1213 / #810 之后：复用同一条 Dispute
  //（worker-2 发起、说明是英文原文）；此刻单子未裁决，裁决卡是「等待运营
  // 裁决」。只读页面不加状态。E2E 的翻译上游是回 503 的桩（#1359）：
  // zh-CN 阅读者看到的也是英文原文，不出现「机器翻译」标记（有译文的分支
  // 由路由 / 渲染测试覆盖）。断言完切回 en，不把语言偏好漏给后面的用例
  //（#898 按英文断言）。
  test("Worker 详情页裁决卡显示自己写的 Dispute 说明：en 与 zh-CN 都有小标题和分行显示的原文，上游 503 时没有机器翻译标记（#1330）", async () => {
    const page = worker2Page!;

    // en：小标题与说明原文都在裁决卡里（卡 = 标题的父元素），各一次；
    // 说明按分行显示（#1374）。
    await page.goto(`/worker/assignments/${raiseDisputeAssignmentId}`);
    await expect(
      page.getByRole("heading", { name: "Waiting for the Operator's decision" }),
    ).toBeVisible();
    const enCard = page
      .getByRole("heading", { name: "Waiting for the Operator's decision" })
      .locator("..");
    await expect(
      enCard.getByText("Your dispute statement", { exact: true }),
    ).toHaveCount(1);
    await expectStatementWithLineBreaks(enCard);
    await expect(enCard.getByText("Machine translated")).toHaveCount(0);

    // zh-CN：小标题换成中文，说明原文照常显示，没有「机器翻译」与
    // 「查看原文」（没有译文）。
    await switchLang(
      page,
      "zh-CN",
      `/worker/assignments/${raiseDisputeAssignmentId}`,
    );
    await expect(
      page.getByRole("heading", { name: "等待运营裁决" }),
    ).toBeVisible();
    const zhCard = page
      .getByRole("heading", { name: "等待运营裁决" })
      .locator("..");
    await expect(
      zhCard.getByText("你提交的 Dispute 说明", { exact: true }),
    ).toHaveCount(1);
    await expectStatementWithLineBreaks(zhCard);
    await expect(zhCard.getByText("机器翻译")).toHaveCount(0);
    await expect(zhCard.getByText("查看原文")).toHaveCount(0);

    // 断言完切回 en，不把语言偏好漏给后面的用例。
    await switchLang(
      page,
      "en",
      `/worker/assignments/${raiseDisputeAssignmentId}`,
    );
    await expect(
      page.getByText("Your dispute statement", { exact: true }),
    ).toBeVisible();
  });

  // #1394（#1331 后续）：Rework 后 Worker 重交，状态回到 evidenceSubmitted、
  // disputedAt 保留，算不出裁决状态（disputeView 为 null）——裁决卡不渲染，
  // loader 也不再取、不再翻译、不再下发 Worker 自己写的 Dispute 说明。排在
  // #1330 之后：复用同一条 Dispute（worker-2 发起、说明是两段英文原文），
  // 先在 Rework 待重交时确认说明照旧显示，再重交、断言页面和 loader 数据里
  // 都没有说明原文。zh-CN 阅读者才会去调 Translator，断言用 zh-CN 读，完后
  // 切回 en。
  test("Rework 后重交（裁决卡不渲染）：Worker 详情页与 loader 数据都不含自己写的 Dispute 说明（#1394）", async () => {
    const page = worker2Page!;
    const detailUrl = `/worker/assignments/${raiseDisputeAssignmentId}`;
    await orderRework("operator-2", raiseDisputeAssignmentId);

    // Rework 待重交：裁决卡「已要求返工」里照旧显示说明（回归）。
    await switchLang(page, "zh-CN", detailUrl);
    await expect(
      page.getByRole("heading", { name: "已要求返工" }),
    ).toBeVisible();
    const reworkCard = page
      .getByRole("heading", { name: "已要求返工" })
      .locator("..");
    await expect(
      reworkCard.getByText("你提交的 Dispute 说明", { exact: true }),
    ).toHaveCount(1);
    await expectStatementWithLineBreaks(reworkCard);

    // 重交：evidenceSubmitted、disputedAt 保留。徽章变「已提交完工凭证」，
    // 裁决卡的几种标题和说明小标题、原文都不出现。
    await submitEvidence("worker-2", raiseDisputeAssignmentId);
    await page.goto(detailUrl);
    await expect(
      page.getByRole("heading", { level: 1 }).getByText("已提交完工凭证"),
    ).toBeVisible();
    for (const heading of ["等待运营裁决", "已要求返工"]) {
      await expect(page.getByRole("heading", { name: heading })).toHaveCount(0);
    }
    await expect(page.getByText("你提交的 Dispute 说明")).toHaveCount(0);
    for (const line of RAISE_DISPUTE_STATEMENT_LINES) {
      await expect(page.getByText(line)).toHaveCount(0);
    }

    // loader 数据（single fetch 的 .data）里也没有说明原文：不只是没渲染，
    // 而是根本没下发。先断言数据里有本页别的内容，排除空响应的空过。
    const response = await page.request.get(
      new URL(`${detailUrl}.data`, page.url()).toString(),
    );
    expect(response.status()).toBe(200);
    const data = await response.text();
    expect(data).toContain("All done, photos attached.");
    for (const line of RAISE_DISPUTE_STATEMENT_LINES) {
      expect(data).not.toContain(line);
    }

    // 断言完切回 en，不把语言偏好漏给后面的用例。
    await switchLang(page, "en", detailUrl);
    await expect(
      page.getByRole("heading", { level: 1 }).getByText("Evidence submitted"),
    ).toBeVisible();
  });

  // #2398（票面 Browser check）：Rework 满 48 小时未重交被推进自动退回
  // disputed 后，Operator 证据页显示「返工期限已过，已退回运营终裁」，
  // 不显示「Rework 后交终裁」提示（那条只认 escalate 留痕），资金类裁决
  // 表单照常出现。en / zh-CN 各断言一次。独立造单：新 Worker 不占
  // worker-1 / worker-2 的 Tier 并发，也不碰后面的 Reliability 断言；
  // Dispute 照 Worker 发起的入口造（#1213 的命令层），Operator 下
  // Rework 后把 rework_ordered_at 挪到窗口外加 1 分钟余量，推进一轮让
  // autoDisputeDue 退回——退回只改 Assignment 状态、不写 Dispute 记录，
  // escalatedAt 仍为空，这正是返工超时与交终裁的区分。排在 #1960 之前：
  // 那条给 worker-2 下 Ban（本条不用它）。advanceRefunds 扫全库，此刻
  // 只有本单的 rework_ordered_at 超窗（其余都是本轮内下达的）。
  test("返工超时退回：证据页显示返工超时提示、没有交终裁提示，资金裁决表单在（#2398）", async () => {
    // 手机号接在 main-flow 已占的 0…161–166 段后面（一场 e2e 手机号唯一，
    // logout.spec 的约定）。
    const worker = await repo.createUser({
      phone: "+64210000167",
      role: "worker",
    });
    const job = await publishE2eJob(
      "requester-1",
      "E2E rework expired dispute job",
    );
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await submitEvidence(worker.id, assignment.id);
    await rejectOnce("requester-1", assignment.id);
    await raiseE2eDisputeWithPhoto(worker.id, assignment.id);
    await orderRework("operator-2", assignment.id);
    await backdateReworkOrder(assignment.id, REWORK_WINDOW_MS + 60_000);
    // 推进一轮：autoDisputeDue 把本单退回 disputed（#2396 的规则）。
    await advanceRefunds();
    await expectJobStatus(requesterPage!, job.id, "In dispute");

    const page = operatorPage!;
    await page.goto(`/operator/disputes/${assignment.id}`);
    const rulingCard = page
      .getByRole("heading", { name: "Ruling status" })
      .locator("..");

    // en：返工超时提示恰好一条；交终裁提示与交终裁人 / 时间两行都不出现
    //（先断言本条提示在，否定断言才有定位，#1101）。
    await expect(
      rulingCard.getByText(
        "The Rework deadline passed without resubmission; this dispute is back with an Operator for a final ruling.",
      ),
    ).toHaveCount(1);
    await expect(
      rulingCard.getByText("A Rework was ordered for this dispute"),
    ).toHaveCount(0);
    await expect(
      rulingCard.getByText("Escalated by", { exact: true }),
    ).toHaveCount(0);
    // 资金类裁决表单照常出现，且没有 Rework 选项（每个 Dispute 只下一次）。
    await expect(
      rulingCard.getByRole("radio", { name: "Pay worker in full" }),
    ).toBeVisible();
    await expect(
      rulingCard.getByRole("radio", { name: "Order Rework" }),
    ).toHaveCount(0);

    // zh-CN：同一张单切语言再断言一次，完后切回 en 不漏偏好。断言用页面
    // 级 locator：上面的 rulingCard 是按英文标题「Ruling status」定位的，
    // 切语言后标题跟着翻译，用它找 zh 文案必然落空。
    await switchLang(page, "zh-CN", `/operator/disputes/${assignment.id}`);
    await expect(page.getByText("返工期限已过，已退回运营终裁。")).toHaveCount(
      1,
    );
    await expect(page.getByText("这单 Dispute 曾被要求返工")).toHaveCount(0);
    await switchLang(page, "en", `/operator/disputes/${assignment.id}`);
  });

  // #1960（票面 Browser check），#1971 起改从列表入口与事先评估断言：
  // Operator 下 Ban 的页面（#1939）未合并，直接调仓库 banWorker 给
  // worker-2 下一个不设到期的 Ban。Ban 进了 GRAB_BLOCKER_PRIORITY 首位
  // 后，Worker 从 Jobs 列表点进详情就直接显示 Ban 的不能 Grab 提示、
  // Grab 按钮禁用、页面没有可提交的 Grab 表单（en / zh-CN 各一次；先
  // 断言 Ban 提示唯一，再断言缺 Credential 的文案不出现——多个原因只
  // 显示一个）。排在 #898 之前（那条会让 worker-2 进暂停期，暂停也会
  // 盖住按钮），结束时解除 Ban 并切回 en，不影响 #898 与后面的用例。
  test("worker-2 被 Ban：Jobs 列表进详情即显示 Ban 提示、按钮禁用，Job 仍 open（#1960，#1971）", async () => {
    const job = await publishE2eJob("requester-1", "E2E banned grab job");
    await repo.banWorker({
      workerId: "worker-2",
      operatorId: "operator-2",
      reason: "E2E ban for grab check",
      expiresAt: null,
      at: new Date(),
    });
    const page = worker2Page!;
    try {
      // 从 Jobs 列表点卡片进详情（入口是列表，不是直接输地址）。卡片是
      // 整卡链接（可访问名带价格、距离等），按 href 定位（写法同 #235）。
      await page.goto("/worker/jobs");
      if (page.url().includes("/login")) {
        await login(page, WORKER2_PHONE, "/worker/jobs");
      }
      // #3307 Browser check：Jobs 横幅标题用 paused 口径，横幅里不出现
      // banned（本用例 Job 标题自带 banned 字样，只断言横幅区块）。
      await expect(
        page.locator("#ban").getByText("Paused from grabbing new jobs", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(page.locator("#ban")).not.toContainText(/banned/i);
      // 抢单页分页后（#3089）共用库里的单可能超过一页：逐页找到本单所在页。
      const card = await gotoOpenJobCard(page, job.id);
      await expect(card).toHaveCount(1);
      await card.click();
      await expect(page).toHaveURL(new RegExp(`/worker/jobs/${job.id}$`));

      // en：loader 事先评估，不用点按钮——Ban 提示恰一条，按钮禁用、
      // 没有可提交的表单，缺 Credential 的文案不出现（只显示一个原因）。
      // Grab 表单以 expectedPrice 隐藏域为标记（页头还有 /lang、/logout
      // 的表单，不能按 form 总数断言）。
      const enText = "You've been paused from grabbing new jobs.";
      await expect(page.getByRole("alert")).toHaveCount(1);
      await expect(page.getByRole("alert")).toHaveText(enText);
      // #3307：详情提示与横幅同一套 paused 口径，不出现 banned。
      await expect(page.getByRole("alert")).not.toContainText(/banned/i);
      const grabButton = page.getByRole("button", { name: "Grab this job" });
      await expect(grabButton).toBeDisabled();
      await expect(
        page.locator("form:has(input[name=\"expectedPrice\"])"),
      ).toHaveCount(0);
      await expect(page.getByText("Open", { exact: true })).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Already grabbed" }),
      ).toHaveCount(0);
      await expect(
        page.getByText("You don't have the credentials this job requires"),
      ).toHaveCount(0);
      await fullPageScreenshot(page, "test-results/worker-1960-banned-grab-en.png");

      // zh-CN：同一页面显示中文 Ban 提示，按钮仍禁用。
      await switchLang(page, "zh-CN", `/worker/jobs/${job.id}`);
      await expect(page.getByRole("alert")).toHaveCount(1);
      await expect(page.getByRole("alert")).toHaveText(
        "你的账号已被平台暂停接单。",
      );
      await expect(page.getByRole("button", { name: "抢单" })).toBeDisabled();
      await expect(
        page.locator("form:has(input[name=\"expectedPrice\"])"),
      ).toHaveCount(0);
      await expect(page.getByText(enText)).toHaveCount(0);
      await expect(page.getByText("你没有这张单要求的 Credential")).toHaveCount(0);
      await fullPageScreenshot(page, "test-results/worker-1960-banned-grab-zh.png");

      // 拦下不留写入：Job 仍 open，没有任何 Assignment。
      const { rows: jobRows } = await pool.query<{ status: string }>(
        "select status from jobs where id = $1",
        [job.id],
      );
      expect(jobRows[0]?.status).toBe("open");
      const { rows: assignmentRows } = await pool.query<{ n: number }>(
        "select count(*)::int as n from assignments where job_id = $1",
        [job.id],
      );
      expect(assignmentRows[0]?.n).toBe(0);
    } finally {
      await repo.unbanWorker({
        workerId: "worker-2",
        operatorId: "operator-2",
        reason: "E2E unban after grab check",
        at: new Date(),
      });
      await switchLang(page, "en", `/worker/jobs/${job.id}`);
    }
    // 解除 Ban 后同一单恢复可抢：提示消失，按钮回来且可点。
    await expect(
      page.getByRole("button", { name: "Grab this job" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Grab this job" }),
    ).toBeEnabled();
  });

  // #2009（票面 Browser check）：被 Ban 的 Worker 在「我的」页 PageHeader
  // 下方看到 id="ban" 的暂停接单提示（标题、到期日、理由），解除后提示
  // 消失。Operator 的下 Ban 表单（#2014）未合并，直接调仓库 banWorker /
  // unbanWorker；用本用例现建的 Worker（不给 worker-1 / worker-2 留 Ban）。
  // 先断言提示存在且唯一，再在解除后做否定断言。
  test("被 Ban 的 Worker「我的」页顶部显示暂停接单提示、到期日与理由，解除后消失（#2009）", async ({
    browser,
  }) => {
    const bannedPhone = "+64212009001";
    const banned = await repo.createUser({ phone: bannedPhone, role: "worker" });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    // 到期按 Operator 表单同一路径存成「最后一天的次日 NZ 00:00」，横幅
    // 显示最后一天并写含当天（#2846）；最后一天取 7 天后，与墙钟是否跨午夜无关。
    const lastDay = localDayKey(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));
    const expiresAt = parseExpiryDate(lastDay, new Date())!;
    try {
      await login(page, bannedPhone, "/worker/me");
      // 没被 Ban：页面没有提示区块。
      // 顶栏与 PageHeader 各有一个「My settings」h1，以页面内的
      // 「My credentials」入口为页面已渲染的标记。
      await expect(
        page.getByRole("link", { name: "My credentials" }),
      ).toBeVisible();
      await expect(page.locator("#ban")).toHaveCount(0);

      await repo.banWorker({
        workerId: banned.id,
        operatorId: "operator-2",
        reason: "Repeated no-shows",
        expiresAt,
        at: new Date(),
      });
      await page.reload();
      const notice = page.locator("#ban");
      await expect(notice).toHaveCount(1);
      await expect(notice.getByText("Paused from grabbing new jobs")).toBeVisible();
      await expect(
        notice.getByText(`Until ${formatDayKey(lastDay, "en")} (inclusive)`, {
          exact: true,
        }),
      ).toBeVisible();
      // #3533：理由标签单独一段，理由正文经 TranslatedText 渲染。
      await expect(notice.getByText("Reason:", { exact: true })).toBeVisible();
      await expect(
        notice.getByText("Repeated no-shows", { exact: true }),
      ).toBeVisible();
      // 位置：紧跟在 PageHeader（含 h1）之后。
      await expect(
        page.locator("div:has(> div > h1) + #ban"),
      ).toHaveCount(1);
      await fullPageScreenshot(page, "test-results/worker-2009-ban-notice-en.png");

      // 解除后刷新：提示区块不再出现。
      await repo.unbanWorker({
        workerId: banned.id,
        operatorId: "operator-2",
        reason: "E2E unban after notice check",
        at: new Date(),
      });
      await page.reload();
      // 顶栏与 PageHeader 各有一个「My settings」h1，以页面内的
      // 「My credentials」入口为页面已渲染的标记。
      await expect(
        page.getByRole("link", { name: "My credentials" }),
      ).toBeVisible();
      await expect(page.locator("#ban")).toHaveCount(0);
      await expect(page.getByText("Paused from grabbing new jobs")).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  // #2010（票面 Browser check）：被 Ban 的 Worker 在接单列表（/worker/jobs）
  // 顶部看到与「我的」页同一个暂停接单提示（#2009 的 WorkerBanNotice），
  // 解除后消失、列表照常渲染。用本用例现建的 Worker（不给 worker-1 /
  // worker-2 留 Ban）；新 Worker 没填资料，列表走空状态分支，提示照样
  // 在最顶部。先断言提示存在且唯一，再在解除后做否定断言。
  test("被 Ban 的 Worker 接单列表顶部显示暂停接单提示与理由，解除后消失（#2010）", async ({
    browser,
  }) => {
    const bannedPhone = "+64212009002";
    const banned = await repo.createUser({ phone: bannedPhone, role: "worker" });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    // 到期按 Operator 表单同一路径存成「最后一天的次日 NZ 00:00」，横幅
    // 显示最后一天并写含当天（#2846）；最后一天取 7 天后，与墙钟是否跨午夜无关。
    const lastDay = localDayKey(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));
    const expiresAt = parseExpiryDate(lastDay, new Date())!;
    try {
      await login(page, bannedPhone, "/worker/jobs");
      // 没被 Ban：页面没有提示区块（空状态分支照常渲染，作为已加载标记）。
      await expect(
        page.getByText("Finish your profile to see matched jobs"),
      ).toBeVisible();
      await expect(page.locator("#ban")).toHaveCount(0);

      await repo.banWorker({
        workerId: banned.id,
        operatorId: "operator-2",
        reason: "Repeated no-shows",
        expiresAt,
        at: new Date(),
      });
      await page.reload();
      const notice = page.locator("#ban");
      await expect(notice).toHaveCount(1);
      await expect(
        notice.getByText("Paused from grabbing new jobs"),
      ).toBeVisible();
      await expect(
        notice.getByText(`Until ${formatDayKey(lastDay, "en")} (inclusive)`, {
          exact: true,
        }),
      ).toBeVisible();
      // #3533：理由标签单独一段，理由正文经 TranslatedText 渲染。
      await expect(notice.getByText("Reason:", { exact: true })).toBeVisible();
      await expect(
        notice.getByText("Repeated no-shows", { exact: true }),
      ).toBeVisible();
      await fullPageScreenshot(page, "test-results/worker-2010-ban-notice-jobs-en.png");

      // 解除后刷新：提示区块不再出现，页面照常渲染。
      await repo.unbanWorker({
        workerId: banned.id,
        operatorId: "operator-2",
        reason: "E2E unban after jobs notice check",
        at: new Date(),
      });
      await page.reload();
      await expect(
        page.getByText("Finish your profile to see matched jobs"),
      ).toBeVisible();
      await expect(page.locator("#ban")).toHaveCount(0);
      await expect(page.getByText("Paused from grabbing new jobs")).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  // #898（票面 Browser check）：Reliability 暂停拦截 Grab。放在最后：
  // 触发暂停后这个 Worker 整场不能再抢后面的单（前面用 worker-2 抢的单
  // 都在此前完成），新发的单也不进前面用例的列表与统计断言；也排在
  // #1049/#744 之后，那条要 worker-2 除开放阶段外没有别的原因（#746
  // 只显示一个原因，暂停会盖住「X 分钟后开放」）。worker-2
  // 此前没有放弃记录（worker-1 只在 #631 放弃过一次），连造三次「抢了
  // 就放弃」（时间窗在明天，light 档）即触发 7 天内 3 次的暂停；再发第
  // 4 张，#746 起打开详情就显示 role=alert 的暂停提示（loader 事先评估，
  // 不用点按钮），Job 仍 open、按钮禁用（写法同 #483 的 timeWindowOverlap）。
  test("worker-2 Reliability 暂停：三次放弃后详情页事先显示原因，按钮禁用（#898，#746）", async () => {
    for (let i = 1; i <= 3; i++) {
      const job = await publishE2eJob("requester-1", `E2E abandon job ${i}`);
      const assignment = await grab("worker-2", job.id);
      await abandon("worker-2", assignment.id);
    }

    const blocked = await publishE2eJob("requester-1", "E2E blocked grab job");
    const page = worker2Page!;
    await page.goto(`/worker/jobs/${blocked.id}`);
    const grabButton = page.getByRole("button", { name: "Grab this job" });
    const alert = page.getByRole("alert");
    // #2815 X9：三次都是放弃（没有 No-show），文案按原因写 abandonment
    // 并写明恢复接单的 NZ 时刻：恢复时刻从库里已落的放弃时刻算出（读
    // getReliability 的 suspendedUntil，不重算墙钟、没有分秒竞态），
    // 与页面文案按 formatDateTime 逐字比对；旧的通用文案不再出现。
    const reliability = await marketplace().getReliability("worker-2");
    expect(reliability.suspensionCause).toBe("abandonment");
    const suspendedText = `You've abandoned jobs too many times recently, so you can't grab new jobs until ${formatDateTime(reliability.suspendedUntil!, "en")}.`;
    const oldSuspendedText =
      "You've abandoned jobs too many times recently, so you can't grab jobs for a while.";
    await expect(alert).toHaveText(suspendedText);
    await expect(page.getByText(oldSuspendedText)).toHaveCount(0);
    await expect(grabButton).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Already grabbed" }),
    ).toHaveCount(0);
    // 拦下不等于被抢走：刷新后这张单仍 open（提示与禁用态原样）。
    await page.reload();
    await expect(alert).toHaveText(suspendedText);
    await expect(grabButton).toBeDisabled();
    // #2815 X9：action 被拒的路径——绕过禁用按钮直接提交 Grab，action
    // 回 409 后页面重新渲染，仍只有一条带原因与恢复时刻的提示。
    const rejected = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `/worker/jobs/${blocked.id}`,
    );
    await submitNativeForm(page, `/worker/jobs/${blocked.id}`, {
      expectedPrice: "12000",
    });
    expect((await rejected).status()).toBe(409);
    await expect(alert).toHaveCount(1);
    await expect(alert).toHaveText(suspendedText);
    await expect(page.getByText(oldSuspendedText)).toHaveCount(0);
    await expect(grabButton).toBeDisabled();
    // #3061（#3031 部分 1）：409 的原因与事先评估相同——原受限提示上方多
    // 一行「Grab not accepted. See the reason below.」纯文本（#3307 改为
    // 完整句子，不以冒号结尾；不是 alert，alert 仍恰一条），原因文字全页
    // 只出现一次。
    const submittedLine = page.getByText(
      "Grab not accepted. See the reason below.",
      { exact: true },
    );
    await expect(submittedLine).toHaveCount(1);
    await expect(submittedLine).toBeVisible();
    // #3307 Browser check：页面上没有以冒号结尾的提示行（中英文冒号）。
    await expect(page.locator("p").filter({ hasText: /[:：]\s*$/ })).toHaveCount(0);
    const lineBox = (await submittedLine.boundingBox())!;
    const alertBox = (await alert.boundingBox())!;
    expect(lineBox.y).toBeLessThan(alertBox.y);
    await expect(page.getByText(suspendedText, { exact: true })).toHaveCount(1);
    // 直接重新打开（没有 409）：这行不出现，只剩原受限提示。
    await page.goto(`/worker/jobs/${blocked.id}`);
    await expect(alert).toHaveText(suspendedText);
    await expect(submittedLine).toHaveCount(0);

    // #746 票面 Browser check：同时缺 Credential 又在暂停期——worker-2
    // 整场没有 Credential（#501 同款），再发一张要求 electrician 的单。
    // 多个原因只显示一个（Credential > Reliability）：唯一一条 alert 是
    // 缺 Credential 的文案并列出名称，不出现暂停文案，按钮禁用。
    const credentialJob = await publishE2eJob(
      "requester-1",
      "E2E credential and suspended job",
      undefined,
      ["electrician"],
    );
    await page.goto(`/worker/jobs/${credentialJob.id}`);
    const credentialAlert = page.getByRole("alert");
    await expect(credentialAlert).toHaveCount(1);
    await expect(credentialAlert).toContainText(
      "You don't have the credentials this job requires:",
    );
    await expect(credentialAlert).toContainText("Licensed Electrician");
    await expect(
      page.getByText("You've abandoned jobs too many times recently", {
        exact: false,
      }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Grab this job" }),
    ).toBeDisabled();

    // #2843（#2815 X9 票面 Browser check）：Jobs 列表顶部的受限横幅。
    // 经底部导航进 Jobs：恰好一个 #suspension，标题是暂停标题（不用 Ban
    // 的「Paused」说法），正文按原因 abandonment 写明 NZ 恢复时刻（与
    // 上面详情页同一份 suspendedUntil）；此时没被 Ban，没有 #ban。切到
    // 中文再看一遍，断言完切回 en，不把语言偏好漏给后面的用例。
    await clickNav(page, /Worker main navigation/, /^Jobs$/);
    await expect(page).toHaveURL(/\/worker\/jobs$/);
    const suspensionBanner = page.locator("#suspension");
    await expect(suspensionBanner).toHaveCount(1);
    await expect(page.locator("#ban")).toHaveCount(0);
    await expect(suspensionBanner.locator("p")).toHaveText([
      "Grabbing new jobs is temporarily limited",
      suspendedText,
    ]);
    await switchLang(page, "zh-CN", "/worker/jobs");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(suspensionBanner.locator("p")).toHaveText([
      "接单受限",
      `你近期多次放弃工单，到 ${formatDateTime(reliability.suspendedUntil!, "zh-CN")} 恢复接单。`,
    ]);
    await switchLang(page, "en", "/worker/jobs");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");

    // 没被暂停的 worker-1（整场只在 #631 放弃过一次）打开 Jobs 列表：
    // 列表照常渲染，没有 #suspension 横幅。
    const worker1 = workerPage!;
    await worker1.goto("/worker/jobs");
    await expect(
      worker1.getByRole("heading", { level: 1, name: "Jobs" }),
    ).toBeVisible();
    await expect(worker1.locator("#suspension")).toHaveCount(0);
  });

  // Warranty 7c/8（#1048）：Recovery 扣分进「我的」页的 Reliability 卡片，
  // 分「拒绝返修」「返修超时」两种，各显示日期与扣分；不显示关联的
  // Claim / Job（#635 的隐私决定，页面上本来就没有字段可显示）。事件直插
  // 库（表无外键、列全 NOT NULL，写法照 #655 的通知插库）。放在 #635 用例
  // 之后（那边断言 worker-1 是 95 分）、也不用 worker-2（#898 用例已把它
  // 暂停），插完后 worker-1 是 95 − 20 − 10 = 65 分。
  test("Worker「我的」页 Reliability 卡片显示拒绝返修 / 返修超时扣分（#1048）", async () => {
    await pool.query(
      `insert into warranty_recovery_events (claim_id, worker_id, cause, source, at)
       values ('e2e-wc-1', 'worker-1', 'refused', 'guarantee', now()),
              ('e2e-wc-2', 'worker-1', 'timedOut', 'guarantee', now())`,
    );

    // 复用 #1049 用例刚建好的 worker-1 会话（发码 60 秒限频，再 login 会
    // too_soon）；单跑（-g 过滤）时前面用例被跳过，落在 /login 才补登录。
    const page = workerPage!;
    await page.goto("/worker/me");
    if (page.url().includes("/login")) {
      await login(page, WORKER_PHONE, "/worker/me");
      await page.goto("/worker/me");
    }
    const reliabilityCard = page
      .getByRole("heading", { level: 2, name: "Reliability", exact: true })
      .locator("..");
    // 65 分：Recovery 不触发暂停、也没低于阈值 60，无暂停 / 过低提示。
    await expect(reliabilityCard).toContainText("65");
    await expect(
      reliabilityCard.getByText("too low to grab jobs"),
    ).toHaveCount(0);
    await expect(
      reliabilityCard.getByText("can't grab new jobs"),
    ).toHaveCount(0);
    // 两条各出现一次：文案按 cause 区分，带日期与扣分数值。
    const today = formatDayKey(localDayKey(new Date()), "en");
    await expect(
      reliabilityCard.getByText(`Warranty repair refused · ${today} · −20`),
    ).toHaveCount(1);
    await expect(
      reliabilityCard.getByText(`Warranty repair timed out · ${today} · −10`),
    ).toHaveCount(1);

    // zh-CN：「拒绝返修」「返修超时」（看完切回 en，不把语言偏好漏给
    // 后面可能新增的用例）。
    await switchLang(page, "zh-CN", "/worker/me");
    await expect(reliabilityCard).toContainText("拒绝返修");
    await expect(reliabilityCard).toContainText("返修超时");
    // #1171：Worker 主导航 zh-CN 的 aria-label 是「工人主导航」，页面
    // 不再有「争议」（先断言导航存在，再做否定断言）。
    const workerNav = page.getByRole("navigation", { name: "工人主导航" });
    await expect(workerNav).toHaveCount(1);
    await expect(page.locator("body")).not.toContainText("争议");
    // 切回英文键（否定断言之前先断言目标存在，见上）。
    await expect(
      reliabilityCard.getByText("Warranty repair refused"),
    ).toHaveCount(0);
    await switchLang(page, "en", "/worker/me");
  });

  // #1117 / #1177（票面 Browser check 的沉淀）：工人一侧的打回体验。
  // Requester 在详情页 UI 表单打回（不能用 rejectOnce：夹具经 db.ts 的
  // marketplace() 走 FakeNotifier，不写 evidenceRejected 通知，工人通知页
  // 看不到；UI 打回的写法照 #768 用例）。Worker 通知页出现这条通知，点开
  // 直达 Assignment 详情（notification-link 的 evidenceRejected 分支），
  // 看到打回理由、打回照片与时间线「被打回」节点；390 宽 en / zh-CN 各
  // 截一张浏览器验收图。重交后再走一次 UI 表单（已打回过一次的单表单
  // 换成 Dispute 文案，#990），单子直接进 Dispute，时间线多一个「已转交
  // 运营裁决」。
  // 放在最后：本票给 worker-1 新增一张没结的单（rejected → disputed 仍占
  // 收入页锁定中），排在 #686 收入页用例（写死锁定金额）之后才不改坏它。
  // Category 用 delivery：#384 用例已把 worker-1 的可见 Category 改成只剩
  // delivery（半径 15km），默认类目的单它抢不到；送货单的时间线只是第 2
  // 个节点换成「Picked up」，打回节点同样按时间先后插在凭证步之后，节点数与普通单
  // 一致（#1174）。时间线排序已按 #1288 改成凭证 → 被打回 → 返工待提交；用词已统一成
  //「Sent back / 被打回」（#1259）：下面断言 h1 里的徽章与时间线节点同词，
  // 整页不再出现「Rejected / 已拒绝」。
  test("打回的工人侧：通知直达详情、打回理由与照片、时间线，390 宽 en/zh 截图（#1177）", async () => {
    const title = "E2E worker rejection job";
    const job = await publishE2eJob("requester-1", title, "delivery");
    const assignment = await grabAndCheckIn("worker-1", job.id);
    await submitEvidence("worker-1", assignment.id);

    // Requester 在详情页 UI 打回（写法照 #768 用例）：填理由、附一张
    // 照片、点打回按钮；提交后 302 回本页，先等表单消失再断徽章。
    const requester = requesterPage!;
    await expectJobStatus(requester, job.id, "Evidence submitted");
    const reason = "The deck boards are still loose, please redo them.";
    await requester.getByLabel("Reason for the rejection").fill(reason);
    await requester
      .locator('input[name="photos"]')
      .setInputFiles([PLACEHOLDER_JPEG_PHOTO]);
    const rejectButton = requester.getByRole("button", {
      name: "Reject and request rework",
    });
    await expect(rejectButton).toBeVisible();
    await rejectButton.click();
    await expect(rejectButton).toHaveCount(0);
    // 徽章是「Sent back」（#1259，原 Rejected）。
    await expectJobStatus(requester, job.id, "Sent back");

    // 工人通知页：这条打回通知（en 文案带标题，引号写法即 #1184）。
    // worker-1 名下已有 #768 用例留下的打回通知，按本单标题精确过滤。
    const worker = workerPage!;
    await worker.goto("/worker/notifications");
    const rejectedRow = worker.locator("ul li").filter({
      hasText: `Completion evidence for job "${title}" was rejected. Please rework the job.`,
    });
    await expect(rejectedRow).toHaveCount(1);
    await rejectedRow.getByRole("button").click();
    // 点开直达 Assignment 详情（先标记已读再 303 跳转）。
    await expect(worker).toHaveURL(`/worker/assignments/${assignment.id}`);

    // 详情页：打回理由卡片 + 打回照片真加载 + 时间线 7 个节点，「被打回」
    // 按时间先后排在凭证步之后、带时间，再是「返工待提交」（#1288）。
    await expect(
      worker.getByRole("heading", { name: "Rejection reason" }),
    ).toBeVisible();
    await expect(worker.getByText(reason, { exact: true })).toBeVisible();
    const rejectionPhoto = worker.locator("img[alt='Rejection photo']");
    await expect(rejectionPhoto).toHaveCount(1);
    await expect
      .poll(() =>
        rejectionPhoto.evaluate((el) => (el as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
    const items = worker.locator("ol li");
    await expect(items).toHaveCount(7);
    await expect(items.nth(3)).toContainText("Sent back");
    await expect(items.nth(3).locator("p").nth(1)).toHaveText(
      /^\d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    );
    await expect(items.nth(4)).toContainText("Rework pending");

    // 徽章与时间线节点同词（#1259）：h1 里的徽章是「Sent back」（限定在
    // h1 里，不和时间线节点互相命中），先断言它恰好一个，再断言整页没有
    //「Rejected」。
    const h1Badge = (label: string) =>
      worker
        .getByRole("heading", { level: 1 })
        .getByText(label, { exact: true });
    await expect(h1Badge("Sent back")).toHaveCount(1);
    await expect(worker.getByText("Rejected", { exact: true })).toHaveCount(0);

    // 列表页同词（#1259）：/worker/assignments 里这张单的卡片徽章也是
    //「Sent back」，整页没有「Rejected」。先断言卡片和徽章各恰好一个，
    // 再做否定断言；看完回详情页，下面的截图还在详情页上拍。
    const listCard = worker.locator(
      `a[href="/worker/assignments/${assignment.id}"]`,
    );
    await worker.goto("/worker/assignments");
    await expect(listCard).toHaveCount(1);
    await expect(
      listCard.getByText("Sent back", { exact: true }),
    ).toHaveCount(1);
    await expect(worker.getByText("Rejected", { exact: true })).toHaveCount(0);
    await worker.goto(`/worker/assignments/${assignment.id}`);
    await expect(h1Badge("Sent back")).toHaveCount(1);

    // 390 宽截图（#1177 票面 Browser check）。整页截图用共用的
    // fullPageScreenshot（e2e/support/screenshot.ts），让打回卡片与时间线
    // 都在图里。
    const fullScreenshot = (path: string) => fullPageScreenshot(worker, path);
    const originalViewport = worker.viewportSize();
    await worker.setViewportSize({ width: 390, height: 844 });
    try {
      await fullScreenshot("test-results/worker-1177-rejection-390-en.png");

      // zh-CN：打回理由、打回照片与「被打回」节点（e2e 的翻译上游是回
      // 503 的桩，理由原文照显，写法同 #1173 注释）；断言完截一张。
      await switchLang(worker, "zh-CN", `/worker/assignments/${assignment.id}`);
      await expect(
        worker.getByRole("heading", { name: "打回理由" }),
      ).toBeVisible();
      await expect(worker.getByText(reason, { exact: true })).toBeVisible();
      const zhPhoto = worker.locator("img[alt='打回照片']");
      await expect(zhPhoto).toHaveCount(1);
      await expect
        .poll(() =>
          zhPhoto.evaluate((el) => (el as HTMLImageElement).naturalWidth),
        )
        .toBeGreaterThan(0);
      await expect(items).toHaveCount(7);
      await expect(items.nth(4)).toContainText("返工待提交");
      await expect(items.nth(3)).toContainText("被打回");
      await expect(items.nth(3).locator("p").nth(1)).toHaveText(
        /^\d{4}年\d{1,2}月\d{1,2}日 \d{1,2}:\d{2}$/,
      );
      // 徽章同词（#1259）：h1 里恰好一个「被打回」，整页没有「已拒绝」。
      await expect(h1Badge("被打回")).toHaveCount(1);
      await expect(worker.getByText("已拒绝", { exact: true })).toHaveCount(0);

      // 列表页同词（#1259）：卡片徽章「被打回」，整页没有「已拒绝」；
      // 看完回详情页再截图。
      await worker.goto("/worker/assignments");
      await expect(listCard).toHaveCount(1);
      await expect(listCard.getByText("被打回", { exact: true })).toHaveCount(1);
      await expect(worker.getByText("已拒绝", { exact: true })).toHaveCount(0);
      await worker.goto(`/worker/assignments/${assignment.id}`);
      await expect(h1Badge("被打回")).toHaveCount(1);
      await fullScreenshot("test-results/worker-1177-rejection-390-zh-CN.png");

      // 截完切回 en，不把语言偏好漏给后面的用例（写法同 #1148 用例）。
      await switchLang(worker, "en", `/worker/assignments/${assignment.id}`);
      await expect(
        worker.getByRole("heading", { name: "Rejection reason" }),
      ).toBeVisible();
    } finally {
      if (originalViewport) {
        await worker.setViewportSize(originalViewport);
      }
    }

    // 第二次打回：rejected 状态下重交就是重交凭证（夹具），再走一次
    // UI 表单——按钮换成「Open a Dispute」（#990），提交后直接进 Dispute。
    await submitEvidence("worker-1", assignment.id);
    await expectJobStatus(requester, job.id, "Evidence submitted");
    const disputeButton = requester.getByRole("button", {
      name: "Open a Dispute",
    });
    await expect(disputeButton).toBeVisible();
    await requester
      .getByLabel("Reason for the rejection")
      .fill("The rework is still not done, open a Dispute.");
    await requester
      .locator('input[name="photos"]')
      .setInputFiles([PLACEHOLDER_JPEG_PHOTO]);
    await disputeButton.click();
    await expect(disputeButton).toHaveCount(0);
    await expectJobStatus(requester, job.id, "In dispute");

    // 工人通知页第二条通知：第二次打回带 disputed 标记，文案换成
    // Dispute 版（en notifications.ts 的 evidenceRejectedDisputed）。
    await worker.goto("/worker/notifications");
    await expect(
      worker.locator("ul li").filter({
        hasText: `Completion evidence for job "${title}" was rejected and opened as a Dispute; an Operator will decide.`,
      }),
    ).toHaveCount(1);

    // 时间线 8 个节点（#1288 按时间先后）：凭证 → 被打回 → 第 5 个是
    //「已转交运营裁决」，done 带时间 → 第 6 个「Dispute 中」current；en 与
    // zh-CN 各断一次（验收标准写的是中文标签）。
    await worker.goto(`/worker/assignments/${assignment.id}`);
    await expect(items).toHaveCount(8);
    await expect(items.nth(4)).toContainText(
      "Referred to Operator for a decision",
    );
    await expect(items.nth(4).locator("p").nth(1)).toHaveText(
      /^\d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    );
    await switchLang(worker, "zh-CN", `/worker/assignments/${assignment.id}`);
    await expect(items).toHaveCount(8);
    await expect(items.nth(4)).toContainText("已转交运营裁决");
    await expect(items.nth(5)).toContainText("Dispute 中");
    await switchLang(worker, "en", `/worker/assignments/${assignment.id}`);
    await expect(items.nth(3)).toContainText("Sent back");
  });
  // 现场拍照输入（#411）：可见拍照 input 带 capture="environment" +
  // accept="image/*"；分两次各拍 1 张累加成 2 张（「Photos taken: 2
  // photos」，带 name 的隐藏 input 里 files 保留各自的 lastModified），
  // 提交签到成功、开工前照片 2 张。已有用例直接替换隐藏 input 的 files，
  // 绕开了累加逻辑，这条走可见拍照 input。
  test("Worker 用现场拍照输入分两次累加开工前照片并签到（#411）", async () => {
    const page = workerPage!;
    const cameraJob = await publishE2eJob(
      "requester-1",
      "E2E camera input job",
    );
    const cameraAssignment = await grab("worker-1", cameraJob.id);
    // 同上（#1616）：页面点击签到前先挪近 Time Window。
    await moveJobStartToSoon(cameraJob.id);
    await page.goto(`/worker/assignments/${cameraAssignment.id}`);

    // hydrate 后的可见拍照 input：label 关联、capture 与 accept 都在。
    const cameraInput = page.getByLabel("Photo before starting");
    await expect(cameraInput).toBeVisible();
    await expect(cameraInput).toHaveAttribute("capture", "environment");
    await expect(cameraInput).toHaveAttribute("accept", "image/*");
    // 没拍时控件上看得到「Take photo」（不是浏览器自带的「No file chosen」）。
    await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
    // 分两次各拍 1 张（buffer 形式的 setInputFiles 里 lastModified 是
    // 当前时间，两次相差，都在 grab 之后的核对窗口内），写法同 #320：
    // 先读回隐藏 input 里的实际值再比对。
    await cameraInput.setInputFiles(PLACEHOLDER_JPEG_PHOTO);
    await expect(page.getByText("Photos taken: 1 photo")).toBeVisible();
    // 拍过一张后，控件上真正显示「再拍一张」（可见文字，不只是
    // aria-label），可访问名也带上它。
    await expect(
      page.getByText("Take another photo", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Take photo", { exact: true })).toHaveCount(0);
    await expect(page.getByLabel("Take another photo")).toBeVisible();
    await page
      .getByLabel("Take another photo")
      .setInputFiles(PLACEHOLDER_JPEG_PHOTO);
    await expect(page.getByText("Photos taken: 2 photos")).toBeVisible();
    // 带 name 的隐藏 input 累加成 2 个文件，各自保留自己的 lastModified
    //（两次拍摄时间不同，没被覆盖或合并）。
    const mergedLastModified = await fileInputLastModified(
      page,
      'input[name="photo"]',
    );
    expect(mergedLastModified).toHaveLength(2);
    expect(mergedLastModified[0]).not.toBe(mergedLastModified[1]);
    for (const value of mergedLastModified) {
      expect(value).toMatch(/^\d{1,15}$/);
    }

    // 提交签到（浏览器不给定位权限，照常提交）：Timeline 前进，开工前
    // 照片 2 张都显示；提交里每个文件带一个 photoCapturedAt，值是各文件
    // 的 lastModified（累加的顺序与时间都没丢）。
    await installSubmissionRecorder(page);
    await page.getByRole("button", { name: "Check in", exact: true }).click();
    const items = page.locator("ol li");
    await expect(items.nth(1)).not.toHaveAttribute("aria-current", "step");
    await expect(page.getByAltText("Photo before starting")).toHaveCount(2);
    expect(await recordedCapturedAt(page)).toEqual([mergedLastModified]);
  });

  // 完工照片一次选超上限（#3311 票面 Browser check）：现建 Worker 抢单并
  // 签到（夹具），在完工表单的拍照输入上一次选 11 张——mergeFiles 截到
  // 10 张，页面出现「最多 10 张，已保留前 10 张」，计数显示 10 张，带
  // name 的隐藏 input 里恰好 10 个文件；选之前没有提示。
  test("完工照片一次选 11 张：保留前 10 张并提示，计数 10 张，中文（#3311）", async ({
    browser,
  }) => {
    const worker = await repo.createUser({
      phone: "+64210033112",
      role: "worker",
    });
    const job = await publishE2eJob("requester-1", "E2E completion photo cap job");
    const assignment = await grabAndCheckIn(worker.id, job.id);

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210033112", `/worker/assignments/${assignment.id}`);
      await switchLang(page, "zh-CN", `/worker/assignments/${assignment.id}`);
      // 等 hydrate 翻面（#2642）后再动文件控件。
      await expect(page.getByText("拍照", { exact: true })).toBeVisible();
      const hint = page.getByText("最多 10 张，已保留前 10 张", { exact: true });
      const photo = (i: number) => ({
        ...PLACEHOLDER_JPEG_PHOTO,
        name: `cap-${i}.jpg`,
      });

      // 选之前没有提示；一次选 11 张：截到 10 张并提示。提示的 live 区域
      // 先就常驻（空段）、截断时只换内容——随内容一起插入的不一定播报。
      await expect(hint).toHaveCount(0);
      await expect(
        page.locator('p[aria-live="polite"].text-destructive'),
      ).toHaveText("");
      await page
        .getByLabel("完工照片")
        .setInputFiles(Array.from({ length: 11 }, (_, i) => photo(i)));
      await expect(page.getByText("已拍 10 张")).toBeVisible();
      await expect(hint).toBeVisible();
      await expect(hint).toHaveAttribute("aria-live", "polite");
      expect(
        await page
          .locator('input[name="photos"]')
          .evaluate((el) => (el as HTMLInputElement).files?.length),
      ).toBe(10);
    } finally {
      await context.close();
    }
  });

  // #1295（票面 Browser check）：证据页财务确认裁决。另建 Worker 与新单
  // 并排在 describe 最后：不能确认上面的 disputeAssignmentId，也不能用
  // worker-1，否则会影响前面 Payout、收入页与 Reliability 的金额和分数断言。
  // 前面的 #760 用例（5346 行）把 operatorPage 切回了 operator-2（general），
  // 这里先切回 operator-1（finance；4886 行登录已消费原验证码，不撞限频）。
  test("证据页财务确认：finance 弹窗确认后已结案（#1295）；不带原因的驳回记录在页面上显示空值文案（#3815）", async () => {
    const page = operatorPage!;
    const disputeWorker = await repo.createUser({
      phone: "+64210000094",
      role: "worker",
    });
    financeConfirmedWorkerId = disputeWorker.id;
    const job = await publishE2eJob(
      "requester-1",
      "E2E finance confirm dispute job",
    );
    financeConfirmedJobId = job.id;
    const assignment = await grabAndCheckIn(disputeWorker.id, job.id);
    await submitEvidence(disputeWorker.id, assignment.id);
    await rejectOnce("requester-1", assignment.id);
    await submitEvidence(disputeWorker.id, assignment.id);
    await rejectOnce("requester-1", assignment.id);
    // #3667（#3645 拆 1/2，请求级 Browser check 的沉淀）：先由 operator-2
    // 提交一次 40% 拆分裁决，页面打开时还没有驳回，证据页 loader 下发的
    // verdictRejections 是空数组；operator-1（finance）驳回后 operator-2
    // 改交全额付 Worker，reload 后 loader 下发恰好一条驳回记录（驳回人、
    // 提交人按显示名，被驳回裁决的种类与比例；门面驳回不带原因，reason
    // 下发 null 而不是缺键，#3815），页面由 #3670 的
    // 「Verdict rejections」卡片展示。门面驳回不写审计，不影响后面审计页
    // 的断言。
    await submitMoneyVerdict("operator-2", assignment.id, {
      kind: "split",
      workerBps: 4000,
    });

    await login(page, "+64210000004", `/operator/disputes/${assignment.id}`);

    const rulingCard = page
      .getByRole("heading", { name: "Ruling status" })
      .locator("..");
    await expect(rulingCard).toHaveCount(1);
    await expect(
      rulingCard.getByText("Pending finance confirmation"),
    ).toBeVisible();
    const evidenceLoaderData = () =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __reactRouterDataRouter?: {
                state: { loaderData: Record<string, unknown> };
              };
            }
          ).__reactRouterDataRouter?.state.loaderData[
            "routes/operator.disputes.$assignmentId"
          ] as { verdictRejections?: unknown } | undefined,
      );
    // __reactRouterDataRouter 水合后才挂上：上面等到的文字 SSR 就有。
    await waitForHydration(page);
    expect((await evidenceLoaderData())?.verdictRejections).toEqual([]);

    await rejectMoneyVerdict("operator-1", assignment.id);
    await submitMoneyVerdict("operator-2", assignment.id, {
      kind: "payWorker",
    });
    await page.reload();
    await expect(
      rulingCard.locator("dd").filter({ hasText: "Pay worker in full" }),
    ).toHaveCount(1);
    await waitForHydration(page);
    expect((await evidenceLoaderData())?.verdictRejections).toEqual([
      {
        rejectedByName: "Operator 1",
        rejectedAt: expect.any(String),
        verdictKind: "split",
        workerBps: 4000,
        submittedByName: "Operator 2",
        submittedAt: expect.any(String),
        reason: null,
      },
    ]);
    // 页面上的「Verdict rejections」卡片（#3670）把这一行渲染出来：六列、
    // 驳回人是 operator-1 的显示名；命令层不带原因的驳回，原因格显示完整
    // 的空值文案（#3815）。表头限定在卡片内数——同页 Bad-faith 表也有
    // Reason 列；先断言行唯一再做单元格断言（#1101）。
    const rejectionCard = cardOf(page, "Verdict rejections");
    await expect(rejectionCard).toHaveCount(1);
    await expect(rejectionCard.locator("thead th")).toHaveCount(6);
    await expect(rejectionCard.locator("thead th").nth(5)).toHaveText(
      "Reason",
    );
    const rejectionRows = rejectionCard.locator("tbody tr");
    await expect(rejectionRows).toHaveCount(1);
    const rejectionCells = rejectionRows.first().locator("td");
    await expect(rejectionCells).toHaveCount(6);
    await expect(rejectionCells.nth(0)).toHaveText("Operator 1");
    await expect(rejectionCells.nth(5)).toHaveText(
      "— (no reason recorded)",
    );

    const confirmTrigger = rulingCard.getByRole("button", {
      name: "Confirm ruling",
    });
    await expect(confirmTrigger).toHaveCount(1);
    await confirmTrigger.click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("E2E finance confirm dispute job");
    await expect(dialog).toContainText("Pay worker in full");
    await expect(dialog).toContainText("NZ$120.00");
    await expect(dialog).toContainText("NZ$0.00");
    await dialog.getByRole("button", { name: "Confirm and resolve" }).click();

    await expect(
      rulingCard.getByText("Resolved", { exact: true }),
    ).toBeVisible();
    const confirmedByRow = rulingCard
      .locator("dt", { hasText: /^Confirmed by$/ })
      .locator("..");
    await expect(confirmedByRow).toHaveCount(1);
    await expect(confirmedByRow.locator("dd")).toHaveText("Operator 1");
    await expect(
      rulingCard.getByRole("button", { name: "Confirm ruling" }),
    ).toHaveCount(0);
  });

  // #1441、#1442（两张票面 Browser check 的沉淀）：财务在批次明细页登记转账
  // 结果——逐行（#1441）与全批（#1442）。
  // 紧接在 #1295 之后、#1523 之前：必须在 #686 收入页用例之后——它断言
  // #376 那一批「待转账不算已打款」（已打款累计 NZ$0.00）；operatorPage 在
  // #1295 用例末已登录 operator-1（finance）。不能排到 describe 最后：
  // 后面的 #1595（另派返修全程）会给 worker-2 记一笔返修费，本用例第二批
  // Run payout 断言只有 1 个 Worker、NZ$120.00，排在它后面会多出一行。
  // 第一批（worker-1 一行）先看被拒的提交（全批与逐行的「转账失败」不填
  // 原因：400、行与账本都不动），再逐行登记已转账，然后「全批已转账」——
  // 这一行已经登记过，一行都没登记：409 +「整批已被登记」提示（#3317），
  // 流水号不变。第二批由 #1295
  // 用例全额付款的 Worker 经页面 Run payout 建出，走逐行「转账失败」；
  // 失败把应付退回，第三次 Run payout 给同一个 Worker 再建一批，走
  //「全批已转账」（登记 1 行、跳过 0 行）。登记与账本分录同事务
  // （ADR 0015）：已转账记 PAYOUT_PENDING → PAIDOUT，Worker 收入页的
  // 已打款累计随之增加。
  // #1605（票面 Browser check 的沉淀）搭在第三批上：建批前把这个 Worker
  // 的账号直接写库改成银行 / 支行号不在登记范围内的历史账号——范围表之前
  // 存的账号不自动改、不删，建批时照样抄进批次行快照，明细页在账号下面
  // 标出提示（中英文），提醒打款前人工核对。
  test("批次明细页：全批 / 逐行的转账失败不填原因被拒且行不变；逐行登记已转账 / 转账失败、全批登记已转账后行显示操作人、时间与流水号或原因；全部登记过后再全批是 409 + 「整批已被登记」提示（#3317）；Worker 收入页已打款累计增加；银行 / 支行号不在登记范围内的历史账号在账号格标出（#1441、#1442、#1605）", async () => {
    const page = operatorPage!;
    const batchPath = `/operator/payouts/${payoutBatchId}`;
    // 登记表单（<Form method="post">）POST 到本路由的 .data。
    const recordPost = (path: string) =>
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.request().url()).pathname === `${path}.data`,
      );
    // 双击防重（#3643）：记下此后发往该路由的全部 POST 请求（不等响应），
    // 断言恰好几次用。
    const collectPosts = (path: string) => {
      const posts: Request[] = [];
      page.on("request", (request) => {
        const { pathname } = new URL(request.url());
        if (
          request.method() === "POST" &&
          (pathname === path || pathname === `${path}.data`)
        ) {
          posts.push(request);
        }
      });
      return posts;
    };
    const lineOf = async (lineId: string) =>
      (await repo.listPayoutLines()).find((line) => line.id === lineId);
    const resultsOn = async (lineId: string) =>
      (await repo.listPayoutLineResults()).filter(
        (result) => result.payoutLineId === lineId,
      );
    const paidOutAmountsOf = async (workerId: string) =>
      (await repo.listLedgerEntries())
        .filter((entry) => entry.to === `PAIDOUT:${workerId}`)
        .map((entry) => entry.amount);

    await page.goto(batchPath);
    const table = page.getByRole("table");
    await expect(table).toHaveCount(1);
    const line = table.locator("tbody tr");
    await expect(line).toHaveCount(1);
    await expect(line.getByRole("cell").nth(7)).toHaveText("Pending transfer");

    // #1607（验收标准 1）：1280px 下登记列竖排后九列表格放得进卡片——
    // 表格容器不横滚，两个登记按钮完整落在视口里、右边界不出表格容器
    // （#1441 验收时截断发生在卡片右边界和视口两处）。用完恢复原视口，
    // 免得影响后面的用例（写法同 #813 / #814 用例）。
    const overflowOf = (locator: Locator) =>
      locator.evaluate((el) => el.scrollWidth - el.clientWidth);
    const tableWrap = page.locator(
      "div.overflow-auto.rounded-control.border.border-border",
    );
    const transferredButton = page.getByRole("button", {
      name: "Transferred",
      exact: true,
    });
    const failedButton = page.getByRole("button", {
      name: "Transfer failed",
      exact: true,
    });
    const originalViewport = page.viewportSize();
    await page.setViewportSize({ width: 1280, height: 800 });
    try {
      await expect.poll(() => overflowOf(tableWrap)).toBeLessThanOrEqual(0);
      // 竖排后行变高，两个按钮一上一下，各自先滚进视口再断言，视口下缘
      // 不参与截断；卡片右边界若还在截按钮，滚完竖向位置也过不了 ratio 1。
      await transferredButton.scrollIntoViewIfNeeded();
      await expect(transferredButton).toBeInViewport({ ratio: 1 });
      await failedButton.scrollIntoViewIfNeeded();
      await expect(failedButton).toBeInViewport({ ratio: 1 });
      const wrapBox = await tableWrap.boundingBox();
      const transferredBox = await transferredButton.boundingBox();
      const failedBox = await failedButton.boundingBox();
      expect(wrapBox).not.toBeNull();
      expect(transferredBox).not.toBeNull();
      expect(failedBox).not.toBeNull();
      for (const buttonBox of [transferredBox!, failedBox!]) {
        expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(
          wrapBox!.x + wrapBox!.width,
        );
      }

      // #1607（验收标准 2）：1024px（Operator 最小宽度）下整页不出横向
      // 滚动条，九列表格在 DataTable 容器内自己横滚。
      await page.setViewportSize({ width: 1024, height: 768 });
      await expect
        .poll(() => overflowOf(page.locator("main")))
        .toBeLessThanOrEqual(0);
      const rootWrap = page.locator("body > div.flex.min-h-0");
      await expect.poll(() => overflowOf(rootWrap)).toBeLessThanOrEqual(0);
      await expect.poll(() => overflowOf(tableWrap)).toBeGreaterThan(0);
    } finally {
      if (originalViewport) {
        await page.setViewportSize(originalViewport);
      }
    }
    const transferForm = line.locator("form").filter({
      has: page.getByRole("button", { name: "Transferred", exact: true }),
    });
    const failForm = line.locator("form").filter({
      has: page.getByRole("button", { name: "Transfer failed", exact: true }),
    });
    await expect(transferForm).toHaveCount(1);
    await expect(failForm).toHaveCount(1);
    // 全批登记的两个表单（#1442）在表格上方，不带 lineId：按 hidden intent
    // 区分——按钮文案随语言变，第三批切到 zh-CN 后还要用同一个定位。
    const batchTransferForm = page.locator(
      'form:has(input[name="intent"][value="batch-paid"])',
    );
    const batchFailForm = page.locator(
      'form:has(input[name="intent"][value="batch-failed"])',
    );
    await expect(batchTransferForm).toHaveCount(1);
    await expect(batchFailForm).toHaveCount(1);
    await expect(batchTransferForm.getByRole("button")).toHaveText(
      "Mark all as transferred",
    );
    await expect(batchFailForm.getByRole("button")).toHaveText(
      "Mark all as transfer failed",
    );

    // 「全批转账失败」不填原因：400，原因必填的固定文案；这一行仍是待
    // 转账，一行都没登记。
    const batchRejectedPost = recordPost(batchPath);
    await batchFailForm.getByRole("button").click();
    expect((await batchRejectedPost).status()).toBe(400);
    await expect(page.getByRole("alert")).toHaveText(
      "Enter a failure reason before marking the whole batch as transfer failed.",
    );
    await expect(line.getByRole("cell").nth(7)).toHaveText("Pending transfer");
    expect(await resultsOn(payoutLineId)).toEqual([]);
    expect(await lineOf(payoutLineId)).toMatchObject({ status: "pending" });

    // 「转账失败」不填原因：400，表格上方是原因必填的固定文案（不回显
    // 原文）；行仍是待转账，登记记录与账本都没动。
    const rejectedPost = recordPost(batchPath);
    await failForm.getByRole("button").click();
    expect((await rejectedPost).status()).toBe(400);
    await expect(page.getByRole("alert")).toHaveText(
      "Enter a failure reason before marking this line as transfer failed.",
    );
    await expect(line.getByRole("cell").nth(7)).toHaveText("Pending transfer");
    expect(await resultsOn(payoutLineId)).toEqual([]);
    expect(await lineOf(payoutLineId)).toMatchObject({ status: "pending" });
    expect(await paidOutAmountsOf("worker-1")).toEqual([]);

    // #3317（CON-003）：另一个标签页（模拟另一位运营）在逐行登记之前
    // 就打开了这一批，停在「待转账」、全批卡片还在。整批都登记过后全批
    // 卡片隐藏（REF-052，#3800），并发落败只能从这种过期页面触发。
    const staleFirstPage = await page.context().newPage();
    await staleFirstPage.goto(batchPath);
    const staleFirstRow = staleFirstPage.getByRole("table").locator("tbody tr");
    await expect(staleFirstRow.getByRole("cell").nth(7)).toHaveText(
      "Pending transfer",
    );
    await expect(
      staleFirstPage.getByRole("button", { name: "Mark all as transferred" }),
    ).toHaveCount(1);

    // 填流水号登记「已转账」：状态变「已转账」，同一行显示操作人、登记
    // 时间与流水号，登记表单消失。
    await transferForm.getByLabel("Bank reference (optional)").fill("TX123");
    const paidPost = recordPost(batchPath);
    await transferForm.getByRole("button").click();
    expect((await paidPost).status()).toBe(200);
    await expect(line.getByRole("cell").nth(7)).toHaveText("Transferred");
    const record = line.getByRole("cell").nth(8);
    await expect(record.locator("dt")).toHaveText([
      "Operator",
      "Recorded at",
      "Bank reference",
    ]);
    await expect(record.locator("dd")).toContainText([
      "Operator 1",
      /\d{4}/,
      "TX123",
    ]);
    // #1607（验收标准 1）：已登记行（操作人、登记时间、流水号，允许折行）
    // 也不把表格撑出容器——1280 下容器不横滚（原视口即 1280 宽）。
    await expect.poll(() => overflowOf(tableWrap)).toBeLessThanOrEqual(0);
    await expect(line.locator("form")).toHaveCount(0);

    // #2282（#2258 问题 4 选 A）：登记过 TX123 后照父票 Scenario 从入口走
    // 一遍——/operator/payouts 点本批次历史行打开打款明细抽屉（这一行此刻
    // 已是 Transferred，正是 #2258 报截断的场景），1280×800 下明细格不折行；
    // 关抽屉点行末 P<seq> 链接回批次明细页，流水号 TX123 整段一行。en 存
    // 一张 1280 宽截图，视口用完恢复，免得影响后面的步骤。
    const scenarioViewport = page.viewportSize();
    if (!scenarioViewport) {
      throw new Error("operatorPage 需要固定视口：viewportSize() 为空");
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    try {
      // 历史行按批次链接的 href 定位：语言切换不改 href，en / zh-CN 两段
      // 都用这个办法找到本批次的行。
      await page.goto("/operator/payouts");
      expect(page.viewportSize()).toMatchObject({ width: 1280, height: 800 });
      const historyRow = page
        .locator("section")
        .filter({ has: page.getByRole("heading", { name: "Payout history" }) })
        .locator("tbody tr")
        .filter({ has: page.locator(`a[href="${batchPath}"]`) });
      await expect(historyRow).toHaveCount(1);
      await historyRow.click();
      const drawer = page.getByRole("dialog");
      await expect(drawer).toBeVisible();
      await expect(
        drawer.getByRole("heading", { name: "Payout detail" }),
      ).toBeVisible();
      const drawerWorkerRow = drawer
        .getByRole("row")
        .filter({ hasText: "Worker 1" });
      await expect(drawerWorkerRow).toHaveCount(1);
      await expect(drawerWorkerRow.getByRole("cell").nth(3)).toHaveText(
        "Transferred",
      );
      await expectDrawerLinesNoWrap(page, drawer);
      await page.keyboard.press("Escape");
      await expect(drawer).toBeHidden();

      const batchLink = historyRow.getByRole("cell").nth(6).getByRole("link");
      await expect(batchLink).toHaveCount(1);
      await batchLink.click();
      await expect(page).toHaveURL(new RegExp(`${batchPath}$`));
      await expect(drawer).toBeHidden();
      const referenceDd = page
        .getByRole("table")
        .locator("dd")
        .filter({ hasText: "TX123" });
      await expect(referenceDd).toHaveCount(1);
      await expectReferenceOneLine(referenceDd);
      await fullPageScreenshot(
        page,
        "test-results/payout-batch-reference-nowrap-1280-en.png",
      );
    } finally {
      await page.setViewportSize(scenarioViewport);
    }

    expect(await lineOf(payoutLineId)).toMatchObject({ status: "paid" });
    expect(await resultsOn(payoutLineId)).toMatchObject([
      {
        payoutLineId: payoutLineId,
        outcome: "paid",
        bankReference: "TX123",
        operatorId: "operator-1",
      },
    ]);
    expect(await paidOutAmountsOf("worker-1")).toEqual([10_766]);

    // REF-052（#3800）：这一批唯一的一行已登记，刷新过的页面不再显示
    // 全批卡片（先确认批次行表格在，再断言卡片不在，#1101）。
    await expect(line).toHaveCount(1);
    await expect(line.getByRole("cell").nth(7)).toHaveText("Transferred");
    await expect(batchTransferForm).toHaveCount(0);
    await expect(batchFailForm).toHaveCount(0);

    // #3317（CON-003）：过期标签页还显示「待转账」，点「全批已转账」——
    // 这一行已经登记过，一行都没登记、全部跳过算并发落败：409 + 表格
    // 上方一条「整批已被登记」的 alert，不是 200 +「登记 0 行」；409 后
    // 页面重读，这一行显示逐行登记的 TX123，账本没有新分录。
    await expect(staleFirstRow.getByRole("cell").nth(7)).toHaveText(
      "Pending transfer",
    );
    const batchSkippedPost = staleFirstPage.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.request().url()).pathname === `${batchPath}.data`,
    );
    await staleFirstPage
      .getByRole("button", { name: "Mark all as transferred" })
      .click();
    expect((await batchSkippedPost).status()).toBe(409);
    await expect(staleFirstPage.getByRole("alert")).toHaveText(
      "Every line in this batch already has a transfer result (someone else may have just recorded it), so nothing was recorded. Check each line's current status.",
    );
    await expect(staleFirstPage.getByRole("status")).toHaveCount(0);
    await expect(staleFirstRow.getByRole("cell").nth(7)).toHaveText(
      "Transferred",
    );
    await expect(
      staleFirstRow.getByRole("cell").nth(8).locator("dd"),
    ).toContainText(["Operator 1", /\d{4}/, "TX123"]);
    await staleFirstPage.close();
    await expect(record.locator("dd")).toContainText(["Operator 1", /\d{4}/, "TX123"]);
    expect(await lineOf(payoutLineId)).toMatchObject({ status: "paid" });
    expect(await resultsOn(payoutLineId)).toHaveLength(1);
    expect(await paidOutAmountsOf("worker-1")).toEqual([10_766]);

    // 第二批：给 #1295 用例全额付款的 Worker 存银行账户（账号合法、虚构），
    // 页面 Run payout 建批——此刻只有它有名下应付。
    await repo.saveWorkerBankAccount(
      {
        userId: financeConfirmedWorkerId,
        accountName: "E2E Finance Worker",
        accountNumber: "12-3456-0000009-401",
      },
      new Date(),
    );
    await page.goto("/operator/payouts");
    const runButton = page.getByRole("button", { name: "Run payout" });
    await expect(runButton).toBeEnabled();
    const payoutsBefore = await repo.listPayouts();
    await runButton.click();
    const dialog = page.getByRole("dialog");
    // #3743：没有 Recovery 扣回时不显示扣回行，Payable 等于 Actual
    // payout。先点取消：弹窗关闭、不建批次。
    await expect(dialog.getByText("Workers to pay: 1")).toBeVisible();
    await expect(dialog.getByText("Payable: NZ$120.00")).toBeVisible();
    // 按标签前缀否定：不论金额怎么格式化，扣回行都不该出现。
    await expect(dialog.getByText(/^Recovery deducted/)).toHaveCount(0);
    await expect(dialog.getByText("Actual payout: NZ$120.00")).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    expect(await repo.listPayouts()).toHaveLength(payoutsBefore.length);
    await runButton.click();
    await expect(dialog.getByText("Workers to pay: 1")).toBeVisible();
    await expect(dialog.getByText("Actual payout: NZ$120.00")).toBeVisible();
    // #3643（POUT-011）：确认按钮双击只发一次 POST、照常建批，不出现
    // 「打款金额已变化」类 409 提示。fetcher.submit 的 POST 在下一拍才发出，
    // 先 poll 等它出现，页面落定后再锁死恰好一次（防重缺失时是 2）。
    const runPosts = collectPosts("/operator/payouts");
    const payoutPost = recordPost("/operator/payouts");
    await dialog
      .getByRole("button", { name: "Confirm payout NZ$120.00" })
      .dblclick();
    expect((await payoutPost).status()).toBe(200);
    await expect.poll(() => runPosts.length).toBe(1);
    await expect(dialog).toBeHidden();
    await expect(
      page.getByRole("alert").filter({ hasText: "The payout amount has changed" }),
    ).toHaveCount(0);
    const created = (await repo.listPayouts()).filter(
      (payout) => !payoutsBefore.some((before) => before.id === payout.id),
    );
    expect(created).toHaveLength(1);
    expect(runPosts).toHaveLength(1);
    // #3315：库里已有第一批（worker-1 的行），第二批执行后补写的 payout.run
    // 只按本批次的行去重——恰好一条、主体是本批唯一的 Worker，不混入
    // 前一批的 worker-1。
    const { rows: secondRunAudit } = await pool.query(
      `select actor_user_id, subject_id from audit_log
        where action = 'payout.run' and object_id = $1`,
      [created[0]!.id],
    );
    expect(secondRunAudit).toEqual([
      { actor_user_id: "operator-1", subject_id: financeConfirmedWorkerId },
    ]);
    const failedBatchPath = `/operator/payouts/${created[0]!.id}`;
    const failedLines = (await repo.listPayoutLines()).filter(
      (batchLine) => batchLine.payoutId === created[0]!.id,
    );
    expect(failedLines).toMatchObject([
      { workerId: financeConfirmedWorkerId, status: "pending", amount: 12_000 },
    ]);
    const failedLineId = failedLines[0]!.id;

    // 填原因登记「转账失败」：状态变「转账失败」，同一行显示原因。
    await page.goto(failedBatchPath);
    const failedRow = page.getByRole("table").locator("tbody tr");
    await expect(failedRow).toHaveCount(1);
    await expect(failedRow.getByRole("cell").nth(7)).toHaveText(
      "Pending transfer",
    );

    // #1607（验收标准 1）：zh-CN 在登记前重复 1280 的布局断言——待转账
    // 行的「已转账」「转账失败」两个按钮完整可见，表格容器不横滚（原视口
    // 即 1280 宽）；看完切回 en，用英文 label 登记后不把语言漏给后面的用例。
    await switchLang(page, "zh-CN", failedBatchPath);
    const zhTransferredButton = page.getByRole("button", {
      name: "已转账",
      exact: true,
    });
    const zhFailedButton = page.getByRole("button", {
      name: "转账失败",
      exact: true,
    });
    await expect.poll(() => overflowOf(tableWrap)).toBeLessThanOrEqual(0);
    await zhTransferredButton.scrollIntoViewIfNeeded();
    await expect(zhTransferredButton).toBeInViewport({ ratio: 1 });
    await zhFailedButton.scrollIntoViewIfNeeded();
    await expect(zhFailedButton).toBeInViewport({ ratio: 1 });
    await switchLang(page, "en", failedBatchPath);

    // #3125（G4 POUT-012）：原因只填两个零宽字符（U+200B×2）被拒——400，
    // 表格上方是输入无效的固定文案（U+200B 不算 JS 空白，路由映射成
    // invalidInput）；行仍是待转账，没有登记记录，也没发 payoutFailed 通知。
    const payoutFailedNotices = async () =>
      (
        await pool.query(
          `select 1 from notifications where user_id = $1 and kind = 'payoutFailed'`,
          [financeConfirmedWorkerId],
        )
      ).rowCount;
    const noticesBefore = await payoutFailedNotices();
    await failedRow.getByLabel("Failure reason").fill("​​");
    const zeroWidthPost = recordPost(failedBatchPath);
    await failedRow
      .getByRole("button", { name: "Transfer failed", exact: true })
      .click();
    expect((await zeroWidthPost).status()).toBe(400);
    await expect(page.getByRole("alert")).toHaveText(
      "Some of the information you entered is not valid. Check the bank reference and failure reason, then try again.",
    );
    await expect(failedRow.getByRole("cell").nth(7)).toHaveText(
      "Pending transfer",
    );
    expect(await resultsOn(failedLineId)).toEqual([]);
    expect(await lineOf(failedLineId)).toMatchObject({ status: "pending" });
    expect(await payoutFailedNotices()).toBe(noticesBefore);

    // #3317（CON-003 浏览器验收）：另一个标签页（模拟另一位运营）在逐行
    // 登记之前就打开了这一批，看到的还是「待转账」。下面逐行登记「转账
    // 失败」之后，再回这个过期的标签页点「全批已转账」断言并发落败。
    const stalePage = await page.context().newPage();
    await stalePage.goto(failedBatchPath);
    const staleRow = stalePage.getByRole("table").locator("tbody tr");
    await expect(staleRow.getByRole("cell").nth(7)).toHaveText(
      "Pending transfer",
    );

    // #3643（POUT-022）：原因框填 501 字——不被截断，计数 501/500、出现
    // 超长提示、「转账失败」按钮禁用，硬点也不发请求；行仍是待转账。截
    // 1440×900 整页图（主链路视口 1280，截完恢复）。
    const failureReason = failedRow.getByLabel("Failure reason");
    const failButton = failedRow.getByRole("button", {
      name: "Transfer failed",
      exact: true,
    });
    const overlongHint =
      "The failure reason is over the 500-character limit. Shorten it to record the result.";
    await failureReason.fill("");
    await expect(
      failedRow.getByText("0/500 characters", { exact: true }),
    ).toBeVisible();
    await failureReason.fill("a".repeat(501));
    await expect(failureReason).toHaveValue("a".repeat(501));
    await expect(
      failedRow.getByText("501/500 characters", { exact: true }),
    ).toBeVisible();
    await expect(failedRow.getByText(overlongHint)).toBeVisible();
    await expect(failButton).toBeDisabled();
    const recordPosts = collectPosts(failedBatchPath);
    await failButton.click({ force: true });
    const viewportBefore = page.viewportSize()!;
    await page.setViewportSize({ width: 1440, height: 900 });
    await fullPageScreenshot(
      page,
      "test-results/payout-3643-reason-501-hint-1440-en.png",
    );
    await page.setViewportSize(viewportBefore);
    expect(recordPosts).toHaveLength(0);
    await expect(failedRow.getByRole("cell").nth(7)).toHaveText(
      "Pending transfer",
    );
    expect(await resultsOn(failedLineId)).toEqual([]);

    // #3643（POUT-011）：改成正常原因后双击「转账失败」——只发一次 POST，
    // 不出现「该行已有结果」（409 alreadyRecorded）提示。
    await failureReason.fill("Account closed");
    await expect(failedRow.getByText(overlongHint)).toHaveCount(0);
    await expect(failButton).toBeEnabled();
    const failedPost = recordPost(failedBatchPath);
    await failButton.dblclick();
    expect((await failedPost).status()).toBe(200);
    await expect(failedRow.getByRole("cell").nth(7)).toHaveText("Failed");
    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: "This line already has a transfer result" }),
    ).toHaveCount(0);
    // Form 提交的 POST 在下一拍才发出：先 poll 等它出现，登记结果落定后
    // 再锁死恰好一次（防重缺失时是 2）。
    await expect.poll(() => recordPosts.length).toBe(1);
    const failedRecord = failedRow.getByRole("cell").nth(8);
    await expect(failedRecord.locator("dt")).toHaveText([
      "Operator",
      "Recorded at",
      "Failure reason",
    ]);
    await expect(failedRecord.locator("dd")).toContainText([
      "Operator 1",
      /\d{4}/,
      "Account closed",
    ]);
    await expect(failedRow.locator("form")).toHaveCount(0);
    expect(recordPosts).toHaveLength(1);
    expect(await lineOf(failedLineId)).toMatchObject({ status: "failed" });
    expect(await resultsOn(failedLineId)).toMatchObject([
      { outcome: "failed", reason: "Account closed", operatorId: "operator-1" },
    ]);
    // 转账失败不进 PAIDOUT：这个 Worker 没有已打款分录。
    expect(await paidOutAmountsOf(financeConfirmedWorkerId)).toEqual([]);

    // #3317：过期标签页还显示「待转账」，点「全批已转账」——这一批唯一
    // 的一行已被刚才的逐行登记占了，一行都没登记：409 + 表格上方「整批
    // 已被登记」的 alert，没有「登记 0 行」的 status；409 后页面重读，
    // 这一行直接显示最新的「转账失败」与原因，不再停在「待转账」。行、
    // 登记记录与账本都不动。
    await expect(staleRow.getByRole("cell").nth(7)).toHaveText(
      "Pending transfer",
    );
    const stalePost = stalePage.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.request().url()).pathname ===
          `${failedBatchPath}.data`,
    );
    await stalePage
      .getByRole("button", { name: "Mark all as transferred" })
      .click();
    expect((await stalePost).status()).toBe(409);
    await expect(stalePage.getByRole("alert")).toHaveText(
      "Every line in this batch already has a transfer result (someone else may have just recorded it), so nothing was recorded. Check each line's current status.",
    );
    await expect(stalePage.getByRole("status")).toHaveCount(0);
    await expect(staleRow.getByRole("cell").nth(7)).toHaveText("Failed");
    await expect(staleRow.getByRole("cell").nth(8).locator("dd")).toContainText(
      ["Operator 1", /\d{4}/, "Account closed"],
    );
    await expect(staleRow.locator("form")).toHaveCount(0);
    expect(await lineOf(failedLineId)).toMatchObject({ status: "failed" });
    expect(await resultsOn(failedLineId)).toHaveLength(1);
    expect(await paidOutAmountsOf(financeConfirmedWorkerId)).toEqual([]);
    await stalePage.close();

    // zh-CN：行状态「转账失败」与登记按钮的措辞对齐（#1441 顺带改的
    // 文案），登记信息三项的标签是中文。看完切回 en，不把语言偏好漏给
    // 后面的 spec。
    await switchLang(page, "zh-CN", failedBatchPath);
    await expect(page.locator("h1")).toHaveText(
      `打款批次 P${created[0]!.seq}`,
    );
    await expect(failedRow.getByRole("cell").nth(7)).toHaveText("转账失败");
    await expect(failedRecord.locator("dt")).toHaveText([
      "操作人",
      "登记时间",
      "失败原因",
    ]);
    await expect(failedRecord.locator("dd")).toContainText([
      "运营 1",
      /\d{4}/,
      "Account closed",
    ]);
    // #1607（验收标准 1）：zh-CN 的已登记行（折行的失败原因）同样不把
    // 表格撑出容器。
    await expect.poll(() => overflowOf(tableWrap)).toBeLessThanOrEqual(0);
    await switchLang(page, "en", failedBatchPath);
    await expect(failedRow.getByRole("cell").nth(7)).toHaveText("Failed");

    // #1443（票面 Browser check 的沉淀）：回到 /operator/payouts，历史行的三项
    // 合计按批次行的转账状态各算各的——「已转账」列只算登记为已转账的行，
    // 转账失败的金额不进「已转账」。两批各按批次链接定位到唯一一行：
    // 第一批（worker-1，登记「已转账」）整笔在「已转账」列；第二批（登记
    //「转账失败」）整笔在「转账失败」列。每批点开抽屉，底部三行合计与
    // 三列逐项相同（列表与抽屉读同一个 totals）。
    await page.goto("/operator/payouts");
    const payoutHistory = page.locator("section", {
      has: page.getByRole("heading", { name: "Payout history" }),
    });
    const totalLabels = [
      "Total paid",
      "Total pending transfer",
      "Total failed",
    ];
    const historyRowOf = (path: string) =>
      payoutHistory
        .locator("tbody tr")
        .filter({ has: page.locator(`a[href="${path}"]`) });
    const expectedTotals: [string, string[]][] = [
      [batchPath, ["NZ$107.66", "NZ$0.00", "NZ$0.00"]],
      [failedBatchPath, ["NZ$0.00", "NZ$0.00", "NZ$120.00"]],
    ];
    for (const [path, amounts] of expectedTotals) {
      const historyRow = historyRowOf(path);
      await expect(historyRow).toHaveCount(1);
      await expect(historyRow.getByRole("cell")).toHaveCount(7);
      for (const [index, amount] of amounts.entries()) {
        await expect(historyRow.getByRole("cell").nth(index + 3)).toHaveText(
          amount,
        );
      }
      await historyRow.click();
      const drawer = page.getByRole("dialog");
      await expect(drawer).toBeVisible();
      const drawerTotals = drawer.locator("p").filter({ hasText: /^Total/ });
      await expect(drawerTotals).toHaveCount(3);
      await expect(drawerTotals.locator(":scope > span:first-child")).toHaveText(
        totalLabels,
      );
      await expect(drawerTotals.locator(":scope > span:last-child")).toHaveText(amounts);
      await page.keyboard.press("Escape");
      await expect(drawer).toBeHidden();
    }

    // 第三批：转账失败把应付退回（PAYOUT_PENDING → PAYABLE），再 Run payout
    // 给同一个 Worker 建一批，用「全批已转账」带流水号登记。
    // #1605：建批前把账号直接写库改成历史账号（银行 99 不在范围表里）。
    // 仓库不校验账号，页面表单（#1606 起）会挡掉这种账号，所以不走页面。
    await repo.saveWorkerBankAccount(
      {
        userId: financeConfirmedWorkerId,
        accountName: "E2E Finance Worker",
        accountNumber: "99-8888-7777777-000",
      },
      new Date(),
    );
    await page.goto("/operator/payouts");
    await expect(runButton).toBeEnabled();
    const payoutsBeforeThird = await repo.listPayouts();
    await runButton.click();
    await expect(dialog.getByText("Workers to pay: 1")).toBeVisible();
    await expect(dialog.getByText("Actual payout: NZ$120.00")).toBeVisible();
    const thirdPost = recordPost("/operator/payouts");
    await dialog
      .getByRole("button", { name: "Confirm payout NZ$120.00" })
      .click();
    await thirdPost;
    await expect(dialog).toBeHidden();
    const thirdCreated = (await repo.listPayouts()).filter(
      (payout) => !payoutsBeforeThird.some((before) => before.id === payout.id),
    );
    expect(thirdCreated).toHaveLength(1);
    const thirdBatchPath = `/operator/payouts/${thirdCreated[0]!.id}`;
    // 完整账号只从 getPayoutBatch 读（#1722，ADR 0015；listPayoutLines
    // 只剩掩码）。
    const thirdLines =
      (await repo.getPayoutBatch(thirdCreated[0]!.id))?.lines ?? [];
    // 批次行快照原样抄了写库的历史账号。
    expect(thirdLines).toMatchObject([
      {
        workerId: financeConfirmedWorkerId,
        status: "pending",
        amount: 12_000,
        accountNumber: "99-8888-7777777-000",
      },
    ]);
    const thirdLineId = thirdLines[0]!.id;

    await page.goto(thirdBatchPath);
    const thirdRow = page.getByRole("table").locator("tbody tr");
    await expect(thirdRow).toHaveCount(1);
    await expect(thirdRow.getByRole("cell").nth(7)).toHaveText(
      "Pending transfer",
    );
    // #1605：账号格是「账号 + 提示」——等宽字体的账号 span 里恰好是账号本身，
    // 标记排在它后面另起一行，全页恰好一个，在这一格里面。
    const thirdAccountCell = thirdRow.getByRole("cell").nth(2);
    const branchBadge = page.getByTestId("branch-unregistered-badge");
    await expect(branchBadge).toHaveCount(1);
    await expect(
      thirdAccountCell.getByTestId("branch-unregistered-badge"),
    ).toHaveCount(1);
    await expect(thirdAccountCell.locator("span.font-mono")).toHaveText(
      "99-8888-7777777-000",
    );
    await expect(branchBadge).toHaveText(
      "Bank / branch number not in the register — verify before paying",
    );
    // 打开页面只是读：仓库里的 Worker 账号行还在，没有被改掉（完整账号
    // 走解密入口读，#1463 起普通读取只回掩码）。
    expect(
      (await repo.listWorkerBankAccountsForPayout()).find(
        (account) => account.userId === financeConfirmedWorkerId,
      ),
    ).toMatchObject({ accountNumber: "99-8888-7777777-000" });
    // #3317：另一个标签页在全批登记之前打开这一批（停在「待转账」、全批
    // 卡片还在），下面切 zh-CN 后用它触发中文的「整批已被登记」409——
    // 整批登记过后刷新的页面不再有全批卡片（REF-052，#3800）。
    const staleThirdPage = await page.context().newPage();
    await staleThirdPage.goto(thirdBatchPath);
    const staleThirdRow = staleThirdPage.getByRole("table").locator("tbody tr");
    await expect(staleThirdRow.getByRole("cell").nth(7)).toHaveText(
      "Pending transfer",
    );
    await expect(
      staleThirdPage.getByRole("button", { name: "Mark all as transferred" }),
    ).toHaveCount(1);
    await batchTransferForm
      .getByLabel("Bank reference (optional, written to every line)")
      .fill("TX-BATCH");
    const thirdPaidPost = recordPost(thirdBatchPath);
    await batchTransferForm.getByRole("button").click();
    expect((await thirdPaidPost).status()).toBe(200);
    await expect(page.getByRole("status")).toHaveText(
      "Lines recorded: 1, lines skipped: 0",
    );
    await expect(thirdRow.getByRole("cell").nth(7)).toHaveText("Transferred");
    const thirdRecord = thirdRow.getByRole("cell").nth(8);
    await expect(thirdRecord.locator("dt")).toHaveText([
      "Operator",
      "Recorded at",
      "Bank reference",
    ]);
    await expect(thirdRecord.locator("dd")).toContainText([
      "Operator 1",
      /\d{4}/,
      "TX-BATCH",
    ]);
    expect(await lineOf(thirdLineId)).toMatchObject({ status: "paid" });
    expect(await resultsOn(thirdLineId)).toMatchObject([
      { outcome: "paid", bankReference: "TX-BATCH", operatorId: "operator-1" },
    ]);
    expect(await paidOutAmountsOf(financeConfirmedWorkerId)).toEqual([12_000]);

    // zh-CN：整批登记过后刷新的页面没有全批卡片（REF-052）；全批卡片
    // 按钮与输入框标签的中文文案由渲染测试覆盖
    // （app/routes/operator.payouts.$payoutId.render.test.tsx「全批登记的
    // zh-CN 文案」），这里不再在已登记完的页面上断言。过期标签页再点
    // 一次「全批已转账」一行都没登记（#3317：409 + 中文「整批已被登记」
    // alert——语言取 users.lang，切换后对旧页面的提交也回中文），流水号
    // 不变。看完切回 en，不把语言偏好漏给后面的 spec。
    await switchLang(page, "zh-CN", thirdBatchPath);
    await expect(thirdRow).toHaveCount(1);
    await expect(thirdRow.getByRole("cell").nth(7)).toHaveText("已转账");
    await expect(batchTransferForm).toHaveCount(0);
    await expect(batchFailForm).toHaveCount(0);
    const thirdSkippedPost = staleThirdPage.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.request().url()).pathname ===
          `${thirdBatchPath}.data`,
    );
    await staleThirdPage
      .getByRole("button", { name: "Mark all as transferred" })
      .click();
    expect((await thirdSkippedPost).status()).toBe(409);
    await expect(staleThirdPage.getByRole("alert")).toHaveText(
      "这一批的每一行都已登记过转账结果（可能已被他人登记），本次没有登记任何行。请查看各行最新状态。",
    );
    await expect(staleThirdRow.getByRole("cell").nth(7)).toHaveText("已转账");
    await staleThirdPage.close();
    await expect(thirdRecord.locator("dd")).toContainText([
      "运营 1",
      /\d{4}/,
      "TX-BATCH",
    ]);
    // #1605：历史账号的标记是中文；登记过转账结果后标记照样在。
    await expect(branchBadge).toHaveCount(1);
    await expect(branchBadge).toHaveText(
      "银行 / 支行号不在登记范围内，打款前请人工核对",
    );
    expect(await resultsOn(thirdLineId)).toHaveLength(1);

    // #2282：zh-CN 下把上面的场景再走一遍——抽屉里第三批已是「已转账」、
    // 明细格不折行；批次页流水号 TX-BATCH 整段一行。存一张 zh-CN 的
    // 1280 宽截图，看完切回 en，不把语言偏好漏给后面的步骤。
    await page.setViewportSize({ width: 1280, height: 800 });
    try {
      const zhHistoryRow = page
        .locator("section")
        .filter({ has: page.getByRole("heading", { name: "打款历史" }) })
        .locator("tbody tr")
        .filter({ has: page.locator(`a[href="${thirdBatchPath}"]`) });
      await switchLang(page, "zh-CN", "/operator/payouts");
      await expect(page.locator("h1")).toHaveText("打款与对账");
      expect(page.viewportSize()).toMatchObject({ width: 1280, height: 800 });
      await expect(zhHistoryRow).toHaveCount(1);
      await zhHistoryRow.click();
      const drawer = page.getByRole("dialog");
      await expect(drawer).toBeVisible();
      await expect(
        drawer.getByRole("heading", { name: "打款明细" }),
      ).toBeVisible();
      // 第三批的 Worker 是 #1295 用例新建的账号（没有 displayName），抽屉里
      // 显示的是 id；批次只有一行，取首行断言状态，不按名字筛。
      await expect(drawer.locator("tbody tr")).toHaveCount(1);
      await expect(
        drawer.locator("tbody tr").first().getByRole("cell").nth(3),
      ).toHaveText("已转账");
      await expectDrawerLinesNoWrap(page, drawer);
      await page.keyboard.press("Escape");
      await expect(drawer).toBeHidden();

      const zhBatchLink = zhHistoryRow
        .getByRole("cell")
        .nth(6)
        .getByRole("link");
      await expect(zhBatchLink).toHaveCount(1);
      await zhBatchLink.click();
      await expect(page).toHaveURL(new RegExp(`${thirdBatchPath}$`));
      await expect(drawer).toBeHidden();
      const zhReferenceDd = page
        .getByRole("table")
        .locator("dd")
        .filter({ hasText: "TX-BATCH" });
      await expect(zhReferenceDd).toHaveCount(1);
      await expectReferenceOneLine(zhReferenceDd);
      await fullPageScreenshot(
        page,
        "test-results/payout-batch-reference-nowrap-1280-zh.png",
      );
    } finally {
      await page.setViewportSize(scenarioViewport);
    }

    await switchLang(page, "en", thirdBatchPath);
    await expect(thirdRow.getByRole("cell").nth(7)).toHaveText("Transferred");

    // Worker 收入页的「已打款累计」按 PAIDOUT 余额算（#1308）：登记成
    // 已转账后增加这一行的金额（NZ$0.00 → NZ$107.66）；转账中清零（#1705）。
    // 转账失败的那一批不算，第三批是另一个 Worker 的，不进 worker-1 的累计。
    const worker = workerPage!;
    await switchLang(worker, "en", "/worker/earnings");
    const cards = worker.locator("div.grid > div");
    await expect(cards).toHaveCount(4);
    await expect(cards.nth(2)).toContainText("In transfer");
    await expect(cards.nth(2)).toContainText("NZ$0.00");
    await expect(cards.nth(3)).toContainText("Total paid out");
    await expect(cards.nth(3)).toContainText("NZ$107.66");
    // 打款记录（#1705）：同一行从「Pending transfer」变「Transferred」，实付
    // 等于「已打款累计」；页面不出现完整账号，也没有 Retention 字样。
    const workerHistoryRows = worker
      .locator("section", {
        has: worker.getByRole("heading", { name: "Payout history" }),
      })
      .locator("tbody tr");
    await expect(workerHistoryRows).toHaveCount(1);
    const workerHistoryCells = workerHistoryRows.getByRole("cell");
    await expect(workerHistoryCells.nth(1)).toHaveText("NZ$107.66");
    await expect(workerHistoryCells.nth(2)).toHaveText("NZ$12.34");
    await expect(workerHistoryCells.nth(3)).toHaveText("Transferred");
    await expect(worker.getByText("Pending transfer")).toHaveCount(0);
    await expect(worker.getByText(/Retention/i)).toHaveCount(0);
    expect(await worker.content()).not.toContain("12-3456-0000001-000");
    // 按单列表（#1706）：登记已转账后该单按最慢条目变「Paid out」徽章。
    const workerFundsSection = worker.locator("section", {
      has: worker.getByRole("heading", { name: "Funds by assignment" }),
    });
    const workerMainFlowRow = workerFundsSection
      .getByRole("row")
      .filter({ hasText: "E2E main flow job" });
    await expect(workerMainFlowRow).toHaveCount(1);
    await expect(
      workerMainFlowRow.getByText("Paid out", { exact: true }),
    ).toBeVisible();

    // worker-2（#1314 Scenario）：别人的批次行与按单行都不出现；先确认
    // 两个区块在，再做否定断言，定位不到时不能空过。
    const worker2 = worker2Page!;
    await worker2.goto("/worker/earnings");
    await expect(
      worker2.getByRole("heading", { name: "Payout history" }),
    ).toBeVisible();
    const worker2HistorySection = worker2.locator("section", {
      has: worker2.getByRole("heading", { name: "Payout history" }),
    });
    await expect(
      worker2HistorySection.getByText("No payouts yet."),
    ).toBeVisible();
    await expect(
      worker2.getByRole("heading", { name: "Funds by assignment" }),
    ).toBeVisible();
    const worker2FundsSection = worker2.locator("section", {
      has: worker2.getByRole("heading", { name: "Funds by assignment" }),
    });
    await expect(worker2.getByText("NZ$107.66")).toHaveCount(0);
    await expect(worker2.getByText("NZ$12.34")).toHaveCount(0);
    await expect(
      worker2FundsSection
        .getByRole("row")
        .filter({ hasText: "E2E main flow job" }),
    ).toHaveCount(0);
  });

  // #1523（票面验收 2）+ #1902（票面 Browser check）：证据页的 Check-in
  // 与完工定位、定位核对距离。另建 Worker、另造一张单并排在 describe
  // 最后（理由同上面的 #1295）：新单会留在 Dispute 列表里，放到前面会
  // 改坏 #1210 写死 1 行的断言。号码 91–99 已被别的用例占用（93 是
  // role-home 的 Worker）。两处定位取不同的坐标，每一行断言自己的链接
  // ——Check-in 与完工调换了也会变红。Job 走 publishE2eJob 的默认地址
  //（Mount Wellington，没有门牌级坐标）：两行各显示按城区中心点的估算
  //（期望公里数按同一口径现算），没有 Location Mismatch 标记。入口照
  // 票面：Operator 导航 → Dispute → 列表里按 Job 标题进证据页，不 goto。
  // 复用 #1295 结束时 operatorPage 的登录会话（operator-1，finance）：
  // 发码 60 秒限频，紧接着再登录会撞上；切 zh-CN 断言中文文案后 finally
  // 切回 en，不把语言留给后面的用例。
  test("Operator Dispute 证据页：从导航进入，Check-in 与完工各显示坐标、「Open in Maps」链接与按城区估算的距离，en / zh-CN 与 375 宽（#1523、#1902）", async () => {
    const page = operatorPage!;
    const disputeWorker = await repo.createUser({
      phone: "+64210000090",
      role: "worker",
    });
    const job = await publishE2eJob(
      "requester-1",
      "E2E dispute location job",
    );
    const pickupCenter = lookupSuburb("Mount Wellington", "Auckland");
    if (!pickupCenter) {
      throw new Error("nz-suburbs 表里查不到 Mount Wellington");
    }
    const checkInLocation: GeoFix = {
      lat: -36.8485,
      lng: 174.7633,
      accuracyM: 10,
      capturedAt: new Date(),
    };
    const completionLocation: GeoFix = {
      lat: -36.8523,
      lng: 174.7691,
      accuracyM: 12,
      capturedAt: new Date(),
    };
    // 期望的公里数按与 loader 同一口径现算（suburb 中心点 + haversine +
    // 整公里取整），坐标不写死成距离。
    const checkInKm = roundDistanceKm(haversineKm(checkInLocation, pickupCenter));
    const completionKm = roundDistanceKm(
      haversineKm(completionLocation, pickupCenter),
    );
    expect(checkInKm).not.toBe("<1");
    expect(completionKm).not.toBe("<1");
    const assignment = await grab(disputeWorker.id, job.id);
    await checkIn(disputeWorker.id, assignment.id, checkInLocation);
    await submitEvidence(
      disputeWorker.id,
      assignment.id,
      undefined,
      completionLocation,
    );
    await rejectOnce("requester-1", assignment.id);
    // 重交时也要带定位：证据页显示的是重交后的完工定位。
    await submitEvidence(
      disputeWorker.id,
      assignment.id,
      undefined,
      completionLocation,
    );
    await rejectOnce("requester-1", assignment.id);

    const nav = page.getByRole("navigation", {
      name: "Operator main navigation",
    });
    await expect(
      nav.getByRole("link", { name: "Dispute", exact: true }),
    ).toHaveCount(1);
    await nav.getByRole("link", { name: "Dispute", exact: true }).click();
    await expect(page).toHaveURL(/\/operator\/disputes$/);

    const evidenceLink = page.getByRole("link", {
      name: "E2E dispute location job",
      exact: true,
    });
    await expect(evidenceLink).toHaveCount(1);
    await expect(evidenceLink).toHaveAttribute(
      "href",
      `/operator/disputes/${assignment.id}`,
    );
    await evidenceLink.click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/disputes/${assignment.id}$`),
    );
    await expect(
      page.getByRole("heading", { level: 1, name: "E2E dispute location job" }),
    ).toBeVisible();

    // 定位区块先断言唯一，后面的「未提供定位」不出现才有意义（#1101）。
    const locationCard = page
      .getByRole("heading", { name: "Location", exact: true })
      .locator("..");
    await expect(locationCard).toHaveCount(1);
    const checkInRow = locationCard
      .locator("dt", { hasText: /^Check-in$/ })
      .locator("..");
    const completionRow = locationCard
      .locator("dt", { hasText: /^Completion$/ })
      .locator("..");
    await expect(checkInRow).toHaveCount(1);
    await expect(completionRow).toHaveCount(1);

    // 坐标按 4 位小数显示；链接的期望值手写（6 位小数），不在 spec 里调
    // mapPointUrl 算——改了链接格式，这里才会变红。#1902 起行里还有
    // 距离行，坐标取第一段 <p>。
    await expect(checkInRow.locator("dd p").first()).toHaveText(
      "-36.8485, 174.7633",
    );
    await expect(completionRow.locator("dd p").first()).toHaveText(
      "-36.8523, 174.7691",
    );
    const checkInLink = checkInRow.getByRole("link", { name: "Open in Maps" });
    const completionLink = completionRow.getByRole("link", {
      name: "Open in Maps",
    });
    await expect(checkInLink).toHaveCount(1);
    await expect(completionLink).toHaveCount(1);
    await expect(checkInLink).toHaveAttribute(
      "href",
      "https://www.google.com/maps/search/?api=1&query=-36.848500,174.763300",
    );
    await expect(completionLink).toHaveAttribute(
      "href",
      "https://www.google.com/maps/search/?api=1&query=-36.852300,174.769100",
    );
    for (const link of [checkInLink, completionLink]) {
      await expect(link).toHaveAttribute("target", "_blank");
      await expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
    await expect(
      locationCard.getByText("Location not provided"),
    ).toHaveCount(0);

    // #1902：Job 没有门牌级坐标，两行各显示按城区中心点的估算文案，没有
    // Location Mismatch 标记；#1523 的「Open in Maps」链接仍在（上面已
    // 各断言一次）。行可见后再断言没有标记，否定断言才不会空过（#1101）。
    const checkInDistance = checkInRow.getByText(
      `about ${checkInKm} km (estimated by suburb)`,
      { exact: true },
    );
    const completionDistance = completionRow.getByText(
      `about ${completionKm} km (estimated by suburb)`,
      { exact: true },
    );
    await expect(checkInDistance).toHaveCount(1);
    await expect(completionDistance).toHaveCount(1);
    await expect(checkInDistance).toBeVisible();
    await expect(completionDistance).toBeVisible();
    await expect(
      locationCard.getByText("Location Mismatch"),
    ).toHaveCount(0);
    await fullPageScreenshot(
      page,
      "test-results/operator-1902-dispute-location-check-desktop-en.png",
    );

    // zh-CN：同一页两行显示中文估算文案，页面不出现英文 Location
    // Mismatch；finally 里切回 en。切换语言是整页导航：行标签变成
    //「到场签到 / 完工」，要按中文标签重新定位（上面的 checkInRow 锁的是
    // 英文 dt 文本，切语言后查不到）。
    const evidenceUrl = `/operator/disputes/${assignment.id}`;
    try {
      await switchLang(page, "zh-CN", evidenceUrl);
      await expect(
        page.getByRole("heading", { level: 1, name: "E2E dispute location job" }),
      ).toBeVisible();
      const zhLocationCard = page
        .getByRole("heading", { name: "定位", exact: true })
        .locator("..");
      await expect(zhLocationCard).toHaveCount(1);
      const zhCheckInRow = zhLocationCard
        .locator("dt", { hasText: /^到场签到$/ })
        .locator("..");
      const zhCompletionRow = zhLocationCard
        .locator("dt", { hasText: /^完工$/ })
        .locator("..");
      await expect(zhCheckInRow).toHaveCount(1);
      await expect(zhCompletionRow).toHaveCount(1);
      const zhCheckInDistance = zhCheckInRow.getByText(
        `约 ${checkInKm} 公里（按城区估算）`,
        { exact: true },
      );
      const zhCompletionDistance = zhCompletionRow.getByText(
        `约 ${completionKm} 公里（按城区估算）`,
        { exact: true },
      );
      await expect(zhCheckInDistance).toHaveCount(1);
      await expect(zhCompletionDistance).toHaveCount(1);
      await expect(zhCheckInDistance).toBeVisible();
      await expect(zhCompletionDistance).toBeVisible();
      await expect(page.locator("body")).not.toContainText("Location Mismatch");

      // 票面验收 2（#1523、#1902）：375 宽整页截图（fullPageScreenshot），
      // 距离行一行排下、页面没有横向滚动（写法同 #1901 的 375 断言）。
      const originalViewport = page.viewportSize();
      if (!originalViewport) {
        throw new Error("operatorPage 需要固定视口：viewportSize() 为空");
      }
      await page.setViewportSize({ width: 375, height: 812 });
      try {
        await expect(zhCheckInDistance).toBeVisible();
        await expect(zhCompletionDistance).toBeVisible();
        const fits = await zhCheckInDistance.evaluate((el) => {
          const card = el.closest(".bg-card");
          if (!card) return false;
          const r = el.getBoundingClientRect();
          const c = card.getBoundingClientRect();
          return (
            el.scrollWidth <= el.clientWidth &&
            r.left >= c.left &&
            r.right <= c.right
          );
        });
        expect(fits).toBe(true);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth,
          ),
        ).toBe(true);
        await fullPageScreenshot(
          page,
          "test-results/operator-1902-dispute-location-check-375-zh-CN.png",
        );
      } finally {
        await page.setViewportSize(originalViewport);
      }
    } finally {
      await switchLang(page, "en", evidenceUrl);
    }
  });

  // #1609（票面验收 3；父票 #1512 的 Scenario）：Dispute 四眼原则——资金类
  // 裁决的确认人不能是提交人本人。另建 Worker、另造一张单并排在 describe
  // 最后（理由同上面的 #1523）：新单会留在 Dispute 列表里，不能排到 #1210
  // 写死 1 行的断言前面。裁决由 operator-1（finance）自己提交（走命令
  // 层，与页面的提交同一个门面），复用 #1295 用例登好的 operatorPage
  //（operator-1）：再登录会撞发码 60 秒限频。入口照票面：Operator 导航 →
  // Dispute → 列表里按 Job 标题进证据页，不 goto。「另一位财务确认成功」
  // 演示数据里走不了（只有 operator-1 一位 finance），由路由单测覆盖
  //（operator.disputes.$assignmentId.test.ts）。单跑（-g 过滤）时 #1295 被
  // 跳过、operatorPage 没登录：先落到一个运营页面，被弹到 /login 才补登录
  //（operator-1，finance）；整场跑时已登好，再登录会撞发码 60 秒限频。
  test("证据页四眼原则：提交人本人（finance）从导航进证据页，「Confirm ruling」不可用并写明原因，Dispute 仍待确认（#1609）", async () => {
    const page = operatorPage!;
    await page.goto("/operator/jobs");
    if (page.url().includes("/login")) {
      await login(page, "+64210000004", "/operator/jobs");
    }
    const disputeWorker = await repo.createUser({
      phone: "+64210000165",
      role: "worker",
    });
    const job = await publishE2eJob(
      "requester-1",
      "E2E self-submitted ruling job",
    );
    selfSubmittedRulingJobId = job.id;
    const assignment = await grabAndCheckIn(disputeWorker.id, job.id);
    await submitEvidence(disputeWorker.id, assignment.id);
    await rejectOnce("requester-1", assignment.id);
    await submitEvidence(disputeWorker.id, assignment.id);
    await rejectOnce("requester-1", assignment.id);
    // operator-1（finance）自己提交资金类裁决：待财务确认，不动账本。
    await submitMoneyVerdict("operator-1", assignment.id, {
      kind: "payWorker",
    });
    // 看页面前记下这张单的账本分录与 Assignment 状态：提交裁决不动账本，
    // 只有确认才写账、结案，看完页面后逐项比对。
    const ledgerBefore = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id,
    );

    const nav = page.getByRole("navigation", {
      name: "Operator main navigation",
    });
    const disputeLink = nav.getByRole("link", { name: "Dispute", exact: true });
    await expect(disputeLink).toHaveCount(1);
    await disputeLink.click();
    await expect(page).toHaveURL(/\/operator\/disputes$/);

    const evidenceLink = page.getByRole("link", {
      name: "E2E self-submitted ruling job",
      exact: true,
    });
    await expect(evidenceLink).toHaveCount(1);
    await expect(evidenceLink).toHaveAttribute(
      "href",
      `/operator/disputes/${assignment.id}`,
    );
    await evidenceLink.click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/disputes/${assignment.id}$`),
    );
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "E2E self-submitted ruling job",
      }),
    ).toBeVisible();
    // networkidle 等 JS 加载完、hydration 结束：下面的「不可用」「没有弹窗」
    // 要在已水合的页面上查才作数（SSR 的标记本来就带 disabled）。
    await page.waitForLoadState("networkidle");

    // 裁决区块先断言唯一；提交人是 operator-1 本人，状态仍是待财务确认。
    const rulingCard = page
      .getByRole("heading", { name: "Ruling status" })
      .locator("..");
    await expect(rulingCard).toHaveCount(1);
    await expect(
      rulingCard.getByText("Pending finance confirmation"),
    ).toBeVisible();
    const submittedByRow = rulingCard
      .locator("dt", { hasText: /^Submitted by$/ })
      .locator("..");
    await expect(submittedByRow).toHaveCount(1);
    await expect(submittedByRow.locator("dd")).toHaveText("Operator 1");

    // 票面验收 3：确认入口恰好一个、不可用，旁边写明原因；没有确认人。
    const confirmTrigger = rulingCard.getByRole("button", {
      name: "Confirm ruling",
    });
    await expect(confirmTrigger).toHaveCount(1);
    await expect(confirmTrigger).toBeDisabled();
    await expect(
      rulingCard.getByText(
        "A ruling you submitted must be confirmed by another finance operator.",
      ),
    ).toBeVisible();
    // 禁用的入口打不开确认弹窗，本页唯一的弹窗就是确认弹窗（ConfirmDialog）：
    // 按 DOM 数 <dialog>——关闭的 <dialog> 不在无障碍树里，用 role 找的话
    // 渲染了关闭的弹窗也查不出来。
    await expect(page.locator("dialog")).toHaveCount(0);
    // 「确认人」这一行常驻（没确认时显示占位「—」，#1295 确认后才换成名字）：
    // 先断言这一行唯一，再断言它的值是占位、不是任何 Operator。
    const confirmedByRow = rulingCard
      .locator("dt", { hasText: /^Confirmed by$/ })
      .locator("..");
    await expect(confirmedByRow).toHaveCount(1);
    await expect(confirmedByRow.locator("dd")).toHaveText("—");

    // Dispute 仍待确认：查库，提交人是 operator-1，确认留痕与结案时间都是
    // 空，Assignment 仍在 disputed；账本与看页面前逐条一致（没写账）。
    const disputes = await pool.query(
      `select submitted_by, verdict_kind, confirmed_by, confirmed_at, resolved_at
         from disputes
        where assignment_id = $1`,
      [assignment.id],
    );
    expect(disputes.rows).toEqual([
      {
        submitted_by: "operator-1",
        verdict_kind: "payWorker",
        confirmed_by: null,
        confirmed_at: null,
        resolved_at: null,
      },
    ]);
    expect((await repo.getAssignment(assignment.id))?.status).toBe("disputed");
    const ledgerAfter = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id,
    );
    expect(ledgerAfter).toEqual(ledgerBefore);
    // 上面的比对要有内容才作数：发布工单时托管资金的分录已经在了。
    expect(ledgerBefore.length).toBeGreaterThan(0);
  });

  // #2163（票面 Browser check 的沉淀，#956 拆）：Requester Job 页标题旁
  // 徽章按共用口径 disputeBadgeStatus——资金裁决经财务确认结案后显示
  //「Resolved」（zh-CN「已结案」）、neutral 灰（bg-muted）；只提交、未经
  // 财务确认的仍是「In dispute」。两张单都由上面的用例造好：#1295 确认
  // 结案的单、#1609 只提交未确认的单（不另造单：新的资金裁决会改动后面
  // 用例的 Payout 行数与 Dispute 列表）。结案后 Assignment 仍停在
  // disputed（#22 决定 2A）。入口照票面：从导航「My jobs」按 href 点进
  // 详情，不 goto 详情页。单跑（-g 过滤）时前面用例被跳过、没有这两张
  // 单，本用例不适用。
  test("Requester Job 页：Dispute 结案后标题旁徽章显示 Resolved / 已结案（neutral），未经财务确认的仍是 In dispute（#2163）", async () => {
    expect(financeConfirmedJobId).not.toBe("");
    expect(selfSubmittedRulingJobId).not.toBe("");
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");
    if (page.url().includes("/login")) {
      await login(page, REQUESTER_PHONE, "/requester/jobs/new");
    }
    const nav = page.getByRole("navigation", {
      name: "Requester main navigation",
    });
    const openFromMyJobs = async (id: string) => {
      await nav.getByRole("link", { name: "My jobs" }).click();
      await expect(page).toHaveURL(/\/requester\/jobs$/);
      await page.locator(`main a[href="/requester/jobs/${id}"]`).first().click();
      await expect(page).toHaveURL(new RegExp(`/requester/jobs/${id}$`));
    };
    // 标题旁的徽章：h1 里 rounded-full 的 span（StatusBadge），先断言恰好
    // 一个，再断言文案与色调。
    const heading = page.getByRole("heading", { level: 1 });
    const badge = heading.locator("span.rounded-full");

    await openFromMyJobs(financeConfirmedJobId);
    await expect(heading).toContainText("E2E finance confirm dispute job");
    await expect(badge).toHaveCount(1);
    await expect(badge).toHaveText("Resolved");
    await expect(badge).toHaveClass(/\bbg-muted\b/);
    // 只改展示：结案后 Assignment 仍停在 disputed（#22 决定 2A）。
    const statuses = await pool.query(
      `select status from assignments where job_id = $1`,
      [financeConfirmedJobId],
    );
    expect(statuses.rows).toEqual([{ status: "disputed" }]);

    const detailUrl = `/requester/jobs/${financeConfirmedJobId}`;
    await switchLang(page, "zh-CN", detailUrl);
    try {
      await expect(badge).toHaveCount(1);
      await expect(badge).toHaveText("已结案");
      await expect(badge).toHaveClass(/\bbg-muted\b/);
    } finally {
      await switchLang(page, "en", detailUrl);
    }

    await openFromMyJobs(selfSubmittedRulingJobId);
    await expect(heading).toContainText("E2E self-submitted ruling job");
    await expect(badge).toHaveCount(1);
    await expect(badge).toHaveText("In dispute");
    await expect(badge).not.toHaveClass(/\bbg-muted\b/);
  });

  // #3651（票面 Browser check 的沉淀，#3641 拆 1）：Requester My jobs 列表
  // 的行徽章与详情页同口径——#1295 财务确认结案的单显示「Resolved」
  //（zh-CN「已结案」）、neutral 灰；#1609 只提交未确认的单仍是
  //「In dispute」。复用 #2163 的两张单（不另造资金裁决，理由同上）。从
  // 导航「My jobs」进列表，按 href 定位桌面表格里那一行（Desktop Chrome
  // 下手机卡片隐藏），先断言行唯一，再断言行里徽章；最后从列表点进结案单
  // 详情，标题旁徽章同为 Resolved。单跑（-g 过滤）时本用例不适用。
  test("Requester My jobs 列表：Dispute 结案的行徽章显示 Resolved / 已结案，未经财务确认的仍是 In dispute，与详情页一致（#3651）", async () => {
    expect(financeConfirmedJobId).not.toBe("");
    expect(selfSubmittedRulingJobId).not.toBe("");
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");
    if (page.url().includes("/login")) {
      await login(page, REQUESTER_PHONE, "/requester/jobs/new");
    }
    await page
      .getByRole("navigation", { name: "Requester main navigation" })
      .getByRole("link", { name: "My jobs" })
      .click();
    await expect(page).toHaveURL(/\/requester\/jobs$/);
    const rowOf = (id: string) =>
      page
        .getByRole("main")
        .getByRole("row")
        .filter({ has: page.locator(`a[href="/requester/jobs/${id}"]`) });
    const rowBadge = (id: string) => rowOf(id).locator("span.rounded-full");
    const expectRowBadge = async (id: string, label: string) => {
      await expect(rowOf(id)).toHaveCount(1);
      await expect(rowBadge(id)).toHaveCount(1);
      await expect(rowBadge(id)).toHaveText(label);
    };

    await expectRowBadge(financeConfirmedJobId, "Resolved");
    await expect(rowBadge(financeConfirmedJobId)).toHaveClass(/\bbg-muted\b/);
    await expectRowBadge(selfSubmittedRulingJobId, "In dispute");
    await expect(rowBadge(selfSubmittedRulingJobId)).not.toHaveClass(
      /\bbg-muted\b/,
    );

    await switchLang(page, "zh-CN", "/requester/jobs");
    try {
      await expectRowBadge(financeConfirmedJobId, "已结案");
      await expectRowBadge(selfSubmittedRulingJobId, "Dispute 中");
    } finally {
      await switchLang(page, "en", "/requester/jobs");
    }

    await expectRowBadge(financeConfirmedJobId, "Resolved");
    await rowOf(financeConfirmedJobId)
      .locator(`a[href="/requester/jobs/${financeConfirmedJobId}"]`)
      .click();
    await expect(page).toHaveURL(
      new RegExp(`/requester/jobs/${financeConfirmedJobId}$`),
    );
    const detailBadge = page
      .getByRole("heading", { level: 1 })
      .locator("span.rounded-full");
    await expect(detailBadge).toHaveCount(1);
    await expect(detailBadge).toHaveText("Resolved");
  });

  // #3652（票面 Browser check 的沉淀，#3641 拆 2）：企业 Org jobs 列表的行
  // 徽章与详情页同口径——Dispute 已结案的行「Resolved」（zh-CN「已结案」），
  // 未结案的行「In dispute」（zh-CN「Dispute 中」）。不另造资金裁决（理由
  // 同 #2163）：新建一个 Organization（requester-1 管理员），把 #2163 的
  // 两张单临时挂到它名下（requester_id 改成 orgId），用例结束在 finally
  // 里改回 requester-1，不影响后面的用例。入口走导航：「Organization」→
  // 该组织行的「Jobs」。单跑（-g 过滤）时本用例不适用。
  test("Org jobs 列表：Dispute 结案的行徽章显示 Resolved / 已结案，未结案的仍是 In dispute / Dispute 中，与详情页一致（#3652）", async () => {
    expect(financeConfirmedJobId).not.toBe("");
    expect(selfSubmittedRulingJobId).not.toBe("");
    const page = requesterPage!;
    const organization = await seedE2eOrganization("E2E Dispute Badge Org Ltd");
    const jobIds = [financeConfirmedJobId, selfSubmittedRulingJobId];
    const moved = await pool.query(
      `update jobs set requester_id = $1 where id = any($2) and requester_id = 'requester-1'`,
      [organization.id, jobIds],
    );
    expect(moved.rowCount).toBe(2);
    try {
      await page.goto("/requester/jobs/new");
      if (page.url().includes("/login")) {
        await login(page, REQUESTER_PHONE, "/requester/jobs/new");
      }
      await page
        .getByRole("navigation", { name: "Requester main navigation" })
        .getByRole("link", { name: "Organization" })
        .click();
      await expect(page).toHaveURL(/\/requester\/organizations$/);
      const orgRow = page
        .locator("[data-organization-row]")
        .filter({ hasText: "E2E Dispute Badge Org Ltd" });
      await expect(orgRow).toHaveCount(1);
      await orgRow.getByRole("link", { name: "Jobs" }).click();
      const jobsPath = `/requester/organizations/${organization.id}/jobs`;
      await expect(page).toHaveURL(new RegExp(`${jobsPath}$`));

      // 桌面表格行（手机卡片在 Desktop Chrome 下隐藏）：按 href 定位，先
      // 断言行唯一，再断言行里徽章恰好一个与文案。
      const rowOf = (id: string) =>
        page
          .getByRole("main")
          .getByRole("row")
          .filter({ has: page.locator(`a[href="/requester/jobs/${id}"]`) });
      const rowBadge = (id: string) => rowOf(id).locator("span.rounded-full");
      const expectRowBadge = async (id: string, label: string) => {
        await expect(rowOf(id)).toHaveCount(1);
        await expect(rowBadge(id)).toHaveCount(1);
        await expect(rowBadge(id)).toHaveText(label);
      };

      await expectRowBadge(financeConfirmedJobId, "Resolved");
      await expect(rowBadge(financeConfirmedJobId)).toHaveClass(
        /\bbg-muted\b/,
      );
      await expectRowBadge(selfSubmittedRulingJobId, "In dispute");
      await expect(rowBadge(selfSubmittedRulingJobId)).not.toHaveClass(
        /\bbg-muted\b/,
      );

      await switchLang(page, "zh-CN", jobsPath);
      try {
        await expectRowBadge(financeConfirmedJobId, "已结案");
        await expectRowBadge(selfSubmittedRulingJobId, "Dispute 中");
      } finally {
        await switchLang(page, "en", jobsPath);
      }

      // 与详情页一致：从列表点进结案单，标题旁徽章同为 Resolved。
      await expectRowBadge(financeConfirmedJobId, "Resolved");
      await rowOf(financeConfirmedJobId)
        .locator(`a[href="/requester/jobs/${financeConfirmedJobId}"]`)
        .click();
      await expect(page).toHaveURL(
        new RegExp(`/requester/jobs/${financeConfirmedJobId}$`),
      );
      const detailBadge = page
        .getByRole("heading", { level: 1 })
        .locator("span.rounded-full");
      await expect(detailBadge).toHaveCount(1);
      await expect(detailBadge).toHaveText("Resolved");
    } finally {
      await pool.query(
        `update jobs set requester_id = 'requester-1' where id = any($1) and requester_id = $2`,
        [jobIds, organization.id],
      );
    }
  });

  // #2150（票面 Browser check 的沉淀）：Worker Assignment 详情页时间线——
  // 资金裁决经财务确认结案后，最后一个节点是「Resolved」（zh-CN「已结案」，
  // 与 #2163 徽章共用 common.status.disputeResolved），done、带结案时刻，
  // 没有「In dispute」「Accepted」「Paid out」节点；只提交、未经财务确认的
  // 单仍以「In dispute」为当前节点，「Accepted」「Paid out」upcoming。两张
  // 单复用上面造好的 #1295（Worker +64210000094）与 #1609（Worker
  // +64210000165）单，两位 Worker 都没在页面登录过，各开一个新上下文登录，
  // 不撞发码限频。单跑（-g 过滤）时前面用例被跳过、没有这两张单，本用例
  // 不适用。
  test("Worker 详情页时间线：Dispute 结案后最后一个节点是 Resolved / 已结案（done、带时刻），未确认的仍是 In dispute（#2150）", async ({
    browser,
  }) => {
    expect(financeConfirmedJobId).not.toBe("");
    expect(selfSubmittedRulingJobId).not.toBe("");
    const assignmentOf = async (id: string) => {
      const rows = await pool.query<{ id: string }>(
        `select id from assignments where job_id = $1`,
        [id],
      );
      expect(rows.rows).toHaveLength(1);
      return rows.rows[0].id;
    };
    const resolvedAssignmentId = await assignmentOf(financeConfirmedJobId);
    const ongoingAssignmentId = await assignmentOf(selfSubmittedRulingJobId);
    const resolvedAt = await pool.query<{ resolved_at: Date }>(
      `select resolved_at from disputes where assignment_id = $1`,
      [resolvedAssignmentId],
    );
    expect(resolvedAt.rows).toHaveLength(1);

    const openAs = async (phone: string, path: string) => {
      const context = await browser.newContext({
        baseURL: process.env.E2E_BASE_URL,
      });
      const page = await context.newPage();
      await login(page, phone, path);
      await expect(page).toHaveURL(new RegExp(`${path}$`));
      return { context, page };
    };

    // 结案单：6 个节点全 done，最后是 Resolved + 结案时刻（en 格式）。
    const resolvedPath = `/worker/assignments/${resolvedAssignmentId}`;
    const resolved = await openAs("+64210000094", resolvedPath);
    try {
      const page = resolved.page;
      const items = page.locator("ol li");
      await expect(items).toHaveCount(6);
      // 每个节点 innerText 第一行是标签（第二行是时间）。
      const labels = (await items.allInnerTexts()).map((t) => t.split("\n")[0]);
      expect(labels).toEqual([
        "Grabbed",
        "Checked in",
        "Evidence submitted",
        "Sent back",
        "Referred to Operator for a decision",
        "Resolved",
      ]);
      await expect(page.locator('ol li[aria-current="step"]')).toHaveCount(0);
      const last = items.last();
      await expect(last).toContainText(
        formatDateTime(resolvedAt.rows[0].resolved_at, "en"),
      );
      await expect(last.locator("svg.text-success")).toHaveCount(1);
      const timeline = page.locator("ol");
      await expect(timeline).not.toContainText("In dispute");
      await expect(timeline).not.toContainText("Accepted");
      await expect(timeline).not.toContainText("Paid out");
      // #2165（票面 Browser check 1）：标题旁徽章恰好一个，显示 Resolved、
      // neutral 灰（bg-muted）；Assignment 仍是 disputed（#22 决定 2A）。
      const badge = page
        .getByRole("heading", { level: 1 })
        .locator("span.rounded-full");
      await expect(badge).toHaveCount(1);
      await expect(badge).toHaveText("Resolved");
      await expect(badge).toHaveClass(/\bbg-muted\b/);

      await switchLang(page, "zh-CN", resolvedPath);
      await expect(items).toHaveCount(6);
      await expect(items.last()).toContainText("已结案");
      await expect(badge).toHaveCount(1);
      await expect(badge).toHaveText("已结案");
      await expect(badge).toHaveClass(/\bbg-muted\b/);
      await expect(items.last()).toContainText(
        formatDateTime(resolvedAt.rows[0].resolved_at, "zh-CN"),
      );
      await switchLang(page, "en", resolvedPath);
    } finally {
      await resolved.context.close();
    }

    // 只提交未确认：当前节点仍是 In dispute，Accepted / Paid out upcoming。
    const ongoingPath = `/worker/assignments/${ongoingAssignmentId}`;
    const ongoing = await openAs("+64210000165", ongoingPath);
    try {
      const page = ongoing.page;
      const items = page.locator("ol li");
      await expect(items).toHaveCount(8);
      const current = page.locator('ol li[aria-current="step"]');
      await expect(current).toHaveCount(1);
      await expect(current).toContainText("In dispute");
      await expect(items.nth(6)).toContainText("Accepted");
      await expect(items.nth(7)).toContainText("Paid out");
      for (const i of [6, 7]) {
        await expect(items.nth(i)).not.toHaveAttribute("aria-current", "step");
        await expect(
          items.nth(i).locator("svg.text-muted-foreground"),
        ).toHaveCount(1);
      }
      await expect(page.locator("ol")).not.toContainText("Resolved");
      // #2165（票面 Browser check 2）：未经财务确认的单徽章仍是 In dispute。
      const badge = page
        .getByRole("heading", { level: 1 })
        .locator("span.rounded-full");
      await expect(badge).toHaveCount(1);
      await expect(badge).toHaveText("In dispute");
      await expect(badge).not.toHaveClass(/\bbg-muted\b/);
    } finally {
      await ongoing.context.close();
    }
  });

  // #3653（票面 Browser check 的沉淀，#3641 拆 3）：Worker My assignments
  // 列表与详情页同口径——财务确认结案的单（#1295）归已完成分组、行徽章
  // Resolved（zh-CN「已结案」、neutral 灰）；只提交未确认的（#1609）仍在
  // 进行中分组、徽章 In dispute。复用 #2163 的两张单（不另造资金裁决，
  // 理由同 #3651）。列表是卡片不是表格：按分组小节（h2 标题）+ 卡片链接
  // href 定位，先断言卡片唯一，再断言行里徽章。放 #2150 之后：两个账号
  // 都在上面登录过，这里用 loginSoon 兜 60 秒发码限频的重试。单跑（-g
  // 过滤）时本用例不适用。
  test("Worker My assignments 列表：Dispute 结案的单归已完成分组、行徽章 Resolved / 已结案，未确认的仍在进行中显示 In dispute（#3653）", async ({
    browser,
  }) => {
    expect(financeConfirmedJobId).not.toBe("");
    expect(selfSubmittedRulingJobId).not.toBe("");
    const assignmentOf = async (id: string) => {
      const rows = await pool.query<{ id: string }>(
        `select id from assignments where job_id = $1`,
        [id],
      );
      expect(rows.rows).toHaveLength(1);
      return rows.rows[0].id;
    };
    const resolvedAssignmentId = await assignmentOf(financeConfirmedJobId);
    const ongoingAssignmentId = await assignmentOf(selfSubmittedRulingJobId);

    const openAs = async (phone: string) => {
      const context = await browser.newContext({
        baseURL: process.env.E2E_BASE_URL,
      });
      const page = await context.newPage();
      await loginSoon(page, phone, "/worker/assignments");
      return { context, page };
    };
    // 分组小节按 h2 标题定位（en 固定 In progress / Completed；小节始终
    // 渲染，没有记录时空状态兜底）。Worker 外壳没有 <main> 地标（只有
    // Requester / Operator 外壳有），不能用 getByRole("main") 限定。
    const sectionOf = (page: Page, heading: string) =>
      page.locator("section").filter({
        has: page.getByRole("heading", {
          level: 2,
          name: heading,
          exact: true,
        }),
      });
    const cardOf = (section: Locator, assignmentId: string) =>
      section.locator(`a[href="/worker/assignments/${assignmentId}"]`);

    // 结案单：卡片只在已完成分组，徽章恰好一个、Resolved、neutral 灰。
    const resolved = await openAs("+64210000094");
    try {
      const page = resolved.page;
      const resolvedCard = cardOf(
        sectionOf(page, "Completed"),
        resolvedAssignmentId,
      );
      await expect(resolvedCard).toHaveCount(1);
      await expect(
        cardOf(sectionOf(page, "In progress"), resolvedAssignmentId),
      ).toHaveCount(0);
      const badge = resolvedCard.locator("span.rounded-full");
      await expect(badge).toHaveCount(1);
      await expect(badge).toHaveText("Resolved");
      await expect(badge).toHaveClass(/\bbg-muted\b/);

      // 中文：同一行徽章为「已结案」（分组小节标题变「已完成」）。
      await switchLang(page, "zh-CN", "/worker/assignments");
      try {
        const zhCard = cardOf(sectionOf(page, "已完成"), resolvedAssignmentId);
        await expect(zhCard).toHaveCount(1);
        const zhBadge = zhCard.locator("span.rounded-full");
        await expect(zhBadge).toHaveCount(1);
        await expect(zhBadge).toHaveText("已结案");
      } finally {
        await switchLang(page, "en", "/worker/assignments");
      }
    } finally {
      await resolved.context.close();
    }

    // 未确认单：卡片只在进行中分组，徽章 In dispute。
    const ongoing = await openAs("+64210000165");
    try {
      const page = ongoing.page;
      const ongoingCard = cardOf(
        sectionOf(page, "In progress"),
        ongoingAssignmentId,
      );
      await expect(ongoingCard).toHaveCount(1);
      await expect(
        cardOf(sectionOf(page, "Completed"), ongoingAssignmentId),
      ).toHaveCount(0);
      const badge = ongoingCard.locator("span.rounded-full");
      await expect(badge).toHaveCount(1);
      await expect(badge).toHaveText("In dispute");
      await expect(badge).not.toHaveClass(/\bbg-muted\b/);
    } finally {
      await ongoing.context.close();
    }
  });

  // #2165（票面 Browser check 3、4）：Operator 证据页标题下方的 Assignment
  // 状态徽章——资金裁决经财务确认结案后显示 Resolved、neutral 灰
  //（bg-muted），只提交待财务确认的仍是 In dispute。复用 #1295 / #1609
  // 用例造好的两张单；以普通运营 operator-2（general）新开上下文登录。
  // 页首徽章是 assignmentId 小字前紧邻的 span.rounded-full（Bad-faith
  // 卡片另有自己的胶囊，不能混进来）。单跑（-g 过滤）时没有这两张单，
  // 本用例不适用。
  test("Operator 证据页：Dispute 结案后状态徽章显示 Resolved（neutral），待财务确认的仍是 In dispute（#2165）", async ({
    browser,
  }) => {
    expect(financeConfirmedJobId).not.toBe("");
    expect(selfSubmittedRulingJobId).not.toBe("");
    const assignmentOf = async (id: string) => {
      const rows = await pool.query<{ id: string }>(
        `select id from assignments where job_id = $1`,
        [id],
      );
      expect(rows.rows).toHaveLength(1);
      return rows.rows[0].id;
    };
    const resolvedAssignmentId = await assignmentOf(financeConfirmedJobId);
    const ongoingAssignmentId = await assignmentOf(selfSubmittedRulingJobId);
    const headerBadge = (page: Page, assignmentId: string) =>
      page
        .locator("span.text-xs.text-muted-foreground")
        .filter({ hasText: new RegExp(`^${assignmentId}$`) })
        .locator(
          "xpath=preceding-sibling::span[1][contains(@class, 'rounded-full')]",
        );

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await context.newPage();
      const resolvedPath = `/operator/disputes/${resolvedAssignmentId}`;
      await login(page, "+64210000005", resolvedPath);
      await expect(page).toHaveURL(new RegExp(`${resolvedPath}$`));
      const resolvedBadge = headerBadge(page, resolvedAssignmentId);
      await expect(resolvedBadge).toHaveCount(1);
      await expect(resolvedBadge).toHaveText("Resolved");
      await expect(resolvedBadge).toHaveClass(/\bbg-muted\b/);
      // 只改展示：Assignment 仍停在 disputed。
      const statuses = await pool.query(
        `select status from assignments where id = $1`,
        [resolvedAssignmentId],
      );
      expect(statuses.rows).toEqual([{ status: "disputed" }]);

      await page.goto(`/operator/disputes/${ongoingAssignmentId}`);
      const ongoingBadge = headerBadge(page, ongoingAssignmentId);
      await expect(ongoingBadge).toHaveCount(1);
      await expect(ongoingBadge).toHaveText("In dispute");
      await expect(ongoingBadge).not.toHaveClass(/\bbg-muted\b/);
    } finally {
      await context.close();
    }
  });

  // #3654（票面 Browser check 的沉淀，#3641 拆 4）：运营 Jobs 列表（表格
  // 与窄屏卡片）和 Job 详情的 Status 不再显示 Job 停留的 Grabbed——财务
  // 确认结案的单（#1295）显示「Resolved」（zh-CN「已结案」），只提交未
  // 确认的单（#1609）显示「In dispute」。复用 #2163 的两张单（不另造资金
  // 裁决，理由同 #3651）。普通运营 operator-2 在 #2165 刚登录过，新上下文
  // 用 loginSoon 兜 60 秒发码限频。列表分页（#3087），按库里排序算出各自
  // 所在页再打开；表格 / 卡片各渲染一份链接，按容器（table / ul）区分。
  // 单跑（-g 过滤）时本用例不适用。
  test("Operator Jobs 列表与 Job 详情 Status：Dispute 结案显示 Resolved / 已结案，未确认的显示 In dispute，不再显示 Grabbed（#3654）", async ({
    browser,
  }) => {
    expect(financeConfirmedJobId).not.toBe("");
    expect(selfSubmittedRulingJobId).not.toBe("");
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      viewport: { width: 1280, height: 800 },
    });
    try {
      const page = await context.newPage();
      await loginSoon(page, "+64210000005", "/operator/jobs");
      await expect(page).toHaveURL(/\/operator\/jobs$/);

      const tableBadge = (id: string) =>
        page
          .locator("table")
          .getByRole("row")
          .filter({ has: page.locator(`a[href="/operator/jobs/${id}"]`) })
          .locator("span.rounded-full");
      const expectTableBadge = async (id: string, label: string) => {
        await page.goto(await operatorJobsPageHrefOf(id));
        await expect(tableBadge(id)).toHaveCount(1);
        await expect(tableBadge(id)).toHaveText(label);
      };
      await expectTableBadge(financeConfirmedJobId, "Resolved");
      await expectTableBadge(selfSubmittedRulingJobId, "In dispute");

      // 窄屏卡片（xl 以下，#1059）：卡片里的状态徽章同口径。
      await page.setViewportSize({ width: 1024, height: 768 });
      try {
        for (const [id, label] of [
          [financeConfirmedJobId, "Resolved"],
          [selfSubmittedRulingJobId, "In dispute"],
        ] as const) {
          await page.goto(await operatorJobsPageHrefOf(id));
          const card = page
            .locator("ul li")
            .filter({ has: page.locator(`a[href="/operator/jobs/${id}"]`) });
          await expect(card).toHaveCount(1);
          await expect(card).toBeVisible();
          const badge = card.locator("span.rounded-full");
          await expect(badge).toHaveCount(1);
          await expect(badge).toHaveText(label);
        }
      } finally {
        await page.setViewportSize({ width: 1280, height: 800 });
      }

      // Job 详情 Job 卡「Status」行：按 DetailRow 的标签 span 定位右侧值
      // 里的徽章（Worker 卡「Assignment status」行另有徽章，不整页搜字）。
      const statusRowBadge = (label: string) =>
        page
          .locator("span.text-muted-foreground")
          .filter({ hasText: new RegExp(`^${label}$`) })
          .locator("xpath=following-sibling::span[1]")
          .locator("span.rounded-full");
      for (const [id, label] of [
        [financeConfirmedJobId, "Resolved"],
        [selfSubmittedRulingJobId, "In dispute"],
      ] as const) {
        await page.goto(await operatorJobsPageHrefOf(id));
        await page.locator(`table a[href="/operator/jobs/${id}"]`).click();
        await expect(page).toHaveURL(new RegExp(`/operator/jobs/${id}$`));
        await expect(statusRowBadge("Status")).toHaveCount(1);
        await expect(statusRowBadge("Status")).toHaveText(label);
      }

      // 中文界面：结案单详情 Status 为「已结案」，列表行同为「已结案」。
      const resolvedDetail = `/operator/jobs/${financeConfirmedJobId}`;
      await page.goto(resolvedDetail);
      await switchLang(page, "zh-CN", resolvedDetail);
      try {
        await expect(statusRowBadge("状态")).toHaveCount(1);
        await expect(statusRowBadge("状态")).toHaveText("已结案");
        await expectTableBadge(financeConfirmedJobId, "已结案");
        await expectTableBadge(selfSubmittedRulingJobId, "Dispute 中");
      } finally {
        await switchLang(page, "en", "/operator/jobs");
      }

      // 只改展示：两张单的 Job 仍停在 grabbed（#22 决定 2A）。
      const jobs = await pool.query(
        `select status from jobs where id = any($1)`,
        [[financeConfirmedJobId, selfSubmittedRulingJobId]],
      );
      expect(jobs.rows).toEqual([{ status: "grabbed" }, { status: "grabbed" }]);
    } finally {
      await context.close();
    }
  });
});
