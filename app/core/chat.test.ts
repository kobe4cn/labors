import { describe, expect, it, vi } from "vitest";

import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  FakeTranslator,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { createMarketplace } from "./marketplace";
import { createChat, InMemoryChatStore, validateChatBody } from "./chat";
import { ChatAccessError, ChatReadOnlyError } from "./chat";
import type { ChatStore } from "./chat";
import type { User } from "./ports";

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

function setup() {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  const notifier = new FakeNotifier();
  const store = new InMemoryChatStore();
  const marketplace = createMarketplace({
    clock,
    repo,
    payments: new FakePaymentGateway(),
    notifier,
    translator: new FakeTranslator(),
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
  });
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

/** 推进到 accepted：Acceptance 之前双方各发一条消息，供只读用例查看。 */
async function acceptedAssignment() {
  const ctx = await grabbedAssignment();
  await ctx.chat.send(worker, ctx.assignment.id, "明天几点到？");
  await ctx.chat.send(requester, ctx.assignment.id, "9 点");
  await ctx.marketplace.checkIn("w1", ctx.assignment.id, {
    beforePhotos: ["before-photo-bytes"],
  });
  await ctx.marketplace.submitCompletionEvidence("w1", ctx.assignment.id, {
    photos: ["after-photo-bytes-1", "after-photo-bytes-2"],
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
    expect(validateChatBody("搬一台冰箱下楼，谢谢")).toBe("搬一台冰箱下楼，谢谢");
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

describe("新消息通过 Notifier 提醒对方", () => {
  it("Worker 发送后只提醒 Requester：事件只带 Assignment 编号，不含正文、手机号和 job id", async () => {
    const { chat, notifier, job, assignment } = await grabbedAssignment();
    // Grab 已经提醒过 r1 一次；从这里之后的通知才算新消息的
    const before = notifier.items.length;
    const bodyText = "明天 9 点到，打我电话 021 000 0002";

    await chat.send(worker, assignment.id, bodyText);

    expect(notifier.items.slice(before)).toEqual([
      {
        id: expect.any(String),
        userId: requester.id,
        event: { kind: "chatMessage", assignmentId: assignment.id },
        createdAt: expect.any(Date),
        readAt: null,
      },
    ]);
    // 事件里除 kind 和 Assignment 编号外什么都没有（#27）
    const event = JSON.stringify(notifier.items[before].event);
    expect(event).not.toContain(bodyText);
    expect(event).not.toContain(worker.phone);
    expect(event).not.toContain(requester.phone);
    expect(event).not.toContain(job.id);
  });

  it("Requester 发送后只提醒 Worker", async () => {
    const { chat, notifier, assignment } = await grabbedAssignment();
    const before = notifier.items.length;

    await chat.send(requester, assignment.id, "9 点麻烦到楼下");

    expect(notifier.items.slice(before)).toEqual([
      expect.objectContaining({
        userId: worker.id,
        event: { kind: "chatMessage", assignmentId: assignment.id },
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

    const message = await chat.send(worker, ctx.assignment.id, "通知发不出去也要送到");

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

describe("chat.send 落库", () => {
  it("被拒的正文不写库、不发通知（除 Grab 通知外没有别的）", async () => {
    const { chat, store, notifier, job, assignment } = await grabbedAssignment();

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

  it("双方各发一条：按插入顺序返回，lang 取发送者语言（缺省 en）", async () => {
    const { chat, assignment, clock } = await grabbedAssignment();

    const first = await chat.send(worker, assignment.id, "明天几点到？");
    clock.advance(30_000);
    const second = await chat.send(requester, assignment.id, "9 o'clock");

    expect(first).toMatchObject({
      assignmentId: assignment.id,
      senderId: "w1",
      body: { text: "明天几点到？", lang: "en" },
    });
    expect(second.body).toEqual({ text: "9 o'clock", lang: "en" });
    expect(first.sentAt.getTime()).toBe(NOW.getTime());
    expect(second.sentAt.getTime()).toBe(NOW.getTime() + 30_000);

    const messages = await chat.list(worker, assignment.id);
    expect(messages.map((m) => m.id)).toEqual([first.id, second.id]);
  });
});
