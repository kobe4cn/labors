// 事件记录相关人的「操作成员 · 企业名」口径（#3797，ACC-021）。企业名下
// 的工单任一 Member 都能操作，Job / Assignment 的 requesterId 存的是 orgId
//（ADR 0007），动手的那位要另外记在记录上（打回记录的 rejectedBy、
// 验收写在 Assignment 上的 acceptedBy）。
// 这里按「记录上的操作成员 + 企业名」拼出相关人：成员还在就显示
//「成员显示名 · 企业名」；旧数据没有留痕、或字段指向的用户已经不存在
//（没有外键，用户可能被删）时回落企业名；个人单不拼，交给调用方回落
// 下单人名。显示范围只限 Operator 页面（ADR 0013：姓名只给 Operator 和
// 本人看）。
import type { Lang } from "../i18n";
import type { User, UserRepository } from "../core/ports/user";
import { userDisplayName } from "./user-names";

/** 一页要显示的用户查找表：名字按 userDisplayName 口径；member 另外回答
 *「这个用户在不在」——名字回答不了，找不到用户时名字会回落成 id 本身。 */
export interface UserLookup {
  name(id: string): string;
  member(id: string): User | undefined;
}

/**
 * 把用到的 id 合并去重后调一次 getUsersByIds（查库次数不随事件数与
 * 人数增长，#1396），返回查找表。空集合也可以直接调（fake / PG 都返回
 * 空 Map）。
 */
export async function loadUserLookup(
  repo: Pick<UserRepository, "getUsersByIds">,
  ids: Iterable<string>,
  lang: Lang,
): Promise<UserLookup> {
  const users = await repo.getUsersByIds([...new Set(ids)]);
  return {
    name: (id: string) => userDisplayName(lang, id, users.get(id)?.displayName),
    member: (id: string) => users.get(id),
  };
}

/**
 * 企业单事件的相关人：动手的成员还在时「成员显示名 · 企业名」；其余
 *（没有留痕、成员已不存在）只有企业名。个人单（没有企业名）返回
 * undefined，由调用方回落下单人名——个人单的署名一律是发单人，不看
 * 操作成员。
 */
export function eventActorLabel(
  actorId: string | undefined,
  organizationName: string | null | undefined,
  lookup: UserLookup,
): string | undefined {
  if (organizationName === null || organizationName === undefined) {
    return undefined;
  }
  // 用户在不在只看 member()：找不到时 name() 回落成 id，不能拿名字判断
  if (actorId !== undefined && lookup.member(actorId) !== undefined) {
    return `${lookup.name(actorId)} · ${organizationName}`;
  }
  return organizationName;
}
