"""重新生成 app/core/nz-suburbs.data.ts（ADR 0009）。

1. 下载 LINZ「NZ Suburbs and Localities」（layer 113764，需要 LINZ Data
   Service 的 API key，放在 .env 的 LINZ_API_KEY，不要提交）：
     curl -o geom.json "https://data.linz.govt.nz/services;key=$LINZ_API_KEY/wfs?service=WFS&version=2.0.0&request=GetFeature&typeNames=layer-113764&outputFormat=application/json&srsName=EPSG:4326&cql_filter=type%20IN%20('Suburb','Locality')"
2. python3 -I scripts/gen-nz-suburbs.py geom.json app/core/nz-suburbs.data.ts <下载日期 YYYY-MM-DD>
3. 改 ADR 0009 的数据版本日期，跑 nz-suburbs 测试。

中心点 = 多边形面积加权质心（带符号鞋带公式，内环方向相反，相加即扣掉洞），
保留 4 位小数（约 10 m）。
"""
import json
import sys


def ring_area_centroid(ring):
    a = cx = cy = 0.0
    for (x0, y0, *_), (x1, y1, *_) in zip(ring, ring[1:]):
        c = x0 * y1 - x1 * y0
        a += c
        cx += (x0 + x1) * c
        cy += (y0 + y1) * c
    return a / 2, cx, cy


def centroid(geometry):
    polys = geometry["coordinates"] if geometry["type"] == "MultiPolygon" else [geometry["coordinates"]]
    area = cx = cy = 0.0
    for poly in polys:
        for ring in poly:
            a, x, y = ring_area_centroid(ring)
            area += a
            cx += x
            cy += y
    return round(cy / (6 * area), 4), round(cx / (6 * area), 4)


def main(src, dest, downloaded):
    collection = json.load(open(src, encoding="utf-8"))
    features = collection["features"]
    # WFS 不分页：服务端上限会静默截断，要素数对不上就停。
    for field in ("numberMatched", "numberReturned"):
        if isinstance(collection.get(field), int) and collection[field] != len(features):
            sys.exit(f"{field}={collection[field]} 与实际要素数 {len(features)} 不一致，可能被截断")
    rows = []
    for feature in features:
        p = feature["properties"]
        lat, lng = centroid(feature["geometry"])
        if not (-53 < lat < -29 and (165 < lng < 180 or -180 < lng < -175)):
            sys.exit(f"中心点不在 NZ 范围内：{p['name']} {lat} {lng}")
        if not p["major_name"] and "," in p["territorial_authority"]:
            sys.exit(f"{p['name']} 没有 major_name，且跨多个地方政府，不能当 city")
        tas = [t.strip() for t in p["territorial_authority"].split(",") if t.strip()]
        rows.append((p["name"], p["major_name"] or p["territorial_authority"], tas, lat, lng))
    rows.sort(key=lambda r: (r[1], r[0]))
    header = f'''/**
 * NZ suburb / locality 中心点数据（#379，ADR 0009）。
 *
 * 来源：LINZ「NZ Suburbs and Localities」（layer 113764，
 * https://data.linz.govt.nz/layer/113764-nz-suburbs-and-localities/ ），
 * 取 type 为 Suburb 与 Locality 的全部 {len(rows)} 项，{downloaded} 经 LINZ WFS 下载。
 * 中心点为多边形面积加权质心（扣除内环），保留 4 位小数（约 10 m）。
 * 许可：CC BY 4.0，© Toitū Te Whenua Land Information New Zealand。
 *
 * 每项：[suburb 名, 所属城镇（major_name）, 所属地方政府（territorial
 * authority）列表, 纬度, 经度]。由 scripts/gen-nz-suburbs.py 生成，不要手改。
 */

export type SuburbRow = readonly [
  suburb: string,
  city: string,
  territorialAuthorities: readonly string[],
  lat: number,
  lng: number,
];

export const NZ_SUBURB_ROWS: readonly SuburbRow[] = [
'''
    body = "\n".join("  " + json.dumps(list(r), ensure_ascii=False) + "," for r in rows)
    with open(dest, "w", encoding="utf-8") as f:
        f.write(header + body + "\n];\n")


if __name__ == "__main__":
    main(*sys.argv[1:4])
