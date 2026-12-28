// Dispute 发起表单的解析（#1213，#430 拆 1/2）× 共用恶意输入用例集：
// Core 的 validateDisputeRaiseInput 抛普通 Error，路由的冲突处理会把
// 非冲突错误原样重抛（用户看到 500），所以它的每条校验都要在表单层先
// 挡住（空 / 超长 / 控制字符说明、超 5 张 / 单张超 10 MB / 字符串条目
// 照片）。写法照 app/requester/reject-form.test.ts：每个校验一个
// describe、每个类别一个 it.each。Dispute 说明可以分行写（#1328 /
// #1374）：LF、CRLF、单独的 CR 放行并统一存成 LF，TAB 与其余控制字符
// 照旧拒（parseFreeText 另挡 TAB）；反斜杠、`//` 开头、全角近形字符与
// 中文是正常正文、照原文放行（#657 decided）。表单与 Core
//（validateDisputeStatement）的规则必须一致。
import { describe, expect, it } from "vitest";

import { MAX_DISPUTE_PHOTOS } from "../core/dispute";
import { MAX_CLAIM_DESCRIPTION_LENGTH } from "../core/warranty-claim";
import { MAX_PHOTO_BYTES } from "./evidence-form";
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
import { parseDisputeForm, parseNoShowAppealForm } from "./dispute-form";

/** 一张合法 jpg（与路由测试的照片夹具同一形状）。 */
function jpeg(bytes: Uint8Array<ArrayBuffer> = JPEG_BYTES): File {
  return new File([bytes], "a.jpg", { type: "image/jpeg" });
}

/** Dispute 表单：说明默认合法（statement 传 null 表示不写该字段）。 */
function disputeForm(
  statement: string | File | null = "Not done as described.",
  photoCount = 0,
): FormData {
  const fd = new FormData();
  fd.append("intent", "raiseDispute");
  if (statement !== null) {
    fd.append("statement", statement);
  }
  for (let i = 0; i < photoCount; i += 1) {
    fd.append("photos", jpeg());
  }
  return fd;
}

type FieldErrors = {
  disputeStatement?: string;
  disputePhoto?: string;
};

async function parseErrors(fd: FormData): Promise<FieldErrors> {
  const parsed = await parseDisputeForm(fd, "en");
  expect(parsed).toHaveProperty("ok", false);
  return (parsed as { ok: false; fieldErrors: FieldErrors }).fieldErrors;
}

describe("parseDisputeForm × 恶意输入用例集（说明）", () => {
  // #1374：说明允许换行，controlChars 里含 LF / CR 的几条不再是「拒绝」
  // 的用例（换行按新规则在下面「说明可以分行」里断言）。按 value 过滤，
  // 并锁住过滤后仍有用例——全被滤掉时 it.each 会空过。
  const rejectedControlChars = controlChars.filter(
    ({ value }) => !/[\r\n]/.test(value),
  );
  it("controlChars 过滤掉含换行的用例后仍非空（否则下面的 it.each 空过）", () => {
    expect(rejectedControlChars.length).toBeGreaterThan(0);
    // 被滤掉的只是 LF / CR 那几条：TAB、NUL、VT、FF、DEL 都还在。
    expect(rejectedControlChars.map(({ value }) => value)).toContain("\u0000");
    expect(rejectedControlChars.map(({ value }) => value)).toContain("\t");
    expect(controlChars.length - rejectedControlChars.length).toBeGreaterThan(0);
  });
  it.each(rejectedControlChars)(
    "$label：400 disputeStatement invalidCharacters，不冒 Core 的普通 Error",
    async ({ value }) => {
      // 控制字符夹在正常文本中间（单独的空串另由 emptyAndLong 覆盖）。
      const fieldErrors = await parseErrors(disputeForm(`a${value}b`));
      expect(fieldErrors).toEqual({ disputeStatement: "invalidCharacters" });
    },
  );

  it.each(emptyAndLong)(
    "$label：400 disputeStatement（required / tooLong）",
    async ({ value }) => {
      const fieldErrors = await parseErrors(disputeForm(value));
      expect(fieldErrors.disputeStatement).toBe(
        value.trim() === "" ? "required" : "tooLong",
      );
    },
  );

  // nonStrings 在表单语境里是「statement 是 File（篡改）或缺失」：
  // FormData 的值只可能是字符串或 File，其余形态到不了解析层。
  it.each([
    { label: "statement 是 File（篡改的请求体）" },
    { label: "statement 缺失" },
  ])("$label：400 disputeStatement required", async ({ label }) => {
    const fd =
      label.startsWith("statement 是 File")
        ? disputeForm(new File([new Uint8Array([9])], "s.txt"))
        : disputeForm(null);
    const fieldErrors = await parseErrors(fd);
    expect(fieldErrors.disputeStatement).toBe("required");
  });

  // 反斜杠、`//` 开头、全角 / 近形斜杠与中文在 Dispute 说明里是正常
  // 正文（#657 decided：照原文保存、渲染时转义），照原样放行（前两类
  // 取共用用例集，不在这里另抄一份）。
  it.each([
    ...slashBackslash,
    ...nonAsciiLookalikes,
    { label: "中文说明", value: "角落没打扫干净，要求重做" },
  ])("$label：正常正文，照原样放行", async ({ value }) => {
    const parsed = await parseDisputeForm(disputeForm(value), "en");
    expect(parsed).toHaveProperty("ok", true);
    expect(
      (parsed as { ok: true; value: { statement: { text: string } } }).value
        .statement.text,
    ).toBe(value);
  });
});

describe("parseDisputeForm：说明可以分行（#1374，#1328 拆 1/2）", () => {
  const okStatement = (text: string) => ({
    ok: true,
    value: { statement: { text, lang: "en" }, photos: [] },
  });

  it.each([
    { label: "中间一个 LF", value: "a\nb", expected: "a\nb" },
    {
      label: "空行分段",
      value: "First point.\n\nSecond point.",
      expected: "First point.\n\nSecond point.",
    },
    { label: "CRLF", value: "a\r\nb", expected: "a\nb" },
    { label: "单独的 CR", value: "a\rb", expected: "a\nb" },
    {
      label: "CRLF 与 CR 混在多行里",
      value: "a\r\nb\rc\r\n",
      expected: "a\nb\nc",
    },
    {
      label: "首尾的空白和换行",
      value: " \r\nline one\nline two\r\n ",
      expected: "line one\nline two",
    },
  ])("$label：放行，换行统一存成 LF（首尾空白照旧 trim）", async ({
    value,
    expected,
  }) => {
    const parsed = await parseDisputeForm(disputeForm(value), "en");
    expect(parsed).toEqual(okStatement(expected));
  });

  it(`浏览器提交的 ${MAX_CLAIM_DESCRIPTION_LENGTH + 1} 个码元（${
    MAX_CLAIM_DESCRIPTION_LENGTH - 2
  } 字 + CRLF + 1 字）：归一后正好 ${MAX_CLAIM_DESCRIPTION_LENGTH}，不算超长`, async () => {
    const head = "x".repeat(MAX_CLAIM_DESCRIPTION_LENGTH - 2);
    const parsed = await parseDisputeForm(
      disputeForm(`${head}\r\ny`),
      "en",
    );
    expect(parsed).toEqual(okStatement(`${head}\ny`));
  });

  it(`归一后超过 ${MAX_CLAIM_DESCRIPTION_LENGTH} 字：400 disputeStatement tooLong（上限没放宽）`, async () => {
    // 499 字 + CRLF + 1 字：原始 502 个码元，归一后 501 个。
    const fieldErrors = await parseErrors(
      disputeForm(`${"x".repeat(499)}\r\nx`),
    );
    expect(fieldErrors).toEqual({ disputeStatement: "tooLong" });
  });

  it.each([
    { label: "NUL 夹在文本里 a<NUL>b", value: "a\u0000b" },
    { label: "NUL 夹在两行之间 a<NUL>b\nc", value: "a\u0000b\nc" },
    { label: "TAB 夹在文本里 a<TAB>b", value: "a\tb" },
    { label: "行首缩进的 TAB \tline", value: "\tline" },
    { label: "TAB 夹在两行之间 a\n<TAB>b", value: "a\n\tb" },
  ])("$label：仍拒绝，400 disputeStatement invalidCharacters", async ({ value }) => {
    const fieldErrors = await parseErrors(disputeForm(value));
    expect(fieldErrors).toEqual({ disputeStatement: "invalidCharacters" });
  });

  it.each([
    { label: "只有 LF", value: "\n" },
    { label: "只有两个 LF", value: "\n\n" },
    { label: "只有 CRLF", value: "\r\n" },
    { label: "只有 CR", value: "\r" },
    { label: "空白夹着 CRLF", value: " \r\n " },
    { label: "几行都只有空格和 TAB", value: " \n \n\t\n " },
  ])("$label：只有空白和换行，400 disputeStatement required", async ({ value }) => {
    const fieldErrors = await parseErrors(disputeForm(value));
    expect(fieldErrors).toEqual({ disputeStatement: "required" });
  });
});

describe("parseDisputeForm：照片字段（#1213，#430 拆 1/2）", () => {
  it(`超过 MAX_DISPUTE_PHOTOS（${MAX_DISPUTE_PHOTOS + 1} 张）：400 disputePhoto tooMany`, async () => {
    const fieldErrors = await parseErrors(
      disputeForm("Not done.", MAX_DISPUTE_PHOTOS + 1),
    );
    expect(fieldErrors.disputePhoto).toBe("tooMany");
  });

  it(`单张超过 MAX_PHOTO_BYTES：400 disputePhoto tooLarge`, async () => {
    const fd = disputeForm("Not done.", 0);
    fd.append("photos", jpeg(new Uint8Array(MAX_PHOTO_BYTES + 1)));
    const errors = await parseErrors(fd);
    expect(errors.disputePhoto).toBe("tooLarge");
  });

  it("photos 条目是字符串（篡改的请求体）：400 disputePhoto invalid", async () => {
    const fd = disputeForm("Not done.", 0);
    fd.append("photos", "not-a-file");
    const fieldErrors = await parseErrors(fd);
    expect(fieldErrors.disputePhoto).toBe("invalid");
  });

  it("0 张照片：放行，photos 是空数组（Dispute 允许 0 张，#657 decided）", async () => {
    const parsed = await parseDisputeForm(disputeForm("Not done.", 0), "en");
    expect(parsed).toHaveProperty("ok", true);
    expect(
      (parsed as { ok: true; value: { photos: unknown[] } }).value.photos,
    ).toEqual([]);
  });

  it(`1 张照片：放行，photos 带字节与魔数识别出的 contentType`, async () => {
    const parsed = await parseDisputeForm(disputeForm("Not done.", 1), "en");
    expect(parsed).toHaveProperty("ok", true);
    const photos = (
      parsed as {
        ok: true;
        value: { photos: Array<{ data: Uint8Array; contentType: string }> };
      }
    ).value.photos;
    expect(photos).toHaveLength(1);
    expect(photos[0]!.contentType).toBe("image/jpeg");
    expect(photos[0]!.data).toEqual(JPEG_BYTES);
  });

  it(`正好 ${MAX_DISPUTE_PHOTOS} 张照片：放行`, async () => {
    const parsed = await parseDisputeForm(
      disputeForm("Not done.", MAX_DISPUTE_PHOTOS),
      "en",
    );
    expect(parsed).toHaveProperty("ok", true);
    expect(
      (parsed as { ok: true; value: { photos: unknown[] } }).value.photos,
    ).toHaveLength(MAX_DISPUTE_PHOTOS);
  });
});

describe("parseDisputeForm：照片按魔数校验（ACC-015）", () => {
  it.each([
    { label: "纯文本", bytes: utf8("hello world, definitely not an image") },
    { label: "HTML", bytes: HTML_BYTES },
    { label: "SVG", bytes: SVG_BYTES },
    { label: "GIF（白名单外的图片）", bytes: GIF_BYTES },
    { label: "占位字节", bytes: new Uint8Array([1, 2, 3]) },
  ])(
    "$label + 伪装成 image/png → 400 disputePhoto notImage，不进 Core 命令",
    async ({ bytes }) => {
      const fd = disputeForm("Not done.", 0);
      fd.append("photos", new File([bytes], "x.png", { type: "image/png" }));

      const fieldErrors = await parseErrors(fd);

      expect(fieldErrors).toEqual({ disputePhoto: "notImage" });
    },
  );

  it("两张里只有一张认不出 → 整单 400 disputePhoto notImage", async () => {
    const fd = disputeForm("Not done.", 0);
    fd.append("photos", jpeg());
    fd.append(
      "photos",
      new File([utf8("not an image")], "bad.png", { type: "image/png" }),
    );

    const fieldErrors = await parseErrors(fd);

    expect(fieldErrors).toEqual({ disputePhoto: "notImage" });
  });

  it.each([
    { label: "PNG", bytes: PNG_BYTES, expected: "image/png" },
    { label: "WebP", bytes: WEBP_BYTES, expected: "image/webp" },
    { label: "HEIF", bytes: isobmffBytes("mif1"), expected: "image/heif" },
  ])(
    "合法的 $label 辅证照片照常通过，contentType 是魔数识别出的 $expected",
    async ({ bytes, expected }) => {
      const fd = disputeForm("Not done.", 0);
      fd.append(
        "photos",
        new File([bytes], "x.bin", { type: "application/octet-stream" }),
      );

      const parsed = await parseDisputeForm(fd, "en");

      expect(parsed).toHaveProperty("ok", true);
      const photos = (
        parsed as {
          ok: true;
          value: { photos: Array<{ data: Uint8Array; contentType: string }> };
        }
      ).value.photos;
      expect(photos).toHaveLength(1);
      expect(photos[0]!.contentType).toBe(expected);
      expect(photos[0]!.data).toEqual(bytes);
    },
  );
});

describe("parseDisputeForm：说明入库值", () => {  it(`正好 ${MAX_CLAIM_DESCRIPTION_LENGTH} 字的说明：放行`, async () => {
    const parsed = await parseDisputeForm(
      disputeForm("x".repeat(MAX_CLAIM_DESCRIPTION_LENGTH)),
      "en",
    );
    expect(parsed).toHaveProperty("ok", true);
    const value = (
      parsed as { ok: true; value: { statement: { text: string; lang: string } } }
    ).value;
    expect(value.statement.text).toHaveLength(MAX_CLAIM_DESCRIPTION_LENGTH);
    expect(value.statement.lang).toBe("en");
  });

  it(`超过 ${MAX_CLAIM_DESCRIPTION_LENGTH} 字（emptyAndLong 之外再锁一档）：400 tooLong`, async () => {
    const fieldErrors = await parseErrors(
      disputeForm("x".repeat(MAX_CLAIM_DESCRIPTION_LENGTH + 1)),
    );
    expect(fieldErrors.disputeStatement).toBe("tooLong");
  });
});

// No-show 申诉表单（#2622）：只收说明、不收照片，说明的文本规则与
// Dispute 发起同一套（parseDisputeStatementText）。Core 的
// validateDisputeStatement 抛普通 Error，表单层不先挡的话路由的冲突
// 处理会把它原样重抛（用户看到 500）；TAB 尤其要在表单层拦下——
// parseFreeText 连 TAB 一起放行，不拦会穿过表单层冒到核心层。
describe("parseNoShowAppealForm × 恶意输入用例集（说明）", () => {
  /** 申诉表单：说明默认合法（statement 传 null 表示不写该字段）。 */
  function appealForm(
    statement: string | File | null = "I was there on time.",
  ): FormData {
    const fd = new FormData();
    fd.append("intent", "raiseNoShowAppeal");
    if (statement !== null) {
      fd.append("noShowAppealStatement", statement);
    }
    return fd;
  }

  async function appealErrors(fd: FormData): Promise<{
    noShowAppealStatement?: string;
  }> {
    const parsed = parseNoShowAppealForm(fd, "en");
    expect(parsed).toHaveProperty("ok", false);
    return (
      parsed as { ok: false; fieldErrors: { noShowAppealStatement?: string } }
    ).fieldErrors;
  }

  // 与 parseDisputeForm 相同：含 LF / CR 的用例由「说明可以分行」覆盖。
  const rejectedControlChars = controlChars.filter(
    ({ value }) => !/[\r\n]/.test(value),
  );
  it("controlChars 过滤掉含换行的用例后仍非空（否则下面的 it.each 空过）", () => {
    expect(rejectedControlChars.length).toBeGreaterThan(0);
    expect(rejectedControlChars.map(({ value }) => value)).toContain("\u0000");
    // TAB 必须还在：表单层不拦它就会冒到核心层成 500（#2619 验收提醒）。
    expect(rejectedControlChars.map(({ value }) => value)).toContain("\t");
    expect(controlChars.length - rejectedControlChars.length).toBeGreaterThan(0);
  });

  it.each(rejectedControlChars)(
    "$label：400 noShowAppealStatement invalidCharacters，不冒 Core 的普通 Error",
    async ({ value }) => {
      // 控制字符夹在正常文本中间（单独的空串另由 emptyAndLong 覆盖）。
      const fieldErrors = await appealErrors(appealForm(`a${value}b`));
      expect(fieldErrors).toEqual({
        noShowAppealStatement: "invalidCharacters",
      });
    },
  );

  it.each(emptyAndLong)(
    "$label：400 noShowAppealStatement（required / tooLong）",
    async ({ value }) => {
      const fieldErrors = await appealErrors(appealForm(value));
      expect(fieldErrors.noShowAppealStatement).toBe(
        value.trim() === "" ? "required" : "tooLong",
      );
    },
  );

  // nonStrings 在表单语境里是「字段是 File（篡改）或缺失」：FormData 的
  // 值只可能是字符串或 File，其余形态到不了解析层。
  it.each([
    { label: "statement 是 File（篡改的请求体）" },
    { label: "statement 缺失" },
  ])("$label：400 noShowAppealStatement required", async ({ label }) => {
    const fd =
      label.startsWith("statement 是 File")
        ? appealForm(new File([new Uint8Array([9])], "s.txt"))
        : appealForm(null);
    const fieldErrors = await appealErrors(fd);
    expect(fieldErrors.noShowAppealStatement).toBe("required");
  });

  // 反斜杠、`//` 开头、全角 / 近形斜杠与中文是正常正文（#657 decided：
  // 照原文保存、渲染时转义），照原样放行（取共用用例集，不另抄一份）。
  it.each([
    ...slashBackslash,
    ...nonAsciiLookalikes,
    { label: "中文说明", value: "我 8 点就到了，签到一直失败" },
  ])("$label：正常正文，照原样放行", ({ value }) => {
    const parsed = parseNoShowAppealForm(appealForm(value), "en");
    expect(parsed).toEqual({
      ok: true,
      value: { statement: { text: value, lang: "en" } },
    });
  });
});

describe("parseNoShowAppealForm：说明可以分行、上限与照片字段", () => {
  function appealForm(statement: string): FormData {
    const fd = new FormData();
    fd.append("intent", "raiseNoShowAppeal");
    fd.append("noShowAppealStatement", statement);
    return fd;
  }

  it.each([
    { label: "中间一个 LF", value: "a\nb", expected: "a\nb" },
    { label: "CRLF", value: "a\r\nb", expected: "a\nb" },
    { label: "单独的 CR", value: "a\rb", expected: "a\nb" },
    {
      label: "首尾的空白和换行",
      value: " \r\nI was here\nbut it failed\r\n ",
      expected: "I was here\nbut it failed",
    },
  ])("$label：放行，换行统一存成 LF（首尾空白照旧 trim）", ({
    value,
    expected,
  }) => {
    expect(parseNoShowAppealForm(appealForm(value), "en")).toEqual({
      ok: true,
      value: { statement: { text: expected, lang: "en" } },
    });
  });

  it(`正好 ${MAX_CLAIM_DESCRIPTION_LENGTH} 字：放行；超过一档：400 tooLong`, () => {
    expect(
      parseNoShowAppealForm(
        appealForm("x".repeat(MAX_CLAIM_DESCRIPTION_LENGTH)),
        "en",
      ),
    ).toHaveProperty("ok", true);
    const parsed = parseNoShowAppealForm(
      appealForm("x".repeat(MAX_CLAIM_DESCRIPTION_LENGTH + 1)),
      "en",
    );
    expect(parsed).toEqual({
      ok: false,
      fieldErrors: { noShowAppealStatement: "tooLong" },
    });
  });

  it.each([
    { label: "TAB 夹在文本里 a<TAB>b", value: "a\tb" },
    { label: "行首缩进的 TAB \tline", value: "\tline" },
    { label: "NUL 夹在文本里 a<NUL>b", value: "a\u0000b" },
    { label: "NUL 夹在两行之间 a<NUL>b\nc", value: "a\u0000b\nc" },
  ])("$label：仍拒绝，400 noShowAppealStatement invalidCharacters", ({
    value,
  }) => {
    expect(parseNoShowAppealForm(appealForm(value), "en")).toEqual({
      ok: false,
      fieldErrors: { noShowAppealStatement: "invalidCharacters" },
    });
  });

  it("表单里的 photos 字段（篡改的请求体）：不收、照常放行，value 里没有照片", () => {
    const fd = appealForm("I was here.");
    fd.append("photos", new File([new Uint8Array([1])], "a.jpg"));
    expect(parseNoShowAppealForm(fd, "en")).toEqual({
      ok: true,
      value: { statement: { text: "I was here.", lang: "en" } },
    });
  });
});
