// Jobs 列表顶部的受限横幅（#2815 X9，#3030 抽成通用）：Reliability
// 暂停、工作权利过期、Reliability 过低三种受限共用同一结构——warning
// Alert + 标题（统一用 worker.jobs.suspension.title，不沿用 Ban 横幅的
// 「暂停」说法，GLOSSARY：Ban 不叫 Suspension）+ 正文（可选链接）。
// 是否受限的判定在 loader（暂停按 grabBlock，#3030 的两种见
// worker.jobs.tsx），组件不依赖任何页面的私有类型，只负责展示；文案
// 由调用方按界面语言拼好——停接单的正文三条按原因拆好、与 Job 详情
// 共用（grabRejected.suspended.*，都带 {until}）。横幅一律不带分数、
// 事件明细与签证到期日（#898 的隐私口径）。恢复时刻是服务端格式化好
// 的文字，走 React 文本节点转义渲染，不做 HTML。
import type { ReactNode } from "react";
import { Link } from "react-router";

import { t, type Lang } from "../i18n";
import { fillTemplate } from "../i18n/template";
import { Alert } from "../ui/alert";

export type WorkerSuspension = {
  cause: "abandonment" | "noShow" | "mixed";
  /** 服务端按界面语言格式化好的恢复时刻文字。 */
  untilText: string;
};

/** 通用受限横幅：标题 + 正文 + 可选链接（链接与正文同一段，写法同
 *  identity-notice）；id 是页面内的锚点，渲染测试与 e2e 按元素定位。 */
export function WorkerRestrictionNotice({
  id,
  title,
  body,
  link,
}: {
  id: string;
  title: string;
  body: ReactNode;
  link?: { to: string; label: string };
}) {
  return (
    <div id={id}>
      <Alert tone="warning" title={title}>
        <p>
          {body}
          {link !== undefined && (
            <>
              {" "}
              <Link
                to={link.to}
                className="text-primary underline whitespace-nowrap"
              >
                {link.label}
              </Link>
            </>
          )}
        </p>
      </Alert>
    </div>
  );
}

// 停接单横幅：suspension 为 null（没被暂停 / 暂停已到期 / 同时被 Ban）
// 时返回 null——是否受限的判定在 loader（按 grabBlock，暂停过期后
// suspendedUntil / suspensionCause 还在），显示不变（#3030 前的形状）。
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
    <WorkerRestrictionNotice
      id="suspension"
      title={t(lang, "worker.jobs.suspension.title")}
      body={fillTemplate(
        t(lang, `worker.jobDetail.grabRejected.suspended.${suspension.cause}`),
        { until: suspension.untilText },
      )}
    />
  );
}
