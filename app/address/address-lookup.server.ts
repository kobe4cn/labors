import { existsSync } from "node:fs";

import { parseApiBaseUrl } from "../config/api-base-url";
import type { AddressLookup } from "../core/ports";
import { createAddressFinderLookup } from "./addressfinder.server";

/**
 * 服务端地址补全出口单例（#828，ADR 0011）：页面统一从这里拿
 * AddressLookup。ADDRESSFINDER_KEY / ADDRESSFINDER_SECRET 要么全配
 * （AddressFinder 适配器）、要么全不配（「不可用」实现，发布页退回
 * 手动输入）。「不可用」是唯一允许的生产缺配置状态：开发和生产都
 * 不抛错（ADR 0011 对 PROJECT.md「生产环境缺配置就失败」的例外）；
 * 只配一部分是配置错误，开发和生产都抛错，早暴露。
 *
 * 可选的 ADDRESSFINDER_API_BASE（#1358，#1302 的 E2）是上游地址：两个
 * 凭据都配了才读它，不参与「全配 / 全不配」的判定。不配用官方地址；
 * 配了必须过 parseApiBaseUrl（app/config/api-base-url.ts），开发和生产
 * 都一样，不合规就在这里抛错——带密钥的请求不能发到没校验过的地址
 * （先例：app/core/marketplace.server.ts 的 STRIPE_API_BASE）。
 *
 * 顶层不读环境变量、不建实例：路由模块在 `npm run build` 时会被静态
 * 执行（collect exports），此时读 env 会把构建环境当运行环境
 * （写法同 app/sms/sms-sender.server.ts）。
 */

export const ADDRESS_LOOKUP_ENV_VARS = [
  "ADDRESSFINDER_KEY",
  "ADDRESSFINDER_SECRET",
] as const;

/**
 * 「不可用」实现：没配 Key 时用，两个方法都返回 { ok: false }。
 * 放在这里而不是 core/fakes——正式代码允许引用它（fakes 只给测试，
 * app/no-fakes-in-production.test.ts 守着）。
 */
export const unavailableAddressLookup: AddressLookup = {
  async suggest() {
    return { ok: false };
  },
  async details() {
    return { ok: false };
  },
};

let singleton: AddressLookup | undefined;

// Vite dev 不把非 VITE_ 前缀的变量放进 process.env，本地开发从 .env 读
//（写法同 sms-sender.server.ts）。只在 undefined 时读：测试把值 stub
// 成 "" 时不能被本地 .env 覆盖。
function readAddressEnv(): void {
  if (
    ADDRESS_LOOKUP_ENV_VARS.some((name) => process.env[name] === undefined) &&
    existsSync(".env")
  ) {
    process.loadEnvFile(".env");
  }
}

// 空字符串和只有空白（空格、TAB 等）都按「没配」算：读值时统一 trim，
// 值前后带空白时用 trim 后的值构造（#795 同款，防 .env 里手滑多敲
// 空格把凭据弄成「配了一半」或带空格的值）。
function trimAddressEnv(
  name: (typeof ADDRESS_LOOKUP_ENV_VARS)[number],
): string | undefined {
  const value = process.env[name];
  return value === undefined ? undefined : value.trim();
}

// 上游地址 ADDRESSFINDER_API_BASE 不在 ADDRESS_LOOKUP_ENV_VARS 里（那个
// 列表决定「全配 / 全不配」），只在两个凭据都配了时读。和凭据一样先去
// 首尾空白、只有空白按没配：parseApiBaseUrl 只把 undefined 和空串当没配，
// 原样传一个带空白的合法地址会抛错。
function trimAddressApiBaseEnv(): string | undefined {
  const value = process.env.ADDRESSFINDER_API_BASE?.trim();
  return value === undefined || value === "" ? undefined : value;
}

export function getServerAddressLookup(): AddressLookup {
  if (singleton !== undefined) {
    return singleton;
  }
  readAddressEnv();
  const key = trimAddressEnv("ADDRESSFINDER_KEY");
  const secret = trimAddressEnv("ADDRESSFINDER_SECRET");
  // 报错只列变量名，不带任何变量的值（凭据不进日志）。
  const missing = ADDRESS_LOOKUP_ENV_VARS.filter((name) => !trimAddressEnv(name));
  if (key && secret) {
    singleton = createAddressFinderLookup({
      key,
      secret,
      // 报错只写变量名和规则，不拼接值（parseApiBaseUrl 的约定）。
      apiBase: parseApiBaseUrl(
        "ADDRESSFINDER_API_BASE",
        trimAddressApiBaseEnv(),
      ),
    });
  } else if (missing.length === ADDRESS_LOOKUP_ENV_VARS.length) {
    // 全不配：功能关闭，开发和生产都照常发布（ADR 0011 的例外）。
    singleton = unavailableAddressLookup;
  } else {
    throw new Error(
      `ADDRESSFINDER_* 环境变量只配了一部分，缺：${missing.join(", ")}。两个要么全配（${ADDRESS_LOOKUP_ENV_VARS.join("、")}，地址自动补全），要么全不配（发布页退回手动输入）`,
    );
  }
  return singleton;
}

/** 两个变量都配了（trim 后非空）才算已配置：发布页用它决定是否启用补全。 */
export function isAddressLookupConfigured(): boolean {
  readAddressEnv();
  return ADDRESS_LOOKUP_ENV_VARS.every((name) => Boolean(trimAddressEnv(name)));
}

/** 测试用：清掉单例，下次重新读 env 组装。 */
export function closeServerAddressLookup(): void {
  singleton = undefined;
}
