// 服务端 Marketplace 组装（#168）：页面 action 统一从这里拿 Marketplace。
// 依赖全部来自注入的 ports（ADR 0005）：时钟读系统时间、Repository 与照片
// 存储用各自的服务端单例、通知走 PostgreSQL 持久化（#538）、#647 起
// marketplace 的通知渠道包一层短信组合（站内照常 + newJobAvailable 发
// 短信）、短信统一走 getServerSmsSender（#668：生产 AWS、开发打印到
// 日志、缺配置组装即报错），Service Fee 按 Job 的 Category
// 快照费率算。
// #356：Warranty Claim 的 Postgres store 与 5 个工作日超时规则也在这里
// 接线；#423：Dispute 的 Postgres store 与 Disputes 门面同样在这里接线
// （命令层在 #424）；#393：#391 的 Job 过期规则注入 dueRules，
// advanceToNow 会真正处理 Job 过期；#826：#825 的新 Job 推送规则也注入
// dueRules，advanceToNow 会推送新发布的 Job。
// 顶层不建实例：路由模块在 `npm run build` 时会被静态执行（collect
// exports），顶层组装会在构建期就建出数据库连接等副作用（写法同
// app/db/repository.server.ts）——store、claims 两个单例都必须懒加载。
import { PostgresWarrantyClaimStore } from "../db/postgres-warranty-claim-store";
import { PostgresDisputeStore } from "../db/postgres-dispute-store";
import { PostgresNotifier } from "../db/postgres-notifier";
import { getServerPool, getServerRepository } from "../db/repository.server";
import { isProduction } from "../env.server";
import { getServerPhotoStore } from "../photos/photo-store.server";
import { getServerSmsSender } from "../sms/sms-sender.server";
import type { Notifier, PaymentGateway } from "./ports";
import { FakePaymentGateway } from "./fakes";
import { withInstantPayment } from "./fakes/instant-payment";
import { createDisputes, type Disputes, type DisputeStore } from "./dispute";
import { jobExpiryRule } from "./job-expiry";
import { createMarketplace, type Marketplace } from "./marketplace";
import { newJobPushRule } from "./new-job-push-rule";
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
 * 生产环境的支付网关是惰性的（#235，#49 人的决定 A1）：组装 Marketplace
 * 不抛错（grab 等不动钱的命令在生产可用），但动钱的方法（charge /
 * payout / 收款三方法）一旦被调用就抛「支付网关尚未接入」——真实支付
 * 未接（#5），静默回退到 fake 会把
 * 动钱的路径跑在假网关上。支付入口的显隐仍由 isPaymentGatewayAvailable
 * 判断，路由不靠这条错误文案。
 */
function serverPaymentGateway(): PaymentGateway {
  if (isProduction()) {
    const unavailable = (): Promise<never> =>
      Promise.reject(
        new Error("支付网关尚未接入：真实网关接入前，生产环境不能收款或打款"),
      );
    // #515 给端口加了收款三方法；Stripe 适配器还没接线（#23 子票 6），
    // 生产环境一律保持「尚未接入」
    return {
      charge: unavailable,
      payout: unavailable,
      createPaymentIntent: unavailable,
      getPaymentIntent: unavailable,
      refund: unavailable,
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
  // （站内照常写入，newJobAvailable 再发短信）。sms 统一来自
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
  });
  const assembled = createMarketplace({
    clock: serverClock,
    repo: getServerRepository(),
    payments: serverPaymentGateway(),
    notifier,
    sms,
    photos: getServerPhotoStore(),
    // #587：rateAssignment 判断 disputed 的单是否结案要读 Dispute 记录，
    // 与 getServerDisputes 共享同一个 Postgres store 单例（函数声明提升，
    // 定义在下方）。
    disputes: getServerDisputeStore(),
    // #355 的 5 个工作日超时规则注入生产（#356）、#758 的另派返修单
    // 5 个工作日超时规则、#333 的 Recovery 90 天
    // 滞留规则、#391 的 Job 过期规则（#393 接线）、#825 的新 Job 推送
    // 规则（#826 接线）：都在 advanceToNow 的
    // exclusive("advance") 锁里执行，规则内部不能再包 repo.exclusive。
    // store 与 getServerWarrantyClaims 用同一个单例，repo 与
    // getServerRepository 共享账本。五条规则读写的数据互不重叠（Warranty
    // 两条超时分别只碰 open / accepted 的 Claim 与 assigned 的返修单），
    // 推送规则排末尾、Job 过期规则在它之前：同一轮里到 Time Window 的
    // Job 先 expired，推送规则只认 open，不会推出刚过期的 Job。推送不在
    // 发布请求里同步执行（#649 的决定），只在调度轮里跑。
    dueRules: [
      warrantyClaimTimeoutRule({ store: getServerWarrantyClaimStore() }),
      warrantyRepairTimeoutRule({ store: getServerWarrantyClaimStore() }),
      recoveryStaleRule({ repo: getServerRepository(), store: getServerWarrantyClaimStore() }),
      jobExpiryRule({ repo: getServerRepository() }),
      newJobPushRule({ repo: getServerRepository(), notifier, clock: serverClock }),
    ],
  });
  // #693：只在非生产（Fake 网关那一支）包 withInstantPayment 模拟支付
  // webhook，发布后立即确认。生产那一支不包——真实网关下由 webhook 推进
  // （网关不可用时路由已按 isPaymentGatewayAvailable 返回 503）。
  singleton = isProduction() ? assembled : withInstantPayment(assembled);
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

/**
 * 在线支付是否已接入：真实网关接入前（#5）生产环境没有可用网关（上面
 * serverPaymentGateway 是惰性的，charge / payout 会抛「支付网关尚未
 * 接入」），路由据此隐藏支付入口而不是让 POST 500。判断留在网关工厂这
 * 一层，路由不读环境（conventions：NODE_ENV 只在 env.server.ts）；接入
 * 真实网关后改成按配置判断。
 */
export function isPaymentGatewayAvailable(): boolean {
  return !isProduction();
}
