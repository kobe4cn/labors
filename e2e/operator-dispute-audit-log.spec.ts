// Audit Log 4a/11（#3238，浏览器验收沉淀）：Dispute 详情页 6 个运营写命令
// 成功后各写一条审计，被拒的不写；结果在「审计记录」页（#3177）可查。
//
// 两个现建 Operator 各占一个 context、整场各登录一次：general 提交裁决 /
// 撤销 Bad-faith / 裁定 No-show 申诉，finance 驳回 / 确认 / 下 Rework 并
// 看审计页。所有写命令都走页面（夹具的 submitMoneyVerdict 等直调命令层，
// 不经路由、不写审计），只有造数（发单、抢单、打回、发起 Dispute、判
// No-show、开申诉）走 flow.ts 夹具。
//
// 文件名排在 main-flow 之后（workers: 1）：Rework 单停在 reworkOrdered、
// Bad-faith 单停在待确认，不进 main-flow 的 Dispute 列表与应付断言。唯一
// 结案的单裁 refundRequester，不给 Worker 记 PAYABLE。
//
// 每步之后直接查 audit_log（按 object_id 过滤，不受库里别的记录影响），
// 最后 finance 在审计页按「assignment <id>」挑行核对显示。
import { expect, test, type Page } from "@playwright/test";

import { noShowRule } from "../app/core/no-show-rule";
import { FakeNotifier } from "../app/core/fakes";
import { disputes, pool, repo } from "./support/db";
import { cardOf } from "./support/detail-rows";
import {
  grab,
  grabAndCheckIn,
  publishE2eJob,
  raiseE2eDisputeWithPhoto,
  rejectOnce,
  seedE2eOrganization,
  submitEvidence,
} from "./support/flow";
import { login } from "./support/login";
import { rejectRulingWithReason } from "./support/reject-ruling";
import { fullPageScreenshot } from "./support/screenshot";

const ACCOUNTS = {
  requester: {
    id: "requester-3238",
    phone: "+64213238001",
    role: "requester",
    displayName: "E2E Requester 3238",
  },
  workerA: {
    id: "worker-3238-a",
    phone: "+64213238002",
    role: "worker",
    displayName: "E2E Worker 3238A",
  },
  workerB: {
    id: "worker-3238-b",
    phone: "+64213238003",
    role: "worker",
    displayName: "E2E Worker 3238B",
  },
  workerC: {
    id: "worker-3238-c",
    phone: "+64213238004",
    role: "worker",
    displayName: "E2E Worker 3238C",
  },
  workerD: {
    id: "worker-3238-d",
    phone: "+64213238005",
    role: "worker",
    displayName: "E2E Worker 3238D",
  },
  workerE: {
    id: "worker-3238-e",
    phone: "+64213238006",
    role: "worker",
    displayName: "E2E Worker 3238E",
  },
  general: {
    id: "operator-3238-general",
    phone: "+64213238007",
    role: "operator",
    operatorPermission: "general",
    displayName: "Ops General 3238",
  },
  finance: {
    id: "operator-3238-finance",
    phone: "+64213238008",
    role: "operator",
    operatorPermission: "finance",
    displayName: "Ops Finance 3238",
  },
} as const;

const SHOTS = "test-results/operator-dispute-audit-log";
const REVOKE_REASON_PERSONAL = "e2e-3238 revoke personal flag";
const REVOKE_REASON_ORG = "e2e-3238 revoke organization flag";
/** finance 页面驳回裁决时填的原因（#3814）：进 dispute.rejectVerdict 的理由。 */
const REJECT_VERDICT_REASON = "e2e-3238 reject verdict reason";

type AuditRow = {
  actor_kind: string;
  actor_user_id: string | null;
  action: string;
  subject_type: string | null;
  subject_id: string | null;
  object_type: string | null;
  object_id: string | null;
  scope_organization_id: string | null;
  reason: string | null;
};

/** 该 Assignment 的审计记录，按写入先后。 */
async function auditFor(assignmentId: string): Promise<AuditRow[]> {
  const { rows } = await pool.query<AuditRow>(
    "select actor_kind, actor_user_id, action, subject_type, subject_id, " +
      "object_type, object_id, scope_organization_id, reason " +
      "from audit_log where object_type = 'assignment' and object_id = $1 " +
      "order by occurred_at, id",
    [assignmentId],
  );
  return rows;
}

/** 期望的一条审计（共同字段：user 操作人、对象是 Assignment、平台范围）。 */
function entry(
  actorUserId: string,
  action: string,
  subject: { type: "user" | "organization"; id: string },
  assignmentId: string,
  reason: string | null = null,
): AuditRow {
  return {
    actor_kind: "user",
    actor_user_id: actorUserId,
    action,
    subject_type: subject.type,
    subject_id: subject.id,
    object_type: "assignment",
    object_id: assignmentId,
    scope_organization_id: null,
    reason,
  };
}

/** 进 Dispute 的单：发单 → 抢单签到 → 交证据 → 打回 → Worker 发起 Dispute。 */
async function disputedAssignment(
  requesterId: string,
  workerId: string,
  title: string,
): Promise<string> {
  const job = await publishE2eJob(requesterId, title);
  const assignment = await grabAndCheckIn(workerId, job.id);
  await submitEvidence(workerId, assignment.id);
  await rejectOnce(requesterId, assignment.id);
  await raiseE2eDisputeWithPhoto(workerId, assignment.id);
  return assignment.id;
}

function rulingCardOf(page: Page) {
  return page.getByRole("heading", { name: "Ruling status" }).locator("..");
}

/**
 * 用该 context 的会话直接 POST 详情页 action（写法同 main-flow 的
 * postRaiseWarrantyClaim），返回状态码。带同源 Origin：不带的话
 * allowedActionOrigins 校验本身就回 403，测不到命令层的门禁。页面不跳转，
 * 不会撞上错误页自己发起的导航。
 */
async function postAction(
  page: Page,
  assignmentId: string,
  fields: Record<string, string>,
): Promise<number> {
  const origin = new URL(process.env.E2E_BASE_URL!).origin;
  const response = await page.request.post(
    `${origin}/operator/disputes/${assignmentId}`,
    { form: fields, headers: { Origin: origin }, maxRedirects: 0 },
  );
  return response.status();
}

/** general 在证据页提交资金类裁决（可选同时标记 Bad-faith）。 */
async function submitRuling(
  page: Page,
  assignmentId: string,
  radio: string,
  badFaithReason?: string,
): Promise<void> {
  await page.goto(`/operator/disputes/${assignmentId}`);
  const rulingCard = rulingCardOf(page);
  await rulingCard.getByRole("radio", { name: radio }).check();
  if (badFaithReason !== undefined) {
    await rulingCard
      .getByRole("checkbox", { name: "Flag the requester for bad faith" })
      .check();
    await rulingCard
      .getByLabel("Reason for the bad-faith flag")
      .fill(badFaithReason);
  }
  await rulingCard.getByRole("button", { name: "Submit ruling" }).click();
  await expect(
    rulingCard.getByText("Pending finance confirmation"),
  ).toBeVisible();
}

/** 证据页撤销 Bad-faith Flag（写法同 main-flow #1324）。 */
async function revokeFlag(
  page: Page,
  assignmentId: string,
  reason: string,
): Promise<void> {
  await page.goto(`/operator/disputes/${assignmentId}`);
  const flagCard = cardOf(page, "Bad-faith flag");
  await expect(flagCard.getByText("Flagged", { exact: true })).toBeVisible();
  await flagCard.getByLabel("Reason for revocation").fill(reason);
  await flagCard.getByRole("button", { name: "Revoke flag" }).click();
  await expect(page).toHaveURL(
    new RegExp(`/operator/disputes/${assignmentId}\\?badFaithRevoked=1`),
  );
  await expect(
    cardOf(page, "Bad-faith flag").getByText("Not flagged", { exact: true }),
  ).toBeVisible();
}

test("Dispute 详情页 6 个运营命令各写一条审计、被拒不写，审计页可查（#3238）", async ({
  browser,
}) => {
  for (const account of Object.values(ACCOUNTS)) {
    await repo.createUser(account);
  }
  const { general: G, finance: F } = ACCOUNTS;
  const worker = (id: string) => ({ type: "user" as const, id });

  // 造数：A 走提交 / 驳回 / 再提交 / 确认；B 下 Rework；C（个人单）与
  // D（组织单）提交时标记 Bad-faith 再撤销；E 是 No-show 申诉单。
  const a = await disputedAssignment(
    ACCOUNTS.requester.id,
    ACCOUNTS.workerA.id,
    "E2E audit 3238 verdict job",
  );
  const b = await disputedAssignment(
    ACCOUNTS.requester.id,
    ACCOUNTS.workerB.id,
    "E2E audit 3238 rework job",
  );
  const c = await disputedAssignment(
    ACCOUNTS.requester.id,
    ACCOUNTS.workerC.id,
    "E2E audit 3238 personal flag job",
  );
  // 组织单：requesterId 是 Organization id（ADR 0007），publishedBy 补成
  // 发布的成员（写法同 main-flow #2263）。
  const organization = await seedE2eOrganization("E2E Audit 3238 Org Ltd");
  const orgJob = await publishE2eJob(
    organization.id,
    "E2E audit 3238 org flag job",
  );
  await repo.updateJob({ ...orgJob, publishedBy: "requester-1" });
  const orgAssignment = await grabAndCheckIn(ACCOUNTS.workerD.id, orgJob.id);
  await submitEvidence(ACCOUNTS.workerD.id, orgAssignment.id);
  await rejectOnce(organization.id, orgAssignment.id);
  await raiseE2eDisputeWithPhoto(ACCOUNTS.workerD.id, orgAssignment.id);
  const d = orgAssignment.id;
  // No-show 申诉单（写法同 no-show-appeal 的 judgedNoShow）。
  const noShowJob = await publishE2eJob(
    ACCOUNTS.requester.id,
    "E2E audit 3238 no-show appeal job",
  );
  const e = (await grab(ACCOUNTS.workerE.id, noShowJob.id)).id;
  const moved = await pool.query(
    "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
    [noShowJob.id],
  );
  expect(moved.rowCount).toBe(1);
  await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
  await disputes().openNoShowAppeal(ACCOUNTS.workerE.id, e, {
    text: "I was there on time.",
    lang: "en",
  });

  const generalContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  const financeContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  try {
    const general = await generalContext.newPage();
    const finance = await financeContext.newPage();

    // 1. general 从 Dispute 列表进 A 的详情页，提交全额退发单方：
    //    一条 dispute.submitVerdict，数据主体是该单 Worker。
    await login(general, G.phone, "/operator/disputes");
    const listRow = general
      .locator("table tbody tr")
      .filter({ has: general.locator(`a[href='/operator/disputes/${a}']`) })
      .first();
    await listRow
      .getByRole("link", { name: "E2E audit 3238 verdict job" })
      .click();
    await expect(general).toHaveURL(new RegExp(`/operator/disputes/${a}$`));
    await submitRuling(general, a, "Refund requester in full");
    const submitA1 = entry(
      G.id,
      "dispute.submitVerdict",
      worker(ACCOUNTS.workerA.id),
      a,
    );
    expect(await auditFor(a)).toEqual([submitA1]);
    await fullPageScreenshot(general, `${SHOTS}/01-general-submitted.png`);

    // 2. general 直接 POST 确认 / 驳回（带上库里真实的提交时刻）：财务门禁
    //    403，不写审计。
    const pendingA = await disputes().get(a);
    const submittedAt = pendingA?.submittedAt?.toISOString();
    expect(submittedAt).toBeDefined();
    expect(
      await postAction(general, a, {
        intent: "confirm",
        submittedAt: submittedAt!,
      }),
    ).toBe(403);
    expect(
      await postAction(general, a, {
        intent: "rejectVerdict",
        submittedAt: submittedAt!,
      }),
    ).toBe(403);
    expect(await auditFor(a)).toEqual([submitA1]);

    // 3. finance 页面填原因驳回（#3814）：一条 dispute.rejectVerdict，
    //    理由就是填的驳回原因。
    await login(finance, F.phone, `/operator/disputes/${a}`);
    const financeRuling = rulingCardOf(finance);
    await rejectRulingWithReason(finance, financeRuling, REJECT_VERDICT_REASON);
    await expect(
      financeRuling.getByText("Not ruled", { exact: true }),
    ).toBeVisible();
    const rejectA = entry(
      F.id,
      "dispute.rejectVerdict",
      worker(ACCOUNTS.workerA.id),
      a,
      REJECT_VERDICT_REASON,
    );
    expect(await auditFor(a)).toEqual([submitA1, rejectA]);

    // 4. general 重新提交、finance 确认结案：再多 submit 与 confirm 各一条。
    await submitRuling(general, a, "Refund requester in full");
    const submitA2 = { ...submitA1 };
    await finance.goto(`/operator/disputes/${a}`);
    await financeRuling.getByRole("button", { name: "Confirm ruling" }).click();
    const dialog = finance.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Confirm and resolve" }).click();
    await expect(
      financeRuling.getByText("Resolved", { exact: true }),
    ).toBeVisible();
    const confirmA = entry(
      F.id,
      "dispute.confirmVerdict",
      worker(ACCOUNTS.workerA.id),
      a,
    );
    expect(await auditFor(a)).toEqual([submitA1, rejectA, submitA2, confirmA]);

    // 5. 已结案再 POST 确认：业务拒绝 409，不写审计。
    const resolvedA = await disputes().get(a);
    expect(
      await postAction(finance, a, {
        intent: "confirm",
        submittedAt: resolvedA!.submittedAt!.toISOString(),
      }),
    ).toBe(409);
    expect(await auditFor(a)).toHaveLength(4);

    // 6. finance 对 B 下 Rework：一条 dispute.orderRework。
    await finance.goto(`/operator/disputes/${b}`);
    await financeRuling.getByRole("radio", { name: "Order Rework" }).check();
    await financeRuling.getByRole("button", { name: "Submit ruling" }).click();
    await expect(
      financeRuling.getByText("Rework ordered", { exact: true }),
    ).toBeVisible();
    expect(await auditFor(b)).toEqual([
      entry(F.id, "dispute.orderRework", worker(ACCOUNTS.workerB.id), b),
    ]);

    // 7. 个人单 C：带 Bad-faith 的提交只写一条 submitVerdict；撤销写一条
    //    badFaithFlag.revoke，数据主体是 user 发单方、带理由。
    await submitRuling(
      general,
      c,
      "Refund requester in full",
      "e2e-3238 flag personal",
    );
    const submitC = entry(
      G.id,
      "dispute.submitVerdict",
      worker(ACCOUNTS.workerC.id),
      c,
    );
    expect(await auditFor(c)).toEqual([submitC]);
    await revokeFlag(general, c, REVOKE_REASON_PERSONAL);
    const revokeC = entry(
      G.id,
      "badFaithFlag.revoke",
      { type: "user", id: ACCOUNTS.requester.id },
      c,
      REVOKE_REASON_PERSONAL,
    );
    expect(await auditFor(c)).toEqual([submitC, revokeC]);
    // 已撤销再 POST 撤销：409，不写审计。
    expect(
      await postAction(general, c, {
        intent: "revokeBadFaith",
        badFaithReason: "again",
      }),
    ).toBe(409);
    expect(await auditFor(c)).toHaveLength(2);

    // 8. 组织单 D：撤销的数据主体是 organization。
    await submitRuling(
      general,
      d,
      "Refund requester in full",
      "e2e-3238 flag organization",
    );
    await revokeFlag(general, d, REVOKE_REASON_ORG);
    expect(await auditFor(d)).toEqual([
      entry(G.id, "dispute.submitVerdict", worker(ACCOUNTS.workerD.id), d),
      entry(
        G.id,
        "badFaithFlag.revoke",
        { type: "organization", id: organization.id },
        d,
        REVOKE_REASON_ORG,
      ),
    ]);

    // 9. No-show 申诉单 E：裁定误判成立，一条 noShowAppeal.resolve；
    //    结案后再 POST 裁定 409，不写审计。
    await general.goto(`/operator/disputes/${e}`);
    await general
      .getByRole("radio", {
        name: "Overturn the No-show (the appeal is upheld)",
        exact: true,
      })
      .check();
    await general
      .getByRole("button", { name: "Submit No-show ruling" })
      .click();
    await expect(
      general.getByText("No-show overturned (appeal upheld)", { exact: true }),
    ).toBeVisible();
    const resolveE = entry(
      G.id,
      "noShowAppeal.resolve",
      worker(ACCOUNTS.workerE.id),
      e,
    );
    expect(await auditFor(e)).toEqual([resolveE]);
    expect(await postAction(general, e, { intent: "noShowUpheld" })).toBe(409);
    expect(await auditFor(e)).toEqual([resolveE]);

    // 10. finance 在审计页按对象挑行：动作名、操作人、数据主体、范围、理由。
    await finance.goto("/operator/audit-log");
    await expect(
      finance.getByRole("heading", { level: 1, name: "Audit log" }),
    ).toBeVisible();
    // #3306 起对象列显缩短 id（UUID 前 8 位 + 「…」）：各行 assignment id
    // 前 8 位不同，缩短后仍能区分；数据主体列只显名字，不拼 id。
    const rowsOfObject = (assignmentId: string) =>
      finance
        .getByRole("main")
        .getByRole("row")
        .filter({ hasText: `assignment ${assignmentId.slice(0, 8)}…` });
    const subjectOf = (name: string) => name;
    // 倒序：最新的在前。
    const rowsA = rowsOfObject(a);
    await expect(rowsA).toHaveCount(4);
    await expect(rowsA.nth(0).getByRole("cell")).toHaveText([
      /\S/,
      /Ops Finance 3238/,
      "Dispute verdict confirmed",
      subjectOf(ACCOUNTS.workerA.displayName),
      `assignment ${a.slice(0, 8)}…`,
      "Platform",
      "—",
    ]);
    await expect(rowsA.nth(1).getByRole("cell").nth(2)).toHaveText(
      "Dispute verdict submitted",
    );
    await expect(rowsA.nth(1).getByRole("cell").nth(1)).toContainText(
      "Ops General 3238",
    );
    // 驳回那一行的理由列是财务填的原因（#3814）。
    const rejectRowA = rowsA.nth(2);
    await expect(rejectRowA.getByRole("cell").nth(2)).toHaveText(
      "Dispute verdict rejected",
    );
    await expect(rejectRowA.getByRole("cell").nth(6)).toHaveText(
      REJECT_VERDICT_REASON,
    );
    await expect(rowsA.nth(3).getByRole("cell").nth(2)).toHaveText(
      "Dispute verdict submitted",
    );
    await expect(rowsOfObject(b).getByRole("cell").nth(2)).toHaveText(
      "Dispute verdict: rework ordered",
    );
    const revokeRowC = rowsOfObject(c).nth(0);
    await expect(revokeRowC.getByRole("cell")).toHaveText([
      /\S/,
      /Ops General 3238/,
      "Bad-faith flag revoked",
      subjectOf(ACCOUNTS.requester.displayName),
      `assignment ${c.slice(0, 8)}…`,
      "Platform",
      REVOKE_REASON_PERSONAL,
    ]);
    const revokeRowD = rowsOfObject(d).nth(0);
    await expect(revokeRowD.getByRole("cell").nth(3)).toHaveText(
      subjectOf("E2E Audit 3238 Org Ltd"),
    );
    await expect(revokeRowD.getByRole("cell").nth(6)).toHaveText(
      REVOKE_REASON_ORG,
    );
    await expect(rowsOfObject(e).getByRole("cell")).toHaveText([
      /\S/,
      /Ops General 3238/,
      "No-show appeal resolved",
      subjectOf(ACCOUNTS.workerE.displayName),
      `assignment ${e.slice(0, 8)}…`,
      "Platform",
      "—",
    ]);
    await fullPageScreenshot(finance, `${SHOTS}/02-audit-log-page.png`);
  } finally {
    await generalContext.close();
    await financeContext.close();
  }
});
