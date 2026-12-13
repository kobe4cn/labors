// 短信渠道的组合 Notifier（#647）：包住任意 Notifier 实现，站内通知照常
// 写入；遇到需要短信的事件（目前只有 newJobAvailable）时再按收件人语言
// 发一条固定文案的短信。挑选哪些 Worker 收新 Job 短信不在本模块（后续
// 子票）。无进程内状态（多实例部署，安全与部署约定）。
import type { Lang } from "../i18n";
import type {
  Notification,
  NotificationEvent,
  NotificationPage,
  Notifier,
  SmsSender,
  User,
} from "./ports";

/**
 * 各语言的固定文案（#16 人的决定）：不带链接，不含 Job 标题、地址、
 * 电话（隐私红线：短信文本会离开平台，泄露面最小；详情由收件人自己
 * 打开应用，拿 jobId 再查）。
 */
const NEW_JOB_SMS: Record<Lang, string> = {
  en: "A new job is available to grab. Open Labors to check details.",
  "zh-CN": "有新的工单可以抢啦，打开 Labors 查看详情。",
};

export interface SmsNotifierDeps {
  /** 站内通知渠道（生产是 PostgresNotifier，#538）。 */
  inner: Notifier;
  sms: SmsSender;
  /** 只用到 getUser：收件人手机号与界面语言从这里查。 */
  users: { getUser(id: string): Promise<User | undefined> };
}

export class SmsNotifier implements Notifier {
  private readonly deps: SmsNotifierDeps;

  constructor(deps: SmsNotifierDeps) {
    this.deps = deps;
  }

  async publish(userId: string, event: NotificationEvent): Promise<void> {
    // 站内通知是主路径，先写；短信只是叠加渠道，任何一步失败都不能
    // 让 publish 抛错、拖垮调用方（发通知的命令本身已经成功）。
    await this.deps.inner.publish(userId, event);
    if (event.kind !== "newJobAvailable") {
      return;
    }
    try {
      const user = await this.deps.users.getUser(userId);
      if (user === undefined || user.phone === "") {
        return;
      }
      await this.deps.sms.sendSms(user.phone, NEW_JOB_SMS[user.lang ?? "en"]);
    } catch (error) {
      // 日志只写错误类型，不打 error.message、不打手机号：短信渠道的
      // 错误文本常带收件号码（写法对齐 marketplace/shared.ts 的口径）。
      const errorName = error instanceof Error ? error.name : typeof error;
      console.error(
        `newJobAvailable sms failed for job ${event.jobId}: ${errorName}`,
      );
    }
  }

  async listFor(
    userId: string,
    page: { limit: number; before?: string },
  ): Promise<Notification[]> {
    return this.deps.inner.listFor(userId, page);
  }

  async listPageFor(
    userId: string,
    page: { limit: number; before?: string },
  ): Promise<NotificationPage> {
    return this.deps.inner.listPageFor(userId, page);
  }

  async findFor(
    userId: string,
    id: string,
  ): Promise<Notification | undefined> {
    return this.deps.inner.findFor(userId, id);
  }

  async unreadCount(userId: string): Promise<number> {
    return this.deps.inner.unreadCount(userId);
  }

  async markRead(userId: string, id: string): Promise<boolean> {
    return this.deps.inner.markRead(userId, id);
  }
}
