// Requester 的「我的 Organization」列表页（#2177，#1478 拆 1/7；ADR 0007）：
// 列出会话用户所属的每个 Organization——名称与本人角色（管理员 / Member）。
// 每一行都有「工单」链接，指向该 Organization 名下的 Job 列表页（#2182，
// 全体 Member 可见）；管理员的行再有成员页（#2179）、工人标记页（#3918）
// 与付款方式页链接——Member 的行不给这三个链接（这几页本身也只对管理员
// 放行，这里不显示是为了不给一个必然 403 的入口）。成员关系每次实时查
//（ADR 0007），只走命令层一次按用户查出
// 的读命令，查库次数不随 Organization 数量增长。布局 loader 与本页 loader
// 并行执行，.data 请求直达本页 loader，所以角色门禁在本模块里自己做。
import { Link, useLoaderData } from "react-router";

import type { Route } from "./+types/requester.organizations";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import {
  getServerMarketplace,
  getServerOrganizations,
} from "../core/marketplace.server";
import { t, type Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { Card } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { Building2 } from "../ui/icons";
import { PageHeader } from "../ui/page-header";

export async function loader({ request }: Route.LoaderArgs) {
  // 顺序：未登录 302 → 非 requester 403 → 命令层只查本人的成员关系。
  const user = await requireRole(request, "requester");
  const rows = await commandsFor(
    user,
    getServerMarketplace(),
    getServerOrganizations(),
  ).listMyOrganizations();
  // 显式白名单映射：只下发 id、名称与角色。
  const organizations = rows.map(({ orgId, name, role }) => ({
    orgId,
    name,
    role,
  }));
  const lang = await getLang(request, { user });
  return { lang, organizations };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 302 / 403 时框架不走本模块的 meta，loaderData 回落默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "organizations.metaTitle") }];
}

function roleLabel(lang: Lang, role: "admin" | "member"): string {
  switch (role) {
    case "admin":
      return t(lang, "organizations.role.admin");
    case "member":
      return t(lang, "organizations.role.member");
  }
}

export default function RequesterOrganizations() {
  const { lang, organizations } = useLoaderData<typeof loader>();
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t(lang, "organizations.title")}
        description={t(lang, "organizations.description")}
        actions={
          // 入口链接：写法同行内链接（#338），文案复用注册页标题键（同
          // operator.categories 的「新增」，不另加 i18n 键），指向注册页
          //（#2178）。
          <Link
            to="/requester/organizations/new"
            className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
          >
            {t(lang, "organizations.new.title")}
          </Link>
        }
      />
      <Card>
        {organizations.length === 0 ? (
          <EmptyState
            icon={<Building2 size={24} />}
            title={t(lang, "organizations.empty")}
          />
        ) : (
          <ul className="divide-y divide-border">
            {organizations.map((org) => (
              <li
                key={org.orgId}
                data-organization-row=""
                className="flex flex-wrap items-center justify-between gap-2 py-3 first:pt-0 last:pb-0"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-medium">{org.name}</span>
                  <span
                    data-organization-role=""
                    className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground"
                  >
                    {roleLabel(lang, org.role)}
                  </span>
                </div>
                {/* 工单链接全员可见（#2182）；成员、工人标记与付款方式链接
                    只给管理员。路径写成模板字符串，wiring-check 的页面入口
                    检查才认得出。链接区允许换行：英文下四个链接并排比
                    375px 宽手机上这一行还宽，放不下的整条换到下一行，不在
                    链接文字中间断开（#3918 加第四个链接时带上的）。 */}
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <Link
                    to={`/requester/organizations/${encodeURIComponent(org.orgId)}/jobs`}
                    className="text-sm font-medium text-primary hover:underline"
                  >
                    {t(lang, "organizations.jobsLink")}
                  </Link>
                  {org.role === "admin" ? (
                    <>
                      {/* 成员页链接（#2179）：只有管理员能打开，Member 的
                          行不给（页面本身也只对管理员放行）。 */}
                      <Link
                        to={`/requester/organizations/${encodeURIComponent(org.orgId)}/members`}
                        className="text-sm font-medium text-primary hover:underline"
                      >
                        {t(lang, "organizations.membersLink")}
                      </Link>
                      {/* 工人标记管理页链接（#3918）：同样只对管理员放行。 */}
                      <Link
                        to={`/requester/organizations/${encodeURIComponent(org.orgId)}/worker-marks`}
                        className="text-sm font-medium text-primary hover:underline"
                      >
                        {t(lang, "organizationWorkerMarks.link")}
                      </Link>
                      <Link
                        to={`/requester/organizations/${encodeURIComponent(org.orgId)}/payment-method`}
                        className="text-sm font-medium text-primary hover:underline"
                      >
                        {t(lang, "organizations.paymentMethodLink")}
                      </Link>
                    </>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
