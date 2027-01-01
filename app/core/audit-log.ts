import type { Clock } from "./ports";
import { runInMemoryAmbient } from "./in-memory-ambient";

/**
 * Audit Log（#3098，ADR 0027「Audit Log」，GLOSSARY「Audit Log」）：平台
 * 对「谁对谁的什么数据做了什么」的统一记录，只追加不修改，用于追责和
 * 隐私问询。它不是业务事件：业务规则读各业务自己的记录（worker_ban_events
 * 等），不读 Audit Log。本模块定存储端口（record / list / runAudited）与
 * 动作码清单；命令接入由各领域票做。
 *
 * 记录只存 ID 和动作，不复制数据内容：某类个人数据到期删除时不会和
 * Audit Log 冲突（ADR 0027「每条记录有什么」）。时间由存储写入——PG 用
 * now()，InMemory 用注入的时钟。
 */

/** 操作人种类：user 是真实用户，system 是平台自己（Data Retention 到期删除等）。 */
export type AuditActorKind = "user" | "system";

/** 数据主体种类（是谁的数据）；对象（object）的类型不设清单，各领域自定。 */
export type AuditSubjectType = "user" | "organization";

/**
 * 首发全部动作码（#3098 清单）：后续票可追加，新增时须同时归入 FINANCE
 * 或 NON_FINANCE 之一；页面票给每个码配中英文标签。record 收到清单外的
 * 码一律拒绝，防止各领域票手滑造出没对过账的码。
 */
export const AUDIT_ACTIONS = [
  // 身份
  "identity.approve",
  "identity.reject",
  "credential.approve",
  "credential.reject",
  "retentionHold.set",
  "retentionHold.clear",
  // Ban / Dispute / Warranty
  "worker.ban",
  "worker.unban",
  "badFaithFlag.revoke",
  "noShowAppeal.resolve",
  "dispute.submitVerdict",
  "dispute.confirmVerdict",
  "dispute.rejectVerdict",
  "dispute.orderRework",
  "warrantyDispute.submitVerdict",
  "warrantyDispute.confirmVerdict",
  "warrantyDispute.rejectVerdict",
  "warrantyRepair.assign",
  "warrantyRepair.cancel",
  // 资金
  "payout.run",
  "additionalBonus.grant",
  "payoutLine.recordResult",
  "payoutBatch.recordResult",
  "recovery.markCollecting",
  "recovery.collect",
  "recovery.writeOff",
  "gatewayRefund.void",
  "externalRefund.register",
  "guaranteeOfflineTransfer.register",
  // 配置
  "category.create",
  "category.update",
  "category.activate",
  "category.deactivate",
  "feeRate.schedule",
  "feeRate.revoke",
  "credentialType.create",
  "credentialType.update",
  "openPhase.update",
  "autoGrab.update",
  "tierRules.update",
  // 组织
  "organizationMember.add",
  "organizationMember.remove",
  "organizationMember.setLimit",
  "organizationMember.revokeLimit",
  "assignment.reject",
  "worker.rate",
  "noShow.reopen",
  "dispute.escalate",
  "warrantyClaim.raise",
  "warrantyDispute.raise",
  "requesterMark.set",
  "requesterMark.remove",
  // 敏感读
  "identityPhoto.view",
  "credentialPhoto.view",
  "bankAccount.view",
  "payoutFile.export",
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

const AUDIT_ACTION_SET: ReadonlySet<string> = new Set(AUDIT_ACTIONS);

/**
 * 查看类动作（#3333）：三个「敏感读」动作经 recordView 写入，按 10 分钟
 * 窗口去重——同一操作人、同一动作、同一主体、同一对象只记一条（刷新、
 * 重复请求、Range 请求不再反复记）。payoutFile.export 不在内：下载付款
 * 文件每次都记（record）。新增查看类动作时加进这份清单，并归入 FINANCE
 * 或 NON_FINANCE 之一。
 */
export const VIEW_AUDIT_ACTIONS: readonly AuditAction[] = [
  "identityPhoto.view",
  "credentialPhoto.view",
  "bankAccount.view",
];

const VIEW_AUDIT_ACTION_SET: ReadonlySet<string> = new Set(VIEW_AUDIT_ACTIONS);

/**
 * 查看类去重窗口：距今严格小于 10 分钟算窗口内，恰好 10 分钟的已有记录
 * 不拦新写入。PG 适配器用同一个值拼窗口条件（见 postgres-audit-log.ts），
 * 两边口径由合约用例锁。
 */
export const VIEW_AUDIT_DEDUP_WINDOW_MS = 10 * 60 * 1000;

/**
 * 资金类动作（#3107「已决定」节，码以 #3098 清单为准）：清单「资金」节
 * 全部 10 个，加上 feeRate.schedule、feeRate.revoke、bankAccount.view、
 * payoutFile.export，共 14 个。审计记录页（#3177）对 general 运营按这组
 * 码做服务端排除，只有财务 Duty 的 Operator 能看到这些记录。
 */
export const FINANCE_AUDIT_ACTIONS: readonly AuditAction[] = [
  // 清单「资金」节
  "payout.run",
  "additionalBonus.grant",
  "payoutLine.recordResult",
  "payoutBatch.recordResult",
  "recovery.markCollecting",
  "recovery.collect",
  "recovery.writeOff",
  "gatewayRefund.void",
  "externalRefund.register",
  "guaranteeOfflineTransfer.register",
  // 财务 Duty 才能看的相关动作
  "feeRate.schedule",
  "feeRate.revoke",
  "bankAccount.view",
  "payoutFile.export",
];

/**
 * 非资金类动作（#3229）：与 FINANCE_AUDIT_ACTIONS 合起来必须恰好覆盖
 * AUDIT_ACTIONS——每个动作码都要显式归入两者之一，不留「忘了判断就默认
 * 对 general 可见」的空档。新增动作码时先归入其中一份清单，再写其余代码；
 * 归类错了 findUnclassifiedAuditActions 的单测会变红。内容按 AUDIT_ACTIONS
 * 的分节列出，即资金类之外的其余全部码。
 */
export const NON_FINANCE_AUDIT_ACTIONS: readonly AuditAction[] = [
  // 身份
  "identity.approve",
  "identity.reject",
  "credential.approve",
  "credential.reject",
  "retentionHold.set",
  "retentionHold.clear",
  // Ban / Dispute / Warranty
  "worker.ban",
  "worker.unban",
  "badFaithFlag.revoke",
  "noShowAppeal.resolve",
  "dispute.submitVerdict",
  "dispute.confirmVerdict",
  "dispute.rejectVerdict",
  "dispute.orderRework",
  "warrantyDispute.submitVerdict",
  "warrantyDispute.confirmVerdict",
  "warrantyDispute.rejectVerdict",
  "warrantyRepair.assign",
  "warrantyRepair.cancel",
  // 配置（feeRate.schedule、feeRate.revoke 在资金类）
  "category.create",
  "category.update",
  "category.activate",
  "category.deactivate",
  "credentialType.create",
  "credentialType.update",
  "openPhase.update",
  "autoGrab.update",
  "tierRules.update",
  // 组织
  "organizationMember.add",
  "organizationMember.remove",
  "organizationMember.setLimit",
  "organizationMember.revokeLimit",
  "assignment.reject",
  "worker.rate",
  "noShow.reopen",
  "dispute.escalate",
  "warrantyClaim.raise",
  "warrantyDispute.raise",
  "requesterMark.set",
  "requesterMark.remove",
  // 敏感读（bankAccount.view、payoutFile.export 在资金类）
  "identityPhoto.view",
  "credentialPhoto.view",
];

/**
 * 分类核对（#3229）：检查两组归类清单是否恰好把 all 划分完。unclassified
 * 是 all 里两边都没归的码，overlap 是同时归入两边的码，unknown 是清单里
 * 出现但不在 all 里的码；三项都为空才算归完。正式常量的单测用它锁住
 * FINANCE 与 NON_FINANCE 两个集合，新增动作码忘了归类时用例变红。
 */
export function findUnclassifiedAuditActions(
  all: readonly string[],
  finance: readonly string[],
  nonFinance: readonly string[],
): { unclassified: string[]; overlap: string[]; unknown: string[] } {
  const allSet = new Set(all);
  const financeSet = new Set(finance);
  const nonFinanceSet = new Set(nonFinance);
  const unclassified: string[] = [];
  for (const action of all) {
    if (!financeSet.has(action) && !nonFinanceSet.has(action)) {
      unclassified.push(action);
    }
  }
  const overlap: string[] = [];
  const unknown: string[] = [];
  for (const action of finance) {
    if (nonFinanceSet.has(action)) {
      overlap.push(action);
    }
    if (!allSet.has(action)) {
      unknown.push(action);
    }
  }
  for (const action of nonFinance) {
    if (!financeSet.has(action) && !allSet.has(action)) {
      unknown.push(action);
    }
  }
  return { unclassified, overlap, unknown };
}

/** 操作人：一个 User，或者「系统」。 */
export type AuditActor =
  | { kind: "user"; userId: string }
  | { kind: "system" };

/** 数据主体（是谁的数据）；type 与 id 同空或同不空（CHECK 与校验兜底）。 */
export interface AuditSubject {
  type: AuditSubjectType;
  id: string;
}

/** 对象（被操作的实体）。 */
export interface AuditObject {
  type: string;
  id: string;
}

/** 一条待写审计记录（id 与发生时刻由存储分配）。 */
export interface AuditEntry {
  actor: AuditActor;
  action: AuditAction;
  subject: AuditSubject | null;
  object: AuditObject | null;
  /** 范围：某个 Organization；null 表示平台范围。 */
  scopeOrganizationId: string | null;
  /** 有理由的操作才填（驳回、驳注销等）。 */
  reason: string | null;
}

/** 已写入的审计记录。 */
export type AuditRecord = AuditEntry & {
  id: string;
  occurredAt: Date;
};

/** list 的筛选条件；全部可选，同给多个时取交集。时间区间 [from, to)。 */
export interface AuditFilter {
  actorUserId?: string;
  subjectId?: string;
  action?: AuditAction;
  /**
   * 排除一组动作码（#3176）：在存储层排除，total 也是排除后的总数，
   * 分页才不会对不上。空数组等于不排除；与 action 同给且 action 在
   * 排除集里时返回空页。审计记录页（#3177）对 general 运营传
   * FINANCE_AUDIT_ACTIONS。
   */
  excludeActions?: readonly AuditAction[];
  /** 含下界（occurred_at >= from）。 */
  from?: Date;
  /** 不含上界（occurred_at < to）。 */
  to?: Date;
}

export interface AuditLogPage {
  page: number;
  pageSize: number;
}

export interface AuditLogListResult {
  rows: AuditRecord[];
  total: number;
}

/**
 * Audit Log 存储端口。record 一次写一批（同一条 INSERT），写入前整批
 * 校验：任何一条不合法就整批拒绝、一条不落。list 按 occurred_at 倒序
 * （同一时刻再按 id 倒序）返回，total 是筛选后的总数，页码越界返回
 * 空页。runAudited（#3173）把一次业务写包进审计：entries 可以是数组，
 * 也可以是拿到业务结果再算条目的回调，回调返回 [] 时不写审计；PG 实现
 * 里业务写与审计行同一事务提交（ADR 0027「存储」），内存实现在 fn 成功
 * 后追加。已处在环境事务里再调 runAudited 直接抛错（只有 PG 有环境
 * 事务，内存实现不模拟嵌套）；内存实现在内存环境作用域里跑 fn
 *（in-memory-ambient.ts），exclusive 在里面同 key 重入照常执行、换
 * key 抛错，与 PG 一致。
 */
export interface AuditLog {
  record(entries: readonly AuditEntry[]): Promise<void>;
  /**
   * 查看类审计（#3333）专用写入：只接受 VIEW_AUDIT_ACTIONS 里的动作、
   * 且操作人必须是 User（其余整批拒绝，一条不落——system 没有 userId
   * 进不了去重键）。对每条条目，去重窗口内已有同一操作人 userId、同一
   * 动作、同一主体、同一对象（type + id）的记录就跳过不写；同一批内
   * 同键的也只写一条。并发两请求同时查不到对方的行时各写一条，只少
   * 去重不丢审计。其余动作仍走 record，逐次记录不变。
   */
  recordView(entries: readonly AuditEntry[]): Promise<void>;
  list(
    filter: AuditFilter,
    page: AuditLogPage,
  ): Promise<AuditLogListResult>;
  runAudited<T>(
    entries: readonly AuditEntry[] | ((result: T) => readonly AuditEntry[]),
    fn: () => Promise<T>,
  ): Promise<T>;
}

/**
 * 审计记录不合法（动作码不在清单、操作人 / 数据主体缺半边等）。校验
 * 与 InMemory / PG 两个实现共用，保证两边拒绝同样的输入——不然内存
 * 放行、PG 撞 CHECK 抛错，合约就对不上了。
 */
export class AuditEntryInvalidError extends Error {
  constructor(field: string, reason: string) {
    super(`invalid audit entry ${field}: ${reason}`);
    this.name = "AuditEntryInvalidError";
  }
}

/** 非空串（id、对象类型这类：空串没有意义，两个实现都拒）。 */
function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

/**
 * 写入前校验一条审计记录，不合法抛 AuditEntryInvalidError。校验面与
 * audit_log 的 CHECK 一致（动作码清单、操作人二选一、数据主体同空或
 * 同不空），另加 id / 对象类型的非空检查——这些 CHECK 不拦，合约里
 * 两个实现要一致就得在共用校验里拦。
 */
export function validateAuditEntry(entry: AuditEntry): void {
  if (!AUDIT_ACTION_SET.has(entry.action)) {
    throw new AuditEntryInvalidError(
      "action",
      `unknown action ${String(entry.action)}`,
    );
  }
  // kind 先取出来：走不到的 else 分支说明传入类型不在清单（运行期
  // 绕过类型来的脏值），报错要带上原值
  const actorKind: string = entry.actor.kind;
  if (entry.actor.kind === "user") {
    if (!isNonEmptyString(entry.actor.userId)) {
      throw new AuditEntryInvalidError("actor", "user actor needs userId");
    }
  } else if (entry.actor.kind === "system") {
    if ("userId" in entry.actor) {
      // 带着不带值都是谎：静默丢掉操作人比拒绝更危险（找不到责任人）
      throw new AuditEntryInvalidError(
        "actor",
        "system actor must not carry userId",
      );
    }
  } else {
    throw new AuditEntryInvalidError(
      "actor",
      `unknown actor kind ${String(actorKind)}`,
    );
  }
  if (entry.subject != null) {
    if (
      entry.subject.type !== "user" &&
      entry.subject.type !== "organization"
    ) {
      throw new AuditEntryInvalidError(
        "subject",
        `unknown subject type ${String(entry.subject.type)}`,
      );
    }
    if (!isNonEmptyString(entry.subject.id)) {
      throw new AuditEntryInvalidError("subject", "subject needs id");
    }
  }
  if (entry.object != null) {
    if (!isNonEmptyString(entry.object.type)) {
      throw new AuditEntryInvalidError("object", "object needs type");
    }
    if (!isNonEmptyString(entry.object.id)) {
      throw new AuditEntryInvalidError("object", "object needs id");
    }
  }
}

/**
 * 查看类条目的写入前校验（#3333）：先过通用校验，再只放行查看类动作、
 * 且操作人必须是 User。system 没有 userId 进不了去重键，目前也没有
 * system 的敏感读；要走逐次记录的调用方（非查看类动作、CSV 导出）把
 * 条目传进 recordView 是拿错了方法——整批拒绝比静默改逐次记录更醒目
 *（#3333 的 sandcastle:decided：system 操作人选整批拒绝而非跳过或当
 * null 键）。
 */
export function validateViewAuditEntry(entry: AuditEntry): void {
  validateAuditEntry(entry);
  if (!VIEW_AUDIT_ACTION_SET.has(entry.action)) {
    throw new AuditEntryInvalidError(
      "action",
      `recordView only accepts view actions, got ${String(entry.action)}`,
    );
  }
  if (entry.actor.kind !== "user") {
    throw new AuditEntryInvalidError(
      "actor",
      "recordView needs a user actor (system has no userId to dedup on)",
    );
  }
}

/**
 * recordView 的去重键（#3333）：操作人 userId + 动作 + 主体（type + id）
 * + 对象（type + id），可空字段以 null 参与。键的编码只有这一份——内存
 * 实现与 PG 适配器（行 → 键）都经它生成，保证两边的比较口径一致。
 */
export function viewAuditDedupKey(
  userId: string | null,
  action: AuditAction,
  subjectType: string | null,
  subjectId: string | null,
  objectType: string | null,
  objectId: string | null,
): string {
  return JSON.stringify([
    userId,
    action,
    subjectType,
    subjectId,
    objectType,
    objectId,
  ]);
}

/** AuditEntry / AuditRecord 侧的去重键；操作人为 system 时 userId 记 null（recordView 的校验拒它，不会走到写入）。 */
export function viewAuditDedupKeyOf(entry: {
  actor: AuditActor;
  action: AuditAction;
  subject: AuditSubject | null;
  object: AuditObject | null;
}): string {
  return viewAuditDedupKey(
    entry.actor.kind === "user" ? entry.actor.userId : null,
    entry.action,
    entry.subject?.type ?? null,
    entry.subject?.id ?? null,
    entry.object?.type ?? null,
    entry.object?.id ?? null,
  );
}

/** 读副本（Date 也复制，写法同 identity-verification.ts）。 */
function copyOf(record: AuditRecord): AuditRecord {
  return { ...record, occurredAt: new Date(record.occurredAt.getTime()) };
}

/** occurred_at 倒序；同一时刻按 id 倒序（与 PG 的 ORDER BY 一致）。 */
function compareDesc(a: AuditRecord, b: AuditRecord): number {
  const byTime = b.occurredAt.getTime() - a.occurredAt.getTime();
  if (byTime !== 0) return byTime;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/**
 * 内存 AuditLog（正式实现，非 core/fakes：路由测试会通过 vi.mock 换成
 * 它，正式代码不能引用 fakes）。行为对齐 PG 适配器：id 用 uuid，整批
 * 校验后一次写入；发生时刻取注入时钟的 now()——一次 record 里多条共用
 * 同一时刻，与 PG 单条 INSERT 里 now() 全行相同一致。runAudited 只保留
 * 「成功后追加、抛错不追加」的顺序语义：内存里没有事务可回滚，不模拟
 * PG 的回滚与嵌套拒绝；fn 在内存环境作用域里跑（in-memory-ambient.ts），
 * exclusive 在里面同 key 重入照常执行、换 key 抛错，与 PG 的环境事务
 * 一致。
 */
export class InMemoryAuditLog implements AuditLog {
  private readonly records: AuditRecord[] = [];

  constructor(private readonly clock: Clock) {}

  async record(entries: readonly AuditEntry[]): Promise<void> {
    // 整批先校验再写：一条不合法整批拒绝，不留部分写入。可空字段按
    // null 落（undefined 归一成 null），读回与 PG 的 NULL 一致。
    for (const entry of entries) validateAuditEntry(entry);
    if (entries.length === 0) return;
    const occurredAt = this.clock.now();
    for (const entry of entries) {
      this.records.push({
        actor: entry.actor,
        action: entry.action,
        subject: entry.subject ?? null,
        object: entry.object ?? null,
        scopeOrganizationId: entry.scopeOrganizationId ?? null,
        reason: entry.reason ?? null,
        id: crypto.randomUUID(),
        occurredAt: new Date(occurredAt.getTime()),
      });
    }
  }

  /**
   * 查看类写入（#3333）：整批先校验（一条不合法整批拒绝），再用注入
   * 时钟算窗口——距今严格小于 10 分钟（occurredAt > now − 窗口）的同键
   * 记录让同键条目跳过，批内重复同样只留第一条；剩下的走 record（全部
   * 被去重时是空批，不写）。
   */
  async recordView(entries: readonly AuditEntry[]): Promise<void> {
    for (const entry of entries) validateViewAuditEntry(entry);
    if (entries.length === 0) return;
    const windowStart =
      this.clock.now().getTime() - VIEW_AUDIT_DEDUP_WINDOW_MS;
    const seen = new Set<string>();
    for (const record of this.records) {
      // 严格大于：恰好 10 分钟前的记录已出窗，不拦新写入
      if (record.occurredAt.getTime() > windowStart) {
        seen.add(viewAuditDedupKeyOf(record));
      }
    }
    const fresh: AuditEntry[] = [];
    for (const entry of entries) {
      const key = viewAuditDedupKeyOf(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      fresh.push(entry);
    }
    await this.record(fresh);
  }

  async runAudited<T>(
    entries: readonly AuditEntry[] | ((result: T) => readonly AuditEntry[]),
    fn: () => Promise<T>,
  ): Promise<T> {
    // 业务回调先跑：条目在 fn 返回之后再求值（fn 产生的结果，如新分配
    // 的 id，可以直接进审计条目）并校验；fn 抛错时不追加、错误原样冒出。
    // fn 在内存环境作用域里跑（#3270）：exclusive 在里面同 key 重入、
    // 换 key 抛错，与 PG 的环境事务一致（见 in-memory-ambient.ts）。
    const result = await runInMemoryAmbient(fn);
    const resolved = typeof entries === "function" ? entries(result) : entries;
    await this.record(resolved);
    return result;
  }

  async list(
    filter: AuditFilter,
    page: AuditLogPage,
  ): Promise<AuditLogListResult> {
    const filtered = this.records.filter(
      (record) =>
        (filter.actorUserId === undefined ||
          (record.actor.kind === "user" &&
            record.actor.userId === filter.actorUserId)) &&
        (filter.subjectId === undefined ||
          (record.subject !== null && record.subject.id === filter.subjectId)) &&
        (filter.action === undefined || record.action === filter.action) &&
        // excludeActions 非空时在存储层排除（与 PG 的 notInArray 一致）；
        // 空数组等于不排除
        (filter.excludeActions === undefined ||
          filter.excludeActions.length === 0 ||
          !filter.excludeActions.includes(record.action)) &&
        (filter.from === undefined ||
          record.occurredAt.getTime() >= filter.from.getTime()) &&
        (filter.to === undefined ||
          record.occurredAt.getTime() < filter.to.getTime()),
    );
    const sorted = [...filtered].sort(compareDesc);
    // 页码或页大小不合法（<1、非整数）与越界一样按空页处理，total 照常返回
    const valid =
      Number.isInteger(page.page) &&
      page.page >= 1 &&
      Number.isInteger(page.pageSize) &&
      page.pageSize >= 1;
    const rows = valid
      ? sorted
          .slice((page.page - 1) * page.pageSize, page.page * page.pageSize)
          .map(copyOf)
      : [];
    return { rows, total: sorted.length };
  }
}
