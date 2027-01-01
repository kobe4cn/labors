// Operator Worker 详情页的「Reliability」区块（#2820，UAT R4 G2-a）：只读。
// 分数、门槛、状态与逐条扣分明细，口径与 Worker 自己的 /worker/me 完全
// 一致（同一个 reliabilityFor 现算）；日期与分值串已在 loader 按界面语言
// 拼好，行里只有种类 / 日期 / 分值，不带 assignmentId / claimId（同
// worker.me 的隐私裁剪，也不带 Job 标题或地址）。已撤销的 No-show 行
//（#2692 读取层跳过后由 overturnedNoShows 单独带出，WRK-036/WRK-064）分
// 值列显示「已撤销，已还 {n} 分」，种类列加「已撤销」徽章（StatusBadge
// withdrawn = neutral 灰，口径同 operator.jobs.$jobId 的 No-show 撤销徽
// 章），整行用弱化 token 类区分——DataTable 没有行级 className，只能在
// 各格的 render 里加。类型名映射照 worker.me 的 reliabilityFactorKey
// 写法，但用 operator 字典键，不引用 worker 字典。
import type { AbandonmentSeverity } from "../core/reliability";
import { t, type Lang, type MessageKey } from "../i18n";
import { Alert } from "../ui/alert";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { StatusBadge } from "../ui/status-badge";

/**
 * 明细一行：种类、日期与分值串已在服务端按语言拼好；撤销的 No-show 行
 * 是 kind "noShow" + overturned true（分数里没扣，分值列写「已撤销，
 * 已还 {n} 分」）。不带关联 id（隐私，同 worker.me）。
 */
export type WorkerReliabilityFactorRow =
  | {
      kind: "abandonment";
      severity: AbandonmentSeverity;
      day: string;
      points: string;
    }
  | { kind: "noShow"; overturned: boolean; day: string; points: string }
  | { kind: "disputeLoss"; day: string; points: string }
  | {
      kind: "recovery";
      cause: "refused" | "timedOut";
      day: string;
      points: string;
    };

/** loader 下发的 Reliability 视图：区块的 props。 */
export type WorkerReliabilityView = {
  score: number;
  /** 抢单门槛（RELIABILITY_CONFIG.minScoreToGrab，loader 从配置取）。 */
  threshold: number;
  /** 停接单到期日（NZ 本地日，loader 已按语言格式化）；没有暂停为 null。 */
  suspendedUntilDay: string | null;
  /** 扣分明细，已按时间倒序（loader 在格式化前按原始时间戳排，同日先后不丢）。 */
  factors: WorkerReliabilityFactorRow[];
};

/**
 * 类型名映射（写法同 core reliabilityFor 与 worker.me 的 switch）：按 kind
 * 分派，不用三元链——新 kind 落进错误分支且不报类型错；default 用 never
 * 兜底。
 */
function reliabilityFactorKey(
  factor: WorkerReliabilityFactorRow,
): MessageKey {
  switch (factor.kind) {
    case "abandonment":
      return `operator.workers.detail.reliability.${factor.severity}`;
    case "noShow":
      return "operator.workers.detail.reliability.noShow";
    case "disputeLoss":
      return "operator.workers.detail.reliability.disputeLoss";
    case "recovery":
      return factor.cause === "refused"
        ? "operator.workers.detail.reliability.recoveryRefused"
        : "operator.workers.detail.reliability.recoveryTimedOut";
    default: {
      const missing: never = factor;
      return missing;
    }
  }
}

/** 已撤销的 No-show 行（分没扣、已还）：加「已撤销」徽章并整行弱化。 */
function isOverturnedNoShow(row: WorkerReliabilityFactorRow): boolean {
  return row.kind === "noShow" && row.overturned;
}

/**
 * 纯展示区块（#2820）：不重算任何「现在」相关的判定，状态行按 loader
 * 下发的数据渲染——停接单与分数过低同时成立时两条都显示（票面决定），
 * 都不成立时显示「正常」。
 */
export function WorkerReliabilitySection({
  lang,
  reliability,
}: {
  lang: Lang;
  reliability: WorkerReliabilityView;
}) {
  const suspended = reliability.suspendedUntilDay !== null;
  const low = reliability.score < reliability.threshold;
  // 行 key 按位置生成：行里没有稳定 id（关联的 assignmentId 不下发）。
  const keyedRows = reliability.factors.map((row, index) => ({
    row,
    key: index,
  }));
  const columns: DataTableColumn<(typeof keyedRows)[number]>[] = [
    {
      key: "kind",
      header: t(lang, "operator.workers.detail.reliability.column.kind"),
      render: ({ row }) => {
        const label = t(lang, reliabilityFactorKey(row));
        // 撤销行：种类名后加「已撤销」徽章（flex-wrap 放不下时徽章
        // 折到下一行，不撑宽表格），整格弱化。
        if (isOverturnedNoShow(row)) {
          return (
            <span className="flex flex-wrap items-center gap-x-2 text-muted-foreground">
              {label}
              <StatusBadge
                status="withdrawn"
                label={t(
                  lang,
                  "operator.workers.detail.reliability.overturnedBadge",
                )}
              />
            </span>
          );
        }
        return label;
      },
    },
    {
      key: "day",
      header: t(lang, "operator.workers.detail.reliability.column.day"),
      // 日期不加 whitespace-nowrap：iPhone 15（393）en 撤销后那行
      //「Overturned, 40 points refunded」把分值列撑到最小宽，日期再不许
      // 折行，表就比 DataTable 的滚动容器宽 5～6px，右侧被裁（浏览器
      // 验收）。放得下时自动排在一行，放不下才在空格处折。撤销行整格
      // 弱化（类只能整串写，Tailwind 按字面量生成）。
      render: ({ row }) => (
        <span
          className={
            isOverturnedNoShow(row)
              ? "tabular-nums text-muted-foreground"
              : "tabular-nums"
          }
        >
          {row.day}
        </span>
      ),
    },
    {
      key: "points",
      header: t(lang, "operator.workers.detail.reliability.column.points"),
      align: "right",
      render: ({ row }) => (
        <span
          className={
            isOverturnedNoShow(row)
              ? "tabular-nums text-muted-foreground"
              : "tabular-nums"
          }
        >
          {row.points}
        </span>
      ),
    },
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          {t(lang, "operator.workers.detail.reliability.section")}
        </CardTitle>
      </CardHeader>
      {/* 分数大字 + 门槛（数字与文案分开渲染：t 不支持插值）。 */}
      <div className="mt-4 flex flex-wrap items-baseline gap-x-8 gap-y-3">
        <div>
          <p className="text-sm text-muted-foreground">
            {t(lang, "operator.workers.detail.reliability.score")}
          </p>
          <p className="text-3xl font-semibold tabular-nums">
            {reliability.score}
          </p>
        </div>
        <div>
          <p className="text-sm text-muted-foreground">
            {t(lang, "operator.workers.detail.reliability.threshold")}
          </p>
          <p className="text-3xl font-semibold tabular-nums">
            {reliability.threshold}
          </p>
        </div>
      </div>
      {suspended && (
        <div className="mt-4">
          <Alert tone="warning">
            {t(
              lang,
              "operator.workers.detail.reliability.statusSuspendedBefore",
            )}{" "}
            <span className="tabular-nums">
              {reliability.suspendedUntilDay}
            </span>
          </Alert>
        </div>
      )}
      {low && (
        <div className="mt-4">
          <Alert tone="warning">
            {t(lang, "operator.workers.detail.reliability.statusLow")}
          </Alert>
        </div>
      )}
      {!suspended && !low && (
        <div className="mt-4">
          <Alert tone="success">
            {t(lang, "operator.workers.detail.reliability.statusOk")}
          </Alert>
        </div>
      )}
      <div className="mt-4">
        <DataTable
          columns={columns}
          rows={keyedRows}
          getRowKey={(entry) => String(entry.key)}
          empty={t(lang, "operator.workers.detail.reliability.empty")}
        />
      </div>
      <p className="mt-3 text-xs text-muted-foreground">
        {t(lang, "operator.workers.detail.reliability.lookback")}
      </p>
    </Card>
  );
}
