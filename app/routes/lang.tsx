// /lang：切换界面语言的 resource route（#76），只接收表单 POST、无组件。
// 已登录把语言写进 users.lang（换浏览器登录仍生效），未登录只写 lang cookie；
// 无论是否登录都写 cookie，保持未登录期间的选择。跨站 POST 不写库不写
// cookie（app/http.server 的同源校验，写法同 app/routes/logout.tsx）。
import { redirect } from "react-router";
import type { Route } from "./+types/lang";

import { getCurrentUser } from "../auth/session.server";
import { getServerRepository } from "../db/repository.server";
import { rejectCrossSitePost } from "../http.server";
import { resolveLang } from "../i18n";
import { serializeLangCookie } from "../i18n/lang.server";

/**
 * 只放行站内路径：以 / 开头、且不以 // 或 /\ 开头（协议相对 URL、反斜杠
 * 变体都挡掉），其余回落 /。#75 落地共用 safeRedirectTo 后换过去。
 */
function safeRedirectTo(value: FormDataEntryValue | null): string {
  if (typeof value !== "string") {
    return "/";
  }
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) {
    return "/";
  }
  return value;
}

export async function action({ request }: Route.ActionArgs) {
  // 跨站 POST 不能替用户改语言偏好：先挡来源，再碰库和 cookie。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    return forbidden;
  }

  const form = await request.formData();
  const lang = resolveLang(form.get("lang"));
  const user = await getCurrentUser(request);
  if (user) {
    await getServerRepository().updateUserLang(user.id, lang);
  }
  return redirect(safeRedirectTo(form.get("redirectTo")), {
    headers: { "Set-Cookie": await serializeLangCookie(lang) },
  });
}
