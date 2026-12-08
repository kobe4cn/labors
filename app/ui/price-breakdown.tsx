// PriceBreakdown（MASTER.md 第 7 节、ADR 0004 价格透明）：Job 价格与 Service Fee
// 分两行展示、不合成一个总价字段；Requester 额外看到加粗的合计行，Worker 只看到
// Job 价格（他的到手金额）。合计 = 两者相加，组件内不计算 Service Fee。
// 金额用 Money（formatNzd + tabular-nums）；文案由调用方从字典取后传入。
import type { Cents } from "../core/money";
import type { Lang } from "../i18n";
import { Money } from "./money";

export type PriceBreakdownLabels = {
  jobPrice: string;
  serviceFee: string;
  total: string;
};

function Row({
  label,
  cents,
  lang,
  strong = false,
}: {
  label: string;
  cents: Cents;
  lang: Lang;
  strong?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <span className={strong ? "" : "text-muted-foreground"}>{label}</span>
      <Money cents={cents} lang={lang} />
    </div>
  );
}

export function PriceBreakdown({
  jobPriceCents,
  serviceFeeCents,
  labels,
  lang,
  audience,
}: {
  jobPriceCents: Cents;
  /** Requester 版必传；Worker 版不展示，可不传。 */
  serviceFeeCents?: Cents;
  labels: PriceBreakdownLabels;
  lang: Lang;
  audience: "requester" | "worker";
}) {
  return (
    <div className="text-sm">
      <Row label={labels.jobPrice} cents={jobPriceCents} lang={lang} />
      {audience === "requester" && (
        <>
          <Row
            label={labels.serviceFee}
            cents={serviceFeeCents ?? 0}
            lang={lang}
          />
          <div className="mt-1.5 flex items-baseline justify-between gap-4 border-t-2 border-foreground pt-1.5 font-semibold">
            <span>{labels.total}</span>
            <Money
              cents={jobPriceCents + (serviceFeeCents ?? 0)}
              lang={lang}
            />
          </div>
        </>
      )}
    </div>
  );
}
