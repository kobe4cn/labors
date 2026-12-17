import { canViewAssignmentNow } from "./assignment-view";
import { isValidOrgId } from "./ids";
import { recipientsFor } from "./marketplace/shared";
import type { Clock, LocalizedText, Notifier, Repository, User } from "./ports";

/**
 * Assignment 下 Requester 与 Worker 的平台内聊天（#27）：Grab 之后开聊，
 * Assignment 到 accepted 后只读。纯 TypeScript，不 import react-router
 * 和 drizzle（ADR 0005）；存储走独立的 ChatStore 端口（见 #27 的
 * sandcastle:decided 评论第 4 条）。Organization 的 Member 也能参与
 * （#106），可见性（#1135）与参与者都走 canViewAssignmentNow 的同一条
 * 成员判断（isValidOrgId + 实时查，不缓存——ADR 0007）；页面接入在
 * #105。
 */

/** 正文长度上限（UTF-16 码元数）。 */
export const MAX_CHAT_BODY_LENGTH = 2000;

export interface ChatMessage {
  id: string;
  assignmentId: string;
  senderId: string;
  /** 用户内容：保存原文和原文语言（lang 取发送者的界面语言）。 */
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

/** Assignment 已 accepted：聊天只读（见 #27 的 decided 评论第 3 条）。 */
export class ChatReadOnlyError extends Error {
  constructor(assignmentId: string) {
    super(`chat: assignment ${assignmentId} is accepted and read-only`);
    this.name = "ChatReadOnlyError";
  }
}

/**
 * 校验聊天正文（外部输入），返回规范化后的文本（CRLF → LF）。
 * 校验失败抛 Error，不会碰存储或通知。
 */
export function validateChatBody(input: unknown): string {
  if (typeof input !== "string") {
    throw new Error("chat body must be a string");
  }
  // CRLF 先规范成 LF 再校验（Windows 客户端常见换行）。
  const text = input.replace(/\r\n/g, "\n");
  if (text.length === 0 || text.trim().length === 0) {
    throw new Error("chat body must not be empty or blank");
  }
  if (text.length > MAX_CHAT_BODY_LENGTH) {
    throw new Error(
      `chat body must not exceed ${MAX_CHAT_BODY_LENGTH} characters`,
    );
  }
  // C0 控制字符（NUL、TAB、单独的 CR 等）与 DEL。LF（\u000a）已放行。
  // NUL 必须在这里挡掉：PostgreSQL 的 text 和 jsonb 都不接受 NUL，
  // 漏挡会直接 500（#27 的 Watch out）。
  if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(text)) {
    throw new Error("chat body must not contain control characters");
  }
  // 孤立代理项不是合法字符：JSON 序列化会产出非法 UTF-8，pg 会拒。
  // for...of 按码点迭代，配对的代理项得到完整码点，不会误伤 emoji。
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code !== undefined && code >= 0xd800 && code <= 0xdfff) {
      throw new Error("chat body must not contain lone surrogates");
    }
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
      if (assignment.status === "accepted") {
        throw new ChatReadOnlyError(assignmentId);
      }
      const message = await store.append({
        assignmentId,
        senderId: sender.id,
        body: { text, lang: sender.lang ?? "en" },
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
