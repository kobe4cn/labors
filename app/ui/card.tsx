// 基础卡片（MASTER.md 第 7 节）：白底 + 1px border + 12px 圆角，不加阴影。
// 样式只用 app.css @theme 的语义类名。
export function Card({
  className = "",
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`bg-card border border-border rounded-card p-4 ${className}`}>
      {children}
    </div>
  );
}

/** 标题行：标题在左，右上角可放操作（MASTER.md Card「可带标题行和右上角操作」）。 */
export function CardHeader({
  className = "",
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`flex items-start justify-between gap-4 ${className}`}>
      {children}
    </div>
  );
}

export function CardTitle({
  className = "",
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <h2 className={`text-base font-semibold ${className}`}>{children}</h2>
  );
}
