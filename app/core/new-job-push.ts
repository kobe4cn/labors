// 新 Job 短信推送（#648 拆 2/5，GLOSSARY「Service Area」「Grab 门禁」）：
// 一个已发布的 Job，按 #387 的可见性判定（Category、Equipment、
// Service Area 三项都满足）挑出匹配的 Worker，每人发一条 newJobAvailable。
// 去重靠 claimJobPush 落库（同一 Worker 对同一 Job 至多一条），生产
// Notifier 是短信渠道（#647），重复推送直接花短信钱，所以先抢到
// 推送名额再 publish。接线到发布流程在 3/5；本模块不判断 job.status，
// 调用方保证 Job 已发布。4/5（#650）加上 Worker 的免打扰时段与每日
// 短信上限：免打扰命中的直接丢弃（不补发也不记录），上限由
// claimJobPush 的当日计数挡住。#881 再加一道 Credential 过滤：缺所需
// 有效 Credential 的 Worker 不推（与可抢列表、Grab 同口径）。#652 拆
// 1/3（#1229）再加开放阶段资格：按推送时刻所处阶段筛，只推有资格
// Grab 的 Worker（openPhaseAccessFor 同口径，public 阶段或没有阶段
// 记录的照旧推所有匹配 Worker）。拆 2/3（#1230）再加阶段推进补推：
// 调用方传 opts.newlyOpenSince（刚跨过的边界）时按「边界前一刻是否
// 已有资格」差集筛，只推新获得资格的 Worker。#875 再跳过被该 Job 的 Requester 标为
// Block 的 Worker（组织名义的 Block 也算），「Requester 本人不推」同时
// 比对以 Organization 名义发布的 Member（publishedBy）。#2456 再跳过
// 生效中的 Ban：任何开放阶段都不发（GLOSSARY「Ban」，与 Grab、
// Auto-Grab Rule、开放阶段候选人的口径一致，#747 / #2215）。Ban 期间
// 推过的 Job 已占推送名额（写了 newJobPushedAt），解除或到期后不补推
// 那张单，只有之后的新单恢复推送。#2471 再按短信白名单整条跳过名单外
// 的 Worker（可选 deps.smsAllows，marketplace.server.ts 用
// smsAllowlistFromEnv 组装；core 不依赖 sms 适配器层，只收谓词）：放在
// 抢推送名额之前——不写推送记录、不占当日上限、也不发站内
// newJobAvailable（SmsNotifier 包着站内渠道，不跳过会每轮重复推）。
// 名单只配在开发和验收环境（生产配了由启动判定拒绝），不传谓词时行为
// 完全不变、也不查号码。#2567 再按身份核验（ADR 0021）跳过：核验当前
// 没通过的 Worker 不推（可选 deps.verifiedWorkers，marketplace.server.ts
// 注入 getServerIdentityVerificationStore().verifiedWorkerIds；core 不
// 依赖核验存储层，只收谓词），同样放在抢推送名额之前——不写推送记录、
// 不占当日上限、也不发站内 newJobAvailable；没注入时行为不变、不查核验
// 记录。选人条件集中在
// shouldPush，后续的过滤直接加在那里。
//
// #3090（SYS-016）给调用方一个每轮发送额度（opts.budget，可变对象）：
// 额度用完就停，没推完的 Worker 与 Job 由 new-job-push-rule 留给下一轮
// 续推（claimJobPush 按 (Job, Worker) 去重，不重复也不漏），单轮占
// exclusive("advance") 锁的时间不再随匹配 Worker 数增长。
//
// 本模块静态 import worker-visibility（连带 nz-suburbs 约 234KB 数据表）：
// 会打进前端包的模块（app/core/marketplace/jobs.ts 等）不要静态 import
// 本模块——3/5 接线用动态 import 或注入钩子（先例：app/auth/commands.ts）。
import { localDayKey } from "../i18n/datetime";
import { validCredentialTypeIdsFor } from "./credential";
import { missingCredentials } from "./credential-requirement";
import { isOpenForWorkerAt } from "./open-phase-eligibility";
import type {
  Clock,
  Job,
  Notifier,
  Repository,
  WorkerProfile,
} from "./ports";
import type { JobOpenPhase, RequesterMarkKind } from "./ports/open-phase";
import { isInQuietHours } from "./quiet-hours";
import { isJobVisibleToWorker } from "./worker-visibility";

/**
 * Worker 没设每日上限时的平台默认：不设限（#650 只有 Worker 偏好，
 * 还没有平台级配置）。
 */
export const NEW_JOB_PUSH_DAILY_LIMIT = Number.POSITIVE_INFINITY;

/**
 * 候选判定（#881 起集中在这）：发布的 Requester 本人、可见性、免打扰、
 * Block、生效中的 Ban 五道内存判断，加上 Credential、开放阶段资格两道
 * 查库过滤，都通过才值得抢推送名额。内存判断在前，只有全过的 Worker
 * 才查库（N+1 只发生在 Job 有 Credential 要求、或处于 Priority Window
 * 且 Worker 不是 Favorite 时）；#875 的 Block、#2456 的 Ban 过滤就在
 * 这几道内存判断里，没有另写一套。
 */
async function shouldPush(
  deps: { repo: Repository },
  job: Job,
  profile: WorkerProfile,
  now: Date,
  phase: JobOpenPhase | undefined,
  mark: RequesterMarkKind | undefined,
  banned: boolean,
): Promise<boolean> {
  // Job 的 Requester 自己不推（哪怕资料匹配）。以 Organization 名义发布
  // 时 requesterId 是 orgId，拦不住发布的 Member，所以再比 publishedBy
  //（#875）；个人发布的 Job 没有这个键，不会等于任何 userId。
  if (
    profile.userId === job.requesterId ||
    profile.userId === job.publishedBy
  ) {
    return false;
  }
  if (!isJobVisibleToWorker(profile, job)) return false;
  // 免打扰时段（Pacific/Auckland 墙钟）内直接丢弃：不抢占推送名额、
  // 不写推送记录（#16 决定：跳过的推送不补发也不记录）。
  if (isInQuietHours(now, profile.quietStart, profile.quietEnd)) return false;
  // 被该 Job 的 Requester 拉黑的 Worker 不推（#875，GLOSSARY「Block」：
  // 看不到该 Requester 的任何 Job）。mark 来自 listRequesterMarks(
  // job.requesterId)，组织名义的 Block 同样在内；只有 block 才跳过，
  // Favorite 照旧。必须在 isOpenForWorkerAt 之前：它只区分 Favorite 与非
  // Favorite，公开阶段或没有阶段记录时对谁都放行。标记每次推送现查、
  // 不缓存（多实例约束）。
  if (mark === "block") return false;
  // 生效中的 Ban 不推（#2456，GLOSSARY「Ban」）：任何开放阶段都不发，
  // 与 Grab、Auto-Grab Rule、开放阶段候选人（#747 / #2215）同口径——
  // Ban 期间推一张抢不了的单只会白花短信钱。放查库之前：被 Ban 的人
  // 不触发后面的 Credential、Tier 查询。批量名单在 pushNewJob 里整轮
  // 查一次（listWorkersWithBan），不逐人查。
  if (banned) return false;
  // 缺所需有效 Credential 的不推（#881）：与可抢列表（#718）、Grab
  //（#624）同口径——没有记录、pending、rejected、过期都算缺，免得推一
  // 张根本抢不了的单。不要求 Credential 的 Job 完全不查库，推送范围
  // 不变；有效集合每次推送现查、不缓存（多实例约束）。
  const required = job.requiredCredentials;
  if (required !== undefined && required.length > 0) {
    const valid = await validCredentialTypeIdsFor(
      deps.repo,
      profile.userId,
      now,
    );
    if (missingCredentials(required, valid).length > 0) return false;
  }
  // 开放阶段资格（#652 拆 1/3）：与可抢列表、Grab 的
  // openPhaseAccessFor 同口径，只有 open 才推（hidden、waiting 都不
  // 推）。按推送时刻判断而不是发布时刻——推送在付款确认后的调度轮里
  // 才做，那时可能已过了 Favorite 专属期。放在最后：只有过了前面几道
  // 过滤的 Worker 才去查 Tier（Priority Window 内非 Favorite 每人
  // 3 次库查）。
  return isOpenForWorkerAt(deps.repo, phase, mark, profile.userId, now);
}

/**
 * 身份核验门禁的谓词（#2567）：按候选 Worker id 批量返回「当前核验通过」
 * 的集合，today 是 localDayKey 的奥克兰本地日。两条推送规则原样透传。
 */
export type VerifiedWorkers = (
  ids: readonly string[],
  today: string,
) => Promise<ReadonlySet<string>>;

/**
 * 给一个已发布的 Job 推送新 Job 通知：可见性判定通过、且在推送时刻
 * 所处开放阶段里有资格 Grab 的 Worker 每人一条 newJobAvailable（#652
 * 拆 1/3）。阶段与 Requester 标记在循环前各查一次（整轮共用一份），
 * 标记转成 Map 按 Worker 取。返回实际发出的条数（去重、失败跳过的
 * 不计）。
 *
 * opts.newlyOpenSince（#652 拆 2/3）：调用方（openPhasePushRule）圈出
 * 这一轮刚跨过的阶段边界 b0 时，只推「新获得资格」的 Worker——边界
 * 前一刻（b0 − 1 毫秒）就已有资格的跳过、不抢推送名额。差集判定放在
 * shouldPush 之后：免打扰、每日上限、可见性这些与资格无关的过滤先走
 * （边界前一刻有资格但被免打扰跳过的人，#16 决定不补发，也从这里
 * 挡住——他们差集判定为「已有资格」）。
 */
export async function pushNewJob(
  deps: {
    repo: Repository;
    notifier: Notifier;
    clock: Clock;
    /** 短信白名单的谓词（#2471），可省；号码按 User.phone 的 E.164 原值传入。 */
    smsAllows?: (phone: string) => boolean;
    /**
     * 身份核验门禁的谓词（#2567，ADR 0021），可省：按候选 Worker id
     * 批量查「当前核验通过」的集合（today 是 localDayKey 的奥克兰本地
     * 日，expiresOn >= today 算通过）。不注入时不过滤、也不查核验记录。
     */
    verifiedWorkers?: VerifiedWorkers;
  },
  job: Job,
  opts?: {
    newlyOpenSince?: Date;
    /**
     * 本轮发送额度（SYS-016）：调用方传入的可变对象，每占用一个推送
     * 名额（claimJobPush 抢到之后，publish 成败都算）扣 1，扣到 0 本轮
     * 循环即停。判断放在抢占名额之前——claim 了不发就是漏推。没推完
     * 的 Worker 留给下一轮续推；不传时行为不变（openPhasePushRule 走
     * 这条）。
     */
    budget?: { remaining: number };
  },
): Promise<number> {
  const [profiles, phase, marks, workersWithBan] = await Promise.all([
    deps.repo.listWorkerProfiles(),
    deps.repo.getJobOpenPhase(job.id),
    // 标记的 owner 与 marketplace.requesterMarkFor(job.requesterId, …)
    // 同口径（ADR 0007）。
    deps.repo.listRequesterMarks(job.requesterId),
    // 生效中的 Ban 批量查（#2456）：一次调用，查库次数不随 Worker 数
    // 增长（开放阶段候选人 #2215 同款）。放在循环外：查询失败整轮抛
    // 错，由规则下轮重试，与 listWorkerProfiles 的处理一致。
    deps.repo.listWorkersWithBan(deps.clock.now()),
  ]);
  // 白名单按号码过滤（#2471）：号码在 users 表上，WorkerProfile 没有
  // phone，循环里拿不到——整轮一次批量查（getUsersByIds），查库次数不
  // 随 Worker 数增长；没配名单时不查库。
  const smsAllows = deps.smsAllows;
  const usersById =
    smsAllows === undefined
      ? undefined
      : await deps.repo.getUsersByIds(
          profiles.map((profile) => profile.userId),
        );
  // 核验门禁按 id 批量查（#2567）：核验记录在核验存储上，WorkerProfile
  // 没有这个字段，循环里拿不到——整轮一次批量查（verifiedWorkers），
  // 查库次数不随 Worker 数增长；没注入时不查。today 用 localDayKey
  // （奥克兰本地日）：与 Grab 门槛的 verifiedWorkerIds 同一判定口径，
  // 证件到期当天跨 UTC 日不会判错。查询失败整轮抛错，由规则下轮重试。
  const verifiedWorkers = deps.verifiedWorkers;
  const verified =
    verifiedWorkers === undefined
      ? undefined
      : await verifiedWorkers(
          profiles.map((profile) => profile.userId),
          localDayKey(deps.clock.now()),
        );
  const markByWorker = new Map(
    marks.map((mark) => [mark.workerId, mark.kind] as const),
  );
  // 生效中的 Ban（#2456）：整轮共用一份名单，判定口径与候选人一致
  //（ban !== null，activeBanFromEvents：最后一条事件是 ban 且未到期）。
  const bannedWorkerIds = new Set(
    workersWithBan
      .filter((worker) => worker.ban !== null)
      .map((worker) => worker.id),
  );
  let sent = 0;
  const budget = opts?.budget;
  for (const profile of profiles) {
    // 本轮额度用完就停（SYS-016）：必须放在抢占推送名额之前——claim 了
    // 没发就是漏推。剩下的 Worker 留给下一轮，已推过的由 claimJobPush
    // 去重。
    if (budget !== undefined && budget.remaining <= 0) break;
    try {
      // 未核验的整条跳过（#2567）：放在 shouldPush 与 claimJobPush 之前
      // ——不发短信、不发站内 newJobAvailable、不写推送记录、不占当日
      // 上限；名单整轮共用一份。
      if (verified !== undefined && !verified.has(profile.userId)) continue;
      const now = deps.clock.now();
      if (
        !(await shouldPush(
          deps,
          job,
          profile,
          now,
          phase,
          markByWorker.get(profile.userId),
          bannedWorkerIds.has(profile.userId),
        ))
      ) {
        continue;
      }
      // 新获得资格的差集判定（#652 拆 2/3）：阶段边界前一刻就已在当前
      // 位置有资格的 Worker 不是这一轮的新受众——首轮已推过的由下面的
      // claimJobPush 按 (Job, Worker) 去重兜住，上一阶段因免打扰被跳过
      // 的不补推（#16），都得在抢名额之前挡住。判定同一份 phase 与
      // mark、时刻取 b0 − 1（边界时刻本身已算进入下一阶段，openPhase
      // Access 的左闭右开口径）。
      const newlyOpenSince = opts?.newlyOpenSince;
      if (newlyOpenSince !== undefined) {
        const alreadyOpen = await isOpenForWorkerAt(
          deps.repo,
          phase,
          markByWorker.get(profile.userId),
          profile.userId,
          new Date(newlyOpenSince.getTime() - 1),
        );
        if (alreadyOpen) continue;
      }
      // 名单外整条跳过（#2471）：放在 newlyOpenSince 判定之后、抢名额
      // 之前——不写推送记录（claimJobPush）、不占当日上限、不发站内
      // newJobAvailable。查不到用户按名单外处理。
      if (smsAllows !== undefined && usersById !== undefined) {
        const user = usersById.get(profile.userId);
        if (user === undefined || !smsAllows(user.phone)) continue;
      }
      const claimed = await deps.repo.claimJobPush({
        jobId: job.id,
        workerId: profile.userId,
        dayKey: localDayKey(now),
        sentAt: now,
        // 一律传 dailyLimit（仓库所有者的要求，#826）：PG 版不传时既不
        // 加锁也不计数。Worker 设了上限就用上限（0 表示不发），没设时
        // 用平台默认。
        dailyLimit: profile.dailySmsLimit ?? NEW_JOB_PUSH_DAILY_LIMIT,
      });
      if (!claimed) continue;
      try {
        await deps.notifier.publish(profile.userId, {
          kind: "newJobAvailable",
          jobId: job.id,
        });
        sent += 1;
      } finally {
        // 额度按占用的推送名额扣（SYS-016）：claimJobPush 成功即已落库
        //（publish 失败的 Worker 对本 Job 不再重试），成败都扣一次；
        // claim 返回 false（之前轮次推过）的不扣。
        if (budget !== undefined) budget.remaining -= 1;
      }
    } catch (error) {
      // 单个 Worker 失败（Credential 查库、写推送记录、短信渠道）不拖垮
      // 整轮推送：到期推进同一约定（一条失败不拖垮其他规则，记日志）。
      // 下次不会重复推：抢到名额即已落库，publish 失败的这 Worker 对本
      // Job 不再重试。
      // 日志只写 id 与错误类型：message 可能带手机号等隐私。
      const errorName = error instanceof Error ? error.name : typeof error;
      console.error(
        `newJobAvailable push failed for job ${job.id} worker ${profile.userId}: ${errorName}`,
      );
    }
  }
  return sent;
}
