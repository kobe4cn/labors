// /operator/workers/:id 的 loader 契约（#2015，Ban 1c-3）：Worker 的 Ban
// 历史详情页。普通运营与财务都放行（ADR 0006）；未登录 302 到登录页，
// Worker / Requester 403（页面与 .data 请求都挡，#339）。id 不存在、不是
// Worker 都是 404（core 抛 invalid_worker，不区分差别）。历史按 seq 升序
// 逐行断言；loader 只下发姓名与拼好的展示串，不下发手机号（ADR 0013）；
// 查库次数固定（getUser / listWorkerBanEvents / getUsersByIds 各 1 次），
// 不随历史条数增长。身份核验区块（#2649 / #2683）：状态、证件类型、
// 有效期、审核时间、驳回理由与照片逐字段断言，序列化结果与渲染 HTML 都
// 不含法定姓名、证件号码与 Enc 键；核验查库次数固定。银行账户区块
//（#2825）只下发掩码（ADR 0015），完整账号不在 .data 与渲染 HTML 里；
// 工作权利证明（#2825）与证件照同一套口径：删除只写时间戳不清 ref，
// ref 形状不合格按没有处理。mock 写法照 operator.workers.test.ts。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.workers.$id";
import { InMemoryAuditLog } from "../core/audit-log";
import type { InMemoryDisputeStore } from "../core/dispute";
import type { FakeClock } from "../core/fakes";
import { InMemoryRepository } from "../core/fakes";
import { InMemoryIdentityVerificationStore } from "../core/identity-verification";
import {
  ID_NUMBER_ENC,
  LEGAL_NAME_ENC,
} from "../core/identity-verification-contract";
import { preconditionOf } from "../core/marketplace/shared";
import type { Marketplace } from "../core/marketplace";
import { formatDayKey, localDayKey } from "../i18n/datetime";
import { serializeLangCookie } from "../i18n/lang.server";
import {
  WorkerIdentitySection,
  type WorkerIdentityView,
} from "../operator/worker-identity-section";
import {
  WorkerBankAccountSection,
  type WorkerBankAccountView,
} from "../operator/worker-bank-account-section";
import type { WorkerCredentialRowView } from "../operator/worker-credentials-section";
import type { WorkerReliabilityView } from "../operator/worker-reliability-section";
import { countingProxy } from "../test/counting-proxy";
import { seedOpenJob } from "../test/worker-routes";
import {
  DEV_BANK_ACCOUNT_ENCRYPTION_KEYS,
  encryptSensitiveText,
} from "../worker/bank-account-crypto.server";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  identityStore: undefined as InMemoryIdentityVerificationStore | undefined,
  // #2820：Reliability 明细用例要裁定 No-show 申诉（撤销集合）与拨时钟
  // 造不同日期的事件；工厂现建，beforeEach 重置。
  disputeStore: undefined as InMemoryDisputeStore | undefined,
  clock: undefined as FakeClock | undefined,
  audit: undefined as InstanceType<typeof InMemoryAuditLog> | undefined,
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
    FakeClock,
    FakeNotifier,
    FakePaymentGateway,
    FakeSmsSender,
    InMemoryPhotoStore,
    InMemoryRepository,
  } = await import("../core/fakes");
  const { InMemoryDisputeStore } = await import("../core/dispute");
  const { InMemoryIdentityVerificationStore } = await import(
    "../core/identity-verification"
  );
  return {
    // 头像（#2522）：与用例造数共用同一个 store。
    getServerIdentityVerificationStore: () =>
      (state.identityStore ??= new InMemoryIdentityVerificationStore()),
    getServerMarketplace: () =>
      createMarketplace({
        // #2820：可拨的假时钟（造不同日期的放弃 / No-show）与 Dispute
        // 存储（裁定撤销申诉）；各用例 beforeEach 重置回 undefined，
        // 首个 getServerMarketplace() 现建——起点 NOW，不拨时行为同旧
        // 固定时钟。
        clock: (state.clock ??= new FakeClock(NOW)),
        repo: (state.repo ??= new InMemoryRepository()),
        disputes: (state.disputeStore ??= new InMemoryDisputeStore()),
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

// 审计换成内存实现（#3100）：不 mock 会经 audit-log.server 连真实库。
vi.mock("../core/audit-log.server", async () => {
  const { InMemoryAuditLog } = await import("../core/audit-log");
  return {
    getServerAuditLog: () =>
      (state.audit ??= new InMemoryAuditLog({ now: () => new Date() })),
  };
});

// 详情页只按 id 查，clock 只影响 core 里「生效中」的判定路径；固定它
// 与列表页测试同一个时刻，免得读数随真实时间漂。
const NOW = new Date("2026-12-11T05:00:00Z");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  state.repo = new InMemoryRepository();
  state.identityStore = new InMemoryIdentityVerificationStore();
  // #2820：时钟与 Dispute 存储由 marketplace.server 的工厂现建，每例重置。
  state.disputeStore = undefined;
  state.clock = undefined;
  // 审计单例直接建（同 operator.audit-log.test.ts）：mock 里的 ??= 与这
  // 里共用同一份；now 走 fake timers，发生时刻有确定值。
  state.audit = new InMemoryAuditLog({ now: () => new Date() });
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
  /** 没有名字（loadUserNames 回落到 id）时为 null（#2699）。 */
  workerName: string | null;
  avatarSrc: string | null;
  rows: HistoryRow[];
  /** 银行账户区块（#2825）：只有掩码，没有完整账号；没填过为 null。 */
  bankAccount: {
    accountName: string;
    accountNumberMasked: string;
    updatedAtLabel: string;
  } | null;
  /** Credential 区块（#2827）：白名单行，没有 photoRef / licenceNumber。 */
  credentials: WorkerCredentialRowView[];
  identity: {
    status: "none" | "pending" | "verified" | "rejected" | "expired";
    pendingResubmission: boolean;
    details: null | {
      documentType: "nz_driver_licence" | "passport";
      expiresOn: string;
      reviewedAtLabel: string | null;
      rejectReason: string | null;
      idPhotoDeleted: boolean;
      idPhotoSrc: string | null;
      selfieSrc: string | null;
      /** 工作权利证明文件（#2825）：与证件照同一套 /photos 访问控制。 */
      workRightsProofDeleted: boolean;
      workRightsProofSrc: string | null;
    };
    /** 工作权利（#2760，ADR 0023）：不带签证号明文，也没有任何 *Enc 键。 */
    workRights: {
      type: "citizen" | "resident_visa" | "open_work_visa" | null;
      visaExpiresOn: string | null;
      reviewedAt: Date | null;
    };
    hold: { reason: string; operatorName: string; atLabel: string } | null;
  };
  /** Reliability 区块（#2820）：分数 / 门槛 / 停接单日与倒序明细。 */
  reliability: WorkerReliabilityView;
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
        expiresLabel: "—",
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
        expiresLabel: "—",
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

  // 没有名字的 Worker（#2699）：loadUserNames 回落到 id，loader 要把
  // 「只有 id」翻译成 null，页面才显示兜底标题、id 不进页面。种子 Worker
  // 都有预置名，这里现建一个不带 displayName 的非种子 Worker。
  it("没有 displayName 的非种子 Worker：workerName 为 null，不回落成 id", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await state.repo!.createUser({
      id: "worker-noname-2699",
      phone: "+642100026991",
      role: "worker",
    });
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }, "worker-noname-2699"),
    )) as LoaderData;

    expect(data.workerName).toBeNull();
    // 整份下发数据里不含这个 id（null 翻译过，历史行与身份区块不受影响）。
    expect(JSON.stringify(data)).not.toContain("worker-noname-2699");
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
  it("zh-CN 界面：动作是「下 Ban / 解除」，解除行到期列为「—」，下 Ban 不设到期仍是「无到期日」", async () => {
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
    // 解除（Unban）行不适用到期日，显示占位符「—」（口径同列表页）；
    // 下 Ban 不设到期仍是「无到期日」。
    expect(data.rows[1]!.expiresLabel).toBe("—");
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
  it("getUser 3 次、listWorkerBanEvents 1 次、listAssignmentsForWorker 1 次（#3299，不整表读取）、getUsersByIds 1 次，事件从 1 条加到 5 条次数不变", async () => {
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
    // getUser 3 次 = requireOperator（requireRole）1 次 + core 校验目标是
    // Worker（requireBanTarget）2 次（#2820 起 workerBanHistory 与
    // workerReliability 两个命令各一次）；getLang 复用已取到的 user，
    // 不再读。
    expect(counted.calls.getUser).toBe(3);
    expect(counted.calls.listWorkerBanEvents).toBe(1);
    // #2820 起 Reliability 明细一次读全表 Assignment，#3299 起改读本人
    // （listAssignmentsForWorker 一次），次数都不随条数增长。
    expect(counted.calls.listAssignmentsForWorker).toBe(1);
    expect(counted.calls.listAssignments).toBeUndefined();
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
    expect(counted.calls.getUser).toBe(3);
    expect(counted.calls.listWorkerBanEvents).toBe(1);
    expect(counted.calls.listAssignmentsForWorker).toBe(1);
    expect(counted.calls.listAssignments).toBeUndefined();
    expect(counted.calls.getUsersByIds).toBe(1);
  });
});

describe("/operator/workers/:id loader：Reliability 区块（#2820）", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  /** 两次放弃 + 一条 No-show + 一条撤销的 No-show，日期各不相同（倒序
   * 断言要用）。逐张抢、用完即放弃（默认档并发上限 3，四张齐持会撞
   * concurrencyLimit）：放弃在 NOW−3d / NOW−2d（seedOpenJob 的窗口
   * 2027-01-11 20:00Z 开始，都早于开始 24 小时以上 → 轻度，各扣 5）；
   * 之后才抢 No-show 的两张（此刻只有 2 次 suspendable 事件，不到 3 次，
   * 不会被暂停拦），时间窗错开不重叠；No-show 在 NOW−1d（
   * transitionAssignment 直写，同 app/core/marketplace.test.ts）；撤销的
   * No-show 在 NOW（判 No-show 后申诉、Operator 裁定误判成立，扣分与
   * 暂停计数一起消失，#2692）。分数 100 − 5 − 5 − 40 = 50（撤销的不扣）；放弃与
   * No-show 合计 3 次在 7 天内 → 暂停到 NOW−1d 后满 7 天。返回四条
   * Assignment 的 id（隐私断言用：整份下发数据不含它们）。 */
  async function seedReliabilityEvents(): Promise<string[]> {
    const { getServerMarketplace } = await import("../core/marketplace.server");
    const marketplace = getServerMarketplace();
    const repo = state.repo!;
    const clock = state.clock!;
    const store = state.disputeStore!;
    clock.set(new Date(NOW.getTime() - 3 * DAY_MS));
    const lightJob = await seedOpenJob(repo, undefined, { slot: 0 });
    const lightRow = await marketplace.grab(WORKER_ID, lightJob.id);
    await marketplace.abandon(WORKER_ID, lightRow.id);
    clock.set(new Date(NOW.getTime() - 2 * DAY_MS));
    const secondJob = await seedOpenJob(repo, undefined, { slot: 1 });
    const secondRow = await marketplace.grab(WORKER_ID, secondJob.id);
    await marketplace.abandon(WORKER_ID, secondRow.id);
    const noShowAt = new Date(NOW.getTime() - DAY_MS);
    clock.set(noShowAt);
    const countedJob = await seedOpenJob(repo, undefined, { slot: 2 });
    const countedRow = await marketplace.grab(WORKER_ID, countedJob.id);
    const overturnedJob = await seedOpenJob(repo, undefined, { slot: 3 });
    const overturnedRow = await marketplace.grab(WORKER_ID, overturnedJob.id);
    await seedNoShowRow(repo, marketplace, countedRow, noShowAt);
    clock.set(NOW);
    await seedNoShowRow(repo, marketplace, overturnedRow, NOW);
    await store.create({
      assignmentId: overturnedRow.id,
      jobId: overturnedRow.jobId,
      kind: "noShow",
      raisedBy: WORKER_ID,
      photoRefs: [],
    });
    const resolved = await store.resolveNoShowAppeal(overturnedRow.id, {
      verdict: "noShowOverturned",
      operatorId: "operator-test",
      at: NOW,
    });
    if (resolved === undefined) {
      throw new Error("前置：申诉未开出或已裁定");
    }
    return [lightRow.id, secondRow.id, countedRow.id, overturnedRow.id];
  }

  /** 把 grabbed 的单直写成 withdrawn + noShowAt（#2548 的行形状）。 */
  async function seedNoShowRow(
    repo: InMemoryRepository,
    marketplace: Marketplace,
    assignment: { id: string },
    noShowAt: Date,
  ): Promise<void> {
    const current = await marketplace.getAssignment(assignment.id);
    if (current === undefined) {
      throw new Error("前置 assignment 不存在");
    }
    const updated = await repo.transitionAssignment(
      { ...current, status: "withdrawn", noShowAt },
      preconditionOf("grabbed", current),
    );
    if (updated === undefined) {
      throw new Error("前置条件不满足：assignment 不在 grabbed");
    }
  }

  it("general：分数、门槛、停接单日与四行明细按时间倒序；撤销行显示已撤销已还分；不下发 Assignment id 与 Job 信息", async () => {
    await seedWorkers(state.repo!);
    const assignmentIds = await seedReliabilityEvents();

    const data = await loadDetail("general");

    expect(data.reliability).toEqual({
      score: 50,
      threshold: 60,
      // 最近一次（NOW−1d 的 No-show）后满 7 天；NZ 本地日在 loader 按语言拼好。
      suspendedUntilDay: formatDayKey(
        localDayKey(new Date(NOW.getTime() + 6 * DAY_MS)),
        "en",
      ),
      factors: [
        {
          kind: "noShow",
          overturned: true,
          day: formatDayKey(localDayKey(NOW), "en"),
          points: "Overturned, 40 points refunded",
        },
        {
          kind: "noShow",
          overturned: false,
          day: formatDayKey(localDayKey(new Date(NOW.getTime() - DAY_MS)), "en"),
          points: "−40",
        },
        {
          kind: "abandonment",
          severity: "light",
          day: formatDayKey(
            localDayKey(new Date(NOW.getTime() - 2 * DAY_MS)),
            "en",
          ),
          points: "−5",
        },
        {
          kind: "abandonment",
          severity: "light",
          day: formatDayKey(
            localDayKey(new Date(NOW.getTime() - 3 * DAY_MS)),
            "en",
          ),
          points: "−5",
        },
      ],
    });
    // 隐私（验收标准 2）：整份下发数据不含 Assignment id（撤销行的关联
    // 也不下发）、claimId、Job 标题 / 地址与 Requester。
    const serialized = JSON.stringify(lastLoaderData);
    for (const id of assignmentIds) {
      expect(serialized).not.toContain(id);
    }
    expect(serialized).not.toContain("assignmentId");
    expect(serialized).not.toContain("claimId");
    expect(serialized).not.toContain("Garden tidy-up");
    expect(serialized).not.toContain("Mt Wellington");
    expect(serialized).not.toContain("requester-1");
  });

  it("finance：同一份 Reliability 明细（ADR 0006：两档都放行）", async () => {
    await seedWorkers(state.repo!);
    await seedReliabilityEvents();

    const data = await loadDetail("finance");

    expect(data.reliability.score).toBe(50);
    expect(data.reliability.factors).toHaveLength(4);
    expect(data.reliability.factors[0]).toMatchObject({
      kind: "noShow",
      overturned: true,
    });
  });

  it("zh-CN：撤销行分值是「已撤销，已还 40 分」，日期按中文格式", async () => {
    await seedWorkers(state.repo!);
    await seedReliabilityEvents();

    const data = await loadDetail("general", "zh-CN");

    expect(data.reliability.score).toBe(50);
    expect(data.reliability.factors[0]).toEqual({
      kind: "noShow",
      overturned: true,
      day: formatDayKey(localDayKey(NOW), "zh-CN"),
      points: "已撤销，已还 40 分",
    });
  });

  it("无事件：100 分、门槛 60、无停接单日、明细为空列表", async () => {
    await seedWorkers(state.repo!);

    const data = await loadDetail("general", undefined, "worker-1");

    expect(data.reliability).toEqual({
      score: 100,
      threshold: 60,
      suspendedUntilDay: null,
      factors: [],
    });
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
  /** 工作权利（#2760）：不给时记录不带 workRightsType（存量记录口径）。 */
  workRights?: {
    type: "citizen" | "resident_visa" | "open_work_visa";
    /** open_work_visa 通过时 Store 必查的签证到期日；不给用默认值。 */
    visaExpiresOn?: string;
    /** 签证号明文（这里加密成 visaNumberEnc）；不给用默认值。 */
    visaNumber?: string;
  };
  /**
   * 工作权利证明文件 ref（#2825）：submit 不校验形状，这里也能传种子
   * 占位值造「形状不合格」的用例；不给时记录不带（存量口径）。
   */
  workRightsProofRef?: string;
  /** 置证明已删（调 store.markWorkRightsProofDeleted，只写时间戳不清 ref）。 */
  workRightsProofDeleted?: boolean;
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
    ...(options?.workRights === undefined
      ? {}
      : { workRightsType: options.workRights.type }),
    ...(options?.workRightsProofRef === undefined
      ? {}
      : { workRightsProofRef: options.workRightsProofRef }),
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
    ...(options?.workRights === undefined
      ? {}
      : { workRightsType: options.workRights.type }),
    ...(options?.workRights?.type === "open_work_visa"
      ? {
          visaExpiresOn: options.workRights.visaExpiresOn ?? "2027-06-30",
          visaNumberEnc: encryptSensitiveText(
            "visaNumber",
            WORKER_ID,
            options.workRights.visaNumber ?? "VZ2760TEST",
          ),
        }
      : {}),
  });
  if (!reviewed.ok) throw new Error("seedVerifiedIdentity: review failed");
  if (options?.idPhotoDeleted === true) {
    await store.markIdPhotoDeleted("iv-detail-1", new Date("2026-12-03T00:00:00Z"));
  }
  if (options?.workRightsProofDeleted === true) {
    await store.markWorkRightsProofDeleted(
      "iv-detail-1",
      new Date("2026-12-03T00:00:00Z"),
    );
  }
}

/** WORKER_ID 再提交一条 pending（重新提交场景，没有密文）。 */
async function seedPendingIdentity(
  documentType: "nz_driver_licence" | "passport" = "nz_driver_licence",
  workRightsType?: "citizen" | "resident_visa" | "open_work_visa",
): Promise<void> {
  const submitted = await state.identityStore!.submit({
    id: "iv-detail-2",
    workerId: WORKER_ID,
    documentType,
    expiresOn: "2031-06-30",
    idPhotoRef: "2f8fad5b-d9cb-469f-a165-70867728950e",
    selfieRef: "7f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b",
    submittedAt: new Date("2026-12-10T00:00:00Z"),
    ...(workRightsType === undefined ? {} : { workRightsType }),
  });
  if (!submitted.ok) throw new Error("seedPendingIdentity: submit failed");
}

/** 2026-12-03T20:30Z 在 zh-CN 下的审核时间（NZDT +13，已到次日）。 */
const ZH_REJECTED_AT_LABEL = "2026年12月4日 09:30";

/** WORKER_ID 一条被驳回的核验记录（先提交、再驳回）。 */
async function seedRejectedIdentity(
  id: string,
  reason: string,
  at: Date,
  workRightsType?: "citizen" | "resident_visa" | "open_work_visa",
): Promise<void> {
  const store = state.identityStore!;
  const submitted = await store.submit({
    id,
    workerId: WORKER_ID,
    documentType: "nz_driver_licence",
    expiresOn: "2031-06-30",
    idPhotoRef: "3f8fad5b-d9cb-469f-a165-70867728950e",
    selfieRef: "8f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b",
    submittedAt: new Date(at.getTime() - 60 * 60 * 1000),
    ...(workRightsType === undefined ? {} : { workRightsType }),
  });
  if (!submitted.ok) throw new Error("seedRejectedIdentity: submit failed");
  const reviewed = await store.review(id, {
    verified: false,
    reason,
    reviewerId: "operator-a",
    at,
  });
  if (!reviewed.ok) throw new Error("seedRejectedIdentity: review failed");
}

/** loader 下发的身份核验视图渲染成 HTML（与页面用的是同一个组件）。 */
function renderIdentity(data: LoaderData): string {
  // #2650 起区块里有 <Form> 与 useNavigation：要 data router 上下文，用
  // createMemoryRouter + RouterProvider 包住（MemoryRouter 只是普通路由，
  // useNavigation 会抛 invariant）。
  const router = createMemoryRouter([
    {
      path: "/",
      element: createElement(WorkerIdentitySection, {
        lang: data.lang,
        identity: data.identity as WorkerIdentityView,
      }),
    },
  ]);
  return renderToStaticMarkup(createElement(RouterProvider, { router }));
}

/**
 * loader 下发的银行账户视图渲染成 HTML（与页面用的是同一个组件）：纯展示
 * 区块，没有表单，不需要 Router 上下文。
 */
function renderBank(data: LoaderData): string {
  return renderToStaticMarkup(
    createElement(WorkerBankAccountSection, {
      lang: data.lang,
      bankAccount: data.bankAccount as WorkerBankAccountView | null,
    }),
  );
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
    "%s Operator：已通过的 Worker 下发状态、证件类型、有效期、审核时间与照片，不带驳回理由",
    async (permission) => {
      await seedWorkers(state.repo!);
      await seedVerifiedIdentity();

      const data = await loadDetail(permission);

      expect(data.identity.status).toBe("verified");
      expect(data.identity.pendingResubmission).toBe(false);
      expect(data.identity.details).toEqual({
        documentType: "passport",
        expiresOn: "2030-01-01",
        reviewedAtLabel: "2 Dec 2026, 1:00 pm",
        rejectReason: null,
        idPhotoDeleted: false,
        idPhotoSrc: `/photos/${DETAIL_ID_PHOTO_REF}`,
        selfieSrc: `/photos/${DETAIL_SELFIE_REF}`,
        // 没上传证明（#2825）：按没有处理，整行不渲染。
        workRightsProofDeleted: false,
        workRightsProofSrc: null,
      });
    },
  );

  it("隐私：序列化后的 loader 结果与渲染出的 HTML 都不含明文法定姓名、证件号码，也不含 Enc 键与密文串", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity({ legalName: "Aroha Verify Check", idNumber: "VC2649NZ" });

    const data = await loadDetail("general");

    // 先断言区块确实下发并渲染了，否定断言才不会空过。
    expect(data.identity.status).toBe("verified");
    const serialized = JSON.stringify(lastLoaderData);
    const html = renderIdentity(data);
    expect(html).toContain("Identity verification");
    expect(html).toContain("2 Dec 2026, 1:00 pm");
    for (const text of [serialized, html]) {
      expect(text).not.toContain("Aroha Verify Check");
      expect(text).not.toContain("VC2649NZ");
      expect(text).not.toContain("Enc");
      expect(text).not.toMatch(/v\d+:/);
    }
  });

  it("工作权利（#2760）：已通过的开放工签下发类型、签证到期日与通过时刻，渲染恰好两行", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity({
      workRights: {
        type: "open_work_visa",
        visaExpiresOn: "2027-06-30",
        visaNumber: "VZ2760E2E",
      },
    });

    const data = await loadDetail("general");

    expect(data.identity.workRights).toEqual({
      type: "open_work_visa",
      visaExpiresOn: "2027-06-30",
      reviewedAt: new Date("2026-12-02T00:00:00.000Z"),
    });
    const html = renderIdentity(data);
    expect(html.match(/data-testid="operator-worker-work-rights-type"/g)).toHaveLength(1);
    expect(html).toContain("Open work visa that allows self-employment");
    expect(html.match(/data-testid="operator-worker-visa-expires-on"/g)).toHaveLength(1);
    expect(html).toContain("30 Jun 2027");
  });

  it("工作权利（#2760）：公民下发类型，没有签证到期日", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity({ workRights: { type: "citizen" } });

    const data = await loadDetail("general");

    expect(data.identity.workRights).toEqual({
      type: "citizen",
      visaExpiresOn: null,
      reviewedAt: new Date("2026-12-02T00:00:00.000Z"),
    });
  });

  it("工作权利（#2760）：待审核的开放工签下发类型，没有到期日与审核时间", async () => {
    await seedWorkers(state.repo!);
    await seedPendingIdentity("passport", "open_work_visa");

    const data = await loadDetail("general");

    expect(data.identity.status).toBe("pending");
    expect(data.identity.workRights).toEqual({
      type: "open_work_visa",
      visaExpiresOn: null,
      reviewedAt: null,
    });
  });

  it("工作权利（#2760）：已驳回的开放工签类型仍在，审核时间取驳回时刻，没有到期日", async () => {
    await seedWorkers(state.repo!);
    await seedRejectedIdentity(
      "iv-detail-r1",
      "Work rights proof is unreadable",
      new Date("2026-12-03T20:30:00Z"),
      "open_work_visa",
    );

    const data = await loadDetail("general");

    expect(data.identity.status).toBe("rejected");
    expect(data.identity.workRights).toEqual({
      type: "open_work_visa",
      visaExpiresOn: null,
      reviewedAt: new Date("2026-12-03T20:30:00Z"),
    });
  });

  it("隐私（#2760）：序列化后的 loader 结果与渲染出的 HTML 都不含签证号明文，也不含 Enc 键与密文串", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity({
      workRights: {
        type: "open_work_visa",
        visaExpiresOn: "2027-06-30",
        visaNumber: "VZ2760E2E",
      },
    });

    const data = await loadDetail("general");

    // 先断言两行确实下发并渲染了，否定断言才不会空过。
    expect(data.identity.workRights.type).toBe("open_work_visa");
    const serialized = JSON.stringify(lastLoaderData);
    const html = renderIdentity(data);
    expect(html).toContain("Open work visa that allows self-employment");
    expect(html).toContain("Visa expiry date");
    expect(html.match(/data-testid="operator-worker-work-rights-type"/g)).toHaveLength(1);
    for (const text of [serialized, html]) {
      expect(text).not.toContain("VZ2760E2E");
      expect(text).not.toContain("Enc");
      expect(text).not.toMatch(/v\d+:/);
    }
  });

  it("从未提交核验的 Worker：状态「未提交」，没有详情与标记，不报错", async () => {
    await seedWorkers(state.repo!);

    const data = await loadDetail("general");

    expect(data.identity.status).toBe("none");
    expect(data.identity.details).toBeNull();
    expect(data.identity.workRights).toEqual({
      type: null,
      visaExpiresOn: null,
      reviewedAt: null,
    });
    expect(data.identity.hold).toBeNull();
  });

  it("只有待审核记录：状态待审核，有证件详情，审核时间与驳回理由都是 null", async () => {
    await seedWorkers(state.repo!);
    await seedPendingIdentity();

    const data = await loadDetail("general");

    expect(data.identity.status).toBe("pending");
    expect(data.identity.details!.documentType).toBe("nz_driver_licence");
    expect(data.identity.details!.expiresOn).toBe("2031-06-30");
    expect(data.identity.details!.reviewedAtLabel).toBeNull();
    expect(data.identity.details!.rejectReason).toBeNull();
    expect(data.identity.details!.idPhotoSrc).not.toBeNull();
    expect(data.identity.details!.selfieSrc).not.toBeNull();
  });

  it("已驳回（en）：状态已驳回，下发驳回理由原文与本地化的审核时间", async () => {
    await seedWorkers(state.repo!);
    await seedRejectedIdentity("iv-detail-r1", "Photo is blurry", new Date("2026-12-03T20:30:00Z"));

    const data = await loadDetail("general");

    expect(data.identity.status).toBe("rejected");
    expect(data.identity.details!.rejectReason).toBe("Photo is blurry");
    expect(data.identity.details!.reviewedAtLabel).toBe("4 Dec 2026, 9:30 am");
    const html = renderIdentity(data);
    expect(html).toContain("Latest rejection reason");
    expect(html).toContain("Photo is blurry");
    expect(html).toContain("4 Dec 2026, 9:30 am");
  });

  it("已驳回（zh-CN）：审核时间按中文格式化，证件类型与标签是中文", async () => {
    await seedWorkers(state.repo!);
    await seedRejectedIdentity("iv-detail-r1", "证件照模糊", new Date("2026-12-03T20:30:00Z"));

    const data = await loadDetail("general", "zh-CN");

    expect(data.identity.details!.rejectReason).toBe("证件照模糊");
    expect(data.identity.details!.reviewedAtLabel).toBe(ZH_REJECTED_AT_LABEL);
    const html = renderIdentity(data);
    expect(html).toContain("已驳回");
    expect(html).toContain("新西兰驾照");
    expect(html).toContain("最近一次驳回理由");
    expect(html).toContain("证件照模糊");
    expect(html).toContain(ZH_REJECTED_AT_LABEL);
  });

  it("驳回后再提交并通过：状态已通过，仍带最近一次驳回理由，审核时间取较晚的通过时刻", async () => {
    await seedWorkers(state.repo!);
    await seedRejectedIdentity("iv-detail-r1", "Photo is blurry", new Date("2026-11-20T00:00:00Z"));
    await seedVerifiedIdentity();

    const data = await loadDetail("general");

    expect(data.identity.status).toBe("verified");
    expect(data.identity.details!.rejectReason).toBe("Photo is blurry");
    expect(data.identity.details!.reviewedAtLabel).toBe("2 Dec 2026, 1:00 pm");
  });

  it("通过后再提交被驳回：审核时间取较晚的驳回时刻，带驳回理由", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity();
    await seedRejectedIdentity("iv-detail-r2", "Expired document", new Date("2026-12-03T20:30:00Z"));

    const data = await loadDetail("general");

    expect(data.identity.details!.rejectReason).toBe("Expired document");
    expect(data.identity.details!.reviewedAtLabel).toBe("4 Dec 2026, 9:30 am");
  });

  it("已通过后重新提交待审核：状态仍是通过并带待复审，详情取最新一条，审核时间取通过的记录", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity();
    await seedPendingIdentity();

    const data = await loadDetail("general");

    expect(data.identity.status).toBe("verified");
    expect(data.identity.pendingResubmission).toBe(true);
    expect(data.identity.details!.documentType).toBe("nz_driver_licence");
    expect(data.identity.details!.expiresOn).toBe("2031-06-30");
    expect(data.identity.details!.reviewedAtLabel).toBe("2 Dec 2026, 1:00 pm");
  });

  it("已过期：状态已过期，审核时间照常下发", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity({ expiresOn: "2026-12-01" });

    const data = await loadDetail("general");

    expect(data.identity.status).toBe("expired");
    expect(data.identity.details!.reviewedAtLabel).toBe("2 Dec 2026, 1:00 pm");
  });

  it("证件照已删除：不下发证件照 src（渲染「已删除」），自拍照常下发", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity({ idPhotoDeleted: true });

    const data = await loadDetail("general");

    expect(data.identity.details!.idPhotoDeleted).toBe(true);
    expect(data.identity.details!.idPhotoSrc).toBeNull();
    expect(data.identity.details!.selfieSrc).toBe(`/photos/${DETAIL_SELFIE_REF}`);
  });

  it("假密文（种子数据同形）：页面照常，不解密所以 console 各级别一次都不调，密文与 Enc 键不下发", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentityWithFakeCiphertext();
    const consoleSpies = (
      ["log", "info", "warn", "error", "debug"] as const
    ).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));

    const data = await loadDetail("general");

    expect(data.identity.status).toBe("verified");
    for (const spy of consoleSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
    for (const spy of consoleSpies) {
      spy.mockRestore();
    }
    const serialized = JSON.stringify(lastLoaderData);
    expect(serialized).not.toContain("Enc");
    expect(serialized).not.toContain(LEGAL_NAME_ENC);
    expect(serialized).not.toContain(ID_NUMBER_ENC);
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

// ---- 银行账户区块（#2825，UAT R4 Q2 1/2）----------------------------------

// 明显的假账号（票面 Watch out：不写真实账号）。掩码（maskNzBankAccount）
// 只留银行码 31 与账号尾两位 48、后缀尾两位 05，完整账号与掩码没有长于
// 3 位的公共子串，「不含完整账号」的否定断言不会空过。
const DETAIL_BANK_FULL = "31-4782-9931548-705";
const DETAIL_BANK_MASKED = "31-••••-•••••48-05";
const DETAIL_BANK_NAME = "Serena Worker";

/** 给 WORKER_ID 存一条银行账户（掩码由 saveWorkerBankAccount 生成）。 */
async function seedBankAccount(): Promise<void> {
  await state.repo!.saveWorkerBankAccount(
    {
      userId: WORKER_ID,
      accountName: DETAIL_BANK_NAME,
      accountNumber: DETAIL_BANK_FULL,
    },
    new Date("2026-12-06T05:00:00Z"),
  );
}

describe("/operator/workers/:id loader：银行账户区块（#2825）", () => {
  it("general：有账户时下发户名、掩码与拼好的更新时间；完整账号与中段不在整份 .data 里", async () => {
    await seedWorkers(state.repo!);
    await seedBankAccount();

    const data = await loadDetail("general");

    expect(data.bankAccount).toEqual({
      accountName: DETAIL_BANK_NAME,
      accountNumberMasked: DETAIL_BANK_MASKED,
      updatedAtLabel: "6 Dec 2026, 6:00 pm",
    });
    // 先断言掩码在（目标存在），否定断言才不空过（#1101）：只有掩码，
    // 完整账号与被掩掉的中段都不在整份下发数据里（ADR 0015）。
    const serialized = JSON.stringify(lastLoaderData);
    expect(serialized).toContain(DETAIL_BANK_MASKED);
    expect(serialized).not.toContain(DETAIL_BANK_FULL);
    expect(serialized).not.toContain("9931548");
  });

  it("finance：同样放行、同样只下发掩码，页面与 .data 不含完整账号", async () => {
    await seedWorkers(state.repo!);
    await seedBankAccount();

    const data = await loadDetail("finance");

    expect(data.bankAccount).toEqual({
      accountName: DETAIL_BANK_NAME,
      accountNumberMasked: DETAIL_BANK_MASKED,
      updatedAtLabel: "6 Dec 2026, 6:00 pm",
    });
    const serialized = JSON.stringify(lastLoaderData);
    expect(serialized).toContain(DETAIL_BANK_MASKED);
    expect(serialized).not.toContain(DETAIL_BANK_FULL);
  });

  it("没填过银行账户：bankAccount 为 null", async () => {
    await seedWorkers(state.repo!);

    const data = await loadDetail("general");

    expect(data.bankAccount).toBeNull();
  });

  it("render（en）：有账户时卡片按元素各显示一次户名、掩码、更新时间，HTML 不含完整账号", async () => {
    await seedWorkers(state.repo!);
    await seedBankAccount();

    const data = await loadDetail("general");

    const html = renderBank(data);
    // 目标存在且唯一，否定断言才不空过（#1101）。
    expect(html.match(/data-testid="operator-worker-bank-account"/g)).toHaveLength(1);
    expect(html.match(/data-testid="operator-worker-bank-account-name"/g)).toHaveLength(1);
    expect(html.match(/data-testid="operator-worker-bank-account-number"/g)).toHaveLength(1);
    expect(html.match(/data-testid="operator-worker-bank-account-updated-at"/g)).toHaveLength(1);
    expect(html).toContain(DETAIL_BANK_NAME);
    expect(html).toContain(DETAIL_BANK_MASKED);
    expect(html).toContain("6 Dec 2026, 6:00 pm");
    expect(html).not.toContain(DETAIL_BANK_FULL);
    // 「未填写」的空态分支不渲染。
    expect(html.match(/data-testid="operator-worker-bank-account-empty"/g)).toBeNull();
  });

  it("render（zh-CN）：没填过显示「未填写银行账户」，卡片与掩码都不出现", async () => {
    await seedWorkers(state.repo!);

    const data = await loadDetail("general", "zh-CN");

    const html = renderBank(data);
    expect(html.match(/data-testid="operator-worker-bank-account-empty"/g)).toHaveLength(1);
    expect(html).toContain("未填写银行账户");
    // 有账户的卡片与掩码都不出现（先确认空态目标唯一，否定断言不空过）。
    expect(html.match(/data-testid="operator-worker-bank-account"/g)).toBeNull();
  });
});

// ---- Credential 区块（#2827，UAT R4 Q2 2/2）------------------------------

// 执照号与照片 ref 故意起可识别的名字：先断言它们在库里（目标存在），
// 再断言不在整份下发数据里，否定断言才不空过（#1101）。
const DETAIL_CREDENTIAL_LICENCE = "EW 2827 secret";
const DETAIL_CREDENTIAL_PHOTO_REF = "photo-secret-ref-2827";

/** 五种状态各一条（状态由 credentialState 在读取时判定，expiresAt 按
    NOW＝2026-12-11T05:00:00Z 摆）：pending / rejected 无 expiresAt，
    valid 在 30 天提醒窗口外，expiringSoon 在窗口内，expired 已过。 */
async function seedDetailCredentials(repo: InMemoryRepository): Promise<void> {
  const seed = (overrides: {
    id: string;
    typeId: string;
    status: "pending" | "verified" | "rejected";
    expiresAt?: Date;
  }) =>
    repo.createWorkerCredential({
      workerId: WORKER_ID,
      licenceNumber: DETAIL_CREDENTIAL_LICENCE,
      photoRef: DETAIL_CREDENTIAL_PHOTO_REF,
      submittedAt: new Date("2026-12-01T00:00:00Z"),
      ...overrides,
    });
  await seed({ id: "cred-2827-pending", typeId: "electrician", status: "pending" });
  await seed({ id: "cred-2827-rejected", typeId: "plumber", status: "rejected" });
  // 2027-06-20 的次日 NZ 00:00（冬令时 UTC+12）：距今 190+ 天，提醒窗口外。
  await seed({
    id: "cred-2827-valid",
    typeId: "gasfitter",
    status: "verified",
    expiresAt: new Date("2027-06-19T12:00:00Z"),
  });
  // 最后有效日 2026-12-19 的次日 NZ 00:00（夏令时 UTC+13）：距今 8 天，
  // 提醒窗口内。
  await seed({
    id: "cred-2827-expiring",
    typeId: "police-vetting",
    status: "verified",
    expiresAt: new Date("2026-12-19T11:00:00Z"),
  });
  await seed({
    id: "cred-2827-expired",
    typeId: "public-liability",
    status: "verified",
    expiresAt: new Date("2026-12-04T11:00:00Z"),
  });
}

/** loader 下发的行，掐掉 id（造数用随机/固定 id，断言只看展示三元组）。 */
function credentialTriples(data: LoaderData): Array<
  [string, string, string | null]
> {
  return data.credentials.map((row) => [row.typeName, row.state, row.expiresOn]);
}

describe("/operator/workers/:id loader：Credential 区块（#2827）", () => {
  it("general：五种状态各一条，类型名、状态与到期日与 Worker 自己的口径一致", async () => {
    await seedWorkers(state.repo!);
    await seedDetailCredentials(state.repo!);

    const data = await loadDetail("general");

    // listWorkerCredentials 按插入顺序：pending、rejected、valid、
    // expiringSoon、expired。到期日是「Operator 填的那一天」（credential-
    // display 的退 1 毫秒口径），pending / rejected 没有（null）。
    expect(credentialTriples(data)).toEqual([
      ["Licensed Electrician", "pending", null],
      ["Licensed Plumber", "rejected", null],
      ["Licensed Gasfitter", "valid", "2027-06-19"],
      ["Police Vetting", "expiringSoon", "2026-12-19"],
      ["Public Liability Insurance", "expired", "2026-12-04"],
    ]);
  });

  it("finance：同样放行、同样下发三元组", async () => {
    await seedWorkers(state.repo!);
    await seedDetailCredentials(state.repo!);

    const data = await loadDetail("finance");

    expect(credentialTriples(data)).toEqual([
      ["Licensed Electrician", "pending", null],
      ["Licensed Plumber", "rejected", null],
      ["Licensed Gasfitter", "valid", "2027-06-19"],
      ["Police Vetting", "expiringSoon", "2026-12-19"],
      ["Public Liability Insurance", "expired", "2026-12-04"],
    ]);
  });

  it("没有任何 Credential：credentials 为空数组", async () => {
    await seedWorkers(state.repo!);

    const data = await loadDetail("general");

    expect(data.credentials).toEqual([]);
  });

  it("执照号与照片 ref 在库里、不在整份 .data 里（白名单映射）", async () => {
    await seedWorkers(state.repo!);
    await seedDetailCredentials(state.repo!);

    // 目标存在：先断言执照号 / photoRef 确实写进了库。
    const inDb = await state.repo!.listWorkerCredentials(WORKER_ID);
    expect(inDb).toHaveLength(5);
    expect(inDb.every((row) => row.licenceNumber === DETAIL_CREDENTIAL_LICENCE)).toBe(true);
    expect(inDb.every((row) => row.photoRef === DETAIL_CREDENTIAL_PHOTO_REF)).toBe(true);

    const data = await loadDetail("general");

    // 正向目标也在：类型名确实下发了（区块有内容），执照号与照片 ref 不在。
    const serialized = JSON.stringify(lastLoaderData);
    expect(serialized).toContain("Licensed Electrician");
    expect(serialized).not.toContain(DETAIL_CREDENTIAL_LICENCE);
    expect(serialized).not.toContain(DETAIL_CREDENTIAL_PHOTO_REF);
    // 行上没有 licenceNumber / photoRef / rejectReason / reviewedBy 键。
    expect(data.credentials[0]!.state).toBeDefined();
    expect(Object.keys(data.credentials[0]!).sort()).toEqual([
      "expiresOn",
      "id",
      "state",
      "typeName",
    ]);
  });
});

// ---- 工作权利证明文件（#2825，UAT R4 Q2 1/2）------------------------------

const DETAIL_PROOF_REF = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

describe("/operator/workers/:id loader：工作权利证明文件（#2825）", () => {
  it("记录带证明且未删：workRightsProofSrc 是 /photos/<ref>", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity({ workRightsProofRef: DETAIL_PROOF_REF });

    const data = await loadDetail("general");

    expect(data.identity.details!.workRightsProofDeleted).toBe(false);
    expect(data.identity.details!.workRightsProofSrc).toBe(
      `/photos/${DETAIL_PROOF_REF}`,
    );
  });

  it("证明已按保留期删除：deleted 为 true、src 为 null（删除只写时间戳不清 ref，同证件照口径）", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity({
      workRightsProofRef: DETAIL_PROOF_REF,
      workRightsProofDeleted: true,
    });

    const data = await loadDetail("general");

    expect(data.identity.details!.workRightsProofDeleted).toBe(true);
    expect(data.identity.details!.workRightsProofSrc).toBeNull();
  });

  it("ref 形状不合格（种子占位值）：按没有证明处理，不显示「已删除」", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity({ workRightsProofRef: "seed-proof-placeholder" });

    const data = await loadDetail("general");

    expect(data.identity.details!.workRightsProofDeleted).toBe(false);
    expect(data.identity.details!.workRightsProofSrc).toBeNull();
    const html = renderIdentity(data);
    expect(
      html.match(/data-testid="operator-worker-identity-work-rights-proof/g),
    ).toBeNull();
  });

  it("没上传证明：两个字段都是空，整行不渲染", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity();

    const data = await loadDetail("general");

    expect(data.identity.details!.workRightsProofDeleted).toBe(false);
    expect(data.identity.details!.workRightsProofSrc).toBeNull();
    const html = renderIdentity(data);
    expect(
      html.match(/data-testid="operator-worker-identity-work-rights-proof/g),
    ).toBeNull();
  });

  it("render（en）：有证明时按元素渲染可点开的图片，alt 是完整文案", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity({ workRightsProofRef: DETAIL_PROOF_REF });

    const data = await loadDetail("general");

    const html = renderIdentity(data);
    // 图片恰好一张，链接指向 /photos/<ref>；「已删除」分支不渲染。
    expect(
      html.match(/data-testid="operator-worker-identity-work-rights-proof"/g),
    ).toHaveLength(1);
    expect(html).toContain(`href="/photos/${DETAIL_PROOF_REF}"`);
    expect(html).toContain("Work rights proof submitted by the Worker");
    expect(
      html.match(
        /data-testid="operator-worker-identity-work-rights-proof-deleted"/g,
      ),
    ).toBeNull();
  });

  it("render（zh-CN）：已删除显示「工作权利证明已删除」，图片不渲染", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity({
      workRightsProofRef: DETAIL_PROOF_REF,
      workRightsProofDeleted: true,
    });

    const data = await loadDetail("general", "zh-CN");

    const html = renderIdentity(data);
    expect(
      html.match(
        /data-testid="operator-worker-identity-work-rights-proof-deleted"/g,
      ),
    ).toHaveLength(1);
    expect(html).toContain("工作权利证明已删除");
    expect(
      html.match(/data-testid="operator-worker-identity-work-rights-proof"/g),
    ).toBeNull();
  });

  it("render（en）：已删除显示「Work rights proof deleted」，图片不渲染", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity({
      workRightsProofRef: DETAIL_PROOF_REF,
      workRightsProofDeleted: true,
    });

    const data = await loadDetail("general");

    const html = renderIdentity(data);
    expect(
      html.match(
        /data-testid="operator-worker-identity-work-rights-proof-deleted"/g,
      ),
    ).toHaveLength(1);
    expect(html).toContain("Work rights proof deleted");
    expect(
      html.match(/data-testid="operator-worker-identity-work-rights-proof"/g),
    ).toBeNull();
  });
});

describe("/operator/workers/:id loader：身份核验查库次数固定", () => {
  it("五个核验方法与证明查询、getWorkerBankAccount、Credential 查询各 1 次、getUsersByIds 仍 1 次；记录加多、有驳回、有无 hold 都不变", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity();
    // Credential 区块（#2827）先放三条，验证次数不随条数增长。
    await state.repo!.createWorkerCredential({
      id: "cred-count-1",
      workerId: WORKER_ID,
      typeId: "electrician",
      licenceNumber: "COUNT 1",
      photoRef: "photo-count-ref-1",
      status: "pending",
      submittedAt: new Date("2026-12-01T00:00:00Z"),
    });
    await state.repo!.createWorkerCredential({
      id: "cred-count-2",
      workerId: WORKER_ID,
      typeId: "plumber",
      licenceNumber: "COUNT 2",
      photoRef: "photo-count-ref-2",
      status: "verified",
      expiresAt: new Date("2027-06-19T12:00:00Z"),
      submittedAt: new Date("2026-12-01T01:00:00Z"),
    });
    await state.repo!.createWorkerCredential({
      id: "cred-count-3",
      workerId: WORKER_ID,
      typeId: "gasfitter",
      licenceNumber: "COUNT 3",
      photoRef: "photo-count-ref-3",
      status: "rejected",
      submittedAt: new Date("2026-12-01T02:00:00Z"),
    });
    const cookie = await loginOperator(commitLogin, "general");

    // 造数的调用不计入：跑 loader 之前换上 proxy，跑完断言调用表。
    const countedRepo = countingProxy(state.repo!);
    state.repo = countedRepo.proxy;
    const countedStore = countingProxy(state.identityStore!);
    state.identityStore = countedStore.proxy;

    await route.loader(loaderArgs({ Cookie: cookie }));

    expect(countedStore.calls.latestFor).toBe(1);
    expect(countedStore.calls.latestVerifiedFor).toBe(1);
    expect(countedStore.calls.latestRejectedFor).toBe(1);
    expect(countedStore.calls.retentionHoldFor).toBe(1);
    expect(countedStore.calls.undeletedIdPhotosFor).toBe(1);
    // 工作权利证明（#2825）与银行账户也是固定各 1 次，不随记录数增长。
    expect(countedStore.calls.undeletedWorkRightsProofsFor).toBe(1);
    expect(countedRepo.calls.getWorkerBankAccount).toBe(1);
    // Credential 区块（#2827）：记录与类型各 1 次，不逐条查类型。
    expect(countedRepo.calls.listWorkerCredentials).toBe(1);
    expect(countedRepo.calls.listCredentialTypes).toBe(1);
    // 头像照旧走 currentAvatarRef，也是固定 1 次。
    expect(countedStore.calls.currentAvatarRef).toBe(1);
    expect(countedRepo.calls.getUsersByIds).toBe(1);

    // 记录从 1 条加到 4 条（一条驳回、pending 审成 verified、再提交一条
    // pending），并设置「调查中」标记；Credential 再加一条：次数不变。
    await seedRejectedIdentity("iv-detail-r1", "Photo is blurry", new Date("2026-12-05T00:00:00Z"));
    await seedPendingIdentity();
    await state.repo!.createWorkerCredential({
      id: "cred-count-4",
      workerId: WORKER_ID,
      typeId: "public-liability",
      licenceNumber: "COUNT 4",
      photoRef: "photo-count-ref-4",
      status: "verified",
      expiresAt: new Date("2026-12-19T11:00:00Z"),
      submittedAt: new Date("2026-12-01T03:00:00Z"),
    });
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
    expect(countedStore.calls.latestRejectedFor).toBe(1);
    expect(countedStore.calls.retentionHoldFor).toBe(1);
    expect(countedStore.calls.undeletedIdPhotosFor).toBe(1);
    expect(countedStore.calls.undeletedWorkRightsProofsFor).toBe(1);
    expect(countedRepo.calls.getWorkerBankAccount).toBe(1);
    // Credential 加到 4 条后次数仍是各 1 次。
    expect(countedRepo.calls.listWorkerCredentials).toBe(1);
    expect(countedRepo.calls.listCredentialTypes).toBe(1);
    expect(countedStore.calls.currentAvatarRef).toBe(1);
    expect(countedRepo.calls.getUsersByIds).toBe(1);

    // 清掉标记（回到无 hold）：次数同样不变。
    await state.identityStore!.clearRetentionHold(WORKER_ID);
    countedStore.reset();
    countedRepo.reset();

    await route.loader(loaderArgs({ Cookie: cookie }));

    expect(countedStore.calls.retentionHoldFor).toBe(1);
    expect(countedStore.calls.undeletedWorkRightsProofsFor).toBe(1);
    expect(countedRepo.calls.getWorkerBankAccount).toBe(1);
    expect(countedRepo.calls.listWorkerCredentials).toBe(1);
    expect(countedRepo.calls.listCredentialTypes).toBe(1);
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

// 法定姓名与证件号码在 Operator 页面都不下发（2026-12-23 拍板，ADR
// 0021：明文目前只在审核页录入时出现）：详情页、列表页与审核队列页的
// loader 结果都不含明文与 Enc 键。
describe("身份核验隐私：Operator 页面都不下发法定姓名与证件号码", () => {
  it("详情页、/operator/workers 列表与 /operator/identity 队列的 loader 结果不含明文法定姓名与证件号码", async () => {
    await seedWorkers(state.repo!);
    await seedVerifiedIdentity();

    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    // 详情页同样不含明文（先断言区块确实下发了）。
    const detail = (await route.loader(loaderArgs({ Cookie: cookie }))) as LoaderData;
    expect(detail.identity.status).toBe("verified");
    const detailSerialized = JSON.stringify(detail);
    expect(detailSerialized).not.toContain("Serena Worker");
    expect(detailSerialized).not.toContain("E1234567");
    expect(detailSerialized).not.toContain("Enc");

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

// 「调查中，暂停删除」标记的 action 契约（#2650，15c/15）：写前依次挡下
// 跨站 POST、非 Operator（未登录 302、Worker / Requester 403）、未知
// intent、形状非法的 id、不存在或不是 Worker（统一 404），被挡时 hold
// 不变；原因必填，校验失败 400 落到原因字段；general / finance 两档都
// 放行（不传 permission，ADR 0006）。InMemory store 不校验 workerId，
// 被挡用例用计数代理断言 Store 的 set / clear 调用 0 次；原因可能含个
// 人信息（ADR 0021），console spy 断言不进日志。
describe("/operator/workers/:id action：调查中标记", () => {
  function actionArgs(
    body: BodyInit | FormData,
    id = WORKER_ID,
    headers: Record<string, string> = {},
  ): Route.ActionArgs {
    return {
      request: new Request(`http://x/operator/workers/${id}`, {
        method: "post",
        body: body as BodyInit,
        headers: { Origin: "http://x", ...headers },
      }),
      context: {},
      params: { id },
    } as Route.ActionArgs;
  }

  /** 标记表单：intent=set + 原因（不传 reason 时整个键都不带）。 */
  function setForm(reason?: string): FormData {
    const form = new FormData();
    form.set("intent", "set");
    if (reason !== undefined) {
      form.set("reason", reason);
    }
    return form;
  }

  function clearForm(): FormData {
    const form = new FormData();
    form.set("intent", "clear");
    return form;
  }

  /** 先放一个已知的 hold，挡下用例断言它原样还在。 */
  async function seedHold(): Promise<void> {
    await state.identityStore!.setRetentionHold(WORKER_ID, {
      reason: "Original hold",
      by: "operator-a",
      at: new Date("2026-12-09T05:00:00Z"),
    });
  }

  async function currentHold() {
    return state.identityStore!.retentionHoldFor(WORKER_ID);
  }

  it("未登录 POST：302 到登录页，hold 不变", async () => {
    const { route } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedHold();

    const caught = await catchThrown(() => route.action(actionArgs(setForm("x"))));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fworkers%2Fworker-2",
    );
    expect((await currentHold())?.reason).toBe("Original hold");
  });

  it("Worker / Requester 登录 POST（页面与 .data）：403，hold 不变", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await seedHold();

    for (const userId of [WORKER_ID, "requester-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      for (const id of [WORKER_ID, `${WORKER_ID}.data`]) {
        const caught = await catchThrown(() =>
          route.action(actionArgs(setForm("x"), id, { Cookie: cookie })),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      }
    }
    expect((await currentHold())?.reason).toBe("Original hold");
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it.each(["general", "finance"] as const)(
    "%s Operator 标记：302 回详情页，hold 记录 trim 后的原因、登录 Operator 与当前时刻",
    async (operatorPermission) => {
      const { route, commitLogin } = await loadRoute();
      await seedWorkers(state.repo!);
      const cookie = await loginOperator(commitLogin, operatorPermission);

      const response = (await route.action(
        actionArgs(setForm("  Dispute under investigation  "), WORKER_ID, {
          Cookie: cookie,
        }),
      )) as Response;

      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe(
        `/operator/workers/${WORKER_ID}`,
      );
      expect(await currentHold()).toEqual({
        reason: "Dispute under investigation",
        by: "operator-test",
        at: NOW,
      });
    },
  );

  it("标记后 loader 下发标记人、拼好的时间与原因；取消后 hold 回 null", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    await route.action(actionArgs(setForm("Dispute under investigation"), WORKER_ID, { Cookie: cookie }));
    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;
    expect(data.identity.hold).toEqual({
      reason: "Dispute under investigation",
      operatorName: "operator-test",
      atLabel: "11 Dec 2026, 6:00 pm",
    });

    // 取消：clear 不需要 reason，带了也不看；hold 回 null，页面不再下发。
    await route.action(actionArgs(clearForm(), WORKER_ID, { Cookie: cookie }));
    expect(await currentHold()).toBeNull();
    const after = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;
    expect(after.identity.hold).toBeNull();
  });

  it("再次标记覆盖原有 hold（原因、标记人、时刻都换成本次的）", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedHold();
    const cookie = await loginOperator(commitLogin, "general");

    await route.action(actionArgs(setForm("Updated hold"), WORKER_ID, { Cookie: cookie }));

    expect(await currentHold()).toEqual({
      reason: "Updated hold",
      by: "operator-test",
      at: NOW,
    });
  });

  it("权限列脏值的 Operator：放行（按最小权限处理，ADR 0006），hold 正常写入", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin);
    const repo = state.repo!;
    const getUser = repo.getUser.bind(repo);
    vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
      const user = await getUser(id);
      return user === undefined
        ? user
        : { ...user, operatorPermission: "admin" as never };
    });

    const response = (await route.action(
      actionArgs(setForm("Dirty permission"), WORKER_ID, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    expect((await currentHold())?.by).toBe("operator-test");
  });

  it("未知 intent（大小写变体 / 空串 / 缺键 / 重复键 / 其他值）：400，hold 不变", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedHold();
    const cookie = await loginOperator(commitLogin, "general");

    const forms: FormData[] = [];
    for (const intent of ["Set", "", "delete", " set"]) {
      const form = new FormData();
      form.set("intent", intent);
      form.set("reason", "x");
      forms.push(form);
    }
    const missing = new FormData();
    missing.set("reason", "x");
    forms.push(missing);
    const duplicated = new FormData();
    duplicated.append("intent", "set");
    duplicated.append("intent", "clear");
    duplicated.append("reason", "x");
    forms.push(duplicated);

    for (const form of forms) {
      const result = (await route.action(
        actionArgs(form, WORKER_ID, { Cookie: cookie }),
      )) as { init: ResponseInit };
      expect(result.init.status).toBe(400);
    }
    expect((await currentHold())?.reason).toBe("Original hold");
  });

  it("形状非法的 id（非 ASCII 近形、超长串）：404，Store 的 set / clear 调用 0 次", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");
    const countedStore = countingProxy(state.identityStore!);
    state.identityStore = countedStore.proxy;

    for (const id of ["／／evil.com", "a".repeat(200)]) {
      const caught = await catchThrown(() =>
        route.action(actionArgs(setForm("x"), id, { Cookie: cookie })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    }

    expect(countedStore.calls.setRetentionHold).toBeUndefined();
    expect(countedStore.calls.clearRetentionHold).toBeUndefined();
  });

  it("不存在或角色不是 worker 的用户：404，Store 的 set / clear 调用 0 次", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await loginOperator(commitLogin, "general");
    const countedStore = countingProxy(state.identityStore!);
    state.identityStore = countedStore.proxy;

    for (const id of ["worker-does-not-exist", "requester-1"]) {
      for (const form of [setForm("x"), clearForm()]) {
        const caught = await catchThrown(() =>
          route.action(actionArgs(form, id, { Cookie: cookie })),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      }
    }

    expect(countedStore.calls.setRetentionHold).toBeUndefined();
    expect(countedStore.calls.clearRetentionHold).toBeUndefined();
  });

  it("原因缺失 / 空串 / 只有空白 / 重复键：400 reasonError=required，hold 不变", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedHold();
    const cookie = await loginOperator(commitLogin, "general");

    for (const reason of [undefined, "", "   ", "\t \n"]) {
      const result = (await route.action(
        actionArgs(setForm(reason), WORKER_ID, { Cookie: cookie }),
      )) as { init: ResponseInit; data: unknown };
      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({ reasonError: "required" });
    }
    // 重复键（FormData 里两个 reason）：singleString 按 null 处理，同样 required。
    // 重复键（FormData append 两个 reason）：singleString 按 null 处理，同样 required。
    const duplicated = new FormData();
    duplicated.set("intent", "set");
    duplicated.append("reason", "first");
    duplicated.append("reason", "second");
    const result = (await route.action(
      actionArgs(duplicated, WORKER_ID, { Cookie: cookie }),
    )) as { init: ResponseInit; data: unknown };
    expect(result.init.status).toBe(400);
    expect(result.data).toEqual({ reasonError: "required" });

    expect((await currentHold())?.reason).toBe("Original hold");
  });

  it("原因带 NUL 控制字符：400 invalidCharacters；超过 500 字符：400 tooLong；hold 不变", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedHold();
    const cookie = await loginOperator(commitLogin, "general");

    const nul = (await route.action(
      actionArgs(setForm("Dispute\u0000case"), WORKER_ID, { Cookie: cookie }),
    )) as { init: ResponseInit; data: unknown };
    expect(nul.init.status).toBe(400);
    expect(nul.data).toEqual({ reasonError: "invalidCharacters" });

    const tooLong = (await route.action(
      actionArgs(setForm("a".repeat(501)), WORKER_ID, { Cookie: cookie }),
    )) as { init: ResponseInit; data: unknown };
    expect(tooLong.init.status).toBe(400);
    expect(tooLong.data).toEqual({ reasonError: "tooLong" });

    expect((await currentHold())?.reason).toBe("Original hold");
  });

  it("原因不进日志：成功与失败路径 console 各级别一次都不调", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");
    const REASON = "Worker disputes photo deletion, case 2026-1204";
    const spies = ["log", "info", "warn", "error", "debug"].map((method) =>
      vi.spyOn(console, method as "log").mockImplementation(() => {}),
    );

    await route.action(actionArgs(setForm(REASON), WORKER_ID, { Cookie: cookie }));
    // 失败路径同样不落日志：带 NUL 的原因 400，hold 保持第一次的值。
    await route.action(
      actionArgs(setForm(`x\u0000${REASON}`), WORKER_ID, { Cookie: cookie }),
    );

    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
    expect((await currentHold())?.reason).toBe(REASON);
  });

  it("跨站 POST（外站 Origin / Origin: null / 只带外站 Referer / 无来源头）：403，hold 不变，无 Set-Cookie", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedHold();
    const cookie = await loginOperator(commitLogin, "general");

    const evilOrigin = await catchThrown(() =>
      route.action(
        actionArgs(setForm("x"), WORKER_ID, {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );
    expect(evilOrigin).toBeInstanceOf(Response);
    const response = evilOrigin as Response;
    expect(response.status).toBe(403);
    expect(response.headers.get("Set-Cookie")).toBeNull();

    const nullOrigin = await catchThrown(() =>
      route.action(
        actionArgs(setForm("x"), WORKER_ID, {
          Cookie: cookie,
          Origin: "null",
        }),
      ),
    );
    expect((nullOrigin as Response).status).toBe(403);

    const refererOnly = setForm("x");
    const refererCaught = await catchThrown(() =>
      route.action({
        request: new Request(`http://x/operator/workers/${WORKER_ID}`, {
          method: "post",
          body: refererOnly,
          headers: {
            Cookie: cookie,
            Referer: "https://evil.example/attack",
          },
        }),
        context: {},
        params: { id: WORKER_ID },
      } as Route.ActionArgs),
    );
    expect((refererCaught as Response).status).toBe(403);

    const noSource = setForm("x");
    const noSourceCaught = await catchThrown(() =>
      route.action({
        request: new Request(`http://x/operator/workers/${WORKER_ID}`, {
          method: "post",
          body: noSource,
          headers: { Cookie: cookie },
        }),
        context: {},
        params: { id: WORKER_ID },
      } as Route.ActionArgs),
    );
    expect((noSourceCaught as Response).status).toBe(403);

    expect((await currentHold())?.reason).toBe("Original hold");
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).total).toBe(0);
  });
});

describe("/operator/workers/:id action：调查中标记的审计（#3100）", () => {
  function actionArgs(
    body: BodyInit | FormData,
    id = WORKER_ID,
    headers: Record<string, string> = {},
  ): Route.ActionArgs {
    return {
      request: new Request(`http://x/operator/workers/${id}`, {
        method: "post",
        body: body as BodyInit,
        headers: { Origin: "http://x", ...headers },
      }),
      context: {},
      params: { id },
    } as Route.ActionArgs;
  }

  function setForm(reason: string): FormData {
    const form = new FormData();
    form.set("intent", "set");
    form.set("reason", reason);
    return form;
  }

  function clearForm(): FormData {
    const form = new FormData();
    form.set("intent", "clear");
    return form;
  }

  async function auditRows() {
    const page = await state.audit!.list({}, { page: 1, pageSize: 50 });
    return { page, rows: page.rows };
  }

  it("标记成功：写恰好一条审计，操作人是登录 Operator、主体与对象都是该 Worker、平台范围、原因是 trim 后落库的那份", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs(setForm("  Dispute under investigation  "), WORKER_ID, {
        Cookie: cookie,
      }),
    )) as Response;

    expect(response.status).toBe(302);
    const { page, rows } = await auditRows();
    expect(page.total).toBe(1);
    expect(rows[0]!.actor).toEqual({ kind: "user", userId: "operator-test" });
    expect(rows[0]!.action).toBe("retentionHold.set");
    expect(rows[0]!.subject).toEqual({ type: "user", id: WORKER_ID });
    expect(rows[0]!.object).toEqual({ type: "retentionHold", id: WORKER_ID });
    expect(rows[0]!.scopeOrganizationId).toBeNull();
    expect(rows[0]!.reason).toBe("Dispute under investigation");
    expect(rows[0]!.occurredAt).toEqual(NOW);
  });

  it("取消成功：写恰好一条 retentionHold.clear 审计、无理由；标记 + 取消之后两条都在，clear 那条仍查得到操作人与 workerId（取消是硬删，审计是唯一留痕）", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    await route.action(
      actionArgs(setForm("Dispute under investigation"), WORKER_ID, {
        Cookie: cookie,
      }),
    );
    const response = (await route.action(
      actionArgs(clearForm(), WORKER_ID, { Cookie: cookie }),
    )) as Response;
    expect(response.status).toBe(302);
    // hold 已硬删，但审计里仍有两条。
    expect(await state.identityStore!.retentionHoldFor(WORKER_ID)).toBeNull();

    const { page, rows } = await auditRows();
    expect(page.total).toBe(2);
    const clear = rows.find((row) => row.action === "retentionHold.clear")!;
    expect(clear).toBeDefined();
    expect(clear.actor).toEqual({ kind: "user", userId: "operator-test" });
    expect(clear.subject).toEqual({ type: "user", id: WORKER_ID });
    expect(clear.object).toEqual({ type: "retentionHold", id: WORKER_ID });
    expect(clear.scopeOrganizationId).toBeNull();
    expect(clear.reason).toBeNull();
    // set 那条不受取消影响，原因仍在。
    const set = rows.find((row) => row.action === "retentionHold.set")!;
    expect(set.reason).toBe("Dispute under investigation");
  });

  it("被挡不写审计：原因校验失败（400）、目标不是 Worker（404）", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    // 存在但不是 Worker：统一 404，这里显式建一个 Requester 走这一支。
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await loginOperator(commitLogin, "general");

    const badReason = (await route.action(
      actionArgs(setForm("bad\u0000reason"), WORKER_ID, { Cookie: cookie }),
    )) as { init: ResponseInit };
    expect(badReason.init.status).toBe(400);

    const notWorker = await catchThrown(() =>
      route.action(
        actionArgs(clearForm(), "requester-1", { Cookie: cookie }),
      ),
    );
    expect((notWorker as { init?: ResponseInit }).init?.status).toBe(404);

    const { page } = await auditRows();
    expect(page.total).toBe(0);
  });
});
