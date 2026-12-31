// 建 Operator 的内部命令核心逻辑（#1709，父票 #1421）：纯函数，不碰进程
// I/O——CLI 入口、构建产物、runbook 与登录 e2e 由后续子票接上。权限只能由
// 种子或内部脚本设置（ADR 0006），本模块就是那个内部入口，不判
// isProduction()：它就是给生产用的。输出与报错都不带手机号和显示名
//（ADR 0013：日志与输出不露姓名，手机号只露后 3 位），报错一律固定文案、
// 不回显任何参数——参数可能来自不受信的终端输入。
import { normalizePhone } from "../auth/otp";
import { parseDisplayName } from "../core/display-name";
import {
  isOperatorPermission,
  PhoneAlreadyRegisteredError,
} from "../core/ports";
import type { UserRepository } from "../core/ports";

/** 用法（stderr 固定文案；不回显任何输入）。 */
export const OPERATOR_CREATE_USAGE =
  "用法：operator-create <手机号> <显示名> <finance|general>（恰好三个参数）";

/** 失败的固定文案；不回显输入，手机号与显示名都按不受信输入处理。 */
const FAILURE_MESSAGES = {
  invalidPhone: "手机号不合法：只接受 0 开头的本地号码或 + 开头的 E.164 号码",
  invalidPermission: "运营权限不合法：只接受 finance 或 general",
  invalidDisplayName: "显示名不合法：含不可见字符，或超过 80 个字符",
  missingDisplayName: "显示名必填：不能为空或只有空白",
  phoneTaken: "该手机号已注册：一个手机号只对应一个账号（任意角色）",
} as const;

export interface OperatorCreateOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function failure(message: string): OperatorCreateOutput {
  return { exitCode: 1, stdout: "", stderr: `${message}\n` };
}

/**
 * 建 Operator 命令的一次运行（不碰进程 I/O，CLI 负责把输出写到进程、设
 * 退出码）：参数依次为手机号、显示名、运营权限。成功时 stdout 只含 user id
 * 与权限；输入非法或号码已被任意角色占用时 stderr 是固定文案、退出码 1，
 * 不会写库。顺序：参数个数 → normalizePhone → 权限精确匹配（不做大小写 /
 * 空白转换）→ 显示名（必填）→ 查号 → createUser；全部校验通过才碰仓库。
 * 未知异常原样抛给调用方（CLI 统一兜底），不输出 error.message。
 */
export async function runOperatorCreate(
  argv: readonly unknown[],
  repo: UserRepository,
): Promise<OperatorCreateOutput> {
  // 先校验完全部输入，再碰仓库：恶意输入不能留下半条记录。
  if (argv.length !== 3) {
    return failure(OPERATOR_CREATE_USAGE);
  }
  const phone = normalizePhone(argv[0]);
  if (phone === undefined) {
    return failure(FAILURE_MESSAGES.invalidPhone);
  }
  const permission = argv[2];
  if (!isOperatorPermission(permission)) {
    // 精确匹配小写白名单：Finance、" finance"、admin 等一律拒绝，不转换。
    return failure(FAILURE_MESSAGES.invalidPermission);
  }
  const parsedName = parseDisplayName(argv[1]);
  // 纯空白（blank，#3696）与空串一样按「必填」报：本命令要求显示名必填
  // （票面参数列了显示名），放在 "error" in 之前，避免掉进 invalidDisplayName。
  if ("error" in parsedName && parsedName.error === "blank") {
    return failure(FAILURE_MESSAGES.missingDisplayName);
  }
  if ("error" in parsedName) {
    return failure(FAILURE_MESSAGES.invalidDisplayName);
  }
  if (parsedName.value === null) {
    // 走到这里 null 的只有空串 ""：同样按「必填」报。
    return failure(FAILURE_MESSAGES.missingDisplayName);
  }

  // 号码被任何角色占用都拒绝：一个手机号只对应一个账号（ports.ts 的约定）。
  const existing = await repo.getUserByPhone(phone);
  if (existing !== undefined) {
    return failure(FAILURE_MESSAGES.phoneTaken);
  }

  // displayName 与 role / operatorPermission 在同一次 createUser 落库：
  // 不先建再改名，两次写没有事务，第二步失败会留半条记录。
  try {
    const user = await repo.createUser({
      phone,
      role: "operator",
      operatorPermission: permission,
      displayName: parsedName.value,
    });
    // 成功输出只带 user id 与权限：id 是仓库生成的、权限是白名单里精确
    // 匹配过的值，都不是不受信输入。
    return {
      exitCode: 0,
      stdout: `已创建 Operator：id=${user.id} 权限=${permission}\n`,
      stderr: "",
    };
  } catch (error) {
    // 先查后插在并发下会漏：唯一约束兜底同样转成这条固定文案，不冒成 5xx。
    if (error instanceof PhoneAlreadyRegisteredError) {
      return failure(FAILURE_MESSAGES.phoneTaken);
    }
    // PG 错误的 message 可能带查询参数（含手机号）：未知异常交给调用方。
    throw error;
  }
}
