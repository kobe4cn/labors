// Category 编辑页（#180，运营后台 2/3）：Operator（普通运营和财务都放行）
// 修改 Call-out Fee、最少照片、Price Guide、质保期与证据类型（#2545 起含
// No-show 宽限分钟数）。Service Fee 费率只有财务能改（#2935，ADR 0033
// 第 7 条）：财务用「跟随全局 / 单独设置」单选，普通运营只读，其提交的
// 费率字段（含 feeMode 切换）由 parseCategoryForm 在服务端整体忽略——
// 不能只靠前端隐藏。修掉重置 bug：saveCategory 整对象覆盖，feeFollowsGlobal
// 不带键就会把「跟随全局」保存成「单独设置」，费率部分必须每次显式写回。
// 修改只影响之后发布的 Job——已发布 Job 的快照在发布时写入，
// 这里只 saveCategory，不回写旧 Job（快照端到端由 #265 验收）。
// #337 起同页停用 / 重新启用：停用后不能再选来发布新 Job（Core 拒绝、
// 发布页下拉过滤），已有 Job 不受影响。
// #719 起同页设置接单所需 Credential：下拉列出「不要求」和启用中的
// Credential 类型；列没有外键和 CHECK（drizzle/0035），提交值由
// parseRequiredCredential 在应用层校验（400 固定文案，不带回原文）。
// 不可信输入由 parseCategoryForm 在应用层逐类拦截（400 落字段），非法
// evidenceType 不会落到 categories 表 CHECK 约束的 23514 变 5xx。
import { data, Form, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import { useState } from "react";
import type { Route } from "./+types/operator.categories.$categoryId";

import { requireOperator } from "../auth/session.server";
import type { AuditAction, AuditEntry } from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import { effectivePaymentFeeRateOf } from "../core/category";
import { diffCategoryFees } from "../core/category-fee-changes";
import { effectiveFeeRates } from "../core/fee-rates";
import { noShowGraceMinutesOf } from "../core/no-show";
import type {
  CategoryFeeField,
  CategoryFeeValue,
  User,
} from "../core/ports";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { formResultOf } from "../form-result";
import { rejectCrossSitePost } from "../http.server";
import { categoryDisplayName, t } from "../i18n";
import type { Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { bpsToInput, centsToInput } from "../i18n/money";
import { formatServiceFeeRate } from "../i18n/service-fee-format";
import { parseRequiredCredential } from "../operator/category-credential";
import {
  categoryFormValues,
  hasAnyFeeField,
  parseCategoryForm,
  type CategoryErrorCode,
  type CategoryField,
  type CategoryPaymentFeeField,
} from "../operator/category-form";
import { feeRateOutOfRangeText } from "../operator/category-fee-error";
import { loadUserNames } from "../operator/user-names";
import { labelOrShortId } from "../operator/short-id";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { DataTable } from "../ui/data-table";
import { Field, Input, Select } from "../ui/field";
import { MoneyInput } from "../ui/money-input";
import { PageHeader } from "../ui/page-header";

/**
 * 费率修改记录的展示行（#3054，ADR 0033）：时间、项目、旧值 → 新值、
 * 操作人都在 loader 里格式化成串下发（展示值下发，同费率排期表
 * viewRow 的口径——页面与日志只显示名字与展示值，不透出内部 id）。
 */
type FeeChangeViewRow = {
  seq: number;
  at: string;
  field: string;
  change: string;
  operator: string;
};

/**
 * 一个费率值的展示串（#3054）：off 整句、custom 前缀 + 费率、global 跟随。
 * 服务费的 custom 0/0 例外（#3480）：那是 #3426「不收」档的存储形态
 * （方案 A，不加迁移），按值判出显示成「不收」，与编辑页回显同一口径；
 * category_fee_changes 只追加，#3478 之后已有的 custom 0/0 旧行也走这里。
 * 支付手续费的 0/0 是真实费率（custom 设 0 也是「自定义 0%」），不受影响。
 * off 按 field 区分长短叫法（#3724，#3658 的决定）：服务费 off 显示短
 * 叫法（#3426 的「不收」档，防御分支——normalizeServiceFee 不产生 off，
 * 但历史脏行仍可能带）；支付手续费 off 是「不收，平台承担」，长叫法。
 * 导出供渲染测试直接单测长短叫法的区分。
 */
export function feeChangeValueText(
  lang: Lang,
  field: CategoryFeeField,
  value: CategoryFeeValue,
): string {
  if (
    field === "service_fee" &&
    value.mode === "custom" &&
    value.bps === 0 &&
    value.fixed === 0
  ) {
    return t(lang, "operator.categoryEdit.feeMode.off");
  }
  switch (value.mode) {
    case "off":
      return t(
        lang,
        field === "service_fee"
          ? "operator.categoryEdit.feeMode.off"
          : "operator.categoryEdit.feeHistory.value.off",
      );
    case "custom":
      return `${t(lang, "operator.categoryEdit.feeHistory.value.customPrefix")}${formatServiceFeeRate(
        { bps: value.bps ?? 0, fixed: value.fixed ?? 0 },
        lang,
      )}`;
    default:
      return t(lang, "operator.categoryEdit.feeHistory.value.global");
  }
}

/**
 * 一个 Category 的费率修改记录展示行（#3054）：按 seq 倒序（最新的在
 * 最上）——存储层按 seq 升序返回，同刻并列时只有 seq 能分先后，不能
 * 按 at 排。操作人名字一次批量取（0 条也照常调用，调用表不随记录
 * 条数变，#1396 先例）。
 */
async function feeChangeRows(
  repo: ReturnType<typeof getServerRepository>,
  categoryId: string,
  lang: Lang,
): Promise<FeeChangeViewRow[]> {
  const changes = await repo.listCategoryFeeChanges(categoryId);
  const nameOf = await loadUserNames(
    repo,
    changes.map((change) => change.operatorId),
    lang,
  );
  const fieldText = (field: CategoryFeeField): string =>
    t(
      lang,
      field === "service_fee"
        ? "operator.categoryEdit.field.serviceFee"
        : "operator.categoryEdit.field.paymentFee",
    );
  return [...changes]
    .sort((a, b) => b.seq - a.seq)
    .map((change) => ({
      seq: change.seq,
      at: formatDateTime(change.at, lang),
      field: fieldText(change.field),
      change: `${feeChangeValueText(lang, change.field, change.oldValue)} → ${feeChangeValueText(
        lang,
        change.field,
        change.newValue,
      )}`,
      // 没设 displayName 的操作人（名字回落成 id 本身）显缩短 id（#3306）。
      operator: labelOrShortId(nameOf(change.operatorId), change.operatorId),
    }));
}

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireOperator(request);
  const lang = await getLang(request);
  const repo = getServerRepository();
  const category = await repo.getCategory(params.categoryId);
  if (category === undefined) {
    throw data(null, { status: 404 });
  }
  // 费率区块（#2935 / #3045，ADR 0033 第 7 条）：只有财务（operatorPermission）
  // 能改；未设权限的 Operator 按普通运营对待（ADR 0006）。跟随全局时
  // 展示的是当前生效的全局费率（读取时解析，不缓存——Web 多实例约定），
  // 库里的列值只是单独设置时的回填值。整份生效费率保留：平台服务费与
  // 支付手续费两个区块都要用当前全局值。
  const isFinance = user.operatorPermission === "finance";
  const feeFollowsGlobal = category.feeFollowsGlobal === true;
  // 服务费模式三态（#3426）：off 按 decided 口径从值判出——单独设置且
  // bps / fixed 都是 0 判为「不收」（不加迁移，存储不变；计费口径不变，
  // 代价是手填「自定义 0% + 0c」也回显成「不收」，两者收费完全相同）。
  let serviceFeeMode: "global" | "custom" | "off" = "custom";
  if (feeFollowsGlobal) {
    serviceFeeMode = "global";
  } else if (
    category.serviceFeeRate.bps === 0 &&
    category.serviceFeeRate.fixed === 0
  ) {
    serviceFeeMode = "off";
  }
  const rates = effectiveFeeRates(await repo.listFeeRateSchedules(), new Date());
  // 支付手续费（#3045）：没键 = 跟随全局（与 feeFollowsGlobal 方向相反），
  // 生效值按覆盖模式读取时解析（off 0/0、custom 用自己的费率）。
  const paymentFeeMode = category.paymentFeeMode ?? "global";
  const effectivePaymentFee = effectivePaymentFeeRateOf(category, rates);
  // 每次请求现查类型表，不做模块级缓存（Web 多实例约定）。启用中的全部
  // 列出；当前值引用的类型已停用时也列出（active: false），下拉预选它并
  // 标「（已停用）」——改别的参数一保存不会悄悄清掉接单门槛（#719
  // decided 第 2 条）。listCredentialTypes 已按 sortOrder、id 排好序。
  // 名称按界面语言取 names（类型名存库不走 i18n 字典，先例
  // requester.jobs.new，ADR 0008）。
  const credentialTypes = (await repo.listCredentialTypes())
    .filter((type) => type.active || type.id === category.requiredCredential)
    .map((type) => ({
      id: type.id,
      name: type.names[lang === "en" ? "en" : "zh-CN"],
      active: type.active,
    }));
  // 费率修改记录（#3054，ADR 0033）：只财务可见（口径同费率排期表——
  // 只 finance 可进），普通运营不查也不下发，页面不渲染这一节；不是
  // 只靠前端隐藏。
  const feeChanges = isFinance
    ? await feeChangeRows(repo, category.id, lang)
    : undefined;
  return {
    lang,
    id: category.id,
    // 标题的显示名称走集中回退（#362 / ADR 0008），meta 仍只用固定文案键。
    name: categoryDisplayName(lang, category),
    active: category.active,
    isFinance,
    feeFollowsGlobal,
    globalServiceFee: rates.serviceFee,
    // 支付手续费区块（#3045）：财务单选旁提示当前全局值；普通运营只读
    // 文案与输入框回填用生效值。
    globalPaymentFee: rates.paymentFee,
    paymentFeeMode,
    effectivePaymentFee,
    // 普通运营只读展示用：跟随全局时展示 globalServiceFee，单独设置时
    // 展示库里这份费率。
    categoryServiceFee: category.serviceFeeRate,
    // 「不要求」用空串表示；不放进 values——那套 Record 按 CategoryField
    // 键，新建页复用（#364），本票不给它加键。
    requiredCredential: category.requiredCredential ?? "",
    credentialTypes,
    // 费率修改记录（#3054）：只财务的数据带这个键（普通运营不带键，
    // 页面按键存在与否渲染）。
    ...(feeChanges === undefined ? {} : { feeChanges }),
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
      // feeMode 回填当前模式（#2935，#3426 起三态：global / custom / off）；
      // feePercent / feeFixed 是库里的单独费率——财务切到「自定义」时输入
      // 框回填它（保存即可固化为自定义），跟随全局时展示用的是
      // globalServiceFee，不是这两个值。
      feeMode: serviceFeeMode,
      feePercent: bpsToInput(category.serviceFeeRate.bps),
      feeFixed: centsToInput(category.serviceFeeRate.fixed),
      // 支付手续费（#3045）照同一规则：单选回填当前模式；两个输入框回填
      // 生效值——跟随全局时库里没有费率可回填，以当前生效的全局值为起点
      // （财务切「自定义」直接保存即固化），关闭时 0/0。
      paymentFeeMode,
      paymentFeePercent: bpsToInput(effectivePaymentFee.bps),
      paymentFeeFixed: centsToInput(effectivePaymentFee.fixed),
      evidenceType: category.evidenceType,
      noShowGraceMinutes: String(noShowGraceMinutesOf(category)),
    } satisfies Record<CategoryField | CategoryPaymentFeeField, string>,
  };
}

/**
 * 配置写操作的一条审计条目（#3103，ADR 0027）：操作人是当前 Operator，
 * 主体为空（配置类没有数据主体）、平台范围、无理由；只记对象 id，不
 * 复制配置数值（写法照 operator.credential-types.tsx 的 configEntry）。
 */
function categoryEntry(
  operator: User,
  action: AuditAction,
  id: string,
): AuditEntry {
  return {
    actor: { kind: "user", userId: operator.id },
    action,
    subject: null,
    object: { type: "category", id },
    scopeOrganizationId: null,
    reason: null,
  };
}

export async function action({ request, params }: Route.ActionArgs) {
  // 先挡来源再动库。403 要 throw 交给 ErrorBoundary：return 裸 Response
  // 会变成 actionData（空 body 解析成 ""），组件取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  // 不传 permission：普通运营和财务都能维护 Category 参数（ADR 0006），
  // 但 Service Fee 费率只有财务能改（#2935，ADR 0033 第 7 条）；未设
  // 权限的 Operator 按普通运营对待。
  const user = await requireOperator(request);
  const isFinance = user.operatorPermission === "finance";
  const repo = getServerRepository();
  const existing = await repo.getCategory(params.categoryId);
  if (existing === undefined) {
    throw data(null, { status: 404 });
  }
  const form = await readFormData(request);
  // 支付手续费与 Service Fee 同一权限口径（#3045，Owner 2026-12-26 确认，
  // 收紧 #2935 的「忽略费率字段照存」）：非财务提交带任何费率字段一律
  // 403、什么都不写——不是静默忽略，忽略会训练调用方以为字段生效。
  // intent（停用 / 启用）表单只带 intent 键，不受影响。
  if (!isFinance && hasAnyFeeField(form)) {
    throw data(null, { status: 403 });
  }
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
    // 审计（#3103，ADR 0027）：停用 / 启用与写库同一事务，各记一条；
    // 只记对象 id，不复制参数值。intent 非法的 400 在上面就 return 了。
    await getServerAuditLog().runAudited(
      [
        categoryEntry(
          user,
          intent === "activate" ? "category.activate" : "category.deactivate",
          existing.id,
        ),
      ],
      () =>
        repo.saveCategory({
          ...existing,
          active: intent === "activate",
        }),
    );
    return redirect("/operator/categories");
  }
  // 接单所需 Credential（#719）：页面下拉每次都会提交，旧表单 / 脚本缺
  // 这个字段时保留旧值（decided 第 1 条）；同名字段提交多个值时把整个
  // 数组传进去，typeof 关卡拒绝（nonStrings 的「只有一个合法值的数组」）。
  const submitted = form.getAll("requiredCredential");
  let parsedCredential: { ok: true; value: string | undefined } | { ok: false };
  if (submitted.length === 0) {
    parsedCredential = { ok: true, value: existing.requiredCredential };
  } else {
    // 合法集合 = 启用中的类型 id，加上当前已存的值（引用的类型已停用时
    // 允许原样保留，decided 第 2 条；换成别的停用类型仍被拒）。
    const activeIds = new Set(
      (await repo.listCredentialTypes())
        .filter((type) => type.active || type.id === existing.requiredCredential)
        .map((type) => type.id),
    );
    parsedCredential = parseRequiredCredential(
      submitted.length === 1 ? submitted[0] : submitted,
      activeIds,
    );
  }
  // 费率区块（#2935 / #3045）：财务按 feeMode / paymentFeeMode 单选解析
  // （服务费：global 保留库里费率并带跟随标记、custom 用新费率、off 写
  // 0/0 不带跟随标记；支付手续费：global 不带模式键、custom 费率与模式
  // 成对、off 只带模式键）；
  // 普通运营已被上面的 403 挡住（带任何费率字段），走到这里的普通运营
  // 表单不带费率键，按库里现值写回，其余字段照常保存。
  const parsed = parseCategoryForm(form, {
    handling: isFinance ? "finance" : "ignore",
    existingFee: existing.serviceFeeRate,
    ...(existing.feeFollowsGlobal === true
      ? { existingFollowsGlobal: true }
      : {}),
    // 支付手续费（#3045）：没键（编辑页旧表单 / 不带区块的提交）按库里
    // 现值写回——saveCategory 整对象覆盖，漏带会把自定义费率清掉。
    ...(existing.paymentFeeMode === undefined
      ? {}
      : { existingPaymentFeeMode: existing.paymentFeeMode }),
    ...(existing.paymentFeeRate === undefined
      ? {}
      : { existingPaymentFeeRate: existing.paymentFeeRate }),
  });
  if (!parsed.ok || !parsedCredential.ok) {
    // parsed.ok 时回填表单原文，但没被读、没被校验的费率字段（财务选
    // 「跟随全局」或「不收」（#3426，off 同样不渲染输入框）时的两组
    // 输入框）不回显原文。
    const echoed = parsed.ok ? categoryFormValues(form) : parsed.values;
    if (parsed.ok && (!isFinance || echoed.feeMode !== "custom")) {
      echoed.feePercent = "";
      echoed.feeFixed = "";
      if (!isFinance) echoed.feeMode = "";
    }
    if (parsed.ok && (!isFinance || echoed.paymentFeeMode !== "custom")) {
      echoed.paymentFeePercent = "";
      echoed.paymentFeeFixed = "";
      if (!isFinance) echoed.paymentFeeMode = "";
    }
    // 任一字段非法都不保存（包括 Credential 合法而参数非法的反向组合）；
    // Credential 的 400 用固定文案，回填值不带提交原文（防 XSS），下拉
    // 回到当前已存的值（组件读 loader 的 requiredCredential）。
    return data(
      {
        errors: parsed.ok ? {} : parsed.errors,
        values: echoed,
        requiredCredentialError: parsedCredential.ok ? undefined : true,
      },
      { status: 400 },
    );
  }
  // 不用 { ...existing, ...parsed.params }：Price Guide 清空时 params 不带
  // priceGuide 键，展开会把旧区间留下。id / sortOrder / active 不从表单读。
  // names 不在表单里：带上已有的值，否则保存会把库里的名称写成空（#362）。
  // requiredCredential 值 undefined（「不要求」）时不带键——saveCategory
  // 整体覆盖，正好把存量清掉。feeFollowsGlobal 同理只在 true 时带键
  // （#2935）：不带键 = 单独设置，漏带就会把「跟随全局」保存成单独设置。
  const next = {
    ...parsed.params,
    id: existing.id,
    sortOrder: existing.sortOrder,
    active: existing.active,
    ...(existing.names === undefined ? {} : { names: existing.names }),
    ...(parsedCredential.value === undefined
      ? {}
      : { requiredCredential: parsedCredential.value }),
    ...(parsed.feeFollowsGlobal === true ? { feeFollowsGlobal: true } : {}),
    // 支付手续费（#3045）：带键才覆盖——「跟随全局」不带 paymentFeeMode
    // 键（列语义：没键 = 跟随全局），custom 同时带费率，off 只带模式键；
    // 普通运营路径由 parse 的 existing 回带防重置。
    ...(parsed.paymentFeeMode === undefined
      ? {}
      : { paymentFeeMode: parsed.paymentFeeMode }),
    ...(parsed.paymentFeeRate === undefined
      ? {}
      : { paymentFeeRate: parsed.paymentFeeRate }),
  };
  // 费率修改记录（#3054，ADR 0033）：保存前后的 Category 在这里比对，
  // 与保存同一事务落行（changes 为空时等同 saveCategory）；普通运营已被
  // 上面的 403 挡住（费率字段一律 403），走到这里的保存只有财务可能带
  // 费率变化。停用 / 启用分支不动——只记费率变更。
  const feeChanges = diffCategoryFees(existing, next, user.id);
  // 审计（#3103，ADR 0027）：编辑保存与费率修改记录（#3054）同一事务落
  // 行，审计再同事务记一条 category.update——saveCategoryWithFeeChanges
  // 是一次调用，不拆成两次写。参数校验失败的 400 在上面就 return 了。
  await getServerAuditLog().runAudited(
    [categoryEntry(user, "category.update", existing.id)],
    () => repo.saveCategoryWithFeeChanges(next, feeChanges),
  );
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
  const loaderData = useLoaderData<typeof loader>();
  const {
    lang,
    name,
    active,
    isFinance,
    feeFollowsGlobal,
    globalServiceFee,
    globalPaymentFee,
    paymentFeeMode,
    effectivePaymentFee,
    categoryServiceFee,
    values,
    requiredCredential,
    credentialTypes,
  } = loaderData;
  // 费率修改记录（#3054）：只有财务的 loader 数据带这个键——普通运营
  // 连数据都没有，页面按键存在与否渲染这一节。
  const feeChanges =
    "feeChanges" in loaderData ? loaderData.feeChanges : undefined;
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  // 两个表单各自的 loading：带 intent 键的是停用 / 启用表单，否则是参数表单。
  const submittingStatus =
    submitting && navigation.formData?.has("intent") === true;
  const submittingParams = submitting && !submittingStatus;

  // Service Fee 单选（#2935）：初始为库里当前模式。400 后组件不重挂，
  // 状态保留——用户选中的模式与输入框内容都不丢，不用从 actionData 回填。
  const [feeMode, setFeeMode] = useState<"global" | "custom" | "off">(
    values.feeMode === "custom" || values.feeMode === "off"
      ? values.feeMode
      : "global",
  );
  // 支付手续费单选（#3045）：三态，初始为当前模式（loader 已把没键归一
  // 成 "global"）。400 后同样靠组件状态保留选中项。
  const [paymentFeeRadio, setPaymentFeeRadio] = useState<
    "global" | "custom" | "off"
  >(paymentFeeMode === "custom" || paymentFeeMode === "off" ? paymentFeeMode : "global");

  // actionData 只认对象：非对象值（如裸 Response 解析出的 ""）当作没有。
  const formResult = formResultOf(actionData);
  // 400（errors + values）时回填用户输入；首次进入回填 loader 的当前参数。
  const filled = formResult?.values ?? values;
  const errors = formResult?.errors ?? {};
  const errorFor = (field: CategoryField | CategoryPaymentFeeField): string | undefined => {
    const code = errors[field];
    if (code === undefined) {
      return undefined;
    }
    // No-show 宽限分钟数（#2666）：invalid / outOfRange 都报写明 0–240
    // 范围的专用文案，不用通用的 invalid / outOfRange 文案。
    if (
      field === "noShowGraceMinutes" &&
      (code === "invalid" || code === "outOfRange")
    ) {
      return t(lang, "operator.categoryEdit.error.noShowGraceMinutes");
    }
    // 费率字段超出上限（#3809）：报错写明上限，复用费率页的文案；格式错误
    // （invalid）不走这里，仍是下面的通用文案。
    const feeOutOfRange = feeRateOutOfRangeText(lang, field, code);
    if (feeOutOfRange !== undefined) {
      return feeOutOfRange;
    }
    return errorText(lang, code);
  };
  // 接单所需 Credential 的 400：固定文案（不带回提交原文）；下拉回填当前
  // 已存的值，不用提交的原文（防 XSS）。
  const credentialError =
    formResult?.requiredCredentialError === true
      ? t(lang, "operator.categoryEdit.error.requiredCredential")
      : undefined;
  // 支付手续费只读文案（#3045）：普通运营按模式取前缀，跟随全局 / 自定义
  // 后接实际生效值（当前全局费率 / 类目自己的费率）；关闭只显示整句
  // 「不收（平台承担）」，不拼 0% + NZ$0.00。
  const paymentFeeReadonlyPrefix = (): string => {
    if (paymentFeeMode === "off") {
      return t(lang, "operator.categoryEdit.paymentFeeReadonly.off");
    }
    if (paymentFeeMode === "custom") {
      return t(lang, "operator.categoryEdit.paymentFeeReadonly.custom");
    }
    return t(lang, "operator.categoryEdit.paymentFeeReadonly.followsGlobal");
  };

  // 服务费只读文案（#3426 三态）：跟随全局 / 自定义后接实际费率（当前
  // 全局值 / 类目自己的费率）；「不收」只显示整句，不拼 0% + NZ$0.00
  // （照支付手续费 off 的只读写法）。模式读 values.feeMode——loader 按
  // 库里值算出的三态，不随 400 回填变（非财务 400 回显把 feeMode 清成
  // 空串，页面只读文案不能跟着丢）。
  const feeReadonlyText = (): string => {
    if (values.feeMode === "off") {
      return t(lang, "operator.categoryEdit.feeReadonly.off");
    }
    if (values.feeMode === "custom") {
      return (
        t(lang, "operator.categoryEdit.feeReadonly.custom") +
        formatServiceFeeRate(categoryServiceFee, lang)
      );
    }
    return (
      t(lang, "operator.categoryEdit.feeReadonly.followsGlobal") +
      formatServiceFeeRate(globalServiceFee, lang)
    );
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
            {/* Service Fee 区块（#2935，ADR 0033 第 7 条）：跨两列。费率
                只有财务能改——单选「跟随全局 / 自定义 / 不收」（#3308 起
                与支付手续费区块统一叫法；#3426 补「不收」档，存储沿用
                单独设置 0/0），选自定义才显示比例和固定额输入框；普通
                运营只读当前模式文案（跟随全局时费率是当前生效的全局
                Service Fee），区块里没有输入框。 */}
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
                  {/* off（#3426 不收）没有输入框也没有全局提示——照支付
                      手续费 off；费率输入框只在自定义模式出现，服务端对
                      off 也不读它们。 */}
                  {feeMode === "custom" && (
                    <div className="grid gap-4 sm:grid-cols-2">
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
                    </div>
                  )}
                  {errorFor("feeMode") !== undefined && (
                    <p aria-live="polite" className="text-[13px] text-destructive">
                      {errorFor("feeMode")}
                    </p>
                  )}
                </div>
              ) : (
                <p className="min-h-11 text-sm">{feeReadonlyText()}</p>
              )}
            </div>
            {/* 支付手续费区块（#3045，照 Service Fee #2935 收紧）：跨两列。
                只有财务能改——单选「跟随全局 / 自定义 / 关闭」，选自定义
                才显示比例和固定额输入框（上限同 validateFeeRateSchedule），
                选关闭不收（平台承担）；普通运营只读实际生效值，区块里
                没有输入框。 */}
            <div className="min-w-0 sm:col-span-2">
              <p className="mb-1.5 block text-sm font-medium">
                {t(lang, "operator.categoryEdit.field.paymentFee")}
              </p>
              {isFinance ? (
                <div className="flex flex-col gap-1">
                  <label className="flex min-h-11 items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name="paymentFeeMode"
                      value="global"
                      checked={paymentFeeRadio === "global"}
                      onChange={() => setPaymentFeeRadio("global")}
                      className="size-4 accent-primary"
                    />
                    {t(lang, "operator.categoryEdit.paymentFeeMode.global")}
                  </label>
                  <label className="flex min-h-11 items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name="paymentFeeMode"
                      value="custom"
                      checked={paymentFeeRadio === "custom"}
                      onChange={() => setPaymentFeeRadio("custom")}
                      className="size-4 accent-primary"
                    />
                    {t(lang, "operator.categoryEdit.paymentFeeMode.custom")}
                  </label>
                  <label className="flex min-h-11 items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name="paymentFeeMode"
                      value="off"
                      checked={paymentFeeRadio === "off"}
                      onChange={() => setPaymentFeeRadio("off")}
                      className="size-4 accent-primary"
                    />
                    {t(lang, "operator.categoryEdit.paymentFeeMode.off")}
                  </label>
                  {paymentFeeRadio === "global" && (
                    <p className="text-[13px] text-muted-foreground">
                      {t(lang, "operator.categoryEdit.paymentFeeMode.globalRatePrefix")}
                      {formatServiceFeeRate(globalPaymentFee, lang)}
                    </p>
                  )}
                  {/* off（不收）没有输入框也没有全局提示——费率输入框只在
                      自定义模式出现，服务端对 off 也不读它们。 */}
                  {paymentFeeRadio === "custom" && (
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field
                        label={t(lang, "operator.categoryEdit.field.paymentFeePercent")}
                        error={errorFor("paymentFeePercent")}
                      >
                        {(control) => (
                          <Input
                            {...control}
                            name="paymentFeePercent"
                            inputMode="decimal"
                            defaultValue={filled.paymentFeePercent}
                          />
                        )}
                      </Field>
                      <Field
                        label={t(lang, "operator.categoryEdit.field.paymentFeeFixed")}
                        error={errorFor("paymentFeeFixed")}
                      >
                        {(control) => (
                          <MoneyInput
                            {...control}
                            name="paymentFeeFixed"
                            defaultValue={filled.paymentFeeFixed}
                          />
                        )}
                      </Field>
                    </div>
                  )}
                  {errorFor("paymentFeeMode") !== undefined && (
                    <p aria-live="polite" className="text-[13px] text-destructive">
                      {errorFor("paymentFeeMode")}
                    </p>
                  )}
                </div>
              ) : (
                <p className="min-h-11 text-sm">
                  {paymentFeeReadonlyPrefix()}
                  {paymentFeeMode !== "off" &&
                    formatServiceFeeRate(effectivePaymentFee, lang)}
                </p>
              )}
            </div>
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
              label={t(lang, "operator.categoryEdit.field.noShowGraceMinutes")}
              help={t(lang, "operator.categoryEdit.field.noShowGraceHelp")}
              error={errorFor("noShowGraceMinutes")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="noShowGraceMinutes"
                  inputMode="numeric"
                  defaultValue={filled.noShowGraceMinutes}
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
              label={t(lang, "operator.categoryEdit.field.requiredCredential")}
              error={credentialError}
            >
              {(control) => (
                <Select
                  {...control}
                  name="requiredCredential"
                  defaultValue={requiredCredential}
                >
                  <option value="">
                    {t(lang, "operator.categoryEdit.requiredCredential.none")}
                  </option>
                  {credentialTypes.map((type) => (
                    <option key={type.id} value={type.id}>
                      {type.active
                        ? type.name
                        : `${type.name}${t(
                            lang,
                            "operator.categoryEdit.requiredCredential.inactiveSuffix",
                          )}`}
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
      {/* 费率修改记录（#3054，ADR 0033）：只财务可见（loader 只在 finance
          时下发 feeChanges）。只读展示，没有编辑 / 删除入口——记录只追加
          （迁移触发器拒 DELETE / UPDATE），停用 / 启用与只改名称不产生
          记录。 */}
      {feeChanges !== undefined && (
        <Card>
          <CardTitle>
            {t(lang, "operator.categoryEdit.feeHistory.title")}
          </CardTitle>
          <div className="mt-4">
            <DataTable
              columns={[
                {
                  key: "at",
                  header: t(lang, "operator.categoryEdit.feeHistory.column.at"),
                  render: (row) => row.at,
                },
                {
                  key: "field",
                  header: t(
                    lang,
                    "operator.categoryEdit.feeHistory.column.field",
                  ),
                  render: (row) => row.field,
                },
                {
                  key: "change",
                  header: t(
                    lang,
                    "operator.categoryEdit.feeHistory.column.change",
                  ),
                  render: (row) => row.change,
                },
                {
                  key: "operator",
                  header: t(
                    lang,
                    "operator.categoryEdit.feeHistory.column.operator",
                  ),
                  render: (row) => row.operator,
                },
              ]}
              rows={feeChanges}
              getRowKey={(row) => String(row.seq)}
              empty={t(lang, "operator.categoryEdit.feeHistory.empty")}
            />
          </div>
        </Card>
      )}
    </div>
  );
}
