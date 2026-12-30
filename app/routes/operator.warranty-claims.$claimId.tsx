// /operator/warranty-claims/:claimId（#1544，质保 4a/6；#1546，质保 4c/6
// 加处理表单）：运营后台的 Warranty Claim 详情页：Claim 的说明原文（标原文
// 语言）和返修单（Worker、返修费、状态、指派时间；没有返修单时整块不渲染）。
// 页头「返回返修申请队列」跟随来源（#2983）：从全部视图进来（?from=all，
// 只认恰好一个）回到 ?view=all，其余回默认队列；href 只从常量拼，from
// 原值不进 href（防开放跳转）。另派 / 取消另派后的来源同样保留（#2985）：
// 成功后的 PRG 重定向在 from 是 all 时带上常量 ?from=all，取消提交显式
// 给带 ?from=all 的地址（显式 "." 不带 query），原值一律不回显。
// Claim 有质保期 Dispute 时（#2026），Claim 卡片出「查看 Dispute」链接，
// 指向只读证据页 /operator/disputes/warranty/:claimId（#2025）；只下发
// 有没有，Dispute 的说明、照片仍归证据页。
// 查数走 loadWarrantyClaimDetail（app/operator/warranty-claims.ts），Claim
// 不存在抛 404。普通运营和财务都能看（ADR 0006：非资金功能不区分档位）；
// 布局 loader 虽然也调了 requireOperator，但两个 loader 并行执行，本页必须
// 自己挡。
// 处理表单只归财务（ADR 0006）：
// - 另派返修（Claim 是 refused / timedOut 时）：填 Worker id、返修费 →
//   assignWarrantyRepair，Claim 变 reassigned、落一张 assigned 的返修单。
//   只占用额度、不记账（返修费在 Requester 确认后入账）。返修费原样交给
//   core 的 parseGuaranteeAmount 校验，路由不自己算上限。
//   同一 Assignment 上已有另一张进行中的 Claim（挡住再发起的状态集合，
//   #1685）时不给表单，出说明与那张 Claim 的链接（#1698）；那时直接 POST
//   仍 409，但错误键是 blocked（与页面过期的 conflict 区分开，core 对两种
//   情况抛同一个错，路由在失败路径再查一次 store 区分原因）。
// - 取消另派（Claim 是 reassigned 且返修单还是 assigned 时）：
//   cancelWarrantyRepair，返修单变 cancelled、Claim 退回 refused / timedOut
//  （退回哪个由 core 按 closedAt 推导）。表单带回页面看到的那张返修单 id，
//   与当前最新一张不一致就 409：不取消操作者没见过的返修单（防页面过期）。
// 普通运营看不到表单，直接 POST 也是 403（requireOperator(request,
// "finance") 在读表单之前判断）。另派与取消成功后各补写一条审计
//（#3239，动作码 warrantyRepair.assign / warrantyRepair.cancel，数据
// 主体是被指派 Worker / 返修 Worker），finance 门禁挡下的不写。
import { useState } from "react";
import {
  data,
  Form,
  Link,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
  useSubmit,
} from "react-router";
import type { Route } from "./+types/operator.warranty-claims.$claimId";

import { commandsFor } from "../auth/commands";
import { requireOperator } from "../auth/session.server";
import { getServerAuditLog } from "../core/audit-log.server";
import {
  getServerMarketplace,
  getServerWarrantyClaimStore,
  getServerWarrantyClaims,
} from "../core/marketplace.server";
import { RAISE_BLOCKING_CLAIM_STATUSES } from "../core/warranty-claim";
import type { WarrantyClaim } from "../core/warranty-claim";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import { singleString } from "../operator/category-form";
import { loadUserNames } from "../operator/user-names";
import {
  claimStatusLabelKey,
  loadWarrantyClaimDetail,
  parseClaimView,
  repairStatusLabelKey,
  supportedLang,
  type WarrantyClaimView,
} from "../operator/warranty-claims";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { ConfirmDialog } from "../ui/dialog";
import { Field, Input } from "../ui/field";
import { MoneyInput } from "../ui/money-input";
import { PageHeader } from "../ui/page-header";
import { TextLabel } from "../ui/text-label";

const FORM_INTENTS = ["assign", "cancel"] as const;
type FormIntent = (typeof FORM_INTENTS)[number];

/**
 * action 失败时下发给页面的错误键：workerId / fee 是另派表单的字段错误
 * （workerBanned 也是 workerId 字段的错，只是文案专用——被 Ban 的 Worker
 * 不能另派，#3329）；conflict 是页面过期（Claim 已不在可处理的状态）；
 * blocked 是同一 Assignment 上另一张进行中的 Claim 挡住了另派（#1698，与
 * conflict 一样是 409，但提示是「处理完才能另派」）；invalid_intent 是拼
 * 不出合法表单的请求。成功是 302。fee 错误可以带 remainingCents：超累计
 * 上限（含超单 Job 上限——#3448 起 core 金额校验的上限放开到最大安全
 * 整数，超上限同样走 store 的累计超额分支）时 core 在
 * GuaranteeAmountError 上带出的剩余 Guarantee 额度（#3447，可以取 0），
 * 页面用它填带具体金额的超额文案。
 */
type FormError =
  | "workerId"
  | "workerBanned"
  | "fee"
  | "conflict"
  | "blocked"
  | "invalid_intent";
type FormResult = { error: FormError; remainingCents?: number };

/** loader 下发给组件的返修单：人名、金额、状态、时间已在服务端按语言拼好。 */
type RepairView = {
  /** 取消表单带回的值：取消的是页面上看到的这一张。 */
  id: string;
  workerName: string;
  fee: string;
  statusLabel: string;
  assignedAt: string;
};

/** 返回队列链接的两个常量取值（#2983）：from 原值不进 href，防开放跳转。 */
const CLAIMS_QUEUE_HREF = "/operator/warranty-claims";
const CLAIMS_QUEUE_ALL_HREF = `${CLAIMS_QUEUE_HREF}?view=all`;

/** 来源视图（#2983）：全部视图的行带 ?from=all。只认恰好一个值（重复键
 *  一律当作没有，写法照 operator.identity.tsx 的 doneOf），解析复用
 *  parseClaimView——大小写、空白、脏值都回落默认队列。 */
function fromViewOf(request: Request): WarrantyClaimView {
  const values = new URL(request.url).searchParams.getAll("from");
  return values.length === 1 ? parseClaimView(values[0]) : "queue";
}

/** 动作后回本页的地址（#2985）：from 是 all 时带上常量 ?from=all，另派 /
 *  取消另派后的重定向与取消提交才保得住「全部」来源；地址只从常量拼，
 *  from 原值不回显（防开放跳转）。 */
export function claimDetailHref(claimId: string, fromAll: boolean): string {
  const path = `/operator/warranty-claims/${encodeURIComponent(claimId)}`;
  return fromAll ? `${path}?from=all` : path;
}

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：普通运营和财务都能看（ADR 0006）。
  const viewer = await requireOperator(request);
  const lang = await getLang(request);
  // 返回链接跟随来源（#2983）：只从常量拼，不拼 from 原值；fromAll 另给
  // 取消提交拼目标用（#2985）。
  const fromAll = fromViewOf(request) === "all";
  const backHref = fromAll ? CLAIMS_QUEUE_ALL_HREF : CLAIMS_QUEUE_HREF;
  const detail = await loadWarrantyClaimDetail(
    getServerRepository(),
    getServerWarrantyClaims(),
    params.claimId,
  );
  if (detail === undefined) {
    throw data(null, { status: 404 });
  }
  const { claim, repair } = detail;
  // 三处名字（#1536 2/3，#1689 同口径）：Claim 的 Requester、原 Worker 与
  // 返修单 Worker 按 displayName → 种子预置名 → id 本身取；id 去重后一次
  // 批量取回（取消另派确认弹窗的 Worker 行用的是同一个 workerName）。
  const nameOf = await loadUserNames(
    getServerRepository(),
    repair === undefined
      ? [claim.requesterId, claim.workerId]
      : [claim.requesterId, claim.workerId, repair.workerId],
    lang,
  );
  // 逐字段下发：Claim 与返修单都只列页面用到的字段；人名、状态、时间、
  // 金额在服务端按语言拼好，组件不再拿原始数据拼文案。
  // 九种状态都有文案（#2950 起 claimStatusLabelKey 全覆盖），不再下发 null。
  const statusKey = claimStatusLabelKey(claim.status);
  // 原文语言只认 en / zh-CN；其余不标语言（description.lang 是用户提交的
  // 任意串，不回显）。
  const descriptionLang = supportedLang(claim.description.lang);
  // 另派是否被同单另一张进行中的 Claim 挡住（#1698）：一次 listByAssignment
  // 查回整单的 Claim 再挑（#1101：不按 Claim 逐个查）。
  const blockingClaim = blockingClaimOf(
    claim,
    await getServerWarrantyClaimStore().listByAssignment(claim.assignmentId),
  );
  // 有没有质保期 Dispute（#2026）：未结案和已结案都算（证据页只读，
  // 已结案的也能点进去看）。固定一次 getDisputeByClaim，不随 Claim、
  // Dispute 的数量增长。
  const hasWarrantyDispute =
    (await getServerWarrantyClaimStore().getDisputeByClaim(claim.id)) !==
    undefined;
  return {
    lang,
    backHref,
    fromAll,
    claimId: claim.id,
    // Job 标题链到运营 Job 详情页（/operator/jobs/:jobId）。
    jobId: claim.jobId,
    title: detail.title,
    requesterName: nameOf(claim.requesterId),
    workerName: nameOf(claim.workerId),
    statusLabel: t(lang, statusKey),
    raisedAt: formatDateTime(claim.raisedAt, lang),
    description: claim.description.text,
    descriptionLangLabel:
      descriptionLang === undefined
        ? null
        : t(lang, `common.lang.${descriptionLang}`),
    // 没有返修单时为 null：组件整块不渲染返修单卡片。
    repair:
      repair === undefined
        ? null
        : {
            id: repair.id,
            workerName: nameOf(repair.workerId),
            fee: formatNzd(repair.fee, lang),
            statusLabel: t(lang, repairStatusLabelKey(repair.status)),
            assignedAt: formatDateTime(repair.assignedAt, lang),
          },
    // 两个表单只对财务下发（ADR 0006）。严格相等：权限列是脏值（大小写、
    // 空白）或没设时都是 false，命令层同样按非财务拒绝（403）。
    isFinance: viewer.operatorPermission === "finance",
    // Claim 当前状态决定出哪个表单：refused / timedOut 能另派；reassigned
    // 且返修单还没提交时能取消（submitted 的返修单已干完活等 Requester
    // 确认，取消会牵扯给新 Worker 付钱）。真正的门禁在命令层与 core 的
    // 状态检查，不靠隐藏表单。
    canAssign: claim.status === "refused" || claim.status === "timedOut",
    canCancel: claim.status === "reassigned" && repair?.status === "assigned",
    // 挡住另派的那张 Claim（#1698）：没有时 null，组件照常出表单。
    blockingClaimId: blockingClaim?.id ?? null,
    // Claim 卡片的「查看 Dispute」链接只看这个布尔（#2026）。
    hasWarrantyDispute,
    // 返修凭证（#2804）：有返修提交（原 Worker 提交返修）时 Claim 卡片
    // 出返修块——提交时间、照片、说明。时间没有时是 null（组件整块不
    // 渲染）；照片 src 是 /photos/<ref>（#2924 的返修分支授权 Operator
    // 可看）。说明是用户内容：只给原文（Operator 看原文，不翻译、不
    // 新增查库），原文语言照 description 的口径经 supportedLang 过滤
    // （description.lang 是用户提交的任意串，不回显）。
    repairSubmittedAt:
      claim.repairSubmittedAt === undefined
        ? null
        : formatDateTime(claim.repairSubmittedAt, lang),
    repairPhotos: claim.repairPhotoRefs.map((ref) => ({
      src: `/photos/${ref}`,
    })),
    repairNote:
      claim.repairNote === undefined
        ? null
        : {
            text: claim.repairNote.text,
            lang: supportedLang(claim.repairNote.lang),
          },
  };
}

function isFormIntent(value: string): value is FormIntent {
  return (FORM_INTENTS as readonly string[]).includes(value);
}

/** intent 严格相等且恰好一个：空串、大小写变体、File、重复键都是 undefined。 */
function formIntentOf(form: FormData): FormIntent | undefined {
  const intents = form.getAll("intent");
  if (intents.length !== 1) {
    return undefined;
  }
  const raw = intents[0];
  return typeof raw === "string" && isFormIntent(raw) ? raw : undefined;
}

/** useActionData 的值收窄成错误键：没带或不是已知键时是 undefined。 */
function formErrorOf(raw: unknown): FormError | undefined {
  if (typeof raw !== "object" || raw === null || !("error" in raw)) {
    return undefined;
  }
  return (
    [
      "workerId",
      "workerBanned",
      "fee",
      "conflict",
      "blocked",
      "invalid_intent",
    ] as const
  ).find((key) => key === raw.error);
}

/** 只信非负整数的剩余额度（#3447）：action 数据过了序列化，core 给什么
 *  形状都兜住（写法同 operator.disputes.warranty.$claimId）。 */
function nonNegativeIntCents(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

/**
 * useActionData 的值收窄成错误键与剩余额度：额度只在 fee 错误带非负整数
 * 时下发（可以取 0，判断用 !== undefined 不用真值），其余错误键一律不带
 * ——页面只在返修费字段用它填带金额的超额文案。
 */
function formStateOf(raw: unknown): {
  error: FormError | undefined;
  remainingCents: number | undefined;
} {
  const error = formErrorOf(raw);
  const remainingCents =
    error === "fee" && typeof raw === "object" && raw !== null
      ? nonNegativeIntCents((raw as { remainingCents?: unknown }).remainingCents)
      : undefined;
  return { error, remainingCents };
}

/** 字段错误 400、页面过期 / 被挡 409。带 remainingCents 时下发给页面
 *  （#3447 超累计上限）。 */
function failure(error: FormError, remainingCents?: number) {
  return data(
    remainingCents === undefined
      ? { error }
      : { error, remainingCents } satisfies FormResult,
    { status: error === "conflict" || error === "blocked" ? 409 : 400 },
  );
}

/**
 * 同一 Assignment 上挡住另派的其他 Claim（#1698）：状态在
 * RAISE_BLOCKING_CLAIM_STATUSES 里、且不是当前这张。loader 与 action 的
 * 失败路径共用；挡住集合本身由 core 在写入时强制（#1685），这里只读。
 */
function blockingClaimOf(
  claim: WarrantyClaim,
  others: readonly WarrantyClaim[],
): WarrantyClaim | undefined {
  return others.find(
    (other) =>
      other.id !== claim.id &&
      RAISE_BLOCKING_CLAIM_STATUSES.includes(other.status),
  );
}

/**
 * 另派撞上 WarrantyClaimStateError 后区分原因（#1698）：core 对「被同单
 * 另一张进行中的 Claim 挡住」与「Claim 已不在 refused / timedOut（页面
 * 过期）」抛同一个错。Claim 本身已不在可处理状态（或已不存在）仍是
 * conflict；还是 refused / timedOut 时同一 Assignment 上有别的挡住状态的
 * Claim 才是 blocked。只读，不产生副作用。
 */
async function assignConflictOf(claimId: string): Promise<FormError> {
  const store = getServerWarrantyClaimStore();
  const claim = await store.get(claimId);
  if (
    claim === undefined ||
    (claim.status !== "refused" && claim.status !== "timedOut")
  ) {
    return "conflict";
  }
  return blockingClaimOf(
    claim,
    await store.listByAssignment(claim.assignmentId),
  ) === undefined
    ? "conflict"
    : "blocked";
}

/**
 * 命令层抛的错 → 错误键。核心错误按 error.name 映射（不用 instanceof：
 * 路由测试 resetModules 后会是另一个类）：金额、被指派者两类是字段错误
 * （被 Ban 的 Worker 是专用键 workerBanned，#3329），状态已变是冲突
 * （blocked 与否由 assignConflictOf 再查一次 store 区分，#1698）。Claim
 * 不存在与 loader 同一个 404；其余（含命令层的 403）原样抛出。
 */
function commandErrorOf(error: unknown): FormError {
  const name = error instanceof Error ? error.name : undefined;
  switch (name) {
    case "GuaranteeAmountError":
      return "fee";
    case "WarrantyRepairWorkerBannedError":
      return "workerBanned";
    case "WarrantyRepairWorkerError":
      return "workerId";
    case "WarrantyClaimStateError":
      return "conflict";
    case "WarrantyClaimAccessError":
      throw data(null, { status: 404 });
    default:
      throw error;
  }
}

export async function action({ request, params }: Route.ActionArgs) {
  // 检查顺序固定：跨站 → 权限 → 表单 → 命令层，任何拒绝都发生在写库之前
  //（写法同 operator.disputes.$assignmentId）。403 / 404 要 throw 交给 root
  // ErrorBoundary：return 裸 Response 会变成 actionData，组件里取属性就
  // 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  // 另派和取消都只归财务（ADR 0006）。权限放在读表单、校验字段之前：
  // 非财务拿不到字段级的 400，一律 403。
  const user = await requireOperator(request, "finance");
  const form = await readFormData(request);
  const intent = formIntentOf(form);
  if (intent === undefined) {
    return failure("invalid_intent");
  }
  const commands = commandsFor(
    user,
    getServerMarketplace(),
    undefined,
    getServerWarrantyClaims(),
  );
  if (intent === "assign") {
    const workerId = singleString(form, "workerId");
    if (workerId === null) {
      return failure("workerId");
    }
    // 返修费拿不到（缺字段、重复键、File）时传 null：和不是数字一样由
    // core 的 parseGuaranteeAmount 拒成金额错误，路由不再抄一份金额校验。
    // 补写审计（#3239，ADR 0027）：try/catch 在 runAudited 外面，命令
    // 被拒时 fn 抛错、一条审计都不落。数据主体用表单里的被指派 Worker
    // ——命令返回的 WarrantyClaim.workerId 是原 Worker，不能当数据主体。
    try {
      await getServerAuditLog().runAudited(
        [
          {
            actor: { kind: "user", userId: user.id },
            action: "warrantyRepair.assign",
            subject: { type: "user", id: workerId },
            object: { type: "warrantyClaim", id: params.claimId },
            scopeOrganizationId: null,
            reason: null,
          },
        ],
        () =>
          commands.assignWarrantyRepair(
            params.claimId,
            workerId,
            singleString(form, "fee"),
          ),
      );
    } catch (error) {
      // 超累计上限（#3447）：core 在 GuaranteeAmountError 上带出剩余额度
      //（可以取 0，判断用 !== undefined 不用真值），一并下发给页面填进
      // 返修费的带金额超额文案；超单 Job 上限也走 store 累计分支、带
      // 剩余额度（#3448），只有格式错误和非正数没有 remainingCents（仍在
      // core 快速拒绝），走下面 commandErrorOf 仍是通用文案。取消分支的
      // commandErrorOf 不改——取消不带金额。按 error.name 分流，不用
      // instanceof（路由测试 resetModules 后是另一个类）。
      if (error instanceof Error && error.name === "GuaranteeAmountError") {
        const remainingCents = nonNegativeIntCents(
          (error as { remainingCents?: unknown }).remainingCents,
        );
        if (remainingCents !== undefined) {
          return failure("fee", remainingCents);
        }
      }
      const mapped = commandErrorOf(error);
      // 撞上状态错误时再区分一次原因（#1698）：被另一张 Claim 挡住给
      // blocked（与页面隐藏表单的说明一致），其余仍是页面过期的 conflict。
      return failure(
        mapped === "conflict" ? await assignConflictOf(params.claimId) : mapped,
      );
    }
  } else {
    // 页面过期保护：表单带回打开页面时看到的那张返修单 id，与当前最新的
    // 一张不一致（取消后又另派了新的一张、字段缺失或不是字符串）就是按
    // 过期页面提交的，不能取消操作者没见过的返修单。
    const shownRepairId = singleString(form, "repairId");
    const current = await getServerWarrantyClaims().getForOperator(
      params.claimId,
    );
    if (current === undefined) {
      throw data(null, { status: 404 });
    }
    if (shownRepairId === null || current.repair?.id !== shownRepairId) {
      return failure("conflict");
    }
    try {
      // 补写审计（#3239）：数据主体是返修 Worker，用回调拿命令返回的
      // WarrantyRepair.workerId（Claim 的 workerId 是原 Worker），被拒不写。
      await getServerAuditLog().runAudited(
        (cancelled) => [
          {
            actor: { kind: "user", userId: user.id },
            action: "warrantyRepair.cancel",
            subject: { type: "user", id: cancelled.workerId },
            object: { type: "warrantyClaim", id: params.claimId },
            scopeOrganizationId: null,
            reason: null,
          },
        ],
        () => commands.cancelWarrantyRepair(params.claimId),
      );
    } catch (error) {
      return failure(commandErrorOf(error));
    }
  }
  // PRG：重定向回本页，loader 重跑后显示最新的 Claim 与返修单；从全部
  // 视图进来时带上 ?from=all（#2985），返回链接不落回「待处理」。
  return redirect(
    claimDetailHref(params.claimId, fromViewOf(request) === "all"),
  );
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 / 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "operator.warranty.detail.metaTitle") },
  ];
}

/** 一行 <dt>/<dd>：标签在左、值在右（写法照 Dispute 证据页的裁决行）。 */
function DetailRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex gap-3">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

/**
 * workerId 字段的错误文案（#3329）：被 Ban 的 Worker 用专用键，其它原因
 * （原 Worker、账号不存在、角色不对）沿用通用键；其余错误键不落在这一格。
 */
function workerIdErrorOf(
  error: FormError | undefined,
  lang: "en" | "zh-CN",
): string | undefined {
  switch (error) {
    case "workerId":
      return t(lang, "operator.warranty.form.error.workerId");
    case "workerBanned":
      return t(lang, "operator.warranty.form.error.workerBanned");
    default:
      return undefined;
  }
}

/**
 * 返修费字段的错误文案（#3447）：超累计上限时 action 带出剩余额度，用
 * 带具体金额的 feeOverCap 文案（{amount} 由 split/join 填，t() 不支持
 * 插值，写法同 Dispute 页的 amountErrorText）；其余金额错误（格式错误
 * 和非正数，没有 remainingCents，#3448）沿用通用 fee 文案。其余错误键
 * 不出这一格。
 */
function feeErrorOf(
  lang: "en" | "zh-CN",
  error: FormError | undefined,
  remainingCents: number | undefined,
): string | undefined {
  if (error !== "fee") {
    return undefined;
  }
  if (remainingCents === undefined) {
    return t(lang, "operator.warranty.form.error.fee");
  }
  return t(lang, "operator.warranty.form.error.feeOverCap")
    .split("{amount}")
    .join(formatNzd(remainingCents, lang));
}

/** 另派返修表单（财务专属）：Worker 用账号 id 文本框选，不弹确认框（照 Payouts 页的 Bonus 表单）。 */
function AssignRepairForm({
  lang,
  submitting,
  error,
  remainingCents,
}: {
  lang: "en" | "zh-CN";
  submitting: boolean;
  error: FormError | undefined;
  remainingCents: number | undefined;
}) {
  return (
    <Card>
      <CardTitle>{t(lang, "operator.warranty.assign.title")}</CardTitle>
      <p className="mt-1 text-sm text-muted-foreground">
        {t(lang, "operator.warranty.assign.description")}
      </p>
      <Form method="post" className="mt-4 flex max-w-md flex-col gap-3">
        <input type="hidden" name="intent" value="assign" />
        <Field
          label={t(lang, "operator.warranty.assign.workerId")}
          help={t(lang, "operator.warranty.assign.workerIdHelp")}
          error={workerIdErrorOf(error, lang)}
          disabled={submitting}
        >
          {(control) => (
            <Input {...control} name="workerId" autoComplete="off" required />
          )}
        </Field>
        <Field
          label={t(lang, "operator.warranty.assign.fee")}
          help={t(lang, "operator.warranty.assign.feeHelp")}
          error={feeErrorOf(lang, error, remainingCents)}
          disabled={submitting}
        >
          {(control) => (
            <MoneyInput {...control} name="fee" autoComplete="off" required />
          )}
        </Field>
        <div>
          <Button
            type="submit"
            loading={submitting}
            loadingLabel={t(lang, "operator.warranty.assign.submitting")}
          >
            {t(lang, "operator.warranty.assign.submit")}
          </Button>
        </div>
      </Form>
    </Card>
  );
}

/** 返修单卡片底部的取消入口（财务专属）：改状态前过弹窗，写明工单、Worker 与返修费。 */
function CancelRepairSection({
  lang,
  claimId,
  fromAll,
  title,
  repair,
  submitting,
}: {
  lang: "en" | "zh-CN";
  claimId: string;
  fromAll: boolean;
  title: string;
  repair: RepairView;
  submitting: boolean;
}) {
  const [open, setOpen] = useState(false);
  const submit = useSubmit();
  return (
    <div className="mt-3 flex flex-col gap-3 border-t border-border pt-3">
      <div>
        <Button
          type="button"
          variant="secondary"
          onClick={() => setOpen(true)}
          loading={submitting}
          loadingLabel={t(lang, "operator.warranty.cancel.submitting")}
        >
          {t(lang, "operator.warranty.cancel.submit")}
        </Button>
      </div>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={t(lang, "operator.warranty.cancel.title")}
        confirmLabel={t(lang, "operator.warranty.cancel.button")}
        cancelLabel={t(lang, "common.ui.cancel")}
        onConfirm={() =>
          // action 要显式给（提交到本路由）：原因同 operator.payouts
          //（不指定 action 时解析不出目标，POST 发不出去）。显式的 "."
          // 不带当前 query，从全部视图进来时改成带 ?from=all 的完整地址
          //（#2985），action 的 PRG 重定向才保得住来源。
          submit(
            { intent: "cancel", repairId: repair.id },
            {
              method: "post",
              action: fromAll ? claimDetailHref(claimId, true) : ".",
            },
          )
        }
      >
        <p>{t(lang, "operator.warranty.cancel.body")}</p>
        <dl className="mt-2 flex flex-col gap-1">
          <DetailRow label={t(lang, "operator.warranty.column.job")}>
            <span className="font-semibold text-foreground">{title}</span>
          </DetailRow>
          <DetailRow label={t(lang, "operator.warranty.repair.worker")}>
            <span className="font-semibold text-foreground">
              {repair.workerName}
            </span>
          </DetailRow>
          <DetailRow label={t(lang, "operator.warranty.repair.fee")}>
            <span className="font-semibold text-foreground tabular-nums">
              {repair.fee}
            </span>
          </DetailRow>
        </dl>
      </ConfirmDialog>
    </div>
  );
}

export default function OperatorWarrantyClaimDetailPage() {
  const {
    lang,
    backHref,
    fromAll,
    claimId,
    jobId,
    title,
    requesterName,
    workerName,
    statusLabel,
    raisedAt,
    description,
    descriptionLangLabel,
    repair,
    isFinance,
    canAssign,
    canCancel,
    blockingClaimId,
    hasWarrantyDispute,
    repairSubmittedAt,
    repairPhotos,
    repairNote,
  } = useLoaderData<typeof loader>();
  const { error, remainingCents } = formStateOf(useActionData<typeof action>());
  const submitting = useNavigation().state !== "idle";

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.warranty.detail.title")}
        // Claim id 给运营对照用（照 Dispute 证据页把 assignmentId 放在状态旁）。
        description={claimId}
        actions={
          <Link
            to={backHref}
            className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
          >
            {t(lang, "operator.warranty.detail.back")}
          </Link>
        }
      />
      {/* 冲突提示放页面层：409 后 loader 重读，表单可能已经消失（Claim 已
          不在可处理的状态），提示要还在。blocked（被另一张 Claim 挡住，
          #1698）也是 409，但说明用的是被挡的原因。 */}
      {error === "conflict" ||
      error === "blocked" ||
      error === "invalid_intent" ? (
        <Alert tone="destructive">
          {t(lang, `operator.warranty.form.error.${error}`)}
        </Alert>
      ) : null}
      <Card>
        <CardTitle>{t(lang, "operator.warranty.detail.claim")}</CardTitle>
        {/* 说明是用户内容：显示原文（不翻译），保留换行。 */}
        <h3 className="mt-3 text-sm font-medium text-muted-foreground">
          {t(lang, "operator.warranty.detail.description")}
        </h3>
        <p className="mt-1 whitespace-pre-line text-sm">{description}</p>
        <dl className="mt-4 flex flex-col gap-1 border-t border-border pt-2 text-sm">
          <DetailRow label={t(lang, "operator.warranty.column.job")}>
            <Link
              to={`/operator/jobs/${jobId}`}
              className="font-medium text-primary hover:underline"
            >
              {title}
            </Link>
          </DetailRow>
          <DetailRow label={t(lang, "operator.warranty.column.requester")}>
            {requesterName}
          </DetailRow>
          <DetailRow label={t(lang, "operator.warranty.column.worker")}>
            {workerName}
          </DetailRow>
          <DetailRow label={t(lang, "operator.warranty.column.status")}>
            <TextLabel label={statusLabel} />
          </DetailRow>
          <DetailRow label={t(lang, "operator.warranty.column.raisedAt")}>
            <span className="whitespace-nowrap tabular-nums">{raisedAt}</span>
          </DetailRow>
          <DetailRow label={t(lang, "operator.warranty.detail.descriptionLang")}>
            {descriptionLangLabel ?? (
              <span className="text-muted-foreground">—</span>
            )}
          </DetailRow>
        </dl>
        {/* 返修凭证（#2804）：有返修提交（原 Worker 提交返修）时显示提交
            时间、照片与说明；没有时整块不渲染。照片网格照
            operator.disputes.warranty.$claimId.tsx 的 PhotoList：缩略图
            是指向原图的普通 <a>（新标签页打开）。「点开大图」即此。 */}
        {repairSubmittedAt !== null && (
          <div className="mt-3 border-t border-border pt-3 text-sm">
            <dl className="flex flex-col gap-1">
              <DetailRow
                label={t(lang, "operator.warranty.detail.repairSubmittedAt")}
              >
                <span className="whitespace-nowrap tabular-nums">
                  {repairSubmittedAt}
                </span>
              </DetailRow>
            </dl>
            {repairPhotos.length > 0 && (
              <div className="mt-2">
                <h3 className="font-medium text-muted-foreground">
                  {t(lang, "operator.warranty.detail.repairPhotos")}
                </h3>
                <div className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(8rem,1fr))] gap-2">
                  {repairPhotos.map((photo) => (
                    <a
                      key={photo.src}
                      href={photo.src}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <img
                        src={photo.src}
                        alt={t(lang, "operator.warranty.detail.repairPhotoAlt")}
                        className="aspect-square w-full object-cover rounded-control border border-border"
                      />
                    </a>
                  ))}
                </div>
              </div>
            )}
            {repairNote !== null && (
              <div className="mt-2">
                <h3 className="font-medium text-muted-foreground">
                  {t(lang, "operator.warranty.detail.repairNote")}
                </h3>
                {/* 说明显示原文（不翻译），保留换行；原文语言是 en /
                    zh-CN 时照 description 标出来。 */}
                <p className="mt-1 whitespace-pre-line">{repairNote.text}</p>
                {repairNote.lang !== undefined && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t(lang, `common.lang.${repairNote.lang}`)}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
        {/* 质保期 Dispute 的只读证据页（#2025）：有 Dispute 才出链接，
            未结案和已结案都算；写模板插值是给 wiring-check 认入口（#2026）。 */}
        {hasWarrantyDispute && (
          <Link
            to={`/operator/disputes/warranty/${claimId}`}
            className="mt-2 inline-flex min-h-11 items-center font-medium text-primary hover:underline"
          >
            {t(lang, "operator.warranty.detail.viewDispute")}
          </Link>
        )}
      </Card>
      {/* 没有返修单时整块不渲染。 */}
      {repair !== null && (
        <Card>
          <CardTitle>{t(lang, "operator.warranty.repair.title")}</CardTitle>
          <dl className="mt-3 flex flex-col gap-1 text-sm">
            <DetailRow label={t(lang, "operator.warranty.repair.worker")}>
              {repair.workerName}
            </DetailRow>
            <DetailRow label={t(lang, "operator.warranty.repair.fee")}>
              <span className="whitespace-nowrap tabular-nums">{repair.fee}</span>
            </DetailRow>
            <DetailRow label={t(lang, "operator.warranty.repair.status")}>
              <TextLabel label={repair.statusLabel} />
            </DetailRow>
            <DetailRow label={t(lang, "operator.warranty.repair.assignedAt")}>
              <span className="whitespace-nowrap tabular-nums">
                {repair.assignedAt}
              </span>
            </DetailRow>
          </dl>
          {isFinance && canCancel && (
            <CancelRepairSection
              lang={lang}
              claimId={claimId}
              fromAll={fromAll}
              title={title}
              repair={repair}
              submitting={submitting}
            />
          )}
        </Card>
      )}
      {isFinance && canAssign && !blockingClaimId && (
        <AssignRepairForm
          lang={lang}
          submitting={submitting}
          error={error}
          remainingCents={remainingCents}
        />
      )}
      {/* 另派被同单另一张进行中的 Claim 挡住（#1698）：表单换成说明与那张
          Claim 的链接（只对财务，和表单同一条件；普通运营页面不变）。 */}
      {isFinance && canAssign && blockingClaimId && (
        <Card>
          <p className="text-sm">
            {t(lang, "operator.warranty.form.error.blocked")}
          </p>
          <Link
            to={`/operator/warranty-claims/${blockingClaimId}`}
            className="mt-2 inline-flex min-h-11 items-center font-medium text-primary hover:underline"
          >
            {t(lang, "operator.warranty.detail.blockingClaimLink")}
          </Link>
        </Card>
      )}
    </div>
  );
}
