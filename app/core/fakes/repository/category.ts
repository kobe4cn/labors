// 内存 Repository 的 Category 与 Credential 类型部分（#466 从 fakes.ts 拆出）。

import { PRESET_CATEGORIES } from "../../category";
import { DEFAULT_NO_SHOW_GRACE_MINUTES } from "../../no-show";
import { PRESET_CREDENTIAL_TYPES } from "../../credential-type";
import { DEFAULT_FEE_RATES } from "../../fee-rates";
import type {
  Category,
  CategoryFeeChange,
  CategoryFeeChangeInput,
  CategoryRepository,
  CreateCategoryResult,
  CreateCredentialTypeResult,
  CredentialType,
  FeeRateSchedule,
} from "../../ports";
import { InMemoryLedgerStore } from "./ledger";

/**
 * No-show 宽限分钟数的写入语义与 PG 侧 categoryValues 对齐（#2544）：
 * 输入带值原样落；不带字段时新建落默认 30、覆盖保存保留已有值（PG 是
 * 不写键——插入走列默认，更新不动该列），让两种后端读回一致。
 */
function withNoShowGrace(
  category: Category,
  existing: Category | undefined,
): Category {
  if (category.noShowGraceMinutes !== undefined) return category;
  return {
    ...category,
    noShowGraceMinutes:
      existing?.noShowGraceMinutes ?? DEFAULT_NO_SHOW_GRACE_MINUTES,
  };
}

/** Category 的嵌套结构（费率、Price Guide、names）也要复制，防止外部改到存储。 */
function copyCategory(category: Category): Category {
  // feeFollowsGlobal 只有 true 才保留键（#2884）：PG 的 categoryValues
  // 把 false / 无键都写成列 false、categoryFromRow 只在列为 true 时放
  // 键，读回没有这个键；整对象展开会把 false 原样存下，与 PG 契约
  // 不一致（「没有这个键 = 单独设置」）。
  // 支付手续费模式（#3042）同理只有 custom / off 才保留键，且只在
  // custom 下放 paymentFeeRate（PG 的 categoryValues 非 custom 写两列
  // 0、categoryFromRow 只在 custom 下放费率键）；custom 不带费率时归一
  // 成 { bps: 0, fixed: 0 }，与 PG 的列默认值读回一致。
  const { feeFollowsGlobal, paymentFeeMode, paymentFeeRate, ...rest } =
    category;
  return {
    ...rest,
    serviceFeeRate: { ...category.serviceFeeRate },
    ...(category.priceGuide === undefined
      ? {}
      : { priceGuide: { ...category.priceGuide } }),
    // names 浅拷贝成新对象：调用方改副本不动存储（ADR 0008）。
    ...(category.names === undefined ? {} : { names: { ...category.names } }),
    ...(feeFollowsGlobal === true ? { feeFollowsGlobal: true } : {}),
    ...(paymentFeeMode === "custom" || paymentFeeMode === "off"
      ? { paymentFeeMode }
      : {}),
    ...(paymentFeeMode === "custom"
      ? { paymentFeeRate: { ...(paymentFeeRate ?? { bps: 0, fixed: 0 }) } }
      : {}),
  };
}

/** CredentialType 的 names 也要复制成新对象，防止外部改到存储。 */
function copyCredentialType(type: CredentialType): CredentialType {
  return { ...type, names: { ...type.names } };
}

/** Category 层（#466）。 */
export class InMemoryCategoryStore extends InMemoryLedgerStore implements CategoryRepository {
  /**
   * 构造时装入预置 Category 的副本：与迁移后的 PostgreSQL 状态一致，
   * 业务测试不用先 seed 就能读预置（reset 也不清，预置是长期数据）。
   */
  protected readonly categories = new Map<string, Category>(
    // 预置行补上宽限分钟默认 30（#2544）：与迁移 0092 回填后的 PG 状态
    // 一致，预置定义本身不带该字段。
    PRESET_CATEGORIES.map((category) => [
      category.id,
      copyCategory(withNoShowGrace(category, undefined)),
    ]),
  );

  async listCategories(): Promise<Category[]> {
    // 按 sortOrder 升序、同序按 id 升序（码点比较，对齐 PG 的
    // ORDER BY sort_order, id）；并发 / 乱序写入也不影响列表顺序。
    return [...this.categories.values()]
      .sort((a, b) => {
        if (a.sortOrder !== b.sortOrder) {
          return a.sortOrder - b.sortOrder;
        }
        if (a.id < b.id) return -1;
        if (a.id > b.id) return 1;
        return 0;
      })
      .map(copyCategory);
  }

  async getCategory(id: string): Promise<Category | undefined> {
    const category = this.categories.get(id);
    return category === undefined ? undefined : copyCategory(category);
  }

  async saveCategory(category: Category): Promise<Category> {
    const stored = copyCategory(
      withNoShowGrace(category, this.categories.get(category.id)),
    );
    this.categories.set(category.id, stored);
    return copyCategory(stored);
  }

  async createCategory(category: Category): Promise<CreateCategoryResult> {
    // 只插入（#363）：id 已存在时不动已有行。
    if (this.categories.has(category.id)) {
      return { ok: false, reason: "duplicate-id" };
    }
    // 只插入：不带字段按新建落默认（对齐 PG 的列默认值）。
    const stored = copyCategory(withNoShowGrace(category, undefined));
    this.categories.set(category.id, stored);
    return { ok: true, category: copyCategory(stored) };
  }

  /**
   * Credential 类型（#492）：与 categories 一样是平台维护的字典数据，
   * 构造时装入预置（迁移后 PG 状态一致），reset 不清。
   */
  protected readonly credentialTypes = new Map<string, CredentialType>(
    PRESET_CREDENTIAL_TYPES.map((type) => [type.id, copyCredentialType(type)]),
  );

  async listCredentialTypes(): Promise<CredentialType[]> {
    // 排序与 listCategories 同一条规则（对齐 PG 的 ORDER BY sort_order, id）。
    return [...this.credentialTypes.values()]
      .sort((a, b) => {
        if (a.sortOrder !== b.sortOrder) {
          return a.sortOrder - b.sortOrder;
        }
        if (a.id < b.id) return -1;
        if (a.id > b.id) return 1;
        return 0;
      })
      .map(copyCredentialType);
  }

  async getCredentialType(id: string): Promise<CredentialType | undefined> {
    const type = this.credentialTypes.get(id);
    return type === undefined ? undefined : copyCredentialType(type);
  }

  async saveCredentialType(type: CredentialType): Promise<CredentialType> {
    const stored = copyCredentialType(type);
    this.credentialTypes.set(type.id, stored);
    return copyCredentialType(stored);
  }

  async createCredentialType(
    type: CredentialType,
  ): Promise<CreateCredentialTypeResult> {
    // 只插入（同 createCategory 的语义）：id 已存在时不动已有行。
    if (this.credentialTypes.has(type.id)) {
      return { ok: false, reason: "duplicate-id" };
    }
    const stored = copyCredentialType(type);
    this.credentialTypes.set(type.id, stored);
    return { ok: true, type: copyCredentialType(stored) };
  }

  /**
   * 全局费率排期（#2883，ADR 0033）：与 open_phase_config 一样是迁移
   * 写入的配置，构造时装入同一份初始行（id `initial`，与 drizzle/0101
   * 一致），reset 不清；appendFeeRateSchedule 只追加。
   */
  private readonly feeRateSchedules: FeeRateSchedule[] = [
    {
      id: "initial",
      effectiveFrom: new Date("1970-01-01T00:00:00.000Z"),
      rates: {
        serviceFee: { ...DEFAULT_FEE_RATES.serviceFee },
        paymentFee: { ...DEFAULT_FEE_RATES.paymentFee },
      },
      createdAt: new Date("1970-01-01T00:00:00.000Z"),
    },
  ];

  async listFeeRateSchedules(): Promise<FeeRateSchedule[]> {
    // 按 effectiveFrom、createdAt 升序（对齐 PG 的 ORDER BY）。
    return this.feeRateSchedules
      .map(copyFeeRateSchedule)
      .sort(
        (a, b) =>
          a.effectiveFrom.getTime() - b.effectiveFrom.getTime() ||
          a.createdAt.getTime() - b.createdAt.getTime(),
      );
  }

  async appendFeeRateSchedule(
    input: Omit<FeeRateSchedule, "id">,
  ): Promise<FeeRateSchedule> {
    // 只追加（ADR 0033）：不覆盖已有行，id 照其他 insert 的生成方式。
    const stored = copyFeeRateSchedule({ id: crypto.randomUUID(), ...input });
    this.feeRateSchedules.push(stored);
    // 返回再复制一份：调用方改返回值不动存储。
    return copyFeeRateSchedule(stored);
  }

  /**
   * Category 费率修改记录（#3053，ADR 0033）：只追加的内存版，seq 自增、
   * at 取当前时刻（PG 侧由列默认 now() 生成）；读写都深拷贝。该记录是
   * 长期历史数据（同 fee_rate_schedules），reset 不清。
   */
  private readonly categoryFeeChanges: CategoryFeeChange[] = [];
  private categoryFeeChangeSeq = 0;

  async saveCategoryWithFeeChanges(
    category: Category,
    changes: CategoryFeeChangeInput[],
  ): Promise<Category> {
    const saved = await this.saveCategory(category);
    // changes 为空时等同 saveCategory：不写行（PG 侧同一分支直接走
    // saveCategory，不进事务）。
    if (changes.length === 0) return saved;
    for (const change of changes) {
      const stored = copyCategoryFeeChange({
        ...change,
        seq: ++this.categoryFeeChangeSeq,
        at: new Date(),
      });
      this.categoryFeeChanges.push(stored);
    }
    return saved;
  }

  async listCategoryFeeChanges(
    categoryId: string,
  ): Promise<CategoryFeeChange[]> {
    // 按 seq 升序（对齐 PG 的 ORDER BY seq），只返回该 Category 的行。
    return this.categoryFeeChanges
      .filter((change) => change.categoryId === categoryId)
      .sort((a, b) => a.seq - b.seq)
      .map(copyCategoryFeeChange);
  }
}

/** FeeRateSchedule 的嵌套 rates 也要复制成新对象，防止外部改到存储。 */
function copyFeeRateSchedule(schedule: FeeRateSchedule): FeeRateSchedule {
  const copy: FeeRateSchedule = {
    id: schedule.id,
    effectiveFrom: schedule.effectiveFrom,
    rates: {
      serviceFee: { ...schedule.rates.serviceFee },
      paymentFee: { ...schedule.rates.paymentFee },
    },
    createdAt: schedule.createdAt,
  };
  if (schedule.createdBy !== undefined) {
    copy.createdBy = schedule.createdBy;
  }
  return copy;
}

/** CategoryFeeChange 的旧值新值也要复制成新对象，防止外部改到存储。 */
function copyCategoryFeeChange(change: CategoryFeeChange): CategoryFeeChange {
  return {
    ...change,
    oldValue: { ...change.oldValue },
    newValue: { ...change.newValue },
  };
}
