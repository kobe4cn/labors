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
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Route } from "./+types/photos";

import type { InMemoryDisputeStore } from "../core/dispute";
import { InMemoryRepository } from "../core/fakes";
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

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  // #658：Dispute 授权分支用的 store，mock 的 getServerDisputes 与测试
  // 共用同一个——测试直接调 store.recordRaise 造带照片的记录（不走
  // 门面：门面版会上传照片、要求 Assignment 已 disputed）。
  disputeStore: undefined as InMemoryDisputeStore | undefined,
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
vi.mock("../core/marketplace.server", async () => {
  const { createDisputes } = await import("../core/dispute");
  const { InMemoryDisputeStore } = await import("../core/dispute");
  const { FakeClock, InMemoryPhotoStore } = await import("../core/fakes");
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
  };
});

// env 设置同 photo-store.server.test.ts：5 个变量都 stub 成非 undefined，
// S3_* 设成 ""（空字符串按「没配」算），PHOTO_DIR 指向临时目录。
let tempDirs: string[] = [];

async function stubDiskEnv(): Promise<string> {
  const photoDir = await mkdtemp(path.join(tmpdir(), "labors-photos-route-"));
  tempDirs.push(photoDir);
  vi.stubEnv("S3_ENDPOINT", "");
  vi.stubEnv("S3_BUCKET", "");
  vi.stubEnv("S3_ACCESS_KEY_ID", "");
  vi.stubEnv("S3_SECRET_ACCESS_KEY", "");
  vi.stubEnv("PHOTO_DIR", photoDir);
  return photoDir;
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
  return {
    loader: photos.loader,
    commitLogin,
    getServerPhotoStore: photoStore.getServerPhotoStore,
    closeServerPhotoStore: photoStore.closeServerPhotoStore,
    getServerDisputes: marketplace.getServerDisputes,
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
    { status: "grabbed", rejections: 0, variations: 0, variationPending: false, disputed: false },
  );
  if (saved === undefined) {
    throw new Error("seedAssignment: transitionAssignment failed");
  }
}

beforeEach(async () => {
  state.repo = new InMemoryRepository();
  // store 与 repo 同轮重置：旧 store 持有旧 repo 的记录数组。
  state.disputeStore = undefined;
  for (const user of TEST_USERS) {
    await state.repo.createUser(user);
  }
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await routes?.closeServerPhotoStore();
  routes = undefined;
  await Promise.all(
    tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
  );
  tempDirs = [];
});

describe("/photos/:ref loader：当事人授权（决定 B1）", () => {
  it("本单 Worker（beforePhotoRef 引用）：200、原字节和 contentType，Cache-Control 私有不缓存", async () => {
    await stubDiskEnv();
    routes = await loadRoutes();
    const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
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
    await stubDiskEnv();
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
    await stubDiskEnv();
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
    await stubDiskEnv();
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
    await stubDiskEnv();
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
  });

  it("Operator（beforePhotoRefs 引用，#407 合并读取）：200", async () => {
    await stubDiskEnv();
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
    await stubDiskEnv();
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
    await stubDiskEnv();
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
    await stubDiskEnv();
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
    await stubDiskEnv();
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
      await stubDiskEnv();
      routes = await loadRoutes();
      const { rejectionRef } = await seedRejectedAndResubmitted();
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        userId,
      );

      const response = await routes.loader(loadPhoto(rejectionRef, cookie));

      expect(response.status).toBe(200);
    },
  );

  it.each(PARTY_VIEWERS)(
    "$viewerLabel 读历史完工照片（rejections[].evidencePhotoRefs，重交已覆盖 evidence）：200",
    async ({ userId }) => {
      await stubDiskEnv();
      routes = await loadRoutes();
      const { historicalRef } = await seedRejectedAndResubmitted();
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        userId,
      );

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
      await stubDiskEnv();
      routes = await loadRoutes();
      const { rejectionRef, historicalRef } = await seedRejectedAndResubmitted();
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        userId,
      );
      const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");

      expect(await catchStatus(routes, rejectionRef, cookie)).toBe(404);
      expect(await catchStatus(routes, historicalRef, cookie)).toBe(404);
      expect(getSpy).not.toHaveBeenCalled();
    },
  );

  it("未知但格式合法的 ref（当事人登录）：404", async () => {
    await stubDiskEnv();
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
    await stubDiskEnv();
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

  it("没传 contentType 的照片回落到 application/octet-stream", async () => {
    await stubDiskEnv();
    routes = await loadRoutes();
    const ref = await routes
      .getServerPhotoStore()
      .put(new Uint8Array([5, 6]));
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
    await stubDiskEnv();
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
    await stubDiskEnv();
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
    await stubDiskEnv();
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
  /**
   * 造一个 Organization：org-admin 是管理员（建组织的人），org-m1 是
   * 普通成员，org-x 是不属于这个组织的 Requester（测试账号的写法同
   * app/routes/assignments.$assignmentId.chat.test.ts 的
   * seedOrgGrabbedAssignment）。返回 orgId 给 seedAssignment 当
   * requesterId。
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

  it.each([
    { viewerLabel: "普通 Member", userId: "org-m1" },
    { viewerLabel: "管理员", userId: "org-admin" },
  ])("$viewerLabel 读开工前照片：200", async ({ userId }) => {
    await stubDiskEnv();
    routes = await loadRoutes();
    const orgId = await seedOrganization();
    const { beforeRef } = await seedOrgAssignment(orgId);
    const cookie = await routes.commitLogin(new Request("http://x/"), userId);

    const response = await routes.loader(loadPhoto(beforeRef, cookie));

    expect(response.status).toBe(200);
  });

  it.each([
    { viewerLabel: "普通 Member", userId: "org-m1" },
    { viewerLabel: "管理员", userId: "org-admin" },
  ])("$viewerLabel 读完工凭证照片（.data 请求）：200", async ({ userId }) => {
    await stubDiskEnv();
    routes = await loadRoutes();
    const orgId = await seedOrganization();
    const { evidenceRef } = await seedOrgAssignment(orgId);
    const cookie = await routes.commitLogin(new Request("http://x/"), userId);

    const response = await routes.loader(
      loadPhoto(evidenceRef, cookie, ".data"),
    );

    expect(response.status).toBe(200);
  });

  it.each([
    { viewerLabel: "普通 Member", userId: "org-m1" },
    { viewerLabel: "管理员", userId: "org-admin" },
  ])(
    "$viewerLabel 读打回照片：200（#238 的放行对 Member 同样成立）",
    async ({ userId }) => {
      await stubDiskEnv();
      routes = await loadRoutes();
      const orgId = await seedOrganization();
      const { rejectionRef } = await seedOrgAssignment(orgId);
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      const response = await routes.loader(loadPhoto(rejectionRef, cookie));

      expect(response.status).toBe(200);
    },
  );

  it("非成员读同一批 ref：404 且存储的 get 没被调用（判权先于读存储）", async () => {
    await stubDiskEnv();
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
    await stubDiskEnv();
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
    await stubDiskEnv();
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
    await stubDiskEnv();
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
      await stubDiskEnv();
      routes = await loadRoutes();
      const orgId = await seedOrganization();
      const ref = await seedOrgDisputePhoto(orgId);
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);

      expect((await routes.loader(loadPhoto(ref, cookie))).status).toBe(200);
      expect(
        (await routes.loader(loadPhoto(ref, cookie, ".data"))).status,
      ).toBe(200);
    },
  );

  it("非成员与被移出的 Member 读组织单的 Dispute 说明照片：404 且存储的 get 没被调用", async () => {
    await stubDiskEnv();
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
    await stubDiskEnv();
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
    const bytes = new Uint8Array([151, 152, 153]);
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
      await stubDiskEnv();
      routes = await loadRoutes();
      const { ref, bytes } = await seedCredentialPhoto();
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        userId,
      );

      const response = await routes.loader(loadPhoto(ref, cookie));

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/png");
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    },
  );

  it.each(OPERATOR_TIERS)(
    "$viewerLabel 用 .data 请求读证件照片：同样 200、原字节（门禁不能只挡页面）",
    async ({ userId }) => {
      await stubDiskEnv();
      routes = await loadRoutes();
      const { ref, bytes } = await seedCredentialPhoto();
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        userId,
      );

      const response = await routes.loader(loadPhoto(ref, cookie, ".data"));

      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    },
  );

  it.each(NON_OPERATORS)(
    "$viewerLabel 用已知证件照片 ref：404，与「不存在」不可区分；存储的 get 没被调用",
    async ({ userId }) => {
      await stubDiskEnv();
      routes = await loadRoutes();
      const { ref } = await seedCredentialPhoto();
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        userId,
      );
      const getSpy = vi.spyOn(routes.getServerPhotoStore(), "get");
      // 非 Operator 不调 findWorkerCredentialByPhotoRef（#496）。
      const findSpy = vi.spyOn(
        state.repo!,
        "findWorkerCredentialByPhotoRef",
      );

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
      await stubDiskEnv();
      routes = await loadRoutes();
      const { ref } = await seedCredentialPhoto();
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        userId,
      );

      expect(await catchStatus(routes, ref, cookie, ".data")).toBe(404);
    },
  );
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
    const bytes = new Uint8Array([171, 172, 173]);
    const ref = await routes!.getServerPhotoStore().put(bytes, "image/png");
    // 先物化 Dispute store（与 loader 用同一份单例），再造记录。
    routes!.getServerDisputes();
    await seedAssignment({});
    const assignment = (await state.repo!
      .listAssignments())
      .find((a) => a.requesterId === "requester-1" && a.workerId === "worker-1");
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
      await stubDiskEnv();
      routes = await loadRoutes();
      const { ref, bytes } = await seedDisputePhoto();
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

  it.each(DISPUTE_VIEWERS)(
    "$viewerLabel 用 .data 请求读 Dispute 说明照片：同样 200（门禁不能只挡页面）",
    async ({ userId }) => {
      await stubDiskEnv();
      routes = await loadRoutes();
      const { ref } = await seedDisputePhoto();
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        userId,
      );

      const response = await routes.loader(loadPhoto(ref, cookie, ".data"));

      expect(response.status).toBe(200);
    },
  );

  it.each(NON_PARTIES)(
    "$viewerLabel 用已知 Dispute 照片 ref：404，与「不存在」不可区分；存储的 get 没被调用",
    async ({ userId }) => {
      await stubDiskEnv();
      routes = await loadRoutes();
      const { ref } = await seedDisputePhoto();
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        userId,
      );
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
      await stubDiskEnv();
      routes = await loadRoutes();
      const { ref } = await seedDisputePhoto();
      const cookie = await routes.commitLogin(
        new Request("http://x/"),
        userId,
      );

      expect(await catchStatus(routes, ref, cookie, ".data")).toBe(404);
    },
  );

  it.each(DISPUTE_VIEWERS)(
    "$viewerLabel：Dispute 记录命中但它指向的 Assignment 不存在：404，存储的 get 没被调用（#658 审查）",
    async ({ userId }) => {
      await stubDiskEnv();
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
    await stubDiskEnv();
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

describe("/photos/:ref loader × 恶意 ref 用例集", () => {
  let findSpy: ReturnType<typeof vi.spyOn> | undefined;

  /**
   * 当事人已登录、Assignment 已引用照片：挡在 ref 校验和授权之间，
   * 校验一旦放行就会去读存储（spy 兜住）。
   */
  async function setupPartySession() {
    await stubDiskEnv();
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
  });

  it.each(invisibleAndBidi)("$label：404 且不读存储", async ({ value }) => {
    const { cookie, getSpy } = await setupPartySession();
    expect(await catchStatusFor(routes!, loadPhotoParam(value, cookie))).toBe(
      404,
    );
    expect(getSpy).not.toHaveBeenCalled();
    expect(findSpy).not.toHaveBeenCalled();
  });

  it.each(invisibleFormatting)("$label：404 且不读存储", async ({ value }) => {
    const { cookie, getSpy } = await setupPartySession();
    expect(await catchStatusFor(routes!, loadPhotoParam(value, cookie))).toBe(
      404,
    );
    expect(getSpy).not.toHaveBeenCalled();
    expect(findSpy).not.toHaveBeenCalled();
  });

  it.each(nonStrings)("$label：404 且不读存储", async ({ value }) => {
    const { cookie, getSpy } = await setupPartySession();
    expect(
      await catchStatusFor(routes!, loadPhotoParam(value, cookie)),
    ).toBe(404);
    expect(getSpy).not.toHaveBeenCalled();
    expect(findSpy).not.toHaveBeenCalled();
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
