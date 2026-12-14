// 新 Job 推送的开放阶段资格判定（#652 拆 1/3，GLOSSARY「Favorite」
// 「Priority Window」「Tier」）：判断口径与
// marketplace/requester-marks.ts 的 openPhaseAccessFor 一致
// （openPhaseAccess + 按需读 Tier），但单独成文件——marketplace/* 会
// 打进前端包，本模块只能被 new-job-push 与测试引用。at 单独作参数：
// 后续子票（#1230）要拿「阶段边界前一刻」对同一个 Worker 再算一次，
// memo 透传给 tierForWorkerOnce 让同一请求内复用判定。
import { openPhaseAccess } from "./open-phase-access";
import type { JobOpenPhase, RequesterMarkKind } from "./ports/open-phase";
import { tierForWorkerOnce, type TierMemo, type TierRepository } from "./tier";

/**
 * Worker 在「at 时刻」是否处于这张 Job 的开放阶段里有资格 Grab 的位置
 * （只有 openPhaseAccess 的 open 才算）：没有阶段记录（旧 Job、发布时
 * 算阶段出错降级）按公开处理；Favorite 专属期内只有 Favorite；
 * Priority Window 内 Favorite 与 senior / certified。Tier 只在
 * Priority Window 内、非 Favorite 时才查（每人 3 次库查，与
 * openPhaseAccessFor 同一省库查口径）。
 */
export async function isOpenForWorkerAt(
  repo: TierRepository,
  phase: JobOpenPhase | undefined,
  mark: RequesterMarkKind | undefined,
  workerId: string,
  at: Date,
  memo?: TierMemo,
): Promise<boolean> {
  if (phase === undefined) {
    return true;
  }
  const inPriorityWindow =
    at >= phase.favoriteUntil && at < phase.priorityUntil;
  let tierAllowsPriority = false;
  if (inPriorityWindow && mark !== "favorite") {
    const { tier } = await tierForWorkerOnce(repo, workerId, at, memo);
    tierAllowsPriority = tier === "senior" || tier === "certified";
  }
  return (
    openPhaseAccess(phase, at, {
      isFavorite: mark === "favorite",
      tierAllowsPriority,
    }).kind === "open"
  );
}
