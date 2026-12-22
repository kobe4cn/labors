/**
 * 身份核验（Identity Verification，#2513 拆 1/3：本文件只做记录的写入
 * 与基本读取，状态推导由 #2531 做，证件照删除与「调查中，暂停删除」
 * 由 #2532 做）。GLOSSARY 里暂无本词条：Worker 提交证件照与自拍、
 * Operator 审核，通过后 Worker 才能继续 Grab（#2519 接门槛）。
 *
 * 记录只追加：重新提交是再写一条新记录，状态不回退；同一个 Worker
 * 至多一条 pending（PG 由部分唯一索引兜并发，内存实现行为一致）。
 * legal_name_enc / id_number_enc 是姓名与证件号的**密文**（银行账号
 * 同一套密钥，加解密由 #2517 做），存储层只存密文不做加解密，通过
 * 审核时才写入；证件照 ref 与密文都是隐私数据，不进日志和错误信息。
 */

/** 证件类型：新西兰驾照或护照。 */
export type IdentityDocumentType = "nz_driver_licence" | "passport";

/** 记录状态：待审核 → 已通过 / 已驳回，终态后不改写（重新提交是新记录）。 */
export type IdentityVerificationStatus = "pending" | "verified" | "rejected";

/** 一条核验记录。可空字段不写该键（对齐 PG 适配器 NULL 不带键）。 */
export interface IdentityVerification {
  id: string;
  workerId: string;
  documentType: IdentityDocumentType;
  /** 证件到期日，YYYY-MM-DD（新西兰当地日，localDayKey）；过期判定在 #2531。 */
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
  /** 证件照删除时刻（#2524 的保留规则写，本票只存列）。 */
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

export interface IdentityVerificationStore {
  /**
   * 提交新记录（pending）。该 Worker 已有 pending 记录时返回
   * already-pending，不写任何行；重新提交（旧的已终态）是新记录。
   */
  submit(input: IdentityVerificationSubmission): Promise<IdentityVerificationWriteResult>;
  /** 该 Worker seq 最大的一条记录；没提交过返回 undefined。 */
  latestFor(workerId: string): Promise<IdentityVerification | undefined>;
  /** 全部待审核记录，按提交顺序（seq 升序）返回。 */
  listPending(): Promise<IdentityVerification[]>;
  /**
   * 审核 pending 记录：通过时写两项密文 + 审核人 + 时刻，驳回时写
   * 理由（密文仍为空，传入的密文一律不存）。记录不存在返回
   * not-found，已终态返回 not-pending，通过但缺任一项密文（含空串）
   * 返回 missing-ciphertext 且记录保持 pending；缺密文的校验先于
   * not-found / not-pending（入参校验在查记录之前）。
   */
  review(id: string, review: IdentityVerificationReview): Promise<IdentityVerificationWriteResult>;
}

/** 通过审核必须带的两项密文缺任一项（undefined、空串、纯空白都算缺）。 */
export function missingCiphertextOf(
  review: IdentityVerificationReview,
): "missing-ciphertext" | undefined {
  const has = (value: string | undefined): boolean =>
    typeof value === "string" && value.trim() !== "";
  if (review.verified && (!has(review.legalNameEnc) || !has(review.idNumberEnc))) {
    return "missing-ciphertext";
  }
  return undefined;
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
    } else if (review.reason !== undefined) {
      found.rejectReason = review.reason;
    }
    return { ok: true, record: copyOf(found) };
  }
}
