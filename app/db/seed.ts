// 种子脚本（#74）：建浏览器验收用的测试账号，可重复运行（按 id 跳过已存在的）。
// 手机号与 .sandcastle/PROJECT.md「浏览器验收」一致；operator 只能在这里建，
// /login 的 verifyCode 会拒绝自助注册成 operator（#7 的决定）。
// 注意：本脚本用 tsx 跑，里面没有 import.meta.env，不能 import 读它的模块。
import type { UserRole } from "../core/ports";

import { closeServerRepository, getServerRepository } from "./repository.server";

// 固定 id 与 app/i18n/index.ts 的预置用户文案键对应。
const ACCOUNTS: { id: string; phone: string; role: UserRole }[] = [
  { id: "requester-1", phone: "+64210000001", role: "requester" },
  { id: "worker-1", phone: "+64210000002", role: "worker" },
  { id: "worker-2", phone: "+64210000003", role: "worker" },
  { id: "operator-1", phone: "+64210000004", role: "operator" },
];

const repo = getServerRepository();

try {
  for (const account of ACCOUNTS) {
    // 必须按 id 判断：Postgres 版 createUser 遇到 id 重复抛的是原始数据库错误。
    if (await repo.getUser(account.id)) {
      console.log(`已存在，跳过：${account.id}`);
      continue;
    }
    await repo.createUser({
      id: account.id,
      phone: account.phone,
      role: account.role,
    });
    console.log(`已创建：${account.id}`);
  }
} finally {
  await closeServerRepository();
}
