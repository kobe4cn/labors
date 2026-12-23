// /operator/workers/:id 的 loader 契约（#2015，Ban 1c-3）：Worker 的 Ban
// 历史详情页。普通运营与财务都放行（ADR 0006）；未登录 302 到登录页，
// Worker / Requester 403（页面与 .data 请求都挡，#339）。id 不存在、不是
// Worker 都是 404（core 抛 invalid_worker，不区分差别）。历史按 seq 升序
// 逐行断言；loader 只下发姓名与拼好的展示串，不下发手机号（ADR 0013）；
// 查库次数固定（getUser / listWorkerBanEvents / getUsersByIds 各 1 次），
// 不随历史条数增长。mock 写法照 operator.workers.test.ts。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.workers.$id";
import { InMemoryRepository } from "../core/fakes";
import { InMemoryIdentityVerificationStore } from "../core/identity-verification";
import {
  ID_NUMBER_ENC,
  LEGAL_NAME_ENC,
} from "../core/identity-verification-contract";
import { serializeLangCookie } from "../i18n/lang.server";
import { countingProxy } from "../test/counting-proxy";
import {
  DEV_BANK_ACCOUNT_ENCRYPTION_KEYS,
  encryptSensitiveText,
} from "../worker/bank-account-crypto.server";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  identityStore: undefined as InMemoryIdentityVerificationStore | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

vi.mock("../core/marketplace.server", async () => {
  const { createMarketplace } = await import("../core/marketplace");
  const {
    FakeNotifier,
    FakePaymentGateway,
    FakeSmsSender,
    InMemoryPhotoStore,
    InMemoryRepository,
  } = await import("../core/fakes");
  const { InMemoryIdentityVerificationStore } = await import(
    "../core/identity-verification"
  );
  return {
    // 头像（#2522）：与用例造数共用同一个 store。
    getServerIdentityVerificationStore: () =>
      (state.identityStore ??= new InMemoryIdentityVerificationStore()),
    getServerMarketplace: () =>
      createMarketplace({
        clock: { now: () => NOW },
        repo: (state.repo ??= new InMemoryRepository()),
        payments: new FakePaymentGateway(),
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      }),
  };
});

async function loadRoute() {
  vi.resetModules();
  const route = await import("./operator.workers.$id");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

// 详情页只按 id 查，clock 只影响 core 里「生效中」的判定路径；固定它
// 与列表页测试同一个时刻，免得读数随真实时间漂。
const NOW = new Date("2026-12-11T05:00:00Z");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  state.repo = new InMemoryRepository();
  state.identityStore = new InMemoryIdentityVerificationStore();
  // 解密真密文用开发密钥（同 operator.identity.test.ts）；假密文的用例
  // 走「无法解密」路径，不依赖这份配置。
  vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", DEV_BANK_ACCOUNT_ENCRYPTION_KEYS);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

// 主链路 e2e 用 worker-1：这里不用它，历史都下在 worker-2 上。
const WORKER_ID = "worker-2";

/** loader / 门禁抛出的重定向 / 403 / 404 捕下来，返回抛出的值。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

function loaderArgs(
  headers: Record<string, string> = {},
  id = WORKER_ID,
  // .data 请求的 URL 是 <pathname>.data（#339），params 仍是路由里的 id。
  url = `http://x/operator/workers/${id}`,
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    context: {},
    params: { id },
  } as Route.LoaderArgs;
}

/** 建 Operator 并登录，返回会话 cookie（operatorPermission 缺省为 general）。 */
async function loginOperator(
  commitLogin: (request: Request, userId: string) => Promise<string>,
  operatorPermission?: "general" | "finance",
): Promise<string> {
  await state.repo!.createUser({
    id: "operator-test",
    phone: "+64210000005",
    role: "operator",
    ...(operatorPermission === undefined ? {} : { operatorPermission }),
  });
  return commitLogin(new Request("http://x/"), "operator-test");
}

/** 两个种子 Worker（名单口径同 operator.workers.test.ts）。 */
async function seedWorkers(repo: InMemoryRepository): Promise<void> {
  await repo.createUser({
    id: "worker-1",
    phone: "+64210000002",
    role: "worker",
  });
  await repo.createUser({
    id: WORKER_ID,
    phone: "+64210000003",
    role: "worker",
  });
}

/** 历史里出现的两个操作人：operator-a 有姓名，operator-b 走 id 回落。 */
async function seedOperators(repo: InMemoryRepository): Promise<void> {
  await repo.createUser({
    id: "operator-a",
    phone: "+64210000011",
    role: "operator",
  });
  await repo.updateUserDisplayName("operator-a", "Alice Ops");
  await repo.createUser({
    id: "operator-b",
    phone: "+64210000012",
    role: "operator",
  });
}

/** 写一条 Ban / 解除事件（repo 层直写，造数不算查库），失败即断言报红。 */
async function seedEvent(
  repo: InMemoryRepository,
  event:
    | {
        action: "ban";
        operatorId: string;
        reason: string;
        expiresAt: Date | null;
        at: Date;
      }
    | {
        action: "unban";
        operatorId: string;
        reason: string;
        at: Date;
      },
): Promise<void> {
  const written =
    event.action === "ban"
      ? await repo.banWorker({
          workerId: WORKER_ID,
          operatorId: event.operatorId,
          reason: event.reason,
          expiresAt: event.expiresAt,
          at: event.at,
        })
      : await repo.unbanWorker({
          workerId: WORKER_ID,
          operatorId: event.operatorId,
          reason: event.reason,
          at: event.at,
        });
  expect(written).toBe(true);
}

/** 三条历史：Ban（有到期日）→ 解除 → 再 Ban（不设到期）。 */
async function seedHistory(repo: InMemoryRepository): Promise<void> {
  await seedEvent(repo, {
    action: "ban",
    operatorId: "operator-a",
    reason: "违规操作",
    expiresAt: new Date("2026-12-20T11:00:00Z"),
    at: new Date("2026-12-01T05:00:00Z"),
  });
  await seedEvent(repo, {
    action: "unban",
    operatorId: "operator-b",
    reason: "复核后解除",
    at: new Date("2026-12-05T05:00:00Z"),
  });
  await seedEvent(repo, {
    action: "ban",
    operatorId: "operator-a",
    reason: "再犯",
    expiresAt: null,
    at: new Date("2026-12-08T05:00:00Z"),
  });
}

/** loader 下发的一行：动作、操作人姓名、时间、理由、到期日都已拼好。 */
type HistoryRow = {
  actionLabel: string;
  operatorName: string;
  at: string;
  reason: string;
  expiresLabel: string;
};

type LoaderData = {
  lang: "en" | "zh-CN";
  workerName: string;
  avatarSrc: string | null;
  rows: HistoryRow[];
  identity: {
    status: "none" | "pending" | "verified" | "rejected" | "expired";
    pendingResubmission: boolean;
    details: null | {
      documentType: "nz_driver_licence" | "passport";
      expiresOn: string;
      idPhotoDeleted: boolean;
      idPhotoSrc: string | null;
      selfieSrc: string | null;
      legalName:
        | { kind: "text"; value: string }
        | { kind: "undecryptable" }
        | null;
      idNumber:
        | { kind: "text"; value: string }
        | { kind: "undecryptable" }
        | null;
    };
    hold: { reason: string; operatorName: string; atLabel: string } | null;
  };
};

// 最近一次 loadDetail 拿到的整份 loader 返回值：手机号断言要覆盖整份
// 下发数据，而不只是 rows。
let lastLoaderData: unknown;

async function loadDetail(
  operatorPermission: "general" | "finance",
  lang?: "zh-CN",
  id = WORKER_ID,
): Promise<LoaderData> {
  const { route, commitLogin } = await loadRoute();
  const cookie = await loginOperator(commitLogin, operatorPermission);
  const cookieHeader =
    lang === undefined
      ? cookie
      : `${cookie}; ${await serializeLangCookie(lang)}`;
  const data = (await route.loader(
    loaderArgs({ Cookie: cookieHeader }, id),
  )) as LoaderData;
  lastLoaderData = data;
  return data;
}

describe("/operator/workers/:id loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fworkers%2Fworker-2", async () => {
    const { route } = await loadRoute();
    await seedWorkers(state.repo!);

    const caught = await catchThrown(() => route.loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fworkers%2Fworker-2",
    );
  });

  it("Worker 登录：403", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await commitLogin(new Request("http://x/"), WORKER_ID);

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：同样 403", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it("Worker / Requester 用 .data 请求：同样 403", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });

    for (const userId of [WORKER_ID, "requester-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        route.loader(
          loaderArgs(
            { Cookie: cookie },
            WORKER_ID,
            `http://x/operator/workers/${WORKER_ID}.data`,
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

describe("/operator/workers/:id loader：放行与 404", () => {
  it("general Operator：按时间顺序逐行下发，字段已拼好，不下发手机号", async () => {
    await seedWorkers(state.repo!);
    await seedOperators(state.repo!);
    await seedHistory(state.repo!);

    const data = await loadDetail("general");

    expect(data.lang).toBe("en");
    expect(data.workerName).toBe("Worker 2");
    // 到期 2026-12-20T11:00Z 是「最后有效日 2026-12-20 次日的 NZ 00:00」，
    // 显示 Operator 定的那一天（同列表页 expiresLabelOf）。
    expect(data.rows).toEqual([
      {
        actionLabel: "Ban",
        operatorName: "Alice Ops",
        at: "1 Dec 2026, 6:00 pm",
        reason: "违规操作",
        expiresLabel: "2026-12-20",
      },
      {
        actionLabel: "Unban",
        operatorName: "operator-b",
        at: "5 Dec 2026, 6:00 pm",
        reason: "复核后解除",
        expiresLabel: "No expiry",
      },
      {
        actionLabel: "Ban",
        operatorName: "Alice Ops",
        at: "8 Dec 2026, 6:00 pm",
        reason: "再犯",
        expiresLabel: "No expiry",
      },
    ]);
    // 行存在（上面的 toEqual）之后再做否定断言：手机号不在整份下发数据里。
    expect(JSON.stringify(lastLoaderData)).not.toContain("+64210000002");
    expect(JSON.stringify(lastLoaderData)).not.toContain("+64210000003");
    expect(JSON.stringify(lastLoaderData)).not.toContain("+64210000011");
    expect(JSON.stringify(lastLoaderData)).not.toContain("+64210000012");
  });

  it("finance Operator：同样放行，看到同一份数据（不区分权限档位）", async () => {
    await seedWorkers(state.repo!);
    await seedOperators(state.repo!);
    await seedHistory(state.repo!);

    const data = await loadDetail("finance");

    expect(data.workerName).toBe("Worker 2");
    expect(data.rows).toEqual([
      {
        actionLabel: "Ban",
        operatorName: "Alice Ops",
        at: "1 Dec 2026, 6:00 pm",
        reason: "违规操作",
        expiresLabel: "2026-12-20",
      },
      {
        actionLabel: "Unban",
        operatorName: "operator-b",
        at: "5 Dec 2026, 6:00 pm",
        reason: "复核后解除",
        expiresLabel: "No expiry",
      },
      {
        actionLabel: "Ban",
        operatorName: "Alice Ops",
        at: "8 Dec 2026, 6:00 pm",
        reason: "再犯",
        expiresLabel: "No expiry",
      },
    ]);
  });

  for (const [label, id] of [
    ["不存在的 id", "no-such-worker"],
    ["Requester 的 id", "requester-1"],
    ["Operator 的 id", "operator-test"],
  ] as const) {
    it(`${label}：404`, async () => {
      const { route, commitLogin } = await loadRoute();
      await seedWorkers(state.repo!);
      await seedOperators(state.repo!);
      await state.repo!.createUser({
        id: "requester-1",
        phone: "+64210000001",
        role: "requester",
      });
      const cookie = await loginOperator(commitLogin, "general");

      const caught = await catchThrown(() =>
        route.loader(loaderArgs({ Cookie: cookie }, id)),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    });
  }

  // params.id 原样交给 core：形状非法（isPlausibleUserId 拒掉的非 ASCII
  // 近形、超长串）同样走 invalid_worker → 404，不能 500。
  it("形状非法的 id（非 ASCII 近形、超长串）：同样 404，不 500", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    for (const id of ["wörker-2", `worker-${"a".repeat(200)}`]) {
      const caught = await catchThrown(() =>
        route.loader(loaderArgs({ Cookie: cookie }, id)),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    }
  });
});

describe("/operator/workers/:id loader：历史内容", () => {
  it("zh-CN 界面：动作是「下 Ban / 解除」，没有到期日显示「无到期日」", async () => {
    await seedWorkers(state.repo!);
    await seedOperators(state.repo!);
    await seedHistory(state.repo!);

    const data = await loadDetail("general", "zh-CN");

    expect(data.workerName).toBe("工人 2");
    expect(data.rows.map((row) => row.actionLabel)).toEqual([
      "下 Ban",
      "解除",
      "下 Ban",
    ]);
    expect(data.rows[1]!.expiresLabel).toBe("无到期日");
    expect(data.rows[2]!.expiresLabel).toBe("无到期日");
    expect(data.rows.map((row) => row.operatorName)).toEqual([
      "Alice Ops",
      "operator-b",
      "Alice Ops",
    ]);
  });

  it("没有任何 Ban 事件的 Worker：rows 为空，不下发任何事件行", async () => {
    await seedWorkers(state.repo!);

    const data = await loadDetail("general");

    expect(data.workerName).toBe("Worker 2");
    expect(data.rows).toEqual([]);
  });
});

describe("/operator/workers/:id loader：查库次数固定", () => {
  it("getUser 2 次、listWorkerBanEvents 1 次、getUsersByIds 1 次，事件从 1 条加到 5 条次数不变", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedOperators(state.repo!);
    await seedEvent(state.repo!, {
      action: "ban",
      operatorId: "operator-a",
      reason: "违规操作",
      expiresAt: new Date("2026-12-20T11:00:00Z"),
      at: new Date("2026-12-01T05:00:00Z"),
    });
    const cookie = await loginOperator(commitLogin, "general");

    // 造数的调用不计入：跑 loader 之前换上 proxy，跑完断言调用表。
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;

    const first = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;
    expect(first.rows).toHaveLength(1);
    // getUser 2 次 = requireOperator（requireRole）1 次 + core 校验目标
    // 是 Worker（requireBanTarget）1 次；getLang 复用已取到的 user，不再读。
    expect(counted.calls.getUser).toBe(2);
    expect(counted.calls.listWorkerBanEvents).toBe(1);
    expect(counted.calls.getUsersByIds).toBe(1);

    // 再补四条历史（解除、Ban、解除、Ban），条数变了调用次数不变。
    await seedEvent(state.repo!, {
      action: "unban",
      operatorId: "operator-b",
      reason: "复核后解除",
      at: new Date("2026-12-05T05:00:00Z"),
    });
    await seedEvent(state.repo!, {
      action: "ban",
      operatorId: "operator-a",
      reason: "再犯",
      expiresAt: new Date("2026-12-25T11:00:00Z"),
      at: new Date("2026-12-08T05:00:00Z"),
    });
    await seedEvent(state.repo!, {
      action: "unban",
      operatorId: "operator-a",
      reason: "二次解除",
      at: new Date("2026-12-09T05:00:00Z"),
    });
    await seedEvent(state.repo!, {
      action: "ban",
      operatorId: "operator-b",
      reason: "三犯",
      expiresAt: null,
      at: new Date("2026-12-10T05:00:00Z"),
    });
    counted.reset();

    const second = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;
    expect(second.rows).toHaveLength(5);
    expect(counted.calls.getUser).toBe(2);
    expect(counted.calls.listWorkerBanEvents).toBe(1);
    expect(counted.calls.getUsersByIds).toBe(1);
  });
});

describe("/operator/workers/:id loader：Worker 头像（#2522）", () => {
  const SELFIE_REF = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

  /** WORKER_ID 一条核验记录；verified 为 true 时再审核通过。 */
  async function seedIdentity(verified: boolean): Promise<void> {
    const store = state.identityStore!;
    const submitted = await store.submit({
      id: "iv-avatar-1",
      workerId: WORKER_ID,
      documentType: "passport",
      expiresOn: "2030-01-01",
      idPhotoRef: "0f8fad5b-d9cb-469f-a165-70867728950e",
      selfieRef: SELFIE_REF,
      submittedAt: new Date("2026-12-01T00:00:00Z"),
    });
    if (!submitted.ok) throw new Error("seedIdentity: submit failed");
    if (!verified) return;
    const reviewed = await store.review("iv-avatar-1", {
      verified: true,
      reviewerId: "operator-a",
      at: new Date("2026-12-02T00:00:00Z"),
      legalNameEnc: LEGAL_NAME_ENC,
      idNumberEnc: ID_NUMBER_ENC,
    });
    if (!reviewed.ok) throw new Error("seedIdentity: review failed");
  }

  it.each(["general", "finance"] as const)(
    "%s Operator：有通过的核验时 avatarSrc 为 /photos/<selfieRef>",
    async (permission) => {
      await seedWorkers(state.repo!);
      await seedIdentity(true);

      const data = await loadDetail(permission);

      expect(data.workerName).toBe("Worker 2");
      expect(data.avatarSrc).toBe(`/photos/${SELFIE_REF}`);
    },
  );

  it("只有待审核的核验（没有 verified）：avatarSrc 为 null", async () => {
    await seedWorkers(state.repo!);
    await seedIdentity(false);

    const data = await loadDetail("general");

    expect(data.workerName).toBe("Worker 2");
    expect(data.avatarSrc).toBeNull();
  });
});

// ---- 身份核验区块（#2649，15b/15）----------------------------------------

const DETAIL_ID_PHOTO_REF = "0f8fad5b-d9cb-469f-a165-70867728950e";
const DETAIL_SELFIE_REF = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

/** WORKER_ID 一条已通过的核验记录：真密文（解得开），可选置证件照已删。 */
async function seedVerifiedIdentity(options?: {
  expiresOn?: string;
  idPhotoDeleted?: boolean;
  legalName?: string;
  idNumber?: string;
}): Promise<void> {
  const store = state.identityStore!;
  const submitted = await store.submit({
    id: "iv-detail-1",
    workerId: WORKER_ID,
    documentType: "passport",
    expiresOn: options?.expiresOn ?? "2030-01-01",
    idPhotoRef: DETAIL_ID_PHOTO_REF,
    selfieRef: DETAIL_SELFIE_REF,
    submittedAt: new Date("2026-12-01T00:00:00Z"),
  });
  if (!submitted.ok) throw new Error("seedVerifiedIdentity: submit failed");
  const reviewed = await store.review("iv-detail-1", {
    verified: true,
    reviewerId: "operator-a",
    at: new Date("2026-12-02T00:00:00Z"),
    legalNameEnc: encryptSensitiveText(
      "legalName",
      WORKER_ID,
      options?.legalName ?? "Serena Worker",
    ),
    idNumberEnc: encryptSensitiveText(
      "idNumber",
      WORKER_ID,
      options?.idNumber ?? "E1234567",
    ),
  });
  if (!reviewed.ok) throw new Error("seedVerifiedIdentity: review failed");
  if (options?.idPhotoDeleted === true) {
    await store.markIdPhotoDeleted("iv-detail-1", new Date("2026-12-03T00:00:00Z"));
  }
}

/** WORKER_ID 再提交一条 pending（重新提交场景，没有密文）。 */
async function seedPendingIdentity(
  documentType: "nz_driver_licence" | "passport" = "nz_driver_licence",
): Promise<void> {
  const submitted = await state.identityStore!.submit({
    id: "iv-detail-2",
    workerId: WORKER_ID,
    documentType,
    expiresOn: "2031-06-30",
    idPhotoRef: "2f8fad5b-d9cb-469f-a165-70867728950e",
    selfieRef: "7f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b",
    submittedAt: new Date("2026-12-10T00:00:00Z"),
  });
  if (!submitted.ok) throw new Error("seedPendingIdentity: submit failed");
}

/** 一条用假密文（形状对、解不开，同种子数据）通过审核的核验记录。 */
async function seedVerifiedIdentityWithFakeCiphertext(): Promise<void> {
  const store = state.identityStore!;
  const submitted = await store.submit({
    id: "iv-detail-fake",
    workerId: WORKER_ID,
    documentType: "passport",
    expiresOn: "2030-01-01",
    idPhotoRef: DETAIL_ID_PHOTO_REF,
    selfieRef: DETAIL_SELFIE_REF,
    submittedAt: new Date("2026-12-01T00:00:00Z"),
  });
  if (!submitted.ok) throw new Error("seedVerifiedIdentityWithFakeCiphertext: submit failed");
  const reviewed = await store.review("iv-detail-fake", {
    verified: true,
    reviewerId: "operator-a",
    at: new Date("2026-12-02T00:00:00Z"),
    legalNameEnc: LEGAL_NAME_ENC,
    idNumberEnc: ID_NUMBER_ENC,
  });
  if (!reviewed.ok) {
    throw new Error("seedVerifiedIdentityWithFakeCiphertext: review failed");
  }
}

describe("/operator/workers/:id loader：身份核验区块", () => {
  it.each(["general", "finance"] as const)(
    "%s Operator：已通过的 Worker 下发状态、证件类型、有效期、解密后的法定姓名与证件号码",
    async (permission) => {
      await seedWorkers(state.repo!);
      await seedVerifiedIdentity();

      const data = await loadDetail(permission);

      expect(data.identity.status).toBe("verified");
      expect(data.identity.pendingResubmission).toBe(false);
      expect(data.identity.details).toEqual({
        documentType: "passport",
        expiresOn: "2030-01-01",
        idPhotoDeleted: false,
        idPhotoSrc: `/photos/${DETAIL_ID_PHOTO_REF}`,
        selfieSrc: `/photos/${DETAIL_SELFIE_REF}`,
        legalName: { kind: "text", value: "Serena Worker" },
        idNumber: { kind: "text", value: "E1234567" },
      });
    },
  );

  it("从未提交核验的 Worker：状态「未提交」，没有详情与标记，不报错", async () => {
    await seedWorkers(state.repo!);

    const data = await loadDetail("general");

    expect(data.identity.status).toBe("none");
    expect(data.identity.details).toBeNull();
    expect(data.identity.hold).toBeNull();
  });

  it("只有待审核记录：状态待审核，有证件详情但没有法定姓名 / 证件号码行", async () => {
    await seedWorkers(state.repo!);
    await seedPendingIdentity();

    const data = await loadDetail("general");

    expect(data.identity.status).toBe("pending");
    expect(data.identity.details!.documentType).toBe("nz_driver_licence");
    expect(data.identity.details!.expiresOn).toBe("2031-06-30");
    expect(data.identity.details!.legalName).toBeNull();
    expect(data.identity.details!.idNumber).toBeNull();
    expect(data.identity.details!.idPhotoSrc).not.toBeNull();
    expect(data.identity.details!.selfieSrc).not.toBeNull();
  });

  it("已通过后重新提交待审核：状态仍是通过并带待复审，详情取最新一条，法定姓名取通过的记录", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity();
    await seedPendingIdentity();

    const data = await loadDetail("general");

    expect(data.identity.status).toBe("verified");
    expect(data.identity.pendingResubmission).toBe(true);
    expect(data.identity.details!.documentType).toBe("nz_driver_licence");
    expect(data.identity.details!.expiresOn).toBe("2031-06-30");
    expect(data.identity.details!.legalName).toEqual({
      kind: "text",
      value: "Serena Worker",
    });
    expect(data.identity.details!.idNumber).toEqual({
      kind: "text",
      value: "E1234567",
    });
  });

  it("已过期：状态已过期，法定姓名与证件号码仍能解密（核验记录保留）", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity({ expiresOn: "2026-12-01" });

    const data = await loadDetail("general");

    expect(data.identity.status).toBe("expired");
    expect(data.identity.details!.legalName).toEqual({
      kind: "text",
      value: "Serena Worker",
    });
  });

  it("证件照已删除：不下发证件照 src（渲染「已删除」），自拍照常下发", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity({ idPhotoDeleted: true });

    const data = await loadDetail("general");

    expect(data.identity.details!.idPhotoDeleted).toBe(true);
    expect(data.identity.details!.idPhotoSrc).toBeNull();
    expect(data.identity.details!.selfieSrc).toBe(`/photos/${DETAIL_SELFIE_REF}`);
  });

  it("假密文解不开：两项都是 undecryptable，console 各级别一次都不调，密文与 Enc 键不下发", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentityWithFakeCiphertext();
    const consoleSpies = (
      ["log", "info", "warn", "error", "debug"] as const
    ).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));

    const data = await loadDetail("general");

    expect(data.identity.status).toBe("verified");
    expect(data.identity.details!.legalName).toEqual({ kind: "undecryptable" });
    expect(data.identity.details!.idNumber).toEqual({ kind: "undecryptable" });
    for (const spy of consoleSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
    for (const spy of consoleSpies) {
      spy.mockRestore();
    }
    // 下发数据里没有密文键，也没有密文串（v<版本>:<iv>:<tag>:<data>）。
    const serialized = JSON.stringify(lastLoaderData);
    expect(serialized).not.toContain("legalNameEnc");
    expect(serialized).not.toContain("idNumberEnc");
    expect(serialized).not.toMatch(/v\d+:/);
  });

  it("真密文的用例同样不带 Enc 键、不含密文串", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity();

    await loadDetail("general");

    const serialized = JSON.stringify(lastLoaderData);
    expect(serialized).not.toContain("Enc");
    expect(serialized).not.toMatch(/v\d+:/);
  });

  it("有「调查中」标记：下发原因、操作人姓名与拼好的时间；没有标记时为 null", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedOperators(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const before = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;
    expect(before.identity.hold).toBeNull();

    await state.identityStore!.setRetentionHold(WORKER_ID, {
      reason: "Dispute under investigation",
      by: "operator-a",
      at: new Date("2026-12-09T05:00:00Z"),
    });

    const after = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;
    expect(after.identity.hold).toEqual({
      reason: "Dispute under investigation",
      operatorName: "Alice Ops",
      atLabel: "9 Dec 2026, 6:00 pm",
    });
  });
});

describe("/operator/workers/:id loader：身份核验查库次数固定", () => {
  it("四个核验方法各 1 次、getUsersByIds 仍 1 次；记录加多、有无 hold 都不变", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity();
    const cookie = await loginOperator(commitLogin, "general");

    // 造数的调用不计入：跑 loader 之前换上 proxy，跑完断言调用表。
    const countedRepo = countingProxy(state.repo!);
    state.repo = countedRepo.proxy;
    const countedStore = countingProxy(state.identityStore!);
    state.identityStore = countedStore.proxy;

    await route.loader(loaderArgs({ Cookie: cookie }));

    expect(countedStore.calls.latestFor).toBe(1);
    expect(countedStore.calls.latestVerifiedFor).toBe(1);
    expect(countedStore.calls.retentionHoldFor).toBe(1);
    expect(countedStore.calls.undeletedIdPhotosFor).toBe(1);
    // 头像照旧走 currentAvatarRef，也是固定 1 次。
    expect(countedStore.calls.currentAvatarRef).toBe(1);
    expect(countedRepo.calls.getUsersByIds).toBe(1);

    // 记录从 1 条加到 3 条（pending 审成 verified、再提交一条 pending），
    // 并设置「调查中」标记：次数不变。
    await seedPendingIdentity();
    const reviewed = await state.identityStore!.review("iv-detail-2", {
      verified: true,
      reviewerId: "operator-a",
      at: new Date("2026-12-10T01:00:00Z"),
      legalNameEnc: encryptSensitiveText("legalName", WORKER_ID, "Serena Worker"),
      idNumberEnc: encryptSensitiveText("idNumber", WORKER_ID, "E1234567"),
    });
    if (!reviewed.ok) throw new Error("review failed");
    await seedPendingIdentity();
    await state.identityStore!.setRetentionHold(WORKER_ID, {
      reason: "Dispute under investigation",
      by: "operator-a",
      at: new Date("2026-12-10T02:00:00Z"),
    });
    countedStore.reset();
    countedRepo.reset();

    await route.loader(loaderArgs({ Cookie: cookie }));

    expect(countedStore.calls.latestFor).toBe(1);
    expect(countedStore.calls.latestVerifiedFor).toBe(1);
    expect(countedStore.calls.retentionHoldFor).toBe(1);
    expect(countedStore.calls.undeletedIdPhotosFor).toBe(1);
    expect(countedStore.calls.currentAvatarRef).toBe(1);
    expect(countedRepo.calls.getUsersByIds).toBe(1);

    // 清掉标记（回到无 hold）：次数同样不变。
    await state.identityStore!.clearRetentionHold(WORKER_ID);
    countedStore.reset();
    countedRepo.reset();

    await route.loader(loaderArgs({ Cookie: cookie }));

    expect(countedStore.calls.retentionHoldFor).toBe(1);
    expect(countedRepo.calls.getUsersByIds).toBe(1);
  });
});

// 权限列脏值：本页不传 permission，任何 Operator 都放行（按最小权限
// general 处理，ADR 0006）。createUser 的 fail-closed 校验造不进脏值，
// 绕过它——登录后让 getUser 返回脏值（模拟库里已有的脏数据），写法照
// operator.identity.test.ts。
describe("/operator/workers/:id loader：权限列脏值", () => {
  it.each(
    [
      ["\"Finance\"（大小写不对）", "Finance"],
      ["\" finance \"（带空白）", " finance "],
      ["\"admin\"（非法值）", "admin"],
      ["null（空值）", null],
    ].flatMap(([label, permission]) =>
      [
        `http://x/operator/workers/${WORKER_ID}`,
        `http://x/operator/workers/${WORKER_ID}.data`,
      ].map((url) => [label, url, permission] as const),
    ),
  )("权限列为 %s 的 Operator 请求 %s：放行", async (_label, url, permission) => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin);
    const repo = state.repo!;
    const getUser = repo.getUser.bind(repo);
    vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
      const user = await getUser(id);
      return user === undefined
        ? user
        : { ...user, operatorPermission: permission as never };
    });

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }, WORKER_ID, url),
    )) as LoaderData;

    expect(data.workerName).toBe("Worker 2");
    expect(data.identity.status).toBe("none");
  });
});

// 法定姓名与证件号码只在 Worker 详情页下发（ADR 0021）：列表页与审核
// 队列页的 loader 结果都不含明文。
describe("身份核验隐私：明文只在 /operator/workers/:id 下发", () => {
  it("/operator/workers 列表与 /operator/identity 队列的 loader 结果不含明文法定姓名与证件号码", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity();

    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    // 详情页能解出明文（前置：同一份记录、同一把密钥）。
    const detail = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(
      (detail as LoaderData).identity.details!.legalName,
    ).toEqual({ kind: "text", value: "Serena Worker" });

    vi.resetModules();
    const listRoute = await import("./operator.workers");
    const identityRoute = await import("./operator.identity");
    const listData = await listRoute.loader({
      request: new Request("http://x/operator/workers", {
        headers: { Cookie: cookie },
      }),
      context: {},
      params: {},
    } as Parameters<typeof listRoute.loader>[0]);
    const identityData = await identityRoute.loader({
      request: new Request("http://x/operator/identity", {
        headers: { Cookie: cookie },
      }),
      context: {},
      params: {},
    } as Parameters<typeof identityRoute.loader>[0]);

    const serialized = JSON.stringify([listData, identityData]);
    // 先断言目标存在（列表确实含这个 Worker），否定断言才不会空过。
    expect(serialized).toContain("worker-2");
    expect(serialized).not.toContain("Serena Worker");
    expect(serialized).not.toContain("E1234567");
    expect(serialized).not.toContain("Enc");
  });
});
