// 发布表单的完整解析（#168 最小解析，#170 逐类拦下不可信输入，#228 抽出
// 价格纯函数给发布页客户端共用，#288 追拦不可见 / 非法字符，#289 只剩
// 不可见字符的标题 / 描述按 required，#305 加 categoryId，#382 加地址
// 四字段，#383 加 requiredEquipment 多选）：字段是字符串、非空（标题 /
// 描述按剥掉不可见字符后的值判定）、长度在上限内、无控制字符与不可见 /
// 非法字符、价格能解析且大于 0、日期时间能按新西兰本地墙钟换算成 UTC；
// categoryId 只判非空，格式与可用性交给 Core（#305）；地址四字段必填
// （street / suburb / city 走 parseStrictText，postcode 另判 4 位 ASCII
// 数字）；requiredEquipment 每项必须是预置 id 且不重复（Core 只去重不
// 拒绝，400 只在这一层给）。
// Core 的拒绝（开始时间在过去、领先超 60 天、开始晚于结束、Category
// 不可用）由路由映射到字段（#225、#305）。纯函数，路由 action 与测试
// 都直接调。
import { isEquipmentId, type EquipmentId } from "../core/equipment";
import {
  MAX_ADDRESS_FIELD_LENGTH,
  POSTCODE,
  type JobAddress,
} from "../core/job-address";
import { MAX_JOB_PRICE_CENTS, type Cents } from "../core/money";
import { parseNzdToCents } from "../i18n/money";
import { nzLocalToUtc } from "../i18n/nz-time";
import { parseFreeText, parseStrictText } from "../form-text";

/** 发布表单的全部字段（#395 起确认步骤的 hidden 字段与回填共用这一份顺序）。 */
export const PUBLISH_FIELDS = [
  "title",
  "description",
  "price",
  "date",
  "start",
  "end",
  "categoryId",
  "addressStreet",
  "addressSuburb",
  "addressCity",
  "addressPostcode",
] as const;

export type PublishField = (typeof PUBLISH_FIELDS)[number];

/**
 * 能报错的全部字段键（#383）：requiredEquipment 是多选、不进 PUBLISH_FIELDS
 * （values 是单值 Record），错误键单独并入这一份。
 */
export type PublishErrorField = PublishField | "requiredEquipment";

/**
 * 可扩展的错误码：#168 的最小解析与打回补充（控制字符、价格上限），
 * #170 补长度上限与价格 0，#288 把不可见 / 非法字符也归进
 * invalidCharacters，#383 加 requiredEquipment 的 equipmentInvalid。
 */
export type PublishErrorCode =
  | "required"
  | "invalidPrice"
  | "priceNotPositive"
  | "priceTooHigh"
  | "invalidCharacters"
  | "tooLong"
  | "invalidDate"
  | "invalidTime"
  | "invalidPostcode"
  | "equipmentInvalid";

export type PublishFormResult =
  | {
      ok: true;
      /**
       * 勾选的 Equipment（#383）：多选值不进 values（单值 Record 装不下），
       * 另走这一条通道；ok 和失败两种结果都带，方便调用方回填复选框。
       */
      requiredEquipment: string[];
      input: {
        title: string;
        description: string;
        price: Cents;
        /** 未 trim 的原值：格式与可用性交给 Core 判断，篡改值原样传过去拒绝。 */
        categoryId: string;
        /** 所需 Equipment（#383）：过表单层校验的已知 id，按提交顺序；空数组时 Core 省略这个键。 */
        requiredEquipment: EquipmentId[];
        /** 地址（#382）：四个字段都 trim 过、过表单层校验；core 再 normalize 一遍。 */
        address: JobAddress;
        timeWindow: { start: Date; end: Date };
      };
    }
  | {
      ok: false;
      errors: Partial<Record<PublishErrorField, PublishErrorCode>>;
      /** 用户原样输入，失败时回填表单（非字符串值记成空串）。 */
      values: Record<PublishField, string>;
      /** 勾选的 Equipment 原值（#383）：只含字符串条目，未知值与勾选状态回填用。 */
      requiredEquipment: string[];
    };

const DATE_FORMAT = /^\d{4}-\d{2}-\d{2}$/;

/** C0 控制字符（U+0000–U+001F）与 DEL：价格原值一律拒绝（parsePrice 用）。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;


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

/** 地址文本字段：表单字段名 → input.address 的键（#382）。 */
const ADDRESS_TEXT_PARTS = [
  ["addressStreet", "street"],
  ["addressSuburb", "suburb"],
  ["addressCity", "city"],
] as const;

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
    addressStreet: "",
    addressSuburb: "",
    addressCity: "",
    addressPostcode: "",
  };
  for (const name of PUBLISH_FIELDS) {
    const raw = form.get(name);
    values[name] = typeof raw === "string" ? raw : "";
  }
  return values;
}

/**
 * 取 requiredEquipment 多选的勾选值（#383）：只收字符串条目（File 复选
 * 不了任何框，回填时丢弃），可能含未知值或重复——校验在
 * parsePublishForm（看的是含 File 的全部条目），这里只负责回填取值；
 * 一项都没勾时 FormData 里没有这个键，得到 []（合法）。
 * parsePublishForm 与路由的回填共用这一份读取逻辑。
 */
export function readRequiredEquipment(form: FormData): string[] {
  return form
    .getAll("requiredEquipment")
    .filter((value): value is string => typeof value === "string");
}

/**
 * requiredEquipment 的判定（#383）：每项都必须是预置 id 且不重复（含
 * File 等非字符串条目一律拒绝——验收要求的 400 覆盖非字符串），合法时
 * 按提交顺序返回（Core 存库前会再按 EQUIPMENT_IDS 固定顺序规范化）。
 * 出现未知值、非字符串或重复值返回 null——错误码统一 equipmentInvalid，
 * 不细分（#381 的 decided 约定）。
 */
function parseRequiredEquipment(
  raw: FormDataEntryValue[],
): EquipmentId[] | null {
  const seen = new Set<string>();
  const ids: EquipmentId[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || !isEquipmentId(value) || seen.has(value)) {
      return null;
    }
    seen.add(value);
    ids.push(value);
  }
  return ids;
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
  const errors: Partial<Record<PublishErrorField, PublishErrorCode>> = {};

  // 价格 / 日期 / 开始 / 结束 / Category 只判非空（trim）。标题 / 描述的
  // 判空连不可见字符一起剥（#289）、控制字符与长度检查一起在
  // app/form-text.ts 的共用判定里（#320 起与 Worker 完工说明同一份规则，
  // 每个字段只报一个错误：required → invalidCharacters → tooLong）。
  for (const name of [
    "price",
    "date",
    "start",
    "end",
    "categoryId",
  ] as PublishField[]) {
    if (values[name].trim() === "") {
      errors[name] = "required";
    }
  }

  const titleParsed = parseStrictText(values.title, MAX_TITLE_LENGTH);
  let title: string | null = null;
  if ("error" in titleParsed) {
    errors.title = titleParsed.error;
  } else {
    title = titleParsed.text;
  }

  const descriptionParsed = parseFreeText(
    values.description,
    MAX_DESCRIPTION_LENGTH,
  );
  let description: string | null = null;
  if ("error" in descriptionParsed) {
    errors.description = descriptionParsed.error;
  } else {
    description = descriptionParsed.text;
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

  // 地址（#382）：street / suburb / city 与标题同一份严格文本判定（上限与
  // core 的 normalizeJobAddress 共用一个常量）；postcode 在同一份判定之上
  // 另判 4 位 ASCII 数字 → invalidPostcode。core 在扣款前还会再 normalize
  // 一遍，但它抛的是普通 Error（路由映射不了、会变 500），core 会拒绝的
  // 输入这里必须全部先挡下（这里更严：不可见字符也拦）。每个字段独立
  // 报错，不短路。
  const addressTextParts: Partial<
    Pick<JobAddress, "street" | "suburb" | "city">
  > = {};
  for (const [field, part] of ADDRESS_TEXT_PARTS) {
    const parsed = parseStrictText(values[field], MAX_ADDRESS_FIELD_LENGTH);
    if ("error" in parsed) {
      errors[field] = parsed.error;
    } else {
      addressTextParts[part] = parsed.text;
    }
  }
  let addressPostcode: string | null = null;
  const postcodeParsed = parseStrictText(
    values.addressPostcode,
    MAX_ADDRESS_FIELD_LENGTH,
  );
  if ("error" in postcodeParsed) {
    errors.addressPostcode = postcodeParsed.error;
  } else if (!POSTCODE.test(postcodeParsed.text)) {
    errors.addressPostcode = "invalidPostcode";
  } else {
    addressPostcode = postcodeParsed.text;
  }

  // requiredEquipment 多选（#383）：每项都必须是预置 id 且不重复。重复值
  // Core 只去重不拒绝（watch-out），验收要求的 400 只能在表单层判。
  const requiredEquipment = parseRequiredEquipment(
    form.getAll("requiredEquipment"),
  );
  if (requiredEquipment === null) {
    errors.requiredEquipment = "equipmentInvalid";
  }

  if (
    Object.keys(errors).length > 0 ||
    title === null ||
    description === null ||
    price === null ||
    !start ||
    !end ||
    addressTextParts.street === undefined ||
    addressTextParts.suburb === undefined ||
    addressTextParts.city === undefined ||
    addressPostcode === null ||
    requiredEquipment === null
  ) {
    return {
      ok: false,
      errors,
      values,
      // 回填通道只收字符串条目（与勾选框能对上的只有字符串）。
      requiredEquipment: readRequiredEquipment(form),
    };
  }
  return {
    ok: true,
    requiredEquipment,
    input: {
      title,
      description,
      price,
      categoryId: values.categoryId,
      requiredEquipment,
      address: {
        street: addressTextParts.street,
        suburb: addressTextParts.suburb,
        city: addressTextParts.city,
        postcode: addressPostcode,
      },
      timeWindow: { start, end },
    },
  };
}
