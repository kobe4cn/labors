// 运营宽表 1440×900（#3669，#3645 拆 1：AUD-008 / LAY-022）：审计记录页
// 六个文本列（操作人 / 动作 / 主体 / 对象 / 范围 / 理由）单行截断（上限
// 128px——7 列表装不下默认的 240px，实测 Scope / Reason 都按 240 算就把
// 表撑出视口；主体 / 操作人也截住，长组织名 / 长显示名做主体时同样不破），
// title 悬停看全文，整页不横滚、最后一列（Reason）表头完整落在视口内；
// Category 列表末列（Edit）打开 sticky 固定在右——种子数据装得下时整页
// 与表格容器都不横滚，临时把一条专用类目改成超宽形态（无空格长单词 +
// #3046 的 notCharged 长文案）让表格内部横滚，断言整页仍不溢出、每一行
// 的编辑链接都完整可见。
//
// 截图存 test-results（审计页与 Category 页中英文各一张）。几何断言以
// en 跑；中文只补页面级断言与截图（文案长度不同，宽度以 en 为准）。
// 数据造在专用类目 / 专用组织上，不动种子：超宽形态 finally 恢复常规
// 形态，恢复前先落常规形态（saveCategory upsert），重跑与复用库都成立。
import { expect, test, type Page, type TestInfo } from "@playwright/test";

import { PostgresAuditLog } from "../app/db/postgres-audit-log";
import { pool, repo } from "./support/db";
import { pngSize } from "./support/job-map";
import { login } from "./support/login";
import { assertNoHorizontalOverflow, overflowOf } from "./support/overflow";
import { fullPageScreenshot } from "./support/screenshot";
import { switchLang } from "./support/lang";

/** 票面要求的 1440 宽桌面视口。 */
const DESKTOP = { width: 1440, height: 900 } as const;

const OPERATOR = {
  id: "operator-3669-wide",
  phone: "+642100031797",
  role: "operator",
  operatorPermission: "general",
  displayName: "Ops Wide 3669",
} as const;

/** 长组织名的企业 admin：建企必须有 admin 用户，本身不参与断言。 */
const ORG_ADMIN = {
  id: "requester-3669-org-admin",
  phone: "+642100031798",
  role: "requester",
  displayName: "Wide Org Admin 3669",
} as const;

// 每次运行唯一的短标记：重试会再记一条审计，长文案里带上它，行定位
// 永远只命中一条。
const RUN_TAG = Date.now().toString(36);

/** 长组织名：Scope 列截断素材（明显超过 240px 截断层）。 */
const LONG_ORG_NAME =
  "E2E 3669 Wide Scope Organization For Long Audit Labels Limited";

/** 长 Reason：Scope / Reason 列截断素材。 */
const LONG_REASON =
  `e2e-3669 ${RUN_TAG} long reason: ` +
  "worker repeatedly missed scheduled pickups without any notice across multiple busy sites ";

// test- 前缀：复用库开跑时按 test-% 清掉（scripts/reuse-db.ts），也不算进
// Vitest「除 test- 行外恰好 15 个预置类目」的断言。
const WIDE_CATEGORY_ID = "test-3669-wide-category";

/** 专用类目的常规形态：不启用（不进发布流程），短名，费率跟随默认。 */
const NORMAL_CATEGORY = {
  id: WIDE_CATEGORY_ID,
  sortOrder: 9999,
  active: false,
  callOutFee: 8000,
  minPhotos: 2,
  warrantyDays: 30,
  serviceFeeRate: { bps: 500, fixed: 0 },
  evidenceType: "before-after" as const,
  names: {
    en: "E2E 3669 wide-table check",
    "zh-CN": "E2E 3669 宽表检查",
  },
};

/** 超宽形态：名字是无空格长单词（折不出行，列宽只能照单全收），再加
    #3046 的 notCharged 长文案（nowrap），表格必然超出 1440 的内容宽。 */
const WIDE_CATEGORY_NAME = `E2E3669${RUN_TAG}${"w".repeat(160)}`;
const WIDE_CATEGORY = {
  ...NORMAL_CATEGORY,
  names: { en: WIDE_CATEGORY_NAME, "zh-CN": WIDE_CATEGORY_NAME },
  paymentFeeMode: "off" as const,
};

/** 超宽形态的识别口径：常规形态不设 paymentFeeMode。进程被杀留下的
    超宽行靠它跳过「容器自身不横滚」断言（页面级断言不受影响）。 */
function isWideForm(category: { paymentFeeMode?: "custom" | "off" } | undefined) {
  return category?.paymentFeeMode === "off";
}

/** NZBN 全平台唯一（#3300）：按毫秒造一个 13 位号，重试不再撞。 */
function uniqueNzbn(): string {
  return `9429${String(Date.now() % 1_000_000_000).padStart(9, "0")}`;
}

async function ensureUsers(): Promise<void> {
  for (const user of [OPERATOR, ORG_ADMIN]) {
    if ((await repo.getUser(user.id)) === undefined) {
      await repo.createUser(user);
    }
  }
}

/** 建长名组织并记一条长 Scope / 长 Reason 的审计（挂在本场 operator 名下）。 */
async function seedAuditRow(): Promise<void> {
  await ensureUsers();
  const org = await repo.createOrganizationWithAdmin(
    { name: LONG_ORG_NAME, nzbn: uniqueNzbn(), createdAt: new Date() },
    ORG_ADMIN.id,
  );
  const auditLog = new PostgresAuditLog(pool);
  await auditLog.record([
    {
      actor: { kind: "user", userId: OPERATOR.id },
      action: "worker.ban",
      subject: { type: "user", id: "subj-3669-a" },
      object: { type: "user", id: "subj-3669-a" },
      scopeOrganizationId: org.id,
      reason: LONG_REASON,
    },
  ]);
}

/** 整页截图存 test-results，断言宽是 1440。 */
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

/** 最后一列（表头）的右缘不超出视口：sticky 或不横滚都要守住的一条。 */
async function expectLastColumnHeaderInViewport(page: Page): Promise<void> {
  const lastTh = page.getByRole("main").getByRole("columnheader").last();
  await expect(lastTh).toBeVisible();
  const box = await lastTh.boundingBox();
  expect(box, "最后一列表头量不到").not.toBeNull();
  expect(
    box!.x + box!.width,
    `最后一列表头右缘 ${box!.x + box!.width} 应 ≤ 视口宽 ${DESKTOP.width}`,
  ).toBeLessThanOrEqual(DESKTOP.width);
}

/** 一格里截断层（span）真的在截：内容宽超出可见宽，且可见宽 ≤ 上限。 */
async function expectTruncated(
  span: ReturnType<Page["getByRole"]>,
  maxWidth: number,
) {
  const measured = await span.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(
    measured.scrollWidth,
    "内容应超出可见宽（真的被截断，不是刚好放得下）",
  ).toBeGreaterThan(measured.clientWidth);
  expect(measured.clientWidth, `截断上限 ${maxWidth}px`).toBeLessThanOrEqual(
    maxWidth,
  );
}

test("审计页与 Category 页 1440×900 不横滚、末列完整可见（#3669）", async ({
  browser,
}, testInfo) => {
  test.setTimeout(180_000);
  await seedAuditRow();
  // 先落常规形态：进程被杀留下的超宽形态在这里修回，页面级断言才稳。
  await repo.saveCategory(NORMAL_CATEGORY);

  const context = await browser.newContext({ viewport: DESKTOP });
  try {
    const page = await context.newPage();

    // ── 审计记录页（不加筛选）──────────────────────────────────
    // 登录后先显式切到 en：界面语言存在 users.lang 里（账号级），上一次
    // 运行 / 重试可能把操作员留在中文，英文文案断言不补切换就会红。
    await login(page, OPERATOR.phone, "/operator/audit-log");
    await switchLang(page, "en", "/operator/audit-log");
    await expect(
      page.getByRole("heading", { level: 1, name: "Audit log" }),
    ).toBeVisible();
    await assertNoHorizontalOverflow(page);
    await expectLastColumnHeaderInViewport(page);

    // 本场那条记录（按长 Reason 定位，页面按时间倒序它在第一页）：
    // Scope / Reason 截断显示、title 是全文。
    const row = page
      .getByRole("main")
      .getByRole("row")
      .filter({ hasText: LONG_REASON });
    await expect(row).toHaveCount(1);
    const scopeSpan = row.getByRole("cell").nth(-2).locator("span");
    const reasonSpan = row.getByRole("cell").nth(-1).locator("span");
    await expect(scopeSpan).toHaveAttribute("title", LONG_ORG_NAME);
    await expect(reasonSpan).toHaveAttribute("title", LONG_REASON);
    await expectTruncated(scopeSpan, 128);
    await expectTruncated(reasonSpan, 128);
    await takeShot(testInfo, "3669-audit-log-desktop-en.png", page);

    await switchLang(page, "zh-CN", "/operator/audit-log");
    await expect(
      page.getByRole("heading", { level: 1, name: "审计记录" }),
    ).toBeVisible();
    await assertNoHorizontalOverflow(page);
    await expectLastColumnHeaderInViewport(page);
    await takeShot(testInfo, "3669-audit-log-desktop-zh.png", page);

    // ── Category 列表（常规形态：装得下）────────────────────────
    await switchLang(page, "en", "/operator/categories");
    await expect(
      page.getByRole("heading", { level: 1, name: "Categories" }),
    ).toBeVisible();
    await assertNoHorizontalOverflow(page);
    await expectLastColumnHeaderInViewport(page);
    // 每行的编辑链接都完整在视口内。
    const editLinks = page
      .getByRole("main")
      .getByRole("link", { name: "Edit", exact: true });
    const editCount = await editLinks.count();
    expect(editCount, "Category 列表应有编辑链接").toBeGreaterThan(0);
    for (let i = 0; i < editCount; i++) {
      const box = await editLinks.nth(i).boundingBox();
      expect(box, `第 ${i} 行编辑链接量不到`).not.toBeNull();
      expect(box!.x + box!.width).toBeLessThanOrEqual(DESKTOP.width);
    }
    // 库里没有超宽形态时（首次运行），种子表在 1440 装得下：表格容器
    // 自身也不横滚（超宽形态留给下一条用例专门验证 sticky）。
    const stored = await repo.getCategory(WIDE_CATEGORY_ID);
    if (!isWideForm(stored)) {
      const scroll = page.getByRole("main").locator("div.overflow-auto");
      await expect(scroll).toHaveCount(1);
      expect(
        await overflowOf(scroll),
        "常规形态下 Category 表格容器不应横滚",
      ).toBeLessThanOrEqual(0);
    }
    await takeShot(testInfo, "3669-categories-desktop-en.png", page);

    await switchLang(page, "zh-CN", "/operator/categories");
    await expect(
      page.getByRole("heading", { level: 1, name: "Category" }),
    ).toBeVisible();
    await assertNoHorizontalOverflow(page);
    await expectLastColumnHeaderInViewport(page);
    await takeShot(testInfo, "3669-categories-desktop-zh.png", page);
  } finally {
    await context.close();
  }
});

test("Category 列表内容超宽时整页不溢出、末列 sticky 在右（#3669）", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  await repo.saveCategory(NORMAL_CATEGORY);

  const context = await browser.newContext({ viewport: DESKTOP });
  try {
    const page = await context.newPage();
    // 同上：先切 en 再断言英文文案（users.lang 是账号级持久化的）。
    await login(page, OPERATOR.phone, "/operator/categories");
    await switchLang(page, "en", "/operator/categories");
    await expect(
      page.getByRole("heading", { level: 1, name: "Categories" }),
    ).toBeVisible();

    // 临时改成超宽形态：表格内部横滚，整页（document 与滚动层）不溢出。
    await repo.saveCategory(WIDE_CATEGORY);
    try {
      await page.goto("/operator/categories");
      await expect(
        page.getByRole("heading", { level: 1, name: "Categories" }),
      ).toBeVisible();
      await assertNoHorizontalOverflow(page);

      // 超宽形态真的让容器横滚了（断言不空过），末列仍钉在右缘。
      const scroll = page.getByRole("main").locator("div.overflow-auto");
      await expect(scroll).toHaveCount(1);
      expect(
        await overflowOf(scroll),
        "超宽形态下表格容器应横滚（否则这条用例没测到 sticky）",
      ).toBeGreaterThan(0);
      await expectLastColumnHeaderInViewport(page);

      // 每一行的编辑链接都完整落在视口内（sticky 的意义所在）。
      const editLinks = page
        .getByRole("main")
        .getByRole("link", { name: "Edit", exact: true });
      const editCount = await editLinks.count();
      expect(editCount).toBeGreaterThan(0);
      for (let i = 0; i < editCount; i++) {
        const box = await editLinks.nth(i).boundingBox();
        expect(box, `第 ${i} 行编辑链接量不到`).not.toBeNull();
        expect(box!.x + box!.width).toBeLessThanOrEqual(DESKTOP.width);
      }
    } finally {
      // 恢复常规形态：别的 spec（如 #3383 的容器不横滚断言）不受残留
      // 数据影响。恢复不与断言抢 page，直接落库。
      await repo.saveCategory(NORMAL_CATEGORY);
    }
  } finally {
    await context.close();
  }
});
