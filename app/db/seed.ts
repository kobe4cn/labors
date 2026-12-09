// 种子数据（#74 建，#91 收口，#114 走统一号码规范化）：建浏览器验收用的
// 测试账号，幂等（按 id 跳过已存在的）。手机号与浏览器验收一节一致；
// operator 只能在这里建，/login 的 verifyCode 会拒绝自助注册成 operator
// （#7 的决定）。只依赖 Repository 接口（ADR 0005），连库与收尾由 CLI
// （seed-cli.ts）负责，本模块不在顶层连库——测试一 import 就会写库。
import { normalizePhone } from "../auth/otp";
import type { Repository, UserRole } from "../core/ports";

import { isProduction } from "../env.server";

export type SeedAccount = { id: string; phone: string; role: UserRole };

// 固定 id 与 app/i18n/index.ts 的预置用户文案键对应。
export const ACCOUNTS: SeedAccount[] = [
  { id: "requester-1", phone: "+64210000001", role: "requester" },
  { id: "worker-1", phone: "+64210000002", role: "worker" },
  { id: "worker-2", phone: "+64210000003", role: "worker" },
  { id: "operator-1", phone: "+64210000004", role: "operator" },
];

export async function seed(
  repo: Repository,
  accounts: SeedAccount[] = ACCOUNTS,
): Promise<void> {
  if (isProduction()) {
    // 错误信息只说原因，不带 DATABASE_URL 等配置值。
    throw new Error(
      "生产环境禁止运行 seed：会创建固定手机号的测试账号（含 operator）",
    );
  }
  // 号码统一过 normalizePhone（#114）：与发码 / 验码同一套规则，本地
  // 写法也落到同一个 E.164 用户上。全部先校验再写库：源数据写错时
  // 整批失败，不留半截种子数据。
  const normalized = accounts.map((account) => {
    const phone = normalizePhone(account.phone);
    if (phone === undefined) {
      // 错误信息只报账号 id，不带手机号（日志只露后 3 位的约定）。
      throw new Error(`种子账号 ${account.id} 的手机号不合法`);
    }
    return { ...account, phone };
  });
  for (const account of normalized) {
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
}
