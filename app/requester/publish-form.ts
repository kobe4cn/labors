// 发布表单的完整解析（#168 最小解析，#170 逐类拦下不可信输入，#228 抽出
// 价格纯函数给发布页客户端共用，#288 追拦不可见 / 非法字符，#289 只剩
// 不可见字符的标题 / 描述按 required，#305 加 categoryId，#382 加地址
// 四字段，#383 加 requiredEquipment 多选，#500 加 requiredCredentials
// 多选）：字段是字符串、非空（标题 /
// 描述按剥掉不可见字符后的值判定）、长度在上限内、无控制字符与不可见 /
// 非法字符、价格能解析且大于 0、日期时间能按新西兰本地墙钟换算成 UTC；
// categoryId 只判非空，格式与可用性交给 Core（#305）；地址四字段必填
// （street / suburb / city 走 parseStrictText，postcode 另判 4 位 ASCII
// 数字）；requiredEquipment 每项必须是预置 id 且不重复（Core 只去重不
// 拒绝，400 只在这一层给）；requiredCredentials 只判是字符串且不重复，
// 类型存在 / 启用交给 Core 查库拒绝（#500）。
// Core 的拒绝（开始时间在过去、领先超 60 天、开始晚于结束、Category
// 不可用）由路由映射到字段（#225、#305）。纯函数，路由 action 与测试
// 都直接调。
import {
  CARGO_WEIGHT_STRING,
  CONTROL_CHARS,
  MAX_CARGO_SIZE_LENGTH,
  MAX_CARGO_WEIGHT_KG,
  MIN_CARGO_WEIGHT_KG,
  PICKUP_REFERENCE,
} from "../core/delivery-job";
import { INVISIBLE_FORMATTING_RE, NAME_INVISIBLE } from "../core/display-name";
import { isEquipmentId, type EquipmentId } from "../core/equipment";
import { isValidOrgId } from "../core/ids";
import type { PublishJobRejectedCode } from "../core/marketplace/jobs";
import {
  MAX_ADDRESS_FIELD_LENGTH,
  POSTCODE,
  type JobAddress,
} from "../core/job-address";
import { MAX_JOB_PRICE_CENTS, type Cents } from "../core/money";
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
} from "../core/text-fields";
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
  // 提交令牌（#1433）：loader 每次生成，主表单用 hidden 带上、经确认
  // 步骤一直带到 intent=publish；放进这份里 ReviewStep 才会自动带上。
  "submissionToken",
  // 发布名义（#1434）：主表单的下拉值（空串 = 以个人名义），经确认步骤
  // 的 hidden 字段带到 intent=publish；放进这份里 ReviewStep 才会自动带上。
  "onBehalfOf",
] as const;

export type PublishField = (typeof PUBLISH_FIELDS)[number];

/**
 * 送货类 Job（categoryId 是 delivery）的 7 个送货字段（#597）。不并进
 * PUBLISH_FIELDS：确认步骤（ReviewStep）按 PUBLISH_FIELDS 给所有
 * Category 输出 hidden 字段，并进去会让非 delivery 的请求体也带上这组
 * 字段。只在 categoryId 是 delivery（不 trim，与 Core 的判断同一口径）
 * 时读取与校验；其他 Category 传了不读、不报错、不保存（#12 的决定 7）。
 */
export const DELIVERY_FIELDS = [
  "dropoffStreet",
  "dropoffSuburb",
  "dropoffCity",
  "dropoffPostcode",
  "pickupReference",
  "cargoSize",
  "cargoWeightKg",
] as const;

export type DeliveryField = (typeof DELIVERY_FIELDS)[number];

/**
 * AddressFinder 候选 id（#1833）：选中联想候选时随表单提交，发布时服务端
 * 按 id 回查地址详情、一致才存坐标（ADR 0017），本身不落库、只在确认步骤
 * 原样带回。不并进 PUBLISH_FIELDS / DELIVERY_FIELDS：不参与校验、没有错误
 * 位；addressLookupId 每个 Category 都读，dropoffLookupId 只在 delivery 类
 * 读（与送货字段同一口径：别的 Category 的请求体即使带上也不读、不回填）。
 * 格式校验在调用方用 parseLookupId（app/address/lookup-id.ts）做。
 */
export const LOOKUP_ID_FIELDS = [
  "addressLookupId",
  "dropoffLookupId",
] as const;

export type LookupIdField = (typeof LOOKUP_ID_FIELDS)[number];

/**
 * 能报错的全部字段键（#383）：requiredEquipment 是多选、不进 PUBLISH_FIELDS
 * （values 是单值 Record），错误键单独并入这一份；#597 加送货 7 字段
 * （DeliveryField）。requiredCredentials 同样是多选、单独并入（#499：
 * 表单字段与文案在 #500，Core 的 credentialInvalid 先落到这个键）。
 * #2300 加 photos：Core 的照片拒绝落到这个键；发布页的照片控件与文案
 * 在下一张子票，路由的 coreFieldToFormField 对它原样映射。
 */
export type PublishErrorField =
  | PublishField
  | DeliveryField
  | "requiredEquipment"
  | "requiredCredentials"
  | "photos";

/**
 * 可扩展的错误码：#168 的最小解析与打回补充（控制字符、价格上限），
 * #170 补长度上限与价格 0，#288 把不可见 / 非法字符也归进
 * invalidCharacters，#383 加 requiredEquipment 的 equipmentInvalid，
 * #500 加 requiredCredentials 的 credentialInvalid（与 Core 的拒绝码
 * 同名同义，表单 400 与 Core 拒绝走同一个码）。送货字段的两个码不在
 * 这份里：价格一类直接拼 requester.postJob.error.${code} 的调用方
 * （发布页与改价页的客户端提示）只对这份成立。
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
  | "equipmentInvalid"
  | "credentialInvalid"
  // 提交令牌格式非法（#1433）：正常路径来自 loader 的 hidden 字段，用户
  // 碰不到；直接 POST 篡改的值在这里挡成 400。字段是 hidden 的、错误不
  // 显示在界面上，文案只为 errorText 的取值兜底。
  | "invalidSubmissionToken"
  // 发布名义非法（#1434）：不是小写 UUID 形状，或带了 onBehalfOf 却没有
  // 合法的提交令牌。正常下拉只会提交空串或列表里的 id，非法值只来自
  // 直接 POST 篡改（页面上 403/400/409 的可读提示由 #1435 补）。
  | "invalidOnBehalfOf";

/**
 * 送货字段的错误码（#597）：缺字段 / 格式非法，直接用 Core 的两个码
 *（PublishJobRejectedCode 的送货子集，同名同义），表单 400 与 Core
 * 拒绝走同一组码；i18n 文案（requester.postJob.error.*）在后续子票补。
 * 路由的 errorText 已按 PublishJobRejectedCode 收窄并判掉这两个码。
 */
export type DeliveryErrorCode = Extract<
  PublishJobRejectedCode,
  "deliveryFieldMissing" | "deliveryFieldInvalid"
>;

/**
 * 送货字段解析通过的入库值（#597）：形状与 Core 的
 * normalizeDeliveryFields 输入（PublishJobInput.delivery）一致，Core
 * 扣款前会再 normalize 一遍。
 */
export interface PublishDeliveryInput {
  dropoff: JobAddress;
  pickupReference: string;
  cargoSize: string;
  cargoWeightKg: number;
}

export type PublishFormResult =
  | {
      ok: true;
      /**
       * 勾选的 Equipment（#383）：多选值不进 values（单值 Record 装不下），
       * 另走这一条通道；ok 和失败两种结果都带，方便调用方回填复选框。
       */
      requiredEquipment: string[];
      /** 勾选的 Credential（#500）：与 requiredEquipment 同一条通道。 */
      requiredCredentials: string[];
      input: {
        title: string;
        description: string;
        price: Cents;
        /** 未 trim 的原值：格式与可用性交给 Core 判断，篡改值原样传过去拒绝。 */
        categoryId: string;
        /** 所需 Equipment（#383）：过表单层校验的已知 id，按提交顺序；空数组时 Core 省略这个键。 */
        requiredEquipment: EquipmentId[];
        /**
         * 所需 Credential（#500）：过表单层「是字符串且不重复」的判定，
         * 按提交顺序；类型是否存在 / 启用由 Core 扣款前查库拒绝，空数组
         * 时 Core 省略这个键。
         */
        requiredCredentials: string[];
        /** 地址（#382）：四个字段都 trim 过、过表单层校验；core 再 normalize 一遍。 */
        address: JobAddress;
        /**
         * 送货字段（#597）：只有 categoryId 是 delivery 时才有这个键
         *（其他 Category 不读不存，#12 的决定 7），值过表单层校验；
         * Core 的 normalizeDeliveryFields 扣款前再 normalize 一遍。
         */
        delivery?: PublishDeliveryInput;
        /**
         * 提交令牌（#1433）：合法的小写 UUID，原样传给命令层去重；表单
         * 里没带（缺失）时没有这个键，按「不去重」处理（个人发布行为不变）。
         */
        submissionToken?: string;
        /**
         * 发布名义（#1434）：过形状校验（isValidOrgId）的 Organization id，
         * 原样传给命令层；空串 / 缺失时没有这个键 = 个人发布。成员关系与
         * 授权不在这里判断，交给命令层查库把关（别人的 Organization 403）。
         */
        onBehalfOf?: string;
        timeWindow: { start: Date; end: Date };
      };
    }
  | {
      ok: false;
      errors: Partial<Record<PublishErrorField, PublishErrorCode | DeliveryErrorCode>>;
      /**
       * 用户原样输入，失败时回填表单（非字符串值记成空串）。送货字段
       * （#597）平铺进同一份 values（不另开 delivery 值通道），只有
       * categoryId 是 delivery 时才带上；地址候选 id（#1833）同一份
       * values，原样带回。
       */
      values: PublishFormValues;
      /** 勾选的 Equipment 原值（#383）：只含字符串条目，未知值与勾选状态回填用。 */
      requiredEquipment: string[];
      /** 勾选的 Credential 原值（#500）：只含字符串条目，与上面同一条回填通道。 */
      requiredCredentials: string[];
    };

const DATE_FORMAT = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 提交令牌只认小写 UUID（#1433）：令牌是服务端生成的去重键，直接 POST
 * 篡改出的任何别的值（控制字符、反斜杠、近形字符、超长串、大写、非
 * UUID 的普通串）都在这里挡成 400，不落库、不调网关。core/ids.ts 的
 * ORG_ID_PATTERN 没有导出，不为复用去改它，本文件自带一份（形状相同）。
 */
const SUBMISSION_TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isValidSubmissionToken(value: string): boolean {
  return SUBMISSION_TOKEN_PATTERN.test(value);
}

// C0 控制字符（U+0000–U+001F）与 DEL 的正则不再在本文件另抄一份：价格
//（parsePrice）与货物尺寸共用 core/delivery-job 导出的 CONTROL_CHARS，
// 同一种校验全仓只有一份（#597 起两边不漂移）。


// 标题 / 描述的长度上限在 core/text-fields.ts（#1131：表单解析与 Core
// 的 publishJob 用同一对上限），这里再导出，既有的 import 保持可用。
export {
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
} from "../core/text-fields";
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
 * 取值逻辑（PR #262 评审后续项），不要再各抄一套。地址候选 id（#1833）
 * 原样带回（addressLookupId 每个 Category 都带，dropoffLookupId 只在
 * delivery 类带），格式校验由调用方 parseLookupId 做。
 */
export type PublishFormValues = Record<PublishField, string> &
  Partial<Record<DeliveryField, string>> &
  Partial<Record<LookupIdField, string>>;

export function readPublishFormValues(form: FormData): PublishFormValues {
  const values: PublishFormValues = {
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
    submissionToken: "",
    onBehalfOf: "",
  };
  for (const name of PUBLISH_FIELDS) {
    const raw = form.get(name);
    values[name] = typeof raw === "string" ? raw : "";
  }
  // 地址候选 id（#1833）：原样带回确认步骤。addressLookupId 对应取货
  // 地址，每个 Category 都读；dropoffLookupId 只在 delivery 类读（File /
  // 缺失记成空串，照上面同一份写法）——其他 Category 的请求体即使带上
  // 也不读、不回填（#12 的决定 7）。判断用未 trim 的 categoryId，与
  // parsePublishForm / Core 的判断同一口径。
  for (const name of LOOKUP_ID_FIELDS) {
    if (name === "dropoffLookupId" && values.categoryId !== "delivery") {
      continue;
    }
    const raw = form.get(name);
    values[name] = typeof raw === "string" ? raw : "";
  }
  // 送货字段（#597）只在 delivery 类读（File / 缺失记成空串，照上面同一
  // 份写法）：其他 Category 的请求体即使带上也不读、不回填（#12 的
  // 决定 7）。判断用未 trim 的 categoryId，与 parsePublishForm / Core 的
  // 判断同一口径。
  if (values.categoryId === "delivery") {
    for (const name of DELIVERY_FIELDS) {
      const raw = form.get(name);
      values[name] = typeof raw === "string" ? raw : "";
    }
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
 * 取 requiredCredentials 多选的勾选值（#500）：与 readRequiredEquipment
 * 同一条通道，只收字符串条目（File 复选不了任何框，回填时丢弃）；
 * 一项都没勾时 FormData 里没有这个键，得到 []（合法）。parsePublishForm
 * 与路由的回填共用这一份读取逻辑。
 */
export function readRequiredCredentials(form: FormData): string[] {
  return form
    .getAll("requiredCredentials")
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
 * requiredCredentials 的判定（#500）：只判「是字符串且不重复」（含 File
 * 等非字符串条目一律拒绝——验收要求的 400 覆盖非字符串，且不能让只收
 * 字符串的读取函数把 File 悄悄丢掉后当成「一项都不选」发布成功），
 * 合法时按提交顺序返回。格式白名单、类型是否存在 / 启用不在这一层判：
 * 类型列表在数据库里，表单层不查库、不做进程内缓存（Web 服务多实例），
 * 全部交给 Core 的 normalizeRequiredCredentials 在扣款前查库拒绝
 * （credentialInvalid）——重复值 Core 只去重不拒绝，400 只能在表单层给。
 */
function parseRequiredCredentials(
  raw: FormDataEntryValue[],
): string[] | null {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || seen.has(value)) {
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
    // 表单层先拦，Core 的 publishJob 也拒 0（#1436）：绕过路由直接调
    // 命令的调用方同样进不来。assertCents 允许 0 是给 payable 等 0 金额
    // 场景留的（见 #170 决定），只收窄到发布的价格。
    return { error: "priceNotPositive" };
  }
  if (cents > MAX_JOB_PRICE_CENTS) {
    // 单张 Job 价格上限（#168 打回 1）：超限在解析层拒绝成字段错误，
    // Core 的 publishJob 用同一常量再挡一道（非表单调用方）。
    return { error: "priceTooHigh" };
  }
  return { cents };
}

/**
 * 发布页价格错误的显示时机（#982）：判定复用 parsePrice（同一口径），
 * 只决定「现在显不显示」。invalidPrice / priceNotPositive 是输入过程会
 * 经过的中间态（"150."、"0.5" 先经过 "0"），未失焦不显示，避免输入
 * 时闪烁；priceTooHigh（超限）不是合法输入的中间态，仍即时显示。输入
 * trim 后为空时不判定（与页面原有行为一致）。
 */
export function visiblePriceError(
  raw: string,
  touched: boolean,
): PublishErrorCode | undefined {
  const parsed = raw.trim() === "" ? undefined : parsePrice(raw);
  if (parsed === undefined || "cents" in parsed) {
    return undefined;
  }
  if (parsed.error === "priceTooHigh") {
    return parsed.error;
  }
  return touched ? parsed.error : undefined;
}

/** 送达地址文本字段：表单字段名 → input.delivery.dropoff 的键（#597）。 */
const DROPOFF_TEXT_PARTS = [
  ["dropoffStreet", "street"],
  ["dropoffSuburb", "suburb"],
  ["dropoffCity", "city"],
] as const;

/**
 * 送货字段的逐字段校验（#597，纯函数）：规则与 Core 的
 * normalizeDeliveryFields 用同一组常量——送达地址 street / suburb /
 * city 与取货地址同一份严格文本判定（上限共用 MAX_ADDRESS_FIELD_LENGTH）、
 * postcode 另判 4 位 ASCII 数字，Pickup Reference 用 Core 的白名单
 *（斜杠、反斜杠、非 ASCII 近形字符都在白名单外），货物尺寸的零宽 /
 * 双向字符查 trim 前的原串（U+FEFF 会被 trim 当空白吃掉）、单独代理
 * 字符 isWellFormed 挡，重量只认 1–10000 的 ASCII 数字串并通过后转成
 * number——表单层先挡下的与 Core 接受的不漂移。错误码直接用 Core 的
 * deliveryFieldMissing / deliveryFieldInvalid。
 *
 * 非字符串的预处理与 Core 一致：null / undefined 按缺失；其余非字符串
 *（42、对象、数组、Symbol——FormData 只能传字符串和 File，File 在取值
 * 时已记成空串）一律 deliveryFieldInvalid，不靠强转放行。Core 对
 * number 直调重量的宽容不在表单层放开（FormData 里到不了 number）。
 * 每个字段独立报错，不短路；键缺省（Partial）与传 undefined 等同按
 * 缺失处理。
 */
export function parseDeliveryFields(
  raw: Partial<Record<DeliveryField, unknown>>,
):
  | { ok: true; delivery: PublishDeliveryInput }
  | { ok: false; errors: Partial<Record<DeliveryField, DeliveryErrorCode>> } {
  const errors: Partial<Record<DeliveryField, DeliveryErrorCode>> = {};

  // null / undefined（含键缺省）→ 缺失；其余非字符串 → 非法。
  function readText(field: DeliveryField): string | null {
    const value = raw[field];
    if (value === null || value === undefined) {
      errors[field] = "deliveryFieldMissing";
      return null;
    }
    if (typeof value !== "string") {
      errors[field] = "deliveryFieldInvalid";
      return null;
    }
    return value;
  }

  const dropoffParts: Partial<
    Pick<JobAddress, "street" | "suburb" | "city">
  > = {};
  for (const [field, part] of DROPOFF_TEXT_PARTS) {
    const text = readText(field);
    if (text === null) {
      continue;
    }
    const parsed = parseStrictText(text, MAX_ADDRESS_FIELD_LENGTH);
    if ("error" in parsed) {
      errors[field] =
        parsed.error === "required"
          ? "deliveryFieldMissing"
          : "deliveryFieldInvalid";
    } else {
      dropoffParts[part] = parsed.text;
    }
  }
  let dropoffPostcode: string | null = null;
  const postcodeText = readText("dropoffPostcode");
  if (postcodeText !== null) {
    const parsed = parseStrictText(postcodeText, MAX_ADDRESS_FIELD_LENGTH);
    if ("error" in parsed) {
      errors.dropoffPostcode =
        parsed.error === "required"
          ? "deliveryFieldMissing"
          : "deliveryFieldInvalid";
    } else if (!POSTCODE.test(parsed.text)) {
      errors.dropoffPostcode = "deliveryFieldInvalid";
    } else {
      dropoffPostcode = parsed.text;
    }
  }

  let pickupReference: string | null = null;
  const referenceText = readText("pickupReference");
  if (referenceText !== null) {
    const trimmed = referenceText.trim();
    if (trimmed === "") {
      errors.pickupReference = "deliveryFieldMissing";
    } else if (!PICKUP_REFERENCE.test(trimmed)) {
      errors.pickupReference = "deliveryFieldInvalid";
    } else {
      pickupReference = trimmed;
    }
  }

  let cargoSize: string | null = null;
  const sizeText = readText("cargoSize");
  if (sizeText !== null) {
    // U+FFFD 是非法 UTF-8 字节经表单解码后的落点（孤立代理字符走
    // HTTP 表单时已变成它，app/form-text.ts 同款口径）：在这里一并拒，
    // Core 直调时才是原始的孤立代理（由 isWellFormed 挡）。不可见格式
    // 字符与 tag 字符（#1767）与 Core 接同一份 INVISIBLE_FORMATTING_RE，
    // 查 trim 之前的原串——U+2028 / U+2029 在首尾会被 trim 吃掉。
    if (
      NAME_INVISIBLE.test(sizeText) ||
      INVISIBLE_FORMATTING_RE.test(sizeText) ||
      sizeText.includes("�") ||
      !sizeText.isWellFormed()
    ) {
      errors.cargoSize = "deliveryFieldInvalid";
    } else {
      const trimmed = sizeText.trim();
      if (trimmed === "") {
        errors.cargoSize = "deliveryFieldMissing";
      } else if (
        trimmed.length > MAX_CARGO_SIZE_LENGTH ||
        CONTROL_CHARS.test(trimmed)
      ) {
        errors.cargoSize = "deliveryFieldInvalid";
      } else {
        cargoSize = trimmed;
      }
    }
  }

  let cargoWeightKg: number | null = null;
  const weightText = readText("cargoWeightKg");
  if (weightText !== null) {
    const trimmed = weightText.trim();
    if (trimmed === "") {
      errors.cargoWeightKg = "deliveryFieldMissing";
    } else if (!CARGO_WEIGHT_STRING.test(trimmed)) {
      errors.cargoWeightKg = "deliveryFieldInvalid";
    } else {
      const weight = Number(trimmed);
      if (weight < MIN_CARGO_WEIGHT_KG || weight > MAX_CARGO_WEIGHT_KG) {
        errors.cargoWeightKg = "deliveryFieldInvalid";
      } else {
        cargoWeightKg = weight;
      }
    }
  }

  if (
    dropoffParts.street === undefined ||
    dropoffParts.suburb === undefined ||
    dropoffParts.city === undefined ||
    dropoffPostcode === null ||
    pickupReference === null ||
    cargoSize === null ||
    cargoWeightKg === null
  ) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    delivery: {
      dropoff: {
        street: dropoffParts.street,
        suburb: dropoffParts.suburb,
        city: dropoffParts.city,
        postcode: dropoffPostcode,
      },
      pickupReference,
      cargoSize,
      cargoWeightKg,
    },
  };
}

export function parsePublishForm(form: FormData): PublishFormResult {
  const values = readPublishFormValues(form);
  const errors: Partial<Record<PublishErrorField, PublishErrorCode | DeliveryErrorCode>> = {};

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

  // 送货字段（#597）：只在 categoryId 是 delivery（不 trim，与 Core 的
  // normalizeDeliveryFields 同一口径）时读取校验——values 里送货字段的
  // 取值与 PUBLISH_FIELDS 同一份逻辑（File / 缺失记成空串 → 按缺失拒）。
  // 其他 Category 的请求体即使带上这组字段也不读、不报错、不进 input
  //（#12 的决定 7）。解析失败只记字段错误，不影响其他字段的判定。
  let delivery: PublishDeliveryInput | null = null;
  if (values.categoryId === "delivery") {
    const deliveryParsed = parseDeliveryFields(values);
    if (deliveryParsed.ok) {
      delivery = deliveryParsed.delivery;
    } else {
      Object.assign(errors, deliveryParsed.errors);
    }
  }

  // requiredEquipment 多选（#383）：每项都必须是预置 id 且不重复。重复值
  // Core 只去重不拒绝（watch-out），验收要求的 400 只能在表单层判。
  const requiredEquipment = parseRequiredEquipment(
    form.getAll("requiredEquipment"),
  );
  if (requiredEquipment === null) {
    errors.requiredEquipment = "equipmentInvalid";
  }

  // requiredCredentials 多选（#500）：表单层只判「是字符串且不重复」，
  // 未知 / 已停用的 id 与格式不合格的字符串交给 Core 在扣款前查库拒绝。
  const requiredCredentials = parseRequiredCredentials(
    form.getAll("requiredCredentials"),
  );
  if (requiredCredentials === null) {
    errors.requiredCredentials = "credentialInvalid";
  }

  // 提交令牌（#1433）：一键都没有 = 缺失，不去重（个人发布行为不变，
  // 旧客户端不带令牌的请求照常发布）。带了就要求恰好一个、是字符串
  //（FormData 里同名 File 也算值）、形状是小写 UUID——空串和只有空白
  // 也按非法拒绝，不当缺失（验收要求）。非法即报字段错误走同一 400
  // 出口，不落库、不调网关；令牌不回显在界面上（hidden 字段无错误位），
  // 页面重新渲染时主表单用 loader 的新令牌，重提即可。
  const tokenEntries = form.getAll("submissionToken");
  let submissionToken: string | null = null;
  const [firstToken] = tokenEntries;
  if (tokenEntries.length > 0) {
    if (
      tokenEntries.length === 1 &&
      typeof firstToken === "string" &&
      isValidSubmissionToken(firstToken)
    ) {
      submissionToken = firstToken;
    } else {
      errors.submissionToken = "invalidSubmissionToken";
    }
  }

  // 发布名义（#1434）：不带键或恰好空串（下拉「以个人名义」选项提交的
  // 值）按缺失处理、走个人发布，不报错——只有空串算，只有空白的串不算
  //（控制字符一类照旧 400，与验收口径一致）。非空必须恰好一个值、是
  // 字符串、过 isValidOrgId（仓库分配的小写 UUID），否则本字段 400——id
  // 是不可信输入，形状不对不进命令层；File（Blob 混入）同样挡下。成员
  // 关系与授权不在这里判断，交给命令层查库把关。带 onBehalfOf 的发布
  // 必须带提交令牌：#1433 的「缺失 = 不去重」只适用于个人发布（旧客户端
  // 兼容），Organization 名义扣的是 Organization 绑定的付款方式，去重键
  // 必须在场；缺失同样报本字段 400（错误码与形状非法同一个，页面错误
  // 提示由 #1435 补）。
  const orgEntries = form.getAll("onBehalfOf");
  let onBehalfOf: string | null = null;
  const [firstOrg] = orgEntries;
  if (orgEntries.length > 0) {
    if (orgEntries.length === 1 && typeof firstOrg === "string" && firstOrg === "") {
      // 空串 = 以个人名义，不进 input。
    } else if (
      orgEntries.length === 1 &&
      typeof firstOrg === "string" &&
      isValidOrgId(firstOrg) &&
      tokenEntries.length > 0
    ) {
      onBehalfOf = firstOrg;
    } else {
      errors.onBehalfOf = "invalidOnBehalfOf";
    }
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
    requiredEquipment === null ||
    requiredCredentials === null
  ) {
    return {
      ok: false,
      errors,
      values,
      // 回填通道只收字符串条目（与勾选框能对上的只有字符串）。
      requiredEquipment: readRequiredEquipment(form),
      requiredCredentials: readRequiredCredentials(form),
    };
  }
  return {
    ok: true,
    requiredEquipment,
    requiredCredentials,
    input: {
      title,
      description,
      price,
      categoryId: values.categoryId,
      requiredEquipment,
      requiredCredentials,
      address: {
        street: addressTextParts.street,
        suburb: addressTextParts.suburb,
        city: addressTextParts.city,
        postcode: addressPostcode,
      },
      // 送货类才有这个键（#597）：delivery 解析失败时 errors 非空、走不到
      // 这里；非 delivery 不读不存（#12 的决定 7），键整个省略。
      ...(delivery !== null ? { delivery } : {}),
      // 提交令牌（#1433）：只在带了合法值时有这个键，缺失 = 不去重。
      ...(submissionToken !== null ? { submissionToken } : {}),
      // 发布名义（#1434）：只在选了 Organization 时有这个键，空串 / 缺失
      // = 个人发布。
      ...(onBehalfOf !== null ? { onBehalfOf } : {}),
      timeWindow: { start, end },
    },
  };
}
