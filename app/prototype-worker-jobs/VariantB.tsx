// PROTOTYPE — 方案 B：地图与列表结合。上半屏假地图 + Service Area 圈，下半屏底部抽屉；Grab 用「滑动确认」。
import { useEffect, useState } from "react";
import {
  CATEGORIES,
  PHASES,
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
  retentionLine,
  type VariantProps,
} from "./shared";

export const name = "地图 + 列表";

function pinState(e: EvaluatedJob) {
  if (e.status === "mine") return "mine";
  if (e.canGrab) return "grab";
  if (e.opensForMeInSec != null && e.blockers.length === 1) return "soon";
  return "no";
}
const PIN_CLASS: Record<string, string> = {
  mine: "bg-emerald-700 text-white",
  grab: "bg-emerald-500 text-white",
  soon: "bg-violet-500 text-white",
  no: "bg-gray-400 text-white",
};

export function VariantB(p: VariantProps) {
  const [selId, setSelId] = useState<string | null>(null);
  const [result, setResult] = useState<null | { state: "ok" | "taken"; e: EvaluatedJob }>(null);
  const sel = p.data.find((e) => e.job.id === selId) ?? null;
  const lang = p.worker.lang;
  const rl = reliabilityLevel(p.worker.reliability);
  const counts = {
    grab: p.data.filter((e) => pinState(e) === "grab").length,
    soon: p.data.filter((e) => pinState(e) === "soon").length,
    no: p.data.filter((e) => pinState(e) === "no").length,
  };

  return (
    <div className="relative flex h-full flex-col overflow-hidden bg-white">
      {/* 假地图 */}
      <div
        className="relative h-[42%] shrink-0 overflow-hidden bg-[#e8efe3]"
        style={{
          backgroundImage:
            "linear-gradient(#d6e0cf 1px, transparent 1px), linear-gradient(90deg, #d6e0cf 1px, transparent 1px)",
          backgroundSize: "28px 28px",
        }}
        onClick={() => setSelId(null)}
      >
        <div className="absolute right-0 top-0 h-full w-[22%] bg-[#bcd7ec]" title="Hauraki Gulf" />
        <div
          className="absolute rounded-full border-2 border-dashed border-blue-500 bg-blue-500/10"
          style={{
            left: "50%",
            top: "45%",
            width: `${p.worker.radiusKm * 4.5}%`,
            aspectRatio: "1",
            transform: "translate(-50%, -50%)",
          }}
        />
        <div className="absolute h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-blue-600" style={{ left: "50%", top: "45%" }} />
        {p.data.map((e) => (
          <button
            key={e.job.id}
            onClick={(ev) => {
              ev.stopPropagation();
              setSelId(e.job.id);
            }}
            className={`absolute -translate-x-1/2 -translate-y-full rounded-full px-2 py-0.5 text-xs font-bold shadow ${PIN_CLASS[pinState(e)]} ${selId === e.job.id ? "z-10 scale-125 ring-2 ring-black" : ""}`}
            style={{ left: `${e.job.mapX}%`, top: `${e.job.mapY + 8}%` }}
          >
            {CATEGORIES[e.job.category].icon}
            {money(e.job.priceCents).replace(".00", "")}
          </button>
        ))}
        <div className="absolute left-2 top-2 flex gap-2">
          <select
            className="rounded-full bg-white px-3 py-1 text-xs shadow"
            value={p.worker.radiusKm}
            onChange={(ev) => p.setWorker((w) => ({ ...w, radiusKm: Number(ev.target.value) }))}
            onClick={(ev) => ev.stopPropagation()}
          >
            {[10, 20, 40].map((r) => (
              <option key={r} value={r}>
                Albany · {r}km
              </option>
            ))}
          </select>
          <select
            className="rounded-full bg-white px-3 py-1 text-xs shadow"
            value={p.worker.categoryFilter[0] ?? ""}
            onChange={(ev) =>
              p.setWorker((w) => ({ ...w, categoryFilter: ev.target.value ? [ev.target.value as CategoryKey] : [] }))
            }
            onClick={(ev) => ev.stopPropagation()}
          >
            <option value="">全部 Category</option>
            {(Object.keys(CATEGORIES) as CategoryKey[]).map((c) => (
              <option key={c} value={c}>
                {CATEGORIES[c].icon} {CATEGORIES[c].name[lang]}
              </option>
            ))}
          </select>
        </div>
        <div className="absolute bottom-2 left-2 flex gap-2 text-[10px]">
          <Legend c="bg-emerald-500" t="可 Grab" />
          <Legend c="bg-violet-500" t="即将开放" />
          <Legend c="bg-gray-400" t="不能 Grab" />
        </div>
      </div>

      {/* 底部抽屉 */}
      <div className="-mt-4 flex min-h-0 flex-1 flex-col rounded-t-2xl bg-white shadow-[0_-4px_12px_rgba(0,0,0,0.08)]">
        <div className="mx-auto mt-2 h-1 w-10 rounded bg-gray-300" />
        {rl !== "ok" && (
          <div className={`mx-3 mt-2 rounded-lg px-3 py-2 text-xs ${rl === "restricted" ? "bg-red-100 text-red-900" : "bg-amber-100 text-amber-900"}`}>
            Reliability {p.worker.reliability}：{rl === "restricted" ? "Grab 已暂停，可浏览不可抢" : "接近受限，避免 Abandonment"}
          </div>
        )}
        {!sel ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="px-4 py-2 text-sm text-gray-600">
              <b className="text-emerald-700">{counts.grab}</b> 个可 Grab · <b className="text-violet-700">{counts.soon}</b> 个即将开放 ·{" "}
              {counts.no} 个不能 Grab
            </div>
            {p.data.map((e) => (
              <button key={e.job.id} onClick={() => setSelId(e.job.id)} className="flex w-full items-center gap-3 border-t px-4 py-3 text-left">
                <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${PIN_CLASS[pinState(e)].split(" ")[0]}`} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium">{e.job.title[lang]}</div>
                  <div className="truncate text-xs text-gray-500">
                    {catName(e.job, lang)} · {e.job.suburb} {e.job.distanceKm}km · {e.job.timeWindow}
                    {e.job.equipment.length > 0 && ` · ${equipmentText(e.job)}`}
                  </div>
                </div>
                <div className="text-right">
                  <div className="font-bold">{money(e.job.priceCents)}</div>
                  <div className="text-[10px] text-gray-500">
                    {e.status === "mine" ? "已 Grab" : e.phase.endsInSec != null ? `${PHASES[e.phase.phase].short} ${mmss(e.phase.endsInSec)}` : "公开"}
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
        <div className="absolute inset-x-0 bottom-0 z-30 space-y-3 rounded-t-2xl bg-white p-5 shadow-[0_-8px_24px_rgba(0,0,0,0.2)]">
          {result.state === "taken" ? (
            <>
              <h2 className="text-lg font-bold">❌ 已被其他 Worker Grab</h2>
              <p className="text-sm text-gray-600">先到先得，别人比你早了几秒。地图上已移除这个 Job。</p>
            </>
          ) : (
            <>
              <h2 className="text-lg font-bold text-emerald-700">✅ 已 Grab，Assignment 已建立</h2>
              <SecuredFacts job={result.e.job} compact />
              <RevealedDetails e={result.e} />
            </>
          )}
          <button
            className="w-full rounded-xl bg-gray-900 py-3 font-semibold text-white"
            onClick={() => {
              setResult(null);
              if (result.state === "taken") setSelId(null);
            }}
          >
            好的
          </button>
        </div>
      )}
    </div>
  );
}

function Legend({ c, t }: { c: string; t: string }) {
  return (
    <span className="flex items-center gap-1 rounded bg-white/80 px-1.5 py-0.5">
      <span className={`h-2 w-2 rounded-full ${c}`} />
      {t}
    </span>
  );
}

function Ring({ e }: { e: EvaluatedJob }) {
  const seg = e.phase.sequence.find((s) => s.key === e.phase.phase)!;
  const total = seg.endSec != null ? seg.endSec - seg.startSec : 1;
  const left = e.phase.endsInSec ?? 0;
  const frac = seg.endSec != null ? left / total : 1;
  const color = e.phase.phase === "favorite" ? "#db2777" : e.phase.phase === "priority" ? "#7c3aed" : "#9ca3af";
  return (
    <div className="relative h-16 w-16 shrink-0">
      <svg viewBox="0 0 36 36" className="h-16 w-16 -rotate-90">
        <circle cx="18" cy="18" r="15.5" fill="none" stroke="#eee" strokeWidth="3" />
        <circle cx="18" cy="18" r="15.5" fill="none" stroke={color} strokeWidth="3" strokeDasharray={`${frac * 97.4} 97.4`} />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center text-[10px] leading-tight">
        <b>{PHASES[e.phase.phase].short}</b>
        {e.phase.endsInSec != null && <span>{mmss(left)}</span>}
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
  const lang = p.worker.lang;
  const [slide, setSlide] = useState(0);
  useEffect(() => {
    if (slide >= 98) {
      setSlide(0);
      onResult(p.grab(e.job.id));
    }
  }, [slide]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-3">
        <button className="text-sm text-blue-600" onClick={onBack}>
          ← 列表
        </button>
        <div className="flex items-center gap-3">
          {e.status !== "mine" && <Ring e={e} />}
          <div className="min-w-0 flex-1">
            <div className="text-xs text-gray-500">
              {CATEGORIES[e.job.category].icon} {catName(e.job, lang)} · {e.job.suburb} {e.job.distanceKm}km
            </div>
            <div className="text-2xl font-bold">{money(e.job.priceCents)}</div>
            <div className="text-xs text-gray-500">{retentionLine(e.job)}</div>
          </div>
        </div>
        {e.status !== "mine" && (
          <div className={`rounded-lg px-3 py-2 text-sm ${e.inMyPhase ? "bg-emerald-50 text-emerald-800" : "bg-violet-50 text-violet-800"}`}>
            {e.phase.phase === "favorite" && (e.inMyPhase ? "Favorite 专属期：你是这个 Requester 的 Favorite，可以抢先 Grab。" : "Favorite 专属期：只对 Requester 收藏的 Worker 开放。")}
            {e.phase.phase === "priority" && (e.inMyPhase ? "Priority Window：你的 Tier 可以提前 Grab。" : "Priority Window：只对资深和认证 Tier 开放。")}
            {e.phase.phase === "public" && "已公开，所有符合条件的 Worker 都能 Grab。"}
            {!e.inMyPhase && e.opensForMeInSec != null && ` ${mmss(e.opensForMeInSec)} 后对你开放。`}
          </div>
        )}
        <TranslatedJobText job={e.job} lang={lang} />
        <div className="text-sm text-gray-700">
          🕒 {e.job.timeWindow}
          {e.job.delivery && (
            <>
              <br />
              🚚 {e.job.delivery.pickupSuburb} → {e.job.delivery.dropoffSuburb} · {e.job.delivery.load}
            </>
          )}
          {e.job.equipment.length > 0 && (
            <>
              <br />
              🛻 需要 {equipmentText(e.job)}
            </>
          )}
          <br />
          👤 {e.requester.name} ★{e.requester.rating}
        </div>
        {[...e.blockers, ...e.warnings].map((b) => (
          <div key={b.code} className={`rounded-lg p-2 text-xs ${e.blockers.includes(b) ? "bg-red-50 text-red-900" : "bg-amber-50 text-amber-900"}`}>
            <b>{b.title}</b> {b.detail}
          </div>
        ))}
        {e.status === "mine" && (
          <div className="space-y-2 rounded-xl border border-emerald-300 p-3">
            <SecuredFacts job={e.job} compact />
            <RevealedDetails e={e} />
          </div>
        )}
      </div>
      {e.status === "open" && (
        <div className="border-t p-3">
          {e.canGrab ? (
            <div className="relative h-14 overflow-hidden rounded-full bg-emerald-100">
              <div className="absolute inset-y-0 left-0 bg-emerald-500" style={{ width: `${Math.max(slide, 14)}%` }} />
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center font-semibold text-emerald-900">
                滑动 Grab · {money(e.job.priceCents)} 一口价 →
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
                aria-label="滑动确认 Grab"
              />
            </div>
          ) : (
            <div className="rounded-full bg-gray-100 py-4 text-center text-sm text-gray-600">
              {e.opensForMeInSec != null && e.blockers.length === 1 ? `⏳ ${mmss(e.opensForMeInSec)} 后可 Grab` : `🚫 ${e.blockers[0]?.title}`}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
