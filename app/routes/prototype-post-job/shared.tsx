// PROTOTYPE — 各方案共用的小部件（不共用布局）。
import { useEffect, useRef, useState } from "react";
import { useI18n } from "./i18n";
import {
  CATEGORIES,
  CONFIG,
  EQUIPMENT,
  type Category,
  type Computed,
  type EquipmentId,
  type PostJobForm,
  fakeTranslate,
} from "./model";
import {
  CategoryIcon,
  IconAlert,
  IconCard,
  IconCheck,
  IconCircleCheck,
  IconClock,
  IconInfo,
  IconLanguages,
  IconShield,
  IconX,
} from "./icons";

export type VariantProps = {
  form: PostJobForm;
  set: <K extends keyof PostJobForm>(key: K, value: PostJobForm[K]) => void;
  setForm: (f: PostJobForm) => void;
  c: Computed;
  onPublish: () => void;
};

/** "当前时间"只在客户端计算（首次渲染为 null，避免预渲染 / hydration 不一致），之后每 30 秒刷新。 */
export function useNow(intervalMs = 30_000) {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    const tick = () => setNow(new Date());
    tick();
    const id = window.setInterval(tick, intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

// ---- 基础样式 ----

export const inputCls =
  "block w-full min-h-11 rounded-md border border-border bg-card px-3 py-2 text-base text-foreground placeholder:text-muted-foreground/80 transition-colors duration-150 hover:border-muted-foreground/50 focus:border-primary aria-[invalid=true]:border-destructive";

export const labelCls = "mb-1.5 block text-body font-medium text-foreground";
export const helpCls = "mt-1.5 text-sm text-muted-foreground";
export const cardCls = "rounded-lg border border-border bg-card";

const btnBase =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-md px-4 text-body font-medium transition-colors duration-150 disabled:cursor-not-allowed";
export const btn = {
  primary: `${btnBase} bg-primary text-on-primary hover:bg-primary/90 disabled:bg-muted disabled:text-muted-foreground`,
  secondary: `${btnBase} border border-border bg-card text-foreground hover:bg-muted disabled:text-muted-foreground`,
  ghost: `${btnBase} text-primary hover:bg-muted`,
  // accent 只用于"付款并发布"
  accent: `${btnBase} bg-accent font-semibold text-on-accent hover:bg-accent/90 disabled:bg-muted disabled:text-muted-foreground`,
};

// ---- 表单字段 ----

type A11y = { id: string; "aria-describedby": string; "aria-invalid": boolean };

/** 可见 label + 帮助文字 + 就近错误。失焦后（或 showError）才显示错误。 */
export function Field({
  id,
  label,
  help,
  error,
  showError = false,
  group = false,
  children,
}: {
  id: string;
  label: React.ReactNode;
  help?: React.ReactNode;
  error?: string;
  showError?: boolean;
  group?: boolean;
  children: (a: A11y) => React.ReactNode;
}) {
  const [touched, setTouched] = useState(false);
  const visible = !!error && (touched || showError);
  const a: A11y = { id, "aria-describedby": `${id}-help ${id}-error`, "aria-invalid": visible };
  const body = (
    <>
      {children(a)}
      {help && !visible && (
        <p id={`${id}-help`} className={helpCls}>
          {help}
        </p>
      )}
      {visible && (
        <p id={`${id}-error`} className="mt-1.5 flex items-start gap-1.5 text-sm text-destructive">
          <IconAlert size={16} className="mt-0.5 shrink-0" />
          {error}
        </p>
      )}
    </>
  );
  if (group) {
    return (
      <fieldset onBlur={() => setTouched(true)} aria-describedby={a["aria-describedby"]}>
        <legend className={labelCls}>{label}</legend>
        {body}
      </fieldset>
    );
  }
  return (
    <div onBlur={() => setTouched(true)}>
      <label htmlFor={id} className={labelCls}>
        {label}
      </label>
      {body}
    </div>
  );
}

export function PriceInput({ a, value, onChange, large = false }: { a: A11y; value: string; onChange: (v: string) => void; large?: boolean }) {
  return (
    <div className="relative">
      <span className={`pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground ${large ? "text-2xl" : "text-base"}`}>$</span>
      <input
        {...a}
        inputMode="decimal"
        autoComplete="off"
        className={`${inputCls} tabular-nums ${large ? "min-h-14 pl-8 text-2xl font-semibold" : "pl-7"}`}
        placeholder="0"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

export function TimeWindowFields({ form, set, c, startLabel, endLabel }: Pick<VariantProps, "form" | "set" | "c"> & { startLabel?: string; endLabel?: string }) {
  const { t, dateTime } = useI18n();
  const minStr = toInput(c.now);
  const maxStr = toInput(c.latestStart);
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field
        id="time-start"
        label={startLabel ?? t("field.timeStart")}
        help={t("help.timeStart", { date: dateTime(c.latestStart), days: CONFIG.maxDaysAhead })}
        error={c.errors.timeStart && t(c.errors.timeStart, { date: dateTime(c.latestStart), days: CONFIG.maxDaysAhead })}
        showError
      >
        {(a) => (
          <input {...a} type="datetime-local" min={minStr} max={maxStr} className={inputCls} value={form.timeStart} onChange={(e) => set("timeStart", e.target.value)} />
        )}
      </Field>
      <Field id="time-end" label={endLabel ?? t("field.timeEnd")} error={c.errors.timeEnd && t(c.errors.timeEnd)} showError>
        {(a) => (
          <input {...a} type="datetime-local" min={form.timeStart || minStr} className={inputCls} value={form.timeEnd} onChange={(e) => set("timeEnd", e.target.value)} />
        )}
      </Field>
    </div>
  );
}

function toInput(d: Date) {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function EquipmentPicker({ value, onChange }: { value: EquipmentId[]; onChange: (v: EquipmentId[]) => void }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap gap-2">
      {EQUIPMENT.map((e) => {
        const on = value.includes(e.id);
        return (
          <button
            type="button"
            key={e.id}
            aria-pressed={on}
            onClick={() => onChange(on ? value.filter((x) => x !== e.id) : [...value, e.id])}
            className={`inline-flex min-h-11 items-center gap-1.5 rounded-md border px-3.5 text-body transition-colors duration-150 ${
              on ? "border-primary bg-primary text-on-primary" : "border-border bg-card text-foreground hover:bg-muted"
            }`}
          >
            {on && <IconCheck size={16} />}
            {t(`eq.${e.id}`)}
          </button>
        );
      })}
    </div>
  );
}

export function CategorySelect({ a, value, onChange }: { a: A11y; value: string | null; onChange: (v: Category["id"] | null) => void }) {
  const { t } = useI18n();
  return (
    <select {...a} className={inputCls} value={value ?? ""} onChange={(e) => onChange((e.target.value || null) as Category["id"] | null)}>
      <option value="">{t("cat.choose")}</option>
      {CATEGORIES.map((cat) => (
        <option key={cat.id} value={cat.id}>
          {t(`cat.${cat.id}.name`)} — {t(`cat.${cat.id}.blurb`)}
        </option>
      ))}
    </select>
  );
}

export function WarrantyBadge({ cat }: { cat: Category }) {
  const { t } = useI18n();
  return (
    <span className="inline-flex items-center gap-1 rounded border border-border bg-muted px-2 py-0.5 text-sm whitespace-nowrap text-muted-foreground">
      <IconShield size={14} />
      {cat.warrantyDays > 0 ? t("warranty.badge", { n: cat.warrantyDays }) : t("warranty.badgeNone")}
    </span>
  );
}

export function CategoryChip({ cat }: { cat: Category }) {
  const { t } = useI18n();
  return (
    <span className="inline-flex items-center gap-2 font-semibold text-foreground">
      <CategoryIcon id={cat.id} size={20} className="text-primary" />
      {t(`cat.${cat.id}.name`)}
    </span>
  );
}

// ---- Price Guide ----

/** 区间条：阴影为参考区间，竖线为中位，圆点为当前出价 */
export function PriceGuideBar({ c, tall = false }: { c: Computed; tall?: boolean }) {
  const { t, moneyShort } = useI18n();
  const g = c.guide;
  if (!g) return null;
  const min = Math.round(g.lowCents * 0.5);
  const max = Math.round(g.highCents * 1.35);
  const pct = (v: number) => Math.min(100, Math.max(0, ((v - min) / (max - min)) * 100));
  const p = c.priceCents;
  const marker = p == null ? "" : p < g.lowCents ? "bg-warning" : p > g.highCents ? "bg-secondary" : "bg-success";
  return (
    <div className="select-none" aria-hidden="true">
      <div className="relative mb-1 h-5 text-sm">
        <span className="absolute -translate-x-1/2 font-medium whitespace-nowrap text-primary" style={{ left: `${pct(g.medianCents)}%` }}>
          {t("guide.median")} {moneyShort(g.medianCents)}
        </span>
      </div>
      <div className={`relative w-full rounded-full bg-muted ${tall ? "h-3" : "h-2"}`}>
        <div className="absolute inset-y-0 rounded-full bg-primary/20" style={{ left: `${pct(g.lowCents)}%`, width: `${pct(g.highCents) - pct(g.lowCents)}%` }} />
        <div className="absolute -inset-y-1 w-0.5 bg-primary" style={{ left: `${pct(g.medianCents)}%` }} />
        {p != null && (
          <div
            className={`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-card shadow transition-[left] duration-200 ${tall ? "h-5 w-5" : "h-4 w-4"} ${marker}`}
            style={{ left: `${pct(p)}%` }}
          />
        )}
      </div>
      <div className="relative mt-1.5 h-5 text-sm text-muted-foreground tabular-nums">
        <span className="absolute -translate-x-1/2" style={{ left: `${pct(g.lowCents)}%` }}>
          {moneyShort(g.lowCents)}
        </span>
        <span className="absolute -translate-x-1/2" style={{ left: `${pct(g.highCents)}%` }}>
          {moneyShort(g.highCents)}
        </span>
      </div>
    </div>
  );
}

export function useGuideBasis(c: Computed) {
  const { t, money } = useI18n();
  const g = c.guide;
  if (!g) return "";
  const base = t(`guide.basis.${g.basis}`, { n: g.dealCount });
  return g.bumpCents > 0 ? `${base}${t("guide.bump", { amount: money(g.bumpCents) })}` : base;
}

/** 实时出价提示：随输入变化，偏低时写出具体百分比，并说明可以照常发布 */
export function PriceHint({ c, onRaise, showWithin = true }: { c: Computed; onRaise?: (cents: number) => void; showWithin?: boolean }) {
  const { t, money, dateTime } = useI18n();
  const g = c.guide;
  const p = c.position;
  let content: React.ReactNode = null;
  if (g && (p.kind === "below" || p.kind === "far-below")) {
    const strong = p.kind === "far-below";
    content = (
      <div className={`rounded-md border p-3 sm:p-4 ${strong ? "border-warning bg-warning/10" : "border-warning/40 bg-warning/5"}`}>
        <p className="flex items-start gap-2 font-medium text-warning">
          <IconAlert size={18} className="mt-0.5 shrink-0" />
          <span>{t("hint.below.title", { pct: p.pctBelowLow, low: money(g.lowCents) })}</span>
        </p>
        <p className="mt-1 pl-[26px] text-body text-foreground">
          {t("hint.below.body", { start: c.schedule.stages[2].to ? dateTime(c.schedule.stages[2].to) : "—" })}
        </p>
        {onRaise && (
          <div className="mt-2 pl-[26px]">
            <button type="button" className={btn.secondary} onClick={() => onRaise(g.lowCents)}>
              {t("hint.raiseTo", { amount: money(g.lowCents) })}
            </button>
          </div>
        )}
      </div>
    );
  } else if (g && p.kind === "above") {
    content = (
      <p className="flex items-start gap-2 text-body text-muted-foreground">
        <IconInfo size={18} className="mt-0.5 shrink-0 text-primary" />
        {t("hint.above", { pct: p.pctAboveHigh, high: money(g.highCents) })}
      </p>
    );
  } else if (g && showWithin && (p.kind === "within-low" || p.kind === "within-high")) {
    content = (
      <p className="flex items-start gap-2 text-body text-success">
        <IconCircleCheck size={18} className="mt-0.5 shrink-0" />
        {p.kind === "within-low" ? t("hint.withinLow", { median: money(g.medianCents) }) : t("hint.withinHigh")}
      </p>
    );
  }
  return (
    <div aria-live="polite" aria-atomic="true">
      {content}
    </div>
  );
}

/** 确认页的二选一：提高价格 / 按原价发布 */
export function LowPriceDecision({
  c,
  decision,
  onKeep,
  onRaise,
}: {
  c: Computed;
  decision: "keep" | null;
  onKeep: () => void;
  onRaise: (cents: number) => void;
}) {
  const { t, money } = useI18n();
  const g = c.guide;
  if (!g || !c.isLow || (c.position.kind !== "below" && c.position.kind !== "far-below")) return null;
  const pct = c.position.pctBelowLow;
  return (
    <div className="rounded-lg border border-warning bg-warning/5 p-4">
      <p className="flex items-start gap-2 font-semibold text-warning">
        <IconAlert size={18} className="mt-0.5 shrink-0" />
        {t("decide.title", { price: money(c.priceCents), pct, low: money(g.lowCents), high: money(g.highCents) })}
      </p>
      <p className="mt-1 text-body text-foreground">{t("decide.body")}</p>
      <div role="radiogroup" aria-label={t("decide.groupLabel")} className="mt-3 grid gap-2 sm:grid-cols-2">
        <button type="button" role="radio" aria-checked={false} onClick={() => onRaise(g.lowCents)} className={`${btn.secondary} justify-start text-left`}>
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 border-muted-foreground" />
          {t("decide.raise", { amount: money(g.lowCents) })}
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={decision === "keep"}
          onClick={onKeep}
          className={`${btn.secondary} justify-start text-left ${decision === "keep" ? "border-primary ring-1 ring-primary" : ""}`}
        >
          <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${decision === "keep" ? "border-primary bg-primary text-on-primary" : "border-muted-foreground"}`}>
            {decision === "keep" && <IconCheck size={12} />}
          </span>
          {t("decide.keep", { amount: money(c.priceCents) })}
        </button>
      </div>
    </div>
  );
}

// ---- 付款与规则说明 ----

export function PaymentBreakdown({ c, title }: { c: Computed; title?: string }) {
  const { t, money } = useI18n();
  return (
    <div>
      {title && <h3 className="mb-3 text-body font-semibold text-foreground">{title}</h3>}
      <dl className="space-y-3 text-body">
        <div className="flex items-start justify-between gap-4">
          <dt>
            <span className="block text-foreground">{t("pay.jobPrice")}</span>
            <span className="block text-sm text-muted-foreground">{t("pay.jobPriceNote")}</span>
          </dt>
          <dd className="font-medium tabular-nums">{money(c.priceCents)}</dd>
        </div>
        <div className="flex items-start justify-between gap-4">
          <dt>
            <span className="block text-foreground">{t("pay.serviceFee")}</span>
            <span className="block text-sm text-muted-foreground">{t("pay.serviceFeeNote", { pct: CONFIG.serviceFeeBps / 100, fixed: money(CONFIG.serviceFeeFixedCents) })}</span>
          </dt>
          <dd className="font-medium tabular-nums">{money(c.feeCents)}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-4 border-t border-border pt-3">
          <dt className="font-semibold text-foreground">{t("pay.total")}</dt>
          <dd className="text-xl font-semibold tabular-nums">{money(c.totalCents)}</dd>
        </div>
      </dl>
      <PaymentMethodLine c={c} />
    </div>
  );
}

export function PaymentMethodLine({ c }: { c: Computed }) {
  const { t } = useI18n();
  const id = c.identity;
  return (
    <p className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
      <IconCard size={16} />
      <span>
        {id.card.brand} •••• {id.card.last4}
      </span>
      {id.kind === "member" && (
        <span className="rounded border border-border bg-muted px-1.5 text-foreground">{t("pay.orgShared", { org: id.organizationName ?? "" })}</span>
      )}
    </p>
  );
}

export function WarrantyNote({ cat }: { cat: Category }) {
  const { t } = useI18n();
  const name = t(`cat.${cat.id}.name`);
  return (
    <div className="flex items-start gap-3">
      <IconShield size={20} className="mt-0.5 shrink-0 text-primary" />
      <div className="text-body">
        <p className="font-medium text-foreground">
          {cat.warrantyDays > 0 ? t("warranty.title", { name, n: cat.warrantyDays }) : t("warranty.titleNone", { name })}
        </p>
        <p className="mt-0.5 text-muted-foreground">{cat.warrantyDays > 0 ? t("warranty.body") : t("warranty.bodyNone")}</p>
      </div>
    </div>
  );
}

export function AcceptanceNote() {
  const { t } = useI18n();
  return (
    <div className="flex items-start gap-3">
      <IconClock size={20} className="mt-0.5 shrink-0 text-primary" />
      <div className="text-body">
        <p className="font-medium text-foreground">{t("accept.title", { h: CONFIG.autoAcceptanceHours })}</p>
        <p className="mt-0.5 text-muted-foreground">{t("accept.body", { h: CONFIG.autoAcceptanceHours })}</p>
      </div>
    </div>
  );
}

// ---- 开放阶段 ----

export function PublicAtLine({ c }: { c: Computed }) {
  const { t, time, duration } = useI18n();
  const s = c.schedule;
  return (
    <p className="text-body text-foreground">
      <span className="text-muted-foreground">{t("open.expected")} </span>
      <strong className="font-semibold tabular-nums">
        {s.minutesUntilPublic <= 0 ? t("open.immediately") : t("open.at", { time: time(s.publicAt), after: duration(s.minutesUntilPublic) })}
      </strong>
    </p>
  );
}

export function OpeningTimeline({ c }: { c: Computed }) {
  const { t, time, dateTime, duration } = useI18n();
  const s = c.schedule;
  return (
    <div className="space-y-3">
      <PublicAtLine c={c} />
      <ol className="relative space-y-3 border-l-2 border-border pl-5">
        {s.stages.map((st) => (
          <li key={st.key} className={st.skipped ? "text-muted-foreground" : ""}>
            <span
              className={`absolute -left-[7px] mt-1.5 h-3 w-3 rounded-full border-2 ${st.skipped ? "border-border bg-card" : "border-primary bg-primary"}`}
              aria-hidden="true"
            />
            <p className={`text-body font-medium ${st.skipped ? "line-through decoration-1" : "text-foreground"}`}>
              {t(`stage.${st.key}`)}
              {st.minutes != null && st.minutes > 0 && <span className="ml-1 font-normal text-muted-foreground">· {duration(st.minutes)}</span>}
            </p>
            <p className="text-sm text-muted-foreground tabular-nums">
              {st.skipped
                ? t(`skip.${st.skipped}`)
                : st.key === "public"
                  ? t("stage.publicRange", { from: time(st.from), to: st.to ? dateTime(st.to) : "—" })
                  : `${time(st.from)} – ${st.to ? time(st.to) : "—"}${st.key === "priority" ? ` · ${t("stage.priorityWho")}` : ""}`}
            </p>
          </li>
        ))}
      </ol>
      {s.compressed && <p className="text-sm text-warning">{t("open.compressed")}</p>}
      {s.directPublic && <p className="text-sm text-warning">{t("open.direct")}</p>}
    </div>
  );
}

// ---- 确认付款弹窗（方案 A、C 用；方案 B 的确认是向导最后一步） ----

export function Dialog({ title, onClose, children, footer }: { title: string; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closeRef.current();
    window.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      prev?.focus?.();
    };
  }, []);
  return (
    <div className="fixed inset-0 z-[60] flex items-end justify-center bg-foreground/50 sm:items-center sm:p-4" onClick={onClose}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby="dialog-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[92dvh] w-full max-w-lg flex-col rounded-t-xl bg-card shadow-xl outline-none sm:rounded-xl"
      >
        <div className="flex items-center justify-between gap-4 border-b border-border px-5 py-3">
          <h2 id="dialog-title" className="text-lg font-semibold text-foreground">
            {title}
          </h2>
          <button type="button" onClick={onClose} className={`${btn.ghost} -mr-2 w-11 px-0 text-muted-foreground`} aria-label={t("common.close")}>
            <IconX size={20} />
          </button>
        </div>
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-5">{children}</div>
        {footer && <div className="border-t border-border px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
}

export function ConfirmPaymentDialog({ c, set, onClose, onConfirm }: { c: Computed; set: VariantProps["set"]; onClose: () => void; onConfirm: () => void }) {
  const { t, money } = useI18n();
  const [decision, setDecision] = useState<"keep" | null>(null);
  const cat = c.category;
  const ready = c.canPublish && (!c.isLow || decision === "keep");
  return (
    <Dialog
      title={t("confirm.title")}
      onClose={onClose}
      footer={
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button type="button" className={btn.secondary} onClick={onClose}>
            {t("confirm.back")}
          </button>
          <button type="button" className={btn.accent} disabled={!ready} onClick={onConfirm}>
            {t("cta.payAndPublish", { amount: money(c.totalCents) })}
          </button>
        </div>
      }
    >
      <LowPriceDecision
        c={c}
        decision={decision}
        onKeep={() => setDecision("keep")}
        onRaise={(cents) => {
          set("priceDollars", String(cents / 100));
          setDecision(null);
        }}
      />
      <PaymentBreakdown c={c} />
      <div className="space-y-4 border-t border-border pt-5">
        {cat && <WarrantyNote cat={cat} />}
        <AcceptanceNote />
      </div>
      <div className="border-t border-border pt-5">
        <PublicAtLine c={c} />
      </div>
    </Dialog>
  );
}

/** 发布成功后的假结果（不接后端） */
export function PublishedNotice({ c, onReset }: { c: Computed; onReset: () => void }) {
  const { t, money } = useI18n();
  return (
    <Dialog
      title={t("published.title")}
      onClose={onReset}
      footer={
        <div className="flex justify-end">
          <button type="button" onClick={onReset} className={btn.primary}>
            {t("common.close")}
          </button>
        </div>
      }
    >
      <p className="flex items-start gap-2 text-body text-foreground">
        <IconCircleCheck size={20} className="mt-0.5 shrink-0 text-success" />
        {t("published.body", {
          card: `${c.identity.card.brand} •••• ${c.identity.card.last4}`,
          total: money(c.totalCents),
          price: money(c.priceCents),
          fee: money(c.feeCents),
        })}
      </p>
      <OpeningTimeline c={c} />
    </Dialog>
  );
}

/** "还差"：列出尚未完成的字段 */
export function MissingList({ c }: { c: Computed }) {
  const { t, lang } = useI18n();
  if (c.missing.length === 0) return null;
  const names = c.missing.map((k) => (k === "field.address" && c.category?.isDelivery ? t("field.dropoff") : t(k)));
  return (
    <p className="text-sm text-muted-foreground">
      {t("common.missing")} {names.join(lang === "zh" ? "、" : ", ")}
    </p>
  );
}

/** 机器翻译示意：Worker 会看到译文，并可随时查看原文 */
export function TranslationNote({ tr }: { tr: ReturnType<typeof fakeTranslate> }) {
  const { t } = useI18n();
  if (!tr) return null;
  return (
    <div className="rounded-md bg-muted px-3 py-2.5 text-sm text-muted-foreground">
      <p className="flex items-center gap-1.5 font-medium text-foreground">
        <IconLanguages size={16} className="text-primary" />
        {t("tr.detected", { source: t(`lang.${tr.source}`), target: t(`lang.${tr.target}`) })}
      </p>
      <p className="mt-1 break-words">
        [{t("tr.sample")}] {tr.excerpt}
      </p>
    </div>
  );
}
