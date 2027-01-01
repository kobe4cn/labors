// 内存 Repository 的用户部分（#466 从 fakes.ts 拆出）。

import type { Lang } from "../../../i18n";
import { isPlausibleUserId } from "../../ids";
import { GrabRejectedError } from "../../marketplace/assignments";
import type { Cents } from "../../money";
import {
  assertOperatorPermissionAllowed,
  assertWorkerSearchQuery,
  PhoneAlreadyRegisteredError,
  workerSearchPhoneDigits,
} from "../../ports";
import type { Assignment, User, UserRepository } from "../../ports";
import {
  activeBanFromEvents,
  type ActiveBan,
  type WorkerBanEvent,
} from "../../worker-ban-state";
import { InMemorySystemStateStore } from "./system";

function copyUser(user: User): User {
  return {
    ...user,
    ...(user.lang === undefined ? {} : { lang: user.lang }),
    ...(user.displayName === undefined ? {} : { displayName: user.displayName }),
    createdAt: new Date(user.createdAt),
  };
}

/** 用户层（#466）。 */
export class InMemoryUserStore extends InMemorySystemStateStore implements UserRepository {
  protected readonly users = new Map<string, User>();

  /** Ban 事件（#1937）：全平台共用一个 seq，对齐 PG 的单个序列。 */
  protected readonly workerBanEvents: WorkerBanEvent[] = [];
  private nextWorkerBanSeq = 1;

  async createUser(input: {
    id?: string;
    phone: string;
    role: User["role"];
    lang?: Lang;
    operatorPermission?: User["operatorPermission"];
    displayName?: string;
  }): Promise<User> {
    // 与 PostgreSQL 适配器同一份校验（ports.ts）：非 operator 带权限
    // 直接抛业务错误，不写入任何行（ADR 0006）。
    assertOperatorPermissionAllowed(input.role, input.operatorPermission);
    // 错误信息里不带手机号（日志只露后 3 位的约定）。
    for (const existing of this.users.values()) {
      if (existing.phone === input.phone) {
        throw new PhoneAlreadyRegisteredError();
      }
    }
    const id = input.id ?? crypto.randomUUID();
    if (this.users.has(id)) {
      throw new Error(`createUser: user ${id} already exists`);
    }
    const saved: User = {
      id,
      phone: input.phone,
      role: input.role,
      ...(input.lang === undefined ? {} : { lang: input.lang }),
      ...(input.operatorPermission === undefined
        ? {}
        : { operatorPermission: input.operatorPermission }),
      ...(input.displayName === undefined
        ? {}
        : { displayName: input.displayName }),
      sessionVersion: 0,
      createdAt: new Date(),
    };
    this.users.set(id, copyUser(saved));
    return copyUser(saved);
  }

  async getUser(id: string): Promise<User | undefined> {
    const user = this.users.get(id);
    return user === undefined ? undefined : copyUser(user);
  }

  async getUserByPhone(phone: string): Promise<User | undefined> {
    const user = [...this.users.values()].find((u) => u.phone === phone);
    return user === undefined ? undefined : copyUser(user);
  }

  async getUsersByIds(ids: readonly string[]): Promise<Map<string, User>> {
    // 契约（#1396）：查不到的 id 与形状非法的 id（与 PG 同样先过
    // isPlausibleUserId）不在结果里、不抛错；重复的 id 自然去重（Map.set
    // 同键覆盖）。返回副本，不外借内部对象。结果的顺序不保证。
    const users = new Map<string, User>();
    for (const id of ids) {
      if (!isPlausibleUserId(id)) {
        continue;
      }
      const user = this.users.get(id);
      if (user !== undefined) {
        users.set(id, copyUser(user));
      }
    }
    return users;
  }

  async updateUserLang(id: string, lang: Lang): Promise<void> {
    const user = this.users.get(id);
    if (user === undefined) {
      throw new Error(`updateUserLang: user ${id} not found`);
    }
    this.users.set(id, copyUser({ ...user, lang }));
  }

  async updateUserDisplayName(
    id: string,
    displayName: string | null,
  ): Promise<void> {
    const user = this.users.get(id);
    if (user === undefined) {
      // 错误信息只带 id，不带姓名（ADR 0013）。
      throw new Error(`updateUserDisplayName: user ${id} not found`);
    }
    // 清空（null）时删键：读回不带 displayName 键，与「NULL 不放键」
    // 的 PG 读回形状一致（契约用 toEqual 比较）。
    const next: User = { ...user };
    if (displayName === null) {
      delete next.displayName;
    } else {
      next.displayName = displayName;
    }
    this.users.set(id, copyUser(next));
  }

  async bumpSessionVersion(id: string, expectedVersion: number): Promise<void> {
    // 与 PG 的单条条件 UPDATE 同语义：版本不匹配时不动，全程同步。
    const user = this.users.get(id);
    if (user === undefined || user.sessionVersion !== expectedVersion) return;
    this.users.set(id, copyUser({ ...user, sessionVersion: user.sessionVersion + 1 }));
  }

  /**
   * #1962（Ban 2b-1）：open 之后、比价之前查 Ban，与 PG 适配器的原子段
   * 同顺序（契约用例锁定）。Job 不是 open 时直接走 super，保持原来的
   * 返回值；到期与解除的判定交给 activeBanFromEvents（expiresAt ≤ at
   * 算已到期），按入参 at 判断、仓库不取当前时刻（同 activeBanFor）。
   * 检查与 super 调用之间不能 await（Grab 必须原子，ADR 0005）：同一
   * Worker 并发抢单时，第二次 claim 才能看到第一次的结果。
   */
  async claimJob(
    jobId: string,
    workerId: string,
    at: Date,
    limits?: { maxConcurrent: number },
    expectedPrice?: Cents,
    opts?: { auto?: boolean },
  ): Promise<Assignment | undefined> {
    const job = this.jobs.get(jobId);
    if (job === undefined || job.status !== "open") {
      return super.claimJob(jobId, workerId, at, limits, expectedPrice, opts);
    }
    if (activeBanFromEvents(this.banEventsOf(workerId), at) !== null) {
      throw new GrabRejectedError("banned");
    }
    return super.claimJob(jobId, workerId, at, limits, expectedPrice, opts);
  }

  /** 该 Worker 的全部 Ban 事件（seq 升序），读写共用。 */
  private banEventsOf(workerId: string): WorkerBanEvent[] {
    return this.workerBanEvents.filter((event) => event.workerId === workerId);
  }

  /**
   * ban / unban 的写入前置：先取 Worker 的事件、用纯函数判断当前状态，
   * 判定与写入之间不经过 await，没有交错点（同 InMemoryDisputeStore 的
   * find 写法），并发调用恰好一次成功。
   */
  async banWorker(input: {
    workerId: string;
    operatorId: string;
    reason: string;
    expiresAt: Date | null;
    at: Date;
  }): Promise<boolean> {
    if (!isPlausibleUserId(input.workerId)) return false;
    // 用户不存在直接抛错（与 PG 的外键语义一致），写库之前发生，无副作用。
    const user = this.users.get(input.workerId);
    if (user === undefined) {
      throw new Error(`banWorker: worker ${input.workerId} not found`);
    }
    const events = this.banEventsOf(input.workerId);
    // 当前已被 Ban（按入参 at 判断，含未到期）时拒绝：不写事件。已到期
    // 的 ban 算未 Ban，可以再 Ban。
    if (activeBanFromEvents(events, input.at) !== null) {
      return false;
    }
    this.workerBanEvents.push({
      seq: this.nextWorkerBanSeq++,
      workerId: input.workerId,
      action: "ban",
      operatorId: input.operatorId,
      reason: input.reason,
      expiresAt: input.expiresAt === null ? null : new Date(input.expiresAt),
      at: new Date(input.at),
    });
    return true;
  }

  async unbanWorker(input: {
    workerId: string;
    operatorId: string;
    reason: string;
    at: Date;
  }): Promise<boolean> {
    if (!isPlausibleUserId(input.workerId)) return false;
    const user = this.users.get(input.workerId);
    if (user === undefined) {
      throw new Error(`unbanWorker: worker ${input.workerId} not found`);
    }
    const events = this.banEventsOf(input.workerId);
    // 当前没被 Ban（从未 Ban、已解除或已到期——按入参 at 判断）时拒绝。
    if (activeBanFromEvents(events, input.at) === null) {
      return false;
    }
    this.workerBanEvents.push({
      seq: this.nextWorkerBanSeq++,
      workerId: input.workerId,
      action: "unban",
      operatorId: input.operatorId,
      reason: input.reason,
      expiresAt: null,
      at: new Date(input.at),
    });
    return true;
  }

  async activeBanFor(
    workerId: string,
    now: Date,
  ): Promise<ActiveBan | null> {
    if (!isPlausibleUserId(workerId)) return null;
    return activeBanFromEvents(this.banEventsOf(workerId), now);
  }

  /**
   * listWorkersWithBan / searchWorkersWithBan 共用：全部 Worker（含没存
   * 资料的）里满足 matches 的，按 id 升序带出当前 Ban 状态（判定走与
   * PG 共用的 activeBanFromEvents）。
   */
  private workersWithBan(
    now: Date,
    matches: (user: User) => boolean,
  ): Array<{ id: string; name: string | null; ban: ActiveBan | null }> {
    const workers = [...this.users.values()]
      .filter((user) => user.role === "worker" && matches(user))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return workers.map((worker) => ({
      id: worker.id,
      name: worker.displayName ?? null,
      ban: activeBanFromEvents(this.banEventsOf(worker.id), now),
    }));
  }

  async listWorkersWithBan(
    now: Date,
  ): Promise<Array<{ id: string; name: string | null; ban: ActiveBan | null }>> {
    return this.workersWithBan(now, () => true);
  }

  async searchWorkersWithBan(
    now: Date,
    query: string,
  ): Promise<Array<{ id: string; name: string | null; ban: ActiveBan | null }>> {
    assertWorkerSearchQuery(query);
    const term = query.toLowerCase();
    const digits = workerSearchPhoneDigits(query);
    // includes / endsWith 本来就是字面量匹配，`%`、`_`、`\` 不用转义。
    return this.workersWithBan(
      now,
      (user) =>
        (user.displayName !== undefined &&
          user.displayName.toLowerCase().includes(term)) ||
        (digits !== null && user.phone.endsWith(digits)),
    );
  }

  async listWorkerBanEvents(workerId: string): Promise<WorkerBanEvent[]> {
    if (!isPlausibleUserId(workerId)) return [];
    return this.banEventsOf(workerId).map((event) => ({
      ...event,
      ...(event.expiresAt === null
        ? {}
        : { expiresAt: new Date(event.expiresAt) }),
      at: new Date(event.at),
    }));
  }
}
