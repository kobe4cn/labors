// /logout：只接收表单 POST 的 resource route，作废会话后跳回 /login。
// GET 不属于这个路由，由框架返回 405。
import { redirect } from "react-router";
import type { Route } from "./+types/logout";

import { destroySession } from "../auth/session.server";

export async function action({ request }: Route.ActionArgs) {
  return redirect("/login", {
    headers: { "Set-Cookie": await destroySession(request) },
  });
}
