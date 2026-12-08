import type { LedgerEntry, NewLedgerEntry } from "./ledger";
import type { Cents } from "./money";

/**
 * Marketplace Core 的外部接口（ports）。Core 只依赖这些接口，
 * 不依赖具体实现；测试用内存 fake（./fakes.ts），
 * PostgreSQL 适配器由后续票提供（ADR 0005）。
 */

/** 时钟：所有时间判断与记账时间都通过它拿，测试里用 FakeClock 固定。 */
export interface Clock {
  now(): Date;
}

/** 支付网关：真实实现涉及真实资金，红线外另票处理；Core 只面对接口。 */
export interface PaymentGateway {
  charge(requesterId: string, amount: Cents): Promise<{ reference: string }>;
  payout(workerId: string, amount: Cents): Promise<{ reference: string }>;
}

/** 通知渠道（站内信 / 邮件 / 推送的具体实现在外围）。 */
export interface Notifier {
  notify(userId: string, message: string): void;
}

/** 翻译服务：用户内容保存原文，展示时可按语言翻译。 */
export interface Translator {
  translate(text: string, toLang: string): Promise<string>;
}

/** 照片存储：返回引用（ref），内容不进 Core。 */
export interface PhotoStore {
  put(data: Uint8Array | string, contentType?: string): Promise<string>;
}

/** 用户产生的内容：保存原文和原文语言，界面始终可查看原文。 */
export interface LocalizedText {
  text: string;
  lang: string;
}

/** Job 要求完成的开始与截止时间（GLOSSARY：Time Window）。 */
export interface TimeWindow {
  start: Date;
  end: Date;
}

export type JobStatus = "open";

export interface Job {
  id: string;
  requesterId: string;
  title: string;
  description: LocalizedText;
  /** Job 价格（Worker 到手），不含 Service Fee（ADR 0004 价格透明）。 */
  price: Cents;
  timeWindow: TimeWindow;
  status: JobStatus;
  publishedAt: Date;
}

/** 待持久化的 Job，id 由 Repository 分配。 */
export type NewJob = Omit<Job, "id">;

/**
 * 持久化仓库。账本只追加：没有 update / delete；
 * Job 状态用 updateJob 普通更新覆盖。
 * 方法一律 async：#6 会写 PostgreSQL 适配器。
 */
export interface Repository {
  saveJob(job: NewJob): Promise<Job>;
  getJob(id: string): Promise<Job | undefined>;
  listJobs(): Promise<Job[]>;
  /** 用传入的 Job 整体覆盖同 id 的记录；Job 不存在时抛错。 */
  updateJob(job: Job): Promise<Job>;
  appendLedgerEntry(entry: NewLedgerEntry): Promise<LedgerEntry>;
  listLedgerEntries(): Promise<LedgerEntry[]>;
}
