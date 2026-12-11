// Requester 的工单详情页（#143，design-system/labors/pages/requester.md
// 「工单详情 / 验收」）：工单标题、描述、状态徽章、新西兰本地时间的时间
// 窗口、PriceBreakdown（Job 价格与 Service Fee 分两行、合计单独一行，
// ADR 0004）。Service Fee 不按当前费率重算，取账本里这单实际收的金额
//（经 requesterJobRows 汇总）。#239 加验收：待验收（evidenceSubmitted）
// 时显示开工前 / 完工后照片对比（#407：Check-in 照片两列合并，照片区
// sm 以上左右两栏并排、窄屏上下排；PhotoWatermark 叠加水印，照片没有
// 定位时按 #49 决定 4 对 Requester 显示「未提供定位」）、完工说明与「确认
// 验收」按钮；确认走二次确认弹窗，写明将向 Worker 支付的金额（ADR 0004：
// Job 价格 + 已批准 Variation，不扣 Retention）。发布页付款成功后跳到这里。
import { useState } from "react";
import {
  data,
  redirect,
  useActionData,
  useLoaderData,
  useSubmit,
  type ShouldRevalidateFunctionArgs,
} from "react-router";
import type { Route } from "./+types/requester.jobs.$jobId";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import type { GeoFix } from "../core/ports";
import { beforePhotoRefsOf } from "../core/before-photos";
import { getServerMarketplace } from "../core/marketplace.server";
import { workerPayableOnAcceptance } from "../core/payable";
import { getServerRepository } from "../db/repository.server";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import { formatTimeWindow } from "../i18n/datetime";
import { formatNzd } from "../i18n/money";
import { getLang } from "../i18n/lang.server";
import { requesterJobRows } from "../requester/job-rows";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { ConfirmDialog } from "../ui/dialog";
import { PageHeader } from "../ui/page-header";
import { PhotoWatermark } from "../ui/photo-watermark";
import { PriceBreakdown } from "../ui/price-breakdown";
import { StatusBadge } from "../ui/status-badge";

/** GeoFix 下发前的串行化：capturedAt 转 ISO 字符串，组件里 new Date 还原
 *（loader 数据要过 JSON 序列化；写法同 worker.assignments.$assignmentId.tsx）。 */
type SerializedGeoFix = {
  lat: number;
  lng: number;
  accuracyM: number;
  capturedAt: string;
};

function geoFixData(location: GeoFix | undefined): SerializedGeoFix | undefined {
  return location === undefined
    ? undefined
    : {
        lat: location.lat,
        lng: location.lng,
        accuracyM: location.accuracyM,
        capturedAt: location.capturedAt.toISOString(),
      };
}

/** 组件侧还原 GeoFix（PhotoWatermark 要 Date 形式的 capturedAt）。 */
function toGeoFix(
  serialized: SerializedGeoFix | undefined,
): GeoFix | undefined {
  if (serialized === undefined) {
    return undefined;
  }
  return { ...serialized, capturedAt: new Date(serialized.capturedAt) };
}

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "requester");
  const lang = await getLang(request);
  const repo = getServerRepository();
  const [job, assignments, ledger] = await Promise.all([
    repo.getJob(params.jobId),
    repo.listAssignments(),
    repo.listLedgerEntries(),
  ]);
  // requesterJobRows 只保留 requesterId 相符的 Job：jobId 不存在与不是本人
  // 的单在这里都得不到行，走同一个 404（不区分两者，响应不带该单内容）。
  const row = job
    ? requesterJobRows(user.id, [job], assignments, ledger)[0]
    : undefined;
  if (row === undefined || job === undefined) {
    throw data(null, { status: 404 });
  }
  // 验收数据（#239）在 404 门之后取：照片 / 定位 / 完工说明只给本单
  // Requester。其余状态为 null，页面不渲染验收区、不显示确认按钮。
  // assignmentId 不下发：accept 由 action 在服务端按 jobId 找。
  const assignment = assignments.find((a) => a.jobId === job.id);
  const acceptance =
    assignment?.status === "evidenceSubmitted" &&
    assignment.evidence !== undefined
      ? {
          beforePhotoSrcs: beforePhotoRefsOf(assignment).map(
            (ref) => `/photos/${ref}`,
          ),
          checkInLocation: geoFixData(assignment.checkInLocation),
          evidencePhotoSrcs: assignment.evidence.photoRefs.map(
            (ref) => `/photos/${ref}`,
          ),
          // 说明按原文显示（用户内容保存原文与原文语言，#5）。
          noteText: assignment.evidence.note.text,
          evidenceLocation: geoFixData(assignment.evidence.location),
          // ADR 0004：Worker 应得 = Job 价格 + 已批准 Variation，不扣
          // Retention，也不和 Service Fee 合并展示。
          payableCents: workerPayableOnAcceptance(
            job.price,
            assignment.variations,
          ),
        }
      : null;
  // loader 数据要过 JSON 序列化：时间窗口在服务端格式化成展示串再下发。
  return {
    lang,
    title: row.title,
    description: job.description,
    status: row.status,
    timeWindowText: formatTimeWindow(row.timeWindow, lang),
    jobPriceCents: row.jobPriceCents,
    serviceFeeCents: row.serviceFeeCents,
    acceptance,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 时框架不走本模块的 meta（root ErrorBoundary 渲染），但 loaderData
  // 仍是 undefined：照列表页直接写 loaderData.lang 会崩，回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "requester.jobDetail.metaTitle") },
  ];
}

export async function action({ request, params }: Route.ActionArgs) {
  // 跨站 POST 不能动状态、不能记账：先挡来源再读会话。403 要 throw 交给
  // root ErrorBoundary：return 裸 Response 会变成 actionData（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "requester");
  const repo = getServerRepository();
  const [job, assignments, ledger] = await Promise.all([
    repo.getJob(params.jobId),
    repo.listAssignments(),
    repo.listLedgerEntries(),
  ]);
  // 与 loader 同一个 404 门：别人的单与不存在的 id 同响应（不带该单内容）。
  if (job === undefined) {
    throw data(null, { status: 404 });
  }
  if (requesterJobRows(user.id, [job], assignments, ledger)[0] === undefined) {
    throw data(null, { status: 404 });
  }
  // assignmentId 不从表单里取：服务端按 jobId 找本单 Assignment
  //（assignments.job_id 唯一，最多一条）。没有 Assignment 的单不可能处于
  // 待验收，按冲突处理而不是 404（能走到这里的通常是状态已被别处推进）。
  const assignment = assignments.find((a) => a.jobId === job.id);
  if (assignment === undefined) {
    return data({ conflict: true }, { status: 409 });
  }
  try {
    // 归属由 Core 比对 requesterId；accept 只记一笔 SECURED→PAYABLE 账，
    // 不调支付网关（ADR 0004）。
    await commandsFor(user, getServerMarketplace()).accept(assignment.id);
    return redirect(`/requester/jobs/${params.jobId}`);
  } catch (error) {
    // Core 拒绝抛的都是普通 Error（app/core/marketplace.ts），没有错误类
    // 可以区分：重读 Assignment，状态确实不是待验收 → 409 + 字典文案
    //（组件渲染，不回显 Core 的英文 message）；仍允许 → 原样抛出。
    const latest = await repo.getAssignment(assignment.id);
    if (latest !== undefined && latest.status !== "evidenceSubmitted") {
      return data({ conflict: true }, { status: 409 });
    }
    throw error;
  }
}

// action 返回 409 时 React Router 默认不重跑 loader：状态已被别处推进
//（比如两个标签页同时打开）页面还停在旧状态。409 时强制重读（写法同
// worker.assignments.$assignmentId.tsx）。
export function shouldRevalidate({
  actionStatus,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (actionStatus === 409) {
    return true;
  }
  return defaultShouldRevalidate;
}

export default function RequesterJobDetailPage() {
  const {
    lang,
    title,
    description,
    status,
    timeWindowText,
    jobPriceCents,
    serviceFeeCents,
    acceptance,
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const submit = useSubmit();
  const [confirmOpen, setConfirmOpen] = useState(false);

  // Job 价格 / Service Fee 用术语键、合计用价格键（同 dev.ui 的用法）。
  const priceLabels = {
    jobPrice: t(lang, "common.term.jobPrice"),
    serviceFee: t(lang, "common.term.serviceFee"),
    total: t(lang, "common.price.total"),
  };

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-3">
            {title}
            <StatusBadge
              status={status}
              label={t(lang, `common.status.${status}`)}
            />
          </span>
        }
        actions={
          <Button as="link" variant="secondary" to="/requester/jobs">
            {t(lang, "requester.jobDetail.backToList")}
          </Button>
        }
      />
      <Card>
        <h2 className="text-base font-semibold">
          {t(lang, "requester.jobDetail.descriptionTitle")}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t(lang, "common.term.timeWindow")}
          <span className="ml-2 text-foreground tabular-nums">
            {timeWindowText}
          </span>
        </p>
        {/* 描述按原文显示（用户内容保存原文与原文语言，#5 的 TranslatedText 后补）。 */}
        <p className="mt-3 whitespace-pre-line text-sm">{description.text}</p>
      </Card>
      <Card>
        <PriceBreakdown
          audience="requester"
          jobPriceCents={jobPriceCents}
          serviceFeeCents={serviceFeeCents}
          labels={priceLabels}
          lang={lang}
        />
      </Card>
      {/* 409 的冲突文案放在验收区外：409 时会强制重读 loader，状态已被别处
          推进，验收区随之消失，文案放在里面就看不到了（PR #370 review）。 */}
      {actionData !== undefined && "conflict" in actionData && (
        <p role="alert" className="text-sm text-destructive">
          {t(lang, "requester.jobDetail.acceptance.conflict")}
        </p>
      )}
      {/* 验收区（#239）只在待验收时渲染；已验收后（含 accept 成功重定向
          回来）整块消失，状态徽章换成「已验收」。 */}
      {acceptance !== null && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.acceptance.title")}
          </h2>
          <div className="mt-3 flex flex-col gap-5">
            {/* 照片两栏并排（#407）：sm 以上左 Before、右 After，窄屏上下排；
                栏内单列（after 原来的 sm:grid-cols-2 会叠出两层两列）。
                没有 Check-in 照片时不渲染左栏（进入待验收前都已签到）。 */}
            <div className="grid gap-4 sm:grid-cols-2">
              {acceptance.beforePhotoSrcs.length > 0 && (
                <section>
                  <h3 className="text-sm font-medium">
                    {t(lang, "requester.jobDetail.acceptance.before")}
                  </h3>
                  <div className="mt-2 flex flex-col gap-2">
                    {acceptance.beforePhotoSrcs.map((src) => (
                      <PhotoWatermark
                        key={src}
                        src={src}
                        alt={t(lang, "requester.jobDetail.acceptance.before")}
                        location={toGeoFix(acceptance.checkInLocation)}
                        lang={lang}
                        // 没有定位时对 Requester 显示「未提供定位」（#49 决定 4）。
                        showNoLocation={true}
                      />
                    ))}
                  </div>
                </section>
              )}
              <section>
                <h3 className="text-sm font-medium">
                  {t(lang, "requester.jobDetail.acceptance.after")}
                </h3>
                <div className="mt-2 flex flex-col gap-2">
                  {acceptance.evidencePhotoSrcs.map((src) => (
                    <PhotoWatermark
                      key={src}
                      src={src}
                      alt={t(lang, "requester.jobDetail.acceptance.after")}
                      location={toGeoFix(acceptance.evidenceLocation)}
                      lang={lang}
                      showNoLocation={true}
                    />
                  ))}
                </div>
              </section>
            </div>
            <section>
              <h3 className="text-sm font-medium">
                {t(lang, "requester.jobDetail.acceptance.note")}
              </h3>
              {/* 说明按原文显示（用户内容保存原文与原文语言，#5）。 */}
              <p className="mt-1 whitespace-pre-line text-sm">
                {acceptance.noteText}
              </p>
            </section>
            {/* primary 不用 accent：accent 只给 Worker 抢单（MASTER.md 第 4 节）。 */}
            <div>
              <Button
                variant="primary"
                onClick={() => setConfirmOpen(true)}
              >
                {t(lang, "requester.jobDetail.acceptance.submit")}
              </Button>
            </div>
          </div>
          {/* 涉及资金的确认（MASTER.md 第 7 节）：正文写明金额；onConfirm 只是
              回调，POST 用 useSubmit 提交到本路由。 */}
          <ConfirmDialog
            open={confirmOpen}
            onOpenChange={setConfirmOpen}
            title={t(lang, "requester.jobDetail.acceptance.confirmTitle")}
            confirmLabel={t(lang, "requester.jobDetail.acceptance.confirm")}
            cancelLabel={t(lang, "common.ui.cancel")}
            onConfirm={() =>
              // action 要显式给 "."（提交到本路由）：target 传 null 时
              // getFormSubmissionInfo 解析不出 action，导航目标是 null、
              // POST 根本不发（e2e 实测）。
              submit(null, { method: "post", action: "." })
            }
          >
            <p>
              {t(lang, "requester.jobDetail.acceptance.payPrefix")}
              <span className="font-semibold text-foreground">
                {formatNzd(acceptance.payableCents, lang)}
              </span>
            </p>
          </ConfirmDialog>
        </Card>
      )}
    </div>
  );
}
