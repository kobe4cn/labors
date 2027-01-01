// Category 领域类型、错误与 CategoryRepository（#466 从 ports.ts 拆出）。
// Credential 类型（#492）与 Category 同属平台维护的字典数据，放在这里。

import type { Cents } from "../money";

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

/**
 * 全局费率（#2883，GLOSSARY「Payment Fee」，ADR 0033）：全平台一套
 * Service Fee 与支付手续费，各按「比例（bps）+ 固定额（分）」配置，
 * 设成 0 就不收、由平台承担。
 */
export interface FeeRates {
  serviceFee: ServiceFeeRate;
  paymentFee: ServiceFeeRate;
}

/**
 * 一条全局费率排期（#2883，ADR 0033）：从 effectiveFrom 起改用 rates，
 * 读取时解析生效（不加调度任务）。排期表只追加，不提供 update /
 * delete；撤销一条未生效的排期是在同一生效时刻追加一条当前值。
 */
export interface FeeRateSchedule {
  id: string;
  effectiveFrom: Date;
  rates: FeeRates;
  /**
   * 操作人：迁移写入的初始行没有（表示「系统」）。按票面不加外键；
   * Audit Log（ADR 0027）上线后再补写。
   */
  createdBy?: string;
  createdAt: Date;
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
  /** Credential 类型 id，接单所需（#183）：不设时 Worker 无此门槛。 */
  requiredCredential?: string;
  /**
   * No-show 宽限分钟数（#2544）：可选——迁移前的存量行和未带字段的
   * 内存对象没有它，读取一律走 noShowGraceMinutesOf 兜底 30
   * （core/no-show.ts），不直接读字段。
   */
  noShowGraceMinutes?: number;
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
  /**
   * 是否跟随全局费率（#2883，ADR 0033）：带 true 时发单按全局生效费率
   * 取 Service Fee，没有这个键 = 单独设置（按自己的 serviceFeeRate）。
   * 存 categories 表（#2884），迁移把仍是初始费率的预置改成了跟随全局。
   */
  feeFollowsGlobal?: boolean;
  /**
   * 支付手续费覆盖模式（#3042）：`custom` = 按自己的 paymentFeeRate 收；
   * `off` = 不收（平台承担）；没有这个键 = 跟随全局。注意与
   * feeFollowsGlobal 的「没有键 = 单独设置」正好相反。存 categories 表
   * 的 payment_fee_mode 列，列默认值 global（跟随全局），所以该键只在
   * custom / off 时读回。
   */
  paymentFeeMode?: "custom" | "off";
  /**
   * 自定义支付手续费费率（#3042）：只在 paymentFeeMode 为 custom 时有
   * 这个键；其它模式写库时两列费率写 0、读回不放键。
   */
  paymentFeeRate?: ServiceFeeRate;
}

/**
 * createCategory 的结果：id 不存在时插入并读回；id 已存在时不改动
 * 已有行（区别于 saveCategory 的覆盖式 upsert），返回 duplicate-id。
 */
export type CreateCategoryResult =
  | { ok: true; category: Category }
  | { ok: false; reason: "duplicate-id" };

/**
 * Credential 的类型（GLOSSARY：Credential，#492）：预置五类由迁移写入，
 * 供 Operator 维护页、Worker 申请与 Job 所需 Credential 使用。名称不像
 * Category 预置那样走 i18n 字典，直接存 names（#14 的 decided 决定）。
 */
export interface CredentialType {
  id: string;
  /** 两种语言的名称都必填（区别于 Category.names 的可选键）。 */
  names: { en: string; "zh-CN": string };
  /** 是否启用：停用只是置 false，不删行（历史申请仍引用该类型）。 */
  active: boolean;
  sortOrder: number;
}

/**
 * createCredentialType 的结果（同 CreateCategoryResult 的语义）：id 已
 * 存在时不改动已有行（区别于 saveCredentialType 的覆盖式 upsert）。
 */
export type CreateCredentialTypeResult =
  | { ok: true; type: CredentialType }
  | { ok: false; reason: "duplicate-id" };

/**
 * Job 发布时保存的 Category 参数快照（#173 只做存储，写入在 #8 的
 * 后续子票）：之后 Category 参数怎么改，这张 Job 仍按发布时的算。
 */
export interface CategorySnapshot extends CategoryParams {
  categoryId: string;
  /**
   * 发布时按覆盖模式取好的支付手续费费率（#2939 / #3044，GLOSSARY
   * 「Payment Fee」，ADR 0033 §4）：off 显式写 0/0（键存在）、custom 写
   * Category 自己的费率、跟随全局写当时生效的全局值（snapshotOf 用
   * effectivePaymentFeeRateOf 取）。旧 Job 的快照没有这个键，读取按 0
   * 处理、不追溯（ADR 0033 §5）。
   */
  paymentFeeRate?: ServiceFeeRate;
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
 * Category 费率修改记录的字段（#3053，ADR 0033）：只平台服务费与支付
 * 手续费两项会留修改记录；名称等非费率字段不留。
 */
export type CategoryFeeField = "service_fee" | "payment_fee";

/**
 * 费率修改记录里旧值 / 新值的形状（#3053）：mode 三选一，只在 custom
 * 时带 bps / fixed；global / off 不带这两个键（读回比较按 toEqual，
 * 多带键会不等）。与 Category 上 feeFollowsGlobal / paymentFeeMode /
 * 各费率键的归一化映射见 core/category-fee-changes.ts。
 */
export interface CategoryFeeValue {
  mode: "global" | "custom" | "off";
  bps?: number;
  fixed?: Cents;
}

/**
 * category_fee_changes 的一行（#3053）：Category 费率的只追加修改记录，
 * 不是 GLOSSARY 的 Audit Log（ADR 0027 尚未实现；ADR 0033 §3——先以行内
 * 操作人当审计依据，Audit Log 上线后再补写）。operator_id 不加外键
 * （同 fee_rate_schedules.created_by）。
 */
export interface CategoryFeeChange {
  seq: number;
  categoryId: string;
  field: CategoryFeeField;
  oldValue: CategoryFeeValue;
  newValue: CategoryFeeValue;
  operatorId: string;
  at: Date;
}

/** 追加时的输入（#3053）：seq、at 由存储生成。 */
export type CategoryFeeChangeInput = Omit<CategoryFeeChange, "seq" | "at">;

/** Category 的持久化（#466 从 Repository 拆出）。 */
export interface CategoryRepository {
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

  /** 列出全部 Credential 类型（含停用），按 sortOrder 升序、同序按 id 升序。 */
  listCredentialTypes(): Promise<CredentialType[]>;
  getCredentialType(id: string): Promise<CredentialType | undefined>;
  /** 按 id 新增或覆盖一个 Credential 类型（预置行也可覆盖，如停用）。 */
  saveCredentialType(type: CredentialType): Promise<CredentialType>;
  /**
   * 只插入一个 Credential 类型（同 createCategory 的语义）：id 已存在时
   * 不改动已有行，返回 duplicate-id——运营维护页避免 upsert 覆盖预置。
   */
  createCredentialType(type: CredentialType): Promise<CreateCredentialTypeResult>;

  /**
   * 列出全部全局费率排期（#2883，ADR 0033），按 effectiveFrom、createdAt
   * 升序，并列（同刻同毫秒）时按插入顺序（#3124，FEE-012）。每次读库
   * 解析（多实例约束：不在进程里缓存配置）。
   */
  listFeeRateSchedules(): Promise<FeeRateSchedule[]>;
  /**
   * 追加一条全局费率排期（#2883，ADR 0033）：只追加，生成 id 并读回；
   * 没有 update / delete。排期越界（早于 now、晚于 now + 366 天）与
   * 费率范围由调用方先过 core 的排期校验（feeRateScheduleErrors，只报
   * 第一处的入口是 validateFeeRateSchedule；core/fee-rates.ts）。
   */
  appendFeeRateSchedule(
    input: Omit<FeeRateSchedule, "id">,
  ): Promise<FeeRateSchedule>;

  /**
   * 保存 Category 并追加费率修改记录（#3053，ADR 0033）：写 Category 与
   * 插入变更行在同一事务里；changes 为空时等同 saveCategory。changes 由
   * 调用方先用 core/category-fee-changes.ts 的 diffCategoryFees 算出
   * （保存前后的 Category 一起传入），这里不重算、只落行。记录只追加：
   * 没有 update / delete，改写由迁移里的触发器拒绝。
   */
  saveCategoryWithFeeChanges(
    category: Category,
    changes: CategoryFeeChangeInput[],
  ): Promise<Category>;
  /** 列出一个 Category 的费率修改记录，按 seq 升序（追加顺序）。 */
  listCategoryFeeChanges(categoryId: string): Promise<CategoryFeeChange[]>;
}
