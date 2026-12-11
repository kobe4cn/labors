// 通知、短信、翻译等消息类外部端口（#466 从 ports.ts 拆出）。

/**
 * 结构化通知事件（#536）：参数只放 id 和布尔值，不放电话、地址、聊天
 * 正文（#27 的红线，展示层拿 id 再查详情）。jobAccepted 下一张票才发。
 */
export type NotificationEvent =
  | { kind: "jobGrabbed"; jobId: string }
  | { kind: "evidenceSubmitted"; jobId: string; assignmentId: string }
  | {
      kind: "jobAccepted";
      jobId: string;
      assignmentId: string;
      auto: boolean;
    }
  | { kind: "chatMessage"; assignmentId: string };

/** 通知箱里的一条通知（#536）。 */
export interface Notification {
  id: string;
  userId: string;
  event: NotificationEvent;
  createdAt: Date;
  readAt: Date | null;
}

/** 通知渠道（站内信 / 邮件 / 推送的具体实现在外围）。 */
export interface Notifier {
  /**
   * 旧的字符串通知：只剩 Acceptance 在用（#537 迁移后删）。
   * 新代码一律用 publish 发结构化事件。
   */
  notify(userId: string, message: string): void;
  /** 发一条结构化通知事件。 */
  publish(userId: string, event: NotificationEvent): Promise<void>;
  /** 该用户的通知，新的在前。 */
  listFor(userId: string): Promise<Notification[]>;
  /** 该用户的未读数。 */
  unreadCount(userId: string): Promise<number>;
  /**
   * 标一条已读：通知不存在或不属于这个用户时返回 false、不改任何
   * 数据；自己的已读通知再标一次返回 true。
   */
  markRead(userId: string, id: string): Promise<boolean>;
}

/** 短信渠道：验证码的发送口（#7 的决定：验证码走短信）。 */
export interface SmsSender {
  sendSms(phone: string, message: string): Promise<void>;
}

/** 翻译服务：用户内容保存原文，展示时可按语言翻译。 */
export interface Translator {
  translate(text: string, toLang: string): Promise<string>;
}
