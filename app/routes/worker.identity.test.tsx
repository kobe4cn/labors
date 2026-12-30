// /worker/identity 的 loader 与渲染（#2541，身份核验 2a/14）：Requester /
// Operator（general / finance）页面与 .data 请求都 403；六种状态各种一组
// 记录到 InMemoryIdentityVerificationStore，loader 推导出对应状态、页面
// 状态元素显示对应文字（按 data-testid 抓元素，不在整段 HTML 里搜字）；
// 已驳回显示驳回理由；loader 返回不含证件照 / 自拍 ref 与密文；zh-CN 下
// 状态元素是中文。mock 夹具见 app/test/worker-routes.ts。
// action（#2542）：合法提交写 pending、存两张照片、redirect，返回不含
// ref；已有 pending / 校验失败一律 400 + 错误码，不写记录、不存照片；
// Requester / Operator 403；跨站 403。表单只在没有 pending 时渲染。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";

import type {
  InMemoryIdentityVerificationStore,
  PassportCountry,
  WorkRightsType,
} from "../core/identity-verification";
import { InMemoryPhotoStore } from "../core/fakes/photo-store";
import { RecordingTranslator } from "../core/fakes/translation";
import { MAX_PHOTO_BYTES } from "../worker/evidence-form";
import {
  ID_NUMBER_ENC,
  LEGAL_NAME_ENC,
  VISA_NUMBER_ENC,
} from "../core/identity-verification-contract";
import { formatDayKey } from "../i18n/datetime";
import { t, type Lang } from "../i18n";
import type { Route } from "./+types/worker.identity";
import {
  catchThrown,
  resetWorkerRouteState,
  seedWorkerRouteUsers,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
  workerRouteTranslationModule,
} from "../test/worker-routes";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());
vi.mock("../translate/translator.server", () => workerRouteTranslationModule());

// photo-store.server 的 mock：getServerPhotoStore 返回共享实例，puts 记录
// 每次 put（断言失败路径不存照片；写法同 worker.credentials.test.ts）。
const photoState = { store: undefined as InMemoryPhotoStore | undefined };
vi.mock("../photos/photo-store.server", () => ({
  getServerPhotoStore: () => (photoState.store ??= new InMemoryPhotoStore()),
  closeServerPhotoStore: async () => {},
}));

beforeEach(async () => {
  resetWorkerRouteState();
  photoState.store = new InMemoryPhotoStore();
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
    action: route.action,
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

/** 提交一条 pending 记录，返回 id 与两个 ref；带工作权利时一并种下（#2753）。 */
async function submit(
  store: InMemoryIdentityVerificationStore,
  expiresOn = VALID_UNTIL,
  workerId = "worker-1",
  workRights: {
    type?: WorkRightsType;
    passportCountry?: PassportCountry;
    proofRef?: string;
  } = {},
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
    ...(workRights.type === undefined ? {} : { workRightsType: workRights.type }),
    ...(workRights.passportCountry === undefined
      ? {}
      : { passportCountry: workRights.passportCountry }),
    ...(workRights.proofRef === undefined ? {} : { workRightsProofRef: workRights.proofRef }),
  });
  expect(result.ok).toBe(true);
  return { id, refs: [idPhotoRef, selfieRef] };
}

/**
 * 审核通过：开放工签要传 visaExpiresOn（visaNumberEnc 用形状合法的假密文，
 * #2753），公民 / 居民不传（与 identity-review 的实际操作一致，不走它）。
 */
async function approve(
  store: InMemoryIdentityVerificationStore,
  id: string,
  workRights: { type?: WorkRightsType; visaExpiresOn?: string } = {},
) {
  const result = await store.review(id, {
    verified: true,
    reviewerId: "operator-1",
    at: AT,
    legalNameEnc: LEGAL_NAME_ENC,
    idNumberEnc: ID_NUMBER_ENC,
    ...(workRights.type === undefined ? {} : { workRightsType: workRights.type }),
    ...(workRights.visaExpiresOn === undefined
      ? {}
      : { visaExpiresOn: workRights.visaExpiresOn, visaNumberEnc: VISA_NUMBER_ENC }),
  });
  expect(result.ok).toBe(true);
}

async function reject(
  store: InMemoryIdentityVerificationStore,
  id: string,
  reason: string = REJECT_REASON,
) {
  const result = await store.review(id, {
    verified: false,
    reason,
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
function renderPage(Page: ComponentType, loaderData: unknown, actionData?: unknown): string {
  const Stub = createRoutesStub([
    { id: "page", path: "/worker/identity", Component: Page },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: ["/worker/identity"],
      hydrationData: {
        loaderData: { page: loaderData },
        ...(actionData === undefined ? {} : { actionData: { page: actionData } }),
      },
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

/** 驳回理由元素里各 <p> 的文本（按出现顺序）：理由经 TranslatedText
 *  （#3535）包进 <p>，textsOf 只抓元素的直接文本节点，会拿到空串。
 *  没有译文时只有一个 <p>（原文）；有译文时先是译文、展开区里是原文。 */
function rejectReasonParagraphsOf(html: string): string[] {
  const match = html.match(
    /<dd [^>]*data-testid="identity-reject-reason"[^>]*>([\s\S]*?)<\/dd>/,
  );
  if (match === null) {
    return [];
  }
  return Array.from(
    match[1]!.matchAll(/<p[^>]*>([^<]*)<\/p>/g),
    (p) => p[1]!.replace(/&#x27;/g, "'").replace(/&amp;/g, "&"),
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

// 提交成功提示靠 URL 参数（#1112 多实例约束，写法同 worker.me.auto-grab 的
// ?saved=1）：只有字面 "1" 算成功，其他取值都不显示提示。
describe("/worker/identity loader：?submitted 提示参数", () => {
  it.each([
    ["?submitted=1", "/worker/identity?submitted=1", true],
    ["?submitted=0", "/worker/identity?submitted=0", false],
    ["?submitted=（空串）", "/worker/identity?submitted=", false],
    ["?submitted=2", "/worker/identity?submitted=2", false],
    ["无参数", "/worker/identity", false],
  ])("%s：loader 返回 submitted = %s", async (_label, path, expected) => {
    const { loader, commitLogin } = await loadPage();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = await loader(loaderArgs(cookie, path));

    expect(data.submitted).toBe(expected);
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
      "workRightsProofRef",
      "legalNameEnc",
      "idNumberEnc",
      "visaNumberEnc",
      LEGAL_NAME_ENC,
      ID_NUMBER_ENC,
      VISA_NUMBER_ENC,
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
  it("已驳回：页面显示驳回理由原文；其他状态不渲染理由元素；非驳回状态不调翻译", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, Page, commitLogin, store } = await loadPage();
    const first = await submit(store);
    await reject(store, first.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = await loader(loaderArgs(cookie));
    expect(data.rejectReason).toBe(REJECT_REASON);
    // en 阅读者读英文理由：同语言不翻译，理由元素只有一个 <p>（原文）。
    expect(translator.calls).toHaveLength(0);
    expect(rejectReasonParagraphsOf(renderPage(Page, data))).toEqual([
      REJECT_REASON,
    ]);

    // 重新提交后（待审核）理由不再下发，元素也不渲染，也不调翻译。
    await submit(store);
    const pending = await loader(loaderArgs(cookie));
    expect(pending.status).toBe("pending");
    expect(pending.rejectReason).toBeNull();
    const html = renderPage(Page, pending);
    expect(textsOf(html, "identity-status")).toEqual(["Under review"]);
    expect(textsOf(html, "identity-reject-reason")).toEqual([]);
    expect(translator.calls).toHaveLength(0);
  });

  it("已通过后重新提交被驳回：仍显示已通过，不下发驳回理由，也不调翻译", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin, store } = await loadPage();
    const first = await submit(store);
    await approve(store, first.id);
    const second = await submit(store);
    // 中文理由 + en 阅读者：若按最新记录的理由翻译就会调上游；状态是
    // verified（非驳回）时必须一次都不调（#3535 验收标准 2）。
    await reject(store, second.id, "证件照片模糊，无法读取证件号码");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = await loader(loaderArgs(cookie));

    expect(data.status).toBe("verified");
    expect(data.pendingResubmission).toBe(false);
    expect(data.rejectReason).toBeNull();
    expect(data).not.toHaveProperty("translatedRejectReason");
    expect(translator.calls).toHaveLength(0);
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

// 驳回理由按阅读者语言机翻（#3535，写法同 worker.me 的 Ban 理由 #3533）：
// 运营写的理由没有存语言，先按内容推断原文语言再翻；同语言与上游失败都
// 不下发 translatedRejectReason，页面显示原文、照常 200。
describe("/worker/identity：驳回理由机翻", () => {
  const REASON = "证件照片模糊，无法读取证件号码";

  it("中文理由、en 阅读者：loader 下发 translatedRejectReason，页面显示译文、机翻标记与 Show original", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, Page, commitLogin, store } = await loadPage();
    const first = await submit(store);
    await reject(store, first.id, REASON);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = await loader(loaderArgs(cookie));
    expect(data.rejectReason).toBe(REASON);
    // 译文是 RecordingTranslator 的假译文口径（[en] 原文），恰好调一次
    // 上游、目标语言是阅读者语言。
    expect(data.translatedRejectReason).toBe(`[en] ${REASON}`);
    expect(translator.calls).toEqual([{ text: REASON, toLang: "en" }]);

    const html = renderPage(Page, data);
    // 有译文：理由元素里先是译文 <p>、展开区里是原文 <p>。
    expect(rejectReasonParagraphsOf(html)).toEqual([`[en] ${REASON}`, REASON]);
    expect(html).toContain(t("en", "common.translation.machineTranslated"));
    expect(html).toContain(t("en", "common.translation.showOriginal"));
  });

  it("中文理由、zh-CN 阅读者：同语言不翻译、不带 translatedRejectReason，页面显示原文、无机翻标记", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, Page, commitLogin, store } = await loadPage();
    const first = await submit(store);
    await reject(store, first.id, REASON);
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = await loader(loaderArgs(cookie));
    expect(data.rejectReason).toBe(REASON);
    expect("translatedRejectReason" in data).toBe(false);
    // 同语言连 Translator 都不调。
    expect(translator.calls).toHaveLength(0);

    const html = renderPage(Page, data);
    expect(rejectReasonParagraphsOf(html)).toEqual([REASON]);
    // 机翻标记 / 展开区在上一条用例里出现过，这里的否定断言不是空过。
    expect(html).not.toContain(
      t("zh-CN", "common.translation.machineTranslated"),
    );
    expect(html).not.toContain(t("zh-CN", "common.translation.showOriginal"));
  });

  it("翻译上游失败：loader 照常返回，不带 translatedRejectReason，页面显示原文、无机翻标记，恰好记一行日志", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    workerRouteState.translation.translator = {
      translate: async () => {
        throw new Error("boom");
      },
    };
    const { loader, Page, commitLogin, store } = await loadPage();
    const first = await submit(store);
    await reject(store, first.id, REASON);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // translateContent 把失败收口成 undefined，loader 不往外抛、页面 200。
    const data = await loader(loaderArgs(cookie));
    expect(data.rejectReason).toBe(REASON);
    expect("translatedRejectReason" in data).toBe(false);

    const html = renderPage(Page, data);
    expect(rejectReasonParagraphsOf(html)).toEqual([REASON]);
    expect(html).not.toContain(t("en", "common.translation.machineTranslated"));
    // 一次翻译失败恰好记一行 console.error，文案固定、不带正文（#1361）；
    // 理由是身份核验相关文本，日志里不出现原文。
    expect(err.mock.calls).toEqual([["内容翻译失败，显示原文（Error）"]]);
    err.mockRestore();
  });
});

// 工作权利状态区块（#2753，ADR 0023）：五种状态各有徽章；已通过的开放
// 工签显示签证到期日；过期显示「已过期，需要重新提交」并可以重新提交
// （表单渲染）；存量记录（已通过但工作权利列为空）显示「未提交」。开放
// 工签的通过直接调 InMemory Store 的 review（传 visaExpiresOn 与形状合法
// 的 visaNumberEnc），不走 identity-review.ts。
describe("/worker/identity：工作权利状态", () => {
  it("已通过的开放工签：状态「已通过」，显示类型与签证到期日；loader 不带证明 ref", async () => {
    const { loader, Page, commitLogin, store } = await loadPage();
    const proof = newRef();
    const first = await submit(store, VALID_UNTIL, "worker-1", {
      type: "open_work_visa",
      proofRef: proof,
    });
    await approve(store, first.id, { type: "open_work_visa", visaExpiresOn: "2099-06-30" });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = await loader(loaderArgs(cookie));

    expect(data.workRights).toEqual({
      status: "verified",
      type: "open_work_visa",
      visaExpiresOn: "2099-06-30",
    });
    expect(JSON.stringify(data)).not.toContain(proof);
    const html = renderPage(Page, data);
    expect(textsOf(html, "work-rights-status")).toEqual(["Verified"]);
    expect(textsOf(html, "work-rights-type")).toEqual([
      "Open work visa that allows self-employment",
    ]);
    expect(textsOf(html, "work-rights-visa-expires-on")).toEqual([
      formatDayKey("2099-06-30", "en"),
    ]);
  });

  it("开放工签到期日早于今天：状态「已过期」、显示提示与到期日，表单可用（可重新提交）", async () => {
    const { loader, Page, commitLogin, store } = await loadPage();
    const first = await submit(store, VALID_UNTIL, "worker-1", { type: "open_work_visa" });
    await approve(store, first.id, { type: "open_work_visa", visaExpiresOn: EXPIRED_ON });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = await loader(loaderArgs(cookie));

    expect(data.workRights.status).toBe("expired");
    expect(data.canSubmit).toBe(true);
    const html = renderPage(Page, data);
    expect(textsOf(html, "work-rights-status")).toEqual(["Expired"]);
    expect(textsOf(html, "work-rights-expired-hint")).toEqual([
      "Expired. Submit again to keep working.",
    ]);
    expect(textsOf(html, "work-rights-visa-expires-on")).toEqual([
      formatDayKey(EXPIRED_ON, "en"),
    ]);
    expect(html.match(/<form/g)).toHaveLength(1);
  });

  it.each([
    ["en", "Verified", "Open work visa that allows self-employment", "Visa expires on"],
    ["zh-CN", "已通过", "允许自雇的开放工作签证", "签证有效期至"],
  ] as const)("%s：开放工签通过的徽章、类型与到期日字段文案", async (lang, badge, typeText, visaLabel) => {
    const { loader, Page, commitLogin, store } = await loadPage();
    const first = await submit(store, VALID_UNTIL, "worker-1", { type: "open_work_visa" });
    await approve(store, first.id, { type: "open_work_visa", visaExpiresOn: "2099-06-30" });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = await loader(loaderArgs(cookie));

    const html = renderPage(Page, { ...data, lang: lang as Lang });

    expect(textsOf(html, "work-rights-status")).toEqual([badge]);
    expect(textsOf(html, "work-rights-type")).toEqual([typeText]);
    expect(textsOf(html, "work-rights-visa-expires-on")).toEqual([
      formatDayKey("2099-06-30", lang),
    ]);
    expect(html).toMatch(new RegExp(`>${visaLabel}<`));
  });

  it("存量记录：已通过但工作权利为空 → 状态「未提交」，可以重新提交", async () => {
    const { loader, Page, commitLogin, store } = await loadPage();
    const first = await submit(store);
    await approve(store, first.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = await loader(loaderArgs(cookie));

    expect(data.workRights).toEqual({ status: "none", type: null, visaExpiresOn: null });
    expect(data.canSubmit).toBe(true);
    const html = renderPage(Page, data);
    expect(textsOf(html, "work-rights-status")).toEqual(["Not submitted"]);
    expect(html.match(/<form/g)).toHaveLength(1);
  });

  it("提交带类型待审核：工作权利徽章「待审核」（身份状态同为待审核）", async () => {
    const { loader, Page, commitLogin, store } = await loadPage();
    await submit(store, VALID_UNTIL, "worker-1", { type: "citizen" });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = await loader(loaderArgs(cookie));

    expect(data.status).toBe("pending");
    expect(data.workRights).toEqual({ status: "pending", type: "citizen", visaExpiresOn: null });
    const html = renderPage(Page, data);
    expect(textsOf(html, "work-rights-status")).toEqual(["Under review"]);
    expect(textsOf(html, "identity-status")).toEqual(["Under review"]);
  });

  it("提交带类型被驳回：工作权利徽章「已驳回」", async () => {
    const { loader, Page, commitLogin, store } = await loadPage();
    const first = await submit(store, VALID_UNTIL, "worker-1", { type: "citizen" });
    await reject(store, first.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = await loader(loaderArgs(cookie));

    expect(data.workRights.status).toBe("rejected");
    const html = renderPage(Page, data);
    expect(textsOf(html, "work-rights-status")).toEqual(["Rejected"]);
    expect(textsOf(html, "identity-status")).toEqual(["Rejected"]);
  });

  it("中文界面：徽章、类型、到期日字段与过期提示都是中文", async () => {
    const { loader, Page, commitLogin, store } = await loadPage();
    const first = await submit(store, VALID_UNTIL, "worker-1", { type: "open_work_visa" });
    await approve(store, first.id, { type: "open_work_visa", visaExpiresOn: EXPIRED_ON });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = await loader(loaderArgs(cookie));

    const html = renderPage(Page, { ...data, lang: "zh-CN" as Lang });

    expect(textsOf(html, "work-rights-status")).toEqual(["已过期"]);
    expect(textsOf(html, "work-rights-type")).toEqual(["允许自雇的开放工作签证"]);
    expect(textsOf(html, "work-rights-expired-hint")).toEqual(["已过期，需要重新提交。"]);
    expect(textsOf(html, "work-rights-visa-expires-on")).toEqual([formatDayKey(EXPIRED_ON, "zh-CN")]);
  });

  // 身份已通过但工作权利过期 / 缺失（#2842，ADR 0023）：不再说「可以
  // 接单」，说明换成对应的重新提交文案，并出现指向提交表单的警示卡片。
  it.each([
    [
      "en",
      "Verified",
      "Your identity is verified, but your work rights have expired. You can't grab jobs right now. Submit again to keep grabbing.",
    ],
    [
      "zh-CN",
      "已通过",
      "身份核验已通过，但工作权利已过期，暂时不能接单，请重新提交。",
    ],
  ] as const)(
    "%s：身份已通过、开放工签已到期——不再说可以接单，出现警示卡片并指向提交表单",
    async (lang, badge, help) => {
      const { loader, Page, commitLogin, store } = await loadPage();
      const first = await submit(store, VALID_UNTIL, "worker-1", {
        type: "open_work_visa",
      });
      await approve(store, first.id, {
        type: "open_work_visa",
        visaExpiresOn: EXPIRED_ON,
      });
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const data = await loader(loaderArgs(cookie));

      expect(data.status).toBe("verified");
      expect(data.workRights.status).toBe("expired");
      const html = renderPage(Page, { ...data, lang: lang as Lang });

      // 徽章仍是「已通过」；帮助文案换成重新提交说明（先断言新文案存在，
      // 「不再说可以接单」的否定断言才不是空过）。
      expect(textsOf(html, "identity-status")).toEqual([badge]);
      expect(textsOf(html, "identity-status-help")).toEqual([help]);
      expect(html).not.toContain("You can grab jobs");
      // 警示卡片同一句，链接指向提交表单的锚点（锚点先确认存在）。
      expect(textsOf(html, "work-rights-blocked-help")).toEqual([help]);
      expect(html).toContain('id="identity-submit"');
      expect(html).toContain('href="#identity-submit"');
    },
  );

  it("身份已通过、存量记录不带工作权利类型——提示缺少工作权利，出现警示卡片", async () => {
    const { loader, Page, commitLogin, store } = await loadPage();
    const first = await submit(store, VALID_UNTIL);
    await approve(store, first.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = await loader(loaderArgs(cookie));

    expect(data.status).toBe("verified");
    expect(data.workRights.status).toBe("none");
    const html = renderPage(Page, data);

    const missing =
      "Your identity is verified, but your work rights are missing. You can't grab jobs right now. Submit them to keep grabbing.";
    expect(textsOf(html, "identity-status-help")).toEqual([missing]);
    expect(textsOf(html, "work-rights-blocked-help")).toEqual([missing]);
  });

  it("身份已通过、工作权利已通过（公民）——文案不变，没有警示卡片", async () => {
    const { loader, Page, commitLogin, store } = await loadPage();
    const first = await submit(store, VALID_UNTIL, "worker-1", { type: "citizen" });
    await approve(store, first.id, { type: "citizen" });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = await loader(loaderArgs(cookie));

    expect(data.status).toBe("verified");
    expect(data.workRights.status).toBe("verified");
    const html = renderPage(Page, data);

    expect(textsOf(html, "identity-status-help")).toEqual([
      "Your identity is verified. You can grab jobs.",
    ]);
    expect(textsOf(html, "work-rights-blocked-help")).toEqual([]);
    expect(html).not.toContain('href="#identity-submit"');
  });

  it("已通过且新提交待审核、工作权利未提交——不叠加工作权利警示", async () => {
    const { loader, Page, commitLogin, store } = await loadPage();
    const first = await submit(store, VALID_UNTIL);
    await approve(store, first.id);
    await submit(store, VALID_UNTIL);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = await loader(loaderArgs(cookie));

    expect(data.status).toBe("verified");
    expect(data.pendingResubmission).toBe(true);
    expect(data.workRights.status).toBe("none");
    const html = renderPage(Page, data);

    expect(textsOf(html, "identity-status-help")).toEqual([
      "Your current verification stays valid while your new submission is reviewed.",
    ]);
    expect(textsOf(html, "work-rights-blocked-help")).toEqual([]);
  });
});

/** action 的 args：multipart POST 到本页，Origin 默认同站。 */
function actionArgs(fd: FormData, headers: Record<string, string> = {}): Route.ActionArgs {
  return {
    request: new Request("http://x/worker/identity", {
      method: "post",
      headers: { Origin: "http://x", ...headers },
      body: fd,
    }),
    params: {},
    context: {},
  } as Route.ActionArgs;
}

/**
 * 照片按字节魔数判定（#3321）：声明为 PNG / JPEG 时字节开头放对应魔数，
 * 后面补 `bytes` 个零字节；其他声明类型给纯零字节（不是图片）。
 */
function image(bytes = 3, type = "image/jpeg", name = "a.jpg"): File {
  let magic: number[] = [];
  if (type === "image/png") {
    magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  } else if (type === "image/jpeg") {
    magic = [0xff, 0xd8, 0xff, 0xe0];
  }
  const data = new Uint8Array(magic.length + bytes);
  data.set(magic);
  return new File([data], name, { type });
}

/** 合法提交的 FormData；值为 null 的字段不放。 */
function submitForm(overrides: Record<string, FormDataEntryValue | null> = {}): FormData {
  const fields: Record<string, FormDataEntryValue | null> = {
    documentType: "nz_driver_licence",
    expiresOn: VALID_UNTIL,
    workRightsType: "citizen",
    workRightsProof: image(2, "image/jpeg", "proof.jpg"),
    idPhoto: image(3, "image/jpeg", "licence.jpg"),
    selfie: image(2, "image/png", "me.png"),
    ...overrides,
  };
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null) fd.append(key, value);
  }
  return fd;
}

type ActionResult = { data: unknown; init: ResponseInit | null };

describe("/worker/identity action：提交", () => {
  it("合法提交：写一条 pending（类型与有效期、工作权利类型对）、存三张照片、302 回本页（?submitted=1），返回不含 ref", async () => {
    const { action, commitLogin, store } = await loadPage();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(submitForm(), { Cookie: cookie }));

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      "/worker/identity?submitted=1",
    );
    const latest = await store.latestFor("worker-1");
    expect(latest).toMatchObject({
      status: "pending",
      documentType: "nz_driver_licence",
      expiresOn: VALID_UNTIL,
      workRightsType: "citizen",
    });
    const puts = photoState.store!.puts;
    expect(puts).toHaveLength(3);
    expect(puts.map((put) => put.contentType)).toEqual(["image/jpeg", "image/png", "image/jpeg"]);
    expect([latest!.idPhotoRef, latest!.selfieRef, latest!.workRightsProofRef]).toEqual(
      puts.map((put) => put.ref),
    );
    const body = `${await (result as Response).text()}${JSON.stringify([...(result as Response).headers])}`;
    for (const put of puts) {
      expect(body).not.toContain(put.ref);
    }
  });

  it("护照提交：Store 里有签发国与证明 ref（第三个 put）", async () => {
    const { action, commitLogin, store } = await loadPage();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    await action(
      actionArgs(
        submitForm({ documentType: "passport", passportCountry: "other", workRightsType: "resident_visa" }),
        { Cookie: cookie },
      ),
    );
    const passportRecord = await store.latestFor("worker-1");
    expect(passportRecord).toMatchObject({
      documentType: "passport",
      passportCountry: "other",
      workRightsType: "resident_visa",
    });
    expect(passportRecord!.workRightsProofRef).toBe(photoState.store!.puts[2]!.ref);
  });

  it("提交后 loader 状态「待审核」、表单不再渲染", async () => {
    const { action, loader, Page, commitLogin } = await loadPage();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const before = renderPage(Page, await loader(loaderArgs(cookie)));
    expect(before.match(/<form/g)).toHaveLength(1);

    await action(actionArgs(submitForm(), { Cookie: cookie }));

    const data = await loader(loaderArgs(cookie));
    expect(data.status).toBe("pending");
    expect(data.canSubmit).toBe(false);
    const html = renderPage(Page, data);
    expect(textsOf(html, "identity-status")).toEqual(["Under review"]);
    expect(html).not.toContain("<form");
  });

  it("已通过的 Worker 可以重新提交：新记录 pending，旧的通过仍有效", async () => {
    const { action, loader, commitLogin, store } = await loadPage();
    const first = await submit(store);
    await approve(store, first.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      actionArgs(submitForm({ documentType: "passport", passportCountry: "nz" }), { Cookie: cookie }),
    );

    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      "/worker/identity?submitted=1",
    );
    expect((await store.latestFor("worker-1"))?.status).toBe("pending");
    const data = await loader(loaderArgs(cookie));
    expect(data.status).toBe("verified");
    expect(data.pendingResubmission).toBe(true);
  });

  it.each([
    ["待审核", false],
    ["已通过且新提交待审核", true],
  ])("已有 pending（%s）：400 alreadyPending（表单级），不写记录、不存照片", async (_label, verifiedFirst) => {
    const { action, commitLogin, store } = await loadPage();
    if (verifiedFirst) {
      const first = await submit(store);
      await approve(store, first.id);
    }
    const pending = await submit(store);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(actionArgs(submitForm(), { Cookie: cookie }))) as ActionResult;

    expect(result.init?.status).toBe(400);
    expect(result.data).toEqual({ errors: { form: "alreadyPending" } });
    expect((await store.latestFor("worker-1"))?.id).toBe(pending.id);
    expect(photoState.store!.puts).toHaveLength(0);
  });

  it("并发兜底：查完 pending 后 submit 撞上 already-pending，400 alreadyPending，刚存的照片（含证明）删掉", async () => {
    const { action, commitLogin, store } = await loadPage();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    vi.spyOn(store, "submit").mockResolvedValueOnce({ ok: false, error: "already-pending" });

    const result = (await action(actionArgs(submitForm(), { Cookie: cookie }))) as ActionResult;

    expect(result.init?.status).toBe(400);
    expect(result.data).toEqual({ errors: { form: "alreadyPending" } });
    expect(await store.latestFor("worker-1")).toBeUndefined();
    for (const put of photoState.store!.puts) {
      expect(await photoState.store!.get(put.ref)).toBeUndefined();
    }
    expect(photoState.store!.puts).toHaveLength(3);
  });

  it.each([
    ["缺证件照", { idPhoto: null }, { idPhoto: "idPhotoMissing" }],
    ["缺自拍", { selfie: null }, { selfie: "selfieMissing" }],
    ["证件照过大", { idPhoto: image(MAX_PHOTO_BYTES + 1) }, { idPhoto: "photoTooLarge" }],
    ["自拍不是图片", { selfie: image(3, "text/html", "x.html") }, { selfie: "notImage" }],
    [
      "证件照伪造 MIME（声明 image/jpeg、内容是 HTML，#3321）",
      { idPhoto: new File([new TextEncoder().encode("<html></html>")], "x.jpg", { type: "image/jpeg" }) },
      { idPhoto: "notImage" },
    ],
    ["证件类型不在白名单", { documentType: "national_id" }, { documentType: "documentTypeInvalid" }],
    ["有效期格式不合法", { expiresOn: "31/12/2099" }, { expiresOn: "expiresOnInvalid" }],
    ["有效期是过去", { expiresOn: EXPIRED_ON }, { expiresOn: "expiresOnInvalid" }],
    ["缺工作权利类型", { workRightsType: null }, { workRightsType: "workRightsTypeInvalid" }],
    ["工作权利类型是恶意输入", { workRightsType: "citizen\u0000" }, { workRightsType: "workRightsTypeInvalid" }],
    ["选其他签证", { workRightsType: "other_visa" }, { workRightsType: "workRightsTypeUnsupported" }],
    [
      "驾照缺工作权利证明",
      { workRightsProof: null },
      { workRightsProof: "workRightsProofMissing" },
    ],
    [
      "新西兰护照加居民签证缺证明",
      { documentType: "passport", passportCountry: "nz", workRightsType: "resident_visa", workRightsProof: null },
      { workRightsProof: "workRightsProofMissing" },
    ],
    [
      "护照缺签发国",
      { documentType: "passport", passportCountry: null, workRightsProof: image(2) },
      { passportCountry: "passportCountryInvalid" },
    ],
    [
      "签发国是恶意输入",
      { documentType: "passport", passportCountry: "//nz", workRightsProof: image(2) },
      { passportCountry: "passportCountryInvalid" },
    ],
  ] as const)("%s：400 对应错误码，不写记录、不存照片", async (_label, overrides, errors) => {
    const { action, commitLogin, store } = await loadPage();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(actionArgs(submitForm(overrides), { Cookie: cookie }))) as ActionResult;

    expect(result.init?.status).toBe(400);
    expect(result.data).toEqual({ errors });
    expect(await store.latestFor("worker-1")).toBeUndefined();
    expect(photoState.store!.puts).toHaveLength(0);
  });

  it("Requester / Operator POST：403，不写记录、不存照片", async () => {
    const { action, commitLogin, store } = await loadPage();
    for (const userId of ["requester-1", "operator-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);

      const caught = await catchThrown(() => action(actionArgs(submitForm(), { Cookie: cookie })));

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect(await store.latestFor(userId)).toBeUndefined();
    }
    expect(photoState.store!.puts).toHaveLength(0);
  });

  it("跨站 POST（外站 Origin）：抛出 403，不写记录、不存照片", async () => {
    const { action, commitLogin, store } = await loadPage();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      action(actionArgs(submitForm(), { Cookie: cookie, Origin: "https://evil.example" })),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await store.latestFor("worker-1")).toBeUndefined();
    expect(photoState.store!.puts).toHaveLength(0);
  });
});

describe("/worker/identity 组件：表单显示与错误提示", () => {
  it.each([
    ["未提交", true],
    ["待审核", false],
    ["已通过", true],
    ["已通过且新提交待审核", false],
    ["已驳回", true],
    ["已过期", true],
  ])("%s：表单渲染 = %s", async (name, shown) => {
    const scenario = SCENARIOS.find((item) => item.name === name)!;
    const { loader, Page, commitLogin, store } = await loadPage();
    await scenario.seed(store);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = await loader(loaderArgs(cookie));

    const html = renderPage(Page, data);

    expect(data.canSubmit).toBe(shown);
    expect((html.match(/<form/g) ?? []).length).toBe(shown ? 1 : 0);
    // 证件照、自拍与工作权利证明三个文件控件（#2753）。
    expect((html.match(/<input [^>]*type="file"/g) ?? []).length).toBe(shown ? 3 : 0);
    expect((html.match(/<input [^>]*type="radio"/g) ?? []).length).toBe(shown ? 4 : 0);
  });

  const formPage = {
    lang: "en",
    status: "none",
    pendingResubmission: false,
    canSubmit: true,
    latest: null,
    rejectReason: null,
    workRights: { status: "none", type: null, visaExpiresOn: null },
  };

  /** 表单级 role=alert 段落的文本（字段错误不走 role=alert）。 */
  function alertTexts(html: string): string[] {
    return Array.from(html.matchAll(/<p role="alert"[^>]*>([^<]*)</g), (match) => match[1]!);
  }

  it.each([
    ["en", "Add a photo of your ID.", "Choose an image file.", "Choose a valid document type.", "Enter a valid expiry date that hasn&#x27;t passed."],
    ["zh-CN", "请上传证件照。", "请选择图片文件。", "请选择有效的证件类型。", "请填写有效且未过期的证件有效期。"],
  ])("字段错误（%s）显示在对应字段下（aria-invalid），不出现表单级 role=alert", async (lang, idPhoto, selfie, documentType, expiresOn) => {
    const { Page } = await loadPage();

    const html = renderPage(Page, { ...formPage, lang }, {
      errors: {
        idPhoto: "idPhotoMissing",
        selfie: "notImage",
        documentType: "documentTypeInvalid",
        expiresOn: "expiresOnInvalid",
      },
    });

    for (const text of [idPhoto, selfie, documentType, expiresOn]) {
      expect(html).toMatch(new RegExp(`id="[^"]+-error"[^>]*>${text.replace(/[.?]/g, "\\$&")}<`));
    }
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(4);
    expect(alertTexts(html)).toEqual([]);
  });

  it.each([
    ["en", "You already have a submission under review."],
    ["zh-CN", "你已有一份提交正在审核。"],
  ])("表单级错误 alreadyPending（%s）用 role=alert 显示，不挂到任何字段", async (lang, text) => {
    const { Page } = await loadPage();

    const html = renderPage(Page, { ...formPage, lang }, { errors: { form: "alreadyPending" } });

    expect(alertTexts(html)).toEqual([text]);
    expect(html).not.toContain('aria-invalid="true"');
  });
});

// 提交成功提示（#2665）：redirect 回本页（?submitted=1）后按 role=status
// 播报；表单提交到当前 URL（仍带 ?submitted=1），400 后不重跑 loader、
// submitted 还是 true，此时有 actionData（字段错误），不再显示成功提示
// （同 worker.me.auto-grab、operator.identity 的写法）。
describe("/worker/identity 组件：提交成功提示", () => {
  const submittedPage = {
    lang: "en",
    status: "none",
    pendingResubmission: false,
    canSubmit: true,
    latest: null,
    rejectReason: null,
    submitted: true,
    workRights: { status: "none", type: null, visaExpiresOn: null },
  };

  it.each([
    ["en", "Submitted. We'll review it soon."],
    ["zh-CN", "已提交，我们会尽快审核。"],
  ])("%s：role=status 的成功提示恰好一次", async (lang, text) => {
    const { Page } = await loadPage();

    const html = renderPage(Page, { ...submittedPage, lang });

    expect(html.match(/role="status"/g)).toHaveLength(1);
    expect(textsOf(html, "identity-submitted")).toEqual([text]);
  });

  it("submitted=false（参数取其他值）：不显示提示", async () => {
    const { Page } = await loadPage();

    const html = renderPage(Page, { ...submittedPage, submitted: false });

    expect(html).not.toContain('role="status"');
  });

  it.each([
    ["en", "Add a photo of your ID."],
    ["zh-CN", "请上传证件照。"],
  ])("action 返回了错误（%s）：字段错误就地显示，不显示成功提示", async (lang, error) => {
    const { Page } = await loadPage();

    const html = renderPage(Page, { ...submittedPage, lang }, {
      errors: { idPhoto: "idPhotoMissing" },
    });

    // 字段错误确实渲染了（否定断言不是空过），成功提示不出现。
    expect(html).toMatch(
      new RegExp(`id="[^"]+-error"[^>]*>${error.replace(/[.?]/g, "\\$&")}<`),
    );
    expect(html).not.toContain('role="status"');
  });
});

// 已通过时的重新提交说明（#2665，ADR 0021）：只有更换头像或证件到期才
// 需要重新提交，说明出现在「重新提交」表单标题与 <Form> 之间。
describe("/worker/identity 组件：已通过时的重新提交说明", () => {
  it.each([
    ["en", "You're already verified. Only resubmit if you're changing your photo or your ID has expired."],
    ["zh-CN", "你已通过核验。只有更换头像或证件到期时才需要重新提交。"],
  ])("verified（%s）：说明恰好一次", async (lang, hint) => {
    const { loader, Page, commitLogin, store } = await loadPage();
    const first = await submit(store);
    await approve(store, first.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = await loader(loaderArgs(cookie));
    expect(data.status).toBe("verified");
    expect(data.canSubmit).toBe(true);

    const html = renderPage(Page, { ...data, lang });

    // 重新提交表单存在，说明按元素断言恰好出现一次。
    expect(html.match(/<form/g)).toHaveLength(1);
    expect(textsOf(html, "identity-verified-resubmit-hint")).toEqual([hint]);
  });

  it.each(
    SCENARIOS.filter((scenario) => scenario.name !== "已通过"),
  )("$name：不显示说明", async (scenario) => {
    const { loader, Page, commitLogin, store } = await loadPage();
    await scenario.seed(store);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = await loader(loaderArgs(cookie));

    const html = renderPage(Page, data);

    // 状态元素确实渲染了（否定断言不是空过）；表单该在时先确认在。
    expect(textsOf(html, "identity-status")).toEqual([scenario.en]);
    if (data.canSubmit) {
      expect(html.match(/<form/g)).toHaveLength(1);
    }
    expect(textsOf(html, "identity-verified-resubmit-hint")).toEqual([]);
  });
});

// #2644：两个标签页同时打开本页，一个提交成功后另一个再提交收到
// alreadyPending（400 表单级）。React Router 对 action 后的 4xx 默认不重跑
// loader，页面停在旧状态；alreadyPending 时要强制重读才能翻到「待审核」。
// alreadyPending 与字段校验失败同为 400，所以不能只看 actionStatus。
describe("/worker/identity shouldRevalidate：alreadyPending 时强制重读", () => {
  const base = {
    defaultShouldRevalidate: false,
  } as Parameters<typeof import("./worker.identity").shouldRevalidate>[0];

  it("alreadyPending（400 表单级）重跑 loader", async () => {
    const { shouldRevalidate } = await import("./worker.identity");

    expect(
      shouldRevalidate({
        ...base,
        actionResult: { errors: { form: "alreadyPending" } },
        actionStatus: 400,
      }),
    ).toBe(true);
  });

  it("字段校验失败（也是 400）不强制重读，其余按默认", async () => {
    const { shouldRevalidate } = await import("./worker.identity");

    expect(
      shouldRevalidate({
        ...base,
        actionResult: { errors: { idPhoto: "idPhotoMissing" } },
        actionStatus: 400,
      }),
    ).toBe(false);
    expect(
      shouldRevalidate({
        ...base,
        actionResult: { errors: { form: "alreadyPending" } },
        actionStatus: 400,
        defaultShouldRevalidate: true,
      }),
    ).toBe(true);
    expect(
      shouldRevalidate({ ...base, actionStatus: 200 }),
    ).toBe(false);
  });
  // #3082：中断结果按 200 处理、默认会重跑 loader；中断还在时 .data GET
  // 也失败、整页跳 500，所以必须不重读。
  it("网络中断结果不重读（即使默认要重读）", async () => {
    const { shouldRevalidate } = await import("./worker.identity");

    expect(
      shouldRevalidate({
        ...base,
        actionResult: { networkError: true },
        actionStatus: 200,
        defaultShouldRevalidate: true,
      }),
    ).toBe(false);
  });
});
