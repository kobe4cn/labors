// 短信渠道的组合 Notifier（#647、#1178、#1952）：包住任意 Notifier 实现，站内通知
// 照常写入；遇到需要短信的事件（newJobAvailable、evidenceRejected 与
// autoGrabbed）时再按收件人语言发一条固定文案的短信。挑选哪些 Worker 收
// 新 Job 短信不在本模块（pushNewJob 已按免打扰与每日上限筛过）；打回与
// 自动抢单短信在这层按收件人的偏好筛选（#1178 方案 C）。无进程内状态：
// 免打扰时段内直接丢弃，不排队、不起定时器补发（多实例部署，安全与部署约定）。
import type { Lang } from "../i18n";
import { isInQuietHours } from "./quiet-hours";
import { smsFailureLabel } from "./sms-failure-label";
import type {
  Clock,
  Notification,
  NotificationEvent,
  NotificationPage,
  Notifier,
  Repository,
  SmsSender,
} from "./ports";

/**
 * 各语言的固定文案（#16 人的决定）：不带链接，不含 Job 标题、地址、
 * 电话（隐私红线：短信文本会离开平台，泄露面最小；详情由收件人自己
 * 打开应用，拿 jobId 再查）。
 */
const NEW_JOB_SMS: Record<Lang, string> = {
  en: "A new job is available to grab. Open Worko to check details.",
  "zh-CN": "有新的工单可以抢啦，打开 Worko 查看详情。",
};

/**
 * 打回短信（#1178）：第一次打回和转 Dispute 的第二次打回共用一条中性
 * 文案——只说被打回，不说「请返工」，因为进 Dispute 的那次要等运营裁决。
 * 同样不带链接、Job 标题、打回原因、地址、电话。
 */
const EVIDENCE_REJECTED_SMS: Record<Lang, string> = {
  en: "Your completion evidence was rejected. Open Worko to check details.",
  "zh-CN": "你提交的完工凭证已被打回，打开 Worko 查看详情。",
};

/**
 * 自动抢单短信（#1952）：系统替 Worker 抢到 Job 时只说这一件事，价格、
 * 地址、Job 标题一概不带（同上：短信文本会离开平台）；autoGrabPaused
 * 只发站内通知（#1114 的 decided 评论），没有对应短信文案。
 */
const AUTO_GRABBED_SMS: Record<Lang, string> = {
  en: "Your Auto-Grab Rule grabbed a job for you. Open Worko to check details.",
  "zh-CN": "你的 Auto-Grab Rule 已为你抢到工单，打开 Worko 查看详情。",
};

export interface SmsNotifierDeps {
  /** 站内通知渠道（生产是 PostgresNotifier，#538）。 */
  inner: Notifier;
  sms: SmsSender;
  /** 只用到 getUser 与 getWorkerProfile：收件人手机号、界面语言与短信偏好从这里查。 */
  users: Pick<Repository, "getUser" | "getWorkerProfile">;
  /** 判定免打扰时段用的当前时刻（打回与自动抢单短信）。 */
  clock: Clock;
  /**
   * 环境事务的提交后回调（#3237，生产由组合根传 db 的 afterCommit）：
   * 传了就把 sendSms 交给它——runAudited 里的 publish，短信延迟到事务
   * 提交后才发，回滚则不发（短信离开平台，回滚撤不回来）。publish 会
   * await 它的返回值：不在事务里时实现应立即执行并返回执行的 Promise，
   * publish 照旧等短信发完才返回（不能 fire-and-forget）。不传时立即
   * 发（行为同 #647）。core 只依赖 ports，本模块不 import db，钩子靠
   * 构造参数注入。
   */
  deferUntilCommit?: (fn: () => Promise<void>) => Promise<void> | void;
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
    if (
      event.kind !== "newJobAvailable" &&
      event.kind !== "evidenceRejected" &&
      event.kind !== "autoGrabbed"
    ) {
      return;
    }
    try {
      const user = await this.deps.users.getUser(userId);
      if (user === undefined || user.phone === "") {
        return;
      }
      let message = NEW_JOB_SMS[user.lang ?? "en"];
      if (event.kind !== "newJobAvailable") {
        const profile = await this.deps.users.getWorkerProfile(userId);
        // 方案 C（#1178 人的决定）：免打扰时段内直接丢弃、不补发；每日上限
        // 为 0 时不发。缺键表示不限，所以必须比 === 0；没有 profile 时照发。
        // 不计入、不占用每日次数（不碰 claimJobPush）。newJobAvailable 不走
        // 这里：pushNewJob 已筛过，推送循环里逐个 Worker 多查一次资料会随
        // Worker 数增长。
        if (
          profile?.dailySmsLimit === 0 ||
          isInQuietHours(
            this.deps.clock.now(),
            profile?.quietStart,
            profile?.quietEnd,
          )
        ) {
          return;
        }
        if (event.kind === "autoGrabbed") {
          message = AUTO_GRABBED_SMS[user.lang ?? "en"];
        } else {
          message = EVIDENCE_REJECTED_SMS[user.lang ?? "en"];
        }
      }
      // 短信是唯一离开平台的动作：事务回滚时站内通知一起撤销，短信撤
      // 不回来，所以只把 sendSms 包进提交后回调；上面的站内写入与
      // getUser / profile 查询照旧原地执行。回调自己 try/catch——走
      // deferUntilCommit 时本层外面的 catch 接不到回调里的错误，日志
      // 口径（错误名 + smsFailureLabel，不打 error.message、不打手机号）
      // 与下面共用同一个方法。
      const sendSms = async () => {
        try {
          await this.deps.sms.sendSms(user.phone, message);
        } catch (error) {
          this.logSmsFailure(event, error);
        }
      };
      if (this.deps.deferUntilCommit === undefined) {
        await sendSms();
      } else {
        await this.deps.deferUntilCommit(sendSms);
      }
    } catch (error) {
      this.logSmsFailure(event, error);
    }
  }

  /**
   * 短信侧任何失败只记日志、不拖垮调用方：日志只写错误名和 AWS Reason
   * 枚举（smsFailureLabel），不打 error.message、不打手机号：短信渠道
   * 的错误文本常带收件号码（写法对齐 marketplace/shared.ts 的口径）。
   */
  private logSmsFailure(
    event: Extract<
      NotificationEvent,
      { kind: "newJobAvailable" | "evidenceRejected" | "autoGrabbed" }
    >,
    error: unknown,
  ): void {
    const target =
      event.kind === "newJobAvailable"
        ? `job ${event.jobId}`
        : `assignment ${event.assignmentId}`;
    console.error(
      `${event.kind} sms failed for ${target}: ${smsFailureLabel(error)}`,
    );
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
