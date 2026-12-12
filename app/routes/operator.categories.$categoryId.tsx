// Category 编辑页（#180，运营后台 2/3）：Operator（普通运营和财务都放行）
// 修改 Call-out Fee、最少照片、Price Guide、质保期、Service Fee 费率与
// 证据类型。修改只影响之后发布的 Job——已发布 Job 的快照在发布时写入，
// 这里只 saveCategory，不回写旧 Job（快照端到端由 #265 验收）。
// #337 起同页停用 / 重新启用：停用后不能再选来发布新 Job（Core 拒绝、
// 发布页下拉过滤），已有 Job 不受影响。
// 不可信输入由 parseCategoryForm 在应用层逐类拦截（400 落字段），非法
// evidenceType 不会落到 categories 表 CHECK 约束的 23514 变 5xx。
import { data, Form, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import type { Route } from "./+types/operator.categories.$categoryId";

import { requireOperator } from "../auth/session.server";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { categoryDisplayName, t } from "../i18n";
import type { Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import {
  parseCategoryForm,
  type CategoryErrorCode,
  type CategoryField,
} from "../operator/category-form";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { Field, Input, Select } from "../ui/field";
import { MoneyInput } from "../ui/money-input";
import { PageHeader } from "../ui/page-header";

/** cents → 表单输入串（两位小数，8000 → "80.00"）。 */
function centsToInput(cents: number): string {
  return (cents / 100).toFixed(2);
}

/**
 * bps → 百分比输入串（500 → "5"、525 → "5.25"）：parseNzdToCents 能把
 * 它原样解析回 bps（"5.25" → 525），回显与提交用同一套换算。
 */
function bpsToInput(bps: number): string {
  return String(bps / 100);
}

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  await requireOperator(request);
  const lang = await getLang(request);
  const category = await getServerRepository().getCategory(params.categoryId);
  if (category === undefined) {
    throw data(null, { status: 404 });
  }
  return {
    lang,
    id: category.id,
    // 标题的显示名称走集中回退（#362 / ADR 0008），meta 仍只用固定文案键。
    name: categoryDisplayName(lang, category),
    active: category.active,
    values: {
      callOutFee: centsToInput(category.callOutFee),
      minPhotos: String(category.minPhotos),
      priceGuideMin:
        category.priceGuide === undefined
          ? ""
          : centsToInput(category.priceGuide.min),
      priceGuideMax:
        category.priceGuide === undefined
          ? ""
          : centsToInput(category.priceGuide.max),
      warrantyDays: String(category.warrantyDays),
      feePercent: bpsToInput(category.serviceFeeRate.bps),
      feeFixed: centsToInput(category.serviceFeeRate.fixed),
      evidenceType: category.evidenceType,
    } satisfies Record<CategoryField, string>,
  };
}

export async function action({ request, params }: Route.ActionArgs) {
  // 先挡来源再动库（同 app/routes/requester.jobs.new.tsx）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    return forbidden;
  }
  // 不传 permission：普通运营和财务都能维护 Category 参数（ADR 0006）。
  await requireOperator(request);
  const repo = getServerRepository();
  const existing = await repo.getCategory(params.categoryId);
  if (existing === undefined) {
    throw data(null, { status: 404 });
  }
  const form = await readFormData(request);
  // 停用 / 启用（#337）：表单带 intent 键就走本分支。用 has 判断、值严格
  // 相等——空串、大小写变体、File 等一律 400 落回编辑分支之外，不能把
  // 这类表单当参数编辑保存（否则合法编辑字段 + 伪造 intent 会被静默改成
  // 改参数）。停用只改 active：已有 Job 的快照在发布时写入，不回写。
  // 用 getAll：重复键（intent=deactivate&intent=delete）时 get 只取第一个
  // 值，会被当成合法停用写库；必须恰好一个值。
  if (form.has("intent")) {
    const intents = form.getAll("intent");
    const intent = intents.length === 1 ? intents[0] : undefined;
    if (intent !== "deactivate" && intent !== "activate") {
      return data(null, { status: 400 });
    }
    await repo.saveCategory({
      ...existing,
      active: intent === "activate",
    });
    return redirect("/operator/categories");
  }
  const parsed = parseCategoryForm(form);
  if (!parsed.ok) {
    return data({ errors: parsed.errors, values: parsed.values }, { status: 400 });
  }
  // 不用 { ...existing, ...parsed.params }：Price Guide 清空时 params 不带
  // priceGuide 键，展开会把旧区间留下。id / sortOrder / active 不从表单读。
  // names 不在表单里：带上已有的值，否则保存会把库里的名称写成空（#362）。
  // requiredCredential 同理（#716 只做存储，表单字段在后面的票）。
  await repo.saveCategory({
    ...parsed.params,
    id: existing.id,
    sortOrder: existing.sortOrder,
    active: existing.active,
    ...(existing.names === undefined ? {} : { names: existing.names }),
    ...(existing.requiredCredential === undefined
      ? {}
      : { requiredCredential: existing.requiredCredential }),
  });
  return redirect("/operator/categories");
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 / 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "operator.categoryEdit.metaTitle") },
  ];
}

function errorText(lang: Lang, code: CategoryErrorCode): string {
  return t(lang, `operator.categoryEdit.error.${code}`);
}

export default function OperatorCategoryEditPage() {
  const { lang, name, active, values } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  // 两个表单各自的 loading：带 intent 键的是停用 / 启用表单，否则是参数表单。
  const submittingStatus =
    submitting && navigation.formData?.has("intent") === true;
  const submittingParams = submitting && !submittingStatus;

  // 400（errors + values）时回填用户输入；首次进入回填 loader 的当前参数。
  const filled = actionData?.values ?? values;
  const errors = actionData?.errors ?? {};
  const errorFor = (field: CategoryField): string | undefined => {
    const code = errors[field];
    return code === undefined ? undefined : errorText(lang, code);
  };

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={name}
        description={t(lang, "operator.categoryEdit.description")}
      />
      <Form method="post">
        <Card>
          <CardTitle>{t(lang, "operator.categoryEdit.section.parameters")}</CardTitle>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <Field
              label={t(lang, "operator.categoryEdit.field.callOutFee")}
              error={errorFor("callOutFee")}
            >
              {(control) => (
                <MoneyInput
                  {...control}
                  name="callOutFee"
                  defaultValue={filled.callOutFee}
                />
              )}
            </Field>
            <Field
              label={t(lang, "operator.categoryEdit.field.feePercent")}
              error={errorFor("feePercent")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="feePercent"
                  inputMode="decimal"
                  defaultValue={filled.feePercent}
                />
              )}
            </Field>
            <Field
              label={t(lang, "operator.categoryEdit.field.feeFixed")}
              error={errorFor("feeFixed")}
            >
              {(control) => (
                <MoneyInput
                  {...control}
                  name="feeFixed"
                  defaultValue={filled.feeFixed}
                />
              )}
            </Field>
            <Field
              label={t(lang, "operator.categoryEdit.field.minPhotos")}
              error={errorFor("minPhotos")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="minPhotos"
                  inputMode="numeric"
                  defaultValue={filled.minPhotos}
                />
              )}
            </Field>
            <Field
              label={t(lang, "operator.categoryEdit.field.warrantyDays")}
              error={errorFor("warrantyDays")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="warrantyDays"
                  inputMode="numeric"
                  defaultValue={filled.warrantyDays}
                />
              )}
            </Field>
            <Field
              label={t(lang, "operator.categoryEdit.field.evidenceType")}
              error={errorFor("evidenceType")}
            >
              {(control) => (
                <Select
                  {...control}
                  name="evidenceType"
                  defaultValue={filled.evidenceType}
                >
                  {(["pickup-delivery", "before-after"] as const).map((type) => (
                    <option key={type} value={type}>
                      {t(lang, `operator.evidence.${type}`)}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field
              label={t(lang, "operator.categoryEdit.field.priceGuideMin")}
              help={t(lang, "operator.categoryEdit.field.priceGuideHelp")}
              error={errorFor("priceGuideMin")}
            >
              {(control) => (
                <MoneyInput
                  {...control}
                  name="priceGuideMin"
                  defaultValue={filled.priceGuideMin}
                />
              )}
            </Field>
            <Field
              label={t(lang, "operator.categoryEdit.field.priceGuideMax")}
              help={t(lang, "operator.categoryEdit.field.priceGuideHelp")}
              error={errorFor("priceGuideMax")}
            >
              {(control) => (
                <MoneyInput
                  {...control}
                  name="priceGuideMax"
                  defaultValue={filled.priceGuideMax}
                />
              )}
            </Field>
          </div>
          <div className="mt-6">
            <Button
              type="submit"
              loading={submittingParams}
              loadingLabel={t(lang, "operator.categoryEdit.saving")}
            >
              {t(lang, "operator.categoryEdit.save")}
            </Button>
          </div>
        </Card>
      </Form>
      {/* 停用 / 启用单独一个表单：不混进参数表单（参数表单的 400 回填
          依赖 errors / values 的形状，#337）。 */}
      <Form method="post">
        <Card>
          <CardTitle>{t(lang, "operator.categoryEdit.section.status")}</CardTitle>
          <p className="mt-2 text-sm text-muted-foreground">
            {t(lang, "operator.categoryEdit.statusHelp")}
          </p>
          <div className="mt-4">
            <Button
              type="submit"
              name="intent"
              value={active ? "deactivate" : "activate"}
              variant={active ? "destructive" : "secondary"}
              loading={submittingStatus}
              loadingLabel={t(lang, "operator.categoryEdit.saving")}
            >
              {active
                ? t(lang, "operator.categoryEdit.deactivate")
                : t(lang, "operator.categoryEdit.activate")}
            </Button>
          </div>
        </Card>
      </Form>
    </div>
  );
}
