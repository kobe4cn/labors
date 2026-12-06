// PROTOTYPE — 一次性代码，不要合入 main。
// 问题：Requester 发布 Job 的页面怎么设计？出价低于 Price Guide 时怎样提示才不打扰又有效？
// 三个方案在同一路由 /prototype/post-job 上，用 ?variant=A|B|C 切换；?as=aroha|wei 切换发布身份。
// 全部是内存假数据（见 ./prototype-post-job/model.ts），没有后端、没有持久化。
import { useState } from "react";
import { useSearchParams } from "react-router";
import { PrototypeSwitcher } from "~/components/prototype-switcher";
import { compute, IDENTITIES, initialForm, type PostJobForm } from "./prototype-post-job/model";
import { PrototypeStatePanel, PublishedNotice } from "./prototype-post-job/shared";
import * as A from "./prototype-post-job/variant-a";
import * as B from "./prototype-post-job/variant-b";
import * as C from "./prototype-post-job/variant-c";

export function meta() {
  return [{ title: "PROTOTYPE · 发布 Job" }];
}

const VARIANTS = [
  { key: "A", name: A.name, Component: A.VariantA },
  { key: "B", name: B.name, Component: B.VariantB },
  { key: "C", name: C.name, Component: C.VariantC },
];

const SCENARIOS: { label: string; patch: Partial<PostJobForm> }[] = [
  { label: "空白", patch: {} },
  {
    label: "送货 · 出价偏低",
    patch: {
      categoryId: "delivery",
      description: "20 张 GIB 板，2.4m × 1.2m，送到工地车库门口，无人签收可直接放下。",
      pickupAddress: "PlaceMakers, Mt Wellington",
      pickupReference: "PM-448120",
      equipment: ["ute", "trailer"],
      address: "14 Kowhai Rd, Ponsonby",
      priceDollars: "70",
    },
  },
  {
    label: "电 · 区间内",
    patch: {
      categoryId: "electrical",
      description: "Replace 3 double power points in the kitchen and add one outdoor light.",
      address: "8 Rata St, Grey Lynn",
      priceDollars: "260",
    },
  },
  {
    label: "水 · 明显偏低",
    patch: {
      categoryId: "plumbing",
      description: "厨房水槽下面漏水，水龙头也要换一个新的（龙头我已经买好）。",
      address: "3/22 Dominion Rd, Mt Eden",
      priceDollars: "90",
    },
  },
  {
    label: "清洗 · 高于区间",
    patch: {
      categoryId: "cleaning",
      description: "End of tenancy clean, 3 bedroom house, carpets included.",
      address: "51 Totara Ave, New Lynn",
      priceDollars: "240",
      timeStart: "2026-12-07T09:30",
      timeEnd: "2026-12-07T17:00",
    },
  },
];

export default function PrototypePostJob() {
  const [params, setParams] = useSearchParams();
  const variantKey = params.get("variant") ?? "A";
  const identityId = params.get("as") ?? IDENTITIES[0].id;
  const [formState, setFormState] = useState<PostJobForm>(() => initialForm(identityId));
  const [published, setPublished] = useState(false);

  const form = { ...formState, identityId };
  const c = compute(form);
  const set = <K extends keyof PostJobForm>(k: K, v: PostJobForm[K]) => setFormState((f) => ({ ...f, [k]: v }));
  const Variant = (VARIANTS.find((v) => v.key === variantKey) ?? VARIANTS[0]).Component;

  return (
    <div className="min-h-screen overflow-x-clip bg-slate-50 text-slate-900">
      {/* 原型控制条：不属于被评估的设计 */}
      <div className="flex flex-wrap items-center gap-2 border-b-2 border-dashed border-fuchsia-400 bg-fuchsia-50 px-3 py-1.5 text-xs text-fuchsia-900">
        <strong>PROTOTYPE</strong>
        <label className="flex items-center gap-1">
          身份
          <select
            className="max-w-[11rem] rounded border border-fuchsia-300 bg-white px-1 py-0.5"
            value={identityId}
            onChange={(e) => {
              const p = new URLSearchParams(params);
              p.set("as", e.target.value);
              setParams(p, { replace: true, preventScrollReset: true });
            }}
          >
            {IDENTITIES.map((i) => (
              <option key={i.id} value={i.id}>
                {i.label}
              </option>
            ))}
          </select>
        </label>
        <span className="ml-1">场景</span>
        {SCENARIOS.map((s) => (
          <button
            key={s.label}
            type="button"
            className="rounded border border-fuchsia-300 bg-white px-1.5 py-0.5 hover:bg-fuchsia-100"
            onClick={() => setFormState({ ...initialForm(identityId), ...s.patch })}
          >
            {s.label}
          </button>
        ))}
      </div>

      {/* key：切换方案或场景时让各方案的内部状态（步骤、touched）重置 */}
      <Variant key={variantKey} form={form} set={set} setForm={setFormState} c={c} onPublish={() => setPublished(true)} />

      {published && <PublishedNotice c={c} onReset={() => setPublished(false)} />}
      <PrototypeStatePanel form={form} c={c} />
      <PrototypeSwitcher variants={VARIANTS.map(({ key, name }) => ({ key, name }))} />
    </div>
  );
}
