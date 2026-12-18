// recordGatewayRefundEvent 的落库与告警（#2130）：用 InMemory repo，
// 告警断言 console.error 的完整文案与条数（opsAlert 打一行 [ops-alert]）。
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { InMemoryRepository } from "./fakes";
import {
  recordGatewayRefundEvent,
  type GatewayRefundEventNotice,
} from "./gateway-refund-events";

const T1 = new Date("2026-12-10T08:00:00.000Z");
const T2 = new Date("2026-12-10T09:00:00.000Z");

let errorSpy: Mock<typeof console.error>;

beforeEach(() => {
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function notice(
  overrides: Partial<GatewayRefundEventNotice> = {},
): GatewayRefundEventNotice {
  return {
    refundId: "re_1",
    paymentIntentId: "pi_1",
    amount: 2_000,
    status: "succeeded",
    at: T1,
    ...overrides,
  };
}

function alertLines(): string[] {
  return errorSpy.mock.calls.map((args) => String(args[0]));
}

describe("recordGatewayRefundEvent：origin", () => {
  it("不带 ledgerEntryId → 记为 external，金额与 PaymentIntent 原样落库，不告警", async () => {
    const repo = new InMemoryRepository();
    await recordGatewayRefundEvent({ repo }, notice());
    expect(await repo.listGatewayRefundEvents()).toEqual([
      {
        refundId: "re_1",
        paymentIntentId: "pi_1",
        amount: 2_000,
        origin: "external",
        status: "succeeded",
        recordedAt: T1,
        updatedAt: T1,
      },
    ]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("带 ledgerEntryId → 记为 platform", async () => {
    const repo = new InMemoryRepository();
    await recordGatewayRefundEvent({ repo }, notice({ ledgerEntryId: "le-1" }));
    const [event] = await repo.listGatewayRefundEvents();
    expect(event.origin).toBe("platform");
  });
});

describe("recordGatewayRefundEvent：首次转失败告警", () => {
  it.each(["failed", "canceled"] as const)(
    "succeeded 后转 %s：打一条 refund-failed，只带 refundId / paymentIntentId / origin；存储转失败",
    async (failed) => {
      const repo = new InMemoryRepository();
      await recordGatewayRefundEvent({ repo }, notice({ ledgerEntryId: "le-1" }));
      await recordGatewayRefundEvent(
        { repo },
        notice({ ledgerEntryId: "le-1", status: failed, at: T2 }),
      );
      expect(alertLines()).toEqual([
        "[ops-alert] refund-failed refundId=re_1 paymentIntentId=pi_1 origin=platform",
      ]);
      const [event] = await repo.listGatewayRefundEvents();
      expect(event.status).toBe(failed);
    },
  );

  it("首个事件就是 failed（没见过 created）：同样告警一次", async () => {
    const repo = new InMemoryRepository();
    await recordGatewayRefundEvent({ repo }, notice({ status: "failed" }));
    expect(alertLines()).toEqual([
      "[ops-alert] refund-failed refundId=re_1 paymentIntentId=pi_1 origin=external",
    ]);
  });

  it("同一 failed 事件重放：不再告警", async () => {
    const repo = new InMemoryRepository();
    await recordGatewayRefundEvent({ repo }, notice());
    const failed = notice({ status: "failed", at: T2 });
    await recordGatewayRefundEvent({ repo }, failed);
    await recordGatewayRefundEvent({ repo }, failed);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("failed 之后再来 canceled：已是终态，不再告警", async () => {
    const repo = new InMemoryRepository();
    await recordGatewayRefundEvent({ repo }, notice({ status: "failed" }));
    await recordGatewayRefundEvent({ repo }, notice({ status: "canceled", at: T2 }));
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("先写 succeeded@t2 再到 failed@t1（乱序的旧事件被守卫挡住）：不告警，存储仍是 succeeded", async () => {
    const repo = new InMemoryRepository();
    await recordGatewayRefundEvent({ repo }, notice({ at: T2 }));
    await recordGatewayRefundEvent({ repo }, notice({ status: "failed", at: T1 }));
    expect(errorSpy).not.toHaveBeenCalled();
    const [event] = await repo.listGatewayRefundEvents();
    expect(event.status).toBe("succeeded");
  });

  it.each(["pending", "requires_action", "succeeded"] as const)(
    "转 %s 不告警",
    async (status) => {
      const repo = new InMemoryRepository();
      await recordGatewayRefundEvent({ repo }, notice({ status: "pending" }));
      await recordGatewayRefundEvent({ repo }, notice({ status, at: T2 }));
      expect(errorSpy).not.toHaveBeenCalled();
    },
  );
});
