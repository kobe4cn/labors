// /operator/bonus-candidates/csv（#2871，UAT 第四轮 Q5）：Bonus 候选名单
// 的 CSV 导出。资源路由：没有页面，只导出 loader，文件内容不经 React
// 渲染（app/operator/bonus-candidates-csv 的纯函数拼 CSV）。名单只是
// 参考（ADR 0004 边界 2）：文件只有展示列，不含银行账号、手机号，绝不
// 读 listWorkerBankAccountsForPayout。no-store：财务按月核对，任何缓存
// 都不存。
// 财务门禁（ADR 0006）在最前，loader 自己 requireOperator(request,
// "finance")。月份是查询参数来的不可信输入：与页面不同，这里传了但不
// 合法（或 month 多于一个值）返回 400——导出的文件要和页面上看到的
// 一致，宁可拒绝也不静默换成别的月份；缺省时用默认月份。
import type { Route } from "./+types/operator.bonus-candidates.csv";

import { requireOperator } from "../auth/session.server";
import { defaultBonusMonth, parseBonusMonth } from "../core/bonus-candidates";
import { buildBonusCandidatesCsv } from "../operator/bonus-candidates-csv";
import { loadBonusCandidates } from "../operator/bonus-candidates.server";
import { getLang } from "../i18n/lang.server";

export async function loader({ request }: Route.LoaderArgs) {
  await requireOperator(request, "finance");
  const now = new Date();
  const months = new URL(request.url).searchParams.getAll("month");
  let month: string;
  if (months.length === 0) {
    month = defaultBonusMonth(now);
  } else {
    const parsed =
      months.length === 1 ? parseBonusMonth(months[0], now) : null;
    if (parsed === null) {
      return new Response(null, { status: 400 });
    }
    month = parsed;
  }
  const lang = await getLang(request);
  const result = await loadBonusCandidates(month, now, lang);
  return new Response(buildBonusCandidatesCsv(month, result), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="bonus-candidates-${month}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
