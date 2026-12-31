// 审计记录页场景 e2e（#3179）：运营从左侧导航进入审计记录页、看到按
// 时间倒序的列表、点操作人名字带上 actor= 筛选、标签可清除、按动作筛选
// 后的空状态；finance 运营看得到资金类记录（payout.run）而 general 在
// 服务端被排除；桌面 1440×900 下中英文各截一张整页图存 test-results。
// 门禁、查库次数、筛选解析等单点行为由 #3177 / #3178 的单测与 main-flow
// 覆盖，这里只串场景。
//
// 审计记录只能追加不能删：每个用例现生成专用 subject id（匹配页面解析
// 的 ^[A-Za-z0-9_-]{1,128}$），三条记录都挂在这个 id 下、断言全部限定
// 在 subject= 里，不依赖库里别的审计记录条数，重复运行互不干扰。账号
// （号段 +64210003179x，不与别的文件共用）建号前先查重：用例失败重试
// 会对同一个共享库重跑。列表按 occurred_at 倒序、同一时刻按随机 uuid，
// 两条非资金类必须分两次 record 并间隔 ≥50ms，先后才稳定可辨。
import { expect, test, type Page, type TestInfo } from "@playwright/test";

import { PostgresAuditLog } from "../app/db/postgres-audit-log";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { clickNav } from "./support/navigation";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";
import { pool, repo } from "./support/db";

const GENERAL = {
  id: "operator-3179-general",
  phone: "+642100031791",
  role: "operator",
  operatorPermission: "general",
  displayName: "Ops General 3179",
} as const;

const FINANCE = {
  id: "operator-3179-finance",
  phone: "+642100031792",
  role: "operator",
  operatorPermission: "finance",
  displayName: "Ops Finance 3179",
} as const;

const SHOT_OPERATOR = {
  id: "operator-3179-shots",
  phone: "+642100031793",
  role: "operator",
  operatorPermission: "general",
  displayName: "Ops Shots 3179",
} as const;

/** 记录的操作人：带 displayName，页面上名字是链接、可点成 actor 筛选。 */
const ACTOR_A = {
  id: "user-3179-a",
  phone: "+642100031794",
  role: "worker",
  displayName: "Audit Actor 3179 A",
} as const;

const ACTOR_B = {
  id: "user-3179-b",
  phone: "+642100031795",
  role: "requester",
  displayName: "Audit Actor 3179 B",
} as const;

/** 票面要求的 1440 宽桌面视口。 */
const DESKTOP = { width: 1440, height: 900 } as const;

/** 没设 displayName 的 UUID 账号（#3306）：操作人列显缩短 id。
    固定 id 走 ensureUsers 的查重模式，重试不撞主键。 */
const UUID_ACTOR = {
  id: "0f1e2d3c-4b5a-4987-8c9d-0e1f2a3b4c5d",
  phone: "+642100031796",
  role: "worker",
} as const;

const REASON_A = "e2e-3179 reason A";
const REASON_B = "e2e-3179 reason B";
const REASON_FINANCE = "e2e-3179 finance reason";

/** 本次运行专用的数据主体 id：user 类型主体不需要真实账号，标签里显示 id。 */
function newSubjectId(): string {
  return `subject-3179-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 6)}`;
}

/** 建号查重再插：用例重试会对同一个共享库重跑，直接插会撞 users 主键。 */
async function ensureUsers(): Promise<void> {
  for (const user of [ACTOR_A, ACTOR_B, GENERAL, FINANCE, SHOT_OPERATOR]) {
    if ((await repo.getUser(user.id)) === undefined) {
      await repo.createUser(user);
    }
  }
}

/**
 * 同一个 subject 下写三条：actor A 的 worker.ban → 等 ≥50ms → actor B 的
 * worker.unban（后写在上）→ system 的 payout.run（资金类，general 不见）。
 */
async function recordAuditRows(
  auditLog: PostgresAuditLog,
  subjectId: string,
): Promise<void> {
  await auditLog.record([
    {
      actor: { kind: "user", userId: ACTOR_A.id },
      action: "worker.ban",
      subject: { type: "user", id: subjectId },
      object: { type: "user", id: subjectId },
      scopeOrganizationId: null,
      reason: REASON_A,
    },
  ]);
  await new Promise((resolve) => setTimeout(resolve, 60));
  await auditLog.record([
    {
      actor: { kind: "user", userId: ACTOR_B.id },
      action: "worker.unban",
      subject: { type: "user", id: subjectId },
      object: { type: "user", id: subjectId },
      scopeOrganizationId: null,
      reason: REASON_B,
    },
  ]);
  await auditLog.record([
    {
      actor: { kind: "system" },
      action: "payout.run",
      subject: { type: "user", id: subjectId },
      object: { type: "user", id: subjectId },
      scopeOrganizationId: null,
      reason: REASON_FINANCE,
    },
  ]);
}

/** 整页截图存 test-results，断言宽是 1440（票面验收标准 2）。 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
): Promise<void> {
  const file = testInfo.outputPath(name);
  await fullPageScreenshot(page, file);
  const size = await pngSize(file);
  expect(size.width, name).toBe(DESKTOP.width);
  expect(size.height, name).toBeGreaterThanOrEqual(DESKTOP.height);
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

test("审计记录页筛选：导航进入、表头、倒序、点操作人带 actor、标签可清除、general 不见资金类（#3179）", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  await ensureUsers();
  const auditLog = new PostgresAuditLog(pool);
  const subjectId = newSubjectId();
  await recordAuditRows(auditLog, subjectId);

  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await login(page, GENERAL.phone, "/operator/jobs");
    // 从左侧导航进入（票面 E2E 第一步），不直接输地址。
    await clickNav(page, /^Operator main navigation$/, /^Audit log$/);
    await expect(page).toHaveURL(/\/operator\/audit-log$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Audit log" }),
    ).toBeVisible();
    const main = page.getByRole("main");
    const headers = main.getByRole("columnheader");
    await expect(headers).toHaveCount(7);
    await expect(headers).toHaveText([
      "Time",
      "Actor",
      "Action",
      "Data subject",
      "Object",
      "Scope",
      "Reason",
    ]);

    // 按 subject 筛选：本 spec 的三条记录唯一存在、后写的在上；先断言
    // 存在，再做「资金类不出现」的否定断言。行内不再显示完整 id
    //（#3306 缩短显示），行定位改用每条记录独有的 reason 文本。
    await page.goto(`/operator/audit-log?subject=${subjectId}`);
    const ownRows = main
      .getByRole("row")
      .filter({ hasText: new RegExp(`${REASON_A}|${REASON_B}|${REASON_FINANCE}`) });
    await expect(ownRows).toHaveCount(2);
    await expect(ownRows.nth(0)).toContainText(REASON_B);
    await expect(ownRows.nth(1)).toContainText(REASON_A);
    await expect(ownRows.filter({ hasText: "Payout run" })).toHaveCount(0);

    // 可清除标签定位（先建引用，后面每个筛选状态下都复查）。
    const chips = main
      .getByRole("listitem")
      .filter({ has: page.getByRole("link", { name: /^Remove filter: / }) });

    // 点第一行的操作人名字：带上 actor=、保留 subject=，只剩该操作人。
    await ownRows
      .nth(0)
      .getByRole("link", { name: ACTOR_B.displayName, exact: true })
      .click();
    await expect(page).toHaveURL(
      new RegExp(`[?&]actor=${ACTOR_B.id}&subject=${subjectId}$`),
    );
    await expect(ownRows).toHaveCount(1);
    await expect(ownRows).toContainText(REASON_B);
    // 有 subject= 时本来就有一个 subject 标签：点名字后共 2 个。
    await expect(chips).toHaveCount(2);
    await expect(
      chips.filter({ hasText: `Actor: ${ACTOR_B.displayName}` }),
    ).toHaveCount(1);
    // 没名字的主体在标签里显缩短 id（前 8 位 + 「…」，#3306），
    // subject-3179-… 的前 8 位是 subject-。
    await expect(
      chips.filter({ hasText: "Data subject: subject-…" }),
    ).toHaveCount(1);

    // 点 actor 标签上的清除：actor= 消失、仍带 subject=，两条都回来。
    await main
      .getByRole("link", {
        name: `Remove filter: Actor: ${ACTOR_B.displayName}`,
      })
      .click();
    await expect(page).toHaveURL(new RegExp(`[?&]subject=${subjectId}$`));
    await expect(page).not.toHaveURL(/actor=/);
    await expect(ownRows).toHaveCount(2);
    await expect(chips).toHaveCount(1);
    await expect(
      chips.filter({ hasText: "Data subject: subject-…" }),
    ).toHaveCount(1);

    // 动作下拉框：general 不列资金类动作。
    const actionSelect = main.getByLabel("Action", { exact: true });
    await expect(
      actionSelect.locator("option", { hasText: "Payout run" }),
    ).toHaveCount(0);
    await expect(
      actionSelect.locator('option[value="payout.run"]'),
    ).toHaveCount(0);

    // 选一个该主体下没有记录的动作并提交：subject 保留（表单隐藏字段），
    // 筛选后的空状态、剩 subject + action 两个标签。
    await actionSelect.selectOption("category.create");
    await main.getByRole("button", { name: "Apply" }).click();
    await expect(page).toHaveURL(new RegExp(`[?&]subject=${subjectId}(?:&|$)`));
    await expect(page).toHaveURL(/[?&]action=category\.create(?:&|$)/);
    await expect(
      main.getByText("No records match the filters"),
    ).toBeVisible();
    await expect(ownRows).toHaveCount(0);
    await expect(chips).toHaveCount(2);
    await expect(chips.filter({ hasText: "Action: Category created" })).toHaveCount(1);

    // 日期筛选：用远离今天的固定日界，不受跨日、夏令时影响。
    await page.goto(
      `/operator/audit-log?subject=${subjectId}&from=2000-01-01&to=2099-12-31`,
    );
    await expect(ownRows).toHaveCount(2);
    await page.goto(`/operator/audit-log?subject=${subjectId}&to=2000-01-01`);
    await expect(main.getByText("No records match the filters")).toBeVisible();
    await expect(ownRows).toHaveCount(0);

    // general 用资金类码直接访问：页面与 .data 都拿不到资金类记录。
    await page.goto(`/operator/audit-log?subject=${subjectId}&action=payout.run`);
    await expect(main.getByText("No records match the filters")).toBeVisible();
    await expect(ownRows).toHaveCount(0);
    const origin = new URL(page.url()).origin;
    for (const query of ["", "&action=payout.run"]) {
      const data = await page.request.get(
        `${origin}/operator/audit-log.data?subject=${subjectId}${query}`,
      );
      expect(data.status()).toBe(200);
      const body = await data.text();
      if (query === "") expect(body).toContain(REASON_A);
      expect(body).not.toContain(REASON_FINANCE);
    }
  } finally {
    await context.close();
  }
});

test("finance 看得到资金类：同一主体下 payout.run 可见且唯一（#3179）", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  await ensureUsers();
  const auditLog = new PostgresAuditLog(pool);
  const subjectId = newSubjectId();
  await recordAuditRows(auditLog, subjectId);

  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await login(page, FINANCE.phone, `/operator/audit-log?subject=${subjectId}`);
    const main = page.getByRole("main");
    // 行定位用 reason 文本（#3306 起行内不再显示完整 id）。
    const ownRows = main
      .getByRole("row")
      .filter({ hasText: new RegExp(`${REASON_A}|${REASON_B}|${REASON_FINANCE}`) });
    await expect(ownRows).toHaveCount(3);
    // 资金类那行可见且唯一，操作人是 System（无 user id，纯文本不可点）。
    const payoutRow = ownRows.filter({ hasText: "Payout run" });
    await expect(payoutRow).toHaveCount(1);
    await expect(payoutRow).toContainText("System");
    await expect(payoutRow).toContainText(REASON_FINANCE);
    // 两条非资金类也都在。
    await expect(ownRows.filter({ hasText: REASON_A })).toHaveCount(1);
    await expect(ownRows.filter({ hasText: REASON_B })).toHaveCount(1);
  } finally {
    await context.close();
  }
});

test("中英文 1440×900 截图（#3179）", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  await ensureUsers();
  const auditLog = new PostgresAuditLog(pool);
  const subjectId = newSubjectId();
  await recordAuditRows(auditLog, subjectId);

  const context = await browser.newContext({ viewport: DESKTOP });
  try {
    const page = await context.newPage();
    await login(page, SHOT_OPERATOR.phone, "/operator/audit-log");
    // 先钉回 en：重试时账号的界面语言可能停在中途切到的 zh-CN。
    await switchLang(page, "en", `/operator/audit-log?subject=${subjectId}`);
    await expect(
      page.getByRole("heading", { level: 1, name: "Audit log" }),
    ).toBeVisible();
    await takeShot(testInfo, "3179-audit-log-desktop-en.png", page);

    await switchLang(page, "zh-CN", `/operator/audit-log?subject=${subjectId}`);
    await expect(
      page.getByRole("heading", { level: 1, name: "审计记录" }),
    ).toBeVisible();
    await takeShot(testInfo, "3179-audit-log-desktop-zh.png", page);
  } finally {
    await context.close();
  }
});

/** 单行单元格的容差上限：一行文字 + 单元格上下 padding 约 36–44px，
    折两行会到 56px 以上；照 worker-jobs-toolbar 的写法留余量。 */
const SINGLE_LINE_MAX_HEIGHT = 50;

test("1440×900：审计记录页与 Category 列表单元格单行、不出现完整 UUID（#3306）", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  await ensureUsers();
  // 操作人是没设 displayName 的 UUID 账号：操作人列显缩短 id。
  if ((await repo.getUser(UUID_ACTOR.id)) === undefined) {
    await repo.createUser(UUID_ACTOR);
  }
  const auditLog = new PostgresAuditLog(pool);
  // 主体 / 对象用带同一 UUID 前缀的长 id（缩短后都是前 8 位 + 「…」），
  // 现生成保证重试不撞上一轮的记录。
  const wrapSubjectId = `0f1e2d3c-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 6)}`;
  await auditLog.record([
    {
      actor: { kind: "user", userId: UUID_ACTOR.id },
      action: "worker.ban",
      subject: { type: "user", id: wrapSubjectId },
      object: { type: "user", id: wrapSubjectId },
      scopeOrganizationId: null,
      reason: "e2e-3306 wrap",
    },
  ]);

  const context = await browser.newContext({ viewport: DESKTOP });
  try {
    const page = await context.newPage();
    await login(
      page,
      GENERAL.phone,
      `/operator/audit-log?subject=${wrapSubjectId}`,
    );
    const main = page.getByRole("main");
    // 行内只有缩短 id（先断言在场，再否定完整 UUID）。
    const wrapRows = main.getByRole("row").filter({ hasText: "0f1e2d3c…" });
    await expect(wrapRows).toHaveCount(1);
    await expect(main).not.toContainText(UUID_ACTOR.id);
    await expect(main).not.toContainText(wrapSubjectId);

    // 操作人 / 数据主体 / 对象三列的单元格各单行；缩短 id 悬停有完整 id。
    const cells = wrapRows.nth(0).getByRole("cell");
    for (const [name, index] of [
      ["操作人", 1],
      ["数据主体", 3],
      ["对象", 4],
    ] as const) {
      const cell = cells.nth(index);
      const box = await cell.boundingBox();
      expect(box).not.toBeNull();
      expect(
        box!.height,
        `${name}单元格 1440 宽应单行（≤ ${SINGLE_LINE_MAX_HEIGHT}px）`,
      ).toBeLessThanOrEqual(SINGLE_LINE_MAX_HEIGHT);
    }
    // title 在链接上（td 本身不带）：#3669 起单元格内容包进截断层
    //（span，title 放显示的缩短 id），完整 id 的 title 仍在筛选链接上，
    // 断言瞄准链接。
    await expect(cells.nth(3).locator("a[title]")).toHaveAttribute(
      "title",
      wrapSubjectId,
    );
    await expect(cells.nth(1).locator("a[title]")).toHaveAttribute(
      "title",
      UUID_ACTOR.id,
    );

    // Category 列表：状态、操作（编辑）列同样单行（1440 下曾折成两行）。
    await page.goto("/operator/categories");
    const categoryRows = main
      .getByRole("row")
      .filter({ has: page.getByRole("cell") });
    await expect(categoryRows.first()).toBeVisible();
    for (const row of await categoryRows.all()) {
      const cells = row.getByRole("cell");
      for (const [name, index] of [
        ["状态", 8],
        ["操作", 9],
      ] as const) {
        // td 的 boundingBox 是整行高：分类名等票面范围外的列在 1440 下
        // 折行会把整行撑高（run3 实测 77px）。状态 / 操作列要断言的是
        // 「这一列内容单行」，量 nowrap 的 span / 链接自身的高度。
        const content = cells.nth(index).locator("span, a").first();
        const box = await content.boundingBox();
        expect(box).not.toBeNull();
        expect(
          box!.height,
          `Category 列表${name}列内容 1440 宽应单行（≤ ${SINGLE_LINE_MAX_HEIGHT}px）`,
        ).toBeLessThanOrEqual(SINGLE_LINE_MAX_HEIGHT);
      }
    }
  } finally {
    await context.close();
  }
});

test("1440×900：Category 列表免横向滚动、分类名 ≤ 2 行，审计「动作」列单行（#3383）", async ({
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  await ensureUsers();
  const auditLog = new PostgresAuditLog(pool);
  // 长动作记录：identity.reject 在中英文里都是最长的动作文案之一
  //（en 30 字符 / zh 7 字），主体 / 对象挂在本轮专用的 subject id 下，
  // 重试不撞上一轮的记录。
  const subjectId = newSubjectId();
  await auditLog.record([
    {
      actor: { kind: "system" },
      action: "identity.reject",
      subject: { type: "user", id: subjectId },
      object: { type: "user", id: subjectId },
      scopeOrganizationId: null,
      reason: "e2e-3383 wrap",
    },
  ]);

  const context = await browser.newContext({ viewport: DESKTOP });
  try {
    const page = await context.newPage();
    await login(page, GENERAL.phone, "/operator/categories");
    const main = page.getByRole("main");

    // 中英文各验一遍（票面：中英文都要满足），每轮先切语言再断言。
    for (const [lang, names] of [
      [
        "en",
        {
          short: "Locksmith",
          long: [
            "End-of-tenancy cleaning",
            "Exterior / water-blast / window washing",
            "Gardening / lawn mowing / weeding",
            "Furniture assembly / appliance install",
            "Painting / wall patching",
          ],
          actionLabel: "Identity verification rejected",
        },
      ],
      [
        "zh-CN",
        {
          short: "开锁 / 换锁",
          long: ["外墙 / 高压 / 窗户清洗", "园艺 / 割草 / 除草", "家具组装 / 家电安装"],
          actionLabel: "身份核验驳回",
        },
      ],
    ] as const) {
      await switchLang(page, lang, "/operator/categories");
      // 先等水合结束（networkidle）再量尺寸，避免水合前后布局差异。
      await page.waitForLoadState("networkidle");
      await expect(
        main.getByRole("row").filter({ hasText: names.short }),
      ).toHaveCount(1);

      // 1) 免横向滚动：DataTable 的 .overflow-auto 容器 scrollWidth
      //    不超过 clientWidth（票面验收标准 1）。
      const scroll = main.locator("div.overflow-auto");
      await expect(scroll).toHaveCount(1);
      const overflow = await scroll.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
      expect(
        overflow.scrollWidth,
        `${lang}：Category 列表 1440 宽不应出现横向滚动`,
      ).toBeLessThanOrEqual(overflow.clientWidth);

      // 2) 分类名 ≤ 2 行：单行参考取 Locksmith 行名称格内 span 的高度，
      //    上限 = 参考 × 2 + 4px 舍入（span 高度是行高 × 行数）。
      const nameSpanOf = (rowText: string) =>
        main
          .getByRole("row")
          .filter({ hasText: rowText })
          .getByRole("cell")
          .nth(0)
          .locator("span")
          .first();
      const singleLine = await nameSpanOf(names.short).boundingBox();
      expect(singleLine, "单行参考高度量不到").not.toBeNull();
      const twoLineMax = singleLine!.height * 2 + 4;
      for (const long of names.long) {
        const span = nameSpanOf(long);
        await expect(span).toHaveCount(1);
        // 名称被 clamp 时完整名称仍可通过 title 看到（#3383）。
        await expect(span).toHaveAttribute("title", long);
        const box = await span.boundingBox();
        expect(box, `「${long}」名称格量不到`).not.toBeNull();
        expect(
          box!.height,
          `${lang}：「${long}」分类名最多 2 行（≤ ${twoLineMax}px）`,
        ).toBeLessThanOrEqual(twoLineMax);
        // 两行内要放得下全名（验收复看）：line-clamp 不应把名称截成
        // 省略号——被截断时 span 的 scrollHeight 会超过 clientHeight。
        const clip = await span.evaluate((el) => ({
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
        }));
        expect(
          clip.scrollHeight,
          `${lang}：「${long}」两行内应完整显示，不被截成省略号`,
        ).toBeLessThanOrEqual(clip.clientHeight + 1);
      }
      await takeShot(testInfo, `3383-categories-desktop-${lang}.png`, page);

      // 3) 审计页「动作」列单行（验收标准 2）：完整文案在 title，span
      //    white-space 是 nowrap、高度单行。
      await page.goto(`/operator/audit-log?subject=${subjectId}`);
      await page.waitForLoadState("networkidle");
      const actionRows = main
        .getByRole("row")
        .filter({ hasText: "e2e-3383 wrap" });
      await expect(actionRows).toHaveCount(1);
      const actionSpan = actionRows
        .nth(0)
        .getByRole("cell")
        .nth(2)
        .locator("[title]");
      await expect(actionSpan).toHaveCount(1);
      await expect(actionSpan).toHaveAttribute("title", names.actionLabel);
      expect(
        await actionSpan.evaluate((el) => getComputedStyle(el).whiteSpace),
        `${lang}：动作单元格 white-space 应为 nowrap`,
      ).toBe("nowrap");
      const actionBox = await actionSpan.boundingBox();
      expect(actionBox).not.toBeNull();
      expect(
        actionBox!.height,
        `${lang}：动作单元格 1440 宽应单行（≤ ${SINGLE_LINE_MAX_HEIGHT}px）`,
      ).toBeLessThanOrEqual(SINGLE_LINE_MAX_HEIGHT);
      await takeShot(testInfo, `3383-audit-log-desktop-${lang}.png`, page);
    }
  } finally {
    await context.close();
  }
});
