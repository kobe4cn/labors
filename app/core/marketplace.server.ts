// 服务端 Marketplace 组装（#168）：页面 action 统一从这里拿 Marketplace。
// 依赖全部来自注入的 ports（ADR 0005）：时钟读系统时间、Repository 与照片
// 存储用各自的服务端单例、通知走 PostgreSQL 持久化（#538）、#647 起
// marketplace 的通知渠道包一层短信组合（站内照常 + newJobAvailable 发
// 短信）、短信统一走 getServerSmsSender（#668：开发和生产都走 AWS 短信，
// 缺 3 个必填的 AWS_SMS_* 启动即拒绝，没有日志退路；dev 取码用
// scripts/dev-login-code-cli.ts），Service Fee 按 Job 的 Category
// 快照费率算。#1010 起支付网关也在这里接线（ADR 0010）；#1452 起 dev
// 和生产走同一个 Stripe 适配器，只有 Vitest 经 PAYMENT_GATEWAY=fake 选
// Fake（加 withInstantPayment）。三个 STRIPE 变量由启动判定保证已配，建
// 网关时缺 STRIPE_SECRET_KEY 仍抛错兜底。#1451：建 Stripe 网关时读可选的
// STRIPE_API_BASE，经 app/config/api-base-url 的 parseApiBaseUrl 校验后
// 作为 apiBase 传入——配了就把 SDK 的请求发到这个地址，不配或空串用官方
// 地址；不合规时建网关抛错、不发请求。
// 收款开关（isPaymentCollectionAvailable）：Fake 恒可用；Stripe 网关按
// app/payments/stripe-config 的 evaluateStripeCollection 判定：两个密钥
// 都配、前缀模式一致、还要配了 STRIPE_WEBHOOK_SECRET，测试密钥在 dev
// 视同放行、生产要 STRIPE_ALLOW_TEST_KEYS=true 显式放行；去掉首尾空白后
// 为空的值当没配。配错（测试密钥、模式不一致、未知前缀）时发布入口发
// 一次运营告警。#2365 起加价、批准 Variation 的动钱入口也按这个收款开关
// 放行（原来只认 Fake 的动钱开关已删，#2366）。
// #356：Warranty Claim 的 Postgres store 与 5 个工作日超时规则也在这里
// 接线；#423：Dispute 的 Postgres store 与 Disputes 门面同样在这里接线
// （命令层在 #424）；#393：#391 的 Job 过期规则注入 dueRules，
// advanceToNow 会真正处理 Job 过期；#826：#825 的新 Job 推送规则也注入
// dueRules，advanceToNow 会推送新发布的 Job；#1127：离线扣款补存
// PaymentIntent id 的重放规则注入 dueRules，排在 #1033 待付款超时对账规则
// 之前（同一轮先补上 intent id，对账规则接着处理）；#1033：待付款超时对账
// 规则排在 Job 过期规则之前，兜底对齐网关与本地状态；#863：#862 的退款
// 派发规则注入 dueRules，排在 Job 过期规则之后，同一轮里过期产生的退款
// 分录当轮原路退回 PaymentIntent；#2000：#1953 的自动抢单规则
// （autoGrabRule）也注入 dueRules，排在十五条规则的最后——同一轮里对账、
// 过期、推送先跑完，已过期 / 已被抢的 Job 不会再自动抢，手动时段
// （manualGrabMinutes）内也不抢。#1956：Reliability 掉到门槛以下的暂停
// 通知规则（autoGrabPauseRule）排在自动抢单之前，同一轮里先把暂停通知
// 发出去、清掉恢复资格者的标记，自动抢单再按资格排除已暂停的 Worker。
// 从这张票起 npm run scheduler 跑的
// advanceToNow 才真正执行自动抢单（ADR 0014）。
// 顶层不建实例：路由模块在 `npm run build` 时会被静态执行（collect
// exports），顶层组装会在构建期就建出数据库连接等副作用（写法同
// app/db/repository.server.ts）——store、claims 两个单例都必须懒加载。
import { existsSync } from "node:fs";

import { normalizePhone } from "../auth/otp";
import { parseApiBaseUrl } from "../config/api-base-url";
import { selectsFakePaymentGateway } from "../config/external-services";
import { startupEnv } from "../config/startup-env.server";
import { PostgresWarrantyClaimStore } from "../db/postgres-warranty-claim-store";
import { PostgresDisputeStore } from "../db/postgres-dispute-store";
import { PostgresIdentityVerificationStore } from "../db/postgres-identity-verification-store";
import { PostgresNotifier } from "../db/postgres-notifier";
import { getServerPool, getServerRepository } from "../db/repository.server";
// 短信延迟到环境事务提交后再发（#3237）：runAudited 包住的命令回滚时，
// 已发的短信撤不回来，SmsNotifier 的 sendSms 走提交后回调。
import { afterCommit } from "../db/ambient-transaction";
import { isProduction } from "../env.server";
import { evaluateStripeCollection } from "../payments/stripe-config";
import { createStripeGateway } from "../payments/stripe-gateway.server";
import { getServerPhotoStore } from "../photos/photo-store.server";
import { smsAllowlistFromEnv } from "../sms/sms-allowlist";
import { getServerSmsSender } from "../sms/sms-sender.server";
import type { Notifier, PaymentGateway } from "./ports";
import { FakePaymentGateway } from "./fakes";
import { withInstantPayment } from "./fakes/instant-payment";
import { withCreateIntentRetry } from "./payment-retry";
import { createDisputes, type Disputes, type DisputeStore } from "./dispute";
import type { IdentityVerificationStore } from "./identity-verification";
import { identityPhotoPurgeRule } from "./identity-photo-purge";
import { jobExpiryRule } from "./job-expiry";
import { workRightsExpiryRule } from "./work-rights-expiry-rule";
import { noShowAutoCancelRule } from "./no-show-auto-cancel-rule";
import { noShowRule } from "./no-show-rule";
import { topUpVoidRule } from "./top-up-void-rule";
import { paymentIntentReplayRule } from "./payment-intent-replay";
import { paymentReconcileRule } from "./payment-reconcile";
import { createMarketplace, type Marketplace } from "./marketplace";
import { notifyJobListChanged } from "../db/job-events";
import { newJobPushRule } from "./new-job-push-rule";
import { openPhasePushRule } from "./open-phase-push-rule";
import { autoGrabRule } from "./auto-grab-rule";
import { autoGrabPauseRule } from "./auto-grab-pause-rule";
import { createOrganizations, type Organizations } from "./organization";
import { opsAlert } from "./ops-alert";
import { recoveryStaleRule } from "./recovery";
import { refundDispatchRule } from "./refund-dispatch";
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
 * 是否选支付替身（#1452，#1302 的 D1）：只认 PAYMENT_GATEWAY 去掉首尾空白后
 * 等于 "fake"——只有 Vitest（vite.config.ts 的 test.env）会这样设，生产设了
 * 这个开关由启动判定拒绝。读法同启动判定：startupEnv()（process.env 优先、
 * .env 补缺），所以 e2e / smoke 显式置空的值不会被 .env 里的 fake 顶掉。
 */
function usesFakePaymentGateway(): boolean {
  return selectsFakePaymentGateway(startupEnv().PAYMENT_GATEWAY);
}

/**
 * 支付网关的服务端单例（#1010 接线，ADR 0010；#1452 起 dev 和生产同一条
 * 路）：PAYMENT_GATEWAY=fake（只有 Vitest）用 Fake；否则 dev 和生产都用
 * Stripe 适配器（只实现收款相关方法，payout 调用即抛）。三个
 * STRIPE 变量由启动判定保证已配；这里缺 STRIPE_SECRET_KEY 仍抛错兜底，
 * 只点名变量。懒加载：Stripe 客户端构造时不联网，但 env 要调用时才读。
 * 只是一个无状态的 SDK 客户端（多实例约束），不缓存 PaymentIntent 或
 * client secret。
 */
export function getServerPaymentGateway(): PaymentGateway {
  if (paymentGatewaySingleton === undefined) {
    paymentGatewaySingleton = buildServerPaymentGateway();
  }
  return paymentGatewaySingleton;
}

function buildServerPaymentGateway(): PaymentGateway {
  if (usesFakePaymentGateway()) {
    return new FakePaymentGateway();
  }
  const secretKey = readStripeEnv("STRIPE_SECRET_KEY");
  if (secretKey === undefined) {
    // 启动判定（app/config/external-services.ts）已先拦下；这里是防御。
    throw new Error("支付网关无法组装：没有配置 STRIPE_SECRET_KEY");
  }
  // #1451：读法和启动判定一致——先去首尾空白、空串当没配，所以启动放行
  // 的值在这里不会抛错。不合规的值照样抛错、不建网关：带密钥的请求不能
  // 发到没校验过的地址。
  // #3414：SDK 不按 429 状态码重试，真实网关包上限流退避（同一幂等键）。
  // payment-intent-replay 等规则走的也是这个单例，顺带受益。假网关分支
  // 不包：dev / e2e 复现不了 429，测试用 failNextPaymentIntents 直接控制。
  return withCreateIntentRetry(
    createStripeGateway(secretKey, {
      apiBase: parseApiBaseUrl(
        "STRIPE_API_BASE",
        readStripeEnv("STRIPE_API_BASE"),
      ),
    }),
  );
}

/** marketplace 与 warrantyClaims 共用同一份时钟（读系统时间）。 */
const serverClock = { now: () => new Date() };

let claimStoreSingleton: WarrantyClaimStore | undefined;

/**
 * WarrantyClaimStore 的服务端单例（#356）：Postgres 适配器，与
 * Repository 共享 getServerPool 的同一个连接池。懒加载——getServerPool
 * 会读 env、建池，不能在模块加载时执行。
 */
export function getServerWarrantyClaimStore(): WarrantyClaimStore {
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
  // getServerSmsSender（#796：开发和生产都走 AWS 短信，缺 3 个必填的
  // AWS_SMS_* 启动即拒绝，没有日志退路），SmsNotifier 与下面的 sms 注入
  // 同一个实例（同一条短信出口）；getServerNotifier 本身不包——
  // chat.server 与通知页直接拿的是不带短信的站内渠道。sms 在建池之前
  // 先取：缺 AWS 短信配置的错误不能落到连接池建好之后才报。
  const sms = getServerSmsSender();
  // 短信白名单（#2471）：必须在 getServerSmsSender 之后取——是它按需
  // loadEnvFile(".env")，提前调会读不到只写在 .env 里的名单，过滤悄悄
  // 失效。与发送器同一次组装读一份、同一口径（Set 里是 normalizePhone
  // 后的 E.164，比较前同样规范化），不另加缓存（多实例约定）。配了名单
  // 时名单外的 Worker 在抢推送名额之前整条跳过（smsAllows 透传给两条
  // 推送规则）；没配（undefined，含生产）不传谓词，行为不变。
  const smsAllowlist = smsAllowlistFromEnv();
  const smsAllows =
    smsAllowlist === undefined
      ? undefined
      : (phone: string) => smsAllowlist.has(normalizePhone(phone) ?? "");
  // #826：SmsNotifier 提成局部变量，createMarketplace 的 notifier: 与
  // 下面的 newJobPushRule 共用同一个实例（推送与站内通知一条短信出口）。
  const notifier = new SmsNotifier({
    inner: getServerNotifier(),
    sms,
    users: getServerRepository(),
    clock: serverClock,
    deferUntilCommit: afterCommit,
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
    // 过期规则（#393 接线）、#862 的退款派发规则（#863 接线）、#825 的新
    // Job 推送规则（#826 接线）、#652 拆 2/3 的开放阶段推送规则（#1230
    // 接线）、#1953 的自动抢单规则（#2000 接线）、
    // #1114 的暂停通知规则（#1956 接线）、#2328 拆 3 / #2296 拆 4 的
    // 补付作废规则（topUpVoidRule：Job 状态已与其来源不匹配的 pending
    // Top-up——Price Change 的 Job 不再 open、Variation 的 Job 不再
    // grabbed——「取消 PI 再作废」）、#2533 的 No-show 判定规则
    // （noShowRule：过了截止仍未 Check-in 的 Assignment 转 withdrawn 并写
    // noShowAt，#2547 接线，排在退款派发规则之前）：都在
    // advanceToNow 的 exclusive("advance") 锁里执行，规则内部不能再包
    // repo.exclusive。store 与
    // getServerWarrantyClaims 用同一个单例，repo 与 getServerRepository
    // 共享账本。十五条规则里重放补存排在超时
    // 对账之前：24 小时内补上 intent id 后，同一轮对账规则可以直接按
    // getPaymentIntent 接着处理；对账规则排在 Job 过期规则之前：Time Window
    // 已开始的超时单这一轮先确认成 open 并记账、再被过期规则转 expired 整单
    // 退款（不排前面的话单还停在 pendingPayment，过期规则只认 open，卡住）。
    // 自动抢单规则排末尾、推送规则和 Job 过期规则在它之前：同一轮里到
    // Time Window 的 Job 先 expired，推送规则只认 open，不会推出刚过期的
    // Job；对账、过期、推送先跑完，已过期 / 已被抢的 Job 不会再自动抢，
    // 手动时段（manualGrabMinutes）内也不抢。推送不在发布请求里同步执行
    //（#649 的决定），只在调度轮里跑。#1956：暂停通知规则排在自动抢单
    // 之前——同一轮里先把暂停通知发出去、清掉恢复资格者的标记，自动
    // 抢单再按资格排除已暂停的 Worker。
    // 退款派发规则（#863）排在 Job 过期规则之后，和 marketplace 共用上面
    // 取的同一个支付网关实例：过期规则同一轮写出的退款分录当轮就原路
    // 退回 PaymentIntent（排在它前面的要等下一轮）。规则只照账本分录调
    // 网关、不改 Job 状态，和推送规则谁先谁后互不影响。
    dueRules: [
      warrantyClaimTimeoutRule({ store: getServerWarrantyClaimStore() }),
      warrantyRepairTimeoutRule({ store: getServerWarrantyClaimStore() }),
      recoveryStaleRule({
        repo: getServerRepository(),
        store: getServerWarrantyClaimStore(),
      }),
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
        // 组装已完成（不会撞 TDZ）。不传 singleton：Fake 网关时它包着
        // withInstantPayment，而 webhook / 调度推进走组装结果本身。
        settle: () => assembled,
      }),
      // #3313：过期成功后给 Requester 一侧发 jobExpiredUnclaimed 站内
      // 通知。notifier 用 getServerNotifier()——只写站内、不挂短信出口
      //（写法同上面的 noShowAutoCancelRule），不用上面的 SmsNotifier。
      jobExpiryRule({ repo: getServerRepository(), notifier: getServerNotifier() }),
      // #2328 拆 3 / #2296 拆 4：Job 状态已与其来源不匹配的 pending
      // Top-up（Price Change 的 Job 不再 open、Variation 的 Job 不再
      // grabbed）由调度规则「取消 PI 再作废」，排在 Job 过期规则之后
      // ——同一轮里刚过期的 Job，它的 Top-up 当轮就作废；排在退款派
      // 发规则之前，Top-up 作废不写退款分录（晚到的钱由 confirmTopUp
      // 退），两者谁先谁后互不影响。
      topUpVoidRule({ repo: getServerRepository(), payments }),
      // #2547：No-show 判定规则（Time Window 开始 + 宽限分钟数已过、仍是
      // grabbed 的 Assignment 转 withdrawn 并写 noShowAt，Job 保持 grabbed
      // 等 Requester 处理，账本不动）。排在退款派发规则之前：同一轮里
      // 它只改 Assignment 状态、不写退款分录，与前后规则谁先谁后互不
      // 影响；ADR 0022 的 No-show 全额退款接入后，当轮写出的分录当轮
      // 就能被退款派发规则带走。
      // #2613：判定写成后给 Worker 与 Requester 一方发站内通知。
      noShowRule({ repo: getServerRepository(), notifier }),
      // #2553：No-show 自动取消规则（判定后 2 小时或 Time Window 结束，
      // 取较早者，Requester 仍不处理时整单取消并全额退款，ADR 0022）。
      // 排在判定规则之后（同一轮先判定、再自动取消）、退款派发规则之前
      //（cancelNoShowJob 写出的 SECURED 与 FEE 退款分录当轮就原路退回）。
      // #2828：取消成功后给 Requester 一侧发 jobNoShowAutoCancelled 站内
      // 通知。notifier 用 getServerNotifier()——只写站内、不挂短信出口
      //（写法同下面的 refundDispatchRule），不用上面的 SmsNotifier。
      noShowAutoCancelRule({
        repo: getServerRepository(),
        notifier: getServerNotifier(),
      }),
      // #2886：退款派发规则退满后给 Requester 一侧发 jobRefunded 站内
      // 通知。notifier 用 getServerNotifier()——只写站内、不挂短信出口
      //（写法同下面的 workRightsExpiryRule），不用上面的 SmsNotifier。
      refundDispatchRule({
        repo: getServerRepository(),
        payments,
        notifier: getServerNotifier(),
      }),
      newJobPushRule({
        repo: getServerRepository(),
        notifier,
        clock: serverClock,
        // #2471：没配名单时是 undefined，pushNewJob 不查号码、行为不变。
        smsAllows,
        // #2567、#2756：核验或工作权利没通过的 Worker 不推
        //（currentWorkRights 的口径已含身份核验）。必须懒取 store（闭包）：
        // 组装时就调用会多建一次池，直接传方法引用会丢 this。
        verifiedWorkers: async (ids, today) =>
          new Set(
            (
              await getServerIdentityVerificationStore().currentWorkRights(
                ids,
                today,
              )
            ).keys(),
          ),
      }),
      // #652 拆 2/3（#1230）：Job 进入下一开放阶段（只靠时间推进，库里
      // 没有写入）时给新获得资格的匹配 Worker 补推。排在新 Job 推送之后：
      // 首轮推送归上面的规则，本规则只处理 newJobPushedAt 已有的 Job。
      // #1231：跨过边界时再发一条「列表有变化」NOTIFY（#1108 的 SSE 与
      // 调度进程的变化信号），channel 与 payload 复用 job-events 的同一
      // 份发送函数、走 getServerPool；阶段推进没有数据库写入，规则里
      // 直接发即满足「事务提交后发」的约定。发出的 NOTIFY 会被调度进程
      // 自己的 LISTEN 收到、多触发一轮 advanceToNow：规则幂等（边界已
      // 进窗 from、claimJobPush 去重），不会再发第二条。
      openPhasePushRule({
        repo: getServerRepository(),
        notifier,
        clock: serverClock,
        onPhaseAdvanced: (jobId) =>
          notifyJobListChanged(getServerPool(), jobId),
        // #2471：同上，与首轮推送共用同一个名单谓词。
        smsAllows,
        // #2567、#2756：同上，与首轮推送共用同一个门禁闭包（懒取 store）。
        verifiedWorkers: async (ids, today) =>
          new Set(
            (
              await getServerIdentityVerificationStore().currentWorkRights(
                ids,
                today,
              )
            ).keys(),
          ),
      }),
      // #2524：Worker 最后一次活动满 12 个月后删除证件照（ADR 0021 的
      // 保留规则）。只删照片对象、写删除时刻，不动自拍与核验记录；每个
      // Worker 单独兜异常，候选查询失败也只记日志，不会中断同一轮后面
      // 的规则。与推送 / 自动抢单谁先谁后互不影响。
      identityPhotoPurgeRule({
        store: getServerIdentityVerificationStore(),
        photos: getServerPhotoStore(),
      }),
      // #2759：签证过期后的 workRightsExpired 站内通知（ADR 0023）。门槛
      // 读时判定（currentWorkRights 不含过期记录，#2756），本规则只负责
      // 提醒重新提交。先发通知、成功后条件写标记（发送失败不写标记，
      // 失败者下一轮重试）；advanceToNow 在 exclusive("advance") 锁内
      // 顺序跑规则，多实例不会并发重复发。notifier 用 getServerNotifier()
      // ——workRightsExpired 只发站内通知，不挂短信出口。
      workRightsExpiryRule({
        store: getServerIdentityVerificationStore(),
        notifier: getServerNotifier(),
      }),
      // #1956：暂停通知规则排在自动抢单之前（见上）。notifier 与
      // autoGrabRule 共用同一个 SmsNotifier（autoGrabPaused 站内通知一条
      // 出口）；settle 懒取组装结果（写法同 paymentReconcileRule），资格
      // 判定走 getReliability。
      autoGrabPauseRule({
        repo: getServerRepository(),
        notifier,
        settle: () => assembled,
      }),
      // #2000：自动抢单排最后（见上）。notifier 与 createMarketplace 的
      // notifier: 共用同一个 SmsNotifier（autoGrabbed 站内通知 + 短信一条
      // 出口）；settle 懒取组装结果（写法同 paymentReconcileRule），成交
      // 走手动 Grab 同一个 grab。
      autoGrabRule({
        repo: getServerRepository(),
        notifier,
        settle: () => assembled,
        // #2568、#2756：核验或工作权利没通过的 Worker 不自动派（Auto-Grab
        // 直接调 grab、不经命令层门槛）。#2758 起改注 workRights：keys
        // 仍是核验名单（currentWorkRights 的口径已含身份核验），另带签证
        // 到期日，规则用它跳过 Time Window 晚于到期日的 Job。懒取 store
        // （写法同上面的推送规则），原样返回 Map、不做副本。
        workRights: (ids, today) =>
          getServerIdentityVerificationStore().currentWorkRights(ids, today),
      }),
    ],
  });
  // #693：只在 Fake 网关（#1452 起只有 Vitest 的 PAYMENT_GATEWAY=fake）包
  // withInstantPayment 模拟支付 webhook，发布后立即确认。Stripe 网关（dev
  // 和生产）不包——由 payments.stripe.webhook 推进（dev 靠 stripe listen
  // 转发回调）；收款配置不合格时发布入口已按
  // checkPaymentCollectionForPublish 返回 503，不会走到这里。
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
      // 质保期 Dispute 说明所附照片的上传（#1334）：与 marketplace 共用
      // 同一个照片存储（S3）。
      photos: getServerPhotoStore(),
      // #2823 拆 2/3：Claim 四步的站内通知（PostgresNotifier 落库，
      // 不发短信）
      notifier: getServerNotifier(),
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

let identityVerificationStoreSingleton: IdentityVerificationStore | undefined;

/**
 * IdentityVerificationStore 的服务端单例（#2530）：Postgres 适配器，与
 * Repository 共享 getServerPool 的同一个连接池；写法同
 * getServerDisputeStore。命令层接入由 #2514（Worker 提交）与 #2517
 * （Operator 审核）接上。
 */
export function getServerIdentityVerificationStore(): IdentityVerificationStore {
  if (identityVerificationStoreSingleton === undefined) {
    identityVerificationStoreSingleton = new PostgresIdentityVerificationStore(
      getServerPool(),
    );
  }
  return identityVerificationStoreSingleton;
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
      // #1781：Dispute 通知走站内（PostgresNotifier 落库，不发短信）
      notifier: getServerNotifier(),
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
 * Stripe 收款配置判定：读齐 4 个 STRIPE_*（去掉首尾空白，空串当没配）交给
 * evaluateStripeCollection。#1452：dev 视同已放行测试密钥（dev 本来就只
 * 允许测试 key，启动判定拒绝正式 key）；生产的放行开关只认严格等于
 * "true"（"1"、"TRUE"、空白都不放行，#1118 人的拍板）。
 */
function evaluateCollection() {
  return evaluateStripeCollection({
    secret: readStripeEnv("STRIPE_SECRET_KEY"),
    publishable: readStripeEnv("STRIPE_PUBLISHABLE_KEY"),
    webhookSecret: readStripeEnv("STRIPE_WEBHOOK_SECRET"),
    allowTestKeys:
      !isProduction() || readStripeEnv("STRIPE_ALLOW_TEST_KEYS") === "true",
  });
}

/**
 * 收款（发布 Job 时创建 PaymentIntent）是否可用（#1010；#1179 起按
 * evaluateStripeCollection 判定；#1452 起看网关而不看环境）：Fake 网关
 * （Vitest）恒可用（加 withInstantPayment）；Stripe 网关在 dev 和生产都要求
 * 两个密钥都配、前缀模式一致、还要配了 STRIPE_WEBHOOK_SECRET，测试密钥在
 * dev 视同放行、生产要 STRIPE_ALLOW_TEST_KEYS=true 显式放行。
 * 发布页 loader 据此决定确认步骤要不要藏付款按钮；publish 走不走 503
 * 用 checkPaymentCollectionForPublish（告警只在发布路径发）。
 */
export function isPaymentCollectionAvailable(): boolean {
  if (usesFakePaymentGateway()) {
    return true;
  }
  return evaluateCollection().available;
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
  if (usesFakePaymentGateway()) {
    return { available: true, testMode: true };
  }
  const result = evaluateCollection();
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
  if (usesFakePaymentGateway()) {
    return true;
  }
  const result = evaluateCollection();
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
