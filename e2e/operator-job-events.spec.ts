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
// No-show 撤销一行不在这张单上：申诉裁定要走 Operator UI（#2736 的
// no-show-overturned-display.spec 已覆盖裁定流程与 No-show 卡片），行的
// 渲染与编排由 app/operator/job-event-timeline.test.ts 与
// operator.jobs.$jobId.render.test.tsx 覆盖，本 spec 不重复。
//
// 造数走真实 Marketplace 命令（同 no-show-reopen-detail）：放弃与
// No-show 都扣 Reliability、7 天内 3 次要暂停（#897/#898），Worker A 每轮
// 跑都换一个新号（后缀取本轮毫秒的 36 进制），避免重跑把同一账号逼进
// 暂停期、Grab 被拒；其余账号不扣分，固定号段 + ensureUser 查重复用
//（写法同 no-show-overturned-display 的号段隔离）。
import { expect, test, type Browser, type BrowserContext, type Page, type TestInfo } from "@playwright/test";

import { FakeNotifier } from "../app/core/fakes";
import { locationCheck } from "../app/core/location-check";
import { noShowRule } from "../app/core/no-show-rule";
import type { Job, OperatorPermission, User, UserRole } from "../app/core/ports";

import { marketplace, pool, repo } from "./support/db";
import { abandon, checkIn, grab, publishE2eJob, submitEvidence } from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";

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
  "—",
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
  { key: "iphone15", viewport: IPHONE_15 },
  { key: "pixel8", viewport: PIXEL_8 },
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

/**
 * login 的一层兜底（写法同 no-show-overturned-display）：发码有 60 秒
 * 限频（RESEND_INTERVAL_MS），worker 重启后的重跑会对同一号码再次发码、
 * 撞上一轮的 lastSentAt 返回 too_soon。等出窗口重试一次即可；其余错误
 * 原样抛。
 */
async function loginSoon(
  page: Page,
  phone: string,
  redirectTo: string,
): Promise<void> {
  try {
    await login(page, phone, redirectTo);
  } catch (error) {
    if (!String(error).includes("too_soon")) {
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 61_000));
    await login(page, phone, redirectTo);
  }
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
  options: { viewport: Viewport; storageState: StorageState },
  run: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext({
    viewport: options.viewport,
    storageState: options.storageState,
  });
  try {
    const page = await context.newPage();
    return await run(page);
  } finally {
    await context.close();
  }
}

/**
 * 事件记录表格的逐格断言：区块标题圈定卡片，表体 8 行 × 事件 / 时间 /
 * 相关人 / 详情四列——事件列整列文案（含顺序）、时间列逐格非空、相关人
 * 列与详情列整列文案。调用方保证已登录 Operator、停在 Job 详情页、
 * 界面语言是 lang。
 */
async function expectEventTable(
  page: Page,
  lang: (typeof LANGS)[number],
): Promise<void> {
  const section = page
    .getByRole("heading", { level: 2, name: HEADING[lang], exact: true })
    .locator("..");
  await expect(section).toHaveCount(1);
  const table = section.getByRole("table");
  await expect(table).toHaveCount(1);
  const rows = table.locator("tbody tr");
  await expect(rows).toHaveCount(LABELS[lang].length);
  await expect(rows.locator("td:nth-child(1)")).toHaveText(LABELS[lang]);
  for (let index = 0; index < LABELS[lang].length; index += 1) {
    await expect(rows.nth(index).locator("td:nth-child(2)")).not.toBeEmpty();
  }
  await expect(rows.locator("td:nth-child(3)")).toHaveText(PERSONS);
  await expect(rows.locator("td:nth-child(4)")).toHaveText(DETAILS[lang]);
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
