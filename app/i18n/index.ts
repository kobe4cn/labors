// 界面文案的字典入口。字典按语言、按页面分文件；后续子票各自新增
// `en/<页面>.ts` / `zh-CN/<页面>.ts`，并只在下方合并处各加一行，避免几张票改同一段。
import enAuth from "./en/auth";
import enCategory from "./en/category";
import enCommon from "./en/common";
import enError from "./en/error";
import enOperator from "./en/operator";
import enRequester from "./en/requester";
import enWorker from "./en/worker";
import zhCnAuth from "./zh-CN/auth";
import zhCnCategory from "./zh-CN/category";
import zhCnCommon from "./zh-CN/common";
import zhCnError from "./zh-CN/error";
import zhCnOperator from "./zh-CN/operator";
import zhCnRequester from "./zh-CN/requester";
import zhCnWorker from "./zh-CN/worker";

export const SUPPORTED_LANGS = ["en", "zh-CN"] as const;
export type Lang = (typeof SUPPORTED_LANGS)[number];

const en = {
  ...enCommon,
  ...enAuth,
  ...enCategory,
  ...enRequester,
  ...enError,
  ...enOperator,
  ...enWorker,
};
const zhCN: Record<keyof typeof en, string> = {
  ...zhCnCommon,
  ...zhCnAuth,
  ...zhCnCategory,
  ...zhCnRequester,
  ...zhCnError,
  ...zhCnOperator,
  ...zhCnWorker,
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

/** 未知语言值（cookie、表单）回落到默认英文。 */
export function resolveLang(value: unknown): Lang {
  return SUPPORTED_LANGS.find((lang) => lang === value) ?? "en";
}

export function t(lang: Lang, key: MessageKey): string {
  return dictionaries[lang][key];
}
