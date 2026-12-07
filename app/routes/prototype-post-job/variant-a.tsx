// PROTOTYPE 方案 A：单页长表单 + 侧边实时汇总。
// Price Guide 提示：价格输入框下方内联、随输入实时更新，写出偏低百分比并给"一键调到区间下限"；
// 点"付款并发布"后弹出确认页，出价偏低时在那里二选一（提高价格 / 按原价发布）。
import { useState } from "react";
import { useI18n } from "./i18n";
import { IconBuilding, IconUsers } from "./icons";
import { CONFIG, fakeTranslate } from "./model";
import {
  AcceptanceNote,
  btn,
  cardCls,
  CategorySelect,
  ConfirmPaymentDialog,
  EquipmentPicker,
  Field,
  inputCls,
  MissingList,
  OpeningTimeline,
  PaymentBreakdown,
  PriceGuideBar,
  PriceHint,
  PriceInput,
  TimeWindowFields,
  TranslationNote,
  useGuideBasis,
  WarrantyNote,
  type VariantProps,
} from "./shared";

function Section({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-4 border-b border-border py-6 last:border-0 sm:py-8 md:grid-cols-[10rem_minmax(0,1fr)] md:gap-8">
      <h2 className="flex items-baseline gap-3 text-base font-semibold text-foreground md:flex-col md:gap-1">
        <span className="text-sm font-medium text-muted-foreground tabular-nums">{String(n).padStart(2, "0")}</span>
        {title}
      </h2>
      <div className="min-w-0 space-y-5">{children}</div>
    </section>
  );
}

function Summary({ c, onOpenConfirm }: { c: VariantProps["c"]; onOpenConfirm: () => void }) {
  const { t } = useI18n();
  return (
    <div className="space-y-4">
      <div className={`${cardCls} p-5`}>
        <PaymentBreakdown c={c} title={t("a.summaryTitle")} />
        <div className="mt-5 space-y-3">
          <MissingList c={c} />
          <button type="button" disabled={!c.canPublish} onClick={onOpenConfirm} className={`${btn.primary} w-full`}>
            {t("a.reviewAndPay")}
          </button>
        </div>
      </div>
      {c.category && (
        <div className={`${cardCls} space-y-4 p-5`}>
          <WarrantyNote cat={c.category} />
          <AcceptanceNote />
        </div>
      )}
    </div>
  );
}

export function VariantA(props: VariantProps) {
  const { form, set, c, onPublish } = props;
  const { t, money } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const cat = c.category;
  const tr = fakeTranslate(form.description);
  const basis = useGuideBasis(c);
  const isDelivery = !!cat?.isDelivery;
  const raise = (cents: number) => set("priceDollars", String(cents / 100));

  return (
    <div className="mx-auto max-w-6xl px-4 pb-48 sm:px-6 lg:px-8 lg:pb-24">
      <header className="py-8 sm:py-10">
        <p className="text-sm font-medium tracking-wide text-primary uppercase">{t("common.postJobEyebrow")}</p>
        <h1 className="mt-1 text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">{t("a.title")}</h1>
        <p className="mt-2 flex flex-wrap items-center gap-x-2 text-body text-muted-foreground">
          {c.identity.kind === "member" ? (
            <span className="inline-flex items-start gap-2">
              <IconBuilding size={16} className="mt-[3px] shrink-0 text-primary" />
              {t("common.postingAsOrg", { org: c.identity.organizationName ?? "", person: c.identity.personName })}
            </span>
          ) : (
            t("common.postingAs", { person: c.identity.personName })
          )}
        </p>
      </header>

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_340px] xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0 space-y-8">
        <div className={`${cardCls} px-5 sm:px-8`}>
          <Section n={1} title={t("field.category")}>
            <Field id="category" label={t("a.categoryLabel")} error={c.errors.category && t(c.errors.category)}>
              {(a) => <CategorySelect a={a} value={form.categoryId} onChange={(v) => set("categoryId", v)} />}
            </Field>
            {cat && <WarrantyNote cat={cat} />}
          </Section>

          <Section n={2} title={t("field.description")}>
            <Field
              id="description"
              label={t("a.descriptionLabel")}
              help={t("help.description")}
              error={c.errors.description && t(c.errors.description)}
            >
              {(a) => (
                <textarea
                  {...a}
                  rows={5}
                  className={inputCls}
                  placeholder={cat ? t(`cat.${cat.id}.template`) : t("ph.description")}
                  value={form.description}
                  onChange={(e) => set("description", e.target.value)}
                />
              )}
            </Field>
            <TranslationNote tr={tr} />
          </Section>

          <Section n={3} title={isDelivery ? t("a.sectionDelivery") : t("field.address")}>
            {isDelivery && (
              <>
                <div className="grid gap-5 sm:grid-cols-2">
                  <Field id="pickup" label={t("field.pickupAddress")} error={c.errors.pickupAddress && t(c.errors.pickupAddress)}>
                    {(a) => <input {...a} className={inputCls} placeholder={t("ph.pickup")} value={form.pickupAddress} onChange={(e) => set("pickupAddress", e.target.value)} />}
                  </Field>
                  <Field
                    id="pickup-ref"
                    label={t("field.pickupReference")}
                    help={t("help.pickupReference")}
                    error={c.errors.pickupReference && t(c.errors.pickupReference)}
                  >
                    {(a) => <input {...a} className={inputCls} placeholder="PM-448120" value={form.pickupReference} onChange={(e) => set("pickupReference", e.target.value)} />}
                  </Field>
                </div>
                <Field id="equipment" group label={t("field.equipment")} help={t("help.equipment")} error={c.errors.equipment && t(c.errors.equipment)}>
                  {() => <EquipmentPicker value={form.equipment} onChange={(v) => set("equipment", v)} />}
                </Field>
              </>
            )}
            <Field
              id="address"
              label={isDelivery ? t("field.dropoff") : t("field.address")}
              help={t("help.address")}
              error={c.errors.address && t(c.errors.address)}
            >
              {(a) => <input {...a} className={inputCls} autoComplete="street-address" placeholder={t("ph.address")} value={form.address} onChange={(e) => set("address", e.target.value)} />}
            </Field>
          </Section>

          <Section n={4} title={t("field.timeWindow")}>
            <TimeWindowFields form={form} set={set} c={c} />
            <p className="text-sm text-muted-foreground">{t("help.expire")}</p>
          </Section>

          <Section n={5} title={t("field.price")}>
            <Field id="price" label={t("a.priceLabel")} help={t("help.price")} error={c.errors.price && t(c.errors.price)}>
              {(a) => (
                <div className="max-w-xs">
                  <PriceInput a={a} value={form.priceDollars} onChange={(v) => set("priceDollars", v)} large />
                </div>
              )}
            </Field>
            {c.guide ? (
              <div className="space-y-4">
                <div>
                  <p className="text-body text-foreground">
                    <span className="font-medium">{t("guide.name")}</span> · {t("guide.range", { low: money(c.guide.lowCents), high: money(c.guide.highCents) })}
                  </p>
                  <p className="text-sm text-muted-foreground">{basis}</p>
                </div>
                <PriceGuideBar c={c} />
                <PriceHint c={c} onRaise={raise} />
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{t("guide.chooseCategory")}</p>
            )}
          </Section>

          <Section n={6} title={t("a.sectionWho")}>
            {c.identity.favoriteWorkers.length > 0 ? (
              <label className="flex cursor-pointer items-start gap-3 rounded-md border border-border p-4 hover:bg-muted">
                <input
                  type="checkbox"
                  className="mt-0.5 h-5 w-5 shrink-0 accent-primary"
                  checked={form.favoritesFirst}
                  onChange={(e) => set("favoritesFirst", e.target.checked)}
                />
                <span className="text-body">
                  <span className="block font-medium text-foreground">
                    {t("fav.toggle", { n: c.identity.favoriteWorkers.length, min: CONFIG.favoriteExclusiveMinutes })}
                  </span>
                  <span className="mt-0.5 flex items-center gap-1.5 text-muted-foreground">
                    <IconUsers size={16} />
                    {c.identity.favoriteWorkers.map((w) => w.name).join(" · ")}
                  </span>
                </span>
              </label>
            ) : (
              <p className="text-body text-muted-foreground">{t("fav.none")}</p>
            )}
            <OpeningTimeline c={c} />
          </Section>
        </div>
          <div className="lg:hidden">
            <Summary c={c} onOpenConfirm={() => setConfirming(true)} />
          </div>
        </div>

        <aside className="hidden lg:block">
          <div className="sticky top-6">
            <Summary c={c} onOpenConfirm={() => setConfirming(true)} />
          </div>
        </aside>
      </div>

      {/* 手机 / 平板：固定在底部切换条之上的汇总条 */}
      <div className="fixed inset-x-0 bottom-14 z-30 border-t border-border bg-card/95 backdrop-blur lg:hidden">
        <div className="mx-auto flex max-w-6xl items-center gap-3 px-4 py-3 sm:px-6">
          <div className="min-w-0 flex-1">
            <div className="text-lg font-semibold tabular-nums">{money(c.totalCents)}</div>
            <div className="truncate text-sm text-muted-foreground tabular-nums">
              {t("pay.short", { price: money(c.priceCents), fee: money(c.feeCents) })}
            </div>
          </div>
          <button type="button" disabled={!c.canPublish} onClick={() => setConfirming(true)} className={btn.primary}>
            {t("a.reviewAndPayShort")}
          </button>
        </div>
      </div>

      {confirming && (
        <ConfirmPaymentDialog
          c={c}
          set={set}
          onClose={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            onPublish();
          }}
        />
      )}
    </div>
  );
}
