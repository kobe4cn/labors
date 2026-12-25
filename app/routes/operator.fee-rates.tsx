// Operator 全局费率页（#2934，费率 2a/6，ADR 0033）：只读展示当前生效的
// Service Fee 与支付手续费、待生效的排期与历史排期。排期只追加：同一生效
// 时刻后录入的一条生效（effectiveFeeRates 同刻取 createdAt 最晚），前一条
// 由 groupFeeRateSchedules 从数据推出 superseded，页面标「已被替代」，
// 不加状态列。排期表单和撤销由 #2936 接上。
// 财务门禁（ADR 0006）：布局 loader 只挡非 Operator，这里 loader 自己
// requireOperator(request, "finance")（两个 loader 并行执行，见 app/routes.ts）。
import { useLoaderData } from "react-router";
import type { ReactNode } from "react";
import type { Route } from "./+types/operator.fee-rates";

import { requireOperator } from "../auth/session.server";
import {
  effectiveFeeRates,
  groupFeeRateSchedules,
  type FeeRateScheduleRow,
} from "../core/fee-rates";
import type { ServiceFeeRate } from "../core/ports";
import { getServerRepository } from "../db/repository.server";
import { t, type Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { formatServiceFeeRate } from "../i18n/service-fee-format";
import { loadUserNames } from "../operator/user-names";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { PageHeader } from "../ui/page-header";

/** 一条费率的展示串：比例与固定额都是 0 时是「不收（平台承担）」
 * （GLOSSARY「Payment Fee」：设为 0 时由平台承担），否则「x% + NZ$y」。 */
function rateText(rate: ServiceFeeRate, lang: Lang): string {
  return rate.bps === 0 && rate.fixed === 0
    ? t(lang, "operator.feeRates.notCharged")
    : formatServiceFeeRate(rate, lang);
}

/** 排期表的一行：日期、费率在 loader 里按界面语言格式化成串（下发的是
 *  展示值不是 Date，同对账页下发名字的口径），录入人取显示名。 */
type FeeRateViewRow = {
  id: string;
  effectiveFrom: string;
  serviceFee: string;
  paymentFee: string;
  enteredBy: string;
  enteredAt: string;
  superseded: boolean;
};

function viewRow(
  row: FeeRateScheduleRow,
  lang: Lang,
  nameOf: (id: string) => string,
): FeeRateViewRow {
  return {
    id: row.id,
    effectiveFrom: formatDateTime(row.effectiveFrom, lang),
    serviceFee: rateText(row.rates.serviceFee, lang),
    paymentFee: rateText(row.rates.paymentFee, lang),
    // 迁移写入的初始行没有录入人（表示「系统」），不走批量取名。
    enteredBy:
      row.createdBy === undefined
        ? t(lang, "operator.feeRates.enteredBy.system")
        : nameOf(row.createdBy),
    enteredAt: formatDateTime(row.createdAt, lang),
    superseded: row.superseded,
  };
}

export async function loader({ request }: Route.LoaderArgs) {
  // 只做门禁，页面不展示操作人信息：本页只读、不下发 id（见 viewRow）。
  await requireOperator(request, "finance");
  const lang = await getLang(request);
  const repo = getServerRepository();
  // 查询次数固定（不随排期条数与录入人数增长，#2934）：排期一次全查，
  // 录入人名字合并去重后一次批量取（同 #1689 的 Worker 名）。没有录入人
  // （只有初始行）也照常调用，调用表保持一致。
  const schedules = await repo.listFeeRateSchedules();
  const now = new Date();
  const current = effectiveFeeRates(schedules, now);
  const { pending, history } = groupFeeRateSchedules(schedules, now);
  const nameOf = await loadUserNames(
    repo,
    schedules.flatMap((schedule) =>
      schedule.createdBy === undefined ? [] : [schedule.createdBy],
    ),
    lang,
  );
  return {
    lang,
    current: {
      serviceFee: rateText(current.serviceFee, lang),
      paymentFee: rateText(current.paymentFee, lang),
    },
    pending: pending.map((row) => viewRow(row, lang, nameOf)),
    history: history.map((row) => viewRow(row, lang, nameOf)),
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: t(loaderData.lang, "operator.feeRates.metaTitle") }];
}

/** 已被替代的行整行弱化：数据还在（排期只追加），但不再生效。 */
function supersedeWrap(row: FeeRateViewRow, content: ReactNode) {
  return row.superseded ? (
    <span className="text-muted-foreground">{content}</span>
  ) : (
    content
  );
}

/** 排期表（待生效 / 历史共用）：生效时刻带「已被替代」标记，不加状态列。 */
function scheduleColumns(lang: Lang): DataTableColumn<FeeRateViewRow>[] {
  return [
    {
      key: "effectiveFrom",
      header: t(lang, "operator.feeRates.column.effectiveFrom"),
      render: (row) =>
        supersedeWrap(
          row,
          <>
            {row.effectiveFrom}
            {row.superseded ? (
              <span className="bg-muted text-muted-foreground ml-2 inline-flex items-center whitespace-nowrap rounded-full px-2.5 py-1 text-[13px] font-semibold">
                {t(lang, "operator.feeRates.superseded")}
              </span>
            ) : null}
          </>,
        ),
    },
    {
      key: "serviceFee",
      header: t(lang, "operator.feeRates.column.serviceFee"),
      align: "right",
      render: (row) => supersedeWrap(row, row.serviceFee),
    },
    {
      key: "paymentFee",
      header: t(lang, "operator.feeRates.column.paymentFee"),
      align: "right",
      render: (row) => supersedeWrap(row, row.paymentFee),
    },
    {
      key: "enteredBy",
      header: t(lang, "operator.feeRates.column.enteredBy"),
      render: (row) => supersedeWrap(row, row.enteredBy),
    },
    {
      key: "enteredAt",
      header: t(lang, "operator.feeRates.column.enteredAt"),
      render: (row) => supersedeWrap(row, row.enteredAt),
    },
  ];
}

export default function OperatorFeeRatesPage() {
  const { lang, current, pending, history } = useLoaderData<typeof loader>();
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.feeRates.title")}
        description={t(lang, "operator.feeRates.description")}
      />
      {/* 「当前生效」：每组费率一行标签 / 值，字号与 StatCard 的数值一致；
          值复用排期表的费率串（含「不收（平台承担）」）。 */}
      <Card>
        <CardHeader>
          <CardTitle>{t(lang, "operator.feeRates.current.title")}</CardTitle>
        </CardHeader>
        <dl className="mt-4 flex flex-col gap-3">
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-sm text-muted-foreground">
              {t(lang, "operator.feeRates.column.serviceFee")}
            </dt>
            <dd className="text-2xl font-semibold tabular-nums">
              {current.serviceFee}
            </dd>
          </div>
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-sm text-muted-foreground">
              {t(lang, "operator.feeRates.column.paymentFee")}
            </dt>
            <dd className="text-2xl font-semibold tabular-nums">
              {current.paymentFee}
            </dd>
          </div>
        </dl>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>{t(lang, "operator.feeRates.pending.title")}</CardTitle>
        </CardHeader>
        <div className="mt-4">
          <DataTable
            columns={scheduleColumns(lang)}
            rows={pending}
            getRowKey={(row) => row.id}
            empty={t(lang, "operator.feeRates.pending.empty")}
          />
        </div>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>{t(lang, "operator.feeRates.history.title")}</CardTitle>
        </CardHeader>
        <div className="mt-4">
          <DataTable
            columns={scheduleColumns(lang)}
            rows={history}
            getRowKey={(row) => row.id}
            empty={t(lang, "operator.feeRates.history.empty")}
          />
        </div>
      </Card>
    </div>
  );
}
