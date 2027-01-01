// parseWorkerSearch（#3805，#3736 拆 2/3）：运营 Workers 列表搜索框的
// ?q= 来自 URL、不可信。非法值一律回落 null（= 不筛选，路由改调
// listWorkersWithBan），不抛错——路由不会因此 500。共用恶意输入用例集
// 的接线在 app/test/malicious-inputs.test.ts，这里测合法输入与边界，并
// 锁定「返回的非 null 值一定过得了存储层的 assertWorkerSearchQuery」。
import { describe, expect, it } from "vitest";

import {
  assertWorkerSearchQuery,
  MAX_WORKER_SEARCH_QUERY_LENGTH,
} from "../core/ports";
import { allMaliciousStrings } from "../test/malicious-inputs";
import { parseWorkerSearch } from "./worker-search";

describe("parseWorkerSearch", () => {
  it("合法搜索词：去掉首尾空白后返回；大小写与中间的空格不动", () => {
    expect(parseWorkerSearch("Aroha")).toBe("Aroha");
    expect(parseWorkerSearch("  aroha NGATA ")).toBe("aroha NGATA");
    // 首尾的不换行空格（U+00A0）同样算空白
    expect(parseWorkerSearch("\u00a0aroha\u00a0")).toBe("aroha");
    // emoji 等非 ASCII 字符是普通的字面量搜索词
    expect(parseWorkerSearch("🥝 Aroha")).toBe("🥝 Aroha");
  });

  it("数字照原样返回（含空格、加号）：是不是「手机号后几位」由存储层判定", () => {
    expect(parseWorkerSearch("0002")).toBe("0002");
    expect(parseWorkerSearch("021 000 0002")).toBe("021 000 0002");
    expect(parseWorkerSearch("+64 21")).toBe("+64 21");
    expect(parseWorkerSearch("０００２")).toBe("０００２");
  });

  it("接 URLSearchParams 的取值：没带 q（null）不筛选；带了取第一个，已解码", () => {
    expect(parseWorkerSearch(new URLSearchParams("").get("q"))).toBeNull();
    expect(
      parseWorkerSearch(new URLSearchParams("sort=id&q=Aroha+Ngata").get("q")),
    ).toBe("Aroha Ngata");
    // 解码出来的 % 与反斜杠是字面量，转义在 PG 一侧做
    expect(parseWorkerSearch(new URLSearchParams("q=100%25021").get("q"))).toBe(
      "100%021",
    );
    expect(
      parseWorkerSearch(
        new URLSearchParams([["q", "first"], ["q", "second"]]).get("q"),
      ),
    ).toBe("first");
  });

  it("trim 之后为空（空串、纯空格、纯 Unicode 空白）：回落 null", () => {
    expect(parseWorkerSearch("")).toBeNull();
    expect(parseWorkerSearch("    ")).toBeNull();
    expect(parseWorkerSearch("\u00a0\u3000")).toBeNull();
  });

  it("首尾的 TAB / 换行 / 回车不当成空白去掉：控制字符在 trim 之前的原串上查，回落 null", () => {
    // 先 trim 再查的话这四条都会变成合法搜索词
    expect(parseWorkerSearch("\tAlice")).toBeNull();
    expect(parseWorkerSearch("Alice\r\n")).toBeNull();
    expect(parseWorkerSearch("\n")).toBeNull();
    expect(parseWorkerSearch(" \t ")).toBeNull();
  });

  it("长度按 trim 之后的值算：正好 50 个字符返回，51 个回落 null；首尾空白不计入", () => {
    const limit = MAX_WORKER_SEARCH_QUERY_LENGTH;
    expect(limit).toBe(50);
    expect(parseWorkerSearch("a".repeat(limit))).toBe("a".repeat(limit));
    expect(parseWorkerSearch(`  ${"a".repeat(limit)}  `)).toBe("a".repeat(limit));
    expect(parseWorkerSearch("a".repeat(limit + 1))).toBeNull();
    // 原串超过 50、trim 之后没超：按 trim 之后的值算，合法
    expect(parseWorkerSearch(` ${"a".repeat(limit)}      `)).toBe("a".repeat(limit));
    // trim 之后仍然超长
    expect(parseWorkerSearch(`  ${"a".repeat(limit + 1)}  `)).toBeNull();
    // 长度按 JS 字符串（UTF-16 码元）算：emoji 占 2
    expect(parseWorkerSearch("🥝".repeat(limit))).toBeNull();
  });

  it.each(allMaliciousStrings)(
    "恶意输入 $label：不抛错；结果要么 null、要么是 trim 后的原串，且过得了 assertWorkerSearchQuery",
    ({ value }) => {
      const parsed = parseWorkerSearch(value);
      expect(parsed === null || parsed === value.trim()).toBe(true);
      if (parsed !== null) {
        expect(() => assertWorkerSearchQuery(parsed)).not.toThrow();
      }
    },
  );
});
