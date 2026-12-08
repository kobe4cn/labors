import type { LedgerEntry } from "./ledger";
import { assertCents } from "./money";
import type { Cents } from "./money";
import { workerPayableOnAcceptance } from "./payable";
import type {
  Assignment,
  Clock,
  Job,
  LocalizedText,
  Notifier,
  PaymentGateway,
  PhotoStore,
  Repository,
  TimeWindow,
  Translator,
} from "./ports";

/**
 * Marketplace Core：纯 TypeScript，不 import react / react-router。
 * 调用方（命令、查询）只通过 createMarketplace 返回的接口驱动，
 * 外部能力全部来自注入的 ports（ADR 0005）。
 */

export interface PublishJobInput {
  requesterId: string;
  title: string;
  /** 用户内容：保存原文和原文语言。 */
  description: LocalizedText;
  /** Job 价格（Worker 到手），不含 Service Fee。 */
  price: Cents;
  timeWindow: TimeWindow;
}

export interface MarketplaceDeps {
  clock: Clock;
  repo: Repository;
  payments: PaymentGateway;
  notifier: Notifier;
  translator: Translator;
  photos: PhotoStore;
  /**
   * Service Fee 费率文档未定义，Core 不写死：由调用方注入
   * （见 #5 的 sandcastle:decided 评论）。
   */
  serviceFeePolicy: (jobPrice: Cents) => Cents;
}

/** 发布时刻与 Time Window 开始时间允许的最大间隔（GLOSSARY：Time Window）。 */
const MAX_PUBLISH_LEAD_MS = 60 * 24 * 60 * 60 * 1000;

export interface Marketplace {
  /** Requester 发布一口价 Job 并付款，账本记下 Secured Amount 与 Service Fee。 */
  publishJob(input: PublishJobInput): Promise<Job>;
  getJob(id: string): Promise<Job | undefined>;
  /** Worker 看到的公开 Grab 列表：所有仍为 open 的 Job，不按时间过滤。 */
  listOpenJobs(): Promise<Job[]>;
  /** Worker 按一口价 Grab（先到先得）；Job 已不是 open 时抛错。 */
  grab(workerId: string, jobId: string): Promise<Assignment>;
  /** 该 Assignment 的 Worker 到场 Check-in（附 Before Photo）：grabbed → checkedIn。 */
  checkIn(
    workerId: string,
    assignmentId: string,
    input: { beforePhoto: Uint8Array | string },
  ): Promise<Assignment>;
  /** Worker 提交 Completion Evidence：checkedIn → evidenceSubmitted。 */
  submitCompletionEvidence(
    workerId: string,
    assignmentId: string,
    input: { photos: (Uint8Array | string)[]; note: LocalizedText },
  ): Promise<Assignment>;
  /** 该 Job 的 Requester 验收：evidenceSubmitted → accepted。 */
  accept(requesterId: string, assignmentId: string): Promise<Assignment>;
  getAssignment(id: string): Promise<Assignment | undefined>;
  getLedger(): Promise<LedgerEntry[]>;
}

export function createMarketplace(deps: MarketplaceDeps): Marketplace {
  const { clock, repo, payments, notifier, photos, serviceFeePolicy } = deps;

  return {
    async publishJob(input) {
      const price = assertCents(input.price);
      const fee = assertCents(serviceFeePolicy(price));

      const now = clock.now();
      const { start, end } = input.timeWindow;
      if (start.getTime() < now.getTime()) {
        throw new Error(`time window start must not be in the past`);
      }
      if (start.getTime() > now.getTime() + MAX_PUBLISH_LEAD_MS) {
        throw new Error(
          `time window start must not be later than 60 days after publish`,
        );
      }
      if (!(start.getTime() < end.getTime())) {
        throw new Error(`time window start must be before end`);
      }

      await payments.charge(input.requesterId, price + fee);

      const job = await repo.saveJob({
        requesterId: input.requesterId,
        title: input.title,
        description: input.description,
        price,
        timeWindow: input.timeWindow,
        status: "open",
        publishedAt: now,
      });

      await repo.appendLedgerEntry({
        at: now,
        from: `REQUESTER:${input.requesterId}`,
        to: `SECURED:${job.id}`,
        amount: price,
        jobId: job.id,
        memo: "Secured Amount",
      });
      await repo.appendLedgerEntry({
        at: now,
        from: `REQUESTER:${input.requesterId}`,
        to: "FEE",
        amount: fee,
        jobId: job.id,
        memo: "Service Fee",
      });

      return job;
    },

    getJob(id) {
      return repo.getJob(id);
    },

    async listOpenJobs() {
      const jobs = await repo.listJobs();
      return jobs.filter((job) => job.status === "open");
    },

    async grab(workerId, jobId) {
      const assignment = await repo.claimJob(jobId, workerId, clock.now());
      if (assignment === undefined) {
        throw new Error(`job ${jobId} is no longer open`);
      }
      notifier.notify(
        assignment.requesterId,
        `worker ${workerId} grabbed job ${jobId}`,
      );
      return assignment;
    },

    async checkIn(workerId, assignmentId, input) {
      const current = await repo.getAssignment(assignmentId);
      if (current === undefined) {
        throw new Error(`assignment ${assignmentId} not found`);
      }
      if (current.status !== "grabbed" || current.workerId !== workerId) {
        throw new Error(
          `assignment ${assignmentId} in status ${current.status} cannot be checked in by worker ${workerId}`,
        );
      }
      // 状态与操作人校验通过后才上传照片：校验失败时不留任何写入
      const beforePhotoRef = await photos.put(input.beforePhoto);
      const next = await repo.transitionAssignment(
        {
          ...current,
          status: "checkedIn",
          checkedInAt: clock.now(),
          beforePhotoRef,
        },
        "grabbed",
      );
      if (next === undefined) {
        throw new Error(`assignment ${assignmentId} is no longer grabbed`);
      }
      return next;
    },

    async submitCompletionEvidence(workerId, assignmentId, input) {
      const current = await repo.getAssignment(assignmentId);
      if (current === undefined) {
        throw new Error(`assignment ${assignmentId} not found`);
      }
      if (current.status !== "checkedIn" || current.workerId !== workerId) {
        throw new Error(
          `assignment ${assignmentId} in status ${current.status} cannot receive completion evidence from worker ${workerId}`,
        );
      }
      const photoRefs: string[] = [];
      for (const photo of input.photos) {
        photoRefs.push(await photos.put(photo));
      }
      const next = await repo.transitionAssignment(
        {
          ...current,
          status: "evidenceSubmitted",
          evidence: {
            photoRefs,
            note: input.note,
            submittedAt: clock.now(),
          },
        },
        "checkedIn",
      );
      if (next === undefined) {
        throw new Error(`assignment ${assignmentId} is no longer checkedIn`);
      }
      return next;
    },

    async accept(requesterId, assignmentId) {
      const current = await repo.getAssignment(assignmentId);
      if (current === undefined) {
        throw new Error(`assignment ${assignmentId} not found`);
      }
      if (
        current.status !== "evidenceSubmitted" ||
        current.requesterId !== requesterId
      ) {
        throw new Error(
          `assignment ${assignmentId} in status ${current.status} cannot be accepted by requester ${requesterId}`,
        );
      }
      const now = clock.now();
      const next = await repo.transitionAssignment(
        { ...current, status: "accepted", acceptedAt: now },
        "evidenceSubmitted",
      );
      if (next === undefined) {
        throw new Error(
          `assignment ${assignmentId} is no longer evidenceSubmitted`,
        );
      }

      // 状态推进成功后才记账：并发下只有一次 accept 走到这里（ADR 0005）。
      // Secured Amount 全额转入 Worker 应付，不扣 Retention（ADR 0004）；
      // 不调 payments.payout：Payout 是按周汇总的转账（#38）。
      const job = await repo.getJob(current.jobId);
      if (job === undefined) {
        throw new Error(`job ${current.jobId} not found`);
      }
      await repo.appendLedgerEntry({
        at: now,
        from: `SECURED:${current.jobId}`,
        to: `PAYABLE:${current.workerId}`,
        amount: workerPayableOnAcceptance(job.price, current.variations),
        jobId: current.jobId,
        memo: "Acceptance",
      });
      notifier.notify(
        current.workerId,
        `requester ${requesterId} accepted job ${current.jobId}`,
      );
      return next;
    },

    getAssignment(id) {
      return repo.getAssignment(id);
    },

    getLedger() {
      return repo.listLedgerEntries();
    },
  };
}
