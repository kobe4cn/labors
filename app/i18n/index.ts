// 界面文案的字典入口。字典按语言、按页面分文件；后续子票各自新增
// `en/<页面>.ts` / `zh-CN/<页面>.ts`，并只在下方合并处各加一行，避免几张票改同一段。
import enAccount from "./en/account";
import enAuth from "./en/auth";
import enChat from "./en/chat";
import enCategory from "./en/category";
import enCommon from "./en/common";
import enError from "./en/error";
import enLegal from "./en/legal";
import enNotifications from "./en/notifications";
import enOpenPhases from "./en/openPhases";
import enOperator from "./en/operator";
import enOperatorJobDetail from "./en/operator-job-detail";
import enOperatorJobLedger from "./en/operator-job-ledger";
import enOperatorRefundRegistration from "./en/operator-refund-registration";
import enOperatorPayoutBatch from "./en/operator-payout-batch";
import enOperatorReconciliation from "./en/operator-reconciliation";
import enOperatorFeeRates from "./en/operator-fee-rates";
import enOperatorAuditLog from "./en/operator-audit-log";
import enOperatorBonusCandidates from "./en/operator-bonus-candidates";
import enOperatorDisputes from "./en/operator-disputes";
import enOperatorDisputeEvidence from "./en/operator-dispute-evidence";
import enOperatorJobs from "./en/operator-jobs";
import enOperatorWarranty from "./en/operator-warranty";
import enOperatorWorkers from "./en/operator-workers";
import enOrganizationPaymentMethod from "./en/organization-payment-method";
import enOrganizations from "./en/organizations";
import enOrganizationWorkerMarks from "./en/organization-worker-marks";
import enRating from "./en/rating";
import enRequesterWorkers from "./en/requester-workers";
import enRequester from "./en/requester";
import enWorker from "./en/worker";
import enWorkerAvailability from "./en/worker-availability";
import enWorkerAutoGrab from "./en/worker-auto-grab";
import enWorkerCredentials from "./en/worker-credentials";
import enIdentity from "./en/identity";
import enWorkerOpenPhase from "./en/workerOpenPhase";
import enWorkerWarrantyRepair from "./en/worker-warranty-repair";
import enSpokenLanguage from "./en/spoken-language";
import zhCnAccount from "./zh-CN/account";
import zhCnAuth from "./zh-CN/auth";
import zhCnChat from "./zh-CN/chat";
import zhCnCategory from "./zh-CN/category";
import zhCnCommon from "./zh-CN/common";
import zhCnError from "./zh-CN/error";
import zhCnLegal from "./zh-CN/legal";
import zhCnNotifications from "./zh-CN/notifications";
import zhCnOpenPhases from "./zh-CN/openPhases";
import zhCnOperator from "./zh-CN/operator";
import zhCnOperatorJobDetail from "./zh-CN/operator-job-detail";
import zhCnOperatorJobLedger from "./zh-CN/operator-job-ledger";
import zhCnOperatorRefundRegistration from "./zh-CN/operator-refund-registration";
import zhCnOperatorPayoutBatch from "./zh-CN/operator-payout-batch";
import zhCnOperatorReconciliation from "./zh-CN/operator-reconciliation";
import zhCnOperatorFeeRates from "./zh-CN/operator-fee-rates";
import zhCnOperatorAuditLog from "./zh-CN/operator-audit-log";
import zhCnOperatorBonusCandidates from "./zh-CN/operator-bonus-candidates";
import zhCnOperatorDisputes from "./zh-CN/operator-disputes";
import zhCnOperatorDisputeEvidence from "./zh-CN/operator-dispute-evidence";
import zhCnOperatorJobs from "./zh-CN/operator-jobs";
import zhCnOperatorWarranty from "./zh-CN/operator-warranty";
import zhCnOperatorWorkers from "./zh-CN/operator-workers";
import zhCnOrganizationPaymentMethod from "./zh-CN/organization-payment-method";
import zhCnOrganizations from "./zh-CN/organizations";
import zhCnOrganizationWorkerMarks from "./zh-CN/organization-worker-marks";
import zhCnRating from "./zh-CN/rating";
import zhCnRequesterWorkers from "./zh-CN/requester-workers";
import zhCnRequester from "./zh-CN/requester";
import zhCnWorker from "./zh-CN/worker";
import zhCnWorkerAvailability from "./zh-CN/worker-availability";
import zhCnWorkerAutoGrab from "./zh-CN/worker-auto-grab";
import zhCnWorkerCredentials from "./zh-CN/worker-credentials";
import zhCnIdentity from "./zh-CN/identity";
import zhCnWorkerOpenPhase from "./zh-CN/workerOpenPhase";
import zhCnWorkerWarrantyRepair from "./zh-CN/worker-warranty-repair";
import zhCnSpokenLanguage from "./zh-CN/spoken-language";

export const SUPPORTED_LANGS = ["en", "zh-CN"] as const;
export type Lang = (typeof SUPPORTED_LANGS)[number];

const en = {
  ...enCommon,
  ...enAccount,
  ...enAuth,
  ...enChat,
  ...enCategory,
  ...enRequester,
  ...enError,
  ...enNotifications,
  ...enOpenPhases,
  ...enOperator,
  ...enOperatorJobs,
  ...enOperatorWarranty,
  ...enOperatorWorkers,
  ...enRequesterWorkers,
  ...enOperatorDisputes,
  ...enOperatorDisputeEvidence,
  ...enOperatorJobDetail,
  ...enOperatorJobLedger,
  ...enOperatorRefundRegistration,
  ...enOperatorPayoutBatch,
  ...enOperatorReconciliation,
  ...enOperatorFeeRates,
  ...enOperatorAuditLog,
  ...enOperatorBonusCandidates,
  ...enOrganizationPaymentMethod,
  ...enOrganizations,
  ...enOrganizationWorkerMarks,
  ...enRating,
  ...enWorker,
  ...enWorkerAvailability,
  ...enWorkerAutoGrab,
  ...enWorkerCredentials,
  ...enIdentity,
  ...enWorkerOpenPhase,
  ...enWorkerWarrantyRepair,
  ...enSpokenLanguage,
  ...enLegal,
};
const zhCN: Record<keyof typeof en, string> = {
  ...zhCnCommon,
  ...zhCnAccount,
  ...zhCnAuth,
  ...zhCnChat,
  ...zhCnCategory,
  ...zhCnRequester,
  ...zhCnError,
  ...zhCnNotifications,
  ...zhCnOpenPhases,
  ...zhCnOperator,
  ...zhCnOperatorJobs,
  ...zhCnOperatorWarranty,
  ...zhCnOperatorWorkers,
  ...zhCnRequesterWorkers,
  ...zhCnOperatorDisputes,
  ...zhCnOperatorDisputeEvidence,
  ...zhCnOperatorJobDetail,
  ...zhCnOperatorJobLedger,
  ...zhCnOperatorRefundRegistration,
  ...zhCnOperatorPayoutBatch,
  ...zhCnOperatorReconciliation,
  ...zhCnOperatorFeeRates,
  ...zhCnOperatorAuditLog,
  ...zhCnOperatorBonusCandidates,
  ...zhCnOrganizationPaymentMethod,
  ...zhCnOrganizations,
  ...zhCnOrganizationWorkerMarks,
  ...zhCnRating,
  ...zhCnWorker,
  ...zhCnWorkerAvailability,
  ...zhCnWorkerAutoGrab,
  ...zhCnWorkerCredentials,
  ...zhCnIdentity,
  ...zhCnWorkerOpenPhase,
  ...zhCnWorkerWarrantyRepair,
  ...zhCnSpokenLanguage,
  ...zhCnLegal,
};

export const dictionaries: Record<Lang, Record<string, string>> = {
  en,
  "zh-CN": zhCN,
};

export type MessageKey = keyof typeof en;

const USER_NAME_KEYS: Record<string, MessageKey> = {
  "requester-1": "common.user.requester-1",
  "worker-1": "common.user.worker-1",
  "worker-2": "common.user.worker-2",
  "operator-1": "common.user.operator-1",
  "operator-2": "operator.user.operator-2",
};

/** 预置用户的显示文案键；未知 id 回落到 unknown，供组件安全调用。 */
export function userNameKey(id: string): MessageKey {
  return USER_NAME_KEYS[id] ?? "common.user.unknown";
}

/**
 * Category 名称的文案键（`category.name.<id>`）；未知 id 回落到
 * `category.unknown`，供组件安全调用。用 Object.hasOwn 判断存在，
 * 避免 `"constructor"` 一类键命中原型。
 */
export function categoryNameKey(id: string): MessageKey {
  const key = `category.name.${id}`;
  return Object.hasOwn(en, key) ? (key as MessageKey) : "category.unknown";
}

/** names 里一个可用的名称：自有键、字符串、trim 后非空，否则 undefined。 */
function ownName(names: Record<string, string>, lang: string): string | undefined {
  // 只认自有键：`constructor` 一类原型键上的继承值不算库里的名称。
  if (!Object.hasOwn(names, lang)) {
    return undefined;
  }
  const value = names[lang];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/**
 * Category 的显示名称（ADR 0008，取名回退集中在这一个函数）：
 * 1. 预置 id 走 i18n 文案（`category.name.<id>`）；
 * 2. `names` 里当前语言的名称；
 * 3. 其他语言的名称（先按 SUPPORTED_LANGS 固定顺序，再按 names 的其余
 *    自有键——PG jsonb 会重排键，不依赖 Object.keys 顺序）；
 * 4. 最后回退到 key（id），不显示「未知 Category」。
 * 参数用结构类型，不 import core 的 Category。
 */
export function categoryDisplayName(
  lang: Lang,
  category: { id: string; names?: Record<string, string> },
): string {
  const key = categoryNameKey(category.id);
  if (key !== "category.unknown") {
    return t(lang, key);
  }
  const names = category.names;
  if (names === undefined) {
    return category.id;
  }
  const current = ownName(names, lang);
  if (current !== undefined) {
    return current;
  }
  for (const other of SUPPORTED_LANGS) {
    if (other === lang) {
      continue;
    }
    const value = ownName(names, other);
    if (value !== undefined) {
      return value;
    }
  }
  for (const other of Object.keys(names)) {
    // 已试过的当前语言和 SUPPORTED_LANGS 里的键跳过，只看其余语言代码。
    if (other === lang || SUPPORTED_LANGS.includes(other as Lang)) {
      continue;
    }
    const value = ownName(names, other);
    if (value !== undefined) {
      return value;
    }
  }
  return category.id;
}

/** 未知语言值（cookie、表单）回落到默认英文。 */
export function resolveLang(value: unknown): Lang {
  return SUPPORTED_LANGS.find((lang) => lang === value) ?? "en";
}

/**
 * 读已存储的语言（lang cookie、users.lang）时用它，不用 resolveLang：
 * zh-TW 是去掉繁体前的旧值，按 zh-CN 显示（存量行和旧 cookie 仍是这个
 * 值）；其余值交给 resolveLang。POST /lang 用 resolveLang，zh-TW 已不合法。
 */
export function resolveStoredLang(value: unknown): Lang {
  return resolveLang(value === "zh-TW" ? "zh-CN" : value);
}

export function t(lang: Lang, key: MessageKey): string {
  // 运行时兜底（#504）：当前语言字典缺该键、或 lang 不在字典里（脏值，
  // 见 resolveLang / getLang）时回退英文文案，不渲染 undefined、不抛错。
  // 字典本身的完整性仍由 zhCN 的严格类型在编译期保证，这里只是兜底。
  return dictionaries[lang]?.[key] ?? dictionaries.en[key];
}
