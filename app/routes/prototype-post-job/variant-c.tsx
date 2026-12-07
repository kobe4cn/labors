// PROTOTYPE 方案 C：先选 Category，再给出按 Category 预填的模板。
// Price Guide 提示：价格默认预填为中位价（锚定），用滑杆调；右侧"工人看到的样子"里用被 Grab 的可能性说话，
// 偏低时实时写出具体百分比（可照常发布）；点发布后弹出确认页，偏低时二选一。
import { useState } from "react";
import { useI18n } from "./i18n";
import { CategoryIcon, IconArrowRight, IconBuilding, IconCalendar, IconEye, IconLock, IconMapPin, IconUsers } from "./icons";
import { CATEGORIES, CONFIG, EQUIPMENT, fakeTranslate, grabLikelihood, priceGuideFor, type CategoryId } from "./model";
import {
  btn,
  cardCls,
  ConfirmPaymentDialog,
  EquipmentPicker,
  Field,
  inputCls,
  MissingList,
  PriceHint,
  TimeWindowFields,
  TranslationNote,
  useGuideBasis,
  WarrantyBadge,
  WarrantyNote,
  OpeningTimeline,
  AcceptanceNote,
  type VariantProps,
} from "./shared";

function suburbOf(addr: string) {
  const parts = addr
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1] : null;
}

export function VariantC(props: VariantProps) {
  const { form, set, setForm, c, onPublish } = props;
  const { t, money, moneyShort, dateTime, time } = useI18n();
  const [tab, setTab] = useState<"edit" | "preview">("edit");
  const [confirming, setConfirming] = useState(false);
  const cat = c.category;
  const basis = useGuideBasis(c);

  function pick(id: CategoryId) {
    const next = CATEGORIES.find((x) => x.id === id)!;
    const eq = next.defaultEquipment ?? [];
    setForm({
      ...form,
      categoryId: id,
      description: form.description.trim() ? form.description : t(`cat.${id}.template`),
      equipment: eq,
      priceDollars: String(priceGuideFor(next, eq).medianCents / 100),
    });
  }

  if (!cat) {
    return (
      <div className="mx-auto max-w-5xl px-4 py-10 pb-28 sm:px-6 lg:px-8">
        <p className="text-sm font-medium tracking-wide text-primary uppercase">{t("common.postJobEyebrow")}</p>
        <h1 className="mt-1 text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">{t("c.title")}</h1>
        <p className="mt-2 flex flex-wrap items-center gap-x-2 text-body text-muted-foreground">
          {t("c.subtitle")}
          {c.identity.kind === "member" && (
            <span className="inline-flex items-center gap-1.5">
              <IconBuilding size={16} className="text-primary" />
              {t("common.postingAsOrg", { org: c.identity.organizationName ?? "", person: c.identity.personName })}
            </span>
          )}
        </p>
        <div className="mt-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {CATEGORIES.map((x) => (
            <button
              key={x.id}
              type="button"
              onClick={() => pick(x.id)}
              className={`${cardCls} group flex flex-col p-5 text-left transition-colors duration-150 hover:border-primary`}
            >
              <span className="flex items-center justify-between">
                <span className="flex h-10 w-10 items-center justify-center rounded-md bg-muted text-primary transition-colors duration-150 group-hover:bg-primary group-hover:text-on-primary">
                  <CategoryIcon id={x.id} size={20} />
                </span>
                <IconArrowRight size={18} className="text-muted-foreground transition-transform duration-200 group-hover:translate-x-0.5 group-hover:text-primary" />
              </span>
              <span className="mt-4 block text-lg font-semibold text-foreground">{t(`cat.${x.id}.name`)}</span>
              <span className="mt-0.5 block text-body text-muted-foreground">{t(`cat.${x.id}.blurb`)}</span>
              <span className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                <span className="text-body font-medium text-foreground tabular-nums">
                  {t("c.typical", { low: moneyShort(x.priceGuide.lowCents), high: moneyShort(x.priceGuide.highCents) })}
                </span>
                <WarrantyBadge cat={x} />
              </span>
            </button>
          ))}
        </div>
      </div>
    );
  }

  const g = c.guide!;
  const sliderMin = Math.round((g.lowCents * 0.5) / 100);
  const sliderMax = Math.round((g.highCents * 1.4) / 100);
  const pos = (cents: number) => ((cents / 100 - sliderMin) / (sliderMax - sliderMin)) * 100;
  const like = grabLikelihood(c.position);
  const tr = fakeTranslate(form.description);
  const suburb = suburbOf(cat.isDelivery ? form.pickupAddress : form.address);
  const e = c.errors;

  const editPane = (
    <div className="space-y-5">
      <div className={`${cardCls} space-y-5 p-5 sm:p-6`}>
        <div className="flex items-center justify-between gap-3">
          <span className="inline-flex items-center gap-2 text-lg font-semibold text-foreground">
            <CategoryIcon id={cat.id} size={20} className="text-primary" />
            {t(`cat.${cat.id}.name`)}
          </span>
          <button type="button" onClick={() => set("categoryId", null)} className={`${btn.ghost} px-3`}>
            {t("c.changeCategory")}
          </button>
        </div>
        <WarrantyNote cat={cat} />
        <Field id="description" label={t("c.descriptionLabel", { name: t(`cat.${cat.id}.name`) })} help={t("help.description")} error={e.description && t(e.description)}>
          {(a) => <textarea {...a} rows={6} className={inputCls} value={form.description} onChange={(ev) => set("description", ev.target.value)} />}
        </Field>
        {cat.isDelivery && (
          <div className="grid gap-5 sm:grid-cols-2">
            <Field id="pickup" label={t("field.pickupAddress")} error={e.pickupAddress && t(e.pickupAddress)}>
              {(a) => <input {...a} className={inputCls} placeholder={t("ph.pickup")} value={form.pickupAddress} onChange={(ev) => set("pickupAddress", ev.target.value)} />}
            </Field>
            <Field id="pickup-ref" label={t("field.pickupReference")} help={t("help.pickupReference")} error={e.pickupReference && t(e.pickupReference)}>
              {(a) => <input {...a} className={inputCls} placeholder="PM-448120" value={form.pickupReference} onChange={(ev) => set("pickupReference", ev.target.value)} />}
            </Field>
            <div className="sm:col-span-2">
              <Field id="equipment" group label={t("c.equipmentLabel")} error={e.equipment && t(e.equipment)}>
                {() => <EquipmentPicker value={form.equipment} onChange={(v) => set("equipment", v)} />}
              </Field>
            </div>
          </div>
        )}
        <Field id="address" label={cat.isDelivery ? t("field.dropoff") : t("field.address")} help={t("help.address")} error={e.address && t(e.address)}>
          {(a) => <input {...a} className={inputCls} autoComplete="street-address" placeholder={t("ph.address")} value={form.address} onChange={(ev) => set("address", ev.target.value)} />}
        </Field>
        <TimeWindowFields form={form} set={set} c={c} />
      </div>

      <div className={`${cardCls} p-5 sm:p-6`}>
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <label htmlFor="price" className="text-body font-medium text-foreground">
            {t("field.price")}
          </label>
          <span className="text-sm text-muted-foreground">{basis}</span>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex items-center gap-1">
            <span className="text-3xl font-semibold text-foreground">$</span>
            <input
              id="price"
              inputMode="decimal"
              autoComplete="off"
              aria-invalid={!!e.price}
              aria-describedby="price-error price-hint"
              className="min-h-12 w-36 border-b-2 border-border bg-transparent text-3xl font-semibold text-foreground tabular-nums transition-colors duration-150 focus:border-primary focus:outline-none"
              value={form.priceDollars}
              onChange={(ev) => set("priceDollars", ev.target.value)}
            />
          </div>
          <span className="text-sm text-muted-foreground">{t("c.prefilled", { median: money(g.medianCents) })}</span>
        </div>
        {e.price && (
          <p id="price-error" className="mt-2 text-sm text-destructive">
            {t(e.price)}
          </p>
        )}
        <input
          type="range"
          aria-label={t("c.slider")}
          min={sliderMin}
          max={sliderMax}
          step={5}
          value={c.priceCents != null ? Math.round(c.priceCents / 100) : sliderMin}
          onChange={(ev) => set("priceDollars", ev.target.value)}
          className="range-guide mt-5 h-11 w-full cursor-pointer"
          style={
            {
              "--range-bg": `linear-gradient(to right, color-mix(in srgb, var(--color-warning) 35%, transparent) 0% ${pos(g.lowCents)}%, color-mix(in srgb, var(--color-primary) 25%, transparent) ${pos(g.lowCents)}% ${pos(g.highCents)}%, color-mix(in srgb, var(--color-secondary) 25%, transparent) ${pos(g.highCents)}% 100%)`,
            } as React.CSSProperties
          }
        />
        <div className="mt-1 flex justify-between gap-2 text-sm text-muted-foreground tabular-nums">
          <span>${sliderMin}</span>
          <span className="text-center font-medium text-primary">{t("guide.range", { low: money(g.lowCents), high: money(g.highCents) })}</span>
          <span>${sliderMax}</span>
        </div>
        <div id="price-hint" className="mt-4">
          <PriceHint c={c} showWithin={false} />
        </div>
      </div>

      {c.identity.favoriteWorkers.length > 0 && (
        <label className={`${cardCls} flex cursor-pointer items-start gap-3 p-4 hover:bg-muted`}>
          <input type="checkbox" checked={form.favoritesFirst} onChange={(ev) => set("favoritesFirst", ev.target.checked)} className="mt-0.5 h-5 w-5 shrink-0 accent-primary" />
          <span className="text-body">
            <span className="block font-medium text-foreground">{t("fav.toggle", { n: c.identity.favoriteWorkers.length, min: CONFIG.favoriteExclusiveMinutes })}</span>
            <span className="mt-0.5 flex items-center gap-1.5 text-muted-foreground">
              <IconUsers size={16} />
              {c.identity.favoriteWorkers.map((w) => w.name).join(" · ")}
            </span>
          </span>
        </label>
      )}
    </div>
  );

  const start = c.schedule.stages[2].to;
  const end = form.timeEnd ? new Date(form.timeEnd) : null;
  const previewPane = (
    <div className="space-y-4">
      <p className="flex items-center gap-1.5 text-sm font-medium tracking-wide text-muted-foreground uppercase">
        <IconEye size={16} />
        {t("c.previewTitle")}
      </p>
      <div className={`${cardCls} p-5 shadow-sm`}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <IconMapPin size={14} />
              {t(`cat.${cat.id}.name`)} · {suburb ?? t("c.suburbPlaceholder")}
            </span>
            <p className="mt-2 line-clamp-3 text-body break-words whitespace-pre-line text-foreground">
              {tr ? `[${t("tr.sample")}] ${tr.excerpt}` : t("c.descPlaceholder")}
            </p>
            {tr && <span className="mt-1 inline-block text-sm text-primary underline">{t("c.viewOriginal", { lang: t(`lang.${tr.source}`) })}</span>}
          </div>
          <span className="shrink-0 text-2xl font-semibold text-foreground tabular-nums">{money(c.priceCents)}</span>
        </div>
        <div className="mt-4 flex flex-wrap gap-1.5 text-sm">
          <span className="inline-flex items-center gap-1 rounded border border-border bg-muted px-2 py-0.5 text-muted-foreground">
            <IconCalendar size={14} />
            {start ? dateTime(start) : "—"}
            {end && !Number.isNaN(end.getTime()) && ` – ${time(end)}`}
          </span>
          {form.equipment.map((id) => (
            <span key={id} className="rounded border border-border bg-muted px-2 py-0.5 text-muted-foreground">
              {t("c.needs", { eq: t(`eq.${EQUIPMENT.find((x) => x.id === id)!.id}`) })}
            </span>
          ))}
          <WarrantyBadge cat={cat} />
        </div>
        <p className="mt-3 flex items-center gap-1.5 text-sm text-muted-foreground">
          <IconLock size={14} />
          {t("c.securedNote", { amount: money(c.priceCents) })}
        </p>
        <button type="button" disabled className="mt-4 min-h-11 w-full rounded-md bg-muted text-body font-semibold text-muted-foreground">
          {t("c.grab")}
        </button>
      </div>

      <div className={`${cardCls} p-5`}>
        <div className="flex items-center justify-between gap-3 text-body">
          <span className="text-muted-foreground">{t("c.atThisPrice")}</span>
          <span className={`font-semibold ${like.score < 40 ? "text-warning" : "text-success"}`}>{t(like.key)}</span>
        </div>
        <div className="mt-2 h-2 rounded-full bg-muted" role="presentation">
          <div className={`h-2 rounded-full transition-[width] duration-200 ${like.score < 40 ? "bg-warning" : "bg-success"}`} style={{ width: `${like.score}%` }} />
        </div>
        <p className="mt-2 text-sm text-muted-foreground">{t("c.likeNote")}</p>
      </div>

      <div className={`${cardCls} space-y-4 p-5`}>
        <p className="text-sm font-medium tracking-wide text-muted-foreground uppercase">{t("c.whatNext")}</p>
        <OpeningTimeline c={c} />
        <div className="border-t border-border pt-4">
          <AcceptanceNote />
        </div>
      </div>
    </div>
  );

  return (
    <div className="pb-48">
      <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6 lg:px-8">
        <div role="tablist" aria-label={t("c.tabs")} className="mb-5 flex rounded-md border border-border bg-card p-1 lg:hidden">
          {(["edit", "preview"] as const).map((k) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={tab === k}
              onClick={() => setTab(k)}
              className={`min-h-11 flex-1 rounded text-body font-medium transition-colors duration-150 ${tab === k ? "bg-primary text-on-primary" : "text-muted-foreground hover:bg-muted"}`}
            >
              {k === "edit" ? t("c.tabEdit") : t("c.tabPreview")}
            </button>
          ))}
        </div>
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px] lg:gap-8">
          <div className={tab === "edit" ? "min-w-0" : "hidden min-w-0 lg:block"}>{editPane}</div>
          <div className={tab === "preview" ? "min-w-0" : "hidden min-w-0 lg:block"}>
            <div className="lg:sticky lg:top-6">{previewPane}</div>
          </div>
        </div>
      </div>

      <div className="fixed inset-x-0 bottom-14 z-30 border-t border-border bg-card/95 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center gap-3 px-4 py-3 sm:px-6 lg:px-8">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline gap-x-3">
              <span className="text-lg font-semibold tabular-nums">{money(c.totalCents)}</span>
              <span className="truncate text-sm text-muted-foreground tabular-nums">{t("pay.short", { price: money(c.priceCents), fee: money(c.feeCents) })}</span>
            </div>
            <div className="hidden sm:block">
              <MissingList c={c} />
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
