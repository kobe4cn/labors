// 账号页（ADR 0013，#1030，#708 拆 2/3）：所有已登录角色共用的 /account，
// 本人填写、修改、清空自己的姓名。登记在三个角色布局之外（见 app/routes.ts
// 的注释），页面自己按 user.role 选外壳（写法同聊天页）；门禁全在本路由：
// 未登录 302 到 /login。姓名只在本页 loader 下发给本人，不进 root loader、
// 日志或错误信息；错误码只带回错误码本身，不回显提交的姓名原文。
import { useEffect, useState } from "react";
import {
  Form,
  data,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";

import type { Route } from "./+types/account";
import { requireUser } from "../auth/session.server";
import { parseDisplayName, type ParsedDisplayName } from "../core/display-name";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { userDisplayName } from "../operator/user-names";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { Field, Input } from "../ui/field";
import { PageHeader } from "../ui/page-header";
import {
  operatorNavItems,
  requesterNavItems,
  workerNavItems,
} from "../ui/role-navs";
import { OperatorShell } from "../ui/shell-operator";
import { RequesterShell } from "../ui/shell-requester";
import { WorkerShell } from "../ui/shell-worker";

/** action 400 的载荷：只带错误码（parseDisplayName 的失败分支），不回传
 * 提交的姓名原文（ADR 0013）。显式类型收住 data() 的推导，页面按码取文案。 */
type DisplayNameError = Extract<ParsedDisplayName, { error: unknown }>;

export async function loader({ request }: Route.LoaderArgs) {
  // requireUser 拿到的 user 已带 displayName（列为 NULL 时读回不带这个键），
  // 不再查库。
  const user = await requireUser(request);
  const lang = await getLang(request);
  return {
    lang,
    role: user.role,
    // Operator 外壳的顶栏显示名与侧栏入口要用（同聊天页）。
    userId: user.id,
    isFinance: user.operatorPermission === "finance",
    displayName: user.displayName ?? "",
  };
}

export async function action({ request }: Route.ActionArgs) {
  // 跨站 POST 不能写库：先挡来源再读请求体。403 要 throw 交给 root
  // ErrorBoundary：return 裸 Response 会变成 actionData（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireUser(request);
  const form = await readFormData(request);
  // 字段数先自己挡（parseDisplayName 管不到 getAll）：缺字段、重复字段
  // 都是 400，缺字段不是清空；File 值也不是字符串，同样 400。
  const values = form.getAll("displayName");
  const invalid: DisplayNameError = { error: "invalid" };
  if (values.length !== 1 || typeof values[0] !== "string") {
    return data(invalid, { status: 400 });
  }
  // 校验只走 #1029 的 parseDisplayName（同一条规则全仓只有一份）。
  const parsed = parseDisplayName(values[0]);
  if ("error" in parsed) {
    // 400 只带错误码，不回传提交的姓名原文（ADR 0013）。
    return data(parsed satisfies DisplayNameError, { status: 400 });
  }
  const repo = getServerRepository();
  // value 为 null 就是清空（库里变回 NULL）。
  await repo.updateUserDisplayName(user.id, parsed.value);
  // 成功带 saved 回页面显示「已保存」提示（#2832）；框架照常重验证
  // loader，输入框拿到新姓名。
  return data({ saved: true as const });
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 未登录 302 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "account.metaTitle") }];
}

export default function AccountPage() {
  const { lang, role, userId, isFinance, displayName } =
    useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  // 400（载荷带 error）时错误只按错误码取文案；成功（带 saved）不算
  // 错误。
  const errorText =
    actionData !== undefined && "error" in actionData
      ? t(lang, `account.error.${actionData.error}`)
      : undefined;
  const saved = actionData !== undefined && !("error" in actionData);
  // 400 时输入框回到 loader 的旧值、不留在提交值上（ADR 0013 不回显姓名
  // 原文）：React Router 只在重定向后重置非受控输入框，非重定向的响应
  // 不重置，所以按「动作结果 + 当前姓名」换 key 重挂，defaultValue 重新
  // 生效。但连续两次以上 400 时动作状态和姓名都不变，只按这两个拼 key
  // 第二次起不再重挂，输入框就留着刚提交的非法原文（#3692）——所以每
  // 次拿到新的 actionData（对象身份变化）都在 effect 里递增计数，key 拼
  // 上计数，保证每个动作结果都重挂一次。成功后框架重验证 loader，姓名
  // 变化本身也换 key 重挂成新值，行为保留。
  const [actionSeq, setActionSeq] = useState(0);
  useEffect(() => {
    // 没有动作结果（首次挂载 / 整页加载）不计数。
    if (actionData !== undefined) {
      setActionSeq((n) => n + 1);
    }
  }, [actionData]);
  let inputKeyState: "fresh" | "rejected" | "saved";
  if (actionData === undefined) {
    inputKeyState = "fresh";
  } else if ("error" in actionData) {
    inputKeyState = "rejected";
  } else {
    inputKeyState = "saved";
  }
  const inputKey = `${inputKeyState}:${actionSeq}:${displayName}`;

  const content = (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "account.title")}
        description={t(lang, "account.description")}
      />
      <Form method="post">
        <Card>
          <CardTitle>{t(lang, "account.name.label")}</CardTitle>
          <div className="mt-4 flex flex-col gap-4">
            <Field
              label={t(lang, "account.name.label")}
              help={t(lang, "account.name.help")}
              error={errorText}
            >
              {(control) => (
                <Input
                  key={inputKey}
                  {...control}
                  name="displayName"
                  type="text"
                  autoComplete="name"
                  defaultValue={displayName}
                />
              )}
            </Field>
            <div className="flex items-center gap-3">
              <Button
                type="submit"
                loading={submitting}
                loadingLabel={t(lang, "account.saving")}
              >
                {t(lang, "account.save")}
              </Button>
              {/* 「已保存」提示（#2832）：写法同 worker.me 的资料表单，只在
                  成功响应后渲染；400 时只留唯一的错误提示。 */}
              {saved && (
                <p role="status" className="text-sm text-muted-foreground">
                  {t(lang, "account.saved")}
                </p>
              )}
            </div>
          </div>
        </Card>
      </Form>
    </div>
  );

  // 页面在三个角色布局之外，自己按角色选外壳（导航共用
  // app/ui/role-navs.ts，与布局同款）。/account 不是业务导航项，
  // activeKey 不匹配任何入口（高亮为空）。
  if (role === "worker") {
    return (
      <WorkerShell
        title={t(lang, "account.title")}
        nav={workerNavItems(lang)}
        activeKey={null}
        navLabel={t(lang, "worker.shell.navLabel")}
      >
        {content}
      </WorkerShell>
    );
  }
  if (role === "requester") {
    const { nav, mobileNav } = requesterNavItems(lang);
    return (
      <RequesterShell
        nav={nav}
        mobileNav={mobileNav}
        activeKey={null}
        postJobLabel={t(lang, "common.nav.requester.postJob")}
        postJobTo="/requester/jobs/new"
        userMenuLabel={t(lang, "common.ui.userMenu")}
        navLabel={t(lang, "requester.shell.navLabel")}
        mobileNavLabel={t(lang, "requester.shell.mobileNavLabel")}
        signOutLabel={t(lang, "common.ui.signOut")}
      >
        {content}
      </RequesterShell>
    );
  }
  return (
    <OperatorShell
      nav={operatorNavItems(lang, isFinance)}
      activeKey="account"
      operatorName={userDisplayName(lang, userId, displayName)}
      permissionLabel={t(
        lang,
        isFinance
          ? "common.operator.permission.finance"
          : "common.operator.permission.general",
      )}
      collapseLabel={t(lang, "common.ui.collapseSidebar")}
      expandLabel={t(lang, "common.ui.expandSidebar")}
      navLabel={t(lang, "operator.shell.navLabel")}
      badgeLabel={t(lang, "operator.shell.badge")}
    >
      {content}
    </OperatorShell>
  );
}
