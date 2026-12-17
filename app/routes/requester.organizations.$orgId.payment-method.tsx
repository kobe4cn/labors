// Organization 管理员的「付款方式」页（#1316 / #1319，#1124 拆 1/5 + 4/5；ADR
// 0007 / 0010）：展示当前已绑定付款方式的掩码信息（类型、品牌、后 4 位），
// 未绑定时显示空状态；管理员在页面上绑定或替换公司卡 / NZ BECS Direct
// Debit——Stripe Payment Element 收付款要素，走 SetupIntent，不扣款。
// 布局 loader 与本页 loader 并行执行，且 .data 请求直达本页 loader / action，
// 所以角色、同源、收款开关与管理员身份全部在本模块内逐层校验；loader 返回值
// 显式白名单映射为 { type, brand?, last4 } | null，action 只返回 clientSecret、
// { ok: true }（confirm）或 { removeSuccess: true }（remove）——pm_ / cus_ id
// 与原始对象绝不下发。平台只保存 Stripe 的 Customer id 与 PaymentMethod id，
// 卡号和银行账号只在 Stripe。
// clientSecret 只经 action intent=start 下发给本人页面（private, no-store），
// 页面只把它放在客户端 state 里：不进 loader、不进 URL、不打日志。
import { useEffect, useState } from "react";
import {
  data,
  useFetcher,
  useLoaderData,
} from "react-router";

import type { Route } from "./+types/requester.organizations.$orgId.payment-method";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import {
  getServerMarketplace,
  getServerOrganizations,
  paymentCollectionStatus,
  readStripePublishableKey,
} from "../core/marketplace.server";
import type { PaymentMethodSummary } from "../core/ports";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t, type Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { Wallet } from "../ui/icons";
import { PageHeader } from "../ui/page-header";
import { StripeSetupForm } from "../ui/stripe-setup-form";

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
  // 没配 STRIPE_PUBLISHABLE_KEY 时为 undefined：页面不渲染 Payment Element。
  const publishableKey = readStripePublishableKey();
  return { lang, paymentMethod, publishableKey };
}

/** action 返回体上的禁止缓存头：clientSecret 是付款要素，不进任何缓存。 */
const PRIVATE_NO_STORE = { "Cache-Control": "private, no-store" };

/**
 * 已经带着 HTTP 状态的错误：本 action 或命令层抛出的 Response（302 / 403）
 * 与 data() 生成的 DataWithResponseInit（400 / 403）。状态已定好，原样抛出。
 */
function isErrorResponse(error: unknown): boolean {
  return (
    error instanceof Response ||
    (typeof error === "object" &&
      error !== null &&
      "type" in error &&
      (error as { type?: unknown }).type === "DataWithResponseInit")
  );
}

/** 命令层 data() 抛出的 HTTP 状态；Response 或普通错误不是这个形状，undefined。 */
function thrownDataStatus(error: unknown): number | undefined {
  if (isErrorResponse(error) && !(error instanceof Response)) {
    return (error as { init?: ResponseInit }).init?.status;
  }
  return undefined;
}

export async function action({ request, params }: Route.ActionArgs) {
  // 顺序：同源校验 → 角色门禁 → 读表单。前两步的 302 / 403 直接抛出，
  // 都不在下面的 try 里：它们不是故障，不记日志。
  const crossSite = rejectCrossSitePost(request);
  if (crossSite !== undefined) {
    throw crossSite;
  }
  const user = await requireRole(request, "requester");
  const form = await readFormData(request);
  const intent = form.get("intent");
  try {
    if (intent === "start") {
      // 先看收款开关再调命令层（与发布页一致）：关闭时不建 Customer /
      // SetupIntent。返回体而不是抛出，页面才能留在原地提示「收款未开启」。
      if (!paymentCollectionStatus().available) {
        return data({ paymentsUnavailable: true }, { status: 503 });
      }
      const { clientSecret } = await commandsFor(
        user,
        getServerMarketplace(),
        getServerOrganizations(),
      ).startOrganizationPaymentMethodSetup(params.orgId);
      return data({ clientSecret }, { headers: PRIVATE_NO_STORE });
    }
    if (intent === "confirm") {
      const setupIntentId = form.get("setupIntentId");
      if (typeof setupIntentId !== "string") {
        throw data(null, { status: 400 });
      }
      // 绑不绑以服务端查到的 SetupIntent 为准（没成功、不属于本 Organization
      // 是 400）。只回 ok：掩码由之后的 revalidate 从 loader 刷新，这里不带
      // 任何 id，也不回显 setupIntentId。
      await commandsFor(
        user,
        getServerMarketplace(),
        getServerOrganizations(),
      ).confirmOrganizationPaymentMethodSetup(params.orgId, setupIntentId);
      return data({ ok: true });
    }
    if (intent === "remove") {
      // 解绑只清库加 detach（#1389 起撞上并发替换是 409），不走
      // SetupIntent，也不看收款开关——开关只拦新绑定，不影响解绑既有
      // 绑定。只回标记：掩码由之后的 revalidate 从 loader 刷新，这里不
      // 带任何 id。
      await commandsFor(
        user,
        getServerMarketplace(),
        getServerOrganizations(),
      ).removeOrganizationPaymentMethod(params.orgId);
      return data({ removeSuccess: true });
    }
    throw data(null, { status: 400 });
  } catch (error) {
    // 解绑撞上并发替换（#1389）：命令层抛 data(null, { status: 409 })。
    // 这不是故障——按 409 返回标记，页面提示刷新后重试；原样再抛会掉进
    // 错误页。返回体只有标记，不带 id 或命令层 / 网关的 message。
    if (intent === "remove" && thrownDataStatus(error) === 409) {
      return data({ paymentMethodChanged: true }, { status: 409 });
    }
    if (isErrorResponse(error)) {
      throw error;
    }
    // 只记错误名：Stripe 适配器的报错文案带 cus_ / pm_ / seti_ id，不能进
    // 日志；formatErrorForLog 的输出带 message，这里也不能用。记完抛一个
    // 干净的 500——原样 rethrow 的话 entry.server 的 handleError 会把带 id
    // 的 message 打出来。
    console.error(
      "organization payment method action failed",
      error instanceof Error ? error.name : typeof error,
    );
    throw data(null, { status: 500 });
  }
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

type Notice =
  | "bindSuccess"
  | "removeSuccess"
  | "paymentMethodChanged"
  | "paymentsUnavailable"
  | "gatewayNotConfigured";

// 导出给渲染测试：fetcher 驱动的提示在 SSR 静态标记里不出现（先例：
// operator.payouts.tsx 的 PayoutTotals）。
export function NoticeAlert({ notice, lang }: { notice: Notice; lang: Lang }) {
  switch (notice) {
    case "bindSuccess":
      return (
        <Alert tone="success">
          {t(lang, "organizationPaymentMethod.bindSuccess")}
        </Alert>
      );
    case "removeSuccess":
      return (
        <Alert tone="success">
          {t(lang, "organizationPaymentMethod.removeSuccess")}
        </Alert>
      );
    case "paymentMethodChanged":
      return (
        <Alert tone="warning">
          {t(lang, "organizationPaymentMethod.paymentMethodChanged")}
        </Alert>
      );
    case "paymentsUnavailable":
      return (
        <Alert tone="destructive">
          {t(lang, "organizationPaymentMethod.paymentsUnavailable")}
        </Alert>
      );
    case "gatewayNotConfigured":
      return (
        <Alert tone="warning">
          {t(lang, "organizationPaymentMethod.gatewayNotConfigured")}
        </Alert>
      );
  }
}

export default function OrganizationPaymentMethodPage() {
  const { lang, paymentMethod, publishableKey } =
    useLoaderData<typeof loader>();
  // 三个 fetcher 都提交到本页的 action：绑定和替换走同一流程（未绑定与
  // 已绑定时按钮不同，提交的 intent 相同）；解绑单独一个，409 的标记要
  // 从它的返回值里读。
  const startFetcher = useFetcher<typeof action>();
  const confirmFetcher = useFetcher<typeof action>();
  const removeFetcher = useFetcher<typeof action>();
  // clientSecret 只放在客户端 state 里：不进 loader、不进 URL。
  const [setupSecret, setSetupSecret] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<Notice | undefined>(undefined);

  // fetcher.submit 不返回 promise，结果到了在这里接：收款未开启（503）留在
  // 页面上提示，拿到 clientSecret 才渲染 Payment Element。依赖的是返回值
  // 本身，所以取消之后再点一次拿到新的返回值会重新走这里。
  useEffect(() => {
    const result = startFetcher.data;
    if (result === undefined) {
      return;
    }
    if ("paymentsUnavailable" in result) {
      setNotice("paymentsUnavailable");
    } else if (
      "clientSecret" in result &&
      typeof result.clientSecret === "string"
    ) {
      setNotice(undefined);
      setSetupSecret(result.clientSecret);
    }
  }, [startFetcher.data]);

  // confirm 成功：关掉表单并提示。掩码不在这里改——fetcher 的 action 完成后
  // 框架自动重新跑 loader（revalidate），页面按新的 loader 返回值显示。
  // confirm 被拒（400 / 403 / 500）是抛出的错误响应，由错误页接住，不在
  // 这里把错误文案显示出来（网关的报错可能带 id）。
  useEffect(() => {
    const result = confirmFetcher.data;
    if (result !== undefined && "ok" in result && result.ok === true) {
      setSetupSecret(undefined);
      setNotice("bindSuccess");
    }
  }, [confirmFetcher.data]);

  // remove 成功或撞上并发替换：提示按 removeFetcher.data 在 effect 里写进
  // state，不被随后的 revalidate 清掉——409 后页面刷成并发方的卡，提示
  // 仍然留在页面上。被拒（403 / 500）由错误页接住，不在这里显示文案。
  useEffect(() => {
    const result = removeFetcher.data;
    if (result === undefined) {
      return;
    }
    if ("paymentMethodChanged" in result) {
      setNotice("paymentMethodChanged");
    } else if ("removeSuccess" in result) {
      setNotice("removeSuccess");
    }
  }, [removeFetcher.data]);

  function handleStartClick() {
    // 先查公钥再调网关：没配 STRIPE_PUBLISHABLE_KEY 时渲染不了 Payment
    // Element，也就不白建一个 SetupIntent（同付款页的顺序）。
    setSetupSecret(undefined);
    if (publishableKey === undefined) {
      setNotice("gatewayNotConfigured");
      return;
    }
    setNotice(undefined);
    startFetcher.submit({ intent: "start" }, { method: "post", action: "." });
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "organizationPaymentMethod.title")}
        description={t(lang, "organizationPaymentMethod.description")}
      />
      <Card>
        <div className="flex flex-col gap-4">
          {notice !== undefined ? (
            <NoticeAlert notice={notice} lang={lang} />
          ) : null}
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
              <removeFetcher.Form method="post" action=".">
                <input type="hidden" name="intent" value="remove" />
                <Button
                  type="submit"
                  variant="destructive"
                  disabled={removeFetcher.state !== "idle"}
                >
                  {removeFetcher.state !== "idle"
                    ? t(lang, "organizationPaymentMethod.action.removing")
                    : t(lang, "organizationPaymentMethod.action.remove")}
                </Button>
              </removeFetcher.Form>
            </div>
          )}
          {setupSecret !== undefined && publishableKey !== undefined ? (
            <StripeSetupForm
              publishableKey={publishableKey}
              clientSecret={setupSecret}
              lang={lang}
              confirming={confirmFetcher.state !== "idle"}
              onConfirmed={(setupIntentId) =>
                confirmFetcher.submit(
                  { intent: "confirm", setupIntentId },
                  { method: "post", action: "." },
                )
              }
              onCancel={() => setSetupSecret(undefined)}
            />
          ) : (
            <div>
              <Button
                type="button"
                disabled={startFetcher.state !== "idle"}
                onClick={handleStartClick}
              >
                {startFetcher.state !== "idle"
                  ? t(lang, "organizationPaymentMethod.action.starting")
                  : t(
                      lang,
                      paymentMethod === null
                        ? "organizationPaymentMethod.action.bind"
                        : "organizationPaymentMethod.action.replace",
                    )}
              </Button>
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
