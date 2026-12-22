// /worker/identity 的 loader 与渲染（#2541，身份核验 2a/14）：Requester /
// Operator（general / finance）页面与 .data 请求都 403；六种状态各种一组
// 记录到 InMemoryIdentityVerificationStore，loader 推导出对应状态、页面
// 状态元素显示对应文字（按 data-testid 抓元素，不在整段 HTML 里搜字）；
// 已驳回显示驳回理由；loader 返回不含证件照 / 自拍 ref 与密文；zh-CN 下
// 状态元素是中文。mock 夹具见 app/test/worker-routes.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";

import type { InMemoryIdentityVerificationStore } from "../core/identity-verification";
import {
  ID_NUMBER_ENC,
  LEGAL_NAME_ENC,
} from "../core/identity-verification-contract";
import type { Lang } from "../i18n";
import type { Route } from "./+types/worker.identity";
import {
  catchThrown,
  resetWorkerRouteState,
  seedWorkerRouteUsers,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

beforeEach(async () => {
  resetWorkerRouteState();
  await seedWorkerRouteUsers(workerRouteState.repo!);
});

// 有效期远在将来 / 早已过去：loader 用真实时钟取「今天」。
const VALID_UNTIL = "2099-12-31";
const EXPIRED_ON = "2020-01-01";
const AT = new Date("2026-12-11T08:00:00.000Z");
const REJECT_REASON = "Photo is too blurry to read the licence number";

async function loadPage() {
  vi.resetModules();
  const route = await import("./worker.identity");
  const { commitLogin } = await import("../auth/session.server");
  const { getServerIdentityVerificationStore } = await import(
    "../core/marketplace.server"
  );
  return {
    loader: route.loader,
    Page: route.default,
    commitLogin,
    store: getServerIdentityVerificationStore() as InMemoryIdentityVerificationStore,
  };
}

function loaderArgs(cookie: string, path = "/worker/identity"): Route.LoaderArgs {
  return {
    request: new Request(`http://x${path}`, { headers: { Cookie: cookie } }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

let refCounter = 0;
/** 照片 ref：形状合法的 UUID，每次不同，便于断言 ref 原文不出现在 loader 返回里。 */
function newRef(): string {
  refCounter += 1;
  return `3fa85f64-5717-4562-b3fc-${refCounter.toString().padStart(12, "0")}`;
}

/** 提交一条 pending 记录，返回 id 与两个 ref。 */
async function submit(
  store: InMemoryIdentityVerificationStore,
  expiresOn = VALID_UNTIL,
  workerId = "worker-1",
) {
  const id = `iv-${newRef()}`;
  const idPhotoRef = newRef();
  const selfieRef = newRef();
  const result = await store.submit({
    id,
    workerId,
    documentType: "passport",
    expiresOn,
    idPhotoRef,
    selfieRef,
    submittedAt: AT,
  });
  expect(result.ok).toBe(true);
  return { id, refs: [idPhotoRef, selfieRef] };
}

async function approve(store: InMemoryIdentityVerificationStore, id: string) {
  const result = await store.review(id, {
    verified: true,
    reviewerId: "operator-1",
    at: AT,
    legalNameEnc: LEGAL_NAME_ENC,
    idNumberEnc: ID_NUMBER_ENC,
  });
  expect(result.ok).toBe(true);
}

async function reject(store: InMemoryIdentityVerificationStore, id: string) {
  const result = await store.review(id, {
    verified: false,
    reason: REJECT_REASON,
    reviewerId: "operator-1",
    at: AT,
  });
  expect(result.ok).toBe(true);
}

type Seeded = { refs: string[] };

/** 六种状态的造数：返回种下的全部 ref（隐私断言用）。 */
const SCENARIOS: {
  name: string;
  seed: (store: InMemoryIdentityVerificationStore) => Promise<Seeded>;
  status: string;
  pendingResubmission: boolean;
  en: string;
  zhCN: string;
}[] = [
  {
    name: "未提交",
    seed: async () => ({ refs: [] }),
    status: "none",
    pendingResubmission: false,
    en: "Not submitted",
    zhCN: "未提交",
  },
  {
    name: "待审核",
    seed: async (store) => submit(store),
    status: "pending",
    pendingResubmission: false,
    en: "Under review",
    zhCN: "待审核",
  },
  {
    name: "已通过",
    seed: async (store) => {
      const first = await submit(store);
      await approve(store, first.id);
      return first;
    },
    status: "verified",
    pendingResubmission: false,
    en: "Verified",
    zhCN: "已通过",
  },
  {
    name: "已通过且新提交待审核",
    seed: async (store) => {
      const first = await submit(store);
      await approve(store, first.id);
      const second = await submit(store);
      return { refs: [...first.refs, ...second.refs] };
    },
    status: "verified",
    pendingResubmission: true,
    en: "Verified · new submission under review",
    zhCN: "已通过 · 新提交待审核",
  },
  {
    name: "已驳回",
    seed: async (store) => {
      const first = await submit(store);
      await reject(store, first.id);
      return first;
    },
    status: "rejected",
    pendingResubmission: false,
    en: "Rejected",
    zhCN: "已驳回",
  },
  {
    name: "已过期",
    seed: async (store) => {
      const first = await submit(store, EXPIRED_ON);
      await approve(store, first.id);
      return first;
    },
    status: "expired",
    pendingResubmission: false,
    en: "Expired",
    zhCN: "已过期",
  },
];

/** createRoutesStub 渲染整页（hydrationData 注入 loaderData）。 */
function renderPage(Page: ComponentType, loaderData: unknown): string {
  const Stub = createRoutesStub([
    { id: "page", path: "/worker/identity", Component: Page },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: ["/worker/identity"],
      hydrationData: { loaderData: { page: loaderData } },
    }),
  );
}

/** 页面上指定 testid 元素的文本（每个元素一项）。 */
function textsOf(html: string, testId: string): string[] {
  return Array.from(
    html.matchAll(new RegExp(`<[a-z]+ [^>]*data-testid="${testId}"[^>]*>([^<]*)<`, "g")),
    (match) => match[1]!.replace(/&#x27;/g, "'").replace(/&amp;/g, "&"),
  );
}

describe("/worker/identity loader：门禁", () => {
  // seedWorkerRouteUsers 的 operator-1 是 finance 档；general 档另建一个。
  it.each([
    ["Requester", "requester-1", "/worker/identity"],
    ["Requester .data", "requester-1", "/worker/identity.data"],
    ["Operator finance", "operator-1", "/worker/identity"],
    ["Operator finance .data", "operator-1", "/worker/identity.data"],
    ["Operator general", "operator-general", "/worker/identity"],
    ["Operator general .data", "operator-general", "/worker/identity.data"],
  ])("%s：403", async (_label, userId, path) => {
    const { loader, commitLogin } = await loadPage();
    await workerRouteState.repo!.createUser({
      id: "operator-general",
      phone: "+64210009991",
      role: "operator",
      operatorPermission: "general",
    });
    const cookie = await commitLogin(new Request("http://x/"), userId);

    const caught = await catchThrown(() => loader(loaderArgs(cookie, path)));

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("未登录：302 到 /login", async () => {
    const { loader } = await loadPage();

    const caught = await catchThrown(() => loader(loaderArgs("")));

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    expect((caught as Response).headers.get("Location")).toMatch(/^\/login/);
  });
});

describe.each(SCENARIOS)("/worker/identity：$name", (scenario) => {
  it(`loader 推导出 ${scenario.status}，不下发 ref 与密文`, async () => {
    const { loader, commitLogin, store } = await loadPage();
    const seeded = await scenario.seed(store);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = await loader(loaderArgs(cookie));

    expect(data.status).toBe(scenario.status);
    expect(data.pendingResubmission).toBe(scenario.pendingResubmission);
    const json = JSON.stringify(data);
    for (const ref of seeded.refs) {
      expect(json).not.toContain(ref);
    }
    for (const forbidden of [
      "idPhotoRef",
      "selfieRef",
      "avatarRef",
      "legalNameEnc",
      "idNumberEnc",
      LEGAL_NAME_ENC,
      ID_NUMBER_ENC,
      "iv-",
    ]) {
      expect(json).not.toContain(forbidden);
    }
  });

  it.each([
    ["en", "en"],
    ["zh-CN", "zhCN"],
  ] as const)("页面（%s）状态元素显示对应文字", async (lang, field) => {
    const { loader, Page, commitLogin, store } = await loadPage();
    await scenario.seed(store);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = await loader(loaderArgs(cookie));

    const html = renderPage(Page, { ...data, lang: lang as Lang });

    expect(textsOf(html, "identity-status")).toEqual([scenario[field]]);
    // 不回显证件照与自拍：没有 <img>，也没有 /photos 链接。
    expect(html).not.toContain("<img");
    expect(html).not.toContain("/photos");
  });
});

describe("/worker/identity：驳回理由与他人记录", () => {
  it("已驳回：页面显示驳回理由原文；其他状态不渲染理由元素", async () => {
    const { loader, Page, commitLogin, store } = await loadPage();
    const first = await submit(store);
    await reject(store, first.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = await loader(loaderArgs(cookie));
    expect(data.rejectReason).toBe(REJECT_REASON);
    expect(textsOf(renderPage(Page, data), "identity-reject-reason")).toEqual([
      REJECT_REASON,
    ]);

    // 重新提交后（待审核）理由不再下发，元素也不渲染。
    await submit(store);
    const pending = await loader(loaderArgs(cookie));
    expect(pending.status).toBe("pending");
    expect(pending.rejectReason).toBeNull();
    const html = renderPage(Page, pending);
    expect(textsOf(html, "identity-status")).toEqual(["Under review"]);
    expect(textsOf(html, "identity-reject-reason")).toEqual([]);
  });

  it("已通过后重新提交被驳回：仍显示已通过，不下发驳回理由", async () => {
    const { loader, commitLogin, store } = await loadPage();
    const first = await submit(store);
    await approve(store, first.id);
    const second = await submit(store);
    await reject(store, second.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = await loader(loaderArgs(cookie));

    expect(data.status).toBe("verified");
    expect(data.pendingResubmission).toBe(false);
    expect(data.rejectReason).toBeNull();
  });

  it("只看自己的：worker-2 已通过，worker-1 仍是未提交", async () => {
    const { loader, commitLogin, store } = await loadPage();
    const other = await submit(store, VALID_UNTIL, "worker-2");
    await approve(store, other.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = await loader(loaderArgs(cookie));

    expect(data.status).toBe("none");
    expect(data.latest).toBeNull();
  });
});
