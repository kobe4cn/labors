// 服务端 Marketplace 组装（#168）：懒建单例、依赖齐全（旧指引漏过 sms），
// 以及支付网关的选择（#1452）：只有 PAYMENT_GATEWAY=fake（Vitest 的
// test.env 默认设了）用 Fake，置空后 dev 和生产都走 Stripe 适配器，缺
// STRIPE_SECRET_KEY 建网关即抛错、只点名变量。#356：Warranty Claim 的服务端组装（store
// 单例、超时规则注入 dueRules、getServerWarrantyClaims）也在这层测；
// #393：jobExpiryRule 注入 dueRules 的接线同样在这层测（假 Date 推时间）；
// #863：refundDispatchRule 注入 dueRules 的接线也在这层测。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StripeGatewayOptions } from "../payments/stripe-gateway.server";
import {
  SMS_ENV_VARS,
  SMS_REQUIRED_ENV_VARS,
} from "../sms/sms-sender.server";
import { PRODUCTION_BANK_ACCOUNT_KEYS } from "../test/bank-account-keys";
// 支付手续费保持 0（#2959 前的口径）：这里的收款金额/账本断言是组装
// 层的，两相加口径写的；三项合计本身由 marketplace.test.ts 的 #2959
// 用例专测。
import { useZeroPaymentFee } from "../test/fee-rate-fixtures";
import type { InMemoryDisputeStore } from "./dispute";
import { FakeNotifier, InMemoryRepository } from "./fakes";
import type { InMemoryIdentityVerificationStore } from "./identity-verification";
import { preconditionOf } from "./marketplace/shared";
import type { Marketplace } from "./marketplace";
import type {
  AutoGrabRule,
  CreatePaymentIntentInput,
  NewJob,
  PaymentGateway,
  PaymentIntentInfo,
  RefundInput,
} from "./ports";
import { DEFAULT_AUTO_GRAB_CONFIG } from "./ports/open-phase";
import type { SmsNotifierDeps } from "./sms-notifier";
import type { WarrantyClaimStore } from "./warranty-claim";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  production: false,
  poolCalls: 0,
  repoCalls: 0,
  marketplaceSms: [] as unknown[],
  marketplaceClock: [] as unknown[],
  stores: [] as WarrantyClaimStore[],
  notifiers: [] as FakeNotifier[],
  smsNotifierDeps: [] as SmsNotifierDeps[],
  instantWraps: [] as unknown[],
  disputeStores: [] as InMemoryDisputeStore[],
  identityVerificationStores: [] as InMemoryIdentityVerificationStore[],
  // #1010：createStripeGateway 收到的 secret key（按调用顺序）；
  // #1451：同一次调用收到的可选项（apiBase 在里面），下标与 stripeKeys 对应；
  // stripeStub 置值时工厂返回它，否则委托真适配器（构造不联网）。
  stripeKeys: [] as string[],
  stripeOptions: [] as (StripeGatewayOptions | undefined)[],
  stripeStub: undefined as PaymentGateway | undefined,
  // #1452 的 .env 用例：startupEnv 读这个路径的 .env，代替 process.chdir
  // （Stryker 在 worker 线程里跑 vitest，worker 里不支持 chdir）。
  dotenvPath: undefined as string | undefined,
  // #2471：两条推送规则收到的 deps（smsAllows 接线）。
  newJobPushRuleDeps: [] as Parameters<
    typeof import("./new-job-push-rule").newJobPushRule
  >[0][],
  openPhasePushRuleDeps: [] as Parameters<
    typeof import("./open-phase-push-rule").openPhasePushRule
  >[0][],
  // #2568：autoGrabRule 收到的 deps（verifiedWorkers 接线）。
  autoGrabRuleDeps: [] as Parameters<
    typeof import("./auto-grab-rule").autoGrabRule
  >[0][],
}));

vi.mock("./auto-grab-rule", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auto-grab-rule")>();
  return {
    ...actual,
    autoGrabRule: (deps: Parameters<typeof actual.autoGrabRule>[0]) => {
      state.autoGrabRuleDeps.push(deps);
      return actual.autoGrabRule(deps);
    },
  };
});

vi.mock("../config/startup-env.server", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../config/startup-env.server")>();
  return {
    ...actual,
    startupEnv: (env?: Record<string, string | undefined>) =>
      actual.startupEnv(env, state.dotenvPath),
  };
});

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("./fakes");
  return {
    // repoCalls 计数：真实现第一次调用就建连接池，「缺短信配置时不建池」
    // 要靠它断言（getServerPool 的计数覆盖不到 getServerRepository）。
    getServerRepository: () => {
      state.repoCalls += 1;
      return (state.repo ??= new InMemoryRepository());
    },
    // 计数用于断言懒加载：import 模块不能建池（构建期静态执行的约束）。
    getServerPool: () => {
      state.poolCalls += 1;
      return { end: async () => {} } as unknown as import("pg").Pool;
    },
    closeServerRepository: async () => {},
  };
});

// Postgres 版 store 换成内存实现：不用连库就能断言组装与超时接线；
// 构造时登记实例，测试里好拿到门面内部共享的那个单例。
vi.mock("../db/postgres-warranty-claim-store", async () => {
  const { InMemoryWarrantyClaimStore } = await import("./warranty-claim");
  return {
    PostgresWarrantyClaimStore: class extends InMemoryWarrantyClaimStore {
      constructor() {
        // #758：接线用例经 assignRepair 造进行中的返修单，cap 检查要读
        // 账本（AtomicLedger），把共享的 Repository 传进去。
        super(state.repo);
        state.stores.push(this);
      }
    },
  };
});

// Postgres 版 Dispute store 同样换成内存实现（#587）：组装给
// marketplace.rateAssignment 注入的就是这个单例（与 getServerDisputes
// 共享），构造时登记实例，测试里好拿到它往里放 Dispute 记录。
vi.mock("../db/postgres-dispute-store", async () => {
  const { InMemoryDisputeStore } = await import("./dispute");
  return {
    PostgresDisputeStore: class extends InMemoryDisputeStore {
      constructor() {
        // confirmWithEntries 要记账（AtomicLedger），把共享的 Repository
        // 传进去（写法同上面的 warranty claim store mock）。
        super(state.repo);
        state.disputeStores.push(this);
      }
    },
  };
});

// Postgres 版核验 store 同样换成内存实现（#2567）：组装给两条推送规则
//（#2568 的 verifiedWorkers）与 autoGrabRule（#2758 的 workRights）的
// 门禁闭包调到的就是这个单例，构造时登记实例，测试里好
// 拿到它往里放核验记录。
vi.mock("../db/postgres-identity-verification-store", async () => {
  const { InMemoryIdentityVerificationStore } = await import(
    "./identity-verification"
  );
  return {
    PostgresIdentityVerificationStore: class extends InMemoryIdentityVerificationStore {
      constructor() {
        super();
        state.identityVerificationStores.push(this);
      }
    },
  };
});

// #1010：Stripe 适配器工厂换成记录调用的替身：记下传入的 secret key；
// #1451：第二个参数（可选的 apiBase）也记下来、原样透传给真工厂；
// 用例置了 stripeStub 就返回它（断言 Marketplace 真的用这个网关收款），
// 没置就委托真工厂（构造不联网，payout 直接抛「不支持」）。
// 绝不发真实 Stripe 请求：要调 createPaymentIntent 的用例都必须置替身。
vi.mock("../payments/stripe-gateway.server", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../payments/stripe-gateway.server")>();
  return {
    ...actual,
    createStripeGateway: (
      secretKey: string,
      options: StripeGatewayOptions = {},
    ) => {
      state.stripeKeys.push(secretKey);
      state.stripeOptions.push(options);
      return state.stripeStub ?? actual.createStripeGateway(secretKey, options);
    },
  };
});

vi.mock("../photos/photo-store.server", async () => {
  const { InMemoryPhotoStore } = await import("./fakes");
  return { getServerPhotoStore: () => new InMemoryPhotoStore() };
});

// Postgres 版通知渠道换成内存实现（适配器本身连库的行为在
// app/db/postgres-repository.test.ts 的 PostgresNotifier 契约里测），
// 这里只断言组装接线；构造时登记实例，测试里好拿到组装注入的那个。
vi.mock("../db/postgres-notifier", async () => {
  const { FakeNotifier } = await import("./fakes");
  return {
    PostgresNotifier: class extends FakeNotifier {
      constructor() {
        super();
        state.notifiers.push(this);
      }
    },
  };
});

// #647：marketplace 的通知渠道在 PostgresNotifier 外包了一层短信组合
// （SmsNotifier）。这里换成纯转发 inner 的替身：构造时登记注入的依赖，
// 好断言组装接线（inner 是哪个实例、sms / users 来自哪里）；组合行为
// 本身的测试在 app/core/sms-notifier.test.ts。
vi.mock("./sms-notifier", () => ({
  SmsNotifier: class {
    constructor(deps: SmsNotifierDeps) {
      state.smsNotifierDeps.push(deps);
      this.inner = deps.inner;
    }

    readonly inner: SmsNotifierDeps["inner"];

    publish(...args: Parameters<SmsNotifierDeps["inner"]["publish"]>) {
      return this.inner.publish(...args);
    }

    listFor(...args: Parameters<SmsNotifierDeps["inner"]["listFor"]>) {
      return this.inner.listFor(...args);
    }

    listPageFor(
      ...args: Parameters<SmsNotifierDeps["inner"]["listPageFor"]>
    ) {
      return this.inner.listPageFor(...args);
    }

    findFor(...args: Parameters<SmsNotifierDeps["inner"]["findFor"]>) {
      return this.inner.findFor(...args);
    }

    unreadCount(
      ...args: Parameters<SmsNotifierDeps["inner"]["unreadCount"]>
    ) {
      return this.inner.unreadCount(...args);
    }

    markRead(...args: Parameters<SmsNotifierDeps["inner"]["markRead"]>) {
      return this.inner.markRead(...args);
    }
  },
}));

vi.mock("../env.server", async () => ({
  isProduction: () => state.production,
}));

// #693：包装换成记录调用的替身（记录后委托真包装）——这里只断言组装
// 接线（非生产包、生产不包）；#694 起 publishJob 落 pendingPayment，
// 真包装的 confirmJobPayment 才把 Job 转 open；withInstantPayment 自身
// 的行为在 app/core/fakes/instant-payment.test.ts。
// 记下 createMarketplace 收到的 sms：Requester 侧提醒短信（验收提醒、
// 过期提醒）走这一路，与 SmsNotifier 的 sms 必须是同一个出口（#796 审查）。
vi.mock("./marketplace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./marketplace")>();
  return {
    ...actual,
    createMarketplace: (deps: Parameters<typeof actual.createMarketplace>[0]) => {
      state.marketplaceSms.push(deps.sms);
      state.marketplaceClock.push(deps.clock);
      return actual.createMarketplace(deps);
    },
  };
});

// #2471：记录两条推送规则收到的 deps 后委托真实现（规则照常跑，既有
// 的 dueRules 接线用例不受影响）。
vi.mock("./new-job-push-rule", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./new-job-push-rule")>();
  return {
    // openPhasePushRule 复用同一条每轮额度默认值（#3151），mock 要带上。
    ...actual,
    newJobPushRule: (
      deps: Parameters<typeof actual.newJobPushRule>[0],
    ) => {
      state.newJobPushRuleDeps.push(deps);
      return actual.newJobPushRule(deps);
    },
  };
});

vi.mock("./open-phase-push-rule", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("./open-phase-push-rule")
  >();
  return {
    openPhasePushRule: (
      deps: Parameters<typeof actual.openPhasePushRule>[0],
    ) => {
      state.openPhasePushRuleDeps.push(deps);
      return actual.openPhasePushRule(deps);
    },
  };
});

vi.mock("./fakes/instant-payment", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./fakes/instant-payment")>();
  return {
    withInstantPayment: (inner: Marketplace) => {
      state.instantWraps.push(inner);
      return actual.withInstantPayment(inner);
    },
  };
});

beforeEach(async () => {
  state.repo = new InMemoryRepository();
  await useZeroPaymentFee(state.repo);
  state.production = false;
  state.poolCalls = 0;
  state.repoCalls = 0;
  state.marketplaceSms = [];
  state.marketplaceClock = [];
  state.stores = [];
  state.notifiers = [];
  state.smsNotifierDeps = [];
  state.instantWraps = [];
  state.disputeStores = [];
  state.identityVerificationStores = [];
  state.stripeKeys = [];
  state.stripeOptions = [];
  state.stripeStub = undefined;
  state.dotenvPath = undefined;
  state.newJobPushRuleDeps = [];
  state.openPhasePushRuleDeps = [];
  state.autoGrabRuleDeps = [];
  stubFakeSmsEnv();
  stubStripeEnv();
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// #796、#1454：组装经 getServerSmsSender 读 AWS_SMS_*，开发和生产是同一条
// 规则——3 个必填项缺任何一个都抛错，没有只给开发的日志退路。所以每条
// 用例默认就配好 3 个假值（可选的 origination 留空串），要测缺配置的用例
// 再调 stubMissingSmsEnv()。4 个变量都要 stub 成非 undefined：留 undefined
// 的话 getServerSmsSender 会从宿主机 .env 读进值，结果取决于开发者本地
// 的 .env。SMS_ALLOWLIST 同理给空串（#2470：非生产时它为 undefined 也会
// 读 .env）。
function stubFakeSmsEnv(): void {
  vi.stubEnv("AWS_SMS_REGION", "ap-southeast-2");
  vi.stubEnv("AWS_SMS_ACCESS_KEY_ID", "test-key");
  vi.stubEnv("AWS_SMS_SECRET_ACCESS_KEY", "test-secret");
  vi.stubEnv("AWS_SMS_ORIGINATION_IDENTITY", "");
  vi.stubEnv("SMS_ALLOWLIST", "");
}

/** 全不配（4 个变量都是空串）：给测「缺配置」的用例用。 */
function stubMissingSmsEnv(): void {
  for (const name of SMS_ENV_VARS) {
    vi.stubEnv(name, "");
  }
  vi.stubEnv("SMS_ALLOWLIST", "");
}

/**
 * #1452：走 Stripe 分支——把 vite.config.ts 的 test.env 给的
 * PAYMENT_GATEWAY=fake 置成空串（显式空串不会被宿主机 .env 补上）。不调
 * 它的用例都用 Fake 网关。
 */
function useStripeGateway(): void {
  vi.stubEnv("PAYMENT_GATEWAY", "");
}

/** dev 和生产都要配的 3 个 Stripe 变量（#1452），给测试密钥假值。 */
function stubTestStripeKeys(): void {
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
  vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_fake");
}

// #1010：网关与收款开关读 STRIPE_*。五个变量都 stub 成空串（写法同
// stubMissingSmsEnv）——留 undefined 的话真模块会 loadEnvFile 读宿主机
// .env，开发者本地配过 key（或 #1451 的 STRIPE_API_BASE）就会让「生产
// 没配」的用例翻车。要配的用例自己再 stub 成假值。
function stubStripeEnv(): void {
  vi.stubEnv("STRIPE_SECRET_KEY", "");
  vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
  vi.stubEnv("STRIPE_ALLOW_TEST_KEYS", "");
  vi.stubEnv("STRIPE_API_BASE", "");
}

describe("getServerMarketplace", () => {
  it("PAYMENT_GATEWAY=fake（Vitest）：能组装并跑通 publishJob（含 Service Fee 记账）", async () => {
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const job = await marketplace.publishJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 15000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date(Date.now() + 24 * 3600 * 1000),
        end: new Date(Date.now() + 26 * 3600 * 1000),
      },
    });
    expect(job.status).toBe("open");
    const fee = (await marketplace.getLedger()).find(
      (entry) => entry.to === "FEE",
    );
    expect(fee?.amount).toBe(750);
  });

  it("同一次进程内复用单例", async () => {
    const { getServerMarketplace } = await import("./marketplace.server");
    expect(getServerMarketplace()).toBe(getServerMarketplace());
  });

  it("#693：Fake 网关（PAYMENT_GATEWAY=fake）包 withInstantPayment；Stripe 网关在 dev 和生产都不包（#1010、#1452）", async () => {
    const fake = await import("./marketplace.server");
    const fakeMarketplace = fake.getServerMarketplace();
    expect(state.instantWraps).toHaveLength(1);
    expect(state.instantWraps[0]).toBeDefined();

    // Stripe 分支：重置模块清掉单例再组装，不能包——包上会把 Job 直接
    // 确认成 open，绕过真实网关的 webhook 推进。
    useStripeGateway();
    stubTestStripeKeys();
    for (const production of [false, true]) {
      vi.resetModules();
      state.instantWraps = [];
      state.production = production;
      const stripe = await import("./marketplace.server");
      expect(stripe.getServerMarketplace()).not.toBe(fakeMarketplace);
      expect(state.instantWraps).toHaveLength(0);
    }
    expect(state.stripeKeys).toEqual(["sk_test_fake", "sk_test_fake"]);
  });

  it.each([
    ["dev", false],
    ["生产", true],
  ] as const)(
    "#1452：%s 不设 PAYMENT_GATEWAY 时网关是 Stripe 适配器（懒加载单例）；STRIPE_SECRET_KEY 空串当没配，建网关抛错只点名变量",
    async (_label, production) => {
      state.production = production;
      useStripeGateway();
      vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
      const withKey = await import("./marketplace.server");
      expect(withKey.getServerPaymentGateway()).toBe(
        withKey.getServerPaymentGateway(),
      );
      // payout 在 Stripe 适配器里直接抛「不支持」（构造不联网，抛错也
      // 不联网）：用错误文案区分接线到了 Stripe。
      await expect(
        withKey.getServerPaymentGateway().payout("worker-1", 1000),
      ).rejects.toThrow(/Stripe 适配器不支持 payout/);

      // 空串当没配：改回空串再重置模块（beforeEach 不会在用例中途重跑）。
      vi.stubEnv("STRIPE_SECRET_KEY", "");
      vi.resetModules();
      const withoutKey = await import("./marketplace.server");
      expect(() => withoutKey.getServerPaymentGateway()).toThrow(
        new Error("支付网关无法组装：没有配置 STRIPE_SECRET_KEY"),
      );
      // 组装 Marketplace 同样抛（不再有惰性的不可用桩）。
      expect(() => withoutKey.getServerMarketplace()).toThrow(
        new Error("支付网关无法组装：没有配置 STRIPE_SECRET_KEY"),
      );
      expect(state.stripeKeys).toEqual(["sk_test_fake"]);
    },
  );

  it.each([
    ["dev", false],
    ["生产", true],
  ] as const)(
    "#1452：%s 不设开关、配三个测试假值——网关不是 Fake；收款开关 dev 开、生产不放行测试 key 时关",
    async (_label, production) => {
      state.production = production;
      useStripeGateway();
      stubTestStripeKeys();
      const { FakePaymentGateway } = await import("./fakes");
      const mod = await import("./marketplace.server");

      expect(mod.getServerPaymentGateway()).not.toBeInstanceOf(FakePaymentGateway);
      expect(state.stripeKeys).toEqual(["sk_test_fake"]);
      expect(mod.isPaymentCollectionAvailable()).toBe(!production);
      expect(mod.paymentCollectionStatus()).toEqual(
        production
          ? { available: false, testMode: false }
          : { available: true, testMode: true },
      );
    },
  );

  it(".env 里写 PAYMENT_GATEWAY=fake、process.env 里是空串：以 process.env 为准，用 Stripe 网关（#1452，读法同启动判定）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "marketplace-env-"));
    try {
      writeFileSync(join(dir, ".env"), "PAYMENT_GATEWAY=fake\n");
      state.dotenvPath = join(dir, ".env");
      useStripeGateway();
      stubTestStripeKeys();
      const { FakePaymentGateway } = await import("./fakes");
      const mod = await import("./marketplace.server");

      expect(mod.getServerPaymentGateway()).not.toBeInstanceOf(FakePaymentGateway);
      expect(state.stripeKeys).toEqual(["sk_test_fake"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it(".env 里写 PAYMENT_GATEWAY=fake、process.env 里没有：.env 补缺，用 Fake 网关（#1452）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "marketplace-env-"));
    try {
      writeFileSync(join(dir, ".env"), "PAYMENT_GATEWAY=fake\n");
      state.dotenvPath = join(dir, ".env");
      vi.stubEnv("PAYMENT_GATEWAY", undefined);
      const { FakePaymentGateway } = await import("./fakes");
      const mod = await import("./marketplace.server");

      expect(mod.getServerPaymentGateway()).toBeInstanceOf(FakePaymentGateway);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#1010：生产配齐两个 Stripe 密钥时 Marketplace 用 Stripe 网关收款——publishJob 调一次 createPaymentIntent（价格 + Service Fee），Job 停在 pendingPayment、付款记录存替身返回的 intent id", async () => {
    state.production = true;
    useStripeGateway();
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");
    const intents: CreatePaymentIntentInput[] = [];
    const notUsed = (): Promise<never> =>
      Promise.reject(new Error("本用例不应调用"));
    state.stripeStub = {
      payout: notUsed,
      getPaymentIntent: notUsed,
      findSucceededPaymentIntentByJob: notUsed,
      createTopUpPaymentIntent: notUsed,
      cancelPaymentIntent: notUsed,
      refund: notUsed,
      getRefund: notUsed,
      listRefunds: notUsed,
      createCustomer: notUsed,
      createSetupIntent: notUsed,
      getSetupIntent: notUsed,
      getPaymentMethodSummary: notUsed,
      getPaymentMethodCustomerId: notUsed,
      detachPaymentMethod: notUsed,
      createPaymentIntent: async (input) => {
        intents.push(input);
        return {
          id: "pi_test_fake_1010",
          jobId: input.jobId,
          amount: input.amount,
          status: "requires_payment_method",
          clientSecret: "pi_test_fake_1010_secret_fake",
        };
      },
    };
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });

    const job = await marketplace.publishJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 15000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date(Date.now() + 24 * 3600 * 1000),
        end: new Date(Date.now() + 26 * 3600 * 1000),
      },
    });

    expect(state.stripeKeys).toEqual(["sk_test_fake"]);
    // 15000 + general-repair 的 Service Fee 750 = 15750 分。
    expect(intents).toEqual([{ jobId: job.id, amount: 15750 }]);
    // 没包 withInstantPayment：由 webhook 推进，发布后停在 pendingPayment。
    expect(job.status).toBe("pendingPayment");
    expect((await marketplace.getJob(job.id))?.status).toBe("pendingPayment");
    expect(state.instantWraps).toHaveLength(0);
    expect(await state.repo!.getJobPayment(job.id)).toMatchObject({
      paymentIntentId: "pi_test_fake_1010",
      price: 15000,
      fee: 750,
      status: "pending",
    });
  });

  it("PAYMENT_GATEWAY=fake 时配了两个 Stripe 密钥仍用 Fake 网关并包 withInstantPayment——发布后 Job 直接 open，不建 Stripe 网关（#1010、#1452）", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");
    // resetModules 后 ./fakes 会重新求值：FakePaymentGateway 要从同一份
    // 模块注册表里取，instanceof 才有意义。
    const { FakePaymentGateway } = await import("./fakes");
    const { getServerMarketplace, getServerPaymentGateway } =
      await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });

    const job = await marketplace.publishJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 15000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date(Date.now() + 24 * 3600 * 1000),
        end: new Date(Date.now() + 26 * 3600 * 1000),
      },
    });

    expect(getServerPaymentGateway()).toBeInstanceOf(FakePaymentGateway);
    expect(state.instantWraps).toHaveLength(1);
    expect(job.status).toBe("open");
    expect(state.stripeKeys).toEqual([]);
  });

  it("#1010：生产的 STRIPE_SECRET_KEY 全是空白当没配——收款开关关（发布 503）、建网关抛错点名变量、不建 Stripe 网关", async () => {
    state.production = true;
    useStripeGateway();
    vi.stubEnv("STRIPE_SECRET_KEY", "  \n\t ");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");
    const mod = await import("./marketplace.server");

    expect(mod.isPaymentCollectionAvailable()).toBe(false);
    expect(() => mod.getServerPaymentGateway()).toThrow(
      new Error("支付网关无法组装：没有配置 STRIPE_SECRET_KEY"),
    );
    expect(state.stripeKeys).toEqual([]);

    // publishable key 全空白同样当没配。
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", " \n");
    expect(mod.readStripePublishableKey()).toBeUndefined();
    expect(mod.isPaymentCollectionAvailable()).toBe(false);
  });

  it("#1010：生产的 Stripe 密钥带末尾换行——传给 createStripeGateway 与下发的公钥都是去掉空白后的值", async () => {
    state.production = true;
    useStripeGateway();
    // #1179 起生产收款开关还按前缀判模式，用 live 前缀（回调密钥配上，
    // 否则开关仍关）。
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_fake\n");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", " pk_live_fake\r\n");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_fake");
    const mod = await import("./marketplace.server");

    mod.getServerPaymentGateway();

    expect(state.stripeKeys).toEqual(["sk_live_fake"]);
    expect(mod.readStripePublishableKey()).toBe("pk_live_fake");
    expect(mod.isPaymentCollectionAvailable()).toBe(true);
  });

  it("生产环境 Stripe 网关：组装成功，grab 等不动钱的命令照常可用（#49 人的决定 A1）", async () => {
    state.production = true;
    useStripeGateway();
    stubTestStripeKeys();
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const job = await state.repo!.saveJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 15000,
      timeWindow: {
        start: new Date(Date.now() + 24 * 3600 * 1000),
        end: new Date(Date.now() + 26 * 3600 * 1000),
      },
      status: "open",
      publishedAt: new Date(),
    });

    const assignment = await marketplace.grab("worker-1", job.id);

    expect(assignment.status).toBe("grabbed");
  });

  it("生产环境 Stripe 网关：runPayout 不调网关，照常建待转账批次（ADR 0015；适配器的 payout 调用即抛）", async () => {
    state.production = true;
    useStripeGateway();
    stubTestStripeKeys();
    // 生产环境保存银行账户要加密，密钥必配（#1380、#1461）：给一把合法的
    // 测试密钥，不留 undefined 去读宿主机 .env。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", PRODUCTION_BANK_ACCOUNT_KEYS);
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });

    // payout：#1308 起 runPayout 不调网关（ADR 0015），只建「待转账」
    // 批次——Stripe 适配器的 payout 调用即抛，照样能建批：先在账本造一笔 PAYABLE 余额，
    // 给 worker-1 存银行账户（缺账户不入批）。
    await state.repo!.appendLedgerEntry({
      at: new Date(),
      from: "SECURED:job-1",
      to: "PAYABLE:worker-1",
      amount: 1000,
      jobId: "job-1",
      memo: "Acceptance",
    });
    await state.repo!.saveWorkerBankAccount(
      {
        userId: "worker-1",
        accountName: "Worker One",
        accountNumber: "12-3456-0000000-001",
      },
      new Date(),
    );
    const payout = await marketplace.runPayout("operator-1");

    // 建了批次、行待转账、账本记到 PAYOUT_PENDING（没有 PAIDOUT）。
    expect((await marketplace.getPayoutBatch(payout.id))!.lines).toEqual([
      expect.objectContaining({
        workerId: "worker-1",
        amount: 1000,
        recovered: 0,
        status: "pending",
      }),
    ]);
    const payoutEntries = (await state.repo!.listLedgerEntries()).filter(
      (entry) => entry.from === "PAYABLE:worker-1",
    );
    expect(payoutEntries).toEqual([
      expect.objectContaining({
        from: "PAYABLE:worker-1",
        to: "PAYOUT_PENDING:worker-1",
        amount: 1000,
      }),
    ]);
  });

  // 开发和生产是同一条规则（#1454，#1302 的 D3）：没有只给开发的日志
  // 退路，两个环境下缺配置的表现完全一样。
  describe.each([
    ["非生产环境", false],
    ["生产环境", true],
  ] as const)("%s缺 AWS 短信配置", (_label, production) => {
    beforeEach(() => {
      state.production = production;
    });

    // 每次用例里 beforeEach 留的是「3 个必填项 + 空的 origination」，下面逐个
    // 把必填项置空：只缺它时报错只点名它，已配的值一个都不出现。
    it.each(SMS_REQUIRED_ENV_VARS)(
      "只缺 %s：getServerMarketplace 第一次组装就抛错、只点名它，且不缓存、不建池",
      async (missing) => {
        vi.stubEnv(missing, "");
        const { getServerMarketplace } = await import("./marketplace.server");

        let caught: unknown;
        try {
          getServerMarketplace();
        } catch (error) {
          caught = error;
        }
        if (!(caught instanceof Error)) {
          throw new Error("期望 getServerMarketplace 抛出 Error");
        }

        expect(caught.message).toBe(
          `AWS 短信配置缺：${missing}。开发和生产都必须配 3 个必填项（AWS_SMS_ORIGINATION_IDENTITY 可选）`,
        );
        // 错误信息只写变量名，不带已配变量的值（凭据不进日志）。
        expect(caught.message).not.toContain("test-key");
        expect(caught.message).not.toContain("test-secret");
        expect(caught.message).not.toContain("ap-southeast-2");
        // sms 在建池之前先取：报错时不能已经建了数据库连接池；抛错不缓存
        // 单例，再调还是抛、照样不建池。
        expect(state.poolCalls).toBe(0);
        expect(state.repoCalls).toBe(0);
        expect(() => getServerMarketplace()).toThrow(
          `AWS 短信配置缺：${missing}。`,
        );
        expect(state.poolCalls).toBe(0);
        expect(state.repoCalls).toBe(0);
      },
    );

    it("全不配：报错按固定顺序点名 3 个必填项，可选的 origination 不算在内", async () => {
      stubMissingSmsEnv();
      const { getServerMarketplace } = await import("./marketplace.server");

      let caught: unknown;
      try {
        getServerMarketplace();
      } catch (error) {
        caught = error;
      }
      if (!(caught instanceof Error)) {
        throw new Error("期望 getServerMarketplace 抛出 Error");
      }

      expect(caught.message).toBe(
        "AWS 短信配置缺：AWS_SMS_REGION, AWS_SMS_ACCESS_KEY_ID, AWS_SMS_SECRET_ACCESS_KEY。" +
          "开发和生产都必须配 3 个必填项（AWS_SMS_ORIGINATION_IDENTITY 可选）",
      );
    });
  });

  it("#587：disputes 接的是组装的 store 单例——Dispute 结案的单 Worker 能评 Requester，未结案仍拒", async () => {
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    const store = state.disputeStores.at(-1);
    if (store === undefined) {
      throw new Error("组装后应已创建 DisputeStore 单例");
    }

    // repo 直接造数（不经命令层，publishJob 还要求 requester 用户存在）：
    // open Job → grab → 直接推进到 disputed。disputed 不占时间段
    // （grab-limits 的 IN_PROGRESS_STATUSES），同一 Worker 连造两张不冲突。
    const seedDisputed = async () => {
      const job = await state.repo!.saveJob({
        requesterId: "requester-1",
        title: "Garden tidy-up",
        description: { text: "Mow the lawn", lang: "en" },
        price: 15_000,
        timeWindow: {
          start: new Date(Date.now() + 24 * 3600 * 1000),
          end: new Date(Date.now() + 26 * 3600 * 1000),
        },
        status: "open",
        publishedAt: new Date(),
      });
      const grabbed = await state.repo!.claimJob(
        job.id,
        "worker-1",
        new Date(),
      );
      if (grabbed === undefined) {
        throw new Error("claimJob 应成功");
      }
      const disputed = await state.repo!.transitionAssignment(
        { ...grabbed, status: "disputed", disputedAt: new Date() },
        preconditionOf("grabbed", grabbed),
      );
      if (disputed === undefined) {
        throw new Error("transitionAssignment 应成功");
      }
      return { job, assignment: disputed };
    };

    // 反例：Dispute 记录存在但未结案（resolvedAt 没设）——仍按
    // notAccepted 拒（口径同 #582：只提交裁决不算结案）。
    const unresolved = await seedDisputed();
    await store.create({
      assignmentId: unresolved.assignment.id,
      jobId: unresolved.job.id,
      photoRefs: [],
    });
    await expect(
      marketplace.rateAssignment({
        raterId: "worker-1",
        side: "worker",
        assignmentId: unresolved.assignment.id,
        score: 5,
      }),
    ).rejects.toMatchObject({ code: "notAccepted" });

    // 正例：结案（resolvedAt 已设）后 Worker 能评，记到该 Job 的
    // Requester 名下。组装若漏接 disputes（context 兜底成读不到记录），
    // 这一条会按 notAccepted 拒——本用例就是守住这根接线。
    const resolved = await seedDisputed();
    await store.create({
      assignmentId: resolved.assignment.id,
      jobId: resolved.job.id,
      photoRefs: [],
      resolvedAt: new Date(),
    });
    const rating = await marketplace.rateAssignment({
      raterId: "worker-1",
      side: "worker",
      assignmentId: resolved.assignment.id,
      score: 5,
    });
    expect(rating).toMatchObject({
      rateeId: resolved.job.requesterId,
      score: 5,
    });
  });

  it("#1047：recoveries 接的是组装的 store 单例——产生的 Recovery 事件计入 getReliability（组装漏接时 context 兜底成空列表，本用例变红）", async () => {
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    const store = state.stores.at(-1);
    if (store === undefined) {
      throw new Error("组装后应已创建 WarrantyClaimStore 单例");
    }

    // 照 guarantee 流程的形状造数（warranty-claim.ts：refused / timedOut
    // 的 Claim 赔付转 guaranteed 的同一次写入里落 Recovery 事件）：不走
    // 完整 guarantee 命令，这里只守住 store 单例接进了 Reliability。
    const claim = await store.insert({
      assignmentId: "assignment-recovery-1",
      jobId: "job-recovery-1",
      requesterId: "requester-1",
      workerId: "worker-1",
      description: { text: "Tap is leaking.", lang: "en" },
      status: "refused",
      raisedAt: new Date(),
    });
    const guaranteed = await store.transitionWithEntries(
      claim.id,
      ["refused"],
      { status: "guaranteed" },
      [],
      undefined,
      { cause: "refused", source: "guarantee", at: new Date() },
    );
    if (guaranteed === undefined) {
      throw new Error("transitionWithEntries 应成功");
    }

    // refused 扣 20：100 → 80 分，扣分记录带 claimId、kind 是 recovery。
    const assessment = await marketplace.getReliability("worker-1");
    expect(assessment.score).toBe(80);
    expect(assessment.grabBlock).toBeUndefined();
    expect(assessment.factors).toEqual([
      {
        kind: "recovery",
        cause: "refused",
        at: expect.any(Date),
        deduction: 20,
        claimId: claim.id,
      },
    ]);
  });
});

// #1451：生产建 Stripe 网关时读可选的 STRIPE_API_BASE，经 parseApiBaseUrl
// （app/config/api-base-url.ts）校验后作为 apiBase 传给 createStripeGateway。
// 启动判定用的是同一个函数、同样先去首尾空白，所以启动放行的值这里不会
// 抛错；不合规时建网关就抛错——带密钥的请求不能发到没校验过的地址。
describe("Stripe API 地址 STRIPE_API_BASE 的接线（#1451）", () => {
  beforeEach(() => {
    useStripeGateway();
  });

  /** 报错的完整固定文案：在这里写死，不从实现 import——否则等值比较是空过。 */
  const REQUIREMENT =
    "STRIPE_API_BASE 必须是 https:// 地址或本机 http 地址" +
    "（http://127.0.0.1 或 http://localhost），不带路径、查询、片段和用户名";
  /** 不合规用例的值里的标记：出现在报错里就算回显。 */
  const MARKER = "api-base-marker-1451.example";

  it.each([
    ["https 地址", "https://api.stripe.com", "https:", "api.stripe.com", ""],
    ["本机 127.0.0.1", "http://127.0.0.1:4010", "http:", "127.0.0.1", "4010"],
    ["本机 localhost", "http://localhost:4010", "http:", "localhost", "4010"],
  ])(
    "生产配了 %s：值先去掉首尾空白、经 parseApiBaseUrl 校验后作为 apiBase 传给 createStripeGateway",
    async (_label, raw, protocol, hostname, port) => {
      state.production = true;
      vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_fake");
      // 首尾带空白：启动判定先去空白再判，运行时读取也要一样，启动放行的
      // 值才不会在建网关时抛错。
      vi.stubEnv("STRIPE_API_BASE", ` ${raw}\n`);
      const mod = await import("./marketplace.server");

      mod.getServerPaymentGateway();

      expect(state.stripeKeys).toEqual(["sk_live_fake"]);
      expect(state.stripeOptions).toHaveLength(1);
      const apiBase = state.stripeOptions[0]?.apiBase;
      if (!(apiBase instanceof URL)) {
        throw new Error("期望 createStripeGateway 收到 parseApiBaseUrl 解析出的 URL");
      }
      expect(apiBase.protocol).toBe(protocol);
      expect(apiBase.hostname).toBe(hostname);
      expect(apiBase.port).toBe(port);
    },
  );

  // 「不配」和「空串」在读环境变量那一步（readStripeEnv）都得到 undefined，
  // 走的是同一条路径，所以这里只测空串和只有空白。
  it.each([
    ["空串", ""],
    ["只有空白", "  \n\t "],
  ])(
    "生产的 STRIPE_API_BASE 是%s：按没配算，apiBase 是 undefined（SDK 用官方地址）",
    async (_label, raw) => {
      state.production = true;
      vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_fake");
      vi.stubEnv("STRIPE_API_BASE", raw);
      const mod = await import("./marketplace.server");

      mod.getServerPaymentGateway();

      expect(state.stripeKeys).toEqual(["sk_live_fake"]);
      expect(state.stripeOptions).toHaveLength(1);
      expect(state.stripeOptions[0]?.apiBase).toBeUndefined();
    },
  );

  it.each([
    ["非本机的 http 地址", `http://${MARKER}`],
    ["带路径", `https://${MARKER}/v1`],
    ["带 userinfo", `https://user@${MARKER}`],
  ])(
    "生产配了不合规的地址（%s）：建网关抛错，文案逐字是固定文案（点名变量、不回显值），不建 Stripe 客户端",
    async (_label, raw) => {
      state.production = true;
      vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_fake");
      vi.stubEnv("STRIPE_API_BASE", raw);
      const mod = await import("./marketplace.server");

      let caught: unknown;
      try {
        mod.getServerPaymentGateway();
      } catch (error) {
        caught = error;
      }
      if (!(caught instanceof Error)) {
        throw new Error("期望建 Stripe 网关时抛出 Error");
      }
      expect(caught.message).toBe(REQUIREMENT);
      expect(caught.message).not.toContain(MARKER);

      // 工厂一次都没被调到：Stripe 客户端没建，没有请求发出去。
      expect(state.stripeKeys).toEqual([]);
      expect(state.stripeOptions).toEqual([]);
    },
  );
});

// #2366：只认 Fake 的动钱开关删了（动钱入口统一按收款开关，#2365），
// 改成直接断言单例接的是哪种网关。
describe("getServerPaymentGateway 接哪种网关", () => {
  // 网关是单例：每换一种 PAYMENT_GATEWAY 都要 resetModules 再重新 import；
  // FakePaymentGateway 也要在同一轮 reset 后从 ./fakes 取，instanceof 才
  // 成立（写法同上面 #1010 的用例）。
  async function importGateway(paymentGateway: string) {
    vi.stubEnv("PAYMENT_GATEWAY", paymentGateway);
    vi.resetModules();
    const { FakePaymentGateway } = await import("./fakes");
    const mod = await import("./marketplace.server");
    return { FakePaymentGateway, mod };
  }

  it("PAYMENT_GATEWAY=fake（含两侧带空白）接 FakePaymentGateway；FAKE 不算，接 Stripe 适配器", async () => {
    let { FakePaymentGateway, mod } = await importGateway("fake");
    expect(mod.getServerPaymentGateway()).toBeInstanceOf(FakePaymentGateway);

    ({ FakePaymentGateway, mod } = await importGateway(" fake\n"));
    expect(mod.getServerPaymentGateway()).toBeInstanceOf(FakePaymentGateway);

    stubTestStripeKeys();
    ({ FakePaymentGateway, mod } = await importGateway("FAKE"));
    expect(mod.getServerPaymentGateway()).not.toBeInstanceOf(FakePaymentGateway);
    expect(state.stripeKeys).toEqual(["sk_test_fake"]);
  });

  it("PAYMENT_GATEWAY 置空：dev 和生产都接 Stripe 适配器，不是 Fake（#1452）", async () => {
    useStripeGateway();
    stubTestStripeKeys();

    let { FakePaymentGateway, mod } = await importGateway("");
    expect(mod.getServerPaymentGateway()).not.toBeInstanceOf(FakePaymentGateway);
    expect(state.stripeKeys).toEqual(["sk_test_fake"]);

    state.production = true;
    ({ FakePaymentGateway, mod } = await importGateway(""));
    expect(mod.getServerPaymentGateway()).not.toBeInstanceOf(FakePaymentGateway);
    // stripeKeys 跨两轮累计：生产这轮又建了一次 Stripe 网关。
    expect(state.stripeKeys).toEqual(["sk_test_fake", "sk_test_fake"]);
  });
});

describe("isPaymentCollectionAvailable（#1010：收款开关）", () => {
  it("Fake 网关 true（Stripe 变量全空也是）；Stripe 网关：生产没配 false；只配一个或空串 false；生产配齐（live 前缀 + 回调密钥，#1179）true", async () => {
    const mod = await import("./marketplace.server");
    // Fake（beforeEach 已把四个变量 stub 成空串）。
    expect(mod.isPaymentCollectionAvailable()).toBe(true);

    useStripeGateway();
    state.production = true;
    // 生产没配（空串当没配）。
    expect(mod.isPaymentCollectionAvailable()).toBe(false);
    // 只配 secret key。
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_fake");
    expect(mod.isPaymentCollectionAvailable()).toBe(false);
    // 只配 publishable key（另一个改回空串）。
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_live_fake");
    expect(mod.isPaymentCollectionAvailable()).toBe(false);
    // 两个都配但没配回调密钥：还是 false（#1179：回调推不动会卡在
    // pendingPayment）。
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_fake");
    expect(mod.isPaymentCollectionAvailable()).toBe(false);
    // 配齐回调密钥（live 前缀）：true。
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_fake");
    expect(mod.isPaymentCollectionAvailable()).toBe(true);
  });

  it("#1179：生产测试密钥默认拒绝（sk_test / pk_test、模式不一致都不开），STRIPE_ALLOW_TEST_KEYS 严格等于 \"true\" 才放行", async () => {
    const mod = await import("./marketplace.server");
    useStripeGateway();
    state.production = true;
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_fake");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");
    // 测试密钥、没放行：false。
    expect(mod.isPaymentCollectionAvailable()).toBe(false);
    // 放行开关的值不是严格 "true"（"1"、"TRUE"、空串）都不放行。
    vi.stubEnv("STRIPE_ALLOW_TEST_KEYS", "1");
    expect(mod.isPaymentCollectionAvailable()).toBe(false);
    vi.stubEnv("STRIPE_ALLOW_TEST_KEYS", "TRUE");
    expect(mod.isPaymentCollectionAvailable()).toBe(false);
    vi.stubEnv("STRIPE_ALLOW_TEST_KEYS", "");
    expect(mod.isPaymentCollectionAvailable()).toBe(false);
    // 放行：严格等于 "true"（readStripeEnv 先去首尾空白，带空白的
    // " true " 也在内）。
    vi.stubEnv("STRIPE_ALLOW_TEST_KEYS", "true");
    expect(mod.isPaymentCollectionAvailable()).toBe(true);
    vi.stubEnv("STRIPE_ALLOW_TEST_KEYS", " true ");
    expect(mod.isPaymentCollectionAvailable()).toBe(true);

    // 模式不一致（live + test）放行开关也救不了。
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_fake");
    expect(mod.isPaymentCollectionAvailable()).toBe(false);
  });

  it("#1179：生产回调密钥空串、只有空白都算没配——开关关", async () => {
    const mod = await import("./marketplace.server");
    useStripeGateway();
    state.production = true;
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_live_fake");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
    expect(mod.isPaymentCollectionAvailable()).toBe(false);
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "  \n\t ");
    expect(mod.isPaymentCollectionAvailable()).toBe(false);
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_fake");
    expect(mod.isPaymentCollectionAvailable()).toBe(true);
  });

  it("#1452：dev 的 Stripe 网关视同放行测试密钥，但照样要求两个密钥、回调密钥和模式一致", async () => {
    const mod = await import("./marketplace.server");
    useStripeGateway();
    // 没配。
    expect(mod.isPaymentCollectionAvailable()).toBe(false);
    // 测试密钥、没设 STRIPE_ALLOW_TEST_KEYS、缺回调密钥：false。
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");
    expect(mod.isPaymentCollectionAvailable()).toBe(false);
    // 配上回调密钥：true（不用 STRIPE_ALLOW_TEST_KEYS）。
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_fake");
    expect(mod.isPaymentCollectionAvailable()).toBe(true);
    // 模式不一致：false。
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_live_fake");
    expect(mod.isPaymentCollectionAvailable()).toBe(false);
  });
});

describe("checkPaymentCollectionForPublish（#1179：发布路径的收款开关，配错时告警）", () => {
  // 告警走 opsAlert（console.error 一行 [ops-alert]）。spy 并 mock 掉，
  // 断言完整固定文案与调用次数（#1096：不只断言「被调用过」）。
  function spyOpsAlert() {
    return vi.spyOn(console, "error").mockImplementation(() => {});
  }

  it("生产 + 测试密钥：false 且恰好发一次告警，文案是变量名 + 原因，不含密钥值", async () => {
    const mod = await import("./marketplace.server");
    useStripeGateway();
    state.production = true;
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");
    const alert = spyOpsAlert();

    expect(mod.checkPaymentCollectionForPublish()).toBe(false);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toBe(
      "[ops-alert] stripe-collection-disabled var=STRIPE_SECRET_KEY reason=test-key",
    );
  });

  it("生产 + 模式不一致（两个方向）：false，恰好一次告警 reason=mode-mismatch，不含密钥值", async () => {
    const mod = await import("./marketplace.server");
    useStripeGateway();
    state.production = true;
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_fake");
    const alert = spyOpsAlert();

    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");
    expect(mod.checkPaymentCollectionForPublish()).toBe(false);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toBe(
      "[ops-alert] stripe-collection-disabled var=STRIPE_SECRET_KEY reason=mode-mismatch",
    );

    alert.mockClear();
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_live_fake");
    expect(mod.checkPaymentCollectionForPublish()).toBe(false);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toBe(
      "[ops-alert] stripe-collection-disabled var=STRIPE_SECRET_KEY reason=mode-mismatch",
    );
  });

  it("生产 + 未知前缀：false，恰好一次告警 reason=unknown-key-format，不含密钥值", async () => {
    const mod = await import("./marketplace.server");
    useStripeGateway();
    state.production = true;
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_fake");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_staging_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_live_fake");
    const alert = spyOpsAlert();

    expect(mod.checkPaymentCollectionForPublish()).toBe(false);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toBe(
      "[ops-alert] stripe-collection-disabled var=STRIPE_SECRET_KEY reason=unknown-key-format",
    );
  });

  it("缺密钥、缺回调密钥：false 但不发告警（只是没配全，#1179）", async () => {
    const mod = await import("./marketplace.server");
    useStripeGateway();
    state.production = true;
    const alert = spyOpsAlert();

    // 没配密钥。
    expect(mod.checkPaymentCollectionForPublish()).toBe(false);
    expect(alert).not.toHaveBeenCalled();
    // 配了密钥（测试密钥 + 放行）但缺回调密钥。
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");
    vi.stubEnv("STRIPE_ALLOW_TEST_KEYS", "true");
    expect(mod.checkPaymentCollectionForPublish()).toBe(false);
    expect(alert).not.toHaveBeenCalled();
  });

  it("Stripe 网关：dev 不告警；生产配齐（放行的测试密钥 + 回调密钥）：true 且不发告警", async () => {
    const mod = await import("./marketplace.server");
    useStripeGateway();
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");
    vi.stubEnv("STRIPE_ALLOW_TEST_KEYS", "true");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_fake");
    const alert = spyOpsAlert();

    // dev（state.production 默认 false）。
    expect(mod.checkPaymentCollectionForPublish()).toBe(true);
    expect(alert).not.toHaveBeenCalled();

    state.production = true;
    expect(mod.checkPaymentCollectionForPublish()).toBe(true);
    expect(alert).not.toHaveBeenCalled();
  });
  it("Fake 网关且 Stripe 变量全空：true 且不发告警（Vitest 走 Fake 网关，不要求配 Stripe）", async () => {
    const mod = await import("./marketplace.server");
    // beforeEach 已把 4 个 STRIPE_* stub 成空串；state.production 默认 false。
    const alert = spyOpsAlert();
    expect(mod.checkPaymentCollectionForPublish()).toBe(true);
    expect(alert).not.toHaveBeenCalled();
  });

  // #1180、#1452：Fake 网关（只有 Vitest）恒可用——Stripe 变量配错（测试
  // 密钥没放行、模式不一致、缺回调密钥、未知前缀）也不影响收款开关与告警。
  // dev 和生产一样，判的是网关而不是环境。
  it.each([
    {
      label: "测试密钥、没放行",
      env: { STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_PUBLISHABLE_KEY: "pk_test_fake" },
    },
    {
      label: "测试密钥、放行了、回调密钥齐（预发布同款配置）",
      env: {
        STRIPE_SECRET_KEY: "sk_test_fake",
        STRIPE_PUBLISHABLE_KEY: "pk_test_fake",
        STRIPE_WEBHOOK_SECRET: "whsec_fake",
        STRIPE_ALLOW_TEST_KEYS: "true",
      },
    },
    {
      label: "模式不一致（sk_live + pk_test）",
      env: { STRIPE_SECRET_KEY: "sk_live_fake", STRIPE_PUBLISHABLE_KEY: "pk_test_fake" },
    },
    {
      // 放行的测试密钥 + 缺回调密钥：与「没放行」那组区分开，坏因不同。
      label: "放行测试密钥但缺回调密钥",
      env: {
        STRIPE_SECRET_KEY: "sk_test_fake",
        STRIPE_PUBLISHABLE_KEY: "pk_test_fake",
        STRIPE_ALLOW_TEST_KEYS: "true",
      },
    },
    {
      label: "未知前缀",
      env: { STRIPE_SECRET_KEY: "sk_hello_world", STRIPE_PUBLISHABLE_KEY: "pk_live_fake" },
    },
  ])("Fake 网关 + $label：dev 和生产都收款可用、发布检查 true、不发告警", async ({ env }) => {
    const mod = await import("./marketplace.server");
    for (const [name, value] of Object.entries(env)) {
      vi.stubEnv(name, value);
    }
    const alert = spyOpsAlert();

    for (const production of [false, true]) {
      state.production = production;
      expect(mod.isPaymentCollectionAvailable()).toBe(true);
      expect(mod.checkPaymentCollectionForPublish()).toBe(true);
      expect(mod.paymentCollectionStatus()).toEqual({
        available: true,
        testMode: true,
      });
    }
    expect(alert).not.toHaveBeenCalled();
  });

  it("PAYMENT_GATEWAY=fake + 配错（测试密钥没放行、缺回调密钥）：仍用 Fake 网关并即时确认付款——发布后 Job 直接 open，不建 Stripe 网关", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    // resetModules 后 ./fakes 会重新求值：FakePaymentGateway 要从同一份
    // 模块注册表里取，instanceof 才有意义。
    const { FakePaymentGateway } = await import("./fakes");
    const { getServerMarketplace, getServerPaymentGateway } =
      await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });

    const job = await marketplace.publishJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 15000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date(Date.now() + 24 * 3600 * 1000),
        end: new Date(Date.now() + 26 * 3600 * 1000),
      },
    });

    expect(getServerPaymentGateway()).toBeInstanceOf(FakePaymentGateway);
    expect(state.instantWraps).toHaveLength(1);
    expect(job.status).toBe("open");
    expect(state.stripeKeys).toEqual([]);
    expect(alert).not.toHaveBeenCalled();
  });
});

describe("paymentCollectionStatus（#1179：开关的完整状态，给 #1118 提示票）", () => {
  it("Fake {available:true, testMode:true}；Stripe 网关生产配齐 live 为 {true, false}；放行测试密钥为 {true, true}；不可用为 {false, false}，全程不告警", async () => {
    const mod = await import("./marketplace.server");
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    // Fake（beforeEach 已把变量 stub 成空串）。
    expect(mod.paymentCollectionStatus()).toEqual({
      available: true,
      testMode: true,
    });

    useStripeGateway();
    state.production = true;
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_live_fake");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_fake");
    expect(mod.paymentCollectionStatus()).toEqual({
      available: true,
      testMode: false,
    });

    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");
    vi.stubEnv("STRIPE_ALLOW_TEST_KEYS", "true");
    expect(mod.paymentCollectionStatus()).toEqual({
      available: true,
      testMode: true,
    });

    // 不可用（没放行的测试密钥）：available false，不发告警。
    vi.stubEnv("STRIPE_ALLOW_TEST_KEYS", "");
    expect(mod.paymentCollectionStatus()).toEqual({
      available: false,
      testMode: false,
    });
    expect(alert).not.toHaveBeenCalled();
  });
});

describe("readStripePublishableKey（#1010：付款页要下发的公钥）", () => {
  it("空串当没配返回 undefined，非空串原样返回", async () => {
    const mod = await import("./marketplace.server");
    // beforeEach 已 stub 成空串。
    expect(mod.readStripePublishableKey()).toBeUndefined();
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");
    expect(mod.readStripePublishableKey()).toBe("pk_test_fake");
  });
});

describe("Warranty Claim 的服务端组装（#356）", () => {
  it("懒加载：import 模块不建池；getServerWarrantyClaims() 同一进程复用单例", async () => {
    const mod = await import("./marketplace.server");

    // 路由模块在 npm run build 时会被静态执行：顶层组装不能建池。
    expect(state.poolCalls).toBe(0);

    const claims = mod.getServerWarrantyClaims();
    // #2823 拆 2/3：claims 组装经 getServerNotifier 再取一次池（notifier
    // 单例在这里建，getServerPool 只在建单例时调用）
    expect(state.poolCalls).toBe(2);
    expect(mod.getServerWarrantyClaims()).toBe(claims);
    // 同理 getServerMarketplace 也复用单例（且与 claims 共享同一个池）；
    // 它再经 getServerDisputeStore（#587 评分要读 Dispute 记录）和
    // getServerIdentityVerificationStore（#2524 证件照删除规则）各取
    // 一次池（getServerNotifier 的单例已建、不再取），计数加到 4。
    expect(mod.getServerMarketplace()).toBe(mod.getServerMarketplace());
    expect(state.poolCalls).toBe(4);
  });

  it("生产的 dueRules 注入了超时规则：advanceToNow 把满 5 个工作日的 open Claim 标成 timedOut", async () => {
    const { getServerMarketplace, getServerWarrantyClaims } = await import(
      "./marketplace.server"
    );
    const marketplace = getServerMarketplace();
    const claims = getServerWarrantyClaims();

    // 直接往 store 放一张 14 天前（≥ 5 个工作日）提出的 open Claim，
    // 只验证 dueRules 接线，不经过 raise 的质保校验。
    const store = state.stores.at(-1);
    if (store === undefined) {
      throw new Error("组装后应已创建 WarrantyClaimStore 单例");
    }
    const aged = await store.insert({
      assignmentId: "assignment-1",
      jobId: "job-1",
      requesterId: "requester-1",
      workerId: "worker-1",
      description: { text: "Tap is leaking.", lang: "en" },
      status: "open",
      raisedAt: new Date(Date.now() - 14 * 24 * 3600_000),
    });

    await marketplace.advanceToNow();

    expect((await store.get(aged.id))?.status).toBe("timedOut");
    // 门面与 dueRule 共享同一个 store 单例：timedOut 的 Claim 进了
    // claims 的待处理列表（留给 #331 / #332 的 Operator 处理）。
    expect(await claims.listPending()).toHaveLength(1);
  });

  it("生产的 dueRules 注入了返修单超时规则（#758）：advanceToNow 把满 5 个工作日的 assigned 返修单标成 timedOut、Claim 退回 refused", async () => {
    const { getServerMarketplace, getServerWarrantyClaims } = await import(
      "./marketplace.server"
    );
    const marketplace = getServerMarketplace();
    const claims = getServerWarrantyClaims();

    // 直接往 store 放一张 refused 的 Claim，再经 assignRepair 落一张
    // 14 天前（≥ 5 个工作日）指派的返修单：只验证 dueRules 接线，
    // 不经过 raise / assignRepair 命令的校验。
    const store = state.stores.at(-1);
    if (store === undefined) {
      throw new Error("组装后应已创建 WarrantyClaimStore 单例");
    }
    const claim = await store.insert({
      assignmentId: "assignment-1",
      jobId: "job-1",
      requesterId: "requester-1",
      workerId: "worker-1",
      description: { text: "Tap is leaking.", lang: "en" },
      status: "refused",
      raisedAt: new Date(Date.now() - 15 * 24 * 3600_000),
      respondedAt: new Date(Date.now() - 15 * 24 * 3600_000),
    });
    await store.assignRepair(
      claim.id,
      ["refused", "timedOut"],
      { status: "reassigned" },
      {
        claimId: claim.id,
        jobId: "job-1",
        workerId: "worker-2",
        fee: 8_000,
        status: "assigned",
        assignedBy: "operator-1",
        assignedAt: new Date(Date.now() - 14 * 24 * 3600_000),
      },
      { jobId: "job-1", limit: 100_000 },
    );

    await marketplace.advanceToNow();

    expect((await store.getRepairByClaim(claim.id))?.status).toBe("timedOut");
    // Claim 退回指派前的 refused，重新进待处理列表由财务再选
    expect((await store.get(claim.id))?.status).toBe("refused");
    expect(await claims.listPending()).toHaveLength(1);
  });

  it("生产的 dueRules 注入了 Recovery 滞留规则（#333）：advanceToNow 把满 90 天未扣回的 guaranteed Claim 标成 recoveryEscalated", async () => {
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();

    // 直接往 store 放一张 guaranteed 的 Claim，往共享的 Repository 记一条
    // 91 天前的 Recovery 产生账：只验证 dueRules 接线，不走 guarantee 命令。
    const store = state.stores.at(-1);
    if (store === undefined) {
      throw new Error("组装后应已创建 WarrantyClaimStore 单例");
    }
    const claim = await store.insert({
      assignmentId: "assignment-1",
      jobId: "job-1",
      requesterId: "requester-1",
      workerId: "worker-1",
      description: { text: "Tap is leaking.", lang: "en" },
      status: "guaranteed",
      raisedAt: new Date(Date.now() - 92 * 24 * 3600_000),
    });
    await state.repo!.appendLedgerEntry({
      at: new Date(Date.now() - 91 * 24 * 3600_000),
      from: "RECOVERY:worker-1",
      to: "GUARANTEE",
      amount: 8_000,
      memo: "Recovery for warranty claim (test fixture)",
    });

    await marketplace.advanceToNow();

    expect((await store.get(claim.id))?.status).toBe("recoveryEscalated");
    // 滞留不是待处理口径（listPending 只列 refused / timedOut），留给 #162。
    expect((await store.listByStatuses(["recoveryEscalated"]))).toHaveLength(1);
  });
});

describe("通知的服务端组装（#538）", () => {
  it("getServerNotifier 复用单例，marketplace 发的通知走它（Grab 后 items 里有 jobGrabbed）", async () => {
    const { getServerMarketplace, getServerNotifier } = await import(
      "./marketplace.server"
    );
    // getServerNotifier 返回的就是 mock 子类的实例（登记在 state.notifiers）。
    getServerNotifier();
    const fake = state.notifiers[0];
    if (fake === undefined) {
      throw new Error("组装后应已创建 Notifier 单例");
    }
    expect(getServerNotifier()).toBe(fake);
    expect(state.notifiers).toHaveLength(1);

    // 走一次会发通知的命令：Grab 给 Requester 发 jobGrabbed。
    const marketplace = getServerMarketplace();
    const job = await state.repo!.saveJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 15_000,
      timeWindow: {
        start: new Date(Date.now() + 24 * 3600 * 1000),
        end: new Date(Date.now() + 26 * 3600 * 1000),
      },
      status: "open",
      publishedAt: new Date(),
    });
    await marketplace.grab("worker-1", job.id);

    // 组装注入的就是上面那个单例（没有第二个实例），通知已落在它身上。
    expect(state.notifiers).toHaveLength(1);
    expect(fake.items.map((n) => n.event)).toEqual([
      { kind: "jobGrabbed", jobId: job.id },
    ]);
  });

  it("#647：marketplace 的通知渠道包了 SmsNotifier，inner 是 getServerNotifier 单例，users 是服务端 Repository", async () => {
    const { getServerMarketplace, getServerNotifier } = await import(
      "./marketplace.server"
    );
    const { getServerSmsSender } = await import("../sms/sms-sender.server");
    getServerMarketplace();

    expect(state.smsNotifierDeps).toHaveLength(1);
    const deps = state.smsNotifierDeps[0];
    if (deps === undefined) {
      throw new Error("组装后应已创建 SmsNotifier");
    }
    // 站内通知仍落在 #538 的 PostgresNotifier 单例上（chat.server 与
    // 通知页直接用 getServerNotifier，见 #647 指引）。
    expect(deps.inner).toBe(getServerNotifier());
    expect(deps.users).toBe(state.repo);
    // #796：短信出口来自 getServerSmsSender（同一个实例，一条短信出口）。
    expect(deps.sms).toBe(getServerSmsSender());
    // #1178：SmsNotifier 与 createMarketplace 共用同一份 serverClock。
    expect(state.marketplaceClock).toHaveLength(1);
    expect(deps.clock).toBe(state.marketplaceClock[0]);
    // createMarketplace 的 sms（Requester 侧提醒短信）也是同一个出口。
    expect(state.marketplaceSms).toHaveLength(1);
    expect(state.marketplaceSms[0]).toBe(getServerSmsSender());
  });
});

/**
 * 发布一张 open Job（价格 15000，general-repair 的 Service Fee 是 750），
 * Time Window 在 2026-12-10 09:00 开始：#393 与 #863 的 dueRules 接线用例
 * 共用。要在 start 之前调用（publishJob 拒绝 start 在过去的 Job）。
 */
async function publishOpenJob(marketplace: Marketplace) {
  await state.repo!.createUser({
    id: "requester-1",
    phone: "+64210000001",
    role: "requester",
  });
  return marketplace.publishJob({
    requesterId: "requester-1",
    title: "Garden tidy-up",
    description: { text: "Mow the lawn", lang: "en" },
    price: 15_000,
    categoryId: "general-repair",
    timeWindow: {
      start: new Date("2026-12-10T09:00:00.000Z"),
      end: new Date("2026-12-10T12:00:00.000Z"),
    },
  });
}

/**
 * 取组装用的支付网关（PAYMENT_GATEWAY=fake 下是 Fake），并把这张 Job 的
 * 收款意图标成 succeeded：withInstantPayment 只落账转 open，不会把 Fake
 * 意图改成 succeeded，不先 succeed 的话网关的 refund 会抛错。
 */
async function succeedPayment(jobId: string) {
  // resetModules 后 ./fakes 会重新求值：FakePaymentGateway 要从同一份
  // 模块图里取，instanceof 才成立（同时把类型收窄到 Fake 才能读 refunds）。
  const { FakePaymentGateway } = await import("./fakes");
  const { getServerPaymentGateway } = await import("./marketplace.server");
  const gateway = getServerPaymentGateway();
  if (!(gateway instanceof FakePaymentGateway)) {
    throw new Error("PAYMENT_GATEWAY=fake 应注入 FakePaymentGateway");
  }
  const intent = gateway.paymentIntents.find((item) => item.jobId === jobId);
  if (intent === undefined) {
    throw new Error(`payment intent for job ${jobId} not found`);
  }
  await gateway.succeed(intent.id);
  return { gateway, intentId: intent.id };
}

describe("Job 过期规则的服务端组装（#393）", () => {
  // serverClock 读系统时间（new Date()），外部不能注入：用假 Date 推时间。
  // 只 fake Date：await 的微任务与 pg / vitest 的 setTimeout 不受影响。
  afterEach(() => {
    vi.useRealTimers();
  });

  it("生产的 dueRules 注入了 jobExpiryRule：advanceToNow 把 Time Window 已开始的 open Job 标成 expired 并整单退款", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T08:00:00.000Z"));
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    // 真实时间下发布（publishJob 拒绝 start 在过去的 Job），再推过 start。
    const job = await publishOpenJob(marketplace);
    expect(job.status).toBe("open");
    // #863 起退款派发规则也在 dueRules 里：先把网关上的意图标成
    // succeeded，否则 Fake 网关的 refund 抛错、按条兜底打日志
    await succeedPayment(job.id);

    vi.setSystemTime(new Date("2026-12-10T09:00:00.000Z"));
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    const refunds = (await marketplace.getLedger()).filter((entry) =>
      entry.memo.startsWith("Refund"),
    );
    expect(refunds).toHaveLength(2);
    // 15000 的 Service Fee 是 750（general-repair 跟随全局，生效 5% + $0），价格与 Service Fee 分两笔退
    expect(refunds[0]).toMatchObject({
      from: `SECURED:${job.id}`,
      to: "REQUESTER:requester-1",
      amount: 15_000,
      memo: "Refund Secured Amount",
    });
    expect(refunds[1]).toMatchObject({
      from: "FEE",
      to: "REQUESTER:requester-1",
      amount: 750,
      memo: "Refund Service Fee",
    });
  });

  it("同一进程多次取 getServerMarketplace 复用单例：规则只注入一次，再推进不重复退款", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T08:00:00.000Z"));
    const { getServerMarketplace } = await import("./marketplace.server");
    const first = getServerMarketplace();
    expect(getServerMarketplace()).toBe(first);

    const job = await publishOpenJob(first);
    await succeedPayment(job.id);
    vi.setSystemTime(new Date("2026-12-10T09:00:00.000Z"));
    await first.advanceToNow();
    const refunds = () =>
      state.repo!
        .listLedgerEntries()
        .then((entries) =>
          entries.filter((entry) => entry.memo.startsWith("Refund")),
        );
    expect(await refunds()).toHaveLength(2);

    // 时间推 1ms 再推进一轮：规则重新执行，但 Job 已不是 open，不再退款
    vi.setSystemTime(new Date("2026-12-10T09:00:00.001Z"));
    await first.advanceToNow();

    expect(await refunds()).toHaveLength(2);
    expect((await first.getJob(job.id))?.status).toBe("expired");
  });
});

describe("退款派发规则的服务端组装（#863）", () => {
  // serverClock 读系统时间，同 #393：只 fake Date 推时间。
  afterEach(() => {
    vi.useRealTimers();
  });

  it("生产的 dueRules 注入了 refundDispatchRule：取消已付款的 Job 后推进时钟，两条退款分录当轮退到 marketplace 用的同一个 Fake 网关（金额、ledgerEntryId）；再推进不重复退款", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T08:00:00.000Z"));
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    const job = await publishOpenJob(marketplace);
    const { gateway, intentId } = await succeedPayment(job.id);

    await marketplace.cancelJob("requester-1", job.id);
    const refundEntries = (await marketplace.getLedger()).filter(
      (entry) => entry.to === "REQUESTER:requester-1",
    );
    // 取消写了两笔退款分录：Secured Amount 15000 与 Service Fee 750
    expect(
      refundEntries.map((entry) => [entry.from, entry.amount]),
    ).toEqual([
      [`SECURED:${job.id}`, 15_000],
      ["FEE", 750],
    ]);
    const [securedEntry, feeEntry] = refundEntries;
    if (securedEntry === undefined || feeEntry === undefined) {
      throw new Error("refund entries for requester-1 not found");
    }
    // 数调用次数：Fake 网关对同一幂等键的重放会静默去重，只数网关上的
    // refunds 证明不了规则没有重发
    const refundCalls = vi.spyOn(gateway, "refund");

    vi.setSystemTime(new Date("2026-12-10T09:00:00.000Z"));
    await marketplace.advanceToNow();

    // 网关就是组装时交给 marketplace 的那一个（规则另建一个实例的话这里
    // 一笔都查不到）。每笔分录对这张 Job 的 PaymentIntent 发了一笔退款：
    // 金额等于分录金额，幂等键和 metadata 的 ledgerEntryId 都是这条分录
    // 的 id
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(
      gateway.refunds.map((refund) => [
        refund.paymentIntentId,
        refund.amount,
        refund.idempotencyKey,
        refund.ledgerEntryId,
      ]),
    ).toEqual([
      [intentId, 15_000, securedEntry.id, securedEntry.id],
      [intentId, 750, feeEntry.id, feeEntry.id],
    ]);
    // 落库的退款记录与网关上的退款一一对应（分录 id、金额、reference）
    expect(await state.repo!.listGatewayRefunds()).toEqual([
      {
        ledgerEntryId: securedEntry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 15_000,
        reference: gateway.refunds[0]?.reference,
        createdAt: new Date("2026-12-10T09:00:00.000Z"),
      },
      {
        ledgerEntryId: feeEntry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 750,
        reference: gateway.refunds[1]?.reference,
        createdAt: new Date("2026-12-10T09:00:00.000Z"),
      },
    ]);

    // #2886：规则退满后给 Requester 发 jobRefunded 站内通知，走的是
    // getServerNotifier() 的站内单例（不是上面包短信的 SmsNotifier）：
    // 两条分录同轮退满，恰好一条，收件人是 Requester 本人
    const notifier = state.notifiers[0];
    if (notifier === undefined) {
      throw new Error("组装后应已创建 Notifier 单例");
    }
    expect(
      notifier.items.map((item) => ({
        userId: item.userId,
        event: item.event,
      })),
    ).toEqual([
      { userId: "requester-1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);

    // 再推进一轮：两条分录都已派发，不再对网关发起退款
    vi.setSystemTime(new Date("2026-12-10T09:00:00.001Z"));
    await marketplace.advanceToNow();
    expect(gateway.refunds).toHaveLength(2);
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(await state.repo!.listGatewayRefunds()).toHaveLength(2);
    // 下一轮 due 为空，通知不重发
    expect(notifier.items).toHaveLength(1);
  });

  it("排在 jobExpiryRule 之后：Time Window 已开始的已付款 open Job，同一轮 advanceToNow 先 expired 并整单退款，两笔退款分录当轮就派发到网关", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T08:00:00.000Z"));
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    const job = await publishOpenJob(marketplace);
    const { gateway, intentId } = await succeedPayment(job.id);

    vi.setSystemTime(new Date("2026-12-10T09:00:00.000Z"));
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    // 排在过期规则之前的话，这一轮轮到它时分录还没写出来，网关上一笔
    // 退款都没有，要等下一轮
    expect(
      gateway.refunds.map((refund) => [refund.paymentIntentId, refund.amount]),
    ).toEqual([
      [intentId, 15_000],
      [intentId, 750],
    ]);
  });
});

describe("No-show 规则的服务端组装（#2547）", () => {
  // serverClock 读系统时间，同 #393：只 fake Date 推时间。
  afterEach(() => {
    vi.useRealTimers();
  });

  it("生产的 dueRules 注入了 noShowRule（排在 topUpVoidRule 之后、refundDispatchRule 之前）：advanceToNow 把过了截止仍未 Check-in 的 Assignment 同一轮判成 withdrawn + noShowAt，Job 保持 grabbed、账本不动", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T08:00:00.000Z"));
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const job = await publishOpenJob(marketplace);
    await succeedPayment(job.id);
    const assignment = await marketplace.grab("worker-1", job.id);
    expect(assignment.status).toBe("grabbed");

    // 拨到 Time Window 开始（09:00）+ 30 分钟默认宽限 = 截止整点：
    // noShowRule 在同一轮 advanceToNow 里把没 Check-in 的 Assignment 判成
    // No-show。没接进 dueRules（或落到了下一轮）的话，断言的 withdrawn /
    // noShowAt 要等下一轮才出现。
    vi.setSystemTime(new Date("2026-12-10T09:30:00.000Z"));
    await marketplace.advanceToNow();

    const judged = await marketplace.getAssignment(assignment.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt?.getTime()).toBe(
      new Date("2026-12-10T09:30:00.000Z").getTime(),
    );
    // Job 保持 grabbed 等 Requester 处理（#2546），账本不动（ADR 0022 的
    // No-show 全额退款是后续票）
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    const refunds = (await marketplace.getLedger()).filter((entry) =>
      entry.memo.startsWith("Refund"),
    );
    expect(refunds).toHaveLength(0);
  });

  it("宽限期内（截止整点之前）不判 No-show：Assignment 保持 grabbed、不写 noShowAt", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T08:00:00.000Z"));
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const job = await publishOpenJob(marketplace);
    await succeedPayment(job.id);
    const assignment = await marketplace.grab("worker-1", job.id);

    // 截止（09:00 + 30 分钟）前 1ms：还没到宽限，不判
    vi.setSystemTime(new Date("2026-12-10T09:29:59.999Z"));
    await marketplace.advanceToNow();

    const judged = await marketplace.getAssignment(assignment.id);
    expect(judged?.status).toBe("grabbed");
    expect(judged?.noShowAt).toBeUndefined();
  });
});

describe("No-show 自动取消规则的服务端组装（#2553）", () => {
  // serverClock 读系统时间，同 #393：只 fake Date 推时间。
  afterEach(() => {
    vi.useRealTimers();
  });

  it("生产的 dueRules 注入了 noShowAutoCancelRule（排在 noShowRule 之后、refundDispatchRule 之前）：判定后推过时限，同一轮 advanceToNow 把 Job 变 cancelled 并全额退款", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T08:00:00.000Z"));
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const job = await publishOpenJob(marketplace);
    await succeedPayment(job.id);
    const assignment = await marketplace.grab("worker-1", job.id);
    expect(assignment.status).toBe("grabbed");

    // 判定轮：09:30（Time Window 开始 09:00 + 默认宽限 30 分钟）。
    vi.setSystemTime(new Date("2026-12-10T09:30:00.000Z"));
    await marketplace.advanceToNow();
    const judged = await marketplace.getAssignment(assignment.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt?.getTime()).toBe(
      new Date("2026-12-10T09:30:00.000Z").getTime(),
    );

    // 自动取消轮：11:30（判定 09:30 + 2 小时，早于 Time Window 结束 12:00）。
    // 没接进 dueRules（或落到了下一轮）的话，cancelled 与退款分录要等下一轮。
    vi.setSystemTime(new Date("2026-12-10T11:30:00.000Z"));
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    const entries = await marketplace.getLedger();
    expect(
      entries.filter((entry) => entry.memo === "Refund Secured Amount"),
    ).toEqual([
      expect.objectContaining({
        from: `SECURED:${job.id}`,
        to: "REQUESTER:requester-1",
        amount: 15_000,
        jobId: job.id,
      }),
    ]);
    expect(
      entries.filter((entry) => entry.memo === "Refund Service Fee"),
    ).toEqual([
      expect.objectContaining({
        from: "FEE",
        to: "REQUESTER:requester-1",
        amount: 750,
        jobId: job.id,
      }),
    ]);

    // #2828：自动取消成功后给 Requester 发 jobNoShowAutoCancelled 站内
    // 通知，走 getServerNotifier() 的站内单例（同 #2886 的
    // refundDispatchRule；判定轮的 No-show 通知走的是包短信的 SmsNotifier，
    // 所以这里按 kind 过滤）。
    const notifier = state.notifiers[0];
    if (notifier === undefined) {
      throw new Error("组装后应已创建 Notifier 单例");
    }
    expect(
      notifier.items
        .filter((item) => item.event.kind === "jobNoShowAutoCancelled")
        .map((item) => ({ userId: item.userId, event: item.event })),
    ).toEqual([
      {
        userId: "requester-1",
        event: { kind: "jobNoShowAutoCancelled", jobId: job.id },
      },
    ]);
  });
});

describe("补付作废规则的服务端组装（#2328）", () => {
  // serverClock 读系统时间，同 #393：只 fake Date 推时间。
  afterEach(() => {
    vi.useRealTimers();
  });

  it("生产的 dueRules 注入了 topUpVoidRule 且排在 jobExpiryRule 之后：已加价待补付的 open Job 同一轮 advanceToNow 里先过期、后作废待补付，价格不变", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T08:00:00.000Z"));
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    const job = await publishOpenJob(marketplace);
    expect(job.status).toBe("open");
    // 组装包了 withInstantPayment：changeJobPrice 会当场 confirmTopUp
    // 生效，留不出 pending 的 Top-up——直接落一笔待补付，同 changeJobPrice
    // 在到账确认前的中间态。费率照 general-repair 5% + $0.30：16000 的
    // Service Fee 830 − 15000 的 780 = 50
    const topUp = await state.repo!.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: 16_000,
      amount: 1_000,
      fee: 50,
    });
    // 过期规则会写退款分录、退款派发规则当轮退款：先把收款意图标成
    // succeeded，否则 Fake 网关的 refund 抛错、按条兜底打日志（同 #393）
    await succeedPayment(job.id);

    vi.setSystemTime(new Date("2026-12-10T09:00:00.000Z"));
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    // 排在过期规则之前的话，这一轮轮到规则时 Job 还是 open、候选查
    // 不到，Top-up 要等下一轮——当轮转 void 就是接线与顺序的证据
    expect((await state.repo!.getTopUp(topUp.id))?.status).toBe("void");
    // 规则只作废补付：Worker 按旧价成交，Job 保持过期时的旧价
    expect((await marketplace.getJob(job.id))?.price).toBe(15_000);
  });
});

describe("待付款超时对账规则的服务端组装（#1033）", () => {
  // serverClock 读系统时间，同 #393：只 fake Date 推时间。
  afterEach(() => {
    vi.useRealTimers();
  });

  it("生产的 dueRules 注入了 paymentReconcileRule 且排在 jobExpiryRule 之前：Time Window 已开始、网关显示 succeeded 的超时单，同一轮 advanceToNow 先确认成 open（记两笔托管账）、再被过期规则转 expired 并整单退款", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T08:00:00.000Z"));
    state.production = true;
    useStripeGateway();
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");
    // 网关替身（写法同 #1010 的收款用例）：createPaymentIntent 记下
    // 意图，getPaymentIntent 返回这块可变状态——对账规则查到的就是它。
    // refund 记下调用并返回 reference：#863 起退款派发规则在 dueRules
    // 里，过期规则写了退款分录之后同一轮会调它。
    const refundCalls: RefundInput[] = [];
    const intent: PaymentIntentInfo = {
      id: "pi_test_fake_1033",
      jobId: "",
      amount: 0,
      status: "requires_payment_method",
      clientSecret: "pi_test_fake_1033_secret_fake",
    };
    const notUsed = (): Promise<never> =>
      Promise.reject(new Error("本用例不应调用"));
    state.stripeStub = {
      payout: notUsed,
      refund: async (input: RefundInput) => {
        refundCalls.push(input);
        return { reference: `re_fake_${refundCalls.length}` };
      },
      getRefund: notUsed,
      listRefunds: notUsed,
      createPaymentIntent: async (input: CreatePaymentIntentInput) => {
        intent.jobId = input.jobId;
        intent.amount = input.amount;
        return { ...intent };
      },
      getPaymentIntent: async () => ({ ...intent }),
      findSucceededPaymentIntentByJob: notUsed,
      createTopUpPaymentIntent: notUsed,
      cancelPaymentIntent: notUsed,
      createCustomer: notUsed,
      createSetupIntent: notUsed,
      getSetupIntent: notUsed,
      getPaymentMethodSummary: notUsed,
      getPaymentMethodCustomerId: notUsed,
      detachPaymentMethod: notUsed,
    };
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const job = await marketplace.publishJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 15_000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2026-12-10T09:00:00.000Z"),
        end: new Date("2026-12-10T12:00:00.000Z"),
      },
    });
    // 生产分支不包 withInstantPayment：Job 停在 pendingPayment 等对账
    expect(job.status).toBe("pendingPayment");
    expect(state.instantWraps).toHaveLength(0);

    // 网关侧其实付成功了（webhook 丢了），推过 Time Window 开始
    intent.status = "succeeded";
    vi.setSystemTime(new Date("2026-12-10T09:00:00.000Z"));
    await marketplace.advanceToNow();

    // 对账规则先确认成 open 并记账，同一轮排后面的 jobExpiryRule 按
    // Time Window 已开始把它转 expired 并整单退款（15000 的 Service Fee$
    // 是 750，general-repair 跟随全局）。规则没接进来的话单会卡在 pendingPayment。
    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    expect(
      (await state.repo!.listLedgerEntries()).map((e) => [
        e.from,
        e.to,
        e.amount,
        e.memo,
      ]),
    ).toEqual([
      ["REQUESTER:requester-1", `SECURED:${job.id}`, 15_000, "Secured Amount"],
      ["REQUESTER:requester-1", "FEE", 750, "Service Fee"],
      [
        `SECURED:${job.id}`,
        "REQUESTER:requester-1",
        15_000,
        "Refund Secured Amount",
      ],
      ["FEE", "REQUESTER:requester-1", 750, "Refund Service Fee"],
    ]);
    // #863：过期规则写的两条退款分录同一轮派发到网关，退到对账确认的
    // 那个 PaymentIntent
    expect(
      refundCalls.map((input) => [input.paymentIntentId, input.amount]),
    ).toEqual([
      [intent.id, 15_000],
      [intent.id, 750],
    ]);
  });
});

describe("离线扣款 PaymentIntent 重放补存规则的服务端组装（#1127）", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("生产的 dueRules 注入了 paymentIntentReplayRule 且排在 paymentReconcileRule 之前：卡在 pendingPayment 无 intent 的离线单，同一轮先重放补存 id、再由对账走 getPaymentIntent 确认并由过期规则退款", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T08:00:00.000Z"));
    state.production = true;
    useStripeGateway();
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");

    const savedCustomer = {
      customerId: "cus_1127_server",
      paymentMethodId: "pm_1127_server",
    };
    const createCalls: CreatePaymentIntentInput[] = [];
    // #863 起退款派发规则在 dueRules 里：过期规则写了退款分录之后同一轮
    // 会调 refund，记下调用并返回 reference
    const refundCalls: RefundInput[] = [];
    const intent: PaymentIntentInfo = {
      id: "pi_test_fake_1127",
      jobId: "",
      amount: 15_780,
      status: "succeeded",
      clientSecret: null,
    };
    const notUsed = (): Promise<never> =>
      Promise.reject(new Error("本用例不应调用"));
    state.stripeStub = {
      payout: notUsed,
      refund: async (input: RefundInput) => {
        refundCalls.push(input);
        return { reference: `re_fake_${refundCalls.length}` };
      },
      getRefund: notUsed,
      listRefunds: notUsed,
      createPaymentIntent: async (input: CreatePaymentIntentInput) => {
        createCalls.push(input);
        intent.jobId = input.jobId;
        intent.amount = input.amount;
        return { ...intent };
      },
      getPaymentIntent: async (id: string) => {
        expect(id).toBe(intent.id);
        return { ...intent };
      },
      // 若重放规则未接入或排在对账规则之后，对账会触发 Search API 并在这里抛错变红
      findSucceededPaymentIntentByJob: notUsed,
      createTopUpPaymentIntent: notUsed,
      cancelPaymentIntent: notUsed,
      createCustomer: notUsed,
      createSetupIntent: notUsed,
      getSetupIntent: notUsed,
      getPaymentMethodSummary: notUsed,
      getPaymentMethodCustomerId: notUsed,
      detachPaymentMethod: notUsed,
    };

    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    // 模拟发布时网关已建意图、但 setJobPaymentIntent 没落库的付款记录
    const job = await state.repo!.saveJobAwaitingPayment(
      {
        requesterId: "requester-1",
        title: "Garden tidy-up",
        description: { text: "Mow the lawn", lang: "en" },
        price: 15_000,
        timeWindow: {
          start: new Date("2026-12-10T09:00:00.000Z"),
          end: new Date("2026-12-10T12:00:00.000Z"),
        },
        status: "pendingPayment",
        publishedAt: new Date("2026-12-10T08:00:00.000Z"),
      },
      { price: 15_000, fee: 780, customer: savedCustomer },
    );

    vi.setSystemTime(new Date("2026-12-10T09:00:00.000Z"));
    await marketplace.advanceToNow();

    expect(createCalls).toEqual([
      {
        jobId: job.id,
        amount: 15_780,
        customer: savedCustomer,
      },
    ]);
    expect((await state.repo!.getJobPayment(job.id))?.paymentIntentId).toBe(
      intent.id,
    );
    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    expect(
      (await state.repo!.listLedgerEntries()).map((e) => [
        e.from,
        e.to,
        e.amount,
        e.memo,
      ]),
    ).toEqual([
      ["REQUESTER:requester-1", `SECURED:${job.id}`, 15_000, "Secured Amount"],
      ["REQUESTER:requester-1", "FEE", 780, "Service Fee"],
      [
        `SECURED:${job.id}`,
        "REQUESTER:requester-1",
        15_000,
        "Refund Secured Amount",
      ],
      ["FEE", "REQUESTER:requester-1", 780, "Refund Service Fee"],
    ]);
    // #863：两条退款分录同一轮派发到网关，退到重放补存的那个
    // PaymentIntent
    expect(
      refundCalls.map((input) => [input.paymentIntentId, input.amount]),
    ).toEqual([
      [intent.id, 15_000],
      [intent.id, 780],
    ]);
  });

  it("服务端组装的 paymentIntentReplayRule 补存后遇到 requires_action：经 settle 调 failJobPayment，Job 转 paymentFailed 并记 reason", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T08:00:00.000Z"));
    state.production = true;
    useStripeGateway();
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_fake");

    const savedCustomer = {
      customerId: "cus_1127_action",
      paymentMethodId: "pm_1127_action",
    };
    const notUsed = (): Promise<never> =>
      Promise.reject(new Error("本用例不应调用"));
    state.stripeStub = {
      payout: notUsed,
      refund: notUsed,
      getRefund: notUsed,
      listRefunds: notUsed,
      createPaymentIntent: async (input: CreatePaymentIntentInput) => ({
        id: "pi_test_fake_1127_action",
        jobId: input.jobId,
        amount: input.amount,
        status: "requires_action",
        clientSecret: null,
        declineCode: "authentication_required",
      }),
      getPaymentIntent: notUsed,
      findSucceededPaymentIntentByJob: notUsed,
      createTopUpPaymentIntent: notUsed,
      cancelPaymentIntent: notUsed,
      createCustomer: notUsed,
      createSetupIntent: notUsed,
      getSetupIntent: notUsed,
      getPaymentMethodSummary: notUsed,
      getPaymentMethodCustomerId: notUsed,
      detachPaymentMethod: notUsed,
    };

    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const job = await state.repo!.saveJobAwaitingPayment(
      {
        requesterId: "requester-1",
        title: "Garden tidy-up",
        description: { text: "Mow the lawn", lang: "en" },
        price: 15_000,
        timeWindow: {
          start: new Date("2026-12-13T09:00:00.000Z"),
          end: new Date("2026-12-13T12:00:00.000Z"),
        },
        status: "pendingPayment",
        publishedAt: new Date("2026-12-10T08:00:00.000Z"),
      },
      { price: 15_000, fee: 780, customer: savedCustomer },
    );

    vi.setSystemTime(new Date("2026-12-10T09:00:00.000Z"));
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("paymentFailed");
    expect(await state.repo!.getJobPayment(job.id)).toMatchObject({
      paymentIntentId: "pi_test_fake_1127_action",
      status: "failed",
      failureReason: "requires_action",
    });
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });
});

// 匹配的 Worker：资料照 new-job-push-rule.test.ts 的 baseProfile
// （Mount Eden → Ōtāhuhu 约 10.5 km、半径 15），Category 换成本票发布
// 用的 general-repair；Job 不要求设备，equipment 留空。#826 与 #2000 的
// 接线用例共用（提到 describe 外）。
async function createMatchingWorker() {
  const worker = await state.repo!.createUser({
    phone: "+64210000002",
    role: "worker",
  });
  await state.repo!.saveWorkerProfile({
    userId: worker.id,
    homeSuburb: "Mount Eden",
    homeCity: "Auckland",
    radiusKm: 15,
    categoryIds: ["general-repair"],
    equipment: [],
  });
  return worker;
}

// 给 Worker 放一条已通过、未过期的核验记录（#2567）：生产接线给推送
// 规则注入了 verifiedWorkers，经组装跑规则的用例里，匹配 Worker 必须
// 已核验才收得到推送。#2756 起默认带工作权利公民（不带会被抢单门槛
// 拦下）；显式传 null 造存量空列（身份通过、工作权利未提交）。
// #2758：workRightsType 传 "open_work_visa" 时再传 visaExpiresOn（第三
// 参数，YYYY-MM-DD），审核通过时按 Operator 表单口径录入签证到期日与
// 签证号密文——缺了会被 missingVisaCiphertextOf 拒成 missing-ciphertext。
// store 是换成内存实现的组装单例（上面的 mock）。
async function verifyWorkerInStore(
  workerId: string,
  workRightsType: "citizen" | "resident_visa" | "open_work_visa" | null = "citizen",
  visaExpiresOn?: string,
): Promise<void> {
  const store = state.identityVerificationStores.at(-1);
  if (store === undefined) throw new Error("store 应该已随组装创建");
  const id = `iv-${workerId}`;
  const submitted = await store.submit({
    id,
    workerId,
    documentType: "nz_driver_licence",
    expiresOn: "2099-06-30",
    idPhotoRef: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
    selfieRef: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    submittedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...(workRightsType === null ? {} : { workRightsType }),
  });
  if (!submitted.ok) throw new Error("submit 应该成功");
  const reviewed = await store.review(id, {
    verified: true,
    reviewerId: "operator-1",
    at: new Date("2026-01-01T01:00:00.000Z"),
    legalNameEnc:
      "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:TGVnYWxOYW1lQ2lwaGVydGV4dA==",
    idNumberEnc:
      "v2:CCCCCCCCCCCCCCCC:DDDDDDDDDDDDDDDDDDDDDD==:SWROdW1iZXJDaXBoZXJ0ZXh0",
    ...(visaExpiresOn !== undefined ? { visaExpiresOn, visaNumberEnc: VISA_NUMBER_ENC } : {}),
  });
  if (!reviewed.ok) throw new Error("review 应该成功");
}

// 签证号密文（形状过 isBankAccountCiphertextShape，data 段是 "VISA888"
// 的 base64；形状检查只看格式，不校验能否解密）。
const VISA_NUMBER_ENC =
  "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:VklTQTg4OA==";

// #393 的 publishOpenJob 不带地址，不会匹配任何 Worker：这里发布带
// 地址的 Job。默认 start 离发布 25 小时：推进时刻早于 start（过期规则
// 不动它），也早于 start-24h（过期前 24 小时的加价提醒不触发），站内
// 通知里只会有新 Job 推送。要换 Time Window（#2000 的自动抢单用例要
// 落在奥克兰本地的周六 09:00–10:00）就传 timeWindow，同样注意 start
// 距发布超过 24 小时，别把加价提醒引进通知列表。
async function publishOpenJobWithAddress(
  marketplace: Marketplace,
  timeWindow: { start: Date; end: Date } = {
    start: new Date("2026-12-11T09:00:00.000Z"),
    end: new Date("2026-12-11T12:00:00.000Z"),
  },
) {
  await state.repo!.createUser({
    id: "requester-1",
    phone: "+64210000001",
    role: "requester",
  });
  return marketplace.publishJob({
    requesterId: "requester-1",
    title: "Garden tidy-up",
    description: { text: "Mow the lawn", lang: "en" },
    price: 15_000,
    categoryId: "general-repair",
    timeWindow,
    address: {
      street: "2/15 Queen St",
      suburb: "Ōtāhuhu",
      city: "Auckland",
      postcode: "1062",
    },
  });
}

describe("新 Job 推送规则的服务端组装（#826）", () => {
  // serverClock 读系统时间，同 #393：只 fake Date 推时间。
  afterEach(() => {
    vi.useRealTimers();
  });

  it("生产的 dueRules 注入了 newJobPushRule：publishJob 不同步推，advanceToNow 后匹配的 Worker 收到 newJobAvailable；与 createMarketplace 共用同一个 SmsNotifier", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T08:00:00.000Z"));
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    // 规则与 createMarketplace 的 notifier: 共用同一个 SmsNotifier：
    // 加上推送规则后整个组装仍只构造一次。
    expect(state.smsNotifierDeps).toHaveLength(1);
    const notifier = state.notifiers[0];
    if (notifier === undefined) {
      throw new Error("组装后应已创建 Notifier 单例");
    }

    const worker = await createMatchingWorker();
    // 生产接线注入了 verifiedWorkers（#2567）：匹配 Worker 已核验才收
    // 得到推送，这里给他放一条核验记录。
    await verifyWorkerInStore(worker.id);
    const job = await publishOpenJobWithAddress(marketplace);
    expect(job.status).toBe("open");

    // 推送不在发布请求里同步执行（#649 的决定）：此时还没有任何通知。
    expect(notifier.items).toEqual([]);

    vi.setSystemTime(new Date("2026-12-10T08:30:00.000Z"));
    await marketplace.advanceToNow();

    expect(
      notifier.items.map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      { userId: worker.id, event: { kind: "newJobAvailable", jobId: job.id } },
    ]);
  });

  it("推送规则排在 Job 过期规则之后：同一轮里 Time Window 已开始的 open Job 先 expired，不推给匹配的 Worker（#943 验收补测）", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T08:00:00.000Z"));
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    const notifier = state.notifiers[0];
    if (notifier === undefined) {
      throw new Error("组装后应已创建 Notifier 单例");
    }

    const worker = await createMatchingWorker();
    const job = await publishOpenJobWithAddress(marketplace);

    // 第一次推进就已过了 start：过期规则先把 Job 标成 expired，
    // 推送规则只认 open，这一轮不能把它推出去。
    vi.setSystemTime(new Date("2026-12-11T09:30:00.000Z"));
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    expect(notifier.items.filter((n) => n.userId === worker.id)).toEqual([]);
  });
});

describe("自动抢单规则的服务端组装（#2000）", () => {
  // serverClock 读系统时间，同 #393：只 fake Date 推时间。
  afterEach(() => {
    vi.useRealTimers();
  });

  // 组装与发布时刻（奥克兰 12-10 周四 21:00）：giveCompletedJobs 的历史
  // 单日期都在它之前；Job 的 Time Window 在 36 小时后。
  const PUBLISHED_AT = new Date("2026-12-10T08:00:00.000Z");

  // Tier 历史照 auto-grab-rule.test.ts 的 giveCompletedJobs（没导出，
  // 这里照抄）：真实 Assignment 造 accepted 单 + 一条 Requester 评分。
  // 10 张 accepted 单、平均分 4.0 是 skilled（DEFAULT_TIER_RULES），
  // 够自动抢单的启用资格；accepted 不在 IN_PROGRESS_STATUSES，不占
  // Tier 并发上限，历史 Time Window 也都在过去、互不重叠。
  async function giveCompletedJobs(
    repo: InMemoryRepository,
    workerId: string,
    requesterId: string,
    count: number,
    ratingScore: number | null,
  ) {
    let lastAssignmentId: string | undefined;
    for (let i = 0; i < count; i += 1) {
      const day = new Date(PUBLISHED_AT.getTime() - (i + 1) * 24 * 3600_000);
      const job = await repo.saveJob(historyJob(requesterId, `history-${i}`, day));
      const claimed = await repo.claimJob(job.id, workerId, day);
      if (claimed === undefined) {
        throw new Error(`前置 claimJob 意外返回 undefined（${i}）`);
      }
      const next = await repo.transitionAssignment(
        { ...claimed, status: "accepted", acceptedAt: day },
        {
          status: "grabbed",
          rejections: 0,
          variations: 0,
          variationPending: false,
          disputed: false,
        },
      );
      if (next === undefined) {
        throw new Error(`前置 transitionAssignment 意外返回 undefined（${i}）`);
      }
      lastAssignmentId = next.id;
    }
    if (ratingScore !== null && lastAssignmentId !== undefined) {
      await repo.saveRating({
        assignmentId: lastAssignmentId,
        raterSide: "requester",
        raterId: requesterId,
        rateeId: workerId,
        score: ratingScore,
        createdAt: PUBLISHED_AT,
      });
    }
  }

  /** 历史 / 抛弃用的过去单（照 auto-grab-rule.test.ts）：只经仓库直接
      claim，不走发布与可见性；无 Category、无地址，任何规则都匹配不上。 */
  function historyJob(requesterId: string, title: string, day: Date): NewJob {
    return {
      requesterId,
      title,
      description: { text: "history", lang: "en" },
      price: 10_000,
      timeWindow: { start: day, end: new Date(day.getTime() + 3600_000) },
      status: "open",
      publishedAt: day,
    };
  }

  /** 启用的自动抢单规则：general-repair、沿用 Worker 资料的 Service
      Area、只周六 09:00–18:00（奥克兰本地）——Job 的 Time Window
      2026-12-11T20:00Z–21:00Z = 奥克兰 12-12 周六 09:00–10:00 落在里面
      （不能照抄别的用例的 09:00Z–12:00Z：那是奥克兰 22:00–次日 01:00，
      跨本地日，autoGrabRuleMatches 一律判 slot 不符）。 */
  function ruleFor(workerId: string): AutoGrabRule {
    return {
      workerId,
      categoryIds: ["general-repair"],
      areaMode: "serviceArea",
      minPriceCents: 5000,
      days: [6],
      startTime: "09:00",
      endTime: "18:00",
      dailyCap: 3,
      minIntervalMinutes: 60,
      enabled: true,
    };
  }

  it("生产的 dueRules 注入了 autoGrabRule：发布后立即推进（手动时段内）不抢，过了手动时段 advanceToNow 后符合条件的 Job 被自动抢到，Worker 收到 autoGrabbed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(PUBLISHED_AT);
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    const notifier = state.notifiers[0];
    if (notifier === undefined) {
      throw new Error("组装后应已创建 Notifier 单例");
    }

    const worker = await createMatchingWorker();
    // Tier 历史的 Requester 与 Job 发布者分开建：历史单只经仓库直接
    // claim，不走发布与可见性。
    const historyRequester = await state.repo!.createUser({
      phone: "+64210000003",
      role: "requester",
    });
    await giveCompletedJobs(state.repo!, worker.id, historyRequester.id, 10, 4.0);
    await state.repo!.saveAutoGrabRule(ruleFor(worker.id));
    // 生产接线给 autoGrabRule 注入了 verifiedWorkers（#2568）：匹配
    // Worker 已核验才会被自动派。
    await verifyWorkerInStore(worker.id);

    // 奥克兰本地周六 09:00–10:00、同一本地日；start 距发布 36 小时，
    // 不会触发过期前 24 小时的加价提醒。
    const job = await publishOpenJobWithAddress(marketplace, {
      start: new Date("2026-12-11T20:00:00.000Z"),
      end: new Date("2026-12-11T21:00:00.000Z"),
    });
    expect(job.status).toBe("open");

    // 发布后立即推进：还在手动时段（manualGrabMinutes = 2 分钟，阶段被
    // 压缩成直接公开后从发布时刻起算）内，接线好的规则也不抢这张 Job。
    await marketplace.advanceToNow();
    expect(
      (await state.repo!.listAssignments()).filter(
        (assignment) => assignment.jobId === job.id,
      ),
    ).toEqual([]);

    // 推进到发布后 30 分钟：手动时段已过，规则替启用了规则的 Worker
    // 自动成交（走手动 Grab 同一个 grab），并给 Worker 发 autoGrabbed。
    vi.setSystemTime(new Date("2026-12-10T08:30:00.000Z"));
    await marketplace.advanceToNow();

    const assignments = (await state.repo!.listAssignments()).filter(
      (assignment) => assignment.jobId === job.id,
    );
    expect(assignments).toHaveLength(1);
    expect(assignments[0]?.workerId).toBe(worker.id);
    expect(assignments[0]?.autoGrabbedAt).toEqual(
      new Date("2026-12-10T08:30:00.000Z"),
    );
    // 同一轮里同一个 FakeNotifier 还收到 newJobAvailable（推送规则）、
    // jobGrabbed（给 Requester）：按 kind / userId 过滤，不 toEqual 整个
    // 列表。
    expect(
      notifier.items.filter(
        (n) =>
          n.userId === worker.id &&
          n.event.kind === "autoGrabbed" &&
          n.event.jobId === job.id,
      ),
    ).toHaveLength(1);
  });

  it("工作权利未通过的 Worker 不收新单推送、不被 Auto-Grab 选中；同一轮已通过的照常（#2756）", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(PUBLISHED_AT);
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    const notifier = state.notifiers[0];
    if (notifier === undefined) {
      throw new Error("组装后应已创建 Notifier 单例");
    }

    // 两个匹配的 Worker：passed 核验通过（公民）；blocked 只有存量身份
    // 核验记录（工作权利未提交），Tier 历史与规则与 passed 相同——唯一
    // 差别就是工作权利。
    const passed = await createMatchingWorker();
    const blocked = await state.repo!.createUser({
      phone: "+64210000009",
      role: "worker",
    });
    await state.repo!.saveWorkerProfile({
      userId: blocked.id,
      homeSuburb: "Mount Eden",
      homeCity: "Auckland",
      radiusKm: 15,
      categoryIds: ["general-repair"],
      equipment: [],
    });
    await verifyWorkerInStore(passed.id);
    await verifyWorkerInStore(blocked.id, null);

    const historyRequester = await state.repo!.createUser({
      phone: "+64210000003",
      role: "requester",
    });
    await giveCompletedJobs(state.repo!, passed.id, historyRequester.id, 10, 4.0);
    await giveCompletedJobs(state.repo!, blocked.id, historyRequester.id, 10, 4.0);
    await state.repo!.saveAutoGrabRule(ruleFor(passed.id));
    await state.repo!.saveAutoGrabRule(ruleFor(blocked.id));

    const job = await publishOpenJobWithAddress(marketplace, {
      start: new Date("2026-12-11T20:00:00.000Z"),
      end: new Date("2026-12-11T21:00:00.000Z"),
    });
    expect(job.status).toBe("open");

    // 手动时段过后推进一轮：已通过的照常被自动抢到、收到推送；工作
    // 权利未提交的不被选中，一条通知都不收。
    vi.setSystemTime(new Date("2026-12-10T08:30:00.000Z"));
    await marketplace.advanceToNow();

    const assignments = (await state.repo!.listAssignments()).filter(
      (assignment) => assignment.jobId === job.id,
    );
    expect(assignments).toHaveLength(1);
    expect(assignments[0]?.workerId).toBe(passed.id);
    expect(notifier.items.filter((n) => n.userId === blocked.id)).toEqual([]);
    expect(
      notifier.items.filter(
        (n) => n.userId === passed.id && n.event.kind === "newJobAvailable",
      ),
    ).toHaveLength(1);
    expect(
      notifier.items.filter(
        (n) =>
          n.userId === passed.id &&
          n.event.kind === "autoGrabbed" &&
          n.event.jobId === job.id,
      ),
    ).toHaveLength(1);
  });

  it("开放工签到期日早于 Time Window 结束日（奥克兰当地日）的 Worker 不被 Auto-Grab 选中；同一轮公民照常（#2758）", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(PUBLISHED_AT);
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    const notifier = state.notifiers[0];
    if (notifier === undefined) {
      throw new Error("组装后应已创建 Notifier 单例");
    }

    // 两个匹配的 Worker：citizen 是公民（没有到期日）；visaHolder 的
    // 开放工签 2026-12-11 到期。Job 的 Time Window 结束
    // 2026-12-11T21:00Z 是奥克兰 2026-12-12——晚于到期日，规则要跳过
    // visaHolder（手动 Grab 的同口径拦截在 #2757）。
    const citizen = await createMatchingWorker();
    const visaHolder = await state.repo!.createUser({
      phone: "+64210000009",
      role: "worker",
    });
    await state.repo!.saveWorkerProfile({
      userId: visaHolder.id,
      homeSuburb: "Mount Eden",
      homeCity: "Auckland",
      radiusKm: 15,
      categoryIds: ["general-repair"],
      equipment: [],
    });
    await verifyWorkerInStore(citizen.id);
    await verifyWorkerInStore(visaHolder.id, "open_work_visa", "2026-12-11");

    const historyRequester = await state.repo!.createUser({
      phone: "+64210000003",
      role: "requester",
    });
    // visaHolder 是 senior（50 单）、citizen 是 skilled（10 单）：不按
    // 到期日跳过时 senior 按 Tier 排在前面会先被尝试并成交，断言才挡得住。
    await giveCompletedJobs(state.repo!, visaHolder.id, historyRequester.id, 50, 4.5);
    await giveCompletedJobs(state.repo!, citizen.id, historyRequester.id, 10, 4.0);
    await state.repo!.saveAutoGrabRule(ruleFor(citizen.id));
    await state.repo!.saveAutoGrabRule(ruleFor(visaHolder.id));

    const job = await publishOpenJobWithAddress(marketplace, {
      start: new Date("2026-12-11T20:00:00.000Z"),
      end: new Date("2026-12-11T21:00:00.000Z"),
    });
    expect(job.status).toBe("open");

    // 手动时段过后推进一轮：公民照常被自动抢到、收到 autoGrabbed；
    // 到期早的核验、工作权利都有效（推送照收），只是不被 Auto-Grab 选中。
    vi.setSystemTime(new Date("2026-12-10T08:30:00.000Z"));
    await marketplace.advanceToNow();

    const assignments = (await state.repo!.listAssignments()).filter(
      (assignment) => assignment.jobId === job.id,
    );
    expect(assignments).toHaveLength(1);
    expect(assignments[0]?.workerId).toBe(citizen.id);
    expect(
      notifier.items.filter(
        (n) =>
          n.userId === visaHolder.id &&
          n.event.kind === "autoGrabbed" &&
          n.event.jobId === job.id,
      ),
    ).toEqual([]);
    expect(
      notifier.items.filter(
        (n) =>
          n.userId === citizen.id &&
          n.event.kind === "autoGrabbed" &&
          n.event.jobId === job.id,
      ),
    ).toHaveLength(1);
  });

  it("生产的 dueRules 注入了 autoGrabPauseRule：Reliability 掉到门槛以下 advanceToNow 后 Worker 收到恰好一条 autoGrabPaused，规则仍是启用", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(PUBLISHED_AT);
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    const notifier = state.notifiers[0];
    if (notifier === undefined) {
      throw new Error("组装后应已创建 Notifier 单例");
    }

    const worker = await createMatchingWorker();
    // Tier 历史的 Requester 与 Job 发布者分开建：历史单只经仓库直接
    // claim，不走发布与可见性。
    const historyRequester = await state.repo!.createUser({
      phone: "+64210000003",
      role: "requester",
    });
    await giveCompletedJobs(state.repo!, worker.id, historyRequester.id, 10, 4.0);
    // 一条开始后放弃：扣 30，Reliability 70（仍够 grab 自己的 60 分下限，
    // 只有规则门槛这一层挡得住）。
    const abandonedDay = new Date(PUBLISHED_AT.getTime() - 5 * 24 * 3600_000);
    const abandonedJob = await state.repo!.saveJob(
      historyJob(historyRequester.id, "abandoned-0", abandonedDay),
    );
    const claimed = await state.repo!.claimJob(abandonedJob.id, worker.id, PUBLISHED_AT);
    if (claimed === undefined) {
      throw new Error("前置 claimJob 意外返回 undefined");
    }
    await state.repo!.transitionAssignment(
      { ...claimed, abandonedAt: new Date(abandonedDay.getTime() + 3600_000) },
      {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
    );
    await state.repo!.saveAutoGrabRule(ruleFor(worker.id));
    // 门槛抬到 90：70 < 90，掉到门槛以下。
    await state.repo!.saveAutoGrabConfig({
      ...DEFAULT_AUTO_GRAB_CONFIG,
      minReliability: 90,
    });

    await marketplace.advanceToNow();

    // 同一轮里同一个 FakeNotifier 还会收到别的规则的通知：按 kind /
    // userId 过滤，不 toEqual 整个列表。
    const paused = notifier.items.filter(
      (n) => n.userId === worker.id && n.event.kind === "autoGrabPaused",
    );
    expect(paused).toHaveLength(1);
    // 事件不带业务数据（不写分数，#1951）。
    expect(paused[0]?.event).toEqual({ kind: "autoGrabPaused" });
    // 「已暂停」不改 enabled（#1908）：页面显示「已暂停」不是「已停用」。
    expect((await state.repo!.getAutoGrabRule(worker.id))?.enabled).toBe(true);
  });
});

describe("getServerOrganizations", () => {
  it("Fake 网关：与 getServerMarketplace 共用同一个支付网关（#1242）——发起绑定落在同一份 Fake 上；单例复用；未绑定时 summary 是 null", async () => {
    const {
      getServerMarketplace,
      getServerOrganizations,
      getServerPaymentGateway,
    } = await import("./marketplace.server");
    getServerMarketplace();
    const orgs = getServerOrganizations();
    expect(getServerOrganizations()).toBe(orgs);

    const owner = await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const org = await orgs.register(owner, {
      name: "Acme Ltd",
      nzbn: "1234567890123",
    });
    const started = await orgs.startPaymentMethodSetup(owner, org.id);
    expect(started.clientSecret).toMatch(/^seti_fake_/);

    // Organizations 拿到的网关与 marketplace 的单例是同一个：建出的
    // Customer 落在 getServerPaymentGateway() 这一份 Fake 上，落库的
    // id 也与它一致。若接了另一个网关实例，这里会查不到。
    // resetModules 后 ./fakes 会重新求值：FakePaymentGateway 要从同一份
    // 模块图里取，instanceof 才成立（同时把类型收窄到 Fake 才能读 customers）。
    const { FakePaymentGateway } = await import("./fakes");
    const gateway = getServerPaymentGateway();
    if (!(gateway instanceof FakePaymentGateway)) {
      throw new Error("PAYMENT_GATEWAY=fake 应注入 FakePaymentGateway");
    }
    expect(gateway.customers.size).toBe(1);
    expect([...gateway.customers.values()][0]).toBe(org.id);
    expect(await state.repo!.getOrganizationStripeCustomerId(org.id)).toBe(
      [...gateway.customers.keys()][0],
    );
    await expect(
      orgs.getPaymentMethodSummary(owner, org.id),
    ).resolves.toBeNull();
  });

  it("生产没配 STRIPE_SECRET_KEY：组装即抛错、只点名变量（#1452 起没有惰性的不可用桩）", async () => {
    state.production = true;
    useStripeGateway();
    const { getServerOrganizations } = await import("./marketplace.server");
    expect(() => getServerOrganizations()).toThrow(
      new Error("支付网关无法组装：没有配置 STRIPE_SECRET_KEY"),
    );
  });

});

// 短信白名单的推送接线（#2471）：组装时读一份 smsAllowlistFromEnv，
// 两条推送规则共用同一个谓词；没配名单（undefined，含生产）不传，行为
// 不变。谓词的比较口径：User.phone 的 E.164 原值先过 normalizePhone。
describe("短信白名单的推送接线（#2471）", () => {
  it("配了 SMS_ALLOWLIST：两条推送规则收到同一个 smsAllows 谓词，号码规范化后与名单比较", async () => {
    vi.stubEnv("SMS_ALLOWLIST", "+64210000001, 0210000002");
    const { getServerMarketplace } = await import("./marketplace.server");
    getServerMarketplace();

    expect(state.newJobPushRuleDeps).toHaveLength(1);
    expect(state.openPhasePushRuleDeps).toHaveLength(1);
    const newJobAllows = state.newJobPushRuleDeps[0]!.smsAllows;
    const openPhaseAllows = state.openPhasePushRuleDeps[0]!.smsAllows;
    expect(typeof newJobAllows).toBe("function");
    expect(typeof openPhaseAllows).toBe("function");
    // 同一次组装读出来的同一份名单：两个谓词对同一个号码判定一致。
    for (const phone of [
      "+64210000001",
      "021 000 0002", // 名单第二项按本地写法配，规范化后命中
      "+64219999999", // 名单外
      "not-a-phone", // 过不了 normalizePhone，按名单外处理
    ]) {
      expect(newJobAllows!(phone)).toBe(openPhaseAllows!(phone));
    }
    expect(newJobAllows!("+64210000001")).toBe(true);
    expect(newJobAllows!("0210000002")).toBe(true);
    expect(newJobAllows!("+64219999999")).toBe(false);
    expect(newJobAllows!("not-a-phone")).toBe(false);
  });

  it("没配名单（SMS_ALLOWLIST 为空串）：两条推送规则不收 smsAllows，推送行为不变", async () => {
    // beforeEach 已把 SMS_ALLOWLIST stub 成空串（按没配名单算）。
    const { getServerMarketplace } = await import("./marketplace.server");
    getServerMarketplace();

    expect(state.newJobPushRuleDeps).toHaveLength(1);
    expect(state.openPhasePushRuleDeps).toHaveLength(1);
    expect(state.newJobPushRuleDeps[0]!.smsAllows).toBeUndefined();
    expect(state.openPhasePushRuleDeps[0]!.smsAllows).toBeUndefined();
  });

  it("生产环境配了 SMS_ALLOWLIST 也不传 smsAllows：smsAllowlistFromEnv 兜底返回 undefined（启动判定已拒绝生产配置）", async () => {
    state.production = true;
    vi.stubEnv("SMS_ALLOWLIST", "+64210000001");
    const { getServerMarketplace } = await import("./marketplace.server");
    getServerMarketplace();

    expect(state.newJobPushRuleDeps[0]!.smsAllows).toBeUndefined();
    expect(state.openPhasePushRuleDeps[0]!.smsAllows).toBeUndefined();
  });
});

// 身份核验门禁的接线（#2567 推送、#2568/#2758 Auto-Grab）：两条推送规则
// 注入 verifiedWorkers，autoGrabRule 自 #2758 起注入 workRights（keys
// 同核验名单，另带签证到期日），
// 闭包懒取 store（组装时不能调用，否则多建一次池，上面「懒加载」用例
// 的 poolCalls 计数会红）；调用经换成内存实现的 PG 适配器转到 store。
describe("身份核验门禁的接线（#2567、#2568、#2758）", () => {
  it("两条推送规则都注入 verifiedWorkers，调用转到 IdentityVerificationStore.verifiedWorkerIds", async () => {
    const { getServerMarketplace } = await import("./marketplace.server");
    getServerMarketplace();

    const newJobVerified = state.newJobPushRuleDeps[0]!.verifiedWorkers;
    const openPhaseVerified = state.openPhasePushRuleDeps[0]!.verifiedWorkers;
    expect(typeof newJobVerified).toBe("function");
    expect(typeof openPhaseVerified).toBe("function");

    // 往组装用的 store 放一条已通过、未过期的核验记录，调用确认转到
    // store：已核验的在集合里，没提交过的 Worker 不在。
    await verifyWorkerInStore("worker-verified");

    await expect(
      newJobVerified!(["worker-verified", "worker-none"], "2026-12-22"),
    ).resolves.toEqual(new Set(["worker-verified"]));
    await expect(
      openPhaseVerified!(["worker-verified", "worker-none"], "2026-12-22"),
    ).resolves.toEqual(new Set(["worker-verified"]));
  });

  it("autoGrabRule 注入 workRights，调用转到 IdentityVerificationStore.currentWorkRights 并带回签证到期日（#2758）", async () => {
    const { getServerMarketplace } = await import("./marketplace.server");
    getServerMarketplace();

    expect(state.autoGrabRuleDeps).toHaveLength(1);
    const autoGrabWorkRights = state.autoGrabRuleDeps[0]!.workRights;
    expect(typeof autoGrabWorkRights).toBe("function");

    await verifyWorkerInStore("worker-verified");

    const rights = await autoGrabWorkRights!(
      ["worker-verified", "worker-none"],
      "2026-12-22",
    );
    // 公民：在名单里、没有到期日（null）；没提交过的不在 Map 里。
    expect(rights.get("worker-verified")).toMatchObject({
      visaExpiresOn: null,
    });
    expect(rights.has("worker-none")).toBe(false);
  });

  it("只通过身份核验、工作权利未提交（存量空列）的 Worker：推送的 verifiedWorkers 与 Auto-Grab 的 workRights 都不含他（#2756）", async () => {
    const { getServerMarketplace } = await import("./marketplace.server");
    getServerMarketplace();

    const newJobVerified = state.newJobPushRuleDeps[0]!.verifiedWorkers;
    const openPhaseVerified = state.openPhasePushRuleDeps[0]!.verifiedWorkers;
    const autoGrabWorkRights = state.autoGrabRuleDeps[0]!.workRights;

    // 存量记录：身份核验通过、工作权利列为空——推送与 Auto-Grab 的
    // 名单一律不含（读作「工作权利未提交」）。
    await verifyWorkerInStore("worker-legacy", null);

    await expect(
      newJobVerified!(["worker-legacy"], "2026-12-22"),
    ).resolves.toEqual(new Set());
    await expect(
      openPhaseVerified!(["worker-legacy"], "2026-12-22"),
    ).resolves.toEqual(new Set());
    await expect(
      autoGrabWorkRights!(["worker-legacy"], "2026-12-22"),
    ).resolves.toEqual(new Map());
  });
});
