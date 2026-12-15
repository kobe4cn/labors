// 中性底色的文字标签（MASTER.md 第 8 节）：Claim、返修单、Variation 的状态
// 不在 StatusBadge 的 BadgeStatus（Job / Assignment 状态的并集）里，设计稿
// 也没有给它们定颜色和图标，所以只标文字、不冒充状态徽章。文案由调用方
// 传入，组件不 import 字典。
export function TextLabel({ label }: { label: string }) {
  return (
    <span className="shrink-0 rounded-control bg-muted px-2 py-0.5 text-xs">
      {label}
    </span>
  );
}
