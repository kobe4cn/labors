// parseIdentityForm（#2542）：合法输入解析出四个字段；照片的三种错误
// （缺失 / 过大 / 不是图片）分别落到证件照与自拍；多处出错一次全部返回；
// 错误结果只带错误码，不回显提交值。证件类型与有效期的恶意输入见
// app/test/malicious-inputs.test.ts。
import { describe, expect, it } from "vitest";

import { MAX_PHOTO_BYTES } from "./evidence-form";
import { parseIdentityForm } from "./identity-form";

const NOW = new Date("2026-12-11T05:00:00Z"); // NZ 2026-12-11

function jpg(bytes: Uint8Array<ArrayBuffer> = new Uint8Array([1, 2, 3]), name = "a.jpg"): File {
  return new File([bytes], name, { type: "image/jpeg" });
}

function validForm(overrides: Record<string, FormDataEntryValue | null> = {}): FormData {
  const fields: Record<string, FormDataEntryValue | null> = {
    documentType: "nz_driver_licence",
    expiresOn: "2030-05-01",
    idPhoto: jpg(new Uint8Array([1, 2, 3])),
    selfie: new File([new Uint8Array([4, 5])], "me.png", { type: "image/png" }),
    ...overrides,
  };
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null) fd.append(key, value);
  }
  return fd;
}

describe("parseIdentityForm", () => {
  it("合法输入：返回证件类型、有效期原文与两张照片的字节和 content-type", async () => {
    const result = await parseIdentityForm(validForm(), NOW);

    expect(result).toEqual({
      ok: true,
      value: {
        documentType: "nz_driver_licence",
        expiresOn: "2030-05-01",
        idPhoto: { data: new Uint8Array([1, 2, 3]), contentType: "image/jpeg" },
        selfie: { data: new Uint8Array([4, 5]), contentType: "image/png" },
      },
    });
  });

  it("护照也合法", async () => {
    const result = await parseIdentityForm(validForm({ documentType: "passport" }), NOW);

    expect(result.ok).toBe(true);
  });

  it.each([
    ["缺字段", null],
    ["字符串条目", "not-a-file"],
    ["空文件", jpg(new Uint8Array(0))],
  ])("照片%s：证件照 idPhotoMissing、自拍 selfieMissing", async (_label, entry) => {
    const result = await parseIdentityForm(validForm({ idPhoto: entry, selfie: entry }), NOW);

    expect(result).toEqual({
      ok: false,
      errors: { idPhoto: "idPhotoMissing", selfie: "selfieMissing" },
    });
  });

  it("照片过大（> MAX_PHOTO_BYTES）：photoTooLarge；正好上限可以通过", async () => {
    const big = jpg(new Uint8Array(MAX_PHOTO_BYTES + 1));
    const tooLarge = await parseIdentityForm(validForm({ idPhoto: big, selfie: big }), NOW);
    expect(tooLarge).toEqual({
      ok: false,
      errors: { idPhoto: "photoTooLarge", selfie: "photoTooLarge" },
    });

    const edge = jpg(new Uint8Array(MAX_PHOTO_BYTES));
    expect((await parseIdentityForm(validForm({ idPhoto: edge }), NOW)).ok).toBe(true);
  });

  it.each([
    ["text/html", "a.html"],
    ["image/svg+xml", "a.svg"],
    ["", "a.bin"],
  ])("照片类型 %s：notImage", async (type, name) => {
    const file = new File([new Uint8Array([1])], name, { type });

    const result = await parseIdentityForm(validForm({ idPhoto: file, selfie: file }), NOW);

    expect(result).toEqual({ ok: false, errors: { idPhoto: "notImage", selfie: "notImage" } });
  });

  it("证件类型与有效期非法：documentTypeInvalid、expiresOnInvalid", async () => {
    const result = await parseIdentityForm(
      validForm({ documentType: "national_id", expiresOn: "2026-12-11" }),
      NOW,
    );

    expect(result).toEqual({
      ok: false,
      errors: { documentType: "documentTypeInvalid", expiresOn: "expiresOnInvalid" },
    });
  });

  it("只有一处出错时只报那一处，其余字段不报错", async () => {
    const result = await parseIdentityForm(validForm({ selfie: null }), NOW);

    expect(result).toEqual({ ok: false, errors: { selfie: "selfieMissing" } });
  });

  it("全部缺失：四个字段一次全部报错，错误里不含任何提交值", async () => {
    const fd = new FormData();
    fd.append("documentType", "secret-doc<script>");

    const result = await parseIdentityForm(fd, NOW);

    expect(result).toEqual({
      ok: false,
      errors: {
        documentType: "documentTypeInvalid",
        expiresOn: "expiresOnInvalid",
        idPhoto: "idPhotoMissing",
        selfie: "selfieMissing",
      },
    });
    expect(JSON.stringify(result)).not.toContain("secret-doc");
  });
});
