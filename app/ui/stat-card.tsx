// StatCard（统计卡，MASTER.md 第 7 节 Card 的数值展示变体）：小标题 +
// 大数值，数值是 slot——金额传 <Money/>、时间或个数传字符串 / 数字。
// tabular-nums 让多张卡的金额对齐。文案由调用方传入，组件不 import 字典。
import { Card } from "./card";

export function StatCard({
  label,
  value,
}: {
  label: React.ReactNode;
  value: React.ReactNode;
}) {
  return (
    <Card>
      <p className="text-sm text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
    </Card>
  );
}
