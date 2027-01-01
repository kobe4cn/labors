// /operator/workers（#2013、#2014，Ban 1c / #1939 拆 1/3、2/3）：运营
// 后台的 Worker 列表——全部 Worker 的姓名、当前 Ban 状态与到期日
//（listWorkersWithBan 一次查回，一条 SQL，查库次数不随 Worker 数增长）。
// 普通运营和财务都放行（ADR 0006）；布局 loader 与页面 loader 并行执行，
// 本页必须自己挡（app/routes.ts 注释）。姓名按 displayName → 种子预置名
// → id 的口径在服务端拼好，状态与到期日也按语言拼好；不下发手机号
//（ADR 0013）。到期时刻是「最后有效日次日的 NZ 00:00」，显示 Operator
// 定的那一天要往前退 1 毫秒再取日期（同 worker.credentials）。未被 Ban
// 的行内下 Ban（理由 + 可选到期日），已被 Ban 的行内解除（理由）；理由
// 与到期日的校验在 core（worker-ban.ts），到期日的「表单值 → Date」
// 转换在路由层做，错误按 workerId 落回对应行。Ban / 解除 Ban 成功后
// 与事件写库同一事务各补一条审计（#3241，ADR 0027），被拒不写。Ban
// 历史详情页在 operator.workers.$id（#2015），侧栏入口在 #1940。
// 搜索（#3806，#3736 拆 3/3）：页顶一个 GET 搜索框，?q= 先过
// parseWorkerSearch——规范化成功调 searchWorkersWithBan（同样一次查回，
// 规则在存储层），失败（空、含控制字符、超长）回落成不筛选、照旧列出
// 全部，所以非法 q 不会 500。输入框只回显规范化后的值（失败回显空串）；
// 分享链接带的是 URL 里原样的 q，打开时同样过一遍规范化，结果可复现。
import {
  data,
  Form,
  Link,
  redirect,
  type ShouldRevalidateFunctionArgs,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { Route } from "./+types/operator.workers";

import { commandsFor } from "../auth/commands";
import { requireOperator } from "../auth/session.server";
import type { AuditAction, AuditEntry } from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import { isWorkerBanError } from "../core/marketplace";
import type { WorkerBanErrorCode } from "../core/marketplace/worker-ban";
import { getServerMarketplace } from "../core/marketplace.server";
import type { User } from "../core/ports";
import type { ActiveBan } from "../core/worker-ban-state";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t, type Lang, type MessageKey } from "../i18n";
import { localDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { singleString } from "../operator/category-form";
import { parseExpiryDate } from "../operator/credential-review-form";
import { parseWorkerSearch } from "../operator/worker-search";
import { userDisplayName } from "../operator/user-names";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { Field, Input, Textarea } from "../ui/field";
import { Button } from "../ui/button";
import { PageHeader } from "../ui/page-header";
import { TextLabel } from "../ui/text-label";

/** loader 下发给组件的行：姓名、状态文案、到期日已在服务端拼好。 */
type Row = {
  id: string;
  name: string;
  /** 当前是否生效中的 Ban：决定行内渲染下 Ban 表单还是解除表单。 */
  banned: boolean;
  statusLabel: string;
  expiresLabel: string;
};

/** action 400 / 409 时下发的错误（页面按 workerId 落到对应行）。 */
type BanFormError = {
  workerId: string;
  error: WorkerBanErrorCode;
};

/** 当前 Ban 的展示状态（未 Ban / 到期都是「未被 Ban」，口径同 core）。 */
function statusLabelOf(lang: Lang, ban: ActiveBan | null): string {
  if (ban === null) {
    return t(lang, "operator.workers.status.notBanned");
  }
  return t(lang, "operator.workers.status.banned");
}

/**
 * 到期日列的显示值：未被 Ban（含已到期）显示占位符「—」；被 Ban 且不设到期
 * 显示「无到期日」；有到期日显示 Operator 定的那一天（到期时刻退 1 毫秒）。
 */
function expiresLabelOf(lang: Lang, ban: ActiveBan | null): string {
  if (ban === null) {
    return "—";
  }
  if (ban.expiresAt === null) {
    return t(lang, "operator.workers.noExpiry");
  }
  return localDayKey(new Date(ban.expiresAt.getTime() - 1));
}

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡。
  // 不传 permission：列表不区分普通运营 / 财务（ADR 0006）。
  const user = await requireOperator(request);
  const lang = await getLang(request);
  // q 不可信：不合法（null）就不筛选。不能把原始串直接交给
  // searchWorkersWithBan——仓库对不合法的搜索词抛 RangeError，会变成 500。
  const q = parseWorkerSearch(new URL(request.url).searchParams.get("q"));
  const commands = commandsFor(user, getServerMarketplace());
  const workers =
    q === null
      ? await commands.listWorkersWithBan()
      : await commands.searchWorkersWithBan(q);
  // 姓名、状态、到期日都在服务端拼好；行里只有 id 和展示串，不带手机号。
  const rows: Row[] = workers.map((worker) => ({
    id: worker.id,
    name: userDisplayName(lang, worker.id, worker.name ?? undefined),
    banned: worker.ban !== null,
    statusLabel: statusLabelOf(lang, worker.ban),
    expiresLabel: expiresLabelOf(lang, worker.ban),
  }));
  // 规范化失败回显空串：用户输入的原始串（夹着控制字符、超长）不回写页面。
  return { lang, rows, q: q ?? "" };
}

/**
 * Ban 表单的到期日 → core 的到期时刻：core 的 parseBanExpiresAt 只收
 * null（不设到期）或晚于 now 的 Date，收到别的算调用方 bug，所以
 * 「表单值 → Date」在路由层换好。严格空串 = 不填（null）；其余交给
 * parseExpiryDate（YYYY-MM-DD 整串、真实存在、NZ 今天之后），非法返回
 * "invalid"，action 挡成 400、不调命令。纯空白不单独放行——走
 * parseExpiryDate 被拒。抽成纯函数：FormData 里放不进非字符串（会成
 * File / 重复键，singleString 得 null，同样是 invalid），nonStrings
 * 类别直接测本函数。
 */
export function banExpiresAtOf(input: unknown): Date | null | "invalid" {
  if (input === "") {
    return null;
  }
  if (typeof input !== "string") {
    return "invalid";
  }
  return parseExpiryDate(input, new Date()) ?? "invalid";
}

/**
 * Ban / 解除 Ban 成功后的一条审计条目（#3241，ADR 0027）：操作人是当前
 * Operator，数据主体与对象都是被操作的 Worker（user / worker），平台
 * 范围，理由 = 表单里的 Ban 理由。core 对理由的校验通过才走到写审计，
 * 理由不合法时整条不写。
 */
function banAuditEntry(
  operator: User,
  action: AuditAction,
  workerId: string,
  reason: string | null,
): AuditEntry {
  return {
    actor: { kind: "user", userId: operator.id },
    action,
    subject: { type: "user", id: workerId },
    object: { type: "worker", id: workerId },
    scopeOrganizationId: null,
    reason,
  };
}

export async function action({ request }: Route.ActionArgs) {
  // 先挡来源再动库（同 operator.credentials.tsx）。403 要 throw：return
  // 裸 Response 会变成 actionData（空 body 解析成 ""），组件取属性就 500。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireOperator(request);
  const form = await readFormData(request);
  // intent 值严格相等且恰好一个（getAll）：空串、大小写变体、伪造值、
  // 重复键一律 400，不落到任何一个分支。
  const intents = form.getAll("intent");
  const intent = intents.length === 1 ? intents[0] : undefined;
  if (intent !== "ban" && intent !== "unban") {
    return data(null, { status: 400 });
  }
  const workerId = singleString(form, "workerId");
  if (workerId === null) {
    return data(null, { status: 400 });
  }
  // 只有下 Ban 读到期日字段（解除表单里没有）；非法（含今天 / 更早、
  // File / 重复键）挡成 400、不调命令——core 对 ≤ now 的 Date 直接
  // throw（调用方 bug 而不是业务拒绝）。
  const expiresAt =
    intent === "ban" ? banExpiresAtOf(singleString(form, "expiresOn")) : null;
  if (expiresAt === "invalid") {
    return data(
      { workerId, error: "invalid_expires_at" } satisfies BanFormError,
      { status: 400 },
    );
  }
  // 第二个参数一定传对象：缺字段成 { reason: undefined }，由 core 报
  // invalid_reason；整个传 undefined 会成 500。理由校验全在 core（不
  // trim、不重复校验）；operatorId 从会话用户取，不从表单读。同一条
  // 理由既进命令也进审计条目。
  const reason = singleString(form, "reason");
  const commands = commandsFor(user, getServerMarketplace());
  // 审计与 Ban 事件写库同一事务（#3241，ADR 0027）：core 业务拒绝时命令
  // 抛 WorkerBanError，runAudited 的 fn 抛错不追加审计；catch 留在
  // runAudited 外面，把拒绝按 workerId 落回对应行。
  const auditEntry = banAuditEntry(
    user,
    intent === "ban" ? "worker.ban" : "worker.unban",
    workerId,
    reason,
  );
  try {
    if (intent === "ban") {
      await getServerAuditLog().runAudited([auditEntry], () =>
        commands.banWorker(workerId, { reason, expiresAt }),
      );
    } else {
      await getServerAuditLog().runAudited([auditEntry], () =>
        commands.unbanWorker(workerId, { reason }),
      );
    }
  } catch (error) {
    // core 的业务拒绝（理由 / 目标不合法、重复下 Ban / 未 Ban 时解除）：
    // 4xx + 错误码，事件没写；其他错误照常抛。already_banned /
    // not_banned 是「对象状态不对」的并发拒绝，给 409；字段值不合法给
    // 400。不 throw：页面把错误落回对应行重新显示。
    if (!isWorkerBanError(error)) {
      throw error;
    }
    const conflict =
      error.code === "already_banned" || error.code === "not_banned";
    return data(
      { workerId, error: error.code } satisfies BanFormError,
      { status: conflict ? 409 : 400 },
    );
  }
  // 成功回列表，loader 重新验证，这一行的状态与到期日立即更新。
  return redirect("/operator/workers");
}

// action 返回 409 时 React Router 默认不重跑 loader：别的标签页或别的
// Operator 已改了这一行的 Ban 状态，页面还停在旧状态、再点仍是 409。
// 409 时强制重读，行内表单随新状态重挂（写法同 requester.jobs.$jobId.tsx）。
export function shouldRevalidate({
  actionStatus,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (actionStatus === 409) {
    return true;
  }
  return defaultShouldRevalidate;
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 / 302 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "operator.workers.metaTitle") }];
}

/** 错误码 → 文案键（en / zh-CN 同 key，#2013 已备齐）。 */
const FORM_ERROR_KEYS: Record<WorkerBanErrorCode, MessageKey> = {
  invalid_reason: "operator.workers.form.error.invalid_reason",
  invalid_expires_at: "operator.workers.form.error.invalid_expires_at",
  invalid_worker: "operator.workers.form.error.invalid_worker",
  already_banned: "operator.workers.form.error.already_banned",
  not_banned: "operator.workers.form.error.not_banned",
};

/** actionData 过了序列化，先确认形状再取键（同 operator.credentials.tsx）。 */
function banErrorOf(actionData: unknown): BanFormError | undefined {
  if (typeof actionData !== "object" || actionData === null) {
    return undefined;
  }
  if (!("workerId" in actionData) || !("error" in actionData)) {
    return undefined;
  }
  const { workerId, error } = actionData;
  if (typeof workerId !== "string") {
    return undefined;
  }
  if (
    error !== "invalid_reason" &&
    error !== "invalid_expires_at" &&
    error !== "invalid_worker" &&
    error !== "already_banned" &&
    error !== "not_banned"
  ) {
    return undefined;
  }
  return { workerId, error };
}

/**
 * 行内表单的 key：Ban 状态变了（下 Ban / 解除成功，或别人改了）就换 key
 * 让表单重挂，清掉非受控理由框里上一次的内容——否则下 Ban 的理由会留在
 * 解除表单里，不清空直接点解除就把它当 Worker 可见的解除理由提交出去
 *（反之亦然）。状态没变（400 / 409 回显错误）key 不变，保留已填内容。
 */
export function banFormKeyOf(row: Pick<Row, "id" | "banned">): string {
  return `${row.id}:${row.banned ? "unban" : "ban"}`;
}

/**
 * 行内下 Ban / 解除表单：未被 Ban 的行下 Ban（理由 + 可选到期日），已被
 * Ban 的行解除（理由）。理由的标签与提示两份表单复用（解除的理由同样
 * Worker 可见）。错误按 code 挂回：理由与到期日在字段下，其余（目标
 * 不存在、状态不对）作为表单级提示。
 */
function WorkerBanForm({
  lang,
  row,
  error,
  submitting,
}: {
  lang: Lang;
  row: Row;
  error: WorkerBanErrorCode | undefined;
  submitting: boolean;
}) {
  const errorText = (code: WorkerBanErrorCode) => t(lang, FORM_ERROR_KEYS[code]);
  const reasonError =
    error === "invalid_reason" ? errorText("invalid_reason") : undefined;
  const expiresError =
    error === "invalid_expires_at" ? errorText("invalid_expires_at") : undefined;
  const formError =
    error === "invalid_worker" ||
    error === "already_banned" ||
    error === "not_banned"
      ? errorText(error)
      : undefined;
  return (
    <Form key={banFormKeyOf(row)} method="post" className="grid w-64 gap-2">
      <input type="hidden" name="workerId" value={row.id} />
      <Field
        label={t(lang, "operator.workers.ban.reason")}
        help={t(lang, "operator.workers.ban.reasonHelp")}
        error={reasonError}
      >
        {(control) => (
          <Textarea {...control} name="reason" rows={2} autoComplete="off" />
        )}
      </Field>
      {row.banned ? null : (
        <Field
          label={t(lang, "operator.workers.ban.expires")}
          help={t(lang, "operator.workers.ban.expiresHelp")}
          error={expiresError}
        >
          {(control) => (
            <Input
              {...control}
              name="expiresOn"
              type="date"
              autoComplete="off"
            />
          )}
        </Field>
      )}
      {formError ? (
        <p className="text-[13px] text-destructive" aria-live="polite">
          {formError}
        </p>
      ) : null}
      <div>
        <Button
          type="submit"
          name="intent"
          value={row.banned ? "unban" : "ban"}
          variant={row.banned ? "primary" : "destructive"}
          loading={submitting}
          loadingLabel={t(
            lang,
            row.banned
              ? "operator.workers.unban.submitting"
              : "operator.workers.ban.submitting",
          )}
        >
          {t(
            lang,
            row.banned
              ? "operator.workers.unban.submit"
              : "operator.workers.ban.submit",
          )}
        </Button>
      </div>
    </Form>
  );
}

export default function OperatorWorkersPage() {
  const { lang, rows, q } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  const banError = banErrorOf(actionData);
  // 只有正在提交的那一行转圈：行内表单带隐藏 workerId（同 credential-types
  // 的行内提交）。redirect 成功后 400 / 409 的数据落在对应行。
  const submitWorkerId = navigation.formData?.get("workerId");
  const submittingRowId =
    submitting && typeof submitWorkerId === "string" ? submitWorkerId : null;

  const columns: DataTableColumn<Row>[] = [
    {
      key: "worker",
      header: t(lang, "operator.workers.column.worker"),
      // 行名链到 Ban 历史详情页（operator.workers.$id）。模板插值的写法
      // 是 wiring-check 认入口的依据（#2015）。
      render: (row) => (
        <Link
          to={`/operator/workers/${row.id}`}
          className="font-medium text-primary hover:underline"
        >
          {row.name}
        </Link>
      ),
    },
    {
      key: "status",
      header: t(lang, "operator.workers.column.status"),
      render: (row) => <TextLabel label={row.statusLabel} />,
    },
    {
      key: "expires",
      header: t(lang, "operator.workers.column.expires"),
      render: (row) => row.expiresLabel,
    },
    {
      // 操作列必须放最后：e2e 主流程按行名定位、cell.nth(1) 取状态列。
      key: "actions",
      header: t(lang, "operator.workers.ban.title"),
      render: (row) => (
        <WorkerBanForm
          lang={lang}
          row={row}
          error={banError?.workerId === row.id ? banError?.error : undefined}
          submitting={submittingRowId === row.id}
        />
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.workers.title")}
        description={t(lang, "operator.workers.description")}
      />
      {/* 搜索条：GET 表单只筛数据、没有副作用，不需要同源检查。回显的是
          loader 规范化后的 q（key 跟着换，输入框按新值重挂）；清空后提交
          URL 是 ?q=，loader 回落成不筛选。 */}
      <form
        method="get"
        action="/operator/workers"
        aria-label={t(lang, "operator.workers.search.label")}
        className="flex flex-wrap items-end gap-3"
      >
        <Field label={t(lang, "operator.workers.search.label")}>
          {(control) => (
            <Input
              key={`q-${q}`}
              {...control}
              name="q"
              type="search"
              defaultValue={q}
              placeholder={t(lang, "operator.workers.search.placeholder")}
              className="w-72"
            />
          )}
        </Field>
        <Button type="submit">{t(lang, "operator.workers.search.submit")}</Button>
      </form>
      <DataTable
        columns={columns}
        rows={rows}
        getRowKey={(row) => row.id}
        empty={
          q !== ""
            ? t(lang, "operator.workers.search.empty")
            : t(lang, "operator.workers.empty")
        }
      />
    </div>
  );
}
