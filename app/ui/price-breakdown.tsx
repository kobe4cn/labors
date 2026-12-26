// PriceBreakdown（MASTER.md 第 7 节、ADR 0004 价格透明）：Job 价格与 Service Fee
// 分两行展示、不合成一个总价字段；Requester 额外看到加粗的合计行，Worker 只看到
// Job 价格（他的到手金额）。传入 paymentFeeCents（> 0，#2993，ADR 0033 §6）时
// 在 Service Fee 行之后多一行支付手续费、合计按三项算——合计仍只是相加，组件内
// 不计算任何费用。金额用 Money（formatNzd + tabular-nums）；文案由调用方从字典
// 取后传入。
import { paymentTotal } from "../core/payment-fee";
import type { Cents } from "../core/money";
import type { Lang } from "../i18n";
import { Money } from "./money";

export type PriceBreakdownLabels = {
  jobPrice: string;
  serviceFee: string;
  /** 支付手续费行（只在 paymentFeeCents > 0 时渲染）的文案。 */
  paymentFee?: string;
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
  paymentFeeCents,
  labels,
  lang,
  audience,
}: {
  jobPriceCents: Cents;
  /** Requester 版必传；Worker 版不展示，可不传。 */
  serviceFeeCents?: Cents;
  /** 支付手续费（ADR 0033 §6，#2993）：> 0 时在 Service Fee 行之后显示一行
   * 并计入合计；不传或为 0（旧快照、平台承担）不显示、合计不变。Worker 版
   * 不展示，可不传。 */
  paymentFeeCents?: Cents;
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
          {(paymentFeeCents ?? 0) > 0 && (
            <Row
              label={labels.paymentFee ?? ""}
              cents={paymentFeeCents ?? 0}
              lang={lang}
            />
          )}
          <div className="mt-1.5 flex items-baseline justify-between gap-4 border-t-2 border-foreground pt-1.5 font-semibold">
            <span>{labels.total}</span>
            <Money
              cents={paymentTotal({
                price: jobPriceCents,
                fee: serviceFeeCents ?? 0,
                paymentFee: paymentFeeCents ?? 0,
              })}
              lang={lang}
            />
          </div>
        </>
      )}
    </div>
  );
}
