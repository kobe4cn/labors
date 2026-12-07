// PROTOTYPE — 一次性代码，不要合入 main。
// 问题：Requester 发布 Job 的页面怎么设计？出价低于 Price Guide 时怎样提示才不打扰又有效？
// 三个方案在同一路由 /prototype/post-job 上，用 ?variant=A|B|C 切换；?as=aroha|wei 切换发布身份；?lang=zh|en 切换语言。
// 全部是内存假数据（见 ./prototype-post-job/model.ts），没有后端、没有持久化。
// 静态发布兼容：不用 loader / action；"当前时间"只在客户端计算，挂载前只渲染与语言无关的骨架，避免 hydration 不一致。
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { PrototypeSwitcher } from "~/components/prototype-switcher";
import { useI18n, type Lang, type MsgKey } from "./prototype-post-job/i18n";
import {
  addMinutes,
  compute,
  IDENTITIES,
  initialForm,
  toLocalInput,
  tomorrowAt,
  type PostJobForm,
} from "./prototype-post-job/model";
import { PublishedNotice, useNow } from "./prototype-post-job/shared";
import * as A from "./prototype-post-job/variant-a";
import * as B from "./prototype-post-job/variant-b";
import * as C from "./prototype-post-job/variant-c";

export function meta() {
  return [{ title: "PROTOTYPE · 发布工作 / Post a Job" }];
}

const VARIANTS = [
  { key: "A", Component: A.VariantA },
  { key: "B", Component: B.VariantB },
  { key: "C", Component: C.VariantC },
] as const;

// 场景里的描述是"Requester 自己输入的内容"，故意保留原文语言（中文或英文），用来演示机器翻译。
const SCENARIOS: { label: MsgKey; patch: (now: Date) => Partial<PostJobForm> }[] = [
  { label: "scn.blank", patch: () => ({}) },
  {
    label: "scn.deliveryLow",
    patch: () => ({
      categoryId: "delivery",
      description: "20 张 GIB 板，2.4m × 1.2m，送到工地车库门口，无人签收可直接放下。",
      pickupAddress: "PlaceMakers, Mt Wellington",
      pickupReference: "PM-448120",
      equipment: ["ute", "trailer"],
      address: "14 Kowhai Rd, Ponsonby",
      priceDollars: "70",
    }),
  },
  {
    label: "scn.electricalWithin",
    patch: () => ({
      categoryId: "electrical",
      description: "Replace 3 double power points in the kitchen and add one outdoor light.",
      address: "8 Rata St, Grey Lynn",
      priceDollars: "260",
    }),
  },
  {
    label: "scn.plumbingFarLow",
    patch: () => ({
      categoryId: "plumbing",
      description: "厨房水槽下面漏水，水龙头也要换一个新的（龙头我已经买好）。",
      address: "3/22 Dominion Rd, Mt Eden",
      priceDollars: "90",
    }),
  },
  {
    label: "scn.cleaningSoon",
    patch: (now) => ({
      categoryId: "cleaning",
      description: "End of tenancy clean, 3 bedroom house, carpets included.",
      address: "51 Totara Ave, New Lynn",
      priceDollars: "240",
      timeStart: toLocalInput(addMinutes(now, 50)),
      timeEnd: toLocalInput(addMinutes(now, 50 + 6 * 60)),
    }),
  },
  {
    label: "scn.handyman200",
    patch: (now) => ({
      categoryId: "handyman",
      description: "Hang 2 heavy mirrors and fix a sticking bedroom door.",
      address: "7 Puriri Pl, Takapuna",
      priceDollars: "200",
      timeStart: toLocalInput(tomorrowAt(now, 13)),
      timeEnd: toLocalInput(tomorrowAt(now, 17)),
    }),
  },
];

export default function PrototypePostJob() {
  const now = useNow();
  const { lang } = useI18n();

  useEffect(() => {
    document.documentElement.lang = lang === "en" ? "en-NZ" : "zh-CN";
  }, [lang]);

  // 预渲染 / 首次 hydration：只渲染与 URL 参数、语言、时间都无关的骨架
  if (!now) return <LoadingShell />;
  return <PostJobPrototype initialNow={now} now={now} />;
}

function LoadingShell() {
  return (
    <div className="min-h-screen" aria-busy="true">
      <div className="h-12 bg-foreground" />
      <div className="mx-auto max-w-6xl animate-pulse space-y-4 px-4 py-10 sm:px-6 lg:px-8">
        <div className="h-4 w-24 rounded bg-muted" />
        <div className="h-9 w-64 max-w-full rounded bg-muted" />
        <div className="h-64 rounded-lg border border-border bg-card" />
      </div>
    </div>
  );
}

function PostJobPrototype({ initialNow, now }: { initialNow: Date; now: Date }) {
  const [params, setParams] = useSearchParams();
  const { t, lang, money } = useI18n();
  const variantKey = params.get("variant") ?? "A";
  const identityId = IDENTITIES.some((i) => i.id === params.get("as")) ? params.get("as")! : IDENTITIES[0].id;
  const [formState, setFormState] = useState<PostJobForm>(() => initialForm(identityId, initialNow));
  const [published, setPublished] = useState(false);
  const [debugOpen, setDebugOpen] = useState(false);
  const [scenarioKey, setScenarioKey] = useState(0);

  const form = { ...formState, identityId };
  const c = compute(form, now);
  const set = <K extends keyof PostJobForm>(k: K, v: PostJobForm[K]) => setFormState((f) => ({ ...f, [k]: v }));
  const Variant = (VARIANTS.find((v) => v.key === variantKey) ?? VARIANTS[0]).Component;

  const setParam = (k: string, v: string) => {
    const p = new URLSearchParams(params);
    p.set(k, v);
    setParams(p, { replace: true, preventScrollReset: true });
  };

  const ctl = "inline-flex min-h-11 items-center rounded-md border border-card/30 px-3 text-sm whitespace-nowrap transition-colors duration-150 hover:bg-card/15";

  return (
    <div className="min-h-screen overflow-x-clip">
      {/* 原型控制条：不属于被评估的设计 */}
      <div className="bg-foreground text-card">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 sm:px-6 lg:px-8">
          <label className="flex items-center gap-2 text-sm">
            <span className="text-card/80">{t("proto.identity")}</span>
            <select className={`${ctl} max-w-[15rem] bg-foreground`} value={identityId} onChange={(e) => setParam("as", e.target.value)}>
              {IDENTITIES.map((i) => (
                <option key={i.id} value={i.id}>
                  {t(`identity.${i.id}`)}
                </option>
              ))}
            </select>
          </label>
          <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto sm:flex-1">
            <span className="shrink-0 text-sm text-card/80">{t("proto.scenario")}</span>
            <div className="flex min-w-0 gap-2 overflow-x-auto py-0.5">
              {SCENARIOS.map((s) => (
                <button
                  key={s.label}
                  type="button"
                  className={ctl}
                  onClick={() => {
                    setFormState({ ...initialForm(identityId, now), ...s.patch(now) });
                    setScenarioKey((k) => k + 1);
                  }}
                >
                  {t(s.label)}
                </button>
              ))}
            </div>
          </div>
          <button type="button" className={ctl} aria-expanded={debugOpen} onClick={() => setDebugOpen(!debugOpen)}>
            {t("proto.debug")}
          </button>
        </div>
        {debugOpen && (
          <pre className="mx-auto max-h-[50vh] max-w-6xl overflow-auto border-t border-card/20 px-4 py-3 font-mono text-sm whitespace-pre-wrap text-card/90 sm:px-6 lg:px-8">
            {JSON.stringify(
              {
                form,
                computed: {
                  now: c.now.toISOString(),
                  identity: c.identity.id,
                  category: c.category?.id ?? null,
                  warrantyDays: c.category?.warrantyDays ?? null,
                  priceGuide: c.guide && { low: money(c.guide.lowCents), median: money(c.guide.medianCents), high: money(c.guide.highCents), equipmentBump: money(c.guide.bumpCents) },
                  position: c.position,
                  jobPrice: money(c.priceCents),
                  serviceFee: money(c.feeCents),
                  totalChargedAtPublish: money(c.totalCents),
                  schedule: c.schedule.stages.map((s) => ({ stage: s.key, from: s.from.toISOString(), to: s.to?.toISOString() ?? null, minutes: s.minutes, skipped: s.skipped ?? null })),
                  publicAt: c.schedule.publicAt.toISOString(),
                  compressed: c.schedule.compressed,
                  directPublic: c.schedule.directPublic,
                  latestStart: c.latestStart.toISOString(),
                  errors: c.errors,
                },
              },
              null,
              2,
            )}
          </pre>
        )}
      </div>

      {/* key：切换方案或场景时让各方案的内部状态（步骤、弹窗）重置 */}
      <Variant key={`${variantKey}-${scenarioKey}`} form={form} set={set} setForm={setFormState} c={c} onPublish={() => setPublished(true)} />

      {published && <PublishedNotice c={c} onReset={() => setPublished(false)} />}
      <PrototypeSwitcher
        variants={VARIANTS.map(({ key }) => ({ key, name: t(`variant.${key}`) }))}
        labels={{ prev: t("proto.prev"), next: t("proto.next"), prototype: t("proto.switcher") }}
        right={<LanguageSwitch lang={lang} onChange={(l) => setParam("lang", l)} label={t("proto.language")} />}
      />
    </div>
  );
}

function LanguageSwitch({ lang, onChange, label }: { lang: Lang; onChange: (l: Lang) => void; label: string }) {
  const opts: { key: Lang; text: string; full: string }[] = [
    { key: "zh", text: "中文", full: "简体中文" },
    { key: "en", text: "EN", full: "English" },
  ];
  return (
    <div role="group" aria-label={label} className="flex items-center rounded-md border border-card/30 p-0.5">
      {opts.map((o) => (
        <button
          key={o.key}
          type="button"
          lang={o.key === "zh" ? "zh-CN" : "en"}
          aria-pressed={lang === o.key}
          aria-label={o.full}
          onClick={() => onChange(o.key)}
          className={`min-h-10 min-w-11 rounded px-2.5 text-sm font-medium transition-colors duration-150 ${lang === o.key ? "bg-card text-foreground" : "text-card hover:bg-card/15"}`}
        >
          {o.text}
        </button>
      ))}
    </div>
  );
}
