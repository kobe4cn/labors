// parseIdentityForm（#2542；工作权利字段 #2753）：合法输入解析出全部
// 字段；照片的三种错误（缺失 / 过大 / 不是图片）分别落到证件照、自拍
// 与工作权利证明；多处出错一次全部返回；错误结果只带错误码，不回显
// 提交值。证件类型、有效期与工作权利 / 签发国的恶意输入见
// app/test/malicious-inputs.test.ts。
import { describe, expect, it } from "vitest";

import { MAX_PHOTO_BYTES } from "./evidence-form";
import { parseIdentityForm } from "./identity-form";

const NOW = new Date("2026-12-11T05:00:00Z"); // NZ 2026-12-11

// 带真魔数的字节（#3321：照片按魔数判定，不看声明的 MIME）。
const JPEG_MAGIC = [0xff, 0xd8, 0xff, 0xe0];
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const ID_BYTES = new Uint8Array([...JPEG_MAGIC, 1, 2, 3]);
const PROOF_BYTES = new Uint8Array([...JPEG_MAGIC, 6, 7]);
const SELFIE_BYTES = new Uint8Array([...PNG_MAGIC, 4, 5]);
const HTML_BYTES = new TextEncoder().encode("<html><script>alert(1)</script></html>");

/** 指定大小、开头是 JPEG 魔数的字节（大小边界用例）。 */
function jpegOfSize(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  bytes.set(JPEG_MAGIC);
  return bytes;
}

function jpg(bytes: Uint8Array<ArrayBuffer> = ID_BYTES, name = "a.jpg"): File {
  return new File([bytes], name, { type: "image/jpeg" });
}

function validForm(overrides: Record<string, FormDataEntryValue | null> = {}): FormData {
  const fields: Record<string, FormDataEntryValue | null> = {
    documentType: "nz_driver_licence",
    expiresOn: "2030-05-01",
    workRightsType: "citizen",
    workRightsProof: jpg(PROOF_BYTES, "proof.jpg"),
    idPhoto: jpg(ID_BYTES),
    selfie: new File([SELFIE_BYTES], "me.png", { type: "image/png" }),
    ...overrides,
  };
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null) fd.append(key, value);
  }
  return fd;
}

describe("parseIdentityForm", () => {
  it("合法输入：返回证件类型、有效期、工作权利类型与照片的字节和 content-type", async () => {
    const result = await parseIdentityForm(validForm(), NOW);

    expect(result).toEqual({
      ok: true,
      value: {
        documentType: "nz_driver_licence",
        expiresOn: "2030-05-01",
        workRightsType: "citizen",
        workRightsProof: { data: PROOF_BYTES, contentType: "image/jpeg" },
        idPhoto: { data: ID_BYTES, contentType: "image/jpeg" },
        selfie: { data: SELFIE_BYTES, contentType: "image/png" },
      },
    });
  });

  it("护照也合法（带签发国）", async () => {
    const result = await parseIdentityForm(
      validForm({ documentType: "passport", passportCountry: "nz" }),
      NOW,
    );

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
    const big = jpg(jpegOfSize(MAX_PHOTO_BYTES + 1));
    const tooLarge = await parseIdentityForm(validForm({ idPhoto: big, selfie: big }), NOW);
    expect(tooLarge).toEqual({
      ok: false,
      errors: { idPhoto: "photoTooLarge", selfie: "photoTooLarge" },
    });

    const edge = jpg(jpegOfSize(MAX_PHOTO_BYTES));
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

  it.each([
    ["image/jpeg", "a.jpg"],
    ["image/png", "a.png"],
  ])("伪造 MIME（声明 %s、内容是 HTML 字节）：证件照、自拍、工作权利证明各报 notImage（#3321）", async (type, name) => {
    const fake = () => new File([HTML_BYTES], name, { type });

    const result = await parseIdentityForm(
      validForm({ idPhoto: fake(), selfie: fake(), workRightsProof: fake() }),
      NOW,
    );

    expect(result).toEqual({
      ok: false,
      errors: { idPhoto: "notImage", selfie: "notImage", workRightsProof: "notImage" },
    });
  });

  it("声明 image/jpeg 但字节是 GIF（白名单外图片）：notImage", async () => {
    const gif = new File([new TextEncoder().encode("GIF89a\u0001\u0000")], "a.jpg", { type: "image/jpeg" });

    const result = await parseIdentityForm(validForm({ idPhoto: gif }), NOW);

    expect(result).toEqual({ ok: false, errors: { idPhoto: "notImage" } });
  });

  it("真 PNG 声明成 image/jpeg：通过，contentType 按字节为 image/png（#3321）", async () => {
    const result = await parseIdentityForm(
      validForm({ idPhoto: new File([SELFIE_BYTES], "a.jpg", { type: "image/jpeg" }) }),
      NOW,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.idPhoto).toEqual({ data: SELFIE_BYTES, contentType: "image/png" });
    }
  });

  it("iPhone 的 HEIC（ftyp heic）不论声明什么 MIME 都通过，存 image/heic（#3321）", async () => {
    const heic = new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypheic"), 0, 0, 0, 0]);
    const result = await parseIdentityForm(
      validForm({ selfie: new File([heic], "IMG_0001.HEIC", { type: "" }) }),
      NOW,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.selfie).toEqual({ data: heic, contentType: "image/heic" });
    }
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

  it("全部缺失：各字段一次全部报错，错误里不含任何提交值", async () => {
    const fd = new FormData();
    fd.append("documentType", "secret-doc<script>");

    const result = await parseIdentityForm(fd, NOW);

    expect(result).toEqual({
      ok: false,
      errors: {
        documentType: "documentTypeInvalid",
        expiresOn: "expiresOnInvalid",
        workRightsType: "workRightsTypeInvalid",
        idPhoto: "idPhotoMissing",
        selfie: "selfieMissing",
        workRightsProof: "workRightsProofMissing",
      },
    });
    expect(JSON.stringify(result)).not.toContain("secret-doc");
  });

  // ── 工作权利（#2753） ──
  it("工作权利类型缺 / 白名单外：workRightsTypeInvalid，只有这一处时只报它", async () => {
    for (const workRightsType of [null, "resident"]) {
      const result = await parseIdentityForm(validForm({ workRightsType }), NOW);
      expect(result).toEqual({ ok: false, errors: { workRightsType: "workRightsTypeInvalid" } });
    }
  });

  it("选「其他签证」（other_visa）：workRightsTypeUnsupported，不写库", async () => {
    const result = await parseIdentityForm(validForm({ workRightsType: "other_visa" }), NOW);

    expect(result).toEqual({
      ok: false,
      errors: { workRightsType: "workRightsTypeUnsupported" },
    });
  });

  it("护照必选签发国：缺了报 passportCountryInvalid；选了写入 value", async () => {
    const missing = await parseIdentityForm(
      validForm({
        documentType: "passport",
        passportCountry: null,
        workRightsProof: null,
      }),
      NOW,
    );
    // 一次提交指出全部问题：签发国缺失与其他错误（证明缺）一起报。
    expect(missing).toEqual({
      ok: false,
      errors: {
        passportCountry: "passportCountryInvalid",
        workRightsProof: "workRightsProofMissing",
      },
    });

    const ok = await parseIdentityForm(
      validForm({ documentType: "passport", passportCountry: "other" }),
      NOW,
    );
    expect(ok).toEqual({
      ok: true,
      value: expect.objectContaining({
        documentType: "passport",
        passportCountry: "other",
        workRightsType: "citizen",
      }),
    });
  });

  it("驾照时的签发国字段忽略：传了也不报错、不进 value", async () => {
    const result = await parseIdentityForm(
      validForm({ passportCountry: "<script>alert(1)</script>" }),
      NOW,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.passportCountry).toBeUndefined();
    }
  });

  it("驾照加公民：证明必交，缺了报 workRightsProofMissing", async () => {
    const result = await parseIdentityForm(validForm({ workRightsProof: null }), NOW);

    expect(result).toEqual({ ok: false, errors: { workRightsProof: "workRightsProofMissing" } });
  });

  it.each([
    ["新西兰护照", "nz"],
    ["澳大利亚护照", "au"],
  ])("%s加公民：不用交证明，没传也能提交（value 不带证明）", async (_label, country) => {
    const result = await parseIdentityForm(
      validForm({
        documentType: "passport",
        passportCountry: country,
        workRightsProof: null,
      }),
      NOW,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.passportCountry).toBe(country);
      expect(result.value.workRightsProof).toBeUndefined();
    }
  });

  it("其他国家护照加公民：证明必交，缺了报 workRightsProofMissing", async () => {
    const result = await parseIdentityForm(
      validForm({
        documentType: "passport",
        passportCountry: "other",
        workRightsProof: null,
      }),
      NOW,
    );

    expect(result).toEqual({ ok: false, errors: { workRightsProof: "workRightsProofMissing" } });
  });

  it("护照加居民签证 / 开放工签：即使新西兰护照也要交证明", async () => {
    for (const workRightsType of ["resident_visa", "open_work_visa"] as const) {
      const result = await parseIdentityForm(
        validForm({
          documentType: "passport",
          passportCountry: "nz",
          workRightsType,
          workRightsProof: null,
        }),
        NOW,
      );
      expect(result).toEqual({
        ok: false,
        errors: { workRightsProof: "workRightsProofMissing" },
      });
    }
  });

  it("免交证明时多传了一份：照常校验并通过，value 带上证明", async () => {
    const result = await parseIdentityForm(
      validForm({
        documentType: "passport",
        passportCountry: "nz",
      }),
      NOW,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.workRightsProof).toEqual({
        data: PROOF_BYTES,
        contentType: "image/jpeg",
      });
    }
  });

  it("证明过大 / 非图片：photoTooLarge / notImage（照证件照的校验）", async () => {
    const tooLarge = await parseIdentityForm(
      validForm({ workRightsProof: jpg(jpegOfSize(MAX_PHOTO_BYTES + 1)) }),
      NOW,
    );
    expect(tooLarge).toEqual({ ok: false, errors: { workRightsProof: "photoTooLarge" } });

    const notImage = await parseIdentityForm(
      validForm({ workRightsProof: new File([new Uint8Array([1])], "a.html", { type: "text/html" }) }),
      NOW,
    );
    expect(notImage).toEqual({ ok: false, errors: { workRightsProof: "notImage" } });
  });
});
