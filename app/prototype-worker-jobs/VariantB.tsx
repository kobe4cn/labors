// PROTOTYPE — 方案 B：地图与列表结合。上半屏示意地图 + Service Area 圈，下半屏底部抽屉；Grab 用「滑动确认」。
import { useEffect, useState } from "react";
import { CATEGORIES, SERVICE_AREA_BASE, isOpeningSoon, mmss, money, type CategoryKey, type EvaluatedJob } from "./data";
import { useI18n } from "./i18n";
import { Icon } from "./icons";
import {
  AccountNotice,
  BTN_PRIMARY,
  CategoryIcon,
  Meta,
  Notice,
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

type PinState = "mine" | "grab" | "soon" | "no";

function pinState(e: EvaluatedJob): PinState {
  if (e.status === "mine") return "mine";
  if (e.canGrab) return "grab";
  if (isOpeningSoon(e)) return "soon";
  return "no";
}
const PIN_CLASS: Record<PinState, string> = {
  mine: "bg-success text-on-primary border-success",
  grab: "bg-primary text-on-primary border-primary",
  soon: "bg-card text-primary border-primary",
  no: "bg-muted text-muted-foreground border-border",
};
const DOT_CLASS: Record<PinState, string> = {
  mine: "bg-success",
  grab: "bg-primary",
  soon: "border-2 border-primary bg-card",
  no: "bg-muted-foreground/40",
};

const SELECT_CLS =
  "min-h-11 max-w-[48%] rounded-full border bg-card px-3 text-sm font-medium text-foreground shadow-sm";

export function VariantB(p: VariantProps) {
  const { t, lang } = useI18n();
  const [selId, setSelId] = useState<string | null>(null);
  const [result, setResult] = useState<null | { state: "ok" | "taken"; e: EvaluatedJob }>(null);
  const sel = p.data.find((e) => e.job.id === selId) ?? null;
  const counts = {
    grab: p.data.filter((e) => pinState(e) === "grab").length,
    soon: p.data.filter((e) => pinState(e) === "soon").length,
    no: p.data.filter((e) => pinState(e) === "no").length,
  };

  return (
    <div className="relative flex h-full flex-col overflow-hidden bg-card">
      {/* 示意地图 */}
      <div
        className="relative h-[42%] shrink-0 overflow-hidden bg-map-land"
        style={{
          backgroundImage:
            "linear-gradient(var(--color-map-grid) 1px, transparent 1px), linear-gradient(90deg, var(--color-map-grid) 1px, transparent 1px)",
          backgroundSize: "32px 32px",
        }}
        role="region"
        aria-label={t("b.mapAria")}
        onClick={() => setSelId(null)}
      >
        <div className="absolute top-0 right-0 h-full w-[22%] bg-map-water" title="Hauraki Gulf" />
        <div
          className="absolute rounded-full border-2 border-dashed border-secondary bg-secondary/10 transition-[width] duration-200"
          style={{ left: "50%", top: "48%", width: `${p.worker.radiusKm * 4.5}%`, aspectRatio: "1", transform: "translate(-50%, -50%)" }}
        />
        <div
          className="absolute h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-card bg-primary shadow"
          style={{ left: "50%", top: "48%" }}
        />
        {p.data.map((e) => {
          const s = pinState(e);
          return (
            <button
              key={e.job.id}
              onClick={(ev) => {
                ev.stopPropagation();
                setSelId(e.job.id);
              }}
              aria-label={t("b.pinAria", { title: e.job.title[lang], price: money(e.job.priceCents) })}
              aria-pressed={selId === e.job.id}
              className={`absolute inline-flex -translate-x-1/2 -translate-y-full items-center gap-1 rounded-full border-2 px-2 py-0.5 text-sm font-bold tabular-nums shadow-sm transition-transform duration-150 before:absolute before:-inset-2 before:content-[''] ${PIN_CLASS[s]} ${
                selId === e.job.id ? "z-10 scale-110 ring-2 ring-foreground ring-offset-1" : ""
              }`}
              style={{ left: `${e.job.mapX}%`, top: `${e.job.mapY + 12}%` }}
            >
              <CategoryIcon category={e.job.category} size={14} />
              {money(e.job.priceCents).replace(".00", "")}
            </button>
          );
        })}
        <div className="absolute top-2 right-2 left-2 flex gap-2">
          <select
            className={SELECT_CLS}
            aria-label={t("common.serviceArea")}
            value={p.worker.radiusKm}
            onChange={(ev) => p.setWorker((w) => ({ ...w, radiusKm: Number(ev.target.value) }))}
            onClick={(ev) => ev.stopPropagation()}
          >
            {[10, 20, 40].map((r) => (
              <option key={r} value={r}>
                {SERVICE_AREA_BASE} · {r} km
              </option>
            ))}
          </select>
          <select
            className={SELECT_CLS}
            aria-label={t("common.category")}
            value={p.worker.categoryFilter[0] ?? ""}
            onChange={(ev) => p.setWorker((w) => ({ ...w, categoryFilter: ev.target.value ? [ev.target.value as CategoryKey] : [] }))}
            onClick={(ev) => ev.stopPropagation()}
          >
            <option value="">{t("common.allCategories")}</option>
            {(Object.keys(CATEGORIES) as CategoryKey[]).map((c) => (
              <option key={c} value={c}>
                {catName(c, lang)}
              </option>
            ))}
          </select>
        </div>
        <div className="absolute bottom-6 left-2 flex flex-wrap gap-1.5 text-xs font-medium">
          <Legend s="grab" label={t("b.legendGrab")} />
          <Legend s="soon" label={t("b.legendSoon")} />
          <Legend s="no" label={t("b.legendNo")} />
        </div>
      </div>

      {/* 底部抽屉 */}
      <div className="relative -mt-4 flex min-h-0 flex-1 flex-col rounded-t-2xl border-t bg-card shadow-[0_-4px_16px_rgb(15_23_42/0.08)]">
        <div className="mx-auto mt-2 h-1 w-10 rounded-full bg-border" aria-hidden="true" />
        <div className="px-3 pt-2 empty:hidden">
          <AccountNotice worker={p.worker} compact />
        </div>
        {!sel ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="px-4 py-2 text-sm text-muted-foreground tabular-nums">{t("b.counts", counts)}</div>
            {p.data.length === 0 && <p className="py-10 text-center text-muted-foreground">{t("common.noJobs")}</p>}
            {p.data.map((e) => (
              <button
                key={e.job.id}
                onClick={() => setSelId(e.job.id)}
                className="flex min-h-16 w-full items-center gap-3 border-t px-4 py-3 text-left transition-colors duration-150 hover:bg-muted"
              >
                <span className={`h-3 w-3 shrink-0 rounded-full ${DOT_CLASS[pinState(e)]}`} aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-base font-medium">{e.job.title[lang]}</div>
                  <div className="truncate text-sm text-muted-foreground">
                    {catName(e.job.category, lang)} · {e.job.suburb} {t("common.km", { km: e.job.distanceKm })} · {e.job.timeWindow[lang]}
                  </div>
                </div>
                <div className="shrink-0 text-right">
                  <div className="text-lg font-bold tabular-nums">{money(e.job.priceCents)}</div>
                  <div className="text-sm text-muted-foreground tabular-nums">
                    {e.status === "mine"
                      ? t("status.mine")
                      : e.phase.endsInSec != null
                        ? `${phaseName(e.phase.phase, t)} ${mmss(e.phase.endsInSec)}`
                        : phaseName("public", t)}
                  </div>
                </div>
              </button>
            ))}
          </div>
        ) : (
          <Detail key={sel.job.id} e={sel} p={p} onBack={() => setSelId(null)} onResult={(r) => setResult({ state: r, e: sel })} />
        )}
      </div>

      {result && (
        <div className="absolute inset-0 z-30 flex items-end bg-foreground/40">
          <div className="w-full space-y-4 rounded-t-2xl bg-card p-5 shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="b-result-title">
            {result.state === "taken" ? (
              <>
                <h2 id="b-result-title" className="flex items-center gap-2 text-xl font-bold">
                  <Icon name="circleX" size={24} className="text-destructive" />
                  {t("grab.takenShort")}
                </h2>
                <p className="text-base text-muted-foreground">{t("b.takenBody")}</p>
              </>
            ) : (
              <>
                <h2 id="b-result-title" className="flex items-center gap-2 text-xl font-bold text-success">
                  <Icon name="circleCheck" size={24} />
                  {t("grab.okAssignment")}
                </h2>
                <SecuredFacts job={result.e.job} compact />
                <div className="rounded-xl bg-muted p-3">
                  <RevealedDetails e={result.e} />
                </div>
              </>
            )}
            <button
              className={`${BTN_PRIMARY} w-full`}
              onClick={() => {
                setResult(null);
                if (result.state === "taken") setSelId(null);
              }}
            >
              {t("common.ok")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function Legend({ s, label }: { s: PinState; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-card/95 px-2 py-1 text-foreground shadow-sm">
      <span className={`h-2.5 w-2.5 rounded-full ${DOT_CLASS[s]}`} aria-hidden="true" />
      {label}
    </span>
  );
}

function Ring({ e }: { e: EvaluatedJob }) {
  const { t } = useI18n();
  const seg = e.phase.sequence.find((s) => s.key === e.phase.phase)!;
  const total = seg.endSec != null ? seg.endSec - seg.startSec : 1;
  const left = e.phase.endsInSec ?? 0;
  const frac = seg.endSec != null ? left / total : 1;
  const stroke = e.phase.phase === "favorite" ? "stroke-primary" : e.phase.phase === "priority" ? "stroke-foreground" : "stroke-muted-foreground";
  return (
    <div className="relative h-20 w-20 shrink-0">
      <svg viewBox="0 0 36 36" className="h-20 w-20 -rotate-90" aria-hidden="true">
        <circle cx="18" cy="18" r="15.5" fill="none" className="stroke-border" strokeWidth="2.5" />
        <circle
          cx="18"
          cy="18"
          r="15.5"
          fill="none"
          className={`${stroke} transition-[stroke-dasharray] duration-200`}
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeDasharray={`${frac * 97.4} 97.4`}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center px-1 text-center text-xs leading-tight">
        <b className="line-clamp-2">{phaseName(e.phase.phase, t)}</b>
        {e.phase.endsInSec != null && <span className="tabular-nums">{mmss(left)}</span>}
      </div>
    </div>
  );
}

function Detail({
  e,
  p,
  onBack,
  onResult,
}: {
  e: EvaluatedJob;
  p: VariantProps;
  onBack: () => void;
  onResult: (r: "ok" | "taken") => void;
}) {
  const { t, lang } = useI18n();
  const [slide, setSlide] = useState(0);
  useEffect(() => {
    if (slide >= 98) {
      setSlide(0);
      onResult(p.grab(e.job.id));
    }
  }, [slide]);

  const phaseMsg =
    e.phase.phase === "favorite"
      ? t("phase.favoriteIn")
      : e.phase.phase === "priority"
        ? t(e.inMyPhase ? "phase.priorityIn" : "phase.priorityOut")
        : t("phase.publicIn");

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 pb-4">
        <button className="-ml-2 inline-flex min-h-11 items-center gap-1 rounded-lg px-2 font-medium text-primary hover:bg-muted" onClick={onBack}>
          <Icon name="chevronLeft" size={20} />
          {t("b.backToList")}
        </button>
        <div className="flex items-center gap-4">
          {e.status !== "mine" && <Ring e={e} />}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <CategoryIcon category={e.job.category} size={16} />
              {catName(e.job.category, lang)} · {e.job.suburb} {t("common.km", { km: e.job.distanceKm })}
            </div>
            <div className="text-3xl font-bold tracking-tight tabular-nums">{money(e.job.priceCents)}</div>
            <div className="text-sm text-muted-foreground">{t("price.fullOnAcceptance")}</div>
          </div>
        </div>
        {e.status !== "mine" && (
          <Notice compact tone={e.inMyPhase ? "success" : "info"} icon={e.phase.phase === "favorite" ? "heart" : e.phase.phase === "priority" ? "star" : "user"} title={phaseMsg} />
        )}
        <TranslatedJobText job={e.job} />
        <div className="space-y-1.5 text-base">
          <Meta icon="clock">
            <span className="tabular-nums">{e.job.timeWindow[lang]}</span>
          </Meta>
          {e.job.delivery && (
            <Meta icon="truck">
              {locationText(e.job)} · {e.job.delivery.load[lang]}
            </Meta>
          )}
          {e.job.equipment.length > 0 && <Meta icon="car">{t("common.needs", { what: equipmentText(e.job, lang) })}</Meta>}
          <Meta icon="shieldCheck">{warrantyLine(e.job, t)}</Meta>
        </div>
        <div className="border-t pt-3">
          <RequesterLine e={e} hint />
        </div>
        <ReasonNotices e={e} compact />
        {e.status === "mine" && (
          <div className="space-y-3 rounded-xl border border-l-4 border-l-success p-3">
            <SecuredFacts job={e.job} compact />
            <RevealedDetails e={e} />
          </div>
        )}
      </div>
      {e.status === "open" && (
        <div className="border-t p-3">
          {e.canGrab ? (
            <div className="relative h-14 overflow-hidden rounded-full bg-accent/15 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-primary">
              <div className="absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: `${Math.max(slide, 16)}%` }} />
              <div className="pointer-events-none absolute inset-y-0 left-0 flex w-14 items-center justify-center text-foreground">
                <Icon name="arrowRight" size={22} />
              </div>
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center pl-10 text-lg font-bold text-foreground">
                {t("grab.slide", { price: money(e.job.priceCents) })}
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={slide}
                onChange={(ev) => setSlide(Number(ev.target.value))}
                onPointerUp={() => slide < 98 && setSlide(0)}
                onTouchEnd={() => slide < 98 && setSlide(0)}
                className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                aria-label={t("grab.slideAria")}
              />
            </div>
          ) : (
            <div
              className={`flex min-h-14 items-center justify-center gap-2 rounded-full bg-muted px-4 text-center text-base font-medium ${
                isOpeningSoon(e) ? "text-primary" : "text-muted-foreground"
              }`}
            >
              <Icon name={isOpeningSoon(e) ? "hourglass" : "lock"} size={18} />
              {shortStatus(e, t, lang)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

