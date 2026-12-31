// 公共首页（#572）：React Router 模板的 Welcome（app/welcome/，已删）换成
// 简单首页——标题、一句介绍、去登录的链接，底部公开页脚（#1734）。语言取根
// 路由的（用户偏好 / lang cookie，#76），文案全部走字典（MASTER.md 第 5 节）。
// 已登录访问 / 按角色进角色首页（#1480 拆 1、#1524）；loader 只做这一件
// 事，不带页面数据。
import { redirect, useLoaderData, useRouteLoaderData } from "react-router";
import type { Route } from "./+types/home";
import type { loader as rootLoader } from "~/root";

import { roleHomePath } from "../auth/role-home";
import { getCurrentUser } from "../auth/session.server";
import { resolveLang, t } from "../i18n";
import { Button } from "../ui/button";
import { InvalidRoleNotice } from "../ui/invalid-role-notice";
import { PublicFooter } from "../ui/public-footer";

// 已登录访问 /：302 到角色首页（Requester → /requester/jobs，Worker →
// /worker/jobs，Operator → /operator/jobs），结束「已登录点登录又回 /」的
// 循环。未登录留在介绍页；角色值是未知脏值（users.role 没有 CHECK）时
// roleHomePath 回 /，不再和未登录一样渲染介绍页的「Log in」（点了 302 又
// 回 /，原地打转，AUTH-039），改渲染异常说明与退出登录入口（AUTH-039）。
// loader 只回布尔 invalidRole，不把脏角色值或 user 对象下发到页面。
export async function loader({ request }: Route.LoaderArgs) {
  const user = await getCurrentUser(request);
  if (user) {
    const home = roleHomePath(user.role);
    if (home !== "/") {
      throw redirect(home);
    }
    return { invalidRole: true };
  }
  return { invalidRole: false };
}

// loader 不返回语言，meta 仍从 matches 里找根路由；根路由出错时没有数据
// （loaderData 为 undefined），resolveLang 回落英文。
export function meta({ matches }: Route.MetaArgs) {
  const root = matches.find((match) => match?.id === "root");
  const lang = resolveLang(root?.loaderData?.lang);
  return [
    { title: t(lang, "common.home.metaTitle") },
    {
      name: "description",
      content: t(lang, "common.home.description"),
    },
  ];
}

export default function Home() {
  // 根 loader 没执行时（错误页）root 为 undefined，同样回落英文。
  const root = useRouteLoaderData<typeof rootLoader>("root");
  const lang = resolveLang(root?.lang);
  const { invalidRole } = useLoaderData<typeof loader>();

  // 角色无效的已登录账号（AUTH-039）：异常说明与退出登录入口，不见「Log
  // in」（loader 对已登录的正常角色 302，这一分支只有脏角色和未登录走到）。
  if (invalidRole) {
    return (
      <>
        <main className="container mx-auto flex flex-col items-center gap-6 px-4 py-24 text-center">
          <InvalidRoleNotice lang={lang} />
        </main>
        <PublicFooter lang={lang} />
      </>
    );
  }

  // 页脚与 <main> 平级（mt-auto 贴底）：footer 在 main 之外才有 contentinfo
  // 角色，后续 e2e 按页脚定位。已登录访客被 loader 重定向，页脚只出现在
  // 介绍页。
  return (
    <>
      <main className="container mx-auto flex flex-col items-center gap-6 px-4 py-24 text-center">
        <h1 className="text-3xl font-semibold">{t(lang, "common.home.title")}</h1>
        <p className="max-w-md text-sm text-muted-foreground">
          {t(lang, "common.home.description")}
        </p>
        <Button as="link" to="/login" size="lg">
          {t(lang, "common.home.login")}
        </Button>
      </main>
      <PublicFooter lang={lang} />
    </>
  );
}
