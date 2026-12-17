// 外部服务桩的 AddressFinder 路由辅助（#1832）：按需注册地址详情
// （metadata）路由，返回带 x / y 的详情。写法照 scripts/external-api-stub.ts
// 的 routeStripeRefunds（#1573）。桩默认对 metadata 一律 503（上游不可用），
// e2e 的「resolve 返回 unavailable」不受影响；只有调过这个辅助的进程才
// 应答该路径。
import type { ExternalApiStub } from "./external-api-stub";

/**
 * 桩应答的地址详情：a 必带（适配器从 a 推街道部分），suburb / city /
 * postcode 缺省按乡村地址（适配器按空串处理）。x / y 是 WGS84 坐标，
 * 上游文档的类型是 String（x = 经度、y = 纬度），number 也收——适配器
 * 两种都接受。
 */
export interface AddressFinderMetadataDetails {
  /** 完整地址（上游字段 a，CANONICAL address）。 */
  a: string;
  suburb?: string;
  city?: string;
  postcode?: string;
  /** 经度（上游字段 x，WGS84）。 */
  x: string | number;
  /** 纬度（上游字段 y，WGS84）。 */
  y: string | number;
}

/**
 * 让桩应答 AddressFinder 的地址详情接口（#1832）：之后 GET
 * /api/nz/address/metadata 回一笔 AddressFinder 形状的详情——pxid 回显
 * 查询参数里的值（上游回原 id），地址与坐标取自传入的详情。
 */
export function routeAddressFinderMetadata(
  stub: ExternalApiStub,
  details: AddressFinderMetadataDetails,
): void {
  stub.route("/api/nz/address/metadata", ({ url }) => ({
    contentType: "application/json",
    body: JSON.stringify({
      pxid: url.searchParams.get("pxid") ?? "",
      ...details,
      success: true,
    }),
  }));
}
