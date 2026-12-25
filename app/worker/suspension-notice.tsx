// 「暂停接单受限」横幅（#2815 X9）：被 Reliability 暂停的 Worker 在
// Jobs 列表顶部看到。正文三条按原因拆好的文案与 Job 详情共用
//（grabRejected.suspended.*，都带 {until}），这里只补一条标题——标题
// 不沿用 Ban 横幅的「暂停」说法（GLOSSARY：Ban 不叫 Suspension）。
// 组件不依赖任何页面的私有类型：loader 只下发原因码与按界面语言格式
// 化好的恢复时刻（Pacific/Auckland），不带分数、事件明细（#898 的
// 隐私口径）。suspension 为 null（没被暂停 / 暂停已到期 / 同时被
// Ban）时返回 null——是否受限的判定在 loader（按 grabBlock，暂停
// 过期后 suspendedUntil / suspensionCause 还在），组件只负责展示。
// 恢复时刻是服务端格式化好的文字，走 React 文本节点转义渲染，不做
// HTML。
import { t, type Lang } from "../i18n";
import { fillTemplate } from "../i18n/template";
import { Alert } from "../ui/alert";

export type WorkerSuspension = {
  cause: "abandonment" | "noShow" | "mixed";
  /** 服务端按界面语言格式化好的恢复时刻文字。 */
  untilText: string;
};

export function WorkerSuspensionNotice({
  lang,
  suspension,
}: {
  lang: Lang;
  suspension: WorkerSuspension | null;
}) {
  if (suspension === null) {
    return null;
  }
  return (
    <div id="suspension">
      <Alert tone="warning" title={t(lang, "worker.jobs.suspension.title")}>
        <p>
          {fillTemplate(
            t(
              lang,
              `worker.jobDetail.grabRejected.suspended.${suspension.cause}`,
            ),
            { until: suspension.untilText },
          )}
        </p>
      </Alert>
    </div>
  );
}
