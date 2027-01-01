// 内存 Repository 的 Worker 资料部分（#466 从 fakes.ts 拆出）。

import { isPlausibleUserId } from "../../ids";
import { DuplicatePendingCredentialError } from "../../ports/worker-profile";
import type {
  AutoGrabRule,
  WorkerAvailability,
  WorkerBankAccount,
  WorkerBankAccountForPayout,
  WorkerBankAccountInput,
  WorkerCredential,
  WorkerCredentialReview,
  WorkerProfile,
  WorkerProfileRepository,
  WorkerTierInput,
} from "../../ports/worker-profile";
import {
  decryptBankAccountNumber,
  encryptBankAccountNumber,
} from "../../../worker/bank-account-crypto.server";
import { maskNzBankAccount } from "../../../worker/bank-account";
import { InMemoryOrganizationStore } from "./organization";

/** Worker 资料里的数组存取都复制（#378），调用方改副本不动存储。 */
function copyWorkerProfile(profile: WorkerProfile): WorkerProfile {
  const copy: WorkerProfile = {
    ...profile,
    categoryIds: [...profile.categoryIds],
    equipment: [...profile.equipment],
  };
  // 会说的语言（#2813）：空数组与缺键等价，空数组删掉键；非空复制成
  // 新数组，返回形状与 PG 的 workerProfileFromRow 一致（契约用 toEqual）。
  if (copy.spokenLanguages !== undefined) {
    if (copy.spokenLanguages.length === 0) {
      delete copy.spokenLanguages;
    } else {
      copy.spokenLanguages = [...copy.spokenLanguages];
    }
  }
  return copy;
}

/**
 * 存储里的银行账户行（#1461）：只存完整账号的密文和掩码（#1669 删了明文列），
 * 对应 worker_bank_accounts 的同名列。只留在 Map 里，get / list 按字段构造
 * 掩码返回值，不把它带给调用方。
 */
interface StoredWorkerBankAccount {
  userId: string;
  accountName: string;
  accountNumberCiphertext: string;
  accountNumberMasked: string;
  updatedAt: Date;
}

/**
 * Worker 银行账户存取都复制（#1305），调用方改 Date 或字段不动存储。
 * 按字段显式构造、不用展开：返回值只有掩码类型（#1463）的四个字段，
 * 完整账号与密文留在存储里。
 */
function copyWorkerBankAccount(account: WorkerBankAccount): WorkerBankAccount {
  return {
    userId: account.userId,
    accountName: account.accountName,
    accountNumberMasked: account.accountNumberMasked,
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

/**
 * Auto-Grab Rule 存取都深复制（#1905）：数组字段（categoryIds / days）
 * 也要复制，调用方改手里的数组不动存储（写法同 copyWorkerProfile）。
 */
function copyAutoGrabRule(rule: AutoGrabRule): AutoGrabRule {
  return {
    ...rule,
    categoryIds: [...rule.categoryIds],
    days: [...rule.days],
  };
}

/**
 * 可工作时间存取都深复制（#3110）：weekly 的每项和 unavailableDates 都
 * 要复制，调用方改手里的嵌套对象 / 数组不动存储。
 */
function copyWorkerAvailability(a: WorkerAvailability): WorkerAvailability {
  return {
    workerId: a.workerId,
    weekly: a.weekly.map((slot) => ({ ...slot })),
    unavailableDates: [...a.unavailableDates],
  };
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

  async listWorkerTierInputs(): Promise<WorkerTierInput[]> {
    // 有资料的人各一条（插入顺序，顺序不做保证）；统计来自上层
    // InMemoryAssignmentStore 的 tierStatsFor，口径同 workerTierStats。
    // Credential 直接从本类的状态里筛副本、不经 listWorkerCredentials
    // （理由同 tierStatsFor 的头注释）。
    return this.tierInputsOfProfiles([...this.workerProfiles.keys()]);
  }

  async listWorkerTierInputsFor(
    workerIds: readonly string[],
  ): Promise<WorkerTierInput[]> {
    // 语义＝listWorkerTierInputs() 过滤到入参（#3864）。驱动表仍是 Worker
    // 资料（同 PG）：先去重、只留有资料的 id——tierStatsFor 不看资料，
    // 不先滤掉的话没资料的 id 也会出一行，与 PG 不一致。按资料的插入
    // 顺序返回，与整表读过滤后的数组逐项相同；空数组自然是 []。
    const wanted = new Set(workerIds);
    return this.tierInputsOfProfiles(
      [...this.workerProfiles.keys()].filter((userId) => wanted.has(userId)),
    );
  }

  /**
   * 有资料的 userIds 各一条 Tier 输入：两个 list 方法共用，口径只写
   * 一处。读回的是副本（Credential 经 copyWorkerCredential，stats 是
   * tierStatsOf 每次新算的对象）。
   */
  private tierInputsOfProfiles(userIds: readonly string[]): WorkerTierInput[] {
    return this.tierStatsFor(userIds).map(({ userId, stats }) => ({
      userId,
      stats,
      credentials: this.workerCredentials
        .filter((c) => c.workerId === userId)
        .map(copyWorkerCredential),
    }));
  }

  /** Worker 收款银行账户（#1305）：键是 userId，每个 Worker 至多一条。 */
  private readonly workerBankAccounts = new Map<string, StoredWorkerBankAccount>();

  async getWorkerBankAccount(userId: string): Promise<WorkerBankAccount | undefined> {
    const stored = this.workerBankAccounts.get(userId);
    return stored === undefined ? undefined : copyWorkerBankAccount(stored);
  }

  async saveWorkerBankAccount(
    account: WorkerBankAccountInput,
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
    // 用户存在性检查在前、加密在后（#1461）：和 PG 相反（PG 先加密，用户
    // 不存在时靠外键挡；userId 形状检查两边都在加密之前），所以「用户不
    // 存在且账号也不规范」时这里报的还是 user not found，PG 报的是加密
    // 错误。两者都抛错、不写入（#1646）。
    // 账号不是规范化账号时加密模块抛固定文案（不带账号），这时还没有写入。
    const accountNumberCiphertext = encryptBankAccountNumber(
      account.userId,
      account.accountNumber,
    );
    // 先加密再算掩码（与 PG 一致）：加密模块把非规范账号挡掉，掩码函数只
    // 收得到规范值。
    const accountNumberMasked = maskNzBankAccount(account.accountNumber);
    // 按 userId 覆盖（与 PG 的 upsert 同语义）；检查与写入之间没有 await。
    const saved: StoredWorkerBankAccount = {
      userId: account.userId,
      accountName: account.accountName,
      accountNumberCiphertext,
      accountNumberMasked,
      updatedAt: new Date(at),
    };
    this.workerBankAccounts.set(account.userId, saved);
    return copyWorkerBankAccount(saved);
  }

  async listWorkerBankAccounts(): Promise<WorkerBankAccount[]> {
    // 插入顺序返回（顺序契约上不做保证，调用方别依赖）。
    return [...this.workerBankAccounts.values()].map(copyWorkerBankAccount);
  }

  async listWorkerBankAccountsForPayout(): Promise<WorkerBankAccountForPayout[]> {
    // 与 PG 一致：完整账号从密文解出来（存储里没有明文）——解密失败的
    // 错误原样抛出（固定文案，不带账号），换密钥报错的路径在内存版上也能测。
    // 单独按字段构造（#1463）：copyWorkerBankAccount 只出掩码类型。
    return [...this.workerBankAccounts.values()].map((stored) => ({
      userId: stored.userId,
      accountName: stored.accountName,
      accountNumber: decryptBankAccountNumber(
        stored.userId,
        stored.accountNumberCiphertext,
      ),
      updatedAt: new Date(stored.updatedAt),
    }));
  }

  /** Worker 的 Auto-Grab Rule（#1905）：键是 workerId，每个 Worker 至多一条。 */
  private readonly autoGrabRules = new Map<string, AutoGrabRule>();

  async getAutoGrabRule(workerId: string): Promise<AutoGrabRule | undefined> {
    // 形状非法的 workerId 直接按不存在处理（同 getWorkerProfile 的约定，
    // 与 PG 一致），不查 Map。
    if (!isPlausibleUserId(workerId)) return undefined;
    const stored = this.autoGrabRules.get(workerId);
    return stored === undefined ? undefined : copyAutoGrabRule(stored);
  }

  async saveAutoGrabRule(rule: AutoGrabRule): Promise<void> {
    // 形状非法的 userId 直接拒绝，不把非法原串拼进错误信息（同
    // saveWorkerBankAccount）；用户不存在抛错，错误信息只带 userId，
    // PG 靠 auto_grab_rules → users 的外键挡，这里查 users。
    if (!isPlausibleUserId(rule.workerId)) {
      throw new Error("saveAutoGrabRule: user not found");
    }
    if (!this.users.has(rule.workerId)) {
      throw new Error(`saveAutoGrabRule: user ${rule.workerId} not found`);
    }
    // 按 workerId 覆盖（与 PG 的 upsert 同语义）；检查与写入之间没有 await。
    // slotMode 不传时新建写 custom、覆盖保留原值（#3110 decided）：读回
    // 总是带值，表单整对象覆盖保存不带这个字段。
    const previous = this.autoGrabRules.get(rule.workerId);
    this.autoGrabRules.set(rule.workerId, {
      ...copyAutoGrabRule(rule),
      slotMode: rule.slotMode ?? previous?.slotMode ?? "custom",
    });
  }

  async listEnabledAutoGrabRules(): Promise<AutoGrabRule[]> {
    // 插入顺序返回（顺序契约上不做保证，调用方别依赖，同 listWorkerBankAccounts）。
    return [...this.autoGrabRules.values()]
      .filter((rule) => rule.enabled)
      .map(copyAutoGrabRule);
  }

  /** Worker 的可工作时间（#3110）：键是 workerId，每个 Worker 至多一条。 */
  private readonly workerAvailabilities = new Map<string, WorkerAvailability>();

  async getWorkerAvailability(
    workerId: string,
  ): Promise<WorkerAvailability | undefined> {
    // 形状非法的 workerId 直接按不存在处理（同 getAutoGrabRule 的约定，
    // 与 PG 一致），不查 Map。
    if (!isPlausibleUserId(workerId)) return undefined;
    const stored = this.workerAvailabilities.get(workerId);
    return stored === undefined ? undefined : copyWorkerAvailability(stored);
  }

  async saveWorkerAvailability(availability: WorkerAvailability): Promise<void> {
    // 形状非法的 userId 直接拒绝，不把非法原串拼进错误信息（同
    // saveAutoGrabRule）；用户不存在抛错，错误信息只带 userId，PG 靠
    // worker_availability → users 的外键挡，这里查 users。
    if (!isPlausibleUserId(availability.workerId)) {
      throw new Error("saveWorkerAvailability: user not found");
    }
    if (!this.users.has(availability.workerId)) {
      throw new Error(
        `saveWorkerAvailability: user ${availability.workerId} not found`,
      );
    }
    // 按 workerId 覆盖（与 PG 的 upsert 同语义）；检查与写入之间没有 await。
    this.workerAvailabilities.set(
      availability.workerId,
      copyWorkerAvailability(availability),
    );
  }

  async listWorkerAvailabilities(): Promise<WorkerAvailability[]> {
    // 插入顺序返回（顺序契约上不做保证，调用方别依赖，同 listWorkerBankAccounts）。
    return [...this.workerAvailabilities.values()].map(copyWorkerAvailability);
  }

  // 「暂停已通知」标记（#1955）：单独一个 Map，不放进规则对象——
  // saveAutoGrabRule 是整对象覆盖，放进对象里一覆盖标记就丢了。
  private readonly autoGrabPauseNotified = new Map<string, Date>();

  async markAutoGrabPauseNotified(workerId: string, at: Date): Promise<boolean> {
    // 形状非法的 workerId 按不存在处理（同 getAutoGrabRule），不查 Map。
    if (!isPlausibleUserId(workerId)) return false;
    // has 与 set 之间没有 await：并发调用也只有一个写入成功（同 PG 的
    // 条件 UPDATE 语义）。
    if (!this.autoGrabRules.has(workerId)) return false;
    if (this.autoGrabPauseNotified.has(workerId)) return false;
    this.autoGrabPauseNotified.set(workerId, new Date(at));
    return true;
  }

  async clearAutoGrabPauseNotified(workerId: string): Promise<void> {
    // 形状非法的 workerId 按不存在处理，不查 Map（与 mark 同口径）。
    if (!isPlausibleUserId(workerId)) return;
    this.autoGrabPauseNotified.delete(workerId);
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
    review: WorkerCredentialReview,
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
    // 驳回写理由（#2799），通过清掉（与 PG 的「通过写 null」一致）。
    const updated = copyWorkerCredential(found);
    updated.status = review.status;
    updated.expiresAt =
      review.status === "verified" ? new Date(review.expiresAt) : undefined;
    if (review.status === "rejected") {
      updated.rejectReason = review.reason;
    } else {
      delete updated.rejectReason;
    }
    updated.reviewedBy = review.reviewedBy;
    updated.reviewedAt = new Date(review.reviewedAt);
    this.workerCredentials[this.workerCredentials.indexOf(found)] = updated;
    return { ok: true, credential: copyWorkerCredential(updated) };
  }
}
