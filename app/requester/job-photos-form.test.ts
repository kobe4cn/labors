// collectJobPhotos（#2301）：发布请求的 photos 字段解析。恶意输入用例
// （app/test/malicious-inputs.ts）按 app/test/malicious-inputs.test.ts 的
// 结构接：collectJobPhotos 一个 describe，nonStrings、emptyAndLong 各一个
// it.each，断言返回 photosInvalid（FormData.append 会把非 Blob 转成
// 字符串，与「任何非 File 值都拒」同一条路径）。
import { describe, expect, it } from "vitest";

import { MAX_JOB_PHOTO_BYTES } from "../core/job-photos";
import { JOB_PHOTO_LIMIT } from "../core/ports/job";
import {
  emptyAndLong,
  nonStrings,
} from "../test/malicious-inputs";
import { GIF_BYTES, HEIC_BRANDS, HTML_BYTES, isobmffBytes, JPEG_BYTES, PNG_BYTES, WEBP_BYTES } from "../test/photo-bytes";
import { collectJobPhotos } from "./job-photos-form";

/** 带类型与文件名的 File（浏览器提交的样子）。 */
function photoFile(bytes: Uint8Array, name = "a.jpg", type = "image/jpeg"): File {
  return new File([bytes as BlobPart], name, { type });
}

describe("collectJobPhotos × 恶意输入用例集", () => {
  it.each(nonStrings)("$label：一律返回 photosInvalid", async ({ value }) => {
    const form = new FormData();
    // FormData.append 把非 Blob 值转成字符串（Symbol 转字符串会抛，
    // 先 String(value)），到 collectJobPhotos 手里就不是 File 了。
    form.append("photos", String(value) as string);
    expect(await collectJobPhotos(form)).toEqual({ error: "photosInvalid" });
  });

  it.each(emptyAndLong)("$label：一律返回 photosInvalid", async ({ value }) => {
    const form = new FormData();
    form.append("photos", value);
    expect(await collectJobPhotos(form)).toEqual({ error: "photosInvalid" });
  });
});

describe("collectJobPhotos", () => {
  it("没选文件：浏览器提交的空 File（name 为空串、size 0）跳过，photos 为空数组", async () => {
    const form = new FormData();
    form.append("photos", new File([], "", { type: "application/octet-stream" }));
    const result = await collectJobPhotos(form);
    expect(result).toEqual({ photos: [] });
  });

  it("name 非空的 0 字节文件：返回 photoEmpty", async () => {
    const form = new FormData();
    form.append("photos", new File([], "empty.jpg", { type: "image/jpeg" }));
    expect(await collectJobPhotos(form)).toEqual({ error: "photoEmpty" });
  });

  it(`超过 ${JOB_PHOTO_LIMIT} 张：返回 tooManyPhotos，且不读文件字节`, async () => {
    const form = new FormData();
    for (let index = 0; index <= JOB_PHOTO_LIMIT; index += 1) {
      form.append("photos", photoFile(JPEG_BYTES, `${index}.jpg`));
    }
    expect(await collectJobPhotos(form)).toEqual({ error: "tooManyPhotos" });
  });

  it("单张超过 10MB：返回 photoTooLarge，且不读文件字节", async () => {
    const form = new FormData();
    form.append(
      "photos",
      photoFile(
        new Uint8Array(MAX_JOB_PHOTO_BYTES + 1),
        "big.jpg",
      ),
    );
    expect(await collectJobPhotos(form)).toEqual({ error: "photoTooLarge" });
  });

  it("恰好 5 张合法照片：photos 保持提交顺序，contentType 是客户端报的值", async () => {
    const form = new FormData();
    const expected = [
      { bytes: JPEG_BYTES, name: "a.jpg", type: "image/jpeg" },
      { bytes: PNG_BYTES, name: "b.png", type: "image/png" },
      { bytes: WEBP_BYTES, name: "c.webp", type: "image/webp" },
      { bytes: JPEG_BYTES, name: "d.jpg", type: "image/jpeg" },
      { bytes: PNG_BYTES, name: "e.png", type: "image/png" },
    ];
    for (const photo of expected) {
      form.append("photos", photoFile(photo.bytes, photo.name, photo.type));
    }
    const result = await collectJobPhotos(form);
    if (!("photos" in result)) {
      throw new Error(`expected photos, got ${JSON.stringify(result)}`);
    }
    expect(result.photos.map((photo) => photo.contentType)).toEqual(
      expected.map((photo) => photo.type),
    );
    for (const [index, photo] of result.photos.entries()) {
      expect([...photo.data]).toEqual([...expected[index]!.bytes]);
    }
  });

  it("类型不在这里判断：HEIC / GIF / 谎报 image/jpeg 的文本放行给 Core", async () => {
    const form = new FormData();
    form.append("photos", photoFile(isobmffBytes(HEIC_BRANDS[0]), "a.heic", "image/heic"));
    form.append("photos", photoFile(GIF_BYTES, "b.gif", "image/gif"));
    form.append("photos", photoFile(HTML_BYTES, "c.jpg", "image/jpeg"));
    const result = await collectJobPhotos(form);
    expect("photos" in result).toBe(true);
  });
});
