// /dev/ui：组件展示页，列出 app/ui 基础组件的 variant / 状态（含 Button、Card、
// 图标、表单、金额与这一片的 Timeline、PageHeader、EmptyState、Alert、DataTable、
// 确认 Dialog），供开发时对照 MASTER.md 与 preview.html 检查视觉。
// 只在开发环境可见：loader 第一行 requireDev()，生产构建下 404（#5 决定 4）。
// 文案全部走字典；示例金额是任意展示值（Service Fee 费率未定，ADR 0004）。
import { useState } from "react";
import type { Route } from "./+types/dev.ui";

import { getDevSession, requireDev } from "../dev-session.server";
import { t } from "../i18n";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { ConfirmDialog } from "../ui/dialog";
import { DataTable } from "../ui/data-table";
import { EmptyState } from "../ui/empty-state";
import { Field, Input, Select, Textarea } from "../ui/field";
import * as icons from "../ui/icons";
import { Money } from "../ui/money";
import { MoneyInput } from "../ui/money-input";
import { PageHeader } from "../ui/page-header";
import { PriceBreakdown } from "../ui/price-breakdown";
import { StatusBadge, type BadgeStatus } from "../ui/status-badge";
import { Timeline } from "../ui/timeline";

// 8 个状态全摆出来，顺序按 Assignment 流转（MASTER.md 第 8 节）。
const BADGE_STATUSES: BadgeStatus[] = [
  "open",
  "grabbed",
  "checkedIn",
  "evidenceSubmitted",
  "accepted",
  "paidOut",
  "cancelled",
  "rejected",
];

const ROLE_OPTIONS = ["requester", "worker", "operator"] as const;

// 展示的图标按固定顺序列出：不能用 Object.entries(icons) —— SSR 与浏览器两侧
// 模块命名空间键的迭代顺序不一致，会造成 hydration mismatch。
const SHOW_ICONS = [
  "CircleDot",
  "Hand",
  "MapPinCheck",
  "Camera",
  "CheckCircle",
  "Banknote",
  "XCircle",
  "Loader",
  "ChevronDown",
  "X",
  "Info",
  "AlertTriangle",
  "Briefcase",
  "ClipboardList",
  "Wallet",
  "User",
  "Plus",
  "Star",
  "Receipt",
  "LayoutDashboard",
  "Scale",
  "ShieldCheck",
  "Settings",
  "Users",
  "Bell",
  "Globe",
  "Menu",
] as const satisfies ReadonlyArray<keyof typeof icons>;

export async function loader({ request }: Route.LoaderArgs) {
  requireDev();

  const { lang } = await getDevSession(request);
  return { lang };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [
    { title: `${t(loaderData?.lang ?? "en", "common.devUi.title")} · Labors` },
  ];
}

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <div className="mt-4 flex flex-col gap-4">{children}</div>
    </Card>
  );
}

export default function DevUi({ loaderData }: Route.ComponentProps) {
  const { lang } = loaderData;
  // 弹窗开关：SSR 初始 false，<dialog> 由 effect 里的 showModal() 打开。
  const [discardOpen, setDiscardOpen] = useState(false);
  const [cancelJobOpen, setCancelJobOpen] = useState(false);
  // 价格拆分的三个标签在两版里复用；Job 价格 / Service Fee 用术语键（ADR 0004）。
  const priceLabels = {
    jobPrice: t(lang, "common.term.jobPrice"),
    serviceFee: t(lang, "common.term.serviceFee"),
    total: t(lang, "common.price.total"),
  };
  // 表格示例：金额列右对齐，行内容全部来自字典（页面文案不写死）。
  const tableRows = [
    {
      id: "job-1",
      title: t(lang, "common.devUi.table.sample.job1"),
      worker: t(lang, "common.user.worker-1"),
      amountCents: 85000,
    },
    {
      id: "job-2",
      title: t(lang, "common.devUi.table.sample.job2"),
      worker: t(lang, "common.user.worker-2"),
      amountCents: 12050,
    },
  ];
  const tableColumns = [
    {
      key: "job",
      header: t(lang, "common.term.job"),
      render: (row: (typeof tableRows)[number]) => row.title,
    },
    {
      key: "worker",
      header: t(lang, "common.role.worker"),
      render: (row: (typeof tableRows)[number]) => row.worker,
    },
    {
      key: "amount",
      header: t(lang, "common.devUi.table.amount"),
      align: "right" as const,
      render: (row: (typeof tableRows)[number]) => (
        <Money cents={row.amountCents} lang={lang} />
      ),
    },
  ];
  // 时间线示例：Assignment 进行中——已抢单、已签到，还没提交完工凭证。
  const timelineItems = [
    {
      label: t(lang, "common.status.grabbed"),
      time: t(lang, "common.devUi.timeline.time.grabbed"),
      state: "done" as const,
    },
    {
      label: t(lang, "common.status.checkedIn"),
      time: t(lang, "common.devUi.timeline.time.checkedIn"),
      state: "current" as const,
    },
    {
      label: t(lang, "common.status.evidenceSubmitted"),
      state: "upcoming" as const,
    },
  ];

  return (
    <main className="mx-auto max-w-[1200px] p-4">
      <h1 className="text-2xl font-semibold">
        {t(lang, "common.devUi.title")}
      </h1>

      <Section title={t(lang, "common.devUi.section.buttons")}>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary">
            {t(lang, "common.devUi.sample.save")}
          </Button>
          <Button variant="secondary">
            {t(lang, "common.devUi.sample.cancel")}
          </Button>
          <Button variant="ghost">
            {t(lang, "common.devUi.sample.skip")}
          </Button>
          <Button variant="destructive">
            {t(lang, "common.devUi.sample.delete")}
          </Button>
          {/* accent 只给抢单（MASTER.md 第 7 节）。 */}
          <Button variant="accent">{t(lang, "common.term.grab")}</Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="md">{t(lang, "common.devUi.sample.save")}</Button>
          <Button size="lg">{t(lang, "common.devUi.sample.save")}</Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            loading
            loadingLabel={t(lang, "common.ui.loading")}
          >
            {t(lang, "common.devUi.sample.save")}
          </Button>
        </div>
      </Section>

      <Section title={t(lang, "common.devUi.section.cards")}>
        <div className="grid gap-4 md:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>{t(lang, "common.term.timeWindow")}</CardTitle>
              <Button variant="secondary">
                {t(lang, "common.devUi.sample.cancel")}
              </Button>
            </CardHeader>
            <p className="mt-1 text-sm text-muted-foreground">
              {t(lang, "common.devUi.card.note")}
            </p>
          </Card>
          <Card>
            <p className="text-sm text-muted-foreground">
              {t(lang, "common.devUi.card.note")}
            </p>
          </Card>
        </div>
      </Section>

      <Section title={t(lang, "common.devUi.section.icons")}>
        <div className="flex flex-wrap gap-x-6 gap-y-3">
          {/* 名字是代码标识符，不属于界面文案，不进字典。 */}
          {SHOW_ICONS.map((name) => {
            const Icon = icons[name];
            return (
              <div
                key={name}
                className="flex w-20 flex-col items-center gap-1.5"
              >
                <Icon size={20} />
                <span className="font-mono text-xs text-muted-foreground">
                  {name}
                </span>
              </div>
            );
          })}
        </div>
      </Section>

      <Section title={t(lang, "common.devUi.section.form")}>
        <div className="grid gap-4 md:grid-cols-2">
          <Field
            label={t(lang, "common.devUi.field.jobTitle")}
            help={t(lang, "common.devUi.field.jobTitle.help")}
          >
            {(control) => <Input {...control} />}
          </Field>
          <Field
            label={t(lang, "common.devUi.field.suburb")}
            error={t(lang, "common.devUi.field.suburb.error")}
          >
            {(control) => <Input {...control} />}
          </Field>
          <Field
            label={t(lang, "common.devUi.field.phone")}
            disabled
          >
            {(control) => <Input {...control} />}
          </Field>
          <Field label={t(lang, "common.term.jobPrice")}>
            {(control) => <MoneyInput {...control} />}
          </Field>
          <Field label={t(lang, "common.devUi.field.category")}>
            {(control) => (
              <Select {...control}>
                {ROLE_OPTIONS.map((role) => (
                  <option key={role} value={role}>
                    {t(lang, `common.role.${role}`)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <div className="md:col-span-2">
            <Field label={t(lang, "common.devUi.field.details")}>
              {(control) => <Textarea {...control} />}
            </Field>
          </div>
        </div>
      </Section>

      <Section title={t(lang, "common.devUi.section.status")}>
        <div className="flex flex-wrap gap-2">
          {BADGE_STATUSES.map((status) => (
            <StatusBadge
              key={status}
              status={status}
              label={t(lang, `common.status.${status}`)}
            />
          ))}
        </div>
      </Section>

      <Section title={t(lang, "common.devUi.section.money")}>
        <div className="grid gap-6 md:grid-cols-2">
          <div>
            <h3 className="mb-1 text-sm font-medium">
              {t(lang, "common.role.requester")}
            </h3>
            <PriceBreakdown
              audience="requester"
              jobPriceCents={85000}
              serviceFeeCents={8500}
              labels={priceLabels}
              lang={lang}
            />
          </div>
          <div>
            <h3 className="mb-1 text-sm font-medium">
              {t(lang, "common.role.worker")}
            </h3>
            <PriceBreakdown
              audience="worker"
              jobPriceCents={85000}
              labels={priceLabels}
              lang={lang}
            />
          </div>
        </div>
        <div className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
          <span className="text-muted-foreground">
            {t(lang, "common.term.jobPrice")}
            {t(lang, "common.punct.colon")}
            <Money cents={12050} lang={lang} />
          </span>
          <span className="text-muted-foreground">
            {t(lang, "common.term.payout")}
            {t(lang, "common.punct.colon")}
            <Money cents={85000} lang={lang} />
          </span>
        </div>
      </Section>

      <Section title={t(lang, "common.devUi.section.layout")}>
        <PageHeader
          title={t(lang, "common.devUi.pageHeader.title")}
          description={t(lang, "common.devUi.pageHeader.description")}
          actions={
            <Button>{t(lang, "common.devUi.pageHeader.action")}</Button>
          }
        />
        <div className="rounded-control border border-dashed border-border">
          <EmptyState
            icon={<icons.Briefcase size={24} />}
            title={t(lang, "common.devUi.empty.title")}
            description={t(lang, "common.devUi.empty.description")}
            action={
              <Button variant="secondary">
                {t(lang, "common.devUi.empty.action")}
              </Button>
            }
          />
        </div>
        <div className="flex flex-col gap-2">
          <Alert
            tone="info"
            title={t(lang, "common.devUi.alert.info.title")}
          >
            {t(lang, "common.devUi.alert.info.body")}
          </Alert>
          <Alert
            tone="success"
            title={t(lang, "common.devUi.alert.success.title")}
          >
            {t(lang, "common.devUi.alert.success.body")}
          </Alert>
          <Alert
            tone="warning"
            title={t(lang, "common.devUi.alert.warning.title")}
          >
            {t(lang, "common.devUi.alert.warning.body")}
          </Alert>
          <Alert
            tone="destructive"
            title={t(lang, "common.devUi.alert.destructive.title")}
          >
            {t(lang, "common.devUi.alert.destructive.body")}
          </Alert>
        </div>
      </Section>

      <Section title={t(lang, "common.devUi.section.timeline")}>
        <div className="max-w-64">
          <Timeline items={timelineItems} />
        </div>
      </Section>

      <Section title={t(lang, "common.devUi.section.table")}>
        <DataTable
          columns={tableColumns}
          rows={tableRows}
          getRowKey={(row) => row.id}
          empty={t(lang, "common.devUi.table.empty")}
        />
        <DataTable
          columns={tableColumns}
          rows={[]}
          getRowKey={(row) => row.id}
          empty={t(lang, "common.devUi.table.empty")}
        />
      </Section>

      <Section title={t(lang, "common.devUi.section.dialog")}>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => setDiscardOpen(true)}>
            {t(lang, "common.devUi.dialog.normal.trigger")}
          </Button>
          <Button variant="destructive" onClick={() => setCancelJobOpen(true)}>
            {t(lang, "common.devUi.dialog.money.trigger")}
          </Button>
        </div>
        <ConfirmDialog
          open={discardOpen}
          onOpenChange={setDiscardOpen}
          title={t(lang, "common.devUi.dialog.normal.title")}
          confirmLabel={t(lang, "common.devUi.dialog.normal.confirm")}
          cancelLabel={t(lang, "common.ui.cancel")}
          onConfirm={() => {}}
        >
          {t(lang, "common.devUi.dialog.normal.body")}
        </ConfirmDialog>
        {/* 涉及资金的确认（MASTER.md 第 7 节）：正文写明金额与对象，金额用 Money。 */}
        <ConfirmDialog
          open={cancelJobOpen}
          onOpenChange={setCancelJobOpen}
          tone="destructive"
          title={t(lang, "common.devUi.dialog.money.title")}
          confirmLabel={t(lang, "common.devUi.dialog.money.confirm")}
          cancelLabel={t(lang, "common.ui.cancel")}
          onConfirm={() => {}}
        >
          <p>{t(lang, "common.devUi.dialog.money.body")}</p>
          <p className="mt-2 font-semibold text-foreground">
            {t(lang, "common.user.requester-1")}
            {t(lang, "common.punct.colon")}
            <Money cents={12000} lang={lang} />
          </p>
        </ConfirmDialog>
      </Section>
    </main>
  );
}
