// 界面文案的字典入口。字典按语言、按页面分文件；后续子票各自新增
// `en/<页面>.ts` / `zh-CN/<页面>.ts` / `zh-TW/<页面>.ts`，并只在下方合并处各加一行，避免几张票改同一段。
import enAuth from "./en/auth";
import enChat from "./en/chat";
import enCategory from "./en/category";
import enCommon from "./en/common";
import enError from "./en/error";
import enNotifications from "./en/notifications";
import enOperator from "./en/operator";
import enRating from "./en/rating";
import enRequester from "./en/requester";
import enWorker from "./en/worker";
import enWorkerCredentials from "./en/worker-credentials";
import zhCnAuth from "./zh-CN/auth";
import zhCnChat from "./zh-CN/chat";
import zhCnCategory from "./zh-CN/category";
import zhCnCommon from "./zh-CN/common";
import zhCnError from "./zh-CN/error";
import zhCnNotifications from "./zh-CN/notifications";
import zhCnOperator from "./zh-CN/operator";
import zhCnRating from "./zh-CN/rating";
import zhCnRequester from "./zh-CN/requester";
import zhCnWorker from "./zh-CN/worker";
import zhCnWorkerCredentials from "./zh-CN/worker-credentials";
import zhTwAuth from "./zh-TW/auth";
import zhTwChat from "./zh-TW/chat";
import zhTwCategory from "./zh-TW/category";
import zhTwCommon from "./zh-TW/common";
import zhTwError from "./zh-TW/error";
import zhTwNotifications from "./zh-TW/notifications";
import zhTwOperator from "./zh-TW/operator";
import zhTwRating from "./zh-TW/rating";
import zhTwRequester from "./zh-TW/requester";
import zhTwWorker from "./zh-TW/worker";
import zhTwWorkerCredentials from "./zh-TW/worker-credentials";

export const SUPPORTED_LANGS = ["en", "zh-CN", "zh-TW"] as const;
export type Lang = (typeof SUPPORTED_LANGS)[number];

const en = {
  ...enCommon,
  ...enAuth,
  ...enChat,
  ...enCategory,
  ...enRequester,
  ...enError,
  ...enNotifications,
  ...enOperator,
  ...enRating,
  ...enWorker,
  ...enWorkerCredentials,
};
const zhCN: Record<keyof typeof en, string> = {
  ...zhCnCommon,
  ...zhCnAuth,
  ...zhCnChat,
  ...zhCnCategory,
  ...zhCnRequester,
  ...zhCnError,
  ...zhCnNotifications,
  ...zhCnOperator,
  ...zhCnRating,
  ...zhCnWorker,
  ...zhCnWorkerCredentials,
};
const zhTW: Record<keyof typeof en, string> = {
  ...zhTwCommon,
  ...zhTwAuth,
  ...zhTwChat,
  ...zhTwCategory,
  ...zhTwRequester,
  ...zhTwError,
  ...zhTwNotifications,
  ...zhTwOperator,
  ...zhTwRating,
  ...zhTwWorker,
  ...zhTwWorkerCredentials,
};

export const dictionaries: Record<Lang, Record<string, string>> = {
  en,
  "zh-CN": zhCN,
  "zh-TW": zhTW,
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
 * zh-TW 是 #584 去掉繁体前的旧值，按 zh-CN 显示（2/2 删掉 zh-TW 前存量
 * 行和旧 cookie 仍是这个值）；其余值交给 resolveLang。POST /lang 的
 * 校验仍用 resolveLang——zh-TW 在下一张票之前仍是可提交的合法语言。
 */
export function resolveStoredLang(value: unknown): Lang {
  return resolveLang(value === "zh-TW" ? "zh-CN" : value);
}

export function t(lang: Lang, key: MessageKey): string {
  // 运行时兜底（#504）：当前语言字典缺该键、或 lang 不在字典里（脏值，
  // 见 resolveLang / getLang）时回退英文文案，不渲染 undefined、不抛错。
  // 字典本身的完整性仍由 zhCN / zhTW 的严格类型在编译期保证，这里只是兜底。
  return dictionaries[lang]?.[key] ?? dictionaries.en[key];
}
