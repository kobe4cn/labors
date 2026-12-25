// 发布页「选中地址候选」的 e2e 桩数据（#1833）：e2e/run.ts 在进程内外部
// 服务桩上注册 autocomplete / metadata 两条路由，main-flow 用同一组常量
// 断言。只对专用查询词和专用 pxid 应答，别的请求照旧 503（上游不可用），
// 「上游 503 时候选为 0、resolve unavailable」那几个用例不受影响。
// #1158 拆 1/2 起按查询词前缀多脚本几类响应：慢响应（在途时间可控）、缺
// postcode、键盘流程（≥2 条字段完整）——三类都是纯测试数据，仍走真实的
// 适配器，不在正式代码里加 fake。这个模块不读环境变量（run.ts 和测试
// 进程都会 import）。

import { setTimeout as delay } from "node:timers/promises";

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

/** 慢响应的查询词前缀（#1158 拆 1/2）：autocomplete 延迟 SLOW_DELAY_MS
 *  后才回，在途时间可控。延迟必须小于适配器的超时 3000（app/address/
 *  addressfinder.server.ts 的 DEFAULT_TIMEOUT_MS），否则适配器按超时
 *  处理成 unavailable，桩白等。 */
export const SLOW_QUERY = "20 Slowpoke";
export const SLOW_DELAY_MS = 2000;
/** 慢响应的候选：label 用新地址，和 10 Lookup 的旧候选区分开。 */
export const SLOW_CANDIDATE = {
  id: "2-.F.1W.p.e2e$slow",
  label: "20 Slowpoke Street, Mount Eden, Auckland 1024",
  street: "20 Slowpoke Street",
  suburb: "Mount Eden",
  city: "Auckland",
  postcode: "1024",
  x: "174.7631833",
  y: "-36.8741833",
} as const;

/** 缺 postcode 候选的查询词前缀与专用 pxid（#1158 拆 1/2）：metadata 的
 *  postcode 是空串（上游乡村地址没给 postcode 的形状），适配器解析成空串。 */
export const PARTIAL_QUERY = "30 Partial";
export const PARTIAL_CANDIDATE = {
  id: "2-.F.1W.p.e2e$partial",
  label: "30 Partial Street, Mount Eden, Auckland",
  street: "30 Partial Street",
  suburb: "Mount Eden",
  city: "Auckland",
  postcode: "",
  x: "174.7621833",
  y: "-36.8731833",
} as const;

/** 键盘流程（#1157）的查询词前缀：两条字段完整的候选，方向键在它们之间
 *  移动高亮。suburb / city 用 LINZ 表里有的规范名。 */
export const KEYBOARD_QUERY = "40 Keyboard";
export const KEYBOARD_CANDIDATES = [
  {
    id: "2-.F.1W.p.e2e$kb1",
    label: "40 Keyboard Avenue, Mount Eden, Auckland 1024",
    street: "40 Keyboard Avenue",
    suburb: "Mount Eden",
    city: "Auckland",
    postcode: "1024",
    x: "174.7612833",
    y: "-36.8751833",
  },
  {
    id: "2-.F.1W.p.e2e$kb2",
    label: "42 Keyboard Avenue, Mount Eden, Auckland 1024",
    street: "42 Keyboard Avenue",
    suburb: "Mount Eden",
    city: "Auckland",
    postcode: "1024",
    x: "174.7613833",
    y: "-36.8752833",
  },
] as const;
/** 上游正常但 0 条候选（#2451）：发布页街道框下显示「没有找到」提示。 */
export const NO_MATCH_QUERY = "50 Nomatch";
/** 商家名的 0 条候选（#2452）：发布页 streetHelp 写明商家名不支持，
 *  场景用例输入商家名要看到「没有找到」。桩对不认识的查询回 503，503
 *  不显示「没有找到」（#2443 的 decided 评论），所以商家名要一个专门的
 *  前缀走上游 ok 但 0 条的同一条路。 */
export const BUSINESS_QUERY = "Countdown Nomatch";

/** 偏好大区（#2856）的查询词前缀：路由会先按 Requester 最近一张已发布
 *  Job 推 region_code，带了大区时适配器并发打两次 autocomplete（带
 *  region_code 与不带，#2854）再合并——本大区排前、按 pxid 去重。桩按
 *  region_code 分支：带 E 只回 Hamilton；不带回两条、Auckland 同名候选
 *  在前。桩的请求记录（/__stub/requests）只存 pathname，路由传没传
 *  region_code 只能靠第一条候选区分。 */
export const REGION_QUERY = "60 Region";
/** REGION_QUERY 场景的上游大区码：Waikato → E。 */
export const REGION_CODE = "E";
export const REGION_AUCKLAND_CANDIDATE = {
  id: "2-.F.1W.p.e2e$regionAkl",
  label: "60 Region Road, Mount Eden, Auckland 1024",
  street: "60 Region Road",
  suburb: "Mount Eden",
  city: "Auckland",
  postcode: "1024",
  x: "174.7641833",
  y: "-36.8771833",
} as const;
export const REGION_HAMILTON_CANDIDATE = {
  id: "2-.F.1W.p.e2e$regionHam",
  label: "60 Region Road, Hamilton Central, Waikato 3216",
  street: "60 Region Road",
  suburb: "Hamilton Central",
  city: "Hamilton",
  postcode: "3216",
  x: "175.2833333",
  y: "-37.7833333",
} as const;

/**
 * 一条候选在 autocomplete 响应里的形状。pxid 过 parseLookupId 的规则
 * （可打印 ASCII、无空白）。
 */
function completionOf(candidate: { id: string; label: string }): {
  a: string;
  pxid: string;
} {
  return { a: candidate.label, pxid: candidate.id };
}

/**
 * 一条候选在 metadata 响应里的形状：pxid 由 handler 回显，a 是完整地址，
 * 坐标 x = 经度、y = 纬度（#1832 按上游文档核实）。postcode 为空串就是
 * 「上游没给」（乡村地址常见），适配器按空串解析。
 */
function metadataOf(candidate: {
  id: string;
  label: string;
  suburb: string;
  city: string;
  postcode: string;
  x: string;
  y: string;
}): Record<string, string> {
  return {
    a: candidate.label,
    suburb: candidate.suburb,
    city: candidate.city,
    postcode: candidate.postcode,
    x: candidate.x,
    y: candidate.y,
  };
}

/** 原有候选拼成 handler 用的形状（上面的常量是给 main-flow 断言的）。 */
const LEGACY_CANDIDATE = {
  id: CANDIDATE_ID,
  label: CANDIDATE_LABEL,
  suburb: CANDIDATE_FIELDS.suburb,
  city: CANDIDATE_FIELDS.city,
  postcode: CANDIDATE_FIELDS.postcode,
  x: CANDIDATE_LNG,
  y: CANDIDATE_LAT,
} as const;

/** 没匹配上的查询词 / pxid：照旧按上游不可用回 503。 */
const UNAVAILABLE = {
  status: 503,
  contentType: "text/plain; charset=utf-8",
  body: "外部服务桩：地址补全只对专用查询词 / 专用 pxid 应答（#1833 起），其余按上游不可用回 503",
};

/** 专用 pxid → metadata 详情：handler 按它查，查不到回 UNAVAILABLE。 */
const METADATA_BY_PXID: Map<string, Record<string, string>> = new Map(
  [LEGACY_CANDIDATE, SLOW_CANDIDATE, PARTIAL_CANDIDATE, ...KEYBOARD_CANDIDATES].map(
    (candidate) => [candidate.id, metadataOf(candidate)] as const,
  ),
);

export function routeLookupIdCandidate(stub: ExternalApiStub): void {
  stub.route("/api/nz/address/autocomplete", ({ url }) => {
    const q = url.searchParams.get("q") ?? "";
    if (q.startsWith(CANDIDATE_QUERY)) {
      return completions([LEGACY_CANDIDATE]);
    }
    if (q.startsWith(SLOW_QUERY)) {
      // 慢响应：真等满 SLOW_DELAY_MS 再回（stub 的 handle 会 await
      // handler），e2e / 单测据此量在途时间。
      return delay(SLOW_DELAY_MS).then(() => completions([SLOW_CANDIDATE]));
    }
    if (q.startsWith(PARTIAL_QUERY)) {
      return completions([PARTIAL_CANDIDATE]);
    }
    if (q.startsWith(KEYBOARD_QUERY)) {
      return completions([...KEYBOARD_CANDIDATES]);
    }
    if (q.startsWith(REGION_QUERY)) {
      // 两条同名候选（同一条街）：带 E 只回 Hamilton；不带回两条、
      // Auckland 在前。适配器带 regionCode 时会再打一次不带 region 的
      // {q}（也走「不带」分支），合并后 Hamilton 排前、pxid 去重。
      if (url.searchParams.get("region_code") === REGION_CODE) {
        return completions([REGION_HAMILTON_CANDIDATE]);
      }
      return completions([
        REGION_AUCKLAND_CANDIDATE,
        REGION_HAMILTON_CANDIDATE,
      ]);
    }
    if (q.startsWith(NO_MATCH_QUERY)) {
      return completions([]);
    }
    if (q.startsWith(BUSINESS_QUERY)) {
      return completions([]);
    }
    return UNAVAILABLE;
  });
  stub.route("/api/nz/address/metadata", ({ url }) => {
    const pxid = url.searchParams.get("pxid") ?? "";
    const candidate = METADATA_BY_PXID.get(pxid);
    if (candidate === undefined) return UNAVAILABLE;
    return {
      contentType: "application/json",
      body: JSON.stringify({ pxid, ...candidate, success: true }),
    };
  });
}

/** autocomplete 的 JSON 应答体。 */
function completions(candidates: Array<{ id: string; label: string }>) {
  return {
    contentType: "application/json",
    body: JSON.stringify({
      completions: candidates.map(completionOf),
      success: true,
    }),
  };
}
