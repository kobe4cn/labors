// Worker Ban 命令层测试（#1938，GLOSSARY「Ban」）：理由与到期时间的
// 校验（恶意输入用例集）、目标必须是 Worker 账号、重复下 Ban / 未 Ban
// 解除的可区分错误。存储层行为（并发恰好一次成功、已到期可再 Ban、
// 事件按 seq 升序）在 #1937 的仓库契约与两侧测试里。

import { describe, expect, it, vi } from "vitest";

import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../../test/malicious-inputs";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "../fakes";
import { createMarketplaceContext } from "./context";
import {
  WorkerBanError,
  createWorkerBanCommands,
  parseBanExpiresAt,
  parseBanReason,
} from "./worker-ban";

const NOW = new Date("2026-12-13T08:00:00.000Z");
const REASON = "Repeated no-shows after check-in";

function setup(notifier: FakeNotifier = new FakeNotifier()) {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  const workerBan = createWorkerBanCommands(
    createMarketplaceContext({
      clock,
      repo,
      payments: new FakePaymentGateway(),
      notifier,
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
    }),
  );
  return { clock, repo, notifier, workerBan };
}

/** 建一个 Worker 账号（setup 的 repo 里没有用户，命令层要先查到角色）。 */
async function seedWorker(
  repo: InMemoryRepository,
  id = "worker-1",
  phone = "+64210000002",
) {
  await repo.createUser({ id, phone, role: "worker" });
}

async function seedRequester(repo: InMemoryRepository, id: string) {
  await repo.createUser({ id, phone: `+6421999${id.slice(-1)}01`, role: "requester" });
}

describe("banWorker：理由校验", () => {
  it("合法理由：写一条 ban 事件，理由原样保存，返回带 workerId 的写入结果", async () => {
    const { clock, repo, notifier, workerBan } = setup();
    await seedWorker(repo);
    const expiresAt = new Date(NOW.getTime() + 7 * 24 * 60 * 60_000);

    const result = await workerBan.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: REASON,
      expiresAt,
    });

    expect(result).toEqual({
      workerId: "worker-1",
      action: "ban",
      operatorId: "operator-1",
      reason: REASON,
      expiresAt,
      at: NOW,
    });
    const events = await repo.listWorkerBanEvents("worker-1");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      workerId: "worker-1",
      action: "ban",
      operatorId: "operator-1",
      reason: REASON,
      expiresAt,
      at: NOW,
    });
    // 恰好一条 workerBanned 站内通知，事件不带业务数据（#27）。
    expect(notifier.items).toHaveLength(1);
    expect(notifier.items[0]).toMatchObject({ userId: "worker-1" });
    expect(notifier.items[0].event).toEqual({ kind: "workerBanned" });
  });

  it("expiresAt 传 null：不设到期（持续到解除），事件里 expiresAt 为 null", async () => {
    const { repo, workerBan } = setup();
    await seedWorker(repo);

    const result = await workerBan.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: REASON,
      expiresAt: null,
    });

    expect(result.expiresAt).toBeNull();
    expect((await repo.listWorkerBanEvents("worker-1"))[0].expiresAt).toBeNull();
  });

  it.each(controlChars)(
    "理由 × 控制字符（$label）：invalid_reason，不写事件、不发通知",
    async ({ value }) => {
      const { repo, notifier, workerBan } = setup();
      await seedWorker(repo);
      await expect(
        workerBan.banWorker({
          workerId: "worker-1",
          operatorId: "operator-1",
          reason: value,
          expiresAt: null,
        }),
      ).rejects.toMatchObject({ code: "invalid_reason" });
      expect(await repo.listWorkerBanEvents("worker-1")).toHaveLength(0);
      expect(notifier.items).toHaveLength(0);
    },
  );

  it.each(emptyAndLong)(
    "理由 × 空 / 空白 / 超长（$label）：invalid_reason，不写事件、不发通知",
    async ({ value }) => {
      const { repo, notifier, workerBan } = setup();
      await seedWorker(repo);
      await expect(
        workerBan.banWorker({
          workerId: "worker-1",
          operatorId: "operator-1",
          reason: value,
          expiresAt: null,
        }),
      ).rejects.toMatchObject({ code: "invalid_reason" });
      expect(await repo.listWorkerBanEvents("worker-1")).toHaveLength(0);
      expect(notifier.items).toHaveLength(0);
    },
  );

  it.each(nonStrings)(
    "理由 × 非字符串（$label）：invalid_reason，不抛 TypeError、不发通知",
    async ({ value }) => {
      const { repo, notifier, workerBan } = setup();
      await seedWorker(repo);
      await expect(
        workerBan.banWorker({
          workerId: "worker-1",
          operatorId: "operator-1",
          reason: value,
          expiresAt: null,
        }),
      ).rejects.toMatchObject({ code: "invalid_reason" });
      expect(await repo.listWorkerBanEvents("worker-1")).toHaveLength(0);
      expect(notifier.items).toHaveLength(0);
    },
  );

  it.each(slashBackslash)(
    "理由 × 斜杠反斜杠（$label）：作为普通理由原样保存",
    async ({ value }) => {
      const { repo, workerBan } = setup();
      await seedWorker(repo);
      await workerBan.banWorker({
        workerId: "worker-1",
        operatorId: "operator-1",
        reason: value,
        expiresAt: null,
      });
      expect((await repo.listWorkerBanEvents("worker-1"))[0].reason).toBe(value);
    },
  );

  it.each(protocolAndAt)(
    "理由 × 协议与 @（$label）：作为普通理由原样保存",
    async ({ value }) => {
      const { repo, workerBan } = setup();
      await seedWorker(repo);
      await workerBan.banWorker({
        workerId: "worker-1",
        operatorId: "operator-1",
        reason: value,
        expiresAt: null,
      });
      expect((await repo.listWorkerBanEvents("worker-1"))[0].reason).toBe(value);
    },
  );

  it.each(nonAsciiLookalikes)(
    "理由 × 非 ASCII 近形字符（$label）：作为普通理由原样保存",
    async ({ value }) => {
      const { repo, workerBan } = setup();
      await seedWorker(repo);
      await workerBan.banWorker({
        workerId: "worker-1",
        operatorId: "operator-1",
        reason: value,
        expiresAt: null,
      });
      expect((await repo.listWorkerBanEvents("worker-1"))[0].reason).toBe(value);
    },
  );
});

describe("banWorker：到期时间校验", () => {
  it.each([
    ["早于当前时刻", new Date(NOW.getTime() - 1)],
    ["等于当前时刻", NOW],
    ["getTime() 为 NaN 的 Date", new Date(NaN)],
  ])("到期时间 %s：invalid_expires_at，不写事件", async (_label, expiresAt) => {
    const { repo, workerBan } = setup();
    await seedWorker(repo);
    await expect(
      workerBan.banWorker({
        workerId: "worker-1",
        operatorId: "operator-1",
        reason: REASON,
        expiresAt,
      }),
    ).rejects.toMatchObject({ code: "invalid_expires_at" });
    expect(await repo.listWorkerBanEvents("worker-1")).toHaveLength(0);
  });

  it.each([
    ["字符串", "2026-12-20T00:00:00.000Z"],
    ["数字（时间戳）", NOW.getTime() + 60_000],
    ["undefined", undefined],
    ["null 之外的对象", { time: NOW.getTime() + 60_000 }],
  ])("到期时间 × 非 Date（%s）：invalid_expires_at", async (_label, expiresAt) => {
    const { repo, workerBan } = setup();
    await seedWorker(repo);
    await expect(
      workerBan.banWorker({
        workerId: "worker-1",
        operatorId: "operator-1",
        reason: REASON,
        expiresAt,
      }),
    ).rejects.toMatchObject({ code: "invalid_expires_at" });
    expect(await repo.listWorkerBanEvents("worker-1")).toHaveLength(0);
  });

  it("到期时间晚于当前时刻：放行，事件按传入的 Date 保存", async () => {
    const { repo, workerBan } = setup();
    await seedWorker(repo);
    const expiresAt = new Date(NOW.getTime() + 60_000);

    await workerBan.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: REASON,
      expiresAt,
    });

    expect((await repo.listWorkerBanEvents("worker-1"))[0].expiresAt).toEqual(
      expiresAt,
    );
  });

  it("校验顺序：理由先于 workerId——理由非法时连不存在的目标也报 invalid_reason", async () => {
    const { workerBan } = setup();
    await expect(
      workerBan.banWorker({
        workerId: "no-such-worker",
        operatorId: "operator-1",
        reason: "",
        expiresAt: null,
      }),
    ).rejects.toMatchObject({ code: "invalid_reason" });
  });
});

describe("banWorker：目标必须是 Worker 账号", () => {
  it.each([
    ["空串", ""],
    ["带斜杠", "worker/1"],
    ["带控制字符", "worker\u00001"],
    ["超长串", "w".repeat(129)],
    ["非字符串", 42],
  ])("workerId %s：形状不合法，invalid_worker，不写事件", async (_label, workerId) => {
    const { repo, workerBan } = setup();
    await expect(
      workerBan.banWorker({
        workerId,
        operatorId: "operator-1",
        reason: REASON,
        expiresAt: null,
      }),
    ).rejects.toMatchObject({ code: "invalid_worker" });
    expect(await repo.listWorkerBanEvents("worker-1")).toHaveLength(0);
  });

  it("workerId 形状合法但用户不存在：invalid_worker，不写事件", async () => {
    const { repo, workerBan } = setup();
    await expect(
      workerBan.banWorker({
        workerId: "worker-1",
        operatorId: "operator-1",
        reason: REASON,
        expiresAt: null,
      }),
    ).rejects.toMatchObject({ code: "invalid_worker" });
    expect(await repo.listWorkerBanEvents("worker-1")).toHaveLength(0);
  });

  it("目标是 Requester：invalid_worker，不写事件", async () => {
    const { repo, workerBan } = setup();
    await seedRequester(repo, "requester-9");
    await expect(
      workerBan.banWorker({
        workerId: "requester-9",
        operatorId: "operator-1",
        reason: REASON,
        expiresAt: null,
      }),
    ).rejects.toMatchObject({ code: "invalid_worker" });
    expect(await repo.listWorkerBanEvents("requester-9")).toHaveLength(0);
  });

  it("目标是 Operator：invalid_worker，不写事件（Repository 不查角色，命令层必须查）", async () => {
    const { repo, workerBan } = setup();
    await repo.createUser({ id: "operator-9", phone: "+64219999002", role: "operator" });
    await expect(
      workerBan.banWorker({
        workerId: "operator-9",
        operatorId: "operator-1",
        reason: REASON,
        expiresAt: null,
      }),
    ).rejects.toMatchObject({ code: "invalid_worker" });
    expect(await repo.listWorkerBanEvents("operator-9")).toHaveLength(0);
  });
});

describe("banWorker：重复下 Ban", () => {
  it("已被 Ban（未到期）再下 Ban：already_banned，事件数不变、不发通知", async () => {
    const { repo, notifier, workerBan } = setup();
    await seedWorker(repo);
    await workerBan.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: REASON,
      expiresAt: null,
    });

    await expect(
      workerBan.banWorker({
        workerId: "worker-1",
        operatorId: "operator-1",
        reason: "Second attempt",
        expiresAt: null,
      }),
    ).rejects.toMatchObject({ code: "already_banned" });
    expect(await repo.listWorkerBanEvents("worker-1")).toHaveLength(1);
    // 第二次（失败）的尝试不发通知：条数仍是第一次成功 Ban 的那一条。
    expect(notifier.items).toHaveLength(1);
    expect(notifier.items[0].event).toEqual({ kind: "workerBanned" });
  });

  it("上一次 Ban 已到期（按命令层的当前时刻判断）：可以再下 Ban", async () => {
    const { clock, repo, workerBan } = setup();
    await seedWorker(repo);
    await workerBan.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: REASON,
      expiresAt: new Date(NOW.getTime() + 60_000),
    });

    clock.advance(2 * 60_000);
    const result = await workerBan.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Re-offended",
      expiresAt: null,
    });

    expect(result.at).toEqual(new Date(NOW.getTime() + 2 * 60_000));
    expect(await repo.listWorkerBanEvents("worker-1")).toHaveLength(2);
  });
});

/** publish 直接 reject 的 Notifier（通知失败不拖垮下 Ban / 解除的用例）。 */
class PublishFailsNotifier extends FakeNotifier {
  publish(): Promise<void> {
    return Promise.reject(new Error("notification channel down"));
  }
}

describe("通知写入失败", () => {
  it("通知写入失败不影响下 Ban：命令照常返回写入结果，错误只记一条日志且不带理由、不带错误文本（#2012）", async () => {
    const { repo, workerBan } = setup(new PublishFailsNotifier());
    await seedWorker(repo);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await workerBan.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: REASON,
      expiresAt: null,
    });

    expect(result).toMatchObject({ workerId: "worker-1", action: "ban" });
    expect(await repo.listWorkerBanEvents("worker-1")).toHaveLength(1);
    expect(error).toHaveBeenCalledTimes(1);
    // 日志完整文案只有 kind 和 id，没有理由、没有错误 message。
    expect(error.mock.calls.flat().map(String).join(" ")).toBe(
      "notification workerBanned worker-1: Error",
    );
    error.mockRestore();
  });

  it("通知写入失败不影响解除：命令照常返回写入结果，错误只记一条日志且不带理由、不带错误文本（#2012）", async () => {
    const { repo, workerBan } = setup(new PublishFailsNotifier());
    await seedWorker(repo);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await workerBan.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: REASON,
      expiresAt: null,
    });
    error.mockClear();

    const result = await workerBan.unbanWorker({
      workerId: "worker-1",
      operatorId: "operator-2",
      reason: "Appeal accepted",
    });

    expect(result).toMatchObject({ workerId: "worker-1", action: "unban" });
    const events = await repo.listWorkerBanEvents("worker-1");
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ action: "unban" });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls.flat().map(String).join(" ")).toBe(
      "notification workerUnbanned worker-1: Error",
    );
    error.mockRestore();
  });
});

describe("unbanWorker", () => {
  it("生效中的 Ban 被解除：写一条 unban 事件，理由原样，返回带 workerId 的写入结果", async () => {
    const { repo, notifier, workerBan } = setup();
    await seedWorker(repo);
    await workerBan.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: REASON,
      expiresAt: null,
    });

    const result = await workerBan.unbanWorker({
      workerId: "worker-1",
      operatorId: "operator-2",
      reason: "Appeal accepted",
    });

    expect(result).toEqual({
      workerId: "worker-1",
      action: "unban",
      operatorId: "operator-2",
      reason: "Appeal accepted",
      expiresAt: null,
      at: NOW,
    });
    const events = await repo.listWorkerBanEvents("worker-1");
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      action: "unban",
      operatorId: "operator-2",
      reason: "Appeal accepted",
      expiresAt: null,
    });
    // Ban、解除各一条，第二条是 workerUnbanned；事件不带业务数据（#27）。
    expect(notifier.items).toHaveLength(2);
    expect(notifier.items[0].userId).toBe("worker-1");
    expect(notifier.items[0].event).toEqual({ kind: "workerBanned" });
    expect(notifier.items[1].userId).toBe("worker-1");
    expect(notifier.items[1].event).toEqual({ kind: "workerUnbanned" });
  });

  it("没有 Ban（从未 Ban）：not_banned，不写事件、不发通知", async () => {
    const { repo, notifier, workerBan } = setup();
    await seedWorker(repo);
    await expect(
      workerBan.unbanWorker({
        workerId: "worker-1",
        operatorId: "operator-1",
        reason: "Appeal accepted",
      }),
    ).rejects.toMatchObject({ code: "not_banned" });
    expect(await repo.listWorkerBanEvents("worker-1")).toHaveLength(0);
    expect(notifier.items).toHaveLength(0);
  });

  it("Ban 已到期后再解除：not_banned（已到期算未 Ban）", async () => {
    const { clock, repo, workerBan } = setup();
    await seedWorker(repo);
    await workerBan.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: REASON,
      expiresAt: new Date(NOW.getTime() + 60_000),
    });
    clock.advance(2 * 60_000);

    await expect(
      workerBan.unbanWorker({
        workerId: "worker-1",
        operatorId: "operator-1",
        reason: "Appeal accepted",
      }),
    ).rejects.toMatchObject({ code: "not_banned" });
    expect(await repo.listWorkerBanEvents("worker-1")).toHaveLength(1);
  });

  it.each([
    ...controlChars,
    ...emptyAndLong,
    ...nonStrings,
  ])("理由 × 恶意输入（$label）：invalid_reason，不写事件", async ({ value }) => {
    const { repo, workerBan } = setup();
    await seedWorker(repo);
    await workerBan.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: REASON,
      expiresAt: null,
    });
    const before = (await repo.listWorkerBanEvents("worker-1")).length;

    await expect(
      workerBan.unbanWorker({
        workerId: "worker-1",
        operatorId: "operator-1",
        reason: value,
      }),
    ).rejects.toMatchObject({ code: "invalid_reason" });
    expect(await repo.listWorkerBanEvents("worker-1")).toHaveLength(before);
  });
});

describe("unbanWorker：目标必须是 Worker 账号", () => {
  it.each([
    ["形状不合法", "../worker-1"],
    ["形状合法但不存在", "worker-404"],
  ])("目标 %s：invalid_worker，不写事件", async (_label, workerId) => {
    const { repo, workerBan } = setup();
    await expect(
      workerBan.unbanWorker({
        workerId,
        operatorId: "operator-1",
        reason: "Appeal accepted",
      }),
    ).rejects.toMatchObject({ code: "invalid_worker" });
    expect(await repo.listWorkerBanEvents(workerId)).toHaveLength(0);
  });

  it("目标是 Requester / Operator：invalid_worker（不是 not_banned），不写事件", async () => {
    const { repo, workerBan } = setup();
    await seedRequester(repo, "requester-9");
    await repo.createUser({
      id: "operator-9",
      phone: "+64219999002",
      role: "operator",
    });
    for (const workerId of ["requester-9", "operator-9"]) {
      await expect(
        workerBan.unbanWorker({
          workerId,
          operatorId: "operator-1",
          reason: "Appeal accepted",
        }),
      ).rejects.toMatchObject({ code: "invalid_worker" });
      expect(await repo.listWorkerBanEvents(workerId)).toHaveLength(0);
    }
  });
});

describe("workerBanHistory：目标必须是 Worker 账号", () => {
  it("形状合法但不存在：invalid_worker", async () => {
    const { workerBan } = setup();
    await expect(
      workerBan.workerBanHistory("worker-404"),
    ).rejects.toMatchObject({ code: "invalid_worker" });
  });
});

describe("listWorkersWithBan", () => {
  it("全部 Worker 带当前 Ban 状态；名字没存为 null；没有 Worker 时返回空数组", async () => {
    const { clock, repo, workerBan } = setup();
    expect(await workerBan.listWorkersWithBan()).toEqual([]);

    await seedWorker(repo, "worker-1", "+64210000002");
    await seedWorker(repo, "worker-2", "+64210000003");
    await repo.updateUserDisplayName("worker-2", "Aroha Ngata");
    await workerBan.banWorker({
      workerId: "worker-2",
      operatorId: "operator-1",
      reason: REASON,
      expiresAt: new Date(NOW.getTime() + 60_000),
    });

    const rows = await workerBan.listWorkersWithBan();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ id: "worker-1", name: null, ban: null });
    expect(rows[1]).toMatchObject({ id: "worker-2", name: "Aroha Ngata" });
    expect(rows[1].ban).toMatchObject({ reason: REASON, operatorId: "operator-1" });
    expect(rows[1].ban?.expiresAt).toEqual(new Date(NOW.getTime() + 60_000));

    // 读取时刻决定生效中：时钟走过到期时间后同一命令返回 ban: null。
    clock.advance(2 * 60_000);
    expect((await workerBan.listWorkersWithBan())[1].ban).toBeNull();
  });
});

describe("searchWorkersWithBan（#3805，#3736 拆 2/3）", () => {
  it("按搜索词筛出 Worker 并带当前 Ban 状态：显示名、手机号后缀任一命中；生效中按读取时刻判定", async () => {
    const { clock, repo, workerBan } = setup();
    expect(await workerBan.searchWorkersWithBan("aroha")).toEqual([]);

    await seedWorker(repo, "worker-1", "+64210000002");
    await seedWorker(repo, "worker-2", "+64210000003");
    await repo.updateUserDisplayName("worker-2", "Aroha Ngata");
    await workerBan.banWorker({
      workerId: "worker-2",
      operatorId: "operator-1",
      reason: REASON,
      expiresAt: new Date(NOW.getTime() + 60_000),
    });

    // 显示名（大小写不敏感）
    expect(await workerBan.searchWorkersWithBan("AROHA")).toEqual([
      {
        id: "worker-2",
        name: "Aroha Ngata",
        ban: expect.objectContaining({
          reason: REASON,
          operatorId: "operator-1",
          expiresAt: new Date(NOW.getTime() + 60_000),
        }),
      },
    ]);
    // 手机号后 4 位：命中的是 worker-1（没存显示名）。返回值里没有手机号（ADR 0013）。
    expect(await workerBan.searchWorkersWithBan("0002")).toEqual([
      { id: "worker-1", name: null, ban: null },
    ]);
    // 不命中的搜索词：空数组
    expect(await workerBan.searchWorkersWithBan("hone")).toEqual([]);

    // 读取时刻决定生效中：时钟走过到期时间后同一搜索返回 ban: null。
    clock.advance(2 * 60_000);
    expect(await workerBan.searchWorkersWithBan("aroha")).toEqual([
      { id: "worker-2", name: "Aroha Ngata", ban: null },
    ]);
  });

  it("搜索词原样交给仓库（命令层不再 trim），时刻取 clock.now()；仓库拒绝非法搜索词（RangeError）时原样抛出", async () => {
    const { clock, repo, workerBan } = setup();
    const search = vi.spyOn(repo, "searchWorkersWithBan");

    await workerBan.searchWorkersWithBan("  aroha  ");
    expect(search).toHaveBeenCalledTimes(1);
    // 命令层不再 trim：搜索词的规范化只在做一次（路由侧 parseWorkerSearch）。
    expect(search).toHaveBeenCalledWith(clock.now(), "  aroha  ");

    await expect(
      workerBan.searchWorkersWithBan("a".repeat(51)),
    ).rejects.toThrow(RangeError);
    expect(search).toHaveBeenCalledTimes(2);
    // 失败路径只读了这一个命令：没有任何写入。
    expect(await workerBan.listWorkersWithBan()).toEqual([]);
  });
});

describe("workerBanHistory", () => {
  it("按发生顺序（seq 升序）返回该 Worker 的全部事件", async () => {
    const { clock, repo, workerBan } = setup();
    await seedWorker(repo);
    await workerBan.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: REASON,
      expiresAt: null,
    });
    clock.advance(60_000);
    await workerBan.unbanWorker({
      workerId: "worker-1",
      operatorId: "operator-2",
      reason: "Appeal accepted",
    });

    const history = await workerBan.workerBanHistory("worker-1");
    expect(history.map((event) => event.action)).toEqual(["ban", "unban"]);
    expect(history[0].at).toEqual(NOW);
    expect(history[1].at).toEqual(new Date(NOW.getTime() + 60_000));
    // 别的 Worker 的事件不混进来
    expect(history.every((event) => event.workerId === "worker-1")).toBe(true);
  });

  it.each([
    ["空串", ""],
    ["带控制字符", "worker\u00001"],
    ["非字符串", 42],
  ])("workerId %s：invalid_worker", async (_label, workerId) => {
    const { workerBan } = setup();
    await expect(workerBan.workerBanHistory(workerId)).rejects.toMatchObject({
      code: "invalid_worker",
    });
  });

  it("目标是 Requester：invalid_worker（与写命令同一道目标检查）", async () => {
    const { repo, workerBan } = setup();
    await seedRequester(repo, "requester-9");
    await expect(workerBan.workerBanHistory("requester-9")).rejects.toMatchObject(
      { code: "invalid_worker" },
    );
  });

  it("目标 Worker 存在但没有事件：返回空数组", async () => {
    const { repo, workerBan } = setup();
    await seedWorker(repo);
    await expect(workerBan.workerBanHistory("worker-1")).resolves.toEqual([]);
  });
});

describe("parseBanReason（纯函数）", () => {
  it("500 字符放行、501 字符拒绝", () => {
    expect(parseBanReason("a".repeat(500))).toBe("a".repeat(500));
    expect(() => parseBanReason("a".repeat(501))).toThrow(WorkerBanError);
  });

  it("只有空格（无控制字符）也拒绝：空白检查独立于控制字符检查", () => {
    expect(() => parseBanReason("   ")).toThrow(WorkerBanError);
  });

  it("放行时不 trim、不改写：原样返回", () => {
    const reason = "  Repeated no-shows  ";
    expect(parseBanReason(reason)).toBe(reason);
  });
});

describe("parseBanExpiresAt（纯函数）", () => {
  it("null 放行为 null（不设到期）；晚于 now 的 Date 原样返回", () => {
    expect(parseBanExpiresAt(null, NOW)).toBeNull();
    const future = new Date(NOW.getTime() + 1);
    expect(parseBanExpiresAt(future, NOW)).toBe(future);
  });

  it.each([
    ["早于 now", new Date(NOW.getTime() - 1)],
    ["等于 now", NOW],
    ["NaN 的 Date", new Date(NaN)],
  ])("%s：抛 invalid_expires_at", (_label, expiresAt) => {
    expect(() => parseBanExpiresAt(expiresAt, NOW)).toThrow(WorkerBanError);
    try {
      parseBanExpiresAt(expiresAt, NOW);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect((error as WorkerBanError).code).toBe("invalid_expires_at");
    }
  });

  it.each([
    ["字符串", "2026-12-20"],
    ["数字", 0],
    ["undefined", undefined],
  ])("非 Date（%s）：抛 invalid_expires_at", (_label, expiresAt) => {
    expect(() => parseBanExpiresAt(expiresAt, NOW)).toThrow(WorkerBanError);
  });
});

describe("activeBanOf", () => {
  const EXPIRES = new Date(NOW.getTime() + 60_000);

  async function ban(
    workerBan: ReturnType<typeof setup>["workerBan"],
    reason: string,
    expiresAt: Date | null,
  ) {
    await workerBan.banWorker({ workerId: "worker-1", operatorId: "operator-1", reason, expiresAt });
  }

  it("从未 Ban：返回 null", async () => {
    const { repo, workerBan } = setup();
    await seedWorker(repo);
    expect(await workerBan.activeBanOf("worker-1")).toBeNull();
  });

  it("生效中：返回理由、到期时刻、下 Ban 时刻与操作人的完整值", async () => {
    const { repo, workerBan } = setup();
    await seedWorker(repo);
    await ban(workerBan, REASON, EXPIRES);
    expect(await workerBan.activeBanOf("worker-1")).toEqual({
      reason: REASON,
      expiresAt: EXPIRES,
      bannedAt: NOW,
      operatorId: "operator-1",
    });
  });

  it("只返回该 Worker 自己的 Ban：别的 Worker 被 Ban 不影响", async () => {
    const { repo, workerBan } = setup();
    await seedWorker(repo, "worker-1", "+64210000002");
    await seedWorker(repo, "worker-2", "+64210000003");
    await workerBan.banWorker({
      workerId: "worker-2",
      operatorId: "operator-1",
      reason: REASON,
      expiresAt: null,
    });
    expect(await workerBan.activeBanOf("worker-1")).toBeNull();
    expect(await workerBan.activeBanOf("worker-2")).toMatchObject({ reason: REASON });
  });

  it("不设到期：expiresAt 为 null，时钟走多久都仍生效", async () => {
    const { clock, repo, workerBan } = setup();
    await seedWorker(repo);
    await ban(workerBan, REASON, null);
    clock.advance(365 * 24 * 60 * 60_000);
    const active = await workerBan.activeBanOf("worker-1");
    expect(active).toMatchObject({ reason: REASON, expiresAt: null });
  });

  it("到期前 1ms 仍生效；恰好到期（now = expiresAt）返回 null；之后仍为 null", async () => {
    const { clock, repo, workerBan } = setup();
    await seedWorker(repo);
    await ban(workerBan, REASON, EXPIRES);

    clock.set(new Date(EXPIRES.getTime() - 1));
    expect(await workerBan.activeBanOf("worker-1")).toMatchObject({ reason: REASON });

    clock.set(EXPIRES);
    expect(await workerBan.activeBanOf("worker-1")).toBeNull();

    clock.advance(1);
    expect(await workerBan.activeBanOf("worker-1")).toBeNull();
  });

  it("解除后返回 null；解除后再 Ban 返回新理由与新到期", async () => {
    const { clock, repo, workerBan } = setup();
    await seedWorker(repo);
    await ban(workerBan, REASON, EXPIRES);
    await workerBan.unbanWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Appeal accepted",
    });
    expect(await workerBan.activeBanOf("worker-1")).toBeNull();

    clock.advance(1_000);
    const secondExpires = new Date(NOW.getTime() + 120_000);
    await ban(workerBan, "Second offence", secondExpires);
    expect(await workerBan.activeBanOf("worker-1")).toEqual({
      reason: "Second offence",
      expiresAt: secondExpires,
      bannedAt: new Date(NOW.getTime() + 1_000),
      operatorId: "operator-1",
    });
  });
});
