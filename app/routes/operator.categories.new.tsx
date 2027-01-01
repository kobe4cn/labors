// Category 新增页（#364，运营后台 4/5）：Operator（普通运营和财务都
// 放行，同编辑页 / ADR 0006）填写 id（key）、各语言名称（en / zh-CN
// 至少一种）和与编辑页相同的参数，提交后 createCategory（#363）建一个
// 启用的类目，sortOrder 排在现有类目最后，新类目马上能被选中发布。
// Service Fee 只有财务能设（#2937，照编辑页 #2935 / ADR 0033 第 7 条）：
// 财务用「跟随全局 / 自定义 / 不收」三档单选（#3426 补「不收」，存储沿用
// 单独设置 0/0 不带跟随标记），新建默认跟随全局；普通运营只读当前全局
// 费率、新建的一律跟随全局，提交带任何费率字段（含 feeMode=off）一律
// 403、不建行（#3480，照编辑页 #3045 收紧——#2937 的「整体忽略、302」
// 作废，不能只靠前端不渲染输入框）。
// 不可信输入由 parseNewCategoryForm 在应用层逐类拦截（400 落字段）：
// categories 表只有证据类型一条 CHECK，非法字段必须挡在 createCategory
// 之前，不能冒成 5xx（#369 评审）；id 重复由 createCategory 返回
// duplicate-id，映射成 400 + errors.id = "duplicate"，不覆盖已有行。
import { data, Form, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import { useState } from "react";
import type { Route } from "./+types/operator.categories.new";

import { requireOperator } from "../auth/session.server";
import type { AuditAction, AuditEntry } from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import { effectiveFeeRates } from "../core/fee-rates";
import type { User } from "../core/ports";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { formResultOf } from "../form-result";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import type { Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { formatServiceFeeRate } from "../i18n/service-fee-format";
import {
  hasAnyFeeField,
  type CategoryErrorCode,
  type CategoryField,
} from "../operator/category-form";
import { feeRateOutOfRangeText } from "../operator/category-fee-error";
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
  // 不传 permission：维护 Category 不区分普通运营 / 财务（ADR 0006），
  // 但 Service Fee 只有财务能设（#2937，ADR 0033 第 7 条）；未设权限的
  // Operator 按普通运营对待。全局费率读取时解析、不缓存（Web 多实例约定）。
  const user = await requireOperator(request);
  const globalServiceFee = effectiveFeeRates(
    await getServerRepository().listFeeRateSchedules(),
    new Date(),
  ).serviceFee;
  return {
    lang: await getLang(request),
    isFinance: user.operatorPermission === "finance",
    globalServiceFee,
  };
}

/**
 * 配置写操作的一条审计条目（#3103，ADR 0027）：操作人是当前 Operator，
 * 主体为空（配置类没有数据主体）、平台范围、无理由；只记对象 id，不
 * 复制配置数值（写法照 operator.credential-types.tsx 的 configEntry）。
 */
function categoryEntry(operator: User, action: AuditAction, id: string): AuditEntry {
  return {
    actor: { kind: "user", userId: operator.id },
    action,
    subject: null,
    object: { type: "category", id },
    scopeOrganizationId: null,
    reason: null,
  };
}

export async function action({ request }: Route.ActionArgs) {
  // 先挡来源再动库。403 要 throw 交给 ErrorBoundary：return 裸 Response
  // 会变成 actionData（空 body 解析成 ""），组件取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  // 不传 permission：两档 Operator 都能新建 Category（ADR 0006），但
  // Service Fee 只有财务能设（#2937，ADR 0033 第 7 条）。普通运营提交
  // 带任何费率字段一律 403、不建行（#3480，见下面检查处）。
  const user = await requireOperator(request);
  const isFinance = user.operatorPermission === "finance";
  const repo = getServerRepository();
  // 跟随全局的占位费率用全局当前值（读取时解析）；publishJob 的快照
  // 目前还读 serviceFeeRate 列，所以普通运营建出的行也带这个值。
  const globalServiceFee = effectiveFeeRates(
    await repo.listFeeRateSchedules(),
    new Date(),
  ).serviceFee;
  const form = await readFormData(request);
  // 权限口径与编辑页一致（#3480，Owner 2026-12-29 确认，收紧 #2937 的
  // 「整体忽略」）：非财务提交带任何费率字段（含 feeMode=off）一律 403、
  // 什么都不建——不是静默忽略。检查在解析之前：越界 / 脏值也 403 不落
  // 400；页面上普通运营本来就不渲染费率输入框，带上就是伪造提交。
  if (!isFinance && hasAnyFeeField(form)) {
    throw data(null, { status: 403 });
  }
  // 走到解析的非财务提交已不带费率键（页面本来就不渲染，带键已被上面
  // 403）：按跟随全局新建，占位费率用全局当前值。
  const parsed = parseNewCategoryForm(
    form,
    isFinance
      ? { handling: "finance", existingFee: globalServiceFee }
      : {
          handling: "ignore",
          existingFee: globalServiceFee,
          existingFollowsGlobal: true,
        },
  );
  if (!parsed.ok) {
    return data({ errors: parsed.errors, values: parsed.values }, { status: 400 });
  }
  // 排在现有类目最后：listCategories 含停用的全部类目（sortOrder 不因
  // 停用让位），列表为空时取 1。并发新增可能拿到相同 sortOrder——列表
  // 以 id 作第二排序键，不会出错，作为已知限制不处理（票 Watch out）。
  const all = await repo.listCategories();
  const sortOrder = all.reduce((max, c) => Math.max(max, c.sortOrder), 0) + 1;
  // 审计（#3103，ADR 0027）：创建与审计行同一事务落库（PG 的 runAudited
  // 走环境事务）；duplicate-id 返回 {ok:false} 时回调给 []，不写审计
  // （已有行没动，不算配置变更）。审计只记新 id，不复制配置数值。
  const created = await getServerAuditLog().runAudited(
    (r) =>
      r.ok ? [categoryEntry(user, "category.create", parsed.id)] : [],
    () =>
      repo.createCategory({
        ...parsed.params,
        id: parsed.id,
        sortOrder,
        active: true,
        names: parsed.names,
        // 只在 true 时带键（#2937）：财务选「单独设置」不带，普通运营与
        // 财务选「跟随全局」带 true——saveCategory / createCategory 整体
        // 覆盖语义下漏带会被当成「单独设置」。
        ...(parsed.feeFollowsGlobal === true ? { feeFollowsGlobal: true } : {}),
      }),
  );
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

/**
 * 参数字段（复用编辑页那套错误码）的报错文案：费率字段超出上限时写明上限
 * （#3809，与编辑页共用一份映射），其余按错误码取编辑页的通用文案；错误码
 * 不在已知几种里时（actionData 运行时可能是脏值）退回 invalid 的文案。
 * 导出给测试直接调：费率输入框只在财务点「自定义」单选后出现，是组件状态，
 * SSR 渲染测试到不了那两个输入框。
 */
export function categoryParamErrorText(
  lang: Lang,
  field: CategoryField,
  code: NewCategoryErrorCode | undefined,
): string | undefined {
  if (code === undefined) {
    return undefined;
  }
  // 格式错误（invalid）与上限无关，不走这里，仍是下面的通用文案。
  const feeOutOfRange =
    code === "outOfRange"
      ? feeRateOutOfRangeText(lang, field, code)
      : undefined;
  if (feeOutOfRange !== undefined) {
    return feeOutOfRange;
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
}

export default function OperatorCategoryNewPage() {
  const { lang, isFinance, globalServiceFee } =
    useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";

  // Service Fee 单选（#2937，照编辑页 #2935 / #3426 三态）：新建一律默认
  // 「跟随全局」。400 后组件不重挂，用户选中的模式与输入框内容都不丢，
  // 不用从 actionData 回填。
  const [feeMode, setFeeMode] = useState<"global" | "custom" | "off">("global");

  // actionData 只认对象：非对象值（如裸 Response 解析出的 ""）当作没有。
  const formResult = formResultOf(actionData);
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
  const errorForParam = (field: CategoryField): string | undefined =>
    categoryParamErrorText(lang, field, errors[field]);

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
              {/* Service Fee 区块（#2937，ADR 0033 第 7 条）：照编辑页
                  #2935 / #3426 收紧，跨两列。费率只有财务能设——单选
                  「跟随全局 / 自定义 / 不收」（不收存单独设置 0/0，不加
                  迁移），新建默认跟随全局，选自定义才显示比例和固定额
                  输入框，off 没有输入框也没有全局提示；普通运营只读当前
                  生效的全局 Service Fee（新建的一律跟随全局），区块里没有
                  输入框，提交带费率字段由 action 403（#3480）。 */}
              <div className="min-w-0 sm:col-span-2">
                <p className="mb-1.5 block text-sm font-medium">
                  {t(lang, "operator.categoryEdit.field.serviceFee")}
                </p>
                {isFinance ? (
                  <div className="flex flex-col gap-1">
                    <label className="flex min-h-11 items-center gap-2 text-sm">
                      <input
                        type="radio"
                        name="feeMode"
                        value="global"
                        checked={feeMode === "global"}
                        onChange={() => setFeeMode("global")}
                        className="size-4 accent-primary"
                      />
                      {t(lang, "operator.categoryEdit.feeMode.global")}
                    </label>
                    <label className="flex min-h-11 items-center gap-2 text-sm">
                      <input
                        type="radio"
                        name="feeMode"
                        value="custom"
                        checked={feeMode === "custom"}
                        onChange={() => setFeeMode("custom")}
                        className="size-4 accent-primary"
                      />
                      {t(lang, "operator.categoryEdit.feeMode.custom")}
                    </label>
                    <label className="flex min-h-11 items-center gap-2 text-sm">
                      <input
                        type="radio"
                        name="feeMode"
                        value="off"
                        checked={feeMode === "off"}
                        onChange={() => setFeeMode("off")}
                        className="size-4 accent-primary"
                      />
                      {t(lang, "operator.categoryEdit.feeMode.off")}
                    </label>
                    {feeMode === "global" && (
                      <p className="text-[13px] text-muted-foreground">
                        {t(lang, "operator.categoryEdit.feeMode.globalRatePrefix")}
                        {formatServiceFeeRate(globalServiceFee, lang)}
                      </p>
                    )}
                    {/* off（#3426 不收）没有输入框也没有全局提示——照
                        支付手续费 off；费率输入框只在自定义模式出现，
                        服务端对 off 也不读它们。 */}
                    {feeMode === "custom" && (
                      <div className="grid gap-4 sm:grid-cols-2">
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
                      </div>
                    )}
                    {errorForParam("feeMode") !== undefined && (
                      <p aria-live="polite" className="text-[13px] text-destructive">
                        {errorForParam("feeMode")}
                      </p>
                    )}
                  </div>
                ) : (
                  <p className="min-h-11 text-sm">
                    {t(lang, "operator.categoryEdit.feeReadonly.followsGlobal")}
                    {formatServiceFeeRate(globalServiceFee, lang)}
                  </p>
                )}
              </div>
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
