// 发布页字段错误的即时清除（#2424）：400 回包的错误只来自上一次提交，
// 用户改了字段就该立即不再显示这个字段的错误，不用等下一次提交。路由
// 组件记下「这次 actionData 之后改过的字段」（state），渲染时用这里
// 的纯函数清掉对应键；下一次提交返回新 actionData 时 state 整份重置。
// 纯函数、无副作用、不改入参：单测直接锁行为
//（app/requester/field-error-clearing.test.ts）。
import type { PublishJobRejectedCode } from "../core/marketplace";
import type {
  DeliveryErrorCode,
  PublishErrorField,
  PublishErrorCode,
} from "./publish-form";

/** 取货地址一组的四个字段键（PUBLISH_FIELDS 的子集）：任一列改动清整组。 */
export const PICKUP_ADDRESS_FIELDS = [
  "addressStreet",
  "addressSuburb",
  "addressCity",
  "addressPostcode",
] as const;

/** 送达地址一组的四个字段键（DELIVERY_FIELDS 的子集）：任一列改动清整组。 */
export const DROPOFF_ADDRESS_FIELDS = [
  "dropoffStreet",
  "dropoffSuburb",
  "dropoffCity",
  "dropoffPostcode",
] as const;

/**
 * 400 回包里的字段错误（路由 actionData 的两处来源：表单解析失败的
 * PublishErrorCode / Core 拒绝发布的 PublishJobRejectedCode，值取并集）。
 */
export type PublishFieldErrors = Partial<
  Record<
    PublishErrorField,
    PublishErrorCode | DeliveryErrorCode | PublishJobRejectedCode
  >
>;

const ADDRESS_GROUPS: readonly (readonly PublishErrorField[])[] = [
  PICKUP_ADDRESS_FIELDS,
  DROPOFF_ADDRESS_FIELDS,
];

/**
 * 返回去掉了 changed 各键的新对象；changed 里有键属于地址组时，同组四列
 * 一起去掉——Core 把地址整组各报成一个键、coreFieldToFormField 把它挂到
 * 街道上（#598），不清整组的话改 suburb 也清不掉挂在街道上的错误。不改动
 * 入参。
 */
export function clearFieldErrors(
  errors: PublishFieldErrors,
  changed: readonly PublishErrorField[],
): PublishFieldErrors {
  const cleared = new Set<PublishErrorField>(changed);
  for (const group of ADDRESS_GROUPS) {
    if (group.some((field) => cleared.has(field))) {
      for (const field of group) {
        cleared.add(field);
      }
    }
  }
  const next = { ...errors };
  for (const field of cleared) {
    delete next[field];
  }
  return next;
}
