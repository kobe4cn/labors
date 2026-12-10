// 发布工单页主路径（issue 168，design-system/labors/pages/requester.md 第 2 节）：
// 单页表单（工单内容 → 时间与地点 → 价格）+ 右侧价格汇总卡（随输入实时
// 更新，按所选 Category 的费率算 Service Fee（#305），ADR 0004：Job 价格
// 与 Service Fee 分开展示不合成总价）+ 付款区块（fake 支付网关，标明测试
// 支付；真实网关接入前生产环境隐藏支付入口，显示「在线支付尚未开放」）。
// 地址输入不在本票（等 issue 163 合并后另开票）。Core 拒绝已映射到对应
// 字段（#225 时间窗口、#305 Category 不可用）；完整不可信输入校验归
// issue 144 拆出的后一张子票。
import { useState } from "react";
import {
  Form,
  data,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { Route } from "./+types/requester.jobs.new";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { serviceFeeFor } from "../core/category";
import {
  isPublishJobRejectedError,
  type PublishJobRejectedCode,
} from "../core/marketplace";
import {
  getServerMarketplace,
  isPaymentGatewayAvailable,
} from "../core/marketplace.server";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { categoryDisplayName, t } from "../i18n";
import { localDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import {
  parsePrice,
  parsePublishForm,
  readPublishFormValues,
  type PublishErrorCode,
  type PublishField,
} from "../requester/publish-form";
import { rejectCrossSitePost } from "../http.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { Field, Input, Select, Textarea } from "../ui/field";
import { MoneyInput } from "../ui/money-input";
import { PageHeader } from "../ui/page-header";
import { PriceBreakdown } from "../ui/price-breakdown";

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  await requireRole(request, "requester");
  const lang = await getLang(request);
  // 下拉只列启用的 Category（#305）：listCategories 已按 sortOrder（同序
  // 按 id）升序返回；名称按界面语言从字典取。格式与可用性由服务端 Core
  // 把关，下拉只是界面。
  const categories = (await getServerRepository().listCategories())
    .filter((category) => category.active)
    .map((category) => ({
      id: category.id,
      name: categoryDisplayName(lang, category),
      serviceFeeRate: category.serviceFeeRate,
    }));
  return {
    lang,
    paymentsAvailable: isPaymentGatewayAvailable(),
    defaults: { date: nzTomorrow(new Date()), start: "09:00", end: "11:00" },
    categories,
  };
}

export async function action({ request }: Route.ActionArgs) {
  // 跨站 POST 不能发支付：先挡来源再动库（同 app/routes/login.tsx）。
  // 403 要 throw 交给 root ErrorBoundary：return 裸 Response 会变成
  // actionData，组件里 in 收窄对非对象抛 TypeError，页面就成 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "requester");
  // 真实网关接入前生产环境没有支付入口：明确的 503，不碰库也不扣款
  //（否则 getServerMarketplace 会因 fake 网关抛错变无提示的 500）。
  if (!isPaymentGatewayAvailable()) {
    return data({ paymentsUnavailable: true }, { status: 503 });
  }
  const form = await readFormData(request);
  const parsed = parsePublishForm(form);
  if (!parsed.ok) {
    return data({ errors: parsed.errors, values: parsed.values }, { status: 400 });
  }
  const lang = await getLang(request);
  try {
    const job = await commandsFor(user, getServerMarketplace()).publishJob({
      title: parsed.input.title,
      description: { text: parsed.input.description, lang },
      price: parsed.input.price,
      categoryId: parsed.input.categoryId,
      timeWindow: parsed.input.timeWindow,
    });
    return redirect(`/requester/jobs/${job.id}`);
  } catch (error) {
    // Core 因时间窗口不合规（#225）或 Category 不可用（#305：不存在 /
    // 已停用 / 格式非法）拒绝发布：错误落到对应字段、输入原样保留。
    // 规则只在 Core 一处（都在扣款前），这里只做映射；其他错误照常抛。
    // 判定用 isPublishJobRejectedError（见该函数注释：测试的模块重置会让
    // instanceof 失效，按 name 兜底）。
    if (!isPublishJobRejectedError(error)) {
      throw error;
    }
    const errors: Partial<Record<PublishField, PublishJobRejectedCode>> = {
      [error.field]: error.code,
    };
    // 回填值与 parsePublishForm 共用同一份取值逻辑（PR #262 评审后续项）。
    return data(
      { errors, values: readPublishFormValues(form) },
      { status: 400 },
    );
  }
}

export function meta({ loaderData }: Route.MetaArgs) {
  // loaderData 可能是 undefined（重定向 / 403 时框架不走本模块的 meta），回退 en。
  return [{ title: t(loaderData?.lang ?? "en", "requester.postJob.metaTitle") }];
}

/** 新西兰本地的「明天」（YYYY-MM-DD）：日历上加一天，与时区偏移无关。 */
function nzTomorrow(now: Date): string {
  const [year, month, day] = localDayKey(now).split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

export default function RequesterNewJobPage() {
  const { lang, defaults, paymentsAvailable, categories } =
    useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";

  // actionData 是 400（errors + values）与 503（paymentsUnavailable）的并集，
  // 先确认是对象再 in 收窄到 400 那一支：历史上 action 返回过裸 Response /
  // 非对象值，in 对它们抛 TypeError 会把页面变成 500（#226）。
  const isObjectActionData =
    typeof actionData === "object" && actionData !== null;
  const values = isObjectActionData && "values" in actionData ? actionData.values : undefined;
  const fieldValue = (field: PublishField, fallback = ""): string =>
    values?.[field] ?? fallback;
  const errorText = (
    field: PublishField,
  ): string | undefined => {
    // 400 的两个来源：表单解析失败的 PublishErrorCode、Core 拒绝发布的
    // PublishJobRejectedCode（#225），都走同一组 requester.postJob.error.* 文案；
    // categoryId 的 required / categoryRequired（#316 Core 必填兜底）用
    // category 字段自己的文案（#305）。
    const code: PublishErrorCode | PublishJobRejectedCode | undefined =
      isObjectActionData && "errors" in actionData
        ? actionData.errors[field]
        : undefined;
    if (code === undefined) {
      return undefined;
    }
    // Core 必填兜底（#316）：categoryRequired 与表单层的 required 一样，
    // 用 category 字段自己的文案。先单独判掉，剩余 code 才都是
    // requester.postJob.error.* 的合法 key。
    if (code === "categoryRequired") {
      return t(lang, "category.error.required");
    }
    if (field === "categoryId" && code === "required") {
      return t(lang, "category.error.required");
    }
    return t(lang, `requester.postJob.error.${code}`);
  };

  // 汇总卡只是预览：客户端按所选 Category 的费率实时算（不从表单收 fee，
  // #305），服务端发布时按同一快照费率计费。Category 选中值也存 state：
  // 400 回填后保持用户选的那项。
  const [price, setPrice] = useState(fieldValue("price"));
  const [categoryId, setCategoryId] = useState(fieldValue("categoryId"));
  // 客户端价格边界提示（#228）：与服务端共用 parsePrice（同一判定、同一
  // 上限常量），提交前后提示的错误码一致；输入 trim 后为空时不判定、
  // 不提示。得到错误码时金额按解析失败处理：汇总卡不照常显示超限金额。
  const parsedPrice =
    price.trim() === "" ? undefined : parsePrice(price);
  const clientPriceError =
    parsedPrice !== undefined && "error" in parsedPrice
      ? parsedPrice.error
      : undefined;
  const priceCents =
    parsedPrice !== undefined && "cents" in parsedPrice
      ? parsedPrice.cents
      : null;
  const jobPriceCents = priceCents ?? 0;
  // 所选 Category 的费率算 Service Fee（#305）：没选（或 400 回填的是
  // 下拉外的值）时 fee 为 0；价格无效（null）时不算——serviceFeeFor 对
  // 非法金额会抛错。
  const selected = categories.find((category) => category.id === categoryId);
  const serviceFeeCents =
    priceCents !== null && selected !== undefined
      ? serviceFeeFor(priceCents, selected.serviceFeeRate)
      : 0;
  // 显示优先级：客户端错误码优先；客户端没有错误时，只在输入和 400 回填
  // 值相同（还没改过）时才显示服务端的价格错误——改对价格后旧错误不再
  // 挂着。Field.error 只放一条字符串。
  let priceErrorText: string | undefined;
  if (clientPriceError !== undefined) {
    priceErrorText = t(lang, `requester.postJob.error.${clientPriceError}`);
  } else if (price === fieldValue("price")) {
    priceErrorText = errorText("price");
  }

  const priceLabels = {
    jobPrice: t(lang, "common.term.jobPrice"),
    serviceFee: t(lang, "common.term.serviceFee"),
    total: t(lang, "common.price.total"),
  };

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "requester.postJob.title")}
        description={t(lang, "requester.postJob.description")}
      />
      {/* PC 两栏：左侧表单（≤640px），右侧汇总卡 + 付款区块；手机单栏，
          汇总卡与提交按钮自然落在表单底部（pages/requester.md 第 2 节）。 */}
      <Form
        method="post"
        className="grid items-start gap-6 lg:grid-cols-[minmax(0,640px)_20rem] lg:gap-8"
      >
        <div className="flex flex-col gap-6">
          <Card>
            <CardTitle>{t(lang, "requester.postJob.section.content")}</CardTitle>
            <div className="mt-4 flex flex-col gap-4">
              {/* Category（#305）：只列启用的项，格式与可用性由服务端 Core
                  把关；没选（空值）时提交在表单层按 required 拒绝。 */}
              <Field
                label={t(lang, "category.field.label")}
                error={errorText("categoryId")}
              >
                {(control) => (
                  <Select
                    {...control}
                    name="categoryId"
                    value={categoryId}
                    onChange={(event) => setCategoryId(event.target.value)}
                  >
                    <option value="">
                      {t(lang, "category.field.placeholder")}
                    </option>
                    {categories.map((category) => (
                      <option key={category.id} value={category.id}>
                        {category.name}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <Field
                label={t(lang, "requester.postJob.field.title")}
                error={errorText("title")}
              >
                {(control) => (
                  <Input
                    {...control}
                    name="title"
                    defaultValue={fieldValue("title")}
                  />
                )}
              </Field>
              <Field
                label={t(lang, "requester.postJob.field.description")}
                error={errorText("description")}
              >
                {(control) => (
                  <Textarea
                    {...control}
                    name="description"
                    defaultValue={fieldValue("description")}
                  />
                )}
              </Field>
            </div>
          </Card>
          <Card>
            <CardTitle>
              {t(lang, "requester.postJob.section.schedule")}
            </CardTitle>
            <div className="mt-4 grid gap-4 sm:grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))]">
              <Field
                label={t(lang, "requester.postJob.field.date")}
                help={t(lang, "requester.postJob.field.date.help")}
                error={errorText("date")}
              >
                {(control) => (
                  <Input
                    {...control}
                    type="date"
                    name="date"
                    defaultValue={fieldValue("date", defaults.date)}
                  />
                )}
              </Field>
              <Field
                label={t(lang, "requester.postJob.field.start")}
                error={errorText("start")}
              >
                {(control) => (
                  <Input
                    {...control}
                    type="time"
                    name="start"
                    defaultValue={fieldValue("start", defaults.start)}
                  />
                )}
              </Field>
              <Field
                label={t(lang, "requester.postJob.field.end")}
                error={errorText("end")}
              >
                {(control) => (
                  <Input
                    {...control}
                    type="time"
                    name="end"
                    defaultValue={fieldValue("end", defaults.end)}
                  />
                )}
              </Field>
            </div>
          </Card>
          <Card>
            <CardTitle>{t(lang, "requester.postJob.section.price")}</CardTitle>
            <div className="mt-4">
              <Field
                label={t(lang, "requester.postJob.field.price")}
                help={t(lang, "requester.postJob.field.price.help")}
                error={priceErrorText}
              >
                {(control) => (
                  <MoneyInput
                    {...control}
                    name="price"
                    value={price}
                    onChange={(event) => setPrice(event.target.value)}
                  />
                )}
              </Field>
            </div>
          </Card>
        </div>
        <div className="flex flex-col gap-4 lg:sticky lg:top-6">
          <Card>
            <PriceBreakdown
              audience="requester"
              jobPriceCents={jobPriceCents}
              serviceFeeCents={serviceFeeCents}
              labels={priceLabels}
              lang={lang}
            />
          </Card>
          {paymentsAvailable ? (
            <>
              <Alert
                tone="warning"
                title={t(lang, "requester.postJob.testPayment.title")}
              >
                {t(lang, "requester.postJob.testPayment.body")}
              </Alert>
              <Button
                type="submit"
                loading={submitting}
                loadingLabel={t(lang, "common.ui.loading")}
              >
                {t(lang, "requester.postJob.submit")}
              </Button>
            </>
          ) : (
            // 真实网关接入前生产环境没有支付入口（打回 3）：不渲染测试支付
            // 提示与付款按钮，说明在线支付尚未开放。
            <Alert
              tone="info"
              title={t(lang, "requester.postJob.paymentsUnavailable.title")}
            >
              {t(lang, "requester.postJob.paymentsUnavailable.body")}
            </Alert>
          )}
        </div>
      </Form>
    </div>
  );
}
