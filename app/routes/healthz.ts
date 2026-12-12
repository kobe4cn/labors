// /healthz：Web 服务的只读健康检查（#791，父票 #567/#560），供监控告警
// 用。不需要登录（不读 session、不写 cookie），响应体只有 ok 与
// advanceLagSeconds 两个键，不含任何业务数据和错误信息。调度推进滞后只报
// ok:false 仍返回 200——Web 自己是好的，别让负载均衡把 Web 摘掉；连不上库
//（含 system_state 被锁住、查询被语句超时打断）才 503。判定纯函数复用
// app/scheduler-health.ts（#790 的命令行健康检查同一份）。Web 多实例
// 无状态：每次现读数据库、每次 new Date()，不缓存、不起定时器（ADR 0005）。
import { formatErrorForLog } from "../db/db-error-log";
import { getServerRepository } from "../db/repository.server";
import { checkAdvanceHealth, parseStaleAfterMs } from "../scheduler-health";
import type { Route } from "./+types/healthz";

// 读 system_state 的语句超时：表被 ACCESS EXCLUSIVE 锁住（例如迁移期间）
// 时请求在 2 秒后按 503 返回，不会一直挂着；只作用于这一次查询，不改
// 池的全局配置（调度器和其他查询不受影响）。
const HEALTHZ_STATEMENT_TIMEOUT_MS = 2000;

export async function loader(_args: Route.LoaderArgs): Promise<Response> {
  // 阈值变量非法让它原样抛成 500：那是配置错误，不该被吞成「库挂了」。
  const staleAfterMs = parseStaleAfterMs(process.env.ADVANCE_STALE_AFTER_MS);
  try {
    const state = await getServerRepository().getSystemState({
      statementTimeoutMs: HEALTHZ_STATEMENT_TIMEOUT_MS,
    });
    const { ok, lagSeconds } = checkAdvanceHealth(
      state?.lastAdvancedAt,
      new Date(),
      staleAfterMs,
    );
    return Response.json({ ok, advanceLagSeconds: lagSeconds }, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    // 原因只进服务端日志（formatErrorForLog 已脱敏），不进响应体。
    console.error(`[healthz] 读取 system_state 失败：${formatErrorForLog(error)}`);
    return Response.json(
      { ok: false, advanceLagSeconds: null },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
