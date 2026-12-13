/**
 * PostgreSQL NOTIFY 的共用 channel 常量（#1107 拆 1/3）。
 *
 * payload 是 jobId（文本）。Job 进入可抢状态（open）时由
 * PostgresRepository.notifyJobOpened 在事务提交后发出；#1108 的 Web
 * 端 LISTEN（Worker 抢单列表的 SSE）与 #1107 后续子票的调度进程都
 * 订阅这个 channel，改名字要两边一起改。
 */
export const JOB_OPENED_CHANNEL = "job_opened";
