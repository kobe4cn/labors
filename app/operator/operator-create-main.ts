// npm run operator:create 的命令主体（#1710，父票 #1421）：把 #1709 的
// runOperatorCreate 接到可注入的 I/O 依赖上，进程接线在
// app/operator-create-cli.ts，打包与直跑见 vite.scheduler.config.ts。
// 未知异常（连不上库、约束报错）的兜底不照 scheduler-health-cli 的 catch
// 打 error.message——PG 错误的 message / detail 可能带查询参数（含手机号，
// #1709 的验收），这里只往 stderr 写一条固定文案、退出码 1，排查按
// docs/runbook.md「创建第一个运营账号（#1710）」。
import type { UserRepository } from "../core/ports";

import { runOperatorCreate } from "./create-operator";

/** 未知异常兜底的固定 stderr 文案：不回显 error.message、stack、PG detail。 */
export const OPERATOR_CREATE_UNEXPECTED_FAILURE =
  "创建 Operator 失败：数据库操作出错（请检查 DATABASE_URL 与数据库连接后重试）\n";

/** mainOperatorCreate 注入的进程 I/O 与数据库依赖（测试换假实现）。 */
export interface OperatorCreateMainDeps {
  getRepo(): UserRepository;
  close(): Promise<void>;
  out(s: string): void;
  err(s: string): void;
}

/**
 * 建 Operator 命令的一次运行：getRepo → runOperatorCreate → 把 stdout /
 * stderr 原样写出，返回退出码（调用方设 process.exitCode，本函数不碰
 * 进程）。getRepo、runOperatorCreate、写出任何一个抛错都落同一条固定
 * 文案；finally 里 close() 也包住——关池失败的报错可能带连接串（含
 * 密码），吞掉、不外抛成未捕获的 rejection，也不改变退出码。空串不写：
 * runOperatorCreate 的契约是两个流各只写一边。
 */
export async function mainOperatorCreate(
  argv: readonly unknown[],
  deps: OperatorCreateMainDeps,
): Promise<number> {
  let exitCode = 1;
  try {
    const output = await runOperatorCreate(argv, deps.getRepo());
    if (output.stdout !== "") {
      deps.out(output.stdout);
    }
    if (output.stderr !== "") {
      deps.err(output.stderr);
    }
    exitCode = output.exitCode;
  } catch {
    // 不绑定 error：message / stack / PG detail 都可能带手机号，一律不写。
    deps.err(OPERATOR_CREATE_UNEXPECTED_FAILURE);
    exitCode = 1;
  } finally {
    try {
      await deps.close();
    } catch {
      // 退出码以业务结果为准；原因按 runbook 排查，不打到 stderr。
    }
  }
  return exitCode;
}
