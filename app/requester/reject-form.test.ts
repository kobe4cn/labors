// 打回表单的解析（#768 拆 1，原 #990）× 共用恶意输入用例集：Core 的
// validateRejection 抛普通 Error，表单层必须先挡住它的每一条校验
//（空理由、超长、控制字符、0 张、超上限、字符串条目），否则路由的
// 冲突处理会原样重抛、用户看到 500。写法照 app/test/malicious-inputs.
// test.ts：每个校验一个 describe、每个类别一个 it.each。理由是打回
// 说明一类的单行文本：控制字符（含 TAB/LF/CR）全拒（parseStrictText），
// 反斜杠、`//` 开头、全角字符与中文是正常文本、照原样放行。
import { describe, expect, it } from "vitest";

import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import { MAX_PHOTOS } from "../core/photo-limits";
import { MAX_PHOTO_BYTES } from "../worker/evidence-form";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  GIF_BYTES,
  HTML_BYTES,
  isobmffBytes,
  JPEG_BYTES,
  PNG_BYTES,
  SVG_BYTES,
  utf8,
  WEBP_BYTES,
} from "../test/photo-bytes";
import { parseRejectForm } from "./reject-form";

/** 一张合法 jpg（与路由测试的照片夹具同一形状）。 */
function jpeg(bytes: Uint8Array<ArrayBuffer> = JPEG_BYTES): File {
  return new File([bytes], "a.jpg", { type: "image/jpeg" });
}

/** 打回表单：默认一张照片 + 指定理由（reason 传 null 表示不写该字段）。 */
function rejectForm(
  reason: string | File | null,
  photoCount = 1,
): FormData {
  const fd = new FormData();
  fd.append("intent", "reject");
  if (reason !== null) {
    fd.append("reason", reason);
  }
  for (let i = 0; i < photoCount; i += 1) {
    fd.append("photos", jpeg());
  }
  return fd;
}

type FieldErrors = { reason?: string; photo?: string };

/** 解析通过时的一张照片：字节 + 客户端 File.type（#1402）。 */
type RejectPhoto = { data: Uint8Array; contentType: string };

async function parseErrors(fd: FormData): Promise<FieldErrors> {
  const parsed = await parseRejectForm(fd);
  expect(parsed).toHaveProperty("ok", false);
  return (parsed as { ok: false; fieldErrors: FieldErrors }).fieldErrors;
}

describe("parseRejectForm × 恶意输入用例集（理由）", () => {
  it.each(controlChars)(
    "$label：400 reason invalidCharacters，不冒 Core 的普通 Error",
    async ({ value }) => {
      // 控制字符夹在正常文本中间（单独的空串另由 emptyAndLong 覆盖）。
      const fieldErrors = await parseErrors(rejectForm(`a${value}b`));
      expect(fieldErrors.reason).toBe("invalidCharacters");
    },
  );

  it.each(emptyAndLong)(
    "$label：400 reason（required / tooLong）",
    async ({ value }) => {
      const fieldErrors = await parseErrors(rejectForm(value));
      expect(fieldErrors.reason).toBe(
        value.trim() === "" ? "required" : "tooLong",
      );
    },
  );

  // nonStrings 在表单语境里是「reason 是 File（篡改）或缺失」：FormData
  // 的值只可能是字符串或 File，其余形态到不了解析层。
  it.each([
    { label: "reason 是 File（篡改的请求体）" },
    { label: "reason 缺失" },
  ])("$label：400 reason required", async ({ label }) => {
    const fd =
      label.startsWith("reason 是 File")
        ? rejectForm(new File([new Uint8Array([9])], "r.txt"))
        : rejectForm(null);
    const fieldErrors = await parseErrors(fd);
    expect(fieldErrors.reason).toBe("required");
  });

  // 反斜杠、`//` 开头、全角 / 近形斜杠与中文在理由里是正常文本：照原样
  // 放行（前两类取共用用例集，不在这里另抄一份）。
  it.each([
    ...slashBackslash,
    ...nonAsciiLookalikes,
    { label: "中文理由", value: "角落没打扫干净" },
  ])("$label：正常文本，照原样放行", async ({ value }) => {
    const parsed = await parseRejectForm(rejectForm(value));
    expect(parsed).toHaveProperty("ok", true);
    expect((parsed as { ok: true; reason: string }).reason).toBe(value);
  });
});

describe("parseRejectForm：照片字段（#768 拆 1）", () => {
  it(`超过 MAX_PHOTOS（${MAX_PHOTOS + 1} 张）：400 photo tooMany`, async () => {
    const fieldErrors = await parseErrors(rejectForm("Redo please", MAX_PHOTOS + 1));
    expect(fieldErrors.photo).toBe("tooMany");
  });

  it("0 张照片：400 photo required", async () => {
    const fieldErrors = await parseErrors(rejectForm("Redo please", 0));
    expect(fieldErrors.photo).toBe("required");
  });

  it(`单张超过 MAX_PHOTO_BYTES：400 photo tooLarge`, async () => {
    const fd = rejectForm("Redo please", 0);
    fd.append(
      "photos",
      jpeg(new Uint8Array(MAX_PHOTO_BYTES + 1)),
    );
    const fieldErrors = await parseErrors(fd);
    expect(fieldErrors.photo).toBe("tooLarge");
  });

  it("photos 条目是字符串（篡改的请求体）：400 photo invalid", async () => {
    const fd = rejectForm(null, 0);
    fd.append("reason", "Redo please");
    fd.append("photos", "not-a-file");
    const fieldErrors = await parseErrors(fd);
    expect(fieldErrors.photo).toBe("invalid");
  });

  it(`正好 ${MAX_REJECTION_REASON_LENGTH} 字的理由与一张照片：放行`, async () => {
    const parsed = await parseRejectForm(
      rejectForm("x".repeat(MAX_REJECTION_REASON_LENGTH)),
    );
    expect(parsed).toHaveProperty("ok", true);
    const photos = (parsed as { ok: true; photos: RejectPhoto[] }).photos;
    expect(photos).toHaveLength(1);
    expect(photos[0].contentType).toBe("image/jpeg");
  });

  // 照片的 contentType 改由魔数识别（ACC-015）：不再直通客户端 File.type。
  // 带魔数的字节照常通过、按字节定类型；认不出的字节（含伪装
  // Content-Type 的文本）整单 400 photo invalid。
  it.each([
    { label: "JPEG", bytes: JPEG_BYTES, expected: "image/jpeg" },
    { label: "PNG", bytes: PNG_BYTES, expected: "image/png" },
    { label: "WebP", bytes: WEBP_BYTES, expected: "image/webp" },
    { label: "HEIC", bytes: isobmffBytes("heic"), expected: "image/heic" },
  ])(
    "合法的 $label 照片照常通过，contentType 是魔数识别出的 $expected",
    async ({ bytes, expected }) => {
      const fd = rejectForm("Redo please", 0);
      fd.append(
        "photos",
        new File([bytes], "a.bin", { type: "application/octet-stream" }),
      );

      const parsed = await parseRejectForm(fd);

      expect(parsed).toHaveProperty("ok", true);
      const photos = (parsed as { ok: true; photos: RejectPhoto[] }).photos;
      expect(photos).toHaveLength(1);
      expect(photos[0].contentType).toBe(expected);
      expect(photos[0].data).toEqual(bytes);
    },
  );

  it.each([
    { label: "纯文本", bytes: utf8("hello world, definitely not an image") },
    { label: "HTML", bytes: HTML_BYTES },
    { label: "SVG", bytes: SVG_BYTES },
    { label: "GIF（白名单外的图片）", bytes: GIF_BYTES },
    { label: "占位字节", bytes: new Uint8Array([7, 7, 7]) },
  ])(
    "$label + 伪装成 image/png → 400 photo notImage，不进 Core 命令",
    async ({ bytes }) => {
      const fd = rejectForm("Redo please", 0);
      fd.append("photos", new File([bytes], "x.png", { type: "image/png" }));

      const parsed = await parseRejectForm(fd);

      expect(parsed).toEqual({
        ok: false,
        fieldErrors: { photo: "notImage" },
      });
    },
  );
});
