// evidence-form（#320）的解析契约：到场签到（photo + location.*）与
// 完工凭证（photos + note + location.*）。定位字段按
// app/test/malicious-inputs.ts 的类别逐类测（每类一个 it.each，#119 的
// 约定）；说明是自由文本（共用 form-text 规则）：空 / 纯空白 → required，
// 控制字符 → invalidCharacters，超长 → tooLong，斜杠 / 协议 / 非 ASCII
// 近形字符照常放行（#227）。定位是隐私数据：失败结果里只有固定错误码，
// 绝不带原始值（断言 toEqual 整个返回形状，多一个键都会红）。
// #555 起照片还带拍摄时间 photoCapturedAt（客户端 File.lastModified 的
// 毫秒串）：解析层只做形状判定，非法 / 个数不齐一律视同未提供，是否
// 拒绝由 Core 的窗口核对（#409）判。
import { describe, expect, it } from "vitest";

import {
  concat,
  GIF_BYTES,
  HTML_BYTES,
  isobmffBytes,
  JPEG_BYTES,
  PNG_BYTES,
  SVG_BYTES,
  utf8,
  WEBP_BYTES,
} from "../test/photo-bytes";
import {
  MAX_NOTE_LENGTH,
  MAX_PHOTOS,
  MAX_PHOTO_BYTES,
  parseCapturedAtField,
  parseCheckInForm,
  parseEvidenceForm,
} from "./evidence-form";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

/** 解析模块的 now：capturedAt 的合法样例都在它之前 24h 内。 */
const NOW = new Date("2027-01-10T08:00:00Z");
const VALID_LOCATION = {
  "location.lat": "-36.8485",
  "location.lng": "174.7633",
  "location.accuracyM": "25",
  "location.capturedAt": "2027-01-10T07:30:00Z",
} as const;
const LOCATION_FIELDS = Object.keys(
  VALID_LOCATION,
) as Array<keyof typeof VALID_LOCATION>;

function jpgBytes() {
  // ACC-015 起照片按魔数校验：占位字节过不了解析，夹具用真实 1×1 JPEG。
  return JPEG_BYTES;
}

function jpgFile(name = "a.jpg"): File {
  return new File([jpgBytes()], name, { type: "image/jpeg" });
}

function checkInForm(): FormData {
  const fd = new FormData();
  fd.append("photo", jpgFile("before.jpg"));
  return fd;
}

function evidenceForm(note = "Cleaned up, photos attached."): FormData {
  const fd = new FormData();
  fd.append("photos", jpgFile("done-1.jpg"));
  fd.append("note", note);
  return fd;
}

function setValidLocation(fd: FormData): FormData {
  for (const [name, value] of Object.entries(VALID_LOCATION)) {
    fd.set(name, value);
  }
  return fd;
}

describe("parseCheckInForm：合法输入", () => {
  it("ok：照片字节与魔数识别出的 contentType，没给定位 → location undefined", async () => {
    const result = await parseCheckInForm(checkInForm(), NOW);

    expect(result).toEqual({
      ok: true,
      input: {
        beforePhotos: [{ data: jpgBytes(), contentType: "image/jpeg" }],
      },
    });
  });

  it("多选 2 张：beforePhotos 整组按序返回（#408）", async () => {
    const fd = new FormData();
    fd.append("photo", jpgFile("before-1.jpg"));
    fd.append("photo", jpgFile("before-2.jpg"));

    const result = await parseCheckInForm(fd, NOW);

    expect(result).toEqual({
      ok: true,
      input: {
        beforePhotos: [
          { data: jpgBytes(), contentType: "image/jpeg" },
          { data: jpgBytes(), contentType: "image/jpeg" },
        ],
      },
    });
  });

  it("photoCapturedAt 按顺序解析进每张照片的 capturedAt（#555）", async () => {
    const fd = new FormData();
    fd.append("photo", jpgFile("before-1.jpg"));
    fd.append("photoCapturedAt", "1768000000000");
    fd.append("photo", jpgFile("before-2.jpg"));
    fd.append("photoCapturedAt", "1768000001000");

    const result = await parseCheckInForm(fd, NOW);

    expect(result).toEqual({
      ok: true,
      input: {
        beforePhotos: [
          {
            data: jpgBytes(),
            contentType: "image/jpeg",
            capturedAt: new Date(1768000000000),
          },
          {
            data: jpgBytes(),
            contentType: "image/jpeg",
            capturedAt: new Date(1768000001000),
          },
        ],
      },
    });
  });

  it("photoCapturedAt 个数与非空文件不一致 → 全部不带、仍是 ok（#555）", async () => {
    const fd = new FormData();
    fd.append("photo", jpgFile("before-1.jpg"));
    fd.append("photo", jpgFile("before-2.jpg"));
    fd.append("photoCapturedAt", "1768000000000");

    const result = await parseCheckInForm(fd, NOW);

    expect(result).toEqual({
      ok: true,
      input: {
        beforePhotos: [
          { data: jpgBytes(), contentType: "image/jpeg" },
          { data: jpgBytes(), contentType: "image/jpeg" },
        ],
      },
    });
  });

  it("空文件不计入对位：1 张非空 + 1 个空控件 + 1 个字段 → 挂到非空那张（#555）", async () => {
    const fd = new FormData();
    fd.append("photo", jpgFile("before-1.jpg"));
    fd.append("photo", new File([], "empty.jpg", { type: "image/jpeg" }));
    fd.append("photoCapturedAt", "1768000000000");

    const result = await parseCheckInForm(fd, NOW);

    expect(result).toEqual({
      ok: true,
      input: {
        beforePhotos: [
          {
            data: jpgBytes(),
            contentType: "image/jpeg",
            capturedAt: new Date(1768000000000),
          },
        ],
      },
    });
  });

  it("个数一致但某条不是纯数字 → 那张不带 capturedAt，其余照常挂（#555）", async () => {
    const fd = new FormData();
    fd.append("photo", jpgFile("before-1.jpg"));
    fd.append("photoCapturedAt", "1768000000000");
    fd.append("photo", jpgFile("before-2.jpg"));
    fd.append("photoCapturedAt", "2027-01-10T07:30:00Z");

    const result = await parseCheckInForm(fd, NOW);

    expect(result).toEqual({
      ok: true,
      input: {
        beforePhotos: [
          {
            data: jpgBytes(),
            contentType: "image/jpeg",
            capturedAt: new Date(1768000000000),
          },
          { data: jpgBytes(), contentType: "image/jpeg" },
        ],
      },
    });
  });

  it(`恰好 ${MAX_PHOTOS} 张：通过；第 ${MAX_PHOTOS + 1} 张 → tooMany（#408）`, async () => {
    const atLimit = new FormData();
    for (let i = 0; i < MAX_PHOTOS; i += 1) {
      atLimit.append("photo", jpgFile(`before-${i}.jpg`));
    }

    const okResult = await parseCheckInForm(atLimit, NOW);
    expect(okResult.ok).toBe(true);

    const over = atLimit;
    over.append("photo", jpgFile("before-11.jpg"));

    const result = await parseCheckInForm(over, NOW);
    expect(result).toEqual({ ok: false, fieldErrors: { photo: "tooMany" } });
  });

  it("定位四字段齐全：转成 GeoFix（capturedAt 的 ISO 字符串转 Date）", async () => {
    const result = await parseCheckInForm(setValidLocation(checkInForm()), NOW);

    expect(result).toEqual({
      ok: true,
      input: {
        beforePhotos: [{ data: jpgBytes(), contentType: "image/jpeg" }],
        location: {
          lat: -36.8485,
          lng: 174.7633,
          accuracyM: 25,
          capturedAt: new Date("2027-01-10T07:30:00Z"),
        },
      },
    });
  });

  it("capturedAt 用毫秒字符串（position.timestamp 直填）同样转成 Date", async () => {
    const fd = setValidLocation(checkInForm());
    fd.set("location.capturedAt", String(Date.parse("2027-01-10T07:30:00Z")));

    const result = await parseCheckInForm(fd, NOW);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.location?.capturedAt).toEqual(
        new Date("2027-01-10T07:30:00Z"),
      );
    }
  });

  it("location.* 是空串（浏览器隐藏字段没写值）→ 视为未提供定位", async () => {
    const fd = checkInForm();
    for (const name of Object.keys(VALID_LOCATION)) {
      fd.set(name, "");
    }

    const result = await parseCheckInForm(fd, NOW);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.location).toBeUndefined();
    }
  });

  it("只给了一部分定位字段（只有 lat）→ location 字段错误", async () => {
    const fd = checkInForm();
    fd.set("location.lat", "-36.8485");

    const result = await parseCheckInForm(fd, NOW);

    expect(result).toEqual({ ok: false, fieldErrors: { location: "invalid" } });
  });

  it("没选照片（photo 缺失）→ photo required", async () => {
    const result = await parseCheckInForm(new FormData(), NOW);

    expect(result).toEqual({ ok: false, fieldErrors: { photo: "required" } });
  });

  it("photo 是空文件（浏览器没选文件的空控件）→ 当没有照片，required", async () => {
    const fd = new FormData();
    fd.append("photo", new File([], "before.jpg", { type: "image/jpeg" }));

    const result = await parseCheckInForm(fd, NOW);

    expect(result).toEqual({ ok: false, fieldErrors: { photo: "required" } });
  });

  it("photo 超过 10 MB → photo tooLarge", async () => {
    const fd = new FormData();
    fd.append(
      "photo",
      new File([new Uint8Array(MAX_PHOTO_BYTES + 1)], "big.jpg", {
        type: "image/jpeg",
      }),
    );

    const result = await parseCheckInForm(fd, NOW);

    expect(result).toEqual({ ok: false, fieldErrors: { photo: "tooLarge" } });
  });
});

describe("parseCheckInForm：照片按魔数校验（ACC-015）", () => {
  it.each([
    { label: "纯文本", bytes: utf8("hello world, definitely not an image") },
    { label: "HTML", bytes: HTML_BYTES },
    { label: "SVG", bytes: SVG_BYTES },
    { label: "GIF（白名单外的图片）", bytes: GIF_BYTES },
    { label: "占位字节", bytes: new Uint8Array([1, 2, 3, 4]) },
    { label: "PNG 签名缺最后 1 字节", bytes: PNG_BYTES.subarray(0, 7) },
  ])(
    "$label + 伪装成 image/png → 400 photo notImage，不进 Core 命令",
    async ({ bytes }) => {
      const fd = new FormData();
      fd.append("photo", new File([bytes], "x.png", { type: "image/png" }));

      const result = await parseCheckInForm(fd, NOW);

      expect(result).toEqual({ ok: false, fieldErrors: { photo: "notImage" } });
    },
  );

  it.each([
    { label: "JPEG", bytes: JPEG_BYTES, expected: "image/jpeg" },
    { label: "PNG", bytes: PNG_BYTES, expected: "image/png" },
    { label: "WebP", bytes: WEBP_BYTES, expected: "image/webp" },
    { label: "HEIC", bytes: isobmffBytes("heic"), expected: "image/heic" },
    { label: "HEIF", bytes: isobmffBytes("mif1"), expected: "image/heif" },
  ])(
    "合法的 $label 照片照常通过，contentType 是魔数识别出的类型（不听客户端报的）",
    async ({ bytes, expected }) => {
      const fd = new FormData();
      fd.append(
        "photo",
        new File([bytes], "x.bin", { type: "application/octet-stream" }),
      );

      const result = await parseCheckInForm(fd, NOW);

      expect(result).toEqual({
        ok: true,
        input: { beforePhotos: [{ data: bytes, contentType: expected }] },
      });
    },
  );
});

describe("parseEvidenceForm：照片按魔数校验（ACC-015）", () => {
  it.each([
    { label: "纯文本", bytes: utf8("hello world, definitely not an image") },
    { label: "HTML", bytes: HTML_BYTES },
    { label: "SVG", bytes: SVG_BYTES },
    { label: "GIF（白名单外的图片）", bytes: GIF_BYTES },
    { label: "占位字节", bytes: new Uint8Array([1, 2, 3, 4]) },
  ])(
    "$label + 伪装成 image/png → 400 photo notImage，不进 Core 命令",
    async ({ bytes }) => {
      const fd = evidenceForm();
      fd.set("photos", new File([bytes], "x.png", { type: "image/png" }));

      const result = await parseEvidenceForm(fd, "en", NOW);

      expect(result).toEqual({ ok: false, fieldErrors: { photo: "notImage" } });
    },
  );

  it("PNG 签名缺最后 1 字节 → photo notImage（与签到同一判定）", async () => {
    const fd = evidenceForm();
    fd.set(
      "photos",
      new File([PNG_BYTES.subarray(0, 7)], "x.png", { type: "image/png" }),
    );

    const result = await parseEvidenceForm(fd, "en", NOW);

    expect(result).toEqual({ ok: false, fieldErrors: { photo: "notImage" } });
  });

  it.each([
    { label: "JPEG", bytes: JPEG_BYTES, expected: "image/jpeg" },
    { label: "PNG", bytes: PNG_BYTES, expected: "image/png" },
    { label: "WebP", bytes: WEBP_BYTES, expected: "image/webp" },
    { label: "HEIC", bytes: isobmffBytes("heic"), expected: "image/heic" },
    { label: "HEIF", bytes: isobmffBytes("mif1"), expected: "image/heif" },
  ])(
    "合法的 $label 照片照常通过，contentType 是魔数识别出的类型（不听客户端报的）",
    async ({ bytes, expected }) => {
      const fd = evidenceForm();
      fd.set(
        "photos",
        new File([bytes], "x.bin", { type: "application/octet-stream" }),
      );

      const result = await parseEvidenceForm(fd, "en", NOW);

      expect(result).toEqual({
        ok: true,
        input: {
          photos: [{ data: bytes, contentType: expected }],
          note: { text: "Cleaned up, photos attached.", lang: "en" },
        },
      });
    },
  );

  it("两张里只有一张认不出 → 整单 400 photo notImage", async () => {
    const fd = evidenceForm();
    fd.set("photos", new File([JPEG_BYTES], "ok.jpg", { type: "image/jpeg" }));
    fd.append(
      "photos",
      new File([utf8("not an image")], "bad.png", { type: "image/png" }),
    );

    const result = await parseEvidenceForm(fd, "en", NOW);

    expect(result).toEqual({ ok: false, fieldErrors: { photo: "notImage" } });
  });
});

describe("parseCheckInForm × 恶意输入用例集：location.* 一律字段错误", () => {
  // 每条用例分别放进四个 location 字段之一（其余三个保持合法值），
  // 期望都是同一个固定错误码，返回体里没有任何原始值。
  it.each(controlChars)("$label", async ({ value }) => {
    for (const field of LOCATION_FIELDS) {
      const fd = setValidLocation(checkInForm());
      fd.set(field, value);

      const result = await parseCheckInForm(fd, NOW);

      expect(result).toEqual({
        ok: false,
        fieldErrors: { location: "invalid" },
      });
    }
  });

  it.each(slashBackslash)("$label", async ({ value }) => {
    for (const field of LOCATION_FIELDS) {
      const fd = setValidLocation(checkInForm());
      fd.set(field, value);

      const result = await parseCheckInForm(fd, NOW);

      expect(result).toEqual({
        ok: false,
        fieldErrors: { location: "invalid" },
      });
    }
  });

  it.each(protocolAndAt)("$label", async ({ value }) => {
    for (const field of LOCATION_FIELDS) {
      const fd = setValidLocation(checkInForm());
      fd.set(field, value);

      const result = await parseCheckInForm(fd, NOW);

      expect(result).toEqual({
        ok: false,
        fieldErrors: { location: "invalid" },
      });
    }
  });

  it.each(nonAsciiLookalikes)("$label", async ({ value }) => {
    for (const field of LOCATION_FIELDS) {
      const fd = setValidLocation(checkInForm());
      fd.set(field, value);

      const result = await parseCheckInForm(fd, NOW);

      expect(result).toEqual({
        ok: false,
        fieldErrors: { location: "invalid" },
      });
    }
  });

  it.each(emptyAndLong)("$label", async ({ value }) => {
    for (const field of LOCATION_FIELDS) {
      const fd = setValidLocation(checkInForm());
      fd.set(field, value);

      const result = await parseCheckInForm(fd, NOW);

      expect(result).toEqual({
        ok: false,
        fieldErrors: { location: "invalid" },
      });
    }
  });

  // FormData 里能出现的非字符串只有 File（append 对数字等会强转成字符串，
  // Symbol 直接抛 TypeError）：用 File 代表这一类，覆盖「location.* 是
  // 文件」的篡改请求体。
  it.each(nonStrings)("$label（经 FormData 落成 File）", async () => {
    for (const field of LOCATION_FIELDS) {
      const fd = setValidLocation(checkInForm());
      fd.set(field, jpgFile("evil.jpg"));

      const result = await parseCheckInForm(fd, NOW);

      expect(result).toEqual({
        ok: false,
        fieldErrors: { location: "invalid" },
      });
    }
  });
});

describe("parseEvidenceForm：合法输入与边界", () => {
  it("ok：照片字节带魔数识别出的 contentType，说明 trim 后按内容识别语言包成 LocalizedText（验收标准 2）", async () => {
    const result = await parseEvidenceForm(
      evidenceForm("  All done, see photos.  "),
      "zh-CN",
      NOW,
    );

    expect(result).toEqual({
      ok: true,
      input: {
        photos: [{ data: jpgBytes(), contentType: "image/jpeg" }],
        // 英文说明按内容记 en，不随界面语言（UAT4 X1，#2806）。
        note: { text: "All done, see photos.", lang: "en" },
      },
    });
  });

  it("中文完工说明在英文界面下记 zh-CN（验收标准 2）", async () => {
    const result = await parseEvidenceForm(
      evidenceForm("已完工，水龙头更换完毕。"),
      "en",
      NOW,
    );

    expect(result).toEqual({
      ok: true,
      input: {
        photos: [{ data: jpgBytes(), contentType: "image/jpeg" }],
        note: { text: "已完工，水龙头更换完毕。", lang: "zh-CN" },
      },
    });
  });

  it("说明的换行与缩进保留（自由文本，与发布页描述同一规则）", async () => {
    const result = await parseEvidenceForm(
      evidenceForm("line one\n  line two\t"),
      "en",
      NOW,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.note.text).toBe("line one\n  line two");
    }
  });

  it("说明恰好 2000 字符：通过；2001 → tooLong", async () => {
    const atLimit = await parseEvidenceForm(
      evidenceForm("a".repeat(MAX_NOTE_LENGTH)),
      "en",
      NOW,
    );
    expect(atLimit.ok).toBe(true);

    const over = await parseEvidenceForm(
      evidenceForm("a".repeat(MAX_NOTE_LENGTH + 1)),
      "en",
      NOW,
    );
    expect(over).toEqual({ ok: false, fieldErrors: { note: "tooLong" } });
  });

  it(`恰好 ${MAX_PHOTOS} 张：通过；第 ${MAX_PHOTOS + 1} 张 → tooMany`, async () => {
    const atLimit = new FormData();
    for (let i = 0; i < MAX_PHOTOS; i += 1) {
      atLimit.append("photos", jpgFile(`done-${i}.jpg`));
    }
    atLimit.append("note", "All done.");

    const okResult = await parseEvidenceForm(atLimit, "en", NOW);
    expect(okResult.ok).toBe(true);

    const over = atLimit;
    over.append("photos", jpgFile("done-11.jpg"));

    const result = await parseEvidenceForm(over, "en", NOW);
    expect(result).toEqual({ ok: false, fieldErrors: { photo: "tooMany" } });
  });

  it("photoCapturedAt 按顺序解析进每张照片的 capturedAt（#555）", async () => {
    const fd = new FormData();
    fd.append("photos", jpgFile("done-1.jpg"));
    fd.append("photoCapturedAt", "1768000000000");
    fd.append("photos", jpgFile("done-2.jpg"));
    fd.append("photoCapturedAt", "1768000001000");
    fd.append("note", "All done.");

    const result = await parseEvidenceForm(fd, "en", NOW);

    expect(result).toEqual({
      ok: true,
      input: {
        photos: [
          {
            data: jpgBytes(),
            contentType: "image/jpeg",
            capturedAt: new Date(1768000000000),
          },
          {
            data: jpgBytes(),
            contentType: "image/jpeg",
            capturedAt: new Date(1768000001000),
          },
        ],
        note: { text: "All done.", lang: "en" },
      },
    });
  });

  it("photoCapturedAt 个数与非空文件不一致 → 全部不带、仍是 ok（#555）", async () => {
    const fd = new FormData();
    fd.append("photos", jpgFile("done-1.jpg"));
    fd.append("photos", jpgFile("done-2.jpg"));
    fd.append("photoCapturedAt", "1768000000000");
    fd.append("photoCapturedAt", "1768000001000");
    fd.append("photoCapturedAt", "1768000002000");
    fd.append("note", "All done.");

    const result = await parseEvidenceForm(fd, "en", NOW);

    expect(result).toEqual({
      ok: true,
      input: {
        photos: [
          { data: jpgBytes(), contentType: "image/jpeg" },
          { data: jpgBytes(), contentType: "image/jpeg" },
        ],
        note: { text: "All done.", lang: "en" },
      },
    });
  });

  it(`单张恰好 ${MAX_PHOTO_BYTES} 字节：通过；多 1 字节 → tooLarge`, async () => {
    const atLimit = new FormData();
    atLimit.append(
      "photos",
      // 上限那一档也要过魔数校验：PNG 头 + 0 填充到恰好 MAX_PHOTO_BYTES。
      new File([concat(PNG_BYTES, new Uint8Array(MAX_PHOTO_BYTES - PNG_BYTES.length))], "at-limit.png", {
        type: "image/png",
      }),
    );
    atLimit.append("note", "All done.");

    const okResult = await parseEvidenceForm(atLimit, "en", NOW);
    expect(okResult.ok).toBe(true);

    const over = new FormData();
    over.append(
      "photos",
      new File([new Uint8Array(MAX_PHOTO_BYTES + 1)], "over.jpg", {
        type: "image/jpeg",
      }),
    );
    over.append("note", "All done.");

    const result = await parseEvidenceForm(over, "en", NOW);
    expect(result).toEqual({ ok: false, fieldErrors: { photo: "tooLarge" } });
  });

  it("定位：ISO 与毫秒两种 capturedAt 都转成 Date，缺省为 undefined", async () => {
    const iso = await parseEvidenceForm(
      setValidLocation(evidenceForm()),
      "en",
      NOW,
    );
    expect(iso.ok).toBe(true);
    if (iso.ok) {
      expect(iso.input.location).toEqual({
        lat: -36.8485,
        lng: 174.7633,
        accuracyM: 25,
        capturedAt: new Date("2027-01-10T07:30:00Z"),
      });
    }

    const ms = setValidLocation(evidenceForm());
    ms.set("location.capturedAt", String(Date.parse("2027-01-10T07:30:00Z")));
    const msResult = await parseEvidenceForm(ms, "en", NOW);
    expect(msResult.ok).toBe(true);
    if (msResult.ok) {
      expect(msResult.input.location?.capturedAt).toEqual(
        new Date("2027-01-10T07:30:00Z"),
      );
    }
  });
});

describe("parseEvidenceForm：字段缺失与篡改", () => {
  it("一张照片都没选 → photo required", async () => {
    const fd = new FormData();
    fd.append("note", "All done.");

    const result = await parseEvidenceForm(fd, "en", NOW);

    expect(result).toEqual({ ok: false, fieldErrors: { photo: "required" } });
  });

  it("照片字段是字符串（篡改的请求体，不是 File）→ photo invalid", async () => {
    const fd = new FormData();
    fd.append("photos", "not-a-file");
    fd.append("note", "All done.");

    const result = await parseEvidenceForm(fd, "en", NOW);

    expect(result).toEqual({ ok: false, fieldErrors: { photo: "invalid" } });
  });

  it("说明为空或只有空白 → note required", async () => {
    for (const note of ["", "   "]) {
      const result = await parseEvidenceForm(evidenceForm(note), "en", NOW);

      expect(result).toEqual({ ok: false, fieldErrors: { note: "required" } });
    }
  });

  it("说明缺失（null）→ note required", async () => {
    const fd = new FormData();
    fd.append("photos", jpgFile("done-1.jpg"));

    const result = await parseEvidenceForm(fd, "en", NOW);

    expect(result).toEqual({ ok: false, fieldErrors: { note: "required" } });
  });

  it("说明含 NUL（TAB/LF/CR 之外的控制字符）→ note invalidCharacters", async () => {
    const result = await parseEvidenceForm(
      evidenceForm("done\u0000soon"),
      "en",
      NOW,
    );

    expect(result).toEqual({
      ok: false,
      fieldErrors: { note: "invalidCharacters" },
    });
  });
});

describe("parseEvidenceForm × 恶意输入用例集", () => {
  // 说明（note）是自由文本，与发布页描述同一判定（代拍板 A，见 #320 的
  // decided 评论）：只剩 TAB/LF/CR（纯空白）→ required；含 TAB/LF/CR
  // 之外的 C0 或 DEL → invalidCharacters；TAB/LF/CR 夹在文本中间是合法
  // 输入（上面「换行与缩进保留」已测）。写法照 publish-form.test.ts 对
  // description 的分区，不另抄一套。断言只落在 note 一个字段上、返回体
  // 不带原始值。
  const NOTE_FORBIDDEN_CHAR = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
  it.each(
    controlChars.filter(
      ({ value }) => value.trim() !== "" && NOTE_FORBIDDEN_CHAR.test(value),
    ),
  )("$label：说明 → note invalidCharacters", async ({ value }) => {
    const result = await parseEvidenceForm(evidenceForm(value), "en", NOW);

    expect(result).toEqual({
      ok: false,
      fieldErrors: { note: "invalidCharacters" },
    });
  });

  it.each(controlChars.filter(({ value }) => value.trim() === ""))(
    "$label：说明只剩空白 → note required",
    async ({ value }) => {
      const result = await parseEvidenceForm(evidenceForm(value), "en", NOW);

      expect(result).toEqual({
        ok: false,
        fieldErrors: { note: "required" },
      });
    },
  );

  it.each(emptyAndLong)("$label：说明 → note 字段错误", async ({ value }) => {
    const result = await parseEvidenceForm(evidenceForm(value), "en", NOW);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(Object.keys(result.fieldErrors)).toEqual(["note"]);
      expect(result.fieldErrors.note).toMatch(/required|tooLong/);
    }
  });

  // FormData 里能出现的非字符串只有 File：说明字段是文件 → 按空说明
  // 处理（required），与发布页 readPublishFormValues 同一约定。
  it.each(nonStrings)("$label（经 FormData 落成 File）：说明 → note required", async () => {
    const fd = evidenceForm();
    fd.set("note", jpgFile("evil.jpg"));

    const result = await parseEvidenceForm(fd, "en", NOW);

    expect(result).toEqual({ ok: false, fieldErrors: { note: "required" } });
  });

  // 斜杠 / 协议 / 非 ASCII 近形字符是合法的自由文本（#227 非 ASCII 放行，
  // 说明不是路径 / 号码字段）：照常提交，原文保留。
  it.each([...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes])(
    "$label：说明照常放行（自由文本）",
    async ({ value }) => {
      const result = await parseEvidenceForm(evidenceForm(value), "en", NOW);

      expect(result).toEqual({
        ok: true,
        input: {
          photos: [{ data: jpgBytes(), contentType: "image/jpeg" }],
          note: { text: value, lang: "en" },
        },
      });
    },
  );

  // location.*：与 parseCheckInForm 同一判定，这里同样逐类扫一遍。
  it.each(controlChars)("$label：location.* → location 字段错误", async ({ value }) => {
    for (const field of LOCATION_FIELDS) {
      const fd = setValidLocation(evidenceForm());
      fd.set(field, value);

      const result = await parseEvidenceForm(fd, "en", NOW);

      expect(result).toEqual({
        ok: false,
        fieldErrors: { location: "invalid" },
      });
    }
  });

  it.each([...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes, ...emptyAndLong])(
    "$label：location.* → location 字段错误",
    async ({ value }) => {
      for (const field of LOCATION_FIELDS) {
        const fd = setValidLocation(evidenceForm());
        fd.set(field, value);

        const result = await parseEvidenceForm(fd, "en", NOW);

        expect(result).toEqual({
          ok: false,
          fieldErrors: { location: "invalid" },
        });
      }
    },
  );

  it.each(nonStrings)("$label（经 FormData 落成 File）：location.* → location 字段错误", async () => {
    for (const field of LOCATION_FIELDS) {
      const fd = setValidLocation(evidenceForm());
      fd.set(field, jpgFile("evil.jpg"));

      const result = await parseEvidenceForm(fd, "en", NOW);

      expect(result).toEqual({
        ok: false,
        fieldErrors: { location: "invalid" },
      });
    }
  });
});

describe("parseCapturedAtField × 恶意输入用例集", () => {
  // #555：photoCapturedAt 是客户端隐藏字段（File.lastModified 的毫秒
  // 串），只认 1–15 位 ASCII 数字，其余一律 undefined（视同未提供拍摄
  // 时间，交给 Core 的窗口核对 #409），不抛错、不放行原值。
  it.each(controlChars)("$label：返回 undefined", ({ value }) => {
    expect(parseCapturedAtField(value)).toBeUndefined();
  });

  it.each(slashBackslash)("$label：返回 undefined", ({ value }) => {
    expect(parseCapturedAtField(value)).toBeUndefined();
  });

  it.each(protocolAndAt)("$label：返回 undefined", ({ value }) => {
    expect(parseCapturedAtField(value)).toBeUndefined();
  });

  it.each(nonAsciiLookalikes)("$label：返回 undefined", ({ value }) => {
    expect(parseCapturedAtField(value)).toBeUndefined();
  });

  // 全角数字是数字近形字符：Number() 会把它当数字解析，必须先挡非 ASCII。
  it.each(fullWidthDigits)("$label：返回 undefined", ({ value }) => {
    expect(parseCapturedAtField(value)).toBeUndefined();
  });

  it.each(emptyAndLong)("$label：返回 undefined", ({ value }) => {
    expect(parseCapturedAtField(value)).toBeUndefined();
  });

  // FormData 里能出现的非字符串只有 File；直传 unknown 也覆盖数字、数组
  // （只有一个合法值的数组会被强转放行）、Symbol（typeof 关卡先挡）。
  it.each(nonStrings)("$label：返回 undefined，不抛 TypeError", ({ value }) => {
    expect(parseCapturedAtField(value)).toBeUndefined();
  });

  it.each([
    { label: "负数 -1768000000000", value: "-1768000000000" },
    { label: "小数 1768000000000.5", value: "1768000000000.5" },
    { label: "16 位数字（超上限）", value: "1000000000000000" },
    { label: "带前导 +", value: "+1768000000000" },
    { label: "十六进制 0x10", value: "0x10" },
    { label: "科学计数 1e12", value: "1e12" },
    { label: "首尾空白 ' 1768000000000 '", value: " 1768000000000 " },
    { label: "下划线分隔 1_76", value: "1_76" },
  ])("$label：返回 undefined", ({ value }) => {
    expect(parseCapturedAtField(value)).toBeUndefined();
  });

  it("合法输入：1–15 位 ASCII 数字转 Date（两端与满 15 位）", () => {
    expect(parseCapturedAtField("0")).toEqual(new Date(0));
    expect(parseCapturedAtField(String(Date.parse("2027-01-10T07:30:00Z")))).toEqual(
      new Date("2027-01-10T07:30:00Z"),
    );
    expect(parseCapturedAtField("999999999999999")).toEqual(
      new Date(999999999999999),
    );
  });
});
