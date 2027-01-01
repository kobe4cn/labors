// Audit Log 走通（#3109，父议题 #3097）：一个文件里串行走完首发审计的
// 四个用户故事，每做完一件都从导航进「审计记录」页断言出现对应一行
// （动作标签、操作人名字、数据主体名字按元素断言）：
//  1. general 运营从导航「Workers」给专用 Worker 下 Ban，再进「审计记录」
//     断言 Worker banned 一行；点这行数据主体的名字后只剩这个 Worker 的记录；
//  2. general 运营从导航「Identity verification」打开审核队列（证件照与自拍
//     经 /photos/:ref 加载，审计在响应前写好）：按主体筛选出现 Identity photo
//     viewed 两行（一张核验记录两行，#3106 口径）；
//  3. finance 运营从导航「Payouts & reconciliation」发一笔 Additional Bonus，
//     再进「审计记录」按主体筛选出现 Additional Bonus granted 一行
//     （资金类只有 finance 能看到，#3107 决定）；
//  4. Organization 管理员从 Requester 导航「Organization」注册组织并按手机号
//     加成员，运营进「审计记录」按成员筛选出现 Organization member added 一行，
//     范围列是组织名。
// 最后按验收标准在 1440×900 截审计记录页中英文整页图（Ban 筛选结果的那张
// 在第 1 步里截）。照 operator-ban-audit-scenario /
// operator-sensitive-read-audit-scenario / operator-finance-audit-scenario /
// organization-walkthrough 的写法：登录后不许直接输网址，只走导航和页面
// 点击（切语言走表单提交，不算输网址）。发码 60 秒 / 号码限频：现建专用
// 账号（号段 …3109x），每个账号整场只登录一次，各角色用自己的 context；
// general 的 context 从头就是 1440×900，截图直接复用它已登录的会话。
// 文件名以 operator- 开头、排在 main-flow.spec.ts 之后：第 3 步发的 Bonus
// 给专用 Worker 留下一笔没有银行账户的应付，排在前面会让同库的 main-flow
// #374「Missing bank account 只有 Worker 1」变红（CI run 52286883559）。
import { deflateSync } from "node:zlib";

import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

import { PostgresAuditLog } from "../app/db/postgres-audit-log";
import { PostgresIdentityVerificationStore } from "../app/db/postgres-identity-verification-store";
import { pngSize } from "./support/job-map";
import { e2ePhotoStore, pool, rawRepo } from "./support/db";
import { login } from "./support/login";
import { switchLang } from "./support/lang";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";
import { isoDateYearsAhead } from "./support/dates";

const DESKTOP = { width: 1440, height: 900 } as const;
const OPERATOR_NAV = /Operator main navigation/;

const WORKER_PHONE = "+642100031091";
const GENERAL_PHONE = "+642100031092";
const FINANCE_PHONE = "+642100031093";
const ADMIN_PHONE = "+642100031094";
const MEMBER_PHONE = "+642100031095";
const DECOY_PHONE = "+642100031096";
const WORKER_NAME = "Walkthrough Worker 3109";
const GENERAL_NAME = "Walkthrough General 3109";
const FINANCE_NAME = "Walkthrough Finance 3109";
const ADMIN_NAME = "Walkthrough Admin 3109";
const MEMBER_NAME = "Walkthrough Member 3109";
// 陪衬数据主体：第 1 步点主体之前审计页上必须有别的主体的行，否则
// 「只剩这个 Worker 的记录」在 subject 筛选失效时也照样成立。名字不以
// 「Walkthrough Worker」开头，不会被 Workers 页的行定位误选。
const DECOY_NAME = "Walkthrough Decoy 3109";
const ORG_NAME = "E2E Walkthrough Org 3109 Ltd";
// 本文件独有：Ban 与 Bonus 各自理由唯一，审计页按它们定位行。
const BAN_REASON = "Audit walkthrough ban #3109";
const BONUS_REASON = "Audit walkthrough bonus #3109";

/** 8×8 纯色 PNG（naturalWidth 断言要真能解码的图），照 #3106 spec。 */
function solidPng(rgb: readonly [number, number, number]): Uint8Array {
  const size = 8;
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolor RGB
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.from(Array.from({ length: size }, () => rgb).flat()),
  ]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

/** 建号前先查重：用例失败重试会对同一个共享库重跑（照 #3106 spec）。 */
async function ensureUser(
  input: Parameters<typeof rawRepo.createUser>[0],
): Promise<Awaited<ReturnType<typeof rawRepo.createUser>>> {
  const existing = await rawRepo.getUserByPhone(input.phone);
  if (existing !== undefined) return existing;
  return rawRepo.createUser(input);
}

/** 侧栏收起时先展开（窄视口下文字导航项被收起），照 #3106 spec。 */
async function openNav(page: Page, item: RegExp): Promise<void> {
  const expand = page.getByRole("button", {
    name: "Expand sidebar",
    exact: true,
  });
  if ((await expand.count()) > 0) await expand.click();
  await clickNav(page, OPERATOR_NAV, item);
}

/** 从导航进「审计记录」页，断言标题与表格都在，返回 main 区块。 */
async function openAuditLog(page: Page): Promise<Locator> {
  await openNav(page, /^Audit log$/);
  await expect(page).toHaveURL(/\/operator\/audit-log$/);
  await expect(
    page.getByRole("heading", { level: 1, name: "Audit log" }),
  ).toBeVisible();
  const main = page.getByRole("main");
  await expect(main.getByRole("table")).toHaveCount(1);
  return main;
}

/** 整页截图存 test-results，断言宽是 1440（票面验收标准 2），照 #3179 spec。 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
): Promise<void> {
  const file = `test-results/${name}`;
  await fullPageScreenshot(page, file);
  const size = await pngSize(file);
  expect(size.width, name).toBe(DESKTOP.width);
  expect(size.height, name).toBeGreaterThanOrEqual(DESKTOP.height);
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

test.describe.serial("Audit Log 走通（#3109）", () => {
  // 各角色整场只登录一次：general 在第 1 步、finance 在第 3 步、组织
  // 管理员在第 4 步登录，后续步骤复用同一个 page。
  let generalContext: BrowserContext | undefined;
  let financeContext: BrowserContext | undefined;
  let adminContext: BrowserContext | undefined;
  let general: Page | undefined;
  let finance: Page | undefined;
  let admin: Page | undefined;
  let workerId = "";

  test.afterAll(async () => {
    await generalContext?.close();
    await financeContext?.close();
    await adminContext?.close();
  });

  test("general 运营下 Ban → 审计记录页出现 Worker banned，点主体只剩这个 Worker（#3109）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    const worker = await ensureUser({
      phone: WORKER_PHONE,
      role: "worker",
      displayName: WORKER_NAME,
    });
    workerId = worker.id;
    const generalUser = await ensureUser({
      phone: GENERAL_PHONE,
      role: "operator",
      displayName: GENERAL_NAME,
      operatorPermission: "general",
    });
    await ensureUser({
      phone: FINANCE_PHONE,
      role: "operator",
      displayName: FINANCE_NAME,
      operatorPermission: "finance",
    });

    // 陪衬主体的一条 worker.ban 审计（库里此前可能一条审计都没有）：
    // 重试时已有就不再写。
    const decoy = await ensureUser({
      phone: DECOY_PHONE,
      role: "worker",
      displayName: DECOY_NAME,
    });
    const decoyRows = await pool.query(
      "select 1 from audit_log where subject_id = $1 limit 1",
      [decoy.id],
    );
    if (decoyRows.rowCount === 0) {
      await new PostgresAuditLog(pool).record([
        {
          actor: { kind: "user", userId: generalUser.id },
          action: "worker.ban",
          subject: { type: "user", id: decoy.id },
          object: { type: "user", id: decoy.id },
          scopeOrganizationId: null,
          reason: "Audit walkthrough decoy #3109",
        },
      ]);
    }

    generalContext = await browser.newContext({ viewport: DESKTOP });
    general = await generalContext.newPage();
    await login(general, GENERAL_PHONE, "/operator/jobs");
    forbidDirectNavigation(general);

    // 1. 导航「Workers」进列表：专用 Worker 一行，未被 Ban。
    await openNav(general, /^Workers$/);
    await expect(general).toHaveURL(/\/operator\/workers$/);
    const row = general.getByRole("row", { name: /^Walkthrough Worker 3109\b/ });
    await expect(row).toHaveCount(1);
    await expect(row.getByRole("cell").nth(1)).toHaveText("Not banned");

    // 2. 行内填独有理由下 Ban：该行变为 Banned。
    await row.getByLabel("Reason").fill(BAN_REASON);
    await row.getByRole("button", { name: "Ban", exact: true }).click();
    await expect(row.getByRole("cell").nth(1)).toHaveText("Banned");

    // 3. 导航「审计记录」：按理由筛出恰好 1 行，逐格断言（时间列只断言
    //    非空时间戳；#1101：按元素断言）。
    const main = await openAuditLog(general);
    const banRows = main.getByRole("row").filter({ hasText: BAN_REASON });
    await expect(banRows).toHaveCount(1);
    // #3306 起主体 / 对象列显名字与缩短 id（UUID 前 8 位 + 「…」）。
    await expect(banRows.nth(0).getByRole("cell")).toHaveText([
      /\S/,
      GENERAL_NAME,
      "Worker banned",
      WORKER_NAME,
      `worker ${workerId.slice(0, 8)}…`,
      "Platform",
      BAN_REASON,
    ]);

    // 未筛选时审计表里有别的数据主体（陪衬 Worker）的行，下面「恰好
    // 1 行」才锁得住 subject 筛选。
    const dataRows = main
      .getByRole("row")
      .filter({ has: general!.getByRole("cell") });
    await expect(
      dataRows.filter({ hasText: DECOY_NAME }),
    ).not.toHaveCount(0);

    // 4. 点这一行数据主体的名字：URL 带 subject=，只剩这个 Worker 的记录。
    await Promise.all([
      general!.waitForURL(new RegExp(`[?&]subject=${workerId}(?:&|$)`)),
      banRows
        .nth(0)
        .getByRole("link", { name: WORKER_NAME, exact: true })
        .click(),
    ]);
    // 不按主体文字 filter：取审计表里所有数据行（含 cell，排除表头），
    // subject 筛选失效时这里会多出别的数据主体的行而变红。
    await expect(dataRows).toHaveCount(1);
    await expect(
      dataRows.nth(0).getByRole("cell").nth(3),
    ).toHaveText(WORKER_NAME);
    await takeShot(testInfo, "3109-audit-log-ban-filter-en.png", general!);
  });

  test("general 运营看证件照 → 审计记录页出现 Identity photo viewed（#3109）", async () => {
    test.setTimeout(180_000);
    // 待审核核验记录：两张颜色不同的真图放进 S3 桩；重试时先清掉上次
    // 残留的待审核记录（one_pending_per_worker），用例结束删掉，免得
    // 留在别的 spec 的审核队列里（照 #3106 spec）。
    await pool.query(
      "delete from worker_identity_verifications where worker_id = $1 and status = 'pending'",
      [workerId],
    );
    const photos = e2ePhotoStore();
    const idPhotoRef = await photos.put(solidPng([40, 90, 200]), "image/png");
    const selfieRef = await photos.put(solidPng([220, 120, 60]), "image/png");
    const store = new PostgresIdentityVerificationStore(pool);
    const submitted = await store.submit({
      id: crypto.randomUUID(),
      workerId,
      documentType: "passport",
      expiresOn: isoDateYearsAhead(3, "06-30"),
      idPhotoRef,
      selfieRef,
      submittedAt: new Date(),
      workRightsType: "citizen",
    });
    if (!submitted.ok) throw new Error(`submit: ${submitted.error}`);
    const verificationId = submitted.record.id;

    try {
      // 导航「Identity verification」进审核队列：等两张照片都 200（审计
      // 在响应之前就写好了）且真的解码出来。
      const photoOk = (ref: string) =>
        general!.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === `/photos/${ref}` &&
            response.status() === 200,
        );
      const idPhotoLoaded = photoOk(idPhotoRef);
      const selfieLoaded = photoOk(selfieRef);
      await openNav(general!, /^Identity verification$/);
      await expect(general!).toHaveURL(/\/operator\/identity$/);
      await Promise.all([idPhotoLoaded, selfieLoaded]);
      for (const ref of [idPhotoRef, selfieRef]) {
        const img = general!.locator(`img[src="/photos/${ref}"]`);
        await expect(img).toBeVisible();
        await expect
          .poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth))
          .toBeGreaterThan(0);
      }

      // 导航「审计记录」→ 点该 Worker 的数据主体链接按主体筛选：本次
      // 核验有 1～2 行 Identity photo viewed，逐格断言。证件照与自拍是同一
      // 核验对象，#3333 起查看类审计按 10 分钟窗口去重：两张图先后到达时
      // 只记一条，并发到达时各写一条（议题接受的少去重），写法同
      // operator-sensitive-read-audit-scenario。
      const main = await openAuditLog(general!);
      const subjectLink = main
        .getByRole("link", { name: WORKER_NAME, exact: true })
        .first();
      await expect(subjectLink).toBeVisible();
      await Promise.all([
        general!.waitForURL(new RegExp(`[?&]subject=${workerId}(?:&|$)`)),
        subjectLink.click(),
      ]);
      // 对象列显缩短 id（UUID 前 8 位 + 「…」，#3306），各轮核验 id 的
      // 前 8 位不同，仍能区分轮次。
      const verificationObjectText = `identityVerification ${verificationId.slice(0, 8)}…`;
      const photoRows = main
        .getByRole("row")
        .filter({ hasText: "Identity photo viewed" })
        .filter({ hasText: verificationObjectText });
      await expect(photoRows.first()).toBeVisible();
      const photoRowCount = await photoRows.count();
      expect(photoRowCount).toBeLessThanOrEqual(2);
      for (let index = 0; index < photoRowCount; index++) {
        await expect(photoRows.nth(index).getByRole("cell")).toHaveText([
          /\S/,
          GENERAL_NAME,
          "Identity photo viewed",
          WORKER_NAME,
          verificationObjectText,
          "Platform",
          "—",
        ]);
      }
    } finally {
      await pool.query(
        "delete from worker_identity_verifications where id = $1",
        [verificationId],
      );
    }
  });

  test("finance 运营发 Additional Bonus → 审计记录页出现 Additional Bonus granted（#3109）", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    financeContext = await browser.newContext();
    finance = await financeContext.newPage();
    await login(finance, FINANCE_PHONE, "/operator/jobs");
    forbidDirectNavigation(finance);

    // 1. 导航「Payouts & reconciliation」（只有 finance 看得到这个入口）进
    //    打款页：发放表单在。
    await openNav(finance, /^Payouts & reconciliation$/);
    await expect(finance).toHaveURL(/\/operator\/payouts$/);
    await expect(
      finance.getByRole("heading", { name: "Grant Additional Bonus" }),
    ).toBeVisible();

    // 2. 发放 Additional Bonus：读隐藏幂等键 → 填表提交，成功提示出现。
    //    打款页的这条提示与审计动作文案同文（多一个句号）：审计断言
    //    全部限定在审计表行内，不在整页搜字（照 #3271 spec）。
    const idempotencyKeyInput = finance.locator('input[name="idempotencyKey"]');
    await expect(idempotencyKeyInput).toHaveCount(1);
    const idempotencyKey = await idempotencyKeyInput.inputValue();
    await finance.getByLabel("Worker id").fill(workerId);
    await finance.getByLabel("Amount (NZD)").fill("25.00");
    await finance.getByLabel("Reason").fill(BONUS_REASON);
    await finance.getByRole("button", { name: "Grant bonus" }).click();
    await expect(finance.getByText("Additional Bonus granted.")).toBeVisible();
    const bonusRows = await pool.query<{ id: string }>(
      "select id from additional_bonuses where idempotency_key = $1",
      [idempotencyKey],
    );
    expect(bonusRows.rows).toHaveLength(1);
    const bonusId = bonusRows.rows[0]!.id;

    // 3. 导航「审计记录」：按独有理由定位发放行，点它的数据主体链接按
    //    主体筛选，恰好 1 行，七格逐一对比。
    const main = await openAuditLog(finance);
    const grantRows = main.getByRole("row").filter({ hasText: BONUS_REASON });
    await expect(grantRows).toHaveCount(1);
    await Promise.all([
      finance.waitForURL(new RegExp(`[?&]subject=${workerId}(?:&|$)`)),
      grantRows
        .nth(0)
        .getByRole("link", { name: WORKER_NAME, exact: true })
        .click(),
    ]);
    const ownGrantRows = main
      .getByRole("row")
      .filter({ hasText: BONUS_REASON });
    await expect(ownGrantRows).toHaveCount(1);
    await expect(ownGrantRows.nth(0).getByRole("cell")).toHaveText([
      /\S/,
      FINANCE_NAME,
      "Additional Bonus granted",
      WORKER_NAME,
      `additionalBonus ${bonusId.slice(0, 8)}…`,
      "Platform",
      BONUS_REASON,
    ]);
  });

  test("Organization 管理员加成员 → 运营审计记录页出现该组织范围的一行（#3109）", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const member = await ensureUser({
      phone: MEMBER_PHONE,
      role: "requester",
      displayName: MEMBER_NAME,
    });
    await ensureUser({
      phone: ADMIN_PHONE,
      role: "requester",
      displayName: ADMIN_NAME,
    });
    adminContext = await browser.newContext();
    admin = await adminContext.newPage();
    await login(admin, ADMIN_PHONE, "/");
    forbidDirectNavigation(admin);

    // 1. Requester 导航「Organization」进列表页，注册新组织（本人成为
    //    管理员），从成员页链接解析组织 id（照 organization-walkthrough）。
    await clickNav(admin, /^Requester main navigation$/, /^Organization$/);
    await expect(admin).toHaveURL(/\/requester\/organizations$/);
    await admin.getByRole("link", { name: "Register an Organization" }).click();
    await expect(admin).toHaveURL(/\/requester\/organizations\/new$/);
    await admin.getByLabel("Organization name").fill(ORG_NAME);
    await admin.getByLabel("NZBN").fill("9429041234570");
    await admin.getByRole("button", { name: "Register", exact: true }).click();
    await expect(admin).toHaveURL(/\/requester\/organizations$/);
    const orgRow = admin
      .locator("[data-organization-row]")
      .filter({ hasText: ORG_NAME });
    await expect(orgRow).toHaveCount(1);
    const membersLink = orgRow.getByRole("link", { name: "Members" });
    const membersHref = await membersLink.getAttribute("href");
    const orgIdMatch = membersHref?.match(
      /\/requester\/organizations\/([^/]+)\/members$/,
    );
    if (!orgIdMatch) {
      throw new Error(`Members 链接解析不出组织 id：${membersHref}`);
    }
    const orgId = orgIdMatch[1]!;
    await membersLink.click();
    await expect(admin).toHaveURL(
      new RegExp(`/requester/organizations/${orgId}/members$`),
    );

    // 2. 按手机号把另一名 Requester 加为 Member。
    await admin.getByLabel("Phone number").fill(MEMBER_PHONE);
    await admin.getByRole("button", { name: "Add member" }).click();
    await expect(
      admin.getByText("Member added", { exact: true }),
    ).toBeVisible();

    // 3. 运营从导航进「审计记录」：按成员定位加人行，点它的数据主体链接
    //    按主体筛选，恰好 1 行，范围列是该 Organization 的名称。
    const main = await openAuditLog(general!);
    const memberRows = main
      .getByRole("row")
      .filter({ hasText: MEMBER_NAME });
    await expect(memberRows).toHaveCount(1);
    await Promise.all([
      general!.waitForURL(new RegExp(`[?&]subject=${member.id}(?:&|$)`)),
      memberRows
        .nth(0)
        .getByRole("link", { name: MEMBER_NAME, exact: true })
        .click(),
    ]);
    const ownMemberRows = main
      .getByRole("row")
      .filter({ hasText: MEMBER_NAME });
    await expect(ownMemberRows).toHaveCount(1);
    // 对象列显缩短 id（#3306）。
    await expect(ownMemberRows.nth(0).getByRole("cell")).toHaveText([
      /\S/,
      ADMIN_NAME,
      "Organization member added",
      MEMBER_NAME,
      `organization ${orgId.slice(0, 8)}…`,
      ORG_NAME,
      "—",
    ]);
  });

  test("1440×900 中英文截图（#3109）", async ({ page: _page }, testInfo) => {
    test.setTimeout(120_000);
    // 先钉回 en：重试时账号的界面语言可能停在上次切到的 zh-CN。
    await switchLang(general!, "en", "/operator/audit-log");
    await expect(
      general!.getByRole("heading", { level: 1, name: "Audit log" }),
    ).toBeVisible();
    await takeShot(testInfo, "3109-audit-log-desktop-en.png", general!);

    await switchLang(general!, "zh-CN", "/operator/audit-log");
    await expect(
      general!.getByRole("heading", { level: 1, name: "审计记录" }),
    ).toBeVisible();
    await takeShot(testInfo, "3109-audit-log-desktop-zh.png", general!);

    // 截完切回 en，重试时语言不会停在中文。
    await switchLang(general!, "en", "/operator/audit-log");
  });
});
