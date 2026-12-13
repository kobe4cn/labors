// 假通知、假短信、假翻译（#466 从 fakes.ts 拆出）。

import type {
  Notification,
  NotificationEvent,
  NotificationPage,
  Notifier,
  SmsSender,
  Translator,
} from "../ports";
import { assertNotificationPageLimit, pickNotificationEvent } from "../ports";

function copyNotification(notification: Notification): Notification {
  return {
    ...notification,
    event: { ...notification.event },
    createdAt: new Date(notification.createdAt),
    readAt:
      notification.readAt === null ? null : new Date(notification.readAt),
  };
}

/**
 * 记录消息的假通知渠道：结构化事件走 items / publish（#536）。
 * 生产组装暂时也用本类（通知存内存、重启即失，持久化是
 * 后续票）。无参构造保持不变。
 */
export class FakeNotifier implements Notifier {
  /** publish 落在这里，插入顺序即时间顺序（最旧在前）。 */
  readonly items: Notification[] = [];
  private nextId = 0;
  private readonly now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  async publish(userId: string, event: NotificationEvent): Promise<void> {
    this.items.push({
      id: String((this.nextId += 1)),
      userId,
      // 写入侧按 kind 白名单挑字段（#1053），多余字段不进 items。
      event: pickNotificationEvent(event),
      createdAt: this.now(),
      readAt: null,
    });
  }

  async listFor(
    userId: string,
    page: { limit: number; before?: string },
  ): Promise<Notification[]> {
    assertNotificationPageLimit(page.limit);
    // 新的在前：倒着取插入顺序，同一毫秒内的先后也稳定
    const own = this.items.filter((n) => n.userId === userId).reverse();
    if (page.before !== undefined) {
      // before 虽是游标，但只能用本人的通知定位：别人的 id 或不存在
      // 时没有更早可返回，返回 []（不把别人的通知当游标用）。
      const cursor = own.findIndex((n) => n.id === page.before);
      if (cursor === -1) {
        return [];
      }
      return own.slice(cursor + 1, cursor + 1 + page.limit).map(copyNotification);
    }
    return own.slice(0, page.limit).map(copyNotification);
  }

  async listPageFor(
    userId: string,
    page: { limit: number; before?: string },
  ): Promise<NotificationPage> {
    assertNotificationPageLimit(page.limit);
    const own = this.items.filter((n) => n.userId === userId).reverse();
    let after = 0;
    if (page.before !== undefined) {
      // 游标找不到（别人的或不存在）时返回空页，与 listFor 一致。
      const cursor = own.findIndex((n) => n.id === page.before);
      if (cursor === -1) {
        return { items: [], nextCursor: null };
      }
      after = cursor + 1;
    }
    // 切出 limit+1 条原始窗口：有第 limit+1 条说明还有更早的，nextCursor
    // 取第 limit 条的 id（本页最后一条），不取第 limit+1 条——before 是
    // 严格小于，用它会把那一行漏掉（接口注释，#992）。
    const window = own.slice(after, after + page.limit + 1);
    if (window.length <= page.limit) {
      return { items: window.map(copyNotification), nextCursor: null };
    }
    return {
      items: window.slice(0, page.limit).map(copyNotification),
      nextCursor: window[page.limit - 1].id,
    };
  }

  async findFor(
    userId: string,
    id: string,
  ): Promise<Notification | undefined> {
    const item = this.items.find((n) => n.id === id && n.userId === userId);
    return item === undefined ? undefined : copyNotification(item);
  }

  async unreadCount(userId: string): Promise<number> {
    return this.items.filter((n) => n.userId === userId && n.readAt === null)
      .length;
  }

  async markRead(userId: string, id: string): Promise<boolean> {
    const item = this.items.find((n) => n.id === id && n.userId === userId);
    if (item === undefined) {
      return false;
    }
    if (item.readAt === null) {
      item.readAt = this.now();
    }
    return true;
  }
}

export interface SentSms {
  phone: string;
  message: string;
}

/** 记录发出的短信的假短信渠道；测试从这里取验证码明文。 */
export class FakeSmsSender implements SmsSender {
  readonly sent: SentSms[] = [];

  async sendSms(phone: string, message: string): Promise<void> {
    this.sent.push({ phone, message });
  }
}

/** 原样返回原文的假翻译。 */
export class FakeTranslator implements Translator {
  async translate(text: string, _toLang: string): Promise<string> {
    return text;
  }
}
