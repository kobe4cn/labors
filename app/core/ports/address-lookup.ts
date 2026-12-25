// 地址自动补全外部端口（#828，ADR 0011）：Requester 发布 Job 时按输入
// 联想地址。实现约定不抛错——上游超时、非 2xx、返回结构不对一律
// { ok: false }，调用方（发布页）收到 ok: false 时退回手动输入
//（#441 人的决定，选项 A）。

/** 联想候选：id 用于取详情，label 是给用户看的完整地址。 */
export interface AddressSuggestion {
  id: string;
  label: string;
}

/**
 * 地址详情：街道部分 + suburb / city / postcode。这里是上游原样的
 * 名字，还没映射到 LINZ 规范名（映射用 app/core/nz-suburbs.ts 的
 * resolveSuburb，#829）。
 *
 * coordinates（可选，#1832）：地址的经纬度 { lat, lng }，WGS84。隐私
 * 数据（PROJECT.md 红线）：不进日志、不下发浏览器（ADR 0017，resolve
 * 路由逐字段拼响应，不展开 address）。上游给不出可解析、落在 NZ 范围
 * 的坐标时缺省，地址本身照常返回（ADR 0011：补全是增强）。
 */
export interface AddressDetails {
  street: string;
  suburb: string;
  city: string;
  postcode: string;
  coordinates?: { lat: number; lng: number };
}

/** 地址补全外部接口。约定：实现不抛错，失败一律返回 { ok: false }。 */
export interface AddressLookup {
  /**
   * 联想候选。options.regionCode（#2854）：AddressFinder 的 region_code，
   * 有值时实现让本大区候选排前（上游的 region_code 是过滤不是排序，
   * 见 ADR 0011）。只用于服务端调上游：不下发浏览器、不进日志
   * （ADR 0017，地址是隐私数据）。
   */
  suggest(
    query: string,
    options?: { regionCode?: string },
  ): Promise<
    | { ok: true; suggestions: AddressSuggestion[] }
    | { ok: false }
  >;
  details(id: string): Promise<
    | { ok: true; address: AddressDetails }
    | { ok: false }
  >;
}
