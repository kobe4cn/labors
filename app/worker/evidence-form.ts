// 到场签到 / 完工凭证两个表单的解析（#320）：multipart FormData → Core
// 命令的输入。路由 action 与组件同包（不带 .server 后缀），所以这里不
// import 服务端模块；now 由调用方传入。定位是隐私数据（#40 决定 2-A）：
// 失败结果只带固定错误码，绝不带原始值；调用方同样不得把表单内容打进
// 日志。定位按 #40 人工确认：结构非法整单拒绝（400）；拿不到定位时前端
// 压根不提交 location.*（或提交空串，视同未提供），照常走完。拍摄时间
// photoCapturedAt（#555）同是客户端可伪造的输入：解析层只判形状，非法
// 或个数不齐视同未提供，由 Core 判定——缺拍摄时间按 capturedAtMissing
// 拒（#667）、越界按 capturedOutOfWindow 拒（#409）；拍摄时间不回显、
// 不写日志（见 app/core/evidence-rejected.ts 文件头）。
import { normalizeGeoFix } from "../core/geo-fix";
import { MAX_PHOTOS } from "../core/photo-limits";
import { sniffPhotoContentType } from "../core/photo-content-type";
import type { GeoFix, LocalizedText } from "../core/ports";
import { parseFreeText } from "../form-text";
import type { Lang } from "../i18n";
import { detectContentLang } from "../i18n/content-lang";

/** 完工说明的长度上限：与发布页描述同一档（自由文本，#227 非 ASCII 放行）。 */
export const MAX_NOTE_LENGTH = 2000;
/** 单张照片的上限（#49 decided 第 3 条）；总量限制不在本票范围。 */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
/**
 * 照片的张数上限（#49 decided 第 3 条）：常量挪到 Core（#138，打回与
 * 完工证据的 Core 层校验也用它），这里再导出，表单层用法不变。
 */
export { MAX_PHOTOS };

/**
 * 字段错误码固定，不拼任何提交值（定位隐私；文案在字典里）。photo 的
 * tooFew / capturedOutOfWindow / capturedAtMissing 来自 Core 的
 * EvidenceRejectedError（#404，tooFewPhotos 在表单层叫 tooFew，其余同名）。
 */
export interface EvidenceFieldErrors {
  location?: "invalid";
  note?: "required" | "invalidCharacters" | "tooLong";
  photo?:
    | "required"
    | "invalid"
    | "notImage"
    | "tooMany"
    | "tooLarge"
    | "tooFew"
    | "capturedOutOfWindow"
    | "capturedAtMissing";
}

/**
 * 表单解析出的照片（#555）：字节与魔数识别出的 contentType（ACC-015），
 * capturedAt 来自隐藏字段 photoCapturedAt（客户端 File.lastModified），
 * 可能缺省——缺省按 capturedAtMissing 拒（#667），其余非 Date 值按
 * outOfWindow 拒（#409）。
 */
export interface UploadedPhoto {
  data: Uint8Array;
  contentType: string;
  capturedAt?: Date;
}

export type CheckInFormInput = {
  beforePhotos: UploadedPhoto[];
  location?: GeoFix;
};

export type EvidenceFormInput = {
  photos: UploadedPhoto[];
  note: LocalizedText;
  location?: GeoFix;
};

export type ParsedForm<T> =
  | { ok: true; input: T }
  | { ok: false; fieldErrors: EvidenceFieldErrors };

/** 浏览器隐藏字段的完整名（组件里 input name 与这里一一对应）。 */
const LOCATION_FIELDS = [
  "location.lat",
  "location.lng",
  "location.accuracyM",
  "location.capturedAt",
] as const;

/** 定位字段里不允许任何控制字符：Number / new Date 都会宽容首尾空白。 */
const LOCATION_CONTROL = /[\u0000-\u001f\u007f]/;
/** 坐标与精度：十进制数字，浏览器写的是 String(number)。 */
const NUMBER_FORMAT = /^-?\d+(?:\.\d+)?$/;
/** capturedAt 的毫秒形式（position.timestamp 直填）。 */
const MS_FORMAT = /^\d+$/;
/**
 * photoCapturedAt 只认 1–15 位 ASCII 数字（#555）：不与 MS_FORMAT 共用
 * （那个不限长度）；15 位以内都小于 8.64e15，new Date 不会是 Invalid Date。
 */
const CAPTURED_AT_FORMAT = /^[0-9]{1,15}$/;

/**
 * photoCapturedAt 隐藏字段（客户端 File.lastModified 的毫秒串）→ Date：
 * 形状不对（含全角数字、小数、负数、非字符串）一律 undefined，视同未提
 * 供拍摄时间——Core 按 capturedAtMissing 拒（#667），解析层不因此 400。
 */
export function parseCapturedAtField(raw: unknown): Date | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  if (!CAPTURED_AT_FORMAT.test(raw)) {
    return undefined;
  }
  return new Date(Number(raw));
}

type LocationField =
  | { kind: "absent" }
  | { kind: "invalid" }
  | { kind: "value"; value: string };

function locationField(
  fd: FormData,
  name: (typeof LOCATION_FIELDS)[number],
): LocationField {
  const raw = fd.get(name);
  if (raw === null) {
    return { kind: "absent" };
  }
  if (typeof raw !== "string") {
    return { kind: "invalid" };
  }
  // 浏览器隐藏字段没写值时提交的是空串，纯空白同样视同未提交；浏览器
  // 写的都是 String() 的精确值，首尾带空白即是篡改。
  if (raw.trim() === "") {
    return { kind: "absent" };
  }
  if (LOCATION_CONTROL.test(raw) || raw !== raw.trim()) {
    return { kind: "invalid" };
  }
  return { kind: "value", value: raw };
}

type LocationResult =
  | { kind: "absent" }
  | { kind: "invalid" }
  | { kind: "fix"; fix: GeoFix };

/**
 * location.* 四字段 → GeoFix：全部未提交 → absent（「未提供定位」）；
 * 出现一部分或任一字段结构非法 → invalid；其余交给 normalizeGeoFix
 * （范围、精度上限、采集时间窗都在那边判，抛错同样收口成 invalid）。
 */
function parseLocation(fd: FormData, now: Date): LocationResult {
  const fields = LOCATION_FIELDS.map((name) => locationField(fd, name));
  if (fields.every((field) => field.kind === "absent")) {
    return { kind: "absent" };
  }
  const values: string[] = [];
  for (const field of fields) {
    if (field.kind === "invalid") {
      return { kind: "invalid" };
    }
    if (field.kind === "value") {
      values.push(field.value);
    }
  }
  const [lat, lng, accuracyM, capturedAt] = values;
  if (
    !NUMBER_FORMAT.test(lat) ||
    !NUMBER_FORMAT.test(lng) ||
    !NUMBER_FORMAT.test(accuracyM)
  ) {
    return { kind: "invalid" };
  }
  const capturedAtDate = MS_FORMAT.test(capturedAt)
    ? new Date(Number(capturedAt))
    : new Date(capturedAt);
  if (Number.isNaN(capturedAtDate.getTime())) {
    return { kind: "invalid" };
  }
  try {
    return {
      kind: "fix",
      fix: normalizeGeoFix(
        {
          lat: Number(lat),
          lng: Number(lng),
          accuracyM: Number(accuracyM),
          capturedAt: capturedAtDate,
        },
        now,
      ),
    };
  } catch {
    return { kind: "invalid" };
  }
}

export type PhotoResult =
  | { error: "required" | "invalid" | "tooMany" | "tooLarge" }
  | { files: File[] };

/**
 * 照片字段（#49 decided 第 3 条）：字符串条目是篡改的请求体 → invalid；
 * 空文件是浏览器没选文件的空控件，跳过；一张都没有 → required；超过
 * maxCount 张 → tooMany；单张超过 MAX_PHOTO_BYTES → tooLarge。通过后
 * 由调用方读字节（要 await，这里只做结构判定）。
 */
export function collectPhotos(
  fd: FormData,
  // repairPhotos 是提交返修的字段名（#2925）：同一套判定。
  name: "photo" | "photos" | "repairPhotos",
  maxCount: number,
): PhotoResult {
  const files: File[] = [];
  for (const entry of fd.getAll(name)) {
    if (typeof entry === "string") {
      return { error: "invalid" };
    }
    if (entry.size > 0) {
      files.push(entry);
    }
  }
  if (files.length === 0) {
    return { error: "required" };
  }
  if (files.length > maxCount) {
    return { error: "tooMany" };
  }
  if (files.some((file) => file.size > MAX_PHOTO_BYTES)) {
    return { error: "tooLarge" };
  }
  return { files };
}

/**
 * 逐张读字节并按魔数识别类型（ACC-015）：任一张认不出（非图片、伪装
 * Content-Type 的文本、空字节）→ { error: "notImage" }（#3254，与字符串
 * 条目的篡改码 invalid 区分开，文案与 Credential 的 photoNotImage 同一
 * 条），调用方整单 400；全部认得 → 字节与魔数识别出的 contentType。
 * contentType 不再直通客户端 File.type：白名单外的类型、与字节不符的
 * 类型都到不了 Core。
 */
export async function loadCheckedPhotos(
  files: File[],
): Promise<
  { error: "notImage" } | { photos: { data: Uint8Array; contentType: string }[] }
> {
  const reads = await Promise.all(files.map((file) => file.arrayBuffer()));
  const photos: { data: Uint8Array; contentType: string }[] = [];
  for (const buffer of reads) {
    const data = new Uint8Array(buffer);
    const contentType = sniffPhotoContentType(data);
    if (contentType === undefined) {
      return { error: "notImage" };
    }
    photos.push({ data, contentType });
  }
  return { photos };
}

/**
 * 非空文件 → Core 的照片输入：字节过魔数校验（loadCheckedPhotos，认不
 * 出整单 notImage），photoCapturedAt 按序挂上（#555）。隐藏字段的个数与
 * 非空文件对不上（客户端没生成 / 篡改）时整组不挂：全部视同未提供，
 * Core 按 capturedAtMissing 整单拒绝（#667），解析层不因此 400。
 */
async function photoInputs(
  fd: FormData,
  files: File[],
): Promise<{ error: "notImage" } | { photos: UploadedPhoto[] }> {
  const loaded = await loadCheckedPhotos(files);
  if ("error" in loaded) {
    return loaded;
  }
  const raws = fd.getAll("photoCapturedAt");
  const aligned = raws.length === files.length;
  return {
    photos: loaded.photos.map((photo, index) => {
      const capturedAt = aligned
        ? parseCapturedAtField(raws[index])
        : undefined;
      return {
        ...photo,
        ...(capturedAt === undefined ? {} : { capturedAt }),
      };
    }),
  };
}

/** 两个表单共用：照片 + 定位的字段判定；photoFiles 留空表示照片有错。 */
function judgePhotosAndLocation(
  fd: FormData,
  photoName: "photo" | "photos",
  maxCount: number,
  now: Date,
  fieldErrors: EvidenceFieldErrors,
): { photoFiles?: File[]; location?: GeoFix } {
  const photos = collectPhotos(fd, photoName, maxCount);
  let photoFiles: File[] | undefined;
  if ("error" in photos) {
    fieldErrors.photo = photos.error;
  } else {
    photoFiles = photos.files;
  }
  const location = parseLocation(fd, now);
  if (location.kind === "invalid") {
    fieldErrors.location = "invalid";
  }
  return {
    ...(photoFiles === undefined ? {} : { photoFiles }),
    ...(location.kind === "fix" ? { location: location.fix } : {}),
  };
}

export async function parseCheckInForm(
  fd: FormData,
  now: Date,
): Promise<ParsedForm<CheckInFormInput>> {
  const fieldErrors: EvidenceFieldErrors = {};
  const { photoFiles, location } = judgePhotosAndLocation(
    fd,
    "photo",
    MAX_PHOTOS,
    now,
    fieldErrors,
  );
  if (photoFiles === undefined || Object.keys(fieldErrors).length > 0) {
    return { ok: false, fieldErrors };
  }
  const photos = await photoInputs(fd, photoFiles);
  if ("error" in photos) {
    // 字节认不出图片类型（ACC-015）：整单 400，不进 Core 命令。错误码
    // 从 loadCheckedPhotos 原样透传（notImage，#3254），不在这里改写成
    // 字面量——篡改请求（字符串条目）的 invalid 在 collectPhotos 就拦下，
    // 文案不变。
    fieldErrors.photo = photos.error;
    return { ok: false, fieldErrors };
  }
  return {
    ok: true,
    input: {
      beforePhotos: photos.photos,
      ...(location === undefined ? {} : { location }),
    },
  };
}

export async function parseEvidenceForm(
  fd: FormData,
  lang: Lang,
  now: Date,
): Promise<ParsedForm<EvidenceFormInput>> {
  const fieldErrors: EvidenceFieldErrors = {};
  const { photoFiles, location } = judgePhotosAndLocation(
    fd,
    "photos",
    MAX_PHOTOS,
    now,
    fieldErrors,
  );
  // 说明是 File（篡改）时按空说明处理 → required，与发布页同一约定。
  const noteRaw = fd.get("note");
  const noteParsed = parseFreeText(
    typeof noteRaw === "string" ? noteRaw : "",
    MAX_NOTE_LENGTH,
  );
  let note: LocalizedText | undefined;
  if ("error" in noteParsed) {
    fieldErrors.note = noteParsed.error;
  } else {
    // 原文语言按内容识别（UAT4 X1，#2806），界面语言只兜底。
    note = {
      text: noteParsed.text,
      lang: detectContentLang(noteParsed.text, lang),
    };
  }
  if (
    photoFiles === undefined ||
    note === undefined ||
    Object.keys(fieldErrors).length > 0
  ) {
    return { ok: false, fieldErrors };
  }
  const photos = await photoInputs(fd, photoFiles);
  if ("error" in photos) {
    // 同 parseCheckInForm：错误码从 loadCheckedPhotos 原样透传（#3254）。
    fieldErrors.photo = photos.error;
    return { ok: false, fieldErrors };
  }
  return {
    ok: true,
    input: {
      photos: photos.photos,
      note,
      ...(location === undefined ? {} : { location }),
    },
  };
}
