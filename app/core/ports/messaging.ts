// 通知、短信、翻译等消息类外部端口（#466 从 ports.ts 拆出）。

/** 通知渠道（站内信 / 邮件 / 推送的具体实现在外围）。 */
export interface Notifier {
  notify(userId: string, message: string): void;
}

/** 短信渠道：验证码的发送口（#7 的决定：验证码走短信）。 */
export interface SmsSender {
  sendSms(phone: string, message: string): Promise<void>;
}

/** 翻译服务：用户内容保存原文，展示时可按语言翻译。 */
export interface Translator {
  translate(text: string, toLang: string): Promise<string>;
}
