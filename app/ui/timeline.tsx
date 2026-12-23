// Timeline（MASTER.md 第 7 节）：Assignment 进度（已抢单 → 已签到 → 已提交完工
// 凭证 → 已验收 → 已打款），done / current / upcoming 三种节点，当前步高亮并带
// aria-current="step"。时间文字由调用方传字符串——组件内不做 Date 格式化，
// SSR 与客户端时区 / 语言不同会水合不一致。
import {
  CheckCircle,
  Circle,
  CircleDot,
  XCircle,
  type IconComponent,
} from "./icons";

export type TimelineItem = {
  label: string;
  time?: string;
  state: "done" | "current" | "upcoming" | "failed";
};

// Tailwind 按字面量生成类，节点状态色不能拼接，整串写在映射里。
const STATE_META: Record<
  TimelineItem["state"],
  { Icon: IconComponent; iconClass: string; labelClass: string }
> = {
  done: {
    Icon: CheckCircle,
    iconClass: "text-success",
    labelClass: "text-foreground",
  },
  current: {
    Icon: CircleDot,
    iconClass: "text-primary",
    labelClass: "font-semibold text-foreground",
  },
  upcoming: {
    // 空心圆用 Circle 图标而不是 CSS 圆点：/dev/ui 测试断言整页 rounded-full 恰好 8 个。
    Icon: Circle,
    iconClass: "text-muted-foreground",
    labelClass: "text-muted-foreground",
  },
  failed: {
    Icon: XCircle,
    iconClass: "text-destructive",
    labelClass: "font-semibold text-destructive",
  },
};

export function Timeline({ items }: { items: TimelineItem[] }) {
  return (
    <ol className="flex flex-col">
      {items.map((item, index) => {
        const { Icon, iconClass, labelClass } = STATE_META[item.state];
        const last = index === items.length - 1;
        return (
          <li
            key={index}
            aria-current={item.state === "current" ? "step" : undefined}
            className="flex gap-3"
          >
            <span className="flex flex-col items-center">
              <Icon size={20} className={`${iconClass} shrink-0`} />
              {/* 连接下一节点的竖线 */}
              {last ? null : <span className="w-px flex-1 bg-border" />}
            </span>
            <div className={last ? "pb-1" : "pb-4"}>
              <p className={`text-sm ${labelClass}`}>{item.label}</p>
              {item.time ? (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {item.time}
                </p>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
