// /operator/open-phases（#737，开放阶段 3/14）：Operator 查看、修改
// Favorite 专属期与 Priority Window 时长（分钟）的配置页。普通运营和财务
// 都放行（阶段时长是运营参数、不涉及资金，同 /operator/tiers；ADR 0006）。
// #1896 在同一页加「自动抢单」平台参数（ADR 0014）：两张表单共用一个
// action，按隐藏字段 intent 分流；自动抢单走 parseAutoGrabConfigForm，
// 范围上限只在表单层挡（auto_grab_config 的 CHECK 只挡负数，#1894）。
// 配置每次请求现读现写，不在进程里缓存（多实例部署）；表单逐字段校验，
// 非法输入 400 落字段并原样回填。上限 1440 只在表单层挡：DB 的 CHECK
// 只要求 ≥0（#735）。
import { data, Form, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import type { Route } from "./+types/operator.open-phases";

import { requireOperator } from "../auth/session.server";
import type { AuditAction, AuditEntry } from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import type { User } from "../core/ports";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { formResultOf } from "../form-result";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import type { Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import {
  parseAutoGrabConfigForm,
  type AutoGrabField,
  type AutoGrabFieldError,
} from "../operator/auto-grab-form";
import {
  parseOpenPhaseConfigForm,
  type OpenPhaseField,
  type OpenPhaseFieldError,
} from "../operator/open-phase-form";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { Field, Input } from "../ui/field";
import { PageHeader } from "../ui/page-header";

// 两张表单的 action 固定成本页路径：无 action 的 <Form> 会提交到当前 URL，
// 保存成功后再提交就把 ?saved=autoGrab 带过去（#1896 浏览器验收）。
const PAGE_PATH = "/operator/open-phases";

/**
 * 平台级配置写操作的一条审计条目（#3104，ADR 0027）：操作人是当前
 * Operator，主体为空、平台范围、无理由；只记对象 id（global），不复制
 * 配置数值（配置表没有操作人字段，审计是唯一留痕）。
 */
function configEntry(
  operator: User,
  action: AuditAction,
  objectType: "openPhaseConfig" | "autoGrabConfig",
): AuditEntry {
  return {
    actor: { kind: "user", userId: operator.id },
    action,
    subject: null,
    object: { type: objectType, id: "global" },
    scopeOrganizationId: null,
    reason: null,
  };
}

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：普通运营和财务都能配置阶段时长（同 /operator/tiers）。
  await requireOperator(request);
  const lang = await getLang(request);
  const repo = getServerRepository();
  const [config, autoGrab] = await Promise.all([
    repo.getOpenPhaseConfig(),
    repo.getAutoGrabConfig(),
  ]);
  // 保存成功的提示靠 URL 参数（#1112 decided：不能用进程内 flash，
  // 多实例约束）。只给自动抢单表单加了提示，时长表单仍没有（#604）。
  const savedAutoGrab =
    new URL(request.url).searchParams.get("saved") === "autoGrab";
  return { lang, config, autoGrab, savedAutoGrab };
}

export async function action({ request }: Route.ActionArgs) {
  // 先挡来源再动库。403 要 throw 交给 ErrorBoundary：return 裸 Response
  // 会变成 actionData（空 body 解析成 ""），组件取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const operator = await requireOperator(request);
  const form = await readFormData(request);
  // 自动抢单表单（隐藏字段 intent=autoGrab）：400 带回 intent，组件按它
  // 把错误落在自动抢单那块的字段上，不牵动时长表单。
  if (form.get("intent") === "autoGrab") {
    const parsed = parseAutoGrabConfigForm(form);
    if (!parsed.ok) {
      return data(
        {
          intent: "autoGrab" as const,
          errors: parsed.errors,
          values: parsed.values,
        },
        { status: 400 },
      );
    }
    // 审计与写库同事务（#3104）。
    await getServerAuditLog().runAudited(
      [configEntry(operator, "autoGrab.update", "autoGrabConfig")],
      () => getServerRepository().saveAutoGrabConfig(parsed.config),
    );
    return redirect("/operator/open-phases?saved=autoGrab");
  }
  const parsed = parseOpenPhaseConfigForm(form);
  if (!parsed.ok) {
    return data({ errors: parsed.errors, values: parsed.values }, { status: 400 });
  }
  await getServerAuditLog().runAudited(
    [configEntry(operator, "openPhase.update", "openPhaseConfig")],
    () => getServerRepository().saveOpenPhaseConfig(parsed.config),
  );
  return redirect("/operator/open-phases");
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 / 302 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "operator.openPhases.metaTitle") }];
}

function errorText(lang: Lang, code: OpenPhaseFieldError): string {
  return t(lang, `operator.openPhases.error.${code}`);
}

function autoGrabErrorText(lang: Lang, code: AutoGrabFieldError): string {
  return t(lang, `operator.openPhases.autoGrab.error.${code}`);
}

export default function OperatorOpenPhasesPage() {
  const { lang, config, autoGrab, savedAutoGrab } = useLoaderData<
    typeof loader
  >();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";

  // 400（errors + values）时回填用户输入；首次进入回填 loader 的当前配置。
  // actionData 经 formResultOf 只认对象：非对象值（如 ""）当作没有。
  const formResult = formResultOf(actionData);
  // 两张表单的错误按 intent 区分：带 intent=autoGrab 的 400 落到自动抢单
  // 那块，时长表单只认不带 intent 的结果，互不牵动。
  const autoGrabForm =
    formResult !== undefined && "intent" in formResult
      ? formResult
      : undefined;
  const openPhaseForm =
    formResult !== undefined && !("intent" in formResult)
      ? formResult
      : undefined;
  const errors = openPhaseForm?.errors ?? {};
  const errorFor = (field: OpenPhaseField): string | undefined => {
    const code = errors[field];
    return code === undefined ? undefined : errorText(lang, code);
  };
  const valueFor = (field: OpenPhaseField): string =>
    openPhaseForm?.values[field] ?? String(config[field]);

  const autoGrabErrors = autoGrabForm?.errors ?? {};
  const autoGrabErrorFor = (field: AutoGrabField): string | undefined => {
    const code = autoGrabErrors[field];
    return code === undefined ? undefined : autoGrabErrorText(lang, code);
  };
  const autoGrabValueFor = (field: AutoGrabField): string =>
    autoGrabForm?.values[field] ?? String(autoGrab[field]);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.openPhases.title")}
        description={t(lang, "operator.openPhases.description")}
      />
      <Form method="post" action={PAGE_PATH}>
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
            {/* 保存按钮复用 categoryEdit 的键。这块时长表单不加保存成功
               提示（同 /operator/tiers 的 #604 代拍板）；同一页的自动抢单
               表单有提示（?saved=autoGrab，#1112 decided 评论）。 */}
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
      {/* 本次提交 400（任一表单）说明没保存：即使 loader 数据仍带着上次
         的 savedAutoGrab（4xx 后不重跑 loader），也不显示成功提示，免得
         和字段错误同时出现、让人以为非法值已存上（#1896 浏览器验收）。 */}
      {savedAutoGrab && formResult === undefined ? (
        <Alert tone="success">
          {t(lang, "operator.openPhases.autoGrab.saved")}
        </Alert>
      ) : null}
      <Form method="post" action={PAGE_PATH}>
        <Card>
          <CardTitle>
            {t(lang, "operator.openPhases.autoGrab.heading")}
          </CardTitle>
          <p className="mt-1 text-sm text-muted-foreground">
            {t(lang, "operator.openPhases.autoGrab.description")}
          </p>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <Field
              label={t(
                lang,
                "operator.openPhases.autoGrab.field.manualGrabMinutes",
              )}
              error={autoGrabErrorFor("manualGrabMinutes")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="manualGrabMinutes"
                  inputMode="numeric"
                  defaultValue={autoGrabValueFor("manualGrabMinutes")}
                />
              )}
            </Field>
            <Field
              label={t(lang, "operator.openPhases.autoGrab.field.dailyCap")}
              error={autoGrabErrorFor("dailyCap")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="dailyCap"
                  inputMode="numeric"
                  defaultValue={autoGrabValueFor("dailyCap")}
                />
              )}
            </Field>
            <Field
              label={t(
                lang,
                "operator.openPhases.autoGrab.field.minIntervalMinutes",
              )}
              error={autoGrabErrorFor("minIntervalMinutes")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="minIntervalMinutes"
                  inputMode="numeric"
                  defaultValue={autoGrabValueFor("minIntervalMinutes")}
                />
              )}
            </Field>
            <Field
              label={t(
                lang,
                "operator.openPhases.autoGrab.field.minReliability",
              )}
              error={autoGrabErrorFor("minReliability")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="minReliability"
                  inputMode="numeric"
                  defaultValue={autoGrabValueFor("minReliability")}
                />
              )}
            </Field>
          </div>
          <input type="hidden" name="intent" value="autoGrab" />
          <div className="mt-6">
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