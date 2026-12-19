// validateJobPhotos（#2300）× 共用恶意输入用例集（#119）：publishJob 的
// photos 是未校验的外部输入（HTTP 表单直通），任何写入之前整批校验，
// 不合法整单拒绝。类型只信字节魔数、不听客户端报的 contentType（谎报
// 也挡）。合法样本用 app/test/photo-bytes.ts 的同一批字节（魔数识别与
// 路由测试共用，见该文件头注释）；拒绝断言用 isPublishJobRejectedError
//（instanceof 在本文件不会失效，照 publish-job-rejected.ts 的口径判）。
import { describe, expect, it } from "vitest";

import { emptyAndLong, nonStrings } from "../test/malicious-inputs";
import {
  GIF_BYTES,
  HEIC_BRANDS,
  HTML_BYTES,
  JPEG_BYTES,
  PNG_BYTES,
  SVG_BYTES,
  WEBP_BYTES,
  concat,
  isobmffBytes,
  utf8,
} from "../test/photo-bytes";
import { MAX_PHOTO_BYTES } from "../worker/evidence-form";
import {
  JOB_PHOTO_CONTENT_TYPES,
  MAX_JOB_PHOTO_BYTES,
  validateJobPhotos,
  type JobPhotoRejectedCode,
} from "./job-photos";
import {
  isPublishJobRejectedError,
  type PublishJobRejectedError,
} from "./publish-job-rejected";

/**
 * 断言 photos 被拒：错误是 PublishJobRejectedError、field 是 photos、
 * code 是给定的码。没抛错时第一个断言就会失败（捕获为 undefined），
 * 不是空过。
 */
function expectRejected(
  photos: unknown,
  code: JobPhotoRejectedCode,
  message?: string,
): void {
  let caught: unknown;
  try {
    validateJobPhotos(photos);
  } catch (error) {
    caught = error;
  }
  expect(isPublishJobRejectedError(caught)).toBe(true);
  if (!isPublishJobRejectedError(caught)) {
    throw new Error(`expected PublishJobRejectedError, got ${String(caught)}`);
  }
  const rejected: PublishJobRejectedError = caught;
  expect(rejected.field).toBe("photos");
  expect(rejected.code).toBe(code);
  if (message !== undefined) {
    expect(rejected.message).toBe(message);
  }
}

describe("validateJobPhotos 合法输入", () => {
  it("undefined 返回空数组（不带 photos 照常发布）", () => {
    expect(validateJobPhotos(undefined)).toEqual([]);
  });

  it("空数组返回空数组", () => {
    expect(validateJobPhotos([])).toEqual([]);
  });

  it("1 张 JPEG：返回字节与嗅探出的 image/jpeg", () => {
    expect(validateJobPhotos([JPEG_BYTES])).toEqual([
      { data: JPEG_BYTES, contentType: "image/jpeg" },
    ]);
  });

  it("PNG / WebP 同样按魔数给出类型，顺序与提交一致", () => {
    const validated = validateJobPhotos([PNG_BYTES, WEBP_BYTES, JPEG_BYTES]);
    expect(validated.map((photo) => photo.contentType)).toEqual([
      "image/png",
      "image/webp",
      "image/jpeg",
    ]);
    expect(validated.map((photo) => photo.data)).toEqual([
      PNG_BYTES,
      WEBP_BYTES,
      JPEG_BYTES,
    ]);
  });

  it(`恰好 5 张（JOB_PHOTO_LIMIT）：通过`, () => {
    const photos = [JPEG_BYTES, PNG_BYTES, WEBP_BYTES, JPEG_BYTES, PNG_BYTES];
    expect(validateJobPhotos(photos)).toHaveLength(5);
  });

  it("对象形式带 capturedAt 等额外键：只取 data，不核对拍摄时间（发布不属签到 / 完工证据）", () => {
    const validated = validateJobPhotos([
      { data: JPEG_BYTES, capturedAt: "not-a-date" },
    ]);
    expect(validated).toEqual([{ data: JPEG_BYTES, contentType: "image/jpeg" }]);
  });
});

describe("validateJobPhotos 张数与大小", () => {
  it(`6 张（超过 JOB_PHOTO_LIMIT）：抛 photos 的 tooManyPhotos`, () => {
    const photos = Array.from({ length: 6 }, () => JPEG_BYTES);
    expectRejected(photos, "tooManyPhotos", "photos must not exceed 5 photos");
  });

  it("0 字节（Uint8Array）：抛 photoEmpty", () => {
    expectRejected([new Uint8Array(0)], "photoEmpty", "photo must not be empty");
  });

  it("0 字节（对象形式、contentType 谎报 image/jpeg）：抛 photoEmpty", () => {
    expectRejected(
      [{ data: new Uint8Array(0), contentType: "image/jpeg" }],
      "photoEmpty",
    );
  });

  it(`超过 ${10}MB（JPEG 头 + 填充）：抛 photoTooLarge`, () => {
    const oversized = concat(
      JPEG_BYTES,
      new Uint8Array(MAX_JOB_PHOTO_BYTES - JPEG_BYTES.length + 1),
    );
    expectRejected(
      [oversized],
      "photoTooLarge",
      "photo must not exceed 10 MB",
    );
  });

  it(`恰好 MAX_JOB_PHOTO_BYTES（JPEG 头 + 填充）：通过`, () => {
    const exact = concat(
      JPEG_BYTES,
      new Uint8Array(MAX_JOB_PHOTO_BYTES - JPEG_BYTES.length),
    );
    expect(validateJobPhotos([exact])).toEqual([
      { data: exact, contentType: "image/jpeg" },
    ]);
  });

  it("MAX_JOB_PHOTO_BYTES 与 evidence-form 的 MAX_PHOTO_BYTES 同值（改的时候两边同步）", () => {
    expect(MAX_JOB_PHOTO_BYTES).toBe(MAX_PHOTO_BYTES);
    expect(MAX_JOB_PHOTO_BYTES).toBe(10 * 1024 * 1024);
  });
});

describe("validateJobPhotos 魔数（photoTypeInvalid）", () => {
  it.each([
    { label: "HEIC（iPhone 直传）", bytes: isobmffBytes(HEIC_BRANDS[0]) },
    { label: "GIF", bytes: GIF_BYTES },
    { label: "HTML 页面", bytes: HTML_BYTES },
    { label: "SVG", bytes: SVG_BYTES },
    { label: "纯文本", bytes: utf8("hello, not an image") },
  ])("$label：抛 photoTypeInvalid", ({ bytes }) => {
    expectRejected(
      [bytes],
      "photoTypeInvalid",
      "photo must be a JPEG, PNG or WebP image",
    );
  });

  it("contentType 谎报成 image/jpeg 也按魔数挡（对象形式）", () => {
    for (const bytes of [GIF_BYTES, HTML_BYTES, isobmffBytes(HEIC_BRANDS[0])]) {
      expectRejected(
        [{ data: bytes, contentType: "image/jpeg" }],
        "photoTypeInvalid",
      );
    }
  });
});

describe("validateJobPhotos 形状（photosInvalid）", () => {
  // nonStrings 里的 undefined 不在这批里：validateJobPhotos 对 undefined
  // 返回空数组（「不带 photos 照常发布」的口径），不是拒绝形态；作元素
  // 时（下面一批）才拒。
  const notArrays = nonStrings.filter((testCase) => testCase.value !== undefined);

  it.each(notArrays)("$label：photos 整体不是数组，抛 photosInvalid", ({ value }) => {
    expectRejected(
      value,
      "photosInvalid",
      "photos must be an array of job photo uploads",
    );
  });

  it.each(emptyAndLong)("$label：photos 整体不是数组，抛 photosInvalid", ({ value }) => {
    expectRejected(value, "photosInvalid");
  });

  it.each(nonStrings)("$label 作为照片元素：抛 photosInvalid", ({ value }) => {
    expectRejected([value], "photosInvalid");
  });

  it("稀疏数组的空洞当作非法元素：抛 photosInvalid，不当成合法照片放行（#2312 代理验收）", () => {
    // eslint-disable-next-line no-sparse-arrays
    expectRejected([,], "photosInvalid");
    expectRejected(new Array(2), "photosInvalid");
    // eslint-disable-next-line no-sparse-arrays
    expectRejected([JPEG_BYTES, , PNG_BYTES], "photosInvalid");
  });

  it("旧形式的字符串元素（photo-limits 的 legacy 形状）：拒成 photosInvalid，不放行、也不算 photoEmpty", () => {
    expectRejected([""], "photosInvalid");
    expectRejected(["a string is not byte data"], "photosInvalid");
  });
});

describe("JOB_PHOTO_CONTENT_TYPES", () => {
  it("只有 JPEG / PNG / WebP，不收 HEIC / HEIF（#1492 评论 Q4）", () => {
    expect([...JOB_PHOTO_CONTENT_TYPES].sort()).toEqual([
      "image/jpeg",
      "image/png",
      "image/webp",
    ]);
  });
});
