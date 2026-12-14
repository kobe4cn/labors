// Dispute 发起表单的解析（#1213，#430 拆 1/2）× 共用恶意输入用例集：
// Core 的 validateDisputeRaiseInput 抛普通 Error，路由的冲突处理会把
// 非冲突错误原样重抛（用户看到 500），所以它的每条校验都要在表单层先
// 挡住（空 / 超长 / 控制字符说明、超 5 张 / 单张超 10 MB / 字符串条目
// 照片）。写法照 app/requester/reject-form.test.ts：每个校验一个
// describe、每个类别一个 it.each。Dispute 说明与打回理由同一档单行
// 文本：控制字符（含 TAB/LF/CR）全拒（parseStrictText），反斜杠、
// `//` 开头、全角近形字符与中文是正常正文、照原文放行（#657 decided）。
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
import { parseDisputeForm } from "./dispute-form";

/** 一张合法 jpg（与路由测试的照片夹具同一形状）。 */
function jpeg(bytes: Uint8Array<ArrayBuffer> = new Uint8Array([1, 2, 3])): File {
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
    fd.append("photos", jpeg(new Uint8Array([i + 1])));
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
  it.each(controlChars)(
    "$label：400 disputeStatement invalidCharacters，不冒 Core 的普通 Error",
    async ({ value }) => {
      // 控制字符夹在正常文本中间（单独的空串另由 emptyAndLong 覆盖）。
      const fieldErrors = await parseErrors(disputeForm(`a${value}b`));
      expect(fieldErrors.disputeStatement).toBe("invalidCharacters");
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

  it(`1 张照片：放行，photos 带字节与 contentType`, async () => {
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
    expect(Array.from(photos[0]!.data)).toEqual([1]);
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

describe("parseDisputeForm：说明入库值", () => {
  it(`正好 ${MAX_CLAIM_DESCRIPTION_LENGTH} 字的说明：放行`, async () => {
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
