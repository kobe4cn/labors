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
import { Link, useLoaderData } from "react-router";
import type { Route } from "./+types/worker.assignments";

import { requireRole } from "../auth/session.server";
import { getServerWarrantyClaimStore } from "../core/marketplace.server";
import type { AssignmentStatus } from "../core/ports";
import { outstandingRecovery } from "../core/recovery";
import { getServerRepository } from "../db/repository.server";
import { t, type Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { getServerContentTranslator } from "../translate/translator.server";
import { Alert } from "../ui/alert";
import { Card } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { AlertTriangle } from "../ui/icons";
import { Money } from "../ui/money";
import { PageHeader } from "../ui/page-header";
import { StatusBadge } from "../ui/status-badge";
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
  status: AssignmentStatus;
  /** 送货类（#1063）：徽章在 checkedIn 时换取货文案，纯展示用。 */
  isDelivery: boolean;
  /**
   * 标题按阅读者语言的译文（#808）：同语言、没配翻译服务、翻译失败都
   * 返回 undefined，此时不写这个键，卡片照常显示原标题。
   */
  translatedTitle?: string;
  /**
   * 这一单有等本人回应的 Warranty Claim（#1570）：只认 open 状态，
   * accepted / repairSubmitted 已经回应过、不算待处理。只在为 true 时写
   * 这个键（同 translatedTitle），Claim 的说明等内容不下发。
   */
  hasOpenWarrantyClaim?: boolean;
};

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request, { user });
  const repo = getServerRepository();
  const [jobs, assignments, ledgerEntries, claims] = await Promise.all([
    repo.listJobs(),
    repo.listAssignments(),
    repo.listLedgerEntries(),
    // #1570：本人的 Claim 一次查回再在内存里挑 open 的，不逐行查
    //（查库次数不随单数增长）。
    getServerWarrantyClaimStore().listByWorker(user.id),
  ]);
  const rows = workerAssignmentRows(user.id, jobs, assignments);
  // 待处理只认 status === "open"，不用 OPEN_WARRANTY_CLAIM_STATUSES
  //（它含 accepted / repairSubmitted，那时 Worker 已经回应过了）。
  const pendingWarrantyAssignmentIds = new Set(
    claims
      .filter((claim) => claim.status === "open")
      .map((claim) => claim.assignmentId),
  );
  // 标题按阅读者语言带译文（#808）：行带原文语言 titleLang（取自
  // job.description.lang，与 #807 详情页一致）。逐条串行（for…of +
  // await，不用 Promise.all）——缓存的 getOrCreate 在事务里占着连接调
  // Google，并发会把连接池占满（#806 的 decided 评论）。translateContent
  // 不抛错：同语言、没配 Key、翻译失败都返回 undefined，行不写
  // translatedTitle 键、卡片照常显示原标题。列表卡片不放「查看原文」
  //（详情页 #807 可看），也不用 TranslatedText 组件（带机器翻译标记）。
  const translateContent = getServerContentTranslator();
  const translateRows = async (
    group: WorkerAssignmentRow[],
  ): Promise<AssignmentListRow[]> => {
    const listRows: AssignmentListRow[] = [];
    for (const row of group) {
      const listRow: AssignmentListRow = {
        id: row.id,
        title: row.title,
        status: row.status,
        isDelivery: row.isDelivery,
      };
      const translated = await translateContent(
        { text: row.title, lang: row.titleLang },
        lang,
      );
      if (translated !== undefined) {
        listRow.translatedTitle = translated;
      }
      if (pendingWarrantyAssignmentIds.has(row.id)) {
        listRow.hasOpenWarrantyClaim = true;
      }
      listRows.push(listRow);
    }
    return listRows;
  };
  const inProgress = await translateRows(rows.inProgress);
  const completed = await translateRows(rows.completed);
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
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [
    { title: t(loaderData?.lang ?? "en", "worker.assignments.metaTitle") },
  ];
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
                    <span className="shrink-0">
                      <StatusBadge
                        status={row.status}
                        // 送货类的 Check-in 是取货（#1060）：徽章与详情页
                        // 一致，只有 checkedIn 这一档换取货文案，其余照旧。
                        label={
                          row.isDelivery && row.status === "checkedIn"
                            ? t(lang, "common.status.pickedUp")
                            : t(lang, `common.status.${row.status}`)
                        }
                      />
                    </span>
                  </div>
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

export default function WorkerAssignmentsPage() {
  const { lang, inProgress, completed, abandoned, recoveryOutstanding } =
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
