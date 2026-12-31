import { detectContentLang } from "../i18n/content-lang";
import { canViewAssignmentNow } from "./assignment-view";
import { isValidOrgId } from "./ids";
import { recipientsFor } from "./marketplace/shared";
import type {
  Assignment,
  Clock,
  JobStatus,
  LocalizedText,
  Notifier,
  Repository,
  User,
} from "./ports";

/**
 * Assignment 下 Requester 与 Worker 的平台内聊天（#27）：Grab 之后开聊；
 * #2685 修订只读口径（用户 2026-12-23 拍板，保护发单方体验优先）——
 * accepted、被判 No-show（withdrawn + noShowAt）或 Job 已 cancelled 后
 * 只读，历史消息仍可查看（list 不判只读），其余状态维持 #27 原口径。
 * 纯 TypeScript，不 import react-router 和 drizzle（ADR 0005）；存储走
 * 独立的 ChatStore 端口（见 #27 的 sandcastle:decided 评论第 4 条）。
 * Organization 的 Member 也能参与（#106），可见性（#1135）与参与者都走
 * canViewAssignmentNow 的同一条成员判断（isValidOrgId + 实时查，不缓存
 * ——ADR 0007）；页面接入在 #105。
 */

/** 正文长度上限（UTF-16 码元数）。 */
export const MAX_CHAT_BODY_LENGTH = 2000;

export interface ChatMessage {
  id: string;
  assignmentId: string;
  senderId: string;
  /** 用户内容：保存原文和原文语言（lang 按内容识别，识别不出回落发送者的界面语言）。 */
  body: LocalizedText;
  sentAt: Date;
}

/** 聊天存储端口：内存 fake 给测试，PostgreSQL 适配器在 app/db/。 */
export interface ChatStore {
  append(message: Omit<ChatMessage, "id">): Promise<ChatMessage>;
  /** 该 Assignment 下的全部消息，按插入顺序返回。 */
  listByAssignment(assignmentId: string): Promise<ChatMessage[]>;
}

/** 内存 ChatStore：存取都返回副本，保存顺序即列表顺序。 */
export class InMemoryChatStore implements ChatStore {
  private readonly messages: ChatMessage[] = [];

  async append(message: Omit<ChatMessage, "id">): Promise<ChatMessage> {
    const saved: ChatMessage = {
      ...message,
      id: crypto.randomUUID(),
      body: { ...message.body },
      sentAt: new Date(message.sentAt),
    };
    this.messages.push(saved);
    return copyChatMessage(saved);
  }

  async listByAssignment(assignmentId: string): Promise<ChatMessage[]> {
    return this.messages
      .filter((m) => m.assignmentId === assignmentId)
      .map(copyChatMessage);
  }
}

function copyChatMessage(message: ChatMessage): ChatMessage {
  return {
    ...message,
    body: { ...message.body },
    sentAt: new Date(message.sentAt),
  };
}

/**
 * Assignment 不存在或该用户无权访问。两种情况故意用同一个错误：
 * 不向调用方暴露 Assignment id 是否存在。
 */
export class ChatAccessError extends Error {
  constructor() {
    super("chat: assignment not available for this user");
    this.name = "ChatAccessError";
  }
}

/** 聊天只读的原因（#2685）：验收后（accepted）、No-show 判定后、Job 取消后。 */
export type ChatReadOnlyReason = "accepted" | "noShow" | "jobCancelled";

/** 聊天只读（#2685，修订 #27 口径）：accepted、No-show 或 Job 已取消。 */
export class ChatReadOnlyError extends Error {
  constructor(assignmentId: string) {
    super(`chat: assignment ${assignmentId} is read-only`);
    this.name = "ChatReadOnlyError";
  }
}

/**
 * 聊天正文校验失败（#3398）：code 区分「非法字符」与「长度」两类拒绝，
 * 路由按码选字段提示文案——孤立代理项 / U+FFFD 是 invalidCharacters
 * （专门提示「消息里有无法识别的字符」），其余（非字符串、空 / 只有
 * 空白、超长、控制字符）是 length（仍用长度提示，#3398 decided）。
 * message 面向测试与日志，保持既有文案不变。
 */
export type ChatBodyErrorCode = "length" | "invalidCharacters";

export class ChatBodyError extends Error {
  code: ChatBodyErrorCode;

  constructor(message: string, code: ChatBodyErrorCode) {
    super(message);
    this.name = "ChatBodyError";
    this.code = code;
  }
}

/**
 * 聊天只读判断（#2685）：发送（send）与页面入口（两个详情页的 loader、
 * 聊天页的只读提示）共用这一份，避免两边漂移。顺序 accepted → No-show →
 * Job 已取消：No-show 单被重新放出（Job 不再 cancelled）或整单取消
 * （#2602，Job 已 cancelled）原因都按 Assignment 自己的 noShowAt 记成
 * noShow。判断与 dispute.openNoShowAppeal 的前置（withdrawn + noShowAt，
 * #2533 decided D1）同一写法。jobStatus 拿不到（undefined）不算取消——
 * 与修订前行为一致（那时只有 accepted 挡发送），不给脏数据多锁一层。
 */
export function chatReadOnlyReason(
  assignment: Pick<Assignment, "status" | "noShowAt">,
  jobStatus: JobStatus | undefined,
): ChatReadOnlyReason | null {
  if (assignment.status === "accepted") {
    return "accepted";
  }
  if (assignment.status === "withdrawn" && assignment.noShowAt !== undefined) {
    return "noShow";
  }
  if (jobStatus === "cancelled") {
    return "jobCancelled";
  }
  return null;
}

/**
 * 校验聊天正文（外部输入），返回规范化后的文本（CRLF → LF）。
 * 校验失败抛 ChatBodyError（code 见上），不会碰存储或通知。
 */
export function validateChatBody(input: unknown): string {
  if (typeof input !== "string") {
    throw new ChatBodyError("chat body must be a string", "length");
  }
  // CRLF 先规范成 LF 再校验（Windows 客户端常见换行）。
  const text = input.replace(/\r\n/g, "\n");
  if (text.length === 0 || text.trim().length === 0) {
    throw new ChatBodyError("chat body must not be empty or blank", "length");
  }
  if (text.length > MAX_CHAT_BODY_LENGTH) {
    throw new ChatBodyError(
      `chat body must not exceed ${MAX_CHAT_BODY_LENGTH} characters`,
      "length",
    );
  }
  // C0 控制字符（NUL、TAB、单独的 CR 等）与 DEL。LF（\u000a）已放行。
  // NUL 必须在这里挡掉：PostgreSQL 的 text 和 jsonb 都不接受 NUL，
  // 漏挡会直接 500（#27 的 Watch out）。控制字符仍归长度提示
  // （#3398 decided：新提示只覆盖议题点名的孤立代理项和 U+FFFD）。
  if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(text)) {
    throw new ChatBodyError(
      "chat body must not contain control characters",
      "length",
    );
  }
  // 孤立代理项不是合法字符：JSON 序列化会产出非法 UTF-8，pg 会拒。
  // for...of 按码点迭代，配对的代理项得到完整码点，不会误伤 emoji。
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code !== undefined && code >= 0xd800 && code <= 0xdfff) {
      throw new ChatBodyError(
        "chat body must not contain lone surrogates",
        "invalidCharacters",
      );
    }
  }
  // 走 HTTP 表单时上面那条看不到原字符：浏览器 / undici 的 FormData 编码时
  // 已把孤立代理项换成 U+FFFD，服务端解码非法 UTF-8 也得到 U+FFFD，照常落库
  // 就是乱码（#3321）。服务端分不出用户主动输入的 U+FFFD，一并拒绝。
  if (text.includes("�")) {
    throw new ChatBodyError(
      "chat body must not contain replacement characters",
      "invalidCharacters",
    );
  }
  return text;
}

/**
 * 成员关系回调（#106、#1135）：发布该 Job 的 Organization 的 Member
 * （admin 和 member 都算，每次实时查，不缓存——ADR 0007）。requesterId
 * 是用户 id 的个人单过不了 isValidOrgId，不查库直接 false。可见性
 * （canViewAssignmentNow）与参与者判断共用这一个回调，「谁能看 / 谁能
 * 发」的成员规则全仓只有这一份。
 */
function isMemberCallback(
  repo: ChatDeps["repo"],
): (orgId: string, userId: string) => Promise<boolean> {
  return async (orgId, userId) =>
    isValidOrgId(orgId) &&
    (await repo.getOrganizationMember(orgId, userId)) !== undefined;
}

/**
 * 聊天参与者（#106）：双方本人，或发布该 Job 的 Organization 的
 * Member。Operator 不在其中：能看，不能发。
 */
async function isParticipant(
  isMember: (orgId: string, userId: string) => Promise<boolean>,
  user: User,
  assignment: { requesterId: string; workerId: string },
): Promise<boolean> {
  if (user.id === assignment.requesterId || user.id === assignment.workerId) {
    return true;
  }
  return isMember(assignment.requesterId, user.id);
}

export interface ChatDeps {
  clock: Clock;
  /**
   * 查 Assignment、Job 与 Organization 成员关系（#106 的参与者判断和
   * Requester 侧提醒收件人都实时查库）；可见性判断在 core。
   */
  repo: Pick<
    Repository,
    | "getAssignment"
    | "getJob"
    | "getOrganization"
    | "getOrganizationMember"
    | "listOrganizationMembers"
  >;
  store: ChatStore;
  notifier: Notifier;
}

export interface Chat {
  /** 发送一条消息；校验与权限判断都在写库之前完成。 */
  send(sender: User, assignmentId: string, body: unknown): Promise<ChatMessage>;
  /** 查看该 Assignment 的全部消息；accepted 后仍可查看。 */
  list(viewer: User, assignmentId: string): Promise<ChatMessage[]>;
}

export function createChat(deps: ChatDeps): Chat {
  const { clock, repo, store, notifier } = deps;
  const isMember = isMemberCallback(repo);

  return {
    async send(sender, assignmentId, body) {
      // 先做完所有校验（纯函数，不产生副作用），再碰存储和通知
      const text = validateChatBody(body);
      const assignment = await repo.getAssignment(assignmentId);
      if (
        assignment === undefined ||
        !(await isParticipant(isMember, sender, assignment))
      ) {
        throw new ChatAccessError();
      }
      // 只读判断（#2685）：accepted、No-show 与 Job 已取消都不能再发。
      // 多查一次按主键的 getJob（ChatDeps.repo 已含 getJob，#106 的收件人
      // 解析也在用），查库次数固定、不随数据量增长。
      const job = await repo.getJob(assignment.jobId);
      if (chatReadOnlyReason(assignment, job?.status) !== null) {
        throw new ChatReadOnlyError(assignmentId);
      }
      const message = await store.append({
        assignmentId,
        senderId: sender.id,
        // 原文语言按内容识别（EXE-010，同 #3677 的标题识别）：英文界面
        // 发中文消息存 zh-CN，中文界面查看时不再误挂机翻标签；两类字符
        // 都没有（纯数字、emoji）识别不出时，回落发送者的界面语言。
        body: { text, lang: detectContentLang(text, sender.lang ?? "en") },
        sentAt: clock.now(),
      });
      // 写库成功后才提醒；不提醒发送者。Worker 发送时提醒 Requester 侧
      // 的相关人（#106）：个人 Requester 发本人，Organization 名下的 Job
      // 沿用 #187 的 recipientsFor 规则（发布 Member，已不是 Member 或
      // 没记录时改发全部 admin）——不能 publish 给 orgId 这个非用户 id。
      // 其他参与者（个人 Requester 或 Organization 的 Member）发送时只
      // 提醒 Worker，不给 Member 群发。事件带 Assignment 编号和 Job
      // 编号（#1785 拆 1/2）：正文可能含电话和地址，不进通知（#27）。
      // 通知写入失败不影响发送：
      // 逐个 publish、每个只记一条日志（#536，决定见 #468 的评论）。
      // 收件人解析要查库，消息已写库，查库失败也只记日志、不让 send 抛错
      let recipientIds: string[];
      try {
        recipientIds =
          sender.id === assignment.workerId
            ? (
                await recipientsFor(
                  { repo },
                  assignment.requesterId,
                  assignment.jobId,
                )
              ).filter((id) => id !== sender.id)
            : [assignment.workerId];
      } catch (error) {
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(`notification chatMessage ${assignmentId}: ${errorName}`);
        return message;
      }
      for (const recipientId of recipientIds) {
        try {
          await notifier.publish(recipientId, {
            kind: "chatMessage",
            assignmentId,
            jobId: assignment.jobId,
          });
        } catch (error) {
          const errorName = error instanceof Error ? error.name : typeof error;
          console.error(
            `notification chatMessage ${assignmentId}: ${errorName}`,
          );
        }
      }
      return message;
    },

    async list(viewer, assignmentId) {
      const assignment = await repo.getAssignment(assignmentId);
      if (
        assignment === undefined ||
        !(await canViewAssignmentNow(viewer, assignment, isMember))
      ) {
        throw new ChatAccessError();
      }
      return store.listByAssignment(assignmentId);
    },
  };
}
