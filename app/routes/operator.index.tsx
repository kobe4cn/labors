// /operator 本身的落点：Category 列表是运营后台当前的正式首页，这里只做
// 302。权限门禁走 requireOperator（未登录跳登录页、非 Operator 403），
// 与 /operator/categories 的行为一致；跳过去之后列表页自己还会再挡一次。
import { redirect } from "react-router";
import type { Route } from "./+types/operator.index";

import { requireOperator } from "../auth/session.server";

export async function loader({ request }: Route.LoaderArgs) {
  await requireOperator(request);
  return redirect("/operator/categories");
}
