// /operator/payouts/:payoutId/csv（#1310，真实打款 6/10）：Payout 批次的
// 付款文件（ADR 0015），财务下载后上传网银做批量付款。资源路由：没有
// 页面，只导出 loader，文件内容不经 React 渲染（app/operator/payout-file
// 的纯函数拼 CSV）。
// 门禁与 404 的顺序同明细页，都在 loadFinancePayoutBatch 里（财务门禁
// 在前，否则非财务角色能凭 403 / 404 探测批次是否存在）。文件带完整银行
// 账号：no-store，任何缓存都不存。
import type { Route } from "./+types/operator.payouts.$payoutId.csv";

import { requireOperator } from "../auth/session.server";
import { getServerAuditLog } from "../core/audit-log.server";
import { loadFinancePayoutBatch } from "../operator/payout-batch.server";
import { buildPayoutCsv } from "../operator/payout-file";
import { payoutAuditEntriesPerWorker } from "./operator.payouts.$payoutId";

export async function loader({ request, params }: Route.LoaderArgs) {
  const { payout, lines } = await loadFinancePayoutBatch(
    request,
    params.payoutId,
  );
  // loadFinancePayoutBatch 不返回会话用户：再取一次（同一个 cookie，财务
  // 门禁已经过了，写法同明细页 loader）。下载是敏感读（#3106，ADR 0027）：
  // 文件带完整银行账号，按批次里的 Worker 去重各记一条；写失败让请求
  // 失败，文件不下发。
  const user = await requireOperator(request, "finance");
  await getServerAuditLog().record(
    payoutAuditEntriesPerWorker(
      user.id,
      payout.id,
      lines,
      "payoutFile.export",
    ),
  );
  return new Response(buildPayoutCsv(payout, lines), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="payout-P${payout.seq}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
