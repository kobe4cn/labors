// npm run db:seed-demo 的 CLI 入口：环境检查放在连库之前，写法同 seed-cli.ts。
// 真正的逻辑在 seed-demo.ts。
import { isProduction } from "../env.server";
import { getServerPhotoStore } from "../photos/photo-store.server";

import { closeServerRepository, getServerRepository } from "./repository.server";
import { DEMO_MEMBER, seedDemo } from "./seed-demo";

if (isProduction()) {
  console.error("生产环境禁止运行演示数据脚本：会写入虚构的 Job 和账本");
  process.exitCode = 1;
} else {
  try {
    const result = await seedDemo(getServerRepository(), getServerPhotoStore());
    console.log(
      [
        result.skipped
          ? "演示 Job 已存在，跳过"
          : `已创建 ${result.created} 张演示 Job（requester-1 名下）`,
        result.orgJobCreated
          ? `Organization 演示单已新建（Member 账号 ${DEMO_MEMBER.phone}）`
          : "Organization 演示单已存在，跳过",
        result.abandonedJobCreated
          ? "放弃单已新建"
          : "放弃单已存在，跳过",
      ].join("；"),
    );
  } catch (error) {
    // 只打印 message：错误信息不含连接串。
    const message = error instanceof Error ? error.message : String(error);
    console.error(`演示数据写入失败：${message}`);
    process.exitCode = 1;
  } finally {
    await closeServerRepository();
  }
}
