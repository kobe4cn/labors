// 地址自动补全的纯函数（#830，#441 拆 3/3，ADR 0011）：把 #829 资源路由
// （/requester/address-lookup）的响应换算成发布页的表单状态。无 `.server`
// 依赖、不引用 nz-suburbs（那 234KB 数据只在服务端用），可安全进客户端
// bundle。输入是 fetcher 拿到的响应，按不可信处理：结构或字段不对时一律
// 「不动字段、不提示」，页面退回手动输入，不抛错。
import type {
  AddressDetails,
  AddressSuggestion,
} from "../core/ports/address-lookup";

/** resolve 成功后要写进发布页四个地址框的新值（键与表单字段名一致）。 */
export interface ResolvedAddressFields {
  addressStreet: string;
  addressSuburb: string;
  addressCity: string;
  addressPostcode: string;
}

/**
 * applyResolvedAddress 的返回：带 fields 时逐字段写进地址框（ok 且结构
 * 合法时是全部四个；unmatched 只带街道 / 邮编，见下）；unmatched 时带
 * hintKey（街道框下显示「没能自动识别」）；其余（unavailable、invalid、
 * 结构不对、非对象）两者都没有——不改字段也不提示。
 */
export interface ResolvedAddressResult {
  fields?: Partial<ResolvedAddressFields>;
  hintKey?: "requester.postJob.address.unmatched";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** 非空字符串（全空白不算）：空值填进表单会清掉用户已输入的内容。 */
function isFilledString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** AddressDetails 的运行时判定：四个字段都是非空字符串才算合法。 */
function isAddressDetails(value: unknown): value is AddressDetails {
  return (
    isRecord(value) &&
    isFilledString(value.street) &&
    isFilledString(value.suburb) &&
    isFilledString(value.city) &&
    isFilledString(value.postcode)
  );
}

/**
 * resolve 响应 → 表单新值（#830 验收标准 1）：
 * - `{status:"ok", address}`：返回四个字段的新值（suburb / city 已是 #829
 *   映射过的 LINZ 中心点表规范名）；
 * - `{status:"unmatched", street?, postcode?}`：只返回街道 / 邮编两个字
 *   段的新值（没带、空串或非字符串的不返回），suburb / 城市留给手动填写；带
 *   hintKey——页面显示「没能自动识别 suburb，请手动填写」（#969 部分
 *   2，原 #955：unmatched 完全不回填的收窄取消了）；
 * - 其余（unavailable、invalid、结构不对、非对象）：不改字段也不提示，
 *   页面退回手动输入。
 */
export function applyResolvedAddress(result: unknown): ResolvedAddressResult {
  if (!isRecord(result)) return {};
  if (result.status === "unmatched") {
    // 只认 street / postcode（响应里带了 suburb / city 也不进 fields：
    // 查不到的 suburb 填进表单会发布出 Service Area 外的 Job，ADR 0009）。
    // 空串 / 全空白 / 非字符串不返回——空值填进表单会清掉用户已输入的内容。
    const fields: Partial<ResolvedAddressFields> = {};
    if (isFilledString(result.street)) {
      fields.addressStreet = result.street;
    }
    if (isFilledString(result.postcode)) {
      fields.addressPostcode = result.postcode;
    }
    return { fields, hintKey: "requester.postJob.address.unmatched" };
  }
  if (result.status !== "ok") return {};
  const address: unknown = result.address;
  if (!isAddressDetails(address)) return {};
  return {
    fields: {
      addressStreet: address.street,
      addressSuburb: address.suburb,
      addressCity: address.city,
      addressPostcode: address.postcode,
    },
  };
}

/**
 * suggest 响应 → 候选列表：ok 时返回通过形状校验的候选（id / label 都得是
 * 非空字符串，坏条目整条丢弃，渲染层不会撞上非字符串）；unavailable、
 * 结构不对、非对象一律空数组——下拉隐藏、不报错，页面照常手动输入。
 */
export function parseSuggestions(result: unknown): AddressSuggestion[] {
  if (!isRecord(result) || result.status !== "ok") return [];
  const list: unknown = result.suggestions;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (suggestion): suggestion is AddressSuggestion =>
      isRecord(suggestion) &&
      isFilledString(suggestion.id) &&
      isFilledString(suggestion.label),
  );
}
