// Money（MASTER.md 第 7 节）：金额展示统一出口，走 formatNzd（内部整数 cents →
// NZD 货币串），tabular-nums 等宽数字保证多行金额对齐。组件不 import 字典。
import type { Cents } from "../core/money";
import type { Lang } from "../i18n";
import { formatNzd } from "../i18n/money";

export function Money({ cents, lang }: { cents: Cents; lang: Lang }) {
  return <span className="tabular-nums">{formatNzd(cents, lang)}</span>;
}
