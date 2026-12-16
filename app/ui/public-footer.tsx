// 公开页脚（#1734）：首页介绍页、/privacy、/terms 三张公开页底部的隐私政策
// 与服务条款入口。只放公开页，不进 Worker / Requester / Operator 的角色外壳
// （#1427 的 decided 评论），也不改 root.tsx——角色外壳靠 h-full 贴底，全局
// 页脚会挤占外壳高度。语言由调用方传入（同 money.tsx 的约定，组件不 import
// 字典以外的语言来源）：登录页的语言来自它自己的 loader，渲染测试 stub 里也
// 没有 root 路由。
import { Link } from "react-router";

import { t, type Lang } from "../i18n";

export function PublicFooter({ lang }: { lang: Lang }) {
  return (
    <footer className="mt-auto flex flex-wrap items-center justify-center gap-x-6 gap-y-2 border-t border-border px-4 py-6 text-sm text-muted-foreground">
      <Link to="/privacy">{t(lang, "legal.link.privacy")}</Link>
      <Link to="/terms">{t(lang, "legal.link.terms")}</Link>
    </footer>
  );
}
