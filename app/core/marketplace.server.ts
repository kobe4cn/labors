// 服务端 Marketplace 组装（#168）：页面 action 统一从这里拿 Marketplace。
// 依赖全部来自注入的 ports（ADR 0005）：时钟读系统时间、Repository 与照片
// 存储用各自的服务端单例、通知走 PostgreSQL 持久化（#538）、#647 起
// marketplace 的通知渠道包一层短信组合（站内照常 + newJobAvailable 发
// 短信）、短信统一走 getServerSmsSender（#668：生产 AWS、开发打印到
// 日志、缺配置组装即报错），Service Fee 按 Job 的 Category
// 快照费率算。#1010 起支付网关也在这里接线：生产配了
// STRIPE_SECRET_KEY 用 Stripe 适配器（ADR 0010），没配用不可用桩，
// 开发用 Fake（开发配了 key 也是 Fake 加 withInstantPayment）。#1451：
// 生产建 Stripe 网关时读可选的 STRIPE_API_BASE，经 app/config/api-base-url
// 的 parseApiBaseUrl 校验后作为 apiBase 传入——配了就把 SDK 的请求发到
// 这个地址，不配或空串用官方地址；不合规时建网关抛错、不发请求。
// 生产的收款开关（isPaymentCollectionAvailable）按
// app/payments/stripe-config 的 evaluateStripeCollection 判定：两个密钥
// 都配、前缀模式一致、测试密钥要 STRIPE_ALLOW_TEST_KEYS=true 显式放行、
// 还要配了 STRIPE_WEBHOOK_SECRET；去掉首尾空白后为空的值当没配。配错
// （测试密钥、模式不一致、未知前缀）时发布入口发一次运营告警。
// #356：Warranty Claim 的 Postgres store 与 5 个工作日超时规则也在这里
// 接线；#423：Dispute 的 Postgres store 与 Disputes 门面同样在这里接线
// （命令层在 #424）；#393：#391 的 Job 过期规则注入 dueRules，
// advanceToNow 会真正处理 Job 过期；#826：#825 的新 Job 推送规则也注入
// dueRules，advanceToNow 会推送新发布的 Job；#1127：离线扣款补存
// PaymentIntent id 的重放规则注入 dueRules，排在 #1033 待付款超时对账规则
// 之前（同一轮先补上 intent id，对账规则接着处理）；#1033：待付款超时对账
// 规则排在 Job 过期规则之前，兜底对齐网关与本地状态。
// 顶层不建实例：路由模块在 `npm run build` 时会被静态执行（collect
// exports），顶层组装会在构建期就建出数据库连接等副作用（写法同
// app/db/repository.server.ts）——store、claims 两个单例都必须懒加载。
import { existsSync } from "node:fs";

import { parseApiBaseUrl } from "../config/api-base-url";
import { PostgresWarrantyClaimStore } from "../db/postgres-warranty-claim-store";
import { PostgresDisputeStore } from "../db/postgres-dispute-store";
import { PostgresNotifier } from "../db/postgres-notifier";
import { getServerPool, getServerRepository } from "../db/repository.server";
import { isProduction } from "../env.server";
import { evaluateStripeCollection } from "../payments/stripe-config";
import { createStripeGateway } from "../payments/stripe-gateway.server";
import { getServerPhotoStore } from "../photos/photo-store.server";
import { getServerSmsSender } from "../sms/sms-sender.server";
import type { Notifier, PaymentGateway } from "./ports";
import { FakePaymentGateway } from "./fakes";
import { withInstantPayment } from "./fakes/instant-payment";
import { createDisputes, type Disputes, type DisputeStore } from "./dispute";
import { jobExpiryRule } from "./job-expiry";
import { paymentIntentReplayRule } from "./payment-intent-replay";
import { paymentReconcileRule } from "./payment-reconcile";
import { createMarketplace, type Marketplace } from "./marketplace";
import { newJobPushRule } from "./new-job-push-rule";
import { createOrganizations, type Organizations } from "./organization";
import { opsAlert } from "./ops-alert";
import { recoveryStaleRule } from "./recovery";
import { SmsNotifier } from "./sms-notifier";
import {
  createWarrantyClaims,
  warrantyClaimTimeoutRule,
  warrantyRepairTimeoutRule,
  type WarrantyClaims,
  type WarrantyClaimStore,
} from "./warranty-claim";

/**
 * 调用时才读 STRIPE_*（写法同 payments.stripe.webhook 的
 * readWebhookSecret）：Vite dev 不把非 VITE_ 变量放进 process.env，先补读
 * .env；不在模块顶层读——`npm run build` 会静态执行路由模块，而这里是
 * 被 marketplace 组装懒加载进来的。值先去掉首尾空白（.env 或密钥管理
 * 里常带末尾换行），去掉后为空当没配；返回去掉空白后的值。
 */
function readStripeEnv(
  name:
    | "STRIPE_SECRET_KEY"
    | "STRIPE_PUBLISHABLE_KEY"
    | "STRIPE_WEBHOOK_SECRET"
    | "STRIPE_ALLOW_TEST_KEYS"
    | "STRIPE_API_BASE",
): string | undefined {
  if (process.env[name] === undefined && existsSync(".env")) {
    process.loadEnvFile(".env");
  }
  const value = process.env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

/** 付款页（后续子票）要下发给浏览器的 Stripe 公钥；全空白当没配。 */
export function readStripePublishableKey(): string | undefined {
  return readStripeEnv("STRIPE_PUBLISHABLE_KEY");
}

let paymentGatewaySingleton: PaymentGateway | undefined;

/**
 * 支付网关的服务端单例（#1010 接线，ADR 0010）：生产配了
 * STRIPE_SECRET_KEY 用 Stripe 适配器（只实现收款三方法），没配（含全空白）
 * 保持惰性的不可用桩（#235、#49 人的决定 A1——组装 Marketplace 不抛错，
 * grab 等不动钱的命令在生产可用，但动钱的方法一旦被调用就抛「支付网关
 * 尚未接入」；静默回退到 fake 会把动钱的路径跑在假网关上）；开发用
 * Fake。懒加载：Stripe 客户端构造时不联网，但 env 要调用时才读。只是
 * 一个无状态的 SDK 客户端（多实例约束），不缓存 PaymentIntent 或
 * client secret。
 */
export function getServerPaymentGateway(): PaymentGateway {
  if (paymentGatewaySingleton === undefined) {
    paymentGatewaySingleton = buildServerPaymentGateway();
  }
  return paymentGatewaySingleton;
}

function buildServerPaymentGateway(): PaymentGateway {
  if (isProduction()) {
    const secretKey = readStripeEnv("STRIPE_SECRET_KEY");
    if (secretKey !== undefined) {
      // #1451：读法和启动判定（app/config/external-services.ts）一致——先去
      // 首尾空白、空串当没配，所以启动放行的值在这里不会抛错。不合规的
      // 值照样抛错、不建网关：带密钥的请求不能发到没校验过的地址。
      return createStripeGateway(secretKey, {
        apiBase: parseApiBaseUrl(
          "STRIPE_API_BASE",
          readStripeEnv("STRIPE_API_BASE"),
        ),
      });
    }
    const unavailable = (): Promise<never> =>
      Promise.reject(
        new Error(
          "支付网关尚未接入：生产环境没有配置 STRIPE_SECRET_KEY，不能收款或打款",
        ),
      );
    return {
      charge: unavailable,
      payout: unavailable,
      createPaymentIntent: unavailable,
      getPaymentIntent: unavailable,
      findSucceededPaymentIntentByJob: unavailable,
      refund: unavailable,
      createCustomer: unavailable,
      createSetupIntent: unavailable,
      getSetupIntent: unavailable,
      getPaymentMethodSummary: unavailable,
      getPaymentMethodCustomerId: unavailable,
      detachPaymentMethod: unavailable,
    };
  }
  return new FakePaymentGateway();
}

/** marketplace 与 warrantyClaims 共用同一份时钟（读系统时间）。 */
const serverClock = { now: () => new Date() };

let claimStoreSingleton: WarrantyClaimStore | undefined;

/**
 * WarrantyClaimStore 的服务端单例（#356）：Postgres 适配器，与
 * Repository 共享 getServerPool 的同一个连接池。懒加载——getServerPool
 * 会读 env、建池，不能在模块加载时执行。
 */
function getServerWarrantyClaimStore(): WarrantyClaimStore {
  if (claimStoreSingleton === undefined) {
    claimStoreSingleton = new PostgresWarrantyClaimStore(getServerPool());
  }
  return claimStoreSingleton;
}

let notifierSingleton: Notifier | undefined;

/**
 * Notifier 的服务端单例（#538）：Postgres 适配器，站内通知落库、重启后
 * 仍在；与 Repository 共用 getServerPool 的同一个连接池。懒加载写法同
 * getServerWarrantyClaimStore。通知页面（#539 起）也从这里拿。
 */
export function getServerNotifier(): Notifier {
  if (notifierSingleton === undefined) {
    notifierSingleton = new PostgresNotifier(getServerPool());
  }
  return notifierSingleton;
}

let singleton: Marketplace | undefined;

export function getServerMarketplace(): Marketplace {
  if (singleton) {
    return singleton;
  }
  // #647：marketplace 的通知渠道在 PostgresNotifier 外包一层短信组合
  // （站内照常写入，newJobAvailable 与 evidenceRejected 再发短信；后者按
  // 免打扰时段筛选，#1178，所以注入 serverClock）。sms 统一来自
  // getServerSmsSender（#796：生产 AWS、开发打印到日志、缺配置第一次
  // 组装就报错），SmsNotifier 与下面的 sms 注入同一个实例（同一条短信
  // 出口）；getServerNotifier 本身不包——chat.server 与通知页直接拿的是
  // 不带短信的站内渠道。sms 在建池之前先取：生产缺 AWS 短信配置的错误
  // 不能落到连接池建好之后才报。
  const sms = getServerSmsSender();
  // #826：SmsNotifier 提成局部变量，createMarketplace 的 notifier: 与
  // 下面的 newJobPushRule 共用同一个实例（推送与站内通知一条短信出口）。
  const notifier = new SmsNotifier({
    inner: getServerNotifier(),
    sms,
    users: getServerRepository(),
    clock: serverClock,
  });
  const payments = getServerPaymentGateway();
  const assembled = createMarketplace({
    clock: serverClock,
    repo: getServerRepository(),
    payments,
    notifier,
    sms,
    photos: getServerPhotoStore(),
    // #587：rateAssignment 判断 disputed 的单是否结案要读 Dispute 记录，
    // 与 getServerDisputes 共享同一个 Postgres store 单例（函数声明提升，
    // 定义在下方）。
    disputes: getServerDisputeStore(),
    // #1047：getReliability 与 grab 的 Reliability 拦截读该 Worker 的
    // Recovery 事件；与 Warranty Claim 流程共用同一个 Postgres store
    // 单例。
    recoveries: getServerWarrantyClaimStore(),
    // #355 的 5 个工作日超时规则注入生产（#356）、#758 的另派返修单
    // 5 个工作日超时规则、#333 的 Recovery 90 天滞留规则、#1127 的离线扣款
    // PaymentIntent 重放补存规则、#1033 的待付款超时对账规则、#391 的 Job
    // 过期规则（#393 接线）、#825 的新 Job 推送规则（#826 接线）：都在
    // advanceToNow 的 exclusive("advance") 锁里执行，规则内部不能再包
    // repo.exclusive。store 与 getServerWarrantyClaims 用同一个单例，
    // repo 与 getServerRepository 共享账本。七条规则里重放补存排在超时
    // 对账之前：24 小时内补上 intent id 后，同一轮对账规则可以直接按
    // getPaymentIntent 接着处理；对账规则排在 Job 过期规则之前：Time Window
    // 已开始的超时单这一轮先确认成 open 并记账、再被过期规则转 expired 整单
    // 退款（不排前面的话单还停在 pendingPayment，过期规则只认 open，卡住）。
    // 推送规则排末尾、Job 过期规则在它之前：同一轮里到 Time Window 的
    // Job 先 expired，推送规则只认 open，不会推出刚过期的 Job。推送不在
    // 发布请求里同步执行（#649 的决定），只在调度轮里跑。
    dueRules: [
      warrantyClaimTimeoutRule({ store: getServerWarrantyClaimStore() }),
      warrantyRepairTimeoutRule({ store: getServerWarrantyClaimStore() }),
      recoveryStaleRule({ repo: getServerRepository(), store: getServerWarrantyClaimStore() }),
      paymentIntentReplayRule({
        repo: getServerRepository(),
        payments,
        // settle 闭包懒取 assembled：写法与下面 paymentReconcileRule 相同。
        settle: () => assembled,
      }),
      paymentReconcileRule({
        repo: getServerRepository(),
        payments,
        // settle 闭包懒取 assembled：规则只在 advanceToNow 时执行，那时
        // 组装已完成（不会撞 TDZ）。不传 singleton：非生产它包着
        // withInstantPayment，而 webhook / 调度推进走组装结果本身。
        settle: () => assembled,
      }),
      jobExpiryRule({ repo: getServerRepository() }),
      newJobPushRule({ repo: getServerRepository(), notifier, clock: serverClock }),
    ],
  });
  // #693：只在 Fake 网关（开发那一支）包 withInstantPayment 模拟支付
  // webhook，发布后立即确认。生产那一支不包（#1010 起也含配了 Stripe
  // 密钥的情况）——真实网关下由 payments.stripe.webhook 推进；收款配置
  // 不合格（含没配密钥）时发布入口已按 checkPaymentCollectionForPublish
  // 返回 503，不会走到这里。
  singleton =
    payments instanceof FakePaymentGateway
      ? withInstantPayment(assembled)
      : assembled;
  return singleton;
}

let warrantyClaimsSingleton: WarrantyClaims | undefined;

/**
 * 服务端的 WarrantyClaims 单例（#356）：命令门面（commandsFor 的第 4
 * 个参数）从这里拿。与 getServerMarketplace 共享时钟、Repository 和
 * store，同样懒加载。
 */
export function getServerWarrantyClaims(): WarrantyClaims {
  if (warrantyClaimsSingleton === undefined) {
    warrantyClaimsSingleton = createWarrantyClaims({
      clock: serverClock,
      repo: getServerRepository(),
      store: getServerWarrantyClaimStore(),
    });
  }
  return warrantyClaimsSingleton;
}

let disputeStoreSingleton: DisputeStore | undefined;

/**
 * DisputeStore 的服务端单例（#423）：Postgres 适配器，与 Repository 共享
 * getServerPool 的同一个连接池；懒加载写法同 getServerWarrantyClaimStore。
 */
function getServerDisputeStore(): DisputeStore {
  if (disputeStoreSingleton === undefined) {
    disputeStoreSingleton = new PostgresDisputeStore(getServerPool());
  }
  return disputeStoreSingleton;
}

let disputesSingleton: Disputes | undefined;

/**
 * 服务端的 Disputes 单例（#423）：命令层接入（commandsFor）在 #424，
 * 到时从这里拿。与 getServerWarrantyClaims 共享时钟、Repository 和
 * store，同样懒加载。
 */
export function getServerDisputes(): Disputes {
  if (disputesSingleton === undefined) {
    disputesSingleton = createDisputes({
      clock: serverClock,
      repo: getServerRepository(),
      store: getServerDisputeStore(),
      // #657：说明所附照片与 marketplace 共用同一个服务端照片存储
      photos: getServerPhotoStore(),
    });
  }
  return disputesSingleton;
}

let organizationsSingleton: Organizations | undefined;

/**
 * 服务端的 Organizations 单例（#767 拆 2+3）：命令层 commandsFor 的第 3
 * 个参数从这里拿，onBehalfOf 的成员关系由它实时查库（ADR 0007，不缓存
 * ——多实例部署下 Web 进程不能存跨请求的成员状态）。单例只持有 repo /
 * clock / payments 三个无状态依赖（#1242：支付网关与 getServerMarketplace
 * 共用同一个），懒加载写法同 getServerDisputes。
 */
export function getServerOrganizations(): Organizations {
  if (organizationsSingleton === undefined) {
    organizationsSingleton = createOrganizations({
      clock: serverClock,
      repo: getServerRepository(),
      payments: getServerPaymentGateway(),
    });
  }
  return organizationsSingleton;
}

/**
 * 动钱的入口（Job 详情页加价、批准 Variation、Operator 的 Payout）是否
 * 可用（#520 的 decided 决定：收款开关和动钱开关分开）。Stripe 适配器
 * 只实现收款三方法，charge / payout 调用即抛（app/payments/
 * stripe-gateway.server.ts），这些入口在生产必须保持关闭，否则会从
 * 503 变成 500。判断留在网关工厂这一层，路由不读环境（conventions：
 * NODE_ENV 只在 env.server.ts）。
 */
export function isPaymentGatewayAvailable(): boolean {
  return !isProduction();
}

/**
 * 生产语义的收款配置判定：读齐 4 个 STRIPE_*（去掉首尾空白，空串当没配）
 * 交给 evaluateStripeCollection。放行开关只认严格等于 "true"（"1"、
 * "TRUE"、空白都不放行，#1118 人的拍板）。
 */
function evaluateProductionCollection() {
  return evaluateStripeCollection({
    secret: readStripeEnv("STRIPE_SECRET_KEY"),
    publishable: readStripeEnv("STRIPE_PUBLISHABLE_KEY"),
    webhookSecret: readStripeEnv("STRIPE_WEBHOOK_SECRET"),
    allowTestKeys: readStripeEnv("STRIPE_ALLOW_TEST_KEYS") === "true",
  });
}

/**
 * 收款（发布 Job 时创建 PaymentIntent）是否可用（#1010；#1179 起生产
 * 语义按 evaluateStripeCollection 判定）：开发恒可用（Fake 网关加
 * withInstantPayment），生产要求两个密钥都配、前缀模式一致、测试密钥要
 * STRIPE_ALLOW_TEST_KEYS=true 显式放行、还要配了 STRIPE_WEBHOOK_SECRET。
 * 发布页 loader 据此决定确认步骤要不要藏付款按钮；publish 走不走 503
 * 用 checkPaymentCollectionForPublish（告警只在发布路径发）。
 */
export function isPaymentCollectionAvailable(): boolean {
  if (!isProduction()) {
    return true;
  }
  return evaluateProductionCollection().available;
}

/**
 * 收款开关的完整状态（#1118 拆出的提示票用）：available 之外带
 * testMode（放行测试密钥时 true）。不发告警——打开页面不是配错的
 * 事件源，告警只在 checkPaymentCollectionForPublish 发。
 */
export function paymentCollectionStatus(): {
  available: boolean;
  testMode: boolean;
} {
  if (!isProduction()) {
    return { available: true, testMode: true };
  }
  const result = evaluateProductionCollection();
  return result.available
    ? { available: true, testMode: result.testMode }
    : { available: false, testMode: false };
}

/**
 * 发布 action 用的收款开关（#1179）：与 isPaymentCollectionAvailable 同一
 * 判定，但「配错了」（测试密钥、模式不一致、未知前缀）时发一次
 * stripe-collection-disabled 运营告警——只写变量名和原因，绝不写密钥。
 * 每次被拒的发布请求恰好发一次：只放在发布路径的这一处，loader /
 * isPaymentCollectionAvailable / paymentCollectionStatus 都不发（每次
 * 打开页面都告警）；不用进程内变量去重（多实例约束，同一事件交给日志
 * 平台按行数聚合）。缺密钥、缺回调密钥只是没配全，不发告警。
 */
export function checkPaymentCollectionForPublish(): boolean {
  if (!isProduction()) {
    return true;
  }
  const result = evaluateProductionCollection();
  if (result.available) {
    return true;
  }
  if (
    result.reason === "test-key" ||
    result.reason === "mode-mismatch" ||
    result.reason === "unknown-key-format"
  ) {
    opsAlert("stripe-collection-disabled", {
      var: result.variable ?? "STRIPE_SECRET_KEY",
      reason: result.reason,
    });
  }
  return false;
}
