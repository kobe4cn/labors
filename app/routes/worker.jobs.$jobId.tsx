// Worker 的工单详情（#235，design-system/labors/pages/worker.md「工单
// 详情」）：到手金额 + 状态徽章、标题、时间窗口、地点（Grab 前按查看者
// 裁剪，只有区 / 城市，#164）、描述；Organization 名义发布的单显示
// Organization 名称与评分、不显示发布的 Member（#748，ADR 0007）；
// 底部固定操作栏里唯一的 accent 按钮
// 「抢单」（MASTER.md：accent 只给抢单，整宽 48px）。被抢走后（别人先抢
// 或并发后到）按钮原位变禁用的「已被抢走」——action 的 409 + loader 重
// 读后的 taken 都渲染同一个禁用态；Job 已取消 / 过期（#1415）同理，
// 渲染禁用的「已无法抢单」（unavailable），不当成「已被抢走」；但本单
// Worker（抢到这张单的就是当前查看者，#578）看到的不是「已被抢走」，
// 而是去自己的 Assignment 详情的入口。工人直链打开不能抢、又与自己
// 无关的工单（PERM-029，#3330；#3424 扩到已取消 / 已过期）时 loader 走
// 精简分支，页面是 closed 视图：只有标题、状态徽标、一句说明和「返回
// 工单大厅」入口，描述、价格等详情不下发；本人有过任何 Assignment
//（含放弃、No-show 的历史行）的照旧走完整详情。Grab 的平台限制（#483：Time
// Window 重叠 / Tier 并发上限；#501：缺 Credential；#898：Reliability
// 暂停 / 低分）由 loader 事先评估（#746）：多个原因按展示优先级只
// 下发一个，按钮禁用、上方用 Alert 显示该原因；action 以 409 +
// grabRejected 原因码返回的分支保留给 priceChanged / 竞争（页面
// 打开之后才出现的变化）。
import {
  Form,
  data,
  redirect,
  type ShouldRevalidateFunctionArgs,
  useActionData,
  useLoaderData,
} from "react-router";
import type { Route } from "./+types/worker.jobs.$jobId";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { getServerRepository } from "../db/repository.server";
// 抢单已提交、之后出错时的日志用（#3874）：已脱敏的格式化输出。
import { formatErrorForLog } from "../db/db-error-log";
// 「数据库繁忙」分类（#3751）：锁等待 / 取连接超时的落败方拿 503 重试
// 提示，不再冒 500。
import { isDbBusyError } from "../db/postgres-repository";
import { rejectCrossSitePost } from "../http.server";
import {
  isGrabRejectedError,
  type GrabRejectedCode,
} from "../core/marketplace";
import type { ReliabilityAssessment } from "../core/reliability";
import {
  canViewJobPhoto,
  workerPhotoAccessFor,
} from "../core/job-photo-access";
import { parseExpectedPriceCents } from "../core/expected-price";
import { windowsOverlap } from "../core/grab-limits";
import { minutesUntilOpen } from "../core/open-phase-access";
import { isBadFaithFlagActive } from "../core/bad-faith-flag";
// 核验状态（#3307）：primary 是 identityUnverified 时多查一次，详情
// 提示复用 Jobs 横幅同一条文案键（identityBannerKey）。
import { loadIdentityStatus } from "../core/identity-verification";
import {
  identityBannerKey,
  type WorkerIdentityStatus,
} from "../worker/identity-notice";
import { readFormData } from "../form.server";
import {
  getServerDisputes,
  getServerIdentityVerificationStore,
  getServerMarketplace,
} from "../core/marketplace.server";
import { t, type Lang, type MessageKey } from "../i18n";
import { formatDateTime, formatDayKey, formatTimeWindow, localDayKey } from "../i18n/datetime";
import { formatRating } from "../i18n/rating-format";
// 距离文案（#2426）：只引 distance-format / distance-rounding，不引
// job-distance（nz-suburbs 大表由 loader 动态 import，不进客户端 bundle）。
import {
  formatDistanceKm,
  formatPickupToDropoffKm,
} from "../i18n/distance-format";
import { roundDistanceKm } from "../core/distance-rounding";
import { getLang } from "../i18n/lang.server";
import { titleContent } from "../i18n/title-content";
import { useRevalidateOnFocus } from "../worker/use-revalidate-on-focus";
import { fillTemplate } from "../i18n/template";
import { getServerContentTranslator } from "../translate/translator.server";
import {
  MachineTranslatedMark,
  TranslatedText,
  TranslatedTitleOriginal,
} from "../ui/translated-text";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Money } from "../ui/money";
import { StatusBadge } from "../ui/status-badge";

/** 暂停拦截的下发形状（#2815 X9）：原因码 + 服务端按界面语言格式化好
 *  的恢复时刻。只下发这两样——分数、事件明细、assignmentId 都不进
 *  loader 数据（#898 的隐私口径，恢复时刻是 Worker 自己的暂停截止）。 */
type SuspensionNotice = {
  cause: NonNullable<ReliabilityAssessment["suspensionCause"]>;
  untilText: string;
};

/** 时间重叠提醒的下发形状（#3118）：只含标题（原文）与服务端按界面
 *  语言格式化好的时间窗口，Job 的其他字段不进 loader 数据。 */
type OverlapNotice = { title: string; timeWindow: string };

/** 拦截原因码 → 界面文案键（#483）：文案不带具体上限数值（t 不支持
 *  插值，错误也不携带 limit）。#898 的 reliabilityLow 不带分数（详情在
 *  「我的」页的 Reliability 卡片）；suspended（#2815 X9）按暂停原因拆
 *  三条键，由 GrabRejectedAlert 用 loader 下发的 suspension 选中，不进
 *  这份单值表。 */
const GRAB_REJECTED_MESSAGE_KEYS: Record<
  Exclude<GrabRejectedCode, "suspended">,
  MessageKey
> = {
  timeWindowOverlap: "worker.jobDetail.grabRejected.timeWindowOverlap",
  concurrencyLimit: "worker.jobDetail.grabRejected.concurrencyLimit",
  credentialMissing: "worker.jobDetail.grabRejected.credentialMissing",
  reliabilityLow: "worker.jobDetail.grabRejected.reliabilityLow",
  // 被 Ban（#1960）：文案只写通用的「已被平台暂停接单」，不带理由与
  // 到期日（t 不支持插值，错误也不携带这些字段）。
  banned: "worker.jobDetail.grabRejected.banned",
  priceChanged: "worker.jobDetail.grabRejected.priceChanged",
  // Priority Window 内 Tier 不够（#1049）：waiting 的 Worker 看得到这张
  // 单，文案放在 workerOpenPhase namespace（#743 的 Worker 侧开放阶段
  // 文案都进这里，含 #744 要用的 opensInMinutes）。
  openPhase: "workerOpenPhase.grabRejected",
  // 身份核验未通过（#2519，ADR 0021）：文案在 identity namespace（#2514
  // 预埋），提示框另给去 /worker/identity 的链接。
  identityUnverified: "identity.grab.rejected",
  // 工作权利（签证）过期（#3029，R5-08）：已核验但签证过期的 Worker
  // 单独成受限原因，不再提示核验身份；提示框另给去 /worker/identity
  // 更新工作权利的链接（工作权利在同一页提交）。
  workRightsExpired: "identity.grab.workRightsExpired",
  // 新工作权利审核中（#3073）：签证过期但已重新提交、正在等审核——
  // 文案只说审核中，不给链接（再提交会撞 one_pending_per_worker）。
  workRightsPendingReview: "identity.grab.workRightsPendingReview",
  // 签证到期早于 Time Window 结束（#2757，ADR 0023）：同在 identity
  // namespace，文案带 {date} 占位符（页面按语言格式化到期日填入）。
  visaExpiresBeforeJob: "identity.grab.visaExpiresBeforeJob",
  // 本 Job 已判 No-show（#2659）：重新放出后原 Worker 再抢被拒。
  noShowOnThisJob: "worker.jobDetail.grabRejected.noShowOnThisJob",
};

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const marketplace = getServerMarketplace();
  // disputes 接进 commandsFor（#426）：Dispute 结案后地址只剩 Suburb 和
  // 城市。getJobRequesterRating（#593）也走同一份 commands：可见性判定
  // 与 getJob 共用，不在路由里直接调 ratingSummaryFor。
  const disputes = getServerDisputes();
  // identity 接进 commandsFor（#2519）：grabBlockerFor 事先评估身份核验门槛。
  const commands = commandsFor(
    user,
    marketplace,
    undefined,
    undefined,
    disputes,
    undefined,
    getServerIdentityVerificationStore(),
  );
  // 浏览口径（#2430，ADR 0019）：未 Grab 的 Worker 看开放中的 Job 时
  // 补回送达的 suburb / city（街道门牌、邮编、Pickup Reference、坐标
  // 仍 restricted）；其他角色与本单 Worker 拿到的视图不变。action 里
  // 的 getJob 不带这个选项——抢单资格与 409 判断不受浏览口径影响。
  const job = await commands.getJob(params.jobId, { openJobBrowsing: true });
  if (job === undefined) {
    // #2808（UAT4 X4）：只因为缺 Equipment 才不可见时，不再 404，改
    // 显示说明卡——这条例外只下发缺的 Equipment id（ADR 0009 的唯一
    // 例外），不带 Job 的标题、描述、价格、地址；其他不可见原因（被
    // Block、不在 Service Area、Category 不符、Favorite 专属期、非
    // open、待付款）照旧 404，不泄露原因。要在 getJobRequesterRating
    // 等后续查询之前返回：不可见时它们同样 404，不白查。
    const missingEquipment = await commands.missingEquipmentForJob(
      params.jobId,
    );
    if (missingEquipment !== undefined) {
      return { kind: "equipmentMissing" as const, lang, missingEquipment };
    }
    throw data(null, { status: 404 });
  }
  //（#3424：Requester 评分与开放时刻两段查询挪到下面精简分支之后——
  // 不能抢又与本人无关的单不查评分与开放时刻，不先算再丢。）
  // 本单 Worker 的入口（#578）：抢到这张单的就是当前 Worker 时，下发本单
  // Assignment 的 id，页面显示去「我的工单」的入口而不是「已被抢走」。只
  // 下发 id 这个字符串，不展开 Assignment、不调 getJobContact（详情页自己
  // 有归属检查，本页不下发地址和电话）。每次请求都查，不做进程内缓存
  //（多实例约束）；assignment 是 withdrawn / accepted 时仍属这个 Worker，
  // 照样给入口，由详情页自己处理。Abandonment（abandonedAt 有值）除外：
  // getAssignmentForJob 跳过被放弃的记录，原 Worker 放弃后不再有入口。
  // 已判 No-show 的行只在 Job 重新放出（回到 open）后不给入口（#2659）：
  // 这时这名 Worker 该看到的是抢单被拒的提示（loader 事先评估下发
  // noShowOnThisJob，Grab 按钮直接禁用并显示原因，#3062，不再等点了
  // 才提示；提交路径的 409 同码保留），不是一个
  // 指向已退出行的入口——入口在，Grab 表单就渲染不出来，提示永远到不了
  // 他眼前。Job 仍是 grabbed（刚判 No-show、尚未重新放出）或已取消时照旧
  // 给入口：没有别人抢这单，不能显示「已被抢走」，No-show 申诉入口
  //（#2671）也在 Assignment 页上。
  const assignment = await marketplace.getAssignmentForJob(job.id);
  const myAssignmentId =
    assignment !== undefined &&
    assignment.workerId === user.id &&
    (assignment.noShowAt === undefined || job.status !== "open")
      ? assignment.id
      : null;
  // 工人直链打开已被别人抢走的工单（PERM-029，#3325 第 1 项，用户选的
  // 方案 B：保留页面、只显示「已被抢走」，不改 404）：页面只剩标题和
  // 状态，描述（含译文）、价格、地址、评分等详情一律不查不下发——精简
  // 分支放在所有后续查询之前，被抢走的单对非本单 Worker 没有要算的
  // 详情。本单 Worker（myAssignmentId 非 null，含 No-show 未重新放出
  // 的情形）不进这里，照旧走完整详情；grabbed 但还没有 Assignment
  //（并发间隙）同样进精简分支，这是预期。
  if (job.status === "grabbed" && myAssignmentId === null) {
    return { kind: "taken" as const, lang, title: job.title, status: job.status };
  }
  // 工人直链打开已取消 / 已过期的工单（#3424，把 #3401 的精简返回扩到
  // 全部不能抢的状态）：与这张单没有任何本人 Assignment（含放弃、
  // No-show 的历史行）时只下发 { kind, lang, title, status }——地址、
  // 价格、描述、照片、发单方信息都不暴露（ADR 0009 之外的窗口式例外，
  // 与 job-photo-access 的 WORKER_NEVER_SEES 同口径）。本人有过任何
  // Assignment 的照旧走完整详情：myAssignmentId 只看在用行
  //（getAssignmentForJob 跳过 abandoned 行），所以这里用
  // workerHasAssignmentOnJob 兜底，且只在这两种状态、myAssignmentId 为
  // null 时才多查这一次（次数为常数，不随数据量增长）。grabbed 不做
  // 这个兜底（放弃 / No-show 后被别人重新抢走的单，原 Worker 看到精简
  // 视图，prep 的 decided 评论）；pendingPayment / paymentFailed 已在
  // 上面按不可见 404，轮不到这里。
  // 状态先提进 const：下面的 await 调用会清掉 job.status（可变属性）
  // 的收窄，const 的收窄能跨 await 存活。kind 拆成两个单字面量成员返回：
  // 合成一个 kind: "cancelled" | "expired" 的成员时，组件端按 kind 收窄
  // 剔不掉它，detail 的每个字段都会被推成可选。
  const closedStatus = job.status;
  if (
    (closedStatus === "cancelled" || closedStatus === "expired") &&
    myAssignmentId === null &&
    !(await marketplace.workerHasAssignmentOnJob(user.id, job.id))
  ) {
    return closedStatus === "cancelled"
      ? {
          kind: "cancelled" as const,
          lang,
          title: job.title,
          status: closedStatus,
        }
      : {
          kind: "expired" as const,
          lang,
          title: job.title,
          status: closedStatus,
        };
  }
  // Requester 的评分聚合（#593）：无评分时 { average: null, count: 0 }；
  // undefined 与 Job 不可见同义，沿用上面的 404，不另造分支。
  const requesterRating = await commands.getJobRequesterRating(params.jobId);
  if (requesterRating === undefined) {
    throw data(null, { status: 404 });
  }
  // 开放时刻（#744）：Priority Window 内 Tier 不够（waiting）时是
  // priorityUntil，页面据此显示「X 分钟后开放」并禁用 Grab 按钮；
  // 可抢 / 本单 Worker / 不可见都 undefined。只下发时刻，Favorite
  // 名单与阶段配置不进 loader 数据（分钟数渲染时现算）。
  const openPhase = await commands.getJobOpenPhase(params.jobId);
  // 不能 Grab 的原因事先评估（#746）：Job 仍 open 且查看者不是本单
  // Worker 时，按 grab 同一口径逐项评估（banned / credentialMissing /
  // suspended / reliabilityLow / concurrencyLimit / timeWindowOverlap，
  // 命令层再并入 openPhase；Ban 排首位，#1971），多个原因只下发优先级
  // 最高的一个。三个键
  // 恒下发：无原因 null（页面渲染可点的抢单按钮）。只回原因码、缺的
  // Credential 类型 id 与签证到期日（#2757，primary 是
  // visaExpiresBeforeJob 才有），不带分数、暂停到期日（#898 的口径）。
  // 每次请求现算，不做进程内缓存（多实例约束）。
  const grabBlocker =
    job.status === "open" && myAssignmentId === null
      ? await commands.grabBlockerFor(job.id)
      : undefined;
  // 暂停原因（#2815 X9）：primary 是 suspended 时再读一次 Reliability
  //（grabBlockerFor 只回原因码），取原因码与恢复时刻。grabBlock 是
  // suspended 时 suspendedUntil 必有值且在未来，这里判空只是类型收窄；
  // 恢复时刻在服务端按语言格式化好（formatDateTime，Pacific/Auckland），
  // 页面不自己做时区换算。其余原因 / 非 open / 本单 Worker 不多查这次。
  let suspension: SuspensionNotice | null = null;
  if (grabBlocker?.code === "suspended") {
    const reliability = await marketplace.getReliability(user.id);
    if (
      reliability.suspendedUntil !== undefined &&
      reliability.suspensionCause !== undefined
    ) {
      suspension = {
        cause: reliability.suspensionCause,
        untilText: formatDateTime(reliability.suspendedUntil, lang),
      };
    }
  }
  // 受限文案统一（#3307）：primary 是 identityUnverified 时再读一次核验
  // 状态（loadIdentityStatus 固定两次并行查询，不随数据量增长，写法同
  // 上面的 suspension），下发状态本身——详情提示用它取 Jobs 横幅同一
  // 条键；其余原因 / 非 open / 本单 Worker 不多查这次。状态是 verified
  //（grabBlockerFor 与这次查询之间恰好核验通过的竞态）时页面回落原
  // 通用文案，不显示已通过的横幅。
  const identityStatus: WorkerIdentityStatus | null =
    grabBlocker?.code === "identityUnverified"
      ? (
          await loadIdentityStatus(
            getServerIdentityVerificationStore(),
            user.id,
            localDayKey(new Date()),
          )
        ).status
      : null;
  // Requester 的 Bad-faith Flag 中性提示（#439，GLOSSARY「Bad-faith
  // Flag」）：只在提示会显示时（open 且不是本单 Worker）查，只下发算出
  // 的布尔值——事件里的理由、operatorId、次数都不进 loader 数据，也不打
  // 日志。Organization 单的 requesterId 就是 orgId，直接按它查（ADR
  // 0007，#438 decided）。按 (requester_id, seq) 索引查一次，不随全表
  // 数据量增长；每次请求现查，不做进程内缓存（多实例约束）。
  const requesterFlagged =
    job.status === "open" && myAssignmentId === null
      ? isBadFaithFlagActive(
          await disputes.badFaithFlagEventsFor(job.requesterId),
        )
      : false;
  // 所需 Credential 的 { id, name }（#501）：类型名单每次请求现查，不做
  // 模块级缓存（多实例约束）。不按 active 过滤——Job 发布后类型被停用，
  // 这项要求仍保留、名称照常显示（#493：停用只是不再接受新申请）；名称
  // 按界面语言取（credential_types.names 只有 en / zh-CN 两键，写法同
  // operator.credentials.tsx），查不到的类型回落显示 id。只带类型 id 和
  // 名称，不带 Worker 的执照号、证件照片之类信息。
  const repository = getServerRepository();
  // Organization 名称（#748，ADR 0007）：Organization 单的 requesterId 就是
  // orgId，查到就下发 name（不显示发布的 Member）；个人 Requester 查不到
  // Organization，下发 null。只下发 name，nzbn / gstNumber 不进 loader
  // 数据。直接读 Organization 不违反 conventions 的「不直接读 Job」。
  // Worker 常驻资料（#2426）：算到取货点距离用，固定多查 1 次（按 userId
  // 取一行，不随数据量增长），三条互不依赖的查询并行走。第四条是时间
  // 重叠提醒（#3118）：与 grabBlocker 同一条件（open 且不是本单 Worker）
  // 才查——本单 Worker / 非 open 时 overlaps 恒空，不值得多查一次；一条
  // 查询按 workerId 带回进行中单的时间窗，不随数据量增长（#1101）。
  const [credentialTypes, organization, profile, inProgressWindows] =
    await Promise.all([
      repository.listCredentialTypes(),
      repository.getOrganization(job.requesterId),
      repository.getWorkerProfile(user.id),
      job.status === "open" && myAssignmentId === null
        ? repository.listInProgressAssignmentWindows(user.id)
        : Promise.resolve([]),
    ]);
  // 与本单时间重叠的进行中单（#3118，Grab 按钮上方的提前说明）：按
  // windowsOverlap（半开区间，首尾相接不算）过滤并排除本单，逐字段
  // 下发标题与服务端按语言格式化好的时间窗口——地址、价格等其他 Job
  // 字段不进 loader 数据。条件不成立时上面已是 []，这里不再判一次。
  const overlaps = inProgressWindows
    .filter(
      (w) =>
        w.jobId !== job.id && windowsOverlap(w.timeWindow, job.timeWindow),
    )
    .map((w): OverlapNotice => ({
      title: w.title,
      timeWindow: formatTimeWindow(w.timeWindow, lang),
    }));
  // Job 发布照片（#2268，#1492 拆 5/6）：详情页的可见口径
  //（visibleJobAndAssignment）比照片宽（缺 Credential、Favorite
  // 专属期等的 Worker 打得开详情，#1492 评论 Q1–Q3），照片按
  // /photos/:ref 同一份 canViewJobPhoto 另判一次（#2267）：判不可见就
  // 不查 refs、下发空数组（页面整块不渲染，地址不出 loader）。Worker
  // 分支的放行依据（上面已查的本单 Assignment——getAssignmentForJob
  // 跳过已放弃的，开放阶段 / Credential / Block 懒查）与 photos.tsx
  // 共用 workerPhotoAccessFor；成员关系回调与 photos.tsx 同一份，只有
  // 非 Worker 分支会用到。listJobPhotoRefs 按 position 升序。
  const isOrgMember = (orgId: string, userId: string): Promise<boolean> =>
    repository
      .getOrganizationMember(orgId, userId)
      .then((m) => m !== undefined);
  const photoVisible = await canViewJobPhoto(
    user,
    job,
    isOrgMember,
    workerPhotoAccessFor(repository, job, user, assignment),
  );
  const photoSrcs = photoVisible
    ? (await repository.listJobPhotoRefs(job.id)).map(
        (ref) => `/photos/${ref}`,
      )
    : [];
  const requiredCredentials = (job.requiredCredentials ?? []).map((id) => {
    const names = credentialTypes.find((type) => type.id === id)?.names;
    return {
      id,
      name: names === undefined ? id : names[lang === "en" ? "en" : "zh-CN"],
    };
  });
  // 内容翻译（#807）：标题 / 描述按阅读者语言取译文，串行 await（#806
  // 的决定；#2475 起翻译不再占数据库连接，串行仍保留）。
  // 同语言、翻译失败（记 `console.error`）都返回 undefined，页面照常
  // 显示原文（#28 人的决定）。标题语言按标题内容单独识别（#3677）：
  // jobs 表的标题没有语言字段，识别不出回落描述的语言。
  const translateContent = getServerContentTranslator();
  const translatedTitle = await translateContent(
    titleContent(job.title, job.description.lang),
    lang,
  );
  const translatedDescription = await translateContent(job.description, lang);
  // 到取货点的大约距离与送货单的取货到送达估算（#2426 / #2430）：与
  // 列表卡片同一口径（ADR 0009 / ADR 0017，suburb 中心点估算），loader
  // 在服务端取整后才下发，原始浮点不进 loader 数据。本模块带
  // nz-suburbs 大表，只能动态 import（照列表 loader 的写法）。#2430 起
  // getJob 带浏览口径，送达 suburb / city 已补回，两个距离都算得出来；
  // 查不到中心点（含没有常驻资料）对应键缺失，下发 null 后整段不渲染。
  // 常驻地址是位置隐私数据：只算给查看者本人，不写日志。
  const { jobDistancesKm } = await import("../core/job-distance");
  const { toJobKm, pickupToDropoffKm } = jobDistancesKm(profile, job);
  // 字段逐个列（conventions：不整体下发 Job）；时间窗口在服务端格式化。
  // 质保天数来自发布时的 Category 快照（#329）：没有快照的旧 Job 下发
  // null（页面显示「无质保」），N = 0 原样下发、同样显示「无质保」。
  return {
    // kind 区分三个 loader 分支（#2808、#3330）：equipmentMissing 说明
    // 卡、taken 精简卡（非本单 Worker 看已被抢走的单）与 detail 完整
    // 详情，页面组件开头按它分支。
    kind: "detail" as const,
    lang,
    title: job.title,
    translatedTitle,
    description: job.description,
    translatedDescription,
    priceCents: job.price,
    timeWindowText: formatTimeWindow(job.timeWindow, lang),
    status: job.status,
    // #1415：只有 grabbed 才是「已被抢走」；取消 / 过期的单是「无法
    // 抢单」（unavailable），两个键恒下发、互斥——open 时都是 false。
    taken: job.status === "grabbed",
    unavailable: job.status === "cancelled" || job.status === "expired",
    myAssignmentId,
    addressSuburb: job.addressSuburb ?? null,
    addressCity: job.addressCity ?? null,
    warrantyDays: job.category?.warrantyDays ?? null,
    // 到取货点的大约距离（#2426，已取整）：与列表卡片同一口径；文案在
    // 渲染时做，送货单写明「到取货点」（isDelivery）。
    distanceKm: toJobKm === undefined ? null : roundDistanceKm(toJobKm),
    isDelivery: job.category?.categoryId === "delivery",
    // 送达区域（#2430，ADR 0019）：浏览口径只补回 suburb / city，逐个
    // 字段下发；街道门牌、邮编、Pickup Reference 仍 restricted，不出现
    // 在 loader 数据里（Job 已不是 open / 非送货单两键缺失，下发 null）。
    dropoffSuburb: job.dropoffSuburb ?? null,
    dropoffCity: job.dropoffCity ?? null,
    // 取货到送达的估算距离（#2430，已取整）：非送货单或送达 suburb 查
    // 不到中心点是 null，页面不渲染距离行。
    pickupToDropoffKm:
      pickupToDropoffKm === undefined ? null : roundDistanceKm(pickupToDropoffKm),
    // 货物尺寸和重量（#689）：公开字段（JOB_FIELD_ACCESS），Worker 靠它们
    // 判断能不能拉；Pickup Reference 与送达街道门牌、邮编是 restricted，
    // 浏览口径也不放开，这里不下发。
    cargoSize: job.cargoSize ?? null,
    cargoWeightKg: job.cargoWeightKg ?? null,
    // 逐字段写（conventions）：只下发聚合，不带评分人 id 或单条评分。
    requesterRating: {
      average: requesterRating.average,
      count: requesterRating.count,
    },
    // waiting 时是 ISO 时刻（#744），可抢 / 本单 Worker 一律 null：两种
    // 情况都不显示「X 分钟后开放」，不用别的值区分 Favorite 与 Tier 够。
    opensAt: openPhase === undefined ? null : openPhase.opensAt.toISOString(),
    // 事先评估的唯一原因（#746）：码与缺的 Credential 类型 id；无原因
    //（可抢 / 非 open / 本单 Worker）两个键都是 null。
    grabBlocker: grabBlocker?.code ?? null,
    missing: grabBlocker?.missing ?? null,
    // 签证到期日（#2757）：primary 是 visaExpiresBeforeJob 时下发（页面
    // 按语言格式化进原因文案）；其余原因是 null。
    visaExpiresOn: grabBlocker?.visaExpiresOn ?? null,
    // 暂停原因与恢复时刻（#2815 X9）：primary 是 suspended 时下发
    //（页面按原因选文案并写明恢复时刻）；其余原因是 null。
    suspension,
    // 当前核验状态（#3307）：primary 是 identityUnverified 时下发（详情
    // 提示复用 Jobs 横幅同一条文案）；其余原因和无原因都是 null（不多查）。
    identityStatus,
    // 与本单时间重叠的进行中单（#3118）：只含标题与格式化好的时间窗口
    //（页面在 Grab 按钮上方提前说明是哪一单并禁用按钮），条件不成立 /
    // 无重叠都是空数组。
    overlaps,
    // Organization 名义发布时的名称（#748）：个人 Requester 的单是 null
    //（页面不渲染名称行）。
    organizationName: organization?.name ?? null,
    requiredCredentials,
    requesterFlagged,
    // Job 发布照片（#2268）：只下发拼好的地址（ref 不另编码，同
    // Requester 详情页 #2266），不可见 / 没有照片都是空数组。
    photoSrcs,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 时框架不走本模块的 meta（root ErrorBoundary 渲染），loaderData 是
  // undefined：回退默认语言 en（写法同 requester.jobs.$jobId.tsx）。
  return [
    { title: t(loaderData?.lang ?? "en", "worker.jobDetail.metaTitle") },
  ];
}

export async function action({ request, params }: Route.ActionArgs) {
  // 跨站 POST 不能抢单：先挡来源再动库。403 要 throw 交给 root
  // ErrorBoundary：return 裸 Response 会变成 actionData（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "worker");
  const marketplace = getServerMarketplace();
  // 404 检查同样走 getJob：disputes 接法与 loader 一致（#426）。
  // identity 接进 commandsFor（#2519）：grab 拦下身份核验未通过的 Worker。
  const commands = commandsFor(
    user,
    marketplace,
    undefined,
    undefined,
    getServerDisputes(),
    undefined,
    getServerIdentityVerificationStore(),
  );
  // 这里的 Job 留到 catch 里用（#3874）：提交前的状态能分清「本次抢单
  // 已提交、之后出错」和「他本来就持有这张单」（重复提交、503 后重试）。
  const before = await commands.getJob(params.jobId);
  if (before === undefined) {
    throw data(null, { status: 404 });
  }
  // 期望价格（#855，#751 之三）：表单带页面展示价格的整数分。缺失或
  // 非法 400（不回显输入、不写库），解析成 number 型 Cents 再传——Core
  // 用严格的 !== 比价（#961），传字符串会永远 priceChanged。
  // 读表单走共用的 readFormData（#326）：畸形 multipart / JSON 等收口成
  // 400；没有 content-type 的空 POST 直接 formData() 会抛 TypeError，当
  // 空表单处理（同 requester.jobs.$jobId），落到下面缺字段的 400。
  const form =
    request.headers.get("content-type") === null
      ? new FormData()
      : await readFormData(request);
  const expectedPrice = parseExpectedPriceCents(form.get("expectedPrice"));
  if (expectedPrice === null) {
    return data({ invalidExpectedPrice: true }, { status: 400 });
  }
  try {
    const assignment = await commands.grab(params.jobId, { expectedPrice });
    return redirect(`/worker/assignments/${assignment.id}`);
  } catch (error) {
    // Grab 限制的拒绝（#483）必须最先判断：抛 GrabRejectedError 时 Job
    // 仍是 open，落进下面的重读分支会把错误原样抛出变成 500。只回原因码
    //（不带 Job / Assignment 信息），页面按语言显示文案。
    if (isGrabRejectedError(error)) {
      // credentialMissing（#501）多带 missing（缺少项的类型 id，顺序与
      // Job 一致）：Core 侧是 readonly，复制成新数组再下发；action 不查
      // 名称，页面用 loader 的 id→name 映射转。其余 code 不带额外字段。
      if (error.code === "credentialMissing") {
        return data(
          { grabRejected: error.code, missing: [...(error.missing ?? [])] },
          { status: 409 },
        );
      }
      return data({ grabRejected: error.code }, { status: 409 });
    }
    // Core 对「Job 已不是 open」抛普通 Error（app/core/marketplace/
    // assignments.ts 的 grab），没有错误类可以判断：catch 后重读 Job，
    // 按最新状态分流（#1415）——grabbed 先查 Assignment 归属（#3874）：
    // 不是当前 Worker 的才是被别人抢走，409 + taken；cancelled /
    // expired 是这张单没法再抢，409 + unavailable；其余（Job 仍 open，
    // 或读不到）原样抛出。不按消息字符串匹配。
    // 高并发下 grab 还会以「数据库繁忙」失败（#3751）：锁等待超时、
    // 池取连接超时（含 catch 里重读时再次撞上）。仍先重读再分类——
    // 「已被抢」不能误判成 busy，重读是 grabbed 就按下面的归属判断
    // 分流；原错误是忙、或重读本身抛忙时返回 503 + busy，不在服务端
    // 自动重试：重试要再占一条池连接，只会放大拥塞。其余照旧抛出。
    const busy = isDbBusyError(error);
    let latest: Awaited<ReturnType<typeof commands.getJob>>;
    try {
      latest = await commands.getJob(params.jobId);
    } catch (rereadError) {
      if (busy || isDbBusyError(rereadError)) {
        return data({ busy: true }, { status: 503 });
      }
      throw rereadError;
    }
    if (latest?.status === "grabbed") {
      // 重读到 grabbed 不一定是「被别人抢走」（#3874）：claimJob 的事务
      // 已经提交、之后的步骤还可能抛错（仓库层提交后发 NOTIFY、连接在
      // 回包前断开），这时抛错的这个人其实已经抢到。core 里提交后的通知
      // 步骤自己兜住了，这里兜剩下的。先看这张单的 Assignment 归属：
      // 是当前 Worker 的、而且不是已撤回 / No-show 的行，才按成功路径处理
      //（302 到他的 Assignment），不然抢赢的人会以为没抢到；其余（不是
      // 他的、没有 Assignment、或是 withdrawn / No-show 行）回 409 taken。
      // getAssignmentForJob 取 abandonedAt 为空的最后一条，不只是「在用
      // 的那条」：Worker 放弃过的旧行写了 abandonedAt，不会把别人认成抢赢
      // 的人；但他以前在本单被判 No-show 的行（withdrawn + noShowAt、不写
      // abandonedAt）不会被跳过——重读 Job 与查归属是两次独立读取，现在
      // 的持有人恰好在两次之间放弃时，查询会退回到那条 No-show 行
      //（#3899）。所以光比 workerId 不够，还要排除已撤回（withdrawn）或
      // 记了 noShowAt 的行。不能只认 grabbed：Job 在签到、提交凭证、验收
      // 期间一直是 grabbed，持有人的 Assignment 却已是 checkedIn /
      // evidenceSubmitted 等，他用旧页面或重试再提交一次抢单，仍应 302
      // 回自己的 Assignment，而不是被告知「被别人抢走」。
      let assignment: Awaited<ReturnType<typeof marketplace.getAssignmentForJob>>;
      try {
        assignment = await marketplace.getAssignmentForJob(params.jobId);
      } catch (ownerLookupError) {
        // 归属没查到就不能下结论：不能回 taken（可能就是他自己抢到的），
        // 也不能当成功。忙错误按重读的口径回 503，Worker 重试后重读、
        // 查归属会落到正确的结果；其余原样抛出。
        if (busy || isDbBusyError(ownerLookupError)) {
          return data({ busy: true }, { status: 503 });
        }
        throw ownerLookupError;
      }
      if (
        assignment?.workerId === user.id &&
        assignment.status !== "withdrawn" &&
        assignment.noShowAt === undefined
      ) {
        // 提交前 Job 就是 grabbed：他本来就持有这张单（重复提交、503
        // 后重试），这次没有东西出错，不记日志。提交前不是 grabbed 才是
        // 「本次抢单已提交、之后出错」：原因只进服务端日志
        //（formatErrorForLog 已脱敏），不进响应——对 Worker 来说这次
        // 抢单是成功的。
        if (before.status !== "grabbed") {
          console.error(
            `grab ${params.jobId} committed but failed afterwards: ${formatErrorForLog(error)}`,
          );
        }
        return redirect(`/worker/assignments/${assignment.id}`);
      }
      return data({ taken: true }, { status: 409 });
    }
    if (latest?.status === "cancelled" || latest?.status === "expired") {
      return data({ unavailable: true }, { status: 409 });
    }
    if (busy) {
      return data({ busy: true }, { status: 503 });
    }
    throw error;
  }
}

// action 返回 4xx 时 React Router 默认不重跑 loader：抢单输给别人（409
// taken）后页面还停在打开时的 open 状态，按钮仍可点、没有任何提示
//（PR #292 评审阻断项）。409 时强制重读 loader，状态徽章与按钮都换成
// 最新的 Job；Grab 被拦（409 grabRejected）也走这里，重读后 Job 仍
// open——loader 事先评估仍有原因时按钮禁用并显示那一个原因（#746），
// 没有原因（竞争后到、priceChanged）按钮保持可用。
export function shouldRevalidate({
  actionStatus,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (actionStatus === 409) {
    return true;
  }
  return defaultShouldRevalidate;
}

export default function WorkerJobDetailPage() {
  // 重新获得焦点（标签页切回可见、窗口 focus）时重新拉取 loader（#3061，
  // #3031 部分 2b）：单已被别人抢走时，不点按钮就显示已被抢。
  useRevalidateOnFocus();
  const loaderData = useLoaderData<typeof loader>();
  // action 的 409 有三种形态，分开读（联合类型用 in 收窄）：taken＝已被
  // 抢走、unavailable（#1415）＝Job 已取消 / 过期，这两种按钮都变禁用
  //（文案不同）；grabRejected（#483）＝页面打开后才出现的拒绝
  //（priceChanged / 竞争），按钮保持可用、上方显示原因提示。
  // credentialMissing 再多带 missing（缺少项的类型 id，#501）。
  // 另有 503 busy（#3751）：数据库繁忙的落败提示，Job 多半仍 open，
  // 按钮保持可点、上方显示重试提示。
  // 必须放在所有 kind 分支的提前 return 之前：抢单输了的 409 加
  // shouldRevalidate 会把 loader 从 detail 重读成 taken，同一次挂载里
  // 分支切换时 hooks 数量不能变（React「Rendered fewer hooks」）。
  const actionData = useActionData<typeof action>();
  // #2808：只缺 Equipment 的说明卡分支。loader 已按 kind 区分并在这之前
  // 返回（不查评分、开放时刻等），这里只渲染缺的 Equipment 与补充入口，
  // 不读 Job 的任何字段（标题、价格、地址都不在 loader 数据里）。
  if (loaderData.kind === "equipmentMissing") {
    return (
      <Alert
        tone="warning"
        title={t(loaderData.lang, "worker.jobDetail.equipmentMissing.title")}
      >
        <p>{t(loaderData.lang, "worker.jobDetail.equipmentMissing.body")}</p>
        <ul className="mt-1 list-disc pl-4">
          {loaderData.missingEquipment.map((id) => (
            <li key={id}>{t(loaderData.lang, `common.equipment.${id}`)}</li>
          ))}
        </ul>
        <Button
          as="link"
          to="/worker/me"
          variant="secondary"
          className="mt-2"
        >
          {t(loaderData.lang, "worker.jobDetail.equipmentMissing.link")}
        </Button>
      </Alert>
    );
  }
  // 直链打开不能抢、也与自己无关的工单（PERM-029，#3330；#3424 扩到
  // 已取消 / 已过期）：closed 视图只渲染标题、状态徽标、一句说明和
  // 「返回工单大厅」入口——描述、价格、地址等详情都不在精简 loader
  // 数据里，页面上也没有。容器与底栏照 detail 的布局契约（min-h-full +
  // sticky bottom-0，MASTER.md 第 5 节），返回入口占原来按钮的位置；
  // accent 只给抢单（MASTER.md），这里用 secondary。本单 Worker 不进
  // 这里（loader 里 myAssignmentId 非 null、或本人有过任何历史
  // Assignment 时照旧下发 detail，见 loader 同名分支）。
  if (
    loaderData.kind === "taken" ||
    loaderData.kind === "cancelled" ||
    loaderData.kind === "expired"
  ) {
    return (
      <div className="flex min-h-full flex-col gap-4">
        <h2 className="text-lg font-semibold">{loaderData.title}</h2>
        <div>
          <StatusBadge
            status={loaderData.status}
            label={t(loaderData.lang, `common.status.${loaderData.status}`)}
          />
        </div>
        <p>{t(loaderData.lang, `worker.jobDetail.closed.${loaderData.kind}`)}</p>
        <div className="sticky bottom-0 -mx-4 -mb-4 mt-auto border-t border-border bg-background px-4 py-3">
          <Button
            as="link"
            to="/worker/jobs"
            variant="secondary"
            size="lg"
            className="w-full"
          >
            {t(loaderData.lang, "worker.jobDetail.backToList")}
          </Button>
        </div>
      </div>
    );
  }
  const {
    lang,
    title,
    translatedTitle,
    description,
    translatedDescription,
    priceCents,
    timeWindowText,
    status,
    taken: loaderTaken,
    unavailable: loaderUnavailable,
    myAssignmentId,
    addressSuburb,
    addressCity,
    warrantyDays,
    distanceKm,
    isDelivery,
    dropoffSuburb,
    dropoffCity,
    pickupToDropoffKm,
    cargoSize,
    cargoWeightKg,
    requesterRating,
    organizationName,
    requiredCredentials,
    photoSrcs,
    opensAt,
    grabBlocker,
    missing,
    visaExpiresOn,
    suspension,
    identityStatus,
    overlaps,
    requesterFlagged,
  } = loaderData;
  const taken = loaderTaken || (actionData !== undefined && "taken" in actionData);
  const unavailable =
    loaderUnavailable ||
    (actionData !== undefined && "unavailable" in actionData);
  const grabRejected =
    actionData !== undefined && "grabRejected" in actionData
      ? actionData.grabRejected
      : undefined;
  // 数据库繁忙的重试提示（#3751）：503 busy 只出现在 actionData——
  // Job 多半仍 open，loader 不重读，按钮保持可点。
  const busy = actionData !== undefined && "busy" in actionData;
  // 缺少项的类型 id：action 的 409 带了 missing（#501）就用它，否则用
  // loader 事先评估的 missing（#746）——两个来源只在各自分支渲染，
  // 名称映射共用同一份。
  const missingIds =
    actionData !== undefined && "missing" in actionData
      ? actionData.missing
      : missing;
  // alert 里逐项列名称（#501）：id→name 用 loader 的所需清单映射（含停用
  // 类型），查不到的类型回落显示 id 本身。
  const nameOfCredential = new Map(
    requiredCredentials.map((credential) => [credential.id, credential.name]),
  );
  const missingCredentials = missingIds?.map((id) => ({
    id,
    name: nameOfCredential.get(id) ?? id,
  }));

  const location = [addressSuburb, addressCity]
    .filter((part) => part !== null && part !== "")
    .join(", ");
  // 送达区域（#2430）：与列表卡片同一拼法（「suburb, city」，空段
  // 过滤），非送货单或 Job 已不是 open（两项 null）拼出空串，行不渲染。
  const dropoffArea = [dropoffSuburb, dropoffCity]
    .filter((part) => part !== null && part !== "")
    .join(", ");

  return (
    // min-h-full：内容不足一屏时也撑满外壳的滚动容器，mt-auto 才能把
    // 底部操作栏推到贴底（MASTER.md 第 5 节「底部固定操作栏」）。
    <div className="flex min-h-full flex-col gap-4">
      {/* 顶部：到手金额 + 状态（Job 价格即 Worker 到手金额，ADR 0004）。 */}
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm text-muted-foreground">
            {t(lang, "worker.jobDetail.youReceive")}
          </p>
          <p className="text-3xl font-bold tabular-nums">
            <Money cents={priceCents} lang={lang} />
          </p>
        </div>
        <StatusBadge
          status={status}
          label={t(lang, `common.status.${status}`)}
        />
      </div>
      {/* 标题只放译文纯文本：TranslatedText 是块级元素进不了 h2，
          原标题收进标题下方的「Show original」展开区（#807、#3373）。 */}
      <h2 className="text-lg font-semibold">
        <span className="flex flex-wrap items-center gap-3">
          {translatedTitle ?? title}
          {/* 标题是机翻内容时加标记（#3373）：写法同 Requester 详情页
              h1，全站样式一致；译文为空串按无译文处理（同 TranslatedText
              的口径）。 */}
          {translatedTitle ? <MachineTranslatedMark lang={lang} /> : null}
        </span>
      </h2>
      <TranslatedTitleOriginal
        lang={lang}
        translatedTitle={translatedTitle}
        original={title}
      />
      <Card>
        <p className="text-sm text-muted-foreground">
          {t(lang, "common.term.timeWindow")}
          <span className="ml-2 text-foreground tabular-nums">
            {timeWindowText}
          </span>
        </p>
        {/* 地点行（#2430，ADR 0019）：送货单标明这是取货区域（复用列表
            卡片 #2429 的「Pickup: {area}」文案，两边同一措辞）；非送货
            单保持原样。 */}
        {location && (
          <p className="mt-1 text-sm text-muted-foreground">
            {isDelivery ? (
              <span data-testid="job-pickup-area" className="text-foreground">
                {t(lang, "worker.jobs.pickupArea")
                  .split("{area}")
                  .join(location)}
              </span>
            ) : (
              <span className="text-foreground">{location}</span>
            )}
          </p>
        )}
        {/* 到取货点的大约距离（#2426）：与列表卡片同一口径——送货单写明
            「到取货点」（距离按取货点算），别的单只显示距离；查不到中心
            点（含没有常驻资料，null）整段不渲染。loader 已取整（原始
            浮点不下发，ADR 0017），nowrap 防止数字与单位断行。 */}
        {distanceKm !== null && (
          <p className="mt-1 text-sm text-muted-foreground">
            <span
              data-testid="job-distance"
              className="whitespace-nowrap tabular-nums"
            >
              {isDelivery
                ? `${formatDistanceKm(lang, distanceKm)} ${t(
                    lang,
                    "worker.jobs.distanceToPickup",
                  )}`
                : formatDistanceKm(lang, distanceKm)}
            </span>
          </p>
        )}
        {/* 送达区域与取货到送达距离（#2430，ADR 0019 / 0017）：只有
            开放中的送货单有（两项 null 时不渲染）；文案复用列表卡片
            #2429 的键，两边同一措辞。距离 loader 已取整，nowrap 防止
            数字与单位断行。 */}
        {isDelivery && dropoffArea !== "" && (
          <p className="mt-1 text-sm text-muted-foreground">
            <span data-testid="job-dropoff-area" className="text-foreground">
              {t(lang, "worker.jobs.dropoffArea")
                .split("{area}")
                .join(dropoffArea)}
            </span>
          </p>
        )}
        {isDelivery && pickupToDropoffKm !== null && (
          <p className="mt-1 text-sm text-muted-foreground">
            <span
              data-testid="job-pickup-to-dropoff"
              className="whitespace-nowrap tabular-nums"
            >
              {formatPickupToDropoffKm(lang, pickupToDropoffKm)}
            </span>
          </p>
        )}
        {/* 质保期（#329）：抢单前就能看到该 Category 的质保天数；
            N = 0 / 没有快照都按「无质保」整句显示（不拆标签 + 数值）。 */}
        <p className="mt-1 text-sm text-muted-foreground">
          {warrantyDays ? (
            <>
              {t(lang, "worker.jobDetail.warranty")}
              <span className="ml-2 text-foreground tabular-nums">
                {warrantyDays} {t(lang, "worker.jobDetail.warrantyDaysUnit")}
              </span>
            </>
          ) : (
            t(lang, "worker.jobDetail.noWarranty")
          )}
        </p>
        {/* 货物尺寸与重量（#689）：送货类 Job 的公开字段，Worker 靠它们
            判断能不能拉；非送货类 Job 两个都是 null，整块不渲染。重量带
            kg 单位（数字由组件拼，写法同 warrantyDaysUnit）。 */}
        {cargoSize !== null && (
          <p className="mt-1 text-sm text-muted-foreground">
            {t(lang, "worker.jobDetail.cargoSize")}
            <span className="ml-2 text-foreground">{cargoSize}</span>
          </p>
        )}
        {cargoWeightKg !== null && (
          <p className="mt-1 text-sm text-muted-foreground">
            {t(lang, "worker.jobDetail.cargoWeight")}
            <span className="ml-2 text-foreground tabular-nums">
              {cargoWeightKg} {t(lang, "worker.jobDetail.kgUnit")}
            </span>
          </p>
        )}
      </Card>
      <section>
        <h3 className="text-base font-semibold">
          {t(lang, "worker.jobDetail.descriptionTitle")}
        </h3>
        {/* 描述的原文收进 <details>（#807）：用户内容保存原文，界面上
            始终可以查看原文（#5）。标记与展开按描述字段自身判断（#3373）：
            描述没有译文时只显示原文，不挂标题的标记；原标题在标题下方
            的 TranslatedTitleOriginal 里。 */}
        <div className="mt-1 text-sm">
          <TranslatedText
            lang={lang}
            original={description.text}
            translated={translatedDescription}
          />
        </div>
      </section>
      {/* Job 发布照片（#2268）：不是现场证据，不加 PhotoWatermark；不可见
          或没有照片的单整块不渲染。区块与描述 / 所需资质同级；网格同
          Requester 详情页（#2266，sm 以上两栏）。 */}
      {photoSrcs.length > 0 && (
        <section>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.jobDetail.photosTitle")}
          </h3>
          <div className="mt-1 grid gap-2 sm:grid-cols-2">
            {photoSrcs.map((src, index) => (
              <img
                key={src}
                src={src}
                alt={`${t(lang, "worker.jobDetail.photoAlt")} ${index + 1}`}
                className="h-auto w-full"
              />
            ))}
          </div>
        </section>
      )}
      {/* 所需 Credential（#501）：Grab 前就列出这张单要求哪些资质；
          列表为空（不要求，含旧 Job）时整块不显示。名称由 loader 按
          界面语言拼好，这里只渲染。 */}
      {requiredCredentials.length > 0 && (
        <section>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.jobDetail.requiredCredentials")}
          </h3>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-sm">
            {requiredCredentials.map((credential) => (
              <li key={credential.id}>{credential.name}</li>
            ))}
          </ul>
        </section>
      )}
      {/* Organization 名称（#748，ADR 0007）：Organization 名义发布的单
          显示名称、不显示发布的 Member；个人单 organizationName 是 null，
          整行不渲染。名称是用户内容原样显示，不加文案键（企业名不走
          译名表）。 */}
      {organizationName !== null && (
        <p className="text-sm text-muted-foreground">
          <span className="text-foreground">{organizationName}</span>
        </p>
      )}
      {/* Requester 评分（#593）：Grab 前展示聚合值——平均分一位小数
          （formatRating 收 number，null 先挡掉）+ 条数；无评分整句显示
          「暂无评分」。数字与单位分开渲染（t 不支持插值，写法同 warranty，
          括号用 common.punct 的语言内标点）。 */}
      <p className="text-sm text-muted-foreground">
        {t(lang, "worker.jobDetail.requesterRating")}
        {requesterRating.average !== null ? (
          <span className="ml-2 text-foreground tabular-nums">
            {formatRating(requesterRating.average, lang)}
            {t(lang, "common.punct.openParen")}
            {requesterRating.count}{" "}
            {t(
              lang,
              requesterRating.count === 1
                ? "worker.jobDetail.ratingCountUnitOne"
                : "worker.jobDetail.ratingCountUnit",
            )}
            {t(lang, "common.punct.closeParen")}
          </span>
        ) : (
          <span className="ml-2 text-foreground">
            {t(lang, "worker.jobDetail.noRating")}
          </span>
        )}
      </p>
      {/* 底部固定操作栏（MASTER.md 第 5 节）：sticky 在外壳内容区的滚动
          容器底部贴住，整宽 ≥48px 的 accent 按钮——全站唯一的 accent。 */}
      <div className="sticky bottom-0 -mx-4 -mb-4 mt-auto border-t border-border bg-background px-4 py-3">
        {/* Bad-faith Flag 的中性提示（#439）：loader 只在 open 且不是本单
            Worker 时给 true；页面打开后才被抢走 / 取消（action 的 409）
            时同样收起。muted 小字、允许换行，不用 danger 或 Alert 样式。 */}
        {requesterFlagged && !taken && !unavailable ? (
          <p className="mb-2 text-sm break-words text-muted-foreground">
            {t(lang, "worker.jobDetail.requesterDisputeNotice")}
          </p>
        ) : null}
        <BottomAction
          lang={lang}
          myAssignmentId={myAssignmentId}
          taken={taken}
          unavailable={unavailable}
          opensAt={opensAt}
          priceCents={priceCents}
          grabBlocker={grabBlocker}
          grabRejected={grabRejected}
          busy={busy}
          missingCredentials={missingCredentials}
          visaExpiresOn={visaExpiresOn}
          suspension={suspension}
          identityStatus={identityStatus}
          overlaps={overlaps}
        />
      </div>
    </div>
  );
}

/** 底部操作栏的主操作，按优先级（if/else，不写嵌套三元）：本单
 *  Worker（#578）→ 去 Assignment 详情的入口——优先于 taken /
 *  unavailable（含 actionData 的 409），primary 不用 accent（MASTER.md
 *  把 accent 留给 Grab）；被别人抢走 → 禁用的「已被抢走」（被抢走的
 *  Job 可能还在 Priority Window 内，taken 先于 waiting 提示）；Job 已
 *  取消 / 过期（#1415）→ 禁用的「已无法抢单」（不是被谁抢走）；loader
 *  事先评估出不能 Grab 的原因（#746，openPhase 除外——落回下一分支的
 *  「X 分钟后开放」）→ 禁用的抢单按钮 + 唯一的原因提示，不渲染可提交的
 *  form；Priority Window 内 Tier 不够（#744，opensAt 非 null）→
 *  禁用的抢单按钮 + 「X 分钟后开放」（与列表卡片同一条文案；绕过禁用
 *  按钮 POST 被 409 拒时上方加一条拒绝提示，UAT4 X5）；open
 *  → 抢单（页面打开后才出现的拒绝走 action 的 409 grabRejected：
 *  priceChanged / 竞争，按钮保持可用、原因提示放按钮上方）。
 *  credentialMissing 的提示逐项列出缺少的 Credential 名称，并给出去
 *  申请的链接（#501）。与本单时间重叠的进行中单（#3118）在任何可显示
 *  抢单按钮的分支都在按钮上方提前说明是哪一单（primary 是
 *  timeWindowOverlap 时替换通用提示），可提交分支的重叠（loader 两次
 *  查询之间的竞态）同样禁用按钮；服务端 claimJob 的拦截不变。 */
function BottomAction({
  lang,
  myAssignmentId,
  taken,
  unavailable,
  opensAt,
  priceCents,
  grabBlocker,
  grabRejected,
  busy,
  missingCredentials,
  visaExpiresOn,
  suspension,
  identityStatus,
  overlaps,
}: {
  lang: Lang;
  myAssignmentId: string | null;
  taken: boolean;
  /** Job 已取消 / 过期（#1415）：与 taken 互斥，同样是禁用按钮。 */
  unavailable: boolean;
  /** Priority Window 内 Tier 不够时的开放时刻（#744，ISO）；可抢 /
   * 本单 Worker 是 null。 */
  opensAt: string | null;
  /** 页面展示的 Job 价格（loader 下发）：hidden input 回传给 action 比价
   * （#855），String(priceCents) 生成的一定是合法整数分形态。 */
  priceCents: number;
  /** loader 事先评估出的唯一原因（#746）；无原因 null。openPhase 不在
   * 这里拦（由 opensAt 分支的「X 分钟后开放」表达）。 */
  grabBlocker: GrabRejectedCode | null;
  grabRejected: GrabRejectedCode | undefined;
  /** 数据库繁忙的重试提示（#3751）：503 busy——按钮保持可点。 */
  busy: boolean;
  missingCredentials: { id: string; name: string }[] | undefined;
  /** 签证到期日（#2757）：primary 是 visaExpiresBeforeJob 时非 null，
   * 显示进原因文案；action 的 409 不带它，竞态时回退用 loader 的值。 */
  visaExpiresOn: string | null;
  /** 暂停原因与恢复时刻（#2815 X9）：primary 是 suspended 时非 null；
   * action 的 409 不带它，一律回退用 loader 的值。 */
  suspension: SuspensionNotice | null;
  /** 当前核验状态（#3307）：primary 是 identityUnverified 时非 null，
   * 拒绝提示复用 Jobs 横幅同一条文案；其余原因和无原因都是 null。 */
  identityStatus: WorkerIdentityStatus | null;
  /** 与本单时间重叠的进行中单（#3118）：loader 只下发标题与格式化好
   *  的时间窗口；空数组表示无重叠。 */
  overlaps: OverlapNotice[];
}) {
  if (myAssignmentId !== null) {
    return (
      <Button
        as="link"
        to={`/worker/assignments/${myAssignmentId}`}
        variant="primary"
        size="lg"
        className="w-full"
      >
        {t(lang, "worker.jobDetail.viewMyAssignment")}
      </Button>
    );
  }
  if (taken) {
    return (
      <Button variant="accent" size="lg" disabled className="w-full">
        {t(lang, "worker.jobDetail.taken")}
      </Button>
    );
  }
  if (unavailable) {
    return (
      <Button variant="accent" size="lg" disabled className="w-full">
        {t(lang, "worker.jobDetail.unavailable")}
      </Button>
    );
  }
  // 事先评估（#746）：服务端已确认这名 Worker 现在不能 Grab，按钮禁用
  // 并显示那一个原因，不再渲染可提交的 form（AC：按钮不可用 + 只显示
  // 一个原因）。openPhase 除外——它由下面的 opensAt 分支表达（#1049：
  // waiting 的文案是「X 分钟后开放」，不是拒绝）。
  const preEvaluated =
    grabBlocker !== null && grabBlocker !== "openPhase"
      ? grabBlocker
      : undefined;
  if (preEvaluated !== undefined) {
    return (
      <div className="flex flex-col gap-3">
        {/* 绕过禁用按钮提交被拒（UAT4 X5）：action 的 409 原因与事先
            评估不同时加一条原因 Alert；相同（#3061）时只加一行「抢单
            未成功」纯文本——不是 alert，下面那条原提示的 alert 计数
            保持 1，原因不显示两条；没有 409 时什么都不加。 */}
        {grabRejected !== undefined && grabRejected !== preEvaluated && (
          <GrabRejectedAlert
            lang={lang}
            code={grabRejected}
            missingCredentials={missingCredentials}
            visaExpiresOn={visaExpiresOn}
            suspension={suspension}
            identityStatus={identityStatus}
          />
        )}
        {grabRejected === preEvaluated && (
          <p className="text-sm text-muted-foreground">
            {t(lang, "worker.jobDetail.grabRejected.submitted")}
          </p>
        )}
        {/* 时间重叠的提前说明（#3118）：primary 就是 timeWindowOverlap 时
            用写明是哪一单的具体说明替换通用提示（不重复显示，用户
            2026-12-27 decided）；是别的原因（暂停、并发上限等）时照旧
            显示那个原因，说明放在它下面。overlaps 意外为空时回退通用
            提示（grabBlockerFor 与本次查询之间状态变化的兜底）。 */}
        {preEvaluated === "timeWindowOverlap" && overlaps.length > 0 ? (
          <OverlapWarning lang={lang} overlaps={overlaps} />
        ) : (
          <GrabRejectedAlert
            lang={lang}
            code={preEvaluated}
            missingCredentials={missingCredentials}
            visaExpiresOn={visaExpiresOn}
            suspension={suspension}
            identityStatus={identityStatus}
          />
        )}
        {preEvaluated !== "timeWindowOverlap" && overlaps.length > 0 && (
          <OverlapWarning lang={lang} overlaps={overlaps} />
        )}
        <Button variant="accent" size="lg" disabled className="w-full">
          {t(lang, "worker.jobDetail.grab")}
        </Button>
      </div>
    );
  }
  // Priority Window（#744）：还没到能抢的时候，按钮禁用、提示与列表
  // 卡片同一条。分钟数渲染时现算（loader 只下发 opensAt，#744 的
  // decided 评论），suppressHydrationWarning 兜跨分钟边界的 ±1 差异；
  // 绕过禁用按钮直接 POST 被服务端 409 openPhase 拒时（UAT4 X5），倒
  // 计时上方显示同一条拒绝提示（重读 loader 后仍落在本分支，按钮保持
  // 禁用、不渲染 form）。
  if (opensAt !== null) {
    return (
      <div className="flex flex-col gap-3">
        {grabRejected !== undefined && (
          <GrabRejectedAlert
            lang={lang}
            code={grabRejected}
            missingCredentials={missingCredentials}
            visaExpiresOn={visaExpiresOn}
            suspension={suspension}
            identityStatus={identityStatus}
          />
        )}
        <p
          suppressHydrationWarning
          className="text-sm text-muted-foreground"
        >
          {t(lang, "workerOpenPhase.opensInMinutes")
            .split("{minutes}")
            .join(
              String(minutesUntilOpen(new Date(opensAt), new Date())),
            )}
        </p>
        {/* 时间重叠的提前说明（#3118）：还没到能抢的时候也提前说明，让
            Worker 到点后不必再撞一次 409。 */}
        {overlaps.length > 0 && <OverlapWarning lang={lang} overlaps={overlaps} />}
        <Button variant="accent" size="lg" disabled className="w-full">
          {t(lang, "worker.jobDetail.grab")}
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {/* 页面打开后才出现的拒绝（#483）：Job 仍 open，按钮保持可用，原因
          提示放在按钮上方（Alert 自带 role="alert"）。loader 事先评估
          的分支（#746）上面已经 return，走到这里 grabBlocker 是 null 或
          openPhase。 */}
      {grabRejected !== undefined && (
        <GrabRejectedAlert
          lang={lang}
          code={grabRejected}
          missingCredentials={missingCredentials}
          visaExpiresOn={visaExpiresOn}
          suspension={suspension}
          identityStatus={identityStatus}
        />
      )}
      {/* 数据库繁忙的重试提示（#3751）：锁等待 / 池取连接超时的落败方
          拿 503 busy——不是「已被抢走」，Job 多半仍 open，按钮保持
          可点，只提示稍后再试（Alert 自带 role="alert"）。 */}
      {busy && (
        <Alert tone="warning">
          <p>{t(lang, "worker.jobDetail.busy")}</p>
        </Alert>
      )}
      {/* 时间重叠的提前说明（#3118）：loader 算 grabBlocker 与查时间窗
          之间可能刚好抢进一张重叠单（竞态），走到这里仍有重叠时同样
          说明并禁用按钮；服务端 409 照旧兜底。 */}
      {overlaps.length > 0 && <OverlapWarning lang={lang} overlaps={overlaps} />}
      <Form method="post">
        {/* 期望价格（#855）：Worker 看到的价格随表单回传，action 与 Job
            当前价格比价（Core 抛 priceChanged → 409 分支）。 */}
        <input type="hidden" name="expectedPrice" value={String(priceCents)} />
        <Button
          type="submit"
          variant="accent"
          size="lg"
          className="w-full"
          disabled={overlaps.length > 0}
        >
          {t(lang, "worker.jobDetail.grab")}
        </Button>
      </Form>
    </div>
  );
}

/** 时间重叠的提前说明（#3118）：一张时写明是哪一单（含时间窗口），
 *  多张时以第一张（按 seq 升序，最早接的一单）开头、写明总张数——
 *  zh 用 {total}（重叠总张数），en 用 {others}（总数减一），两个占位
 *  都传给 fillTemplate。标题显示原文（React 转义即可），时间窗口是
 *  loader 按界面语言格式化好的文字，服务端 claimJob 的重叠拦截照旧
 *  兜底（#479）。 */
function OverlapWarning({
  lang,
  overlaps,
}: {
  lang: Lang;
  overlaps: OverlapNotice[];
}) {
  const first = overlaps[0];
  if (first === undefined) {
    return null;
  }
  const message =
    overlaps.length === 1
      ? fillTemplate(t(lang, "worker.jobDetail.overlapWarning.one"), {
          title: first.title,
          time: first.timeWindow,
        })
      : fillTemplate(t(lang, "worker.jobDetail.overlapWarning.many"), {
          title: first.title,
          others: String(overlaps.length - 1),
          total: String(overlaps.length),
        });
  return (
    <Alert tone="warning" data-testid="overlap-warning">
      <p>{message}</p>
    </Alert>
  );
}

/** Grab 被拦的原因提示（#483 / #501 / #746 / #2757 / #3029）：warning Alert（自带
 *  role="alert"），credentialMissing 逐项列出缺少的 Credential 名称
 *  并给出去 /worker/credentials 申请的链接（#501），identityUnverified
 *  给出去 /worker/identity 的链接（#2519），workRightsExpired 给出去
 *  /worker/identity 更新工作权利的链接（#3029），workRightsPendingReview
 *  只显示「审核中」文案、不给链接（#3073：提交已在排队审），visaExpiresBeforeJob 显示
 *  按语言格式化的签证到期日（#2757，t 不支持插值，用 fillTemplate 填
 *  {date}），suspended 按暂停原因选键并填恢复时刻（#2815 X9，
 *  fillTemplate 填 {until}），其余码显示单条文案。loader 事先评估
 * （按钮禁用，#746）与 action 的 409（按钮保持可用）两处共用；名称、
 *  暂停恢复时刻由页面从 loader 的数据传进来。 */
function GrabRejectedAlert({
  lang,
  code,
  missingCredentials,
  visaExpiresOn,
  suspension,
  identityStatus,
}: {
  lang: Lang;
  code: GrabRejectedCode;
  missingCredentials: { id: string; name: string }[] | undefined;
  visaExpiresOn: string | null;
  /** 暂停原因与恢复时刻（#2815 X9）：code 是 suspended 时按 cause 选
   * 文案键、用 fillTemplate 填 {until}；一律用 loader 的值（action 的
   * 409 不带它）。 */
  suspension: SuspensionNotice | null;
  /** 当前核验状态（#3307）：code 是 identityUnverified 时，identityStatus
   * 非 verified 就用 Jobs 横幅同一条文案键（identityBannerKey，受限
   * 文案统一）；null（loader 没查）或 verified（竞态兜底）回落原通用
   * 文案。 */
  identityStatus: WorkerIdentityStatus | null;
}) {
  if (code === "suspended") {
    // loader 的权威评估（#746）：事先评估命中 suspended 时 suspension
    // 必非 null；为 null 只剩「action 409 回 suspended 后 loader 重读、
    // 暂停恰好到期」的竞态——此时已无暂停可言（按钮也回到可用态），
    // 不再显示任何暂停文案，也不回退旧的通用文案。
    if (suspension === null) {
      return null;
    }
    return (
      <Alert tone="warning">
        <p>
          {fillTemplate(
            t(lang, `worker.jobDetail.grabRejected.suspended.${suspension.cause}`),
            { until: suspension.untilText },
          )}
        </p>
      </Alert>
    );
  }
  if (code === "credentialMissing" && missingCredentials !== undefined) {
    return (
      <Alert tone="warning">
        <p>
          {t(lang, GRAB_REJECTED_MESSAGE_KEYS[code])}
          {t(lang, "common.punct.colon")}
        </p>
        <ul className="mt-1 list-disc pl-4">
          {missingCredentials.map((credential) => (
            <li key={credential.id}>{credential.name}</li>
          ))}
        </ul>
        <Button
          as="link"
          to="/worker/credentials"
          variant="secondary"
          className="mt-2"
        >
          {t(lang, "worker.jobDetail.applyCredentials")}
        </Button>
      </Alert>
    );
  }
  if (code === "identityUnverified") {
    // 受限文案统一（#3307）：详情提示与 Jobs 横幅同一套（同一状态同一
    // 句话）；identityStatus 没查到或恰好已核验时回落原通用文案。
    const messageKey =
      identityStatus !== null && identityStatus !== "verified"
        ? identityBannerKey(identityStatus)
        : GRAB_REJECTED_MESSAGE_KEYS[code];
    return (
      <Alert tone="warning">
        <p>{t(lang, messageKey)}</p>
        <Button
          as="link"
          to="/worker/identity"
          variant="secondary"
          className="mt-2"
        >
          {t(lang, "identity.grab.link")}
        </Button>
      </Alert>
    );
  }
  if (code === "workRightsExpired") {
    // 工作权利（签证）过期（#3029，R5-08）：链接同样去 /worker/identity
    //（工作权利在同一页提交），文案说更新签证信息。
    return (
      <Alert tone="warning">
        <p>{t(lang, GRAB_REJECTED_MESSAGE_KEYS[code])}</p>
        <Button
          as="link"
          to="/worker/identity"
          variant="secondary"
          className="mt-2"
        >
          {t(lang, "identity.grab.workRightsLink")}
        </Button>
      </Alert>
    );
  }
  if (code === "visaExpiresBeforeJob" && visaExpiresOn !== null) {
    return (
      <Alert tone="warning">
        <p>
          {fillTemplate(t(lang, GRAB_REJECTED_MESSAGE_KEYS[code]), {
            date: formatDayKey(visaExpiresOn, lang),
          })}
        </p>
      </Alert>
    );
  }
  return <Alert tone="warning">{t(lang, GRAB_REJECTED_MESSAGE_KEYS[code])}</Alert>;
}
