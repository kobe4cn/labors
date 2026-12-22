import { existsSync } from "node:fs";

/**
 * 抢单页地图的 LINZ Basemaps 底图 key（#2573，ADR 0020）。
 *
 * 和 LINZ_API_KEY 不是同一个 key：那个是数据服务 key，只给重新生成 suburb
 * 数据用，不能拿来取底图。底图 key 是浏览器可见、绑定域名的公开 key，按
 * STRIPE_PUBLISHABLE_KEY 的先例走普通环境变量、不进 Secrets Manager。
 *
 * 可选（写法同 app/sms/sms-sender.server.ts 的 AWS_SMS_ORIGINATION_IDENTITY）：
 * 没配、空串、只有空白都返回 null，不拒绝启动，也不进
 * app/config/external-services.ts 的必填名单——没配时地图降级由调用方处理。
 *
 * 每次调用才读 process.env、不缓存：模块顶层读的话 build 时的静态执行就会
 * 读到构建机的环境，改了 env 也要重启才生效。key 不写日志。
 */
export function readBasemapKey(): string | null {
  // Vite dev 不把非 VITE_ 前缀的变量放进 process.env，本地开发从 .env 读
  //（写法同 app/address/address-lookup.server.ts）。只在 undefined 时读：
  // 测试或部署把值设成 "" 时不能被本地 .env 覆盖。
  if (process.env.LINZ_BASEMAPS_API_KEY === undefined && existsSync(".env")) {
    process.loadEnvFile(".env");
  }
  const key = process.env.LINZ_BASEMAPS_API_KEY?.trim() ?? "";
  return key === "" ? null : key;
}
