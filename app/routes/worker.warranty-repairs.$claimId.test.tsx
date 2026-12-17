// /worker/warranty-repairs/:claimId 的 loader / action / 页面契约（#1593，
// 质保 5a/6）：被另派的 Worker 打开返修单并提交。
// 门禁：只有返修单上的 Worker 能看、能提交。
// - 原 Worker、别的 Worker → 404（页面请求、.data 请求、POST 都一样，
//   不泄漏 Claim 是否存在）；Requester / Operator → 403；未登录 302 到
//   /login；跨站 POST → 403。被挡下的请求不动返修单（仍 assigned、
//   submittedAt 为空）。
// - 脏 claimId（app/test/malicious-inputs.ts 的全部类别）→ 404，不 500，而且
//   在碰库之前挡下（不查返修单存储和 Job）。
// mock 夹具见 app/test/worker-routes.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";

import type { Route } from "./+types/worker.warranty-repairs.$claimId";

import type { MaliciousCase } from "../test/malicious-inputs";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  invisibleFormatting,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { buttonTagsByName, formTags } from "../test/markup";
import { t, type MessageKey } from "../i18n";
import enWorkerWarrantyRepair from "../i18n/en/worker-warranty-repair";
import { formatNzd } from "../i18n/money";
import {
  REASSIGNED_REPAIR_DESCRIPTION,
  resetWorkerRouteState,
  seedOtherWorker,
  seedReassignedRepair,
  seedWorkerRouteUsers,
  snapshotOfPreset,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
  workerRouteTranslationModule,
} from "../test/worker-routes";
import { InMemoryWarrantyClaimStore } from "../core/warranty-claim";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());
vi.mock("../translate/translator.server", () =>
  workerRouteTranslationModule(),
);

// 造数夹具 seedReassignedRepair / seedOtherWorker 在 app/test/worker-routes.ts
//（#1594 的列表页测试共用）；这里只留测试文件自己的断言辅助。
const DESCRIPTION = REASSIGNED_REPAIR_DESCRIPTION;

beforeEach(() => {
  resetWorkerRouteState();
  // 先挂到夹具上再造数：路由里的 getServerWarrantyClaimStore() 拿到的是
  // 同一个内存 store。
  workerRouteState.warrantyClaimStore = new InMemoryWarrantyClaimStore(
    workerRouteState.repo!,
  );
});

function claimStore(): InMemoryWarrantyClaimStore {
  return workerRouteState.warrantyClaimStore!;
}

async function currentRepair(claimId: string) {
  const repair = await claimStore().getRepairByClaim(claimId);
  expect(repair).toBeDefined();
  return repair!;
}

/** 被挡下 / 冲突的请求不动返修单：仍是 assigned、没写 submittedAt。 */
async function expectStillAssigned(claimId: string) {
  const repair = await currentRepair(claimId);
  expect(repair.status).toBe("assigned");
  expect(repair.submittedAt).toBeUndefined();
}

async function loadRoute() {
  vi.resetModules();
  const route = await import("./worker.warranty-repairs.$claimId");
  const { commitLogin } = await import("../auth/session.server");
  return {
    loader: route.loader as (args: Route.LoaderArgs) => Promise<unknown>,
    action: route.action as (args: Route.ActionArgs) => Promise<unknown>,
    Page: route.default as ComponentType,
    meta: route.meta as (args: { loaderData: unknown }) => { title: string }[],
    commitLogin,
  };
}

type HeadersInitRecord = Record<string, string>;

/** 脏值只放进 params.claimId（路由只读它）；URL 里放它的转义形式。 */
function urlSafe(value: unknown): string {
  try {
    return encodeURIComponent(String(value));
  } catch {
    return "dirty";
  }
}

function loaderArgsOf(
  claimId: unknown,
  headers: HeadersInitRecord = {},
  suffix = "",
): Route.LoaderArgs {
  return {
    request: new Request(
      `http://x/worker/warranty-repairs/${urlSafe(claimId)}${suffix}`,
      { headers },
    ),
    params: { claimId },
    context: {},
  } as Route.LoaderArgs;
}

function actionArgsOf(
  claimId: unknown,
  fd: FormData,
  // 默认同站来源（rejectCrossSitePost 要同源证据）。
  headers: HeadersInitRecord = { Origin: "http://x" },
  suffix = "",
): Route.ActionArgs {
  return {
    request: new Request(
      `http://x/worker/warranty-repairs/${urlSafe(claimId)}${suffix}`,
      { method: "post", headers, body: fd },
    ),
    params: { claimId },
    context: {},
  } as Route.ActionArgs;
}

/** 提交返修的表单：页面上的那个按钮发出的就是它（带回页面看到的返修单 id）。 */
function submitForm(repairId: string, fields: Record<string, string> = {}) {
  const fd = new FormData();
  fd.set("intent", "submitAssignedWarrantyRepair");
  fd.set("repairId", repairId);
  for (const [name, value] of Object.entries(fields)) {
    fd.set(name, value);
  }
  return fd;
}

const ROUTE_ID = "routes/worker.warranty-repairs.$claimId";

async function renderPage(
  Page: ComponentType,
  loaderData: unknown,
  actionData?: unknown,
): Promise<string> {
  const Stub = createRoutesStub([
    {
      id: ROUTE_ID,
      path: "/worker/warranty-repairs/:claimId",
      Component: Page,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/worker/warranty-repairs/c-1"]}
      hydrationData={{
        loaderData: { [ROUTE_ID]: loaderData },
        ...(actionData === undefined
          ? {}
          : { actionData: { [ROUTE_ID]: actionData } }),
      }}
    />,
  );
}

/** TextLabel 里某段状态文案出现的次数（标签里只有文字）。 */
function labelCount(html: string, label: string): number {
  return html.split(`>${label}</span>`).length - 1;
}

/** loader / action 的结果归一：status + 响应体；thrown 区分「抛出的」
 * 错误响应（线上才是真的 403 / 404 / 409）和「返回的」（会变成
 * loaderData / actionData，页面照常 200）。没映射的异常按线上的 500 算。 */
type Outcome = { status: number; body: unknown; thrown: boolean; location: string | null };

function thrownOutcome(error: unknown): Outcome {
  if (error instanceof Response) {
    return {
      status: error.status,
      body: null,
      thrown: true,
      location: error.headers.get("Location"),
    };
  }
  const { data: body, init } = (error ?? {}) as {
    data?: unknown;
    init?: ResponseInit;
  };
  if (init?.status === undefined) {
    return { status: 500, body: null, thrown: true, location: null };
  }
  return { status: init.status, body: body ?? null, thrown: true, location: null };
}

async function runLoaderOk(
  loader: (args: Route.LoaderArgs) => Promise<unknown>,
  args: Route.LoaderArgs,
): Promise<Outcome> {
  const outcome = await runLoader(loader, args);
  expect(outcome.status).toBe(200);
  return outcome;
}

async function currentLedgerCount() {
  return (await workerRouteState.repo!.listLedgerEntries()).length;
}

/** 被另派的 Worker（worker-2）本人带着登录态打开本页 / 提交返修。登录态
 * 在调用时才签（造数在它之前）。 */
async function loadAsAssignee() {
  const route = await loadRoute();
  const cookie = async () => ({
    Cookie: await route.commitLogin(new Request("http://x/"), "worker-2"),
  });
  return {
    ...route,
    /** 本人打开本页（页面请求）的 loader 结果；suffix 传 ".data" 是数据请求。 */
    open: async (claimId: string, suffix = "") =>
      runLoaderOk(route.loader, loaderArgsOf(claimId, await cookie(), suffix)),
    /** 本人提交返修，默认是页面上那个按钮发出的表单。 */
    submit: async (
      claimId: string,
      repairId: string,
      fd: FormData = submitForm(repairId),
    ) =>
      runAction(
        route.action,
        actionArgsOf(claimId, fd, { ...(await cookie()), Origin: "http://x" }),
      ),
  };
}

function returnedOutcome(result: unknown): Outcome {
  if (result instanceof Response) {
    return {
      status: result.status,
      body: null,
      thrown: false,
      location: result.headers.get("Location"),
    };
  }
  const { data: body, init } = (result ?? {}) as {
    data?: unknown;
    init?: ResponseInit;
  };
  return init?.status === undefined
    ? { status: 200, body: result, thrown: false, location: null }
    : { status: init.status, body: body ?? null, thrown: false, location: null };
}

async function runLoader(
  loader: (args: Route.LoaderArgs) => Promise<unknown>,
  args: Route.LoaderArgs,
): Promise<Outcome> {
  try {
    return returnedOutcome(await loader(args));
  } catch (error) {
    return thrownOutcome(error);
  }
}

async function runAction(
  action: (args: Route.ActionArgs) => Promise<unknown>,
  args: Route.ActionArgs,
): Promise<Outcome> {
  try {
    return returnedOutcome(await action(args));
  } catch (error) {
    return thrownOutcome(error);
  }
}

describe("/worker/warranty-repairs/:claimId 门禁（验收标准 1）", () => {
  it("未登录：302 到 /login，Location 带回跳地址；POST 同样挡下", async () => {
    const { loader, action } = await loadRoute();
    const { claimId, repairId } = await seedReassignedRepair();

    const page = await runLoader(loader, loaderArgsOf(claimId));
    expect(page.status).toBe(302);
    expect(page.location).toContain(
      encodeURIComponent(`/worker/warranty-repairs/${claimId}`),
    );

    const posted = await runAction(
      action,
      actionArgsOf(claimId, submitForm(repairId)),
    );
    expect(posted.status).toBe(302);
    await expectStillAssigned(claimId);
  });

  describe.each([
    ["原 Worker", "worker-1"],
    ["别的 Worker", "worker-3"],
  ])("%s 打开", (_label, userId) => {
    it("页面请求与 .data 请求都 404，响应体不带内容", async () => {
      const { loader, commitLogin } = await loadRoute();
      const { claimId } = await seedReassignedRepair();
      await seedOtherWorker();
      const cookie = await commitLogin(new Request("http://x/"), userId);

      for (const suffix of ["", ".data"]) {
        const outcome = await runLoader(
          loader,
          loaderArgsOf(claimId, { Cookie: cookie }, suffix),
        );
        expect(outcome.status, suffix || "页面请求").toBe(404);
        expect(outcome.thrown, suffix || "页面请求").toBe(true);
        expect(outcome.body, suffix || "页面请求").toBeNull();
        // 响应体是 null：再确认一次里面连地址字符串都没有（#1596）。
        expect(JSON.stringify(outcome.body), suffix || "页面请求").not.toContain(
          "Main Street",
        );
      }
      await expectStillAssigned(claimId);
    });

    it("POST 提交 404（带上真实的返修单 id 也一样，不回 409），返修单不动", async () => {
      const { action, commitLogin } = await loadRoute();
      const { claimId, repairId } = await seedReassignedRepair();
      await seedOtherWorker();
      const cookie = await commitLogin(new Request("http://x/"), userId);

      for (const shown of [repairId, "r-not-mine"]) {
        const outcome = await runAction(
          action,
          actionArgsOf(claimId, submitForm(shown), {
            Cookie: cookie,
            Origin: "http://x",
          }),
        );
        expect(outcome.status, shown).toBe(404);
        expect(outcome.thrown, shown).toBe(true);
        expect(outcome.body, shown).toBeNull();
      }
      await expectStillAssigned(claimId);
    });
  });

  describe.each([
    ["Requester", "requester-1"],
    ["Operator", "operator-1"],
  ])("%s 打开", (_label, userId) => {
    it("页面请求、.data 请求、POST 都 403", async () => {
      const { loader, action, commitLogin } = await loadRoute();
      const { claimId, repairId } = await seedReassignedRepair();
      const cookie = await commitLogin(new Request("http://x/"), userId);

      for (const suffix of ["", ".data"]) {
        const outcome = await runLoader(
          loader,
          loaderArgsOf(claimId, { Cookie: cookie }, suffix),
        );
        expect(outcome.status, suffix || "页面请求").toBe(403);
        expect(outcome.thrown, suffix || "页面请求").toBe(true);
      }
      const posted = await runAction(
        action,
        actionArgsOf(claimId, submitForm(repairId), {
          Cookie: cookie,
          Origin: "http://x",
        }),
      );
      expect(posted.status).toBe(403);
      expect(posted.thrown).toBe(true);
      await expectStillAssigned(claimId);
    });
  });

  it("跨站 POST（外站 Origin、外站 Referer、不带来源头）：403，返修单不动", async () => {
    const { action, commitLogin } = await loadRoute();
    const { claimId, repairId } = await seedReassignedRepair();
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const crossSiteHeaders: HeadersInitRecord[] = [
      { Cookie: cookie, Origin: "https://evil.example" },
      { Cookie: cookie, Referer: "https://evil.example/x" },
      { Cookie: cookie },
    ];
    for (const headers of crossSiteHeaders) {
      const outcome = await runAction(
        action,
        actionArgsOf(claimId, submitForm(repairId), headers),
      );
      expect(outcome.status, JSON.stringify(headers)).toBe(403);
      expect(outcome.thrown, JSON.stringify(headers)).toBe(true);
    }
    await expectStillAssigned(claimId);
  });
});

const DIRTY_STRING_CATEGORIES: ReadonlyArray<
  readonly [string, readonly MaliciousCase<string>[]]
> = [
  ["控制字符", controlChars],
  ["斜杠与反斜杠", slashBackslash],
  ["协议与 @", protocolAndAt],
  ["非 ASCII 形近字", nonAsciiLookalikes],
  ["全角数字", fullWidthDigits],
  ["不可见字符与双向控制符", invisibleAndBidi],
  ["不可见格式字符", invisibleFormatting],
  ["空串与超长", emptyAndLong],
];

/**
 * 脏 claimId 必须在碰库之前被 isPlausibleId 挡下：PG 版拿到含 \0 的串会抛错
 * 变 500，所以返修单存储和 Job 一次都不能被查。内存 fake 对什么 id 都只是
 * 回 undefined，只断言 404 的话去掉 isPlausibleId 也不会变红，所以同时断言
 * 「没查库」（spy 盯不盯得住调用，见下面的对照用例）。
 */
async function expectDirtyClaimIdRejected(
  loader: (args: Route.LoaderArgs) => Promise<unknown>,
  action: (args: Route.ActionArgs) => Promise<unknown>,
  cookie: string,
  dirty: unknown,
  repairId: string,
) {
  const get = vi.spyOn(claimStore(), "get");
  const getRepairByClaim = vi.spyOn(claimStore(), "getRepairByClaim");
  const getJob = vi.spyOn(workerRouteState.repo!, "getJob");

  for (const suffix of ["", ".data"]) {
    const outcome = await runLoader(
      loader,
      loaderArgsOf(dirty, { Cookie: cookie }, suffix),
    );
    expect(outcome.status, suffix || "页面请求").toBe(404);
    expect(outcome.thrown, suffix || "页面请求").toBe(true);
  }
  const posted = await runAction(
    action,
    actionArgsOf(dirty, submitForm(repairId), {
      Cookie: cookie,
      Origin: "http://x",
    }),
  );
  expect(posted.status).toBe(404);
  expect(posted.thrown).toBe(true);
  expect(get).not.toHaveBeenCalled();
  expect(getRepairByClaim).not.toHaveBeenCalled();
  expect(getJob).not.toHaveBeenCalled();
}

describe("脏 claimId（验收标准 1）：404，不是 500，也没碰库", () => {
  for (const [label, cases] of DIRTY_STRING_CATEGORIES) {
    it.each(cases.map((malicious) => [malicious.label, malicious.value]))(
      `${label}：%s：页面请求、.data 请求、POST 都 404，没查库`,
      async (_caseLabel, dirty) => {
        const { loader, action, commitLogin } = await loadRoute();
        const { claimId, repairId } = await seedReassignedRepair();
        const cookie = await commitLogin(new Request("http://x/"), "worker-2");

        await expectDirtyClaimIdRejected(
          loader,
          action,
          cookie,
          dirty,
          repairId,
        );
        // 真的那张返修单没被碰到。
        await expectStillAssigned(claimId);
      },
    );
  }

  it.each(nonStrings.map((malicious) => [malicious.label, malicious.value]))(
    "非字符串：%s：页面请求、.data 请求、POST 都 404，没查库",
    async (_caseLabel, dirty) => {
      const { loader, action, commitLogin } = await loadRoute();
      const { claimId, repairId } = await seedReassignedRepair();
      const cookie = await commitLogin(new Request("http://x/"), "worker-2");

      await expectDirtyClaimIdRejected(
        loader,
        action,
        cookie,
        dirty,
        repairId,
      );
      await expectStillAssigned(claimId);
    },
  );

  it("对照：形状合法但不存在的 claimId 同样 404，但查过返修单存储（证明上面的「没查库」断言盯得住调用）", async () => {
    const { loader, commitLogin } = await loadRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const get = vi.spyOn(claimStore(), "get");
    const getRepairByClaim = vi.spyOn(claimStore(), "getRepairByClaim");
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");
    const missingClaimId = crypto.randomUUID();

    const outcome = await runLoader(
      loader,
      loaderArgsOf(missingClaimId, { Cookie: cookie }),
    );
    expect(outcome.status).toBe(404);
    expect(outcome.thrown).toBe(true);
    // Claim 不存在也是 404（不泄漏）：合法形状的 id 走到了存储这一步，查不到
    // 才 404，所以 spy 确实盯得到调用。
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(missingClaimId);
    expect(getRepairByClaim).toHaveBeenCalledTimes(1);
    expect(getRepairByClaim).toHaveBeenCalledWith(missingClaimId);
  });
});

const ENDED_AT = new Date("2027-01-10T07:00:00.000Z");

/** 已经不在 assigned 的返修单，以及页面上对应的状态文案。#1596 把
 *  submitted 从这里挪走：它还在进行中，地址要单独断言仍然可见；
 *  completed 用 completeRepair（先提交、Requester 确认）造出来。 */
const ENDED_REPAIRS: ReadonlyArray<
  readonly [
    string,
    string,
    string,
    (claimId: string, repairId: string) => Promise<unknown>,
  ]
> = [
  [
    "cancelled",
    "Cancelled",
    "已取消",
    (_claimId, repairId) =>
      claimStore().releaseRepair(
        repairId,
        "cancelled",
        ENDED_AT,
        "operator-1",
      ),
  ],
  [
    "timedOut",
    "Timed out",
    "超时",
    (_claimId, repairId) =>
      claimStore().releaseRepair(repairId, "timedOut", ENDED_AT),
  ],
  [
    "completed",
    "Completed",
    "已完成",
    async (claimId, repairId) => {
      await claimStore().submitRepair(repairId, ENDED_AT);
      await claimStore().completeRepair(
        claimId,
        { status: "closed", closedAt: ENDED_AT },
        // 账本条目给空：这里只关心状态流转和地址收回（记账在 core 测）。
        [],
      );
    },
  ],
];

describe("/worker/warranty-repairs/:claimId 返修单与提交（验收标准 2）", () => {
  it("assigned：页面有恰好一个「Submit repair」按钮，表单带 intent 与页面看到的返修单 id", async () => {
    const { Page, open } = await loadAsAssignee();
    const { claimId, repairId } = await seedReassignedRepair();

    const html = await renderPage(Page, (await open(claimId)).body);

    expect(buttonTagsByName(html, "Submit repair")).toHaveLength(1);
    expect(formTags(html)).toHaveLength(1);
    expect(html).toContain(
      'name="intent" value="submitAssignedWarrantyRepair"',
    );
    expect(html).toContain(`name="repairId" value="${repairId}"`);
  });

  it("assigned 时提交成功：302 回本页，返修单变 submitted、submittedAt 已写，Claim 仍是 reassigned，账本条数不变", async () => {
    const { Page, open, submit } = await loadAsAssignee();
    const { claimId, repairId } = await seedReassignedRepair();
    const ledgerBefore = await currentLedgerCount();

    const outcome = await submit(claimId, repairId);

    expect(outcome.status).toBe(302);
    expect(outcome.thrown).toBe(false);
    expect(outcome.location).toBe(`/worker/warranty-repairs/${claimId}`);
    const repair = await currentRepair(claimId);
    expect(repair.status).toBe("submitted");
    expect(repair.submittedAt).toBeDefined();
    expect((await claimStore().get(claimId))?.status).toBe("reassigned");
    expect(await currentLedgerCount()).toBe(ledgerBefore);

    // 提交后回到本页：状态是 Submitted、提示等发单方确认，没有提交按钮。
    const html = await renderPage(Page, (await open(claimId)).body);
    expect(labelCount(html, "Submitted")).toBe(1);
    expect(html).toContain(
      "Submitted. Waiting for the requester to confirm the repair.",
    );
    expect(buttonTagsByName(html, "Submit repair")).toHaveLength(0);
    expect(html).not.toContain('type="submit"');
  });

  it("重复提交（已是 submitted）：409 conflict，返修单不再变化", async () => {
    const { submit } = await loadAsAssignee();
    const { claimId, repairId } = await seedReassignedRepair();

    expect((await submit(claimId, repairId)).status).toBe(302);
    const submitted = await currentRepair(claimId);

    const again = await submit(claimId, repairId);

    expect(again.status).toBe(409);
    // 409 不抛：带错误键返回，页面才显示得出冲突提示。
    expect(again.thrown).toBe(false);
    expect(again.body).toEqual({ error: "conflict" });
    expect(await currentRepair(claimId)).toEqual(submitted);
  });

  it("页面过期：取消后又另派给同一个 Worker（返修费不同），带旧返修单 id 的提交 409，新返修单不动", async () => {
    const { submit } = await loadAsAssignee();
    const { job, claimId, repairId: first } = await seedReassignedRepair();
    await claimStore().releaseRepair(
      first,
      "cancelled",
      ENDED_AT,
      "operator-1",
    );
    expect((await claimStore().get(claimId))?.status).toBe("refused");
    await claimStore().assignRepair(
      claimId,
      ["refused"],
      { status: "reassigned" },
      {
        claimId,
        jobId: job.id,
        workerId: "worker-2",
        fee: 8000,
        status: "assigned",
        assignedBy: "operator-1",
        assignedAt: new Date("2027-01-10T07:30:00.000Z"),
      },
      { jobId: job.id, limit: 1_000_000 },
    );
    const second = await currentRepair(claimId);
    expect(second.id).not.toBe(first);
    expect(second.fee).toBe(8000);
    const ledgerBefore = await currentLedgerCount();

    for (const shown of [first, "r-unknown"]) {
      const outcome = await submit(claimId, shown);
      expect(outcome.status, shown).toBe(409);
      expect(outcome.thrown, shown).toBe(false);
      expect(outcome.body, shown).toEqual({ error: "conflict" });
    }
    // 缺字段、重复键同样按过期页面处理，不提交。
    const withoutId = new FormData();
    withoutId.set("intent", "submitAssignedWarrantyRepair");
    const duplicated = submitForm(second.id);
    duplicated.append("repairId", first);
    for (const fd of [withoutId, duplicated]) {
      const outcome = await submit(claimId, second.id, fd);
      expect(outcome.status).toBe(409);
      expect(outcome.thrown).toBe(false);
    }
    expect(await currentRepair(claimId)).toEqual(second);
    expect((await claimStore().get(claimId))?.status).toBe("reassigned");
    expect(await currentLedgerCount()).toBe(ledgerBefore);

    // 带页面上看到的新返修单 id 才提交成功。
    expect((await submit(claimId, second.id)).status).toBe(302);
    expect((await currentRepair(claimId)).status).toBe("submitted");
  });

  const INVALID_INTENTS: ReadonlyArray<
    readonly [string, (repairId: string) => FormData]
  > = [
    ["没有 intent", (repairId) => {
      const fd = new FormData();
      fd.set("repairId", repairId);
      return fd;
    }],
    ["空串", (repairId) => submitForm(repairId, { intent: "" })],
    ["大小写变了", (repairId) => submitForm(repairId, { intent: "SubmitAssignedWarrantyRepair" })],
    ["别的意图", (repairId) => submitForm(repairId, { intent: "cancel" })],
    ["重复键", (repairId) => {
      const fd = submitForm(repairId);
      fd.append("intent", "submitAssignedWarrantyRepair");
      return fd;
    }],
    ["File", (repairId) => {
      const fd = submitForm(repairId);
      fd.set("intent", new File(["x"], "x.txt"));
      return fd;
    }],
  ];

  it.each(INVALID_INTENTS)(
    "intent 不合法（%s）：400 invalid_intent，返修单不动",
    async (_label, build) => {
      const { submit } = await loadAsAssignee();
      const { claimId, repairId } = await seedReassignedRepair();

      const outcome = await submit(claimId, repairId, build(repairId));

      expect(outcome.status).toBe(400);
      expect(outcome.thrown).toBe(false);
      expect(outcome.body).toEqual({ error: "invalid_intent" });
      await expectStillAssigned(claimId);
    },
  );
});

describe.each(ENDED_REPAIRS)("返修单已是 %s", (status, enLabel, zhLabel, end) => {
  it("页面：状态文案恰好一处，没有「Submit repair」按钮（验收标准 2）", async () => {
    const { Page, open } = await loadAsAssignee();
    const { claimId, repairId } = await seedReassignedRepair();
    await end(claimId, repairId);

    const html = await renderPage(Page, (await open(claimId)).body);

    expect(labelCount(html, enLabel)).toBe(1);
    expect(buttonTagsByName(html, "Submit repair")).toHaveLength(0);
    expect(html).not.toContain('type="submit"');
  });

  it("zh-CN 页面：状态文案恰好一处，没有「提交返修」按钮（验收标准 3）", async () => {
    const { Page, open } = await loadAsAssignee();
    const { claimId, repairId } = await seedReassignedRepair();
    await end(claimId, repairId);
    await workerRouteState.repo!.updateUserLang("worker-2", "zh-CN");

    const html = await renderPage(Page, (await open(claimId)).body);

    expect(labelCount(html, zhLabel)).toBe(1);
    expect(buttonTagsByName(html, "提交返修")).toHaveLength(0);
    expect(html).not.toContain('type="submit"');
  });

  it("地址收回（#1596，验收标准 1）：页面请求与 .data 都没有 address / mapUrl 键，页面只剩城区、没有地图链接", async () => {
    const { Page, open } = await loadAsAssignee();
    const { claimId, repairId } = await seedReassignedRepair();
    await end(claimId, repairId);

    for (const suffix of ["", ".data"]) {
      const body = (await open(claimId, suffix)).body as object;
      expect(body, suffix || "页面请求").not.toHaveProperty("address");
      expect(body, suffix || "页面请求").not.toHaveProperty("mapUrl");
      expect(body, suffix || "页面请求").not.toHaveProperty("addressPurged");
    }

    const html = await renderPage(Page, (await open(claimId)).body);
    // 先断言城区行存在且唯一，再断言街道不出现（#1101）；「Open in Maps」
    // 链接一次都不出现（split 长度 1）。
    expect(html.split(">Suburb</dt>")).toHaveLength(2);
    expect(html).not.toContain("Main Street");
    expect(html.split(">Open in Maps</a>")).toHaveLength(1);
  });

  it("直接 POST 提交：409 conflict，返修单原样", async () => {
    const { submit } = await loadAsAssignee();
    const { claimId, repairId } = await seedReassignedRepair();
    await end(claimId, repairId);
    const before = await currentRepair(claimId);
    expect(before.status).toBe(status);
    const ledgerBefore = await currentLedgerCount();

    const outcome = await submit(claimId, repairId);

    expect(outcome.status).toBe(409);
    expect(outcome.thrown).toBe(false);
    expect(outcome.body).toEqual({ error: "conflict" });
    expect(await currentRepair(claimId)).toEqual(before);
    expect(await currentLedgerCount()).toBe(ledgerBefore);
  });
});

describe("返修单的门牌地址（#1596，验收标准 1）", () => {
  // 造数 seedReassignedRepair → seedOpenJob 的地址（app/test/worker-routes.ts）。
  const FULL_ADDRESS = "12 Main Street, Mt Wellington, Auckland, 1060";
  // 页面标记里 & 转义成 &amp;；.data 里的 mapUrl 是原值（& 不转义）。
  const MAP_URL_ATTR =
    "https://www.google.com/maps/search/?api=1&amp;query=12%20Main%20Street%2C%20Mt%20Wellington%2C%20Auckland%2C%201060";
  const MAP_URL_DATA = MAP_URL_ATTR.replace("&amp;", "&");

  /** 「Address」明细行的 <dd> 内容：先断言 <dt> 恰好一个（#1101），再取
   *  它后面那段来断地址与链接，不整页搜字。 */
  function addressRow(html: string): string {
    const parts = html.split(">Address</dt>");
    expect(parts, "恰好一个「Address」明细行").toHaveLength(2);
    const after = parts[1] ?? "";
    return after.slice(0, after.indexOf("</dd>"));
  }

  it("assigned：页面请求与 .data 都下发 address / mapUrl，页面有「Address」行、完整地址和 Open in Maps 链接", async () => {
    const { Page, open } = await loadAsAssignee();
    const { claimId } = await seedReassignedRepair();

    for (const suffix of ["", ".data"]) {
      const body = (await open(claimId, suffix)).body as object;
      expect(body, suffix || "页面请求").toMatchObject({
        address: FULL_ADDRESS,
        mapUrl: MAP_URL_DATA,
      });
    }

    const html = await renderPage(Page, (await open(claimId)).body);
    const row = addressRow(html);
    expect(row).toContain(FULL_ADDRESS);
    expect(row).toContain(`href="${MAP_URL_ATTR}"`);
    expect(row).toContain(">Open in Maps</a>");
  });

  it("submitted：返修还没结束，地址和地图链接仍然可见", async () => {
    const { Page, open } = await loadAsAssignee();
    const { claimId, repairId } = await seedReassignedRepair();
    await claimStore().submitRepair(repairId, ENDED_AT);

    const body = (await open(claimId)).body as object;
    expect(body).toMatchObject({
      status: "submitted",
      address: FULL_ADDRESS,
    });
    const html = await renderPage(Page, body);
    const row = addressRow(html);
    expect(row).toContain(FULL_ADDRESS);
    expect(row).toContain(`href="${MAP_URL_ATTR}"`);
  });

  it("地址已按保留期清除：只提示联系运营，不下发地址与地图链接", async () => {
    const { Page, open } = await loadAsAssignee();
    const { job, claimId } = await seedReassignedRepair();
    // ADR 0017「保存期限」：Job 地址的 90 天清空尚未实现，清空后 PG 读出
    // 来没有 addressStreet 键——造数直接删键，模拟清空后的读取结果。
    delete job.addressStreet;
    await workerRouteState.repo!.updateJob(job);

    for (const suffix of ["", ".data"]) {
      const body = (await open(claimId, suffix)).body as object;
      expect(body, suffix || "页面请求").not.toHaveProperty("address");
      expect(body, suffix || "页面请求").not.toHaveProperty("mapUrl");
      expect(body, suffix || "页面请求").toHaveProperty("addressPurged", true);
    }

    const html = await renderPage(Page, (await open(claimId)).body);
    const row = addressRow(html);
    expect(row).toContain(
      "Address cleared under the retention period. Please contact Operations.",
    );
    expect(row).not.toContain("Main Street");
    expect(html.split(">Open in Maps</a>")).toHaveLength(1);
  });
});

describe("送货类的送达地址（#1682，验收标准 1）", () => {
  // 造数 seedReassignedRepair 不支持 delivery：拿到 Job 后补上送货类
  // category 与 dropoff* 再 updateJob（判别送货类只看 dropoffStreet 是否
  // 存在，category 只是让造出来的 Job 名实相符）。
  const DROPOFF_ADDRESS = "9 Delivery Road, Penrose, Auckland, 1061";
  // 页面标记里 & 转义成 &amp;；.data 里的 dropoffMapUrl 是原值（& 不转义）。
  const DROPOFF_MAP_URL_ATTR =
    "https://www.google.com/maps/search/?api=1&amp;query=9%20Delivery%20Road%2C%20Penrose%2C%20Auckland%2C%201061";
  const DROPOFF_MAP_URL_DATA = DROPOFF_MAP_URL_ATTR.replace("&amp;", "&");

  async function seedDeliveryRepair() {
    const seeded = await seedReassignedRepair();
    const job = seeded.job;
    job.category = snapshotOfPreset("delivery");
    job.dropoffStreet = "9 Delivery Road";
    job.dropoffSuburb = "Penrose";
    job.dropoffCity = "Auckland";
    job.dropoffPostcode = "1061";
    await workerRouteState.repo!.updateJob(job);
    return seeded;
  }

  /** 「Drop-off address」明细行的 <dd> 内容：先断言 <dt> 恰好一个（#1101），
   *  再取它后面那段来断地址与链接，不整页搜字。 */
  function dropoffRow(html: string): string {
    const parts = html.split(">Drop-off address</dt>");
    expect(parts, "恰好一个「Drop-off address」明细行").toHaveLength(2);
    const after = parts[1] ?? "";
    return after.slice(0, after.indexOf("</dd>"));
  }

  it("assigned：页面请求与 .data 都下发 dropoffAddress / dropoffMapUrl，页面有「Drop-off address」行、完整送达地址和 Open in Maps 链接", async () => {
    const { Page, open } = await loadAsAssignee();
    const { claimId } = await seedDeliveryRepair();

    for (const suffix of ["", ".data"]) {
      const body = (await open(claimId, suffix)).body as object;
      expect(body, suffix || "页面请求").toMatchObject({
        dropoffAddress: DROPOFF_ADDRESS,
        dropoffMapUrl: DROPOFF_MAP_URL_DATA,
      });
    }

    const html = await renderPage(Page, (await open(claimId)).body);
    const row = dropoffRow(html);
    expect(row).toContain(DROPOFF_ADDRESS);
    expect(row).toContain(`href="${DROPOFF_MAP_URL_ATTR}"`);
    expect(row).toContain(">Open in Maps</a>");
    // 主地址行不受影响，仍然只有一行「Address」。
    expect(html.split(">Address</dt>")).toHaveLength(2);
  });

  it("submitted：返修还没结束，送达地址和地图链接仍然可见", async () => {
    const { Page, open } = await loadAsAssignee();
    const { claimId, repairId } = await seedDeliveryRepair();
    await claimStore().submitRepair(repairId, ENDED_AT);

    const body = (await open(claimId)).body as object;
    expect(body).toMatchObject({
      status: "submitted",
      dropoffAddress: DROPOFF_ADDRESS,
    });
    const html = await renderPage(Page, body);
    const row = dropoffRow(html);
    expect(row).toContain(DROPOFF_ADDRESS);
    expect(row).toContain(`href="${DROPOFF_MAP_URL_ATTR}"`);
  });

  it("非送货类（Job 没有 dropoff*）：assigned 也不下发送达地址键", async () => {
    const { Page, open } = await loadAsAssignee();
    const { claimId } = await seedReassignedRepair();

    for (const suffix of ["", ".data"]) {
      const body = (await open(claimId, suffix)).body as object;
      // 正向锚点：确实处在会下发主地址的状态，否定断言才有意义。
      expect(body, suffix || "页面请求").toHaveProperty("address");
      expect(body, suffix || "页面请求").not.toHaveProperty("dropoffAddress");
      expect(body, suffix || "页面请求").not.toHaveProperty("dropoffMapUrl");
    }

    const html = await renderPage(Page, (await open(claimId)).body);
    expect(html.split(">Drop-off address</dt>")).toHaveLength(1);
  });

  it.each(ENDED_REPAIRS.map((entry) => [entry[0], entry[3]] as const))(
    "返修单已是 %s：页面请求与 .data 都没有 dropoffAddress / dropoffMapUrl 键，页面没有送达地址行",
    async (_status, end) => {
      const { Page, open } = await loadAsAssignee();
      const { claimId, repairId } = await seedDeliveryRepair();
      await end(claimId, repairId);

      for (const suffix of ["", ".data"]) {
        const body = (await open(claimId, suffix)).body as object;
        expect(body, suffix || "页面请求").not.toHaveProperty("dropoffAddress");
        expect(body, suffix || "页面请求").not.toHaveProperty("dropoffMapUrl");
      }

      const html = await renderPage(Page, (await open(claimId)).body);
      // 先断言城区行存在且唯一，再断言送达街道不出现（#1101）；「Drop-off
      // address」明细行与「Open in Maps」链接一次都不出现。
      expect(html.split(">Suburb</dt>")).toHaveLength(2);
      expect(html).not.toContain("Delivery Road");
      expect(html.split(">Drop-off address</dt>")).toHaveLength(1);
      expect(html.split(">Open in Maps</a>")).toHaveLength(1);
    },
  );

  it("主地址已按保留期清除：送达地址一并不下发，页面只提示联系运营", async () => {
    const { Page, open } = await loadAsAssignee();
    const { job, claimId } = await seedDeliveryRepair();
    // ADR 0017「保存期限」：清空后 PG 读出来没有 addressStreet 键——造数
    // 直接删键，模拟清空后的读取结果。
    delete job.addressStreet;
    await workerRouteState.repo!.updateJob(job);

    for (const suffix of ["", ".data"]) {
      const body = (await open(claimId, suffix)).body as object;
      expect(body, suffix || "页面请求").not.toHaveProperty("dropoffAddress");
      expect(body, suffix || "页面请求").not.toHaveProperty("dropoffMapUrl");
      expect(body, suffix || "页面请求").toHaveProperty("addressPurged", true);
    }

    const html = await renderPage(Page, (await open(claimId)).body);
    expect(html.split(">Drop-off address</dt>")).toHaveLength(1);
    expect(html).not.toContain("Delivery Road");
  });

  it.each([
    ["原 Worker", "worker-1"],
    ["别的 Worker", "worker-3"],
  ])("%s 打开送货类返修单：页面请求与 .data 都 404，响应体不含送达街道", async (_label, userId) => {
    const { loader, commitLogin } = await loadRoute();
    const { claimId } = await seedDeliveryRepair();
    await seedOtherWorker();
    const cookie = await commitLogin(new Request("http://x/"), userId);

    for (const suffix of ["", ".data"]) {
      const outcome = await runLoader(
        loader,
        loaderArgsOf(claimId, { Cookie: cookie }, suffix),
      );
      expect(outcome.status, suffix || "页面请求").toBe(404);
      expect(outcome.thrown, suffix || "页面请求").toBe(true);
      expect(outcome.body, suffix || "页面请求").toBeNull();
      // 响应体是 null：再确认一次里面连送达地址字符串都没有（#1596 同款）。
      expect(JSON.stringify(outcome.body), suffix || "页面请求").not.toContain(
        "Delivery Road",
      );
    }
    await expectStillAssigned(claimId);
  });
});

describe("action 出错后回到页面", () => {
  it("409（提交时返修单已被取消）：页面显示冲突提示和当前状态，没有提交按钮", async () => {
    const { Page, open } = await loadAsAssignee();
    const { claimId, repairId } = await seedReassignedRepair();
    await claimStore().releaseRepair(
      repairId,
      "cancelled",
      ENDED_AT,
      "operator-1",
    );

    const html = await renderPage(
      Page,
      (await open(claimId)).body,
      { error: "conflict" },
    );

    expect(html).toContain(
      "This repair has changed since you opened the page.",
    );
    expect(labelCount(html, "Cancelled")).toBe(1);
    expect(buttonTagsByName(html, "Submit repair")).toHaveLength(0);
  });

  it("400（表单不合法）：页面显示提示，提交按钮还在", async () => {
    const { Page, open } = await loadAsAssignee();
    const { claimId } = await seedReassignedRepair();

    const html = await renderPage(
      Page,
      (await open(claimId)).body,
      { error: "invalid_intent" },
    );

    // 撇号在标记里被转义（&#x27;），断言取不含撇号的后半句。
    expect(html).toContain("submitted correctly. Refresh the page and try again.");
    expect(buttonTagsByName(html, "Submit repair")).toHaveLength(1);
  });
});

/** 本页的字典键与中英文案（含 #1594 要用的两个列表键），全部钉住。 */
const PINNED_TEXTS: ReadonlyArray<readonly [string, string, string]> = [
  ["worker.warrantyRepair.metaTitle", "Warranty repair · Labors", "返修单 · Labors"],
  ["worker.warrantyRepair.title", "Warranty repair", "返修单"],
  ["worker.warrantyRepair.job", "Job", "工单"],
  ["worker.warrantyRepair.suburb", "Suburb", "所在城区"],
  ["worker.warrantyRepair.address", "Address", "地址"],
  ["worker.warrantyRepair.addressPurged", "Address cleared under the retention period. Please contact Operations.", "地址已按保留期清除，请联系运营。"],
  ["worker.warrantyRepair.dropoffAddress", "Drop-off address", "送达地址"],
  ["worker.warrantyRepair.fee", "Repair fee", "返修费"],
  ["worker.warrantyRepair.feeHelp", "Paid by the platform when the requester confirms the repair.", "由平台出资，发单方确认返修后支付。"],
  ["worker.warrantyRepair.status", "Status", "状态"],
  ["worker.warrantyRepair.status.assigned", "Assigned", "已指派"],
  ["worker.warrantyRepair.status.submitted", "Submitted", "已提交"],
  ["worker.warrantyRepair.status.completed", "Completed", "已完成"],
  ["worker.warrantyRepair.status.timedOut", "Timed out", "超时"],
  ["worker.warrantyRepair.status.cancelled", "Cancelled", "已取消"],
  ["worker.warrantyRepair.description", "What needs fixing", "需要返修的问题"],
  ["worker.warrantyRepair.submit", "Submit repair", "提交返修"],
  ["worker.warrantyRepair.submitting", "Submitting…", "提交中…"],
  ["worker.warrantyRepair.submittedHint", "Submitted. Waiting for the requester to confirm the repair.", "已提交，等待发单方确认返修。"],
  ["worker.warrantyRepair.error.conflict", "This repair has changed since you opened the page. Refresh it to see the current state.", "这张返修单的状态已经变化，请刷新页面查看最新状态。"],
  ["worker.warrantyRepair.error.invalid_intent", "The form wasn't submitted correctly. Refresh the page and try again.", "表单提交不正确，请刷新页面后重试。"],
  ["worker.warrantyRepair.list.title", "Repairs", "返修"],
  ["worker.warrantyRepair.list.open", "Open repair", "打开返修单"],
];

describe("文案与说明翻译（验收标准 3）", () => {
  it("字典里 worker.warrantyRepair.* 的键与上面钉住的一一对应，中英文都有值", () => {
    expect(Object.keys(enWorkerWarrantyRepair).sort()).toEqual(
      PINNED_TEXTS.map(([key]) => key).sort(),
    );
  });

  it.each(PINNED_TEXTS)("%s：en / zh-CN 文案钉住", (key, en, zhCN) => {
    expect(t("en", key as MessageKey)).toBe(en);
    expect(t("zh-CN", key as MessageKey)).toBe(zhCN);
  });

  it("en：页面文案齐全，说明是原文（与界面语言相同，不翻译、没有机器翻译标记）", async () => {
    const { Page, meta, open } = await loadAsAssignee();
    const { claimId } = await seedReassignedRepair();

    const { body } = await open(claimId);

    // 下发的字段只有这些——assigned 的门牌地址按 #1596 经 address /
    // mapUrl 下发（值为 undefined 的 translated 在序列化时会被丢掉，
    // 这里同样不计）。
    const sent = Object.fromEntries(
      Object.entries(body as object).filter(([, value]) => value !== undefined),
    );
    expect(Object.keys(sent).sort()).toEqual([
      "address",
      "canSubmit",
      "claimId",
      "description",
      "fee",
      "lang",
      "mapUrl",
      "repairId",
      "status",
      "statusLabel",
      "suburb",
      "title",
    ]);
    expect(body).toMatchObject({
      lang: "en",
      title: "Fix kitchen tap",
      suburb: "Mt Wellington",
      address: "12 Main Street, Mt Wellington, Auckland, 1060",
      mapUrl:
        "https://www.google.com/maps/search/?api=1&query=12%20Main%20Street%2C%20Mt%20Wellington%2C%20Auckland%2C%201060",
      fee: "NZ$50.00",
      status: "assigned",
      statusLabel: "Assigned",
      canSubmit: true,
      description: DESCRIPTION,
    });
    expect(meta({ loaderData: body })).toEqual([
      { title: "Warranty repair · Labors" },
    ]);

    const html = await renderPage(Page, body);
    for (const text of [
      "Warranty repair",
      "Job",
      "Fix kitchen tap",
      "Suburb",
      "Mt Wellington",
      "Address",
      "12 Main Street, Mt Wellington, Auckland, 1060",
      "Repair fee",
      "NZ$50.00",
      "Status",
      "Assigned",
      "What needs fixing",
      DESCRIPTION,
    ]) {
      expect(html, text).toContain(text);
    }
    expect(buttonTagsByName(html, "Submit repair")).toHaveLength(1);
    expect(html).not.toContain(t("en", "common.translation.machineTranslated"));
    expect(html).not.toContain(t("en", "common.translation.showOriginal"));
    // 门牌地址（#1596）：「Address」行和「Open in Maps」链接各恰好一处。
    expect(html.split(">Address</dt>")).toHaveLength(2);
    expect(html.split(">Open in Maps</a>")).toHaveLength(2);
  });

  it("zh-CN：界面是中文，英文说明显示机器翻译（带机器翻译标记、可看原文）", async () => {
    const { Page, meta, open } = await loadAsAssignee();
    const { claimId } = await seedReassignedRepair();
    await workerRouteState.repo!.updateUserLang("worker-2", "zh-CN");

    const { body } = await open(claimId);

    expect(body).toMatchObject({
      lang: "zh-CN",
      fee: formatNzd(5000, "zh-CN"),
      statusLabel: "已指派",
      description: DESCRIPTION,
      translated: `[zh-CN] ${DESCRIPTION}`,
    });
    expect(meta({ loaderData: body })).toEqual([{ title: "返修单 · Labors" }]);

    const html = await renderPage(Page, body);
    for (const text of [
      "返修单",
      "工单",
      "Fix kitchen tap",
      "所在城区",
      "Mt Wellington",
      "地址",
      "12 Main Street, Mt Wellington, Auckland, 1060",
      "在地图中打开",
      "返修费",
      formatNzd(5000, "zh-CN"),
      "状态",
      "已指派",
      "需要返修的问题",
      `[zh-CN] ${DESCRIPTION}`,
      DESCRIPTION,
      t("zh-CN", "common.translation.machineTranslated"),
      t("zh-CN", "common.translation.showOriginal"),
    ]) {
      expect(html, text).toContain(text);
    }
    expect(buttonTagsByName(html, "提交返修")).toHaveLength(1);
    expect(buttonTagsByName(html, "Submit repair")).toHaveLength(0);
    // 门牌地址（#1596）：中文页同样下发，「地址」行和地图链接各恰好一处。
    expect(html.split(">地址</dt>")).toHaveLength(2);
    expect(html.split(">在地图中打开</a>")).toHaveLength(2);
  });

  it("en 的 Worker 看中文说明：显示译文、机器翻译标记与原文", async () => {
    const { Page, open } = await loadAsAssignee();
    const description = { text: "厨房水龙头一直在滴水。", lang: "zh-CN" as const };
    const { claimId } = await seedReassignedRepair({ description });

    const { body } = await open(claimId);

    expect(body).toMatchObject({
      lang: "en",
      description: description.text,
      translated: `[en] ${description.text}`,
    });
    const html = await renderPage(Page, body);
    expect(html).toContain(`[en] ${description.text}`);
    expect(html).toContain(t("en", "common.translation.machineTranslated"));
    expect(html).toContain(description.text);
  });

  it("zh-CN：冲突提示、表单错误提示、已提交提示都是中文", async () => {
    const { Page, open } = await loadAsAssignee();
    const { claimId, repairId } = await seedReassignedRepair();
    await workerRouteState.repo!.updateUserLang("worker-2", "zh-CN");
    const assigned = (await open(claimId)).body;

    const conflict = await renderPage(Page, assigned, { error: "conflict" });
    expect(conflict).toContain("这张返修单的状态已经变化，请刷新页面查看最新状态。");
    const invalid = await renderPage(Page, assigned, { error: "invalid_intent" });
    expect(invalid).toContain("表单提交不正确，请刷新页面后重试。");

    await claimStore().submitRepair(repairId, ENDED_AT);
    const submitted = await renderPage(Page, (await open(claimId)).body);
    expect(submitted).toContain("已提交，等待发单方确认返修。");
    expect(labelCount(submitted, "已提交")).toBe(1);
    expect(buttonTagsByName(submitted, "提交返修")).toHaveLength(0);
  });
});
