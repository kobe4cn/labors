import { normalizePhone } from "../auth/otp";
import { OrganizationMemberExistsError } from "./ports";
import type {
  Clock,
  Organization,
  OrganizationMember,
  Repository,
  User,
} from "./ports";

/**
 * Organization 的领域服务（#184，ADR 0007）：注册、成员管理、实时查
 * 成员关系。规则（#9 上人的决定）：只有 role = requester 的用户能注册
 * Organization 或被加为 Member；创建者自动成为管理员；可以有多个管理
 * 员；只有管理员能加入、移除 Member；不能移除最后一个管理员；加
 * Member 时直接加入，不发通知、不需对方确认。本票只做 core，命令层
 * 与页面在 #9 的后续子票。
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
 * 校验 Organization 名称（外部输入）：非空、不超过上限、不含 C0 控制
 * 字符与 DEL——NUL 会被 PostgreSQL 拒绝、其余控制字符在单行文本里
 * 只会捣乱。名称是自由文本，非 ASCII（如毛利语长音）原样放行。
 */
function validateOrganizationName(v: unknown): string {
  if (typeof v !== "string") {
    throw new OrganizationValidationError("organization name must be a string");
  }
  const trimmed = v.trim();
  if (trimmed.length === 0) {
    throw new OrganizationValidationError("organization name must not be empty");
  }
  if (trimmed.length > MAX_ORGANIZATION_NAME_LENGTH) {
    throw new OrganizationValidationError(
      `organization name must not exceed ${MAX_ORGANIZATION_NAME_LENGTH} characters`,
    );
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new OrganizationValidationError(
      "organization name must not contain control characters",
    );
  }
  return trimmed;
}

export interface OrganizationsDeps {
  repo: Repository;
  clock: Clock;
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
}

export function createOrganizations(deps: OrganizationsDeps): Organizations {
  const { repo, clock } = deps;

  /** 操作者必须是该 Organization 的管理员（ADR 0007：实时查，不缓存）。 */
  async function requireAdmin(actor: User, orgId: string): Promise<void> {
    const member = await repo.getOrganizationMember(orgId, actor.id);
    if (member?.role !== "admin") {
      throw new OrganizationAdminRequiredError();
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
      const organization = await repo.createOrganization({
        name,
        nzbn: input.nzbn,
        ...(input.gstNumber === undefined
          ? {}
          : { gstNumber: input.gstNumber }),
        createdAt: clock.now(),
      });
      // 创建者自动成为管理员（#9 的决定）。
      await repo.addOrganizationMember({
        orgId: organization.id,
        userId: actor.id,
        role: "admin",
      });
      return organization;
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

    async isMember(orgId, userId) {
      return (await repo.getOrganizationMember(orgId, userId)) !== undefined;
    },
  };
}
