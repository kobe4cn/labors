// 假通知、假短信、假翻译（#466 从 fakes.ts 拆出）。

import type { Notifier, SmsSender, Translator } from "../ports";

export interface SentNotification {
  userId: string;
  message: string;
}

/** 记录消息的假通知渠道。 */
export class FakeNotifier implements Notifier {
  readonly notifications: SentNotification[] = [];

  notify(userId: string, message: string): void {
    this.notifications.push({ userId, message });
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
