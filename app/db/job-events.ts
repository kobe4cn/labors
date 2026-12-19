/**
 * PostgreSQL NOTIFY 的共用 channel 常量（#1107 拆 1/3，#2191 扩大用途）。
 *
 * payload 是 jobId（文本）。抢单列表变化的 NOTIFY 都走这里：Job 进入
 * 可抢状态（open）、被 Grab、取消 / 过期下架、改价，由
 * PostgresRepository.notifyJobListChanged 在事务提交后发出。#1108 的
 * Web 端 LISTEN（Worker 抢单列表的 SSE）只把它当变化信号、重新加载
 * 列表，不按 jobId 推送；#1107 后续子票的调度进程收到也只 trigger()
 * 一轮扫描。两边都订阅这个 channel，改名字要一起改。
 */
import type { Pool } from "pg";

export const JOB_OPENED_CHANNEL = "job_opened";

/**
 * 抢单列表变化时的 NOTIFY 发送（#1107、#2191、#1230）：Job 进入可抢
 * 状态（open）、被 Grab、取消 / 过期下架、改价，以及调度进程检测到
 * Job 进入下一开放阶段（#1230，阶段只靠时间推进、数据库没有写入）都
 * 发。channel 与 payload（jobId）见上。只在事务提交之后由调用方触发：
 * 选提交后用独立的连接发、不放进业务事务（#1107 的 decided 评论）——
 * pg_notify 一出错会中止整个付款事务，还得再包 savepoint。通知只是
 * #1108 SSE 与调度进程的变化信号，发不出去不能影响业务方法的结果，
 * 失败只记 jobId 和错误名，不带其他内容。
 */
export async function notifyJobListChanged(
  pool: Pick<Pool, "query">,
  jobId: string,
): Promise<void> {
  try {
    await pool.query("select pg_notify($1, $2)", [JOB_OPENED_CHANNEL, jobId]);
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    console.error(`notify job_opened failed (jobId=${jobId}): ${name}`);
  }
}
