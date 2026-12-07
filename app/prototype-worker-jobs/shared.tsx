// PROTOTYPE — 各方案共用的小部件和样式（只共享文案块与基础样式，不共享布局）。
import { useState, type ReactNode } from "react";
import {
  CATEGORIES,
  CREDENTIALS,
  EQUIPMENT,
  RELIABILITY_RESTRICT,
  minutesUntil,
  reliabilityLevel,
  mmss,
  money,
  type Blocker,
  type CategoryKey,
  type EvaluatedJob,
  type Job,
  type JobStatus,
  type Lang,
  type PhaseKey,
  type Warning,
  type WorkerState,
} from "./data";
import { useI18n, type T } from "./i18n";
import { Icon, type IconName } from "./icons";

export type VariantProps = {
  data: EvaluatedJob[];
  worker: WorkerState;
  setWorker: (fn: (w: WorkerState) => WorkerState) => void;
  simSec: number;
  grab: (jobId: string) => "ok" | "taken";
  statuses: Record<string, JobStatus>;
};

/* ---------- 基础样式（只用语义 token） ---------- */

const BTN_BASE =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-xl px-4 font-semibold transition-colors duration-200 disabled:cursor-not-allowed";
/** 抢单：唯一使用 accent 的地方。白字在 accent 上只有 3.6:1，所以文字必须 ≥20px 粗体（大字号标准 3:1）。 */
export const BTN_GRAB = `${BTN_BASE} bg-accent text-on-accent text-xl font-bold hover:brightness-95 active:brightness-90`;
export const BTN_PRIMARY = `${BTN_BASE} bg-primary text-on-primary text-base hover:brightness-110`;
export const BTN_SECONDARY = `${BTN_BASE} border border-border bg-card text-foreground text-base hover:bg-muted`;
export const BTN_DISABLED = `${BTN_BASE} bg-muted text-muted-foreground text-base`;
export const BTN_GHOST = `${BTN_BASE} text-primary text-base hover:bg-muted`;
export const ICON_BTN =
  "inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-foreground transition-colors duration-200 hover:bg-muted";

/* ---------- 文案辅助 ---------- */

const CATEGORY_ICON: Record<CategoryKey, IconName> = {
  delivery: "truck",
  moving: "package",
  cleaning: "sparkles",
  handyman: "wrench",
  plumbing: "droplet",
  electrical: "zap",
};

export function CategoryIcon({ category, size = 18, className }: { category: CategoryKey; size?: number; className?: string }) {
  return <Icon name={CATEGORY_ICON[category]} size={size} className={className} />;
}

export function catName(c: CategoryKey, lang: Lang) {
  return CATEGORIES[c].name[lang];
}

export function joinList(items: string[], t: T) {
  return items.join(t("list.sep"));
}

export function equipmentText(job: Job, lang: Lang) {
  return job.equipment.map((e) => EQUIPMENT[e][lang]).join(" + ");
}

export function locationText(job: Job) {
  return job.delivery ? `${job.delivery.pickupSuburb} → ${job.delivery.dropoffSuburb}` : job.suburb;
}

/** Grab 前可见的质保说明（spec 第 43 条） */
export function warrantyLine(job: Job, t: T) {
  const d = CATEGORIES[job.category].warrantyDays;
  return d > 0 ? t("warranty.days", { days: d }) : t("warranty.none");
}

export function phaseName(p: PhaseKey, t: T) {
  return t(`phase.${p}` as const);
}

export function blockerText(b: Blocker, t: T, lang: Lang): { title: string; detail: string } {
  switch (b.code) {
    case "ban":
      return { title: t("blocker.ban.title"), detail: t("blocker.ban.detail") };
    case "credential":
      return {
        title: t("blocker.credential.title", { list: joinList(b.missing.map((c) => CREDENTIALS[c][lang]), t) }),
        detail: t("blocker.credential.detail"),
      };
    case "reliability":
      return {
        title: t("blocker.reliability.title", { score: b.score }),
        detail: t("blocker.reliability.detail", { min: RELIABILITY_RESTRICT }),
      };
    case "cap":
      return {
        title: t("blocker.cap.title", { active: b.active, max: b.max }),
        detail: t("blocker.cap.detail", { tier: t(`tier.${b.tier}` as const), max: b.max }),
      };
    case "overlap":
      return { title: t("blocker.overlap.title"), detail: t("blocker.overlap.detail") };
    case "phase": {
      const min = b.opensInSec != null ? minutesUntil(b.opensInSec) : "—";
      return {
        title: t("blocker.phase.title", { min }),
        detail: t("blocker.phase.detail", { tier: t(`tier.${b.tier}` as const), min }),
      };
    }
  }
}

export function warningText(w: Warning, t: T, lang: Lang): { title: string; detail: string } {
  if (w.code === "reliabilityWarn")
    return {
      title: t("warning.reliability.title", { score: w.score }),
      detail: t("warning.reliability.detail", { min: RELIABILITY_RESTRICT }),
    };
  return { title: t("warning.risk.title", { text: w.text[lang] }), detail: "" };
}

/* ---------- 组件 ---------- */

type Tone = "destructive" | "warning" | "success" | "info";
const TONE: Record<Tone, { bar: string; text: string; icon: IconName }> = {
  destructive: { bar: "border-l-destructive", text: "text-destructive", icon: "ban" },
  warning: { bar: "border-l-warning", text: "text-warning", icon: "alert" },
  success: { bar: "border-l-success", text: "text-success", icon: "circleCheck" },
  info: { bar: "border-l-primary", text: "text-primary", icon: "hourglass" },
};

/** 提示块：白底 + 左侧色条，标题用语义色，正文用 muted-foreground，保证对比度 */
export function Notice({
  tone,
  title,
  detail,
  icon,
  compact = false,
}: {
  tone: Tone;
  title: ReactNode;
  detail?: ReactNode;
  icon?: IconName;
  compact?: boolean;
}) {
  const s = TONE[tone];
  return (
    <div
      role={tone === "destructive" ? "alert" : undefined}
      className={`flex gap-3 rounded-lg border border-l-4 bg-card ${s.bar} ${compact ? "p-2.5" : "p-3"}`}
    >
      <Icon name={icon ?? s.icon} size={20} className={`mt-0.5 ${s.text}`} />
      <div className="min-w-0">
        <div className={`font-semibold ${s.text} ${compact ? "text-sm" : "text-base"}`}>{title}</div>
        {detail && <div className="mt-0.5 text-sm text-muted-foreground">{detail}</div>}
      </div>
    </div>
  );
}

export function blockerTone(b: Blocker): Tone {
  return b.code === "phase" ? "info" : "destructive";
}

export function blockerIcon(b: Blocker): IconName {
  if (b.code === "phase") return "hourglass";
  if (b.code === "credential") return "shieldCheck";
  if (b.code === "cap" || b.code === "overlap") return "clock";
  return "ban";
}

/** 不能抢单的唯一原因 + 全部提醒 */
export function ReasonNotices({ e, compact = false }: { e: EvaluatedJob; compact?: boolean }) {
  const { t, lang } = useI18n();
  return (
    <div className="space-y-2">
      {e.blocker && (
        <Notice
          tone={blockerTone(e.blocker)}
          icon={blockerIcon(e.blocker)}
          compact={compact}
          {...blockerText(e.blocker, t, lang)}
        />
      )}
      {e.warnings.map((w) => (
        <Notice key={w.code} tone="warning" compact={compact} {...warningText(w, t, lang)} />
      ))}
    </div>
  );
}

/** 列表/按钮上的一句话状态 */
export function shortStatus(e: EvaluatedJob, t: T, lang: Lang) {
  if (e.status === "mine") return t("status.mineLong");
  if (e.canGrab) return t("status.canGrab");
  if (e.blocker) return blockerText(e.blocker, t, lang).title;
  return t("status.cannot");
}

const PHASE_STYLE: Record<PhaseKey, { cls: string; icon: IconName }> = {
  favorite: { cls: "bg-primary/10 text-primary", icon: "heart" },
  priority: { cls: "bg-foreground text-on-primary", icon: "star" },
  public: { cls: "bg-muted text-muted-foreground", icon: "user" },
};

export function PhaseBadge({ e, showTime = true }: { e: EvaluatedJob; showTime?: boolean }) {
  const { t } = useI18n();
  if (e.status === "mine")
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-success/10 px-2 py-0.5 text-sm font-medium text-success">
        <Icon name="check" size={14} />
        {t("status.mine")}
      </span>
    );
  const s = PHASE_STYLE[e.phase.phase];
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-sm font-medium ${s.cls}`}>
      <Icon name={s.icon} size={14} />
      {phaseName(e.phase.phase, t)}
      {showTime && e.phase.endsInSec != null && (
        <span className="tabular-nums"> · {t("common.left", { time: mmss(e.phase.endsInSec) })}</span>
      )}
    </span>
  );
}

/** Requester：Organization 显示企业名称与整体评分，不显示 Member */
export function RequesterLine({ e, hint = false }: { e: EvaluatedJob; hint?: boolean }) {
  const { t } = useI18n();
  const r = e.requester;
  const org = r.kind === "organization";
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Icon name={org ? "building" : "user"} size={18} className="text-muted-foreground" />
        <span className="font-medium">{r.name}</span>
        <span className="rounded border px-1.5 text-sm text-muted-foreground">
          {t(org ? "requester.organization" : "requester.individual")}
        </span>
        <span className="inline-flex items-center gap-0.5 text-sm tabular-nums" aria-label={t("common.rating", { r: r.rating })}>
          <Icon name="star" size={14} className="text-warning" />
          {r.rating.toFixed(1)}
        </span>
      </div>
      {hint && e.status !== "mine" && (
        <div className="mt-0.5 flex items-center gap-1 text-sm text-muted-foreground">
          <Icon name="lock" size={14} />
          {t(org ? "requester.siteContactLater" : "requester.phoneLater")}
        </div>
      )}
    </div>
  );
}

/** Job 标题与描述：按界面语言显示（原文不同则标注机器翻译），可切换回原文 */
export function TranslatedJobText({
  job,
  titleClass = "text-base font-semibold",
  bodyClass = "text-base text-foreground",
  showBody = true,
}: {
  job: Job;
  titleClass?: string;
  bodyClass?: string;
  showBody?: boolean;
}) {
  const { t, lang } = useI18n();
  const [original, setOriginal] = useState(false);
  const translated = job.originalLang !== lang;
  const shown: Lang = original ? job.originalLang : lang;
  const origName = t(`langName.${job.originalLang}` as const);
  return (
    <div>
      <div className={titleClass} lang={shown === "zh" ? "zh-Hans" : "en"}>
        {job.title[shown]}
      </div>
      {showBody && (
        <p className={bodyClass + " mt-1 leading-relaxed"} lang={shown === "zh" ? "zh-Hans" : "en"}>
          {job.description[shown]}
        </p>
      )}
      {translated && (
        <div className="mt-1 flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <Icon name="languages" size={14} />
            {original ? t("mt.original", { lang: origName }) : t("mt.translated", { lang: origName })}
          </span>
          <button
            type="button"
            className="inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-2"
            onClick={(ev) => {
              ev.stopPropagation();
              setOriginal((v) => !v);
            }}
          >
            {original ? t("mt.showTranslation") : t("mt.showOriginal")}
          </button>
        </div>
      )}
    </div>
  );
}

/** 抢到之后的资金说明：Job 价格就是 Acceptance 后全额到手的金额（ADR 0004） */
export function SecuredFacts({ job, compact = false }: { job: Job; compact?: boolean }) {
  const { t } = useI18n();
  const d = CATEGORIES[job.category].warrantyDays;
  return (
    <div className={compact ? "space-y-1.5" : "space-y-2"}>
      <div className="flex items-baseline justify-between gap-3">
        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
          <Icon name="wallet" size={18} />
          {t("secured.label")}
        </span>
        <span className="text-2xl font-bold tabular-nums text-success">{money(job.priceCents)}</span>
      </div>
      <p className="text-sm text-muted-foreground">{t("secured.body")}</p>
      <p className="flex gap-1.5 text-sm text-foreground">
        <Icon name="shieldCheck" size={16} className="mt-0.5 text-primary" />
        {d > 0 ? t("secured.warrantyDays", { days: d }) : t("secured.warrantyNone")}
      </p>
    </div>
  );
}

/** Grab 之后才公开的信息：详细地址、现场联系人（Organization）或 Requester 电话（个人）、提货单号 */
export function RevealedDetails({ e }: { e: EvaluatedJob }) {
  const { t, lang } = useI18n();
  const c = e.job.siteContact;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-sm">
      <dt className="flex items-center gap-1 text-muted-foreground">
        <Icon name="mapPin" size={16} />
        {t("reveal.address")}
      </dt>
      <dd className="text-foreground">{e.job.exactAddress}</dd>
      <dt className="flex items-center gap-1 text-muted-foreground">
        <Icon name="phone" size={16} />
        {t(c ? "reveal.siteContact" : "reveal.requesterPhone")}
      </dt>
      <dd className="text-foreground">
        {c ? (
          <>
            {c.name} · {c.role[lang]}
            <br />
            <span className="tabular-nums">{c.phone}</span>
          </>
        ) : (
          <span className="tabular-nums">{e.requester.phone}</span>
        )}
      </dd>
      {e.job.delivery && (
        <>
          <dt className="flex items-center gap-1 text-muted-foreground">
            <Icon name="package" size={16} />
            {t("reveal.pickupRef")}
          </dt>
          <dd className="font-mono text-foreground">{e.job.delivery.pickupReference}</dd>
        </>
      )}
    </dl>
  );
}

/** 带图标的一行元信息 */
export function Meta({ icon, children }: { icon: IconName; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-start gap-2">
      <Icon name={icon} size={16} className="mt-0.5 text-muted-foreground" />
      <span className="min-w-0">{children}</span>
    </div>
  );
}

/** 账号级提示：Ban、Reliability 受限或预警。Job 仍然可见，只是不能抢单。 */
export function AccountNotice({ worker, compact = false }: { worker: WorkerState; compact?: boolean }) {
  const { t } = useI18n();
  if (worker.banned) return <Notice tone="destructive" compact={compact} title={t("banner.banned")} />;
  const rl = reliabilityLevel(worker.reliability);
  if (rl === "ok") return null;
  return (
    <Notice
      tone={rl === "restricted" ? "destructive" : "warning"}
      compact={compact}
      title={t(rl === "restricted" ? "banner.restricted" : "banner.warn", { score: worker.reliability })}
    />
  );
}
