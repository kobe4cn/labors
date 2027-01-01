// Audit Log 9/11 的场景走通（#3106，父议题 #3097）：Operator 查看敏感资料
// 写审计。三步都只走导航和页面点击（登录后 forbidDirectNavigation）：
//  (a) 专用 general Operator 从侧栏「Identity verification」进审核队列，
//      等专用 Worker 那一行的证件照与自拍都从 /photos/ 拿到 200、图片真的
//      解码出来（naturalWidth > 0）；再从侧栏「Audit log」进审计页，点该
//      Worker 的数据主体链接按主体筛选：「Identity photo viewed」1–2 行
//      （证件照、自拍同动作同对象，#3333 起 10 分钟窗口内只记一条；两张图
//      并发请求时各查不到旧记录、各写一条是议题接受的少去重），对象格都是
//      identityVerification <核验 id>。再从侧栏回审核队列（/photos 响应
//      no-store，两张图真的重新请求），审计页行数不变（#3333）。
//  (b) 专用财务 Operator 从侧栏「Payouts & reconciliation」点批次链接进
//      明细页（页面显示明文账号），离开再从侧栏进一次明细页，再进「Audit
//      log」按主体筛选：该 Worker 仍恰好一行「Bank account viewed」（10 分钟
//      窗口去重，#3333），对象 payout <批次 id>。
//  (c) bankAccount.view 属资金类（FINANCE_AUDIT_ACTIONS）：general 回到审计
//      页按同一主体筛选，先断言表格与 (a) 的两行在（锚定），再断言没有
//      「Bank account viewed」行。
//
// 造数：Worker 用 rawRepo 建（不带自动核验记录），经核验存储提交一条待审
// 核记录，两张照片先放进 S3 桩（与服务端同一个 bucket）。批次用
// savePayoutWithLines 直写一行待转账，同事务记 PAYABLE:<w> →
// PAYOUT_PENDING:<w>（与建批同款分录）：对账页「Payouts pending transfer」
// 组账本与批次行仍然相等，后面 payout-walkthrough 的「四组差异为 0」不受
// 影响；Worker 不存银行账户、PAYABLE 余额为负，Run payout 与「缺银行账户的
// 待付」都不会带上他。待审核记录用例结束删掉（照 identity 相关 spec 的
// 写法），免得残留在别的 spec 的审核队列里；审计只能追加，按专用主体 id
// 筛选，不依赖库里别的审计条数。
// 发码 60 秒 / 号码限频：现建专用账号（号段 …3106x，不与别的文件共用），
// 不用种子 operator-1 / operator-2 / worker-1；每个账号整场只登录一次。
import { deflateSync } from "node:zlib";

import { expect, test, type Page } from "@playwright/test";

import { PostgresIdentityVerificationStore } from "../app/db/postgres-identity-verification-store";
import { e2ePhotoStore, pool, rawRepo, repo } from "./support/db";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";
import { isoDateYearsAhead } from "./support/dates";

const WORKER_ID = "worker-3106";
const WORKER_PHONE = "+642100031061";
const WORKER_NAME = "Sensitive Read 3106";
const GENERAL_ID = "operator-3106-general";
const GENERAL_PHONE = "+642100031062";
const FINANCE_ID = "operator-3106-finance";
const FINANCE_PHONE = "+642100031063";
const ACCOUNT_NAME = "Sensitive Read 3106";
const ACCOUNT_NUMBER = "12-3456-0031060-000";
const NAV = /^Operator main navigation$/;

/** 8×8 纯色 PNG（naturalWidth 断言要真能解码的图）。 */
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

/** 建号前先查重：用例失败重试会对同一个共享库重跑。 */
async function ensureUser(
  input: Parameters<typeof rawRepo.createUser>[0],
): Promise<void> {
  if ((await rawRepo.getUserByPhone(input.phone)) === undefined) {
    await rawRepo.createUser(input);
  }
}

/** 侧栏收起时先展开（窄视口下文字导航项被收起）。 */
async function openNav(page: Page, item: RegExp): Promise<void> {
  const expand = page.getByRole("button", {
    name: "Expand sidebar",
    exact: true,
  });
  if ((await expand.count()) > 0) await expand.click();
  await clickNav(page, NAV, item);
}

/**
 * 侧栏「Audit log」→ 点本 Worker 那行的数据主体链接（按主体筛选）；返回
 * 筛选后该主体的行。主体链接文案是 Worker 名（#3306 起不拼 id）。
 */
async function openAuditForWorker(page: Page) {
  await openNav(page, /^Audit log$/);
  await expect(page).toHaveURL(/\/operator\/audit-log$/);
  await expect(
    page.getByRole("heading", { level: 1, name: "Audit log" }),
  ).toBeVisible();
  const main = page.getByRole("main");
  const subjectLink = main
    .getByRole("link", { name: WORKER_NAME, exact: true })
    .first();
  await expect(subjectLink).toBeVisible();
  await Promise.all([
    page.waitForURL(new RegExp(`[?&]subject=${WORKER_ID}(?:&|$)`)),
    subjectLink.click(),
  ]);
  await expect(main.getByRole("table")).toHaveCount(1);
  return main.getByRole("row").filter({ hasText: WORKER_NAME });
}

test("Operator 看证件照 / 自拍、财务看批次明细明文账号 → 审计页各见对应记录，general 看不到资金类（#3106）", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  await ensureUser({
    id: WORKER_ID,
    phone: WORKER_PHONE,
    role: "worker",
    displayName: WORKER_NAME,
  });
  await ensureUser({
    id: GENERAL_ID,
    phone: GENERAL_PHONE,
    role: "operator",
    displayName: "Audit General 3106",
    operatorPermission: "general",
  });
  await ensureUser({
    id: FINANCE_ID,
    phone: FINANCE_PHONE,
    role: "operator",
    displayName: "Audit Finance 3106",
    operatorPermission: "finance",
  });

  // 待审核核验记录：两张颜色不同的真图放进 S3 桩。重试时先清掉上次残留
  // 的待审核记录（one_pending_per_worker）。
  await pool.query(
    "delete from worker_identity_verifications where worker_id = $1 and status = 'pending'",
    [WORKER_ID],
  );
  const photos = e2ePhotoStore();
  const idPhotoRef = await photos.put(solidPng([40, 90, 200]), "image/png");
  const selfieRef = await photos.put(solidPng([220, 120, 60]), "image/png");
  const store = new PostgresIdentityVerificationStore(pool);
  const submitted = await store.submit({
    id: crypto.randomUUID(),
    workerId: WORKER_ID,
    documentType: "passport",
    expiresOn: isoDateYearsAhead(3, "06-30"),
    idPhotoRef,
    selfieRef,
    submittedAt: new Date(),
    workRightsType: "citizen",
  });
  if (!submitted.ok) throw new Error(`submit: ${submitted.error}`);
  const verificationId = submitted.record.id;

  // 批次：一行待转账，同事务记建批同款分录（对账组保持平衡）。
  const { payout } = await repo.savePayoutWithLines(
    { at: new Date(), operatorId: FINANCE_ID },
    [
      {
        workerId: WORKER_ID,
        amount: 3106,
        recovered: 0,
        accountName: ACCOUNT_NAME,
        accountNumber: ACCOUNT_NUMBER,
        payableEntryIds: [],
      },
    ],
    [
      {
        at: new Date(),
        from: `PAYABLE:${WORKER_ID}`,
        to: `PAYOUT_PENDING:${WORKER_ID}`,
        amount: 3106,
        memo: "Payout batch for sensitive read audit scenario (e2e fixture)",
      },
    ],
  );

  const generalContext = await browser.newContext();
  const financeContext = await browser.newContext();
  try {
    const general = await generalContext.newPage();
    await login(general, GENERAL_PHONE, "/operator/jobs");
    forbidDirectNavigation(general);

    // (a) general：侧栏进身份核验队列，等本 Worker 两张照片都 200 且解码。
    const photoOk = (ref: string) =>
      general.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === `/photos/${ref}` &&
          response.status() === 200,
      );
    const idPhotoLoaded = photoOk(idPhotoRef);
    const selfieLoaded = photoOk(selfieRef);
    await openNav(general, /^Identity verification$/);
    await expect(general).toHaveURL(/\/operator\/identity$/);
    await Promise.all([idPhotoLoaded, selfieLoaded]);
    for (const ref of [idPhotoRef, selfieRef]) {
      const img = general.locator(`img[src="/photos/${ref}"]`);
      await expect(img).toBeVisible();
      await expect
        .poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth))
        .toBeGreaterThan(0);
    }
    await fullPageScreenshot(general, "test-results/3106-identity-queue.png");

    // 审计页按主体筛选：1–2 行 Identity photo viewed（见文件头），对象是
    // 这条核验记录。
    let generalRows = await openAuditForWorker(general);
    // 按本次核验 id 限定：重复运行时旧记录挂在旧核验 id 下，不干扰计数。
    // #3306 起对象列显缩短 id（UUID 前 8 位 + 「…」），各轮核验 id 的
    // 前 8 位不同的概率可忽略，仍能区分轮次。
    const verificationObjectText = `identityVerification ${verificationId.slice(0, 8)}…`;
    const photoRows = generalRows
      .filter({ hasText: "Identity photo viewed" })
      .filter({ hasText: verificationObjectText });
    await expect(photoRows.first()).toBeVisible();
    const photoRowCount = await photoRows.count();
    expect(photoRowCount).toBeLessThanOrEqual(2);
    for (let index = 0; index < photoRowCount; index++) {
      await expect(photoRows.nth(index).getByRole("cell")).toHaveText([
        /\S/,
        "Audit General 3106",
        "Identity photo viewed",
        WORKER_NAME,
        verificationObjectText,
        "Platform",
        "—",
      ]);
    }
    await fullPageScreenshot(general, "test-results/3106-audit-identity.png");

    // #3333：10 分钟内再开审核队列，两张图重新取到 200，审计不新增。
    const idPhotoAgain = photoOk(idPhotoRef);
    const selfieAgain = photoOk(selfieRef);
    await openNav(general, /^Identity verification$/);
    await expect(general).toHaveURL(/\/operator\/identity$/);
    await Promise.all([idPhotoAgain, selfieAgain]);
    generalRows = await openAuditForWorker(general);
    await expect(
      generalRows
        .filter({ hasText: "Identity photo viewed" })
        .filter({ hasText: verificationObjectText }),
    ).toHaveCount(photoRowCount);
    await fullPageScreenshot(
      general,
      "test-results/3333-audit-identity-after-reopen.png",
    );

    // (b) 财务：侧栏「Payouts & reconciliation」→ 批次链接进明细页。
    const finance = await financeContext.newPage();
    await login(finance, FINANCE_PHONE, "/operator/jobs");
    forbidDirectNavigation(finance);
    await openNav(finance, /^Payouts & reconciliation$/);
    await expect(finance).toHaveURL(/\/operator\/payouts$/);
    const batchLink = finance.locator(`a[href="/operator/payouts/${payout.id}"]`);
    // #3333：进两次明细页（中间回列表页），审计仍只有一条。
    for (const visit of [1, 2]) {
      if (visit === 2) {
        await openNav(finance, /^Payouts & reconciliation$/);
        await expect(finance).toHaveURL(/\/operator\/payouts$/);
      }
      await expect(batchLink).toHaveCount(1);
      await Promise.all([
        finance.waitForURL(new RegExp(`/operator/payouts/${payout.id}$`)),
        batchLink.click(),
      ]);
      await expect(finance.locator("h1")).toHaveText(
        `Payout batch P${payout.seq}`,
      );
      const batchRow = finance
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: ACCOUNT_NAME });
      await expect(batchRow).toHaveCount(1);
      await expect(batchRow.getByRole("cell").nth(2)).toHaveText(
        ACCOUNT_NUMBER,
      );
    }

    const financeRows = await openAuditForWorker(finance);
    const payoutObjectText = `payout ${payout.id.slice(0, 8)}…`;
    const bankRows = financeRows
      .filter({ hasText: "Bank account viewed" })
      .filter({ hasText: payoutObjectText });
    await expect(bankRows).toHaveCount(1);
    await expect(bankRows.getByRole("cell")).toHaveText([
      /\S/,
      "Audit Finance 3106",
      "Bank account viewed",
      WORKER_NAME,
      payoutObjectText,
      "Platform",
      "—",
    ]);
    await fullPageScreenshot(finance, "test-results/3106-audit-bank-account.png");

    // (c) general 再进审计页按同一主体筛选：先锚定表格与照片两行，再断言
    //     看不到资金类的 Bank account viewed。
    generalRows = await openAuditForWorker(general);
    await expect(
      generalRows
        .filter({ hasText: "Identity photo viewed" })
        .filter({ hasText: verificationObjectText }),
    ).toHaveCount(photoRowCount);
    await expect(
      generalRows.filter({ hasText: "Bank account viewed" }),
    ).toHaveCount(0);
  } finally {
    await generalContext.close();
    await financeContext.close();
    await pool.query(
      "delete from worker_identity_verifications where id = $1",
      [verificationId],
    );
  }
});
