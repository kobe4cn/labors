// Worker 的 Auto-Grab Rule 设置页 /worker/me/auto-grab（#1907，#1113 拆
// 3/5，ADR 0014）：从「我的」页进入，看当前规则（没存过显示默认值）、
// 改条件保存。规则内容（Category 资格、时段、与平台上限的关系）的校验
// 全部走 #1906 的 parseAutoGrabRuleForm，本页不另写规则；保存时保留
// 库里原来的 enabled（没存过为 false）——启停开关由 #1908 加。
// 保存成功提示靠 URL 参数（?saved=1，多实例约束不能用进程内 flash，
// 写法同 operator.open-phases）；400 时用 action 回填的 values 渲染，
// 库里保持旧值。workerId 只取会话里的 user.id，绝不从表单读。
import { useState } from "react";
import {
  data,
  Form,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { Route } from "./+types/worker.me.auto-grab";

import { requireRole } from "../auth/session.server";
import { validCredentialTypeIdsFor } from "../core/credential";
import { qualifiedCategoryIds } from "../core/auto-grab-rule-categories";
import type { Category } from "../core/ports/category";
import type { AutoGrabConfig } from "../core/ports/open-phase";
import type { AutoGrabRule } from "../core/ports/worker-profile";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t, categoryDisplayName, type Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import {
  parseAutoGrabRuleForm,
  type AutoGrabRuleError,
  type AutoGrabRuleField,
} from "../worker/auto-grab-rule-form";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { Field, Input } from "../ui/field";
import { PageHeader } from "../ui/page-header";

/** 与 marketplace.server / worker.credentials 共用同一写法：读系统时间。 */
const clock = { now: () => new Date() };

/** 表单值：单值字符串、多选字符串数组（400 时来自 parse 的 values 回填）。 */
type FormValues = Record<string, string | string[]>;

/** 分 → 最低价格输入框的字符串：整元不带小数（0 显示 "0"），其余两位。 */
function centsToMinPriceInput(cents: number): string {
  const whole = Math.trunc(cents / 100);
  const frac = cents % 100;
  return frac === 0 ? String(whole) : `${whole}.${String(frac).padStart(2, "0")}`;
}

/**
 * 当前规则（或没存过时的默认值）转成表单值。默认值（票面）：不选
 * Category、地区方式 Service Area、最低价格 0、周一至周五 09:00–17:00、
 * 每天上限与间隔取平台参数。
 */
function ruleToFormValues(
  rule: AutoGrabRule | undefined,
  config: AutoGrabConfig,
): FormValues {
  if (rule === undefined) {
    return {
      categoryIds: [],
      areaMode: "serviceArea",
      maxDistanceKm: "",
      minPrice: "0",
      days: ["1", "2", "3", "4", "5"],
      startTime: "09:00",
      endTime: "17:00",
      dailyCap: String(config.dailyCap),
      minIntervalMinutes: String(config.minIntervalMinutes),
    };
  }
  return {
    categoryIds: [...rule.categoryIds].sort(),
    areaMode: rule.areaMode,
    maxDistanceKm: rule.maxDistanceKm === undefined ? "" : String(rule.maxDistanceKm),
    minPrice: centsToMinPriceInput(rule.minPriceCents),
    days: [...rule.days].sort().map(String),
    startTime: rule.startTime,
    endTime: rule.endTime,
    dailyCap: String(rule.dailyCap),
    minIntervalMinutes: String(rule.minIntervalMinutes),
  };
}

/** 单值表单值：非字符串（不会发生，parse 只留字符串）回落空串。 */
function str(values: FormValues, field: AutoGrabRuleField): string {
  const value = values[field];
  return typeof value === "string" ? value : "";
}

/** 多选表单值：同上，回落空数组。 */
function strArray(values: FormValues, field: AutoGrabRuleField): string[] {
  const value = values[field];
  return Array.isArray(value) ? value : [];
}

/** 资格集合与平台参数：一次读库算出（loader 与 action 同一方式，不缓存）。 */
async function qualification(repo: ReturnType<typeof getServerRepository>, workerId: string) {
  const [config, categories, validIds] = await Promise.all([
    repo.getAutoGrabConfig(),
    repo.listCategories(),
    validCredentialTypeIdsFor(repo, workerId, clock.now()),
  ]);
  return {
    config,
    categories,
    qualifiedIds: qualifiedCategoryIds(categories, validIds),
  };
}

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const repo = getServerRepository();
  const [{ config, categories, qualifiedIds }, rule, profile] = await Promise.all([
    qualification(repo, user.id),
    repo.getAutoGrabRule(user.id),
    repo.getWorkerProfile(user.id),
  ]);
  const categoryById = new Map<string, Category>();
  for (const category of categories) {
    categoryById.set(category.id, category);
  }
  return {
    lang,
    // 保存成功的提示靠 URL 参数（多实例约束，写法同 operator.open-phases）。
    saved: new URL(request.url).searchParams.get("saved") === "1",
    // 可选 Category：只列已获资格的（active 且 Credential 门槛已满足），
    // 显示名在服务端拼好。查库次数是常数（qualification 内三次 + 三次）。
    categories: qualifiedIds.map((id) => ({
      id,
      name: categoryDisplayName(lang, categoryById.get(id) ?? { id }),
    })),
    values: ruleToFormValues(rule, config),
    config,
    // Service Area 说明（suburb 与半径是 Worker 本人资料，只下发给自己）。
    serviceArea:
      profile === undefined
        ? null
        : { suburb: profile.homeSuburb, radiusKm: profile.radiusKm },
  };
}

export async function action({ request }: Route.ActionArgs) {
  // 跨站 POST 不能写库：先挡来源再读请求体。403 要 throw 交给 root
  // ErrorBoundary（#226）：return 裸 Response 会变成 actionData。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "worker");
  const form = await readFormData(request);
  const repo = getServerRepository();
  const [{ config, qualifiedIds }, existing] = await Promise.all([
    qualification(repo, user.id),
    repo.getAutoGrabRule(user.id),
  ]);
  const parsed = parseAutoGrabRuleForm(form, {
    config,
    qualifiedCategoryIds: new Set(qualifiedIds),
  });
  if (!parsed.ok) {
    // 400：出错字段带错误码、表单带回刚填的值，库里保持旧值（没写）。
    return data({ errors: parsed.errors, values: parsed.values }, { status: 400 });
  }
  // workerId 只取会话里的 user.id；enabled 保留库里的原值（没存过为
  // false），启停由 #1908 的开关改。
  await repo.saveAutoGrabRule({
    ...parsed.rule,
    workerId: user.id,
    enabled: existing?.enabled ?? false,
  });
  throw redirect("/worker/me/auto-grab?saved=1");
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "worker.autoGrab.metaTitle") }];
}

/** 字典文案不支持下划线插值：占位符在页面里替换（split/join）。 */
function fill(
  template: string,
  values: Record<string, string>,
): string {
  let result = template;
  for (const [name, value] of Object.entries(values)) {
    result = result.split(`{${name}}`).join(value);
  }
  return result;
}

/** 星期复选框的固定展示顺序（0=周日 … 6=周六）。 */
const DAY_OPTIONS = ["0", "1", "2", "3", "4", "5", "6"] as const;

export default function WorkerAutoGrabPage() {
  const { lang, saved, categories, values: loaderValues, config, serviceArea } =
    useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  // 400 时用 action 回填的 values 渲染（刚填的值），其余时候用 loader 的。
  const filled = actionData?.values ?? loaderValues;
  const errors = (actionData?.errors ?? {}) as Partial<
    Record<AutoGrabRuleField, AutoGrabRuleError>
  >;
  const errorFor = (field: AutoGrabRuleField): string | undefined => {
    const code = errors[field];
    return code === undefined ? undefined : t(lang, `worker.autoGrab.error.${code}`);
  };
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  // 地区方式的单选是客户端状态：选「最大距离」才显示距离输入框（切回
  // 「接单范围」后隐藏的输入框不随表单提交，serviceArea 忽略距离，见
  // parse 的 decided 4）。初值来自当前规则 / 400 回填，SSR 与水合一致。
  const [areaMode, setAreaMode] = useState(() =>
    str(filled, "areaMode") === "maxDistance" ? "maxDistance" : "serviceArea",
  );
  const serviceAreaHelp =
    serviceArea === null
      ? t(lang, "worker.autoGrab.areaMode.serviceAreaMissing")
      : fill(t(lang, "worker.autoGrab.areaMode.serviceAreaHelp"), {
          suburb: serviceArea.suburb,
          radius: String(serviceArea.radiusKm),
        });
  // 帮助文字带上平台当前值；句点按语言取（en 用半角，zh-CN 用全角）。
  const period = lang === "zh-CN" ? "。" : ".";

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "worker.autoGrab.title")}
        description={t(lang, "worker.autoGrab.description")}
      />
      <Form method="post" className="flex flex-col gap-6">
        {/* 地区条件：单选组 +（maxDistance 时）距离输入框。 */}
        <Card>
          <CardTitle>{t(lang, "worker.autoGrab.section.area")}</CardTitle>
          <fieldset className="mt-4">
            <legend className="sr-only">
              {t(lang, "worker.autoGrab.section.area")}
            </legend>
            <div className="flex flex-col gap-2">
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="areaMode"
                  value="serviceArea"
                  checked={areaMode === "serviceArea"}
                  onChange={() => setAreaMode("serviceArea")}
                  className="size-4 accent-primary"
                />
                {t(lang, "worker.autoGrab.areaMode.serviceArea")}
              </label>
              {areaMode === "serviceArea" && (
                <p className="ml-6 text-[13px] text-muted-foreground">
                  {serviceAreaHelp}
                </p>
              )}
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="areaMode"
                  value="maxDistance"
                  checked={areaMode === "maxDistance"}
                  onChange={() => setAreaMode("maxDistance")}
                  className="size-4 accent-primary"
                />
                {t(lang, "worker.autoGrab.areaMode.maxDistance")}
              </label>
              {areaMode === "maxDistance" && (
                <div className="ml-6 max-w-40">
                  <Field
                    label={t(lang, "worker.autoGrab.field.maxDistanceKm")}
                    error={errorFor("maxDistanceKm")}
                  >
                    {(control) => (
                      <Input
                        {...control}
                        name="maxDistanceKm"
                        inputMode="numeric"
                        maxLength={3}
                        defaultValue={str(filled, "maxDistanceKm")}
                      />
                    )}
                  </Field>
                </div>
              )}
            </div>
            {errorFor("areaMode") !== undefined && (
              <p className="mt-1.5 text-[13px] text-destructive">
                {errorFor("areaMode")}
              </p>
            )}
          </fieldset>
        </Card>
        {/* Category 复选框组：只列已获资格的（写法同 worker.me 的多选组）。
            没存过规则时一个都不勾，原样提交会得到 400（parse 要求至少一个
            Category），预期行为。 */}
        <Card>
          <CardTitle>{t(lang, "worker.autoGrab.section.categories")}</CardTitle>
          <p className="mt-1 text-[13px] text-muted-foreground">
            {t(lang, "worker.autoGrab.section.categoriesHelp")}
          </p>
          <fieldset className="mt-4">
            <legend className="sr-only">
              {t(lang, "worker.autoGrab.section.categories")}
            </legend>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {categories.map((category) => (
                <label
                  key={category.id}
                  className="flex min-h-11 items-center gap-2 text-sm"
                >
                  <input
                    type="checkbox"
                    name="categoryIds"
                    value={category.id}
                    defaultChecked={strArray(filled, "categoryIds").includes(
                      category.id,
                    )}
                    className="size-4 accent-primary"
                  />
                  {category.name}
                </label>
              ))}
            </div>
            {errorFor("categoryIds") !== undefined && (
              <p className="mt-1.5 text-[13px] text-destructive">
                {errorFor("categoryIds")}
              </p>
            )}
          </fieldset>
        </Card>
        {/* 最低价格（NZD 文本，400 回填的是字符串不是分）。 */}
        <Card>
          <CardTitle>{t(lang, "worker.autoGrab.field.minPrice")}</CardTitle>
          <div className="mt-4 max-w-40">
            <Field
              label={t(lang, "worker.autoGrab.field.minPrice")}
              help={t(lang, "worker.autoGrab.field.minPriceHelp")}
              error={errorFor("minPrice")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="minPrice"
                  inputMode="decimal"
                  maxLength={12}
                  defaultValue={str(filled, "minPrice")}
                />
              )}
            </Field>
          </div>
        </Card>
        {/* 可接单时段：星期复选框 + 起止时间。 */}
        <Card>
          <CardTitle>{t(lang, "worker.autoGrab.section.schedule")}</CardTitle>
          <fieldset className="mt-4">
            <legend className="block text-sm font-medium">
              {t(lang, "worker.autoGrab.field.days")}
            </legend>
            <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-x-6">
              {DAY_OPTIONS.map((day) => (
                <label
                  key={day}
                  className="flex min-h-11 items-center gap-2 text-sm"
                >
                  <input
                    type="checkbox"
                    name="days"
                    value={day}
                    defaultChecked={strArray(filled, "days").includes(day)}
                    className="size-4 accent-primary"
                  />
                  {t(lang, `worker.autoGrab.day.${day}`)}
                </label>
              ))}
            </div>
            {errorFor("days") !== undefined && (
              <p className="mt-1.5 text-[13px] text-destructive">
                {errorFor("days")}
              </p>
            )}
          </fieldset>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <Field
              label={t(lang, "worker.autoGrab.field.startTime")}
              help={t(lang, "worker.autoGrab.field.timeHelp")}
              error={errorFor("startTime")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="startTime"
                  maxLength={5}
                  defaultValue={str(filled, "startTime")}
                />
              )}
            </Field>
            <Field
              label={t(lang, "worker.autoGrab.field.endTime")}
              error={errorFor("endTime")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="endTime"
                  maxLength={5}
                  defaultValue={str(filled, "endTime")}
                />
              )}
            </Field>
          </div>
        </Card>
        {/* 与平台上限的关系：帮助文字带上平台当前值（每次请求读库）。 */}
        <Card>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={t(lang, "worker.autoGrab.field.dailyCap")}
              help={`${t(lang, "worker.autoGrab.field.dailyCapHelpPrefix")} ${config.dailyCap}${period}`}
              error={errorFor("dailyCap")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="dailyCap"
                  inputMode="numeric"
                  maxLength={3}
                  defaultValue={str(filled, "dailyCap")}
                />
              )}
            </Field>
            <Field
              label={t(lang, "worker.autoGrab.field.minIntervalMinutes")}
              help={`${t(lang, "worker.autoGrab.field.minIntervalHelpPrefix")} ${config.minIntervalMinutes}${period}`}
              error={errorFor("minIntervalMinutes")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="minIntervalMinutes"
                  inputMode="numeric"
                  maxLength={4}
                  defaultValue={str(filled, "minIntervalMinutes")}
                />
              )}
            </Field>
          </div>
        </Card>
        <div className="flex items-center gap-3">
          <Button
            type="submit"
            loading={submitting}
            loadingLabel={t(lang, "worker.autoGrab.saving")}
          >
            {t(lang, "worker.autoGrab.save")}
          </Button>
          {/* 保存成功提示：redirect 回本页（?saved=1）后按 role=status 播报。
              表单提交到当前 URL（仍带 ?saved=1），400 后不重跑 loader、saved
              还是 true；此时有 actionData（字段错误），不再显示成功提示，免得
              和字段错误矛盾（#1907 浏览器验收，同 operator.open-phases）。 */}
          {saved && actionData === undefined && (
            <p role="status" className="text-sm text-muted-foreground">
              {t(lang, "worker.autoGrab.saved")}
            </p>
          )}
        </div>
      </Form>
    </div>
  );
}
