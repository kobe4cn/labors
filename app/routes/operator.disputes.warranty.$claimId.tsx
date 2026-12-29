// /operator/disputes/warranty/:claimId（#2025，质保 3a/3；#2107 加裁决
// 表单）：运营后台的质保期 Dispute 证据页。以 claimId 为键——同一个
// Assignment 可以有多张 Claim，不能用 assignmentId 定位
//（/operator/disputes/warranty 本身没有 claimId，落进 :assignmentId
// 路由 404，是预期行为）。页面显示 Claim 的说明、原 Worker 与状态，
// Dispute 的说明、照片与发起时间；已结案的 Dispute 也能打开；页面末尾
// 是裁决状态区块（#2106：待裁 / 待财务确认 / 已结案），待裁时区块后出
// 裁决表单：普通运营与财务都能提交「退款（填金额）」或「驳回」，提交
// 只留痕、不写账本（ADR 0006）。待财务确认时，非提交人的财务在区块后
// 看到「确认裁决」按钮（#2138，纯表单、不开 JS 可用），确认才写账本、
// 结案；提交人本人只看到「须由另一位财务确认」的提示。表单不
// 开 JS 也可用（#2137）：金额框常驻、全 uncontrolled，提交失败按 echo
// 回显所选种类与已填金额。普通运营和财务都放行（ADR 0006：非资金功能
// 不区分档位）；布局
// loader 与页面 loader 并行执行，本页必须自己挡。入口由后两张子票接：
// Claim 详情页链接（拆 2/3）与 Dispute 列表的阶段列（拆 3/3）。数据拼
// 装在 app/operator/warranty-dispute-evidence.ts。
import {
  data,
  Form,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { Route } from "./+types/operator.disputes.warranty.$claimId";

import { commandsFor, type Commands } from "../auth/commands";
import { requireOperator } from "../auth/session.server";
import { getServerAuditLog } from "../core/audit-log.server";
import { isPlausibleId } from "../core/ids";
import {
  getServerMarketplace,
  getServerWarrantyClaimStore,
  getServerWarrantyClaims,
} from "../core/marketplace.server";
import type { User } from "../core/ports";
import type { WarrantyDisputeVerdictKind } from "../core/warranty-claim";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { t, type Lang, type MessageKey } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import {
  parseWarrantyVerdictKind,
  readAmountField,
  warrantyVerdictErrorOf,
  type WarrantyVerdictKind,
} from "../operator/warranty-dispute-verdict-form";
import {
  confirmabilityOf,
  loadWarrantyDisputeEvidence,
  type WarrantyConfirmBlockedReason,
  type WarrantyDisputeVerdictStatus,
} from "../operator/warranty-dispute-evidence";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { Field, Input } from "../ui/field";
import { PageHeader } from "../ui/page-header";
import { TextLabel } from "../ui/text-label";
import { rejectCrossSitePost } from "../http.server";

type PhotoView = { src: string };

/**
 * 裁决区块下发的形状：状态、种类，金额按语言格式化好（只有退款裁决有）。
 * 经手人 id 不下发：本页还不显示经手人。
 */
type VerdictView = {
  status: WarrantyDisputeVerdictStatus;
  kind: WarrantyDisputeVerdictKind | null;
  amount: string | null;
};

const VERDICT_STATUS_KEY = {
  pending: "operator.warranty.dispute.verdict.status.pending",
  awaitingConfirmation:
    "operator.warranty.dispute.verdict.status.awaitingConfirmation",
  resolved: "operator.warranty.dispute.verdict.status.resolved",
} as const;

const VERDICT_KIND_KEY = {
  refund: "operator.warranty.dispute.verdict.kind.refund",
  reject: "operator.warranty.dispute.verdict.kind.reject",
} as const;

/** 确认入口被挡住的原因 → 说明文案（#2145）；值域由 loader 锁死。 */
const CONFIRM_BLOCKED_KEY: Record<WarrantyConfirmBlockedReason, MessageKey> = {
  claimNotRefundable:
    "operator.warranty.dispute.verdict.confirm.claimNotRefundable",
};

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡。不传 permission：
  // 普通运营和财务都能看（ADR 0006）；档位只决定下面的确认入口。
  const viewer = await requireOperator(request);
  const lang = await getLang(request);
  // 形状非法的 claimId 与「不存在」同一个 404，且必须挡在查库之前：
  // NUL 一类的字节进 PG 的 store 会抛 invalid byte sequence 的 500。
  if (!isPlausibleId(params.claimId)) {
    throw data(null, { status: 404 });
  }
  const evidence = await loadWarrantyDisputeEvidence(
    {
      repo: getServerRepository(),
      claims: getServerWarrantyClaims(),
      store: getServerWarrantyClaimStore(),
    },
    params.claimId,
    lang,
  );
  // Claim 或 Dispute 任一不存在都是 404。
  if (evidence === undefined) {
    throw data(null, { status: 404 });
  }
  // 照片只下发 /photos/<ref> 的 src，写法同 operator.disputes.
  // $assignmentId.tsx：每张缩略图是指向原图的普通 <a>，不能用 <Link>。
  const photos: PhotoView[] = evidence.photoRefs.map((ref) => ({
    src: `/photos/${ref}`,
  }));
  const verdict: VerdictView = {
    status: evidence.verdict.status,
    kind: evidence.verdict.kind ?? null,
    amount:
      evidence.verdict.amountCents === undefined
        ? null
        : formatNzd(evidence.verdict.amountCents, lang),
  };
  // 确认入口（#2138/#2145）：confirmabilityOf 与 core 的判定顺序一致
  //（退款先看 Claim 状态 409，再看四眼原则 403——提交人不明的旧记录
  // fail-closed 同拒）。权限严格相等：权限列是脏值或没设时都是 false，
  // 命令层同样按非财务拒绝（403）。只下发布尔与一个枚举值：提交人 id
  // 只在服务端比较，原始 Claim 状态不出 loader，都不进页面数据。
  const confirmability = confirmabilityOf({
    verdict: evidence.verdict,
    claimStatus: evidence.claimStatus,
    viewerId: viewer.id,
    viewerPermission: viewer.operatorPermission,
  });
  return {
    lang,
    claimId: evidence.claimId,
    description: evidence.description,
    workerName: evidence.workerName,
    statusLabel: evidence.statusLabel,
    statement: evidence.statement,
    photos,
    raisedAt: formatDateTime(evidence.raisedAt, lang),
    verdict,
    // 确认表单带回的提交时刻（#3185 2/2，防确认一个自己没看到的重新
    // 提交）：只在裁决待财务确认时下发 ISO 串（保留毫秒，与库里的
    // Date 相等比较才命中）。reworkOrdered 的 Job Dispute 先例见
    // operator.disputes.$assignmentId.tsx。
    submittedAtIso:
      evidence.verdict.status === "awaitingConfirmation" &&
      evidence.verdict.submittedAt !== undefined
        ? evidence.verdict.submittedAt.toISOString()
        : null,
    canConfirm: confirmability.canConfirm,
    // 驳回入口（#3186）：同一四眼规则，不受 Claim 不可赔付影响。
    canReject: confirmability.canReject,
    // 提交人本人（不论档位）看到「须由另一位财务确认」的提示。
    selfSubmitted: confirmability.selfSubmitted,
    confirmBlockedReason: confirmability.blockedReason,
  };
}

/** action 的错误键全集（组件按 includes 防御序列化后的 actionData）。 */
type VerdictFormError = "amount" | "kind" | "conflict" | "overCap";

const FORM_ERRORS: readonly VerdictFormError[] = [
  "amount",
  "kind",
  "conflict",
  "overCap",
];

type VerdictFormResult = {
  error: VerdictFormError;
  echo?: VerdictFormEcho;
  /** 额度不足（#3186）时的剩余 Guarantee 额度；core 没给（旧形状）就不带。 */
  remainingCents?: number;
};

/**
 * 回显进表单的形状（#2137）：上次提交所选的种类与已填金额。kind 是
 * null 表示没有可回显的种类（两个 radio 都不选）。
 */
type VerdictFormEcho = {
  kind: WarrantyVerdictKind | null;
  amount: string;
};

/** 没有可回显的提交：两个 radio 都不选、金额为空。 */
const NO_ECHO: VerdictFormEcho = { kind: null, amount: "" };

/** 只信非负整数的剩余额度（#3186 / #3320）：core 给什么形状都兜住。 */
function nonNegativeIntCents(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

/** GuaranteeAmountError 上的剩余额度：形状不对（含没有）返回 undefined。 */
function remainingCentsOf(error: unknown): number | undefined {
  return nonNegativeIntCents(
    (error as { remainingCents?: unknown }).remainingCents,
  );
}

/**
 * useActionData 的值过了序列化，防御性读取（写法同
 * operator.warranty-claims.$claimId #226）：error 键外值回落到无提示；
 * echo 只用于回显——kind 不在白名单就是 null（不选中）、amount 不是
 * 字符串就是空串，字符串原样交给 React 转义。回显值不参与校验：恶意
 * 金额再提交时照 5b 的规则变成 400 金额字段错误、不落库。overCap 的
 * remainingCents 只在非负整数时下发（序列化后仍可能是任意脏值，脏值
 * 不带金额，仍出 overCap 提示，只是没有金额数字）。
 */
function formStateOf(raw: unknown): {
  error: VerdictFormError | undefined;
  echo: VerdictFormEcho;
  remainingCents: number | undefined;
} {
  if (typeof raw !== "object" || raw === null) {
    return { error: undefined, echo: NO_ECHO, remainingCents: undefined };
  }
  const record = raw as { error?: unknown; echo?: unknown; remainingCents?: unknown };
  const error =
    typeof record.error === "string" &&
    (FORM_ERRORS as readonly string[]).includes(record.error)
      ? (record.error as VerdictFormError)
      : undefined;
  const remainingCents = nonNegativeIntCents(record.remainingCents);
  if (typeof record.echo !== "object" || record.echo === null) {
    return { error, echo: NO_ECHO, remainingCents };
  }
  const echo = record.echo as { kind?: unknown; amount?: unknown };
  return {
    error,
    echo: {
      kind: parseWarrantyVerdictKind(echo.kind) ?? null,
      amount: typeof echo.amount === "string" ? echo.amount : "",
    },
    remainingCents,
  };
}

/**
 * action 接受的 intent 全集：提交裁决、财务确认裁决（#2138）与财务驳回
 * 退回重填（#3122 拆 1/3），动作里按 intent 分流。
 */
const FORM_INTENTS = [
  "submitVerdict",
  "confirmVerdict",
  "rejectVerdict",
] as const;

/** intent 严格相等且恰好一个：空串、大小写变体、File、重复键都是 undefined。 */
function formIntentOf(
  form: FormData,
): (typeof FORM_INTENTS)[number] | undefined {
  const intents = form.getAll("intent");
  if (intents.length !== 1) {
    return undefined;
  }
  const raw = intents[0];
  return typeof raw === "string" &&
    (FORM_INTENTS as readonly string[]).includes(raw)
    ? (raw as (typeof FORM_INTENTS)[number])
    : undefined;
}

export async function action({ request, params }: Route.ActionArgs) {
  // 检查顺序固定：跨站 → 权限 → claimId → Dispute 存在 → Claim 存在
  // （审计的数据主体要它的 workerId）→ 表单 → 命令层，任何拒绝都发生
  // 在写库之前（写法同 operator.disputes.$assignmentId）。403 / 404 要
  // throw 交给 root ErrorBoundary：return 裸 Response 会变成 actionData，
  // 组件里取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  // general 和 finance 都能提交裁决（#22 决定 2A；ADR 0006：提交只留痕、
  // 动钱要等财务确认）。确认分支的财务门禁在命令层 denyIfNotFinance
  //（#2138）。requireOperator 不传
  // permission：真正的门禁是命令层与 core 的状态检查，不靠隐藏表单。
  const user = await requireOperator(request);
  // 形状非法的 claimId 与「不存在」同一个 404，挡在读表单与查库之前
  //（写法同 loader：NUL 一类的字节进 PG 的 store 会抛 500）。
  if (!isPlausibleId(params.claimId)) {
    throw data(null, { status: 404 });
  }
  // Claim 在但没有 Dispute 时与 loader 同一个 404（口径一致，#2108 拆
  // 5c-1）：命令层对「没有 Dispute」抛的状态错误映射成 409，那条路应该
  // 只有「已提交过 / 已结案」（含并发落败）走。Claim 不存在时
  // getDisputeByClaim 同样返回 undefined，预检先于读表单与命令层，不
  // 写库；#1338 拆 5c 的 intent 分流加进来时也要保持在分流之前。
  const dispute = await getServerWarrantyClaimStore().getDisputeByClaim(
    params.claimId,
  );
  if (dispute === undefined) {
    throw data(null, { status: 404 });
  }
  // 审计的数据主体是原 Worker（#3239）：Dispute 记录不带 workerId，从
  // Claim 取，每请求读一次。Dispute 在而 Claim 不在是不可能出现的状态，
  // 仍与 loader 同一个 404，不带着空数据主体往下走。
  const claim = await getServerWarrantyClaimStore().get(params.claimId);
  if (claim === undefined) {
    throw data(null, { status: 404 });
  }
  const form = await readFormData(request);
  const intent = formIntentOf(form);
  const commands = commandsFor(
    user,
    getServerMarketplace(),
    undefined,
    getServerWarrantyClaims(),
  );
  // 确认分支先于解析裁决种类分流：确认表单没有 kind，不能被当成 400 种类
  // 错误挡掉。
  if (intent === "confirmVerdict") {
    return confirmVerdict(
      commands,
      params.claimId,
      form,
      user,
      claim.workerId,
    );
  }
  // 驳回分支同样先于解析裁决种类分流：驳回表单没有 kind / amount，只有
  // intent 和页面读到的 submittedAt（#3122 拆 1/3）。
  if (intent === "rejectVerdict") {
    return rejectVerdict(
      commands,
      params.claimId,
      form,
      user,
      claim.workerId,
    );
  }
  // intent 与裁决种类都要求严格相等且恰好一个。intent 缺失 / 重复 /
  // 白名单外与种类缺失 / 重复共用 kind 字段
  // 错误：隐藏字段坏了不可能由正常操作触发（写法同
  // operator.disputes.$assignmentId 的 invalid_kind）。种类先在路由层
  // 用白名单挡掉，不合法直接 400 字段错误、不进命令层。
  const kinds = form.getAll("kind");
  // 回显取表单原值，kind 与 amount 各取一次（#2137）：kind 过白名单，
  // 其他值一律不选中；amount 是字符串就原样带回。重复键与下面的解析
  // 同一口径：恰好一个才取。
  const amounts = form.getAll("amount");
  const echo: VerdictFormEcho = {
    kind:
      kinds.length === 1 ? (parseWarrantyVerdictKind(kinds[0]) ?? null) : null,
    amount: amounts.length === 1 ? (readAmountField(amounts[0]) ?? "") : "",
  };
  const kind =
    intent === undefined || kinds.length !== 1
      ? undefined
      : parseWarrantyVerdictKind(kinds[0]);
  if (kind === undefined) {
    return data({ error: "kind", echo } satisfies VerdictFormResult, {
      status: 400,
    });
  }
  // 金额只在退款时读：驳回必须不带金额（core 拒带金额的 reject）。格式
  // 与上限由 core 的 parseGuaranteeAmount 判（上限 jobCapFor 未导出），
  // 任何失败都映射成 400 金额字段错误，且校验在写库之前完成、不留半个
  // 裁决。
  const amount =
    kind === "refund" && amounts.length === 1
      ? readAmountField(amounts[0])
      : undefined;
  try {
    // 补写审计（#3239，ADR 0027）：try/catch 在 runAudited 外面，命令
    // 被拒（含门禁 403）时 fn 抛错、一条审计都不落。
    await getServerAuditLog().runAudited(
      [
        {
          actor: { kind: "user", userId: user.id },
          action: "warrantyDispute.submitVerdict",
          subject: { type: "user", id: claim.workerId },
          object: { type: "warrantyClaim", id: params.claimId },
          scopeOrganizationId: null,
          reason: null,
        },
      ],
      () =>
        commands.submitWarrantyDisputeVerdict(params.claimId, {
          kind,
          amount,
        }),
    );
  } catch (error) {
    const mapped = warrantyVerdictErrorOf(error);
    if (mapped === undefined) {
      // 命令层的 403 等其余错误原样抛出（交给 root ErrorBoundary）。
      throw error;
    }
    if (mapped.status === 404) {
      // Claim 不存在或不可达与 loader 同一个 404。
      throw data(null, { status: 404 });
    }
    // 400 / 409 带回显（#2137）：提交失败后表单回到所选种类与已填金额。
    // 金额超额（#3320）：GuaranteeAmountError 带剩余额度时透传（只信
    // 非负整数，读法与下面确认失败的 #3186 一致），表单在金额字段下
    // 显示带具体金额的超额报错；格式 / 0 / 负数被拒时不带，仍用通用文案。
    return data(
      {
        error: mapped.field ?? "conflict",
        echo,
        remainingCents: remainingCentsOf(error),
      } satisfies VerdictFormResult,
      { status: mapped.status },
    );
  }
  // PRG：重定向回本页，loader 重跑后裁决区块显示「待财务确认」，表单
  // 不再出现。
  return redirect(`/operator/disputes/warranty/${params.claimId}`);
}

/**
 * 财务确认裁决（#2138）。错误按 error.name 映射，直接写在这里、不复用
 * warrantyVerdictErrorOf：那里把 GuaranteeAmountError 当提交时的 400
 * 金额错误，确认时它只可能来自状态变化，应是 409。
 * - 非财务（含权限列没设、脏值）：先在本函数开头抛 403（#3304 PERM-015，
 *   排在 submittedAt 的 400 之前），命令层 denyIfNotFinance 保留；
 * - 四眼原则：提交人本人确认时 core 抛 DisputeSelfConfirmationError →
 *   throw 403。core 先判已结案（409）再判本人，所以本人对已结案的裁决
 *   再 POST 是 409；
 * - 已结案、还没提交裁决、Claim 已不在可赔付状态、金额已越过上限：409，
 *   不带 echo（确认表单没有可回填的输入），不写账；
 * - Claim 不可达：与 loader 同一个 404。
 * 确认表单带回页面读到的 submittedAt（#3185 2/2，防确认一个自己没看到
 * 的重新提交）：core 用它做条件写入，读到之后被驳回并重新提交的旧页面
 * 确认不了（409 conflict、不写账）。提交后只能由财务驳回重填（#3122），
 * 页面过期还有「已被别人确认」与「Claim 状态已变」，都由 core 判 409、
 * 不写账。submittedAt 缺失 / 重复 / 不是合法时刻都是 400 字段错误（隐藏
 * 字段坏了不可能由正常操作触发，写法同 rejectVerdict 的口径），挡在命令
 * 层之前、不写库。成功后在同一事务里补写一条审计（#3239），被拒不写。
 */
async function confirmVerdict(
  commands: Commands,
  claimId: string,
  form: FormData,
  // 审计条目与财务门禁用（#3239）：操作人是当前 Operator，数据主体是原
  // Worker（Claim 的 workerId，不是 Dispute 上的任何经手人）。
  actor: User,
  subjectWorkerId: string,
) {
  // 财务门禁提前到表单校验之前（PERM-015，#3304）：非 finance（含权限
  // 列没设、脏值）一律 403，排在 submittedAt 的 400 之前，不能靠缺字段
  // 把 403 换成 400。判定写法同 denyIfNotFinance；命令层的门禁保留。
  if (actor.operatorPermission !== "finance") {
    throw data(null, { status: 403 });
  }
  const submittedAt = submittedAtOf(form);
  if (submittedAt === undefined) {
    return data({ error: "conflict" } satisfies VerdictFormResult, {
      status: 400,
    });
  }
  try {
    // 补写审计（#3239）：try/catch 在 runAudited 外面，命令被拒（含
    // 财务门禁 403、四眼 403、submittedAt 对不上 409）时 fn 抛错、一条
    // 审计都不落。
    await getServerAuditLog().runAudited(
      [
        {
          actor: { kind: "user", userId: actor.id },
          action: "warrantyDispute.confirmVerdict",
          subject: { type: "user", id: subjectWorkerId },
          object: { type: "warrantyClaim", id: claimId },
          scopeOrganizationId: null,
          reason: null,
        },
      ],
      () => commands.confirmWarrantyDisputeVerdict(claimId, submittedAt),
    );
  } catch (error) {
    const errorName = error instanceof Error ? error.name : undefined;
    switch (errorName) {
      case "DisputeSelfConfirmationError":
        throw data(null, { status: 403 });
      case "WarrantyDisputeConfirmStateError":
      case "WarrantyClaimStateError":
        return data({ error: "conflict" } satisfies VerdictFormResult, {
          status: 409,
        });
      case "GuaranteeAmountError": {
        // 累计 Guarantee 额度不足（#3186）：与「已被裁决或已结案」分开
        // 提示，带剩余额度让财务知道该按多少重新提交。core 被拒不写
        // 审计、不写账（runAudited 的 fn 抛错），这里只是翻译错误形状。
        // 不用 instanceof：switch 按 error.name 分流，剩余额度按形状读
        //（只信非负整数，其他都不带金额，remainingCentsOf 与提交超额
        // 的 #3320 共用），与 formStateOf 的防御口径一致。
        return data(
          {
            error: "overCap",
            remainingCents: remainingCentsOf(error),
          } satisfies VerdictFormResult,
          { status: 409 },
        );
      }
      case "WarrantyClaimAccessError":
        throw data(null, { status: 404 });
      default:
        throw error;
    }
  }
  // PRG：重定向回本页，loader 重跑后裁决区块显示「已结案」，确认按钮
  // 消失。
  return redirect(`/operator/disputes/warranty/${claimId}`);
}

/**
 * 财务驳回待确认的裁决（#3122 拆 1/3，退回重填）：清裁决四列，Dispute
 * 回到待提交。错误按 error.name 映射，写法照 confirmVerdict：
 * - 非财务（含权限列没设、脏值）：先在本函数开头抛 403（#3304 PERM-015，
 *   排在 submittedAt 的 400 之前），命令层 denyIfNotFinance 保留；
 * - 四眼原则：提交人本人驳回时 core 抛 DisputeSelfConfirmationError →
 *   throw 403；
 * - 已结案、还没提交、提交时刻对不上（读到之后已被驳回并重新提交，防
 *   ABA）：409 conflict，不带 echo（驳回表单没有可回填的输入），不写库；
 * - Claim 不可达：与 loader 同一个 404。
 * 表单必须带回页面读到的 submittedAt：提交后只能由财务驳回重填
 *（#3122），读到之后被驳回并重新提交的旧页面驳回不了——core 用它防
 * ABA。submittedAt 缺失 / 重复 / 不是合法时刻都是 400 字段错误（隐藏
 * 字段坏了不可能由正常操作触发，写法同 intent / kind 的口径），挡在
 * 命令层之前、不写库；复用 conflict 文案提示刷新页面，#3186 接上驳回
 * 按钮后随表单一起调整。成功后在同一事务里补写一条审计（#3240），被
 * 拒不写。
 */
async function rejectVerdict(
  commands: Commands,
  claimId: string,
  form: FormData,
  // 审计条目与财务门禁用（#3240）：操作人是驳回的 Operator，数据主体是
  // 原 Worker（Claim 的 workerId，不是 Dispute 上的任何经手人）。
  actor: User,
  subjectWorkerId: string,
) {
  // 财务门禁提前到表单校验之前（PERM-015，#3304）：判定与理由同
  // confirmVerdict 的那条注释。
  if (actor.operatorPermission !== "finance") {
    throw data(null, { status: 403 });
  }
  const submittedAt = submittedAtOf(form);
  if (submittedAt === undefined) {
    return data({ error: "conflict" } satisfies VerdictFormResult, {
      status: 400,
    });
  }
  try {
    // 补写审计（#3240）：try/catch 在 runAudited 外面，命令被拒（含
    // 财务门禁 403、四眼 403、submittedAt 对不上 409）时 fn 抛错、一条
    // 审计都不落。
    await getServerAuditLog().runAudited(
      [
        {
          actor: { kind: "user", userId: actor.id },
          action: "warrantyDispute.rejectVerdict",
          subject: { type: "user", id: subjectWorkerId },
          object: { type: "warrantyClaim", id: claimId },
          scopeOrganizationId: null,
          reason: null,
        },
      ],
      () => commands.rejectWarrantyDisputeVerdict(claimId, submittedAt),
    );
  } catch (error) {
    const errorName = error instanceof Error ? error.name : undefined;
    switch (errorName) {
      case "DisputeSelfConfirmationError":
        throw data(null, { status: 403 });
      case "WarrantyDisputeRejectStateError":
        return data({ error: "conflict" } satisfies VerdictFormResult, {
          status: 409,
        });
      case "WarrantyClaimAccessError":
        throw data(null, { status: 404 });
      default:
        throw error;
    }
  }
  // PRG：重定向回本页，loader 重跑后裁决区块回到「待提交」，提交表单
  // 重新出现。
  return redirect(`/operator/disputes/warranty/${claimId}`);
}

/**
 * 驳回表单的 submittedAt（#3122 拆 1/3）：严格相等且恰好一个、是字符串、
 * 能解析成合法时刻；任何不满足都返回 undefined（调用方 400，挡在命令
 * 层之前、不写库）。解析宽松没有关系：它只作为等值条件进存储层的条件
 * 写入，与库里提交时刻相等的值才生效。
 */
function submittedAtOf(form: FormData): Date | undefined {
  const values = form.getAll("submittedAt");
  if (values.length !== 1 || typeof values[0] !== "string") {
    return undefined;
  }
  const parsed = new Date(values[0]);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 / 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "operator.warranty.dispute.metaTitle") },
  ];
}

/** 一行 <dt>/<dd>：标签在左、值在右（写法照 Claim 详情页）。 */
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

/** 用户内容（Claim 说明 / Dispute 说明）：显示原文，保留换行。 */
function UserText({ text }: { text: string }) {
  return <p className="whitespace-pre-line text-sm">{text}</p>;
}

/** 区块小标题（写法照 Claim 详情页的说明标签）。 */
function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="mt-3 text-sm font-medium text-muted-foreground">
      {children}
    </h3>
  );
}

/**
 * 照片网格缩略图（写法同 operator.disputes.$assignmentId.tsx 的
 * PhotoList）：src 已是 /photos/<ref>；alt 用区块标题。每张缩略图是
 * 指向原图的普通 <a>，新标签页打开，不能用 <Link>。没有照片时显示
 * 占位（raiseDispute 允许 0–5 张）。
 */
function PhotoList({ photos, alt }: { photos: PhotoView[]; alt: string }) {
  if (photos.length === 0) {
    return <span className="text-muted-foreground">—</span>;
  }
  return (
    <div className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(8rem,1fr))] gap-2">
      {photos.map((photo) => (
        <a
          key={photo.src}
          href={photo.src}
          target="_blank"
          rel="noopener noreferrer"
        >
          <img
            src={photo.src}
            alt={alt}
            className="aspect-square w-full object-cover rounded-control border border-border"
          />
        </a>
      ))}
    </div>
  );
}

export default function OperatorWarrantyDisputeEvidencePage() {
  const {
    lang,
    claimId,
    description,
    workerName,
    statusLabel,
    statement,
    photos,
    raisedAt,
    verdict,
    submittedAtIso,
    canConfirm,
    canReject,
    selfSubmitted,
    confirmBlockedReason,
  } = useLoaderData<typeof loader>();
  const { error: formError, echo, remainingCents } = formStateOf(
    useActionData<typeof action>(),
  );
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.warranty.dispute.title")}
        // Claim id 给运营对照用（照 Claim 详情页把 id 放在标题旁）。
        description={claimId}
      />
      <Card>
        <CardTitle>{t(lang, "operator.warranty.detail.claim")}</CardTitle>
        {/* 说明是用户内容：显示原文（不翻译），保留换行。 */}
        <SectionLabel>{t(lang, "operator.warranty.dispute.description")}</SectionLabel>
        <UserText text={description} />
        <dl className="mt-4 flex flex-col gap-1 border-t border-border pt-2 text-sm">
          <DetailRow label={t(lang, "operator.warranty.dispute.worker")}>
            {workerName}
          </DetailRow>
          <DetailRow label={t(lang, "operator.warranty.dispute.status")}>
            {/* 队列外的状态没有文案：出兜底文案，不空着。 */}
            <TextLabel
              label={
                statusLabel ?? t(lang, "operator.warranty.dispute.statusFallback")
              }
            />
          </DetailRow>
        </dl>
      </Card>
      <Card>
        <CardTitle>{t(lang, "operator.warranty.dispute.title")}</CardTitle>
        <SectionLabel>{t(lang, "operator.warranty.dispute.statement")}</SectionLabel>
        <UserText text={statement} />
        <SectionLabel>{t(lang, "operator.warranty.dispute.photos")}</SectionLabel>
        <PhotoList
          photos={photos}
          alt={t(lang, "operator.warranty.dispute.photos")}
        />
        <dl className="mt-4 flex flex-col gap-1 border-t border-border pt-2 text-sm">
          <DetailRow label={t(lang, "operator.warranty.dispute.raisedAt")}>
            <span className="whitespace-nowrap tabular-nums">{raisedAt}</span>
          </DetailRow>
        </dl>
      </Card>
      <VerdictSection lang={lang} verdict={verdict} />
      {/* 待裁才出表单（提交后由 loader 的裁决状态收起）；真正的门禁在
          action 与命令层，不靠隐藏表单。 */}
      {verdict.status === "pending" && (
        <VerdictForm
          lang={lang}
          error={formError}
          echo={echo}
          remainingCents={remainingCents}
        />
      )}
      {/* 确认失败的 409 提示（#2138）：待裁时提示在裁决表单里；不开 JS
          时 POST 后 loader 重跑，裁决可能已结案、确认按钮已收起，提示
          不能跟着按钮一起消失。额度不足（#3186）单独一条：写明是超过
          剩余 Guarantee 额度并带金额，裁决确认不了仍待确认，提示照旧
          停在页面。 */}
      {verdict.status !== "pending" &&
        confirmErrorAlert(lang, formError, remainingCents)}
      {(canConfirm || canReject) && (
        <div className="flex flex-wrap gap-3">
          {canConfirm && (
            <ConfirmVerdictForm lang={lang} submittedAtIso={submittedAtIso} />
          )}
          {canReject && (
            <RejectVerdictForm lang={lang} submittedAtIso={submittedAtIso} />
          )}
        </div>
      )}
      {/* 确认不了的原因（#2145）：优先于 selfSubmitted 提示——与 core
          的判定顺序一致（Claim 状态 409 先于四眼 403），两个原因同时
          成立时财务看到的是真正挡住确认的那条。所有 Operator 都能看到
          （#2145 决定 2）。 */}
      {confirmBlockedReason !== null && (
        <p className="text-sm text-muted-foreground">
          {t(lang, CONFIRM_BLOCKED_KEY[confirmBlockedReason])}
        </p>
      )}
      {confirmBlockedReason === null && selfSubmitted && (
        <p className="text-sm text-muted-foreground">
          {t(lang, "operator.warranty.dispute.verdict.confirm.selfSubmitted")}
        </p>
      )}
    </div>
  );
}

/**
 * 确认失败的 409 提示（#2138）：额度不足（#3186）写明超过剩余
 * Guarantee 额度并带金额（{amount} 由 split/join 填——t() 没有插值，
 * 剩余额度形状不对就不带金额），其余 409 用 conflict 的通用文案；其他
 * 错误不出提示（400 字段错误有自己的位置）。
 */
function confirmErrorAlert(
  lang: Lang,
  formError: VerdictFormError | undefined,
  remainingCents: number | undefined,
) {
  if (formError === "overCap") {
    return (
      <Alert tone="destructive" data-testid="warranty-verdict-overcap">
        {t(lang, "operator.warranty.dispute.verdict.confirm.error.overCap")
          .split("{amount}")
          .join(
            remainingCents === undefined
              ? ""
              : formatNzd(remainingCents, lang),
          )}
      </Alert>
    );
  }
  if (formError === "conflict") {
    return (
      <Alert tone="destructive">
        {t(lang, "operator.warranty.dispute.verdict.form.error.conflict")}
      </Alert>
    );
  }
  return null;
}

/**
 * 裁决状态区块（#2106，只读）：状态必出；种类只在已提交后出；金额只有
 * 退款裁决有，驳回不出金额行。data-testid 给测试断言区块唯一。
 */
function VerdictSection({
  lang,
  verdict,
}: {
  lang: Lang;
  verdict: VerdictView;
}) {
  const title = t(lang, "operator.warranty.dispute.verdict.title");
  return (
    <section aria-label={title} data-testid="warranty-verdict">
      <Card>
        <CardTitle>{title}</CardTitle>
        <dl className="mt-2 flex flex-col gap-1 text-sm">
          <DetailRow label={t(lang, "operator.warranty.dispute.verdict.status")}>
            <TextLabel label={t(lang, VERDICT_STATUS_KEY[verdict.status])} />
          </DetailRow>
          {verdict.kind === null ? null : (
            <DetailRow label={t(lang, "operator.warranty.dispute.verdict.kind")}>
              {t(lang, VERDICT_KIND_KEY[verdict.kind])}
            </DetailRow>
          )}
          {verdict.amount === null ? null : (
            <DetailRow label={t(lang, "operator.warranty.dispute.verdict.amount")}>
              <span className="tabular-nums">{verdict.amount}</span>
            </DetailRow>
          )}
        </dl>
      </Card>
    </section>
  );
}

const VERDICT_FORM_KIND_KEY = {
  refund: "operator.warranty.dispute.verdict.form.kind.refund",
  reject: "operator.warranty.dispute.verdict.form.kind.reject",
} as const;

/**
 * 金额字段的错误文案（#3320）：提交超过剩余 Guarantee 额度且 action 带
 * 出剩余额度时，用带具体金额的 amountOverCap 文案（{amount} 由
 * split/join 填，写法同 confirmErrorAlert）；格式 / 0 / 负数或 core 没
 * 带剩余额度时仍用通用 amount 文案。其余错误不出金额字段错误。
 */
function amountErrorText(
  lang: Lang,
  error: VerdictFormError | undefined,
  remainingCents: number | undefined,
): string | undefined {
  if (error !== "amount") return undefined;
  if (remainingCents === undefined) {
    return t(lang, "operator.warranty.dispute.verdict.form.error.amount");
  }
  return t(lang, "operator.warranty.dispute.verdict.form.error.amountOverCap")
    .split("{amount}")
    .join(formatNzd(remainingCents, lang));
}

/**
 * 裁决表单（#2107，#2137 改为不开 JS 可用）：只在待裁时渲染（组件外判
 * verdict.status）。单选「退款 / 驳回」；金额框常驻、不带 required——
 * 不开 JS 时选「驳回」也能提交，驳回的金额在 action 里不读（core 拒带
 * 金额的 reject）。全 uncontrolled：radio 用 defaultChecked、金额用
 * defaultValue 回显 action 带回的 echo，服务端渲染的 HTML 里就带着上次
 * 提交的种类与金额；开 JS 时 400 / 409 后组件不重挂，DOM 保留用户输入，
 * 回显只在整页响应（无 JS 或水合）时起作用。字段错误显示在对应字段
 * 下，409 冲突提示在表单顶部。真正的门禁是 action 与命令层，不靠隐藏
 * 表单。
 */
function VerdictForm({
  lang,
  error,
  echo,
  remainingCents,
}: {
  lang: Lang;
  error: VerdictFormError | undefined;
  echo: VerdictFormEcho;
  remainingCents: number | undefined;
}) {
  const navigation = useNavigation();
  const submitting = navigation.state !== "idle";
  const title = t(lang, "operator.warranty.dispute.verdict.form.title");
  return (
    <section aria-label={title} data-testid="warranty-verdict-form">
      <Card>
        <CardTitle>{title}</CardTitle>
        <Form method="post" className="mt-3 flex flex-col gap-3">
          <input type="hidden" name="intent" value="submitVerdict" />
          {error === "conflict" && (
            <Alert tone="destructive">
              {t(lang, "operator.warranty.dispute.verdict.form.error.conflict")}
            </Alert>
          )}
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1.5 text-sm font-medium">
              {t(lang, "operator.warranty.dispute.verdict.form.kindLabel")}
            </legend>
            {(["refund", "reject"] as const).map((value) => (
              <label
                key={value}
                className="flex min-h-11 items-center gap-2 rounded-control border border-input bg-card px-3 text-sm text-foreground"
              >
                <input
                  type="radio"
                  name="kind"
                  value={value}
                  defaultChecked={echo.kind === value}
                  required
                  disabled={submitting}
                  className="size-4 accent-primary"
                />
                <span>{t(lang, VERDICT_FORM_KIND_KEY[value])}</span>
              </label>
            ))}
          </fieldset>
          {error === "kind" && (
            <p className="text-sm text-destructive">
              {t(lang, "operator.warranty.dispute.verdict.form.error.kind")}
            </p>
          )}
          <Field
            label={t(lang, "operator.warranty.dispute.verdict.form.amount")}
            help={t(
              lang,
              "operator.warranty.dispute.verdict.form.amountHelp",
            )}
            error={amountErrorText(lang, error, remainingCents)}
            disabled={submitting}
          >
            {(control) => (
              <Input
                {...control}
                name="amount"
                inputMode="decimal"
                autoComplete="off"
                // 与 core 的 parseGuaranteeAmount 输入长度上限同数量级，
                // 只是输入提示，真正的上限在 core。不带 required：不开
                // JS 时选「驳回」也能提交（驳回不带金额是合法裁决）。
                maxLength={32}
                defaultValue={echo.amount}
              />
            )}
          </Field>
          <div>
            <Button
              type="submit"
              loading={submitting}
              loadingLabel={t(
                lang,
                "operator.warranty.dispute.verdict.form.saving",
              )}
            >
              {t(lang, "operator.warranty.dispute.verdict.form.submit")}
            </Button>
          </div>
        </Form>
      </Card>
    </section>
  );
}

/**
 * 财务确认裁决（#2138）：纯 <Form>，带隐藏的 intent 与页面读到的
 * submittedAt（#3185 2/2，防 ABA），点一下直接提交，不开 JS 也能确认
 *（与 #2137 的裁决表单同一口径；要加二次确认弹窗时包一层即可）。只在
 * loader 下发 canConfirm 时渲染；真正的门禁是命令层的财务检查与 core
 * 的四眼原则和提交时刻比对，不靠隐藏按钮。
 */
function ConfirmVerdictForm({
  lang,
  submittedAtIso,
}: {
  lang: Lang;
  submittedAtIso: string | null;
}) {
  const navigation = useNavigation();
  // loading 只跟本表单的提交走（#2145）：页面其他表单（裁决表单）提交
  // 或普通导航转页时，确认按钮不能跟着转圈。
  const submitting = navigation.formData?.get("intent") === "confirmVerdict";
  return (
    <Form method="post" data-testid="warranty-verdict-confirm">
      <input type="hidden" name="intent" value="confirmVerdict" />
      {submittedAtIso !== null && (
        <input type="hidden" name="submittedAt" value={submittedAtIso} />
      )}
      <Button
        type="submit"
        loading={submitting}
        loadingLabel={t(lang, "operator.warranty.dispute.verdict.confirm.saving")}
      >
        {t(lang, "operator.warranty.dispute.verdict.confirm.button")}
      </Button>
    </Form>
  );
}

/**
 * 驳回表单（#3186，纯 POST、不开 JS 可用，写法照 ConfirmVerdictForm）：
 * 只在 loader 下发 canReject（财务、非提交人、裁决待确认）时渲染；真正
 * 的门禁是命令层的财务检查与 core 的四眼原则和提交时刻比对，不靠隐藏
 * 按钮。submittedAt 只能用 loader 下发的值（#3185 2/2，防 ABA）。
 */
function RejectVerdictForm({
  lang,
  submittedAtIso,
}: {
  lang: Lang;
  submittedAtIso: string | null;
}) {
  const navigation = useNavigation();
  // loading 只跟本表单的提交走：页面其他表单提交或普通导航转页时，
  // 驳回按钮不能跟着转圈。
  const submitting = navigation.formData?.get("intent") === "rejectVerdict";
  return (
    <Form method="post" data-testid="warranty-verdict-reject">
      <input type="hidden" name="intent" value="rejectVerdict" />
      {submittedAtIso !== null && (
        <input type="hidden" name="submittedAt" value={submittedAtIso} />
      )}
      <Button
        type="submit"
        loading={submitting}
        loadingLabel={t(lang, "operator.warranty.dispute.verdict.reject.saving")}
      >
        {t(lang, "operator.warranty.dispute.verdict.reject.button")}
      </Button>
    </Form>
  );
}
