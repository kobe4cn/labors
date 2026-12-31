import { describe, expect, it, vi } from "vitest";

import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { withInstantPayment } from "./fakes/instant-payment";
import { createMarketplace } from "./marketplace";
import { createChat, InMemoryChatStore, validateChatBody } from "./chat";
import {
  ChatAccessError,
  ChatBodyError,
  ChatReadOnlyError,
  chatReadOnlyReason,
} from "./chat";
import type { ChatReadOnlyReason, ChatStore } from "./chat";
import { checkInOpensAt } from "./check-in-rejected";
import { noShowRule } from "./no-show-rule";
import type { Assignment, JobStatus, User } from "./ports";

const NOW = new Date("2026-12-08T08:00:00.000Z");

/** publish 直接 reject 的 Notifier（#536：通知失败不拖垮主流程的用例）。 */
class PublishFailsNotifier extends FakeNotifier {
  publish(): Promise<void> {
    return Promise.reject(new Error("notification channel down"));
  }
}

const requester: User = {
  id: "r1",
  phone: "+64210000001",
  role: "requester",
  sessionVersion: 0,
  createdAt: NOW,
};
const worker: User = {
  id: "w1",
  phone: "+64210000002",
  role: "worker",
  sessionVersion: 0,
  createdAt: NOW,
};
const otherRequester: User = {
  id: "r2",
  phone: "+64210000003",
  role: "requester",
  sessionVersion: 0,
  createdAt: NOW,
};
const otherWorker: User = {
  id: "w2",
  phone: "+64210000004",
  role: "worker",
  sessionVersion: 0,
  createdAt: NOW,
};
const operator: User = {
  id: "op1",
  phone: "+64210000005",
  role: "operator",
  sessionVersion: 0,
  createdAt: NOW,
};
// Organization 夹具的用户（#106）：creator、admin2 是 admin，m1 是
// member 兼发布人；x1 是另一个 Organization 的 admin。
const orgCreator: User = {
  id: "creator",
  phone: "+64210000010",
  role: "requester",
  sessionVersion: 0,
  createdAt: NOW,
};
const orgAdmin2: User = {
  id: "admin2",
  phone: "+64210000011",
  role: "requester",
  sessionVersion: 0,
  createdAt: NOW,
};
const orgMemberM1: User = {
  id: "m1",
  phone: "+64210000012",
  role: "requester",
  sessionVersion: 0,
  createdAt: NOW,
};
const otherOrgAdmin: User = {
  id: "x1",
  phone: "+64210000013",
  role: "requester",
  sessionVersion: 0,
  createdAt: NOW,
};

/**
 * 测试照片统一带拍摄时间（#666）：取提交那一刻的 clock.now()，一定在
 * [grabbedAt − 容差, 提交时刻 + 容差] 的核对窗口内。activeClock 由
 * setup() 登记；故意越界的用例自带对象形式，不走这里。
 */
let activeClock: FakeClock = new FakeClock(NOW);
const withCapture = (data: Uint8Array | string) => ({
  // PhotoUpload 对象形式的 data 只能是 Uint8Array：字符串先编码成字节
  data: typeof data === "string" ? new TextEncoder().encode(data) : data,
  capturedAt: activeClock.now(),
});

function setup() {
  const clock = new FakeClock(NOW);
  activeClock = clock;
  const repo = new InMemoryRepository();
  const notifier = new FakeNotifier();
  const store = new InMemoryChatStore();
  const marketplace = withInstantPayment(createMarketplace({
    clock,
    repo,
    payments: new FakePaymentGateway(),
    notifier,
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
  }));
  const chat = createChat({ clock, repo, store, notifier });
  return { clock, repo, notifier, store, marketplace, chat };
}

/** 发布 → Grab：r1 的 Job 被 w1 Grab，返回 status=grabbed 的上下文。 */
async function grabbedAssignment() {
  const ctx = setup();
  const job = await ctx.marketplace.publishJob({
    requesterId: "r1",
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price: 10_000,
    categoryId: "general-repair",
    timeWindow: {
      start: new Date("2026-12-09T08:00:00.000Z"),
      end: new Date("2026-12-09T12:00:00.000Z"),
    },
  });
  const assignment = await ctx.marketplace.grab("w1", job.id);
  return { ...ctx, job, assignment };
}

/**
 * Organization 名下的 Assignment（#106）：夹具照 marketplace.test.ts
 * 的 orgWithMembers——creator、admin2 是 Acme Ltd 的 admin，m1 是
 * member 并作为 publishedBy 发布；x1 是另一个 Organization（Beta Ltd）
 * 的 admin。发布后 w1 Grab。
 */
async function orgGrabbedAssignment() {
  const ctx = setup();
  for (const [id, phone] of [
    ["creator", "+64210000010"],
    ["admin2", "+64210000011"],
    ["m1", "+64210000012"],
    ["x1", "+64210000013"],
  ] as const) {
    await ctx.repo.createUser({ id, phone, role: "requester" });
  }
  const org = await ctx.repo.createOrganizationWithAdmin(
    { name: "Acme Ltd", nzbn: "1234567890123", createdAt: NOW },
    "creator",
  );
  await ctx.repo.addOrganizationMember({
    orgId: org.id,
    userId: "admin2",
    role: "admin",
  });
  await ctx.repo.addOrganizationMember({
    orgId: org.id,
    userId: "m1",
    role: "member",
  });
  const otherOrg = await ctx.repo.createOrganizationWithAdmin(
    { name: "Beta Ltd", nzbn: "123456789013", createdAt: NOW },
    "x1",
  );
  const job = await ctx.marketplace.publishJob({
    requesterId: org.id,
    publishedBy: "m1",
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price: 10_000,
    categoryId: "general-repair",
    timeWindow: {
      start: new Date("2026-12-09T08:00:00.000Z"),
      end: new Date("2026-12-09T12:00:00.000Z"),
    },
  });
  const assignment = await ctx.marketplace.grab("w1", job.id);
  return { ...ctx, job, assignment, org, otherOrg };
}

/** 推进到 accepted：Acceptance 之前双方各发一条消息，供只读用例查看。 */
async function acceptedAssignment() {
  const ctx = await grabbedAssignment();
  await ctx.chat.send(worker, ctx.assignment.id, "明天几点到？");
  await ctx.chat.send(requester, ctx.assignment.id, "9 点");
  // #1615：签到最早在 Time Window 开始前 1 小时，把时钟拨到开放时刻。
  //（两条消息在拨钟前已发出，sentAt 仍是 NOW。）
  ctx.clock.set(checkInOpensAt(ctx.job.timeWindow));
  await ctx.marketplace.checkIn("w1", ctx.assignment.id, {
    beforePhotos: [withCapture("before-photo-bytes")],
  });
  await ctx.marketplace.submitCompletionEvidence("w1", ctx.assignment.id, {
    photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
    note: { text: "Fridge moved.", lang: "en" },
  });
  await ctx.marketplace.accept("r1", ctx.assignment.id);
  return ctx;
}

describe("chat.send 的前提", () => {
  it("Assignment id 不存在时发送被拒，不写库、不发通知", async () => {
    const { chat, store, notifier } = setup();

    await expect(chat.send(worker, "missing", "你好")).rejects.toThrow(
      ChatAccessError,
    );

    expect(await store.listByAssignment("missing")).toEqual([]);
    expect(notifier.items).toEqual([]);
  });

  it("Job 未被 Grab（还没有 Assignment）时发送被拒", async () => {
    const ctx = setup();
    const job = await ctx.marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2026-12-09T08:00:00.000Z"),
        end: new Date("2026-12-09T12:00:00.000Z"),
      },
    });

    // 拿 Job id（或其他任何 id）都找不到 Assignment
    await expect(ctx.chat.send(worker, job.id, "你好")).rejects.toThrow(
      ChatAccessError,
    );
    await expect(ctx.chat.send(requester, "nope", "你好")).rejects.toThrow(
      ChatAccessError,
    );
  });

  it("Assignment 到 accepted 后发送被拒，但仍能查看之前的消息", async () => {
    const { chat, assignment } = await acceptedAssignment();

    await expect(chat.send(worker, assignment.id, "完工了")).rejects.toThrow(
      ChatReadOnlyError,
    );
    await expect(chat.send(requester, assignment.id, "辛苦")).rejects.toThrow(
      ChatReadOnlyError,
    );

    const messages = await chat.list(requester, assignment.id);
    expect(messages.map((m) => m.body.text)).toEqual(["明天几点到？", "9 点"]);
  });
});

describe("chat 只读口径（#2685，修订 #27）：No-show 或 Job 已取消后只读", () => {
  /**
   * 推进到 No-show 判定（照 dispute.test.ts 的 noShowCtx）：先发两条
   * 消息供只读后查看，拨过 Time Window 开始 + 默认宽限 30 分钟，跑一轮
   * noShowRule（Job 保持 grabbed 等 Requester 处理）。
   */
  async function noShowAssignment() {
    const ctx = await grabbedAssignment();
    await ctx.chat.send(worker, ctx.assignment.id, "快到了吗");
    await ctx.chat.send(requester, ctx.assignment.id, "在路上");
    ctx.clock.set(new Date("2026-12-09T08:30:00.000Z"));
    await noShowRule({ repo: ctx.repo, notifier: new FakeNotifier() })(
      ctx.clock.now(),
    );
    const judged = await ctx.marketplace.getAssignment(ctx.assignment.id);
    if (judged?.status !== "withdrawn" || judged.noShowAt === undefined) {
      throw new Error("expected the assignment to be judged no-show");
    }
    return { ...ctx, judged };
  }

  it("No-show：双方发送都拒（ChatReadOnlyError），双方仍能查看历史消息", async () => {
    const { chat, judged } = await noShowAssignment();

    await expect(chat.send(worker, judged.id, "抱歉来晚了")).rejects.toThrow(
      ChatReadOnlyError,
    );
    await expect(chat.send(requester, judged.id, "收到")).rejects.toThrow(
      ChatReadOnlyError,
    );

    expect(await chat.list(worker, judged.id).then((ms) => ms.map((m) => m.body.text))).toEqual([
      "快到了吗",
      "在路上",
    ]);
    expect(
      await chat
        .list(requester, judged.id)
        .then((ms) => ms.map((m) => m.body.text)),
    ).toEqual(["快到了吗", "在路上"]);
  });

  it("Job 已取消：双方发送都拒，历史消息仍可查看", async () => {
    const ctx = await grabbedAssignment();
    await ctx.chat.send(worker, ctx.assignment.id, "几点到");

    await ctx.marketplace.cancelJob("r1", ctx.job.id);
    expect((await ctx.marketplace.getJob(ctx.job.id))?.status).toBe(
      "cancelled",
    );

    await expect(
      ctx.chat.send(worker, ctx.assignment.id, "那不用来了"),
    ).rejects.toThrow(ChatReadOnlyError);
    await expect(
      ctx.chat.send(requester, ctx.assignment.id, "抱歉"),
    ).rejects.toThrow(ChatReadOnlyError);

    const messages = await ctx.chat.list(requester, ctx.assignment.id);
    expect(messages.map((m) => m.body.text)).toEqual(["几点到"]);
  });

  it("普通 withdrawn（免责退出，无 noShowAt）：仍可发送（#27 原口径不变）", async () => {
    const ctx = await grabbedAssignment();
    const abandoned = await ctx.marketplace.abandon("w1", ctx.assignment.id);
    expect(abandoned.status).toBe("withdrawn");
    expect(abandoned.noShowAt).toBeUndefined();

    const sent = await ctx.chat.send(requester, abandoned.id, "没关系");
    expect(sent.body.text).toBe("没关系");
  });

  it("No-show 后重新放出并有新 Grab：旧单的聊天仍只读，历史仍可查看", async () => {
    const { chat, judged, marketplace, job } = await noShowAssignment();

    // 重新放出（#2658）后 Job 回 open，新 Worker 再 Grab：Job 不再是
    // cancelled，但旧单 withdrawn + noShowAt 仍只读（判断看 Assignment
    // 自己的 noShowAt，不看 Job 现在的状态）。
    await marketplace.reopenAfterNoShow("r1", job.id);
    await marketplace.grab("w2", job.id);

    await expect(chat.send(worker, judged.id, "还在吗")).rejects.toThrow(
      ChatReadOnlyError,
    );
    const messages = await chat.list(requester, judged.id);
    expect(messages.map((m) => m.body.text)).toEqual(["快到了吗", "在路上"]);
  });
});

describe("chatReadOnlyReason（#2685）：纯函数表驱动", () => {
  const noShowAt = new Date("2026-12-09T08:30:00.000Z");
  const cases: Array<{
    label: string;
    assignment: Pick<Assignment, "status" | "noShowAt">;
    jobStatus: JobStatus;
    expected: ChatReadOnlyReason | null;
  }> = [
    {
      label: "grabbed + Job open：可发",
      assignment: { status: "grabbed" },
      jobStatus: "open",
      expected: null,
    },
    {
      label: "checkedIn + Job grabbed：可发",
      assignment: { status: "checkedIn" },
      jobStatus: "grabbed",
      expected: null,
    },
    {
      label: "accepted：只读（顺序在 No-show / 取消之前）",
      assignment: { status: "accepted" },
      jobStatus: "open",
      expected: "accepted",
    },
    {
      label: "accepted + Job cancelled：仍是 accepted（顺序）",
      assignment: { status: "accepted" },
      jobStatus: "cancelled",
      expected: "accepted",
    },
    {
      label: "withdrawn + noShowAt：No-show 只读",
      assignment: { status: "withdrawn", noShowAt },
      jobStatus: "grabbed",
      expected: "noShow",
    },
    {
      label: "withdrawn + noShowAt + Job cancelled：仍是 noShow（顺序）",
      assignment: { status: "withdrawn", noShowAt },
      jobStatus: "cancelled",
      expected: "noShow",
    },
    {
      label: "withdrawn 无 noShowAt（免责退出）+ Job open：可发",
      assignment: { status: "withdrawn" },
      jobStatus: "open",
      expected: null,
    },
    {
      label: "withdrawn 无 noShowAt + Job cancelled：取消只读",
      assignment: { status: "withdrawn" },
      jobStatus: "cancelled",
      expected: "jobCancelled",
    },
    {
      label: "disputed + Job cancelled：取消只读",
      assignment: { status: "disputed" },
      jobStatus: "cancelled",
      expected: "jobCancelled",
    },
  ];

  it.each(cases)("$label", ({ assignment, jobStatus, expected }) => {
    expect(chatReadOnlyReason(assignment, jobStatus)).toBe(expected);
  });
});

describe("validateChatBody（验收标准逐行）", () => {
  it("非字符串被拒", () => {
    for (const bad of [123, null, undefined, true, { text: "hi" }, ["hi"]]) {
      expect(() => validateChatBody(bad), `${JSON.stringify(bad)}`).toThrow(
        /must be a string/,
      );
    }
  });

  it("空串被拒", () => {
    expect(() => validateChatBody("")).toThrow(/empty/);
  });

  it("只有空白被拒（含全角空格）", () => {
    expect(() => validateChatBody("   ")).toThrow(/blank/);
    expect(() => validateChatBody("　　")).toThrow(/blank/);
  });

  it("超过 2000 字符被拒；恰好 2000 字符接受", () => {
    expect(() => validateChatBody("a".repeat(2001))).toThrow(/2000/);
    expect(validateChatBody("a".repeat(2000))).toBe("a".repeat(2000));
  });

  it("NUL 被拒（PostgreSQL 的 text/jsonb 都不接受 NUL）", () => {
    expect(() => validateChatBody("\0")).toThrow(/control/);
    expect(() => validateChatBody("a\0b")).toThrow(/control/);
  });

  it("TAB 被拒", () => {
    expect(() => validateChatBody("a\tb")).toThrow(/control/);
  });

  it("单独的 CR 被拒", () => {
    expect(() => validateChatBody("a\rb")).toThrow(/control/);
  });

  it("其他 C0 控制字符被拒（VT、FF、SOH、US）", () => {
    for (const ch of ["\u000b", "\u000c", "\u0001", "\u001f"]) {
      expect(() => validateChatBody(`a${ch}b`)).toThrow(/control/);
    }
  });

  it("DEL（\\u007f）被拒", () => {
    expect(() => validateChatBody("a\u007fb")).toThrow(/control/);
  });

  it("孤立代理项被拒（配对的代理对是合法字符）", () => {
    expect(() => validateChatBody("a\ud800b")).toThrow(/surrogate/);
    expect(() => validateChatBody("\udfff")).toThrow(/surrogate/);
    // 完整的 emoji 是配对代理项，不是孤立的，应接受
    expect(validateChatBody("好的😀")).toBe("好的😀");
    // 毛利语长音字母（ā ē ī ō ū）是普通 BMP 字符，照常通过（#3321）
    expect(validateChatBody("Kia ora, ā ē ī ō ū")).toBe("Kia ora, ā ē ī ō ū");
  });

  it("含 U+FFFD 替换字符被拒（表单编码 / 解码已把孤立代理项、非法 UTF-8 换成它）", () => {
    expect(() => validateChatBody("hi\ufffd")).toThrow(/replacement/);
    expect(() => validateChatBody("\ufffd")).toThrow(/replacement/);
  });

  it("LF 接受", () => {
    expect(validateChatBody("第一行\n第二行")).toBe("第一行\n第二行");
  });

  it("CRLF 规范为 LF 后接受", () => {
    expect(validateChatBody("第一行\r\n第二行")).toBe("第一行\n第二行");
  });

  it("反斜杠、// 开头、全角斜杠、中文按原样保存", () => {
    expect(validateChatBody("a\\b")).toBe("a\\b");
    expect(validateChatBody("//example.com")).toBe("//example.com");
    expect(validateChatBody("／etc／passwd")).toBe("／etc／passwd");
    expect(validateChatBody("搬一台冰箱下楼，谢谢")).toBe(
      "搬一台冰箱下楼，谢谢",
    );
  });

  // #3398：错误码区分「非法字符」与「长度」，路由按码选提示文案。
  /** 取 validateChatBody 抛出的 ChatBodyError；不抛或抛了别的就失败。 */
  function chatBodyErrorOf(input: unknown): ChatBodyError {
    try {
      validateChatBody(input);
    } catch (error) {
      if (error instanceof ChatBodyError) {
        return error;
      }
      throw new Error(`expected ChatBodyError, got: ${String(error)}`);
    }
    throw new Error("expected validateChatBody to reject the input");
  }
  // 每类取代表：非字符串、空串、只有空白、超长、控制字符（NUL / TAB）。
  it.each([
    ["非字符串", 123],
    ["空串", ""],
    ["只有空白", "   "],
    ["超过 2000 字符", "a".repeat(2001)],
    ["控制字符（NUL）", "\0"],
    ["控制字符（TAB）", "a\tb"],
  ])("%s：抛 ChatBodyError 且错误码是 length", (_label, input) => {
    const error = chatBodyErrorOf(input);
    expect(error).toBeInstanceOf(ChatBodyError);
    expect(error.code).toBe("length");
  });

  it("孤立代理项、U+FFFD：抛 ChatBodyError 且错误码是 invalidCharacters", () => {
    for (const input of ["a\ud800b", "\udfff", "hi�", "�"]) {
      const error = chatBodyErrorOf(input);
      expect(error).toBeInstanceOf(ChatBodyError);
      expect(error.code).toBe("invalidCharacters");
    }
  });

  it("错误码是 invalidCharacters 时 message 仍是既有文案", () => {
    expect(chatBodyErrorOf("a\ud800b").message).toBe(
      "chat body must not contain lone surrogates",
    );
    expect(chatBodyErrorOf("hi�").message).toBe(
      "chat body must not contain replacement characters",
    );
  });
});

describe("聊天可见性：只有该 Assignment 的双方和 Operator", () => {
  it("当事 Requester 与当事 Worker 都能发送和查看", async () => {
    const { chat, assignment } = await grabbedAssignment();

    await chat.send(requester, assignment.id, "麻烦 9 点到");
    await chat.send(worker, assignment.id, "好的");

    expect((await chat.list(requester, assignment.id)).length).toBe(2);
    expect((await chat.list(worker, assignment.id)).length).toBe(2);
  });

  it("另一个 Worker（worker-2）查看和发送都被拒，不写库", async () => {
    const { chat, store, assignment } = await grabbedAssignment();

    await expect(
      chat.send(otherWorker, assignment.id, "我也能发？"),
    ).rejects.toThrow(ChatAccessError);
    await expect(chat.list(otherWorker, assignment.id)).rejects.toThrow(
      ChatAccessError,
    );

    expect(await store.listByAssignment(assignment.id)).toEqual([]);
  });

  it("另一个 Requester 查看和发送都被拒", async () => {
    const { chat, assignment } = await grabbedAssignment();

    await expect(
      chat.send(otherRequester, assignment.id, "我也能发？"),
    ).rejects.toThrow(ChatAccessError);
    await expect(chat.list(otherRequester, assignment.id)).rejects.toThrow(
      ChatAccessError,
    );
  });

  it("Operator 能查看，不能发送", async () => {
    const { chat, assignment } = await grabbedAssignment();
    await chat.send(worker, assignment.id, "明天几点到？");

    const messages = await chat.list(operator, assignment.id);
    expect(messages.map((m) => m.body.text)).toEqual(["明天几点到？"]);

    await expect(
      chat.send(operator, assignment.id, "运营插话"),
    ).rejects.toThrow(ChatAccessError);
  });

  it("Assignment 不存在和无权访问返回同一个错误", async () => {
    const { chat, assignment } = await grabbedAssignment();

    const capture = (p: Promise<unknown>): Promise<Error | undefined> =>
      p.then(
        () => undefined,
        (e: Error) => e,
      );
    const [missingList, forbiddenList, missingSend, forbiddenSend] =
      await Promise.all([
        capture(chat.list(worker, "missing")),
        capture(chat.list(otherWorker, assignment.id)),
        capture(chat.send(worker, "missing", "hi")),
        capture(chat.send(otherWorker, assignment.id, "hi")),
      ]);

    // 同一个错误、同一句话：不向无关用户暴露 Assignment id 是否存在
    if (
      !(missingList instanceof ChatAccessError) ||
      !(forbiddenList instanceof ChatAccessError) ||
      !(missingSend instanceof ChatAccessError) ||
      !(forbiddenSend instanceof ChatAccessError)
    ) {
      throw new Error("四种情况都应是 ChatAccessError");
    }
    expect(forbiddenList.message).toBe(missingList.message);
    expect(forbiddenSend.message).toBe(missingSend.message);
  });
});

describe("Organization 的 Member 参与 Assignment 聊天（#106）", () => {
  it("本 Organization 的 member（m1）和 admin（creator）都能发送和查看", async () => {
    const { chat, assignment } = await orgGrabbedAssignment();

    await chat.send(orgMemberM1, assignment.id, "发布人问一下时间");
    await chat.send(orgCreator, assignment.id, "管理员也能问");

    const messages = await chat.list(orgAdmin2, assignment.id);
    expect(messages.map((m) => m.senderId)).toEqual(["m1", "creator"]);
    expect(messages.map((m) => m.body.text)).toEqual([
      "发布人问一下时间",
      "管理员也能问",
    ]);
  });

  it("Member 发的消息 senderId 是本人 user id，不是 orgId", async () => {
    const { chat, assignment, org } = await orgGrabbedAssignment();

    const message = await chat.send(orgMemberM1, assignment.id, "以本人名义");

    expect(message.senderId).toBe("m1");
    expect(message.senderId).not.toBe(org.id);
  });

  it("另一个 Organization 的 Member 查看和发送都被拒，不写库", async () => {
    const { chat, store, assignment } = await orgGrabbedAssignment();

    await expect(
      chat.send(otherOrgAdmin, assignment.id, "我也能发？"),
    ).rejects.toThrow(ChatAccessError);
    await expect(chat.list(otherOrgAdmin, assignment.id)).rejects.toThrow(
      ChatAccessError,
    );

    expect(await store.listByAssignment(assignment.id)).toEqual([]);
  });

  it("个人 Requester（r2）查看和发送都被拒", async () => {
    const { chat, assignment } = await orgGrabbedAssignment();

    await expect(
      chat.send(otherRequester, assignment.id, "我也能发？"),
    ).rejects.toThrow(ChatAccessError);
    await expect(chat.list(otherRequester, assignment.id)).rejects.toThrow(
      ChatAccessError,
    );
  });

  it("Operator 对组织单能查看、不能发送（可见走 canViewAssignment 的同步规则，参与者不含 Operator）", async () => {
    const { chat, assignment } = await orgGrabbedAssignment();
    await chat.send(orgMemberM1, assignment.id, "组织单问一下时间");

    const messages = await chat.list(operator, assignment.id);
    expect(messages.map((m) => m.body.text)).toEqual(["组织单问一下时间"]);

    await expect(
      chat.send(operator, assignment.id, "运营插话"),
    ).rejects.toThrow(ChatAccessError);
  });

  it("m1 被移除后立即被拒（成员关系实时查，不缓存），移除前的消息保留", async () => {
    const { chat, repo, assignment, org } = await orgGrabbedAssignment();
    await chat.send(orgMemberM1, assignment.id, "移除前还能发");

    const removal = await repo.removeOrganizationMember(org.id, "m1");
    expect(removal).toBe("removed");

    await expect(
      chat.send(orgMemberM1, assignment.id, "移除后不能发"),
    ).rejects.toThrow(ChatAccessError);
    await expect(chat.list(orgMemberM1, assignment.id)).rejects.toThrow(
      ChatAccessError,
    );
    // 移除前的消息还在，当事 Worker 仍能看到
    const messages = await chat.list(worker, assignment.id);
    expect(messages.map((m) => m.body.text)).toEqual(["移除前还能发"]);
  });
});

describe("新消息通过 Notifier 提醒对方", () => {
  it("Worker 发送后只提醒 Requester：事件带 Assignment 和 Job 编号，不含正文和手机号（#1809）", async () => {
    const { chat, notifier, job, assignment } = await grabbedAssignment();
    // Grab 已经提醒过 r1 一次；从这里之后的通知才算新消息的
    const before = notifier.items.length;
    const bodyText = "明天 9 点到，打我电话 021 000 0002";

    await chat.send(worker, assignment.id, bodyText);

    expect(notifier.items.slice(before)).toStrictEqual([
      {
        id: expect.any(String),
        userId: requester.id,
        event: {
          kind: "chatMessage",
          assignmentId: assignment.id,
          jobId: job.id,
        },
        createdAt: expect.any(Date),
        readAt: null,
      },
    ]);
    // 事件只有 kind、Assignment 编号和 Job 编号三个键：正文可能含
    // 电话和地址，不进通知（#27）
    expect(Object.keys(notifier.items[before].event).sort()).toEqual([
      "assignmentId",
      "jobId",
      "kind",
    ]);
    const event = JSON.stringify(notifier.items[before].event);
    expect(event).not.toContain(bodyText);
    expect(event).not.toContain(worker.phone);
    expect(event).not.toContain(requester.phone);
  });

  it("Requester 发送后只提醒 Worker", async () => {
    const { chat, notifier, job, assignment } = await grabbedAssignment();
    const before = notifier.items.length;

    await chat.send(requester, assignment.id, "9 点麻烦到楼下");

    expect(notifier.items.slice(before)).toEqual([
      expect.objectContaining({
        userId: worker.id,
        event: {
          kind: "chatMessage",
          assignmentId: assignment.id,
          jobId: job.id,
        },
      }),
    ]);
  });

  it("Operator 查看不触发通知", async () => {
    const { chat, notifier, assignment } = await grabbedAssignment();
    const before = notifier.items.length;

    await chat.list(operator, assignment.id);

    expect(notifier.items.length).toBe(before);
  });

  it("写库失败时不提醒（写库成功后才提醒）", async () => {
    const ctx = await grabbedAssignment();
    const before = ctx.notifier.items.length;
    const failingStore: ChatStore = {
      append: () => Promise.reject(new Error("chat store down")),
      listByAssignment: ctx.store.listByAssignment.bind(ctx.store),
    };
    const chat = createChat({
      clock: ctx.clock,
      repo: ctx.repo,
      store: failingStore,
      notifier: ctx.notifier,
    });

    await expect(
      chat.send(worker, ctx.assignment.id, "这条进不了库"),
    ).rejects.toThrow(/chat store down/);
    expect(ctx.notifier.items.length).toBe(before);
  });

  it("通知写入失败不影响发送：消息照常入库，错误只记一条日志且不带错误文本", async () => {
    const ctx = await grabbedAssignment();
    const chat = createChat({
      clock: ctx.clock,
      repo: ctx.repo,
      store: ctx.store,
      notifier: new PublishFailsNotifier(),
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const message = await chat.send(
      worker,
      ctx.assignment.id,
      "通知发不出去也要送到",
    );

    expect(message.body.text).toBe("通知发不出去也要送到");
    expect(
      (await ctx.store.listByAssignment(ctx.assignment.id)).map((m) => m.id),
    ).toContain(message.id);
    expect(error).toHaveBeenCalledTimes(1);
    // 日志只有 kind 和 id，没有错误 message
    expect(JSON.stringify(error.mock.calls)).not.toContain(
      "notification channel down",
    );
    error.mockRestore();
  });
});

describe("Worker 发出的新消息提醒 Organization 的相关 Member（#106）", () => {
  /** 只看 chatMessage 事件：Grab 等其他流程也发通知。 */
  function chatMessageUserIds(
    items: FakeNotifier["items"],
    since: number,
  ): string[] {
    return items
      .slice(since)
      .filter((n) => n.event.kind === "chatMessage")
      .map((n) => n.userId);
  }

  it("Worker 发送后只提醒发布 Member（m1），不提醒 orgId、其他 Member 和发送者", async () => {
    const { chat, notifier, assignment, org } = await orgGrabbedAssignment();
    const before = notifier.items.length;

    await chat.send(worker, assignment.id, "明天 9 点到");

    expect(chatMessageUserIds(notifier.items, before)).toEqual(["m1"]);
    // 任何情况都不 publish 给 orgId（非用户 id），也不打扰其他 Member
    expect(
      notifier.items.filter(
        (n) =>
          n.userId === org.id ||
          n.userId === "creator" ||
          n.userId === "admin2",
      ),
    ).toEqual([]);
  });

  it("发布 Member 被移除后改发全部 admin，不再提醒被移除的人", async () => {
    const { chat, repo, notifier, assignment, org } =
      await orgGrabbedAssignment();
    await repo.removeOrganizationMember(org.id, "m1");
    const before = notifier.items.length;

    await chat.send(worker, assignment.id, "改发管理员");

    expect(chatMessageUserIds(notifier.items, before).sort()).toEqual([
      "admin2",
      "creator",
    ]);
    // 之后没有再发给被移除的 m1 或 orgId（Grab 时的 jobGrabbed 不算）
    expect(
      notifier.items
        .slice(before)
        .filter((n) => n.userId === org.id || n.userId === "m1"),
    ).toEqual([]);
  });

  it("Member 发送后只提醒 Worker，不提醒其他 Member 也不提醒发送者", async () => {
    const { chat, notifier, assignment, org } = await orgGrabbedAssignment();
    const before = notifier.items.length;

    // 由非发布人的 admin（creator）发送：若误走 recipientsFor，发布人 m1
    // 会收到提醒，这里就能看出来
    await chat.send(orgCreator, assignment.id, "成员只提醒 Worker");

    expect(chatMessageUserIds(notifier.items, before)).toEqual(["w1"]);
    expect(
      notifier.items
        .slice(before)
        .filter((n) => n.event.kind === "chatMessage")
        .map((n) => n.userId),
    ).not.toContain("m1");
    expect(
      notifier.items.filter(
        (n) =>
          n.userId === org.id ||
          n.userId === "creator" ||
          n.userId === "admin2",
      ),
    ).toEqual([]);
  });

  it("发送者本人不在收件人里：Worker 兼任该 org 的 admin 时也不提醒自己", async () => {
    const { chat, repo, notifier, assignment, org } =
      await orgGrabbedAssignment();
    // w1 同时是这个 org 的 admin，且发布人 m1 已被移除：改发全部 admin
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "w1",
      role: "admin",
    });
    await repo.removeOrganizationMember(org.id, "m1");
    const before = notifier.items.length;

    await chat.send(worker, assignment.id, "别提醒我自己");

    expect(chatMessageUserIds(notifier.items, before).sort()).toEqual([
      "admin2",
      "creator",
    ]);
  });

  it("通知写入失败不影响发送：消息照常入库，每个收件人只记一条日志", async () => {
    const ctx = await orgGrabbedAssignment();
    const chat = createChat({
      clock: ctx.clock,
      repo: ctx.repo,
      store: ctx.store,
      notifier: new PublishFailsNotifier(),
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const message = await chat.send(
      worker,
      ctx.assignment.id,
      "通知发不出去也要送到",
    );

    expect(message.body.text).toBe("通知发不出去也要送到");
    // 只提醒 m1 一个收件人，也只记一条日志
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).not.toContain(
      "notification channel down",
    );
    error.mockRestore();
  });

  it("多个收件人时逐个 publish：一个失败不影响下一个，每个各记一条日志", async () => {
    const ctx = await orgGrabbedAssignment();
    // 发布人 m1 被移除后改发两个 admin
    await ctx.repo.removeOrganizationMember(ctx.org.id, "m1");
    const attempted: string[] = [];
    class RecordingFailsNotifier extends FakeNotifier {
      publish(userId: string): Promise<void> {
        attempted.push(userId);
        return Promise.reject(new Error("notification channel down"));
      }
    }
    const chat = createChat({
      clock: ctx.clock,
      repo: ctx.repo,
      store: ctx.store,
      notifier: new RecordingFailsNotifier(),
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const message = await chat.send(
      worker,
      ctx.assignment.id,
      "两个 admin 都要试",
    );

    expect(message.body.text).toBe("两个 admin 都要试");
    expect(attempted.sort()).toEqual(["admin2", "creator"]);
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });

  it("收件人解析查库失败：消息已入库，send 不抛错，只记一条日志", async () => {
    const ctx = await orgGrabbedAssignment();
    const repo = Object.create(ctx.repo) as typeof ctx.repo;
    repo.getOrganization = () => Promise.reject(new Error("db down"));
    const chat = createChat({
      clock: ctx.clock,
      repo,
      store: ctx.store,
      notifier: ctx.notifier,
    });
    const before = ctx.notifier.items.length;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const message = await chat.send(
      worker,
      ctx.assignment.id,
      "查库失败也要送到",
    );

    expect(message.body.text).toBe("查库失败也要送到");
    expect(
      (await ctx.store.listByAssignment(ctx.assignment.id)).map(
        (m) => m.body.text,
      ),
    ).toEqual(["查库失败也要送到"]);
    expect(ctx.notifier.items.length).toBe(before);
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).not.toContain("db down");
    error.mockRestore();
  });
});

describe("chat.send 落库", () => {
  it("被拒的正文不写库、不发通知（除 Grab 通知外没有别的）", async () => {
    const { chat, store, notifier, job, assignment } =
      await grabbedAssignment();

    for (const bad of ["a\tb", "a\0b", "", "   ", "a".repeat(2001), 42]) {
      await expect(chat.send(worker, assignment.id, bad)).rejects.toThrow();
    }

    expect(await store.listByAssignment(assignment.id)).toEqual([]);
    // 只有 Grab 时那一条通知
    expect(notifier.items).toEqual([
      expect.objectContaining({
        userId: "r1",
        event: { kind: "jobGrabbed", jobId: job.id },
      }),
    ]);
  });

  it("双方各发一条：按插入顺序返回，lang 按内容识别（EXE-010）", async () => {
    const { chat, assignment, clock } = await grabbedAssignment();

    const first = await chat.send(worker, assignment.id, "明天几点到？");
    clock.advance(30_000);
    const second = await chat.send(requester, assignment.id, "9 o'clock");

    expect(first).toMatchObject({
      assignmentId: assignment.id,
      senderId: "w1",
      // 英文界面发出、内容是中文：按内容识别成 zh-CN，不再按界面语言
      // 存成 en（EXE-010）。
      body: { text: "明天几点到？", lang: "zh-CN" },
    });
    expect(second.body).toEqual({ text: "9 o'clock", lang: "en" });
    expect(first.sentAt.getTime()).toBe(NOW.getTime());
    expect(second.sentAt.getTime()).toBe(NOW.getTime() + 30_000);

    const messages = await chat.list(worker, assignment.id);
    expect(messages.map((m) => m.id)).toEqual([first.id, second.id]);
  });

  it("英文消息存 en；纯数字 / emoji 识别不出，回落发送者界面语言", async () => {
    const { chat, assignment } = await grabbedAssignment();

    // 夹具用户没有 lang 偏好（界面 en）：拉丁字母内容识别出 en。
    const english = await chat.send(worker, assignment.id, "See you at 9");
    expect(english.body).toEqual({ text: "See you at 9", lang: "en" });
    // 纯数字 / emoji：两类字符都没有，回落发送者的界面语言 en。
    const digits = await chat.send(worker, assignment.id, "9:30 👍");
    expect(digits.body).toEqual({ text: "9:30 👍", lang: "en" });
  });

  it("中文界面的发送者发纯数字：回落界面语言 zh-CN（EXE-010）", async () => {
    const { chat, assignment } = await grabbedAssignment();

    const message = await chat.send(
      { ...worker, lang: "zh-CN" },
      assignment.id,
      "9:30 👍",
    );
    expect(message.body).toEqual({ text: "9:30 👍", lang: "zh-CN" });
  });
});
