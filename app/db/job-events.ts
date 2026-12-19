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
export const JOB_OPENED_CHANNEL = "job_opened";
