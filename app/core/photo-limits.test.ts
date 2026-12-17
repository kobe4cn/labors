import { describe, expect, it } from "vitest";

import {
  DEFAULT_MIN_PHOTOS,
  MAX_PHOTOS,
  validateBeforePhotos,
  validateCompletionPhotos,
} from "./photo-limits";

/** count 张对象形式照片：worker 路由的真实提交形状（#319）。 */
function objectPhotos(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    data: new Uint8Array([index + 1]),
    contentType: "image/jpeg",
  }));
}

describe("MAX_PHOTOS（#138）", () => {
  it("取值为 10：分诊时人定的上限，且三份字典的 photo.tooMany 文案写死了 10，改这里要同步改文案", () => {
    expect(MAX_PHOTOS).toBe(10);
  });
});

describe("DEFAULT_MIN_PHOTOS（#405）", () => {
  it("取值为 2：GLOSSARY「Category」词条的默认张数，Core 兜底与预置 minPhotos 共用这一个常量", () => {
    expect(DEFAULT_MIN_PHOTOS).toBe(2);
  });
});

describe("validateCompletionPhotos（#138）", () => {
  it(`恰好 ${MAX_PHOTOS} 张通过，第 ${MAX_PHOTOS + 1} 张被拒`, () => {
    expect(() => validateCompletionPhotos(objectPhotos(MAX_PHOTOS))).not.toThrow();
    expect(() =>
      validateCompletionPhotos(objectPhotos(MAX_PHOTOS + 1)),
    ).toThrow(/photos/);
  });

  it("三种合法形式（Uint8Array、string、{ data } 对象）都通过", () => {
    expect(() =>
      validateCompletionPhotos([
        new Uint8Array([1, 2, 3]),
        "base64-or-ref",
        {
          data: new Uint8Array([4]),
          contentType: "image/jpeg",
          capturedAt: new Date(),
        },
      ]),
    ).not.toThrow();
  });

  it.each([undefined, null, "x", 123, { length: 2 }, { 0: "a", 1: "b" }])(
    "非数组被拒：%p",
    (bad) => {
      expect(() => validateCompletionPhotos(bad)).toThrow(/photos/);
    },
  );

  it.each([123, null, undefined, {}, { data: "x" }, ["nested"], true])(
    "非法元素被拒：%p",
    (bad) => {
      expect(() =>
        validateCompletionPhotos([new Uint8Array([1]), bad]),
      ).toThrow(/photos/);
    },
  );

  it("Symbol 元素被拒（JSON.stringify 会丢，单独一例）", () => {
    expect(() =>
      validateCompletionPhotos([new Uint8Array([1]), Symbol()]),
    ).toThrow(/photos/);
  });
});

describe("validateBeforePhotos（#1404）", () => {
  it(`上限与完工同一个 MAX_PHOTOS：恰好 ${MAX_PHOTOS} 张通过，第 ${
    MAX_PHOTOS + 1
  } 张被拒`, () => {
    expect(() => validateBeforePhotos(objectPhotos(MAX_PHOTOS))).not.toThrow();
    expect(() => validateBeforePhotos(objectPhotos(MAX_PHOTOS + 1))).toThrow(
      new RegExp(`^before photos must not exceed ${MAX_PHOTOS} photos$`),
    );
  });

  it("三种合法形式（Uint8Array、string、{ data } 对象）都通过", () => {
    expect(() =>
      validateBeforePhotos([
        new Uint8Array([1, 2, 3]),
        "base64-or-ref",
        {
          data: new Uint8Array([4]),
          contentType: "image/jpeg",
          capturedAt: new Date(),
        },
      ]),
    ).not.toThrow();
  });

  it.each([undefined, null, "x", 123, { length: 2 }, { 0: "a", 1: "b" }])(
    "非数组被拒：%p",
    (bad) => {
      expect(() => validateBeforePhotos(bad)).toThrow(/photos/);
    },
  );

  it.each([123, null, undefined, {}, { data: "x" }, ["nested"], true])(
    "非法元素被拒：%p",
    (bad) => {
      expect(() => validateBeforePhotos([new Uint8Array([1]), bad])).toThrow(
        /photos/,
      );
    },
  );

  it("完工的 message 不受共用检查泛化影响：仍是 completion 前缀", () => {
    expect(() =>
      validateCompletionPhotos(objectPhotos(MAX_PHOTOS + 1)),
    ).toThrow(
      new RegExp(`^completion photos must not exceed ${MAX_PHOTOS} photos$`),
    );
  });
});
