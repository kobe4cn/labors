// event-actor（#3797，ACC-021）：运营工单事件记录里「动手的成员 · 企业名」
// 的显示口径。企业名下的工单任一 Member 都能操作，Job / Assignment 的
// requesterId 存的是 orgId（ADR 0007），操作成员另外记在记录上；这里把
//「操作成员 id + 企业名」拼成相关人，用户不存在时回落企业名（字段没有
// 外键，用户可能已被删）。个人单不拼，由调用方回落下单人名。
import { describe, expect, it, vi } from "vitest";

import { InMemoryRepository } from "../core/fakes";
import { eventActorLabel, loadUserLookup } from "./event-actor";

const USERS: ReadonlyArray<readonly [id: string, displayName: string]> = [
  ["member-a", "Avery Agent"],
  ["member-b", "Bo Baker"],
];

/** 建好两个成员的仓库，按 ids 取一份查找表（走真实的 loadUserLookup）。 */
async function lookupWith(ids: readonly string[]) {
  const repo = new InMemoryRepository();
  for (const [index, [id, displayName]] of USERS.entries()) {
    await repo.createUser({
      id,
      phone: `+6421999990${index}`,
      role: "requester",
    });
    await repo.updateUserDisplayName(id, displayName);
  }
  return loadUserLookup(repo, ids, "en");
}

describe("eventActorLabel", () => {
  it("企业单、操作成员存在：「成员显示名 · 企业名」", async () => {
    const lookup = await lookupWith(["member-a", "member-b"]);

    expect(eventActorLabel("member-a", "Borealis Ltd", lookup)).toBe(
      "Avery Agent · Borealis Ltd",
    );
    // 取的是 actorId 那一位，不是别的成员
    expect(eventActorLabel("member-b", "Borealis Ltd", lookup)).toBe(
      "Bo Baker · Borealis Ltd",
    );
  });

  it("企业单、没有操作成员（旧数据）：只有企业名", async () => {
    const lookup = await lookupWith([]);

    const label = eventActorLabel(undefined, "Borealis Ltd", lookup);

    expect(label).toBe("Borealis Ltd");
    expect(label).not.toContain(" · ");
  });

  it("企业单、操作成员指向已不存在的用户：回落企业名，不显示 id", async () => {
    // 查找表被要求找过这个 id（用户不在库里，member() 为 undefined）
    const lookup = await lookupWith(["member-gone"]);

    expect(lookup.member("member-gone")).toBeUndefined();
    const label = eventActorLabel("member-gone", "Borealis Ltd", lookup);

    expect(label).toBe("Borealis Ltd");
    expect(label).not.toContain(" · ");
    expect(label).not.toContain("member-gone");
  });

  it("个人单：一律返回 undefined，由调用方回落下单人名（有操作成员也不拼）", async () => {
    const lookup = await lookupWith(["member-a"]);

    expect(eventActorLabel("member-a", null, lookup)).toBeUndefined();
    // 企业名拿不到（undefined）按个人单处理
    expect(eventActorLabel("member-a", undefined, lookup)).toBeUndefined();
    expect(eventActorLabel(undefined, null, lookup)).toBeUndefined();
  });
});

describe("loadUserLookup", () => {
  it("id 去重后只调一次 getUsersByIds；name 口径同 userDisplayName，member 找不到时为 undefined", async () => {
    const repo = new InMemoryRepository();
    await repo.createUser({
      id: "member-a",
      phone: "+64219999900",
      role: "requester",
    });
    await repo.updateUserDisplayName("member-a", "Avery Agent");
    const spy = vi.spyOn(repo, "getUsersByIds");

    const lookup = await loadUserLookup(
      repo,
      ["member-a", "member-gone", "member-a"],
      "en",
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(["member-a", "member-gone"]);
    expect(lookup.name("member-a")).toBe("Avery Agent");
    expect(lookup.member("member-a")?.id).toBe("member-a");
    // 用户不存在：名字口径回落成 id 本身（userDisplayName），所以「找没找到」
    // 只能看 member()，不能看名字。
    expect(lookup.name("member-gone")).toBe("member-gone");
    expect(lookup.member("member-gone")).toBeUndefined();
  });
});
