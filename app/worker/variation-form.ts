// Worker 提出 Variation 表单（#399）的解析：FormData → Core 命令
// marketplace.proposeVariation 的输入。金额复用发布页的 parsePrice（同一
// 判定、同一上限 MAX_JOB_PRICE_CENTS，app/requester/publish-form.ts）；
// 说明是自由文本，走 parseFreeText（TAB/LF/CR 保留），与 Core 的
// validateVariationInput 同一口径，多行说明不会过了表单再在 Core 抛错。纯函数、无 .server 依赖：路由 action
// 与测试直接调。失败结果只带固定错误码，不拼提交值（文案在字典里）。
import type { Cents } from "../core/money";
import type { LocalizedText } from "../core/ports";
import {
  MAX_VARIATION_NOTE_LENGTH,
  validateVariationInput,
} from "../core/variation";
import { parseFreeText } from "../form-text";
import type { Lang } from "../i18n";
import { detectContentLang } from "../i18n/content-lang";
import { parsePrice } from "../requester/publish-form";

/**
 * 字段错误码固定：金额是 parsePrice 的三个价格码，说明是共用文本判定
 * 的三个码。键名必须用 variationAmount / variationNote——evidence 表单
 * 与本表单同页显示，用 note / photo 会让错误显示到它的字段下（#399
 * Watch out）。
 */
export interface VariationFieldErrors {
  variationAmount?: "invalidPrice" | "priceNotPositive" | "priceTooHigh";
  variationNote?: "required" | "invalidCharacters" | "tooLong";
}

export type VariationFormResult =
  | { ok: true; amount: Cents; note: LocalizedText }
  | { ok: false; fieldErrors: VariationFieldErrors };

/**
 * 解析 intent=proposeVariation 的表单：金额（variationAmount，NZD 十进
 * 制串）与说明（variationNote）。非字符串条目（File、字段缺失的 null）
 * 一律无效：金额 → invalidPrice，说明 → required（与 evidence-form 的
 * 约定一致）。两个字段各自判完一起返回；parsePrice / parseFreeText
 * 都通过后再过一遍 Core 的 validateVariationInput 兜底——两层口径万一
 * 失配（上限或长度只改了一边），宁可 400 不能让 Core 抛错变 500。
 */
export function parseVariationForm(
  form: FormData,
  lang: Lang,
): VariationFormResult {
  const fieldErrors: VariationFieldErrors = {};

  const amountRaw = form.get("variationAmount");
  let amount: Cents | undefined;
  if (typeof amountRaw !== "string") {
    fieldErrors.variationAmount = "invalidPrice";
  } else {
    const parsed = parsePrice(amountRaw);
    if ("error" in parsed) {
      // parsePrice 只报这三个价格码（契约见 publish-form）；万一将来加
      // 新码，回落 invalidPrice（金额不合法），仍是 400。
      fieldErrors.variationAmount =
        parsed.error === "priceNotPositive" || parsed.error === "priceTooHigh"
          ? parsed.error
          : "invalidPrice";
    } else {
      amount = parsed.cents;
    }
  }

  const noteRaw = form.get("variationNote");
  let note: LocalizedText | undefined;
  if (typeof noteRaw !== "string") {
    fieldErrors.variationNote = "required";
  } else {
    const parsed = parseFreeText(noteRaw, MAX_VARIATION_NOTE_LENGTH);
    if ("error" in parsed) {
      fieldErrors.variationNote = parsed.error;
    } else {
      // 原文语言按内容识别（UAT4 X1，#2806），界面语言只兜底。
      note = { text: parsed.text, lang: detectContentLang(parsed.text, lang) };
    }
  }

  if (
    amount !== undefined &&
    note !== undefined &&
    !validateVariationInput(amount, note.text).ok
  ) {
    // 兜底（正常走不到，见函数注释）：按对应字段的无效值处理。
    fieldErrors.variationAmount = "invalidPrice";
  }

  if (amount === undefined || note === undefined || Object.keys(fieldErrors).length > 0) {
    return { ok: false, fieldErrors };
  }
  return { ok: true, amount, note };
}
