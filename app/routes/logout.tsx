// /logout：只接收表单 POST 的 resource route，作废会话后跳回 /login。
// GET 不属于这个路由，由框架返回 405。跨站 POST 不能点掉用户的会话，
// 先校验来源再清 cookie（app/http.server）。
import { redirect } from "react-router";
import type { Route } from "./+types/logout";

import { destroySession } from "../auth/session.server";
import { rejectCrossSitePost } from "../http.server";

export async function action({ request }: Route.ActionArgs) {
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    return forbidden;
  }
  return redirect("/login", {
    headers: { "Set-Cookie": await destroySession(request) },
  });
}
