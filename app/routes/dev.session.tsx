// 开发会话切换的 resource route：只接收表单 POST，写 cookie 后跳回来源页。
// 不是登录，也不做权限判断（#5 决定 4）。
import { redirect } from "react-router";
import type { Route } from "./+types/dev.session";

import {
  DEV_USERS,
  getDevSession,
  requireDev,
  serializeDevSession,
} from "../dev-session.server";
import { resolveLang } from "../i18n";

// GET 不属于这个 resource 路由：开发环境跳回 /dev，生产同样 404。
export async function loader() {
  requireDev();
  throw redirect("/dev");
}

export async function action({ request }: Route.ActionArgs) {
  requireDev();

  const form = await request.formData();
  const submittedUserId = form.get("userId");
  const current = await getDevSession(request);
  // 非法 userId 保留原会话用户，而不是报错：切换器只在开发环境出现。
  const user =
    typeof submittedUserId === "string"
      ? DEV_USERS.find((candidate) => candidate.id === submittedUserId)
      : undefined;

  return redirect(request.headers.get("Referer") ?? "/dev", {
    headers: {
      "Set-Cookie": await serializeDevSession({
        userId: user?.id ?? current.user.id,
        lang: resolveLang(form.get("lang")),
      }),
    },
  });
}
