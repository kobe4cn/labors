// PageHeader（MASTER.md 第 7 节）：页面顶部标题区——标题 + 说明 + 右侧主操作。
// 样式只用 app/app.css 的语义类名；组件不 import 字典，文案由调用方传入。
export function PageHeader({
  title,
  description,
  actions,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold">{title}</h1>
        {description ? (
          <p className="mt-1 text-sm text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {actions ? (
        /* 不加 shrink-0（#2685）：actions 比一行放得下更宽时（详情页入口
           换成「查看聊天记录」后两个按钮超出了 393 宽），shrink-0 会让整行
           保持 max-content、顶出屏幕右缘；可收缩时收缩到可用宽度，内部
           flex-wrap 的调用方（如 Worker / Requester 详情页的操作行）就能
           正常换行，按钮文字不会被压缩。 */
        <div className="flex items-center gap-2">{actions}</div>
      ) : null}
    </div>
  );
}
