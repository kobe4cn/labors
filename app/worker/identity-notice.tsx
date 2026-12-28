// 「未核验」横幅（#2520）：身份核验没通过的 Worker 在抢单列表顶部看到，
// 写明原因并链接到核验页。写法同 ban-notice.tsx：状态判定在 loader
// （loadIdentityStatus），组件只负责展示，props 只要状态字符串——不带
// 记录、照片 ref、驳回理由（理由只在核验页看）。verified（含「已通过、
// 重新提交待审核」，loader 已把它归为 verified）返回 null。
import { Link } from "react-router";

import type { IdentityStatusSummary } from "../core/identity-verification";
import { t, type Lang } from "../i18n";
import { Alert } from "../ui/alert";

export type WorkerIdentityStatus = IdentityStatusSummary["status"];

/** 横幅与详情共用的文案键（#3307）：同一受限原因在 Jobs 列表横幅与
 * Job 详情页提示里是同一句话，两边都从这里取键，不再各写一套。 */
export function identityBannerKey(
  status: Exclude<WorkerIdentityStatus, "verified">,
): "identity.banner.none" | "identity.banner.pending" | "identity.banner.rejected" | "identity.banner.expired" {
  switch (status) {
    case "none":
      return "identity.banner.none";
    case "pending":
      return "identity.banner.pending";
    case "rejected":
      return "identity.banner.rejected";
    case "expired":
      return "identity.banner.expired";
  }
}

// 待审核时没有要 Worker 做的事，链接只是去看进度（#2681）；其余状态仍是「去核验」。
const LINK_KEY: Record<
  Exclude<WorkerIdentityStatus, "verified">,
  "identity.banner.link" | "identity.banner.linkPending"
> = {
  none: "identity.banner.link",
  pending: "identity.banner.linkPending",
  rejected: "identity.banner.link",
  expired: "identity.banner.link",
};

export function WorkerIdentityNotice({
  lang,
  status,
}: {
  lang: Lang;
  status: WorkerIdentityStatus;
}) {
  if (status === "verified") {
    return null;
  }
  return (
    <div id="identity">
      <Alert tone="warning">
        <p>
          {t(lang, identityBannerKey(status))}{" "}
          <Link
            to="/worker/identity"
            className="text-primary underline whitespace-nowrap"
          >
            {t(lang, LINK_KEY[status])}
          </Link>
        </p>
      </Alert>
    </div>
  );
}
