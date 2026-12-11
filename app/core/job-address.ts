/**
 * Job 地址（#163）：发布时分字段（街道、Suburb、城市、邮编）保存的
 * Requester 地址规范化。地址是隐私数据（#40 人的决定）：校验失败的
 * 报错文案只写字段名和问题类别，绝不带输入值；调用方同样不得把地址
 * 打进日志。四个字段要么都给、要么都不给（#40 的 sandcastle:decided
 * 评论），缺一个字段按非法处理。
 */

/** 规范化后的 Job 地址：四个字段都 trim 过、非空、无控制字符。 */
export interface JobAddress {
  street: string;
  suburb: string;
  city: string;
  postcode: string;
}

/** C0 控制字符（U+0000–U+001F）和 DEL（U+007F）。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * 新西兰邮编：恰好 4 位 ASCII 数字（全角数字等近形字符一律拒绝）。
 * 发布表单（app/requester/publish-form.ts）的 postcode 判定用同一个正则，
 * 保证表单层先挡下的与 core 接受的一致。
 */
export const POSTCODE = /^[0-9]{4}$/;

/**
 * 每个字段的最大长度（含）。发布表单的 parseStrictText 用同一个上限，
 * 两边的边界不会漂移。
 */
export const MAX_ADDRESS_FIELD_LENGTH = 200;

const FIELDS = ["street", "suburb", "city", "postcode"] as const;

/**
 * 校验并规范化未受信任的地址输入：非法抛 Error（文案不含输入值）。
 * 街道 / Suburb / 城市是自由文本，斜杠（2/15 Queen St）、反斜杠、@、
 * 非 ASCII（毛利语长音 Ōtāhuhu）trim 后原样保留。
 */
export function normalizeJobAddress(input: unknown): JobAddress {
  if (typeof input !== "object" || input === null) {
    throw new Error(
      "address must be an object with street, suburb, city and postcode",
    );
  }
  const values: Record<(typeof FIELDS)[number], string> = {
    street: "",
    suburb: "",
    city: "",
    postcode: "",
  };
  for (const field of FIELDS) {
    const raw = (input as Record<string, unknown>)[field];
    if (typeof raw !== "string") {
      throw new Error(`address.${field} must be a string`);
    }
    const value = raw.trim();
    if (value === "") {
      throw new Error(`address.${field} must not be empty`);
    }
    if (value.length > MAX_ADDRESS_FIELD_LENGTH) {
      throw new Error(
        `address.${field} must be at most ${MAX_ADDRESS_FIELD_LENGTH} characters`,
      );
    }
    if (CONTROL_CHARS.test(value)) {
      throw new Error(`address.${field} must not contain control characters`);
    }
    values[field] = value;
  }
  if (!POSTCODE.test(values.postcode)) {
    throw new Error("address.postcode must be exactly 4 ASCII digits");
  }
  return { ...values };
}
