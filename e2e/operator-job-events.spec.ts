// 运营 Job 详情页「事件记录」区块 e2e 与两机型中英截图（#2821，UAT R4
// G2-b 1/2）：Worker A Grab → 开工前放弃 → 再 Grab →（窗口挪过 No-show
// 截止后）规则判定 No-show → Requester 重新放出（#2658：reopenedAt 在
// 这次写入落库——Worker 放弃的「Job 回 open」不写 reopenedAt，所以时间
// 线的「重新放出」行来自 Requester 的这次放出）→ Worker B Grab →
// Check-in（带定位，详情列是取整距离档）→ 提交完工凭证（不带定位，详情
// 列是「未提供定位」）。依次断言 general 与 finance Operator（ADR 0006：
// 非资金功能不区分档位）在中英下表格的事件列、相关人列、详情列逐格文案
// 与时间正序；.data 请求的载荷不含任何坐标（ADR 0017）；最后 iPhone 15
//（393×852）与 Pixel 8（412×915）× en / zh-CN 各截一张事件记录区块的
// 视口图（test-results/ 存档 + 挂附件，尺寸即机型视口），并断言页面不
// 横向溢出（表格交给 DataTable 自己的 overflow-auto 容器横滚）。
//
// 第二个场景组（#2824，UAT R4 G2-b 2/2）：已取消 Job 的「取消」事件，
// 两张单各走一条取消路径——① Check-in 后 Requester 取消（cancelE2eJob，
// 取消行显示 Requester 名与退款 + Call-out 金额；Call-out 要 checkedInAt
// 落在窗口内，callOutFeeFor 才计费，取消前用 SQL 把窗口挪回覆盖签到
// 时刻）；② No-show 后到点自动取消（规则推进到时限之后，取消行显示
// 「系统自动取消（No-show）」）。取消行的退款段按网关退款的实际状态
// 显示（#3327，LEDG-005，与资金流水同一口径）——场景组不推进退款派发，
// 网关上还没有退款记录，取消行按「退款处理中」显示、不写「全额退款」。
// 同样断言 general 与 finance、中英逐格文案，两机型 × 中英给两张单各截
// 事件记录区块。
//
// No-show 撤销一行不在这张单上：申诉裁定要走 Operator UI（#2736 的
// no-show-overturned-display.spec 已覆盖裁定流程与 No-show 卡片），行的
// 渲染与编排由 app/operator/job-event-timeline.test.ts 与
// operator.jobs.$jobId.render.test.tsx 覆盖，本 spec 不重复。
//
// 第三个场景组（R5-03，#3023）：已验收、带打回的单——No-show → Requester
// 重新放出 → Worker B 再抢、Check-in（不带定位）→ 提交完工凭证 → 打回
//（rejectOnce）→ Rework 重交 → 手动验收（提交后立刻 accept，在 72 小时
// 窗口内）。逐行断言打回、验收（相关人都是发单方，#3327）与重新放出
//（相关人是发布人，不再是空）；打回快照了那一版的提交时刻，返工前的
// 凭证行也在（#3327）；自动验收的推断由
// app/operator/job-event-timeline.test.ts 覆盖。
//
// 第四个场景组（#3797 拆 2，#3928，ACC-021）：企业单由成员 A 打回、成员 B
// 验收。打回记录的 rejectedBy（#3927）与 Assignment 的 acceptedBy 各记动手
// 的那位成员（Job 的 requesterId 是 orgId，ADR 0007），general Operator 在
// 详情页看到「Rework requested」「Accepted」两行的相关人是各自的
//「成员显示名 · 企业名」。旧数据回落企业名、自动验收仍是「System」由
// app/routes/operator.jobs.$jobId.test.ts 覆盖。
//
// 第五个场景组（#3733 拆 4，#3798，CAN-025 / CAN-042）：无人抢单、到点过期
// 的单。两行本身（#3795）的中英断言已在 main-flow 的 #3795 用例（直接打开
// 详情页）；这里照 #3733 的 Scenario 走入口——general Operator 从
// /operator/jobs 工单列表点标题进详情，「事件记录」里「已过期」行相关人是
// 系统，过期退款行金额等于这张单三条全额退款分录的合计——中英各从列表走
// 一遍。退款状态随 Stripe 桩而定，只断言金额。另外给这张单与 #3928 的企业
// 单各补 1440×900 中英各一张事件记录区块的视口图（#3733 验收标准 3）。
// 本组放在文件最后：advanceRefunds() 扫整个库，#2824 取消组断言依赖「退款
// 处理中」；也不另开文件（operator-job-events-*.spec.ts 按文件名会排在
// 本文件前面跑，同样的 advanceRefunds() 就跑到那些断言之前去了）。
//
// 造数走真实 Marketplace 命令（同 no-show-reopen-detail）：放弃与
// No-show 都扣 Reliability、7 天内 3 次要暂停（#897/#898），Worker A 每轮
// 跑都换一个新号（后缀取本轮毫秒的 36 进制），避免重跑把同一账号逼进
// 暂停期、Grab 被拒；#2824 场景 ② 与 #3023 场景的 No-show 判定同样扣分，
// Worker C / Worker D 也每轮换号；其余账号不扣分（Requester 取消不扣
// Worker 的分），固定号段 + ensureUser 查重复用（写法同
// no-show-overturned-display 的号段隔离）。
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

import { REWORK_WINDOW_MS } from "../app/core/acceptance";
import { FakeNotifier } from "../app/core/fakes";
import { assertCents } from "../app/core/money";
import {
  ABANDONMENT_VARIATION_MEMO,
  ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
  ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
} from "../app/core/abandonment-variation-refund";
import { noShowAutoCancelRule } from "../app/core/no-show-auto-cancel-rule";
import { locationCheck } from "../app/core/location-check";
import { noShowRule } from "../app/core/no-show-rule";
import type { Job, OperatorPermission, User, UserRole } from "../app/core/ports";
import { formatNzd } from "../app/i18n/money";

import {
  advanceRefunds,
  marketplace,
  moveJobStartToPast,
  pool,
  repo,
  resetE2eDb,
} from "./support/db";
import {
  abandon,
  acceptAssignment,
  approveVariationE2e,
  cancelE2eJob,
  checkIn,
  confirmMoneyVerdict,
  grab,
  grabAndCheckIn,
  orderRework,
  proposeVariation,
  publishE2eJob,
  raiseE2eDisputeWithPhoto,
  REJECT_ONCE_REASON,
  rejectOnce,
  seedE2eOrganization,
  submitEvidence,
  submitMoneyVerdict,
} from "./support/flow";
import { pngSize, takeShot } from "./support/job-map";
import { switchLang } from "./support/lang";
import { loginSoon } from "./support/login";

/** 本文件固定账号（新号段，避开既有场景的号段）。 */
const REQUESTER_ID = "requester-2821";
const REQUESTER_PHONE = "+642100282100";
const WORKER_B_ID = "worker-2821b";
const WORKER_B_PHONE = "+642100282103";
const OPERATOR_PHONE = "+642100282101";
const FINANCE_PHONE = "+642100282102";
const JOB_TITLE = "E2E operator job events job";

/** Worker A 每轮跑都换号：放弃与 No-show 都扣 Reliability（#897）。 */
const RUN_KEY = Date.now().toString(36);
const WORKER_A_ID = `worker-2821a-${RUN_KEY}`;
const WORKER_A_PHONE = `+64210029${(parseInt(RUN_KEY, 36) % 1_000_000)
  .toString()
  .padStart(6, "0")}`;

/** Job 地址与 Worker B 的 Check-in 定位（4 位小数，与落库精度一致，
 *  距离按同一对常算，期望值与 loader 的口径逐位一致）。 */
const ADDRESS = { lat: -36.8485, lng: 174.7633 };
const FIX = {
  lat: -36.8487,
  lng: 174.7636,
  accuracyM: 10,
  capturedAt: new Date(),
};
/** 取整距离档的期望值（loader 的 locationCheckView 已取整）。 */
const CHECK = locationCheck(ADDRESS, undefined, FIX);
if (CHECK.kind !== "exact") {
  throw new Error("fixture：FIX 与地址的核对结果应是 exact");
}
const METERS = Math.round(CHECK.meters);

/** 事件列 / 相关人列 / 详情列的期望（时间列的串随当前时刻变，只断非空）。
 *  行序：grab A → abandon A → grab A（再抢）→ No-show A → 重新放出 →
 *  grab B → Check-in B → 完工凭证 B。 */
const HEADING = { en: "Events", "zh-CN": "事件记录" } as const;
const LABELS = {
  en: [
    "Grab",
    "Abandoned",
    "Grab",
    "No-show",
    "Reopened for grabbing",
    "Grab",
    "Checked in",
    "Completion evidence submitted",
  ],
  "zh-CN": [
    "抢单",
    "放弃",
    "抢单",
    "已判定 No-show",
    "重新放出",
    "抢单",
    "到场签到",
    "提交完工凭证",
  ],
} as const;
const PERSONS = [
  "E2E Worker A",
  "E2E Worker A",
  "E2E Worker A",
  "E2E Worker A",
  // 重新放出（R5-03）：相关人是发布人。这张单的 Requester 没给
  // displayName，按 #1536 回落显示账号 id 本身。
  REQUESTER_ID,
  "E2E Worker B",
  "E2E Worker B",
  "E2E Worker B",
];
const ABANDON_SEVERITY = {
  en: "Less than 24 hours before the time window",
  "zh-CN": "开工前 24 小时内",
} as const;
const CHECK_IN_DISTANCE = {
  en: `About ${METERS} m from the address`,
  "zh-CN": `距地址约 ${METERS} 米`,
} as const;
const EVIDENCE_NO_LOCATION = {
  en: "Location not provided",
  "zh-CN": "未提供定位",
} as const;
/** 放弃分档在渲染时按 Job 当前的 Time Window 现算
 *（abandonmentSeverity(abandonedAt, timeWindow.start)，不落库）。造数
 * 为 Check-in 把窗口挪回了开工前 2 小时，所以放弃行显示 heavy 而不是
 * 放弃当时的 light——生产里窗口开始时间在放弃后不会再动（#2705 只延
 * 长结束时间），现算与当时扣 Reliability 用的分档一致，这个落差是本
 * spec 挪窗造数的专属产物（light 档的文案由路由单测断言）。 */
const DETAILS = {
  en: [
    "—",
    ABANDON_SEVERITY.en,
    "—",
    "—",
    "—",
    "—",
    CHECK_IN_DISTANCE.en,
    EVIDENCE_NO_LOCATION.en,
  ],
  "zh-CN": [
    "—",
    ABANDON_SEVERITY["zh-CN"],
    "—",
    "—",
    "—",
    "—",
    CHECK_IN_DISTANCE["zh-CN"],
    EVIDENCE_NO_LOCATION["zh-CN"],
  ],
} as const;

type Viewport = { width: number; height: number };

/** 票面指定的两台手机。 */
const IPHONE_15: Viewport = { width: 393, height: 852 };
const PIXEL_8: Viewport = { width: 412, height: 915 };
/** 表格只在 md（768）起显示；逐格断言用桌面视口。 */
const DESKTOP: Viewport = { width: 1280, height: 800 };
const DEVICES = [
  { key: "iphone15", viewport: IPHONE_15, dpr: 3 },
  { key: "pixel8", viewport: PIXEL_8, dpr: 2.625 },
] as const;

const LANGS = ["en", "zh-CN"] as const;

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/** 建号先按手机号查重（worker 重启会让 beforeAll 对同一个共享库重跑）。 */
async function ensureUser(input: {
  id?: string;
  phone: string;
  role: UserRole;
  operatorPermission?: OperatorPermission;
  displayName?: string;
}): Promise<User> {
  const existing = await repo.getUserByPhone(input.phone);
  if (existing !== undefined) {
    return existing;
  }
  return repo.createUser(input);
}

/** 每个账号整场只登录一次：登录后存 storageState 给换视口的 context 用。 */
async function loginAndSaveState(
  browser: Browser,
  phone: string,
  redirectTo: string,
): Promise<StorageState> {
  const context = await browser.newContext({ viewport: IPHONE_15 });
  try {
    const page = await context.newPage();
    await loginSoon(page, phone, redirectTo);
    return await context.storageState();
  } finally {
    await context.close();
  }
}

/** 用 storageState 开一个指定机型的 context，用完关掉。 */
async function withContext<T>(
  browser: Browser,
  options: {
    viewport: Viewport;
    storageState: StorageState;
    deviceScaleFactor?: number;
  },
  run: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext({
    viewport: options.viewport,
    storageState: options.storageState,
    ...(options.deviceScaleFactor !== undefined
      ? { deviceScaleFactor: options.deviceScaleFactor }
      : {}),
  });
  try {
    const page = await context.newPage();
    return await run(page);
  } finally {
    await context.close();
  }
}

/** 一张单的事件表期望（事件 / 相关人 / 详情三列整列文案）。 */
type EventExpectation = {
  labels: readonly string[];
  persons: readonly string[];
  details: readonly string[];
};

/**
 * 事件记录表格的逐格断言：区块标题圈定卡片，表体按期望的行数 × 事件 /
 * 时间 / 相关人 / 详情四列——事件列整列文案（含顺序）、时间列逐格非空、
 * 相关人列与详情列整列文案。期望不传时用主场景组（#2821）的那张单。
 * 调用方保证已登录 Operator、停在 Job 详情页、界面语言是 lang。
 */
async function expectEventTable(
  page: Page,
  lang: (typeof LANGS)[number],
  expected: EventExpectation = {
    labels: LABELS[lang],
    persons: PERSONS,
    details: DETAILS[lang],
  },
): Promise<void> {
  const section = page
    .getByRole("heading", { level: 2, name: HEADING[lang], exact: true })
    .locator("..");
  await expect(section).toHaveCount(1);
  const table = section.getByRole("table");
  await expect(table).toHaveCount(1);
  const rows = table.locator("tbody tr");
  await expect(rows).toHaveCount(expected.labels.length);
  await expect(rows.locator("td:nth-child(1)")).toHaveText(expected.labels);
  for (let index = 0; index < expected.labels.length; index += 1) {
    await expect(rows.nth(index).locator("td:nth-child(2)")).not.toBeEmpty();
  }
  await expect(rows.locator("td:nth-child(3)")).toHaveText(expected.persons);
  await expect(rows.locator("td:nth-child(4)")).toHaveText(expected.details);
}

/** Operator Job 详情：先切语言再逐格断言（语言存进 users.lang，切完
 *  重新 goto，保证按新语言渲染）。 */
async function expectEventTableBothLangs(
  page: Page,
  jobPath: string,
): Promise<void> {
  await page.goto(jobPath);
  await switchLang(page, "en", jobPath);
  await expectEventTable(page, "en");
  await switchLang(page, "zh-CN", jobPath);
  await page.goto(jobPath);
  await expectEventTable(page, "zh-CN");
}

let operatorState: StorageState;
let financeState: StorageState;
let job: Job | undefined;

// --repeat-each（#3917、#3934）：同一个 run 里各遍共用一个库、只在开跑时
// 清一次，而每遍的 beforeAll 都会重跑。第 2 遍起先把库恢复成起场状态，
// 否则上一遍留下的进行中 Assignment（Grab 撞时间窗重叠）和同名 Job（按
// 标题找行找到多行）会让这一遍在 beforeAll 就失败。第 1 遍不重置：run.ts
// 刚清过、种过；全量 e2e 里本文件排在别的 spec 后面，这时清表会连带清掉
// 别的 spec 留给后续 spec 的数据。
test.beforeAll(async () => {
  if (test.info().repeatEachIndex > 0) {
    await resetE2eDb();
  }
});

test.describe.serial("运营 Job 详情页事件记录（#2821）", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    const requester = await ensureUser({
      id: REQUESTER_ID,
      phone: REQUESTER_PHONE,
      role: "requester",
    });
    await ensureUser({
      id: WORKER_A_ID,
      phone: WORKER_A_PHONE,
      role: "worker",
      displayName: "E2E Worker A",
    });
    await ensureUser({
      id: WORKER_B_ID,
      phone: WORKER_B_PHONE,
      role: "worker",
      displayName: "E2E Worker B",
    });
    await ensureUser({
      phone: OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    await ensureUser({
      phone: FINANCE_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });

    // 带精确地址坐标（#1903 的透传）：Check-in 定位才有 exact 距离档。
    job = await publishE2eJob(
      requester.id,
      JOB_TITLE,
      "general-repair",
      undefined,
      undefined,
      undefined,
      { addressLat: ADDRESS.lat, addressLng: ADDRESS.lng },
    );
    // 把窗口推到 3 天后：放弃发生在 ≥24 小时之前，light 档（发布默认的
    // 24 小时贴着分档边界，几秒的耗时差就掉进 heavy，断言不稳）。
    const pushed = await pool.query(
      "update jobs set time_window_start = now() + interval '3 days', time_window_end = now() + interval '3 days 2 hours' where id = $1",
      [job.id],
    );
    expect(pushed.rowCount).toBe(1);
    const first = await grab(WORKER_A_ID, job.id);
    const abandoned = await abandon(WORKER_A_ID, first.id);
    expect(abandoned.status).toBe("withdrawn");
    expect(abandoned.abandonedAt).toBeInstanceOf(Date);
    // Worker 放弃的「Job 回 open」不写 reopenedAt（abandon 不带
    // jobPatch）——时间线的「重新放出」行只来自 Requester 的
    // reopenAfterNoShow，这里的数据形状先钉住。
    const reopenedByAbandon = await repo.getJob(job.id);
    expect(reopenedByAbandon?.status).toBe("open");
    expect(reopenedByAbandon?.reopenedAt).toBeUndefined();

    // Worker A 再抢（放弃过的单不占位，#629），挪过 No-show 截止（窗口
    // 开始 2 小时前、结束 3 小时后：重新放出的门槛 = 剩余 ≥ 宽限 30 +
    // 路程 60 分钟）再跑一轮规则判定（造数同 no-show-reopen-detail）。
    const second = await grab(WORKER_A_ID, job.id);
    const moved = await pool.query(
      "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
      [job.id],
    );
    expect(moved.rowCount).toBe(1);
    await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
    const judged = await repo.getAssignment(second.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeInstanceOf(Date);

    // Requester 重新放出（#2658）：reopenedAt 在这次转移里落库。
    const reopened = await marketplace().reopenAfterNoShow(
      REQUESTER_ID,
      job.id,
    );
    expect(reopened.status).toBe("open");
    expect(reopened.reopenedAt).toBeInstanceOf(Date);

    // Worker B 抢重新放出的单，窗口挪回未来后 Check-in（helper 自己再挪
    // 到开工前 30 分钟，同主链路）：带定位，详情列是取整距离档。
    const third = await grab(WORKER_B_ID, job.id);
    const future = await pool.query(
      "update jobs set time_window_start = now() + interval '2 hours' where id = $1",
      [job.id],
    );
    expect(future.rowCount).toBe(1);
    const checkedIn = await checkIn(WORKER_B_ID, third.id, FIX);
    expect(checkedIn.status).toBe("checkedIn");
    // 完工凭证不带定位：详情列是「未提供定位」。
    const withEvidence = await submitEvidence(WORKER_B_ID, third.id);
    expect(withEvidence.status).toBe("evidenceSubmitted");

    operatorState = await loginAndSaveState(
      browser,
      OPERATOR_PHONE,
      "/operator/jobs",
    );
    financeState = await loginAndSaveState(
      browser,
      FINANCE_PHONE,
      "/operator/jobs",
    );
  });

  test("general Operator：事件按时间正序、相关人是姓名、详情列只有距离档（中英）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: operatorState },
      async (page) => {
        await expectEventTableBothLangs(page, `/operator/jobs/${job!.id}`);
      },
    );
  });

  test("finance Operator：同样看到事件记录（ADR 0006：非资金功能不区分档位）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: financeState },
      async (page) => {
        await expectEventTableBothLangs(page, `/operator/jobs/${job!.id}`);
      },
    );
  });

  // .data 请求直达页面 loader（ADR 0017 的验收口）：载荷里有事件行
  //（先断言非空，否定断言不空过），但不含任何坐标值与定位列名。
  test(".data 请求：载荷有事件行、不含坐标（ADR 0017）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: IPHONE_15, storageState: operatorState },
      async (page) => {
        const jobPath = `/operator/jobs/${job!.id}`;
        // 载荷按 users.lang 渲染，前一个用例把语言切到了 zh-CN：先切回
        // en，下面的文案断言按英文（语言口径固定，不依赖用例顺序）。
        await page.goto(jobPath);
        await switchLang(page, "en", jobPath);
        // switchLang 可能在 POST /lang 落库前就返回（同文档导航也触发
        // framenavigated），等页面真的换成 en 再直接请求 .data。
        await expect(page.locator("html")).toHaveAttribute("lang", "en");
        const origin = new URL(process.env.E2E_BASE_URL!).origin;
        const response = await page.request.get(
          `${origin}/operator/jobs/${job!.id}.data`,
        );
        expect(response.status()).toBe(200);
        const body = await response.text();
        expect(body).toContain("Reopened for grabbing");
        expect(body).not.toContain("checkInLocation");
        expect(body).not.toContain("addressLat");
        expect(body).not.toContain(`${ADDRESS.lat}`);
        expect(body).not.toContain(`${ADDRESS.lng}`);
        expect(body).not.toContain(`${FIX.lat}`);
        expect(body).not.toContain(`${FIX.lng}`);
      },
    );
  });

  test("两机型中英截图：事件记录区块存档，页面不横向溢出", async (
    { browser },
    testInfo,
  ) => {
    test.setTimeout(300_000);
    for (const device of DEVICES) {
      for (const lang of LANGS) {
        await withContext(
          browser,
          { viewport: device.viewport, storageState: operatorState },
          async (page) => {
            const jobPath = `/operator/jobs/${job!.id}`;
            await page.goto(jobPath);
            await switchLang(page, lang, jobPath);
            await expect(page.locator("html")).toHaveAttribute("lang", lang);
            // 事件记录区块在本轮语言下可见；把表格滚进视口再截（运营外壳
            // 的滚动发生在 main 里，fullPage 只等于视口，写法同
            // no-show-overturned-display 的 takeShot）。
            const section = page
              .getByRole("heading", {
                level: 2,
                name: HEADING[lang],
                exact: true,
              })
              .locator("..");
            await expect(section).toHaveCount(1);
            // 手机上不显示表格，改成一条事件一项的列表：事件名与详情
            // 不用横滑就看得到。
            await expect(section.getByRole("table")).toBeHidden();
            const items = section.getByRole("listitem");
            await expect(items).toHaveCount(LABELS[lang].length);
            for (let index = 0; index < LABELS[lang].length; index += 1) {
              await expect(items.nth(index)).toContainText(
                LABELS[lang][index]!,
              );
              const detail = DETAILS[lang][index]!;
              if (detail !== "—") {
                await expect(items.nth(index).locator("dd").last()).toHaveText(
                  detail,
                );
              }
            }
            await items.first().scrollIntoViewIfNeeded();
            await expect(items.first()).toBeInViewport();
            // 页面本体与事件区块都不横向溢出：外壳的 main 是内层滚动容器
            //（fullPage 量不到它），横向溢出要看 main 自己的 scrollWidth；
            // 列表要在卡片宽度内，不靠任何内层横滚。
            const overflow = await page.evaluate(() => {
              const main = document.querySelector("main");
              const list = [...document.querySelectorAll("ul")].find((ul) =>
                ul.className.includes("md:hidden"),
              );
              return {
                doc:
                  document.documentElement.scrollWidth > window.innerWidth,
                main:
                  main !== null && main.scrollWidth > main.clientWidth,
                list:
                  list === undefined || list.scrollWidth > list.clientWidth,
              };
            });
            expect(overflow.list, `${device.key} ${lang}: 事件列表溢出`).toBe(
              false,
            );
            expect(overflow.doc, `${device.key} ${lang}: 页面横向溢出`).toBe(
              false,
            );
            expect(overflow.main, `${device.key} ${lang}: main 横向溢出`).toBe(
              false,
            );
            const file = testInfo.outputPath(
              `jobevents-2821-${device.key}-${lang}-operator-job.png`,
            );
            await page.screenshot({ path: file });
            const size = await pngSize(file);
            expect(size.width, file).toBe(device.viewport.width);
            expect(size.height, file).toBe(device.viewport.height);
            await testInfo.attach(
              `jobevents-2821-${device.key}-${lang}-operator-job`,
              { path: file, contentType: "image/png" },
            );
          },
        );
      }
    }
  });
});

// ---------------------------------------------------------------------------
// #2824：已取消 Job 的「取消」事件。两张单各走一条取消路径：
// ① Check-in 后 Requester 取消（#2810 的拆分）：取消行显示 Requester
//    名、退款与 Call-out 金额。Call-out Fee 只在 checkedInAt 落在
//    [start, end] 内才计（callOutFeeFor），而 checkIn helper 把窗口开始
//    挪到了 30 分钟后——取消前再用 SQL 把窗口挪回覆盖签到时刻。
// ② No-show 后到点自动取消（#2553，ADR 0022）：窗口挪到过去跑
//    noShowRule 判定，再把规则跑在未来（时限之后）触发到点取消，取消行
//    显示「系统自动取消（No-show）」与全额退款。
// 两条路径的资金形状在造数里先钉住（取消行金额断言的依据）；页面断言
// 照主场景组的口径：general 与 finance 中英逐格，两机型 × 中英截图存档
// + 不横向溢出。
// ---------------------------------------------------------------------------

/** #2824 固定账号：Requester 取消不扣 Worker 的分，Worker B 跨轮复用。 */
const REQUESTER_2824_ID = "requester-2824";
const REQUESTER_2824_PHONE = "+642100282400";
/** 场景 ② 的 No-show 判定扣 Reliability（#897）：Worker C 每轮换新号。 */
const WORKER_C_ID = `worker-2824-${RUN_KEY}`;
const WORKER_C_PHONE = `+64210031${(parseInt(RUN_KEY, 36) % 1_000_000)
  .toString()
  .padStart(6, "0")}`;
const CANCEL_JOB_TITLE = "E2E operator job cancel job";
const AUTO_CANCEL_JOB_TITLE = "E2E operator job auto-cancel job";

type Lang = (typeof LANGS)[number];

/** 事件表一行块的期望：事件 / 相关人 / 详情三列整列文案（时间列只断非空）。 */
type EventTableExpectation = {
  labels: Record<Lang, readonly string[]>;
  persons: Record<Lang, readonly string[]>;
  details: Record<Lang, readonly string[]>;
};

/** 场景 ① 的金额来自真实拆分：价格 12000、general-repair 的 Call-out
 *  Fee 4000 → 退款 8000、Call-out 4000（Service Fee 不动，ADR 0004）。
 *  退款没派发到网关：取消行按「退款处理中」显示（#3327，LEDG-005）。 */
const CHECKED_IN_CANCEL: EventTableExpectation = {
  labels: {
    en: ["Grab", "Checked in", "Cancelled"],
    "zh-CN": ["抢单", "到场签到", "取消"],
  },
  persons: {
    en: ["E2E Worker B", "E2E Worker B", "E2E Requester"],
    "zh-CN": ["E2E Worker B", "E2E Worker B", "E2E Requester"],
  },
  details: {
    en: [
      "—",
      CHECK_IN_DISTANCE.en,
      "Refund processing NZ$80.00 · Call-out NZ$40.00",
    ],
    "zh-CN": [
      "—",
      CHECK_IN_DISTANCE["zh-CN"],
      "退款处理中 NZ$80.00 · Call-out NZ$40.00",
    ],
  },
};

/** 场景 ② 的整单退款 = 价格 12000 + Service Fee 600 + 支付手续费 370
 *  （SECURED、FEE 与 PAYMENT_FEE 三项都退，ADR 0022 / 0033，#2996）；
 *  相关人是系统文案，不显示 Worker 或 Requester 名。退款没派发到网关：
 *  按「退款处理中」显示、不写「全额退款」（#3327，LEDG-005）。 */
const AUTO_CANCEL: EventTableExpectation = {
  labels: {
    en: ["Grab", "No-show", "Cancelled"],
    "zh-CN": ["抢单", "已判定 No-show", "取消"],
  },
  persons: {
    en: ["E2E Worker C", "E2E Worker C", "System auto-cancel (No-show)"],
    "zh-CN": ["E2E Worker C", "E2E Worker C", "系统自动取消（No-show）"],
  },
  details: {
    en: ["—", "—", "Refund processing NZ$129.70"],
    "zh-CN": ["—", "—", "退款处理中 NZ$129.70"],
  },
};

/** Grab 前取消：没有 Assignment，只有取消一行；退款 = 价格 12000 +
 *  Service Fee 600 + 支付手续费 370（ADR 0033，#2996），不含 Call-out。
 *  退款没派发到网关：按「退款处理中」显示（#3327，LEDG-005）。 */
const PRE_GRAB_CANCEL: EventTableExpectation = {
  labels: { en: ["Cancelled"], "zh-CN": ["取消"] },
  persons: { en: ["E2E Requester"], "zh-CN": ["E2E Requester"] },
  details: {
    en: ["Refund processing NZ$129.70"],
    "zh-CN": ["退款处理中 NZ$129.70"],
  },
};

/**
 * 事件表的逐格断言（#2824 起各场景组共用）：行数与期望一致，事件 /
 * 相关人 / 详情三列整列文案，时间列逐格非空（自动取消的时刻随跑变）。
 * 调用方保证已登录 Operator、停在 Job 详情页、界面语言是 lang。
 */
async function expectEventRowsTable(
  page: Page,
  lang: Lang,
  expected: EventTableExpectation,
): Promise<void> {
  const section = page
    .getByRole("heading", { level: 2, name: HEADING[lang], exact: true })
    .locator("..");
  await expect(section).toHaveCount(1);
  const table = section.getByRole("table");
  await expect(table).toHaveCount(1);
  const rows = table.locator("tbody tr");
  const labels = expected.labels[lang];
  await expect(rows).toHaveCount(labels.length);
  await expect(rows.locator("td:nth-child(1)")).toHaveText(labels);
  for (let index = 0; index < labels.length; index += 1) {
    await expect(rows.nth(index).locator("td:nth-child(2)")).not.toBeEmpty();
  }
  await expect(rows.locator("td:nth-child(3)")).toHaveText(
    expected.persons[lang],
  );
  await expect(rows.locator("td:nth-child(4)")).toHaveText(
    expected.details[lang],
  );
}

/** 先切语言再逐格断言（写法同 expectEventTableBothLangs）。 */
async function expectEventRowsTableBothLangs(
  page: Page,
  jobPath: string,
  expected: EventTableExpectation,
): Promise<void> {
  await page.goto(jobPath);
  await switchLang(page, "en", jobPath);
  await expectEventRowsTable(page, "en", expected);
  await switchLang(page, "zh-CN", jobPath);
  await page.goto(jobPath);
  await expectEventRowsTable(page, "zh-CN", expected);
}

let operatorState2824: StorageState;
let financeState2824: StorageState;
let cancelJob2824: Job | undefined;
let autoCancelJob2824: Job | undefined;

test.describe.serial("运营 Job 详情页事件记录：取消（#2824）", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    const requester = await ensureUser({
      id: REQUESTER_2824_ID,
      phone: REQUESTER_2824_PHONE,
      role: "requester",
      displayName: "E2E Requester",
    });
    await ensureUser({
      id: WORKER_B_ID,
      phone: WORKER_B_PHONE,
      role: "worker",
      displayName: "E2E Worker B",
    });
    await ensureUser({
      id: WORKER_C_ID,
      phone: WORKER_C_PHONE,
      role: "worker",
      displayName: "E2E Worker C",
    });
    await ensureUser({
      phone: OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    await ensureUser({
      phone: FINANCE_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });

    // 场景 ①：发布（带精确地址坐标）→ Worker B Grab → 带定位 Check-in
    //（helper 自己把开始挪到 30 分钟后）→ 取消前把窗口挪回覆盖签到
    // 时刻（开始提前 5 分钟、结束留 1 小时），Call-out Fee 才会入账。
    cancelJob2824 = await publishE2eJob(
      requester.id,
      CANCEL_JOB_TITLE,
      "general-repair",
      undefined,
      undefined,
      undefined,
      { addressLat: ADDRESS.lat, addressLng: ADDRESS.lng },
    );
    const grabbed = await grab(WORKER_B_ID, cancelJob2824.id);
    const checkedIn = await checkIn(WORKER_B_ID, grabbed.id, FIX);
    expect(checkedIn.status).toBe("checkedIn");
    const rewound = await pool.query(
      "update jobs set time_window_start = now() - interval '5 minutes', time_window_end = now() + interval '1 hour' where id = $1",
      [cancelJob2824.id],
    );
    expect(rewound.rowCount).toBe(1);
    const cancelled = await cancelE2eJob(requester.id, cancelJob2824.id);
    expect(cancelled.status).toBe("cancelled");
    // 拆分形状先钉住（#2810：Call-out 应付 Worker、余额退 Requester、
    // Service Fee 不动）：4000 + 8000 = 托管净额 12000。
    const cancelEntries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === cancelJob2824!.id,
    );
    expect(cancelEntries.map((entry) => [entry.memo, entry.amount])).toEqual(
      expect.arrayContaining([
        ["Call-out Fee", 4_000],
        ["Refund", 8_000],
      ]),
    );

    // 场景 ②：发布 → Worker C Grab → 窗口挪到过去跑 noShowRule 判定 →
    // 自动取消时限 = min(判定 + 2h, 窗口结束)，结束留 3 小时所以时限是
    // 判定 + 2h；规则跑在未来（判定后 2 小时 + 5 分钟）触发到点取消。
    autoCancelJob2824 = await publishE2eJob(
      requester.id,
      AUTO_CANCEL_JOB_TITLE,
      "general-repair",
    );
    const grabbedC = await grab(WORKER_C_ID, autoCancelJob2824.id);
    const movedPast = await pool.query(
      "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
      [autoCancelJob2824.id],
    );
    expect(movedPast.rowCount).toBe(1);
    await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
    const judgedC = await repo.getAssignment(grabbedC.id);
    expect(judgedC?.status).toBe("withdrawn");
    expect(judgedC?.noShowAt).toBeInstanceOf(Date);
    await noShowAutoCancelRule({ repo })(new Date(Date.now() + 125 * 60_000));
    const autoCancelled = await repo.getJob(autoCancelJob2824.id);
    expect(autoCancelled?.status).toBe("cancelled");
    // 整单退款的账本形状先钉住（ADR 0022：SECURED 与 FEE 都退；#2967：
    // PAYMENT_FEE 随 Service Fee 一起退）：12000 + 600 + 370，正是取消行
    // 退款段「退款处理中」的金额（未派发到网关，#3327）。
    const refundEntries = (await repo.listLedgerEntries()).filter(
      (entry) =>
        entry.jobId === autoCancelJob2824!.id &&
        entry.to === `REQUESTER:${requester.id}`,
    );
    expect(refundEntries.map((entry) => [entry.memo, entry.amount])).toEqual([
      ["Refund Secured Amount", 12_000],
      ["Refund Service Fee", 600],
      ["Refund Payment Fee", 370],
    ]);

    operatorState2824 = await loginAndSaveState(
      browser,
      OPERATOR_PHONE,
      "/operator/jobs",
    );
    financeState2824 = await loginAndSaveState(
      browser,
      FINANCE_PHONE,
      "/operator/jobs",
    );
  });

  test("general Operator：Check-in 后取消的单显示取消方、退款与 Call-out 金额（中英）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: operatorState2824 },
      async (page) => {
        await expectEventRowsTableBothLangs(
          page,
          `/operator/jobs/${cancelJob2824!.id}`,
          CHECKED_IN_CANCEL,
        );
      },
    );
  });

  test("finance Operator：同样看到取消行（ADR 0006：非资金功能不区分档位）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: financeState2824 },
      async (page) => {
        await expectEventRowsTableBothLangs(
          page,
          `/operator/jobs/${cancelJob2824!.id}`,
          CHECKED_IN_CANCEL,
        );
      },
    );
  });

  test("general Operator：No-show 到点自动取消显示「系统自动取消（No-show）」、退款未派发按处理中显示（中英，#3327）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: operatorState2824 },
      async (page) => {
        await expectEventRowsTableBothLangs(
          page,
          `/operator/jobs/${autoCancelJob2824!.id}`,
          AUTO_CANCEL,
        );
      },
    );
  });

  test("general Operator：Grab 前取消的单只有一行取消，只显示退款金额、没有 Call-out（中英）", async ({
    browser,
  }) => {
    // Grab 前取消（cancelJob 的 open 分支）：SECURED 与 FEE 原路全退
    //（12000 + 600），没有 Assignment，事件表只有取消一行，详情里没有
    // Call-out 段。浏览器验收沉淀（#2824 Browser check 第 2 条）。
    const preGrab = await publishE2eJob(
      REQUESTER_2824_ID,
      "E2E operator job pre-grab cancel job",
    );
    const cancelled = await cancelE2eJob(REQUESTER_2824_ID, preGrab.id);
    expect(cancelled.status).toBe("cancelled");
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: operatorState2824 },
      async (page) => {
        await expectEventRowsTableBothLangs(
          page,
          `/operator/jobs/${preGrab.id}`,
          PRE_GRAB_CANCEL,
        );
        await expect(page.getByText("Call-out", { exact: false })).toHaveCount(0);
      },
    );
  });

  test("general Operator：Grab 前取消、网关退款全部 failed，取消行显示「退款失败」、不写全额退款（中英，#3327）", async ({
    browser,
  }) => {
    // LEDG-005 浏览器验收沉淀：网关 failed 事件只有真实 Stripe webhook
    // 才会来，写法照 operator-job-ledger 的 #2999——给整单退款的三条分录
    //（SECURED / FEE / PAYMENT_FEE）各落一笔网关退款与一条 failed 事件。
    // 都有网关记录，别的文件的 advanceRefunds() 不会再派发它们。
    const failedJob = await publishE2eJob(
      REQUESTER_2824_ID,
      "E2E operator job refund failed cancel job",
    );
    await cancelE2eJob(REQUESTER_2824_ID, failedJob.id);
    const memos = [
      "Refund Secured Amount",
      "Refund Service Fee",
      "Refund Payment Fee",
    ];
    const entries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === failedJob.id && memos.includes(entry.memo),
    );
    expect(entries.map((entry) => entry.amount)).toEqual([12_000, 600, 370]);
    const paymentIntentId = `pi_e2e3327_${RUN_KEY}`;
    for (const [index, entry] of entries.entries()) {
      const refundId = `re_e2e3327_failed_${RUN_KEY}_${index}`;
      const at = new Date();
      await repo.recordGatewayRefund({
        ledgerEntryId: entry.id,
        jobId: failedJob.id,
        paymentIntentId,
        amount: assertCents(entry.amount),
        reference: refundId,
        createdAt: at,
      });
      await repo.recordGatewayRefundEvent({
        refundId,
        paymentIntentId,
        amount: assertCents(entry.amount),
        origin: "platform",
        status: "failed",
        at,
      });
    }
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: operatorState2824 },
      async (page) => {
        await expectEventRowsTableBothLangs(page, `/operator/jobs/${failedJob.id}`, {
          labels: { en: ["Cancelled"], "zh-CN": ["取消"] },
          persons: { en: ["E2E Requester"], "zh-CN": ["E2E Requester"] },
          details: {
            en: ["Refund failed NZ$129.70"],
            "zh-CN": ["退款失败 NZ$129.70"],
          },
        });
        // 当前是 zh-CN：取消行唯一，不带「全额退款」。
        await expect(page.getByText("全额退款", { exact: false })).toHaveCount(0);
      },
    );
  });

  test("general Operator：Grab 前取消、已退 + 处理中并存，取消行两段金额都显示（中英，#3422）", async ({
    browser,
  }) => {
    // 已退 + 处理中只能用 Grab 前取消（三条分录）造出来；Grab 后取消
    // 只有一条 Refund 分录，造不出。SECURED 那条的网关退款已到账
    //（succeeded），Service Fee 与支付手续费两条还挂着 pending——三笔
    // 都有网关记录，别的文件的 advanceRefunds() 不会再派发它们。
    const mixedJob = await publishE2eJob(
      REQUESTER_2824_ID,
      "E2E operator job refund mixed cancel job",
    );
    await cancelE2eJob(REQUESTER_2824_ID, mixedJob.id);
    const memos = [
      "Refund Secured Amount",
      "Refund Service Fee",
      "Refund Payment Fee",
    ];
    const entries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === mixedJob.id && memos.includes(entry.memo),
    );
    expect(entries.map((entry) => entry.amount)).toEqual([12_000, 600, 370]);
    const paymentIntentId = `pi_e2e3422_${RUN_KEY}`;
    for (const [index, entry] of entries.entries()) {
      const refundId = `re_e2e3422_mixed_${RUN_KEY}_${index}`;
      const at = new Date();
      await repo.recordGatewayRefund({
        ledgerEntryId: entry.id,
        jobId: mixedJob.id,
        paymentIntentId,
        amount: assertCents(entry.amount),
        reference: refundId,
        createdAt: at,
      });
      // 第一条（SECURED）已到账，其余两条处理中：三项合计 12970 里
      // 已退 12000、处理中 970。
      await repo.recordGatewayRefundEvent({
        refundId,
        paymentIntentId,
        amount: assertCents(entry.amount),
        origin: "platform",
        status: index === 0 ? "succeeded" : "pending",
        at,
      });
    }
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: operatorState2824 },
      async (page) => {
        await expectEventRowsTableBothLangs(page, `/operator/jobs/${mixedJob.id}`, {
          labels: { en: ["Cancelled"], "zh-CN": ["取消"] },
          persons: { en: ["E2E Requester"], "zh-CN": ["E2E Requester"] },
          details: {
            en: ["NZ$120.00 refunded · NZ$9.70 processing"],
            "zh-CN": ["已退 NZ$120.00 · 处理中 NZ$9.70"],
          },
        });
        // 状态不是已退（有处理中）：不写「全额退款」。
        await expect(page.getByText("全额退款", { exact: false })).toHaveCount(0);
      },
    );
  });

  test("两机型中英截图：两张取消单的事件记录存档，页面不横向溢出", async (
    { browser },
    testInfo,
  ) => {
    test.setTimeout(300_000);
    const shots = [
      {
        target: cancelJob2824!,
        expected: CHECKED_IN_CANCEL,
        prefix: "jobcancel-2824",
      },
      {
        target: autoCancelJob2824!,
        expected: AUTO_CANCEL,
        prefix: "jobautocancel-2824",
      },
    ];
    for (const { target, expected, prefix } of shots) {
      for (const device of DEVICES) {
        for (const lang of LANGS) {
          await withContext(
            browser,
            { viewport: device.viewport, storageState: operatorState2824 },
            async (page) => {
              const jobPath = `/operator/jobs/${target.id}`;
              await page.goto(jobPath);
              await switchLang(page, lang, jobPath);
              await expect(page.locator("html")).toHaveAttribute("lang", lang);
              // 事件记录区块在本轮语言下可见；手机上不显示表格，改成
              // 一条事件一项的列表（断言口径同主场景组的截图用例）。
              const section = page
                .getByRole("heading", {
                  level: 2,
                  name: HEADING[lang],
                  exact: true,
                })
                .locator("..");
              await expect(section).toHaveCount(1);
              await expect(section.getByRole("table")).toBeHidden();
              const items = section.getByRole("listitem");
              const labels = expected.labels[lang];
              await expect(items).toHaveCount(labels.length);
              for (let index = 0; index < labels.length; index += 1) {
                await expect(items.nth(index)).toContainText(
                  labels[index]!,
                );
                const detail = expected.details[lang][index]!;
                if (detail !== "—") {
                  await expect(
                    items.nth(index).locator("dd").last(),
                  ).toHaveText(detail);
                }
              }
              // 取消行的事件名、取消方与金额在手机列表里不用横滑就
              // 看得到——这是本票的核心验收点。
              const cancelIndex = labels.length - 1;
              await expect(items.nth(cancelIndex)).toContainText(
                expected.persons[lang][cancelIndex]!,
              );
              await items.first().scrollIntoViewIfNeeded();
              await expect(items.first()).toBeInViewport();
              // 页面本体与事件区块都不横向溢出（口径同主场景组）。
              const overflow = await page.evaluate(() => {
                const main = document.querySelector("main");
                const list = [...document.querySelectorAll("ul")].find(
                  (ul) => ul.className.includes("md:hidden"),
                );
                return {
                  doc:
                    document.documentElement.scrollWidth > window.innerWidth,
                  main:
                    main !== null && main.scrollWidth > main.clientWidth,
                  list:
                    list === undefined ||
                    list.scrollWidth > list.clientWidth,
                };
              });
              expect(overflow.list, `${device.key} ${lang}: 事件列表溢出`).toBe(
                false,
              );
              expect(overflow.doc, `${device.key} ${lang}: 页面横向溢出`).toBe(
                false,
              );
              expect(
                overflow.main,
                `${device.key} ${lang}: main 横向溢出`,
              ).toBe(false);
              const file = testInfo.outputPath(
                `${prefix}-${device.key}-${lang}-operator-job.png`,
              );
              await page.screenshot({ path: file });
              const size = await pngSize(file);
              expect(size.width, file).toBe(device.viewport.width);
              expect(size.height, file).toBe(device.viewport.height);
              await testInfo.attach(
                `${prefix}-${device.key}-${lang}-operator-job`,
                { path: file, contentType: "image/png" },
              );
            },
          );
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// #3024：Dispute 与返修申请的事件行（UAT R5-03 N2）。两张单各走一条链：
// ① 打回 → Worker 发起 Dispute → Operator 下 Rework：「提交完工凭证」后
//    多「Dispute 提交」（相关人 = 发起的 Worker）与「返工指令」（相关人
//    = 下令的 Operator）两行；disputed → rejected 的转移保留 disputedAt，
//    两行的时刻都落得下来。
// ② 打回 → Worker 发起 Dispute → general 提交全额退 Requester 的资金类
//    裁决 → finance 确认（四眼）：依次多「裁决提交」「财务确认」「裁决
//    生效」三行，相关人分别是提交运营、确认财务、提交运营（确认与生效
//    同一时刻，财务确认按 KIND_ORDER 排前）。裁决选 refundRequester：
//    payWorker / split 会写 PAYABLE，改坏按文件名排在后面的
//    payout-walkthrough 的行数断言；refundRequester 不写 PAYABLE，只在
//    确认时给 Worker 记一次 Reliability 扣分——Worker 每轮换新号。
// 断言口径同 #2824：general Operator 中英逐格，时间列只断非空。
// ---------------------------------------------------------------------------

/** #3024 固定账号（新号段 2826，避开既有场景的号段）。 */
const REQUESTER_3024_ID = "requester-3024";
const REQUESTER_3024_PHONE = "+642100282600";
const OPERATOR_3024_ID = "operator-3024";
const OPERATOR_3024_PHONE = "+642100282601";
const FINANCE_3024_ID = "operator-3024-finance";
const FINANCE_3024_PHONE = "+642100282602";
/** refundRequester 确认时扣 Worker Reliability（#437）：每轮换新号。 */
const WORKER_3024_ID = `worker-3024-${RUN_KEY}`;
const WORKER_3024_PHONE = `+64210033${(parseInt(RUN_KEY, 36) % 1_000_000)
  .toString()
  .padStart(6, "0")}`;
const REWORK_JOB_TITLE_3024 = "E2E operator job dispute rework job";
/** 一次打回后 48 小时自动转入 Dispute 的单（#3327）：每轮带 RUN_KEY，
 *  共用库重跑时列表里按标题能唯一找到本轮这一行。 */
const AUTO_DISPUTE_JOB_TITLE_3327 = `E2E operator job auto dispute ${RUN_KEY}`;
const VERDICT_JOB_TITLE_3024 = "E2E operator job money verdict job";

/** 场景 ① 的事件表期望：六行（含 #3023 的打回行，相关人是发单方，#3327），
 *  Check-in 与凭证都没带定位。打回后没重交（走 Dispute），凭证快照与当前
 *  提交同刻，不补历史行。 */
const REWORK_EVENTS_3024: EventTableExpectation = {
  labels: {
    en: [
      "Grab",
      "Checked in",
      "Completion evidence submitted",
      "Rework requested",
      "Dispute raised",
      "Rework ordered",
    ],
    "zh-CN": ["抢单", "到场签到", "提交完工凭证", "打回", "Dispute 提交", "返工指令"],
  },
  persons: {
    en: [
      "E2E Worker B",
      "E2E Worker B",
      "E2E Worker B",
      // 打回的相关人是发单方（#3327）。
      "E2E Requester",
      "E2E Worker B",
      "E2E Operator 3024",
    ],
    "zh-CN": [
      "E2E Worker B",
      "E2E Worker B",
      "E2E Worker B",
      // 打回的相关人是发单方（#3327）。
      "E2E Requester",
      "E2E Worker B",
      "E2E Operator 3024",
    ],
  },
  details: {
    en: [
      "—",
      EVIDENCE_NO_LOCATION.en,
      EVIDENCE_NO_LOCATION.en,
      REJECT_ONCE_REASON,
      "—",
      "—",
    ],
    "zh-CN": [
      "—",
      EVIDENCE_NO_LOCATION["zh-CN"],
      EVIDENCE_NO_LOCATION["zh-CN"],
      REJECT_ONCE_REASON,
      "—",
      "—",
    ],
  },
};

/** 场景 ② 的事件表期望：八行（含 #3023 的打回行，相关人是发单方，#3327），
 *  末三行是裁决链（提交 → 确认 → 生效）。打回后没重交（走 Dispute），
 *  凭证快照与当前提交同刻，不补历史行。 */
const VERDICT_EVENTS_3024: EventTableExpectation = {
  labels: {
    en: [
      "Grab",
      "Checked in",
      "Completion evidence submitted",
      "Rework requested",
      "Dispute raised",
      "Verdict submitted",
      "Verdict confirmed",
      "Dispute resolved",
    ],
    "zh-CN": [
      "抢单",
      "到场签到",
      "提交完工凭证",
      "打回",
      "Dispute 提交",
      "裁决提交",
      "财务确认",
      "裁决生效",
    ],
  },
  persons: {
    en: [
      "E2E Worker 3024",
      "E2E Worker 3024",
      "E2E Worker 3024",
      // 打回的相关人是发单方（#3327）。
      "E2E Requester",
      "E2E Worker 3024",
      "E2E Operator 3024",
      "E2E Finance 3024",
      // Dispute resolved 的相关人是确认裁决的 finance 运营（R5-19，#3366）。
      "E2E Finance 3024",
    ],
    "zh-CN": [
      "E2E Worker 3024",
      "E2E Worker 3024",
      "E2E Worker 3024",
      // 打回的相关人是发单方（#3327）。
      "E2E Requester",
      "E2E Worker 3024",
      "E2E Operator 3024",
      "E2E Finance 3024",
      // Dispute resolved 的相关人是确认裁决的 finance 运营（R5-19，#3366）。
      "E2E Finance 3024",
    ],
  },
  details: {
    en: [
      "—",
      EVIDENCE_NO_LOCATION.en,
      EVIDENCE_NO_LOCATION.en,
      REJECT_ONCE_REASON,
      "—",
      "—",
      "—",
      "—",
    ],
    "zh-CN": [
      "—",
      EVIDENCE_NO_LOCATION["zh-CN"],
      EVIDENCE_NO_LOCATION["zh-CN"],
      REJECT_ONCE_REASON,
      "—",
      "—",
      "—",
      "—",
    ],
  },
};

let operatorState3024: StorageState;
let reworkJob3024: Job | undefined;
let verdictJob3024: Job | undefined;

test.describe.serial("运营 Job 详情页事件记录：Dispute 与返修申请（#3024）", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    const requester = await ensureUser({
      id: REQUESTER_3024_ID,
      phone: REQUESTER_3024_PHONE,
      role: "requester",
      // 打回行的相关人是发单方（#3327）：不带姓名的账号按 #1396 口径
      // 显示 id 本身，断言就没法核对「显示的是发单方」了。
      displayName: "E2E Requester",
    });
    await ensureUser({
      id: WORKER_B_ID,
      phone: WORKER_B_PHONE,
      role: "worker",
      displayName: "E2E Worker B",
    });
    await ensureUser({
      id: WORKER_3024_ID,
      phone: WORKER_3024_PHONE,
      role: "worker",
      displayName: "E2E Worker 3024",
    });
    await ensureUser({
      id: OPERATOR_3024_ID,
      phone: OPERATOR_3024_PHONE,
      role: "operator",
      operatorPermission: "general",
      displayName: "E2E Operator 3024",
    });
    await ensureUser({
      id: FINANCE_3024_ID,
      phone: FINANCE_3024_PHONE,
      role: "operator",
      operatorPermission: "finance",
      displayName: "E2E Finance 3024",
    });

    // 场景 ①：发布 → Grab + 签到 → 交证据 → Requester 打回一次 → Worker
    // 发起 Dispute → Operator 下 Rework（disputed → rejected，留痕在
    // reworkOrderedAt/By，disputedAt 保留给「Dispute 提交」行）。
    reworkJob3024 = await publishE2eJob(requester.id, REWORK_JOB_TITLE_3024);
    const rework = await grabAndCheckIn(WORKER_B_ID, reworkJob3024.id);
    await submitEvidence(WORKER_B_ID, rework.id);
    await rejectOnce(requester.id, rework.id);
    await raiseE2eDisputeWithPhoto(WORKER_B_ID, rework.id);
    // 留痕钉住时间线两行的数据来源：返工指令取 reworkOrderedAt/By，
    // Dispute 提交的时刻取 Assignment.disputedAt（Rework 保留不清零）。
    const reworkRecord = await orderRework(OPERATOR_3024_ID, rework.id);
    expect(reworkRecord.reworkOrderedBy).toBe(OPERATOR_3024_ID);
    expect(reworkRecord.reworkOrderedAt).toBeInstanceOf(Date);
    const reworkAssignment = await repo.getAssignment(rework.id);
    expect(reworkAssignment?.disputedAt).toBeInstanceOf(Date);

    // 场景 ②：同一条打回链走完后，general 提交 refundRequester 裁决、
    // finance 确认（确认人 ≠ 提交人）：confirmedAt 与 resolvedAt 同一笔
    // 写入，Assignment 保持 disputed 但已结案。
    verdictJob3024 = await publishE2eJob(requester.id, VERDICT_JOB_TITLE_3024);
    const verdict = await grabAndCheckIn(WORKER_3024_ID, verdictJob3024.id);
    await submitEvidence(WORKER_3024_ID, verdict.id);
    await rejectOnce(requester.id, verdict.id);
    await raiseE2eDisputeWithPhoto(WORKER_3024_ID, verdict.id);
    await submitMoneyVerdict(OPERATOR_3024_ID, verdict.id, {
      kind: "refundRequester",
    });
    // 留痕钉住末三行的数据来源：提交人、确认人与结案时刻（= 确认时刻）。
    const verdictRecord = await confirmMoneyVerdict(FINANCE_3024_ID, verdict.id);
    expect(verdictRecord.submittedBy).toBe(OPERATOR_3024_ID);
    expect(verdictRecord.confirmedBy).toBe(FINANCE_3024_ID);
    expect(verdictRecord.resolvedAt).toBeInstanceOf(Date);

    operatorState3024 = await loginAndSaveState(
      browser,
      OPERATOR_3024_PHONE,
      "/operator/jobs",
    );
  });

  test("general Operator：Dispute 提交与返工指令两行显示发起 Worker 与下令运营（中英）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: operatorState3024 },
      async (page) => {
        await expectEventRowsTableBothLangs(
          page,
          `/operator/jobs/${reworkJob3024!.id}`,
          REWORK_EVENTS_3024,
        );
      },
    );
  });

  test("general Operator：一次打回后 48 小时自动转入的 Dispute，列表来源列是系统自动，Worker 发起的仍是其他（中英，#3327）", async ({
    browser,
  }) => {
    // 造数：打回一次后把打回时刻挪到 48 小时窗口外，推进一次（不派发
    // 退款的 marketplace().advanceToNow()，只跑内置到期规则），
    // autoDisputeDue 把它转成 disputed、raisedBy 为空。
    const autoJob = await publishE2eJob(REQUESTER_3024_ID, AUTO_DISPUTE_JOB_TITLE_3327);
    const assignment = await grabAndCheckIn(WORKER_3024_ID, autoJob.id);
    await submitEvidence(WORKER_3024_ID, assignment.id);
    await rejectOnce(REQUESTER_3024_ID, assignment.id);
    const backdated = await pool.query(
      "update assignments set rejections = jsonb_set(rejections, '{0,rejectedAt}', to_jsonb($2::text)) where id = $1",
      [assignment.id, new Date(Date.now() - REWORK_WINDOW_MS - 60_000).toISOString()],
    );
    expect(backdated.rowCount).toBe(1);
    await marketplace().advanceToNow();
    expect((await repo.getAssignment(assignment.id))?.status).toBe("disputed");

    await withContext(
      browser,
      { viewport: DESKTOP, storageState: operatorState3024 },
      async (page) => {
        const originOf = (title: string) =>
          page
            .getByRole("table")
            .locator("tbody tr")
            .filter({ hasText: title })
            .locator("td:nth-child(4)");
        await page.goto("/operator/disputes");
        await switchLang(page, "en", "/operator/disputes");
        await expect(originOf(AUTO_DISPUTE_JOB_TITLE_3327)).toHaveText(
          "System (auto after 48h)",
        );
        // 场景 ① 是 Worker 发起后下了 Rework 的单：来源仍是 Other。
        await expect(originOf(REWORK_JOB_TITLE_3024)).toHaveText("Other");
        await switchLang(page, "zh-CN", "/operator/disputes");
        await page.goto("/operator/disputes");
        await expect(originOf(AUTO_DISPUTE_JOB_TITLE_3327)).toHaveText(
          "系统自动（打回 48 小时后）",
        );
        await expect(originOf(REWORK_JOB_TITLE_3024)).toHaveText("其他");
      },
    );
  });

  test("general Operator：资金裁决经财务确认后依次显示裁决提交、财务确认、裁决生效（中英）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: operatorState3024 },
      async (page) => {
        await expectEventRowsTableBothLangs(
          page,
          `/operator/jobs/${verdictJob3024!.id}`,
          VERDICT_EVENTS_3024,
        );
      },
    );
  });

  // #3366 验收标准 3：运营后台 1440×900 截图（裁决单同时带打回行与裁决
  // 链，一张图同时证明打回相关人与裁决生效相关人两处修正）。手机档的
  // 存档沿用各 describe 的「两机型中英截图」用例。
  test("1440×900 中英文截图：打回与裁决链相关人（#3366）", async (
    { browser },
    testInfo,
  ) => {
    test.setTimeout(300_000);
    const viewport = { width: 1440, height: 900 };
    for (const lang of LANGS) {
      await withContext(
        browser,
        { viewport, storageState: operatorState3024 },
        async (page) => {
          const jobPath = `/operator/jobs/${verdictJob3024!.id}`;
          await page.goto(jobPath);
          await switchLang(page, lang, jobPath);
          await expectEventRowsTable(page, lang, VERDICT_EVENTS_3024);
          const section = page
            .getByRole("heading", { level: 2, name: HEADING[lang], exact: true })
            .locator("..");
          await section
            .getByRole("table")
            .locator("tbody tr")
            .first()
            .scrollIntoViewIfNeeded();
          const file = testInfo.outputPath(
            `3366-verdict-1440-${lang}-operator-job.png`,
          );
          await page.screenshot({ path: file });
          const size = await pngSize(file);
          expect(size.width, file).toBe(viewport.width);
          expect(size.height, file).toBe(viewport.height);
          await testInfo.attach(`3366-verdict-1440-${lang}`, {
            path: file,
            contentType: "image/png",
          });
        },
      );
    }
  });
});

// R5-03（#3023）：已验收、带打回的单。两名 Worker 都每轮换号：D 是
// No-show 扣分；E 是打回 / 验收这一棒——打回与验收不扣 Worker 的分，
// 但固定号复用 Worker B 会让它带着 #2821 场景留下的 in-progress 接单
//（那张单的窗被 SQL 挪到 [now+2h, now+3h] 后停在场），与本单被挪宽的
// 窗重叠，grab 会被 timeWindowOverlap 拦下。手动验收在重交后立刻做：
// 72 小时窗口内 → 手动，相关人是发单方；自动验收的推断由
// app/operator/job-event-timeline.test.ts 覆盖（造一张超窗的单要等
// 72 小时或改库，e2e 不重复）。
const REQUESTER_3023_ID = "requester-3023";
const REQUESTER_3023_PHONE = "+642100302300";
const WORKER_D_ID = `worker-3023d-${RUN_KEY}`;
const WORKER_D_PHONE = `+64210030${(parseInt(RUN_KEY, 36) % 1_000_000)
  .toString()
  .padStart(6, "0")}`;
const WORKER_E_ID = `worker-3023e-${RUN_KEY}`;
const WORKER_E_PHONE = `+64210032${(parseInt(RUN_KEY, 36) % 1_000_000)
  .toString()
  .padStart(6, "0")}`;
const ACCEPTANCE_JOB_TITLE = "E2E operator job acceptance job";

/** 行序：grab D → No-show D → 重新放出 → grab E → Check-in E →
 *  提交凭证（打回快照补出的历史行，#3327）→ 打回（相关人是发单方，
 *  #3327）→ 重交 → 验收。同一 Assignment 提交两次各带序号（#3422，
 *  按 Assignment 编：第 1 次是打回快照补出的历史行）。 */
const ACCEPTANCE_LABELS = {
  en: [
    "Grab",
    "No-show",
    "Reopened for grabbing",
    "Grab",
    "Checked in",
    "Completion evidence submitted (#1)",
    "Rework requested",
    "Completion evidence submitted (#2)",
    "Accepted",
  ],
  "zh-CN": [
    "抢单",
    "已判定 No-show",
    "重新放出",
    "抢单",
    "到场签到",
    "提交完工凭证（第 1 次）",
    "打回",
    "提交完工凭证（第 2 次）",
    "验收",
  ],
} as const;
const ACCEPTANCE_PERSONS = [
  "E2E Worker D",
  "E2E Worker D",
  // 重新放出的操作人是发布人（R5-03：不再留空）。
  "E2E Requester",
  "E2E Worker E",
  "E2E Worker E",
  // 历史凭证行是打回前的那次提交（#3327）。
  "E2E Worker E",
  // 打回的相关人是发单方（#3327）。
  "E2E Requester",
  "E2E Worker E",
  // 手动验收的相关人是发单方。
  "E2E Requester",
];
const ACCEPTANCE_DETAILS = {
  en: [
    "—",
    "—",
    "—",
    "—",
    EVIDENCE_NO_LOCATION.en,
    // 历史凭证行不带定位（#3327：打回快照里只有时刻），定位列显示
    // 占位「—」；重交行（当前提交）才带「未提供定位」。
    "—",
    // 打回行详情列是打回理由原文（#3319，仅运营可见）。
    REJECT_ONCE_REASON,
    EVIDENCE_NO_LOCATION.en,
    "—",
  ],
  "zh-CN": [
    "—",
    "—",
    "—",
    "—",
    EVIDENCE_NO_LOCATION["zh-CN"],
    "—",
    // 理由是用户内容，zh-CN 界面也显示原文、不翻译。
    REJECT_ONCE_REASON,
    EVIDENCE_NO_LOCATION["zh-CN"],
    "—",
  ],
} as const;

/** Job 卡片 Status 行（#3319）：已验收单显示「已验收」，不是 Job 状态 Grabbed。 */
const JOB_CARD = {
  heading: { en: "Job", "zh-CN": "工单信息" },
  status: { en: "Status", "zh-CN": "状态" },
  accepted: { en: "Accepted", "zh-CN": "已验收" },
  grabbed: { en: "Grabbed", "zh-CN": "已抢单" },
} as const;

/** Job 卡片里 Status 这一行的值：标题圈定卡片，标签单元格的相邻值单元格。 */
async function expectJobCardStatus(
  page: Page,
  lang: (typeof LANGS)[number],
): Promise<void> {
  const card = page
    .getByRole("heading", { level: 2, name: JOB_CARD.heading[lang], exact: true })
    .locator("..");
  await expect(card).toHaveCount(1);
  const label = card.getByText(JOB_CARD.status[lang], { exact: true });
  await expect(label).toHaveCount(1);
  const value = label.locator("xpath=following-sibling::span");
  await expect(value).toHaveText(JOB_CARD.accepted[lang]);
  await expect(value).not.toHaveText(JOB_CARD.grabbed[lang]);
}

function acceptanceExpected(lang: (typeof LANGS)[number]): EventExpectation {
  return {
    labels: ACCEPTANCE_LABELS[lang],
    persons: ACCEPTANCE_PERSONS,
    details: ACCEPTANCE_DETAILS[lang],
  };
}

test.describe.serial("运营 Job 详情页事件记录：验收与打回（R5-03，#3023）", () => {
  let operatorState3023: StorageState;
  let financeState3023: StorageState;
  let acceptanceJob: Job | undefined;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    const requester = await ensureUser({
      id: REQUESTER_3023_ID,
      phone: REQUESTER_3023_PHONE,
      role: "requester",
      displayName: "E2E Requester",
    });
    await ensureUser({
      id: WORKER_D_ID,
      phone: WORKER_D_PHONE,
      role: "worker",
      displayName: "E2E Worker D",
    });
    await ensureUser({
      id: WORKER_E_ID,
      phone: WORKER_E_PHONE,
      role: "worker",
      displayName: "E2E Worker E",
    });
    await ensureUser({
      phone: OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    await ensureUser({
      phone: FINANCE_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });

    // 发布 → Worker D Grab → 窗口挪到过去跑判定 → No-show（造数同
    // #2821 场景）→ Requester 重新放出（reopenedAt 落库）。
    acceptanceJob = await publishE2eJob(
      requester.id,
      ACCEPTANCE_JOB_TITLE,
      "general-repair",
    );
    const grabbedD = await grab(WORKER_D_ID, acceptanceJob.id);
    const moved = await pool.query(
      "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
      [acceptanceJob.id],
    );
    expect(moved.rowCount).toBe(1);
    await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
    const judged = await repo.getAssignment(grabbedD.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeInstanceOf(Date);
    const reopened = await marketplace().reopenAfterNoShow(
      requester.id,
      acceptanceJob.id,
    );
    expect(reopened.status).toBe("open");

    // Worker E 再抢 → Check-in（不带定位）→ 提交凭证 → 打回一次 →
    // Rework 重交 → 手动验收。
    const grabbedB = await grab(WORKER_E_ID, acceptanceJob.id);
    const checkedIn = await checkIn(WORKER_E_ID, grabbedB.id);
    expect(checkedIn.status).toBe("checkedIn");
    const withEvidence = await submitEvidence(WORKER_E_ID, grabbedB.id);
    expect(withEvidence.status).toBe("evidenceSubmitted");
    const rejected = await rejectOnce(requester.id, grabbedB.id);
    expect(rejected.status).toBe("rejected");
    expect(rejected.rejections).toHaveLength(1);
    const resubmitted = await submitEvidence(WORKER_E_ID, grabbedB.id);
    expect(resubmitted.status).toBe("evidenceSubmitted");
    const accepted = await acceptAssignment(requester.id, grabbedB.id);
    expect(accepted.status).toBe("accepted");
    expect(accepted.acceptedAt).toBeInstanceOf(Date);

    operatorState3023 = await loginAndSaveState(
      browser,
      OPERATOR_PHONE,
      "/operator/jobs",
    );
    financeState3023 = await loginAndSaveState(
      browser,
      FINANCE_PHONE,
      "/operator/jobs",
    );
  });

  test("general Operator：打回（带理由）、验收、重新放出按行断言，Status 是已验收（中英）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: operatorState3023 },
      async (page) => {
        const jobPath = `/operator/jobs/${acceptanceJob!.id}`;
        await page.goto(jobPath);
        await switchLang(page, "en", jobPath);
        await expectEventTable(page, "en", acceptanceExpected("en"));
        await expectJobCardStatus(page, "en");
        await switchLang(page, "zh-CN", jobPath);
        await page.goto(jobPath);
        await expectEventTable(page, "zh-CN", acceptanceExpected("zh-CN"));
        await expectJobCardStatus(page, "zh-CN");
      },
    );
  });

  test("finance Operator：同样看到验收与打回（ADR 0006：非资金功能不区分档位）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: financeState3023 },
      async (page) => {
        const jobPath = `/operator/jobs/${acceptanceJob!.id}`;
        await page.goto(jobPath);
        await switchLang(page, "en", jobPath);
        await expectEventTable(page, "en", acceptanceExpected("en"));
      },
    );
  });

  test("两机型中英截图：事件记录区块存档，页面不横向溢出", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(300_000);
    for (const device of DEVICES) {
      for (const lang of LANGS) {
        await withContext(
          browser,
          {
            viewport: device.viewport,
            storageState: operatorState3023,
            deviceScaleFactor: device.dpr,
          },
          async (page) => {
            const jobPath = `/operator/jobs/${acceptanceJob!.id}`;
            await page.goto(jobPath);
            await switchLang(page, lang, jobPath);
            await expect(page.locator("html")).toHaveAttribute("lang", lang);
            const section = page
              .getByRole("heading", {
                level: 2,
                name: HEADING[lang],
                exact: true,
              })
              .locator("..");
            await expect(section).toHaveCount(1);
            await expect(section.getByRole("table")).toBeHidden();
            const items = section.getByRole("listitem");
            const rows = acceptanceExpected(lang);
            await expect(items).toHaveCount(rows.labels.length);
            for (let index = 0; index < rows.labels.length; index += 1) {
              await expect(items.nth(index)).toContainText(
                rows.labels[index]!,
              );
              // 相关人在手机列表里不用横滑就看得到（R5-03 报的就是
              // 「重新放出」相关人为空，见 D/shots/44 / 48）。
              await expect(items.nth(index)).toContainText(
                rows.persons[index]!,
              );
            }
            await items.first().scrollIntoViewIfNeeded();
            await expect(items.first()).toBeInViewport();
            const overflow = await page.evaluate(() => {
              const main = document.querySelector("main");
              const list = [...document.querySelectorAll("ul")].find(
                (ul) => ul.className.includes("md:hidden"),
              );
              return {
                doc:
                  document.documentElement.scrollWidth > window.innerWidth,
                main:
                  main !== null && main.scrollWidth > main.clientWidth,
                list:
                  list === undefined ||
                  list.scrollWidth > list.clientWidth,
              };
            });
            expect(overflow.list, `${device.key} ${lang}: 事件列表溢出`).toBe(
              false,
            );
            expect(overflow.doc, `${device.key} ${lang}: 页面横向溢出`).toBe(
              false,
            );
            expect(
              overflow.main,
              `${device.key} ${lang}: main 横向溢出`,
            ).toBe(false);
            const file = testInfo.outputPath(
              `accept-3023-${device.key}-${lang}-operator-job.png`,
            );
            await page.screenshot({ path: file });
            const size = await pngSize(file);
            // 出图尺寸 = 视口 × DPR（四舍五入，写法同 refund-notification）。
            expect(size.width, file).toBe(
              Math.round(device.viewport.width * device.dpr),
            );
            expect(size.height, file).toBe(
              Math.round(device.viewport.height * device.dpr),
            );
            await testInfo.attach(
              `accept-3023-${device.key}-${lang}-operator-job`,
              { path: file, contentType: "image/png" },
            );
          },
        );
      }
    }
  });
});

// #3050（#3015 3/4）：开始前放弃时 #3048 把该 Assignment 已付的 Variation
// 三项退给发单方，运营事件记录的那次「放弃」行带上三项与合计。同一张单
// 两次开始前放弃：Worker A 抢单 → 签到（helper 把窗口挪到开工前 30 分钟，
// 放弃落在 24 小时内档）→ 提 Variation NZ$40 → 发单方批准并付款（e2e 夹具
// 即时到账）→ 放弃（有退款）；Worker B 再抢 → 放弃（无退款）。退款分录
// 的 at 与 A 的 abandonedAt 相同，B 那行不得串到金额。两名 Worker 都扣
// Reliability，每轮换号（号段同上文的写法）。
const REQUESTER_3050_ID = "requester-3050";
const REQUESTER_3050_PHONE = "+642100305000";
const OPERATOR_3050_PHONE = "+642100305001";
const WORKER_3050A_ID = `worker-3050a-${RUN_KEY}`;
const WORKER_3050A_PHONE = `+64210034${(parseInt(RUN_KEY, 36) % 1_000_000)
  .toString()
  .padStart(6, "0")}`;
const WORKER_3050B_ID = `worker-3050b-${RUN_KEY}`;
const WORKER_3050B_PHONE = `+64210035${(parseInt(RUN_KEY, 36) % 1_000_000)
  .toString()
  .padStart(6, "0")}`;
// 标题带本轮键：列表里点进详情时链接名唯一（重跑会留下同名旧单）。
const VARIATION_ABANDON_JOB_TITLE = `E2E operator job variation abandon ${RUN_KEY}`;
const VARIATION_AMOUNT_CENTS = 4000;
/** A 那次放弃行的详情：分档 · 三项 · 合计（费率按发布时的全局费率：
 *  追加平台服务费 5% = NZ$2.00，追加支付手续费 NZ$1.43）。 */
const ABANDON_WITH_REFUND_EN =
  "Less than 24 hours before the time window · Variation amount refund NZ$40.00 · Variation Service Fee refund NZ$2.00 · Variation Payment Fee refund NZ$1.43 · Total refund NZ$43.43";

test.describe.serial("运营 Job 详情页事件记录：放弃带 Variation 退款（#3050）", () => {
  let operatorState3050: StorageState;
  let variationJob: Job | undefined;
  let workerAName = "";
  let workerBName = "";

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    const requester = await ensureUser({
      id: REQUESTER_3050_ID,
      phone: REQUESTER_3050_PHONE,
      role: "requester",
      displayName: "E2E Requester 3050",
    });
    const workerA = await ensureUser({
      id: WORKER_3050A_ID,
      phone: WORKER_3050A_PHONE,
      role: "worker",
      displayName: `E2E Worker 3050A ${RUN_KEY}`,
    });
    const workerB = await ensureUser({
      id: WORKER_3050B_ID,
      phone: WORKER_3050B_PHONE,
      role: "worker",
      displayName: `E2E Worker 3050B ${RUN_KEY}`,
    });
    workerAName = workerA.displayName!;
    workerBName = workerB.displayName!;
    await ensureUser({
      phone: OPERATOR_3050_PHONE,
      role: "operator",
      operatorPermission: "general",
    });

    variationJob = await publishE2eJob(
      requester.id,
      VARIATION_ABANDON_JOB_TITLE,
    );
    const first = await grab(workerA.id, variationJob.id);
    await checkIn(workerA.id, first.id);
    await proposeVariation(workerA.id, first.id, {
      amount: VARIATION_AMOUNT_CENTS,
      note: "Extra fence paling",
    });
    await approveVariationE2e(requester.id, first.id);
    const abandonedA = await abandon(workerA.id, first.id);
    expect(abandonedA.status).toBe("withdrawn");
    expect(abandonedA.abandonedAt).toBeInstanceOf(Date);

    const second = await grab(workerB.id, variationJob.id);
    const abandonedB = await abandon(workerB.id, second.id);
    expect(abandonedB.status).toBe("withdrawn");
    expect(abandonedB.abandonedAt).toBeInstanceOf(Date);

    // 数据形状先钉住：三条退款分录都记在 A 的 abandonedAt（时间线按
    // at === abandonedAt 归属），B 的放弃没有退款分录。
    const refunds = (await repo.listLedgerEntries()).filter(
      (entry) =>
        entry.jobId === variationJob!.id &&
        [
          ABANDONMENT_VARIATION_MEMO,
          ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
          ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
        ].includes(entry.memo),
    );
    expect(
      refunds.map((entry) => [entry.memo, entry.amount]).sort(),
    ).toEqual(
      [
        [ABANDONMENT_VARIATION_MEMO, 4000],
        [ABANDONMENT_VARIATION_SERVICE_FEE_MEMO, 200],
        [ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO, 143],
      ].sort(),
    );
    for (const entry of refunds) {
      expect(entry.at.getTime()).toBe(abandonedA.abandonedAt!.getTime());
    }

    operatorState3050 = await loginAndSaveState(
      browser,
      OPERATOR_3050_PHONE,
      "/operator/jobs",
    );
  });

  test("general Operator：从列表点进详情，A 的放弃行带三项与合计，B 的放弃行只有分档", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: operatorState3050 },
      async (page) => {
        await page.goto("/operator/jobs");
        await switchLang(page, "en", "/operator/jobs");
        await page
          .getByRole("link", { name: VARIATION_ABANDON_JOB_TITLE, exact: true })
          .filter({ visible: true })
          .click();
        await expect(page).toHaveURL(`/operator/jobs/${variationJob!.id}`);

        // 桌面视口只显示表格（窄屏那份 <p> 列表 md:hidden），只认可见行。
        const section = page
          .getByRole("heading", { level: 2, name: HEADING.en, exact: true })
          .locator("..");
        await expect(section).toHaveCount(1);
        const abandonRows = section
          .locator("tbody tr")
          .filter({ visible: true })
          .filter({
            has: page.locator("td:nth-child(1)", { hasText: /^Abandoned$/ }),
          });
        await expect(abandonRows).toHaveCount(2);

        const rowA = abandonRows.filter({
          has: page.locator("td:nth-child(3)", { hasText: workerAName }),
        });
        await expect(rowA).toHaveCount(1);
        await expect(rowA.locator("td:nth-child(4)")).toHaveText(
          ABANDON_WITH_REFUND_EN,
        );

        // B 的放弃行：先钉住行存在且唯一、详情就是分档，再做否定断言。
        const rowB = abandonRows.filter({
          has: page.locator("td:nth-child(3)", { hasText: workerBName }),
        });
        await expect(rowB).toHaveCount(1);
        const detailB = rowB.locator("td:nth-child(4)");
        await expect(detailB).toHaveText(ABANDON_SEVERITY.en);
        await expect(detailB).not.toContainText("refund");
        await expect(detailB).not.toContainText("NZ$");
      },
    );
  });
});

// #3797 拆 2（#3928，ACC-021）：企业单成员 A 打回、成员 B 验收。Job 的
// requesterId 是 orgId（ADR 0007），动手的成员另外记在打回记录的
// rejectedBy（#3927）和 Assignment 的 acceptedBy 上，运营详情的两行相关人
// 各是「成员显示名 · 企业名」。两名成员都是本场景现建的普通 Member，
// 发布人是管理员 requester-1：两行不是同一个人，也都不是发布人。成员用
// 固定号段 + ensureUser 查重复用；Worker 每轮换号（同 R5-03 的 Worker E）：
// 上一轮中途断掉时，固定号还带着进行中的接单，窗口重叠会让 grab 被拒。
const ORG_MEMBER_A_ID = "org-member-3928a";
const ORG_MEMBER_A_PHONE = "+642100392800";
const ORG_MEMBER_B_ID = "org-member-3928b";
const ORG_MEMBER_B_PHONE = "+642100392801";
const ORG_ACCEPTANCE_WORKER_ID = `worker-3928-${RUN_KEY}`;
const ORG_ACCEPTANCE_WORKER_PHONE = `+64210038${(parseInt(RUN_KEY, 36) % 1_000_000)
  .toString()
  .padStart(6, "0")}`;
const ORG_ACCEPTANCE_NAME = "E2E Org Acceptance Ltd";
const ORG_ACCEPTANCE_JOB_TITLE = "E2E operator job org acceptance job";
/** 两行的事件列文案：打回、验收。 */
const ORG_ACTOR_EVENT_LABELS = {
  en: ["Rework requested", "Accepted"],
  "zh-CN": ["打回", "验收"],
} as const;

/** #3733 验收标准 3 点名的截图视口（#3798）。 */
const WIDE: Viewport = { width: 1440, height: 900 };

/** 事件记录区块：区块标题圈定卡片。调用方负责断言它唯一。 */
function eventsSection(page: Page, lang: Lang): Locator {
  return page
    .getByRole("heading", { level: 2, name: HEADING[lang], exact: true })
    .locator("..");
}

/** 区块里事件列文案等于 event 的行（桌面视口只显示表格；写法同
 *  main-flow 的 #3927 用例）。调用方负责断言行存在且唯一。 */
function eventRows(page: Page, lang: Lang, event: string): Locator {
  return eventsSection(page, lang)
    .locator("tbody tr")
    .filter({
      has: page.getByRole("cell", { name: event, exact: true }),
    });
}

/** 企业单两行的相关人格（第 3 列）：先钉住每行存在且唯一再取格。 */
async function expectOrgActorPersons(
  page: Page,
  lang: Lang,
  persons: { rework: string; accepted: string },
): Promise<void> {
  await expect(eventsSection(page, lang)).toHaveCount(1);
  const [reworkEvent, acceptedEvent] = ORG_ACTOR_EVENT_LABELS[lang];
  const reworkPerson = eventRows(page, lang, reworkEvent).locator(
    "td:nth-child(3)",
  );
  const acceptedPerson = eventRows(page, lang, acceptedEvent).locator(
    "td:nth-child(3)",
  );
  await expect(reworkPerson).toHaveCount(1);
  await expect(acceptedPerson).toHaveCount(1);
  await expect(reworkPerson).toHaveText(persons.rework);
  await expect(acceptedPerson).toHaveText(persons.accepted);
}

test.describe.serial("运营 Job 详情页事件记录：企业单成员 A 打回、成员 B 验收（#3928，ACC-021）", () => {
  let operatorState3928: StorageState;
  let orgAcceptanceJob: Job | undefined;
  /** 两行相关人的期望文案：「成员显示名 · 企业名」。 */
  let orgPersons = { rework: "", accepted: "" };

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    const memberA = await ensureUser({
      id: ORG_MEMBER_A_ID,
      phone: ORG_MEMBER_A_PHONE,
      role: "requester",
      displayName: "E2E Org Member A",
    });
    const memberB = await ensureUser({
      id: ORG_MEMBER_B_ID,
      phone: ORG_MEMBER_B_PHONE,
      role: "requester",
      displayName: "E2E Org Member B",
    });
    const worker = await ensureUser({
      id: ORG_ACCEPTANCE_WORKER_ID,
      phone: ORG_ACCEPTANCE_WORKER_PHONE,
      role: "worker",
      displayName: "E2E Worker 3928",
    });
    await ensureUser({
      phone: OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    const organization = await seedE2eOrganization(ORG_ACCEPTANCE_NAME);
    orgPersons = {
      rework: `${memberA.displayName!} · ${organization.name}`,
      accepted: `${memberB.displayName!} · ${organization.name}`,
    };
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

    // 发布 → Worker Grab → Check-in → 提交凭证 → 成员 A 打回 → 重交 →
    // 成员 B 手动验收（提交后立刻 accept，在 72 小时窗口内）。
    orgAcceptanceJob = await publishE2eJob(
      organization.id,
      ORG_ACCEPTANCE_JOB_TITLE,
    );
    // 夹具以 orgId 直发、不写 publishedBy，运营详情据 publishedBy 才认出
    // 企业单（job-detail.ts）；生产里企业单发布时总会写它。这里补成管理员
    // requester-1（写法同 main-flow 的 #3927 用例）。
    const published = await pool.query(
      "update jobs set published_by = $1 where id = $2",
      ["requester-1", orgAcceptanceJob.id],
    );
    expect(published.rowCount).toBe(1);
    const grabbed = await grab(worker.id, orgAcceptanceJob.id);
    await checkIn(worker.id, grabbed.id);
    const submitted = await submitEvidence(worker.id, grabbed.id);
    expect(submitted.status).toBe("evidenceSubmitted");
    const rejected = await rejectOnce(organization.id, grabbed.id, memberA.id);
    expect(rejected.status).toBe("rejected");
    const resubmitted = await submitEvidence(worker.id, grabbed.id);
    expect(resubmitted.status).toBe("evidenceSubmitted");
    const accepted = await acceptAssignment(
      organization.id,
      grabbed.id,
      memberB.id,
    );
    expect(accepted.status).toBe("accepted");

    operatorState3928 = await loginAndSaveState(
      browser,
      OPERATOR_PHONE,
      "/operator/jobs",
    );
  });

  test("general Operator：打回行相关人是成员 A「显示名 · 企业名」，验收行是成员 B（中英）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: operatorState3928 },
      async (page) => {
        const jobPath = `/operator/jobs/${orgAcceptanceJob!.id}`;
        for (const lang of LANGS) {
          await page.goto(jobPath);
          await switchLang(page, lang, jobPath);
          await expectOrgActorPersons(page, lang, orgPersons);
        }
      },
    );
  });

  // #3733 验收标准 3 的企业单那两张（#3798）：1440×900 中英各一张事件记录
  // 区块的视口图。截之前把两行的相关人再断言一遍，图里就是断言过的内容。
  test("1440×900 中英文截图：企业单打回 / 验收相关人（#3798）", async (
    { browser },
    testInfo,
  ) => {
    test.setTimeout(300_000);
    for (const lang of LANGS) {
      await withContext(
        browser,
        { viewport: WIDE, storageState: operatorState3928 },
        async (page) => {
          const jobPath = `/operator/jobs/${orgAcceptanceJob!.id}`;
          await page.goto(jobPath);
          await switchLang(page, lang, jobPath);
          await expectOrgActorPersons(page, lang, orgPersons);
          const [reworkEvent, acceptedEvent] = ORG_ACTOR_EVENT_LABELS[lang];
          await takeShot(
            testInfo,
            `3798-org-actors-1440-${lang}-operator-job.png`,
            page,
            eventsSection(page, lang),
            [
              eventRows(page, lang, reworkEvent),
              eventRows(page, lang, acceptedEvent),
            ],
            { viewport: WIDE },
          );
        },
      );
    }
  });
});

// ---------------------------------------------------------------------------
// #3733 拆 4（#3798，CAN-025 / CAN-042）：无人抢单、到点过期的单。
//
// 「已过期」与过期退款两行（#3795）在 main-flow 的 #3795 用例里是直接打开
// 详情页断言的；这里照 #3733 的 Scenario 走入口：general Operator 从运营
// 工单列表点标题进详情，中英各走一遍，再给这张单截 1440×900 中英各一张。
//
// 造数：发布一张没人抢的单 → moveJobStartToPast 把 Time Window 挪到过去
// → advanceRefunds()（一次推进里先跑过期规则、再派发退款）。不用
// seed-demo 的 expired 单：那是开工后放弃（ADR 0004），不显示这两行。
//
// 账号用新号段 + ensureUser 查重复用；标题带 RUN_KEY：worker 重启会让
// beforeAll 在同一个共享库上重跑，这时再发一张新单，列表按标题找行不会
// 命中多行。本组必须是文件的最后一组（见文件头注释）。
// ---------------------------------------------------------------------------
/** #3798 固定账号：发布人不被扣分，Operator 是 general 档，跨轮复用。 */
const REQUESTER_3798_ID = "requester-3798";
const REQUESTER_3798_PHONE = "+642100379800";
const OPERATOR_3798_ID = "operator-3798";
const OPERATOR_3798_PHONE = "+642100379801";
const EXPIRED_JOB_TITLE_3798 = `E2E operator job expired 3798 ${RUN_KEY}`;
/** 过期整单退款的三条分录：Job 价格、Service Fee（ADR 0022）、支付手续
 *  费（ADR 0033），与详情页 expiredRefundAmounts 的取数同一口径。 */
const EXPIRED_REFUND_MEMOS_3798 = [
  "Refund Secured Amount",
  "Refund Service Fee",
  "Refund Payment Fee",
] as const;
/** 过期两行的文案：没有 Grab 过，表里只有这两行，相关人都是系统。 */
const EXPIRED_EVENTS_3798 = {
  labels: { en: ["Expired", "Expired refund"], "zh-CN": ["已过期", "过期退款"] },
  system: { en: "System", "zh-CN": "系统" },
} as const;
/** 工单列表上这张单的 Status 徽章（common.status.expired）。 */
const EXPIRED_STATUS_3798 = { en: "Expired", "zh-CN": "已过期" } as const;

/**
 * 过期两行的逐格断言（#3733 的可见结果 ①）：整表恰好两行、顺序是已过期
 * → 过期退款；两行相关人都是系统、时间非空；「已过期」行没有详情（占位
 *「—」），过期退款行的金额等于这张单三条全额退款分录的合计。退款行的状态
 * 文案随 Stripe 桩而定（全额退款 / 处理中），这里只断言金额。
 * 调用方保证已登录 Operator、停在这张单的详情页、界面语言是 lang。
 */
async function expectExpiredEventRows(
  page: Page,
  lang: Lang,
  refundTotal: number,
): Promise<void> {
  const section = eventsSection(page, lang);
  await expect(section).toHaveCount(1);
  const [expiredEvent, expiredRefundEvent] = EXPIRED_EVENTS_3798.labels[lang];
  const expiredRow = eventRows(page, lang, expiredEvent);
  const expiredRefundRow = eventRows(page, lang, expiredRefundEvent);
  // 先钉住两行各存在且唯一，下面按行取格才有对象。
  await expect(expiredRow).toHaveCount(1);
  await expect(expiredRefundRow).toHaveCount(1);
  const rows = section.locator("tbody tr");
  await expect(rows).toHaveCount(2);
  await expect(rows.locator("td:nth-child(1)")).toHaveText([
    expiredEvent,
    expiredRefundEvent,
  ]);
  for (const row of [expiredRow, expiredRefundRow]) {
    await expect(row.locator("td:nth-child(2)")).not.toBeEmpty();
    await expect(row.locator("td:nth-child(3)")).toHaveText(
      EXPIRED_EVENTS_3798.system[lang],
    );
  }
  await expect(expiredRow.locator("td:nth-child(4)")).toHaveText("—");
  await expect(expiredRefundRow.locator("td:nth-child(4)")).toContainText(
    formatNzd(refundTotal, lang),
  );
}

test.describe.serial("运营 Job 详情页事件记录：无人抢单到点过期的单（#3798，CAN-025 / CAN-042）", () => {
  let operatorState3798: StorageState;
  let expiredJob: Job | undefined;
  /** 三条全额退款分录的合计（分）：页面过期退款行金额的期望。 */
  let refundTotal3798 = 0;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    const requester = await ensureUser({
      id: REQUESTER_3798_ID,
      phone: REQUESTER_3798_PHONE,
      role: "requester",
    });
    await ensureUser({
      id: OPERATOR_3798_ID,
      phone: OPERATOR_3798_PHONE,
      role: "operator",
      operatorPermission: "general",
    });

    // 发布后没人 Grab；推进时过期规则判它到期（open、开始时间已过、托管
    // 净额等于价格），置 expired 并写退款分录（写法同 main-flow 的 #3795
    // 用例）。
    expiredJob = await publishE2eJob(requester.id, EXPIRED_JOB_TITLE_3798);
    await moveJobStartToPast(expiredJob.id);
    await advanceRefunds();
    expect((await repo.getJob(expiredJob.id))?.status).toBe("expired");

    // 资金形状先钉住（页面金额断言的依据）：三条退款分录各一条，退的
    // Job 价格就是整单价格；三条合计 = 页面过期退款行的金额。
    const refundMemos: readonly string[] = EXPIRED_REFUND_MEMOS_3798;
    const refunds = (await repo.listLedgerEntriesForJobs([expiredJob.id])).filter(
      (entry) => refundMemos.includes(entry.memo),
    );
    expect(refunds.map((entry) => entry.memo).sort()).toEqual(
      [...EXPIRED_REFUND_MEMOS_3798].sort(),
    );
    const secured = refunds.find(
      (entry) => entry.memo === EXPIRED_REFUND_MEMOS_3798[0],
    );
    expect(secured?.amount).toBe(expiredJob.price);
    refundTotal3798 = assertCents(
      refunds.reduce((sum, entry) => sum + entry.amount, 0),
    );

    operatorState3798 = await loginAndSaveState(
      browser,
      OPERATOR_3798_PHONE,
      "/operator/jobs",
    );
  });

  test("general Operator：从工单列表点进过期单，「已过期」行相关人是系统，过期退款行金额等于三条退款分录合计（中英）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: operatorState3798 },
      async (page) => {
        const jobPath = `/operator/jobs/${expiredJob!.id}`;
        for (const lang of LANGS) {
          // 入口：运营工单列表，标题链到详情页（#706）。中英各从列表走
          // 一遍，照 #3733 的 Scenario 从入口走到结果。
          await page.goto("/operator/jobs");
          await switchLang(page, lang, "/operator/jobs");
          // 桌面视口（≥ xl）列表是表格：先钉住这张单的行存在且唯一，
          // 行上的 Status 徽章是「已过期」。
          const row = page
            .getByRole("table")
            .getByRole("row")
            .filter({ hasText: EXPIRED_JOB_TITLE_3798 });
          await expect(row).toHaveCount(1);
          await expect(
            row.getByRole("cell", {
              name: EXPIRED_STATUS_3798[lang],
              exact: true,
            }),
          ).toHaveCount(1);
          await row
            .getByRole("link", { name: EXPIRED_JOB_TITLE_3798, exact: true })
            .click();
          await expect(page).toHaveURL(jobPath);
          await expectExpiredEventRows(page, lang, refundTotal3798);
        }
      },
    );
  });

  // #3733 验收标准 3 的过期单那两张（#3798）：截之前把两行再断言一遍。
  test("1440×900 中英文截图：过期单「已过期」与过期退款两行（#3798）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(300_000);
    for (const lang of LANGS) {
      await withContext(
        browser,
        { viewport: WIDE, storageState: operatorState3798 },
        async (page) => {
          const jobPath = `/operator/jobs/${expiredJob!.id}`;
          await page.goto(jobPath);
          await switchLang(page, lang, jobPath);
          await expectExpiredEventRows(page, lang, refundTotal3798);
          const [expiredEvent, expiredRefundEvent] =
            EXPIRED_EVENTS_3798.labels[lang];
          await takeShot(
            testInfo,
            `3798-expired-1440-${lang}-operator-job.png`,
            page,
            eventsSection(page, lang),
            [
              eventRows(page, lang, expiredEvent),
              eventRows(page, lang, expiredRefundEvent),
            ],
            { viewport: WIDE },
          );
        },
      );
    }
  });
});
