// 隐私政策公开页（#1717）：未登录可访问——项目没有全局放行名单，不写
// requireUser 类门禁即为公开。语言照 home 的写法取根路由 loader 的（用户
// 偏好 / lang cookie），正文全部来自 app/legal 的文案文件，页面只负责渲染；
// 底部公开页脚已接上（#1734），登录页入口仍由 #1718 接上。
import { useRouteLoaderData } from "react-router";
import type { Route } from "./+types/privacy";
import type { loader as rootLoader } from "~/root";

import { legalDoc } from "../legal";
import { resolveLang, t } from "../i18n";
import { LegalPage } from "../ui/legal-page";
import { PublicFooter } from "../ui/public-footer";

// loader 不返回语言，meta 从 matches 里找根路由（写法同 home.tsx）；根路由
// 出错时没有数据，resolveLang 回落英文。
export function meta({ matches }: Route.MetaArgs) {
  const root = matches.find((match) => match?.id === "root");
  const lang = resolveLang(root?.loaderData?.lang);
  return [
    { title: t(lang, "legal.privacy.metaTitle") },
    {
      name: "description",
      content: t(lang, "legal.privacy.metaDescription"),
    },
  ];
}

export default function Privacy() {
  // 根 loader 没执行时（错误页）root 为 undefined，同样回落英文。
  const root = useRouteLoaderData<typeof rootLoader>("root");
  const lang = resolveLang(root?.lang);
  const doc = legalDoc("privacy", lang);

  // 页脚与 LegalPage 的 <main> 平级：footer 在 main 之外才有 contentinfo 角色。
  return (
    <>
      <LegalPage
        doc={doc}
        updatedLine={`${t(lang, "legal.updated")}${t(lang, "common.punct.colon")}${doc.updated}`}
        draftTitle={t(lang, "legal.draftBanner.title")}
        draftBody={t(lang, "legal.draftBanner.body")}
      />
      <PublicFooter lang={lang} />
    </>
  );
}
