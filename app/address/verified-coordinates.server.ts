// 发布时按 AddressFinder 地址 id 回查坐标（#1833，ADR 0017）：服务端
// 自己按 id 再调一次详情接口，查回来的街道、suburb、postcode 与提交的
// 一致、且详情带坐标，才把经纬度交给调用方存进 Job。不一致（选中候选
// 后又手改）、手动输入（没有 id）、回查失败（{ ok: false } 或抛错）、
// 详情不带坐标都返回 undefined——坐标是增强，一律不挡发布（ADR 0011：
// 补全只是辅助）。取货、送达两个地址由调用方各自调一次、各自判断。
//
// 隐私数据（PROJECT.md 红线、ADR 0017）：坐标与地址详情不进日志和错误
// 信息，本模块全程不打印任何值；失败一律返回 undefined，不向上抛。
import type { AddressLookup } from "../core/ports";
import { resolveSuburb } from "../core/nz-suburbs";

/** 提交的地址四字段（发布表单 parsePublishForm 已校验过的那组）。 */
export interface SubmittedAddress {
  street: string;
  suburb: string;
  city: string;
  postcode: string;
}

/**
 * 按地址 id 回查并核实坐标。getLookup 由调用方注入（服务端出口单例，
 * 测试换替身）：没有 id 时根本不调它——缺凭据时它会抛错，没有 id 的
 * 发布不该被它拖住。返回已核实的坐标，核实不过返回 undefined，不抛出。
 */
export async function verifiedCoordinates(
  getLookup: () => AddressLookup,
  id: string | undefined,
  submitted: SubmittedAddress,
): Promise<{ lat: number; lng: number } | undefined> {
  if (id === undefined) {
    return undefined;
  }
  // 整体 try/catch（#1833 验收标准）：回查抛错按「没坐标」处理，不挡
  // 发布。不记日志：错误信息可能带上游响应，坐标与地址是隐私数据。
  try {
    const result = await getLookup().details(id);
    if (!result.ok || result.address.coordinates === undefined) {
      return undefined;
    }
    const address = result.address;
    // 街道 trim 后不区分大小写（手改大小写不算换地址，其余改动都算）；
    // postcode trim 后相等；suburb 经 resolveSuburb 映射成 LINZ 规范名后
    // 相等（ADR 0011：上游写法与规范名不一，表单回填的是规范名）——
    // 映射不到时上游原名 trim 后相等也算一致（查不到规范名的 suburb
    // 不会有候选回填，按原名核对即可）。
    const streetMatches =
      address.street.trim().toLowerCase() ===
      submitted.street.trim().toLowerCase();
    const postcodeMatches =
      address.postcode.trim() === submitted.postcode.trim();
    const suburbMatches =
      resolveSuburb(address.suburb, address.city)?.suburb ===
        submitted.suburb || address.suburb.trim() === submitted.suburb.trim();
    if (!streetMatches || !postcodeMatches || !suburbMatches) {
      return undefined;
    }
    return address.coordinates;
  } catch {
    return undefined;
  }
}
