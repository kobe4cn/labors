// /logout：只接收表单 POST 的 resource route，作废会话后跳回 /login。
// GET 不属于这个路由，由本文件的 loader 返回 405（Allow: POST）——没有
// loader 时框架对 GET 只会返回 400，体现不出「方法不对」。跨站 POST 不能
// 点掉用户的会话，先校验来源再清 cookie（app/http.server）。
import { redirect } from "react-router";
import type { Route } from "./+types/logout";

import { destroySession } from "../auth/session.server";
import { rejectCrossSitePost } from "../http.server";

export async function loader(_args: Route.LoaderArgs) {
  // 用 throw 而不是 return：中断渲染管线，语义等同「方法不允许」。
  throw new Response(null, { status: 405, headers: { Allow: "POST" } });
}

export async function action({ request }: Route.ActionArgs) {
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    return forbidden;
  }
  return redirect("/login", {
    headers: { "Set-Cookie": await destroySession(request) },
  });
}
