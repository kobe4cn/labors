// Worker 的「我的工单」列表（#300，design-system/labors/pages/worker.md
// 「我的工单」：进行中 / 已完成两个分段）：只列本人（workerId === user.id，
// 不用 canViewAssignment——那会把 Operator 也放进来）的 Assignment，每项
// 链接到详情页。行由纯函数 app/worker/assignment-list.ts 汇总，字段逐个
// 下发（id / title / status / isDelivery，有译文时加 translatedTitle，
// #808）——Assignment 的 evidence（照片 ref、备注、定位）等隐私字段
// 与汇总用的中间字段 titleLang 都不下发。数据走 Repository 而非查询门面：
// 门面按查看者裁剪地址，这里只需要标题，且要含全部状态（不只 open）。
// #334：PageHeader 下另有本人的未结 Recovery 余额提示（loader 只下发
// recoveryOutstanding 一个数字，见 loader 注释）。
// #1570：有 open 状态 Warranty Claim 的单在卡片上带「质保待处理」徽章
//（点进详情页是 #1569 的返修区块）；Claim 只按 Worker 一次查回。
// #2551：被判 No-show 的单（noShowAt 有值）卡片徽章换 No-show 文案，
// 不再显示成普通 Abandonment 的「已退出」；status 仍是 withdrawn、
// 徽章色调不变，分组也不变（withdrawn 归已完成）。#2730：其中误判
// 申诉已裁定成立的，徽章再换成「No-show 已撤销（申诉成立）」。
// #1594：另有「返修」分组——指派给本人、还在进行中（assigned /
// submitted）的返修单，链到返修单页 /worker/warranty-repairs/:claimId。
// 被另派的 Worker 在 assignments 表里没有这张 Job 的行，所以这一组单独
// 组装；没有进行中的返修单时整块不渲染。
import { Link, useLoaderData } from "react-router";
import type { Route } from "./+types/worker.assignments";

import { requireRole } from "../auth/session.server";
import {
  getServerDisputes,
  getServerWarrantyClaimStore,
} from "../core/marketplace.server";
import type { Cents } from "../core/money";
import type { AssignmentStatus } from "../core/ports";
import { outstandingRecovery } from "../core/recovery";
import {
  ACTIVE_WARRANTY_REPAIR_STATUSES,
  type WarrantyRepairStatus,
} from "../core/warranty-claim";
import { getServerRepository } from "../db/repository.server";
import { t, type Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { getServerBatchContentTranslator } from "../translate/translator.server";
import { Alert } from "../ui/alert";
import { Card } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { AlertTriangle } from "../ui/icons";
import { Money } from "../ui/money";
import { PageHeader } from "../ui/page-header";
import { StatusBadge, type BadgeStatus } from "../ui/status-badge";
import { TextLabel } from "../ui/text-label";
import {
  workerAssignmentRows,
  type WorkerAssignmentRow,
} from "../worker/assignment-list";

/**
 * loader 下发给组件的行：id / title / status / isDelivery，有译文时再加
 * translatedTitle（#808）——汇总行上的 titleLang（原文语言）翻完标题
 * 就没用了，组件用不到，不下发。
 */
type AssignmentListRow = {
  id: string;
  title: string;
  /** #3653：比 AssignmentStatus 多一个 disputeResolved（Dispute 已结案的
   * disputed 行，见文件头注释），与汇总行的 status 同型。 */
  status: AssignmentStatus | "disputeResolved";
  /** 送货类（#1063）：徽章在 checkedIn 时换取货文案，纯展示用。 */
  isDelivery: boolean;
  /**
   * 标题按阅读者语言的译文（#808）：同语言、翻译失败（记 `console.error`）
   * 都返回 undefined，此时不写这个键，卡片照常显示原标题。
   */
  translatedTitle?: string;
  /**
   * 这一单有等本人回应的 Warranty Claim（#1570）：只认 open 状态，
   * accepted / repairSubmitted 已经回应过、不算待处理。只在为 true 时写
   * 这个键（同 translatedTitle），Claim 的说明等内容不下发。
   */
  hasOpenWarrantyClaim?: boolean;
  /**
   * 被判 No-show（#2551）：noShowAt 有值的 withdrawn 单。只在为 true 时
   * 写这个键（同 hasOpenWarrantyClaim），普通 Abandonment 的行不带。
   */
  noShow?: true;
  /**
   * No-show 误判申诉已裁定成立（#2730）：状态签换撤销文案。只在 noShow
   * 为 true 且该 id 在误判成立集合里时写这个键；维持或未裁定的行不带。
   */
  noShowOverturned?: true;
};

/**
 * 返修分组（#1594）的行：只下发链到返修单页和卡片显示要用的四个字段。
 * 返修单页按查看者自己裁剪后才给的地址、Claim 说明这里都不下发。status
 * 只会是 assigned / submitted（loader 已筛掉其余状态）。
 */
type RepairListRow = {
  claimId: string;
  title: string;
  fee: Cents;
  status: WarrantyRepairStatus;
};

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request, { user });
  const repo = getServerRepository();
  const claimStore = getServerWarrantyClaimStore();
  const [jobs, assignments, ledgerEntries, claims, repairs] = await Promise.all([
    repo.listJobs(),
    // 本页只用本人的 Assignment：按人一条查询（#3299），不整表扫。
    repo.listAssignmentsForWorker(user.id),
    // 账本按账户读（#3560 拆 4）：本页账本只喂 outstandingRecovery 算
    // 本人未结 Recovery，只读本人一个账户。
    repo.listLedgerEntriesForAccounts([`RECOVERY:${user.id}`]),
    // #1570：本人的 Claim 一次查回再在内存里挑 open 的，不逐行查
    //（查库次数不随单数增长）。
    claimStore.listByWorker(user.id),
    // #1594：指派给本人的返修单（每条带 Claim）同样一次查回。
    claimStore.listRepairsByWorker(user.id),
  ]);
  // Dispute 结案徽章（#3653，#3641 拆 3）：disputed 行按详情页同一口径
  //（dispute-badge.ts）判定——Dispute 已结案（resolvedAt 已设）的行
  // 徽章换 disputeResolved 并归已完成分组。只挑本人、Job 仍在（列表会
  // 展示）、status 为 disputed 的 Assignment id，一次批量查回（#1101：
  // 查库次数不随行数、全表 Assignment / Dispute 数增长，也不逐行查）；
  // 不按 jobId 挑：同一 Job 旧 Assignment 的 noShow 申诉结案不能让当前
  // disputed 行误判成已结案。没有 disputed 行时不调（查询次数恒定）。
  const listedJobIds = new Set(jobs.map((job) => job.id));
  const disputedIds = assignments.flatMap((a) =>
    a.workerId === user.id &&
    a.status === "disputed" &&
    listedJobIds.has(a.jobId)
      ? [a.id]
      : [],
  );
  const resolvedIds =
    disputedIds.length > 0
      ? await getServerDisputes().resolvedAssignmentIds(disputedIds)
      : new Set<string>();
  const rows = workerAssignmentRows(user.id, jobs, assignments, resolvedIds);
  // 待处理只认 status === "open"，不用 OPEN_WARRANTY_CLAIM_STATUSES
  //（它含 accepted / repairSubmitted，那时 Worker 已经回应过了）。
  const pendingWarrantyAssignmentIds = new Set(
    claims
      .filter((claim) => claim.status === "open")
      .map((claim) => claim.assignmentId),
  );
  // 标题按阅读者语言带译文（#808）：行带原文语言 titleLang（按标题内容
  // 识别，#3677，与详情页一致）。两组标题拼成一个数组，
  // 已有译文一次批量查缓存（查库次数固定为 1，不随行数增长；全部行与
  // 阅读者同语言时不查库，#2476），缺译文的键逐条串行调 Google、不占
  // 数据库连接（#806 的 decided 评论；#2475 起翻译不再占连接，串行仍
  // 保留）。translateMany 不抛错：同语言、翻译失败（记 `console.error`）
  // 对应的结果都是 undefined，行不写 translatedTitle 键、卡片照常显示
  // 原标题。列表卡片不放「查看原文」（详情页 #807 可看），也不用
  // TranslatedText 组件（带机器翻译标记）。
  const translateMany = getServerBatchContentTranslator();
  const translatedTitles = await translateMany(
    [...rows.inProgress, ...rows.completed].map((row) => ({
      text: row.title,
      lang: row.titleLang,
    })),
    lang,
  );
  // 误判申诉成立（#2730）：被裁「误判成立」的 No-show 行状态签换撤销
  // 文案（裁定只写 disputes 表，noShowAt 不清，ADR 0022 第 5 条）。撤销
  // 集合一次批量查回（#1101：查库次数固定为 1，不随 No-show 行数增长，
  // 也不逐行调 get）；没有 No-show 行时不查（withdrawn 归已完成组，从
  // completed 里挑）。集合为空时 Set.has 照常返回 false。
  const noShowIds = rows.completed
    .filter((row) => row.noShow)
    .map((row) => row.id);
  const overturnedNoShowIds =
    noShowIds.length > 0
      ? await getServerDisputes().overturnedNoShowAssignmentIds(noShowIds)
      : new Set<string>();
  const toListRows = (
    group: WorkerAssignmentRow[],
    offset: number,
  ): AssignmentListRow[] =>
    group.map((row, index) => {
      const listRow: AssignmentListRow = {
        id: row.id,
        title: row.title,
        status: row.status,
        isDelivery: row.isDelivery,
      };
      const translated = translatedTitles[offset + index];
      if (translated !== undefined) {
        listRow.translatedTitle = translated;
      }
      if (pendingWarrantyAssignmentIds.has(row.id)) {
        listRow.hasOpenWarrantyClaim = true;
      }
      if (row.noShow) {
        listRow.noShow = true;
        if (overturnedNoShowIds.has(row.id)) {
          listRow.noShowOverturned = true;
        }
      }
      return listRow;
    });
  const inProgress = toListRows(rows.inProgress, 0);
  const completed = toListRows(rows.completed, rows.inProgress.length);
  // 返修分组（#1594）：只留进行中（assigned / submitted）的返修单，store
  // 已按 seq 倒序（最新派的在前）。标题从上面同一次取回的 jobs 按 jobId
  // 拿（不在循环里再查 Job）；Job 已不存在的跳过。标题不翻译：返修单页
  // 显示的也是原标题，两处一致。
  const jobById = new Map(jobs.map((job) => [job.id, job]));
  const repairRows: RepairListRow[] = [];
  for (const { repair } of repairs) {
    const job = jobById.get(repair.jobId);
    if (
      job === undefined ||
      !ACTIVE_WARRANTY_REPAIR_STATUSES.includes(repair.status)
    ) {
      continue;
    }
    repairRows.push({
      claimId: repair.claimId,
      title: job.title,
      fee: repair.fee,
      status: repair.status,
    });
  }
  // 放弃成功的提示（#631 6/9）：只认 ?abandoned=1 这一个查询参数值，
  // 别的值（含恶意串）一律视同没有——参数只当开关用，不回显、不落日志。
  const abandoned =
    new URL(request.url).searchParams.get("abandoned") === "1";
  // #334：只下发本人未结 Recovery 的金额这一个数字——账本条目和整张
  // 余额表都不下发（会泄露其他 Worker 的欠款）。
  return {
    lang,
    inProgress,
    completed,
    abandoned,
    recoveryOutstanding: outstandingRecovery(ledgerEntries, user.id),
    repairs: repairRows,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [
    { title: t(loaderData?.lang ?? "en", "worker.assignments.metaTitle") },
  ];
}

/**
 * 卡片状态徽章的文字（#2551）：No-show 单用专用文案（status 仍是
 * withdrawn），误判申诉成立（#2730）的换撤销文案（写法同详情页标题旁
 * 徽章），其余沿用「送货 + checkedIn → 取货文案（#1060）」与状态字典的
 * 两级选择。
 */
function badgeLabel(row: AssignmentListRow, lang: Lang): string {
  if (row.noShow) {
    return t(
      lang,
      row.noShowOverturned
        ? "worker.assignments.noShowOverturned"
        : "worker.assignments.noShow",
    );
  }
  if (row.isDelivery && row.status === "checkedIn") {
    return t(lang, "common.status.pickedUp");
  }
  return t(lang, `common.status.${row.status}`);
}

/**
 * 卡片状态徽章的色调与图标（#2769）：误判申诉成立的行换成
 * disputeResolved（neutral + CheckCircle）——「已撤销」不是灰叉的口气，
 * 只借外观、文案仍由 badgeLabel 给；其余沿用行自己的 status
 *（withdrawn 的灰色 ✕ 照旧）。
 */
function badgeStatus(row: AssignmentListRow): BadgeStatus {
  if (row.noShow && row.noShowOverturned) {
    return "disputeResolved";
  }
  return row.status;
}

/**
 * 徽章是否放到标题下面单独一行（#2769）：误判申诉成立的撤销文案
 *（en「No-show overturned (appeal upheld)」）比其他状态宽得多，放在标题
 * 右侧会在手机宽度把标题挤成碎字。
 */
function badgeBelowTitle(row: AssignmentListRow): boolean {
  return row.noShow === true && row.noShowOverturned === true;
}

/** 一个分段：小节标题 + 卡片列表，没有记录时显示这组的空状态。 */
function Section({
  lang,
  title,
  rows,
  emptyText,
}: {
  lang: Lang;
  title: string;
  rows: AssignmentListRow[];
  emptyText: string;
}) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-lg font-semibold">{title}</h2>
      {rows.length === 0 ? (
        <EmptyState title={emptyText} />
      ) : (
        <ul className="flex flex-col gap-3">
          {rows.map((row) => (
            <li key={row.id}>
              {/* 整张卡是一个链接，进 Assignment 详情。 */}
              <Link to={`/worker/assignments/${row.id}`} className="block">
                <Card className="transition-colors hover:border-primary">
                  <div className="flex items-start justify-between gap-3">
                    {/* 标题带译文时显示译文（#808），原文进详情页（#807）看。 */}
                    <span className="line-clamp-2 min-w-0 font-semibold">
                      {row.translatedTitle ?? row.title}
                    </span>
                    {/* shrink-0：窄屏下标题换行、徽章保持单行（390 验收）。 */}
                    {badgeBelowTitle(row) ? null : (
                      <span className="shrink-0">
                        <StatusBadge status={badgeStatus(row)} label={badgeLabel(row, lang)} />
                      </span>
                    )}
                  </div>
                  {/* 误判成立的撤销文案徽章太宽，放右侧在 393 下会把标题挤成
                      「E2E wo…」两行碎字（#2769 验收），同质保徽章放到标题下面。 */}
                  {badgeBelowTitle(row) ? (
                    <div className="mt-2">
                      <StatusBadge status={badgeStatus(row)} label={badgeLabel(row, lang)} />
                    </div>
                  ) : null}
                  {/* 质保待处理（#1570）：Claim 状态不是 AssignmentStatus，
                      StatusBadge 收不进，照它 warning 色调的样子写。放在
                      标题行下面单独一行：en 文案比状态徽章宽得多，放到
                      右侧在 390 下会把标题挤成两行碎字。 */}
                  {row.hasOpenWarrantyClaim ? (
                    <div className="mt-2">
                      <span
                        data-testid="warranty-pending-badge"
                        className="bg-warning-soft text-warning inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[13px] font-semibold"
                      >
                        <AlertTriangle size={14} />
                        {t(lang, "worker.assignments.warrantyPending")}
                      </span>
                    </div>
                  ) : null}
                </Card>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * 「返修」分组（#1594）：指派给本人、还在进行中的返修单，整张卡链到
 * 返修单页。不复用 Section——它的链接写死 Assignment 详情，而且空列表时
 * 显示空状态；这里没有进行中的返修单时整块（含标题）都不渲染（多数
 * Worker 没有返修单，不该长期占着一组空标题）。
 */
function RepairsGroup({ lang, rows }: { lang: Lang; rows: RepairListRow[] }) {
  if (rows.length === 0) {
    return null;
  }
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-lg font-semibold">
        {t(lang, "worker.warrantyRepair.list.title")}
      </h2>
      <ul className="flex flex-col gap-3">
        {rows.map((row) => (
          <li key={row.claimId}>
            {/* 整张卡是一个链接，进返修单页；同一时间一张 Claim 至多一张
                进行中的返修单，按 claimId 进去读到的就是这一张。 */}
            <Link
              to={`/worker/warranty-repairs/${row.claimId}`}
              className="block"
            >
              <Card className="transition-colors hover:border-primary">
                <div className="flex items-start justify-between gap-3">
                  <span className="line-clamp-2 min-w-0 font-semibold">
                    {row.title}
                  </span>
                  {/* 返修单状态不在 StatusBadge 的 BadgeStatus 里，照返修单页
                      用 TextLabel（只标文字）。 */}
                  <TextLabel
                    label={t(
                      lang,
                      `worker.warrantyRepair.status.${row.status}`,
                    )}
                  />
                </div>
                {/* 返修费带「Repair fee」字样：它是平台出资、发单方确认后
                    才付的钱，不是 Job 价格，不与价格合并展示（ADR 0004）。 */}
                <dl className="mt-2 flex flex-wrap items-baseline gap-x-2 text-sm">
                  <dt className="text-muted-foreground">
                    {t(lang, "worker.warrantyRepair.fee")}
                  </dt>
                  <dd className="font-semibold">
                    <Money cents={row.fee} lang={lang} />
                  </dd>
                </dl>
                <span className="mt-2 block text-sm font-medium text-primary">
                  {t(lang, "worker.warrantyRepair.list.open")}
                </span>
              </Card>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default function WorkerAssignmentsPage() {
  const { lang, inProgress, completed, abandoned, recoveryOutstanding, repairs } =
    useLoaderData<typeof loader>();

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t(lang, "worker.assignments.title")} />
      {/* 放弃成功（#631 6/9）：详情页 action 302 过来时带 ?abandoned=1；
          提示只在这次渲染出现，不放会话状态（多实例约定）。 */}
      {abandoned ? (
        <Alert tone="success">{t(lang, "worker.assignments.abandoned")}</Alert>
      ) : null}
      {/* 未结 Recovery 余额（#334）：没有欠款时不显示这一块 */}
      {recoveryOutstanding > 0 ? (
        <Alert tone="info" title={t(lang, "worker.assignments.recovery.title")}>
          <p>
            {t(lang, "worker.assignments.recovery.body")}{" "}
            <Money cents={recoveryOutstanding} lang={lang} />
          </p>
        </Alert>
      ) : null}
      {/* 返修分组放最前（#1594）：这是本页唯一的入口，也是要马上去做的
          事；没有进行中的返修单时整块不渲染。 */}
      <RepairsGroup lang={lang} rows={repairs} />
      <Section
        lang={lang}
        title={t(lang, "worker.assignments.inProgress")}
        rows={inProgress}
        emptyText={t(lang, "worker.assignments.empty.inProgress")}
      />
      <Section
        lang={lang}
        title={t(lang, "worker.assignments.completed")}
        rows={completed}
        emptyText={t(lang, "worker.assignments.empty.completed")}
      />
    </div>
  );
}
