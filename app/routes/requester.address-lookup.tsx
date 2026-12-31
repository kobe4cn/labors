// /requester/address-lookup（#829，#441 拆 2/3，ADR 0011）：发布页的地址
// 查询资源路由，没有页面组件。POST 两种 intent（#441 人的决定：地址不进
// URL 和访问日志）：suggest 按片段查候选；resolve 按候选 id 取详情并把
// suburb / city 映射成 LINZ 中心点表的规范名（ADR 0009），映射不到返回
// unmatched + 上游给的街道和邮编（#969 部分 2，原 #955；suburb / city
// 仍不回上游原名——查不到的 suburb 填进表单会发布出 Service Area
// 外的 Job，留给手动填）。上游不可用返回 unavailable（200）：补全是增强，
// 不能把发布页拖成 500。地址是隐私数据：不写日志、响应不进共享缓存。
import { data, isRouteErrorResponse } from "react-router";
import type { Route } from "./+types/requester.address-lookup";

import { parseLookupId } from "../address/lookup-id";
import { getServerAddressLookup } from "../address/address-lookup.server";
import { requireRole } from "../auth/session.server";
import { isNetworkError } from "../form-network-error";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { getServerRepository } from "../db/repository.server";

// 地址片段指向用户家里的位置：与照片同款缓存策略（照 app/routes/photos.tsx），
// 查询结果只给当前会话，不进共享缓存。直接 POST 资源路由时 React Router
// 不走 headers() 导出（只有 .data 请求经过它），所以 action 的每个 data()
// 都自带 NO_STORE；headers() 保留给 .data 路径。
const NO_STORE = { "Cache-Control": "private, no-store" };

export function headers() {
  return NO_STORE;
}

/** 上游不可用的统一回包（200）：补全是增强，不能把发布页拖成 500。 */
function unavailable() {
  return data({ status: "unavailable" }, { status: 200, headers: NO_STORE });
}

// q 的字符白名单（本票 sandcastle:decided 评论，选项 A）：ASCII 字母数字、
// 半角空格、, . ' ’ & / -，加 Latin-1 与 Latin Extended-A 的字母（含毛利
// 语长音 ā ē ī ō ū，不含 × ÷）。挡住 C0 / DEL、反斜杠、@、:、全角与
// 近形斜杠、BOM、U+3164 填充符等；parseStrictText 挡不住其中几种，不用它。
const QUERY_WHITELIST = /^[A-Za-z0-9 ,.'’&\/\-À-ÖØ-öø-ſ]*$/;

// parseLookupId（#1833）：实现挪到 app/address/lookup-id.ts（发布页 action
// 回查坐标共用同一份），这里 re-export——requester.address-lookup.test.ts
// 用的是 route.parseLookupId，保持能用。
export { parseLookupId };

/**
 * 地址片段校验：一律查 trim 之前的原串——trim 只去首尾，夹在中间的控制
 * 字符、BOM 会留下。白名单外加两条：`/` 在白名单里（NZ 门牌的 2/15 写
 * 法），但开头 `/` 与含 `//` 的串拒（协议相对 / 路径形态）。长度：原串
 * 上限 200（适配器不限制长度，超长会原样发给 AddressFinder），trim 后
 * 3–100。返回 trim 后的串，无效返回 undefined。
 */
export function parseLookupQuery(v: unknown): string | undefined {
  if (typeof v !== "string" || v.length > 200) return undefined;
  if (!QUERY_WHITELIST.test(v)) return undefined;
  if (v.startsWith("/") || v.includes("//")) return undefined;
  const query = v.trim();
  // 原串开头是空白时，trim 后才露出开头的 /（如 " /evil.com"）：再查一次。
  if (query.startsWith("/")) return undefined;
  return query.length >= 3 && query.length <= 100 ? query : undefined;
}

export async function action({ request }: Route.ActionArgs) {
  // 跨站 POST 不能拿用户会话去查地址：先挡来源（资源路由没有 default，
  // return 裸响应即可，写法同 app/routes/logout.tsx）：跨站 Origin /
  // Origin: null 回空体 400（与 React Router 对 UI 路由 action 的 CSRF
  // 检查一致，#3632），外站 Referer 或无来源头仍 403。再挡角色，之后才
  // 组装 AddressLookup——凭据缺任何一个时 getServerAddressLookup 抛错走 500，
  // 不吞成 unavailable：缺 key 是配置错误，不该静默关掉补全（#938 验收
  // 后续项）。缺 key 的进程在启动挂点就已经起不来（#1360），走到这里的
  // 只有不经启动挂点的调用方。
  const forbidden = rejectCrossSitePost(request, { crossOriginStatus: 400 });
  if (forbidden) {
    return forbidden;
  }
  const user = await requireRole(request, "requester");
  const lookup = getServerAddressLookup();
  const form = await readFormData(request);
  const intent = form.get("intent");
  if (intent === "suggest") {
    // 无效片段按「没有候选」处理（200），不打上游：页面照常手动输入，
    // 恶意输入与普通打错字行为一致，不泄露校验细节。校验不通过也不查库。
    const query = parseLookupQuery(form.get("q"));
    if (query === undefined) {
      return data({ status: "ok", suggestions: [] }, { status: 200, headers: NO_STORE });
    }
    // 偏好大区（#2830，ADR 0011）：以本人最近一张已发布 Job 的地址推
    // region_code，让本大区候选排前。以 Organization 名义发的 Job 不算
    // （requesterId 是 orgId，ADR 0007），Repository 已排除。region_code
    // 只进上游请求参数（ADR 0017）：不下发浏览器、不进日志，推算失败
    // 退回不带 region——补全只是增强，不能拖垮查询本身。
    let regionCode: string | undefined;
    try {
      const job = await getServerRepository().getLatestPublishedJobForRequester(
        user.id,
      );
      if (job !== undefined) {
        // nz-suburbs 的数据约 234KB 且模块加载即建索引：动态 import，不在
        // 模块顶层引入（先例：本文件 resolve 分支的 resolveSuburb）。
        const { regionCodeFor } = await import("../address/region-code");
        regionCode = regionCodeFor(job.addressSuburb, job.addressCity);
      }
    } catch {
      regionCode = undefined;
    }
    const result = await lookup.suggest(
      query,
      regionCode === undefined ? undefined : { regionCode },
    );
    if (!result.ok) {
      return unavailable();
    }
    return data(
      { status: "ok", suggestions: result.suggestions },
      { status: 200, headers: NO_STORE },
    );
  }
  if (intent === "resolve") {
    // 无效 id 同样按「映射不到」处理（200）：页面退回手动输入。
    const id = parseLookupId(form.get("id"));
    if (id === undefined) {
      return data({ status: "unmatched" }, { status: 200, headers: NO_STORE });
    }
    const result = await lookup.details(id);
    // port 约定不抛错、不区分未知 id 与服务不可用，按不可用处理。
    if (!result.ok) {
      return unavailable();
    }
    // nz-suburbs 的数据约 234KB 且模块加载即建索引：动态 import，不在
    // 模块顶层引入（先例 app/routes/requester.jobs.new.tsx 的 lookupSuburb）。
    const { resolveSuburb } = await import("../core/nz-suburbs");
    const mapped = resolveSuburb(result.address.suburb, result.address.city);
    if (mapped === undefined) {
      // #969 部分 2（原 #955）：映射不到也把上游给的街道和邮编带回去，
      // 页面拿去回填（suburb / city 留给手动填）。street / postcode 为空串
      // 时照样带：过滤空值在页面侧 applyResolvedAddress 做，路由不判断。
      return data(
        {
          status: "unmatched",
          street: result.address.street,
          postcode: result.address.postcode,
        },
        { status: 200, headers: NO_STORE },
      );
    }
    return data(
      {
        status: "ok",
        address: {
          street: result.address.street,
          suburb: mapped.suburb,
          city: mapped.city,
          postcode: result.address.postcode,
        },
      },
      { status: 200, headers: NO_STORE },
    );
  }
  return data({ status: "invalid" }, { status: 400, headers: NO_STORE });
}

// 客户端这层同样按「补全是增强」降级（#3133，R6 JOB-017）：fetcher 提交
// 的 fetch 失败（断网抛 TypeError）、网关回 5xx 的 HTML 解码失败（抛普通
// Error）或上游网关 5xx（抛 status≥500 的 Response）时，整页会跳 root 的
// 500 错误页、表单全部丢失。clientAction 把这三种都转成 unavailable
//（与服务端降级同形）：无候选、可手填。服务端的正常结果原样返回——400
// invalid、400/403（return / throw 的裸 Response）、409（命令层 throw 的
// data）都不是网络问题，行为不变。
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  try {
    return await serverAction();
  } catch (error) {
    if (isNetworkError(error)) {
      return unavailable();
    }
    if (error instanceof Response) {
      if (error.status >= 500) {
        return unavailable();
      }
      throw error;
    }
    // RR 对 .data 响应 status≥400 且没有 X-Remix-Response 头时抛的是
    // ErrorResponseImpl（fetchAndDecodeViaTurboStream，router/utils）：有
    // status / statusText / internal / data 字段，但既不继承 Error 也不
    // 继承 Response，上面的 instanceof 分支都接不住——网关把 503 的 HTML
    // 页当响应体回来就是这条路，得用 isRouteErrorResponse 判。5xx 同样按
    // 上游不可用降级；4xx（如服务端 400/403 的裸页）不是网络问题，原样抛。
    if (isRouteErrorResponse(error)) {
      if (error.status >= 500) {
        return unavailable();
      }
      throw error;
    }
    // 非 Response 的 Error：网关把 5xx 的 HTML 页当响应体回来，单取数据的
    // 解码在 clientAction 之前就抛了。其余非 Error 的抛出值（命令层的
    // data 形 409 等）不是网络问题，原样往外抛。
    if (error instanceof Error) {
      return unavailable();
    }
    throw error;
  }
}
