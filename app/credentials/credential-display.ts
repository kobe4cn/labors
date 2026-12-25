// Credential 的展示共用块（#2827，UAT R4 Q2 2/2）：Worker 自己的
// /worker/credentials 与 Operator 的 /operator/workers/:id 两处都列
// Credential，类型名回落、到期日口径与状态色调必须一致（验收标准：两页
// 一致），抽到这里共用。只 import core 的类型与 i18n 工具，不引用
// core/fakes（替身只给测试用）。
import { type WorkerCredentialState } from "../core/credential";
import type { CredentialType } from "../core/ports";
import { type Lang } from "../i18n";
import { localDayKey } from "../i18n/datetime";

/**
 * Credential 类型的显示名称（#2827 移入，原 worker.credentials.tsx）：
 * names[lang] → names["zh-CN"] → names.en → typeId。不用
 * categoryDisplayName——它先查 `category.name.<id>`，electrician 一类 id
 * 可能命中 Category 预置文案。names 类型上两键必填，空串兜底按缺名称处理。
 */
export function credentialTypeName(
  names: CredentialType["names"] | undefined,
  lang: Lang,
  typeId: string,
): string {
  const nonEmpty = (value: unknown): string | undefined =>
    typeof value === "string" && value !== "" ? value : undefined;
  // names 只有 en 与 zh-CN 两键，按界面语言取对应键。
  const preferred = lang === "en" ? names?.en : names?.["zh-CN"];
  return (
    nonEmpty(preferred) ??
    nonEmpty(names?.["zh-CN"]) ??
    nonEmpty(names?.en) ??
    typeId
  );
}

/**
 * verified 记录的到期日（localDayKey，YYYY-MM-DD）：expiresAt 是「最后
 * 有效日的次日 NZ 00:00」（#497 parseExpiryDate），显示 Operator 填的
 * 那一天要往前退 1 毫秒再取日期，否则晚一天。pending / rejected（缺
 * expiresAt）没有到期日，返回 null。
 */
export function credentialExpiresOn(expiresAt?: Date): string | null {
  return expiresAt === undefined
    ? null
    : localDayKey(new Date(expiresAt.getTime() - 1));
}

/** 状态的展示色调（语义 token）：颜色只是辅助，文字本身已可区分。 */
export const STATE_TONE: Record<WorkerCredentialState, string> = {
  pending: "bg-info-soft text-info",
  valid: "bg-success-soft text-success",
  expiringSoon: "bg-warning-soft text-warning",
  expired: "bg-destructive-soft text-destructive",
  rejected: "bg-destructive-soft text-destructive",
};
