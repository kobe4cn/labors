// 种子数据（#74 建，#91 收口，#114 走统一号码规范化）：建浏览器验收用的
// 测试账号，幂等（按 id 跳过已存在的）；Worker 账号附带资料（#387），
// 否则命令层按可见性过滤后种子 Worker 看不到任何 Job。手机号与浏览器
// 验收一节一致；operator 只能在这里建，/login 的 verifyCode 会拒绝自助
// 注册成 operator（#7 的决定）。只依赖 Repository 接口（ADR 0005），连库
// 与收尾由 CLI（seed-cli.ts）负责，本模块不在顶层连库——测试一 import
// 就会写库。
import { normalizePhone } from "../auth/otp";
import { PRESET_CATEGORIES } from "../core/category";
import { EQUIPMENT_IDS } from "../core/equipment";
import type { OperatorPermission, Repository, UserRole } from "../core/ports";

import { isProduction } from "../env.server";

import { ensureSeedVerified, type SeedIdentity } from "./seed-identity";

export type SeedAccount = {
  id: string;
  phone: string;
  role: UserRole;
  /** Operator 的运营权限（ADR 0006）：只有 role=operator 的账号有意义。 */
  operatorPermission?: OperatorPermission;
};

// 固定 id 与 app/i18n/index.ts 的预置用户文案键对应。operator-1 财务、
// operator-2 普通运营（#179）：权限只能在这里设，没有界面授予入口。
export const ACCOUNTS: SeedAccount[] = [
  { id: "requester-1", phone: "+64210000001", role: "requester" },
  { id: "worker-1", phone: "+64210000002", role: "worker" },
  { id: "worker-2", phone: "+64210000003", role: "worker" },
  {
    id: "operator-1",
    phone: "+64210000004",
    role: "operator",
    operatorPermission: "finance",
  },
  {
    id: "operator-2",
    phone: "+64210000005",
    role: "operator",
    operatorPermission: "general",
  },
];

// 演示 Organization（#1316）：开发与浏览器验收用，requester-1 作为管理员。
// NZBN 仅要求 13 位数字格式（不向外部核验），名字避开 e2e 夹具里的组织名。
// 导出给 seed-demo（#1836）按名字找到它，两边不各写一份名字。
export const DEMO_ORGANIZATION = {
  name: "Demo Organization Ltd",
  nzbn: "9429000000001",
} as const;

export async function seed(
  repo: Repository,
  accounts: SeedAccount[] = ACCOUNTS,
  // 种子 Worker 置成已核验（#2518）：不传时行为不变（无核验记录），
  // InMemory 版 seed 用例与 PG seed 用例（#129）都不传。
  identity?: SeedIdentity,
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
    } else {
      await repo.createUser({
        id: account.id,
        phone: account.phone,
        role: account.role,
        ...(account.operatorPermission === undefined
          ? {}
          : { operatorPermission: account.operatorPermission }),
      });
      console.log(`已创建：${account.id}`);
    }
    // Worker 附带资料（#387，与 smoke / e2e 同形）：全部 Category、全部
    // Equipment、常驻 Ōtāhuhu / Auckland、半径 50km——命令层按可见性
    // 过滤后种子 Worker 才能看到（演示用的）Job。放在「已存在，跳过」
    // 之后执行（worker_profiles 有指向 users 的外键，账号得先在），
    // saveWorkerProfile 是覆盖写、幂等，老开发库重跑 seed 也能补上资料。
    if (account.role === "worker") {
      await repo.saveWorkerProfile({
        userId: account.id,
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
        categoryIds: PRESET_CATEGORIES.map((category) => category.id),
        equipment: [...EQUIPMENT_IDS],
      });
      // 种子 Worker 即演示账号：置成已核验（#2518），#2519 的抢单门槛
      // 上线后演示照常能抢单。放在 saveWorkerProfile 之后——核验记录的
      // worker_id 有指向 users 的外键，账号得先在。
      if (identity !== undefined) {
        await ensureSeedVerified(identity, account.id, new Date());
      }
    }
  }
  // 演示 Organization（#1316）：只在本次种子包含 requester-1 时幂等建立，
  // 避免自定义账号子集调用 seed() 时写入无关组织或触发 users 外键错误。
  if (normalized.some((account) => account.id === "requester-1")) {
    const existingOrgs = await repo.listOrganizationsForUser("requester-1");
    let demoOrg = existingOrgs[0];
    if (demoOrg === undefined) {
      demoOrg = await repo.createOrganizationWithAdmin(
        {
          name: DEMO_ORGANIZATION.name,
          nzbn: DEMO_ORGANIZATION.nzbn,
          createdAt: new Date(),
        },
        "requester-1",
      );
      console.log(
        `已创建演示 Organization：${demoOrg.name}（付款方式页：/requester/organizations/${demoOrg.id}/payment-method）`,
      );
    } else {
      console.log(
        `演示 Organization 已存在，跳过：${demoOrg.name}（付款方式页：/requester/organizations/${demoOrg.id}/payment-method）`,
      );
    }
  }
}
