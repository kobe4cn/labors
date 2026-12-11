// 公共首页（#572）：React Router 模板的 Welcome（app/welcome/，已删）换成
// 简单首页——标题、一句介绍、去登录的链接。没有自己的 loader，语言取根
// 路由的（用户偏好 / lang cookie，#76），文案全部走字典（MASTER.md 第 5 节）。
import { useRouteLoaderData } from "react-router";
import type { Route } from "./+types/home";
import type { loader as rootLoader } from "~/root";

import { resolveLang, t } from "../i18n";
import { Button } from "../ui/button";

// home 没有 loader，meta 的语言从 matches 里找根路由；根路由出错时没有
// 数据（loaderData 为 undefined），resolveLang 回落英文。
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

  return (
    <main className="container mx-auto flex flex-col items-center gap-6 px-4 py-24 text-center">
      <h1 className="text-3xl font-semibold">{t(lang, "common.home.title")}</h1>
      <p className="max-w-md text-sm text-muted-foreground">
        {t(lang, "common.home.description")}
      </p>
      <Button as="link" to="/login" size="lg">
        {t(lang, "common.home.login")}
      </Button>
    </main>
  );
}
