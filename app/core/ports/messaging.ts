// 通知、短信、翻译等消息类外部端口（#466 从 ports.ts 拆出）。

/**
 * 结构化通知事件（#536 起）：参数只放 id 和布尔值，不放电话、地址、
 * 聊天正文（#27 的红线，展示层拿 id 再查详情）。
 */
export type NotificationEvent =
  | { kind: "jobGrabbed"; jobId: string }
  | { kind: "newJobAvailable"; jobId: string }
  | { kind: "evidenceSubmitted"; jobId: string; assignmentId: string }
  | {
      kind: "jobAccepted";
      jobId: string;
      assignmentId: string;
      auto: boolean;
    }
  | { kind: "chatMessage"; assignmentId: string }
  | { kind: "jobPaymentFailed"; jobId: string }
  | { kind: "jobPaymentSucceeded"; jobId: string };

/** 通知箱里的一条通知（#536）。 */
export interface Notification {
  id: string;
  userId: string;
  event: NotificationEvent;
  createdAt: Date;
  readAt: Date | null;
}

/** listFor 每页条数上限（#780 审查：通知页会从 URL 读 limit，必须有上限）。 */
export const MAX_NOTIFICATION_PAGE_LIMIT = 100;

/**
 * 校验 listFor 的 page.limit：必须是 1 到 MAX_NOTIFICATION_PAGE_LIMIT 的整数，
 * 否则抛 RangeError。Fake 与 PostgreSQL 两个实现开头都调用它，保证边界上
 * 行为一致（之前负数、小数、NaN 在两边结果不同）。
 */
export function assertNotificationPageLimit(limit: number): void {
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_NOTIFICATION_PAGE_LIMIT
  ) {
    throw new RangeError(
      `listFor 的 limit 必须是 1 到 ${MAX_NOTIFICATION_PAGE_LIMIT} 的整数`,
    );
  }
}

/**
 * listPageFor 的一页（#539 方案 a）：items 是能解析的通知；nextCursor
 * 是翻下一页的游标（传回 page.before），没有更早的原始行时为 null。
 */
export type NotificationPage = {
  items: Notification[];
  nextCursor: string | null;
};

/** 通知渠道（站内信 / 邮件 / 推送的具体实现在外围）。 */
export interface Notifier {
  /** 发一条结构化通知事件。 */
  publish(userId: string, event: NotificationEvent): Promise<void>;
  /**
   * 该用户的通知，新的在前。page.limit 是本页条数上限；page.before
   * 是不透明游标（一条通知的 id），只返回比它严格更早的。before 不
   * 属于这个用户（别人的通知 id）或不存在时返回 []，不会把别人的
   * 通知漏出来。limit 必须是 1 到 MAX_NOTIFICATION_PAGE_LIMIT 的整数，
   * 否则抛 RangeError。PostgreSQL 版会跳过坏行（记日志），返回条数可能
   * 少于 limit，所以「少于 limit」不代表没有更早的通知（见 #539）。
   */
  listFor(
    userId: string,
    page: { limit: number; before?: string },
  ): Promise<Notification[]>;
  /**
   * listFor 的翻页版（#539 方案 a）：多返回一个 nextCursor。内部按
   * limit+1 条**原始行**判断还有没有更早的（PostgreSQL 的坏行也算）：
   * 原始行数大于 limit 时 nextCursor 取本页原始窗口的最后一行（第
   * limit 行，可能是坏行的 id），否则为 null；不能取第 limit+1 行——
   * before 是严格小于，用它会把那一行漏掉。items 是前 limit 条原始行
   * 里能解析的那些，所以 items 少于 limit 不代表没有下一页。before 与
   * limit 的校验、游标找不到时的行为都和 listFor 一致（返回空页）。
   */
  listPageFor(
    userId: string,
    page: { limit: number; before?: string },
  ): Promise<NotificationPage>;
  /** 该用户的未读数。 */
  unreadCount(userId: string): Promise<number>;
  /**
   * 标一条已读：通知不存在或不属于这个用户时返回 false、不改任何
   * 数据；自己的已读通知再标一次返回 true。
   */
  markRead(userId: string, id: string): Promise<boolean>;
  /**
   * 拿这个用户的一条通知：不存在或不属于这个用户时返回
   * undefined（通知页 action 拿事件、拼跳转地址用）。
   */
  findFor(userId: string, id: string): Promise<Notification | undefined>;
}

/** 短信渠道：验证码的发送口（#7 的决定：验证码走短信）。 */
export interface SmsSender {
  sendSms(phone: string, message: string): Promise<void>;
}

/** 翻译服务：用户内容保存原文，展示时可按语言翻译。 */
export interface Translator {
  translate(text: string, toLang: string): Promise<string>;
}
