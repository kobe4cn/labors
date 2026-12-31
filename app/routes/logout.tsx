// /logout：作废会话的 resource route。会话有状态、只能由表单 POST 作废：
// GET 不登出，重定向到首页（issue 219：之前返回空响应体的 405，浏览器只会
// 显示自带的错误页）。跨站 POST 不能点掉用户的会话，先校验来源再清
// cookie（app/http.server）。退出后同样回首页 `/`（#1525：未登录的首页带
// 去登录的链接；固定目标，不收跳转参数）。
import { redirect } from "react-router";
import type { Route } from "./+types/logout";

import { destroySession } from "../auth/session.server";
import { rejectCrossSitePost } from "../http.server";

export async function loader(_args: Route.LoaderArgs) {
  // GET 不登出：重定向到首页（固定目标，不收跳转参数）。
  throw redirect("/");
}

export async function action({ request }: Route.ActionArgs) {
  // 资源路由传 crossOriginStatus: 400，与 React Router 对 UI 路由 action 的
  // CSRF 检查回 400 一致（app/http.server、#3632）。拒绝仍要在 destroySession
  // 之前 return：跨站请求不能清 cookie。
  const forbidden = rejectCrossSitePost(request, { crossOriginStatus: 400 });
  if (forbidden) {
    // 保留 return 而不是 throw（#698 拆 3 的结论）：本路由是 resource
    // route、没有 default 组件，return 与 throw 都直接得到不带页面的跨站
    // 拒绝码，改 throw 没有收益。
    return forbidden;
  }
  return redirect("/", {
    headers: { "Set-Cookie": await destroySession(request) },
  });
}
