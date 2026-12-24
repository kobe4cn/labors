// No-show 时间线节点（#2729）：Worker / Requester / Operator 三方的任务
// 详情页共用——被判 No-show 的单时间线只到「No-show」failed 节点为止
//（#2550），申诉裁定误判成立（noShowVerdict = noShowOverturned，Dispute
// 记录的 resolvedAt）后紧跟一个 done 的「申诉成立」节点。维持裁定或未
// 裁定时调用方不传 overturnedAt，照旧只有 No-show 节点。
// 节点标签由调用方传入翻译后的文案：三方字典的 key 各不相同（worker /
// requester / operator），本函数不读字典、不读库，只做节点编排与时间
// 格式化——时间在服务端就格式化成串（app/ui/timeline.tsx 头注释）。
import type { Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import type { TimelineItem } from "./timeline";

/** 调用方传入的两个节点标签（各自字典翻译后的文案）。 */
export type NoShowTimelineLabels = {
  noShow: string;
  appealUpheld: string;
};

export function noShowTimelineItems(
  input: { noShowAt: Date; overturnedAt?: Date },
  lang: Lang,
  labels: NoShowTimelineLabels,
): TimelineItem[] {
  const items: TimelineItem[] = [
    {
      label: labels.noShow,
      state: "failed",
      time: formatDateTime(input.noShowAt, lang),
    },
  ];
  if (input.overturnedAt !== undefined) {
    items.push({
      label: labels.appealUpheld,
      state: "done",
      time: formatDateTime(input.overturnedAt, lang),
    });
  }
  return items;
}
