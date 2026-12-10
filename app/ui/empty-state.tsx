// EmptyState（MASTER.md 第 7 节）：空列表的占位——图标 + 一句话 + 下一步操作。
// 图标底座不用 rounded-full（/dev/ui 测试断言整页 rounded-full 恰好 8 个，都是
// StatusBadge），用 rounded-md 的方形底座。文案由调用方传入，组件不 import 字典。
// 标题标签默认 <p>；错误页传 titleAs="h1"（#221 可访问性），类名不变。
export function EmptyState({
  icon,
  title,
  description,
  action,
  titleAs = "p",
}: {
  icon?: React.ReactNode;
  title: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
  titleAs?: "h1" | "p";
}) {
  const TitleTag = titleAs;
  return (
    <div className="flex flex-col items-center justify-center gap-1 py-8 text-center">
      {icon ? (
        <div className="mb-2 flex size-12 items-center justify-center rounded-md bg-muted text-muted-foreground">
          {icon}
        </div>
      ) : null}
      <TitleTag className="font-semibold">{title}</TitleTag>
      {description ? (
        <p className="text-sm text-muted-foreground">{description}</p>
      ) : null}
      {action ? <div className="mt-3">{action}</div> : null}
    </div>
  );
}
