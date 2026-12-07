// PROTOTYPE — 方案 C：紧凑列表 + 大按钮。按「能不能抢」分组，每行右侧一个大抢单按钮；按住确认。
import { useEffect, useRef, useState } from "react";
import { CATEGORIES, PHASES, SERVICE_AREA_BASE, TIERS, isOpeningSoon, minutesUntil, mmss, money, reliabilityLevel, type CategoryKey, type EvaluatedJob } from "./data";
import { useI18n } from "./i18n";
import { Icon } from "./icons";
import {
  AccountNotice,
  BTN_GRAB,
  CategoryIcon,
  ICON_BTN,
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

export function VariantC(p: VariantProps) {
  const { t, lang } = useI18n();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<EvaluatedJob | null>(null);
  const [banner, setBanner] = useState<null | { ok: boolean; e: EvaluatedJob }>(null);
  const [showFilter, setShowFilter] = useState(false);
  const rl = reliabilityLevel(p.worker.reliability);
  const mineCount = Object.values(p.statuses).filter((s) => s === "mine").length;
  const tier = TIERS[p.worker.tier];

  const groups = [
    { key: "mine", title: t("c.groupMine"), items: p.data.filter((e) => e.status === "mine") },
    { key: "grab", title: t("c.groupGrab"), items: p.data.filter((e) => e.status === "open" && e.canGrab) },
    { key: "soon", title: t("c.groupSoon"), items: p.data.filter((e) => isOpeningSoon(e)) },
    { key: "no", title: t("c.groupNo"), items: p.data.filter((e) => e.status === "open" && !e.canGrab && !isOpeningSoon(e)) },
  ].filter((g) => g.items.length);

  return (
    <div className="relative h-full overflow-hidden bg-card">
      <div className="h-full overflow-y-auto">
        <div className="sticky top-0 z-10 border-b bg-card">
          <dl className="grid grid-cols-3 bg-foreground px-3 py-2 text-sm text-on-primary">
            <div>
              <dt className="text-on-primary/70">{t("c.tier")}</dt>
              <dd className="font-semibold">{t(`tier.${p.worker.tier}` as const)}</dd>
            </div>
            <div>
              <dt className="text-on-primary/70">{t("c.reliability")}</dt>
              <dd className="flex items-center gap-1 font-semibold tabular-nums">
                {p.worker.reliability}
                {rl !== "ok" && <Icon name="alert" size={14} />}
              </dd>
            </div>
            <div>
              <dt className="text-on-primary/70">{t("c.active")}</dt>
              <dd className="font-semibold tabular-nums">
                {p.worker.activeAssignments + mineCount}/{tier.maxAssignments}
              </dd>
            </div>
          </dl>
          <button
            className="flex min-h-12 w-full items-center justify-between gap-2 px-3 text-left"
            onClick={() => setShowFilter((v) => !v)}
            aria-expanded={showFilter}
            aria-controls="c-filter"
          >
            <span className="flex min-w-0 items-center gap-1.5 text-base">
              <Icon name="mapPin" size={18} className="text-muted-foreground" />
              <span className="truncate">
                <span className="tabular-nums">
                  {SERVICE_AREA_BASE} {p.worker.radiusKm} km
                </span>{" "}
                ·{" "}
                {p.worker.categoryFilter.length
                  ? p.worker.categoryFilter.map((c) => catName(c, lang)).join(t("list.sep"))
                  : t("common.allCategories")}
              </span>
            </span>
            <span className="inline-flex shrink-0 items-center gap-1 font-medium text-primary">
              <Icon name="sliders" size={16} />
              {t("c.filter")}
              <Icon name={showFilter ? "chevronUp" : "chevronDown"} size={16} />
            </span>
          </button>
          {showFilter && (
            <div id="c-filter" className="space-y-2 border-t bg-muted px-3 py-3">
              <div className="flex gap-1.5" role="group" aria-label={t("common.serviceArea")}>
                {[10, 20, 40].map((r) => (
                  <Toggle key={r} on={p.worker.radiusKm === r} onClick={() => p.setWorker((w) => ({ ...w, radiusKm: r }))}>
                    <span className="tabular-nums">{r} km</span>
                  </Toggle>
                ))}
              </div>
              <div className="grid grid-cols-2 gap-1.5 min-[400px]:grid-cols-3" role="group" aria-label={t("common.category")}>
                {(Object.keys(CATEGORIES) as CategoryKey[]).map((c) => {
                  const on = p.worker.categoryFilter.includes(c);
                  return (
                    <Toggle
                      key={c}
                      on={on}
                      onClick={() =>
                        p.setWorker((w) => ({
                          ...w,
                          categoryFilter: on ? w.categoryFilter.filter((x) => x !== c) : [...w.categoryFilter, c],
                        }))
                      }
                    >
                      <CategoryIcon category={c} size={16} />
                      {catName(c, lang)}
                    </Toggle>
                  );
                })}
              </div>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1.5 border-t px-3 py-2 text-sm text-muted-foreground">
            <span>{t("phase.order")}</span>
            <span className="rounded bg-primary/10 px-1.5 font-medium text-primary">
              {phaseName("favorite", t)} <span className="tabular-nums">{PHASES.favorite.minutes}′</span>
            </span>
            <Icon name="arrowRight" size={14} />
            <span className="rounded bg-foreground px-1.5 font-medium text-on-primary">
              {phaseName("priority", t)} <span className="tabular-nums">{PHASES.priority.minutes}′</span>
            </span>
            <Icon name="arrowRight" size={14} />
            <span className="rounded bg-muted px-1.5 font-medium">{phaseName("public", t)}</span>
          </div>
        </div>

        <div className="px-3 pt-3 empty:hidden">
          <AccountNotice worker={p.worker} compact />
        </div>

        {groups.map((g) => (
          <section key={g.key} aria-labelledby={`c-group-${g.key}`} className="mt-3">
            <h2
              id={`c-group-${g.key}`}
              className="border-y bg-muted px-3 py-1.5 text-sm font-semibold tracking-wide text-muted-foreground uppercase"
            >
              {g.title} <span className="tabular-nums">({g.items.length})</span>
            </h2>
            {g.items.map((e) => (
              <Row
                key={e.job.id}
                e={e}
                expanded={expanded === e.job.id}
                onToggle={() => setExpanded((x) => (x === e.job.id ? null : e.job.id))}
                onGrab={() => setConfirm(e)}
              />
            ))}
          </section>
        ))}
        {groups.length === 0 && <p className="py-12 text-center text-muted-foreground">{t("common.noJobs")}</p>}
        <div className="h-8" />
      </div>

      <div className="absolute inset-x-2 top-2 z-30" aria-live="polite">
        {banner && (
          <button
            className={`w-full rounded-xl p-3 text-left shadow-lg ${banner.ok ? "bg-success text-on-primary" : "bg-destructive text-on-primary"}`}
            onClick={() => setBanner(null)}
            aria-label={t("common.close")}
          >
            <div className="flex gap-2">
              <Icon name={banner.ok ? "circleCheck" : "circleX"} size={22} className="mt-0.5" />
              <div className="min-w-0">
                <div className="font-semibold">
                  {banner.ok
                    ? t("c.bannerOk", { price: money(banner.e.job.priceCents) })
                    : t("c.bannerTaken", { title: banner.e.job.title[lang] })}
                </div>
                <div className="mt-0.5 text-sm opacity-95">
                  {banner.ok ? `${warrantyLine(banner.e.job, t)} · ${t("c.bannerOkSub")}` : t("c.bannerTakenSub")}
                </div>
              </div>
            </div>
          </button>
        )}
      </div>

      {confirm && (
        <ConfirmScreen
          e={confirm}
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            const r = p.grab(confirm.job.id);
            setBanner({ ok: r === "ok", e: confirm });
            if (r === "ok") setExpanded(confirm.job.id);
            setConfirm(null);
          }}
        />
      )}
    </div>
  );
}

function Toggle({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={on}
      className={`inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-lg border px-2 text-sm font-medium transition-colors duration-150 ${
        on ? "border-foreground bg-foreground text-on-primary" : "bg-card text-foreground hover:bg-background"
      }`}
    >
      {children}
    </button>
  );
}

function Row({ e, expanded, onToggle, onGrab }: { e: EvaluatedJob; expanded: boolean; onToggle: () => void; onGrab: () => void }) {
  const { t, lang } = useI18n();
  const j = e.job;
  const soon = isOpeningSoon(e);
  return (
    <div className="border-b">
      <div className="flex items-stretch">
        <button onClick={onToggle} aria-expanded={expanded} className="min-w-0 flex-1 px-3 py-3 text-left transition-colors duration-150 hover:bg-background">
          <div className="flex items-baseline gap-2">
            <span className="text-lg font-bold tabular-nums">{money(j.priceCents)}</span>
            <span className="flex min-w-0 items-center gap-1.5 text-base">
              <CategoryIcon category={j.category} size={16} className="self-center text-muted-foreground" />
              <span className="truncate">{j.title[lang]}</span>
            </span>
          </div>
          <div className="truncate text-sm text-muted-foreground">
            {locationText(j)} {t("common.km", { km: j.distanceKm })} · {j.timeWindow[lang]}
            {j.equipment.length > 0 && ` · ${equipmentText(j, lang)}`}
          </div>
          <div className="mt-0.5 truncate text-sm">
            {e.status === "mine" ? (
              <span className="font-medium text-success">{t("c.mineLine")}</span>
            ) : (
              <>
                <span className={e.phase.phase === "public" ? "text-muted-foreground" : "font-medium text-primary"}>
                  {phaseName(e.phase.phase, t)}
                  {e.phase.endsInSec != null && <span className="tabular-nums"> {t("common.left", { time: mmss(e.phase.endsInSec) })}</span>}
                </span>
                {e.blocker && !soon && <span className="text-destructive"> · {shortStatus(e, t, lang)}</span>}
                {e.warnings.some((w) => w.code === "risk") && <span className="text-warning"> · {t("c.risk")}</span>}
              </>
            )}
          </div>
        </button>
        {e.status === "open" &&
          (e.canGrab ? (
            <button onClick={onGrab} className={`${BTN_GRAB} w-24 shrink-0 rounded-none px-2`}>
              {t("grab.cta")}
            </button>
          ) : (
            <button
              onClick={onToggle}
              aria-expanded={expanded}
              className={`flex w-24 shrink-0 flex-col items-center justify-center gap-0.5 px-2 text-sm font-semibold transition-colors duration-150 ${
                soon ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground"
              }`}
            >
              <Icon name={soon ? "hourglass" : "info"} size={18} />
              {soon ? t("common.opensInMin", { min: minutesUntil(e.opensForMeInSec!) }) : t("c.why")}
            </button>
          ))}
      </div>
      {expanded && (
        <div className="space-y-3 bg-background px-3 py-3">
          <TranslatedJobText job={j} />
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
            <dt className="text-muted-foreground">{t("common.category")}</dt>
            <dd>{catName(j.category, lang)}</dd>
            <dt className="text-muted-foreground">{t("common.warranty")}</dt>
            <dd>{warrantyLine(j, t)}</dd>
            {j.delivery && (
              <>
                <dt className="text-muted-foreground">{t("common.load")}</dt>
                <dd>{j.delivery.load[lang]}</dd>
              </>
            )}
          </dl>
          <RequesterLine e={e} hint />
          <ReasonNotices e={e} compact />
          {e.status === "mine" && (
            <div className="space-y-3 rounded-lg border border-l-4 border-l-success bg-card p-3">
              <SecuredFacts job={j} compact />
              <RevealedDetails e={e} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ConfirmScreen({ e, onCancel, onConfirm }: { e: EvaluatedJob; onCancel: () => void; onConfirm: () => void }) {
  const { t, lang } = useI18n();
  const [holding, setHolding] = useState(false);
  const [progress, setProgress] = useState(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    if (!holding) {
      setProgress(0);
      return;
    }
    timer.current = setInterval(() => setProgress((x) => x + 10), 80);
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [holding]);
  useEffect(() => {
    if (progress >= 100) onConfirm();
  }, [progress]);

  const j = e.job;
  const rows: [string, React.ReactNode][] = [
    [t("common.category"), catName(j.category, lang)],
    [t("common.timeWindow"), <span className="tabular-nums">{j.timeWindow[lang]}</span>],
    [t("common.location"), `${j.suburb} · ${t("common.km", { km: j.distanceKm })}`],
    ...(j.equipment.length > 0 ? ([[t("common.equipment"), equipmentText(j, lang)]] as [string, React.ReactNode][]) : []),
    [t("common.payment"), t("price.fullOnAcceptance")],
    [t("common.warranty"), warrantyLine(j, t)],
  ];
  const holdKey = (down: boolean) => (ev: React.KeyboardEvent) => {
    if (ev.key === " " || ev.key === "Enter") {
      ev.preventDefault();
      setHolding(down);
    }
  };

  return (
    <div className="absolute inset-0 z-20 flex flex-col bg-card" role="dialog" aria-modal="true" aria-labelledby="c-confirm-title">
      <div className="flex items-center justify-between border-b px-2 py-1">
        <span id="c-confirm-title" className="px-2 text-base font-semibold">
          {t("c.confirmEyebrow")}
        </span>
        <button onClick={onCancel} className={ICON_BTN} aria-label={t("common.cancel")}>
          <Icon name="x" size={22} />
        </button>
      </div>
      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        <div>
          <div className="text-4xl font-bold tracking-tight tabular-nums">{money(j.priceCents)}</div>
          <div className="mt-1 text-lg">{j.title[lang]}</div>
        </div>
        <table className="w-full text-base">
          <tbody>
            {rows.map(([k, v]) => (
              <tr key={k} className="border-b">
                <th scope="row" className="w-28 py-2.5 pr-3 text-left align-top font-normal text-muted-foreground">
                  {k}
                </th>
                <td className="py-2.5">{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <RequesterLine e={e} hint />
        <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          <li>{t("grab.bulletFixed")}</li>
          <li>{t("grab.bulletAbandon")}</li>
          <li>{t(j.delivery ? "grab.bulletRevealPickup" : "grab.bulletReveal")}</li>
        </ul>
      </div>
      <div className="border-t p-4">
        <button
          onPointerDown={() => setHolding(true)}
          onPointerUp={() => setHolding(false)}
          onPointerLeave={() => setHolding(false)}
          onKeyDown={holdKey(true)}
          onKeyUp={holdKey(false)}
          className={`${BTN_GRAB} relative h-20 w-full overflow-hidden rounded-2xl select-none`}
        >
          <span className="absolute inset-y-0 left-0 bg-foreground/25" style={{ width: `${progress}%` }} aria-hidden="true" />
          <span className="relative">{holding ? t("grab.holding") : t("grab.hold")}</span>
        </button>
      </div>
    </div>
  );
}
