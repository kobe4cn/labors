// Organization 管理员的「付款方式」页（#1316，#1124 拆 1/5；ADR 0007 / 0010）：
// 只读展示当前已绑定付款方式的掩码信息（类型、品牌、后 4 位），未绑定时
// 显示空状态；绑定、替换、解绑操作由后续子票补充。
// 布局 loader 与本页 loader 并行执行，且 .data 请求直达本页 loader，所以
// 角色、收款开关与管理员身份全部在本 loader 内逐层校验；返回值显式白名单
// 映射为 { type, brand?, last4 } | null，绝不下发 pm_ / cus_ 或原始对象。
import { data, useLoaderData } from "react-router";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import {
  getServerMarketplace,
  getServerOrganizations,
  paymentCollectionStatus,
} from "../core/marketplace.server";
import type { PaymentMethodSummary } from "../core/ports";
import { t, type Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { Card, CardTitle } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { Wallet } from "../ui/icons";
import { PageHeader } from "../ui/page-header";
import type { Route } from "./+types/requester.organizations.$orgId.payment-method";

function paymentMethodTypeLabel(
  lang: Lang,
  type: PaymentMethodSummary["type"],
): string {
  switch (type) {
    case "card":
      return t(lang, "organizationPaymentMethod.type.card");
    case "nz_bank_account":
      return t(lang, "organizationPaymentMethod.type.nz_bank_account");
  }
}

export async function loader({ request, params }: Route.LoaderArgs) {
  // 顺序：未登录 302 → 非 requester 403 → 收款开关关闭 503 → 命令层校验
  // orgId 形状并实时查库确认是本 Organization 管理员（否则统一 403）。
  const user = await requireRole(request, "requester");
  if (!paymentCollectionStatus().available) {
    throw data(null, { status: 503 });
  }
  const summary = await commandsFor(
    user,
    getServerMarketplace(),
    getServerOrganizations(),
  ).getOrganizationPaymentMethodSummary(params.orgId);
  const paymentMethod: PaymentMethodSummary | null =
    summary === null
      ? null
      : {
          type: summary.type,
          ...(summary.brand !== undefined ? { brand: summary.brand } : {}),
          last4: summary.last4,
        };
  const lang = await getLang(request, { user });
  return { lang, paymentMethod };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 302 / 403 / 503 时框架不走本模块的 meta，loaderData 回落默认语言 en。
  return [
    {
      title: t(
        loaderData?.lang ?? "en",
        "organizationPaymentMethod.metaTitle",
      ),
    },
  ];
}

export default function OrganizationPaymentMethodPage() {
  const { lang, paymentMethod } = useLoaderData<typeof loader>();
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "organizationPaymentMethod.title")}
        description={t(lang, "organizationPaymentMethod.description")}
      />
      <Card>
        {paymentMethod === null ? (
          <EmptyState
            icon={<Wallet size={24} />}
            title={t(lang, "organizationPaymentMethod.empty")}
          />
        ) : (
          <div className="flex flex-col gap-4">
            <CardTitle>
              {t(lang, "organizationPaymentMethod.cardTitle")}
            </CardTitle>
            <dl className="divide-y divide-border text-sm">
              <div className="flex items-center justify-between gap-4 py-2.5 first:pt-0 last:pb-0">
                <dt className="text-muted-foreground">
                  {t(lang, "organizationPaymentMethod.field.type")}
                </dt>
                <dd className="font-medium">
                  {paymentMethodTypeLabel(lang, paymentMethod.type)}
                </dd>
              </div>
              {paymentMethod.brand !== undefined &&
              paymentMethod.brand !== "" ? (
                <div className="flex items-center justify-between gap-4 py-2.5 first:pt-0 last:pb-0">
                  <dt className="text-muted-foreground">
                    {t(lang, "organizationPaymentMethod.field.brand")}
                  </dt>
                  <dd className="font-medium capitalize">
                    {paymentMethod.brand}
                  </dd>
                </div>
              ) : null}
              <div className="flex items-center justify-between gap-4 py-2.5 first:pt-0 last:pb-0">
                <dt className="text-muted-foreground">
                  {t(lang, "organizationPaymentMethod.field.last4")}
                </dt>
                <dd className="font-mono font-medium tabular-nums">
                  {paymentMethod.last4}
                </dd>
              </div>
            </dl>
          </div>
        )}
      </Card>
    </div>
  );
}
