// dev 专用：让指定手机号 Worker 当前这条带未来到期日的 Ban 立刻到期
// （#2073）。服务端判定 Ban 到期用墙钟（serverClock，无可替换的时钟端口），
// e2e 拨不了服务端时钟，Operator 界面能设的最早到期日又是明天；流程 2 要
// 走 Operator「Workers」表单下 Ban，只能改数据让判定越过到期日（人在票上
// 的决定：方案 E——不动时钟、不加 HTTP 路由）。
//
// worker_ban_events 只允许追加（迁移 0073 的触发器，GLOSSARY「Ban」的审计
// 记录）：不改、不删旧事件，在一个事务里确认该 Worker 最新一条事件是带
// 未来到期日的 ban 之后，追加一条 expires_at 已过去的新事件——当前状态由
// 最后一条事件推出（app/core/worker-ban-state.ts 的 activeBanFromEvents），
// 效果等于这条 Ban 已到期。只碰这一个 Worker，不影响共用同一个库的其他
// 用例。与 banWorker 用同一把 advisory lock（postgres-repository.ts 导出的
// WORKER_BAN_LOCK_NAMESPACE）：读最后一条事件到插入之间不被命令层插进来。
// 只给开发 / e2e 用：生产环境拒绝运行（见 dev-expire-ban-cli.ts）。
import type { Pool } from "pg";

import { normalizePhone } from "../app/auth/otp";
import { WORKER_BAN_LOCK_NAMESPACE } from "../app/db/postgres-repository";

/** 用法（stderr 固定文案；不回显任何输入）。 */
export const DEV_EXPIRE_BAN_USAGE =
  '用法：npx tsx scripts/dev-expire-ban-cli.ts "<手机号>"（只传一个参数；手机号带空格时要加引号）';

export type ExpireLatestBanResult =
  | { ok: true; /** 新追加的那条事件的 seq。 */ seq: number }
  | {
      ok: false;
      reason: "invalid_phone" | "no_worker" | "no_active_expiring_ban";
    };

/** 失败的固定文案。失败时不回显输入：手机号可能是恶意输入。 */
const FAILURE_MESSAGES: Record<
  Exclude<ExpireLatestBanResult, { ok: true }>["reason"],
  string
> = {
  invalid_phone:
    "手机号不合法：只接受 0 开头的本地号码或 + 开头的 E.164 号码（带空格时要加引号）",
  no_worker:
    "该手机号没有已注册的 Worker：本脚本只让 Worker 的 Ban 到期（未注册或其他角色都不行）",
  no_active_expiring_ban:
    "没有可到期的 Ban：该 Worker 最新一条事件不是带未来到期日的 ban（没 Ban 过、已到期、不带到期日或已解除都不行）",
};

/** 成功时 stdout 的一行（seq 是新追加事件的序号，不回显手机号）。 */
export function expireBanSuccessMessage(seq: number): string {
  return `已让这条 Ban 到期（追加事件 seq ${seq}）：该 Worker 现在视为不在 Ban 中`;
}

/**
 * 让 `phone` 这个 Worker 当前生效中、带未来到期日的 Ban 立刻到期。`phone`
 * 按不可信输入处理（类型就是 unknown，同 normalizePhone）：非字符串、控制
 * 字符、全角数字等一律 invalid_phone，不抛错、不连库。失败时什么都不写；
 * 成功时只追加一条事件（worker_id、operator_id、reason 照抄最新那条，
 * at = now，expires_at = now - 1 秒：绝对时刻，不受 NZ 时区影响，新事件的
 * expires_at 早于它自己的 at 是允许的）。`now` 默认读系统时钟，测试注入。
 */
export async function expireLatestBan(
  pool: Pool,
  phone: unknown,
  now: Date = new Date(),
): Promise<ExpireLatestBanResult> {
  const normalized = normalizePhone(phone);
  if (normalized === undefined) {
    return { ok: false, reason: "invalid_phone" };
  }
  const client = await pool.connect();
  try {
    await client.query("begin");
    const worker = await client.query<{ id: string }>(
      // Ban 只针对真实存在的 Worker（schema：worker_id 外键 users，
      // GLOSSARY「Ban」）；users.phone 唯一，同手机号只有一个账号，
      // 其他角色按 no_worker 拒。
      "select id from users where phone = $1 and role = 'worker'",
      [normalized],
    );
    const workerId = worker.rows[0]?.id;
    if (workerId === undefined) {
      await client.query("rollback");
      return { ok: false, reason: "no_worker" };
    }
    await client.query("select pg_advisory_xact_lock($1, hashtext($2))", [
      WORKER_BAN_LOCK_NAMESPACE,
      workerId,
    ]);
    const last = await client.query<{
      seq: string;
      action: string;
      operator_id: string;
      reason: string;
      expires_at: Date | null;
    }>(
      // 状态只由最后一条事件决定（(worker_id, seq) 索引倒序一遍命中）。
      "select seq, action, operator_id, reason, expires_at from worker_ban_events where worker_id = $1 order by seq desc limit 1",
      [workerId],
    );
    const lastRow = last.rows[0];
    const expiresAtMs =
      lastRow === undefined || lastRow.expires_at === null
        ? null
        : lastRow.expires_at.getTime();
    if (
      lastRow === undefined ||
      lastRow.action !== "ban" ||
      expiresAtMs === null ||
      expiresAtMs <= now.getTime()
    ) {
      await client.query("rollback");
      return { ok: false, reason: "no_active_expiring_ban" };
    }
    const inserted = await client.query<{ seq: string }>(
      "insert into worker_ban_events (worker_id, action, operator_id, reason, expires_at, at) values ($1, 'ban', $2, $3, $4, $5) returning seq",
      [
        workerId,
        lastRow.operator_id,
        lastRow.reason,
        new Date(now.getTime() - 1000),
        now,
      ],
    );
    await client.query("commit");
    return { ok: true, seq: Number(inserted.rows[0]!.seq) };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export interface DevExpireBanOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * 到期 CLI 的一次运行（不碰进程 I/O，CLI 负责把输出写到进程、设退出码）：
 * 成功时 stdout 一行结果；参数不是恰好一个、或到期失败时 stderr 是固定
 * 文案、退出码 1。`expire` 只在参数个数正确后才调用——用法错误不应该连库。
 */
export async function runDevExpireBan(
  argv: readonly string[],
  expire: (phone: string) => Promise<ExpireLatestBanResult>,
): Promise<DevExpireBanOutput> {
  if (argv.length !== 1) {
    return { exitCode: 1, stdout: "", stderr: `${DEV_EXPIRE_BAN_USAGE}\n` };
  }
  const result = await expire(argv[0]!);
  if (result.ok) {
    return {
      exitCode: 0,
      stdout: `${expireBanSuccessMessage(result.seq)}\n`,
      stderr: "",
    };
  }
  return { exitCode: 1, stdout: "", stderr: `${FAILURE_MESSAGES[result.reason]}\n` };
}
