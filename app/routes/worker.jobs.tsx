// Worker 的可抢工单列表（#235，design-system/labors/pages/worker.md
// 「工单卡片」）：数据经 commandsFor 走查询门面——Grab 前地址按查看者
// 裁剪，只有区 / 城市（#164）。手机优先，一列卡片：标题 + 到手金额，
// 区 / 城市与时间窗口；整张卡链接到详情页，卡片上不放抢单按钮（避免
// 误触，抢单只在详情页底部操作栏）。筛选条、距离、标签由后续子票补。
import { Link, useLoaderData } from "react-router";
import type { Route } from "./+types/worker.jobs";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { getServerMarketplace } from "../core/marketplace.server";
import { t } from "../i18n";
import { formatTimeWindow } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { Briefcase } from "../ui/icons";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { Money } from "../ui/money";

/** loader 下发给组件的行（timeWindow 已在服务端格式化成展示串）。 */
type OpenJobRow = {
  id: string;
  title: string;
  status: "open";
  priceCents: number;
  timeWindowText: string;
  addressSuburb: string | null;
  addressCity: string | null;
};

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const marketplace = getServerMarketplace();
  const jobs = await commandsFor(user, marketplace).listOpenJobs();
  // 默认按开始时间升序（design-system/labors/pages/worker.md 第 1 节）。
  // slice 复制后再排（不改门面返回的数组；conventions 禁止 ...jobs 写法）。
  const sorted = jobs.slice().sort(
    (a, b) => a.timeWindow.start.getTime() - b.timeWindow.start.getTime(),
  );
  // loader 数据要过 JSON 序列化：时间窗口在服务端格式化成展示串再下发；
  // 字段逐个列（conventions：不整体下发 Job）。
  const rows: OpenJobRow[] = sorted.map((job) => ({
    id: job.id,
    title: job.title,
    status: "open",
    priceCents: job.price,
    timeWindowText: formatTimeWindow(job.timeWindow, lang),
    addressSuburb: job.addressSuburb ?? null,
    addressCity: job.addressCity ?? null,
  }));
  return { lang, rows };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: t(loaderData.lang, "worker.jobs.metaTitle") }];
}

export default function WorkerJobsPage() {
  const { lang, rows } = useLoaderData<typeof loader>();

  if (rows.length === 0) {
    return (
      <EmptyState
        icon={<Briefcase size={24} />}
        title={t(lang, "worker.jobs.empty.title")}
        description={t(lang, "worker.jobs.empty.description")}
      />
    );
  }

  return (
    <ul className="flex flex-col gap-3">
      {rows.map((row) => {
        const location = [row.addressSuburb, row.addressCity]
          .filter((part) => part !== null && part !== "")
          .join(", ");
        return (
          <li key={row.id}>
            {/* 整张卡是一个链接：卡片上不放抢单按钮，进详情后再抢。 */}
            <Link to={`/worker/jobs/${row.id}`} className="block">
              <Card className="transition-colors hover:border-primary">
                <CardHeader>
                  <CardTitle className="line-clamp-2">{row.title}</CardTitle>
                  <span className="text-base font-semibold tabular-nums">
                    <Money cents={row.priceCents} lang={lang} />
                  </span>
                </CardHeader>
                <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
                  {location && <span>{location}</span>}
                  <span className="tabular-nums">{row.timeWindowText}</span>
                </p>
              </Card>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
