// /lang：切换界面语言的 resource route（#76），只接收表单 POST、无组件。
// 已登录把语言写进 users.lang（换浏览器登录仍生效），未登录只写 lang cookie；
// 无论是否登录都写 cookie，保持未登录期间的选择。跨站 POST 不写库不写
// cookie（app/http.server 的同源校验，写法同 app/routes/logout.tsx）。
// redirectTo 过共用的 safeRedirectTo（#75，全仓只有一份跳转校验）。
import { redirect } from "react-router";
import type { Route } from "./+types/lang";

import { getCurrentUser, safeRedirectTo } from "../auth/session.server";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { resolveLang } from "../i18n";
import { serializeLangCookie } from "../i18n/lang.server";

export async function action({ request }: Route.ActionArgs) {
  // 跨站 POST 不能替用户改语言偏好：先挡来源，再碰库和 cookie。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    // 保留 return 而不是 throw（#698 拆 3 的结论）：本路由无组件（见文件
    // 头注释），return 与 throw 都直接得到 403，改 throw 没有收益。
    return forbidden;
  }

  const form = await readFormData(request);
  const lang = resolveLang(form.get("lang"));
  const user = await getCurrentUser(request);
  if (user) {
    await getServerRepository().updateUserLang(user.id, lang);
  }
  return redirect(safeRedirectTo(form.get("redirectTo")), {
    headers: { "Set-Cookie": await serializeLangCookie(lang) },
  });
}
