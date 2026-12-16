// /dev/ui：组件展示页，列出 app/ui 基础组件的 variant / 状态（含 Button、Card、
// 图标、表单、金额与这一片的 Timeline、PageHeader、EmptyState、Alert、DataTable、
// 确认 Dialog），供开发时对照 MASTER.md 与 preview.html 检查视觉。
// 只在开发环境可见：loader 第一行 requireDev()，生产构建下 404（#5 决定 4）。
// 语言取自 getLang（用户偏好 / lang cookie，#76），不再读开发会话。
// 文案全部走字典；示例金额是任意展示值（Service Fee 费率未定，ADR 0004）。
import { useState } from "react";
import type { Route } from "./+types/dev.ui";

import { requireDev } from "../dev-guard.server";
import { t } from "../i18n";
import { getLang } from "../i18n/lang.server";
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
import { OperatorShell } from "../ui/shell-operator";
import { RequesterShell } from "../ui/shell-requester";
import { WorkerShell } from "../ui/shell-worker";
import { PageHeader } from "../ui/page-header";
import { PriceBreakdown } from "../ui/price-breakdown";
import { StatusBadge, type CommonBadgeStatus } from "../ui/status-badge";
import { Timeline } from "../ui/timeline";

// 11 个状态全摆出来，顺序按流转（MASTER.md 第 8 节）：accepted 之后是
// 打款结果（paidOut / pendingPayment / paymentFailed），再是取消 / 过期 /
// 被打回。后三种 Job 侧状态（expired、pendingPayment、paymentFailed）
// 是 #1415 补的。
// 资金状态徽章（funds*，#1706）不在这里展示：文案在 worker.earnings.*
// 里、只有收入页用，回落键的类型由 CommonBadgeStatus 收窄。
const BADGE_STATUSES: CommonBadgeStatus[] = [
  "open",
  "grabbed",
  "checkedIn",
  "evidenceSubmitted",
  "accepted",
  "paidOut",
  "pendingPayment",
  "paymentFailed",
  "cancelled",
  "expired",
  "rejected",
];

const ROLE_OPTIONS = ["requester", "worker", "operator"] as const;

// 外壳预览里图标按钮（语言 / 通知）的样式：44px、语义 token。
const ICON_BUTTON_CLASS =
  "flex h-11 w-11 cursor-pointer items-center justify-center rounded-control text-muted-foreground hover:bg-muted";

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

  return { lang: await getLang(request) };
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
  // 三套外壳的导航：目标页面尚未实现，统一不给 to（渲染为禁用项，#57 决定）。
  const workerNav = [
    {
      key: "jobs",
      label: t(lang, "common.nav.worker.jobs"),
      icon: icons.Briefcase,
    },
    {
      key: "assignments",
      label: t(lang, "common.nav.worker.assignments"),
      icon: icons.ClipboardList,
    },
    {
      key: "earnings",
      label: t(lang, "common.nav.worker.earnings"),
      icon: icons.Wallet,
    },
    { key: "me", label: t(lang, "common.nav.worker.me"), icon: icons.User },
  ];
  const requesterNav = [
    {
      key: "myJobs",
      label: t(lang, "common.nav.requester.myJobs"),
      icon: icons.ClipboardList,
    },
    {
      key: "postJob",
      label: t(lang, "common.nav.requester.postJob"),
      icon: icons.Plus,
    },
    {
      key: "favorites",
      label: t(lang, "common.nav.requester.favorites"),
      icon: icons.Star,
    },
    {
      key: "billing",
      label: t(lang, "common.nav.requester.billing"),
      icon: icons.Receipt,
    },
  ];
  // 手机底栏与 PC 导航是同一屏幕的两套入口，用相同 key 让 activeKey 同时高亮。
  const requesterMobileNav = [
    {
      key: "myJobs",
      label: t(lang, "common.nav.requesterMobile.jobs"),
      icon: icons.ClipboardList,
    },
    {
      key: "post",
      label: t(lang, "common.nav.requesterMobile.post"),
      icon: icons.Plus,
    },
    {
      key: "favorites",
      label: t(lang, "common.nav.requesterMobile.favorites"),
      icon: icons.Star,
    },
    {
      key: "me",
      label: t(lang, "common.nav.requesterMobile.me"),
      icon: icons.User,
    },
  ];
  // Operator 的 8 项按 MASTER.md 第 6 节（preview.html 多出的「账本 Ledger」不加）。
  const operatorNav = [
    {
      key: "overview",
      label: t(lang, "common.nav.operator.overview"),
      icon: icons.LayoutDashboard,
    },
    {
      key: "jobs",
      label: t(lang, "common.nav.operator.jobs"),
      icon: icons.Briefcase,
    },
    {
      key: "assignments",
      label: t(lang, "common.nav.operator.assignments"),
      icon: icons.ClipboardList,
    },
    {
      key: "disputes",
      label: t(lang, "common.nav.operator.disputes"),
      icon: icons.Scale,
    },
    {
      key: "credentials",
      label: t(lang, "common.nav.operator.credentials"),
      icon: icons.ShieldCheck,
    },
    {
      key: "payouts",
      label: t(lang, "common.nav.operator.payouts"),
      icon: icons.Banknote,
    },
    {
      key: "config",
      label: t(lang, "common.nav.operator.config"),
      icon: icons.Settings,
    },
    {
      key: "users",
      label: t(lang, "common.nav.operator.users"),
      icon: icons.Users,
    },
  ];
  const shellsSample = t(lang, "common.devUi.shells.sampleContent");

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

      <Section title={t(lang, "common.devUi.section.shells")}>
        {/* Worker 与 Requester 窄预览都是手机比例，放一行；预览框固定高度 + overflow
            隐藏，外壳的底部标签栏贴预览框底，不会 fixed 到整页。 */}
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <p className="mb-2 text-sm font-medium">
              {t(lang, "common.role.worker")}
            </p>
            <div className="relative h-[640px] max-w-[390px] overflow-hidden rounded-card border border-border bg-background">
              <WorkerShell
                title={t(lang, "common.devUi.shells.workerTitle")}
                nav={workerNav}
                activeKey="jobs"
                navLabel={t(lang, "common.devUi.shells.workerNavLabel")}
                headerActions={
                  <>
                    <button
                      type="button"
                      aria-label={t(lang, "common.ui.language")}
                      className={ICON_BUTTON_CLASS}
                    >
                      <icons.Globe size={20} />
                    </button>
                    <button
                      type="button"
                      aria-label={t(lang, "common.ui.notifications")}
                      className={ICON_BUTTON_CLASS}
                    >
                      <icons.Bell size={20} />
                    </button>
                  </>
                }
              >
                <Card>
                  <CardHeader>
                    <CardTitle>
                      {t(lang, "common.devUi.table.sample.job1")}
                    </CardTitle>
                    <span className="text-base font-semibold tabular-nums">
                      <Money cents={85000} lang={lang} />
                    </span>
                  </CardHeader>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {shellsSample}
                  </p>
                </Card>
              </WorkerShell>
            </div>
          </div>
          <div>
            <p className="mb-2 text-sm font-medium">
              {t(lang, "common.devUi.shells.narrowCaption")}
            </p>
            <div className="relative h-[640px] max-w-[390px] overflow-hidden rounded-card border border-border bg-background">
              <RequesterShell
                nav={requesterNav}
                mobileNav={requesterMobileNav}
                activeKey="myJobs"
                postJobLabel={t(lang, "common.nav.requester.postJob")}
                userMenuLabel={t(lang, "common.ui.userMenu")}
                navLabel={t(lang, "common.devUi.shells.requesterNavLabel")}
                mobileNavLabel={t(
                  lang,
                  "common.devUi.shells.requesterMobileNavLabel",
                )}
                layout="mobile"
              >
                <p className="text-sm text-muted-foreground">{shellsSample}</p>
              </RequesterShell>
            </div>
          </div>
        </div>
        <div>
          <p className="mb-2 text-sm font-medium">
            {t(lang, "common.role.requester")}
          </p>
          <div className="relative h-[640px] overflow-hidden rounded-card border border-border bg-background">
            <RequesterShell
              nav={requesterNav}
              mobileNav={requesterMobileNav}
              activeKey="myJobs"
              postJobLabel={t(lang, "common.nav.requester.postJob")}
              userMenuLabel={t(lang, "common.ui.userMenu")}
              navLabel={t(lang, "common.devUi.shells.requesterNavLabel")}
              mobileNavLabel={t(
                lang,
                "common.devUi.shells.requesterMobileNavLabel",
              )}
            >
              <PageHeader
                title={t(lang, "common.devUi.pageHeader.title")}
                description={t(lang, "common.devUi.pageHeader.description")}
                actions={
                  <Button>
                    {t(lang, "common.devUi.pageHeader.action")}
                  </Button>
                }
              />
              <p className="mt-4 text-sm text-muted-foreground">{shellsSample}</p>
            </RequesterShell>
          </div>
        </div>
        <div>
          <p className="mb-2 text-sm font-medium">
            {t(lang, "common.role.operator")}
          </p>
          <div className="relative h-[640px] overflow-hidden rounded-card border border-border bg-background">
            <OperatorShell
              nav={operatorNav}
              activeKey="payouts"
              operatorName={t(lang, "common.devUi.shells.operatorName")}
              permissionLabel={t(lang, "common.operator.permission.finance")}
              collapseLabel={t(lang, "common.ui.collapseSidebar")}
              expandLabel={t(lang, "common.ui.expandSidebar")}
              navLabel={t(lang, "common.devUi.shells.operatorNavLabel")}
            >
              <PageHeader
                title={t(lang, "common.nav.operator.payouts")}
                description={shellsSample}
              />
            </OperatorShell>
          </div>
        </div>
      </Section>
    </main>
  );
}
