// /worker/jobs/:jobId 的 loader / action 契约（#235）：loader 角色门禁
//（未登录 302、Requester 403，布局与页面 loader 并行跑，本页自己挡）、字段
// 逐个下发（taken 由 Job status 推出，被抢后 true）；action 抢单——先挡
// 跨站 POST 再 requireRole，不存在的 404；抢走成功 return redirect 到
// /worker/assignments/<id>；别人先抢（或并发后到）时 Core 抛的是普通
// Error（app/core/marketplace.ts 的 grab），catch 后重读 Job 判 status：
// 非 open 返回 409 + taken，不按消息字符串匹配、不冒 500。#483 起 Grab
// 限制的拒绝走 isGrabRejectedError 分支：409 + grabRejected 原因码
//（Time Window 重叠 / Tier 并发上限），页面请求与 .data 请求同价。
// mock 夹具见 app/test/worker-routes.ts（写法源自
// app/routes/requester.jobs.new.test.ts / requester.jobs.$jobId.test.ts）。
import type { ShouldRevalidateFunctionArgs } from "react-router";
import { createRoutesStub } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { Route } from "./+types/worker.jobs.$jobId";
import type { Route as JobsRoute } from "./+types/worker.jobs";
import { preconditionOf } from "../core/marketplace/shared";
import type { Marketplace } from "../core/marketplace";
import { alertTexts } from "../test/markup";
import { DEFAULT_TIER_RULES } from "../core/tier";
import { roundDistanceKm } from "../core/distance-rounding";
import { haversineKm } from "../core/geo";
import { lookupSuburb } from "../core/nz-suburbs";
import type { Assignment, Job } from "../core/ports";
import {
  InMemoryTranslationCache,
  RecordingTranslator,
} from "../core/fakes/translation";
import type { Translator } from "../core/ports";
import type {
  TranslateContent,
  TranslateContentMany,
} from "../core/translation";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  catchThrown,
  resetWorkerRouteState,
  seedVerifiedIdentity,
  saveWorkerProfileFixture,
  seedBadFaithFlag,
  seedClaimedAssignment,
  seedOpenJob,
  seedOrganization,
  seedWorkerRouteUsers,
  snapshotOfPreset,
  workerRouteRepositoryModule,
  workerRouteMarketplaceModule,
  workerRouteState,
  workerRouteTranslationModule,
} from "../test/worker-routes";
import {
  IDENTITY_EXPIRED_ON,
  IDENTITY_VALID_UNTIL,
  seedIdentityRecord,
  type SeedWorkRights,
} from "../test/identity-fixtures";
import { formatDateTime, formatTimeWindow } from "../i18n/datetime";
import { formatErrorForLog } from "../db/db-error-log";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());
// 列表路由的 loader 会取内容翻译（#808），也 mock 掉（不建真实连接池）。
vi.mock("../translate/translator.server", () => workerRouteTranslationModule());

// 内容翻译（#807）：写法照 assignments.$assignmentId.chat.test.ts——
// 仓储 mock 模块不导出 getServerPool，不 mock translator 的话 loader 调
// getServerContentTranslator 会崩。translator / cache 挂在 vi.hoisted
// 对象上，组装出的 translateContent memo 在这里（与生产同构）。
const mockTranslation = vi.hoisted(
  (): {
    translator: Translator | undefined;
    cache: InMemoryTranslationCache | undefined;
    content: TranslateContent | undefined;
    contentMany: TranslateContentMany | undefined;
  } => ({
    translator: undefined,
    cache: undefined,
    content: undefined,
    contentMany: undefined,
  }),
);

vi.mock("../translate/translator.server", async () => {
  const { createBatchContentTranslator, createContentTranslator } =
    await import("../core/translation");
  return {
    getServerContentTranslator: () => {
      mockTranslation.content ??= createContentTranslator(
        mockTranslation.translator ?? new RecordingTranslator(),
        mockTranslation.cache ?? new InMemoryTranslationCache(),
      );
      return mockTranslation.content;
    },
    // 列表路由（worker.jobs）的 loader 走批量版（#2476）：mock 模块也要
    // 导出，缺了会报 "No export defined on the mock"。
    getServerBatchContentTranslator: () => {
      mockTranslation.contentMany ??= createBatchContentTranslator(
        mockTranslation.translator ?? new RecordingTranslator(),
        mockTranslation.cache ?? new InMemoryTranslationCache(),
      );
      return mockTranslation.contentMany;
    },
  };
});

beforeEach(async () => {
  resetWorkerRouteState();
  // 手动 Grab 的身份核验门槛（#2519）：默认三个 Worker 都已核验通过，
  // 门槛本身的用例自己换掉 identity store 的内容。
  for (const workerId of ["worker-1", "worker-2", "worker-3"]) {
    await seedVerifiedIdentity(workerId);
  }
  // 默认 RecordingTranslator：多数用例只关心「没有译文」；要断言调用
  // 次数 / 替换抛错实现的用例在 loader 第一次调用之前自己换（#807）。
  mockTranslation.translator = new RecordingTranslator();
  mockTranslation.cache = new InMemoryTranslationCache();
  mockTranslation.content = undefined;
  mockTranslation.contentMany = undefined;
});

/** 详情路由 + 列表路由（验「抢单后列表不再有」）+ 登录，同一轮 registry。 */
async function loadRoutes() {
  vi.resetModules();
  const detail = await import("./worker.jobs.$jobId");
  const list = await import("./worker.jobs");
  const { commitLogin } = await import("../auth/session.server");
  return { detail, list, commitLogin };
}

function detailLoaderArgs(
  jobId: string,
  headers: Record<string, string> = {},
): Route.LoaderArgs {
  return {
    request: new Request(`http://x/worker/jobs/${jobId}`, { headers }),
    params: { jobId },
    context: {},
  } as Route.LoaderArgs;
}

function jobsLoaderArgs(
  headers: Record<string, string> = {},
): JobsRoute.LoaderArgs {
  return {
    request: new Request("http://x/worker/jobs", { headers }),
    params: {},
    context: {},
  } as JobsRoute.LoaderArgs;
}

/** 抢单 action 的 args：POST 到详情页自身；Origin 默认同站，noOrigin 供
 * 「只带外站 Referer」的用例去掉它（headers 只能覆盖不能删）。#855 起
 * 抢单表单带 expectedPrice（hidden input），要走到 grab 的用例都得传
 * form，否则 400；form 不传时无 body（403 / 404 / 302 在读 body 前返回）。
 * form 是 URLSearchParams 时显式带 urlencoded 的 Content-Type（FormData
 * 由构造器带 multipart 边界，不能覆盖）。 */
function actionArgs(
  jobId: string,
  headers: Record<string, string> = {},
  options: { noOrigin?: boolean; form?: URLSearchParams | FormData } = {},
): Route.ActionArgs {
  const base: Record<string, string> = options.noOrigin
    ? {}
    : { Origin: "http://x" };
  return {
    request: new Request(`http://x/worker/jobs/${jobId}`, {
      method: "post",
      headers: {
        ...base,
        ...(options.form instanceof URLSearchParams
          ? { "Content-Type": "application/x-www-form-urlencoded" }
          : {}),
        ...headers,
      },
      body: options.form,
    }),
    params: { jobId },
    context: {},
  } as Route.ActionArgs;
}

/** .data 请求的抢单 action args（#483）：action 同样服务 .data 端点，
 * URL 带 .data 后缀，Origin / Cookie 与页面请求一致；form 同 actionArgs。 */
function actionDataArgs(
  jobId: string,
  cookie: string,
  form?: URLSearchParams | FormData,
): Route.ActionArgs {
  return {
    request: new Request(`http://x/worker/jobs/${jobId}.data`, {
      method: "post",
      headers: {
        Origin: "http://x",
        Cookie: cookie,
        ...(form instanceof URLSearchParams
          ? { "Content-Type": "application/x-www-form-urlencoded" }
          : {}),
      },
      body: form,
    }),
    params: { jobId },
    context: {},
  } as Route.ActionArgs;
}

/** #855：seedOpenJob 的价格固定 12000 分，抢单表单照页面 hidden input
 * 的值带上 expectedPrice。 */
const GRAB_FORM = new URLSearchParams({ expectedPrice: "12000" });

/** 把 newcomer 档的并发上限改成 limit（#482 的 tier_rules 写法）：
 * resetWorkerRouteState 每个用例都新建 repo，改完不用恢复。 */
function withNewcomerLimit(limit: number) {
  return DEFAULT_TIER_RULES.map((rule) =>
    rule.tier === "newcomer"
      ? { ...rule, maxConcurrentAssignments: limit }
      : rule,
  );
}

describe("/worker/jobs/:jobId loader：角色门禁", () => {
  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    const { detail } = await loadRoutes();

    const caught = await catchThrown(() =>
      detail.loader(detailLoaderArgs("job-1")),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/worker/jobs/job-1"),
    );
  });

  it("Requester 登录：403", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      detail.loader(detailLoaderArgs("job-1", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });
});

describe("/worker/jobs/:jobId loader：详情字段", () => {
  it("Worker 登录：逐个下发标题、描述、金额、时间窗、状态、taken false、区 / 城市；不带 street / postcode（#164）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Record<string, unknown>;

    expect(result.title).toBe("Garden tidy-up");
    expect(result.description).toEqual({ text: "Mow the lawn", lang: "en" });
    expect(result.priceCents).toBe(12000);
    // 新西兰本地时间（Pacific/Auckland，NZDT +13）：12 Jan 2027 9:00–11:00。
    expect(result.timeWindowText).toBe("12 Jan 2027, 9:00 am – 11:00 am");
    expect(result.status).toBe("open");
    expect(result.taken).toBe(false);
    // #1415：open 时既不是「已被抢走」也不是「无法抢单」。
    expect(result.unavailable).toBe(false);
    expect(result.addressSuburb).toBe("Mt Wellington");
    expect(result.addressCity).toBe("Auckland");
    // Grab 前的地址裁剪（#164）：street / postcode 不在 loader 数据里。
    expect("addressStreet" in result).toBe(false);
    expect("addressPostcode" in result).toBe(false);
    // #2453：suburb 中心点只下发到可抢列表行，详情页 loader 没有。
    expect("pickupCenter" in result).toBe(false);
    expect("homeCenter" in result).toBe(false);
  });

  it("Worker 登录：页面请求与 .data 请求的详情都不含未 Grab Job 的街道与 requester 电话特征串（#510 防泄露回归）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // worker-1 没有 Grab 这张单：街道（seedOpenJob 的 12 Main Street）和
    // requester-1 的电话都是受限数据，两种请求的 loader 结果里都不能出现。
    // 电话比对完整 E.164：worker-1 自己是 +64210000002，截短会误判。
    for (const url of [
      `http://x/worker/jobs/${job.id}`,
      `http://x/worker/jobs/${job.id}.data`,
    ]) {
      const result = await detail.loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: { jobId: job.id },
        context: {},
      } as Route.LoaderArgs);
      const text = JSON.stringify(result);
      expect(text).not.toContain("12 Main Street");
      expect(text).not.toContain("+64210000001");
    }
  });

  // #689：送货类 Job 在 Grab 前显示货物尺寸和重量（公开字段）；Pickup
  // Reference 与送达街道是 restricted，页面请求与 .data 请求都不能出现
  //（写法同上面的 #510 防泄露回归）。
  it("送货类 Job：页面请求与 .data 请求都下发尺寸和重量，不含 Pickup Reference 与送达街道特征串（#689）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(
      workerRouteState.repo!,
      snapshotOfPreset("delivery"),
      {
        // 取值照 app/db/seed-demo.ts 的演示单：特征串不用过短的邮编
        //（1011 容易误判）。
        delivery: {
          dropoff: {
            street: "128 Ponsonby Road",
            suburb: "Ponsonby",
            city: "Auckland",
            postcode: "1011",
          },
          pickupReference: "PM-48213",
          cargoSize: "12 lengths of 4.8 m timber",
          cargoWeightKg: 180,
        },
      },
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const url of [
      `http://x/worker/jobs/${job.id}`,
      `http://x/worker/jobs/${job.id}.data`,
    ]) {
      const result = (await detail.loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: { jobId: job.id },
        context: {},
      } as Route.LoaderArgs)) as {
        cargoSize: string | null;
        cargoWeightKg: number | null;
      };
      expect(result.cargoSize).toBe("12 lengths of 4.8 m timber");
      expect(result.cargoWeightKg).toBe(180);
      const text = JSON.stringify(result);
      expect(text).not.toContain("PM-48213");
      expect(text).not.toContain("128 Ponsonby Road");
    }
  });

  // #689：非送货类 Job 没有尺寸和重量（页面整块不渲染的数据来源）。
  it("非送货类 Job：cargoSize 与 cargoWeightKg 都下发 null（尺寸重量区块不渲染，#689）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { cargoSize: string | null; cargoWeightKg: number | null };

    expect(result.cargoSize).toBe(null);
    expect(result.cargoWeightKg).toBe(null);
  });

  // #2426：到取货点的大约距离与列表卡片同一口径（ADR 0009 / 0017，
  // suburb 中心点），loader 取整后下发；isDelivery 决定文案写不写
  // 「到取货点」（与列表卡片一致）。
  it("到取货点的大约距离：worker-1（Ōtāhuhu）看 Mt Wellington 单，distanceKm 与 roundDistanceKm(haversineKm) 一致（#2426）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { distanceKm: unknown; isDelivery: boolean };

    const home = lookupSuburb("Ōtāhuhu", "Auckland")!;
    const pickup = lookupSuburb("Mt Wellington", "Auckland")!;
    expect(result.distanceKm).toBe(roundDistanceKm(haversineKm(home, pickup)));
    // 普通单：只显示距离，不带「到取货点」。
    expect(result.isDelivery).toBe(false);
  });

  it("送货单：isDelivery true，distanceKm 同口径按取货 suburb 算（#2426）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(
      workerRouteState.repo!,
      snapshotOfPreset("delivery"),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { distanceKm: unknown; isDelivery: boolean };

    expect(result.isDelivery).toBe(true);
    const home = lookupSuburb("Ōtāhuhu", "Auckland")!;
    const pickup = lookupSuburb("Mt Wellington", "Auckland")!;
    expect(result.distanceKm).toBe(roundDistanceKm(haversineKm(home, pickup)));
  });

  // #2430：Grab 前 Worker 浏览开放送货单（getJob 带 openJobBrowsing，
  // ADR 0019）能拿到送达区域（只有 suburb / city）与取货到送达的估算
  // 距离（服务端取整后下发，ADR 0017）；送达街道门牌、邮编键与
  // Pickup Reference 仍 restricted，页面请求与 .data 请求都不出现。
  it("送货类 Job：页面请求与 .data 请求都下发送达区域与取货到送达距离，不含送达街道、邮编键与 Pickup Reference（#2430）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(
      workerRouteState.repo!,
      snapshotOfPreset("delivery"),
      {
        delivery: {
          dropoff: {
            street: "128 Ponsonby Road",
            suburb: "Ponsonby",
            city: "Auckland",
            postcode: "1011",
          },
          pickupReference: "PM-48213",
          cargoSize: "12 lengths of 4.8 m timber",
          cargoWeightKg: 180,
        },
      },
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const pickup = lookupSuburb("Mt Wellington", "Auckland")!;
    const dropoff = lookupSuburb("Ponsonby", "Auckland")!;
    const expectedKm = roundDistanceKm(haversineKm(pickup, dropoff));

    for (const url of [
      `http://x/worker/jobs/${job.id}`,
      `http://x/worker/jobs/${job.id}.data`,
    ]) {
      const result = (await detail.loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: { jobId: job.id },
        context: {},
      } as Route.LoaderArgs)) as {
        dropoffSuburb: string | null;
        dropoffCity: string | null;
        pickupToDropoffKm: unknown;
      };
      expect(result.dropoffSuburb).toBe("Ponsonby");
      expect(result.dropoffCity).toBe("Auckland");
      expect(result.pickupToDropoffKm).toBe(expectedKm);
      const text = JSON.stringify(result);
      expect(text).not.toContain("128 Ponsonby Road");
      expect(text).not.toContain("PM-48213");
      // 邮编 1011 太短，搜字符串会误判：断言 loaderData 没有这个键。
      expect(result).not.toHaveProperty("dropoffPostcode");
    }
  });

  // #2430：Job 被抢走 / 已不是 open 时 getJob 不再走 openJobBrowsing，
  // 送达区域和取货到送达距离都不下发。PERM-029（#3330）起非本单 Worker
  // 看 grabbed 单走精简分支，grabbed 但还没有 Assignment（并发间隙）也
  // 进精简分支——整份 detail（含送达区域）都不下发，比 null 更严。
  it("grabbed 且还没有 Assignment，worker-1 打开送货单：精简分支只有 kind / lang / title / status，送达区域不下发（#2430）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(
      workerRouteState.repo!,
      snapshotOfPreset("delivery"),
      {
        status: "grabbed",
        delivery: {
          dropoff: {
            street: "128 Ponsonby Road",
            suburb: "Ponsonby",
            city: "Auckland",
            postcode: "1011",
          },
          pickupReference: "PM-48213",
          cargoSize: "12 lengths of 4.8 m timber",
          cargoWeightKg: 180,
        },
      },
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Record<string, unknown>;

    expect(result).toEqual({
      kind: "taken",
      lang: "en",
      title: "Garden tidy-up",
      status: "grabbed",
    });
  });

  // 精简分支只挡非本单 Worker：本单 Worker（刚 claim、未 accept）看
  // grabbed 的送货单仍是完整 detail，送达区域照旧下发（行为不变，
  // PERM-029；交付前的地址口径见 ADR 0019 / #473，不由本票改）。
  it("本单 Worker 看 grabbed 的送货单：仍是 detail，送达区域照旧下发（PERM-029）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(
      workerRouteState.repo!,
      snapshotOfPreset("delivery"),
      {
        delivery: {
          dropoff: {
            street: "128 Ponsonby Road",
            suburb: "Ponsonby",
            city: "Auckland",
            postcode: "1011",
          },
          pickupReference: "PM-48213",
          cargoSize: "12 lengths of 4.8 m timber",
          cargoWeightKg: 180,
        },
      },
    );
    await workerRouteState.repo!.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { kind: string; dropoffSuburb: unknown };

    expect(result.kind).toBe("detail");
    expect(result.dropoffSuburb).toBe("Ponsonby");
  });

  it("没有 Worker 资料的本单 Worker：distanceKm null（页面整段不渲染，#2426）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 没资料的 Worker 对所有 open 单不可见（#387），但直接经仓库层
    // claimJob 成为本单 Worker 后走「本单 Worker 例外」能打开详情——
    // 此时 getWorkerProfile 是 undefined，距离算不出来。
    const job = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "worker-noprofile",
      phone: "+64210000020",
      role: "worker",
    });
    await workerRouteState.repo!.claimJob(
      job.id,
      "worker-noprofile",
      new Date("2027-01-10T09:00:00Z"),
    );
    const cookie = await commitLogin(
      new Request("http://x/"),
      "worker-noprofile",
    );

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { distanceKm: unknown };

    expect(result.distanceKm).toBe(null);
  });

  it("loader 读 Job 时把 disputes 接进 commandsFor（#426）：getServerDisputes 被调用、页面照常加载", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const server = await import("../core/marketplace.server");
    const spy = vi.spyOn(server, "getServerDisputes");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Record<string, unknown>;

    // 接线不改页面输出：详情照常下发（含 suburb / city，不下发 street）。
    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.title).toBe("Garden tidy-up");
    expect(result.addressSuburb).toBe("Mt Wellington");
    expect("addressStreet" in result).toBe(false);
    spy.mockRestore();
  });

  it("不存在的 jobId：404（jobs.id 是 text，任意字符串只是查不到）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      detail.loader(detailLoaderArgs("nonexistent", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  // 含 NUL 等控制字符的 id 在 PG 侧是 invalid byte sequence 的 500（#325），
  // repository 层按「不存在」挡下后应与上面走同一个 404；页面请求与
  // .data 请求走的是同一个 loader。
  it.each(controlChars)(
    "控制字符的 jobId（$label）：同样 404",
    async ({ value }) => {
      const { detail, commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      await seedOpenJob(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const caught = await catchThrown(() =>
        detail.loader(detailLoaderArgs(value, { Cookie: cookie })),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    },
  );

  it("质保天数取自发布时的 Category 快照并逐个下发；没有快照的旧 Job 下发 null（#329）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const moving = snapshotOfPreset("moving");
    const job = await seedOpenJob(workerRouteState.repo!, moving);
    await seedOpenJob(workerRouteState.repo!, snapshotOfPreset("delivery"));
    // legacy 旧 Job（没有快照）对 Worker 不可见（#387）：先让 worker-1
    // Grab 成为本单 Worker，才走得到下面的 null 断言。
    const legacyJob = await seedOpenJob(workerRouteState.repo!, undefined, {
      legacy: true,
    });
    await workerRouteState.repo!.claimJob(
      legacyJob.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const withSnapshot = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { warrantyDays: number | null };
    expect(withSnapshot.warrantyDays).toBe(7);

    // N = 0（delivery）原样下发 0：「无质保」由页面按 0 显示。
    const jobs = await workerRouteState.repo!.listJobs();
    const delivery = jobs.find((row) => row.category?.categoryId === "delivery");
    expect(delivery).toBeDefined();
    const zeroDays = (await detail.loader(
      detailLoaderArgs(delivery!.id, { Cookie: cookie }),
    )) as { warrantyDays: number | null };
    expect(zeroDays.warrantyDays).toBe(0);

    // 没有 category 键的旧 Job：null，页面同样显示「无质保」。
    const legacy = (await detail.loader(
      detailLoaderArgs(legacyJob.id, { Cookie: cookie }),
    )) as { warrantyDays: number | null };
    expect(legacy.warrantyDays).toBe(null);
  });

  // #593：Grab 前能看到 Requester 评分；loader 只下发聚合值（average +
  // count），评分人 id 和单条评分不下发（页面请求与 .data 请求同价）。
  it("Worker 登录：下发 Requester 评分聚合 { average, count }，不带评分人 id（#593）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    // 评分挂在真实 Assignment 上（#975）：另种一张单让 worker-2 Grab。
    const assignment = await seedClaimedAssignment(workerRouteState.repo!, 1);
    await workerRouteState.repo!.saveRating({
      assignmentId: assignment.id,
      raterSide: "worker",
      raterId: "worker-2",
      rateeId: "requester-1",
      score: 4,
      createdAt: new Date(),
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const url of [
      `http://x/worker/jobs/${job.id}`,
      `http://x/worker/jobs/${job.id}.data`,
    ]) {
      const result = (await detail.loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: { jobId: job.id },
        context: {},
      } as Route.LoaderArgs)) as { requesterRating: Record<string, unknown> };

      expect(result.requesterRating).toEqual({ average: 4, count: 1 });
      // 键只有 average / count（写法同 worker.assignments 的键断言）：
      // 评分人 id（worker-2）和单条评分都不进 loader 数据。
      expect(Object.keys(result.requesterRating).sort()).toEqual([
        "average",
        "count",
      ]);
      expect(JSON.stringify(result)).not.toContain("worker-2");
    }
  });

  it("Requester 还没有评分：requesterRating 是 { average: null, count: 0 }（页面显示「暂无评分」的数据来源，#593）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { requesterRating: Record<string, unknown> };

    expect(result.requesterRating).toEqual({ average: null, count: 0 });
  });

  // #748（#15 验收标准）：Organization 名义发布的 Job 在详情里显示
  // Organization 名称（不显示 Member）；个人单 organizationName 是 null。
  // 页面请求与 .data 请求同价：loader 数据不含 publishedBy、Member 的
  // user id 和电话（publishedBy 是 restricted，#203 的 JOB_FIELD_ACCESS）。
  it("Organization 名义发布的 Job：下发 organizationName；个人单是 null；loader 数据不含 publishedBy 与 Member 的 id / 电话（#748）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const org = await seedOrganization(workerRouteState.repo!);
    const orgJob = await seedOpenJob(workerRouteState.repo!, undefined, {
      requesterId: org.id,
      publishedBy: "requester-1",
    });
    const personal = await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 1,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const url of [
      `http://x/worker/jobs/${orgJob.id}`,
      `http://x/worker/jobs/${orgJob.id}.data`,
    ]) {
      const result = (await detail.loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: { jobId: orgJob.id },
        context: {},
      } as Route.LoaderArgs)) as {
        organizationName: string | null;
      };

      expect(result.organizationName).toBe("Kiwi Plumbing Ltd");
      // Member（requester-1）的任何标识都不进 loader 数据：种子里的
      // publishedBy、user id 和电话（完整 E.164，截短会误判 worker 自己）。
      const text = JSON.stringify(result);
      expect(text).not.toContain("publishedBy");
      expect(text).not.toContain("requester-1");
      expect(text).not.toContain("+64210000001");
    }

    // 个人 Requester 的单：organizationName 是 null（名称行不渲染的数据
    // 来源）。
    const personalResult = (await detail.loader(
      detailLoaderArgs(personal.id, { Cookie: cookie }),
    )) as { organizationName: string | null };
    expect(personalResult.organizationName).toBe(null);
  });

  // #439（GLOSSARY「Bad-faith Flag」）：Requester 标记中时 loader 只下发
  // requesterFlagged 布尔值（页面中性提示的数据来源），事件里的理由、
  // operatorId、次数都不进 loader 数据；撤销后回到 false。
  describe("Requester 的 Bad-faith Flag（#439）", () => {
    const FLAG_REASON = "Repeated bad-faith dispute flag-reason-439";

    async function loadFlagged(jobId: string, cookie: string) {
      const { detail } = await loadRoutes();
      const results: Array<Record<string, unknown>> = [];
      for (const url of [
        `http://x/worker/jobs/${jobId}`,
        `http://x/worker/jobs/${jobId}.data`,
      ]) {
        results.push(
          (await detail.loader({
            request: new Request(url, { headers: { Cookie: cookie } }),
            params: { jobId },
            context: {},
          } as Route.LoaderArgs)) as Record<string, unknown>,
        );
      }
      return results;
    }

    it("标记中的 Requester 发布的 open Job：页面请求与 .data 请求都下发 requesterFlagged true，数据不含理由、operatorId、seq、reason 与事件次数", async () => {
      const { commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const job = await seedOpenJob(workerRouteState.repo!);
      // 两次标记（中间不撤销）：次数 2 也不能以任何形式下发
      await seedBadFaithFlag(job.requesterId, FLAG_REASON);
      await seedBadFaithFlag(
        job.requesterId,
        FLAG_REASON,
        "assignment-bad-faith-2",
      );
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      for (const result of await loadFlagged(job.id, cookie)) {
        expect(result.requesterFlagged).toBe(true);
        const text = JSON.stringify(result);
        expect(text).not.toContain(FLAG_REASON);
        expect(text).not.toContain("operator-1");
        expect(text).not.toContain("assignment-bad-faith");
        for (const key of [
          '"seq"',
          '"reason"',
          '"operatorId"',
          '"action"',
          '"events"',
        ]) {
          expect(text).not.toContain(key);
        }
      }
    });

    it("没有标记的 Requester：requesterFlagged false（页面请求与 .data 请求同价）", async () => {
      const { commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const job = await seedOpenJob(workerRouteState.repo!);
      // 别的 Requester 被标记，不影响这张单
      await seedBadFaithFlag("requester-2", FLAG_REASON);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      for (const result of await loadFlagged(job.id, cookie)) {
        expect(result.requesterFlagged).toBe(false);
      }
    });

    it("标记已撤销：requesterFlagged 回到 false（页面请求与 .data 请求同价）", async () => {
      const { commitLogin } = await loadRoutes();
      const { getServerDisputes } = await import("../core/marketplace.server");
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const job = await seedOpenJob(workerRouteState.repo!);
      await seedBadFaithFlag(job.requesterId, FLAG_REASON);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      for (const result of await loadFlagged(job.id, cookie)) {
        expect(result.requesterFlagged).toBe(true);
      }

      await getServerDisputes().revokeBadFaithFlag(
        "operator-1",
        job.requesterId,
        "Dispute turned out to be legitimate",
      );

      for (const result of await loadFlagged(job.id, cookie)) {
        expect(result.requesterFlagged).toBe(false);
      }
    });

    it("Organization 名义发布的 Job：按 Job 的 requesterId（orgId）判断，标记 orgId 时 true（ADR 0007）", async () => {
      const { commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const org = await seedOrganization(workerRouteState.repo!);
      const orgJob = await seedOpenJob(workerRouteState.repo!, undefined, {
        requesterId: org.id,
        publishedBy: "requester-1",
      });
      await seedBadFaithFlag(org.id, FLAG_REASON);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      for (const result of await loadFlagged(orgJob.id, cookie)) {
        expect(result.requesterFlagged).toBe(true);
      }
    });

    it("已被别人抢走的 Job（Requester 标记中）：精简分支不含 requesterFlagged（页面没有提示位，PERM-029）", async () => {
      const { commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const job = await seedOpenJob(workerRouteState.repo!);
      await seedBadFaithFlag(job.requesterId, FLAG_REASON);
      await workerRouteState.repo!.claimJob(
        job.id,
        "worker-1",
        new Date("2027-01-10T09:00:00Z"),
      );
      const cookie = await commitLogin(new Request("http://x/"), "worker-2");

      for (const result of await loadFlagged(job.id, cookie)) {
        expect(result).toEqual({
          kind: "taken",
          lang: "en",
          title: "Garden tidy-up",
          status: "grabbed",
        });
      }
    });
  });

  // PERM-029（#3330，#3325 第 1 项）：非本单 Worker 直链打开已被抢走的
  // 工单，loader 走精简分支——只下发标题与状态，描述（含译文）、价格、
  // 地址、评分等详情都不进 loader 数据。页面请求与 .data 请求同价，
  // 用 toEqual 精确断言整个返回对象，同时证明其他键都不存在。
  it("已被 worker-1 抢走后，worker-2 打开：精简分支只有 kind / lang / title / status，描述与价格不下发（页面与 .data 同价，PERM-029）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    for (const url of [
      `http://x/worker/jobs/${job.id}`,
      `http://x/worker/jobs/${job.id}.data`,
    ]) {
      const result = (await detail.loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: { jobId: job.id },
        context: {},
      } as Route.LoaderArgs)) as Record<string, unknown>;
      expect(result).toEqual({
        kind: "taken",
        lang: "en",
        title: "Garden tidy-up",
        status: "grabbed",
      });
    }
  });

  // #3424：已取消 / 已过期（#1415 的旧口径「unavailable + 完整 detail」
  // 收成精简 closed 分支）——工人与这张单没有任何本人 Assignment 时只
  // 下发 kind / lang / title / status。toEqual 当字段白名单，同时证明
  // address、price、description、photos、requester 等键都不存在；页面
  // 请求与 .data 请求同价。
  it.each(["cancelled", "expired"] as const)(
    "%s 的单（与本人无 Assignment），worker-1 打开：精简分支只有 kind / lang / title / status（页面与 .data 同价，#3424）",
    async (status) => {
      const { detail, commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const job = await seedOpenJob(workerRouteState.repo!, undefined, {
        status,
      });
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      // .data 请求走同一个 loader：URL 带后缀，params 仍是真实的 jobId。
      for (const url of [
        `http://x/worker/jobs/${job.id}`,
        `http://x/worker/jobs/${job.id}.data`,
      ]) {
        const result = (await detail.loader({
          request: new Request(url, { headers: { Cookie: cookie } }),
          params: { jobId: job.id },
          context: {},
        } as Route.LoaderArgs)) as Record<string, unknown>;
        expect(result).toEqual({
          kind: status,
          lang: "en",
          title: "Garden tidy-up",
          status,
        });
      }
    },
  );

  // #578：本单 Worker 打开自己抢到的 Job 详情不该看到「已被抢走」，
  // loader 下发 myAssignmentId 供页面渲染去 Assignment 详情的入口。
  it("worker-1 打开自己抢到的单：myAssignmentId 是本单 Assignment 的 id", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const assignment = await workerRouteState.repo!.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { kind: string; myAssignmentId: string | null };

    // 本单 Worker 不进 PERM-029 的精简分支，照旧走完整详情。
    expect(result.kind).toBe("detail");
    expect(result.myAssignmentId).toBe(assignment!.id);
  });

  // #2659：已判 No-show 的行不给入口——Job 重新放出后，原 Worker 该看
  // 到的是 Grab 被拒的提示（页面渲染见下面提示框文案的用例），不是指向
  // 已退出行的「查看我的工单」；withdrawn（无 noShowAt）照旧给入口。
  it("worker-1 的本单 Assignment 已判 No-show、Job 重新放出：myAssignmentId 是 null", async () => {
    const { detail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const job = await seedOpenJob(repo);
    const claimed = await repo.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    if (claimed === undefined) {
      throw new Error(`claimJob(${job.id}, worker-1) 意外返回 undefined`);
    }
    const moved = await repo.transitionAssignmentAndJobWithEntries(
      {
        ...claimed,
        status: "withdrawn",
        noShowAt: new Date("2027-01-10T10:00:00Z"),
      },
      preconditionOf("grabbed", claimed),
      "open",
      [],
    );
    if (moved === undefined) {
      throw new Error("把 Job 拨回 open 的条件更新意外失败");
    }
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { myAssignmentId: string | null; taken: boolean };

    expect(result.myAssignmentId).toBe(null);
    // Job 回 open：既不是 taken 也不是 unavailable，页面走 Grab 分支。
    expect(result.taken).toBe(false);
  });

  // #2659：只有 Job 重新放出（回 open）后才不给 No-show 行入口。Job 仍是
  // grabbed（刚判 No-show、尚未重新放出）时，没有别人抢这单，原 Worker
  // 照旧看到「查看我的工单」（No-show 申诉入口 #2671 在 Assignment 页），
  // 不能落进「已被抢走」。
  it("worker-1 的本单 Assignment 已判 No-show、Job 仍是 grabbed：myAssignmentId 照旧是本单 id", async () => {
    const { detail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const job = await seedOpenJob(repo);
    const claimed = await repo.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    if (claimed === undefined) {
      throw new Error(`claimJob(${job.id}, worker-1) 意外返回 undefined`);
    }
    // 照 No-show 规则（no-show-rule.ts）的写法只改 Assignment，Job 保持
    // grabbed（transitionAssignmentAndJobWithEntries 的目标状态不允许 grabbed）。
    const moved = await repo.transitionAssignment(
      {
        ...claimed,
        status: "withdrawn",
        noShowAt: new Date("2027-01-10T10:00:00Z"),
      },
      preconditionOf("grabbed", claimed),
    );
    if (moved === undefined) {
      throw new Error("把 Assignment 改成 withdrawn + noShowAt 的条件更新意外失败");
    }
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { kind: string; myAssignmentId: string | null };

    expect((await repo.getJob(job.id))?.status).toBe("grabbed");
    // Job 仍 grabbed 且查看者是本单 Worker：不进 PERM-029 的精简分支，
    // myAssignmentId 照旧下发（「已被抢走」对本人不成立）。
    expect(result.kind).toBe("detail");
    expect(result.myAssignmentId).toBe(claimed.id);
  });

  // #707：上面 #510 的防泄露回归只测「未 Grab」。本单 Worker 抢下之后
  // 地址放开，但 Requester 电话任何时候都不下发（#577）；#706 的运营侧
  // 查询也不能把电话带进 Worker 详情。电话比对完整 E.164：worker-1 自己
  // 是 +64210000002，截短会误判。
  it("worker-1 打开自己抢到的单：loader 数据不含 Requester 电话（#577 / #707）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    );

    // 正向对照：确实是本单 Worker 视角（抢单成功、地址已放开）
    expect(
      (result as { myAssignmentId: string | null }).myAssignmentId,
    ).not.toBeNull();
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("+64210000001");
    // 国内写法同样不能出现（原先只有 e2e 能抓到）
    expect(serialized).not.toContain("0210000001");
  });

  // #501：详情页要列出这张单要求哪些 Credential。loader 下发
  // { id, name }：名称按界面语言取（写法同 operator.credentials.tsx 的
  // typeName），只带类型 id 和名称，不带
  // Worker 的执照号之类信息。en / zh-CN 各测一次；police-vetting 两
  // 种语言同名，不能拿它区分语言（区分用 electrician）。
  it("Job 要求 Credential：逐项下发 { id, name }，名称按界面语言取（en / zh-CN，#501）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.updateJob({
      ...job,
      requiredCredentials: ["electrician", "police-vetting"],
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const { serializeLangCookie } = await import("../i18n/lang.server");

    const en = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { requiredCredentials: Array<{ id: string; name: string }> };
    expect(en.requiredCredentials).toEqual([
      { id: "electrician", name: "Licensed Electrician" },
      { id: "police-vetting", name: "Police Vetting" },
    ]);

    const zh = (await detail.loader(
      detailLoaderArgs(job.id, {
        Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
      }),
    )) as { requiredCredentials: Array<{ id: string; name: string }> };
    expect(zh.requiredCredentials).toEqual([
      { id: "electrician", name: "持牌电工" },
      { id: "police-vetting", name: "Police Vetting" },
    ]);
  });

  it("Job 不要求 Credential（含没有该键的旧 Job）：requiredCredentials 是空数组（#501）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { requiredCredentials: unknown[] };

    expect(result.requiredCredentials).toEqual([]);
  });
});

// #1522：「在地图中打开」只在 Assignment 详情（Grab 之后）有；Grab 前的
// Job 详情页地址只到 suburb / city，页面不加 Google Maps 链接。
describe("/worker/jobs/:jobId 页面：没有地图链接（#1522）", () => {
  it("Grab 前的 Job 详情页显示 suburb 和 city，但没有 Google Maps 链接", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    );
    const Stub = createRoutesStub([
      { id: "page", path: "/worker/jobs/:jobId", Component: detail.default },
    ]);
    const html = renderToStaticMarkup(
      createElement(Stub, {
        initialEntries: [`/worker/jobs/${job.id}`],
        hydrationData: { loaderData: { page: data } },
      }),
    );

    // 对照：地点确实渲染在页面上（否则下面的否定断言空过）。
    expect(html).toContain("Mt Wellington, Auckland");
    expect(html).not.toContain("google.com/maps");
    expect(html).not.toContain("Open in Maps");
  });
});

// #744：Priority Window 内 Tier 不够（waiting）的 Worker 看得到详情，
// loader 只多下发一个开放时刻 opensAt（= priorityUntil 的 ISO），页面
// 据此禁用 Grab 并显示「X 分钟后开放」；可抢（Favorite / Tier 够 /
// 公开阶段）、本单 Worker（不走阶段判定，#387）与专属期内的非
// Favorite（hidden → 404，#742 回归）都没有时刻。Favorite 名单与阶段
// 配置不进 loader 数据（验收标准 3）。
describe("/worker/jobs/:jobId loader：开放阶段（#744）", () => {
  // 夹具时钟 2027-01-10T08:00Z：专属期已过、Priority Window 到 09:00Z，
  // worker-1 是 newcomer（默认规则够不着 senior / certified）→ waiting。
  const FAVORITE_UNTIL = "2027-01-10T07:00:00.000Z";
  const PRIORITY_UNTIL = "2027-01-10T09:00:00.000Z";

  /** 种一张正处 Priority Window 的 Job（waiting 的口径照 #1049 用例）。 */
  async function seedPriorityWindowJob(slot = 0): Promise<Job> {
    const job = await seedOpenJob(workerRouteState.repo!, undefined, { slot });
    await workerRouteState.repo!.saveJobOpenPhase(job.id, {
      favoriteUntil: new Date(FAVORITE_UNTIL),
      priorityUntil: new Date(PRIORITY_UNTIL),
    });
    return job;
  }

  /** 把 skilled / senior 降到 0 单 / 无评分（阈值单调），worker-1 评到
   * senior（tierOf 口径），有 Priority 资格、也能抢（#1049 的反面）。 */
  async function makeWorker1Senior(): Promise<void> {
    await workerRouteState.repo!.saveTierRules(
      DEFAULT_TIER_RULES.map((rule) =>
        rule.tier === "skilled" || rule.tier === "senior"
          ? { ...rule, minCompletedJobs: 0, minAverageRating: null }
          : rule,
      ),
    );
  }

  it("Priority Window 内 Tier 不够：opensAt = priorityUntil（ISO），页面请求与 .data 请求同价，数据不含 Favorite 名单与阶段配置", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedPriorityWindowJob();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const url of [
      `http://x/worker/jobs/${job.id}`,
      `http://x/worker/jobs/${job.id}.data`,
    ]) {
      const result = await detail.loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: { jobId: job.id },
        context: {},
      } as Route.LoaderArgs);
      expect(result.opensAt).toBe(PRIORITY_UNTIL);
      // 验收标准 3：只多一个开放时刻——Favorite 名单、owner 有没有
      // Favorite、阶段配置的键都不进 loader 数据。
      const text = JSON.stringify(result);
      expect(text).not.toContain("favorite");
      expect(text).not.toContain("priorityUntil");
      expect(text).not.toContain("exclusiveUntil");
    }
  });

  it("waiting 与 open 两种结果的键集合相同，只差 opensAt 的值", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const waiting = await seedPriorityWindowJob();
    const open = await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 1,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const waitingResult = (await detail.loader(
      detailLoaderArgs(waiting.id, { Cookie: cookie }),
    )) as Record<string, unknown>;
    const openResult = (await detail.loader(
      detailLoaderArgs(open.id, { Cookie: cookie }),
    )) as Record<string, unknown>;
    expect(waitingResult.opensAt).toBe(PRIORITY_UNTIL);
    expect(openResult.opensAt).toBe(null);
    expect(Object.keys(waitingResult).sort()).toEqual(
      Object.keys(openResult).sort(),
    );
  });

  it("拨过 priorityUntil 后（公开阶段）：opensAt 变 null（页面请求与 .data 请求同价）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedPriorityWindowJob();
    workerRouteState.clock!.advance(61 * 60_000); // 08:00 → 09:01，已公开
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const url of [
      `http://x/worker/jobs/${job.id}`,
      `http://x/worker/jobs/${job.id}.data`,
    ]) {
      const result = await detail.loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: { jobId: job.id },
        context: {},
      } as Route.LoaderArgs);
      expect(result.opensAt).toBe(null);
    }
  });

  it("Priority Window 内该 owner 的 Favorite：opensAt 是 null（不区分 Favorite 与 Tier 够）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedPriorityWindowJob();
    await workerRouteState.repo!.setRequesterMark(
      "requester-1",
      "worker-1",
      "favorite",
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Record<string, unknown>;
    expect(result.opensAt).toBe(null);
  });

  it("Priority Window 内 Tier 够（senior）：opensAt 是 null", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedPriorityWindowJob();
    await makeWorker1Senior();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Record<string, unknown>;
    expect(result.opensAt).toBe(null);
  });

  it("Favorite 专属期内的非 Favorite（hidden）：404 与不存在同口径（#742 回归）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.saveJobOpenPhase(job.id, {
      favoriteUntil: new Date("2027-01-10T08:30:00.000Z"),
      priorityUntil: new Date(PRIORITY_UNTIL),
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const caught = await catchThrown(() =>
      detail.loader(detailLoaderArgs(job.id, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  it("本单 Worker（已抢到，#387 例外不走阶段判定）：opensAt 是 null", async () => {
    const { detail, commitLogin } = await loadRoutes();
    const { getServerMarketplace } = await import("../core/marketplace.server");
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedPriorityWindowJob();
    // 新 Priority 规则下 worker-1 是 senior，窗口内也能抢；抢到之后
    // 阶段记录还在窗口里，但本单 Worker 不走阶段判定 → 无时刻。
    await makeWorker1Senior();
    await getServerMarketplace().grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Record<string, unknown>;

    expect(result.opensAt).toBe(null);
    expect(result.myAssignmentId).not.toBe(null);
  });
});

// #746：loader 事先评估不能 Grab 的原因。Reliability 暂停 + 缺
// Credential 同时成立时只下发优先级最高的 credentialMissing（AC1：
// 多个原因只显示一个）；直接 POST 返回 409 且同码（AC3：事先评估与
// grab 判定一致）。造 suspended 的写法照下面 #898 的 action 用例
//（grab + abandon 三次，slot 错开 3 小时）。
describe("/worker/jobs/:jobId loader：不能 Grab 的原因事先评估（#746）", () => {
  /** 造一个暂停中的 worker-1 和一张要求 electrician 的 open Job：
   * 三次 Grab 后 Abandon 触发 Reliability 暂停（light），目标单在
   * slot 3（与前三个时间窗不重叠）。 */
  async function seedSuspendedWorkerAndTargetJob(): Promise<Job> {
    const { getServerMarketplace } = await import("../core/marketplace.server");
    const marketplace = getServerMarketplace();
    for (let slot = 0; slot < 3; slot += 1) {
      const job = await seedOpenJob(workerRouteState.repo!, undefined, {
        slot,
      });
      const assignment = await marketplace.grab("worker-1", job.id);
      await marketplace.abandon("worker-1", assignment.id);
    }
    const target = await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 3,
    });
    await workerRouteState.repo!.updateJob({
      ...target,
      requiredCredentials: ["electrician"],
    });
    return target;
  }

  it("suspended 且缺 Credential（AC1 + AC3）：loader 只下发 credentialMissing 和 missing，不出现 suspended；直接 POST 409 同码，Job 仍 open、无 Assignment", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const target = await seedSuspendedWorkerAndTargetJob();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // loader：页面请求与 .data 请求同价（#483 起的口径）。
    for (const url of [
      `http://x/worker/jobs/${target.id}`,
      `http://x/worker/jobs/${target.id}.data`,
    ]) {
      const result = (await detail.loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: { jobId: target.id },
        context: {},
      } as Route.LoaderArgs)) as Record<string, unknown>;
      expect(result.grabBlocker).toBe("credentialMissing");
      expect(result.missing).toEqual(["electrician"]);
      // 只显示一个原因：suspended 同时成立，但不下发（AC1 的优先级
      // credentialMissing > suspended）。
      expect(JSON.stringify(result)).not.toContain("suspended");
      // #3307：identityStatus 只在 identityUnverified 时查；其余原因
      // 下发 null（查库次数口径）。
      expect(result.identityStatus).toBe(null);
    }

    // 直接 POST（AC3）：同一个 Worker 点 Grab 也被拒，码与页面显示的
    // 一致，且带同一份 missing。
    for (const args of [
      actionArgs(target.id, { Cookie: cookie }, { form: GRAB_FORM }),
      actionDataArgs(target.id, cookie, GRAB_FORM),
    ]) {
      const result = (await detail.action(args)) as {
        data: { grabRejected: string; missing: string[] };
        init: ResponseInit;
      };
      expect(result.init.status).toBe(409);
      expect(result.data.grabRejected).toBe("credentialMissing");
      expect(result.data.missing).toEqual(["electrician"]);
    }
    // 拒绝不留副作用：目标单仍 open、没有针对它的 Assignment。
    const jobs = await workerRouteState.repo!.listJobs();
    expect(jobs.find((row) => row.id === target.id)?.status).toBe("open");
    expect(
      (await workerRouteState.repo!.listAssignments()).filter(
        (a) => a.jobId === target.id,
      ),
    ).toHaveLength(0);
  });

  // #2815 X9：primary 是 suspended 时 loader 下发 suspension——原因码与
  // 服务端按界面语言格式化好的恢复时刻；不下发分数或事件明细（#898 的
  // 隐私口径）。造暂停照上面 AC1 的用例循环 3 次 grab + abandon（不缺
  // Credential，让 suspended 成为 primary）。
  it("suspended（#2815 X9）：loader 下发 suspension.cause 与恢复时刻文字，不带分数或事件明细", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { getServerMarketplace } = await import("../core/marketplace.server");
    const marketplace = getServerMarketplace();
    for (let slot = 0; slot < 3; slot += 1) {
      const job = await seedOpenJob(workerRouteState.repo!, undefined, {
        slot,
      });
      const assignment = await marketplace.grab("worker-1", job.id);
      await marketplace.abandon("worker-1", assignment.id);
    }
    const target = await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 3,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const url of [
      `http://x/worker/jobs/${target.id}`,
      `http://x/worker/jobs/${target.id}.data`,
    ]) {
      const result = (await detail.loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: { jobId: target.id },
        context: {},
      } as Route.LoaderArgs)) as Record<string, unknown>;
      expect(result.grabBlocker).toBe("suspended");
      // 夹具时钟 2027-01-10T08:00Z，三次放弃都在这一刻：暂停到
      // 2027-01-17T08:00Z，untilText 等于 formatDateTime 的输出（默认
      // 语言 en）。toEqual 整体比对，suspension 只有 cause / untilText
      // 两键——分数、事件明细不在 loader 数据里。
      expect(result.suspension).toEqual({
        cause: "abandonment",
        untilText: formatDateTime(new Date("2027-01-17T08:00:00Z"), "en"),
      });
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('"score"');
      expect(serialized).not.toContain('"factors"');
    }
  });

  it("被 Ban 且缺 Credential（#1971）：loader 只下发 banned、missing 是 null；直接 POST 409 同码且不带 missing，Job 仍 open、无 Assignment", async () => {
    const { detail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const target = await seedOpenJob(repo);
    await repo.updateJob({ ...target, requiredCredentials: ["electrician"] });
    await repo.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Repeated no-shows after acceptance",
      expiresAt: null,
      at: new Date("2027-01-09T08:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // loader：页面请求与 .data 请求同价（#483 起的口径）。
    for (const url of [
      `http://x/worker/jobs/${target.id}`,
      `http://x/worker/jobs/${target.id}.data`,
    ]) {
      const result = (await detail.loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: { jobId: target.id },
        context: {},
      } as Route.LoaderArgs)) as Record<string, unknown>;
      expect(result.grabBlocker).toBe("banned");
      // missing 只属于 credentialMissing（#1971）：Ban 排首位后不下发
      //（loader 把 undefined 转成 null；requiredCredentials 里仍列 Job
      // 自己的要求，那不是 missing）。
      expect(result.missing).toBe(null);
    }

    // 直接 POST（AC3）：409 同码，data 里没有 missing。
    for (const args of [
      actionArgs(target.id, { Cookie: cookie }, { form: GRAB_FORM }),
      actionDataArgs(target.id, cookie, GRAB_FORM),
    ]) {
      const result = (await detail.action(args)) as {
        data: Record<string, unknown>;
        init: ResponseInit;
      };
      expect(result.init.status).toBe(409);
      expect(result.data).toEqual({ grabRejected: "banned" });
    }
    // 拒绝不留副作用：目标单仍 open、没有针对它的 Assignment。
    const jobs = await repo.listJobs();
    expect(jobs.find((row) => row.id === target.id)?.status).toBe("open");
    expect(
      (await repo.listAssignments()).filter((a) => a.jobId === target.id),
    ).toHaveLength(0);
  });

  // #3062：原 No-show 的 Worker 打开重新放出的单，loader 事先评估下发
  // noShowOnThisJob（页面据此把 Grab 按钮禁用并显示原因，不再等点了才
  // 提示）。造数照 #2659 的用例：claimJob → 条件更新写 noShowAt 并把 Job
  // 拨回 open；提交路径的 409 已由 #2659 的用例锁定，这里只锁 loader。
  it("本 Job 已判 No-show 的原 Worker 打开重新放出的单（#3062）：loader 下发 grabBlocker noShowOnThisJob，页面请求与 .data 请求同价", async () => {
    const { detail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const job = await seedOpenJob(repo);
    const claimed = await repo.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    if (claimed === undefined) {
      throw new Error(`claimJob(${job.id}, worker-1) 意外返回 undefined`);
    }
    const moved = await repo.transitionAssignmentAndJobWithEntries(
      {
        ...claimed,
        status: "withdrawn",
        noShowAt: new Date("2027-01-10T10:00:00Z"),
      },
      preconditionOf("grabbed", claimed),
      "open",
      [],
    );
    if (moved === undefined) {
      throw new Error("把 Job 拨回 open 的条件更新意外失败");
    }
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // loader：页面请求与 .data 请求同价（#483 起的口径）。
    for (const url of [
      `http://x/worker/jobs/${job.id}`,
      `http://x/worker/jobs/${job.id}.data`,
    ]) {
      const result = (await detail.loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: { jobId: job.id },
        context: {},
      } as Route.LoaderArgs)) as Record<string, unknown>;
      expect(result.grabBlocker).toBe("noShowOnThisJob");
      // missing 只属于 credentialMissing：这张单不要求 Credential，
      // 不下发（loader 把 undefined 转成 null）。
      expect(result.missing).toBe(null);
    }
  });

  // #2519：身份核验未通过（未提交 / 已过期）的 Worker：loader 事先评估
  // 下发 identityUnverified，直接 POST 409 同码，Job 仍 open、无 Assignment；
  // 核验通过的 worker-2 同一张单照常能抢。
  it.each([
    { name: "未提交", expiresOn: undefined },
    { name: "已过期", expiresOn: IDENTITY_EXPIRED_ON },
  ])(
    "身份核验$name（#2519）：loader 下发 identityUnverified，直接 POST 409 同码，Job 仍 open、无 Assignment",
    async ({ expiresOn }) => {
      const { detail, commitLogin } = await loadRoutes();
      const repo = workerRouteState.repo!;
      await seedWorkerRouteUsers(repo);
      // 换一个只含 worker-2 通过记录的 store：worker-1 默认未提交。
      workerRouteState.identityStore = undefined;
      await seedVerifiedIdentity("worker-2");
      if (expiresOn !== undefined) {
        await seedVerifiedIdentity("worker-1", expiresOn);
      }
      const target = await seedOpenJob(repo);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      for (const url of [
        `http://x/worker/jobs/${target.id}`,
        `http://x/worker/jobs/${target.id}.data`,
      ]) {
        const result = (await detail.loader({
          request: new Request(url, { headers: { Cookie: cookie } }),
          params: { jobId: target.id },
          context: {},
        } as Route.LoaderArgs)) as Record<string, unknown>;
        expect(result.grabBlocker).toBe("identityUnverified");
        expect(result.missing).toBe(null);
        // #3307：identityUnverified 时多查一次核验状态并下发——未提交是
        // none、已过期是 expired（详情提示用它取 Jobs 横幅同一条文案）。
        expect(result.identityStatus).toBe(
          expiresOn === undefined ? "none" : "expired",
        );
      }

      for (const args of [
        actionArgs(target.id, { Cookie: cookie }, { form: GRAB_FORM }),
        actionDataArgs(target.id, cookie, GRAB_FORM),
      ]) {
        const result = (await detail.action(args)) as {
          data: Record<string, unknown>;
          init: ResponseInit;
        };
        expect(result.init.status).toBe(409);
        expect(result.data).toEqual({ grabRejected: "identityUnverified" });
      }
      const jobs = await repo.listJobs();
      expect(jobs.find((row) => row.id === target.id)?.status).toBe("open");
      expect(
        (await repo.listAssignments()).filter((a) => a.jobId === target.id),
      ).toHaveLength(0);

      // 核验通过的 worker-2 同一张单：loader 无原因，Grab 成功。
      const cookie2 = await commitLogin(new Request("http://x/"), "worker-2");
      const loaded = (await detail.loader(
        detailLoaderArgs(target.id, { Cookie: cookie2 }),
      )) as Record<string, unknown>;
      expect(loaded.grabBlocker).toBe(null);
      // 核验通过后不再查：identityStatus 是 null（#3307，查库次数口径）。
      expect(loaded.identityStatus).toBe(null);
      await detail
        .action(actionArgs(target.id, { Cookie: cookie2 }, { form: GRAB_FORM }))
        .catch((thrown: unknown) => thrown);
      expect(
        (await repo.listAssignments()).filter(
          (a) => a.jobId === target.id && a.workerId === "worker-2",
        ),
      ).toHaveLength(1);
    },
  );

  it("可抢、没有任何原因：grabBlocker 与 missing 都是 null（页面渲染可点的抢单按钮）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Record<string, unknown>;
    expect(result.grabBlocker).toBe(null);
    expect(result.missing).toBe(null);
  });

  // 签证门槛的「今天」取真实时钟（commandsFor 里 localDayKey(new Date())），
  // 签证到期日是写死的 2027-01 字面量：真实日期一过 2027-01-11，签证就算
  // 已过期、报 workRightsExpired。两例把 Date 钉在路由夹具时钟
  // （app/test/worker-routes.ts 的 2027-01-10T08:00Z，只伪造 Date）。
  describe("签证覆盖 Time Window（#2757，Date 钉在夹具时钟）", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2027-01-10T08:00:00Z"));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    // #2757：开放工签到期（2027-01-11）早于 Time Window 结束的奥克兰当地
    // 日（2027-01-11T22:00Z 在 UTC+13 是 2027-01-12）：loader 下发
    // visaExpiresBeforeJob 与到期日，直接 POST 409 同码，Job 仍 open、无
    // Assignment（action 的 409 只带原因码，不带日期）。
    it("签证到期早于 Time Window 结束（#2757）：loader 下发 visaExpiresBeforeJob 与 visaExpiresOn，直接 POST 409 同码，Job 仍 open、无 Assignment", async () => {
      const { detail, commitLogin } = await loadRoutes();
      const repo = workerRouteState.repo!;
      await seedWorkerRouteUsers(repo);
      await seedVerifiedIdentity("worker-1", IDENTITY_VALID_UNTIL, {
        type: "open_work_visa",
        visaExpiresOn: "2027-01-11",
      });
      const target = await seedOpenJob(repo);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      for (const url of [
        `http://x/worker/jobs/${target.id}`,
        `http://x/worker/jobs/${target.id}.data`,
      ]) {
        const result = (await detail.loader({
          request: new Request(url, { headers: { Cookie: cookie } }),
          params: { jobId: target.id },
          context: {},
        } as Route.LoaderArgs)) as Record<string, unknown>;
        expect(result.grabBlocker).toBe("visaExpiresBeforeJob");
        expect(result.missing).toBe(null);
        expect(result.visaExpiresOn).toBe("2027-01-11");
      }

      for (const args of [
        actionArgs(target.id, { Cookie: cookie }, { form: GRAB_FORM }),
        actionDataArgs(target.id, cookie, GRAB_FORM),
      ]) {
        const result = (await detail.action(args)) as {
          data: Record<string, unknown>;
          init: ResponseInit;
        };
        expect(result.init.status).toBe(409);
        expect(result.data).toEqual({ grabRejected: "visaExpiresBeforeJob" });
      }
      const jobs = await repo.listJobs();
      expect(jobs.find((row) => row.id === target.id)?.status).toBe("open");
      expect(
        (await repo.listAssignments()).filter((a) => a.jobId === target.id),
      ).toHaveLength(0);
    });

    it("签证到期等于 Time Window 结束的奥克兰当地日（#2757）：loader 无原因，Grab 成功", async () => {
      const { detail, commitLogin } = await loadRoutes();
      const repo = workerRouteState.repo!;
      await seedWorkerRouteUsers(repo);
      await seedVerifiedIdentity("worker-1", IDENTITY_VALID_UNTIL, {
        type: "open_work_visa",
        visaExpiresOn: "2027-01-12",
      });
      const target = await seedOpenJob(repo);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await detail.loader(
        detailLoaderArgs(target.id, { Cookie: cookie }),
      )) as Record<string, unknown>;
      expect(result.grabBlocker).toBe(null);
      expect(result.visaExpiresOn).toBe(null);
      await detail.action(
        actionArgs(target.id, { Cookie: cookie }, { form: GRAB_FORM }),
      );
      expect(
        (await repo.listAssignments()).filter(
          (a) => a.jobId === target.id && a.workerId === "worker-1",
        ),
      ).toHaveLength(1);
    });
  });

  // #3029（R5-08）：工作权利（签证）过期的已核验 Worker 单独成受限原因
  // workRightsExpired，不再误报 identityUnverified；已核验但从未提交工作
  // 权利的（存量只核身份，#2751 之前的记录）仍报 identityUnverified。
  // loader（页面请求与 .data 同价）下发同码，直接 POST 409 同码，Job 仍
  // open、无 Assignment。没建过任何核验记录的「未提交」用例在 #2519 的
  // it.each 里。
  const WORK_RIGHTS_CASES: {
    name: string;
    workRights: SeedWorkRights;
    // #3073：签证过期之外再种一条带类型的待审新提交（最新一条是它时，
    // 原因从 workRightsExpired 换成 workRightsPendingReview）。
    pendingWorkRights?: SeedWorkRights;
    expected: "workRightsExpired" | "identityUnverified" | "workRightsPendingReview";
  }[] = [
    {
      name: "签证已过期",
      // 证件有效期仍远期，只有签证到期日早已过去：currentWorkRights 查
      // 不到有效记录，靠 workRightsStatusFrom 区分出 expired。
      workRights: {
        type: "open_work_visa",
        visaExpiresOn: IDENTITY_EXPIRED_ON,
      },
      expected: "workRightsExpired",
    },
    {
      name: "签证过期且新提交待审核（#3073）",
      // 同上过期，但最新一条是带类型的待审提交：原因换「审核中」，
      // Grab 判定不变（仍拒绝）。
      workRights: {
        type: "open_work_visa",
        visaExpiresOn: IDENTITY_EXPIRED_ON,
      },
      pendingWorkRights: { type: "citizen" },
      expected: "workRightsPendingReview",
    },
    {
      name: "已核验但从未提交工作权利（存量空列）",
      workRights: null,
      expected: "identityUnverified",
    },
  ];
  it.each(WORK_RIGHTS_CASES)(
    "$name（#3029）：loader 下发 $expected，直接 POST 409 同码，Job 仍 open、无 Assignment",
    async ({ workRights, pendingWorkRights, expected }) => {
      const { detail, commitLogin } = await loadRoutes();
      const repo = workerRouteState.repo!;
      await seedWorkerRouteUsers(repo);
      // 清掉 beforeEach 给 worker-1 的默认公民记录，只留本用例要的这条。
      workerRouteState.identityStore = undefined;
      await seedVerifiedIdentity("worker-1", IDENTITY_VALID_UNTIL, workRights);
      if (pendingWorkRights !== undefined) {
        await seedIdentityRecord(
          workerRouteState.identityStore!,
          "worker-1",
          "pending",
          IDENTITY_VALID_UNTIL,
          pendingWorkRights,
        );
      }
      const target = await seedOpenJob(repo);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      for (const url of [
        `http://x/worker/jobs/${target.id}`,
        `http://x/worker/jobs/${target.id}.data`,
      ]) {
        const result = (await detail.loader({
          request: new Request(url, { headers: { Cookie: cookie } }),
          params: { jobId: target.id },
          context: {},
        } as Route.LoaderArgs)) as Record<string, unknown>;
        expect(result.grabBlocker).toBe(expected);
        expect(result.missing).toBe(null);
        expect(result.visaExpiresOn).toBe(null);
      }

      for (const args of [
        actionArgs(target.id, { Cookie: cookie }, { form: GRAB_FORM }),
        actionDataArgs(target.id, cookie, GRAB_FORM),
      ]) {
        const result = (await detail.action(args)) as {
          data: Record<string, unknown>;
          init: ResponseInit;
        };
        expect(result.init.status).toBe(409);
        expect(result.data).toEqual({ grabRejected: expected });
      }
      const jobs = await repo.listJobs();
      expect(jobs.find((row) => row.id === target.id)?.status).toBe("open");
      expect(
        (await repo.listAssignments()).filter((a) => a.jobId === target.id),
      ).toHaveLength(0);
    },
  );

  it("已被抢走（非 open）：走精简分支，grabBlocker 与 missing 不下发（PERM-029）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { getServerMarketplace } = await import("../core/marketplace.server");
    const job = await seedOpenJob(workerRouteState.repo!);
    await getServerMarketplace().grab("worker-2", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as Record<string, unknown>;
    expect(result).toEqual({
      kind: "taken",
      lang: "en",
      title: "Garden tidy-up",
      status: "grabbed",
    });
  });
});

describe("/worker/jobs/:jobId loader：时间重叠提醒（#3118）", () => {
  it("工人有一张进行中单与本单重叠：overlaps 只含该单标题与格式化好的时间窗口两键，listInProgressAssignmentWindows 只查一次", async () => {
    const { detail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    // worker-1 先抢一张（slot 0），再看同 slot 的另一张 open 单。
    const held = await seedOpenJob(repo, undefined, {
      content: {
        title: "Wardrobe assembly",
        text: "Assemble the wardrobe",
        lang: "en",
      },
    });
    await repo.claimJob(held.id, "worker-1", new Date("2027-01-10T09:00:00Z"));
    const target = await seedOpenJob(repo);
    const spy = vi.spyOn(repo, "listInProgressAssignmentWindows");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(target.id, { Cookie: cookie }),
    )) as { overlaps: Array<{ title: string; timeWindow: string }> };

    // 只查一次（AC）：一次查询，不逐条 getJob、不随数据量增长。
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("worker-1");
    // 键只有 title 与 timeWindow（时间窗口已在服务端按语言格式化），
    // 地址、价格等其他 Job 字段不进 overlaps。
    expect(result.overlaps).toEqual([
      {
        title: "Wardrobe assembly",
        timeWindow: formatTimeWindow(held.timeWindow, "en"),
      },
    ]);
  });

  it("首尾相接不算重叠：held 的结束时刻正是本单的开始时刻时不进 overlaps", async () => {
    const { detail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const held = await seedOpenJob(repo);
    await repo.claimJob(held.id, "worker-1", new Date("2027-01-10T09:00:00Z"));
    // 目标单起点 = held 终点（22:00Z，首尾相接；半开区间不算重叠）。
    const target = await seedOpenJob(repo);
    await repo.updateJob({
      ...target,
      timeWindow: {
        start: new Date("2027-01-11T22:00:00Z"),
        end: new Date("2027-01-12T00:00:00Z"),
      },
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(target.id, { Cookie: cookie }),
    )) as { overlaps: Array<{ title: string; timeWindow: string }> };

    expect(result.overlaps).toEqual([]);
  });

  it("已 accepted 的单不算：Worker 交付完的单不再占时间段，不进 overlaps", async () => {
    const { detail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const held = await seedOpenJob(repo);
    const claimed = await repo.claimJob(
      held.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    if (claimed === undefined) {
      throw new Error(`claimJob(${held.id}, worker-1) 意外返回 undefined`);
    }
    // 照 repository-contract 的写法只改 Assignment（存储层不做状态机校验）。
    const moved = await repo.transitionAssignment(
      {
        ...claimed,
        status: "accepted",
        acceptedAt: new Date("2027-01-10T10:00:00Z"),
      },
      preconditionOf("grabbed", claimed),
    );
    if (moved === undefined) {
      throw new Error("把 Assignment 改成 accepted 的条件更新意外失败");
    }
    const target = await seedOpenJob(repo);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(target.id, { Cookie: cookie }),
    )) as { overlaps: Array<{ title: string; timeWindow: string }> };

    expect(result.overlaps).toEqual([]);
  });

  it("别的工人的进行中单不算：只按当前查看者的单算重叠", async () => {
    const { detail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    // worker-2 的进行中单（slot 0，与目标单同 slot 完全重叠）。
    await seedClaimedAssignment(repo, 0);
    const target = await seedOpenJob(repo);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(target.id, { Cookie: cookie }),
    )) as { overlaps: Array<{ title: string; timeWindow: string }> };

    expect(result.overlaps).toEqual([]);
  });

  it("条件不成立（本单 Worker 看自己的单）：不查 listInProgressAssignmentWindows，overlaps 是空数组", async () => {
    const { detail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const job = await seedOpenJob(repo);
    await repo.claimJob(job.id, "worker-1", new Date("2027-01-10T09:00:00Z"));
    const spy = vi.spyOn(repo, "listInProgressAssignmentWindows");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { overlaps: Array<{ title: string; timeWindow: string }> };

    expect(spy).not.toHaveBeenCalled();
    expect(result.overlaps).toEqual([]);
  });
});

describe("/worker/jobs/:jobId loader：内容翻译（#807）", () => {
  /** 中文原文的 open 单（阅读者 worker-1 没设 lang、默认 en）。 */
  async function seedChineseJob() {
    await seedWorkerRouteUsers(workerRouteState.repo!);
    return workerRouteState.repo!.saveJob({
      requesterId: "requester-1",
      title: "花园整理",
      description: { text: "修剪草坪并运走", lang: "zh-CN" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
      addressStreet: "12 Main Street",
      addressSuburb: "Mt Wellington",
      addressCity: "Auckland",
      addressPostcode: "1060",
      category: snapshotOfPreset("general-repair"),
    });
  }

  /** 标题英文、描述中文的双语 open 单（#3677）：标题按内容识别为 en。 */
  async function seedBilingualJob() {
    await seedWorkerRouteUsers(workerRouteState.repo!);
    return workerRouteState.repo!.saveJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "修剪草坪并运走", lang: "zh-CN" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
      addressStreet: "12 Main Street",
      addressSuburb: "Mt Wellington",
      addressCity: "Auckland",
      addressPostcode: "1060",
      category: snapshotOfPreset("general-repair"),
    });
  }

  it("阅读者语言与原文不同：标题、描述都带译文，Translator 依次收到正文和目标语言", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { detail, commitLogin } = await loadRoutes();
    const job = await seedChineseJob();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      title: string;
      translatedTitle?: string;
      description: { text: string; lang: string };
      translatedDescription?: string;
    };

    expect(result.title).toBe("花园整理");
    expect(result.translatedTitle).toBe("[en] 花园整理");
    expect(result.description).toEqual({
      text: "修剪草坪并运走",
      lang: "zh-CN",
    });
    expect(result.translatedDescription).toBe("[en] 修剪草坪并运走");
    // 串行（#806 的决定：翻译缓存在事务里占连接，不并发）。
    expect(translator.calls).toEqual([
      { text: "花园整理", toLang: "en" },
      { text: "修剪草坪并运走", toLang: "en" },
    ]);
  });

  // 标题语言按标题内容单独识别（#3677，#3648 拆 2）：标题英文、描述
  // 中文的双语单。zh-CN 阅读者：标题以 en 为源翻成 zh-CN（有译文才挂
  // 机翻标记）、描述同语言不翻；en 阅读者：标题不翻（无译文、不挂
  // 标记）、描述仍按 description.lang 以 zh-CN 为源翻成 en。
  it("标题英文、描述中文：标题按自己的语言翻（en 阅读者无标题译文），描述仍按 description.lang", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { detail, commitLogin } = await loadRoutes();
    const job = await seedBilingualJob();

    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const zhCookie = await commitLogin(new Request("http://x/"), "worker-1");
    const zh = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: zhCookie }),
    )) as {
      title: string;
      translatedTitle?: string;
      translatedDescription?: string;
    };
    expect(zh.title).toBe("Garden tidy-up");
    expect(zh.translatedTitle).toBe("[zh-CN] Garden tidy-up");
    expect(zh.translatedDescription).toBeUndefined();
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
    ]);

    await workerRouteState.repo!.updateUserLang("worker-1", "en");
    const enCookie = await commitLogin(new Request("http://x/"), "worker-1");
    const en = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: enCookie }),
    )) as {
      title: string;
      translatedTitle?: string;
      translatedDescription?: string;
    };
    expect(en.title).toBe("Garden tidy-up");
    expect(en.translatedTitle).toBeUndefined();
    expect(en.translatedDescription).toBe("[en] 修剪草坪并运走");
    // 调用列表是 zh-CN 轮的标题一次 + 本轮的描述一次：标题同语言、
    // 没有再调 Translator。
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
      { text: "修剪草坪并运走", toLang: "en" },
    ]);
  });

  it("Translator 抛错：loader 照常返回（页面 200），译文字段都是 undefined", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mockTranslation.translator = {
      translate: async () => {
        throw new Error("boom");
      },
    };
    const { detail, commitLogin } = await loadRoutes();
    const job = await seedChineseJob();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // translateContent 把翻译失败收口成 undefined，loader 不往外抛。
    const result = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      title: string;
      translatedTitle?: string;
      description: { text: string; lang: string };
      translatedDescription?: string;
    };

    expect(result.title).toBe("花园整理");
    expect(result.description).toEqual({
      text: "修剪草坪并运走",
      lang: "zh-CN",
    });
    expect(result.translatedTitle).toBeUndefined();
    expect(result.translatedDescription).toBeUndefined();
    // 标题、描述各翻译失败一次：每次恰好记一行 console.error，文案固定、
    // 不带正文（#1361）。
    expect(error.mock.calls).toEqual([
      ["内容翻译失败，显示原文（Error）"],
      ["内容翻译失败，显示原文（Error）"],
    ]);
    error.mockRestore();
  });
});

describe("/worker/jobs 可见性（#387，ADR 0009）", () => {
  it("Worker 改 Service Area 到远处 suburb 后：可抢列表不再含这张单，详情页面请求与 .data 请求都 404", async () => {
    const { detail, list, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 种子资料（Ōtāhuhu、50km）：Mt Wellington 在半径内，列表里有这张单。
    const visible = (await list.loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ id: string }>;
    };
    expect(visible.rows.map((row) => row.id)).toContain(job.id);

    // 改到 Christchurch：列表里没有，详情页面请求与 .data 请求都 404
    //（与 Job 不存在一致，不泄露原因）。
    await saveWorkerProfileFixture(workerRouteState.repo!, "worker-1", {
      suburb: "Riccarton",
      city: "Christchurch",
    });
    const after = (await list.loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ id: string }>;
    };
    expect(after.rows.map((row) => row.id)).not.toContain(job.id);
    expect(after.rows).toHaveLength(0);

    for (const url of [
      `http://x/worker/jobs/${job.id}`,
      `http://x/worker/jobs/${job.id}.data`,
    ]) {
      const caught = await catchThrown(() =>
        detail.loader({
          request: new Request(url, { headers: { Cookie: cookie } }),
          params: { jobId: job.id },
          context: {},
        } as Route.LoaderArgs),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    }
  });

  // #2808（UAT4 X4）：只缺 Equipment 是 ADR 0009 的唯一例外——页面与
  // .data 都 200，但 loader 数据只有 kind / lang / missingEquipment，
  // 不带 Job 的任何字段（标题、价格、描述、地址都不存在）。
  it("只缺 Equipment：列表不含、页面与 .data 都 200 且只有 kind / lang / missingEquipment，Grab 的 action 照旧 404（#2808）", async () => {
    const { detail, list, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!, undefined, {
      requiredEquipment: ["van"],
    });
    // seedWorkerRouteUsers 给全部装备；改成没有 van（Category 与
    // Service Area 照旧符合，唯一不可见原因是缺 Equipment）。
    await workerRouteState.repo!.saveWorkerProfile({
      userId: "worker-1",
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: ["general-repair"],
      equipment: ["car", "ute"],
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 抢单列表照旧不出现这张单（设计行为不变，GLOSSARY「Equipment」）。
    const rows = (await list.loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { rows: Array<{ id: string }> };
    expect(rows.rows.map((row) => row.id)).not.toContain(job.id);

    for (const url of [
      `http://x/worker/jobs/${job.id}`,
      `http://x/worker/jobs/${job.id}.data`,
    ]) {
      const result = (await detail.loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: { jobId: job.id },
        context: {},
      } as Route.LoaderArgs)) as Record<string, unknown>;
      expect(result).toEqual({
        kind: "equipmentMissing",
        lang: "en",
        missingEquipment: ["van"],
      });
    }

    // POST Grab 照旧 404（说明卡不放行抢单），Job 仍 open、没有 Assignment。
    for (const args of [
      actionArgs(job.id, { Cookie: cookie }),
      actionDataArgs(job.id, cookie),
    ]) {
      const caught = await catchThrown(() => detail.action(args));
      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    }
    expect((await workerRouteState.repo!.getJob(job.id))?.status).toBe("open");
    expect(await workerRouteState.repo!.listAssignments()).toEqual([]);
  });

  // AC3：同一张单、同一个 Worker——在 /worker/me 补上 Van（等价于
  // saveWorkerProfile 补齐装备）之前是说明卡，补上后同一链接走完整
  // 详情，Grab 的 action 放行并建立 Assignment。
  it("补上 Equipment 后再打开同一链接：完整详情 + Grab 放行 302 到 Assignment（#2808）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!, undefined, {
      requiredEquipment: ["van"],
    });
    await workerRouteState.repo!.saveWorkerProfile({
      userId: "worker-1",
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: ["general-repair"],
      equipment: ["car", "ute"],
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const loaderCall = () =>
      detail.loader({
        request: new Request(`http://x/worker/jobs/${job.id}`, {
          headers: { Cookie: cookie },
        }),
        params: { jobId: job.id },
        context: {},
      } as Route.LoaderArgs) as Promise<Record<string, unknown>>;

    // 补之前：说明卡。
    expect(await loaderCall()).toEqual({
      kind: "equipmentMissing",
      lang: "en",
      missingEquipment: ["van"],
    });

    // 补上 Van 保存后再打开同一链接：完整详情（title 等字段都下发）。
    await workerRouteState.repo!.saveWorkerProfile({
      userId: "worker-1",
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: ["general-repair"],
      equipment: ["car", "ute", "van"],
    });
    const after = await loaderCall();
    expect(after.kind).toBe("detail");
    expect(after.title).toBe("Garden tidy-up");

    // Grab 放行：302 到 Assignment 详情，Assignment 已建立。
    const result = await detail.action(
      actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
    );
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    const assignments = await workerRouteState.repo!.listAssignments();
    expect(assignments).toHaveLength(1);
    expect(assignments[0].workerId).toBe("worker-1");
    expect(assignments[0].jobId).toBe(job.id);
    expect((result as Response).headers.get("Location")).toBe(
      `/worker/assignments/${assignments[0].id}`,
    );
  });

  // 同时有别的不可见原因时说明卡不放行：仍 404，不借说明卡泄露原因
  //（#2808 AC2）。每条都测列表不含、页面与 .data 请求 404、Grab 的
  // action 404。
  it.each([
    {
      label: "被该 Requester Block",
      prepare: async () => {
        await workerRouteState.repo!.setRequesterMark(
          "requester-1",
          "worker-1",
          "block",
        );
      },
      workerId: "worker-1",
    },
    {
      label: "不在 Service Area",
      prepare: async () => {
        await workerRouteState.repo!.saveWorkerProfile({
          userId: "worker-1",
          homeSuburb: "Riccarton",
          homeCity: "Christchurch",
          radiusKm: 50,
          categoryIds: ["general-repair"],
          equipment: ["car", "ute"],
        });
      },
      workerId: "worker-1",
    },
    {
      label: "Category 不符",
      prepare: async () => {
        await workerRouteState.repo!.saveWorkerProfile({
          userId: "worker-1",
          homeSuburb: "Ōtāhuhu",
          homeCity: "Auckland",
          radiusKm: 50,
          // Job 是 general-repair，资料只留 gardening。
          categoryIds: ["gardening"],
          equipment: ["car", "ute"],
        });
      },
      workerId: "worker-1",
    },
    {
      label: "Favorite 专属期内",
      prepare: async (jobId: string) => {
        // 夹具时钟 2027-01-10T08:00Z：专属期到 08:30Z，非 Favorite 的
        // worker-2 hidden（写法照 #742 回归用例）。
        await workerRouteState.repo!.saveJobOpenPhase(jobId, {
          favoriteUntil: new Date("2027-01-10T08:30:00.000Z"),
          priorityUntil: new Date("2027-01-10T09:00:00.000Z"),
        });
      },
      workerId: "worker-2",
    },
    {
      label: "Job 不是 open",
      prepare: async () => {},
      workerId: "worker-1",
      status: "grabbed" as const,
    },
  ])(
    "缺 Equipment 且 $label：列表不含、页面与 .data 都 404，Grab 的 action 也 404（#2808）",
    async ({ label: _label, prepare, workerId, status }) => {
      const { detail, list, commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const job = await seedOpenJob(
        workerRouteState.repo!,
        undefined,
        status === undefined
          ? { requiredEquipment: ["van"] }
          : { requiredEquipment: ["van"], status },
      );
      // 两种 Worker 都改成没有 van：不可见原因是 Equipment + prepare
      // 里那一条，不掺别的。
      await workerRouteState.repo!.saveWorkerProfile({
        userId: workerId,
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
        categoryIds: ["general-repair"],
        equipment: ["car", "ute"],
      });
      await prepare(job.id);
      const cookie = await commitLogin(new Request("http://x/"), workerId);

      const rows = (await list.loader(
        jobsLoaderArgs({ Cookie: cookie }),
      )) as { rows: Array<{ id: string }> };
      expect(rows.rows.map((row) => row.id)).not.toContain(job.id);

      for (const url of [
        `http://x/worker/jobs/${job.id}`,
        `http://x/worker/jobs/${job.id}.data`,
      ]) {
        const caught = await catchThrown(() =>
          detail.loader({
            request: new Request(url, { headers: { Cookie: cookie } }),
            params: { jobId: job.id },
            context: {},
          } as Route.LoaderArgs),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      }

      for (const args of [
        actionArgs(job.id, { Cookie: cookie }),
        actionDataArgs(job.id, cookie),
      ]) {
        const caught = await catchThrown(() => detail.action(args));
        expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      }
    },
  );

  it("没有资料的 Worker 看不到任何 Job：列表空、详情 404；旧 Job（无 Category 快照）对有资料的 Worker 也不可见", async () => {
    const { detail, list, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    // seedWorkerRouteUsers 给 worker-1 / worker-2 都写了资料；这里另建
    // 一个没填资料的 Worker（仓库没有删除资料的接口）。
    await workerRouteState.repo!.createUser({
      id: "worker-3",
      phone: "+64210000009",
      role: "worker",
    });
    const noProfileCookie = await commitLogin(
      new Request("http://x/"),
      "worker-3",
    );

    const rows = (await list.loader(
      jobsLoaderArgs({ Cookie: noProfileCookie }),
    )) as { rows: Array<{ id: string }> };
    expect(rows.rows).toHaveLength(0);
    const caught = await catchThrown(() =>
      detail.loader(detailLoaderArgs(job.id, { Cookie: noProfileCookie })),
    );
    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);

    // 旧 Job（#173 之前、无 Category 快照）：有资料的 Worker 也看不到。
    const legacy = await seedOpenJob(workerRouteState.repo!, undefined, {
      legacy: true,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const legacyCaught = await catchThrown(() =>
      detail.loader(detailLoaderArgs(legacy.id, { Cookie: cookie })),
    );
    expect((legacyCaught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  // #581：待付款 / 支付失败的 Job 对 Worker 按不存在处理（ADR 0009），
  // 种子地址仍是可见的 Mt Wellington，测的才是状态过滤。页面请求、
  // .data 请求和 Grab 的 action（页面 / .data 两种 args）都 404，且
  // Job 状态、Assignment 都不动。
  it.each(["pendingPayment", "paymentFailed"] as const)(
    "%s 的 Job：列表不含、详情页面与 .data 请求都 404，Grab 的 action 也 404（#581）",
    async (status) => {
      const { detail, list, commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const job = await seedOpenJob(workerRouteState.repo!, undefined, {
        status,
      });
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const rows = (await list.loader(
        jobsLoaderArgs({ Cookie: cookie }),
      )) as { rows: Array<{ id: string }> };
      expect(rows.rows.map((row) => row.id)).not.toContain(job.id);

      for (const url of [
        `http://x/worker/jobs/${job.id}`,
        `http://x/worker/jobs/${job.id}.data`,
      ]) {
        const caught = await catchThrown(() =>
          detail.loader({
            request: new Request(url, { headers: { Cookie: cookie } }),
            params: { jobId: job.id },
            context: {},
          } as Route.LoaderArgs),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      }

      for (const args of [
        actionArgs(job.id, { Cookie: cookie }),
        actionDataArgs(job.id, cookie),
      ]) {
        const caught = await catchThrown(() => detail.action(args));
        expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      }
      expect((await workerRouteState.repo!.getJob(job.id))?.status).toBe(
        status,
      );
      expect(await workerRouteState.repo!.listAssignments()).toEqual([]);
    },
  );
});

// Job 发布照片（#2268，#1492 拆 5/6）：详情页的可见口径
//（visibleJobAndAssignment）比照片宽，照片按 /photos/:ref 同一份
// canViewJobPhoto 另判（#2267），判不可见的 Worker 拿到空 photoSrcs；
// 放行才查 refs，按 position 顺序拼 /photos/<ref>（同 Requester 详情页
// #2266 的拼法）。
describe("/worker/jobs/:jobId loader：Job 发布照片（#2268）", () => {
  // 有效形状的 ref（photo-ref 的小写 36 位 UUID；不用真写字节：loader
  // 只拼地址，取字节是 /photos/:ref 的事，#2267 已在那边测过）。
  const REF_A = "9b2c1e4a-0000-4000-8000-000000000003";
  const REF_B = "1a2b3c4d-0000-4000-8000-000000000001";

  /** 页面请求与 .data 请求各跑一次 loader，返回两次的结果（同价，#483
   *  起的口径；.data 的 params 仍是真实 jobId）。detail 由用例传入：
   *  loadRoutes 在用例开头调用过，这里不再 resetModules。 */
  async function loadDetailTwice(
    detail: typeof import("./worker.jobs.$jobId"),
    jobId: string,
    cookie: string,
  ) {
    return Promise.all(
      [
        `http://x/worker/jobs/${jobId}`,
        `http://x/worker/jobs/${jobId}.data`,
      ].map((url) =>
        detail.loader({
          request: new Request(url, { headers: { Cookie: cookie } }),
          params: { jobId },
          context: {},
        } as Route.LoaderArgs),
      ),
    );
  }

  it("可见 Worker 打开带照片的开放 Job：photoSrcs 按 position 顺序拼 /photos/<ref>（页面请求与 .data 请求同价）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.saveJobPhotoRefs(job.id, [REF_A, REF_B]);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const [page, dotData] = (await loadDetailTwice(
      detail,
      job.id,
      cookie,
    )) as Array<{ photoSrcs: string[] }>;
    expect(page.photoSrcs).toEqual([`/photos/${REF_A}`, `/photos/${REF_B}`]);
    expect(dotData.photoSrcs).toEqual([`/photos/${REF_A}`, `/photos/${REF_B}`]);
  });

  it("没有照片的开放 Job：photoSrcs 是空数组", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const [page] = (await loadDetailTwice(
      detail,
      job.id,
      cookie,
    )) as Array<{ photoSrcs: string[] }>;
    expect(page.photoSrcs).toEqual([]);
  });

  it("Grab 后的本单 Worker：详情页仍下发照片", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.saveJobPhotoRefs(job.id, [REF_A, REF_B]);
    await workerRouteState.repo!.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const [page] = (await loadDetailTwice(
      detail,
      job.id,
      cookie,
    )) as Array<{ photoSrcs: string[]; myAssignmentId: string | null }>;
    expect(page.myAssignmentId).not.toBeNull();
    expect(page.photoSrcs).toEqual([`/photos/${REF_A}`, `/photos/${REF_B}`]);
  });

  it("被别人抢走（非本单 Worker）：走精简分支，photoSrcs 不下发（页面请求与 .data 请求同价，PERM-029）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.saveJobPhotoRefs(job.id, [REF_A, REF_B]);
    await workerRouteState.repo!.claimJob(
      job.id,
      "worker-2",
      new Date("2027-01-10T09:00:00Z"),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const [page, dotData] = (await loadDetailTwice(
      detail,
      job.id,
      cookie,
    )) as Array<Record<string, unknown>>;
    expect(page).toEqual({
      kind: "taken",
      lang: "en",
      title: "Garden tidy-up",
      status: "grabbed",
    });
    expect(dotData).toEqual(page);
  });

  it("缺 Credential 的 Worker：详情页仍可见，photoSrcs 是空数组（#1492 评论 Q1–Q3：可见口径比照片宽）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.saveJobPhotoRefs(job.id, [REF_A, REF_B]);
    await workerRouteState.repo!.updateJob({
      ...job,
      requiredCredentials: ["electrician"],
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const [page] = (await loadDetailTwice(
      detail,
      job.id,
      cookie,
    )) as Array<{ photoSrcs: string[] }>;
    expect(page.photoSrcs).toEqual([]);
  });

  it("Job 已取消、与本人无 Assignment：走精简 closed 分支，照片引用不下发（#3424）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!, undefined, {
      status: "cancelled",
    });
    await workerRouteState.repo!.saveJobPhotoRefs(job.id, [REF_A, REF_B]);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const [page] = (await loadDetailTwice(
      detail,
      job.id,
      cookie,
    )) as Array<Record<string, unknown>>;
    // toEqual 当字段白名单：photoSrcs、价格、地址等键都不在精简数据里。
    expect(page).toEqual({
      kind: "cancelled",
      lang: "en",
      title: "Garden tidy-up",
      status: "cancelled",
    });
  });

  // AC3 回归（#3424）：Requester 取消已抢的单，本单 Worker 打开照旧走
  // 完整 detail，不是精简视图（照片按 #2267 终局口径不下发）。
  it("Requester 取消已抢的单：本单 Worker 打开照旧走 detail（照片按终局口径为空）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const job = await seedOpenJob(repo);
    await repo.saveJobPhotoRefs(job.id, [REF_A, REF_B]);
    const claimed = await repo.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    if (claimed === undefined) {
      throw new Error(`claimJob(${job.id}, worker-1) 意外返回 undefined`);
    }
    const stored = await repo.getJob(job.id);
    if (stored === undefined) {
      throw new Error("getJob failed");
    }
    await repo.updateJob({ ...stored, status: "cancelled" });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const [page] = (await loadDetailTwice(
      detail,
      job.id,
      cookie,
    )) as Array<{ kind: string; myAssignmentId: string | null; photoSrcs: string[] }>;
    expect(page.kind).toBe("detail");
    expect(page.myAssignmentId).toBe(claimed.id);
    expect(page.photoSrcs).toEqual([]);
  });

  // AC3 回归（#3424）：Time Window 开始后本人放弃、Job 转 expired——
  // getAssignmentForJob 跳过被放弃的行（myAssignmentId 为 null），本人
  // 打开仍要走完整 detail，loader 靠 workerHasAssignmentOnJob 的历史行
  // 兜底。去掉这个兜底这条会变红（走精简 expired 分支）。
  it("Time Window 开始后本人放弃、Job 转 expired：本人打开仍走 detail（myAssignmentId 为 null，靠历史行兜底）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const job = await seedOpenJob(repo);
    const claimed = await repo.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    if (claimed === undefined) {
      throw new Error(`claimJob(${job.id}, worker-1) 意外返回 undefined`);
    }
    // 照放弃规则的终局状态直接改仓储：withdrawn + abandonedAt，Job 转
    // expired（真正的放弃命令与退款记账在 marketplace 用例里锁）。
    const moved = await repo.transitionAssignment(
      {
        ...claimed,
        status: "withdrawn",
        abandonedAt: new Date("2027-01-10T10:00:00Z"),
      },
      preconditionOf("grabbed", claimed),
    );
    if (moved === undefined) {
      throw new Error("把 Assignment 改成 withdrawn + abandonedAt 的条件更新意外失败");
    }
    const stored = await repo.getJob(job.id);
    if (stored === undefined) {
      throw new Error("getJob failed");
    }
    await repo.updateJob({ ...stored, status: "expired" });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const [page] = (await loadDetailTwice(
      detail,
      job.id,
      cookie,
    )) as Array<{ kind: string; myAssignmentId: string | null }>;
    expect(page.kind).toBe("detail");
    // 在用行为空（getAssignmentForJob 跳过 abandoned 行）：入口没了，但
    // 完整详情照旧。
    expect(page.myAssignmentId).toBeNull();
  });

  it("Grab 后 Job 过期（Assignment 没放弃）：本单 Worker 也不下发照片（#2267 的终局状态口径）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.saveJobPhotoRefs(job.id, [REF_A, REF_B]);
    await workerRouteState.repo!.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    const stored = await workerRouteState.repo!.getJob(job.id);
    if (stored === undefined) {
      throw new Error("getJob failed");
    }
    await workerRouteState.repo!.updateJob({ ...stored, status: "expired" });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const [page] = (await loadDetailTwice(
      detail,
      job.id,
      cookie,
    )) as Array<{ photoSrcs: string[]; myAssignmentId: string | null }>;
    expect(page.myAssignmentId).not.toBeNull();
    expect(page.photoSrcs).toEqual([]);
  });
});

describe("/worker/jobs/:jobId action：抢单", () => {
  it("action 的 getJob 同样接 disputes（#426）：getServerDisputes 被调用，抢单照常成功", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const server = await import("../core/marketplace.server");
    const spy = vi.spyOn(server, "getServerDisputes");

    const result = await detail.action(
      actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    spy.mockRestore();
  });

  it("Worker 抢单成功：302 到 /worker/assignments/<assignment.id>，Assignment 已建立（Job 价格即 Worker 到手，不走网关）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await detail.action(
      actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    // 跳到 Assignment 详情，不是回到列表。
    expect(response.headers.get("Location")).toMatch(
      /^\/worker\/assignments\//,
    );
    const assignments = await workerRouteState.repo!.listAssignments();
    expect(assignments).toHaveLength(1);
    expect(assignments[0].workerId).toBe("worker-1");
    expect(assignments[0].jobId).toBe(job.id);
    expect(assignments[0].status).toBe("grabbed");
    expect(response.headers.get("Location")).toBe(
      `/worker/assignments/${assignments[0].id}`,
    );
    // Grab 不动钱（#49 决定 A1：抢单不调网关）。
    expect(await workerRouteState.repo!.listLedgerEntries()).toEqual([]);
  });

  it("抢单成功后，可抢列表里不再有这张单（别的 Worker 也看不到）", async () => {
    const { detail, list, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie1 = await commitLogin(new Request("http://x/"), "worker-1");
    const cookie2 = await commitLogin(new Request("http://x/"), "worker-2");

    await detail.action(
      actionArgs(job.id, { Cookie: cookie1 }, { form: GRAB_FORM }),
    );

    const rows = ((await list.loader(jobsLoaderArgs({ Cookie: cookie2 }))) as {
      rows: Array<{ id: string }>;
    }).rows;
    expect(rows.map((row) => row.id)).not.toContain(job.id);
    expect(rows).toHaveLength(0);
  });

  it("第二个 Worker 抢同一单：返回 409 和 taken: true，不是 500", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const result = (await detail.action(
      actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
    )) as {
      data: { taken: boolean };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(409);
    expect(result.data.taken).toBe(true);
    // #1415：taken 与 unavailable 互斥——被抢走的 409 不带 unavailable。
    expect(result.data).toEqual({ taken: true });
  });

  // #3751：锁等待超时 / 池取连接超时的落败方拿明确失败，不冒 500。
  // grab 的失败形态逐类断言：55P03 有 code、池耗尽只有 pg-pool 那条
  // 消息；「已被抢」优先于 busy——重读是 grabbed 照旧给 409 taken，
  // 不能被吞成 503。grab 抛普通 Error 照旧抛出的对照已有下面的
  // 「grab 抛普通错误且 Job 仍 open」用例（#483）。
  const grabBusyErrorCases = [
    { label: "锁等待超时（55P03）", error: Object.assign(new Error("could not obtain lock on row"), { code: "55P03" }) },
    { label: "池取连接超时（pg-pool 无 code 的那条消息）", error: new Error("timeout exceeded when trying to connect") },
  ] as const;
  it.each(grabBusyErrorCases)(
    "grab 抛$label、Job 仍 open：503 busy（不是 500），无新 Assignment、Job 状态不变",
    async ({ error }) => {
      const { detail, commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const job = await seedOpenJob(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const server = await import("../core/marketplace.server");
      const original = server.getServerMarketplace;
      const spy = vi
        .spyOn(server, "getServerMarketplace")
        .mockImplementation(() => {
          // commands.grab 调 marketplace.grab：换掉它让它抛忙错误，
          // getJob 等其余命令照常（重读走真实仓储）。
          const marketplace = original();
          return { ...marketplace, grab: () => Promise.reject(error) };
        });

      try {
        const result = (await detail.action(
          actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
        )) as { data: Record<string, unknown>; init: ResponseInit };

        expect(result.init.status).toBe(503);
        expect(result.data).toEqual({ busy: true });
        // 503 不是 500：状态码逐类断言（AC）。
        expect(result.init.status).not.toBe(500);
      } finally {
        spy.mockRestore();
      }
      // busy 分支不产生副作用：Job 仍 open、没有新 Assignment。
      expect((await workerRouteState.repo!.getJob(job.id))?.status).toBe(
        "open",
      );
      expect(await workerRouteState.repo!.listAssignments()).toEqual([]);
    },
  );

  it("grab 抛锁超时（55P03）、重读是 grabbed：409 taken——「已被抢」不被误判成 busy", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");
    const server = await import("../core/marketplace.server");
    const original = server.getServerMarketplace;
    const lockTimeout = Object.assign(new Error("could not obtain lock on row"), {
      code: "55P03",
    });
    const spy = vi
      .spyOn(server, "getServerMarketplace")
      .mockImplementation(() => {
        const marketplace = original();
        return { ...marketplace, grab: () => Promise.reject(lockTimeout) };
      });

    try {
      const result = (await detail.action(
        actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
      )) as { data: Record<string, unknown>; init: ResponseInit };

      expect(result.init.status).toBe(409);
      expect(result.data).toEqual({ taken: true });
      expect("busy" in result.data).toBe(false);
    } finally {
      spy.mockRestore();
    }
    // 已有的那张 Assignment 仍是 worker-1 的，busy 分支没有加新的。
    const assignments = await workerRouteState.repo!.listAssignments();
    expect(assignments).toHaveLength(1);
    expect(assignments[0].workerId).toBe("worker-1");
  });

  it("grab 抛锁超时、catch 里重读 Job 也撞池超时：503 busy（重读失败不冒 500）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const server = await import("../core/marketplace.server");
    const original = server.getServerMarketplace;
    const lockTimeout = Object.assign(new Error("could not obtain lock on row"), {
      code: "55P03",
    });
    const poolTimeout = new Error("timeout exceeded when trying to connect");
    const spy = vi
      .spyOn(server, "getServerMarketplace")
      .mockImplementation(() => {
        const marketplace = original();
        // action 对 marketplace.getJob 的调用：第 1 次是开头的 404 检查
        //（照常成功），第 2 次是 catch 里的重读（抛池超时）。
        let getJobCalls = 0;
        return {
          ...marketplace,
          grab: () => Promise.reject(lockTimeout),
          getJob: (...args: Parameters<typeof marketplace.getJob>) => {
            getJobCalls += 1;
            return getJobCalls === 1
              ? marketplace.getJob(...args)
              : Promise.reject(poolTimeout);
          },
        };
      });

    try {
      const result = (await detail.action(
        actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
      )) as { data: Record<string, unknown>; init: ResponseInit };

      expect(result.init.status).toBe(503);
      expect(result.data).toEqual({ busy: true });
    } finally {
      spy.mockRestore();
    }
    expect(await workerRouteState.repo!.listAssignments()).toEqual([]);
  });

  /**
   * 把 server 上的 marketplace 换成「grab 先真写（Assignment 已提交）再抛
   * error」的那一份（#3874、#3899 的用例）：只替换成 reject 的话
   * Assignment 根本没建，到不了「已提交」的状态。传 lookupFailure 时，
   * 提交之后 action 自己查 Assignment 归属的那一次以它失败。hooks 是
   * #3899 竞态形态用的两个改法（都不传时同上）：
   * - commit：真正的提交（grab 的实参原样带入），默认照真实 grab 由
   *   当前 Worker 抢到。
   * - lookup：提交之后 action 自己查归属的那一次交给它（real 是真实
   *   查询）。
   * 要在 loadRoutes() 之后调用（它会 resetModules），返回 restore。
   */
  async function stubGrabCommittedThenThrows(
    error: unknown,
    lookupFailure?: unknown,
    hooks: {
      commit?: (
        marketplace: Marketplace,
        args: Parameters<Marketplace["grab"]>,
      ) => Promise<unknown>;
      lookup?: (
        real: Marketplace["getAssignmentForJob"],
        args: Parameters<Marketplace["getAssignmentForJob"]>,
      ) => Promise<Assignment | undefined>;
    } = {},
  ): Promise<() => void> {
    const server = await import("../core/marketplace.server");
    const original = server.getServerMarketplace;
    const commit =
      hooks.commit ?? ((marketplace, args) => marketplace.grab(...args));
    const spy = vi
      .spyOn(server, "getServerMarketplace")
      .mockImplementation(() => {
        const marketplace = original();
        // action 一次请求只调一次 getServerMarketplace：这两个数只在本次
        // 请求内有效，不跨请求。
        let committed = false;
        let lookupsAfterCommit = 0;
        const real: Marketplace["getAssignmentForJob"] = (jobId) =>
          marketplace.getAssignmentForJob(jobId);
        return {
          ...marketplace,
          // 先真写（Assignment 提交），再模拟提交后的步骤抛错。
          grab: async (...args: Parameters<Marketplace["grab"]>) => {
            await commit(marketplace, args);
            committed = true;
            throw error;
          },
          // grab 之前查归属的都照常（开头的 404 检查、visibleJobForGrab
          // 都走 commands.getJob / visibleJobAndAssignment）。提交之后查
          // 两次：第 1 次是 catch 里重读 Job 带的（commands.getJob →
          // visibleJobAndAssignment），第 2 次才是 action 自己查归属——
          // 只让第 2 次变，不然错误会从重读那条已有的分支出去，测不到
          // 归属查询的处理。
          getAssignmentForJob: (
            ...args: Parameters<Marketplace["getAssignmentForJob"]>
          ) => {
            if (committed) {
              lookupsAfterCommit += 1;
              if (lookupsAfterCommit >= 2) {
                if (hooks.lookup !== undefined) {
                  return hooks.lookup(real, args);
                }
                if (lookupFailure !== undefined) {
                  return Promise.reject(lookupFailure);
                }
              }
            }
            return real(...args);
          },
        };
      });
    return () => spy.mockRestore();
  }

  // #3874：claimJob 事务已提交，之后的步骤再抛错时（仓库层提交后发
  // NOTIFY、连接在回包前断开），Worker 其实已经抢到。失败分支重读到
  // grabbed 不能直接判「被别人抢走」：先看这张单的 Assignment 归属，是
  // 当前 Worker 的就按成功跳转。提交后步骤抛什么错都一样处理：忙错误
  //（55P03）与普通错误都列上。
  const committedLockTimeout = Object.assign(
    new Error("could not obtain lock on row"),
    { code: "55P03" },
  );
  const committedPoolTimeout = new Error(
    "timeout exceeded when trying to connect",
  );
  const afterCommitError = new Error("connection terminated unexpectedly");
  const lookupBoom = new Error("lookup blew up");
  const grabCommittedErrorCases = [
    { label: "锁等待超时（55P03）", error: committedLockTimeout },
    { label: "普通错误", error: afterCommitError },
  ] as const;
  it.each(grabCommittedErrorCases)(
    "claimJob 已提交、随后抛$label：当前 Worker 得到成功结果（302 到自己的 Assignment）而不是 409，只记一条日志；另一 Worker 再抢同一单仍得 409 taken，始终只有一个 Assignment（#3874）",
    async ({ error }) => {
      const { detail, commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const job = await seedOpenJob(workerRouteState.repo!);
      const cookie1 = await commitLogin(new Request("http://x/"), "worker-1");
      const cookie2 = await commitLogin(new Request("http://x/"), "worker-2");
      const restore = await stubGrabCommittedThenThrows(error);
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const assignmentsOf = async () => workerRouteState.repo!.listAssignments();

      try {
        const result = await detail.action(
          actionArgs(job.id, { Cookie: cookie1 }, { form: GRAB_FORM }),
        );

        // 成功路径同一个结果：302 到自己的 Assignment，不是 409 taken。
        expect(result).toBeInstanceOf(Response);
        const response = result as Response;
        expect(response.status).toBe(302);
        const assignments = await assignmentsOf();
        expect(assignments).toHaveLength(1);
        expect(assignments[0].workerId).toBe("worker-1");
        expect(assignments[0].jobId).toBe(job.id);
        expect(response.headers.get("Location")).toBe(
          `/worker/assignments/${assignments[0].id}`,
        );
        // 抢单其实已成功、只是后面出错：记一条日志，文案完整比对
        //（formatErrorForLog 已脱敏），不只有错误名。
        expect(logged).toHaveBeenCalledTimes(1);
        expect(logged.mock.calls).toEqual([
          [
            `grab ${job.id} committed but failed afterwards: ${formatErrorForLog(error)}`,
          ],
        ]);
      } finally {
        logged.mockRestore();
        restore();
      }

      // 另一个 Worker 抢同一张单：走真实 core，照旧 409 taken，不会出现
      // 第二个 Assignment。
      const taken = (await detail.action(
        actionArgs(job.id, { Cookie: cookie2 }, { form: GRAB_FORM }),
      )) as { data: Record<string, unknown>; init: ResponseInit };

      expect(taken.init.status).toBe(409);
      expect(taken.data).toEqual({ taken: true });
      const after = await assignmentsOf();
      expect(after).toHaveLength(1);
      expect(after[0].workerId).toBe("worker-1");
      expect(after[0].jobId).toBe(job.id);
    },
  );

  // 同一个分支的另一半（#3874）：Assignment 是当前 Worker 的，但 Job 在
  // 这次提交之前就已经是 grabbed——他本来就持有这张单（双击、503 后
  // 重试、旧页面再提交）。按成功跳转，这次没有东西出错，不记 error
  // 日志。不加 stub，走真实 core。
  it("抢赢的 Worker 重复提交抢单：302 到自己的 Assignment（不是 409 taken），不记 error 日志、不产生第二个 Assignment（#3874）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const first = await detail.action(
      actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
    );
    expect(first).toBeInstanceOf(Response);
    expect((first as Response).status).toBe(302);
    const firstLocation = (first as Response).headers.get("Location");
    expect(firstLocation).toMatch(/^\/worker\/assignments\//);

    // 重复提交：同一个 Worker 对同一张单再 POST 一次。
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    let again: unknown;
    try {
      again = await detail.action(
        actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
      );
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
    expect(again).toBeInstanceOf(Response);
    expect((again as Response).status).toBe(302);
    expect((again as Response).headers.get("Location")).toBe(firstLocation);
    const assignments = await workerRouteState.repo!.listAssignments();
    expect(assignments).toHaveLength(1);
    expect(firstLocation).toBe(`/worker/assignments/${assignments[0].id}`);
  });

  // 归属查询本身失败：归属未知时不能下结论——既不能回 409 taken（可能
  // 就是当前 Worker 抢到的），也不能当成功跳转。原错误忙、或归属查询抛
  // 忙 → 503 busy（Worker 重试后重读、查归属落到正确结果）。
  const lookupBusyCases = [
    {
      label: "原错误是锁等待超时、归属查询抛池超时",
      error: committedLockTimeout,
      lookup: committedPoolTimeout,
    },
    {
      label: "原错误是普通错误、归属查询抛池超时",
      error: afterCommitError,
      lookup: committedPoolTimeout,
    },
    {
      label: "原错误是锁等待超时、归属查询抛普通错误",
      error: committedLockTimeout,
      lookup: lookupBoom,
    },
  ] as const;
  it.each(lookupBusyCases)(
    "claimJob 已提交、$label：503 busy（不是 500，也不是 409 taken），已提交的 Assignment 还在、只有这一个；同一个 Worker 重试后 302 到自己的 Assignment（#3874）",
    async ({ error, lookup }) => {
      const { detail, commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const job = await seedOpenJob(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const restore = await stubGrabCommittedThenThrows(error, lookup);
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        const result = (await detail.action(
          actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
        )) as { data: Record<string, unknown>; init: ResponseInit };

        expect(result.init.status).toBe(503);
        expect(result.data).toEqual({ busy: true });
        // 归属没查到：不记「已提交、按成功处理」那条日志。
        expect(logged).not.toHaveBeenCalled();
      } finally {
        logged.mockRestore();
        restore();
      }
      const assignments = await workerRouteState.repo!.listAssignments();
      expect(assignments).toHaveLength(1);
      expect(assignments[0].workerId).toBe("worker-1");
      expect(assignments[0].jobId).toBe(job.id);

      // 503 是可重试的：同一个 Worker 再提交一次（真实 core），这次查得到
      // 归属，落到他自己的 Assignment——不是 409，也不产生第二个
      // Assignment。重试时 core 抛的是「已不 open」，这次没有东西出错，
      // 不记 error 日志。
      const retryLogged = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      let retry: unknown;
      try {
        retry = await detail.action(
          actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
        );
        expect(retryLogged).not.toHaveBeenCalled();
      } finally {
        retryLogged.mockRestore();
      }
      expect(retry).toBeInstanceOf(Response);
      const retried = retry as Response;
      expect(retried.status).toBe(302);
      expect(retried.headers.get("Location")).toBe(
        `/worker/assignments/${assignments[0].id}`,
      );
      expect(await workerRouteState.repo!.listAssignments()).toHaveLength(1);
    },
  );

  // 两个都不是忙错误：没有可重试的依据，原样抛出（不吞成 503 / 409 /
  // 302），冒出的是阻断这次请求的归属查询错误。
  it("claimJob 已提交后抛普通错误、重读是 grabbed、查 Assignment 归属也抛普通错误：原样抛出，不吞成 503 busy、409 taken 或成功跳转（#3874）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const restore = await stubGrabCommittedThenThrows(
      afterCommitError,
      lookupBoom,
    );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const caught = await catchThrown(() =>
        detail.action(
          actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
        ),
      );
      expect(caught).toBe(lookupBoom);
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
      restore();
    }
    const assignments = await workerRouteState.repo!.listAssignments();
    expect(assignments).toHaveLength(1);
    expect(assignments[0].workerId).toBe("worker-1");
    expect(assignments[0].jobId).toBe(job.id);
  });

  // #3899（#3895 审核）：重读 Job 和查归属是两次独立读取，归属不能只看
  // workerId。当前 Worker 以前在这张单上被判过 No-show（withdrawn +
  // noShowAt、不写 abandonedAt 的旧行），现在的持有人恰好在两次读取之间
  // 放弃：currentAssignmentForJob 跳过放弃行，退回到那条 No-show 行。只比
  // workerId 会把他 302 到一条已撤回的 Assignment，还多记一条误报的
  // 「committed but failed afterwards」；归属还得是在用的 grabbed 才算他
  // 抢到的，否则按「不是他抢到的」回 409 taken。No-show 行只能在归属查询
  // 上伪造：真给当前 Worker 在仓储里写一条，commands.grab 先过
  // grabBlockersFor 就抛 noShowOnThisJob，到不了这个分支。
  it("grab 出错、重读是 grabbed，但归属查询退回到当前 Worker 的 No-show 旧行（withdrawn + noShowAt）：409 taken，不 302 到已撤回的 Assignment、不记 committed 日志（#3899）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const noShowAt = new Date("2027-01-10T10:00:00Z");
    // action 自己那次归属查询交出去的行（下面断言它确实交出去了）。
    let ownerRow: Assignment | undefined;
    const restore = await stubGrabCommittedThenThrows(
      afterCommitError,
      undefined,
      {
        // 别人真持有这张单，随后当前 Worker 的 grab 以普通错误失败（不用
        // 忙错误，免得走 503）。
        commit: async (_marketplace, [, jobId]) => {
          await workerRouteState.repo!.claimJob(
            jobId,
            "worker-2",
            new Date("2027-01-10T09:00:00Z"),
          );
        },
        lookup: async (real, [jobId]) => {
          const held = await real(jobId);
          if (held === undefined) {
            throw new Error("worker-2 持有的 Assignment 意外查不到");
          }
          // 以真实持有的那条为底，改成当前 Worker 的 No-show 行。
          ownerRow = {
            ...held,
            workerId: "worker-1",
            status: "withdrawn",
            noShowAt,
          };
          return ownerRow;
        },
      },
    );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const result = (await detail.action(
        actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
      )) as { data: Record<string, unknown>; init: ResponseInit };

      // stub 确实生效：归属判定拿到的是当前 Worker 的 No-show 行
      //（withdrawn + noShowAt、没有 abandonedAt，currentAssignmentForJob
      // 不会跳过它）。
      expect(ownerRow?.workerId).toBe("worker-1");
      expect(ownerRow?.status).toBe("withdrawn");
      expect(ownerRow?.noShowAt?.getTime()).toBe(noShowAt.getTime());
      expect(ownerRow?.abandonedAt).toBeUndefined();
      // 不是他抢到的：409 taken，不是 302 到那条已撤回的 Assignment。
      expect(result).not.toBeInstanceOf(Response);
      expect(result.init.status).toBe(409);
      expect(result.data).toEqual({ taken: true });
      // 提交前 Job 是 open，不加状态检查的话这里会误记一条「grab …
      // committed but failed afterwards」；这次抢单没有提交，一条 error
      // 日志都不记。
      expect(logged).toHaveBeenCalledTimes(0);
    } finally {
      logged.mockRestore();
      restore();
    }
    // 判定不动任何状态：Job 仍由 worker-2 持有，Assignment 只有他那一条。
    expect((await workerRouteState.repo!.getJob(job.id))?.status).toBe(
      "grabbed",
    );
    const assignments = await workerRouteState.repo!.listAssignments();
    expect(assignments).toHaveLength(1);
    expect(assignments[0].workerId).toBe("worker-2");
    expect(assignments[0].jobId).toBe(job.id);
    expect(assignments[0].status).toBe("grabbed");
  });

  // #3899 的反面：Job 在签到、提交凭证、验收期间一直是 grabbed，只认
  // Assignment 是 grabbed 会把持有人（已 checkedIn / evidenceSubmitted）
  // 用旧页面或重试再提交的抢单判成 409 taken。持有人的在用行不论进行到
  // 哪个状态，都按成功路径 302 回自己的 Assignment。
  it.each(["checkedIn", "evidenceSubmitted"] as const)(
    "grab 出错、重读是 grabbed，归属是当前 Worker 已推进到 %s 的在用行：302 回自己的 Assignment，不回 409 taken（#3899）",
    async (status) => {
      const { detail, commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const job = await seedOpenJob(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      let ownerRow: Assignment | undefined;
      const restore = await stubGrabCommittedThenThrows(
        afterCommitError,
        undefined,
        {
          commit: async (_marketplace, [, jobId]) => {
            await workerRouteState.repo!.claimJob(
              jobId,
              "worker-1",
              new Date("2027-01-10T09:00:00Z"),
            );
          },
          lookup: async (real, [jobId]) => {
            const held = await real(jobId);
            if (held === undefined) {
              throw new Error("worker-1 持有的 Assignment 意外查不到");
            }
            ownerRow = { ...held, status };
            return ownerRow;
          },
        },
      );
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        const result = await detail.action(
          actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
        );
        expect(ownerRow?.status).toBe(status);
        expect(result).toBeInstanceOf(Response);
        const response = result as Response;
        expect(response.status).toBe(302);
        expect(response.headers.get("Location")).toBe(
          `/worker/assignments/${ownerRow!.id}`,
        );
      } finally {
        logged.mockRestore();
        restore();
      }
    },
  );

  // #1415：取消 / 过期的单不是「被抢走」——Core 的 grab 对一切非 open 的
  // 单抛同一个普通 Error，action 重读后按状态分流：grabbed 才是 taken，
  // 这两种是 unavailable。
  it.each(["cancelled", "expired"] as const)(
    "%s 的单再抢单：页面请求与 .data 请求都返回 409 和 unavailable: true（不是 taken），不产生 Assignment、Job 状态不变",
    async (status) => {
      const { detail, commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const job = await seedOpenJob(workerRouteState.repo!, undefined, {
        status,
      });
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const results = (await Promise.all([
        detail.action(
          actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
        ),
        detail.action(actionDataArgs(job.id, cookie, GRAB_FORM)),
      ])) as Array<{ data: Record<string, unknown>; init: ResponseInit }>;

      for (const result of results) {
        expect(result.init.status).toBe(409);
        expect(result.data).toEqual({ unavailable: true });
        expect("taken" in result.data).toBe(false);
      }
      expect(await workerRouteState.repo!.listAssignments()).toEqual([]);
      expect((await workerRouteState.repo!.getJob(job.id))?.status).toBe(status);
    },
  );

  it("Time Window 与进行中工单重叠被拦（#483）：页面请求与 .data 请求都返回 409 和 grabRejected: timeWindowOverlap，Job 仍 open、无新 Assignment", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 同 slot 0：第二张的时间窗与第一张完全重叠。
    const first = await seedOpenJob(workerRouteState.repo!);
    const second = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.claimJob(
      first.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const args of [
      actionArgs(second.id, { Cookie: cookie }, { form: GRAB_FORM }),
      actionDataArgs(second.id, cookie, GRAB_FORM),
    ]) {
      const result = (await detail.action(args)) as {
        data: { grabRejected: string };
        init: ResponseInit;
      };
      expect(result.init.status).toBe(409);
      expect(result.data.grabRejected).toBe("timeWindowOverlap");
    }
    // 拦下时 Job 保持 open、没有第二个 Assignment（#479 的保证）。
    const jobs = await workerRouteState.repo!.listJobs();
    expect(jobs.find((row) => row.id === second.id)?.status).toBe("open");
    expect(await workerRouteState.repo!.listAssignments()).toHaveLength(1);
  });

  it("达到 Tier 并发上限被拦（#483）：页面请求与 .data 请求都返回 409 和 grabRejected: concurrencyLimit，Job 仍 open、无新 Assignment", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const first = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.claimJob(
      first.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    // newcomer 上限降到 1（#482）：第二张时间窗不重叠（slot 1）也被拦。
    await workerRouteState.repo!.saveTierRules(withNewcomerLimit(1));
    const second = await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 1,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const args of [
      actionArgs(second.id, { Cookie: cookie }, { form: GRAB_FORM }),
      actionDataArgs(second.id, cookie, GRAB_FORM),
    ]) {
      const result = (await detail.action(args)) as {
        data: { grabRejected: string };
        init: ResponseInit;
      };
      expect(result.init.status).toBe(409);
      expect(result.data.grabRejected).toBe("concurrencyLimit");
    }
    const jobs = await workerRouteState.repo!.listJobs();
    expect(jobs.find((row) => row.id === second.id)?.status).toBe("open");
    expect(await workerRouteState.repo!.listAssignments()).toHaveLength(1);
  });

  // #1960：被 Ban 的 Worker 手动 Grab 被拒。#1971 起 Ban 进了
  // GRAB_BLOCKER_PRIORITY 首位，拒绝由命令层的事先评估（与详情页同一
  // 套口径）抛出、action 转 409：这条用例锁的是「命令层不吞掉 banned、
  // 409 带原因码回到页面」这一段接线。
  it("被 Ban 的 Worker 抢单被拦（#1960）：页面请求与 .data 请求都返回 409 和 grabRejected: banned，Job 仍 open、无新 Assignment", async () => {
    const { detail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const job = await seedOpenJob(repo);
    // worker-1 是 seedWorkerRouteUsers 建的真实用户，可直接下 Ban
    //（banWorker 对不存在的用户抛错；不设到期，持续到解除）。
    await repo.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Repeated no-shows after acceptance",
      expiresAt: null,
      at: new Date("2027-01-09T08:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const args of [
      actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
      actionDataArgs(job.id, cookie, GRAB_FORM),
    ]) {
      const result = (await detail.action(args)) as {
        data: { grabRejected: string };
        init: ResponseInit;
      };
      expect(result.init.status).toBe(409);
      expect(result.data.grabRejected).toBe("banned");
    }
    // 拦下时 Job 保持 open、没有新 Assignment。
    const jobs = await repo.listJobs();
    expect(jobs.find((row) => row.id === job.id)?.status).toBe("open");
    expect(await repo.listAssignments()).toHaveLength(0);
  });

  // #1049（#743 拆 1/2）：Priority Window 内 Tier 不够（waiting）的
  // Worker 看得到详情，但 Grab 被命令层拦下（openPhase）。阶段记录直接
  // 写：夹具时钟 2027-01-10T08:00Z，favoriteUntil 已过、priorityUntil
  // 在 1 小时后，正处 Priority Window；worker-1 是 newcomer（默认规则
  // 下 senior / certified 都够不着），openPhaseAccessFor 判 waiting。
  it("Priority Window 内 Tier 不够被拦（#1049）：页面请求与 .data 请求都返回 409 和 grabRejected: openPhase，Job 仍 open、无新 Assignment", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.saveJobOpenPhase(job.id, {
      favoriteUntil: new Date("2027-01-10T07:00:00Z"),
      priorityUntil: new Date("2027-01-10T09:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const args of [
      actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
      actionDataArgs(job.id, cookie, GRAB_FORM),
    ]) {
      const result = (await detail.action(args)) as {
        data: { grabRejected: string };
        init: ResponseInit;
      };
      expect(result.init.status).toBe(409);
      expect(result.data.grabRejected).toBe("openPhase");
    }
    // 拒绝不留副作用：Job 仍 open、没有 Assignment（#1049 的保证）。
    const jobs = await workerRouteState.repo!.listJobs();
    expect(jobs.find((row) => row.id === job.id)?.status).toBe("open");
    expect(await workerRouteState.repo!.listAssignments()).toEqual([]);
  });

  // #501（#14 验收标准 3）：缺 Credential 的拒绝要说明缺哪一项。action
  // 返回 409 + grabRejected: credentialMissing + missing（类型 id），页面
  // 用 loader 的 id→name 映射转成名称。seedOpenJob 不收
  // requiredCredentials，seed 后用 updateJob 补上。
  it("缺少 Job 所需 Credential 被拦（#501）：页面请求与 .data 请求都返回 409、grabRejected: credentialMissing 和 missing，Job 仍 open、无新 Assignment", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.updateJob({
      ...job,
      requiredCredentials: ["electrician"],
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const args of [
      actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
      actionDataArgs(job.id, cookie, GRAB_FORM),
    ]) {
      const result = (await detail.action(args)) as {
        data: { grabRejected: string; missing: string[] };
        init: ResponseInit;
      };
      expect(result.init.status).toBe(409);
      expect(result.data.grabRejected).toBe("credentialMissing");
      expect(result.data.missing).toEqual(["electrician"]);
    }
    // 拒绝不留副作用：Job 仍 open、没有 Assignment（#624 的保证）。
    const jobs = await workerRouteState.repo!.listJobs();
    expect(jobs.find((row) => row.id === job.id)?.status).toBe("open");
    expect(await workerRouteState.repo!.listAssignments()).toEqual([]);
  });

  // #898：Reliability 暂停期内（7 天内放弃 3 次）Grab 被 Core 拒绝，
  // action 走既有 isGrabRejectedError 分支回 409 + grabRejected: suspended。
  // 造数据用夹具 marketplace（getServerMarketplace，与 action 同一单例）：
  // 夹具时钟 2027-01-10T08:00、seedOpenJob 默认 36h 后开工（放弃 → light）；
  // slot 每档错开 3h，三张互不重叠。InMemoryDisputeStore 没有直接塞败诉
  // 事件的方法，路由测试只用 Abandonment 造被拒（败诉路径由 Core 测试覆盖）。
  it("Reliability 暂停期内被拦（#898）：页面请求与 .data 请求都返回 409 和 grabRejected: suspended，Job 仍 open、无新 Assignment", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { getServerMarketplace } = await import("../core/marketplace.server");
    const marketplace = getServerMarketplace();
    for (let slot = 0; slot < 3; slot += 1) {
      const job = await seedOpenJob(workerRouteState.repo!, undefined, {
        slot,
      });
      const assignment = await marketplace.grab("worker-1", job.id);
      await marketplace.abandon("worker-1", assignment.id);
    }
    const target = await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 3,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const args of [
      actionArgs(target.id, { Cookie: cookie }, { form: GRAB_FORM }),
      actionDataArgs(target.id, cookie, GRAB_FORM),
    ]) {
      const result = (await detail.action(args)) as {
        data: { grabRejected: string };
        init: ResponseInit;
      };
      expect(result.init.status).toBe(409);
      expect(result.data.grabRejected).toBe("suspended");
    }
    // 拒绝不留副作用：目标单仍 open、没有 Assignment（库里只有三条被
    // 放弃的记录）。
    const jobs = await workerRouteState.repo!.listJobs();
    expect(jobs.find((row) => row.id === target.id)?.status).toBe("open");
    expect(
      (await workerRouteState.repo!.listAssignments()).filter(
        (a) => a.jobId === target.id,
      ),
    ).toHaveLength(0);
  });

  // #855（#751 之三）：Worker 打开页面后价格变了再提交旧价格：Core 在
  // 原子段里比价拒绝（#854），action 走既有 isGrabRejectedError 分支回
  // 409 + grabRejected: priceChanged；409 触发 shouldRevalidate 重跑
  // loader，页面显示新价格（渲染测试覆盖）。造「价格变了」用 updateJob
  // 直接改内存替身（不要用 changeJobPrice：seedOpenJob 的 Job 没有账本
  // 记录会报错）；比价在同步段里读同一 store，场景成立。
  it("Job 价格变了再提交旧价格（#855）：页面请求与 .data 请求都返回 409 和 grabRejected: priceChanged，Job 仍 open、无新 Assignment、账本条目不变", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const ledgerBefore = await workerRouteState.repo!.listLedgerEntries();
    await workerRouteState.repo!.updateJob({ ...job, price: 15000 });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const args of [
      actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
      actionDataArgs(job.id, cookie, GRAB_FORM),
    ]) {
      const result = (await detail.action(args)) as {
        data: { grabRejected: string };
        init: ResponseInit;
      };
      expect(result.init.status).toBe(409);
      expect(result.data.grabRejected).toBe("priceChanged");
    }
    // 拒绝不留副作用：Job 仍 open（价格是新值）、没有 Assignment、账本
    // 条目不变（写法照 operator.payouts.test.ts 的前后对比）。
    const jobs = await workerRouteState.repo!.listJobs();
    expect(jobs.find((row) => row.id === job.id)?.status).toBe("open");
    expect(await workerRouteState.repo!.listAssignments()).toEqual([]);
    expect(await workerRouteState.repo!.listLedgerEntries()).toEqual(
      ledgerBefore,
    );
  });

  // #2659：本 Job 上被判过 No-show 的 Worker 再抢（重新放出后 Job 回
  // open）被拦。No-show 行照 Core 用例的存储直写（claimJob → withdrawn +
  // noShowAt → Job 回 open，不依赖 reopenAfterNoShow 命令），锁定
  // 「Core 抛 noShowOnThisJob → action 转 409 回页面」的接线。
  it("本 Job 已判 No-show 的 Worker 抢单被拦（#2659）：页面请求与 .data 请求都返回 409 和 grabRejected: noShowOnThisJob，Job 仍 open、无新 Assignment", async () => {
    const { detail, commitLogin } = await loadRoutes();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const job = await seedOpenJob(repo);
    const claimed = await repo.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    if (claimed === undefined) {
      throw new Error(`claimJob(${job.id}, worker-1) 意外返回 undefined`);
    }
    const noShowAt = new Date("2027-01-10T10:00:00Z");
    const moved = await repo.transitionAssignmentAndJobWithEntries(
      { ...claimed, status: "withdrawn", noShowAt },
      preconditionOf("grabbed", claimed),
      "open",
      [],
    );
    if (moved === undefined) {
      throw new Error("把 Job 拨回 open 的条件更新意外失败");
    }
    expect((await repo.getJob(job.id))?.status).toBe("open");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const args of [
      actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
      actionDataArgs(job.id, cookie, GRAB_FORM),
    ]) {
      const result = (await detail.action(args)) as {
        data: { grabRejected: string };
        init: ResponseInit;
      };
      expect(result.init.status).toBe(409);
      expect(result.data.grabRejected).toBe("noShowOnThisJob");
    }
    // 拦下时 Job 保持 open、只有原来那条 No-show 行（没有新 Assignment）。
    const jobs = await repo.listJobs();
    expect(jobs.find((row) => row.id === job.id)?.status).toBe("open");
    const assignments = await repo.listAssignments();
    expect(assignments).toHaveLength(1);
    expect(assignments[0]?.noShowAt?.getTime()).toBe(noShowAt.getTime());
    expect(assignments[0]?.abandonedAt).toBeUndefined();
  });

  // #2659：409 回页面后提示框显示 noShowOnThisJob 的文案（中英文）。
  // loaderData 走真实 loader，actionData 注入 409 形态（写法照
  // worker.credentials.test.ts 的 renderPage）；Alert 按元素断言
  //（alertTexts），不在整段 HTML 里搜词。
  describe("noShowOnThisJob 提示框文案（#2659）", () => {
    /**
     * 造「本 Job 已判 No-show、Job 重新放出」的状态（照上一条用例的
     * 存储直写），跑一遍真实 loader 并返回路由模块、Job id 与 loaderData。
     * lang 传了就带该语言的 lang cookie（会话 cookie 保留在前，写法照
     * 上面 Credential 名称的用例）。
     */
    async function loadRejectedPageData(lang?: "zh-CN"): Promise<{
      detail: Awaited<ReturnType<typeof loadRoutes>>["detail"];
      jobId: string;
      data: unknown;
    }> {
      const { detail, commitLogin } = await loadRoutes();
      const repo = workerRouteState.repo!;
      await seedWorkerRouteUsers(repo);
      const job = await seedOpenJob(repo);
      const claimed = await repo.claimJob(
        job.id,
        "worker-1",
        new Date("2027-01-10T09:00:00Z"),
      );
      if (claimed === undefined) {
        throw new Error(`claimJob(${job.id}, worker-1) 意外返回 undefined`);
      }
      const moved = await repo.transitionAssignmentAndJobWithEntries(
        {
          ...claimed,
          status: "withdrawn",
          noShowAt: new Date("2027-01-10T10:00:00Z"),
        },
        preconditionOf("grabbed", claimed),
        "open",
        [],
      );
      if (moved === undefined) {
        throw new Error("把 Job 拨回 open 的条件更新意外失败");
      }
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const langCookie =
        lang === undefined
          ? undefined
          : await (await import("../i18n/lang.server")).serializeLangCookie(
              lang,
            );
      const data = await detail.loader(
        detailLoaderArgs(job.id, {
          Cookie:
            langCookie === undefined
              ? cookie
              : `${cookie}; ${langCookie}`,
        }),
      );
      return { detail, jobId: job.id, data };
    }

    function renderWithActionData(
      detail: Awaited<ReturnType<typeof loadRoutes>>["detail"],
      jobId: string,
      data: unknown,
    ): string {
      const Stub = createRoutesStub([
        { id: "page", path: "/worker/jobs/:jobId", Component: detail.default },
      ]);
      return renderToStaticMarkup(
        createElement(Stub, {
          initialEntries: [`/worker/jobs/${jobId}`],
          hydrationData: {
            loaderData: { page: data },
            actionData: { page: { grabRejected: "noShowOnThisJob" } },
          },
        }),
      );
    }

    it("en：提示框显示 noShowOnThisJob 的英文文案", async () => {
      const { detail, jobId, data } = await loadRejectedPageData();

      const html = renderWithActionData(detail, jobId, data);

      const alerts = alertTexts(html);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.body).toBe(
        "You were marked a No-show on this job and can't grab it again.",
      );
    });

    it("zh-CN：提示框显示 noShowOnThisJob 的中文文案（No-show 保留英文）", async () => {
      const { detail, jobId, data } = await loadRejectedPageData("zh-CN");

      const html = renderWithActionData(detail, jobId, data);

      const alerts = alertTexts(html);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.body).toBe(
        "你在这张工单上已被判定 No-show（未到场），不能再抢这单。",
      );
    });
  });

  // #855：缺失或非法的 expectedPrice 返回 400（不回显输入），Job 仍
  // open、无 Assignment。每类挑一条代表值（穷举矩阵在
  // app/core/expected-price.test.ts）；页面请求与 .data 请求同价。
  // File 要走 multipart（URLSearchParams 会把它强转成字符串），helper
  // 直接收 body。
  async function expectPriceRejected(
    body?: URLSearchParams | FormData,
  ): Promise<void> {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // body 不传＝空表单（缺 expectedPrice 字段）。
    const form = body ?? new URLSearchParams();

    for (const args of [
      actionArgs(job.id, { Cookie: cookie }, { form }),
      actionDataArgs(job.id, cookie, form),
    ]) {
      const result = (await detail.action(args)) as {
        data: { invalidExpectedPrice: boolean };
        init: ResponseInit;
      };
      expect(result.init.status).toBe(400);
      expect(result.data.invalidExpectedPrice).toBe(true);
    }
    const jobs = await workerRouteState.repo!.listJobs();
    expect(jobs.find((row) => row.id === job.id)?.status).toBe("open");
    expect(await workerRouteState.repo!.listAssignments()).toEqual([]);
  }

  it.each([
    controlChars[0]!,
    slashBackslash[0]!,
    protocolAndAt[0]!,
    nonAsciiLookalikes[0]!,
    emptyAndLong[0]!,
    fullWidthDigits[0]!,
  ])("$label：expectedPrice 400，Job 仍 open、无 Assignment（#855）", async ({ value }) => {
    await expectPriceRejected(
      new URLSearchParams({ expectedPrice: value }),
    );
  });

  it("非字符串值（File）：expectedPrice 400，Job 仍 open、无 Assignment（#855）", async () => {
    const form = new FormData();
    form.set("expectedPrice", new File(["12000"], "evil.txt"));
    await expectPriceRejected(form);
  });

  it.each([
    { label: "负数 -1", value: "-1" },
    { label: "小数 120.00", value: "120.00" },
    { label: "前导 + +12000", value: "+12000" },
    { label: "科学计数法 1e4", value: "1e4" },
    { label: "超出安全整数 9007199254740993", value: "9007199254740993" },
    { label: "前导零 012000", value: "012000" },
  ])("$label：expectedPrice 400，Job 仍 open、无 Assignment（#855）", async ({ value }) => {
    await expectPriceRejected(
      new URLSearchParams({ expectedPrice: value }),
    );
  });

  it("缺 expectedPrice 字段：400，Job 仍 open、无 Assignment（#855）", async () => {
    await expectPriceRejected();
  });

  // #855 review：请求体本身读不出来时也是 400 不是 500。畸形 multipart
  // 由 readFormData 收口成抛出的 400；不带 body、不带 Content-Type 的空
  // POST 当空表单，落到 invalidExpectedPrice 的 400。页面与 .data 都测。
  async function expectBodyRejected(
    init: { headers?: Record<string, string>; body?: string },
  ): Promise<void> {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const suffix of ["", ".data"]) {
      const args = {
        request: new Request(`http://x/worker/jobs/${job.id}${suffix}`, {
          method: "post",
          headers: { Origin: "http://x", Cookie: cookie, ...init.headers },
          body: init.body,
        }),
        params: { jobId: job.id },
        context: {},
      } as Route.ActionArgs;
      let status: number | undefined;
      try {
        const result = (await detail.action(args)) as { init?: ResponseInit };
        status = result.init?.status;
      } catch (error) {
        status = (error as { init?: ResponseInit }).init?.status;
      }
      expect(status).toBe(400);
    }
    const jobs = await workerRouteState.repo!.listJobs();
    expect(jobs.find((row) => row.id === job.id)?.status).toBe("open");
    expect(await workerRouteState.repo!.listAssignments()).toEqual([]);
  }

  it("multipart 的 boundary 与请求体不符：400（不是 500），Job 仍 open、无 Assignment（#855）", async () => {
    await expectBodyRejected({
      headers: { "Content-Type": "multipart/form-data; boundary=x" },
      body: '--BBB\r\nContent-Disposition: form-data; name="expectedPrice"\r\n\r\n12000\r\n--BBB--\r\n',
    });
  });

  it("不带 body、不带 Content-Type 的空 POST：400（不是 500），Job 仍 open、无 Assignment（#855）", async () => {
    await expectBodyRejected({});
  });

  it("Job 发布后类型被停用：要求仍保留，missing 带该 id，loader 的 requiredCredentials 仍有它的名称（#501）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.updateJob({
      ...job,
      requiredCredentials: ["gasfitter"],
    });
    // 停用只是不再接受新申请（#493）：Job 上的要求不被拆掉。
    const gasfitter = await workerRouteState.repo!.getCredentialType(
      "gasfitter",
    );
    await workerRouteState.repo!.saveCredentialType({
      ...gasfitter!,
      active: false,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await detail.action(
      actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
    )) as {
      data: { grabRejected: string; missing: string[] };
      init: ResponseInit;
    };
    expect(result.init.status).toBe(409);
    expect(result.data.grabRejected).toBe("credentialMissing");
    expect(result.data.missing).toEqual(["gasfitter"]);

    const loaded = (await detail.loader(
      detailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { requiredCredentials: Array<{ id: string; name: string }> };
    expect(loaded.requiredCredentials).toEqual([
      { id: "gasfitter", name: "Licensed Gasfitter" },
    ]);
  });

  it("持有已核验、未过期的 Credential：正常抢单，302 到 Assignment（#501）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.updateJob({
      ...job,
      requiredCredentials: ["electrician"],
    });
    // verified 且未过期（marketplace 的 clock 定在 2027-01-10T08:00Z，
    // resetWorkerRouteState）；写法照 app/core/marketplace.test.ts。
    await workerRouteState.repo!.createWorkerCredential({
      id: "wc-electrician",
      workerId: "worker-1",
      typeId: "electrician",
      licenceNumber: "EL-1",
      photoRef: "photo-1",
      status: "verified",
      expiresAt: new Date("2027-06-01T00:00:00Z"),
      reviewedBy: "operator-1",
      reviewedAt: new Date("2026-12-01T00:00:00Z"),
      submittedAt: new Date("2026-12-01T00:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await detail.action(
      actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(
      /^\/worker\/assignments\//,
    );
    const assignments = await workerRouteState.repo!.listAssignments();
    expect(assignments).toHaveLength(1);
    expect(assignments[0].workerId).toBe("worker-1");
  });

  it("grab 抛普通错误且 Job 仍 open：不被吞成 409，原样抛出（#483）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const server = await import("../core/marketplace.server");
    const original = server.getServerMarketplace;
    const boom = new Error("boom");
    const spy = vi
      .spyOn(server, "getServerMarketplace")
      .mockImplementation(() => {
        // commands.grab 调 marketplace.grab（app/auth/commands.ts）：
        // 换掉 grab 让它抛普通 Error，getJob 等其余命令照常。
        const marketplace = original();
        return { ...marketplace, grab: () => Promise.reject(boom) };
      });

    try {
      const caught = await catchThrown(() =>
        detail.action(
          actionArgs(job.id, { Cookie: cookie }, { form: GRAB_FORM }),
        ),
      );
      // 同一个 Error 冒出，没有被重读分支改写成 taken / grabRejected。
      expect(caught).toBe(boom);
    } finally {
      spy.mockRestore();
    }
    // 失败路径没有副作用：Job 仍 open、没有新 Assignment。
    const jobs = await workerRouteState.repo!.listJobs();
    expect(jobs.find((row) => row.id === job.id)?.status).toBe("open");
    expect(await workerRouteState.repo!.listAssignments()).toEqual([]);
  });

  it("并发抢单（Promise.all 两个 action）：一个 302、一个 409，都不是 500，只产生一个 Assignment", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie1 = await commitLogin(new Request("http://x/"), "worker-1");
    const cookie2 = await commitLogin(new Request("http://x/"), "worker-2");

    // claimJob 的检查与置位在同一同步段（ADR 0005），先到的赢；后到的
    // grab 抛普通 Error，action 重读 Job 后按「已被抢走」返回 409。
    const results = await Promise.all([
      detail.action(actionArgs(job.id, { Cookie: cookie1 }, { form: GRAB_FORM })),
      detail.action(actionArgs(job.id, { Cookie: cookie2 }, { form: GRAB_FORM })),
    ]);
    const statuses = results.map((result) =>
      result instanceof Response
        ? result.status
        : (result as { init: ResponseInit }).init.status,
    );
    expect(statuses).toHaveLength(2);
    expect(statuses).toContain(302);
    expect(statuses).toContain(409);
    expect(statuses).not.toContain(500);

    const assignments = await workerRouteState.repo!.listAssignments();
    expect(assignments).toHaveLength(1);
    // 赢的是两个 Worker 之一（先到的那个），不能是别的值。
    expect(["worker-1", "worker-2"]).toContain(assignments[0].workerId);
  });

  it("跨站 POST（外站 Origin）：抛出 403，且不产生 Assignment、不扣款、Job 仍是 open（#226）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 403 是 throw 给 ErrorBoundary 的（#226），不是 return。
    const caught = await catchThrown(() =>
      detail.action(
        actionArgs(job.id, {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await workerRouteState.repo!.listAssignments()).toEqual([]);
    const jobs = await workerRouteState.repo!.listJobs();
    expect(jobs.find((row) => row.id === job.id)?.status).toBe("open");
  });

  it("只带外站 Referer（无 Origin）的 POST：同样 403，不产生 Assignment（#226）", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      detail.action(
        actionArgs(
          job.id,
          { Cookie: cookie, Referer: "https://evil.example/x" },
          { noOrigin: true },
        ),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await workerRouteState.repo!.listAssignments()).toEqual([]);
  });

  it("未登录 POST：302 到 /login，不产生 Assignment", async () => {
    const { detail } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);

    const caught = await catchThrown(() => detail.action(actionArgs(job.id)));

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    expect((caught as Response).headers.get("Location")).toMatch(/^\/login/);
    expect(await workerRouteState.repo!.listAssignments()).toEqual([]);
  });

  // 路由层门禁（#1415）：只有 Worker 能 POST 抢单，requireRole 在读表单、
  // 进任何命令之前。三个账号都故意不带 form：去掉路由层的 requireRole 后
  // Requester / Operator 读得到这张单，会落到缺 expectedPrice 的 400
  //（返回值，不是抛出），这组用例变红；带上 form 的话会由命令层的
  // denyIfNot 兜住，测不出路由层这一道。operator-2（普通运营）在用例里
  // 自己建：seedWorkerRouteUsers 只建 operator-1（finance）。
  it.each([
    ["requester-1", "Requester"],
    ["operator-1", "Operator（finance）"],
    ["operator-2", "Operator（general）"],
  ] as const)(
    "%s 登录 POST（%s）：页面请求与 .data 请求都抛出 403，不产生 Assignment",
    async (userId, roleLabel) => {
      const { detail, commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      await workerRouteState.repo!.createUser({
        id: "operator-2",
        phone: "+64210000005",
        role: "operator",
        operatorPermission: "general",
      });
      const job = await seedOpenJob(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), userId);

      for (const post of [
        () => detail.action(actionArgs(job.id, { Cookie: cookie })),
        () => detail.action(actionDataArgs(job.id, cookie)),
      ]) {
        const caught = (await catchThrown(post)) as {
          data: unknown;
          init?: ResponseInit;
        };
        expect(caught.init?.status).toBe(403);
        // 是路由层抛出的空 403，不是缺 expectedPrice 的 400。
        expect(caught.data).toBe(null);
      }
      expect(await workerRouteState.repo!.listAssignments()).toEqual([]);
    },
  );

  it("不存在的 jobId POST：404", async () => {
    const { detail, commitLogin } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      detail.action(actionArgs("nonexistent", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  // 同 loader 侧（#325）：POST 到控制字符的 jobId 也是 404，不产生 Assignment。
  it.each(controlChars)(
    "控制字符的 jobId POST（$label）：同样 404，不产生 Assignment",
    async ({ value }) => {
      const { detail, commitLogin } = await loadRoutes();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      await seedOpenJob(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const caught = await catchThrown(() =>
        detail.action(actionArgs(value, { Cookie: cookie })),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      expect(await workerRouteState.repo!.listAssignments()).toEqual([]);
    },
  );
});
describe("/worker/jobs/:jobId shouldRevalidate：抢单输了要重读 loader", () => {
  // React Router 默认在 action 返回 4xx 后不重跑 loader；不覆盖的话，抢单
  // 输给别人（409）后页面仍停在 open（PR #292 评审阻断项）。
  function args(
    actionStatus: number | undefined,
    defaultShouldRevalidate: boolean,
  ): ShouldRevalidateFunctionArgs {
    return {
      actionStatus,
      defaultShouldRevalidate,
    } as ShouldRevalidateFunctionArgs;
  }

  it("action 409（已被抢走）：即使框架默认不重读，也返回 true", async () => {
    const { detail } = await loadRoutes();
    expect(detail.shouldRevalidate(args(409, false))).toBe(true);
  });

  it("其他情况沿用框架默认", async () => {
    const { detail } = await loadRoutes();
    expect(detail.shouldRevalidate(args(400, false))).toBe(false);
    expect(detail.shouldRevalidate(args(undefined, true))).toBe(true);
    expect(detail.shouldRevalidate(args(undefined, false))).toBe(false);
  });
});
