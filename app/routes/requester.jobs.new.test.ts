// /requester/jobs/new 的 loader / action 契约（#168）：走公开的表单接口，
// repository.server 与 marketplace.server 都换成内存 fake 组装的替身（两个
// mock 通过共享的 state 用同一个 Repository + FakeClock 组 Marketplace，
// 与生产里 commandsFor(user, getServerMarketplace()) 一致）。写法照
// app/routes/requester.jobs.$jobId.test.ts 与 app/routes/login.test.ts。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { randomUUID } from "node:crypto";

import type { Route } from "./+types/requester.jobs.new";
import { MAX_JOB_PHOTO_BYTES } from "../core/job-photos";
import { PRESET_CATEGORIES } from "../core/category";
import { DEFAULT_TIER_RULES } from "../core/tier";
import { PRESET_CREDENTIAL_TYPES } from "../core/credential-type";
import type { CategorySnapshot } from "../core/ports/category";
import { DEFAULT_OPEN_PHASE_CONFIG } from "../core/ports/open-phase";
import { GatewayRateLimitedError, type AddressDetails } from "../core/ports";
import type { JobStatus } from "../core/ports/job";
import {
  FakeAddressLookup,
  FakeClock,
  FakePaymentGateway,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "../core/fakes";
import { withInstantPayment } from "../core/fakes/instant-payment";
import { PublishJobRejectedError } from "../core/marketplace";
// 断言两相加扣款金额的个别用例（#2959 前的口径）在用例内自己把支付手续
// 费压成 0；排期用例（断言初始 500/0）保持全局费率不动。
import { useZeroPaymentFee } from "../test/fee-rate-fixtures";
import { serializeLangCookie } from "../i18n/lang.server";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  invisibleAndBidi,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  GIF_BYTES,
  HEIC_BRANDS,
  HTML_BYTES,
  isobmffBytes,
  JPEG_BYTES,
  PNG_BYTES,
  WEBP_BYTES,
} from "../test/photo-bytes";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  clock: undefined as FakeClock | undefined,
  // 网关提到共享 state：断言「生产配置下不扣款」要读 paymentIntents（打回 3）。
  gateway: undefined as FakePaymentGateway | undefined,
  production: false,
  // #1010：收款开关（isPaymentCollectionAvailable 的替身值）。生产语义由
  // 用例自己组合——「生产 + 没配 Stripe 密钥」要把两个都置上。
  collectionAvailable: true,
  // #1181：paymentCollectionStatus 的 testMode 替身值；不设时跟
  // collectionAvailable 走，生产 live（available true、testMode false）
  // 用例要单独置 false。
  collectionTestMode: undefined as boolean | undefined,
  // 发布路径收款检查（checkPaymentCollectionForPublish）的替身值；不设时
  // 跟 collectionAvailable 走。单独可设，才能断言 publish 用的是这一个
  // （#1179 验收：路由改回 isPaymentCollectionAvailable 会丢告警）。
  publishCheckAvailable: undefined as boolean | undefined,
  // Core 拒绝发布的注入口（#598 送货字段映射测试）：表单层比 Core 严，
  // 真实路径造不出「表单放过、Core 拒」的送货输入，置值后 publishJob
  // 直接抛这个错误。
  rejectPublish: undefined as PublishJobRejectedError | undefined,
  // 地址补全替身（#1833）：置值后 getServerAddressLookup 返回它（FakeAddressLookup
  // 的 detailsIds 断言调没调详情）；不置值回退真模块——「loader 不读地址
  // 补全配置」的用例（真模块 + vi.stubEnv）不受 mock 影响。
  lookup: undefined as FakeAddressLookup | undefined,
  // 照片存储替身（#2301）：放进共享 state，断言 puts 与 listJobPhotoRefs
  // 才能对上同一实例（mock 每次调用各建一个就断言不了）。
  photoStore: undefined as InMemoryPhotoStore | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

// #1833：地址补全换成替身（回查成功 / 失败由用例自己组装）。不置替身时
// 回退真模块：下面的「loader 不读地址补全的配置」describe 用真模块 +
// vi.stubEnv 验证（#1360），mock 不能把它削弱成永远拿替身。
vi.mock("../address/address-lookup.server", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../address/address-lookup.server")>();
  return {
    ...actual,
    getServerAddressLookup: () =>
      state.lookup !== undefined
        ? state.lookup
        : actual.getServerAddressLookup(),
  };
});

vi.mock("../core/marketplace.server", async () => {
  const { createMarketplace } = await import("../core/marketplace");
  const { createOrganizations } = await import("../core/organization");
  const {
    FakeClock,
    FakeNotifier,
    FakePaymentGateway,
    FakeSmsSender,
    InMemoryPhotoStore,
    InMemoryRepository,
  } = await import("../core/fakes");
  return {
    // #1125：路由的 commandsFor 第三个参数从这里拿（与生产一致），测试
    // 用同一个内存仓库组装，成员关系与绑定走真实实现。#1434 起 loader
    // 也会先调 getServerOrganizations（查发布名义选择器的列表），它不
    // 会先调 getServerMarketplace——各依赖在这里 ??= 自建，不再要求
    // marketplace 先建好。
    getServerOrganizations: () => {
      if (state.repo === undefined) {
        state.repo = new InMemoryRepository();
      }
      return createOrganizations({
        clock: (state.clock ??= new FakeClock(
          new Date("2027-01-10T08:00:00.000Z"),
        )),
        repo: state.repo,
        payments: (state.gateway ??= new FakePaymentGateway()),
      });
    },
    getServerMarketplace: () => {
      const assembled = createMarketplace({
        clock: (state.clock ??= new FakeClock(new Date("2027-01-10T08:00:00.000Z"))),
        repo: (state.repo ??= new InMemoryRepository()),
        payments: (state.gateway ??= new FakePaymentGateway()),
        notifier: new FakeNotifier(),
        photos: (state.photoStore ??= new InMemoryPhotoStore()),
        sms: new FakeSmsSender(),
      });
      // #1010：生产分支不包 withInstantPayment（真实网关由 webhook 推进），
      // 模拟「生产 + 配了密钥」的用例里 Job 才会停在 pendingPayment。
      const marketplace = state.production
        ? assembled
        : withInstantPayment(assembled);
      if (state.rejectPublish !== undefined) {
        marketplace.publishJob = async () => {
          throw state.rejectPublish;
        };
      }
      return marketplace;
    },
    // 真实实现按「非生产，或收款配置合格」判断（#1010、#1179）；测试里
    // 由 state 驱动，生产语义由用例自己组合。publish 路径用
    // checkPaymentCollectionForPublish（配错时真实现还会发运营告警），
    // loader 用 paymentCollectionStatus（#1181：available 之外还要
    // testMode 决定「测试支付」提示），共用同一组替身值。
    isPaymentCollectionAvailable: () => state.collectionAvailable,
    checkPaymentCollectionForPublish: () =>
      state.publishCheckAvailable ?? state.collectionAvailable,
    paymentCollectionStatus: () => ({
      available: state.collectionAvailable,
      testMode: state.collectionTestMode ?? state.collectionAvailable,
    }),
  };
});

async function loadRoutes() {
  vi.resetModules();
  const route = await import("./requester.jobs.new");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

/** details 抛错的地址补全替身（#1833）：回查异常按没坐标处理，不挡发布。 */
class ThrowingAddressLookup extends FakeAddressLookup {
  override async details(
    id: string,
  ): Promise<{ ok: true; address: AddressDetails } | { ok: false }> {
    this.detailsIds.push(id);
    throw new Error("details exploded");
  }
}

function actionArgs(
  body: BodyInit,
  headers: Record<string, string> = {},
  options: { noOrigin?: boolean } = {},
): Route.ActionArgs {
  // Origin 默认带上（同站）；noOrigin 供「只带外站 Referer」的用例去掉它
  //（headers 传参只能覆盖不能去掉）。
  const base: Record<string, string> = options.noOrigin ? {} : { Origin: "http://x" };
  return {
    request: new Request("http://x/requester/jobs/new", {
      method: "post",
      body,
      headers: { ...base, ...headers },
    }),
    context: {},
  } as Route.ActionArgs;
}

/** 一份能发布的表单：2027-01-15 09:00–11:00 NZDT，Category 选 plumbing。
 * intent=publish（#395 两步走）：只有显式 publish 才扣款发布。 */
function validForm(): FormData {
  const form = new FormData();
  form.set("title", "Garden tidy-up");
  form.set("description", "Mow the lawn.");
  form.set("price", "150");
  form.set("date", "2027-01-15");
  form.set("start", "09:00");
  form.set("end", "11:00");
  form.set("categoryId", "plumbing");
  form.set("addressStreet", "1 Main St");
  form.set("addressSuburb", "Ōtāhuhu");
  form.set("addressCity", "Auckland");
  form.set("addressPostcode", "1062");
  form.set("intent", "publish");
  return form;
}

/** loader / action 抛出的重定向与 403 捕下来，返回抛出的值。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
  state.clock = new FakeClock(new Date("2027-01-10T08:00:00.000Z"));
  state.gateway = new FakePaymentGateway();
  state.production = false;
  state.collectionAvailable = true;
  state.publishCheckAvailable = undefined;
  state.rejectPublish = undefined;
  state.lookup = undefined;
  state.photoStore = new InMemoryPhotoStore();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("/requester/jobs/new action：主路径", () => {
  it("requester-1 提交合法表单：302 到 /requester/jobs/<id>，账本有 to: FEE 条目", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const response = (await route.action(
      actionArgs(validForm(), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const location = response.headers.get("Location") ?? "";
    const jobId = location.split("/").pop();
    expect(location).toBe(`/requester/jobs/${jobId}`);
    const job = await state.repo!.getJob(jobId!);
    expect(job?.title).toBe("Garden tidy-up");
    expect(job?.price).toBe(15000);
    // 发布即收 Service Fee：plumbing 跟随全局（#2884），按发单时刻生效的
    // 全局费率 5% + $0 算：15000 → 750（#305、#2940；ADR 0004 价格透明）。
    const fee = (await state.repo!.listLedgerEntries()).find(
      (entry) => entry.to === "FEE",
    );
    expect(fee?.amount).toBe(750);
    expect(fee?.jobId).toBe(jobId);
  });

  it("表单解析失败：400，返回 errors 与 values（重填用），不写库", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const form = validForm();
    form.set("price", "abc");

    // data() 的返回是 DataWithResponseInit（data + init），不是 Response
    //（写法同 app/routes/login.test.ts）。
    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as unknown as { data: { errors: { price: string }; values: { price: string } }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.price).toBe("invalidPrice");
    expect(result.data.values.price).toBe("abc");
    expect(await state.repo!.listJobs()).toEqual([]);
  });
});

// 原文语言按内容识别（UAT4 X1，#2806）：不是按发单时的界面语言记录，
// 界面语言只在内容里既没有汉字也没有拉丁字母时兜底。标题没有单独的
// 语言字段，展示时沿用 description.lang，所以标题和描述合起来判断。
describe("/requester/jobs/new action：原文语言按内容识别（#2806）", () => {
  async function loginRequester() {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { route, cookie };
  }

  it("英文界面（无偏好）提交中文标题和描述：description.lang 记 zh-CN（验收标准 1）", async () => {
    const { route, cookie } = await loginRequester();
    const form = validForm();
    form.set("title", "修水龙头");
    form.set("description", "厨房的水龙头漏水，需要更换新的。");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.description).toEqual({
      text: "厨房的水龙头漏水，需要更换新的。",
      lang: "zh-CN",
    });
  });

  it("中文界面提交英文标题和描述：description.lang 记 en（验收标准 1）", async () => {
    const { route, cookie } = await loginRequester();
    const form = validForm();
    form.set("title", "Fix the tap");
    form.set("description", "The kitchen tap is leaking and needs replacing.");

    const response = (await route.action(
      actionArgs(form, {
        Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
      }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.description).toEqual({
      text: "The kitchen tap is leaking and needs replacing.",
      lang: "en",
    });
  });

  it("内容里既没有汉字也没有拉丁字母（只有数字）：回落界面语言 zh-CN", async () => {
    const { route, cookie } = await loginRequester();
    const form = validForm();
    form.set("title", "123 456");
    form.set("description", "!!! ???");

    const response = (await route.action(
      actionArgs(form, {
        Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
      }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.description).toEqual({ text: "!!! ???", lang: "zh-CN" });
  });
});

describe("/requester/jobs/new action：照片随发布提交（#2301）", () => {
  async function loginRequester() {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { route, cookie };
  }

  /** 带类型与文件名的 File（浏览器提交的样子）。 */
  function photoFile(
    bytes: Uint8Array,
    name = "a.jpg",
    type = "image/jpeg",
  ): File {
    return new File([bytes as BlobPart], name, { type });
  }

  it("没选照片：照常发布 302，PhotoStore 没有写入，listJobPhotoRefs 为空", async () => {
    const { route, cookie } = await loginRequester();

    const response = (await route.action(
      actionArgs(validForm(), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    expect(state.photoStore!.puts).toEqual([]);
    expect(await state.repo!.listJobPhotoRefs(jobId!)).toEqual([]);
  });

  it("multipart 带 5 张合法照片（上限）：302，listJobPhotoRefs 按提交顺序返回 ref", async () => {
    const { route, cookie } = await loginRequester();
    const form = validForm();
    const types = [
      { bytes: JPEG_BYTES, name: "a.jpg", type: "image/jpeg" },
      { bytes: PNG_BYTES, name: "b.png", type: "image/png" },
      { bytes: WEBP_BYTES, name: "c.webp", type: "image/webp" },
      { bytes: JPEG_BYTES, name: "d.jpg", type: "image/jpeg" },
      { bytes: PNG_BYTES, name: "e.png", type: "image/png" },
    ];
    for (const photo of types) {
      form.append("photos", photoFile(photo.bytes, photo.name, photo.type));
    }

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    // put 按提交顺序逐张进行，Job 上记下的 refs 与 put 顺序一致。
    const refs = await state.repo!.listJobPhotoRefs(jobId!);
    expect(refs).toHaveLength(5);
    expect(state.photoStore!.puts.map((photo) => photo.ref)).toEqual(refs);
    // contentType 是 Core 按字节魔数嗅探出的值，不是客户端报的。
    expect(state.photoStore!.puts.map((photo) => photo.contentType)).toEqual([
      "image/jpeg",
      "image/png",
      "image/webp",
      "image/jpeg",
      "image/png",
    ]);
  });

  it.each([
    {
      label: "超过 5 张（6 张 JPEG）",
      build(form: FormData) {
        for (let index = 0; index <= 5; index += 1) {
          form.append("photos", photoFile(JPEG_BYTES, `${index}.jpg`));
        }
      },
      code: "tooManyPhotos",
    },
    {
      label: "HEIC（major brand heic，File.type 谎报 image/jpeg）",
      build(form: FormData) {
        form.append(
          "photos",
          photoFile(isobmffBytes(HEIC_BRANDS[0]), "a.jpg", "image/jpeg"),
        );
      },
      code: "photoTypeInvalid",
    },
    {
      label: "GIF（File.type 谎报 image/jpeg）",
      build(form: FormData) {
        form.append(
          "photos",
          photoFile(GIF_BYTES, "a.jpg", "image/jpeg"),
        );
      },
      code: "photoTypeInvalid",
    },
    {
      label: "改了扩展名的文本（File.type 谎报 image/jpeg）",
      build(form: FormData) {
        form.append(
          "photos",
          photoFile(HTML_BYTES, "evil.html.jpg", "image/jpeg"),
        );
      },
      code: "photoTypeInvalid",
    },
    {
      label: "0 字节文件",
      build(form: FormData) {
        form.append("photos", new File([], "empty.jpg", { type: "image/jpeg" }));
      },
      code: "photoEmpty",
    },
    {
      label: "单张超过 10MB（10MB + 1 字节）",
      build(form: FormData) {
        form.append(
          "photos",
          photoFile(new Uint8Array(MAX_JOB_PHOTO_BYTES + 1)),
        );
      },
      code: "photoTooLarge",
    },
    {
      label: "photos 字段是字符串而不是文件",
      build(form: FormData) {
        form.append("photos", "not-a-file");
      },
      code: "photosInvalid",
    },
  ])(
    "$label → 400 errors.photos = $code，不建 Job、不扣款、PhotoStore 没有写入",
    async ({ build, code }) => {
      const { route, cookie } = await loginRequester();
      const form = validForm();
      build(form);

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as unknown as {
        data: { errors: { photos: string } };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data.errors.photos).toBe(code);
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(state.photoStore!.puts).toEqual([]);
      expect(state.gateway!.paymentIntents).toEqual([]);
    },
  );
});

describe("/requester/jobs/new action：金额精度、上限与控制字符在扣款前拒绝（#168 PR #193 打回 1、2）", () => {
  async function loginRequester() {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { route, cookie };
  }

  it.each([
    { label: "价格 90071992547409.93（换算丢精度）", field: "price", value: "90071992547409.93", code: "invalidPrice" },
    { label: "价格 12345678901234567（超出安全整数）", field: "price", value: "12345678901234567", code: "invalidPrice" },
    { label: "价格 92233720368547758.07（超出 bigint）", field: "price", value: "92233720368547758.07", code: "invalidPrice" },
    { label: "价格 400 位数字", field: "price", value: "9".repeat(400), code: "invalidPrice" },
    { label: "价格 1000000.01（超上限 1 分）", field: "price", value: "1000000.01", code: "priceTooHigh" },
    { label: "价格 0", field: "price", value: "0", code: "priceNotPositive" },
    { label: "价格 0.00", field: "price", value: "0.00", code: "priceNotPositive" },
    { label: "标题 121 字符（超上限 1 字符）", field: "title", value: "a".repeat(121), code: "tooLong" },
    { label: "描述为 File（非字符串字段值）", field: "description", value: new File(["x"], "oops.txt"), code: "required" },
    { label: "标题含 NUL", field: "title", value: "Garden\u0000tidy-up", code: "invalidCharacters" },
    { label: "描述含 NUL", field: "description", value: "Mow\u0000the lawn.", code: "invalidCharacters" },
  ] as const)("$label → 400 errors.$field = $code，不扣款、不发单、不记账", async ({ field, value, code }) => {
    const { route, cookie } = await loginRequester();
    const form = validForm();
    form.set(field, value);

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as unknown as { data: { errors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.errors[field]).toBe(code);
    // 发布扣款走 PaymentIntent（#694）；要证明「扣款前拒绝」必须断言
    // paymentIntents 为空（#525）。
    expect(state.gateway!.paymentIntents).toEqual([]);
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  // #228 验收标准 1：价格 0 的回填与副作用单独断言（it.each 只查错误码）。
  it("价格 0：400 落在价格字段，输入原样回填，不建单、不扣款、账本没有 0 元条目", async () => {
    const { route, cookie } = await loginRequester();
    const form = validForm();
    form.set("price", "0");

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as unknown as { data: { errors: { price: string }; values: { price: string } }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.price).toBe("priceNotPositive");
    expect(result.data.values.price).toBe("0");
    expect(state.gateway!.paymentIntents).toEqual([]);
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  // #288 验收标准 3：原始 urlencoded body 里混进非法 UTF-8 字节
  //（title=%FF），request.formData() 解码后标题变成 U+FFFD，落在标题
  // 字段拒绝——不建单、不扣款、不记账。
  it("非法 UTF-8 字节（title=%FF）：400 errors.title = invalidCharacters，不扣款、不发单、不记账", async () => {
    const { route, cookie } = await loginRequester();

    const result = (await route.action(
      actionArgs(
        "title=%FF&description=Mow&price=150&date=2027-01-15&start=09:00&end=11:00",
        {
          Cookie: cookie,
          "Content-Type": "application/x-www-form-urlencoded",
        },
      ),
    )) as unknown as { data: { errors: { title: string }; values: { title: string } }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.title).toBe("invalidCharacters");
    expect(result.data.values.title).toBe("\uFFFD");
    expect(state.gateway!.paymentIntents).toEqual([]);
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  it("价格恰好等于上限 1000000：302，按 Job 价格 + Service Fee 扣款 105_000_000 分", async () => {
    const { route, cookie } = await loginRequester();
    // 扣款金额断言是「价格 + Service Fee」两相加口径（#2959 前写的）：
    // 把支付手续费压成 0，保持原断言；三项合计由 marketplace.test.ts 专测。
    await useZeroPaymentFee(state.repo!);
    const form = validForm();
    form.set("price", "1000000");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    // Service Fee 按预置费率 5% + $0.30：100_000_000 → 5_000_030。
    expect(state.gateway!.paymentIntents).toMatchObject([
      { jobId, amount: 105_000_000 },
    ]);
  });
});

describe("/requester/jobs/new action：Core 拒绝发布（#225）", () => {
  async function loginRequester() {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { route, cookie };
  }

  /** 基于 validForm 覆盖若干字段（其余不动），返回整份提交的表单。 */
  function formWith(overrides: Partial<Record<string, string>>): FormData {
    const form = validForm();
    for (const [name, value] of Object.entries(overrides)) {
      if (value !== undefined) {
        form.set(name, value);
      }
    }
    return form;
  }

  it.each([
    {
      label: "开始时间在过去（date 2027-01-09）→ errors.start = startInPast",
      form: formWith({ title: "  Garden tidy-up  ", date: "2027-01-09" }),
      field: "start",
      code: "startInPast",
      // 标题带边缘空白：values 保留原始字符串，不按 trim 后的入库值回填。
      values: {
        title: "  Garden tidy-up  ",
        description: "Mow the lawn.",
        price: "150",
        date: "2027-01-09",
        start: "09:00",
        end: "11:00",
        categoryId: "plumbing",
        addressStreet: "1 Main St",
        addressSuburb: "Ōtāhuhu",
        addressCity: "Auckland",
        addressPostcode: "1062",
        // 提交令牌（#1433）与发布名义（#1434）进了 PUBLISH_FIELDS：这份表单
        // 没带它们，回填值取默认的空串。地址候选 id（#1833）这份表单没带，
        // 同样是空串。
        submissionToken: "",
        onBehalfOf: "",
        addressLookupId: "",
      },
    },
    {
      label: "开始时间晚于发布后 60 天（date 2027-03-15）→ errors.start = startTooFar",
      form: formWith({ date: "2027-03-15" }),
      field: "start",
      code: "startTooFar",
      values: {
        title: "Garden tidy-up",
        description: "Mow the lawn.",
        price: "150",
        date: "2027-03-15",
        start: "09:00",
        end: "11:00",
        categoryId: "plumbing",
        addressStreet: "1 Main St",
        addressSuburb: "Ōtāhuhu",
        addressCity: "Auckland",
        addressPostcode: "1062",
        // 提交令牌（#1433）与发布名义（#1434）进了 PUBLISH_FIELDS：这份表单
        // 没带它们，回填值取默认的空串。地址候选 id（#1833）这份表单没带，
        // 同样是空串。
        submissionToken: "",
        onBehalfOf: "",
        addressLookupId: "",
      },
    },
    {
      label: "结束时间不晚于开始（11:00–09:00）→ errors.end = endNotAfterStart",
      form: formWith({ start: "11:00", end: "09:00" }),
      field: "end",
      code: "endNotAfterStart",
      values: {
        title: "Garden tidy-up",
        description: "Mow the lawn.",
        price: "150",
        date: "2027-01-15",
        start: "11:00",
        end: "09:00",
        categoryId: "plumbing",
        addressStreet: "1 Main St",
        addressSuburb: "Ōtāhuhu",
        addressCity: "Auckland",
        addressPostcode: "1062",
        // 提交令牌（#1433）与发布名义（#1434）进了 PUBLISH_FIELDS：这份表单
        // 没带它们，回填值取默认的空串。地址候选 id（#1833）这份表单没带，
        // 同样是空串。
        submissionToken: "",
        onBehalfOf: "",
        addressLookupId: "",
      },
    },
  ])(
    "$label：400、values 逐字保留、不扣款不建单不记账",
    async ({ form, field, code, values }) => {
      const { route, cookie } = await loginRequester();

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as unknown as {
        data: {
          errors: Record<string, string>;
          values: Record<string, string>;
        };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data.errors).toEqual({ [field]: code });
      expect(result.data.values).toEqual(values);
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
    },
  );
});

describe("/requester/jobs/new action：确认步骤前移时间校验（#3754，JOB-023）", () => {
  async function loginRequester() {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { route, cookie };
  }

  /** 基于 validForm 去掉 intent（走确认步骤路径）再覆盖时间字段。 */
  function reviewFormWith(
    overrides: Partial<Record<string, string>>,
  ): FormData {
    const form = validForm();
    form.delete("intent");
    for (const [name, value] of Object.entries(overrides)) {
      if (value !== undefined) {
        form.set(name, value);
      }
    }
    return form;
  }

  it.each([
    {
      label: "开始时间在过去（date 2027-01-09）→ errors.start = startInPast",
      form: reviewFormWith({ date: "2027-01-09" }),
      field: "start",
      code: "startInPast",
      values: {
        title: "Garden tidy-up",
        description: "Mow the lawn.",
        price: "150",
        date: "2027-01-09",
        start: "09:00",
        end: "11:00",
        categoryId: "plumbing",
        addressStreet: "1 Main St",
        addressSuburb: "Ōtāhuhu",
        addressCity: "Auckland",
        addressPostcode: "1062",
        // 提交令牌（#1433）与发布名义（#1434）进了 PUBLISH_FIELDS：这份表单
        // 没带它们，回填值取默认的空串。地址候选 id（#1833）没带，同样是空串。
        submissionToken: "",
        onBehalfOf: "",
        addressLookupId: "",
      },
    },
    {
      label: "开始时间晚于发布后 60 天（date 2027-03-15）→ errors.start = startTooFar",
      form: reviewFormWith({ date: "2027-03-15" }),
      field: "start",
      code: "startTooFar",
      values: {
        title: "Garden tidy-up",
        description: "Mow the lawn.",
        price: "150",
        date: "2027-03-15",
        start: "09:00",
        end: "11:00",
        categoryId: "plumbing",
        addressStreet: "1 Main St",
        addressSuburb: "Ōtāhuhu",
        addressCity: "Auckland",
        addressPostcode: "1062",
        submissionToken: "",
        onBehalfOf: "",
        addressLookupId: "",
      },
    },
    {
      label: "结束时间不晚于开始（11:00–09:00）→ errors.end = endNotAfterStart",
      form: reviewFormWith({ start: "11:00", end: "09:00" }),
      field: "end",
      code: "endNotAfterStart",
      values: {
        title: "Garden tidy-up",
        description: "Mow the lawn.",
        price: "150",
        date: "2027-01-15",
        start: "11:00",
        end: "09:00",
        categoryId: "plumbing",
        addressStreet: "1 Main St",
        addressSuburb: "Ōtāhuhu",
        addressCity: "Auckland",
        addressPostcode: "1062",
        submissionToken: "",
        onBehalfOf: "",
        addressLookupId: "",
      },
    },
  ])(
    "$label：确认步骤返回与 Core 拒绝同形状的 400，不进确认步骤、不建 Job",
    async ({ form, field, code, values }) => {
      const { route, cookie } = await loginRequester();

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as unknown as {
        data: {
          errors: Record<string, string>;
          values: Record<string, string>;
        };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data.errors).toEqual({ [field]: code });
      // 主表单形状（errors + 回填值），不是确认步骤的 { review }。
      expect(result.data).not.toHaveProperty("review");
      expect(result.data.values).toEqual(values);
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
    },
  );

  it("时间窗合法的确认步骤（intent=review）不受影响：照旧返回 { review }（200）", async () => {
    const { route, cookie } = await loginRequester();

    const result = (await route.action(
      actionArgs(reviewFormWith({ intent: "review" }), { Cookie: cookie }),
    )) as unknown as {
      data: { review: Record<string, string> };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(200);
    expect(result.data.review.date).toBe("2027-01-15");
    expect(await state.repo!.listJobs()).toEqual([]);
  });
});

describe("/requester/jobs/new action：Core 拒绝 categoryId（#305）", () => {
  async function loginRequester() {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { route, cookie };
  }

  /** 恶意 / 越权 id 的预期码：表单层先拦 trim 后为空的 → required，其余交给 Core 统一按 categoryUnavailable 拒绝。 */
  function expectedCode(value: string): string {
    return value.trim() === "" ? "required" : "categoryUnavailable";
  }

  it("未选 Category（空串）：400 errors.categoryId = required，不扣款、不建单、不记账", async () => {
    const { route, cookie } = await loginRequester();
    const form = validForm();
    form.set("categoryId", "");

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as unknown as {
      data: { errors: Record<string, string>; values: Record<string, string> };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors).toEqual({ categoryId: "required" });
    // 其他输入原样保留（400 回填）。
    expect(result.data.values.title).toBe("Garden tidy-up");
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  // 恶意输入（#305）：篡改的 categoryId 不在表单层校验格式，原样传给 Core，
  // 由 CATEGORY_ID 白名单与 loadCategorySnapshot 拒绝——不建单、不扣款、
  // 不记账、不抛 5xx。用共用恶意输入用例集，不另抄一套。
  it.each([
    { label: "不存在的 id nonexistent", value: "nonexistent", code: "categoryUnavailable" },
    ...controlChars.map(({ label, value }) => ({
      label,
      value,
      code: expectedCode(value),
    })),
    ...slashBackslash.map(({ label, value }) => ({
      label,
      value,
      code: expectedCode(value),
    })),
    ...invisibleAndBidi.map(({ label, value }) => ({
      label,
      value,
      code: expectedCode(value),
    })),
  ])("categoryId（$label）：400 errors.categoryId = $code，不扣款、不建单、不记账", async ({ value, code }) => {
    const { route, cookie } = await loginRequester();
    const form = validForm();
    form.set("categoryId", value);

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as unknown as {
      data: { errors: Record<string, string> };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors).toEqual({ categoryId: code });
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  it("已停用的 Category：400 errors.categoryId = categoryUnavailable，不扣款、不建单、不记账", async () => {
    const { route, cookie } = await loginRequester();
    const preset = PRESET_CATEGORIES.find((c) => c.id === "painting");
    await state.repo!.saveCategory({ ...preset!, id: "retired-cat", active: false });
    const form = validForm();
    form.set("categoryId", "retired-cat");

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as unknown as {
      data: { errors: Record<string, string> };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors).toEqual({ categoryId: "categoryUnavailable" });
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });
});

describe("/requester/jobs/new action：门禁", () => {
  it("未登录：302 到 /login", async () => {
    const { route } = await loadRoutes();

    const caught = await catchThrown(() => route.action(actionArgs(validForm())));

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    expect((caught as Response).headers.get("Location")).toMatch(/^\/login/);
  });

  it("Worker 登录：403", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      route.action(actionArgs(validForm(), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("跨站 POST（外站 Origin）：抛出 403，且不产生任何副作用（不发单、不扣款、不记账）", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // 403 是 throw 给 ErrorBoundary 的（组件渲染 403 页），不是 return。
    const caught = await catchThrown(() =>
      route.action(
        actionArgs(validForm(), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  it("只带外站 Referer（无 Origin）的 POST：抛出 403，不发单、不扣款、不记账（#226）", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // 写法照 login.test.ts「没有 Origin 时用 Referer 判断」；403 同样是
    // throw（之前 return 裸 Response 会变成 actionData，组件里 in 收窄
    // 抛 TypeError 渲染成 500）。
    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          validForm(),
          { Cookie: cookie, Referer: "https://evil.example/x" },
          { noOrigin: true },
        ),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  it("收款不可用（生产没配 Stripe 密钥，#1179 起含配错的情况）POST：503，不写库、不扣款、不记账、不建 PaymentIntent", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    state.production = true;
    state.collectionAvailable = false;
    // 网关一动钱的方法都不该被碰到（503 在 parsePublishForm 与写库之前）。
    const createIntent = vi.spyOn(state.gateway!, "createPaymentIntent");

    const result = (await route.action(
      actionArgs(validForm(), { Cookie: cookie }),
    )) as unknown as { data: { paymentsUnavailable: boolean }; init: ResponseInit };

    expect(result.init.status).toBe(503);
    expect(result.data.paymentsUnavailable).toBe(true);
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
    expect(createIntent).not.toHaveBeenCalled();
  });

  it("publish 用发布路径的收款检查（#1179）：loader 的开关为 true、发布检查为 false 时仍 503，不写库、不建 PaymentIntent", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    state.production = true;
    // 只有发布检查（配错时会发运营告警的那一个）说不可用：路由若改回
    // isPaymentCollectionAvailable，这里会放行发布，告警也随之丢失。
    state.collectionAvailable = true;
    state.publishCheckAvailable = false;
    const createIntent = vi.spyOn(state.gateway!, "createPaymentIntent");

    const result = (await route.action(
      actionArgs(validForm(), { Cookie: cookie }),
    )) as unknown as {
      data: { paymentsUnavailable: boolean };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(503);
    expect(result.data.paymentsUnavailable).toBe(true);
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(createIntent).not.toHaveBeenCalled();
  });

  it("生产配齐两个 Stripe 密钥（收款可用，#1010）：publish 不再 503，302 跳付款页（#1012），Job 停在 pendingPayment、已建 PaymentIntent", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    // 模拟「生产 + 两个密钥都配了」：mock 的 marketplace 此时不再包
    // withInstantPayment（真实网关由 webhook 推进），Job 停在
    // pendingPayment，个人发布直接进付款页（#1012）。
    state.production = true;
    state.collectionAvailable = true;

    const response = (await route.action(
      actionArgs(validForm(), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const [job] = await state.repo!.listJobs();
    expect(job.status).toBe("pendingPayment");
    // 个人发布（publishedBy 为空）停在 pendingPayment：跳付款页，不是详情。
    expect(job.publishedBy).toBeUndefined();
    expect(response.headers.get("Location")).toBe(
      `/requester/jobs/${job.id}/pay`,
    );
    // 收款走 createPaymentIntent（#694）；确认由 webhook 做，
    // 这里没记账。
    expect(state.gateway!.paymentIntents).toHaveLength(1);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });
});

describe("/requester/jobs/new action：畸形请求体（#326）", () => {
  async function loginRequester() {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { route, cookie };
  }

  it("Content-Type: application/json：400（不是 500），不建单、不扣款、不记账", async () => {
    const { route, cookie } = await loginRequester();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs('{"title":"Garden tidy-up"}', {
          Cookie: cookie,
          "Content-Type": "application/json",
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
    expect(state.gateway!.paymentIntents).toEqual([]);
  });

  // #525 / #23 评论第 1 项：坏 multipart 也要 400（不是 500）且不扣款、
  // 不建 Job——readFormData 把 request.formData() 的解析失败收口成 400，
  // 两种坏法（boundary 与请求体不符、请求体截断缺结尾 --boundary--）
  // 都在解析阶段抛 TypeError，走不到 parsePublishForm，更到不了
  // publishJob / createPaymentIntent。
  it("multipart 的 boundary 与请求体不符：400（不是 500），不建单、不扣款、不记账", async () => {
    const { route, cookie } = await loginRequester();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          '--BBB\r\nContent-Disposition: form-data; name="title"\r\n\r\nGarden tidy-up\r\n--BBB--\r\n',
          {
            Cookie: cookie,
            "Content-Type": "multipart/form-data; boundary=AAA",
          },
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
    expect(state.gateway!.paymentIntents).toEqual([]);
  });

  it("multipart 请求体截断（缺结尾 --boundary--）：400（不是 500），不建单、不扣款、不记账", async () => {
    const { route, cookie } = await loginRequester();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          '--AAA\r\nContent-Disposition: form-data; name="title"\r\n\r\nGarden tidy-up\r\n',
          {
            Cookie: cookie,
            "Content-Type": "multipart/form-data; boundary=AAA",
          },
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
    expect(state.gateway!.paymentIntents).toEqual([]);
  });
});

describe("/requester/jobs/new action：确认步骤两步走（#395）", () => {
  async function loginRequester() {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { route, cookie };
  }

  /** 基于 validForm 去掉 intent 再覆盖若干字段（确认步骤的提交不带 intent）。 */
  function reviewForm(
    intent?: string,
    overrides: Partial<Record<string, string>> = {},
  ): FormData {
    const form = validForm();
    form.delete("intent");
    if (intent !== undefined) {
      form.set("intent", intent);
    }
    for (const [name, value] of Object.entries(overrides)) {
      if (value !== undefined) {
        form.set(name, value);
      }
    }
    return form;
  }

  it.each([
    { label: "intent=review", intent: "review" },
    { label: "不带 intent（字段缺失）", intent: undefined },
    { label: "intent 被篡改成未知值", intent: "hack" },
  ])(
    "$label：合法表单返回 { review: values }（200），不扣款、不建单、不记账",
    async ({ intent }) => {
      const { route, cookie } = await loginRequester();

      const result = (await route.action(
        actionArgs(reviewForm(intent), { Cookie: cookie }),
      )) as unknown as {
        data: {
          review: Record<string, string>;
          publicPhaseCandidates: { favorite: boolean; priority: boolean };
        };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(200);
      expect(result.data.review).toEqual({
        title: "Garden tidy-up",
        description: "Mow the lawn.",
        price: "150",
        date: "2027-01-15",
        start: "09:00",
        end: "11:00",
        categoryId: "plumbing",
        addressStreet: "1 Main St",
        addressSuburb: "Ōtāhuhu",
        addressCity: "Auckland",
        addressPostcode: "1062",
        // 提交令牌（#1433）与发布名义（#1434）进了 PUBLISH_FIELDS：这份表单
        // 没带它们，取默认的空串。地址候选 id（#1833）这份表单没带，同样是
        // 空串。
        submissionToken: "",
        onBehalfOf: "",
        addressLookupId: "",
      });
      // 按这张单实际算候选（#1612）：默认种子没有 Favorite、repo 里没有
      // Worker，两段都没有候选——确认步骤显示「发布后立即公开」。
      expect(result.data.publicPhaseCandidates).toEqual({
        favorite: false,
        priority: false,
      });
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
    },
  );

  it("intent=review：owner 的 Favorite 可见时下发 favorite: true，priority 仍 false（#1612）", async () => {
    const { route, cookie } = await loginRequester();
    // 表单是 plumbing / Ōtāhuhu（Auckland）：给 owner 造一个 Favorite——
    // 常驻 Mount Eden、做 plumbing 的 Worker（Category 与 Service Area 都
    // 通过，Favorite 段有候选）。这张表单（plumbing）预置 plumber，
    // Favorite 候选也要求持有效 Credential（#2167），给他一条有效的。
    // 他没有任何完成记录，Priority 段仍没有候选（senior 要 50 单）。
    await state.repo!.saveWorkerProfile({
      userId: "w-fav",
      homeSuburb: "Mount Eden",
      homeCity: "Auckland",
      radiusKm: 15,
      categoryIds: ["plumbing"],
      equipment: [],
    });
    await state.repo!.setRequesterMark("requester-1", "w-fav", "favorite");
    await state.repo!.createWorkerCredential({
      id: "wc-1612-fav-plumber",
      workerId: "w-fav",
      typeId: "plumber",
      licenceNumber: "L-wc-1612-fav-plumber",
      photoRef: "photo-wc-1612-fav-plumber",
      status: "verified",
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      reviewedBy: "operator-1",
      reviewedAt: new Date("2027-01-01T00:00:00.000Z"),
      submittedAt: new Date("2027-01-01T00:00:00.000Z"),
    });

    const result = (await route.action(
      actionArgs(reviewForm("review"), { Cookie: cookie }),
    )) as unknown as {
      data: { publicPhaseCandidates: { favorite: boolean; priority: boolean } };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(200);
    expect(result.data.publicPhaseCandidates).toEqual({
      favorite: true,
      priority: false,
    });
    // 确认步骤不动库：候选判断只读，不建单、不扣款。
    expect(await state.repo!.listJobs()).toEqual([]);
  });

  it("intent=review：选了本人可发布的 Organization 时按 Organization 的 Favorite 估算；别人的 Organization 403（#1434，#1128 后续，#3755 前移授权校验）", async () => {
    const { route, cookie } = await loginRequester();
    // 同一个 Favorite Worker（plumbing、常驻 Mount Eden，能看到这张单，
    // 持有效 plumber——Favorite 候选要求 Credential，#2167）只被
    // Organization 标为 Favorite，个人名下没有。
    await state.repo!.saveWorkerProfile({
      userId: "w-fav",
      homeSuburb: "Mount Eden",
      homeCity: "Auckland",
      radiusKm: 15,
      categoryIds: ["plumbing"],
      equipment: [],
    });
    await state.repo!.createWorkerCredential({
      id: "wc-1434-fav-plumber",
      workerId: "w-fav",
      typeId: "plumber",
      licenceNumber: "L-wc-1434-fav-plumber",
      photoRef: "photo-wc-1434-fav-plumber",
      status: "verified",
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      reviewedBy: "operator-1",
      reviewedAt: new Date("2027-01-01T00:00:00.000Z"),
      submittedAt: new Date("2027-01-01T00:00:00.000Z"),
    });
    const mine = await state.repo!.createOrganizationWithAdmin(
      {
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00Z"),
      },
      "requester-1",
    );
    await state.repo!.setRequesterMark(mine.id, "w-fav", "favorite");
    // 别人的 Organization（requester-1 不是成员）同样标了这位 Favorite。
    await state.repo!.createUser({
      id: "requester-9",
      phone: "+64210000009",
      role: "requester",
    });
    const others = await state.repo!.createOrganizationWithAdmin(
      {
        name: "Other Builders Ltd",
        nzbn: "9429041234567",
        createdAt: new Date("2026-01-05T08:00:00Z"),
      },
      "requester-9",
    );
    await state.repo!.setRequesterMark(others.id, "w-fav", "favorite");

    async function candidatesFor(onBehalfOf: string | undefined) {
      const result = (await route.action(
        actionArgs(
          reviewForm(
            "review",
            onBehalfOf === undefined
              ? {}
              : { onBehalfOf, submissionToken: randomUUID() },
          ),
          { Cookie: cookie },
        ),
      )) as unknown as {
        data: {
          publicPhaseCandidates: { favorite: boolean; priority: boolean };
        };
        init: ResponseInit;
      };
      expect(result.init.status).toBe(200);
      return result.data.publicPhaseCandidates;
    }

    // 个人名义：个人名下没有 Favorite。
    expect(await candidatesFor(undefined)).toEqual({
      favorite: false,
      priority: false,
    });
    // 本人是管理员的 Organization：按它的 Favorite 估算。
    expect(await candidatesFor(mine.id)).toEqual({
      favorite: true,
      priority: false,
    });
    // 别人的 Organization：进确认步骤就 403（#3755 前移授权校验），
    // 不退回本人名义，也不探它的候选数据。
    const othersResult = (await route.action(
      actionArgs(
        reviewForm("review", {
          onBehalfOf: others.id,
          submissionToken: randomUUID(),
        }),
        { Cookie: cookie },
      ),
    )) as unknown as {
      data: { orgError: string };
      init: ResponseInit;
    };
    expect(othersResult.init.status).toBe(403);
    expect(othersResult.data.orgError).toBe("forbidden");
    expect(othersResult.data).not.toHaveProperty("review");
    expect(othersResult.data).not.toHaveProperty("publicPhaseCandidates");
    expect(await state.repo!.listJobs()).toEqual([]);
  });

  it("intent=review：Priority 候选口径同发布，要持有 Category 预置的 Credential（#2171 代理验收补充）", async () => {
    const { route, cookie } = await loginRequester();
    // 表单是 plumbing（Category 预置 plumber）/ Ōtāhuhu。senior / certified
    // 只看「有没有有效 Credential」：持 electrician 就判到 certified、对这张
    // 单可见，但缺 plumber 抢不了，发布时 Priority Window 会被跳过——确认
    // 步骤的估算要和发布一致。
    await state.repo!.saveTierRules(
      DEFAULT_TIER_RULES.map((rule) => ({
        ...rule,
        minCompletedJobs: 0,
        minAverageRating: null,
        requiresCredential: rule.tier === "senior" || rule.tier === "certified",
      })),
    );
    await state.repo!.saveWorkerProfile({
      userId: "w-cert",
      homeSuburb: "Mount Eden",
      homeCity: "Auckland",
      radiusKm: 15,
      categoryIds: ["plumbing"],
      equipment: [],
    });
    const grant = (id: string, typeId: string) =>
      state.repo!.createWorkerCredential({
        id,
        workerId: "w-cert",
        typeId,
        licenceNumber: `L-${id}`,
        photoRef: `photo-${id}`,
        status: "verified",
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
        reviewedBy: "operator-1",
        reviewedAt: new Date("2027-01-01T00:00:00.000Z"),
        submittedAt: new Date("2027-01-01T00:00:00.000Z"),
      });
    async function priorityCandidate() {
      const result = (await route.action(
        actionArgs(reviewForm("review"), { Cookie: cookie }),
      )) as unknown as {
        data: {
          publicPhaseCandidates: { favorite: boolean; priority: boolean };
        };
        init: ResponseInit;
      };
      expect(result.init.status).toBe(200);
      return result.data.publicPhaseCandidates.priority;
    }

    await grant("wc-2171-a", "electrician");
    expect(await priorityCandidate()).toBe(false);

    // 对照：补上有效 plumber，同一个人就算 Priority 候选。
    await grant("wc-2171-b", "plumber");
    expect(await priorityCandidate()).toBe(true);
  });

  it("intent=review：Favorite 候选也要求持有 Category 预置的 Credential，缺时下发 favorite: false（#2167）", async () => {
    const { route, cookie } = await loginRequester();
    // 表单是 plumbing（Category 预置 plumber）/ Ōtāhuhu：给 owner 造一个
    // Favorite——可见的 plumbing Worker，先不给他任何 Credential。缺有效
    // Credential 时不算 Favorite 候选，与发布口径一致（#2167）。
    await state.repo!.saveWorkerProfile({
      userId: "w-fav",
      homeSuburb: "Mount Eden",
      homeCity: "Auckland",
      radiusKm: 15,
      categoryIds: ["plumbing"],
      equipment: [],
    });
    await state.repo!.setRequesterMark("requester-1", "w-fav", "favorite");

    async function favoriteFlag() {
      const result = (await route.action(
        actionArgs(reviewForm("review"), { Cookie: cookie }),
      )) as unknown as {
        data: {
          publicPhaseCandidates: { favorite: boolean; priority: boolean };
        };
        init: ResponseInit;
      };
      expect(result.init.status).toBe(200);
      return result.data.publicPhaseCandidates.favorite;
    }

    expect(await favoriteFlag()).toBe(false);

    // 对照：补上有效（verified 且未过期）plumber，同一个人就算 Favorite 候选。
    await state.repo!.createWorkerCredential({
      id: "wc-2167-fav-plumber",
      workerId: "w-fav",
      typeId: "plumber",
      licenceNumber: "L-wc-2167-fav-plumber",
      photoRef: "photo-wc-2167-fav-plumber",
      status: "verified",
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      reviewedBy: "operator-1",
      reviewedAt: new Date("2027-01-01T00:00:00.000Z"),
      submittedAt: new Date("2027-01-01T00:00:00.000Z"),
    });
    expect(await favoriteFlag()).toBe(true);
    // 确认步骤不动库：候选判断只读，不建单、不扣款。
    expect(await state.repo!.listJobs()).toEqual([]);
  });

  // #2217：确认步骤的候选口径与发布一致，排除生效中 Ban 的 Worker
  // （#2215、#2216；到期 ≤ now 算已到期）。action 用真实当前时刻判，
  // Ban 时刻按 Date.now() 前后错开。被 Ban 的必须是真实 worker 用户
  // （listWorkersWithBan 只列 role='worker' 的 users，banWorker 对不存在
  // 的用户抛错）；表单是 plumbing（Category 预置 plumber）/ Ōtāhuhu，
  // 候选都给一条有效 plumber，免得被 Credential 条件挡掉测不出 Ban。
  // 夹具断言 banWorker / unbanWorker 返回 true：撞状态时返回 false，
  // 不断言会静默测成没 Ban 的情形。
  describe("intent=review：唯一候选被 Ban 时与发布口径一致（#2217）", () => {
    const HOUR_MS = 3_600_000;
    const banStateCases = [
      {
        label: "被 Ban 且无到期日",
        ban: () => ({ at: new Date(Date.now() - HOUR_MS), expiresAt: null }),
        unbanAt: undefined as (() => Date) | undefined,
        candidate: false,
      },
      {
        label: "被 Ban 且到期日在未来",
        ban: () => ({
          at: new Date(Date.now() - HOUR_MS),
          expiresAt: new Date(Date.now() + HOUR_MS),
        }),
        unbanAt: undefined as (() => Date) | undefined,
        candidate: false,
      },
      {
        label: "被 Ban 但已到期",
        ban: () => ({
          at: new Date(Date.now() - 2 * HOUR_MS),
          expiresAt: new Date(Date.now() - HOUR_MS),
        }),
        unbanAt: undefined as (() => Date) | undefined,
        candidate: true,
      },
      {
        label: "被 Ban 后已解除",
        ban: () => ({
          at: new Date(Date.now() - 2 * HOUR_MS),
          expiresAt: null,
        }),
        unbanAt: (() => new Date(Date.now() - HOUR_MS)) as
          | (() => Date)
          | undefined,
        candidate: true,
      },
    ];

    /** 建一个对这张单可见、持有效 plumber 的真实 worker 用户。 */
    async function createVisibleWorker(): Promise<string> {
      const worker = await state.repo!.createUser({
        phone: "+64219622171",
        role: "worker",
      });
      await state.repo!.saveWorkerProfile({
        userId: worker.id,
        homeSuburb: "Mount Eden",
        homeCity: "Auckland",
        radiusKm: 15,
        categoryIds: ["plumbing"],
        equipment: [],
      });
      await state.repo!.createWorkerCredential({
        id: "wc-2217-plumber",
        workerId: worker.id,
        typeId: "plumber",
        licenceNumber: "L-wc-2217-plumber",
        photoRef: "photo-wc-2217-plumber",
        status: "verified",
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
        reviewedBy: "operator-1",
        reviewedAt: new Date("2027-01-01T00:00:00.000Z"),
        submittedAt: new Date("2027-01-01T00:00:00.000Z"),
      });
      return worker.id;
    }

    async function seedBanState(
      workerId: string,
      ban: { at: Date; expiresAt: Date | null },
      unbanAt: Date | undefined,
    ): Promise<void> {
      expect(
        await state.repo!.banWorker({
          workerId,
          operatorId: "operator-1",
          reason: "Repeated no-shows after acceptance",
          expiresAt: ban.expiresAt,
          at: ban.at,
        }),
      ).toBe(true);
      if (unbanAt !== undefined) {
        expect(
          await state.repo!.unbanWorker({
            workerId,
            operatorId: "operator-1",
            reason: "Appeal upheld",
            at: unbanAt,
          }),
        ).toBe(true);
      }
    }

    async function reviewCandidates(
      cookie: string,
      route: Awaited<ReturnType<typeof loadRoutes>>["route"],
    ) {
      const result = (await route.action(
        actionArgs(reviewForm("review"), { Cookie: cookie }),
      )) as unknown as {
        data: {
          publicPhaseCandidates: { favorite: boolean; priority: boolean };
        };
        init: ResponseInit;
      };
      expect(result.init.status).toBe(200);
      return result.data.publicPhaseCandidates;
    }

    it.each(banStateCases)(
      "owner 唯一的 Favorite $label：favorite 下发 $candidate",
      async ({ ban, unbanAt, candidate }) => {
        const { route, cookie } = await loginRequester();
        const workerId = await createVisibleWorker();
        await state.repo!.setRequesterMark("requester-1", workerId, "favorite");
        await seedBanState(workerId, ban(), unbanAt?.());

        // 他没有完成记录（默认规则判不到 senior），Priority 恒为 false。
        expect(await reviewCandidates(cookie, route)).toEqual({
          favorite: candidate,
          priority: false,
        });
        // 确认步骤不动库：不建单、不扣款。
        expect(await state.repo!.listJobs()).toEqual([]);
      },
    );

    it.each(banStateCases)(
      "唯一的 senior 候选 $label：priority 下发 $candidate",
      async ({ ban, unbanAt, candidate }) => {
        const { route, cookie } = await loginRequester();
        // 规则同 #2171 用例：零单起步、持有效 Credential 就判到 senior。
        await state.repo!.saveTierRules(
          DEFAULT_TIER_RULES.map((rule) => ({
            ...rule,
            minCompletedJobs: 0,
            minAverageRating: null,
            requiresCredential:
              rule.tier === "senior" || rule.tier === "certified",
          })),
        );
        const workerId = await createVisibleWorker();
        await seedBanState(workerId, ban(), unbanAt?.());

        // 没有 Favorite 标记，favorite 恒为 false。
        expect(await reviewCandidates(cookie, route)).toEqual({
          favorite: false,
          priority: candidate,
        });
        expect(await state.repo!.listJobs()).toEqual([]);
      },
    );

    // 两个判定共用一次批量读取：分别调两个包装会各读一批，两个计数都
    // 变成 2。Favorite 与 Priority 都有候选，两段判定都真的跑到。
    it("一次 review 请求里 listWorkerTierInputs 与 listWorkersWithBan 各只调 1 次", async () => {
      const { route, cookie } = await loginRequester();
      await state.repo!.saveTierRules(
        DEFAULT_TIER_RULES.map((rule) => ({
          ...rule,
          minCompletedJobs: 0,
          minAverageRating: null,
          requiresCredential:
            rule.tier === "senior" || rule.tier === "certified",
        })),
      );
      const workerId = await createVisibleWorker();
      await state.repo!.setRequesterMark("requester-1", workerId, "favorite");
      const tierInputs = vi.spyOn(state.repo!, "listWorkerTierInputs");
      const withBan = vi.spyOn(state.repo!, "listWorkersWithBan");
      try {
        expect(await reviewCandidates(cookie, route)).toEqual({
          favorite: true,
          priority: true,
        });
        expect(tierInputs).toHaveBeenCalledTimes(1);
        expect(withBan).toHaveBeenCalledTimes(1);
      } finally {
        tierInputs.mockRestore();
        withBan.mockRestore();
      }
    });
  });

  it("intent=review：候选查库出错不挡确认步骤，照常 200、不下发候选标志（页面退回上限估计，#1612）", async () => {
    const { route, cookie } = await loginRequester();
    const listMarks = vi
      .spyOn(state.repo!, "listRequesterMarks")
      .mockRejectedValue(new Error("db down"));
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      const result = (await route.action(
        actionArgs(reviewForm("review"), { Cookie: cookie }),
      )) as unknown as {
        data: Record<string, unknown>;
        init: ResponseInit;
      };

      expect(result.init.status).toBe(200);
      expect("review" in result.data).toBe(true);
      expect("publicPhaseCandidates" in result.data).toBe(false);
      expect(consoleError).toHaveBeenCalledWith(
        "public phase candidates for review: Error",
      );
    } finally {
      listMarks.mockRestore();
      consoleError.mockRestore();
    }
  });

  it("intent=edit（返回修改价格）：不下发候选标志（#1612，候选只在确认步骤算）", async () => {
    const { route, cookie } = await loginRequester();
    await state.repo!.saveWorkerProfile({
      userId: "w-fav",
      homeSuburb: "Mount Eden",
      homeCity: "Auckland",
      radiusKm: 15,
      categoryIds: ["plumbing"],
      equipment: [],
    });
    await state.repo!.setRequesterMark("requester-1", "w-fav", "favorite");

    const result = (await route.action(
      actionArgs(reviewForm("edit"), { Cookie: cookie }),
    )) as unknown as {
      data: Record<string, unknown>;
      init: ResponseInit;
    };

    expect(result.init.status).toBe(200);
    expect("publicPhaseCandidates" in result.data).toBe(false);
  });

  it("intent=review：表单校验失败照常 400 errors + values，不进确认步骤", async () => {
    const { route, cookie } = await loginRequester();
    const form = reviewForm("review", { price: "abc" });

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as unknown as {
      data: { errors: { price: string }; values: { price: string } };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.price).toBe("invalidPrice");
    expect(result.data.values.price).toBe("abc");
  });

  it("intent=edit（返回修改价格）：返回 { edit }（200）带回原值，不扣款、不建单", async () => {
    const { route, cookie } = await loginRequester();

    const result = (await route.action(
      actionArgs(reviewForm("edit"), { Cookie: cookie }),
    )) as unknown as {
      data: { edit: Record<string, string> };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(200);
    expect(result.data.edit).toEqual({
      title: "Garden tidy-up",
      description: "Mow the lawn.",
      price: "150",
      date: "2027-01-15",
      start: "09:00",
      end: "11:00",
      categoryId: "plumbing",
      addressStreet: "1 Main St",
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
      addressPostcode: "1062",
      // 提交令牌（#1433）与发布名义（#1434）进了 PUBLISH_FIELDS：这份表单
      // 没带它们，取默认的空串。地址候选 id（#1833）这份表单没带，同样是
      // 空串。
      submissionToken: "",
      onBehalfOf: "",
      addressLookupId: "",
    });
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  it("intent=review + 收款不可用（生产没配 Stripe 密钥）：确认步骤照常返回（review 不扣款不走支付），publish 仍 503", async () => {
    const { route, cookie } = await loginRequester();
    state.production = true;
    state.collectionAvailable = false;

    const review = (await route.action(
      actionArgs(reviewForm("review"), { Cookie: cookie }),
    )) as unknown as { data: { review: unknown }; init: ResponseInit };
    expect(review.init.status).toBe(200);

    const publish = (await route.action(
      actionArgs(validForm(), { Cookie: cookie }),
    )) as unknown as { data: { paymentsUnavailable: boolean }; init: ResponseInit };
    expect(publish.init.status).toBe(503);
    expect(publish.data.paymentsUnavailable).toBe(true);
    // 全程无副作用。
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  it("价格低于 Price Guide 下限：服务端不拒绝，照常扣款发布（验收标准 3）", async () => {
    const { route, cookie } = await loginRequester();
    // 扣款金额断言是「价格 + Service Fee」两相加口径（#2959 前写的）：
    // 把支付手续费压成 0，保持原断言。
    await useZeroPaymentFee(state.repo!);
    // 给 plumbing 设 NZ$200–400 的区间，价格 150 低于下限。
    const plumbing = (await state.repo!.getCategory("plumbing"))!;
    await state.repo!.saveCategory({
      ...plumbing,
      priceGuide: { min: 20_000, max: 40_000 },
    });
    const form = validForm();
    form.set("price", "150");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.price).toBe(15_000);
    expect(state.gateway!.paymentIntents).toMatchObject([
      { jobId: job!.id, amount: 15_750 },
    ]);
  });
});

// #382：地址四字段。表单层的逐类恶意输入断言在
// app/requester/publish-form.test.ts；这里测 action 的契约：非法地址
// 400 落到对应字段并回显（不扣款、不建单、不记账）、成功发布的 Job 存
// trim 后的地址、确认步骤按 suburb 中心点查表下发 outOfArea。
describe("/requester/jobs/new action：地址四字段（#382）", () => {
  async function loginRequester() {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { route, cookie };
  }

  it("发布成功：Job 的四个地址字段是 trim 后的输入", async () => {
    const { route, cookie } = await loginRequester();
    const form = validForm();
    form.set("addressStreet", "  1 Main St  ");
    form.set("addressSuburb", "Ōtāhuhu");
    form.set("addressCity", "  Auckland  ");
    form.set("addressPostcode", "1062");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.addressStreet).toBe("1 Main St");
    expect(job?.addressSuburb).toBe("Ōtāhuhu");
    expect(job?.addressCity).toBe("Auckland");
    expect(job?.addressPostcode).toBe("1062");
  });

  it.each([
    { label: "street 为空串", field: "addressStreet", value: "", code: "required" },
    {
      label: "street 201 字符（超上限 1）",
      field: "addressStreet",
      value: "a".repeat(201),
      code: "tooLong",
    },
    {
      label: "street 含 NUL",
      field: "addressStreet",
      value: "1 Main\u0000St",
      code: "invalidCharacters",
    },
    { label: "suburb 为空串", field: "addressSuburb", value: "", code: "required" },
    { label: "city 为空串", field: "addressCity", value: "", code: "required" },
    {
      label: "postcode 为空串",
      field: "addressPostcode",
      value: "",
      code: "required",
    },
    {
      label: "postcode 12a4（非 4 位数字）",
      field: "addressPostcode",
      value: "12a4",
      code: "invalidPostcode",
    },
    {
      label: "postcode 全角数字 １０６２",
      field: "addressPostcode",
      value: "１０６２",
      code: "invalidPostcode",
    },
    {
      label: "street 是 File（非字符串字段值）",
      field: "addressStreet",
      value: new File(["x"], "oops.txt"),
      code: "required",
    },
  ])(
    "$label：400 errors.$field = $code、输入回填到对应字段，不扣款、不建单、不记账",
    async ({ field, value, code }) => {
      const { route, cookie } = await loginRequester();
      const form = validForm();
      form.set(field, value);

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as unknown as {
        data: {
          errors: Record<string, string>;
          values: Record<string, string>;
        };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data.errors).toEqual({ [field]: code });
      // 回显：非字符串（File）统一按空串（readPublishFormValues）。
      expect(result.data.values[field]).toBe(
        value instanceof File ? "" : value,
      );
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
    },
  );

  // 验收标准 3：确认步骤按 suburb 中心点查表（lookupSuburb 的归一化去
  // 长音 / 大小写是它自己的事，app/core/nz-suburbs.test.ts）下发
  // outOfArea；查不到只提示、不拦发布（#382 的决定，ADR 0009）。
  it.each([
    {
      label: "查得到（Ōtāhuhu / Auckland）",
      suburb: "Ōtāhuhu",
      city: "Auckland",
      outOfArea: false,
    },
    {
      label: "去长音后查得到（Otahuhu / Auckland）",
      suburb: "Otahuhu",
      city: "Auckland",
      outOfArea: false,
    },
    {
      label: "查不到（Nowhere / Auckland）",
      suburb: "Nowhere",
      city: "Auckland",
      outOfArea: true,
    },
  ])(
    "intent=review suburb $label：确认步骤返回 outOfArea: $outOfArea，不扣款、不建单、不记账",
    async ({ suburb, city, outOfArea }) => {
      const { route, cookie } = await loginRequester();
      const form = validForm();
      form.delete("intent");
      form.set("intent", "review");
      form.set("addressSuburb", suburb);
      form.set("addressCity", city);

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as unknown as {
        data: { review: Record<string, string>; outOfArea: boolean };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(200);
      expect(result.data.outOfArea).toBe(outOfArea);
      expect(result.data.review.addressSuburb).toBe(suburb);
      expect(result.data.review.addressCity).toBe(city);
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
    },
  );

  // 验收标准 2（#171）：地址校验失败的报错文案不含输入的地址内容；发布
  // 两条路径（成功、地址校验失败）都不向 console 输出地址（#40 决定 3）。
  // 「去掉检查就变红」：action 里加一句 console.log(address) 会让这里变红。
  // data.values 是表单回填用的，本来就带地址（正常），不在此断言。
  describe("地址不写进 console", () => {
    function spyConsole() {
      return (["log", "error", "warn", "info"] as const).map((method) =>
        vi.spyOn(console, method).mockImplementation(() => {}),
      );
    }

    function expectNoSecrets(actual: string, secrets: string[]) {
      for (const secret of secrets) {
        expect(actual).not.toContain(secret);
      }
    }

    it("发布成功：console.log/error/warn/info 的全部调用参数不含地址", async () => {
      const { route, cookie } = await loginRequester();
      const form = validForm();
      form.set("addressStreet", "77 Sentinel Rd");
      form.set("addressSuburb", "Ōtāhuhu");
      form.set("addressCity", "Sentinelton");
      form.set("addressPostcode", "1062");
      // 坐标回查成功（#1833）：详情与提交一致、带坐标——回查到的坐标与
      // 地址一样不进 console（secrets 加两组 lat / lng 字符串）。
      state.lookup = new FakeAddressLookup(
        [],
        {
          "pxid-sentinel": {
            street: "77 Sentinel Rd",
            suburb: "Ōtāhuhu",
            city: "Sentinelton",
            postcode: "1062",
            coordinates: { lat: -36.8123, lng: 174.7456 },
          },
        },
      );
      form.set("addressLookupId", "pxid-sentinel");
      const secrets = [
        "77 Sentinel Rd",
        "Ōtāhuhu",
        "Sentinelton",
        "1062",
        "-36.8123",
        "174.7456",
      ];
      const spies = spyConsole();

      try {
        const response = (await route.action(
          actionArgs(form, { Cookie: cookie }),
        )) as Response;

        expect(response.status).toBe(302);
        // 先断言坐标确实存进了 Job（否则「不进 console」是空过：回查
        // 根本没成功）。
        const jobId = (response.headers.get("Location") ?? "")
          .split("/")
          .pop()!;
        expect(await state.repo!.getJob(jobId)).toMatchObject({
          addressLat: -36.8123,
          addressLng: 174.7456,
        });
        for (const spy of spies) {
          expectNoSecrets(JSON.stringify(spy.mock.calls), secrets);
        }
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    });

    it("地址校验失败：errors 只含错误码不带地址内容，console 调用参数不含地址", async () => {
      const { route, cookie } = await loginRequester();
      const form = validForm();
      form.set("addressStreet", "77 Sentinel Rd");
      form.set("addressSuburb", "Ōtāhuhu");
      form.set("addressCity", "Sentinelton");
      form.set("addressPostcode", "12a4");
      const secrets = ["77 Sentinel Rd", "Ōtāhuhu", "Sentinelton", "12a4"];
      const spies = spyConsole();

      try {
        const result = (await route.action(
          actionArgs(form, { Cookie: cookie }),
        )) as unknown as {
          data: { errors: Record<string, string> };
          init: ResponseInit;
        };

        expect(result.init.status).toBe(400);
        expect(result.data.errors.addressPostcode).toBe("invalidPostcode");
        for (const value of Object.values(result.data.errors)) {
          expectNoSecrets(value, secrets);
        }
        for (const spy of spies) {
          expectNoSecrets(JSON.stringify(spy.mock.calls), secrets);
        }
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    });

    // #1833：送货类取货、送达两组坐标（AC「两组的 lat、lng 字符串」）。
    it("送货类回查成功：两组坐标的 lat / lng 字符串都不进 console", async () => {
      const { route, cookie } = await loginRequester();
      const form = validForm();
      form.set("categoryId", "delivery");
      form.set("dropoffStreet", "128 Ponsonby Road");
      form.set("dropoffSuburb", "Ponsonby");
      form.set("dropoffCity", "Auckland");
      form.set("dropoffPostcode", "1011");
      form.set("pickupReference", "PM-48213");
      form.set("cargoSize", "2 boxes");
      form.set("cargoWeightKg", "20");
      form.set("addressLookupId", "pxid-pickup");
      form.set("dropoffLookupId", "pxid-dropoff");
      state.lookup = new FakeAddressLookup(
        [],
        {
          "pxid-pickup": {
            street: "1 Main St",
            suburb: "Ōtāhuhu",
            city: "Auckland",
            postcode: "1062",
            coordinates: { lat: -36.8985, lng: 174.8865 },
          },
          "pxid-dropoff": {
            street: "128 Ponsonby Road",
            suburb: "Ponsonby",
            city: "Auckland",
            postcode: "1011",
            coordinates: { lat: -36.8511, lng: 174.7423 },
          },
        },
      );
      const secrets = [
        "-36.8985",
        "174.8865",
        "-36.8511",
        "174.7423",
        "1 Main St",
        "128 Ponsonby Road",
      ];
      const spies = spyConsole();

      try {
        const response = (await route.action(
          actionArgs(form, { Cookie: cookie }),
        )) as Response;

        expect(response.status).toBe(302);
        // 先断言两组坐标都存进了 Job（空过防护）。
        const jobId = (response.headers.get("Location") ?? "")
          .split("/")
          .pop()!;
        expect(await state.repo!.getJob(jobId)).toMatchObject({
          addressLat: -36.8985,
          addressLng: 174.8865,
          dropoffLat: -36.8511,
          dropoffLng: 174.7423,
        });
        for (const spy of spies) {
          expectNoSecrets(JSON.stringify(spy.mock.calls), secrets);
        }
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    });

    // 回查抛错（AC：回查抛错路径也断言）：Job 照常发布、没坐标，
    // console 里同样没有地址与坐标数字。
    it("回查抛错：console 调用参数不含地址与坐标数字", async () => {
      const { route, cookie } = await loginRequester();
      const form = validForm();
      form.set("addressLookupId", "pxid-pickup");
      state.lookup = new ThrowingAddressLookup();
      const secrets = ["1 Main St", "-36.8985", "174.8865"];
      const spies = spyConsole();

      try {
        const response = (await route.action(
          actionArgs(form, { Cookie: cookie }),
        )) as Response;

        expect(response.status).toBe(302);
        const jobId = (response.headers.get("Location") ?? "")
          .split("/")
          .pop()!;
        const job = await state.repo!.getJob(jobId);
        expect(job?.addressLat).toBeUndefined();
        expect(job?.addressLng).toBeUndefined();
        for (const spy of spies) {
          expectNoSecrets(JSON.stringify(spy.mock.calls), secrets);
        }
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    });
  });
});

// #1833：发布时按 AddressFinder 地址 id 回查坐标（ADR 0017）。回查成功
// 才存坐标；取货、送达两个地址各自判断；回查失败 / 恶意 id 照常发布
// （ADR 0011：补全是增强）；浏览器提交的坐标字段一律忽略。
describe("/requester/jobs/new action：发布坐标回查（#1833）", () => {
  async function loginRequester() {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { route, cookie };
  }

  /** 与 validForm 地址一致的详情 + 送达地址详情（表单里是回填的规范名）。
   *  id 可换（#1899 用带 $ 的 pxid 验证放行），默认原值。 */
  function lookupWithBoth(
    pickupId = "pxid-pickup",
    dropoffId = "pxid-dropoff",
  ): FakeAddressLookup {
    return new FakeAddressLookup(
      [],
      {
        [pickupId]: {
          street: "1 Main St",
          suburb: "Ōtāhuhu",
          city: "Auckland",
          postcode: "1062",
          coordinates: { lat: -36.8985, lng: 174.8865 },
        },
        [dropoffId]: {
          street: "128 Ponsonby Road",
          suburb: "Ponsonby",
          city: "Auckland",
          postcode: "1011",
          coordinates: { lat: -36.8511, lng: 174.7423 },
        },
      },
    );
  }

  /** delivery 类的合法表单（值抄送货字段 describe 的 deliveryForm）。 */
  function deliveryForm(): FormData {
    const form = validForm();
    form.set("categoryId", "delivery");
    form.set("dropoffStreet", "128 Ponsonby Road");
    form.set("dropoffSuburb", "Ponsonby");
    form.set("dropoffCity", "Auckland");
    form.set("dropoffPostcode", "1011");
    form.set("pickupReference", "PM-48213");
    form.set("cargoSize", "2 boxes");
    form.set("cargoWeightKg", "20");
    return form;
  }

  it("取货地址回查一致：Job 存 addressLat/addressLng，302 到详情页", async () => {
    const { route, cookie } = await loginRequester();
    state.lookup = lookupWithBoth();
    const form = validForm();
    form.set("addressLookupId", "pxid-pickup");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.addressLat).toBe(-36.8985);
    expect(job?.addressLng).toBe(174.8865);
    // 非送货类没有送达坐标。
    expect(job?.dropoffLat).toBeUndefined();
    expect(job?.dropoffLng).toBeUndefined();
    expect(state.lookup.detailsIds).toEqual(["pxid-pickup"]);
  });

  it("送货类两个地址各自判断：取货一致、送达手改，只存取货那组", async () => {
    const { route, cookie } = await loginRequester();
    state.lookup = lookupWithBoth();
    const form = deliveryForm();
    form.set("addressLookupId", "pxid-pickup");
    form.set("dropoffLookupId", "pxid-dropoff");
    // 选中候选后手改了送达街道：送达这组不回查一致、不存坐标。
    form.set("dropoffStreet", "9 Ponsonby Road");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.addressLat).toBe(-36.8985);
    expect(job?.addressLng).toBe(174.8865);
    expect(job?.dropoffLat).toBeUndefined();
    expect(job?.dropoffLng).toBeUndefined();
    // 两个 id 各自回查了一次（送达是比对不一致，不是没调）。
    expect(state.lookup.detailsIds).toEqual(["pxid-pickup", "pxid-dropoff"]);
  });

  it("取货候选 id 带 $（#1899）：回查走到 details，Job 存 addressLat/addressLng，302 到详情页", async () => {
    const id = "2-.1.6.m.V$H";
    const { route, cookie } = await loginRequester();
    state.lookup = lookupWithBoth(id);
    const form = validForm();
    form.set("addressLookupId", id);

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.addressLat).toBe(-36.8985);
    expect(job?.addressLng).toBe(174.8865);
    expect(state.lookup.detailsIds).toEqual([id]);
  });

  it("送达候选 id 带 $（#1899）：送货类按 dropoffLookupId 回查，Job 存 dropoffLat/dropoffLng", async () => {
    const dropoffId = "2-.1.6.m.V$d";
    const { route, cookie } = await loginRequester();
    state.lookup = lookupWithBoth("pxid-pickup", dropoffId);
    const form = deliveryForm();
    form.set("addressLookupId", "pxid-pickup");
    form.set("dropoffLookupId", dropoffId);

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.dropoffLat).toBe(-36.8511);
    expect(job?.dropoffLng).toBe(174.7423);
    expect(state.lookup.detailsIds).toEqual(["pxid-pickup", dropoffId]);
  });

  it("回查失败（上游不可用）：Job 不带坐标，仍然 302 发布成功", async () => {
    const { route, cookie } = await loginRequester();
    const lookup = new FakeAddressLookup();
    lookup.setUnavailable();
    state.lookup = lookup;
    const form = validForm();
    form.set("addressLookupId", "pxid-pickup");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.addressStreet).toBe("1 Main St");
    expect(job?.addressLat).toBeUndefined();
    expect(job?.addressLng).toBeUndefined();
    expect(lookup.detailsIds).toEqual(["pxid-pickup"]);
  });

  it("表单提交 addressLat / dropoffLng 等坐标字段：被忽略，不存坐标（ADR 0017）", async () => {
    const { route, cookie } = await loginRequester();
    state.lookup = lookupWithBoth();
    const form = deliveryForm();
    form.set("addressLat", "-36.8985");
    form.set("addressLng", "174.8865");
    form.set("dropoffLat", "-36.8511");
    form.set("dropoffLng", "174.7423");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.addressLat).toBeUndefined();
    expect(job?.addressLng).toBeUndefined();
    expect(job?.dropoffLat).toBeUndefined();
    expect(job?.dropoffLng).toBeUndefined();
    // 没有候选 id 就不碰详情接口（也证明坐标不是回查来的）。
    expect(state.lookup.detailsIds).toEqual([]);
  });

  const MALICIOUS_LOOKUP_ID_TITLE =
    "→ 不调详情接口、不存坐标、照常发布（302）";

  /** 带非法候选 id 发布：坐标字段没有、详情没调、Job 照常建出来。 */
  async function expectMaliciousLookupIdIgnored(value: string) {
    const { route, cookie } = await loginRequester();
    state.lookup = lookupWithBoth();
    const form = validForm();
    form.set("addressLookupId", value);

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.addressLat).toBeUndefined();
    expect(job?.addressLng).toBeUndefined();
    expect(state.lookup.detailsIds).toEqual([]);
  }

  it.each(controlChars)(
    `addressLookupId 控制字符 $label ${MALICIOUS_LOOKUP_ID_TITLE}`,
    async ({ value }) => expectMaliciousLookupIdIgnored(value),
  );

  /** 可打印 ASCII 标点的 id（#1899 放宽后放行）：会调一次 details（替身
   *  没配这个 id → 不存坐标），Job 照常 302 建出来。 */
  async function expectPrintableAsciiLookupIdQueried(value: string) {
    const { route, cookie } = await loginRequester();
    state.lookup = lookupWithBoth();
    const form = validForm();
    form.set("addressLookupId", value);

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.addressLat).toBeUndefined();
    expect(job?.addressLng).toBeUndefined();
    expect(state.lookup.detailsIds).toEqual([value]);
  }

  // #1899 放宽：斜杠 / 协议 / @ 不再在入口拦下——会调一次 details，
  // 替身查不到、不存坐标，Job 照常发布。带 $ 的正例在上面。
  it.each(slashBackslash)(
    `addressLookupId 斜杠反斜杠 $label → 调一次 details、不存坐标、照常发布（302）`,
    async ({ value }) => expectPrintableAsciiLookupIdQueried(value),
  );

  it.each(protocolAndAt)(
    `addressLookupId 协议与 @ $label → 调一次 details、不存坐标、照常发布（302）`,
    async ({ value }) => expectPrintableAsciiLookupIdQueried(value),
  );

  it.each(nonAsciiLookalikes)(
    `addressLookupId 非 ASCII 近形 $label ${MALICIOUS_LOOKUP_ID_TITLE}`,
    async ({ value }) => expectMaliciousLookupIdIgnored(value),
  );

  it.each(emptyAndLong)(
    `addressLookupId 空串/空白/超长 $label ${MALICIOUS_LOOKUP_ID_TITLE}`,
    async ({ value }) => expectMaliciousLookupIdIgnored(value),
  );
});

// #383：requiredEquipment 多选。表单层的逐类恶意输入断言在
// app/requester/publish-form.test.ts；这里测 action 的契约：勾选的值
// 发布成功后写进 Job（Core 按固定顺序存）、一项都不勾时 Job 上没有这个
// 键、非法输入 400 落到 requiredEquipment（不扣款、不建单、不记账）、
// review / edit 带回勾选值。
describe("/requester/jobs/new action：requiredEquipment 多选（#383）", () => {
  async function loginRequester() {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { route, cookie };
  }

  it("发布成功：勾 ute 和 trailer，Job 的 requiredEquipment 是 [\"ute\",\"trailer\"]", async () => {
    const { route, cookie } = await loginRequester();
    const form = validForm();
    form.append("requiredEquipment", "ute");
    form.append("requiredEquipment", "trailer");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.requiredEquipment).toEqual(["ute", "trailer"]);
    expect(state.gateway!.paymentIntents).toMatchObject([
      { jobId: job!.id },
    ]);
  });

  it("一项都不勾：Job 上没有 requiredEquipment 这个键（验收标准 1）", async () => {
    const { route, cookie } = await loginRequester();

    const response = (await route.action(
      actionArgs(validForm(), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect("requiredEquipment" in job!).toBe(false);
  });

  it.each([
    { label: "未知值 helicopter", values: ["helicopter"] },
    { label: "重复值 ute,ute（Core 只去重，400 只在表单层）", values: ["ute", "ute"] },
  ])(
    "$label：400 errors.requiredEquipment = equipmentInvalid，不扣款、不建单、不记账（验收标准 2）",
    async ({ values }) => {
      const { route, cookie } = await loginRequester();
      const form = validForm();
      for (const value of values) {
        form.append("requiredEquipment", value);
      }

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as unknown as {
        data: {
          errors: Record<string, string>;
          values: Record<string, string>;
          requiredEquipment: string[];
        };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data.errors).toEqual({
        requiredEquipment: "equipmentInvalid",
      });
      // 勾选值带回（回填复选框用）。
      expect(result.data.requiredEquipment).toEqual(values);
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
    },
  );

  it("File（非字符串条目）：400 equipmentInvalid，不扣款、不建单、不记账", async () => {
    const { route, cookie } = await loginRequester();
    const form = validForm();
    form.append("requiredEquipment", new File(["x"], "oops.txt"));

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as unknown as {
      data: {
        errors: Record<string, string>;
        requiredEquipment: string[];
      };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors).toEqual({
      requiredEquipment: "equipmentInvalid",
    });
    // File 在回填通道里丢掉（复选不了任何框），得到空数组。
    expect(result.data.requiredEquipment).toEqual([]);
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  it.each([
    { label: "确认步骤（review）", intent: "review", key: "review" },
    { label: "返回修改（edit）", intent: "edit", key: "edit" },
  ])(
    "$label：带回勾选值（requiredEquipment 通道），不扣款、不建单",
    async ({ intent, key }) => {
      const { route, cookie } = await loginRequester();
      const form = validForm();
      form.delete("intent");
      form.set("intent", intent);
      form.append("requiredEquipment", "ute");
      form.append("requiredEquipment", "trailer");

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as unknown as {
        data: Record<string, unknown>;
        init: ResponseInit;
      };

      expect(result.init.status).toBe(200);
      expect(result.data.requiredEquipment).toEqual(["ute", "trailer"]);
      // review / edit 的 values 记录不含多选键（另走通道）。
      const values = result.data[key] as Record<string, unknown>;
      expect("requiredEquipment" in values).toBe(false);
      expect(await state.repo!.listJobs()).toEqual([]);
    },
  );

  it("提交顺序与固定顺序不同（van,car）：Job 按 EQUIPMENT_IDS 固定顺序存（Core 规范化）", async () => {
    const { route, cookie } = await loginRequester();
    const form = validForm();
    form.append("requiredEquipment", "van");
    form.append("requiredEquipment", "car");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.requiredEquipment).toEqual(["car", "van"]);
  });
});

// #500：requiredCredentials 多选接线。表单层只判「是字符串且不重复」
//（解析与逐类恶意输入断言在 app/requester/publish-form.test.ts）；这里
// 测 action 的契约：勾选的值传给 publishJob、经 Core 查库去重排序写进
// Job、一项都不勾时 Job 上没有这个键、未知 / 已停用的 id 与格式不合格
// 的字符串由 Core 拒成 400 credentialInvalid（不扣款、不建单、不记账、
// 勾选值原样回填）、review / edit 带回勾选值、确认发布后 Job 上有这个键。
describe("/requester/jobs/new action：requiredCredentials 多选（#500）", () => {
  async function loginRequester() {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { route, cookie };
  }

  it("发布成功：勾持牌电工和 Police Vetting，Job 的 requiredCredentials 是 [\"electrician\",\"police-vetting\"]（验收标准 1）", async () => {
    const { route, cookie } = await loginRequester();
    const form = validForm();
    // general-repair 不预置接单门槛（#717）：这里测的是勾选值接线，
    // Category 预设值的并进在 app/core/marketplace.test.ts 单独测。
    form.set("categoryId", "general-repair");
    form.append("requiredCredentials", "electrician");
    form.append("requiredCredentials", "police-vetting");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.requiredCredentials).toEqual(["electrician", "police-vetting"]);
    expect(state.gateway!.paymentIntents).toMatchObject([
      { jobId: job!.id },
    ]);
  });

  it("一项都不勾：Job 上没有 requiredCredentials 这个键（验收标准 1）", async () => {
    const { route, cookie } = await loginRequester();
    const form = validForm();
    // general-repair 不预置接单门槛（#717）：一项都不勾时才真的没有键。
    form.set("categoryId", "general-repair");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect("requiredCredentials" in job!).toBe(false);
  });

  it.each([
    { label: "未知 id helicopter", values: ["helicopter"] },
    {
      label: "格式不合格（控制字符，表单层放行、Core 拒）",
      values: ["elec\u0000trician"],
    },
    {
      label: "格式不合格（反斜杠）",
      values: ["electrician\\"],
    },
    {
      label: "格式不合格（全角斜杠近形字符）",
      values: ["electrician／"],
    },
    { label: "空串", values: [""] },
  ])(
    "$label：400 errors.requiredCredentials = credentialInvalid，不扣款、不建单、不记账、勾选值原样回填（验收标准 2）",
    async ({ values }) => {
      const { route, cookie } = await loginRequester();
      const form = validForm();
      for (const value of values) {
        form.append("requiredCredentials", value);
      }

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as unknown as {
        data: {
          errors: Record<string, string>;
          values: Record<string, string>;
          requiredCredentials: string[];
        };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data.errors).toEqual({
        requiredCredentials: "credentialInvalid",
      });
      // 勾选值带回（回填复选框用）。
      expect(result.data.requiredCredentials).toEqual(values);
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
    },
  );

  it("已停用的 id（gasfitter 被停用）：400 credentialInvalid，不扣款、不建单、不记账（验收标准 2）", async () => {
    const { route, cookie } = await loginRequester();
    const gasfitter = PRESET_CREDENTIAL_TYPES.find(
      (type) => type.id === "gasfitter",
    )!;
    await state.repo!.saveCredentialType({ ...gasfitter, active: false });
    const form = validForm();
    form.append("requiredCredentials", "gasfitter");

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as unknown as {
      data: {
        errors: Record<string, string>;
        requiredCredentials: string[];
      };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors).toEqual({
      requiredCredentials: "credentialInvalid",
    });
    expect(result.data.requiredCredentials).toEqual(["gasfitter"]);
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  it("File（非字符串条目）：400 credentialInvalid（表单层拒），不扣款、不建单、不记账", async () => {
    const { route, cookie } = await loginRequester();
    const form = validForm();
    form.append("requiredCredentials", new File(["x"], "oops.txt"));

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as unknown as {
      data: {
        errors: Record<string, string>;
        requiredCredentials: string[];
      };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors).toEqual({
      requiredCredentials: "credentialInvalid",
    });
    // File 在回填通道里丢掉（复选不了任何框），得到空数组。
    expect(result.data.requiredCredentials).toEqual([]);
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  it.each([
    { label: "确认步骤（review）", intent: "review", key: "review" },
    { label: "返回修改（edit）", intent: "edit", key: "edit" },
  ])(
    "$label：带回勾选值（requiredCredentials 通道），不扣款、不建单",
    async ({ intent, key }) => {
      const { route, cookie } = await loginRequester();
      const form = validForm();
      form.delete("intent");
      form.set("intent", intent);
      form.append("requiredCredentials", "electrician");
      form.append("requiredCredentials", "police-vetting");

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as unknown as {
        data: Record<string, unknown>;
        init: ResponseInit;
      };

      expect(result.init.status).toBe(200);
      expect(result.data.requiredCredentials).toEqual([
        "electrician",
        "police-vetting",
      ]);
      // review / edit 的 values 记录不含多选键（另走通道）。
      const values = result.data[key] as Record<string, unknown>;
      expect("requiredCredentials" in values).toBe(false);
      expect(await state.repo!.listJobs()).toEqual([]);
    },
  );

  it("从确认步骤再次提交（publish）：勾选值不丢，Job 上有 requiredCredentials（验收标准 3）", async () => {
    const { route, cookie } = await loginRequester();
    // 第一步 review：确认步骤返回勾选值（渲染成 hidden 字段，见
    // requester.jobs.new.render.test.tsx）。general-repair 不预置接单
    // 门槛（#717），断言保持只看勾选值。
    const reviewForm = validForm();
    reviewForm.set("categoryId", "general-repair");
    reviewForm.set("intent", "review");
    reviewForm.append("requiredCredentials", "electrician");
    reviewForm.append("requiredCredentials", "police-vetting");
    const review = (await route.action(
      actionArgs(reviewForm, { Cookie: cookie }),
    )) as unknown as { data: { requiredCredentials: string[] } };
    expect(review.data.requiredCredentials).toEqual([
      "electrician",
      "police-vetting",
    ]);

    // 第二步 publish：确认页的 hidden 字段随表单再次提交。
    const publishForm = validForm();
    publishForm.set("categoryId", "general-repair");
    publishForm.append("requiredCredentials", "electrician");
    publishForm.append("requiredCredentials", "police-vetting");
    const response = (await route.action(
      actionArgs(publishForm, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.requiredCredentials).toEqual(["electrician", "police-vetting"]);
  });
});

// #598：送货字段接线（解析与逐类恶意输入在 #597 的
// app/requester/publish-form.test.ts）。这里测 action 的契约：delivery
// 发布成功把 delivery 交给 publishJob 存 7 个送货字段、缺字段 400 落到
// 对应字段并回填（含勾选 Equipment）、非 delivery 类不读不存、Core 拒绝
// 的 field（address / dropoffAddress）映射到表单字段（addressStreet /
// dropoffStreet）。
describe("/requester/jobs/new action：送货字段（#598）", () => {
  async function loginRequester() {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { route, cookie };
  }

  /** delivery 类的合法表单：取货地址 PlaceMakers Penrose、送达 Ponsonby（值抄 app/db/seed-demo.ts）。 */
  function deliveryForm(): FormData {
    const form = validForm();
    form.set("categoryId", "delivery");
    form.set("dropoffStreet", "128 Ponsonby Road");
    form.set("dropoffSuburb", "Ponsonby");
    form.set("dropoffCity", "Auckland");
    form.set("dropoffPostcode", "1011");
    form.set("pickupReference", "PM-48213");
    form.set("cargoSize", "2 boxes");
    form.set("cargoWeightKg", "20");
    return form;
  }

  it("发布成功：Job 存 7 个送货字段（trim 后），302 到 /requester/jobs/<id>", async () => {
    const { route, cookie } = await loginRequester();
    const form = deliveryForm();
    form.set("dropoffStreet", "  128 Ponsonby Road  ");
    form.set("cargoSize", "  2 boxes  ");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    expect(jobId).toBeTruthy();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.dropoffStreet).toBe("128 Ponsonby Road");
    expect(job?.dropoffSuburb).toBe("Ponsonby");
    expect(job?.dropoffCity).toBe("Auckland");
    expect(job?.dropoffPostcode).toBe("1011");
    expect(job?.pickupReference).toBe("PM-48213");
    expect(job?.cargoSize).toBe("2 boxes");
    expect(job?.cargoWeightKg).toBe(20);
    // 取货地址照旧存 address 四字段（#12 的决定 2）。
    expect(job?.addressStreet).toBe("1 Main St");
  });

  it("缺 Pickup Reference：400 errors.pickupReference = deliveryFieldMissing，送货字段与勾选 Equipment 回填，不扣款、不建单、不记账", async () => {
    const { route, cookie } = await loginRequester();
    const form = deliveryForm();
    form.set("pickupReference", "");
    form.append("requiredEquipment", "ute");

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as unknown as {
      data: {
        errors: Record<string, string>;
        values: Record<string, string>;
        requiredEquipment: string[];
      };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors).toEqual({
      pickupReference: "deliveryFieldMissing",
    });
    // 已填内容回填（验收标准 2）：送货字段原样带回，勾选的 Equipment 也带回。
    expect(result.data.values.dropoffStreet).toBe("128 Ponsonby Road");
    expect(result.data.values.dropoffPostcode).toBe("1011");
    expect(result.data.values.cargoSize).toBe("2 boxes");
    expect(result.data.values.cargoWeightKg).toBe("20");
    expect(result.data.requiredEquipment).toEqual(["ute"]);
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  it("plumbing 带送货字段：发布成功，Job 上没有送货字段（不读不存，#12 决定 7）", async () => {
    const { route, cookie } = await loginRequester();
    const form = deliveryForm();
    form.set("categoryId", "plumbing");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop();
    const job = await state.repo!.getJob(jobId!);
    expect(job?.dropoffStreet).toBeUndefined();
    expect(job?.dropoffSuburb).toBeUndefined();
    expect(job?.dropoffCity).toBeUndefined();
    expect(job?.dropoffPostcode).toBeUndefined();
    expect(job?.pickupReference).toBeUndefined();
    expect(job?.cargoSize).toBeUndefined();
    expect(job?.cargoWeightKg).toBeUndefined();
  });

  it("Core 拒绝 dropoffAddress（deliveryFieldInvalid）：错误映射到 dropoffStreet，values 回填，不扣款、不建单", async () => {
    const { route, cookie } = await loginRequester();
    // 表单层比 Core 严（Core 会拒的这里全先挡下），真实路径造不出这一
    // 拒绝，用注入口直接抛（isPublishJobRejectedError 按 name 兜底）。
    state.rejectPublish = new PublishJobRejectedError(
      "dropoffAddress",
      "deliveryFieldInvalid",
    );

    const result = (await route.action(
      actionArgs(deliveryForm(), { Cookie: cookie }),
    )) as unknown as {
      data: {
        errors: Record<string, string>;
        values: Record<string, string>;
      };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors).toEqual({
      dropoffStreet: "deliveryFieldInvalid",
    });
    expect(result.data.values.pickupReference).toBe("PM-48213");
    expect(result.data.values.dropoffStreet).toBe("128 Ponsonby Road");
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  // #832：Core 把取货地址整组报成 address，映射到 addressStreet（#704 拆，
  // 守住 coreFieldToFormField 的 case "address"，杀掉变异 M5）。
  it("Core 拒绝 address（deliveryFieldMissing）：错误映射到 addressStreet，values 回填，不扣款、不建单、不记账", async () => {
    const { route, cookie } = await loginRequester();
    state.rejectPublish = new PublishJobRejectedError(
      "address",
      "deliveryFieldMissing",
    );

    const result = (await route.action(
      actionArgs(deliveryForm(), { Cookie: cookie }),
    )) as unknown as {
      data: {
        errors: Record<string, string>;
        values: Record<string, string>;
      };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors).toEqual({
      addressStreet: "deliveryFieldMissing",
    });
    // 取货地址来自 validForm（deliveryForm 不改这四字段），原样回填。
    expect(result.data.values.addressStreet).toBe("1 Main St");
    expect(result.data.values.pickupReference).toBe("PM-48213");
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  it("intent=review（delivery）：确认步骤的 review 带回 7 个送货字段，不扣款、不建单", async () => {
    const { route, cookie } = await loginRequester();
    const form = deliveryForm();
    form.delete("intent");
    form.set("intent", "review");

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as unknown as {
      data: { review: Record<string, string> };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(200);
    expect(result.data.review.dropoffStreet).toBe("128 Ponsonby Road");
    expect(result.data.review.dropoffSuburb).toBe("Ponsonby");
    expect(result.data.review.dropoffCity).toBe("Auckland");
    expect(result.data.review.dropoffPostcode).toBe("1011");
    expect(result.data.review.pickupReference).toBe("PM-48213");
    expect(result.data.review.cargoSize).toBe("2 boxes");
    expect(result.data.review.cargoWeightKg).toBe("20");
    expect(await state.repo!.listJobs()).toEqual([]);
  });
});

describe("/requester/jobs/new loader", () => {
  function loaderArgs(
    headers: Record<string, string> = {},
    search = "",
  ): Route.LoaderArgs {
    return {
      request: new Request(`http://x/requester/jobs/new${search}`, { headers }),
      context: {},
    } as Route.LoaderArgs;
  }

  it("默认值是新西兰的明天 09:00–11:00（UTC 日期和 NZ 日期不同的时候）", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    // 2027-06-15T15:00:00Z 是新西兰 2027-06-16 03:00（NZST +12）：
    // 「明天」按 NZ 墙钟算是 06-17，不是 UTC 的 06-16。假时钟要在
    // commitLogin 之前开：会话 exp 按 Date.now() 判，登录后再拨会过期。
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-06-15T15:00:00.000Z"));
    try {
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const data = await route.loader(loaderArgs({ Cookie: cookie }));
      expect(data.defaults).toEqual({
        date: "2027-06-17",
        start: "09:00",
        end: "11:00",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("Worker 登录：403", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 重新发布预填（#637）：?from=<jobId> 只在 Job 属于当前 Requester 时
  // 下发 prefill（title / description / Category / 价格 / 地址四字段，
  // 只放这些字符串、不整个下发 Job）；日期和时段仍用 defaults。别人的
  // 单、不存在的 id、重复参数、恶意形状都静默不预填，页面照常 200。
  function snapshotOf(categoryId: string): CategorySnapshot {
    const category = PRESET_CATEGORIES.find((c) => c.id === categoryId)!;
    return { ...category, categoryId: category.id };
  }

  function saveSourceJob(requesterId: string, status: JobStatus = "expired") {
    return state.repo!.saveJob({
      requesterId,
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status,
      publishedAt: new Date("2027-01-10T08:00:00Z"),
      addressStreet: "12 Main Street",
      addressSuburb: "Mt Wellington",
      addressCity: "Auckland",
      addressPostcode: "1060",
      category: snapshotOf("plumbing"),
    });
  }

  it("?from=本人的单：prefill 预填内容字段，日期 / 时段仍是 defaults", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const source = await saveSourceJob("requester-1");
    // 假时钟在 commitLogin 之前开（会话 exp 按 Date.now() 判）：
    // 2027-01-10T08:00:00Z 是 NZ 2027-01-10 21:00，defaults.date 应是
    // 2027-01-11，而不是来源单的时间窗。
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-10T08:00:00.000Z"));
    try {
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const data = await route.loader(
        loaderArgs({ Cookie: cookie }, `?from=${source.id}`),
      );

      expect(data.prefill).toEqual({
        title: "Garden tidy-up",
        description: "Mow the lawn",
        categoryId: "plumbing",
        price: "120.00",
        addressStreet: "12 Main Street",
        addressSuburb: "Mt Wellington",
        addressCity: "Auckland",
        addressPostcode: "1060",
      });
      expect(data.defaults).toEqual({
        date: "2027-01-11",
        start: "09:00",
        end: "11:00",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // #3095：详情页「再发一单」把入口放宽到本人所有状态的非过期单——
  // 发布页的预填本来就不看状态、只比对归属（#637），这里锁一条非过期
  // 状态（grabbed，详情页语义上的「已完成」）也能预填、日期 / 时段仍空。
  it("?from=本人的非过期单（grabbed）：prefill 照常预填，日期 / 时段仍是 defaults", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const source = await saveSourceJob("requester-1", "grabbed");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-10T08:00:00.000Z"));
    try {
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const data = await route.loader(
        loaderArgs({ Cookie: cookie }, `?from=${source.id}`),
      );

      expect(data.prefill).toEqual({
        title: "Garden tidy-up",
        description: "Mow the lawn",
        categoryId: "plumbing",
        price: "120.00",
        addressStreet: "12 Main Street",
        addressSuburb: "Mt Wellington",
        addressCity: "Auckland",
        addressPostcode: "1060",
      });
      expect(data.defaults).toEqual({
        date: "2027-01-11",
        start: "09:00",
        end: "11:00",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("带 prefill 的表单提交：多出一个新 id 的 Job，内容同 prefill，原 Job 字段不变（验收标准 3）", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const source = await saveSourceJob("requester-1");
    const before = structuredClone(await state.repo!.getJob(source.id));
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, `?from=${source.id}`),
    );
    const prefill = data.prefill!;
    expect(prefill).toBeDefined();

    // 照发布页：prefill 的字段 + 重新选的日期 / 时段，显式 publish。
    const form = new FormData();
    for (const [field, value] of Object.entries(prefill)) {
      if (value !== undefined) form.set(field, value);
    }
    form.set("date", "2027-01-15");
    form.set("start", "09:00");
    form.set("end", "11:00");
    form.set("intent", "publish");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobs = await state.repo!.listJobs();
    expect(jobs).toHaveLength(2);
    const created = jobs.find((j) => j.id !== source.id);
    expect(created).toBeDefined();
    expect(created!.id).not.toBe(source.id);
    expect((response.headers.get("Location") ?? "").split("/").pop()).toBe(
      created!.id,
    );
    expect(created!.title).toBe(prefill.title);
    expect(created!.description.text).toBe(prefill.description);
    expect(created!.category?.categoryId).toBe(prefill.categoryId);
    expect((created!.price / 100).toFixed(2)).toBe(prefill.price);
    expect(created!.addressStreet).toBe(prefill.addressStreet);
    expect(created!.addressSuburb).toBe(prefill.addressSuburb);
    expect(created!.addressCity).toBe(prefill.addressCity);
    expect(created!.addressPostcode).toBe(prefill.addressPostcode);

    const after = await state.repo!.getJob(source.id);
    expect(after!.status).toBe("expired");
    expect(after!.status).toBe(before!.status);
    expect(after!.title).toBe(before!.title);
    expect(after!.price).toBe(before!.price);
    expect(after!.timeWindow).toEqual(before!.timeWindow);
  });

  it("?from=别人的单：200 且不预填（不泄露别人的 Job 内容）", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await state.repo!.createUser({
      id: "requester-2",
      phone: "+64210000006",
      role: "requester",
    });
    const source = await saveSourceJob("requester-2");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, `?from=${source.id}`),
    );

    expect(data.prefill).toBeUndefined();
  });

  it("?from=不存在的 id：200 且不预填", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, `?from=${randomUUID()}`),
    );

    expect(data.prefill).toBeUndefined();
  });

  it("重复的 from 参数（两个合法 id）：不预填", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const source = await saveSourceJob("requester-1");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await route.loader(
      loaderArgs(
        { Cookie: cookie },
        `?from=${source.id}&from=${randomUUID()}`,
      ),
    );

    expect(data.prefill).toBeUndefined();
  });

  it("重复的 from 参数（不存在的 id 在前、本人的单在后）：不预填", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const source = await saveSourceJob("requester-1");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, `?from=${randomUUID()}&from=${source.id}`),
    );

    expect(data.prefill).toBeUndefined();
  });

  // 归属（#3334）：本人单、以及 requesterId 在本人可发单名单里的企业单
  // 才预填（ADR 0007：企业单 requesterId 是 orgId）。企业单预填额外带
  // onBehalfOf（发布身份预选该企业）；普通 Member、非成员不在名单里，
  // 照旧静默不预填、页面 200，不泄露 Job 是否存在。
  it("管理员用 ?from=本企业的单：prefill 预填内容字段并带 onBehalfOf=orgId（#3334）", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await state.repo!.createUser({
      id: "requester-2",
      phone: "+64210000006",
      role: "requester",
    });
    // requester-1 建 Organization 成为管理员，requester-2 是普通 Member。
    const org = await state.repo!.createOrganizationWithAdmin(
      {
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00Z"),
      },
      "requester-1",
    );
    await state.repo!.addOrganizationMember({
      orgId: org.id,
      userId: "requester-2",
      role: "member",
    });
    const source = await saveSourceJob(org.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, `?from=${source.id}`),
    );

    expect(data.prefill).toEqual({
      title: "Garden tidy-up",
      description: "Mow the lawn",
      categoryId: "plumbing",
      price: "120.00",
      addressStreet: "12 Main Street",
      addressSuburb: "Mt Wellington",
      addressCity: "Auckland",
      addressPostcode: "1060",
      onBehalfOf: org.id,
    });
  });

  it("已授权的 Member（paymentLimitCents 键在）用 ?from=本企业的单：同样预填并带 onBehalfOf（#3334）", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await state.repo!.createUser({
      id: "requester-2",
      phone: "+64210000006",
      role: "requester",
    });
    const org = await state.repo!.createOrganizationWithAdmin(
      {
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00Z"),
      },
      "requester-1",
    );
    await state.repo!.addOrganizationMember({
      orgId: org.id,
      userId: "requester-2",
      role: "member",
    });
    // 授权只有 setOrganizationMemberPaymentLimit 一个入口（与上面发布
    // 名单用例同一口径：addOrganizationMember 不带授权）。
    expect(
      await state.repo!.setOrganizationMemberPaymentLimit(
        org.id,
        "requester-2",
        500_000,
      ),
    ).toBe(true);
    const source = await saveSourceJob(org.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, `?from=${source.id}`),
    );

    expect(data.prefill).toMatchObject({ onBehalfOf: org.id });
    expect(data.prefill?.title).toBe("Garden tidy-up");
  });

  it("普通 Member 用 ?from=本企业的单：不预填（不在可发单名单，#3334）", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await state.repo!.createUser({
      id: "requester-2",
      phone: "+64210000006",
      role: "requester",
    });
    const org = await state.repo!.createOrganizationWithAdmin(
      {
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00Z"),
      },
      "requester-1",
    );
    // 不带授权（无 paymentLimitCents 键）：canPublishOnBehalf false。
    await state.repo!.addOrganizationMember({
      orgId: org.id,
      userId: "requester-2",
      role: "member",
    });
    const source = await saveSourceJob(org.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, `?from=${source.id}`),
    );

    expect(data.prefill).toBeUndefined();
  });

  it("非成员用 ?from=企业单：不预填、200（不泄露工单是否存在）", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await state.repo!.createUser({
      id: "requester-2",
      phone: "+64210000006",
      role: "requester",
    });
    const org = await state.repo!.createOrganizationWithAdmin(
      {
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00Z"),
      },
      "requester-1",
    );
    const source = await saveSourceJob(org.id);
    // requester-2 与该企业毫无关系（连成员都不是）。
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, `?from=${source.id}`),
    );

    expect(data.prefill).toBeUndefined();
  });

  it("其他企业有发单权限的管理员、已被移出本企业的原授权成员用 ?from=本企业的单：不预填（#3334）", async () => {
    const { route, commitLogin } = await loadRoutes();
    for (const [id, phone] of [
      ["requester-1", "+64210000001"],
      ["requester-2", "+64210000006"],
      ["requester-3", "+64210000007"],
    ] as const) {
      await state.repo!.createUser({ id, phone, role: "requester" });
    }
    const org = await state.repo!.createOrganizationWithAdmin(
      {
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00Z"),
      },
      "requester-1",
    );
    // requester-2 是另一家企业的管理员（自己的可发单名单非空）。
    await state.repo!.createOrganizationWithAdmin(
      {
        name: "Other Co Ltd",
        nzbn: "9429041234567",
        createdAt: new Date("2026-01-05T08:00:00Z"),
      },
      "requester-2",
    );
    // requester-3 曾是本企业的已授权 Member，现已被移除。
    await state.repo!.addOrganizationMember({
      orgId: org.id,
      userId: "requester-3",
      role: "member",
    });
    await state.repo!.setOrganizationMemberPaymentLimit(
      org.id,
      "requester-3",
      500_000,
    );
    expect(
      await state.repo!.removeOrganizationMember(org.id, "requester-3"),
    ).toBe("removed");
    const source = await saveSourceJob(org.id);

    for (const userId of ["requester-2", "requester-3"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const data = await route.loader(
        loaderArgs({ Cookie: cookie }, `?from=${source.id}`),
      );
      expect(data.prefill).toBeUndefined();
      expect(JSON.stringify(data)).not.toContain("Garden tidy-up");
    }
  });
  it("企业单 loader 的成员关系只查一次：预填归属与发布名义名单共用同一次 listOrganizationMembershipsForUser（#3334，#1101）", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const org = await state.repo!.createOrganizationWithAdmin(
      {
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00Z"),
      },
      "requester-1",
    );
    const source = await saveSourceJob(org.id);
    const repo = state.repo!;
    let membershipCalls = 0;
    const original = repo.listOrganizationMembershipsForUser.bind(repo);
    repo.listOrganizationMembershipsForUser = async (userId) => {
      membershipCalls += 1;
      return original(userId);
    };
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, `?from=${source.id}`),
    );

    // 先确认确实预填了（断言非空过，#1101），再数查库次数。
    expect(data.prefill?.onBehalfOf).toBe(org.id);
    expect(membershipCalls).toBe(1);
  });

  it("企业单 ?from= 预填后提交：新 Job 归属该企业（requesterId 是 orgId），原单不变（#3334 验收标准 1）", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const org = await state.repo!.createOrganizationWithAdmin(
      {
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00Z"),
      },
      "requester-1",
    );
    // 企业要有付款方式，否则提交 409（orgError=noPaymentMethod）；网关侧
    // 登记同一份卡摘要（写法同下面发布名义用例的 bindPaymentMethod），
    // 没登记会被网关拒、整单结成 paymentFailed 回 402。
    expect(
      await state.repo!.setOrganizationStripeCustomer(org.id, "cus_org_test"),
    ).toBe(true);
    expect(
      await state.repo!.setOrganizationPaymentMethod(org.id, "pm_org_test", null),
    ).toBe(true);
    state.gateway!.paymentMethods.set("pm_org_test", {
      type: "card",
      brand: "visa",
      last4: "4242",
    });
    const source = await saveSourceJob(org.id);
    const before = structuredClone(await state.repo!.getJob(source.id));
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, `?from=${source.id}`),
    );
    const prefill = data.prefill!;
    expect(prefill).toBeDefined();

    // 照发布页：prefill 的字段（含预选的 onBehalfOf）+ 重新选的日期 /
    // 时段，显式 publish。提交走现有 onBehalfOf 校验与企业付款方式；
    // 企业发布必须带提交令牌（#1433：org 名义扣企业付款方式，去重键
    // 必须在场），确认步骤的 hidden 字段会带，测试里显式给一个。
    const form = new FormData();
    for (const [field, value] of Object.entries(prefill)) {
      if (value !== undefined) form.set(field, value);
    }
    form.set("submissionToken", "01234567-89ab-cdef-0123-456789abcdef");
    form.set("date", "2027-01-15");
    form.set("start", "09:00");
    form.set("end", "11:00");
    form.set("intent", "publish");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const createdId = (response.headers.get("Location") ?? "")
      .split("/")
      .pop()!;
    const created = await state.repo!.getJob(createdId);
    expect(created).toBeDefined();
    expect(created!.id).not.toBe(source.id);
    // 新单归属该企业，publishedBy 仍是当前成员（ADR 0007）。
    expect(created!.requesterId).toBe(org.id);
    expect(created!.publishedBy).toBe("requester-1");
    expect(created!.title).toBe(prefill.title);
    expect(created!.price).toBe(12000);
    // 原单不变。
    const after = await state.repo!.getJob(source.id);
    expect(after!.status).toBe(before!.status);
    expect(after!.requesterId).toBe(before!.requesterId);
    expect(after!.title).toBe(before!.title);
  });

  it.each(controlChars)("?from=$label：不预填，不抛错", async ({ value }) => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const search = `?${new URLSearchParams([["from", value]])}`;
    const data = await route.loader(loaderArgs({ Cookie: cookie }, search));

    expect(data.prefill).toBeUndefined();
  });

  it("loader 下发 paymentsAvailable 与 testPaymentMode（#1010、#1181）：dev 两个都 true；生产没配都 false；生产放行测试密钥 两个都 true；生产 live true/false", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const dev = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(dev.paymentsAvailable).toBe(true);
    // dev 恒为测试模式（Fake 网关即时确认、不扣款）。
    expect(dev.testPaymentMode).toBe(true);

    state.production = true;
    state.collectionAvailable = false;
    const prodWithoutKeys = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(prodWithoutKeys.paymentsAvailable).toBe(false);
    expect(prodWithoutKeys.testPaymentMode).toBe(false);

    // 生产 + 放行的测试密钥：收款可用且是测试模式。
    state.collectionAvailable = true;
    state.collectionTestMode = true;
    const prodWithTestKeys = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(prodWithTestKeys.paymentsAvailable).toBe(true);
    expect(prodWithTestKeys.testPaymentMode).toBe(true);

    // 生产 + live 密钥：收款可用但不是测试模式——「测试支付」提示不显示。
    state.collectionTestMode = false;
    const prodLive = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(prodLive.paymentsAvailable).toBe(true);
    expect(prodLive.testPaymentMode).toBe(false);
  });

  it("loader 下发 categories：只含启用的、按 sortOrder 排、第一项 delivery；zh-CN 时名称是中文（#305）", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    // 停用一个预置项（InMemoryRepository 构造时已装入 15 个预置）：
    // 下发列表不应含它，其余顺序不变。
    const locksmith = PRESET_CATEGORIES.find((c) => c.id === "locksmith");
    await state.repo!.saveCategory({ ...locksmith!, active: false });

    const data = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(data.categories.map((category) => category.id)).toEqual(
      PRESET_CATEGORIES.filter((c) => c.id !== "locksmith").map((c) => c.id),
    );
    expect(data.categories[0]).toEqual({
      id: "delivery",
      name: "Delivery / pickup",
      // 预置都跟随全局（#2884）：下发发单时刻生效的全局 Service Fee
      // 500/0（#2940），不是预置自己的 500/30。预置也没有支付手续费
      // 覆盖（#3042）：按当时生效的全局 270/30 下发（#3044）。
      serviceFeeRate: { bps: 500, fixed: 0 },
      paymentFeeRate: { bps: 270, fixed: 30 },
    });

    // 界面语言是 zh-CN 时名称按字典取中文（getLang：用户无偏好时读 lang cookie）。
    const zh = await route.loader(
      loaderArgs({
        Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
      }),
    );
    expect(zh.categories[0].name).toBe("送货 / 取货");
    expect(zh.categories.map((category) => category.id)).toEqual(
      data.categories.map((category) => category.id),
    );
  });

  it("loader 下发后台新增的 Category：名称按语言取 names，缺的语言回落另一种（#362）", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    // 两条 test- 类目：一条两种语言都有名称，一条只有 zh-CN（#361 的约定）。
    const plumbing = (await state.repo!.getCategory("plumbing"))!;
    await state.repo!.saveCategory({
      ...plumbing,
      id: "test-hvac",
      names: { en: "HVAC", "zh-CN": "暖通空调" },
    });
    await state.repo!.saveCategory({
      ...plumbing,
      id: "test-painting",
      names: { "zh-CN": "油漆粉刷" },
    });

    const find = (categories: { id: string; name: string }[], id: string) =>
      categories.find((category) => category.id === id);

    const en = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(find(en.categories, "test-hvac")!.name).toBe("HVAC");
    // 当前语言没有名称时回落到 names 里另一种语言，不显示裸 key。
    expect(find(en.categories, "test-painting")!.name).toBe("油漆粉刷");

    const zh = await route.loader(
      loaderArgs({
        Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
      }),
    );
    expect(find(zh.categories, "test-hvac")!.name).toBe("暖通空调");
    expect(find(zh.categories, "test-painting")!.name).toBe("油漆粉刷");
  });

  // #2940：合计卡的 Service Fee 与发布快照同一口径——单独设置费率的
  // Category 下发自己的费率，跟随全局的下发当时生效的全局费率。
  it("loader 下发 categories：单独设置 600/50 的 Category 下发自己的费率，全局排期生效后跟随全局的按新费率", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const plumbing = (await state.repo!.getCategory("plumbing"))!;
    await state.repo!.saveCategory({
      ...plumbing,
      id: "test-own-rate",
      serviceFeeRate: { bps: 600, fixed: 50 },
      feeFollowsGlobal: false,
    });

    const data = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(
      data.categories.find((category) => category.id === "test-own-rate"),
    ).toMatchObject({ serviceFeeRate: { bps: 600, fixed: 50 } });
    // 跟随全局的预置仍按当前生效的全局费率（无排期时初始 500/0）。
    expect(
      data.categories.find((category) => category.id === "plumbing"),
    ).toMatchObject({ serviceFeeRate: { bps: 500, fixed: 0 } });

    // 排期到点后，跟随全局的按新费率下发，单独设置的不受影响。
    // repo 层不校验时刻，直接追加一条已生效的（此刻生效的 0 费率）。
    await state.repo!.appendFeeRateSchedule({
      effectiveFrom: new Date(Date.now() - 60_000),
      rates: {
        serviceFee: { bps: 0, fixed: 0 },
        paymentFee: { bps: 270, fixed: 30 },
      },
      createdAt: new Date(),
    });
    const after = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(
      after.categories.find((category) => category.id === "plumbing"),
    ).toMatchObject({ serviceFeeRate: { bps: 0, fixed: 0 } });
    expect(
      after.categories.find((category) => category.id === "test-own-rate"),
    ).toMatchObject({ serviceFeeRate: { bps: 600, fixed: 50 } });
  });

  // #3044：合计卡的支付手续费预览按 Category 覆盖模式（#3042）取——
  // off 下发 0/0、custom 下发自己的费率，跟随全局的仍按当时生效的全局
  // 费率，与发布快照（effectivePaymentFeeRateOf）同一口径。
  it("loader 下发 categories：off 的 Category 下发支付手续费 0/0、custom 下发自己的费率，跟随全局的仍按全局", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const plumbing = (await state.repo!.getCategory("plumbing"))!;
    await state.repo!.saveCategory({
      ...plumbing,
      id: "test-fee-off",
      paymentFeeMode: "off",
    });
    await state.repo!.saveCategory({
      ...plumbing,
      id: "test-fee-custom",
      paymentFeeMode: "custom",
      paymentFeeRate: { bps: 150, fixed: 10 },
    });

    const data = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(
      data.categories.find((category) => category.id === "test-fee-off"),
    ).toMatchObject({ paymentFeeRate: { bps: 0, fixed: 0 } });
    expect(
      data.categories.find((category) => category.id === "test-fee-custom"),
    ).toMatchObject({ paymentFeeRate: { bps: 150, fixed: 10 } });
    // 跟随全局的预置仍按当时生效的全局费率（无排期时初始 270/30）。
    expect(
      data.categories.find((category) => category.id === "plumbing"),
    ).toMatchObject({ paymentFeeRate: { bps: 270, fixed: 30 } });
  });

  // #395：loader 把 Category 的 Price Guide 一并下发给发布页（区间提示与
  // 确认步骤都在客户端判定）；没配置的（预置 15 个全为 NULL）没有该字段。
  it("loader 下发 priceGuide：saveCategory 设置过的下发区间，没设置的没有该字段（#395）", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const plumbing = (await state.repo!.getCategory("plumbing"))!;
    await state.repo!.saveCategory({
      ...plumbing,
      priceGuide: { min: 20_000, max: 40_000 },
    });

    const data = await route.loader(loaderArgs({ Cookie: cookie }));
    const find = (id: string) =>
      data.categories.find((category) => category.id === id)!;
    expect(find("plumbing").priceGuide).toEqual({ min: 20_000, max: 40_000 });
    expect(find("delivery").priceGuide).toBeUndefined();
  });

  // #500：loader 下发 Credential 类型给「所需资质」多选。只下发启用的
  //（listCredentialTypes 含已停用，#493：停用只是不再被新使用）、按
  // sortOrder 排；名称按界面语言取 names（类型名存数据库不走 i18n 字典，
  // ADR 0008；names 只有 en / zh-CN 两键，先例 operator.credentials）。
  it("loader 下发 credentialTypes：只含启用的、按 sortOrder 排、只带 id 和 name；en / zh-CN 时名称取对应语言（#500）", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    // 停用一个预置项（InMemoryRepository 构造时已装入五个预置）：下发
    // 列表不应含它，其余顺序不变。
    const gasfitter = PRESET_CREDENTIAL_TYPES.find(
      (type) => type.id === "gasfitter",
    )!;
    await state.repo!.saveCredentialType({ ...gasfitter, active: false });

    const en = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(en.credentialTypes).toEqual([
      { id: "electrician", name: "Licensed Electrician" },
      { id: "plumber", name: "Licensed Plumber" },
      { id: "police-vetting", name: "Police Vetting" },
      { id: "public-liability", name: "Public Liability Insurance" },
    ]);

    const zhCn = await route.loader(
      loaderArgs({
        Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
      }),
    );
    expect(zhCn.credentialTypes).toEqual([
      { id: "electrician", name: "持牌电工" },
      { id: "plumber", name: "持牌水管工" },
      { id: "police-vetting", name: "Police Vetting" },
      { id: "public-liability", name: "公众责任险" },
    ]);
  });

  // #736：预计公开时间改按开放阶段配置算，loader 下发配置与发布时刻的
  // 估计值 now；now 是 ISO 字符串（不下发 Date 对象），渲染层不再取当刻
  //（SSR / hydration 一致）。内存仓库空表回落默认配置。
  it("loader 下发 openPhaseConfig 与 now：配置等于默认值，now 是合法 ISO 字符串（#736）", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(data.openPhaseConfig).toEqual(DEFAULT_OPEN_PHASE_CONFIG);
    expect(typeof data.now).toBe("string");
    // 合法 ISO 字符串：能被 Date 解析回原值（toISOString 的往返）。
    expect(new Date(data.now).toISOString()).toBe(data.now);
  });
});

// #1360（#1302 的 D3，ADR 0016）：地址补全恒开启，发布页不再按「是否配置」
// 切换补全界面——凭据缺失的进程在启动挂点就起不来，本页 loader 不读地址
// 补全的配置、也不下发 addressAutocomplete 字段。不 mock
// address-lookup.server，用真模块 + vi.stubEnv 验证（写法照
// app/routes/requester.address-lookup.config.test.ts）。
describe("/requester/jobs/new loader：不读地址补全的配置（#1360）", () => {
  function loaderArgs(headers: Record<string, string> = {}): Route.LoaderArgs {
    return {
      request: new Request("http://x/requester/jobs/new", { headers }),
      context: {},
    } as Route.LoaderArgs;
  }

  // 两个变量都 stub 成非 undefined（不配就 stub 成 ""）：留 undefined 的
  // 话真模块的 readAddressEnv 会从宿主机 .env 读值。
  function stubAddressEnv(key: string, secret: string): void {
    vi.stubEnv("ADDRESSFINDER_KEY", key);
    vi.stubEnv("ADDRESSFINDER_SECRET", secret);
  }

  async function loginRequester() {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { route, cookie };
  }

  /** loader 在这组凭据下照常返回，且下发的数据里没有 addressAutocomplete 字段。 */
  async function expectLoaderIgnoresAddressEnv() {
    const { route, cookie } = await loginRequester();

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    // 先断言 loader 确实返回了数据（否则 not.toHaveProperty 空过）。
    expect(data.lang).toBeDefined();
    expect(data).not.toHaveProperty("addressAutocomplete");
    return data;
  }

  it.each([
    ["两个凭据都不配", "", ""],
    ["两个凭据都配", "fake-key", "fake-secret"],
    // 以前（#830）loader 会在这里抛错；现在缺 key 是启动挂点的事。
    ["只配 KEY", "fake-key", ""],
  ])("%s：loader 照常返回，不下发 addressAutocomplete", async (_label, key, secret) => {
    stubAddressEnv(key, secret);

    await expectLoaderIgnoresAddressEnv();
  });

  it("全不配时 loader 返回的数据里其余字段照常（补全开关不再随配置变）", async () => {
    stubAddressEnv("", "");

    const data = await expectLoaderIgnoresAddressEnv();

    expect(Object.keys(data).sort()).toEqual(
      [
        "categories",
        "credentialTypes",
        "defaults",
        "lang",
        "now",
        "openPhaseConfig",
        "organizations",
        "paymentsAvailable",
        "prefill",
        "submissionToken",
        "testPaymentMode",
      ].sort(),
    );
  });
});

// #968 验收补：地址候选的 fetcher 提交不重跑本页 loader，其余提交照默认。
describe("/requester/jobs/new shouldRevalidate（#830）", () => {
  it("formAction 是 /requester/address-lookup 时返回 false，其余按 defaultShouldRevalidate", async () => {
    const { shouldRevalidate } = await import("./requester.jobs.new");
    const base = {
      currentUrl: new URL("http://x/requester/jobs/new"),
      nextUrl: new URL("http://x/requester/jobs/new"),
      currentParams: {},
      nextParams: {},
      defaultShouldRevalidate: true,
    } as Parameters<typeof shouldRevalidate>[0];
    expect(
      shouldRevalidate({ ...base, formAction: "/requester/address-lookup" }),
    ).toBe(false);
    expect(
      shouldRevalidate({ ...base, formAction: "/requester/jobs/new" }),
    ).toBe(true);
    expect(
      shouldRevalidate({
        ...base,
        formAction: "/requester/jobs/new",
        defaultShouldRevalidate: false,
      }),
    ).toBe(false);
  });
  // #3133：中断结果按 200 处理、默认会重跑 loader；中断还在时 loader 的
  // .data GET 也失败、整页跳 500，而且重跑会换掉 submissionToken，确认
  // 步骤带新令牌重试时服务端去重挡不住、会再建一张待付款单。
  it("网络中断结果不重读（即使默认要重读），非中断结果照默认", async () => {
    const { shouldRevalidate } = await import("./requester.jobs.new");
    const base = {
      currentUrl: new URL("http://x/requester/jobs/new"),
      nextUrl: new URL("http://x/requester/jobs/new"),
      currentParams: {},
      nextParams: {},
      formAction: "/requester/jobs/new",
    } as Parameters<typeof shouldRevalidate>[0];
    expect(
      shouldRevalidate({
        ...base,
        actionResult: { networkError: true },
        actionStatus: 200,
        defaultShouldRevalidate: true,
      }),
    ).toBe(false);
    // 非「中断」对象（400 校验错误等）不受影响，照默认。
    expect(
      shouldRevalidate({
        ...base,
        actionResult: { networkError: false },
        actionStatus: 400,
        defaultShouldRevalidate: true,
      }),
    ).toBe(true);
  });
});

// 提交令牌去重（#1433）：主表单 / 确认步骤带 loader 生成的令牌到
// intent=publish，同一令牌的重复提交不重复建单扣款；令牌是不可信输入。
describe("/requester/jobs/new action：提交令牌去重（#1433）", () => {
  const TOKEN = "01234567-89ab-cdef-0123-456789abcdef";

  /** 建用户并登录，返回 action 与 cookie（每用例现建，互不串库）。 */
  async function loginAs(id: string, phone: string) {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({ id, phone, role: "requester" });
    const cookie = await commitLogin(new Request("http://x/"), id);
    return { route, cookie };
  }

  function formWithToken(token: string): FormData {
    const form = validForm();
    form.set("submissionToken", token);
    return form;
  }

  it("同一令牌 intent=publish 两次（连点）：两次都跳到同一张 Job，只落一张、网关一个意图", async () => {
    const { route, cookie } = await loginAs(
      "requester-1",
      "+64210000001",
    );

    const first = (await route.action(
      actionArgs(formWithToken(TOKEN), { Cookie: cookie }),
    )) as Response;
    // 连点：同一个令牌原样再提交一次
    const second = (await route.action(
      actionArgs(formWithToken(TOKEN), { Cookie: cookie }),
    )) as Response;

    expect(first.status).toBe(302);
    expect(second.status).toBe(302);
    expect(second.headers.get("Location")).toBe(first.headers.get("Location"));
    expect(await state.repo!.listJobs()).toHaveLength(1);
    // 只有一次扣款意图（重复提交不再调网关）
    expect(state.gateway!.paymentIntents).toHaveLength(1);
    expect(state.gateway!.paymentIntents[0]?.jobId).toBe(
      (await state.repo!.listJobs())[0]?.id,
    );
  });

  // #3133（JOB-039）：响应丢失那次服务端可能已建好单（生产停
  // pendingPayment）；用户重试沿用同一令牌，去重直接回到原单付款页，
  // 不会因为换令牌再建一张待付款单。
  it("首次 publish 已建单（响应丢失）后同令牌重试：跳回原单付款页，库里该令牌只有一张单", async () => {
    const { route, cookie } = await loginAs(
      "requester-1",
      "+64210000001",
    );
    // 模拟「生产 + 配齐密钥」：首次 publish 建单后停在 pendingPayment
    //（个人发布跳付款页，#1012），对应「响应丢失但服务端已建好单」的现场。
    state.production = true;
    state.collectionAvailable = true;

    const first = (await route.action(
      actionArgs(formWithToken(TOKEN), { Cookie: cookie }),
    )) as Response;
    expect(first.status).toBe(302);
    const payPath = first.headers.get("Location") ?? "";
    expect(payPath).toMatch(/\/pay$/);

    // 响应丢失后的重试：同一个令牌原样再提交一次。
    const retry = (await route.action(
      actionArgs(formWithToken(TOKEN), { Cookie: cookie }),
    )) as Response;

    expect(retry.status).toBe(302);
    expect(retry.headers.get("Location")).toBe(payPath);
    // 该令牌只有一张单，网关也只有一个扣款意图（重试不再建单、不再扣款）。
    expect(await state.repo!.listJobs()).toHaveLength(1);
    expect(state.gateway!.paymentIntents).toHaveLength(1);
  });

  it("别人的令牌：409、响应体不带对方的 jobId、不落库、网关没有新意图", async () => {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await state.repo!.createUser({
      id: "requester-2",
      phone: "+64210000011",
      role: "requester",
    });
    // requester-2 先带令牌 T 发布成功；requester-1 拿同一个 T 提交
    const cookie2 = await commitLogin(new Request("http://x/"), "requester-2");
    const cookie1 = await commitLogin(new Request("http://x/"), "requester-1");
    const first = (await route.action(
      actionArgs(formWithToken(TOKEN), { Cookie: cookie2 }),
    )) as Response;
    expect(first.status).toBe(302);
    const otherJobId = (first.headers.get("Location") ?? "").split("/").pop()!;
    // 先断言对方的 Job 存在且唯一，后面的否定断言才有意义
    expect((await state.repo!.listJobs()).map((job) => job.id)).toEqual([
      otherJobId,
    ]);

    // 命令层 throw data(null, {status:409})，路由的 catch 原样再抛：
    // route.action 以 rejection 形式冒出来，和 403 一样要用 catchThrown 捕
    const caught = (await catchThrown(() =>
      route.action(actionArgs(formWithToken(TOKEN), { Cookie: cookie1 })),
    )) as { data: unknown; init: ResponseInit };
    expect(caught.init.status).toBe(409);
    // 序列化的整个 action 结果里没有对方的 jobId（data 是 null，不带单号）
    expect(JSON.stringify(caught)).not.toContain(otherJobId);
    // 不落库、网关没有新意图（仅 requester-2 那一张）
    expect(await state.repo!.listJobs()).toHaveLength(1);
    expect(state.gateway!.paymentIntents).toHaveLength(1);
    expect(state.gateway!.paymentIntents[0]?.jobId).toBe(otherJobId);
  });

  // 令牌是不可信输入：合法值只认小写 UUID，其余每类都 400、不落库、
  // 不调网关（用例集来自 app/test/malicious-inputs.ts；「不带键 = 缺失、
  // 不去重」的行为不变，由上面的主路径用例与本 describe 最后一条覆盖）。
  /** 带非法令牌提交：400、错误码、不落库、不调网关、账本为空。 */
  async function expectInvalidTokenRejected(value: string) {
    const { route, cookie } = await loginAs("requester-1", "+64210000001");

    const result = (await route.action(
      actionArgs(formWithToken(value), { Cookie: cookie }),
    )) as unknown as {
      data: { errors: Record<string, string> };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.submissionToken).toBe("invalidSubmissionToken");
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(state.gateway!.paymentIntents).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  }

  const INVALID_TOKEN_TITLE =
    "→ 400、errors.submissionToken=invalidSubmissionToken、不落库、网关没有意图";

  it.each(controlChars)(
    `submissionToken 控制字符 $label ${INVALID_TOKEN_TITLE}`,
    async ({ value }) => expectInvalidTokenRejected(value),
  );

  it.each(slashBackslash)(
    `submissionToken 斜杠反斜杠 $label ${INVALID_TOKEN_TITLE}`,
    async ({ value }) => expectInvalidTokenRejected(value),
  );

  it.each(protocolAndAt)(
    `submissionToken 协议与 @ $label ${INVALID_TOKEN_TITLE}`,
    async ({ value }) => expectInvalidTokenRejected(value),
  );

  it.each(nonAsciiLookalikes)(
    `submissionToken 非 ASCII 近形 $label ${INVALID_TOKEN_TITLE}`,
    async ({ value }) => expectInvalidTokenRejected(value),
  );

  it.each(emptyAndLong)(
    `submissionToken 空串/空白/超长 $label ${INVALID_TOKEN_TITLE}`,
    async ({ value }) => expectInvalidTokenRejected(value),
  );

  it.each([
    { label: "abc", value: "abc" },
    { label: "大写 UUID", value: "01234567-89AB-CDEF-0123-456789ABCDEF" },
  ])(
    `submissionToken 非 UUID 普通串 $label ${INVALID_TOKEN_TITLE}`,
    async ({ value }) => expectInvalidTokenRejected(value),
  );

  it("submissionToken 同名出现两次 → 400、不落库、网关没有意图", async () => {
    const { route, cookie } = await loginAs("requester-1", "+64210000001");
    const form = formWithToken(TOKEN);
    form.append("submissionToken", randomUUID());

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as unknown as {
      data: { errors: Record<string, string> };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.submissionToken).toBe("invalidSubmissionToken");
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(state.gateway!.paymentIntents).toEqual([]);
  });

  it("submissionToken 是 File（Blob 混入）→ 400、不落库、网关没有意图", async () => {
    const { route, cookie } = await loginAs("requester-1", "+64210000001");
    const form = validForm();
    form.set("submissionToken", new Blob(["not-a-token"]));

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as unknown as {
      data: { errors: Record<string, string> };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.submissionToken).toBe("invalidSubmissionToken");
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(state.gateway!.paymentIntents).toEqual([]);
  });

  it("不带 submissionToken（缺失）按不去重处理：同一表单连发两次是两张 Job（个人发布行为不变）", async () => {
    const { route, cookie } = await loginAs("requester-1", "+64210000001");

    const first = (await route.action(
      actionArgs(validForm(), { Cookie: cookie }),
    )) as Response;
    const second = (await route.action(
      actionArgs(validForm(), { Cookie: cookie }),
    )) as Response;

    expect(first.status).toBe(302);
    expect(second.status).toBe(302);
    expect(second.headers.get("Location")).not.toBe(
      first.headers.get("Location"),
    );
    expect(await state.repo!.listJobs()).toHaveLength(2);
    expect(state.gateway!.paymentIntents).toHaveLength(2);
  });
});

// 发布名义选择器（#1128 验收 1，#1434）：loader 下发本人有权以其名义
// 发布的 Organization（只含 id 和 name，付款方式 / 额度不出门面），publish
// 时带 onBehalfOf；名义是不可信输入——形状不对表单层 400、不是成员 /
// 未授权命令层 403、没绑付款方式 409、缺提交令牌 400。
describe("/requester/jobs/new 发布名义（#1434）", () => {
  const TOKEN = "01234567-89ab-cdef-0123-456789abcdef";

  function loaderArgs(
    headers: Record<string, string> = {},
    url = "http://x/requester/jobs/new",
  ): Route.LoaderArgs {
    return {
      request: new Request(url, { headers }),
      context: {},
    } as Route.LoaderArgs;
  }

  /** 建 requester 并登录，返回 route 与 cookie（每用例现建，互不串库）。 */
  async function loginAs(id: string, phone: string) {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({ id, phone, role: "requester" });
    const cookie = await commitLogin(new Request("http://x/"), id);
    return { route, cookie };
  }

  /** 建 Organization（adminId 任管理员）。同一用例建多家时 NZBN 各不同
   *（#3300 唯一约束）：计数器拼前缀。 */
  let createOrgNzbnCounter = 0;
  function createOrg(name: string, adminId: string) {
    return state.repo!.createOrganizationWithAdmin(
      {
        name,
        nzbn: `9429035681${String(400 + (createOrgNzbnCounter++ % 500)).padStart(3, "0")}`,
        createdAt: new Date("2026-01-05T08:00:00Z"),
      },
      adminId,
    );
  }

  /** 给 Organization 绑上 Customer 与付款方式（发布 409 的前置）。网关侧
   * 登记同一份卡摘要：隐私断言要比「真有摘要可泄漏」的库（pm / last4 都
   * 在网关里），摘要为空时 last4 断言会空过（#1435 修）。 */
  async function bindPaymentMethod(orgId: string) {
    expect(
      await state.repo!.setOrganizationStripeCustomer(orgId, "cus_org_test"),
    ).toBe(true);
    expect(
      await state.repo!.setOrganizationPaymentMethod(
        orgId,
        "pm_org_test",
        null,
      ),
    ).toBe(true);
    state.gateway!.paymentMethods.set("pm_org_test", {
      type: "card",
      brand: "visa",
      last4: "4242",
    });
  }

  describe("loader：organizations 下发（#1431 的数据源）", () => {
    it("管理员看到自己的 Organization，带 id、name 和两个布尔值（isAdmin=true、没绑付款方式 hasPaymentMethod=false，#3309）", async () => {
      const { route, cookie } = await loginAs("requester-1", "+64210000001");
      const org = await createOrg("Kiwi Plumbing Ltd", "requester-1");

      const data = await route.loader(loaderArgs({ Cookie: cookie }));

      expect(data.organizations).toEqual([
        {
          id: org.id,
          name: "Kiwi Plumbing Ltd",
          hasPaymentMethod: false,
          isAdmin: true,
        },
      ]);
    });

    it("已授权的 Member（paymentLimitCents 键在）看到该 Organization；未授权的 Member 看不到", async () => {
      const { route, commitLogin } = await loadRoutes();
      await state.repo!.createUser({
        id: "requester-1",
        phone: "+64210000001",
        role: "requester",
      });
      await state.repo!.createUser({
        id: "requester-2",
        phone: "+64210000006",
        role: "requester",
      });
      await state.repo!.createUser({
        id: "requester-3",
        phone: "+64210000007",
        role: "requester",
      });
      const org = await createOrg("Kiwi Plumbing Ltd", "requester-1");
      await state.repo!.addOrganizationMember({
        orgId: org.id,
        userId: "requester-2",
        role: "member",
      });
      await state.repo!.addOrganizationMember({
        orgId: org.id,
        userId: "requester-3",
        role: "member",
      });
      // 授权只有 setOrganizationMemberPaymentLimit 一个入口（fake 与 PG
      // 同一口径：addOrganizationMember 不带授权）。
      expect(
        await state.repo!.setOrganizationMemberPaymentLimit(
          org.id,
          "requester-2",
          500_000,
        ),
      ).toBe(true);
      const cookie2 = await commitLogin(new Request("http://x/"), "requester-2");
      const cookie3 = await commitLogin(new Request("http://x/"), "requester-3");

      const authorized = await route.loader(
        loaderArgs({ Cookie: cookie2 }),
      );
      expect(authorized.organizations).toEqual([
        {
          id: org.id,
          name: "Kiwi Plumbing Ltd",
          hasPaymentMethod: false,
          isAdmin: false,
        },
      ]);

      const unauthorized = await route.loader(
        loaderArgs({ Cookie: cookie3 }),
      );
      expect(unauthorized.organizations).toEqual([]);
    });

    it("不属于任何 Organization 的用户拿到空列表", async () => {
      const { route, cookie } = await loginAs("requester-1", "+64210000001");

      const data = await route.loader(loaderArgs({ Cookie: cookie }));

      expect(data.organizations).toEqual([]);
    });

    it("成员关系只查一次（不随 Organization 总数增长，#1101）", async () => {
      const { route, cookie } = await loginAs("requester-1", "+64210000001");
      await createOrg("Kiwi Plumbing Ltd", "requester-1");
      const repo = state.repo!;
      let membershipCalls = 0;
      const original = repo.listOrganizationMembershipsForUser.bind(repo);
      repo.listOrganizationMembershipsForUser = async (userId) => {
        membershipCalls += 1;
        return original(userId);
      };

      await route.loader(loaderArgs({ Cookie: cookie }));

      expect(membershipCalls).toBe(1);
    });

    it("隐私：loader 数据（页面与 .data 请求同源）都不含 cus_ / pm_ / last4（网关已登记卡摘要时才断言）", async () => {
      const { route, cookie } = await loginAs("requester-1", "+64210000001");
      const org = await createOrg("Kiwi Plumbing Ltd", "requester-1");
      await bindPaymentMethod(org.id);

      const page = await route.loader(loaderArgs({ Cookie: cookie }));
      const dotData = await route.loader(
        loaderArgs({ Cookie: cookie }, "http://x/requester/jobs/new.data"),
      );

      // 先确认确实下发了 Organization（列表为空时断言会空过，#1101）。
      expect(page.organizations.length).toBeGreaterThan(0);
      expect(dotData.organizations.length).toBeGreaterThan(0);
      for (const payload of [page, dotData]) {
        const serialized = JSON.stringify(payload);
        expect(serialized).not.toContain("cus_");
        expect(serialized).not.toContain("pm_");
        expect(serialized).not.toContain("last4");
      }
    });
  });

  describe("action：intent=publish 带 onBehalfOf", () => {
    it("管理员选 Organization 发布：Job 的 requesterId 是 orgId、publishedBy 是本人，网关一个意图", async () => {
      const { route, cookie } = await loginAs("requester-1", "+64210000001");
      const org = await createOrg("Kiwi Plumbing Ltd", "requester-1");
      await bindPaymentMethod(org.id);
      const form = validForm();
      form.set("submissionToken", TOKEN);
      form.set("onBehalfOf", org.id);

      const response = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as Response;

      expect(response.status).toBe(302);
      const jobId = (response.headers.get("Location") ?? "").split("/").pop()!;
      const job = await state.repo!.getJob(jobId);
      expect(job?.requesterId).toBe(org.id);
      expect(job?.publishedBy).toBe("requester-1");
      // 离线扣款走 Organization 的付款方式：一个意图，且是离线路径的
      // processing（个人发布的意图是 requires_payment_method，dev 由
      // withInstantPayment 即时确认）。
      expect(state.gateway!.paymentIntents).toHaveLength(1);
      expect(state.gateway!.paymentIntents[0]?.jobId).toBe(jobId);
      expect(state.gateway!.paymentIntents[0]?.status).toBe("processing");
    });

    it("已授权的 Member 选 Organization 发布：同样落到 orgId 与本人", async () => {
      const { route, commitLogin } = await loadRoutes();
      await state.repo!.createUser({
        id: "requester-1",
        phone: "+64210000001",
        role: "requester",
      });
      await state.repo!.createUser({
        id: "requester-2",
        phone: "+64210000006",
        role: "requester",
      });
      const org = await createOrg("Kiwi Plumbing Ltd", "requester-1");
      await state.repo!.addOrganizationMember({
        orgId: org.id,
        userId: "requester-2",
        role: "member",
      });
      expect(
        await state.repo!.setOrganizationMemberPaymentLimit(
          org.id,
          "requester-2",
          500_000,
        ),
      ).toBe(true);
      await bindPaymentMethod(org.id);
      const cookie2 = await commitLogin(new Request("http://x/"), "requester-2");
      const form = validForm();
      form.set("submissionToken", TOKEN);
      form.set("onBehalfOf", org.id);

      const response = (await route.action(
        actionArgs(form, { Cookie: cookie2 }),
      )) as Response;

      expect(response.status).toBe(302);
      const jobId = (response.headers.get("Location") ?? "").split("/").pop()!;
      const job = await state.repo!.getJob(jobId);
      expect(job?.requesterId).toBe(org.id);
      expect(job?.publishedBy).toBe("requester-2");
    });

    it("空串按个人发布：requesterId 是本人、publishedBy 为空（#1434 验收）", async () => {
      const { route, cookie } = await loginAs("requester-1", "+64210000001");
      const org = await createOrg("Kiwi Plumbing Ltd", "requester-1");
      await bindPaymentMethod(org.id);
      const form = validForm();
      form.set("submissionToken", TOKEN);
      form.set("onBehalfOf", "");

      const response = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as Response;

      expect(response.status).toBe(302);
      const jobId = (response.headers.get("Location") ?? "").split("/").pop()!;
      const job = await state.repo!.getJob(jobId);
      expect(job?.requesterId).toBe("requester-1");
      expect(job?.publishedBy).toBeUndefined();
      expect(job?.requesterId).not.toBe(org.id);
    });

    // #1435：命令层的 403 / 400 / 409 不再冒成 500 页，回主表单给可读
    // 提示（orgError）；状态码照旧，不建 Job、不调网关，响应里没有
    // 付款方式 id（pm_）与 Customer id（cus_）。
    it("选了 Organization 但没绑付款方式：409、orgError=noPaymentMethod、不建 Job、网关没有意图", async () => {
      const { route, cookie } = await loginAs("requester-1", "+64210000001");
      const org = await createOrg("Kiwi Plumbing Ltd", "requester-1");
      const form = validForm();
      form.set("submissionToken", TOKEN);
      form.set("onBehalfOf", org.id);

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as unknown as { data: { orgError: string }; init: ResponseInit };

      expect(result.init.status).toBe(409);
      expect(result.data.orgError).toBe("noPaymentMethod");
      expect(JSON.stringify(result.data)).not.toContain("pm_");
      expect(JSON.stringify(result.data)).not.toContain("cus_");
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(state.gateway!.paymentIntents).toEqual([]);
    });

    it("令牌已落库且没绑付款方式：仍 409、orgError=noPaymentMethod，提示不被查库反推吞掉（#2006）", async () => {
      const { route, commitLogin } = await loadRoutes();
      await state.repo!.createUser({
        id: "requester-1",
        phone: "+64210000001",
        role: "requester",
      });
      await state.repo!.createUser({
        id: "requester-2",
        phone: "+64210000011",
        role: "requester",
      });
      const org = await createOrg("Kiwi Plumbing Ltd", "requester-1");
      // requester-2 先带同一个令牌以个人名义发布成功：令牌已经落库。
      const cookie2 = await commitLogin(new Request("http://x/"), "requester-2");
      const otherForm = validForm();
      otherForm.set("submissionToken", TOKEN);
      const first = (await route.action(
        actionArgs(otherForm, { Cookie: cookie2 }),
      )) as Response;
      expect(first.status).toBe(302);
      expect(await state.repo!.listJobs()).toHaveLength(1);

      // requester-1 拿同一个令牌、以没绑付款方式的 Organization 名义提交：
      // 命令层在建单之前先查绑定 → 409 带 reason=noPaymentMethod。路由按
      // reason 给可读提示——即使令牌查得到 Job（旧逻辑会照旧往外抛）。
      const cookie1 = await commitLogin(new Request("http://x/"), "requester-1");
      const form = validForm();
      form.set("submissionToken", TOKEN);
      form.set("onBehalfOf", org.id);
      const result = (await route.action(
        actionArgs(form, { Cookie: cookie1 }),
      )) as unknown as { data: { orgError: string }; init: ResponseInit };

      expect(result.init.status).toBe(409);
      expect(result.data.orgError).toBe("noPaymentMethod");
      // 没有为 requester-1 建新单，网关只有 requester-2 那一次发布建的意图。
      expect(await state.repo!.listJobs()).toHaveLength(1);
      expect(state.gateway!.paymentIntents).toHaveLength(1);
    });

    it("别人的 Organization：403、orgError=forbidden、不建 Job、网关没有意图", async () => {
      const { route, commitLogin } = await loadRoutes();
      await state.repo!.createUser({
        id: "requester-1",
        phone: "+64210000001",
        role: "requester",
      });
      await state.repo!.createUser({
        id: "requester-2",
        phone: "+64210000006",
        role: "requester",
      });
      const org1 = await createOrg("Kiwi Plumbing Ltd", "requester-1");
      await createOrg("Other Ltd", "requester-2");
      await bindPaymentMethod(org1.id);
      const cookie2 = await commitLogin(new Request("http://x/"), "requester-2");
      const form = validForm();
      form.set("submissionToken", TOKEN);
      form.set("onBehalfOf", org1.id);

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie2 }),
      )) as unknown as { data: { orgError: string }; init: ResponseInit };

      expect(result.init.status).toBe(403);
      expect(result.data.orgError).toBe("forbidden");
      expect(JSON.stringify(result.data)).not.toContain("pm_");
      expect(JSON.stringify(result.data)).not.toContain("cus_");
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(state.gateway!.paymentIntents).toEqual([]);
    });

    it("随便编的 UUID：403、orgError=forbidden、不建 Job、网关没有意图", async () => {
      const { route, cookie } = await loginAs("requester-1", "+64210000001");
      const form = validForm();
      form.set("submissionToken", TOKEN);
      form.set("onBehalfOf", randomUUID());

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as unknown as { data: { orgError: string }; init: ResponseInit };

      expect(result.init.status).toBe(403);
      expect(result.data.orgError).toBe("forbidden");
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(state.gateway!.paymentIntents).toEqual([]);
    });

    it("已授权 Member 超过单张上限：400、orgError=overLimit、不建 Job、网关没有意图（#1435 验收 1）", async () => {
      const { route, commitLogin } = await loadRoutes();
      await state.repo!.createUser({
        id: "requester-1",
        phone: "+64210000001",
        role: "requester",
      });
      await state.repo!.createUser({
        id: "requester-2",
        phone: "+64210000006",
        role: "requester",
      });
      const org = await createOrg("Kiwi Plumbing Ltd", "requester-1");
      await state.repo!.addOrganizationMember({
        orgId: org.id,
        userId: "requester-2",
        role: "member",
      });
      // 上限 $100：表单价 $150（15000 + Service Fee 780 = 15780 > 10000）。
      expect(
        await state.repo!.setOrganizationMemberPaymentLimit(
          org.id,
          "requester-2",
          10_000,
        ),
      ).toBe(true);
      await bindPaymentMethod(org.id);
      const cookie2 = await commitLogin(new Request("http://x/"), "requester-2");
      const form = validForm();
      form.set("submissionToken", TOKEN);
      form.set("onBehalfOf", org.id);

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie2 }),
      )) as unknown as { data: { orgError: string }; init: ResponseInit };

      expect(result.init.status).toBe(400);
      expect(result.data.orgError).toBe("overLimit");
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(state.gateway!.paymentIntents).toEqual([]);
    });

    it("授权在确认与提交之间被撤销：review 后撤授权再 publish，403、orgError=forbidden、不建 Job", async () => {
      const { route, commitLogin } = await loadRoutes();
      await state.repo!.createUser({
        id: "requester-1",
        phone: "+64210000001",
        role: "requester",
      });
      await state.repo!.createUser({
        id: "requester-2",
        phone: "+64210000006",
        role: "requester",
      });
      const org = await createOrg("Kiwi Plumbing Ltd", "requester-1");
      await state.repo!.addOrganizationMember({
        orgId: org.id,
        userId: "requester-2",
        role: "member",
      });
      expect(
        await state.repo!.setOrganizationMemberPaymentLimit(
          org.id,
          "requester-2",
          500_000,
        ),
      ).toBe(true);
      await bindPaymentMethod(org.id);
      const cookie2 = await commitLogin(new Request("http://x/"), "requester-2");

      // 第一步确认（review）：授权还在，返回 200。
      const reviewForm = validForm();
      reviewForm.set("intent", "review");
      reviewForm.set("submissionToken", TOKEN);
      reviewForm.set("onBehalfOf", org.id);
      const review = (await route.action(
        actionArgs(reviewForm, { Cookie: cookie2 }),
      )) as unknown as { init: ResponseInit };
      expect(review.init.status).toBe(200);

      // 确认之后授权被撤（paymentLimitCents 键没了 → 严格模式 403）。
      expect(
        await state.repo!.setOrganizationMemberPaymentLimit(
          org.id,
          "requester-2",
          null,
        ),
      ).toBe(true);

      const publishForm = validForm();
      publishForm.set("submissionToken", TOKEN);
      publishForm.set("onBehalfOf", org.id);
      const result = (await route.action(
        actionArgs(publishForm, { Cookie: cookie2 }),
      )) as unknown as { data: { orgError: string }; init: ResponseInit };

      expect(result.init.status).toBe(403);
      expect(result.data.orgError).toBe("forbidden");
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(state.gateway!.paymentIntents).toEqual([]);
    });

    it("别人的提交令牌以 Organization 名义提交：409 照旧往外抛，不冒充没绑付款方式（#1435 decided）", async () => {
      const { route, commitLogin } = await loadRoutes();
      await state.repo!.createUser({
        id: "requester-1",
        phone: "+64210000001",
        role: "requester",
      });
      await state.repo!.createUser({
        id: "requester-2",
        phone: "+64210000011",
        role: "requester",
      });
      const org = await createOrg("Kiwi Plumbing Ltd", "requester-1");
      await bindPaymentMethod(org.id);
      // requester-2 先带令牌 T 以个人名义发布成功。
      const cookie2 = await commitLogin(new Request("http://x/"), "requester-2");
      const otherForm = validForm();
      otherForm.set("submissionToken", TOKEN);
      const first = (await route.action(
        actionArgs(otherForm, { Cookie: cookie2 }),
      )) as Response;
      expect(first.status).toBe(302);
      expect((await state.repo!.listJobs()).map((job) => job.requesterId)).toEqual([
        "requester-2",
      ]);

      // requester-1 拿同一个 T、以自己的 Organization 名义提交：core 的
      // 归属比对不过 → 命令层 409；路由按令牌查得到 Job，照旧往外抛。
      const cookie1 = await commitLogin(new Request("http://x/"), "requester-1");
      const form = validForm();
      form.set("submissionToken", TOKEN);
      form.set("onBehalfOf", org.id);
      const caught = (await catchThrown(() =>
        route.action(actionArgs(form, { Cookie: cookie1 })),
      )) as { init: ResponseInit };

      expect(caught.init.status).toBe(409);
      // 没有为 requester-1 建新单，网关也只有 requester-2 那一个意图。
      expect(await state.repo!.listJobs()).toHaveLength(1);
      expect(state.gateway!.paymentIntents).toHaveLength(1);
    });

    it("带合法 onBehalfOf、缺 submissionToken：400、不建 Job、网关没有意图（#1434 验收）", async () => {
      const { route, cookie } = await loginAs("requester-1", "+64210000001");
      const org = await createOrg("Kiwi Plumbing Ltd", "requester-1");
      await bindPaymentMethod(org.id);
      const form = validForm();
      form.set("onBehalfOf", org.id);

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as unknown as {
        data: { errors: Record<string, string> };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data.errors.onBehalfOf).toBe("invalidOnBehalfOf");
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(state.gateway!.paymentIntents).toEqual([]);
    });

    // onBehalfOf 是不可信输入：合法值只认本人可发布列表里的 id，形状
    // 不对的每类都 400、不落库、不调网关（用例集来自
    // app/test/malicious-inputs.ts；空串在上面单独断言按个人发布）。
    async function expectInvalidOnBehalfOfRejected(value: string) {
      const { route, cookie } = await loginAs("requester-1", "+64210000001");
      const form = validForm();
      form.set("submissionToken", TOKEN);
      form.set("onBehalfOf", value);

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as unknown as {
        data: { errors: Record<string, string> };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data.errors.onBehalfOf).toBe("invalidOnBehalfOf");
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(state.gateway!.paymentIntents).toEqual([]);
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
    }

    const INVALID_TITLE =
      "→ 400、errors.onBehalfOf=invalidOnBehalfOf、不落库、网关没有意图";

    it.each(controlChars)(
      `onBehalfOf 控制字符 $label ${INVALID_TITLE}`,
      async ({ value }) => expectInvalidOnBehalfOfRejected(value),
    );

    it.each(slashBackslash)(
      `onBehalfOf 斜杠反斜杠 $label ${INVALID_TITLE}`,
      async ({ value }) => expectInvalidOnBehalfOfRejected(value),
    );

    it.each(nonAsciiLookalikes)(
      `onBehalfOf 非 ASCII 近形 $label ${INVALID_TITLE}`,
      async ({ value }) => expectInvalidOnBehalfOfRejected(value),
    );

    it.each(
      emptyAndLong.filter(({ label }) => !label.includes("空串")),
    )(
      `onBehalfOf 空白/超长 $label ${INVALID_TITLE}`,
      async ({ value }) => expectInvalidOnBehalfOfRejected(value),
    );
  });

  // 确认步骤的单张上限标记（#3722，PAY-027）：intent=review 按「价格 +
  // 平台服务费 + 支付手续费」合计与本人的单张上限现算 overLimit 布尔值，
  // 页面据此提示并禁用发布按钮；上限金额不下发（回包只有布尔值）。
  // 合计恰等于上限不算超；admin 与个人名义不标记。发布时的命令层拒绝
  // （上面 #1435 验收 1 的用例）保持不变，作为确认步骤的兜底。
  describe("action：intent=review 的单张上限标记（#3722）", () => {
    /** 授权 Member（上限 limit）+ 表单（默认 plumbing，可改价）。 */
    async function memberWithLimit(limit: number) {
      const { route, commitLogin } = await loadRoutes();
      await state.repo!.createUser({
        id: "requester-1",
        phone: "+64210000001",
        role: "requester",
      });
      await state.repo!.createUser({
        id: "requester-2",
        phone: "+64210000006",
        role: "requester",
      });
      const org = await createOrg("Kiwi Plumbing Ltd", "requester-1");
      await state.repo!.addOrganizationMember({
        orgId: org.id,
        userId: "requester-2",
        role: "member",
      });
      expect(
        await state.repo!.setOrganizationMemberPaymentLimit(
          org.id,
          "requester-2",
          limit,
        ),
      ).toBe(true);
      const cookie2 = await commitLogin(new Request("http://x/"), "requester-2");
      return { route, org, cookie2 };
    }

    function reviewFormWith(price: string, onBehalfOf?: string) {
      const form = validForm();
      form.set("intent", "review");
      form.set("price", price);
      // Organization 名义必须带提交令牌（缺令牌的 400 另有用例锁住）。
      form.set("submissionToken", TOKEN);
      if (onBehalfOf !== undefined) {
        form.set("onBehalfOf", onBehalfOf);
      }
      return form;
    }

    it("合计超上限（上限 50000、合计 50712）：review 返回 overLimit: true，不建 Job、网关没有意图，上限金额不下发", async () => {
      const { route, org, cookie2 } = await memberWithLimit(50_000);
      // plumbing 跟随全局（500/0 + 270/30）：价 47000 → Service Fee 2350、
      // 基数 49350 → 手续费 round(1332.45) + 30 = 1362，合计 50712 > 50000。
      const result = (await route.action(
        actionArgs(reviewFormWith("470", org.id), { Cookie: cookie2 }),
      )) as unknown as {
        data: { overLimit: boolean; review: Record<string, string> };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(200);
      expect(result.data.overLimit).toBe(true);
      // 确认步骤照常带回原值（超限只是标记，不是拒绝）。
      expect(result.data.review.price).toBe("470");
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(state.gateway!.paymentIntents).toEqual([]);
      // 上限金额不下发浏览器：回包里只有布尔值，没有上限字段。
      expect(JSON.stringify(result.data)).not.toContain("paymentLimitCents");
    });

    it("合计恰等于上限（50000）：不标记 overLimit", async () => {
      const { route, org, cookie2 } = await memberWithLimit(50_000);
      // 价 46339 → Service Fee round(2316.95) = 2317、基数 48656 →
      // 手续费 round(1313.712) + 30 = 1344，合计恰好 50000 = 上限。
      const result = (await route.action(
        actionArgs(reviewFormWith("463.39", org.id), { Cookie: cookie2 }),
      )) as unknown as { data: { overLimit: boolean }; init: ResponseInit };

      expect(result.init.status).toBe(200);
      expect(result.data.overLimit).toBe(false);
      expect(await state.repo!.listJobs()).toEqual([]);
    });

    it("Organization admin（不限额）：不标记 overLimit", async () => {
      const { route, commitLogin } = await loadRoutes();
      await state.repo!.createUser({
        id: "requester-1",
        phone: "+64210000001",
        role: "requester",
      });
      const org = await createOrg("Kiwi Plumbing Ltd", "requester-1");
      const cookie1 = await commitLogin(new Request("http://x/"), "requester-1");

      const result = (await route.action(
        actionArgs(reviewFormWith("470", org.id), { Cookie: cookie1 }),
      )) as unknown as { data: { overLimit: boolean }; init: ResponseInit };

      expect(result.init.status).toBe(200);
      expect(result.data.overLimit).toBe(false);
    });

    it("个人名义（即使本人有上限）：不标记 overLimit", async () => {
      const { route, cookie2 } = await memberWithLimit(50_000);

      const result = (await route.action(
        actionArgs(reviewFormWith("470"), { Cookie: cookie2 }),
      )) as unknown as { data: { overLimit: boolean }; init: ResponseInit };

      expect(result.init.status).toBe(200);
      expect(result.data.overLimit).toBe(false);
    });
  });

  // 确认步骤的 Organization 授权校验（#3755，JOB-005，ADR 0007 / 0010）：
  // 填表期间授权被撤（移出 Organization 或上限键没了）时，进确认步骤就
  // 返回 Post 路径同一个 403（orgError=forbidden），不退回个人名义、不建
  // Job；仍有授权时照常进入，个人名义不受影响。Post 时命令层照旧复核。
  describe("action：intent=review 的 Organization 授权校验（#3755）", () => {
    /** 建好 Organization（requester-1 是 admin）与 Member requester-2，
     * 绑付款方式并给 requester-2 授权（上限键在），返回登录态。 */
    async function orgWithAuthorizedMember() {
      const { route, commitLogin } = await loadRoutes();
      await state.repo!.createUser({
        id: "requester-1",
        phone: "+64210000001",
        role: "requester",
      });
      await state.repo!.createUser({
        id: "requester-2",
        phone: "+64210000006",
        role: "requester",
      });
      const org = await createOrg("Kiwi Plumbing Ltd", "requester-1");
      await state.repo!.addOrganizationMember({
        orgId: org.id,
        userId: "requester-2",
        role: "member",
      });
      expect(
        await state.repo!.setOrganizationMemberPaymentLimit(
          org.id,
          "requester-2",
          500_000,
        ),
      ).toBe(true);
      await bindPaymentMethod(org.id);
      const cookie2 = await commitLogin(new Request("http://x/"), "requester-2");
      return { route, org, cookie2 };
    }

    /** Organization 名义的确认步骤表单：必带提交令牌（缺令牌的 400
     * 另有用例锁住）。 */
    function reviewFormAsOrg(orgId: string): FormData {
      const form = validForm();
      form.set("intent", "review");
      form.set("submissionToken", TOKEN);
      form.set("onBehalfOf", orgId);
      return form;
    }

    it.each([
      {
        label: "被移出 Organization",
        revoke: async (orgId: string) => {
          expect(
            await state.repo!.removeOrganizationMember(orgId, "requester-2"),
          ).toBe("removed");
        },
      },
      {
        label: "授权被撤（上限键没了）",
        revoke: async (orgId: string) => {
          expect(
            await state.repo!.setOrganizationMemberPaymentLimit(
              orgId,
              "requester-2",
              null,
            ),
          ).toBe(true);
        },
      },
    ])(
      "$label：review 提交返回 403、orgError=forbidden，不进确认步骤、不退回个人名义、不建 Job",
      async ({ revoke }) => {
        const { route, org, cookie2 } = await orgWithAuthorizedMember();
        await revoke(org.id);

        const result = (await route.action(
          actionArgs(reviewFormAsOrg(org.id), { Cookie: cookie2 }),
        )) as unknown as {
          data: { orgError: string };
          init: ResponseInit;
        };

        expect(result.init.status).toBe(403);
        expect(result.data.orgError).toBe("forbidden");
        // 主表单形状（orgError + 回填值），不是确认步骤的 { review }。
        expect(result.data).not.toHaveProperty("review");
        expect(await state.repo!.listJobs()).toEqual([]);
        expect(state.gateway!.paymentIntents).toEqual([]);
      },
    );

    it("仍有授权时 review 照常进入：返回 { review }（200），不建 Job", async () => {
      const { route, org, cookie2 } = await orgWithAuthorizedMember();

      const result = (await route.action(
        actionArgs(reviewFormAsOrg(org.id), { Cookie: cookie2 }),
      )) as unknown as {
        data: { review: Record<string, string> };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(200);
      expect(result.data.review.price).toBe("150");
      expect(await state.repo!.listJobs()).toEqual([]);
      expect(state.gateway!.paymentIntents).toEqual([]);
    });

    it.each([
      { label: "不带 onBehalfOf", onBehalfOf: undefined },
      { label: "空串 onBehalfOf（个人名义选项）", onBehalfOf: "" },
    ])(
      "$label：个人名义 review 不受影响，照常进入（200）",
      async ({ onBehalfOf }) => {
        const { route, cookie2 } = await orgWithAuthorizedMember();

        const form = validForm();
        form.set("intent", "review");
        form.set("submissionToken", TOKEN);
        if (onBehalfOf !== undefined) {
          form.set("onBehalfOf", onBehalfOf);
        }
        const result = (await route.action(
          actionArgs(form, { Cookie: cookie2 }),
        )) as unknown as {
          data: { review: Record<string, string> };
          init: ResponseInit;
        };

        expect(result.init.status).toBe(200);
        expect(result.data.review.price).toBe("150");
        // 建了 Organization 也没按它算：确认步骤仍是个人名义。
        expect(result.data.review.onBehalfOf).toBe("");
        expect(await state.repo!.listJobs()).toEqual([]);
        expect(state.gateway!.paymentIntents).toEqual([]);
      },
    );
  });

  // 拒绝与扣款失败的可读提示（#1435，#1128 验收 2 + 追加第 2 条）：三种
  // 扣款失败（发卡行拒绝、要求验证、网关抛错）都回 402 与同一条提示的
  // 数据（orgPaymentFailed），不跳转、不 500；响应与日志里没有网关的
  // declineCode 原文和错误消息。个人发布的行为不变（照旧往外抛）。
  describe("扣款失败与个人发布不变（#1435）", () => {
    /** 建好带付款方式的 Organization 并以管理员登录。 */
    async function loginOrgAdmin() {
      const { route, cookie } = await loginAs("requester-1", "+64210000001");
      const org = await createOrg("Kiwi Plumbing Ltd", "requester-1");
      await bindPaymentMethod(org.id);
      return { route, cookie, org };
    }

    function orgForm(orgId: string): FormData {
      const form = validForm();
      form.set("submissionToken", TOKEN);
      form.set("onBehalfOf", orgId);
      return form;
    }

    /** 断言 402 结果的公共部分：状态、标志、回填、隐私、Job 与日志。
     * expectedLog 由调用方按查回的 jobId 拼出完整固定文案（比对全文与
     * 调用次数，#1096）；secrets 是这次失败里网关侧的敏感原文。 */
    async function expectOrgPaymentFailed(
      expectedLog: (jobId: string) => string,
      secrets: string[],
    ) {
      const { route, cookie, org } = await loginOrgAdmin();
      const errorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      try {
        const result = (await route.action(
          actionArgs(orgForm(org.id), { Cookie: cookie }),
        )) as unknown as {
          data: {
            orgPaymentFailed: boolean;
            values: Record<string, string>;
          };
          init: ResponseInit;
        };

        // 不跳转：402 带数据回主表单。
        expect(result.init.status).toBe(402);
        expect(result.data.orgPaymentFailed).toBe(true);
        // 回填：用户填过的内容还在（重试不用重填）。
        expect(result.data.values.title).toBe("Garden tidy-up");
        // 响应体只有布尔标志与用户自己填的值：网关的 declineCode 原文、
        // 错误消息、付款方式 id（pm_）、Customer id（cus_）都不出现。
        const serialized = JSON.stringify(result.data);
        for (const secret of secrets) {
          expect(serialized).not.toContain(secret);
        }
        expect(serialized).not.toContain("pm_");
        expect(serialized).not.toContain("cus_");
        // Job 已被 core 结成 paymentFailed，没有第二条（没跳详情页的
        // 原因：对 Worker 按不存在处理的单不该被当成发布成功）。
        const jobs = await state.repo!.listJobs();
        expect(jobs).toHaveLength(1);
        expect(jobs[0]?.status).toBe("paymentFailed");
        // 日志恰好一条，完整固定文案只带 jobId（与状态或错误名）。
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith(expectedLog(jobs[0]!.id));
      } finally {
        errorSpy.mockRestore();
      }
    }

    it("发卡行拒绝：402、orgPaymentFailed，日志只带 jobId 与 paymentFailed，declineCode 不出门", async () => {
      state.gateway!.declineNextOffSessionPayment("generic_decline");
      await expectOrgPaymentFailed(
        (jobId) => `org publish failed ${jobId}: paymentFailed`,
        ["generic_decline"],
      );
    });

    it("要求验证：402、orgPaymentFailed，同一提示，authentication_required 不出门", async () => {
      state.gateway!.requireActionNextOffSessionPayment();
      await expectOrgPaymentFailed(
        (jobId) => `org publish failed ${jobId}: paymentFailed`,
        ["authentication_required"],
      );
    });

    it("网关抛错：402、orgPaymentFailed，错误消息与 pm_/cus_ 不出门，日志只带 jobId 与错误名", async () => {
      state.gateway!.failNextPaymentIntent();
      await expectOrgPaymentFailed(
        (jobId) => `org publish failed ${jobId}: Error`,
        ["payment gateway createPaymentIntent failed"],
      );
    });

    it("网关抛错且结单失败（Job 停在 pendingPayment）：不回 402、不换令牌，跳详情页看真实状态", async () => {
      const { route, cookie, org } = await loginOrgAdmin();
      state.gateway!.failNextPaymentIntent();
      // core 的 failAfterGatewayError 吞掉结单错误：Job 留在 pendingPayment，
      // 意图可能其实已扣成、之后由 webhook 推成 open——这时说「没有发布」
      // 会诱导用户重试、重复扣款。
      const settleSpy = vi
        .spyOn(state.repo!, "settleJobPayment")
        .mockRejectedValueOnce(new Error("db down"));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const form = orgForm(org.id);

        const response = (await route.action(
          actionArgs(form, { Cookie: cookie }),
        )) as Response;

        const jobs = await state.repo!.listJobs();
        expect(jobs).toHaveLength(1);
        expect(jobs[0]?.status).toBe("pendingPayment");
        expect(response.status).toBe(302);
        expect(response.headers.get("Location")).toBe(
          `/requester/jobs/${jobs[0]!.id}`,
        );
      } finally {
        settleSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });

    it("Organization 名义建单前出错（没落库、没扣款）：照常往外抛，不伪装成扣款失败", async () => {
      const { route, cookie, org } = await loginOrgAdmin();
      const saveSpy = vi
        .spyOn(state.repo!, "saveJobAwaitingPayment")
        .mockRejectedValueOnce(new Error("db down"));
      try {
        const form = orgForm(org.id);

        const caught = (await catchThrown(() =>
          route.action(actionArgs(form, { Cookie: cookie })),
        )) as unknown;

        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toBe("db down");
        expect(await state.repo!.listJobs()).toHaveLength(0);
      } finally {
        saveSpy.mockRestore();
      }
    });

    it("402 分支按令牌反推时查库抛错：不 500、不回 402，跳 /requester/jobs 看真实状态；日志固定文案只带两个错误名（#2006）", async () => {
      const { route, cookie, org } = await loginOrgAdmin();
      // 网关抛错：core 已把 Job 结成 paymentFailed、建了一个意图；路由
      // 进 402 分支要按令牌反推 Job 状态，这次让查库自己挂掉。
      state.gateway!.failNextPaymentIntent();
      const lookupSpy = vi
        .spyOn(state.repo!, "findJobBySubmissionToken")
        .mockRejectedValue(new TypeError("db down"));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const response = (await route.action(
          actionArgs(orgForm(org.id), { Cookie: cookie }),
        )) as Response;

        // 不 500、也不回 402（402 会换新令牌，用户重试可能再扣一次）：
        // 跳列表页让用户看 Job 的真实状态。
        expect(response.status).toBe(302);
        expect(response.headers.get("Location")).toBe("/requester/jobs");
        // 日志恰好一条，完整固定文案只带网关错误名与查库错误名，不含
        // 查库错误的 message（比对全文与调用次数，#1096）。
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith(
          "org publish lookup failed: Error / TypeError",
        );
        // 没有新建第二个付款意图：网关在建意图时就抛了（一个意图都没有），
        // 查库失败跳列表也没有替用户重试再建。
        expect(state.gateway!.paymentIntents).toHaveLength(0);
        const jobs = await state.repo!.listJobs();
        expect(jobs).toHaveLength(1);
        expect(jobs[0]?.status).toBe("paymentFailed");
      } finally {
        lookupSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });

    it("个人发布网关抛错：照旧往外抛（不走 402 提示，#1435 不改个人路径）", async () => {
      const { route, cookie } = await loginOrgAdmin();
      state.gateway!.failNextPaymentIntent();
      const form = validForm();
      form.set("submissionToken", TOKEN);

      const caught = (await catchThrown(() =>
        route.action(actionArgs(form, { Cookie: cookie })),
      )) as unknown;

      // 网关的错误原样冒出去（路由层不吞），和 403 的处理同一条路。
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe(
        "payment gateway createPaymentIntent failed",
      );
      // core 的个人路径也把单结成了 paymentFailed（行为不变），路由只是
      // 不替个人发布兜底。
      const jobs = await state.repo!.listJobs();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.status).toBe("paymentFailed");
    });

    // #3415：路由测试 mock 掉 marketplace.server、直接用假网关，不经过
    // 真实分支的限流退避装饰器（withCreateIntentRetry 只包真实 Stripe
    // 网关），所以注入 1 次 GatewayRateLimitedError 就等于「重试仍失败」。
    it("个人发布网关限流（重试仍失败）：503 与 paymentBusy 回主表单，原因 rate_limited，网关细节不出门（#3415）", async () => {
      const { route, cookie } = await loginOrgAdmin();
      state.gateway!.failNextPaymentIntents(
        1,
        new GatewayRateLimitedError(),
      );
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const form = validForm();
      form.set("submissionToken", TOKEN);
      try {
        const result = (await route.action(
          actionArgs(form, { Cookie: cookie }),
        )) as unknown as {
          data: {
            paymentBusy: boolean;
            values: Record<string, string>;
          };
          init: ResponseInit;
        };

        // 不跳转：503 带数据回主表单（不是 500 页）。
        expect(result.init.status).toBe(503);
        expect(result.data.paymentBusy).toBe(true);
        // 回填：用户填过的内容还在（重试不用重填）。
        expect(result.data.values.title).toBe("Garden tidy-up");
        // 响应体只有布尔标志与用户自己填的值：网关的固定 message（含
        // "rate limited"）、pm_、cus_ 都不出现。
        const serialized = JSON.stringify(result.data);
        expect(serialized).not.toContain("rate limited");
        expect(serialized).not.toContain("pm_");
        expect(serialized).not.toContain("cus_");
        // Job 恰好 1 条，core 已结成 paymentFailed。
        const jobs = await state.repo!.listJobs();
        expect(jobs).toHaveLength(1);
        expect(jobs[0]?.status).toBe("paymentFailed");
        // 失败原因写入具体机器码（本票验收 1）。
        const payment = await state.repo!.getJobPayment(jobs[0]!.id);
        expect(payment?.failureReason).toBe("rate_limited");
        // 日志恰好一条，完整固定文案只带 jobId 与错误名（#1096），不带
        // 网关 message。
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith(
          `personal publish failed ${jobs[0]!.id}: GatewayRateLimitedError`,
        );
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("个人发布限流且结单失败（Job 停在 pendingPayment）：不回 503、不换令牌，跳详情页看真实状态（#3415）", async () => {
      const { route, cookie } = await loginOrgAdmin();
      state.gateway!.failNextPaymentIntents(
        1,
        new GatewayRateLimitedError(),
      );
      // core 的 failAfterGatewayError 吞掉结单错误：Job 留在 pendingPayment，
      // 换新令牌重试会再建一张单——跳详情页看真实状态。
      const settleSpy = vi
        .spyOn(state.repo!, "settleJobPayment")
        .mockRejectedValueOnce(new Error("db down"));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const form = validForm();
        form.set("submissionToken", TOKEN);

        const response = (await route.action(
          actionArgs(form, { Cookie: cookie }),
        )) as Response;

        const jobs = await state.repo!.listJobs();
        expect(jobs).toHaveLength(1);
        expect(jobs[0]?.status).toBe("pendingPayment");
        expect(response.status).toBe(302);
        expect(response.headers.get("Location")).toBe(
          `/requester/jobs/${jobs[0]!.id}`,
        );
      } finally {
        settleSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });

    it("个人发布限流且按令牌查库抛错：不 500、不回 503，跳 /requester/jobs；日志固定文案只带两个错误名（#3415）", async () => {
      const { route, cookie } = await loginOrgAdmin();
      state.gateway!.failNextPaymentIntents(
        1,
        new GatewayRateLimitedError(),
      );
      const lookupSpy = vi
        .spyOn(state.repo!, "findJobBySubmissionToken")
        .mockRejectedValue(new TypeError("db down"));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const form = validForm();
        form.set("submissionToken", TOKEN);

        const response = (await route.action(
          actionArgs(form, { Cookie: cookie }),
        )) as Response;

        expect(response.status).toBe(302);
        expect(response.headers.get("Location")).toBe("/requester/jobs");
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith(
          "personal publish lookup failed: GatewayRateLimitedError / TypeError",
        );
        // 没有替用户重试再建：仍只有这 1 张失败单。
        expect(await state.repo!.listJobs()).toHaveLength(1);
      } finally {
        lookupSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });

    // 提交令牌（本票验收 3）：React Router 在 action 返回 4xx / 402 后默认
    // 不重跑 loader，主表单会沿用失败那次的令牌——shouldRevalidate 对带
    // orgError / orgPaymentFailed 的结果强制重跑，令牌换成 loader 新值，
    // 重试才不会被令牌去重挡下。普通 400（表单字段错误）维持默认。
    // #3415：503 的 paymentBusy 同理——503 默认也不重跑 loader，不换令牌
    // 重试会被令牌去重挡下（按令牌查回的是失败那张单，跳详情页发不出）。
    it("shouldRevalidate：结果带 orgError 或 orgPaymentFailed 或 paymentBusy 时返回 true，普通 400 维持默认", async () => {
      const { route } = await loginOrgAdmin();
      const base = {
        currentUrl: new URL("http://x/requester/jobs/new"),
        nextUrl: new URL("http://x/requester/jobs/new"),
        currentParams: {},
        nextParams: {},
        formAction: "/requester/jobs/new",
        defaultShouldRevalidate: false,
      } as Parameters<typeof route.shouldRevalidate>[0];

      expect(
        route.shouldRevalidate({
          ...base,
          actionResult: { orgError: "forbidden" },
        }),
      ).toBe(true);
      expect(
        route.shouldRevalidate({
          ...base,
          actionResult: { orgPaymentFailed: true },
        }),
      ).toBe(true);
      expect(
        route.shouldRevalidate({
          ...base,
          actionResult: { paymentBusy: true },
        }),
      ).toBe(true);
      // 普通 400 的形状（errors + values，没有 org 键）不强制重跑。
      expect(
        route.shouldRevalidate({
          ...base,
          actionResult: { errors: { title: "tooLong" }, values: {} },
        }),
      ).toBe(false);
    });

    it("失败后 loader 重发新令牌：新令牌重试新建 Job、重新扣款（paymentIntents 2 条）", async () => {
      const { route, cookie, org } = await loginOrgAdmin();
      state.gateway!.declineNextOffSessionPayment("generic_decline");

      // 第一次提交被拒：402 回主表单，令牌仍是失败那次用的 T。
      const first = (await route.action(
        actionArgs(orgForm(org.id), { Cookie: cookie }),
      )) as unknown as { init: ResponseInit };
      expect(first.init.status).toBe(402);

      // 失败返回后框架重跑 loader（shouldRevalidate 已断言会放行）：
      // 重试带重发的令牌。
      const reloaded = await route.loader(
        loaderArgs({ Cookie: cookie }),
      );

      // 拒绝旋钮只作用一次：新令牌的第二次提交成功——新建一张 Job
      //（第一次那张 paymentFailed 仍在），网关共两个意图（重新扣款）。
      const retryForm = orgForm(org.id);
      retryForm.set("submissionToken", reloaded.submissionToken);
      const retry = (await route.action(
        actionArgs(retryForm, { Cookie: cookie }),
      )) as Response;
      expect(retry.status).toBe(302);
      const jobs = await state.repo!.listJobs();
      expect(jobs).toHaveLength(2);
      expect(state.gateway!.paymentIntents).toHaveLength(2);
      // 重定向去的是新单：open、requesterId 是 Organization；旧单仍是
      // paymentFailed。
      const retryJobId = (retry.headers.get("Location") ?? "").split("/").pop()!;
      expect(jobs.find((job) => job.id === retryJobId)?.status).toBe("open");
      expect(jobs.find((job) => job.id === retryJobId)?.requesterId).toBe(org.id);
      expect(
        jobs.find((job) => job.id !== retryJobId)?.status,
      ).toBe("paymentFailed");
    });

    it("402 后用同一令牌重试不产生新意图：仍是 402，paymentIntents 1 条、该 Requester 只有 1 张 Job", async () => {
      const { route, cookie, org } = await loginOrgAdmin();
      state.gateway!.declineNextOffSessionPayment("generic_decline");

      // 第一次提交被拒：402 回主表单。
      const first = (await route.action(
        actionArgs(orgForm(org.id), { Cookie: cookie }),
      )) as unknown as { init: ResponseInit };
      expect(first.init.status).toBe(402);

      // 拒绝旋钮只作用一次：同一令牌的第二次提交在存储侧撞唯一索引，
      // core 按归属查回已有的 paymentFailed 单直接返回、不再调网关，
      // 路由照旧回 402（不是跳详情页）。
      const retry = (await route.action(
        actionArgs(orgForm(org.id), { Cookie: cookie }),
      )) as unknown as { init: ResponseInit };
      expect(retry.init.status).toBe(402);

      // 重试没有再扣一次款、也没有多建一张单。
      expect(state.gateway!.paymentIntents).toHaveLength(1);
      const orgJobs = (await state.repo!.listJobs()).filter(
        (job) => job.requesterId === org.id,
      );
      expect(orgJobs).toHaveLength(1);
      expect(orgJobs[0]?.status).toBe("paymentFailed");
    });

    it("以 Organization 名义提交时，字段拒绝仍走 400 errors（没有 orgError / orgPaymentFailed）", async () => {
      // 已绑付款方式：字段拒绝发生在扣款之前，不能被当成扣款失败或
      // 「没绑付款方式」处理。
      const { route, cookie, org } = await loginOrgAdmin();
      const form = orgForm(org.id);
      form.set("date", "2027-01-09");

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as unknown as {
        data: {
          errors: Record<string, string>;
          orgError?: string;
          orgPaymentFailed?: boolean;
        };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data.errors).toEqual({ start: "startInPast" });
      expect(result.data.orgError).toBeUndefined();
      expect(result.data.orgPaymentFailed).toBeUndefined();
      expect(state.gateway!.paymentIntents).toEqual([]);
      expect(await state.repo!.listJobs()).toEqual([]);
    });
  });
});

// 费率排期在确认页停留期间生效（#3425，ADR 0033 第 5 条发单快照）：
// 确认页展示的费用（quotedServiceFee / quotedPaymentFee，分）与发布时
// 按生效费率重算的不一致时拦下发布，回确认页提示并展示新金额，不建
// Job、不扣款；一致或缺字段照旧发布。金额口径与 Core 快照一致。
describe("/requester/jobs/new action：费率排期在确认页停留期间生效（#3425）", () => {
  async function loginRequester() {
    const { route, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { route, cookie };
  }

  /** 排期基点：确认页展示与提交都拨在这条时间线上（只 fake Date）。 */
  const BASE = Date.parse("2026-12-30T00:00:00.000Z");

  /** 追加一条 BASE+60s 生效的排期：Service Fee 10% + $0（支付手续费不动）。 */
  async function scheduleTenPercent() {
    await state.repo!.appendFeeRateSchedule({
      effectiveFrom: new Date(BASE + 60_000),
      rates: {
        serviceFee: { bps: 1000, fixed: 0 },
        paymentFee: { bps: 270, fixed: 30 },
      },
      createdAt: new Date(BASE),
    });
  }

  /** validForm 的价格 150（15000 分）在新旧费率下的两项费用与合计。 */
  const OLD_QUOTED = { serviceFeeCents: 750, paymentFeeCents: 455 };
  const NEW_QUOTED = { serviceFeeCents: 1500, paymentFeeCents: 476 };

  function formWithQuoted(
    quoted: { serviceFeeCents: number; paymentFeeCents: number } | undefined,
    token?: string,
  ): FormData {
    const form = validForm();
    if (quoted !== undefined) {
      form.set("quotedServiceFee", String(quoted.serviceFeeCents));
      form.set("quotedPaymentFee", String(quoted.paymentFeeCents));
    }
    if (token !== undefined) {
      form.set("submissionToken", token);
    }
    return form;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("确认页带旧金额 publish：200 {review, feeRatesChanged}，不建 Job、不扣款、不记账，submissionToken 沿用（验收标准 1）", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(BASE);
    const { route, cookie } = await loginRequester();
    const token = randomUUID();
    await scheduleTenPercent();
    // 推过生效时刻：服务端 publish 比对时新费率已生效。
    vi.setSystemTime(BASE + 120_000);

    const result = (await route.action(
      actionArgs(formWithQuoted(OLD_QUOTED, token), { Cookie: cookie }),
    )) as unknown as {
      data: {
        review?: Record<string, string>;
        feeRatesChanged?: boolean;
        errors?: Record<string, string>;
      };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(200);
    expect(result.data.feeRatesChanged).toBe(true);
    // 回确认页：带表单值重渲染（loader 重跑后按新费率展示新金额），
    // 不是错误回填（errors 通道）也不是重定向。
    expect(result.data.errors).toBeUndefined();
    expect(result.data.review?.price).toBe("150");
    // 被拦下的确认页沿用提交时的令牌（loader 重跑换新令牌会让服务端
    // 去重对不上，#1433）。
    expect(result.data.review?.submissionToken).toBe(token);
    expect(state.gateway!.paymentIntents).toEqual([]);
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  it("带新金额 publish：照常 302 发布，快照与扣款按新费率（1500 / 476，合计 16976）（验收标准 1）", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(BASE);
    const { route, cookie } = await loginRequester();
    await scheduleTenPercent();
    vi.setSystemTime(BASE + 120_000);

    const response = (await route.action(
      actionArgs(formWithQuoted(NEW_QUOTED), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop()!;
    const job = await state.repo!.getJob(jobId);
    // 收费仍由 Core 按快照算：快照是排期生效后的费率。
    expect(job?.category?.serviceFeeRate).toEqual({ bps: 1000, fixed: 0 });
    const payment = await state.repo!.getJobPayment(jobId);
    expect(payment?.price).toBe(15_000);
    expect(payment?.fee).toBe(1_500);
    expect(payment?.paymentFee).toBe(476);
    expect(state.gateway!.paymentIntents[0]?.amount).toBe(16_976);
    // 账本三笔：Secured Amount、FEE、PAYMENT_FEE（为 0 不写，这里非 0）。
    const entries = (await state.repo!.listLedgerEntries()).filter(
      (entry) => entry.jobId === jobId,
    );
    expect(entries.map((entry) => entry.to)).toEqual([
      `SECURED:${jobId}`,
      "FEE",
      "PAYMENT_FEE",
    ]);
    expect(entries[1]?.amount).toBe(1_500);
    expect(entries[2]?.amount).toBe(476);
  });

  it("金额一致（无排期变化）publish：照常 302，不拦（引用值只用于比对）", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(BASE);
    const { route, cookie } = await loginRequester();

    const response = (await route.action(
      actionArgs(formWithQuoted(OLD_QUOTED), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    expect((await state.repo!.listJobs()).length).toBe(1);
    expect(state.gateway!.paymentIntents[0]?.amount).toBe(15_000 + 750 + 455);
  });

  it("缺 quoted 字段时照旧发布（排期已生效也放行，兼容旧确认页与已有用例）", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(BASE);
    const { route, cookie } = await loginRequester();
    await scheduleTenPercent();
    vi.setSystemTime(BASE + 120_000);

    const response = (await route.action(
      actionArgs(formWithQuoted(undefined), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const jobId = (response.headers.get("Location") ?? "").split("/").pop()!;
    const payment = await state.repo!.getJobPayment(jobId);
    // 没有引用值可比对，照旧按当时费率发布。
    expect(payment?.fee).toBe(1_500);
  });

  it.each(allMaliciousStrings)(
    "quoted 字段是恶意字符串（$label）：跳过比对照常发布，不 500 不拦截",
    async ({ value }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(BASE);
      const { route, cookie } = await loginRequester();
      await scheduleTenPercent();
      vi.setSystemTime(BASE + 120_000);
      // 一个字段放恶意值、另一个放合法旧值：任一非法就整体跳过比对。
      const form = validForm();
      form.set("quotedServiceFee", value);
      form.set("quotedPaymentFee", String(OLD_QUOTED.paymentFeeCents));

      const response = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as Response;

      expect(response.status).toBe(302);
      expect((await state.repo!.listJobs()).length).toBe(1);
    },
  );

  it("quoted 合法但 Category 已停用：400 categoryUnavailable，不建 Job、不扣款（比对让位给 Core 的拒绝）", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(BASE);
    const { route, cookie } = await loginRequester();
    const plumbing = (await state.repo!.getCategory("plumbing"))!;
    await state.repo!.saveCategory({ ...plumbing, active: false });

    const result = (await route.action(
      actionArgs(formWithQuoted(OLD_QUOTED), { Cookie: cookie }),
    )) as unknown as {
      data: { errors: Record<string, string> };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.categoryId).toBe("categoryUnavailable");
    expect(await state.repo!.listJobs()).toEqual([]);
    expect(state.gateway!.paymentIntents).toEqual([]);
  });
});
