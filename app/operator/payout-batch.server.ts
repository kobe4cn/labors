// Payout 批次的读取入口（#1310，ADR 0015）：批次明细页与付款文件 CSV
// 两个 loader 共用，「财务门禁 → id 形状 → 查批次」的顺序只写在这一处，
// 两个路由不会各改各的。
// - 财务门禁（ADR 0006）排最前：完整银行账号只下发给财务；404 判断放在
//   它之后，非财务角色才不能凭 403 / 404 的差别探测批次是否存在。布局
//   loader 只挡非 Operator，且与页面 loader 并行执行，所以这里自己挡。
// - PostgresRepository.getPayoutBatch 不检查 id 形状：含 NUL 的路由参数
//   会让 PG 报错变 500，所以先过 isPlausibleId，非法形状按「不存在」404。
// 返回值带户名与完整账号，只下发给调用它的两个路由：不进日志、不进
// 错误信息（ADR 0015）。
import { data } from "react-router";

import { commandsFor } from "../auth/commands";
import { requireOperator } from "../auth/session.server";
import { isPlausibleId } from "../core/ids";
import { getServerMarketplace } from "../core/marketplace.server";
import type { Payout, PayoutBatchLineForExport } from "../core/ports";

export async function loadFinancePayoutBatch(
  request: Request,
  payoutId: string,
): Promise<{ payout: Payout; lines: PayoutBatchLineForExport[] }> {
  const user = await requireOperator(request, "finance");
  if (!isPlausibleId(payoutId)) {
    throw data(null, { status: 404 });
  }
  const batch = await commandsFor(user, getServerMarketplace()).getPayoutBatch(
    payoutId,
  );
  if (batch === undefined) {
    throw data(null, { status: 404 });
  }
  return batch;
}
