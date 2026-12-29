import { describe, expect, it, vi } from "vitest";

import {
  NZ_SUBURB_CENTROIDS,
  buildCentroidIndex,
  listCities,
  listSuburbsForCity,
  lookupSuburb,
  resolveRegion,
  resolveSuburb,
} from "./nz-suburbs";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

/**
 * lookupSuburb 的归一化匹配与恶意输入校验（#378 验收标准 2）：
 * 忽略首尾空白和大小写、Mt 等同 Mount、带长音和不带长音都能匹配；
 * 查不到、空串、非字符串一律 undefined。
 */

const OTAHUHU = NZ_SUBURB_CENTROIDS.find(
  (entry) => entry.suburb === "Ōtāhuhu" && entry.city === "Auckland",
)!;

describe("lookupSuburb 归一化匹配", () => {
  it("表里每一项都能按 suburb + city 查到，坐标与表一致（兼防归一化后重复）", () => {
    // 若两项归一化后落在同一个键上，后项会顶掉前项：被顶掉的那项
    // 查到的坐标与表里自己那行不一致，本用例变红。
    for (const entry of NZ_SUBURB_CENTROIDS) {
      expect(lookupSuburb(entry.suburb, entry.city), `${entry.suburb}, ${entry.city}`).toEqual(
        { lat: entry.lat, lng: entry.lng },
      );
    }
  });

  it("原样名称查得到，返回该 suburb 的中心点坐标", () => {
    expect(lookupSuburb("Ōtāhuhu", "Auckland")).toEqual({
      lat: OTAHUHU.lat,
      lng: OTAHUHU.lng,
    });
  });

  it("去掉长音也能查到：Otahuhu 命中 Ōtāhuhu", () => {
    expect(lookupSuburb("Otahuhu", "Auckland")).toEqual(
      lookupSuburb("Ōtāhuhu", "Auckland"),
    );
  });

  it("忽略首尾空白和大小写（suburb 与 city 都归一化）", () => {
    expect(lookupSuburb("  ōtāhuhu ", " auckland ")).toEqual(
      lookupSuburb("Ōtāhuhu", "Auckland"),
    );
    expect(lookupSuburb("MOUNT EDEN", "AUCKLAND")).toEqual(
      lookupSuburb("Mount Eden", "Auckland"),
    );
  });

  it("Mt 等同于 Mount：Mt Eden / Mt Wellington / Mt Maunganui 都能查到", () => {
    expect(lookupSuburb("Mt Eden", "Auckland")).toEqual(
      lookupSuburb("Mount Eden", "Auckland"),
    );
    expect(lookupSuburb("Mt Wellington", "Auckland")).toEqual(
      lookupSuburb("Mount Wellington", "Auckland"),
    );
    expect(lookupSuburb("Mt Maunganui", "Tauranga")).toEqual(
      lookupSuburb("Mount Maunganui", "Tauranga"),
    );
  });

  it("同名 suburb 有多处且 city 对不上：查不到，返回 undefined", () => {
    // Frankton 在 Hamilton 和 Queenstown 各有一处。
    expect(lookupSuburb("Frankton", "Wellington")).toBeUndefined();
    expect(lookupSuburb("Frankton", "Hamilton")).not.toEqual(
      lookupSuburb("Frankton", "Queenstown"),
    );
    expect(lookupSuburb("Frankton", "Hamilton")).toBeDefined();
  });

  it("city 填的是地方政府名也能查到：Mount Maunganui + Tauranga", () => {
    const mountMaunganui = NZ_SUBURB_CENTROIDS.find(
      (entry) => entry.suburb === "Mount Maunganui",
    )!;
    expect(mountMaunganui.city).not.toBe("Tauranga");
    expect(lookupSuburb("Mt Maunganui", "Tauranga")).toEqual({
      lat: mountMaunganui.lat,
      lng: mountMaunganui.lng,
    });
  });

  it("suburb 名全国唯一、city 是同一大区的城镇：Petone + Wellington、Rolleston + Christchurch", () => {
    const petone = NZ_SUBURB_CENTROIDS.find((entry) => entry.suburb === "Petone")!;
    expect(petone.city).toBe("Lower Hutt");
    expect(lookupSuburb("Petone", "Wellington")).toEqual({
      lat: petone.lat,
      lng: petone.lng,
    });
    expect(lookupSuburb("Rolleston", "Christchurch")).toBeDefined();
    expect(lookupSuburb("Petone", "Wellington Region")).toBeUndefined();
    expect(lookupSuburb("Rolleston", "Canterbury")).toBeDefined();
  });

  it("suburb 名全国唯一但 city 在别的大区：查不到（宁可少展示）", () => {
    expect(lookupSuburb("Takanini", "Christchurch")).toBeUndefined();
    expect(lookupSuburb("Ōtāhuhu", "Wellington")).toBeUndefined();
    expect(lookupSuburb("Rolleston", "Auckland")).toBeUndefined();
  });

  it("St 等同于 Saint：St Heliers、St Clair、Saint Johns 都能查到", () => {
    expect(lookupSuburb("St Heliers", "Auckland")).toBeDefined();
    expect(lookupSuburb("St Clair", "Dunedin")).toBeDefined();
    expect(lookupSuburb("Saint Johns", "Auckland")).toBeDefined();
  });

  it("忽略句点和撇号：St Arnaud 命中 St. Arnaud，Hawkes Bay 当大区名", () => {
    expect(lookupSuburb("St Arnaud", "Tasman")).toBeDefined();
    expect(lookupSuburb("Mt. Eden", "Auckland")).toEqual(
      lookupSuburb("Mount Eden", "Auckland"),
    );
    expect(lookupSuburb("Havelock North", "Hawkes Bay")).toBeDefined();
    expect(lookupSuburb("Havelock North", "Hawke’s Bay")).toBeDefined();
  });

  it("「A / B」双名的任一半都能查到：Oban 命中 Halfmoon Bay / Oban", () => {
    const oban = NZ_SUBURB_CENTROIDS.find((entry) =>
      entry.suburb.includes("Oban"),
    )!;
    expect(lookupSuburb("Oban", oban.city)).toEqual({ lat: oban.lat, lng: oban.lng });
  });

  it("覆盖全国：各主要城市的 suburb 都能查到", () => {
    expect(NZ_SUBURB_CENTROIDS.length).toBeGreaterThan(3000);
    for (const [suburb, city] of [
      ["Ponsonby", "Auckland"],
      ["Karori", "Wellington"],
      ["Riccarton", "Christchurch"],
      ["Hamilton East", "Hamilton"],
      ["Mosgiel", "Dunedin"],
      ["Milson", "Palmerston North"],
    ]) {
      expect(lookupSuburb(suburb, city), `${suburb}, ${city}`).toBeDefined();
    }
  });

  it("表里没有的 suburb 返回 undefined", () => {
    expect(lookupSuburb("Atlantis", "Auckland")).toBeUndefined();
    expect(lookupSuburb("Ōtāhuhu East", "Auckland")).toBeUndefined();
  });

  it("返回的是副本：调用方改返回值不影响后续查表", () => {
    const first = lookupSuburb("Ōtāhuhu", "Auckland")!;
    first.lat = 0;
    first.lng = 0;
    expect(lookupSuburb("Ōtāhuhu", "Auckland")).toEqual({
      lat: OTAHUHU.lat,
      lng: OTAHUHU.lng,
    });
  });
});

describe("buildCentroidIndex 数据校验", () => {
  it("suburb + city 归一化后重复：直接抛错，不静默顶掉", () => {
    expect(() =>
      buildCentroidIndex([
        ["Mount Eden", "Auckland", ["Auckland"], -36.88, 174.75],
        ["Mt Eden", "auckland", ["Auckland"], -36.9, 174.8],
      ]),
    ).toThrow(/重复/);
  });

  it("两行的别名 + city 相同：别名有歧义，不按别名收录", () => {
    const index = buildCentroidIndex([
      ["North / Oban", "Town", ["Southland District"], -46.9, 168.1],
      ["South / Oban", "Town", ["Southland District"], -46.8, 168.2],
    ]);
    expect(index.byCity.has(JSON.stringify(["oban", "town"]))).toBe(false);
    expect(index.byCity.has(JSON.stringify(["north / oban", "town"]))).toBe(true);
  });

  it("数据里出现大区表没有的地方政府：直接抛错", () => {
    expect(() =>
      buildCentroidIndex([["Somewhere", "Nowhere", ["Atlantis District"], -40, 175]]),
    ).toThrow(/大区表/);
  });

  it("地方政府名对应多项时不按它匹配", () => {
    const index = buildCentroidIndex([
      ["Flagstaff", "Hamilton", ["Waikato District"], -37.7, 175.2],
      ["Flagstaff", "Ngaruawahia", ["Waikato District"], -37.6, 175.1],
    ]);
    expect(index.byTerritorialAuthority.size).toBe(0);
    expect(index.byUniqueSuburb.size).toBe(0);
  });
});

describe("lookupSuburb × 恶意输入用例集（suburb 参数）", () => {
  it.each(allMaliciousStrings)("$label：一律返回 undefined", ({ value }) => {
    expect(lookupSuburb(value, "Auckland")).toBeUndefined();
  });

  it.each(nonStrings)("$label：一律返回 undefined，不抛错", ({ value }) => {
    expect(lookupSuburb(value, "Auckland")).toBeUndefined();
  });
});

describe("lookupSuburb × 恶意输入用例集（city 参数）", () => {
  it.each(allMaliciousStrings)("$label：一律返回 undefined", ({ value }) => {
    expect(lookupSuburb("Ōtāhuhu", value)).toBeUndefined();
  });

  it.each(nonStrings)("$label：一律返回 undefined，不抛错", ({ value }) => {
    expect(lookupSuburb("Ōtāhuhu", value)).toBeUndefined();
  });
});

describe("resolveSuburb 规范名（#828）", () => {
  it("输入简写和小写，返回表里的规范名与坐标：Mt Wellington + auckland", () => {
    const canonical = NZ_SUBURB_CENTROIDS.find(
      (entry) => entry.suburb === "Mount Wellington" && entry.city === "Auckland",
    )!;
    expect(resolveSuburb("Mt Wellington", "auckland")).toEqual(canonical);
  });

  it("city 填大区大城市也返回城镇规范名：Petone + Wellington 命中 city 为 Lower Hutt 的条目", () => {
    const petone = NZ_SUBURB_CENTROIDS.find(
      (entry) => entry.suburb === "Petone",
    )!;
    // LINZ 的 city 是所属城镇名：Petone 的城镇是 Lower Hutt，不是 Wellington。
    expect(petone.city).toBe("Lower Hutt");
    expect(resolveSuburb("Petone", "Wellington")).toEqual(petone);
  });

  it("与 lookupSuburb 同一输入查到同一坐标", () => {
    const resolved = resolveSuburb("Mt Eden", "Auckland");
    expect(resolved === undefined ? undefined : { lat: resolved.lat, lng: resolved.lng }).toEqual(
      lookupSuburb("Mt Eden", "Auckland"),
    );
  });

  it("返回的是副本：调用方改 suburb / city / 坐标不影响后续查表", () => {
    const first = resolveSuburb("Ōtāhuhu", "Auckland")!;
    first.suburb = "tampered";
    first.city = "tampered";
    first.lat = 0;
    first.lng = 0;
    expect(resolveSuburb("Ōtāhuhu", "Auckland")).toEqual({
      suburb: "Ōtāhuhu",
      city: "Auckland",
      lat: OTAHUHU.lat,
      lng: OTAHUHU.lng,
    });
  });

  it("表里没有的 suburb 返回 undefined", () => {
    expect(resolveSuburb("Atlantis", "Auckland")).toBeUndefined();
  });
});

describe("resolveSuburb × 恶意输入用例集（suburb 参数）", () => {
  it.each(allMaliciousStrings)("$label：一律返回 undefined", ({ value }) => {
    expect(resolveSuburb(value, "Auckland")).toBeUndefined();
  });

  it.each(nonStrings)("$label：一律返回 undefined，不抛错", ({ value }) => {
    expect(resolveSuburb(value, "Auckland")).toBeUndefined();
  });
});

describe("resolveSuburb × 恶意输入用例集（city 参数）", () => {
  it.each(allMaliciousStrings)("$label：一律返回 undefined", ({ value }) => {
    expect(resolveSuburb("Ōtāhuhu", value)).toBeUndefined();
  });

  it.each(nonStrings)("$label：一律返回 undefined，不抛错", ({ value }) => {
    expect(resolveSuburb("Ōtāhuhu", value)).toBeUndefined();
  });
});

// #2854：地址补全偏好大区——从 suburb + city 推大区名，给 AddressFinder
// 的 region_code 用（映射在 app/address/region-code.ts）。三条匹配路径
// 都要推得出；一条 suburb 跨多个大区时宁可不用。
describe("resolveRegion 推大区名（#2854）", () => {
  it("Hamilton Central + Hamilton → Waikato（byCity 路径，Hamilton City 的地方政府映射）", () => {
    expect(resolveRegion("Hamilton Central", "Hamilton")).toBe("Waikato");
  });

  it("Auckland 的 suburb → Auckland", () => {
    expect(resolveRegion("Ōtāhuhu", "Auckland")).toBe("Auckland");
  });

  it("靠全国唯一 suburb 名匹配的条目也推得出：Petone + Wellington → Wellington", () => {
    // Petone 的 city 是 Lower Hutt；Wellington 是它所在大区里的城镇名。
    expect(resolveRegion("Petone", "Wellington")).toBe("Wellington");
  });

  it("靠地方政府名匹配的条目也推得出：Mount Maunganui + Tauranga → Bay of Plenty", () => {
    expect(resolveRegion("Mount Maunganui", "Tauranga")).toBe(
      "Bay of Plenty",
    );
  });

  it("一条 suburb 跨多个大区：返回 undefined（Te Uri 分属 Hawke's Bay 与 Manawatū-Whanganui）", () => {
    expect(resolveRegion("Te Uri", "Dannevirke")).toBeUndefined();
  });

  it("查不到的 suburb：返回 undefined", () => {
    expect(resolveRegion("Atlantis", "Auckland")).toBeUndefined();
  });

  it("空串：返回 undefined", () => {
    expect(resolveRegion("", "Auckland")).toBeUndefined();
    expect(resolveRegion("Ōtāhuhu", "")).toBeUndefined();
  });
});

describe("resolveRegion × 恶意输入用例集（suburb 参数）", () => {
  it.each(allMaliciousStrings)("$label：一律返回 undefined", ({ value }) => {
    expect(resolveRegion(value, "Auckland")).toBeUndefined();
  });

  it.each(nonStrings)("$label：一律返回 undefined，不抛错", ({ value }) => {
    expect(resolveRegion(value, "Auckland")).toBeUndefined();
  });
});

describe("resolveRegion × 恶意输入用例集（city 参数）", () => {
  it.each(allMaliciousStrings)("$label：一律返回 undefined", ({ value }) => {
    expect(resolveRegion("Ōtāhuhu", value)).toBeUndefined();
  });

  it.each(nonStrings)("$label：一律返回 undefined，不抛错", ({ value }) => {
    expect(resolveRegion("Ōtāhuhu", value)).toBeUndefined();
  });
});

describe("listCities（#2459）", () => {
  it("六个大城市依次排在最前", () => {
    expect(listCities().slice(0, 6)).toEqual([
      "Auckland",
      "Wellington",
      "Christchurch",
      "Hamilton",
      "Tauranga",
      "Dunedin",
    ]);
  });

  it("覆盖表里的全部城镇名且无重复（返回原始 LINZ 名）", () => {
    const cities = listCities();
    const expected = [...new Set(NZ_SUBURB_CENTROIDS.map((entry) => entry.city))];
    expect(cities).toHaveLength(expected.length);
    expect(new Set(cities)).toEqual(new Set(expected));
  });

  it("六个大城市之后按字母排序，且不再含大城市", () => {
    const rest = listCities().slice(6);
    expect(rest).toEqual([...rest].sort());
    expect(rest).not.toContain("Auckland");
    expect(rest).not.toContain("Dunedin");
  });

  it("返回副本：调用方乱序不影响后续调用", () => {
    listCities().reverse();
    expect(listCities().slice(0, 2)).toEqual(["Auckland", "Wellington"]);
  });
});

describe("listSuburbsForCity（#2459）", () => {
  it("Auckland：完整覆盖表里 city 为 Auckland 的 suburb，去重按字母排序，只含名称", () => {
    const expected = [
      ...new Set(
        NZ_SUBURB_CENTROIDS
          .filter((entry) => entry.city === "Auckland")
          .map((entry) => entry.suburb),
      ),
    ].sort();
    const suburbs = listSuburbsForCity("Auckland");
    expect(suburbs).toEqual(expected);
    expect(suburbs).toContain("Manukau City Centre");
    // Conifer Grove 的所属城镇是 Takanini：不在 Auckland 名单里。
    expect(suburbs).not.toContain("Conifer Grove");
  });

  it("归一化匹配：auckland / AUCKLAND / 首尾带空白同 Auckland", () => {
    const expected = listSuburbsForCity("Auckland");
    expect(listSuburbsForCity("auckland")).toEqual(expected);
    expect(listSuburbsForCity("AUCKLAND")).toEqual(expected);
    expect(listSuburbsForCity("  Auckland  ")).toEqual(expected);
  });

  it("Takanini：只含 Conifer Grove（city 字段精确匹配，不用地方政府名扩充）", () => {
    expect(listSuburbsForCity("Takanini")).toEqual(["Conifer Grove"]);
  });

  it("表里没有的城市返回空列表", () => {
    expect(listSuburbsForCity("Atlantis")).toEqual([]);
  });

  it("返回副本：调用方乱序不影响后续调用", () => {
    listSuburbsForCity("Auckland").reverse();
    expect(listSuburbsForCity("Auckland")).toEqual(
      [
        ...new Set(
          NZ_SUBURB_CENTROIDS
            .filter((entry) => entry.city === "Auckland")
            .map((entry) => entry.suburb),
        ),
      ].sort(),
    );
  });
});

describe("listSuburbsForCity × 恶意输入用例集（city 参数）", () => {
  it.each(controlChars)("控制字符 $label：返回空列表", ({ value }) => {
    expect(listSuburbsForCity(value)).toEqual([]);
  });

  it.each(slashBackslash)("斜杠 / 反斜杠 $label：返回空列表", ({ value }) => {
    expect(listSuburbsForCity(value)).toEqual([]);
  });

  it.each(protocolAndAt)("协议 / @ $label：返回空列表", ({ value }) => {
    expect(listSuburbsForCity(value)).toEqual([]);
  });

  it.each(nonAsciiLookalikes)("非 ASCII 近形 $label：返回空列表", ({ value }) => {
    expect(listSuburbsForCity(value)).toEqual([]);
  });

  it.each(emptyAndLong)("空串 / 空白 / 超长 $label：返回空列表", ({ value }) => {
    expect(listSuburbsForCity(value)).toEqual([]);
  });

  it.each(nonStrings)("$label：一律返回空列表，不抛错", ({ value }) => {
    expect(listSuburbsForCity(value)).toEqual([]);
  });
});

// #3359：lookupSuburb 的查表记忆。记忆与不记忆按设计结果完全一致，这些
// 用例锁住的是改坏时的行为回归：返回共享对象、键不唯一、跨过上限后出错。
describe("lookupSuburb 查表记忆（#3359）", () => {
  it("同一入参调用两次：结果相等但不是同一个对象，每次都是新副本", () => {
    const first = lookupSuburb("Ōtāhuhu", "Auckland");
    const second = lookupSuburb("Ōtāhuhu", "Auckland");
    expect(first).toEqual({ lat: OTAHUHU.lat, lng: OTAHUHU.lng });
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });

  it("调用方修改返回值不污染记忆：之后的查表结果仍是表里的值", () => {
    const first = lookupSuburb("Mount Eden", "Auckland")!;
    const expected = { ...first };
    first.lat = 0;
    first.lng = 0;
    expect(lookupSuburb("Mount Eden", "Auckland")).toEqual(expected);
  });

  it("查不到的输入（含非字符串）重复调用仍返回 undefined，不抛错", () => {
    expect(lookupSuburb("Atlantis", "Auckland")).toBeUndefined();
    expect(lookupSuburb("Atlantis", "Auckland")).toBeUndefined();
    expect(lookupSuburb(42, "Auckland")).toBeUndefined();
    expect(lookupSuburb(undefined, null)).toBeUndefined();
  });
});

// 记忆后与不记忆的模块实例（vi.resetModules 后重载，记忆为空）逐条对比：
// 样例覆盖全表、归一化变体、查不到与恶意输入（含带 NUL 的键——带 NUL 的
// 输入不进记忆、照常现算）。
describe("lookupSuburb 记忆后结果与不记忆一致（#3359）", () => {
  it("全部样例逐一对比，含 undefined 与带 NUL 的输入", async () => {
    const oban = NZ_SUBURB_CENTROIDS.find((entry) =>
      entry.suburb.includes("Oban"),
    )!;
    const variants: ReadonlyArray<readonly [unknown, unknown]> = [
      ["Otahuhu", "Auckland"],
      ["  ōtāhuhu ", " auckland "],
      ["MOUNT EDEN", "AUCKLAND"],
      ["Mt Eden", "Auckland"],
      ["Mt. Eden", "Auckland"],
      ["Mt Wellington", "Auckland"],
      ["Mt Maunganui", "Tauranga"],
      ["Mount Maunganui", "Tauranga"],
      ["Petone", "Wellington"],
      ["Petone", "Wellington Region"],
      ["Rolleston", "Christchurch"],
      ["Rolleston", "Canterbury"],
      ["Rolleston", "Auckland"],
      ["Takanini", "Christchurch"],
      ["Ōtāhuhu", "Wellington"],
      ["Frankton", "Wellington"],
      ["Frankton", "Hamilton"],
      ["Frankton", "Queenstown"],
      ["St Heliers", "Auckland"],
      ["St Clair", "Dunedin"],
      ["Saint Johns", "Auckland"],
      ["St Arnaud", "Tasman"],
      ["Havelock North", "Hawkes Bay"],
      ["Havelock North", "Hawke’s Bay"],
      ["Oban", oban.city],
      ["Atlantis", "Auckland"],
      ["Ōtāhuhu East", "Auckland"],
      ["Hamilton Central", "Hamilton"],
      ["Te Uri", "Dannevirke"],
      ["", ""],
      ["", "Auckland"],
      ["Ōtāhuhu", ""],
      ["   ", "Auckland"],
      [undefined, "Auckland"],
      ["Ōtāhuhu", null],
      [42, "Auckland"],
      [{}, "Auckland"],
      ["\u0000", "Auckland"],
      ["Ōtāhuhu\u0000", "Auckland"],
      ["X\u0000Y", "C"],
      ["X", "Y\u0000C"],
      // 超过 100 字符的输入不进记忆（照常现算）：句点会被归一化去掉，
      // 超长串仍能命中表里的规范名，结果必须与不记忆一致。
      ["Ōtāhuhu" + ".".repeat(200), "Auckland"],
      ["Ōtāhuhu", "Auckland" + ".".repeat(200)],
    ];
    const samples: ReadonlyArray<readonly [unknown, unknown]> = [
      ...NZ_SUBURB_CENTROIDS.map(
        (entry) => [entry.suburb, entry.city] as const,
      ),
      ...variants,
    ];
    // 先把主实例的记忆填上，再与刚重载、记忆为空的新实例逐条对比。
    const memoized = samples.map(([suburb, city]) =>
      lookupSuburb(suburb, city),
    );
    vi.resetModules();
    const { lookupSuburb: fresh } = await import("./nz-suburbs");
    for (const [index, [suburb, city]] of samples.entries()) {
      expect(
        fresh(suburb, city),
        `${String(suburb)} × ${String(city)}（第 ${index} 条）`,
      ).toEqual(memoized[index]);
    }
  });
});

// 上限 5 万（#3359）：到上限后不再新增条目、照常现算。上限本身从外部
// 不可观测（记忆与不记忆按设计结果一致），这里锁住的是跨过上限的写入
// 路径不抛错、之后的查表结果仍与表一致。
describe("lookupSuburb 记忆上限（#3359）", () => {
  it("填满 5 万条后继续查表：不抛错，结果仍与表一致", () => {
    for (let index = 0; index <= 50_000; index++) {
      expect(
        lookupSuburb(`__cap-probe-${index}__`, "__none__"),
      ).toBeUndefined();
    }
    // 到上限后新输入不再记忆（现算）：结果必须仍与表一致。
    const probe = NZ_SUBURB_CENTROIDS[0]!;
    expect(lookupSuburb(`${probe.suburb}  `, probe.city)).toEqual({
      lat: probe.lat,
      lng: probe.lng,
    });
  });
});
