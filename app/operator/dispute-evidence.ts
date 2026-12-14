// 运营后台 Dispute 证据页的数据拼装（#1211，Dispute 7b/10）：把一条
// Assignment 的历史——完工证据、每次打回（含打回时的完工照片快照）、
// 全部 Variation、Dispute 说明与照片、聊天记录——拼成只读视图，供
// /operator/disputes/:assignmentId。不做成 .server.ts：路由测试要注入
// 内存替身。日期与金额保持原始值（Date / Cents），由路由 loader 按
// 语言格式化（本模块不认识语言，写法同 app/operator/job-detail.ts）。
// 下一张子票在这里加裁决状态区块，返回类型按区块扩展。
import type { Chat } from "../core/chat";
import type { Disputes } from "../core/dispute";
import type { Cents } from "../core/money";
import type {
  Assignment,
  AssignmentStatus,
  Repository,
  User,
  VariationStatus,
} from "../core/ports";

export type DisputeEvidenceRepo = Pick<
  Repository,
  "getAssignment" | "getJobTitles"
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
 * Dispute 说明区块：没有记录，或记录还没有说明（ensure 惰性建出的空
 * 记录、说明照片上传失败的降级，#427 decided）时 undefined——两种情况
 * 页面显示同一个空态，路由不下发区分。
 */
export interface DisputeStatementView {
  statement: string;
  photos: string[];
}

/** 一条聊天消息：正文原文与时刻（发送人由路由按用户文案键显示）。 */
export interface ChatMessageView {
  id: string;
  senderId: string;
  body: string;
  sentAt: Date;
}

/** 证据页的全部区块。Job 标题取不到时回落 jobId（脏数据不 500）。 */
export interface DisputeEvidence {
  assignmentId: string;
  jobId: string;
  title: string;
  status: AssignmentStatus;
  evidence?: EvidenceView;
  rejections: RejectionView[];
  variations: VariationView[];
  dispute?: DisputeStatementView;
  /** ChatStore 按插入顺序返回，即时间顺序；空数组显示空态。 */
  chat: ChatMessageView[];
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
  return {
    assignmentId: assignment.id,
    jobId: assignment.jobId,
    title: titles.get(assignment.jobId) ?? assignment.jobId,
    status: assignment.status,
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
    // 没有记录、或记录还没有说明，都归为未填写（空态由页面渲染）。
    dispute:
      record?.statement === undefined
        ? undefined
        : { statement: record.statement.text, photos: [...record.photoRefs] },
    chat: messages.map((message) => ({
      id: message.id,
      senderId: message.senderId,
      body: message.body.text,
      sentAt: message.sentAt,
    })),
  };
}
