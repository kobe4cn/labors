// PROTOTYPE — 方案 A：卡片流。大卡片列表 → 全屏详情 → 底部弹层确认 → 结果页。
import { useState } from "react";
import {
  CATEGORIES,
  PHASES,
  SERVICE_AREA_BASE,
  mmss,
  money,
  reliabilityLevel,
  type CategoryKey,
  type EvaluatedJob,
} from "./data";
import {
  RevealedDetails,
  SecuredFacts,
  TranslatedJobText,
  catName,
  equipmentText,
  phaseColor,
  retentionLine,
  type VariantProps,
} from "./shared";

export const name = "卡片流";

export function VariantA(p: VariantProps) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<null | "pending" | "ok" | "taken">(null);
  const [snap, setSnap] = useState<EvaluatedJob | null>(null); // Grab 失败后 Job 会从列表消失，保留快照
  const open = p.data.find((e) => e.job.id === openId) ?? null;
  const lang = p.worker.lang;
  const rl = reliabilityLevel(p.worker.reliability);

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
    <div className="relative h-full overflow-hidden bg-gray-50">
      <div className="h-full overflow-y-auto pb-6">
        <header className="sticky top-0 z-10 bg-white px-4 pt-4 pb-2 shadow-sm">
          <div className="flex items-center justify-between">
            <h1 className="text-xl font-bold">附近的 Job</h1>
            <button
              className="rounded-full border px-3 py-1 text-xs"
              onClick={() =>
                p.setWorker((w) => ({ ...w, radiusKm: w.radiusKm === 10 ? 20 : w.radiusKm === 20 ? 40 : 10 }))
              }
            >
              📍 {SERVICE_AREA_BASE.split(",")[0]} · {p.worker.radiusKm}km ▾
            </button>
          </div>
          <div className="-mx-4 mt-2 flex gap-2 overflow-x-auto px-4 pb-1">
            <Chip on={p.worker.categoryFilter.length === 0} onClick={() => p.setWorker((w) => ({ ...w, categoryFilter: [] }))}>
              全部
            </Chip>
            {(Object.keys(CATEGORIES) as CategoryKey[]).map((c) => (
              <Chip key={c} on={p.worker.categoryFilter.includes(c)} onClick={() => toggleCat(c)}>
                {CATEGORIES[c].icon} {CATEGORIES[c].name[lang]}
              </Chip>
            ))}
          </div>
        </header>

        {rl !== "ok" && (
          <div className={`mx-4 mt-3 rounded-xl p-3 text-sm ${rl === "restricted" ? "bg-red-100 text-red-900" : "bg-amber-100 text-amber-900"}`}>
            <b>Reliability {p.worker.reliability}</b>
            {rl === "restricted"
              ? "：Grab 已暂停。你仍可浏览 Job。按时完成手上的 Assignment、30 天内不再 Abandonment 即可恢复。"
              : "：接近受限。再发生一次 Abandonment 可能会暂停 Grab。"}
          </div>
        )}

        <div className="space-y-3 p-4">
          {p.data.length === 0 && <p className="py-10 text-center text-gray-500">没有符合条件的 Job</p>}
          {p.data.map((e) => (
            <Card key={e.job.id} e={e} lang={lang} onOpen={() => setOpenId(e.job.id)} />
          ))}
        </div>
      </div>

      {open && (
        <div className="absolute inset-0 z-20 flex flex-col bg-white">
          <div className="flex items-center gap-2 border-b px-3 py-3">
            <button className="px-2 text-lg" onClick={() => { setOpenId(null); setResult(null); }}>
              ←
            </button>
            <span className="font-semibold">
              {CATEGORIES[open.job.category].icon} {catName(open.job, lang)}
            </span>
          </div>
          <div className="flex-1 space-y-4 overflow-y-auto p-4">
            <div className="text-3xl font-bold">{money(open.job.priceCents)}</div>
            <div className="-mt-3 text-xs text-gray-500">一口价，不议价 · {retentionLine(open.job)}</div>
            <PhaseTimeline e={open} />
            <TranslatedJobText job={open.job} lang={lang} titleClass="text-lg font-semibold" />
            <dl className="grid grid-cols-[88px_1fr] gap-y-2 text-sm">
              <dt className="text-gray-500">地点</dt>
              <dd>
                {open.job.delivery
                  ? `${open.job.delivery.pickupSuburb} → ${open.job.delivery.dropoffSuburb}`
                  : open.job.suburb}{" "}
                · {open.job.distanceKm}km
                <div className="text-xs text-gray-400">Grab 后显示详细地址</div>
              </dd>
              <dt className="text-gray-500">Time Window</dt>
              <dd>{open.job.timeWindow}</dd>
              {open.job.equipment.length > 0 && (
                <>
                  <dt className="text-gray-500">Equipment</dt>
                  <dd>{equipmentText(open.job)}</dd>
                </>
              )}
              {open.job.delivery && (
                <>
                  <dt className="text-gray-500">货物</dt>
                  <dd>{open.job.delivery.load}</dd>
                </>
              )}
              <dt className="text-gray-500">Requester</dt>
              <dd>
                {open.requester.name}（{open.requester.kind}）· ★{open.requester.rating}
              </dd>
            </dl>
            {open.warnings.map((w) => (
              <div key={w.code} className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
                ⚠️ {w.title}
                {w.detail && <div className="text-xs">{w.detail}</div>}
              </div>
            ))}
            {open.blockers.map((b) => (
              <div key={b.code} className="rounded-lg bg-red-50 p-3 text-sm text-red-900">
                <b>🚫 {b.title}</b>
                <div className="text-xs">{b.detail}</div>
              </div>
            ))}
            {open.status === "mine" && (
              <div className="space-y-3 rounded-xl border border-emerald-300 p-3">
                <SecuredFacts job={open.job} />
                <RevealedDetails e={open} />
              </div>
            )}
          </div>
          {open.status === "open" && (
            <div className="border-t p-3">
              <button
                disabled={!open.canGrab}
                onClick={() => setConfirming(true)}
                className="w-full rounded-xl bg-emerald-600 py-4 text-lg font-bold text-white disabled:bg-gray-300 disabled:text-gray-600"
              >
                {open.canGrab
                  ? `Grab · ${money(open.job.priceCents)}`
                  : open.opensForMeInSec != null
                    ? `${mmss(open.opensForMeInSec)} 后对你开放`
                    : "暂时不能 Grab"}
              </button>
            </div>
          )}

          {confirming && (
            <div className="absolute inset-0 flex items-end bg-black/40" onClick={() => setConfirming(false)}>
              <div className="w-full space-y-3 rounded-t-2xl bg-white p-5" onClick={(ev) => ev.stopPropagation()}>
                <h2 className="text-lg font-bold">确认 Grab？</h2>
                <p className="text-sm text-gray-600">
                  以 <b>{money(open.job.priceCents)}</b> 一口价认领。先到先得，不能议价。Grab 后如果放弃（Abandonment），会扣减
                  Reliability。
                </p>
                <ul className="space-y-1 rounded-lg bg-gray-50 p-3 text-sm">
                  <li>🕒 {open.job.timeWindow}</li>
                  <li>📍 {open.job.suburb} · {open.job.distanceKm}km</li>
                  {open.job.equipment.length > 0 && <li>🛻 需要 {equipmentText(open.job)}</li>}
                  <li>💰 {retentionLine(open.job)}</li>
                </ul>
                <button onClick={doGrab} className="w-full rounded-xl bg-emerald-600 py-4 text-lg font-bold text-white">
                  确认 Grab
                </button>
                <button onClick={() => setConfirming(false)} className="w-full py-2 text-gray-500">
                  再想想
                </button>
              </div>
            </div>
          )}

        </div>
      )}
          {result && snap && (
            <div className="absolute inset-0 z-30 flex flex-col bg-white p-6">
              {result === "pending" && <div className="m-auto animate-pulse text-lg">正在 Grab…</div>}
              {result === "taken" && (
                <div className="m-auto space-y-4 text-center">
                  <div className="text-5xl">😕</div>
                  <h2 className="text-xl font-bold">慢了一步</h2>
                  <p className="text-gray-600">这个 Job 已被其他 Worker Grab。你没有被扣任何费用，也不影响 Reliability。</p>
                  <button
                    className="w-full rounded-xl bg-gray-900 py-3 font-semibold text-white"
                    onClick={() => { setResult(null); setOpenId(null); }}
                  >
                    看看其他 Job
                  </button>
                </div>
              )}
              {result === "ok" && (
                <div className="my-auto space-y-4">
                  <div className="text-center text-5xl">🎉</div>
                  <h2 className="text-center text-xl font-bold">Grab 成功</h2>
                  <SecuredFacts job={snap.job} />
                  <div className="rounded-xl bg-gray-50 p-3">
                    <RevealedDetails e={snap} />
                  </div>
                  <button className="w-full rounded-xl bg-gray-900 py-3 font-semibold text-white" onClick={() => setResult(null)}>
                    查看 Assignment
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
      className={`shrink-0 rounded-full border px-3 py-1 text-sm ${on ? "border-gray-900 bg-gray-900 text-white" : "bg-white"}`}
    >
      {children}
    </button>
  );
}

function PhaseBadge({ e }: { e: EvaluatedJob }) {
  if (e.status === "mine") return <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs text-emerald-800">已 Grab</span>;
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs ${phaseColor(e.phase.phase)}`}>
      {PHASES[e.phase.phase].short}
      {e.phase.endsInSec != null && ` · 剩 ${mmss(e.phase.endsInSec)}`}
    </span>
  );
}

function Card({ e, lang, onOpen }: { e: EvaluatedJob; lang: VariantProps["worker"]["lang"]; onOpen: () => void }) {
  const j = e.job;
  return (
    <div role="button" tabIndex={0} onClick={onOpen} className={`block w-full cursor-pointer rounded-2xl bg-white p-4 text-left shadow-sm ${e.inMyPhase ? "" : "opacity-60"}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>
            {CATEGORIES[j.category].icon} {catName(j, lang)}
          </span>
          <PhaseBadge e={e} />
        </div>
        <div className="text-xl font-bold">{money(j.priceCents)}</div>
      </div>
      <div className="mt-2">
        <TranslatedJobText job={j} lang={lang} showBody={false} />
      </div>
      <div className="mt-2 space-y-0.5 text-sm text-gray-600">
        <div>
          📍 {j.delivery ? `${j.delivery.pickupSuburb} → ${j.delivery.dropoffSuburb}` : j.suburb} · {j.distanceKm}km
        </div>
        <div>🕒 {j.timeWindow}</div>
        {j.equipment.length > 0 && <div>🛻 需要 {equipmentText(j)}</div>}
      </div>
      <div className="mt-3 border-t pt-2 text-sm">
        {e.status === "mine" ? (
          <span className="text-emerald-700">✓ 已是你的 Assignment</span>
        ) : e.canGrab ? (
          <span className="font-medium text-emerald-700">
            ● 你可以 Grab{e.phase.phase === "favorite" && "（你是这个 Requester 的 Favorite）"}
          </span>
        ) : e.opensForMeInSec != null && e.blockers.length === 1 ? (
          <span className="text-violet-700">⏳ {mmss(e.opensForMeInSec)} 后对你开放</span>
        ) : (
          <span className="text-red-700">🚫 {e.blockers[0]?.title}</span>
        )}
      </div>
    </div>
  );
}

function PhaseTimeline({ e }: { e: EvaluatedJob }) {
  if (e.status === "mine") return null;
  return (
    <div className="rounded-xl bg-gray-50 p-3">
      <div className="flex gap-1">
        {e.phase.sequence.map((s) => {
          const current = s.key === e.phase.phase;
          const past = s.endSec != null && e.phase.elapsedSec >= s.endSec;
          return (
            <div key={s.key} className="flex-1">
              <div className={`h-1.5 rounded ${current ? "bg-violet-600" : past ? "bg-gray-400" : "bg-gray-200"}`} />
              <div className={`mt-1 text-[11px] ${current ? "font-semibold text-violet-700" : "text-gray-500"}`}>
                {PHASES[s.key].label}
                {s.key !== "public" && ` ${PHASES[s.key].minutes}′`}
              </div>
            </div>
          );
        })}
      </div>
      <div className="mt-2 text-sm">
        现在：<b>{PHASES[e.phase.phase].label}</b>
        {e.phase.endsInSec != null && <>，{mmss(e.phase.endsInSec)} 后进入下一阶段</>}
        <br />
        <span className={e.inMyPhase ? "text-emerald-700" : "text-violet-700"}>
          {e.inMyPhase
            ? "你在当前阶段有资格 Grab"
            : e.opensForMeInSec != null
              ? `你要等 ${mmss(e.opensForMeInSec)} 后才能 Grab`
              : "你在后续阶段也没有资格"}
        </span>
      </div>
    </div>
  );
}
