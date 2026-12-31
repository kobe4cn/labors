// /worker/suburbs（#2459，资料页城区选择 1/4）：Worker 资料页「先选城市、
// 再选城区」的城区名单资源路由，没有页面组件。POST 城市、返回该城市的
// LINZ 城区名（只含名称、不带坐标）。选 POST 不选 GET ?city=（#2459
// sandcastle:decided）：Worker 选的常驻城市属于个人地址类数据，不进 URL
// 和访问日志，做法同 requester/address-lookup。城市无效按空名单返回
// （200），页面照常手动输入，不泄露校验细节。
import { data } from "react-router";
import type { Route } from "./+types/worker.suburbs";

import { getCurrentUser } from "../auth/session.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";

// 城区名单来自用户资料页：与照片同款缓存策略，只给当前会话，不进共享
// 缓存。直接 POST 资源路由不走 headers() 导出（只有 .data 请求经过它），
// 所以 action 的 data() 自带 NO_STORE；headers() 保留给 .data 路径。
const NO_STORE = { "Cache-Control": "private, no-store" };

export function headers() {
  return NO_STORE;
}

export async function action({ request }: Route.ActionArgs) {
  // 跨站 POST 不能拿用户会话查城区名单：先挡来源，再挡角色（资源路由
  // 没有 default，return 裸响应即可，写法同 requester.address-lookup）：
  // 跨站 Origin / Origin: null 回空体 400（与 React Router 对 UI 路由
  // action 的 CSRF 检查一致，#3632），外站 Referer 或无来源头仍 403。
  const forbidden = rejectCrossSitePost(request, { crossOriginStatus: 400 });
  if (forbidden) {
    return forbidden;
  }
  // 未登录 401、非 Worker 403：接口门禁不用 requireRole——它对未登录是
  // 302 跳登录页，接口要的是 401（同 worker/job-list-events）。资源路由
  // 没有 default，抛出的 4xx 原样返回，不经过 root 的 ErrorBoundary。
  const user = await getCurrentUser(request);
  if (user === undefined) {
    throw new Response(null, { status: 401 });
  }
  if (user.role !== "worker") {
    throw new Response(null, { status: 403 });
  }
  const form = await readFormData(request);
  // nz-suburbs 的数据约 234KB 且模块加载即建索引：动态 import，不在模块
  // 顶层引入（先例 requester.address-lookup 的 resolveSuburb）。nz-suburbs
  // 没有 .server 后缀，靠所有调用方动态 import 才没进客户端包——静态
  // import 会让 smoke:prod 的 bundle 特征串检查变红。
  const { listSuburbsForCity } = await import("../core/nz-suburbs");
  const suburbs = listSuburbsForCity(form.get("city"));
  return data({ suburbs }, { status: 200, headers: NO_STORE });
}
