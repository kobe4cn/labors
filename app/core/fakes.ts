import type { LedgerEntry, NewLedgerEntry } from "./ledger";
import type { Cents } from "./money";
import type {
  Clock,
  Job,
  NewJob,
  Notifier,
  PaymentGateway,
  PhotoStore,
  Repository,
  Translator,
} from "./ports";

/**
 * 外部接口的内存 fake，只给测试用。id 由 Repository 类 fake 分配
 * （与 #6 的 PostgreSQL 适配器一致：id 是持久层的职责）。
 */

/** 可设定、可拨动的假时钟。 */
export class FakeClock implements Clock {
  private current: Date;

  constructor(initial: Date) {
    this.current = initial;
  }

  now(): Date {
    // 返回副本，避免调用方改到时钟内部状态
    return new Date(this.current);
  }

  set(d: Date): void {
    this.current = new Date(d);
  }

  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

/** 全内存 Repository：保存顺序即列表顺序。 */
export class InMemoryRepository implements Repository {
  private readonly jobs = new Map<string, Job>();
  private readonly ledger: LedgerEntry[] = [];

  async saveJob(job: NewJob): Promise<Job> {
    const saved: Job = { ...job, id: crypto.randomUUID() };
    this.jobs.set(saved.id, saved);
    return saved;
  }

  async getJob(id: string): Promise<Job | undefined> {
    return this.jobs.get(id);
  }

  async listJobs(): Promise<Job[]> {
    return [...this.jobs.values()];
  }

  async updateJob(job: Job): Promise<Job> {
    if (!this.jobs.has(job.id)) {
      throw new Error(`job ${job.id} not found`);
    }
    const stored: Job = { ...job };
    this.jobs.set(job.id, stored);
    return { ...stored };
  }

  async appendLedgerEntry(entry: NewLedgerEntry): Promise<LedgerEntry> {
    const saved: LedgerEntry = { ...entry, id: crypto.randomUUID() };
    this.ledger.push(saved);
    return saved;
  }

  async listLedgerEntries(): Promise<LedgerEntry[]> {
    return [...this.ledger];
  }
}

export interface ChargeCall {
  requesterId: string;
  amount: Cents;
}

export interface PayoutCall {
  workerId: string;
  amount: Cents;
}

/** 记录调用、可配置让下一次 charge 失败的假支付网关。 */
export class FakePaymentGateway implements PaymentGateway {
  readonly charges: ChargeCall[] = [];
  readonly payouts: PayoutCall[] = [];
  private shouldFailNextCharge = false;
  private nextReference = 1;

  /** 让下一次 charge 抛错，用于测失败路径。 */
  failNextCharge(): void {
    this.shouldFailNextCharge = true;
  }

  async charge(
    requesterId: string,
    amount: Cents,
  ): Promise<{ reference: string }> {
    if (this.shouldFailNextCharge) {
      this.shouldFailNextCharge = false;
      throw new Error("payment gateway charge failed");
    }
    this.charges.push({ requesterId, amount });
    return { reference: `charge-${this.nextReference++}` };
  }

  async payout(
    workerId: string,
    amount: Cents,
  ): Promise<{ reference: string }> {
    this.payouts.push({ workerId, amount });
    return { reference: `payout-${this.nextReference++}` };
  }
}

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

/** 原样返回原文的假翻译。 */
export class FakeTranslator implements Translator {
  async translate(text: string, _toLang: string): Promise<string> {
    return text;
  }
}

/** 内存照片存储，记录上传、返回递增 ref。 */
export class InMemoryPhotoStore implements PhotoStore {
  readonly puts: { ref: string; contentType?: string }[] = [];
  private nextRef = 1;

  async put(
    _data: Uint8Array | string,
    contentType?: string,
  ): Promise<string> {
    const ref = `photo-${this.nextRef++}`;
    this.puts.push({ ref, contentType });
    return ref;
  }
}
