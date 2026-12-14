// 开发环境浏览器验收的取码（#1453，#1355 拆）。短信那张票（#1454）删掉
// ConsoleSmsSender 之后，dev 服务不再把验证码打印到日志，PROJECT.md
// 「浏览器验收」改为用这里取码——做法同 e2e/support/login.ts（#1302 的更正
// 评论）：在调用方的进程里直接调 createOtpService 发码，走同一个 Repository、
// 同一套校验和限频、同一个 SESSION_SECRET 派生的 HMAC 密钥（脚本和 dev 服务
// 在同一个目录下运行、读同一份环境变量，哈希一致），浏览器只提交
// intent=verify 的原生表单，走的仍是真实的 /login action。不调短信接口，
// 也不改登录逻辑。
//
// 明文验证码经 CLI 的 stdout 交出来，所以只给开发环境用：生产环境由
// dev-login-code-cli.ts 在连库之前拒绝运行。短信出口是这里内联的捕获式
// SmsSender，不引用 core/fakes（scripts/ 的正式代码受
// app/no-fakes-in-production.test.ts 约束）。
import type { Repository, SmsSender } from "../app/core/ports";
import { createOtpService } from "../app/auth/otp-service";

export type IssueLoginCodeResult =
  | { ok: true; code: string }
  | { ok: false; reason: "invalid_phone" | "too_soon" };

/**
 * 给手机号发一次验证码并返回明文码。校验、60 秒限频、挑战落库都在
 * createOtpService 里，这里不另写一份；失败原因原样带出，此时没有写挑战。
 * `now` 默认读系统时钟：挑战的有效期要从真实当前时刻起算，测试里注入。
 * `phone` 按不可信输入处理（类型就是 unknown，同 normalizePhone）：非字符串、
 * 控制字符、非 ASCII 近形字符等一律 invalid_phone，不抛错。
 */
export async function issueLoginCode(
  repo: Repository,
  phone: unknown,
  now: () => Date = () => new Date(),
): Promise<IssueLoginCodeResult> {
  // requestCode 的参数类型是 string（路由层已把表单值收成字符串）；非字符串
  // 按 normalizePhone 的同一规则处理：invalid_phone，不抛错、不写挑战。
  if (typeof phone !== "string") {
    return { ok: false, reason: "invalid_phone" };
  }
  let issued: string | undefined;
  const sms: SmsSender = {
    async sendSms(_phone, message) {
      issued = message.match(/(\d{6})/)?.[1];
    },
  };

  const requested = await createOtpService({ repo, clock: { now }, sms }).requestCode(
    phone,
  );
  if (!requested.ok) {
    return { ok: false, reason: requested.reason };
  }
  if (issued === undefined) {
    // 发码成功却没有可交出的明文码：按程序错误处理，不返回缺 code 的 ok。
    throw new Error("发码成功，但短信内容里找不到 6 位验证码");
  }
  return { ok: true, code: issued };
}

/** 用法（stderr 固定文案；不回显任何输入）。 */
export const DEV_LOGIN_CODE_USAGE =
  '用法：npx tsx scripts/dev-login-code-cli.ts "<手机号>"（只传一个参数；手机号带空格时要加引号）';

/** 发码失败的固定文案。失败时不回显输入：手机号可能是恶意输入。 */
const FAILURE_MESSAGES: Record<
  Extract<IssueLoginCodeResult, { ok: false }>["reason"],
  string
> = {
  invalid_phone:
    "手机号不合法：只接受 0 开头的本地号码或 + 开头的 E.164 号码（带空格时要加引号）",
  // 在页面上点「Send code」同样会落一条挑战，即使短信发失败。
  too_soon:
    "发码太频繁：同一手机号 60 秒内只能发一次（在页面上点过「Send code」也算），请等 60 秒后再试",
};

export interface DevLoginCodeOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * 取码 CLI 的一次运行（不碰进程 I/O，CLI 负责把输出写到进程、设退出码）：
 * 成功时 stdout 只有 6 位验证码加换行；参数不是恰好一个、或发码失败时
 * stderr 是固定文案、退出码 1。`issue` 只在参数个数正确后才调用——
 * 用法错误不应该连库。
 */
export async function runDevLoginCode(
  argv: readonly string[],
  issue: (phone: string) => Promise<IssueLoginCodeResult>,
): Promise<DevLoginCodeOutput> {
  if (argv.length !== 1) {
    return { exitCode: 1, stdout: "", stderr: `${DEV_LOGIN_CODE_USAGE}\n` };
  }
  const result = await issue(argv[0]);
  if (result.ok) {
    return { exitCode: 0, stdout: `${result.code}\n`, stderr: "" };
  }
  return { exitCode: 1, stdout: "", stderr: `${FAILURE_MESSAGES[result.reason]}\n` };
}
