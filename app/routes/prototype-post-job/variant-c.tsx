// PROTOTYPE 方案 C：先选 Category，再给出按 Category 预填的模板。
// Price Guide 提示：一口价默认预填为中位价（锚定），用滑杆调；不弹警告文字，
// 而是在右侧"Worker 看到的样子"里显示被 Grab 的可能性——用结果说话。明显偏低时才加一句文字。
import { useState } from "react";
import { CATEGORIES, CONFIG, EQUIPMENT, fakeTranslate, fmtTime, grabLikelihood, money, priceGuideFor, type CategoryId } from "./model";
import { EquipmentPicker, guideBasisText, inputCls, labelCls, type VariantProps } from "./shared";

export const name = "先选 Category 再套模板";

function suburbOf(addr: string) {
  const parts = addr.split(",").map((s) => s.trim()).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1] : addr ? "（suburb）" : "—";
}

export function VariantC(props: VariantProps) {
  const { form, set, setForm, c, onPublish } = props;
  const [tab, setTab] = useState<"edit" | "preview">("edit");
  const cat = c.category;

  function pick(id: CategoryId) {
    const next = CATEGORIES.find((x) => x.id === id)!;
    const eq = next.defaultEquipment ?? [];
    setForm({
      ...form,
      categoryId: id,
      description: form.description.trim() ? form.description : next.descriptionTemplate,
      equipment: eq,
      priceDollars: String(priceGuideFor(next, eq).medianCents / 100),
    });
  }

  if (!cat) {
    return (
      <div className="mx-auto max-w-5xl px-4 py-8 pb-24">
        <h1 className="text-2xl font-bold text-slate-900">你需要什么帮助？</h1>
        <p className="mt-1 text-sm text-slate-600">
          选一个 Category，我们会给出模板和参考价。
          {c.identity.kind === "member" && <span className="ml-1 text-indigo-700">以 {c.identity.organizationName} 的名义发布。</span>}
        </p>
        <div className="mt-6 grid grid-cols-2 gap-3 md:grid-cols-3">
          {CATEGORIES.map((x) => (
            <button key={x.id} type="button" onClick={() => pick(x.id)} className="group rounded-2xl border border-slate-200 bg-white p-4 text-left shadow-sm hover:border-emerald-600 hover:shadow">
              <span className="block text-lg font-semibold text-slate-900">{x.name}</span>
              <span className="mt-1 block text-xs text-slate-500">{x.blurb}</span>
              <span className="mt-3 block text-sm tabular-nums text-emerald-800">
                通常 {money(x.priceGuide.lowCents).replace(".00", "")}–{money(x.priceGuide.highCents).replace(".00", "")}
              </span>
              <span className="mt-1 block text-[11px] text-slate-400">
                {x.retentionPct > 0 ? `Retention ${x.retentionPct}% · 质保 ${x.warrantyDays} 天` : "无 Retention · 无质保期"}
              </span>
            </button>
          ))}
        </div>
      </div>
    );
  }

  const g = c.guide!;
  const sliderMin = Math.round(g.lowCents * 0.5 / 100);
  const sliderMax = Math.round(g.highCents * 1.4 / 100);
  const like = grabLikelihood(c.position);
  const tr = fakeTranslate(form.description);

  const editPane = (
    <div className="space-y-5">
      <div className="rounded-2xl bg-white p-5 shadow-sm">
        <div className="flex items-center justify-between">
          <span className="rounded-full bg-emerald-100 px-3 py-1 text-sm font-medium text-emerald-900">{cat.name}</span>
          <button type="button" onClick={() => set("categoryId", null)} className="text-xs text-slate-500 underline">换 Category</button>
        </div>
        <label className={`${labelCls} mt-4`}>工作描述（已按 {cat.name} 模板预填，任意语言）</label>
        <textarea rows={6} className={inputCls} value={form.description} onChange={(e) => set("description", e.target.value)} />
        {cat.isDelivery && (
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <div>
              <label className={labelCls}>取货地址</label>
              <input className={inputCls} value={form.pickupAddress} onChange={(e) => set("pickupAddress", e.target.value)} />
            </div>
            <div>
              <label className={labelCls}>Pickup Reference</label>
              <input className={inputCls} value={form.pickupReference} onChange={(e) => set("pickupReference", e.target.value)} />
            </div>
            <div className="sm:col-span-2">
              <label className={labelCls}>所需 Equipment（会影响参考价）</label>
              <EquipmentPicker value={form.equipment} onChange={(v) => set("equipment", v)} />
            </div>
          </div>
        )}
        <div className="mt-4">
          <label className={labelCls}>{cat.isDelivery ? "送达地址" : "地址"}</label>
          <input className={inputCls} placeholder="12 Queen St, Ponsonby" value={form.address} onChange={(e) => set("address", e.target.value)} />
        </div>
        <div className="mt-4 grid grid-cols-2 gap-3">
          <div>
            <label className={labelCls}>Time Window 开始</label>
            <input type="datetime-local" className={inputCls} value={form.timeStart} onChange={(e) => set("timeStart", e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>截止</label>
            <input type="datetime-local" className={inputCls} value={form.timeEnd} onChange={(e) => set("timeEnd", e.target.value)} />
          </div>
        </div>
      </div>

      <div className="rounded-2xl bg-white p-5 shadow-sm">
        <div className="flex items-baseline justify-between">
          <label className="text-sm font-medium text-slate-700">一口价</label>
          <span className="text-xs text-slate-400">{guideBasisText(c)}</span>
        </div>
        <div className="mt-2 flex items-center gap-3">
          <span className="text-3xl font-bold tabular-nums text-slate-900">$</span>
          <input inputMode="decimal" className="w-32 border-b-2 border-slate-300 text-3xl font-bold tabular-nums text-slate-900 focus:border-emerald-600 focus:outline-none" value={form.priceDollars} onChange={(e) => set("priceDollars", e.target.value)} />
          <span className="text-xs text-slate-500">预填为同类中位价 {money(g.medianCents)}</span>
        </div>
        <input
          type="range"
          min={sliderMin}
          max={sliderMax}
          step={5}
          value={c.priceCents != null ? Math.round(c.priceCents / 100) : sliderMin}
          onChange={(e) => set("priceDollars", e.target.value)}
          className="mt-4 w-full accent-emerald-700"
          style={{
            background: `linear-gradient(to right, #fde68a 0%, #fde68a ${((g.lowCents / 100 - sliderMin) / (sliderMax - sliderMin)) * 100}%, #a7f3d0 ${((g.lowCents / 100 - sliderMin) / (sliderMax - sliderMin)) * 100}%, #a7f3d0 ${((g.highCents / 100 - sliderMin) / (sliderMax - sliderMin)) * 100}%, #bae6fd ${((g.highCents / 100 - sliderMin) / (sliderMax - sliderMin)) * 100}%)`,
            height: 8,
            borderRadius: 999,
            appearance: "none",
          }}
        />
        <div className="mt-1 flex justify-between text-[11px] text-slate-500">
          <span>${sliderMin}</span>
          <span className="text-emerald-800">参考区间 {money(g.lowCents)}–{money(g.highCents)}</span>
          <span>${sliderMax}</span>
        </div>
        {c.position.kind === "far-below" && (
          <p className="mt-3 text-sm text-amber-800">按这个价格，过去很少有同类 Job 被 Grab。</p>
        )}
      </div>

      {c.identity.favoriteWorkers.length > 0 && (
        <label className="flex items-center gap-3 rounded-2xl bg-white p-4 text-sm shadow-sm">
          <input type="checkbox" checked={form.favoritesFirst} onChange={(e) => set("favoritesFirst", e.target.checked)} className="h-5 w-5 accent-emerald-700" />
          <span>
            先让 {c.identity.favoriteWorkers.map((w) => w.name).join("、")} 看到（{CONFIG.favoriteExclusiveMinutes} 分钟）
          </span>
        </label>
      )}
    </div>
  );

  const previewPane = (
    <div className="space-y-4">
      <p className="text-xs font-medium tracking-wide text-slate-500 uppercase">Worker 会这样看到你的 Job</p>
      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow">
        <div className="flex items-start justify-between gap-2">
          <div>
            <span className="text-xs text-slate-500">{cat.name} · {suburbOf(cat.isDelivery ? form.pickupAddress : form.address)}</span>
            <p className="mt-1 line-clamp-3 text-sm whitespace-pre-line text-slate-800">{tr.target || "（描述）"}</p>
            {tr.sourceLang && <span className="text-[11px] text-sky-700 underline">查看原文（{tr.sourceLang}）</span>}
          </div>
          <span className="text-2xl font-bold tabular-nums text-slate-900">{money(c.priceCents).replace(".00", "")}</span>
        </div>
        <div className="mt-3 flex flex-wrap gap-1.5 text-[11px]">
          <span className="rounded bg-slate-100 px-2 py-0.5">{fmtTime(form.timeStart)} – {fmtTime(form.timeEnd).split(" ")[1]}</span>
          {form.equipment.map((e) => <span key={e} className="rounded bg-slate-100 px-2 py-0.5">需 {EQUIPMENT.find((x) => x.id === e)?.name}</span>)}
          <span className="rounded bg-slate-100 px-2 py-0.5">{cat.retentionPct > 0 ? `Retention ${cat.retentionPct}% · 质保 ${cat.warrantyDays} 天` : "无 Retention"}</span>
        </div>
        <button type="button" disabled className="mt-3 w-full rounded-lg bg-slate-900 py-2 text-sm font-semibold text-white opacity-60">Grab</button>
      </div>

      <div className="rounded-2xl bg-white p-4 shadow-sm">
        <div className="flex items-center justify-between text-sm">
          <span className="text-slate-600">按这个价格</span>
          <span className={`font-semibold ${like.score < 40 ? "text-amber-700" : "text-emerald-700"}`}>{like.label}</span>
        </div>
        <div className="mt-2 h-2 rounded-full bg-slate-200">
          <div className={`h-2 rounded-full transition-all ${like.score < 40 ? "bg-amber-500" : "bg-emerald-600"}`} style={{ width: `${like.score}%` }} />
        </div>
        <p className="mt-2 text-[11px] text-slate-400">根据同类 Job 的历史成交估算（原型假数据）</p>
      </div>

      <div className="rounded-2xl bg-white p-4 text-sm shadow-sm">
        <p className="text-xs font-medium tracking-wide text-slate-500 uppercase">之后会发生什么</p>
        <ol className="mt-2 space-y-1.5">
          {c.schedule.filter((s) => !s.skipped).map((s) => (
            <li key={s.key} className="flex gap-2"><span className="w-12 shrink-0 text-xs tabular-nums text-slate-500">{fmtTime(s.from).split(" ")[1]}</span>{s.name}</li>
          ))}
          <li className="flex gap-2"><span className="w-12 shrink-0 text-xs text-slate-500">完工后</span>{CONFIG.autoAcceptanceHours} 小时内确认，否则自动 Acceptance</li>
          {cat.retentionPct > 0 && (
            <li className="flex gap-2"><span className="w-12 shrink-0 text-xs text-slate-500">+{cat.warrantyDays} 天</span>质保期满，Worker 拿到 Retention {money(c.retentionCents)}</li>
          )}
        </ol>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-slate-100 pb-40">
      <div className="mx-auto max-w-6xl px-4 py-6">
        <div className="mb-4 flex rounded-lg bg-white p-1 text-sm lg:hidden">
          {(["edit", "preview"] as const).map((t) => (
            <button key={t} type="button" onClick={() => setTab(t)} className={`flex-1 rounded-md py-1.5 ${tab === t ? "bg-slate-900 text-white" : "text-slate-600"}`}>
              {t === "edit" ? "填写" : "Worker 视角"}
            </button>
          ))}
        </div>
        <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
          <div className={tab === "edit" ? "" : "hidden lg:block"}>{editPane}</div>
          <div className={tab === "preview" ? "" : "hidden lg:block"}>
            <div className="lg:sticky lg:top-4">{previewPane}</div>
          </div>
        </div>
      </div>

      <div className="fixed inset-x-0 bottom-0 z-30 bg-slate-900 pb-12 text-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-1 px-4 py-3 text-sm">
          <span className="tabular-nums">一口价 {money(c.priceCents)}</span>
          <span className="tabular-nums text-slate-400">+ Service Fee {money(c.feeCents)}</span>
          <span className="text-xs text-slate-400">{c.identity.paymentMethod}</span>
          <button type="button" disabled={!c.canPublish} onClick={onPublish} className="ml-auto rounded-full bg-emerald-500 px-5 py-2 font-semibold text-slate-900 disabled:bg-slate-600 disabled:text-slate-400">
            付 {money(c.totalCents)} 发布
          </button>
        </div>
      </div>
    </div>
  );
}
