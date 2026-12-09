// npm run db:seed 的 CLI 入口（#91）：环境检查放在连库之前——生产环境
// 直接报错退出，不建连接池、不碰数据库。真正的 seed 逻辑在 seed.ts。
import { isProduction } from "../env.server";

import { closeServerRepository, getServerRepository } from "./repository.server";
import { seed } from "./seed";

if (isProduction()) {
  // PROD 的 stub 在 tsx 下不起作用，生产只会从 NODE_ENV=production 走到这里。
  console.error(
    "生产环境禁止运行 seed：会创建固定手机号的测试账号（含 operator）",
  );
  process.exitCode = 1;
} else {
  try {
    const repo = getServerRepository();
    await seed(repo);
  } catch (error) {
    // 打印 message 即可：seed 与 getServerRepository 的错误信息都不含连接串。
    const message = error instanceof Error ? error.message : String(error);
    console.error(`seed 失败：${message}`);
    process.exitCode = 1;
  } finally {
    await closeServerRepository();
  }
}
