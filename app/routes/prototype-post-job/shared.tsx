// PROTOTYPE — 各方案共用的小部件（不共用布局）。
import { useState } from "react";
import {
  CATEGORIES,
  EQUIPMENT,
  money,
  POSITION_LABEL,
  type Computed,
  type EquipmentId,
  type PostJobForm,
} from "./model";

export type VariantProps = {
  form: PostJobForm;
  set: <K extends keyof PostJobForm>(key: K, value: PostJobForm[K]) => void;
  setForm: (f: PostJobForm) => void;
  c: Computed;
  onPublish: () => void;
};

export const inputCls =
  "w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:outline-none focus:ring-2 focus:ring-emerald-600/20";

export const labelCls = "block text-sm font-medium text-slate-700 mb-1";

export function positionTone(kind: string) {
  switch (kind) {
    case "far-below":
      return "text-amber-800 bg-amber-50 border-amber-300";
    case "below":
      return "text-amber-700 bg-amber-50 border-amber-200";
    case "above":
      return "text-sky-700 bg-sky-50 border-sky-200";
    case "within-low":
    case "within-high":
      return "text-emerald-700 bg-emerald-50 border-emerald-200";
    default:
      return "text-slate-500 bg-slate-50 border-slate-200";
  }
}

/** Price Guide 区间条：阴影为参考区间，竖线为中位，圆点为当前出价 */
export function PriceGuideBar({ c, tall = false }: { c: Computed; tall?: boolean }) {
  const g = c.guide;
  if (!g) return null;
  const min = Math.round(g.lowCents * 0.5);
  const max = Math.round(g.highCents * 1.35);
  const pct = (v: number) => Math.min(100, Math.max(0, ((v - min) / (max - min)) * 100));
  const p = c.priceCents;
  return (
    <div className="select-none">
      <div className={`relative w-full rounded-full bg-slate-200 ${tall ? "h-4" : "h-2.5"}`}>
        <div
          className="absolute inset-y-0 rounded-full bg-emerald-300"
          style={{ left: `${pct(g.lowCents)}%`, width: `${pct(g.highCents) - pct(g.lowCents)}%` }}
        />
        <div className="absolute -inset-y-1 w-0.5 bg-emerald-800" style={{ left: `${pct(g.medianCents)}%` }} />
        {p != null && (
          <div
            className={`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow ${
              tall ? "h-6 w-6" : "h-4 w-4"
            } ${p < g.lowCents ? "bg-amber-500" : p > g.highCents ? "bg-sky-500" : "bg-emerald-700"}`}
            style={{ left: `${pct(p)}%` }}
          />
        )}
      </div>
      <div className="relative mt-1 h-4 text-[11px] text-slate-500">
        <span className="absolute -translate-x-1/2" style={{ left: `${pct(g.lowCents)}%` }}>
          {money(g.lowCents).replace(".00", "")}
        </span>
        <span className="absolute -translate-x-1/2 font-medium text-emerald-800" style={{ left: `${pct(g.medianCents)}%` }}>
          中位 {money(g.medianCents).replace(".00", "")}
        </span>
        <span className="absolute -translate-x-1/2" style={{ left: `${pct(g.highCents)}%` }}>
          {money(g.highCents).replace(".00", "")}
        </span>
      </div>
    </div>
  );
}

export function guideBasisText(c: Computed) {
  const g = c.guide;
  if (!g) return "";
  if (g.basis === "history") return `依据近 90 天 ${g.dealCount} 单同类成交`;
  if (g.basis === "mixed") return `依据近 90 天 ${g.dealCount} 单成交和平台指导价`;
  return `同类成交仅 ${g.dealCount} 单，主要依据平台指导价`;
}

export function EquipmentPicker({ value, onChange }: { value: EquipmentId[]; onChange: (v: EquipmentId[]) => void }) {
  return (
    <div className="flex flex-wrap gap-2">
      {EQUIPMENT.map((e) => {
        const on = value.includes(e.id);
        return (
          <button
            type="button"
            key={e.id}
            onClick={() => onChange(on ? value.filter((x) => x !== e.id) : [...value, e.id])}
            className={`rounded-full border px-3 py-1 text-sm ${
              on ? "border-emerald-700 bg-emerald-700 text-white" : "border-slate-300 bg-white text-slate-700"
            }`}
          >
            {on ? "✓ " : ""}
            {e.name}
          </button>
        );
      })}
    </div>
  );
}

export function CategorySelect({ value, onChange }: { value: string | null; onChange: (v: any) => void }) {
  return (
    <select className={inputCls} value={value ?? ""} onChange={(e) => onChange(e.target.value || null)}>
      <option value="">选择 Category…</option>
      {CATEGORIES.map((cat) => (
        <option key={cat.id} value={cat.id}>
          {cat.name} — {cat.blurb}
        </option>
      ))}
    </select>
  );
}

/** 原型调试面板：始终显示表单状态和计算结果（不属于被评估的设计） */
export function PrototypeStatePanel({ form, c }: { form: PostJobForm; c: Computed }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="fixed right-2 bottom-16 z-40 max-w-[calc(100vw-1rem)] font-mono text-[11px] sm:right-4 sm:bottom-4">
      <div className="rounded-lg border-2 border-dashed border-fuchsia-500 bg-fuchsia-50/95 text-fuchsia-950 shadow-lg backdrop-blur">
        <button type="button" onClick={() => setOpen(!open)} className="flex w-full items-center gap-2 px-3 py-1.5 text-left">
          <span className="font-bold">原型状态</span>
          <span className={`rounded border px-1.5 ${positionTone(c.position.kind)}`}>{POSITION_LABEL[c.position.kind]}</span>
          <span>全款 {money(c.totalCents)}</span>
          <span className="ml-auto">{open ? "▾" : "▸"}</span>
        </button>
        {open && (
          <pre className="max-h-[50vh] w-[min(26rem,calc(100vw-1rem))] overflow-auto border-t border-fuchsia-300 px-3 py-2 whitespace-pre-wrap">
            {JSON.stringify(
              {
                form,
                computed: {
                  identity: c.identity.label,
                  category: c.category?.name ?? null,
                  priceGuide: c.guide && {
                    low: money(c.guide.lowCents),
                    median: money(c.guide.medianCents),
                    high: money(c.guide.highCents),
                    equipmentBump: money(c.guide.bumpCents),
                    basis: c.guide.basis,
                  },
                  position: c.position,
                  price: money(c.priceCents),
                  serviceFee: money(c.feeCents),
                  totalChargedAtPublish: money(c.totalCents),
                  retention: c.category ? `${c.category.retentionPct}% = ${money(c.retentionCents)}（从 Worker 应得中扣留）` : null,
                  warrantyDays: c.category?.warrantyDays ?? null,
                  schedule: c.schedule.map((s) => `${s.name}: ${s.skipped ?? `${s.from} → ${s.to ?? "?"}`}`),
                  timeWindowTooSoon: c.timeWindowTooSoon,
                  missing: c.missing,
                },
              },
              null,
              2,
            )}
          </pre>
        )}
      </div>
    </div>
  );
}

/** 发布成功后的假结果（不接后端） */
export function PublishedNotice({ c, onReset }: { c: Computed; onReset: () => void }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div className="w-full max-w-md rounded-xl bg-white p-6 text-slate-900 shadow-xl">
        <h2 className="text-lg font-semibold">（原型）Job 已发布</h2>
        <p className="mt-2 text-sm text-slate-600">
          已向 {c.identity.paymentOwner} 的 {c.identity.paymentMethod} 收取 {money(c.totalCents)}。没有真的扣款。
        </p>
        <ol className="mt-3 space-y-1 text-sm">
          {c.schedule.map((s) => (
            <li key={s.key} className={s.skipped ? "text-slate-400 line-through" : ""}>
              {s.name}
            </li>
          ))}
        </ol>
        <button type="button" onClick={onReset} className="mt-4 rounded-md bg-slate-900 px-4 py-2 text-sm text-white">
          关闭
        </button>
      </div>
    </div>
  );
}
