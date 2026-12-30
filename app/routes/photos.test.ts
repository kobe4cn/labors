// /photos/:ref 的 loader 契约（#79 权限，#236 决定 B1）：照片按当事人
// 授权——要求登录，且只有引用该 ref 的 Assignment（beforePhotoRef、
// evidence.photoRefs，或打回记录的 photoRefs / evidencePhotoRefs）的
// 本单 Worker、本单 Requester、Operator 能读；打回照片与历史完工照片
// 的放行是 #238 的产品决定（推翻 #49 决定 B1 中「打回照片不放行」），
// 历史完工照片靠打回时快照的 evidencePhotoRefs 保留引用（#321）。
// 未登录 302 到 /login；别的用户、未被任何 Assignment 引用的 ref、非法
// ref 都是同一个 404（不区分「无权」和「不存在」）。repository.server
// 换成内存 fake + commitLogin 的写法同 app/routes/requester.jobs.$jobId.test.ts。
import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Route } from "./+types/photos";

import { InMemoryAuditLog } from "../core/audit-log";
import { InMemoryDisputeStore } from "../core/dispute";
import { FakeClock, InMemoryRepository } from "../core/fakes";
import { PRESET_CATEGORIES, snapshotOf } from "../core/category";
import type {
  IdentityVerificationSubmission,
  InMemoryIdentityVerificationStore,
} from "../core/identity-verification";
import {
  ID_NUMBER_ENC,
  LEGAL_NAME_ENC,
} from "../core/identity-verification-contract";
import type { Assignment } from "../core/ports";
import { InMemoryWarrantyClaimStore } from "../core/warranty-claim";
import { countingProxy } from "../test/counting-proxy";
import { saveWorkerProfileFixture } from "../test/worker-routes";
import {
  GIF_BYTES,
  HTML_BYTES,
  JPEG_BYTES,
  PNG_BYTES,
  SVG_BYTES,
  WEBP_BYTES,
  concat,
  isobmffBytes,
  utf8,
} from "../test/photo-bytes";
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
import { s3Env, startS3Stub, type S3Stub } from "../../scripts/s3-stub";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  // #658：Dispute 授权分支用的 store，mock 的 getServerDisputes 与测试
  // 共用同一个——测试直接调 store.recordRaise 造带照片的记录（不走
  // 门面：门面版会上传照片、要求 Assignment 已 disputed）。
  disputeStore: undefined as InMemoryDisputeStore | undefined,
  // #1979：质保期 Dispute 授权分支用的 store，mock 的
  // getServerWarrantyClaimStore 与测试共用同一个——测试经门面造数
  //（raise → Worker refuse → raiseDispute），照片由门面上传进真实存储。
  warrantyClaimStore: undefined as InMemoryWarrantyClaimStore | undefined,
  // #2515：身份核验照片授权分支用的 store，mock 的
  // getServerIdentityVerificationStore 与测试共用同一个——测试用
  // store.submit 造核验记录，照片 ref 由测试先传进 PhotoStore。
  identityStore: undefined as InMemoryIdentityVerificationStore | undefined,
  // #3106：敏感读审计走共享 InMemoryAuditLog，测试直读断言写入的记录
  //（写法同 payout 路由测试）。#3333：审计时钟可拨（缺省 NOW），
  // recordView 的 10 分钟窗口去重用例用它推时间。
  auditLog: undefined as InMemoryAuditLog | undefined,
  auditNow: undefined as Date | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

// marketplace.server 拉进 Postgres 连接池、SMS、Stripe 等依赖，mock 成
// 只提供 getServerDisputes：内存 fake 组装（与生产同构：单例、与
// marketplace 共用 repo），写法同 app/test/worker-routes.ts。store 懒建
// 挂到 state——vi.mock 工厂的结果跨 resetModules 缓存，不能在工厂体里
// 建；由 getServerDisputes() 首次调用建，beforeEach 清掉即与 repo 同轮
// 换新。
// 敏感读审计（#3106）：photos loader 写审计走共享 InMemoryAuditLog
//（写法同 operator.workers.test.ts）。不 mock 时 audit-log.server 会去
// 拿 getServerPool（repository.server 的 mock 没有它），一导入就坏。
vi.mock("../core/audit-log.server", async () => {
  const { InMemoryAuditLog } = await import("../core/audit-log");
  return {
    getServerAuditLog: () =>
      (state.auditLog ??= new InMemoryAuditLog({
        now: () => state.auditNow ?? NOW,
      })),
  };
});

vi.mock("../core/marketplace.server", async () => {
  const { createDisputes } = await import("../core/dispute");
  const { InMemoryDisputeStore } = await import("../core/dispute");
  const { FakeClock, InMemoryPhotoStore } = await import("../core/fakes");
  const { InMemoryIdentityVerificationStore } =
    await import("../core/identity-verification");
  const { InMemoryWarrantyClaimStore } = await import("../core/warranty-claim");
  return {
    getServerDisputes: () => {
      const repo = state.repo!;
      return createDisputes({
        clock: new FakeClock(new Date()),
        repo,
        store: (state.disputeStore ??= new InMemoryDisputeStore(repo)),
        photos: new InMemoryPhotoStore(),
      });
    },
    // #1979：photos loader 的质保期 Dispute 分支与测试造数共用这一份
    // 单例（写法同上面的 disputeStore）。
    getServerWarrantyClaimStore: () =>
      (state.warrantyClaimStore ??= new InMemoryWarrantyClaimStore(
        state.repo!,
      )),
    // #2515：photos loader 的身份核验照片分支与测试造数共用这一份
    // 单例（写法同上面的 disputeStore）。
    getServerIdentityVerificationStore: () =>
      (state.identityStore ??= new InMemoryIdentityVerificationStore()),
  };
});

// 照片存储只有 S3 一条路（#1357，#1302 的 D3、E1）：整个文件共用一个进程内
// S3 桩（scripts/s3-stub.ts），每个用例把 4 个 S3_* 指过去，loader 经生产
// 组装的 S3PhotoStore 真读写桩。5 个变量都 stub 成非 undefined（S3_REGION
// 给空串），getServerPhotoStore 才不会去读宿主机 .env。
let stub: S3Stub | undefined;

beforeAll(async () => {
  stub = await startS3Stub();
});

afterAll(async () => {
  await stub?.close();
});

/** 起好的桩；beforeAll 没跑时直接抛错，不用非空断言。 */
function runningStub(): S3Stub {
  if (stub === undefined) {
    throw new Error("S3 桩还没起：beforeAll 没跑");
  }
  return stub;
}

function stubS3Env(): void {
  for (const [name, value] of Object.entries(s3Env(runningStub()))) {
    vi.stubEnv(name, value);
  }
}

/**
 * resetModules 后重取路由与依赖：会话存储、照片存储的单例都随之换新，
 * 测试之间互不串（写法同 app/routes/requester.jobs.$jobId.test.ts）。
 */
async function loadRoutes() {
  vi.resetModules();
  const photos = await import("./photos");
  const { commitLogin } = await import("../auth/session.server");
  const photoStore = await import("../photos/photo-store.server");
  // 取被 mock 的 marketplace.server（photos loader 的 Dispute 分支用同一
  // 份单例）：seedDisputePhoto 先调它把 Dispute store 物化出来。
  const marketplace = await import("../core/marketplace.server");
  // 审计单例物化用（record 抛错的用例先取它再 spy）。
  const auditLog = await import("../core/audit-log.server");
  return {
    loader: photos.loader,
    commitLogin,
    getServerPhotoStore: photoStore.getServerPhotoStore,
    closeServerPhotoStore: photoStore.closeServerPhotoStore,
    getServerDisputes: marketplace.getServerDisputes,
    getServerWarrantyClaimStore: marketplace.getServerWarrantyClaimStore,
    getServerIdentityVerificationStore:
      marketplace.getServerIdentityVerificationStore,
    getServerAuditLog: auditLog.getServerAuditLog,
  };
}

type Routes = Awaited<ReturnType<typeof loadRoutes>>;

let routes: Routes | undefined;

/**
 * urlSuffix 为 ".data" 时构造 `.data` 请求的 URL 变体：单页路由的
 * .data 请求与页面请求走同一个 loader，门禁不能只挡页面（写法同
 * worker.me.test.ts 的 meLoaderArgs 第二参）；params.ref 仍是纯 ref。
 */
function loadPhoto(
  ref: string,
  cookie?: string,
  urlSuffix = "",
): Route.LoaderArgs {
  return {
    request: new Request(
      `http://x/photos/${encodeURIComponent(ref)}${urlSuffix}`,
      {
        headers: cookie === undefined ? {} : { Cookie: cookie },
      },
    ),
    params: { ref },
    context: {},
  } as Route.LoaderArgs;
}

/** loader 对 404 的表达是 throw data(null, { status: 404 })，捕获后看 init.status。 */
async function catchStatus(
  used: Routes,
  ref: string,
  cookie?: string,
  urlSuffix = "",
): Promise<number | undefined> {
  return catchStatusFor(used, loadPhoto(ref, cookie, urlSuffix));
}

async function catchStatusFor(
  used: Routes,
  args: Route.LoaderArgs,
): Promise<number | undefined> {
  let caught: unknown;
  try {
    await used.loader(args);
  } catch (error) {
    caught = error;
  }
  return (caught as { init?: ResponseInit } | undefined)?.init?.status;
}

/** 共享 InMemoryAuditLog 里的全部记录（审计断言直读，不算查库；写法同
 *  operator.payouts.$payoutId.test.ts 的 auditRows）。不写审计的路径不会
 *  懒创建单例，这里先物化再读。 */
async function auditRows() {
  const { getServerAuditLog } = await import("../core/audit-log.server");
  getServerAuditLog();
  return state.auditLog!.list({}, { page: 1, pageSize: 100 });
}

/**
 * nonStrings 用：loader 真正读的是 params.ref，ref 不必进 URL（非字符串
 * 也编不进合法 URL），用占位路径、params 塞原值，看 loader 挡不挡。
 */
function loadPhotoParam(value: unknown, cookie?: string): Route.LoaderArgs {
  return {
    request: new Request("http://x/photos/param", {
      headers: cookie === undefined ? {} : { Cookie: cookie },
    }),
    params: { ref: value as string },
    context: {},
  } as Route.LoaderArgs;
}

// 测试账号（手机号与 seed.ts 的编号错开）：requester-1 × worker-1 是
// 引用照片那张 Assignment 的双方，worker-2 / requester-2 是「别的用户」。
const TEST_USERS = [
  { id: "requester-1", phone: "+64219990001", role: "requester" },
  { id: "worker-1", phone: "+64219990002", role: "worker" },
  { id: "worker-2", phone: "+64219990003", role: "worker" },
  { id: "operator-1", phone: "+64219990004", role: "operator" },
  { id: "requester-2", phone: "+64219990005", role: "requester" },
  // 两个权限档位各一个（#321）：canViewAssignment 对 operator 不分档
  {
    id: "operator-general",
    phone: "+64219990006",
    role: "operator",
    operatorPermission: "general",
  },
  {
    id: "operator-finance",
    phone: "+64219990007",
    role: "operator",
    operatorPermission: "finance",
  },
] as const;

const NOW = new Date("2026-12-08T08:00:00.000Z");

/**
 * requester-1 × worker-1 的 Assignment，按参数引用照片：before 进
 * beforePhotoRef、befores 进 beforePhotoRefs（#407：新列只有
 * transitionAssignment 能写，checkIn 命令还只写旧列）、evidence 进
 * evidence.photoRefs、rejections 进打回记录的 photoRefs /
 * evidencePhotoRefs（打回时快照的完工照片 ref，#321）。
 */
async function seedAssignment(
  photoRefs: {
    before?: string;
    befores?: string[];
    evidence?: string[];
    rejections?: Array<{ photoRefs?: string[]; evidencePhotoRefs?: string[] }>;
  },
  requesterId = "requester-1",
): Promise<void> {
  const repo = state.repo!;
  const job = await repo.saveJob({
    requesterId,
    title: "Fridge move",
    description: { text: "Move the fridge downstairs", lang: "en" },
    price: 12000,
    timeWindow: {
      start: new Date("2027-01-08T20:00:00Z"),
      end: new Date("2027-01-08T22:00:00Z"),
    },
    status: "open",
    publishedAt: NOW,
  });
  const claimed = await repo.claimJob(job.id, "worker-1", NOW);
  if (claimed === undefined) {
    throw new Error("seedAssignment: claimJob failed");
  }
  const saved = await repo.transitionAssignment(
    {
      ...claimed,
      status: "evidenceSubmitted",
      ...(photoRefs.before === undefined
        ? {}
        : { beforePhotoRef: photoRefs.before }),
      ...(photoRefs.befores === undefined
        ? {}
        : { beforePhotoRefs: [...photoRefs.befores] }),
      ...(photoRefs.evidence === undefined
        ? {}
        : {
            evidence: {
              photoRefs: photoRefs.evidence,
              note: { text: "Fridge moved.", lang: "en" },
              submittedAt: NOW,
            },
          }),
      ...(photoRefs.rejections === undefined
        ? {}
        : {
            rejections: photoRefs.rejections.map((rejection) => ({
              reason: { text: "Photo is blurry.", lang: "en" },
              photoRefs: rejection.photoRefs ?? [],
              ...(rejection.evidencePhotoRefs === undefined
                ? {}
                : { evidencePhotoRefs: rejection.evidencePhotoRefs }),
              rejectedAt: NOW,
            })),
          }),
    },
    {
      status: "grabbed",
      rejections: 0,
      variations: 0,
      variationPending: false,
      disputed: false,
    },
  );
  if (saved === undefined) {
    throw new Error("seedAssignment: transitionAssignment failed");
  }
}

beforeEach(async () => {
  state.repo = new InMemoryRepository();
  // store 与 repo 同轮重置：旧 store 持有旧 repo 的记录数组。
  state.disputeStore = undefined;
  state.warrantyClaimStore = undefined;
  state.identityStore = undefined;
  state.auditLog = undefined;
  state.auditNow = undefined;
  for (const user of TEST_USERS) {
    await state.repo.createUser(user);
  }
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await routes?.closeServerPhotoStore();
  routes = undefined;
});

/**
 * 造一个 Organization：org-admin 是管理员（建组织的人），org-m1 是
 * 普通成员，org-x 是不属于这个组织的 Requester（测试账号的写法同
 * app/routes/assignments.$assignmentId.chat.test.ts 的
 * seedOrgGrabbedAssignment）。返回 orgId 当 requesterId 用。
 */
async function seedOrganization(): Promise<string> {
  const repo = state.repo!;
  for (const [id, phone] of [
    ["org-admin", "+64219990021"],
    ["org-m1", "+64219990022"],
    ["org-x", "+64219990023"],
  ] as const) {
    await repo.createUser({ id, phone, role: "requester" });
  }
  const org = await repo.createOrganizationWithAdmin(
    {
      name: "Acme Ltd",
      nzbn: "9429041234567",
      createdAt: NOW,
    },
    "org-admin",
  );
  await repo.addOrganizationMember({
    orgId: org.id,
    userId: "org-m1",
    role: "member",
  });
  return org.id;
}

describe("/photos/:ref loader：当事人授权（决定 B1）", () => {
  it("本单 Worker（beforePhotoRef 引用）：200、原字节和 contentType，Cache-Control 私有不缓存", async () => {
    stubS3Env();
    routes = await loadRoutes();
    // 真 PNG：响应类型按魔数识别（#1369 拆 1/2），只有签名的头几个字节不够。
    const bytes = PNG_BYTES;
    const ref = await routes.getServerPhotoStore().put(bytes, "image/png");
    await seedAssignment({ before: ref });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );

    const response = await routes.loader(loadPhoto(ref, cookie));

    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("本单 Worker（beforePhotoRefs 引用，#407 合并读取）：200、原字节", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const bytes = new Uint8Array([11, 12, 13]);
    const ref = await routes.getServerPhotoStore().put(bytes, "image/png");
    await seedAssignment({ befores: [ref] });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );

    const response = await routes.loader(loadPhoto(ref, cookie));

    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("本单 Requester（evidence.photoRefs 引用）：200", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const bytes = new Uint8Array([9, 9, 9]);
    const ref = await routes.getServerPhotoStore().put(bytes, "image/jpeg");
    await seedAssignment({ evidence: [ref] });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const response = await routes.loader(loadPhoto(ref, cookie));

    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("本单 Requester（beforePhotoRefs 引用，#407 合并读取）：200", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const ref = await routes
      .getServerPhotoStore()
      .put(new Uint8Array([21, 22]), "image/jpeg");
    await seedAssignment({ befores: [ref] });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const response = await routes.loader(loadPhoto(ref, cookie));

    expect(response.status).toBe(200);
  });

  it("Operator：200", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const ref = await routes
      .getServerPhotoStore()
      .put(new Uint8Array([1]), "image/png");
    await seedAssignment({ before: ref });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "operator-1",
    );

    const response = await routes.loader(loadPhoto(ref, cookie));

    expect(response.status).toBe(200);
    // Assignment 引用的照片不是敏感读（#3106）：Operator 走引用分支
    // 放行，不写审计。
    expect((await auditRows()).total).toBe(0);
  });

  it("Operator（beforePhotoRefs 引用，#407 合并读取）：200", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const ref = await routes
      .getServerPhotoStore()
      .put(new Uint8Array([31]), "image/png");
    await seedAssignment({ befores: [ref] });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "operator-1",
    );

    const response = await routes.loader(loadPhoto(ref, cookie));

    expect(response.status).toBe(200);
  });

  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const ref = await routes
      .getServerPhotoStore()
      .put(new Uint8Array([1]), "image/png");
    await seedAssignment({ before: ref });

    let caught: unknown;
    try {
      await routes.loader(loadPhoto(ref));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent(`/photos/${ref}`),
    );
  });

  it("别的 Worker 用已知 ref：404，与「不存在」不可区分", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const ref = await routes
      .getServerPhotoStore()
      .put(new Uint8Array([1]), "image/png");
    await seedAssignment({ before: ref });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-2",
    );

    expect(await catchStatus(routes, ref, cookie)).toBe(404);
  });

  it("别的 Worker 用已知 ref（beforePhotoRefs 引用，#407）：404，与「不存在」不可区分", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const ref = await routes
      .getServerPhotoStore()
      .put(new Uint8Array([41]), "image/png");
    await seedAssignment({ befores: [ref] });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-2",
    );

    expect(await catchStatus(routes, ref, cookie)).toBe(404);
  });

  it("别的 Requester 用已知 ref：404", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const ref = await routes
      .getServerPhotoStore()
      .put(new Uint8Array([1]), "image/png");
    await seedAssignment({ before: ref });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-2",
    );

    expect(await catchStatus(routes, ref, cookie)).toBe(404);
  });

  // 当事人 × 打回照片 / 历史完工照片的读取矩阵（#321）
  const PARTY_VIEWERS = [
    { viewerLabel: "本单 Worker", userId: "worker-1" },
    { viewerLabel: "本单 Requester", userId: "requester-1" },
    { viewerLabel: "Operator general", userId: "operator-general" },
    { viewerLabel: "Operator finance", userId: "operator-finance" },
  ] as const;

  /**
   * 打回过一次、已重交的单：打回照片 ref 只在 rejections[].photoRefs，
   * 历史完工照片 ref 只在 rejections[].evidencePhotoRefs（重交后的
   * evidence 只引用新照片，旧 ref 不再出现在别处）。
   */
  async function seedRejectedAndResubmitted(): Promise<{
    rejectionRef: string;
    historicalRef: string;
  }> {
    const rejectionRef = await routes!
      .getServerPhotoStore()
      .put(new Uint8Array([1]), "image/png");
    const historicalRef = await routes!
      .getServerPhotoStore()
      .put(new Uint8Array([2]), "image/png");
    const currentRef = await routes!
      .getServerPhotoStore()
      .put(new Uint8Array([3]), "image/png");
    await seedAssignment({
      evidence: [currentRef],
      rejections: [
        { photoRefs: [rejectionRef], evidencePhotoRefs: [historicalRef] },
      ],
    });
    return { rejectionRef, historicalRef };
  }

  it.each(PARTY_VIEWERS)(
    "$viewerLabel 读打回照片（rejections[].photoRefs）：200（#238 推翻 #49 决定 B1）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { rejectionRef } = await seedRejectedAndResubmitted();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      const response = await routes.loader(loadPhoto(rejectionRef, cookie));

      expect(response.status).toBe(200);
    },
  );

  it.each(PARTY_VIEWERS)(
    "$viewerLabel 读历史完工照片（rejections[].evidencePhotoRefs，重交已覆盖 evidence）：200",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { historicalRef } = await seedRejectedAndResubmitted();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      const response = await routes.loader(loadPhoto(historicalRef, cookie));

      expect(response.status).toBe(200);
    },
  );

  it.each([
    { viewerLabel: "无关 Worker", userId: "worker-2" },
    { viewerLabel: "无关 Requester", userId: "requester-2" },
  ])(
    "$viewerLabel 读打回照片与历史完工照片：404 且存储的 get 没被调用（判权先于读存储）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { rejectionRef, historicalRef } =
        await seedRejectedAndResubmitted();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);
      const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

      expect(await catchStatus(routes, rejectionRef, cookie)).toBe(404);
      expect(await catchStatus(routes, historicalRef, cookie)).toBe(404);
      expect(getSpy).not.toHaveBeenCalled();
    },
  );

  it("打回照片没存 contentType（旧形式的裸字节 / 历史打回照片）：按魔数回 image/png + nosniff，原字节不变（#1369 拆 1/2）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    // 与 seedRejectedAndResubmitted 不同：不传 contentType，字节是真 PNG
    // ——打回命令以旧形式（裸字节 / 字符串）写入的照片没有 contentType
    //（旧形式仍合法，#1402 之前存下的历史打回照片也是这样）。
    const rejectionRef = await routes!.getServerPhotoStore().put(PNG_BYTES);
    await seedAssignment({
      rejections: [{ photoRefs: [rejectionRef] }],
    });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const response = await routes.loader(loadPhoto(rejectionRef, cookie));

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG_BYTES);
  });

  it("未知但格式合法的 ref（当事人登录）：404", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const ref = await routes
      .getServerPhotoStore()
      .put(new Uint8Array([1]), "image/png");
    await seedAssignment({ before: ref });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );

    expect(await catchStatus(routes, randomUUID(), cookie)).toBe(404);
  });

  it("非法 ref（路径穿越、非 UUID）：404", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const ref = await routes
      .getServerPhotoStore()
      .put(new Uint8Array([1]), "image/png");
    await seedAssignment({ before: ref });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );

    expect(await catchStatus(routes, "../x", cookie)).toBe(404);
    expect(await catchStatus(routes, "not-a-ref", cookie)).toBe(404);
  });

  it("没传 contentType、字节也不是图片魔数的照片回落到 application/octet-stream", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const ref = await routes.getServerPhotoStore().put(new Uint8Array([5, 6]));
    await seedAssignment({ before: ref });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );

    const response = await routes.loader(loadPhoto(ref, cookie));

    expect(response.headers.get("Content-Type")).toBe(
      "application/octet-stream",
    );
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("存储里的 contentType 不在白名单（text/html）：读回回退 application/octet-stream（#319，挡旧数据或存储脏值）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const ref = await routes
      .getServerPhotoStore()
      .put(new Uint8Array([7, 8]), "text/html");
    await seedAssignment({ before: ref });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );

    const response = await routes.loader(loadPhoto(ref, cookie));

    expect(response.headers.get("Content-Type")).toBe(
      "application/octet-stream",
    );
  });

  it("别的 Worker 用已知合法 ref：404 且存储的 get 没被调用（#319：判权先于读存储）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const ref = await routes
      .getServerPhotoStore()
      .put(new Uint8Array([1]), "image/png");
    await seedAssignment({ before: ref });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-2",
    );
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    expect(await catchStatus(routes, ref, cookie)).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("生产构建下当事人能读：不再整体 404（去掉 requireDev）", async () => {
    stubS3Env();
    // PROD=true 会让会话按生产读取 SESSION_SECRET，stub 一个非开发回退值。
    vi.stubEnv("PROD", true);
    vi.stubEnv("SESSION_SECRET", "photos-route-prod-check-secret");
    routes = await loadRoutes();
    const bytes = new Uint8Array([3, 1, 4]);
    const ref = await routes.getServerPhotoStore().put(bytes, "image/png");
    await seedAssignment({ before: ref });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );

    const response = await routes.loader(loadPhoto(ref, cookie));

    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });
});

// Organization 名下的工单（#1135）：requesterId 是 orgId，「谁能看」在
// 同步规则之外认 Organization 的 Member（含管理员），成员关系每次实时
// 查（ADR 0007）——被移出后立刻回到 404。拒绝分支保持原样：404 且
// 不碰存储（判权先于读存储，#319）。
describe("/photos/:ref loader：Organization 的 Member", () => {
  /** 种一张组织单：开工前、完工凭证、打回照片各引用一个 ref。 */
  async function seedOrgAssignment(orgId: string): Promise<{
    beforeRef: string;
    evidenceRef: string;
    rejectionRef: string;
  }> {
    const beforeRef = await routes!
      .getServerPhotoStore()
      .put(new Uint8Array([11]), "image/png");
    const evidenceRef = await routes!
      .getServerPhotoStore()
      .put(new Uint8Array([12]), "image/png");
    const rejectionRef = await routes!
      .getServerPhotoStore()
      .put(new Uint8Array([13]), "image/png");
    await seedAssignment(
      {
        before: beforeRef,
        evidence: [evidenceRef],
        rejections: [{ photoRefs: [rejectionRef] }],
      },
      orgId,
    );
    return { beforeRef, evidenceRef, rejectionRef };
  }

  // 放行矩阵（#411 顺手项，来自 #1182 / PR #1256 的验收）：3 类照片
  //（开工前 / 完工凭证 / 打回）× 页面请求 / .data 请求 × 普通 Member /
  // 管理员，共 12 个用例。此前开工前与打回只测了页面请求、完工只测了
  // .data，其余组合没锁。
  const orgPhotoViews = [
    { photoLabel: "开工前", refKey: "beforeRef" },
    { photoLabel: "完工凭证", refKey: "evidenceRef" },
    { photoLabel: "打回", refKey: "rejectionRef" },
  ] as const;
  it.each(
    orgPhotoViews.flatMap(({ photoLabel, refKey }) =>
      [
        { requestLabel: "页面请求", urlSuffix: "" },
        { requestLabel: ".data 请求", urlSuffix: ".data" },
      ].flatMap(({ requestLabel, urlSuffix }) =>
        [
          { viewerLabel: "普通 Member", userId: "org-m1" },
          { viewerLabel: "管理员", userId: "org-admin" },
        ].map(({ viewerLabel, userId }) => ({
          photoLabel,
          requestLabel,
          viewerLabel,
          refKey,
          urlSuffix,
          userId,
        })),
      ),
    ),
  )(
    "$viewerLabel 读$photoLabel照片（$requestLabel）：200",
    async ({ refKey, urlSuffix, userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const orgId = await seedOrganization();
      const refs = await seedOrgAssignment(orgId);
      const ref = refs[refKey];
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      const response = await routes.loader(loadPhoto(ref, cookie, urlSuffix));

      expect(response.status).toBe(200);
    },
  );

  it("非成员读同一批 ref：404 且存储的 get 没被调用（判权先于读存储）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const orgId = await seedOrganization();
    const { beforeRef, evidenceRef, rejectionRef } =
      await seedOrgAssignment(orgId);
    const cookie = await routes.commitLogin(new Request("http://x/"), "org-x");
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    expect(await catchStatus(routes, beforeRef, cookie)).toBe(404);
    expect(await catchStatus(routes, evidenceRef, cookie)).toBe(404);
    expect(await catchStatus(routes, rejectionRef, cookie)).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("Member 被移出后读同一个 ref：404 且存储的 get 没被调用（成员关系实时查，ADR 0007）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const orgId = await seedOrganization();
    const { beforeRef } = await seedOrgAssignment(orgId);
    await state.repo!.removeOrganizationMember(orgId, "org-m1");
    const cookie = await routes.commitLogin(new Request("http://x/"), "org-m1");
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    expect(await catchStatus(routes, beforeRef, cookie)).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("另一个 Organization 的成员读这张组织单的 ref：404 且存储的 get 没被调用（只认本单 orgId 的成员关系）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const orgId = await seedOrganization();
    const { beforeRef, evidenceRef, rejectionRef } =
      await seedOrgAssignment(orgId);
    const repo = state.repo!;
    await repo.createUser({
      id: "org-other-admin",
      phone: "+64219990024",
      role: "requester",
    });
    await repo.createOrganizationWithAdmin(
      { name: "Other Ltd", nzbn: "9429047654321", createdAt: NOW },
      "org-other-admin",
    );
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "org-other-admin",
    );
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    expect(await catchStatus(routes, beforeRef, cookie)).toBe(404);
    expect(await catchStatus(routes, evidenceRef, cookie)).toBe(404);
    expect(await catchStatus(routes, rejectionRef, cookie)).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("同一个 Member 先读到 200、被移出后再读同一个 ref：404 且移出后存储的 get 没被调用（成员关系不缓存）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const orgId = await seedOrganization();
    const { beforeRef } = await seedOrgAssignment(orgId);
    const cookie = await routes.commitLogin(new Request("http://x/"), "org-m1");

    const before = await routes.loader(loadPhoto(beforeRef, cookie));
    expect(before.status).toBe(200);

    await state.repo!.removeOrganizationMember(orgId, "org-m1");
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    expect(await catchStatus(routes, beforeRef, cookie)).toBe(404);
    expect(await catchStatus(routes, beforeRef, cookie, ".data")).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
  });

  // 组织单的 Dispute 说明照片（#658 × #1182）：组织单的「本单
  // Requester」就是 Organization，现任 Member 在详情页本来就能看到并
  // 推进 Dispute，说明照片随之放行；非成员与「不存在」相同的 404。
  async function seedOrgDisputePhoto(orgId: string): Promise<string> {
    const ref = await routes!
      .getServerPhotoStore()
      .put(new Uint8Array([21, 22]), "image/png");
    routes!.getServerDisputes();
    await seedAssignment({}, orgId);
    const assignment = (await state.repo!.listAssignments()).find(
      (a) => a.requesterId === orgId,
    );
    if (assignment === undefined) {
      throw new Error("seedOrgDisputePhoto: assignment not seeded");
    }
    await state.disputeStore!.recordRaise(assignment.id, {
      jobId: assignment.jobId,
      raisedBy: assignment.workerId,
      statement: { text: "Fence was already broken.", lang: "en" },
      photoRefs: [ref],
    });
    return ref;
  }

  it.each([
    { viewerLabel: "普通 Member", userId: "org-m1" },
    { viewerLabel: "管理员", userId: "org-admin" },
  ])(
    "$viewerLabel 读组织单的 Dispute 说明照片（页面与 .data 请求）：200",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const orgId = await seedOrganization();
      const ref = await seedOrgDisputePhoto(orgId);
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      expect((await routes.loader(loadPhoto(ref, cookie))).status).toBe(200);
      expect(
        (await routes.loader(loadPhoto(ref, cookie, ".data"))).status,
      ).toBe(200);
      // Dispute 说明照片不是敏感读（#3106）：走 Dispute 分支放行，
      // 不写审计。
      expect((await auditRows()).total).toBe(0);
    },
  );

  it("非成员与被移出的 Member 读组织单的 Dispute 说明照片：404 且存储的 get 没被调用", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const orgId = await seedOrganization();
    const ref = await seedOrgDisputePhoto(orgId);
    await state.repo!.removeOrganizationMember(orgId, "org-m1");
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    for (const userId of ["org-x", "org-m1"]) {
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);
      expect(await catchStatus(routes, ref, cookie)).toBe(404);
      expect(await catchStatus(routes, ref, cookie, ".data")).toBe(404);
    }
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("个人单行为不变：Member 对 requesterId 是用户 id 的单没有特权，404", async () => {
    stubS3Env();
    routes = await loadRoutes();
    await seedOrganization();
    const ref = await routes
      .getServerPhotoStore()
      .put(new Uint8Array([14]), "image/png");
    // 个人单：requesterId 是用户 id（seedAssignment 默认 requester-1）。
    await seedAssignment({ before: ref });
    const cookie = await routes.commitLogin(new Request("http://x/"), "org-m1");
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    expect(await catchStatus(routes, ref, cookie)).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
  });
});

// 证件照片（#496，#14 决定 4）：worker_credentials.photoRef 引用的照片
// 只给 Operator 看（general / finance 两档都放：审核 Credential 归普通
// 运营，GLOSSARY「Operator」），上传照片的 Worker 本人、别的 Worker、
// Requester 一律与「不存在」相同的 404。Assignment 照片的授权见上面
// 的 describe，两套授权互不影响。
describe("/photos/:ref loader：Credential 证件照片", () => {
  /** 两档 Operator × 证件照片：都放行。 */
  const OPERATOR_TIERS = [
    { viewerLabel: "Operator general", userId: "operator-general" },
    { viewerLabel: "Operator finance", userId: "operator-finance" },
  ] as const;

  /** 三类非 Operator × 已知证件照片 ref：一律 404。 */
  const NON_OPERATORS = [
    { viewerLabel: "上传者本人 Worker", userId: "worker-1" },
    { viewerLabel: "别的 Worker", userId: "worker-2" },
    { viewerLabel: "Requester", userId: "requester-1" },
  ] as const;

  /**
   * worker-1 上传的一条 pending 申请引用一张证件照片（photoRef）：
   * 不 seedAssignment——任何 Assignment 都不引用这张照片，授权只能
   * 走证件照片分支。
   */
  async function seedCredentialPhoto(): Promise<{
    ref: string;
    bytes: Uint8Array;
  }> {
    // 真 PNG：响应类型按魔数识别（#1369 拆 1/2）。
    const bytes = PNG_BYTES;
    const ref = await routes!.getServerPhotoStore().put(bytes, "image/png");
    await state.repo!.createWorkerCredential({
      id: "wc-route-1",
      workerId: "worker-1",
      typeId: "electrician",
      licenceNumber: "EW-1234",
      photoRef: ref,
      status: "pending",
      submittedAt: NOW,
    });
    return { ref, bytes };
  }

  it.each(OPERATOR_TIERS)(
    "$viewerLabel 读证件照片：200、原字节和 contentType（#496）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { ref, bytes } = await seedCredentialPhoto();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      const response = await routes.loader(loadPhoto(ref, cookie));

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/png");
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    },
  );

  it("证件照片这一路的查库次数：返修照片按 ref 只多查 1 次，不扫全表（#2924）", async () => {
    stubS3Env();
    const warrantyCounting = countingProxy(
      new InMemoryWarrantyClaimStore(state.repo!),
    );
    state.warrantyClaimStore = warrantyCounting.proxy;
    routes = await loadRoutes();
    const { ref } = await seedCredentialPhoto();
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "operator-general",
    );

    warrantyCounting.reset();
    expect((await routes.loader(loadPhoto(ref, cookie))).status).toBe(200);
    expect(warrantyCounting.calls).toEqual({
      findDisputeByPhotoRef: 1,
      findClaimByRepairPhotoRef: 1,
    });
  });

  it.each(OPERATOR_TIERS)(
    "$viewerLabel 用 .data 请求读证件照片：同样 200、原字节（门禁不能只挡页面）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { ref, bytes } = await seedCredentialPhoto();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      const response = await routes.loader(loadPhoto(ref, cookie, ".data"));

      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    },
  );

  it.each(NON_OPERATORS)(
    "$viewerLabel 用已知证件照片 ref：404，与「不存在」不可区分；存储的 get 没被调用",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { ref } = await seedCredentialPhoto();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);
      const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");
      // 非 Operator 不调 findWorkerCredentialByPhotoRef（#496）。
      const findSpy = vi.spyOn(state.repo!, "findWorkerCredentialByPhotoRef");

      expect(await catchStatus(routes, ref, cookie)).toBe(404);
      // 与「不存在」不可区分：对同一用户，已知 ref 与随机 ref 都是 404。
      expect(await catchStatus(routes, randomUUID(), cookie)).toBe(404);
      expect(getSpy).not.toHaveBeenCalled();
      expect(findSpy).not.toHaveBeenCalled();
    },
  );

  it.each(NON_OPERATORS)(
    "$viewerLabel 用 .data 请求已知证件照片 ref：同样 404（与「不存在」不可区分）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { ref } = await seedCredentialPhoto();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      expect(await catchStatus(routes, ref, cookie, ".data")).toBe(404);
    },
  );
});

// 身份核验照片（#2515，ADR 0021）：核验记录的证件照（idPhotoRef）只给
// Operator（general / finance 两档都放），上传者本人 Worker、别的
// Worker、Requester 一律 404（父票 #2510 decided 第 4 条：Worker 本人
// 也看不到自己的证件照，比 Credential 证件照更严）。记录审核成
// verified 并写入两项密文，给「密文不下发」一个真实的载体。任何
// Assignment 都不引用这些照片，授权只能走身份核验分支。
describe("/photos/:ref loader：身份核验证件照", () => {
  /** 两档 Operator × 证件照片：都放行。 */
  const OPERATOR_TIERS = [
    { viewerLabel: "Operator general", userId: "operator-general" },
    { viewerLabel: "Operator finance", userId: "operator-finance" },
  ] as const;

  /** 三类非 Operator × 已知证件照 ref：一律 404。 */
  const NON_OPERATORS = [
    { viewerLabel: "上传者本人 Worker", userId: "worker-1" },
    { viewerLabel: "别的 Worker", userId: "worker-2" },
    { viewerLabel: "Requester", userId: "requester-1" },
  ] as const;

  /**
   * worker-1 的一条核验记录引用两张照片：返回证件照 ref（selfieRef
   * 的授权见下一个 describe）。submit 后立刻 review 成 verified 并写
   * 两项密文。
   */
  async function seedIdentityPhotos(): Promise<{
    idRef: string;
    selfieRef: string;
    bytes: Uint8Array;
  }> {
    const bytes = PNG_BYTES;
    const idRef = await routes!.getServerPhotoStore().put(bytes, "image/png");
    const selfieRef = await routes!
      .getServerPhotoStore()
      .put(bytes, "image/png");
    const store = routes!.getServerIdentityVerificationStore();
    const submitted = await store.submit({
      id: "iv-route-1",
      workerId: "worker-1",
      documentType: "nz_driver_licence",
      expiresOn: "2030-01-01",
      idPhotoRef: idRef,
      selfieRef,
      submittedAt: NOW,
    });
    if (!submitted.ok) {
      throw new Error("seedIdentityPhotos: submit failed");
    }
    const reviewed = await store.review("iv-route-1", {
      verified: true,
      reviewerId: "operator-general",
      at: NOW,
      legalNameEnc: "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:TGVnYWxOYW1l",
      idNumberEnc: "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:SWROYW1iZXI",
    });
    if (!reviewed.ok) {
      throw new Error("seedIdentityPhotos: review failed");
    }
    return { idRef, selfieRef, bytes };
  }

  it.each(OPERATOR_TIERS)(
    "$viewerLabel 读证件照片：200、原字节和 contentType（#2515）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { idRef, bytes } = await seedIdentityPhotos();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      const response = await routes.loader(loadPhoto(idRef, cookie));

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/png");
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    },
  );

  it.each(OPERATOR_TIERS)(
    "$viewerLabel 用 .data 请求读证件照片：同样 200、原字节（门禁不能只挡页面）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { idRef, bytes } = await seedIdentityPhotos();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      const response = await routes.loader(loadPhoto(idRef, cookie, ".data"));

      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    },
  );

  it.each(NON_OPERATORS)(
    "$viewerLabel 用已知证件照 ref：404，与「不存在」不可区分；存储的 get 没被调用",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { idRef } = await seedIdentityPhotos();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);
      const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");
      // 记录按 ref 查得到（拒绝按角色发生，不是查不到）。
      const findSpy = vi.spyOn(state.identityStore!, "findByPhotoRef");

      expect(await catchStatus(routes, idRef, cookie)).toBe(404);
      // 与「不存在」不可区分：对同一用户，已知 ref 与随机 ref 都是 404。
      expect(await catchStatus(routes, randomUUID(), cookie)).toBe(404);
      expect(findSpy).toHaveBeenCalledTimes(2);
      expect(findSpy).toHaveBeenNthCalledWith(1, idRef);
      expect(getSpy).not.toHaveBeenCalled();
    },
  );

  it.each(NON_OPERATORS)(
    "$viewerLabel 用 .data 请求已知证件照 ref：同样 404（与「不存在」不可区分）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { idRef } = await seedIdentityPhotos();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      expect(await catchStatus(routes, idRef, cookie, ".data")).toBe(404);
    },
  );
});

// 工作权利证明文件（#2751，ADR 0023）：核验记录的 workRightsProofRef 与
// 证件照同一访问控制（findByPhotoRef 对它返回同一个 kind "id"）：只给
// Operator（general / finance 两档），上传者本人 Worker、别的 Worker、
// Requester 一律 404。记录是护照件 + 公民（审核确认 citizen，无需签证
// 字段）；证明 ref 是真实存进照片库的字节，给 200 断言一个真实载体。
describe("/photos/:ref loader：身份核验工作权利证明文件", () => {
  /** 两档 Operator × 证明文件：都放行（与证件照同一口径）。 */
  const OPERATOR_TIERS = [
    { viewerLabel: "Operator general", userId: "operator-general" },
    { viewerLabel: "Operator finance", userId: "operator-finance" },
  ] as const;

  /** 三类非 Operator × 证明文件 ref：一律 404。 */
  const NON_OPERATORS = [
    { viewerLabel: "上传者本人 Worker", userId: "worker-1" },
    { viewerLabel: "别的 Worker", userId: "worker-2" },
    { viewerLabel: "Requester", userId: "requester-1" },
  ] as const;

  /**
   * worker-1 的一条核验记录（护照件 + 公民）引用一张工作权利证明文件：
   * submit 带证明 ref，review 成 verified（确认 citizen，不涉及签证字段）。
   */
  async function seedWorkRightsProof(): Promise<{
    proofRef: string;
    bytes: Uint8Array;
  }> {
    const bytes = PNG_BYTES;
    const proofRef = await routes!
      .getServerPhotoStore()
      .put(bytes, "image/png");
    const store = routes!.getServerIdentityVerificationStore();
    const submitted = await store.submit({
      id: "iv-route-rights-1",
      workerId: "worker-1",
      documentType: "passport",
      expiresOn: "2030-01-01",
      idPhotoRef: "identity/id-photo-iv-route-rights-1.jpg",
      selfieRef: "identity/selfie-iv-route-rights-1.jpg",
      workRightsType: "citizen",
      passportCountry: "nz",
      workRightsProofRef: proofRef,
      submittedAt: NOW,
    });
    if (!submitted.ok) {
      throw new Error("seedWorkRightsProof: submit failed");
    }
    const reviewed = await store.review("iv-route-rights-1", {
      verified: true,
      reviewerId: "operator-general",
      at: NOW,
      legalNameEnc: "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:TGVnYWxOYW1l",
      idNumberEnc: "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:SWROYW1iZXI",
      workRightsType: "citizen",
    });
    if (!reviewed.ok) {
      throw new Error("seedWorkRightsProof: review failed");
    }
    return { proofRef, bytes };
  }

  it.each(OPERATOR_TIERS)(
    "$viewerLabel 读工作权利证明文件：200、原字节和 contentType（#2751）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { proofRef, bytes } = await seedWorkRightsProof();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      const response = await routes.loader(loadPhoto(proofRef, cookie));

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/png");
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    },
  );

  it.each(NON_OPERATORS)(
    "$viewerLabel 用证明文件 ref：404，与「不存在」不可区分；存储的 get 没被调用（#2751）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { proofRef } = await seedWorkRightsProof();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);
      const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");
      // 记录按 ref 查得到（拒绝按角色发生，不是查不到）。
      const findSpy = vi.spyOn(state.identityStore!, "findByPhotoRef");

      expect(await catchStatus(routes, proofRef, cookie)).toBe(404);
      // 与「不存在」不可区分：对同一用户，已知 ref 与随机 ref 都是 404。
      expect(await catchStatus(routes, randomUUID(), cookie)).toBe(404);
      expect(findSpy).toHaveBeenCalledTimes(2);
      expect(findSpy).toHaveBeenNthCalledWith(1, proofRef);
      expect(getSpy).not.toHaveBeenCalled();
    },
  );

  it.each(NON_OPERATORS)(
    "$viewerLabel 用 .data 请求证明文件 ref：同样 404（与「不存在」不可区分）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { proofRef } = await seedWorkRightsProof();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      expect(await catchStatus(routes, proofRef, cookie, ".data")).toBe(404);
    },
  );
});

// 身份核验自拍（#2515，父票 #2510 拍板、ADR 0021）：selfieRef（对外
// 头像）给 Operator；Requester（含同一 Organization 的 Member）只在
// selfieWindowOpen 的窗口内、对该 Worker 有一条自己能看到的
// Assignment 时放行；Worker 本人、别的 Worker、窗口外 / withdrawn /
// abandoned 的单、无关 Requester 一律 404。窗口的边界数学在
// app/core/selfie-access.test.ts（−1ms / +1ms），这里锁路由侧的接线：
// 按窗口预筛、disputed 的单查 Dispute 取 resolvedAt、当事人判断走
// canViewAssignmentNow。
describe("/photos/:ref loader：身份核验自拍", () => {
  const OPERATOR_TIERS = [
    { viewerLabel: "Operator general", userId: "operator-general" },
    { viewerLabel: "Operator finance", userId: "operator-finance" },
  ] as const;

  const DAY_MS = 24 * 60 * 60 * 1000;
  const HOUR_MS = 60 * 60 * 1000;

  /** 验收后 6 天 23 小时：还在 7×24h 窗口内（差 1 小时到终点）。 */
  function acceptedInWindow(): Date {
    return new Date(Date.now() - (7 * DAY_MS - HOUR_MS));
  }

  /** 验收后第 8 天：窗口已关（超过终点 1 天）。 */
  function acceptedOutOfWindow(): Date {
    return new Date(Date.now() - 8 * DAY_MS);
  }

  /**
   * worker-1 的一条核验记录，返回自拍 ref（selfieRef 指向刚传进存储
   * 的真 PNG；idPhotoRef 用随机 ref，不参与本 describe）。
   */
  async function seedSelfie(): Promise<{
    selfieRef: string;
    bytes: Uint8Array;
  }> {
    const bytes = PNG_BYTES;
    const selfieRef = await routes!
      .getServerPhotoStore()
      .put(bytes, "image/png");
    const store = routes!.getServerIdentityVerificationStore();
    const submitted = await store.submit({
      id: "iv-selfie-1",
      workerId: "worker-1",
      documentType: "nz_driver_licence",
      expiresOn: "2030-01-01",
      idPhotoRef: randomUUID(),
      selfieRef,
      submittedAt: NOW,
    });
    if (!submitted.ok) {
      throw new Error("seedSelfie: submit failed");
    }
    // 通过审核：Requester 只能看当前头像（seq 最大的 verified 记录的
    // 自拍，#2597），pending 的自拍对 Requester 是 404。
    await reviewSelfie("iv-selfie-1", true);
    return { selfieRef, bytes };
  }

  async function reviewSelfie(id: string, verified: boolean): Promise<void> {
    const store = routes!.getServerIdentityVerificationStore();
    const reviewed = await store.review(
      id,
      verified
        ? {
            verified: true,
            reviewerId: "operator-general",
            at: NOW,
            legalNameEnc: LEGAL_NAME_ENC,
            idNumberEnc: ID_NUMBER_ENC,
          }
        : {
            verified: false,
            reviewerId: "operator-general",
            at: NOW,
            reason: "blurry",
          },
    );
    if (!reviewed.ok) {
      throw new Error(`reviewSelfie: review ${id} failed`);
    }
  }

  async function submitSelfie(id: string, selfieRef: string): Promise<void> {
    const submitted = await routes!
      .getServerIdentityVerificationStore()
      .submit({
        id,
        workerId: "worker-1",
        documentType: "nz_driver_licence",
        expiresOn: "2030-01-01",
        idPhotoRef: randomUUID(),
        selfieRef,
        submittedAt: NOW,
      });
    if (!submitted.ok) {
      throw new Error(`submitSelfie: submit ${id} failed`);
    }
  }

  /**
   * worker-1 的四次提交（#2597）：旧 verified（已被替代）→ rejected →
   * 当前 verified（头像）→ pending（最后造：同一 Worker 只能有一条
   * pending）。每张自拍都是存储里的真 PNG。
   */
  async function seedSelfieHistory(): Promise<{
    current: string;
    superseded: string;
    rejected: string;
    pending: string;
  }> {
    const put = () => routes!.getServerPhotoStore().put(PNG_BYTES, "image/png");
    const superseded = await put();
    await submitSelfie("iv-old", superseded);
    await reviewSelfie("iv-old", true);
    const rejected = await put();
    await submitSelfie("iv-rejected", rejected);
    await reviewSelfie("iv-rejected", false);
    const current = await put();
    await submitSelfie("iv-current", current);
    await reviewSelfie("iv-current", true);
    const pending = await put();
    await submitSelfie("iv-pending", pending);
    return { current, superseded, rejected, pending };
  }

  /**
   * worker-1 的一条 Assignment（不引用任何照片 ref，授权只能走身份
   * 核验分支），按参数造状态与时间。requesterId 缺省是 requester-1；
   * 传 orgId 时先 seedOrganization()。返回 assignmentId 与 jobId，
   * disputed 用例按 id 查 Dispute。
   */
  async function seedSelfieAssignment(options: {
    workerId?: string;
    requesterId?: string;
    status?: Assignment["status"];
    acceptedAt?: Date;
    abandonedAt?: Date;
  }): Promise<{ assignmentId: string; jobId: string }> {
    const repo = state.repo!;
    const workerId = options.workerId ?? "worker-1";
    const job = await repo.saveJob({
      requesterId: options.requesterId ?? "requester-1",
      title: "Fridge move",
      description: { text: "Move the fridge downstairs", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: NOW,
    });
    const claimed = await repo.claimJob(job.id, workerId, NOW);
    if (claimed === undefined) {
      throw new Error("seedSelfieAssignment: claimJob failed");
    }
    const saved = await repo.transitionAssignment(
      {
        ...claimed,
        ...(options.status === undefined ? {} : { status: options.status }),
        ...(options.acceptedAt === undefined
          ? {}
          : { acceptedAt: options.acceptedAt }),
        ...(options.abandonedAt === undefined
          ? {}
          : { abandonedAt: options.abandonedAt }),
      },
      {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
    );
    if (saved === undefined) {
      throw new Error("seedSelfieAssignment: transitionAssignment failed");
    }
    return { assignmentId: saved.id, jobId: saved.jobId };
  }

  it("本单 Requester 在 Grab 后（未验收）：200、原字节", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { selfieRef, bytes } = await seedSelfie();
    await seedSelfieAssignment({ status: "grabbed" });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const response = await routes.loader(loadPhoto(selfieRef, cookie));

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("本单 Requester 在验收后第 7 天内（差 1 小时到终点）：200", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { selfieRef } = await seedSelfie();
    await seedSelfieAssignment({
      status: "accepted",
      acceptedAt: acceptedInWindow(),
    });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const response = await routes.loader(loadPhoto(selfieRef, cookie));
    expect(response.status).toBe(200);
  });

  it("本单 Requester 在验收后第 8 天起：404，存储的 get 没被调用", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { selfieRef } = await seedSelfie();
    await seedSelfieAssignment({
      status: "accepted",
      acceptedAt: acceptedOutOfWindow(),
    });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    expect(await catchStatus(routes, selfieRef, cookie)).toBe(404);
    expect(await catchStatus(routes, randomUUID(), cookie)).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("本单 Requester 用 .data 请求在窗口内读：同样 200（门禁不能只挡页面）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { selfieRef, bytes } = await seedSelfie();
    await seedSelfieAssignment({ status: "grabbed" });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const response = await routes.loader(loadPhoto(selfieRef, cookie, ".data"));

    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("本单 Requester 用 .data 请求在验收后第 8 天：同样 404", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { selfieRef } = await seedSelfie();
    await seedSelfieAssignment({
      status: "accepted",
      acceptedAt: acceptedOutOfWindow(),
    });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    expect(await catchStatus(routes, selfieRef, cookie, ".data")).toBe(404);
  });

  it.each([
    { viewerLabel: "Organization 的普通 Member", userId: "org-m1" },
    { viewerLabel: "Organization 的管理员", userId: "org-admin" },
  ])("$viewerLabel 在窗口内看组织单 Worker 的自拍：200", async ({ userId }) => {
    stubS3Env();
    routes = await loadRoutes();
    const orgId = await seedOrganization();
    const { selfieRef } = await seedSelfie();
    await seedSelfieAssignment({ requesterId: orgId, status: "grabbed" });
    const cookie = await routes.commitLogin(new Request("http://x/"), userId);

    const response = await routes.loader(loadPhoto(selfieRef, cookie));
    expect(response.status).toBe(200);
  });

  it("无关 Requester 在窗口内也 404（放行要求本单当事人或 Member）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { selfieRef } = await seedSelfie();
    await seedSelfieAssignment({ status: "grabbed" });
    // 无关 Requester 自己另有一条窗口内的单（Worker 不同）：候选按
    // record.workerId 筛，这条不参与，漏掉这个筛会让本用例变红。
    await seedSelfieAssignment({
      workerId: "worker-2",
      requesterId: "requester-2",
      status: "grabbed",
    });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-2",
    );

    expect(await catchStatus(routes, selfieRef, cookie)).toBe(404);
  });

  it("跨单：同一 Worker 给本 Requester 的单已超窗、给别人的单在窗内：本 Requester 404，别人 200（窗口与当事人必须落在同一条 Assignment 上）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { selfieRef } = await seedSelfie();
    await seedSelfieAssignment({
      status: "accepted",
      acceptedAt: acceptedOutOfWindow(),
    });
    await seedSelfieAssignment({
      requesterId: "requester-2",
      status: "grabbed",
    });
    const mine = await routes.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );
    const other = await routes.commitLogin(
      new Request("http://x/"),
      "requester-2",
    );

    expect(await catchStatus(routes, selfieRef, mine)).toBe(404);
    const response = await routes.loader(loadPhoto(selfieRef, other));
    expect(response.status).toBe(200);
  });

  it("被移出 Organization 的前 Member 在窗口内读组织单 Worker 的自拍：404，存储的 get 没被调用（成员关系实时查，ADR 0007）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const orgId = await seedOrganization();
    const { selfieRef } = await seedSelfie();
    await seedSelfieAssignment({ requesterId: orgId, status: "grabbed" });
    await state.repo!.removeOrganizationMember(orgId, "org-m1");
    const cookie = await routes.commitLogin(new Request("http://x/"), "org-m1");
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    expect(await catchStatus(routes, selfieRef, cookie)).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("withdrawn（免责退出，abandonedAt 无值）的单：本单 Requester 也 404", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { selfieRef } = await seedSelfie();
    await seedSelfieAssignment({ status: "withdrawn" });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    expect(await catchStatus(routes, selfieRef, cookie)).toBe(404);
  });

  it("abandoned（withdrawn + abandonedAt）的单：本单 Requester 也 404", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { selfieRef } = await seedSelfie();
    await seedSelfieAssignment({
      status: "withdrawn",
      abandonedAt: new Date(Date.now() - 2 * DAY_MS),
    });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    expect(await catchStatus(routes, selfieRef, cookie)).toBe(404);
  });

  it.each([
    { viewerLabel: "上传者本人 Worker", userId: "worker-1" },
    { viewerLabel: "别的 Worker", userId: "worker-2" },
  ])(
    "$viewerLabel 看自拍：404（Worker 一律不给，含本人）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { selfieRef } = await seedSelfie();
      // 单在窗口内：拒绝按角色发生，不是窗口关了。
      await seedSelfieAssignment({ status: "grabbed" });
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      expect(await catchStatus(routes, selfieRef, cookie)).toBe(404);
    },
  );

  it("上传者本人 Worker 用 .data 请求：同样 404", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { selfieRef } = await seedSelfie();
    await seedSelfieAssignment({ status: "grabbed" });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );

    expect(await catchStatus(routes, selfieRef, cookie, ".data")).toBe(404);
  });

  it.each(OPERATOR_TIERS)(
    "$viewerLabel 不受窗口限制：验收后第 8 天也 200",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { selfieRef } = await seedSelfie();
      await seedSelfieAssignment({
        status: "accepted",
        acceptedAt: acceptedOutOfWindow(),
      });
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      const response = await routes.loader(loadPhoto(selfieRef, cookie));
      expect(response.status).toBe(200);
    },
  );

  it("Operator general 用 .data 请求：同样 200", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { selfieRef, bytes } = await seedSelfie();
    await seedSelfieAssignment({ status: "grabbed" });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "operator-general",
    );

    const response = await routes.loader(loadPhoto(selfieRef, cookie, ".data"));

    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("disputed 已结案超窗的单：本单 Requester 404（resolvedAt 按 Dispute 记录取）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { selfieRef } = await seedSelfie();
    const { assignmentId, jobId } = await seedSelfieAssignment({
      status: "disputed",
    });
    routes.getServerDisputes();
    vi.spyOn(state.disputeStore!, "get").mockResolvedValue({
      assignmentId,
      jobId,
      photoRefs: [],
      resolvedAt: new Date(Date.now() - 8 * DAY_MS),
    });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    expect(await catchStatus(routes, selfieRef, cookie)).toBe(404);
  });

  it("disputed 已结案、结案后 6 天 23 小时：本单 Requester 200（页面和 .data）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { selfieRef } = await seedSelfie();
    const { assignmentId, jobId } = await seedSelfieAssignment({
      status: "disputed",
    });
    routes.getServerDisputes();
    vi.spyOn(state.disputeStore!, "get").mockResolvedValue({
      assignmentId,
      jobId,
      photoRefs: [],
      resolvedAt: new Date(Date.now() - 6 * DAY_MS - 23 * 60 * 60 * 1000),
    });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const page = await routes.loader(loadPhoto(selfieRef, cookie));
    expect(page.status).toBe(200);
    const data = await routes.loader(loadPhoto(selfieRef, cookie, ".data"));
    expect(data.status).toBe(200);
  });

  it("disputed 未结案的单：本单 Requester 200（窗口等结案）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { selfieRef } = await seedSelfie();
    const { assignmentId, jobId } = await seedSelfieAssignment({
      status: "disputed",
    });
    routes.getServerDisputes();
    vi.spyOn(state.disputeStore!, "get").mockResolvedValue({
      assignmentId,
      jobId,
      photoRefs: [],
    });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const response = await routes.loader(loadPhoto(selfieRef, cookie));
    expect(response.status).toBe(200);
  });

  describe("Requester 只看当前头像（#2597）", () => {
    const VARIANTS = [
      { variantLabel: "页面请求", suffix: undefined },
      { variantLabel: ".data 请求", suffix: ".data" },
    ] as const;

    it.each(VARIANTS)(
      "窗口内的本单 Requester（$variantLabel）：当前头像 200",
      async ({ suffix }) => {
        stubS3Env();
        routes = await loadRoutes();
        const { current } = await seedSelfieHistory();
        await seedSelfieAssignment({ status: "grabbed" });
        const cookie = await routes.commitLogin(
          new Request("http://x/"),
          "requester-1",
        );

        const response = await routes.loader(
          loadPhoto(current, cookie, suffix),
        );
        expect(response.status).toBe(200);
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG_BYTES);
      },
    );

    const STALE = [
      { staleLabel: "rejected 记录的自拍", key: "rejected" },
      { staleLabel: "pending 记录的自拍", key: "pending" },
      { staleLabel: "已被替代的旧 verified 自拍", key: "superseded" },
    ] as const;

    it.each(STALE.flatMap((s) => VARIANTS.map((v) => ({ ...s, ...v }))))(
      "窗口内的本单 Requester 请求 $staleLabel（$variantLabel）：404，存储的 get 没被调用",
      async ({ key, suffix }) => {
        stubS3Env();
        routes = await loadRoutes();
        const refs = await seedSelfieHistory();
        await seedSelfieAssignment({ status: "grabbed" });
        const cookie = await routes.commitLogin(
          new Request("http://x/"),
          "requester-1",
        );
        const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

        expect(await catchStatus(routes, refs[key], cookie, suffix)).toBe(404);
        expect(getSpy).not.toHaveBeenCalled();
      },
    );

    it("重新提交复用当前头像的 ref：记录虽是 pending，Requester 仍 200（按 ref 比，不看 status）", async () => {
      stubS3Env();
      routes = await loadRoutes();
      const { selfieRef } = await seedSelfie();
      await submitSelfie("iv-resubmit", selfieRef);
      await seedSelfieAssignment({ status: "grabbed" });
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        "requester-1",
      );

      const response = await routes.loader(loadPhoto(selfieRef, cookie));
      expect(response.status).toBe(200);
    });

    it.each(OPERATOR_TIERS)(
      "$viewerLabel 请求当前、rejected、pending、旧 verified 四张自拍：都 200",
      async ({ userId }) => {
        stubS3Env();
        routes = await loadRoutes();
        const refs = await seedSelfieHistory();
        const cookie = await routes.commitLogin(
          new Request("http://x/"),
          userId,
        );

        for (const ref of [
          refs.current,
          refs.rejected,
          refs.pending,
          refs.superseded,
        ]) {
          const response = await routes.loader(loadPhoto(ref, cookie));
          expect(response.status).toBe(200);
          expect(new Uint8Array(await response.arrayBuffer())).toEqual(
            PNG_BYTES,
          );
        }
      },
    );
  });
});

// 敏感读审计（#3106，ADR 0027）：Operator 经 /photos/:ref 查看身份核验
// 证件照（含工作权利证明，同一 kind "id"）、自拍与 Worker Credential
// 证件照时各记一条（#3333 起：查看类走 recordView，同一运营对同一对象
// 同一动作 10 分钟窗口内只记一条）；Worker 本人与 Requester 的查看不是
// Operator 的敏感读，不记。写入在授权通过之后、读存储之前：审计写失败
// 整个请求 500，照片不下发；授权通过后存储里没有文件的 404 也保留这条
// 审计。
describe("/photos/:ref loader：敏感读审计（#3106，ADR 0027）", () => {
  const OPERATORS = [
    { viewerLabel: "Operator general", userId: "operator-general" },
    { viewerLabel: "Operator finance", userId: "operator-finance" },
  ] as const;

  /** 存一张真 PNG 进照片库，返回 ref。 */
  function putPhoto(): Promise<string> {
    return routes!.getServerPhotoStore().put(PNG_BYTES, "image/png");
  }

  /** worker-1 的一条核验记录（缺省 pending，Operator 查看不要求已审核）：
   *  idPhotoRef / selfieRef 必传，其余字段按用例覆盖。 */
  async function seedIdentityVerification(
    overrides: Partial<IdentityVerificationSubmission> & {
      idPhotoRef: string;
      selfieRef: string;
    },
  ): Promise<string> {
    const submitted = await routes!
      .getServerIdentityVerificationStore()
      .submit({
        id: "iv-audit-1",
        workerId: "worker-1",
        documentType: "nz_driver_licence",
        expiresOn: "2030-01-01",
        submittedAt: NOW,
        ...overrides,
      });
    if (!submitted.ok) {
      throw new Error("seedIdentityVerification: submit failed");
    }
    return "iv-audit-1";
  }

  /** worker-1 的一条 pending Credential（photoRef 用传入的 ref）。 */
  async function seedCredentialPhoto(photoRef: string): Promise<void> {
    await state.repo!.createWorkerCredential({
      id: "wc-audit-1",
      workerId: "worker-1",
      typeId: "electrician",
      licenceNumber: "EW-1234",
      photoRef,
      status: "pending",
      submittedAt: NOW,
    });
  }

  /** Requester 只能看当前头像：核验记录 review 成 verified。 */
  async function reviewVerified(id: string): Promise<void> {
    const reviewed = await routes!
      .getServerIdentityVerificationStore()
      .review(id, {
        verified: true,
        reviewerId: "operator-general",
        at: NOW,
        legalNameEnc: LEGAL_NAME_ENC,
        idNumberEnc: ID_NUMBER_ENC,
      });
    if (!reviewed.ok) {
      throw new Error("reviewVerified: review failed");
    }
  }

  /** worker-1 × requester-1 的一条 grabbed Assignment（不引用任何照片
   *  ref，自拍授权走身份核验分支 + selfieWindowOpen）。 */
  async function seedGrabbedAssignment(): Promise<void> {
    const repo = state.repo!;
    const job = await repo.saveJob({
      requesterId: "requester-1",
      title: "Fridge move",
      description: { text: "Move the fridge downstairs", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: NOW,
    });
    const claimed = await repo.claimJob(job.id, "worker-1", NOW);
    if (claimed === undefined) {
      throw new Error("seedGrabbedAssignment: claimJob failed");
    }
    const saved = await repo.transitionAssignment(
      { ...claimed, status: "grabbed" },
      {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
    );
    if (saved === undefined) {
      throw new Error("seedGrabbedAssignment: transitionAssignment failed");
    }
  }

  function loginAs(userId: string): Promise<string> {
    return routes!.commitLogin(new Request("http://x/"), userId);
  }

  it.each(OPERATORS)(
    "$viewerLabel 读身份核验证件照：写一条 identityPhoto.view，动作、对象、主体、actor 逐字段核对",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const idRef = await putPhoto();
      const recordId = await seedIdentityVerification({
        idPhotoRef: idRef,
        selfieRef: await putPhoto(),
      });
      const cookie = await loginAs(userId);

      const response = await routes.loader(loadPhoto(idRef, cookie));

      expect(response.status).toBe(200);
      const { rows } = await auditRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({
        id: expect.any(String),
        actor: { kind: "user", userId },
        action: "identityPhoto.view",
        subject: { type: "user", id: "worker-1" },
        object: { type: "identityVerification", id: recordId },
        scopeOrganizationId: null,
        reason: null,
        occurredAt: NOW,
      });
    },
  );

  it.each(OPERATORS)(
    "$viewerLabel 读工作权利证明文件：同样写一条 identityPhoto.view（kind 同为 id）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const proofRef = await putPhoto();
      const recordId = await seedIdentityVerification({
        idPhotoRef: randomUUID(),
        selfieRef: randomUUID(),
        documentType: "passport",
        workRightsType: "citizen",
        passportCountry: "nz",
        workRightsProofRef: proofRef,
      });
      const cookie = await loginAs(userId);

      const response = await routes.loader(loadPhoto(proofRef, cookie));

      expect(response.status).toBe(200);
      const { rows } = await auditRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({
        id: expect.any(String),
        actor: { kind: "user", userId },
        action: "identityPhoto.view",
        subject: { type: "user", id: "worker-1" },
        object: { type: "identityVerification", id: recordId },
        scopeOrganizationId: null,
        reason: null,
        occurredAt: NOW,
      });
    },
  );

  it.each(OPERATORS)(
    "$viewerLabel 读自拍：写一条 identityPhoto.view",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const selfieRef = await putPhoto();
      const recordId = await seedIdentityVerification({
        idPhotoRef: randomUUID(),
        selfieRef,
      });
      const cookie = await loginAs(userId);

      const response = await routes.loader(loadPhoto(selfieRef, cookie));

      expect(response.status).toBe(200);
      const { rows } = await auditRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({
        id: expect.any(String),
        actor: { kind: "user", userId },
        action: "identityPhoto.view",
        subject: { type: "user", id: "worker-1" },
        object: { type: "identityVerification", id: recordId },
        scopeOrganizationId: null,
        reason: null,
        occurredAt: NOW,
      });
    },
  );

  it.each(OPERATORS)(
    "$viewerLabel 读 Worker Credential 证件照：写一条 credentialPhoto.view，对象是该条 Credential",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const ref = await putPhoto();
      await seedCredentialPhoto(ref);
      const cookie = await loginAs(userId);

      const response = await routes.loader(loadPhoto(ref, cookie));

      expect(response.status).toBe(200);
      const { rows } = await auditRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({
        id: expect.any(String),
        actor: { kind: "user", userId },
        action: "credentialPhoto.view",
        subject: { type: "user", id: "worker-1" },
        object: { type: "credential", id: "wc-audit-1" },
        scopeOrganizationId: null,
        reason: null,
        occurredAt: NOW,
      });
    },
  );

  it("Operator 用 .data 请求读 Credential 证件照：同样写一条", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const ref = await putPhoto();
    await seedCredentialPhoto(ref);
    const cookie = await loginAs("operator-general");

    const response = await routes.loader(loadPhoto(ref, cookie, ".data"));

    expect(response.status).toBe(200);
    const { rows } = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "credentialPhoto.view",
      object: { type: "credential", id: "wc-audit-1" },
    });
  });

  it("10 分钟内反复取同一张证件照（页面 + .data）：只记一条；恰好满 10 分钟后再取，新记一条（#3333）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const idRef = await putPhoto();
    const recordId = await seedIdentityVerification({
      idPhotoRef: idRef,
      selfieRef: await putPhoto(),
    });
    const cookie = await loginAs("operator-general");

    // 页面与 .data 两次取图同键（同运营、同动作 identityPhoto.view、
    // 同对象该核验记录）：窗口内只留先写入的那条
    expect((await routes.loader(loadPhoto(idRef, cookie))).status).toBe(200);
    expect(
      (await routes.loader(loadPhoto(idRef, cookie, ".data"))).status,
    ).toBe(200);
    const first = await auditRows();
    expect(first.total).toBe(1);
    expect(first.rows[0]).toMatchObject({
      action: "identityPhoto.view",
      object: { type: "identityVerification", id: recordId },
    });

    // 恰好推满 10 分钟：距今「严格小于 10 分钟」才在窗口内，恰好 10
    // 分钟的旧记录不拦新写入
    state.auditNow = new Date(NOW.getTime() + 10 * 60 * 1000);
    expect((await routes.loader(loadPhoto(idRef, cookie))).status).toBe(200);
    const second = await auditRows();
    expect(second.total).toBe(2);
    expect(second.rows[0]!.occurredAt).toEqual(state.auditNow);
  });

  it("同一核验记录先取证件照再取自拍：同动作同对象，10 分钟内只记一条（#3333）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const idRef = await putPhoto();
    const selfieRef = await putPhoto();
    const recordId = await seedIdentityVerification({
      idPhotoRef: idRef,
      selfieRef,
    });
    const cookie = await loginAs("operator-general");

    // 证件照与自拍都写 identityPhoto.view、对象都是该核验记录：窗口内
    // 第二次取图不再落行
    expect((await routes.loader(loadPhoto(idRef, cookie))).status).toBe(200);
    expect((await routes.loader(loadPhoto(selfieRef, cookie))).status).toBe(
      200,
    );
    const { total, rows } = await auditRows();
    expect(total).toBe(1);
    expect(rows[0]).toMatchObject({
      action: "identityPhoto.view",
      subject: { type: "user", id: "worker-1" },
      object: { type: "identityVerification", id: recordId },
    });
  });

  it.each([
    { viewerLabel: "Worker 本人取自拍", userId: "worker-1" },
    { viewerLabel: "别的 Worker 取证件照", userId: "worker-2" },
    { viewerLabel: "Requester 取证件照", userId: "requester-1" },
  ] as const)(
    "$viewerLabel：404，不写审计（不是 Operator 的敏感读）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const selfieRef = await putPhoto();
      await seedIdentityVerification({
        idPhotoRef: randomUUID(),
        selfieRef,
      });
      const cookie = await loginAs(userId);

      expect(await catchStatus(routes, selfieRef, cookie)).toBe(404);
      expect(await catchStatus(routes, randomUUID(), cookie)).toBe(404);
      expect((await auditRows()).total).toBe(0);
    },
  );

  it("Requester 取窗口内本单自拍：200，不写审计", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const selfieRef = await putPhoto();
    const recordId = await seedIdentityVerification({
      idPhotoRef: randomUUID(),
      selfieRef,
    });
    await reviewVerified(recordId);
    await seedGrabbedAssignment();
    const cookie = await loginAs("requester-1");

    const response = await routes.loader(loadPhoto(selfieRef, cookie));

    expect(response.status).toBe(200);
    expect((await auditRows()).total).toBe(0);
  });

  it("Operator 取 Assignment 引用、Dispute 说明等其他照片：不写审计（只有 Credential 与身份核验两个分支是敏感读）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    // Assignment 引用的照片（evidence.photoRefs）：Operator 经引用分支
    // 放行，在 Credential 分支之前，不写审计。
    const ref = await putPhoto();
    const repo = state.repo!;
    const job = await repo.saveJob({
      requesterId: "requester-1",
      title: "Fridge move",
      description: { text: "Move the fridge downstairs", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: NOW,
    });
    const claimed = await repo.claimJob(job.id, "worker-1", NOW);
    if (claimed === undefined) {
      throw new Error("operatorOtherPhotos: claimJob failed");
    }
    const saved = await repo.transitionAssignment(
      {
        ...claimed,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: [ref],
          note: { text: "done", lang: "en" },
          submittedAt: NOW,
        },
      },
      {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
    );
    if (saved === undefined) {
      throw new Error("operatorOtherPhotos: transitionAssignment failed");
    }
    const cookie = await loginAs("operator-general");

    const response = await routes.loader(loadPhoto(ref, cookie));

    expect(response.status).toBe(200);
    expect((await auditRows()).total).toBe(0);
  });

  it("不存在的 ref（Operator）：404，不写审计（授权阶段查不到 ref 不记）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const cookie = await loginAs("operator-general");

    expect(await catchStatus(routes, randomUUID(), cookie)).toBe(404);
    expect((await auditRows()).total).toBe(0);
  });

  it("授权通过后存储里没有文件：404，审计已写且保留", async () => {
    stubS3Env();
    routes = await loadRoutes();
    // idPhotoRef 用合法形状但不入存储的 ref：授权按核验记录放行，
    // 存储里读不到才 404——审计在读存储之前已落一条。
    const missingRef = randomUUID();
    await seedIdentityVerification({
      idPhotoRef: missingRef,
      selfieRef: randomUUID(),
    });
    const cookie = await loginAs("operator-general");

    expect(await catchStatus(routes, missingRef, cookie)).toBe(404);
    const { rows } = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "identityPhoto.view",
      object: { type: "identityVerification", id: "iv-audit-1" },
    });
  });

  it("审计写失败：错误冒出（资源路由按 500 返回），存储的 get 没被调用，照片不下发", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const idRef = await putPhoto();
    await seedIdentityVerification({
      idPhotoRef: idRef,
      selfieRef: randomUUID(),
    });
    const cookie = await loginAs("operator-general");
    // 先物化审计单例再注入 reject：loader 拿到的是同一个实例。
    const log = routes.getServerAuditLog();
    const recordViewSpy = vi
      .spyOn(log, "recordView")
      .mockRejectedValue(new Error("audit down"));
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    // 不 try/catch 吞错：审计挂了请求就失败（photos 是资源路由，框架把
    // 冒出的错误按 500 返回），照片字节不下发。
    await expect(routes.loader(loadPhoto(idRef, cookie))).rejects.toThrow(
      "audit down",
    );
    expect(recordViewSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).not.toHaveBeenCalled();
  });
});

// Dispute 说明照片（#658）：ref 只在 disputes.photoRefs 里、任何
// Assignment 都不引用的照片，按 Dispute 记录对应 Assignment 的可见性
// 放行——本单 Worker、本单 Requester、Operator（两档）能读，别的
// Worker、别的 Requester 与「不存在」相同的 404。可见性判断与
// Assignment 照片同一份 canViewAssignmentNow（组织单的 Member 见上面
// Organization 的 describe）。Credential 证件照片的授权
// 见上面的 describe，三套授权互不影响。
describe("/photos/:ref loader：Dispute 说明照片", () => {
  const DISPUTE_VIEWERS = [
    { viewerLabel: "本单 Worker（发起人）", userId: "worker-1" },
    { viewerLabel: "本单 Requester", userId: "requester-1" },
    { viewerLabel: "Operator general", userId: "operator-general" },
    { viewerLabel: "Operator finance", userId: "operator-finance" },
  ] as const;

  /** 两类非当事人：照片不在任何 Assignment 里，只能走 Dispute 分支。 */
  const NON_PARTIES = [
    { viewerLabel: "别的 Worker", userId: "worker-2" },
    { viewerLabel: "别的 Requester", userId: "requester-2" },
  ] as const;

  /**
   * worker-1 在自己的 Assignment（requester-1 × worker-1）的 Dispute
   * 记录里引用一张照片：照片字节写进真实存储，photoRefs 只出现在
   * Dispute 记录里。用 store 层的 recordRaise 造记录（门面版会上传
   * 照片、要求 Assignment 已 disputed）。
   */
  async function seedDisputePhoto(): Promise<{
    ref: string;
    bytes: Uint8Array;
  }> {
    // 真 PNG：响应类型按魔数识别（#1369 拆 1/2）。
    const bytes = PNG_BYTES;
    const ref = await routes!.getServerPhotoStore().put(bytes, "image/png");
    // 先物化 Dispute store（与 loader 用同一份单例），再造记录。
    routes!.getServerDisputes();
    await seedAssignment({});
    const assignment = (await state.repo!.listAssignments()).find(
      (a) => a.requesterId === "requester-1" && a.workerId === "worker-1",
    );
    if (assignment === undefined) {
      throw new Error("seedDisputePhoto: assignment not seeded");
    }
    await state.disputeStore!.recordRaise(assignment.id, {
      jobId: assignment.jobId,
      raisedBy: "worker-1",
      statement: { text: "Carpet was not cleaned.", lang: "en" },
      photoRefs: [ref],
    });
    return { ref, bytes };
  }

  it.each(DISPUTE_VIEWERS)(
    "$viewerLabel 读 Dispute 说明照片：200、原字节和 contentType（#658）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { ref, bytes } = await seedDisputePhoto();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      const response = await routes.loader(loadPhoto(ref, cookie));

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/png");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    },
  );

  it.each(DISPUTE_VIEWERS)(
    "$viewerLabel 用 .data 请求读 Dispute 说明照片：同样 200（门禁不能只挡页面）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { ref } = await seedDisputePhoto();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      const response = await routes.loader(loadPhoto(ref, cookie, ".data"));

      expect(response.status).toBe(200);
    },
  );

  it.each(NON_PARTIES)(
    "$viewerLabel 用已知 Dispute 照片 ref：404，与「不存在」不可区分；存储的 get 没被调用",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { ref } = await seedDisputePhoto();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);
      const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

      expect(await catchStatus(routes, ref, cookie)).toBe(404);
      // 与「不存在」不可区分：对同一用户，已知 ref 与随机 ref 都是 404。
      expect(await catchStatus(routes, randomUUID(), cookie)).toBe(404);
      expect(getSpy).not.toHaveBeenCalled();
    },
  );

  it.each(NON_PARTIES)(
    "$viewerLabel 用 .data 请求已知 Dispute 照片 ref：同样 404（与「不存在」不可区分）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { ref } = await seedDisputePhoto();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      expect(await catchStatus(routes, ref, cookie, ".data")).toBe(404);
    },
  );

  it.each(DISPUTE_VIEWERS)(
    "$viewerLabel：Dispute 记录命中但它指向的 Assignment 不存在：404，存储的 get 没被调用（#658 审查）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const ref = await routes
        .getServerPhotoStore()
        .put(new Uint8Array([7, 8, 9]), "image/png");
      // 内存 store 没有外键：直接给一个不存在的 Assignment 写 Dispute 记录。
      routes.getServerDisputes();
      await state.disputeStore!.recordRaise("assignment-missing", {
        jobId: "job-missing",
        raisedBy: "worker-1",
        statement: { text: "Carpet was not cleaned.", lang: "en" },
        photoRefs: [ref],
      });
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);
      const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

      expect(await catchStatus(routes, ref, cookie)).toBe(404);
      expect(getSpy).not.toHaveBeenCalled();
    },
  );

  it("未登录用已知 Dispute 照片 ref：302 到 /login", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { ref } = await seedDisputePhoto();

    let caught: unknown;
    try {
      await routes.loader(loadPhoto(ref));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    expect((caught as Response).headers.get("Location")).toMatch(/^\/login/);
  });
});

// 质保期 Dispute 说明照片（#1979，#1335 拆 2/2，#432 decided 第 5 条）：
// 可见范围沿用 canViewAssignmentNow——本单 Requester（组织单含现任
// Member）、本单 Worker、Operator 放行，其他人与「不存在」同一个 404，
// 未登录 302。数据用门面造（raise → Worker refuse → raiseDispute，
// #1334 提供的命令），不依赖 #1978 的页面：照片由门面上传进真实存储，
// ref 只出现在 warranty_disputes.photoRefs 里，不在任何 Assignment 的
// 引用列里。
describe("/photos/:ref loader：质保期 Dispute 说明照片", () => {
  const WARRANTY_VIEWERS = [
    { viewerLabel: "本单 Requester", userId: "requester-1" },
    { viewerLabel: "本单 Worker", userId: "worker-1" },
    { viewerLabel: "Operator general", userId: "operator-general" },
    { viewerLabel: "Operator finance", userId: "operator-finance" },
  ] as const;

  /** 两类非当事人：照片不在任何 Assignment 里，只能走质保期分支。 */
  const WARRANTY_NON_PARTIES = [
    { viewerLabel: "别的 Requester", userId: "requester-2" },
    { viewerLabel: "别的 Worker", userId: "worker-2" },
  ] as const;

  /**
   * 造一张已验收（accepted）的单，requesterId 可以是用户 id 或
   * orgId（组织单）：Job 带 7 天质保的 Category 快照（carpet-cleaning），
   * 门面 raise / raiseDispute 的质保期判断（isWithinWarranty）要它。
   * acceptedAt 与门面时钟同为 NOW，恒在质保期内。
   */
  async function seedAcceptedAssignment(requesterId: string): Promise<void> {
    const repo = state.repo!;
    const job = await repo.saveJob({
      requesterId,
      title: "Fridge move",
      description: { text: "Move the fridge downstairs", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: NOW,
      category: snapshotOf(
        PRESET_CATEGORIES.find((c) => c.id === "carpet-cleaning")!,
      ),
    });
    const claimed = await repo.claimJob(job.id, "worker-1", NOW);
    if (claimed === undefined) {
      throw new Error("seedAcceptedAssignment: claimJob failed");
    }
    const saved = await repo.transitionAssignment(
      { ...claimed, status: "accepted", acceptedAt: NOW },
      {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
    );
    if (saved === undefined) {
      throw new Error("seedAcceptedAssignment: transitionAssignment failed");
    }
  }

  /**
   * worker-1 在自己 Assignment（requester-1 × worker-1）的质保期
   * Dispute 里引用一张照片：走门面真实路径 raise → Worker refuse →
   * raiseDispute，照片字节经门面写进真实存储，photoRefs 只在 Dispute
   * 记录里。
   */
  async function seedWarrantyDisputePhoto(): Promise<{
    ref: string;
    bytes: Uint8Array;
  }> {
    // 先物化 store（与 loader 用同一份单例），再造 Claim 与 Dispute。
    routes!.getServerWarrantyClaimStore();
    await seedAcceptedAssignment("requester-1");
    const assignment = (await state.repo!.listAssignments()).find(
      (a) => a.requesterId === "requester-1" && a.workerId === "worker-1",
    );
    if (assignment === undefined) {
      throw new Error("seedWarrantyDisputePhoto: assignment not seeded");
    }
    const { createWarrantyClaims } = await import("../core/warranty-claim");
    const warranty = createWarrantyClaims({
      clock: new FakeClock(NOW),
      repo: state.repo!,
      store: routes!.getServerWarrantyClaimStore(),
      photos: routes!.getServerPhotoStore(),
    });
    const claim = await warranty.raise("requester-1", assignment.id, {
      text: "Tap leaking again",
      lang: "en",
    });
    await warranty.refuse("worker-1", claim.id);
    const dispute = await warranty.raiseDispute("requester-1", claim.id, {
      statement: { text: "Worker refused to fix it.", lang: "en" },
      photos: [PNG_BYTES],
    });
    const ref = dispute.photoRefs[0];
    if (ref === undefined) {
      throw new Error("seedWarrantyDisputePhoto: dispute has no photo");
    }
    return { ref, bytes: PNG_BYTES };
  }

  /**
   * 组织单的质保期 Dispute 照片：以 orgId 名义 raise（命令层把 Member
   * 解析成 requesterId 后传给门面的就是它，#1334）→ Worker refuse →
   * raiseDispute。照片由门面上传，ref 只在 Dispute 记录里。
   */
  async function seedOrgWarrantyDisputePhoto(orgId: string): Promise<string> {
    routes!.getServerWarrantyClaimStore();
    await seedAcceptedAssignment(orgId);
    const assignment = (await state.repo!.listAssignments()).find(
      (a) => a.requesterId === orgId,
    );
    if (assignment === undefined) {
      throw new Error("seedOrgWarrantyDisputePhoto: assignment not seeded");
    }
    const { createWarrantyClaims } = await import("../core/warranty-claim");
    const warranty = createWarrantyClaims({
      clock: new FakeClock(NOW),
      repo: state.repo!,
      store: routes!.getServerWarrantyClaimStore(),
      photos: routes!.getServerPhotoStore(),
    });
    const claim = await warranty.raise(orgId, assignment.id, {
      text: "Tap leaking again",
      lang: "en",
    });
    await warranty.refuse("worker-1", claim.id);
    const dispute = await warranty.raiseDispute(orgId, claim.id, {
      statement: { text: "Worker refused to fix it.", lang: "en" },
      photos: [PNG_BYTES],
    });
    const ref = dispute.photoRefs[0];
    if (ref === undefined) {
      throw new Error("seedOrgWarrantyDisputePhoto: dispute has no photo");
    }
    return ref;
  }

  it.each(WARRANTY_VIEWERS)(
    "$viewerLabel 读质保期 Dispute 说明照片：200、原字节和 contentType（#1979）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { ref, bytes } = await seedWarrantyDisputePhoto();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      const response = await routes.loader(loadPhoto(ref, cookie));

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/png");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    },
  );

  it.each(WARRANTY_VIEWERS)(
    "$viewerLabel 用 .data 请求读质保期 Dispute 说明照片：同样 200（门禁不能只挡页面）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { ref } = await seedWarrantyDisputePhoto();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      const response = await routes.loader(loadPhoto(ref, cookie, ".data"));

      expect(response.status).toBe(200);
    },
  );

  it.each(WARRANTY_NON_PARTIES)(
    "$viewerLabel 用已知质保期 Dispute 照片 ref：404，与「不存在」不可区分；存储的 get 没被调用",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { ref } = await seedWarrantyDisputePhoto();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);
      const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

      expect(await catchStatus(routes, ref, cookie)).toBe(404);
      // 与「不存在」不可区分：对同一用户，已知 ref 与随机 ref 都是 404。
      expect(await catchStatus(routes, randomUUID(), cookie)).toBe(404);
      expect(getSpy).not.toHaveBeenCalled();
    },
  );

  it.each(WARRANTY_NON_PARTIES)(
    "$viewerLabel 用 .data 请求已知质保期 Dispute 照片 ref：同样 404（与「不存在」不可区分）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { ref } = await seedWarrantyDisputePhoto();
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      expect(await catchStatus(routes, ref, cookie, ".data")).toBe(404);
    },
  );

  it.each([
    { viewerLabel: "普通 Member", userId: "org-m1" },
    { viewerLabel: "管理员", userId: "org-admin" },
  ])(
    "$viewerLabel 读组织单的质保期 Dispute 说明照片：200（#1979）",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const orgId = await seedOrganization();
      const ref = await seedOrgWarrantyDisputePhoto(orgId);
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      expect((await routes.loader(loadPhoto(ref, cookie))).status).toBe(200);
      expect(
        (await routes.loader(loadPhoto(ref, cookie, ".data"))).status,
      ).toBe(200);
    },
  );

  it("非成员读组织单的质保期 Dispute 说明照片：404 且存储的 get 没被调用（含别的 Worker）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const orgId = await seedOrganization();
    const ref = await seedOrgWarrantyDisputePhoto(orgId);
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    for (const userId of ["org-x", "worker-2"]) {
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);
      expect(await catchStatus(routes, ref, cookie)).toBe(404);
      expect(await catchStatus(routes, ref, cookie, ".data")).toBe(404);
    }
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("Member 被移出后读组织单的质保期 Dispute 说明照片：404 且存储的 get 没被调用（成员关系实时查，ADR 0007）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const orgId = await seedOrganization();
    const ref = await seedOrgWarrantyDisputePhoto(orgId);
    await state.repo!.removeOrganizationMember(orgId, "org-m1");
    const cookie = await routes.commitLogin(new Request("http://x/"), "org-m1");
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    expect(await catchStatus(routes, ref, cookie)).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("未登录用已知质保期 Dispute 照片 ref：302 到 /login", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { ref } = await seedWarrantyDisputePhoto();

    let caught: unknown;
    try {
      await routes.loader(loadPhoto(ref));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    expect((caught as Response).headers.get("Location")).toMatch(/^\/login/);
  });

  it.each(WARRANTY_VIEWERS)(
    "$viewerLabel：质保期 Dispute 记录命中但它指向的 Assignment 不存在：404，存储的 get 没被调用",
    async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const ref = await routes
        .getServerPhotoStore()
        .put(new Uint8Array([31, 32]), "image/png");
      // 内存 store 没有外键：store 层直插一条 assignmentId 不存在的
      // Dispute（门面拿不到这样的 Claim——claim.assignmentId 来自真实
      // Assignment，写法同 Acceptance Dispute 的同款用例）。
      const store = routes.getServerWarrantyClaimStore();
      const claim = await store.insert({
        assignmentId: "assignment-missing",
        jobId: "job-missing",
        requesterId: "requester-1",
        workerId: "worker-1",
        description: { text: "Leaking again", lang: "en" },
        status: "refused",
        raisedAt: NOW,
      });
      await store.insertDispute({
        claimId: claim.id,
        assignmentId: "assignment-missing",
        jobId: "job-missing",
        raisedBy: "requester-1",
        raisedAt: NOW,
        statement: { text: "Worker refused to fix it.", lang: "en" },
        photoRefs: [ref],
      });
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);
      const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

      expect(await catchStatus(routes, ref, cookie)).toBe(404);
      expect(getSpy).not.toHaveBeenCalled();
    },
  );

  it("每次请求的查库次数固定：会话 1 次 + 按 ref 反查 Assignment 1 次（#3543）+ 验收 Dispute、质保期 Dispute 按 ref 各查 1 次，Dispute 命中再查 1 次 Assignment；组织单成员判断再加 1 次（#1979）；不放行再查返修照片（#2924）与 Job 照片（#2266）各 1 次", async () => {
    stubS3Env();
    // 造数前换上计数代理：loader 经 mock 的 getServerRepository 拿到的
    // 就是它（state.repo 已是 proxy，包着同一个实例）。
    const counting = countingProxy(state.repo!);
    state.repo = counting.proxy;
    // 两个 Dispute store 在 PG 下各是一次真查库，也要数进来：先建好
    // 实例、换成计数代理，mock 的 getServerDisputes /
    // getServerWarrantyClaimStore 经 ??= 拿到的就是代理。
    const disputeCounting = countingProxy(
      new InMemoryDisputeStore(counting.proxy),
    );
    state.disputeStore = disputeCounting.proxy;
    const warrantyCounting = countingProxy(
      new InMemoryWarrantyClaimStore(counting.proxy),
    );
    state.warrantyClaimStore = warrantyCounting.proxy;
    routes = await loadRoutes();
    const { ref } = await seedWarrantyDisputePhoto();
    const orgId = await seedOrganization();
    const orgRef = await seedOrgWarrantyDisputePhoto(orgId);

    // 登录也查库：先备好会话，再清零，只数被测请求。
    const cookies = {
      "requester-1": await routes.commitLogin(
        new Request("http://x/"),
        "requester-1",
      ),
      "worker-1": await routes.commitLogin(
        new Request("http://x/"),
        "worker-1",
      ),
      "worker-2": await routes.commitLogin(
        new Request("http://x/"),
        "worker-2",
      ),
      "operator-general": await routes.commitLogin(
        new Request("http://x/"),
        "operator-general",
      ),
      "org-m1": await routes.commitLogin(new Request("http://x/"), "org-m1"),
      "org-x": await routes.commitLogin(new Request("http://x/"), "org-x"),
    };

    // 个人单：任何查看者都是 getUser + findAssignmentByPhotoRef +
    // getAssignment 各 1 次——canViewAssignmentNow 同步放行（当事人 /
    // Operator），或者 requesterId 是用户 id、不查成员关系（非当事人）。
    // 组织单：Member 与非成员都多一次 getOrganizationMember（实时查，
    // ADR 0007，不缓存）。
    const views = [
      {
        label: "本单 Worker 读个人单",
        ref,
        cookie: cookies["worker-1"],
        status: 200,
        disputeCalls: { findByPhotoRef: 1 },
        warrantyCalls: { findDisputeByPhotoRef: 1 },
        calls: { getUser: 1, findAssignmentByPhotoRef: 1, getAssignment: 1 },
      },
      {
        label: "本单 Requester 读个人单",
        ref,
        cookie: cookies["requester-1"],
        status: 200,
        disputeCalls: { findByPhotoRef: 1 },
        warrantyCalls: { findDisputeByPhotoRef: 1 },
        calls: { getUser: 1, findAssignmentByPhotoRef: 1, getAssignment: 1 },
      },
      {
        label: "Operator 读个人单",
        ref,
        cookie: cookies["operator-general"],
        status: 200,
        disputeCalls: { findByPhotoRef: 1 },
        warrantyCalls: { findDisputeByPhotoRef: 1 },
        calls: { getUser: 1, findAssignmentByPhotoRef: 1, getAssignment: 1 },
      },
      {
        label: "别的 Worker 读个人单",
        ref,
        cookie: cookies["worker-2"],
        status: 404,
        disputeCalls: { findByPhotoRef: 1 },
        // 不放行的路径落到返修照片分支与 Job 照片分支，各按 ref 查 1 次。
        warrantyCalls: {
          findDisputeByPhotoRef: 1,
          findClaimByRepairPhotoRef: 1,
        },
        calls: {
          getUser: 1,
          findAssignmentByPhotoRef: 1,
          getAssignment: 1,
          findJobIdByPhotoRef: 1,
        },
      },
      {
        label: "Member 读组织单",
        ref: orgRef,
        cookie: cookies["org-m1"],
        status: 200,
        disputeCalls: { findByPhotoRef: 1 },
        warrantyCalls: { findDisputeByPhotoRef: 1 },
        calls: {
          getUser: 1,
          findAssignmentByPhotoRef: 1,
          getAssignment: 1,
          getOrganizationMember: 1,
        },
      },
      {
        label: "非成员读组织单",
        ref: orgRef,
        cookie: cookies["org-x"],
        status: 404,
        disputeCalls: { findByPhotoRef: 1 },
        warrantyCalls: {
          findDisputeByPhotoRef: 1,
          findClaimByRepairPhotoRef: 1,
        },
        calls: {
          getUser: 1,
          findAssignmentByPhotoRef: 1,
          getAssignment: 1,
          getOrganizationMember: 1,
          findJobIdByPhotoRef: 1,
        },
      },
    ];
    for (const view of views) {
      counting.reset();
      disputeCounting.reset();
      warrantyCounting.reset();
      const status =
        view.status === 200
          ? (await routes.loader(loadPhoto(view.ref, view.cookie))).status
          : await catchStatus(routes, view.ref, view.cookie);
      expect(status).toBe(view.status);
      expect(counting.calls).toEqual(view.calls);
      expect(disputeCounting.calls).toEqual(view.disputeCalls);
      expect(warrantyCounting.calls).toEqual(view.warrantyCalls);
    }
  });

  // 返修照片（#2802，#2924，UAT R4 G4）：Worker 提交返修时附的凭证
  // 照片（warranty_claims.repairPhotoRefs）。可见范围与质保期 Dispute
  // 说明照片相同：本单 Requester（组织单含现任 Member）、本单 Worker、
  // Operator 放行；ref 只在 claim.repairPhotoRefs 里，不在任何
  // Assignment / Dispute 的引用列里，别的 Worker / Requester 与
  // 「不存在」同一个 404。
  describe("/photos/:ref loader：返修照片", () => {
    /**
     * worker-1 在自己 Assignment 的 Warranty Claim 上提交返修凭证：
     * 走门面真实路径 raise → accept → submitRepair，照片字节经门面
     * 写进真实存储，ref 只在 claim.repairPhotoRefs 里。
     */
    async function seedRepairPhoto(
      requesterId: string,
    ): Promise<{ ref: string; bytes: Uint8Array }> {
      routes!.getServerWarrantyClaimStore();
      await seedAcceptedAssignment(requesterId);
      const assignment = (await state.repo!.listAssignments()).find(
        (a) => a.requesterId === requesterId && a.workerId === "worker-1",
      );
      if (assignment === undefined) {
        throw new Error("seedRepairPhoto: assignment not seeded");
      }
      const { createWarrantyClaims } = await import("../core/warranty-claim");
      const warranty = createWarrantyClaims({
        clock: new FakeClock(NOW),
        repo: state.repo!,
        store: routes!.getServerWarrantyClaimStore(),
        photos: routes!.getServerPhotoStore(),
      });
      const claim = await warranty.raise(requesterId, assignment.id, {
        text: "Tap leaking again",
        lang: "en",
      });
      await warranty.accept("worker-1", claim.id);
      const repaired = await warranty.submitRepair("worker-1", claim.id, {
        photos: [PNG_BYTES],
      });
      const ref = repaired.repairPhotoRefs[0];
      if (ref === undefined) {
        throw new Error("seedRepairPhoto: repair has no photo");
      }
      return { ref, bytes: PNG_BYTES };
    }

    /**
     * 捕获 loader 抛出的 data(null, …) 整对象：404 要和「不存在」逐
     * 字段相同（状态码、正文），只比状态码锁不住其余字段。
     */
    async function catchData(
      ref: string,
      cookie?: string,
      urlSuffix = "",
    ): Promise<unknown> {
      try {
        return await routes!.loader(loadPhoto(ref, cookie, urlSuffix));
      } catch (error) {
        return error;
      }
    }

    it.each(WARRANTY_VIEWERS)(
      "$viewerLabel 读返修照片：200、原字节和 contentType（#2924）",
      async ({ userId }) => {
        stubS3Env();
        routes = await loadRoutes();
        const { ref, bytes } = await seedRepairPhoto("requester-1");
        const cookie = await routes.commitLogin(
          new Request("http://x/"),
          userId,
        );

        const response = await routes.loader(loadPhoto(ref, cookie));

        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toBe("image/png");
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
      },
    );

    it.each(WARRANTY_VIEWERS)(
      "$viewerLabel 用 .data 请求读返修照片：同样 200（门禁不能只挡页面）",
      async ({ userId }) => {
        stubS3Env();
        routes = await loadRoutes();
        const { ref } = await seedRepairPhoto("requester-1");
        const cookie = await routes.commitLogin(
          new Request("http://x/"),
          userId,
        );

        const response = await routes.loader(loadPhoto(ref, cookie, ".data"));

        expect(response.status).toBe(200);
      },
    );

    it.each(WARRANTY_NON_PARTIES)(
      "$viewerLabel 用已知返修照片 ref：404 且与「不存在」的响应完全相同；存储的 get 没被调用",
      async ({ userId }) => {
        stubS3Env();
        routes = await loadRoutes();
        const { ref } = await seedRepairPhoto("requester-1");
        const cookie = await routes.commitLogin(
          new Request("http://x/"),
          userId,
        );
        const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

        const known = await catchData(ref, cookie);
        const missing = await catchData(randomUUID(), cookie);

        expect((known as { init?: { status?: number } }).init?.status).toBe(
          404,
        );
        // 同状态码、同正文：已知 ref 与随机 ref 抛出的对象逐字段相同。
        expect(known).toEqual(missing);
        expect(getSpy).not.toHaveBeenCalled();
      },
    );

    it.each(WARRANTY_NON_PARTIES)(
      "$viewerLabel 用 .data 请求已知返修照片 ref：同样 404（与「不存在」不可区分）",
      async ({ userId }) => {
        stubS3Env();
        routes = await loadRoutes();
        const { ref } = await seedRepairPhoto("requester-1");
        const cookie = await routes.commitLogin(
          new Request("http://x/"),
          userId,
        );

        expect(await catchStatus(routes, ref, cookie, ".data")).toBe(404);
      },
    );

    it.each([
      { viewerLabel: "普通 Member", userId: "org-m1" },
      { viewerLabel: "管理员", userId: "org-admin" },
    ])("$viewerLabel 读组织单的返修照片：200（#2924）", async ({ userId }) => {
      stubS3Env();
      routes = await loadRoutes();
      const orgId = await seedOrganization();
      const { ref, bytes } = await seedRepairPhoto(orgId);
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      const response = await routes.loader(loadPhoto(ref, cookie));

      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
      expect(
        (await routes.loader(loadPhoto(ref, cookie, ".data"))).status,
      ).toBe(200);
    });

    it("非成员读组织单的返修照片：404 且存储的 get 没被调用（含别的 Worker）", async () => {
      stubS3Env();
      routes = await loadRoutes();
      const orgId = await seedOrganization();
      const { ref } = await seedRepairPhoto(orgId);
      const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

      for (const userId of ["org-x", "worker-2"]) {
        const cookie = await routes.commitLogin(
          new Request("http://x/"),
          userId,
        );
        expect(await catchStatus(routes, ref, cookie)).toBe(404);
        expect(await catchStatus(routes, ref, cookie, ".data")).toBe(404);
      }
      expect(getSpy).not.toHaveBeenCalled();
    });

    it("Member 被移出后读组织单的返修照片：404 且存储的 get 没被调用（成员关系实时查，ADR 0007）", async () => {
      stubS3Env();
      routes = await loadRoutes();
      const orgId = await seedOrganization();
      const { ref } = await seedRepairPhoto(orgId);
      await state.repo!.removeOrganizationMember(orgId, "org-m1");
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        "org-m1",
      );
      const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

      expect(await catchStatus(routes, ref, cookie)).toBe(404);
      expect(getSpy).not.toHaveBeenCalled();
    });

    it("未登录用已知返修照片 ref：302 到 /login", async () => {
      stubS3Env();
      routes = await loadRoutes();
      const { ref } = await seedRepairPhoto("requester-1");

      let caught: unknown;
      try {
        await routes.loader(loadPhoto(ref));
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Response);
      expect((caught as Response).status).toBe(302);
      expect((caught as Response).headers.get("Location")).toMatch(/^\/login/);
    });

    it("返修照片命中时查库次数固定：会话 1 次 + 按 ref 反查 Assignment 1 次（#3543）+ 两个 Dispute、返修 Claim 按 ref 各查 1 次；不再查 Assignment（claim 自带当事人）", async () => {
      stubS3Env();
      const counting = countingProxy(state.repo!);
      state.repo = counting.proxy;
      const disputeCounting = countingProxy(
        new InMemoryDisputeStore(counting.proxy),
      );
      state.disputeStore = disputeCounting.proxy;
      const warrantyCounting = countingProxy(
        new InMemoryWarrantyClaimStore(counting.proxy),
      );
      state.warrantyClaimStore = warrantyCounting.proxy;
      routes = await loadRoutes();
      const { ref } = await seedRepairPhoto("requester-1");
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        "requester-1",
      );

      counting.reset();
      disputeCounting.reset();
      warrantyCounting.reset();
      expect((await routes.loader(loadPhoto(ref, cookie))).status).toBe(200);
      expect(counting.calls).toEqual({
        getUser: 1,
        findAssignmentByPhotoRef: 1,
      });
      expect(disputeCounting.calls).toEqual({ findByPhotoRef: 1 });
      expect(warrantyCounting.calls).toEqual({
        findDisputeByPhotoRef: 1,
        findClaimByRepairPhotoRef: 1,
      });
    });
  });
});

describe("/photos/:ref loader：Job 发布照片（#2266）", () => {
  /** 放行：本单 Requester、组织单的 Member、Operator 两档。 */
  const JOB_PHOTO_VIEWERS = [
    { viewerLabel: "本单 Requester", userId: "requester-1", org: false },
    { viewerLabel: "组织单的普通 Member", userId: "org-m1", org: true },
    { viewerLabel: "组织单的管理员", userId: "org-admin", org: true },
    { viewerLabel: "Operator general", userId: "operator-general", org: false },
    { viewerLabel: "Operator finance", userId: "operator-finance", org: false },
  ] as const;

  /**
   * 拒绝：别的 Requester、非成员、任意 Worker（含「本单」没有 Worker
   * 的情况）。seedJobPhoto 建的 Job 没有 category 和地址，Worker 按
   * isJobVisibleToWorker 天然看不到；带 Category 的 open Job 对
   * Worker 的放行规则在下面 Worker 专属的 describe 里测（#2267）。
   */
  const JOB_PHOTO_NON_VIEWERS = [
    { viewerLabel: "别的 Requester", userId: "requester-2", org: false },
    { viewerLabel: "组织单的非成员", userId: "org-x", org: true },
    { viewerLabel: "Worker（worker-1）", userId: "worker-1", org: false },
    { viewerLabel: "Worker（worker-2）", userId: "worker-2", org: false },
    { viewerLabel: "Worker 读组织单", userId: "worker-1", org: true },
  ] as const;

  /**
   * 一张只被 Job 引用的照片：照片写进真实存储，Job 直接 saveJob +
   * saveJobPhotoRefs，不 claim、不建 Dispute / Credential——ref 不在任何
   * Assignment、Dispute、Credential 里，放行只能来自 Job 照片分支。
   * 第二张照片保证按 ref 命中的不是「第一张」。
   */
  async function seedJobPhoto(
    requesterId: string,
  ): Promise<{ ref: string; bytes: Uint8Array }> {
    const store = routes!.getServerPhotoStore();
    const other = await store.put(new Uint8Array([1, 2, 3]), "image/png");
    const ref = await store.put(PNG_BYTES, "image/png");
    const job = await state.repo!.saveJob({
      requesterId,
      title: "Fridge move",
      description: { text: "Move the fridge downstairs", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: NOW,
    });
    await state.repo!.saveJobPhotoRefs(job.id, [other, ref]);
    return { ref, bytes: PNG_BYTES };
  }

  async function seedFor(
    org: boolean,
  ): Promise<{ ref: string; bytes: Uint8Array }> {
    if (!org) {
      return seedJobPhoto("requester-1");
    }
    return seedJobPhoto(await seedOrganization());
  }

  it.each(JOB_PHOTO_VIEWERS)(
    "$viewerLabel 读 Job 照片：200、原字节和 contentType；.data 请求同样 200",
    async ({ userId, org }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { ref, bytes } = await seedFor(org);
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      const response = await routes.loader(loadPhoto(ref, cookie));

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/png");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
      expect(
        (await routes.loader(loadPhoto(ref, cookie, ".data"))).status,
      ).toBe(200);
    },
  );

  it.each(JOB_PHOTO_NON_VIEWERS)(
    "$viewerLabel 用已知 Job 照片 ref：404（页面与 .data 请求），与「不存在」不可区分；存储的 get 没被调用",
    async ({ userId, org }) => {
      stubS3Env();
      routes = await loadRoutes();
      const { ref } = await seedFor(org);
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);
      const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");
      // 非 Operator 被 Job 照片分支拒绝后不得去查证件照（#2336 代理验收补充）
      const credentialSpy = vi.spyOn(
        state.repo!,
        "findWorkerCredentialByPhotoRef",
      );

      expect(await catchStatus(routes, ref, cookie)).toBe(404);
      expect(await catchStatus(routes, ref, cookie, ".data")).toBe(404);
      expect(await catchStatus(routes, randomUUID(), cookie)).toBe(404);
      expect(getSpy).not.toHaveBeenCalled();
      expect(credentialSpy).not.toHaveBeenCalled();
    },
  );

  it("job_photos 命中但 Job 已查不到：本单 Requester 也 404，存储的 get 没被调用（#2336 代理验收补充）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { ref } = await seedFor(false);
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "requester-1",
    );
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");
    const jobSpy = vi.spyOn(state.repo!, "getJob").mockResolvedValue(undefined);

    expect(await catchStatus(routes, ref, cookie)).toBe(404);
    expect(jobSpy).toHaveBeenCalled();
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("Member 被移出后读组织单的 Job 照片：404 且存储的 get 没被调用（成员关系实时查，ADR 0007）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const orgId = await seedOrganization();
    const { ref } = await seedJobPhoto(orgId);
    const cookie = await routes.commitLogin(new Request("http://x/"), "org-m1");
    expect((await routes.loader(loadPhoto(ref, cookie))).status).toBe(200);

    await state.repo!.removeOrganizationMember(orgId, "org-m1");
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    expect(await catchStatus(routes, ref, cookie)).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("未登录用已知 Job 照片 ref：302 到 /login", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const { ref } = await seedJobPhoto("requester-1");

    let caught: unknown;
    try {
      await routes.loader(loadPhoto(ref));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    expect((caught as Response).headers.get("Location")).toMatch(/^\/login/);
  });

  it("Job 照片命中时查库次数固定：会话 + 按 ref 反查 Assignment 1 次（#3543）+ 两个 Dispute、返修照片按 ref 各 1 次 + 按 ref 查 Job 照片 1 次 + getJob 1 次；组织单 Member 再加 1 次成员判断", async () => {
    stubS3Env();
    const counting = countingProxy(state.repo!);
    state.repo = counting.proxy;
    const disputeCounting = countingProxy(
      new InMemoryDisputeStore(counting.proxy),
    );
    state.disputeStore = disputeCounting.proxy;
    const warrantyCounting = countingProxy(
      new InMemoryWarrantyClaimStore(counting.proxy),
    );
    state.warrantyClaimStore = warrantyCounting.proxy;
    routes = await loadRoutes();
    const { ref } = await seedJobPhoto("requester-1");
    const orgId = await seedOrganization();
    const { ref: orgRef } = await seedJobPhoto(orgId);
    const cookies = {
      "requester-1": await routes.commitLogin(
        new Request("http://x/"),
        "requester-1",
      ),
      "org-m1": await routes.commitLogin(new Request("http://x/"), "org-m1"),
    };

    const base = {
      getUser: 1,
      findAssignmentByPhotoRef: 1,
      findJobIdByPhotoRef: 1,
      getJob: 1,
    };
    const views = [
      { ref, cookie: cookies["requester-1"], calls: base },
      {
        ref: orgRef,
        cookie: cookies["org-m1"],
        calls: { ...base, getOrganizationMember: 1 },
      },
    ];
    for (const view of views) {
      counting.reset();
      disputeCounting.reset();
      warrantyCounting.reset();
      expect(
        (await routes.loader(loadPhoto(view.ref, view.cookie))).status,
      ).toBe(200);
      expect(counting.calls).toEqual(view.calls);
      expect(disputeCounting.calls).toEqual({ findByPhotoRef: 1 });
      expect(warrantyCounting.calls).toEqual({
        findDisputeByPhotoRef: 1,
        findClaimByRepairPhotoRef: 1,
      });
    }
  });
});

describe("/photos/:ref loader：Job 照片 × Worker 放行（#2267）", () => {
  /**
   * 带 Category 快照与地址的 Job 照片 seed（#2267）：seedJobPhoto 建的
   * Job 没有 category 和地址，Worker 按 isJobVisibleToWorker 天然看不
   * 到。这里建「在 Service Area 内（moving 类、Mt Wellington / Auckland，
   * 与 saveWorkerProfileFixture 的 Ōtāhuhu 50km 匹配）、不要求
   * Credential」的 open Job；overrides 覆盖出缺 Credential 的变体。
   */
  async function seedVisibleJobPhoto(
    requesterId: string,
    overrides: { requiredCredentials?: string[] } = {},
  ): Promise<{ ref: string; bytes: Uint8Array; jobId: string }> {
    const store = routes!.getServerPhotoStore();
    const other = await store.put(new Uint8Array([1, 2, 3]), "image/png");
    const ref = await store.put(PNG_BYTES, "image/png");
    const job = await state.repo!.saveJob({
      requesterId,
      title: "Fridge move",
      description: { text: "Move the fridge downstairs", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: NOW,
      category: snapshotOf(PRESET_CATEGORIES[1]),
      addressSuburb: "Mt Wellington",
      addressCity: "Auckland",
      ...(overrides.requiredCredentials === undefined
        ? {}
        : { requiredCredentials: overrides.requiredCredentials }),
    });
    await state.repo!.saveJobPhotoRefs(job.id, [other, ref]);
    return { ref, bytes: PNG_BYTES, jobId: job.id };
  }

  it("开放阶段可见的 Worker 读 open Job 的照片：200、原字节和 contentType", async () => {
    stubS3Env();
    routes = await loadRoutes();
    await saveWorkerProfileFixture(state.repo!, "worker-1");
    const { ref, bytes } = await seedVisibleJobPhoto("requester-1");
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );

    const response = await routes.loader(loadPhoto(ref, cookie));

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("缺 Credential 的 Worker：404，存储的 get 没被调用", async () => {
    stubS3Env();
    routes = await loadRoutes();
    await saveWorkerProfileFixture(state.repo!, "worker-1");
    const { ref } = await seedVisibleJobPhoto("requester-1", {
      requiredCredentials: ["plumber"],
    });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    expect(await catchStatus(routes, ref, cookie)).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("出 Service Area 的 Worker（常驻 Christchurch）：404，存储的 get 没被调用", async () => {
    stubS3Env();
    routes = await loadRoutes();
    await saveWorkerProfileFixture(state.repo!, "worker-1", {
      suburb: "Riccarton",
      city: "Christchurch",
    });
    const { ref } = await seedVisibleJobPhoto("requester-1");
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    expect(await catchStatus(routes, ref, cookie)).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("被 Requester Block 的 Worker：404，存储的 get 没被调用", async () => {
    stubS3Env();
    routes = await loadRoutes();
    await saveWorkerProfileFixture(state.repo!, "worker-1");
    const { ref } = await seedVisibleJobPhoto("requester-1");
    await state.repo!.setRequesterMark("requester-1", "worker-1", "block");
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    expect(await catchStatus(routes, ref, cookie)).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("Grab 后：本单 Worker 拿得到，其他 Worker（同为可见口径）拿不到", async () => {
    stubS3Env();
    routes = await loadRoutes();
    await saveWorkerProfileFixture(state.repo!, "worker-1");
    await saveWorkerProfileFixture(state.repo!, "worker-2");
    const { ref, jobId } = await seedVisibleJobPhoto("requester-1");
    const claimed = await state.repo!.claimJob(jobId, "worker-1", NOW);
    if (claimed === undefined) {
      throw new Error("claimJob failed");
    }
    const ownCookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    const otherCookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-2",
    );

    expect((await routes.loader(loadPhoto(ref, ownCookie))).status).toBe(200);
    expect(await catchStatus(routes, ref, otherCookie)).toBe(404);
  });

  it("已放弃的 Assignment 不再算本单（Job 回到 open）：原 Worker 出了 Service Area 就 404", async () => {
    stubS3Env();
    routes = await loadRoutes();
    // 故意把原 Worker 挪出 Service Area：若已放弃的 Assignment 还被当
    // 本单，这格会经 canViewAssignmentNow 放行拿到 200，测试变红。
    await saveWorkerProfileFixture(state.repo!, "worker-1", {
      suburb: "Riccarton",
      city: "Christchurch",
    });
    const { ref, jobId } = await seedVisibleJobPhoto("requester-1");
    const claimed = await state.repo!.claimJob(jobId, "worker-1", NOW);
    if (claimed === undefined) {
      throw new Error("claimJob failed");
    }
    const withdrawn = await state.repo!.transitionAssignment(
      { ...claimed, status: "withdrawn", abandonedAt: NOW },
      {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
    );
    if (withdrawn === undefined) {
      throw new Error("transitionAssignment failed");
    }
    const job = await state.repo!.getJob(jobId);
    if (job === undefined) {
      throw new Error("getJob failed");
    }
    await state.repo!.updateJob({ ...job, status: "open" });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );

    expect(await catchStatus(routes, ref, cookie)).toBe(404);
  });

  it("放弃后别的 Worker 重抢：新本单 Worker 200，放弃的原 Worker 404（本单取第一条未放弃的 Assignment，#3543）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    await saveWorkerProfileFixture(state.repo!, "worker-1");
    await saveWorkerProfileFixture(state.repo!, "worker-2");
    const { ref, jobId } = await seedVisibleJobPhoto("requester-1");
    const first = await state.repo!.claimJob(jobId, "worker-1", NOW);
    if (first === undefined) throw new Error("claimJob failed");
    const withdrawn = await state.repo!.transitionAssignment(
      { ...first, status: "withdrawn", abandonedAt: NOW },
      {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
    );
    if (withdrawn === undefined) throw new Error("transitionAssignment failed");
    const job = await state.repo!.getJob(jobId);
    if (job === undefined) throw new Error("getJob failed");
    await state.repo!.updateJob({ ...job, status: "open" });
    if ((await state.repo!.claimJob(jobId, "worker-2", NOW)) === undefined) {
      throw new Error("re-grab failed");
    }
    const oldCookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    const newCookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-2",
    );

    expect((await routes.loader(loadPhoto(ref, newCookie))).status).toBe(200);
    expect(await catchStatus(routes, ref, oldCookie)).toBe(404);
  });

  it("取消后（cancelled）：原来可见的 Worker 也拿不到", async () => {
    stubS3Env();
    routes = await loadRoutes();
    await saveWorkerProfileFixture(state.repo!, "worker-1");
    const { ref, jobId } = await seedVisibleJobPhoto("requester-1");
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    expect((await routes.loader(loadPhoto(ref, cookie))).status).toBe(200);

    const job = await state.repo!.getJob(jobId);
    if (job === undefined) {
      throw new Error("getJob failed");
    }
    await state.repo!.updateJob({ ...job, status: "cancelled" });
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    expect(await catchStatus(routes, ref, cookie)).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("在别的 Job 上有 Assignment 不等于本单：出了 Service Area 的 Worker 读另一张 open Job 的照片 404（#2347 代理验收补充）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    // 挪出 Service Area：若路由不按 jobId 找本单 Assignment，Job B 上
    // 的 Assignment 会经 canViewAssignmentNow 放行 Job A 的照片
    await saveWorkerProfileFixture(state.repo!, "worker-1", {
      suburb: "Riccarton",
      city: "Christchurch",
    });
    const jobA = await seedVisibleJobPhoto("requester-1");
    const jobB = await seedVisibleJobPhoto("requester-1");
    const claimed = await state.repo!.claimJob(jobB.jobId, "worker-1", NOW);
    if (claimed === undefined) {
      throw new Error("claimJob failed");
    }
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    expect(await catchStatus(routes, jobA.ref, cookie)).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
    // 对照：自己那张 Job B 照常 200
    expect((await routes.loader(loadPhoto(jobB.ref, cookie))).status).toBe(200);
  });

  it("Grab 后 Job 过期（Assignment 没放弃）：本单 Worker 也拿不到（#2347 代理验收补充）", async () => {
    stubS3Env();
    routes = await loadRoutes();
    await saveWorkerProfileFixture(state.repo!, "worker-1");
    const { ref, jobId } = await seedVisibleJobPhoto("requester-1");
    const claimed = await state.repo!.claimJob(jobId, "worker-1", NOW);
    if (claimed === undefined) {
      throw new Error("claimJob failed");
    }
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    expect((await routes.loader(loadPhoto(ref, cookie))).status).toBe(200);

    const job = await state.repo!.getJob(jobId);
    if (job === undefined) {
      throw new Error("getJob failed");
    }
    await state.repo!.updateJob({ ...job, status: "expired" });
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    expect(await catchStatus(routes, ref, cookie)).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("Worker 读 open Job 照片的查库次数固定：会话 + 按 ref 反查 Assignment 1 次（#3543）+ 两个 Dispute、返修照片按 ref 各 1 次 + 按 ref 查照片 1 次 + getJob 1 次 + 本单 Assignment 按 Job 懒查 1 次 + 资料 / 标记 / 阶段各 1 次；listOpenJobs 0 次", async () => {
    stubS3Env();
    const counting = countingProxy(state.repo!);
    state.repo = counting.proxy;
    const disputeCounting = countingProxy(
      new InMemoryDisputeStore(counting.proxy),
    );
    state.disputeStore = disputeCounting.proxy;
    const warrantyCounting = countingProxy(
      new InMemoryWarrantyClaimStore(counting.proxy),
    );
    state.warrantyClaimStore = warrantyCounting.proxy;
    routes = await loadRoutes();
    await saveWorkerProfileFixture(state.repo!, "worker-1");
    const { ref } = await seedVisibleJobPhoto("requester-1");
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );

    counting.reset();
    disputeCounting.reset();
    warrantyCounting.reset();
    expect((await routes.loader(loadPhoto(ref, cookie))).status).toBe(200);
    // toEqual 锁死键集合：出现 listOpenJobs（visibleOpenJobsForWorker
    // 的全表入口）、listAssignments（#3543 去掉的整表读取）或任何多余
    // 的库查都会变红。
    expect(counting.calls).toEqual({
      getUser: 1,
      findAssignmentByPhotoRef: 1,
      findJobIdByPhotoRef: 1,
      getJob: 1,
      listAssignmentsForJobs: 1,
      getWorkerProfile: 1,
      getRequesterMark: 1,
      getJobOpenPhase: 1,
    });
    expect(disputeCounting.calls).toEqual({ findByPhotoRef: 1 });
    expect(warrantyCounting.calls).toEqual({
      findDisputeByPhotoRef: 1,
      findClaimByRepairPhotoRef: 1,
    });
  });

  // #3543：加 100 条别的 Job / 别的工人的 Assignment，三条放行路径的
  // 查库调用表一条不多——引用按 ref 反查只回一行，本单 Assignment
  //（Job 照片分支）/ 该 Worker 的 Assignment（自拍分支）走到该分支
  // 才懒查，别人的行不进来；listAssignments（#3543 去掉的整表读取）
  // 全程 0 次。
  it("加 100 条别的 Job / 别的工人的 Assignment，三条放行路径的查库调用表不变；listAssignments 全程 0 次（#3543）", async () => {
    stubS3Env();
    const counting = countingProxy(state.repo!);
    state.repo = counting.proxy;
    const disputeCounting = countingProxy(
      new InMemoryDisputeStore(counting.proxy),
    );
    state.disputeStore = disputeCounting.proxy;
    const warrantyCounting = countingProxy(
      new InMemoryWarrantyClaimStore(counting.proxy),
    );
    state.warrantyClaimStore = warrantyCounting.proxy;
    routes = await loadRoutes();
    await saveWorkerProfileFixture(state.repo!, "worker-1");

    // 路径 1：Assignment 照片——worker-1 读自己 Check-in 引用的照片
    //（命中后同步放行，不走 Dispute / Job 照片分支）。ref 用真字节：
    // 授权过了还要从存储读，没传过的 ref 会 404。
    const checkInRef = await routes
      .getServerPhotoStore()
      .put(PNG_BYTES, "image/png");
    await seedAssignment({ before: checkInRef });
    // 路径 2：Job 照片——Service Area 内的 Worker 读 open Job 的发布
    // 照片（无 Assignment，走抢单列表口径）。
    const { ref: jobPhotoRef } = await seedVisibleJobPhoto("requester-1");
    // 路径 3：自拍——Requester 读当前头像；worker-1 × requester-1 的
    // 在岗单（上面那条 Check-in 单）在自拍窗口内放行。
    const selfieRef = await routes
      .getServerPhotoStore()
      .put(PNG_BYTES, "image/png");
    const identity = routes.getServerIdentityVerificationStore();
    const submittedIdentity = await identity.submit({
      id: "iv-counting",
      workerId: "worker-1",
      documentType: "nz_driver_licence",
      expiresOn: "2030-01-01",
      idPhotoRef: randomUUID(),
      selfieRef,
      submittedAt: NOW,
    });
    if (!submittedIdentity.ok) {
      throw new Error("identity submit failed");
    }
    const reviewedIdentity = await identity.review("iv-counting", {
      verified: true,
      reviewerId: "operator-general",
      at: NOW,
      legalNameEnc: LEGAL_NAME_ENC,
      idNumberEnc: ID_NUMBER_ENC,
    });
    if (!reviewedIdentity.ok) {
      throw new Error("identity review failed");
    }

    const cookies = {
      "worker-1": await routes.commitLogin(
        new Request("http://x/"),
        "worker-1",
      ),
      "requester-1": await routes.commitLogin(
        new Request("http://x/"),
        "requester-1",
      ),
    };

    /** 三条路径各跑一次 loader，回各自的查库调用表。 */
    const snapshot = async () => {
      const tables: Array<Record<string, number>> = [];
      for (const [ref, cookie] of [
        [checkInRef, cookies["worker-1"]],
        [jobPhotoRef, cookies["worker-1"]],
        [selfieRef, cookies["requester-1"]],
      ] as const) {
        counting.reset();
        disputeCounting.reset();
        warrantyCounting.reset();
        // 放行路径不该 404：用 catchStatus 包一层，失败时用例名带上 ref
        //（catchStatus 对未抛错的 200 返回 undefined）。
        expect(
          await catchStatus(routes!, ref, cookie),
          `ref ${ref}`,
        ).toBeUndefined();
        // toEqual 已在下面锁死键集合；这里先把议题点名的 listAssignments
        // 写成显式断言：每条路径都是 0 次。
        expect(counting.calls.listAssignments).toBeUndefined();
        tables.push({ ...counting.calls });
      }
      return tables;
    };

    const before = await snapshot();

    // 加 100 条别的 Job / 别的工人的 Assignment（别的工人各抢一条新
    // Job）：任何一条路径的调用表都不得变化。
    for (let n = 0; n < 100; n += 1) {
      const job = await state.repo!.saveJob({
        requesterId: "requester-1",
        title: `别人的 Job ${n}`,
        description: { text: "d", lang: "en" },
        price: 10_000,
        timeWindow: {
          start: new Date("2027-02-08T20:00:00Z"),
          end: new Date("2027-02-08T22:00:00Z"),
        },
        status: "open",
        publishedAt: NOW,
      });
      const claimed = await state.repo!.claimJob(
        job.id,
        `worker-extra-${n}`,
        NOW,
      );
      if (claimed === undefined) {
        throw new Error(`claim ${n} failed`);
      }
    }

    expect(await snapshot()).toEqual(before);
  });
});

describe("/photos/:ref loader × 恶意 ref 用例集", () => {
  let findSpy: ReturnType<typeof vi.spyOn> | undefined;
  let warrantyFindSpy: ReturnType<typeof vi.spyOn> | undefined;
  let claimFindSpy: ReturnType<typeof vi.spyOn> | undefined;
  let jobPhotoFindSpy: ReturnType<typeof vi.spyOn> | undefined;
  let identityFindSpy: ReturnType<typeof vi.spyOn> | undefined;

  /**
   * 当事人已登录、Assignment 已引用照片：挡在 ref 校验和授权之间，
   * 校验一旦放行就会去读存储（spy 兜住）。
   */
  async function setupPartySession() {
    stubS3Env();
    routes = await loadRoutes();
    const ref = await routes
      .getServerPhotoStore()
      .put(new Uint8Array([1, 2]), "image/png");
    await seedAssignment({ before: ref });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");
    // ref 校验必须先于 Dispute 查询（#658 审查）：恶意 ref 不能传到
    // findByPhotoRef。先物化 Dispute store，再 spy。
    routes.getServerDisputes();
    findSpy = vi.spyOn(state.disputeStore!, "findByPhotoRef");
    // 质保期 Dispute 的查询（#1979）同样不能先于 ref 校验。
    routes.getServerWarrantyClaimStore();
    warrantyFindSpy = vi.spyOn(
      state.warrantyClaimStore!,
      "findDisputeByPhotoRef",
    );
    // 返修照片的查询（#2924）同样不能先于 ref 校验。
    claimFindSpy = vi.spyOn(
      state.warrantyClaimStore!,
      "findClaimByRepairPhotoRef",
    );
    // Job 照片的查询（#2266）同样不能先于 ref 校验（#2336 代理验收补充）。
    jobPhotoFindSpy = vi.spyOn(state.repo!, "findJobIdByPhotoRef");
    // 身份核验照片的查询（#2515）同样不能先于 ref 校验。
    routes.getServerIdentityVerificationStore();
    identityFindSpy = vi.spyOn(state.identityStore!, "findByPhotoRef");
    return { cookie, getSpy };
  }

  async function expectRejected(
    cookie: string,
    getSpy: ReturnType<typeof vi.spyOn>,
    value: string,
  ) {
    expect(await catchStatus(routes!, value, cookie)).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
    expect(findSpy).not.toHaveBeenCalled();
    expect(warrantyFindSpy).not.toHaveBeenCalled();
    expect(claimFindSpy).not.toHaveBeenCalled();
    expect(jobPhotoFindSpy).not.toHaveBeenCalled();
    expect(identityFindSpy).not.toHaveBeenCalled();
  }

  it.each(controlChars)("$label：404 且不读存储", async ({ value }) => {
    const { cookie, getSpy } = await setupPartySession();
    await expectRejected(cookie, getSpy, value);
  });

  it.each(slashBackslash)("$label：404 且不读存储", async ({ value }) => {
    const { cookie, getSpy } = await setupPartySession();
    await expectRejected(cookie, getSpy, value);
  });

  it.each(protocolAndAt)("$label：404 且不读存储", async ({ value }) => {
    const { cookie, getSpy } = await setupPartySession();
    await expectRejected(cookie, getSpy, value);
  });

  it.each(nonAsciiLookalikes)("$label：404 且不读存储", async ({ value }) => {
    const { cookie, getSpy } = await setupPartySession();
    await expectRejected(cookie, getSpy, value);
  });

  it.each(emptyAndLong)("$label：404 且不读存储", async ({ value }) => {
    const { cookie, getSpy } = await setupPartySession();
    await expectRejected(cookie, getSpy, value);
  });

  // #658 补齐的类别：全角数字、不可见与双向控制字符、不可见格式字符、
  // 非字符串（loader 拿到的 params.ref 类型只当 unknown 用）。这四类
  // 走 loadPhotoParam：ref 塞进 params 而不是 URL——单独代理字符编不进
  // 合法 URL（encodeURIComponent 抛 URIError），而 loader 真正读的是
  // params.ref。
  it.each(fullWidthDigits)("$label：404 且不读存储", async ({ value }) => {
    const { cookie, getSpy } = await setupPartySession();
    expect(await catchStatusFor(routes!, loadPhotoParam(value, cookie))).toBe(
      404,
    );
    expect(getSpy).not.toHaveBeenCalled();
    expect(findSpy).not.toHaveBeenCalled();
    expect(warrantyFindSpy).not.toHaveBeenCalled();
    expect(claimFindSpy).not.toHaveBeenCalled();
  });

  it.each(invisibleAndBidi)("$label：404 且不读存储", async ({ value }) => {
    const { cookie, getSpy } = await setupPartySession();
    expect(await catchStatusFor(routes!, loadPhotoParam(value, cookie))).toBe(
      404,
    );
    expect(getSpy).not.toHaveBeenCalled();
    expect(findSpy).not.toHaveBeenCalled();
    expect(warrantyFindSpy).not.toHaveBeenCalled();
    expect(claimFindSpy).not.toHaveBeenCalled();
  });

  it.each(invisibleFormatting)("$label：404 且不读存储", async ({ value }) => {
    const { cookie, getSpy } = await setupPartySession();
    expect(await catchStatusFor(routes!, loadPhotoParam(value, cookie))).toBe(
      404,
    );
    expect(getSpy).not.toHaveBeenCalled();
    expect(findSpy).not.toHaveBeenCalled();
    expect(warrantyFindSpy).not.toHaveBeenCalled();
    expect(claimFindSpy).not.toHaveBeenCalled();
  });

  it.each(nonStrings)("$label：404 且不读存储", async ({ value }) => {
    const { cookie, getSpy } = await setupPartySession();
    expect(await catchStatusFor(routes!, loadPhotoParam(value, cookie))).toBe(
      404,
    );
    expect(getSpy).not.toHaveBeenCalled();
    expect(findSpy).not.toHaveBeenCalled();
    expect(warrantyFindSpy).not.toHaveBeenCalled();
    expect(claimFindSpy).not.toHaveBeenCalled();
  });
});

describe("/photos/:ref loader：Content-Type 按字节魔数识别（#1369 拆 1/2）", () => {
  // 响应头的类型以字节魔数为准：没存 contentType 的照片（旧形式写入的
  // 打回照片、#1402 之前存下的历史打回照片）按魔数才认得出；存储里的
  // contentType 可能是伪造的，和魔数对不上就不采信。magic number 的
  // 逐个品牌由 app/core/photo-content-type.test.ts 覆盖，这里过一遍真实
  // 存储（S3PhotoStore 对进程内桩）和响应头。
  async function loadAsParty(bytes: Uint8Array, contentType?: string) {
    stubS3Env();
    routes = await loadRoutes();
    const ref = await routes.getServerPhotoStore().put(bytes, contentType);
    await seedAssignment({ before: ref });
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    const response = await routes.loader(loadPhoto(ref, cookie));
    return { response, ref, cookie };
  }

  function expectHeaders(response: Response, contentType: string) {
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(contentType);
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  }

  it.each([
    { label: "PNG", bytes: PNG_BYTES, expected: "image/png" },
    { label: "JPEG", bytes: JPEG_BYTES, expected: "image/jpeg" },
    { label: "WebP", bytes: WEBP_BYTES, expected: "image/webp" },
    { label: "HEIC", bytes: isobmffBytes("heic"), expected: "image/heic" },
    { label: "HEIF", bytes: isobmffBytes("mif1"), expected: "image/heif" },
  ])(
    "没存 contentType 的 $label 字节：回 $expected + nosniff，原字节不变",
    async ({ bytes, expected }) => {
      const { response } = await loadAsParty(bytes);

      expectHeaders(response, expected);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    },
  );

  // 存储值在白名单内且与魔数相同：原样返回存储值（#1402 起打回上传的
  // 照片带 contentType 写入，读回走这一条；以后接入不嗅探魔数的存储时
  // 打回照片也有正确的类型）。
  it.each([
    { label: "JPEG", bytes: JPEG_BYTES, stored: "image/jpeg" },
    { label: "PNG", bytes: PNG_BYTES, stored: "image/png" },
    { label: "WebP", bytes: WEBP_BYTES, stored: "image/webp" },
    { label: "HEIC", bytes: isobmffBytes("heic"), stored: "image/heic" },
    { label: "HEIF", bytes: isobmffBytes("mif1"), stored: "image/heif" },
  ])(
    "$label 字节存成 $stored（与魔数相同）：原样回 $stored + nosniff，原字节不变（#1402）",
    async ({ bytes, stored }) => {
      const { response, ref } = await loadAsParty(bytes, stored);

      // 真实存储（S3 对象的元数据）读回的确实是写入的 contentType
      const saved = await routes!.getServerPhotoStore().get(ref);
      expect(saved?.contentType).toBe(stored);
      expectHeaders(response, stored);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    },
  );

  it.each([
    { label: "GIF（不在白名单）", bytes: GIF_BYTES },
    { label: "随机字节", bytes: utf8("not an image at all") },
    { label: "空字节", bytes: new Uint8Array(0) },
    { label: "HTML", bytes: HTML_BYTES },
    { label: "SVG", bytes: SVG_BYTES },
  ])(
    "没存 contentType 的 $label 字节：回 application/octet-stream + nosniff",
    async ({ bytes }) => {
      const { response } = await loadAsParty(bytes);

      expectHeaders(response, "application/octet-stream");
    },
  );

  it.each([
    {
      label: "HTML 字节存成 image/png",
      bytes: HTML_BYTES,
      stored: "image/png",
    },
    {
      label: "HTML 字节存成 image/jpeg",
      bytes: HTML_BYTES,
      stored: "image/jpeg",
    },
    {
      label: "HTML 字节存成 image/heic",
      bytes: HTML_BYTES,
      stored: "image/heic",
    },
    { label: "SVG 字节存成 image/png", bytes: SVG_BYTES, stored: "image/png" },
    {
      label: "SVG 字节存成 image/jpeg",
      bytes: SVG_BYTES,
      stored: "image/jpeg",
    },
    { label: "GIF 字节存成 image/png", bytes: GIF_BYTES, stored: "image/png" },
    {
      label: "HTML 字节前面拼了半截 PNG 签名、存成 image/png",
      bytes: concat(PNG_BYTES.subarray(0, 6), HTML_BYTES),
      stored: "image/png",
    },
  ])(
    "$label（存储的 contentType 是伪造的）：回 application/octet-stream + nosniff，原字节不变",
    async ({ bytes, stored }) => {
      const { response } = await loadAsParty(bytes, stored);

      expectHeaders(response, "application/octet-stream");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    },
  );

  it("存储值与魔数不一致：回魔数识别的类型，不采信存储值", async () => {
    const { response } = await loadAsParty(PNG_BYTES, "image/jpeg");

    expectHeaders(response, "image/png");
  });

  it.each([
    {
      label: "HEIC 字节存成 image/heif",
      bytes: isobmffBytes("heic"),
      stored: "image/heif",
    },
    {
      label: "HEIF 字节存成 image/heic",
      bytes: isobmffBytes("mif1"),
      stored: "image/heic",
    },
  ])(
    "$label（heic / heif 同族）：原样回存储的 $stored",
    async ({ bytes, stored }) => {
      const { response } = await loadAsParty(bytes, stored);

      expectHeaders(response, stored);
    },
  );

  it("ref 带伪造扩展名（.png / .html / .svg / .json 等）：404 且不读存储——类型不从 ref 或文件名来", async () => {
    stubS3Env();
    routes = await loadRoutes();
    const ref = await routes.getServerPhotoStore().put(HTML_BYTES, "text/html");
    await seedAssignment({ before: ref });
    // 桩里真有带扩展名的「同名对象」（HTML 字节，Content-Type 也是
    // text/html）也不读：直接往桩 PUT 一个自选 Key 的对象，再读回确认它在。
    const forgedUrl = `${runningStub().endpoint}/${runningStub().bucket}/${ref}.html`;
    const put = await fetch(forgedUrl, {
      method: "PUT",
      // 复制成 ArrayBuffer 背书的视图才是 fetch 收的 BodyInit。
      body: new Uint8Array(HTML_BYTES),
      headers: { "Content-Type": "text/html" },
    });
    expect(put.status).toBe(200);
    const stored = await fetch(forgedUrl);
    expect(stored.status).toBe(200);
    expect(stored.headers.get("Content-Type")).toBe("text/html");
    expect(new Uint8Array(await stored.arrayBuffer())).toEqual(HTML_BYTES);
    const cookie = await routes.commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

    for (const extension of [
      ".png",
      ".jpg",
      ".jpeg",
      ".webp",
      ".heic",
      ".html",
      ".svg",
      ".json",
    ]) {
      expect(await catchStatus(routes, `${ref}${extension}`, cookie)).toBe(404);
    }
    expect(getSpy).not.toHaveBeenCalled();
  });
});

describe("/photos/:ref 路由级响应头（决定 B1，.data 变体也要带）", () => {
  it("headers() 声明 Cache-Control: private, no-store 与 X-Content-Type-Options: nosniff（#319）", async () => {
    const photos = await import("./photos");
    expect(photos.headers()).toEqual({
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    });
  });
});
