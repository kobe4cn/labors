// Category 新增页（#364，运营后台 4/5）：Operator（普通运营和财务都
// 放行，同编辑页 / ADR 0006）填写 id（key）、各语言名称（en / zh-CN
// 至少一种）和与编辑页相同的参数，提交后 createCategory（#363）建一个
// 启用的类目，sortOrder 排在现有类目最后，新类目马上能被选中发布。
// 不可信输入由 parseNewCategoryForm 在应用层逐类拦截（400 落字段）：
// categories 表只有证据类型一条 CHECK，非法字段必须挡在 createCategory
// 之前，不能冒成 5xx（#369 评审）；id 重复由 createCategory 返回
// duplicate-id，映射成 400 + errors.id = "duplicate"，不覆盖已有行。
import { data, Form, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import type { Route } from "./+types/operator.categories.new";

import { requireOperator } from "../auth/session.server";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import type { Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import type { CategoryErrorCode, CategoryField } from "../operator/category-form";
import {
  EMPTY_NEW_CATEGORY_VALUES,
  parseNewCategoryForm,
  type NewCategoryErrorCode,
  type NewCategoryField,
  type NewCategoryValues,
} from "../operator/new-category-form";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { Field, Input, Select } from "../ui/field";
import { MoneyInput } from "../ui/money-input";
import { PageHeader } from "../ui/page-header";

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：维护 Category 不区分普通运营 / 财务（ADR 0006）。
  await requireOperator(request);
  return { lang: await getLang(request) };
}

export async function action({ request }: Route.ActionArgs) {
  // 先挡来源再动库。403 要 throw 交给 ErrorBoundary：return 裸 Response
  // 会变成 actionData（空 body 解析成 ""），组件取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  await requireOperator(request);
  const repo = getServerRepository();
  const form = await readFormData(request);
  const parsed = parseNewCategoryForm(form);
  if (!parsed.ok) {
    return data({ errors: parsed.errors, values: parsed.values }, { status: 400 });
  }
  // 排在现有类目最后：listCategories 含停用的全部类目（sortOrder 不因
  // 停用让位），列表为空时取 1。并发新增可能拿到相同 sortOrder——列表
  // 以 id 作第二排序键，不会出错，作为已知限制不处理（票 Watch out）。
  const all = await repo.listCategories();
  const sortOrder = all.reduce((max, c) => Math.max(max, c.sortOrder), 0) + 1;
  const created = await repo.createCategory({
    ...parsed.params,
    id: parsed.id,
    sortOrder,
    active: true,
    names: parsed.names,
  });
  if (!created.ok) {
    // duplicate-id：已有行不动（createCategory 只插入），落回表单提示。
    return data(
      {
        errors: { id: "duplicate" } as Partial<
          Record<NewCategoryField, NewCategoryErrorCode>
        >,
        values: parsed.values,
      },
      { status: 400 },
    );
  }
  return redirect("/operator/categories");
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "operator.categoryNew.metaTitle") },
  ];
}

export default function OperatorCategoryNewPage() {
  const { lang } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";

  // actionData 只认对象：非对象值（如裸 Response 解析出的 ""）当作没有。
  const formResult =
    typeof actionData === "object" && actionData !== null
      ? actionData
      : undefined;
  // 400（errors + values）时回填用户输入；首次进入是空表单。
  const filled: NewCategoryValues = formResult?.values ?? EMPTY_NEW_CATEGORY_VALUES;
  const errors = formResult?.errors ?? {};
  // id / 名称（标识区）与参数字段（复用编辑页文案）各走一套错误码。
  const errorForId = (): string | undefined => {
    const code = errors.id;
    if (code === undefined) {
      return undefined;
    }
    if (code === "reserved" || code === "duplicate") {
      return t(lang, `operator.categoryNew.error.${code}`);
    }
    return t(lang, "operator.categoryNew.error.invalid");
  };
  const errorForName = (
    field: "name.en" | "name.zh-CN",
  ): string | undefined => {
    const code = errors[field];
    if (code === undefined) {
      return undefined;
    }
    if (
      code === "nameRequired" ||
      code === "nameInvalid" ||
      code === "nameTooLong"
    ) {
      return t(lang, `operator.categoryNew.error.${code}`);
    }
    return t(lang, "operator.categoryNew.error.nameInvalid");
  };
  const errorForParam = (field: CategoryField): string | undefined => {
    const code = errors[field];
    if (code === undefined) {
      return undefined;
    }
    if (
      code === "outOfRange" ||
      code === "priceGuideIncomplete" ||
      code === "priceGuideOrder" ||
      code === "invalid"
    ) {
      return t(lang, `operator.categoryEdit.error.${code}`);
    }
    return t(lang, "operator.categoryEdit.error.invalid");
  };

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.categoryNew.title")}
        description={t(lang, "operator.categoryNew.description")}
      />
      <Form method="post">
        <div className="flex flex-col gap-6">
          <Card>
            <CardTitle>{t(lang, "operator.categoryNew.section.identity")}</CardTitle>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Field
                label={t(lang, "operator.categoryNew.field.id")}
                help={t(lang, "operator.categoryNew.field.idHelp")}
                error={errorForId()}
              >
                {(control) => (
                  <Input
                    {...control}
                    name="id"
                    // key 只作文本渲染与 URL 段，名称同理；两边的字符
                    // 校验都在 parseNewCategoryForm 里（见模块头注释）。
                    autoComplete="off"
                    defaultValue={filled.id}
                  />
                )}
              </Field>
              <Field
                label={t(lang, "operator.categoryNew.field.nameEn")}
                help={t(lang, "operator.categoryNew.field.nameHelp")}
                error={errorForName("name.en")}
              >
                {(control) => (
                  <Input {...control} name="name.en" defaultValue={filled["name.en"]} />
                )}
              </Field>
              <Field
                label={t(lang, "operator.categoryNew.field.nameZhCn")}
                help={t(lang, "operator.categoryNew.field.nameHelp")}
                error={errorForName("name.zh-CN")}
              >
                {(control) => (
                  <Input
                    {...control}
                    name="name.zh-CN"
                    defaultValue={filled["name.zh-CN"]}
                  />
                )}
              </Field>
            </div>
          </Card>
          <Card>
            <CardTitle>{t(lang, "operator.categoryEdit.section.parameters")}</CardTitle>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Field
                label={t(lang, "operator.categoryEdit.field.callOutFee")}
                error={errorForParam("callOutFee")}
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
                error={errorForParam("feePercent")}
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
                error={errorForParam("feeFixed")}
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
                error={errorForParam("minPhotos")}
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
                error={errorForParam("warrantyDays")}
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
                error={errorForParam("evidenceType")}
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
                error={errorForParam("priceGuideMin")}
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
                error={errorForParam("priceGuideMax")}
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
                loading={submitting}
                loadingLabel={t(lang, "operator.categoryNew.creating")}
              >
                {t(lang, "operator.categoryNew.create")}
              </Button>
            </div>
          </Card>
        </div>
      </Form>
    </div>
  );
}
