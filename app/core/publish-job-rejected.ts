// publishJob 的拒绝错误（#1061 从 marketplace/jobs.ts 挪出）：jobs 与
// delivery-job 原先互相引用（jobs 校验送货字段要用错误类，delivery-job
// 要抛它），错误类型本身不依赖任何一方，落在这里让两边单向引用它。
import type { JobPhotoRejectedCode } from "./job-photos";
import { JOB_PHOTO_LIMIT } from "./ports/job";
import type { TextErrorCode } from "./text-fields";

/**
 * publishJob 拒绝发布的错误码（#225 时间窗口、#265 Category、#381 Equipment、#474 送货字段、#499 Credential、#1436 价格 0），HTTP 层映射到字段旁展示。
 * #1131 的 title / description 沿用表单层的 TextErrorCode（required /
 * invalidCharacters / tooLong，同名同义），路由按同一组文案展示。
 * priceNotPositive 同理沿用表单 parsePrice 的同名错误码（#1436：Core
 * 也拒 0 元价格，不只靠表单层拦）。#2300 的五个照片码定义在
 * job-photos.ts（校验与码同处），这里并入联合（type-only import，不
 * 产生对 job-photos 的运行时引用）。
 */
export type PublishJobRejectedCode =
  | "priceNotPositive"
  | "startInPast"
  | "startTooFar"
  | "endNotAfterStart"
  | "categoryRequired"
  | "categoryUnavailable"
  | "equipmentInvalid"
  | "credentialInvalid"
  | "deliveryFieldMissing"
  | "deliveryFieldInvalid"
  | TextErrorCode
  | JobPhotoRejectedCode;

/**
 * 各错误码保持原来的英文 message（#225 不改文案，只加结构化信息；
 * #265 的 categoryUnavailable 与 #381 的 equipmentInvalid 不带用户输入原文）。
 * #474 的两个送货 code 不区分到具体字段（field 单独带），文案同样
 * 不带用户输入原文。#1131 的三个文本 code 同理：field 单独带，文案不含
 * 用户输入原文。#1436 的 priceNotPositive 照 changeJobPrice 的原文
 *（"job price must be a positive integer (cents)"），两边同一口径。
 */
const PUBLISH_REJECT_MESSAGES: Record<PublishJobRejectedCode, string> = {
  priceNotPositive: "job price must be a positive integer (cents)",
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
  // #2300 的五条照片文案：固定英文、不带照片内容与提交的任何值。
  // tooManyPhotos 的张数与 JOB_PHOTO_LIMIT（ports/job）同一来源；10 MB
  // 与 job-photos.ts 的 MAX_JOB_PHOTO_BYTES 同值，改上限时两处要同步
  //（不引用那个常量：它在本文件的下游模块，引用会成运行时环）。
  photosInvalid: "photos must be an array of job photo uploads",
  tooManyPhotos: `photos must not exceed ${JOB_PHOTO_LIMIT} photos`,
  photoTypeInvalid: "photo must be a JPEG, PNG or WebP image",
  photoEmpty: "photo must not be empty",
  photoTooLarge: "photo must not exceed 10 MB",
  required: "text field is required",
  invalidCharacters: "text field contains invalid characters",
  tooLong: "text field is too long",
};

/**
 * PublishJobRejectedError 的 field 取值（#474 抽成别名，属性与构造参数共用一份）。
 * #1131 加 title / description：与表单字段名一致，路由的 coreFieldToFormField 原样映射。
 * #1436 加 price（同名同位，同样原样映射）。#2300 加 photos：发布页的
 * 照片控件在下一张子票，表单层的 PublishErrorField 同步加了这个键。
 */
export type PublishJobRejectedField =
  | "price"
  | "start"
  | "end"
  | "categoryId"
  | "title"
  | "description"
  | "requiredEquipment"
  | "requiredCredentials"
  | "address"
  | "dropoffAddress"
  | "pickupReference"
  | "cargoSize"
  | "cargoWeightKg"
  | "photos";

/**
 * publishJob 因输入不合规拒绝发布（#225 时间窗口、#265 Category、#1131
 * title / description 的字符、#1436 价格 0）：抛给调用方带字段与错误码，
 * HTTP 层据此返回 400 并回填表单。调用方用 isPublishJobRejectedError
 * 判断（测试里 vi.resetModules() 会让 instanceof 失效），不要匹配错误
 * 文案。所有拒绝都在落库之前，不建单、不创建 PaymentIntent。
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
