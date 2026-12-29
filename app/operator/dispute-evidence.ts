// 运营后台 Dispute 证据页的数据拼装（#1211，Dispute 7b/10；#1212 加裁决
// 状态区块；#1293 加裁决内容与拆分基数；#1523 加 Check-in 与完工定位；
// #1902 加定位核对——距离与 Location Mismatch 判定）：
// 把一条 Assignment 的历史——裁决状态、完工证据、每次打回
// （含打回时的完工照片快照）、全部 Variation、Dispute 说明与照片、聊天
// 记录——拼成只读视图，供 /operator/disputes/:assignmentId。不做成
// .server.ts：路由测试要注入内存替身。日期与金额保持原始值（Date /
// Cents），由路由 loader 按语言格式化（本模块不认识语言，写法同
// app/operator/job-detail.ts）。
import type { Chat } from "../core/chat";
import type {
  DisputeRecord,
  Disputes,
  DisputeVerdictKind,
} from "../core/dispute";
import { roundDistanceKm, type RoundedDistanceKm } from "../core/distance-rounding";
import type { LatLng } from "../core/geo";
import {
  locationCheck,
  locationCheckTarget,
  type LocationCheckJob,
  type LocationCheckPhase,
} from "../core/location-check";
import { workerPayableOnAcceptance } from "../core/payable";
import type { Cents } from "../core/money";
import type {
  Assignment,
  AssignmentStatus,
  DistanceBand,
  GeoFix,
  LocalizedText,
  Repository,
  User,
  VariationStatus,
} from "../core/ports";
import { disputeOrigin } from "./disputes";

export type DisputeEvidenceRepo = Pick<
  Repository,
  "getAssignment" | "getJob" | "getJobTitles"
>;

/** 证据页需要的两个门面方法：Dispute 记录与聊天记录。 */
export type DisputeEvidenceDeps = {
  repo: DisputeEvidenceRepo;
  disputes: Pick<Disputes, "get">;
  chat: Pick<Chat, "list">;
};

/** 完工证据区块：未提交完工（evidence 缺失）时 undefined。 */
export interface EvidenceView {
  photos: string[];
  /** 说明原文（用户内容保存原文与原文语言，Operator 看原文）。 */
  note: string;
  submittedAt: Date;
}

/** 一次打回：理由、打回照片，以及打回时那一版完工照片的快照（#321）。 */
export interface RejectionView {
  reason: string;
  photos: string[];
  /** 旧数据没有快照键，读路径容忍 undefined，统一成空数组。 */
  evidencePhotos: string[];
  rejectedAt: Date;
}

/** 一条 Variation：金额、状态与说明原文（时间由路由格式化）。 */
export interface VariationView {
  amount: Cents;
  status: VariationStatus;
  note: string;
  proposedAt: Date;
}

/**
 * Dispute 说明区块：记录里有说明时是记录里的（source = "record"）；
 * 没有记录、或记录还没有说明（ensure 惰性建出的空记录、说明照片上传
 * 失败的降级，#427 decided）且来源是两次打回时，回落到最后一条打回的
 * 原因与照片（source = "requesterRejection"，#2805——Requester 第二次
 * 打回点「Open a Dispute」填的内容存在 Rejection 上、不写 Dispute
 * 记录）；其余 undefined——页面显示同一个空态，路由不下发区分。
 */
export interface DisputeStatementView {
  /** 说明 LocalizedText（原文和语言，#810 起不下发 .text）：译文由路由按阅读者语言取。 */
  statement: LocalizedText;
  photos: string[];
  /** 说明来自 Dispute 记录还是 Requester 打回时填的（#2805，页面据此出标注）。 */
  source: "record" | "requesterRejection";
}

/** 一条聊天消息：正文 LocalizedText（原文和语言）与时刻（发送人由路由按用户文案键显示）。 */
export interface ChatMessageView {
  id: string;
  senderId: string;
  body: LocalizedText;
  sentAt: Date;
}

/**
 * 裁决状态（#1212）：这单的裁决走到哪一步。判定顺序见
 * disputeRulingStatus。
 */
export type DisputeRulingStatus =
  | "none"
  | "pendingFinance"
  | "resolved"
  | "reworkOrdered";

/**
 * 裁决状态区块：状态名，以及三种有裁决的状态的提交人 / 确认人与时刻
 * （人用 id，路由再按用户文案键翻译；none 时不带这几行，页面不渲染）。
 * 已要求 Rework 的提交人 / 提交时间是打回的留痕（Rework 不写裁决字段，
 * 不动钱）。`escalatedBy` / `escalatedAt` 是 Requester 交终裁的留痕
 *（#1349 写入、#1350 显示）：escalate 之后状态正是 none，所以 none 也有
 * 可能带这两项，页面按 `escalatedAt` 有没有值决定渲染；两项为空的单子
 * （#2398）是返工超时退回——autoDisputeDue 不写 Dispute 记录——页面
 * 显示返工超时提示（#1349 之前的老 escalate 数据同形，已接受）。
 * `verdictKind` / `workerBps` 是已提交的
 * 资金类裁决内容（#1293：待确认 / 已结案时页面显示裁的是什么）；
 * `reworkOrdered` 是「这单曾要求 Rework」的标记——escalate 回 disputed、
 * 仍未裁决时状态名是未裁决，页面靠它说明为什么还要终裁。
 */
export interface DisputeRulingView {
  status: DisputeRulingStatus;
  reworkOrdered: boolean;
  submittedBy?: string;
  submittedAt?: Date;
  confirmedBy?: string;
  confirmedAt?: Date;
  /** Requester 交终裁的下达人与时刻（#1350）；没交过（含老数据）不带。 */
  escalatedBy?: string;
  escalatedAt?: Date;
  verdictKind?: DisputeVerdictKind;
  /** 拆分比例（基点）；只有 verdictKind === "split" 时有值。 */
  workerBps?: number;
}

/**
 * 按 Dispute 记录判断裁决状态，顺序固定——escalate 后 reworkOrderedBy/At
 * 会一直保留，所以先判结案、再判资金类裁决、最后才看 Rework：
 * `resolvedAt` 有值 → 已结案；`verdictKind` 有值且 `confirmedAt` 为空 →
 * 待财务确认；`reworkOrderedAt` 有值且没有 `verdictKind` → 已要求
 * Rework——但 Assignment 已经 escalate 回 disputed 时不算（escalate 不写
 * Dispute 记录，reworkOrderedAt 一直留着），按未裁决处理，页面照常出
 * 资金类裁决表单（#1293 审查）；其余（包括没有记录）→ 未裁决。`DisputeVerdictKind` 的类型和
 * DB 约束都允许 "rework"，但代码从不写入，这里按字面归入资金类判断，
 * 不另做特殊处理。
 */
export function disputeRulingStatus(
  record: DisputeRecord | undefined,
  assignmentStatus: AssignmentStatus,
): DisputeRulingStatus {
  if (record === undefined) {
    return "none";
  }
  if (record.resolvedAt !== undefined) {
    return "resolved";
  }
  if (record.verdictKind !== undefined && record.confirmedAt === undefined) {
    return "pendingFinance";
  }
  if (
    record.reworkOrderedAt !== undefined &&
    record.verdictKind === undefined &&
    assignmentStatus !== "disputed"
  ) {
    return "reworkOrdered";
  }
  return "none";
}

/**
 * 记录 → 裁决区块：none 不带裁决的提交 / 确认人与时刻，其余按状态取
 * 对应的留痕字段。交终裁留痕（#1350）三个分支都带：escalate 之后状态
 * 正是 none，结案后也不清空；没交过（含老数据）两项为空。
 */
function rulingView(
  record: DisputeRecord | undefined,
  assignmentStatus: AssignmentStatus,
): DisputeRulingView {
  const status = disputeRulingStatus(record, assignmentStatus);
  const reworkOrdered = record?.reworkOrderedAt !== undefined;
  if (record === undefined || status === "none") {
    return {
      status,
      reworkOrdered,
      escalatedBy: record?.escalatedBy,
      escalatedAt: record?.escalatedAt,
    };
  }
  if (status === "reworkOrdered") {
    return {
      status,
      reworkOrdered,
      submittedBy: record.reworkOrderedBy,
      submittedAt: record.reworkOrderedAt,
      escalatedBy: record.escalatedBy,
      escalatedAt: record.escalatedAt,
    };
  }
  return {
    status,
    reworkOrdered,
    submittedBy: record.submittedBy,
    submittedAt: record.submittedAt,
    confirmedBy: record.confirmedBy,
    confirmedAt: record.confirmedAt,
    escalatedBy: record.escalatedBy,
    escalatedAt: record.escalatedAt,
    ...(record.verdictKind !== undefined
      ? { verdictKind: record.verdictKind }
      : {}),
    ...(record.workerBps !== undefined ? { workerBps: record.workerBps } : {}),
  };
}

/**
 * 证据页下发的定位点：只有经纬度（#1523，#40 决定 2）。精度与采集时间
 * 本页不用，不下发。坐标是隐私数据：不进日志与报错文案。
 */
export interface MapPoint {
  lat: number;
  lng: number;
}

/**
 * 下发给页面的定位核对结果（#1902，ADR 0017）：判定按 phase 用
 * locationCheckTarget 选对比点后由 locationCheck 算，距离在这里取整
 * （精确到米、估算按 roundDistanceKm 的列表口径，不足 1 km 是「<1」）——
 * LocationCheck 装的是原始浮点距离，取整结果放不进去，另立这个视图类型。
 * 坐标不进结果：坐标是隐私数据，只有上面的 checkInLocation /
 * evidenceLocation 按 #40 决定 2 下发。
 */
export type LocationCheckView =
  | { kind: "exact"; meters: number; mismatch: boolean }
  | { kind: "estimate"; km: RoundedDistanceKm }
  | { kind: "noLocation" }
  | { kind: "unknown" }
  /**
   * 定位已按保留期清理（#3325 第 7 项，3/4）：清理时保留了距离档
   *（1/4，GLOSSARY：Data Retention）。有真实档位出 purgedBand（band
   * 只放档位字符串，不放坐标、米数或对比点，ADR 0017）；清理时算不出
   * 档位（suburb 估算或无对比点）unavailable 出 purged。坐标为 null 且
   * 没有档位是 Worker 从未提供定位（noLocation），两者分开。
   */
  | { kind: "purgedBand"; band: Exclude<DistanceBand, "unavailable"> }
  | { kind: "purged" };

/**
 * 一个 phase 的定位核对（#1902）：fix 已过 mapPointOf（null 当没有定位，
 * locationCheck 对 undefined fix 直接给 noLocation，中心点都不用查）；
 * 对比点按 phase 选——施工类两相都用 Job 地址，送货类完工用送达地址；
 * 没有精确坐标才查 suburb 中心点（nz-suburbs 大表只在服务端动态
 * import，不进客户端 bundle，写法同 requester.jobs.$jobId 的
 * acceptanceDistanceRow）。Job 读不到（脏数据）按空 Job 选点：有定位也
 * 没有可对比的点，unknown。运营 Job 详情页的事件记录（#2821）对每条
 * Assignment 的两个相各调一次，距离口径与本页一致，不另写距离逻辑。
 */
export async function locationCheckView(
  job: LocationCheckJob,
  phase: LocationCheckPhase,
  fix: MapPoint | null,
  band?: DistanceBand,
): Promise<LocationCheckView> {
  // 清理过的定位（#3325 第 7 项）：坐标没了、距离档还在。没有 purgedAt
  // 字段，fix 为 null 且带档位就算已清理；档位 undefined 是未清理或
  // 这相本来就没定位，走下面 locationCheck 的 noLocation。fix 还在时
  // 忽略档位（exact / estimate 照旧，清理只发生在 fix 为 null 之后）。
  if (fix === null && band !== undefined) {
    return band === "unavailable"
      ? { kind: "purged" }
      : { kind: "purgedBand", band };
  }
  const { target, suburb, city } = locationCheckTarget(job, phase);
  let suburbCenter: LatLng | undefined;
  if (fix !== null && target === undefined) {
    const { lookupSuburb } = await import("../core/nz-suburbs");
    suburbCenter = lookupSuburb(suburb, city);
  }
  const check = locationCheck(target, suburbCenter, fix ?? undefined);
  switch (check.kind) {
    case "exact":
      // 页面只显示取整值，原始浮点距离不下发（ADR 0017）。
      return {
        kind: "exact",
        meters: Math.round(check.meters),
        mismatch: check.mismatch,
      };
    case "estimate":
      return { kind: "estimate", km: roundDistanceKm(check.km) };
    default:
      return check;
  }
}

/** 证据页的全部区块。Job 标题取不到时回落 jobId（脏数据不 500）。 */
export interface DisputeEvidence {
  assignmentId: string;
  jobId: string;
  title: string;
  status: AssignmentStatus;
  /**
   * 这单的 Requester（组织单就是 orgId，ADR 0007）：Bad-faith Flag 的标记
   * 打在它身上（#2174）。Assignment 读出时已带上，不为此再查一次。
   */
  requesterId: string;
  /**
   * 这单的 Worker：页头头像（#2522）按它查当前通过的核验自拍、名字并进
   * 同一次批量取名。Assignment 读出时已带上，不为此再查一次。
   */
  workerId: string;
  ruling: DisputeRulingView;
  evidence?: EvidenceView;
  rejections: RejectionView[];
  variations: VariationView[];
  dispute?: DisputeStatementView;
  /** ChatStore 按插入顺序返回，即时间顺序；空数组显示空态。 */
  chat: ChatMessageView[];
  /**
   * Check-in 与完工时的设备定位（#1523）。没有定位、或定位已过保留期被
   * 清空（#462）时为 null——这两种在下面的核对结果里分开：清理过的带
   * 距离档（#3325 第 7 项），Worker 从未提供的显示「未提供定位」。
   */
  checkInLocation: MapPoint | null;
  evidenceLocation: MapPoint | null;
  /**
   * Check-in 与完工的定位核对（#1902，ADR 0017）：与上面两个坐标点同源
   * （fix 取 mapPointOf 的值），对比点送货类完工是送达地址、其余是 Job
   * 地址；只提示、不拦截。结果里没有坐标与原始浮点距离；已清理的相出
   * purgedBand / purged（距离档在 1/4 落库，清理时算不出档位的是
   * purged），fix 还在时仍是 exact / estimate。
   */
  checkInCheck: LocationCheckView;
  evidenceCheck: LocationCheckView;
  /**
   * 拆分基数（#1293）：workerPayableOnAcceptance（Job 价格 + 已批准
   * Variation），页面拆分预览与确认时落账本用同一个基数。Job 读不到
   * （脏数据，外键下不该发生）时 undefined——表单不下发（fail-closed，
   * 不拿 undefined 算账）。
   */
  splitBase?: Cents;
}

/**
 * 取定位点的经纬度。落库前 normalizeGeoFix 已校验并四舍五入到 4 位，
 * 这里只兜住脏数据：纬度或经度不是有限数就当没有定位，一条坏记录不把
 * 整页变成 500（越界的坐标照常下发，由 loader 决定不拼地图链接）。
 * 运营 Job 详情页的事件记录（#2821）把 Assignment 的原始定位过同一
 * 函数再喂 locationCheckView，不另写坐标转换。
 */
export function mapPointOf(location: GeoFix | undefined): MapPoint | null {
  if (location === undefined) {
    return null;
  }
  const { lat, lng } = location;
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

/**
 * Dispute 说明区块的取值（#2805）：优先记录里的说明；没有说明且来源是
 * 两次打回（disputeOrigin：两次打回自动进 disputed、Requester 的原因
 * 存最后一条 Rejection 上）时回落到最后一条打回的原因与照片；其余
 * undefined。不新增查库：assignment 与 record 都是已读出的数据。
 */
function disputeStatementView(
  assignment: Assignment,
  record: DisputeRecord | undefined,
): DisputeStatementView | undefined {
  if (record?.statement !== undefined) {
    return {
      statement: record.statement,
      photos: [...record.photoRefs],
      source: "record",
    };
  }
  // 已升级、No-show、Worker 发起（raisedBy 有值）、Rework 已下达都不是
  // 两次打回，保持原来的空态。
  if (disputeOrigin(assignment, record) !== "twoRejections") {
    return undefined;
  }
  const last = assignment.rejections.at(-1);
  if (last === undefined) {
    return undefined;
  }
  return {
    statement: last.reason,
    photos: [...last.photoRefs],
    source: "requesterRejection",
  };
}

/**
 * 读一条 Assignment 的证据历史。Assignment 不存在（含 id 形状非法——
 * 仓库的 getAssignment 先过 isPlausibleId）时返回 undefined，且不查
 * Dispute 与聊天：PostgresChatStore.listByAssignment 不校验 id（%00 会
 * 让 PG 抛 500），chat.list 对不存在的 Assignment 抛 ChatAccessError
 * 也不会自动变成 404——必须先确认 Assignment 存在。
 */
export async function loadDisputeEvidence(
  deps: DisputeEvidenceDeps,
  viewer: User,
  assignmentId: string,
): Promise<DisputeEvidence | undefined> {
  const assignment = await deps.repo.getAssignment(assignmentId);
  if (assignment === undefined) {
    return undefined;
  }
  // 聊天与 Dispute 并行查：都只在这一个 Assignment 上，互不依赖。
  const [messages, record] = await Promise.all([
    deps.chat.list(viewer, assignmentId),
    deps.disputes.get(assignmentId),
  ]);
  const titles = await deps.repo.getJobTitles([assignment.jobId]);
  // Job 在拆分基数与定位核对（#1902）两处用：读不到（脏数据）时
  // splitBase 不下发、表单不出现，定位核对按空 Job 选点（见
  // locationCheckView），页面其余区块照常（不 500）。
  const job = await deps.repo.getJob(assignment.jobId);
  const checkInPoint = mapPointOf(assignment.checkInLocation);
  const evidencePoint = mapPointOf(assignment.evidence?.location);
  return {
    assignmentId: assignment.id,
    jobId: assignment.jobId,
    title: titles.get(assignment.jobId) ?? assignment.jobId,
    status: assignment.status,
    requesterId: assignment.requesterId,
    workerId: assignment.workerId,
    ruling: rulingView(record, assignment.status),
    splitBase:
      job === undefined
        ? undefined
        : workerPayableOnAcceptance(job.price, assignment.variations),
    evidence:
      assignment.evidence === undefined
        ? undefined
        : {
            photos: [...assignment.evidence.photoRefs],
            note: assignment.evidence.note.text,
            submittedAt: assignment.evidence.submittedAt,
          },
    rejections: assignment.rejections.map((rejection) => ({
      reason: rejection.reason.text,
      photos: [...rejection.photoRefs],
      evidencePhotos: rejection.evidencePhotoRefs
        ? [...rejection.evidencePhotoRefs]
        : [],
      rejectedAt: rejection.rejectedAt,
    })),
    variations: assignment.variations.map((variation) => ({
      amount: variation.amount,
      status: variation.status,
      note: variation.note.text,
      proposedAt: variation.proposedAt,
    })),
    // 记录里有说明用记录的；两次打回没有记录说明时回落到最后一条打回
    //（#2805），其余空态由页面渲染。
    dispute: disputeStatementView(assignment, record),
    chat: messages.map((message) => ({
      id: message.id,
      senderId: message.senderId,
      body: message.body,
      sentAt: message.sentAt,
    })),
    // Check-in 定位独立于完工证据；完工定位是当前这一版完工证据带的。
    checkInLocation: checkInPoint,
    evidenceLocation: evidencePoint,
    // 定位核对（#1902）复用上面 getJob 的结果，不新增查库；距离档
    //（#3325 第 7 项，1/4 清理时落库）让已清理的相出 purgedBand / purged。
    checkInCheck: await locationCheckView(
      job ?? {},
      "checkIn",
      checkInPoint,
      assignment.checkInDistanceBand,
    ),
    evidenceCheck: await locationCheckView(
      job ?? {},
      "evidence",
      evidencePoint,
      assignment.evidenceDistanceBand,
    ),
  };
}
