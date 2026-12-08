// /dev/ui：组件展示页，列出 app/ui 基础组件的 variant / 状态（含上一片的
// Button、Card、图标），供开发时对照 MASTER.md 与 preview.html 检查视觉。
// 只在开发环境可见：loader 第一行 requireDev()，生产构建下 404（#5 决定 4）。
// 文案全部走字典；示例金额是任意展示值（Service Fee 费率未定，ADR 0004）。
import type { Route } from "./+types/dev.ui";

import { getDevSession, requireDev } from "../dev-session.server";
import { t } from "../i18n";
import { Button } from "../ui/button";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { Field, Input, Select, Textarea } from "../ui/field";
import * as icons from "../ui/icons";
import { Money } from "../ui/money";
import { MoneyInput } from "../ui/money-input";
import { PriceBreakdown } from "../ui/price-breakdown";
import { StatusBadge, type BadgeStatus } from "../ui/status-badge";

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
  // 价格拆分的三个标签在两版里复用；Job 价格 / Service Fee 用术语键（ADR 0004）。
  const priceLabels = {
    jobPrice: t(lang, "common.term.jobPrice"),
    serviceFee: t(lang, "common.term.serviceFee"),
    total: t(lang, "common.price.total"),
  };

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
    </main>
  );
}
