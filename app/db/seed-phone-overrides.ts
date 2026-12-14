// 种子账号手机号的环境变量覆盖（#1455，#1302 的 D4）：AWS 短信沙箱只能
// 发给验证过的号码，种子账号默认的虚构号码收不到验证码，所以 npm run
// db:seed 允许在本地 .env 里用 SEED_PHONE_<账号> 逐个换成验证过的号码。
// 只在 seed-cli.ts 里调用：ACCOUNTS 和 seed() 不改，浏览器验收与 e2e
// 照旧用虚构号码。
//
// 号码是个人隐私数据：真实号码只写在本地 .env，不进仓库、日志和报错——
// 不合法、重复时只报变量名（或账号 id），不回显填的号码。
import { normalizePhone } from "../auth/otp";

import type { SeedAccount } from "./seed";

/** 种子账号 id 对应的环境变量名：`worker-1` → `SEED_PHONE_WORKER_1`。 */
export function seedPhoneEnvVar(accountId: string): string {
  return `SEED_PHONE_${accountId.toUpperCase().replace(/-/g, "_")}`;
}

/**
 * 某个账号的覆盖值：没配、空串、只有空白都算没覆盖，返回 undefined（用原
 * 号码）。「算不算配了」只在这里判定，applySeedPhoneOverrides 和 CLI 的
 * 提示共用，免得两处对空白的判断不一致。
 */
export function readSeedPhoneOverride(
  env: Record<string, string | undefined>,
  accountId: string,
): string | undefined {
  const value = env[seedPhoneEnvVar(accountId)];
  return value === undefined || value.trim() === "" ? undefined : value;
}

/** 报错时怎么指代一个账号：被覆盖的写变量名，没被覆盖的写账号 id，都不带号码。 */
function describeForError(entry: ResolvedAccount): string {
  return entry.overridden
    ? seedPhoneEnvVar(entry.account.id)
    : `账号 ${entry.account.id} 的原号码`;
}

type ResolvedAccount = {
  account: SeedAccount;
  /** 规范化之后的号码；原号码本身不合法时是 undefined（留给 seed() 报错）。 */
  phone: string | undefined;
  overridden: boolean;
};

/**
 * 按 SEED_PHONE_<账号> 覆盖种子账号的手机号，返回新数组：覆盖值写成
 * normalizePhone 之后的 E.164（与发码 / 验码同一套规则），没覆盖的账号
 * 原样返回（同一个对象）。不修改入参，也不碰 ACCOUNTS。
 *
 * 抛错两种情况，文案只含变量名 / 账号 id：
 * - 覆盖值不合法（按 normalizePhone 判定）；
 * - 覆盖后有多个账号是同一个号码（包括和没被覆盖的账号的原号码相同）。
 */
export function applySeedPhoneOverrides(
  accounts: readonly SeedAccount[],
  env: Record<string, string | undefined>,
): SeedAccount[] {
  // 逐个算出覆盖后的号码。覆盖值必须过 normalizePhone：手滑写错的号码原样
  // 写进库，之后拿验证过的号码登不进去，却看不出原因。
  const resolved: ResolvedAccount[] = accounts.map((account) => {
    const override = readSeedPhoneOverride(env, account.id);
    if (override === undefined) {
      return { account, phone: normalizePhone(account.phone), overridden: false };
    }
    const phone = normalizePhone(override);
    if (phone === undefined) {
      throw new Error(
        `${seedPhoneEnvVar(account.id)} 不是合法的手机号：只认 0 开头的本地号码或 + 开头的 E.164 号码，改好或删掉这个变量再跑`,
      );
    }
    // 新建对象，不改入参上的那个。
    return { account: { ...account, phone }, phone, overridden: true };
  });

  // 查重放在规范化之后：写法不同、规范化后相同的是同一个号码（021… 与
  // +6421…）。没被覆盖的账号也参与——覆盖成别的账号的原号码，两个种子
  // 账号就会登进同一个用户。
  const firstByPhone = new Map<string, ResolvedAccount>();
  for (const entry of resolved) {
    if (entry.phone === undefined) {
      continue;
    }
    const first = firstByPhone.get(entry.phone);
    if (first !== undefined) {
      throw new Error(
        `${describeForError(first)} 与 ${describeForError(entry)} 是同一个号码：每个种子账号要各用一个号码`,
      );
    }
    firstByPhone.set(entry.phone, entry);
  }
  return resolved.map((entry) => entry.account);
}
