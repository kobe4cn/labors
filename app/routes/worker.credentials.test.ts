// /worker/credentials 的 loader / action 契约（#620，Credential 4a/11；
// action 的逐项校验 #621，4b/11）：loader 未登录 302 到 /login、
// Requester / Operator 403（页面与 .data 请求都测）；只下发自己的记录，
// 按白名单剔掉 photoRef（隐私数据，照片只给 Operator 看）；状态由
// credentialState 读取时判定，假时钟构造：提醒期（到期前 30 天内）页面
// 顶部出现到期提醒，过期后「已过期」、提醒消失；停用类型的历史记录照常
// 显示名称，表单选项只列启用的类型。action（合法 multipart 申请）：跨站
// POST 先挡 403（throw，不读表单、不存照片、不写记录）；照片与执照号
// 经 parseCredentialForm 逐项校验（缺失 / 超大 / 非图片、恶意执照号）→
// 400 + 对应字段的错误码；Core 的 CredentialApplyRejectedError（未知 /
// 停用类型、重复 pending）按 code 落到对应字段；错误一律不带执照号原文
// （隐私数据不进 actionData / 日志）；成功 → 302 回本页 + 一条 pending
// 记录、照片已存。
// mock 夹具见 app/test/worker-routes.ts；photo store 用测试内共享的
// InMemoryPhotoStore（.puts 断言「没存照片」，先例 app/core/credential.test.ts）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";

import { reviewWorkerCredential } from "../core/credential";
import { RecordingTranslator } from "../core/fakes/translation";
import { sourceHashOf } from "../core/translation";
import { parseExpiryDate } from "../operator/credential-review-form";
import { JPEG_BYTES, PNG_BYTES, utf8 } from "../test/photo-bytes";
import { MAX_PHOTO_BYTES } from "../worker/evidence-form";
import { InMemoryPhotoStore } from "../core/fakes/photo-store";
import type { Route } from "./+types/worker.credentials";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  catchThrown,
  resetWorkerRouteState,
  seedWorkerRouteUsers,
  workerRouteRepositoryModule,
  workerRouteState,
  workerRouteTranslationModule,
} from "../test/worker-routes";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());

// 内容翻译（#3537）：translator / cache 的共享状态与重置都在
// worker-routes 夹具里（resetWorkerRouteState 默认 RecordingTranslator）。
vi.mock("../translate/translator.server", () => workerRouteTranslationModule());

// photo-store.server 的 mock：getServerPhotoStore 返回共享实例，puts 记录
// 每次 put（断言失败路径不存照片）。
const photoState = { store: undefined as InMemoryPhotoStore | undefined };
vi.mock("../photos/photo-store.server", () => ({
  getServerPhotoStore: () => (photoState.store ??= new InMemoryPhotoStore()),
  closeServerPhotoStore: async () => {},
}));

beforeEach(() => {
  resetWorkerRouteState();
  photoState.store = new InMemoryPhotoStore();
});

/** 假时钟组共用的基准时刻（与 workerRouteState.clock 同一时刻）。 */
const T0 = new Date("2027-01-10T08:00:00Z");
const DAY_MS = 24 * 3600_000;

async function loadPage() {
  vi.resetModules();
  const route = await import("./worker.credentials");
  const { commitLogin } = await import("../auth/session.server");
  return { loader: route.loader, action: route.action, Page: route.default, commitLogin };
}

function loaderArgs(headers: Record<string, string> = {}): Route.LoaderArgs {
  return {
    request: new Request("http://x/worker/credentials", { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** action 的 args：multipart POST 到本页，Origin 默认同站。 */
function actionArgs(fd: FormData, headers: Record<string, string> = {}): Route.ActionArgs {
  return {
    request: new Request("http://x/worker/credentials", {
      method: "post",
      headers: { Origin: "http://x", ...headers },
      body: fd,
    }),
    params: {},
    context: {},
  } as Route.ActionArgs;
}

/** 一条 pending 申请（photoRef 故意起可识别的名字，断言它不出现在下发数据里）。 */
async function seedCredential(
  workerId = "worker-1",
  overrides: { typeId?: string; licenceNumber?: string } = {},
) {
  return workerRouteState.repo!.createWorkerCredential({
    id: crypto.randomUUID(),
    workerId,
    typeId: overrides.typeId ?? "electrician",
    licenceNumber: overrides.licenceNumber ?? "EW 123456",
    photoRef: "photo-secret-ref",
    status: "pending",
    submittedAt: T0,
  });
}

/** 一张合法 jpg 的申请 FormData。 */
function applyForm(overrides: { typeId?: string; licenceNumber?: string } = {}): FormData {
  const fd = new FormData();
  fd.append("typeId", overrides.typeId ?? "electrician");
  fd.append("licenceNumber", overrides.licenceNumber ?? "EW 123456");
  fd.append(
    "photo",
    new File([JPEG_BYTES], "licence.jpg", { type: "image/jpeg" }),
  );
  return fd;
}

/** loader 下发数据在测试里断言的形状（宽串，写起来短）。 */
type LoaderData = {
  lang: string;
  rows: {
    id: string;
    typeName: string;
    state: string;
    expiresOn: string | null;
    rejectReason: string | null;
    translatedRejectReason?: string;
  }[];
  types: { id: string; name: string }[];
};

/** createRoutesStub 渲染整页（hydrationData 注入 loaderData / actionData）。 */
function renderPage(
  Page: ComponentType,
  loaderData: unknown,
  actionData?: unknown,
): string {
  const Stub = createRoutesStub([
    { id: "page", path: "/worker/credentials", Component: Page },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: ["/worker/credentials"],
      hydrationData: {
        loaderData: { page: loaderData },
        ...(actionData === undefined ? {} : { actionData: { page: actionData } }),
      },
    }),
  );
}

describe("/worker/credentials loader：角色门禁", () => {
  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    const { loader } = await loadPage();

    const caught = await catchThrown(() => loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/worker/credentials"),
    );
  });

  it("Requester 登录：403", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() => loader(loaderArgs({ Cookie: cookie })));

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Operator 登录：同样 403", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const caught = await catchThrown(() => loader(loaderArgs({ Cookie: cookie })));

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester / Operator 用 .data 请求：同样 403", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);

    for (const userId of ["requester-1", "operator-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const args = {
        request: new Request("http://x/worker/credentials.data", {
          headers: { Cookie: cookie },
        }),
        params: {},
        context: {},
      } as Route.LoaderArgs;

      const caught = await catchThrown(() => loader(args));

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

describe("/worker/credentials loader：列表、隐私与类型选项", () => {
  beforeEach(async () => {
    await seedWorkerRouteUsers(workerRouteState.repo!);
  });

  it("没有记录：rows 为空，表单选项含启用的类型（electrician 在内）", async () => {
    const { loader, commitLogin } = await loadPage();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: unknown[];
      types: { id: string; name: string }[];
    };

    expect(data.rows).toEqual([]);
    expect(data.types.map((type) => type.id)).toContain("electrician");
    expect(data.types.map((type) => type.id)).not.toContain("nonexistent");
  });

  it("自己的记录出现在列表（含执照号），数据不带 photoRef（隐私）", async () => {
    const { loader, commitLogin } = await loadPage();
    const credential = await seedCredential("worker-1");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: { id: string; licenceNumber: string; state: string }[];
    };

    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]).toMatchObject({
      id: credential.id,
      licenceNumber: "EW 123456",
      state: "pending",
    });
    // photoRef 不下发：序列化后既没有键名、也没有存进去的 ref 值。
    expect(JSON.stringify(data)).not.toContain("photoRef");
    expect(JSON.stringify(data)).not.toContain("photo-secret-ref");
  });

  it("只能看到自己的：worker-2 的记录不进 worker-1 的列表", async () => {
    const { loader, commitLogin } = await loadPage();
    const other = await seedCredential("worker-2", { licenceNumber: "EW 999999" });
    await seedCredential("worker-1");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: { id: string }[];
    };

    expect(data.rows.map((row) => row.id)).not.toContain(other.id);
    expect(data.rows).toHaveLength(1);
  });

  it("停用类型的历史记录照常显示名称，表单选项只列启用的", async () => {
    const { loader, commitLogin } = await loadPage();
    const repo = workerRouteState.repo!;
    // 覆盖预置 gasfitter 为停用（saveCredentialType 是 upsert）。
    const gasfitter = (await repo.listCredentialTypes()).find(
      (type) => type.id === "gasfitter",
    )!;
    await repo.saveCredentialType({ ...gasfitter, active: false });
    const credential = await seedCredential("worker-1", { typeId: "gasfitter" });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: { id: string; typeName: string }[];
      types: { id: string }[];
    };

    const row = data.rows.find((item) => item.id === credential.id);
    expect(row?.typeName).toBe("Licensed Gasfitter");
    expect(data.types.map((type) => type.id)).not.toContain("gasfitter");
  });

  it("驳回后的重新申请各自成行（同一类型多条都列出）", async () => {
    const { loader, commitLogin } = await loadPage();
    const repo = workerRouteState.repo!;
    const first = await seedCredential("worker-1");
    await reviewWorkerCredential(
      { repo, clock: { now: () => new Date() } },
      "operator-1",
      first.id,
      { status: "rejected", reason: "照片模糊，请重拍证件页" },
    );
    await seedCredential("worker-1");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: { state: string }[];
    };

    // 一条已驳回、一条待审核：驳回后重新申请，两条都在列表里。
    expect(data.rows.map((row) => row.state)).toEqual(["rejected", "pending"]);
  });

  it("驳回理由只在 rejected 行下发，pending / valid 行为 null（#2800）", async () => {
    const { loader, commitLogin } = await loadPage();
    const repo = workerRouteState.repo!;
    // 同一类型同时只能有一条 pending（fake 的约束），三条各用一个类型。
    const rejected = await seedCredential("worker-1", { typeId: "electrician" });
    const approved = await seedCredential("worker-1", { typeId: "gasfitter" });
    const pending = await seedCredential("worker-1", { typeId: "plumber" });
    await reviewWorkerCredential(
      { repo, clock: { now: () => new Date() } },
      "operator-1",
      rejected.id,
      { status: "rejected", reason: "照片模糊，请重拍证件页" },
    );
    await reviewWorkerCredential(
      { repo, clock: { now: () => new Date() } },
      "operator-1",
      approved.id,
      { status: "verified", expiresAt: new Date(Date.now() + 365 * DAY_MS) },
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: { id: string; state: string; rejectReason: string | null }[];
    };

    const byId = new Map(data.rows.map((row) => [row.id, row]));
    expect(byId.get(rejected.id)).toMatchObject({
      state: "rejected",
      rejectReason: "照片模糊，请重拍证件页",
    });
    expect(byId.get(pending.id)).toMatchObject({
      state: "pending",
      rejectReason: null,
    });
    expect(byId.get(approved.id)).toMatchObject({
      state: "valid",
      rejectReason: null,
    });
  });
});

describe("/worker/credentials loader：状态与到期提醒（假时钟）", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 造一条已核验、expiresAt = T0 + 61 天的记录（先审核再推进系统时间）。 */
  async function seedVerified() {
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const pending = await seedCredential("worker-1");
    const result = await reviewWorkerCredential(
      { repo: workerRouteState.repo!, clock: { now: () => new Date() } },
      "operator-1",
      pending.id,
      { status: "verified", expiresAt: new Date(T0.getTime() + 61 * DAY_MS) },
    );
    expect(result.ok).toBe(true);
    return pending.id;
  }

  it("到期前第 31 天：已核验、不提醒；第 30 天：即将到期、顶部出现提醒；到期后：已过期、提醒消失", async () => {
    const { loader, commitLogin, Page } = await loadPage();
    const credentialId = await seedVerified();
    // 会话 cookie 30 天过期：每次推进后重新签发，别让 302 混进断言。

    // 到期前第 31 天（剩 31 天 > 30 天窗口）：valid，页面无提醒
    //（提醒 Alert 带 role="alert"，与状态徽章区分开）。
    vi.setSystemTime(new Date(T0.getTime() + 30 * DAY_MS));
    let cookie = await commitLogin(new Request("http://x/"), "worker-1");
    let data = (await loader(loaderArgs({ Cookie: cookie }))) as LoaderData;
    expect(data.rows[0].state).toBe("valid");
    expect(renderPage(Page, data)).not.toContain('role="alert"');

    // 第 30 天（剩 30 天 ≤ 30 天，含当天）：expiringSoon，顶部提醒带类型与日期。
    vi.setSystemTime(new Date(T0.getTime() + 31 * DAY_MS));
    cookie = await commitLogin(new Request("http://x/"), "worker-1");
    data = (await loader(loaderArgs({ Cookie: cookie }))) as LoaderData;
    expect(data.rows[0].state).toBe("expiringSoon");
    const html = renderPage(Page, data);
    // 顶部提醒本身（role="alert"）出现，而不只是状态徽章的同名文字。
    expect(html).toContain('role="alert"');
    expect(html).toContain("Expiring soon");
    // 2027-03-12T08:00Z 是 NZ 本地 12 Mar 21:00（NZDT +13），localDayKey
    // 2027-03-12；页面按界面语言格式化（#730），原始 dayKey 不再出现。
    expect(html).toContain("12 Mar 2027");
    expect(html).not.toContain("2027-03-12");
    expect(html).toContain("Licensed Electrician");
    // 卡片是带可访问名称的 region（#730：e2e 按 role 定位，不依赖 DOM 层级；
    // aria-label 只放类型名，执照号是隐私数据不进可访问名称）。每个 section
    // 还带对应条目的锚点 id（#3034：通知直达列表里那一条），按元素断言：
    // 先圈出全部 section 元素、断言条目数，再逐个断言属性。
    const sections = html.match(/<section\b[^>]*>/g) ?? [];
    expect(sections).toHaveLength(1);
    expect(sections[0]).toContain('aria-label="Licensed Electrician"');
    expect(sections[0]).toContain(`id="cred-${credentialId}"`);
    // 中文界面：提醒文案把 {type} / {date} 换成类型与日期。
    expect(renderPage(Page, { ...data, lang: "zh-CN" })).toContain(
      "将于2027年3月12日到期",
    );

    // 到期那一刻起：expired，提醒消失。
    vi.setSystemTime(new Date(T0.getTime() + 61 * DAY_MS));
    cookie = await commitLogin(new Request("http://x/"), "worker-1");
    data = (await loader(loaderArgs({ Cookie: cookie }))) as LoaderData;
    expect(data.rows[0].state).toBe("expired");
    expect(renderPage(Page, data)).not.toContain('role="alert"');
  });
});

describe("/worker/credentials loader：到期日显示与 Operator 填的日期一致", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("Operator 填 2027-02-01（入库为次日 NZ 00:00）：列表与提醒都显示 2027年2月1日，不是 2027-02-02", async () => {
    const { loader, commitLogin, Page } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const pending = await seedCredential("worker-1");
    // 用 Operator 审核页的真实解析造 expiresAt（「当天整天有效」）。
    const expiresAt = parseExpiryDate("2027-02-01", T0);
    expect(expiresAt).not.toBeNull();
    const result = await reviewWorkerCredential(
      { repo: workerRouteState.repo!, clock: { now: () => new Date() } },
      "operator-1",
      pending.id,
      { status: "verified", expiresAt: expiresAt! },
    );
    expect(result.ok).toBe(true);

    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = (await loader(loaderArgs({ Cookie: cookie }))) as LoaderData;
    expect(data.rows[0].state).toBe("expiringSoon");
    expect(data.rows[0].expiresOn).toBe("2027-02-01");
    const html = renderPage(Page, { ...data, lang: "zh-CN" });
    // 提醒与列表里的到期日都按界面语言格式化（#730），原始 dayKey 不出现。
    expect(html).toContain("将于2027年2月1日到期");
    expect(html).not.toContain("2027-02-01");
    expect(html).not.toContain("2027-02-02");
  });
});

describe("/worker/credentials action：提交申请", () => {
  beforeEach(async () => {
    await seedWorkerRouteUsers(workerRouteState.repo!);
  });

  async function workerCookie(
    commitLogin: (request: Request, userId: string) => Promise<string>,
  ) {
    return commitLogin(new Request("http://x/"), "worker-1");
  }

  it("合法申请：302 回本页，出现一条 pending 记录、照片已存", async () => {
    const { action, commitLogin } = await loadPage();
    const cookie = await workerCookie(commitLogin);

    const result = await action(actionArgs(applyForm(), { Cookie: cookie }));

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/worker/credentials");
    const records = await workerRouteState.repo!.listWorkerCredentials("worker-1");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      typeId: "electrician",
      licenceNumber: "EW 123456",
      status: "pending",
    });
    expect(photoState.store!.puts).toHaveLength(1);
    // 入库的 contentType 是魔数识别结果（ACC-015）。
    expect(photoState.store!.puts[0]?.contentType).toBe("image/jpeg");
  });

  it("没有照片（缺字段与字符串条目）：400 photoMissing，不写记录、不存照片", async () => {
    const { action, commitLogin } = await loadPage();
    const cookie = await workerCookie(commitLogin);
    const missing = applyForm();
    missing.delete("photo");
    const stringEntry = applyForm();
    stringEntry.set("photo", "not-a-file");

    for (const fd of [missing, stringEntry]) {
      const result = (await action(actionArgs(fd, { Cookie: cookie }))) as {
        data: unknown;
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({ errors: { photo: "photoMissing" } });
      expect(await workerRouteState.repo!.listWorkerCredentials("worker-1")).toEqual([]);
      expect(photoState.store!.puts).toHaveLength(0);
    }
  });

  it("照片超过 MAX_PHOTO_BYTES：400 photoTooLarge，不写记录、不存照片", async () => {
    const { action, commitLogin } = await loadPage();
    const cookie = await workerCookie(commitLogin);
    const fd = applyForm();
    fd.set(
      "photo",
      new File([new Uint8Array(MAX_PHOTO_BYTES + 1)], "big.jpg", { type: "image/jpeg" }),
    );

    const result = (await action(actionArgs(fd, { Cookie: cookie }))) as {
      data: unknown;
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data).toEqual({ errors: { photo: "photoTooLarge" } });
    expect(await workerRouteState.repo!.listWorkerCredentials("worker-1")).toEqual([]);
    expect(photoState.store!.puts).toHaveLength(0);
  });

  it("照片不是图片（text/html）：400 photoNotImage，不写记录、不存照片", async () => {
    const { action, commitLogin } = await loadPage();
    const cookie = await workerCookie(commitLogin);
    const fd = applyForm();
    // text/html 存进照片库是同源存储型 XSS 的载荷（#319）：Core 对
    // content-type 不在白名单的照片照存，这一步必须在路由层挡住。
    fd.set(
      "photo",
      new File([new Uint8Array([1])], "licence.html", { type: "text/html" }),
    );

    const result = (await action(actionArgs(fd, { Cookie: cookie }))) as {
      data: unknown;
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data).toEqual({ errors: { photo: "photoNotImage" } });
    expect(await workerRouteState.repo!.listWorkerCredentials("worker-1")).toEqual([]);
    expect(photoState.store!.puts).toHaveLength(0);
  });

  it("照片伪装成 image/jpeg 的文本：400 photoNotImage，不写记录、不存照片", async () => {
    const { action, commitLogin } = await loadPage();
    const cookie = await workerCookie(commitLogin);
    const fd = applyForm();
    // 字节是纯文本、声明是 image/jpeg：按魔数判定认不出（ACC-015，
    // #3211 之 1/3），只看声明类型的旧实现会放行并入库。
    fd.set(
      "photo",
      new File([utf8("hello world, definitely not an image")], "licence.jpg", {
        type: "image/jpeg",
      }),
    );

    const result = (await action(actionArgs(fd, { Cookie: cookie }))) as {
      data: unknown;
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data).toEqual({ errors: { photo: "photoNotImage" } });
    expect(await workerRouteState.repo!.listWorkerCredentials("worker-1")).toEqual([]);
    expect(photoState.store!.puts).toHaveLength(0);
  });

  it("PNG 字节声明成 image/jpeg：照常 302，入库 contentType 是魔数识别的 image/png", async () => {
    const { action, commitLogin } = await loadPage();
    const cookie = await workerCookie(commitLogin);
    const fd = applyForm();
    fd.set("photo", new File([PNG_BYTES], "licence.jpg", { type: "image/jpeg" }));

    const result = await action(actionArgs(fd, { Cookie: cookie }));

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect(await workerRouteState.repo!.listWorkerCredentials("worker-1")).toHaveLength(1);
    expect(photoState.store!.puts).toHaveLength(1);
    expect(photoState.store!.puts[0]?.contentType).toBe("image/png");
  });

  // 夹在合法前后缀里（EW…123）：长度仍 ≤ 64，被拒只可能是字符本身非法。
  it.each([...controlChars, ...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes])(
    "恶意执照号（$label）：400 licenceInvalid，不写记录、不存照片，响应不带原文",
    async ({ value }) => {
      const { action, commitLogin } = await loadPage();
      const cookie = await workerCookie(commitLogin);

      const result = (await action(
        actionArgs(applyForm({ licenceNumber: `EW${value}123` }), { Cookie: cookie }),
      )) as { data: unknown; init: ResponseInit };

      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({ errors: { licenceNumber: "licenceInvalid" } });
      expect(JSON.stringify(result.data)).not.toContain("EW");
      expect(await workerRouteState.repo!.listWorkerCredentials("worker-1")).toEqual([]);
      expect(photoState.store!.puts).toHaveLength(0);
    },
  );

  // 空串 / 只有空白 / 超长直传原值：包进 EW…123 时空串会拼成合法的 EW123。
  it.each(emptyAndLong)(
    "执照号（$label）：400 licenceInvalid，不写记录、不存照片",
    async ({ value }) => {
      const { action, commitLogin } = await loadPage();
      const cookie = await workerCookie(commitLogin);

      const result = (await action(
        actionArgs(applyForm({ licenceNumber: value }), { Cookie: cookie }),
      )) as { data: unknown; init: ResponseInit };

      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({ errors: { licenceNumber: "licenceInvalid" } });
      expect(await workerRouteState.repo!.listWorkerCredentials("worker-1")).toEqual([]);
      expect(photoState.store!.puts).toHaveLength(0);
    },
  );

  // FormData 里能出现的非字符串只有 File（append 对数字等强转、Symbol 抛
  // TypeError）：用 File 代表这一类（先例 app/worker/evidence-form.test.ts）。
  it.each(nonStrings)(
    "执照号非字符串（$label，经 FormData 落成 File）：400 licenceInvalid",
    async () => {
      const { action, commitLogin } = await loadPage();
      const cookie = await workerCookie(commitLogin);
      const fd = applyForm();
      fd.set(
        "licenceNumber",
        new File([new Uint8Array([1])], "licence.txt", { type: "text/plain" }),
      );

      const result = (await action(actionArgs(fd, { Cookie: cookie }))) as {
        data: unknown;
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({ errors: { licenceNumber: "licenceInvalid" } });
    },
  );

  it("未知类型（含未选择的空串）与停用类型：400 typeUnknown / typeInactive，不写记录、不存照片", async () => {
    const { action, commitLogin } = await loadPage();
    const cookie = await workerCookie(commitLogin);
    const repo = workerRouteState.repo!;
    const gasfitter = (await repo.listCredentialTypes()).find(
      (type) => type.id === "gasfitter",
    )!;
    await repo.saveCredentialType({ ...gasfitter, active: false });

    const cases = [
      { typeId: "no-such-type", code: "typeUnknown" },
      // 下拉的占位 option 是空串：服务端不能只靠 required 挡。
      { typeId: "", code: "typeUnknown" },
      { typeId: "gasfitter", code: "typeInactive" },
    ] as const;
    for (const { typeId, code } of cases) {
      const result = (await action(
        actionArgs(applyForm({ typeId }), { Cookie: cookie }),
      )) as { data: unknown; init: ResponseInit };

      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({ errors: { typeId: code } });
      expect(await repo.listWorkerCredentials("worker-1")).toEqual([]);
      expect(photoState.store!.puts).toHaveLength(0);
    }
  });

  it("同一类型已有 pending：400 duplicatePending（表单级错误码），不写记录、不存照片", async () => {
    const { action, commitLogin } = await loadPage();
    const cookie = await workerCookie(commitLogin);
    await seedCredential("worker-1");

    const result = (await action(
      actionArgs(applyForm(), { Cookie: cookie }),
    )) as { data: unknown; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data).toEqual({ errors: { form: "duplicatePending" } });
    // 仍是那一条 pending，没有第二条。
    const records = await workerRouteState.repo!.listWorkerCredentials("worker-1");
    expect(records).toHaveLength(1);
    expect(photoState.store!.puts).toHaveLength(0);
  });

  it("Requester / Operator POST：403", async () => {
    const { action, commitLogin } = await loadPage();
    for (const userId of ["requester-1", "operator-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);

      const caught = await catchThrown(() =>
        action(actionArgs(applyForm(), { Cookie: cookie })),
      );

      // requireRole 的 403 是 data() 抛出的（同 loader 门禁用例）。
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
    expect(await workerRouteState.repo!.listWorkerCredentials("worker-1")).toEqual([]);
    expect(photoState.store!.puts).toHaveLength(0);
  });

  it("跨站 POST（外站 Origin）：抛出 403，不写记录、不存照片（#226）", async () => {
    const { action, commitLogin } = await loadPage();
    const cookie = await workerCookie(commitLogin);

    // 403 是 throw 给 ErrorBoundary 的（#226），不是 return。
    const caught = await catchThrown(() =>
      action(
        actionArgs(applyForm(), { Cookie: cookie, Origin: "https://evil.example" }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await workerRouteState.repo!.listWorkerCredentials("worker-1")).toEqual([]);
    expect(photoState.store!.puts).toHaveLength(0);
  });

  it("照片存储故障等非 Core 拒绝的错误：原样抛出，不吞成 400、不写记录", async () => {
    const { action, commitLogin } = await loadPage();
    const cookie = await workerCookie(commitLogin);
    const boom = new Error("photo store down");
    vi.spyOn(photoState.store!, "put").mockRejectedValueOnce(boom);

    await expect(action(actionArgs(applyForm(), { Cookie: cookie }))).rejects.toBe(boom);
    expect(await workerRouteState.repo!.listWorkerCredentials("worker-1")).toEqual([]);
  });
});

describe("/worker/credentials 组件：逐项错误提示（#621）", () => {
  /** 空列表的 loader 数据（错误提示只依赖 actionData，与行数据无关）。 */
  const emptyPage = {
    lang: "en",
    rows: [],
    types: [{ id: "electrician", name: "Licensed Electrician" }],
  };

  it("字段错误显示在对应字段下（aria-invalid + 就近文案），不出现表单级 role=alert", async () => {
    const { Page } = await loadPage();

    const html = renderPage(Page, emptyPage, {
      errors: { licenceNumber: "licenceInvalid", photo: "photoNotImage" },
    });

    expect(html).toContain("letters, numbers, spaces and hyphens");
    expect(html).toContain("must be a JPG, PNG, WebP or HEIC image");
    // Field 的 error 只挂到出错的控件（aria-invalid），类型下拉不受牵连。
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(2);
    expect(html).not.toContain('name="typeId" aria-invalid');
    expect(html).not.toContain('role="alert"');
  });

  it("typeId 错误挂在类型下拉上，文案区分未知与停用", async () => {
    const { Page } = await loadPage();

    const unknown = renderPage(Page, emptyPage, {
      errors: { typeId: "typeUnknown" },
    });
    const inactive = renderPage(Page, emptyPage, {
      errors: { typeId: "typeInactive" },
    });

    expect(unknown).toContain("Select a credential type.");
    expect(unknown.match(/aria-invalid="true"/g)).toHaveLength(1);
    expect(inactive).toContain("no longer accepting applications");
  });

  it("form 级错误（duplicatePending）用 role=alert 显示，不挂到任何字段", async () => {
    const { Page } = await loadPage();

    const html = renderPage(Page, emptyPage, {
      errors: { form: "duplicatePending" },
    });

    expect(html).toContain('role="alert"');
    expect(html).toContain("application of this type under review");
    expect(html).not.toContain('aria-invalid="true"');
  });

  it("没有错误时：无 aria-invalid、无 role=alert", async () => {
    const { Page } = await loadPage();

    const html = renderPage(Page, emptyPage);

    expect(html).not.toContain('aria-invalid="true"');
    expect(html).not.toContain('role="alert"');
  });
});

describe("/worker/credentials 组件：驳回理由显示（#2800）", () => {
  /** 一条 rejected 行的基底（其他状态在这上面改）。 */
  const rejectedRow = {
    id: "cred-1",
    typeName: "Licensed Electrician",
    state: "rejected",
    expiresOn: null,
    licenceNumber: "EW 123456",
    rejectReason: null as string | null,
  };

  it("rejected 卡片显示「驳回理由」与理由原文，长理由完整不截断", async () => {
    const { Page } = await loadPage();
    // 超过一屏的长理由：整串都要渲染出来（票面「完整显示、不截断」）。
    const reason = "照片模糊，请重拍证件页。".repeat(30);
    const html = renderPage(Page, {
      lang: "en",
      rows: [{ ...rejectedRow, rejectReason: reason }],
      types: [],
    });

    // 先断言卡片与标题在，下面的断言才不是空过。
    expect(html).toContain("Licensed Electrician");
    expect(html).toContain("Reason for rejection");
    const reasons = html.match(
      /data-testid="credential-reject-reason"[^>]*>([\s\S]*?)<\/dd>/g,
    );
    expect(reasons).toHaveLength(1);
    expect(reasons![0]).toContain(reason);
  });

  it("pending / valid 卡片没有「驳回理由」这一项", async () => {
    const { Page } = await loadPage();
    const html = renderPage(Page, {
      lang: "en",
      rows: [
        {
          ...rejectedRow,
          id: "cred-2",
          typeName: "Licensed Gasfitter",
          state: "valid",
          expiresOn: "2027-12-25",
          licenceNumber: "GF 222222",
        },
        {
          ...rejectedRow,
          id: "cred-3",
          typeName: "Licensed Plumber",
          state: "pending",
        },
      ],
      types: [],
    });

    // 两张卡片都在，卡片里都没有理由项（loader 对非 rejected 下发 null）。
    expect(html).toContain("Licensed Gasfitter");
    expect(html).toContain("Licensed Plumber");
    expect(
      html.match(/data-testid="credential-reject-reason"/g),
    ).toBeNull();
  });
});

// #3537：驳回理由按阅读者语言机翻（写法同 worker.me.test 的 Ban 理由
// #3533 三条用例）。en 读中文理由显示译文、「Machine translated」与
// 「Show original」，一页多张卡片只批量查 1 次缓存；zh-CN 同语言不查；
// 上游失败 loader 照常返回、显示原文并恰好记一行日志；没有驳回行不调
// 翻译器。
describe("/worker/credentials 驳回理由按阅读者语言机翻（#3537）", () => {
  beforeEach(async () => {
    await seedWorkerRouteUsers(workerRouteState.repo!);
  });

  const REASON = "照片模糊，请重拍证件页。";

  /** 造一条 rejected 记录（Operator 的中文理由），返回记录 id。 */
  async function seedRejected(reason = REASON, typeId = "electrician") {
    const repo = workerRouteState.repo!;
    const credential = await seedCredential("worker-1", { typeId });
    await reviewWorkerCredential(
      { repo, clock: { now: () => new Date() } },
      "operator-1",
      credential.id,
      { status: "rejected", reason },
    );
    return credential.id;
  }

  it("en 阅读者、两张中文驳回卡片：各行带译文并显示机翻标记与 Show original，批量缓存只查 1 次、不调 Translator", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin, Page } = await loadPage();
    const secondReason = "执照号与照片不符，请重新提交。";
    await seedRejected(REASON, "electrician");
    await seedRejected(secondReason, "gasfitter");
    // 两条理由的 en 译文先写进缓存（sourceHash 定位，写法同 e2e 预置）。
    const cache = workerRouteState.translation.cache!;
    const firstTranslated = "The photo is blurry. Please retake the document.";
    const secondTranslated =
      "The licence number does not match the photo. Please resubmit.";
    await cache.put(
      sourceHashOf({ text: REASON, lang: "zh-CN" }),
      "en",
      firstTranslated,
    );
    await cache.put(
      sourceHashOf({ text: secondReason, lang: "zh-CN" }),
      "en",
      secondTranslated,
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    expect(result.rows).toHaveLength(2);
    expect(
      result.rows.map((row) => row.translatedRejectReason),
    ).toEqual([firstTranslated, secondTranslated]);
    // 一页的驳回理由一次批量取缓存，命中后不再逐条调 Translator。
    expect(cache.getManyCalls).toBe(1);
    expect(translator.calls).toHaveLength(0);

    const html = renderPage(Page, result);
    // 按 testid 取出两张卡片的驳回理由 dd，逐个断言各自的译文、机翻标记、
    // Show original 与收进展开区的原文。
    const reasons = html.match(
      /data-testid="credential-reject-reason"[^>]*>([\s\S]*?)<\/dd>/g,
    );
    expect(reasons).toHaveLength(2);
    for (const [dd, translated, original] of [
      [reasons![0]!, firstTranslated, REASON],
      [reasons![1]!, secondTranslated, secondReason],
    ] as const) {
      expect(dd).toContain(translated);
      expect(dd).toContain("Machine translated");
      expect(dd).toContain("Show original");
      expect(dd).toContain(original);
    }
  });

  it("zh-CN 阅读者：理由同语言，不下发译文、页面显示原文、无机翻标记，缓存与 Translator 都不调", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin, Page } = await loadPage();
    await seedRejected();
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!.translatedRejectReason).toBeUndefined();
    expect(result.rows[0]!.rejectReason).toBe(REASON);
    // 同语言连缓存都不查。
    expect(workerRouteState.translation.cache!.getManyCalls).toBe(0);
    expect(translator.calls).toHaveLength(0);

    const html = renderPage(Page, result);
    // 先按 testid 取出驳回理由 dd、断言恰好 1 个且含原文，下面的否定断言
    // 才不是空过；zh-CN 页面的标记文案是中文，按中文断言。
    const reasons = html.match(
      /data-testid="credential-reject-reason"[^>]*>([\s\S]*?)<\/dd>/g,
    );
    expect(reasons).toHaveLength(1);
    expect(reasons![0]).toContain(REASON);
    expect(reasons![0]).not.toContain("机器翻译");
    expect(reasons![0]).not.toContain("查看原文");
    expect(reasons![0]).not.toContain("<details");
  });

  it("翻译上游失败：loader 照常返回、不下发译文，页面显示原文、无机翻标记，恰好记一行日志", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    workerRouteState.translation.translator = {
      translate: async () => {
        throw new Error("boom");
      },
    };
    const { loader, commitLogin, Page } = await loadPage();
    await seedRejected();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 批量翻译把失败收口成 undefined，loader 不往外抛。
    const result = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!.translatedRejectReason).toBeUndefined();
    expect(result.rows[0]!.rejectReason).toBe(REASON);

    const html = renderPage(Page, result);
    // 先断言驳回理由 dd 恰好 1 个且含原文，再在 dd 内做否定断言。
    const reasons = html.match(
      /data-testid="credential-reject-reason"[^>]*>([\s\S]*?)<\/dd>/g,
    );
    expect(reasons).toHaveLength(1);
    expect(reasons![0]).toContain(REASON);
    expect(reasons![0]).not.toContain("Machine translated");
    expect(reasons![0]).not.toContain("Show original");
    expect(reasons![0]).not.toContain("<details");
    // 一次翻译失败恰好记一行 console.error，文案固定、不带正文（#1361）。
    expect(err.mock.calls).toEqual([["内容翻译失败，显示原文（Error）"]]);
    err.mockRestore();
  });

  it("没有驳回行：不调翻译器，也不查缓存", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin } = await loadPage();
    await seedCredential("worker-1");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!.rejectReason).toBeNull();
    expect(result.rows[0]!.translatedRejectReason).toBeUndefined();
    expect(workerRouteState.translation.cache!.getManyCalls).toBe(0);
    expect(translator.calls).toHaveLength(0);
  });
});

// #3082：clientAction 的中断结果按 200 处理、默认会重跑 loader；中断还在
// 时 loader 的 .data GET 也失败、整页跳 500，所以中断时必须不重读，
// 其余情况原样按默认。
describe("/worker/credentials shouldRevalidate：网络中断不重读", () => {
  const base = {} as Parameters<
    typeof import("./worker.credentials").shouldRevalidate
  >[0];

  it("网络中断结果返回 false（即使默认要重读）", async () => {
    const { shouldRevalidate } = await import("./worker.credentials");

    expect(
      shouldRevalidate({
        ...base,
        actionResult: { networkError: true },
        actionStatus: 200,
        defaultShouldRevalidate: true,
      }),
    ).toBe(false);
  });

  it("其余情况原样返回 defaultShouldRevalidate", async () => {
    const { shouldRevalidate } = await import("./worker.credentials");

    expect(
      shouldRevalidate({
        ...base,
        actionResult: { errors: { form: "duplicatePending" } },
        actionStatus: 400,
        defaultShouldRevalidate: false,
      }),
    ).toBe(false);
    expect(
      shouldRevalidate({
        ...base,
        actionStatus: 200,
        defaultShouldRevalidate: true,
      }),
    ).toBe(true);
  });
});
