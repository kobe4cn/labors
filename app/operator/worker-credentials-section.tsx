// Operator Worker 详情页的「资质」区块（#2827，UAT R4 Q2 2/2）：只读，
// 列出该 Worker 的全部 Credential——类型名、状态、到期日。普通运营与
// 财务两档都显示这张卡片；没有任何 Credential 时空表态显示「尚未提交
// Credential」。状态文案复用 Worker 自己页面的 worker.credentials.state.*
//（本票 decided 决定 A），保证两页一致；状态色调同源（STATE_TONE）。
// 证书照片与执照号不进本区块（审核仍在 /operator/credentials）：
// props 的类型上就只有 id、类型名、状态与到期日，没有任何通往隐私字段
// 的入口。到期日 loader 已算好 dayKey，这里按界面语言格式化；
// pending / rejected 没有到期日，显示「—」。
import { STATE_TONE } from "../credentials/credential-display";
import type { WorkerCredentialState } from "../core/credential";
import { t, type Lang } from "../i18n";
import { formatDayKey } from "../i18n/datetime";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";

/** loader 下发的一行：白名单字段，没有 photoRef / licenceNumber。 */
export type WorkerCredentialRowView = {
  id: string;
  typeName: string;
  state: WorkerCredentialState;
  /** localDayKey（YYYY-MM-DD）；pending / rejected 没有到期日，为 null。 */
  expiresOn: string | null;
};

/** 纯展示区块：行没有稳定 key 之外的交互，表格空态由 DataTable 渲染。 */
export function WorkerCredentialsSection({
  lang,
  credentials,
}: {
  lang: Lang;
  credentials: WorkerCredentialRowView[];
}) {
  const columns: DataTableColumn<WorkerCredentialRowView>[] = [
    {
      key: "type",
      header: t(lang, "operator.workers.detail.credentials.column.type"),
      render: (row) => row.typeName,
    },
    {
      key: "state",
      header: t(lang, "operator.workers.detail.credentials.column.state"),
      render: (row) => (
        <span
          data-testid={`operator-worker-credential-state-${row.state}`}
          // 状态用色调 + 文字区分（MASTER.md 第 8 节），样式串只能整写。
          className={`${STATE_TONE[row.state]} inline-flex items-center rounded-full px-2.5 py-1 text-[13px] font-semibold`}
        >
          {t(lang, `worker.credentials.state.${row.state}`)}
        </span>
      ),
    },
    {
      key: "expiresOn",
      header: t(lang, "operator.workers.detail.credentials.column.expiresOn"),
      render: (row) => (
        <span className="whitespace-nowrap tabular-nums">
          {/* 到期日按界面语言格式化（#730），不直接显示 dayKey。 */}
          {row.expiresOn ? formatDayKey(row.expiresOn, lang) : "—"}
        </span>
      ),
    },
  ];

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          {t(lang, "operator.workers.detail.credentials.title")}
        </CardTitle>
      </CardHeader>
      <div className="mt-4">
        <DataTable
          columns={columns}
          rows={credentials}
          getRowKey={(row) => row.id}
          empty={
            <span data-testid="operator-worker-credentials-empty">
              {t(lang, "operator.workers.detail.credentials.empty")}
            </span>
          }
        />
      </div>
    </Card>
  );
}
