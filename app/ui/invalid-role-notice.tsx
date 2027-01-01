// 角色无效的已登录账号提示（AUTH-039，#3740）：users.role 是白名单外的
// 脏值时，/ 与 /login 都渲染这组说明加退出登录表单，不再显示会原地跳回
// /login 的入口；/account（#3873）与 Assignment 聊天页（#3893）渲染下面
// 的整页版 InvalidRolePage——这类账号不进任何角色外壳。
// 语言由调用方传入（同 public-footer.tsx 的约定）。
import { t, type Lang } from "../i18n";
import { Button } from "./button";

export function InvalidRoleNotice({ lang }: { lang: Lang }) {
  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <h1 className="text-2xl font-semibold">
        {t(lang, "common.home.invalidRole.title")}
      </h1>
      <p className="max-w-md text-sm text-muted-foreground">
        {t(lang, "common.home.invalidRole.body")}
      </p>
      {/* 退出登录（#1480 拆 2/4 同款写法）：/logout 是没有组件的 resource
          route，必须用原生 <form> 整页提交（React Router 的 <Form> 走
          fetch）。 */}
      <form method="post" action="/logout">
        <Button type="submit" variant="secondary" size="lg">
          {t(lang, "common.ui.signOut")}
        </Button>
      </form>
    </div>
  );
}

/** 角色无效时的整页内容（#3873、#3893）：登记在角色布局之外、自己选外壳
 *  的页面（/account、Assignment 聊天页）用它——说明与退出登录居中排在
 *  <main> 里，不带任何角色外壳。/ 与 /login 的版式各不相同（带页脚、
 *  卡片内），各自排版、复用上面的 InvalidRoleNotice。 */
export function InvalidRolePage({ lang }: { lang: Lang }) {
  return (
    <main className="container mx-auto flex flex-col items-center gap-6 px-4 py-24 text-center">
      <InvalidRoleNotice lang={lang} />
    </main>
  );
}
