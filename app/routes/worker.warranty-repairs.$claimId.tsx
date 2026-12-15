// /worker/warranty-repairs/:claimId（#1593，质保 5a/6）：被另派的 Worker 打开
// 返修单并提交。财务 Operator 把返修申请另派给一名 Worker（#1546）后，这名
// Worker 在这里看到 Job 标题、所在城区、返修费、返修说明（按 Worker 的语言
// 翻译）；返修单还是 assigned 时可以提交（submitAssignedWarrantyRepair：
// 返修单变 submitted，等 Requester 确认；返修费在确认后才入账，提交不记账）。
// 门禁：只有返修单上的 Worker 能看、能提交——别的 Worker（含原 Worker）和
// Claim 不存在都是 404（不泄漏 Claim 是否存在）；Requester / Operator 403。
// 隐私（ADR 0009 / #40）：Worker 在 Acceptance 之前只该看到城区——loader 只
// 下发 Job 标题和 addressSuburb，不下发 street / postcode；Job 查询放在归属
// 校验之后，走仓库（commands.getJob 对本人无关的 Job 返回 undefined）。
// 提交表单带回页面看到的那张返修单 id，与当前最新一张不一致就 409：Worker
// 是按页面上的返修费提交的，不能替他提交没见过的返修单（取消后另派给同一
// 个人时会换一张，#1546 / #1586）。先例：抢单表单的 expectedPrice、财务取消
// 表单的 repairId。
// 列表入口（/worker/assignments 的返修分组）由 #1594 接上。
import {
  data,
  Form,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { ShouldRevalidateFunctionArgs } from "react-router";
import type { Route } from "./+types/worker.warranty-repairs.$claimId";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { isPlausibleId } from "../core/ids";
import {
  getServerMarketplace,
  getServerWarrantyClaimStore,
  getServerWarrantyClaims,
} from "../core/marketplace.server";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import { singleString } from "../operator/category-form";
import { getServerContentTranslator } from "../translate/translator.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { PageHeader } from "../ui/page-header";
import { TextLabel } from "../ui/text-label";
import { TranslatedText } from "../ui/translated-text";

const SUBMIT_INTENT = "submitAssignedWarrantyRepair";

/**
 * action 失败时下发给页面的错误键：conflict 是页面过期或返修单已不在
 * assigned（已提交 / 取消 / 超时）；invalid_intent 是拼不出合法表单的请求。
 * 成功是 302 回本页。
 */
type FormError = "conflict" | "invalid_intent";
type FormResult = { error: FormError };

function notFound(): never {
  throw data(null, { status: 404 });
}

export async function loader({ request, params }: Route.LoaderArgs) {
  const user = await requireRole(request, "worker");
  // isPlausibleId 挡控制字符、斜杠、非 ASCII 近形字符、空串、超长串。
  if (!isPlausibleId(params.claimId)) {
    notFound();
  }
  const claimId = params.claimId;
  const store = getServerWarrantyClaimStore();
  const [claim, repair] = await Promise.all([
    store.get(claimId),
    // 只取最新一张：取消后另派了新的一张时，旧页面上的 Worker 不该再看到旧的。
    store.getRepairByClaim(claimId),
  ]);
  // Claim 不存在、没有返修单、返修单不是派给本人的：同一个 404。
  if (claim === undefined || repair === undefined || repair.workerId !== user.id) {
    notFound();
  }
  // 归属校验之后才读 Job；Job 没了也按 404。
  const job = await getServerRepository().getJob(claim.jobId);
  if (job === undefined) {
    notFound();
  }
  const lang = await getLang(request, { user });
  const translated = await getServerContentTranslator()(
    claim.description,
    lang,
  );
  return {
    lang,
    claimId,
    repairId: repair.id,
    // 只给标题和城区：street / postcode 是受限字段，不下发。
    title: job.title,
    suburb: job.addressSuburb,
    fee: formatNzd(repair.fee, lang),
    status: repair.status,
    statusLabel: t(lang, `worker.warrantyRepair.status.${repair.status}`),
    canSubmit: repair.status === "assigned",
    description: claim.description.text,
    translated,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [
    { title: t(loaderData?.lang ?? "en", "worker.warrantyRepair.metaTitle") },
  ];
}

export async function action({ request, params }: Route.ActionArgs) {
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "worker");
  if (!isPlausibleId(params.claimId)) {
    notFound();
  }
  const claimId = params.claimId;
  const form = await readFormData(request);
  if (singleString(form, "intent") !== SUBMIT_INTENT) {
    return data({ error: "invalid_intent" } satisfies FormResult, {
      status: 400,
    });
  }
  // 先判归属再比 id：不是本人的返修单一律 404，不让人拿 409 探出 Claim 存在。
  const repair = await getServerWarrantyClaimStore().getRepairByClaim(claimId);
  if (repair === undefined || repair.workerId !== user.id) {
    notFound();
  }
  // 页面过期保护：表单带回打开页面时看到的那张返修单 id，与当前最新的一张
  // 不一致（取消后又另派了新的一张、字段缺失或不是字符串）就是按过期页面
  // 提交的，不提交 Worker 没见过的返修单。
  const shownRepairId = singleString(form, "repairId");
  if (shownRepairId === null || repair.id !== shownRepairId) {
    return data({ error: "conflict" } satisfies FormResult, {
      status: 409,
    });
  }
  try {
    await commandsFor(
      user,
      getServerMarketplace(),
      undefined,
      getServerWarrantyClaims(),
    ).submitAssignedWarrantyRepair(claimId);
  } catch (error) {
    const name = error instanceof Error ? error.name : undefined;
    if (name === "WarrantyClaimAccessError") {
      notFound();
    }
    // 返修单已不在 assigned（并发提交、刚被取消或超时）：按名字判断，不回显
    // Core 的英文 message。
    if (name === "WarrantyClaimStateError") {
      return data({ error: "conflict" } satisfies FormResult, {
        status: 409,
      });
    }
    throw error;
  }
  return redirect(`/worker/warranty-repairs/${encodeURIComponent(claimId)}`);
}

/** 409 后重新读 loader：返修单状态已经变了，页面要显示当前状态。 */
export function shouldRevalidate({
  actionStatus,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (actionStatus === 409) {
    return true;
  }
  return defaultShouldRevalidate;
}

function formErrorOf(raw: unknown): FormError | undefined {
  const error = (raw as { error?: unknown } | undefined)?.error;
  return error === "conflict" || error === "invalid_intent" ? error : undefined;
}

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

export default function WorkerWarrantyRepairPage() {
  const {
    lang,
    repairId,
    title,
    suburb,
    fee,
    status,
    statusLabel,
    canSubmit,
    description,
    translated,
  } = useLoaderData<typeof loader>();
  const error = formErrorOf(useActionData<typeof action>());
  const submitting = useNavigation().state !== "idle";

  return (
    <div className="flex min-h-full flex-col gap-4">
      <PageHeader title={t(lang, "worker.warrantyRepair.title")} />
      {/* 错误提示放页面层：409 后 loader 重读，提交按钮可能已经消失。 */}
      {error ? (
        <Alert tone="destructive">
          {t(
            lang,
            error === "conflict"
              ? "worker.warrantyRepair.error.conflict"
              : "worker.warrantyRepair.error.invalid_intent",
          )}
        </Alert>
      ) : null}
      {status === "submitted" ? (
        <Alert tone="info">{t(lang, "worker.warrantyRepair.submittedHint")}</Alert>
      ) : null}
      <Card>
        <dl className="flex flex-col gap-3">
          <DetailRow label={t(lang, "worker.warrantyRepair.job")}>
            {title}
          </DetailRow>
          <DetailRow label={t(lang, "worker.warrantyRepair.suburb")}>
            {suburb}
          </DetailRow>
          <DetailRow label={t(lang, "worker.warrantyRepair.fee")}>
            <span className="font-semibold tabular-nums">{fee}</span>
          </DetailRow>
          <DetailRow label={t(lang, "worker.warrantyRepair.status")}>
            <TextLabel label={statusLabel} />
          </DetailRow>
        </dl>
        {canSubmit ? (
          <p className="mt-3 text-sm text-muted-foreground">
            {t(lang, "worker.warrantyRepair.feeHelp")}
          </p>
        ) : null}
      </Card>
      <Card>
        <CardTitle>{t(lang, "worker.warrantyRepair.description")}</CardTitle>
        <div className="mt-2">
          <TranslatedText
            lang={lang}
            original={description}
            translated={translated}
          />
        </div>
      </Card>
      {/* 主操作放底部固定操作栏（MASTER.md 第 6 节）：整宽、48px。 */}
      {canSubmit ? (
        <div className="sticky bottom-0 -mx-4 -mb-4 mt-auto border-t border-border bg-background px-4 py-3">
          <Form method="post">
            <input type="hidden" name="intent" value={SUBMIT_INTENT} />
            <input type="hidden" name="repairId" value={repairId} />
            <Button
              type="submit"
              size="lg"
              className="w-full"
              loading={submitting}
              loadingLabel={t(lang, "worker.warrantyRepair.submitting")}
            >
              {t(lang, "worker.warrantyRepair.submit")}
            </Button>
          </Form>
        </div>
      ) : null}
    </div>
  );
}
