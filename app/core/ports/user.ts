// 用户、Operator 权限领域类型、错误与 UserRepository（#466 从 ports.ts 拆出）。

import type { Lang } from "../../i18n";
import { CONTROL_CHARS } from "../text-fields";
import type { ActiveBan, WorkerBanEvent } from "../worker-ban-state";

/**
 * 账号角色（#7 的决定）：一个手机号只对应一个角色；
 * Operator 不能自助注册（由运营在内部创建）。
 */
export type UserRole = "requester" | "worker" | "operator";

/**
 * Operator 的运营权限白名单（ADR 0006）：general=普通运营，finance=财务。
 * 白名单只在这一处定义，将来加第三种权限（ADR 0006）只改这里。
 * 权限只对 role=operator 的用户有意义；只能由种子 / 内部脚本设置，
 * 没有界面授予入口，也不出现在任何表单或 action 里。
 */
export const OPERATOR_PERMISSIONS = ["general", "finance"] as const;

/** Operator 的运营权限（ADR 0006），取值见 OPERATOR_PERMISSIONS。 */
export type OperatorPermission = (typeof OPERATOR_PERMISSIONS)[number];

/** v 是否在 OPERATOR_PERMISSIONS 白名单里：读回 fail-closed 与写入校验共用。 */
export function isOperatorPermission(v: unknown): v is OperatorPermission {
  return (
    typeof v === "string" &&
    (OPERATOR_PERMISSIONS as readonly string[]).includes(v)
  );
}

/**
 * createUser 时手机号已注册（含并发下撞唯一约束）。调用方用 instanceof
 * 判断，不要匹配错误文案。信息里不带手机号（日志只露后 3 位的约定）。
 */
export class PhoneAlreadyRegisteredError extends Error {
  constructor() {
    super("createUser: phone already registered");
    this.name = "PhoneAlreadyRegisteredError";
  }
}

/**
 * createUser 的 operatorPermission 不被允许：非 Operator（requester /
 * worker）带了权限，或取值不在 OPERATOR_PERMISSIONS 白名单里（ADR 0006）。
 * 调用方用 instanceof 判断。
 */
export class OperatorPermissionNotAllowedError extends Error {
  constructor(message = "createUser: operatorPermission is only allowed for operators") {
    super(message);
    this.name = "OperatorPermissionNotAllowedError";
  }
}

/**
 * createUser 的 operatorPermission 入参校验（ADR 0006）：内存版与
 * PostgreSQL 版共用，保证两个实现行为一致。写库前调用，抛
 * OperatorPermissionNotAllowedError 时不产生任何副作用。只放行
 * undefined（=没传）和白名单里的两个值，其余（含 null）一律拒绝。
 */
export function assertOperatorPermissionAllowed(
  role: UserRole,
  operatorPermission: OperatorPermission | undefined,
): void {
  if (operatorPermission !== undefined && role !== "operator") {
    throw new OperatorPermissionNotAllowedError();
  }
  if (operatorPermission !== undefined && !isOperatorPermission(operatorPermission)) {
    throw new OperatorPermissionNotAllowedError(
      "createUser: operatorPermission must be one of OPERATOR_PERMISSIONS",
    );
  }
}

/** 注册用户：手机号按 E.164 保存（app/auth/otp.ts 的 normalizePhone）。 */
export interface User {
  id: string;
  /** E.164 格式（如 +64211234567），全库唯一。 */
  phone: string;
  role: UserRole;
  /** 界面语言；注册时未选则为空，用默认英文。 */
  lang?: Lang;
  /**
   * 账号姓名（ADR 0013）：选填，注册不收集、已有账号不回填。
   * 列为 NULL 时读回不带这个键（与 lang 同一形状）；日志与错误
   * 信息不输出姓名。
   */
  displayName?: string;
  /** 会话版本号（#113）：登录时写进会话，退出时加 1 作废该用户所有会话。 */
  sessionVersion: number;
  /**
   * Operator 的运营权限（ADR 0006）：只对 role=operator 有效，取值
   * 必须在 OPERATOR_PERMISSIONS 白名单里。没设权限的 Operator 按
   * 普通运营（general）对待（最小权限）；读回白名单外的脏值时
   * 同样不放这个键（fail-closed，#216）。
   */
  operatorPermission?: OperatorPermission;
  createdAt: Date;
}

/** 用户与会话版本号的持久化（#466 从 Repository 拆出）。 */
export interface UserRepository {
  /**
   * 注册新用户：不传 id 时生成；手机号已注册时抛
   * PhoneAlreadyRegisteredError（并发下同样抛它，不冒成 500）。createdAt 由仓库记录创建时刻。
   */
  createUser(input: {
    id?: string;
    phone: string;
    role: UserRole;
    lang?: Lang;
    /**
     * 只对 operator 有效，取值必须在 OPERATOR_PERMISSIONS 白名单里；
     * 违反任一条抛 OperatorPermissionNotAllowedError（写库前，#216）。
     */
    operatorPermission?: OperatorPermission;
    /**
     * 账号姓名（ADR 0013，#1709）：选填；值先经 app/core/display-name.ts
     * 的 parseDisplayName 校验，仓库只负责写，不再校验。与 role /
     * operatorPermission 在同一次写入落库，不传（或传 undefined）时
     * 列保持 NULL、读回不带这个键。日志与错误信息不输出姓名。
     */
    displayName?: string;
  }): Promise<User>;
  getUser(id: string): Promise<User | undefined>;
  getUserByPhone(phone: string): Promise<User | undefined>;
  /**
   * 批量按 id 取用户（打款页 #1396）：一次调用最多一条 SQL，调用方把
   * 一页要用到的 id 合并去重后传入，避免逐个 getUser 的 N+1。结果只含
   * 存在的用户；不存在、形状非法（isPlausibleUserId 过不过关）与重复的
   * id 不进结果，也不抛错。空数组返回空 Map。
   */
  getUsersByIds(ids: readonly string[]): Promise<Map<string, User>>;
  /** 更新界面语言；用户不存在时抛错。 */
  updateUserLang(id: string, lang: Lang): Promise<void>;
  /**
   * 更新账号姓名（ADR 0013）：传 null 清空。值先经 app/core/display-name.ts
   * 的 parseDisplayName 校验，仓库只负责写。用户不存在时抛错；错误
   * 信息只带 id，不带姓名。
   */
  updateUserDisplayName(id: string, displayName: string | null): Promise<void>;
  /**
   * 会话版本号加 1（#113）：作废该用户已签出的所有会话 cookie。
   * 带期望版本的条件更新（必须是单条原子 UPDATE，不能先读后写，
   * ADR 0005）：只有该用户当前 session_version 与 expectedVersion
   * 相等时才加 1；不匹配（cookie 已因退出 / 号被顶而作废）或用户
   * 不存在时影响 0 行、静默无操作（不抛错，与 updateUserLang 不同：
   * 退出时用户可能已被删，旧 cookie 本就解析不出用户，无需报错）。
   * 不带条件的话，已作废的旧 cookie 还能反复递增版本号，把用户每次
   * 重新登录拿到的新会话踢下线（PR #137 review 打回）。
   */
  bumpSessionVersion(id: string, expectedVersion: number): Promise<void>;
  /**
   * 下 Ban（#1937，GLOSSARY「Ban」）：往 worker_ban_events 追加一条 ban
   * 事件并返回 true。该 Worker 当前已被 Ban（最后一条事件是未到期的
   * ban，「到期」按入参 at 判断）时返回 false、不写事件；并发下同时下
   * Ban 恰好一次成功。workerId 形状不合法（isPlausibleUserId 不过）返回
   * false、不碰存储；形状合法但用户不存在时抛错（信息只带 id）。
   * 理由与到期日的业务校验在命令层（#1938），仓库只负责写。
   */
  banWorker(input: {
    workerId: string;
    operatorId: string;
    reason: string;
    /** 到期时刻；不设到期（持续到解除）传 null。 */
    expiresAt: Date | null;
    at: Date;
  }): Promise<boolean>;
  /**
   * 解除 Ban（#1937）：追加一条 unban 事件并返回 true。该 Worker 当前
   * 没有 Ban（从未 Ban、已解除过或已到期——按入参 at 判断）时返回
   * false、不写事件；并发下同时解除恰好一次成功。workerId 形状不合法
   * 返回 false、不碰存储；形状合法但用户不存在时抛错（信息只带 id）。
   */
  unbanWorker(input: {
    workerId: string;
    operatorId: string;
    reason: string;
    at: Date;
  }): Promise<boolean>;
  /**
   * 这个 Worker 现在是否被 Ban（#747 用它拦 Grab）：生效中返回
   * ActiveBan（理由、到期日可空、下 Ban 时刻与操作人），否则 null。
   * 「生效中」的判定与 fake / PG 一致地走 activeBanFromEvents；到期
   * 时间 ≤ now 算未 Ban。workerId 形状不合法返回 null、不碰存储。
   */
  activeBanFor(workerId: string, now: Date): Promise<ActiveBan | null>;
  /**
   * 全部 Worker（users 里 role='worker'，没存资料的也算）及其当前
   * Ban 状态（#1939 运营列表）：一次调用一条 SQL，查库次数不随 Worker
   * 数增长。name 是账号姓名（ADR 0013），没存为 null。
   */
  listWorkersWithBan(now: Date): Promise<
    Array<{ id: string; name: string | null; ban: ActiveBan | null }>
  >;
  /**
   * 运营列表里按搜索词筛出的 Worker 及其当前 Ban 状态（#3805，
   * #3736 拆 2/3）：返回形状、按 id 升序、「生效中」按入参 now 判定，
   * 都与 listWorkersWithBan 相同，只是多一个筛选条件——一次调用一条
   * SQL，查库次数不随 Worker 数增长。两条规则任一命中即返回：
   * - 显示名：query 是 users.display_name 的大小写不敏感子串。PG 用
   *   ILIKE … ESCAPE '\'，`%`、`_`、`\` 按字面匹配、不当通配符；没存
   *   显示名的 Worker 不按名字命中。
   * - 手机号后几位：query 去掉空格后是 ≥ MIN_WORKER_SEARCH_PHONE_DIGITS
   *   位的纯 ASCII 数字时，另外按 users.phone（E.164）后缀匹配。
   * 只返回 role='worker'。手机号只在存储里用于匹配，不进返回值、不进
   * 日志（ADR 0013）。query 必须是规范化之后的值（app/operator/
   * worker-search.ts 的 parseWorkerSearch），不合法时抛 RangeError，见
   * assertWorkerSearchQuery。
   */
  searchWorkersWithBan(now: Date, query: string): Promise<
    Array<{ id: string; name: string | null; ban: ActiveBan | null }>
  >;
  /**
   * 该 Worker 的 Ban 历史审计（#1937）：每次下 Ban / 解除的操作人、
   * 时刻、理由与到期日，按发生顺序（seq）升序。workerId 形状不合法
   * 返回空数组、不碰存储。
   */
  listWorkerBanEvents(workerId: string): Promise<WorkerBanEvent[]>;
}

/** searchWorkersWithBan 的搜索词长度上限（JS 字符串长度，按规范化之后的值算）。 */
export const MAX_WORKER_SEARCH_QUERY_LENGTH = 50;

/** 搜索词去掉空格后至少这么多位纯数字，才另外按手机号后缀匹配。 */
export const MIN_WORKER_SEARCH_PHONE_DIGITS = 3;

/**
 * 校验 searchWorkersWithBan 的搜索词：必须是字符串、去空白后非空、
 * 不超过 MAX_WORKER_SEARCH_QUERY_LENGTH、不含控制字符（C0 与 DEL），
 * 否则抛 RangeError。Fake 与 PostgreSQL 两个实现开头都调用它（写法照
 * assertOperatorJobsPageQuery），保证边界上行为一致：非法的搜索词在
 * 查库之前就拒绝——含 NUL 的串到不了 PG（会冒成 invalid byte sequence
 * 的 500）。完整的规范化（trim、回落成不筛选）在路由侧的
 * parseWorkerSearch，它返回的值一定过得了这里。
 */
export function assertWorkerSearchQuery(query: string): void {
  if (typeof query !== "string" || query.trim() === "") {
    throw new RangeError(
      "searchWorkersWithBan 的 query 必须是非空的字符串",
    );
  }
  if (query.length > MAX_WORKER_SEARCH_QUERY_LENGTH) {
    throw new RangeError(
      `searchWorkersWithBan 的 query 不能超过 ${MAX_WORKER_SEARCH_QUERY_LENGTH} 个字符`,
    );
  }
  if (CONTROL_CHARS.test(query)) {
    throw new RangeError(
      "searchWorkersWithBan 的 query 不能含控制字符",
    );
  }
}

/**
 * 搜索词是「手机号后几位」时返回那串数字：去掉空格（U+0020）后是
 * ≥ MIN_WORKER_SEARCH_PHONE_DIGITS 位的纯 ASCII 数字；否则返回 null
 * （只按显示名匹配）。带 `+`、连字符、全角数字的串都不是纯数字。
 * Fake 与 PostgreSQL 两个实现共用它判定，保证两边「哪些搜索词按手机号
 * 匹配」一致。
 */
export function workerSearchPhoneDigits(query: string): string | null {
  const digits = query.replace(/ /g, "");
  return digits.length >= MIN_WORKER_SEARCH_PHONE_DIGITS &&
    /^[0-9]+$/.test(digits)
    ? digits
    : null;
}
