// PROTOTYPE — 方案 A：卡片流。大卡片列表 → 全屏详情 → 底部弹层确认 → 结果页。
import { useState } from "react";
import { CATEGORIES, SERVICE_AREA_BASE, minutesUntil, mmss, money, type CategoryKey, type EvaluatedJob } from "./data";
import { useI18n } from "./i18n";
import { Icon } from "./icons";
import {
  AccountNotice,
  BTN_DISABLED,
  BTN_GRAB,
  BTN_PRIMARY,
  BTN_SECONDARY,
  CategoryIcon,
  ICON_BTN,
  Meta,
  PhaseBadge,
  ReasonNotices,
  RequesterLine,
  RevealedDetails,
  SecuredFacts,
  TranslatedJobText,
  catName,
  equipmentText,
  locationText,
  phaseName,
  shortStatus,
  warrantyLine,
  type VariantProps,
} from "./shared";

export function VariantA(p: VariantProps) {
  const { t, lang } = useI18n();
  const [openId, setOpenId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<null | "pending" | "ok" | "taken">(null);
  const [snap, setSnap] = useState<EvaluatedJob | null>(null); // Grab 失败后 Job 会从列表消失，保留快照
  const open = p.data.find((e) => e.job.id === openId) ?? null;

  const doGrab = () => {
    if (!open) return;
    setConfirming(false);
    setSnap(open);
    setResult("pending");
    setTimeout(() => setResult(p.grab(open.job.id)), 700);
  };

  const toggleCat = (c: CategoryKey) =>
    p.setWorker((w) => ({
      ...w,
      categoryFilter: w.categoryFilter.includes(c) ? w.categoryFilter.filter((x) => x !== c) : [...w.categoryFilter, c],
    }));

  return (
    <div className="relative h-full overflow-hidden bg-background">
      <div className="h-full overflow-y-auto pb-6">
        <header className="sticky top-0 z-10 border-b bg-card/95 px-4 pt-4 pb-2 backdrop-blur">
          <div className="flex items-center justify-between gap-3">
            <h1 className="text-2xl font-bold tracking-tight">{t("a.title")}</h1>
            <button
              className={`${BTN_SECONDARY} rounded-full px-3 text-sm`}
              aria-label={t("a.radiusAria", { km: p.worker.radiusKm })}
              onClick={() => p.setWorker((w) => ({ ...w, radiusKm: w.radiusKm === 10 ? 20 : w.radiusKm === 20 ? 40 : 10 }))}
            >
              <Icon name="mapPin" size={16} />
              <span className="tabular-nums">
                {SERVICE_AREA_BASE} · {p.worker.radiusKm} km
              </span>
              <Icon name="chevronDown" size={16} />
            </button>
          </div>
          <div className="-mx-4 mt-3 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none]">
            <Chip on={p.worker.categoryFilter.length === 0} onClick={() => p.setWorker((w) => ({ ...w, categoryFilter: [] }))}>
              {t("common.all")}
            </Chip>
            {(Object.keys(CATEGORIES) as CategoryKey[]).map((c) => (
              <Chip key={c} on={p.worker.categoryFilter.includes(c)} onClick={() => toggleCat(c)}>
                <CategoryIcon category={c} size={16} />
                {catName(c, lang)}
              </Chip>
            ))}
          </div>
        </header>

        <div className="space-y-3 p-4">
          <AccountNotice worker={p.worker} />
          {p.data.length === 0 && <p className="py-12 text-center text-muted-foreground">{t("common.noJobs")}</p>}
          {p.data.map((e) => (
            <Card key={e.job.id} e={e} onOpen={() => setOpenId(e.job.id)} />
          ))}
        </div>
      </div>

      {open && (
        <div className="absolute inset-0 z-20 flex flex-col bg-card" role="dialog" aria-modal="true" aria-labelledby="a-detail-title">
          <div className="flex items-center gap-1 border-b px-2 py-1">
            <button
              className={ICON_BTN}
              aria-label={t("common.back")}
              onClick={() => {
                setOpenId(null);
                setResult(null);
              }}
            >
              <Icon name="chevronLeft" size={24} />
            </button>
            <span id="a-detail-title" className="inline-flex items-center gap-2 font-semibold">
              <CategoryIcon category={open.job.category} />
              {catName(open.job.category, lang)}
            </span>
          </div>
          <div className="flex-1 space-y-5 overflow-y-auto p-4">
            <div>
              <div className="text-4xl font-bold tracking-tight tabular-nums">{money(open.job.priceCents)}</div>
              <div className="mt-1 text-sm text-muted-foreground">{t("price.fullOnAcceptance")}</div>
              <div className="mt-1 inline-flex items-center gap-1 text-sm text-foreground">
                <Icon name="shieldCheck" size={16} className="text-primary" />
                {warrantyLine(open.job, t)}
              </div>
            </div>
            <PhaseTimeline e={open} />
            <TranslatedJobText job={open.job} titleClass="text-xl font-semibold" />
            <dl className="grid grid-cols-[minmax(84px,auto)_1fr] gap-x-4 gap-y-3 border-t pt-4 text-base">
              <dt className="text-muted-foreground">{t("common.location")}</dt>
              <dd>
                {locationText(open.job)} · <span className="tabular-nums">{t("common.km", { km: open.job.distanceKm })}</span>
                <div className="flex items-center gap-1 text-sm text-muted-foreground">
                  <Icon name="lock" size={14} />
                  {t("reveal.addressLater")}
                </div>
              </dd>
              <dt className="text-muted-foreground">{t("common.timeWindow")}</dt>
              <dd className="tabular-nums">{open.job.timeWindow[lang]}</dd>
              {open.job.equipment.length > 0 && (
                <>
                  <dt className="text-muted-foreground">{t("common.equipment")}</dt>
                  <dd>{equipmentText(open.job, lang)}</dd>
                </>
              )}
              {open.job.delivery && (
                <>
                  <dt className="text-muted-foreground">{t("common.load")}</dt>
                  <dd>{open.job.delivery.load[lang]}</dd>
                </>
              )}
              <dt className="text-muted-foreground">{t("common.requester")}</dt>
              <dd>
                <RequesterLine e={open} hint />
              </dd>
            </dl>
            <ReasonNotices e={open} />
            {open.status === "mine" && (
              <div className="space-y-4 rounded-xl border border-l-4 border-l-success p-4">
                <SecuredFacts job={open.job} />
                <RevealedDetails e={open} />
              </div>
            )}
          </div>
          {open.status === "open" && (
            <div className="border-t bg-card p-3">
              {open.canGrab ? (
                <button onClick={() => setConfirming(true)} className={`${BTN_GRAB} min-h-14 w-full`}>
                  {t("grab.ctaPrice", { price: money(open.job.priceCents) })}
                </button>
              ) : (
                <button disabled className={`${BTN_DISABLED} min-h-14 w-full`}>
                  <Icon name={open.blocker?.code === "phase" ? "hourglass" : "lock"} size={18} />
                  {shortStatus(open, t, lang)}
                </button>
              )}
            </div>
          )}

          {confirming && (
            <div className="absolute inset-0 flex items-end bg-foreground/50" onClick={() => setConfirming(false)}>
              <div
                className="w-full space-y-4 rounded-t-2xl bg-card p-5 shadow-2xl"
                role="dialog"
                aria-modal="true"
                aria-labelledby="a-confirm-title"
                onClick={(ev) => ev.stopPropagation()}
              >
                <div className="mx-auto h-1 w-10 rounded-full bg-border" />
                <h2 id="a-confirm-title" className="text-xl font-bold">
                  {t("grab.confirmTitle")}
                </h2>
                <p className="text-base text-muted-foreground">{t("grab.confirmBody", { price: money(open.job.priceCents) })}</p>
                <div className="space-y-2 rounded-lg bg-muted p-3 text-base">
                  <Meta icon="clock">{open.job.timeWindow[lang]}</Meta>
                  <Meta icon="mapPin">
                    {open.job.suburb} · {t("common.km", { km: open.job.distanceKm })}
                  </Meta>
                  {open.job.equipment.length > 0 && <Meta icon="car">{t("common.needs", { what: equipmentText(open.job, lang) })}</Meta>}
                  <Meta icon="wallet">{t("price.fullOnAcceptance")}</Meta>
                  <Meta icon="shieldCheck">{warrantyLine(open.job, t)}</Meta>
                </div>
                <button onClick={doGrab} className={`${BTN_GRAB} min-h-14 w-full`}>
                  {t("grab.confirm")}
                </button>
                <button onClick={() => setConfirming(false)} className={`${BTN_SECONDARY} w-full`}>
                  {t("grab.notNow")}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {result && snap && (
        <div className="absolute inset-0 z-30 flex flex-col bg-card p-6" role="status" aria-live="polite">
          {result === "pending" && (
            <div className="m-auto flex flex-col items-center gap-3 text-lg">
              <Icon name="loader" size={32} className="text-primary motion-safe:animate-spin" />
              {t("grab.pending")}
            </div>
          )}
          {result === "taken" && (
            <div className="m-auto w-full space-y-4 text-center">
              <Icon name="circleX" size={56} className="mx-auto text-muted-foreground" />
              <h2 className="text-2xl font-bold">{t("grab.takenTitle")}</h2>
              <p className="text-base text-muted-foreground">{t("grab.takenBody")}</p>
              <button
                className={`${BTN_PRIMARY} w-full`}
                onClick={() => {
                  setResult(null);
                  setOpenId(null);
                }}
              >
                {t("grab.seeOthers")}
              </button>
            </div>
          )}
          {result === "ok" && (
            <div className="my-auto space-y-5">
              <div className="text-center">
                <Icon name="circleCheck" size={56} className="mx-auto text-success" />
                <h2 className="mt-2 text-2xl font-bold">{t("grab.okTitle")}</h2>
              </div>
              <SecuredFacts job={snap.job} />
              <div className="rounded-xl bg-muted p-4">
                <RevealedDetails e={snap} />
              </div>
              <button className={`${BTN_PRIMARY} w-full`} onClick={() => setResult(null)}>
                {t("grab.viewAssignment")}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={on}
      className={`inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border px-4 text-sm font-medium transition-colors duration-150 ${
        on ? "border-foreground bg-foreground text-on-primary" : "bg-card text-foreground hover:bg-muted"
      }`}
    >
      {children}
    </button>
  );
}

function Card({ e, onOpen }: { e: EvaluatedJob; onOpen: () => void }) {
  const { t, lang } = useI18n();
  const j = e.job;
  const soon = e.blocker?.code === "phase";
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          onOpen();
        }
      }}
      className="block w-full rounded-xl border bg-card p-4 text-left transition-shadow duration-200 hover:shadow-md"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="inline-flex items-center gap-1.5 font-medium text-muted-foreground">
            <CategoryIcon category={j.category} size={16} />
            {catName(j.category, lang)}
          </span>
          <PhaseBadge e={e} />
        </div>
        <div className="text-2xl font-bold tracking-tight tabular-nums">{money(j.priceCents)}</div>
      </div>
      <div className="mt-2">
        <TranslatedJobText job={j} showBody={false} titleClass="text-lg font-semibold leading-snug" />
      </div>
      <div className="mt-2 space-y-1 text-base text-muted-foreground">
        <Meta icon="mapPin">
          {locationText(j)} · <span className="tabular-nums">{t("common.km", { km: j.distanceKm })}</span>
        </Meta>
        <Meta icon="clock">
          <span className="tabular-nums">{j.timeWindow[lang]}</span>
        </Meta>
        {j.equipment.length > 0 && <Meta icon="car">{t("common.needs", { what: equipmentText(j, lang) })}</Meta>}
        <Meta icon="shieldCheck">{warrantyLine(j, t)}</Meta>
      </div>
      <div className="mt-3 flex items-center gap-2 border-t pt-3 text-base">
        {e.status === "mine" ? (
          <span className="inline-flex items-center gap-1.5 font-medium text-success">
            <Icon name="circleCheck" size={18} />
            {t("status.mineLong")}
          </span>
        ) : e.canGrab ? (
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 font-medium text-foreground">
            <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
            <span className="whitespace-nowrap">{t("status.canGrab")}</span>
            {e.phase.phase === "favorite" && <span className="font-normal text-muted-foreground">{t("status.asFavorite")}</span>}
          </span>
        ) : soon ? (
          <span className="inline-flex items-center gap-1.5 font-medium text-primary">
            <Icon name="hourglass" size={18} />
            {shortStatus(e, t, lang)}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 font-medium text-destructive">
            <Icon name="lock" size={18} />
            {shortStatus(e, t, lang)}
          </span>
        )}
        <Icon name="chevronRight" size={18} className="ml-auto text-muted-foreground" />
      </div>
    </div>
  );
}

function PhaseTimeline({ e }: { e: EvaluatedJob }) {
  const { t } = useI18n();
  if (e.status === "mine") return null;
  return (
    <div className="rounded-xl border p-3">
      <div className="flex gap-1.5">
        {e.phase.sequence.map((s) => {
          const current = s.key === e.phase.phase;
          const past = s.endSec != null && e.phase.elapsedSec >= s.endSec;
          const mins = s.endSec != null ? Math.round((s.endSec - s.startSec) / 60) : null;
          return (
            <div key={s.key} className="min-w-0 flex-1">
              <div className={`h-1.5 rounded-full ${current ? "bg-primary" : past ? "bg-muted-foreground" : "bg-border"}`} />
              <div className={`mt-1.5 truncate text-sm ${current ? "font-semibold text-primary" : "text-muted-foreground"}`}>
                {phaseName(s.key, t)}
                {mins != null && <span className="tabular-nums"> {mins}′</span>}
              </div>
            </div>
          );
        })}
      </div>
      <div className="mt-2 text-base">
        {t("phase.now", { phase: phaseName(e.phase.phase, t) })}
        {e.phase.endsInSec != null && <span className="tabular-nums">{t("phase.nextIn", { time: mmss(e.phase.endsInSec) })}</span>}
        <div className={`mt-0.5 text-sm font-medium ${e.inMyPhase ? "text-success" : "text-primary"}`}>
          {e.inMyPhase
            ? t("phase.youCan")
            : e.opensForMeInSec != null
              ? t("phase.youWait", { min: minutesUntil(e.opensForMeInSec) })
              : t("phase.neverEligible")}
        </div>
      </div>
    </div>
  );
}
