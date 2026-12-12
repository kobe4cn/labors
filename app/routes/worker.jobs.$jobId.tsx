// Worker 的工单详情（#235，design-system/labors/pages/worker.md「工单
// 详情」）：到手金额 + 状态徽章、标题、时间窗口、地点（Grab 前按查看者
// 裁剪，只有区 / 城市，#164）、描述；底部固定操作栏里唯一的 accent 按钮
// 「抢单」（MASTER.md：accent 只给抢单，整宽 48px）。被抢走后（别人先抢
// 或并发后到）按钮原位变禁用的「已被抢走」——action 的 409 + loader 重
// 读后的 taken 都渲染同一个禁用态；但本单 Worker（抢到这张单的就是当前
// 查看者，#578）看到的不是「已被抢走」，而是去自己的 Assignment 详情的
// 入口。Grab 被平台限制拦下（#483：Time
// Window 重叠 / Tier 并发上限）时 Job 仍 open：按钮保持可用，上方用
// Alert 显示拦截原因，action 以 409 + grabRejected 原因码返回。
import {
  Form,
  data,
  redirect,
  type ShouldRevalidateFunctionArgs,
  useActionData,
  useLoaderData,
} from "react-router";
import type { Route } from "./+types/worker.jobs.$jobId";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { rejectCrossSitePost } from "../http.server";
import {
  isGrabRejectedError,
  type GrabRejectedCode,
} from "../core/marketplace";
import {
  getServerDisputes,
  getServerMarketplace,
} from "../core/marketplace.server";
import { t, type Lang, type MessageKey } from "../i18n";
import { formatTimeWindow } from "../i18n/datetime";
import { formatRating } from "../i18n/rating-format";
import { getLang } from "../i18n/lang.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Money } from "../ui/money";
import { StatusBadge } from "../ui/status-badge";

/** 拦截原因码 → 界面文案键（#483）：文案不带具体上限数值（t 不支持
 *  插值，错误也不携带 limit）。 */
const GRAB_REJECTED_MESSAGE_KEYS: Record<GrabRejectedCode, MessageKey> = {
  timeWindowOverlap: "worker.jobDetail.grabRejected.timeWindowOverlap",
  concurrencyLimit: "worker.jobDetail.grabRejected.concurrencyLimit",
  credentialMissing: "worker.jobDetail.grabRejected.credentialMissing",
};

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const marketplace = getServerMarketplace();
  // disputes 接进 commandsFor（#426）：Dispute 结案后地址只剩 Suburb 和
  // 城市。getJobRequesterRating（#593）也走同一份 commands：可见性判定
  // 与 getJob 共用，不在路由里直接调 ratingSummaryFor。
  const commands = commandsFor(
    user,
    marketplace,
    undefined,
    undefined,
    getServerDisputes(),
  );
  const job = await commands.getJob(params.jobId);
  if (job === undefined) {
    throw data(null, { status: 404 });
  }
  // Requester 的评分聚合（#593）：无评分时 { average: null, count: 0 }；
  // undefined 与 Job 不可见同义，沿用上面的 404，不另造分支。
  const requesterRating = await commands.getJobRequesterRating(params.jobId);
  if (requesterRating === undefined) {
    throw data(null, { status: 404 });
  }
  // 本单 Worker 的入口（#578）：抢到这张单的就是当前 Worker 时，下发本单
  // Assignment 的 id，页面显示去「我的工单」的入口而不是「已被抢走」。只
  // 下发 id 这个字符串，不展开 Assignment、不调 getJobContact（详情页自己
  // 有归属检查，本页不下发地址和电话）。每次请求都查，不做进程内缓存
  //（多实例约束）；assignment 是 withdrawn / accepted 时仍属这个 Worker，
  // 照样给入口，由详情页自己处理。
  const assignment = await marketplace.getAssignmentForJob(job.id);
  const myAssignmentId =
    assignment !== undefined && assignment.workerId === user.id
      ? assignment.id
      : null;
  // 字段逐个列（conventions：不整体下发 Job）；时间窗口在服务端格式化。
  // 质保天数来自发布时的 Category 快照（#329）：没有快照的旧 Job 下发
  // null（页面显示「无质保」），N = 0 原样下发、同样显示「无质保」。
  return {
    lang,
    title: job.title,
    description: job.description,
    priceCents: job.price,
    timeWindowText: formatTimeWindow(job.timeWindow, lang),
    status: job.status,
    taken: job.status !== "open",
    myAssignmentId,
    addressSuburb: job.addressSuburb ?? null,
    addressCity: job.addressCity ?? null,
    warrantyDays: job.category?.warrantyDays ?? null,
    // 逐字段写（conventions）：只下发聚合，不带评分人 id 或单条评分。
    requesterRating: {
      average: requesterRating.average,
      count: requesterRating.count,
    },
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 时框架不走本模块的 meta（root ErrorBoundary 渲染），loaderData 是
  // undefined：回退默认语言 en（写法同 requester.jobs.$jobId.tsx）。
  return [
    { title: t(loaderData?.lang ?? "en", "worker.jobDetail.metaTitle") },
  ];
}

export async function action({ request, params }: Route.ActionArgs) {
  // 跨站 POST 不能抢单：先挡来源再动库。403 要 throw 交给 root
  // ErrorBoundary：return 裸 Response 会变成 actionData（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "worker");
  const marketplace = getServerMarketplace();
  // 404 检查同样走 getJob：disputes 接法与 loader 一致（#426）。
  const commands = commandsFor(
    user,
    marketplace,
    undefined,
    undefined,
    getServerDisputes(),
  );
  if ((await commands.getJob(params.jobId)) === undefined) {
    throw data(null, { status: 404 });
  }
  try {
    const assignment = await commands.grab(params.jobId);
    return redirect(`/worker/assignments/${assignment.id}`);
  } catch (error) {
    // Grab 限制的拒绝（#483）必须最先判断：抛 GrabRejectedError 时 Job
    // 仍是 open，落进下面的重读分支会把错误原样抛出变成 500。只回原因码
    //（不带 Job / Assignment 信息），页面按语言显示文案。
    if (isGrabRejectedError(error)) {
      return data({ grabRejected: error.code }, { status: 409 });
    }
    // Core 对「已被人抢走」抛普通 Error（app/core/marketplace.ts 的 grab），
    // 没有错误类可以判断：catch 后重读 Job，status 已不是 open 就按已被
    // 抢走返回 409 + taken；其余错误原样抛出。不按消息字符串匹配。
    const latest = await commands.getJob(params.jobId);
    if (latest !== undefined && latest.status !== "open") {
      return data({ taken: true }, { status: 409 });
    }
    throw error;
  }
}

// action 返回 4xx 时 React Router 默认不重跑 loader：抢单输给别人（409
// taken）后页面还停在打开时的 open 状态，按钮仍可点、没有任何提示
//（PR #292 评审阻断项）。409 时强制重读 loader，状态徽章与按钮都换成
// 最新的 Job；Grab 被拦（409 grabRejected）也走这里，重读后 Job 仍
// open、按钮保持可用。
export function shouldRevalidate({
  actionStatus,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (actionStatus === 409) {
    return true;
  }
  return defaultShouldRevalidate;
}

export default function WorkerJobDetailPage() {
  const {
    lang,
    title,
    description,
    priceCents,
    timeWindowText,
    status,
    taken: loaderTaken,
    myAssignmentId,
    addressSuburb,
    addressCity,
    warrantyDays,
    requesterRating,
  } = useLoaderData<typeof loader>();
  // action 的 409 有两种形态，分开读（联合类型用 in 收窄）：taken＝已被
  // 抢走，按钮变禁用；grabRejected（#483）＝Grab 被平台限制拦下，按钮
  // 保持可用、上方显示原因提示。
  const actionData = useActionData<typeof action>();
  const taken = loaderTaken || (actionData !== undefined && "taken" in actionData);
  const grabRejected =
    actionData !== undefined && "grabRejected" in actionData
      ? actionData.grabRejected
      : undefined;

  const location = [addressSuburb, addressCity]
    .filter((part) => part !== null && part !== "")
    .join(", ");

  return (
    // min-h-full：内容不足一屏时也撑满外壳的滚动容器，mt-auto 才能把
    // 底部操作栏推到贴底（MASTER.md 第 5 节「底部固定操作栏」）。
    <div className="flex min-h-full flex-col gap-4">
      {/* 顶部：到手金额 + 状态（Job 价格即 Worker 到手金额，ADR 0004）。 */}
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm text-muted-foreground">
            {t(lang, "worker.jobDetail.youReceive")}
          </p>
          <p className="text-3xl font-bold tabular-nums">
            <Money cents={priceCents} lang={lang} />
          </p>
        </div>
        <StatusBadge
          status={status}
          label={t(lang, `common.status.${status}`)}
        />
      </div>
      <h2 className="text-lg font-semibold">{title}</h2>
      <Card>
        <p className="text-sm text-muted-foreground">
          {t(lang, "common.term.timeWindow")}
          <span className="ml-2 text-foreground tabular-nums">
            {timeWindowText}
          </span>
        </p>
        {location && (
          <p className="mt-1 text-sm text-muted-foreground">
            <span className="text-foreground">{location}</span>
          </p>
        )}
        {/* 质保期（#329）：抢单前就能看到该 Category 的质保天数；
            N = 0 / 没有快照都按「无质保」整句显示（不拆标签 + 数值）。 */}
        <p className="mt-1 text-sm text-muted-foreground">
          {warrantyDays ? (
            <>
              {t(lang, "worker.jobDetail.warranty")}
              <span className="ml-2 text-foreground tabular-nums">
                {warrantyDays} {t(lang, "worker.jobDetail.warrantyDaysUnit")}
              </span>
            </>
          ) : (
            t(lang, "worker.jobDetail.noWarranty")
          )}
        </p>
      </Card>
      <section>
        <h3 className="text-base font-semibold">
          {t(lang, "worker.jobDetail.descriptionTitle")}
        </h3>
        {/* 描述按原文显示（用户内容保存原文与原文语言，#5 的 TranslatedText 后补）。 */}
        <p className="mt-1 whitespace-pre-line text-sm">{description.text}</p>
      </section>
      {/* Requester 评分（#593）：Grab 前展示聚合值——平均分一位小数
          （formatRating 收 number，null 先挡掉）+ 条数；无评分整句显示
          「暂无评分」。数字与单位分开渲染（t 不支持插值，写法同 warranty，
          括号用 common.punct 的语言内标点）。 */}
      <p className="text-sm text-muted-foreground">
        {t(lang, "worker.jobDetail.requesterRating")}
        {requesterRating.average !== null ? (
          <span className="ml-2 text-foreground tabular-nums">
            {formatRating(requesterRating.average, lang)}
            {t(lang, "common.punct.openParen")}
            {requesterRating.count}{" "}
            {t(lang, "worker.jobDetail.ratingCountUnit")}
            {t(lang, "common.punct.closeParen")}
          </span>
        ) : (
          <span className="ml-2 text-foreground">
            {t(lang, "worker.jobDetail.noRating")}
          </span>
        )}
      </p>
      {/* 底部固定操作栏（MASTER.md 第 5 节）：sticky 在外壳内容区的滚动
          容器底部贴住，整宽 ≥48px 的 accent 按钮——全站唯一的 accent。 */}
      <div className="sticky bottom-0 -mx-4 -mb-4 mt-auto border-t border-border bg-background px-4 py-3">
        <BottomAction
          lang={lang}
          myAssignmentId={myAssignmentId}
          taken={taken}
          grabRejected={grabRejected}
        />
      </div>
    </div>
  );
}

/** 底部操作栏的主操作，三支按优先级（if/else，不写嵌套三元）：本单
 *  Worker（#578）→ 去 Assignment 详情的入口——优先于 taken（含
 *  actionData 的 409），primary 不用 accent（MASTER.md 把 accent 留给
 *  Grab）；被别人抢走 → 禁用的「已被抢走」；open → 抢单（Grab 被
 *  平台限制拦下时 Job 仍 open，原因提示放在按钮上方）。 */
function BottomAction({
  lang,
  myAssignmentId,
  taken,
  grabRejected,
}: {
  lang: Lang;
  myAssignmentId: string | null;
  taken: boolean;
  grabRejected: GrabRejectedCode | undefined;
}) {
  if (myAssignmentId !== null) {
    return (
      <Button
        as="link"
        to={`/worker/assignments/${myAssignmentId}`}
        variant="primary"
        size="lg"
        className="w-full"
      >
        {t(lang, "worker.jobDetail.viewMyAssignment")}
      </Button>
    );
  }
  if (taken) {
    return (
      <Button variant="accent" size="lg" disabled className="w-full">
        {t(lang, "worker.jobDetail.taken")}
      </Button>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {/* Grab 被平台限制拦下（#483）：Job 仍 open，按钮保持可用，原因
          提示放在按钮上方（Alert 自带 role="alert"）。 */}
      {grabRejected !== undefined && (
        <Alert tone="warning">
          {t(lang, GRAB_REJECTED_MESSAGE_KEYS[grabRejected])}
        </Alert>
      )}
      <Form method="post">
        <Button type="submit" variant="accent" size="lg" className="w-full">
          {t(lang, "worker.jobDetail.grab")}
        </Button>
      </Form>
    </div>
  );
}
