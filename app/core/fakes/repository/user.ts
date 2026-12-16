// 内存 Repository 的用户部分（#466 从 fakes.ts 拆出）。

import type { Lang } from "../../../i18n";
import { isPlausibleUserId } from "../../ids";
import {
  assertOperatorPermissionAllowed,
  PhoneAlreadyRegisteredError,
} from "../../ports";
import type { User, UserRepository } from "../../ports";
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
}
