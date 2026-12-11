import type { Lang } from "../i18n";
import type { EquipmentId } from "./equipment";
import type { LedgerEntry, NewLedgerEntry } from "./ledger";
import type { Cents } from "./money";

/**
 * Marketplace Core 的外部接口（ports）。Core 只依赖这些接口，
 * 不依赖具体实现；测试用内存 fake（./fakes.ts），
 * PostgreSQL 适配器由后续票提供（ADR 0005）。
 */

/** 时钟：所有时间判断与记账时间都通过它拿，测试里用 FakeClock 固定。 */
export interface Clock {
  now(): Date;
}

/** 支付网关：真实实现涉及真实资金，红线外另票处理；Core 只面对接口。 */
export interface PaymentGateway {
  charge(requesterId: string, amount: Cents): Promise<{ reference: string }>;
  payout(workerId: string, amount: Cents): Promise<{ reference: string }>;
}

/** 通知渠道（站内信 / 邮件 / 推送的具体实现在外围）。 */
export interface Notifier {
  notify(userId: string, message: string): void;
}

/** 短信渠道：验证码的发送口（#7 的决定：验证码走短信）。 */
export interface SmsSender {
  sendSms(phone: string, message: string): Promise<void>;
}

/** 翻译服务：用户内容保存原文，展示时可按语言翻译。 */
export interface Translator {
  translate(text: string, toLang: string): Promise<string>;
}

/** 照片存储：返回引用（ref），内容不进 Core。 */
export interface PhotoStore {
  put(data: Uint8Array | string, contentType?: string): Promise<string>;
  /**
   * 按 ref 读回内容；未知 ref（含非法格式，如路径穿越）返回 undefined，
   * 不抛错（app/core/photo-store-contract.ts 的契约约定）。
   */
  get(
    ref: string,
  ): Promise<{ data: Uint8Array; contentType?: string } | undefined>;
}

/** 用户产生的内容：保存原文和原文语言，界面始终可查看原文。 */
export interface LocalizedText {
  text: string;
  lang: string;
}

/** Job 要求完成的开始与截止时间（GLOSSARY：Time Window）。 */
export interface TimeWindow {
  start: Date;
  end: Date;
}

/**
 * Job 的状态流转：open（发布后等 Grab）→ grabbed（某 Worker Grab 后）；
 * open → cancelled（Grab 前 Requester 取消，#389；之后的过期规则见 #391）。
 * grabbed 之后 Job 状态不再变，履约推进看 Assignment。
 */
export type JobStatus = "open" | "grabbed" | "cancelled";

/**
 * Assignment 的状态流转（GLOSSARY：Assignment）：
 * grabbed → checkedIn（Check-in）→ evidenceSubmitted（Completion Evidence）
 * ⇄ rejected（Rework：打回后重交再回 evidenceSubmitted）
 * → accepted（Acceptance）；
 * rejected / evidenceSubmitted → disputed（Dispute，等 Operator 裁决，见 #22）。
 */
export type AssignmentStatus =
  | "grabbed"
  | "checkedIn"
  | "evidenceSubmitted"
  | "rejected"
  | "accepted"
  | "disputed";

/**
 * Variation 的状态（GLOSSARY：Variation）：Worker 提出后 pending，
 * Requester 批准 / 拒绝后终态；#402 的免责退出会新增 withdrawn 终态
 * （不在本票）。同一 Assignment 的 variations 里只有最后一条可能
 * 是 pending——有待批准项时不允许再提、也不允许提交完工。
 */
export type VariationStatus = "pending" | "approved" | "rejected";

/**
 * 发布后追加金额的申请（GLOSSARY：Variation）；提出在 #18（本票），
 * 审批在后续票。说明是用户内容，照 CompletionEvidence.note 用
 * LocalizedText 保存原文和原文语言。
 */
export interface Variation {
  amount: Cents;
  status: VariationStatus;
  note: LocalizedText;
  proposedAt: Date;
  /** 批准 / 拒绝的时刻；仍为 pending 时无此键。 */
  respondedAt?: Date;
  /**
   * Worker 被拒后免责退出的时刻（#402 会用到）：本票只存不读。
   * 同样只有退出后才出现。
   */
  withdrawnAt?: Date;
}

/**
 * 浏览器定位（#165）：Check-in 与 Completion Evidence 可选携带的
 * 设备定位，存纬度、经度（4 位小数）、精度（米）与采集时间
 * （#40 人的决定 2-A）。定位是隐私数据：不进日志与报错文案。
 */
export interface GeoFix {
  lat: number;
  lng: number;
  accuracyM: number;
  capturedAt: Date;
}

/** Worker 提交的完工证据（GLOSSARY：Completion Evidence）。 */
export interface CompletionEvidence {
  photoRefs: string[];
  note: LocalizedText;
  submittedAt: Date;
  /** 提交时的浏览器定位（#165）：未提供时无此键。 */
  location?: GeoFix;
}

/**
 * Requester 的一次打回记录（GLOSSARY：Rework）：理由是用户内容，
 * 照 CompletionEvidence.note 用 LocalizedText 保存原文和语言。
 */
export interface Rejection {
  reason: LocalizedText;
  photoRefs: string[];
  rejectedAt: Date;
  /**
   * 打回时那一版 evidence 的照片 ref 快照（#321）：返工重交会整个
   * 覆盖 evidence，历史完工照片靠这里保留引用。旧数据没有这个键，
   * 读路径要容忍 undefined。
   */
  evidencePhotoRefs?: string[];
}

/** Job 被某个 Worker Grab 后形成的履约关系（GLOSSARY：Assignment）。 */
export interface Assignment {
  id: string;
  jobId: string;
  workerId: string;
  requesterId: string;
  status: AssignmentStatus;
  grabbedAt: Date;
  /** Check-in 时刻与 Before Photo 引用。 */
  checkedInAt?: Date;
  beforePhotoRef?: string;
  /**
   * #20：多张 Check-in 照片。旧数据只有 beforePhotoRef（本票不改写），
   * 读取用 beforePhotoRefsOf 合并两列；还没有写入命令时无此键。
   */
  beforePhotoRefs?: string[];
  /** Check-in 时的浏览器定位（#165）：隐私数据，未提供时无此键。 */
  checkInLocation?: GeoFix;
  evidence?: CompletionEvidence;
  /** 本票恒为空数组；已批准项在 Acceptance 时计入 Worker 应付。 */
  variations: Variation[];
  /** 打回记录（GLOSSARY：Rework）；从未打回过时为空数组。 */
  rejections: Rejection[];
  /**
   * 进入 Dispute（GLOSSARY：Dispute）的时刻；未进入过则无。进入路径：
   * 第二次打回（#102）、Worker 发起或打回后 48 小时自动（#103）。
   */
  disputedAt?: Date;
  /** 平台向 Requester 发出验收提醒（Acceptance Reminder）的时刻。 */
  reminderSentAt?: Date;
  acceptedAt?: Date;
}

/**
 * 条件更新 Assignment 的前置条件（transitionAssignment /
 * transitionAssignmentWithEntries）：存储里该 id 的 Assignment 必须
 * status 与 rejections 条数都同调用方读到的快照一致才算「没被并发
 * 推进」。只比 status 不够：Rework 让状态能转一圈回到原值
 * （evidenceSubmitted → rejected → evidenceSubmitted），要把 rejections
 * 条数一起比，条件更新才认得出这种并发覆盖（#102 review：ABA）。
 * Variation（#18）加两个字段：variations 条数挡住「同一快照上两次
 * 提出，第二次把第一笔悄悄覆盖」；最后一条是否 pending 挡住
 * 「读快照时还没有待批准项、落库前别人提了一笔」——否则待批准期间
 * 禁止提交完工的判断会被旧快照绕过。
 */
export interface AssignmentPrecondition {
  status: AssignmentStatus;
  /** 调用方读到的快照里 rejections 的条数。 */
  rejections: number;
  /** 调用方读到的快照里 variations 的条数。 */
  variations: number;
  /** 快照里最后一条 Variation 是否 pending（variations 为空时 false）。 */
  variationPending: boolean;
}

/**
 * 完工证据的类型（#8 的决定，按 Category 定）：配送 / 搬运类交割
 * 前后各拍一张（pickup-delivery），其余服务做 before / after 对比。
 */
export type CategoryEvidenceType = "pickup-delivery" | "before-after";

/**
 * Service Fee 费率（#173）：百分比按基点存（bps，500 = 5%），
 * 外加一笔固定额（分）。没有 Retention 比例（ADR 0004）。
 */
export interface ServiceFeeRate {
  bps: number;
  fixed: Cents;
}

/** Category 的参数（#8、#173）：Job 发布时按它生成快照。 */
export interface CategoryParams {
  callOutFee: Cents;
  minPhotos: number;
  /** Price Guide 建议区间；占位阶段为空（不写键）。 */
  priceGuide?: { min: Cents; max: Cents };
  /** 质保期（天）。 */
  warrantyDays: number;
  serviceFeeRate: ServiceFeeRate;
  evidenceType: CategoryEvidenceType;
}

/**
 * 预置的服务类目（GLOSSARY：Category）。预置类目名称用字典 key
 * （就是 id，如 `plumbing`），中英文案在字典里（#8 的决定）；
 * 运营后台新增的类目名称存 names（ADR 0008 部分修改了 #8）。
 */
export interface Category extends CategoryParams {
  id: string;
  sortOrder: number;
  /** 是否启用：停用的类目不再出现在发布流程里。 */
  active: boolean;
  /**
   * 按语言存的名称，键是语言代码字符串（如 `en`、`zh-CN`）。
   * core 不 import app/i18n，所以不用 Lang 类型；预置类目没有该键。
   */
  names?: Record<string, string>;
}

/**
 * createCategory 的结果：id 不存在时插入并读回；id 已存在时不改动
 * 已有行（区别于 saveCategory 的覆盖式 upsert），返回 duplicate-id。
 */
export type CreateCategoryResult =
  | { ok: true; category: Category }
  | { ok: false; reason: "duplicate-id" };

/**
 * Job 发布时保存的 Category 参数快照（#173 只做存储，写入在 #8 的
 * 后续子票）：之后 Category 参数怎么改，这张 Job 仍按发布时的算。
 */
export interface CategorySnapshot extends CategoryParams {
  categoryId: string;
}

export interface Job {
  id: string;
  requesterId: string;
  title: string;
  description: LocalizedText;
  /** Job 价格（Worker 到手），不含 Service Fee（ADR 0004 价格透明）。 */
  price: Cents;
  timeWindow: TimeWindow;
  status: JobStatus;
  publishedAt: Date;
  /**
   * 地址（#163）：分字段保存，四个字段要么都有、要么都没有。
   * 扁平字段（不是嵌套对象）让 fake 的 copyJob 用展开就能复制。
   * 隐私数据（#40 人的决定）：不进日志和错误信息；查询门面按
   * 查看者裁剪，见 app/core/job-view.ts。
   */
  addressStreet?: string;
  addressSuburb?: string;
  addressCity?: string;
  addressPostcode?: string;
  /** 发布时的 Category 参数快照（#173）：迁移前的旧 Job 没有该键。 */
  category?: CategorySnapshot;
  /**
   * 以 Organization 名义发布时的发布 Member 的用户 id（ADR 0007，
   * #184 只打通存取，写入在 #9 的后续子票）；个人发布的 Job 没有该键。
   */
  publishedBy?: string;
  /**
   * Job 要求的 Equipment（#380，GLOSSARY「Equipment」）：取值在
   * EQUIPMENT_IDS 白名单里，可为空数组（不要求）；旧 Job 没有该键，
   * 视为不要求任何 Equipment。
   */
  requiredEquipment?: EquipmentId[];
}

/** 待持久化的 Job，id 由 Repository 分配。 */
export type NewJob = Omit<Job, "id">;

/**
 * 系统状态：目前只有上次 advanceToNow 的推进时间，
 * 用于幂等（时钟不动时不重跑规则）与检测时钟回拨。
 */
export interface SystemState {
  lastAdvancedAt: Date;
}

/** Operator 触发的一次 Payout（GLOSSARY：Payout）里的单笔转账。 */
export interface PayoutLine {
  workerId: string;
  /** 实付金额：应付减去本次扣回的 Recovery（#333）。 */
  amount: Cents;
  /** 本次扣回的未结 Recovery 扣减额（#333）；历史 Payout 没有该字段。 */
  recovered?: Cents;
  /** 支付网关返回的转账引用。 */
  reference: string;
}

/**
 * Operator 触发的一次 Payout（GLOSSARY：Payout）：把触发时刻之前的
 * Acceptance 应付（PAYABLE 余额）按 Worker 汇总转出。
 */
export interface Payout {
  id: string;
  at: Date;
  operatorId: string;
  lines: PayoutLine[];
}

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

/** Organization 成员的角色（#184，ADR 0007）：创建者是 admin，可以有多个。 */
export type OrganizationMemberRole = "admin" | "member";

/** 以企业身份使用平台的 Requester（GLOSSARY：Organization）。 */
export interface Organization {
  id: string;
  name: string;
  /** 新西兰企业编号：13 位数字，注册时只校验格式，不向外部核验。 */
  nzbn: string;
  /** GST 号：可空，8–9 位数字。 */
  gstNumber?: string;
  createdAt: Date;
}

/** Organization 的成员（GLOSSARY：Member），只能是 requester。 */
export interface OrganizationMember {
  orgId: string;
  userId: string;
  role: OrganizationMemberRole;
}

/**
 * removeOrganizationMember 的结果：删到返回 "removed"；目标不是该
 * Organization 的 Member 返回 "notMember"；目标是该 org 唯一的
 * admin 时拒绝删除、返回 "lastAdmin"（至少留一个管理员，含并发）。
 */
export type OrganizationMemberRemoval = "removed" | "notMember" | "lastAdmin";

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
 * addOrganizationMember 时该用户已是这个 Organization 的 Member
 * （含并发下撞 (org_id, user_id) 唯一约束，#184）。调用方用
 * instanceof 判断。信息里不带手机号（日志只露后 3 位的约定）。
 */
export class OrganizationMemberExistsError extends Error {
  constructor() {
    super("addOrganizationMember: user is already a member");
    this.name = "OrganizationMemberExistsError";
  }
}

/**
 * saveJob 的 job.category.categoryId 在 categories 表里不存在
 * （内存版与 PG 版共用，PG 侧对应外键 jobs_category_id_categories_id_fk，
 * #266）。调用方用 instanceof 判断。
 */
export class CategoryNotFoundError extends Error {
  constructor(readonly categoryId: string) {
    super(`saveJob: category not found: ${categoryId}`);
    this.name = "CategoryNotFoundError";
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

/**
 * 一次验证码挑战（按手机号存一条）：codeHash 只存哈希
 * （app/auth/otp.ts 的 hashCode），expiresAt / attempts /
 * lastSentAt 的规则见 otp-service。
 */
export interface OtpChallenge {
  phone: string;
  codeHash: string;
  expiresAt: Date;
  /** 已比对的次数（猜对、猜错、role_required 都算），到 MAX_ATTEMPTS 次作废。 */
  attempts: number;
  lastSentAt: Date;
}

/**
 * Worker 资料（#378，GLOSSARY「Service Area」）：常驻 suburb + city、
 * 接单半径（km）决定能看到哪些 Job（ADR 0009）；categoryIds / equipment
 * 是可见性过滤的另两个条件。每个 Worker 至多一条，按 userId 覆盖保存。
 * 常驻 suburb 属于位置隐私数据，不写进日志。
 */
export interface WorkerProfile {
  userId: string;
  homeSuburb: string;
  homeCity: string;
  /** 接单半径，正整数（km）。 */
  radiusKm: number;
  /** 感兴趣的 Category（categories.id）；是否存在由设置页校验，仓库不查。 */
  categoryIds: string[];
  /** 拥有的 Equipment，取值在 EQUIPMENT_IDS 白名单里。 */
  equipment: EquipmentId[];
}

/**
 * 持久化仓库。账本只追加：没有 update / delete；
 * Job 状态用 updateJob 普通更新覆盖，Grab 的原子性由 claimJob 保证，
 * Assignment 推进的原子性由 transitionAssignment 的条件更新保证。
 * 方法一律 async：#6 会写 PostgreSQL 适配器。
 */
export interface Repository {
  /** job.category 有值且其 categoryId 不存在时抛 CategoryNotFoundError。 */
  saveJob(job: NewJob): Promise<Job>;
  getJob(id: string): Promise<Job | undefined>;
  listJobs(): Promise<Job[]>;
  /** 列出全部 Category（含停用），按 sortOrder 升序、同序按 id 升序。 */
  listCategories(): Promise<Category[]>;
  getCategory(id: string): Promise<Category | undefined>;
  /** 按 id 新增或覆盖一个 Category（预置行也可覆盖）。 */
  saveCategory(category: Category): Promise<Category>;
  /**
   * 只插入一个 Category（#363）：id 已存在时不改动已有行，返回
   * duplicate-id——运营后台新增页用它，避免 upsert 悄悄覆盖预置类目。
   */
  createCategory(category: Category): Promise<CreateCategoryResult>;
  /** 用传入的 Job 整体覆盖同 id 的记录；Job 不存在时抛错。 */
  updateJob(job: Job): Promise<Job>;
  /**
   * 原子 Grab（ADR 0005）：只有 Job 仍为 open 时才置为 grabbed
   * 并建出 Assignment 返回；否则返回 undefined。
   * #6 的 PostgreSQL 适配器用带条件的 UPDATE 实现同一语义。
   */
  claimJob(
    jobId: string,
    workerId: string,
    at: Date,
  ): Promise<Assignment | undefined>;
  getAssignment(id: string): Promise<Assignment | undefined>;
  /**
   * 条件更新 Assignment（ADR 0005）：只有存储里该 id 的 Assignment 当前
   * 满足 expected（status 与 rejections 条数都一致）时才用 next 整体
   * 覆盖并返回新值；已被并发推进或 id 不存在时返回 undefined。
   * #6 的 PostgreSQL 适配器用带条件的 UPDATE 实现同一语义。
   */
  transitionAssignment(
    next: Assignment,
    expected: AssignmentPrecondition,
  ): Promise<Assignment | undefined>;
  /**
   * 条件更新 Assignment，并在同一事务里追加多笔账本条目（#18：原来
   * 一次只能记一笔，Variation 批准的「补付 + Service Fee」等多笔记账
   * 要原子落库）：只有该 id 的 Assignment 当前满足 expected（同
   * transitionAssignment）时才用 next 整体覆盖并追加 entries，两步
   * 要么都落库、要么都不落库（账本写入失败时状态更新一起回滚，重试
   * 可从原状态重做，不会留下「已验收但没记账」）。已被并发推进或
   * id 不存在时什么都不写、返回 undefined。Acceptance 的
   * 「evidenceSubmitted → accepted + 记 Acceptance 账」必须走它（#99）；
   * PostgreSQL 适配器用一个事务（同一连接）实现。
   */
  transitionAssignmentWithEntries(
    next: Assignment,
    expected: AssignmentPrecondition,
    entries: NewLedgerEntry[],
  ): Promise<Assignment | undefined>;
  /**
   * 条件更新 Job 并在同一事务里追加账本条目（#389）：只有该 id 的 Job
   * 当前 status 为 open 且 price 与 expected 一致时才用 next 整体覆盖
   * 并追加 entries，两步要么都落库、要么都不落库（账本写入失败时状态
   * 更新一起回滚，重试可从原状态重做）。已被并发推进（Grab、取消、
   * 改价）、price 不符或 id 不存在时什么都不写、返回 undefined。
   * price 进条件是为了防改价与取消的并发覆盖（同 Assignment 带
   * rejections 条数的理由）：#11 后续的改价、过期规则都复用它。
   */
  transitionOpenJobWithEntries(
    next: Job,
    expected: { status: "open"; price: Cents },
    entries: NewLedgerEntry[],
  ): Promise<Job | undefined>;
  listAssignments(): Promise<Assignment[]>;
  appendLedgerEntry(entry: NewLedgerEntry): Promise<LedgerEntry>;
  listLedgerEntries(): Promise<LedgerEntry[]>;
  /** 保存一次 Payout，id 由 Repository 分配。 */
  savePayout(payout: Omit<Payout, "id">): Promise<Payout>;
  listPayouts(): Promise<Payout[]>;
  /** 系统状态；从未 advanceToNow 过时为 undefined。 */
  getSystemState(): Promise<SystemState | undefined>;
  saveSystemState(state: SystemState): Promise<void>;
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
  }): Promise<User>;
  getUser(id: string): Promise<User | undefined>;
  getUserByPhone(phone: string): Promise<User | undefined>;
  /**
   * 注册 Organization（#184）：id 由仓库分配；name / nzbn / gstNumber
   * 已由 core 层校验（app/core/organization.ts），仓库不再校验。
   * createdAt 用调用方（经 Clock）给的值。
   */
  createOrganization(org: Omit<Organization, "id">): Promise<Organization>;
  getOrganization(id: string): Promise<Organization | undefined>;
  /**
   * 单事务建组织并把 adminUserId 加为 admin 成员（#247，ADR 0005）：
   * 组织和成员要么都写入、要么都不写，第二步失败不会留下没有管理员
   * 的孤儿组织。注册（register）只走这一条路。
   */
  createOrganizationWithAdmin(
    org: Omit<Organization, "id">,
    adminUserId: string,
  ): Promise<Organization>;
  /**
   * 加入 Member：该用户已是成员（含并发撞 (org_id, user_id) 唯一
   * 约束）时抛 OrganizationMemberExistsError。
   */
  addOrganizationMember(member: OrganizationMember): Promise<OrganizationMember>;
  /**
   * 移除 Member（#184，ADR 0005）：目标是该 org 唯一的 admin 时拒绝
   * 删除、返回 "lastAdmin"（至少留一个管理员，含并发移除两个管理员，
   * 不能先读后写）；目标不是成员返回 "notMember"；删到返回 "removed"。
   */
  removeOrganizationMember(
    orgId: string,
    userId: string,
  ): Promise<OrganizationMemberRemoval>;
  /** 实时查成员关系（ADR 0007：每次以 Organization 名义操作都查库，不缓存）。 */
  getOrganizationMember(
    orgId: string,
    userId: string,
  ): Promise<OrganizationMember | undefined>;
  /** 该 org 的全部成员，按加入顺序。 */
  listOrganizationMembers(orgId: string): Promise<OrganizationMember[]>;
  /** 更新界面语言；用户不存在时抛错。 */
  updateUserLang(id: string, lang: Lang): Promise<void>;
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
   * Worker 资料（#378）：每个 Worker 至多一条，按 userId 覆盖保存；
   * 没存过时返回 undefined。本片只做存取，页面与可见性过滤在后续票。
   */
  getWorkerProfile(userId: string): Promise<WorkerProfile | undefined>;
  saveWorkerProfile(profile: WorkerProfile): Promise<WorkerProfile>;
  /**
   * 按手机号 upsert 一条验证码挑战（同手机号只有最新一条），返回是否写入。
   * 传 minResendIntervalMs 时是原子的有条件 upsert（限频）：已有挑战且
   * 其 lastSentAt 晚于 challenge.lastSentAt - minResendIntervalMs 时
   * 不写入、返回 false；并发写同一手机号至多一个写入。不传时总是覆盖。
   * PostgreSQL 用 INSERT … ON CONFLICT DO UPDATE … WHERE … RETURNING。
   */
  saveOtpChallenge(
    challenge: OtpChallenge,
    minResendIntervalMs?: number,
  ): Promise<boolean>;
  getOtpChallenge(phone: string): Promise<OtpChallenge | undefined>;
  /**
   * 删除该手机号的挑战：验证成功或作废后调用；不存在时静默。
   * 传 codeHash 时只删哈希相符的那条，免得误删并发重发的新码。
   */
  deleteOtpChallenge(phone: string, codeHash?: string): Promise<void>;
  /**
   * 原子消费该手机号的验证码挑战（#115）：单条带条件的
   * DELETE … RETURNING（ADR 0005），条件只有 phone + codeHash
   * （不带 attempts：recordOtpAttempt 已占过次数）。恰好删到一条
   * （挑战仍在且哈希相符）返回 true；挑战已不存在、已被别的请求
   * 消费或被重发覆盖（哈希不符）返回 false。两个并发请求消费
   * 同一个验证码时至多一个 true——验证成功与否以这次删到了没有为准。
   */
  consumeOtpChallenge(phone: string, codeHash: string): Promise<boolean>;
  /**
   * 原子地占用一次尝试机会（比对哈希之前调用，猜对猜错都算）：只有该
   * 手机号的挑战仍在、codeHash 相符且 attempts < maxAttempts 时
   * attempts + 1 并返回新值；否则（挑战已删、已被重发覆盖、次数已满）
   * 返回 undefined，不改存储，也不会把挑战写回（不是 upsert）。
   * PostgreSQL 用带条件的 UPDATE … RETURNING。
   */
  recordOtpAttempt(
    phone: string,
    codeHash: string,
    maxAttempts: number,
  ): Promise<number | undefined>;
  /**
   * 互斥段：同一 key 的调用串行执行（上一次结束——无论成败——后
   * 才开始下一次），跨进程有效（PostgreSQL 用 advisory lock）；
   * 不同 key 互不阻塞。不要在 fn 内再调另一个 key 的 exclusive，
   * 避免两把锁交叉等待。
   */
  exclusive<T>(
    key: "payout" | "advance",
    fn: () => Promise<T>,
  ): Promise<T>;
}
