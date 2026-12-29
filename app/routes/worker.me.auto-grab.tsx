// Worker 的 Auto-Grab Rule 设置页 /worker/me/auto-grab（#1907，#1113 拆
// 3/5，ADR 0014）：从「我的」页进入，看当前规则（没存过显示默认值）、
// 改条件保存。规则内容（Category 资格、时段、与平台上限的关系）的校验
// 全部走 #1906 的 parseAutoGrabRuleForm，本页不另写规则；时段模式
// （#3114）选「跟随我的可工作时间」/「自定义」，跟随时 parse 忽略表单
// 里的星期与时段、取库里规则的原值（没存过用默认时段），loader 并发查
// 一次可工作时间把摘要按语言拼好下发；启停开关
// （#1908）走 parseAutoGrabEnabled + decideAutoGrabEnabled：没资格的
// Worker 不能从关改开（资格在 action 里重新算，不信表单与 loader 下发
// 的值），「已暂停」不存字段——规则启用且资格不足时由 loader 实时算出。
// 保存成功提示靠 URL 参数（?saved=1，多实例约束不能用进程内 flash，
// 写法同 operator.open-phases）；400 时用 action 回填的 values 渲染，
// 库里保持旧值。workerId 只取会话里的 user.id，绝不从表单读。
import { useEffect, useState } from "react";
import {
  data,
  Form,
  Link,
  redirect,
  useActionData,
  useLoaderData,
  useLocation,
  useNavigation,
} from "react-router";
import type { Route } from "./+types/worker.me.auto-grab";

import { requireRole } from "../auth/session.server";
import {
  autoGrabEligibility,
  type AutoGrabEligibility,
} from "../core/auto-grab-eligibility";
import { validCredentialTypeIdsFor } from "../core/credential";
import { qualifiedCategoryIds } from "../core/auto-grab-rule-categories";
import { getServerMarketplace } from "../core/marketplace.server";
import type { Category } from "../core/ports/category";
import type { AutoGrabConfig } from "../core/ports/open-phase";
import type { AutoGrabRule } from "../core/ports/worker-profile";
import { tierForWorker } from "../core/tier";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t, categoryDisplayName, type Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { fillTemplate } from "../i18n/template";
import {
  DEFAULT_AUTO_GRAB_WINDOW,
  decideAutoGrabEnabled,
  parseAutoGrabEnabled,
  parseAutoGrabRuleForm,
  type AutoGrabRuleError,
  type AutoGrabRuleField,
} from "../worker/auto-grab-rule-form";
import { summarizeWeekly } from "../worker/availability-summary";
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
 * 当前规则（或没存过时的默认值）转成表单值。默认值（票面）：时段模式
 * 跟随可工作时间（#3114）、不选 Category、地区方式 Service Area、最低
 * 价格 0、周一至周五 09:00–17:00（DEFAULT_AUTO_GRAB_WINDOW，与 parse
 * 在跟随模式写进规则的一致）、每天上限与间隔取平台参数。也接受 parse
 * 成功的规则（不带 workerId / enabled，#1908 的 400 回填用）——本函数
 * 只用规则内容字段。
 */
function ruleToFormValues(
  rule: Omit<AutoGrabRule, "workerId" | "enabled"> | AutoGrabRule | undefined,
  config: AutoGrabConfig,
): FormValues {
  if (rule === undefined) {
    return {
      slotMode: "availability",
      categoryIds: [],
      areaMode: "serviceArea",
      maxDistanceKm: "",
      minPrice: "0",
      days: DEFAULT_AUTO_GRAB_WINDOW.days.map(String),
      startTime: DEFAULT_AUTO_GRAB_WINDOW.startTime,
      endTime: DEFAULT_AUTO_GRAB_WINDOW.endTime,
      dailyCap: String(config.dailyCap),
      minIntervalMinutes: String(config.minIntervalMinutes),
    };
  }
  return {
    // 库里读回总是带值（#3110：存量行 custom）；parse 成功的规则也显式
    // 带。兜底 custom 只为类型收窄，不改变读回形态。
    slotMode: rule.slotMode ?? "custom",
    categoryIds: [...rule.categoryIds].sort(),
    areaMode: rule.areaMode,
    maxDistanceKm: rule.maxDistanceKm === undefined ? "" : String(rule.maxDistanceKm),
    minPrice: centsToMinPriceInput(rule.minPriceCents),
    days: [...rule.days].sort().map(String),
    startTime: rule.startTime,
    endTime: rule.endTime,
    // 实际生效值取规则与平台上限的较小者（与 autoGrabLimitReached 的
    // Math.min 口径一致，ADR 0014）：Operator 事后调严平台上限时，输入
    // 框显示的就是生效值，工人改别的字段保存也不会撞 aboveCap（#3310）。
    dailyCap: String(Math.min(rule.dailyCap, config.dailyCap)),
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

/**
 * 资格集合、平台参数与启用资格（#1908）：一次读库算出（loader 与
 * action 同一方式，不缓存）。eligibility 用当前 Tier 与 Reliability
 * 现算（ADR 0014），action 不复用 loader 下发的值。
 */
async function qualification(repo: ReturnType<typeof getServerRepository>, workerId: string) {
  const [config, categories, validIds, tier, reliability, ban] = await Promise.all([
    repo.getAutoGrabConfig(),
    repo.listCategories(),
    validCredentialTypeIdsFor(repo, workerId, clock.now()),
    tierForWorker(repo, workerId, clock.now()),
    getServerMarketplace().getReliability(workerId),
    // 每次请求现查（不在 Web 进程缓存 Ban 状态）；到期由 activeBanFor
    // 按当前时刻判定，到期或解除后自动回到原来的资格（#1963）。
    repo.activeBanFor(workerId, clock.now()),
  ]);
  return {
    config,
    categories,
    qualifiedIds: qualifiedCategoryIds(categories, validIds),
    score: reliability.score,
    eligibility: autoGrabEligibility(
      { tier: tier.tier, reliability: reliability.score, banned: ban !== null },
      config.minReliability,
    ),
  };
}

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const repo = getServerRepository();
  const [
    { config, categories, qualifiedIds, score, eligibility },
    rule,
    profile,
    availability,
  ] = await Promise.all([
    qualification(repo, user.id),
    repo.getAutoGrabRule(user.id),
    repo.getWorkerProfile(user.id),
    // 可工作时间摘要（#3114）：跟随模式时展示，按主键多查一次，查库
    // 次数仍是常数。
    repo.getWorkerAvailability(user.id),
  ]);
  const categoryById = new Map<string, Category>();
  for (const category of categories) {
    categoryById.set(category.id, category);
  }
  // 摘要在服务端按语言拼好整行字符串（星期名用 worker.autoGrab.day.*，
  // 与可工作时间设置页同一组 key），组件只渲染列表。没存过或 weekly 为
  // 空（与不限制等价）下发空数组，页面显示「未设置」提示。
  const dayLabels = new Map<number, string>(
    DAY_ORDER.map((day) => [day, t(lang, `worker.autoGrab.day.${day}`)] as const),
  );
  return {
    lang,
    // 保存成功的提示靠 URL 参数（多实例约束，写法同 operator.open-phases）。
    saved: new URL(request.url).searchParams.get("saved") === "1",
    // 可选 Category：只列已获资格的（active 且 Credential 门槛已满足），
    // 显示名在服务端拼好。查库次数是常数（qualification 内六次并读 +
    // 规则、资料两次）。
    categories: qualifiedIds.map((id) => ({
      id,
      name: categoryDisplayName(lang, categoryById.get(id) ?? { id }),
    })),
    values: ruleToFormValues(rule, config),
    // 库里规则的上限高于平台当前值时，把工人原设置也下发（帮助文字标注
    // 「原设置现按平台上限生效」用）；没存过或没超出为 null（#3310）。
    dailyCapClamped:
      rule !== undefined && rule.dailyCap > config.dailyCap
        ? rule.dailyCap
        : null,
    weekly: summarizeWeekly(
      availability?.weekly ?? [],
      (day) => dayLabels.get(day) ?? String(day),
      t(lang, "worker.autoGrab.slotMode.summaryJoiner"),
    ),
    config,
    // 启停开关（#1908）：库里 enabled（没存过 false）是 checkbox 的
    // 初值，也是「没资格且未启用才禁用」的判断；「已暂停」不存字段，
    // 启用且资格不足时实时算出（#1113 decided）。
    enabled: rule?.enabled ?? false,
    eligibility,
    paused: rule?.enabled === true && !eligibility.ok,
    score,
    minReliability: config.minReliability,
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
  const [{ config, qualifiedIds, eligibility }, existing] = await Promise.all([
    qualification(repo, user.id),
    repo.getAutoGrabRule(user.id),
  ]);
  const parsed = parseAutoGrabRuleForm(form, {
    config,
    qualifiedCategoryIds: new Set(qualifiedIds),
    // 跟随模式（#3114）从既有规则取时段原值：上面已读到的 existing，
    // 不另查库。
    previous: existing,
  });
  const enabledParsed = parseAutoGrabEnabled(form);
  if (!parsed.ok || !enabledParsed.ok) {
    // 400：出错字段带错误码、表单带回刚填的值，库里保持旧值（没写）。
    // 规则字段都合法而只有开关非法时，从解析结果重建回填值。
    const errors: Partial<Record<AutoGrabRuleField, AutoGrabRuleError>> =
      parsed.ok ? {} : { ...parsed.errors };
    if (!enabledParsed.ok) {
      errors.enabled = "invalid";
    }
    const values = parsed.ok
      ? ruleToFormValues(parsed.rule, config)
      : parsed.values;
    return data({ errors, values }, { status: 400 });
  }
  // 资格在服务端重新算（上面的 qualification，不信表单）；workerId 只取
  // 会话里的 user.id。没资格时不能从关改开；已暂停的停用与「保持开」
  // 都放行（decideAutoGrabEnabled）。
  const decision = decideAutoGrabEnabled({
    requested: enabledParsed.requested,
    stored: existing?.enabled ?? false,
    eligibility,
  });
  if (!decision.ok) {
    return data(
      {
        errors: { enabled: "notEligible" } satisfies Partial<
          Record<AutoGrabRuleField, AutoGrabRuleError>
        >,
        values: ruleToFormValues(parsed.rule, config),
      },
      { status: 400 },
    );
  }
  await repo.saveAutoGrabRule({
    ...parsed.rule,
    workerId: user.id,
    enabled: decision.enabled,
  });
  throw redirect("/worker/me/auto-grab?saved=1");
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "worker.autoGrab.metaTitle") }];
}

/** 星期复选框的固定展示顺序（0=周日 … 6=周六）。 */
const DAY_OPTIONS = ["0", "1", "2", "3", "4", "5", "6"] as const;

/** 摘要的七天顺序（#3114）：周一排第一、周日排最后；字面量联合让
 * t 的 key 参数收窄到真实存在的键（同可工作时间设置页的 DAY_ORDER）。 */
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

export default function WorkerAutoGrabPage() {
  const {
    lang,
    saved,
    categories,
    values: loaderValues,
    dailyCapClamped,
    weekly,
    config,
    serviceArea,
    enabled,
    eligibility,
    paused,
    score,
    minReliability,
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  // 表单里的星期、时段、数值都是非受控输入（defaultValue），保存成功
  // redirect 回本页（?saved=1）是同页客户端导航、不整页刷新，输入框会
  // 留着刚才手填的值——跟随模式下被忽略的自定义时段尤其明显：库里是
  // 原值，切回「自定义」却看到手填值（#3114 浏览器验收）。按导航的
  // location.key 给 Form 换 key：每次导航后重新挂载、回到 loader 的值；
  // 400 不导航、key 不变，刚填的值照旧保留。
  const location = useLocation();
  // 400 时用 action 回填的 values 渲染（刚填的值），其余时候用 loader 的。
  const filled = actionData?.values ?? loaderValues;
  const errors: Partial<Record<AutoGrabRuleField, AutoGrabRuleError>> =
    actionData?.errors ?? {};
  const errorFor = (field: AutoGrabRuleField): string | undefined => {
    const code = errors[field];
    if (code === undefined) {
      return undefined;
    }
    // dailyCap 的 outOfRange（0 与负整数）改用专门文案：直接写「1 到平台
    // 上限」，比通用 outOfRange 更有指向（#3310）。
    if (field === "dailyCap" && code === "outOfRange") {
      return fillTemplate(
        t(lang, "worker.autoGrab.error.dailyCapOutOfRange"),
        { cap: String(config.dailyCap) },
      );
    }
    return t(lang, `worker.autoGrab.error.${code}`);
  };
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  // 地区方式的单选是客户端状态：选「最大距离」才显示距离输入框（切回
  // 「接单范围」后隐藏的输入框不随表单提交，serviceArea 忽略距离，见
  // parse 的 decided 4）。初值来自当前规则 / 400 回填，SSR 与水合一致。
  const [areaMode, setAreaMode] = useState(() =>
    str(filled, "areaMode") === "maxDistance" ? "maxDistance" : "serviceArea",
  );
  // 时段模式（#3114）：跟随可工作时间或自定义。初值来自当前规则 / 400
  // 回填（枚举外值一律回落「跟随」——没存过规则时的默认）。
  const [slotMode, setSlotMode] = useState<"custom" | "availability">(() =>
    str(filled, "slotMode") === "custom" ? "custom" : "availability",
  );
  // 自定义输入的收起要等水合（票面「无 JS 时仍可见但被忽略」）：SSR
  // 始终渲染星期与起止时间（跟随模式下服务端会忽略它们），水合后才按
  // 选中的模式收起。地区卡片按条件不渲染的写法不能照抄——SSR 会直接
  // 不输出这些输入，无 JS 的表单就提交不了自定义时段了。
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  const collapseCustomSlots = hydrated && slotMode === "availability";
  const serviceAreaHelp =
    serviceArea === null
      ? t(lang, "worker.autoGrab.areaMode.serviceAreaMissing")
      : fillTemplate(t(lang, "worker.autoGrab.areaMode.serviceAreaHelp"), {
          suburb: serviceArea.suburb,
          radius: String(serviceArea.radiusKm),
        });
  // 「已暂停」与「不能启用」的说明（#1908）：reliabilityLow 带当前分数
  // 与门槛，newcomer 一条；banned（#1963）两处都复用 Grab 被拒的 Ban
  // 文案，只说被平台暂停接单，不展示理由和到期日（#1971 口径，#1504
  // 再做）。eligibility.ok 时没有说明。
  let pausedReason: string | undefined;
  let ineligibleReason: string | undefined;
  if (!eligibility.ok) {
    switch (eligibility.reason) {
      case "banned":
        pausedReason = t(lang, "worker.jobDetail.grabRejected.banned");
        ineligibleReason = pausedReason;
        break;
      case "newcomer":
        pausedReason = t(lang, "worker.autoGrab.paused.newcomer");
        ineligibleReason = t(lang, "worker.autoGrab.ineligible.newcomer");
        break;
      case "reliabilityLow":
        pausedReason = fillTemplate(
          t(lang, "worker.autoGrab.paused.reliabilityLow"),
          { score: String(score), min: String(minReliability) },
        );
        ineligibleReason = t(lang, "worker.autoGrab.ineligible.reliabilityLow");
        break;
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "worker.autoGrab.title")}
        description={t(lang, "worker.autoGrab.description")}
      />
      {/* 已暂停：规则启用但资格不足（实时算出、不存字段）。开关仍可
          操作——disabled 的 checkbox 不随表单提交，会误把规则关掉。 */}
      {paused && (
        <section
          data-testid="auto-grab-paused"
          aria-labelledby="auto-grab-paused-title"
          className="bg-destructive/5 border border-destructive/40 rounded-card p-4"
        >
          <h2
            id="auto-grab-paused-title"
            className="text-base font-semibold text-destructive"
          >
            {t(lang, "worker.autoGrab.paused.title")}
          </h2>
          <p id="auto-grab-paused-body" className="mt-1 text-[13px] text-destructive">
            {pausedReason}
          </p>
        </section>
      )}
      <Form key={location.key} method="post" className="flex flex-col gap-6">
        {/* 启停开关（#1908）：没资格且库里未启用时才禁用（此时开关根本
            提交不了启用）；已暂停时不禁用，Worker 还能停用或保持开保存。 */}
        <Card>
          <CardTitle>{t(lang, "worker.autoGrab.section.enable")}</CardTitle>
          <label className="mt-4 flex min-h-11 items-center gap-2 text-sm">
            <input
              type="checkbox"
              name="enabled"
              defaultChecked={enabled}
              disabled={!eligibility.ok && !enabled}
              className="size-4 accent-primary"
            />
            {t(lang, "worker.autoGrab.enabled")}
          </label>
          {/* 不可启用的原因只在开关关着时显示；开着（已暂停）时原因
              已在上方已暂停区域里，这里再说「暂时不能启用」与勾选矛盾。 */}
          {!eligibility.ok && !enabled && (
            <p className="mt-1.5 text-[13px] text-muted-foreground">
              {ineligibleReason}
            </p>
          )}
          {errorFor("enabled") !== undefined && (
            <p className="mt-1.5 text-[13px] text-destructive">
              {errorFor("enabled")}
            </p>
          )}
        </Card>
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
        {/* 可接单时段（#3114）：模式单选 +（自定义时）星期与起止时间。
            单选组写法同地区卡片。 */}
        <Card>
          <CardTitle>{t(lang, "worker.autoGrab.section.schedule")}</CardTitle>
          <fieldset className="mt-4">
            <legend className="sr-only">
              {t(lang, "worker.autoGrab.section.schedule")}
            </legend>
            <div className="flex flex-col gap-2">
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="slotMode"
                  value="availability"
                  checked={slotMode === "availability"}
                  onChange={() => setSlotMode("availability")}
                  className="size-4 accent-primary"
                />
                {t(lang, "worker.autoGrab.slotMode.follow")}
              </label>
              {slotMode === "availability" && (
                <div className="ml-6">
                  {weekly.length === 0 ? (
                    <p className="text-[13px] text-muted-foreground">
                      {t(lang, "worker.autoGrab.slotMode.followMissing")}
                    </p>
                  ) : (
                    <ul className="text-[13px] text-muted-foreground">
                      {weekly.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  )}
                  <Link
                    to="/worker/me/availability"
                    className="text-[13px] font-medium text-primary underline underline-offset-2"
                  >
                    {t(lang, "worker.autoGrab.slotMode.edit")}
                  </Link>
                </div>
              )}
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="slotMode"
                  value="custom"
                  checked={slotMode === "custom"}
                  onChange={() => setSlotMode("custom")}
                  className="size-4 accent-primary"
                />
                {t(lang, "worker.autoGrab.slotMode.custom")}
              </label>
            </div>
            {errorFor("slotMode") !== undefined && (
              <p className="mt-1.5 text-[13px] text-destructive">
                {errorFor("slotMode")}
              </p>
            )}
          </fieldset>
          {/* 自定义的星期与起止时间：始终渲染（无 JS 时仍可见，跟随模式
              下服务端忽略它们），水合后才按选中的模式收起。 */}
          <div className={collapseCustomSlots ? "hidden" : undefined}>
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
          </div>
        </Card>
        {/* 与平台上限的关系：帮助文字带上平台当前值（每次请求读库）。 */}
        <Card>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={t(lang, "worker.autoGrab.field.dailyCap")}
              help={
                dailyCapClamped !== null
                  ? fillTemplate(
                      t(lang, "worker.autoGrab.field.dailyCapClamped"),
                      {
                        cap: String(config.dailyCap),
                        saved: String(dailyCapClamped),
                      },
                    )
                  : fillTemplate(
                      t(lang, "worker.autoGrab.field.dailyCapHelp"),
                      { cap: String(config.dailyCap) },
                    )
              }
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
              help={fillTemplate(t(lang, "worker.autoGrab.field.minIntervalHelp"), {
                minutes: String(config.minIntervalMinutes),
              })}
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
