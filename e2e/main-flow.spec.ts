// 主链路 e2e 场景（#194，2/3 见 #231）：跑在生产构建 + 临时库上，由
// npm run e2e（e2e/run.ts）编排。serial：步骤之间共享同一个临时库与
// 登录态，必须按顺序走。requester-1 / worker-1 各占一个 context（worker
// 必须单独 context，共用会顶掉 requester 的会话 cookie），整场各只登录
// 一次（发码 60 秒限频）。本票做 Requester 侧已有页面的真实断言：发布页
// 无支付入口、列表 / 详情的价格拆分、404 与 403；发布页的 UI 发布是
// test.fixme（需要在线支付网关，尚未开票），Job 由 support/flow 夹具发布。
// Worker 侧（#235）：可抢列表 → 详情抢单 → Assignment 详情 → 列表消失 →
// worker-2 看「Already grabbed」→ requester 打开 worker 区 403。
// #232 起 Worker / Requester 的后续动作由 support/flow 夹具代做（Worker 端
// Check-in / Evidence 的 UI 已由 #320 落地、有自己的真实用例；#239 起
// Requester 端的确认验收也走 UI；#1094 起打回（Requester 详情页的打回
// 按钮）也走 UI）。Payout 也走 UI（#1309）：财务二次确认后执行（#375 的执行
// 按钮），打款页统计与历史行抽屉有真实断言。
import { readFile } from "node:fs/promises";
import {
  expect,
  test,
  type APIResponse,
  type Locator,
  type Page,
  type Request,
} from "@playwright/test";
import { createCookie } from "react-router";

import { PRESET_CATEGORIES, snapshotOf } from "../app/core/category";
import { t, type Lang } from "../app/i18n";
import { CATEGORY_GROUPS } from "../app/worker/category-group";
import { assertCents } from "../app/core/money";
import { preconditionOf } from "../app/core/marketplace/shared";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { DEFAULT_NO_SHOW_GRACE_MINUTES } from "../app/core/no-show";
import { FakeNotifier } from "../app/core/fakes";
import { noShowRule } from "../app/core/no-show-rule";
import type { Assignment, GeoFix } from "../app/core/ports";
import { PostgresIdentityVerificationStore } from "../app/db/postgres-identity-verification-store";
import {
  formatDateTime,
  formatDayKey,
  formatTimeWindow,
  localDayKey,
} from "../app/i18n/datetime";
import { nzLocalToUtc } from "../app/i18n/nz-time";
import { roundDistanceKm } from "../app/core/distance-rounding";
import { haversineKm } from "../app/core/geo";
import { lookupSuburb } from "../app/core/nz-suburbs";
import { sourceHashOf } from "../app/core/translation";
import { tierForWorker } from "../app/core/tier";
import { REWORK_WINDOW_MS } from "../app/core/acceptance";
import { maskNzBankAccount } from "../app/worker/bank-account";
import { toDateTimeLocalValue } from "../app/requester/reopen-end-form";
import {
  decryptBankAccountNumber,
  decryptSensitiveText,
} from "../app/worker/bank-account-crypto.server";
import {
  advanceRefunds,
  backdateReworkOrder,
  e2ePhotoStore,
  marketplace,
  moveJobStartToSoon,
  pool,
  rawRepo,
  repo,
  setJobCoords,
  warrantyClaims,
} from "./support/db";
import { cardOf, cell, rowsOf } from "./support/detail-rows";
import {
  stubRefundRequests,
  stubRequests,
} from "./support/external-api-stub";
import {
  CANDIDATE_FIELDS,
  CANDIDATE_ID,
  CANDIDATE_LABEL,
  CANDIDATE_LAT,
  CANDIDATE_LNG,
  CANDIDATE_QUERY,
  KEYBOARD_CANDIDATES,
  KEYBOARD_QUERY,
  NO_MATCH_QUERY,
  PARTIAL_CANDIDATE,
  PARTIAL_QUERY,
  SLOW_CANDIDATE,
  SLOW_DELAY_MS,
  SLOW_QUERY,
} from "./support/address-candidate";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { submitNativeForm } from "./support/native-form";
import { clickNav } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";
import { postStripeWebhookEvent } from "./support/stripe-webhook";
import { chooseJobSort, jobSortSelect } from "./support/job-toolbar";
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
  submitMoneyVerdict,
  withdrawAfterRejectedVariation,
} from "./support/flow";

const REQUESTER_PHONE = "+64210000001";

/**
 * Requester 直接 POST 发起 Warranty Claim（#1685 票面：「Requester 直接
 * POST raiseWarrantyClaim」）。走页面所在 context 的 request（带同一份
 * 登录 cookie，页面须已打开站内地址），不跟随重定向：成功是 302 回详情页，被挡是 409 并重渲染
 * 本页、带「已有 Claim」的提示。
 */
async function postRaiseWarrantyClaim(
  page: Page,
  detailUrl: string,
  description: string,
): Promise<{ status: number; location: string | undefined; body: string }> {
  const response = await page.request.post(detailUrl, {
    form: { intent: "raiseWarrantyClaim", description },
    // 同浏览器的同源表单提交一样带上 Origin：构建里的 allowedActionOrigins
    // 校验没有 / 不匹配 Origin 的 action 请求会回 403。
    headers: { Origin: new URL(page.url()).origin },
    maxRedirects: 0,
  });
  return {
    status: response.status(),
    location: response.headers()["location"],
    body: await response.text(),
  };
}

/** 某个 Assignment 下全部 Claim 的 [id, status]，按发起先后（#1685）。 */
async function claimStatusesOf(
  assignmentId: string,
): Promise<Array<[string, string]>> {
  const { rows } = await pool.query<{ id: string; status: string }>(
    `select id, status from warranty_claims
      where assignment_id = $1
      order by raised_at, id`,
    [assignmentId],
  );
  return rows.map((row) => [row.id, row.status]);
}

/** 发起被挡（409 alreadyOpen）时页面上的提示（en）。 */
const ALREADY_OPEN_MESSAGE =
  "This job already has a Warranty Claim. Refresh to see its status.";
const WORKER_PHONE = "+64210000002";
// worker-2（#235）：看「已被抢走」的第二个 Worker，自己占一个 context，
// 整场只登录一次（发码 60 秒限频）。
const WORKER2_PHONE = "+64210000003";
// #1620 的第三个 Worker：跑到整场最后，worker-1 名下未结的单已到 Tier
// 并发上限（#1177 用例占掉最后一个名额）、worker-2 又被 #898 的三次放弃
// 暂停抢单，两个共享会话都抢不了新单；照 role-home.spec 的写法用 repo
// 现建成 Worker（login 辅助的表单不带 role 字段，全新号码会停在登录页
// 的选角色一步）。号段按 logout.spec 的约定从 +64210000099 往下排，
// …000090–…000099 已被本文件与 role-home.spec 的现建账号占满（如
// …000097 是越权访问用例现建的 outsider Requester），从 …000089 接着排。
const WORKER3_PHONE = "+64210000089";
// seed 只建 requester-1（app/db/seed.ts）：现建第二个 Requester，用来断言
// 「别人的单」对 requester-1 是 404。号码取 E.164 且不在 seed 里。
const OTHER_REQUESTER_PHONE = "+64210000099";
// #2515 身份核验照片用例的专用号：Worker、本单 Requester、Organization
// Member、无关 Requester（各登录一次，不与别的用例共用），以及不登录的
// Organization 管理员。
const IV_WORKER_PHONE = "+642100025150";
const IV_REQUESTER_PHONE = "+642100025151";
const IV_MEMBER_PHONE = "+642100025152";
const IV_OUTSIDER_PHONE = "+642100025153";
const IV_ORG_ADMIN_PHONE = "+642100025154";
// #2541 身份核验状态页的专用号：现建的 Worker，没有任何核验记录。
const IV_STATUS_WORKER_PHONE = "+642100025410";
// #2519 抢单身份核验门槛的专用号：现建的 Worker，从未提交核验开始。
const IV_GRAB_WORKER_PHONE = "+642100025190";
// #2542 身份核验提交表单的专用号：现建的 Worker，没有任何核验记录。
const IV_SUBMIT_WORKER_PHONE = "+642100025420";
// #2520 抢单列表未核验横幅的专用号：未核验 Worker（rawRepo 现建，没有核验
// 记录）与已核验 Worker（repo 现建，自动附 verified 记录，同种子 worker-1
// 的 ensureSeedVerified；不复用 worker-1，避开它的 60 秒发码限频）。
const IV_BANNER_UNVERIFIED_PHONE = "+642100025200";
const IV_BANNER_VERIFIED_PHONE = "+642100025201";
// #2645 横幅不折行与「我的」页核验入口成组的专用号：未核验 Worker（rawRepo
// 现建，没有核验记录）。
const IV_BANNER_NOWRAP_PHONE = "+642100026450";
// #2592 Operator 身份核验审核队列的专用号：现建的 Worker（rawRepo，没有核验
// 记录，走 UI 提交一条待审核）与 general、finance 两档现建 Operator（不复用
// operator-1 / operator-2，避开它们在别的用例里的 60 秒发码限频）。
const IV_REVIEW_WORKER_PHONE = "+642100025920";
const IV_REVIEW_GENERAL_OPERATOR_PHONE = "+642100025921";
const IV_REVIEW_FINANCE_OPERATOR_PHONE = "+642100025922";
// #2664 重新提交标记的对照 Worker：rawRepo 现建、直接经 Store 提交一条待审
// 核验（从没被驳回），不登录。
const IV_REVIEW_OTHER_WORKER_PHONE = "+642100025923";
// #2593 Operator 审核通过的专用号：现建的 Worker（rawRepo，没有核验记录，
// 走 UI 提交一条待审核）与现建的 general Operator（不复用上面 #2592 的号，
// 避开 60 秒发码限频）。
const IV_APPROVE_WORKER_PHONE = "+642100025930";
const IV_APPROVE_OPERATOR_PHONE = "+642100025931";
// #2644 两个标签页同时提交核验的专用号：现建的已核验 Worker（repo 现建，
// 自动附 verified 记录），不复用种子 worker，避开 60 秒发码限频。
const IV_TWO_TABS_WORKER_PHONE = "+642100026440";
// #2665 核验页「已通过」说明的专用号：现建的已核验 Worker（repo 现建，自动
// 附 verified 记录），不复用种子 worker，避开 60 秒发码限频。
const IV_VERIFIED_HINT_WORKER_PHONE = "+642100026650";
// #1610：从没发过码的临时号（不在 seed / 夹具里，也没有用例给它发码）。
// 登录页验证码步骤的用例拿它提交错误验证码，action 回 no_challenge：不写
// 库、不计尝试次数，用几次都不影响别的账号。
const NO_CHALLENGE_PHONE = "021 999 0001";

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

/**
 * 断言 Requester 详情页 h1 里的状态徽章：徽章没有 role / testid，限定在
 * h1（可访问名是「标题 + 状态」）内并用 exact 避免和标题子串互相命中、
 * 也避免 strict 违规。服务端无缓存，夹具每次推进后 goto 拿到的都是
 * 新渲染，不需要 reload 等待。
 */
async function expectJobStatus(page: Page, jobId: string, status: string) {
  await page.goto(`/requester/jobs/${jobId}`);
  await expect(
    page.getByRole("heading", { level: 1 }).getByText(status, { exact: true }),
  ).toBeVisible();
}

/**
 * seed 建的演示 Organization（#1316，app/db/seed.ts）：requester-1 当管理员。
 * 主链路里 requester-1 还是 "E2E Organization Ltd"（seedE2eOrganization）
 * 的管理员，按名字区分。
 */
async function demoOrganization() {
  const demoOrg = (await repo.listOrganizationsForUser("requester-1")).find(
    (org) => org.name === "Demo Organization Ltd",
  );
  if (demoOrg === undefined) {
    throw new Error("seed 没建出演示 Organization（#1316）");
  }
  return demoOrg;
}

/** 演示 Organization 的付款方式页路径。 */
async function demoOrganizationPaymentMethodPath(): Promise<string> {
  const demoOrg = await demoOrganization();
  return `/requester/organizations/${demoOrg.id}/payment-method`;
}

/**
 * 付款方式页的门禁 403（#1316）：页面请求返回 403 错误页（调用方保证
 * page 已登录、界面语言是英文），.data 请求直达页面 loader，同样是 403。
 */
async function expectPaymentMethodPageForbidden(page: Page, path: string) {
  const origin = new URL(process.env.E2E_BASE_URL!).origin;
  const response = await page.goto(path);
  expect(response?.status()).toBe(403);
  await expect(
    page.getByRole("heading", { name: "You don't have access to this page" }),
  ).toBeVisible();
  const dataResponse = await page.request.get(`${origin}${path}.data`);
  expect(dataResponse.status()).toBe(403);
}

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
 * 付款方式页 action（#1319、#1390）的三个表单：发起绑定（intent=start）、
 * 完成绑定（intent=confirm）、解绑（intent=remove）。门禁在读表单之前，
 * 所以 confirm 带的 setupIntentId 用不到，随便给一个形状合法的值。
 */
const PAYMENT_METHOD_ACTION_FORMS = [
  { intent: "start" },
  { intent: "confirm", setupIntentId: "seti_e2e_never_reaches_gateway" },
  { intent: "remove" },
] as const;

/**
 * 付款方式页 action（#1319）的两种 POST 地址：页面上的 fetcher 发的是
 * `.data` POST（单次抓取），直接提交表单地址是文档 POST。两者走同一个
 * action 和同一串门禁，所以都测。
 */
const PAYMENT_METHOD_ACTION_TARGETS = ["", ".data"] as const;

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

/**
 * 付款方式页 action（#1319）被门禁挡下：状态码符合预期，并且不带
 * Set-Cookie（被拒的请求不能动会话 cookie）。
 *
 * expected 是 "4xx" 时只要求是 4xx、不是 5xx，不写死状态码：带外站 Origin
 * 的请求在生产构建下先被 React Router 的 CSRF 检查挡下（400），去掉框架
 * 这一层时由路由的 rejectCrossSitePost 挡（403），被谁拦下都算安全，口径同
 * scripts/smoke-prod.ts。能精确到 403 的是框架放行、只能靠路由自己挡的请求。
 */
async function expectActionRejected(
  responsePromise: Promise<APIResponse>,
  expected: "4xx" | 403,
  label: string,
) {
  const response = await responsePromise;
  const status = response.status();
  expect(status, `${label}：是 4xx`).toBeGreaterThanOrEqual(400);
  expect(status, `${label}：不是 5xx`).toBeLessThan(500);
  if (expected === 403) {
    expect(status, `${label}：状态码`).toBe(403);
  }
  expect(
    response
      .headersArray()
      .filter((header) => header.name.toLowerCase() === "set-cookie"),
    `${label}：不带 Set-Cookie`,
  ).toEqual([]);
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

/** 账号页的保存请求（客户端 <Form> 提交，POST 发往 /account.data）。 */
function accountPost(page: Page) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.request().url().endsWith("/account.data"),
  );
}

/** 账号页的 loader 重验证请求（保存后重定向回 /account 时框架发的 GET）。 */
function accountRevalidate(page: Page) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.request().url()).pathname === "/account.data",
  );
}

test.describe.serial("主链路", () => {
  let requesterPage: Page | undefined;
  let workerPage: Page | undefined;
  let worker2Page: Page | undefined;
  // Operator 整场共用一个 context（#337）：运营后台的两步共用 operator-2
  // 的登录，发码 60 秒限频下每个账号只登录一次。
  let operatorPage: Page | undefined;
  /** 夹具发布的 Job id：serial 的用例之间共享。 */
  let jobId = "";
  /** 同一张 Job 的标题：通知文案插标题（#1052），取不到才回落编号。 */
  let jobTitle = "";
  /** worker-1 在 UI 上抢第一张 Job 得到的 Assignment id（#235）。 */
  let assignmentId = "";
  /** Dispute 支线的第二张 Job id（与第一张分开，accept 与 dispute 互斥）。 */
  let disputeJobId = "";
  /** Dispute 支线的 Assignment id（#824 的 Rework 支线夹具要用）。 */
  let disputeAssignmentId = "";
  /** Worker 主动发起 Dispute 的 Assignment id（#810 的译文断言要用）。 */
  let raiseDisputeAssignmentId = "";
  /** requester-1 的 no-warranty open Job id（#739 拉黑过滤的断言用）。 */
  let noWarrantyJobId = "";
  /** 别的 Requester（OTHER_REQUESTER_PHONE）发的 Job id（#637 ?from= 反例用）。 */
  let otherRequesterJobId = "";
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
  });

  test.afterAll(async () => {
    await requesterPage?.context().close();
    await workerPage?.context().close();
    await worker2Page?.context().close();
    await operatorPage?.context().close();
  });

  // #572：公共首页换成简单欢迎页（模板 Welcome 已删），文案走字典。未登录时
  // 语言走 lang cookie；语言切换只剩 en / zh-CN 两项（#584 已去掉繁体中文）。
  // 断言完切回英文，不把语言偏好漏给后面的步骤（同 #362 的写法）。
  test("首页：未登录看到欢迎文案与登录链接，语言切换生效（#572）", async () => {
    const page = requesterPage!;
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Welcome to Worko",
    );
    await expect(
      page.getByRole("link", { name: "Log in" }),
    ).toHaveAttribute("href", "/login");
    // 模板的 React Router 宣传块已随 app/welcome/ 删除。
    await expect(page.getByText("React Router")).toHaveCount(0);
    // 语言切换只有两个选项，选项显示语言自身的名称，不随界面语言翻译（#584、#2440）。
    const langSelect = page.getByLabel("Language");
    await expect(langSelect.locator("option")).toHaveCount(2);
    await expect(langSelect.locator("option")).toHaveText([
      "English",
      "中文",
    ]);
    // 选中即切换（#2440）：水合后的页面上没有可见的「切换」按钮。noscript
    // 里的退路在启用 JS 的浏览器里是纯文本，角色查询找不到它；若水合失败
    // React 把 noscript 子树客户端渲染出来，这里就会变红。
    await expect(
      page.getByRole("button", { name: /Switch|切换/ }),
    ).toHaveCount(0);
    await expect(langSelect).toHaveValue("en");

    // 选中即切换（#2440 Browser check）：带查询串打开首页，等水合完（水合前
    // 改下拉不会提交），在下拉里选「中文」，不点任何按钮页面就换成中文；
    // 路径和查询串不变，下拉选中 zh-CN，aria-label 换成「语言」。
    await page.goto("/?from=e2e");
    await page.waitForLoadState("networkidle");
    await page.getByLabel("Language").selectOption("zh-CN");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page).toHaveURL(/\/\?from=e2e$/);
    const zhSelect = page.getByLabel("语言");
    await expect(zhSelect).toHaveValue("zh-CN");
    await expect(zhSelect).toHaveAttribute("aria-label", "语言");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "欢迎使用 Worko",
    );
    // 键盘可操作：从页首按 Tab 第一个落到语言下拉，全局 :focus-visible 的
    // 焦点环（实线 outline）可见。
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await page.keyboard.press("Tab");
    await expect(zhSelect).toBeFocused();
    await expect(zhSelect).toHaveCSS("outline-style", "solid");
    await expect(
      page.getByRole("link", { name: "登录" }),
    ).toHaveAttribute("href", "/login");

    await switchLang(page, "en", "/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Welcome to Worko",
    );
  });

  // #1717：公开法务页 /privacy、/terms 未登录可访问，正文来自 app/legal，
  // draft 时顶部有「待律师定稿」标记。排在 Requester 登录之前（此刻没有会话）；
  // 用页顶的语言切换（选中即切换，#2440）切中文，断言完切回英文。
  test("法务页：未登录打开 /privacy 与 /terms，200、待定稿标记，语言切换生效（#1717）", async () => {
    const page = requesterPage!;
    const privacy = await page.goto("/privacy");
    expect(privacy?.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Privacy Policy",
    );
    await expect(page.getByRole("alert")).toHaveCount(1);
    await expect(page.getByRole("alert")).toContainText(
      "Awaiting final legal review",
    );
    const sections = page.getByRole("heading", { level: 2 });
    for (const heading of ["Mobile number", "Location", "Photos", "Bank account"]) {
      await expect(sections.filter({ hasText: heading })).toHaveCount(1);
    }

    await page.getByLabel("Language").selectOption("zh-CN");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "隐私政策",
    );
    await expect(page).toHaveURL(/\/privacy$/);
    await expect(page.getByRole("alert")).toContainText("待律师定稿");
    for (const heading of ["手机号", "定位", "照片", "银行账号"]) {
      await expect(sections.filter({ hasText: heading })).toHaveCount(1);
    }

    await switchLang(page, "en", "/terms");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Terms of Service",
    );
    const terms = await page.goto("/terms");
    expect(terms?.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Terms of Service",
    );
    await expect(page.getByRole("alert")).toContainText(
      "Awaiting final legal review",
    );
  });

  // #1734：首页介绍页、/privacy、/terms 底部的公开页脚（contentinfo，在
  // main 之外）各有隐私政策与服务条款两个链接，文字随语言变化。排在 Requester
  // 登录之前（首页要未登录才是介绍页）；断言完切回英文。
  test("公开页脚：首页与法务页底部有隐私政策、服务条款链接，随语言切换（#1734）", async () => {
    const page = requesterPage!;
    await page.goto("/");
    const footer = page.getByRole("contentinfo");
    await expect(footer).toHaveCount(1);
    await expect(
      footer.getByRole("link", { name: "Privacy Policy" }),
    ).toHaveAttribute("href", "/privacy");
    await expect(
      footer.getByRole("link", { name: "Terms of Service" }),
    ).toHaveAttribute("href", "/terms");

    await footer.getByRole("link", { name: "Privacy Policy" }).click();
    await expect(page).toHaveURL(/\/privacy$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Privacy Policy",
    );
    await expect(footer).toHaveCount(1);
    await expect(
      footer.getByRole("link", { name: "Privacy Policy" }),
    ).toHaveAttribute("href", "/privacy");
    await expect(
      footer.getByRole("link", { name: "Terms of Service" }),
    ).toHaveAttribute("href", "/terms");

    await page.getByLabel("Language").selectOption("zh-CN");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "隐私政策",
    );
    await expect(footer.getByRole("link")).toHaveText(["隐私政策", "服务条款"]);

    await footer.getByRole("link", { name: "服务条款" }).click();
    await expect(page).toHaveURL(/\/terms$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "服务条款",
    );
    await expect(footer.getByRole("link")).toHaveText(["隐私政策", "服务条款"]);

    await switchLang(page, "en", "/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Welcome to Worko",
    );
  });

  // 账号页（#1030）：未登录没有入口、直接访问跳登录页。排在 Requester
  // 登录之前——此刻 requesterPage 还没有会话 cookie。
  test("账号页：未登录没有 Account 入口，直接访问跳登录页（#1030）", async () => {
    const page = requesterPage!;
    await page.goto("/");
    // 语言切换条本身在（带 aria-label 的下拉可见，#2440），再断言没有 Account 链接。
    await expect(page.getByLabel("Language")).toBeVisible();
    await expect(page.getByRole("link", { name: "Account" })).toHaveCount(0);

    await page.goto("/account");
    await expect(page).toHaveURL(/\/login\?redirectTo=%2Faccount$/);
  });

  // 付款方式页（#1316）的门禁之一：未登录直接访问跳登录页。orgId 用形状
  // 合法但不存在的 UUID——未登录时角色门禁先于组织校验。已绑定 / 未绑定的
  // 正常态在生产构建下走不到（没配 Stripe 密钥，loader 503），见后面的用例。
  test("付款方式页：未登录直接访问跳登录页（#1316）", async () => {
    const page = requesterPage!;
    await page.goto(
      "/requester/organizations/00000000-0000-4000-8000-000000000131/payment-method",
    );
    await expect(page).toHaveURL(
      /\/login\?redirectTo=%2Frequester%2Forganizations%2F[0-9a-f-]+%2Fpayment-method$/,
    );
  });

  // #2177：「我的 Organization」列表页的门禁之一——未登录直接访问跳登录页
  //（此刻 requesterPage 还没有会话 cookie）。
  test("我的 Organization：未登录直接访问跳登录页（#2177）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/organizations");
    await expect(page).toHaveURL(
      /\/login\?redirectTo=%2Frequester%2Forganizations$/,
    );
  });

  // #1319：绑定流程 action 的门禁之一。未登录直接 POST intent=start / confirm
  // 到不了 action：requireRole 抛 302。文档 POST 是 HTTP 302；.data POST 是
  // 单次抓取，重定向不算错误，HTTP 状态是 202，302 和目标地址在响应体里
  //（"redirect" 描述符）。用独立的未登录 context，不依赖主链路里
  // requesterPage 当时的登录状态。（#1390：解绑走同一个 action，同样被门禁
  // 挡下。）
  test("付款方式页：未登录直接 POST 绑定流程跳登录页（#1319、#1390）", async ({
    browser,
  }) => {
    const path =
      "/requester/organizations/00000000-0000-4000-8000-000000000131/payment-method";
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    const loginUrl = `/login?redirectTo=${encodeURIComponent(path)}`;
    const anonymous = await browser.newContext();
    try {
      for (const form of PAYMENT_METHOD_ACTION_FORMS) {
        for (const target of PAYMENT_METHOD_ACTION_TARGETS) {
          const response = await anonymous.request.post(
            `${origin}${path}${target}`,
            { form, headers: { Origin: origin }, maxRedirects: 0 },
          );
          if (target === "") {
            expect(response.status(), `intent=${form.intent}`).toBe(302);
            expect(response.headers()["location"]).toBe(loginUrl);
          } else {
            expect(response.status(), `intent=${form.intent}`).toBe(202);
            const payload: unknown = await response.json();
            // 线格式是 turbo-stream 的 JSON 数组：第 0 个是长度表，之后才是
            // 描述符。只比对描述符的四个值，不写死长度表。
            expect(
              Array.isArray(payload) ? payload.slice(1, 5) : payload,
              `intent=${form.intent}`,
            ).toEqual(["redirect", loginUrl, "status", 302]);
          }
        }
      }
    } finally {
      await anonymous.close();
    }
  });

  // 登录页的 dev 取码提示（#1610）：#1507 起 dev 不再把验证码打到服务器日志，
  // 提示改成用 scripts/dev-login-code-cli.ts 取码。e2e 跑的是生产构建
  // （e2e/run.ts），这里锁的是「生产构建看不到这句」这一半；dev 下提示存在、
  // 文案含 dev-login-code-cli 由渲染测试锁住（app/routes/login.render.test.tsx）。
  // 排在 Requester 登录之前——此刻 requesterPage 还没有会话 cookie。
  test("登录页验证码步骤：生产构建不显示 dev 取码提示（#1610）", async () => {
    const page = requesterPage!;
    // 生产构建下发码必然失败（见下一个用例的 sms_failed），从 UI 进不了验证码
    // 步骤；改成提交一个错误的验证码：NO_CHALLENGE_PHONE 没有挑战，action 回
    // no_challenge 并留在验证码步骤。
    async function openCodeStep(noChallengeError: string) {
      await page.goto("/login");
      await submitNativeForm(page, "/login", {
        intent: "verify",
        phone: NO_CHALLENGE_PHONE,
        code: "000000",
        redirectTo: "/",
      });
      // 先确认确实停在验证码步骤：下面的否定断言才不会空过。
      await expect(page.locator('input[name="code"]')).toBeVisible();
      await expect(page.getByRole("alert")).toHaveText(noChallengeError);
    }

    await openCodeStep("No code was found for this number. Request a new one.");
    await expect(page.getByTestId("login-dev-hint")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(
      /dev-login-code-cli|Dev environment/,
    );
    await fullPageScreenshot(page, "test-results/login-1610-code-step-prod-en.png");

    // 未登录时界面语言读 lang cookie，switchLang 走真实的 /lang action 写它。
    await switchLang(page, "zh-CN", "/");
    await openCodeStep("没有找到验证码，请重新获取。");
    await expect(page.getByTestId("login-dev-hint")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(
      /dev-login-code-cli|开发环境/,
    );
    await fullPageScreenshot(
      page,
      "test-results/login-1610-code-step-prod-zh-CN.png",
    );

    // 切回 en，不把语言偏好漏给后面的步骤（写法同 #572 用例）。
    await switchLang(page, "en", "/");
  });

  test("Requester 登录：未登录跳登录页，登录后看到「我的工单」空状态", async () => {
    const page = requesterPage!;
    // 未登录：requireRole 跳 /login?redirectTo=%2Frequester%2Fjobs。
    await page.goto("/requester/jobs");
    await expect(page).toHaveURL(/\/login\?redirectTo=%2Frequester%2Fjobs$/);

    // #900：发码 UI 的加载状态与短信失败提示。先拦住发码的 POST 断言加载态，
    // 放行后走真实 action——生产构建 + 假 AWS 凭据（e2e/run.ts）发码必然
    // 失败，正好覆盖 503 sms_failed 提示这条路径。号码用不在 seed / 夹具里
    // 的临时号：失败的挑战也会落库占住 60 秒限频，不能动后面 helper 要用的
    // REQUESTER_PHONE。
    await page.getByLabel("Mobile number").fill("021 999 0000");
    let releaseSend!: () => void;
    const held = new Promise<void>((resolve) => (releaseSend = resolve));
    // 客户端提交走 React Router 单次请求，POST 发往 /login.data?redirectTo=…；
    // 无 JS 时才是 /login?redirectTo=…。两种都匹配，handler 里只拦 POST。
    const loginPost = /\/login(?:\.data)?(?:\?|$)/;
    let heldPosts = 0;
    await page.route(loginPost, async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      heldPosts += 1;
      await held;
      await route.continue();
    });
    await page.getByRole("button", { name: "Send code" }).click();
    await expect(page.getByRole("button", { name: "Sending…" })).toBeDisabled();
    // 断言拦截确实按住了发码 POST：否则上面的加载态断言只是在赌网络延迟。
    // route handler 由请求暂停事件异步触发，可能晚于加载态断言，用 poll 等它。
    await expect.poll(() => heldPosts).toBe(1);
    releaseSend();
    // AWS 侧失败最坏要等约 10 秒（连接超时 3 秒 × 2 次尝试）：这条断言放宽到
    // 15 秒（整个测试默认 30 秒上限，断言超时不能吃掉后面登录的时间）。
    await expect(
      page.getByText("Failed to send the text message. Please try again in a minute."),
    ).toBeVisible({ timeout: 15_000 });
    // #2418：开发环境发码失败会进验证码步骤并提示用 dev-login-code-cli 取码；
    // 生产构建（e2e 跑的就是）行为不变——停在填手机号这一步，没有验证码输入框，
    // 也没有开发环境的提示。dev 分支由 app/routes/login.test.ts、
    // login.render.test.tsx 锁住。
    await expect(page.getByLabel("Mobile number")).toBeVisible();
    await expect(page.locator('input[name="code"]')).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(
      /dev-login-code-cli|dev environment/i,
    );
    await page.unroute(loginPost);

    await login(page, REQUESTER_PHONE, "/requester/jobs");

    await expect(page).toHaveURL(/\/requester\/jobs$/);
    await expect(page.getByRole("heading", { name: "My jobs" })).toBeVisible();
    // #1163：副标题涵盖 Organization 其他 Member 发的单（列表从 #985 起就
    // 列出组织单），不再写「Everything you have posted」。
    await expect(
      page.getByText(
        "Jobs you and your Organizations have posted, newest first.",
      ),
    ).toBeVisible();
    // 空状态必须排在夹具发布之前：发布后列表不再为空。
    await expect(page.getByText("No jobs yet")).toBeVisible();
    // #1163：zh-CN 的副标题同样涵盖组织单；看完切回 en，不影响后续测试。
    await switchLang(page, "zh-CN", "/requester/jobs");
    await expect(
      page.getByText("你和所在 Organization 发布的工单，最新的在最前面。"),
    ).toBeVisible();
    await switchLang(page, "en", "/requester/jobs");
  });

  // 账号页（#1030，Requester）：顶部条出现 Account 入口；填写、清空姓名；
  // 超长输入服务端报错且不回显原文。结束时姓名保持空，不影响后续用例。
  test("账号页：Requester 填写、清空姓名，超长输入报错不回显（#1030）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs");
    const accountLink = page.getByRole("link", { name: "Account" });
    await expect(accountLink).toBeVisible();
    await accountLink.click();
    await expect(page).toHaveURL(/\/account$/);
    await expect(
      page.getByText(
        "Your display name is optional and only visible to you and Operators.",
      ),
    ).toBeVisible();

    const nameInput = page.getByLabel("Display name");
    await expect(nameInput).toHaveValue("");
    // 客户端导航刚落定时个别受信点击会打空（实测打空时 click 正常返回、
    // 页面无任何反应也无报错）：等保存按钮稳定可点再提交。
    const saveButton = page.getByRole("button", { name: "Save" });
    await expect(saveButton).toBeEnabled();

    // 填写保存：回到 /account，输入框是新值，刷新后不变（验收标准 1）。
    // click 只保证事件发出、不保证请求完成，而提交前后输入框的 DOM 值
    // 一样（成功后是 loader 重验证给回的旧值，打空时是刚填的值），所以
    // 每次保存都要等到 POST 真正返回再断言——打空会在这里明确超时失败，
    // 而不是静默假成功。
    //
    // 保存成功后重定向回 /account，还会再 GET 一次 loader 重验证；输入框按
    // 「姓名」换 key 重挂，重验证落地前接着 fill 的值会被重挂冲掉。所以成功
    // 的保存要连这次 GET 一起等完再往下走。
    await nameInput.fill("Aroha Smith");
    const saving = Promise.all([accountPost(page), accountRevalidate(page)]);
    await saveButton.click();
    await saving;
    await expect(page).toHaveURL(/\/account$/);
    await expect(page.getByLabel("Display name")).toHaveValue("Aroha Smith");
    await page.reload();
    await expect(page.getByLabel("Display name")).toHaveValue("Aroha Smith");

    // 清空保存：输入框回到空（库里变回 NULL，验收标准 1）。清空后输入框
    // 的 DOM 值本来就是空串，断言恒真，更要等 POST 返回确认打没打空。
    await page.getByLabel("Display name").fill("");
    const clearing = Promise.all([accountPost(page), accountRevalidate(page)]);
    await page.getByRole("button", { name: "Save" }).click();
    await clearing;
    await expect(page.getByLabel("Display name")).toHaveValue("");

    // 81 个字符（90 个 Zq）：报「太长」，页面不含提交的原文，姓名仍为空
    //（验收标准 2 的不回显 + 不写库）。
    const longName = "Zq".repeat(45);
    await page.getByLabel("Display name").fill(longName);
    const rejecting = accountPost(page);
    await page.getByRole("button", { name: "Save" }).click();
    await rejecting;
    await expect(
      page.getByText("The name is limited to 80 characters."),
    ).toBeVisible();
    await expect(page.getByText(longName)).toHaveCount(0);
    expect(await page.content()).not.toContain(longName);
    await expect(page.getByLabel("Display name")).toHaveValue("");
  });

  // 语言下拉跟上 root loader 返回的 lang（#1208）：下拉是非受控 select，
  // defaultValue 只在挂载时取一次。同一个文档里 root loader 重新校验出另一种
  // 语言时（zh-CN 用户在新浏览器登录、或提交任意表单之后），文案和
  // <html lang> 都换了，下拉却停在挂载时的值（select 按 lang 重挂载修掉，
  // #2440）。复现要点有两个：root 不重挂载（打标记证明全程是同一个文档）；
  // lang 的变化不经过下拉自己的表单（直接改 users.lang）。触发重新校验用
  // 提交账号页的表单（姓名留空，不改数据）：action 之后所有 loader 都重验证；
  // 只换路径的 <Link>（下面点 Account 进账号页那一下）不会重验证 root loader。
  // 沿用前面用例留下的登录态（发码有 60 秒限频，同一账号不重复登录），所以
  // 单独跑要带上登录用例：npm run e2e -- -g "Requester 登录|1208"。
  test("语言下拉跟得上 users.lang：客户端提交后与 html lang 一致，选中即切换写回偏好（#1208、#2440）", async () => {
    const page = requesterPage!;
    // 下拉在 root 的语言切换条上，全页只有一个 #lang。
    const langSelect = page.locator("#lang");
    const html = page.locator("html");
    // networkidle 等 JS 加载完、hydration 结束：没水合时点 <Link> 是整页
    // 加载，下面打在文档上的标记会丢，就复现不了。
    await page.goto("/requester/jobs", { waitUntil: "networkidle" });
    await expect(langSelect).toHaveCount(1);
    await expect(html).toHaveAttribute("lang", "en");
    await expect(langSelect).toHaveValue("en");

    // 打标记证明 root 没重挂载（写法同 #160）：标记还在 = 还是同一个文档。
    await page.evaluate(() => {
      (window as { __spa1208?: number }).__spa1208 = 1;
    });
    const sameDocument = () =>
      page.evaluate(
        () => (window as { __spa1208?: number }).__spa1208 === 1,
      );
    await page.getByRole("link", { name: "Account" }).click();
    await expect(page).toHaveURL(/\/account$/);
    // 这一下被 React Router 接管（没有整页跳转）才说明 hydration 已完成，
    // 后面那次提交才走客户端 <Form>。
    expect(await sameDocument()).toBe(true);

    try {
      await repo.updateUserLang("requester-1", "zh-CN");
      // 姓名留空提交，不改数据，只为让 loader 重新校验；等到 POST 和随后的
      // 重验证都返回再断言（同上一个用例）。
      await expect(page.getByLabel("Display name")).toHaveValue("");
      const saveButton = page.getByRole("button", { name: "Save" });
      await expect(saveButton).toBeEnabled();
      const saving = Promise.all([accountPost(page), accountRevalidate(page)]);
      await saveButton.click();
      await saving;

      // 页面已是中文（切换条的 aria-label 也换了），下拉跟着是 zh-CN（验收标准 1）。
      await expect(html).toHaveAttribute("lang", "zh-CN");
      expect(await sameDocument()).toBe(true);
      await expect(langSelect).toHaveAttribute("aria-label", "语言");
      await expect(langSelect).toHaveValue("zh-CN");

      // 选中即切换（#2440）：选 en 立即提交，不用点「切换」——偏好写回
      // users.lang，跳回原页 /account，页面回到英文，全程还是同一个文档。
      await langSelect.selectOption("en");
      await expect(html).toHaveAttribute("lang", "en");
      await expect(page).toHaveURL(/\/account$/);
      await expect(langSelect).toHaveValue("en");
      expect(await sameDocument()).toBe(true);
      const saved = await pool.query(
        "select lang from users where id = $1",
        ["requester-1"],
      );
      expect(saved.rows).toEqual([{ lang: "en" }]);
      // 不给后面的用例留中文：lang cookie 写回的也是 en（未登录时界面语言只看
      // 它）。cookie 值不是明文，是 React Router createCookie 的编码，用同一个
      // 解析器解出来再比对；先断言只有这一个 lang cookie，再取它的值。
      const langCookies = (await page.context().cookies()).filter(
        (cookie) => cookie.name === "lang",
      );
      expect(langCookies).toHaveLength(1);
      // parse 收的是整段 Cookie 头（lang=值），不是单个值。
      const langCookie = await createCookie("lang").parse(
        `lang=${langCookies[0].value}`,
      );
      expect(langCookie).toBe("en");
    } finally {
      // 用例中途失败也把偏好改回去，后面的串行用例按英文断言。
      await repo.updateUserLang("requester-1", "en");
    }
  });

  // #829：Requester 地址查询资源路由（无可见页面，发布页的补全交互在 #441
  // 拆 3/3 接上）。用浏览器 context 带登录 cookie 直接 POST，断言状态码、
  // 响应头和响应体。#1358（#1302 的 E2）起 e2e 环境的补全是开启的：上游
  // 指向进程内外部服务桩，一律 503，两个 intent 的上游调用都失败、回落
  // unavailable（200，不报 500，和补全关闭时一样）；每个响应都带
  // Cache-Control: private, no-store。两个请求都真的打到了桩上：桩的请求
  // 记录里新增的恰好是两个上游路径（记录只有 pathname，不含查询串里的 key）。
  test("地址查询资源路由：上游 503 时 requester-1 直接 POST suggest / resolve 仍得 200 unavailable 且不缓存（#829）", async () => {
    const page = requesterPage!;
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    const requestsBefore = await stubRequests();

    const suggest = await page.request.post("/requester/address-lookup", {
      form: { intent: "suggest", q: "Queen St" },
      headers: { Origin: origin },
    });
    expect(suggest.status()).toBe(200);
    expect(await suggest.json()).toEqual({ status: "unavailable" });
    expect(suggest.headers()["cache-control"]).toBe("private, no-store");

    const resolve = await page.request.post("/requester/address-lookup", {
      form: { intent: "resolve", id: "2-.F.1W.p.0Bnrq" },
      headers: { Origin: origin },
    });
    expect(resolve.status()).toBe(200);
    expect(await resolve.json()).toEqual({ status: "unavailable" });
    expect(resolve.headers()["cache-control"]).toBe("private, no-store");

    expect(await stubRequests()).toEqual([
      ...requestsBefore,
      "/api/nz/address/autocomplete",
      "/api/nz/address/metadata",
    ]);
  });

  test("发布页：生产构建没有支付网关，显示 Online payments are not available yet", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");
    await expect(
      page.getByText("Online payments are not available yet"),
    ).toBeVisible();
    // #396（#736 起按开放阶段算）：表单右栏汇总卡下的预计公开时间。
    // 默认 Time Window（明天 09:00 NZ）距当刻至少 9 小时，30 / 10 分钟
    // 两段不压缩，显示「打开页面时刻 + 40 分钟」的具体时刻（en-NZ 的
    // 12 小时制），不再是「As soon as it's posted」。
    await expect(page.getByText("As soon as it's posted")).toHaveCount(0);
    await expect(page.getByText("Expected to go public")).toBeVisible();
    await expect(
      page.getByText(/\d{1,2}:\d{2}\s?(am|pm)/).first(),
    ).toBeVisible();
  });

  // #228：价格边界的客户端提示（不依赖支付入口，生产构建也能测）。
  test("发布页：价格超上限与价格 0 的提交前提示（#228）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");
    const price = page.getByLabel("Job price");

    // 超上限：字段旁提示，汇总卡按无效输入处理、不显示超限金额。
    await price.fill("1000000.01");
    await expect(
      page.getByText("Enter a job price of NZ$1,000,000 or less."),
    ).toBeVisible();
    await expect(page.getByText("NZ$1,000,000.01")).toHaveCount(0);

    // 改成恰好等于上限：提示消失，汇总卡照常显示。没选 Category 时
    // Service Fee 是 0（#305），Job 价格行与合计行金额相同，用 .first()
    // 避免 strict mode 歧义。
    await price.fill("1000000");
    await expect(
      page.getByText("Enter a job price of NZ$1,000,000 or less."),
    ).toHaveCount(0);
    await expect(page.getByText("NZ$1,000,000.00").first()).toBeVisible();

    // 价格 0：失焦后提示（#982：未失焦是输入中间态，不闪错；服务端
    // 另有一道）。
    await price.fill("0");
    await expect(
      page.getByText("The job price must be more than NZ$0."),
    ).toHaveCount(0);
    await price.blur();
    await expect(
      page.getByText("The job price must be more than NZ$0."),
    ).toBeVisible();
  });

  // #984（#48 / #228 评审遗留）：提交价格 0 拿到服务端错误后改对价格，旧的
  // 服务端价格错误要消失（组件里「输入等于 400 回填值才显示」的隐藏逻辑
  // 此前没有测试会因它失败，这条 e2e 补锁）。生产构建没有支付网关、页面
  // 没有提交按钮，用 requestSubmit() 走不带 intent 的提交：parsePublishForm
  // 失败返回 400 的 errors / values，不撞 503。
  test("发布页：改价后服务端旧价格错误消失（#984）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");
    // 填齐价格外的必填字段（时间窗用 loader 的默认值），价格填 0。选
    // plumbing（非送货类）避免送货字段组的 label 干扰。
    await page.getByLabel("Job title").fill("Price error e2e");
    await page.getByLabel("Description").fill("Fill everything except price.");
    await page.getByLabel("Category").selectOption("plumbing");
    await page.getByLabel("Street address").fill("1 Main St");
    await page.getByLabel("Suburb").fill("Ōtāhuhu");
    await page.getByLabel("City").fill("Auckland");
    await page.getByLabel("Postcode").fill("1062");
    await page.getByLabel("Job price").fill("0");

    // 框架的数据请求带 .data 后缀（/requester/jobs/new.data），两种都认。
    const submitted = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    await page
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect((await submitted).status()).toBe(400);

    // 输入与 400 回填值相同（还没改过）：服务端的价格错误显示。
    await expect(
      page.getByText("The job price must be more than NZ$0."),
    ).toBeVisible();

    // 改成合法价格 150：输入不再等于回填值，服务端旧错误隐藏；150 也
    // 合法，失焦后客户端同样没有价格错误（#982），两种来源都断言不到。
    await page.getByLabel("Job price").fill("150");
    await page.getByLabel("Job price").blur();
    await expect(
      page.getByText("The job price must be more than NZ$0."),
    ).toHaveCount(0);
  });

  // #305：Category 选择器与按所选费率算的合计卡（不依赖支付入口，生产构建
  // 也能测）。提交走不到 Core（生产没有支付网关，发布 POST 直接 503），
  // 表单提交路径的断言由路由测试与浏览器验收覆盖。
  test("发布页：Category 下拉与按所选费率的合计卡预览（#305）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");

    // 下拉：空值 placeholder + 15 个预置项，第一项 Delivery / pickup
    //（option 不是 input，首项空值改看 select 自身的值）。
    const category = page.getByLabel("Category");
    const options = category.locator("option");
    await expect(options).toHaveCount(16);
    await expect(category).toHaveValue("");
    await expect(options.nth(1)).toHaveText("Delivery / pickup");

    // 选 Plumbing、价格 150：合计卡按预置费率 5% + $0.30 实时算
    //（15000 → 750 + 30 = 780）。
    await category.selectOption("plumbing");
    await page.getByLabel("Job price").fill("150");
    await expect(page.getByText("NZ$7.80")).toBeVisible();
    await expect(page.getByText("NZ$157.80")).toBeVisible();

    // 切回 placeholder：没选 Category 时 fee 回落 0。
    await category.selectOption("");
    await expect(page.getByText("NZ$7.80")).toHaveCount(0);
  });

  // #362（票面 Browser check）：Category 取名换成集中回退
  //（i18n → names → key）后，预置类目在发布页下拉的显示不变：en 仍走
  // 字典英文名、zh-CN 走字典中文名。断言完切回英文，不把语言偏好漏给
  // 后面的步骤（同 #338 的写法）。
  test("发布页：Category 下拉 en 显示 Plumbing、zh-CN 显示「水暖」（#362）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");
    const plumbingOption = page
      .getByLabel("Category")
      .locator('option[value="plumbing"]');
    await expect(plumbingOption).toHaveText("Plumbing");

    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await expect(plumbingOption).toHaveText("水暖");

    await switchLang(page, "en", "/requester/jobs/new");
    await expect(plumbingOption).toHaveText("Plumbing");
  });

  // #383：发布页渲染四个 Equipment 复选框。生产构建没有支付网关，UI
  // 发不了单（发布结果的断言在路由测试），这里看渲染与双语显示名；
  // 勾选 → 确认 → 返回修改的回显由浏览器验收在开发服务上覆盖。
  test("发布页：四个 Equipment 复选框按语言显示名称（#383）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");

    await expect(page.getByText("Required equipment")).toBeVisible();
    await expect(
      page.locator('input[name="requiredEquipment"]'),
    ).toHaveCount(4);
    for (const name of ["Car", "Ute", "Van", "Trailer"]) {
      await expect(page.getByLabel(name, { exact: true })).toBeVisible();
    }

    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await expect(page.getByText("所需设备")).toBeVisible();
    for (const name of ["轿车", "厢式货车", "Trailer"]) {
      await expect(page.getByLabel(name, { exact: true })).toBeVisible();
    }

    // 切回英文，不把语言偏好漏给后面的步骤（同 #362 的写法）。
    await switchLang(page, "en", "/requester/jobs/new");
    await expect(page.getByLabel("Car", { exact: true })).toBeVisible();
  });

  // #500：发布页渲染五个 Credential 复选框（名称来自 credential_types
  // 表的 names，不走 i18n 字典，ADR 0008）。与 #383 同理：生产构建没有
  // 支付网关，UI 发不了单（发布结果的断言在路由测试），这里看渲染与
  // 双语显示名；勾选 → 确认的 hidden 字段由浏览器验收在开发服务上覆盖。
  // 计数按 value 过滤掉 test- 前缀的行（#493 在复用库留下的类型，
  // credential_types 不在清库范围）：发布页会把这个列表整个渲染出来，
  // 只数预置的五个。
  test("发布页：五个 Credential 复选框按语言显示名称（#500）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");

    await expect(page.getByText("Required credentials")).toBeVisible();
    await expect(
      page.locator('input[name="requiredCredentials"]:not([value^="test-"])'),
    ).toHaveCount(5);
    for (const name of [
      "Licensed Electrician",
      "Licensed Plumber",
      "Licensed Gasfitter",
      "Police Vetting",
      "Public Liability Insurance",
    ]) {
      await expect(page.getByLabel(name, { exact: true })).toBeVisible();
    }

    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await expect(page.getByText("所需资质")).toBeVisible();
    for (const name of ["持牌电工", "持牌燃气工", "公众责任险"]) {
      await expect(page.getByLabel(name, { exact: true })).toBeVisible();
    }

    // 切回英文，不把语言偏好漏给后面的步骤（同 #362 的写法）。
    await switchLang(page, "en", "/requester/jobs/new");
    await expect(page.getByLabel("Licensed Electrician")).toBeVisible();
  });

  // #598：送货字段组只在 Category 选 Delivery 时渲染（条件渲染而非 CSS
  // 隐藏——改选别的 Category 后请求体里不能带这组字段）。生产构建没有
  // 支付网关，UI 发布走不到（下面的 test.fixme），这里看渲染与双语；400
  // 回填的断言由路由测试覆盖，确认步骤不带 intent 就走得到（见下面的
  // #1358 用例）。
  test("发布页：选 Delivery 出现送货字段与地址小标题，改选 Plumbing 消失（#598）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");

    const category = page.getByLabel("Category");
    await category.selectOption("delivery");
    await expect(page.getByText("Pickup address", { exact: true })).toBeVisible();
    await expect(page.getByText("Drop-off address")).toBeVisible();
    for (const label of [
      "Drop-off street address",
      "Drop-off suburb",
      "Drop-off city",
      "Drop-off postcode",
      "Pickup reference",
      "Size",
      "Weight (kg)",
    ]) {
      await expect(page.getByLabel(label, { exact: true })).toBeVisible();
    }

    // 改选 Plumbing：字段组与两个小标题都消失，取货地址四字段照常。
    await category.selectOption("plumbing");
    await expect(page.getByText("Pickup address", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Drop-off address")).toHaveCount(0);
    for (const name of [
      "dropoffStreet",
      "pickupReference",
      "cargoSize",
      "cargoWeightKg",
    ]) {
      await expect(page.locator(`input[name="${name}"]`)).toHaveCount(0);
    }
    await expect(page.getByLabel("Street address")).toBeVisible();

    // #830 / #1358：e2e 的服务进程配了假的 ADDRESSFINDER_* 凭据、上游指向
    // 外部服务桩（e2e/run.ts），补全开启——街道输入框是 combobox，隐私
    // 说明点名 AddressFinder，候选列表的容器常驻 DOM（没候选时带 hidden
    // 类，所以带 includeHidden 数）。输入后候选为 0、手填照常往下走，见
    // 下面的 #1358 用例。
    await expect(
      page.getByRole("combobox", { name: "Street address", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("listbox", {
        name: "Address suggestions",
        includeHidden: true,
      }),
    ).toHaveCount(1);
    await expect(page.getByText(/AddressFinder/)).toBeVisible();

    // zh-CN：小标题与送货字段是中文（下拉 label 也换了，改按 name 选）。
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await page.locator('select[name="categoryId"]').selectOption("delivery");
    await expect(page.getByText("取货地址")).toBeVisible();
    await expect(page.getByText("送达地址")).toBeVisible();
    await expect(page.getByLabel("提货单号")).toBeVisible();
    await expect(page.getByLabel("货物尺寸")).toBeVisible();

    // 切回英文，不把语言偏好漏给后面的步骤（同 #362 的写法）。switchLang
    // 只提交表单、不等跳转：要用英文文案断言等页面稳定，否则下一步的
    // page.goto 会被这次跳转打断（CI 上「夹具发布 Job」因此稳定失败）。
    await switchLang(page, "en", "/requester/jobs/new");
    await expect(
      page.locator('select[name="categoryId"] option[value="plumbing"]'),
    ).toHaveText("Plumbing");
  });

  // #2450：取货 / 送达两个街道框的输入说明，中英齐全，经 aria-describedby
  // 关联到输入框——按可访问描述断言，不在页面里搜字。
  test("发布页：取货 / 送达街道框带输入说明，经 aria-describedby 关联，en / zh-CN（#2450）", async () => {
    const page = requesterPage!;
    const cases = [
      {
        lang: "en" as const,
        pickup: "Street address",
        dropoff: "Drop-off street address",
        help: "Type the street number and name, e.g. 120 Great South Road, then pick from the list. Business names aren't supported.",
      },
      {
        lang: "zh-CN" as const,
        pickup: "街道地址",
        dropoff: "送达街道地址",
        help: "输入门牌号和街道名，例如 120 Great South Road，然后从列表中选择。不支持商家名称。",
      },
    ];

    for (const c of cases) {
      if (c.lang === "en") {
        await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
      } else {
        await switchLang(page, "zh-CN", "/requester/jobs/new");
        await expect(page.getByText("时间与地点")).toBeVisible();
      }
      const pickup = page.getByRole("combobox", {
        name: c.pickup,
        exact: true,
      });
      await expect(pickup).toHaveAccessibleDescription(c.help);

      await page.locator('select[name="categoryId"]').selectOption("delivery");
      const dropoff = page.getByRole("combobox", {
        name: c.dropoff,
        exact: true,
      });
      await expect(dropoff).toHaveAccessibleDescription(c.help);
    }

    // 切回英文，等页面稳定再往下走（同 #598 的写法）。
    await switchLang(page, "en", "/requester/jobs/new");
    await expect(
      page.locator('select[name="categoryId"] option[value="plumbing"]'),
    ).toHaveText("Plumbing");
  });

  // #1358（#1302 的 E2）：e2e 的服务进程配了假的 ADDRESSFINDER_* 凭据、上游
  // 指向 e2e/run.ts 起的进程内外部服务桩（一律 503），所以补全是开启的：
  // 发布页出现补全界面，输入后候选为 0，手填地址照常进入发布前的 review
  // 确认步骤。生产构建没有支付网关，真正发布（intent=publish）是 503，见
  // 下面的 test.fixme。最后读桩的请求记录：autocomplete 请求确实打到了桩
  // 上，没有出外网去请求 AddressFinder。
  test("发布页：地址补全开启但上游 503——候选为 0，手填地址照常进入 review 确认步骤（#1358）", async () => {
    const page = requesterPage!;
    const requestsBefore = await stubRequests();
    // networkidle 等 JS 加载完、hydration 结束（同上面账号页用例的写法）：
    // 输入要被已水合的受控组件接住，才会触发 suggest。
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });

    // 补全开启：街道输入框是 combobox（下拉没展开），隐私说明点名
    // AddressFinder。候选列表的容器常驻 DOM、没候选时带 hidden 类，所以
    // 带 includeHidden 数：先断言恰好 1 个，再数里面的 option。
    const street = page.getByRole("combobox", {
      name: "Street address",
      exact: true,
    });
    const listbox = page.getByRole("listbox", {
      name: "Address suggestions",
      includeHidden: true,
    });
    await expect(street).toBeVisible();
    await expect(street).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByText(/AddressFinder/)).toBeVisible();
    await expect(listbox).toHaveCount(1);
    await expect(listbox).toBeHidden();

    // 输入 3 个以上字符、防抖约 300ms 后发 suggest：fetcher 的数据请求带
    // .data 后缀，按 pathname 前缀等这一次响应。
    const suggest = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/address-lookup"),
    );
    await street.fill("1 Queen");
    const suggestResponse = await suggest;
    expect(suggestResponse.status()).toBe(200);
    expect(suggestResponse.headers()["cache-control"]).toBe(
      "private, no-store",
    );
    // 上游 503：响应是 unavailable，没有任何候选可渲染。等网络空闲
    //（响应之后至少 500ms 没有新请求）再查 DOM，不在 fetcher 处理响应
    // 之前就数 option。
    await page.waitForLoadState("networkidle");
    await expect(listbox).toHaveCount(1);
    await expect(listbox.getByRole("option")).toHaveCount(0);
    await expect(street).toHaveAttribute("aria-expanded", "false");

    // 手填地址四字段（suburb 用内置中心点表里有的 LINZ 规范名，确认步骤
    // 不出「可能看不到」提示）和其余必填字段，时间窗用 loader 的默认值。
    await street.fill("1 Main St");
    await page.getByLabel("Suburb", { exact: true }).fill("Ōtāhuhu");
    await page.getByLabel("City", { exact: true }).fill("Auckland");
    await page.getByLabel("Postcode", { exact: true }).fill("1062");
    await page.getByLabel("Job title").fill("Address autocomplete e2e");
    await page
      .getByLabel("Description")
      .fill("Autocomplete is on, the upstream stub answers 503.");
    await page.getByLabel("Category").selectOption("plumbing");
    await page.getByLabel("Job price").fill("150");

    // 生产构建没有支付网关：页面不渲染提交按钮（#396 起确认步骤的付款
    // 按钮按 paymentsAvailable 隐藏）。不带 submitter 的 requestSubmit()
    // 没有 intent，走 action 的 review 分支：只校验、不扣款、不写库。
    const submitted = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    await page
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect((await submitted).status()).toBe(200);
    await page.waitForLoadState("networkidle");

    // 进入 review 确认视图：标题出现（先断言恰好 1 个），可编辑的表单
    // 字段不再渲染，手填的街道地址原样带进了确认视图的 hidden 字段。
    const reviewTitle = page.getByText("Review your job", { exact: true });
    await expect(reviewTitle).toHaveCount(1);
    await expect(reviewTitle).toBeVisible();
    await expect(page.getByLabel("Job title")).toHaveCount(0);
    await expect(
      page.locator('form input[name="addressStreet"]'),
    ).toHaveValue("1 Main St");

    // 桩收到了 autocomplete 请求（证明没出外网）。记录跨用例累积，只看这
    // 个用例的增量；记录里只有 pathname，不带查询串。
    const requests = (await stubRequests()).slice(requestsBefore.length);
    expect(requests).toContain("/api/nz/address/autocomplete");
    expect(requests.filter((pathname) => pathname.includes("?"))).toEqual([]);
  });

  // #2301（票面 Browser check）：发布页确认步骤有照片控件（随发布那次
  // multipart 请求提交，JPEG / PNG / WebP、可多选）和 Q5 提示（不拍门牌
  // 等可定位内容），en / zh-CN 都有。生产构建没有支付网关，发布（intent=
  // publish）在读照片之前就 503，走不到照片校验：带照片发布成功与各类
  // 非法照片 400 回主表单回显由 requester.jobs.new.test.ts /
  // requester.jobs.new.render.test.tsx 覆盖，开发服务上的发布由浏览器验收
  // 覆盖。这里只看确认步骤的渲染与双语，断言完切回英文。
  test("发布页：确认步骤有照片控件与「不要拍门牌」提示，en / zh-CN（#2301）", async () => {
    const page = requesterPage!;

    async function enterReview() {
      await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
      // 字段按 name 定位：zh-CN 下标签是中文，同一个函数两种语言都能用。
      await page.locator('select[name="categoryId"]').selectOption("plumbing");
      await page.locator('input[name="title"]').fill("Job photos e2e");
      await page
        .locator('textarea[name="description"]')
        .fill("Review step shows the photo picker.");
      await page.locator('input[name="addressStreet"]').fill("1 Main St");
      await page.locator('input[name="addressSuburb"]').fill("Ōtāhuhu");
      await page.locator('input[name="addressCity"]').fill("Auckland");
      await page.locator('input[name="addressPostcode"]').fill("1062");
      await page.locator('input[name="price"]').fill("150");
      // 不带 submitter 的 requestSubmit() 没有 intent，走 review 分支：
      // 只校验、不扣款、不写库（同 #1358 用例）。
      const submitted = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
      );
      await page
        .locator('form:has(input[name="price"])')
        .evaluate((form) => (form as HTMLFormElement).requestSubmit());
      expect((await submitted).status()).toBe(200);
      await page.waitForLoadState("networkidle");
    }

    async function expectPhotoPicker(label: string, help: string) {
      const photos = page.locator('input[name="photos"]');
      await expect(photos).toHaveCount(1);
      await expect(photos).toBeVisible();
      await expect(photos).toHaveAttribute("type", "file");
      await expect(photos).toHaveAttribute(
        "accept",
        "image/jpeg,image/png,image/webp",
      );
      await expect(photos).toHaveAttribute("multiple", "");
      // 标签与提示按元素断言：<label for> 指向控件、提示挂在 aria-describedby。
      await expect(page.getByLabel(label, { exact: true })).toHaveAttribute(
        "name",
        "photos",
      );
      await expect(photos).toHaveAccessibleDescription(help);
      // 照片随发布那次请求提交：确认步骤的表单是 multipart。
      await expect(
        page.locator('form:has(input[name="photos"])'),
      ).toHaveAttribute("enctype", "multipart/form-data");
    }

    await enterReview();
    await expect(
      page.getByText("Review your job", { exact: true }),
    ).toBeVisible();
    await expectPhotoPicker(
      "Photos (optional, up to 5)",
      "Don't photograph house numbers or anything else that could identify the exact address.",
    );

    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await enterReview();
    await expect(page.getByText("确认发布", { exact: true })).toBeVisible();
    await expectPhotoPicker(
      "照片（选填，最多 5 张）",
      "不要拍门牌等能定位到精确地址的内容。",
    );

    await switchLang(page, "en", "/requester/jobs/new");
  });

  // #1833（ADR 0017）：选中地址候选后，表单带隐藏字段 addressLookupId（候选
  // id），发布时服务端按它回查、一致才存坐标；手改街道就清空 id。e2e/run.ts
  // 在桩上给专用查询词注册了候选和详情（e2e/support/address-candidate.ts），
  // 别的查询照旧 503。候选 id 带 $（#1899）：选中后回填四个字段、id 进
  // 表单，就是放宽后的 parseLookupId 放行了它。生产构建没有支付网关，走不到真正发布（服务端回查与
  // 存坐标由 requester.jobs.new.test.ts 覆盖）：这里断言 id 进表单、手改清空、
  // 重新选中后带进 review 确认步骤，且页面上任何地方都不出现坐标数字。
  // 整页 HTML（含隐藏字段的值）里没有坐标数字（ADR 0017：坐标只由服务端
  // 回查存库，前端不出现）。#1833 / #1834 的地址补全用例共用。
  async function expectNoCoordinates(page: Page) {
    const html = await page.content();
    expect(html).not.toContain(CANDIDATE_LAT);
    expect(html).not.toContain(CANDIDATE_LNG);
    await expect(
      page.locator('input[name$="Lat"], input[name$="Lng"]'),
    ).toHaveCount(0);
  }

  test("发布页：选中地址候选后带上 addressLookupId，手改街道清空，页面不显示坐标（#1833）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    const street = page.getByRole("combobox", {
      name: "Street address",
      exact: true,
    });
    const lookupId = page.locator('form input[name="addressLookupId"]');
    const option = page.getByRole("option", { name: CANDIDATE_LABEL });
    await expect(lookupId).toHaveValue("");

    /** 输入专用查询词、等候选出现后点选，等 resolve 回填四个字段。 */
    async function pickCandidate() {
      await street.fill(CANDIDATE_QUERY);
      await expect(option).toBeVisible();
      await option.click();
      await expect(street).toHaveValue(CANDIDATE_FIELDS.street);
      await expect(page.getByLabel("Suburb", { exact: true })).toHaveValue(
        CANDIDATE_FIELDS.suburb,
      );
      await expect(page.getByLabel("City", { exact: true })).toHaveValue(
        CANDIDATE_FIELDS.city,
      );
      await expect(page.getByLabel("Postcode", { exact: true })).toHaveValue(
        CANDIDATE_FIELDS.postcode,
      );
      await expect(lookupId).toHaveValue(CANDIDATE_ID);
    }

    await pickCandidate();
    await expectNoCoordinates(page);

    // 选中后手改街道：id 清空（服务端回查比对还有兜底）。
    await street.press("End");
    await street.pressSequentially("x");
    await expect(lookupId).toHaveValue("");
    await street.press("Escape");

    // 手改 postcode 也清空。
    await pickCandidate();
    await page.getByLabel("Postcode", { exact: true }).fill("1025");
    await expect(lookupId).toHaveValue("");

    // 重新选中，填其余必填字段，进 review（不带 intent 的 requestSubmit，
    // 同上面 #1358 用例）：确认步骤的 hidden 字段原样带上候选 id。
    await pickCandidate();
    await page.getByLabel("Job title").fill("Lookup id e2e");
    await page.getByLabel("Description").fill("Candidate selected, id carried.");
    await page.getByLabel("Category").selectOption("plumbing");
    await page.getByLabel("Job price").fill("150");
    const submitted = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    await page
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect((await submitted).status()).toBe(200);
    await expect(page.getByText("Review your job", { exact: true })).toBeVisible();
    await expect(lookupId).toHaveValue(CANDIDATE_ID);
    await expect(page.locator('form input[name="addressStreet"]')).toHaveValue(
      CANDIDATE_FIELDS.street,
    );
    await expectNoCoordinates(page);
  });

  // #1834（ADR 0011 / 0017）：送达地址与取货同一套联想补全。两组候选下拉
  // 与候选 id 互不影响——先在取货框、再在送达框各选中一次，断言另一边
  // 不变；手改任一送达字段清空 dropoffLookupId；页面上同样不出现坐标。
  // 桩只对以 10 Lookup 开头的查询和专用 pxid 应答（同上面 #1833 用例）；
  // 生产构建没有支付网关，只走到 review 确认步骤，服务端按 id 回查与存
  // 送达坐标由 requester.jobs.new.test.ts 覆盖。
  test("发布页：送达地址选中候选后带上 dropoffLookupId，取货组不受影响，手改送达字段清空（#1834）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    await page.getByLabel("Category").selectOption("delivery");

    const pickupStreet = page.getByRole("combobox", {
      name: "Street address",
      exact: true,
    });
    const dropoffStreet = page.getByRole("combobox", {
      name: "Drop-off street address",
    });
    const pickupLookupId = page.locator('form input[name="addressLookupId"]');
    const dropoffLookupId = page.locator('form input[name="dropoffLookupId"]');
    // 两组下拉容器常驻，候选项重名（桩只有一个候选）：按 aria-label 各自
    // 定位打开的那一组，避免 option 撞车。
    const pickupOption = page
      .getByRole("listbox", { name: "Address suggestions" })
      .getByRole("option", { name: CANDIDATE_LABEL });
    const dropoffOption = page
      .getByRole("listbox", { name: "Drop-off suggestions" })
      .getByRole("option", { name: CANDIDATE_LABEL });

    /** 送达框选中桩候选，并等 resolve 把四个字段回填完（同上面 #1833
        pickCandidate 的写法：等回填落地再继续，别让断言跑在响应前面）。 */
    async function pickDropoffCandidate() {
      await dropoffStreet.fill(CANDIDATE_QUERY);
      await dropoffOption.click();
      await expect(dropoffStreet).toHaveValue(CANDIDATE_FIELDS.street);
      await expect(
        page.getByLabel("Drop-off suburb", { exact: true }),
      ).toHaveValue(CANDIDATE_FIELDS.suburb);
      await expect(
        page.getByLabel("Drop-off city", { exact: true }),
      ).toHaveValue(CANDIDATE_FIELDS.city);
      await expect(
        page.getByLabel("Drop-off postcode", { exact: true }),
      ).toHaveValue(CANDIDATE_FIELDS.postcode);
      await expect(dropoffLookupId).toHaveValue(CANDIDATE_ID);
    }

    // 取货先选中一次候选（#1833 的行为不变；street 的值在 resolve 回填前
    // 还是查询词，toHaveValue 会等回填落地），送达组还是空的。
    await pickupStreet.fill(CANDIDATE_QUERY);
    await pickupOption.click();
    await expect(pickupStreet).toHaveValue(CANDIDATE_FIELDS.street);
    await expect(page.getByLabel("Suburb", { exact: true })).toHaveValue(
      CANDIDATE_FIELDS.suburb,
    );
    await expect(pickupLookupId).toHaveValue(CANDIDATE_ID);
    await expect(dropoffStreet).toHaveValue("");
    await expect(dropoffLookupId).toHaveValue("");

    // 取货手改 city 不清 id（#1833 起的现有行为，抽 hook 后不得改变）。
    // 回填后 city 已是 CANDIDATE_FIELDS.city，必须填一个不同的值，受控
    // input 才会真的触发 onChange。
    const PICKUP_CITY_EDITED = "Auckland City";
    await page.getByLabel("City", { exact: true }).fill(PICKUP_CITY_EDITED);
    await expect(page.getByLabel("City", { exact: true })).toHaveValue(
      PICKUP_CITY_EDITED,
    );
    await expect(pickupLookupId).toHaveValue(CANDIDATE_ID);

    // 送达框再选中一次：送达四字段被填好、带上候选 id；取货四字段与
    // addressLookupId 不变。
    await pickDropoffCandidate();
    await expect(pickupStreet).toHaveValue(CANDIDATE_FIELDS.street);
    await expect(page.getByLabel("Suburb", { exact: true })).toHaveValue(
      CANDIDATE_FIELDS.suburb,
    );
    await expect(page.getByLabel("City", { exact: true })).toHaveValue(
      PICKUP_CITY_EDITED,
    );
    await expect(page.getByLabel("Postcode", { exact: true })).toHaveValue(
      CANDIDATE_FIELDS.postcode,
    );
    await expect(pickupLookupId).toHaveValue(CANDIDATE_ID);
    await expectNoCoordinates(page);

    // 手改送达 street / suburb / city / postcode 任一字段都清空
    // dropoffLookupId（取货的 id 每次都不受影响）：每改一个字段重新选中
    // 一次，保证每次断言的都是「这次手改真的清了 id」。
    const dropoffFields = [
      { label: "Drop-off street address", value: "10 Lookup Lane, Mount Eden" },
      { label: "Drop-off suburb", value: "Eden Terrace" },
      { label: "Drop-off city", value: "Auckland Central" },
      { label: "Drop-off postcode", value: "1062" },
    ] as const;
    for (const field of dropoffFields) {
      await pickDropoffCandidate();
      await page.getByLabel(field.label, { exact: true }).fill(field.value);
      await expect(dropoffLookupId).toHaveValue("");
      await expect(pickupLookupId).toHaveValue(CANDIDATE_ID);
    }

    // 重新选中，填其余必填字段，进 review（不带 intent 的 requestSubmit，
    // 同上面 #1833 用例）：确认步骤两个候选 id 原样带上，摘要卡显示送达
    // 地址。
    await pickDropoffCandidate();
    await page.getByLabel("Job title").fill("Dropoff lookup id e2e");
    await page
      .getByLabel("Description")
      .fill("Drop-off candidate selected, id carried.");
    await page.getByLabel("Job price").fill("150");
    await page.getByLabel("Pickup reference", { exact: true }).fill("PM-1834");
    await page.getByLabel("Size", { exact: true }).fill("2 boxes");
    await page.getByLabel("Weight (kg)", { exact: true }).fill("20");
    const submitted = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    await page
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect((await submitted).status()).toBe(200);
    await expect(page.getByText("Review your job", { exact: true })).toBeVisible();
    await expect(pickupLookupId).toHaveValue(CANDIDATE_ID);
    await expect(dropoffLookupId).toHaveValue(CANDIDATE_ID);
    const dropoffRow = page.locator("div.flex.items-baseline", {
      hasText: "Drop-off address",
    });
    // 摘要行的字段用逗号拼接（含城市与邮编之间），与 #1833 取货行同款格式。
    await expect(dropoffRow).toContainText(
      "10 Lookup Lane, Mount Eden, Auckland, 1024",
    );
    await expectNoCoordinates(page);
  });

  // #1834 验收标准 2 / 3：补全接口不可用（e2e/run.ts 的桩默认 503）时，
  // 送达框没有候选，手动填写照常进入 review 确认步骤，摘要卡显示刚填的
  // 送达地址，表单里没有非空的 dropoffLookupId（服务端回查不到 id 就不存
  // 送达坐标，ADR 0011：补全只是辅助、不挡发布）。
  test("发布页：送达地址上游 503——候选为 0，手填送达地址照常进入 review（#1834）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    await page.getByLabel("Category").selectOption("delivery");

    const dropoffStreet = page.getByRole("combobox", {
      name: "Drop-off street address",
    });
    const dropoffListbox = page.getByRole("listbox", {
      name: "Drop-off suggestions",
      includeHidden: true,
    });
    // 非 10 Lookup 开头的查询，桩回 503：suggest 响应回来后候选为 0、
    // 下拉收起（同上面 #1358 取货用例）。
    const suggest = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/address-lookup"),
    );
    await dropoffStreet.fill("12 Karangahape");
    expect((await suggest).status()).toBe(200);
    await page.waitForLoadState("networkidle");
    await expect(dropoffListbox).toHaveCount(1);
    await expect(dropoffListbox.getByRole("option")).toHaveCount(0);
    await expect(dropoffStreet).toHaveAttribute("aria-expanded", "false");

    // 手填全部字段（suburb 用内置中心点表里有的 LINZ 规范名，确认步骤
    // 不出「可能看不到」提示），进 review。
    await dropoffStreet.fill("12 K Road");
    await page.getByLabel("Drop-off suburb", { exact: true }).fill("Ōtāhuhu");
    await page.getByLabel("Drop-off city", { exact: true }).fill("Auckland");
    await page
      .getByLabel("Drop-off postcode", { exact: true })
      .fill("1062");
    await page.getByLabel("Street address", { exact: true }).fill("1 Main St");
    await page.getByLabel("Suburb", { exact: true }).fill("Ōtāhuhu");
    await page.getByLabel("City", { exact: true }).fill("Auckland");
    await page.getByLabel("Postcode", { exact: true }).fill("1062");
    await page.getByLabel("Job title").fill("Dropoff manual e2e");
    await page
      .getByLabel("Description")
      .fill("Drop-off stub answers 503; manual entry still works.");
    await page.getByLabel("Job price").fill("150");
    await page.getByLabel("Pickup reference", { exact: true }).fill("PM-1834B");
    await page.getByLabel("Size", { exact: true }).fill("1 pallet");
    await page.getByLabel("Weight (kg)", { exact: true }).fill("40");
    const submitted = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    await page
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect((await submitted).status()).toBe(200);
    await expect(page.getByText("Review your job", { exact: true })).toBeVisible();
    // 摘要卡的「Drop-off address」行显示刚填的送达地址。
    const dropoffRow = page.locator("div.flex.items-baseline", {
      hasText: "Drop-off address",
    });
    await expect(dropoffRow).toContainText("12 K Road, Ōtāhuhu, Auckland, 1062");
    // 表单里没有非空的 dropoffLookupId。
    await expect(
      page.locator('form input[name="dropoffLookupId"]'),
    ).toHaveValue("");
    await expectNoCoordinates(page);
  });

  // #1158 拆 1/2 / #1157：键盘走一遍选中流程——方向键在两条候选间移动
  // 高亮（bg-muted，与 hover 同色但 class 上要区分开）、Enter 选中回填、
  // Tab 不停在候选上（候选项 li 无 tabIndex，失焦收起、焦点落到下一个
  // 字段）。桩的 40 Keyboard 前缀回两条字段完整的候选；Enter 后 resolve
  // 回填四字段，表单照常带到候选 id（只走到 review 前：生产构建没有
  // 支付网关，发布 POST 是 503）。
  test("发布页：地址候选键盘选中——方向键高亮、Enter 回填、Tab 落到下一个字段（#1157）", async () => {
    const page = requesterPage!;
    // 自己登录（60 秒限频下本账号上一次发码在很早之前；单独 grep 跑这条
    // 用例时 serial 前面的登录没跑，不能靠夹具的现成会话）。
    await login(page, REQUESTER_PHONE, "/requester/jobs/new");
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });

    const street = page.getByRole("combobox", {
      name: "Street address",
      exact: true,
    });
    // 下拉容器常驻 DOM、收起时带 hidden 类：按 includeHidden 定位（同
    // #1358 用例），toBeHidden 才是在断言「容器在、只是收起」。
    const listbox = page.getByRole("listbox", {
      name: "Address suggestions",
      includeHidden: true,
    });
    const options = listbox.getByRole("option");
    const firstOption = options.nth(0);
    const secondOption = options.nth(1);
    // 高亮项的 class 断言：bg-muted 必须是独立的 class（不能误中
    // hover:bg-muted——候选项常带这个 hover 色）。
    const HIGHLIGHT = /(^|\s)bg-muted(\s|$)/;

    await street.fill(KEYBOARD_QUERY);
    await expect(listbox).toHaveCount(1);
    await expect(listbox).toBeVisible();
    await expect(options).toHaveCount(KEYBOARD_CANDIDATES.length);
    // 初始没有高亮项（activeIndex 从 -1 起）。
    await expect(firstOption).not.toHaveClass(HIGHLIGHT);
    await expect(secondOption).not.toHaveClass(HIGHLIGHT);

    // fill 把焦点放进街道框，但 CDP 聚焦路径下的可信 keydown 可能送不到
    // 页面（工具怪癖，见打款页抽屉用例）：用真实点击落焦点，再断言一次
    // 焦点（往返也让聚焦提交落定）。
    await street.click();
    await expect(street).toBeFocused();

    // 第一条高亮；第一下按键偶发丢失（上面的聚焦怪癖）时再按一次：丢失
    // 的话高亮还停在「无」，重按落到第一条。
    await page.keyboard.press("ArrowDown");
    await expect(firstOption).toHaveClass(HIGHLIGHT, { timeout: 1500 }).catch(
      async () => {
        await page.keyboard.press("ArrowDown");
      },
    );
    await expect(firstOption).toHaveClass(HIGHLIGHT);

    // 再按一次：高亮移到第二条，第一条不再带 bg-muted。同样丢失再补。
    await page.keyboard.press("ArrowDown");
    await expect(secondOption).toHaveClass(HIGHLIGHT, { timeout: 1500 }).catch(
      async () => {
        await page.keyboard.press("ArrowDown");
      },
    );
    await expect(secondOption).toHaveClass(HIGHLIGHT);
    await expect(firstOption).not.toHaveClass(HIGHLIGHT);

    // Enter 选中高亮项：下拉收起（aria-expanded=false），resolve 回填
    // 街道、Suburb、City、Postcode，表单带上该候选的 id。第一下按键丢失
    // 时再按一下（高亮还停在第二条，重按结果相同）；下拉已经关上的话不
    // 补按——没有 preventDefault 的 Enter 会触发表单隐式提交。
    await page.keyboard.press("Enter");
    await expect(street).toHaveAttribute("aria-expanded", "false", {
      timeout: 1500,
    }).catch(async () => {
      if ((await street.getAttribute("aria-expanded")) === "true") {
        await page.keyboard.press("Enter");
      }
    });
    await expect(street).toHaveAttribute("aria-expanded", "false");
    await expect(listbox).toBeHidden();
    await expect(street).toHaveValue(KEYBOARD_CANDIDATES[1].street);
    await expect(page.getByLabel("Suburb", { exact: true })).toHaveValue(
      KEYBOARD_CANDIDATES[1].suburb,
    );
    await expect(page.getByLabel("City", { exact: true })).toHaveValue(
      KEYBOARD_CANDIDATES[1].city,
    );
    await expect(page.getByLabel("Postcode", { exact: true })).toHaveValue(
      KEYBOARD_CANDIDATES[1].postcode,
    );
    await expect(
      page.locator('form input[name="addressLookupId"]'),
    ).toHaveValue(KEYBOARD_CANDIDATES[1].id);

    // 重新调出候选再按 Tab：候选项没有 tabIndex，焦点不停在候选上——
    // 失焦收起下拉，焦点直接落到 Suburb 输入框。值加尾随空格避开受控
    // 组件对相同值的 onChange 去重（trim 后查询词不变）。
    await street.fill(`${KEYBOARD_QUERY} `);
    await expect(options).toHaveCount(KEYBOARD_CANDIDATES.length);
    await expect(street).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(
      page.getByLabel("Suburb", { exact: true }),
    ).toBeFocused();
    await expect(listbox).toBeHidden();
    // 焦点不停在候选上（候选项 li 无 tabIndex）：Tab 失焦触发收起，
    // closeSuggestions 清空候选——options 随之从 DOM 移除。
    await expect(options).toHaveCount(0);
    await expectNoCoordinates(page);
  });

  // #1158 拆 2/2 的两条用例与下面的提示文案常量共用取货地址定位：街道
  // combobox 与候选 listbox 的可访问名随界面语言变（zh-CN 下送达组叫
  // 「送达街道地址」「送达地址候选」，exact 才不会撞上）。
  function pickupAddress(page: Page, lang: "en" | "zh-CN") {
    return {
      street: page.getByRole("combobox", {
        name: lang === "en" ? "Street address" : "街道地址",
        exact: true,
      }),
      listbox: page.getByRole("listbox", {
        name: lang === "en" ? "Address suggestions" : "候选地址",
        includeHidden: true,
      }),
    };
  }
  // 地址补全提示的全文（#1156，#1236 验收时存活的两个页面层变异都是文案
  // 级的）：按全文断言而不是 contains 一个词，文案互换的变异才抓得住。
  const INCOMPLETE_EN =
    "We couldn't complete the address automatically. Please fill in the missing fields.";
  const UNMATCHED_EN =
    "We couldn't recognise the suburb automatically. Please fill it in manually.";
  const INCOMPLETE_ZH = "没能自动补全地址，请手动填写缺少的部分。";
  const UNMATCHED_ZH = "没能自动识别城区，请手动填写。";

  // #1158 拆 2/2 / #1155：suggest 慢请求在途时下拉收起、不显示旧候选。
  // 上一轮候选在响应回来前留在 state 里，新一轮 suggest 在途时
  // shouldShowSuggestions 按 inFlight 收起（#1098 拆 1）——下拉收起但旧
  // option 仍在 DOM：断 aria-expanded=false、listbox 隐藏、旧 option 还在
  //（旧 option 不断 toBeHidden：变异下响应回来后它被移出 DOM，会空过）。
  test("发布页：地址候选慢请求在途时下拉收起、不显示旧候选（#1155）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    const { street, listbox } = pickupAddress(page, "en");
    const oldOption = listbox.getByRole("option", {
      name: CANDIDATE_LABEL,
      includeHidden: true,
    });
    const slowOption = listbox.getByRole("option", {
      name: SLOW_CANDIDATE.label,
    });

    /** 等 pickup 的 suggest 请求发出（fragment 是 q 里的无空白片段）。
     *  fetcher 提交走单一 fetch 的 /requester/address-lookup.data，pathname
     *  按 startsWith 比对（同上面 #1833 用 waitForResponse 的写法）。 */
    function suggestSent(fragment: string): Promise<Request> {
      return page.waitForRequest(
        (request) =>
          request.method() === "POST" &&
          new URL(request.url()).pathname.startsWith(
            "/requester/address-lookup",
          ) &&
          (request.postData() ?? "").includes(fragment),
      );
    }

    // 先用 10 Lookup 调出一轮旧候选：下拉开着、旧候选可见。
    await street.fill(CANDIDATE_QUERY);
    await expect(oldOption).toBeVisible();

    // 换成慢查询：防抖（300ms）后请求发出、桩 2 秒后才响应。防抖期间
    // 街道值不等于已提交 query、下拉本来就收起，必须先等请求发出再断言
    // 在途收起。
    const sent = suggestSent("Slowpoke");
    await street.fill(SLOW_QUERY);
    await sent;
    await expect(street).toHaveAttribute("aria-expanded", "false");
    await expect(listbox).toBeHidden();
    await expect(oldOption).toHaveCount(1);

    // 票面截图：慢请求在途、下拉收起（en）。截图（拉视口 + fullPage）
    // 要在 2 秒在途窗口内完成。
    await fullPageScreenshot(
      page,
      "test-results/new-job-2393-slow-inflight-en.png",
    );

    // 慢响应回来：列表重新展开显示新候选，旧候选不在 DOM 里了。
    await expect(slowOption).toBeVisible({ timeout: SLOW_DELAY_MS + 500 });
    await expect(street).toHaveAttribute("aria-expanded", "true");
    await expect(oldOption).toHaveCount(0);

    // zh-CN：切语言回发布页重走一遍在途收起，截中文图。
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    const zh = pickupAddress(page, "zh-CN");
    const zhOldOption = zh.listbox.getByRole("option", {
      name: CANDIDATE_LABEL,
      includeHidden: true,
    });
    await zh.street.fill(CANDIDATE_QUERY);
    await expect(zhOldOption).toBeVisible();
    const zhSent = suggestSent("Slowpoke");
    await zh.street.fill(SLOW_QUERY);
    await zhSent;
    await expect(zh.street).toHaveAttribute("aria-expanded", "false");
    await expect(zh.listbox).toBeHidden();
    await expect(zhOldOption).toHaveCount(1);
    await fullPageScreenshot(
      page,
      "test-results/new-job-2393-slow-inflight-zh-CN.png",
    );
    await expect(
      zh.listbox.getByRole("option", { name: SLOW_CANDIDATE.label }),
    ).toBeVisible({ timeout: SLOW_DELAY_MS + 500 });

    // 切回 en，不把语言偏好漏给后面的用例（同 #1612 的写法）。
    await switchLang(page, "en", "/requester/jobs/new");
    await expect(
      page.getByText("Review your job", { exact: true }),
    ).toHaveCount(0);
  });

  // #1158 拆 2/2 / #1156：选中缺 postcode 的候选——resolve ok 但字段不
  // 完整，整组拒收（四框不动）并挂 incomplete 的通用提示，不是 unmatched
  // 文案；之后在街道框继续输入，提示被清掉。「不论哪个键都显示 unmatched」
  // 由 not.toHaveText(UNMATCHED) 抓，「onChange 不清提示」由 toHaveText("")
  // 抓（见下面变异确认）。
  test("发布页：选中缺 postcode 的候选显示通用提示，继续输入清掉（#1156）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    const { street } = pickupAddress(page, "en");
    // 提示容器常驻、只切文字（#1071 部分 3）。生产构建下页面还有别的
    // role=status（paymentsUnavailable 的 info Alert 是 div），取货提示是
    // 默认类目下唯一的 p[role=status]。
    const status = page.locator('p[role="status"]');
    await expect(status).toHaveCount(1);
    await expect(status).toHaveText("");
    const partialOption = page.getByRole("option", {
      name: PARTIAL_CANDIDATE.label,
    });

    // 选中缺 postcode 的候选：resolve ok 但缺字段整组拒收——街道仍是
    // 查询词、其余三框保持选中前的空值，挂 incomplete 通用提示。
    await street.fill(PARTIAL_QUERY);
    await expect(partialOption).toBeVisible();
    await partialOption.click();
    await expect(status).toHaveText(INCOMPLETE_EN);
    await expect(status).not.toHaveText(UNMATCHED_EN);
    await expect(street).toHaveValue(PARTIAL_QUERY);
    await expect(page.getByLabel("Suburb", { exact: true })).toHaveValue("");
    await expect(page.getByLabel("City", { exact: true })).toHaveValue("");
    await expect(page.getByLabel("Postcode", { exact: true })).toHaveValue("");

    // 票面截图：缺 postcode 的通用提示（en）。
    await fullPageScreenshot(
      page,
      "test-results/new-job-2393-partial-postcode-en.png",
    );

    // 街道框末尾继续输入：提示被清掉（onStreetChange 的 setHintKey）。
    await street.press("End");
    await street.pressSequentially("x");
    await expect(status).toHaveText("");

    // zh-CN：切语言回发布页重走一遍，status 显示中文 incomplete 文案，截
    // 中文图。
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    const zhStatus = page.locator('p[role="status"]');
    await expect(zhStatus).toHaveCount(1);
    const zhStreet = pickupAddress(page, "zh-CN").street;
    await zhStreet.fill(PARTIAL_QUERY);
    await page.getByRole("option", { name: PARTIAL_CANDIDATE.label }).click();
    await expect(zhStatus).toHaveText(INCOMPLETE_ZH);
    await expect(zhStatus).not.toHaveText(UNMATCHED_ZH);
    await expect(zhStreet).toHaveValue(PARTIAL_QUERY);
    await fullPageScreenshot(
      page,
      "test-results/new-job-2393-partial-postcode-zh-CN.png",
    );
    await zhStreet.press("End");
    await zhStreet.pressSequentially("x");
    await expect(zhStatus).toHaveText("");

    // 切回 en，不把语言偏好漏给后面的用例（同 #1612 的写法）。
    await switchLang(page, "en", "/requester/jobs/new");
    await expect(
      page.getByText("Review your job", { exact: true }),
    ).toHaveCount(0);
  });

  // #2451：suggest 返回 ok 但 0 条候选时，街道框下常驻的 role=status 显示
  // 「没有找到」提示；继续输入（出现候选）、清空后消失；失焦后仍在（提示
  // 正是让用户去填下面各栏）；送达组同样有。按全文断言，文案换错抓得住。
  const NO_MATCH_EN =
    "No matching address found. Try a different spelling, or fill in the fields below manually.";
  const NO_MATCH_ZH =
    "没有找到匹配的地址，可以换个写法，或直接手动填写下面各栏。";

  test("发布页：地址补全 0 条候选时显示「没有找到」提示，出现候选或清空后消失，取货送达都有（#2451）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    const { street, listbox } = pickupAddress(page, "en");
    const status = page.locator('p[role="status"]');
    await expect(status).toHaveCount(1);
    await expect(status).toHaveText("");

    await street.fill(NO_MATCH_QUERY);
    await expect(status).toHaveText(NO_MATCH_EN);
    await expect(street).toHaveAttribute("aria-expanded", "false");
    // 失焦去填下面各栏：提示仍在。
    await page.getByLabel("Suburb", { exact: true }).focus();
    await expect(status).toHaveText(NO_MATCH_EN);
    await fullPageScreenshot(page, "test-results/new-job-2451-no-match-en.png");

    // 改输有候选的词：候选出现，提示消失。
    await street.fill(KEYBOARD_QUERY);
    await expect(
      listbox.getByRole("option", { name: KEYBOARD_CANDIDATES[0].label }),
    ).toBeVisible();
    await expect(status).toHaveText("");

    // 回到 0 条，再清空：提示先出现，清空后消失。
    await street.fill(NO_MATCH_QUERY);
    await expect(status).toHaveText(NO_MATCH_EN);
    await street.fill("");
    await expect(status).toHaveText("");

    // 送达组：delivery 类目下多一个 p[role=status]，取货在前、送达在后。
    await page.getByLabel("Category").selectOption("delivery");
    await expect(status).toHaveCount(2);
    const dropoffStatus = status.nth(1);
    await expect(dropoffStatus).toHaveText("");
    await page
      .getByRole("combobox", { name: "Drop-off street address" })
      .fill(NO_MATCH_QUERY);
    await expect(dropoffStatus).toHaveText(NO_MATCH_EN);
    // 只挂在送达组，取货组不受影响。
    await expect(status.nth(0)).toHaveText("");

    // zh-CN：文案走中文字典。
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    const zhStatus = page.locator('p[role="status"]');
    await expect(zhStatus).toHaveCount(1);
    await pickupAddress(page, "zh-CN").street.fill(NO_MATCH_QUERY);
    await expect(zhStatus).toHaveText(NO_MATCH_ZH);
    await fullPageScreenshot(
      page,
      "test-results/new-job-2451-no-match-zh-CN.png",
    );

    // 切回 en，不把语言偏好漏给后面的用例（同 #1612 的写法）。
    await switchLang(page, "en", "/requester/jobs/new");
    await expect(
      page.getByText("Review your job", { exact: true }),
    ).toHaveCount(0);
  });

  // #2451 反例：上游 503（unavailable）时维持现状，不显示「没有找到」
  // （#2443 的 decided 评论）。先等这次 suggest 响应回来、网络空闲，再断言
  // 唯一的 live region 仍为空，不在响应之前就空过。
  test("发布页：地址补全上游 503 时不显示「没有找到」提示（#2451）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    const { street } = pickupAddress(page, "en");
    const status = page.locator('p[role="status"]');
    await expect(status).toHaveCount(1);

    const suggest = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/address-lookup"),
    );
    await street.fill("1 Queen");
    expect((await suggest).status()).toBe(200);
    await page.waitForLoadState("networkidle");
    await expect(status).toHaveCount(1);
    await expect(status).toHaveText("");
    await expect(status).not.toHaveText(NO_MATCH_EN);
  });

  // #1612（#1540 部分 2）：确认步骤的「Expected to go public」按这张单
  // 实际会有的候选算。e2e 只跑 seed.ts：requester-1 没有 Favorite，
  // worker-1/2 都是 newcomer（senior 要 50 单）——两段都没有候选，显示
  // 「发布后立即公开」，不再按上限估计到 now + 40 分钟。生产构建没有
  // 支付网关、页面没有提交按钮：用不带 intent 的 requestSubmit() 进
  // review（同上面 #1358 用例）。
  test("发布页确认步骤：两段都没有候选时显示「发布后立即公开」（#1612）", async () => {
    const page = requesterPage!;

    /** 填一张 plumbing / Ōtāhuhu 的最小表单（label 随界面语言变）。 */
    async function fillAndSubmitToReview(lang: "en" | "zh-CN") {
      await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
      const labels =
        lang === "en"
          ? {
              title: "Job title",
              description: "Description",
              street: "Street address",
              suburb: "Suburb",
              city: "City",
              postcode: "Postcode",
              price: "Job price",
            }
          : {
              title: "工单标题",
              description: "工单描述",
              street: "街道地址",
              suburb: "城区",
              city: "城市",
              postcode: "邮编",
              price: "工单价格",
            };
      await page.getByLabel(labels.title).fill("Public at once e2e");
      await page
        .getByLabel(labels.description)
        .fill("No favorites, no senior workers yet.");
      // select 的 label 也随语言变，改按 name 定位（同上面送货字段用例）。
      await page.locator('select[name="categoryId"]').selectOption("plumbing");
      await page.getByLabel(labels.street).fill("1 Main St");
      await page.getByLabel(labels.suburb, { exact: true }).fill("Ōtāhuhu");
      await page.getByLabel(labels.city, { exact: true }).fill("Auckland");
      await page.getByLabel(labels.postcode).fill("1062");
      await page.getByLabel(labels.price).fill("150");
      const submitted = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
      );
      await page
        .locator('form:has(input[name="price"])')
        .evaluate((form) => (form as HTMLFormElement).requestSubmit());
      expect((await submitted).status()).toBe(200);
      await page.waitForLoadState("networkidle");
    }

    // en：进入确认步骤，行值是「As soon as it's posted」，没有时刻。
    await fillAndSubmitToReview("en");
    await expect(
      page.getByText("Review your job", { exact: true }),
    ).toBeVisible();
    const publicAtLabelEn = page.getByText("Expected to go public", {
      exact: true,
    });
    await expect(publicAtLabelEn).toHaveCount(1);
    const rowEn = page.locator("div.flex.items-baseline", {
      hasText: "Expected to go public",
    });
    await expect(rowEn).toContainText("As soon as it's posted");
    // 上限估计会显示「now + 40 分钟」的具体时刻；立即公开没有时刻（行里
    // 不出现数字）。行已断言可见，否定断言不会空过。
    expect(await rowEn.innerText()).not.toMatch(/\d/);
    // 票面 Browser check 截图：桌面 1280 英文。
    await fullPageScreenshot(
      page,
      "test-results/new-job-1612-review-public-at-en.png",
    );

    // zh-CN：切语言回发布页重填，行值是「发布后立即公开」。
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await fillAndSubmitToReview("zh-CN");
    await expect(
      page.getByText("确认发布", { exact: true }),
    ).toBeVisible();
    const publicAtLabelZh = page.getByText("预计公开时间", { exact: true });
    await expect(publicAtLabelZh).toHaveCount(1);
    const rowZh = page.locator("div.flex.items-baseline", {
      hasText: "预计公开时间",
    });
    await expect(rowZh).toContainText("发布后立即公开");
    expect(await rowZh.innerText()).not.toMatch(/\d/);
    // 票面 Browser check 截图：桌面 1280 中文。
    await fullPageScreenshot(
      page,
      "test-results/new-job-1612-review-public-at-zh-CN.png",
    );

    // 票面 Browser check 截图：390 宽手机一张（确认步骤仍在，改视口即
    // 走响应式布局），截完恢复。
    const original = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await fullPageScreenshot(
        page,
        "test-results/new-job-1612-review-public-at-zh-CN-390.png",
      );
    } finally {
      if (original) {
        await page.setViewportSize(original);
      }
    }

    // 切回 en，不把语言偏好漏给后面的步骤（同 #362 / #1182 的写法）。
    await switchLang(page, "en", "/requester/jobs/new");
    await expect(
      page.getByText("Review your job", { exact: true }),
    ).toHaveCount(0);
  });

  // 发布页确认步骤「Expected to go public」一行（#2167、#2217 共用）：以
  // requester-1 填一张 Ōtāhuhu 单提交到确认步骤，返回这一行。立即公开时
  // 行内只有「As soon as it's posted」、没有数字；开 Favorite 专属期时
  // 显示具体时刻。
  async function reviewPublicAtRow(page: Page, categoryId: string) {
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    await page.getByLabel("Job title").fill("Favorite candidate e2e");
    await page
      .getByLabel("Description")
      .fill("Expected public time follows the candidates.");
    await page.locator('select[name="categoryId"]').selectOption(categoryId);
    await page.getByLabel("Street address").fill("1 Main St");
    await page.getByLabel("Suburb", { exact: true }).fill("Ōtāhuhu");
    await page.getByLabel("City", { exact: true }).fill("Auckland");
    await page.getByLabel("Postcode").fill("1062");
    await page.getByLabel("Job price").fill("150");
    const submitted = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    await page
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect((await submitted).status()).toBe(200);
    await expect(
      page.getByText("Review your job", { exact: true }),
    ).toBeVisible();
    await expect(page.locator('input[name="categoryId"]')).toHaveValue(
      categoryId,
    );
    const row = page.locator("div.flex.items-baseline", {
      hasText: "Expected to go public",
    });
    await expect(row).toBeVisible();
    return row;
  }

  async function expectPublicImmediately(page: Page, categoryId: string) {
    const row = await reviewPublicAtRow(page, categoryId);
    await expect(row).toContainText("As soon as it's posted");
    expect(await row.innerText()).not.toMatch(/\d/);
  }

  async function expectFavoriteWindow(page: Page, categoryId: string) {
    const row = await reviewPublicAtRow(page, categoryId);
    await expect(row).not.toContainText("As soon as it's posted");
    // 具体时刻（如「19 Dec 2026, 12:29 pm」）。
    await expect(row).toContainText(/\d{1,2}:\d{2}\s*(am|pm)/);
  }

  // #2167（#1008 后续）：确认步骤判 Favorite 候选也要求持有 Job 所需的
  // 有效 Credential。requester-1 把 worker-1（此时还是种子的全部
  // Category、Ōtāhuhu 半径 50km，plumbing 单可见）标为 Favorite；
  // plumbing 预置 plumber。worker-1 没有 / 已过期 / 未核验的 plumber 时
  // Favorite 不算候选，两段都跳过，显示「As soon as it's posted」；补上
  // 有效 plumber 后照常开 Favorite 专属期，显示具体时刻（worker-1 是
  // newcomer，Priority 仍无候选）。对照：gardening 不要求 Credential，
  // 缺 Credential 的 Favorite 照样算候选。收尾删掉 mark 和 Credential，
  // 不影响后面 #1612 口径的用例和 #497 的空审核队列。
  test("发布页确认步骤：Favorite 缺 Job 所需的有效 Credential 时不算候选（#2167）", async () => {
    const page = requesterPage!;
    const credentialId = "cred-e2e-2167";

    const yearMs = 365 * 24 * 3_600_000;
    async function savePlumber(
      status: "verified" | "pending",
      expiresAt: Date,
    ) {
      await pool.query(`delete from worker_credentials where id = $1`, [
        credentialId,
      ]);
      await repo.createWorkerCredential({
        id: credentialId,
        workerId: "worker-1",
        typeId: "plumber",
        licenceNumber: "PL-E2E-2167",
        photoRef: "photo-e2e-2167",
        status,
        expiresAt,
        ...(status === "verified"
          ? { reviewedBy: "operator-1", reviewedAt: new Date() }
          : {}),
        submittedAt: new Date(),
      });
    }

    await login(page, REQUESTER_PHONE, "/requester/jobs/new");
    await repo.setRequesterMark("requester-1", "worker-1", "favorite");
    try {
      // 没有 Credential：plumbing 立即公开；gardening 对照开专属期。
      await expectPublicImmediately(page, "plumbing");
      await expectFavoriteWindow(page, "gardening");

      // 已过期的 verified plumber：仍立即公开。
      await savePlumber("verified", new Date(Date.now() - 24 * 3_600_000));
      await expectPublicImmediately(page, "plumbing");

      // 未核验（pending）的 plumber：仍立即公开。
      await savePlumber("pending", new Date(Date.now() + yearMs));
      await expectPublicImmediately(page, "plumbing");

      // 有效 plumber：照常开 Favorite 专属期。
      await savePlumber("verified", new Date(Date.now() + yearMs));
      await expectFavoriteWindow(page, "plumbing");
    } finally {
      await repo.removeRequesterMark("requester-1", "worker-1");
      await pool.query(`delete from worker_credentials where id = $1`, [
        credentialId,
      ]);
    }
  });

  // #2217（#2209 Scenario）：requester-1 唯一的 Favorite worker-1 被 Ban
  // 时不算候选（口径同发布，#2215），确认步骤显示「As soon as it's
  // posted」；解除 Ban 后照常开 Favorite 专属期，显示具体时刻。用不要求
  // Credential 的 gardening，免得 Credential 条件干扰；worker-1 是
  // newcomer，Priority 仍无候选。worker-1 被后面的用例使用，mark 与 Ban
  // 都在 finally 里清掉。
  test("发布页确认步骤：唯一的 Favorite 被 Ban 时立即公开，解除 Ban 后显示专属期时刻（#2217）", async () => {
    const page = requesterPage!;
    await login(page, REQUESTER_PHONE, "/requester/jobs/new");
    await repo.setRequesterMark("requester-1", "worker-1", "favorite");
    try {
      // 断言 Ban 真的写进去了：撞状态返回 false 时会静默测成没 Ban。
      expect(
        await repo.banWorker({
          workerId: "worker-1",
          operatorId: "operator-1",
          reason: "E2E ban for public phase candidates",
          expiresAt: null,
          at: new Date(),
        }),
      ).toBe(true);
      await expectPublicImmediately(page, "gardening");

      expect(
        await repo.unbanWorker({
          workerId: "worker-1",
          operatorId: "operator-1",
          reason: "E2E unban",
          at: new Date(),
        }),
      ).toBe(true);
      await expectFavoriteWindow(page, "gardening");
    } finally {
      await repo.removeRequesterMark("requester-1", "worker-1");
      // 已解除时返回 false、不写事件；中途失败时把 Ban 解掉。
      await repo.unbanWorker({
        workerId: "worker-1",
        operatorId: "operator-1",
        reason: "E2E cleanup",
        at: new Date(),
      });
    }
  });

  // #1434（#1128 拆 3/4）：发布页「发布名义」下拉。requester-1 是 seed 的
  // Demo Organization Ltd 管理员：「以个人名义」（空值）与该 Organization
  // 的选项都按 value 定位，不依赖选项顺序；「以个人名义」默认选中。选
  // Organization 后确认步骤显示「以 <名称>名义发布」，确认表单的 hidden
  // onBehalfOf 带该 Organization 的 id，提交 publish 时请求体带上它。
  // 生产构建没有支付网关，确认步骤没有发布按钮，按同一张确认表单补
  // intent=publish 提交（与点「发布」的请求体一致）。
  test("发布页：发布名义下拉默认个人，选 Organization 后确认步骤显示名义并带 onBehalfOf（#1434）", async () => {
    const page = requesterPage!;
    const demoOrg = await demoOrganization();
    // 切语言的表单要在站内页面里提交，先进发布页再切。
    await page.goto("/requester/jobs/new");
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });

    const publishAs = page.getByRole("combobox", { name: "发布名义" });
    await expect(publishAs).toHaveCount(1);
    // 选项按 value 定位、各断言文本：顺序变了、或多了别的 Organization
    // 选项时测试不该误红；缺了或文案错了仍会红。
    const personalOption = publishAs.locator('option[value=""]');
    await expect(personalOption).toHaveCount(1);
    await expect(personalOption).toHaveText("以个人名义");
    const orgOption = publishAs.locator(`option[value="${demoOrg.id}"]`);
    await expect(orgOption).toHaveCount(1);
    await expect(orgOption).toHaveText("Demo Organization Ltd");
    await expect(publishAs).toHaveValue("");

    await page.getByLabel("工单标题").fill("Publish as org e2e");
    await page.getByLabel("工单描述").fill("Tidy up the office garden.");
    await page.locator('select[name="categoryId"]').selectOption("plumbing");
    await page.getByLabel("街道地址").fill("1 Main St");
    await page.getByLabel("城区", { exact: true }).fill("Ōtāhuhu");
    await page.getByLabel("城市", { exact: true }).fill("Auckland");
    await page.getByLabel("邮编").fill("1062");
    await page.getByLabel("工单价格").fill("150");
    await publishAs.selectOption({ label: "Demo Organization Ltd" });
    await expect(publishAs).toHaveValue(demoOrg.id);

    const reviewed = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    await page
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect((await reviewed).status()).toBe(200);
    await expect(page.getByText("确认发布", { exact: true })).toBeVisible();
    await expect(
      page.getByText("以 Demo Organization Ltd 名义发布", { exact: true }),
    ).toBeVisible();
    const hidden = page.locator('input[type="hidden"][name="onBehalfOf"]');
    await expect(hidden).toHaveCount(1);
    await expect(hidden).toHaveValue(demoOrg.id);

    const published = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    // 确认步骤的表单是 multipart（#2301 照片随发布提交），Chromium 不把带
    // 文件字段的 multipart 请求体交给 Playwright（postData 为空），改在提交
    // 前读出这次要提交的字段。
    const body = await hidden.evaluate((input) => {
      const form = (input as HTMLInputElement).form!;
      const intent = document.createElement("input");
      intent.type = "hidden";
      intent.name = "intent";
      intent.value = "publish";
      form.appendChild(intent);
      const fields = new FormData(form);
      form.requestSubmit();
      return {
        intent: fields.get("intent"),
        onBehalfOf: fields.get("onBehalfOf"),
        enctype: form.enctype,
      };
    });
    const response = await published;
    expect(body.enctype).toBe("multipart/form-data");
    expect(body.intent).toBe("publish");
    expect(body.onBehalfOf).toBe(demoOrg.id);
    // 生产构建没有支付网关：action 在进命令层前就返回 503（沙箱 dev 有
    // 网关时这一步是命令层的 409，见 .browser-check 截图）。
    expect(response.status()).toBe(503);

    // 回发布页：不记上次的选择（#1128 的代拍板），仍默认「以个人名义」。
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    await expect(publishAs).toHaveValue("");

    await switchLang(page, "en", "/requester/jobs/new");
  });

  // #2007（#1977 拆 4/4，#1977 的 Scenario）：Requester 在发布页选中
  // Organization 进确认步骤，之后授权被撤销（直接删成员关系：requester-1
  // 是唯一 admin，走 removeMember 会抛 LastOrganizationAdminError），点
  //「返回修改价格」回到表单：给出名义已不可用的提示，下拉仍是那个
  // Organization 的 id（不静默退回「以个人名义」的 ""）。用新造的
  // Organization，不动 #1434 等用例依赖的 Demo Organization Ltd。
  test("发布页：确认步骤后 Organization 授权被撤销，返回修改时提示名义不可用且不切回个人（#2007）", async () => {
    const page = requesterPage!;
    const org = await seedE2eOrganization("E2E Revoked Org Ltd");
    await page.goto("/requester/jobs/new");
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    try {
      await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });

      const publishAs = page.getByRole("combobox", { name: "发布名义" });
      await expect(publishAs).toHaveCount(1);
      await page.getByLabel("工单标题").fill("Revoked org e2e");
      await page.getByLabel("工单描述").fill("Tidy up the office garden.");
      await page.locator('select[name="categoryId"]').selectOption("plumbing");
      await page.getByLabel("街道地址").fill("1 Main St");
      await page.getByLabel("城区", { exact: true }).fill("Ōtāhuhu");
      await page.getByLabel("城市", { exact: true }).fill("Auckland");
      await page.getByLabel("邮编").fill("1062");
      await page.getByLabel("工单价格").fill("150");
      await publishAs.selectOption({ label: "E2E Revoked Org Ltd" });
      await expect(publishAs).toHaveValue(org.id);

      const reviewed = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
      );
      await page
        .locator('form:has(input[name="price"])')
        .evaluate((form) => (form as HTMLFormElement).requestSubmit());
      expect((await reviewed).status()).toBe(200);
      await expect(page.getByText("确认发布", { exact: true })).toBeVisible();
      await expect(
        page.getByText("以 E2E Revoked Org Ltd 名义发布", { exact: true }),
      ).toBeVisible();

      await pool.query(
        "delete from organization_members where org_id = $1 and user_id = 'requester-1'",
        [org.id],
      );

      const edited = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
      );
      await page.getByRole("button", { name: "返回修改价格" }).click();
      expect((await edited).status()).toBe(200);
      // 等回到表单（价格框重新出现）之后再查提示与下拉。
      await expect(page.getByLabel("工单价格")).toHaveValue("150");

      const unavailableAlert = page
        .getByRole("alert")
        .filter({ hasText: "你已不能以这个 Organization 的名义发布" });
      await expect(unavailableAlert).toHaveCount(1);
      await expect(unavailableAlert).toContainText(
        "你的权限可能已变更，请重新选择发布名义。",
      );
      await expect(publishAs).toHaveCount(1);
      await expect(publishAs).toHaveValue(org.id);
      const staleOption = publishAs.locator(`option[value="${org.id}"]`);
      await expect(staleOption).toHaveCount(1);
      await expect(staleOption).toHaveText("已不可用的 Organization");
      await expect(staleOption).not.toContainText(org.id);
    } finally {
      await pool.query(
        "delete from organization_members where org_id = $1 and user_id = 'requester-1'",
        [org.id],
      );
      await switchLang(page, "en", "/requester/jobs/new");
    }
  });

  // #797（外壳导航 1/3）+ #2318（名单入口恢复）：PC 顶栏与手机底栏都有
  // 名单入口（Favorites & blocks）；账单、手机「我的」仍没有页面、不进
  // 导航；发布项自 #799 起链接到发布页，不再是禁用项。
  test("Requester 外壳导航：两套导航都有名单入口，没有页面的入口仍不进导航（#797、#2318）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs");

    const nav = page.getByRole("navigation", {
      name: "Requester main navigation",
    });
    // #2318 起多了名单入口：My jobs、Post a job、Favorites & blocks、
    // Organization（#2177）。
    await expect(nav.getByRole("link")).toHaveCount(4);
    await expect(nav.getByRole("link", { name: "Organization" })).toHaveCount(1);
    await expect(
      nav.getByRole("link", { name: "Favorites & blocks" }),
    ).toHaveAttribute("href", "/requester/workers");
    await expect(nav.getByText("Billing")).toHaveCount(0);

    // 手机底栏在桌面视口被 md:hidden 收起来：getByRole 默认不匹配隐藏
    // 元素，改用 aria-label 直接定位。
    const mobileNav = page.locator(
      'nav[aria-label="Requester mobile navigation"]',
    );
    await expect(mobileNav.locator("a")).toHaveCount(4);
    await expect(
      mobileNav.locator('a[href="/requester/organizations"]'),
    ).toHaveCount(1);
    await expect(
      mobileNav.locator('a[href="/requester/workers"]'),
    ).toHaveCount(1);
    await expect(mobileNav.getByText("Me")).toHaveCount(0);
  });

  // #799（外壳导航 3/3）：当前项按页面切换——发布页高亮发布项（PC 顶栏
  // 与手机底栏各一个 aria-current），其余 Requester 页面高亮「我的工单」。
  test("Requester 外壳导航：发布页高亮发布项，其余页面高亮 My jobs（#799）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");

    // 发布页有两个指向 /requester/jobs/new 的链接（顶栏右侧 Post a job
    // 按钮与导航项），当前项用 aria-current 定位，不按文案找唯一一个。
    const nav = page.getByRole("navigation", {
      name: "Requester main navigation",
    });
    await expect(nav.locator('a[aria-current="page"]')).toHaveAttribute(
      "href",
      "/requester/jobs/new",
    );
    const myJobs = nav.getByRole("link", { name: "My jobs" });
    await expect(myJobs).not.toHaveAttribute("aria-current", "page");
    // 手机底栏在桌面视口隐藏，但 aria-current 仍在 DOM 里（md:hidden 只
    // 是 CSS 显隐）。
    const mobileNav = page.locator(
      'nav[aria-label="Requester mobile navigation"]',
    );
    await expect(mobileNav.locator('a[aria-current="page"]')).toHaveAttribute(
      "href",
      "/requester/jobs/new",
    );

    // 点「我的工单」回列表页：当前项切回去，发布项不再带 aria-current。
    await myJobs.click();
    await expect(page).toHaveURL(/\/requester\/jobs$/);
    await expect(myJobs).toHaveAttribute("aria-current", "page");
    await expect(
      nav.getByRole("link", { name: "Post a job" }),
    ).not.toHaveAttribute("aria-current", "page");
    await expect(mobileNav.locator('a[aria-current="page"]')).toHaveAttribute(
      "href",
      "/requester/jobs",
    );

    // zh-CN：发布页「发布工单」高亮（看完切回 en，不把语言偏好漏给后面）。
    // 导航的 aria-label 也随语言变（#1168 起是「发单方主导航」），这段用
    // header nav 定位，不按可访问名找。
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await expect(
      page.locator("header nav").getByRole("link", { name: "发布工单" }),
    ).toHaveAttribute("aria-current", "page");
    await switchLang(page, "en", "/requester/jobs/new");
  });

  // #2177（票面 Browser check）：Requester 导航「Organization」进「我的
  // Organization」列表，PC 顶栏与手机底栏都高亮该项；requester-1 是 Demo
  // Organization Ltd 的管理员，该行显示 Admin 并链到付款方式页（只断言
  // href，生产构建收款关闭、付款方式页 503，不点进去）。主链路里
  // requester-1 还可能是别的 E2E Organization 的管理员，按名称筛出唯一一行。
  test("我的 Organization：导航进入列表并高亮，管理员行有付款方式链接（#2177）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs");
    await clickNav(page, /^Requester main navigation$/, /^Organization$/);
    await expect(page).toHaveURL(/\/requester\/organizations$/);

    const nav = page.getByRole("navigation", {
      name: "Requester main navigation",
    });
    await expect(
      nav.getByRole("link", { name: "Organization" }),
    ).toHaveAttribute("aria-current", "page");
    await expect(
      nav.getByRole("link", { name: "My jobs" }),
    ).not.toHaveAttribute("aria-current", "page");
    const mobileNav = page.locator(
      'nav[aria-label="Requester mobile navigation"]',
    );
    await expect(mobileNav.locator('a[aria-current="page"]')).toHaveAttribute(
      "href",
      "/requester/organizations",
    );

    await expect(
      page.getByRole("heading", { name: "My Organizations" }),
    ).toBeVisible();
    const demoOrg = await demoOrganization();
    const row = page
      .locator("[data-organization-row]")
      .filter({ hasText: "Demo Organization Ltd" });
    await expect(row).toHaveCount(1);
    await expect(row.locator("[data-organization-role]")).toHaveText("Admin");
    await expect(
      row.getByRole("link", { name: "Payment method" }),
    ).toHaveAttribute(
      "href",
      `/requester/organizations/${demoOrg.id}/payment-method`,
    );
  });

  // #2177：不属于任何 Organization 的 Requester 看到空状态；加成某个
  // Organization 的 Member 后刷新，该行显示 Member、没有付款方式链接
  //（先断言该行存在且唯一，再断言链接不存在）。手机号 …2177 整场唯一。
  test("我的 Organization：无组织时空状态，Member 行不显示付款方式链接（#2177）", async ({
    browser,
  }) => {
    const member = await repo.createUser({
      phone: "+64210002177",
      role: "requester",
    });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210002177", "/requester/organizations");
      await expect(
        page.getByText("You haven't joined any Organization yet"),
      ).toBeVisible();
      await expect(page.locator("[data-organization-row]")).toHaveCount(0);

      // 新建一个 Organization 再加 Member，不动别的用例依赖的 Demo
      // Organization Ltd 的成员集合（成员通知等会随之变化）。
      const organization = await seedE2eOrganization("E2E Member List Org Ltd");
      await repo.addOrganizationMember({
        orgId: organization.id,
        userId: member.id,
        role: "member",
      });
      await page.reload();
      const row = page
        .locator("[data-organization-row]")
        .filter({ hasText: "E2E Member List Org Ltd" });
      await expect(row).toHaveCount(1);
      await expect(row.locator("[data-organization-role]")).toHaveText(
        "Member",
      );
      // #2182 起 Member 行也有「Jobs」链接（全员可见），付款方式链接仍只给
      // 管理员：该行只有 Jobs 这一个链接。
      await expect(row.getByRole("link")).toHaveCount(1);
      await expect(row.getByRole("link", { name: "Jobs" })).toHaveAttribute(
        "href",
        `/requester/organizations/${organization.id}/jobs`,
      );
      await expect(
        page.getByRole("link", { name: "Payment method" }),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  // #2178（票面 Browser check）：不属于任何 Organization 的 Requester 从列表
  // 页点「注册 Organization」进注册页；名称 + 13 位 NZBN（GST 号留空）提交后
  // 回到列表，新组织一行角色是「管理员」；再进注册页 NZBN 填 abc 提交：NZBN
  // 字段下出现错误、URL 不变，组织数不变。手机号 …2178 整场唯一；中文界面
  // 按票面文案断言，用完切回英文。
  test("注册 Organization：列表页入口进注册页，注册后本人是管理员，NZBN 非法时字段报错（#2178）", async ({
    browser,
  }) => {
    const registrant = await repo.createUser({
      phone: "+64210002178",
      role: "requester",
    });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210002178", "/requester/organizations");
      await switchLang(page, "zh-CN", "/requester/organizations");
      await expect(page.locator("[data-organization-row]")).toHaveCount(0);

      await page.getByRole("link", { name: "注册 Organization" }).click();
      await expect(page).toHaveURL(/\/requester\/organizations\/new$/);
      await expect(
        page.getByRole("heading", { name: "注册 Organization", level: 1 }),
      ).toBeVisible();

      await page.getByLabel("Organization 名称").fill("Test Org Ltd");
      await page.getByLabel("NZBN").fill("9429041234567");
      await page.getByRole("button", { name: "注册", exact: true }).click();
      await expect(page).toHaveURL(/\/requester\/organizations$/);
      const row = page
        .locator("[data-organization-row]")
        .filter({ hasText: "Test Org Ltd" });
      await expect(row).toHaveCount(1);
      await expect(row.locator("[data-organization-role]")).toHaveText(
        "管理员",
      );
      const organizations = await repo.listOrganizationsForUser(registrant.id);
      expect(organizations.map((org) => org.name)).toEqual(["Test Org Ltd"]);

      await page.goto("/requester/organizations/new");
      await page.getByLabel("Organization 名称").fill("Bad Nzbn Ltd");
      await page.getByLabel("NZBN").fill("abc");
      await page.getByRole("button", { name: "注册", exact: true }).click();
      const nzbn = page.getByLabel("NZBN");
      await expect(nzbn).toHaveAttribute("aria-invalid", "true");
      await expect(nzbn).toHaveAccessibleDescription(/NZBN 必须是 13 位数字/);
      await expect(page.getByLabel("Organization 名称")).not.toHaveAttribute(
        "aria-invalid",
        "true",
      );
      await expect(page).toHaveURL(/\/requester\/organizations\/new$/);
      expect(await repo.listOrganizationsForUser(registrant.id)).toHaveLength(1);
      await switchLang(page, "en", "/requester/organizations");
    } finally {
      await context.close();
    }
  });

  // #2179（票面 Browser check）：Organization 成员页。新建一个 Organization
  //（requester-1 管理员）并加一个有显示名的 Member（…2179 整场唯一），再
  // 注册一个还不是成员的 Requester（…12179）。requester-1 从「我的
  // Organization」点该行「Members」进 /requester/organizations/<id>/members：
  // 两行（管理员 + Member，显示名或「No name set」+ 完整手机号 + 角色）；
  // 按手机号加那个 Requester → 「Member added」，多出一行 Member；再提交
  // 同一号码 →「already a member」（409），行数不变；worker-1 的号码 →
  // 统一错误提示，行数不变。最后普通 Member 访问页面与 .data 都是 403。
  test("Organization 成员页：管理员从列表页进入看到成员，按手机号加 Member，重复与非 Requester 被拒，Member 403（#2179）", async ({
    browser,
  }) => {
    await repo.createUser({
      phone: "+64210002179",
      role: "requester",
      displayName: "E2E Org Member",
    });
    await repo.createUser({ phone: "+64210012179", role: "requester" });
    const organization = await seedE2eOrganization("E2E Org Members Ltd");
    const member = await repo.getUserByPhone("+64210002179");
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member!.id,
      role: "member",
    });
    const membersPath = `/requester/organizations/${organization.id}/members`;

    const page = requesterPage!;
    await page.goto("/requester/organizations");
    const orgRow = page
      .locator("[data-organization-row]")
      .filter({ hasText: "E2E Org Members Ltd" });
    await expect(orgRow).toHaveCount(1);
    await orgRow.getByRole("link", { name: "Members" }).click();
    await expect(page).toHaveURL(new RegExp(`${membersPath}$`));
    await expect(
      page.getByRole("heading", { level: 1, name: "Organization members" }),
    ).toBeVisible();

    const rows = page.locator("tbody tr");
    await expect(rows).toHaveCount(2);
    const adminRow = rows.filter({ hasText: "+64210000001" });
    await expect(adminRow.locator("[data-member-role]")).toHaveText("Admin");
    const memberRow = rows.filter({ hasText: "+64210002179" });
    await expect(memberRow).toContainText("E2E Org Member");
    await expect(memberRow.locator("[data-member-role]")).toHaveText("Member");

    const phone = page.getByLabel("Phone number");
    const submit = page.getByRole("button", { name: "Add member" });
    await phone.fill("021 001 2179");
    await submit.click();
    await expect(page.getByText("Member added", { exact: true })).toBeVisible();
    await expect(rows).toHaveCount(3);
    const addedRow = rows.filter({ hasText: "+64210012179" });
    await expect(addedRow).toContainText("No name set");
    await expect(addedRow.locator("[data-member-role]")).toHaveText("Member");

    await phone.fill("021 001 2179");
    await submit.click();
    await expect(
      page.getByText("This phone number is already a member", { exact: true }),
    ).toBeVisible();
    await expect(rows).toHaveCount(3);

    await phone.fill(WORKER_PHONE);
    await submit.click();
    await expect(page.getByText(/^Couldn't add this member\./)).toBeVisible();
    await expect(rows).toHaveCount(3);
    expect(await repo.listOrganizationMembers(organization.id)).toHaveLength(3);

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const memberPage = await context.newPage();
    try {
      await login(memberPage, "+64210002179", "/requester/organizations");
      await expect(
        memberPage
          .locator("[data-organization-row]")
          .filter({ hasText: "E2E Org Members Ltd" })
          .getByRole("link", { name: "Members" }),
      ).toHaveCount(0);
      await expectPaymentMethodPageForbidden(memberPage, membersPath);
    } finally {
      await context.close();
    }
  });

  // #2180（票面 Watch out）：成员页移除成员。用本场自建的 Organization
  //（requester-1 唯一管理员 + 两个 Member，不动种子组织）：先让 Member B
  // 登录确认「我的 Organization」里有这家组织（后面的「不再有」才不是空
  // 断言）；requester-1 移除 B → 行消失 +「Member removed」，B 那边刷新后
  // 组织也没了；requester-1 移除自己（最后一个管理员）→「Can't remove the
  // last admin of this Organization」（409），行数不变；用仓库把 Member A
  // 提成管理员（命令层没有改角色的命令）后再移除自己 → 移除成功，跳回
  // 「我的 Organization」列表、这家组织不在列表里（#2311 代理验收），
  // 仓库里只剩 A。
  test("Organization 成员页：移除 Member 后行消失，最后一个管理员移除自己被拒（#2180）", async ({
    browser,
  }) => {
    await repo.createUser({
      phone: "+64210002180",
      role: "requester",
      displayName: "E2E Remove Member",
    });
    await repo.createUser({ phone: "+64210012180", role: "requester" });
    const organization = await seedE2eOrganization("E2E Org Remove Ltd");
    const memberA = (await repo.getUserByPhone("+64210002180"))!;
    const memberB = (await repo.getUserByPhone("+64210012180"))!;
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: memberA.id,
      role: "member",
    });
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: memberB.id,
      role: "member",
    });
    const membersPath = `/requester/organizations/${organization.id}/members`;

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const memberBPage = await context.newPage();
    try {
      await login(memberBPage, "+64210012180", "/requester/organizations");
      await expect(
        memberBPage
          .locator("[data-organization-row]")
          .filter({ hasText: "E2E Org Remove Ltd" }),
      ).toHaveCount(1);

      const page = requesterPage!;
      await page.goto(membersPath);
      const rows = page.locator("tbody tr");
      await expect(rows).toHaveCount(3);

      const memberBRow = rows.filter({ hasText: "+64210012180" });
      await memberBRow.getByRole("button", { name: "Remove" }).click();
      await expect(
        page.getByText("Member removed", { exact: true }),
      ).toBeVisible();
      await expect(rows).toHaveCount(2);
      await expect(rows.filter({ hasText: "+64210012180" })).toHaveCount(0);
      await memberBPage.reload();
      await expect(
        memberBPage
          .locator("[data-organization-row]")
          .filter({ hasText: "E2E Org Remove Ltd" }),
      ).toHaveCount(0);

      const adminRow = rows.filter({ hasText: "+64210000001" });
      await adminRow.getByRole("button", { name: "Remove" }).click();
      await expect(
        page.getByText("Can't remove the last admin of this Organization", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(rows).toHaveCount(2);
      await expect(rows.filter({ hasText: "+64210000001" })).toHaveCount(1);

      await repo.removeOrganizationMember(organization.id, memberA.id);
      await repo.addOrganizationMember({
        orgId: organization.id,
        userId: memberA.id,
        role: "admin",
      });
      await adminRow.getByRole("button", { name: "Remove" }).click();
      // 移除自己后回到「我的 Organization」列表，不落 403 错误页（#2311
      // 代理验收）。
      await expect(page).toHaveURL(/\/requester\/organizations$/);
      await expect(
        page.getByRole("heading", {
          name: "You don't have access to this page",
        }),
      ).toHaveCount(0);
      const remaining = await repo.listOrganizationMembers(organization.id);
      expect(remaining.map((entry) => [entry.userId, entry.role])).toEqual([
        [memberA.id, "admin"],
      ]);
      await expect(
        page
          .locator("[data-organization-row]")
          .filter({ hasText: "E2E Org Remove Ltd" }),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  // #2181（票面 Browser check）：成员页设置、撤销单人付款上限。本场自建
  // Organization（requester-1 唯一管理员 + 一个 Member，不动种子组织）：
  // Member 行有上限表单、显示「Not authorised」，管理员行唯一且没有表单；
  // 给 Member 输入 500 →「NZ$500.00」，仓库里是 50000 分；再输入 -1 →
  // 错误提示（400），仍是 NZ$500.00、仓库不变；点「Revoke」→ 变回「Not
  // authorised」、仓库为空。最后 Member 自己提交设置 / 撤销请求得 403，
  // 管理员对自己设上限得 400，上限都不变。
  test("Organization 成员页：管理员给 Member 设置、撤销单人付款上限，非法输入与越权被拒（#2181）", async ({
    browser,
  }) => {
    await repo.createUser({
      phone: "+64210002181",
      role: "requester",
      displayName: "E2E Limit Member",
    });
    const organization = await seedE2eOrganization("E2E Org Limit Ltd");
    const member = (await repo.getUserByPhone("+64210002181"))!;
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    const membersPath = `/requester/organizations/${organization.id}/members`;
    const memberLimit = async () =>
      (await repo.listOrganizationMembers(organization.id)).find(
        (entry) => entry.userId === member.id,
      )?.paymentLimitCents;

    const page = requesterPage!;
    await page.goto(membersPath);
    const rows = page.locator("tbody tr");
    await expect(rows).toHaveCount(2);
    const adminRow = rows.filter({ hasText: "+64210000001" });
    await expect(adminRow).toHaveCount(1);
    await expect(adminRow).toContainText("Not limited (admin)");
    await expect(adminRow.locator('input[name="limit"]')).toHaveCount(0);
    await expect(
      adminRow.getByRole("button", { name: "Set limit" }),
    ).toHaveCount(0);

    const memberRow = rows.filter({ hasText: "+64210002181" });
    await expect(memberRow).toHaveCount(1);
    await expect(memberRow.locator("[data-payment-limit]")).toHaveText(
      "Not authorised",
    );
    const limitInput = memberRow.getByLabel("Payment limit per job (NZD)");
    const setLimit = memberRow.getByRole("button", { name: "Set limit" });
    await expect(limitInput).toBeVisible();
    await expect(memberRow.getByRole("button", { name: "Revoke" })).toHaveCount(
      0,
    );

    await limitInput.fill("500");
    await setLimit.click();
    await expect(
      page.getByText("Payment limit updated", { exact: true }),
    ).toBeVisible();
    await expect(memberRow.locator("[data-payment-limit]")).toHaveText(
      "NZ$500.00",
    );
    expect(await memberLimit()).toBe(50000);

    await limitInput.fill("-1");
    const invalidResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith(membersPath),
    );
    await setLimit.click();
    expect((await invalidResponse).status()).toBe(400);
    await expect(
      page.getByText(
        "Enter an amount in NZD between NZ$0.01 and NZ$2,000,000.00, with at most 2 decimal places",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(memberRow.locator("[data-payment-limit]")).toHaveText(
      "NZ$500.00",
    );
    expect(await memberLimit()).toBe(50000);

    await memberRow.getByRole("button", { name: "Revoke" }).click();
    await expect(
      page.getByText("Payment limit revoked", { exact: true }),
    ).toBeVisible();
    await expect(memberRow.locator("[data-payment-limit]")).toHaveText(
      "Not authorised",
    );
    expect(await memberLimit()).toBeUndefined();

    // 管理员对自己设上限：400，管理员仍没有上限。
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    const adminSelf = await page.request.post(`${origin}${membersPath}`, {
      form: { intent: "setLimit", userId: "requester-1", limit: "500" },
      headers: { Origin: origin },
    });
    expect(adminSelf.status()).toBe(400);
    expect(
      (await repo.listOrganizationMembers(organization.id)).find(
        (entry) => entry.userId === "requester-1",
      )?.paymentLimitCents,
    ).toBeUndefined();

    // 先由管理员设一个上限，Member 自己的设置 / 撤销请求都是 403、不变。
    await limitInput.fill("500.50");
    await setLimit.click();
    await expect(memberRow.locator("[data-payment-limit]")).toHaveText(
      "NZ$500.50",
    );
    expect(await memberLimit()).toBe(50050);

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const memberPage = await context.newPage();
    try {
      await login(memberPage, "+64210002181", "/requester/organizations");
      const forms: Record<string, string>[] = [
        { intent: "setLimit", userId: member.id, limit: "1000" },
        { intent: "revokeLimit", userId: member.id },
      ];
      for (const form of forms) {
        const response = await memberPage.request.post(
          `${origin}${membersPath}`,
          { form, headers: { Origin: origin } },
        );
        expect(response.status()).toBe(403);
      }
      expect(await memberLimit()).toBe(50050);
    } finally {
      await context.close();
    }
  });

  test.fixme("在发布页填表发布（发布需要在线支付网关，尚未开票）", async () => {});

  // #1435（#1128 拆 4/4）：以 Organization 名义发布被拒（403 / 400 / 409）
  // 与扣款失败（402）回主表单显示统一的 Alert。e2e 跑生产构建、收款关闭，
  // intent=publish 在进命令层之前就返回 503（见上面 #1434 的用例），走不到
  // 这些提示；沙箱 dev 服务（假 Stripe key、测试收款）下的 409 截图见该票
  // 的 .browser-check，其余由 requester.jobs.new.test.ts 与
  // requester.jobs.new.render.test.tsx 覆盖。主链路接上收款网关后补成真实
  // 步骤：选 Demo Organization Ltd（没绑付款方式）发布 → 仍在发布页，顶部
  // Alert「这个 Organization 还没有绑定付款方式，请联系管理员」，标题回填。
  // #2006：再补一步——先个人名义用同一个提交令牌发一次（落库），再以
  // Organization 名义带这个令牌提交，仍是 409 + 同一条 Alert（命令层带
  // reason=noPaymentMethod，路由不再查库反推）；沙箱截图见该票的
  // .browser-check，单测见 requester.jobs.new.test.ts「令牌已落库且没绑
  // 付款方式」。402 分支查库失败跳 /requester/jobs 只有单测能造。
  test.fixme("发布页：以 Organization 名义发布被拒时回主表单显示统一提示（#1435，需要在线支付网关）", async () => {});

  test("夹具发布 Job：列表页表格里 Job price 与 Service Fee 各一列", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1");
    jobId = job.id;
    jobTitle = job.title;

    await page.goto("/requester/jobs");
    // 表格（PC）与卡片（手机）同时在 DOM 里：断言限定在表格的行内，
    // 免得 getByText 命中两份金额（strict 违规）。
    const row = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: "E2E main flow job" });
    // 列顺序：标题、状态、Time Window、Job price、Service Fee。
    await expect(row.getByRole("cell").nth(3)).toContainText("NZ$120.00");
    await expect(row.getByRole("cell").nth(4)).toContainText("NZ$6.30");
  });

  // #695 决定 Q1=A：支付失败的单还没记账，列表的 Job price 与 Service Fee
  // 两格取付款记录的金额，不显示账本净额 NZ$0.00。支付失败的单在测试
  // 进程里直写库（同 e2e/requester-pay.spec.ts：生产构建不配 Stripe，UI
  // 发布到不了 pendingPayment），再结算成 failed。
  test("列表页：支付失败的单徽章 Payment failed，Job price 与 Service Fee 取付款记录的金额（#695 Q1=A）", async () => {
    const page = requesterPage!;
    const preset = PRESET_CATEGORIES.find((c) => c.id === "general-repair");
    if (!preset) {
      throw new Error("PRESET_CATEGORIES 里没有 general-repair");
    }
    const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const title = "E2E failed payment job";
    const failedJob = await repo.saveJobAwaitingPayment(
      {
        requesterId: "requester-1",
        title,
        description: { text: "Payment failed.", lang: "en" },
        price: 12_000,
        timeWindow: {
          start,
          end: new Date(start.getTime() + 2 * 60 * 60 * 1000),
        },
        status: "open",
        publishedAt: new Date(),
        category: snapshotOf(preset),
      },
      { price: 12_000, fee: 630 },
    );
    expect(await repo.settleJobPayment(failedJob.id, "failed", [])).toBe(
      true,
    );

    await page.goto("/requester/jobs");
    // PC 表格：先断言这一行存在且唯一，再做「不是 NZ$0.00」的否定断言。
    // 列顺序：标题、状态、Time Window、Job price、Service Fee。
    const row = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: title });
    await expect(row).toHaveCount(1);
    await expect(row.getByRole("cell").nth(1)).toContainText("Payment failed");
    await expect(row.getByRole("cell").nth(3)).toContainText("NZ$120.00");
    await expect(row.getByRole("cell").nth(4)).toContainText("NZ$6.30");
    await expect(row).not.toContainText("NZ$0.00");

    // 手机卡片（桌面视口被 md:hidden 收起来，文本断言不要求可见）。
    const card = page
      .locator('ul[class*="md:hidden"]')
      .locator("li", { hasText: title });
    await expect(card).toHaveCount(1);
    await expect(card).toContainText("Payment failed");
    await expect(card).toContainText("NZ$120.00");
    await expect(card).toContainText("NZ$6.30");
    await expect(card).not.toContainText("NZ$0.00");

    // zh-CN：徽章「支付失败」，两格金额相同。看完切回英文，不把语言
    // 偏好漏给后面的步骤（同 #506 的写法）。
    await switchLang(page, "zh-CN", "/requester/jobs");
    const zhRow = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: title });
    await expect(zhRow).toHaveCount(1);
    await expect(zhRow.getByRole("cell").nth(1)).toContainText("支付失败");
    await expect(zhRow.getByRole("cell").nth(3)).toContainText("NZ$120.00");
    await expect(zhRow.getByRole("cell").nth(4)).toContainText("NZ$6.30");
    await expect(zhRow).not.toContainText("NZ$0.00");
    const zhCard = page
      .locator('ul[class*="md:hidden"]')
      .locator("li", { hasText: title });
    await expect(zhCard).toHaveCount(1);
    await expect(zhCard).toContainText("支付失败");
    await expect(zhCard).toContainText("NZ$6.30");
    await switchLang(page, "en", "/requester/jobs");
    await expect(
      page
        .getByRole("table")
        .getByRole("row")
        .filter({ hasText: title })
        .getByRole("cell")
        .nth(1),
    ).toContainText("Payment failed");
  });

  // #1413（#695 决定 Q2=A）接上 #1414 的详情页按钮：Requester 在详情页
  // 点「Hide from my jobs」隐藏支付失败的单——回到列表页、单子不再列出，
  // 详情页照常能打开但按钮已不在；付款恢复成功（webhook 晚到）后单子
  // 重新出现在列表里（#1413 移交：此前只有单测覆盖）。支付失败单在测试
  // 进程里直写库。
  test("列表页：详情页点隐藏按钮后单子不再列出，详情页仍能打开；付款恢复成功后回到列表（#1414）", async () => {
    const page = requesterPage!;
    const preset = PRESET_CATEGORIES.find((c) => c.id === "general-repair");
    if (!preset) {
      throw new Error("PRESET_CATEGORIES 里没有 general-repair");
    }
    const failedJob = async (title: string) => {
      const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
      const job = await repo.saveJobAwaitingPayment(
        {
          requesterId: "requester-1",
          title,
          description: { text: "Payment failed.", lang: "en" },
          price: 13_000,
          timeWindow: {
            start,
            end: new Date(start.getTime() + 2 * 60 * 60 * 1000),
          },
          status: "open",
          publishedAt: new Date(),
          category: snapshotOf(preset),
        },
        { price: 13_000, fee: 680 },
      );
      expect(await repo.settleJobPayment(job.id, "failed", [])).toBe(true);
      return job;
    };
    const hiddenTitle = "E2E 1414 hidden failed job";
    const visibleTitle = "E2E 1414 visible failed job";
    await failedJob(visibleTitle);
    const hidden = await failedJob(hiddenTitle);
    const rowOf = (title: string) =>
      page.getByRole("table").getByRole("row").filter({ hasText: title });

    // 详情页：支付失败单的隐藏卡在——提示、按钮、发布链接。
    await page.goto(`/requester/jobs/${hidden.id}`);
    const hideButton = page.getByRole("button", { name: "Hide from my jobs" });
    await expect(hideButton).toBeVisible();
    await expect(
      page.getByText(
        "Payment failed. This job is read-only — publish a new job to continue.",
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Publish a new job" }),
    ).toBeVisible();

    // 点隐藏 → 回到列表页，单子不在列表里。
    await hideButton.click();
    await page.waitForURL("**/requester/jobs");
    // 先断言未隐藏的那行在（页面已渲染），再断言隐藏的不在。
    await expect(rowOf(visibleTitle)).toHaveCount(1);
    await expect(rowOf(visibleTitle).getByRole("cell").nth(1)).toContainText(
      "Payment failed",
    );
    await expect(rowOf(hiddenTitle)).toHaveCount(0);
    await expect(
      page
        .locator('ul[class*="md:hidden"]')
        .locator("li", { hasText: hiddenTitle }),
    ).toHaveCount(0);

    // 再开详情页照常打开（只读不拦查看），按钮已不在。
    await page.goto(`/requester/jobs/${hidden.id}`);
    await expect(page.getByRole("heading", { name: hiddenTitle })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Hide from my jobs" }),
    ).toHaveCount(0);

    // 付款恢复成功（#1413 移交）：补写 Payment Intent 后确认成功，
    // 单子转回 open、重新出现在列表里。
    await repo.setJobPaymentIntent(hidden.id, "pi_e2e_1414");
    await marketplace().confirmJobPayment(hidden.id, "pi_e2e_1414");
    await page.goto("/requester/jobs");
    await expect(rowOf(hiddenTitle)).toHaveCount(1);
  });

  // #695 决定 Q1=A（#1411）：详情页的价格卡对支付失败、待付款的单取付款
  // 记录的金额，合计行写明还没扣款；不显示账本净额 NZ$0.00。两张单在
  // 测试进程里直写库（同上一条列表用例）：待付款的不结算，支付失败的
  // 结算成 failed。两张的金额不同，串页一看就对不上。
  test("详情页：支付失败 / 待付款的单价格卡取付款记录的金额，合计行标「未扣款」「待付款」（#695 Q1=A）", async () => {
    const page = requesterPage!;
    const preset = PRESET_CATEGORIES.find((c) => c.id === "general-repair");
    if (!preset) {
      throw new Error("PRESET_CATEGORIES 里没有 general-repair");
    }
    const saveAwaiting = (title: string, price: number, fee: number) => {
      const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
      return repo.saveJobAwaitingPayment(
        {
          requesterId: "requester-1",
          title,
          description: { text: "Awaiting payment.", lang: "en" },
          price,
          timeWindow: {
            start,
            end: new Date(start.getTime() + 2 * 60 * 60 * 1000),
          },
          status: "open",
          publishedAt: new Date(),
          category: snapshotOf(preset),
        },
        { price, fee },
      );
    };
    const failedTitle = "E2E failed payment detail job";
    const failedJob = await saveAwaiting(failedTitle, 80_000, 4_200);
    expect(await repo.settleJobPayment(failedJob.id, "failed", [])).toBe(
      true,
    );
    const pendingTitle = "E2E awaiting payment detail job";
    const pendingJob = await saveAwaiting(pendingTitle, 60_000, 3_150);

    // 价格卡 = Card 根节点（app/ui/card.tsx 的 bg-card）里有 Job 价格标签的
    // 那张。这两种状态没有改价 / 取消入口（确认块里会再出现一次 Job 价格
    // 的标签，见下面「详情页：Job price、Service Fee、Total due 三行分开」），
    // 所以标签只在价格卡里：先断言卡恰好一张，再在卡里按行断言。
    const priceCard = (jobPriceLabel: string) =>
      page
        .locator("main .bg-card")
        .filter({ has: page.getByText(jobPriceLabel, { exact: true }) });
    // 价格卡的一行：标签和金额同在一个 flex 行里（app/ui/price-breakdown.tsx）。
    const rowAmount = (card: Locator, label: string) =>
      card.getByText(label, { exact: true }).locator("..");
    /** 三行依次是 Job 价格、Service Fee、合计，另断言整页没有 NZ$0.00。 */
    const expectPriceRows = async (
      labels: readonly [string, string, string],
      amounts: readonly [string, string, string],
    ) => {
      const card = priceCard(labels[0]);
      await expect(card).toHaveCount(1);
      await expect(card).toBeVisible();
      for (const [index, label] of labels.entries()) {
        await expect(rowAmount(card, label)).toContainText(amounts[index]!);
      }
      await expect(page.getByText("NZ$0.00")).toHaveCount(0);
    };

    // 支付失败（en）：合计标签写明「未扣款」。
    await page.goto(`/requester/jobs/${failedJob.id}`);
    await expect(
      page.getByRole("heading", { name: failedTitle }),
    ).toBeVisible();
    await expectPriceRows(
      ["Job price", "Service Fee", "Total (not charged)"],
      ["NZ$800.00", "NZ$42.00", "NZ$842.00"],
    );

    // 支付失败（zh-CN）：金额相同，合计标签「合计（未扣款）」。
    await switchLang(page, "zh-CN", `/requester/jobs/${failedJob.id}`);
    await expect(
      page.getByRole("heading", { name: failedTitle }),
    ).toBeVisible();
    await expectPriceRows(
      ["工单价格", "平台服务费", "合计（未扣款）"],
      ["NZ$800.00", "NZ$42.00", "NZ$842.00"],
    );

    // 待付款（zh-CN）：合计标签「合计（待付款）」。详情页对待付款的单不
    // 重定向，照常渲染。
    await page.goto(`/requester/jobs/${pendingJob.id}`);
    await expect(
      page.getByRole("heading", { name: pendingTitle }),
    ).toBeVisible();
    await expectPriceRows(
      ["工单价格", "平台服务费", "合计（待付款）"],
      ["NZ$600.00", "NZ$31.50", "NZ$631.50"],
    );

    // 待付款（en）：合计标签「Total due (awaiting payment)」。看完停在英文，
    // 不把语言偏好漏给后面的步骤。
    await switchLang(page, "en", `/requester/jobs/${pendingJob.id}`);
    await expectPriceRows(
      ["Job price", "Service Fee", "Total due (awaiting payment)"],
      ["NZ$600.00", "NZ$31.50", "NZ$631.50"],
    );
  });

  // #506：zh-CN 的金额与时间窗口按新西兰格式显示——年月日、24 小时制
  // 补零、紧凑范围符，金额 NZ$ 前缀两位小数。夹具的时间窗口是相对时间，
  // 断言格式而非具体值。断言完切回英文，不把语言偏好漏给后面的步骤
  // （同 #505 的写法）。
  test("列表页：zh-CN 的时间窗口 24 小时制补零、金额 NZ$ 前缀（#506）", async () => {
    const page = requesterPage!;
    await switchLang(page, "zh-CN", "/requester/jobs");
    const row = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: "E2E main flow job" });
    // 列顺序：标题、状态、时间窗口、工单价格、平台服务费。夹具按当前
    // 时刻起算，NZ 晚间跑会跨日（终点再带一次日期），正则两种都放行。
    await expect(row.getByRole("cell").nth(2)).toHaveText(
      /^\d{4}年\d{1,2}月\d{1,2}日 \d{2}:\d{2}–(\d{4}年\d{1,2}月\d{1,2}日 )?\d{2}:\d{2}$/,
    );
    await expect(row.getByRole("cell").nth(3)).toHaveText("NZ$120.00");

    // 切回英文：en 仍是 12 小时制 am/pm、半角逗号与空格范围符。
    await switchLang(page, "en", "/requester/jobs");
    await expect(
      page
        .getByRole("table")
        .getByRole("row")
        .filter({ hasText: "E2E main flow job" })
        .getByRole("cell")
        .nth(2),
    ).toHaveText(
      /^\d{1,2} [A-Z][a-z]{2} \d{4}, \d{1,2}:\d{2} [ap]m – (\d{1,2} [A-Z][a-z]{2} \d{4}, )?\d{1,2}:\d{2} [ap]m$/,
    );
  });

  test("详情页：Job price、Service Fee、Total due 三行分开", async () => {
    const page = requesterPage!;
    await page.goto(`/requester/jobs/${jobId}`);
    await expect(
      page.getByRole("heading", { name: "E2E main flow job" }),
    ).toBeVisible();
    // Job price / Service Fee 的金额在改价/取消卡里还各出现一次（关闭的
    // 原生 <dialog> 也一直在 DOM 里，#394）：限定在价格明细的行内断言，
    // 行标签在 DOM 里先于确认框，用 .first() 取明细那行。
    await expect(
      page.getByText("Job price", { exact: true }).first().locator(".."),
    ).toContainText("NZ$120.00");
    await expect(
      page.getByText("Service Fee", { exact: true }).first().locator(".."),
    ).toContainText("NZ$6.30");
    // 价格明细行没有 role：从「Total due」文案向上找一行，断言同行金额。
    await expect(page.getByText("Total due").locator("..")).toContainText(
      "NZ$126.30",
    );
  });

  // Grab 前的改价与取消（#394）：另建一张独立的 Job，改价 + 取消都会
  // 终结这张单，不能动主链路那张。e2e 跑生产构建、支付网关不可用，
  // 加价入口按门禁直接禁用（生产里加价走不到，Browser check 用开发
  // 服务补截图）。
  test("详情页：open 时改价与取消（#394）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E reprice job");
    await page.goto(`/requester/jobs/${job.id}`);
    await expect(
      page.getByRole("heading", { name: "E2E reprice job" }),
    ).toBeVisible();
    // open 的单才显示「改价或取消」卡：改价表单与取消入口都在。
    await expect(
      page.getByRole("heading", { name: "Change price or cancel" }),
    ).toBeVisible();
    await expect(page.getByLabel("New job price")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Cancel job" }),
    ).toBeVisible();

    // 加价（高于原价 NZ$120）：网关不可用，提示加价未开放且提交禁用。
    await page.getByLabel("New job price").fill("150");
    await expect(
      page.getByText("the price can't be increased"),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Update price" })).toBeDisabled();

    // 降价到 NZ$110：提交后 Job price / Service Fee / Total due 都按新价
    // 更新（fee = 5% + $0.30 = NZ$5.80）。「Job price」「Service Fee」在
    // 取消确认框里也各出现一行，用 .first() 取价格明细里的那行。
    await page.getByLabel("New job price").fill("110");
    await page.getByRole("button", { name: "Update price" }).click();
    await expect(
      page.getByText("Job price", { exact: true }).first().locator(".."),
    ).toContainText("NZ$110.00");
    await expect(
      page.getByText("Service Fee", { exact: true }).first().locator(".."),
    ).toContainText("NZ$5.80");
    await expect(page.getByText("Total due").locator("..")).toContainText(
      "NZ$115.80",
    );

    // 取消：先出二次确认框（正文写明退款两行金额），确认后徽章变
    // Cancelled、退款金额显示出来、入口整块消失。
    await page.getByRole("button", { name: "Cancel job" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText("Cancelling will refund what you paid for this job:"),
    ).toBeVisible();
    await expect(dialog).toContainText("NZ$110.00");
    await expect(dialog).toContainText("NZ$5.80");
    await dialog.getByRole("button", { name: "Cancel job" }).click();
    // 等提交回合完成（退款卡只在 loader 重读到 cancelled 后出现），
    // 再断言徽章；这里过早 goto 会打断还没发出的提交 POST。网关退款要等
    // 调度推进派发，刚取消时显示「Refund processing」、不显示
    // 「Refunded」（#1875）。
    await expect(
      page.getByText("Refund processing", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Refunded", { exact: true })).toHaveCount(0);
    await expectJobStatus(page, job.id, "Cancelled");
    const refundCard = page
      .getByText("Refund processing", { exact: true })
      .locator("..");
    await expect(refundCard).toContainText("NZ$110.00");
    await expect(refundCard).toContainText("NZ$5.80");
    // 发布时金额卡（#695 拆 4d-4，#1412）：降过价的单照旧显示发布那一刻
    // 的 NZ$120.00 / NZ$6.30（付款记录的金额），退款区另列降价后的金额。
    // 按 h2 定位到这张卡、先断言唯一，再断言两行与卡内没有合计。
    const publishHeading = page.getByRole("heading", {
      name: "Amount at publish",
      exact: true,
    });
    await expect(publishHeading).toHaveCount(1);
    const publishCard = publishHeading.locator("..");
    await expect(
      publishCard.getByText("Job price", { exact: true }).locator(".."),
    ).toContainText("NZ$120.00");
    await expect(
      publishCard.getByText("Service Fee", { exact: true }).locator(".."),
    ).toContainText("NZ$6.30");
    await expect(publishCard.getByText("Total due")).toHaveCount(0);
    // 已取消的单一律不渲染 PriceBreakdown（#894，#783 的决定）：
    // 没有「Total due」合计（取消后服务费取账本净额会是 0，对不上）。
    await expect(page.getByText("Total due")).toHaveCount(0);
    await expect(page.getByLabel("New job price")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Cancel job" }),
    ).toHaveCount(0);

    // #1872：My jobs 列表这一行两格与详情页退款卡两行同口径——
    // 降过价的单显示取消时的价 NZ$110.00 与最后一条退款分录 NZ$5.80，
    // Service Fee 不是账本净额 NZ$0.00。
    await page.goto("/requester/jobs");
    const listRow = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: "E2E reprice job" });
    await expect(listRow.getByRole("cell").nth(1)).toContainText("Cancelled");
    await expect(listRow.getByRole("cell").nth(3)).toContainText("NZ$110.00");
    await expect(listRow.getByRole("cell").nth(4)).toContainText("NZ$5.80");
  });

  // 退款差额按终态显示（#2335 Browser check）：差额记录是终止状态，不会
  // 自动补退，Requester 详情页单独成「Refund shortfall」卡，写已退与差额
  // 两个金额，不再算进「Refund processing」。夹具发一张单、Grab 前取消
  //（账本两条退款分录），直写网关结果：平台服务费全额退出（gateway_refunds），
  // 工单价格只退 NZ$80.00、差额 NZ$40.00（gateway_refunds +
  // gateway_refund_shortfalls，同派发封顶的写法）。先 zh-CN 再 English，
  // 结束时切回 English 不影响后面的用例。
  test("详情页：退款差额按终态显示「已退 X，差额 Y 不会自动退回」，不算处理中（#2335）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E refund shortfall job");
    await cancelE2eJob("requester-1", job.id);
    const entries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id,
    );
    const priceEntry = entries.find(
      (entry) => entry.memo === "Refund Secured Amount",
    );
    const feeEntry = entries.find((entry) => entry.memo === "Refund Service Fee");
    if (priceEntry === undefined || feeEntry === undefined) {
      throw new Error("取消后账本里缺工单价格 / 平台服务费的退款分录");
    }
    const paymentIntentId =
      (await repo.getJobPayment(job.id))?.paymentIntentId ?? "pi_e2e_2335";
    await repo.recordGatewayRefund({
      ledgerEntryId: feeEntry.id,
      jobId: job.id,
      paymentIntentId,
      amount: assertCents(feeEntry.amount),
      reference: "re_e2e_2335_fee",
    });
    await repo.recordGatewayRefund({
      ledgerEntryId: priceEntry.id,
      jobId: job.id,
      paymentIntentId,
      amount: assertCents(8000),
      reference: "re_e2e_2335_price",
    });
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: priceEntry.id,
      jobId: job.id,
      paymentIntentId,
      entryAmount: assertCents(priceEntry.amount),
      refundedAmount: assertCents(8000),
      shortfall: assertCents(priceEntry.amount - 8000),
    });

    const detailPath = `/requester/jobs/${job.id}`;
    await page.goto(detailPath);
    if (page.url().includes("/login")) {
      await login(page, REQUESTER_PHONE, detailPath);
    }
    try {
      await switchLang(page, "zh-CN", detailPath);
      const zhHeading = page.getByRole("heading", {
        name: "退款差额",
        exact: true,
      });
      await expect(zhHeading).toHaveCount(1);
      const zhCard = zhHeading.locator("..");
      await expect(zhCard).toContainText("工单价格");
      await expect(zhCard).toContainText(
        "已退 NZ$80.00，差额 NZ$40.00 不会自动退回。",
      );
      await expect(page.getByText("退款处理中", { exact: true })).toHaveCount(0);
      // 平台服务费全额退出，进「已退款」卡。
      const zhRefunded = page.getByRole("heading", {
        name: "已退款",
        exact: true,
      });
      await expect(zhRefunded).toHaveCount(1);
      await expect(zhRefunded.locator("..")).toContainText("NZ$6.30");
      await expect(zhRefunded.locator("..")).not.toContainText("工单价格");

      await switchLang(page, "en", detailPath);
      const enHeading = page.getByRole("heading", {
        name: "Refund shortfall",
        exact: true,
      });
      await expect(enHeading).toHaveCount(1);
      const enCard = enHeading.locator("..");
      await expect(enCard).toContainText("Job price");
      await expect(enCard).toContainText(
        "Refunded NZ$80.00; NZ$40.00 will not be refunded automatically.",
      );
      await expect(
        page.getByText("Refund processing", { exact: true }),
      ).toHaveCount(0);
      const enRefunded = page.getByRole("heading", {
        name: "Refunded",
        exact: true,
      });
      await expect(enRefunded).toHaveCount(1);
      await expect(enRefunded.locator("..")).toContainText("Service Fee");
      await expect(enRefunded.locator("..")).not.toContainText("Job price");
    } finally {
      await switchLang(page, "en", detailPath);
    }
  });

  // Price Change 的 Top-up 到账（#2039，#1987 拆 3/5，ADR 0018）：e2e 跑
  // 生产构建、不连 Stripe，从 UI 走不到补付；夹具直写库造 pending 的
  // Top-up 并补写 intent（同 marketplace.test.ts 的造法，不经
  // changeJobPrice——它目前还是加价立即生效），再用和服务进程同一个
  // STRIPE_WEBHOOK_SECRET（e2e/run.ts 显式给的 whsec_e2e）签名，从浏览器
  // 上下文 POST 到真实的 webhook 路由。
  test("Top-up 到账 webhook：带 topUpId 的 succeeded 改价记两笔、重放不重复记账，failed / canceled 什么都不动（#2039）", async () => {
    const page = requesterPage!;
    const postIntentEvent = (
      type: string,
      intentId: string,
      metadata: Record<string, string>,
      eventId: string,
    ) =>
      postStripeWebhookEvent(page.request, {
        id: eventId,
        type,
        object: {
          id: intentId,
          object: "payment_intent",
          amount: 3150,
          currency: "nzd",
          customer: null,
          metadata,
        },
      });
    const ledgerOf = async (jobId: string) =>
      (await repo.listLedgerEntries())
        .filter((entry) => entry.jobId === jobId)
        .map((entry) => `${entry.memo}:${entry.amount}`);

    // 到账前：NZ$120 的单（fee NZ$6.30），pending Top-up 加价到 NZ$150
    //（差额 NZ$30、Service Fee NZ$1.50）。
    const job = await publishE2eJob("requester-1", "E2E top-up job");
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    const intentId = `pi_e2etopup${Date.now()}`;
    await repo.setTopUpPaymentIntent(topUp.id, intentId);
    const ledgerBefore = await ledgerOf(job.id);
    await page.goto(`/requester/jobs/${job.id}`);
    await expect(
      page.getByText("Job price", { exact: true }).first().locator(".."),
    ).toContainText("NZ$120.00");

    // succeeded（带 topUpId）：200；Job 改成 NZ$150、账本多 Secured
    // Amount NZ$30 与 Service Fee NZ$1.50 两笔、Top-up 转 applied。
    const metadata = { jobId: job.id, topUpId: topUp.id };
    expect(
      await postIntentEvent(
        "payment_intent.succeeded",
        intentId,
        metadata,
        "evt_e2e_topup_succeeded",
      ),
    ).toBe(200);
    expect(await ledgerOf(job.id)).toEqual([
      ...ledgerBefore,
      "Secured Amount:3000",
      "Service Fee:150",
    ]);
    expect((await repo.getTopUp(topUp.id))?.status).toBe("applied");
    expect((await repo.getJob(job.id))?.price).toBe(15000);

    // 同一事件重放两次：两次都 200，账本仍只多那两笔。
    for (let i = 0; i < 2; i++) {
      expect(
        await postIntentEvent(
          "payment_intent.succeeded",
          intentId,
          metadata,
          "evt_e2e_topup_succeeded",
        ),
      ).toBe(200);
    }
    expect(await ledgerOf(job.id)).toEqual([
      ...ledgerBefore,
      "Secured Amount:3000",
      "Service Fee:150",
    ]);

    // Requester 详情页按新价显示：NZ$150.00，Service Fee 6.30 + 1.50。
    await page.goto(`/requester/jobs/${job.id}`);
    await expect(
      page.getByText("Job price", { exact: true }).first().locator(".."),
    ).toContainText("NZ$150.00");
    await expect(
      page.getByText("Service Fee", { exact: true }).first().locator(".."),
    ).toContainText("NZ$7.80");
    await expect(page.getByText("Total due").locator("..")).toContainText(
      "NZ$157.80",
    );

    // 第二笔 pending Top-up 的 failed / canceled（带 topUpId）：都 200，
    // 不走 failJobPayment——Job 仍 open、价格不变，付款记录、账本、
    // Top-up 都不变。
    const second = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(17000),
      amount: assertCents(2000),
      fee: assertCents(100),
    });
    const secondIntent = `pi_e2etopupfail${Date.now()}`;
    await repo.setTopUpPaymentIntent(second.id, secondIntent);
    const paymentBefore = await repo.getJobPayment(job.id);
    const ledgerAfterApply = await ledgerOf(job.id);
    for (const type of [
      "payment_intent.payment_failed",
      "payment_intent.canceled",
    ]) {
      expect(
        await postIntentEvent(
          type,
          secondIntent,
          { jobId: job.id, topUpId: second.id },
          `evt_e2e_topup_${type}`,
        ),
      ).toBe(200);
    }
    const jobAfter = await repo.getJob(job.id);
    expect(jobAfter?.status).toBe("open");
    expect(jobAfter?.price).toBe(15000);
    expect(await repo.getJobPayment(job.id)).toEqual(paymentBefore);
    expect(await ledgerOf(job.id)).toEqual(ledgerAfterApply);
    expect((await repo.getTopUp(second.id))?.status).toBe("pending");

    // 收尾：取消这张单，不让它留在 Worker 的可抢列表里影响后面的用例。
    await cancelE2eJob("requester-1", job.id);
  });

  // Stripe 退款事件（#2130，#1996 拆 5/6）：同上一条，用服务进程的
  // STRIPE_WEBHOOK_SECRET 签名，从浏览器上下文 POST 到真实的 webhook 路由。
  // 网关外（不带 ledgerEntryId）的 refund.created 计入已退金额，之后取消
  // 这张单、测试进程推进一次派发：桩只收到扣掉网关外退款后的余额。平台
  // 退款收到 refund.failed 后落 failed，再推进也不重发。不可信的事件体
  // 一律 200 且不写库。告警行（opsAlert）在服务进程的 stderr 里，由路由
  // 单测 app/routes/payments.stripe.webhook.test.ts 断言。
  test("Stripe 退款 webhook：网关外退款计入、派发按余额封顶，refund.failed 落 failed 不重发，不可信事件体不写库（#2130）", async () => {
    const page = requesterPage!;
    let eventSeq = 0;
    const postRefundEvent = (type: string, refund: unknown) => {
      eventSeq += 1;
      return postStripeWebhookEvent(page.request, {
        id: `evt_e2e_refund_${eventSeq}`,
        type,
        created: Math.floor(Date.now() / 1000),
        object: refund,
      });
    };
    const eventOf = async (refundId: string) =>
      (await repo.listGatewayRefundEvents()).find(
        (event) => event.refundId === refundId,
      );
    const stubRefundsFor = async (paymentIntent: string) =>
      (await stubRefundRequests()).filter(
        (refund) => refund.paymentIntent === paymentIntent,
      );

    const job = await publishE2eJob("requester-1", "E2E gateway refund event job");
    const payment = await repo.getJobPayment(job.id);
    const intentId = payment?.paymentIntentId;
    if (payment === undefined || intentId === undefined) {
      throw new Error("publishE2eJob 之后没有这张单的 PaymentIntent");
    }
    const paidTotal = payment.price + payment.fee;

    // 网关外退款 NZ$50：200，记成 external / succeeded。
    const externalId = `re_e2eext${Date.now()}`;
    expect(
      await postRefundEvent("refund.created", {
        id: externalId,
        object: "refund",
        payment_intent: intentId,
        amount: 5000,
        status: "succeeded",
        metadata: {},
      }),
    ).toBe(200);
    expect(await eventOf(externalId)).toMatchObject({
      paymentIntentId: intentId,
      amount: 5000,
      origin: "external",
      status: "succeeded",
    });

    // 取消后推进一次：桩上这张单的退款合计 = 已付 − 网关外的 NZ$50，
    // 都带分录 id；再推一次不再发。
    await cancelE2eJob("requester-1", job.id);
    expect(await stubRefundsFor(intentId)).toEqual([]);
    await advanceRefunds();
    const dispatched = await stubRefundsFor(intentId);
    expect(dispatched.length).toBeGreaterThan(0);
    expect(dispatched.reduce((sum, refund) => sum + refund.amount, 0)).toBe(
      paidTotal - 5000,
    );
    expect(dispatched.every((refund) => refund.ledgerEntryId !== null)).toBe(
      true,
    );
    await advanceRefunds();
    expect(await stubRefundsFor(intentId)).toEqual(dispatched);

    // 平台发出的第一笔退款在网关上失败：refund.failed 200、落 failed /
    // platform；同一事件重放仍 200；再推进也不给这条分录重发。
    const platformRecord = (await repo.listGatewayRefunds()).find(
      (record) =>
        record.jobId === job.id &&
        record.ledgerEntryId === dispatched[0]!.ledgerEntryId,
    );
    if (platformRecord === undefined) {
      throw new Error("推进后 gateway_refunds 里没有第一笔退款的记录");
    }
    const failedRefund = {
      id: platformRecord.reference,
      object: "refund",
      payment_intent: intentId,
      amount: platformRecord.amount,
      status: "failed",
      metadata: { ledgerEntryId: platformRecord.ledgerEntryId },
    };
    for (let i = 0; i < 2; i++) {
      expect(await postRefundEvent("refund.failed", failedRefund)).toBe(200);
    }
    expect(await eventOf(platformRecord.reference)).toMatchObject({
      origin: "platform",
      status: "failed",
    });
    await advanceRefunds();
    expect(await stubRefundsFor(intentId)).toEqual(dispatched);

    // 不可信的事件体：退款号不是 re_ 开头、payment_intent 是对象、金额
    // 不是正整数、status 不在白名单、退款号带换行——都 200，不写库。
    const badIds = [
      "e2ebadprefix",
      "re_e2ebadintent",
      "re_e2ebadamount",
      "re_e2ebadstatus",
      "re_e2ebad\nline",
    ];
    const badBodies = [
      { id: badIds[0], payment_intent: intentId, amount: 100, status: "succeeded" },
      { id: badIds[1], payment_intent: { id: intentId }, amount: 100, status: "succeeded" },
      { id: badIds[2], payment_intent: intentId, amount: -100, status: "succeeded" },
      { id: badIds[3], payment_intent: intentId, amount: 100, status: "refunded" },
      { id: badIds[4], payment_intent: intentId, amount: 100, status: "failed" },
    ];
    for (const body of badBodies) {
      expect(await postRefundEvent("refund.created", body)).toBe(200);
    }
    const stored = (await repo.listGatewayRefundEvents()).map(
      (event) => event.refundId,
    );
    for (const id of badIds) {
      expect(stored).not.toContain(id);
    }
  });

  // 付款页 ?topUp= 补付分支（#2123，#1988 拆 1/3，ADR 0018 / 0004 / 0007）：
  // UI 加价走不到 pending Top-up（生产构建不连 Stripe，详情页加价被网关
  // 开关拦下），夹具直写库造 pending Top-up 并补写 intent（同上一条
  // #2039）。e2e 没放行收款，付款控件不渲染、显示「暂时无法付款」，但
  // 差额与 Service Fee 差额两行照常显示。之后几种挡不住的情况——不属于
  // 这张单、重复键、恶意值、Job 已不是 open——页面与 .data
  // 请求都 404。
  test("付款页 ?topUp=：pending Top-up 分开显示差额与 Service Fee，不可信的 topUp 一律 404（#2123）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E top-up pay job");
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    await repo.setTopUpPaymentIntent(topUp.id, `pi_e2etopuppay${Date.now()}`);
    const otherJob = await publishE2eJob("requester-1", "E2E top-up pay other job");
    const payPath = (jobId: string, query: string) =>
      `/requester/jobs/${jobId}/pay?${query}`;
    const expect404 = async (p: Page, jobId: string, query: string) => {
      const response = await p.goto(payPath(jobId, query));
      expect(response?.status(), query).toBe(404);
      await expect(
        p.getByRole("heading", { name: "Page not found" }),
      ).toBeVisible();
      const dataResponse = await p.request.get(
        `/requester/jobs/${jobId}/pay.data?${query}`,
        { maxRedirects: 0 },
      );
      expect(dataResponse.status(), `.data ${query}`).toBe(404);
    };

    // pending、属于这张 open 单、本人：标题「Pay the top-up」，差额
    // NZ$30.00 与 Service Fee 差额 NZ$1.50 各一行，没有首次付款的合计行。
    const ok = await page.goto(payPath(job.id, `topUp=${topUp.id}`));
    expect(ok?.status()).toBe(200);
    await expect(
      page.getByRole("heading", { name: "Pay the top-up" }),
    ).toBeVisible();
    await expect(page).toHaveTitle("Pay the top-up · Worko");
    await expect(
      page.getByText("Top-up amount", { exact: true }).locator(".."),
    ).toContainText("NZ$30.00");
    await expect(
      page
        .getByText("Service Fee for the top-up", { exact: true })
        .locator(".."),
    ).toContainText("NZ$1.50");
    await expect(page.getByText("Total due")).toHaveCount(0);
    const okData = await page.request.get(
      `/requester/jobs/${job.id}/pay.data?topUp=${topUp.id}`,
    );
    expect(okData.status()).toBe(200);

    // 不属于这张单、重复键、各类恶意值：都 404。
    await expect404(page, otherJob.id, `topUp=${topUp.id}`);
    for (const query of [
      `topUp=${topUp.id}&topUp=${topUp.id}`,
      "topUp=",
      "topUp=%20%20",
      `topUp=${"a".repeat(2000)}`,
      "topUp=%2F%2Fevil.example",
      "topUp=%5Cevil",
      "topUp=javascript%3Aalert(1)%40evil",
      "topUp=%EF%BC%8Fevil",
      "topUp=%00%0A",
      "topUp=null",
      "topUp=undefined",
    ]) {
      await expect404(page, job.id, query);
    }

    // Job 已不是 open（取消后）：同一笔 Top-up 也 404。
    await cancelE2eJob("requester-1", job.id);
    await expect404(page, job.id, `topUp=${topUp.id}`);
    await cancelE2eJob("requester-1", otherJob.id);
  });

  // 付款页核对补付还能不能付（#2125，#1988 拆 3/3）：加价 → 补付期间
  // 降价后，现价 + 差额 ≠ newPrice，付完会被 confirmTopUp 全额退回，付款页
  // 不下发付款要素、提示放弃后重新加价。降价走真实 changeJobPrice（不调
  // 网关），pending Top-up 仍直写库造（同上一条 #2123）。PI canceled / 金额
  // 对不上要网关返回真实 PI，e2e 不连 Stripe，由
  // app/routes/requester.jobs.$jobId.pay.test.ts 的 #2125 用例覆盖。
  test("付款页 ?topUp=：加价后补付期间降价，提示这笔补付已不能付款、不发起付款（#2125）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E stale top-up job");
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    await repo.setTopUpPaymentIntent(topUp.id, `pi_e2etopupstale${Date.now()}`);
    const payPath = `/requester/jobs/${job.id}/pay?topUp=${topUp.id}`;
    const staleTitle = page.getByText("This top-up can no longer be paid");

    // 降价前对得上：不出现「已不能付款」，只是 e2e 没放行收款。
    await page.goto(payPath);
    await expect(
      page.getByRole("heading", { name: "Pay the top-up" }),
    ).toBeVisible();
    await expect(
      page.getByText("Online payment is temporarily unavailable"),
    ).toBeVisible();
    await expect(staleTitle).toHaveCount(0);

    // 补付期间降价到 NZ$110：Top-up 仍 pending，110 + 30 ≠ 150。
    await changeE2eJobPrice("requester-1", job.id, 11000);
    expect((await repo.getTopUp(topUp.id))?.status).toBe("pending");

    // 付款页：差额两行照常，唯一一条提示让 Requester 放弃后重新加价；没有
    // 「暂时无法付款」「测试支付」、没有 Pay now 按钮。
    await page.goto(payPath);
    await expect(staleTitle).toBeVisible();
    await expect(
      page.getByText("Cancel this top-up, then change the price again."),
    ).toBeVisible();
    await expect(
      page.getByText("Top-up amount", { exact: true }).locator(".."),
    ).toContainText("NZ$30.00");
    await expect(
      page.getByText("Online payment is temporarily unavailable"),
    ).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Pay now" })).toHaveCount(0);
    const staleData = await page.request.get(
      `/requester/jobs/${job.id}/pay.data?topUp=${topUp.id}`,
    );
    expect(staleData.status()).toBe(200);
    expect(await staleData.text()).toContain('topUpStale",true');
    await fullPageScreenshot(
      page,
      "test-results/requester-pay-top-up-stale.png",
    );

    await cancelE2eJob("requester-1", job.id);
  });

  // 付款页 ?topUp= 的付款权限（#2352，#2172 拆 2/4，ADR 0010）：本场自建
  // Organization（requester-1 唯一 admin + 一个普通 Member）。Price
  // Change 补付 $120 → $150，新总额 = 150 + general-repair 的 5% + $0.30
  // = NZ$157.80（15780 分）：没被授予额度、额度 15779 的 Member 页面与
  // .data 都 404（和其他门禁同一个 404）；额度 15780 的 Member、admin
  // 200。补付期间降过价（stale）时，admin 看到「已不能付款」，无额度
  // Member 仍是 404，不能从 stale 提示探出补付存在。Variation 补付不加
  // 额度门禁，无额度 Member 也能打开。网关 0 次调用（e2e 进程外的服务端
  // 网关看不到）由 app/routes/requester.jobs.$jobId.pay.test.ts 覆盖。
  test("付款页 ?topUp=：无额度或额度不够的 Member 打开 Price Change 补付 404，额度足够与 admin 200，Variation 任何 Member 可开（#2352）", async ({
    browser,
  }) => {
    const memberPhone = "+64210002352";
    await repo.createUser({
      phone: memberPhone,
      role: "requester",
      displayName: "E2E Top-up Member",
    });
    const member = (await repo.getUserByPhone(memberPhone))!;
    const organization = await seedE2eOrganization("E2E Top-up Permission Ltd");
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    const setLimit = (limit: number | null) =>
      repo.setOrganizationMemberPaymentLimit(
        organization.id,
        member.id,
        limit === null ? null : assertCents(limit),
      );

    const job = await publishE2eJob(organization.id, "E2E org top-up job");
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    await repo.setTopUpPaymentIntent(topUp.id, `pi_e2etopupperm${Date.now()}`);
    const variationJob = await publishE2eJob(
      organization.id,
      "E2E org variation top-up job",
    );
    // 专门的 Worker 来 Grab：用例结束时取消这张单，不能在 worker-1 的
    // 「我的工单」里留下取消的 Assignment（后面 #300 断言「已完成」为空）。
    const grabber = await repo.createUser({
      phone: "+64210023521",
      role: "worker",
    });
    const assignment = await grab(grabber.id, variationJob.id);
    const variationTopUp = await repo.savePendingTopUp({
      jobId: variationJob.id,
      kind: "variation",
      assignmentId: assignment.id,
      variationIndex: 0,
      amount: assertCents(2000),
      fee: assertCents(100),
    });
    await repo.setTopUpPaymentIntent(
      variationTopUp.id,
      `pi_e2etopuppermvar${Date.now()}`,
    );

    const priceChangeQuery = `topUp=${topUp.id}`;
    const expectStatus = async (
      p: Page,
      jobId: string,
      query: string,
      status: 200 | 404,
    ) => {
      const response = await p.goto(`/requester/jobs/${jobId}/pay?${query}`);
      expect(response?.status(), query).toBe(status);
      await expect(
        p.getByRole("heading", {
          name: status === 404 ? "Page not found" : "Pay the top-up",
        }),
      ).toBeVisible();
      const dataResponse = await p.request.get(
        `/requester/jobs/${jobId}/pay.data?${query}`,
        { maxRedirects: 0 },
      );
      expect(dataResponse.status(), `.data ${query}`).toBe(status);
    };

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const memberPage = await context.newPage();
    try {
      await login(memberPage, memberPhone, "/requester/jobs");

      // 没被授予额度：Price Change 404；Variation 200，差额两行照常。
      await setLimit(null);
      await expectStatus(memberPage, job.id, priceChangeQuery, 404);
      await expectStatus(
        memberPage,
        variationJob.id,
        `topUp=${variationTopUp.id}`,
        200,
      );
      await expect(
        memberPage.getByText("Top-up amount", { exact: true }).locator(".."),
      ).toContainText("NZ$20.00");

      // 额度差 1 分（15779）：404；恰好等于新总额（15780）：200。
      await setLimit(15779);
      await expectStatus(memberPage, job.id, priceChangeQuery, 404);
      await setLimit(15780);
      await expectStatus(memberPage, job.id, priceChangeQuery, 200);
      await expect(
        memberPage.getByText("Top-up amount", { exact: true }).locator(".."),
      ).toContainText("NZ$30.00");

      // admin（requester-1）不限额：200。
      await expectStatus(requesterPage!, job.id, priceChangeQuery, 200);

      // 补付期间降价到 NZ$110（stale）：admin 看到「已不能付款」；无额度
      // Member 仍是 404。
      await changeE2eJobPrice(organization.id, job.id, 11000);
      expect((await repo.getTopUp(topUp.id))?.status).toBe("pending");
      await expectStatus(requesterPage!, job.id, priceChangeQuery, 200);
      await expect(
        requesterPage!.getByText("This top-up can no longer be paid"),
      ).toBeVisible();
      await setLimit(null);
      await expectStatus(memberPage, job.id, priceChangeQuery, 404);
    } finally {
      await context.close();
    }

    // Organization 单的 requesterId 是组织 id（Core 命令按它校验归属）。
    await cancelE2eJob(organization.id, job.id);
    await cancelE2eJob(organization.id, variationJob.id);
  });

  // 详情页待补付（#2124，#1988 拆 2/3，ADR 0018）：UI 加价走不到 pending
  // Top-up（生产构建不连 Stripe，加价被网关开关拦下，见上一条 #2123），
  // 夹具直写库造 pending Top-up 并补写 intent。pending 时价格明细仍是旧
  // 价，下方「Top-up pending」徽章 + 新价格 + 去付款页的链接；到账
  // （confirmTopUp，与 webhook 同一命令）后只剩新价格；Job 被 Grab 后
  // 即使库里还留着 pending 也不显示。否定断言前先断言价格元素唯一。
  test("详情页待补付：pending 显示旧价、徽章、新价格与付款链接，到账后只显示新价格，被 Grab 后不显示（#2124）", async () => {
    const page = requesterPage!;
    // 取消确认框（关着）里也有一行 Job price，只数可见的那一个。
    const jobPrice = () =>
      page
        .getByText("Job price", { exact: true })
        .filter({ visible: true })
        .locator("..");

    // pending：旧价 NZ$120.00 仍在明细里，徽章旁是新价格 NZ$150.00，
    // 链接指向这笔 Top-up 的付款页，点进去是补付分支。
    const job = await publishE2eJob("requester-1", "E2E top-up detail job");
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    const intentId = `pi_e2etopupdetail${Date.now()}`;
    await repo.setTopUpPaymentIntent(topUp.id, intentId);
    await page.goto(`/requester/jobs/${job.id}`);
    await expect(jobPrice()).toHaveCount(1);
    await expect(jobPrice()).toContainText("NZ$120.00");
    const badge = page.getByText("Top-up pending", { exact: true });
    await expect(badge).toBeVisible();
    await expect(badge.locator("..")).toContainText("NZ$150.00");
    const payLink = page.getByRole("link", { name: "Pay the top-up" });
    await expect(payLink).toHaveAttribute(
      "href",
      `/requester/jobs/${job.id}/pay?topUp=${topUp.id}`,
    );
    await payLink.click();
    await expect(page).toHaveURL(
      new RegExp(`/requester/jobs/${job.id}/pay\\?topUp=${topUp.id}$`),
    );
    await expect(
      page.getByRole("heading", { name: "Pay the top-up" }),
    ).toBeVisible();

    // 到账：Job 改成 NZ$150.00，徽章与付款链接都不在。
    await marketplace().confirmTopUp(topUp.id, intentId);
    await page.goto(`/requester/jobs/${job.id}`);
    await expect(jobPrice()).toHaveCount(1);
    await expect(jobPrice()).toContainText("NZ$150.00");
    await expect(page.getByText("Top-up pending", { exact: true })).toHaveCount(
      0,
    );
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(0);

    // Job 不是 open：另一张单留着 pending Top-up 后被 Grab，详情页不显示
    // 待补付与付款链接。
    const grabbedJob = await publishE2eJob(
      "requester-1",
      "E2E top-up grabbed job",
    );
    await repo.savePendingTopUp({
      jobId: grabbedJob.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    const grabber = await repo.createUser({
      phone: "+64210000084",
      role: "worker",
    });
    await grab(grabber.id, grabbedJob.id);
    await page.goto(`/requester/jobs/${grabbedJob.id}`);
    await expect(
      page
        .getByRole("heading", { level: 1 })
        .getByText("Worker assigned", { exact: true }),
    ).toBeVisible();
    await expect(jobPrice()).toHaveCount(1);
    await expect(jobPrice()).toContainText("NZ$120.00");
    await expect(page.getByText("Top-up pending", { exact: true })).toHaveCount(
      0,
    );
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(0);
  });

  // 放弃补付（#2294，#1990 拆 2/5，ADR 0018）：夹具直写库造 pending
  // Top-up（同 #2124，UI 加价走不到）。不补写 intent：放弃时没有 PI 就
  // 不调网关、直接作废，e2e 的 Stripe 桩没有取消 PI 的路由。第一张单：
  // 「放弃补付」→ 确认框 → 确认，回详情页，徽章与付款链接都消失、价格
  // 仍是旧价、库里转 void。第二张单：加价后补付期间降价（110 + 30 ≠
  // 150），详情页不给付款链接，只有失效说明与「放弃补付」，zh-CN 同步。
  // 否定断言前先断言「放弃补付」按钮唯一。
  test("详情页放弃补付：确认后回详情页、待补付消失价格不变；补付期间降过价只给失效说明与放弃按钮，中英两套（#2294）", async () => {
    const page = requesterPage!;
    const jobPrice = () =>
      page
        .getByText("Job price", { exact: true })
        .filter({ visible: true })
        .locator("..");

    const job = await publishE2eJob("requester-1", "E2E abandon top-up job");
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    await page.goto(`/requester/jobs/${job.id}`);
    const abandon = page.getByRole("button", { name: "Abandon top-up" });
    await expect(abandon).toHaveCount(1);
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toBeVisible();
    await expect(jobPrice()).toContainText("NZ$120.00");
    await abandon.click();
    const dialog = page.getByRole("dialog");
    await expect(
      dialog.getByRole("heading", { name: "Abandon this top-up?" }),
    ).toBeVisible();
    await expect(
      dialog.getByText(
        "This cancels the pending payment. The job stays at its current price.",
      ),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Abandon top-up" }).click();
    await expect(page.getByText("Top-up pending", { exact: true })).toHaveCount(
      0,
    );
    await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Abandon top-up" }),
    ).toHaveCount(0);
    await expect(jobPrice()).toHaveCount(1);
    await expect(jobPrice()).toContainText("NZ$120.00");
    expect((await repo.getTopUp(topUp.id))?.status).toBe("void");
    expect((await repo.getJob(job.id))?.price).toBe(12000);

    // 失效的待补付：加价到 NZ$150 后降价到 NZ$110。
    const staleJob = await publishE2eJob(
      "requester-1",
      "E2E stale abandon top-up job",
    );
    const staleTopUp = await repo.savePendingTopUp({
      jobId: staleJob.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    await changeE2eJobPrice("requester-1", staleJob.id, 11000);
    await page.goto(`/requester/jobs/${staleJob.id}`);
    await expect(
      page.getByRole("button", { name: "Abandon top-up" }),
    ).toHaveCount(1);
    await expect(
      page.getByText("The price has changed; this top-up no longer applies"),
    ).toBeVisible();
    await expect(page.getByText("Top-up pending", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(0);

    await switchLang(page, "zh-CN", `/requester/jobs/${staleJob.id}`);
    const abandonZh = page.getByRole("button", { name: "放弃补付" });
    await expect(abandonZh).toHaveCount(1);
    await expect(page.getByText("价格已变，这笔补付已失效")).toBeVisible();
    await expect(page.getByRole("link", { name: "去付款" })).toHaveCount(0);
    await fullPageScreenshot(
      page,
      "test-results/requester-detail-top-up-stale-zh.png",
    );
    // 中文界面放弃这笔失效的补付：回详情页，待补付消失，价格仍是降价后的。
    await abandonZh.click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "放弃补付" })
      .click();
    await expect(page.getByText("待补付", { exact: true })).toHaveCount(0);
    await expect(page.getByText("价格已变，这笔补付已失效")).toHaveCount(0);
    expect((await repo.getTopUp(staleTopUp.id))?.status).toBe("void");
    await switchLang(page, "en", `/requester/jobs/${staleJob.id}`);
    await expect(jobPrice()).toContainText("NZ$110.00");

    await cancelE2eJob("requester-1", job.id);
    await cancelE2eJob("requester-1", staleJob.id);
  });

  // 补付权限（#2353，#2172 拆 3/4，ADR 0010 / 0018）：Organization 单的
  // Price Change 待补付——admin（requester-1）看到「去付款」「放弃补付」，
  // 放弃确认框写明这笔待补付的金额（差额 NZ$30 + Service Fee NZ$1.50 =
  // NZ$31.50）；没被授予额度的普通 Member 仍看到待补付与金额，两个按钮
  // 换成一行提示，中英两套。pending Top-up 夹具直写库造（UI 加价被网关
  // 开关拦下走不到）。否定断言前先断言待补付区块存在且唯一。额度足够 /
  // 不够的 Member 只在路由单测里覆盖。
  test("Organization 待补付按付款权限显示：admin 有「去付款」「放弃补付」、确认框写金额，无额度 Member 只见提示，中英两套（#2353）", async ({
    browser,
  }) => {
    const organization = await seedE2eOrganization("E2E Top-up Permission Org Ltd");
    const member = await repo.createUser({
      phone: "+64210002353",
      role: "requester",
      displayName: "E2E Top-up Member",
    });
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    const orgJob = await publishE2eJob(
      organization.id,
      "E2E org top-up permission job",
    );
    const topUp = await repo.savePendingTopUp({
      jobId: orgJob.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    const topUpBadge = (page: Page, label: string) =>
      page.getByText(label, { exact: true }).filter({ visible: true });

    // admin：区块唯一，两个按钮都在；确认框正文后跟金额行。
    const page = requesterPage!;
    await page.goto(`/requester/jobs/${orgJob.id}`);
    await expect(topUpBadge(page, "Top-up pending")).toHaveCount(1);
    await expect(topUpBadge(page, "Top-up pending").locator("..")).toContainText(
      "NZ$150.00",
    );
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toBeVisible();
    const abandon = page.getByRole("button", { name: "Abandon top-up" });
    await expect(abandon).toHaveCount(1);
    await expect(
      page.getByText(
        "This top-up needs to be completed by a member with permission to pay",
      ),
    ).toHaveCount(0);
    await abandon.click();
    const dialog = page.getByRole("dialog");
    await expect(
      dialog.getByRole("heading", { name: "Abandon this top-up?" }),
    ).toBeVisible();
    await expect(
      dialog.getByText("Top-up amount (incl. Service Fee)").locator(".."),
    ).toContainText("NZ$31.50");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);

    await switchLang(page, "zh-CN", `/requester/jobs/${orgJob.id}`);
    await expect(topUpBadge(page, "待补付")).toHaveCount(1);
    await expect(page.getByRole("link", { name: "去付款" })).toBeVisible();
    const abandonZh = page.getByRole("button", { name: "放弃补付" });
    await expect(abandonZh).toHaveCount(1);
    await abandonZh.click();
    const dialogZh = page.getByRole("dialog");
    await expect(
      dialogZh.getByRole("heading", { name: "确定放弃这笔补付吗？" }),
    ).toBeVisible();
    await expect(
      dialogZh.getByText("待补付金额（含平台服务费）").locator(".."),
    ).toContainText("NZ$31.50");
    await dialogZh.getByRole("button", { name: "取消" }).click();
    await expect(dialogZh).toHaveCount(0);
    await switchLang(page, "en", `/requester/jobs/${orgJob.id}`);

    // 没有额度的 Member：区块与金额在，两个按钮都没有，换成一行提示。
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const memberPage = await context.newPage();
    try {
      await login(memberPage, "+64210002353", "/");
      await memberPage.goto(`/requester/jobs/${orgJob.id}`);
      await expect(topUpBadge(memberPage, "Top-up pending")).toHaveCount(1);
      await expect(
        topUpBadge(memberPage, "Top-up pending").locator(".."),
      ).toContainText("NZ$150.00");
      await expect(
        memberPage.getByText(
          "This top-up needs to be completed by a member with permission to pay",
        ),
      ).toBeVisible();
      await expect(
        memberPage.getByRole("link", { name: "Pay the top-up" }),
      ).toHaveCount(0);
      await expect(
        memberPage.getByRole("button", { name: "Abandon top-up" }),
      ).toHaveCount(0);

      await switchLang(memberPage, "zh-CN", `/requester/jobs/${orgJob.id}`);
      await expect(topUpBadge(memberPage, "待补付")).toHaveCount(1);
      await expect(
        memberPage.getByText("需要由有付款权限的成员完成补付"),
      ).toBeVisible();
      await expect(memberPage.getByRole("link", { name: "去付款" })).toHaveCount(
        0,
      );
      await expect(
        memberPage.getByRole("button", { name: "放弃补付" }),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
    expect((await repo.getTopUp(topUp.id))?.status).toBe("pending");

    await cancelE2eJob(organization.id, orgJob.id);
  });

  // 放弃补付场景 e2e（#2297，#1990 拆 5/5，ADR 0018）：照父票 Scenario 从
  // 「我的 Job」列表点进详情走完整场景（#2294 的用例是直接打开详情页，不
  // 走入口）。pending Top-up 夹具直写库造、不补写 intent（同 #2294：没有
  // PI 放弃就不调网关，e2e 的 Stripe 桩没有取消 PI 的路由）；UI 加价被
  // 网关开关拦下走不到 pending。按钮与文案的中英两套由 #2294 的用例覆盖，
  // 这里按场景断言入口、放弃前后与失效分支。
  test("放弃补付场景：从「我的 Job」点进待补付详情，放弃并确认后待补付与付款链接消失、价格仍是旧价（#2297）", async () => {
    const page = requesterPage!;
    const jobPrice = () =>
      page
        .getByText("Job price", { exact: true })
        .filter({ visible: true })
        .locator("..");

    const job = await publishE2eJob("requester-1", "E2E abandon scenario job");
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });

    // 入口：「我的 Job」列表这一行点标题链接进详情。
    await page.goto("/requester/jobs");
    const listRow = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: "E2E abandon scenario job" });
    await expect(listRow).toHaveCount(1);
    await listRow
      .getByRole("link", { name: "E2E abandon scenario job" })
      .click();
    await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));

    // 场景第 1 步：旧价、「待补付」徽章旁的新价格、「去付款」与「放弃补付」都在。
    await expect(jobPrice()).toHaveCount(1);
    await expect(jobPrice()).toContainText("NZ$120.00");
    const badge = page.getByText("Top-up pending", { exact: true });
    await expect(badge).toBeVisible();
    await expect(badge.locator("..")).toContainText("NZ$150.00");
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toBeVisible();
    const abandon = page.getByRole("button", { name: "Abandon top-up" });
    await expect(abandon).toHaveCount(1);

    // 场景第 2 步：放弃并确认后回详情页，「待补付」与付款链接消失，价格
    // 仍是旧价，库里转 void。
    await abandon.click();
    const dialog = page.getByRole("dialog");
    await expect(
      dialog.getByRole("heading", { name: "Abandon this top-up?" }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Abandon top-up" }).click();
    await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));
    await expect(page.getByText("Top-up pending", { exact: true })).toHaveCount(
      0,
    );
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Abandon top-up" }),
    ).toHaveCount(0);
    await expect(jobPrice()).toHaveCount(1);
    await expect(jobPrice()).toContainText("NZ$120.00");
    expect((await repo.getTopUp(topUp.id))?.status).toBe("void");
    expect((await repo.getJob(job.id))?.price).toBe(12000);

    await cancelE2eJob("requester-1", job.id);
  });

  test("放弃补付场景：补付期间降过价的待补付显示失效、只能放弃，放弃后只显示当前价格（#2297）", async () => {
    const page = requesterPage!;
    const jobPrice = () =>
      page
        .getByText("Job price", { exact: true })
        .filter({ visible: true })
        .locator("..");

    // 加价到 NZ$150 的 pending Top-up，补付期间降价到 NZ$110：110 + 30 ≠ 150，
    // Top-up 仍 pending（降价不动它，由详情页按 stale 显示）。
    const job = await publishE2eJob("requester-1", "E2E stale scenario job");
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    await changeE2eJobPrice("requester-1", job.id, 11000);
    expect((await repo.getTopUp(topUp.id))?.status).toBe("pending");

    // 入口同上：「我的 Job」列表点进详情。
    await page.goto("/requester/jobs");
    const listRow = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: "E2E stale scenario job" });
    await expect(listRow).toHaveCount(1);
    await listRow.getByRole("link", { name: "E2E stale scenario job" }).click();
    await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));

    // 场景第 3 步：不给「去付款」，只有失效说明与「放弃补付」。
    await expect(
      page.getByText("Top-up pending", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("The price has changed; this top-up no longer applies"),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(0);
    const abandon = page.getByRole("button", { name: "Abandon top-up" });
    await expect(abandon).toHaveCount(1);

    // 放弃后恢复成只显示当前价格：徽章、失效说明、放弃按钮、付款链接都消失。
    await abandon.click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Abandon top-up" })
      .click();
    await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));
    await expect(page.getByText("Top-up pending", { exact: true })).toHaveCount(
      0,
    );
    await expect(
      page.getByText("The price has changed; this top-up no longer applies"),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Abandon top-up" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(0);
    await expect(jobPrice()).toHaveCount(1);
    await expect(jobPrice()).toContainText("NZ$110.00");
    expect((await repo.getTopUp(topUp.id))?.status).toBe("void");
    expect((await repo.getJob(job.id))?.price).toBe(11000);

    await cancelE2eJob("requester-1", job.id);
  });

  // Grab 后取消（#632 / #782 / #784 / #893）：#784 起取消入口在 Assignment
  // 处于 grabbed / checkedIn 时也显示，这里走真实 UI（按钮 → 确认框 →
  // 提交）。详情页与列表页徽章都显示 Cancelled（不是 Withdrawn），
  // 详情页也不显示 Grab 前那套「Refunded」退款区——Grab 后 Service Fee
  // 不退（ADR 0004）；金额改由「取消后的金额」卡按账本显示（#893），
  // 不再渲染带 Total due 的 PriceBreakdown。
  test("Grab 后取消：取消入口与确认框写明金额，徽章显示 Cancelled、取消金额卡按账本显示（#782、#784、#893）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E post-grab cancel job");
    // 抢单用现建的 Worker（写法同下面的第二个 Requester）：withdrawn
    // Assignment 会进 Worker 的「已完成」列表，用共享的 worker-1 会
    // 弄脏后面「已完成是空状态」的断言（#300）。
    const grabber = await repo.createUser({
      phone: "+64210000098",
      role: "worker",
    });
    await grab(grabber.id, job.id);

    // 被 Grab 后（还没 Check-in）：取消入口在、改价表单不在；确认框是
    // Check-in 前的文案，退回整笔 Job 价格、Service Fee 不退，没签到
    // 就没有 Call-out Fee 行。
    await page.goto(`/requester/jobs/${job.id}`);
    await expect(
      page
        .getByRole("heading", { level: 1 })
        .getByText("Worker assigned", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Cancel job" }),
    ).toBeVisible();
    await expect(page.getByLabel("New job price")).toHaveCount(0);
    await page.getByRole("button", { name: "Cancel job" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText(
        "The worker hasn't checked in yet. Cancelling will refund the job price held for this job; the Service Fee is not refunded:",
      ),
    ).toBeVisible();
    await expect(dialog).toContainText("NZ$120.00");
    await expect(dialog).toContainText("NZ$6.30");
    await expect(dialog).not.toContainText("Call-out Fee");
    await dialog.getByRole("button", { name: "Cancel job" }).click();
    // 等提交回合完成（金额卡只在 loader 重读到 cancelled 后出现），
    // 再断言徽章；这里过早 goto 会打断还没发出的提交 POST。
    await expect(
      page.getByText("Amounts after cancelling", { exact: true }),
    ).toBeVisible();

    await expectJobStatus(page, job.id, "Cancelled");
    await expect(page.getByText("Refunded", { exact: true })).toHaveCount(0);
    // 取消金额卡（#893）：没 Check-in 就取消，Call-out Fee 为 0 不出行；
    // 退回整笔托管净额 NZ$120.00，Service Fee NZ$6.30 不退（#893 验收）。
    const cancelAmountsCard = page
      .getByText("Amounts after cancelling", { exact: true })
      .locator("..");
    // 网关退款还没派发（refund 调度没推进）：应退金额显示处理中行，
    // 不说「refunded」（#1876）。
    await expect(cancelAmountsCard).toContainText("Job price refund processing");
    await expect(cancelAmountsCard).not.toContainText("Job price refunded");
    await expect(cancelAmountsCard).toContainText("NZ$120.00");
    await expect(cancelAmountsCard).toContainText("Service Fee (not refunded)");
    await expect(cancelAmountsCard).toContainText("NZ$6.30");
    await expect(cancelAmountsCard).not.toContainText("Call-out Fee");
    // 发布时金额卡只给 Grab 前取消的单（#1412）：Grab 后取消不渲染。
    await expect(
      page.getByRole("heading", { name: "Amount at publish", exact: true }),
    ).toHaveCount(0);
    // 没有 PriceBreakdown：不显示「Total due」合计。
    await expect(page.getByText("Total due")).toHaveCount(0);
    // 「改价或取消」入口只在 open 的单上显示。
    await expect(
      page.getByRole("button", { name: "Cancel job" }),
    ).toHaveCount(0);

    // 列表页这一行的徽章也是 Cancelled（不是 Withdrawn）。
    await page.goto("/requester/jobs");
    const row = page.getByRole("row", { name: /E2E post-grab cancel job/ });
    await expect(row).toBeVisible();
    await expect(row.getByText("Cancelled", { exact: true })).toBeVisible();
    await expect(row.getByText("Withdrawn", { exact: true })).toHaveCount(0);
  });

  // No-show 后取消（#2602，票面 Browser check；ADR 0022）：Worker 被判
  // No-show（Assignment 转 withdrawn、写 noShowAt，Job 仍 grabbed）后，
  // 详情页照旧有「Cancel job」；确认框换成全额退款文案，Job 价格与
  // Service Fee 各一行（ADR 0004 分开展示）。确认后 Job 变 Cancelled、
  // 取消按钮消失，账本把 SECURED 与 FEE 都退回 Requester。没有 No-show
  // 种子数据：把 Time Window 挪到 2 小时前，跑一轮 noShowRule 造数据。
  test("No-show 后取消：确认框写明全额退款（Job 价格与 Service Fee 两行），取消后 Cancelled 且两笔都退（#2602）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E no-show cancel job");
    // 现建 Worker 抢单：withdrawn Assignment 会进 Worker 的「已完成」列表，
    // 不弄脏共享的 worker-1（同上面 Grab 后取消的用例）。
    const grabber = await repo.createUser({
      phone: "+64210002602",
      role: "worker",
    });
    const assignment = await grab(grabber.id, job.id);
    const moved = await pool.query(
      "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
      [job.id],
    );
    expect(moved.rowCount).toBe(1);
    await noShowRule({ repo: rawRepo, notifier: new FakeNotifier() })(
      new Date(),
    );
    const judged = await repo.getAssignment(assignment.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeInstanceOf(Date);
    expect((await repo.getJob(job.id))?.status).toBe("grabbed");

    // 1. 已判 No-show 的单：取消入口在。
    await page.goto(`/requester/jobs/${job.id}`);
    const cancelButton = page.getByRole("button", { name: "Cancel job" });
    await expect(cancelButton).toBeVisible();

    // 2. 确认框：全额退款正文，Job 价格与 Service Fee 两行退回金额。
    await cancelButton.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText(
        "The worker was marked as a no-show. Cancelling will refund everything you paid for this job:",
      ),
    ).toBeVisible();
    await expect(
      dialog.getByText("Job price (refunded)", { exact: true }).locator(".."),
    ).toContainText("NZ$120.00");
    await expect(
      dialog.getByText("Service Fee (refunded)", { exact: true }).locator(".."),
    ).toContainText("NZ$6.30");
    await expect(dialog).not.toContainText("the Service Fee is not refunded");

    // 3. 确认取消：标题徽章变 Cancelled，取消按钮消失。
    await dialog.getByRole("button", { name: "Cancel job" }).click();
    await expect(
      page
        .getByRole("heading", { level: 1 })
        .getByText("Cancelled", { exact: true }),
    ).toBeVisible();
    await expect(cancelButton).toHaveCount(0);

    // 账本：SECURED 与 FEE 各退一笔给 Requester，金额等于托管与服务费。
    expect((await repo.getJob(job.id))?.status).toBe("cancelled");
    const refunds = (await repo.listLedgerEntries())
      .filter((entry) => entry.jobId === job.id && entry.to === "REQUESTER:requester-1")
      .map((entry) => ({ from: entry.from, amount: entry.amount, memo: entry.memo }));
    expect(refunds).toEqual([
      { from: `SECURED:${job.id}`, amount: 12000, memo: "Refund Secured Amount" },
      { from: "FEE", amount: 630, memo: "Refund Service Fee" },
    ]);
  });

  // No-show 后重新放出（#2660，票面 Browser check；ADR 0022）：已判
  // No-show、Time Window 剩余 ≥ 宽限 + 60 分钟时，No-show 卡片里有
  // 「Re-release to other workers」次要按钮，标题旁状态签是 No-show 专用
  // 签（不是 Worker withdrew），通用「Cancel job」换成次要样式；剩余不足
  // 的单不显示按钮，强行 POST intent=reopen 被拒（409）且 Job 不变；Worker
  // 页面 POST 403。点按钮后状态签变 Waiting for a worker、卡片消失，另一个
  // Worker 在可抢列表里看到这张单并 Grab 成功。现建 Requester 与 Worker，
  // 自带登录，不依赖前面用例的登录态、不弄脏共享账号。没有 No-show 种子
  // 数据：同上，把 Time Window 挪到 2 小时前，跑一轮 noShowRule 造数据。
  test("No-show 后重新放出：门槛满足才有按钮、No-show 状态签、取消改次要样式，放出后待抢单、另一个 Worker 能 Grab（#2660）", async ({
    browser,
  }) => {
    const requester = await repo.createUser({
      phone: "+642100026600",
      role: "requester",
    });
    const noShowWorker = await repo.createUser({
      phone: "+642100026601",
      role: "worker",
    });
    const nextWorker = await repo.createUser({
      phone: "+642100026602",
      role: "worker",
    });
    // 下一个 Worker 的资料：常驻 Ōtāhuhu（离夹具的 Mount Wellington 约
    // 3.5 km），Category / Equipment 全选，可抢列表里才看得到这张单。
    await repo.saveWorkerProfile({
      userId: nextWorker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });

    /** 发一张单让 noShowWorker 抢，窗口挪到 2 小时前开始、endMinutes 分钟后结束，再判 No-show。 */
    const judgedNoShowJob = async (title: string, endMinutes: number) => {
      const job = await publishE2eJob(requester.id, title);
      const assignment = await grab(noShowWorker.id, job.id);
      const moved = await pool.query(
        "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + make_interval(mins => $2) where id = $1",
        [job.id, endMinutes],
      );
      expect(moved.rowCount).toBe(1);
      await noShowRule({ repo: rawRepo, notifier: new FakeNotifier() })(
        new Date(),
      );
      const judged = await repo.getAssignment(assignment.id);
      expect(judged?.status).toBe("withdrawn");
      expect(judged?.noShowAt).toBeInstanceOf(Date);
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
      return job;
    };
    // 剩余 3 小时 ≥ 宽限 30 + 60 分钟：能重新放出。剩余 85 分钟：不够。
    const job = await judgedNoShowJob("E2E no-show reopen job", 180);
    const shortJob = await judgedNoShowJob("E2E no-show reopen too late", 85);

    const requesterContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const workerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await requesterContext.newPage();
      const noShowHeading = page.getByRole("heading", {
        name: "Worker marked as No-show",
        exact: true,
      });
      const reopenButton = page.getByRole("button", {
        name: "Re-release to other workers",
      });
      const badge = page.getByRole("heading", { level: 1 });

      // 1. 剩余不足：卡片在且唯一，但没有重新放出按钮；强行 POST 被拒，
      //    Job 仍是 grabbed、reopenedAt 为空。
      await login(page, "+642100026600", `/requester/jobs/${shortJob.id}`);
      await expect(noShowHeading).toHaveCount(1);
      await expect(reopenButton).toHaveCount(0);
      const forced = await page.evaluate(async (path) => {
        const response = await fetch(path, {
          method: "POST",
          body: new URLSearchParams({ intent: "reopen" }),
        });
        return response.status;
      }, `/requester/jobs/${shortJob.id}`);
      expect(forced).toBe(409);
      const unchanged = await repo.getJob(shortJob.id);
      expect(unchanged?.status).toBe("grabbed");
      expect(unchanged?.reopenedAt).toBeUndefined();

      // 1b. 延长后重新放出（#2706，票面 Browser check）：剩余 85 分钟的
      //     卡片给「Extend the Time Window to after X…」提示、datetime-local
      //     结束时间输入框和「Extend and re-release」按钮（没有上面的直接
      //     重新放出按钮）。绕过 max 直接 POST 原结束 + 12 小时 + 1 分钟：
      //     400，Job 不变；填 X 之后的时间提交：待抢单、Time Window 结束
      //     时间是刚填的值。
      const noShowCard = page.locator("div", { has: noShowHeading }).last();
      await expect(
        noShowCard.getByText(/^Extend the Time Window to after .+ to re-release this job$/),
      ).toBeVisible();
      const newEndInput = noShowCard.getByLabel("New Time Window end");
      await expect(newEndInput).toHaveAttribute("type", "datetime-local");
      const inputMin = await newEndInput.getAttribute("min");
      expect(inputMin).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
      await expect(newEndInput).toHaveValue(inputMin!);
      const extendButton = noShowCard.getByRole("button", {
        name: "Extend and re-release",
      });
      await expect(extendButton).toHaveCount(1);
      const originalEnd = unchanged!.timeWindow.end;
      const tooLate = toDateTimeLocalValue(
        new Date(originalEnd.getTime() + 12 * 60 * 60_000 + 60_000),
      );
      const tooLateStatus = await page.evaluate(
        async ({ path, newEnd }) => {
          const response = await fetch(path, {
            method: "POST",
            body: new URLSearchParams({ intent: "reopen", newEnd }),
          });
          return response.status;
        },
        { path: `/requester/jobs/${shortJob.id}`, newEnd: tooLate },
      );
      expect(tooLateStatus).toBe(400);
      const stillNoShow = await repo.getJob(shortJob.id);
      expect(stillNoShow?.status).toBe("grabbed");
      expect(stillNoShow?.timeWindow.end).toEqual(originalEnd);
      expect(stillNoShow?.reopenedAt).toBeUndefined();
      // 填 X 之后 15 分钟（min 本身就是整分的新西兰墙钟值）。
      const minUtc = nzLocalToUtc(...(inputMin!.split("T") as [string, string]));
      const chosenEnd = new Date(minUtc!.getTime() + 15 * 60_000);
      await newEndInput.fill(toDateTimeLocalValue(chosenEnd));
      await extendButton.click();
      await expect(
        badge.getByText("Waiting for a worker", { exact: true }),
      ).toBeVisible();
      // #2687：放出后卡片退化为精简说明卡——标题仍在（恰好一张），
      // 重新放出按钮与自动取消时限不再出现。
      await expect(noShowHeading).toHaveCount(1);
      await expect(reopenButton).toHaveCount(0);
      await expect(
        page.getByText("Auto-cancel deadline", { exact: true }),
      ).toHaveCount(0);
      const extended = await repo.getJob(shortJob.id);
      expect(extended?.status).toBe("open");
      expect(extended?.timeWindow.end).toEqual(chosenEnd);
      await expect(
        page.getByText(formatTimeWindow(extended!.timeWindow, "en"), {
          exact: true,
        }),
      ).toBeVisible();

      // 2. 剩余足够：卡片里有按钮；状态签是 No-show 专用签，不是
      //    Worker withdrew；通用「Cancel job」是次要样式，卡片里的
      //    「Cancel and refund in full」仍是红色主按钮。
      await page.goto(`/requester/jobs/${job.id}`);
      await expect(noShowHeading).toHaveCount(1);
      await expect(reopenButton).toHaveCount(1);
      await expect(badge.getByText("No-show", { exact: true })).toBeVisible();
      await expect(badge.getByText("Worker withdrew", { exact: true })).toHaveCount(0);
      const genericCancel = page.getByRole("button", {
        name: "Cancel job",
        exact: true,
      });
      await expect(genericCancel).toHaveCount(1);
      await expect(genericCancel).not.toHaveClass(/\bbg-destructive\b/);
      await expect(
        page.getByRole("button", { name: "Cancel and refund in full" }),
      ).toHaveClass(/\bbg-destructive\b/);

      // 3. Worker 用页面 POST 提交 intent=reopen：403，Job 不变。
      const workerPage = await workerContext.newPage();
      await login(workerPage, "+642100026602", "/worker/jobs");
      const workerPost = await workerPage.evaluate(async (path) => {
        const response = await fetch(path, {
          method: "POST",
          body: new URLSearchParams({ intent: "reopen" }),
        });
        return response.status;
      }, `/requester/jobs/${job.id}`);
      expect(workerPost).toBe(403);
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");

      // 4. Requester 点按钮：状态签变 Waiting for a worker，No-show 卡片
      //    退化为精简说明卡（#2687：标题仍在，按钮与时限不再出现）。
      await reopenButton.click();
      await expect(
        badge.getByText("Waiting for a worker", { exact: true }),
      ).toBeVisible();
      await expect(noShowHeading).toHaveCount(1);
      await expect(reopenButton).toHaveCount(0);
      await expect(
        page.getByText("Auto-cancel deadline", { exact: true }),
      ).toHaveCount(0);
      const reopened = await repo.getJob(job.id);
      expect(reopened?.status).toBe("open");
      expect(reopened?.reopenedAt).toBeInstanceOf(Date);

      // 5. 另一个 Worker 在可抢列表里看到这张单，点进去 Grab 成功。
      await workerPage.goto("/worker/jobs");
      const listLink = workerPage.locator(`a[href="/worker/jobs/${job.id}"]`);
      await expect(listLink.first()).toBeVisible();
      await listLink.first().click();
      await expect(workerPage).toHaveURL(new RegExp(`/worker/jobs/${job.id}$`));
      await workerPage.getByRole("button", { name: "Grab this job" }).click();
      await expect(workerPage).toHaveURL(/\/worker\/assignments\/[^/]+$/);
      const nextAssignmentId = workerPage.url().split("/").pop() as string;
      const nextAssignment = await repo.getAssignment(nextAssignmentId);
      expect(nextAssignment?.status).toBe("grabbed");
      expect(nextAssignment?.workerId).toBe(nextWorker.id);
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
    } finally {
      await requesterContext.close();
      await workerContext.close();
    }
  });

  // No-show 后延长重新放出（#2707，票面 Browser check；ADR 0022）：剩余
  // 时间不够直接重新放出的 No-show 单，Requester 在「New Time Window end」
  // 填 X 之后的时间提交，Job 变回待抢单，新结束时间在 Worker 端三处生效
  // ——抢单列表卡片、Job 详情、Grab 后的任务详情都按新 timeWindow 显示
  // （三处 loader 都直接读 job.timeWindow，不改业务代码）。Auto-Grab 按
  // 新结束时间匹配的规则单测在 app/core/auto-grab-match.test.ts。现建
  // Requester 与两个 Worker（号段 +64210002707x），自带登录，不弄脏共享
  // 账号。没有 No-show 种子数据：同 #2660，把 Time Window 挪到 2 小时前
  // 跑一轮 noShowRule。期望文案一律用 formatTimeWindow 现算、不写死字符
  // 串：延长后的窗口从 now-2h 起到 min+15，跑在午夜附近会跨本地日、
  // 两端都带日期。
  test("No-show 后延长重新放出：Worker 抢单列表、Job 详情、任务详情都按新结束时间显示（#2707）", async ({
    browser,
  }) => {
    const requester = await repo.createUser({
      phone: "+642100027070",
      role: "requester",
    });
    const noShowWorker = await repo.createUser({
      phone: "+642100027071",
      role: "worker",
    });
    const nextWorker = await repo.createUser({
      phone: "+642100027072",
      role: "worker",
    });
    // 下一个 Worker 的资料：常驻 Ōtāhuhu（离夹具的 Mount Wellington 约
    // 3.5 km），Category / Equipment 全选；不存资料的话 Job 详情会 404。
    await repo.saveWorkerProfile({
      userId: nextWorker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });

    /** 发一张单让 noShowWorker 抢，窗口挪到 2 小时前开始、endMinutes 分钟后结束，再判 No-show。 */
    const judgedNoShowJob = async (title: string, endMinutes: number) => {
      const job = await publishE2eJob(requester.id, title);
      const assignment = await grab(noShowWorker.id, job.id);
      const moved = await pool.query(
        "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + make_interval(mins => $2) where id = $1",
        [job.id, endMinutes],
      );
      expect(moved.rowCount).toBe(1);
      await noShowRule({ repo: rawRepo, notifier: new FakeNotifier() })(
        new Date(),
      );
      const judged = await repo.getAssignment(assignment.id);
      expect(judged?.status).toBe("withdrawn");
      expect(judged?.noShowAt).toBeInstanceOf(Date);
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
      return job;
    };
    // 剩余 85 分钟 < 门槛 90（宽限 30 + 路程 60）：页面只有延长输入框，
    // 没有直接重新放出按钮，所以才需要走延长。
    const job = await judgedNoShowJob("E2E no-show extend reopen job", 85);

    const requesterContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const workerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await requesterContext.newPage();
      const noShowHeading = page.getByRole("heading", {
        name: "Worker marked as No-show",
        exact: true,
      });
      const badge = page.getByRole("heading", { level: 1 });

      // 1. 剩余不足：No-show 卡片在且唯一，卡片里有「延长到 X 点之后
      //    即可重新放出」提示、datetime-local 结束时间输入框和
      //    「Extend and re-release」按钮。
      await login(page, "+642100027070", `/requester/jobs/${job.id}`);
      await expect(noShowHeading).toHaveCount(1);
      const noShowCard = page.locator("div", { has: noShowHeading }).last();
      await expect(
        noShowCard.getByText(
          /^Extend the Time Window to after .+ to re-release this job$/,
        ),
      ).toBeVisible();
      const newEndInput = noShowCard.getByLabel("New Time Window end");
      await expect(newEndInput).toHaveAttribute("type", "datetime-local");
      const inputMin = await newEndInput.getAttribute("min");
      expect(inputMin).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
      const extendButton = noShowCard.getByRole("button", {
        name: "Extend and re-release",
      });
      await expect(extendButton).toHaveCount(1);

      // 2. 填 min 之后 15 分钟提交：状态签变 Waiting for a worker，
      //    No-show 卡片退化为精简说明卡（#2687：标题仍在，按钮与时限
      //    不出现），库里 open、结束时间是刚填的值，详情页 Time Window
      //    显示新窗口的文案。
      const minUtc = nzLocalToUtc(
        ...(inputMin!.split("T") as [string, string]),
      );
      const chosenEnd = new Date(minUtc!.getTime() + 15 * 60_000);
      await newEndInput.fill(toDateTimeLocalValue(chosenEnd));
      await extendButton.click();
      await expect(
        badge.getByText("Waiting for a worker", { exact: true }),
      ).toBeVisible();
      await expect(noShowHeading).toHaveCount(1);
      const extended = await repo.getJob(job.id);
      expect(extended?.status).toBe("open");
      expect(extended?.timeWindow.end).toEqual(chosenEnd);
      const newWindowText = formatTimeWindow(extended!.timeWindow, "en");
      await expect(page.getByText(newWindowText, { exact: true })).toBeVisible();

      // 3–5. 另一个 Worker：抢单列表卡片、Job 详情、Grab 后的任务详情
      //     三处都显示同一份新窗口文案。
      const workerPage = await workerContext.newPage();
      await login(workerPage, "+642100027072", "/worker/jobs");
      const card = workerPage
        .locator(`a[href="/worker/jobs/${job.id}"]`)
        .first();
      await expect(card).toBeVisible();
      await expect(
        card.getByText(newWindowText, { exact: true }),
      ).toBeVisible();
      await card.click();
      await expect(workerPage).toHaveURL(
        new RegExp(`/worker/jobs/${job.id}$`),
      );
      await expect(
        workerPage.getByText(newWindowText, { exact: true }),
      ).toBeVisible();
      await workerPage.getByRole("button", { name: "Grab this job" }).click();
      await expect(workerPage).toHaveURL(/\/worker\/assignments\/[^/]+$/);
      await expect(
        workerPage.getByText(newWindowText, { exact: true }),
      ).toBeVisible();
      const assignmentId = workerPage.url().split("/").pop() as string;
      const nextAssignment = await repo.getAssignment(assignmentId);
      expect(nextAssignment?.status).toBe("grabbed");
      expect(nextAssignment?.workerId).toBe(nextWorker.id);
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
    } finally {
      await requesterContext.close();
      await workerContext.close();
    }
  });

  // 原 No-show 的 Worker 不能再抢同一张单（#2659，票面 Browser check；
  // #2557 的验收标准）：判 No-show 后 Requester 用 Core 命令重新放出，原
  // Worker 打开详情页看到的是 Grab 表单（不是「查看我的工单」入口），点
  // Grab 被拒，提示框显示 noShowOnThisJob 文案（中英文各一次），不生成
  // Assignment、Job 仍 open、「我的工单」进行中为空；同一名 Worker 抢别
  // 的单照常成功，另一个 Worker 抢这张单成功。现建 Requester 与两个
  // Worker（号段 +64210002659x），自带登录，不弄脏共享账号。没有 No-show
  // 种子数据：同 #2660，把 Time Window 挪到 2 小时前跑一轮 noShowRule。
  test("原 No-show 的 Worker 重新放出后再抢同一张单被拒（中英文提示），抢别的单不受影响、另一个 Worker 能抢（#2659）", async ({
    browser,
  }) => {
    const requester = await repo.createUser({
      phone: "+642100026590",
      role: "requester",
    });
    const noShowWorker = await repo.createUser({
      phone: "+642100026591",
      role: "worker",
    });
    const nextWorker = await repo.createUser({
      phone: "+642100026592",
      role: "worker",
    });
    // 两个 Worker 都要有资料：常驻 Ōtāhuhu、Category / Equipment 全选，
    // 详情页才看得到这张单（没资料时 Worker 详情页对开放单 404）。
    for (const worker of [noShowWorker, nextWorker]) {
      await repo.saveWorkerProfile({
        userId: worker.id,
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
        categoryIds: PRESET_CATEGORIES.map((category) => category.id),
        equipment: [...EQUIPMENT_IDS],
      });
    }

    const job = await publishE2eJob(requester.id, "E2E no-show regrab job");
    const otherJob = await publishE2eJob(requester.id, "E2E no-show other job");
    const judgedAssignment = await grab(noShowWorker.id, job.id);
    const moved = await pool.query(
      "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
      [job.id],
    );
    expect(moved.rowCount).toBe(1);
    await noShowRule({ repo: rawRepo, notifier: new FakeNotifier() })(
      new Date(),
    );
    const judged = await repo.getAssignment(judgedAssignment.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeInstanceOf(Date);
    // 重新放出走 Requester 页面的同一条 Core 命令（页面按钮 #2660 已验）。
    const reopened = await marketplace().reopenAfterNoShow(requester.id, job.id);
    expect(reopened.status).toBe("open");

    const assignmentsOnJob = async () =>
      (await repo.listAssignments()).filter((a) => a.jobId === job.id);
    const before = await assignmentsOnJob();
    expect(before).toHaveLength(1);

    const noShowContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const nextContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await noShowContext.newPage();
      const detailPath = `/worker/jobs/${job.id}`;

      // 1. 原 Worker 打开重新放出的单：有 Grab 按钮，没有本单入口。
      await login(page, "+642100026591", detailPath);
      const grabButton = page.getByRole("button", { name: "Grab this job" });
      await expect(grabButton).toBeEnabled();

      // 2. 点 Grab：留在详情页，提示框出 noShowOnThisJob 英文文案，按钮
      //    仍可用；不生成 Assignment，Job 仍 open。
      await grabButton.click();
      const enAlert = page.getByRole("alert").filter({
        hasText:
          "You were marked a No-show on this job and can't grab it again.",
      });
      await expect(enAlert).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`${detailPath}$`));
      await expect(grabButton).toBeEnabled();
      await expect
        .poll(async () => (await assignmentsOnJob()).length)
        .toBe(1);
      expect((await repo.getJob(job.id))?.status).toBe("open");

      // 3. 中文界面再点一次：提示框是中文文案。
      await switchLang(page, "zh-CN", detailPath);
      const zhGrab = page.getByRole("button", { name: "抢单", exact: true });
      await expect(zhGrab).toBeEnabled();
      await zhGrab.click();
      await expect(
        page.getByRole("alert").filter({
          hasText: "你在这张工单上已被判定 No-show（未到场），不能再抢这单。",
        }),
      ).toBeVisible();
      await expect
        .poll(async () => (await assignmentsOnJob()).length)
        .toBe(1);
      expect((await repo.getJob(job.id))?.status).toBe("open");

      // 4. 「我的工单」进行中为空：这张单没有变成他的进行中工单。
      await page.goto("/worker/assignments");
      await expect(page.getByText("还没有进行中的工单")).toBeVisible();

      // 5. 同一名 Worker 抢别的单不受影响。
      await page.goto(`/worker/jobs/${otherJob.id}`);
      await page.getByRole("button", { name: "抢单", exact: true }).click();
      await expect(page).toHaveURL(/\/worker\/assignments\/[^/]+$/);
      expect((await repo.getJob(otherJob.id))?.status).toBe("grabbed");
      await switchLang(page, "en", "/worker/jobs");

      // 6. 另一个 Worker 抢这张单成功。
      const nextPage = await nextContext.newPage();
      await login(nextPage, "+642100026592", detailPath);
      await nextPage.getByRole("button", { name: "Grab this job" }).click();
      await expect(nextPage).toHaveURL(/\/worker\/assignments\/[^/]+$/);
      await expect
        .poll(async () => (await assignmentsOnJob()).length)
        .toBe(2);
      const after = await assignmentsOnJob();
      expect(
        after.find((a) => a.status === "grabbed")?.workerId,
      ).toBe(nextWorker.id);
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
    } finally {
      await noShowContext.close();
      await nextContext.close();
    }
  });

  test("不存在的 jobId 与别的 Requester 的 Job：都是 404 错误页", async () => {
    const page = requesterPage!;
    const missing = await page.goto("/requester/jobs/does-not-exist");
    expect(missing?.status()).toBe(404);
    await expect(
      page.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();

    // 别人的单：现建第二个 Requester 并用夹具给他发一张 Job；对
    // requester-1 必须和不存在的 jobId 一样 404，不带单子内容。
    const other = await repo.createUser({
      phone: OTHER_REQUESTER_PHONE,
      role: "requester",
    });
    const otherJob = await publishE2eJob(other.id);
    otherRequesterJobId = otherJob.id;
    const foreign = await page.goto(`/requester/jobs/${otherJob.id}`);
    expect(foreign?.status()).toBe(404);
    await expect(
      page.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
    await expect(page.getByText("E2E main flow job")).toHaveCount(0);
  });

  // #637 Browser check 第 2、3 步：发布页 ?from= 预填。预填只看
  // job.requesterId === user.id，不需要 Job 过期、也不提交表单，所以夹具
  // 发一张 requester-1 的 open 单即可。第 1 步（开工后放弃过期的详情页
  // 提示与「重新发布」链接）不在这里：夹具时间窗从明天起，推不到开工后
  //（同 #631 的限制），由 app/routes/requester.jobs.$jobId.test.ts 的
  // loader 用例与 requester.jobs.$jobId.render.test.tsx 的 render 用例覆盖。
  test("发布页 ?from=：本人的单预填，不存在的 id 与别人的单不预填（#637）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E republish source job");
    const tomorrowNz = (() => {
      const [y, m, d] = localDayKey(new Date()).split("-").map(Number);
      return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    })();

    // (a) 本人的单：标题、描述、价格、地址四字段与原单一致，日期仍是默认的明天。
    await page.goto(`/requester/jobs/new?from=${job.id}`);
    const title = page.getByLabel("Job title");
    await expect(title).toBeVisible();
    await expect(title).toHaveValue("E2E republish source job");
    await expect(page.getByLabel("Description")).toHaveValue(
      "Job published by the e2e main-flow fixture.",
    );
    await expect(page.getByLabel("Job price")).toHaveValue("120.00");
    await expect(page.getByLabel("Street address")).toHaveValue(
      "1 Smoke Test Lane",
    );
    await expect(page.getByLabel("Suburb")).toHaveValue("Mount Wellington");
    await expect(page.getByLabel("City")).toHaveValue("Auckland");
    await expect(page.getByLabel("Postcode")).toHaveValue("1060");
    await expect(page.getByLabel("Date", { exact: true })).toHaveValue(
      tomorrowNz,
    );

    // (b) 不存在的 id：页面正常渲染（200），标题输入框为空。
    const missing = await page.goto("/requester/jobs/new?from=not-a-real-id");
    expect(missing?.status()).toBe(200);
    await expect(title).toBeVisible();
    await expect(title).toHaveValue("");

    // (c) 别的 Requester 的单（上面 404 用例发的）：同样不预填。
    expect(otherRequesterJobId).not.toBe("");
    const foreign = await page.goto(
      `/requester/jobs/new?from=${otherRequesterJobId}`,
    );
    expect(foreign?.status()).toBe(200);
    await expect(title).toBeVisible();
    await expect(title).toHaveValue("");
  });

  // Organization 名义的 Job（#767 拆 2+3，票面 Browser check）：admin
  // Member（requester-1）打开详情页能看到单子与 Organization 名，改价、
  // 取消都以 onBehalfOf 生效；非成员打开同一个 URL 与不存在的 id 一样
  // 404。非成员用现建 Requester（独占一个 context，用完即关）：共享的
  // requester-1 是 admin Member，OTHER_REQUESTER_PHONE 已被上一个用例
  // 用掉（手机号唯一）。
  test("Organization 单详情：Member 打开并改价取消，非成员 404（#767）", async ({
    browser,
  }) => {
    const page = requesterPage!;
    const organization = await seedE2eOrganization();
    const orgJob = await publishE2eJob(
      organization.id,
      "E2E org detail job",
    );

    // admin Member 打开：标题、价格与 Organization 名都可见（不是 404）。
    const response = await page.goto(`/requester/jobs/${orgJob.id}`);
    expect(response?.status()).toBe(200);
    await expect(
      page.getByRole("heading", { name: "E2E org detail job" }),
    ).toBeVisible();
    // Organization 名一行：标签 + 组织名（span 单独成元素，直接断言它）。
    await expect(
      page.getByText("E2E Organization Ltd", { exact: true }),
    ).toBeVisible();

    // #986 剩余：同一详情页的 zh-CN 视角。标题与组织名是用户内容
    // （不随语言变），按钮换成中文；Organization 标签 en / zh-CN 都是
    // 「Organization」，不能用它区分语言，改断言「更新价格」。
    await switchLang(page, "zh-CN", `/requester/jobs/${orgJob.id}`);
    await expect(
      page.getByRole("heading", { name: "E2E org detail job" }),
    ).toBeVisible();
    await expect(
      page.getByText("E2E Organization Ltd", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "更新价格" }),
    ).toBeVisible();

    // 切回 en，不把语言偏好漏给后面的步骤。先用英文按钮断言确认页面
    // 已经是英文再往下改价：后面的 getByLabel / getByRole 都按英文文案
    // 找元素（写法同 #362 发布页那段）。
    await switchLang(page, "en", `/requester/jobs/${orgJob.id}`);
    await expect(
      page.getByRole("button", { name: "Update price" }),
    ).toBeVisible();

    // 改价到 NZ$110（onBehalfOf 生效）：价格明细按新价更新。
    await page.getByLabel("New job price").fill("110");
    await page.getByRole("button", { name: "Update price" }).click();
    await expect(
      page.getByText("Job price", { exact: true }).first().locator(".."),
    ).toContainText("NZ$110.00");

    // 取消（onBehalfOf 生效）：确认框出来后确认，等提交回合完成（退款卡
    // 只在 loader 重读到 cancelled 后出现；过早 goto 会打断提交 POST，
    // 写法同 #394 用例），再断言徽章。
    await page.getByRole("button", { name: "Cancel job" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel job" }).click();
    // 网关退款要等调度推进派发，刚取消时显示「Refund processing」（#1875）。
    await expect(
      page.getByText("Refund processing", { exact: true }),
    ).toBeVisible();
    await expectJobStatus(page, orgJob.id, "Cancelled");

    // 非成员：现建 Requester 打开同一个 URL，与不存在的 id 一样 404。
    await repo.createUser({ phone: "+64210000097", role: "requester" });
    const outsiderContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const outsiderPage = await outsiderContext.newPage();
    try {
      await login(outsiderPage, "+64210000097", "/");
      const denied = await outsiderPage.goto(
        `/requester/jobs/${orgJob.id}`,
      );
      expect(denied?.status()).toBe(404);
      await expect(
        outsiderPage.getByRole("heading", { name: "Page not found" }),
      ).toBeVisible();
      await expect(outsiderPage.getByText("E2E org detail job")).toHaveCount(0);
    } finally {
      await outsiderContext.close();
    }
  });

  // 未授权 Member 与组织单的改价（#1038 决定 B、#1137 拆 3/3）：普通成员
  // （付款上限为 NULL）打开组织工单详情页能看到改价表单（非成员是 404，
  // #767 已锁）；降价照常成功——命令层对降价不查上限，提交 302 回本页、
  // 价格更新、不冒 ErrorBoundary（票面「同一人降价照常成功」的页面视角）。
  // 加价方向的 403（未授权）/ 400（超本人上限）字段提示到不了 e2e：e2e
  // 跑的是生产构建，网关开关按 #520 关着，加价在进命令层之前就被 #590 的
  // 「加价不可用」前后端一致拦下（上面 #767 的改价是降价，不受此限）。
  // 这两条提示由单元测试（app/routes/requester.jobs.$jobId.test.ts，页面
  // 与 .data 两种请求）与 dev 环境的浏览器验收覆盖；这里顺带锁定成员
  // 视角的加价拦截与禁用提交，价格保持原样。
  test("Organization 单：未授权 Member 能打开改价表单，加价被网关开关拦下，降价照常（#1038 决定 B）", async ({
    browser,
  }) => {
    const organization = await seedE2eOrganization("E2E Gate Org Ltd");
    // 手机号避开 0…96（后面 #1065 免责退出的 Worker 用它，一场 e2e 手机
    // 号唯一）与 0…97/98/99（前面用例已占）。
    const member = await repo.createUser({
      phone: "+64210000095",
      role: "requester",
    });
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    const orgJob = await publishE2eJob(
      organization.id,
      "E2E org payment gate job",
    );

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210000095", "/");
      await page.goto(`/requester/jobs/${orgJob.id}`);
      await expect(
        page.getByRole("button", { name: "Update price" }),
      ).toBeVisible();

      // 加价方向：输入更高的价格立即出现「加价不可用」的字段提示、提交
      // 按钮禁用（客户端判定与 action 同一判定，成员视角同个人单），
      // 点不出去、价格不动。
      await page.getByLabel("New job price").fill("130");
      await expect(
        page.getByText(
          "Online payment isn't open yet, so the price can't be increased. You can lower the price or cancel the job.",
        ),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Update price" }),
      ).toBeDisabled();

      // 降价方向：未授权的普通成员降价不查上限（#1038 决定 B），提交
      // 成功回本页，价格明细按新价更新（写法同上面 #767 的改价）。
      await page.getByLabel("New job price").fill("110");
      await page.getByRole("button", { name: "Update price" }).click();
      await expect(
        page.getByText("Job price", { exact: true }).first().locator(".."),
      ).toContainText("NZ$110.00");
    } finally {
      await context.close();
    }
  });

  // 组织工单的照片对 Member 放行（#1182，票面 Browser check）：admin
  // Member（requester-1）打开 evidenceSubmitted 的组织工单详情页，验收块
  // 的开工前照片与完工照片经 /photos/:ref 真取回来（不是撕图占位，
  // naturalWidth > 0），en / zh-CN 各截一张。非成员与被移出后的 404 由
  // app/routes/photos.test.ts 覆盖（requester-1 是唯一 admin，移不出去）。
  test("组织工单详情：Member 的开工前与完工照片能加载（#1182）", async () => {
    const page = requesterPage!;
    const organization = await seedE2eOrganization("E2E Photo Org Ltd");
    const orgJob = await publishE2eJob(organization.id, "E2E org photo job");
    const assignment = await grabAndCheckIn("worker-1", orgJob.id);
    await submitEvidence("worker-1", assignment.id);

    const response = await page.goto(`/requester/jobs/${orgJob.id}`);
    expect(response?.status()).toBe(200);
    await expect(
      page.getByRole("heading", { name: "E2E org photo job" }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("heading", { level: 1 })
        .getByText("Evidence submitted", { exact: true }),
    ).toBeVisible();

    // 照片数量按夹具（checkIn 1 张开工前、submitEvidence 2 张完工）逐张
    // 等解码完成：src 是 /photos/:ref 且 naturalWidth > 0（照片路由对
    // Member 放行的端到端证明）。
    async function expectPhotosLoaded(locator: Locator, count: number) {
      await expect(locator).toHaveCount(count);
      for (const photo of await locator.all()) {
        await expect(photo).toBeVisible();
        await expect(photo).toHaveAttribute("src", /^\/photos\/[0-9a-f-]{36}$/);
        await expect
          .poll(() =>
            photo.evaluate((el) => (el as HTMLImageElement).naturalWidth),
          )
          .toBeGreaterThan(0);
      }
    }
    await expectPhotosLoaded(page.getByAltText("Before start"), 1);
    await expectPhotosLoaded(page.getByAltText("After completion"), 2);
    // 整页截图（e2e/support/screenshot.ts）：让标题、状态徽章、验收区块与
    // 两组照片都在图里。
    const fullScreenshot = (path: string) => fullPageScreenshot(page, path);
    await fullScreenshot("test-results/requester-1182-org-photos-en.png");

    // zh-CN 视角：同一页照片 alt 换成中文，同样真加载。
    await switchLang(page, "zh-CN", `/requester/jobs/${orgJob.id}`);
    await expectPhotosLoaded(page.getByAltText("开工前"), 1);
    await expectPhotosLoaded(page.getByAltText("完工后"), 2);
    await fullScreenshot("test-results/requester-1182-org-photos-zh-CN.png");

    // 切回 en，不把语言偏好漏给后面的步骤（写法同 #767 用例）。
    await switchLang(page, "en", `/requester/jobs/${orgJob.id}`);
    await expect(
      page.getByAltText("Before start", { exact: true }),
    ).toHaveCount(1);
  });

  test("worker-1 访问 /requester/jobs：403 错误页", async () => {
    const page = workerPage!;
    await login(page, WORKER_PHONE, "/");
    // error-pages.spec.ts 按字母序先跑，把 worker-1 的 users.lang 设成了
    // zh-CN；本票断言的是英文 403 文案，先走真实的 /lang action 切回英文
    //（support/lang 的原生表单提交）。
    await switchLang(page, "en");
    await expect(page.getByLabel("Language")).toBeVisible();

    const response = await page.goto("/requester/jobs");
    expect(response?.status()).toBe(403);
    await expect(
      page.getByRole("heading", { name: "You don't have access to this page" }),
    ).toBeVisible();
  });

  // Job 发布照片（#2266，票面 Browser check）：沙箱 / 生产构建发布不了
  // 新单（需要在线支付网关），Job 由 publishE2eJob 发、照片经 e2ePhotoStore
  // 放进 S3 桩再 saveJobPhotoRefs 挂到单上（与发布页保存照片同一个端口）。
  // requester-1 打开详情页：照片区块标题可见、区块里恰 1 张图且真加载；
  // 没照片的单：Description 在、照片区块标题不在。Org 成员 / Operator /
  // 其他 Requester 的放行矩阵由 app/routes/photos.test.ts 覆盖；Worker
  // 的放行规则（#2267）见下一个用例。
  test("Requester 详情页显示 Job 照片（#2266）", async () => {
    const page = requesterPage!;
    const photoJob = await publishE2eJob("requester-1", "E2E job photo job");
    const ref = await e2ePhotoStore().put(
      Uint8Array.from(PLACEHOLDER_PHOTO.buffer),
      "image/png",
    );
    await repo.saveJobPhotoRefs(photoJob.id, [ref]);

    const response = await page.goto(`/requester/jobs/${photoJob.id}`);
    expect(response?.status()).toBe(200);
    await expect(
      page.getByRole("heading", { name: "E2E job photo job" }),
    ).toBeVisible();
    const photosHeading = page.getByRole("heading", {
      name: "Photos",
      exact: true,
    });
    await expect(photosHeading).toBeVisible();
    const photos = photosHeading.locator("..").locator("img");
    await expect(photos).toHaveCount(1);
    await expect(photos.first()).toHaveAttribute("src", `/photos/${ref}`);
    await expect(photos.first()).toHaveAttribute("alt", "Job photo 1");
    await expect
      .poll(() =>
        photos
          .first()
          .evaluate((el) => (el as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
    await fullPageScreenshot(page, "test-results/requester-2266-job-photos.png");

    // 没照片的单：先断言页面主体（Description 标题）在，再断言照片区块不在。
    const plainJob = await publishE2eJob("requester-1", "E2E job without photos");
    await page.goto(`/requester/jobs/${plainJob.id}`);
    await expect(
      page.getByRole("heading", { name: "Description", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Photos", exact: true }),
    ).toHaveCount(0);
  });

  // Job 照片按 Job 可见性对 Worker 放行（#2267，#1492 拆 4/6）：沙箱 /
  // 生产构建发布不了新单，Job 由 publishE2eJob 发（requester-1、
  // general-repair、Mount Wellington），照片经 e2ePhotoStore 放进 S3 桩。
  // 现建一个 Worker（号码整场唯一；资料同 seed：常驻 Ōtāhuhu 半径 50km、
  // 全部 Category，见 WORKER3_PHONE 用例的说明），新 context 登录：
  // 开放阶段按抢单列表口径——可见 200 image/png；Service Area 改到
  // Christchurch、被 requester-1 Block 时都 404（与「不存在」同一个
  // 404），改回 / 解除后又是 200。Grab 后本单 Worker 200、worker-1（不是
  // 本单 Worker）404；取消后连本单 Worker 也 404，requester-1 仍 200。
  // 缺 Credential 一格由 app/routes/photos.test.ts 覆盖。
  test("Worker 按 Job 可见性取 Job 照片：开放可见 / 出 Service Area / 被 Block / Grab 后 / 取消后（#2267）", async ({
    browser,
  }) => {
    const job = await publishE2eJob("requester-1", "E2E worker job photo job");
    const ref = await e2ePhotoStore().put(
      Uint8Array.from(PLACEHOLDER_PHOTO.buffer),
      "image/png",
    );
    await repo.saveJobPhotoRefs(job.id, [ref]);
    const photoPath = `/photos/${ref}`;

    const viewer = await repo.createUser({
      phone: "+64210002267",
      role: "worker",
    });
    const profile = {
      userId: viewer.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    };
    await repo.saveWorkerProfile(profile);

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    const expectPhoto = async (target: Page, status: 200 | 404) => {
      const response = await target.request.get(photoPath);
      expect(response.status()).toBe(status);
      if (status === 200) {
        expect(response.headers()["content-type"]).toBe("image/png");
        expect((await response.body()).byteLength).toBe(
          PLACEHOLDER_PHOTO.buffer.byteLength,
        );
      }
    };
    try {
      await login(page, "+64210002267", "/worker/jobs");
      // 抢单列表能看到这张单——照片与列表同一套口径。
      await expect(
        page.locator(`a[href="/worker/jobs/${job.id}"]`),
      ).not.toHaveCount(0);
      await expectPhoto(page, 200);
      // 浏览器直接打开原图地址：200，渲染出图片。
      const navigation = await page.goto(photoPath);
      expect(navigation?.status()).toBe(200);
      expect(navigation?.headers()["content-type"]).toBe("image/png");

      // 出 Service Area：常驻改到 Christchurch → 404；改回 → 200。
      await repo.saveWorkerProfile({
        ...profile,
        homeSuburb: "Riccarton",
        homeCity: "Christchurch",
      });
      await expectPhoto(page, 404);
      await repo.saveWorkerProfile(profile);
      await expectPhoto(page, 200);

      // 被 Requester Block → 404；解除 → 200。
      await repo.setRequesterMark("requester-1", viewer.id, "block");
      await expectPhoto(page, 404);
      await repo.removeRequesterMark("requester-1", viewer.id);
      await expectPhoto(page, 200);

      // Grab 后：本单 Worker 200，worker-1（不是本单 Worker）404。
      await grab(viewer.id, job.id);
      await expectPhoto(page, 200);
      await expectPhoto(workerPage!, 404);

      // 取消后：连本单 Worker 也 404；本单 Requester 仍 200。
      await cancelE2eJob("requester-1", job.id);
      await expectPhoto(page, 404);
      await expectPhoto(requesterPage!, 200);
    } finally {
      await context.close();
    }
  });

  // Worker 的 Job 详情页显示照片（#2268，#1492 拆 5/6，票面 Browser
  // check）：Job 由 publishE2eJob 发（Mount Wellington），照片经
  // e2ePhotoStore 放进 S3 桩再 saveJobPhotoRefs。现建一个 Worker（号码
  // 整场唯一，资料同 #2267 用例），新 context 登录：带照片的开放单详情页
  // 有「Photos」区块、恰 1 张图（alt「Job photo 1」）且真加载；没照片的
  // 开放单先断言 Description 在、再断言没有照片区块；Grab 后本单 Worker
  // 仍看到照片。loader 判不可见时返回空 photoSrcs 由
  // app/routes/worker.jobs.$jobId.test.ts 覆盖。
  test("Worker 详情页显示 Job 照片：开放单有图 / 无照片单无区块 / Grab 后仍可见（#2268）", async ({
    browser,
  }) => {
    const photoJob = await publishE2eJob(
      "requester-1",
      "E2E worker detail photo job",
    );
    const ref = await e2ePhotoStore().put(
      Uint8Array.from(PLACEHOLDER_PHOTO.buffer),
      "image/png",
    );
    await repo.saveJobPhotoRefs(photoJob.id, [ref]);
    const plainJob = await publishE2eJob(
      "requester-1",
      "E2E worker detail plain job",
    );

    const viewer = await repo.createUser({
      phone: "+64210002268",
      role: "worker",
    });
    await repo.saveWorkerProfile({
      userId: viewer.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    const expectOnePhoto = async () => {
      const photosHeading = page.getByRole("heading", {
        name: "Photos",
        exact: true,
      });
      await expect(photosHeading).toBeVisible();
      const photos = photosHeading.locator("..").locator("img");
      await expect(photos).toHaveCount(1);
      await expect(photos.first()).toHaveAttribute("src", `/photos/${ref}`);
      await expect(photos.first()).toHaveAttribute("alt", "Job photo 1");
      await expect
        .poll(() =>
          photos
            .first()
            .evaluate((el) => (el as HTMLImageElement).naturalWidth),
        )
        .toBeGreaterThan(0);
    };
    try {
      await login(page, "+64210002268", `/worker/jobs/${photoJob.id}`);
      await expect(
        page.getByRole("heading", { name: "E2E worker detail photo job" }),
      ).toBeVisible();
      await expectOnePhoto();
      await fullPageScreenshot(page, "test-results/worker-2268-job-photos.png");

      // 没照片的开放单：页面主体在，照片区块不在。
      const response = await page.goto(`/worker/jobs/${plainJob.id}`);
      expect(response?.status()).toBe(200);
      await expect(
        page.getByRole("heading", { name: "Description", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", { name: "Photos", exact: true }),
      ).toHaveCount(0);

      // Grab 后本单 Worker 打开详情页仍看到照片。
      await grab(viewer.id, photoJob.id);
      await page.goto(`/worker/jobs/${photoJob.id}`);
      await expectOnePhoto();
    } finally {
      await context.close();
    }
  });

  // #1316：Organization 管理员的付款方式页，对象是 seed 建的演示
  // Organization（requester-1 当管理员；主链路的 "E2E Organization Ltd" 是
  // 另一个组织，按名字区分）。生产构建没配 Stripe 密钥：Worker 是 403
  //（角色门禁在前），管理员自己访问是 503（收款开关关闭）。未绑定 / 已绑定
  // 的正常态生产走不到，截图见浏览器验收。
  test("付款方式页：worker-1 访问 403，管理员在生产未配 Stripe 时 503（#1316）", async () => {
    const path = await demoOrganizationPaymentMethodPath();

    // Worker：上一步已登录、已切回英文。
    await expectPaymentMethodPageForbidden(workerPage!, path);

    // 管理员（requesterPage，英文）：收款开关关闭，loader 抛 503，root
    // 错误页照实显示状态码。
    const requester = requesterPage!;
    const adminResponse = await requester.goto(path);
    expect(adminResponse?.status()).toBe(503);
    await expect(requester.getByText("503", { exact: true })).toBeVisible();
    await expect(
      requester.getByRole("heading", { name: "Something went wrong" }),
    ).toBeVisible();
  });

  // #2177：Worker 打开「我的 Organization」列表页与 .data 都是 403。
  test("我的 Organization：worker-1 访问页面与 .data 都是 403（#2177）", async () => {
    await expectPaymentMethodPageForbidden(
      workerPage!,
      "/requester/organizations",
    );
    // #2178：注册页同样 403（页面与 .data）。
    await expectPaymentMethodPageForbidden(
      workerPage!,
      "/requester/organizations/new",
    );
  });

  // #2182（票面 Browser check）：Organization 名下 Job 列表页。新建一个
  // Organization（requester-1 管理员）再加一个 Member（手机号 …2182 整场
  // 唯一）：组织下还没单时显示空状态；以组织名义发一张单、Member 个人名下
  // 发一张、Demo Organization Ltd 名下发一张后，Member 从「我的
  // Organization」点该行的「Jobs」进 /requester/organizations/<id>/jobs，
  // 本组织那一行存在且唯一（标题链到详情页、带状态徽章与价格），另外两张
  // 不出现；点标题进 /requester/jobs/<jobId>。最后 worker-1（上面已登录、
  // 已切回英文）访问页面与 .data 都是 403。
  test("Organization Job 列表：Member 从列表页进入只看到本组织的单，空状态，worker-1 403（#2182）", async ({
    browser,
  }) => {
    const member = await repo.createUser({
      phone: "+64210002182",
      role: "requester",
    });
    const organization = await seedE2eOrganization("E2E Org Jobs Ltd");
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    const jobsPath = `/requester/organizations/${organization.id}/jobs`;

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210002182", jobsPath);
      await expect(
        page.getByRole("heading", { level: 1, name: "Organization jobs" }),
      ).toBeVisible();
      await expect(
        page.getByText("No jobs in this Organization yet"),
      ).toBeVisible();
      await expect(page.locator("table")).toHaveCount(0);

      const orgJob = await publishE2eJob(
        organization.id,
        "E2E org jobs list job",
      );
      const personalJob = await publishE2eJob(
        member.id,
        "E2E org jobs personal job",
      );
      const demoOrg = await demoOrganization();
      const otherOrgJob = await publishE2eJob(
        demoOrg.id,
        "E2E org jobs other org job",
      );

      await page.goto("/requester/organizations");
      const orgRow = page
        .locator("[data-organization-row]")
        .filter({ hasText: "E2E Org Jobs Ltd" });
      await expect(orgRow).toHaveCount(1);
      await orgRow.getByRole("link", { name: "Jobs" }).click();
      await expect(page).toHaveURL(new RegExp(`${jobsPath}$`));
      await expect(
        page.getByRole("heading", { level: 1, name: "Organization jobs" }),
      ).toBeVisible();

      const orgLink = page.locator(`a[href="/requester/jobs/${orgJob.id}"]`);
      await expect(orgLink).toHaveCount(1);
      await expect(orgLink).toHaveText("E2E org jobs list job");
      const row = page.getByRole("row").filter({ has: orgLink });
      await expect(
        row.getByText("Waiting for a worker", { exact: true }),
      ).toBeVisible();
      await expect(row.getByText("NZ$120.00", { exact: true })).toBeVisible();
      await expect(row.getByText("NZ$6.30", { exact: true })).toBeVisible();
      await expect(page.locator("tbody tr")).toHaveCount(1);
      await expect(
        page.locator(`a[href="/requester/jobs/${personalJob.id}"]`),
      ).toHaveCount(0);
      await expect(
        page.locator(`a[href="/requester/jobs/${otherOrgJob.id}"]`),
      ).toHaveCount(0);

      await orgLink.click();
      await expect(page).toHaveURL(new RegExp(`/requester/jobs/${orgJob.id}$`));
      await expect(
        page
          .getByRole("heading", { level: 1 })
          .getByText("E2E org jobs list job"),
      ).toBeVisible();
    } finally {
      await context.close();
    }

    await expectPaymentMethodPageForbidden(workerPage!, jobsPath);
  });

  // #2013（票面 Browser check）：Worker 打开 Operator「Worker」列表得 403
  //（页面与 .data）。worker-1 上面已登录、已切回英文。
  test("Worker 列表：worker-1 访问 /operator/workers 与 .data 都是 403（#2013）", async () => {
    const page = workerPage!;
    const response = await page.goto("/operator/workers");
    expect(response?.status()).toBe(403);
    await expect(
      page.getByRole("heading", { name: "You don't have access to this page" }),
    ).toBeVisible();
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    const dataResponse = await page.request.get(`${origin}/operator/workers.data`);
    expect(dataResponse.status()).toBe(403);
  });

  // #2015：Worker 打开 Operator 的 Ban 历史详情页同样 403（页面与 .data）。
  test("Ban 历史详情：worker-1 访问 /operator/workers/:id 与 .data 都是 403（#2015）", async () => {
    const page = workerPage!;
    const response = await page.goto("/operator/workers/worker-2");
    expect(response?.status()).toBe(403);
    await expect(
      page.getByRole("heading", { name: "You don't have access to this page" }),
    ).toBeVisible();
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    const dataResponse = await page.request.get(
      `${origin}/operator/workers/worker-2.data`,
    );
    expect(dataResponse.status()).toBe(403);
  });

  // #1319 / #1390：付款方式 action（intent=start / confirm / remove）的门禁，
  // 文档 POST 与页面实际发的 .data POST 都测。
  // - Worker：角色门禁在前，403。
  // - 跨站 POST（管理员会话）：带外站 Origin / Origin: null 的请求先被框架的
  //   CSRF 检查挡下（400），只断言 4xx（见 expectActionRejected）；框架放行、
  //   只能靠路由自己的同源校验（rejectCrossSitePost）挡的是「只带外站
  //   Referer」和「不带任何来源头」两种，必须是 403。这几种都用管理员发：
  //   去掉同源校验，请求会进到 action（start 得 503、confirm 得 400、remove
  //   在生产 e2e 的未绑定状态下直接成功），403 只能来自它。被拒的响应都
  //   不带 Set-Cookie。
  // - 管理员同源发 intent=start：生产构建没配 Stripe 密钥，收款开关关闭，
  //   action 返回 503（不建 Customer / SetupIntent 由路由测试锁住）。
  test("付款方式页：action（start / confirm / remove）的门禁——Worker 403、跨站 POST 被拒、开关关闭时 start 得 503（#1319、#1390）", async () => {
    const path = await demoOrganizationPaymentMethodPath();
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    const requester = requesterPage!;
    const crossSiteCases: Array<[string, Record<string, string>, "4xx" | 403]> =
      [
        ["外站 Origin", { Origin: "https://evil.example" }, "4xx"],
        ["Origin: null", { Origin: "null" }, "4xx"],
        ["只带外站 Referer", { Referer: "https://evil.example/" }, 403],
        ["不带任何来源头", {}, 403],
      ];

    for (const form of PAYMENT_METHOD_ACTION_FORMS) {
      for (const target of PAYMENT_METHOD_ACTION_TARGETS) {
        const label = `intent=${form.intent}${target}`;
        // Worker（上一步已登录、英文）。
        await expectActionRejected(
          workerPage!.request.post(`${origin}${path}${target}`, {
            form,
            headers: { Origin: origin },
            maxRedirects: 0,
          }),
          403,
          `Worker 同源 ${label}`,
        );

        // 管理员：跨站与缺同源证据的 POST。
        for (const [caseLabel, headers, expected] of crossSiteCases) {
          await expectActionRejected(
            requester.request.post(`${origin}${path}${target}`, {
              form,
              headers,
              maxRedirects: 0,
            }),
            expected,
            `管理员 ${caseLabel} ${label}`,
          );
        }
      }
    }

    // 管理员同源发 intent=start：收款开关关闭 → 503。文档 POST 由 root 错误
    // 页接住；.data POST 保留状态码，返回体是 action 返回的数据。
    const startDocument = await requester.request.post(`${origin}${path}`, {
      form: { intent: "start" },
      headers: { Origin: origin },
      maxRedirects: 0,
    });
    expect(startDocument.status()).toBe(503);
    expect(await startDocument.text()).toContain("Something went wrong");

    const startData = await requester.request.post(`${origin}${path}.data`, {
      form: { intent: "start" },
      headers: { Origin: origin },
      maxRedirects: 0,
    });
    expect(startData.status()).toBe(503);
    // 单次抓取的线格式（turbo-stream 的 JSON 数组）：只有 paymentsUnavailable
    // 一个字段，整个响应体里没有 clientSecret，所以整条比对。
    const payload: unknown = await startData.json();
    expect(payload).toEqual([{ _1: 2 }, "data", { _3: 4 }, "paymentsUnavailable", true]);

    // #1923：confirm 被命令层拒绝不再抛给错误页，按返回体回 { bindFailed:
    // true }、状态原样（形状不合法的 setupIntentId 在命令层是 403），页面
    // 留在原地提示「绑定失败」。返回体只有这个标记，不带任何 id。
    const confirmRejected = await requester.request.post(
      `${origin}${path}.data`,
      {
        form: { intent: "confirm", setupIntentId: "not a setup intent" },
        headers: { Origin: origin },
        maxRedirects: 0,
      },
    );
    expect(confirmRejected.status()).toBe(403);
    expect(await confirmRejected.json()).toEqual([
      { _1: 2 },
      "data",
      { _3: 4 },
      "bindFailed",
      true,
    ]);

    // 缺 setupIntentId 是请求体格式错误（#1923 决定 3），仍按 400 抛出，
    // 不算「绑定失败」：单次抓取的返回体是错误响应，不是 bindFailed 数据。
    const confirmMalformed = await requester.request.post(
      `${origin}${path}.data`,
      {
        form: { intent: "confirm" },
        headers: { Origin: origin },
        maxRedirects: 0,
      },
    );
    expect(confirmMalformed.status()).toBe(400);
    const malformedText = await confirmMalformed.text();
    expect(malformedText).toContain("ErrorResponse");
    expect(malformedText).not.toContain("bindFailed");
  });

  // #829：worker-1 已登录时直接 POST 地址查询资源路由，requireRole 挡成 403。
  test("地址查询资源路由：worker-1 直接 POST 得 403（#829）", async () => {
    const page = workerPage!;
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    const response = await page.request.post("/requester/address-lookup", {
      form: { intent: "suggest", q: "Queen St" },
      headers: { Origin: origin },
    });
    expect(response.status()).toBe(403);
  });

  // 账号页（#1030，Worker）：三个角色共用一页，Worker 外壳也能打开，
  // 姓名为空（种子账号没填，且 Requester 用例结束时已清空）。
  test("账号页：Worker 外壳打开，姓名输入框为空（#1030）", async () => {
    const page = workerPage!;
    await page.goto("/account");
    await expect(
      page.getByText(
        "Your display name is optional and only visible to you and Operators.",
      ),
    ).toBeVisible();
    await expect(page.getByLabel("Display name")).toHaveValue("");
    // 外壳是 Worker 的：Worker 导航里有「Earnings」入口（Requester /
    // Operator 外壳都没有）。
    await expect(
      page
        .getByRole("navigation", { name: "Worker main navigation" })
        .getByRole("link", { name: "Earnings" }),
    ).toBeVisible();
  });

  // Worker 侧（#235，票面 Browser check）：可抢列表 → 详情抢单 → Assignment
  // 详情 → 列表消失 → worker-2 看「已被抢走」→ requester 打开 worker 区 403。
  // 夹具发过两张同名单（本单与「别的 Requester」那张，标题都是
  // E2E main flow job），列表断言用卡片链接的 href 区分。
  test("worker-1 可抢列表：有夹具发布的 Job，卡片上没有抢单按钮", async () => {
    const page = workerPage!;
    await page.goto("/worker/jobs");

    const card = page.locator(`a[href="/worker/jobs/${jobId}"]`);
    await expect(card).toBeVisible();
    await expect(card).toContainText("E2E main flow job");
    await expect(card).toContainText("NZ$120.00");
    // Requester 评分（#490，票面 Browser check）：夹具没有评分，卡片
    // 第三行显示「暂无评分」；有评分的展示走路由与渲染测试。
    await expect(card).toContainText("No ratings yet");
    // 卡片是整卡链接，不带抢单按钮（抢单只在详情页底部操作栏）。
    await expect(card.getByRole("button")).toHaveCount(0);
  });

  // 抢单列表实时更新（#2194，#1108 拆 4/5，票面 Browser check）：列表页连
  // /worker/job-list-events（200、text/event-stream），首次 open 不重新加载；
  // 1 秒内三次 pg_notify('job_opened') 只多一条 /worker/jobs.data；
  // visibilityState 变 hidden 时关掉连接、后台期间的通知不加载，变回
  // visible 建新连接并多一条（#2250）。另开一个同 context 的标签页（共用
  // worker-1 的会话），用 init script 包一层 EventSource 记录 open 次数和
  // 实例——只有连上之后发的通知才会推到这条连接。
  // 无头浏览器切标签不改 visibilityState，所以直接改属性并派发事件。
  //
  // 「不该加载」的计数不能动作后立刻读（request 事件异步送回，改坏了也可能
  // 读到旧值）：每条都等后一个正向动作发出的请求到达再用 expect.poll 断言
  // 总数恰好为 N。同一页面的 request 事件按发出顺序送达，后一个请求的事件
  // 到了，之前多出来的请求事件一定已经在 dataRequests 里。后一个请求按记录
  // 时刻认（晚于正向动作开始的时刻），不会被多出来的那条冒充。
  test("worker-1 可抢列表：收到变化信号防抖后重新加载一次，切到后台断开、切回前台重连再加载一次（#2194、#2250）", async () => {
    const page = await workerPage!.context().newPage();
    try {
      await page.addInitScript(() => {
        const w = window as unknown as {
          __jobListOpens: number;
          __jobListSources: EventSource[];
          EventSource: typeof EventSource;
        };
        w.__jobListOpens = 0;
        w.__jobListSources = [];
        const Native = w.EventSource;
        w.EventSource = class extends Native {
          constructor(url: string | URL, init?: EventSourceInit) {
            super(url, init);
            w.__jobListSources.push(this);
            this.addEventListener("open", () => {
              w.__jobListOpens += 1;
            });
          }
        };
      });
      const dataRequests: { url: string; at: number }[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/worker/jobs.data") {
          dataRequests.push({ url: request.url(), at: Date.now() });
        }
      });
      // 等一条在 since 之后记录到的 .data 请求（正向动作发出的那条）。
      const waitForDataSince = (since: number) =>
        expect
          .poll(() => dataRequests.filter((entry) => entry.at >= since).length)
          .toBeGreaterThanOrEqual(1);

      const [events] = await Promise.all([
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === "/worker/job-list-events",
        ),
        page.goto("/worker/jobs"),
      ]);
      expect(events.status()).toBe(200);
      expect(events.headers()["content-type"]).toContain("text/event-stream");
      await expect(
        page.locator(`a[href="/worker/jobs/${jobId}"]`),
      ).toBeVisible();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as unknown as { __jobListOpens: number }).__jobListOpens,
          ),
        )
        .toBe(1);

      // 1 秒内三次变化信号 → 防抖后恰好一条 .data；同时锁住首次 open 不触发
      // 重新加载（否则总数是 2）。防抖那条最早在最后一次通知后 1 秒发出，
      // 按「通知发完 + 半个防抖窗口」认它：首次 open 若误触发，那条在通知
      // 之前就发了，认不成它。
      for (let i = 0; i < 3; i += 1) {
        await pool.query("select pg_notify('job_opened', 'e2e')");
      }
      await waitForDataSince(Date.now() + 500);
      await expect.poll(() => dataRequests.length).toBe(1);

      const setVisibility = (state: "hidden" | "visible") =>
        page.evaluate((value) => {
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            get: () => value,
          });
          document.dispatchEvent(new Event("visibilitychange"));
        }, state);

      const readSources = () =>
        page.evaluate(() =>
          (
            window as unknown as { __jobListSources: EventSource[] }
          ).__jobListSources.map((source) => source.readyState),
        );

      // 变 hidden：唯一的连接被关掉（CLOSED = 2），后台期间再来的变化信号
      // 没有连接接收。
      await setVisibility("hidden");
      await expect.poll(readSources).toEqual([2]);
      await pool.query("select pg_notify('job_opened', 'e2e')");

      // 变回 visible：建第二条连接、补一次重新加载；新连接的首次 open 不再
      // 加载。
      const visibleSince = Date.now();
      await setVisibility("visible");
      await waitForDataSince(visibleSince);
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as unknown as { __jobListOpens: number }).__jobListOpens,
          ),
        )
        .toBe(2);
      await expect.poll(readSources).toEqual([2, 1]);

      // 同步点：新连接上再来一次信号，等它防抖后的那条到达，总数恰好 3
      // （1 防抖 + 1 切回前台 + 1 这次）。hidden 没关连接时后台那次通知会
      // 多一条，新连接首次 open 误触发也会多一条，都会是 4；它们都比这条
      // 早发出，不会被后来的重新加载取消掉。
      await pool.query("select pg_notify('job_opened', 'e2e')");
      await waitForDataSince(Date.now() + 500);
      await expect.poll(() => dataRequests.length).toBe(3);
      await expect(
        page.locator(`a[href="/worker/jobs/${jobId}"]`),
      ).toBeVisible();
    } finally {
      await page.close();
    }
  });

  // 大约距离（#1828，票面 Browser check）+ 取货 / 送达区域（#2429，ADR
  // 0019）：worker-1 常驻 Ōtāhuhu，普通单取货 Mount Wellington——suburb
  // 中心点估算约 3.48 km，卡片「~3 km」；送货单取货 Mount Wellington、
  // 送达 Ponsonby（约 11.31 km），卡片写明「to pickup」并另显示
  //「Pickup to drop-off ~11 km」，区域级标明「Pickup: … → Drop-off: …」，
  // 街道门牌、邮编与 Pickup Reference 仍不下发。
  // 数值口径以 app/core/job-distance.test.ts 为准。两张单验完即取消，
  // 不影响后面按列表断言的用例。
  test("worker-1 可抢列表与详情：卡片与详情页显示大约距离与取货 / 送达区域、取货到送达距离，中英文（#1828、#2429、#2430）", async () => {
    // 两张单都在本用例里发（写法同下面的排序用例）：普通单默认取货
    // Mount Wellington（离常驻 Ōtāhuhu 约 3.5 km）。不借用前面的夹具
    // jobId——单跑（--grep）时那个用例没跑，jobId 是空串。
    const normalJob = await publishE2eJob(
      "requester-1",
      "E2E distance normal job",
    );
    const deliveryJob = await publishE2eJob(
      "requester-1",
      "E2E distance delivery job",
      "delivery",
    );
    const page = workerPage!;
    try {
      await page.goto("/worker/me");
      // 单跑（--grep）时前面的登录步骤没跑，这里补登录（写法同下面
      // #2453 用例）：没会话时 /worker/me 会重定向到登录页，Worker
      // 导航不存在，clickNav 会空等。
      if (page.url().includes("/login")) {
        await login(page, WORKER_PHONE, "/worker/me");
      }
      await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
      await expect(page).toHaveURL(/\/worker\/jobs$/);

      const card = page.locator(`a[href="/worker/jobs/${normalJob.id}"]`);
      await expect(card).toHaveCount(1);
      await expect(card).toContainText("~3 km");
      await expect(card).not.toContainText("to pickup");
      await expect(card).not.toContainText("Pickup to drop-off");

      const deliveryCard = page.locator(
        `a[href="/worker/jobs/${deliveryJob.id}"]`,
      );
      await expect(deliveryCard).toHaveCount(1);
      // 取货 / 送达区域（#2429，ADR 0019）：卡片标明两段区域，取货段
      // 含取货 suburb / 城市，送达段含放开的送达 suburb / 城市。
      await expect(deliveryCard).toContainText(
        "Pickup: Mount Wellington, Auckland",
      );
      await expect(deliveryCard).toContainText("Drop-off: Ponsonby, Auckland");
      await expect(deliveryCard).toContainText("~3 km to pickup");
      await expect(deliveryCard).toContainText("Pickup to drop-off ~11 km");
      // 街道门牌、Pickup Reference 仍是 restricted：SSR HTML（含 loader
      // 数据）里没有（送达区域本身已放开，见上面的卡片断言）。
      const content = await page.content();
      expect(content).not.toContain("128 Ponsonby Road");
      expect(content).not.toContain("PM-48213");
      // #2428（ADR 0019）+ #2429：命令层放开送达 suburb / city，列表卡片
      // 已显示送达区域；客户端导航拉的列表与详情 loader 数据里仍没有送达
      // 街道门牌、邮编和 Pickup Reference（详情页的显示由 #2430 接上）。
      for (const path of [
        "/worker/jobs.data",
        `/worker/jobs/${deliveryJob.id}.data`,
      ]) {
        const data = await page.evaluate(
          (url) => fetch(url).then((response) => response.text()),
          path,
        );
        // 先确认拿到的是这张单的 loader 数据，再断言没有受限字段。
        expect(data).toContain("E2E distance delivery job");
        expect(data).not.toContain("128 Ponsonby Road");
        expect(data).not.toContain("PM-48213");
        expect(data).not.toContain('"1011"');
      }

      // 详情页（#2430，ADR 0019）：送货单地点行标明「Pickup」，另有送达
      // 区域与取货到送达距离两行；按 data-testid 逐个元素断言。页面与
      // 详情 loader 数据（上面的 .data 循环）都没有送达街道门牌、邮编和
      // Pickup Reference。
      await page.goto(`/worker/jobs/${deliveryJob.id}`);
      await expect(page.getByTestId("job-pickup-area")).toHaveText(
        "Pickup: Mount Wellington, Auckland",
      );
      await expect(page.getByTestId("job-dropoff-area")).toHaveText(
        "Drop-off: Ponsonby, Auckland",
      );
      await expect(page.getByTestId("job-pickup-to-dropoff")).toHaveText(
        "Pickup to drop-off ~11 km",
      );
      const detailContent = await page.content();
      expect(detailContent).not.toContain("128 Ponsonby Road");
      expect(detailContent).not.toContain("PM-48213");
      expect(detailContent).not.toContain("dropoffPostcode");
      // 非送货单详情：地点照旧，没有取货标签、送达行和取货到送达距离。
      await page.goto(`/worker/jobs/${normalJob.id}`);
      await expect(page.getByText("Mount Wellington, Auckland")).toBeVisible();
      await expect(page.getByTestId("job-pickup-area")).toHaveCount(0);
      await expect(page.getByTestId("job-dropoff-area")).toHaveCount(0);
      await expect(page.getByTestId("job-pickup-to-dropoff")).toHaveCount(0);

      await switchLang(page, "zh-CN", "/worker/jobs");
      await expect(card).toContainText("约 3 km");
      await expect(deliveryCard).toContainText("约 3 km 到取货点");
      await expect(deliveryCard).toContainText("取货到送达约 11 km");
      // #2429：中文界面标明取货 / 送达区域，没有英文标签残留。
      await expect(deliveryCard).toContainText(
        "取货：Mount Wellington, Auckland",
      );
      await expect(deliveryCard).toContainText("送达：Ponsonby, Auckland");
      // #2430：中文详情页同样三行，没有英文标签残留。
      await page.goto(`/worker/jobs/${deliveryJob.id}`);
      await expect(page.getByTestId("job-pickup-area")).toHaveText(
        "取货：Mount Wellington, Auckland",
      );
      await expect(page.getByTestId("job-dropoff-area")).toHaveText(
        "送达：Ponsonby, Auckland",
      );
      await expect(page.getByTestId("job-pickup-to-dropoff")).toHaveText(
        "取货到送达约 11 km",
      );
    } finally {
      await switchLang(page, "en", "/worker/jobs");
      await cancelE2eJob("requester-1", normalJob.id);
      await cancelE2eJob("requester-1", deliveryJob.id);
    }
  });

  // 抢单页地图打底（#2453、#2455）：可抢列表 loader 的开放单行带取货
  // suburb 中心点 pickupCenter、送货行再带送达 suburb 中心点
  // dropoffCenter（#2455，ADR 0019 放开送达区域之后），返回值带常驻区域
  // 中心点 homeCenter（worker-1 常驻 Ōtāhuhu）。坐标来自 suburb 中心点
  // 大表，不是 Job 的门牌坐标：给送货单补上与中心点不同的四个坐标，断言
  // 行值等于 lookupSuburb 现算的中心点，loader 数据里不出现门牌坐标；
  // 详情页 loader 不带这些字段。读的是客户端路由的 loaderData（.data
  // 同源）。
  test("worker-1 可抢列表 loader：开放单行带取货 suburb 中心点、送货行带送达 suburb 中心点，带常驻区域中心点，不是门牌坐标（#2453、#2455）", async () => {
    const job = await publishE2eJob(
      "requester-1",
      "E2E pickup center delivery job",
      "delivery",
    );
    const doorCoords = {
      addressLat: -36.912345,
      addressLng: 174.678901,
      dropoffLat: -36.851234,
      dropoffLng: 174.763321,
    };
    await setJobCoords(job.id, doorCoords);
    const pickupCenter = lookupSuburb("Mount Wellington", "Auckland");
    const homeCenter = lookupSuburb("Ōtāhuhu", "Auckland");
    const dropoffCenter = lookupSuburb("Ponsonby", "Auckland");
    expect(pickupCenter).toBeDefined();
    expect(homeCenter).toBeDefined();
    expect(dropoffCenter).toBeDefined();
    const page = workerPage!;
    type Center = { lat: number; lng: number };
    type ListData = {
      homeCenter: Center | null;
      rows: { id: string; pickupCenter?: Center; dropoffCenter?: Center }[];
    };
    const loaderData = (routeId: string) =>
      page.evaluate(
        (id) =>
          (
            window as unknown as {
              __reactRouterDataRouter?: {
                state: { loaderData: Record<string, unknown> };
              };
            }
          ).__reactRouterDataRouter?.state.loaderData[id] ?? null,
        routeId,
      );
    try {
      await page.goto("/worker/jobs");
      // 单跑（--grep）时前面的登录步骤没跑，这里补登录。
      if (page.url().includes("/login")) {
        await login(page, WORKER_PHONE, "/worker/jobs");
      }
      await expect(page).toHaveURL(/\/worker\/jobs$/);
      const card = page.locator(`a[href="/worker/jobs/${job.id}"]`);
      await expect(card).toHaveCount(1);
      await expect(card).toContainText("~3 km to pickup");

      // 等 hydrate 完成、客户端路由拿到 loaderData。
      await expect.poll(() => loaderData("routes/worker.jobs")).not.toBeNull();
      const data = (await loaderData("routes/worker.jobs")) as ListData;
      expect(data.homeCenter).toEqual(homeCenter);
      const rows = data.rows.filter((row) => row.id === job.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].pickupCenter).toEqual(pickupCenter);
      // 列表里每一行都带中心点（可见性已要求 suburb 查得到，ADR 0009）。
      for (const row of data.rows) {
        expect(row).toHaveProperty("pickupCenter");
      }
      const serialized = JSON.stringify(data);
      for (const value of Object.values(doorCoords)) {
        expect(serialized).not.toContain(String(value));
      }
      // 送货行带送达 suburb 中心点（#2455，ADR 0019）：行值等于 suburb
      // 中心点大表现算值，不是送达门牌坐标（上面 serialized 的循环已挡
      // dropoffLat / dropoffLng）。
      expect(rows[0].dropoffCenter).toEqual(dropoffCenter);

      // 详情页 loader 不带 pickupCenter / homeCenter。
      await page.goto(`/worker/jobs/${job.id}`);
      await expect
        .poll(() => loaderData("routes/worker.jobs.$jobId"))
        .not.toBeNull();
      const detail = (await loaderData("routes/worker.jobs.$jobId")) as Record<
        string,
        unknown
      >;
      expect(detail).not.toHaveProperty("pickupCenter");
      expect(detail).not.toHaveProperty("homeCenter");
    } finally {
      await cancelE2eJob("requester-1", job.id);
    }
  });

  // 排序切换（#1829，票面验收标准 3）：worker-1 常驻 Ōtāhuhu，先发
  // Mount Wellington 单、再发 Ōtāhuhu 单（后发布 → 开始更晚、距离更近
  // <1 km）——默认按开始时间 Mt Wellington 在前，按距离反过来。列表里
  // 还有别的用例留下的单，只比较这两张卡（按 href 定位）的相对顺序。
  // 用完取消，不影响后面按列表断言的用例。
  test("worker-1 可抢列表：按开始时间 / 按距离切换，URL 记住选择（#1829）", async () => {
    const farJob = await publishE2eJob(
      "requester-1",
      "E2E sort by distance far job",
    );
    const nearJob = await publishE2eJob(
      "requester-1",
      "E2E sort by distance near job",
      "general-repair",
      undefined,
      undefined,
      { suburb: "Ōtāhuhu", city: "Auckland" },
    );
    const page = workerPage!;
    /** 卡片列表（ul 里的整卡链接）按文档顺序的 href：外壳导航的 Jobs
     *  项 href 是 /worker/jobs（不带 /<id>），不会混进来。 */
    const cardHrefs = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("ul a[href^='/worker/jobs/']")].map(
          (a) => a.getAttribute("href"),
        ),
      );
    /** first 在 second 之前的文档序距离（负数=在前，都缺位时报错重试）。 */
    const orderGap = async (first: string, second: string) => {
      const hrefs = await cardHrefs();
      const at = (id: string) => hrefs.indexOf(`/worker/jobs/${id}`);
      expect(at(first)).toBeGreaterThanOrEqual(0);
      expect(at(second)).toBeGreaterThanOrEqual(0);
      return at(first) - at(second);
    };
    try {
      await page.goto("/worker/me");
      await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
      await expect(page).toHaveURL(/\/worker\/jobs$/);

      // zh-CN 下卡片显示「约 N km」（<1 km 不带「约」，见 distance-format）。
      await switchLang(page, "zh-CN", "/worker/jobs");
      const farCard = page.locator(`a[href="/worker/jobs/${farJob.id}"]`);
      const nearCard = page.locator(`a[href="/worker/jobs/${nearJob.id}"]`);
      await expect(farCard).toHaveCount(1);
      await expect(nearCard).toHaveCount(1);
      await expect(nearCard).toContainText("<1 km");
      await expect(farCard).toContainText("约 3 km");
      // 默认按开始时间：先发布的远单在前。
      await expect.poll(() => orderGap(farJob.id, nearJob.id)).toBeLessThan(0);

      // 选「距离」：URL 变成 ?sort=distance，顺序反过来（由近到远）。
      await chooseJobSort(page, "zh-CN", "distance");
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
      await expect.poll(() => orderGap(nearJob.id, farJob.id)).toBeLessThan(0);
      // 选中项跟 URL 走（#2621 拆 2/4：排序由链接改成下拉）。
      await expect(jobSortSelect(page, "zh-CN")).toHaveValue("distance");

      // 刷新后仍是按距离：URL、顺序、选中项都不丢（选择只记在 URL）。
      await page.reload();
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
      await expect.poll(() => orderGap(nearJob.id, farJob.id)).toBeLessThan(0);
      await expect(jobSortSelect(page, "zh-CN")).toHaveValue("distance");

      // 选「开始时间」回默认项：URL 带 ?sort=start（原生 GET 表单会把
      // 默认值也写进 URL，行为固定在测试里；服务端 parseJobSort 照常
      // 解析），顺序恢复按开始时间，选中项换回来。
      await chooseJobSort(page, "zh-CN", "start");
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=start$/);
      await expect.poll(() => orderGap(farJob.id, nearJob.id)).toBeLessThan(0);
      await expect(jobSortSelect(page, "zh-CN")).toHaveValue("start");
    } finally {
      await switchLang(page, "en", "/worker/jobs");
      await cancelE2eJob("requester-1", farJob.id);
      await cancelE2eJob("requester-1", nearJob.id);
    }
  });

  // 列表 / 地图切换（#2574）：默认列表高亮、URL 不带 view；点「Map」进
  // ?view=map、卡片列表不渲染；刷新不丢；切排序保留 view、切视图保留
  // sort；点「List」回默认地址、卡片回来；zh-CN 下切换项是「列表」「地
  // 图」。e2e/run.ts 固定给 e2e 服务配了 LINZ_BASEMAPS_API_KEY（#2575），
  // 所以这里实际走地图容器分支：断言容器里恰好一个指向 LINZ 署名页的
  // 「CC BY 4.0」链接。没配 key 的「Map unavailable」降级分支在 e2e 里
  // 不再走到，降级提示由 app/routes/worker.jobs.render.test.tsx 覆盖。本用
  // 例用一张单（空列表也显示切换条，#2575 起）。
  test("worker-1 可抢列表：列表 / 地图切换，URL 记住视图并与排序互相保留（#2574）", async () => {
    const job = await publishE2eJob("requester-1", "E2E map view toggle job");
    const page = workerPage!;
    // run.ts 固定配了假底图 key，点「Map」会请求 LINZ 瓦片：一律挡掉，
    // 不连外网（#2614 代理验收）。
    const blockTiles = (route: { abort(): Promise<void> }) => route.abort();
    await page.route("https://basemaps.linz.govt.nz/**", blockTiles);
    const card = page.locator(`ul a[href="/worker/jobs/${job.id}"]`);
    const viewNav = page.getByRole("navigation", { name: "View", exact: true });
    const listLink = viewNav.getByRole("link", { name: "List", exact: true });
    const mapLink = viewNav.getByRole("link", { name: "Map", exact: true });
    /** 地图视图的两种状态恰好出现一种，并按出现的那种断言内容。 */
    const expectMapView = async () => {
      await expect(card).toHaveCount(0);
      const frame = page.getByTestId("job-map");
      const unavailable = page.getByTestId("job-map-unavailable");
      await expect(frame.or(unavailable)).toHaveCount(1);
      if ((await frame.count()) === 1) {
        const links = frame.locator(
          'a[href="https://www.linz.govt.nz/linz-copyrights"]',
        );
        await expect(links).toHaveCount(1);
        await expect(links).toHaveText("CC BY 4.0");
        await expect(page.getByTestId("job-map-attribution")).toContainText(
          "© Toitū Te Whenua LINZ",
        );
      } else {
        await expect(
          unavailable.getByText("Map unavailable", { exact: true }),
        ).toBeVisible();
      }
    };
    try {
      await page.goto("/worker/me");
      await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
      await expect(page).toHaveURL(/\/worker\/jobs$/);
      await expect(card).toHaveCount(1);
      await expect(listLink).toHaveAttribute("aria-current", "page");
      await expect(mapLink).not.toHaveAttribute("aria-current", "page");

      // 点「Map」：?view=map，卡片不再显示，地图视图（降级或容器）出现。
      await mapLink.click();
      await expect(page).toHaveURL(/\/worker\/jobs\?view=map$/);
      await expect(mapLink).toHaveAttribute("aria-current", "page");
      await expectMapView();

      // 刷新后仍是地图视图（选择只记在 URL）。
      await page.reload();
      await expect(page).toHaveURL(/\/worker\/jobs\?view=map$/);
      await expect(mapLink).toHaveAttribute("aria-current", "page");
      await expectMapView();

      // 切「Distance」排序：URL 同时带 sort 与 view；视图切换项保留 sort。
      await chooseJobSort(page, "en", "distance");
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance&view=map$/);
      await expectMapView();
      await expect(listLink).toHaveAttribute(
        "href",
        "/worker/jobs?sort=distance",
      );

      // 点「List」：回到列表、保留 sort，卡片回来；再切回默认排序，地址
      // 不带任何参数（默认值不写进 URL）。
      await listLink.click();
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
      await expect(card).toHaveCount(1);
      await expect(listLink).toHaveAttribute("aria-current", "page");
      // 切回默认排序：URL 带 ?sort=start（原生 GET 表单会把默认值也写进
      // URL，行为固定在测试里，#2627）。
      await chooseJobSort(page, "en", "start");
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=start$/);
      await expect(card).toHaveCount(1);

      // 非法值（全角近形字符）回落列表。
      await page.goto("/worker/jobs?view=%EF%BD%8D%EF%BD%81%EF%BD%90");
      await expect(card).toHaveCount(1);
      await expect(listLink).toHaveAttribute("aria-current", "page");

      // zh-CN：切换项为「列表」「地图」，当前项仍是列表。
      await switchLang(page, "zh-CN", "/worker/jobs");
      const zhNav = page.getByRole("navigation", { name: "视图", exact: true });
      await expect(
        zhNav.getByRole("link", { name: "列表", exact: true }),
      ).toHaveAttribute("aria-current", "page");
      await expect(
        zhNav.getByRole("link", { name: "地图", exact: true }),
      ).toHaveAttribute("href", "/worker/jobs?view=map");
    } finally {
      await switchLang(page, "en", "/worker/jobs");
      await page.unroute("https://basemaps.linz.govt.nz/**", blockTiles);
      await cancelE2eJob("requester-1", job.id);
    }
  });

  // 地图本体（#2575 Browser check）：列表视图和其他页面不加载 leaflet，
  // 切到地图后才加载。e2e/run.ts 固定给 e2e 服务配了假 key
  // LINZ_BASEMAPS_API_KEY=e2e-test-key（门槛和 CI 都走地图分支，不读
  // .env），瓦片请求在本用例里用 page.route 挡掉、不连外网。接着断言：
  // Leaflet 容器、Mount Wellington 聚合点的数字等于
  // 列表里该区域的单数、点开后弹出框里的卡片与列表同一份距离文案、半径
  // 按钮切换选中态、点弹出卡片进详情能看到抢单按钮。另发一张别的
  // suburb（Remuera）、别的大类（house-cleaning）的单，断言两个标注的
  // 类型标识不同、aria-label 各自以大类名结尾（#2726）。
  test("worker-1 可抢列表：地图按需加载 Leaflet、suburb 聚合点与弹出卡片（#2575）", async () => {
    const jobA = await publishE2eJob("requester-1", "E2E map cluster job A");
    const jobB = await publishE2eJob("requester-1", "E2E map cluster job B");
    // #2726：Remuera 在 e2e 里没人用过；house-cleaning 不在
    // licensedTrades 里，发布不会强制带证件要求（worker 没有有效证件也
    // 看得到这张单）。
    const jobR = await publishE2eJob(
      "requester-1",
      "E2E map cluster job R",
      "house-cleaning",
      undefined,
      undefined,
      { suburb: "Remuera", city: "Auckland" },
    );
    let jobC: { id: string } | null = null;
    const page = workerPage!;
    const originalViewport = page.viewportSize();
    const leafletRequests: string[] = [];
    const onRequest = (request: { url(): string }) => {
      if (/leaflet|maplibre|job-map-view/i.test(request.url())) {
        leafletRequests.push(request.url());
      }
    };
    page.on("request", onRequest);
    // 底图矢量样式 / 瓦片、桥接插件的加载全程不许抛未捕获错误（#2635：
    // style 请求被挡退回栅格，页面不报错、不崩）。页面里其他模块本来的
    // 未捕获错误也会被一起抓出来。
    const pageErrors: string[] = [];
    const onPageError = (error: Error) => {
      pageErrors.push(error.message);
    };
    page.on("pageerror", onPageError);
    // 底图瓦片（LINZ）一律挡掉：假 key 拿不到瓦片，也不依赖外网。
    const blockTiles = (route: { abort(): Promise<void> }) => route.abort();
    await page.route("https://basemaps.linz.govt.nz/**", blockTiles);
    try {
      // 其他页面与列表视图：不请求含 leaflet 的 chunk。
      await page.goto("/worker/me");
      // 顶栏和正文各有一个「My settings」标题，等正文那个出现。
      await expect(
        page.getByRole("heading", { name: "My settings", exact: true }).last(),
      ).toBeVisible();
      await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
      await expect(page).toHaveURL(/\/worker\/jobs$/);
      const cardA = page.locator(`ul a[href="/worker/jobs/${jobA.id}"]`);
      const cardB = page.locator(`ul a[href="/worker/jobs/${jobB.id}"]`);
      await expect(cardA).toHaveCount(1);
      await expect(cardB).toHaveCount(1);
      await page.waitForLoadState("networkidle");
      expect(leafletRequests).toEqual([]);

      // 列表里的距离文案与 Mount Wellington 取货单数（弹出框要对得上）。
      // 标题 / 价格也在这里按字符串记下：切到地图后列表卸载（视图互斥），
      // 不能再回列表定位取文本（#2637）。
      const distanceA = await cardA.getByTestId("job-distance").innerText();
      const distanceB = await cardB.getByTestId("job-distance").innerText();
      const titleA = await cardA.getByRole("heading").innerText();
      const priceA = await cardA.getByTestId("job-price").innerText();
      const titleB = await cardB.getByRole("heading").innerText();
      const mwCount = await page
        .locator("ul a[href^='/worker/jobs/']")
        .filter({ hasText: "Mount Wellington, Auckland" })
        .count();
      expect(mwCount).toBeGreaterThanOrEqual(2);

      const viewNav = page.getByRole("navigation", { name: "View", exact: true });
      await viewNav.getByRole("link", { name: "Map", exact: true }).click();
      await expect(page).toHaveURL(/\/worker\/jobs\?view=map$/);
      const frame = page.getByTestId("job-map");
      await expect(page.getByTestId("job-map-unavailable")).toHaveCount(0);

      // 切到地图后才加载 Leaflet，容器与署名出现。
      await expect(frame.locator(".leaflet-container")).toBeVisible();
      // 生产构建里 Leaflet 与 maplibre 打进懒加载的 job-map-view-*.js /
      // .css（chunk 名不含 leaflet），dev 下是 node_modules/.vite/deps/
      // 里的模块——两种都算「切到地图后才加载」。
      expect(leafletRequests.length).toBeGreaterThan(0);
      await expect(page.getByTestId("job-map-attribution")).toContainText(
        "CC BY 4.0",
      );
      // 署名是可点的链接，指向 LINZ 署名页（#2637：CC BY 4.0 要求链到
      // 官方页，ADR 0020；job-map-frame 的 LINZ_ATTRIBUTION_URL）。
      await expect(
        page
          .getByTestId("job-map-attribution")
          .getByRole("link", { name: "CC BY 4.0" }),
      ).toHaveAttribute("href", "https://www.linz.govt.nz/linz-copyrights");

      // Mount Wellington 聚合点：数字等于列表里该区域的单数。标注
      // （#2724）按 Category 大类着色加图标，aria-label 在旧的
      // 「{n} jobs in {area}」后面接大类名——数量要精确（跟列表一致），
      // 大类名整段跑正则前缀（主链路里都是 general-repair 单，但同库
      // 其他场景留下的单不归本用例管）。
      const cluster = frame.getByRole("img", {
        name: new RegExp(`^${mwCount} jobs in Mount Wellington, Auckland:`),
      });
      await expect(cluster).toHaveText(String(mwCount));
      // 标注触控区不小于 44×44 CSS px（#2724 验收：CLUSTER_SIZE 40 → 44）。
      const clusterBox = await cluster.boundingBox();
      expect(clusterBox).not.toBeNull();
      expect(clusterBox!.width).toBeGreaterThanOrEqual(44);
      expect(clusterBox!.height).toBeGreaterThanOrEqual(44);
      // 类型标识（#2726）：Mount Wellington 的开放单都是 general-repair
      // （单类 repairInstall），Remuera 是单张 house-cleaning（单类
      // cleaning，无数量角标）——两个标注的 data-category-group 不同，
      // aria-label 各自以大类名结尾。定位限定在 .leaflet-marker-icon
      // 下：图例项也带 data-category-group（图例在 #2725 用例里断言）。
      const mwMarker = frame.locator(".leaflet-marker-icon").filter({
        has: page.getByRole("img", {
          name: `${mwCount} jobs in Mount Wellington, Auckland: Repair & install`,
        }),
      });
      await expect(mwMarker).toHaveCount(1);
      const mwGroup = mwMarker.locator("[data-category-group]");
      await expect(mwGroup).toHaveCount(1);
      await expect(mwGroup).toHaveAttribute(
        "data-category-group",
        "repairInstall",
      );
      const remueraMarker = frame.locator(".leaflet-marker-icon").filter({
        has: page.getByRole("img", {
          name: "1 job in Remuera, Auckland: Cleaning",
        }),
      });
      await expect(remueraMarker).toHaveCount(1);
      const remueraGroup = remueraMarker.locator("[data-category-group]");
      await expect(remueraGroup).toHaveCount(1);
      await expect(remueraGroup).toHaveAttribute(
        "data-category-group",
        "cleaning",
      );
      // 地图下半截在首屏外时（页面在顶部），第一次点聚合点就要弹出：
      // Leaflet 按下时给地图容器 focus，不能让外壳滚动区跟着滚走、让
      // click 落空（#2575 浏览器验收问题 2）。不先 scrollIntoView。
      // 视口用 390×520：#2628 起地图框高度按两行工具条重算、390×844 下整
      // 个框都在首屏内，矮视口下框按 min-h-80 兜底、下半截才落到首屏外。
      const shortViewportHeight = 520;
      await page.setViewportSize({ width: 390, height: shortViewportHeight });
      // 等抢单列表 SSE 连上（后面要靠推送刷新验证地图视野不跳回）。
      await Promise.all([
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === "/worker/job-list-events",
        ),
        page.reload(),
      ]);
      await expect(cluster).toHaveText(String(mwCount));
      const frameBox = await frame.boundingBox();
      expect(frameBox).not.toBeNull();
      expect(frameBox!.y + frameBox!.height).toBeGreaterThan(
        shortViewportHeight,
      );
      await cluster.click();
      const popup = frame.locator(".leaflet-popup-content");
      await expect(popup.locator("a[href^='/worker/jobs/']")).toHaveCount(
        mwCount,
      );
      // 首次点击已验完，恢复 390×844：后面的弹出框排版、半径、缩放与点
      // 弹出卡片链接都按原来的手机首屏量（矮视口下弹出卡片会落在 TabBar
      // 后面，链接点不到）。
      await page.setViewportSize({ width: 390, height: 844 });
      // 弹出框按渲染后的卡片排版（#2575 浏览器验收问题 1：曾按空内容算成
      // 约 97px 宽、卡片被裁切）：宽度足够放下卡片，且不超出 390px 屏幕。
      // 弹出后 Leaflet 还会按新尺寸重排、autoPan 平移地图，位置要等它停
      // 下来再量（web-first 轮询，不用固定延时）。
      const popupBox = async () => {
        const box = await frame.locator(".leaflet-popup").boundingBox();
        return box === null
          ? null
          : { x: Math.round(box.x), right: Math.round(box.x + box.width), width: box.width };
      };
      // 缩放控件「+ / −」（z-index 800）不能压在弹出框上（#2575 review：
      // 390px 下曾挡住标题开头的数字）：两者的 boundingBox 不相交。
      const zoomOverlapsPopup = async () => {
        const zoom = await frame.locator(".leaflet-control-zoom").boundingBox();
        const pop = await frame.locator(".leaflet-popup").boundingBox();
        if (zoom === null || pop === null) {
          return true;
        }
        return (
          zoom.x < pop.x + pop.width &&
          pop.x < zoom.x + zoom.width &&
          zoom.y < pop.y + pop.height &&
          pop.y < zoom.y + zoom.height
        );
      };
      await expect
        .poll(async () => {
          const box = await popupBox();
          return (
            box !== null &&
            box.width >= 240 &&
            box.x >= 0 &&
            box.right <= 390 &&
            !(await zoomOverlapsPopup())
          );
        }, { message: "弹出框宽度 ≥240、整个落在 390px 屏幕内且不被缩放控件压住", timeout: 5000 })
        .toBe(true);
      const popupA = popup.locator(`a[href="/worker/jobs/${jobA.id}"]`);
      const popupB = popup.locator(`a[href="/worker/jobs/${jobB.id}"]`);
      await expect(popupA.getByTestId("job-distance")).toHaveText(distanceA);
      await expect(popupB.getByTestId("job-distance")).toHaveText(distanceB);
      // 卡片标题、价格与列表里同一单一致（#2637：卡片与列表共用
      // OpenJobCard、同一份行，标题是 h2；对照的是切地图前记下的
      // titleA / priceA / titleB 字符串）。
      await expect(popupA.getByRole("heading")).toHaveText(titleA);
      await expect(popupA.getByTestId("job-price")).toHaveText(priceA);
      await expect(popupB.getByRole("heading")).toHaveText(titleB);

      // 半径按钮：10 / 20 / 50 km 逐档点过去，各自变成选中态（#2637：
      // 三档都要能切，之前的循环漏了中间档 20）。弹出框开着时切半径
      // 先关掉弹出框（#2575 review：fitBounds 改了缩放，开着的弹出框顶部
      // 会滑到画布上沿外被裁掉）——进循环前弹出框是开着的。
      // 缩放级别读地图容器的 data-zoom（moveend 时由视图更新）：矢量底图
      // 没有 .leaflet-tile-container img 可读，栅格兜底也统一走这个
      // （#2632 decided）。不写死数值。
      const tileZoom = async (): Promise<number | null> => {
        const raw = await frame
          .locator('[data-testid="job-map-canvas"]')
          .getAttribute("data-zoom");
        return raw !== null && /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : null;
      };
      // 等缩放动画停下再读：Leaflet 动画期间给 map pane 挂
      // .leaflet-zoom-anim、结束时摘掉；读到的值收窄成 number。
      const zoomAnim = frame.locator(".leaflet-zoom-anim");
      const settledZoom = async (): Promise<number> => {
        await expect(zoomAnim).toHaveCount(0);
        await expect.poll(tileZoom).not.toBeNull();
        const zoom = await tileZoom();
        if (zoom === null) {
          throw new Error("读不到当前瓦片层的缩放级别");
        }
        return zoom;
      };
      const radius = frame.getByRole("group", { name: "Radius", exact: true });
      await expect(frame.locator(".leaflet-popup")).toHaveCount(1);
      // 半径 fitBounds 的缩放动画在下一帧才开始：先等缩放级别朝预期方向
      // 变了（10 km 放大，20 / 50 km 依次缩小），再等动画停下，不读到
      // 上一档的旧值。
      let zoomPrev = await settledZoom();
      for (const km of [10, 20, 50]) {
        const button = radius.getByRole("button", {
          name: `${km} km`,
          exact: true,
        });
        await button.click();
        await expect(frame.locator(".leaflet-popup")).toHaveCount(0);
        await expect(button).toHaveAttribute("aria-pressed", "true");
        await expect(
          radius.locator("button[aria-pressed='true']"),
        ).toHaveCount(1);
        const prev = zoomPrev;
        if (km === 10) {
          await expect.poll(tileZoom).toBeGreaterThan(prev);
        } else {
          await expect.poll(tileZoom).toBeLessThan(prev);
        }
        zoomPrev = await settledZoom();
      }

      // 键盘打开聚合点（#2614 代理验收：Leaflet 图钉有 role=button 和
      // tabindex，但 Enter 只派发 keypress、不转 click）：聚焦图钉按 Enter
      // 弹出同一组卡片，再点卡片里的「Close」关掉。
      // has 里的定位器相对图钉本身求值，不能带外层 frame 前缀。
      const clusterButton = frame.locator(".leaflet-marker-icon").filter({
        has: page.getByRole("img", {
          name: new RegExp(`^${mwCount} jobs in Mount Wellington, Auckland:`),
        }),
      });
      await expect(clusterButton).toHaveAttribute("role", "button");
      await clusterButton.focus();
      await page.keyboard.press("Enter");
      await expect(popup.locator("a[href^='/worker/jobs/']")).toHaveCount(
        mwCount,
      );
      await frame
        .locator(".leaflet-popup")
        .getByRole("button", { name: "Close", exact: true })
        .click();
      await expect(frame.locator(".leaflet-popup")).toHaveCount(0);

      // 推送刷新不改用户调过的视野（#2575 review）：点「+」放大一级再
      // 「−」退回（#2637：两枚按钮都验过），别人发布一张新单触发
      // useJobListLive 重新加载后，缩放级别不变（曾因 homeCenter 新对象
      // 让半径圈 effect 重跑 fitBounds、跳回初始视野）。
      const zoomBefore = await settledZoom();
      // 缩放控件挂在左下角容器里（#2637：job-map-view 用
      // L.control.zoom({ position: "bottomleft" })，Leaflet 把它放
      // .leaflet-bottom.leaflet-left）。
      await expect(
        frame.locator(".leaflet-bottom.leaflet-left .leaflet-control-zoom"),
      ).toHaveCount(1);
      await frame.locator(".leaflet-control-zoom-in").click();
      await expect.poll(tileZoom).toBe(zoomBefore + 1);
      // 「−」退回原级别：+ / − 两个按钮都驱动 data-zoom（#2637）。
      await frame.locator(".leaflet-control-zoom-out").click();
      await expect.poll(tileZoom).toBe(zoomBefore);
      jobC = await publishE2eJob("requester-1", "E2E map cluster job C");
      const clusterAfter = frame.getByRole("img", {
        name: new RegExp(`^${mwCount + 1} jobs in Mount Wellington, Auckland:`),
      });
      await expect(clusterAfter).toHaveText(String(mwCount + 1), {
        timeout: 10_000,
      });
      // 刷新后各 effect 已跑完。被 fitBounds 拉回时缩放动画要等下一帧才
      // 开始、结束后才镜像到 data-zoom：所以先等动画状态结束，再在动画
      // 没在跑的前提下连续读两次缩放级别都等于放大后的值，不让第一次
      // 读到旧值就假通过。
      await page.waitForLoadState("networkidle");
      await expect(async () => {
        await expect(zoomAnim).toHaveCount(0, { timeout: 0 });
        const first = await tileZoom();
        await expect(zoomAnim).toHaveCount(0, { timeout: 0 });
        const second = await tileZoom();
        expect([first, second], "推送刷新后缩放级别不变").toEqual([
          zoomBefore,
          zoomBefore,
        ]);
      }).toPass({ timeout: 10_000 });

      // 弹出卡片进详情：看到抢单按钮。
      await clusterAfter.click();
      await popupA.click();
      await expect(page).toHaveURL(new RegExp(`/worker/jobs/${jobA.id}$`));
      await expect(
        page.getByRole("button", { name: "Grab this job" }),
      ).toBeVisible();
      // 底图走完整个生命周期（含进详情时的地图卸载）没有未捕获错误：
      // 矢量样式被挡、退回栅格、栅格瓦片也被挡，都只走兜底不抛错。
      expect(pageErrors).toEqual([]);
    } finally {
      page.off("request", onRequest);
      page.off("pageerror", onPageError);
      await page.unroute("https://basemaps.linz.govt.nz/**", blockTiles);
      if (originalViewport !== null) {
        await page.setViewportSize(originalViewport);
      }
      await cancelE2eJob("requester-1", jobA.id);
      await cancelE2eJob("requester-1", jobB.id);
      await cancelE2eJob("requester-1", jobR.id);
      if (jobC !== null) {
        await cancelE2eJob("requester-1", jobC.id);
      }
    }
  });

  // 地图大类图例与弹出卡片大类图标（#2725 Browser check）：393×852 下
  // 地图框内顶部 5 项图例（顺序、data-category-group、色点颜色、名称与
  // CATEGORY_GROUPS 一致），切中文名称换成中文、最多两行、地图框底边
  // 不动（图例在框内只压缩画布）；点开聚合点，弹出框里每张工单前的
  // 小图标 data-category-group 与该标注一致；新开列表视图没有图例。
  // 两张单用别的 spec 没用过的 Grey Lynn + rubbish-removal（movingDelivery
  // 单类点），聚合点不被主链路其他 general-repair 单混成 mixed。
  test("worker-1 可抢列表：地图大类图例与弹出卡片大类图标（#2725）", async () => {
    const area = { suburb: "Grey Lynn", city: "Auckland" };
    const jobA = await publishE2eJob("requester-1", "E2E map legend job A", "rubbish-removal", undefined, undefined, area);
    const jobB = await publishE2eJob("requester-1", "E2E map legend job B", "rubbish-removal", undefined, undefined, area);
    const page = workerPage!;
    const originalViewport = page.viewportSize();
    const blockTiles = (route: { abort(): Promise<void> }) => route.abort();
    await page.route("https://basemaps.linz.govt.nz/**", blockTiles);
    const hexToRgb = (hex: string) => {
      const n = Number.parseInt(hex.slice(1), 16);
      return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
    };
    const frame = page.getByTestId("job-map");
    /** 图例逐项断言，返回各项所在行的 top（去重后即行数）与框底边。 */
    const expectLegend = async (lang: Lang) => {
      const legend = frame.getByRole("list", {
        name: t(lang, "worker.jobs.map.legendLabel"),
        exact: true,
      });
      await expect(legend).toBeVisible();
      const items = legend.getByRole("listitem");
      await expect(items).toHaveCount(CATEGORY_GROUPS.length);
      await expect(items).toHaveText(
        CATEGORY_GROUPS.map((group) => t(lang, group.nameKey)),
      );
      const facts = await items.evaluateAll((els) =>
        els.map((el) => ({
          key: (el as HTMLElement).dataset.categoryGroup,
          color: getComputedStyle(el.querySelector("span")!).backgroundColor,
          top: Math.round(el.getBoundingClientRect().top),
        })),
      );
      expect(facts.map(({ key, color }) => ({ key, color }))).toEqual(
        CATEGORY_GROUPS.map((group) => ({
          key: group.key,
          color: hexToRgb(group.color),
        })),
      );
      // 393px 下允许换行，但最多两行；不出现横向滚动。
      expect(new Set(facts.map((fact) => fact.top)).size).toBeLessThanOrEqual(2);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(393);
      // 图例在地图框内（框内顶部），框高按 frame 的定高不变。
      const legendBox = await legend.boundingBox();
      const frameBox = await frame.boundingBox();
      expect(legendBox).not.toBeNull();
      expect(frameBox).not.toBeNull();
      expect(legendBox!.y).toBeGreaterThanOrEqual(frameBox!.y);
      expect(legendBox!.y + legendBox!.height).toBeLessThanOrEqual(
        frameBox!.y + frameBox!.height,
      );
      return Math.round(frameBox!.y + frameBox!.height);
    };
    try {
      await page.setViewportSize({ width: 393, height: 852 });
      await page.goto("/worker/jobs?view=map");
      await expect(frame.locator(".leaflet-container")).toBeVisible();
      const bottomEn = await expectLegend("en");

      // 切中文：名称换成中文，地图框底边 y 与切换前相同。
      await switchLang(page, "zh-CN", "/worker/jobs?view=map");
      await expect(frame.locator(".leaflet-container")).toBeVisible();
      const bottomZh = await expectLegend("zh-CN");
      expect(bottomZh).toBe(bottomEn);

      // 点开 Grey Lynn 聚合点：弹出框里 2 张工单前各有一个大类小图标，
      // data-category-group 与标注一致（movingDelivery）。
      const cluster = frame.getByRole("img", {
        name: "Grey Lynn, Auckland 有 2 张单：运输搬运",
        exact: true,
      });
      await expect(cluster).toHaveText("2");
      const markerGroup = await cluster.evaluate(
        (el) =>
          (el.closest("[data-category-group]") as HTMLElement | null)?.dataset
            .categoryGroup ??
          (el.querySelector("[data-category-group]") as HTMLElement | null)
            ?.dataset.categoryGroup,
      );
      expect(markerGroup).toBe("movingDelivery");
      await cluster.click();
      const popup = frame.locator(".leaflet-popup-content");
      for (const job of [jobA, jobB]) {
        const link = popup.locator(`a[href="/worker/jobs/${job.id}"]`);
        await expect(link).toHaveCount(1);
        // 图标与卡片同在一行容器里：卡片外包一层，图标是该容器第一个子元素。
        const icon = link.locator(
          "xpath=ancestor::div[span[@data-category-group]][1]/span[@data-category-group]",
        );
        await expect(icon).toHaveCount(1);
        await expect(icon).toBeVisible();
        await expect(icon).toHaveAttribute("data-category-group", markerGroup!);
        await expect(icon).toHaveAttribute("aria-hidden", "true");
      }
      await expect(popup.locator("span[data-category-group]")).toHaveCount(2);

      // 新开页面直接进列表视图：没有图例。
      await page.goto("/worker/jobs");
      await expect(page.locator(`ul a[href="/worker/jobs/${jobA.id}"]`)).toHaveCount(1);
      await expect(
        page.getByRole("list", { name: "类型图例", exact: true }),
      ).toHaveCount(0);
      await expect(page.getByTestId("job-map-legend")).toHaveCount(0);
    } finally {
      await switchLang(page, "en", "/worker/jobs");
      await expect(
        page.getByRole("list", { name: "Job types", exact: true }),
      ).toHaveCount(0);
      await page.unroute("https://basemaps.linz.govt.nz/**", blockTiles);
      if (originalViewport !== null) {
        await page.setViewportSize(originalViewport);
      }
      await cancelE2eJob("requester-1", jobA.id);
      await cancelE2eJob("requester-1", jobB.id);
    }
  });

  // 底图两条路径（#2635 Browser check）：上一条用例把 LINZ 全挡掉、走的
  // 是「样式拿不到 → 退回栅格」；这里补另外两条。
  // 1. 有 WebGL：style.json 用 page.route 回一份只有背景层的最小样式（不连
  //    外网、不用真 key），底图由 MapLibre 渲染——容器里有
  //    canvas.maplibregl-canvas（在 tile pane 里），没有栅格瓦片 img；
  //    聚合点、弹出卡片、缩放控件、署名照常在 GL 画布上方。无头 Chromium
  //    没有 WebGL 时这一段改为断言栅格兜底（并记 annotation）。
  // 2. 无 WebGL：同一登录态另开一页，init script 让 getContext("webgl*")
  //    返回 null——出现 .leaflet-tile-container img 栅格瓦片、不请求矢量
  //    样式、聚合点照常显示，全程没有未捕获错误。
  test("worker-1 可抢列表：地图底图有 WebGL 走 MapLibre 矢量、无 WebGL 退回栅格（#2635）", async () => {
    const job = await publishE2eJob("requester-1", "E2E map vector basemap job");
    const page = workerPage!;
    const pageErrors: string[] = [];
    const onPageError = (error: Error) => {
      pageErrors.push(error.message);
    };
    const styleRequests: string[] = [];
    const onRequest = (request: { url(): string }) => {
      if (request.url().startsWith("https://basemaps.linz.govt.nz/v1/styles/")) {
        styleRequests.push(request.url());
      }
    };
    const minimalStyle = JSON.stringify({
      version: 8,
      sources: {},
      layers: [
        { id: "bg", type: "background", paint: { "background-color": "#cfe3c8" } },
      ],
    });
    const blockLinz = (route: { abort(): Promise<void> }) => route.abort();
    const serveStyle = (route: {
      fulfill(options: { status: number; contentType: string; body: string; headers: Record<string, string> }): Promise<void>;
    }) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: minimalStyle,
        headers: { "access-control-allow-origin": "*" },
      });
    // 后注册的路由优先：样式回最小样式，其余 LINZ 请求（瓦片等）一律挡掉。
    await page.context().route("https://basemaps.linz.govt.nz/**", blockLinz);
    await page
      .context()
      .route("https://basemaps.linz.govt.nz/v1/styles/**", serveStyle);
    page.on("pageerror", onPageError);
    let noGlPage: Page | null = null;
    try {
      await page.goto("/worker/jobs?view=map");
      const frame = page.getByTestId("job-map");
      await expect(frame.locator(".leaflet-container")).toBeVisible();
      await page.getByRole("button", { name: "10 km", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "10 km", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");
      const cluster = frame.getByRole("img", {
        name: /^\d+ jobs? in Mount Wellington, Auckland/,
      });
      await expect(cluster).toBeVisible();

      const hasWebgl = await page.evaluate(
        () => document.createElement("canvas").getContext("webgl2") !== null,
      );
      if (hasWebgl) {
        const glCanvas = frame.locator(".leaflet-tile-pane canvas.maplibregl-canvas");
        await expect(glCanvas).toHaveCount(1);
        await expect(glCanvas).toBeVisible();
        await expect(frame.locator(".leaflet-tile-container img")).toHaveCount(0);
      } else {
        test.info().annotations.push({
          type: "note",
          description: "无头 Chromium 没有 WebGL2，矢量路径改为断言栅格兜底",
        });
        await expect(
          frame.locator(".leaflet-tile-container img").first(),
        ).toBeAttached();
      }

      // 署名与缩放控件在 GL 画布上方：中心点命中的就是它们自己。
      const hitsItself = (selector: string) =>
        page.locator(selector).first().evaluate((element) => {
          element.scrollIntoView({ block: "center" });
          const rect = element.getBoundingClientRect();
          const hit = document.elementFromPoint(
            rect.x + rect.width / 2,
            rect.y + rect.height / 2,
          );
          return hit !== null && element.contains(hit);
        });
      await expect
        .poll(() => hitsItself('[data-testid="job-map-attribution"]'))
        .toBe(true);
      await expect.poll(() => hitsItself(".leaflet-control-zoom-in")).toBe(true);

      // Mount Wellington 聚合点能点开卡片。
      await cluster.click();
      await expect(
        frame.locator(`.leaflet-popup-content a[href="/worker/jobs/${job.id}"]`),
      ).toBeVisible();

      // 无 WebGL：同一登录态另开一页，探测与 MapLibre 都拿不到 WebGL。
      noGlPage = await page.context().newPage();
      await noGlPage.addInitScript(() => {
        const original = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (
          this: HTMLCanvasElement,
          type: string,
          ...rest: unknown[]
        ) {
          if (/webgl/i.test(type)) {
            return null;
          }
          return (original as (...args: unknown[]) => unknown).call(
            this,
            type,
            ...rest,
          );
        } as typeof HTMLCanvasElement.prototype.getContext;
      });
      noGlPage.on("pageerror", onPageError);
      noGlPage.on("request", onRequest);
      await noGlPage.goto("/worker/jobs?view=map");
      const noGlFrame = noGlPage.getByTestId("job-map");
      await expect(noGlFrame.locator(".leaflet-container")).toBeVisible();
      await expect(
        // aria-label 后面还接大类名（#2724），锚回数与前缀即可。
        noGlFrame.getByRole("img", { name: /^\d+ jobs? in Mount Wellington, Auckland/ }),
      ).toBeVisible();
      await expect(
        noGlFrame.locator(".leaflet-tile-container img").first(),
      ).toBeAttached();
      await expect(noGlFrame.locator("canvas.maplibregl-canvas")).toHaveCount(0);
      await noGlPage.waitForLoadState("networkidle");
      expect(styleRequests).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      page.off("pageerror", onPageError);
      if (noGlPage !== null) {
        await noGlPage.close();
      }
      await page
        .context()
        .unroute("https://basemaps.linz.govt.nz/v1/styles/**", serveStyle);
      await page.context().unroute("https://basemaps.linz.govt.nz/**", blockLinz);
      await cancelE2eJob("requester-1", job.id);
    }
  });

  // 375px 视口（#1829，票面验收标准 2）：手机宽度下卡片第二行的距离
  // 不换行（nowrap）、不挤掉价格——断言距离元素高度只有一行（text-sm
  // 单行 20px，换行会到 40px）、价格元素可见，并按票面 Browser check
  // 截整页图；视口在 finally 里恢复（写法照 #1612 的 390 切换）。
  test("worker-1 可抢列表 375px：距离不换行、价格可见（#1829）", async () => {
    const job = await publishE2eJob("requester-1", "E2E 375px layout job");
    const page = workerPage!;
    const original = page.viewportSize();
    try {
      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto("/worker/me");
      await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
      await expect(page).toHaveURL(/\/worker\/jobs$/);

      const card = page.locator(`a[href="/worker/jobs/${job.id}"]`);
      await expect(card).toHaveCount(1);
      const distance = card.getByTestId("job-distance");
      await expect(distance).toBeVisible();
      await expect(distance).toContainText("~3 km");
      // 价格可见（不因第二行加长被挤出卡片）。
      const price = card.getByTestId("job-price");
      await expect(price).toBeVisible();
      // 距离元素高度只有一行（单行 20px，留余量到 30；换行会到 40）。
      const box = await distance.boundingBox();
      expect(box?.height).toBeGreaterThan(0);
      expect(box?.height).toBeLessThan(30);

      await fullPageScreenshot(page, "test-results/worker-jobs-1829-375.png");
    } finally {
      if (original) {
        await page.setViewportSize(original);
      }
      await cancelE2eJob("requester-1", job.id);
    }
  });

  // 距离说明与详情距离（#2426，票面验收标准 3 的 375px 截图）：列表
  // 有位置行（#2626 起可见的是常驻区域依据，完整说明句在 sr-only，
  // 句子文字中英都含常驻区域 Ōtāhuhu，按 testid 定位不挑语言），详情
  // 页地点行下方有到取货点的大约距离；两页各截一张 375px 整页图。视口在
  // finally 里恢复（写法照上面的 #1829 375px 用例）。
  test("worker-1 375px：列表距离说明带常驻区域，详情页显示到取货点距离（#2426）", async () => {
    const job = await publishE2eJob("requester-1", "E2E distance note job");
    const page = workerPage!;
    const original = page.viewportSize();
    try {
      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto("/worker/me");
      await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
      await expect(page).toHaveURL(/\/worker\/jobs$/);

      // 列表：位置行可见（#2626：可见的是常驻区域依据 + 小号按钮），
      // 完整说明句收进 sr-only（恰好一处），句子仍带 Ōtāhuhu。
      await expect(page.getByTestId("location-row")).toBeVisible();
      const note = page.getByTestId("distance-note");
      await expect(note).toHaveCount(1);
      await expect(note).toContainText("Ōtāhuhu");
      await fullPageScreenshot(page, "test-results/worker-jobs-2426-note-375.png");

      // 详情：地点行下方的到取货点距离可见（en「~3 km」、zh「约 3 km」
      // 都含 km），单号说明一行不挑语言。
      await page.goto(`/worker/jobs/${job.id}`);
      const distance = page.getByTestId("job-distance");
      await expect(distance).toBeVisible();
      await expect(distance).toContainText("km");
      await fullPageScreenshot(
        page,
        "test-results/worker-job-detail-2426-distance-375.png",
      );
    } finally {
      if (original) {
        await page.setViewportSize(original);
      }
      await cancelE2eJob("requester-1", job.id);
    }
  });

  // 「使用当前位置」（#2497 票面 Browser check，拿到定位的路径）：进页
  // 不请求定位（init 脚本给 getCurrentPosition 计数，进页为 0）、距离按
  // 常驻 Ōtāhuhu；点按钮后距离改按设备坐标现算并标「按当前位置」，「按
  // 距离」按新距离由近到远，URL 只有 ?sort=distance、链接里没有坐标。
  // 设备坐标放在 Mount Wellington 中心点：默认夹具单（Mount Wellington）
  // 变成 <1 km、Ōtāhuhu 单约 3 km，排序和按常驻地址时正好相反。定位权
  // 限只给 workerPage 的 context，finally 里收回（后面的签到用例不受影
  // 响）。zh-CN 下按钮与标注是中文。
  test("worker-1 可抢列表：点「使用当前位置」后距离与按距离排序改按当前位置，en / zh-CN（#2497）", async () => {
    const mountWellingtonJob = await publishE2eJob(
      "requester-1",
      "E2E current location Mount Wellington job",
    );
    const otahuhuJob = await publishE2eJob(
      "requester-1",
      "E2E current location Ōtāhuhu job",
      "general-repair",
      undefined,
      undefined,
      { suburb: "Ōtāhuhu", city: "Auckland" },
    );
    const device = lookupSuburb("Mount Wellington", "Auckland");
    if (device === undefined) throw new Error("Mount Wellington 没有中心点");
    const page = workerPage!;
    const context = page.context();
    const cardHrefs = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("ul a[href^='/worker/jobs/']")].map(
          (a) => a.getAttribute("href"),
        ),
      );
    const orderGap = async (first: string, second: string) => {
      const hrefs = await cardHrefs();
      const at = (id: string) => hrefs.indexOf(`/worker/jobs/${id}`);
      expect(at(first)).toBeGreaterThanOrEqual(0);
      expect(at(second)).toBeGreaterThanOrEqual(0);
      return at(first) - at(second);
    };
    const geoCalls = () =>
      page.evaluate(
        () => (window as unknown as { __geoCalls?: number }).__geoCalls,
      );
    // 只在本页装计数器（不改 context 的 init 脚本，免得影响后面的用例）。
    const installCounter = () =>
      page.evaluate(() => {
        const w = window as unknown as { __geoCalls?: number };
        if (w.__geoCalls !== undefined) return;
        w.__geoCalls = 0;
        const geo = navigator.geolocation;
        const original = geo.getCurrentPosition.bind(geo);
        geo.getCurrentPosition = (...args) => {
          w.__geoCalls = (w.__geoCalls ?? 0) + 1;
          return original(...args);
        };
      });
    try {
      await context.grantPermissions(["geolocation"]);
      await context.setGeolocation({
        latitude: device.lat,
        longitude: device.lng,
      });
      await page.goto("/worker/jobs?sort=distance");
      const mwCard = page.locator(`a[href="/worker/jobs/${mountWellingtonJob.id}"]`);
      const otaCard = page.locator(`a[href="/worker/jobs/${otahuhuJob.id}"]`);
      const button = page.getByRole("button", {
        name: "Use current location",
        exact: true,
      });
      // 按钮挂载后才渲染：它可见即已 hydrate，再装计数器。
      await expect(button).toBeVisible();
      await installCounter();
      expect(await geoCalls()).toBe(0);
      const note = page.getByTestId("distance-note");
      await expect(note).toContainText("Ōtāhuhu");
      // 位置行（#2626 Browser check）：左边可见的是当前依据（常驻地址
      // 「Ōtāhuhu, Auckland」或「当前位置」），右边小号按钮可见短文案、
      // 可访问名称保留完整文案；整行只占一行（行高等于按钮高度），按钮
      // 触控区不小于 44×44。
      const row = page.getByTestId("location-row");
      const basisText = row.locator(".truncate");
      const expectLocationRow = async (basis: string, buttonText: string) => {
        await expect(basisText).toHaveText(basis);
        const rowButton = row.getByRole("button");
        await expect(rowButton).toHaveText(buttonText);
        const line = await row.locator(":scope > div").first().boundingBox();
        const box = await rowButton.boundingBox();
        expect(box!.height).toBeGreaterThanOrEqual(44);
        expect(box!.width).toBeGreaterThanOrEqual(44);
        expect(line!.height).toBeLessThanOrEqual(box!.height + 1);
        await expect(basisText).toHaveCSS("text-overflow", "ellipsis");
        await expect(basisText).toHaveCSS("white-space", "nowrap");
      };
      await expectLocationRow("Ōtāhuhu, Auckland", "Current location");
      await expect(otaCard.getByTestId("job-distance")).toHaveText("<1 km");
      await expect(mwCard.getByTestId("job-distance")).toHaveText("~3 km");
      await expect
        .poll(() => orderGap(otahuhuJob.id, mountWellingtonJob.id))
        .toBeLessThan(0);

      await button.click();
      // #2577：说明行换成完整句子，按钮换成「改回常驻地址」。
      await expect(note).toHaveText(
        "Distances are estimated from your current location",
      );
      await expect(
        page.getByRole("button", { name: "Use home address", exact: true }),
      ).toBeVisible();
      await expectLocationRow("Current location", "Home address");
      await expect(mwCard.getByTestId("job-distance")).toHaveText(
        "<1 km · by current location",
      );
      await expect(otaCard.getByTestId("job-distance")).toHaveText(
        "~3 km · by current location",
      );
      await expect
        .poll(() => orderGap(mountWellingtonJob.id, otahuhuJob.id))
        .toBeLessThan(0);
      expect(await geoCalls()).toBe(1);
      // 坐标不进 URL、链接或表单。
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
      const leaked = await page.evaluate(
        ({ lat, lng }) =>
          [...document.querySelectorAll("a[href], form[action]")]
            .map((el) => el.getAttribute("href") ?? el.getAttribute("action") ?? "")
            .filter(
              (url) =>
                url.includes(String(lat).slice(0, 6)) ||
                url.includes(String(lng).slice(0, 6)),
            ),
        { lat: device.lat, lng: device.lng },
      );
      expect(leaked).toEqual([]);

      // zh-CN：切语言是整页跳转，会话内保持（#2498）从 sessionStorage
      // 恢复定位——不点按钮也已按当前位置，且不再请求定位；说明行、
      // 「改回常驻地址」按钮（#2577）与卡片标注都是中文。
      await switchLang(page, "zh-CN", "/worker/jobs?sort=distance");
      const zhHomeButton = page.getByRole("button", {
        name: "改回常驻地址",
        exact: true,
      });
      await expect(zhHomeButton).toBeVisible();
      await expect(note).toHaveText("距离按你的当前位置估算");
      await expectLocationRow("当前位置", "改回常驻地址");
      await expect(mwCard.getByTestId("job-distance")).toHaveText(
        "<1 km · 按当前位置",
      );
      await expect(otaCard.getByTestId("job-distance")).toHaveText(
        "约 3 km · 按当前位置",
      );

      // 「改回常驻地址」（#2577 Browser check）：切语言是整页跳转，计数器
      // 要重装；改回只动浏览器状态——说明行回到常驻句子、卡片标注消失、
      // 「按距离」回到常驻顺序、sessionStorage 清掉，不请求定位。
      await installCounter();
      expect(await geoCalls()).toBe(0);
      await zhHomeButton.click();
      const zhCurrentButton = page.getByRole("button", {
        name: "使用当前位置",
        exact: true,
      });
      await expect(zhCurrentButton).toBeVisible();
      await expect(zhHomeButton).toHaveCount(0);
      await expect(note).toHaveText("距离按你的常驻地址估算：Ōtāhuhu, Auckland");
      await expectLocationRow("Ōtāhuhu, Auckland", "当前位置");
      await expect(otaCard.getByTestId("job-distance")).toHaveText("<1 km");
      await expect(mwCard.getByTestId("job-distance")).toHaveText("约 3 km");
      await expect
        .poll(() => orderGap(otahuhuJob.id, mountWellingtonJob.id))
        .toBeLessThan(0);
      expect(
        await page.evaluate(() =>
          sessionStorage.getItem("labors.worker.currentLocation"),
        ),
      ).toBeNull();

      // 往返详情页（站内跳转，计数器还在）：仍是常驻版本，不重新请求定位。
      await mwCard.click();
      await expect(page).toHaveURL(
        new RegExp(`/worker/jobs/${mountWellingtonJob.id}$`),
      );
      await page.goBack();
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
      await expect(zhCurrentButton).toBeVisible();
      await expect(note).toHaveText("距离按你的常驻地址估算：Ōtāhuhu, Auckland");
      await expect(mwCard.getByTestId("job-distance")).toHaveText("约 3 km");
      expect(await geoCalls()).toBe(0);

      // 再点「使用当前位置」：重新请求一次定位，切回当前位置版本。
      await zhCurrentButton.click();
      await expect(note).toHaveText("距离按你的当前位置估算");
      await expect(zhHomeButton).toBeVisible();
      await expect(mwCard.getByTestId("job-distance")).toHaveText(
        "<1 km · 按当前位置",
      );
      await expect
        .poll(() => orderGap(mountWellingtonJob.id, otahuhuJob.id))
        .toBeLessThan(0);
      expect(await geoCalls()).toBe(1);
    } finally {
      await context.clearPermissions();
      // workerPage 是后续用例共用的标签页：清掉会话内保存的定位
      // （#2498），后面的用例仍按常驻区域估算。
      await page.evaluate(() =>
        sessionStorage.removeItem("labors.worker.currentLocation"),
      );
      await switchLang(page, "en", "/worker/jobs");
      await cancelE2eJob("requester-1", mountWellingtonJob.id);
      await cancelE2eJob("requester-1", otahuhuJob.id);
    }
  });

  // Organization 名义发布的 Job（#748，票面 Browser check）：可抢列表与
  // 详情显示 Organization 名称和它的整体评分，不显示发布的 Member。夹具
  // 造 Organization（requester-1 当 admin Member）并以 orgId 发布；这张单
  // 没人抢，一直留在列表里，后面的列表断言都按 href / title 定位，不受
  // 影响。有评分的展示走路由与渲染测试（夹具没有评分）。
  test("worker-1 可抢列表与详情：Organization 单显示名称与评分，个人单没有名称行（#748）", async () => {
    const organization = await seedE2eOrganization();
    const orgJob = await publishE2eJob(
      organization.id,
      "E2E organization job",
    );

    const page = workerPage!;
    await page.goto("/worker/jobs");

    // Organization 单的卡片：名称行 + 评分行（夹具没有评分，「暂无评分」）。
    const orgCard = page.locator(`a[href="/worker/jobs/${orgJob.id}"]`);
    await expect(orgCard).toBeVisible();
    await expect(orgCard).toContainText("E2E Organization Ltd");
    await expect(orgCard).toContainText("No ratings yet");
    // 个人 Requester（requester-1）的卡片没有名称行：场里唯一的名称就是
    // Organization 名，卡片不含它即没有名称行。
    const personalCard = page.locator(`a[href="/worker/jobs/${jobId}"]`);
    await expect(personalCard).toContainText("E2E main flow job");
    await expect(personalCard).not.toContainText("E2E Organization Ltd");

    // 详情：名称与评分行都在；页面不出现 Member（requester-1）的电话。
    await page.goto(`/worker/jobs/${orgJob.id}`);
    await expect(page.getByText("E2E Organization Ltd")).toBeVisible();
    await expect(page.getByText("No ratings yet")).toBeVisible();
    expect(await page.content()).not.toContain(REQUESTER_PHONE);
  });

  // #985（#767 拆 1/3，票面 Browser check）：requester-1 是 Organization 的
  // admin Member，「我的工单」列表里也出现 Organization 名下的 Job，同一行
  // 标出 Organization 名；个人单那一行不标。夹具另造一个 Organization
  //（requester-1 当 admin Member）并以 orgId 发布，名字与 #748 那个不同，
  // 断言互不串行。这张单没人抢，一直留在两边的列表里，后续断言都按
  // 标题定位，不受影响。
  test("requester-1 我的工单：Organization 的 Job 在列表里并标名称，个人单不标（#985）", async () => {
    const organization = await seedE2eOrganization("E2E Requester Org Ltd");
    const orgJob = await publishE2eJob(
      organization.id,
      "E2E requester org job",
    );

    const page = requesterPage!;
    await page.goto("/requester/jobs");

    // PC 表格：Organization 的 Job 一行里标题链接与名称同在。
    const orgRow = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: "E2E requester org job" });
    await expect(orgRow).toBeVisible();
    await expect(orgRow).toContainText("E2E Requester Org Ltd");
    await expect(
      orgRow.locator(`a[href="/requester/jobs/${orgJob.id}"]`),
    ).toBeVisible();

    // 个人单那一行不标名称（表头不算：按行过滤后断言）。
    const personalRow = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: "E2E main flow job" });
    await expect(personalRow).toHaveCount(1);
    await expect(personalRow).not.toContainText("E2E Requester Org Ltd");

    // 手机卡片：卡片列表在桌面视口被 md:hidden 收起来，文本断言不要求
    // 可见（写法同上面外壳导航的 mobileNav 计数）。
    const cards = page.locator('ul[class*="md:hidden"]');
    const orgCard = cards.locator("li", {
      hasText: "E2E requester org job",
    });
    await expect(orgCard).toContainText("E2E Requester Org Ltd");
    const personalCard = cards.locator("li", {
      hasText: "E2E main flow job",
    });
    await expect(personalCard).toHaveCount(1);
    await expect(personalCard).not.toContainText("E2E Requester Org Ltd");
  });

  test("worker-1 抢单：详情点 Grab this job，跳到 Assignment 详情", async () => {
    const page = workerPage!;
    await page.goto(`/worker/jobs/${jobId}`);

    // 质保期（#329，票面 Browser check）：抢单前就能看到 Category 快照的
    // 天数（夹具发布用 general-repair，30 天）。标签与数值是同一段落里
    // 的两个节点，段落文本连着（「Warranty30 days」），断言分开写。
    await expect(page.getByText("Warranty")).toBeVisible();
    await expect(page.getByText("30 days", { exact: true })).toBeVisible();

    // Requester 评分（#593，票面 Browser check）：种子数据和 e2e 夹具都
    // 没有评分，抢单前显示「暂无评分」；有评分的展示走 Browser check 截图。
    await expect(page.getByText("No ratings yet")).toBeVisible();

    const grab = page.getByRole("button", { name: "Grab this job" });
    await expect(grab).toBeVisible();
    await grab.click();

    // 抢单成功 302 到 Assignment 详情：URL、工单标题、「已抢单」状态。
    await expect(page).toHaveURL(/\/worker\/assignments\/[0-9a-f-]+$/);
    assignmentId = new URL(page.url()).pathname.split("/").pop()!;
    await expect(
      page.getByRole("heading", { name: "E2E main flow job" }),
    ).toBeVisible();
    // 状态徽章在 h1 里；#301 起详情页顶部 Timeline 也有「已抢单」节点，
    // 按 heading 限定到徽章，避免 getByText 命中两个元素。
    await expect(
      page
        .getByRole("heading", { level: 1 })
        .locator("span", { hasText: /^Grabbed$/ }),
    ).toBeVisible();
    // 地址（#577，票面 Browser check）：Acceptance 之前显示完整地址
    //（街道、suburb、city、postcode，夹具地址见 support/flow.ts），页面
    // 里没有 requester 电话（任何时候都不下发）。标签与数值是同一段落
    // 里的两个节点（段落全文「Address1 Smoke Test Lane…」），断言分开
    // 写（写法同上面的质保期）。标签用锚定段首的 /^Address/ 匹配段落：
    // getByText 的 exact 匹配对的是元素全文，段落全文多了地址，命中不
    // 了「Address」（#801，验收后那一步同写法）。
    await expect(
      page.locator("p", { hasText: /^Address/ }),
    ).toBeVisible();
    await expect(
      page.getByText("1 Smoke Test Lane, Mount Wellington, Auckland, 1060"),
    ).toBeVisible();
    expect(await page.content()).not.toContain(REQUESTER_PHONE);
  });

  // 站内通知 4b（#654，票面 Browser check）+ 5b（#837）：上面 UI 抢单后
  // requester 收到 jobGrabbed 站内通知。顶栏铃铛先亮（未读角标 1、
  // aria-label 带数），点它进通知页；点一条先标记已读再按跳转表跳到
  // /requester/jobs/:jobId，布局 loader 重跑后角标消失。夹具的 marketplace
  // 用 FakeNotifier 不落库，只有 UI 抢单走服务端 PostgresNotifier，所以
  // 这一步必须排在 UI 抢单之后（此前 requester 没有别的通知，未读恰好
  // 是 1；下面翻页用例依赖本用例恰好留下 1 条已读通知，不能多产生）。
  test("requester-1 顶栏铃铛与通知页：jobGrabbed 未读，点它标记已读并跳 Job 详情（#654 / #837）", async () => {
    const page = requesterPage!;
    // #837：顶栏铃铛带未读角标，指向通知页。
    await page.goto("/requester/jobs");
    const bell = page.getByRole("link", { name: "Notifications (1 unread)" });
    await expect(bell).toBeVisible();
    await expect(bell).toHaveAttribute("href", "/requester/notifications");
    // 角标是铃铛链接里唯一的 span，显示未读数。
    await expect(bell.locator("span")).toHaveText("1");

    await bell.click();
    await expect(page).toHaveURL("/requester/notifications");

    // 页头未读数 1；唯一未读条目是 jobGrabbed，文案插 Job 标题
    //（#1052；#27：不含电话、地址）。
    await expect(page.getByText("Unread: 1")).toBeVisible();
    const unread = page.locator("[data-unread]");
    await expect(unread).toHaveCount(1);
    await expect(unread).toContainText(
      `Your job "${jobTitle}" has been grabbed.`,
    );

    // #1056：通知列表显示 Job 标题，不出现 jobId 或 UUID 形态的回落
    // 编号（标题取不到才回落，#1052）。同名词汇不外溢：断言限定在
    // main ul 里（别的 Requester 也发了同名 Job，:845 附近）。
    const listText = (await page.locator("main ul").textContent()) ?? "";
    expect(listText).not.toContain(jobId);
    expect(listText).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);

    // #1056（票面 Browser check）：通知页 1280 与 390 宽各截一张
    //（标题可见、无 UUID）。截图只能放在这条用例里：之后的用例会
    // 插入 25 条回落编号的通知（job-older-*），翻页用例还依赖「只剩
    // 1 条已读通知」（:1143）。
    await page.screenshot({
      path: "test-results/requester-1056-notifications-1280.png",
    });
    const requesterViewport = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await page.screenshot({
        path: "test-results/requester-1056-notifications-390.png",
      });
    } finally {
      if (requesterViewport) {
        await page.setViewportSize(requesterViewport);
      }
    }

    // 点通知：action 标记已读后 302 到 Job 详情。
    await unread.click();
    await expect(page).toHaveURL(`/requester/jobs/${jobId}`);

    // #837：布局 loader 随导航重跑，未读清零，角标消失、aria-label 不带数
    //（exact 排除通知页 PageHeader 的同名标题——这里在 Job 详情页，本就
    // 只有铃铛，写法同 worker 用例）。
    const quiet = page.getByRole("link", { name: "Notifications", exact: true });
    await expect(quiet).toBeVisible();
    await expect(quiet.locator("span")).toHaveCount(0);

    // 回通知页：未读清零，条目还在但已是已读样式（无 data-unread）。
    await page.goto("/requester/notifications");
    await expect(page.getByText("Unread: 0")).toBeVisible();
    await expect(page.locator("[data-unread]")).toHaveCount(0);
    await expect(
      page.getByText(`Your job "${jobTitle}" has been grabbed.`),
    ).toBeVisible();
  });

  // 站内通知 4c（#655，票面 Browser check）：上一条点完后 requester-1
  // 有 1 条已读通知，这里直插 25 条已读通知（走真实库，seq 递增）凑出
  // 两页：第一页 20 条 + 「更早的通知」链接；点它地址带 ?before=，第二
  // 页 6 条、链接消失、未读数仍是全部通知的未读数（0，不随翻页变化）。
  // 非法游标（%00）回落第一页，不报错。插库放这一步而不是夹具阶段：
  // 更早的步骤依赖「requester 只有 1 条通知」。
  test("requester-1 通知页翻页：满 20 条给「更早的通知」，非法游标回落第一页（#655）", async () => {
    const page = requesterPage!;
    for (let i = 0; i < 25; i += 1) {
      await pool.query(
        `insert into notifications (id, user_id, kind, params, created_at, read_at)
         values ($1, 'requester-1', 'newJobAvailable', $2::jsonb, now(), now())`,
        [crypto.randomUUID(), JSON.stringify({ jobId: `job-older-${i}` })],
      );
    }

    await page.goto("/requester/notifications");
    // 26 条（上面 1 条 jobGrabbed + 25 条直插）：第一页 20 条。
    await expect(page.getByText("Unread: 0")).toBeVisible();
    await expect(page.locator("main li")).toHaveCount(20);

    // 点「更早的通知」：地址带 ?before=，第二页 6 条、链接消失，
    // 未读数不随翻页变化。
    const older = page.getByRole("link", { name: "Older notifications" });
    await expect(older).toBeVisible();
    await older.click();
    await expect(page).toHaveURL(/\/requester\/notifications\?before=/);
    await expect(page.locator("main li")).toHaveCount(6);
    await expect(
      page.getByRole("link", { name: "Older notifications" }),
    ).toHaveCount(0);
    await expect(page.getByText("Unread: 0")).toBeVisible();

    // #994：第二页点一条没有目标页的通知（newJobAvailable，Requester
    // 无目的地）：302 回本页且原样保留 ?before= 游标（URL 与点击前完全
    // 相同），仍显示第二页的 6 条，不弹回第一页。
    // 点击前后 URL 相同，直接比 URL 会在 POST 完成前就通过；所以先把
    // 第二页的一条（最早插入的 job-older-0）改回未读，点它后等
    // 「Unread: 0」出现——说明 action 已处理、页面已重新取数——再比 URL。
    const secondPageUrl = page.url();
    await pool.query(
      `update notifications set read_at = null
       where user_id = 'requester-1' and params->>'jobId' = 'job-older-0'`,
    );
    await page.reload();
    await expect(page.getByText("Unread: 1")).toBeVisible();
    const unreadOnSecond = page.locator("main li [data-unread]");
    await expect(unreadOnSecond).toHaveCount(1);
    await unreadOnSecond.click();
    await expect(page.getByText("Unread: 0")).toBeVisible();
    await expect(page).toHaveURL(secondPageUrl);
    await expect(page.locator("main li")).toHaveCount(6);
    await expect(page.locator("[data-unread]")).toHaveCount(0);

    // 非法游标（NUL）：回落第一页，返回 200（页面正常渲染 20 条）。
    const response = await page.goto("/requester/notifications?before=%00");
    expect(response?.status()).toBe(200);
    await expect(page.locator("main li")).toHaveCount(20);
    await expect(
      page.getByRole("link", { name: "Older notifications" }),
    ).toBeVisible();
  });

  // 站内通知（#1449，票面 Browser check；#1339 的拆）：离线扣卡需要验证
  // 的 paymentVerificationRequired 通知，点它跳该 Organization 的付款
  // 方式页（回来完成验证 = 管理员重新绑卡），不是 Job 详情。这里直插
  //（真正发出在 #1450），必须排在翻页用例之后——翻页用例依赖它之前
  // requester-1 恰好 26 条通知。
  //
  // 通知列表经 PostgresNotifier.eventFromRow 读回，新 kind 的 PG 读回在
  // 本票（#1449 拍板：读回和写入侧白名单是同一件事的两半）。
  // 生产构建没配 Stripe 密钥，付款方式页 loader 是 503（同 #1316 的用
  // 例），所以只断言地址和错误页；付款方式页的标题在浏览器验收里看。
  test("requester-1 点 paymentVerificationRequired 通知：标记已读并跳到该 Organization 的付款方式页（#1449）", async () => {
    const page = requesterPage!;
    const demoOrg = await demoOrganization();
    const paymentMethodPath = `/requester/organizations/${demoOrg.id}/payment-method`;
    await pool.query(
      `insert into notifications (id, user_id, kind, params, created_at)
       values ($1, 'requester-1', 'paymentVerificationRequired', $2::jsonb, now())`,
      [
        crypto.randomUUID(),
        JSON.stringify({ jobId, orgId: demoOrg.id }),
      ],
    );

    // 最新一条排在最前：未读恰好 1 条，文案是完整固定文案（插 Job 标题，
    // exact：整段文字一字不差）。文案 span 在按钮里，按元素定位。
    await page.goto("/requester/notifications");
    await expect(page.getByText("Unread: 1")).toBeVisible();
    const unread = page.locator("main li [data-unread]");
    await expect(unread).toHaveCount(1);
    const englishText =
      `Payment for job "${jobTitle}" needs verification and the job was not ` +
      "published. Re-add your card under Payment method, then republish the job.";
    await expect(
      page.getByText(englishText, { exact: true }),
    ).toHaveCount(1);

    // 手机 390（#1470）：通知卡片纵向排列，时间（tabular-nums）在文案
    // 下方、不与文案同行，文案用满卡片宽度（≥ 按钮宽 80%），卡片不横向
    // 溢出视口。查完恢复原视口，后面的点击与断言回到桌面布局。
    const mobileViewport = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      const time = unread.locator("span.tabular-nums");
      await expect(time).toHaveCount(1);
      const text = unread.getByText(englishText, { exact: true });
      const buttonBox = await unread.boundingBox();
      const textBox = await text.boundingBox();
      const timeBox = await time.boundingBox();
      expect(buttonBox).not.toBeNull();
      expect(textBox).not.toBeNull();
      expect(timeBox).not.toBeNull();
      // 时间框顶边 ≥ 文案框底边：时间在文案下方。
      expect(timeBox!.y).toBeGreaterThanOrEqual(
        textBox!.y + textBox!.height,
      );
      expect(textBox!.width).toBeGreaterThanOrEqual(
        buttonBox!.width * 0.8,
      );
      expect(buttonBox!.x + buttonBox!.width).toBeLessThanOrEqual(390);
    } finally {
      if (mobileViewport) {
        await page.setViewportSize(mobileViewport);
      }
    }

    // 桌面宽度恢复左右两栏：时间在文案右侧、同一行顶部对齐，不折行。
    const desktopText = await unread
      .getByText(englishText, { exact: true })
      .boundingBox();
    const desktopTime = await unread
      .locator("span.tabular-nums")
      .boundingBox();
    expect(desktopText).not.toBeNull();
    expect(desktopTime).not.toBeNull();
    expect(desktopTime!.x).toBeGreaterThanOrEqual(
      desktopText!.x + desktopText!.width,
    );
    expect(Math.abs(desktopTime!.y - desktopText!.y)).toBeLessThan(4);
    expect(desktopTime!.height).toBeLessThanOrEqual(24);

    // 点它：action 先标记已读，再 302 到付款方式页（不是 Job 详情）。
    // 收款开关关闭，页面是 503 错误页。
    await unread.click();
    await expect(page).toHaveURL(paymentMethodPath);
    await expect(page.getByText("503", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Something went wrong" }),
    ).toBeVisible();

    // 回通知页：未读清零，条目还在但已是已读样式。
    await page.goto("/requester/notifications");
    await expect(page.getByText("Unread: 0")).toBeVisible();
    await expect(page.locator("[data-unread]")).toHaveCount(0);
    await expect(
      page.getByText(englishText, { exact: true }),
    ).toBeVisible();

    // 中文文案：同一条通知是完整固定文案。断言完切回英文，不把语言
    // 偏好漏给后面的步骤（同 #362 的写法）。
    await switchLang(page, "zh-CN", "/requester/notifications");
    await expect(
      page.getByText(
        `工单「${jobTitle}」付款需要验证，未能发布。请到「付款方式」重新绑定，完成后重新发布工单。`,
        { exact: true },
      ),
    ).toHaveCount(1);
    await switchLang(page, "en", "/requester/notifications");
    await expect(
      page.getByText(englishText, { exact: true }),
    ).toHaveCount(1);
  });

  // 站内通知基建（#1778，#1534 拆 1/9；浏览器验收沉淀）：Requester 收的
  // 几类新通知（variationProposed / disputeOpened / disputeResolved /
  // assignmentAbandoned，以及 #1825 的 assignmentAbandonedExpired）显示 en 与 zh-CN 文案（插 Job 标题，取不到回落
  // 编号），点开 302 到跳转表的地址。触发点由后续子票接，这里直插已读行
  //（不改未读数），用例结束删掉，不影响后面步骤的通知条数。
  test("requester-1 站内新通知（含开始后放弃 assignmentAbandonedExpired）：en / zh-CN 文案带标题、取不到回落编号，点开跳到对应地址（#1778、#1825）", async () => {
    const page = requesterPage!;
    const missingJobId = `job-missing-1778-${crypto.randomUUID()}`;
    const rows: { kind: string; params: Record<string, string> }[] = [
      { kind: "variationProposed", params: { jobId, assignmentId } },
      { kind: "disputeOpened", params: { jobId, assignmentId } },
      { kind: "disputeResolved", params: { jobId, assignmentId } },
      { kind: "assignmentAbandoned", params: { jobId, assignmentId } },
      {
        kind: "assignmentAbandoned",
        params: { jobId: missingJobId, assignmentId: "asg-missing-1778" },
      },
      // 开始后放弃（#1825）：单已过期、不会重新开放，文案和开始前不同。
      { kind: "assignmentAbandonedExpired", params: { jobId, assignmentId } },
      {
        kind: "assignmentAbandonedExpired",
        params: { jobId: missingJobId, assignmentId: "asg-missing-1825" },
      },
    ];
    const ids = rows.map(() => crypto.randomUUID());
    try {
      for (const [i, row] of rows.entries()) {
        await pool.query(
          `insert into notifications (id, user_id, kind, params, created_at, read_at)
           values ($1, 'requester-1', $2, $3::jsonb, now(), now())`,
          [ids[i], row.kind, JSON.stringify(row.params)],
        );
      }
      const cases = [
        {
          en: `A Variation has been proposed for job "${jobTitle}". Please review it.`,
          zh: `工单「${jobTitle}」有一项新的 Variation，请查看。`,
          href: `/requester/jobs/${jobId}#variation`,
        },
        {
          en: `A Dispute has been opened for job "${jobTitle}"; an Operator will decide.`,
          zh: `工单「${jobTitle}」已开 Dispute，由运营裁决。`,
          href: `/requester/jobs/${jobId}`,
        },
        {
          en: `The Dispute for job "${jobTitle}" has been resolved.`,
          zh: `工单「${jobTitle}」的 Dispute 已裁决完毕。`,
          href: `/requester/jobs/${jobId}`,
        },
        {
          en: `The assignment for job "${jobTitle}" was abandoned and the job is open to grab again.`,
          zh: `工人已放弃承接的工单「${jobTitle}」，工单重新开放抢单。`,
          href: `/requester/jobs/${jobId}`,
        },
        {
          en: `The assignment for job "${missingJobId}" was abandoned and the job is open to grab again.`,
          zh: `工人已放弃承接的工单「${missingJobId}」，工单重新开放抢单。`,
          href: `/requester/jobs/${missingJobId}`,
        },
        {
          en: `The Worker abandoned job "${jobTitle}" after the Time Window started. The job has expired and will not reopen for grabbing.`,
          zh: `工人在时间窗口开始后放弃了工单「${jobTitle}」，工单已过期，不会重新开放抢单。`,
          href: `/requester/jobs/${jobId}`,
        },
        {
          en: `The Worker abandoned job "${missingJobId}" after the Time Window started. The job has expired and will not reopen for grabbing.`,
          zh: `工人在时间窗口开始后放弃了工单「${missingJobId}」，工单已过期，不会重新开放抢单。`,
          href: `/requester/jobs/${missingJobId}`,
        },
      ];

      await page.goto("/requester/notifications");
      for (const c of cases) {
        await expect(page.getByText(c.en, { exact: true })).toHaveCount(1);
      }
      await switchLang(page, "zh-CN", "/requester/notifications");
      for (const c of cases) {
        await expect(page.getByText(c.zh, { exact: true })).toHaveCount(1);
      }
      await switchLang(page, "en", "/requester/notifications");

      // 逐条点开：action 302 到跳转表的地址（#variation 带锚点）。
      for (const c of cases) {
        await page.goto("/requester/notifications");
        await page
          .locator("main li")
          .filter({ hasText: c.en })
          .getByRole("button")
          .click();
        await expect(page).toHaveURL(c.href);
      }
    } finally {
      await pool.query(`delete from notifications where id = any($1)`, [ids]);
    }
  });

  // #578：本单 Worker 重开自己抢到的 Job 详情，底部是去 Assignment 详情
  // 的入口，不是「已被抢走」；别的 Worker 仍是禁用的「已被抢走」（下面
  // worker-2 的用例继续验证）。
  test("worker-1 重开自己抢到的 Job 详情：入口去 Assignment，不是 Already grabbed（#578）", async () => {
    const page = workerPage!;
    await page.goto(`/worker/jobs/${jobId}`);

    const entry = page.getByRole("link", { name: "View my assignment" });
    await expect(entry).toBeVisible();
    await expect(entry).toHaveAttribute(
      "href",
      `/worker/assignments/${assignmentId}`,
    );
    await expect(
      page.getByRole("button", { name: "Already grabbed" }),
    ).toHaveCount(0);

    // 入口直达 Assignment 详情。
    await entry.click();
    await expect(page).toHaveURL(`/worker/assignments/${assignmentId}`);
    await expect(
      page.getByRole("heading", { name: "E2E main flow job" }),
    ).toBeVisible();
  });

  // #707：本单 Worker 视角的 Job 详情、Assignment 详情，页面和 .data
  // 响应都不下发 Requester 电话（#577 的口径；#705 / #706 的运营侧查询
  // 不能把电话带到 Worker 侧）。只读，复用 worker-1 会话（发码 60 秒
  // 限频）。只断言电话：本单 Worker 本来就看得到完整地址，街道不算
  // 泄漏标记；worker-1 自己的电话是 +64210000002，比对用完整串。
  test("worker-1 的 Job / Assignment 详情：页面与 .data 都没有 Requester 电话（#707）", async () => {
    const page = workerPage!;

    for (const path of [
      `/worker/jobs/${jobId}`,
      `/worker/assignments/${assignmentId}`,
    ]) {
      await page.goto(path);
      expect(await page.content()).not.toContain(REQUESTER_PHONE);

      // .data 是单测够不到的真实出口（turbo-stream 序列化）：与浏览器
      // context 共用 cookie。先确认 200（会话与路由都通），再看 E.164
      // 和国内写法两种电话格式。
      const res = await page.request.get(`${path}.data`);
      expect(res.status()).toBe(200);
      const body = await res.text();
      expect(body).not.toContain(REQUESTER_PHONE);
      expect(body).not.toContain("0210000001");
    }
  });

  // Assignment 聊天页（#105，票面 Browser check）：Grabbed 时双方可发。先
  // worker-1 发一条，下一个用例 requester 在同一页看到并回复。
  // 入口与返回（#1528 聊天入口 1/3，票面 Browser check）：不再直开
  // /assignments/:id/chat，从 Assignment 详情页的「聊天」链接点进去（按角色
  // 找链接：名字重复 Playwright 直接报错），发完再点「Back to details」
  // 回到详情页。
  test("worker-1 从 Assignment 详情页点「聊天」进入聊天页：空状态，发送后消息出现，再返回详情（#105、#1528）", async () => {
    const page = workerPage!;
    await page.goto(`/worker/assignments/${assignmentId}`);

    const chatLink = page.getByRole("link", { name: "Chat", exact: true });
    await expect(chatLink).toHaveAttribute(
      "href",
      `/assignments/${assignmentId}/chat`,
    );
    await chatLink.click();
    await expect(page).toHaveURL(`/assignments/${assignmentId}/chat`);

    // 外壳与空状态：没有消息时显示空状态卡，发送表单在。
    await expect(
      page.getByText("No messages yet"),
    ).toBeVisible();
    const body = page.getByPlaceholder("Type a message");
    await expect(body).toBeVisible();

    await body.fill("Hello from worker");
    await page.getByRole("button", { name: "Send" }).click();

    // POST 后 redirect 回本页：消息出现，元信息行带 Worker 角色标签
    //（标签与时间在同一段落，「Worker · <时间>」，用 containText 断言）。
    const sent = page.locator("li").filter({ hasText: "Hello from worker" });
    await expect(sent).toHaveCount(1);
    await expect(sent.locator("p.text-xs")).toContainText("Worker");
    await expect(page.getByText("No messages yet")).toHaveCount(0);
    // 发送成功后输入框清空，避免重复发送。
    await expect(page.getByPlaceholder("Type a message")).toHaveValue("");

    // 内容翻译（#806，票面 Browser check 1-2）：Worker 切到简体中文再发一条
    // 中文消息（原文语言取发送者界面语言 zh-CN），下一个用例由英文界面的
    // Requester 打开，验证翻译上游 503（#1359）时只显示中文原文。
    await switchLang(page, "zh-CN", `/assignments/${assignmentId}/chat`);
    await page.getByPlaceholder("输入消息").fill("你好，明天见");
    await page.getByRole("button", { name: "发送" }).click();
    await expect(
      page.locator("li").filter({ hasText: "你好，明天见" }),
    ).toHaveCount(1);
    await expect(page.getByPlaceholder("输入消息")).toHaveValue("");
    // 切回英文，不把语言偏好漏给后面的用例。
    await switchLang(page, "en", `/assignments/${assignmentId}/chat`);
    await expect(page.getByPlaceholder("Type a message")).toBeVisible();

    // 返回详情（#1528）：Worker 的返回链接指向这张 Assignment 的详情页，
    // 点击后回到详情（等 URL 变完再断言标题，避免在旧页面上空过）。
    const backToDetail = page.getByRole("link", {
      name: "Back to details",
      exact: true,
    });
    await expect(backToDetail).toHaveAttribute(
      "href",
      `/worker/assignments/${assignmentId}`,
    );
    await backToDetail.click();
    await expect(page).toHaveURL(`/worker/assignments/${assignmentId}`);
    await expect(
      page.getByRole("link", { name: "Chat", exact: true }),
    ).toBeVisible();
  });

  // 入口（#1529；#1530 聊天入口 3/3 的全程点击）：Requester 不再直接输
  // 聊天页网址，从 Job 详情页的「Chat」链接点进去（详情页有未放弃的
  // Assignment 时才出现，#1529），回复后照旧点「Back to details」回详情。
  // 只回复一条：下一用例靠「worker-1 的未读恰好是 1」断言铃铛角标。
  test("requester-1 从 Job 详情页点「Chat」进入聊天页：看到 worker 的消息并回复，再返回 Job 详情（#105、#1529、#1530）", async () => {
    const page = requesterPage!;
    await page.goto(`/requester/jobs/${jobId}`);

    const chatLink = page.getByRole("link", { name: "Chat", exact: true });
    await expect(chatLink).toHaveAttribute(
      "href",
      `/assignments/${assignmentId}/chat`,
    );
    // 进聊天页之前先取桩的请求记录做基线（#1359，#1302 的 E2）：下面只看
    // 进聊天页前后的增量。记录跨用例累积，只有 pathname。
    const requestsBefore = await stubRequests();
    await chatLink.click();
    await expect(page).toHaveURL(`/assignments/${assignmentId}/chat`);

    // Requester 外壳下同一份列表：worker 刚发的消息在，靠角色标签区分。
    await expect(page.getByText("Hello from worker")).toBeVisible();
    // 内容翻译（#806）：worker 用中文（zh-CN）发的消息，英文界面的
    // Requester 打开时语言不同、会走翻译；E2E 给服务进程配了假的
    // GOOGLE_TRANSLATE_API_KEY，GOOGLE_TRANSLATE_API_BASE 指向进程内外部
    // 服务桩、一律 503，拿不到译文——正文只显示中文原文，不出现「机器
    // 翻译」标记和「查看原文」入口。
    await expect(page.getByText("你好，明天见")).toBeVisible();
    await expect(page.getByText("Machine translated")).toHaveCount(0);
    await expect(page.getByText("Show original")).toHaveCount(0);
    // 翻译请求确实打到了桩上（证明没出外网，CI 不连外网）。上游 503 时
    // 失败不写缓存，每次渲染都会再请求，所以只断言增量里有翻译路径，不
    // 对条数做精确断言。
    const requests = (await stubRequests()).slice(requestsBefore.length);
    expect(requests).toContain("/language/translate/v2");

    const body = page.getByPlaceholder("Type a message");
    await body.fill("Hi from requester");
    await page.getByRole("button", { name: "Send" }).click();

    // 两条都在，自己那条的元信息行带 Requester 角色标签（写法同上一用例）。
    const reply = page.locator("li").filter({ hasText: "Hi from requester" });
    await expect(reply).toHaveCount(1);
    await expect(reply.locator("p.text-xs")).toContainText("Requester");
    await expect(page.getByText("Hello from worker")).toBeVisible();
    await expect(page.getByPlaceholder("Type a message")).toHaveValue("");

    // 返回详情（#1528）：Requester 的返回链接指向这张 Job 的详情页，点击后
    // 回到详情。进入方向见本用例开头的「Chat」链接（#1529），回到详情后
    // 链接还在，入口和返回形成闭环。
    const backToDetail = page.getByRole("link", {
      name: "Back to details",
      exact: true,
    });
    await expect(backToDetail).toHaveAttribute("href", `/requester/jobs/${jobId}`);
    await backToDetail.click();
    await expect(page).toHaveURL(`/requester/jobs/${jobId}`);
    await expect(
      page.getByRole("link", { name: "Chat", exact: true }),
    ).toHaveAttribute("href", `/assignments/${assignmentId}/chat`);
  });

  // 站内通知 5a（#836，票面 Browser check）：上一用例 requester 回复后
  // worker-1 收到一条 chatMessage 站内通知（夹具的 marketplace 用
  // FakeNotifier 不落库，聊天 action 走服务端 PostgresNotifier，所以这一步
  // 必须排在 requester 回复之后——此前 worker 没有别的通知，未读恰好是 1）。
  // 顶栏铃铛显示未读角标、aria-label 带数；点铃铛进通知页，点这条通知
  // 标记已读并直达聊天页（#1530：不再跳 Assignment 详情）。聊天页不在
  // Worker 布局里、没有铃铛，所以断言完 URL 后回 Assignment 详情页，布局
  // loader 重跑，角标消失。
  test("worker-1 顶栏铃铛：未读角标，点聊天通知标记已读后直达聊天页、角标消失（#836、#1530）", async () => {
    const page = workerPage!;
    // #1056：直插一条已读的 newJobAvailable（requester-1 那张 Job），
    // Worker 通知页因此有一条带 Job 标题的通知（现有那条 chatMessage
    // 自 #1809 起带 jobId，同样显示 Job 标题，#1785）。必须已读：本用例的未读
    // 断言（铃铛 1、[data-unread] 计数 1）都依赖未读只有 chatMessage。
    await pool.query(
      `insert into notifications (id, user_id, kind, params, created_at, read_at)
       values ($1, 'worker-1', 'newJobAvailable', $2::jsonb, now(), now())`,
      [crypto.randomUUID(), JSON.stringify({ jobId })],
    );
    await page.goto("/worker/jobs");

    const bell = page.getByRole("link", { name: "Notifications (1 unread)" });
    await expect(bell).toBeVisible();
    await expect(bell).toHaveAttribute("href", "/worker/notifications");
    // 角标是铃铛链接里唯一的 span，显示未读数。
    await expect(bell.locator("span")).toHaveText("1");

    await bell.click();
    await expect(page).toHaveURL("/worker/notifications");

    // #1056：newJobAvailable 那一行插 Job 标题，不出现 jobId 或 UUID
    // 形态的回落编号。chatMessage 那行的文案见下面 #1785 的断言。
    // 1280 宽（默认视口）截一张。
    // （Worker 外壳的内容区是 div 不是 main，列表用 ul li 锚定。）
    const newJobRow = page.locator("ul li").filter({
      hasText: `New job "${jobTitle}" is available to grab.`,
    });
    await expect(newJobRow).toBeVisible();
    const newJobRowText = (await newJobRow.textContent()) ?? "";
    expect(newJobRowText).not.toContain(jobId);
    expect(newJobRowText).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);

    // #1785（票面 Browser check）：上一用例 requester 回复产生的
    // chatMessage 经真实 chat.ts 写入、带 jobId，通知行插 Job 标题；同一
    // 行不出现 Assignment UUID，也不带聊天正文（#27 红线）。
    const chatRow = page.locator("ul li").filter({
      hasText: `New chat message on job "${jobTitle}".`,
    });
    await expect(chatRow).toHaveCount(1);
    const chatRowText = (await chatRow.textContent()) ?? "";
    expect(chatRowText).not.toContain(assignmentId);
    expect(chatRowText).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(chatRowText).not.toContain("Hi from requester");
    await page.screenshot({
      path: "test-results/worker-1056-notifications-1280.png",
    });

    // #1051（票面 Browser check）：390 宽下通知页——顶栏标题用通知页
    // 自己的标题（不再是 Jobs），底栏一项都不高亮（底栏四项里没有通知）。
    // 用 header h1 锚定外壳顶栏标题：通知页自己的 PageHeader 也是 h1
    // "Notifications"，但不在 <header> 里。
    const originalViewport = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await expect(page.locator("header h1")).toHaveText("Notifications");
      await expect(page.locator('[aria-current="page"]')).toHaveCount(0);
      // #1056：带标题的那一行在 390 宽下同样可见（引号写法即 #1184 的
      // 断言）。#1148：390 宽的引号浏览器验收证据，en 一张。
      await expect(newJobRow).toBeVisible();
      await page.screenshot({
        path: "test-results/worker-1051-notifications-390.png",
      });
      await page.screenshot({
        path: "test-results/worker-1056-notifications-390.png",
      });
      await page.screenshot({
        path: "test-results/worker-1148-notifications-390-en.png",
      });

      // #1148（票面 Browser check）：切 zh-CN 后同一行用「」括住标题，
      // 再截一张；switchLang 只提交表单不等跳转，用中文文案断言等页面
      // 稳定（写法同 #362 / #383 的用例）。
      const zhNewJobRow = page.locator("ul li").filter({
        hasText: `新工单「${jobTitle}」可以抢单。`,
      });
      await switchLang(page, "zh-CN", "/worker/notifications");
      await expect(zhNewJobRow).toBeVisible();
      // #1785：zh-CN 下聊天通知同样插标题，用「」括住。
      await expect(
        page.locator("ul li").filter({
          hasText: `工单「${jobTitle}」有新的聊天消息。`,
        }),
      ).toHaveCount(1);
      await page.screenshot({
        path: "test-results/worker-1148-notifications-390-zh-CN.png",
      });

      // 切回英文，不把语言偏好漏给后面的用例（error-pages.spec.ts 也会改
      // worker-1 的 users.lang，见那边的注释）；等英文文案出现再继续。
      await switchLang(page, "en", "/worker/notifications");
      await expect(newJobRow).toBeVisible();
    } finally {
      if (originalViewport) {
        await page.setViewportSize(originalViewport);
      }
    }

    const unread = page.locator("[data-unread]");
    await expect(unread).toHaveCount(1);
    await unread.click();
    // #1530：聊天通知直达本单聊天页，落到的就是刚才那段对话。
    await expect(page).toHaveURL(`/assignments/${assignmentId}/chat`);
    await expect(page.getByText("Hi from requester")).toBeVisible();

    // 角标消失要在 Worker 布局里看（聊天页没有铃铛）：回 Assignment 详情
    // 页，布局 loader 重跑后未读清零，角标消失，aria-label 不再带数。
    await page.goto(`/worker/assignments/${assignmentId}`);
    const quiet = page.getByRole("link", { name: "Notifications", exact: true });
    await expect(quiet).toBeVisible();
    await expect(quiet.locator("span")).toHaveCount(0);
  });

  // 站内通知基建（#1778，#1534 拆 1/9；浏览器验收沉淀）：Worker 收的新
  // 通知（variationResponded 批准 / 拒绝、disputeOpened / disputeResolved、
  // credentialReviewed 通过 / 驳回）显示 en 与 zh-CN 文案，点开 302 到跳转
  // 表的地址；上一用例留下的 newJobAvailable 点开直达 Job 详情（#1534 的
  // 决定，作废 #539 的「先回本页」）。直插已读行，用例结束删掉。
  test("worker-1 新通知：en / zh-CN 文案，点开跳到对应地址；newJobAvailable 直达 Job 详情（#1778）", async () => {
    const page = workerPage!;
    const rows: { kind: string; params: Record<string, string | boolean> }[] = [
      { kind: "variationResponded", params: { jobId, assignmentId, approved: true } },
      { kind: "variationResponded", params: { jobId, assignmentId, approved: false } },
      { kind: "disputeOpened", params: { jobId, assignmentId } },
      { kind: "disputeResolved", params: { jobId, assignmentId } },
      { kind: "credentialReviewed", params: { credentialId: "cred-e2e-1778-a", verified: true } },
      { kind: "credentialReviewed", params: { credentialId: "cred-e2e-1778-b", verified: false } },
    ];
    const ids = rows.map(() => crypto.randomUUID());
    try {
      for (const [i, row] of rows.entries()) {
        await pool.query(
          `insert into notifications (id, user_id, kind, params, created_at, read_at)
           values ($1, 'worker-1', $2, $3::jsonb, now(), now())`,
          [ids[i], row.kind, JSON.stringify(row.params)],
        );
      }
      const assignmentPath = `/worker/assignments/${assignmentId}`;
      const cases = [
        {
          en: `The Variation for job "${jobTitle}" was approved.`,
          zh: `工单「${jobTitle}」的 Variation 已批准。`,
          href: assignmentPath,
        },
        {
          en: `The Variation for job "${jobTitle}" was rejected.`,
          zh: `工单「${jobTitle}」的 Variation 已拒绝。`,
          href: assignmentPath,
        },
        {
          en: `A Dispute has been opened for job "${jobTitle}"; an Operator will decide.`,
          zh: `工单「${jobTitle}」已开 Dispute，由运营裁决。`,
          href: assignmentPath,
        },
        {
          en: `The Dispute for job "${jobTitle}" has been resolved.`,
          zh: `工单「${jobTitle}」的 Dispute 已裁决完毕。`,
          href: assignmentPath,
        },
        {
          en: "Your Credential has been verified.",
          zh: "你的 Credential 已通过核验。",
          href: "/worker/credentials",
        },
        {
          en: "Your Credential was rejected. Please update it and submit it again.",
          zh: "你的 Credential 已被驳回，请更新后重新提交。",
          href: "/worker/credentials",
        },
        {
          en: `New job "${jobTitle}" is available to grab.`,
          zh: `新工单「${jobTitle}」可以抢单。`,
          href: `/worker/jobs/${jobId}`,
        },
      ];

      await page.goto("/worker/notifications");
      for (const c of cases) {
        await expect(page.getByText(c.en, { exact: true })).toHaveCount(1);
      }
      await switchLang(page, "zh-CN", "/worker/notifications");
      for (const c of cases) {
        await expect(page.getByText(c.zh, { exact: true })).toHaveCount(1);
      }
      await switchLang(page, "en", "/worker/notifications");

      for (const c of cases) {
        await page.goto("/worker/notifications");
        await page
          .locator("ul li")
          .filter({ hasText: c.en })
          .getByRole("button")
          .click();
        await expect(page).toHaveURL(c.href);
      }
    } finally {
      await pool.query(`delete from notifications where id = any($1)`, [ids]);
    }
  });

  // 自动抢单的两个站内通知事件（#1951，#1114 拆 3/9；浏览器验收沉淀）：
  // autoGrabbed 带 Job 标题、不出现地址和价格，点开 302 到 Assignment
  // 详情并标记已读；autoGrabPaused 不带业务数据，点开到 Auto-Grab Rule
  // 设置页。直插未读行（发事件的是 #1114 的其他子票），用例结束删掉。
  test("worker-1 自动抢单通知：autoGrabbed / autoGrabPaused 的 en / zh-CN 文案，点开跳 Assignment 详情与设置页并标记已读（#1951）", async () => {
    const page = workerPage!;
    const grabbedId = crypto.randomUUID();
    const pausedId = crypto.randomUUID();
    const grabbed = {
      en: `Your Auto-Grab Rule grabbed job "${jobTitle}" for you.`,
      zh: `你的 Auto-Grab Rule 已为你抢到工单「${jobTitle}」。`,
    };
    const paused = {
      en: "Your Auto-Grab Rule has been paused because your Reliability fell below the threshold. It takes effect again automatically once your Reliability recovers.",
      zh: "你的 Auto-Grab Rule 已暂停：Reliability 低于门槛。Reliability 回到门槛后会自动恢复生效。",
    };
    try {
      await pool.query(
        `insert into notifications (id, user_id, kind, params, created_at)
         values ($1, 'worker-1', 'autoGrabbed', $2::jsonb, now()),
                ($3, 'worker-1', 'autoGrabPaused', '{}'::jsonb, now())`,
        [grabbedId, JSON.stringify({ jobId, assignmentId }), pausedId],
      );
      const { rows } = await pool.query<{ address_street: string; address_suburb: string }>(
        `select address_street, address_suburb from jobs where id = $1`,
        [jobId],
      );
      const job = rows[0]!;

      await page.goto("/worker/notifications");
      const grabbedRow = page.locator("ul li").filter({ hasText: grabbed.en });
      await expect(grabbedRow).toHaveCount(1);
      await expect(page.locator("ul li").filter({ hasText: paused.en })).toHaveCount(1);

      await switchLang(page, "zh-CN", "/worker/notifications");
      const grabbedZh = page.locator("ul li").filter({ hasText: grabbed.zh });
      await expect(grabbedZh).toHaveCount(1);
      await expect(page.locator("ul li").filter({ hasText: paused.zh })).toHaveCount(1);
      // 不含业务数据：先断言唯一，再否定地址与价格（价格显示带 NZ$ / $）。
      const zhText = await grabbedZh.innerText();
      expect(zhText).not.toContain(job.address_street);
      expect(zhText).not.toContain(job.address_suburb);
      expect(zhText).not.toContain("$");
      await switchLang(page, "en", "/worker/notifications");

      await page.goto("/worker/notifications");
      await page
        .locator("ul li")
        .filter({ hasText: grabbed.en })
        .getByRole("button")
        .click();
      await expect(page).toHaveURL(`/worker/assignments/${assignmentId}`);
      await page.goto("/worker/notifications");
      await expect(
        page.locator("ul li").filter({ hasText: grabbed.en }).locator("[data-unread]"),
      ).toHaveCount(0);

      await page
        .locator("ul li")
        .filter({ hasText: paused.en })
        .getByRole("button")
        .click();
      await expect(page).toHaveURL("/worker/me/auto-grab");

      const read = await pool.query<{ id: string }>(
        `select id from notifications where id = any($1) and read_at is not null`,
        [[grabbedId, pausedId]],
      );
      expect(read.rows).toHaveLength(2);
    } finally {
      await pool.query(`delete from notifications where id = any($1)`, [
        [grabbedId, pausedId],
      ]);
    }
  });

  // No-show 申诉裁定的两个专用通知（#2732，浏览器验收沉淀）：Worker 的
  // noShowAppealResolved 按 overturned 分「申诉成立」「No-show 维持」两条
  // 文案，点开 302 到 Assignment 详情；Requester 的
  // noShowOverturnedRequester 一条文案，点开到 Job 详情。en / zh-CN 都
  // 按整段文案断言，不复用 disputeResolved。真正发出在 #2733，这里直插
  // 未读行，用例结束删掉，不影响后面步骤的通知条数。
  test("No-show 申诉裁定通知：Worker 成立 / 维持与 Requester 撤销的 en / zh-CN 文案，点开跳 Assignment / Job 详情（#2732）", async () => {
    const worker = workerPage!;
    const requester = requesterPage!;
    const overturnedId = crypto.randomUUID();
    const upheldId = crypto.randomUUID();
    const requesterNoticeId = crypto.randomUUID();
    const overturned = {
      en: `Your No-show appeal for job "${jobTitle}" was accepted; the deducted Reliability has been restored.`,
      zh: `你的 No-show 申诉成立，扣掉的 Reliability 已恢复（工单「${jobTitle}」）。`,
    };
    const upheld = {
      en: `Your No-show appeal for job "${jobTitle}" was rejected; the No-show stands.`,
      zh: `你的 No-show 申诉未成立，No-show 维持（工单「${jobTitle}」）。`,
    };
    const requesterText = {
      en: `The Worker's No-show for job "${jobTitle}" has been overturned; the refund is not affected.`,
      zh: `该工人的 No-show 已撤销，退款不受影响（工单「${jobTitle}」）。`,
    };
    try {
      await pool.query(
        `insert into notifications (id, user_id, kind, params, created_at)
         values ($1, 'worker-1', 'noShowAppealResolved', $2::jsonb, now()),
                ($3, 'worker-1', 'noShowAppealResolved', $4::jsonb, now()),
                ($5, 'requester-1', 'noShowOverturnedRequester', $6::jsonb, now())`,
        [
          overturnedId,
          JSON.stringify({ jobId, assignmentId, overturned: true }),
          upheldId,
          JSON.stringify({ jobId, assignmentId, overturned: false }),
          requesterNoticeId,
          JSON.stringify({ jobId, assignmentId }),
        ],
      );

      // Worker：两条文案按元素各恰好一条（exact：整段一字不差）。
      await worker.goto("/worker/notifications");
      await expect(worker.getByText(overturned.en, { exact: true })).toHaveCount(1);
      await expect(worker.getByText(upheld.en, { exact: true })).toHaveCount(1);
      await switchLang(worker, "zh-CN", "/worker/notifications");
      await expect(worker.getByText(overturned.zh, { exact: true })).toHaveCount(1);
      await expect(worker.getByText(upheld.zh, { exact: true })).toHaveCount(1);
      await switchLang(worker, "en", "/worker/notifications");

      // 成立 / 维持都跳本单 Assignment 详情，并标记已读。
      for (const text of [overturned.en, upheld.en]) {
        await worker.goto("/worker/notifications");
        await worker
          .locator("ul li")
          .filter({ hasText: text })
          .getByRole("button")
          .click();
        await expect(worker).toHaveURL(`/worker/assignments/${assignmentId}`);
      }

      // Requester：一条撤销文案，点开到 Job 详情。
      await requester.goto("/requester/notifications");
      await expect(
        requester.getByText(requesterText.en, { exact: true }),
      ).toHaveCount(1);
      await switchLang(requester, "zh-CN", "/requester/notifications");
      await expect(
        requester.getByText(requesterText.zh, { exact: true }),
      ).toHaveCount(1);
      await switchLang(requester, "en", "/requester/notifications");
      await requester
        .locator("main li")
        .filter({ hasText: requesterText.en })
        .getByRole("button")
        .click();
      await expect(requester).toHaveURL(`/requester/jobs/${jobId}`);

      const read = await pool.query<{ id: string }>(
        `select id from notifications where id = any($1) and read_at is not null`,
        [[overturnedId, upheldId, requesterNoticeId]],
      );
      expect(read.rows).toHaveLength(3);
    } finally {
      await pool.query(`delete from notifications where id = any($1)`, [
        [overturnedId, upheldId, requesterNoticeId],
      ]);
    }
  });

  test("抢单后：worker-1 的可抢列表里这张单消失，同名的另一张还在", async () => {
    const page = workerPage!;
    await page.goto("/worker/jobs");

    await expect(page.locator(`a[href="/worker/jobs/${jobId}"]`)).toHaveCount(0);
    // 「别的 Requester」那张仍是 open，标题相同，还在列表里。
    await expect(page.getByText("E2E main flow job")).toBeVisible();
  });

  // 质保期 N = 0（#329，票面 Browser check）：delivery 类目的 Job 详情
  // 显示「No warranty」，不出现天数。#689（票面 Browser check）：同一张
  // 送货单 Grab 前还显示货物尺寸和重量（180 kg），Pickup Reference 与
  // 送达街道不下发。
  test("worker-1 打开 delivery 类目的可抢 Job 详情：No warranty、尺寸与重量可见且不泄露提货单号与送达街道（#329 / #689）", async () => {
    const page = workerPage!;
    const noWarrantyJob = await publishE2eJob(
      "requester-1",
      "E2E no-warranty job",
      "delivery",
    );
    noWarrantyJobId = noWarrantyJob.id;
    await page.goto(`/worker/jobs/${noWarrantyJob.id}`);

    await expect(page.getByText("No warranty", { exact: true })).toBeVisible();
    await expect(page.getByText("days", { exact: true })).toHaveCount(0);
    // 货物尺寸和重量（#689）：取值来自 support/flow 的 delivery 载荷。
    // 标签和值同段渲染（写法同 warranty），按值断言；标签三语在
    // Browser check 截图与路由测试里覆盖。
    await expect(
      page.getByText("12 lengths of 4.8 m timber"),
    ).toBeVisible();
    await expect(page.getByText("180 kg")).toBeVisible();
    // Grab 前不下发 Pickup Reference 与送达街道（restricted 字段）。
    await expect(page.getByText("PM-48213")).toHaveCount(0);
    await expect(page.getByText("128 Ponsonby Road")).toHaveCount(0);
  });

  // #739（票面 Browser check）：主单已被 worker-1 接，requester-1 的
  // 详情页出现标记卡——未标记时「收藏 / 拉黑」两个按钮。点拉黑后显示
  // 「Blocked」+ Remove、两个标记按钮消失；#874 的过滤让 worker-1 的
  // 可抢列表里 requester-1 的其他 open Job（上一条的 no-warranty 单）按
  // 不存在处理，别的 Requester 的同名单不受影响。点 Remove 后按钮回来、
  // no-warranty 单重新可见——整场结束时标记清零，不影响后面 worker-1
  // 接 requester-1 单的步骤（标 Block 也不动这张已接下的单，#874 设计）。
  test("requester-1 详情页拉黑接单的 Worker：显示已拉黑与取消，worker 可抢列表按 Block 过滤（#739）", async () => {
    const page = requesterPage!;
    await page.goto(`/requester/jobs/${jobId}`);

    const favorite = page.getByRole("button", { name: "Favorite this worker" });
    const block = page.getByRole("button", { name: "Block this worker" });
    await expect(favorite).toBeVisible();
    await expect(block).toBeVisible();

    await block.click();
    // 302 回详情：已拉黑状态 + Remove，两个标记按钮消失。
    await expect(page.getByText("Blocked", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Remove" })).toBeVisible();
    await expect(favorite).toHaveCount(0);
    await expect(block).toHaveCount(0);

    // worker-1 的可抢列表（#874）：requester-1 的 no-warranty 单消失，
    // 别的 Requester 的同名单（E2E main flow job）还在。
    const workerList = workerPage!;
    await workerList.goto("/worker/jobs");
    await expect(
      workerList.locator(`a[href="/worker/jobs/${noWarrantyJobId}"]`),
    ).toHaveCount(0);
    await expect(workerList.getByText("E2E main flow job")).toBeVisible();

    // 点 Remove：两个标记按钮回来、Blocked 状态消失，可抢列表恢复。
    await page.getByRole("button", { name: "Remove" }).click();
    await expect(favorite).toBeVisible();
    await expect(block).toBeVisible();
    await expect(page.getByText("Blocked", { exact: true })).toHaveCount(0);

    await workerList.goto("/worker/jobs");
    await expect(
      workerList.locator(`a[href="/worker/jobs/${noWarrantyJobId}"]`),
    ).toBeVisible();
  });

  // #2260（#1479 拆 2/4，票面 Browser check）：Favorite / Block 名单页
  // /requester/workers 只读查看。上一条收尾已把标记清零：先看到空状态；
  // 在主单详情页收藏 worker-1 后直接打开名单页地址（导航入口由 #2318
  // 接上，走通场景见下面 #2318 的用例），
  // 表格恰好一行、类型 Favorite、标题链到主单详情；.data 里不含
  // workerId（#739）。点标题跳到详情页。收尾点 Remove 把标记清零，不影响
  // 后面的步骤（Favorite 会改变发布页的专属期判断）。
  test("requester-1 名单页：空状态，收藏接单 Worker 后一行 Favorite 链到主单详情，数据不含 workerId（#2260）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/workers");
    await expect(
      page.getByRole("heading", { level: 1, name: "Favorites & blocks" }),
    ).toBeVisible();
    // #2317（票面 Browser check）：标签页标题与 h1 同一用词；zh-CN 下 h1 /
    // 标题是「收藏与拉黑」。走真实 /lang action 切语言，断言完切回英文，
    // 不把语言偏好漏给后面的步骤。
    await expect(page).toHaveTitle("Favorites & blocks · Worko");
    await switchLang(page, "zh-CN", "/requester/workers");
    try {
      await expect(
        page.getByRole("heading", { level: 1, name: "收藏与拉黑" }),
      ).toBeVisible();
      await expect(page).toHaveTitle("收藏与拉黑 · Worko");
    } finally {
      await switchLang(page, "en", "/requester/workers");
    }
    await expect(
      page.getByRole("heading", { level: 1, name: "Favorites & blocks" }),
    ).toBeVisible();
    await expect(
      page.getByText("You have not marked any workers yet."),
    ).toBeVisible();
    await expect(page.locator("table")).toHaveCount(0);

    await page.goto(`/requester/jobs/${jobId}`);
    await page.getByRole("button", { name: "Favorite this worker" }).click();
    await expect(page.getByText("Favorited", { exact: true })).toBeVisible();

    try {
      await page.goto("/requester/workers");
      const rows = page.locator("tbody tr");
      await expect(rows).toHaveCount(1);
      await expect(rows.first().locator("td").first()).toHaveText("Favorite");
      const link = rows.first().getByRole("link");
      await expect(link).toHaveAttribute("href", `/requester/jobs/${jobId}`);
      await expect(link).toHaveText("E2E main flow job");

      // 行已渲染，再断言 .data 里没有 Worker 的 id（否定断言不空过）。
      const data = await page.evaluate(async () => {
        const res = await fetch("/requester/workers.data");
        return { status: res.status, body: await res.text() };
      });
      expect(data.status).toBe(200);
      expect(data.body).toContain(jobId);
      expect(data.body).not.toContain("worker-1");

      await link.click();
      await expect(page).toHaveURL(`/requester/jobs/${jobId}`);
    } finally {
      await page.goto(`/requester/jobs/${jobId}`);
      await page.getByRole("button", { name: "Remove" }).click();
      await expect(
        page.getByRole("button", { name: "Favorite this worker" }),
      ).toBeVisible();
    }

    // #2306：撤销后行数减少（1 → 0），名单页重新渲染成空状态、没有残留
    // 的行（行 key 改用 jobId 后，行数变化不再靠下标对齐）。
    await page.goto("/requester/workers");
    await expect(
      page.getByText("You have not marked any workers yet."),
    ).toBeVisible();
    await expect(page.locator("tbody tr")).toHaveCount(0);
  });

  // #2307（#2261 拆 3b，票面 Browser check）：名单页按 jobId 撤销。上一条
  // 收尾已把标记清零：在主单详情页拉黑 worker-1，名单页出现一行 Block、
  // 行内有 Remove 按钮，表单只带 jobId（不带 workerId，#739）；点 Remove
  // 后回到 /requester/workers、这一行消失、显示空状态；详情页的标记按钮
  // 回来（标记确实删了）。整场结束时标记清零，不影响后面的步骤。
  test("requester-1 名单页撤销：拉黑接单 Worker 后在名单页点 Remove，行消失回到空状态（#2307）", async () => {
    const page = requesterPage!;
    await page.goto(`/requester/jobs/${jobId}`);
    await page.getByRole("button", { name: "Block this worker" }).click();
    await expect(page.getByText("Blocked", { exact: true })).toBeVisible();

    try {
      await page.goto("/requester/workers");
      const rows = page.locator("tbody tr");
      await expect(rows).toHaveCount(1);
      const row = rows.first();
      await expect(row.locator("td").first()).toHaveText("Block");
      const remove = row.getByRole("button", { name: "Remove" });
      await expect(remove).toBeVisible();
      // 表单只提交一个 hidden 的 jobId，值是这一行的 Job。
      const fields = await row
        .locator("form input")
        .evaluateAll((inputs) =>
          inputs.map((i) => [
            (i as HTMLInputElement).name,
            (i as HTMLInputElement).value,
          ]),
        );
      expect(fields).toEqual([["jobId", jobId]]);

      await remove.click();
      await expect(page).toHaveURL("/requester/workers");
      await expect(
        page.getByText("You have not marked any workers yet."),
      ).toBeVisible();
      await expect(page.locator("tbody tr")).toHaveCount(0);
    } finally {
      // 失败时也把标记清零：已撤销则详情页直接是两个标记按钮。
      await page.goto(`/requester/jobs/${jobId}`);
      const removeOnDetail = page.getByRole("button", { name: "Remove" });
      if ((await removeOnDetail.count()) > 0) {
        await removeOnDetail.click();
      }
    }
    await expect(
      page.getByRole("button", { name: "Block this worker" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Favorite this worker" }),
    ).toBeVisible();
  });

  // #2318（#2262 拆 4b，#1479 场景验收）：名单入口恢复后的走通 e2e。
  // 上一条收尾已把标记清零：在 Job 详情页收藏 worker-1 → 从导航点进名单页，
  // 看到这一行（标题链接到该 Job）→ 点撤销后这一行消失 → 回到详情页，
  // Favorite / Block 两个按钮都恢复。整场结束时标记清零，不影响后面的
  // 步骤（Favorite 会改变发布页的专属期判断）。
  test("requester-1 名单走通：详情页收藏，从导航进名单页看到该行，撤销后行消失、详情页按钮恢复（#2318）", async () => {
    const page = requesterPage!;
    await page.goto(`/requester/jobs/${jobId}`);
    await page.getByRole("button", { name: "Favorite this worker" }).click();
    await expect(page.getByText("Favorited", { exact: true })).toBeVisible();

    try {
      // 从导航点进名单页：导航链接与名单页 h1 同名，限定在 nav 里找。
      await page
        .getByRole("navigation", { name: "Requester main navigation" })
        .getByRole("link", { name: "Favorites & blocks" })
        .click();
      await expect(page).toHaveURL("/requester/workers");
      await expect(
        page.getByRole("heading", { level: 1, name: "Favorites & blocks" }),
      ).toBeVisible();
      // 票面 Browser check：名单页上名单入口高亮，「My jobs」不高亮；
      // 手机底栏（桌面视口隐藏，用 locator）的名单入口同样高亮。
      const mainNav = page.getByRole("navigation", {
        name: "Requester main navigation",
      });
      await expect(
        mainNav.getByRole("link", { name: "Favorites & blocks" }),
      ).toHaveAttribute("aria-current", "page");
      await expect(
        mainNav.getByRole("link", { name: "My jobs" }),
      ).not.toHaveAttribute("aria-current", "page");
      await expect(
        page.locator(
          'nav[aria-label="Requester mobile navigation"] a[href="/requester/workers"]',
        ),
      ).toHaveAttribute("aria-current", "page");

      // 恰好一行、标题链接指向主单（主链路里有多张同名「E2E main flow
      // job」，按 href 区分）；行渲染出来之后再点行内的 Remove。
      const rows = page.locator("tbody tr");
      await expect(rows).toHaveCount(1);
      const row = rows.first();
      await expect(row.locator("td").first()).toHaveText("Favorite");
      const link = row.getByRole("link");
      await expect(link).toHaveAttribute("href", `/requester/jobs/${jobId}`);
      const remove = row.getByRole("button", { name: "Remove" });
      await expect(remove).toBeVisible();
      await remove.click();
      await expect(page).toHaveURL("/requester/workers");
      await expect(rows).toHaveCount(0);
      await expect(
        page.getByText("You have not marked any workers yet."),
      ).toBeVisible();
    } finally {
      // 失败时也把标记清零（写法照上面 #2217 用例的 finally）：已撤销则
      // 名单里已没有这一行，removeRequesterMark 再删一次也不影响。
      await repo.removeRequesterMark("requester-1", "worker-1");
    }

    await page.goto(`/requester/jobs/${jobId}`);
    await expect(
      page.getByRole("button", { name: "Favorite this worker" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Block this worker" }),
    ).toBeVisible();
  });

  // 我的工单列表（#300，票面 Browser check）：刚抢的单在「进行中」，
  // 卡片链接到 Assignment 详情；此时还没验收，「已完成」是空状态。
  // 同名单按卡片链接的 href 区分（同上）。
  test("worker-1 我的工单：进行中出现刚抢的单（#300）", async () => {
    const page = workerPage!;
    await page.goto("/worker/assignments");

    const card = page.locator(`a[href="/worker/assignments/${assignmentId}"]`);
    await expect(card).toBeVisible();
    await expect(card).toContainText("E2E main flow job");
    await expect(card.getByText("Grabbed", { exact: true })).toBeVisible();
    await expect(
      page.getByText("No completed assignments yet"),
    ).toBeVisible();
  });

  // 内容翻译（#808，票面 Browser check 1-2）：Worker 切到简体中文打开两个
  // 列表——Job 标题原文是 en，阅读者语言不同会走翻译；E2E 的翻译上游
  // 是回 503 的桩（#1359），拿不到译文，标题只显示英文原文，列表照常
  // 渲染。切回英文，不把语言偏好漏给后面的用例（写法同 #806 的聊天用例）。
  test("worker-1 切中文后：两个列表的标题上游 503 时照常显示英文原文（#808）", async () => {
    const page = workerPage!;
    await switchLang(page, "zh-CN", "/worker/jobs");
    // 可抢列表：标题照常显示原文（卡片数不变，同名单唯一）。
    await expect(page.getByText("E2E main flow job")).toBeVisible();
    // 我的工单：进行中那单的标题照常显示原文（组标题此时是中文文案）。
    await page.goto("/worker/assignments");
    const card = page.locator(`a[href="/worker/assignments/${assignmentId}"]`);
    await expect(card).toBeVisible();
    await expect(card).toContainText("E2E main flow job");
    await expect(page.getByText("进行中")).toBeVisible();

    // #2475：失败的译文不写缓存（下次请求重试）——上面已经走过一次可抢
    // 列表、上游 503；再打开一次，增量里仍有翻译请求打到桩上（缓存若
    // 记下了失败，这次就不会再请求），标题照常显示原文。
    const requestsBefore = await stubRequests();
    await page.goto("/worker/jobs");
    await expect(page.getByText("E2E main flow job")).toBeVisible();
    const requests = (await stubRequests()).slice(requestsBefore.length);
    expect(requests).toContain("/language/translate/v2");

    await switchLang(page, "en", "/worker/jobs");
    await expect(page.getByText("E2E main flow job")).toBeVisible();
  });

  // 列表标题译文批量读取（#2476）：一页标题的已有译文一次批量取缓存。
  // E2E 的翻译上游是回 503 的桩，拿不到真译文；这里直接往译文缓存表
  // 预置「E2E main flow job」en→zh-CN 的译文，Worker 切中文打开两个
  // 列表，卡片显示缓存里的译文（命中缓存不调上游）。查库次数固定为 1
  // 由 postgres-repository.test.ts「批量取 1 行 / 5 行已缓存标题」与
  // 两个路由测试的 getManyCalls 断言覆盖。结束删掉这条缓存、切回英文，
  // 不影响后面断言英文标题的用例。
  test("worker-1 切中文后：两个列表的标题显示缓存里的译文（#2476）", async () => {
    const page = workerPage!;
    const translated = "【E2E 译文】主链路工单";
    const sourceHash = sourceHashOf({ text: "E2E main flow job", lang: "en" });
    await pool.query(
      `insert into content_translations (source_hash, target_lang, translated, created_at)
       values ($1, 'zh-CN', $2, now())
       on conflict (source_hash, target_lang) do update set translated = excluded.translated`,
      [sourceHash, translated],
    );
    try {
      await switchLang(page, "zh-CN", "/worker/jobs");
      await expect(page.getByText(translated)).toBeVisible();
      await expect(page.getByText("E2E main flow job")).toHaveCount(0);

      await page.goto("/worker/assignments");
      const card = page.locator(
        `a[href="/worker/assignments/${assignmentId}"]`,
      );
      await expect(card).toBeVisible();
      await expect(card).toContainText(translated);
      await expect(card).not.toContainText("E2E main flow job");
      await expect(page.getByText("进行中")).toBeVisible();
    } finally {
      await pool.query(
        `delete from content_translations where source_hash = $1 and target_lang = 'zh-CN'`,
        [sourceHash],
      );
      await switchLang(page, "en", "/worker/jobs");
    }
    await expect(page.getByText("E2E main flow job")).toBeVisible();
  });

  // #153（手机布局 2/2，票面 Browser check 的长内容情况）：390×844 下可抢
  // 列表超过一屏，TabBar 仍贴视口底部、页面本身不滚（只有中间内容区滚）。
  // 复用本组已登录的 worker-1 页面（同号 60 秒限频，不重新登录）。
  test("worker-1 手机 390：列表超一屏时 TabBar 贴视口底、只有中间区域滚动（#153）", async () => {
    const page = workerPage!;
    // 夹具再发 8 张不同标题的 open Job（标题互不相同，避免按标题断言的
    // 用例命中多行）：加上已有那张共 9 张卡片，390 宽下超过一屏。
    for (let i = 1; i <= 8; i++) {
      await publishE2eJob("requester-1", `E2E tall list job ${i}`);
    }

    const original = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await page.goto("/worker/jobs");
      // 列表上方新增排序切换条（#1829）后页面上有两个 nav[aria-label]，
      // 泛化选择器会撞上 strict mode：点名 TabBar 的可访问名（本组用例
      // 跑在英文界面上，#385 等也断言英文标题）。
      const tabbar = page.locator('nav[aria-label="Worker main navigation"]');
      await expect(tabbar).toBeVisible();

      // TabBar 底边贴视口底部（844），页面级滚动条始终不动。
      const expectPinned = async () => {
        const box = await tabbar.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.y + box!.height).toBeCloseTo(844, 0);
        expect(
          await page.evaluate(() => document.scrollingElement!.scrollTop),
        ).toBe(0);
      };
      await expectPinned();

      // 中间滚动区（TabBar 的前一个兄弟节点）滚到底再断言一次。
      const scrolled = await page.evaluate(() => {
        const scroller = document.querySelector(
          'nav[aria-label="Worker main navigation"]',
        )!.previousElementSibling as HTMLElement;
        scroller.scrollTop = scroller.scrollHeight;
        return scroller.scrollTop;
      });
      expect(scrolled).toBeGreaterThan(0);
      await expectPinned();
    } finally {
      // playwright.config.ts 只配了 Desktop Chrome：用完改回原视口，
      // 免得影响后面的用例。
      if (original) {
        await page.setViewportSize(original);
      }
    }
  });

  // #160：pathname 变化时外壳内容区滚回顶部（框架的 ScrollRestoration 只管
  // window）。复用上一条留下的 9 张卡片和已登录的 worker-1 页面（同号 60 秒
  // 限频，不重新登录）。
  test("worker-1 手机 390：列表滚到底后点进详情，内容区从顶部开始显示（#160）", async () => {
    const page = workerPage!;
    const original = page.viewportSize();
    // 高度降到 460：详情页（夹具描述只有一句话）在 844 高下不满一屏，
    // scrollHeight <= clientHeight 时浏览器会自动把 scrollTop 夹到 0，
    // 去掉归零也照样通过。560 下可滚范围只有 26px，460 下约 126px；
    // 下面先断言详情页能滚（> 100）再 poll 归零。
    await page.setViewportSize({ width: 390, height: 460 });
    try {
      await page.goto("/worker/jobs");
      // 外壳滚动区还是 TabBar 的前一个兄弟节点；root 的内容包裹层也带
      // data-scroll-reset，不能用「第一个带标记的元素」选。
      const scrolled = await page.evaluate(() => {
        // 列表上方还有排序切换条的 nav（#1829）：点名 TabBar 才能拿到
        // 外壳滚动区（TabBar 的前一个兄弟节点）。
        const scroller = document.querySelector(
          'nav[aria-label="Worker main navigation"]',
        )!.previousElementSibling as HTMLElement;
        scroller.scrollTop = scroller.scrollHeight;
        return scroller.scrollTop;
      });
      expect(scrolled).toBeGreaterThan(0);

      // 点最后一张卡片的 <Link>（整卡是链接）；导航栏 / TabBar 的项是
      // 普通 <a>，点了会整页刷新，复现不了本票要修的行为。
      // 打标记证明走的是客户端导航：点击若落在 hydration 之前会整页加载，
      // 新文档 scrollTop 天然是 0，去掉归零也会假通过（#988 验收补测）。
      await page.evaluate(() => {
        (window as { __spa160?: number }).__spa160 = 1;
      });
      await page.locator('a[href^="/worker/jobs/"]').last().click();
      await expect(page).toHaveURL(/\/worker\/jobs\/[^/]+$/);
      expect(
        await page.evaluate(() => (window as { __spa160?: number }).__spa160),
      ).toBe(1);
      // 等详情页渲染出来，再确认这一页内容区真的能滚（否则 scrollTop
      // 会被浏览器夹到 0，归零断言测不到东西）。
      await expect(
        page.getByRole("button", { name: "Grab this job" }),
      ).toBeAttached();
      await expect
        .poll(() =>
          page.evaluate(() => {
            const scroller = document.querySelector("nav[aria-label]")!
              .previousElementSibling as HTMLElement;
            return scroller.scrollHeight - scroller.clientHeight;
          }),
        )
        .toBeGreaterThan(100);

      // pathname 变化后归零：effect 在 commit 之后执行，用 poll 等。
      await expect
        .poll(() =>
          page.evaluate(() => {
            const scroller = document.querySelector("nav[aria-label]")!
              .previousElementSibling as HTMLElement;
            return scroller.scrollTop;
          }),
        )
        .toBe(0);

      await page.screenshot({
        path: "test-results/worker-160-scroll-reset-detail-top.png",
      });
    } finally {
      if (original) {
        await page.setViewportSize(original);
      }
    }
  });

  test("worker-2：列表里没有这张单，详情按钮是禁用的 Already grabbed", async () => {
    const page = worker2Page!;
    await login(page, WORKER2_PHONE, "/worker/jobs");

    await expect(page.locator(`a[href="/worker/jobs/${jobId}"]`)).toHaveCount(0);
    await expect(page.getByText("E2E main flow job")).toBeVisible();

    // 直接打开已被抢走的工单详情：按钮原位变禁用的「已被抢走」。
    await page.goto(`/worker/jobs/${jobId}`);
    const taken = page.getByRole("button", { name: "Already grabbed" });
    await expect(taken).toBeVisible();
    await expect(taken).toBeDisabled();
  });

  test("worker-2 抢单输给别人：页面开着时单被抢走，点按钮后原位变禁用的 Already grabbed", async () => {
    // PR #292 评审阻断项：action 409 后框架默认不重读 loader，按钮曾停在
    // 可点的 Grab this job、没有任何提示。先打开详情，再由夹具代 worker-1
    // 抢走，worker-2 才点按钮。
    const page = worker2Page!;
    const raceJob = await publishE2eJob("requester-1", "E2E race job");
    await page.goto(`/worker/jobs/${raceJob.id}`);
    const grabButton = page.getByRole("button", { name: "Grab this job" });
    await expect(grabButton).toBeVisible();

    await grab("worker-1", raceJob.id);
    await grabButton.click();

    const taken = page.getByRole("button", { name: "Already grabbed" });
    await expect(taken).toBeVisible();
    await expect(taken).toBeDisabled();
    await expect(page).toHaveURL(new RegExp(`/worker/jobs/${raceJob.id}$`));
  });

  // #1415（票面 Browser check 的沉淀）：Job 取消后 Worker 详情页不再显示
  // 「已被抢走」，而是禁用的「无法抢单」。写法同上面的「抢单输给别人」：
  // 先打开详情，再由夹具代 requester-1 取消，worker-2 才点按钮——action
  // 重读后以 409 + unavailable 返回，shouldRevalidate 重读 loader，按钮
  // 原位变禁用。之后直接打开（只走 loader）与 zh-CN 都是同一个禁用态。
  test("worker-2 抢单时单已被取消：点按钮后原位变禁用的 No longer available（不是 Already grabbed），zh-CN 是「已无法抢单」（#1415）", async () => {
    const page = worker2Page!;
    const cancelledJob = await publishE2eJob(
      "requester-1",
      "E2E cancelled job",
    );
    const detailPath = `/worker/jobs/${cancelledJob.id}`;
    // 底部固定操作栏：主操作栏里只有一个按钮，否定断言前先断言这一点。
    const bottomBarButtons = page
      .locator("div.sticky.bottom-0")
      .getByRole("button");
    await page.goto(detailPath);
    const grabButton = page.getByRole("button", { name: "Grab this job" });
    await expect(grabButton).toBeVisible();

    await cancelE2eJob("requester-1", cancelledJob.id);
    await grabButton.click();

    const unavailable = page.getByRole("button", {
      name: "No longer available",
    });
    await expect(unavailable).toBeVisible();
    await expect(unavailable).toBeDisabled();
    await expect(bottomBarButtons).toHaveCount(1);
    await expect(
      page.getByRole("button", { name: "Already grabbed" }),
    ).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`${detailPath}$`));

    // 直接打开已取消的单（只走 loader）：同一个禁用态。
    await page.goto(detailPath);
    await expect(bottomBarButtons).toHaveCount(1);
    await expect(bottomBarButtons).toHaveAccessibleName("No longer available");
    await expect(bottomBarButtons).toBeDisabled();

    // zh-CN：文案是「已无法抢单」，没有「已被抢走」。断言完切回英文，不把
    // 语言偏好漏给后面的步骤（写法同 #572 的语言切换）。
    await switchLang(page, "zh-CN", detailPath);
    await expect(bottomBarButtons).toHaveCount(1);
    await expect(bottomBarButtons).toHaveAccessibleName("已无法抢单");
    await expect(bottomBarButtons).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "已被抢走" }),
    ).toHaveCount(0);
    await switchLang(page, "en", detailPath);
    await expect(bottomBarButtons).toHaveAccessibleName("No longer available");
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

  test("worker-2 抢时间窗重叠的单：打开详情就显示拦截原因，按钮禁用（#483，#746）", async () => {
    // worker-2 已 Grab 的单（夹具代抢）与这张单的 Time Window 完全重叠
    //（#479）：#746 起 loader 事先评估，打开详情就显示 role=alert 的
    // 原因提示，按钮禁用（不再渲染可提交的 form）；Job 仍是 open，
    // 不是 Already grabbed。并发上限的提示走路由测试（e2e 的 newcomer
    // 上限已放宽）。
    const page = worker2Page!;
    const held = await publishE2eJob("requester-1", "E2E overlap held job");
    await grab("worker-2", held.id);
    const overlap = await publishE2eOverlappingJob(
      "requester-1",
      held,
      "E2E overlap job",
    );

    await page.goto(`/worker/jobs/${overlap.id}`);
    const grabButton = page.getByRole("button", { name: "Grab this job" });
    const alert = page.getByRole("alert");
    await expect(alert).toContainText(
      "You already have a job that overlaps this time window.",
    );
    await expect(grabButton).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Already grabbed" }),
    ).toHaveCount(0);
    // 拦下不等于被抢走：刷新后这张单仍 open（提示与禁用态原样）。
    await page.reload();
    await expect(alert).toContainText(
      "You already have a job that overlaps this time window.",
    );
    await expect(grabButton).toBeDisabled();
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
    const card = page.locator(`a[href="/worker/jobs/${job.id}"]`);
    await expect(card).toHaveCount(0);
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
    await expect(nav.getByRole("link", { name: "资质审核" })).toHaveCount(1);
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
  // 解除行到期日「No expiry」；页面不下发手机号。不存在的 id 得 404。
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

    const rows = page.locator("tbody tr");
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
    await expect(second.nth(4)).toHaveText("No expiry");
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
      await page.goto("/operator/jobs");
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
    await page.goto("/operator/jobs");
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
  // Assignment——取货地址、送达地址旁各有一个「Open in Maps」，href 是
  // Google Maps 的通用搜索地址（query 是 URL 编码的完整地址），新标签页
  // 打开、noopener noreferrer；切 zh-CN 后文字是「在地图中打开」。href
  // 的期望值照夹具地址（support/flow.ts）手写编码，不在 spec 里调
  // mapSearchUrl 自证。
  // 不新建 Job / Assignment：worker-1 多 Grab 一张单会计入收入页的
  //「锁定中」，改坏 #686 用例写死的金额，还要占后面用例要用的并发名额。
  // 复用上面 #690 那张「E2E delivery pickup job」：它已取货（checkedIn）、
  // 未 Acceptance，链接只跟详细地址走，两个都显示；#690 结束时本页停在
  // /worker/assignments、语言是 en。
  test("Worker 从底栏进送货类 Assignment：取货、送达地址旁各有一个 Google Maps 链接（#1549）", async () => {
    const page = workerPage!;
    const pickupAddress = "1 Smoke Test Lane, Mount Wellington, Auckland, 1060";
    const dropoffAddress = "128 Ponsonby Road, Ponsonby, Auckland, 1011";
    const pickupMapUrl =
      "https://www.google.com/maps/search/?api=1&query=1%20Smoke%20Test%20Lane%2C%20Mount%20Wellington%2C%20Auckland%2C%201060";
    const dropoffMapUrl =
      "https://www.google.com/maps/search/?api=1&query=128%20Ponsonby%20Road%2C%20Ponsonby%2C%20Auckland%2C%201011";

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
    // 再断言行内的链接唯一、href、target、rel；整页的地图链接恰好两个，
    // 除这两个没有别的 Google Maps 链接。
    const expectMapLinks = async (labels: {
      pickup: RegExp;
      dropoff: RegExp;
      linkName: string;
    }) => {
      const pickupRow = page.locator("p", { hasText: labels.pickup });
      const dropoffRow = page.locator("p", { hasText: labels.dropoff });
      await expect(pickupRow).toHaveCount(1);
      await expect(dropoffRow).toHaveCount(1);
      await expect(pickupRow).toContainText(pickupAddress);
      await expect(dropoffRow).toContainText(dropoffAddress);
      const byName = { name: labels.linkName, exact: true } as const;
      const pickupLink = pickupRow.getByRole("link", byName);
      const dropoffLink = dropoffRow.getByRole("link", byName);
      await expect(pickupLink).toHaveCount(1);
      await expect(dropoffLink).toHaveCount(1);
      await expect(pickupLink).toHaveAttribute("href", pickupMapUrl);
      await expect(dropoffLink).toHaveAttribute("href", dropoffMapUrl);
      for (const link of [pickupLink, dropoffLink]) {
        await expect(link).toHaveAttribute("target", "_blank");
        await expect(link).toHaveAttribute("rel", "noopener noreferrer");
      }
      await expect(page.getByRole("link", byName)).toHaveCount(2);
    };

    await expectMapLinks({
      pickup: /^Address/,
      dropoff: /^Drop-off address/,
      linkName: "Open in Maps",
    });
    await expect(
      page.locator('a[href^="https://www.google.com/maps/"]'),
    ).toHaveCount(2);

    // 切 zh-CN：两个链接的文字都是「在地图中打开」，还在各自的地址行
    // 里，href 不变，页面上不再有英文的链接。finally 切回英文——断言
    // 失败也不把语言偏好漏给后面的用例。
    const openInMaps = { name: "Open in Maps", exact: true } as const;
    const mapLinks = page.getByRole("link", openInMaps);
    try {
      await switchLang(page, "zh-CN", assignmentPath);
      await expectMapLinks({
        pickup: /^地址/,
        dropoff: /^送达地址/,
        linkName: "在地图中打开",
      });
      await expect(mapLinks).toHaveCount(0);
    } finally {
      await switchLang(page, "en", assignmentPath);
    }
    await expect(mapLinks).toHaveCount(2);

    // 375 宽（票面要求的截图）：两个链接可见、内容区不横向滚动。
    const originalViewport = page.viewportSize();
    await page.setViewportSize({ width: 375, height: 812 });
    try {
      await expect(mapLinks.nth(0)).toBeVisible();
      await expect(mapLinks.nth(1)).toBeVisible();
      // 溢出在外壳内容区内部滚，document 上查不出来：内容区是链接最近的
      // overflow 滚动容器，从链接 closest 往上找带 data-scroll-reset 的
      // 元素——页面有两个（root 的内容包裹层也带），不能用
      // document.querySelector 取第一个。先确认量到的元素有宽度——宽度
      // 为 0 时 scrollWidth − clientWidth 恒为 0，溢出断言会空过。
      const contentWidths = () =>
        mapLinks.first().evaluate((element) => {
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
      await mapLinks.nth(1).evaluate((element) =>
        element.scrollIntoView({ block: "center" }),
      );
      await expect(mapLinks.nth(0)).toBeInViewport();
      await expect(mapLinks.nth(1)).toBeInViewport();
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
    await expect(shown("NZ$6.30")).toBeVisible();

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
    //    Job 价格 NZ$120.00、发布时 Service Fee NZ$6.30、已批准的追加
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
    await expect(shown("NZ$6.30")).toBeVisible();
    await expect(
      requester.getByRole("heading", { name: "Variation from the worker" }),
    ).toHaveCount(0);
    await expect(
      requester.getByRole("button", { name: "Reject" }),
    ).toHaveCount(0);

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
    await expect(shown("NZ$6.30")).toBeVisible();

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
    await page.getByText("Original", { exact: true }).click();
    await expect(page.getByText("需要把沙发搬上三楼。")).toBeVisible();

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
    await requester.getByText("Original", { exact: true }).click();
    await expect(requester.getByText("需要把沙发搬上三楼。")).toBeVisible();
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
    await expect(
      page.getByText("No Call-out Fee is paid for withdrawing."),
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

    // 2. 点「免责退出」：状态徽标变灰色的 Withdrawn（x-circle），退出
    //    按钮与两张表单都消失；时间线前两步 done、其余 upcoming
    //    （withdrawn 没有 current 步）。
    await page.getByRole("button", { name: "Withdraw without penalty" }).click();
    await expect(page.getByText("Withdrawn", { exact: true })).toBeVisible();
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

    const en = `The Worker abandoned job "${title}" after the Time Window started. The job has expired and will not reopen for grabbing.`;
    const zh = `工人在时间窗口开始后放弃了工单「${title}」，工单已过期，不会重新开放抢单。`;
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
          "The worker abandoned this job after the start time. Your job price refund is being processed; the Service Fee is not refunded. You can re-publish it with the same details.",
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

      // 2. 填 key（唯一后缀）、双语言名称和五个必填参数（evidenceType 有
      // 默认值、Price Guide 可留空）。两个 "Service Fee" 开头的 label 会
      // 互相命中，getByLabel 用 exact。
      await operator.getByLabel("Key (id)").fill(categoryId);
      await operator.getByLabel("Name (English)").fill(nameEn);
      await operator.getByLabel("Name (简体中文)").fill(`端到端类目 ${suffix}`);
      await operator.getByLabel("Call-out Fee").fill("40");
      await operator
        .getByLabel("Service Fee (%)", { exact: true })
        .fill("5");
      await operator
        .getByLabel("Service Fee (fixed)", { exact: true })
        .fill("0.30");
      await operator.getByLabel("Min. photos").fill("2");
      await operator.getByLabel("Warranty (days)").fill("30");

      // 3. 提交：跳回列表，新行显示 en 名称（operator 界面语言是 en）。
      await operator.getByRole("button", { name: "Create category" }).click();
      await expect(operator).toHaveURL(/\/operator\/categories$/);
      await expect(
        operator.getByRole("row", { name: new RegExp(nameEn) }),
      ).toBeVisible();

      // 3.5（#816）：同一个 id 再提交一次：停在新增页，id 字段下出现
      // 重复错误，其他输入保留刚填的值（400 回填），已有行不被覆盖。
      // 参数字段要填全：参数非法的 400 落在参数字段，走不到 duplicate。
      await operator.goto("/operator/categories/new");
      await operator.getByLabel("Key (id)").fill(categoryId);
      await operator.getByLabel("Name (English)").fill(`Duplicate ${suffix}`);
      await operator.getByLabel("Call-out Fee").fill("45");
      await operator
        .getByLabel("Service Fee (%)", { exact: true })
        .fill("5");
      await operator
        .getByLabel("Service Fee (fixed)", { exact: true })
        .fill("0.30");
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
      await expect(option).toHaveText(nameEn);
      await category.selectOption(categoryId);
      await expect(category).toHaveValue(categoryId);

      // 发布走夹具（生产构建发布 POST 503），断言快照类目是新建的、
      // 列表页出现这条 Job（写法同 201-215 行）。
      const job = await publishE2eJob("requester-1", jobTitle, categoryId);
      expect(job.category?.categoryId).toBe(categoryId);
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
      const category = requester.getByLabel("Category");
      await category.selectOption("painting");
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
  // 会让新 Worker 出现在 Payout 页的「缺银行账户」清单里，改坏 #374 的
  // 断言）。Worker 的 Assignment 详情读这张 Claim，由下一条用例（#1569）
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

  // 这张 Job 的账本条数：原 Worker 返修不动钱（ADR 0004），提交返修、确认
  // 返修前后相同（#1582 / #1583 的用例）。整表读出后按 jobId 过滤。
  async function ledgerEntryCountOf(forJobId: string): Promise<number> {
    return (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === forJobId,
    ).length;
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
      while (Date.now() <= refused.raisedAt.getTime()) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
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
    // 不变（已落库）。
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
      expiresOn: "2030-01-01",
      idPhotoRef: idRef,
      selfieRef,
      submittedAt: new Date(),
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
  // 里）；两次打回各带打回照片与旧完工照片；Variation / Dispute 说明 /
  // 聊天三个空态；zh-CN 区块标题变中文（断言完切回 en）。#1297：三组
  // 照片都是指向原图的网格缩略图（带 Dispute 照片的点开看原图在 #658
  // 的用例里）。operator-2 复用上面 Category 用例的登录会话。
  test("Operator Dispute 证据页：完工证据、两次打回（含旧照片）、三个空态（#1211）", async () => {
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
    //（每条打回 2 张，#321）。
    const rejections = page.getByText(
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
      page.getByText("No dispute record or statement yet."),
    ).toBeVisible();
    await expect(
      page.getByText("No messages in this assignment."),
    ).toBeVisible();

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
    await expect(page.getByText("还没有 Dispute 记录或说明。")).toBeVisible();

    await switchLang(page, "en", `/operator/disputes/${disputeAssignmentId}`);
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
        nzbn: "9429035681278",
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
        expiresOn: "2030-01-01",
        idPhotoRef: await photos.put(
          PLACEHOLDER_JPEG_PHOTO.buffer,
          "image/jpeg",
        ),
        selfieRef: ref,
        submittedAt: new Date(),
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
      expiresOn: "2030-01-01",
      idPhotoRef: idRef,
      selfieRef,
      submittedAt: new Date(),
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
    await page
      .locator('input[name="photos"]')
      .setInputFiles([PLACEHOLDER_JPEG_PHOTO]);
    const rejectButton = page.getByRole("button", {
      name: "Reject and request rework",
    });
    await expect(rejectButton).toBeVisible();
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

    const response = await page.goto("/operator/recoveries");
    expect(response?.status()).toBe(403);
    await expect(
      page.getByRole("heading", { name: "You don't have access to this page" }),
    ).toBeVisible();
  });

  // #2094（票面 Browser check 1）：网关外退款登记页只开放给财务 Operator。
  // 夹具发一张单再由 Requester 取消（走真实 cancelJob），账本里留下两条
  // 还没派发的退款分录（工单价格 NZ$120.00、平台服务费 NZ$6.30），这张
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

  // #2192（抢单列表实时更新 2/5）：Worker 抢单列表的 SSE 推送接口
  // /worker/job-list-events。在浏览器里请求页面入口与 .data 入口（fetch 拿
  // 到响应头就 abort，推流不会结束）：未登录 401，Requester / Operator
  // 403，Worker 页面入口 200 + text/event-stream 三件套，.data 入口 404
  //（票上代拍板 C）。Worker 再读一段流、由测试进程发 NOTIFY（payload 带
  // jobId），收到的只有固定帧 data: changed，不透传 jobId。心跳（25 秒）、
  // 断开清登记、多连接只建一条 LISTEN 由
  // app/realtime/job-list-events.server.test.ts 覆盖，这里不等 25 秒。
  const JOB_LIST_EVENTS_PATH = "/worker/job-list-events";
  async function probeJobListEvents(page: Page) {
    return page.evaluate(async (path) => {
      const out: {
        path: string;
        status: number;
        contentType: string | null;
        cacheControl: string | null;
        accelBuffering: string | null;
      }[] = [];
      for (const target of [path, `${path}.data`]) {
        const controller = new AbortController();
        const response = await fetch(target, { signal: controller.signal });
        out.push({
          path: target,
          status: response.status,
          contentType: response.headers.get("content-type"),
          cacheControl: response.headers.get("cache-control"),
          accelBuffering: response.headers.get("x-accel-buffering"),
        });
        controller.abort();
      }
      return out;
    }, JOB_LIST_EVENTS_PATH);
  }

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

    // #1448：worker-1 有应付（第一张 Job 的 NZ$120.00）但还没有银行账户，
    // 不入批、统计卡也不计（#1309），财务在对账页的最后一组看得到：一行
    // 是这位 Worker 和金额，末行是合计。这一组只是清单，没有对照值，
    // 不标红——整页仍然没有「Difference found」（上面的四组注释）。
    const waiting = group("Payables waiting on a bank account");
    await expect(waiting).toHaveCount(1);
    const waitingRows = waiting.getByRole("table").locator("tbody tr");
    await expect(waitingRows).toHaveCount(2);
    await expect(waitingRows.nth(0).locator("td")).toHaveText([
      "Worker 1",
      "NZ$120.00",
    ]);
    await expect(waitingRows.nth(1).locator("td")).toHaveText([
      "Total",
      "NZ$120.00",
    ]);
    await expect(waiting.getByText("Difference found")).toHaveCount(0);
    await expect(page.getByText("Difference found")).toHaveCount(0);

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

    // 有应付、没有银行账户的 Worker 单列在提示里：worker-1 一人（第一张
    // Job 的应付还留在 PAYABLE），Run payout 不可用。
    const missing = page
      .getByRole("alert")
      .filter({ hasText: "Missing bank account" });
    await expect(missing).toHaveCount(1);
    await expect(missing.getByRole("listitem")).toHaveText(["Worker 1"]);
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
    await expect(rows).toHaveCount(2);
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
    await expect(
      rows.filter({ hasText: /Refund (Secured Amount|Service Fee)/ }),
    ).toHaveCount(0);
    await expect(securedRow).toHaveCount(1);
    await expect(securedRow).toContainText("NZ$120.00");
    await expect(feeRow).toHaveCount(1);
    await expect(feeRow).toContainText("NZ$6.30");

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

    // 取消：框关，两条分录都还在。
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    await expect(rows).toHaveCount(2);
    await expect(securedRow).toHaveCount(1);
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
        amount: assertCents(630),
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
    await expect(newRow).toContainText("NZ$6.30");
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
    await repo.saveWorkerBankAccount(
      {
        userId: "worker-1",
        accountName: "Worker 1",
        accountNumber: "12-3456-0000001-000",
      },
      new Date(),
    );

    // 有了银行账户：「缺银行账户」提示消失，Run payout 可用。
    await page.goto("/operator/payouts");
    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: "Missing bank account" }),
    ).toHaveCount(0);
    const runButton = page.getByRole("button", { name: "Run payout" });
    await expect(runButton).toBeEnabled();

    // 二次确认弹窗（#375 人工决定 2）：Worker 数、应付与扣回分开列，实付
    // 是两者之差，确认按钮也写实付。
    const payoutsBefore = await repo.listPayouts();
    await runButton.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("Workers to pay: 1")).toBeVisible();
    await expect(dialog.getByText("Payable: NZ$120.00")).toBeVisible();
    await expect(dialog.getByText("Recovery deducted: -NZ$12.34")).toBeVisible();
    await expect(dialog.getByText("Actual payout: NZ$107.66")).toBeVisible();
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
      // 缺账户名单按 workerId 排序（splitPayoutPlan 沿用 planPayout 的
      // localeCompare 顺序）：有姓名的显示姓名，没有姓名的非种子账号显示
      // 它的 id。
      const missing = page
        .getByRole("alert")
        .filter({ hasText: "Missing bank account" });
      await expect(missing).toHaveCount(1);
      const expectedMissing = [...bonusIds]
        .sort((a, b) => a.localeCompare(b))
        .map((id) => (id === named.id ? "Aroha Ngata" : unnamed.id));
      await expect(missing.getByRole("listitem")).toHaveText(expectedMissing);

      // 历史行执行人：operator-1 没有姓名，走种子预置名。
      const historySection = page.locator("section", {
        has: page.getByRole("heading", { name: "Payout history" }),
      });
      const historyRow = historySection.locator("tbody tr").first();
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

    // 冲回之后两个 Worker 不再有应付，缺账户名单消失（后面的用例照旧）。
    await page.goto("/operator/payouts");
    await expect(
      page.getByRole("alert").filter({ hasText: "Missing bank account" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Run payout" }),
    ).toBeDisabled();
  });

  // 免责退出（#1065，#403 拆 2/2 的支线、#963 起 Job 同事务转
  // cancelled）：Worker 在最后一个 Variation 被拒后退出。两侧详情页都
  // 按「已取消」显示，Requester 侧的取消金额卡三项与账本一致——
  // 退回 NZ$80.00（价格 − Call-out Fee）、Call-out Fee NZ$40.00（窗口内
  // 带定位 Check-in 才有，callOutFeeFor）、Service Fee NZ$6.30 不退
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
    await expect(cancelAmountsCard).toContainText("NZ$6.30");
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
      // 历史表格（较宽的金额 / 状态列）在容器内横滚；抽屉没开，页面上
      // 只有历史这一个 DataTable 表格容器（统计卡不是 DataTable）。
      const tableWrap = page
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
    expect(
      await photo.evaluate((img) => (img as HTMLImageElement).naturalWidth),
    ).toBeGreaterThan(0);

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
      await operator.getByRole("button", { name: "Reject" }).click();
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
            body: new URLSearchParams({ id, intent: "reject" }),
          }).then((r) => r.status),
        approved.id,
      );
      expect(status).toBe(409);
      expect(await reviewedRows(approved.id)).toHaveLength(1);

      // worker-1：通知页最新两条依次是驳回、通过；点开跳到 credentials 页。
      await worker.goto("/worker/notifications");
      if (new URL(worker.url()).pathname === "/login") {
        await login(worker, "+64210000002", "/worker/notifications");
      }
      const items = worker.locator("ul li");
      await expect(items.nth(0)).toContainText(
        "Your Credential was rejected. Please update it and submit it again.",
      );
      await expect(items.nth(1)).toContainText("Your Credential has been verified.");
      await items.nth(1).getByRole("button").click();
      await expect(worker).toHaveURL(/\/worker\/credentials$/);
      await expect(
        worker.getByRole("region", { name: "Police Vetting" }).getByText("Verified"),
      ).toBeVisible();
      await worker.goto("/worker/notifications");
      await worker.locator("ul li").nth(0).getByRole("button").click();
      await expect(worker).toHaveURL(/\/worker\/credentials$/);
      await expect(
        worker
          .getByRole("region", { name: "Public Liability Insurance" })
          .getByText("Rejected"),
      ).toBeVisible();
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
  });

  // #2459（资料页城区选择 1/4）：Worker 专用的城区名单资源路由
  // /worker/suburbs（只收 POST，城市不进 URL）。在浏览器里带各角色的会话
  // 直接 fetch：未登录 401、Requester / general Operator 403、跨站来源 403；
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

  test("城区名单接口：未登录 401、Requester 与 Operator 403、跨站 403，Worker 按城市拿 LINZ 城区名；资料页伪造 Manukau + Auckland 仍 notFound（#2459）", async ({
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

    // 跨站：带 worker-1 会话 cookie、但 Origin 是别的站点 → 403 无 body。
    const crossSite = await page.request.post(SUBURBS_PATH, {
      form: { city: "Auckland" },
      headers: { Origin: "https://evil.example" },
    });
    expect(crossSite.status()).toBe(403);
    expect(await crossSite.text()).not.toContain("Manukau");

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
    for (const day of ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]) {
      await expect(
        page.getByRole("checkbox", { name: day, exact: true }),
      ).toBeChecked();
    }
    for (const day of ["Saturday", "Sunday"]) {
      await expect(
        page.getByRole("checkbox", { name: day, exact: true }),
      ).not.toBeChecked();
    }
    await expect(
      page.getByRole("radio", { name: "Service area", exact: true }),
    ).toBeChecked();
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
          "Your account has been banned from grabbing new jobs.",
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

    // 位数不对：字段下出现格式错误，掩码不变，不写库。刷新后户名框是空
    // 的（已存的户名只显示在上方的「已保存」里，不回填），要先重新填。
    await expect(accountName).toHaveValue("");
    await accountName.fill("Test Worker");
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

    // 换一个账号保存：覆盖旧的（2 位后缀规范成 3 位）。
    await accountName.fill("Test Worker");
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
    // #1707：标题下注明行金额是 Job 标价，调整类条目只计入上方汇总。
    await expect(
      fundsSection.getByText(
        "Amounts are the Job price. Variations, Recovery deductions, Additional Bonuses and repair fees are counted only in the totals above.",
        { exact: true },
      ),
    ).toBeVisible();
    const mainFlowRow = fundsSection
      .getByRole("row")
      .filter({ hasText: "E2E main flow job" });
    await expect(mainFlowRow).toHaveCount(1);
    // #1707：已验收那一行的金额是 Job 标价 NZ$120.00，不按 #376 的扣回
    // （NZ$12.34）减成实付 NZ$107.66。
    await expect(mainFlowRow.getByRole("cell").nth(1)).toHaveText(
      "NZ$120.00",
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

    // #1707：zh-CN 下说明文案同样出现在按单列表区块里；看完切回 en。
    await switchLang(page, "zh-CN", "/worker/earnings");
    const zhFundsSection = page.locator("section", {
      has: page.getByRole("heading", { name: "按单资金状态" }),
    });
    await expect(
      zhFundsSection.getByText(
        "金额为工单标价；Variation、扣回、Additional Bonus、返修费等调整只计入上方汇总。",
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
      // 可能是 9，正则两种都放行。
      await page.goto("/worker/jobs");
      const card = page.locator(`a[href="/worker/jobs/${job.id}"]`);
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
      const card = page.locator(`a[href="/worker/jobs/${job.id}"]`);
      await expect(card).toHaveCount(1);
      await card.click();
      await expect(page).toHaveURL(new RegExp(`/worker/jobs/${job.id}$`));

      // en：loader 事先评估，不用点按钮——Ban 提示恰一条，按钮禁用、
      // 没有可提交的表单，缺 Credential 的文案不出现（只显示一个原因）。
      // Grab 表单以 expectedPrice 隐藏域为标记（页头还有 /lang、/logout
      // 的表单，不能按 form 总数断言）。
      const enText = "Your account has been banned from grabbing new jobs.";
      await expect(page.getByRole("alert")).toHaveCount(1);
      await expect(page.getByRole("alert")).toHaveText(enText);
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
      await expect(page.getByText("你没有这张单要求的资质")).toHaveCount(0);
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
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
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
        notice.getByText(`Until ${formatDateTime(expiresAt, "en")}`, {
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        notice.getByText("Reason: Repeated no-shows", { exact: true }),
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
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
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
        notice.getByText(`Until ${formatDateTime(expiresAt, "en")}`, {
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        notice.getByText("Reason: Repeated no-shows", { exact: true }),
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
    await expect(alert).toContainText(
      "You've abandoned jobs too many times recently, so you can't grab jobs for a while.",
    );
    await expect(grabButton).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Already grabbed" }),
    ).toHaveCount(0);
    // 拦下不等于被抢走：刷新后这张单仍 open（提示与禁用态原样）。
    await page.reload();
    await expect(alert).toContainText(
      "You've abandoned jobs too many times recently, so you can't grab jobs for a while.",
    );
    await expect(grabButton).toBeDisabled();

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

  // #1295（票面 Browser check）：证据页财务确认裁决。另建 Worker 与新单
  // 并排在 describe 最后：不能确认上面的 disputeAssignmentId，也不能用
  // worker-1，否则会影响前面 Payout、收入页与 Reliability 的金额和分数断言。
  // 前面的 #760 用例（5346 行）把 operatorPage 切回了 operator-2（general），
  // 这里先切回 operator-1（finance；4886 行登录已消费原验证码，不撞限频）。
  test("证据页财务确认：finance 弹窗确认后已结案（#1295）", async () => {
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
    await submitMoneyVerdict("operator-2", assignment.id, {
      kind: "payWorker",
    });

    await login(page, "+64210000004", `/operator/disputes/${assignment.id}`);

    const rulingCard = page
      .getByRole("heading", { name: "Ruling status" })
      .locator("..");
    await expect(rulingCard).toHaveCount(1);
    await expect(
      rulingCard.getByText("Pending finance confirmation"),
    ).toBeVisible();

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
  // 这一行已经登记过，登记 0 行、跳过 1 行，流水号不变。第二批由 #1295
  // 用例全额付款的 Worker 经页面 Run payout 建出，走逐行「转账失败」；
  // 失败把应付退回，第三次 Run payout 给同一个 Worker 再建一批，走
  //「全批已转账」（登记 1 行、跳过 0 行）。登记与账本分录同事务
  // （ADR 0015）：已转账记 PAYOUT_PENDING → PAIDOUT，Worker 收入页的
  // 已打款累计随之增加。
  // #1605（票面 Browser check 的沉淀）搭在第三批上：建批前把这个 Worker
  // 的账号直接写库改成银行 / 支行号不在登记范围内的历史账号——范围表之前
  // 存的账号不自动改、不删，建批时照样抄进批次行快照，明细页在账号下面
  // 标出提示（中英文），提醒打款前人工核对。
  test("批次明细页：全批 / 逐行的转账失败不填原因被拒且行不变；逐行登记已转账 / 转账失败、全批登记已转账后行显示操作人、时间与流水号或原因；全部登记过后再全批是登记 0 行、跳过 N 行；Worker 收入页已打款累计增加；银行 / 支行号不在登记范围内的历史账号在账号格标出（#1441、#1442、#1605）", async () => {
    const page = operatorPage!;
    const batchPath = `/operator/payouts/${payoutBatchId}`;
    // 登记表单（<Form method="post">）POST 到本路由的 .data。
    const recordPost = (path: string) =>
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.request().url()).pathname === `${path}.data`,
      );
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

    // 这一行已经登记过，再点「全批已转账」：不报错，提示登记 0 行、跳过
    // 1 行；这一行的流水号还是逐行登记的 TX123，账本没有新分录。
    const batchSkippedPost = recordPost(batchPath);
    await batchTransferForm.getByRole("button").click();
    expect((await batchSkippedPost).status()).toBe(200);
    await expect(page.getByRole("status")).toHaveText(
      "Lines recorded: 0, lines skipped: 1",
    );
    await expect(line.getByRole("cell").nth(7)).toHaveText("Transferred");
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
    await expect(dialog.getByText("Workers to pay: 1")).toBeVisible();
    await expect(dialog.getByText("Actual payout: NZ$120.00")).toBeVisible();
    const payoutPost = recordPost("/operator/payouts");
    await dialog
      .getByRole("button", { name: "Confirm payout NZ$120.00" })
      .click();
    await payoutPost;
    await expect(dialog).toBeHidden();
    const created = (await repo.listPayouts()).filter(
      (payout) => !payoutsBefore.some((before) => before.id === payout.id),
    );
    expect(created).toHaveLength(1);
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

    await failedRow.getByLabel("Failure reason").fill("Account closed");
    const failedPost = recordPost(failedBatchPath);
    await failedRow
      .getByRole("button", { name: "Transfer failed", exact: true })
      .click();
    expect((await failedPost).status()).toBe(200);
    await expect(failedRow.getByRole("cell").nth(7)).toHaveText("Failed");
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
    expect(await lineOf(failedLineId)).toMatchObject({ status: "failed" });
    expect(await resultsOn(failedLineId)).toMatchObject([
      { outcome: "failed", reason: "Account closed", operatorId: "operator-1" },
    ]);
    // 转账失败不进 PAIDOUT：这个 Worker 没有已打款分录。
    expect(await paidOutAmountsOf(financeConfirmedWorkerId)).toEqual([]);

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

    // zh-CN：全批登记的按钮、输入框标签与结果提示是中文；再点一次「全批
    // 已转账」是登记 0 行、跳过 1 行，流水号不变。看完切回 en，不把语言
    // 偏好漏给后面的 spec。
    await switchLang(page, "zh-CN", thirdBatchPath);
    await expect(batchTransferForm.getByRole("button")).toHaveText(
      "全批已转账",
    );
    await expect(
      batchTransferForm.getByLabel("银行流水号（选填，每一行都记这一个）"),
    ).toHaveValue("");
    const thirdSkippedPost = recordPost(thirdBatchPath);
    await batchTransferForm.getByRole("button").click();
    expect((await thirdSkippedPost).status()).toBe(200);
    await expect(page.getByRole("status")).toHaveText(
      "已登记 0 行，跳过 1 行",
    );
    await expect(thirdRow.getByRole("cell").nth(7)).toHaveText("已转账");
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

  // #1544（票面 Browser check 的沉淀）：运营的质保 Claim 队列与详情页（只
  // 读）。另建 Worker 与新单并排在 describe 最后：不用 worker-1 / worker-2，
  // 免得改坏前面 Payout、收入页与 Reliability 的断言；新造的 Job 与 Claim
  // 也不进前面用例的列表。Claim 直插表（写法照 #1048 用例）：
  // db:seed-demo 不造 Claim，队列只收 refused / timedOut / reassigned，这里
  // 插一张 refused。复用 #1295 用例登好的 operatorPage（operator-1，
  // finance；普通 / 财务两档都能看，ADR 0006，再登录会撞发码 60 秒限频）；
  // 单跑（-g 过滤）时前面用例被跳过，落在 /login 才补登录。#1545：改成
  // 从侧栏「Warranty claims」入口点进队列，断言入口顺序与当前项高亮。
  test("运营质保 Claim 队列与详情页（只读）：从侧栏点入并高亮、队列行、状态与说明原文，不存在的 Claim 404（#1544、#1545）", async () => {
    const claimWorker = await repo.createUser({
      phone: "+64210000161",
      role: "worker",
    });
    const job = await publishE2eJob("requester-1", "E2E warranty claim job");
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    await pool.query(
      `insert into warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description,
          status, raised_at)
       values
         ('e2e-wc-refused-1', $1, $2, 'requester-1', $3,
          '{"text":"Tap still leaks","lang":"en"}'::jsonb, 'refused', now())`,
      [assignment.id, job.id, claimWorker.id],
    );

    const page = operatorPage!;
    // #1545（票面 Browser check）：从侧栏入口点进队列，不直接敲地址。先落
    // 到配置页（此刻当前项是 Settings）。
    await page.goto("/operator/categories");
    if (page.url().includes("/login")) {
      await login(page, "+64210000004", "/operator/categories");
      await page.goto("/operator/categories");
    }

    // 0. 侧栏入口唯一，排在 Dispute 之后、财务专属入口之前。两档 Operator
    //    都显示质保入口，payouts、recoveries 只在 finance 的侧栏里：整场跑
    //    时 operatorPage 已由 #1295 登成 operator-1（finance）；单跑（-g
    //    过滤）时它可能被同批单跑的别的用例登成 operator-2，所以按页头的
    //    权限标签选预期顺序——两种都是整表比对，不是按存在性过滤。
    const nav = page.getByRole("navigation", {
      name: "Operator main navigation",
    });
    const warrantyLink = nav.getByRole("link", {
      name: "Warranty claims",
      exact: true,
    });
    const settingsLink = nav.getByRole("link", {
      name: "Settings",
      exact: true,
    });
    await expect(warrantyLink).toHaveCount(1);
    await expect(warrantyLink).toHaveAttribute(
      "href",
      "/operator/warranty-claims",
    );
    const isFinance = await page
      .getByText("Finance", { exact: true })
      .isVisible();
    let expectedNav = [
      "/operator/jobs",
      "/operator/credentials",
      "/operator/identity",
      "/operator/disputes",
      "/operator/warranty-claims",
      "/operator/workers",
      "/operator/categories",
    ];
    if (isFinance) {
      expectedNav = [
        "/operator/jobs",
        "/operator/credentials",
        "/operator/identity",
        "/operator/disputes",
        "/operator/warranty-claims",
        "/operator/workers",
        "/operator/payouts",
        "/operator/recoveries",
        "/operator/reconciliation",
        "/operator/categories",
      ];
    }
    await expect
      .poll(() =>
        nav.getByRole("link").evaluateAll((links) =>
          links.map((a) => a.getAttribute("href")),
        ),
      )
      .toEqual(expectedNav);
    await expect(settingsLink).toHaveCount(1);
    await expect(settingsLink).toHaveAttribute("aria-current", "page");

    // 点入口：地址变成队列页，当前项换成质保（侧栏里带 aria-current 的
    // 链接恰好一条），Settings 不再高亮。
    await warrantyLink.click();
    await expect(page).toHaveURL(/\/operator\/warranty-claims$/);
    await expect(warrantyLink).toHaveAttribute("aria-current", "page");
    await expect(nav.locator('a[aria-current="page"]')).toHaveCount(1);
    await expect(settingsLink).not.toHaveAttribute("aria-current", "page");

    // 1. 队列：表头五列；含本单标题的行恰好一行，五个单元格按列断言
    //    （Job 是指向详情页的标题链接、Requester、原 Worker、状态 Refused）。
    await expect(page.locator("table thead th")).toHaveText([
      "Job",
      "Requester",
      "Original Worker",
      "Status",
      "Raised",
    ]);
    const row = page
      .locator("table tbody tr")
      .filter({ hasText: "E2E warranty claim job" });
    await expect(row).toHaveCount(1);
    const cells = row.locator("td");
    await expect(cells).toHaveCount(5);
    const titleLink = cells.nth(0).getByRole("link", {
      name: "E2E warranty claim job",
    });
    await expect(titleLink).toHaveAttribute(
      "href",
      "/operator/warranty-claims/e2e-wc-refused-1",
    );
    await expect(cells.nth(1)).toHaveText("Requester 1");
    await expect(cells.nth(3)).toHaveText("Refused");

    // 2. 点标题链接进详情：URL 是本 Claim；说明显示原文「Tap still leaks」，
    //    原文语言 English，状态行 Refused。
    await titleLink.click();
    await expect(page).toHaveURL(
      /\/operator\/warranty-claims\/e2e-wc-refused-1$/,
    );
    await expect(
      page.locator("p", { hasText: "Tap still leaks" }),
    ).toHaveCount(1);
    const detailRow = (label: string) =>
      page.locator("dt", { hasText: new RegExp(`^${label}$`) }).locator("..");
    await expect(detailRow("Original language").locator("dd")).toHaveText(
      "English",
    );
    await expect(detailRow("Status").locator("dd")).toHaveText("Refused");
    // #1545：详情页 /operator/warranty-claims/<id> 下质保入口仍是当前项
    //（侧栏里带 aria-current 的链接仍恰好一条）。
    await expect(warrantyLink).toHaveAttribute("aria-current", "page");
    await expect(nav.locator('a[aria-current="page"]')).toHaveCount(1);

    // 3. 不存在的 Claim：404 错误页。
    const missing = await page.goto(
      "/operator/warranty-claims/does-not-exist",
    );
    expect(missing?.status()).toBe(404);
    await expect(
      page.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
  });

  // #1690（#1536 2/3，票面 Browser check 的沉淀）：质保队列与 Claim 详情
  // 页的名字改用共用 helper，按 displayName → 种子预置名 → 用户 id 取，不再
  // 显示「Unknown user」。现建一个非种子 Requester（没有显示名，id 是
  // uuid）和一个设了显示名的非种子 Worker，造一张 refused 的 Claim（写法
  // 照上面 #1544 的用例，Claim id 换一个不撞）。复用 operatorPage（两档
  // Operator 都能看质保页），单跑时落在 /login 才补登录。Claim 停在
  // refused、不另派，不写账本，不影响后面 Payout、收入页的金额断言。
  test("运营质保队列与 Claim 详情：Requester 无显示名显示 id、Worker 显示 displayName，没有 Unknown user（#1690）", async () => {
    const requester = await repo.createUser({
      phone: "+64210000983",
      role: "requester",
    });
    const worker = await repo.createUser({
      phone: "+64210000984",
      role: "worker",
    });
    await repo.updateUserDisplayName(worker.id, "Tama Wiremu");
    const jobTitle = "E2E warranty display name job";
    const job = await publishE2eJob(requester.id, jobTitle);
    const assignment = await grabAndCheckIn(worker.id, job.id);
    const claimId = "e2e-wc-names-1690";
    await pool.query(
      `insert into warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description,
          status, raised_at)
       values
         ($1, $2, $3, $4, $5,
          '{"text":"Hinge still squeaks","lang":"en"}'::jsonb, 'refused', now())`,
      [claimId, assignment.id, job.id, requester.id, worker.id],
    );

    const page = operatorPage!;
    await page.goto("/operator/warranty-claims");
    if (new URL(page.url()).pathname === "/login") {
      await login(page, "+64210000004", "/operator/warranty-claims");
    }
    await expect(page).toHaveURL(/\/operator\/warranty-claims$/);

    // 1. 队列：按标题找到唯一一行，Requester 列是 uuid 本身、原 Worker 列
    //    是显示名（按单元格断言，不在整页文本里搜字）。
    const row = page.locator("table tbody tr").filter({ hasText: jobTitle });
    await expect(row).toHaveCount(1);
    const cells = row.locator("td");
    await expect(cells).toHaveCount(5);
    await expect(cells.nth(1)).toHaveText(requester.id);
    await expect(cells.nth(2)).toHaveText("Tama Wiremu");
    const main = page.getByRole("main");
    await expect(main.getByText("Unknown user")).toHaveCount(0);

    // 2. 点标题进详情：Requester 一行是 uuid，原 Worker 一行是显示名。
    await cells
      .nth(0)
      .getByRole("link", { name: jobTitle, exact: true })
      .click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/warranty-claims/${claimId}$`),
    );
    const detailRow = (label: string) =>
      page.locator("dt", { hasText: new RegExp(`^${label}$`) }).locator("..");
    await expect(detailRow("Requester").locator("dd")).toHaveText(
      requester.id,
    );
    await expect(detailRow("Original Worker").locator("dd")).toHaveText(
      "Tama Wiremu",
    );
    await expect(main.getByText("Unknown user")).toHaveCount(0);
  });

  // #2270（#1623 拆 1/2，票面 Browser check 的沉淀）：DataTable 首列横滚
  // 固定。390×844 下质保队列表格比容器宽，滚到最右后首列 Job 那一格仍贴
  // 着容器左边缘、Status 与 Raised 列也在容器内；1280×800 下没有横向溢出，
  // 首列数据格的背景与第二列透出的页面底色一致。另建一个 Worker 造一张
  // refused 的 Claim（写法照上面 #1544 的用例，Claim id 换一个不撞），复用
  // operatorPage（两档 Operator 都能看质保页），单跑时落在 /login 才补登
  // 录；改了视口在 finally 里还原，不影响后面用例。
  test("运营质保队列在 390 宽横滚到最右时首列 Job 仍固定在左边缘，1280 宽下不溢出且首列背景与页面一致（#2270）", async () => {
    const worker = await repo.createUser({
      phone: "+64210000985",
      role: "worker",
    });
    const jobTitle = "E2E sticky first column job";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await pool.query(
      `insert into warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description,
          status, raised_at)
       values
         ('e2e-wc-sticky-2270', $1, $2, 'requester-1', $3,
          '{"text":"Door still sticks","lang":"en"}'::jsonb, 'refused', now())`,
      [assignment.id, job.id, worker.id],
    );

    const page = operatorPage!;
    const original = page.viewportSize();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/operator/warranty-claims");
      if (new URL(page.url()).pathname === "/login") {
        await login(page, "+64210000004", "/operator/warranty-claims");
      }
      await expect(page).toHaveURL(/\/operator\/warranty-claims$/);

      const tableWrap = page.locator(
        "div.overflow-auto.rounded-control.border.border-border",
      );
      await expect(tableWrap).toHaveCount(1);
      const row = page.locator("table tbody tr").filter({ hasText: jobTitle });
      await expect(row).toHaveCount(1);
      const firstCell = row.locator("td").nth(0);
      const headers = page.locator("table thead th");
      await expect(headers).toHaveText([
        "Job",
        "Requester",
        "Original Worker",
        "Status",
        "Raised",
      ]);
      // 390 下表格比容器宽（有横向溢出可滚）。
      await expect
        .poll(() => tableWrap.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeGreaterThan(0);

      // 滚到最右：scrollLeft 到顶（scrollWidth − clientWidth）。
      await tableWrap.evaluate((el) => {
        el.scrollLeft = el.scrollWidth;
      });
      await expect
        .poll(() =>
          tableWrap.evaluate(
            (el) => el.scrollWidth - el.clientWidth - el.scrollLeft,
          ),
        )
        .toBeLessThanOrEqual(1);

      // 首列表头和本行首格的左边缘仍贴着容器左内沿（±1px 亚像素舍入）；
      // 容器左边缘处点到的仍是首列格子（后面的列从它下面滑过）。
      const leftOf = (locator: Locator) =>
        locator.evaluate((el) => el.getBoundingClientRect().left);
      const wrapInnerLeft = await tableWrap.evaluate(
        (el) => el.getBoundingClientRect().left + el.clientLeft,
      );
      await expect
        .poll(() => leftOf(firstCell))
        .toBeCloseTo(wrapInnerLeft, 0);
      await expect
        .poll(() => leftOf(headers.nth(0)))
        .toBeCloseTo(wrapInnerLeft, 0);
      await expect(firstCell).toBeVisible();
      expect(
        await firstCell.evaluate((el) => {
          const box = el.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + 5, box.top + 5);
          return hit !== null && el.contains(hit);
        }),
      ).toBe(true);
      // Status、Raised 列在容器可视范围内。
      const wrapRight = await tableWrap.evaluate(
        (el) => el.getBoundingClientRect().left + el.clientLeft + el.clientWidth,
      );
      for (const index of [3, 4]) {
        const box = await headers.nth(index).evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return { left: rect.left, right: rect.right };
        });
        expect(box.left).toBeGreaterThanOrEqual(wrapInnerLeft - 1);
        expect(box.right).toBeLessThanOrEqual(wrapRight + 1);
      }
      // 首格背景不透明（不是 rgba(0, 0, 0, 0)），后面的列滑过时被盖住。
      expect(
        await firstCell.evaluate((el) => getComputedStyle(el).backgroundColor),
      ).not.toBe("rgba(0, 0, 0, 0)");

      // 1280×800：没有横向溢出；首列数据格背景与页面底色（第二列透明，
      // 透出 body 的底色）一致，没有边框和阴影。
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect
        .poll(() => tableWrap.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeLessThanOrEqual(0);
      await page.mouse.move(0, 0);
      const bodyBg = await page.evaluate(
        () => getComputedStyle(document.body).backgroundColor,
      );
      const firstStyle = await firstCell.evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          bg: style.backgroundColor,
          borderLeft: style.borderLeftWidth,
          borderRight: style.borderRightWidth,
          shadow: style.boxShadow,
        };
      });
      expect(firstStyle).toEqual({
        bg: bodyBg,
        borderLeft: "0px",
        borderRight: "0px",
        shadow: "none",
      });
      expect(
        await row
          .locator("td")
          .nth(1)
          .evaluate((el) => getComputedStyle(el).backgroundColor),
      ).toBe("rgba(0, 0, 0, 0)");
    } finally {
      if (original) {
        await page.setViewportSize(original);
      }
    }
  });

  // #2271（#1623 拆 2/2，照 #1623 的 Scenario）：Operator 从侧栏点进质保
  // 队列。390×844 下表格比容器宽，右侧出现渐隐提示；滚到最右后提示消失、
  // 首列 Job 格仍贴着容器左边缘、Status 与 Raised 列可见；1280×800 下放得下，
  // 不出提示。另建一个 Worker 造一张 Claim（写法照上面 #2270，id 与手机号
  // 换掉不撞），复用 operatorPage（发码 60 秒限频，单跑落在 /login 才补登
  // 录）；改了视口在 finally 里还原。
  test("运营质保队列 390 宽显示横滚提示、滚到最右后提示消失且首列固定，1280 宽不显示提示（#2271）", async () => {
    const worker = await repo.createUser({
      phone: "+64210000986",
      role: "worker",
    });
    const jobTitle = "E2E scroll hint job";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await pool.query(
      `insert into warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description,
          status, raised_at)
       values
         ('e2e-wc-hint-2271', $1, $2, 'requester-1', $3,
          '{"text":"Hinge squeaks","lang":"en"}'::jsonb, 'refused', now())`,
      [assignment.id, job.id, worker.id],
    );

    const page = operatorPage!;
    const original = page.viewportSize();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/operator/tiers");
      if (new URL(page.url()).pathname === "/login") {
        await login(page, "+64210000004", "/operator/tiers");
      }
      await expect(page).toHaveURL(/\/operator\/tiers$/);

      // 窄屏侧栏默认收起：点 ☰ 展开后从导航点进质保队列。
      const nav = page.getByRole("navigation", {
        name: "Operator main navigation",
      });
      await page.getByRole("button", { name: "Expand sidebar" }).click();
      await expect(nav).toBeVisible();
      await nav
        .getByRole("link", { name: "Warranty claims", exact: true })
        .click();
      await expect(page).toHaveURL(/\/operator\/warranty-claims$/);

      const tableWrap = page.locator(
        "div.overflow-auto.rounded-control.border.border-border",
      );
      await expect(tableWrap).toHaveCount(1);
      const row = page.locator("table tbody tr").filter({ hasText: jobTitle });
      await expect(row).toHaveCount(1);
      const firstCell = row.locator("td").nth(0);
      const headers = page.locator("table thead th");
      await expect(headers).toHaveText([
        "Job",
        "Requester",
        "Original Worker",
        "Status",
        "Raised",
      ]);
      await expect(headers.nth(0)).toBeVisible();
      await expect(firstCell).toBeVisible();

      // 滚动前：有横向溢出、在最左，提示由客户端测量后出现且唯一。
      const hint = page.getByTestId("table-scroll-hint");
      await expect
        .poll(() => tableWrap.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeGreaterThan(1);
      await expect(hint).toHaveCount(1);
      await expect(hint).toBeVisible();
      // 提示贴在滚动容器右侧（是容器的兄弟节点，不随内容滚走）。
      const wrapRect = async () =>
        tableWrap.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return {
            innerLeft: rect.left + el.clientLeft,
            innerRight: rect.left + el.clientLeft + el.clientWidth,
            right: rect.right,
          };
        });
      const before = await wrapRect();
      const hintRight = await hint.evaluate(
        (el) => el.getBoundingClientRect().right,
      );
      expect(Math.abs(hintRight - before.right)).toBeLessThanOrEqual(2);
      await fullPageScreenshot(page, "test-results/1623-390-before.png");

      // 滚到最右：scrollLeft 到顶后提示消失。
      await tableWrap.evaluate((el) => {
        el.scrollLeft = el.scrollWidth;
      });
      await expect
        .poll(() =>
          tableWrap.evaluate(
            (el) => el.scrollWidth - el.clientWidth - el.scrollLeft,
          ),
        )
        .toBeLessThanOrEqual(1);
      await expect(hint).toHaveCount(0);

      // 首列 Job 格仍贴着容器左内沿（±1px 亚像素舍入）。
      const after = await wrapRect();
      await expect
        .poll(async () => {
          const box = await firstCell.boundingBox();
          return box === null ? Infinity : Math.abs(box.x - after.innerLeft);
        })
        .toBeLessThanOrEqual(1);
      await expect(firstCell).toBeVisible();
      // Status、Raised 列在容器可视范围内。
      for (const index of [3, 4]) {
        await expect(headers.nth(index)).toBeVisible();
        const box = await headers.nth(index).evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return { left: rect.left, right: rect.right };
        });
        expect(box.left).toBeGreaterThanOrEqual(after.innerLeft - 1);
        expect(box.right).toBeLessThanOrEqual(after.innerRight + 1);
      }
      await fullPageScreenshot(page, "test-results/1623-390-after.png");

      // 1280×800 重新加载：表格放得下，不出提示，滚动容器 class 不变。
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.reload();
      // networkidle 等 JS 加载完、hydration 结束（同上面账号页用例的写法）：
      // 提示由水合后的 effect 测量决定，没水合时「没有提示」会空过。
      await page.waitForLoadState("networkidle");
      await expect(page).toHaveURL(/\/operator\/warranty-claims$/);
      await expect(tableWrap).toHaveCount(1);
      await expect(row).toHaveCount(1);
      await expect
        .poll(() => tableWrap.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeLessThanOrEqual(0);
      await expect(tableWrap).toHaveAttribute(
        "class",
        "overflow-auto rounded-control border border-border",
      );
      await expect(hint).toHaveCount(0);
      await fullPageScreenshot(page, "test-results/1623-1280.png");
    } finally {
      if (original) {
        await page.setViewportSize(original);
      }
    }
  });

  // #1570（#1486 拆 3/3，照 #1486 的 Scenario 从列表走到接受，票面
  // Browser check 的沉淀）：Requester 发起 Claim 后，worker-1 从导航进
  //「我的工单」，这一行带「质保待处理」徽章（对照行没有）；点进详情是
  // #1569 的返修区块，点「Accept repair」后变「Repair in progress」、
  // 按钮消失；回到列表徽章消失。徽章只按卡片断言，不断言「整页只有这
  // 一个」：整套跑时前面用例（#1542、#1569）会在 worker-1 别的单上留
  // Claim，全页的徽章数取决于跑到这儿时它们的状态。另造两张已验收的
  // 单，不复用主链路那张（2b 用例跑完它留着一张 accepted 的 Claim，同一
  // Assignment 至多一张未结束的 Claim，发不了新的）；排在 describe 最后，
  // 多出的 Payout 不影响前面收入 / Payout 页的断言。
  test("worker-1 从导航进「我的工单」看到质保待处理徽章，点进详情接受返修，回到列表徽章消失（#1570）", async () => {
    const job = await publishE2eJob(
      "requester-1",
      "E2E warranty list badge job",
    );
    // 整套跑到这里 worker-1 名下进行中的单已超过 newcomer 并发上限
    //（run.ts 放宽后的 10），worker-2 又已被 #898 暂停抢单：只在造这两张
    // 单期间把 newcomer 上限临时调高，造完立即按快照恢复（finally），
    // 不影响别的用例。
    const tierRulesBefore = await repo.listTierRules();
    await repo.saveTierRules(
      tierRulesBefore.map((rule) =>
        rule.tier === "newcomer"
          ? { ...rule, maxConcurrentAssignments: 100 }
          : rule,
      ),
    );
    let assignment: Awaited<ReturnType<typeof grabAndCheckIn>>;
    let controlAssignment: Awaited<ReturnType<typeof grabAndCheckIn>>;
    try {
      assignment = await grabAndCheckIn("worker-1", job.id);
      await submitEvidence("worker-1", assignment.id);
      await acceptAssignment("requester-1", assignment.id);
      // 对照：同样已验收、但没有 Claim 的单，列表里不该出徽章。
      const controlJob = await publishE2eJob(
        "requester-1",
        "E2E warranty list control job",
      );
      controlAssignment = await grabAndCheckIn("worker-1", controlJob.id);
      await submitEvidence("worker-1", controlAssignment.id);
      await acceptAssignment("requester-1", controlAssignment.id);
    } finally {
      await repo.saveTierRules(tierRulesBefore);
    }

    // Requester 在 Job 详情的质保区块发起 Claim（写法同 #1569 的用例）。
    const requester = requesterPage!;
    const requesterUrl = `/requester/jobs/${job.id}`;
    await requester.goto(requesterUrl);
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, requesterUrl);
    }
    const description = requester.getByLabel("What needs fixing");
    await expect(description).toBeVisible();
    await description.fill("The cabinet door will not close");
    await requester
      .getByRole("button", { name: "Request a Warranty Claim" })
      .click();
    await expect(
      requester.getByText("Waiting for Worker response", { exact: true }),
    ).toBeVisible();

    // Worker 从导航点「Assignments」进列表（不直接敲地址）。复用前面
    // 用例登好的 worker-1 会话（发码 60 秒限频）；单跑（-g 过滤）时前面
    // 用例被跳过，落在 /login 才补登录。
    const page = workerPage!;
    await page.goto("/worker/me");
    if (page.url().includes("/login")) {
      await login(page, WORKER_PHONE, "/worker/me");
      await page.goto("/worker/me");
    }
    const myAssignments = page
      .locator("nav[aria-label]")
      .getByRole("link", { name: "Assignments", exact: true });
    await myAssignments.click();
    await expect(page).toHaveURL(/\/worker\/assignments$/);

    // 1. 这一行的卡片恰好一张，带「质保待处理」徽章（卡内也恰好一个）；
    //    对照行的卡片恰好一张、没有徽章。
    const card = page.locator(
      `a[href="/worker/assignments/${assignment.id}"]`,
    );
    await expect(card).toHaveCount(1);
    const badge = card.getByTestId("warranty-pending-badge");
    await expect(badge).toHaveText("Warranty Claim pending");
    const controlCard = page.locator(
      `a[href="/worker/assignments/${controlAssignment.id}"]`,
    );
    await expect(controlCard).toHaveCount(1);
    await expect(
      controlCard.getByTestId("warranty-pending-badge"),
    ).toHaveCount(0);

    // zh-CN：同一行的徽章是「返修申请待处理」，英文文案不出现（看完切回
    // en，不把语言偏好漏给后面的用例）。
    const listUrl = "/worker/assignments";
    await switchLang(page, "zh-CN", listUrl);
    await expect(card).toHaveCount(1);
    await expect(badge).toHaveText("返修申请待处理");
    await expect(page.getByText("Warranty Claim pending")).toHaveCount(0);
    await switchLang(page, "en", listUrl);
    await expect(card).toHaveCount(1);
    await expect(badge).toHaveText("Warranty Claim pending");

    // 2. 点进这一行：详情页的返修区块（三级标题「Warranty Claim」恰好
    //    一个）显示说明、状态「Waiting for your response」和「Accept
    //    repair」「Refuse」两个按钮，各恰好一个。
    await card.click();
    await expect(page).toHaveURL(
      new RegExp(`/worker/assignments/${assignment.id}$`),
    );
    const blockTitle = page.getByRole("heading", {
      level: 3,
      name: "Warranty Claim",
      exact: true,
    });
    await expect(blockTitle).toHaveCount(1);
    const warrantyCard = blockTitle.locator("..");
    const claim = warrantyCard.getByRole("listitem");
    await expect(claim).toHaveCount(1);
    await expect(
      claim.getByText("The cabinet door will not close"),
    ).toBeVisible();
    await expect(
      claim.getByText("Waiting for your response", { exact: true }),
    ).toBeVisible();
    const accept = page.getByRole("button", { name: "Accept repair" });
    const refuse = page.getByRole("button", { name: "Refuse", exact: true });
    await expect(accept).toHaveCount(1);
    await expect(refuse).toHaveCount(1);

    // 3. 点「Accept repair」：状态变「Repair in progress」，两个按钮都消失。
    await accept.click();
    await expect(
      claim.getByText("Repair in progress", { exact: true }),
    ).toBeVisible();
    await expect(
      claim.getByText("Waiting for your response", { exact: true }),
    ).toHaveCount(0);
    await expect(accept).toHaveCount(0);
    await expect(refuse).toHaveCount(0);

    // 4. 从导航回到列表：这一行仍在（恰好一张，状态还是 Accepted），
    //    徽章不在了。
    await myAssignments.click();
    await expect(page).toHaveURL(/\/worker\/assignments$/);
    await expect(card).toHaveCount(1);
    await expect(card.getByText("Accepted", { exact: true })).toBeVisible();
    await expect(card.getByTestId("warranty-pending-badge")).toHaveCount(0);
  });

  // #1586（#1546 拆出的场景 e2e，票面 Browser check 的沉淀）：财务 Operator
  // 从侧栏「Warranty claims」进队列，打开一张 refused 的 Claim，在详情页
  // 另派 worker-2、返修费 NZ$50，再经弹窗确认取消。造数据照 #1544 用例
  //（另建 Worker 与新单、Claim 直插表，closed_at 留空），手机号、Job 标题、
  // Claim id 都换一套，不和它撞；取消后 Claim 回 Refused 由核心按 closedAt
  // 推导，用例不直接改库。被另派的只能是 worker-2：详情页按 common.user.*
  // 显示名字，只有它有展示名「Worker 2」且不是原 Worker（另派不看抢单暂停
  // 状态，#898 暂停过它也不碍事）。另派和取消都不写账本（返修费要等
  // Requester 确认返修才付，本用例走不到），排在 describe 最后不影响前面
  // Payout、收入页的金额断言。#1685：造数多验收一步（只动这张新单和现建
  // Worker 的账），另派期间 requester-1 直接 POST 发起被挡（409），取消
  // 另派后同一 POST 成功（302），这张单多一张 open 的 Claim。
  test("财务另派返修并取消另派：从侧栏进队列，另派 worker-2、NZ$50，再取消回到 Refused；同单另一张 Claim 挡着时不给另派表单、直接 POST 被挡（#1546、#1698）", async () => {
    const claimWorker = await repo.createUser({
      phone: "+64210000162",
      role: "worker",
    });
    const jobTitle = "E2E warranty reassign job";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    // 验收到 accepted（#1685）：后面要以 requester-1 在质保期内直接 POST
    // 发起，另派期间应被挡（409），取消另派后应能发起（302）。
    await submitEvidence(claimWorker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const claimId = "e2e-wc-refused-2";
    await pool.query(
      `insert into warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description,
          status, raised_at)
       values
         ($1, $2, $3, 'requester-1', $4,
          '{"text":"Drawer jams halfway","lang":"en"}'::jsonb, 'refused', now())`,
      [claimId, assignment.id, job.id, claimWorker.id],
    );

    // 复用 #1295 用例登好的 operatorPage（operator-1，finance；再登录会撞
    // 发码 60 秒限频）；单跑（-g 过滤）时前面用例被跳过，落在 /login 才补
    // 登录。另派和取消只归财务（ADR 0006）：已登录但页头不是 Finance 档位
    //（被同批单跑的别的用例登成 operator-2）时同样补登 operator-1。
    const page = operatorPage!;
    await page.goto("/operator/categories");
    const financeTag = page.getByText("Finance", { exact: true });
    if (page.url().includes("/login") || !(await financeTag.isVisible())) {
      await login(page, "+64210000004", "/operator/categories");
      await page.goto("/operator/categories");
    }
    await expect(financeTag).toBeVisible();

    // 1. 从侧栏点「Warranty claims」进队列（不直接敲地址）：按 Job 标题
    //    找到唯一一行，状态 Refused；点标题进详情，地址以本 Claim 结尾，
    //    页面标题「Warranty claim」恰好一个。
    const nav = page.getByRole("navigation", {
      name: "Operator main navigation",
    });
    const warrantyLink = nav.getByRole("link", {
      name: "Warranty claims",
      exact: true,
    });
    await expect(warrantyLink).toHaveCount(1);
    await warrantyLink.click();
    await expect(page).toHaveURL(/\/operator\/warranty-claims$/);

    const row = page.locator("table tbody tr").filter({ hasText: jobTitle });
    await expect(row).toHaveCount(1);
    const cells = row.locator("td");
    await expect(cells).toHaveCount(5);
    await expect(cells.nth(3)).toHaveText(/^Refused$/);
    const titleLink = cells.nth(0).getByRole("link", {
      name: jobTitle,
      exact: true,
    });
    await expect(titleLink).toHaveAttribute(
      "href",
      `/operator/warranty-claims/${claimId}`,
    );
    await titleLink.click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/warranty-claims/${claimId}$`),
    );
    const pageTitle = page.getByRole("heading", {
      name: "Warranty claim",
      exact: true,
    });
    await expect(pageTitle).toHaveCount(1);

    // 详情页的卡片取 h2 的父元素，卡内明细取直接挂在卡片下的 <dl>
    // （e2e/support/detail-rows.ts）。状态文案用整串比对（「Assigned」是
    //「Reassigned」的子串，子串比对分不出另派前后）。
    const claimRows = rowsOf(cardOf(page, "Claim"));
    const repairCard = cardOf(page, "Reassigned repair");
    const repairRows = rowsOf(repairCard);
    const assignFormTitle = cardOf(page, "Reassign repair");

    // 2. 另派前：Claim 卡状态 Refused，还没有返修单卡（同一个定位器在另派后
    //    断言恰好一个），财务专属的另派表单在。
    await expect(claimRows).toHaveCount(1);
    await expect(cell(claimRows, "Status")).toHaveText(/^Refused$/);
    await expect(repairCard).toHaveCount(0);
    await expect(assignFormTitle).toHaveCount(1);

    // 3. 另派：Worker id 填 worker-2、Repair fee 填 50，点「Reassign」。提交后
    //    回到同一地址；Claim 卡状态 Reassigned，返修单卡出现，状态 Assigned、
    //    Worker「Worker 2」、返修费「NZ$50.00」；另派表单消失。
    const reassign = page.getByRole("button", {
      name: "Reassign",
      exact: true,
    });
    await expect(reassign).toHaveCount(1);
    await page.getByLabel("Worker id", { exact: true }).fill("worker-2");
    await page.getByLabel("Repair fee (NZD)", { exact: true }).fill("50");
    await reassign.click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/warranty-claims/${claimId}$`),
    );
    await expect(repairCard).toHaveCount(1);
    await expect(repairRows).toHaveCount(1);
    await expect(cell(claimRows, "Status")).toHaveText(/^Reassigned$/);
    await expect(cell(repairRows, "Status")).toHaveText(/^Assigned$/);
    await expect(cell(repairRows, "Worker")).toHaveText(/^Worker 2$/);
    await expect(cell(repairRows, "Repair fee")).toHaveText(/^NZ\$50\.00$/);
    await expect(assignFormTitle).toHaveCount(0);

    // 3b. #1685：Claim 是 reassigned 时 requester-1 直接 POST 发起 → 409，
    //     页面带「已有 Claim」的提示，库里这张单仍只有另派的这一张 Claim。
    //     复用登好的 requesterPage；单跑时落在 /login 才补登。
    const requester = requesterPage!;
    const requesterDetailUrl = `/requester/jobs/${job.id}`;
    await requester.goto(requesterDetailUrl);
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, requesterDetailUrl);
    }
    const blocked = await postRaiseWarrantyClaim(
      requester,
      requesterDetailUrl,
      "Drawer still jams",
    );
    expect(blocked.status).toBe(409);
    expect(blocked.body).toContain(ALREADY_OPEN_MESSAGE);
    expect(await claimStatusesOf(assignment.id)).toEqual([
      [claimId, "reassigned"],
    ]);

    // 4. 取消：入口按钮「Cancel reassignment」恰好一个（弹窗关着时不在
    //    可访问性树里，同名的确认按钮不算）→ 点它，弹窗可见，写明工单、
    //    Worker 与返修费；弹窗里确认、取消（Cancel）按钮各恰好一个，确认
    //    按钮限定在弹窗里找。
    const cancelEntry = page.getByRole("button", {
      name: "Cancel reassignment",
      exact: true,
    });
    await expect(cancelEntry).toHaveCount(1);
    await cancelEntry.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveCount(1);
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("heading", {
        name: "Cancel reassignment",
        exact: true,
      }),
    ).toHaveCount(1);
    const dialogRows = dialog.locator("dl");
    await expect(dialogRows).toHaveCount(1);
    await expect(cell(dialogRows, "Job")).toHaveText(jobTitle);
    await expect(cell(dialogRows, "Worker")).toHaveText(/^Worker 2$/);
    await expect(cell(dialogRows, "Repair fee")).toHaveText(/^NZ\$50\.00$/);
    const confirmCancel = dialog.getByRole("button", {
      name: "Cancel reassignment",
      exact: true,
    });
    await expect(confirmCancel).toHaveCount(1);
    await expect(
      dialog.getByRole("button", { name: "Cancel", exact: true }),
    ).toHaveCount(1);

    // 5. 在弹窗里确认：Claim 卡状态回到 Refused，返修单卡状态 Cancelled
    //    （Worker 与返修费不变）；先断言详情页标题唯一，再断言取消入口为 0。
    await confirmCancel.click();
    await expect(cell(claimRows, "Status")).toHaveText(/^Refused$/);
    await expect(cell(repairRows, "Status")).toHaveText(/^Cancelled$/);
    await expect(cell(repairRows, "Worker")).toHaveText(/^Worker 2$/);
    await expect(cell(repairRows, "Repair fee")).toHaveText(/^NZ\$50\.00$/);
    await expect(pageTitle).toHaveCount(1);
    await expect(
      page.getByRole("button", {
        name: "Cancel reassignment",
        exact: true,
      }),
    ).toHaveCount(0);

    // 6. #1685：取消另派（Claim 回到 refused）后，同一 POST 发起成功：302
    //    回详情页，库里多一张 open 的新 Claim；详情页质保区块列出两条，
    //    新的那条在上、状态「Waiting for Worker response」。
    const raised = await postRaiseWarrantyClaim(
      requester,
      requesterDetailUrl,
      "Drawer still jams",
    );
    expect(raised.status).toBe(302);
    expect(raised.location).toBe(requesterDetailUrl);
    const claimsAfterCancel = await claimStatusesOf(assignment.id);
    expect(claimsAfterCancel).toHaveLength(2);
    expect(claimsAfterCancel[0]).toEqual([claimId, "refused"]);
    expect(claimsAfterCancel[1]?.[1]).toBe("open");
    await requester.reload();
    const requesterClaims = requester
      .getByRole("heading", { level: 2, name: "Warranty", exact: true })
      .locator("..")
      .getByRole("listitem");
    await expect(requesterClaims).toHaveCount(2);
    await expect(
      requesterClaims
        .nth(0)
        .getByText("Waiting for Worker response", { exact: true }),
    ).toBeVisible();
    await expect(
      requesterClaims.nth(0).getByText("Drawer still jams", { exact: true }),
    ).toBeVisible();

    // 7. #1698（票面 Browser check）：此时这张 refused 的 Claim 同单上有一张
    //    open 的新 Claim 挡着。财务重开详情页：另派表单卡为 0，Claim 卡仍
    //    唯一（否定断言前先断言所在页面渲染完）；说明文案恰好一段，
    //    「Open that claim」链接指向那张 open 的 Claim。
    const openClaimId = claimsAfterCancel[1]?.[0];
    expect(openClaimId).toBeDefined();
    const blockedMessage =
      "Another warranty claim on this job is still in progress. Finish it before reassigning the repair.";
    await page.reload();
    await expect(pageTitle).toHaveCount(1);
    await expect(claimRows).toHaveCount(1);
    await expect(cell(claimRows, "Status")).toHaveText(/^Refused$/);
    await expect(assignFormTitle).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Reassign", exact: true }),
    ).toHaveCount(0);
    const blockedNote = page.getByText(blockedMessage, { exact: true });
    await expect(blockedNote).toHaveCount(1);
    await expect(blockedNote).toBeVisible();
    const blockingLink = page.getByRole("link", {
      name: "Open that claim",
      exact: true,
    });
    await expect(blockingLink).toHaveCount(1);
    await expect(blockingLink).toHaveAttribute(
      "href",
      `/operator/warranty-claims/${openClaimId}`,
    );

    // 8. 被挡时直接 POST 另派：409，页面带同一段说明（不是「刷新后再看」的
    //    conflict 文案）；库里两张 Claim 状态不变。
    const operatorDetailUrl = `/operator/warranty-claims/${claimId}`;
    const blockedAssign = await page.request.post(operatorDetailUrl, {
      form: { intent: "assign", workerId: "worker-2", fee: "50" },
      headers: { Origin: new URL(page.url()).origin },
      maxRedirects: 0,
    });
    expect(blockedAssign.status()).toBe(409);
    const blockedBody = await blockedAssign.text();
    expect(blockedBody).toContain(blockedMessage);
    expect(blockedBody).not.toContain(
      "This claim has changed since you opened the page.",
    );
    expect(await claimStatusesOf(assignment.id)).toEqual(claimsAfterCancel);

    // 9. 点链接进入那张 open 的 Claim 详情页：地址以它的 id 结尾，页面标题
    //    唯一，说明原文是 requester-1 刚发起的那条。
    await blockingLink.click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/warranty-claims/${openClaimId}$`),
    );
    await expect(pageTitle).toHaveCount(1);
    await expect(
      cardOf(page, "Claim").getByText("Drawer still jams", { exact: true }),
    ).toBeVisible();
  });

  // #1593（质保 5a/6）：被另派的 Worker 打开返修单并提交。造数同上一个用例
  //（#1546；Claim id、手机号、Job 标题都换一套）：财务另派 worker-2、NZ$50
  // 后，worker-2 从「我的工单」列表的 Repairs 分组点进返修单页（列表入口是
  // #1594 接上的：分组标题恰好一个、卡片恰好一张，带 Job 标题、NZ$50.00 和
  // 状态），看到 Job 标题、城区、门牌地址（#1596：进行中下发，带 Open in
  // Maps 链接）和说明，提交后地址仍在、状态 Submitted，回列表卡片状态也是
  // Submitted；原 Worker 打开同一地址 404、列表里没有 Repairs 分组。提交不
  // 写账本（返修费等 Requester 确认才付），排在最后不影响前面的金额断言。
  test("被另派的 Worker 从「我的工单」列表的 Repairs 分组进返修单页并提交：列表卡片有 Job 标题、返修费和状态，详情有标题、城区、门牌地址（带 Open in Maps 链接）和说明，提交后地址仍在、状态 Submitted，原 Worker 列表没有该分组、详情 404（#1593）", async ({
    browser,
  }) => {
    const claimWorkerPhone = "+64210000163";
    const claimWorker = await repo.createUser({
      phone: claimWorkerPhone,
      role: "worker",
    });
    const jobTitle = "E2E warranty repair submit job";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    const claimId = "e2e-wc-repair-submit";
    const description = "Drawer jams halfway again";
    await pool.query(
      `insert into warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description,
          status, raised_at)
       values
         ($1, $2, $3, 'requester-1', $4, $5::jsonb, 'refused', now())`,
      [
        claimId,
        assignment.id,
        job.id,
        claimWorker.id,
        JSON.stringify({ text: description, lang: "en" }),
      ],
    );

    // 财务另派 worker-2、NZ$50：界面流程由上一个用例（#1546）覆盖，这里在
    // 详情页直接另派。复用登好的 operatorPage（operator-1，finance；再登录会
    // 撞发码 60 秒限频）；单跑（-g 过滤）时落在 /login 才补登，已登录但页头
    // 不是 Finance 档位（被同批单跑的别的用例登成 operator-2）时同样补登。
    const operator = operatorPage!;
    const claimDetailUrl = `/operator/warranty-claims/${claimId}`;
    await operator.goto(claimDetailUrl);
    const financeTag = operator.getByText("Finance", { exact: true });
    if (operator.url().includes("/login") || !(await financeTag.isVisible())) {
      await login(operator, "+64210000004", claimDetailUrl);
    }
    await expect(financeTag).toBeVisible();
    await operator.getByLabel("Worker id", { exact: true }).fill("worker-2");
    await operator.getByLabel("Repair fee (NZD)", { exact: true }).fill("50");
    await operator.getByRole("button", { name: "Reassign", exact: true }).click();
    await expect(
      operator.getByRole("heading", {
        name: "Reassigned repair",
        exact: true,
      }),
    ).toHaveCount(1);

    // 1. worker-2 从导航点「Assignments」进列表（#1594 的入口；复用登好的
    //    worker2Page，单跑时落在 /login 才补登录）：「Repairs」小节标题恰好
    //    一个、排在「In progress」之前；指向返修单页的链接恰好一个，卡片上有
    //    Job 标题、NZ$50.00 和状态 Assigned。
    const worker2 = worker2Page!;
    const repairUrl = `/worker/warranty-repairs/${claimId}`;
    await worker2.goto("/worker/me");
    if (worker2.url().includes("/login")) {
      await login(worker2, WORKER2_PHONE, "/worker/me");
    }
    await worker2
      .locator("nav[aria-label]")
      .getByRole("link", { name: "Assignments", exact: true })
      .click();
    await expect(worker2).toHaveURL(/\/worker\/assignments$/);
    const repairsHeading = worker2.getByRole("heading", {
      name: "Repairs",
      exact: true,
    });
    await expect(repairsHeading).toHaveCount(1);
    const inProgressHeading = worker2.getByRole("heading", {
      name: "In progress",
      exact: true,
    });
    await expect(inProgressHeading).toHaveCount(1);
    // DOM 顺序：返修分组的小节标题在「In progress」之前。
    expect(
      await repairsHeading.evaluate(
        (a, b) =>
          (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        await inProgressHeading.elementHandle(),
      ),
    ).toBe(true);
    const repairLinks = worker2.locator('a[href^="/worker/warranty-repairs/"]');
    await expect(repairLinks).toHaveCount(1);
    const repairCard = worker2.locator(`a[href="${repairUrl}"]`);
    await expect(repairCard).toHaveCount(1);
    await expect(repairCard.getByText(jobTitle, { exact: true })).toHaveCount(1);
    await expect(repairCard.getByText("NZ$50.00", { exact: true })).toHaveCount(1);
    await expect(
      repairCard.getByText("Assigned", { exact: true }),
    ).toHaveCount(1);
    await expect(repairCard.getByText("Repair fee", { exact: true })).toHaveCount(1);

    // 2. 点这张卡进返修单页：地址是 /worker/warranty-repairs/:claimId，页标题
    //    「Warranty repair」恰好一个；明细行 Job = 标题、Suburb = Mount
    //    Wellington、Repair fee = NZ$50.00、Status = Assigned；说明卡里只有
    //    原文一段（e2e 的翻译上游是回 503 的桩，没有「Machine translated」
    //    标记）；
    //    「Submit repair」按钮恰好一个。
    await repairCard.click();
    await expect(worker2).toHaveURL(new RegExp(`${repairUrl}$`));
    const pageTitle = worker2.getByRole("heading", {
      name: "Warranty repair",
      exact: true,
    });
    await expect(pageTitle).toHaveCount(1);
    // 明细行取页面上唯一的 <dl>；说明取「What needs fixing」卡（标题的父元
    // 素）里的 <p>：没有译文时只有原文一个（有译文时是译文加原文两个）。
    const detailRows = worker2.locator("dl");
    await expect(detailRows).toHaveCount(1);
    await expect(cell(detailRows, "Job")).toHaveText(jobTitle);
    await expect(cell(detailRows, "Suburb")).toHaveText("Mount Wellington");
    await expect(cell(detailRows, "Repair fee")).toHaveText(/^NZ\$50\.00$/);
    await expect(cell(detailRows, "Status")).toHaveText(/^Assigned$/);
    const descriptionCard = worker2
      .getByRole("heading", { name: "What needs fixing", exact: true })
      .locator("..");
    await expect(descriptionCard).toHaveCount(1);
    const descriptionText = descriptionCard.locator("p");
    await expect(descriptionText).toHaveCount(1);
    await expect(descriptionText).toHaveText(description);
    await expect(descriptionCard.getByText("Machine translated")).toHaveCount(0);
    const submit = worker2.getByRole("button", {
      name: "Submit repair",
      exact: true,
    });
    await expect(submit).toHaveCount(1);

    // 门牌地址（#1596，ADR 0017「返修单被指派人」）：assigned 时下发给被
    // 指派的 Worker——「Address」一行含街道门牌和邮编（同一格里还有下面
    // 断言的链接文字，按 toContainText 断），旁边恰好一个
    // 「Open in Maps」链接，指向 Google Maps 的地址搜索。
    await expect(cell(detailRows, "Address")).toContainText(
      "1 Smoke Test Lane, Mount Wellington, Auckland, 1060",
    );
    const openInMaps = worker2.getByRole("link", { name: "Open in Maps" });
    await expect(openInMaps).toHaveCount(1);
    await expect(openInMaps).toHaveAttribute(
      "href",
      /^https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=/,
    );

    // 3. 切到 zh-CN：页标题「返修单」恰好一个，状态「已指派」，按钮「提交返
    //    修」恰好一个，英文按钮和状态不出现。
    await switchLang(worker2, "zh-CN", repairUrl);
    const pageTitleZh = worker2.getByRole("heading", {
      name: "返修单",
      exact: true,
    });
    await expect(pageTitleZh).toHaveCount(1);
    await expect(cell(detailRows, "状态")).toHaveText(/^已指派$/);
    const submitZh = worker2.getByRole("button", {
      name: "提交返修",
      exact: true,
    });
    await expect(submitZh).toHaveCount(1);
    await expect(submit).toHaveCount(0);
    await expect(cell(detailRows, "Status")).toHaveCount(0);

    // 4. 点「提交返修」：回到同一地址，状态「已提交」并出现等发单方确认的
    //    提示；先断言页标题仍唯一，再断言提交按钮为 0。
    await submitZh.click();
    await expect(cell(detailRows, "状态")).toHaveText(/^已提交$/);
    await expect(
      worker2.getByText("已提交，等待发单方确认返修。", { exact: true }),
    ).toBeVisible();
    await expect(pageTitleZh).toHaveCount(1);
    await expect(submitZh).toHaveCount(0);

    // 5. 切回 en：同一页状态 Submitted，仍然没有提交按钮（看完切回 en，不把
    //    语言偏好漏给别的用例）。再从导航回列表：还是同一张卡（指向返修单页
    //    的链接恰好一个），状态变成 Submitted，卡上不再有 Assigned。
    await switchLang(worker2, "en", repairUrl);
    await expect(pageTitle).toHaveCount(1);
    await expect(cell(detailRows, "Status")).toHaveText(/^Submitted$/);
    await expect(submit).toHaveCount(0);
    // 提交后地址仍在（submitted 还在进行中，#1596），原 Worker 之外的人
    // 仍看不到（下一步单独验 404）。
    await expect(cell(detailRows, "Address")).toContainText(
      "1 Smoke Test Lane, Mount Wellington, Auckland, 1060",
    );
    await worker2
      .locator("nav[aria-label]")
      .getByRole("link", { name: "Assignments", exact: true })
      .click();
    await expect(worker2).toHaveURL(/\/worker\/assignments$/);
    await expect(repairsHeading).toHaveCount(1);
    await expect(repairLinks).toHaveCount(1);
    await expect(repairCard.getByText(jobTitle, { exact: true })).toHaveCount(1);
    await expect(repairCard.getByText("NZ$50.00", { exact: true })).toHaveCount(1);
    await expect(
      repairCard.getByText("Submitted", { exact: true }),
    ).toHaveCount(1);
    await expect(
      repairCard.getByText("Assigned", { exact: true }),
    ).toHaveCount(0);

    // 6. 原 Worker（claimWorker）：打开同一地址不是返修单上的 Worker，404 错误
    //    页，页面上没有 Job 标题；打开「我的工单」列表，页标题和两个固定分组
    //    都在（先确认页面渲染了），没有 Repairs 小节标题，也没有指向返修单页
    //    的链接。
    const claimWorkerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const claimWorkerPage = await claimWorkerContext.newPage();
    try {
      await login(claimWorkerPage, claimWorkerPhone, "/");
      const denied = await claimWorkerPage.goto(repairUrl);
      expect(denied?.status()).toBe(404);
      await expect(
        claimWorkerPage.getByRole("heading", { name: "Page not found" }),
      ).toBeVisible();
      await expect(claimWorkerPage.getByText(jobTitle)).toHaveCount(0);

      await claimWorkerPage.goto("/worker/assignments");
      await expect(
        claimWorkerPage.getByRole("heading", {
          name: "My assignments",
          exact: true,
        }),
      ).toHaveCount(1);
      await expect(
        claimWorkerPage.getByRole("heading", { name: "In progress", exact: true }),
      ).toHaveCount(1);
      await expect(
        claimWorkerPage.getByRole("heading", { name: "Completed", exact: true }),
      ).toHaveCount(1);
      await expect(
        claimWorkerPage.getByRole("heading", { name: "Repairs", exact: true }),
      ).toHaveCount(0);
      await expect(
        claimWorkerPage.locator('a[href^="/worker/warranty-repairs/"]'),
      ).toHaveCount(0);
    } finally {
      await claimWorkerContext.close();
    }
  });

  // #1595（质保 5c/6，#1488 拆 3/3）：另派返修全程。造数走真实命令：新建
  // 一个原 Worker，发布一张单、Grab + Check-in、提交完工证据、Requester
  // 验收（质保区块只在已验收时显示，#1593 / #1546 那两张只 Check-in 的单
  // 不行），Requester 发起 Claim、原 Worker 拒绝。然后财务从侧栏进队列把
  // 它另派给 worker-2（NZ$50）→ worker-2 从「我的工单」的 Repairs 分组进
  // 返修单页提交 → requester-1 在 Job 详情看到「另派返修已提交」，点「确认
  // 返修完成」后 Claim closed，返修费两条账入账（GUARANTEE →
  // PAYABLE:worker-2、RECOVERY:<原 Worker> → GUARANTEE，各 5000）；确认
  // 之前这张单的账本条数不变。验收会给新 Worker 多出一笔 Payout、确认会
  // 记账，所以排在主链路最后，不影响前面 Payout / Recovery 的金额断言。
  test("另派返修全程：财务把 refused 的 Claim 另派给 worker-2（NZ$50），worker-2 从 Repairs 分组进返修单提交，requester-1 在 Job 详情确认后 Claim closed、返修费两条账入账，确认前账本条数不变，确认后 worker-2 的返修单页不再有门牌地址（#1595、#1596）", async () => {
    const claimWorkerPhone = "+64210000164";
    const claimWorker = await repo.createUser({
      phone: claimWorkerPhone,
      role: "worker",
    });
    const jobTitle = "E2E warranty reassign confirm job";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    await submitEvidence(claimWorker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const description = "The cabinet door has come loose again";
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      description,
    );
    await refuseWarrantyClaim(claimWorker.id, claim.id);
    const claimId = claim.id;
    const repairUrl = `/worker/warranty-repairs/${claimId}`;

    // 账本基线：这张单此时的条数（发布、验收的分录都在内）。另派、提交
    // 返修都不动钱，确认才记两条。
    const ledgerBefore = await ledgerEntryCountOf(job.id);
    expect(ledgerBefore).toBeGreaterThan(0);
    const refused = await warrantyClaims().getForOperator(claimId);
    expect(refused?.claim.status).toBe("refused");
    expect(refused?.repair).toBeUndefined();

    // 1. 财务（operator-1）从侧栏进质保队列：按 Job 标题找到唯一一行，状态
    //    Refused；点标题进详情。复用登好的 operatorPage（再登录会撞发码 60
    //    秒限频）；单跑（-g 过滤）时落在 /login 才补登，已登录但页头不是
    //    Finance 档位时同样补登（写法同 #1546 / #1593）。
    const operator = operatorPage!;
    await operator.goto("/operator/categories");
    const financeTag = operator.getByText("Finance", { exact: true });
    if (operator.url().includes("/login") || !(await financeTag.isVisible())) {
      await login(operator, "+64210000004", "/operator/categories");
      await operator.goto("/operator/categories");
    }
    await expect(financeTag).toBeVisible();
    const nav = operator.getByRole("navigation", {
      name: "Operator main navigation",
    });
    await nav.getByRole("link", { name: "Warranty claims", exact: true }).click();
    await expect(operator).toHaveURL(/\/operator\/warranty-claims$/);
    const row = operator.locator("table tbody tr").filter({ hasText: jobTitle });
    await expect(row).toHaveCount(1);
    const cells = row.locator("td");
    await expect(cells).toHaveCount(5);
    await expect(cells.nth(3)).toHaveText(/^Refused$/);
    await cells
      .nth(0)
      .getByRole("link", { name: jobTitle, exact: true })
      .click();
    await expect(operator).toHaveURL(
      new RegExp(`/operator/warranty-claims/${claimId}$`),
    );

    // 2. 另派给 worker-2、返修费 50：点「Reassign」后回到同一地址，返修单卡
    //    出现。另派只占 Guarantee 额度、不记账：账本条数不变，Claim 是
    //    reassigned、返修单 assigned。
    await operator.getByLabel("Worker id", { exact: true }).fill("worker-2");
    await operator.getByLabel("Repair fee (NZD)", { exact: true }).fill("50");
    await operator.getByRole("button", { name: "Reassign", exact: true }).click();
    const repairCardHeading = operator.getByRole("heading", {
      name: "Reassigned repair",
      exact: true,
    });
    await expect(repairCardHeading).toHaveCount(1);
    expect(await ledgerEntryCountOf(job.id)).toBe(ledgerBefore);
    const assigned = await warrantyClaims().getForOperator(claimId);
    expect(assigned?.claim.status).toBe("reassigned");
    expect(assigned?.repair?.status).toBe("assigned");
    expect(assigned?.repair?.workerId).toBe("worker-2");

    // 3. worker-2 从侧栏点「Assignments」进列表（复用登好的 worker2Page，单跑
    //    时落在 /login 才补登录）：「Repairs」小节标题恰好一个，指向这张返修
    //    单的卡片恰好一个，卡上有 Job 标题、NZ$50.00 和状态 Assigned。整场
    //    跑时列表里还有 #1593 留下的另一张返修单，所以只按地址认这一张。
    const worker2 = worker2Page!;
    await worker2.goto("/worker/me");
    if (worker2.url().includes("/login")) {
      await login(worker2, WORKER2_PHONE, "/worker/me");
    }
    await worker2
      .locator("nav[aria-label]")
      .getByRole("link", { name: "Assignments", exact: true })
      .click();
    await expect(worker2).toHaveURL(/\/worker\/assignments$/);
    await expect(
      worker2.getByRole("heading", { name: "Repairs", exact: true }),
    ).toHaveCount(1);
    const repairCard = worker2.locator(`a[href="${repairUrl}"]`);
    await expect(repairCard).toHaveCount(1);
    await expect(repairCard.getByText(jobTitle, { exact: true })).toHaveCount(1);
    await expect(repairCard.getByText("NZ$50.00", { exact: true })).toHaveCount(1);
    await expect(repairCard.getByText("Assigned", { exact: true })).toHaveCount(1);

    // 4. 点卡进返修单页：状态 Assigned、返修费 NZ$50.00；点「Submit repair」
    //    后回到同一地址，状态 Submitted、出现等发单方确认的提示，提交按钮
    //    为 0。提交不写账本（返修费等 Requester 确认才付）：账本条数仍不变。
    await repairCard.click();
    await expect(worker2).toHaveURL(new RegExp(`${repairUrl}$`));
    const detailRows = worker2.locator("dl");
    await expect(detailRows).toHaveCount(1);
    await expect(cell(detailRows, "Repair fee")).toHaveText(/^NZ\$50\.00$/);
    await expect(cell(detailRows, "Status")).toHaveText(/^Assigned$/);
    const submit = worker2.getByRole("button", {
      name: "Submit repair",
      exact: true,
    });
    await expect(submit).toHaveCount(1);
    await submit.click();
    await expect(cell(detailRows, "Status")).toHaveText(/^Submitted$/);
    await expect(
      worker2.getByText(
        "Submitted. Waiting for the requester to confirm the repair.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(submit).toHaveCount(0);
    expect(await ledgerEntryCountOf(job.id)).toBe(ledgerBefore);
    const submitted = await warrantyClaims().getForOperator(claimId);
    expect(submitted?.claim.status).toBe("reassigned");
    expect(submitted?.repair?.status).toBe("submitted");

    // 5. requester-1 打开 Job 详情（复用登好的 requesterPage）：质保区块恰好
    //    一个，只有这一条 Claim，状态「Reassigned repair submitted, waiting
    //    for your review」、说明是发起时写的；「Confirm repair is done」在
    //    这条里恰好一个。另派进行中挡住再发起（#1699）：区块里只有确认按钮，
    //    发起表单和「质保已结束」提示都不出现。
    const requester = requesterPage!;
    const detailUrl = `/requester/jobs/${job.id}`;
    await requester.goto(detailUrl);
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, detailUrl);
    }
    const warrantyHeading = requester.getByRole("heading", {
      level: 2,
      name: "Warranty",
      exact: true,
    });
    await expect(warrantyHeading).toHaveCount(1);
    const warrantyCard = warrantyHeading.locator("..");
    const claims = warrantyCard.getByRole("listitem");
    await expect(claims).toHaveCount(1);
    const claimItem = claims.nth(0);
    const submittedStatus = claimItem.getByText(
      "Reassigned repair submitted, waiting for your review",
      { exact: true },
    );
    await expect(submittedStatus).toBeVisible();
    await expect(claimItem.getByText(description, { exact: true })).toHaveCount(1);
    const confirmButton = claimItem.getByRole("button", {
      name: "Confirm repair is done",
      exact: true,
    });
    await expect(confirmButton).toHaveCount(1);
    await expect(warrantyCard.getByRole("button")).toHaveText([
      "Confirm repair is done",
    ]);
    await expect(
      warrantyCard.getByLabel("What needs fixing", { exact: true }),
    ).toHaveCount(0);
    await expect(
      warrantyCard.getByText("The warranty period has ended."),
    ).toHaveCount(0);

    // #1685：另派返修已提交（Claim 仍是 reassigned）时页面没有发起表单
    //（#1699），但接口仍要挡：直接 POST 得 409「已有 Claim」，列表仍只有
    // 这一条。库里这张单仍只有这一张 Claim。
    const blockedPost = await postRaiseWarrantyClaim(
      requester,
      detailUrl,
      "Another door is loose",
    );
    expect(blockedPost.status).toBe(409);
    expect(blockedPost.body).toContain(ALREADY_OPEN_MESSAGE);
    await expect(claims).toHaveCount(1);
    expect(await claimStatusesOf(assignment.id)).toEqual([
      [claimId, "reassigned"],
    ]);

    // zh-CN（确认前看）：状态「另派返修已提交，等你确认」，按钮「确认返修
    // 完成」恰好一个，英文按钮不出现（看完切回 en）。
    await switchLang(requester, "zh-CN", detailUrl);
    const zhHeading = requester.getByRole("heading", {
      level: 2,
      name: "质保",
      exact: true,
    });
    await expect(zhHeading).toHaveCount(1);
    const zhClaims = zhHeading.locator("..").getByRole("listitem");
    await expect(zhClaims).toHaveCount(1);
    await expect(
      zhClaims.nth(0).getByText("另派返修已提交，等你确认", { exact: true }),
    ).toBeVisible();
    await expect(
      zhClaims.nth(0).getByRole("button", { name: "确认返修完成", exact: true }),
    ).toHaveCount(1);
    await expect(confirmButton).toHaveCount(0);
    await switchLang(requester, "en", detailUrl);
    await expect(confirmButton).toHaveCount(1);

    // 6. 点之前再记一次账本条数和 Job / Assignment 的状态（确认前不变）。
    expect(await ledgerEntryCountOf(job.id)).toBe(ledgerBefore);
    const jobStatusBefore = (await repo.getJob(job.id))?.status;
    expect(jobStatusBefore).toBe("grabbed");

    // 7. 点「Confirm repair is done」：重定向回本页，这条 Claim 的状态变
    //    「Warranty Claim closed」，这条里的按钮数为 0；区块里只剩发起表单的
    //    提交按钮（仍在质保期内）。刷新后不变（已落库）。
    await confirmButton.click();
    const closedStatus = claimItem.getByText("Warranty Claim closed", {
      exact: true,
    });
    await expect(requester).toHaveURL(detailUrl);
    await expect(closedStatus).toBeVisible();
    await expect(claims).toHaveCount(1);
    await expect(claimItem.getByRole("button")).toHaveCount(0);
    await expect(warrantyCard.getByText("Reassigned repair submitted, waiting for your review")).toHaveCount(0);
    await expect(confirmButton).toHaveCount(0);
    await expect(warrantyCard.getByRole("button")).toHaveText([
      "Request a Warranty Claim",
    ]);
    await requester.reload();
    await expect(warrantyHeading).toHaveCount(1);
    await expect(claims).toHaveCount(1);
    await expect(closedStatus).toBeVisible();
    await expect(claimItem.getByRole("button")).toHaveCount(0);

    // 8. 账本：这张单恰好多了两条——返修费 GUARANTEE → PAYABLE:worker-2
    //    5000 恰好一条，RECOVERY:<原 Worker> → GUARANTEE 5000 恰好一条；
    //    没有别的分录。Claim 是 closed、返修单 completed；Job 仍是
    //    grabbed、Assignment 仍是 accepted。
    const entries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id,
    );
    expect(entries).toHaveLength(ledgerBefore + 2);
    const repairFee = entries.filter(
      (entry) => entry.to === "PAYABLE:worker-2" && entry.amount === 5000,
    );
    expect(repairFee).toHaveLength(1);
    expect(repairFee[0]?.from).toBe("GUARANTEE");
    const recovery = entries.filter(
      (entry) =>
        entry.from === `RECOVERY:${claimWorker.id}` && entry.to === "GUARANTEE",
    );
    expect(recovery).toHaveLength(1);
    expect(recovery[0]?.amount).toBe(5000);
    const closed = await warrantyClaims().getForOperator(claimId);
    expect(closed?.claim.status).toBe("closed");
    expect(closed?.repair?.status).toBe("completed");
    expect((await repo.getJob(job.id))?.status).toBe(jobStatusBefore);
    expect((await repo.getAssignment(assignment.id))?.status).toBe("accepted");

    // zh-CN：状态「返修申请已关闭」，没有确认按钮，英文状态不出现（看完
    // 切回 en，不把语言偏好漏给别的 spec）。
    await switchLang(requester, "zh-CN", detailUrl);
    await expect(zhHeading).toHaveCount(1);
    await expect(zhClaims).toHaveCount(1);
    await expect(
      zhClaims.nth(0).getByText("返修申请已关闭", { exact: true }),
    ).toBeVisible();
    await expect(
      requester.getByRole("button", { name: "确认返修完成", exact: true }),
    ).toHaveCount(0);
    await expect(requester.getByText("Warranty Claim closed")).toHaveCount(0);
    await switchLang(requester, "en", detailUrl);
    await expect(closedStatus).toBeVisible();

    // 9. 门牌地址收回（#1596，ADR 0017「返修单被指派人」）：确认后返修单
    //    completed，worker-2 重新打开返修单页——状态 Completed，城区那一行
    //    恰好一个，「Address」行、街道门牌和「Open in Maps」链接都为 0；
    //    .data 响应（就是 loader 返回值）里也没有 address / mapUrl 键和
    //    街道门牌。
    await worker2.goto(repairUrl);
    await expect(cell(detailRows, "Status")).toHaveText(/^Completed$/);
    await expect(cell(detailRows, "Suburb")).toHaveText(/^Mount Wellington$/);
    await expect(cell(detailRows, "Address")).toHaveCount(0);
    await expect(worker2.getByText("1 Smoke Test Lane")).toHaveCount(0);
    await expect(
      worker2.getByRole("link", { name: "Open in Maps" }),
    ).toHaveCount(0);
    const endedData = await worker2.request.get(`${repairUrl}.data`);
    expect(endedData.status()).toBe(200);
    const endedBody = await endedData.text();
    expect(endedBody).toContain("Mount Wellington");
    expect(endedBody).not.toContain("Smoke Test Lane");
    expect(endedBody).not.toContain('"mapUrl"');
    expect(endedBody).not.toContain('"address"');

    // #1685：返修确认完成（closed）后，同一 POST 发起成功：302 回详情页，
    // 库里多一张 open 的新 Claim（放在最后，不改上面「只有一条」的断言）。
    const raisedAfterClose = await postRaiseWarrantyClaim(
      requester,
      detailUrl,
      "Another door is loose",
    );
    expect(raisedAfterClose.status).toBe(302);
    expect(raisedAfterClose.location).toBe(detailUrl);
    const claimsAfterClose = await claimStatusesOf(assignment.id);
    expect(claimsAfterClose).toHaveLength(2);
    expect(claimsAfterClose[0]).toEqual([claimId, "closed"]);
    expect(claimsAfterClose[1]?.[1]).toBe("open");
  });

  // 质保期 Dispute 1/5（#1334，#432 拆 1/5）：发起入口的页面由后续子票
  // 接，本票只有命令层，没有可点的入口。这里沉淀浏览器回归：requester-1
  // 对一张被原 Worker 拒绝（refused）的 Claim 走真实命令层发起质保期
  // Dispute（说明 + 一张照片），warranty_disputes 恰好一条、裁决列为空；
  // Claim / Assignment 状态和这张单的账本条数都不变；同一 Claim 第二次
  // 发起被拒、不落库。页面上：财务的质保队列这一行仍是 Refused、详情页
  // Status 仍是 Refused 且「Reassign repair」照常；Requester 的 Job 详情
  // 质保区块仍是「Worker declined the repair」。
  //
  // #1979（#1335 拆 2/2）：同一张质保期 Dispute 说明照片经 /photos/:ref
  // 读回——照片只在 warranty_disputes.photo_refs 里，不被任何 Assignment
  // 或 Acceptance Dispute 引用：本单 Requester 与 Operator 200（image/jpeg），
  // 别的 Worker（worker-1、worker-2）404，未登录 302 到 /login。组织成员、
  // 别的 Requester 与「404 时存储 get 没被调用」、查库次数由
  // app/routes/photos.test.ts 覆盖。
  test("requester-1 对 refused 的 Warranty Claim 发起质保期 Dispute（命令层）：warranty_disputes 一条，Claim / Assignment 状态与账本不变，重复发起被拒；运营队列与详情、Requester Job 详情仍显示 Refused（#1334）；说明照片经 /photos/:ref 按本单可见性放行（#1979）", async ({ request }) => {
    const claimWorker = await repo.createUser({
      phone: "+64210000182",
      role: "worker",
    });
    const jobTitle = "E2E warranty dispute job";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    await submitEvidence(claimWorker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const description = "The shelf bracket has come off again";
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      description,
    );
    await refuseWarrantyClaim(claimWorker.id, claim.id);
    const ledgerBefore = await ledgerEntryCountOf(job.id);

    const dispute = await raiseE2eWarrantyDisputeWithPhoto(
      "requester-1",
      claim.id,
      "The worker refused to fix the bracket",
    );
    expect(dispute.claimId).toBe(claim.id);
    expect(dispute.photoRefs).toHaveLength(1);
    const rows = (
      await pool.query<{ claim_id: string; verdict_kind: string | null }>(
        `select claim_id, verdict_kind from warranty_disputes
          where claim_id = $1`,
        [claim.id],
      )
    ).rows;
    expect(rows).toEqual([{ claim_id: claim.id, verdict_kind: null }]);
    // 发起不改 Claim、Assignment 状态，也不动账本（三项各断言一次）。
    const claimStatus = (
      await pool.query<{ status: string }>(
        `select status from warranty_claims where id = $1`,
        [claim.id],
      )
    ).rows[0]?.status;
    expect(claimStatus).toBe("refused");
    expect((await repo.getAssignment(assignment.id))?.status).toBe("accepted");
    expect(await ledgerEntryCountOf(job.id)).toBe(ledgerBefore);
    // 同一 Claim 第二次发起被拒，不落库。
    await expect(
      raiseE2eWarrantyDisputeWithPhoto("requester-1", claim.id, "Again"),
    ).rejects.toMatchObject({ name: "WarrantyDisputeAlreadyExistsError" });
    const count = (
      await pool.query<{ n: number }>(
        `select count(*)::int as n from warranty_disputes where claim_id = $1`,
        [claim.id],
      )
    ).rows[0]?.n;
    expect(count).toBe(1);

    // 财务（operator-1）质保队列：这一行仍是 Refused；详情页 Status 仍是
    // Refused，「Reassign repair」照常。复用登好的 operatorPage；单跑时
    // 落在 /login 或页头不是 Finance 档位才补登（写法同 #1546）。
    const operator = operatorPage!;
    await operator.goto("/operator/categories");
    const financeTag = operator.getByText("Finance", { exact: true });
    if (operator.url().includes("/login") || !(await financeTag.isVisible())) {
      await login(operator, "+64210000004", "/operator/categories");
      await operator.goto("/operator/categories");
    }
    await expect(financeTag).toBeVisible();
    await operator.goto("/operator/warranty-claims");
    const row = operator.locator("table tbody tr").filter({ hasText: jobTitle });
    await expect(row).toHaveCount(1);
    await expect(row.locator("td").nth(3)).toHaveText(/^Refused$/);
    await row.locator("td").nth(0).getByRole("link", { name: jobTitle }).click();
    await expect(operator).toHaveURL(
      new RegExp(`/operator/warranty-claims/${claim.id}$`),
    );
    const claimRows = rowsOf(cardOf(operator, "Claim"));
    await expect(cell(claimRows, "Status")).toHaveText(/^Refused$/);
    await expect(cardOf(operator, "Reassign repair")).toBeVisible();

    // Requester 的 Job 详情：质保区块仍是这张 Claim，状态「Worker declined
    // the repair」，说明原文在。
    const requester = requesterPage!;
    const detailUrl = `/requester/jobs/${job.id}`;
    await requester.goto(detailUrl);
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, detailUrl);
    }
    const warrantyCard = requester
      .getByRole("heading", { level: 2, name: "Warranty", exact: true })
      .locator("..");
    const claims = warrantyCard.getByRole("listitem");
    await expect(claims).toHaveCount(1);
    await expect(
      claims.nth(0).getByText("Worker declined the repair", { exact: true }),
    ).toBeVisible();
    await expect(claims.nth(0).getByText(description)).toBeVisible();

    // #1979：质保期 Dispute 说明照片的 /photos/:ref 授权。
    const photoRef = dispute.photoRefs[0]!;
    const photoPath = `/photos/${photoRef}`;
    const ownPhoto = await requester.request.get(photoPath);
    expect(ownPhoto.status()).toBe(200);
    expect(ownPhoto.headers()["content-type"]).toBe(
      PLACEHOLDER_JPEG_PHOTO.mimeType,
    );
    expect(ownPhoto.headers()["cache-control"]).toBe("private, no-store");
    expect((await ownPhoto.body()).equals(PLACEHOLDER_JPEG_PHOTO.buffer)).toBe(
      true,
    );
    const operatorPhoto = await operator.request.get(photoPath);
    expect(operatorPhoto.status()).toBe(200);
    expect(operatorPhoto.headers()["content-type"]).toBe(
      PLACEHOLDER_JPEG_PHOTO.mimeType,
    );
    // 别的 Worker：worker-1 / worker-2 都不是这张单的 Worker（本单是
    // 专用的 claimWorker），与「不存在」同一个 404。单跑时页面没有会话，
    // 会是 302，先补登再断言。
    for (const [outsiderPage, phone] of [
      [workerPage!, "+64210000002"],
      [worker2Page!, "+64210000003"],
    ] as const) {
      const probe = await outsiderPage.request.get(photoPath, {
        maxRedirects: 0,
      });
      if (probe.status() === 302) {
        await login(outsiderPage, phone, "/worker/jobs");
      }
      const outsiderPhoto = await outsiderPage.request.get(photoPath, {
        maxRedirects: 0,
      });
      expect(outsiderPhoto.status()).toBe(404);
    }
    // 未登录（不带会话 cookie 的请求上下文）：302 到 /login，带回跳地址。
    const anonymousPhoto = await request.get(photoPath, { maxRedirects: 0 });
    expect(anonymousPhoto.status()).toBe(302);
    expect(anonymousPhoto.headers()["location"]).toBe(
      `/login?redirectTo=${encodeURIComponent(photoPath)}`,
    );
  });

  // 质保期 Dispute 3a（#2025，#1336 拆 1/3，票面 Browser check 的沉淀）+
  // 5b（#2107，裁决表单）：Operator 质保期 Dispute 证据页。造数走真实命
  // 令层（同 #1334 的用例，换一套手机号和 Job 标题）：验收 → 发起
  // Claim → 原 Worker 拒绝 → Requester 带 1 张照片发起 Dispute。普通运营
  //（新建的 general Operator，自己的 context，不动整场共用的
  // operatorPage 会话）打开 /operator/disputes/warranty/<claimId>：
  // Claim 描述、原 Worker（没有 displayName，按 #1536 口径显示 id）、
  // Claim 状态「Refused」、Dispute 说明（保留换行）、发起时间，恰好 1 张
  // <img>、src 是 /photos/<ref>；财务（operator-1，复用 operatorPage）
  // 同样看到 Claim 描述；no-such-id 是 404 页；Worker 打开页面或发 .data
  // 请求都是 403。恶意 claimId 各类别、Requester 的 403 与裁决表单的
  // 恶意金额 / 种类、跨站、intent 由
  // app/routes/operator.disputes.warranty.$claimId.test.ts 覆盖。
  test("Operator 质保期 Dispute 证据页：普通运营看到 Claim 描述、原 Worker、Refused、Dispute 说明、1 张照片与发起时间；财务同样放行；未知 claimId 404；Worker 403（#2025）；裁决区块从列表进入显示 Not ruled，表单选退款填全角数字提交报金额错误、记录不变，填 10.00 提交后显示待财务确认与 NZ$10.00 且表单不再出现（#2106、#2107）", async ({
    browser,
  }) => {
    const claimWorker = await repo.createUser({
      phone: "+64210000184",
      role: "worker",
    });
    const jobTitle = "E2E warranty dispute evidence page";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    await submitEvidence(claimWorker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const description = "The towel rail came loose again";
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      description,
    );
    await refuseWarrantyClaim(claimWorker.id, claim.id);
    const dispute = await raiseE2eWarrantyDisputeWithPhoto(
      "requester-1",
      claim.id,
      "The worker refused the repair.\nPlease check the photo.",
    );
    const evidenceUrl = `/operator/disputes/warranty/${claim.id}`;

    // 普通运营：新建一个 general Operator，在自己的 context 里登录。
    const generalPhone = "+64210000188";
    await repo.createUser({
      phone: generalPhone,
      role: "operator",
      operatorPermission: "general",
    });
    const generalContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const general = await generalContext.newPage();
      await login(general, generalPhone, evidenceUrl);
      await expect(general.getByText("General", { exact: true })).toBeVisible();
      await expect(
        general.getByRole("heading", {
          level: 1,
          name: "Warranty dispute",
          exact: true,
        }),
      ).toBeVisible();
      const claimCard = cardOf(general, "Claim");
      await expect(
        claimCard.getByRole("paragraph").filter({ hasText: description }),
      ).toHaveText(description);
      const claimRows = rowsOf(claimCard);
      await expect(cell(claimRows, "Original Worker")).toHaveText(
        claimWorker.id,
      );
      await expect(cell(claimRows, "Claim status")).toHaveText(/^Refused$/);
      const disputeCard = general
        .getByRole("heading", { level: 2, name: "Warranty dispute", exact: true })
        .locator("..");
      // 说明是用户原文，保留换行（innerText 里仍是两行）。
      const statement = disputeCard
        .getByRole("paragraph")
        .filter({ hasText: "The worker refused the repair." });
      await expect(statement).toHaveCount(1);
      expect(await statement.innerText()).toBe(
        "The worker refused the repair.\nPlease check the photo.",
      );
      const photos = disputeCard.locator("img");
      await expect(photos).toHaveCount(1);
      await expect(photos.nth(0)).toHaveAttribute(
        "src",
        `/photos/${dispute.photoRefs[0]}`,
      );
      // 照片真的读得回来（naturalWidth > 0，不是破图）。
      await expect
        .poll(() =>
          photos
            .nth(0)
            .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth),
        )
        .toBeGreaterThan(0);
      await expect(cell(rowsOf(disputeCard), "Raised")).toHaveText(/\d{4}/);

      // 裁决状态区块（#2106，票面 Browser check）：从 Dispute 列表点
      // Warranty 行进入证据页，区块恰好一个、显示「Not ruled」，待裁时没有
      // 裁决种类和金额行（否定断言前先断言区块唯一）。
      await general.goto("/operator/disputes");
      const warrantyRow = general
        .getByRole("row")
        .filter({ has: general.getByRole("link", { name: jobTitle, exact: true }) });
      await expect(warrantyRow).toHaveCount(1);
      await expect(warrantyRow.getByRole("cell").nth(0)).toHaveText("Warranty");
      await warrantyRow.getByRole("link", { name: jobTitle, exact: true }).click();
      await expect(general).toHaveURL(new RegExp(`${evidenceUrl}$`));
      const verdictSection = general.getByTestId("warranty-verdict");
      await expect(verdictSection).toHaveCount(1);
      await expect(
        general.getByRole("region", { name: "Ruling status", exact: true }),
      ).toHaveCount(1);
      const verdictRows = rowsOf(cardOf(general, "Ruling status"));
      await expect(cell(verdictRows, "Status")).toHaveText(/^Not ruled$/);
      await expect(cell(verdictRows, "Ruling")).toHaveCount(0);
      await expect(cell(verdictRows, "Refund amount")).toHaveCount(0);

      // 裁决表单（#2107）：待裁时区块后出表单，「Refund」「Reject」两个
      // 选项；金额框常驻（#2137：不开 JS 也可用，选驳回也能提交），不再
      // 是选了退款才出现。
      const verdictForm = general.getByTestId("warranty-verdict-form");
      await expect(verdictForm).toHaveCount(1);
      const refundRadio = verdictForm.getByRole("radio", { name: "Refund" });
      const rejectRadio = verdictForm.getByRole("radio", { name: "Reject" });
      await expect(refundRadio).toBeVisible();
      await expect(rejectRadio).toBeVisible();
      const amountInput = verdictForm.getByRole("textbox", {
        name: "Refund amount (NZD)",
      });
      await expect(amountInput).toBeVisible();
      await refundRadio.check();
      // 全角数字被 core 拒（parseGuaranteeAmount 只认 ASCII 数字）：金额
      // 字段下出错误提示、输入标 aria-invalid，表单还在，区块仍是
      // Not ruled（记录没写）。
      await amountInput.fill("１０");
      await verdictForm.getByRole("button", { name: "Submit ruling" }).click();
      await expect(
        verdictForm.getByText(
          "Enter a refund amount above NZ$0 and no more than the amount payable to the Worker for this job.",
        ),
      ).toBeVisible();
      await expect(amountInput).toHaveAttribute("aria-invalid", "true");
      await expect(cell(verdictRows, "Status")).toHaveText(/^Not ruled$/);

      // 填 10.00 再提交：裁决区块显示待财务确认与 NZ$10.00，表单不再出现。
      // 驳回 / 已结案与 zh-CN 文案由路由渲染用例覆盖。
      await amountInput.fill("10.00");
      await verdictForm.getByRole("button", { name: "Submit ruling" }).click();
      await expect(verdictSection).toHaveCount(1);
      await expect(cell(verdictRows, "Status")).toHaveText(
        /^Pending finance confirmation$/,
      );
      await expect(cell(verdictRows, "Ruling")).toHaveText(/^Refund$/);
      await expect(cell(verdictRows, "Refund amount")).toHaveText(
        /^NZ\$10\.00$/,
      );
      await expect(verdictForm).toHaveCount(0);

      // 提交后：页面主区域没有表单、没有按钮。
      await expect(general.locator("main form")).toHaveCount(0);
      await expect(general.getByRole("main").getByRole("button")).toHaveCount(0);

      // 未知 claimId：404 页面。
      const missing = await general.goto("/operator/disputes/warranty/no-such-id");
      expect(missing?.status()).toBe(404);
      await expect(
        general.getByRole("heading", { level: 1, name: "Page not found" }),
      ).toBeVisible();
    } finally {
      await generalContext.close();
    }

    // 财务（operator-1）：复用 operatorPage；单跑时落在 /login 或页头不是
    // Finance 档位才补登（写法同 #1334 的用例）。
    const operator = operatorPage!;
    await operator.goto("/operator/categories");
    const financeTag = operator.getByText("Finance", { exact: true });
    if (operator.url().includes("/login") || !(await financeTag.isVisible())) {
      await login(operator, "+64210000004", "/operator/categories");
      await operator.goto("/operator/categories");
    }
    await expect(financeTag).toBeVisible();
    const financeResponse = await operator.goto(evidenceUrl);
    expect(financeResponse?.status()).toBe(200);
    await expect(
      cardOf(operator, "Claim")
        .getByRole("paragraph")
        .filter({ hasText: description }),
    ).toHaveText(description);

    // Worker（worker-2）：页面与 .data 都是 403。单跑时没有会话会是 302，先补登。
    const worker = worker2Page!;
    const probe = await worker.request.get(evidenceUrl, { maxRedirects: 0 });
    if (probe.status() === 302) {
      await login(worker, "+64210000003", "/worker/jobs");
    }
    expect(
      (await worker.request.get(evidenceUrl, { maxRedirects: 0 })).status(),
    ).toBe(403);
    expect(
      (
        await worker.request.get(`${evidenceUrl}.data`, { maxRedirects: 0 })
      ).status(),
    ).toBe(403);
  });

  // 质保期 Dispute 3b（#2026，#1336 拆 2/3，票面 Browser check 的沉淀）：
  // Claim 详情页进入质保期 Dispute 证据页。造数走真实命令层（同 #2025 的
  // 用例，换一套手机号和 Job 标题）：两张验收过的 Job 各发起 Claim、原
  // Worker 拒绝，其中一张 Requester 带 1 张照片发起 Dispute。普通运营（新建
  // 的 general Operator，自己的 context）从侧栏「Warranty claims」进入队列，
  // 点开有 Dispute 的 Claim：Claim 卡片里有链接「View dispute」、href 指向
  // /operator/disputes/warranty/<claimId>；点进去地址变过去，页面上有 Claim
  // 描述和 Dispute 说明。打开没有 Dispute 的 Claim：Claim 卡片唯一、里面
  // 没有这个链接。finance 与已结案 Dispute 由
  // app/routes/operator.warranty-claims.test.ts 覆盖。
  test("普通运营从 Warranty claims 队列点开有质保期 Dispute 的 Claim：Claim 卡片有「View dispute」链接，点进证据页看到 Claim 描述与 Dispute 说明；没有 Dispute 的 Claim 没有链接（#2026）", async ({
    browser,
  }) => {
    async function refusedClaim(
      workerPhone: string,
      jobTitle: string,
      description: string,
    ) {
      const claimWorker = await repo.createUser({
        phone: workerPhone,
        role: "worker",
      });
      const job = await publishE2eJob("requester-1", jobTitle);
      const assignment = await grabAndCheckIn(claimWorker.id, job.id);
      await submitEvidence(claimWorker.id, assignment.id);
      await acceptAssignment("requester-1", assignment.id);
      const claim = await raiseWarrantyClaim(
        "requester-1",
        assignment.id,
        description,
      );
      await refuseWarrantyClaim(claimWorker.id, claim.id);
      return claim;
    }
    const disputedTitle = "E2E warranty claim links to dispute";
    const disputedDescription = "The mirror fixing came loose again";
    const disputed = await refusedClaim(
      "+64210000189",
      disputedTitle,
      disputedDescription,
    );
    await raiseE2eWarrantyDisputeWithPhoto(
      "requester-1",
      disputed.id,
      "The worker refused to fix the mirror.",
    );
    const plainDescription = "The letterbox door is stuck again";
    const plain = await refusedClaim(
      "+64210000197",
      "E2E warranty claim without dispute",
      plainDescription,
    );

    const generalPhone = "+64210000198";
    await repo.createUser({
      phone: generalPhone,
      role: "operator",
      operatorPermission: "general",
    });
    const generalContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const general = await generalContext.newPage();
      await login(general, generalPhone, "/operator/categories");
      await expect(general.getByText("General", { exact: true })).toBeVisible();

      // 侧栏「Warranty claims」→ 队列 → 点开有 Dispute 的那张。
      await general
        .getByRole("navigation", { name: "Operator main navigation" })
        .getByRole("link", { name: "Warranty claims" })
        .click();
      await expect(general).toHaveURL(/\/operator\/warranty-claims$/);
      await general
        .getByRole("link", { name: disputedTitle, exact: true })
        .click();
      await expect(general).toHaveURL(
        new RegExp(`/operator/warranty-claims/${disputed.id}$`),
      );
      const claimCard = cardOf(general, "Claim");
      await expect(claimCard).toHaveCount(1);
      const viewDispute = claimCard.getByRole("link", {
        name: "View dispute",
        exact: true,
      });
      await expect(viewDispute).toHaveAttribute(
        "href",
        `/operator/disputes/warranty/${disputed.id}`,
      );

      // 点进证据页：Claim 描述与 Dispute 说明都在。
      await viewDispute.click();
      await expect(general).toHaveURL(
        new RegExp(`/operator/disputes/warranty/${disputed.id}$`),
      );
      await expect(
        cardOf(general, "Claim")
          .getByRole("paragraph")
          .filter({ hasText: disputedDescription }),
      ).toHaveText(disputedDescription);
      await expect(
        general
          .getByRole("heading", { level: 2, name: "Warranty dispute", exact: true })
          .locator("..")
          .getByRole("paragraph")
          .filter({ hasText: "The worker refused to fix the mirror." }),
      ).toHaveCount(1);

      // 没有 Dispute 的 Claim：卡片唯一，里面没有链接。
      await general.goto(`/operator/warranty-claims/${plain.id}`);
      const plainCard = cardOf(general, "Claim");
      await expect(plainCard).toHaveCount(1);
      await expect(
        plainCard.getByRole("paragraph").filter({ hasText: plainDescription }),
      ).toHaveText(plainDescription);
      await expect(
        plainCard.getByRole("link", { name: "View dispute" }),
      ).toHaveCount(0);
    } finally {
      await generalContext.close();
    }
  });

  // 质保期 Dispute 2a（#1978，#1335 拆 1/2，票面 Browser check 的沉淀）：
  // Requester 在 Job 详情页质保区块对 refused 的 Claim 走页面发起 Dispute。
  // 造数走真实命令层（同 #1334 的用例，换一套手机号和 Job 标题）：验收 →
  // 发起 Claim → 原 Worker 拒绝。requester-1 打开详情页：质保区块这张 Claim
  // 恰好一行、状态「Worker declined the repair」，带「Raise a Dispute」表单；
  // 填说明、传 1 张照片提交后，这一行显示「Dispute submitted, waiting for
  // the Operator's decision」，表单消失；刷新后不变（已落库），
  // warranty_disputes 恰好一条、带 1 张照片，Claim 状态仍是 refused。
  test("requester-1 在 Job 详情页对 refused 的 Warranty Claim 发起质保期 Dispute（说明 + 1 张照片）：这条 Claim 显示等待 Operator 裁决，表单消失（#1978）", async () => {
    const claimWorker = await repo.createUser({
      phone: "+64210000183",
      role: "worker",
    });
    const jobTitle = "E2E warranty dispute via page";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    await submitEvidence(claimWorker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const description = "The cabinet door hinge broke again";
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      description,
    );
    await refuseWarrantyClaim(claimWorker.id, claim.id);

    const requester = requesterPage!;
    const detailUrl = `/requester/jobs/${job.id}`;
    await requester.goto(detailUrl);
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, detailUrl);
    }
    const warrantyCard = requester
      .getByRole("heading", { level: 2, name: "Warranty", exact: true })
      .locator("..");
    const claims = warrantyCard.getByRole("listitem");
    await expect(claims).toHaveCount(1);
    const claimRow = claims.nth(0);
    await expect(
      claimRow.getByText("Worker declined the repair", { exact: true }),
    ).toBeVisible();
    await expect(claimRow.getByText(description)).toBeVisible();
    const submit = claimRow.getByRole("button", { name: "Raise a Dispute" });
    await expect(submit).toHaveCount(1);

    await claimRow
      .getByLabel("Describe what went wrong (required)")
      .fill("The worker refused to fix the hinge");
    await claimRow.locator('input[name="photos"]').setInputFiles(PLACEHOLDER_PHOTO);
    await submit.click();

    const pendingText = "Dispute submitted, waiting for the Operator's decision";
    await expect(claims).toHaveCount(1);
    await expect(claimRow.getByText(pendingText, { exact: true })).toBeVisible();
    await expect(
      claimRow.getByRole("button", { name: "Raise a Dispute" }),
    ).toHaveCount(0);
    await requester.reload();
    await expect(claims).toHaveCount(1);
    await expect(claimRow.getByText(pendingText, { exact: true })).toBeVisible();
    await expect(
      claimRow.getByRole("button", { name: "Raise a Dispute" }),
    ).toHaveCount(0);

    const rows = (
      await pool.query<{ statement: string; photo_count: number }>(
        `select statement->>'text' as statement,
                jsonb_array_length(photo_refs)::int as photo_count
           from warranty_disputes where claim_id = $1`,
        [claim.id],
      )
    ).rows;
    expect(rows).toEqual([
      { statement: "The worker refused to fix the hinge", photo_count: 1 },
    ]);
    const claimStatus = (
      await pool.query<{ status: string }>(
        `select status from warranty_claims where id = $1`,
        [claim.id],
      )
    ).rows[0]?.status;
    expect(claimStatus).toBe("refused");
  });

  // #1682（#1596 后续，票面 Browser check 的沉淀）：送货类 Job 的返修单页
  // 下发送达地址。造数同 #1593（Claim id、手机号、Job 标题换一套，类目换
  // delivery；delivery 预置 0 天质保，Claim 直接插库）：财务另派 worker-2
  // 后，worker-2 打开返修单页——assigned 时「Address」行下面有恰好一行
  // 「Drop-off address」，含送达街道、城区、城市、邮编，旁边一个「Open in
  // Maps」链接，href 的 query 是同一串送达地址；.data 带 dropoffAddress /
  // dropoffMapUrl。原 Worker 打开同一地址 404、响应体不含送达街道。返修单
  // 结束（completed，直接改库：确认完成会记账，这里只验地址收回，不走
  // Requester 确认）后刷新：送达地址行、两个地图链接都不在，只剩城区，
  // .data 也没有这两个键和送达街道。
  test("送货类 Job 的返修单页：assigned 时被指派的 worker-2 看到送达地址行和对应的 Open in Maps 链接，原 Worker 404，返修单 completed 后刷新送达地址与链接都收回、只剩城区（#1682）", async ({
    browser,
  }) => {
    const claimWorkerPhone = "+64210000166";
    const claimWorker = await repo.createUser({
      phone: claimWorkerPhone,
      role: "worker",
    });
    const jobTitle = "E2E warranty repair delivery job";
    const job = await publishE2eJob("requester-1", jobTitle, "delivery");
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    const claimId = "e2e-wc-repair-dropoff";
    await pool.query(
      `insert into warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description,
          status, raised_at)
       values
         ($1, $2, $3, 'requester-1', $4, $5::jsonb, 'refused', now())`,
      [
        claimId,
        assignment.id,
        job.id,
        claimWorker.id,
        JSON.stringify({ text: "Timber arrived split", lang: "en" }),
      ],
    );

    // 财务另派 worker-2、NZ$50（写法同 #1593：复用 operatorPage，单跑或
    // 档位不对时补登）。
    const operator = operatorPage!;
    const claimDetailUrl = `/operator/warranty-claims/${claimId}`;
    await operator.goto(claimDetailUrl);
    const financeTag = operator.getByText("Finance", { exact: true });
    if (operator.url().includes("/login") || !(await financeTag.isVisible())) {
      await login(operator, "+64210000004", claimDetailUrl);
    }
    await expect(financeTag).toBeVisible();
    await operator.getByLabel("Worker id", { exact: true }).fill("worker-2");
    await operator.getByLabel("Repair fee (NZD)", { exact: true }).fill("50");
    await operator.getByRole("button", { name: "Reassign", exact: true }).click();
    await expect(
      operator.getByRole("heading", {
        name: "Reassigned repair",
        exact: true,
      }),
    ).toHaveCount(1);

    // 1. worker-2 打开返修单页（assigned）：Address 行恰好一个（主地址），
    //    「Drop-off address」行恰好一个，含送达地址整串；页面上「Open in
    //    Maps」链接两个，送达那一格里恰好一个，href 的 query 是送达地址。
    const worker2 = worker2Page!;
    const repairUrl = `/worker/warranty-repairs/${claimId}`;
    await worker2.goto(repairUrl);
    if (worker2.url().includes("/login")) {
      await login(worker2, WORKER2_PHONE, repairUrl);
    }
    const detailRows = worker2.locator("dl");
    await expect(detailRows).toHaveCount(1);
    await expect(cell(detailRows, "Status")).toHaveText(/^Assigned$/);
    const dropoffLine = "128 Ponsonby Road, Ponsonby, Auckland, 1011";
    await expect(cell(detailRows, "Address")).toHaveCount(1);
    await expect(cell(detailRows, "Address")).toContainText(
      "1 Smoke Test Lane, Mount Wellington, Auckland, 1060",
    );
    const dropoffCell = cell(detailRows, "Drop-off address");
    await expect(dropoffCell).toHaveCount(1);
    await expect(dropoffCell).toContainText(dropoffLine);
    await expect(
      worker2.getByRole("link", { name: "Open in Maps" }),
    ).toHaveCount(2);
    const dropoffMaps = dropoffCell.getByRole("link", { name: "Open in Maps" });
    await expect(dropoffMaps).toHaveCount(1);
    await expect(dropoffMaps).toHaveAttribute(
      "href",
      `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(dropoffLine)}`,
    );
    const activeData = await worker2.request.get(`${repairUrl}.data`);
    expect(activeData.status()).toBe(200);
    const activeBody = await activeData.text();
    expect(activeBody).toContain('"dropoffAddress"');
    expect(activeBody).toContain('"dropoffMapUrl"');
    expect(activeBody).toContain("128 Ponsonby Road");

    // 2. 原 Worker 打开同一地址：404，响应体不含送达街道。
    const claimWorkerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const claimWorkerPage = await claimWorkerContext.newPage();
    try {
      await login(claimWorkerPage, claimWorkerPhone, "/");
      const denied = await claimWorkerPage.goto(repairUrl);
      expect(denied?.status()).toBe(404);
      await expect(
        claimWorkerPage.getByRole("heading", { name: "Page not found" }),
      ).toBeVisible();
      expect(await denied?.text()).not.toContain("128 Ponsonby Road");
    } finally {
      await claimWorkerContext.close();
    }

    // 3. 返修单 completed（Claim closed）后刷新：状态 Completed、城区那一行
    //    恰好一个（先确认页面渲染了），送达地址行、主地址行、地图链接、
    //    送达街道都为 0；.data 也没有 dropoffAddress / dropoffMapUrl 键。
    await pool.query(
      `update warranty_repairs set status = 'completed', completed_at = now()
         where claim_id = $1 and status in ('assigned', 'submitted')`,
      [claimId],
    );
    await pool.query(
      `update warranty_claims set status = 'closed', closed_at = now()
         where id = $1`,
      [claimId],
    );
    await worker2.reload();
    await expect(cell(detailRows, "Status")).toHaveText(/^Completed$/);
    await expect(cell(detailRows, "Suburb")).toHaveText(/^Mount Wellington$/);
    await expect(cell(detailRows, "Drop-off address")).toHaveCount(0);
    await expect(cell(detailRows, "Address")).toHaveCount(0);
    await expect(worker2.getByText("128 Ponsonby Road")).toHaveCount(0);
    await expect(
      worker2.getByRole("link", { name: "Open in Maps" }),
    ).toHaveCount(0);
    const endedData = await worker2.request.get(`${repairUrl}.data`);
    expect(endedData.status()).toBe(200);
    const endedBody = await endedData.text();
    expect(endedBody).toContain("Mount Wellington");
    expect(endedBody).not.toContain("128 Ponsonby Road");
    expect(endedBody).not.toContain('"dropoffAddress"');
    expect(endedBody).not.toContain('"dropoffMapUrl"');
  });

  // #1614（票面 Browser check 的沉淀）：Requester 一侧的打回记录。Requester
  // 从「我的工单」列表点标题进详情页（不手输地址），在验收区走 UI 表单
  // 打回（写法照 #768 用例；不用 rejectOnce——它的理由是固定的，分不出
  // 两次打回）：提交后 302 回本页，「打回记录」列出这一次的原因和照片；
  // 重交后再走一次 UI 表单（按钮换成「Open a Dispute」，#990）直接进
  // Dispute，「打回记录」按先后列出两次、各自的原因和照片都在。桌面
  // en / zh-CN 与 390 宽各截一张浏览器验收图。
  // 放在最后：本票新增一张没结的单（disputed 仍占收入页锁定中），排在
  // #686 收入页用例（写死锁定金额）之后才不改坏它（同 #1177）。Category
  // 用 delivery：#384 用例已把 worker-1 的可见 Category 改成只剩 delivery。
  test("打回的 Requester 侧：从「我的工单」点进详情，「打回记录」按序列出两次打回的原因与照片，桌面 en / zh-CN 与 390 宽截图（#1614）", async () => {
    // 标题里不要带「rejection history」：按可访问名找「打回记录」标题时，
    // h1 里的 Job 标题会被子串命中。
    const title = "E2E requester rejections job";
    const job = await publishE2eJob("requester-1", title, "delivery");
    // 整套跑到这里 worker-1 名下进行中的单已到 newcomer 并发上限：只在
    // 抢单期间临时调高，造完按快照恢复（写法同 #1570 用例）。
    const tierRulesBefore = await repo.listTierRules();
    await repo.saveTierRules(
      tierRulesBefore.map((rule) =>
        rule.tier === "newcomer"
          ? { ...rule, maxConcurrentAssignments: 100 }
          : rule,
      ),
    );
    let assignment: Awaited<ReturnType<typeof grabAndCheckIn>>;
    try {
      assignment = await grabAndCheckIn("worker-1", job.id);
      await submitEvidence("worker-1", assignment.id);
    } finally {
      await repo.saveTierRules(tierRulesBefore);
    }
    const detailUrl = `/requester/jobs/${job.id}`;
    // 两次打回的理由（票面 Browser check）：用户内容保存原文；e2e 的翻译
    // 上游是回 503 的桩（#1359），两种界面语言下都只显示原文。
    const reasons = ["门没装好", "还是没装好"] as const;

    const requester = requesterPage!;
    // 单跑（--grep 过滤）时落在 /login 才补登录（写法同 #1595 用例）。
    await requester.goto("/requester/jobs");
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, "/requester/jobs");
    }
    // 入口：「我的工单」PC 表格里这张单的标题链接恰好一个（手机卡片列表
    // 在桌面视口收起来，所以限定在 table 里），点它进详情页。
    const detailLink = requester
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: title })
      .locator(`a[href="${detailUrl}"]`);
    await expect(detailLink).toHaveCount(1);
    await detailLink.click();
    await expect(requester).toHaveURL(new RegExp(`${detailUrl}$`));

    const h1 = requester.getByRole("heading", { level: 1 });
    await expect(
      h1.getByText("Evidence submitted", { exact: true }),
    ).toBeVisible();
    // 没打回过：整块「打回记录」不渲染（先断言页面主体 h1 的徽章可见，
    // 这里的否定断言才不会空过，#1101）。exact + level 2：只认记录卡的
    // 标题，不被 h1 里的 Job 标题子串命中。
    await expect(
      requester.getByRole("heading", {
        level: 2,
        name: "Rejection history",
        exact: true,
      }),
    ).toHaveCount(0);

    /**
     * 断言「打回记录」卡片：标题恰好一个，卡片是标题的父节点；按先后
     * 列出 expected 每一条——时间标签、原因原文、一张打回照片（src 是
     * /photos/<ref>，并且真的解码出来）。卡片里的 img 恰好与打回次数
     * 相同：只有打回照片，不带打回时完工照片的快照（evidencePhotoRefs）。
     */
    const expectHistory = async (
      labels: { title: string; alt: string; time: RegExp },
      expected: readonly string[],
    ) => {
      const heading = requester.getByRole("heading", {
        level: 2,
        name: labels.title,
        exact: true,
      });
      await expect(heading).toHaveCount(1);
      const card = heading.locator("..");
      const items = card.getByRole("listitem");
      await expect(items).toHaveCount(expected.length);
      const srcs: string[] = [];
      for (const [index, reason] of expected.entries()) {
        const item = items.nth(index);
        await expect(
          item.getByRole("heading", { level: 3 }),
        ).toHaveText(labels.time);
        await expect(item.getByText(reason, { exact: true })).toHaveCount(1);
        const photo = item.locator(`img[alt='${labels.alt}']`);
        await expect(photo).toHaveCount(1);
        srcs.push((await photo.getAttribute("src")) ?? "");
        await expect
          .poll(() =>
            photo.evaluate((el) => (el as HTMLImageElement).naturalWidth),
          )
          .toBeGreaterThan(0);
      }
      await expect(card.locator("img")).toHaveCount(expected.length);
      for (const src of srcs) {
        expect(src).toMatch(/^\/photos\/[^/]+$/);
      }
      // 每次打回各附一张照片：地址互不相同。
      expect(new Set(srcs).size).toBe(expected.length);
    };
    const en = {
      title: "Rejection history",
      alt: "Rejection photo",
      time: /^Rejected on \d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    };
    const zhCN = {
      title: "打回记录",
      alt: "打回照片",
      time: /^打回时间：\d{4}年\d{1,2}月\d{1,2}日 \d{1,2}:\d{2}$/,
    };

    // 第一次打回（UI 表单）：填理由、附一张照片、点打回按钮；提交后 302
    // 回本页重读 loader，先等表单消失再断徽章和「打回记录」（徽章是
    // 「Sent back」，#1259）。
    const reasonInput = requester.getByLabel("Reason for the rejection");
    const photoInput = requester.locator('input[name="photos"]');
    const rejectButton = requester.getByRole("button", {
      name: "Reject and request rework",
    });
    await expect(rejectButton).toBeVisible();
    await reasonInput.fill(reasons[0]);
    await photoInput.setInputFiles([PLACEHOLDER_JPEG_PHOTO]);
    await rejectButton.click();
    await expect(rejectButton).toHaveCount(0);
    await expect(h1.getByText("Sent back", { exact: true })).toBeVisible();
    // 打回一次：一条记录，原因和照片是这一次的。
    await expectHistory(en, reasons.slice(0, 1));

    // 重交（夹具）后刷新详情页：验收区回来，打回按钮换成「Open a
    // Dispute」（#990）；再走一次 UI 表单，提交后直接进 Dispute。
    await submitEvidence("worker-1", assignment.id);
    await requester.reload();
    const disputeButton = requester.getByRole("button", {
      name: "Open a Dispute",
    });
    await expect(disputeButton).toBeVisible();
    await reasonInput.fill(reasons[1]);
    await photoInput.setInputFiles([PLACEHOLDER_JPEG_PHOTO]);
    await disputeButton.click();
    await expect(disputeButton).toHaveCount(0);
    await expect(h1.getByText("In dispute", { exact: true })).toBeVisible();
    // 打回两次（disputed）：按先后列出两条，各自的原因和照片都在。
    await expectHistory(en, reasons);
    await fullPageScreenshot(
      requester,
      "test-results/requester-1614-rejections-desktop-en.png",
    );

    // zh-CN：标题「打回记录」、时间标签、原因原文（上游 503 只显示原文）
    // 与「打回照片」；断言完截一张。
    await switchLang(requester, "zh-CN", detailUrl);
    await expectHistory(zhCN, reasons);
    await fullPageScreenshot(
      requester,
      "test-results/requester-1614-rejections-desktop-zh-CN.png",
    );

    // 390 宽截图（MASTER.md 第 10 节：Requester 另加手机 390）：先拍
    // zh-CN，切回 en 再拍一张；截完恢复视口和语言，不漏给别的 spec。
    const originalViewport = requester.viewportSize();
    if (!originalViewport) {
      throw new Error("requesterPage 需要固定视口：viewportSize() 为空");
    }
    await requester.setViewportSize({ width: 390, height: 844 });
    try {
      await fullPageScreenshot(
        requester,
        "test-results/requester-1614-rejections-390-zh-CN.png",
      );
      await switchLang(requester, "en", detailUrl);
      await expectHistory(en, reasons);
      await fullPageScreenshot(
        requester,
        "test-results/requester-1614-rejections-390-en.png",
      );
    } finally {
      await requester.setViewportSize(originalViewport);
    }
  });

  // 定位核对（#1901，票面 Browser check）：Requester 从「我的工单」进一张
  // Worker 已提交完工、Check-in 与完工都带定位的单，验收两栏下各显示一行
  // 「约 X km」估算（publishE2eJob 没有精确坐标），没有 Location Mismatch
  // 标记；切中文显示「约 X 公里」、页面不出现英文 Location Mismatch；375
  // 宽时距离行不溢出卡片。用 delivery 单顺带覆盖两个对比点：Check-in
  // （取货）对比取货地址 Mount Wellington，完工对比送达地址 Ponsonby。
  // 放在 #1614 之后：理由同它（多一张没结的单，别改坏前面写死数量的断言）。
  test("Requester 验收区：Check-in 与完工两栏各显示按城区估算的距离，无定位偏离标记，en / zh-CN 与 375 宽（#1901）", async () => {
    const title = "E2E requester location check job";
    const job = await publishE2eJob("requester-1", title, "delivery");
    const pickupCenter = lookupSuburb("Mount Wellington", "Auckland");
    const dropoffCenter = lookupSuburb("Ponsonby", "Auckland");
    if (!pickupCenter || !dropoffCenter) {
      throw new Error("nz-suburbs 表里查不到 Mount Wellington / Ponsonby");
    }
    // Check-in 定在市中心（离取货 suburb 几公里），完工定在送达 suburb
    // 中心点上（估算 <1 km）。期望的公里数按同一口径（suburb 中心点 +
    // haversine + 整公里取整）现算，坐标不写死成距离。
    const checkInLocation: GeoFix = {
      lat: -36.8485,
      lng: 174.7633,
      accuracyM: 10,
      capturedAt: new Date(),
    };
    const completionLocation: GeoFix = {
      lat: dropoffCenter.lat,
      lng: dropoffCenter.lng,
      accuracyM: 12,
      capturedAt: new Date(),
    };
    const checkInKm = roundDistanceKm(haversineKm(checkInLocation, pickupCenter));
    const completionKm = roundDistanceKm(
      haversineKm(completionLocation, dropoffCenter),
    );
    expect(checkInKm).not.toBe("<1");
    expect(completionKm).toBe("<1");

    // 另建一个 Worker 抢单（号码 88 没有别的用例占用）：用 worker-1 会多占
    // 它一个在岗名额，后面 #1403 用例按「恰好顶满上限」放宽 1 个名额会撞
    // concurrencyLimit。新 Worker 名下没有别的单，不碰 tier_rules。
    const locationWorker = await repo.createUser({
      phone: "+64210000088",
      role: "worker",
    });
    const assignment = await grab(locationWorker.id, job.id);
    await checkIn(locationWorker.id, assignment.id, checkInLocation);
    await submitEvidence(
      locationWorker.id,
      assignment.id,
      undefined,
      completionLocation,
    );

    const detailUrl = `/requester/jobs/${job.id}`;
    const requester = requesterPage!;
    await requester.goto("/requester/jobs");
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, "/requester/jobs");
    }
    const detailLink = requester
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: title })
      .locator(`a[href="${detailUrl}"]`);
    await expect(detailLink).toHaveCount(1);
    await detailLink.click();
    await expect(requester).toHaveURL(new RegExp(`${detailUrl}$`));
    await expect(
      requester
        .getByRole("heading", { level: 1 })
        .getByText("Evidence submitted", { exact: true }),
    ).toBeVisible();

    const sectionOf = (name: string) =>
      requester.getByRole("region", { name, exact: true });
    const expectRows = async (labels: {
      before: string;
      after: string;
      estimate: (km: string) => string;
      mismatch: string;
    }) => {
      const before = sectionOf(labels.before);
      const after = sectionOf(labels.after);
      await expect(before).toHaveCount(1);
      await expect(after).toHaveCount(1);
      const beforeRow = before.getByText(labels.estimate(String(checkInKm)), {
        exact: true,
      });
      const afterRow = after.getByText(labels.estimate(String(completionKm)), {
        exact: true,
      });
      await expect(beforeRow).toHaveCount(1);
      await expect(afterRow).toHaveCount(1);
      await expect(beforeRow).toBeVisible();
      await expect(afterRow).toBeVisible();
      // 行可见后再断言没有标记，否定断言才不会空过（#1101）。
      await expect(requester.getByText(labels.mismatch)).toHaveCount(0);
      return { beforeRow, afterRow };
    };

    const en = {
      before: "Before start",
      after: "After completion",
      estimate: (km: string) => `about ${km} km (estimated by suburb)`,
      mismatch: "Location Mismatch",
    };
    const zhCN = {
      before: "开工前",
      after: "完工后",
      estimate: (km: string) => `约 ${km} 公里（按城区估算）`,
      mismatch: "定位偏离",
    };
    await expectRows(en);
    await fullPageScreenshot(
      requester,
      "test-results/requester-1901-location-check-desktop-en.png",
    );

    await switchLang(requester, "zh-CN", detailUrl);
    const zhRows = await expectRows(zhCN);
    // zh-CN 页面不出现英文 Location Mismatch（GLOSSARY 译名「定位偏离」）。
    await expect(requester.locator("body")).not.toContainText(
      "Location Mismatch",
    );

    const originalViewport = requester.viewportSize();
    if (!originalViewport) {
      throw new Error("requesterPage 需要固定视口：viewportSize() 为空");
    }
    await requester.setViewportSize({ width: 375, height: 812 });
    try {
      for (const row of [zhRows.beforeRow, zhRows.afterRow]) {
        await expect(row).toBeVisible();
        // 距离行一行排下、不超出所在卡片，页面没有横向滚动。
        const fits = await row.evaluate((el) => {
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
      }
      expect(
        await requester.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      await fullPageScreenshot(
        requester,
        "test-results/requester-1901-location-check-375-zh-CN.png",
      );
    } finally {
      await requester.setViewportSize(originalViewport);
      await switchLang(requester, "en", detailUrl);
    }
  });

  // 提交前定位核对（#1903，ADR 0017 只提示不拦截）：Worker 在签到 / 完工
  // 提交前浏览器拿定位，与 loader 下发的对比点算距离——精确坐标且超过
  // 500 米（Location Mismatch）先弹确认框，确认照常提交、取消不提交；
  // 500 米以内、没有定位都不弹。对比点：施工单两相都是 Job 地址，送货单
  // 取货用取货地址、完工用送达地址。三个用例都放 #1901 之后（同它：
  // 别改坏前面写死数量的断言），各自独立新工单，收尾都把在途单数还原：
  // 施工单两个直接取消；送货单完工后单子停在 evidenceSubmitted，Core
  // 不允许 Requester 直接取消，改走正常验收（accepted 不在 grab-limits
  // 的进行中口径里，在途数还原）——worker-1 的在途单数一变，#1403 用例
  // 按「恰好顶满」抬高并发档位再抢就会撞 concurrencyLimit。Grab 都走
  // grabWithExtraTierSlot（链末在途单恰好
  // 顶满档位上限，写法同 #1403）并在挪窗之前（publishE2eJob 按序号错
  // 开窗口，Grab 时不与在途单的「已挪近」窗口重叠；先挪窗再 Grab 会撞
  // timeWindowOverlap），签到前再挪窗开放按钮（#1619）。伪造定位用
  // addInitScript 换 Navigator.prototype.geolocation（真实 API 总是异
  // 步回调，同步回调里 requestSubmit 会被忽略，写法同 #320/#1851），
  // 不用 Playwright 的 geolocation 选项。
  type E2eFix = { latitude: number; longitude: number; accuracy: number };
  const stubGeolocation = (
    page: Page,
    coordsByCall: Record<number, E2eFix | undefined>,
  ) =>
    page.addInitScript(
      ({ coordsByCall }) => {
        let calls = 0;
        Object.defineProperty(Navigator.prototype, "geolocation", {
          configurable: true,
          get: () => ({
            getCurrentPosition(
              success: PositionCallback,
              error?: PositionErrorCallback | null,
            ) {
              calls += 1;
              const fix = coordsByCall[calls];
              setTimeout(() => {
                // 用例只声明了的次数；多出来的调用按定位失败处理，
                // 走「未提供定位」的既有路径。
                if (fix === undefined) {
                  error?.({
                    code: 1,
                    message: "denied",
                  } as GeolocationPositionError);
                } else {
                  success({
                    coords: fix,
                    timestamp: Date.now(),
                  } as GeolocationPosition);
                }
              }, 0);
            },
          }),
        });
      },
      { coordsByCall },
    );

  // 断言 Worker Assignment 详情页 h1 里的状态徽章（写法同 expectJobStatus，
  // 徽章没有 role / testid，限定在 h1 内并用 exact 避免和标题子串互相命中）。
  const statusBadge = (page: Page, label: string) =>
    expect(
      page
        .getByRole("heading", { level: 1 })
        .getByText(label, { exact: true }),
    ).toBeVisible();

  // Grab 前临时放宽 worker 档位的并发名额（写法同 #1403 用例）：链末
  // worker-1 的在途单恰好顶满档位上限（#482），直接抢撞
  // concurrencyLimit。按当时档位放宽 1 个名额再抢，结束（含抢失败）按
  // 读到的原值写回（run.ts 清场本来也会按起场快照恢复 tier_rules）。
  const grabWithExtraTierSlot = async (workerId: string, jobId: string) => {
    const tier = await tierForWorker(repo, workerId, new Date());
    const currentMax = tier.rule?.maxConcurrentAssignments;
    if (currentMax === undefined) {
      throw new Error("读不到 worker 档位的并发上限");
    }
    await pool.query(
      "update tier_rules set max_concurrent_assignments = $1 where tier = $2",
      [currentMax + 1, tier.tier],
    );
    try {
      return await grab(workerId, jobId);
    } finally {
      await pool.query(
        "update tier_rules set max_concurrent_assignments = $1 where tier = $2",
        [currentMax, tier.tier],
      );
    }
  };

  test("施工单签到定位偏离超过 500 米：先弹确认框，确认后照常提交成功（#1903）", async () => {
    // 取货坐标与伪造定位差约 1 km（向南 0.009° 纬度）；期望米数按同一
    // 口径（haversine + 取整）现算，不写死距离值。
    const jobCoords = { lat: -36.8985, lng: 174.9033 };
    const fix: E2eFix = {
      latitude: -36.8895,
      longitude: 174.9033,
      accuracy: 10,
    };
    const expectedMeters = Math.round(
      haversineKm(jobCoords, { lat: fix.latitude, lng: fix.longitude }) * 1000,
    );
    const page = await workerPage!.context().newPage();
    try {
      await stubGeolocation(page, { 1: fix });
      const job = await publishE2eJob(
        "requester-1",
        "E2E mismatch check-in job",
        "general-repair",
        undefined,
        undefined,
        undefined,
        { addressLat: jobCoords.lat, addressLng: jobCoords.lng },
      );
      // 先 Grab（窗口还错开着，不撞在途单重叠），再把时间窗挪近开放
      // 签到按钮（#1619；挪窗要在 Grab 之后，写法同 #1403）。
      const assignment = await grabWithExtraTierSlot("worker-1", job.id);
      await moveJobStartToSoon(job.id);
      await page.goto(`/worker/assignments/${assignment.id}`);

      // 动文件控件前等 hydrate 翻面（写法同 #1851 用例）。开工前照片要
      // 够 Category 的最少张数（general-repair 是 2，#408），只选 1 张
      // 会被 Core 按 tooFewPhotos 整单拒 400。
      await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
      await page.locator('input[name="photo"]').setInputFiles([
        PLACEHOLDER_JPEG_PHOTO,
        { ...PLACEHOLDER_JPEG_PHOTO, name: "placeholder-2.jpg" },
      ]);
      await page.getByRole("button", { name: "Check in", exact: true }).click();

      // 确认框出现（getByRole("dialog")），正文带取整米数，不出现坐标。
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(
        dialog.getByText(
          `Your location is about ${expectedMeters} m from the Job address. Are you on site?`,
          { exact: true },
        ),
      ).toBeVisible();
      await expect(dialog.getByText("Location Mismatch")).toBeVisible();
      await expect(dialog).not.toContainText(String(fix.longitude));

      // 确认后照常提交：签到表单消失，徽章变 Checked in。
      await dialog.getByRole("button", { name: "Yes, I'm on site" }).click();
      await expect(
        page.getByRole("button", { name: "Check in", exact: true }),
      ).toHaveCount(0);
      await statusBadge(page, "Checked in");
      await cancelE2eJob("requester-1", job.id);
    } finally {
      await page.close();
    }
  });

  test("施工单签到定位偏离：点取消不提交，状态不变、按钮恢复可点（#1903）", async () => {
    const jobCoords = { lat: -36.8985, lng: 174.9033 };
    const fix: E2eFix = {
      latitude: -36.8895,
      longitude: 174.9033,
      accuracy: 10,
    };
    const page = await workerPage!.context().newPage();
    try {
      await stubGeolocation(page, { 1: fix });
      const job = await publishE2eJob(
        "requester-1",
        "E2E mismatch cancel job",
        "general-repair",
        undefined,
        undefined,
        undefined,
        { addressLat: jobCoords.lat, addressLng: jobCoords.lng },
      );
      // 同上：先 Grab 再挪窗（#1619 开放签到按钮）。
      const assignment = await grabWithExtraTierSlot("worker-1", job.id);
      await moveJobStartToSoon(job.id);
      await page.goto(`/worker/assignments/${assignment.id}`);

      await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
      await page.locator('input[name="photo"]').setInputFiles([
        PLACEHOLDER_JPEG_PHOTO,
        { ...PLACEHOLDER_JPEG_PHOTO, name: "placeholder-2.jpg" },
      ]);
      await page.getByRole("button", { name: "Check in", exact: true }).click();

      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Cancel" }).click();

      // 取消后弹框关闭（关闭的 dialog 没有 dialog role）、按钮回可用、
      // 文案回「Check in」（采集中状态已复位），状态仍是 Grabbed——
      // 这次提交没有发出。
      await expect(page.getByRole("dialog")).toHaveCount(0);
      const checkIn = page.getByRole("button", { name: "Check in", exact: true });
      await expect(checkIn).toBeEnabled();
      await expect(checkIn).toHaveText("Check in");
      await statusBadge(page, "Grabbed");
      await cancelE2eJob("requester-1", job.id);
    } finally {
      await page.close();
    }
  });

  test("送货单：取货定位不偏离直接提交；完工偏离先弹确认框，中文文案确认后提交成功（#1903）", async () => {
    // 取货坐标（Mount Wellington 附近）与送达坐标（Ponsonby 附近）：
    // 取货伪造定位离取货点约 55 米（< 500 米，不弹框），完工伪造定位
    // 离送达点 13 公里以上（弹框）。期望米数按同一口径现算。
    const pickupCoords = { lat: -36.8985, lng: 174.9033 };
    const dropoffCoords = { lat: -36.8572, lng: 174.7628 };
    const nearPickupFix: E2eFix = {
      latitude: -36.898,
      longitude: 174.9033,
      accuracy: 10,
    };
    const farFromDropoffFix: E2eFix = {
      latitude: pickupCoords.lat,
      longitude: pickupCoords.lng,
      accuracy: 10,
    };
    const expectedMeters = Math.round(
      haversineKm(dropoffCoords, {
        lat: farFromDropoffFix.latitude,
        lng: farFromDropoffFix.longitude,
      }) * 1000,
    );
    const page = await workerPage!.context().newPage();
    try {
      // 本用例顺带覆盖中文文案：切 zh-CN 写进 users.lang，收尾切回 en
      //（worker-1 的语言会影响后面的用例）。switchLang 在当前文档上造
      // 表单 POST /lang，新开的空白页没有 base URL 发不出去，先 goto
      // 一处本站地址再切。
      await page.goto("/worker/jobs");
      await switchLang(page, "zh-CN", "/worker/jobs");
      // switchLang 会在 /lang 的 302 中间文档上就返回（round 4 的 trace
      // 实证：framenavigated / load 都在中间文档上触发，真正的 /worker/
      // jobs 文档还在 SSR），紧跟着的 goto 会被它打断（"interrupted by
      // another navigation"）。用中文标题等真正落地的新文档再继续——顺带
      // 证明语言确实切过去了。
      await expect(page).toHaveTitle(/抢单/, { timeout: 60_000 });
      await stubGeolocation(page, { 1: nearPickupFix, 2: farFromDropoffFix });
      const job = await publishE2eJob(
        "requester-1",
        "E2E delivery mismatch job",
        "delivery",
        undefined,
        undefined,
        undefined,
        {
          addressLat: pickupCoords.lat,
          addressLng: pickupCoords.lng,
          dropoffLat: dropoffCoords.lat,
          dropoffLng: dropoffCoords.lng,
        },
      );
      // 同上：先 Grab 再挪窗（#1619 开放取货按钮）。
      const assignment = await grabWithExtraTierSlot("worker-1", job.id);
      await moveJobStartToSoon(job.id);
      await page.goto(`/worker/assignments/${assignment.id}`);

      // 取货（送货单的 Check-in）：定位在取货点附近，不弹确认框直接
      // 提交成功。
      await expect(page.getByText("拍照", { exact: true })).toBeVisible();
      await page
        .locator('input[name="photo"]')
        .setInputFiles(PLACEHOLDER_JPEG_PHOTO);
      await page.getByRole("button", { name: "取货", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "取货", exact: true }),
      ).toHaveCount(0);
      await statusBadge(page, "已取货");
      await expect(page.getByRole("dialog")).toHaveCount(0);

      // 完工：伪造定位离送达点超过 500 米——先弹确认框（中文文案，
      // 标记按译名表「定位偏离」），确认后提交成功。
      await expect(
        page.getByRole("button", { name: "提交完工凭证", exact: true }),
      ).toBeVisible();
      await page
        .locator('input[name="photos"]')
        .setInputFiles([PLACEHOLDER_PHOTO, PLACEHOLDER_PHOTO]);
      await page.locator('textarea[name="note"]').fill("从取货点直接送达。");
      await page.getByRole("button", { name: "提交完工凭证", exact: true }).click();

      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText("定位偏离", { exact: true })).toBeVisible();
      await expect(
        dialog.getByText(`你的定位离工单地址约 ${expectedMeters} 米，确认在现场吗？`, {
          exact: true,
        }),
      ).toBeVisible();
      await dialog.getByRole("button", { name: "确认在现场" }).click();

      await expect(
        page.getByRole("button", { name: "提交完工凭证", exact: true }),
      ).toHaveCount(0);
      await statusBadge(page, "已提交完工凭证");
      // 收尾走正常验收（evidenceSubmitted → accepted）：在途口径
      // （grab-limits 的 IN_PROGRESS_STATUSES）里 accepted 不算进行中，
      // worker-1 的在途单数回到原值，#1403 用例按「恰好顶满」抬高并发
      // 档位再抢才不撞 concurrencyLimit。打回（rejected）也不行——
      // Rework 打回后仍算进行中，而且 cancelJob 只收 grabbed /
      // checkedIn 的单，两条路都收不了这张单的并发名额。
      await acceptAssignment("requester-1", assignment.id);
    } finally {
      await switchLang(page, "en", "/worker/jobs");
      await page.close();
    }
  });

  // 签到定位 10 秒超时（#1403）：getCurrentPosition 换成什么都不做的
  // stub（success / error 都不回调，模拟权限框一直没人理——真实 API 的
  // timeout 在权限框开着时不开始计时），页面不能永远停在「正在获取
  // 定位」，10 秒兜底到点后按「未提供定位」提交一次、提交成功。独立
  // 新工单（自己的单，不动主链路的 assignmentId）。用 worker-1 抢：
  // worker-2 到这一步已因三次 Abandonment 被可靠性暂停（#898）。
  test("签到定位权限框被忽略时 10 秒后按未提供定位提交（#1403）", async () => {
    const page = await workerPage!.context().newPage();
    // 链末 worker-1 的进行中单恰好顶满档位并发上限（前面步骤留下的
    // checkedIn / evidenceSubmitted 单收尾时还在进行中状态），直接抢会
    // 撞 concurrencyLimit（#482）。按 worker-1 当时的档位放宽 1 个名额
    // 再抢，finally 里按读到的原值写回（run.ts 清场本来也会按起场快照
    // 恢复 tier_rules，这里写回让测试自己不留痕迹）。
    let restoredTier: string | undefined;
    let restoredMax: number | undefined;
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
        Object.defineProperty(Navigator.prototype, "geolocation", {
          configurable: true,
          get: () => ({
            getCurrentPosition(
              _success: PositionCallback,
              _error?: PositionErrorCallback | null,
            ) {},
          }),
        });
      });

      const timeoutJob = await publishE2eJob(
        "requester-1",
        "E2E check-in location timeout job",
      );
      const tier = await tierForWorker(repo, "worker-1", new Date());
      const currentMax = tier.rule?.maxConcurrentAssignments;
      if (currentMax === undefined) {
        throw new Error("读不到 worker-1 档位的并发上限");
      }
      await pool.query(
        "update tier_rules set max_concurrent_assignments = $1 where tier = $2",
        [currentMax + 1, tier.tier],
      );
      restoredTier = tier.tier;
      restoredMax = currentMax;
      const timeoutAssignment = await grab("worker-1", timeoutJob.id);
      // 不挪开始时间的话签到按钮置灰（#1619）：先把 Time Window 挪近，
      // 刷新后按钮可用，再选照片、点签到。
      await moveJobStartToSoon(timeoutJob.id);
      await page.goto(`/worker/assignments/${timeoutAssignment.id}`);
      const submittedLats = () =>
        page.evaluate(
          () =>
            (window as unknown as { __locationLats: (string | null)[] })
              .__locationLats,
        );

      // 开工前照片要够 Category 的最少张数（general-repair 是 2，#408）：
      // 只选 1 张签到会被 Core 按 tooFewPhotos 整单拒 400。选照片要在
      // hydrate 翻面之后：本用例的页面是 newPage 新开的，SSR 首帧渲染的
      // 还是翻面前的原生 input，按钮可点不代表翻面完成——文件若设在翻面
      // 前的原生 input 上，翻面重建后已选文件整个丢掉，10 秒兜底提交就
      // 成了空照片（服务端按 photo required 拒 400）。「Take photo」文案
      // 只有翻面后的控件才有（写法同 #411 用例）。
      await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
      await page
        .getByLabel("Photo before starting")
        .setInputFiles([
          PLACEHOLDER_JPEG_PHOTO,
          { ...PLACEHOLDER_JPEG_PHOTO, name: "placeholder-2.jpg" },
        ]);
      await expect(page.getByText("Photos taken: 2 photos")).toBeVisible();
      const checkInButton = page.getByRole("button", {
        name: "Check in",
        exact: true,
      });
      await expect(checkInButton).toHaveCount(1);
      await expect(checkInButton).toBeEnabled();
      await checkInButton.click();
      // 按钮立刻进入「正在获取定位」并禁用（防双击），不会直接提交。
      const gettingLocation = page.getByRole("button", {
        name: "Getting location…",
      });
      await expect(gettingLocation).toHaveCount(1);
      await expect(gettingLocation).toBeDisabled();
      // stub 永不回调：10 秒兜底到点后按未提供定位提交，只有一次、不带
      // 坐标（poll 的 timeout 要盖过 10 秒兜底）。
      await expect.poll(submittedLats, { timeout: 15_000 }).toEqual([""]);
      // 提交成功：签到表单被完工表单替换，「正在获取定位」消失，
      // Timeline 推进到「提交完工凭证」。
      await expect(gettingLocation).toHaveCount(0);
      await expect(checkInButton).toHaveCount(0);
      const items = page.locator("ol li");
      await expect(items.nth(2)).toHaveAttribute("aria-current", "step");
      expect(await submittedLats()).toEqual([""]);
    } finally {
      if (restoredTier !== undefined && restoredMax !== undefined) {
        await pool.query(
          "update tier_rules set max_concurrent_assignments = $1 where tier = $2",
          [restoredMax, restoredTier],
        );
      }
      await page.close();
    }
  });

  // 场景验收（#1620，#1541 拆 6/6）：Worker 从「我的工单」列表点进刚抢
  // 的 Assignment 详情（#1619 的置灰用例是直接 goto），开始时间在约 2 小
  // 时后时签到按钮置灰并提示可签到时刻（交中英文与 390 手机截图）；挪到
  // 30 分钟后按钮可用、提示消失；上传 Before Photo 签到后徽章显示
  // Checked in。放整场最后并现建第三个 Worker：这张单签到成功后停在
  // checkedIn，永久占一个按 Tier 的并发名额（app/core/grab-limits.ts 的
  // IN_PROGRESS_STATUSES），还把本人收入页「Locked in assignments」加
  // NZ$120.00（app/worker/earnings.ts 只数进行中 / disputed）；而跑到这
  // 里 worker-1 并发已满（#1177 用例占掉最后一个名额）、worker-2 又被
  // #898 的三次放弃暂停抢单，#686 还写死了两个共享账号的金额断言——
  // 现建 Worker 没有历史事件，谁都不影响。
  test("Worker 从我的工单进详情：开始前 1 小时外签到置灰，挪近后签到成功（#1620）", async ({ browser }) => {
    const page = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    try {
      const windowJob = await publishE2eJob(
        "requester-1",
        "E2E check-in window job",
      );
      // 抢单走真实 UI：repo 先现建账号（见 WORKER3_PHONE 注释），资料与
      // seed 的 Worker 附带资料同形（seed.ts：全部 Category / Equipment、
      // 常驻 Ōtāhuhu 半径 50km）——详情页与 grab 的可见性预检都按
      // Service Area + Category 过滤（#386/#387），不带资料这张
      // general-repair / Mount Wellington 的单对本号是 404。登录直接落
      // 到这张单的详情，点「Grab this job」后 302 到 Assignment 详情
      // （新 Worker 无历史事件，Reliability 不拦、并发从 0 起算——e2e
      // 编排把 newcomer 上限放宽到 10，见 #482）。时间重叠只在 grab 时
      // 检查，抢完再把开始时间挪到 now + 2 小时（可签到时刻在
      // now + 1 小时，仍未开放；别挪到恰好 60 分钟——页面 new Date() 与
      // Core 注入时钟有毫秒级差）。
      const worker3 = await repo.createUser({
        phone: WORKER3_PHONE,
        role: "worker",
      });
      await repo.saveWorkerProfile({
        userId: worker3.id,
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
        categoryIds: PRESET_CATEGORIES.map((category) => category.id),
        equipment: [...EQUIPMENT_IDS],
      });
      await login(page, WORKER3_PHONE, `/worker/jobs/${windowJob.id}`);
      await page.getByRole("button", { name: "Grab this job" }).click();
      await expect(page).toHaveURL(/\/worker\/assignments\/[0-9a-f-]+$/);
      const detailPath = new URL(page.url()).pathname;
      await moveJobStartToSoon(windowJob.id, 120);

      // 场景入口：回到「我的工单」列表，按卡片 href 点进详情（同名单按
      // 卡片链接的 href 区分，#300 的写法；现建 Worker 只有这一张单）。
      await page.goto("/worker/assignments");
      const card = page.locator(`a[href="${detailPath}"]`);
      await expect(card).toHaveCount(1);
      await card.click();
      await expect(page).toHaveURL(/\/worker\/assignments\/[0-9a-f-]+$/);

      // en：按钮置灰 + 可签到时刻提示（新账号默认英文）。奥克兰 23–24 点
      // 跑时该时刻落到第二天，提示带日期前缀，regex 允许可选的日期段、
      // 不写死时刻。
      const checkInButton = page.getByRole("button", {
        name: "Check in",
        exact: true,
      });
      await expect(checkInButton).toHaveCount(1);
      await expect(checkInButton).toBeDisabled();
      // #2425：签到未开放时开工照片也不能拍——可见的拍照控件水合后是一
      // 个 sr-only 的 file input（带 disabled），可见按钮是它的 label；
      // getByLabel 只命中这一个带 label 的 input（提交用的 name="photo"
      // 隐藏 input 没有 label，也不带 disabled）。
      const photoInput = page.getByLabel("Photo before starting");
      await expect(photoInput).toBeDisabled();
      await expect(
        page.getByText(
          /^Check-in opens at (\d{1,2} [A-Za-z]{3} 20\d\d, )?\d{1,2}:\d{2} [ap]m$/,
        ),
      ).toBeVisible();
      // 票面 Browser check 截图 1：桌面 1280 英文，置灰状态。
      await fullPageScreenshot(
        page,
        "test-results/worker-1620-check-in-locked-en.png",
      );

      // zh-CN：切语言（redirectTo 详情页）断言置灰与中文提示，交桌面与
      // 375 手机截图（#2425 起票面要 375px 视口）；finally 恢复视口并切回 en。
      const originalViewport = page.viewportSize();
      try {
        await switchLang(page, "zh-CN", detailPath);
        const checkInButtonZh = page.getByRole("button", {
          name: "提交签到",
          exact: true,
        });
        await expect(checkInButtonZh).toHaveCount(1);
        await expect(checkInButtonZh).toBeDisabled();
        await expect(
          page.getByText(/^可在 (20\d\d年\d{1,2}月\d{1,2}日 )?\d{2}:\d{2} 后签到$/),
        ).toBeVisible();
        // 截图 2：桌面 1280 中文。
        await fullPageScreenshot(
          page,
          "test-results/worker-1620-check-in-locked-zh-CN.png",
        );

        // 截图 3：375 宽手机（改视口走响应式布局）。
        await page.setViewportSize({ width: 375, height: 812 });
        await fullPageScreenshot(
          page,
          "test-results/worker-1620-check-in-locked-zh-CN-375.png",
        );
      } finally {
        if (originalViewport) {
          await page.setViewportSize(originalViewport);
        }
        await switchLang(page, "en", detailPath);
      }

      // 挪到 30 分钟后（可签到时刻已过）刷新：按钮可用、提示消失、开工
      // 照片恢复可拍（#2425；按钮已断言唯一，否定断言不会空过），交
      // 已开放状态的 375 手机截图。
      await moveJobStartToSoon(windowJob.id, 30);
      await page.reload();
      await expect(checkInButton).toHaveCount(1);
      await expect(checkInButton).toBeEnabled();
      await expect(photoInput).toBeEnabled();
      await expect(page.getByText(/^Check-in opens at /)).toHaveCount(0);
      // 截图 4：375 宽手机，已开放状态（照片与按钮都可用、无 Alert）。
      await page.setViewportSize({ width: 375, height: 812 });
      await fullPageScreenshot(
        page,
        "test-results/worker-1620-check-in-open-en-375.png",
      );

      // 上传 Before Photo 签到（写法同 #320 的签到步）：徽章显示 Checked
      // in。「Checked in」在 Timeline 里也出现，限定 PageHeader 的 h1 内
      // 的状态徽章，不用全页 getByText。
      // 动文件控件前等 hydrate 翻面（#2642）：reload 后翻面还没完成，翻面
      // 前在原生 input 上设的文件会在重建后整个丢掉。
      await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
      await page
        .locator('input[name="photo"]')
        .setInputFiles(PLACEHOLDER_JPEG_PHOTO);
      await checkInButton.click();
      await expect(
        page.locator("h1").getByText("Checked in", { exact: true }),
      ).toBeVisible();
    } finally {
      await page.context().close();
    }
  });

  // Requester 详情页的取货 / 送达地址（#1911，#1890 拆 1/2）：时间窗口卡
  // 之后的地址卡，送货单两行（取货 + 送达），非送货单只有「地址」一行；zh-CN
  // 标签是「取货地址」「送达地址」「地址」。坐标是隐私数据（ADR 0017）：页面 HTML
  // 与 .data 里都没有坐标字段名，也没有该 Job 自己的坐标数值。放在最后：
  // 新发两张 requester-1 的单，不改坏前面按条数断言的列表用例。
  test("Requester 详情页地址卡：送货单显示取货与送达地址，非送货单只有「地址」一行，zh-CN 标签，页面与 .data 不含坐标（#1911）", async () => {
    const deliveryJob = await publishE2eJob(
      "requester-1",
      "E2E requester address delivery job",
      "delivery",
    );
    // publishE2eJob 不带坐标（jobs 表四个坐标列可空，#1912）：先给这张单
    // 补上四个坐标，下面的数值断言才不是空数组空过。只补这张单，不动
    // 共用发布夹具——带坐标的 Job 被签到时定位核对（ADR 0017）拿坐标当
    // 目标，别的主链路用例会跟着变。
    await setJobCoords(deliveryJob.id, {
      addressLat: -36.912345,
      addressLng: 174.678901,
      dropoffLat: -36.851234,
      dropoffLng: 174.763321,
    });
    const plainJob = await publishE2eJob(
      "requester-1",
      "E2E requester address plain job",
    );
    const requester = requesterPage!;
    await requester.goto("/requester/jobs");
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, "/requester/jobs");
    }

    // 地址行：<p>标签<span>地址</span></p>，同一张卡里。
    const addressRow = (label: string) =>
      requester.locator("p").filter({
        has: requester.locator("span"),
        hasText: new RegExp(`^${label}`),
      });

    const deliveryUrl = `/requester/jobs/${deliveryJob.id}`;
    await requester.goto(deliveryUrl);
    const pickupRow = addressRow("Pick-up address");
    const dropoffRow = addressRow("Drop-off address");
    await expect(pickupRow).toHaveCount(1);
    await expect(pickupRow.locator("span")).toHaveText(
      "1 Smoke Test Lane, Mount Wellington, Auckland, 1060",
    );
    await expect(dropoffRow).toHaveCount(1);
    await expect(dropoffRow.locator("span")).toHaveText(
      "128 Ponsonby Road, Ponsonby, Auckland, 1011",
    );
    // 两行在同一张卡里（地址卡唯一）：卡片是两行相邻的直接父元素，地址卡
    // 没有标题、不进可访问性树，按结构定位（#847 去掉 xpath 上溯）。
    const addressCard = requester
      .locator(":has(> p + p)")
      .filter({ has: pickupRow })
      .filter({ has: dropoffRow });
    await expect(addressCard).toHaveCount(1);
    await expect(addressCard.locator("p")).toHaveCount(2);

    // 坐标不下发：HTML 与 .data 都没有坐标字段名，也没有该 Job 的坐标值。
    // 先从库读回确认补的四个坐标都写进去了（#1912）：这是否定断言的
    // 前提，坐标不足四个时下面的数值断言会静默空过。
    const storedDeliveryJob = await repo.getJob(deliveryJob.id);
    if (storedDeliveryJob === undefined) {
      throw new Error("deliveryJob 没了");
    }
    const coords = [
      storedDeliveryJob.addressLat,
      storedDeliveryJob.addressLng,
      storedDeliveryJob.dropoffLat,
      storedDeliveryJob.dropoffLng,
    ].filter((v): v is number => typeof v === "number");
    expect(coords).toHaveLength(4);
    const html = await requester.content();
    const dataText = await (
      await requester.request.get(`${deliveryUrl}.data`)
    ).text();
    expect(dataText).toContain("1 Smoke Test Lane, Mount Wellington");
    for (const text of [html, dataText]) {
      expect(text).not.toMatch(/(address|dropoff)(Lat|Lng)/);
      for (const value of coords) {
        expect(text).not.toContain(String(value));
      }
    }

    // 非送货单：取货行在，送达行没有（取货行已断言唯一再做否定断言）。
    const plainUrl = `/requester/jobs/${plainJob.id}`;
    // 非送货类没有「取货」，标签是「Address」。
    await requester.goto(plainUrl);
    const plainRow = addressRow("Address");
    await expect(plainRow).toHaveCount(1);
    await expect(plainRow.locator("span")).toHaveText(
      "1 Smoke Test Lane, Mount Wellington, Auckland, 1060",
    );
    await expect(pickupRow).toHaveCount(0);
    await expect(dropoffRow).toHaveCount(0);

    // zh-CN：标签换成「取货地址」「送达地址」；finally 切回 en。
    try {
      await switchLang(requester, "zh-CN", deliveryUrl);
      await expect(addressRow("取货地址")).toHaveCount(1);
      await expect(addressRow("送达地址")).toHaveCount(1);
      await expect(addressRow("送达地址").locator("span")).toHaveText(
        "128 Ponsonby Road, Ponsonby, Auckland, 1011",
      );
      await requester.goto(plainUrl);
      await expect(addressRow("地址")).toHaveCount(1);
      await expect(addressRow("取货地址")).toHaveCount(0);
      await expect(addressRow("送达地址")).toHaveCount(0);
    } finally {
      await switchLang(requester, "en", plainUrl);
    }
  });

  // 场景（#1890 的 ## Scenario，#1912）：Requester 从 My jobs 列表点进
  // 自己的送货单详情页，看到取货与送达地址。serial describe 放最后，
  // 新发一张单不影响前面按条数断言的列表用例；地址行定位写法同上面的
  // #1911 用例。标题与 #1911 用例不同名（列表定位按标题，要全局唯一）。
  test("Requester 从 My jobs 列表点进送货单详情页：看到取货与送达地址（#1912）", async () => {
    const job = await publishE2eJob(
      "requester-1",
      "E2E requester address list click job",
      "delivery",
    );
    const requester = requesterPage!;
    await requester.goto("/requester/jobs");
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, "/requester/jobs");
    }
    // 同一标题有表格链接和 md:hidden 卡片链接两个，getByRole 只命中可见
    // 的那个（桌面视口是表格链接）；走列表入口点进，不手输详情 URL。
    await requester
      .getByRole("link", {
        name: "E2E requester address list click job",
        exact: true,
      })
      .click();
    await expect(requester).toHaveURL(
      new RegExp(`/requester/jobs/${job.id}$`),
    );

    // 地址行：<p>标签<span>地址</span></p>，同一张卡里。
    const addressRow = (label: string) =>
      requester.locator("p").filter({
        has: requester.locator("span"),
        hasText: new RegExp(`^${label}`),
      });
    const pickupRow = addressRow("Pick-up address");
    const dropoffRow = addressRow("Drop-off address");
    await expect(pickupRow).toHaveCount(1);
    await expect(pickupRow.locator("span")).toHaveText(
      "1 Smoke Test Lane, Mount Wellington, Auckland, 1060",
    );
    await expect(dropoffRow).toHaveCount(1);
    await expect(dropoffRow.locator("span")).toHaveText(
      "128 Ponsonby Road, Ponsonby, Auckland, 1011",
    );
  });

  // #2263（#1479 后续，票面 Browser check）：requester-1 在自己发布的
  // Organization Job 上标记的 Worker，名单页也显示这张 Job 并能撤销。
  // 发布页 UI 走不到（需要在线支付网关），Org 单由 publishE2eJob 发、
  // 再把 publishedBy 补成 requester-1（与以 Organization 名义发布落库的
  // 字段一致）。接单的是现建 Worker（资料同 #1620 的 worker3）：主链路
  // 末尾 worker-1 已到并发上限，而且不碰 worker-1 的工单与收入合计；它
  // 没给 requester-1 做过个人单，这张 Org 单就是它唯一的单。名单页此前
  // 已清零：详情页收藏这位 Worker → 名单页这一行标题是该 Org 单、链到
  // 详情页、有 Remove；中途把 requester-1 移出 Organization（先加第二个
  // admin，否则唯一 admin 删不掉）→ 这一行显示「No job to show」、没有
  // Remove（票面 Decisions 2）；重新加入后恢复 → 点 Remove 行消失。
  // 整场结束时标记清零、requester-1 仍是 admin，Org 单已取消。
  test("requester-1 名单页：自己发布的 Organization Job 上的标记显示该 Job 并可撤销，被移出时不显示（#2263）", async () => {
    const page = requesterPage!;
    const organization = await seedE2eOrganization("E2E Worker Marks Org Ltd");
    const secondAdmin = await repo.createUser({
      phone: "+64210002263",
      role: "requester",
      displayName: "E2E Marks Second Admin",
    });
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: secondAdmin.id,
      role: "admin",
    });
    const marksWorker = await repo.createUser({
      phone: "+64210002262",
      role: "worker",
    });
    await repo.saveWorkerProfile({
      userId: marksWorker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    const published = await publishE2eJob(
      organization.id,
      "E2E org worker marks job",
    );
    const orgJob = await repo.updateJob({
      ...published,
      publishedBy: "requester-1",
    });
    await grab(marksWorker.id, orgJob.id);

    await page.goto(`/requester/jobs/${orgJob.id}`);
    await expect(
      page.getByRole("heading", { name: "E2E org worker marks job" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Favorite this worker" }).click();
    await expect(page.getByText("Favorited", { exact: true })).toBeVisible();

    const rows = page.locator("tbody tr");
    try {
      await page.goto("/requester/workers");
      await expect(rows).toHaveCount(1);
      const row = rows.first();
      await expect(row.locator("td").first()).toHaveText("Favorite");
      const link = row.getByRole("link");
      await expect(link).toHaveText("E2E org worker marks job");
      await expect(link).toHaveAttribute(
        "href",
        `/requester/jobs/${orgJob.id}`,
      );
      await expect(row.getByRole("button", { name: "Remove" })).toBeVisible();

      // 被移出：标记保留，这一行没有可显示的 Job、不给撤销。
      expect(
        await repo.removeOrganizationMember(organization.id, "requester-1"),
      ).toBe("removed");
      try {
        await page.goto("/requester/workers");
        await expect(rows).toHaveCount(1);
        await expect(rows.first()).toContainText("No job to show");
        await expect(rows.first().getByRole("link")).toHaveCount(0);
        await expect(
          rows.first().getByRole("button", { name: "Remove" }),
        ).toHaveCount(0);
      } finally {
        await repo.addOrganizationMember({
          orgId: organization.id,
          userId: "requester-1",
          role: "admin",
        });
      }

      // 重新加入后恢复，点 Remove 撤销：回到名单页、行消失。
      await page.goto("/requester/workers");
      await expect(rows).toHaveCount(1);
      await expect(rows.first().getByRole("link")).toHaveAttribute(
        "href",
        `/requester/jobs/${orgJob.id}`,
      );
      await rows.first().getByRole("button", { name: "Remove" }).click();
      await expect(page).toHaveURL("/requester/workers");
      await expect(rows).toHaveCount(0);
      await expect(
        page.getByText("You have not marked any workers yet."),
      ).toBeVisible();
    } finally {
      await repo.removeRequesterMark("requester-1", marksWorker.id);
    }

    // 标记确实删了：详情页两个标记按钮回来。
    await page.goto(`/requester/jobs/${orgJob.id}`);
    await expect(
      page.getByRole("button", { name: "Favorite this worker" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Block this worker" }),
    ).toBeVisible();
    // 取消这张未签到的 Org 单，不留在岗 Assignment。
    await cancelE2eJob(organization.id, orgJob.id);
  });

  // #2541（身份核验 2a/14）：Worker 的身份核验状态页 /worker/identity。
  // 现建的 Worker 没有核验记录（种子账号与 repo 现建的 Worker 都由 #2518
  // 设为已核验），页面标题
  // 是身份核验、状态「未提交」，页面不放任何 <img>；切到 zh-CN 标题与状态
  // 文字变中文。另外五种状态、loader 不下发 photo ref 与非 Worker 403 由
  // app/routes/worker.identity.test.tsx 覆盖。
  test("身份核验状态页：新 Worker 看到「未提交」，没有图片，zh-CN 显示中文（#2541）", async ({
    browser,
  }) => {
    // rawRepo：repo 建 Worker 会自动附一条 verified 记录（#2518），这里要的是
    // 没有任何核验记录的新 Worker。
    await rawRepo.createUser({ phone: IV_STATUS_WORKER_PHONE, role: "worker" });
    const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL });
    try {
      const page = await context.newPage();
      await login(page, IV_STATUS_WORKER_PHONE, "/worker/identity");
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      // 两个 h1：外壳顶栏标题（workerShellState 的 identity.title）与页面标题。
      await expect(page.getByRole("heading", { level: 1 })).toHaveText([
        "Identity verification",
        "Identity verification",
      ]);
      await expect(page.getByTestId("identity-status")).toHaveText("Not submitted");
      await expect(page.locator("img")).toHaveCount(0);
      await expect(page.locator('a[href*="/photos"]')).toHaveCount(0);

      await switchLang(page, "zh-CN", "/worker/identity");
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      // 两个 h1：外壳顶栏标题（workerShellState 的 identity.title）与页面标题。
      await expect(page.getByRole("heading", { level: 1 })).toHaveText([
        "身份核验",
        "身份核验",
      ]);
      await expect(page.getByTestId("identity-status")).toHaveText("未提交");
      await expect(page.locator("img")).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  // #2519（身份核验 7/14）：手动 Grab 的身份核验门槛。现建的 Worker（rawRepo，
  // 不带 #2518 的自动核验）依次处于未提交、待审核、已驳回：详情页都显示
  // 「抢单前请先完成身份核验」与指向 /worker/identity 的链接，按钮禁用，
  // 直接 POST 得 409 identityUnverified，Job 仍 open、没有 Assignment。
  // 核验通过后同一个 Worker 在页面上点 Grab 进派单页；再写一条更新的、
  // 已过期的通过记录，新的 Grab 又被拦，但已持有的 Assignment 照常签到、
  // 提交凭证，派单页状态随之变化。拒绝码与四种状态的单测见
  // app/auth/commands.test.ts、worker.jobs.$jobId 路由 / 渲染测试。
  test("抢单身份核验门槛：未提交 / 待审核 / 已驳回被拒，通过后能抢，过期后再拦但已持有的单照常推进（#2519）", async ({
    browser,
  }) => {
    const worker = await rawRepo.createUser({
      phone: IV_GRAB_WORKER_PHONE,
      role: "worker",
    });
    await repo.saveWorkerProfile({
      userId: worker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    const store = new PostgresIdentityVerificationStore(pool);
    const submitIdentity = async (expiresOn: string) => {
      const submitted = await store.submit({
        id: crypto.randomUUID(),
        workerId: worker.id,
        documentType: "passport",
        expiresOn,
        idPhotoRef: `e2e-2519-id-${crypto.randomUUID()}`,
        selfieRef: `e2e-2519-selfie-${crypto.randomUUID()}`,
        submittedAt: new Date(),
      });
      if (!submitted.ok) throw new Error(`submit: ${submitted.error}`);
      return submitted.record.id;
    };
    const reviewIdentity = async (id: string, verified: boolean) => {
      const reviewed = await store.review(id, {
        verified,
        reviewerId: "operator-1",
        at: new Date(),
        ...(verified
          ? {
              legalNameEnc:
                "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:RTJlTGVnYWxOYW1l",
              idNumberEnc:
                "v2:CCCCCCCCCCCCCCCC:DDDDDDDDDDDDDDDDDDDDDD==:RTJlSWROdW1iZXI=",
            }
          : { reason: "Photo is blurry" }),
      });
      if (!reviewed.ok) throw new Error(`review: ${reviewed.error}`);
    };
    const assignmentCount = async (jobId: string) => {
      const { rows } = await pool.query<{ n: string }>(
        "select count(*)::text as n from assignments where job_id = $1",
        [jobId],
      );
      return Number(rows[0].n);
    };

    const job = await publishE2eJob("requester-1", "E2E identity grab gate job");
    const laterJob = await publishE2eJob(
      "requester-1",
      "E2E identity grab gate later job",
    );
    // 新号在 Favorite / Priority Window 内只能等待：整个用例压到 0，结束还原
    //（写法同 #2515 的身份核验照片用例）。
    const openPhase = await repo.getOpenPhaseConfig();
    await repo.saveOpenPhaseConfig({
      ...openPhase,
      favoriteMinutes: 0,
      priorityMinutes: 0,
    });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await context.newPage();
      const expectBlocked = async (jobId: string, lang: "en" | "zh-CN" = "en") => {
        const response = await page.goto(`/worker/jobs/${jobId}`);
        expect(response?.status()).toBe(200);
        const alert = page.getByRole("alert");
        await expect(alert).toHaveCount(1);
        await expect(alert).toContainText(
          lang === "en"
            ? "Verify your identity before you grab jobs."
            : "抢单前请先完成身份核验。",
        );
        const link = alert.getByRole("link", {
          name: lang === "en" ? "Go to identity verification" : "去身份核验",
        });
        await expect(link).toHaveCount(1);
        await expect(link).toHaveAttribute("href", "/worker/identity");
        await expect(
          page.getByRole("button", {
            name: lang === "en" ? "Grab this job" : "抢单",
          }),
        ).toBeDisabled();
        // 绕过禁用按钮直接 POST：命令层同样拦下。
        const posted = await page.evaluate(
          async ({ path, price }) => {
            const form = new FormData();
            form.set("expectedPrice", price);
            const res = await fetch(`${path}.data`, { method: "POST", body: form });
            return { status: res.status, body: await res.text() };
          },
          { path: `/worker/jobs/${jobId}`, price: String(job.price) },
        );
        expect(posted.status).toBe(409);
        expect(posted.body).toContain("identityUnverified");
        expect((await repo.getJob(jobId))?.status).toBe("open");
        expect(await assignmentCount(jobId)).toBe(0);
      };

      // 未提交（en 与 zh-CN）。
      await login(page, IV_GRAB_WORKER_PHONE, `/worker/jobs/${job.id}`);
      await expectBlocked(job.id);
      await switchLang(page, "zh-CN", `/worker/jobs/${job.id}`);
      await expectBlocked(job.id, "zh-CN");
      await switchLang(page, "en", `/worker/jobs/${job.id}`);

      // 待审核。
      const pendingId = await submitIdentity("2099-12-31");
      await expectBlocked(job.id);
      // 已驳回。
      await reviewIdentity(pendingId, false);
      await expectBlocked(job.id);

      // 核验通过：同一个 Worker 点 Grab 进派单页。
      await reviewIdentity(await submitIdentity("2099-12-31"), true);
      await page.goto(`/worker/jobs/${job.id}`);
      await expect(page.getByRole("alert")).toHaveCount(0);
      await page.getByRole("button", { name: "Grab this job" }).click();
      await expect(page).toHaveURL(/\/worker\/assignments\/[^/]+$/);
      const assignmentId = page.url().split("/").pop() as string;
      expect((await repo.getAssignment(assignmentId))?.status).toBe("grabbed");

      // 证件过期（更新的一条通过记录，有效期早于今天）：新的 Grab 被拦。
      await reviewIdentity(await submitIdentity("2000-01-01"), true);
      await expectBlocked(laterJob.id);

      // 已持有的 Assignment 照常推进：签到 → checkedIn，提交凭证 →
      // evidenceSubmitted，派单页状态徽章随之变化。
      await checkIn(worker.id, assignmentId);
      expect((await repo.getAssignment(assignmentId))?.status).toBe("checkedIn");
      await submitEvidence(worker.id, assignmentId);
      expect((await repo.getAssignment(assignmentId))?.status).toBe(
        "evidenceSubmitted",
      );
      await page.goto(`/worker/assignments/${assignmentId}`);
      await expect(
        page.getByRole("heading", { level: 1, name: /E2E identity grab gate job/ }),
      ).toContainText("Evidence submitted");
    } finally {
      await context.close();
      await repo.saveOpenPhaseConfig(openPhase);
    }
  });

  // #2542（身份核验 2b/14）：/worker/identity 的提交表单。新 Worker 看到表单、
  // 状态「未提交」；跳过浏览器原生 required 校验、不带照片提交，服务端回
  // 缺照片的错误文案，状态不变；切到 zh-CN 后表单与错误文案是中文；选
  // 「新西兰驾照」、填晚于今天的有效期、上传证件照和自拍提交，状态变「待
  // 审核」、提交按钮消失，页面不放 <img>。照片过大 / 不是图片、证件类型与
  // 有效期的非法输入、已有 pending 再提交 400、非 Worker 403、返回不含 ref
  // 由 app/routes/worker.identity.test.tsx、app/worker/identity-form.test.ts
  // 与 app/test/malicious-inputs.test.ts 覆盖。
  test("身份核验提交表单：缺照片报错，提交后变「待审核」、表单消失，zh-CN 显示中文（#2542）", async ({
    browser,
  }) => {
    // rawRepo：repo 建 Worker 会自动附一条 verified 记录（#2518）。
    await rawRepo.createUser({ phone: IV_SUBMIT_WORKER_PHONE, role: "worker" });
    const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL });
    try {
      const page = await context.newPage();
      await login(page, IV_SUBMIT_WORKER_PHONE, "/worker/identity");
      await expect(page.getByTestId("identity-status")).toHaveText("Not submitted");
      const submitButton = page.getByRole("button", { name: "Submit for review" });
      await expect(submitButton).toBeVisible();
      await expect(page.getByLabel("Document type")).toBeVisible();
      await expect(page.getByLabel("ID expiry date")).toBeVisible();

      // 证件类型与有效期填好、不选照片；关掉原生 required 校验让请求真正到
      // 服务端，验的是 action 的缺照片错误。
      const expiresOn = `${new Date().getFullYear() + 3}-06-30`;
      const identityForm = page.locator('form[enctype="multipart/form-data"]');
      await page.getByLabel("Document type").selectOption("nz_driver_licence");
      await page.getByLabel("ID expiry date").fill(expiresOn);
      await identityForm.evaluate((form: HTMLFormElement) => {
        form.noValidate = true;
      });
      await submitButton.click();
      await expect(page.getByText("Add a photo of your ID.")).toBeVisible();
      await expect(page.getByText("Add a selfie.")).toBeVisible();
      await expect(page.getByTestId("identity-status")).toHaveText("Not submitted");

      // zh-CN：表单与服务端错误文案是中文（同样跳过原生校验、空表单提交）。
      await switchLang(page, "zh-CN", "/worker/identity");
      await expect(page.getByTestId("identity-status")).toHaveText("未提交");
      await expect(page.getByRole("heading", { name: "提交证件" })).toBeVisible();
      const zhSubmit = page.getByRole("button", { name: "提交审核" });
      await identityForm.evaluate((form: HTMLFormElement) => {
        form.noValidate = true;
      });
      await zhSubmit.click();
      await expect(page.getByText("请选择有效的证件类型。")).toBeVisible();
      await expect(page.getByText("请填写有效且未过期的证件有效期。")).toBeVisible();
      await expect(page.getByText("请上传证件照。")).toBeVisible();
      await expect(page.getByText("请上传本人自拍。")).toBeVisible();
      await expect(page.getByTestId("identity-status")).toHaveText("未提交");

      // 合法提交：新西兰驾照、晚于今天的有效期、证件照与自拍。
      await page.getByLabel("证件类型").selectOption("nz_driver_licence");
      await page.getByLabel("证件有效期").fill(expiresOn);
      await page.locator('input[name="idPhoto"]').setInputFiles(PLACEHOLDER_PHOTO);
      await page
        .locator('input[name="selfie"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "selfie.png" });
      await zhSubmit.click();
      // #2665：合法提交 302 回 /worker/identity?submitted=1，顶部 role=status
      // 播报「已提交」。
      await expect(page).toHaveURL(/\/worker\/identity\?submitted=1$/);
      await expect(page.getByRole("status").filter({ hasText: "已提交，我们会尽快审核。" })).toHaveCount(1);
      await expect(page.getByTestId("identity-status")).toHaveText("待审核");
      await expect(zhSubmit).toHaveCount(0);
      await expect(identityForm).toHaveCount(0);
      await expect(page.getByText("新西兰驾照")).toBeVisible();
      await expect(page.locator("img")).toHaveCount(0);
      await expect(page.locator('a[href*="/photos"]')).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  // #2665（身份核验 16c/16）：已通过核验的 Worker 打开 /worker/identity，
  // 「再次提交」标题与表单之间有一句说明（中英文各一次），没有「已提交」
  // 提示；地址带 ?submitted=1 时提交一张缺照片的表单（action 回 400），字段
  // 错误出现、成功提示不显示。合法提交跳 ?submitted=1 并显示提示由上面
  // #2542 用例覆盖；pending / rejected / 未提交不显示说明、?submitted=0 与空
  // 串的 loader 结果由 app/routes/worker.identity.test.tsx 覆盖。
  test("已通过核验：「再次提交」表单上方显示说明，400 时不显示已提交提示，zh-CN 显示中文（#2665）", async ({
    browser,
  }) => {
    // repo 建 Worker 会自动附一条 verified 记录（#2518）。
    await repo.createUser({ phone: IV_VERIFIED_HINT_WORKER_PHONE, role: "worker" });
    const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL });
    try {
      const page = await context.newPage();
      await login(page, IV_VERIFIED_HINT_WORKER_PHONE, "/worker/identity");
      await expect(page.getByTestId("identity-status")).toHaveText("Verified");
      const identityForm = page.locator('form[enctype="multipart/form-data"]');
      await expect(identityForm).toHaveCount(1);
      await expect(page.getByRole("heading", { name: "Submit again" })).toBeVisible();
      const hint = page.getByTestId("identity-verified-resubmit-hint");
      await expect(hint).toHaveCount(1);
      await expect(hint).toHaveText(
        "You're already verified. Only resubmit if you're changing your photo or your ID has expired.",
      );
      // 位置：紧跟「再次提交」标题、在 <Form> 之前。
      expect(
        await hint.evaluate((element) => ({
          previous: element.previousElementSibling?.textContent,
          next: element.nextElementSibling?.tagName,
        })),
      ).toEqual({ previous: "Submit again", next: "FORM" });
      await expect(page.getByTestId("identity-submitted")).toHaveCount(0);

      // ?submitted=1 下提交缺照片的表单：400 有字段错误，成功提示不显示。
      await page.goto("/worker/identity?submitted=1");
      await expect(
        page.getByRole("status").filter({ hasText: "Submitted. We'll review it soon." }),
      ).toHaveCount(1);
      await page.getByLabel("Document type").selectOption("passport");
      await page.getByLabel("ID expiry date").fill(`${new Date().getFullYear() + 3}-06-30`);
      await identityForm.evaluate((form: HTMLFormElement) => {
        form.noValidate = true;
      });
      await page.getByRole("button", { name: "Submit for review" }).click();
      await expect(page.getByText("Add a photo of your ID.")).toBeVisible();
      await expect(page.getByTestId("identity-status")).toHaveText("Verified");
      await expect(page.getByTestId("identity-submitted")).toHaveCount(0);

      await switchLang(page, "zh-CN", "/worker/identity");
      await expect(page.getByTestId("identity-status")).toHaveText("已通过");
      await expect(page.getByRole("heading", { name: "重新提交" })).toBeVisible();
      await expect(hint).toHaveCount(1);
      await expect(hint).toHaveText("你已通过核验。只有更换头像或证件到期时才需要重新提交。");
    } finally {
      await context.close();
    }
  });

  // #2520（身份核验 8/14）：抢单列表顶部的未核验横幅与「我的」页核验入口。
  // 资料填好、没有核验记录的 Worker 在 /worker/jobs 顶部看到「先完成身份
  // 核验」横幅（#identity），点「Verify now」到 /worker/identity；「我的」页
  // 有指向 /worker/identity 的入口，状态文字「Not submitted」。已核验 Worker
  // 打开列表：先断言列表标题已渲染，再断言横幅不存在。待审核 / 已驳回 /
  // 已过期的横幅文案、「已核验、重新提交待审核」无横幅与 loader 查询次数
  // 由 app/worker/identity-notice.test.tsx、app/routes/worker.jobs.test.ts、
  // app/routes/worker.jobs.render.test.tsx 与 app/routes/worker.me.test.ts 覆盖。
  test("抢单列表未核验横幅链到核验页，「我的」页有核验入口，已核验 Worker 没有横幅（#2520）", async ({
    browser,
  }) => {
    const profileOf = (userId: string) => ({
      userId,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    // rawRepo：repo 建 Worker 会自动附一条 verified 记录（#2518）。
    const unverified = await rawRepo.createUser({
      phone: IV_BANNER_UNVERIFIED_PHONE,
      role: "worker",
    });
    await rawRepo.saveWorkerProfile(profileOf(unverified.id));
    const verified = await repo.createUser({
      phone: IV_BANNER_VERIFIED_PHONE,
      role: "worker",
    });
    await repo.saveWorkerProfile(profileOf(verified.id));

    const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL });
    try {
      const page = await context.newPage();
      await login(page, IV_BANNER_UNVERIFIED_PHONE, "/worker/jobs");
      const banner = page.locator("#identity");
      await expect(banner).toBeVisible();
      await expect(banner).toContainText(
        "Verify your identity to start grabbing jobs.",
      );
      const verifyNow = banner.getByRole("link", { name: "Verify now" });
      await expect(verifyNow).toHaveAttribute("href", "/worker/identity");
      await verifyNow.click();
      await expect(page).toHaveURL(/\/worker\/identity$/);
      await expect(page.getByTestId("identity-status")).toHaveText("Not submitted");

      await page.goto("/worker/me");
      const entry = page.getByRole("link", { name: "Identity verification" });
      await expect(entry).toHaveAttribute("href", "/worker/identity");
      await expect(page.getByTestId("identity-status")).toHaveText("Not submitted");
    } finally {
      await context.close();
    }

    const verifiedContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await verifiedContext.newPage();
      await login(page, IV_BANNER_VERIFIED_PHONE, "/worker/jobs");
      await expect(
        page.getByRole("heading", { level: 1, name: "Jobs" }),
      ).toBeVisible();
      await expect(page.locator("#identity")).toHaveCount(0);
      await page.goto("/worker/me");
      await expect(page.getByTestId("identity-status")).toHaveText("Verified");
    } finally {
      await verifiedContext.close();
    }
  });

  // #2645（身份核验 14b/14）：iPhone 15（393×852）zh-CN 下未核验 Worker 的
  // 抢单列表横幅链接「去核验」带 whitespace-nowrap、只占一个行盒（不折成
  // 「去核 / 验」）；「我的」页「身份核验」链接与 identity-status「未提交」
  // 在同一个 identity-entry 容器里，「我的资质」链接不在里面。class 与容器
  // 结构的单测见 app/worker/identity-notice.test.tsx、app/routes/worker.me.test.ts。
  test("iPhone 15 zh-CN：横幅「去核验」不折行，「我的」页核验入口与状态成组（#2645）", async ({
    browser,
  }) => {
    await rawRepo.createUser({ phone: IV_BANNER_NOWRAP_PHONE, role: "worker" });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      viewport: { width: 393, height: 852 },
    });
    try {
      const page = await context.newPage();
      await login(page, IV_BANNER_NOWRAP_PHONE, "/worker/jobs");
      await switchLang(page, "zh-CN", "/worker/jobs");
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      const banner = page.locator("#identity");
      await expect(banner).toBeVisible();
      const verifyNow = banner.getByRole("link", { name: "去核验" });
      await expect(verifyNow).toHaveCount(1);
      await expect(verifyNow).toHaveClass(/\bwhitespace-nowrap\b/);
      await expect(verifyNow).toHaveCSS("white-space", "nowrap");
      // 折行的行内元素会有多个行盒：只有一个就是在一行内。
      expect(
        await verifyNow.evaluate((element) => element.getClientRects().length),
      ).toBe(1);

      await page.goto("/worker/me");
      const entry = page.getByTestId("identity-entry");
      await expect(entry).toHaveCount(1);
      await expect(
        entry.getByRole("link", { name: "身份核验" }),
      ).toHaveAttribute("href", "/worker/identity");
      await expect(entry.getByTestId("identity-status")).toHaveText("未提交");
      const credentials = page.getByRole("link", { name: "我的资质" });
      await expect(credentials).toHaveCount(1);
      await expect(entry.getByRole("link", { name: "我的资质" })).toHaveCount(0);
      // 验收回退：界面上也要看得出分组——核验入口独立成行，顶边在「我的
      // 资质」底边之下，不和它同一行。
      const credBox = await credentials.boundingBox();
      const entryBox = await entry.boundingBox();
      expect(credBox).not.toBeNull();
      expect(entryBox).not.toBeNull();
      expect(entryBox!.y).toBeGreaterThanOrEqual(credBox!.y + credBox!.height);
    } finally {
      await context.close();
    }
  });

  // #2592（身份核验 5b/14）：Operator 身份核验审核队列 /operator/identity。
  // 新 Worker 在 /worker/identity 提交一条核验；general Operator 点导航
  // 「Identity verification」进入队列，这条记录的证件照与自拍两张 <img> 都
  // 加载成功（naturalWidth > 0）；不填理由、只填空白点驳回都在理由字段上报
  // 错，记录仍在队列；填理由驳回后记录离开队列；Worker 的通知页有一条
  // 「未通过」的身份核验通知。finance Operator 能进入队列，Worker 打开页面与
  // .data 都是 403。Requester 403、脏权限列、跨站 POST、理由的恶意输入、
  // 通知失败不回滚与 loader 查库次数由 app/routes/operator.identity.test.ts
  // 与 app/core/identity-review.test.ts 覆盖。
  test("身份核验审核队列：Operator 并排看两张照片，空理由驳回报错，填理由驳回后离队、Worker 收到未通过通知（#2592）", async ({
    browser,
  }) => {
    // rawRepo：repo 建 Worker 会自动附一条 verified 记录（#2518）。
    const worker = await rawRepo.createUser({
      phone: IV_REVIEW_WORKER_PHONE,
      role: "worker",
    });
    await repo.createUser({
      phone: IV_REVIEW_GENERAL_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    await repo.createUser({
      phone: IV_REVIEW_FINANCE_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });

    const workerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const operatorContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const financeContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      // Worker 走 UI 提交一条待审核的核验。
      const workerPage = await workerContext.newPage();
      await login(workerPage, IV_REVIEW_WORKER_PHONE, "/worker/identity");
      await expect(workerPage.getByTestId("identity-status")).toHaveText(
        "Not submitted",
      );
      await workerPage.getByLabel("Document type").selectOption("nz_driver_licence");
      await workerPage
        .getByLabel("ID expiry date")
        .fill(`${new Date().getFullYear() + 3}-06-30`);
      await workerPage.locator('input[name="idPhoto"]').setInputFiles(PLACEHOLDER_PHOTO);
      await workerPage
        .locator('input[name="selfie"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "selfie.png" });
      await workerPage.getByRole("button", { name: "Submit for review" }).click();
      await expect(workerPage.getByTestId("identity-status")).toHaveText(
        "Under review",
      );

      // general Operator 从导航进入审核队列。
      const operatorPage = await operatorContext.newPage();
      await login(operatorPage, IV_REVIEW_GENERAL_OPERATOR_PHONE, "/operator/jobs");
      await operatorPage
        .getByRole("navigation", { name: "Operator main navigation" })
        .getByRole("link", { name: "Identity verification" })
        .click();
      await expect(operatorPage).toHaveURL(/\/operator\/identity$/);
      await expect(
        operatorPage.getByRole("heading", { level: 1, name: "Identity verification" }),
      ).toBeVisible();
      // 队列里可能还有别的用例留下的待审记录：按 Worker（没有显示名时显示
      // id）定位到这一条。
      const row = operatorPage
        .locator("main")
        .locator("div")
        .filter({ has: operatorPage.getByRole("button", { name: "Reject" }) })
        .filter({ hasText: worker.id })
        .last();
      await expect(row).toHaveCount(1);
      const idPhoto = row.getByRole("img", { name: "ID photo submitted by the Worker" });
      const selfie = row.getByRole("img", { name: "Selfie submitted by the Worker" });
      await expect(idPhoto).toHaveAttribute("src", /^\/photos\/[0-9a-f-]{36}$/);
      await expect(selfie).toHaveAttribute("src", /^\/photos\/[0-9a-f-]{36}$/);
      for (const image of [idPhoto, selfie]) {
        await expect
          .poll(() =>
            image.evaluate(
              (element: HTMLImageElement) => element.complete && element.naturalWidth,
            ),
          )
          .toBeGreaterThan(0);
      }

      // #2662（16a/16）：两张照片按 contain 完整显示、不裁切，外包原图
      // 链接（仍是原来的 /photos/:ref），点证件照在新标签页打开原图；
      // 「有效期至」按界面语言本地化，通过表单的日期控件仍是原始值。
      const expiryYear = new Date().getFullYear() + 3;
      for (const [image, linkLabel] of [
        [idPhoto, "View full-size ID photo"],
        [selfie, "View full-size selfie"],
      ] as const) {
        await expect(image).toHaveClass(/\bobject-contain\b/);
        await expect(image).not.toHaveClass(/\bobject-cover\b/);
        await expect(image).toHaveCSS("object-fit", "contain");
        const link = image.locator("xpath=ancestor::a[1]");
        await expect(link).toHaveAttribute("href", (await image.getAttribute("src"))!);
        await expect(link).toHaveAttribute("target", "_blank");
        await expect(link).toHaveAttribute("rel", "noopener noreferrer");
        // 两个链接的读屏名各不相同（#2675 验收建议，#2664 改）。
        await expect(link).toHaveAttribute("aria-label", linkLabel);
      }
      const [originalTab] = await Promise.all([
        operatorContext.waitForEvent("page"),
        idPhoto.click(),
      ]);
      await originalTab.waitForLoadState();
      expect(new URL(originalTab.url()).pathname).toBe(
        await idPhoto.getAttribute("src"),
      );
      await originalTab.close();
      await expect(row.getByText(`30 Jun ${expiryYear}`, { exact: true })).toBeVisible();
      await expect(row.getByText(`${expiryYear}-06-30`, { exact: true })).toHaveCount(0);
      await expect(row.getByLabel("Expiry date", { exact: true })).toHaveValue(
        `${expiryYear}-06-30`,
      );
      // 还没审核：没有成功提示。
      await expect(operatorPage.getByRole("status")).toHaveCount(0);

      // 不填理由、只填空白点驳回：理由字段报错，记录仍在队列。
      const reason = row.getByLabel("Reason for rejection");
      const reject = row.getByRole("button", { name: "Reject" });
      await reject.click();
      await expect(row.getByText("Enter a reason for rejection.")).toBeVisible();
      await expect(reason).toHaveAttribute("aria-invalid", "true");
      await reason.fill("   ");
      // 第一次的错误文案还在页面上：等到这次 POST 的响应并断言 400，
      // 否则下面的 toBeVisible 不管第二次提交结果如何都会立刻通过。
      await expect(reject).toBeEnabled();
      const [whitespaceResponse] = await Promise.all([
        operatorPage.waitForResponse(
          (response) =>
            response.url().includes("/operator/identity") &&
            response.request().method() === "POST",
        ),
        reject.click(),
      ]);
      expect(whitespaceResponse.status()).toBe(400);
      await expect(reject).toBeEnabled();
      await expect(row.getByText("Enter a reason for rejection.")).toBeVisible();
      await expect(reason).toHaveAttribute("aria-invalid", "true");
      await expect(idPhoto).toBeVisible();
      // 有字段错误（actionData）时不显示成功提示。
      await expect(operatorPage.getByRole("status")).toHaveCount(0);

      // 填理由驳回：记录离开队列，回到 ?done=rejected 并显示「已驳回」提示
      //（#2662）；切到中文后同一地址显示中文提示，未知取值不显示。
      await reason.fill("The ID photo is blurry. Please retake it.");
      await reject.click();
      await expect(operatorPage).toHaveURL(/\/operator\/identity\?done=rejected$/);
      await expect(operatorPage.getByRole("status")).toHaveText(
        "Verification rejected.",
      );
      await expect(operatorPage.locator("main").getByText(worker.id)).toHaveCount(0);
      await expect(
        operatorPage.getByRole("heading", { level: 1, name: "Identity verification" }),
      ).toBeVisible();
      await switchLang(operatorPage, "zh-CN", "/operator/identity?done=rejected");
      await expect(operatorPage.getByRole("status")).toHaveText("已驳回核验。");
      await operatorPage.goto("/operator/identity?done=x");
      await expect(
        operatorPage.getByRole("heading", { level: 1, name: "身份核验" }),
      ).toBeVisible();
      await expect(operatorPage.getByRole("status")).toHaveCount(0);

      // Worker 收到一条「未通过」的身份核验通知。
      await workerPage.goto("/worker/notifications");
      await expect(
        workerPage.getByText(
          "Your identity verification was rejected. See the reason and submit again.",
        ),
      ).toHaveCount(1);

      // #2664（16b/16）：被驳回的 Worker 重新提交后，队列里这张卡片标
      // 「重新提交」并显示上次驳回理由（中英文）；另一张从没被驳回过的卡片
      // 两样都没有。Worker 自己的核验页不显示这两样。批量查库次数固定、
      // Store 契约由 app/routes/operator.identity.test.ts 与
      // app/core/identity-verification-contract.ts 覆盖。
      const otherWorker = await rawRepo.createUser({
        phone: IV_REVIEW_OTHER_WORKER_PHONE,
        role: "worker",
      });
      const photos = e2ePhotoStore();
      const otherSubmitted = await new PostgresIdentityVerificationStore(pool).submit({
        id: crypto.randomUUID(),
        workerId: otherWorker.id,
        documentType: "passport",
        expiresOn: `${expiryYear}-01-31`,
        idPhotoRef: await photos.put(PLACEHOLDER_JPEG_PHOTO.buffer, "image/jpeg"),
        selfieRef: await photos.put(PLACEHOLDER_JPEG_PHOTO.buffer, "image/jpeg"),
        submittedAt: new Date(),
      });
      expect(otherSubmitted.ok).toBe(true);
      await workerPage.goto("/worker/identity");
      await expect(workerPage.getByTestId("identity-status")).toHaveText("Rejected");
      await workerPage.getByLabel("Document type").selectOption("nz_driver_licence");
      await workerPage.getByLabel("ID expiry date").fill(`${expiryYear}-06-30`);
      await workerPage.locator('input[name="idPhoto"]').setInputFiles(PLACEHOLDER_PHOTO);
      await workerPage
        .locator('input[name="selfie"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "selfie.png" });
      await workerPage.getByRole("button", { name: "Submit for review" }).click();
      await expect(workerPage.getByTestId("identity-status")).toHaveText(
        "Under review",
      );
      await expect(workerPage.getByText("Resubmitted")).toHaveCount(0);
      await expect(workerPage.getByText("Last rejection reason")).toHaveCount(0);

      // operatorPage 此时是中文界面。
      await operatorPage.goto("/operator/identity");
      const queueRow = (workerId: string) =>
        operatorPage
          .locator("main")
          .locator("div")
          .filter({ has: operatorPage.getByRole("button", { name: "驳回" }) })
          .filter({ hasText: workerId })
          .last();
      const resubmittedRow = queueRow(worker.id);
      const otherRow = queueRow(otherWorker.id);
      await expect(resubmittedRow).toHaveCount(1);
      await expect(otherRow).toHaveCount(1);
      await expect(resubmittedRow.getByText("重新提交", { exact: true })).toBeVisible();
      await expect(resubmittedRow.getByText("上次驳回理由", { exact: true })).toBeVisible();
      await expect(
        resubmittedRow.getByText("The ID photo is blurry. Please retake it.", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(otherRow.getByText("重新提交", { exact: true })).toHaveCount(0);
      await expect(otherRow.getByText("上次驳回理由", { exact: true })).toHaveCount(0);
      await switchLang(operatorPage, "en", "/operator/identity");
      await expect(
        operatorPage.getByRole("heading", { level: 1, name: "Identity verification" }),
      ).toBeVisible();
      const resubmittedRowEn = row;
      await expect(resubmittedRowEn).toHaveCount(1);
      await expect(
        resubmittedRowEn.getByText("Resubmitted", { exact: true }),
      ).toBeVisible();
      await expect(
        resubmittedRowEn.getByText("Last rejection reason", { exact: true }),
      ).toBeVisible();
      await expect(
        resubmittedRowEn.getByText("The ID photo is blurry. Please retake it.", {
          exact: true,
        }),
      ).toBeVisible();
      const otherRowEn = operatorPage
        .locator("main")
        .locator("div")
        .filter({ has: operatorPage.getByRole("button", { name: "Reject" }) })
        .filter({ hasText: otherWorker.id })
        .last();
      await expect(otherRowEn).toHaveCount(1);
      await expect(otherRowEn.getByText("Resubmitted", { exact: true })).toHaveCount(0);
      await expect(
        otherRowEn.getByText("Last rejection reason", { exact: true }),
      ).toHaveCount(0);

      // Worker 打开审核队列与 .data 都是 403。
      const forbidden = await workerPage.goto("/operator/identity");
      expect(forbidden?.status()).toBe(403);
      const forbiddenData = await workerPage.request.get("/operator/identity.data");
      expect(forbiddenData.status()).toBe(403);

      // finance Operator 也能进入审核队列。
      const financePage = await financeContext.newPage();
      await login(financePage, IV_REVIEW_FINANCE_OPERATOR_PHONE, "/operator/identity");
      await expect(
        financePage.getByRole("heading", { level: 1, name: "Identity verification" }),
      ).toBeVisible();
    } finally {
      await workerContext.close();
      await operatorContext.close();
      await financeContext.close();
    }
  });

  // #2593（身份核验 5c/14）：Operator 在 /operator/identity 审核通过。新
  // Worker 在 /worker/identity 提交一条核验（此时抢单页有未核验横幅）；
  // general Operator 看到通过表单的有效期默认是 Worker 填的值；清空有效期、
  // 姓名、证件号点通过，三个字段各自报错（400），记录仍在队列；改填另一个
  // 未来有效期、法定姓名、证件号码后通过，记录离开队列。查库：两列是密文、
  // 不含明文，用当前密钥（按字段域、workerId 作 AAD）解得回原文，有效期是
  // Operator 改过的值。Worker 通知页有一条「已通过」的身份核验通知，抢单页
  // 不再有未核验横幅。有效期非法格式 / 今天 / 过期、姓名与证件号的恶意输入、
  // 通知失败不回滚、日志不含明文由 app/core/identity-review.test.ts 与
  // app/routes/operator.identity.test.ts 覆盖。
  test("身份核验审核通过：有效期默认 Worker 填的值，空字段各自报错，通过后离队、两列加密入库、Worker 收到已通过通知且横幅消失（#2593）", async ({
    browser,
  }) => {
    // rawRepo：repo 建 Worker 会自动附一条 verified 记录（#2518）。
    const worker = await rawRepo.createUser({
      phone: IV_APPROVE_WORKER_PHONE,
      role: "worker",
    });
    await repo.createUser({
      phone: IV_APPROVE_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    const submittedExpiry = `${new Date().getFullYear() + 3}-06-30`;
    const correctedExpiry = `${new Date().getFullYear() + 4}-03-15`;
    const legalName = "Aroha Approve E2E";
    const idNumber = "ZX2593E2E";

    const workerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const operatorContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      // #2649：Worker 还没提交核验时，Operator Worker 详情页的身份核验区块
      // 显示「Not submitted」、没有字段与照片，Ban 历史表照常渲染。
      const operatorPage = await operatorContext.newPage();
      await login(operatorPage, IV_APPROVE_OPERATOR_PHONE, `/operator/workers/${worker.id}`);
      const identitySection = operatorPage
        .getByRole("heading", { level: 2, name: "Identity verification" })
        .locator("../..");
      await expect(
        operatorPage.getByTestId("operator-worker-identity-status"),
      ).toHaveText("Not submitted");
      await expect(identitySection.locator("dl")).toHaveCount(0);
      await expect(identitySection.locator("img")).toHaveCount(0);
      await expect(operatorPage.getByText("No ban history.")).toBeVisible();

      // Worker 走 UI 提交一条待审核的核验；抢单页有未核验横幅。
      const workerPage = await workerContext.newPage();
      await login(workerPage, IV_APPROVE_WORKER_PHONE, "/worker/identity");
      await workerPage.getByLabel("Document type").selectOption("nz_driver_licence");
      await workerPage.getByLabel("ID expiry date").fill(submittedExpiry);
      await workerPage.locator('input[name="idPhoto"]').setInputFiles(PLACEHOLDER_PHOTO);
      await workerPage
        .locator('input[name="selfie"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "selfie.png" });
      await workerPage.getByRole("button", { name: "Submit for review" }).click();
      await expect(workerPage.getByTestId("identity-status")).toHaveText(
        "Under review",
      );
      await workerPage.goto("/worker/jobs");
      await expect(workerPage.locator("#identity")).toBeVisible();

      await operatorPage.goto("/operator/identity");
      // 队列里可能还有别的用例留下的待审记录：按 Worker（没有显示名时显示
      // id）定位到这一条。
      const row = operatorPage
        .locator("main")
        .locator("div")
        .filter({ has: operatorPage.getByRole("button", { name: "Approve" }) })
        .filter({ hasText: worker.id })
        .last();
      await expect(row).toHaveCount(1);
      const expiry = row.getByLabel("Expiry date", { exact: true });
      const name = row.getByLabel("Legal name on ID");
      const number = row.getByLabel("ID number");
      const approve = row.getByRole("button", { name: "Approve" });
      await expect(expiry).toHaveValue(submittedExpiry);

      // 清空三项点通过：三个字段各自报错，记录仍在队列。
      await expiry.fill("");
      await name.fill("");
      await number.fill("");
      const [emptyResponse] = await Promise.all([
        operatorPage.waitForResponse(
          (response) =>
            response.url().includes("/operator/identity") &&
            response.request().method() === "POST",
        ),
        approve.click(),
      ]);
      expect(emptyResponse.status()).toBe(400);
      await expect(operatorPage.getByRole("status")).toHaveCount(0);
      await expect(row.getByText("Enter a valid expiry date.")).toBeVisible();
      await expect(row.getByText("Enter the legal name on the ID.")).toBeVisible();
      await expect(row.getByText("Enter the ID number.")).toBeVisible();
      for (const input of [expiry, name, number]) {
        await expect(input).toHaveAttribute("aria-invalid", "true");
      }
      await expect(operatorPage.locator("main").getByText(worker.id)).toHaveCount(1);

      // 改填另一个未来有效期、法定姓名、证件号码后通过：记录离开队列。
      await expiry.fill(correctedExpiry);
      await name.fill(legalName);
      await number.fill(idNumber);
      await approve.click();
      // #2662：回到 ?done=approved，顶部显示「已通过」提示。
      await expect(operatorPage).toHaveURL(/\/operator\/identity\?done=approved$/);
      await expect(operatorPage.getByRole("status")).toHaveText(
        "Verification approved.",
      );
      await expect(operatorPage.locator("main").getByText(worker.id)).toHaveCount(0);
      await expect(
        operatorPage.getByRole("heading", { level: 1, name: "Identity verification" }),
      ).toBeVisible();

      // 查库：两列是密文、不含明文，解得回原文；有效期是 Operator 改过的值。
      const stored = await pool.query<{
        status: string;
        expires_on: string;
        legal_name_enc: string;
        id_number_enc: string;
      }>(
        `SELECT status, to_char(expires_on, 'YYYY-MM-DD') AS expires_on,
                legal_name_enc, id_number_enc
           FROM worker_identity_verifications
          WHERE worker_id = $1`,
        [worker.id],
      );
      expect(stored.rows).toHaveLength(1);
      const record = stored.rows[0]!;
      expect(record.status).toBe("verified");
      expect(record.expires_on).toBe(correctedExpiry);
      expect(record.legal_name_enc).not.toContain(legalName);
      expect(record.id_number_enc).not.toContain(idNumber);
      expect(decryptSensitiveText("legalName", worker.id, record.legal_name_enc)).toBe(
        legalName,
      );
      expect(decryptSensitiveText("idNumber", worker.id, record.id_number_enc)).toBe(
        idNumber,
      );

      // #2649 / #2683：Operator Worker 详情页的身份核验区块显示「Verified」、
      // 证件类型、Operator 改过的有效期与最近一次审核时间，证件照与自拍都走
      // /photos/<ref>；法定姓名与证件号码不在本页显示（2026-12-23 拍板，
      // ADR 0021），页面与 .data 都不含明文、密文键与密文串。驳回理由、
      // 证件照已删、查库次数与其他页面不含明文由
      // app/routes/operator.workers.$id.test.ts 覆盖。
      await operatorPage.goto(`/operator/workers/${worker.id}`);
      await expect(
        operatorPage.getByTestId("operator-worker-identity-status"),
      ).toHaveText("Verified");
      await expect(identitySection.getByText("NZ driver licence")).toBeVisible();
      await expect(
        identitySection.getByText(formatDayKey(correctedExpiry, "en")),
      ).toBeVisible();
      await expect(
        operatorPage.getByTestId("operator-worker-identity-reviewed-at"),
      ).not.toHaveText("Not reviewed yet");
      await expect(
        operatorPage.getByTestId("operator-worker-identity-reject-reason"),
      ).toHaveCount(0);
      await expect(identitySection).not.toContainText(legalName);
      await expect(identitySection).not.toContainText(idNumber);
      const idPhoto = identitySection.getByRole("img", {
        name: "ID photo submitted by the Worker",
      });
      const selfie = identitySection.getByRole("img", {
        name: "Selfie submitted by the Worker",
      });
      await expect(idPhoto).toHaveAttribute("src", /^\/photos\/[0-9a-f-]{36}$/);
      await expect(selfie).toHaveAttribute("src", /^\/photos\/[0-9a-f-]{36}$/);
      await expect(operatorPage.getByText("No ban history.")).toBeVisible();
      const detailData = await operatorPage.request.get(
        `/operator/workers/${worker.id}.data`,
      );
      expect(detailData.status()).toBe(200);
      const detailBody = await detailData.text();
      expect(detailBody).not.toContain("Enc");
      expect(detailBody).not.toContain(legalName);
      expect(detailBody).not.toContain(idNumber);
      expect(detailBody).not.toContain(record.legal_name_enc);
      expect(detailBody).not.toContain(record.id_number_enc);

      // Worker 收到一条「已通过」的身份核验通知；抢单页不再有未核验横幅。
      await workerPage.goto("/worker/notifications");
      await expect(
        workerPage.getByText("Your identity verification has been approved."),
      ).toHaveCount(1);
      await workerPage.goto("/worker/jobs");
      await expect(
        workerPage.getByRole("heading", { level: 1, name: "Jobs" }),
      ).toBeVisible();
      await expect(workerPage.locator("#identity")).toHaveCount(0);
    } finally {
      await workerContext.close();
      await operatorContext.close();
    }
  });

  // #2644（身份核验 14a/14）：同一 Worker 在两个标签页打开 /worker/identity
  //（390 档手机视口）。文件框加了上下等量内边距、高度仍是 44px，与同页的
  // 日期框一致，文字垂直居中；A 页提交成功翻到「已核验 · 重新提交待审核」，
  // 还停在旧状态（已通过 + 表单）的 B 页再提交收到 alreadyPending（400），
  // 页面重跑 loader：状态翻成同一文字、表单消失，库里仍只有 A 页那条新记录
  //（证件类型是 A 页选的驾照）。字段校验失败的 400 不强制重读由
  // app/routes/worker.identity.test.tsx 的 shouldRevalidate 用例覆盖，
  // 文件框的类由 app/ui/field.test.tsx 覆盖。
  test("身份核验两个标签页：文件框文字垂直居中，B 页收到 alreadyPending 后重读显示待审核、表单消失（#2644）", async ({
    browser,
  }) => {
    // repo：现建 Worker 自动附一条 verified 记录（#2518），页面显示「再次提交」表单。
    const worker = await repo.createUser({
      phone: IV_TWO_TABS_WORKER_PHONE,
      role: "worker",
    });
    const expiresOn = `${new Date().getFullYear() + 3}-06-30`;
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      viewport: { width: 393, height: 852 },
    });
    try {
      const pageA = await context.newPage();
      await login(pageA, IV_TWO_TABS_WORKER_PHONE, "/worker/identity");
      await expect(pageA.getByTestId("identity-status")).toHaveText("Verified");

      // 文件框：上下内边距相等且非 0，高度与同页日期框一样是 44px。
      const fileBox = pageA.locator('input[name="idPhoto"]');
      await expect(fileBox).toBeVisible();
      const metrics = await fileBox.evaluate((input) => {
        const style = getComputedStyle(input);
        const date = document.querySelector('input[name="expiresOn"]');
        return {
          paddingTop: style.paddingTop,
          paddingBottom: style.paddingBottom,
          height: input.getBoundingClientRect().height,
          dateHeight: date?.getBoundingClientRect().height,
        };
      });
      expect(metrics.paddingTop).toBe(metrics.paddingBottom);
      expect(metrics.paddingTop).not.toBe("0px");
      expect(metrics.height).toBe(44);
      expect(metrics.dateHeight).toBe(44);

      // 第二个标签页（同一会话）打开时也是旧状态：已通过 + 表单。
      const pageB = await context.newPage();
      await pageB.goto("/worker/identity");
      await expect(pageB.getByTestId("identity-status")).toHaveText("Verified");
      const formB = pageB.locator('form[enctype="multipart/form-data"]');
      await expect(formB).toBeVisible();

      // A 页提交成功：翻到「已核验 · 重新提交待审核」，表单消失。
      await pageA.getByLabel("Document type").selectOption("nz_driver_licence");
      await pageA.getByLabel("ID expiry date").fill(expiresOn);
      await pageA.locator('input[name="idPhoto"]').setInputFiles(PLACEHOLDER_PHOTO);
      await pageA
        .locator('input[name="selfie"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "selfie.png" });
      await pageA.getByRole("button", { name: "Submit for review" }).click();
      await expect(pageA.getByTestId("identity-status")).toHaveText(
        "Verified · new submission under review",
      );
      await expect(
        pageA.locator('form[enctype="multipart/form-data"]'),
      ).toHaveCount(0);

      // B 页还停在旧状态，再提交：收到 alreadyPending（400），重读后状态翻过来、
      // 表单连同提示一起消失。
      await expect(pageB.getByTestId("identity-status")).toHaveText("Verified");
      await pageB.getByLabel("Document type").selectOption("passport");
      await pageB.getByLabel("ID expiry date").fill(expiresOn);
      await pageB.locator('input[name="idPhoto"]').setInputFiles(PLACEHOLDER_PHOTO);
      await pageB
        .locator('input[name="selfie"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "selfie.png" });
      const [rejected] = await Promise.all([
        pageB.waitForResponse(
          (response) =>
            response.url().includes("/worker/identity") &&
            response.request().method() === "POST",
        ),
        pageB.getByRole("button", { name: "Submit for review" }).click(),
      ]);
      expect(rejected.status()).toBe(400);
      await expect(pageB.getByTestId("identity-status")).toHaveText(
        "Verified · new submission under review",
      );
      await expect(formB).toHaveCount(0);
      await expect(pageB.getByText("NZ driver licence")).toBeVisible();

      // 库里只有 A 页那条待审记录（B 页的护照没落库）。
      const pending = await pool.query<{ document_type: string }>(
        `SELECT document_type FROM worker_identity_verifications
          WHERE worker_id = $1 AND status = 'pending'`,
        [worker.id],
      );
      expect(pending.rows.map((row) => row.document_type)).toEqual([
        "nz_driver_licence",
      ]);
    } finally {
      await context.close();
    }
  });
});
