import type {
  AddressDetails,
  AddressLookup,
  AddressSuggestion,
} from "../core/ports";

/**
 * AddressFinder NZ 的 Address API 生产适配器（#828，ADR 0011）。
 *
 * - 认证照上游文档的 API key + secret 方式：key 放查询参数，secret
 *   放 Authorization 请求头（值就是 secret 本身，不加前缀）。secret
 *   不进 URL，代理 / 网关的访问日志记不到它（#938 验收）。key 仍在
 *   URL 里，所以任何报错都不能带 URL：适配器不抛错，上游超时
 *   （AbortError / TimeoutError）、网络错误、非 2xx、返回 JSON 结构
 *   不对一律 { ok: false }，发布页退回手动输入（#441 人的决定）。
 * - Key / Secret 放在工厂函数的闭包里：实例没有对应属性，
 *   util.inspect、JSON.stringify 和测试断言的 diff 都打印不出值。
 * - 地址是隐私数据（PROJECT.md 红线）：不打日志，query 和返回内容
 *   都不输出。
 * - 构造时不读 env，密钥由调用方传入（接线在 address-lookup.server.ts，
 *   先例：app/payments/stripe-gateway.server.ts 的 createStripeGateway）。
 * - 上游地址默认是官方的 api.addressfinder.nz；调用方可以传 apiBase 换掉
 *   协议、主机、端口（#1358，e2e / smoke 指到本地桩），路径不变。
 *   带密钥的请求不能发到没校验过的地址：apiBase 必须是接线处经
 *   parseApiBaseUrl（app/config/api-base-url.ts）校验过的 URL。
 * - metadata 的坐标（#1832，2026-12 按上游公开文档核实：addressfinder.nz
 *   的 Address Metadata API「Response Specification」）：x = 经度、
 *   y = 纬度，WGS84，字段类型 String。解析成 AddressDetails.coordinates
 *   的 { lat, lng }（见下面的 coordinatesOf），解析不出来不带坐标，
 *   地址本身照常返回（ADR 0011：补全是增强，不因坐标退化）。坐标是
 *   隐私数据：本模块不打日志的照旧，也不下发浏览器（ADR 0017）。
 * - 偏好大区（#2854）：suggest 带 regionCode 时并发两次 autocomplete
 *   （带 / 不带 region_code），合并后本大区排前、按 pxid 去重、截到
 *   MAX_SUGGESTIONS。region_code 只进上游请求的查询参数：不下发浏览器、
 *   不进日志（ADR 0017）。
 * - 不在进程内缓存候选、不限流：Web 服务多实例部署，跨请求状态
 *   不能放在进程里。
 */

/** 没传 apiBase 时的上游：AddressFinder NZ 官方地址。 */
const DEFAULT_API_BASE = "https://api.addressfinder.nz";
const AUTOCOMPLETE_PATH = "/api/nz/address/autocomplete";
const METADATA_PATH = "/api/nz/address/metadata";

const DEFAULT_TIMEOUT_MS = 3000;

/** 联想候选的上限（#2854）：偏好大区合并两边的候选后也不放大。 */
const MAX_SUGGESTIONS = 10;

export interface AddressFinderOptions {
  key: string;
  secret: string;
  /**
   * 可选的上游地址（#1358）：只用它的协议、主机、端口，路径写死在下面。
   * 不传用官方地址。必须是接线处经 parseApiBaseUrl 校验过的 URL。
   */
  apiBase?: URL;
  /** 注入的 fetch（测试用），默认全局 fetch。只用到「URL 字符串 + init」。 */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  /** 请求超时，默认 3000：联想是打字时的辅助，慢了不如没有。 */
  timeoutMs?: number;
}

export function createAddressFinderLookup(
  options: AddressFinderOptions,
): AddressLookup {
  const key = options.key;
  const secret = options.secret;
  // 包一层箭头函数：全局 fetch 解绑了 this 再调用，某些运行时会拒绝。
  const fetchImpl =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // 以 / 开头的路径会整个替换 base 的路径：apiBase 即使带路径也只用它的
  // 协议、主机、端口，请求地址恒为「apiBase + 原来的路径」。
  const apiBase = options.apiBase ?? DEFAULT_API_BASE;
  const autocompleteUrl = new URL(AUTOCOMPLETE_PATH, apiBase);
  const metadataUrl = new URL(METADATA_PATH, apiBase);

  // 请求上游并解析 JSON：失败（含上游错误体）不读、不带出，统一 undefined。
  async function callUpstream(
    endpoint: URL,
    params: Record<string, string>,
  ): Promise<unknown> {
    const search = new URLSearchParams({
      ...params,
      format: "json",
      key,
    });
    try {
      const response = await fetchImpl(`${endpoint}?${search}`, {
        headers: { Authorization: secret },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        // 错误体可能回显请求内容（含查询参数里的 key），不读它。
        await response.body?.cancel();
        return undefined;
      }
      return await response.json();
    } catch {
      // 超时（AbortError / TimeoutError）和网络错误的 message 可能带
      // 整个 URL（Key 在查询参数里），原错误不带出。
      return undefined;
    }
  }

  return {
    async suggest(query: string, options?: { regionCode?: string }) {
      if (query.trim().length === 0) {
        // 空白查询不打上游：不为空输入花配额，也不把垃圾发出去。
        return { ok: true as const, suggestions: [] };
      }
      const regionCode = options?.regionCode;
      if (regionCode === undefined) {
        const suggestions = completionsOf(
          await callUpstream(autocompleteUrl, { q: query }),
        );
        return suggestions === undefined
          ? { ok: false as const }
          : {
              ok: true as const,
              suggestions: suggestions.slice(0, MAX_SUGGESTIONS),
            };
      }
      // region_code 是过滤不是排序（上游文档）：要「本大区排前」只能同时
      // 发带 region 和不带 region 两次请求再合并（#2854）。并发：联想是
      // 打字时的辅助，串行会把等待翻倍。
      const [preferred, all] = await Promise.all([
        callUpstream(autocompleteUrl, { q: query, region_code: regionCode }),
        callUpstream(autocompleteUrl, { q: query }),
      ]);
      const preferredCompletions = completionsOf(preferred);
      const allCompletions = completionsOf(all);
      if (preferredCompletions === undefined && allCompletions === undefined) {
        return { ok: false as const };
      }
      // 一边失败就用另一边的结果（失败的那次是 undefined → 空数组）。
      return {
        ok: true as const,
        suggestions: preferredFirst(
          preferredCompletions ?? [],
          allCompletions ?? [],
        ),
      };
    },

    async details(id: string) {
      const pxid = id.trim();
      if (pxid.length === 0) {
        return { ok: false as const };
      }
      const address = addressDetailsOf(
        await callUpstream(metadataUrl, { pxid }),
      );
      return address === undefined
        ? { ok: false as const }
        : { ok: true as const, address };
    },
  };
}

/**
 * 偏好大区的候选排前、按 pxid（id）去重、截到上限（#2854）。preferred
 * 是带 region_code 那次的结果，all 是不带的那次；一边失败时调用方传
 * 空数组，等于只用另一边的结果。
 */
function preferredFirst(
  preferred: AddressSuggestion[],
  all: AddressSuggestion[],
): AddressSuggestion[] {
  const seen = new Set<string>();
  const merged: AddressSuggestion[] = [];
  for (const suggestion of [...preferred, ...all]) {
    if (seen.has(suggestion.id)) continue;
    seen.add(suggestion.id);
    merged.push(suggestion);
    if (merged.length === MAX_SUGGESTIONS) break;
  }
  return merged;
}

/**
 * 从 autocomplete 响应体取候选：[{ a, pxid }] → [{ id, label }]。
 * 形状不对（含任一条目缺字段或字段类型不对）整体放弃，返回 undefined。
 */
function completionsOf(body: unknown): AddressSuggestion[] | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const completions = (body as { completions?: unknown }).completions;
  if (!Array.isArray(completions)) return undefined;
  const suggestions: AddressSuggestion[] = [];
  for (const completion of completions) {
    if (typeof completion !== "object" || completion === null) {
      return undefined;
    }
    const label = (completion as { a?: unknown }).a;
    const id = (completion as { pxid?: unknown }).pxid;
    if (typeof label !== "string" || label.length === 0) return undefined;
    if (typeof id !== "string" || id.length === 0) return undefined;
    suggestions.push({ id, label });
  }
  return suggestions;
}

/**
 * 从 metadata 响应体取地址详情。上游没有单独的街道字段，街道部分从完整
 * 地址 a 推出：按逗号切开、逐段 trim，从末尾剥掉不属于街道的段——
 * 先去掉最后一段（城市或城镇加邮编，如「Auckland 1024」「Kaeo 0496」），
 * 再看此时的最后一段：等于响应里的 suburb（不区分大小写）或是乡村投递段
 * （「RD 1」）也去掉。剩下的段用「, 」拼回，单元号得以保留（「Flat 2,
 * 10 Smith Street, Mount Eden, Auckland 1024」→「Flat 2, 10 Smith
 * Street」）。分不出街道（a 缺失、不是字符串、剥完是空串）返回
 * undefined。suburb / city / postcode 缺失按空串（乡村地址常见），映射
 * LINZ 规范名时自然查不到。
 */
function addressDetailsOf(body: unknown): AddressDetails | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const fullAddress = (body as { a?: unknown }).a;
  if (typeof fullAddress !== "string") return undefined;
  const suburb = stringFieldOrEmpty(body, "suburb");
  const street = streetPartOf(fullAddress, suburb);
  if (street === undefined) return undefined;
  return {
    street,
    suburb,
    city: stringFieldOrEmpty(body, "city"),
    postcode: stringFieldOrEmpty(body, "postcode"),
    coordinates: coordinatesOf(body),
  };
}

/**
 * 新西兰（含 Chatham Islands）的大致坐标范围（#1832 验收定下的常量）：
 * 上游文档不给范围，取能包住新西兰全部地址的边界；Chatham Islands 的
 * 经度跨过反子午线，落在 -180 到 -175。端点含在范围内。坐标出界的
 * 实际来源只有上游交换 x / y 或字段坏了，按「没有坐标」处理。
 */
const NZ_LATITUDE_MIN = -53;
const NZ_LATITUDE_MAX = -29;
const NZ_LONGITUDE_EAST_MIN = 165;
const NZ_LONGITUDE_EAST_MAX = 180;
const NZ_LONGITUDE_CHATHAM_MIN = -180;
const NZ_LONGITUDE_CHATHAM_MAX = -175;

/** 经度落在新西兰的两段范围之一（主岛 165–180，Chatham -180 到 -175）。 */
function longitudeInNewZealand(lng: number): boolean {
  return (
    (lng >= NZ_LONGITUDE_EAST_MIN && lng <= NZ_LONGITUDE_EAST_MAX) ||
    (lng >= NZ_LONGITUDE_CHATHAM_MIN && lng <= NZ_LONGITUDE_CHATHAM_MAX)
  );
}

/**
 * 从 metadata 响应体取坐标：x 是经度、y 是纬度（WGS84，上游文档的字段
 * 类型是 String，实际部署也见过 number，两种都接受——解析见 numberField）。
 * 必须是有限数且落在新西兰范围；缺失、非数字、出界（含上游交换 x / y）
 * 一律 undefined，地址本身照常返回，补全不因坐标退化（ADR 0011）。
 */
function coordinatesOf(body: object): { lat: number; lng: number } | undefined {
  const lng = numberField(body, "x");
  const lat = numberField(body, "y");
  if (
    lat === undefined ||
    lng === undefined ||
    lat < NZ_LATITUDE_MIN ||
    lat > NZ_LATITUDE_MAX ||
    !longitudeInNewZealand(lng)
  ) {
    return undefined;
  }
  return { lat, lng };
}

/** 读一个可选的坐标字段：数字或数字字符串解析成有限数，其余 undefined。 */
function numberField(body: object, field: string): number | undefined {
  const value = (body as Record<string, unknown>)[field];
  let parsed: number;
  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string") {
    parsed = Number(value);
  } else {
    return undefined;
  }
  return Number.isFinite(parsed) ? parsed : undefined;
}

const RURAL_DELIVERY_SEGMENT = /^RD \d+$/i;

/** 完整地址剥掉末尾的城市段、suburb 段 / 乡村投递段后剩下的街道部分。 */
function streetPartOf(fullAddress: string, suburb: string): string | undefined {
  const segments = fullAddress.split(",").map((segment) => segment.trim());
  segments.pop();
  const last = segments.at(-1);
  if (
    last !== undefined &&
    ((suburb.length > 0 && last.toLowerCase() === suburb.trim().toLowerCase()) ||
      RURAL_DELIVERY_SEGMENT.test(last))
  ) {
    segments.pop();
  }
  const street = segments.join(", ");
  return street.length === 0 ? undefined : street;
}

/** 读一个可选的字符串字段：缺失或类型不对按空串。 */
function stringFieldOrEmpty(body: object, field: string): string {
  const value = (body as Record<string, unknown>)[field];
  return typeof value === "string" ? value : "";
}
