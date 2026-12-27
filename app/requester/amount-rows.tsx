// Requester 列表手机卡片里的「Job 价格 / Service Fee」两行（标签 + 金额）：
// 竖排两行，与表格的两列同源。两笔金额分开展示、不合成总价（ADR 0004）。
// requester.jobs 与 Organization jobs（R5-16，#3033）两页共用。
import { t, type Lang } from "../i18n";
import { Money } from "../ui/money";

export function AmountRows({
  row,
  lang,
  className,
}: {
  row: { jobPriceCents: number; serviceFeeCents: number };
  lang: Lang;
  className?: string;
}) {
  const rows = [
    {
      key: "jobPrice",
      label: t(lang, "common.term.jobPrice"),
      cents: row.jobPriceCents,
    },
    {
      key: "serviceFee",
      label: t(lang, "common.term.serviceFee"),
      cents: row.serviceFeeCents,
    },
  ];
  return (
    <div className={className}>
      {rows.map(({ key, label, cents }) => (
        <div
          key={key}
          className="flex items-baseline justify-between gap-4 py-1"
        >
          <span className="text-muted-foreground">{label}</span>
          <Money cents={cents} lang={lang} />
        </div>
      ))}
    </div>
  );
}
