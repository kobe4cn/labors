// 内存 Repository 的 Worker 资料部分（#466 从 fakes.ts 拆出）。

import { isPlausibleUserId } from "../../ids";
import { DuplicatePendingCredentialError } from "../../ports/worker-profile";
import type {
  WorkerBankAccount,
  WorkerCredential,
  WorkerProfile,
  WorkerProfileRepository,
} from "../../ports/worker-profile";
import { InMemoryOrganizationStore } from "./organization";

/** Worker 资料的两个数组存取都复制（#378），调用方改副本不动存储。 */
function copyWorkerProfile(profile: WorkerProfile): WorkerProfile {
  return {
    ...profile,
    categoryIds: [...profile.categoryIds],
    equipment: [...profile.equipment],
  };
}

/** Worker 银行账户存取都复制（#1305），调用方改 Date 或字段不动存储。 */
function copyWorkerBankAccount(account: WorkerBankAccount): WorkerBankAccount {
  return {
    userId: account.userId,
    accountName: account.accountName,
    accountNumber: account.accountNumber,
    updatedAt: new Date(account.updatedAt),
  };
}

/**
 * Worker Credential 存取都深复制（#494）：Date 字段也要复制，调用方
 * 改手里的 Date 不动存储（写法同 copyWorkerProfile 的副本语义）。
 */
function copyWorkerCredential(credential: WorkerCredential): WorkerCredential {
  const copy: WorkerCredential = {
    ...credential,
    submittedAt: new Date(credential.submittedAt),
  };
  if (credential.expiresAt !== undefined) copy.expiresAt = new Date(credential.expiresAt);
  if (credential.reviewedAt !== undefined) copy.reviewedAt = new Date(credential.reviewedAt);
  return copy;
}

/** Worker 资料层（#466）。 */
export class InMemoryWorkerProfileStore extends InMemoryOrganizationStore implements WorkerProfileRepository {
  /** Worker 资料（#378）：键是 userId，每个 Worker 至多一条。 */
  private readonly workerProfiles = new Map<string, WorkerProfile>();

  /**
   * Worker Credential（#494）：数组即插入顺序（seq 语义），pending
   * 队列与重复检查都从它过滤——不加额外的索引，行为与 PG 一致即可。
   */
  private readonly workerCredentials: WorkerCredential[] = [];

  /**
   * 新 Job 推送记录（#648）：键 `jobId|workerId`（主键语义），值带
   * workerId / dayKey 供每日上限计数。只用内存结构做去重，多实例
   * 语义由 PG 版的表保证；本类只给测试用。
   */
  private readonly jobPushDeliveries = new Map<
    string,
    { workerId: string; dayKey: string; sentAt: Date }
  >();

  async getWorkerProfile(userId: string): Promise<WorkerProfile | undefined> {
    const stored = this.workerProfiles.get(userId);
    return stored === undefined ? undefined : copyWorkerProfile(stored);
  }

  async saveWorkerProfile(profile: WorkerProfile): Promise<WorkerProfile> {
    // 按 userId 覆盖（与 PG 的 upsert 同语义）。
    this.workerProfiles.set(profile.userId, copyWorkerProfile(profile));
    return copyWorkerProfile(profile);
  }

  async listWorkerProfiles(): Promise<WorkerProfile[]> {
    // 插入顺序返回（顺序契约上不做保证，调用方别依赖）。
    return [...this.workerProfiles.values()].map(copyWorkerProfile);
  }

  /** Worker 收款银行账户（#1305）：键是 userId，每个 Worker 至多一条。 */
  private readonly workerBankAccounts = new Map<string, WorkerBankAccount>();

  async getWorkerBankAccount(userId: string): Promise<WorkerBankAccount | undefined> {
    const stored = this.workerBankAccounts.get(userId);
    return stored === undefined ? undefined : copyWorkerBankAccount(stored);
  }

  async saveWorkerBankAccount(
    account: Omit<WorkerBankAccount, "updatedAt">,
    at: Date,
  ): Promise<WorkerBankAccount> {
    // 与 PG 一致：形状非法的 userId 直接拒绝，不把非法原串拼进错误信息。
    if (!isPlausibleUserId(account.userId)) {
      throw new Error("saveWorkerBankAccount: user not found");
    }
    // 用户不存在抛错，错误信息只带 userId（同 updateUserDisplayName）。
    // PG 靠 worker_bank_accounts → users 的外键挡，这里查 users。
    if (!this.users.has(account.userId)) {
      throw new Error(`saveWorkerBankAccount: user ${account.userId} not found`);
    }
    // 按 userId 覆盖（与 PG 的 upsert 同语义）；检查与写入之间没有 await。
    const saved = copyWorkerBankAccount({ ...account, updatedAt: at });
    this.workerBankAccounts.set(account.userId, saved);
    return copyWorkerBankAccount(saved);
  }

  async listWorkerBankAccounts(): Promise<WorkerBankAccount[]> {
    // 插入顺序返回（顺序契约上不做保证，调用方别依赖）。
    return [...this.workerBankAccounts.values()].map(copyWorkerBankAccount);
  }

  async claimJobPush(input: {
    jobId: string;
    workerId: string;
    dayKey: string;
    sentAt: Date;
    dailyLimit?: number;
  }): Promise<boolean> {
    // 计数 / 冲突检查与写入之间不能 await（同 createWorkerCredential 的
    // 约定），与 PG 的 advisory lock + on conflict 同语义。
    if (input.dailyLimit !== undefined) {
      let todayCount = 0;
      for (const delivery of this.jobPushDeliveries.values()) {
        if (
          delivery.workerId === input.workerId &&
          delivery.dayKey === input.dayKey
        ) {
          todayCount += 1;
        }
      }
      if (todayCount >= input.dailyLimit) {
        return false;
      }
    }
    const key = `${input.jobId}|${input.workerId}`;
    if (this.jobPushDeliveries.has(key)) {
      return false;
    }
    this.jobPushDeliveries.set(key, {
      workerId: input.workerId,
      dayKey: input.dayKey,
      sentAt: new Date(input.sentAt),
    });
    return true;
  }

  async createWorkerCredential(
    credential: WorkerCredential,
  ): Promise<WorkerCredential> {
    // 检查与写入之间不能 await（方法体本来就没有），与 PG 的部分唯一
    // 索引同语义：并发下后来的申请看到先来的一条，抛错。
    const duplicate = this.workerCredentials.some(
      (c) =>
        c.workerId === credential.workerId &&
        c.typeId === credential.typeId &&
        c.status === "pending",
    );
    if (duplicate) {
      throw new DuplicatePendingCredentialError();
    }
    const saved = copyWorkerCredential(credential);
    this.workerCredentials.push(saved);
    return copyWorkerCredential(saved);
  }

  async listWorkerCredentials(workerId: string): Promise<WorkerCredential[]> {
    return this.workerCredentials
      .filter((c) => c.workerId === workerId)
      .map(copyWorkerCredential);
  }

  async findWorkerCredentialByPhotoRef(
    ref: string,
  ): Promise<WorkerCredential | undefined> {
    const found = this.workerCredentials.find((c) => c.photoRef === ref);
    return found === undefined ? undefined : copyWorkerCredential(found);
  }

  async listPendingCredentials(): Promise<WorkerCredential[]> {
    // stable sort：submittedAt 同值时保持插入顺序（PG 侧 ORDER BY submitted_at, seq）。
    return [...this.workerCredentials]
      .filter((c) => c.status === "pending")
      .sort((a, b) => a.submittedAt.getTime() - b.submittedAt.getTime())
      .map(copyWorkerCredential);
  }

  async reviewCredential(
    id: string,
    review:
      | { status: "verified"; expiresAt: Date; reviewedBy: string; reviewedAt: Date }
      | { status: "rejected"; reviewedBy: string; reviewedAt: Date },
  ): Promise<
    | { ok: true; credential: WorkerCredential }
    | { ok: false; reason: "not-found" | "not-pending" }
  > {
    const found = this.workerCredentials.find((c) => c.id === id);
    if (found === undefined) {
      return { ok: false, reason: "not-found" };
    }
    if (found.status !== "pending") {
      return { ok: false, reason: "not-pending" };
    }
    // 条件更新同 PG：pending 才改，检查与写入之间没有 await。
    const updated = copyWorkerCredential(found);
    updated.status = review.status;
    updated.expiresAt =
      review.status === "verified" ? new Date(review.expiresAt) : undefined;
    updated.reviewedBy = review.reviewedBy;
    updated.reviewedAt = new Date(review.reviewedAt);
    this.workerCredentials[this.workerCredentials.indexOf(found)] = updated;
    return { ok: true, credential: copyWorkerCredential(updated) };
  }
}
