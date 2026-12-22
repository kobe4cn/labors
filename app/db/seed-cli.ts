// npm run db:seed 的 CLI 入口（#91）：环境检查放在连库之前——生产环境
// 直接报错退出，不建连接池、不碰数据库。真正的 seed 逻辑在 seed.ts。
// SEED_PHONE_* 的手机号覆盖（#1455）同样在连库之前判定：不合法、覆盖后
// 重复时报错退出，不建连接池。
import { startupEnv } from "../config/startup-env.server";
import { isProduction } from "../env.server";

import { closeServerRepository, getServerPool, getServerRepository } from "./repository.server";
import { ACCOUNTS, seed } from "./seed";
import { pgSeedIdentity } from "./seed-identity";
import {
  applySeedPhoneOverrides,
  readSeedPhoneOverride,
} from "./seed-phone-overrides";

if (isProduction()) {
  // PROD 的 stub 在 tsx 下不起作用，生产只会从 NODE_ENV=production 走到这里。
  console.error(
    "生产环境禁止运行 seed：会创建固定手机号的测试账号（含 operator）",
  );
  process.exitCode = 1;
} else {
  try {
    // tsx 不读 .env：写在 .env 里的 SEED_PHONE_* 要经 startupEnv() 才看得到。
    // 必须在 getServerRepository() 之前算——覆盖不合法时不建连接池。
    const env = startupEnv();
    const accounts = applySeedPhoneOverrides(ACCOUNTS, env);
    // 配了覆盖（非空白值，哪怕和原号码相同）就提示一次：seed 按账号 id 跳过
    // 已存在的账号，改不了已建账号的号码。固定文案，不带号码。
    if (ACCOUNTS.some((account) => readSeedPhoneOverride(env, account.id) !== undefined)) {
      console.log("SEED_PHONE_* 只对还没创建的账号生效");
    }
    // 种子 Worker 置成已核验（#2518）：pool 与 getServerRepository 共用
    // 同一个单例，closeServerRepository 一并收尾。
    await seed(getServerRepository(), accounts, pgSeedIdentity(getServerPool()));
  } catch (error) {
    // 打印 message 即可：seed 与 getServerRepository 的错误信息都不含连接串，
    // 手机号覆盖的报错只写变量名、不回显号码。
    const message = error instanceof Error ? error.message : String(error);
    console.error(`seed 失败：${message}`);
    process.exitCode = 1;
  } finally {
    await closeServerRepository();
  }
}
