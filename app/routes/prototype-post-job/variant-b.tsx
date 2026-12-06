// PROTOTYPE 方案 B：分步向导，一屏只做一件事。
// Price Guide 提示：价格单独一步，区间条是主角，可点"下限 / 中位 / 上限"快速填价；
// 出价偏低时，到确认页再出现一次"二选一"检查点（调高 / 保持原价），选完才能付款，但不阻止发布。
import { useState } from "react";
import { CATEGORIES, CONFIG, fakeTranslate, fmtTime, money, POSITION_LABEL } from "./model";
import { EquipmentPicker, guideBasisText, inputCls, labelCls, positionTone, PriceGuideBar, type VariantProps } from "./shared";

export const name = "分步向导";

const STEPS = ["Category", "工作内容", "Time Window", "一口价", "谁先看到", "确认付款"] as const;

export function VariantB(props: VariantProps) {
  const { form, set, c, onPublish } = props;
  const [step, setStep] = useState(0);
  const [lowPriceDecision, setLowPriceDecision] = useState<null | "keep">(null);
  const cat = c.category;
  const isLow = c.position.kind === "below" || c.position.kind === "far-below";

  const stepValid = [
    !!cat,
    !!form.description.trim() && !!form.address.trim() && (!cat?.isDelivery || (!!form.pickupAddress.trim() && !!form.pickupReference.trim() && form.equipment.length > 0)),
    !!form.timeStart && !!form.timeEnd && form.timeEnd > form.timeStart,
    c.priceCents != null,
    true,
    c.canPublish && (!isLow || lowPriceDecision === "keep"),
  ];

  const tr = fakeTranslate(form.description);

  return (
    <div className="flex min-h-screen flex-col bg-slate-100">
      {/* 顶部进度 */}
      <div className="sticky top-0 z-20 border-b border-slate-200 bg-white">
        <div className="mx-auto max-w-2xl px-4 py-3">
          <div className="flex items-center justify-between text-sm">
            <span className="font-semibold text-slate-900">发布 Job</span>
            <span className="text-slate-500">
              第 {step + 1} / {STEPS.length} 步 · {STEPS[step]}
            </span>
          </div>
          <div className="mt-2 flex gap-1">
            {STEPS.map((s, i) => (
              <button
                key={s}
                type="button"
                title={s}
                onClick={() => i <= step && setStep(i)}
                className={`h-1.5 flex-1 rounded-full ${i < step ? "bg-emerald-600" : i === step ? "bg-emerald-400" : "bg-slate-200"}`}
              />
            ))}
          </div>
          {c.identity.kind === "member" && (
            <p className="mt-2 text-xs text-indigo-700">以 {c.identity.organizationName} 的名义发布（Member）</p>
          )}
        </div>
      </div>

      <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-6 pb-44">
        {step === 0 && (
          <div>
            <h1 className="text-xl font-semibold text-slate-900">这是什么类型的工作？</h1>
            <div className="mt-4 divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white">
              {CATEGORIES.map((x) => (
                <label key={x.id} className="flex cursor-pointer items-center gap-3 px-4 py-3 hover:bg-slate-50">
                  <input type="radio" name="cat" checked={form.categoryId === x.id} onChange={() => set("categoryId", x.id)} />
                  <span className="flex-1">
                    <span className="block font-medium text-slate-900">{x.name}</span>
                    <span className="block text-xs text-slate-500">{x.blurb}</span>
                  </span>
                  <span className="text-right text-xs text-slate-500">
                    {x.retentionPct > 0 ? `质保 ${x.warrantyDays} 天` : "无质保期"}
                  </span>
                </label>
              ))}
            </div>
          </div>
        )}

        {step === 1 && (
          <div className="space-y-4">
            <h1 className="text-xl font-semibold text-slate-900">要做什么、在哪里？</h1>
            <div>
              <label className={labelCls}>工作描述</label>
              <textarea rows={6} className={inputCls} placeholder={cat?.descriptionTemplate} value={form.description} onChange={(e) => set("description", e.target.value)} />
              <p className="mt-1 text-xs text-slate-500">任意语言均可。{tr.sourceLang ? `识别为${tr.sourceLang}，Worker 会看到机器翻译和原文。` : ""}</p>
            </div>
            {cat?.isDelivery && (
              <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-4">
                <div>
                  <label className={labelCls}>取货地址</label>
                  <input className={inputCls} value={form.pickupAddress} onChange={(e) => set("pickupAddress", e.target.value)} />
                </div>
                <div>
                  <label className={labelCls}>Pickup Reference</label>
                  <input className={inputCls} value={form.pickupReference} onChange={(e) => set("pickupReference", e.target.value)} />
                  <p className="mt-1 text-xs text-slate-500">Grab 之后才对 Worker 可见。</p>
                </div>
                <div>
                  <label className={labelCls}>所需 Equipment</label>
                  <EquipmentPicker value={form.equipment} onChange={(v) => set("equipment", v)} />
                </div>
              </div>
            )}
            <div>
              <label className={labelCls}>{cat?.isDelivery ? "送达地址" : "地址"}</label>
              <input className={inputCls} value={form.address} onChange={(e) => set("address", e.target.value)} />
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="space-y-4">
            <h1 className="text-xl font-semibold text-slate-900">什么时候做？</h1>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>最早开始</label>
                <input type="datetime-local" className={inputCls} value={form.timeStart} onChange={(e) => set("timeStart", e.target.value)} />
              </div>
              <div>
                <label className={labelCls}>最晚完成</label>
                <input type="datetime-local" className={inputCls} value={form.timeEnd} onChange={(e) => set("timeEnd", e.target.value)} />
              </div>
            </div>
            <p className="rounded-lg bg-white p-3 text-sm text-slate-600">到 {fmtTime(form.timeStart)} 仍无人 Grab，Job 会过期，钱全额退回。</p>
          </div>
        )}

        {step === 3 && cat && c.guide && (
          <div className="space-y-5">
            <h1 className="text-xl font-semibold text-slate-900">出多少钱？</h1>
            <div className="rounded-xl border border-slate-200 bg-white p-5">
              <p className="text-sm text-slate-600">
                {cat.name}类 Job 的 Price Guide
                <span className="block text-xs text-slate-400">{guideBasisText(c)}{c.guide.bumpCents > 0 && `；已按所需 Equipment 上调 ${money(c.guide.bumpCents)}`}</span>
              </p>
              <div className="mt-5">
                <PriceGuideBar c={c} tall />
              </div>
              <div className="mt-5 grid grid-cols-3 gap-2">
                {[
                  ["下限", c.guide.lowCents],
                  ["中位", c.guide.medianCents],
                  ["上限", c.guide.highCents],
                ].map(([label, v]) => (
                  <button
                    key={label as string}
                    type="button"
                    onClick={() => set("priceDollars", String((v as number) / 100))}
                    className={`rounded-lg border px-2 py-2 text-sm ${c.priceCents === v ? "border-emerald-700 bg-emerald-50" : "border-slate-200"}`}
                  >
                    <span className="block text-xs text-slate-500">{label}</span>
                    <span className="font-semibold tabular-nums">{money(v as number)}</span>
                  </button>
                ))}
              </div>
              <div className="mt-4">
                <label className={labelCls}>或者自己填</label>
                <div className="relative">
                  <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-slate-500">$</span>
                  <input inputMode="decimal" className={`${inputCls} pl-7 text-2xl font-semibold`} value={form.priceDollars} onChange={(e) => { set("priceDollars", e.target.value); setLowPriceDecision(null); }} />
                </div>
              </div>
              {c.position.kind !== "empty" && (
                <p className={`mt-3 rounded-md border px-3 py-2 text-sm ${positionTone(c.position.kind)}`}>
                  {POSITION_LABEL[c.position.kind]}
                  {isLow && "：Worker 可能不愿意按这个价格 Grab。"}
                  {c.position.kind === "above" && "：通常会更快被 Grab。"}
                </p>
              )}
            </div>
          </div>
        )}

        {step === 4 && (
          <div className="space-y-4">
            <h1 className="text-xl font-semibold text-slate-900">谁先看到这个 Job？</h1>
            {c.identity.favoriteWorkers.length > 0 && (
              <div className="grid gap-2 sm:grid-cols-2">
                {[true, false].map((v) => (
                  <button
                    key={String(v)}
                    type="button"
                    onClick={() => set("favoritesFirst", v)}
                    className={`rounded-xl border-2 p-4 text-left ${form.favoritesFirst === v ? "border-emerald-600 bg-white" : "border-transparent bg-white/60"}`}
                  >
                    <span className="block font-medium text-slate-900">{v ? `先给我的 Favorite（${CONFIG.favoriteExclusiveMinutes} 分钟）` : "直接进入 Priority Window"}</span>
                    <span className="mt-1 block text-xs text-slate-500">
                      {v ? c.identity.favoriteWorkers.map((w) => `${w.name} ★${w.rating}`).join(" · ") : "更快公开，但熟悉的 Worker 没有优先权"}
                    </span>
                  </button>
                ))}
              </div>
            )}
            <ol className="relative space-y-4 border-l-2 border-slate-300 pl-5">
              {c.schedule.map((s) => (
                <li key={s.key} className={s.skipped ? "opacity-40" : ""}>
                  <span className={`absolute -left-[7px] mt-1.5 h-3 w-3 rounded-full ${s.skipped ? "bg-slate-300" : "bg-emerald-600"}`} />
                  <p className="font-medium text-slate-900">{s.name}</p>
                  <p className="text-xs text-slate-500">
                    {s.skipped ?? `${fmtTime(s.from)}${s.to ? ` → ${fmtTime(s.to)}` : ""}`}
                    {s.key === "public" && !s.skipped && `（直到 Time Window 开始）`}
                  </p>
                </li>
              ))}
            </ol>
            {c.timeWindowTooSoon && <p className="text-sm text-amber-700">公开 Grab 之后到 Time Window 开始不足 1 小时。</p>}
          </div>
        )}

        {step === 5 && (
          <div className="space-y-4">
            <h1 className="text-xl font-semibold text-slate-900">确认并付款</h1>

            {isLow && c.guide && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 p-4">
                <p className="font-medium text-amber-900">出价 {money(c.priceCents)} 低于 Price Guide（{money(c.guide.lowCents)} – {money(c.guide.highCents)}）</p>
                <p className="mt-1 text-sm text-amber-900/80">这个价格可能没人 Grab。没人 Grab 也会全额退款，但会耽误你的时间。</p>
                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  <button type="button" onClick={() => { set("priceDollars", String(c.guide!.lowCents / 100)); setLowPriceDecision(null); }} className="rounded-md bg-amber-600 px-3 py-2 text-sm font-semibold text-white">
                    调到 {money(c.guide.lowCents)}
                  </button>
                  <button type="button" onClick={() => setLowPriceDecision("keep")} className={`rounded-md border px-3 py-2 text-sm ${lowPriceDecision === "keep" ? "border-slate-900 bg-slate-900 text-white" : "border-amber-400 bg-white text-amber-900"}`}>
                    {lowPriceDecision === "keep" ? "✓ " : ""}保持 {money(c.priceCents)}
                  </button>
                </div>
              </div>
            )}

            <div className="rounded-xl bg-white p-4 text-sm">
              <h2 className="font-semibold text-slate-900">你现在付</h2>
              <dl className="mt-2 space-y-1">
                <div className="flex justify-between"><dt>一口价</dt><dd className="tabular-nums">{money(c.priceCents)}</dd></div>
                <div className="flex justify-between"><dt>Service Fee</dt><dd className="tabular-nums">{money(c.feeCents)}</dd></div>
                <div className="flex justify-between border-t pt-1 text-base font-semibold"><dt>合计</dt><dd className="tabular-nums">{money(c.totalCents)}</dd></div>
              </dl>
              <p className="mt-2 text-xs text-slate-500">
                从 {c.identity.paymentMethod} 扣款
                {c.identity.kind === "member" && `，账单记在 ${c.identity.organizationName}`}
              </p>
            </div>

            {cat && (
              <div className="rounded-xl bg-white p-4 text-sm text-slate-700">
                <h2 className="font-semibold text-slate-900">钱什么时候到 Worker 手里</h2>
                <ol className="mt-2 list-decimal space-y-1 pl-5">
                  <li>一口价由平台托管，Worker Grab 后能看到这笔钱已备好。</li>
                  <li>完工后你确认 Acceptance；{CONFIG.autoAcceptanceHours} 小时没有回应会自动 Acceptance。</li>
                  {cat.retentionPct > 0 ? (
                    <li>
                      Acceptance 后 Worker 先拿 {money(c.workerOnAcceptanceCents)}；剩下的 {cat.retentionPct}% Retention（{money(c.retentionCents)}）
                      在 {cat.warrantyDays} 天质保期满后付给 Worker。质保期内出问题，你可以提 Warranty Claim。
                    </li>
                  ) : (
                    <li>{cat.name}类没有质保期，Acceptance 后全额付给 Worker。</li>
                  )}
                </ol>
              </div>
            )}

            {c.missing.length > 0 && <p className="text-sm text-red-700">还差：{c.missing.join("、")}</p>}
          </div>
        )}
      </main>

      {/* 底部导航 */}
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-slate-200 bg-white pb-14">
        <div className="mx-auto flex max-w-2xl items-center gap-3 px-4 py-3">
          <button type="button" disabled={step === 0} onClick={() => setStep(step - 1)} className="rounded-md px-3 py-2 text-sm text-slate-600 disabled:opacity-30">
            上一步
          </button>
          <div className="flex-1 text-right text-xs text-slate-500">
            {c.totalCents != null && <span className="tabular-nums">合计 {money(c.totalCents)}</span>}
          </div>
          {step < STEPS.length - 1 ? (
            <button type="button" disabled={!stepValid[step]} onClick={() => setStep(step + 1)} className="rounded-md bg-slate-900 px-5 py-2 text-sm font-semibold text-white disabled:bg-slate-300">
              下一步
            </button>
          ) : (
            <button type="button" disabled={!stepValid[step]} onClick={onPublish} className="rounded-md bg-emerald-700 px-5 py-2 text-sm font-semibold text-white disabled:bg-slate-300">
              付款 {money(c.totalCents)} 并发布
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
