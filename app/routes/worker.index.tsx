// /worker 本身的落点（#235）：Worker 的正式首页是可抢工单列表，这里只做
// 302。角色门禁走 requireRole（未登录跳登录页、角色不符 403），与
// /worker/jobs 的行为一致；跳过去之后列表页自己还会再挡一次。
import { redirect } from "react-router";
import type { Route } from "./+types/worker.index";

import { requireRole } from "../auth/session.server";

export async function loader({ request }: Route.LoaderArgs) {
  await requireRole(request, "worker");
  return redirect("/worker/jobs");
}
