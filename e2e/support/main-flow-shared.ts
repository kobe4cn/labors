// 主链路 e2e 四个文件共用的常量与 helper（#3974、#3975，#3280 拆 2、3）。
//
// 原来的 main-flow.spec.ts 按用例顺序切成四个 spec：
// - main-flow-1-public-publish-org.spec.ts：原第 1–52 条用例
// - main-flow-2-first-job-grab-chat.spec.ts：原第 53–163 条（第一张 Job 的
//   发布、抢单、通知、聊天）
// - main-flow-3-4-core.spec.ts：原第 164–327 条（核心流程）
// - main-flow-5-warranty-identity-audit.spec.ts：原第 328–387 条
// 两个以上文件用到的手机号常量、顶层 helper 和 describe 级 helper 搬到这里；
// 只在一个文件里用的留在各自的 spec。
//
// helper 一律显式收参（page、card、jobId），不捕获某个文件的 context：原来
// 靠 describe 闭包拿 ledgerFinancePage 的 ledgerFinance 改成由调用方传 page。
import { expect, type Locator, type Page } from "@playwright/test";
import { pool, repo } from "./db";
import { login } from "./login";
import { clickNav } from "./navigation";

export const REQUESTER_PHONE = "+64210000001";

export const WORKER_PHONE = "+64210000002";

// worker-2（#235）：看已被抢走的 closed 视图（#3424）的第二个 Worker，
// 自己占一个 context，整场只登录一次（发码 60 秒限频）。
export const WORKER2_PHONE = "+64210000003";

// #3007 运营资金流水交叉核对的专用 finance Operator（不复用 operator-1，
// 避开 60 秒发码限频）。
const LEDGER_FINANCE_OPERATOR_PHONE = "+642100030071";

/**
 * 断言 Requester 详情页 h1 里的状态徽章：徽章没有 role / testid，限定在
 * h1（可访问名是「标题 + 状态」）内并用 exact 避免和标题子串互相命中、
 * 也避免 strict 违规。服务端无缓存，夹具每次推进后 goto 拿到的都是
 * 新渲染，不需要 reload 等待。
 */
export async function expectJobStatus(
  page: Page,
  jobId: string,
  status: string,
) {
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
export async function demoOrganization() {
  const demoOrg = (await repo.listOrganizationsForUser("requester-1")).find(
    (org) => org.name === "Demo Organization Ltd",
  );
  if (demoOrg === undefined) {
    throw new Error("seed 没建出演示 Organization（#1316）");
  }
  return demoOrg;
}

/** 演示 Organization 的付款方式页路径。 */
export async function demoOrganizationPaymentMethodPath(): Promise<string> {
  const demoOrg = await demoOrganization();
  return `/requester/organizations/${demoOrg.id}/payment-method`;
}

/**
 * 付款方式页的门禁 403（#1316）：页面请求返回 403 错误页（调用方保证
 * page 已登录、界面语言是英文），.data 请求直达页面 loader，同样是 403。
 */
export async function expectPaymentMethodPageForbidden(
  page: Page,
  path: string,
) {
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
 * 付款方式页 action（#1319、#1390）的三个表单：发起绑定（intent=start）、
 * 完成绑定（intent=confirm）、解绑（intent=remove）。门禁在读表单之前，
 * 所以 confirm 带的 setupIntentId 用不到，随便给一个形状合法的值。
 */
export const PAYMENT_METHOD_ACTION_FORMS = [
  { intent: "start" },
  { intent: "confirm", setupIntentId: "seti_e2e_never_reaches_gateway" },
  { intent: "remove" },
] as const;

/**
 * 付款方式页 action（#1319）的两种 POST 地址：页面上的 fetcher 发的是
 * `.data` POST（单次抓取），直接提交表单地址是文档 POST。两者走同一个
 * action 和同一串门禁，所以都测。
 */
export const PAYMENT_METHOD_ACTION_TARGETS = ["", ".data"] as const;

/** audit_log 表的总条数（#3239）：被拒的请求前后各取一次，用 expect.poll
 *  断言不变。主链路串行，期间没有别的写审计的请求。 */
export async function auditLogCount(): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(
    `select count(*)::text as count from audit_log`,
  );
  return Number(rows[0]?.count);
}

/** finance 运营从外壳导航进「Audit log」页，等整页跳转、标题渲染完
 *  （#3239）。调用前 page 须已登录 finance 运营、停在运营外壳页面上。 */
export async function openAuditLogFromNav(page: Page): Promise<void> {
  await clickNav(page, /Operator main navigation/, /^Audit log$/);
  await expect(page).toHaveURL(/\/operator\/audit-log$/);
  await expect(
    page.getByRole("heading", { level: 1, name: "Audit log" }),
  ).toBeVisible();
}

// #3007：进运营 Job 资金流水页要 finance 权限；专用号每个文件（各自一套
// context）只登录一次，第一次用到时现建账号并登录，后续步骤复用同一个
// page（serial 下改价两步按顺序执行，不会并发撞发码限频）。
export async function ledgerFinance(page: Page): Promise<Page> {
  await page.goto("/operator/jobs");
  if (!page.url().includes("/login")) {
    return page;
  }
  // 先查再建：四个文件连跑时前面的文件已经建过这个账号，再建会撞
  // users_phone_unique。
  if (
    (await repo.getUserByPhone(LEDGER_FINANCE_OPERATOR_PHONE)) ===
    undefined
  ) {
    await repo.createUser({
      phone: LEDGER_FINANCE_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });
  }
  await login(page, LEDGER_FINANCE_OPERATOR_PHONE, "/operator/jobs");
  return page;
}

// 运营资金流水页的合计卡（写法同 operator-job-ledger.spec.ts；中文的
// 卡标题是「合计」，标题正则两种语言都盖住）。
export function ledgerTotalsCard(page: Page): Locator {
  return page.locator("main div.rounded-card").filter({
    has: page.getByRole("heading", { name: /Totals|合计/ }),
  });
}

// 合计卡某一行（dt 标签 + dd 金额）的金额分数：行没有 role，从标签
// 文案向上找一行再读金额，不在整页 HTML 里搜字。
export async function ledgerTotalsRowCents(
  card: Locator,
  label: string,
): Promise<number> {
  const row = card.getByText(label, { exact: true }).locator("..");
  await expect(row).toHaveCount(1);
  const text = await row.innerText();
  const match = text.match(/NZ\$(\d+\.\d{2})/);
  if (match === null) {
    throw new Error(`合计卡「${label}」行里取不到金额：${text}`);
  }
  return Math.round(Number(match[1]) * 100);
}

// 这张 Job 的账本条数：原 Worker 返修不动钱（ADR 0004），提交返修、确认
// 返修前后相同（#1582 / #1583 的用例）。整表读出后按 jobId 过滤。
export async function ledgerEntryCountOf(forJobId: string): Promise<number> {
  return (await repo.listLedgerEntries()).filter(
    (entry) => entry.jobId === forJobId,
  ).length;
}

// #2192（抢单列表实时更新 2/5）：Worker 抢单列表的 SSE 推送接口
// /worker/job-list-events。在浏览器里请求页面入口与 .data 入口（fetch 拿
// 到响应头就 abort，推流不会结束）：未登录 401，Requester / Operator
// 403，Worker 页面入口 200 + text/event-stream 三件套，.data 入口 404
//（票上代拍板 C）。Worker 再读一段流、由测试进程发 NOTIFY（payload 带
// jobId），收到的只有固定帧 data: changed，不透传 jobId。心跳（25 秒）、
// 断开清登记、多连接只建一条 LISTEN 由
// app/realtime/job-list-events.server.test.ts 覆盖，这里不等 25 秒。
export const JOB_LIST_EVENTS_PATH = "/worker/job-list-events";
export async function probeJobListEvents(page: Page) {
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
