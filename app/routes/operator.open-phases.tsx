// /operator/open-phases（#737，开放阶段 3/14）：Operator 查看、修改
// Favorite 专属期与 Priority Window 时长（分钟）的配置页。普通运营和财务
// 都放行（阶段时长是运营参数、不涉及资金，同 /operator/tiers；ADR 0006）。
// 配置每次请求现读现写，不在进程里缓存（多实例部署）；表单交给
// parseOpenPhaseConfigForm 逐字段校验，非法输入 400 落字段并原样回填。
// 上限 1440 只在表单层挡：DB 的 CHECK 只要求 ≥0（#735）。
import { data, Form, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import type { Route } from "./+types/operator.open-phases";

import { requireOperator } from "../auth/session.server";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import type { Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import {
  parseOpenPhaseConfigForm,
  type OpenPhaseField,
  type OpenPhaseFieldError,
} from "../operator/open-phase-form";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Field, Input } from "../ui/field";
import { PageHeader } from "../ui/page-header";

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：普通运营和财务都能配置阶段时长（同 /operator/tiers）。
  await requireOperator(request);
  const lang = await getLang(request);
  const config = await getServerRepository().getOpenPhaseConfig();
  return { lang, config };
}

export async function action({ request }: Route.ActionArgs) {
  // 先挡来源再动库。403 要 throw 交给 ErrorBoundary：return 裸 Response
  // 会变成 actionData（空 body 解析成 ""），组件取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  await requireOperator(request);
  const form = await readFormData(request);
  const parsed = parseOpenPhaseConfigForm(form);
  if (!parsed.ok) {
    return data({ errors: parsed.errors, values: parsed.values }, { status: 400 });
  }
  await getServerRepository().saveOpenPhaseConfig(parsed.config);
  return redirect("/operator/open-phases");
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 / 302 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "operator.openPhases.metaTitle") }];
}

function errorText(lang: Lang, code: OpenPhaseFieldError): string {
  return t(lang, `operator.openPhases.error.${code}`);
}

export default function OperatorOpenPhasesPage() {
  const { lang, config } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";

  // 400（errors + values）时回填用户输入；首次进入回填 loader 的当前配置。
  // actionData 只认对象：非对象值（如裸 Response 解析出的 ""）当作没有。
  const formResult =
    typeof actionData === "object" && actionData !== null
      ? actionData
      : undefined;
  const errors = formResult?.errors ?? {};
  const errorFor = (field: OpenPhaseField): string | undefined => {
    const code = errors[field];
    return code === undefined ? undefined : errorText(lang, code);
  };
  const valueFor = (field: OpenPhaseField): string =>
    formResult?.values[field] ?? String(config[field]);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.openPhases.title")}
        description={t(lang, "operator.openPhases.description")}
      />
      <Form method="post">
        <Card>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={t(lang, "operator.openPhases.field.favorite")}
              help={t(lang, "operator.openPhases.field.favoriteHelp")}
              error={errorFor("favoriteMinutes")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="favoriteMinutes"
                  inputMode="numeric"
                  defaultValue={valueFor("favoriteMinutes")}
                />
              )}
            </Field>
            <Field
              label={t(lang, "operator.openPhases.field.priority")}
              help={t(lang, "operator.openPhases.field.priorityHelp")}
              error={errorFor("priorityMinutes")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="priorityMinutes"
                  inputMode="numeric"
                  defaultValue={valueFor("priorityMinutes")}
                />
              )}
            </Field>
          </div>
          <div className="mt-6">
            {/* 保存按钮复用 categoryEdit 的键，不加保存成功提示（同
               /operator/tiers 的 #604 代拍板：不为本页新增三语文案）。 */}
            <Button
              type="submit"
              loading={submitting}
              loadingLabel={t(lang, "operator.categoryEdit.saving")}
            >
              {t(lang, "operator.categoryEdit.save")}
            </Button>
          </div>
        </Card>
      </Form>
    </div>
  );
}