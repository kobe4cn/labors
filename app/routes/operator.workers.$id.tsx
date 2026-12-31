// /operator/workers/:id（#2015，Ban 1c-3）：运营后台的 Worker 详情页。
// 大标题是 Worker 名字（#2699；没有名字时显示「工人详情」，不下发 id），
// 下方依次是身份核验区块与「Ban 历史」区块：按 seq 升序列出该 Worker 的
// 全部下 Ban / 解除事件（workerBanHistory 一次查回，查库次数不随历史条数
// 增长）。普通运营与财务都放行（ADR 0006）；
// 布局 loader 虽然也调了 requireOperator，但两个 loader 并行执行，本页必须
// 自己挡。id 形状非法、不存在或不是 Worker 时 core 都抛 invalid_worker，
// 页面统一转 404，不区分「不存在」与「不是 Worker」。姓名按 displayName →
// 种子预置名 → id 的口径一次批量取（loadUserNames），动作、时间、到期日都
// 在服务端按语言拼好；不下发手机号（ADR 0013）。到期日的显示口径同列表页：
// 到期时刻是「最后有效日次日的 NZ 00:00」，显示 Operator 定的那一天要往前
// 退 1 毫秒再取日期。页头有返回列表的链接（#1940），写法照 Claim 详情页。
// 页头旁显示 Worker 头像（#2522，ADR 0021）：Operator 不受 Requester 的
// 7 天窗口限制，有通过的核验就显示。页头与 Ban 历史表之间有只读的身份
// 核验区块（#2649，15b/15；#2683 并入）：状态、证件类型、有效期、最近一次
// 审核时间（按界面语言格式化）、被驳回过时的最近一次驳回理由，以及证件照
// 是否已删除、证件照与自拍。工作权利（#2760，ADR 0023）：同一区块加显
// 类型与签证到期日，推导与 Worker 核验页同一口径（workRightsStatusFrom）；
// 法定姓名、证件号码与签证号码不在本页显示（用户 2026-12-23 拍板，ADR
// 0021）：loader 不解密，也不下发明文与任何 *Enc 密文。五个核验查询各一次、并行，次数不随记录条数与有无「调查中」标记
// 变化。身份核验区块之后是只读的「Reliability」区块（#2820，UAT R4
// G2-a）：分数、门槛、状态与按时间倒序的扣分明细，口径与 /worker/me
// 同一个 reliabilityFor 现算；明细行只有种类 / 日期 / 分值，assignmentId、
// claimId、Job 标题与地址都不下发，撤销的 No-show 显示「已撤销，已还
// {n} 分」且分数里没扣（#2692 读取层跳过的口径不变）。Reliability 之前
// 是只读的「银行账户」区块（#2825，UAT R4 Q2）：户名、掩码账号与最后
// 更新时间（loader 已按语言拼好），或「未填写银行账户」；只有掩码，
// 完整账号不在本页出现（ADR 0015），general 与 finance 两档都显示。
// 银行账户之后是只读的「资质」区块（#2827，UAT R4 Q2 2/2）：该 Worker
// 全部 Credential 的类型名、状态与到期日，状态与到期日的口径和 Worker
// 自己的页面同源（credentialState / credentialExpiresOn，credential-display
// 共用）；白名单映射，证书照片 ref 与执照号不下发，审核仍在
// /operator/credentials。
// 身份核验区块在工作权利两行下带证明文件（#2825）：与证件照同一套
// /photos/:ref 访问控制（只有 Operator 能打开），已按保留期删除显示
// 「已删除」，没上传或 ref 形状不合格整行不渲染。「调查中，暂停删除」标记由本页 action 接上（#2650，15c/15）：
// general、finance 两档都能标记 / 取消，原因必填；存储与删除调度跳过已
// 由 #2532 / #2524 做好。标记顺序依次挡下：跨站 POST、非 Operator、
// 未知 intent、形状非法的 id、不存在或不是 Worker（统一 404，不暴露目标
// 是否存在），被挡时 hold 不变；原因可能含个人信息（ADR 0021），不进日志。
import { Link, data, redirect, useActionData, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.workers.$id";

import { commandsFor } from "../auth/commands";
import { requireOperator } from "../auth/session.server";
import { type AuditEntry } from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import { credentialState } from "../core/credential";
import type { CredentialType, WorkerCredential } from "../core/ports";
import { isPlausibleId } from "../core/ids";
import {
  identityStatusFromLatest,
  type IdentityVerification,
  type LatestRejection,
} from "../core/identity-verification";
import { isWorkerBanError, type ReliabilityDetail } from "../core/marketplace";
import {
  getServerIdentityVerificationStore,
  getServerMarketplace,
} from "../core/marketplace.server";
import type { WorkerBanEvent } from "../core/worker-ban-state";
// Credential 区块（#2827）的展示口径与 Worker 自己的页面同源。
import {
  credentialExpiresOn,
  credentialTypeName,
} from "../credentials/credential-display";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t, type Lang } from "../i18n";
import { formatDateTime, formatDayKey, localDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { fillTemplate } from "../i18n/template";
import { parseRetentionHoldReason } from "../operator/retention-hold-reason";
import { singleString } from "../operator/category-form";
import {
  WorkerIdentitySection,
  holdReasonErrorOf,
  type WorkerIdentityDetailsView,
  type WorkerIdentityView,
} from "../operator/worker-identity-section";
import {
  WorkerBankAccountSection,
  type WorkerBankAccountView,
} from "../operator/worker-bank-account-section";
import {
  WorkerCredentialsSection,
  type WorkerCredentialRowView,
} from "../operator/worker-credentials-section";
import {
  WorkerReliabilitySection,
  type WorkerReliabilityFactorRow,
  type WorkerReliabilityView,
} from "../operator/worker-reliability-section";
import {
  RELIABILITY_CONFIG,
  type ReliabilityFactor,
} from "../core/reliability";
import { loadUserNames } from "../operator/user-names";
import { workerAvatarSrc } from "../photos/avatar-src";
import { isValidPhotoRef } from "../photos/photo-ref";
import { Card, CardHeader, CardTitle } from "../ui/card";
import {
  workRightsStatusFrom,
  type WorkRightsStatusName,
} from "../worker/work-rights-status";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { PageHeader } from "../ui/page-header";
import { WorkerAvatar } from "../ui/worker-avatar";

/** 历史一行：动作、操作人姓名、时间、理由、到期日已在服务端按语言拼好。 */
type HistoryRow = {
  actionLabel: string;
  operatorName: string;
  at: string;
  reason: string;
  expiresLabel: string;
};

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：普通运营和财务都能看（ADR 0006）。
  const user = await requireOperator(request);
  // user 已在手，经 opts 传入：getLang 不再重复读一次用户。
  const lang = await getLang(request, { user });
  // core 对 id 形状非法、不存在、不是 Worker 都抛 invalid_worker：统一
  // 404（不暴露目标是否存在），写法照 operator.warranty-claims.$claimId。
  // Reliability 明细（#2820）走同一个 404 门：两个只读命令并行（各一次
  // requireBanTarget 查用户，明细另读一次 Assignment，次数固定）。
  let events: WorkerBanEvent[];
  let reliabilityDetail: ReliabilityDetail;
  const commands = commandsFor(user, getServerMarketplace());
  try {
    [events, reliabilityDetail] = await Promise.all([
      commands.workerBanHistory(params.id),
      commands.workerReliability(params.id),
    ]);
  } catch (error) {
    if (isWorkerBanError(error) && error.code === "invalid_worker") {
      throw data(null, { status: 404 });
    }
    throw error;
  }
  // 身份核验区块（#2649 / #2683）：五个核验查询并行、各一次，次数不随
  // 记录条数与有无「调查中」标记变化。latestVerifiedFor 取最新一条通过的
  // 记录（#2648），「当前通过」的判定与 verifiedWorkerIds 同口径（最新一条
  // verified 的有效期 >= 今天）；latestRejectedFor 复用审核页的批量查询
  //（#2664），只传本 Worker 一个 id。证明文件（#2825）与证件照同一套
  // 判断：undeletedWorkRightsProofsFor 只回未删的 {id, ref}；银行账户
  //（#2825）也在这里并行查一次，返回类型上就只有掩码（ADR 0015）。
  const identityStore = getServerIdentityVerificationStore();
  const [
    latest,
    latestVerified,
    latestRejections,
    hold,
    undeletedIdPhotos,
    undeletedWorkRightsProofs,
    bankAccount,
    credentials,
    credentialTypes,
  ] = await Promise.all([
    identityStore.latestFor(params.id),
    identityStore.latestVerifiedFor(params.id),
    identityStore.latestRejectedFor([params.id]),
    identityStore.retentionHoldFor(params.id),
    identityStore.undeletedIdPhotosFor(params.id),
    identityStore.undeletedWorkRightsProofsFor(params.id),
    getServerRepository().getWorkerBankAccount(params.id),
    // Credential 区块（#2827）：记录与类型各一次，次数不随条数增长；
    // 类型含停用的（停用类型的历史记录也要显示名称）。
    getServerRepository().listWorkerCredentials(params.id),
    getServerRepository().listCredentialTypes(),
  ]);
  const today = localDayKey(new Date());
  const summary = identityStatusFromLatest(
    latest,
    latestVerified !== undefined && latestVerified.expiresOn >= today,
  );
  // 工作权利（#2760，ADR 0023）：与 Worker 核验页同一口径推导；只取类型与
  // 签证到期日两个展示字段，签证号码既不解密也不下发（记录上的 visaNumberEnc
  // 原样留在 Store 里）。
  const workRights = workRightsStatusFrom(latest, latestVerified, today);
  // Worker 本人 + 各事件的操作人 + 标记的操作人（hold.by 并进同一批，
  // 不单独查），去重后一次批量取（查库次数不随行数与人数增长，#1396）；
  // 名字的回落口径集中在 loadUserNames。
  const nameOf = await loadUserNames(
    getServerRepository(),
    [
      params.id,
      ...events.map((event) => event.operatorId),
      ...(hold === null ? [] : [hold.by]),
    ],
    lang,
  );
  // 头像在 404 门之后查（id 已确认是 Worker）；没有通过的核验时为 null。
  const avatarSrc = await workerAvatarSrc(identityStore, params.id);
  const identity: WorkerIdentityView = {
    status: summary.status,
    pendingResubmission: summary.pendingResubmission === true,
    details:
      latest === undefined
        ? null
        : identityDetailsOf(
            lang,
            latest,
            latestVerified,
            latestRejections.get(params.id),
            undeletedIdPhotos,
            undeletedWorkRightsProofs,
          ),
    hold:
      hold === null
        ? null
        : {
            reason: hold.reason,
            operatorName: nameOf(hold.by),
            atLabel: formatDateTime(hold.at, lang),
          },
    // 类型与签证到期日按 workRightsStatusFrom 的推导结果原样下发；页面不
    // 单独渲染审核时间（details.reviewedAtLabel 已有），只随 loader 带上
    // 状态来源记录的 reviewedAt。
    workRights: {
      type: workRights.type,
      visaExpiresOn: workRights.visaExpiresOn,
      reviewedAt: workRightsReviewedAtOf(workRights.status, latest, latestVerified),
    },
  };
  // 逐行下发拼好的展示串：行里没有手机号，也没有 User 对象。workerName
  // 在 loadUserNames 回落到 id 时下发 null（#2699）：页面显示兜底标题，
  // id 不进页面。
  const workerName = nameOf(params.id);
  return {
    lang,
    workerName: workerName === params.id ? null : workerName,
    avatarSrc,
    rows: events.map((event) => historyRowOf(lang, event, nameOf)),
    identity,
    // 逐字段挑（不展开对象，不下发 userId）：返回类型上就只有掩码
    //（ADR 0015），更新时间串在这里按界面语言拼好。
    bankAccount:
      bankAccount === undefined
        ? null
        : {
            accountName: bankAccount.accountName,
            accountNumberMasked: bankAccount.accountNumberMasked,
            updatedAtLabel: formatDateTime(bankAccount.updatedAt, lang),
          },
    // Credential 区块（#2827）：白名单映射（见 credentialRowsOf），
    // photoRef / licenceNumber 不进下发数据。
    credentials: credentialRowsOf(lang, credentials, credentialTypes),
    reliability: reliabilityViewOf(lang, reliabilityDetail),
  };
}

/**
 * Credential 区块的行（#2827）：白名单映射，只带 id、类型名、状态与
 * 到期日——photoRef、licenceNumber、rejectReason、reviewedBy 都不下发
 * （证书照片与执照号只在 /operator/credentials）。状态与到期日口径和
 * Worker 自己的页面同源（credentialState / credentialExpiresOn）；类型
 * 停用了也按 names 显示（listCredentialTypes 返回全部类型，回落见
 * credentialTypeName）。
 */
function credentialRowsOf(
  lang: Lang,
  credentials: WorkerCredential[],
  types: CredentialType[],
): WorkerCredentialRowView[] {
  const now = new Date();
  const namesOf = (typeId: string) =>
    types.find((type) => type.id === typeId)?.names;
  return credentials.map((credential) => ({
    id: credential.id,
    typeName: credentialTypeName(
      namesOf(credential.typeId),
      lang,
      credential.typeId,
    ),
    state: credentialState(credential, now),
    expiresOn: credentialExpiresOn(credential.expiresAt),
  }));
}

/**
 * Reliability 区块的视图（#2820）：分数与门槛来自同一份 assessment 与
 * RELIABILITY_CONFIG（不在页面写死 60 / 40）；停接单到期日按 NZ 本地日 +
 * 界面语言格式化（口径同 worker.me）。明细 = factors（撤销的 No-show 已
 * 按 #2692 在读取层跳过）+ overturnedNoShows（单独带出，显示「已撤销，
 * 已还 {n} 分」），合并后先按原始时间戳倒序、再格式化日期（格式化后的串
 * 只有日期，同日先后会丢；sort 稳定，同一时刻保持事件顺序）。行里只有
 * 种类 / 日期 / 分值：assignmentId、claimId、Job 标题与地址都不下发
 * （同 worker.me 的裁剪）。
 */
function reliabilityViewOf(
  lang: Lang,
  detail: ReliabilityDetail,
): WorkerReliabilityView {
  const dayOf = (at: Date) => formatDayKey(localDayKey(at), lang);
  const merged: Array<{ at: Date; row: WorkerReliabilityFactorRow }> = [
    ...detail.assessment.factors.map((factor) => ({
      at: factor.at,
      row: factorRowOf(factor, dayOf(factor.at)),
    })),
    ...detail.overturnedNoShows.map(
      (entry): { at: Date; row: WorkerReliabilityFactorRow } => ({
        at: entry.noShowAt,
        row: {
          kind: "noShow",
          overturned: true,
          day: dayOf(entry.noShowAt),
          points: fillTemplate(
            t(lang, "operator.workers.detail.reliability.overturned"),
            { n: String(RELIABILITY_CONFIG.deductions.noShow) },
          ),
        },
      }),
    ),
  ];
  merged.sort((a, b) => b.at.getTime() - a.at.getTime());
  return {
    score: detail.assessment.score,
    threshold: RELIABILITY_CONFIG.minScoreToGrab,
    suspendedUntilDay:
      detail.assessment.suspendedUntil === undefined
        ? null
        : dayOf(detail.assessment.suspendedUntil),
    factors: merged.map((entry) => entry.row),
  };
}

/** 一条扣分 → 一行展示：分值串在这里拼（「−」+ 扣分数，撤销行不扣分）。 */
function factorRowOf(
  factor: ReliabilityFactor,
  day: string,
): WorkerReliabilityFactorRow {
  switch (factor.kind) {
    case "abandonment":
      return {
        kind: "abandonment",
        severity: factor.severity,
        day,
        points: `−${factor.deduction}`,
      };
    case "noShow":
      return {
        kind: "noShow",
        overturned: false,
        day,
        points: `−${factor.deduction}`,
      };
    case "disputeLoss":
      return { kind: "disputeLoss", day, points: `−${factor.deduction}` };
    case "recovery":
      return {
        kind: "recovery",
        cause: factor.cause,
        day,
        points: `−${factor.deduction}`,
      };
    default: {
      const missing: never = factor;
      return missing;
    }
  }
}

/**
 * 最新一条核验记录的详情（记录只追加），逐字段挑、不展开记录对象（记录上
 * 带 legalNameEnc / idNumberEnc，不能下发）：证件类型、有效期与照片取
 * 最新一条。最近一次审核时间取最新一条通过与最近一次驳回两者 reviewedAt
 * 中较晚的那个（审核过的记录只会是这两种）；只要被驳回过就带最近一次驳回
 * 理由，当前已通过或待审核时也带（#2683 定的口径）。证件照删除时刻在记录
 * 上（#2524 只写时间戳、不清 ref），undeletedIdPhotosFor 不含这条记录即
 * 已删；ref 形状不合格（如种子数据的占位 ref）按没有照片处理，不拼
 * /photos 链接。工作权利证明（#2825，ADR 0023）同一套口径：删除只写
 * workRightsProofDeletedAt、不清 ref，undeletedWorkRightsProofsFor 不含
 * 这条记录即已删；ref 为空或形状不合格按没有证明处理（deleted 也是
 * false，整行不渲染，形状不合格不显示「已删除」）。
 */
function identityDetailsOf(
  lang: Lang,
  latest: IdentityVerification,
  latestVerified: IdentityVerification | undefined,
  latestRejection: LatestRejection | undefined,
  undeletedIdPhotos: readonly { id: string; idPhotoRef: string }[],
  undeletedWorkRightsProofs: readonly { id: string; workRightsProofRef: string }[],
): WorkerIdentityDetailsView {
  const idPhotoDeleted = !undeletedIdPhotos.some((photo) => photo.id === latest.id);
  const reviewedAt = laterOf(latestVerified?.reviewedAt, latestRejection?.reviewedAt);
  const workRightsProofRefOk = isValidPhotoRef(latest.workRightsProofRef);
  const workRightsProofUndeleted =
    workRightsProofRefOk &&
    undeletedWorkRightsProofs.some((proof) => proof.id === latest.id);
  return {
    documentType: latest.documentType,
    expiresOn: latest.expiresOn,
    reviewedAtLabel: reviewedAt === undefined ? null : formatDateTime(reviewedAt, lang),
    rejectReason: latestRejection?.rejectReason ?? null,
    idPhotoDeleted,
    idPhotoSrc:
      !idPhotoDeleted && isValidPhotoRef(latest.idPhotoRef)
        ? `/photos/${latest.idPhotoRef}`
        : null,
    selfieSrc: isValidPhotoRef(latest.selfieRef)
      ? `/photos/${latest.selfieRef}`
      : null,
    workRightsProofDeleted: workRightsProofRefOk && !workRightsProofUndeleted,
    workRightsProofSrc: workRightsProofUndeleted
      ? `/photos/${latest.workRightsProofRef}`
      : null,
  };
}

/** 两个可选时刻中较晚的一个；都没有时为 undefined。 */
function laterOf(a: Date | undefined, b: Date | undefined): Date | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

/**
 * 工作权利（#2760）的审核时间：状态取自哪条记录就取那条的 reviewedAt
 * （pending / rejected 取最新一条记录，verified / expired 取最新一条通过的
 * 记录），与 workRightsStatusFrom 的推导口径对应；none 没有审核记录，为
 * null。页面不单独渲染（details.reviewedAtLabel 已有），只随 loader 下发。
 */
function workRightsReviewedAtOf(
  status: WorkRightsStatusName,
  latest: IdentityVerification | undefined,
  latestVerified: IdentityVerification | undefined,
): Date | null {
  if (status === "pending" || status === "rejected") {
    return latest?.reviewedAt ?? null;
  }
  if (status === "verified" || status === "expired") {
    return latestVerified?.reviewedAt ?? null;
  }
  return null;
}

function historyRowOf(
  lang: Lang,
  event: WorkerBanEvent,
  nameOf: (id: string) => string,
): HistoryRow {
  // 到期列的显示口径同列表页 expiresLabelOf：解除（Unban）行不适用到期日
  // （解除事件固定不设到期），显示占位符「—」（不走字典）；下 Ban 不设
  // 到期显示「无到期日」，有值退 1 毫秒取 Operator 定的那一天。
  let expiresLabel: string;
  if (event.action === "unban") {
    expiresLabel = "—";
  } else if (event.expiresAt === null) {
    expiresLabel = t(lang, "operator.workers.noExpiry");
  } else {
    expiresLabel = localDayKey(new Date(event.expiresAt.getTime() - 1));
  }
  return {
    actionLabel:
      event.action === "ban"
        ? t(lang, "operator.workers.detail.action.ban")
        : t(lang, "operator.workers.detail.action.unban"),
    operatorName: nameOf(event.operatorId),
    at: formatDateTime(event.at, lang),
    reason: event.reason,
    expiresLabel,
  };
}

/**
 * 「调查中，暂停删除」标记（#2650）：intent=set 带原因、intent=clear 取消。
 * 写前依次挡下跨站 POST、非 Operator（不传 permission，两档都放行，ADR
 * 0006）、未知 intent、形状非法的 id、不存在或不是 Worker（统一 404），
 * 被挡时 hold 不变；原因校验失败返回 400 和字段错误，页面回显。标记时刻
 * 用调用 Store 前的当前时刻；标记人是登录 Operator（不读表单）。成功
 * redirect 回本页（POST → GET，区块按 loader 的新数据渲染）。
 */
export async function action({ request, params }: Route.ActionArgs) {
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireOperator(request);
  const form = await readFormData(request);
  // intent 值严格相等且恰好一个（getAll）：空串、大小写变体、重复键一律
  // 400，不落到任何分支。
  const intents = form.getAll("intent");
  const intent = intents.length === 1 ? intents[0] : undefined;
  if (intent !== "set" && intent !== "clear") {
    return data(null, { status: 400 });
  }
  // id 形状非法、不存在、不是 Worker：统一 404（同 loader，core 对这三种
  // 情况也不区分；404 要 throw 交给 ErrorBoundary，见 #226）。
  if (!isPlausibleId(params.id)) {
    throw data(null, { status: 404 });
  }
  const target = await getServerRepository().getUser(params.id);
  if (target === undefined || target.role !== "worker") {
    throw data(null, { status: 404 });
  }
  const store = getServerIdentityVerificationStore();
  if (intent === "set") {
    // 原因校验失败返回 400 落到原因字段，hold 不变；非字符串不隐式转
    // 字符串（singleString 只收单值字符串）。
    const reason = parseRetentionHoldReason(singleString(form, "reason"));
    if ("error" in reason) {
      return data({ reasonError: reason.error }, { status: 400 });
    }
    // set / clear 都写一条审计（ADR 0027，#3100）：取消暂停是硬删，这条
    // 审计是「谁取消的」唯一留痕；条目只带 ID，原因按票面进 reason、
    // 不打日志。
    await getServerAuditLog().runAudited(
      [
        {
          actor: { kind: "user", userId: user.id },
          action: "retentionHold.set",
          subject: { type: "user", id: params.id },
          object: { type: "retentionHold", id: params.id },
          scopeOrganizationId: null,
          reason: reason.text,
        },
      ],
      () =>
        store.setRetentionHold(params.id, {
          reason: reason.text,
          by: user.id,
          at: new Date(),
        }),
    );
  } else {
    await getServerAuditLog().runAudited(
      [
        {
          actor: { kind: "user", userId: user.id },
          action: "retentionHold.clear",
          subject: { type: "user", id: params.id },
          object: { type: "retentionHold", id: params.id },
          scopeOrganizationId: null,
          reason: null,
        },
      ],
      () => store.clearRetentionHold(params.id),
    );
  }
  return redirect(`/operator/workers/${params.id}`);
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 / 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "operator.workers.detail.metaTitle") },
  ];
}

export default function OperatorWorkerBanHistoryPage() {
  const {
    lang,
    workerName,
    avatarSrc,
    rows,
    identity,
    bankAccount,
    credentials,
    reliability,
  } = useLoaderData<typeof loader>();
  // 标记表单的字段错误（action 400 时下发）；过了序列化，先确认形状再取。
  const reasonError = holdReasonErrorOf(useActionData<typeof action>());
  // seq 是全平台共用序号，不下发；行 key 在组件里按位置生成。
  const keyedRows = rows.map((row, index) => ({ ...row, key: index }));
  const columns: DataTableColumn<(typeof keyedRows)[number]>[] = [
    {
      key: "action",
      header: t(lang, "operator.workers.detail.column.action"),
      render: (row) => row.actionLabel,
    },
    {
      key: "operator",
      header: t(lang, "operator.workers.detail.column.operator"),
      render: (row) => row.operatorName,
    },
    {
      key: "at",
      header: t(lang, "operator.workers.detail.column.at"),
      render: (row) => (
        <span className="whitespace-nowrap tabular-nums">{row.at}</span>
      ),
    },
    {
      key: "reason",
      header: t(lang, "operator.workers.detail.column.reason"),
      render: (row) => row.reason,
    },
    {
      key: "expires",
      header: t(lang, "operator.workers.detail.column.expires"),
      render: (row) => row.expiresLabel,
    },
  ];

  // 页头大标题是 Worker 名字（#2699）；没有名字（loader 下发 null）显示
  // 兜底标题，头像 alt 的名字同样用兜底串（否则 null 拼成「…of null」）。
  const heading = workerName ?? t(lang, "operator.workers.detail.fallbackTitle");

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-start gap-4">
        {avatarSrc !== null && (
          <WorkerAvatar
            src={avatarSrc}
            alt={fillTemplate(t(lang, "identity.avatar.alt"), {
              name: heading,
            })}
          />
        )}
        <div className="min-w-0 flex-1">
          <PageHeader
            title={heading}
            actions={
              <Link
                to="/operator/workers"
                className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
              >
                {t(lang, "operator.workers.detail.back")}
              </Link>
            }
          />
        </div>
      </div>
      {/* 身份核验区块（#2649）：在页头与 Ban 历史表之间；标记表单的错误由本页 action 下发（#2650）。 */}
      <WorkerIdentitySection lang={lang} identity={identity} reasonError={reasonError} />
      {/* 银行账户区块（#2825，UAT R4 Q2）：只读，紧跟身份核验、在 Reliability 前面（prep decided 第 2 条）；只有掩码（ADR 0015）。 */}
      <WorkerBankAccountSection lang={lang} bankAccount={bankAccount} />
      {/* Credential 区块（#2827，UAT R4 Q2 2/2）：只读，紧跟银行账户、在 Reliability 前面；类型名、状态、到期日，不含照片与执照号。 */}
      <WorkerCredentialsSection lang={lang} credentials={credentials} />
      {/* Reliability 区块（#2820，UAT R4 G2-a）：只读，分数 / 门槛 / 状态与按时间倒序的扣分明细，口径同 /worker/me。 */}
      <WorkerReliabilitySection lang={lang} reliability={reliability} />
      {/* Ban 历史区块（#2699 降为区块标题）：写法照身份核验区块。 */}
      <Card>
        <CardHeader>
          <CardTitle>{t(lang, "operator.workers.detail.history.title")}</CardTitle>
        </CardHeader>
        <div className="mt-4">
          <DataTable
            columns={columns}
            rows={keyedRows}
            getRowKey={(row) => String(row.key)}
            empty={t(lang, "operator.workers.detail.empty")}
          />
        </div>
      </Card>
    </div>
  );
}
