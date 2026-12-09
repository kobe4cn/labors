// /requester 本身的落点（142）：Requester 的正式首页是「我的工单」列表，
// 这里只做 302。角色门禁走 requireRole（未登录跳登录页、角色不符 403），
// 与 /requester/jobs 的行为一致；跳过去之后列表页自己还会再挡一次。
import { redirect } from "react-router";
import type { Route } from "./+types/requester.index";

import { requireRole } from "../auth/session.server";

export async function loader({ request }: Route.LoaderArgs) {
  await requireRole(request, "requester");
  return redirect("/requester/jobs");
}
