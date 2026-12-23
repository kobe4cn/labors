/**
 * 身份核验（Identity Verification，#2513 拆 1/3：本文件做记录的写入、
 * 基本读取、状态推导（identityStatusOf，#2531），以及证件照待删查询、
 * 删除标记与「调查中，暂停删除」标记（#2532）；删除调度与保留规则由
 * #2524 做，标记页面由 #2527 做）。GLOSSARY 里暂无本词条：Worker 提交
 * 证件照与自拍、Operator 审核，通过后 Worker 才能继续 Grab（#2519
 * 接门槛）。
 *
 * 记录只追加：重新提交是再写一条新记录，状态不回退；同一个 Worker
 * 至多一条 pending（PG 由部分唯一索引兜并发，内存实现行为一致）。
 * legal_name_enc / id_number_enc 是姓名与证件号的**密文**（银行账号
 * 同一套密钥，加解密由 #2517 做），存储层只存密文不做加解密，通过
 * 审核时才写入；证件照 ref 与密文都是隐私数据，不进日志和错误信息。
 */
import { isPlausibleId } from "./ids";
import { isValidPhotoRef } from "../photos/photo-ref";
import { isBankAccountCiphertextShape } from "../worker/bank-account-ciphertext";

/** 证件类型：新西兰驾照或护照。 */
export type IdentityDocumentType = "nz_driver_licence" | "passport";

/** 记录状态：待审核 → 已通过 / 已驳回，终态后不改写（重新提交是新记录）。 */
export type IdentityVerificationStatus = "pending" | "verified" | "rejected";

/** 一条核验记录。可空字段不写该键（对齐 PG 适配器 NULL 不带键）。 */
export interface IdentityVerification {
  id: string;
  workerId: string;
  documentType: IdentityDocumentType;
  /** 证件到期日，YYYY-MM-DD（新西兰当地日，localDayKey）；过期判定见 identityStatusOf。 */
  expiresOn: string;
  /** 证件照 ref（S3 对象引用，隐私数据）。 */
  idPhotoRef: string;
  /** 自拍照 ref（S3 对象引用，隐私数据）。 */
  selfieRef: string;
  status: IdentityVerificationStatus;
  /** 驳回时给 Worker 看的理由；通过时为空。 */
  rejectReason?: string;
  /** 审核人（Operator user id）。 */
  reviewedBy?: string;
  reviewedAt?: Date;
  submittedAt: Date;
  /** 证件照删除时刻（#2524 的保留规则经 markIdPhotoDeleted 写，只写时间戳，不清 ref）。 */
  idPhotoDeletedAt?: Date;
  /** 姓名密文；只有已通过的记录带。 */
  legalNameEnc?: string;
  /** 证件号密文；只有已通过的记录带。 */
  idNumberEnc?: string;
  /** 全表单个序列（对齐 PG 的 bigserial），latestFor 取最大的一条。 */
  seq: number;
}

/** Worker 提交核验的输入（审核前的记录，状态固定 pending）。 */
export interface IdentityVerificationSubmission {
  id: string;
  workerId: string;
  documentType: IdentityDocumentType;
  expiresOn: string;
  idPhotoRef: string;
  selfieRef: string;
  submittedAt: Date;
}

/** Operator 审核的输入：通过必须带两项密文，驳回时可带理由。 */
export interface IdentityVerificationReview {
  verified: boolean;
  reason?: string;
  reviewerId: string;
  at: Date;
  legalNameEnc?: string;
  idNumberEnc?: string;
  /**
   * Operator 改判的有效期（YYYY-MM-DD，#2591）：通过时写入、覆盖提交时的
   * 证件到期日；不给就保留提交时的值。驳回时忽略（不会写进记录）。
   */
  expiresOn?: string;
}

/**
 * 写操作的判别联合结果：不成功时记录保持原样（并发兜底返回业务结果
 * 而不是抛错，写法同 PostgresRepository 的条件更新）。
 */
export type IdentityVerificationWriteResult =
  | { ok: true; record: IdentityVerification }
  | {
      ok: false;
      error:
        | "not-pending"
        | "missing-ciphertext"
        | "already-pending"
        | "not-found";
    };

/**
 * Worker 级「调查中，暂停删除」标记（#2532，ADR 0021）：有标记期间该
 * Worker 的证件照不按保留规则删除（删除调度由 #2524 做，页面由 #2527
 * 做）。reason 由 Operator 填写、可能含个人信息，不进日志和错误信息。
 */
export interface RetentionHold {
  reason: string;
  /** 设置标记的 Operator user id。 */
  by: string;
  at: Date;
}

/** latestRejectedFor 的值：只有理由与审核时刻（#2664）。 */
export interface LatestRejection {
  rejectReason: string;
  reviewedAt?: Date;
}

export interface IdentityVerificationStore {
  /**
   * 提交新记录（pending）。该 Worker 已有 pending 记录时返回
   * already-pending，不写任何行；重新提交（旧的已终态）是新记录。
   */
  submit(input: IdentityVerificationSubmission): Promise<IdentityVerificationWriteResult>;
  /** 该 Worker seq 最大的一条记录；没提交过返回 undefined。 */
  latestFor(workerId: string): Promise<IdentityVerification | undefined>;
  /** 按核验记录 id 单查；不存在或 id 形状不合格返回 undefined。 */
  findById(id: string): Promise<IdentityVerification | undefined>;
  /**
   * 该 Worker seq 最大的一条 verified 记录（含已过期的通过）。重新提交
   * 待审核期间 latestFor 拿到的是没有密文的 pending 记录，法定姓名要从
   * 这条取（#2648）。没有 verified 记录或 workerId 形状不合格返回 undefined。
   */
  latestVerifiedFor(workerId: string): Promise<IdentityVerification | undefined>;
  /** 全部待审核记录，按提交顺序（seq 升序）返回。 */
  listPending(): Promise<IdentityVerification[]>;
  /**
   * 审核 pending 记录：通过时写两项密文 + 审核人 + 时刻，带 expiresOn 时
   * 覆盖记录的有效期（不给保留提交时的值，#2591）；驳回时写理由
   *（密文仍为空，传入的密文一律不存，expiresOn 忽略不改有效期）。记录
   * 不存在返回 not-found，已终态返回 not-pending，通过但缺任一项密文
   *（含空串）返回 missing-ciphertext 且记录保持 pending；缺密文的校验
   * 先于 not-found / not-pending（入参校验在查记录之前）。
   */
  review(id: string, review: IdentityVerificationReview): Promise<IdentityVerificationWriteResult>;
  /**
   * 按 photo ref 查核验记录（#2515 的 /photos 访问控制用）：ref 形状
   * 不合格（非 UUID）直接返回 null，不查记录。kind 按命中列判：
   * idPhotoRef → "id"，selfieRef → "selfie"；同一 ref 出现在多条记录
   * 时取 seq 最大的一条。没命中返回 null。不按查看者过滤：返回的
   * 记录属于 record.workerId，调用方必须自己按 workerId / kind / 角色
   * 做授权，且不要把记录里的两项密文下发。
   */
  findByPhotoRef(
    ref: string,
  ): Promise<{ record: IdentityVerification; kind: "id" | "selfie" } | null>;
  /**
   * 当前头像 ref：seq 最大的一条 verified 记录的 selfieRef（含已过期
   * 的通过——重新提交待审核期间继续用旧自拍，#2510 的
   * sandcastle:decided 评论；与 identityStatusOf 的 avatarRef 一致）。
   * 没有 verified 记录返回 null。
   */
  currentAvatarRef(workerId: string): Promise<string | null>;
  /**
   * 批量查「当前核验通过」的 Worker id（#2519 抢单门槛、#2521 推送 /
   * Auto-Grab 用）：最新一条 verified 记录的 expiresOn >= today 才算
   * 通过（新证件取代旧证件；重新提交待审核 / 被驳回期间旧的通过仍有效）。与对每个
   * Worker 调 identityStatusOf 的结论一致；形状不合格的 id 按没有处理。
   */
  verifiedWorkerIds(ids: readonly string[], today: string): Promise<Set<string>>;
  /**
   * 批量查每个 Worker 最近一次驳回（seq 最大的 rejected 记录，#2664 的
   * Operator 审核队列标「重新提交」用）：之后又通过或重新提交都不影响，
   * 证件照已删的记录也算。只返回理由与审核时刻，不带密文和照片 ref。
   * 没被驳回过的 Worker 不在 Map 里；空数组或形状不合格的 id 按没有处理。
   * 理由列为空（历史数据）时给空串。
   */
  latestRejectedFor(workerIds: readonly string[]): Promise<Map<string, LatestRejection>>;
  /**
   * 还有未删证件照的 Worker id（#2524 的删除调度找候选）：任一条记录
   * idPhotoDeletedAt 为空就算，去重后按 workerId 升序截 limit。
   * limit 不是正整数（含非有限数、小数）返回空数组。
   */
  listWorkersWithUndeletedIdPhotos(limit: number): Promise<string[]>;
  /**
   * 证件照保留规则到期的 Worker id（#2524，ADR 0021）：有未删证件照、
   * 最后一次活动 ≤ cutoff、无「调查中」标记、无待审核核验、无未结案件
   * （进行中的 Assignment、未结 Dispute、未结 Warranty Claim / 返修单 /
   * 质保期 Dispute）的 workerId，按 workerId 升序截 limit。「最后一次
   * 活动」与「未结案件」的跨表口径以 PG 实现为准。limit 不是正整数
   * （含非有限数、小数）返回空数组。
   */
  idPhotoPurgeDueWorkerIds(cutoff: Date, limit: number): Promise<string[]>;
  /**
   * 该 Worker 全部未删证件照记录的 {id, idPhotoRef}（记录只追加，pending /
   * rejected / verified 都算），按 seq 升序。形状不合格的 workerId 按
   * 「没有」处理，返回空数组。
   */
  undeletedIdPhotosFor(workerId: string): Promise<{ id: string; idPhotoRef: string }[]>;
  /**
   * 写证件照删除时刻（ADR 0021：只写时间戳，不清 id_photo_ref，核验结果
   * 与审核记录都保留）。对已删的记录不覆盖第一次的删除时间（调度重试
   * 不改写审计信息）；对不存在的 id 静默返回（幂等）。
   */
  markIdPhotoDeleted(id: string, at: Date): Promise<void>;
  /**
   * 设置「调查中，暂停删除」标记：每个 Worker 至多一条，再次 set 覆盖为
   * 新值（页面允许改原因，#2527）。
   */
  setRetentionHold(workerId: string, hold: RetentionHold): Promise<void>;
  /** 取消标记；没有标记时不报错。 */
  clearRetentionHold(workerId: string): Promise<void>;
  /** 当前标记；没有标记或形状不合格的 workerId 返回 null。 */
  retentionHoldFor(workerId: string): Promise<RetentionHold | null>;
}

/** 通过审核必须带的两项密文缺任一项（undefined、空串、纯空白都算缺），
 * 或不符合银行账号密文格式（防止上层误把明文传进 Store；存储层只存
 * 密文不做加解密，这里只看格式）。 */
export function missingCiphertextOf(
  review: IdentityVerificationReview,
): "missing-ciphertext" | undefined {
  const has = (value: string | undefined): boolean =>
    typeof value === "string" &&
    value.trim() !== "" &&
    isBankAccountCiphertextShape(value);
  if (review.verified && (!has(review.legalNameEnc) || !has(review.idNumberEnc))) {
    return "missing-ciphertext";
  }
  return undefined;
}

/** Worker 当前核验状态的推导结果（identityStatusOf 的返回值）。 */
export interface IdentityStatusSummary {
  status: "none" | "pending" | "verified" | "rejected" | "expired";
  /**
   * 当前头像：seq 最大的一条 verified 记录的 selfieRef（含已过期的
   * 通过）；没有 verified 记录时不带。
   */
  avatarRef?: string;
  /** 仅 status 为 verified 时可能出现：最新一条是 pending（重新提交待审核，旧的通过仍有效）。 */
  pendingResubmission?: boolean;
}

/**
 * 由核验记录推导 Worker 当前的核验状态与当前头像（#2531）。细则来自
 * #2510 的 sandcastle:decided 评论：未提交 → 待审核 → 已通过 / 已驳回，
 * 证件过期视为未通过（expires_on < today 即过期，有效期当天仍算有效）；
 * 已通过的 Worker 重新提交后、待审核 / 被驳回期间，旧的通过仍然有效，
 * 头像也继续用旧自拍。Worker 的全部记录（记录只追加）里：
 *
 * - 最新一条 verified（seq 最大）的 expiresOn >= today → verified；此时
 *   最新一条记录是 pending 则带 pendingResubmission。新证件取代旧证件：
 *   更早的 verified 有效期再长也不看（PG 的 verifiedWorkerIds 同口径）。
 * - 否则看最新一条（seq 最大）：pending → pending、rejected →
 *   rejected、verified（已过期）→ expired；没有记录 → none。
 *
 * avatarRef 只要有一条 verified 记录（含已过期的）就带。records 可能
 * 不按 seq 排序，本函数自己按 seq 比较，不依赖数组顺序。
 */
export function identityStatusOf(
  records: readonly IdentityVerification[],
  today: string,
): IdentityStatusSummary {
  let latest: IdentityVerification | undefined;
  let latestVerified: IdentityVerification | undefined;
  for (const record of records) {
    if (latest === undefined || record.seq > latest.seq) latest = record;
    if (
      record.status === "verified" &&
      (latestVerified === undefined || record.seq > latestVerified.seq)
    ) {
      latestVerified = record;
    }
  }
  if (latest === undefined) return { status: "none" };
  if (latestVerified !== undefined && latestVerified.expiresOn >= today) {
    const summary: IdentityStatusSummary = {
      status: "verified",
      avatarRef: latestVerified.selfieRef,
    };
    if (latest.status === "pending") summary.pendingResubmission = true;
    return summary;
  }
  let status: IdentityStatusSummary["status"];
  if (latest.status === "pending") {
    status = "pending";
  } else if (latest.status === "rejected") {
    status = "rejected";
  } else {
    // 最新一条 verified 但走到这里：没有有效的 verified，即已过期。
    status = "expired";
  }
  return latestVerified === undefined
    ? { status }
    : { status, avatarRef: latestVerified.selfieRef };
}

/**
 * 只有「最新一条记录」和「是否在 verifiedWorkerIds 里」时推导状态（#2541，
 * Worker 核验页用：端口没有按 Worker 列出全部记录的方法，两次查询就够）。
 * 与 identityStatusOf 同口径：verified 由 verifiedWorkerIds 判定（含有效期），
 * 此时最新一条是 pending 带 pendingResubmission；否则看最新一条——没有 →
 * none、pending → pending、rejected → rejected、verified（不在有效集合里，
 * 即已过期）→ expired。不推导头像（头像走 currentAvatarRef）。
 */
export function identityStatusFromLatest(
  latest: Pick<IdentityVerification, "status"> | undefined,
  verified: boolean,
): Omit<IdentityStatusSummary, "avatarRef"> {
  if (verified) {
    return latest?.status === "pending"
      ? { status: "verified", pendingResubmission: true }
      : { status: "verified" };
  }
  if (latest === undefined) return { status: "none" };
  switch (latest.status) {
    case "pending":
      return { status: "pending" };
    case "rejected":
      return { status: "rejected" };
    case "verified":
      return { status: "expired" };
  }
}

/**
 * 按 Worker 查当前核验状态（#2520 抢单列表横幅、「我的」页入口用）：
 * 固定两次并行查询（latestFor + verifiedWorkerIds），不随 Job 或用户数量
 * 增长，与核验页同口径（#2520 的 sandcastle:decided 评论）。today 必传：
 * expiresOn < today 才算过期。核验页还要用 latest 本身，不走这里。
 */
export async function loadIdentityStatus(
  store: IdentityVerificationStore,
  workerId: string,
  today: string,
): Promise<Omit<IdentityStatusSummary, "avatarRef">> {
  const [latest, verified] = await Promise.all([
    store.latestFor(workerId),
    store.verifiedWorkerIds([workerId], today),
  ]);
  return identityStatusFromLatest(latest, verified.has(workerId));
}

/** 记录副本（内存实现存取都返回副本，Date 也复制，写法同 dispute.ts）。 */
function copyOf(record: IdentityVerification): IdentityVerification {
  return {
    ...record,
    submittedAt: new Date(record.submittedAt.getTime()),
    reviewedAt:
      record.reviewedAt === undefined ? undefined : new Date(record.reviewedAt.getTime()),
    idPhotoDeletedAt:
      record.idPhotoDeletedAt === undefined
        ? undefined
        : new Date(record.idPhotoDeletedAt.getTime()),
  };
}

/**
 * 内存 IdentityVerificationStore：存取都返回副本，保存顺序即 seq 顺序。
 * 正式实现（生产可用，非 core/fakes）：行为对齐 PG 适配器——seq 是
 * 全表单个序列，submit 撞「同一 Worker 只一条 pending」返回
 * already-pending（PG 由部分唯一索引保证）。
 */
export class InMemoryIdentityVerificationStore implements IdentityVerificationStore {
  private readonly records: IdentityVerification[] = [];
  private readonly holds = new Map<string, RetentionHold>();
  private nextSeq = 1;

  /** 同步查找：检查与写入之间没有 await，没有交错点。 */
  private find(id: string): IdentityVerification | undefined {
    return this.records.find((record) => record.id === id);
  }

  async submit(
    input: IdentityVerificationSubmission,
  ): Promise<IdentityVerificationWriteResult> {
    if (
      this.records.some(
        (record) => record.workerId === input.workerId && record.status === "pending",
      )
    ) {
      return { ok: false, error: "already-pending" };
    }
    const record: IdentityVerification = {
      id: input.id,
      workerId: input.workerId,
      documentType: input.documentType,
      expiresOn: input.expiresOn,
      idPhotoRef: input.idPhotoRef,
      selfieRef: input.selfieRef,
      status: "pending",
      submittedAt: new Date(input.submittedAt.getTime()),
      seq: this.nextSeq++,
    };
    this.records.push(record);
    return { ok: true, record: copyOf(record) };
  }

  async latestFor(workerId: string): Promise<IdentityVerification | undefined> {
    let found: IdentityVerification | undefined;
    for (const record of this.records) {
      if (record.workerId === workerId && (found === undefined || record.seq > found.seq)) {
        found = record;
      }
    }
    return found === undefined ? undefined : copyOf(found);
  }

  async findById(id: string): Promise<IdentityVerification | undefined> {
    if (!isPlausibleId(id)) return undefined;
    const found = this.find(id);
    return found === undefined ? undefined : copyOf(found);
  }

  async latestVerifiedFor(workerId: string): Promise<IdentityVerification | undefined> {
    if (!isPlausibleId(workerId)) return undefined;
    let best: IdentityVerification | undefined;
    for (const record of this.records) {
      if (record.workerId !== workerId || record.status !== "verified") continue;
      if (best === undefined || record.seq > best.seq) best = record;
    }
    return best === undefined ? undefined : copyOf(best);
  }

  async listPending(): Promise<IdentityVerification[]> {
    return this.records
      .filter((record) => record.status === "pending")
      .map(copyOf);
  }

  async review(
    id: string,
    review: IdentityVerificationReview,
  ): Promise<IdentityVerificationWriteResult> {
    // 入参校验先于查记录（对齐 PG 实现）：缺密文的通过一律 missing-ciphertext。
    const missing = missingCiphertextOf(review);
    if (missing !== undefined) return { ok: false, error: missing };
    const found = this.find(id);
    if (found === undefined) return { ok: false, error: "not-found" };
    if (found.status !== "pending") return { ok: false, error: "not-pending" };
    found.status = review.verified ? "verified" : "rejected";
    found.reviewedBy = review.reviewerId;
    found.reviewedAt = new Date(review.at.getTime());
    if (review.verified) {
      found.legalNameEnc = review.legalNameEnc;
      found.idNumberEnc = review.idNumberEnc;
      // Operator 改判的有效期（#2591）：给了才覆盖，不给保留提交时的值。
      if (review.expiresOn !== undefined) found.expiresOn = review.expiresOn;
    } else if (review.reason !== undefined) {
      found.rejectReason = review.reason;
    }
    return { ok: true, record: copyOf(found) };
  }

  async findByPhotoRef(
    ref: string,
  ): Promise<{ record: IdentityVerification; kind: "id" | "selfie" } | null> {
    if (!isValidPhotoRef(ref)) return null;
    let found: IdentityVerification | undefined;
    let kind: "id" | "selfie" = "id";
    for (const record of this.records) {
      // 同一 ref 出现在多条记录时取 seq 最大的一条（对齐 PG 适配器的
      // ORDER BY seq DESC LIMIT 1）。
      if (found !== undefined && record.seq <= found.seq) continue;
      if (record.idPhotoRef === ref) {
        found = record;
        kind = "id";
      } else if (record.selfieRef === ref) {
        found = record;
        kind = "selfie";
      }
    }
    if (found === undefined) return null;
    return { record: copyOf(found), kind };
  }

  async currentAvatarRef(workerId: string): Promise<string | null> {
    if (!isPlausibleId(workerId)) return null;
    let best: IdentityVerification | undefined;
    for (const record of this.records) {
      if (record.workerId !== workerId || record.status !== "verified") continue;
      if (best === undefined || record.seq > best.seq) best = record;
    }
    return best === undefined ? null : best.selfieRef;
  }

  async verifiedWorkerIds(
    ids: readonly string[],
    today: string,
  ): Promise<Set<string>> {
    const wanted = ids.filter((id) => isPlausibleId(id));
    const verified = new Set<string>();
    if (wanted.length === 0) return verified;
    // 按 Worker 分组后复用状态推导纯函数，保证与 PG 的 SQL 结论一致。
    const recordsByWorker = new Map<string, IdentityVerification[]>();
    for (const record of this.records) {
      if (!wanted.includes(record.workerId)) continue;
      const group = recordsByWorker.get(record.workerId);
      if (group === undefined) {
        recordsByWorker.set(record.workerId, [record]);
      } else {
        group.push(record);
      }
    }
    for (const [workerId, records] of recordsByWorker) {
      if (identityStatusOf(records, today).status === "verified") {
        verified.add(workerId);
      }
    }
    return verified;
  }

  async latestRejectedFor(
    workerIds: readonly string[],
  ): Promise<Map<string, LatestRejection>> {
    const wanted = new Set(workerIds.filter((id) => isPlausibleId(id)));
    const latest = new Map<string, IdentityVerification>();
    for (const record of this.records) {
      if (record.status !== "rejected" || !wanted.has(record.workerId)) continue;
      const found = latest.get(record.workerId);
      if (found === undefined || record.seq > found.seq) latest.set(record.workerId, record);
    }
    const result = new Map<string, LatestRejection>();
    for (const [workerId, record] of latest) {
      const rejection: LatestRejection = { rejectReason: record.rejectReason ?? "" };
      if (record.reviewedAt !== undefined) {
        rejection.reviewedAt = new Date(record.reviewedAt.getTime());
      }
      result.set(workerId, rejection);
    }
    return result;
  }

  async listWorkersWithUndeletedIdPhotos(limit: number): Promise<string[]> {
    if (!Number.isInteger(limit) || limit <= 0) return [];
    const workerIds = new Set<string>();
    for (const record of this.records) {
      if (record.idPhotoDeletedAt === undefined) workerIds.add(record.workerId);
    }
    // 去重后按 workerId 升序再截 limit（与 PG 的 DISTINCT + ORDER BY 同序）。
    return [...workerIds].sort().slice(0, limit);
  }

  async idPhotoPurgeDueWorkerIds(cutoff: Date, limit: number): Promise<string[]> {
    if (!Number.isInteger(limit) || limit <= 0) return [];
    // 内存实现拿不到 Assignment / Dispute / Warranty 数据（构造函数没有
    // repo）：「最后一次活动」只取该 Worker 各条核验 reviewedAt 的最大
    // 值，暂停标记用自己的 holds；跨表口径（Assignment / Dispute /
    // Warranty 的活动时间与未结状态）以 PG 实现为准，由 PG 专属测试覆盖。
    const lastReviewedAt = new Map<string, Date>();
    const hasPending = new Set<string>();
    for (const record of this.records) {
      if (record.reviewedAt === undefined) {
        hasPending.add(record.workerId);
        continue;
      }
      const known = lastReviewedAt.get(record.workerId);
      if (known === undefined || record.reviewedAt > known) {
        lastReviewedAt.set(record.workerId, record.reviewedAt);
      }
    }
    const due: string[] = [];
    for (const [workerId, reviewedAt] of lastReviewedAt) {
      // 待审核（含重新提交待审核）与有标记的不删；证件照已全删的也不
      // 是候选。
      if (hasPending.has(workerId) || this.holds.has(workerId)) continue;
      if (
        !this.records.some(
          (record) =>
            record.workerId === workerId && record.idPhotoDeletedAt === undefined,
        )
      ) {
        continue;
      }
      // 最后一次活动恰好等于 cutoff 也算到期（≤）。
      if (reviewedAt.getTime() <= cutoff.getTime()) due.push(workerId);
    }
    return due.sort().slice(0, limit);
  }

  async undeletedIdPhotosFor(
    workerId: string,
  ): Promise<{ id: string; idPhotoRef: string }[]> {
    if (!isPlausibleId(workerId)) return [];
    // records 即 seq 顺序（保存顺序），与 PG 的 ORDER BY seq 一致。
    return this.records
      .filter(
        (record) =>
          record.workerId === workerId && record.idPhotoDeletedAt === undefined,
      )
      .map((record) => ({ id: record.id, idPhotoRef: record.idPhotoRef }));
  }

  async markIdPhotoDeleted(id: string, at: Date): Promise<void> {
    // find 是同步查找：形状不合格的 id 查不到，和不存在一样静默返回。
    const found = this.find(id);
    if (found === undefined || found.idPhotoDeletedAt !== undefined) return;
    found.idPhotoDeletedAt = new Date(at.getTime());
  }

  async setRetentionHold(workerId: string, hold: RetentionHold): Promise<void> {
    this.holds.set(workerId, {
      reason: hold.reason,
      by: hold.by,
      at: new Date(hold.at.getTime()),
    });
  }

  async clearRetentionHold(workerId: string): Promise<void> {
    this.holds.delete(workerId);
  }

  async retentionHoldFor(workerId: string): Promise<RetentionHold | null> {
    if (!isPlausibleId(workerId)) return null;
    const hold = this.holds.get(workerId);
    if (hold === undefined) return null;
    // 存取都复制 Date（写法同 copyOf）。
    return { reason: hold.reason, by: hold.by, at: new Date(hold.at.getTime()) };
  }
}
