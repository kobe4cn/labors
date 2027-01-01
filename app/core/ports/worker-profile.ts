// Worker 资料与 Worker Credential 类型、WorkerProfileRepository
// （#466 从 ports.ts 拆出）。

import type { EquipmentId } from "../equipment";
import type { SpokenLanguageId } from "../spoken-language";
import type { WorkerTierStats } from "./assignment";

/**
 * Worker Credential 的状态（#494，GLOSSARY「Credential」）：申请提交后
 * pending，Operator 审核后进 verified / rejected。被驳回或过期后可以
 * 重新申请（再写一条新记录），所以状态不回退、记录只追加。
 */
export type WorkerCredentialStatus = "pending" | "verified" | "rejected";

/** 一条 Worker Credential 申请（#494）：执照号与照片 ref 是隐私数据，不进日志。 */
export interface WorkerCredential {
  id: string;
  workerId: string;
  /** credential_types.id；类型存在与否、是否启用由命令层校验，仓库不查。 */
  typeId: string;
  licenceNumber: string;
  /** 证件照片 ref（putPhoto 返回）。 */
  photoRef: string;
  status: WorkerCredentialStatus;
  /** verified 时必有（审核时给出）；pending / rejected 为 undefined。 */
  expiresAt?: Date;
  /** 驳回理由（#2799，Operator 写给 Worker 的原文，隐私数据不进日志）：只有 rejected 有。 */
  rejectReason?: string;
  /** 审核人（users.id）与审核时刻；未审核时为 undefined。 */
  reviewedBy?: string;
  reviewedAt?: Date;
  submittedAt: Date;
}

/**
 * createWorkerCredential 撞上「同一 Worker 同一类型至多一条 pending」
 * （PG 的部分唯一索引挡并发，fake 同步检查）：不带执照号等隐私数据，
 * 命令层转成业务错误码 duplicate-pending 再给调用方。
 */
export class DuplicatePendingCredentialError extends Error {
  constructor() {
    super("createWorkerCredential: worker already has a pending credential of this type");
    this.name = "DuplicatePendingCredentialError";
  }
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
  /**
   * 会说的语言（#2813，UAT 第四轮 Q4），取值在 SPOKEN_LANGUAGE_IDS 白名单
   * 里；空数组与缺键等价。不是身份信息，不用于资格核验。
   */
  spokenLanguages?: SpokenLanguageId[];
  /**
   * 免打扰时段 [quietStart, quietEnd)（#650）："HH:MM" 定长的
   * Pacific/Auckland 本地墙钟（24 小时制），start > end 表示跨午夜。
   * 缺键表示不设免打扰；是否命中由 pushNewJob 判定，表单解析在 #651。
   */
  quietStart?: string;
  /** 免打扰结束（含头不含尾），缺键表示不设；语义同 quietStart。 */
  quietEnd?: string;
  /**
   * 每日新 Job 短信上限：按 Pacific/Auckland 的 localDayKey 计数。
   * 缺键表示不限；0 表示不发。
   */
  dailySmsLimit?: number;
}

/**
 * Worker 的收款银行账户（#1305，ADR 0015）：每个 Worker 至多一条，
 * 按 userId 覆盖保存。完整账号与户名是隐私数据，不进日志、不进错误
 * 信息；普通读取（get / list / save）只给掩码 accountNumberMasked
 * （maskNzBankAccount 的结果），完整账号只经 listWorkerBankAccountsForPayout
 * 读取，类型上就隔开（#1463）：把这个类型的值传给打款在编译期报错。
 */
export interface WorkerBankAccount {
  userId: string;
  accountName: string;
  accountNumberMasked: string;
  updatedAt: Date;
}

/**
 * 一个 Worker 的 Tier 输入（#1611）：判档位要的统计与 Credential，
 * 分别同 workerTierStats 与 listWorkerCredentials 的返回。只给
 * 「全体 Worker 里有没有高 Tier 的人」这类批量判定用（Tier 判定本身
 * 是纯函数 tierOf，与时间相关的 Credential 有效性由调用方算）。
 */
export interface WorkerTierInput {
  userId: string;
  stats: WorkerTierStats;
  credentials: WorkerCredential[];
}

/** saveWorkerBankAccount 的入参（#1461）：账号必须是规范化后的值，仓库写入时加密。 */
export interface WorkerBankAccountInput {
  userId: string;
  accountName: string;
  accountNumber: string;
}

/**
 * 给打款用的 Worker 银行账户（#1461，ADR 0015）：accountNumber 是解密后的
 * 完整账号，只有 listWorkerBankAccountsForPayout 返回这个类型。它是隐私
 * 数据：不进日志、不进错误信息，只交给财务路由和付款文件生成。
 */
export interface WorkerBankAccountForPayout {
  userId: string;
  accountName: string;
  accountNumber: string;
  updatedAt: Date;
}

/** Auto-Grab Rule 的时段模式（#3110，Availability）：用规则自带的每周时段，或用可工作时间判定。 */
export type AutoGrabSlotMode = "custom" | "availability";

/**
 * Worker 的 Auto-Grab Rule（#1905，ADR 0014，GLOSSARY「Auto-Grab Rule」）：
 * 描述哪些开放的 Job 可以由系统代为 Grab。每个 Worker 至多一条，按
 * workerId 覆盖保存；没存过时读出 undefined。本票只做存储：Category
 * 资格、与平台上限的关系等业务校验由后续票的命令层负责，仓库不查，
 * 只靠表上的 CHECK 兜底（见 app/db/schema.ts 的 auto_grab_rules）。
 * 「已暂停」（Reliability 掉到门槛以下时规则自动暂停）不存字段：
 * 由页面按 enabled 加资格判断实时算出（#1113 的 decided 评论）。
 */
export interface AutoGrabRule {
  /** 规则所属 Worker（users.id）。 */
  workerId: string;
  /** 感兴趣的 Category（categories.id）；存在性与资格由命令层校验，仓库不查。 */
  categoryIds: string[];
  /** 地区条件：沿用 Worker 资料的 Service Area，或按最大距离。 */
  areaMode: "serviceArea" | "maxDistance";
  /** areaMode 为 maxDistance 时的最大距离（km）；serviceArea 时缺键。 */
  maxDistanceKm?: number;
  /** 最低 Job 价格（Cents，整数分）：低于它的 Job 不自动抢。 */
  minPriceCents: number;
  /** 每周允许自动抢的星期（0=周日 … 6=周六，Pacific/Auckland 本地）。 */
  days: number[];
  /** 时段起点，"HH:MM" 定长的 Pacific/Auckland 本地墙钟（24 小时制）。 */
  startTime: string;
  /** 时段终点，语义同 startTime；格式校验在后续票的命令层。 */
  endTime: string;
  /** 每天自动抢的上限（不能超过平台上限，由命令层校验）。 */
  dailyCap: number;
  /** 两单自动抢的最小间隔（分钟，不能低于平台最低值，由命令层校验）。 */
  minIntervalMinutes: number;
  /** 启用开关：关闭时规则保留但不参与自动抢单。 */
  enabled: boolean;
  /**
   * 时段模式（#3110）：custom = 用规则自带的每周时段；availability = 用
   * worker_availability 的可工作时间判定（windowFitsAvailability）。可选
   * 输入：仓库读回总是带值（存量行读回 custom）；保存时不传，新建写
   * custom、覆盖保存保留原值——表单 action 整对象覆盖保存不带这个字段，
   * 无条件写会把已切的 availability 冲回 custom。
   */
  slotMode?: AutoGrabSlotMode;
}

/** 每周一条可工作时段（#3110）：day 0=周日 … 6=周六（与 AutoGrabRule.days 同口径）；"HH:MM" 定长 Pacific/Auckland 本地墙钟，start < end。 */
export interface WorkerAvailabilitySlot {
  day: number;
  start: string;
  end: string;
}

/**
 * Worker 的可工作时间（#3110，GLOSSARY「Availability」）：每个 Worker
 * 至多一条，按 workerId 覆盖保存；没存过读出 undefined = 不限制。
 * 仓库只兜底形状：同日时段不重叠、条数上限、过去日期等业务校验在表单
 * 解析（#3111 / #3112）做，判定在 worker-availability.ts 的
 * windowFitsAvailability。
 */
export interface WorkerAvailability {
  /** 可工作时间所属 Worker（users.id）。 */
  workerId: string;
  /** 每周可工作时段；空数组与未设置等价（都不限制）。 */
  weekly: WorkerAvailabilitySlot[];
  /** 不可用日期：Pacific/Auckland 本地日 YYYY-MM-DD（与 localDayKey 同格式）。 */
  unavailableDates: string[];
}

/** Worker 资料的持久化（#466 从 Repository 拆出）。 */
export interface WorkerProfileRepository {
  /**
   * Worker 资料（#378）：每个 Worker 至多一条，按 userId 覆盖保存；
   * 没存过时返回 undefined。本片只做存取，页面与可见性过滤在后续票。
   */
  getWorkerProfile(userId: string): Promise<WorkerProfile | undefined>;
  saveWorkerProfile(profile: WorkerProfile): Promise<WorkerProfile>;
  /**
   * 全部 Worker 资料（#648 新 Job 推送用：逐个跑可见性判定，量级是
   * Worker 数，不另做服务端过滤）。顺序不做保证，调用方别依赖。
   */
  listWorkerProfiles(): Promise<WorkerProfile[]>;
  /**
   * 全部有 Worker 资料的人的 Tier 输入，一次查完（#1611）：每个有资料的
   * 人一条，stats 口径同逐人调 workerTierStats（没有 accepted Assignment
   * 与评分的是零统计），credentials 同 listWorkerCredentials（按插入
   * 顺序，没有的是空数组）。没有 Worker 资料的人不在返回里，他们的
   * Assignment、评分、Credential 也不带。顺序不做保证，调用方别依赖。
   * 查库次数固定、不随 Worker 数增长：发布与加价重开时判「有没有
   * Priority 候选」用它，不逐人查。返回完整记录（含 photoRef、
   * licenceNumber），隐私数据不进日志。
   */
  listWorkerTierInputs(): Promise<WorkerTierInput[]>;
  /**
   * 只查给定 Worker 的 Tier 输入（#3864），语义＝listWorkerTierInputs()
   * 过滤到这些 id：每个有资料的人一条，stats 与 credentials 的口径相同
   *（没有 accepted Assignment 与评分的是零统计，没有 Credential 的是空
   * 数组）。没有 Worker 资料的 id 不返回，重复 id 去重；空数组直接返回
   * []、不查库。查库次数固定、不随入参人数与全平台 Worker 数增长：只
   * 读入参里这些人的 Assignment、评分、Credential，别人的不读。已经知道
   * 要给谁判档时用它（奖金候选页只给候选人显示 Tier），不要整表读。
   * 顺序不做保证，调用方别依赖。返回完整记录（含 photoRef、
   * licenceNumber），隐私数据不进日志。
   */
  listWorkerTierInputsFor(workerIds: readonly string[]): Promise<WorkerTierInput[]>;
  /**
   * Worker 收款银行账户（#1305，ADR 0015）：每个 Worker 至多一条，
   * 没存过时返回 undefined。普通读取只返回掩码（#1463）：完整账号只给
   * listWorkerBankAccountsForPayout，页面直接显示这里的 accountNumberMasked。
   */
  getWorkerBankAccount(userId: string): Promise<WorkerBankAccount | undefined>;
  /**
   * 覆盖保存 Worker 收款银行账户，记录传入的 updatedAt（at）。账号与户名
   * 已由调用方校验（parseNzBankAccount / parseBankAccountName），仓库不查。
   * 写入时加密（以 userId 作 AAD）并写掩码（#1461）：账号不是规范化后的
   * 值时抛错、不写入。返回值同样只带掩码、不带完整账号（#1463）。用户
   * 不存在时抛错，错误信息只带 userId，不带账号、户名，也不挂底层 cause
   * （数据库报错带查询参数）。用户不存在且账号也不规范时，两个实现的
   * 报错不同（#1646）：PG 先加密（见 postgres-repository 的实现），报的
   * 是加密错误；InMemory 先查 users，报的是 user not found。契约只能断言
   * 共有的部分：两者都抛错、不写入，错误里不带账号和户名。
   */
  saveWorkerBankAccount(
    account: WorkerBankAccountInput,
    at: Date,
  ): Promise<WorkerBankAccount>;
  /** 一次查出全部已保存的 Worker 银行账户，只带掩码（#1463）；顺序不做保证，调用方别依赖。 */
  listWorkerBankAccounts(): Promise<WorkerBankAccount[]>;
  /**
   * Worker 的 Auto-Grab Rule（#1905，ADR 0014）：每个 Worker 至多一条，
   * 没存过时返回 undefined。workerId 形状非法时按不存在处理返回
   * undefined（同 getWorkerProfile）。
   */
  getAutoGrabRule(workerId: string): Promise<AutoGrabRule | undefined>;
  /**
   * 覆盖保存 Worker 的 Auto-Grab Rule（#1905）：按 workerId upsert，
   * 同一 Worker 再存是覆盖、不新增行。字段与关系（Category 存在与否、
   * 与平台上限的关系）由调用方校验，仓库不查；userId 形状非法或用户
   * 不存在时抛错（同 saveWorkerBankAccount），错误信息只带 userId。
   */
  saveAutoGrabRule(rule: AutoGrabRule): Promise<void>;
  /**
   * 全部启用的 Auto-Grab Rule（#1953 自动抢单调度规则用）：一次查出
   * enabled = true 的规则，停用的和没存过的不返回。规则量级是 Worker
   * 数，调度每轮一次查询，不逐 Worker 查。顺序不做保证，调用方别依赖。
   */
  listEnabledAutoGrabRules(): Promise<AutoGrabRule[]>;
  /**
   * Worker 的可工作时间（#3110）：每个 Worker 至多一条，没存过时返回
   * undefined = 不限制。workerId 形状非法时按不存在处理返回 undefined
   * （同 getAutoGrabRule）。
   */
  getWorkerAvailability(workerId: string): Promise<WorkerAvailability | undefined>;
  /**
   * 覆盖保存 Worker 的可工作时间（#3110）：按 workerId upsert，同一
   * Worker 再存是覆盖、不新增行。业务校验（时段不重叠、条数上限等）由
   * 调用方做，仓库不查；userId 形状非法或用户不存在时抛错（同
   * saveAutoGrabRule），错误信息只带 userId。
   */
  saveWorkerAvailability(availability: WorkerAvailability): Promise<void>;
  /**
   * 全部已存的可工作时间（#3110）：一次查出所有 Worker 的，供调度等
   * 批量判定用，不逐 Worker 查。顺序不做保证，调用方别依赖。
   */
  listWorkerAvailabilities(): Promise<WorkerAvailability[]>;
  /**
   * 「暂停已通知」标记（#1955）：Reliability 掉到门槛以下、规则自动暂停
   * 并通知 Worker 时写一次，保证同一次下跌只通知一次。只在规则存在且标记
   * 为空时写入并返回 true（并发下也只有一个调用得到 true，ADR 0005 条件
   * 更新）；规则不存在或已通知过返回 false，不写入。标记不是「已暂停」
   * 的事实来源，用标记发通知的是 #1114 的暂停子票。
   */
  markAutoGrabPauseNotified(workerId: string, at: Date): Promise<boolean>;
  /** 清掉「暂停已通知」标记（#1955）：Worker 恢复资格后调用，下次再跌时能再通知。规则不存在时同样直接清空、不报错。 */
  clearAutoGrabPauseNotified(workerId: string): Promise<void>;
  /**
   * 唯一的解密读取入口（#1461，ADR 0015）：一次查出全部 Worker 银行账户，
   * accountNumber 是解密后的完整账号。完整账号有两个读取入口（#1463）：
   * Worker 当前账户走这里，只给财务路由和付款文件生成用；打款批次的账号
   * 快照走 `PayoutRepository.getPayoutBatch`（payout.ts）。页面和
   * 别的调用方用 get / list 的掩码。
   * 一次查询读完，查库次数不随行数增长；完整账号从密文解出（#1669 / #1694
   * 起库里只有密文和掩码，没有明文列：`worker_bank_accounts` 随迁移
   * `0063`、`payout_lines` 随迁移 `0067` 删列）。密钥不对、密文被改动时
   * 抛错：固定文案，不带账号，也不挂 cause。
   * 顺序不做保证，调用方别依赖。
   */
  listWorkerBankAccountsForPayout(): Promise<WorkerBankAccountForPayout[]>;
  /**
   * 新 Job 推送的去重记录（#648）：同一 (jobId, workerId) 只推一次，
   * 用 insert … on conflict do nothing 抢占，抢到返回 true。带
   * dailyLimit 时，该 Worker 在同一 dayKey（Pacific/Auckland 日期，
   * 见 localDayKey）下已有记录数达到上限就直接返回 false、不写入；
   * 偏好上限由调用方决定（pushNewJob 按 Worker 偏好传入），本方法只管
   * 计数。
   */
  claimJobPush(input: {
    jobId: string;
    workerId: string;
    dayKey: string;
    sentAt: Date;
    dailyLimit?: number;
  }): Promise<boolean>;

  /**
   * Worker Credential（#494）：写入一条申请（命令层已把输入校验完）。
   * 同一 Worker 同一类型已有 pending 记录时抛 DuplicatePendingCredentialError。
   */
  createWorkerCredential(credential: WorkerCredential): Promise<WorkerCredential>;
  /**
   * 某个 Worker 的全部记录，按插入顺序（新申请在后）。返回完整记录（含
   * photoRef）：照片只给 Operator 审核（#14 决定 4），Worker 页面的 loader
   * 必须剔掉 photoRef 再下发。
   */
  listWorkerCredentials(workerId: string): Promise<WorkerCredential[]>;
  /**
   * 按证件照片 ref 查一条记录：只给 `/photos/:ref` 的 Operator 分支用
   * （#14 决定 4：证件照片只给 Operator 看），其他调用方不该用。
   * 查不到返回 undefined。ref 与命中记录都是隐私数据，不进日志。
   */
  findWorkerCredentialByPhotoRef(ref: string): Promise<WorkerCredential | undefined>;
  /** 待审核队列：按 submittedAt 升序，同值按插入顺序。 */
  listPendingCredentials(): Promise<WorkerCredential[]>;
  /**
   * 审核：只改 pending 记录（条件更新，并发下只有一次成功）。
   * 通过时必须带 expiresAt（晚于当前时间由命令层校验）；驳回必须带
   * 理由（#2799，理由的校验在命令层完成，仓库照 trim 后的原文落库）。
   */
  reviewCredential(
    id: string,
    review: WorkerCredentialReview,
  ): Promise<
    { ok: true; credential: WorkerCredential } | { ok: false; reason: "not-found" | "not-pending" }
  >;
}

/**
 * reviewCredential 的审核写入（#2799）：通过带到期时间；驳回带理由
 * （已按命令层校验后的 trim 原文传入）。
 */
export type WorkerCredentialReview =
  | { status: "verified"; expiresAt: Date; reviewedBy: string; reviewedAt: Date }
  | { status: "rejected"; reason: string; reviewedBy: string; reviewedAt: Date };
