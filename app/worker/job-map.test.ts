// 抢单页地图纯函数的单测（#2575，ADR 0020）：suburb 聚合分组（同一
// suburb 合成一组、center 严格等于 pickupCenter、门牌坐标不出现）、
// 半径档位解析（恶意输入回落默认 20）、地图中心优先级、底图瓦片地址
// 对 key 做 URL 编码。写法照 current-location-distance.test.ts；中心点
// 数据取 nz-suburbs.data.ts 的真实值（Ponsonby -36.8507, 174.7392）。
import { describe, expect, it } from "vitest";

import type { LatLng } from "../core/distance";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  basemapStyleUrl,
  basemapTileUrl,
  clusterHeading,
  groupBySuburb,
  mapCenter,
  parseRadiusKm,
  RADIUS_OPTIONS,
  radiusBounds,
  shouldFallbackToRaster,
  withBasemapKey,
} from "./job-map";

// nz-suburbs.data.ts 里 Ponsonby / Auckland 的中心点（测试引用真实值，
// 与地图上的图钉同源）。
const PONSONBY: LatLng = { lat: -36.8507, lng: 174.7392 };
const MT_EDEN: LatLng = { lat: -36.8791, lng: 174.7685 };

// 门牌坐标（ADR 0017：Grab 前不下发，行里本来没有这个字段）：和中心点
// 不同源的值。分组结果序列化后不得出现它——图钉坐标只能是 pickupCenter。
const DOOR: LatLng = { lat: -36.9001, lng: 174.9876 };

type TestRow = {
  id: string;
  distanceKm: number | null;
  pickupCenter?: LatLng;
};

function row(id: string, distanceKm: number | null, pickupCenter?: LatLng): TestRow {
  return {
    id,
    distanceKm,
    ...(pickupCenter === undefined ? {} : { pickupCenter }),
  };
}

describe("groupBySuburb", () => {
  it("同一 suburb 的两张单合成一组：数量为 2，center 严格等于组内行的 pickupCenter", () => {
    const a = row("a", 3, PONSONBY);
    const b = row("b", 5, PONSONBY);
    const { groups, unplaced } = groupBySuburb([a, b]);

    expect(groups).toHaveLength(1);
    expect(unplaced).toBe(0);
    expect(groups[0].rows).toHaveLength(2);
    expect(groups[0].key).toBe(`${PONSONBY.lat},${PONSONBY.lng}`);
    // 严格相等（本体引用）：图钉坐标就是 pickupCenter，不是别的来源。
    expect(groups[0].center).toBe(a.pickupCenter);
    expect(groups[0].center).toBe(b.pickupCenter);
    expect(groups[0].center).toEqual(PONSONBY);
  });

  it("不同 suburb 分成不同组，组与组内行都保持输入顺序", () => {
    const ponsonbyA = row("p1", 3, PONSONBY);
    const mtEden = row("m1", 8, MT_EDEN);
    const ponsonbyB = row("p2", 4, PONSONBY);
    const { groups, unplaced } = groupBySuburb([ponsonbyA, mtEden, ponsonbyB]);

    expect(unplaced).toBe(0);
    expect(groups.map((group) => group.key)).toEqual([
      `${PONSONBY.lat},${PONSONBY.lng}`,
      `${MT_EDEN.lat},${MT_EDEN.lng}`,
    ]);
    expect(groups[0].rows.map((entry) => entry.id)).toEqual(["p1", "p2"]);
    expect(groups[1].rows.map((entry) => entry.id)).toEqual(["m1"]);
    expect(groups[1].center).toBe(mtEden.pickupCenter);
  });

  it("缺 pickupCenter 的行不上地图：计入 unplaced，不进任何组", () => {
    const placed = row("p1", 3, PONSONBY);
    const unplacedRow = row("u1", null);
    const { groups, unplaced } = groupBySuburb([unplacedRow, placed]);

    expect(unplaced).toBe(1);
    expect(groups).toHaveLength(1);
    expect(groups[0].rows.map((entry) => entry.id)).toEqual(["p1"]);
  });

  it("行数守恒：各组行数之和 + unplaced 等于输入行数", () => {
    const rows = [
      row("p1", 3, PONSONBY),
      row("p2", 4, PONSONBY),
      row("m1", 8, MT_EDEN),
      row("u1", null),
      row("u2", null),
    ];
    const { groups, unplaced } = groupBySuburb(rows);

    const placedCount = groups.reduce((sum, group) => sum + group.rows.length, 0);
    expect(placedCount + unplaced).toBe(rows.length);
    expect(placedCount).toBe(3);
    expect(unplaced).toBe(2);
  });

  it("组内行与输入是同一批对象，距离原样保留（列表和弹出卡片同一口径）", () => {
    const a = row("a", 3, PONSONBY);
    const b = row("b", 5, PONSONBY);
    const { groups } = groupBySuburb([a, b]);

    expect(groups[0].rows[0]).toBe(a);
    expect(groups[0].rows[1]).toBe(b);
    expect(groups[0].rows.map((entry) => entry.distanceKm)).toEqual([3, 5]);
  });

  it("分组结果不含门牌坐标：fixture 的门牌坐标与中心点不同，序列化后不出现", () => {
    // 行的形状与路由下发的 OpenJobRow 一致：只有 pickupCenter，没有门牌
    // 坐标字段（ADR 0017）。若分组或视图改从别的来源取坐标，序列化里
    // 出现门牌坐标字符串时这条会红。
    const a = row("a", 3, PONSONBY);
    const b = row("b", 5, PONSONBY);
    const { groups } = groupBySuburb([a, b]);

    const serialized = JSON.stringify(groups);
    expect(serialized).toContain(String(PONSONBY.lat));
    expect(serialized).not.toContain(String(DOOR.lat));
    expect(serialized).not.toContain(String(DOOR.lng));
    expect(serialized).not.toContain("addressLat");
    expect(serialized).not.toContain("addressLng");
  });
});

describe("parseRadiusKm", () => {
  it.each(RADIUS_OPTIONS)("%i km 原样返回", (km) => {
    expect(parseRadiusKm(km)).toBe(km);
  });

  it.each<[string, unknown]>([
    ["不是档位的数字", 15],
    ["档位边界外的数字", 51],
    ["小数", 10.5],
    ["NaN", Number.NaN],
    ["字符串形式的档位", "20"],
    ["全角数字", "２０"],
  ])("%s 回落默认 20", (_label, raw) => {
    expect(parseRadiusKm(raw)).toBe(20);
  });

  it.each(nonStrings)("$label：回落默认 20", ({ value }) => {
    expect(parseRadiusKm(value)).toBe(20);
  });

  it.each(emptyAndLong)("$label：回落默认 20", ({ value }) => {
    expect(parseRadiusKm(value)).toBe(20);
  });
});

describe("mapCenter", () => {
  it("有当前位置：以当前位置为中心", () => {
    const position: LatLng = { lat: -36.8485, lng: 174.7633 };
    expect(mapCenter(position, PONSONBY)).toBe(position);
  });

  it("没有当前位置：以常驻区域为中心", () => {
    expect(mapCenter(null, PONSONBY)).toBe(PONSONBY);
  });

  it("两者都没有：null，由视图缩放到所有图钉或新西兰全境", () => {
    expect(mapCenter(null, null)).toBeNull();
  });
});

describe("basemapTileUrl", () => {
  it("拼出 LINZ topo-raster WebMercatorQuad 的 XYZ 地址，key 放进 api 参数", () => {
    expect(basemapTileUrl("k1")).toBe(
      "https://basemaps.linz.govt.nz/v1/tiles/topo-raster/WebMercatorQuad/{z}/{x}/{y}.png?api=k1",
    );
  });

  it.each<[string, string]>([
    ["含 & 的 key", "k1&zoom=1"],
    ["含 # 的 key", "k1#fragment"],
    ["含空格与问号的 key", "k1 ?"],
    ["全角字符的 key", "k１"],
  ])("%s：URL 编码后不串参数、只有查询串一个 ?", (_label, key) => {
    const url = basemapTileUrl(key);
    // 编码后 key 里的 & # ? 空格都不再是 URL 结构字符：? 只出现一次，
    // api= 之后到串尾都是编码后的 key。
    expect(url.split("?")).toHaveLength(2);
    expect(url.startsWith(
      "https://basemaps.linz.govt.nz/v1/tiles/topo-raster/WebMercatorQuad/{z}/{x}/{y}.png?api=",
    )).toBe(true);
    const encoded = url.slice(url.indexOf("api=") + "api=".length);
    expect(encoded).toBe(encodeURIComponent(key));
    expect(encoded).not.toContain("&");
    expect(encoded).not.toContain("#");
  });
});

// 矢量样式地址（#2635）：MapLibre 按 topographic 样式渲染底图，写法与
// 瓦片地址一致——key 是浏览器可见的公开 key，必须 URL 编码。
describe("basemapStyleUrl", () => {
  it("拼出 LINZ topographic 矢量样式地址，key 放进 api 参数", () => {
    expect(basemapStyleUrl("k1")).toBe(
      "https://basemaps.linz.govt.nz/v1/styles/topographic.json?api=k1",
    );
  });

  it.each<[string, string]>([
    ["含 & 的 key", "k1&zoom=1"],
    ["含 # 的 key", "k1#fragment"],
    ["含空格与问号的 key", "k1 ?"],
    ["全角字符的 key", "k１"],
  ])("%s：URL 编码后不串参数、只有查询串一个 ?", (_label, key) => {
    const url = basemapStyleUrl(key);
    // 编码后 key 里的 & # ? 空格都不再是 URL 结构字符：? 只出现一次，
    // api= 之后到串尾都是编码后的 key。
    expect(url.split("?")).toHaveLength(2);
    expect(url.startsWith(
      "https://basemaps.linz.govt.nz/v1/styles/topographic.json?api=",
    )).toBe(true);
    const encoded = url.slice(url.indexOf("api=") + "api=".length);
    expect(encoded).toBe(encodeURIComponent(key));
    expect(encoded).not.toContain("&");
    expect(encoded).not.toContain("#");
  });
});

// transformRequest 的补参（#2635）：样式里引用的 basemaps.linz.govt.nz
// 请求（矢量瓦片、字形、sprite）缺 api 参数时补上，其余 URL 不动。
describe("withBasemapKey", () => {
  it("LINZ host 缺 api 参数：追加 URL 编码后的 key", () => {
    expect(
      withBasemapKey(
        "https://basemaps.linz.govt.nz/v1/tiles/topographic/WebMercatorQuad/5/3/7.pbf",
        "k1",
      ),
    ).toBe(
      "https://basemaps.linz.govt.nz/v1/tiles/topographic/WebMercatorQuad/5/3/7.pbf?api=k1",
    );
  });

  it("key 里的 & 等结构字符编码后追加，不串参数", () => {
    expect(
      withBasemapKey("https://basemaps.linz.govt.nz/v1/glyphs/{z}/{x}.pbf", "k1&x=2"),
    ).toBe(
      "https://basemaps.linz.govt.nz/v1/glyphs/{z}/{x}.pbf?api=k1%26x%3D2",
    );
  });

  it("已有 api 参数：原样返回，不重复加", () => {
    const url = "https://basemaps.linz.govt.nz/v1/styles/topographic.json?api=k1";
    expect(withBasemapKey(url, "k2")).toBe(url);
  });

  it("LINZ host 带其他参数：保留原参数、在末尾追加 api", () => {
    expect(
      withBasemapKey(
        "https://basemaps.linz.govt.nz/v1/tiles/topographic/WebMercatorQuad/5/3/7.pbf?a=1",
        "k1",
      ),
    ).toBe(
      "https://basemaps.linz.govt.nz/v1/tiles/topographic/WebMercatorQuad/5/3/7.pbf?a=1&api=k1",
    );
  });

  it("非 LINZ host：原样返回", () => {
    const url = "https://fonts.example.com/{z}/{x}.pbf";
    expect(withBasemapKey(url, "k1")).toBe(url);
  });

  it("解析不了的 URL（相对地址、空串）：原样返回，不抛错", () => {
    expect(withBasemapKey("tiles/5/3/7.pbf", "k1")).toBe("tiles/5/3/7.pbf");
    expect(withBasemapKey("", "k1")).toBe("");
  });

  it("带 fragment：api 插在 # 前面，不落进 fragment", () => {
    expect(
      withBasemapKey(
        "https://basemaps.linz.govt.nz/v1/styles/topographic.json#a",
        "k1",
      ),
    ).toBe("https://basemaps.linz.govt.nz/v1/styles/topographic.json?api=k1#a");
  });

  it("末尾只有一个 ?（search 为空）：不再多加一个 ?", () => {
    expect(
      withBasemapKey("https://basemaps.linz.govt.nz/v1/sprites/topographic?", "k1"),
    ).toBe("https://basemaps.linz.govt.nz/v1/sprites/topographic?api=k1");
    expect(
      withBasemapKey("https://basemaps.linz.govt.nz/v1/sprites/topographic?#a", "k1"),
    ).toBe("https://basemaps.linz.govt.nz/v1/sprites/topographic?api=k1#a");
  });

  it("非 https 的 LINZ 地址：不补 key，原样返回", () => {
    const url = "http://basemaps.linz.govt.nz/v1/tiles/topographic/5/3/7.pbf";
    expect(withBasemapKey(url, "k1")).toBe(url);
  });

  it("模板占位符 {} 不被百分号编码", () => {
    expect(
      withBasemapKey(
        "https://basemaps.linz.govt.nz/v1/fonts/{fontstack}/{range}.pbf",
        "k1",
      ),
    ).toBe(
      "https://basemaps.linz.govt.nz/v1/fonts/{fontstack}/{range}.pbf?api=k1",
    );
  });

  // key 只能补给 https://basemaps.linz.govt.nz：样式 JSON 里的地址不归我们管，
  // 冒充 LINZ 的 host（后缀、userinfo、端口、查询串里带 host、近形字符）
  // 一律不补 key，原样返回。
  it.each<[string, string]>([
    ["host 后缀拼接", "https://basemaps.linz.govt.nz.evil.example/t.pbf"],
    ["userinfo 冒充", "https://basemaps.linz.govt.nz@evil.example/t.pbf"],
    ["子域前缀", "https://evil.basemaps.linz.govt.nz.example/t.pbf"],
    ["非默认端口", "https://basemaps.linz.govt.nz:8443/t.pbf"],
    ["查询串里带 LINZ host", "https://evil.example/?u=https://basemaps.linz.govt.nz/"],
    ["协议相对地址", "//basemaps.linz.govt.nz/t.pbf"],
  ])("%s：不补 key", (_label, url) => {
    expect(withBasemapKey(url, "k1")).toBe(url);
  });

  it.each(controlChars)("$label：不补 key、不抛错", ({ value }) => {
    expect(withBasemapKey(value, "k1")).not.toContain("api=k1");
  });
  it.each(slashBackslash)("$label：不补 key、不抛错", ({ value }) => {
    expect(withBasemapKey(value, "k1")).not.toContain("api=k1");
  });
  it.each(protocolAndAt)("$label：不补 key、不抛错", ({ value }) => {
    expect(withBasemapKey(value, "k1")).not.toContain("api=k1");
  });
  it.each(nonAsciiLookalikes)("$label：不补 key、不抛错", ({ value }) => {
    expect(withBasemapKey(value, "k1")).not.toContain("api=k1");
  });
  it.each(emptyAndLong)("$label：不补 key、不抛错", ({ value }) => {
    expect(withBasemapKey(value, "k1")).not.toContain("api=k1");
  });
});

// 矢量底图出错时要不要整张换成栅格（#2635 验收观察：样式 200、首帧前
// 有矢量瓦片失败，error 先于 load 触发，整张底图被换成栅格）。MapLibre 的
// 瓦片错误事件带 tile 字段；样式 / sprite / 数据源元数据失败不带。
describe("shouldFallbackToRaster", () => {
  it("样式没加载成功、非瓦片错误（样式 / sprite 请求失败）：退回栅格", () => {
    expect(shouldFallbackToRaster({ error: new Error("style") }, false)).toBe(true);
  });

  it("数据源元数据失败（带 sourceId、不带 tile）：矢量底图起不来，退回栅格", () => {
    expect(
      shouldFallbackToRaster({ error: new Error("tilejson"), sourceId: "LINZ" }, false),
    ).toBe(true);
  });

  it("首帧前个别矢量瓦片失败（带 tile）：不换底图", () => {
    expect(
      shouldFallbackToRaster(
        { error: new Error("tile"), sourceId: "LINZ", tile: { state: "errored" } },
        false,
      ),
    ).toBe(false);
  });

  it("样式已加载：任何错误都不换底图", () => {
    expect(shouldFallbackToRaster({ error: new Error("style") }, true)).toBe(false);
    expect(shouldFallbackToRaster({ tile: {} }, true)).toBe(false);
  });

  it("tile 字段为 null / undefined 不算瓦片错误", () => {
    expect(shouldFallbackToRaster({ tile: null }, false)).toBe(true);
    expect(shouldFallbackToRaster({ tile: undefined }, false)).toBe(true);
  });

  it("事件不是对象（防御）：按样式失败退回栅格", () => {
    for (const ev of [null, undefined, "error", 0]) {
      expect(shouldFallbackToRaster(ev, false)).toBe(true);
    }
  });
});

// 半径圈的缩放范围不依赖 Leaflet 地图状态（#2575 验收回归：新建地图还没
// 设视野时 circle.getBounds() 会抛 layerPointToLatLng，地图视图整页崩溃；
// 改为用纯函数按中心点与半径算出范围再 fitBounds）。
describe("radiusBounds", () => {
  it("南北各偏半径对应的纬度、东西按纬度换算经度，中心点居中", () => {
    for (const km of RADIUS_OPTIONS) {
      const [[south, west], [north, east]] = radiusBounds(PONSONBY, km);
      // 1° 纬度约 111.32 km。
      expect(north - PONSONBY.lat).toBeCloseTo(km / 111.32, 2);
      expect(PONSONBY.lat - south).toBeCloseTo(km / 111.32, 2);
      const lngDelta = km / (111.32 * Math.cos((PONSONBY.lat * Math.PI) / 180));
      expect(east - PONSONBY.lng).toBeCloseTo(lngDelta, 2);
      expect(PONSONBY.lng - west).toBeCloseTo(lngDelta, 2);
    }
  });

  it("半径越大范围越大（切换 10 / 20 / 50 km 时缩放会变）", () => {
    const spans = RADIUS_OPTIONS.map((km) => {
      const [[south], [north]] = radiusBounds(PONSONBY, km);
      return north - south;
    });
    expect(spans[0]).toBeLessThan(spans[1] as number);
    expect(spans[1]).toBeLessThan(spans[2] as number);
  });
});

// 聚合点文案（#2614 代理验收：英文单数分支去掉后没有测试变红）。
describe("clusterHeading", () => {
  const group = (count: number) => ({
    key: "mw",
    center: { lat: -36.9, lng: 174.84 },
    rows: Array.from({ length: count }, () => ({
      addressSuburb: "Mount Wellington",
      addressCity: "Auckland",
    })),
  });

  it("en：1 张用单数 job", () => {
    expect(clusterHeading(group(1), "en")).toBe(
      "1 job in Mount Wellington, Auckland",
    );
  });

  it("en：2 张用复数 jobs", () => {
    expect(clusterHeading(group(2), "en")).toBe(
      "2 jobs in Mount Wellington, Auckland",
    );
  });

  it("zh-CN：单复数同一句", () => {
    expect(clusterHeading(group(1), "zh-CN")).toBe(
      "Mount Wellington, Auckland 有 1 张单",
    );
    expect(clusterHeading(group(3), "zh-CN")).toBe(
      "Mount Wellington, Auckland 有 3 张单",
    );
  });

  it("city 为空：区域只显示 suburb，不留多余逗号", () => {
    const g = {
      key: "x",
      center: { lat: -36.9, lng: 174.84 },
      rows: [{ addressSuburb: "Grey Lynn", addressCity: null }],
    };
    expect(clusterHeading(g, "en")).toBe("1 job in Grey Lynn");
  });
});
