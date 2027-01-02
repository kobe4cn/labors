import { normalizePhone } from "../auth/otp";
import { paymentsForJobRows, requesterJobRows } from "../requester/job-rows";
import type { RequesterJobRow } from "../requester/job-rows";
import { parsePaymentLimitCents } from "./payment-limit";
import {
  OrganizationMemberExistsError,
  SetupIntentNotFoundError,
} from "./ports";
import type {
  Clock,
  Organization,
  OrganizationMember,
  PaymentGateway,
  PaymentMethodSummary,
  Repository,
  SavedPaymentMethod,
  SetupIntentInfo,
  User,
} from "./ports";
import type { RequesterMarkKind } from "./ports/open-phase";
import {
  BIDI_CONTROL,
  BIDI_MARKS,
  INVISIBLE_FORMATTING,
  INVISIBLE_TAG_CHARS,
  ZERO_WIDTH,
  ZERO_WIDTH_JOINERS,
} from "./invisible-chars";

/**
 * Organization 的领域服务（#184，ADR 0007）：注册、成员管理、实时查
 * 成员关系、Organization 名下的 Job 列表（#186）。规则（#9 上人的决
 * 定）：只有 role = requester 的用户能注册 Organization 或被加为
 * Member；创建者自动成为管理员；可以有多个管理员；只有管理员能加
 * 入、移除 Member；不能移除最后一个管理员；加 Member 时直接加入，
 * 不发通知、不需对方确认。命令层与页面在 #9 的后续子票。
 */

/** NZBN：13 位 ASCII 数字（GLOSSARY：只校验格式，不向外部核验）。 */
const NZBN = /^\d{13}$/;
/** GST 号：8–9 位 ASCII 数字，可空。 */
const GST_NUMBER = /^\d{8,9}$/;

/**
 * NZBN 是否合法：先过 typeof 关卡再跑正则（RegExp.test 会把数组强转成
 * 字符串、对 Symbol 抛 TypeError）；正则不带 u 标志时 \d 只认 ASCII
 * 数字，全角数字等近形字符一律不合法。类型谓词让调用方校验后直接
 * 收窄成 string，不用再断言。
 */
export function isValidNzbn(v: unknown): v is string {
  return typeof v === "string" && NZBN.test(v);
}

/** 同 isValidNzbn：GST 号可空，给了就必须是 8–9 位 ASCII 数字。 */
export function isValidGstNumber(v: unknown): v is string {
  return typeof v === "string" && GST_NUMBER.test(v);
}

/**
 * 本人能否以该 Organization 的名义发布 Job（#1431）：管理员可以；
 * Member 要有 paymentLimitCents 键（与命令层 paymentLimitFor 的同一条
 * 规则，#1125 / ADR 0010）。判「键在不在」用 Object.hasOwn，不能写成
 * 真值或 !== undefined 判断——授权语义是键的存在，额度多大（哪怕 0）
 * 都不影响。
 */
export function canPublishOnBehalf(member: OrganizationMember): boolean {
  return member.role === "admin" || Object.hasOwn(member, "paymentLimitCents");
}

/** Organization 名称长度上限（UTF-16 码元数）：局部取舍，见 validateName。 */
export const MAX_ORGANIZATION_NAME_LENGTH = 200;

/** 注册输入不合法（name / NZBN / GST 号）。调用方用 instanceof 判断。 */
export class OrganizationValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrganizationValidationError";
  }
}

/** 只有 role = requester 的用户能注册 Organization 或被加为 Member。 */
export class RequesterRoleRequiredError extends Error {
  constructor() {
    super("organization: requester role required");
    this.name = "RequesterRoleRequiredError";
  }
}

/**
 * 按手机号加 Member 时查不到已注册用户（手机号非法或未注册同一个
 * 错误，不区分原因）：错误信息不带手机号（日志只露后 3 位的约定）。
 */
export class PhoneNotRegisteredError extends Error {
  constructor() {
    super("addMember: no registered user for the given phone");
    this.name = "PhoneNotRegisteredError";
  }
}

/** 只有管理员能加入、移除 Member（操作者不是该 Organization 的管理员）。 */
export class OrganizationAdminRequiredError extends Error {
  constructor() {
    super("organization: actor must be an admin of the organization");
    this.name = "OrganizationAdminRequiredError";
  }
}

/** 移除的目标不是该 Organization 的 Member。 */
export class OrganizationMemberNotFoundError extends Error {
  constructor() {
    super("removeMember: user is not a member of the organization");
    this.name = "OrganizationMemberNotFoundError";
  }
}

/** 不能移除最后一个管理员：每个 Organization 至少留一个管理员。 */
export class LastOrganizationAdminError extends Error {
  constructor() {
    super("removeMember: cannot remove the last admin of the organization");
    this.name = "LastOrganizationAdminError";
  }
}

/**
 * SetupIntent 不满足确认绑定的条件（#1243，ADR 0010）：网关上不存在
 * （#1317）、没成功、不是本 Organization 的 Customer、或没挂上付款
 * 方式。错误信息只说原因类别，不带 SetupIntent id、Customer id、
 * 付款方式 id 等敏感值。
 */
export class PaymentMethodSetupRejectedError extends Error {
  constructor(reason: string) {
    super(`confirmPaymentMethodSetup: ${reason}`);
    this.name = "PaymentMethodSetupRejectedError";
  }
}

/**
 * 解绑付款方式时撞上并发替换（#1389，ADR 0010）：读到旧值之后，另一
 * 个管理员已把付款方式换掉，清库条件不满足。错误信息固定文案，不带
 * 付款方式 id、Customer id 等敏感值，调用方按 409 提示刷新后重试。
 */
export class PaymentMethodChangedError extends Error {
  constructor() {
    super("removePaymentMethod: the payment method was changed concurrently, reload and retry");
    this.name = "PaymentMethodChangedError";
  }
}

/** C0 控制字符与 DEL：trim 之后仍留在串里捣乱的字符（NUL 会被 PG 拒绝）。 */
const C0_AND_DEL = /[\u0000-\u001f\u007f]/;
/** C1 控制字符 U+0080–U+009F（#249）：trim 不认它，会原样存进单行文本。 */
const C1_CONTROL = /[\u0080-\u009f]/;
/**
 * 双向控制符（#249；字符类 #310 起从共享常量拼出）：覆盖 / isolate /
 * 标记方向（含 LRM / RLM / ALM），渲染顺序会骗过肉眼审查。名称没有
 * 「夹在中间放行」的例外，双向标记一并拒。
 */
const BIDI_CONTROL_RE = new RegExp(`[${BIDI_CONTROL}${BIDI_MARKS}]`);
/**
 * 零宽字符（#249；字符类 #310 起从共享常量拼出）：不可见但参与匹配，
 * 能拼出肉眼分不出的同名。名称不放行任何零宽字符——夹在中间的
 * U+200C / U+200D 也拒（发布表单才有 emoji / 波斯文的例外）。
 */
const ZERO_WIDTH_RE = new RegExp(`[${ZERO_WIDTH}${ZERO_WIDTH_JOINERS}]`);
/**
 * 不可见格式字符（#310，#308 评审事项；#1676 补 U+034F 等四类 BMP
 * 字符与 tag 字符）：软连字符、不可见算符、谚文填充、行 / 段分隔
 * 符、组合字形连接符、蒙古文元音分隔符、高棉文不发音元音、半角谚
 * 文填充，加 tag 字符（INVISIBLE_TAG_CHARS 是代理对片段，用 | 拼在
 * 字符类外面），与发布表单同一份共享常量对齐；命中时仍返回既有的
 * invisible formatting 文案，不加新文案。
 */
const INVISIBLE_FORMATTING_RE = new RegExp(
  `[${INVISIBLE_FORMATTING}]|${INVISIBLE_TAG_CHARS}`,
);

/**
 * Organization 名称的拒绝规则：命中第一条就返回错误信息，全部通过
 * 返回 undefined。validateOrganizationName（register 用，抛错版）与
 * isValidOrganizationName（布尔版）共用这一份——同一种校验全仓只有
 * 一份。名称是自由文本：非 ASCII（毛利语长音、中文、成对代理的
 * emoji）、斜杠、@、全角近形字符都合法放行，不做「只许 ASCII」一
 * 类的限制。不可见字符（C1、双向、零宽、不可见格式）与单独代理字
 * 符在 trim 之前的原串上查：trim 会把首尾的 U+FEFF 当空白去掉，
 * trim 之后再查就漏了开头的 BOM。每一类单独一条检查，去掉任一类，
 * 用例集里对应的用例会变红（#249、#310）。C0 与 DEL 维持在 trim
 * 之后查（首尾的 TAB 一类 trim 掉即算合法）；长度上限按 trim 之后的
 * UTF-16 码元数算。
 */
function organizationNameRejection(v: unknown): string | undefined {
  if (typeof v !== "string") {
    return "organization name must be a string";
  }
  if (C1_CONTROL.test(v)) {
    return "organization name must not contain C1 control characters";
  }
  if (BIDI_CONTROL_RE.test(v)) {
    return "organization name must not contain bidi control characters";
  }
  if (ZERO_WIDTH_RE.test(v)) {
    return "organization name must not contain zero-width characters";
  }
  if (INVISIBLE_FORMATTING_RE.test(v)) {
    return "organization name must not contain invisible formatting characters";
  }
  // 单独的高 / 低代理字符（PG 会静默存成 U+FFFD）；成对的（emoji）合法。
  if (!v.isWellFormed()) {
    return "organization name must not contain lone surrogates";
  }
  const trimmed = v.trim();
  if (trimmed.length === 0) {
    return "organization name must not be empty";
  }
  if (trimmed.length > MAX_ORGANIZATION_NAME_LENGTH) {
    return `organization name must not exceed ${MAX_ORGANIZATION_NAME_LENGTH} characters`;
  }
  if (C0_AND_DEL.test(trimmed)) {
    return "organization name must not contain control characters";
  }
  return undefined;
}

/**
 * Organization 名称是否合法（布尔版，#249）：与抛错版同一套规则，
 * 类型谓词让调用方校验后直接收窄成 string，不用再断言。
 */
export function isValidOrganizationName(v: unknown): v is string {
  return organizationNameRejection(v) === undefined;
}

/**
 * 校验 Organization 名称（register 用）：非法时抛
 * OrganizationValidationError（信息由共用规则给出，这里不做第二份
 * 判断），合法时返回 trim 之后的名称。
 */
function validateOrganizationName(v: unknown): string {
  if (typeof v !== "string") {
    throw new OrganizationValidationError("organization name must be a string");
  }
  const rejection = organizationNameRejection(v);
  if (rejection !== undefined) {
    throw new OrganizationValidationError(rejection);
  }
  return v.trim();
}

/**
 * 企业名下标记的一行（#3918，#3711 拆 1）：给 Org Admin 的「工人标记」
 * 管理页，不带 workerId（ADR 0013：不下发给页面）。
 */
export interface OrganizationWorkerMarkRow {
  kind: RequesterMarkKind;
  /** 本轮标记的设置时刻。 */
  createdAt: Date;
  /**
   * 做标记的成员。markedBy 为空（#3707 之前写入的行）或账号已不存在
   * 时是 null；查得到但没设显示名是 { displayName: undefined }，页面
   * 回落到「未设置名称」。
   */
  markedByUser: { displayName: string | undefined } | null;
  /**
   * 认出这位 Worker 的 Job：他在本 Organization 名下最近一张未放弃的
   * Job（任一成员发布的）。认不出人时两项都是 null。
   */
  jobId: string | null;
  jobTitle: string | null;
}

export interface OrganizationsDeps {
  repo: Repository;
  clock: Clock;
  /** 绑定付款方式的网关操作（#1242，ADR 0010）：建 Customer、SetupIntent、读掩码。 */
  payments: PaymentGateway;
}

export interface Organizations {
  /**
   * 注册 Organization：输入按不可信处理，全部校验通过才写库（失败不
   * 产生副作用）；创建者自动成为管理员。id 由仓库分配。
   */
  register(
    actor: User,
    input: { name: unknown; nzbn: unknown; gstNumber?: unknown },
  ): Promise<Organization>;
  /**
   * 管理员按手机号把已注册的 requester 直接加为 Member（不发通知、
   * 不需对方确认）。手机号非法、未注册、对应用户不是 requester、
   * 操作者不是管理员、已是 Member 时分别抛对应错误。
   */
  addMember(
    actor: User,
    orgId: string,
    rawPhone: unknown,
  ): Promise<OrganizationMember>;
  /** 管理员移除 Member（含其他管理员）；不能移除最后一个管理员。 */
  removeMember(actor: User, orgId: string, userId: string): Promise<void>;
  /** 实时查成员关系（ADR 0007：每次查库，不缓存）。 */
  isMember(orgId: string, userId: string): Promise<boolean>;
  /**
   * 实时取成员行（含角色与付款上限，#866）：命令层以 Organization
   * 名义发布时判断 Member 是否获授权用（ADR 0007：每次查库，不缓存；
   * ADR 0010：paymentLimitCents 键不存在 = 未授权）。
   */
  getMember(
    orgId: string,
    userId: string,
  ): Promise<OrganizationMember | undefined>;
  /**
   * 管理员读成员名单（#2179）：每个成员一行，连同仓库里的用户资料
   *（手机号与显示名）一起带回。只有管理员能调——非成员、普通 Member、
   * 不存在的 org 一律 OrganizationAdminRequiredError（命令层映射 403，
   * 不区分不存在与无权）。成员行每次实时查（ADR 0007），身份一次批量
   * 取回，查库次数固定、不随成员数增长。仓库保证成员行的 userId 都
   * 指向已注册用户，查不到对应用户的行不返回（不构造残缺行）。
   */
  listMembers(
    actor: User,
    orgId: string,
  ): Promise<{ member: OrganizationMember; user: User }[]>;
  /**
   * 管理员读本 Organization 名下的全部 Favorite / Block（#3918，#3711
   * 拆 1），按标记时间倒序。只有管理员能调——非成员、普通 Member、不
   * 存在的 org 一律 OrganizationAdminRequiredError（命令层映射 403，
   * 不区分不存在与无权）。标记按 ownerId = orgId 取：成员以企业名义
   * 打的标记记在企业名下，成员被移出后仍在列；成员以个人名义打的
   * （ownerId 是本人）不在这里。行里不带 workerId（ADR 0013），认人的
   * Job 只出 id 与标题。查库次数固定、不随标记数增长：门禁、标记、
   * 标记人（一次批量）、认人的 Job（一次批量）各一次。
   */
  listWorkerMarks(
    actor: User,
    orgId: string,
  ): Promise<OrganizationWorkerMarkRow[]>;
  /**
   * 实时读 Organization 已保存的付款方式（#1125，ADR 0010）：命令层以
   * Organization 名义发布 Job 时离线扣款用。每次查库、不缓存（多实例）；
   * 还没绑定（或 Organization 不存在）时返回 undefined。只给命令层用，
   * 不导出给页面、不做序列化——掩码信息走 getPaymentMethodSummary。
   */
  getSavedPaymentMethod(
    orgId: string,
  ): Promise<SavedPaymentMethod | undefined>;
  /**
   * 本人可以以其名义发布 Job 的 Organization（#1431）：管理员，或
   * paymentLimitCents 键存在的 Member（canPublishOnBehalf）。给发布页
   * 选择器只出 id、name 和两个布尔值（#3309）：hasPaymentMethod 与
   * getSavedPaymentMethod 同口径（绑过 = paymentMethod 两列都有值），
   * isAdmin 按 member.role——页面用它们区分「联系管理员」与「去设置
   * 付款方式」；付款方式的 id、类型、掩码等字段仍不出门面（#1431）。
   * 没绑付款方式的也在列（那是发布时的 409，不参与这里的筛选）。实时
   * 查库（ADR 0007），调用方不得缓存结果。
   */
  listPublishableOrganizations(userId: string): Promise<
    {
      id: string;
      name: string;
      hasPaymentMethod: boolean;
      isAdmin: boolean;
    }[]
  >;
  /**
   * 本人所属的全部 Organization 及本人角色（#2177，「我的 Organization」
   * 列表页）：按加入顺序，只带 id、名称和角色——付款方式、额度等字段
   * 不出门面。只调一次按用户查成员关系的仓库方法，查库次数不随
   * Organization 数量增长；实时查库（ADR 0007），调用方不得缓存结果。
   */
  listMyOrganizations(
    userId: string,
  ): Promise<{ orgId: string; name: string; role: "admin" | "member" }[]>;
  /**
   * Organization 名下 Job 的当前页（#186，#3616 拆 2，ADR 0007）：所有
   * Member 发布的（requesterId = orgId），不含 Member 以个人名义发布的；
   * Requester 隐藏过的支付失败单不出现、也不计入 total（#1413，排除在
   * Repository 的查询里做）。排序同 Repository：publishedAt 倒序、同秒
   * id 升序。成员校验不在 core（放命令层），这里不做权限判断。
   * #3616：按 Requester 分页取本页 Job，查库次数固定，不随这个
   * Organization 名下与全平台的 Job 数增长（#1101）。
   */
  listJobRowsPage(
    orgId: string,
    page: { limit: number; offset: number },
  ): Promise<{ rows: RequesterJobRow[]; total: number }>;
  /**
   * 管理员授权某个 Member 使用 Organization 的共享付款方式并设单张
   * 上限（#865，ADR 0010）：raw 是表单值（不可信），非法一律
   * OrganizationValidationError（400，不写库）；目标是该 org 的
   * Member 才行（404），是管理员（含本人）不行（400，管理员不受上
   * 限约束）。改上限就是再 set 一次（覆盖）。
   */
  setMemberPaymentLimit(
    actor: User,
    orgId: string,
    userId: string,
    raw: unknown,
  ): Promise<void>;
  /** 管理员撤销 Member 的付款方式授权（清空上限，键消失）。 */
  revokeMemberPaymentLimit(
    actor: User,
    orgId: string,
    userId: string,
  ): Promise<void>;
  /**
   * 管理员发起绑定付款方式（#1242，ADR 0010）：还没有 Stripe Customer
   * 时先在网关建一个并用条件写存下（并发下别人先写成功时重读，用已存
   * 的那个），然后建 SetupIntent，返回客户端确认绑定用的 clientSecret。
   * clientSecret 只在返回值里，不落库、不缓存。
   */
  startPaymentMethodSetup(
    actor: User,
    orgId: string,
  ): Promise<{ clientSecret: string }>;
  /**
   * 管理员读已绑定付款方式的掩码信息（#1242，ADR 0010）：品牌与末
   * 4 位每次从网关取，不落库、不缓存（多实例）。还没绑定时返回 null。
   */
  getPaymentMethodSummary(
    actor: User,
    orgId: string,
  ): Promise<PaymentMethodSummary | null>;
  /**
   * 管理员确认绑定结果（#1243，ADR 0010，含替换）：SetupIntent 必须
   * 同时满足「succeeded、customerId 是本 Organization 已存的 Customer、
   * 挂上了付款方式」三条，否则 PaymentMethodSetupRejectedError 且什么
   * 都不写。满足时带读到的旧值作条件写入新的付款方式 id；替换时写成功
   * 后才 detach 旧的，detach 失败只记日志，新付款方式保持写入。
   *
   * 并发（#1318）：两个管理员同时替换时，后到的一方写库条件不满足，
   * 同样抛 PaymentMethodSetupRejectedError——库保持在并发方写入的值、
   * 旧的不碰，只把本次刚确认的新付款方式 detach 掉（它已是孤儿），不给
   * 网关留孤儿付款方式。并发方写入的恰好是同一个新付款方式时（两人确认
   * 同一条 SetupIntent）它是 in-use 值，不 detach。
   */
  confirmPaymentMethodSetup(
    actor: User,
    orgId: string,
    setupIntentId: string,
  ): Promise<void>;
  /**
   * 管理员解绑付款方式（#1243，ADR 0010）：先清库再 detach 旧的，
   * detach 失败只记日志、解绑照样生效。Customer id 保留。还没绑定时
   * 什么都不做，也不调网关。并发方已换过付款方式时抛
   * PaymentMethodChangedError（#1389），不调网关；并发方已解绑时按
   * 幂等成功返回。
   */
  removePaymentMethod(actor: User, orgId: string): Promise<void>;
}

export function createOrganizations(deps: OrganizationsDeps): Organizations {
  const { repo, clock, payments } = deps;

  /** 操作者必须是该 Organization 的管理员（ADR 0007：实时查，不缓存）。 */
  async function requireAdmin(actor: User, orgId: string): Promise<void> {
    const member = await repo.getOrganizationMember(orgId, actor.id);
    if (member?.role !== "admin") {
      throw new OrganizationAdminRequiredError();
    }
  }

  /**
   * detach 付款方式，失败只记一条日志（#1243）：库里的在用值这时已经
   * 定了（本次写成功，或并发方先写了），网关侧的解绑失败不让命令报错。
   * Stripe 适配器的报错文案带付款方式 id，所以只取 error.name。
   */
  async function detachPaymentMethodQuietly(
    orgId: string,
    paymentMethodId: string,
  ): Promise<void> {
    try {
      await payments.detachPaymentMethod(paymentMethodId);
    } catch (error) {
      const errorName = error instanceof Error ? error.name : typeof error;
      console.error(`payment method detach ${orgId}: ${errorName}`);
    }
  }

  return {
    async register(actor, input) {
      // 校验完所有输入再写库：任何一项失败都不产生副作用。
      if (actor.role !== "requester") {
        throw new RequesterRoleRequiredError();
      }
      const name = validateOrganizationName(input.name);
      if (!isValidNzbn(input.nzbn)) {
        throw new OrganizationValidationError(
          "organization nzbn must be 13 ASCII digits",
        );
      }
      if (input.gstNumber !== undefined && !isValidGstNumber(input.gstNumber)) {
        throw new OrganizationValidationError(
          "organization gstNumber must be 8 or 9 ASCII digits when provided",
        );
      }
      // 创建者自动成为管理员（#9 的决定）：组织和 admin 成员单事务写入，
      // 第二步失败不会留下没有管理员的孤儿组织（#247）。
      return repo.createOrganizationWithAdmin(
        {
          name,
          nzbn: input.nzbn,
          ...(input.gstNumber === undefined
            ? {}
            : { gstNumber: input.gstNumber }),
          createdAt: clock.now(),
        },
        actor.id,
      );
    },

    async addMember(actor, orgId, rawPhone) {
      await requireAdmin(actor, orgId);
      const phone = normalizePhone(rawPhone);
      const user =
        phone === undefined ? undefined : await repo.getUserByPhone(phone);
      if (user === undefined) {
        throw new PhoneNotRegisteredError();
      }
      if (user.role !== "requester") {
        throw new RequesterRoleRequiredError();
      }
      const existing = await repo.getOrganizationMember(orgId, user.id);
      if (existing !== undefined) {
        throw new OrganizationMemberExistsError();
      }
      // 直接加入，不发通知、不需对方确认（#9 的决定）。
      return repo.addOrganizationMember({
        orgId,
        userId: user.id,
        role: "member",
      });
    },

    async removeMember(actor, orgId, userId) {
      await requireAdmin(actor, orgId);
      const result = await repo.removeOrganizationMember(orgId, userId);
      if (result === "notMember") {
        throw new OrganizationMemberNotFoundError();
      }
      if (result === "lastAdmin") {
        throw new LastOrganizationAdminError();
      }
    },

    // #865（ADR 0010）：先查权限再校验输入——非管理员拿非法值只能得
    // 到权限错（403），不暴露校验细节；非法输入在校验层就拦下，不会
    // 到达仓库（CHECK 约束不是这里的兜底）。
    async setMemberPaymentLimit(actor, orgId, userId, raw) {
      await requireAdmin(actor, orgId);
      const cents = parsePaymentLimitCents(raw);
      if (cents === undefined) {
        throw new OrganizationValidationError(
          "member payment limit must be 1..MAX_PAYMENT_LIMIT_CENTS cents as a decimal string",
        );
      }
      const target = await repo.getOrganizationMember(orgId, userId);
      if (target === undefined) {
        throw new OrganizationMemberNotFoundError();
      }
      // 管理员不受上限约束，对管理员设上限没有意义（#865 的决定 A）：
      // 拒绝而不是留下看似生效、实际不生效的数据。
      if (target.role === "admin") {
        throw new OrganizationValidationError(
          "member payment limit cannot be set for an admin",
        );
      }
      const written = await repo.setOrganizationMemberPaymentLimit(
        orgId,
        userId,
        cents,
      );
      if (!written) {
        // 读到成员行之后目标被并发移除：按查无此成员处理。
        throw new OrganizationMemberNotFoundError();
      }
    },

    async revokeMemberPaymentLimit(actor, orgId, userId) {
      await requireAdmin(actor, orgId);
      const target = await repo.getOrganizationMember(orgId, userId);
      if (target === undefined) {
        throw new OrganizationMemberNotFoundError();
      }
      if (target.role === "admin") {
        throw new OrganizationValidationError(
          "member payment limit cannot be set for an admin",
        );
      }
      const written = await repo.setOrganizationMemberPaymentLimit(
        orgId,
        userId,
        null,
      );
      if (!written) {
        throw new OrganizationMemberNotFoundError();
      }
    },

    // #1242（ADR 0010）：权限判断在最前，被拒时网关零调用——不存在
    // 的 org 查不到成员行，同样在这里就抛。
    async startPaymentMethodSetup(actor, orgId) {
      await requireAdmin(actor, orgId);
      let customerId = await repo.getOrganizationStripeCustomerId(orgId);
      if (customerId === undefined) {
        const { customerId: created } = await payments.createCustomer({
          organizationId: orgId,
        });
        // 条件写：已有不同值（并发下别的管理员先写了）返回 false，
        // 重读用已存的那个——Customer 一经绑定不换（#1120）。
        if (await repo.setOrganizationStripeCustomer(orgId, created)) {
          customerId = created;
        } else {
          customerId = await repo.getOrganizationStripeCustomerId(orgId);
        }
        // 重读仍为 undefined：org 被并发删除，没有 Customer 就不该建
        // SetupIntent。竞争留下的孤儿 Customer 在网关侧可接受。
        if (customerId === undefined) {
          throw new OrganizationAdminRequiredError();
        }
      }
      const intent = await payments.createSetupIntent(customerId);
      // clientSecret 只在返回值里，不落库、不缓存（多实例约束）。
      return { clientSecret: intent.clientSecret };
    },

    async getPaymentMethodSummary(actor, orgId) {
      await requireAdmin(actor, orgId);
      // paymentMethod 要 Customer 与付款方式两列都有值才带（#1120）：
      // 键不存在就是还没绑定，返回 null 而不是去网关查。
      const organization = await repo.getOrganization(orgId);
      const paymentMethodId = organization?.paymentMethod?.paymentMethodId;
      if (paymentMethodId === undefined) {
        return null;
      }
      // 掩码信息每次实时从网关取，不落库、不缓存。
      return payments.getPaymentMethodSummary(paymentMethodId);
    },

    // #1243（ADR 0010）：权限判断在最前，被拒时网关零调用。四条门槛
    // 全过才写库：SetupIntent 在网关上不存在（#1317）、没成功、挂在
    // 别的 Customer 上、或还没挂付款方式，都一样是
    // PaymentMethodSetupRejectedError，什么都不写。网关自己的故障不
    // 在其列，原样抛。
    async confirmPaymentMethodSetup(actor, orgId, setupIntentId) {
      await requireAdmin(actor, orgId);
      // 与本 Organization 已存的 Customer 比对（不能用 setOrganization
      // StripeCustomer 的返回值代替：本 org 还没有 Customer 时那会把
      // 别人的 Customer 写进来）。
      const customerId = await repo.getOrganizationStripeCustomerId(orgId);
      if (customerId === undefined) {
        throw new PaymentMethodSetupRejectedError(
          "organization has no stripe customer",
        );
      }
      let intent: SetupIntentInfo;
      try {
        intent = await payments.getSetupIntent(setupIntentId);
      } catch (error) {
        // id 在网关上不存在（#1317）：调用方给的东西不合法，与下面几道
        // 门槛一样拒绝。只认端口的 SetupIntentNotFoundError——网络故障
        // 等网关自己的故障原样抛，不吞成「被拒」（那会报成 400）。
        if (error instanceof SetupIntentNotFoundError) {
          throw new PaymentMethodSetupRejectedError("setup intent not found");
        }
        throw error;
      }
      if (intent.customerId !== customerId) {
        throw new PaymentMethodSetupRejectedError(
          "setup intent belongs to another customer",
        );
      }
      if (intent.status !== "succeeded") {
        throw new PaymentMethodSetupRejectedError(
          `setup intent is ${intent.status}, not succeeded`,
        );
      }
      const newPaymentMethodId = intent.paymentMethodId;
      if (newPaymentMethodId === undefined) {
        throw new PaymentMethodSetupRejectedError(
          "setup intent has no payment method attached",
        );
      }
      // 付款方式必须仍挂在本 Organization 的 Customer 上：Stripe 的
      // SetupIntent 在付款方式解绑后仍是 succeeded，重放旧的 SetupIntent
      // 会把已解绑（不能再离线扣款）的付款方式写回、再把在用的解绑掉
      //（#1243 审查）。
      if (
        (await payments.getPaymentMethodCustomerId(newPaymentMethodId)) !==
        customerId
      ) {
        throw new PaymentMethodSetupRejectedError(
          "payment method is no longer attached to this customer",
        );
      }
      const previousPaymentMethodId =
        (await repo.getOrganization(orgId))?.paymentMethod?.paymentMethodId;
      // 先写库再 detach：detach 失败只记日志，新付款方式保持写入。写库
      // 带读到的旧值作条件（#1318）：没读到就是「未绑定」（null）。并发
      // 下另一个管理员已经换过或解绑时条件不满足，盖不掉对方写入的值。
      if (
        !(await repo.setOrganizationPaymentMethod(
          orgId,
          newPaymentMethodId,
          previousPaymentMethodId ?? null,
        ))
      ) {
        // 写库没成功：库里的值已经不是本次读到的旧值。旧的不碰（归并发
        // 方处理），只收回本次刚确认的新付款方式，不给网关留孤儿。
        // 不能无条件 detach：两人确认同一条 SetupIntent 时，并发方写入
        // 的正是这个付款方式，它现在是 in-use 值。
        const currentPaymentMethodId = (await repo.getOrganization(orgId))
          ?.paymentMethod?.paymentMethodId;
        if (currentPaymentMethodId !== newPaymentMethodId) {
          await detachPaymentMethodQuietly(orgId, newPaymentMethodId);
        }
        throw new PaymentMethodSetupRejectedError(
          "organization has no stripe customer or payment method changed concurrently",
        );
      }
      if (
        previousPaymentMethodId !== undefined &&
        previousPaymentMethodId !== newPaymentMethodId
      ) {
        await detachPaymentMethodQuietly(orgId, previousPaymentMethodId);
      }
    },

    // #1243（ADR 0010）：解绑同理——先清库再 detach，detach 失败只记
    // 日志、解绑照样生效；没绑定时什么都不做，网关零调用。清库同样带
    // 读到的旧值作条件（#1318）：并发方已经换过时条件不满足，盖不掉
    //（#1389）——此时抛 PaymentMethodChangedError，不 detach，让调用
    // 方按 409 提示刷新后重试，而不是静默地什么都没解绑。并发方同样是
    // 解绑（重读已是未绑定）时目标已达成，按幂等成功返回，旧 pm 由先
    // 清库的那一方 detach。
    async removePaymentMethod(actor, orgId) {
      await requireAdmin(actor, orgId);
      const previousPaymentMethodId =
        (await repo.getOrganization(orgId))?.paymentMethod?.paymentMethodId;
      if (previousPaymentMethodId === undefined) {
        return;
      }
      if (
        !(await repo.setOrganizationPaymentMethod(
          orgId,
          null,
          previousPaymentMethodId,
        ))
      ) {
        if ((await repo.getOrganization(orgId))?.paymentMethod === undefined) {
          return;
        }
        throw new PaymentMethodChangedError();
      }
      await detachPaymentMethodQuietly(orgId, previousPaymentMethodId);
    },

    async isMember(orgId, userId) {
      return (await repo.getOrganizationMember(orgId, userId)) !== undefined;
    },

    async getMember(orgId, userId) {
      return repo.getOrganizationMember(orgId, userId);
    },

    async listMembers(actor, orgId) {
      await requireAdmin(actor, orgId);
      const members = await repo.listOrganizationMembers(orgId);
      // 身份一次批量取回（打款页同一份 getUsersByIds 约定）：不逐个
      // getUser，查库次数不随成员数增长。
      const users = await repo.getUsersByIds(members.map((m) => m.userId));
      return members.flatMap((member) => {
        const user = users.get(member.userId);
        return user === undefined ? [] : [{ member, user }];
      });
    },

    async listWorkerMarks(actor, orgId) {
      await requireAdmin(actor, orgId);
      const marks = await repo.listRequesterMarks(orgId);
      // 标记人与认人的 Job 各一次批量取回（同 listMembers 的 getUsersByIds
      // 约定）：空输入也照常调，次数不随标记数（含 0 条）变化。
      const markerIds = [
        ...new Set(
          marks.flatMap((m) => (m.markedBy === null ? [] : [m.markedBy])),
        ),
      ];
      const users = await repo.getUsersByIds(markerIds);
      // 按企业取（ownerId 传 orgId、不带 orgIds）：requesterId = orgId 的
      // Job 都算，不限发布人。
      const jobs = await repo.listLatestJobsForWorkers(
        orgId,
        [...new Set(marks.map((m) => m.workerId))],
      );
      return marks
        .map((mark) => {
          const job = jobs.get(mark.workerId);
          const marker =
            mark.markedBy === null ? undefined : users.get(mark.markedBy);
          return {
            kind: mark.kind,
            createdAt: mark.createdAt,
            markedByUser:
              marker === undefined ? null : { displayName: marker.displayName },
            jobId: job?.jobId ?? null,
            jobTitle: job?.title ?? null,
          };
        })
        // 标记时间倒序；同刻保持仓库的 workerId 升序（Array.prototype.sort 稳定）。
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    },

    // #1125（ADR 0010）：只读库里的绑定（paymentMethod 两列都有值才带，
    // #1120），不碰网关——扣款本身在 marketplace 的发布流程里做。
    async getSavedPaymentMethod(orgId) {
      return (await repo.getOrganization(orgId))?.paymentMethod;
    },

    // #1431：发布页选择器的数据源。只调一次按用户查成员关系的仓库方法，
    // 筛选在内存里做，不对每个 Organization 再逐个查成员或组织（查库
    // 次数不随 Organization 总数增长）。#3309 起多带两个布尔值：
    // hasPaymentMethod 与 getSavedPaymentMethod 同口径（两列都有值才算
    // 绑过，#1120），isAdmin 按 member.role。
    async listPublishableOrganizations(userId) {
      const memberships =
        await repo.listOrganizationMembershipsForUser(userId);
      return memberships
        .filter(({ member }) => canPublishOnBehalf(member))
        .map(({ organization, member }) => ({
          id: organization.id,
          name: organization.name,
          hasPaymentMethod: organization.paymentMethod !== undefined,
          isAdmin: member.role === "admin",
        }));
    },

    async listMyOrganizations(userId) {
      const memberships = await repo.listOrganizationMembershipsForUser(userId);
      return memberships.map(({ organization, member }) => ({
        orgId: organization.id,
        name: organization.name,
        role: member.role,
      }));
    },

    async listJobRowsPage(orgId, { limit, offset }) {
      // #3616：按 Requester 分页取——只从仓库取本页 Job（requesterId =
      // orgId，隐藏过的支付失败单在查询里排除，#1413），不再整表读 Job
      // （#48 的旧决定由父票 #3616 推翻，见 app/core/ports/job.ts 的
      // listRequesterJobsPage）。total 是排除后的总数，页面按它算页数。
      const { jobs, total } = await repo.listRequesterJobsPage({
        requesterIds: [orgId],
        limit,
        offset,
      });
      // Assignment 与账本分录只按本页 Job 一次查回（#3539，账本按单
      // 批量读是 #3573；写法同 requester.jobs.tsx）：jobIds 至多一页的
      // 量，不随全表 Job 数增长。
      const jobIds = jobs.map((job) => job.id);
      const [assignments, ledger] = await Promise.all([
        repo.listAssignmentsForJobs(jobIds),
        repo.listLedgerEntriesForJobs(jobIds),
      ]);
      // 待付款 / 支付失败的单还没记账（#695 决定 Q1=A）：金额取付款记录，
      // 只取本页里的候选，一次批量取回。
      const payments = await paymentsForJobRows(repo, jobs, [orgId]);
      return {
        rows: requesterJobRows(orgId, jobs, assignments, ledger, payments),
        total,
      };
    },
  };
}
