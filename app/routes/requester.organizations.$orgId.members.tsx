// Organization 成员页（#2179，#1478 拆 3/7；ADR 0007）：管理员看本
// Organization 的成员名单（显示名 + 完整手机号——人已拍板 2026-12-19：
// 成员页只有管理员能打开，管理员加人时本来就要核对完整号码），并按
// 手机号把已注册的 Requester 加为 Member（不发邀请，未注册的号码直接
// 拒绝）。非管理员的 Member、非成员 Requester、Worker、Operator、不存在
// 或形状非法的 orgId，访问页面与 .data 一律 403：布局 loader 与本页
// loader 并行跑，.data 请求直达本页 loader，门禁在本模块里自己做，命令层
// （listOrganizationMembers / addOrganizationMember）再实时查一次兜底。
// 数据经命令层一次取回，查库次数固定，不随成员数增长。加人的错误已由
// 命令层映射成 HTTP 状态（非法 / 未注册 / 不是 Requester → 404，已是
// 成员 → 409，权限 → 403），action 按 status 转成页面提示、留在本页，
// 不写库的失败路径没有副作用。
import {
  data,
  Form,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";

import type { Route } from "./+types/requester.organizations.$orgId.members";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import {
  getServerMarketplace,
  getServerOrganizations,
} from "../core/marketplace.server";
import { readFormData } from "../form.server";
import { formResultOf } from "../form-result";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import type { Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { Field, Input } from "../ui/field";
import { PageHeader } from "../ui/page-header";

/** action 回给页面的提示标记：added 成功，其余两种失败留在本页。 */
export type MembersActionData = {
  added?: true;
  alreadyMember?: true;
  addFailed?: true;
};

/**
 * 已经带着 HTTP 状态的错误：本 action 或命令层抛出的 Response（302 / 403）
 * 与 data() 生成的 DataWithResponseInit（400 / 403 / 404 / 409）。写法同
 * requester.organizations.$orgId.payment-method（#1923）。
 */
function isErrorResponse(error: unknown): boolean {
  return (
    error instanceof Response ||
    (typeof error === "object" &&
      error !== null &&
      "type" in error &&
      (error as { type?: unknown }).type === "DataWithResponseInit")
  );
}

/** 命令层 data() 抛出的 HTTP 状态；Response 或普通错误不是这个形状，undefined。 */
function thrownDataStatus(error: unknown): number | undefined {
  if (isErrorResponse(error) && !(error instanceof Response)) {
    return (error as { init?: ResponseInit }).init?.status;
  }
  return undefined;
}

export async function loader({ request, params }: Route.LoaderArgs) {
  // 顺序：未登录 302 → 非 requester 403 → 命令层校验 orgId 形状并实时查库
  // 确认是本 Organization 的管理员（普通 Member、非成员、不存在的 org
  // 统一 403，不区分不存在与无权）。
  const user = await requireRole(request, "requester");
  const members = await commandsFor(
    user,
    getServerMarketplace(),
    getServerOrganizations(),
  ).listOrganizationMembers(params.orgId);
  const lang = await getLang(request, { user });
  // 命令层已按视图白名单裁剪（角色 + 身份，不含付款上限），原样下发。
  return { lang, members };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 302 / 403 时框架不走本模块的 meta，loaderData 回落默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "organizations.members.metaTitle") },
  ];
}

export async function action({ request, params }: Route.ActionArgs) {
  // 顺序：同源校验 → 角色门禁 → 读表单。前两步的 403 直接抛出，不在
  // 下面的 try 里：它们不是故障，不记日志。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "requester");
  const form = await readFormData(request);
  // 只支持 intent=add（本页唯一的写操作）；缺 intent 或别的值是请求
  // 格式错，400 抛出。
  if (form.get("intent") !== "add") {
    throw data(null, { status: 400 });
  }
  // 手机号按不可信原样传给命令层：normalizePhone 在 core 里拒绝非字符串
  // （含 File）、控制字符、全角近形等一切不合法输入，路由层不写第二份校验。
  const phone: unknown = form.get("phone");
  try {
    await commandsFor(
      user,
      getServerMarketplace(),
      getServerOrganizations(),
    ).addOrganizationMember(params.orgId, phone);
    return data<MembersActionData>({ added: true });
  } catch (error) {
    // 命令层映射好的失败：409 已是成员、400 / 403 / 404 统一提示（不
    // 区分未注册、格式非法与对方不是 Requester，避免用报错探测注册表）。
    // 返回体只有标记，不带手机号，也不把失败写进日志——都不是故障。
    const status = thrownDataStatus(error);
    if (status === 409) {
      return data<MembersActionData>({ alreadyMember: true }, { status: 409 });
    }
    if (status === 400 || status === 403 || status === 404) {
      return data<MembersActionData>({ addFailed: true }, { status });
    }
    if (isErrorResponse(error)) {
      throw error;
    }
    // 其余是意外错误：只记错误名（命令层错误信息可能带输入），回干净的 500。
    console.error(
      "organization members action failed",
      error instanceof Error ? error.name : typeof error,
    );
    throw data(null, { status: 500 });
  }
}

function roleLabel(lang: Lang, role: "admin" | "member"): string {
  switch (role) {
    case "admin":
      return t(lang, "organizations.role.admin");
    case "member":
      return t(lang, "organizations.role.member");
  }
}

export default function OrganizationMembersPage() {
  const { lang, members } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";

  // actionData 只认对象：非对象值（如裸 Response 解析出的 ""）当作没有。
  const result = formResultOf(actionData);

  const columns: DataTableColumn<(typeof members)[number]>[] = [
    {
      key: "member",
      header: t(lang, "organizations.members.column.member"),
      render: (row) => (
        <span className="font-medium">
          {row.displayName ?? t(lang, "organizations.members.noDisplayName")}
        </span>
      ),
    },
    {
      key: "phone",
      header: t(lang, "organizations.members.column.phone"),
      render: (row) => <span className="tabular-nums">{row.phone}</span>,
    },
    {
      key: "role",
      header: t(lang, "organizations.members.column.role"),
      render: (row) => (
        <span
          data-member-role={row.role}
          className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground"
        >
          {roleLabel(lang, row.role)}
        </span>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "organizations.members.title")}
        description={t(lang, "organizations.members.description")}
      />
      {result?.added ? (
        <Alert tone="success">{t(lang, "organizations.members.added")}</Alert>
      ) : null}
      {result?.alreadyMember ? (
        <Alert tone="warning">
          {t(lang, "organizations.members.error.alreadyMember")}
        </Alert>
      ) : null}
      {result?.addFailed ? (
        <Alert tone="destructive">
          {t(lang, "organizations.members.error.addFailed")}
        </Alert>
      ) : null}
      <DataTable
        columns={columns}
        rows={members}
        getRowKey={(row) => row.userId}
        // 正常组织至少有创建者本人，走不到空态；仍给一条文案兜住并发
        // 移除本人的极端场景。
        empty={<span>{t(lang, "organizations.members.empty")}</span>}
      />
      <Card>
        <Form method="post" className="flex flex-col gap-4">
          <input type="hidden" name="intent" value="add" />
          <p className="font-semibold">
            {t(lang, "organizations.members.add.heading")}
          </p>
          <Field
            label={t(lang, "organizations.members.field.phone")}
            help={t(lang, "organizations.members.field.phoneHelp")}
          >
            {(control) => (
              <Input
                {...control}
                name="phone"
                type="tel"
                autoComplete="off"
                // 格式校验在命令层（normalizePhone），控件不设限制。
              />
            )}
          </Field>
          <div>
            <Button
              type="submit"
              loading={submitting}
              loadingLabel={t(lang, "organizations.members.submitting")}
            >
              {t(lang, "organizations.members.submit")}
            </Button>
          </div>
        </Form>
      </Card>
    </div>
  );
}
