// Worker 设置页 /worker/me（#384）：Worker 自己维护接单可见性的三个
// 条件——常驻 suburb / city + 接单半径（Service Area，ADR 0009）、感兴趣
// 的 Category（只能勾启用的）、拥有的 Equipment。loader 把当前资料（第一
// 次打开为空）与启用 Category 的显示串下发；action 先挡跨站 POST（403
// throw 给 root ErrorBoundary，#226），再 parseWorkerProfileForm 逐类拦截
// 不可信输入，失败 400 + 字段错误、不写库，成功 saveWorkerProfile 覆盖
// 保存。常驻 suburb 是位置隐私数据：错误只带固定错误码，不回显、不进日志。
// #489 起页首另有只读的 Tier 卡片：当前档、统计、并发上限与下一档缺口
//（tierProgress 派生，只下发本人的统计和规则阈值）。
import {
  Form,
  data,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { Route } from "./+types/worker.me";

import { requireRole } from "../auth/session.server";
import { EQUIPMENT_IDS } from "../core/equipment";
import { tierForWorker } from "../core/tier";
import { tierProgress, type TierProgress } from "../core/tier-progress";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { categoryDisplayName, t, type Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { Field, Input } from "../ui/field";
import { PageHeader } from "../ui/page-header";
import {
  MAX_PROFILE_TEXT_LENGTH,
  parseWorkerProfileForm,
  type WorkerProfileErrorCode,
  type WorkerProfileField,
} from "../worker/profile-form";

/** loader 下发的当前资料：字符串形态（radiusKm 也是），组件直接回填。 */
type ProfileValues = {
  homeSuburb: string;
  homeCity: string;
  radiusKm: string;
  categoryIds: string[];
  equipment: string[];
};

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const repo = getServerRepository();
  // tierForWorker 内部也会读 listTierRules；并发上限要按当前档规则另算
  // （tierProgress），多读一份四行的配置表代价可忽略。
  const [profile, categories, assessment, tierRules] = await Promise.all([
    repo.getWorkerProfile(user.id),
    repo.listCategories(),
    tierForWorker(repo, user.id, new Date()),
    repo.listTierRules(),
  ]);
  const values: ProfileValues = {
    homeSuburb: profile?.homeSuburb ?? "",
    homeCity: profile?.homeCity ?? "",
    radiusKm: profile === undefined ? "" : String(profile.radiusKm),
    categoryIds: profile?.categoryIds ?? [],
    equipment: profile?.equipment ?? [],
  };
  return {
    lang,
    tier: tierProgress(assessment, tierRules),
    profile: values,
    // 只把启用的 Category 给表单：停用的不渲染复选框，已存 id 自然不勾
    // （票面）。显示名在服务端拼好（同 operator.categories）。
    categories: categories
      .filter((category) => category.active)
      .map((category) => ({
        id: category.id,
        name: categoryDisplayName(lang, category),
      })),
  };
}

export async function action({ request }: Route.ActionArgs) {
  // 跨站 POST 不能写库：先挡来源再读请求体。403 要 throw 交给 root
  // ErrorBoundary：return 裸 Response 会变成 actionData（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "worker");
  const repo = getServerRepository();
  const form = await readFormData(request);
  // 解析用全部 Category（含停用）：停用 id 与未知 id 同样落 invalid。
  const parsed = await parseWorkerProfileForm(form, await repo.listCategories());
  if (!parsed.ok) {
    return data(
      { errors: parsed.errors, values: parsed.values },
      { status: 400 },
    );
  }
  await repo.saveWorkerProfile({ userId: user.id, ...parsed.value });
  // 成功后框架默认重验证 loader，页面回到新资料并显示 saved 提示。
  return data({ saved: true });
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "worker.me.metaTitle") }];
}

export default function WorkerMePage() {
  const { lang, tier, profile, categories } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";

  // action 的两种结果先收窄：400（errors + values）回填用户输入；首次
  // 进入 / 保存成功后用 loader 的当前资料（成功后 loader 重验证，值与刚
  // 保存的一致）。
  const failure =
    actionData !== undefined && "errors" in actionData ? actionData : undefined;
  const saved = actionData !== undefined && "saved" in actionData;
  const filled: ProfileValues = failure?.values ?? profile;
  const errors: Partial<Record<WorkerProfileField, WorkerProfileErrorCode>> =
    failure?.errors ?? {};
  const errorFor = (field: WorkerProfileField): string | undefined => {
    const code = errors[field];
    return code === undefined ? undefined : t(lang, `worker.me.error.${code}`);
  };
  const categoryError = errorFor("categoryIds");
  const equipmentError = errorFor("equipment");

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "worker.me.title")}
        description={t(lang, "worker.me.description")}
      />
      {/* Tier 卡片是只读展示，不进下面的表单（#489）。 */}
      <TierCard lang={lang} tier={tier} />
      <Form method="post">
        <div className="flex flex-col gap-6">
          <Card>
            <CardTitle>{t(lang, "worker.me.section.serviceArea")}</CardTitle>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Field
                label={t(lang, "worker.me.field.homeSuburb")}
                error={errorFor("homeSuburb")}
              >
                {(control) => (
                  <Input
                    {...control}
                    name="homeSuburb"
                    autoComplete="off"
                    maxLength={MAX_PROFILE_TEXT_LENGTH}
                    defaultValue={filled.homeSuburb}
                  />
                )}
              </Field>
              <Field
                label={t(lang, "worker.me.field.homeCity")}
                error={errorFor("homeCity")}
              >
                {(control) => (
                  <Input
                    {...control}
                    name="homeCity"
                    autoComplete="off"
                    maxLength={MAX_PROFILE_TEXT_LENGTH}
                    defaultValue={filled.homeCity}
                  />
                )}
              </Field>
              <Field
                label={t(lang, "worker.me.field.radiusKm")}
                help={t(lang, "worker.me.field.radiusKmHelp")}
                error={errorFor("radiusKm")}
              >
                {(control) => (
                  <Input
                    {...control}
                    name="radiusKm"
                    inputMode="numeric"
                    maxLength={3}
                    defaultValue={filled.radiusKm}
                  />
                )}
              </Field>
            </div>
          </Card>
          {/* 多选复选框组（写法同 requester.jobs.new 的 Equipment 组，
              #383）：一项不勾也合法（没资料的 Worker 看不到任何 Job 是已知
              行为）；legend 用 sr-only，区块标题已在 CardTitle。 */}
          <Card>
            <CardTitle>{t(lang, "worker.me.section.categories")}</CardTitle>
            <fieldset className="mt-4">
              <legend className="sr-only">
                {t(lang, "worker.me.section.categories")}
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
                      defaultChecked={filled.categoryIds.includes(category.id)}
                      className="size-4 accent-primary"
                    />
                    {category.name}
                  </label>
                ))}
              </div>
              {categoryError !== undefined && (
                <p className="mt-1.5 text-[13px] text-destructive">
                  {categoryError}
                </p>
              )}
            </fieldset>
          </Card>
          <Card>
            <CardTitle>{t(lang, "worker.me.section.equipment")}</CardTitle>
            <fieldset className="mt-4">
              <legend className="sr-only">
                {t(lang, "worker.me.section.equipment")}
              </legend>
              <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-x-6">
                {EQUIPMENT_IDS.map((id) => (
                  <label
                    key={id}
                    className="flex min-h-11 items-center gap-2 text-sm"
                  >
                    <input
                      type="checkbox"
                      name="equipment"
                      value={id}
                      defaultChecked={filled.equipment.includes(id)}
                      className="size-4 accent-primary"
                    />
                    {t(lang, `common.equipment.${id}`)}
                  </label>
                ))}
              </div>
              {equipmentError !== undefined && (
                <p className="mt-1.5 text-[13px] text-destructive">
                  {equipmentError}
                </p>
              )}
            </fieldset>
          </Card>
          <div className="flex items-center gap-3">
            <Button
              type="submit"
              loading={submitting}
              loadingLabel={t(lang, "worker.me.saving")}
            >
              {t(lang, "worker.me.save")}
            </Button>
            {saved && (
              <p role="status" className="text-sm text-muted-foreground">
                {t(lang, "worker.me.saved")}
              </p>
            )}
          </div>
        </div>
      </Form>
    </div>
  );
}

/** Tier 卡片的一行统计：标签在上、数值在下（#489）。 */
function TierStat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="mt-1 font-medium tabular-nums">{value}</dd>
    </div>
  );
}

/**
 * 只读的 Tier 卡片（#489）：当前档、统计与并发上限；有下一档时列出缺口
 * （还差的单数、平均分门槛、Credential），已是最高档则显示已达最高档。
 * 数字与文案分开渲染（t 不支持插值，写法同 warranty 的「数值 + 单位」）；
 * 平均分与门槛按一位小数显示（对齐 numeric(2,1)）。
 */
function TierCard({ lang, tier }: { lang: Lang; tier: TierProgress }) {
  const average =
    tier.stats.averageRating === null
      ? t(lang, "worker.me.tier.noRating")
      : tier.stats.averageRating.toFixed(1);
  const next = tier.next;
  return (
    <Card>
      <CardTitle>{t(lang, "worker.me.tier.section")}</CardTitle>
      <dl className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <TierStat
          label={t(lang, "worker.me.tier.current")}
          value={t(lang, `worker.me.tier.${tier.tier}`)}
        />
        <TierStat
          label={t(lang, "worker.me.tier.completedJobs")}
          value={String(tier.stats.completedJobs)}
        />
        <TierStat label={t(lang, "worker.me.tier.averageRating")} value={average} />
        <TierStat
          label={t(lang, "worker.me.tier.ratingCount")}
          value={String(tier.stats.ratingCount)}
        />
        <TierStat
          label={t(lang, "worker.me.tier.maxConcurrent")}
          value={String(tier.maxConcurrent)}
        />
      </dl>
      {next === undefined ? (
        <p className="mt-4 text-sm text-muted-foreground">
          {t(lang, "worker.me.tier.reachedTop")}
        </p>
      ) : (
        <div className="mt-4 border-t border-border pt-4">
          <p className="text-sm font-medium">
            {t(lang, "worker.me.tier.next")}
            {t(lang, "common.punct.colon")}
            {t(lang, `worker.me.tier.${next.tier}`)}
          </p>
          <ul className="mt-2 flex flex-col gap-1 text-sm text-muted-foreground">
            {next.jobsShort > 0 && (
              <li>
                {t(lang, "worker.me.tier.jobsShortBefore")}{" "}
                <span className="tabular-nums">{next.jobsShort}</span>{" "}
                {t(lang, "worker.me.tier.jobsShortAfter")}
              </li>
            )}
            {next.minAverageRating !== null && !next.ratingMet && (
              <li>
                {t(lang, "worker.me.tier.minAverageRating")}{" "}
                <span className="tabular-nums">
                  {next.minAverageRating.toFixed(1)}
                </span>
              </li>
            )}
            {next.requiresCredential && (
              <li>{t(lang, "worker.me.tier.requiresCredential")}</li>
            )}
          </ul>
        </div>
      )}
    </Card>
  );
}
