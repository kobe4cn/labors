// Category 费率修改记录的差异计算（#3053，ADR 0033）。
//
// 运营保存 Category 前，把保存前后的两个 Category 传进来，得到要追加到
// category_fee_changes 的行输入（写库走 Repository 的
// saveCategoryWithFeeChanges，与保存同一事务；入口在 2/2 票）。
//
// 比的是 Category 上的费率配置本身，不是全局生效值：费率跟随全局时
// 平台服务费的数值不生效，它的变化不算变更（代拍板见 issue #3053 评论）。

import type {
  Category,
  CategoryFeeChangeInput,
  CategoryFeeValue,
} from "./ports";

/**
 * 平台服务费归一化：feeFollowsGlobal 带 true → global（费率数值残留也
 * 丢掉，global 不带 bps / fixed）；false 或没有键 → custom，按自己的
 * serviceFeeRate（类型上必填）。
 */
function normalizeServiceFee(category: Category): CategoryFeeValue {
  if (category.feeFollowsGlobal === true) return { mode: "global" };
  return {
    mode: "custom",
    bps: category.serviceFeeRate.bps,
    fixed: category.serviceFeeRate.fixed,
  };
}

/**
 * 支付手续费归一化：paymentFeeMode 没有键 → global（与 feeFollowsGlobal
 * 的「没有键 = 单独设置」正好相反）；off → off；custom → custom，费率
 * 没带时按 { bps: 0, fixed: 0 }（与存储一致：PG 的 categoryValues 在
 * custom 下缺费率把两列写成 0，fake 归一成同一形状）。
 */
function normalizePaymentFee(category: Category): CategoryFeeValue {
  switch (category.paymentFeeMode) {
    case "off":
      return { mode: "off" };
    case "custom":
      return {
        mode: "custom",
        bps: category.paymentFeeRate?.bps ?? 0,
        fixed: category.paymentFeeRate?.fixed ?? 0,
      };
    default:
      return { mode: "global" };
  }
}

/** 归一化后的值相等：mode 相同，custom 下 bps / fixed 也相同。 */
function feeValueEquals(a: CategoryFeeValue, b: CategoryFeeValue): boolean {
  if (a.mode !== b.mode) return false;
  if (a.bps !== b.bps) return false;
  return a.fixed === b.fixed;
}

/**
 * 计算保存前后 Category 的费率差异：归一化后不等的项各出一行，
 * service_fee 在前、payment_fee 在后。名称、排序、停用状态等非费率
 * 字段不在这里管（Category 保存本身不受影响）。
 */
export function diffCategoryFees(
  before: Category,
  after: Category,
  operatorId: string,
): CategoryFeeChangeInput[] {
  const changes: CategoryFeeChangeInput[] = [];
  const pairs: Array<{
    field: "service_fee" | "payment_fee";
    oldValue: CategoryFeeValue;
    newValue: CategoryFeeValue;
  }> = [
    {
      field: "service_fee",
      oldValue: normalizeServiceFee(before),
      newValue: normalizeServiceFee(after),
    },
    {
      field: "payment_fee",
      oldValue: normalizePaymentFee(before),
      newValue: normalizePaymentFee(after),
    },
  ];
  for (const { field, oldValue, newValue } of pairs) {
    if (!feeValueEquals(oldValue, newValue)) {
      changes.push({ categoryId: after.id, field, oldValue, newValue, operatorId });
    }
  }
  return changes;
}
