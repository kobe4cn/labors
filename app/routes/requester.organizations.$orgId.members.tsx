// Organization 成员页（#2179，#1478 拆 3/7；#2180 拆 4/7；ADR 0007）：管理
// 员看本 Organization 的成员名单（显示名 + 完整手机号——人已拍板
// 2026-12-19：成员页只有管理员能打开，管理员加人时本来就要核对完整号
// 码），并按手机号把已注册的 Requester 加为 Member（不发邀请，未注册的
// 号码直接拒绝），或移除成员行（核心层禁止移除最后一个管理员，沿用现有
// 行为不另加兜底规则）；Member 行还能按 NZD 设置、撤销单人付款上限
//（#2181，ADR 0010；管理员不受上限约束，管理员行没有这两个操作）。非管理员的 Member、非成员 Requester、Worker、
// Operator、不存在或形状非法的 orgId，访问页面与 .data 一律 403：布局
// loader 与本页 loader 并行跑，.data 请求直达本页 loader，门禁在本模块里
// 自己做，命令层（listOrganizationMembers / addOrganizationMember /
// removeOrganizationMember）再实时查一次兜底。
// 数据经命令层一次取回，查库次数固定，不随成员数增长。加人与移除的错误
// 已由命令层映射成 HTTP 状态（非法 / 未注册 / 不是 Requester、成员不存在
// → 404，已是成员 / 最后一个管理员 → 409，权限 → 403），action 按
// status 转成页面提示、留在本页，不写库的失败路径没有副作用。
import { useState } from "react";
import {
  data,
  Form,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
  useSubmit,
} from "react-router";

import type { Route } from "./+types/requester.organizations.$orgId.members";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import type { AuditAction, AuditEntry } from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import {
  getServerMarketplace,
  getServerOrganizations,
} from "../core/marketplace.server";
import { readFormData } from "../form.server";
import { formResultOf } from "../form-result";
import { rejectCrossSitePost } from "../http.server";
import { isErrorResponse, thrownDataStatus } from "../thrown-status";
import { t } from "../i18n";
import type { Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { fillTemplate } from "../i18n/template";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { ConfirmDialog } from "../ui/dialog";
import { Field, Input } from "../ui/field";
import { formatNzd, NZD_PREFIX, parseNzdToCents } from "../i18n/money";
import { PageHeader } from "../ui/page-header";

/** action 回给页面的提示标记：added / removed 成功，其余留在本页。 */
export type MembersActionData = {
  added?: true;
  removed?: true;
  alreadyMember?: true;
  addFailed?: true;
  lastAdmin?: true;
  removeFailed?: true;
  limitSet?: true;
  limitRevoked?: true;
  limitInvalid?: true;
  limitAdmin?: true;
  limitFailed?: true;
};

/**
 * 成员操作的一条审计条目（#3105，ADR 0027）：操作人是当前用户，数据
 * 主体是被操作的成员，对象与范围都是本 Organization；理由一律留空
 *（上限值属于业务数据，不复制进审计）。4 个写操作共用。
 */
function memberAuditEntry(
  actorUserId: string,
  action: AuditAction,
  memberUserId: string,
  orgId: string,
): AuditEntry {
  return {
    actor: { kind: "user", userId: actorUserId },
    action,
    subject: { type: "user", id: memberUserId },
    object: { type: "organization", id: orgId },
    scopeOrganizationId: orgId,
    reason: null,
  };
}

/**
 * 上限表单值（元）换成命令要的分数字符串（#2181）：limit 键必须恰好
 * 出现一次且是字符串（缺失、File、重复键都算非法），再按
 * parseNzdToCents 只认 ASCII 数字、最多两位小数的非负数。0、超过
 * MAX_PAYMENT_LIMIT_CENTS 由命令层的 parsePaymentLimitCents 挡下（400），
 * 这里不写第二份上下界。
 */
function limitCentsFromForm(form: FormData): string | null {
  const values = form.getAll("limit");
  const [raw] = values;
  if (values.length !== 1 || typeof raw !== "string") {
    return null;
  }
  const cents = parseNzdToCents(raw);
  return cents === null ? null : String(cents);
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
  // 命令层已按视图白名单裁剪（角色、身份与付款上限，#2181），原样下发。
  return { lang, members };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 302 / 403 时框架不走本模块的 meta，loaderData 回落默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "organizations.members.metaTitle") },
  ];
}

// 页面下发成员的完整手机号（#2288 代理验收）：页面与 .data 响应都不进
// 任何缓存。loader 抛的 302 / 403 不带名单，路由的 headers 只对成功响应
// 生效，不用管。写法同 operator.payouts 详情页（下发完整银行账号）。
export function headers() {
  return { "Cache-Control": "private, no-store" };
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
  // intent=add（按手机号加人）、intent=remove（移除成员行，#2180）、
  // intent=setLimit / revokeLimit（单人付款上限，#2181）；缺 intent 或
  // 别的值是请求格式错，400 抛出，不进下面的失败映射。
  const intent = form.get("intent");
  if (
    intent !== "add" &&
    intent !== "remove" &&
    intent !== "setLimit" &&
    intent !== "revokeLimit"
  ) {
    throw data(null, { status: 400 });
  }
  const commands = commandsFor(
    user,
    getServerMarketplace(),
    getServerOrganizations(),
  );
  if (intent === "setLimit" || intent === "revokeLimit") {
    return limitAction(commands, user.id, intent, params.orgId, form);
  }
  try {
    if (intent === "add") {
      // 手机号按不可信原样传给命令层：normalizePhone 在 core 里拒绝非字符串
      // （含 File）、控制字符、全角近形等一切不合法输入，路由层不写第二份校验。
      // 成功后与成员写入同一事务补写审计（#3105）：被加成员的 userId 从
      // 命令返回的 OrganizationMember 取，entries 写成回调；命令抛错时
      // runAudited 不写审计、错误原样冒出。
      await getServerAuditLog().runAudited(
        (member) => [
          memberAuditEntry(
            user.id,
            "organizationMember.add",
            member.userId,
            params.orgId,
          ),
        ],
        () => commands.addOrganizationMember(params.orgId, form.get("phone")),
      );
      return data<MembersActionData>({ added: true });
    }
    // 移除成员：userId 同样按不可信原样传给命令层，isPlausibleUserId
    // 在那里挡下非字符串与形状非法的值（403），路由层不写第二份校验。
    const userId = form.get("userId");
    // 移除与审计同一事务（#3105）：entries 在命令成功后才求值，被拒的
    // 移除不写审计（userId 形状非法时命令层先抛，走不到写条目）。
    await getServerAuditLog().runAudited(
      () => [
        memberAuditEntry(
          user.id,
          "organizationMember.remove",
          String(userId),
          params.orgId,
        ),
      ],
      () => commands.removeOrganizationMember(params.orgId, userId),
    );
    // 管理员移除了自己：已不是成员，留在本页 loader 重新校验只会落到
    // 403 错误页，改回「我的 Organization」列表（#2311 代理验收）。
    if (userId === user.id) {
      return redirect("/requester/organizations");
    }
    return data<MembersActionData>({ removed: true });
  } catch (error) {
    // 命令层映射好的失败按 intent 转成页面提示、留在本页，不写库的失败
    // 路径没有副作用：加人是 409 已是成员、400 / 403 / 404 统一提示（不
    // 区分未注册、格式非法与对方不是 Requester，避免用报错探测注册表）；
    // 移除是 409 最后一个管理员（含管理员移除自己）、403 / 404 统一提示
    //（不区分无权与成员不存在，同理不泄露成员表）。返回体只有标记，不
    // 带手机号或 userId，失败也不进日志——都不是故障。
    const status = thrownDataStatus(error);
    if (intent === "add") {
      if (status === 409) {
        return data<MembersActionData>(
          { alreadyMember: true },
          { status: 409 },
        );
      }
      if (status === 400 || status === 403 || status === 404) {
        return data<MembersActionData>({ addFailed: true }, { status });
      }
    }
    if (intent === "remove") {
      if (status === 409) {
        return data<MembersActionData>({ lastAdmin: true }, { status: 409 });
      }
      if (status === 403 || status === 404) {
        return data<MembersActionData>({ removeFailed: true }, { status });
      }
    }
    throw unexpectedActionError(error);
  }
}

/**
 * 设置 / 撤销单人付款上限（#2181）。上限值在这里换算，非法时传空串给
 * 命令层；权限、目标角色与上下界都由命令层实时判断（先权限后输入）：
 * 非管理员 403、目标不是 Member 404 → limitFailed（同一句提示，状态码
 * 照实返回）；400 时按 intent 分开——设上限的 400 是值非法 / 超出上下
 * 界（limitInvalid，金额格式文案），撤销不读金额，400 只可能是目标为
 * 管理员（limitAdmin，#2316 代理验收，不用金额格式文案）。失败都不写库
 * 也不写审计（#3105：审计与上限写入同一事务，entries 在命令成功后才
 * 求值）。actorUserId 是 requireRole 取到的当前用户 id（操作人）。
 */
async function limitAction(
  commands: ReturnType<typeof commandsFor>,
  actorUserId: string,
  intent: "setLimit" | "revokeLimit",
  orgId: string,
  form: FormData,
) {
  const userId = form.get("userId");
  try {
    if (intent === "setLimit") {
      // 表单值非法时也交给命令层（传空串，parsePaymentLimitCents 必拒）：
      // 命令层先查管理员权限再校验上限，非管理员拿非法值只得 403，不先
      // 回 400 暴露格式与上下界（#2316 代理验收）。
      const cents = limitCentsFromForm(form) ?? "";
      await getServerAuditLog().runAudited(
        () => [
          memberAuditEntry(
            actorUserId,
            "organizationMember.setLimit",
            String(userId),
            orgId,
          ),
        ],
        () => commands.setOrganizationMemberPaymentLimit(orgId, userId, cents),
      );
      return data<MembersActionData>({ limitSet: true });
    }
    await getServerAuditLog().runAudited(
      () => [
        memberAuditEntry(
          actorUserId,
          "organizationMember.revokeLimit",
          String(userId),
          orgId,
        ),
      ],
      () => commands.revokeOrganizationMemberPaymentLimit(orgId, userId),
    );
    return data<MembersActionData>({ limitRevoked: true });
  } catch (error) {
    const status = thrownDataStatus(error);
    if (status === 400) {
      if (intent === "setLimit") {
        return data<MembersActionData>({ limitInvalid: true }, { status: 400 });
      }
      return data<MembersActionData>({ limitAdmin: true }, { status: 400 });
    }
    if (status === 403 || status === 404) {
      return data<MembersActionData>({ limitFailed: true }, { status });
    }
    throw unexpectedActionError(error);
  }
}

/**
 * 映射之外的失败：已是 HTTP 错误响应的原样抛出；其余是意外错误，只记
 * 错误名（命令层错误信息可能带输入），回干净的 500。
 */
function unexpectedActionError(error: unknown): unknown {
  if (isErrorResponse(error)) {
    return error;
  }
  console.error(
    "organization members action failed",
    error instanceof Error ? error.name : typeof error,
  );
  return data(null, { status: 500 });
}

function roleLabel(lang: Lang, role: "admin" | "member"): string {
  switch (role) {
    case "admin":
      return t(lang, "organizations.role.admin");
    case "member":
      return t(lang, "organizations.role.member");
  }
}

/**
 * 成员行显示的名字：没有显示名时用 noDisplayName 兜底（ADR 0013）。表格
 * 列、手机卡片与移除确认框（ORG-011）共用，三处口径保持一致。
 */
function memberName(lang: Lang, row: { displayName: string | undefined }): string {
  return row.displayName ?? t(lang, "organizations.members.noDisplayName");
}

/** 上限一栏的文字：管理员不受限；Member 显示金额或「未授权」。 */
function PaymentLimitLabel({
  lang,
  role,
  cents,
}: {
  lang: Lang;
  role: "admin" | "member";
  cents: number | null;
}) {
  if (role === "admin") {
    return (
      <span className="text-sm text-muted-foreground">
        {t(lang, "organizations.members.limit.admin")}
      </span>
    );
  }
  if (cents === null) {
    return (
      <span
        data-payment-limit="none"
        className="text-sm text-muted-foreground"
      >
        {t(lang, "organizations.members.limit.none")}
      </span>
    );
  }
  return (
    <span data-payment-limit={cents} className="tabular-nums">
      {formatNzd(cents, lang)}
    </span>
  );
}

/**
 * 「设置上限」表单（#2181）：桌面表格与手机卡片（#3305）两处布局共用。
 * 表格里输入框固定 w-28；卡片（stretch）里输入框占满剩余宽度——手机宽度
 * 下「Set limit」按钮完整可点、金额能输全（LAY-011），按钮不缩。成功后
 * 由页面的 limitFormKey 换 key 重挂、清空输入框（#2316，见页面组件内
 * 注释），key 从调用方传入。
 */
function LimitForm({
  userId,
  lang,
  saving,
  formKey,
  stretch = false,
}: {
  userId: string;
  lang: Lang;
  saving: boolean;
  formKey: number;
  stretch?: boolean;
}) {
  return (
    <Form
      method="post"
      key={`${userId}:${formKey}`}
      className={`flex items-center gap-2 ${stretch ? "min-w-0 flex-1" : ""}`}
    >
      <input type="hidden" name="intent" value="setLimit" />
      <input type="hidden" name="userId" value={userId} />
      <span className="shrink-0 text-sm text-muted-foreground">
        {NZD_PREFIX}
      </span>
      <Input
        name="limit"
        inputMode="decimal"
        autoComplete="off"
        className={stretch ? "w-full min-w-0" : "w-28"}
        aria-label={t(lang, "organizations.members.limit.field")}
        // 格式校验在 action（parseNzdToCents）与命令层，控件不设限制。
      />
      <Button
        type="submit"
        variant="secondary"
        loading={saving}
        loadingLabel={t(lang, "organizations.members.limit.saving")}
        className={stretch ? "shrink-0" : undefined}
      >
        {t(lang, "organizations.members.limit.set")}
      </Button>
    </Form>
  );
}

/** 「撤销」上限表单（#2181）：只对已设上限的 Member 行渲染，调用方判断。 */
function RevokeLimitForm({
  userId,
  lang,
  revoking,
}: {
  userId: string;
  lang: Lang;
  revoking: boolean;
}) {
  return (
    <Form method="post">
      <input type="hidden" name="intent" value="revokeLimit" />
      <input type="hidden" name="userId" value={userId} />
      <Button
        type="submit"
        variant="ghost"
        loading={revoking}
        loadingLabel={t(lang, "organizations.members.limit.revoking")}
      >
        {t(lang, "organizations.members.limit.revoke")}
      </Button>
    </Form>
  );
}

/**
 * 「移除」触发按钮（#2180；ORG-011 起不再直接提交）：桌面表格与手机卡片
 * 两处布局共用，管理员行也有——最后一个管理员的 409 提示仍走这条提交
 * 路径，loading 态留在本按钮上。点击只把待移除的成员（userId + 名字）
 * 报给页面，由页面底部唯一一个确认框发出请求；Button 没有默认 type，
 * 必须显式 type="button"。
 */
function RemoveForm({
  userId,
  name,
  lang,
  removing,
  onRequest,
}: {
  userId: string;
  name: string;
  lang: Lang;
  removing: boolean;
  onRequest: (member: { userId: string; name: string }) => void;
}) {
  return (
    <Button
      type="button"
      variant="destructive"
      loading={removing}
      loadingLabel={t(lang, "organizations.members.removing")}
      onClick={() => onRequest({ userId, name })}
    >
      {t(lang, "organizations.members.remove")}
    </Button>
  );
}

export default function OrganizationMembersPage() {
  const { lang, members } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submit = useSubmit();
  // ORG-011：移除先过确认框。行内按钮只把待移除的成员记到这里（不再
  // 直接提交），确认框的确认键才发出移除请求；Esc / 取消清掉它，页面
  // 什么都不变。名字随点击一起记下，确认框里原样显示。
  const [pendingRemove, setPendingRemove] = useState<{
    userId: string;
    name: string;
  } | null>(null);
  // 本页有两个提交源（加人卡片 + 确认框发出的移除）：按提交表单里的
  // intent / userId 分辨哪个按钮在 loading，移除时别让加人按钮一起转。
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  const submittedIntent =
    submitting && navigation.formData !== undefined
      ? navigation.formData.get("intent")
      : null;
  const adding = submittedIntent === "add";
  const submittedUserId =
    navigation.formData !== undefined ? navigation.formData.get("userId") : null;
  const removingUserId = submittedIntent === "remove" ? submittedUserId : null;
  const settingLimitUserId =
    submittedIntent === "setLimit" ? submittedUserId : null;
  const revokingLimitUserId =
    submittedIntent === "revokeLimit" ? submittedUserId : null;

  // actionData 只认对象：非对象值（如裸 Response 解析出的 ""）当作没有。
  const result = formResultOf(actionData);

  // 上限输入是非受控的（校验在 action 与命令层）：设置 / 撤销成功后换
  // key 重挂、输入框清空，不保留上一次提交的值（例如撤销后还显示「-1」，
  // #2316 代理验收）；失败（limitInvalid / limitAdmin / limitFailed）不
  // 重挂，输入值留给用户改。写法同 operator.credential-types.tsx 的
  // seenActionData：同一份 action 结果只重挂一次（formResultOf 对对象
  // 原样返回引用，比较稳定）。
  const [seenActionResult, setSeenActionResult] = useState(result);
  const [limitFormKey, setLimitFormKey] = useState(0);
  if (seenActionResult !== result) {
    setSeenActionResult(result);
    if (result?.limitSet === true || result?.limitRevoked === true) {
      setLimitFormKey((key) => key + 1);
    }
  }

  const columns: DataTableColumn<(typeof members)[number]>[] = [
    {
      key: "member",
      header: t(lang, "organizations.members.column.member"),
      render: (row) => (
        <span data-member-row={row.userId} className="font-medium">
          {memberName(lang, row)}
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
          // 不折行：中文「管理员」「成员」在手机宽度下会被挤成一字一行（#3032）。
          className="whitespace-nowrap rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground"
        >
          {roleLabel(lang, row.role)}
        </span>
      ),
    },
    {
      key: "paymentLimit",
      header: t(lang, "organizations.members.column.paymentLimit"),
      render: (row) => (
        <div className="flex flex-col gap-2">
          <PaymentLimitLabel
            lang={lang}
            role={row.role}
            cents={row.paymentLimitCents}
          />
          {row.role === "member" ? (
            <div className="flex flex-wrap items-center gap-2">
              {/* 成功后由上面的 limitFormKey 换 key 重挂、清空输入框。 */}
              <LimitForm
                userId={row.userId}
                lang={lang}
                saving={settingLimitUserId === row.userId}
                formKey={limitFormKey}
              />
              {row.paymentLimitCents === null ? null : (
                <RevokeLimitForm
                  userId={row.userId}
                  lang={lang}
                  revoking={revokingLimitUserId === row.userId}
                />
              )}
            </div>
          ) : null}
        </div>
      ),
    },
    {
      key: "actions",
      header: t(lang, "organizations.members.column.actions"),
      // 管理员行也有移除按钮：最后一个管理员的 409 提示走它（#2180）。
      render: (row) => (
        <RemoveForm
          userId={row.userId}
          name={memberName(lang, row)}
          lang={lang}
          removing={removingUserId === row.userId}
          onRequest={setPendingRemove}
        />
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
      {result?.removed ? (
        <Alert tone="success">{t(lang, "organizations.members.removed")}</Alert>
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
      {result?.lastAdmin ? (
        <Alert tone="warning">
          {t(lang, "organizations.members.error.lastAdmin")}
        </Alert>
      ) : null}
      {result?.removeFailed ? (
        <Alert tone="destructive">
          {t(lang, "organizations.members.error.removeFailed")}
        </Alert>
      ) : null}
      {result?.limitSet ? (
        <Alert tone="success">
          {t(lang, "organizations.members.limit.updated")}
        </Alert>
      ) : null}
      {result?.limitRevoked ? (
        <Alert tone="success">
          {t(lang, "organizations.members.limit.revoked")}
        </Alert>
      ) : null}
      {result?.limitInvalid ? (
        <Alert tone="destructive">
          {t(lang, "organizations.members.error.limitInvalid")}
        </Alert>
      ) : null}
      {result?.limitAdmin ? (
        <Alert tone="warning">
          {t(lang, "organizations.members.error.limitAdmin")}
        </Alert>
      ) : null}
      {result?.limitFailed ? (
        <Alert tone="destructive">
          {t(lang, "organizations.members.error.limitFailed")}
        </Alert>
      ) : null}
      {/* PC 表格（md: 以上）；手机不渲染可见表格，转成下面的卡片列表
          （#3305，LAY-011）：成员表需横滑、「Set limit」只露一半、上限
          输入框过窄。卡片写法同 requester.workers 的表格 / 卡片切换，
          表单与按钮两处共用上面的小组件。 */}
      <div className="hidden md:block">
        <DataTable
          columns={columns}
          rows={members}
          getRowKey={(row) => row.userId}
          // 正常组织至少有创建者本人，走不到空态；仍给一条文案兜住并发
          // 移除本人的极端场景。
          empty={<span>{t(lang, "organizations.members.empty")}</span>}
        />
      </div>
      {/* 手机卡片：名字 + 角色徽章一行、完整手机号一行，PaymentLimitLabel、
          上限表单（stretch：输入框占满剩余宽度、按钮不缩）、撤销与移除
          收尾；字段与表格列一一对应，同一成员两处布局各一份。 */}
      <ul className="flex flex-col gap-3 md:hidden">
        {members.map((row) => (
          <li key={row.userId}>
            <Card>
              <div className="flex items-start justify-between gap-3">
                <span
                  data-member-row={row.userId}
                  className="min-w-0 font-medium"
                >
                  {memberName(lang, row)}
                </span>
                <span
                  data-member-role={row.role}
                  // 不折行：中文「管理员」「成员」在手机宽度下会被挤成
                  // 一字一行（#3032）。
                  className="shrink-0 whitespace-nowrap rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground"
                >
                  {roleLabel(lang, row.role)}
                </span>
              </div>
              <p className="mt-1 text-sm tabular-nums text-muted-foreground">
                {row.phone}
              </p>
              <div className="mt-3 flex flex-col gap-2">
                <PaymentLimitLabel
                  lang={lang}
                  role={row.role}
                  cents={row.paymentLimitCents}
                />
                {row.role === "member" ? (
                  <>
                    <LimitForm
                      userId={row.userId}
                      lang={lang}
                      saving={settingLimitUserId === row.userId}
                      formKey={limitFormKey}
                      stretch
                    />
                    {row.paymentLimitCents === null ? null : (
                      <RevokeLimitForm
                        userId={row.userId}
                        lang={lang}
                        revoking={revokingLimitUserId === row.userId}
                      />
                    )}
                  </>
                ) : null}
                <RemoveForm
                  userId={row.userId}
                  name={memberName(lang, row)}
                  lang={lang}
                  removing={removingUserId === row.userId}
                  onRequest={setPendingRemove}
                />
              </div>
            </Card>
          </li>
        ))}
      </ul>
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
              loading={adding}
              loadingLabel={t(lang, "organizations.members.submitting")}
            >
              {t(lang, "organizations.members.submit")}
            </Button>
          </div>
        </Form>
      </Card>
      {/* 移除确认框（ORG-011，MASTER.md 第 7 节破坏性操作写明对象与后果）：
          全页只此一个、始终渲染（放在卡片列表之后，别动 tablePart 取的
          段落），open 由 pendingRemove 驱动。名字只填在 body 一句里，
          consequence 不带占位，SSR（pendingRemove 为 null）也能输出完整
          外壳；「Member removed」与最后一个管理员的 409 提示仍由 action
          回给 useActionData，不走确认框。 */}
      <ConfirmDialog
        open={pendingRemove !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingRemove(null);
          }
        }}
        tone="destructive"
        title={t(lang, "organizations.members.confirmRemove.title")}
        confirmLabel={t(lang, "organizations.members.confirmRemove.confirm")}
        cancelLabel={t(lang, "common.ui.cancel")}
        onConfirm={() => {
          // ConfirmDialog 的确认键先 onConfirm 再 close()，close 会经
          // onOpenChange 把 pendingRemove 清回 null，所以先读后提交。
          // action 要显式给 "."（提交到本路由）：不传时框架解析不出
          // action，POST 发不出去（payment-method 页同款注释）。
          if (pendingRemove === null) return;
          const formData = new FormData();
          formData.set("intent", "remove");
          formData.set("userId", pendingRemove.userId);
          submit(formData, { method: "post", action: "." });
        }}
      >
        <p>
          {fillTemplate(t(lang, "organizations.members.confirmRemove.body"), {
            name: pendingRemove?.name ?? "",
          })}
        </p>
        <p>{t(lang, "organizations.members.confirmRemove.consequence")}</p>
      </ConfirmDialog>
    </div>
  );
}
