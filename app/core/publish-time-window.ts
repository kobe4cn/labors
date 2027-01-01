// 发布时间窗校验（JOB-023，#3754）：确认步骤与 Core publishJob 共用的
// 同一份规则（ADR 0033：确认步骤先校验，Post 时 Core 仍复核）。纯函数
// 不读时钟——now 由调用方传入（Core 用 ctx.clock，路由经 marketplace 用
// 同一个时钟），两处才会对同一时刻判断。
import type {
  PublishJobRejectedCode,
  PublishJobRejectedField,
} from "./publish-job-rejected";

/** 发布时刻与 Time Window 开始时间允许的最大间隔（GLOSSARY：Time Window）。 */
export const MAX_PUBLISH_LEAD_MS = 60 * 24 * 60 * 60 * 1000;

/** 时间窗不合规的结果：field / code 与 PublishJobRejectedError 的同款，
 * 调用方（Core）直接拿去抛，路由据此映射 400 的字段错误码。 */
export interface PublishTimeWindowRejection {
  field: Extract<PublishJobRejectedField, "start" | "end">;
  code: Extract<
    PublishJobRejectedCode,
    "startInPast" | "startTooFar" | "endNotAfterStart"
  >;
}

/**
 * Time Window 校验（#225）：开始时间在过去（start < now）、开始时间
 * 超过最长提前量（start > now + MAX_PUBLISH_LEAD_MS）、结束不晚于开始
 * （end ≤ start）时返回对应结果，其余 undefined。恰好等于 now、恰好
 * 等于最长提前量都放行（与原 publishJob 内联检查同一口径）。
 */
export function publishTimeWindowRejection(
  { start, end }: { start: Date; end: Date },
  now: Date,
): PublishTimeWindowRejection | undefined {
  if (start.getTime() < now.getTime()) {
    return { field: "start", code: "startInPast" };
  }
  if (start.getTime() > now.getTime() + MAX_PUBLISH_LEAD_MS) {
    return { field: "start", code: "startTooFar" };
  }
  if (!(start.getTime() < end.getTime())) {
    return { field: "end", code: "endNotAfterStart" };
  }
  return undefined;
}
