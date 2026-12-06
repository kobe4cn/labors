// PROTOTYPE 方案 A：单页长表单 + 侧边实时汇总。
// Price Guide 提示：价格输入框下方内联，失焦后才出现（不在打字时跳动），语气中性，给一个"一键调到区间下限"的按钮。
import { useState } from "react";
import { CONFIG, fakeTranslate, fmtTime, money } from "./model";
import {
  CategorySelect,
  EquipmentPicker,
  guideBasisText,
  inputCls,
  labelCls,
  PriceGuideBar,
  type VariantProps,
} from "./shared";

export const name = "单页表单 + 侧边汇总";

function Section({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section className="border-b border-slate-200 py-6 last:border-0">
      <h2 className="mb-4 flex items-center gap-2 text-base font-semibold text-slate-900">
        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-slate-900 text-xs text-white">{n}</span>
        {title}
      </h2>
      <div className="space-y-4">{children}</div>
    </section>
  );
}

function PriceHint({ c, form, set, touched }: VariantProps & { touched: boolean }) {
  const p = c.position;
  if (!c.guide || !touched) return null;
  if (p.kind === "below" || p.kind === "far-below") {
    const low = c.guide.lowCents;
    return (
      <div className={`rounded-md border p-3 text-sm ${p.kind === "far-below" ? "border-amber-300 bg-amber-50" : "border-amber-200 bg-amber-50/60"}`}>
        <p className="text-slate-800">
          这个价格比参考区间下限低 {p.pctBelowLow}%。价格偏低时 Worker 可能不愿意 Grab；
          到 {fmtTime(form.timeStart)} 仍无人 Grab，Job 会过期并全额退款。
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <button type="button" onClick={() => set("priceDollars", String(low / 100))} className="rounded border border-amber-400 bg-white px-2 py-1 text-xs font-medium text-amber-900">
            调到 {money(low)}
          </button>
          <span className="text-xs text-slate-500">也可以按现在的价格发布。</span>
        </div>
      </div>
    );
  }
  if (p.kind === "above") {
    return <p className="text-xs text-slate-500">高于参考区间，通常会更快被 Grab。</p>;
  }
  return null;
}

function Summary({ c, onPublish, compact = false }: VariantProps & { compact?: boolean }) {
  const cat = c.category;
  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-slate-200 bg-white p-4">
        <h3 className="text-sm font-semibold text-slate-900">付款汇总</h3>
        <dl className="mt-3 space-y-1.5 text-sm">
          <div className="flex justify-between">
            <dt className="text-slate-600">一口价（Worker 拿到的价格）</dt>
            <dd className="tabular-nums">{money(c.priceCents)}</dd>
          </div>
          <div className="flex justify-between">
            <dt className="text-slate-600">Service Fee（{CONFIG.serviceFeePct}% + 30c）</dt>
            <dd className="tabular-nums">{money(c.feeCents)}</dd>
          </div>
          <div className="flex justify-between border-t border-slate-200 pt-2 font-semibold">
            <dt>发布时一次付清</dt>
            <dd className="tabular-nums">{money(c.totalCents)} NZD</dd>
          </div>
        </dl>
        <p className="mt-3 text-xs text-slate-500">
          付款方式：{c.identity.paymentMethod}
          {c.identity.kind === "member" && <span className="ml-1 rounded bg-indigo-100 px-1 text-indigo-800">{c.identity.organizationName}</span>}
        </p>
      </div>

      {cat && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700">
          <h3 className="font-semibold text-slate-900">完工后</h3>
          <ul className="mt-2 list-disc space-y-1 pl-4">
            <li>Worker 提交完工后，你有 {CONFIG.autoAcceptanceHours} 小时确认；超时没有回应会自动 Acceptance。</li>
            {cat.retentionPct > 0 ? (
              <li>
                {cat.name}类有 {cat.warrantyDays} 天质保期。平台会从 Worker 应得的金额中扣下 {cat.retentionPct}% 作为 Retention
                {c.retentionCents != null && `（${money(c.retentionCents)}）`}，质保期满再付给 Worker。这部分不会另外向你收取。
              </li>
            ) : (
              <li>{cat.name}类没有质保期，也不扣 Retention。</li>
            )}
          </ul>
        </div>
      )}

      {!compact && (
        <>
          {c.missing.length > 0 && <p className="text-xs text-slate-500">还差：{c.missing.join("、")}</p>}
          {(c.position.kind === "below" || c.position.kind === "far-below") && (
            <p className="text-xs text-amber-700">出价低于 Price Guide 参考区间</p>
          )}
          <button
            type="button"
            disabled={!c.canPublish}
            onClick={onPublish}
            className="w-full rounded-md bg-emerald-700 px-4 py-2.5 text-sm font-semibold text-white disabled:bg-slate-300"
          >
            付款 {money(c.totalCents)} 并发布
          </button>
        </>
      )}
    </div>
  );
}

export function VariantA(props: VariantProps) {
  const { form, set, c, onPublish } = props;
  const [priceTouched, setPriceTouched] = useState(false);
  const cat = c.category;
  const tr = fakeTranslate(form.description);

  return (
    <div className="mx-auto max-w-6xl px-4 pb-40 lg:pb-24">
      <header className="py-6">
        <h1 className="text-2xl font-bold text-slate-900">发布 Job</h1>
        <p className="mt-1 text-sm text-slate-600">
          以 <strong>{c.identity.kind === "member" ? c.identity.organizationName : c.identity.label}</strong> 的名义发布
          {c.identity.kind === "member" && <span className="text-slate-500">（你是 Member：{c.identity.label.split("（")[0]}）</span>}
        </p>
      </header>

      <div className="grid gap-8 lg:grid-cols-[1fr_360px]">
        <div className="rounded-xl border border-slate-200 bg-white px-5">
          <Section n={1} title="Category">
            <CategorySelect
              value={form.categoryId}
              onChange={(v) => {
                set("categoryId", v);
              }}
            />
          </Section>

          <Section n={2} title="工作描述">
            <textarea
              rows={5}
              className={inputCls}
              placeholder="用你习惯的语言写，中文、英文都可以"
              value={form.description}
              onChange={(e) => set("description", e.target.value)}
            />
            {tr.sourceLang && (
              <p className="text-xs text-slate-500">
                识别为{tr.sourceLang}。Worker 会看到机器翻译，并可随时查看原文。
                <span className="mt-1 block text-slate-400">{tr.target}</span>
              </p>
            )}
          </Section>

          <Section n={3} title={cat?.isDelivery ? "取货与送达" : "地址"}>
            {cat?.isDelivery && (
              <>
                <div>
                  <label className={labelCls}>取货地址</label>
                  <input className={inputCls} placeholder="如 PlaceMakers Mt Wellington" value={form.pickupAddress} onChange={(e) => set("pickupAddress", e.target.value)} />
                </div>
                <div>
                  <label className={labelCls}>Pickup Reference</label>
                  <input className={inputCls} placeholder="门店提货单号" value={form.pickupReference} onChange={(e) => set("pickupReference", e.target.value)} />
                  <p className="mt-1 text-xs text-slate-500">Worker Grab 之后才能看到。</p>
                </div>
                <div>
                  <label className={labelCls}>所需 Equipment</label>
                  <EquipmentPicker value={form.equipment} onChange={(v) => set("equipment", v)} />
                </div>
              </>
            )}
            <div>
              <label className={labelCls}>{cat?.isDelivery ? "送达地址" : "地址"}</label>
              <input className={inputCls} placeholder="街道地址" value={form.address} onChange={(e) => set("address", e.target.value)} />
              <p className="mt-1 text-xs text-slate-500">Grab 之前 Worker 只能看到 suburb。</p>
            </div>
          </Section>

          <Section n={4} title="Time Window">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>开始</label>
                <input type="datetime-local" className={inputCls} value={form.timeStart} onChange={(e) => set("timeStart", e.target.value)} />
              </div>
              <div>
                <label className={labelCls}>截止</label>
                <input type="datetime-local" className={inputCls} value={form.timeEnd} onChange={(e) => set("timeEnd", e.target.value)} />
              </div>
            </div>
            <p className="text-xs text-slate-500">到开始时间仍无人 Grab，Job 自动过期并全额退款。</p>
          </Section>

          <Section n={5} title="一口价">
            <div className="relative max-w-xs">
              <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-slate-500">$</span>
              <input
                inputMode="decimal"
                className={`${inputCls} pl-7 text-lg`}
                placeholder="0"
                value={form.priceDollars}
                onChange={(e) => set("priceDollars", e.target.value)}
                onBlur={() => setPriceTouched(true)}
              />
            </div>
            {c.guide ? (
              <div className="space-y-2">
                <p className="text-sm text-slate-700">
                  Price Guide：同类 Job 通常 {money(c.guide.lowCents)} – {money(c.guide.highCents)}
                  <span className="ml-1 text-xs text-slate-500">（{guideBasisText(c)}）</span>
                </p>
                <PriceGuideBar c={c} />
                <PriceHint {...props} touched={priceTouched} />
              </div>
            ) : (
              <p className="text-xs text-slate-500">选择 Category 后显示 Price Guide。</p>
            )}
          </Section>

          <Section n={6} title="谁先看到这个 Job">
            {c.identity.favoriteWorkers.length > 0 ? (
              <label className="flex items-start gap-2 text-sm text-slate-800">
                <input type="checkbox" className="mt-1" checked={form.favoritesFirst} onChange={(e) => set("favoritesFirst", e.target.checked)} />
                <span>
                  先开放给我的 {c.identity.favoriteWorkers.length} 位 Favorite {CONFIG.favoriteExclusiveMinutes} 分钟
                  <span className="block text-xs text-slate-500">{c.identity.favoriteWorkers.map((w) => w.name).join("、")}</span>
                </span>
              </label>
            ) : (
              <p className="text-sm text-slate-500">你还没有 Favorite。完成 Job 后可以收藏 Worker，以后的 Job 会先开放给他们。</p>
            )}
            <ol className="text-sm text-slate-700">
              {c.schedule.map((s) => (
                <li key={s.key} className={`flex gap-2 ${s.skipped ? "text-slate-400" : ""}`}>
                  <span className="w-28 shrink-0 tabular-nums text-xs leading-5">{s.skipped ? "跳过" : `${fmtTime(s.from).split(" ")[1]} 起`}</span>
                  <span>{s.name}</span>
                </li>
              ))}
            </ol>
            {c.timeWindowTooSoon && (
              <p className="text-xs text-amber-700">Time Window 开始得很早，公开 Grab 后留给 Worker 的时间不多。</p>
            )}
          </Section>

          <div className="py-6 lg:hidden">
            <Summary {...props} compact />
          </div>
        </div>

        <aside className="hidden lg:block">
          <div className="sticky top-4">
            <Summary {...props} />
          </div>
        </aside>
      </div>

      {/* 手机：底部固定汇总条 */}
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-slate-200 bg-white px-4 pt-3 pb-14 lg:hidden">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1 text-sm">
            <div className="font-semibold tabular-nums">{money(c.totalCents)}</div>
            <div className="truncate text-xs text-slate-500">
              一口价 {money(c.priceCents)} + Service Fee {money(c.feeCents)}
            </div>
          </div>
          <button type="button" disabled={!c.canPublish} onClick={onPublish} className="rounded-md bg-emerald-700 px-4 py-2 text-sm font-semibold text-white disabled:bg-slate-300">
            付款并发布
          </button>
        </div>
      </div>
    </div>
  );
}
