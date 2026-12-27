import type { Cents } from "./money";
import { assertCents } from "./money";
import type { Category, CategorySnapshot, FeeRates, ServiceFeeRate } from "./ports";
import { DEFAULT_FEE_RATES } from "./fee-rates";
import { DEFAULT_MIN_PHOTOS } from "./photo-limits";

/**
 * Category 预置与费率（#173）：15 个预置类目的参数占位（#8 的决定），
 * 迁移把它们写进 categories 表（生产环境 seed() 抛错，预置只能放迁移）。
 * 纯 TS，不 import 数据库（ADR 0005）；名称用字典 key，
 * 中英文案在 i18n 字典的另一张子票里做。没有 Retention 比例（ADR 0004）。
 */

/** 初始 Service Fee 费率：5% + $0.30。 */
export const DEFAULT_SERVICE_FEE_RATE: ServiceFeeRate = { bps: 500, fixed: 30 };

/**
 * 按费率算 Service Fee：价格的百分比部分四舍五入到分，再加固定额。
 * 价格先过 assertCents，拒绝负数与小数（脏金额不进计算）；
 * 费率 bps 必须是非负整数——负 bps 会把手续费算到低于固定额（#197 验收实测）；
 * 中间乘积 price × bps 超出安全整数时同样抛错（price 接近 MAX_SAFE_INTEGER
 * 时乘以 500 会丢精度，照常算会静默算错金额）；最后加上固定额的和
 * 也要过 assertCents，fixed 接近 MAX_SAFE_INTEGER 时同样会溢出丢精度。
 */
export function serviceFeeFor(price: Cents, rate: ServiceFeeRate): Cents {
  if (!Number.isInteger(rate.bps) || rate.bps < 0) {
    throw new Error(`rate bps must be a non-negative integer, got ${rate.bps}`);
  }
  const safePrice = assertCents(price);
  const product = safePrice * rate.bps;
  if (!Number.isSafeInteger(product)) {
    throw new Error(
      `price * bps must be a safe integer, got ${safePrice} * ${rate.bps}`,
    );
  }
  return assertCents(Math.round(product / 10_000) + assertCents(rate.fixed));
}

/**
 * 发单时刻生效的 Service Fee 费率（#2940，GLOSSARY Service Fee，ADR 0033）：
 * Category 带着「跟随全局」标记时按当时生效的全局 Service Fee 取，单独
 * 设置的按自己的 serviceFeeRate 取。返回副本，改结果不动 Category 与
 * 排期。rates 缺省用初始全局费率。
 */
export function effectiveServiceFeeRateOf(
  category: Category,
  rates: FeeRates = DEFAULT_FEE_RATES,
): ServiceFeeRate {
  return category.feeFollowsGlobal === true
    ? { ...rates.serviceFee }
    : { ...category.serviceFeeRate };
}

/**
 * 发单时刻生效的支付手续费费率（#3044，GLOSSARY Payment Fee，ADR 0033 §4）：
 * 按 Category 的支付手续费覆盖模式（#3042）取值——off 不收（0/0，平台
 * 承担），custom 按 Category 自己的 paymentFeeRate（custom 没带费率时
 * 回落 0/0，与 PG 列默认值读回口径一致），没有这个键（跟随全局）按当时
 * 生效的全局费率。注意与 effectiveServiceFeeRateOf 的「没有键 = 单独
 * 设置」方向相反。两种模式互不影响：feeFollowsGlobal 只管 Service Fee。
 * 返回副本，改结果不动 Category 与 rates。rates 缺省用初始全局费率。
 */
export function effectivePaymentFeeRateOf(
  category: Category,
  rates: FeeRates = DEFAULT_FEE_RATES,
): ServiceFeeRate {
  if (category.paymentFeeMode === "off") {
    return { bps: 0, fixed: 0 };
  }
  if (category.paymentFeeMode === "custom") {
    return { ...(category.paymentFeeRate ?? { bps: 0, fixed: 0 }) };
  }
  return { ...rates.paymentFee };
}

/**
 * Category 的参数快照（#173 只做存储）：去掉 id / sortOrder / active，带上 categoryId。
 * rates 是发布时刻生效的全局费率（#2939 / #2940）：Service Fee 按
 * effectiveServiceFeeRateOf 取（跟随全局用全局生效值，单独设置用
 * Category 自己的），支付手续费按 effectivePaymentFeeRateOf 取（#3044，
 * off 显式写 0/0、custom 用 Category 自己的、跟随全局用全局生效值），
 * 当时取到的值写进快照，之后改配置不影响已发布的 Job。rates 缺省用
 * 初始全局费率。
 */
export function snapshotOf(
  category: Category,
  rates: FeeRates = DEFAULT_FEE_RATES,
): CategorySnapshot {
  const snapshot: CategorySnapshot = {
    categoryId: category.id,
    callOutFee: category.callOutFee,
    minPhotos: category.minPhotos,
    warrantyDays: category.warrantyDays,
    serviceFeeRate: effectiveServiceFeeRateOf(category, rates),
    evidenceType: category.evidenceType,
    paymentFeeRate: effectivePaymentFeeRateOf(category, rates),
  };
  if (category.priceGuide !== undefined) {
    snapshot.priceGuide = { ...category.priceGuide };
  }
  // 接单所需 Credential（#183 / #717）：只在 Category 设了时写键，
  // 没设的快照不带（与 priceGuide 同款写法）。
  if (category.requiredCredential !== undefined) {
    snapshot.requiredCredential = category.requiredCredential;
  }
  return snapshot;
}

function preset(
  id: string,
  sortOrder: number,
  params: {
    callOutFee: Cents;
    warrantyDays: number;
    evidenceType: Category["evidenceType"];
    requiredCredential?: string;
  },
): Category {
  return {
    id,
    sortOrder,
    callOutFee: params.callOutFee,
    minPhotos: DEFAULT_MIN_PHOTOS,
    warrantyDays: params.warrantyDays,
    serviceFeeRate: { ...DEFAULT_SERVICE_FEE_RATE },
    evidenceType: params.evidenceType,
    active: true,
    // 预置都是默认费率（500/30），迁移 0102 后全部「跟随全局」（#2884，
    // 2026-12-25 用户拍板）：与迁移后的库态一致，listCategories 的期望值
    // 自动带该键。
    feeFollowsGlobal: true,
    // 只在设了时写键：其余预置没有 requiredCredential 键。
    ...(params.requiredCredential === undefined
      ? {}
      : { requiredCredential: params.requiredCredential }),
  };
}

/**
 * 15 个预置 Category（#8 的决定，占位数值）：质保期送货 / 垃圾清运 0、
 * 搬运与清洗、园艺 7、维修组装油漆开锁 30、水电燃气 90 天；
 * delivery / moving 交割前后各一张，其余 before / after；
 * Call-out Fee 持牌类（plumbing / electrical / gasfitting）$80、其余 $40；
 * 最少照片 2 张；Price Guide 区间占位为空。中文名称（示意）：
 * 送货、搬运、垃圾清运、房屋清洁、退租清洁、地毯清洗、外墙清洗、
 * 园艺、一般维修、组装安装、油漆、开锁、水暖、电工、燃气工。
 * 接单所需 Credential（#717）：开锁要 Police Vetting，水、电、燃气
 * 各要对应持牌类型，其余预置不设。
 */
export const PRESET_CATEGORIES: readonly Category[] = [
  preset("delivery", 1, { callOutFee: 4_000, warrantyDays: 0, evidenceType: "pickup-delivery" }),
  preset("moving", 2, { callOutFee: 4_000, warrantyDays: 7, evidenceType: "pickup-delivery" }),
  preset("rubbish-removal", 3, { callOutFee: 4_000, warrantyDays: 0, evidenceType: "before-after" }),
  preset("house-cleaning", 4, { callOutFee: 4_000, warrantyDays: 7, evidenceType: "before-after" }),
  preset("end-of-tenancy-cleaning", 5, { callOutFee: 4_000, warrantyDays: 7, evidenceType: "before-after" }),
  preset("carpet-cleaning", 6, { callOutFee: 4_000, warrantyDays: 7, evidenceType: "before-after" }),
  preset("exterior-washing", 7, { callOutFee: 4_000, warrantyDays: 7, evidenceType: "before-after" }),
  preset("gardening", 8, { callOutFee: 4_000, warrantyDays: 7, evidenceType: "before-after" }),
  preset("general-repair", 9, { callOutFee: 4_000, warrantyDays: 30, evidenceType: "before-after" }),
  preset("assembly-install", 10, { callOutFee: 4_000, warrantyDays: 30, evidenceType: "before-after" }),
  preset("painting", 11, { callOutFee: 4_000, warrantyDays: 30, evidenceType: "before-after" }),
  preset("locksmith", 12, { callOutFee: 4_000, warrantyDays: 30, evidenceType: "before-after", requiredCredential: "police-vetting" }),
  preset("plumbing", 13, { callOutFee: 8_000, warrantyDays: 90, evidenceType: "before-after", requiredCredential: "plumber" }),
  preset("electrical", 14, { callOutFee: 8_000, warrantyDays: 90, evidenceType: "before-after", requiredCredential: "electrician" }),
  preset("gasfitting", 15, { callOutFee: 8_000, warrantyDays: 90, evidenceType: "before-after", requiredCredential: "gasfitter" }),
];
