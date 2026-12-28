// parseCredentialForm（#621，Credential 4b/11）的契约：multipart
// FormData → Core applyForCredential 的输入。照片类的拒绝发生在调 Core
// 之前（「不是图片类型」Core 不拒、照片会先存进去，必须在表单层挡）；
// 执照号先过 parseLicenceNumber，让执照号错误与照片错误能同时显示。
// 执照号与照片是隐私数据：失败结果只带固定错误码，绝不带原始值。恶意
// 输入用例集接 app/test/malicious-inputs.ts（先例
// app/core/credential.test.ts:193，那里没测 protocolAndAt，这里补上）。
import { describe, expect, it } from "vitest";

import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  GIF_BYTES,
  HEIC_BRANDS,
  HEIF_BRANDS,
  HTML_BYTES,
  isobmffBytes,
  JPEG_BYTES,
  PNG_BYTES,
  SVG_BYTES,
  utf8,
  WEBP_BYTES,
} from "../test/photo-bytes";
import { MAX_PHOTO_BYTES } from "./evidence-form";
import { parseCredentialForm } from "./credential-form";

/** 一张合法 jpg 的申请 FormData（默认全字段合法，单项覆盖造非法）。 */
function applyForm(
  overrides: { typeId?: string; licenceNumber?: string } = {},
): FormData {
  const fd = new FormData();
  fd.append("typeId", overrides.typeId ?? "electrician");
  fd.append("licenceNumber", overrides.licenceNumber ?? "EW 123456");
  fd.append(
    "photo",
    new File([JPEG_BYTES], "licence.jpg", { type: "image/jpeg" }),
  );
  return fd;
}

/** 断言某个 FormData 被拒，且错误恰好落在给定字段（不带其他错误码）。 */
async function rejectedWith(
  fd: FormData,
  errors: Record<string, string>,
): Promise<void> {
  const result = await parseCredentialForm(fd);
  expect(result).toEqual({ ok: false, errors });
}

describe("parseCredentialForm：合法输入", () => {
  it("ok：执照号 trim 后、照片字节与魔数识别的 contentType，typeId 原样", async () => {
    const result = await parseCredentialForm(applyForm({ licenceNumber: "  EW 12-34  " }));

    expect(result).toEqual({
      ok: true,
      value: {
        typeId: "electrician",
        licenceNumber: "EW 12-34",
        photo: { data: JPEG_BYTES, contentType: "image/jpeg" },
      },
    });
  });

  it("typeId 空串原样放行：类型是否合法由 Core 判（unknown-type），解析层不 400", async () => {
    const result = await parseCredentialForm(applyForm({ typeId: "" }));

    expect(result).toMatchObject({ ok: true, value: { typeId: "" } });
  });
});

describe("parseCredentialForm 执照号", () => {
  // 包进合法前后缀（EW…123）：控制字符夹在中间、斜杠与 @ 形态都逃不出
  // 白名单正则；长度仍 ≤ 64，被拒只可能是字符本身非法。
  it.each([...controlChars, ...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes])(
    "$label（夹在合法执照号中间）：licenceInvalid",
    async ({ value }) => {
      await rejectedWith(applyForm({ licenceNumber: `EW${value}123` }), {
        licenceNumber: "licenceInvalid",
      });
    },
  );

  // 空串 / 只有空白 / 超长直传原值：包进 EW…123 时空串会拼成合法的
  // EW123，测不到拒绝路径。
  it.each(emptyAndLong)("$label：licenceInvalid", async ({ value }) => {
    await rejectedWith(applyForm({ licenceNumber: value }), {
      licenceNumber: "licenceInvalid",
    });
  });

  // FormData 里能出现的非字符串只有 File（append 对数字等会强转成字符串，
  // Symbol 直接抛 TypeError）：用 File 代表这一类（先例
  // app/worker/evidence-form.test.ts:370）。
  it.each(nonStrings)(
    "$label（经 FormData 落成 File）：licenceInvalid",
    async () => {
      const fd = applyForm();
      fd.set(
        "licenceNumber",
        new File([new Uint8Array([1])], "licence.txt", { type: "text/plain" }),
      );
      await rejectedWith(fd, { licenceNumber: "licenceInvalid" });
    },
  );

  it("缺 licenceNumber 字段（null）：licenceInvalid", async () => {
    const fd = applyForm();
    fd.delete("licenceNumber");
    await rejectedWith(fd, { licenceNumber: "licenceInvalid" });
  });
});

describe("parseCredentialForm 照片", () => {
  it.each([
    { label: "缺 photo 字段", remove: true },
    { label: "photo 是字符串（篡改的请求体）", string: "not-a-file" },
  ])("$label：photoMissing", async ({ remove, string }) => {
    const fd = applyForm();
    if (remove) {
      fd.delete("photo");
    } else {
      fd.set("photo", string!);
    }
    await rejectedWith(fd, { photo: "photoMissing" });
  });

  it("0 字节文件（浏览器没选文件的空控件）：photoMissing", async () => {
    const fd = applyForm();
    fd.set("photo", new File([], "empty.jpg", { type: "image/jpeg" }));
    await rejectedWith(fd, { photo: "photoMissing" });
  });

  it(`超过 MAX_PHOTO_BYTES（${MAX_PHOTO_BYTES} 字节）：photoTooLarge`, async () => {
    const fd = applyForm();
    fd.set(
      "photo",
      new File([new Uint8Array(MAX_PHOTO_BYTES + 1)], "big.jpg", {
        type: "image/jpeg",
      }),
    );
    await rejectedWith(fd, { photo: "photoTooLarge" });
  });

  it("执照号与照片同时非法：两个错误都在，一次提交全部指出", async () => {
    const fd = applyForm({ licenceNumber: "EW/123" });
    fd.set(
      "photo",
      new File([utf8("not an image")], "licence.jpg", { type: "image/jpeg" }),
    );
    await rejectedWith(fd, {
      licenceNumber: "licenceInvalid",
      photo: "photoNotImage",
    });
  });
});

// 照片按魔数校验（ACC-015，#3211 之 1/3）：判定只看字节，客户端声明的
// Content-Type 不再参与。text/html 存进照片库是同源存储型 XSS 的载荷
// （#319），SVG 可携带脚本；去掉这一步检查，照片就会先被存进照片库
// （Core 对「不是图片」照存）。0 字节文件仍走 photoMissing（缺失预检在
// 读字节之前，浏览器没选文件的空控件就是这种），不进本组。
describe("parseCredentialForm：照片按魔数校验（ACC-015）", () => {
  it.each([
    { label: "纯文本", bytes: utf8("hello world, definitely not an image") },
    { label: "HTML", bytes: HTML_BYTES },
    { label: "SVG", bytes: SVG_BYTES },
    { label: "GIF（白名单外的图片）", bytes: GIF_BYTES },
    { label: "占位字节", bytes: new Uint8Array([1, 2, 3, 4]) },
    { label: "PNG 签名缺最后 1 字节", bytes: PNG_BYTES.subarray(0, 7) },
  ])(
    "$label 伪装成 image/jpeg → photoNotImage，不回字节",
    async ({ bytes }) => {
      const fd = applyForm();
      fd.set("photo", new File([bytes], "licence.jpg", { type: "image/jpeg" }));

      await rejectedWith(fd, { photo: "photoNotImage" });
    },
  );

  it.each([
    { label: "JPEG", bytes: JPEG_BYTES, expected: "image/jpeg" },
    { label: "PNG", bytes: PNG_BYTES, expected: "image/png" },
    { label: "WebP", bytes: WEBP_BYTES, expected: "image/webp" },
    ...HEIC_BRANDS.map((brand) => ({
      label: `HEIC（brand ${brand}）`,
      bytes: isobmffBytes(brand),
      expected: "image/heic",
    })),
    ...HEIF_BRANDS.map((brand) => ({
      label: `HEIF（brand ${brand}）`,
      bytes: isobmffBytes(brand),
      expected: "image/heif",
    })),
  ])(
    "合法的 $label 照片照常通过，contentType 是魔数识别出的类型（不听客户端报的）",
    async ({ bytes, expected }) => {
      const fd = applyForm();
      fd.set(
        "photo",
        new File([bytes], "licence.bin", { type: "application/octet-stream" }),
      );

      const result = await parseCredentialForm(fd);

      expect(result).toEqual({
        ok: true,
        value: {
          typeId: "electrician",
          licenceNumber: "EW 123456",
          photo: { data: bytes, contentType: expected },
        },
      });
    },
  );
});
