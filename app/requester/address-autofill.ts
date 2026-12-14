// 地址自动补全的纯函数（#830，#441 拆 3/3，ADR 0011）：把 #829 资源路由
// （/requester/address-lookup）的响应换算成发布页的表单状态。无 `.server`
// 依赖、不引用 nz-suburbs（那 234KB 数据只在服务端用），可安全进客户端
// bundle。输入是 fetcher 拿到的响应，按不可信处理：结构或字段不对时一律
// 「不动字段」，页面退回手动输入，不抛错；提示只在「查得到但映射不上或
// 缺字段」（unmatched、ok 但字段不完整）时挂，见 applyResolvedAddress。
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

/** 补全提示的 i18n 键（#1156）：unmatched 与 ok 缺字段各有各的文案。 */
export type AddressHintKey =
  | "requester.postJob.address.unmatched"
  | "requester.postJob.address.incomplete";

/**
 * applyResolvedAddress 的返回：带 fields 时逐字段写进地址框（ok 且结构
 * 合法时是全部四个；unmatched 只带街道 / 邮编，见下）；带 hintKey 时街道
 * 框下按键显示提示（unmatched→「没能自动识别」，ok 但字段空 / 缺→
 * 「没能自动补全」，#1071 部分 2 起不再静默）；其余（unavailable、
 * invalid、非对象）两者都没有——不改字段也不提示。
 */
export interface ResolvedAddressResult {
  fields?: Partial<ResolvedAddressFields>;
  hintKey?: AddressHintKey;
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
 * - ok 但 address 的字段空串 / 全空白 / 非字符串（如上游 postcode 为空）：
 *   整组拒收（不清用户已填的值）但带 incomplete 的 hintKey（#1156，原
 *   #1072：与 unmatched 共用一条「没能识别」文案，用户不知道字段没补全）；
 * - 其余（unavailable、invalid、address 不是对象）：不改字段也不提示，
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
  if (!isRecord(address)) return {};
  if (!isAddressDetails(address)) {
    // ok 但任一字段空串 / 全空白 / 非字符串（如上游 postcode 为空）：整组
    // 拒收——填空值进表单会清掉用户已输入的内容；但不再静默不回填，挂
    // incomplete 提示让用户手动补缺的字段（#1156，原 #1072）。
    return { hintKey: "requester.postJob.address.incomplete" };
  }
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
 * resolve 返回时决定回填哪些字段、挂哪条提示（#1071 部分 2，原 #1072）：
 * 点击候选时页面把四个地址字段存成快照，返回时与当前值比对——任一字段
 * 被用户改过就整组放弃回填（fields 为空）且不带提示键（不覆盖手改字段、
 * 也不对着已被改走的表单挂提示）；全部未改时原样采用 applied 的字段和
 * 提示键。比对用全等：受控 input 的每次击键都换出新字符串，空格
 * 一致但内容不同的值不该被当成「没改过」。
 */
export function mergeResolved(
  snapshot: ResolvedAddressFields,
  current: ResolvedAddressFields,
  applied: ResolvedAddressResult,
): { fields: Partial<ResolvedAddressFields>; hintKey?: AddressHintKey } {
  const unchanged = (
    Object.keys(snapshot) as (keyof ResolvedAddressFields)[]
  ).every((field) => snapshot[field] === current[field]);
  if (!unchanged) return { fields: {} };
  return {
    fields: applied.fields ?? {},
    hintKey: applied.hintKey,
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

/**
 * suggest 下拉要不要显示（#1071 部分 1，原 #1071）：suggest 是防抖 + 在途
 * 的，响应回来时街道可能已经删短（<3）或继续输入过——晚到的结果不再把
 * 下拉弹出来，只有「当前街道 trim 后 ≥3 且仍等于发起那次查询的 query」
 * 才显示。query 为 undefined（选中候选后把记录失效）同样不显示。
 * #1098 拆 1（#1155）：新一轮 suggest 在途（inFlight）时下拉收起，不再
 * 展开显示上一轮的旧候选；响应回来、fetcher 回到 idle 后按上面的规则。
 */
export function shouldShowSuggestions(
  currentStreet: string,
  submittedQuery: string | undefined,
  inFlight: boolean,
): boolean {
  if (inFlight) return false;
  const query = currentStreet.trim();
  return query.length >= 3 && query === submittedQuery;
}

/**
 * resolve 回填街道后要不要跳过下一次 suggest（#1071 部分 1）：只有回填值
 * 与当前值「不同」才需要跳过（回填触发 suggest effect 再查一轮候选）。
 * 值相同时 React 不会重跑 effect，无脑置 true 会让 ref 卡住、吞掉用户
 * 下一次输入的候选查询。
 */
export function shouldSkipNextSuggest(
  currentStreet: string,
  resolvedStreet: string,
): boolean {
  return currentStreet !== resolvedStreet;
}

/**
 * combobox 方向键移动高亮（#1071 部分 3，原 #1073）：ArrowDown / ArrowUp
 * 循环移动（最后一项再往下回到第一项），-1 表示无高亮、从 -1 出发
 * ArrowDown 落到第一项、ArrowUp 落到最后一项；count=0（无候选）恒为
 * -1；其他键不改高亮（Enter 选中、Esc 关闭由页面处理）。
 */
export function nextActiveIndex(
  key: string,
  active: number,
  count: number,
): number {
  if (count <= 0) return -1;
  if (key === "ArrowDown") return active < 0 ? 0 : (active + 1) % count;
  if (key === "ArrowUp") return active < 0 ? count - 1 : (active - 1 + count) % count;
  return active;
}
