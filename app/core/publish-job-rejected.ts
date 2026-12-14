// publishJob 的拒绝错误（#1061 从 marketplace/jobs.ts 挪出）：jobs 与
// delivery-job 原先互相引用（jobs 校验送货字段要用错误类，delivery-job
// 要抛它），错误类型本身不依赖任何一方，落在这里让两边单向引用它。

/** publishJob 拒绝发布的错误码（#225 时间窗口、#265 Category、#381 Equipment、#474 送货字段、#499 Credential），HTTP 层映射到字段旁展示。 */
export type PublishJobRejectedCode =
  | "startInPast"
  | "startTooFar"
  | "endNotAfterStart"
  | "categoryRequired"
  | "categoryUnavailable"
  | "equipmentInvalid"
  | "credentialInvalid"
  | "deliveryFieldMissing"
  | "deliveryFieldInvalid";

/**
 * 各错误码保持原来的英文 message（#225 不改文案，只加结构化信息；
 * #265 的 categoryUnavailable 与 #381 的 equipmentInvalid 不带用户输入原文）。
 * #474 的两个送货 code 不区分到具体字段（field 单独带），文案同样
 * 不带用户输入原文。
 */
const PUBLISH_REJECT_MESSAGES: Record<PublishJobRejectedCode, string> = {
  startInPast: "time window start must not be in the past",
  startTooFar: "time window start must not be later than 60 days after publish",
  endNotAfterStart: "time window start must be before end",
  categoryRequired: "categoryId is required",
  categoryUnavailable: "category must be an existing active category",
  equipmentInvalid:
    "requiredEquipment must be an array of known equipment ids",
  credentialInvalid:
    "requiredCredentials must be an array of active credential type ids",
  deliveryFieldMissing:
    "delivery jobs must provide pickup address, dropoff address, pickup reference, cargo size and cargo weight",
  deliveryFieldInvalid: "delivery field is invalid",
};

/** PublishJobRejectedError 的 field 取值（#474 抽成别名，属性与构造参数共用一份）。 */
export type PublishJobRejectedField =
  | "start"
  | "end"
  | "categoryId"
  | "requiredEquipment"
  | "requiredCredentials"
  | "address"
  | "dropoffAddress"
  | "pickupReference"
  | "cargoSize"
  | "cargoWeightKg";

/**
 * publishJob 因输入不合规拒绝发布（#225 时间窗口、#265 Category）：抛给
 * 调用方带字段与错误码，HTTP 层据此返回 400 并回填表单。调用方用
 * instanceof 判断，不要匹配错误文案。规则与检查顺序不变（都在
 * 落库之前，不建单、不创建 PaymentIntent）。
 */
export class PublishJobRejectedError extends Error {
  readonly field: PublishJobRejectedField;
  readonly code: PublishJobRejectedCode;

  constructor(field: PublishJobRejectedField, code: PublishJobRejectedCode) {
    super(PUBLISH_REJECT_MESSAGES[code]);
    this.name = "PublishJobRejectedError";
    this.field = field;
    this.code = code;
  }
}

/**
 * 判断是否 publishJob 的拒绝错误：优先 instanceof；路由测试的
 * vi.resetModules() 会让 mock 里的 Core 与路由模块各持一份
 * publish-job-rejected.ts 实例（class 不是同一个），instanceof 失效时按
 * name 兜底——构造函数保证带 field / code，且 name 全仓唯一。
 */
export function isPublishJobRejectedError(
  error: unknown,
): error is PublishJobRejectedError {
  if (error instanceof PublishJobRejectedError) {
    return true;
  }
  return error instanceof Error && error.name === "PublishJobRejectedError";
}
