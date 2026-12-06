// PROTOTYPE — 方案 C：紧凑表格 + 大按钮。按「能不能抢」分组，每行右侧一个大 Grab 按钮；按住确认。
import { useEffect, useRef, useState } from "react";
import {
  CATEGORIES,
  PHASES,
  TIERS,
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

export const name = "紧凑表格 + 大按钮";

export function VariantC(p: VariantProps) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<EvaluatedJob | null>(null);
  const [banner, setBanner] = useState<null | { ok: boolean; e: EvaluatedJob }>(null);
  const [showFilter, setShowFilter] = useState(false);
  const lang = p.worker.lang;
  const rl = reliabilityLevel(p.worker.reliability);
  const mineCount = Object.values(p.statuses).filter((s) => s === "mine").length;
  const tier = TIERS[p.worker.tier];

  const groups = [
    { key: "mine", title: "我的 Assignment", items: p.data.filter((e) => e.status === "mine") },
    { key: "grab", title: "现在可以 Grab", items: p.data.filter((e) => e.status === "open" && e.canGrab) },
    { key: "soon", title: "即将对你开放", items: p.data.filter((e) => e.status === "open" && !e.canGrab && !e.inMyPhase) },
    { key: "no", title: "暂时不能 Grab", items: p.data.filter((e) => e.status === "open" && !e.canGrab && e.inMyPhase) },
  ].filter((g) => g.items.length);

  return (
    <div className="relative h-full overflow-hidden bg-white text-[13px]">
      <div className="h-full overflow-y-auto">
        <div className="sticky top-0 z-10 border-b bg-white">
          <div className="flex items-center justify-between bg-gray-900 px-3 py-2 text-xs text-white">
            <span>
              Tier <b>{tier.label}</b>
            </span>
            <span className={rl === "ok" ? "" : rl === "warn" ? "text-amber-300" : "text-red-300"}>
              Reliability <b>{p.worker.reliability}</b>
            </span>
            <span>
              进行中 <b>{p.worker.activeAssignments + mineCount}/{tier.maxAssignments}</b>
            </span>
          </div>
          <button className="flex w-full items-center justify-between px-3 py-2" onClick={() => setShowFilter((v) => !v)}>
            <span>
              📍 Albany {p.worker.radiusKm}km ·{" "}
              {p.worker.categoryFilter.length ? p.worker.categoryFilter.map((c) => CATEGORIES[c].name[lang]).join("、") : "全部 Category"}
            </span>
            <span className="text-blue-600">筛选 {showFilter ? "▴" : "▾"}</span>
          </button>
          {showFilter && (
            <div className="space-y-2 border-t bg-gray-50 px-3 py-2">
              <div className="flex gap-1">
                {[10, 20, 40].map((r) => (
                  <button
                    key={r}
                    onClick={() => p.setWorker((w) => ({ ...w, radiusKm: r }))}
                    className={`flex-1 rounded border py-1.5 ${p.worker.radiusKm === r ? "bg-gray-900 text-white" : "bg-white"}`}
                  >
                    {r}km
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-3 gap-1">
                {(Object.keys(CATEGORIES) as CategoryKey[]).map((c) => {
                  const on = p.worker.categoryFilter.includes(c);
                  return (
                    <button
                      key={c}
                      onClick={() =>
                        p.setWorker((w) => ({
                          ...w,
                          categoryFilter: on ? w.categoryFilter.filter((x) => x !== c) : [...w.categoryFilter, c],
                        }))
                      }
                      className={`rounded border py-1.5 ${on ? "bg-gray-900 text-white" : "bg-white"}`}
                    >
                      {CATEGORIES[c].icon} {CATEGORIES[c].name[lang]}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <div className="flex items-center gap-1 border-t px-3 py-1.5 text-[11px] text-gray-500">
            开放顺序：<span className="rounded bg-pink-100 px-1 text-pink-800">Favorite 30′</span>→
            <span className="rounded bg-violet-100 px-1 text-violet-800">Priority 10′</span>→
            <span className="rounded bg-gray-100 px-1">公开</span>
          </div>
        </div>

        {rl === "restricted" && (
          <div className="bg-red-600 px-3 py-2 text-white">
            Grab 已暂停：Reliability {p.worker.reliability} 低于 60。按时完成手上的 Assignment、30 天内不再 Abandonment 即可恢复。
          </div>
        )}
        {rl === "warn" && <div className="bg-amber-100 px-3 py-2 text-amber-900">Reliability {p.worker.reliability}，再 Abandonment 一次可能暂停 Grab。</div>}

        {groups.map((g) => (
          <section key={g.key}>
            <h2 className="bg-gray-100 px-3 py-1 text-[11px] font-semibold uppercase tracking-wide text-gray-600">
              {g.title}（{g.items.length}）
            </h2>
            {g.items.map((e) => (
              <Row
                key={e.job.id}
                e={e}
                lang={lang}
                expanded={expanded === e.job.id}
                onToggle={() => setExpanded((x) => (x === e.job.id ? null : e.job.id))}
                onGrab={() => setConfirm(e)}
              />
            ))}
          </section>
        ))}
        {groups.length === 0 && <p className="py-10 text-center text-gray-500">没有符合条件的 Job</p>}
        <div className="h-8" />
      </div>

      {banner && (
        <div
          className={`absolute inset-x-2 top-2 z-30 rounded-xl p-3 shadow-lg ${banner.ok ? "bg-emerald-600 text-white" : "bg-red-600 text-white"}`}
          onClick={() => setBanner(null)}
        >
          {banner.ok ? (
            <>
              <b>✓ Grab 成功</b>：Secured Amount {money(banner.e.job.priceCents)} 已托管，尚未打款。
              <div className="text-xs opacity-90">{retentionLine(banner.e.job)} · 已移到「我的 Assignment」，点开查看地址和电话</div>
            </>
          ) : (
            <>
              <b>✗ 已被其他 Worker Grab</b>：「{banner.e.job.title[lang]}」
              <div className="text-xs opacity-90">先到先得，你没有任何损失。点击关闭。</div>
            </>
          )}
        </div>
      )}

      {confirm && (
        <ConfirmScreen
          e={confirm}
          lang={lang}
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

function Row({
  e,
  lang,
  expanded,
  onToggle,
  onGrab,
}: {
  e: EvaluatedJob;
  lang: VariantProps["worker"]["lang"];
  expanded: boolean;
  onToggle: () => void;
  onGrab: () => void;
}) {
  const j = e.job;
  const soon = !e.inMyPhase && e.opensForMeInSec != null && e.blockers.length === 1;
  return (
    <div className="border-b">
      <div className="flex items-stretch">
        <div role="button" tabIndex={0} onClick={onToggle} className="min-w-0 flex-1 cursor-pointer px-3 py-2 text-left">
          <div className="flex items-baseline gap-2">
            <span className="text-base font-bold">{money(j.priceCents)}</span>
            <span className="truncate">
              {CATEGORIES[j.category].icon} {j.title[lang]}
            </span>
          </div>
          <div className="truncate text-[11px] text-gray-500">
            {j.delivery ? `${j.delivery.pickupSuburb}→${j.delivery.dropoffSuburb}` : j.suburb} {j.distanceKm}km · {j.timeWindow}
            {j.equipment.length > 0 && ` · 🛻${equipmentText(j)}`}
          </div>
          <div className="text-[11px]">
            {e.status === "mine" ? (
              <span className="text-emerald-700">Secured · 已托管未打款</span>
            ) : (
              <>
                <span className={e.phase.phase === "favorite" ? "text-pink-700" : e.phase.phase === "priority" ? "text-violet-700" : "text-gray-500"}>
                  {PHASES[e.phase.phase].short}
                  {e.phase.endsInSec != null && ` 剩${mmss(e.phase.endsInSec)}`}
                </span>
                {e.blockers.length > 0 && !soon && <span className="text-red-600"> · {e.blockers[0].title}</span>}
                {e.warnings.some((w) => w.code === "risk") && <span className="text-amber-600"> · ⚠ Requester 风险</span>}
              </>
            )}
          </div>
        </div>
        {e.status === "open" && (
          <button
            onClick={e.canGrab ? onGrab : onToggle}
            className={`w-20 shrink-0 text-sm font-bold ${
              e.canGrab ? "bg-emerald-600 text-white active:bg-emerald-700" : soon ? "bg-violet-50 text-violet-700" : "bg-gray-100 text-gray-400"
            }`}
          >
            {e.canGrab ? "GRAB" : soon ? mmss(e.opensForMeInSec!) : "原因"}
          </button>
        )}
      </div>
      {expanded && (
        <div className="space-y-2 bg-gray-50 px-3 py-3">
          <TranslatedJobText job={j} lang={lang} titleClass="font-semibold" />
          <div className="grid grid-cols-2 gap-1 text-[12px] text-gray-600">
            <span>{catName(j, lang)}</span>
            <span>{retentionLine(j)}</span>
            <span>
              {e.requester.name} ★{e.requester.rating}
            </span>
            {j.delivery && <span>{j.delivery.load}</span>}
          </div>
          {[...e.blockers, ...e.warnings].map((b) => (
            <div key={b.code} className={`text-[12px] ${e.blockers.includes(b) ? "text-red-700" : "text-amber-700"}`}>
              • <b>{b.title}</b> {b.detail}
            </div>
          ))}
          {e.status === "mine" && (
            <div className="space-y-2 rounded border border-emerald-300 bg-white p-2">
              <SecuredFacts job={j} compact />
              <RevealedDetails e={e} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ConfirmScreen({
  e,
  lang,
  onCancel,
  onConfirm,
}: {
  e: EvaluatedJob;
  lang: VariantProps["worker"]["lang"];
  onCancel: () => void;
  onConfirm: () => void;
}) {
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
  return (
    <div className="absolute inset-0 z-20 flex flex-col bg-white">
      <div className="flex-1 space-y-3 overflow-y-auto p-4">
        <button onClick={onCancel} className="text-blue-600">
          ✕ 取消
        </button>
        <div className="text-sm text-gray-500">确认 Grab</div>
        <div className="text-4xl font-bold">{money(j.priceCents)}</div>
        <div className="text-gray-700">{j.title[lang]}</div>
        <table className="w-full text-sm">
          <tbody className="[&_td]:border-b [&_td]:py-2">
            <tr>
              <td className="text-gray-500">Category</td>
              <td>{catName(j, lang)}</td>
            </tr>
            <tr>
              <td className="text-gray-500">Time Window</td>
              <td>{j.timeWindow}</td>
            </tr>
            <tr>
              <td className="text-gray-500">地点</td>
              <td>
                {j.suburb} · {j.distanceKm}km
              </td>
            </tr>
            {j.equipment.length > 0 && (
              <tr>
                <td className="text-gray-500">Equipment</td>
                <td>{equipmentText(j)}</td>
              </tr>
            )}
            <tr>
              <td className="text-gray-500">付款</td>
              <td>{retentionLine(j)}</td>
            </tr>
          </tbody>
        </table>
        <ul className="list-disc space-y-1 pl-5 text-xs text-gray-600">
          <li>一口价，先到先得，不能议价。</li>
          <li>Grab 后放弃（Abandonment）会扣减 Reliability；开工前 24 小时内放弃扣得更多。</li>
          <li>Grab 成功后才显示详细地址{j.delivery && "、Pickup Reference"}和 Requester 电话。</li>
        </ul>
      </div>
      <div className="p-4">
        <button
          onPointerDown={() => setHolding(true)}
          onPointerUp={() => setHolding(false)}
          onPointerLeave={() => setHolding(false)}
          className="relative h-20 w-full overflow-hidden rounded-2xl bg-emerald-700 text-xl font-bold text-white select-none"
        >
          <span className="absolute inset-y-0 left-0 bg-emerald-400/60" style={{ width: `${progress}%` }} />
          <span className="relative">{holding ? "继续按住…" : "按住 1 秒确认 Grab"}</span>
        </button>
      </div>
    </div>
  );
}
