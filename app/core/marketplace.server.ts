// 服务端 Marketplace 组装（#168）：页面 action 统一从这里拿 Marketplace。
// 依赖全部来自注入的 ports（ADR 0005）：时钟读系统时间、Repository 与照片
// 存储用各自的服务端单例、通知 / 翻译 / 短信用 fake（真实渠道未接），
// Service Fee 用占位费率（./service-fee）。
// 顶层不建实例：路由模块在 `npm run build` 时会被静态执行（collect
// exports），顶层组装会在构建期就建出数据库连接等副作用（写法同
// app/db/repository.server.ts）。
import { ConsoleSmsSender } from "../auth/otp.server";
import { getServerRepository } from "../db/repository.server";
import { isProduction } from "../env.server";
import { getServerPhotoStore } from "../photos/photo-store.server";
import type { PaymentGateway } from "./ports";
import { FakeNotifier, FakePaymentGateway, FakeTranslator } from "./fakes";
import { createMarketplace, type Marketplace } from "./marketplace";
import { PLACEHOLDER_SERVICE_FEE_POLICY } from "./service-fee";

/**
 * 生产环境的支付网关是惰性的（#235，#49 人的决定 A1）：组装 Marketplace
 * 不抛错（grab 等不动钱的命令在生产可用），但 charge / payout 一旦被调用
 * 就抛「支付网关尚未接入」——真实支付未接（#5），静默回退到 fake 会把
 * 动钱的路径跑在假网关上。支付入口的显隐仍由 isPaymentGatewayAvailable
 * 判断，路由不靠这条错误文案。
 */
function serverPaymentGateway(): PaymentGateway {
  if (isProduction()) {
    const unavailable = (): Promise<{ reference: string }> =>
      Promise.reject(
        new Error("支付网关尚未接入：真实网关接入前，生产环境不能收款或打款"),
      );
    return { charge: unavailable, payout: unavailable };
  }
  return new FakePaymentGateway();
}

let singleton: Marketplace | undefined;

export function getServerMarketplace(): Marketplace {
  if (singleton) {
    return singleton;
  }
  singleton = createMarketplace({
    clock: { now: () => new Date() },
    repo: getServerRepository(),
    payments: serverPaymentGateway(),
    notifier: new FakeNotifier(),
    translator: new FakeTranslator(),
    sms: new ConsoleSmsSender(),
    photos: getServerPhotoStore(),
    serviceFeePolicy: PLACEHOLDER_SERVICE_FEE_POLICY,
  });
  return singleton;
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
