// 发布页「选中地址候选」的 e2e 桩数据（#1833）：e2e/run.ts 在进程内外部
// 服务桩上注册 autocomplete / metadata 两条路由，main-flow 用同一组常量
// 断言。只对专用查询词和专用 pxid 应答，别的请求照旧 503（上游不可用），
// 「上游 503 时候选为 0、resolve unavailable」那几个用例不受影响。
// 这个模块不读环境变量（run.ts 和测试进程都会 import）。

import type { ExternalApiStub } from "../../scripts/external-api-stub";

/** 输入这个前缀才会拿到候选（autocomplete 的 q 以它开头）。 */
export const CANDIDATE_QUERY = "10 Lookup";
/** 候选 id（AddressFinder 的 pxid 形状，过 parseLookupId 的规则）。带 $
 *  （#1899）：真实地址的 pxid 可能带 $，旧白名单会把这类候选拦成「没选
 *  中」、不回填；main-flow 的取货 / 送达选中用例借此覆盖放宽后的放行。 */
export const CANDIDATE_ID = "2-.F.1W.p.e2e$1833";
/** 候选的完整地址（下拉里显示的那一行，也是 metadata 的 a）。 */
export const CANDIDATE_LABEL = "10 Lookup Lane, Mount Eden, Auckland 1024";
/** 选中后 resolve 回填的四个字段（街道由适配器从 a 推出）。 */
export const CANDIDATE_FIELDS = {
  street: "10 Lookup Lane",
  suburb: "Mount Eden",
  city: "Auckland",
  postcode: "1024",
} as const;
/** 详情带的坐标：页面上任何地方都不能出现这两个数字（ADR 0017）。 */
export const CANDIDATE_LAT = "-36.8761833";
export const CANDIDATE_LNG = "174.7611833";

const UNAVAILABLE = {
  status: 503,
  contentType: "text/plain; charset=utf-8",
  body: "外部服务桩：只对 #1833 的专用候选应答",
};

export function routeLookupIdCandidate(stub: ExternalApiStub): void {
  stub.route("/api/nz/address/autocomplete", ({ url }) => {
    const q = url.searchParams.get("q") ?? "";
    if (!q.startsWith(CANDIDATE_QUERY)) return UNAVAILABLE;
    return {
      contentType: "application/json",
      body: JSON.stringify({
        completions: [{ a: CANDIDATE_LABEL, pxid: CANDIDATE_ID }],
        success: true,
      }),
    };
  });
  stub.route("/api/nz/address/metadata", ({ url }) => {
    if (url.searchParams.get("pxid") !== CANDIDATE_ID) return UNAVAILABLE;
    return {
      contentType: "application/json",
      body: JSON.stringify({
        pxid: CANDIDATE_ID,
        a: CANDIDATE_LABEL,
        suburb: CANDIDATE_FIELDS.suburb,
        city: CANDIDATE_FIELDS.city,
        postcode: CANDIDATE_FIELDS.postcode,
        x: CANDIDATE_LNG,
        y: CANDIDATE_LAT,
        success: true,
      }),
    };
  });
}
