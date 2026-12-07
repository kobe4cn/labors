// PROTOTYPE 方案 B：分步向导，一屏只做一件事。
// Price Guide 提示：价格单独一步，区间条是主角，可点"下限 / 中位 / 上限"快速填价，输入时实时提示偏低百分比；
// 出价偏低时，到确认页再出现一次"二选一"检查点（提高价格 / 按原价发布），选完才能付款，但不阻止发布。
import { useState } from "react";
import { useI18n, type MsgKey } from "./i18n";
import { CategoryIcon, IconBuilding, IconCheck, IconChevronLeft, IconChevronRight, IconStar } from "./icons";
import { CATEGORIES, CONFIG, fakeTranslate } from "./model";
import {
  AcceptanceNote,
  btn,
  cardCls,
  EquipmentPicker,
  Field,
  inputCls,
  LowPriceDecision,
  MissingList,
  OpeningTimeline,
  PaymentBreakdown,
  PriceGuideBar,
  PriceHint,
  PriceInput,
  PublicAtLine,
  TimeWindowFields,
  TranslationNote,
  useGuideBasis,
  WarrantyBadge,
  WarrantyNote,
  type VariantProps,
} from "./shared";

const STEPS: MsgKey[] = ["b.step.category", "b.step.content", "b.step.time", "b.step.price", "b.step.who", "b.step.confirm"];

export function VariantB(props: VariantProps) {
  const { form, set, c, onPublish } = props;
  const { t, money, dateTime } = useI18n();
  const [step, setStep] = useState(0);
  const [lowPriceDecision, setLowPriceDecision] = useState<null | "keep">(null);
  const cat = c.category;
  const basis = useGuideBasis(c);
  const e = c.errors;

  const stepValid = [
    !e.category,
    !e.description && !e.address && !e.pickupAddress && !e.pickupReference && !e.equipment,
    !e.timeStart && !e.timeEnd,
    !e.price,
    true,
    c.canPublish && (!c.isLow || lowPriceDecision === "keep"),
  ];

  const tr = fakeTranslate(form.description);
  const setPrice = (v: string) => {
    set("priceDollars", v);
    setLowPriceDecision(null);
  };
  const h1 = "text-2xl font-semibold tracking-tight text-foreground sm:text-3xl";

  return (
    <div className="flex min-h-screen flex-col">
      {/* 顶部进度 */}
      <div className="sticky top-0 z-20 border-b border-border bg-card">
        <div className="mx-auto max-w-2xl px-4 py-3 sm:px-6">
          <div className="flex items-center justify-between gap-3 text-body">
            <span className="font-semibold text-foreground">{t("b.title")}</span>
            <span className="text-muted-foreground tabular-nums">
              {t("b.progress", { n: step + 1, total: STEPS.length, name: t(STEPS[step]) })}
            </span>
          </div>
          <ol className="mt-3 flex gap-1" aria-label={t("b.progressLabel")}>
            {STEPS.map((s, i) => (
              <li key={s} className="flex-1">
                <button
                  type="button"
                  aria-label={t(s)}
                  aria-current={i === step ? "step" : undefined}
                  disabled={i > step}
                  onClick={() => setStep(i)}
                  className="group flex h-6 w-full items-center disabled:cursor-default"
                >
                  <span
                    className={`h-1.5 w-full rounded-full transition-colors duration-200 ${i < step ? "bg-primary" : i === step ? "bg-secondary" : "bg-muted"}`}
                  />
                </button>
              </li>
            ))}
          </ol>
          {c.identity.kind === "member" && (
            <p className="mt-1 flex items-center gap-1.5 text-sm text-muted-foreground">
              <IconBuilding size={14} className="text-primary" />
              {t("common.postingAsOrg", { org: c.identity.organizationName ?? "", person: c.identity.personName })}
            </p>
          )}
        </div>
      </div>

      <main className="mx-auto w-full max-w-2xl flex-1 px-4 pt-8 pb-52 sm:px-6">
        {step === 0 && (
          <div>
            <h1 className={h1}>{t("b.q.category")}</h1>
            <div role="radiogroup" aria-label={t("field.category")} className={`${cardCls} mt-6 divide-y divide-border overflow-hidden`}>
              {CATEGORIES.map((x) => {
                const on = form.categoryId === x.id;
                return (
                  <button
                    key={x.id}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    onClick={() => set("categoryId", x.id)}
                    className={`flex min-h-16 w-full items-center gap-4 px-4 py-3 text-left transition-colors duration-150 sm:px-5 ${on ? "bg-primary/5" : "hover:bg-muted"}`}
                  >
                    <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-md ${on ? "bg-primary text-on-primary" : "bg-muted text-primary"}`}>
                      <CategoryIcon id={x.id} size={20} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-body font-medium text-foreground">{t(`cat.${x.id}.name`)}</span>
                      <span className="block text-sm text-muted-foreground">{t(`cat.${x.id}.blurb`)}</span>
                    </span>
                    <span className="hidden sm:block">
                      <WarrantyBadge cat={x} />
                    </span>
                    <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${on ? "border-primary bg-primary text-on-primary" : "border-muted-foreground"}`}>
                      {on && <IconCheck size={12} />}
                    </span>
                  </button>
                );
              })}
            </div>
            {cat && (
              <div className={`${cardCls} mt-4 p-4`}>
                <WarrantyNote cat={cat} />
              </div>
            )}
          </div>
        )}

        {step === 1 && (
          <div className="space-y-6">
            <h1 className={h1}>{t("b.q.content")}</h1>
            <Field id="description" label={t("field.description")} help={t("help.description")} error={e.description && t(e.description)}>
              {(a) => (
                <textarea
                  {...a}
                  rows={6}
                  className={inputCls}
                  placeholder={cat ? t(`cat.${cat.id}.template`) : t("ph.description")}
                  value={form.description}
                  onChange={(ev) => set("description", ev.target.value)}
                />
              )}
            </Field>
            <TranslationNote tr={tr} />
            {cat?.isDelivery && (
              <div className={`${cardCls} space-y-5 p-4 sm:p-5`}>
                <Field id="pickup" label={t("field.pickupAddress")} error={e.pickupAddress && t(e.pickupAddress)}>
                  {(a) => <input {...a} className={inputCls} placeholder={t("ph.pickup")} value={form.pickupAddress} onChange={(ev) => set("pickupAddress", ev.target.value)} />}
                </Field>
                <Field id="pickup-ref" label={t("field.pickupReference")} help={t("help.pickupReference")} error={e.pickupReference && t(e.pickupReference)}>
                  {(a) => <input {...a} className={inputCls} placeholder="PM-448120" value={form.pickupReference} onChange={(ev) => set("pickupReference", ev.target.value)} />}
                </Field>
                <Field id="equipment" group label={t("field.equipment")} help={t("help.equipment")} error={e.equipment && t(e.equipment)}>
                  {() => <EquipmentPicker value={form.equipment} onChange={(v) => set("equipment", v)} />}
                </Field>
              </div>
            )}
            <Field id="address" label={cat?.isDelivery ? t("field.dropoff") : t("field.address")} help={t("help.address")} error={e.address && t(e.address)}>
              {(a) => <input {...a} className={inputCls} autoComplete="street-address" placeholder={t("ph.address")} value={form.address} onChange={(ev) => set("address", ev.target.value)} />}
            </Field>
          </div>
        )}

        {step === 2 && (
          <div className="space-y-6">
            <h1 className={h1}>{t("b.q.time")}</h1>
            <TimeWindowFields form={form} set={set} c={c} startLabel={t("b.startLabel")} endLabel={t("b.endLabel")} />
            <p className={`${cardCls} p-4 text-body text-muted-foreground`}>
              {t("b.expireNote", { start: c.schedule.stages[2].to ? dateTime(c.schedule.stages[2].to) : "—" })}
            </p>
          </div>
        )}

        {step === 3 && cat && c.guide && (
          <div className="space-y-6">
            <h1 className={h1}>{t("b.q.price")}</h1>
            <div className={`${cardCls} p-5 sm:p-6`}>
              <p className="text-body font-medium text-foreground">{t("b.guideFor", { name: t(`cat.${cat.id}.name`) })}</p>
              <p className="text-sm text-muted-foreground">{basis}</p>
              <div className="mt-6">
                <PriceGuideBar c={c} tall />
              </div>
              <div className="mt-6 grid grid-cols-3 gap-2">
                {(
                  [
                    ["guide.low", c.guide.lowCents],
                    ["guide.median", c.guide.medianCents],
                    ["guide.high", c.guide.highCents],
                  ] as const
                ).map(([label, v]) => {
                  const on = c.priceCents === v;
                  return (
                    <button
                      key={label}
                      type="button"
                      aria-pressed={on}
                      onClick={() => setPrice(String(v / 100))}
                      className={`min-h-14 rounded-md border px-2 py-2 transition-colors duration-150 ${on ? "border-primary bg-primary/5 ring-1 ring-primary" : "border-border hover:bg-muted"}`}
                    >
                      <span className="block text-sm text-muted-foreground">{t(label)}</span>
                      <span className="text-body font-semibold tabular-nums">{money(v)}</span>
                    </button>
                  );
                })}
              </div>
              <div className="mt-6">
                <Field id="price" label={t("b.priceOwn")} help={t("help.price")} error={e.price && t(e.price)}>
                  {(a) => <PriceInput a={a} value={form.priceDollars} onChange={setPrice} large />}
                </Field>
              </div>
              <div className="mt-4">
                <PriceHint c={c} />
              </div>
            </div>
          </div>
        )}

        {step === 4 && (
          <div className="space-y-6">
            <h1 className={h1}>{t("b.q.who")}</h1>
            {c.identity.favoriteWorkers.length > 0 && (
              <div role="radiogroup" aria-label={t("b.q.who")} className="grid gap-3 sm:grid-cols-2">
                {[true, false].map((v) => {
                  const on = form.favoritesFirst === v;
                  return (
                    <button
                      key={String(v)}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      onClick={() => set("favoritesFirst", v)}
                      className={`rounded-lg border bg-card p-4 text-left transition-colors duration-150 ${on ? "border-primary ring-1 ring-primary" : "border-border hover:bg-muted"}`}
                    >
                      <span className="block text-body font-medium text-foreground">
                        {v ? t("b.favFirst", { min: CONFIG.favoriteExclusiveMinutes }) : t("b.favSkip")}
                      </span>
                      <span className="mt-1 block text-sm text-muted-foreground">
                        {v ? (
                          <span className="flex flex-wrap gap-x-3 gap-y-1">
                            {c.identity.favoriteWorkers.map((w) => (
                              <span key={w.name} className="inline-flex items-center gap-1">
                                {w.name}
                                <IconStar size={12} className="text-warning" />
                                <span className="tabular-nums">{w.rating}</span>
                              </span>
                            ))}
                          </span>
                        ) : (
                          t("b.favSkipNote")
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            {c.identity.favoriteWorkers.length === 0 && <p className="text-body text-muted-foreground">{t("fav.none")}</p>}
            <div className={`${cardCls} p-5`}>
              <OpeningTimeline c={c} />
            </div>
          </div>
        )}

        {step === 5 && (
          <div className="space-y-5">
            <h1 className={h1}>{t("b.q.confirm")}</h1>

            <LowPriceDecision
              c={c}
              decision={lowPriceDecision}
              onKeep={() => setLowPriceDecision("keep")}
              onRaise={(cents) => setPrice(String(cents / 100))}
            />

            <div className={`${cardCls} p-5`}>
              <PaymentBreakdown c={c} title={t("b.youPay")} />
            </div>

            {cat && (
              <div className={`${cardCls} space-y-4 p-5`}>
                <h2 className="text-body font-semibold text-foreground">{t("b.afterTitle")}</h2>
                <WarrantyNote cat={cat} />
                <AcceptanceNote />
                <div className="border-t border-border pt-4">
                  <PublicAtLine c={c} />
                </div>
              </div>
            )}

            <MissingList c={c} />
          </div>
        )}
      </main>

      {/* 底部导航（在原型切换条之上） */}
      <div className="fixed inset-x-0 bottom-14 z-30 border-t border-border bg-card/95 backdrop-blur">
        <div className="mx-auto flex max-w-2xl items-center gap-3 px-4 py-3 sm:px-6">
          <button type="button" disabled={step === 0} onClick={() => setStep(step - 1)} className={`${btn.ghost} px-3 disabled:opacity-40`}>
            <IconChevronLeft size={18} />
            {t("b.prev")}
          </button>
          <div className="min-w-0 flex-1 text-right text-sm text-muted-foreground tabular-nums">
            {c.totalCents != null && step < STEPS.length - 1 && t("b.totalSoFar", { amount: money(c.totalCents) })}
          </div>
          {step < STEPS.length - 1 ? (
            <button type="button" disabled={!stepValid[step]} onClick={() => setStep(step + 1)} className={btn.primary}>
              {t("b.next")}
              <IconChevronRight size={18} />
            </button>
          ) : (
            <button type="button" disabled={!stepValid[step]} onClick={onPublish} className={btn.accent}>
              {t("cta.payAndPublish", { amount: money(c.totalCents) })}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
