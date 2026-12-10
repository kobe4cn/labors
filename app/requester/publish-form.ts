// 发布表单的完整解析（#168 最小解析，#170 逐类拦下不可信输入，#228 抽出
// 价格纯函数给发布页客户端共用，#288 追拦不可见 / 非法字符，#289 只剩
// 不可见字符的标题 / 描述按 required，#305 加 categoryId）：字段是字符串、
// 非空（标题 / 描述按剥掉不可见字符后的值判定）、长度在上限内、无控制
// 字符与不可见 / 非法字符、价格能解析且大于 0、日期时间能按新西兰本地
// 墙钟换算成 UTC；categoryId 只判非空，格式与可用性交给 Core（#305）。
// Core 的拒绝（开始时间在过去、领先超 60 天、开始晚于结束、Category
// 不可用）由路由映射到字段（#225、#305）。纯函数，路由 action 与测试
// 都直接调。
import { MAX_JOB_PRICE_CENTS, type Cents } from "../core/money";
import { parseNzdToCents } from "../i18n/money";
import { nzLocalToUtc } from "../i18n/nz-time";

export type PublishField =
  | "title"
  | "description"
  | "price"
  | "date"
  | "start"
  | "end"
  | "categoryId";

/**
 * 可扩展的错误码：#168 的最小解析与打回补充（控制字符、价格上限），
 * #170 补长度上限与价格 0，#288 把不可见 / 非法字符也归进
 * invalidCharacters。
 */
export type PublishErrorCode =
  | "required"
  | "invalidPrice"
  | "priceNotPositive"
  | "priceTooHigh"
  | "invalidCharacters"
  | "tooLong"
  | "invalidDate"
  | "invalidTime";

export type PublishFormResult =
  | {
      ok: true;
      input: {
        title: string;
        description: string;
        price: Cents;
        /** 未 trim 的原值：格式与可用性交给 Core 判断，篡改值原样传过去拒绝。 */
        categoryId: string;
        timeWindow: { start: Date; end: Date };
      };
    }
  | {
      ok: false;
      errors: Partial<Record<PublishField, PublishErrorCode>>;
      /** 用户原样输入，失败时回填表单（非字符串值记成空串）。 */
      values: Record<PublishField, string>;
    };

const DATE_FORMAT = /^\d{4}-\d{2}-\d{2}$/;

/** C0 控制字符（U+0000–U+001F）与 DEL（U+007F）：标题一律拒绝。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
/** 描述是自由文本：TAB/LF/CR（缩进与换行）保留，其余控制字符拒绝。 */
const CONTROL_CHARS_KEEP_TAB_NEWLINE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
/**
 * 不可见或非法字符（#288）：C1 控制字符、双向覆盖 / isolate、零宽字符、
 * U+FEFF 与 U+FFFD（非法 UTF-8 字节经表单解码后的落点）。零宽字符逐个
 * 列出，不写成区间——U+200C / U+200D（ZWNJ / ZWJ）夹在文本中间放行
 *（#227 的决定：emoji ZWJ 序列合法）。判定在 trim 后的值上：开头的
 * U+FEFF 被 JS trim 当空白去掉，不在这里拦。单独的代理字符另用
 * isWellFormed 挡（走 HTTP 表单时已变成 U+FFFD，直调时靠它兜住）。
 */
const INVISIBLE_OR_INVALID =
  /[\u0080-\u009f\u202a-\u202e\u2066-\u2069\u200b\u2060\ufeff\ufffd]/;

/**
 * 判空专用（#289）的不可见字符剥离集：C1、双向覆盖 / isolate / 标记
 *（含 LRM / RLM / ALM）、零宽（U+200B–U+200D）与 U+FEFF。与上面
 * INVISIBLE_OR_INVALID 差两处：多含 U+200C / U+200D / LRM / RLM / ALM
 *——它们夹在文本中间放行（#227 决定），但只剩它们时同样显示成空标题，
 * 按 required 处理；不含 U+FFFD（非法 UTF-8 的替换字符，继续报
 * invalidCharacters）。带 g 标志整体剥掉，只用 .replace()、不做 .test()
 *（g 标志的 lastIndex 会串状态），所以与 INVISIBLE_OR_INVALID 分开成
 * 两个正则。
 */
const INVISIBLE_FOR_EMPTY =
  /[\u0080-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\u200b-\u200d\u2060\ufeff]/g;

// 长度按 JS 字符串长度（UTF-16 码元）计：emoji 等增补平面字符算 2。
// 前端加 maxLength 只是体验提示，边界在服务端这里。
export const MAX_TITLE_LENGTH = 120;
export const MAX_DESCRIPTION_LENGTH = 2000;
/** 价格原值（未 trim）的长度上限：金额正则只看形状，超长串（"0"×30+"1"）只能靠长度拦。 */
export const MAX_PRICE_INPUT_LENGTH = 20;

/** 日历上存在的日期（2027-02-30 这类进位日期不算）：与时区无关。 */
function isRealDate(date: string): boolean {
  const [year, month, day] = date.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

/**
 * 取全部字段的回填值：字符串原样返回，File / null 记成空串（统一按
 * required 处理）。parsePublishForm 与路由的 Core 拒绝回填共用这一份
 * 取值逻辑（PR #262 评审后续项），不要再各抄一套。
 */
export function readPublishFormValues(
  form: FormData,
): Record<PublishField, string> {
  const values: Record<PublishField, string> = {
    title: "",
    description: "",
    price: "",
    date: "",
    start: "",
    end: "",
    categoryId: "",
  };
  for (const name of Object.keys(values) as PublishField[]) {
    const raw = form.get(name);
    if (typeof raw === "string") {
      values[name] = raw;
    }
  }
  return values;
}

/**
 * 价格字段的完整判定（从 parsePublishForm 原样抽出，#228）：长度与控制
 * 字符检查用未 trim 的原值（一长串空白或首尾控制字符 "\t150" 不能因
 * trim 绕过，#170），之后再 trim 并换成整数 cents。发布页的客户端提示
 * 与服务端共用它，提交前后提示的错误码一致；本模块没有 `.server` 依赖，
 * 客户端可以直接导入。
 */
export function parsePrice(
  raw: string,
): { cents: Cents } | { error: PublishErrorCode } {
  if (raw.length > MAX_PRICE_INPUT_LENGTH || CONTROL_CHARS.test(raw)) {
    return { error: "invalidPrice" };
  }
  const cents = parseNzdToCents(raw.trim());
  if (cents === null) {
    return { error: "invalidPrice" };
  }
  if (cents === 0) {
    // 价格 0 只在表单层拦（Core 的 assertCents 允许 0，见 #170 决定）。
    return { error: "priceNotPositive" };
  }
  if (cents > MAX_JOB_PRICE_CENTS) {
    // 单张 Job 价格上限（#168 打回 1）：超限在解析层拒绝成字段错误，
    // Core 的 publishJob 用同一常量再挡一道（非表单调用方）。
    return { error: "priceTooHigh" };
  }
  return { cents };
}

export function parsePublishForm(form: FormData): PublishFormResult {
  const values = readPublishFormValues(form);
  const errors: Partial<Record<PublishField, PublishErrorCode>> = {};

  for (const name of Object.keys(values) as PublishField[]) {
    // #289：标题、描述先剥掉不可见字符再 trim 判空——只剩零宽 / C1 /
    // bidi 一类不可见字符时按 required 处理，不再出现「列表里显示成空
    // 标题」的 Job。先剥再 trim 才能判出「U+200B + 空格 + U+200B」这类
    // 组合（trim() 不去 U+0085，C1 只能靠剥离）。剥离只用于判空：values
    // 与入库值保持原样。价格、日期、开始 / 结束时间照旧只 trim。
    const forEmpty =
      name === "title" || name === "description"
        ? values[name].replace(INVISIBLE_FOR_EMPTY, "")
        : values[name];
    if (forEmpty.trim() === "") {
      errors[name] = "required";
    }
  }

  const title = values.title.trim();
  const description = values.description.trim();

  // 控制字符在扣款前拒绝（#168 打回 2）：NUL 等进 Postgres 会 invalid
  // byte sequence 500——那时已经扣过款。判定用 trim 后的值（标题、描述
  // 都按 trim 后入库，trim 掉的边缘空白不会进库）。长度同样按 trim 后
  // 判定，与入库值一致；每个字段只报一个错误。#288 在同一处追拦不可见
  // 与非法字符（C1、双向、零宽、U+FFFD、单独代理），错误码沿用
  // invalidCharacters。
  if (
    errors.title === undefined &&
    (CONTROL_CHARS.test(title) ||
      INVISIBLE_OR_INVALID.test(title) ||
      !title.isWellFormed())
  ) {
    errors.title = "invalidCharacters";
  } else if (errors.title === undefined && title.length > MAX_TITLE_LENGTH) {
    errors.title = "tooLong";
  }
  if (
    errors.description === undefined &&
    (CONTROL_CHARS_KEEP_TAB_NEWLINE.test(description) ||
      INVISIBLE_OR_INVALID.test(description) ||
      !description.isWellFormed())
  ) {
    errors.description = "invalidCharacters";
  } else if (
    errors.description === undefined &&
    description.length > MAX_DESCRIPTION_LENGTH
  ) {
    errors.description = "tooLong";
  }

  let price: number | null = null;
  if (errors.price === undefined) {
    const parsed = parsePrice(values.price);
    if ("error" in parsed) {
      errors.price = parsed.error;
    } else {
      price = parsed.cents;
    }
  }

  // 日期格式不对或日历上不存在就不再换算 start/end：
  // 一个 invalidDate 比连带的 invalidTime 都报清楚。
  let start: Date | null = null;
  let end: Date | null = null;
  if (errors.date === undefined) {
    if (!DATE_FORMAT.test(values.date) || !isRealDate(values.date)) {
      errors.date = "invalidDate";
    } else {
      if (errors.start === undefined) {
        start = nzLocalToUtc(values.date, values.start);
        if (start === null) {
          errors.start = "invalidTime";
        }
      }
      if (errors.end === undefined) {
        end = nzLocalToUtc(values.date, values.end);
        if (end === null) {
          errors.end = "invalidTime";
        }
      }
    }
  }

  if (Object.keys(errors).length > 0 || price === null || !start || !end) {
    return { ok: false, errors, values };
  }
  return {
    ok: true,
    input: {
      title,
      description,
      price,
      categoryId: values.categoryId,
      timeWindow: { start, end },
    },
  };
}
