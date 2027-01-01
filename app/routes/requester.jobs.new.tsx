// 发布工单页主路径（issue 168，design-system/labors/pages/requester.md 第 2 节）：
// 单页表单（工单内容 → 时间与地点 → 价格）+ 右侧价格汇总卡（随输入实时
// 更新，按所选 Category 的费率算 Service Fee（#305），ADR 0004：Job 价格
// 与 Service Fee 分开展示不合成总价）+ 付款区块（fake 支付网关，标明测试
// 支付；真实网关接入前生产环境隐藏支付入口，显示「在线支付尚未开放」）。
// 地址四字段（#382）：表单解析在 app/requester/publish-form.ts，suburb
// 查不到中心点（ADR 0009）时确认步骤只提示、不拦发布。Core 拒绝已映射到
// 对应字段（#225 时间窗口、#305 Category 不可用）；完整不可信输入校验归
// issue 144 拆出的后一张子票。
// 送货字段（#598）：Category 选 delivery 时条件渲染送达地址四字段、
// Pickup Reference、尺寸与重量（#597 的 parsePublishForm 已校验），确认
// 步骤带上 hidden 字段并在摘要里显示；别的 Category 不渲染、不提交。
// 所需 Credential（#500）：启用中的类型多选（loader 从 credential_types
// 读，名称按界面语言，ADR 0008），表单层只判字符串与判重，类型存在 /
// 启用由 Core 扣款前查库拒绝；确认步骤同样带 hidden 字段。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Form,
  data,
  redirect,
  type ShouldRevalidateFunctionArgs,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { Route } from "./+types/requester.jobs.new";

import { parseLookupId } from "../address/lookup-id";
import { getServerAddressLookup } from "../address/address-lookup.server";
import { verifiedCoordinates } from "../address/verified-coordinates.server";
import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { ACCEPTANCE_WINDOW_MS } from "../core/acceptance";
import {
  serviceFeeFor,
  effectiveServiceFeeRateOf,
  effectivePaymentFeeRateOf,
} from "../core/category";
import { paymentFeeFor } from "../core/payment-fee";
import { exceedsPaymentLimit } from "../core/payment-limit";
import { effectiveFeeRates } from "../core/fee-rates";
import { MAX_CARGO_SIZE_LENGTH } from "../core/delivery-job";
import { EQUIPMENT_IDS } from "../core/equipment";
import { MAX_ADDRESS_FIELD_LENGTH } from "../core/job-address";
import {
  isPublishJobRejectedError,
  type PublishJobRejectedCode,
} from "../core/marketplace";
import type { PublishJobRejectedField } from "../core/marketplace/jobs";
import {
  checkPaymentCollectionForPublish,
  getServerMarketplace,
  getServerOrganizations,
  paymentCollectionStatus,
} from "../core/marketplace.server";
import { isGatewayRateLimitedError } from "../core/ports";
import type { Job, ServiceFeeRate, User } from "../core/ports";
import type { OpenPhaseConfig } from "../core/ports/open-phase";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { formResultOf } from "../form-result";
import { isNetworkErrorResult, withNetworkError } from "../form-network-error";
import { categoryDisplayName, t, type Lang } from "../i18n";
import { detectContentLang } from "../i18n/content-lang";
import { formatDateTime, localDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import { nzLocalToUtc } from "../i18n/nz-time";
import { useAddressAutocomplete } from "../requester/address-autocomplete";
import type { AddressHintKey } from "../requester/address-autofill";
import { AddressSuggestionList } from "../requester/address-suggestion-list";
import {
  expectedPublicAt,
  type PublicPhaseCandidates,
} from "../requester/expected-public-at";
import { clearFieldErrors } from "../requester/field-error-clearing";
import { priceGuideHint, type PriceGuideRange } from "../requester/price-guide";
import {
  loadRepublishSource,
  parseRepublishFrom,
  type RequesterJobPrefill,
} from "../requester/republish-from";
import {
  DELIVERY_FIELDS,
  LOOKUP_ID_FIELDS,
  PUBLISH_FIELDS,
  parsePrice,
  parsePublishForm,
  readPublishFormValues,
  readRequiredCredentials,
  readRequiredEquipment,
  visiblePriceError,
  type DeliveryField,
  type LookupIdField,
  type PublishErrorCode,
  type PublishErrorField,
  type PublishField,
  type PublishFormResult,
  type PublishFormValues,
} from "../requester/publish-form";
import { quoteFees, readQuotedFees } from "../requester/fee-quote";
import { collectJobPhotos } from "../requester/job-photos-form";
import { rejectCrossSitePost } from "../http.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { Field, Input, Select, Textarea } from "../ui/field";
import { preHydrationValue } from "../ui/hydration";
import { MoneyInput } from "../ui/money-input";
import { PageHeader } from "../ui/page-header";
import { PriceBreakdown } from "../ui/price-breakdown";

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "requester");
  const lang = await getLang(request);
  // 合计卡的 Service Fee 按发单时刻生效的费率算（#2940，ADR 0033）：
  // Category 跟随全局时用当时生效的全局费率，单独设置时用自己的费率。
  // 支付手续费（#3044，ADR 0033 §4）按 Category 覆盖模式取：off 不收、
  // custom 用 Category 自己的费率、跟随全局用当时生效值。两者都与发布
  // 时快照（serviceFeeRate / paymentFeeRate）同一口径——之后改配置不
  // 影响已发布的 Job。实时查库（ADR 0007），不缓存（多实例约定）。
  const now = new Date();
  const rates = effectiveFeeRates(
    await getServerRepository().listFeeRateSchedules(),
    now,
  );
  // 下拉只列启用的 Category（#305）：listCategories 已按 sortOrder（同序
  // 按 id）升序返回；名称按界面语言从字典取。格式与可用性由服务端 Core
  // 把关，下拉只是界面。
  const categories = (await getServerRepository().listCategories())
    .filter((category) => category.active)
    .map((category) => ({
      id: category.id,
      name: categoryDisplayName(lang, category),
      serviceFeeRate: effectiveServiceFeeRateOf(category, rates),
      paymentFeeRate: effectivePaymentFeeRateOf(category, rates),
      // Price Guide（#395）：区间提示与确认步骤的偏低判定都在客户端做，
      // loader 把区间一并下发；没配置的（预置 15 个全为 NULL）不下发。
      priceGuide: category.priceGuide
        ? { ...category.priceGuide }
        : undefined,
    }));
  // 「所需资质」多选（#500）：和 categories 一样直接拿仓库（不走
  // commandsFor）。listCredentialTypes 含已停用的（#493：停用只是不再被
  // 新使用），这里过滤 active；名称按界面语言取 names（类型名存数据库
  // 不走 i18n 字典，ADR 0008；names 只有 en / zh-CN 两键，先例
  // operator.credentials）。类型存在 / 启用最终由 Core 在
  // 扣款前把关，下拉只是界面。
  const credentialTypes = (await getServerRepository().listCredentialTypes())
    .filter((type) => type.active)
    .map((type) => ({
      id: type.id,
      name: type.names[lang === "en" ? "en" : "zh-CN"],
    }));
  // 发布名义选择器（#1128 验收 1，#1434）：本人有权以其名义发布的
  // Organization（管理员、已授权的 Member），只带 id 和 name——付款
  // 方式、额度等不出门面（#1431）。列表为空时组件整块不渲染（不属于
  // 任何可发布 Organization 的用户看不到这个选择）。实时查库
  //（ADR 0007），不缓存。#3334 起预填的归属判断也要用这份名单，所以在
  // 预填区块之前查，下面的 return 复用同一个变量：一次 loader 只查一次
  // 成员关系（#1101）。
  const organizations =
    await getServerOrganizations().listPublishableOrganizations(user.id);
  // 重新发布预填（#637）：详情页「重新发布」链接带 ?from=<jobId>。from
  // 是不可信输入（parseRepublishFrom 只认恰好一个、形状合法的 id）；读出
  // Job 后还要比对归属，本人的单、以及 requesterId 是自己可发单企业的
  // 单（#3334）才预填——地址是 Requester 自己的受限数据，别人的单、
  // 不存在的 id、不在可发单名单里的企业单一律静默不预填，页面照常
  // 200，不泄露 Job 是否存在。只下发 prefill 里的字符串、不整个下发
  // Job（JOB_IN_BRACES）；日期 / 时段不预填，仍用下面的 defaults。
  const from = parseRepublishFrom(
    new URL(request.url).searchParams.getAll("from"),
  );
  let prefill: RequesterJobPrefill | undefined = undefined;
  if (from !== undefined) {
    // 整单读取带归属门（loadRepublishSource，#3334）：不走 commandsFor
    // (...).getJob——门面 jobViewFor 对企业单按「非本人」裁掉街道 /
    // 邮编，预填会缺地址；授权依据就是上面刚实时查出的可发单名单，与
    // 详情页 loadRequesterJobAccess 的 Member 视角同一数据面。
    const source = await loadRepublishSource(
      getServerRepository(),
      user,
      from,
      organizations.map((organization) => organization.id),
    );
    if (source !== undefined) {
      const orgJob = source.requesterId !== user.id;
      prefill = {
        title: source.title,
        description: source.description.text,
        categoryId: source.category?.categoryId ?? "",
        // Job 存 cents、表单收 dollars（parsePrice），换算与详情页改价
        // 框同一份写法。
        price: (source.price / 100).toFixed(2),
        ...(source.addressStreet === undefined
          ? {}
          : { addressStreet: source.addressStreet }),
        ...(source.addressSuburb === undefined
          ? {}
          : { addressSuburb: source.addressSuburb }),
        ...(source.addressCity === undefined
          ? {}
          : { addressCity: source.addressCity }),
        ...(source.addressPostcode === undefined
          ? {}
          : { addressPostcode: source.addressPostcode }),
        // 企业名义的单：发布身份预选为该企业（onBehalfOf 在
        // PUBLISH_FIELDS 里，fieldValue / publishAs 初值自动拿到）；
        // 提交仍走现有 onBehalfOf 校验与企业付款方式。个人单不带，
        // 预选保持「以个人名义」不变。
        ...(orgJob ? { onBehalfOf: source.requesterId } : {}),
      };
    }
  }
  // #736：预计公开时间按开放阶段配置算，发布时刻用 loader 下发的 now
  //（ISO 字符串，不下发 Date 对象）——渲染时不再取当刻，SSR 与 hydration
  // 输出一致。defaults 的「明天」与 now 取同一时刻。
  const openPhaseConfig = await getServerRepository().getOpenPhaseConfig();
  // 地址自动补全（#830，ADR 0011）恒开启、不按配置切换（#1360，ADR 0016）：
  // 凭据缺失的进程在启动挂点就起不来，补全由 /requester/address-lookup
  // 在请求时组装，本页 loader 不读地址补全的配置、不下发开关。
  // #1181：一次拿全开关状态——testPaymentMode 决定「测试支付」提示
  // 显示与否（dev 恒为测试模式；生产 live 密钥不是），只下发布尔值，
  // 不把密钥前缀等任何密钥信息带给浏览器。
  const collection = paymentCollectionStatus();
  return {
    lang,
    paymentsAvailable: collection.available,
    testPaymentMode: collection.testMode,
    prefill,
    defaults: { date: nzTomorrow(now), start: "09:00", end: "11:00" },
    openPhaseConfig,
    now: now.toISOString(),
    // 发布提交令牌（#1433）：每次进页都换新的。action 之后 loader 只在
    // 成功（2xx / 重定向）或 shouldRevalidate 强制时重跑——4xx 默认不
    // 重跑，主表单沿用失败那次的令牌；#1435 起 Organization 发布失败在
    // shouldRevalidate 里强制重跑（普通 400 仍沿用，反正没落库）。主表单
    // 只用 loader 的新令牌，400 回填的是用户提交的不可信原值、不回填
    //（一个非法令牌被回填后，之后每次提交都会 400；而 400 与 edit 都
    // 没有落库，换新令牌没有代价）。
    submissionToken: crypto.randomUUID(),
    categories,
    credentialTypes,
    // 发布名义选择器（#1128 验收 1，#1434；数据在上面预填之前已查，
    // #3334 起预填归属判断共用这一次查询）。
    organizations,
  };
}

/**
 * 发单名义核对（#1434，#3755）：onBehalfOf 有值时按 loader 同一份
 * 「本人可发布的 Organization」实时列表核对（ADR 0007：移除即失效，
 * 多实例不缓存），在名单里返回该 orgId，不在返回 undefined。确认步骤
 * 在进确认视图前就核对（#3755，JOB-005）：带了 onBehalfOf 却不在名单
 * 里，返回 Post 路径同一个 403（orgError=forbidden），不再悄悄退回
 * 个人名义；「费率已更新」分支不新增 403，Post 时命令层
 * paymentLimitFor(strict) 照旧复核。名单是 admin 或有上限键的 Member：
 * 没绑付款方式的人仍在名单里（那是 Post 时的 409），不在这里拦。调用
 * 点都在 reviewStepData 候选查询的 try 外：名单查库出错应抛出（500），
 * 不能再被吞掉退回个人名义。
 */
async function resolvePublishOrgId(
  user: User,
  onBehalfOf: string | undefined,
): Promise<string | undefined> {
  if (onBehalfOf === undefined) {
    return undefined;
  }
  const publishable = await getServerOrganizations().listPublishableOrganizations(
    user.id,
  );
  return publishable.some((org) => org.id === onBehalfOf)
    ? onBehalfOf
    : undefined;
}

/**
 * 确认步骤的 200 回包体（#395 两步走）：表单值 + outOfArea + 候选标志 +
 * 勾选值。review（确认步骤）与「费率已更新」（#3425）两个分支共用，被
 * 拦下的确认视图与正常确认视图一致（只多一条提示），郊区与候选判定不
 * 重抄一份。outOfArea（#382）：suburb + city 在内置中心点表查不到时提示
 * 「Worker 可能看不到」，查不到的 Job 对所有 Worker 都不可见（ADR
 * 0009）——只提示、不拦发布。lookupSuburb 只在服务端这里用，动态
 * import 引入：nz-suburbs 的数据约 234KB 且模块加载即建索引，不进客户
 * 端 bundle、也不在组件里 import。
 *
 * 候选标志（#1612）按这张单实际会有的两段算：没有候选的那一段不计入，
 * 两段都没有时显示「发布后立即公开」。候选模块经 worker-visibility 静
 * 态依赖 nz-suburbs（见其头注释），本路由会进客户端 bundle，同样只在
 * 这里动态 import。标志只给页面显示：发布时仍由 openPhaseForNewJob 按
 * 发布当时的候选自己算，不用这里的结果。查库出错不挡确认步骤（口径同
 * 发布路径的开放阶段降级）：不下发候选标志，页面退回上限估计；日志只
 * 写错误名，不写个人数据。
 */
async function reviewStepData(
  user: User,
  parsed: Extract<PublishFormResult, { ok: true }>,
  values: PublishFormValues,
  // 名义核对（#1434）在 action 里做（#3755，确认步骤 403 /「费率已更新」
  // 不拦）：传进已核对在名单里的 orgId，undefined 按本人算。
  publishOrgId: string | undefined,
) {
  const { lookupSuburb } = await import("../core/nz-suburbs");
  const { publicPhaseCandidatesFor } = await import(
    "../core/marketplace/open-phase-candidates"
  );
  // 表单只有 categoryId（还没有 CategorySnapshot 快照）与地址四字段，
  // 拼候选判定实际用到的子集（CandidateJob）。owner 默认是会话本人
  // user.id；传进来的 publishOrgId 是 action 里已对「本人可发布的
  // Organization」名单核对过的名义（#1434）——只按核对过的 orgId 作
  // owner（ADR 0007：Organization 单的 Favorite 是 Organization 的），
  // 不按未经核对的 onBehalfOf 去探别的 Organization 的候选数据；发布
  // 时的名义由命令层查库把关后再定。候选判断用 action 时刻，预计公开
  // 时间仍用 loader 下发的 now——这是估计值，两者不必对齐。
  const repo = getServerRepository();
  let publicPhaseCandidates: PublicPhaseCandidates | undefined;
  // 已核对的命名义才按 Organization 算上限提示：候选查库出错时下面的
  // 上限判断照常走（两个降级互不拖累）。
  try {
    const owner = publishOrgId ?? user.id;
    // Credential 口径同发布（#1008）：表单勾选的加上 Category 预置的
    // 那一项。缺了它，唯一的 certified 候选缺 Credential 时确认步骤
    // 仍按「有 Priority 候选」估算公开时间，发布后却跳过 Priority Window。
    const categoryCredential = (
      await repo.getCategory(parsed.input.categoryId)
    )?.requiredCredential;
    const candidateJob = {
      requesterId: owner,
      category: { categoryId: parsed.input.categoryId },
      requiredEquipment: parsed.input.requiredEquipment,
      requiredCredentials:
        categoryCredential === undefined
          ? parsed.requiredCredentials
          : [...parsed.requiredCredentials, categoryCredential],
      addressSuburb: parsed.input.address.suburb,
      addressCity: parsed.input.address.city,
    };
    // 两个标志共用一次批量读取，口径同发布路径（#2217）。
    publicPhaseCandidates = await publicPhaseCandidatesFor(
      repo,
      candidateJob,
      new Date(),
    );
  } catch (candidateError) {
    const errorName =
      candidateError instanceof Error
        ? candidateError.name
        : typeof candidateError;
    console.error(`public phase candidates for review: ${errorName}`);
  }
  // 单张上限提示（#3722，PAY-027，ADR 0010）：以 Organization 名义发布
  // 的已授权 Member，按「价格 + Service Fee + 支付手续费」合计与本人
  // 单张上限比较（exceedsPaymentLimit，等于上限不算超），只回布尔值给
  // 确认步骤提示并禁用发布按钮；上限金额不下发。费率取值与发布快照同
  // 口径（effective*Of + effectiveFeeRates），发布时命令层的
  // PaymentLimitExceededError 拒绝不变，仍是这里的兜底。成员行实时查库
  // （ADR 0007）；查库出错不挡确认步骤（口径同上面的候选标志）：不下发
  // 超限标记，页面不提示，兜底仍在。未授权 Member（没有上限键）与
  // admin（set 端不许设上限，键必不在）按不限额不标记——前者发布时
  // 严格模式 403，照旧由服务端把关。
  let overLimit = false;
  if (publishOrgId !== undefined) {
    try {
      const category = await repo.getCategory(parsed.input.categoryId);
      const member = (
        await repo.listOrganizationMembershipsForUser(user.id)
      ).find((row) => row.member.orgId === publishOrgId)?.member;
      const limitCents = member?.paymentLimitCents;
      if (category !== undefined && limitCents !== undefined) {
        const rates = effectiveFeeRates(
          await repo.listFeeRateSchedules(),
          new Date(),
        );
        overLimit = exceedsPaymentLimit(
          parsed.input.price,
          effectiveServiceFeeRateOf(category, rates),
          limitCents,
          effectivePaymentFeeRateOf(category, rates),
        );
      }
    } catch (limitError) {
      const errorName =
        limitError instanceof Error ? limitError.name : typeof limitError;
      console.error(`payment limit for review: ${errorName}`);
    }
  }
  return {
    review: values,
    outOfArea:
      lookupSuburb(values.addressSuburb, values.addressCity) === undefined,
    ...(publicPhaseCandidates === undefined ? {} : { publicPhaseCandidates }),
    // 勾选值（#383 / #500）走单独通道：确认步骤渲染 hidden 字段，否则
    // 「仍按此价发布」提交时勾选会丢。
    requiredEquipment: parsed.requiredEquipment,
    requiredCredentials: parsed.requiredCredentials,
    overLimit,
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
  const form = await readFormData(request);
  // 两步走（#395）：只有显式 intent=publish 才扣款发布；review（第一步，
  // 确认步骤）、edit（返回修改价格）以及字段缺失 / 被篡改的 intent 都走
  // 不扣款的路径——恶意或过期的表单最多拿到确认视图，不会动钱。
  const wantsPublish = form.get("intent") === "publish";
  // #1010：生产收款配置合格才开收款；#1179 起 publish 用
  // checkPaymentCollectionForPublish——不合格给明确的 503，不碰库也不
  // 扣款（网关是不可用桩，放行会变无提示的 500），测试密钥、模式不一致
  // 等配错的情况还会发一次运营告警（不能在 loader 里发）。判断在
  // parsePublishForm 和写库之前，失败路径不留副作用。review / edit 不动
  // 钱，不受收款开关影响（确认步骤的付款按钮由组件按 paymentsAvailable
  // 隐藏）。
  if (wantsPublish && !checkPaymentCollectionForPublish()) {
    return data({ paymentsUnavailable: true }, { status: 503 });
  }
  const parsed = parsePublishForm(form);
  if (!parsed.ok) {
    return data(
      {
        errors: parsed.errors,
        values: parsed.values,
        requiredEquipment: parsed.requiredEquipment,
        requiredCredentials: parsed.requiredCredentials,
      },
      { status: 400 },
    );
  }
  if (!wantsPublish) {
    // 确认步骤（review）/ 返回修改（edit）：只校验、不扣款、不写库，
    // 带回原值渲染对应视图。edit 用自己的键（不与 400 的 values 混用）：
    // {errors, values} 是 {values} 的子类型，联合起来会被 TS 归约吸收，
    // 组件里 "errors" in actionData 的收窄就失效（#395 踩过）。
    // init 显式传 200：不带 init 的 data() 会掉进 unknown 重载，类型收窄
    // 全变 unknown。
    const values = readPublishFormValues(form);
    if (form.get("intent") === "edit") {
      return data(
        {
          edit: values,
          requiredEquipment: parsed.requiredEquipment,
          requiredCredentials: parsed.requiredCredentials,
        },
        { status: 200 },
      );
    }
    // 时间窗在进确认视图前就校验（#3754，JOB-023）：开始时间在过去 /
    // 太远、结束不晚于开始，不用等到 Post 才由 Core 拒。经 marketplace
    // 调 Core（同一份纯函数、ctx.clock 的服务端时钟，不用 new Date()，
    // 否则与测试时钟、Core 时钟不一致），Post 时 Core 照旧复核
    // （ADR 0033）。400 形状与 Core 拒绝时同款（errors 落字段、输入
    // 原样保留），不建 Job。
    const timeRejection = commandsFor(
      user,
      getServerMarketplace(),
      getServerOrganizations(),
    ).checkPublishTimeWindow(
      parsed.input.timeWindow.start,
      parsed.input.timeWindow.end,
    );
    if (timeRejection !== undefined) {
      return fieldRejectedData(timeRejection.field, timeRejection.code, form);
    }
    // Organization 授权同样在进确认视图前校验（#3755，JOB-005，ADR
    // 0007 / 0010）：填表期间授权被撤（被移出 Organization 或上限键
    // 没了）时，照 Post 路径返回同一个 403（orgError=forbidden），不再
    // 悄悄退回个人名义、到 Post 才由命令层拦。核对已在上面的时间校验
    // 之后、reviewStepData 之前完成；Post 时命令层
    // paymentLimitFor(strict) 照旧复核（ADR 0033 的「先校验、Post 复核」
    // 先例）。orgFailureData 回主表单回填原值，不建 Job、不扣款。
    const publishOrgId = await resolvePublishOrgId(
      user,
      parsed.input.onBehalfOf,
    );
    if (parsed.input.onBehalfOf !== undefined && publishOrgId === undefined) {
      return orgFailureData(form, { orgError: "forbidden" }, 403);
    }
    return data(await reviewStepData(user, parsed, values, publishOrgId), {
      status: 200,
    });
  }
  // 费率排期在确认页停留期间生效（#3425，ADR 0033 第 5 条发单快照）：
  // 确认页展示的费用（quotedServiceFee / quotedPaymentFee，分）与现在按
  // 生效费率重算的不一致时不发布——不建 Job、不扣款，回确认页提示
  // 「费率已更新」并展示新金额（2xx 后 loader 重跑，categories 带新费率，
  // 确认步骤自然按新金额渲染），Requester 再点一次才发布。quoted 值只用
  // 于比对，收费金额仍由 Core 按快照算；字段缺失或非法（恶意输入）跳过
  // 比对照旧发布。放行检查在 collectJobPhotos 之前：被拦下的请求不留下
  // 已上传的照片。Category 查不到 / 已停用时不比对，让 Core 的
  // categoryUnavailable 拒绝照常走到 400。实时查库（ADR 0007，多实例
  // 约定），不做模块级费率缓存。
  const quoted = readQuotedFees(form);
  if (quoted !== undefined) {
    const repo = getServerRepository();
    const category = await repo.getCategory(parsed.input.categoryId);
    if (category !== undefined && category.active !== false) {
      const rates = effectiveFeeRates(
        await repo.listFeeRateSchedules(),
        new Date(),
      );
      const current = quoteFees(category, rates, parsed.input.price);
      if (
        current.serviceFeeCents !== quoted.serviceFeeCents ||
        current.paymentFeeCents !== quoted.paymentFeeCents
      ) {
        return data(
          {
            // 名义照旧核对（#1434），但不新增 403：这个分支只重算确认页
            // 金额，Post 提交时命令层照旧复核（#3755）。
            ...(await reviewStepData(
              user,
              parsed,
              readPublishFormValues(form),
              await resolvePublishOrgId(user, parsed.input.onBehalfOf),
            )),
            feeRatesChanged: true,
          },
          { status: 200 },
        );
      }
    }
  }
  // 照片（#2301）：发布请求才收照片，multipart 里的文件在这里读出字节，
  // 类型校验与存储在 Core（#2300）。放在查 lang 与回查坐标之前——照片
  // 被拒时不去查地址；形状 / 张数 / 大小在表单层已挡，Core 只会在魔数
  // 上拒绝。4xx 形状与下面 Core 拒绝的一致（回主表单回显），主表单的
  // 照片错误位置见组件里的 photos 错误块。
  const collected = await collectJobPhotos(form);
  if ("error" in collected) {
    // errors 的类型与下面 Core 拒绝的一致（Partial），否则 actionData
    // 联合里这一支的 errors 索引不出去（errorText 会报 any）。
    const errors: Partial<Record<PublishErrorField, PublishJobRejectedCode>> =
      { photos: collected.error };
    return data(
      {
        errors,
        values: readPublishFormValues(form),
        requiredEquipment: readRequiredEquipment(form),
        requiredCredentials: readRequiredCredentials(form),
      },
      { status: 400 },
    );
  }
  const lang = await getLang(request);
  try {
    // 坐标回查（#1833，ADR 0017）：只信服务端按候选 id 回查、与提交地址
    // 一致的坐标；浏览器提交的 addressLat 一类字段从来不读。手改 / 手输
    // （没有 id）、id 形状不对、回查失败都不存坐标、不挡发布（ADR 0011）。
    // 取货、送达两个地址各自判断；verifiedCoordinates 不抛错，没有 id 时
    // 不会去组装 AddressLookup（缺凭据时它会抛错）。每次发布最多两次
    // details。
    const addressCoordinates = await verifiedCoordinates(
      getServerAddressLookup,
      parseLookupId(form.get("addressLookupId")),
      parsed.input.address,
    );
    const dropoffCoordinates =
      parsed.input.delivery === undefined
        ? undefined
        : await verifiedCoordinates(
            getServerAddressLookup,
            parseLookupId(form.get("dropoffLookupId")),
            parsed.input.delivery.dropoff,
          );
    const job = await commandsFor(
      user,
      getServerMarketplace(),
      getServerOrganizations(),
    ).publishJob({
      title: parsed.input.title,
      // 原文语言按内容识别（UAT4 X1，#2806），界面语言只在内容里既没有
      // 汉字也没有拉丁字母时兜底。标题没有单独的语言字段，展示时沿用
      // description.lang，所以把标题和描述合起来判断。
      description: {
        text: parsed.input.description,
        lang: detectContentLang(
          `${parsed.input.title}\n${parsed.input.description}`,
          lang,
        ),
      },
      price: parsed.input.price,
      categoryId: parsed.input.categoryId,
      timeWindow: parsed.input.timeWindow,
      // 地址（#382）：表单层已校验过（core 会拒绝的全部先挡下，watch-out），
      // core 在扣款前用 normalizeJobAddress 再 normalize 一遍。
      address: parsed.input.address,
      // 坐标（#1833，ADR 0017）：只来自服务端回查，两项都有才写。
      ...(addressCoordinates === undefined
        ? {}
        : {
            addressLat: addressCoordinates.lat,
            addressLng: addressCoordinates.lng,
          }),
      ...(dropoffCoordinates === undefined
        ? {}
        : {
            dropoffLat: dropoffCoordinates.lat,
            dropoffLng: dropoffCoordinates.lng,
          }),
      // 所需 Equipment（#383）：表单层已过白名单与判重；空数组时 Core
      // 会在 Job 上省略这个键。
      requiredEquipment: parsed.input.requiredEquipment,
      // 所需 Credential（#500）：表单层已过判「是字符串且不重复」；类型
      // 存在 / 启用由 Core 扣款前查库拒绝，空数组时 Core 省略这个键。
      requiredCredentials: parsed.input.requiredCredentials,
      // 送货字段（#598）：表单层已校验过（#597 与 Core 同一组常量，且更
      // 严），只有 delivery 类才有这个键，Core 扣款前再 normalize 一遍。
      delivery: parsed.input.delivery,
      // 照片（#2301）：随发布那次请求提交的文件，表单层已过形状 / 张数 /
      // 大小，类型由 Core 按字节魔数整批校验，被拒整单 400（不建 Job、
      // 不 put、不建 PaymentIntent）。
      photos: collected.photos,
      // 提交令牌（#1433）：表单层已按小写 UUID 校验；缺失时没有这个键，
      // 命令层与 Core 按「不去重」处理。
      ...(parsed.input.submissionToken === undefined
        ? {}
        : { submissionToken: parsed.input.submissionToken }),
      // 发布名义（#1434）：表单层已过形状校验（小写 UUID）且带了合法
      // 提交令牌；空串 / 缺失时没有这个键 = 个人发布。成员关系与授权
      // （管理员 / 已授权的 Member）由命令层查库把关：不是成员或未授权
      // 403、Organization 没绑付款方式 409（#1435 补页面提示）。
      ...(parsed.input.onBehalfOf === undefined
        ? {}
        : { onBehalfOf: parsed.input.onBehalfOf }),
    });
    // Organization 名义（#1435）：core 对发卡行的拒绝 / 要求验证不抛错，
    // 只把单结成 paymentFailed 返回。这时不跳详情页——对 Worker 按不存在
    // 处理的单不该被当成发布成功，回主表单显示统一的扣款失败提示（402）。
    // 日志固定文案只带 jobId 与状态，不带 declineCode 等网关细节。
    if (
      parsed.input.onBehalfOf !== undefined &&
      job.status === "paymentFailed"
    ) {
      console.error(`org publish failed ${job.id}: paymentFailed`);
      return orgFailureData(form, { orgPaymentFailed: true }, 402);
    }
    // 个人发布（publishedBy 为空）停在了 pendingPayment（生产配齐 Stripe
    // 密钥、等 webhook 确认）：直接进付款页（#1012）。dev 下 instant 付款
    // 已经是 open；Organization 名义成功的单（#1434 起发布页能选，
    // publishedBy 是发布者本人）回详情页——离线扣款等 webhook 推进，没有
    // 付款页。
    if (job.status === "pendingPayment" && job.publishedBy === undefined) {
      return redirect(`/requester/jobs/${job.id}/pay`);
    }
    return redirect(`/requester/jobs/${job.id}`);
  } catch (error) {
    const fieldRejected = isPublishJobRejectedError(error);
    // Organization 名义的失败提示（#1435，#1128 验收 2）：core 的字段拒绝
    // （时间窗口、Category 等，都在扣款前）对两种名义同一处理，先留给下面
    // 的 400 字段映射；其余失败才按 orgError / orgPaymentFailed 回主表单。
    // 个人名义（不带 onBehalfOf）一切照旧，不用笼统的 catch 吞掉。
    if (parsed.input.onBehalfOf !== undefined && !fieldRejected) {
      // 命令层抛的是 data(null, { status })（DataWithResponseInit 不是
      // Response，读 init.status，写法同 requester.jobs.$jobId）。
      const status = (error as { init?: ResponseInit } | null)?.init?.status;
      // 授权（403：不是成员、未授权的 Member、查询间隙被移出）与单张
      // 上限（400：金额是发布者自己填的，不是权限问题）：状态码照旧。
      if (status === 403) {
        return orgFailureData(form, { orgError: "forbidden" }, 403);
      }
      if (status === 400) {
        return orgFailureData(form, { orgError: "overLimit" }, 400);
      }
      // 409 有两个来源，按命令层给的 reason 区分（#2006）：没绑付款方式
      // 带 reason=noPaymentMethod，给可读提示；别人的提交令牌（core 归属
      // 比对不过，data 为 null）照旧往外抛。不再按令牌查库反推——令牌
      // 已落库又没绑付款方式时，反推会把可读提示吞掉。
      if (status === 409) {
        if (
          (error as { data?: { reason?: string } | null } | null)?.data
            ?.reason === "noPaymentMethod"
        ) {
          return orgFailureData(form, { orgError: "noPaymentMethod" }, 409);
        }
        throw error;
      }
      // 其余错误（网关抛错等，core 对离线扣款已先把 Job 结成
      // paymentFailed）统一按扣款失败回 402：不跳转、不 500。日志固定
      // 文案只带 jobId 与错误名，不带 error.message / declineCode。
      return failedPublishResponse({
        error,
        token: parsed.input.submissionToken,
        logPrefix: "org",
        form,
        payload: { orgPaymentFailed: true },
        status: 402,
      });
    }
    // 个人名义遇网关限流（#3415，#3341 第 2 部分）：#3414 的重试全部
    // 失败后，core 已把 Job 结成 paymentFailed（原因 rate_limited）并
    // 把原错误抛出。这里不再往外抛（外抛会跳 500 页），照 org 路径的
    // 做法按提交令牌查回 Job：确实是 paymentFailed 才回 503 与
    // paymentBusy，显示「支付服务繁忙」；其他状态（core 结单失败停在
    // pendingPayment 等）跳详情页看真实状态，避免换令牌后重复建单。
    // 其他网关错误（非限流）照旧抛出，个人路径行为不变（#1435）。
    if (
      parsed.input.onBehalfOf === undefined &&
      isGatewayRateLimitedError(error)
    ) {
      // 查回 Job 的口径同上面 org 的 402 分支（见 failedPublishResponse）：
      // 回 503 会换新令牌，所以只有确实是 paymentFailed 才回。
      return failedPublishResponse({
        error,
        token: parsed.input.submissionToken,
        logPrefix: "personal",
        form,
        payload: { paymentBusy: true },
        status: 503,
      });
    }
    // Core 因时间窗口不合规（#225）、Category 不可用（#305：不存在 /
    // 已停用 / 格式非法）、requiredEquipment 非法（#381）、送货字段
    // 不合规（#474）或 requiredCredentials 非法（#499：未知 / 已停用 /
    // 格式不合格 / 超过 8 项）拒绝发布：错误落到对应字段、输入原样保留。
    // 规则只在 Core 一处（都在扣款前），这里只做映射；其他错误照常抛。判定用
    // isPublishJobRejectedError（见该函数注释：测试的模块重置会让
    // instanceof 失效，按 name 兜底）。
    if (!fieldRejected) {
      throw error;
    }
    return fieldRejectedData(error.field, error.code, form);
  }
}

// 网络中断留在原页（#3133，R6 JOB-039）：断网或响应丢失时浏览器 fetch 抛
// TypeError，整页会跳 root 的 500 错误页、已填内容与确认步骤全部丢失；
// 响应丢失那次服务端可能已按令牌建好 pendingPayment 单，换新令牌重试会
// 再建一张。clientAction 把中断转成 { networkError: true } 结果（组件配合
// 记住上一次结果、shouldRevalidate 配合不重跑 loader），重试沿用原
// submissionToken，服务端按令牌去重（#1433）回到原单。服务端返回的
// 403 / 校验错误 / redirect 原样抛出或返回，行为不变（写法同
// worker.identity.tsx，#3082）。
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return withNetworkError(serverAction);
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

/**
 * Core 拒绝的 field 映射到表单字段键（#598）：Core 把取货 / 送达地址整组
 * 各报成一个键（address / dropoffAddress，#474），表单是四列一组——错误
 * 落到地址第一列旁；其余字段名两边一致（start / end / categoryId /
 * requiredEquipment / requiredCredentials / 送货三字段）。Core 的 field 联合不是
 * PublishErrorField 的子集，映射后才能放进 400 的 errors。
 */
function coreFieldToFormField(
  field: PublishJobRejectedField,
): PublishErrorField {
  switch (field) {
    case "address":
      return "addressStreet";
    case "dropoffAddress":
      return "dropoffStreet";
    default:
      return field;
  }
}

/**
 * 字段拒绝的 400（Core PublishJobRejectedError 与确认步骤前移的时间
 * 校验共用，#3754）：errors 落到映射后的表单字段、输入原样保留。回填
 * 值与 parsePublishForm 共用同一份取值逻辑（PR #262 评审后续项）。
 */
function fieldRejectedData(
  field: PublishJobRejectedField,
  code: PublishJobRejectedCode,
  form: FormData,
) {
  const errors: Partial<Record<PublishErrorField, PublishJobRejectedCode>> = {
    [coreFieldToFormField(field)]: code,
  };
  return data(
    {
      errors,
      values: readPublishFormValues(form),
      requiredEquipment: readRequiredEquipment(form),
      requiredCredentials: readRequiredCredentials(form),
    },
    { status: 400 },
  );
}

/** Organization 发布失败（#1435）的错误码：页面据此取固定文案；细节
 * （哪个付款方式、网关说了什么）不进响应，只有这一个枚举出门。 */
type OrgPublishErrorCode = "forbidden" | "overLimit" | "noPaymentMethod";

/** 网关抛错后按提交令牌查回 Job，决定怎么回发单页（org 的 402 分支
 *  #1435 / #2006 与个人名义限流分支 #3415 共用）。
 *  - 反推用的查库自己抛错：看不出 Job 的真实状态，不 500、也不回失败
 *    提示（会换新令牌，用户重试可能再建单 / 再扣一次），跳 Job 列表。
 *    日志固定文案只带两个错误名，不带 message。
 *  - 没落库（令牌对不上、表单没带令牌）：没走到扣款（建单在建意图之前），
 *    照常抛出原错误，不伪装成「扣款失败 / 可重试」。
 *  - 不是 paymentFailed（core 结单失败、停在 pendingPayment，意图可能其实
 *    已扣成、之后由 webhook 推成 open）：跳详情页看真实状态，避免换令牌
 *    后用户重试再建一张单、再扣一次。
 *  - 确实是 paymentFailed：回 orgFailureData（payload 与状态码由调用方给）。
 *  日志固定文案只带 jobId 与错误名，不带 error.message / declineCode。 */
async function failedPublishResponse({
  error,
  token,
  logPrefix,
  form,
  payload,
  status,
}: {
  error: unknown;
  token: string | undefined;
  logPrefix: "org" | "personal";
  form: FormData;
  payload: Parameters<typeof orgFailureData>[1];
  status: number;
}) {
  const errorName = error instanceof Error ? error.name : typeof error;
  let failedJob: Job | undefined;
  if (token !== undefined) {
    try {
      failedJob = await getServerRepository().findJobBySubmissionToken(token);
    } catch (lookupError) {
      const lookupErrorName =
        lookupError instanceof Error ? lookupError.name : typeof lookupError;
      console.error(
        `${logPrefix} publish lookup failed: ${errorName} / ${lookupErrorName}`,
      );
      return redirect("/requester/jobs");
    }
  }
  if (failedJob === undefined) {
    throw error;
  }
  console.error(`${logPrefix} publish failed ${failedJob.id}: ${errorName}`);
  if (failedJob.status !== "paymentFailed") {
    return redirect(`/requester/jobs/${failedJob.id}`);
  }
  return orgFailureData(form, payload, status);
}

/**
 * 发布失败（#1435，#3415 起含个人名义的限流）统一回主表单的 data 形状：
 * 错误码 / 失败标志用独立键（不与 {errors, values} 混——键相同会被 TS
 * 归约吸收，组件里的 in 收窄失效，#395 踩过）；init 显式传状态码。响应
 * 体只有错误码 / 布尔标志与用户自己填的回填值：Job 状态细节、付款方式
 * id、Customer id、网关的 declineCode 与 message 都不出门（本票验收 2）。
 */
function orgFailureData(
  form: FormData,
  payload:
    | { orgError: OrgPublishErrorCode }
    | { orgPaymentFailed: true }
    | { paymentBusy: true },
  status: number,
) {
  return data(
    {
      ...payload,
      values: readPublishFormValues(form),
      requiredEquipment: readRequiredEquipment(form),
      requiredCredentials: readRequiredCredentials(form),
    },
    { status },
  );
}

/** 发布名义选择器的条目（#1431 + #3309）：付款方式与角色只出两个布尔
 *  值，付款方式 id、类型、掩码等仍不出门面。 */
type PublishableOrg = {
  id: string;
  name: string;
  hasPaymentMethod: boolean;
  isAdmin: boolean;
};

/**
 * 所选 Organization 没绑付款方式的提前提示（#3309，warning）：管理员
 * 自己就能设置，给「去设置付款方式」入口；成员看到「联系管理员」。
 * org 不是 undefined 且 hasPaymentMethod 恰为 false 才出——缺键或脏值
 * （旧 actionData / 静态渲染）按已绑定处理，不误拦；名单里找不到的名义
 * 也由服务端 403 / 409 把关。
 */
function NoPaymentMethodWarning({
  org,
  lang,
}: {
  org: PublishableOrg | undefined;
  lang: Lang;
}) {
  if (org?.hasPaymentMethod !== false) {
    return null;
  }
  // 间距包在外层 div 上：className 走 Alert 的 rest 展开会改变属性顺序
  // （测试的标记断言按 role 开标签定位）。
  if (org.isAdmin === true) {
    return (
      <div className="mt-4">
        <Alert
          tone="warning"
          title={t(
            lang,
            "requester.postJob.orgError.noPaymentMethodAdmin.title",
          )}
        >
          <p>{t(lang, "requester.postJob.orgError.noPaymentMethodAdmin.body")}</p>
          <Button
            as="link"
            to={`/requester/organizations/${org.id}/payment-method`}
            variant="secondary"
            className="mt-2"
          >
            {t(lang, "requester.postJob.orgError.noPaymentMethodAdmin.link")}
          </Button>
        </Alert>
      </div>
    );
  }
  return (
    <div className="mt-4">
      <Alert
        tone="warning"
        title={t(lang, "requester.postJob.orgError.noPaymentMethod.title")}
      >
        <p>{t(lang, "requester.postJob.orgError.noPaymentMethod.body")}</p>
      </Alert>
    </div>
  );
}

// 地址补全的 fetcher（#830）每次 POST 到 /requester/address-lookup 返回后，
// React Router 默认会重跑本页 loader（categories、credentialTypes、开放阶段
// 配置都要查库），防抖后每输入一轮就多一轮读库。候选查询不改本页数据，
// 这类提交不重跑；其余提交仍按默认规则。
export function shouldRevalidate({
  formAction,
  actionResult,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (formAction === "/requester/address-lookup") {
    return false;
  }
  // 网络中断（#3133）：中断结果按 200 处理、框架默认会重跑 loader，而
  // 中断还在时 loader 的 .data GET 也失败，整页照样跳 500；而且重跑会让
  // loader 生成新 submissionToken，确认步骤带着新令牌重试，服务端去重
  // 挡不住、会再建一张待付款单。返回 false 留在原页，重试沿用原令牌。
  if (isNetworkErrorResult(actionResult)) {
    return false;
  }
  // Organization 发布失败（#1435，验收 3）：4xx / 402 的 action 结果默认
  // 不重跑 loader，主表单会沿用失败那次的提交令牌——结果里带 orgError /
  // orgPaymentFailed 时强制重跑，换成 loader 新生成的令牌，重试才不会被
  // 令牌去重挡下。普通 400（表单字段错误）维持默认。个人名义的限流
  // （#3415，503）同理：503 默认不重跑 loader，重试要换新令牌才能过
  // 令牌去重（失败的单已结成 paymentFailed，按令牌查回的会是它）。
  if (
    typeof actionResult === "object" &&
    actionResult !== null &&
    ("orgError" in actionResult ||
      "orgPaymentFailed" in actionResult ||
      "paymentBusy" in actionResult)
  ) {
    return true;
  }
  return defaultShouldRevalidate;
}

export default function RequesterNewJobPage() {
  const {
    lang,
    defaults,
    prefill,
    openPhaseConfig,
    now,
    paymentsAvailable,
    testPaymentMode,
    submissionToken,
    categories,
    credentialTypes,
    organizations,
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof clientAction>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";

  // 网络中断（#3133）：中断结果不带 review / values / errors，照它渲染会
  // 把确认步骤换回主表单——主表单重挂载，字段值全部丢回初值。记住上一
  // 次非中断的 actionData，中断时继续以它渲染（ReviewStep 树中位置不变、
  // 不重挂载，隐藏字段 review.submissionToken 沿用原值）。render-phase
  // setState 写法与下面 cleared 的重置同款；actionData 变回非中断结果
  //（重试成功 / 新的 400）时换回最新值。
  const [displayedResult, setDisplayedResult] = useState(actionData);
  if (displayedResult !== actionData && !isNetworkErrorResult(actionData)) {
    setDisplayedResult(actionData);
  }
  const networkError = isNetworkErrorResult(actionData);
  // actionData 是 400（errors + values）、503（paymentsUnavailable）、确认
  // 步骤（review）与返回修改（values，200）的并集，先确认是对象再 in 收窄：
  // 历史上 action 返回过裸 Response / 非对象值，in 对它们抛 TypeError 会把
  // 页面变成 500（#226）。
  const formResult = formResultOf(displayedResult);
  // 400 的 values 与 edit 步骤的 edit 都回填表单（同一形状，两个入口）。
  // 送货字段（#598）与 dropoffLookupId（#1833）是 Partial：
  // readPublishFormValues 只在 delivery 类读取，别的 Category 回填里没有
  // 这组键。
  let values: PublishFormValues | undefined;
  if (formResult !== undefined && "values" in formResult) {
    values = formResult.values;
  } else if (formResult !== undefined && "edit" in formResult) {
    values = formResult.edit;
  }
  // Organization 发布失败（#1435）：orgError 的三个枚举值与
  // orgPaymentFailed 各对应一条固定文案——页面里没有可拼的材料，action
  // 回包里本来就没有网关细节（declineCode、error message、付款方式 id）。
  // 未知错误码 / 非 true 的标志按没有处理（脏 actionData 防线，#226 口径）。
  // #3309 起 noPaymentMethod 按提交人的角色分两套文案：管理员看到
  // 「去设置付款方式」入口，成员看到「联系管理员」。#3415 起
  // publishAlert（原 orgAlert）也装个人名义的限流提示；还可能带一个
  // 设置入口链接（只有管理员那套有）。paymentBusy 只会单独出现（action
  // 回包一次只有一个标志），挂在同一条链上复用同一个渲染块。
  let publishAlert:
    | { title: string; body: string; link?: { href: string; label: string } }
    | undefined;
  if (
    formResult !== undefined &&
    "orgPaymentFailed" in formResult &&
    formResult.orgPaymentFailed === true
  ) {
    publishAlert = {
      title: t(lang, "requester.postJob.orgError.paymentFailed.title"),
      body: t(lang, "requester.postJob.orgError.paymentFailed.body"),
    };
  } else if (
    formResult !== undefined &&
    "paymentBusy" in formResult &&
    formResult.paymentBusy === true
  ) {
    // 个人名义遇网关限流（#3415）：限流时请求没被受理、必然没扣款，
    // 文案据此写「未扣款」；细节（重试次数、网关 message）不出门。
    publishAlert = {
      title: t(lang, "requester.postJob.paymentBusy.title"),
      body: t(lang, "requester.postJob.paymentBusy.body"),
    };
  } else if (formResult !== undefined && "orgError" in formResult) {
    const code = formResult.orgError;
    if (code === "forbidden" || code === "overLimit") {
      publishAlert = {
        title: t(lang, `requester.postJob.orgError.${code}.title`),
        body: t(lang, `requester.postJob.orgError.${code}.body`),
      };
    } else if (code === "noPaymentMethod") {
      // 提交的名义按回填的 onBehalfOf 从 loader 列表找（409 后
      // shouldRevalidate 强制重跑 loader，列表是新的）；找不到（名义已
      // 不在可发布列表、旧 actionData 缺键）按成员文案，不给入口。
      const submittedOrgId = values?.onBehalfOf;
      const submittedOrg =
        typeof submittedOrgId === "string" && submittedOrgId !== ""
          ? organizations.find((organization) => organization.id === submittedOrgId)
          : undefined;
      if (submittedOrg?.isAdmin === true) {
        publishAlert = {
          title: t(
            lang,
            "requester.postJob.orgError.noPaymentMethodAdmin.title",
          ),
          body: t(lang, "requester.postJob.orgError.noPaymentMethodAdmin.body"),
          link: {
            href: `/requester/organizations/${submittedOrg.id}/payment-method`,
            label: t(
              lang,
              "requester.postJob.orgError.noPaymentMethodAdmin.link",
            ),
          },
        };
      } else {
        publishAlert = {
          title: t(lang, "requester.postJob.orgError.noPaymentMethod.title"),
          body: t(lang, "requester.postJob.orgError.noPaymentMethod.body"),
        };
      }
    }
  }
  // 确认步骤（#395）：review 存在时渲染确认视图替代表单。outOfArea（#382）
  // 只在确认步骤有：静态渲染的旧 actionData 可能缺这个键，按 false 处理。
  const review =
    formResult !== undefined && "review" in formResult
      ? formResult.review
      : undefined;
  const outOfArea =
    formResult !== undefined && "review" in formResult
      ? formResult.outOfArea === true
      : false;
  // 费率已更新（#3425）：只在「费率已更新」分支的回包上有这个键（脏
  // actionData / 静态渲染的旧回包按没有处理），确认步骤顶部渲染提示。
  const feeRatesChanged =
    formResult !== undefined &&
    "review" in formResult &&
    "feeRatesChanged" in formResult
      ? formResult.feeRatesChanged === true
      : false;
  // 单张上限超限（#3722，PAY-027）：只在 review 回包上有这个键（脏
  // actionData / 静态渲染的旧回包按没有处理），确认步骤渲染提示并禁用
  // 发布按钮。上限金额不下发，回包里只有这个布尔值。
  const overLimit =
    formResult !== undefined &&
    "review" in formResult &&
    "overLimit" in formResult
      ? formResult.overLimit === true
      : false;
  // 确认步骤的预计公开时间按实际候选显示（#1612）：静态渲染的旧
  // actionData 可能缺这个键或值不是 boolean，按没有处理——ExpectedPublicAtRow
  // 不传 candidates 时按两段都有候选算上限（表单右栏同款）。
  const publicPhaseCandidates =
    formResult !== undefined && "review" in formResult
      ? formResult.publicPhaseCandidates
      : undefined;
  const candidates: PublicPhaseCandidates | undefined =
    publicPhaseCandidates !== undefined &&
    typeof publicPhaseCandidates.favorite === "boolean" &&
    typeof publicPhaseCandidates.priority === "boolean"
      ? {
          favorite: publicPhaseCandidates.favorite,
          priority: publicPhaseCandidates.priority,
        }
      : undefined;
  // requiredEquipment 多选（#383）的勾选值走单独通道（不进 values）：
  // 400 回填、edit 返回修改、review 确认步骤都带；静态渲染的旧
  // actionData 可能缺这个键或不是数组，按没有勾选处理。
  const checkedEquipment: string[] =
    formResult !== undefined &&
    "requiredEquipment" in formResult &&
    Array.isArray(formResult.requiredEquipment)
      ? formResult.requiredEquipment.filter(
          (value): value is string => typeof value === "string",
        )
      : [];
  // requiredCredentials 多选（#500）走同一条通道，写法同上。
  const checkedCredentials: string[] =
    formResult !== undefined &&
    "requiredCredentials" in formResult &&
    Array.isArray(formResult.requiredCredentials)
      ? formResult.requiredCredentials.filter(
          (value): value is string => typeof value === "string",
        )
      : [];
  // 回填优先级（#637）：400 / 返回修改的 values 最高；其次重新发布的
  // prefill（?from=本人的单，loader 已按归属裁剪）；最后默认值。date /
  // start / end 不在 prefill 里，重新发布也要重新选时间。
  const fieldValue = (
    field: PublishField | DeliveryField,
    fallback = "",
  ): string => values?.[field] ?? prefill?.[field] ?? fallback;
  // 这次 actionData 之后用户改过的字段（#2424）：400 回包的错误只来自上
  // 一次提交，改了字段就立即不再显示这个字段的错误，不用等下一次提交。
  // displayedResult 的引用只在新的非中断 action 返回时才变，按引用比较、
  // 渲染期重置（React 的 render-phase update，同一组件内条件触发）：下一
  // 次提交返回新 actionData 时清空，新错误按新结果显示。键在 displayedResult
  // 而不是 actionData：网络中断（#3133）时结果停在上一次的，不重置。
  const [cleared, setCleared] = useState<{
    source: typeof displayedResult;
    fields: PublishErrorField[];
  }>({ source: displayedResult, fields: [] });
  if (cleared.source !== displayedResult) {
    setCleared({ source: displayedResult, fields: [] });
  }
  const changedFields =
    cleared.source === displayedResult ? cleared.fields : [];
  const markChanged = (field: PublishErrorField) => {
    setCleared(({ source, fields }) => ({
      source,
      fields: fields.includes(field) ? fields : [...fields, field],
    }));
  };
  // 显示用的错误（#2424）：clearFieldErrors 按改过的字段去掉 400 回包里
  // 的键；地址组（取货 / 送达各四列）任一列改动整组清——Core 把地址整组
  // 各报成一个键、coreFieldToFormField 挂到街道上，不清整组的话改 suburb
  // 清不掉挂在街道上的错误。
  const visibleErrors =
    formResult !== undefined && "errors" in formResult
      ? clearFieldErrors(formResult.errors, changedFields)
      : undefined;
  const errorText = (
    field: PublishErrorField,
  ): string | undefined => {
    // 400 的两个来源：表单解析失败的 PublishErrorCode、Core 拒绝发布的
    // PublishJobRejectedCode（#225），都走同一组 requester.postJob.error.* 文案；
    // categoryId 的 required / categoryRequired（#316 Core 必填兜底）用
    // category 字段自己的文案（#305）。
    const code: PublishErrorCode | PublishJobRejectedCode | undefined =
      visibleErrors?.[field];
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
  //
  // 慢水合保留用户已选的值（#3507）：受控初值用 fieldValue，慢网 / 慢机
  // 上用户在水合前选好的 Category、填的价格会在水合提交时被 React 改回
  // prop（state 的空值）而悄悄清空。首次渲染必须与 SSR 输出一致——若直接
  // 拿 DOM 值当初值，汇总卡、Category 说明区与服务端 HTML 不同，React 报
  // hydration mismatch 并在客户端整棵重建，水合前填的 Job title 等非受控
  // 字段随之丢失。所以：惰性初始化时（水合提交之前，DOM 还是用户操作后的
  // 样子）由 preHydrationValue 从本页表单读回、只存起来；state 仍用
  // fieldValue 渲染，水合完成后在 layout effect 里（绘制前，不闪）再写进
  // state。服务端渲染、客户端导航进来（其他页面也有 name="price"）等情况
  // preHydrationValue 回落 fieldValue，effect 里写回的就是原值。#3553 起
  // 本页全部受控字段都接上了读回：price、categoryId、date、start、
  // onBehalfOf（publishAs）与取货 / 送达各四个地址字段；end 是非受控的
  // defaultValue，水合不会改它，不在其中。地址组整包传给
  // useAddressAutocomplete，写回在 hook 里做（见该文件）。
  const [preHydration] = useState(() => {
    const form: HTMLFormElement | null =
      typeof document === "undefined"
        ? null
        : document.querySelector('form[data-form="post-job"]');
    const field = (name: string, fallback: string): string =>
      preHydrationValue(form, name, fallback);
    return {
      price: field("price", fieldValue("price")),
      categoryId: field("categoryId", fieldValue("categoryId")),
      date: field("date", fieldValue("date", defaults.date)),
      start: field("start", fieldValue("start", defaults.start)),
      onBehalfOf: field("onBehalfOf", fieldValue("onBehalfOf")),
      pickupAddress: {
        street: field("addressStreet", fieldValue("addressStreet")),
        suburb: field("addressSuburb", fieldValue("addressSuburb")),
        city: field("addressCity", fieldValue("addressCity")),
        postcode: field("addressPostcode", fieldValue("addressPostcode")),
      },
      dropoffAddress: {
        street: field("dropoffStreet", fieldValue("dropoffStreet")),
        suburb: field("dropoffSuburb", fieldValue("dropoffSuburb")),
        city: field("dropoffCity", fieldValue("dropoffCity")),
        postcode: field("dropoffPostcode", fieldValue("dropoffPostcode")),
      },
    };
  });
  const [price, setPrice] = useState(fieldValue("price"));
  // #982：invalidPrice / priceNotPositive 失焦后才提示，priceTouched 记录
  // 价格框是否失焦过（初值 / 400 回填都算未失焦，中间态不闪错）。
  const [priceTouched, setPriceTouched] = useState(false);
  const [categoryId, setCategoryId] = useState(fieldValue("categoryId"));
  // 发布名义（#1434）：同 Category 一样存 state，400 回填后保持用户选的
  // 那项；初值走 fieldValue（edit 返回修改带回原选择）。loader 每次进页
  // 都下发完整列表，不记上次的选择（#1128 的代拍板）。
  const [publishAs, setPublishAs] = useState(fieldValue("onBehalfOf"));
  // 带回的名义已不在可发布列表里（#2007：填表期间授权被撤销、403 后
  // loader 重跑）：不静默退回「以个人名义」，下拉保留一项不可用选项并
  // 保持选中，再提交由命令层照旧 403。每次渲染按最新列表现算，不进
  // state。回显的 id 是不可信原值，只放进 option 的 value，不进文字。
  const echoedOrgId = fieldValue("onBehalfOf");
  const unavailableOrgId =
    echoedOrgId !== "" &&
    !organizations.some((organization) => organization.id === echoedOrgId)
      ? echoedOrgId
      : undefined;
  // #3309：当前选中的发布名义（空串 = 个人名义）没绑付款方式时，页面
  // 一进入（含默认与 400 / edit 回填）就提示并阻止提交；只认恰为 false
  // ——缺键或脏值按已绑定处理，不误拦。发布时的服务端 409 仍是兜底。
  const selectedOrg =
    publishAs === ""
      ? undefined
      : organizations.find((organization) => organization.id === publishAs);
  const noPaymentMethodSelected = selectedOrg?.hasPaymentMethod === false;
  // 发布报错（#1435）不被顶栏遮挡（#3309）：提示出现时滚到它，容器上的
  // scroll-mt-20 预留顶栏高度（h-14 md:h-16）。依赖「是否出现 + 哪一条」
  // 而不是对象本身——publishAlert 每次渲染重建，按对象依赖会在每次击键触发
  // 的重渲染里反复滚动。
  const publishAlertRef = useRef<HTMLDivElement>(null);
  const publishAlertKey = publishAlert === undefined ? "" : publishAlert.title;
  useEffect(() => {
    if (publishAlertKey !== "") {
      publishAlertRef.current?.scrollIntoView({ block: "start" });
    }
  }, [publishAlertKey]);
  // Time Window 的 date / start（#736）：受控才能让右栏的预计公开时间随
  // 输入实时变（非受控读不到当前值）；初值仍走 fieldValue，400 回填与
  // edit 返回修改的回填不变。
  const [date, setDate] = useState(fieldValue("date", defaults.date));
  const [start, setStart] = useState(fieldValue("start", defaults.start));
  // 地址联想补全（#830、#1833、#1834）：取货、送达各调一次
  // useAddressAutocomplete（逻辑抽在 app/requester/address-autocomplete.tsx），
  // 两组的 fetcher、ref 与 state 完全独立。初值仍走 fieldValue（400 回填、
  // edit 返回修改、prefill 的回填不变）；候选 id 初值来自 values（400 回填
  // 与 edit 带回原 id——地址没变就照常回查；prefill 不带回 id：旧 Job 不
  // 存候选 id，回查不到就不存坐标）。手改清 id 的范围不同：取货 city 不清
  //（#1833 起的现有行为，服务端回查比对兜底），送达四个都清（本票要求）。
  // 送货组无条件调用：非送货类初值都是空串，hook 只在浏览器里发请求，
  // 不渲染就没有副作用。
  const pickupAddress = useAddressAutocomplete({
    initial: {
      street: fieldValue("addressStreet"),
      suburb: fieldValue("addressSuburb"),
      city: fieldValue("addressCity"),
      postcode: fieldValue("addressPostcode"),
    },
    initialLookupId: values?.addressLookupId ?? "",
    clearsLookupId: { street: true, suburb: true, city: false, postcode: true },
    // 用户改了任一取货地址列（或选中候选）就记一笔（#2424）：整组展开、
    // 清掉取货地址上的错误，见 markChanged / clearFieldErrors。
    onEdit: () => markChanged("addressStreet"),
    preHydration: preHydration.pickupAddress,
  });
  const dropoffAddress = useAddressAutocomplete({
    initial: {
      street: fieldValue("dropoffStreet"),
      suburb: fieldValue("dropoffSuburb"),
      city: fieldValue("dropoffCity"),
      postcode: fieldValue("dropoffPostcode"),
    },
    initialLookupId: values?.dropoffLookupId ?? "",
    clearsLookupId: { street: true, suburb: true, city: true, postcode: true },
    // 同取货组：改动记 street 一笔，清错时展开成送达四列（#2424）。
    onEdit: () => markChanged("dropoffStreet"),
    preHydration: preHydration.dropoffAddress,
  });
  // 只在挂载时补一次（#3507，#3553 扩到全部受控字段）：之后的输入、400
  // 回填各自更新 state。放在全部相关 state 声明之后，一次写回五个；
  // 地址两组的写回在 useAddressAutocomplete 里。
  useLayoutEffect(() => {
    setPrice(preHydration.price);
    setCategoryId(preHydration.categoryId);
    setDate(preHydration.date);
    setStart(preHydration.start);
    setPublishAs(preHydration.onBehalfOf);
  }, [preHydration]);
  // 送货类（#598，#12 的决定 1）：Category 受控值是 delivery 时才渲染
  // 送货字段组（条件渲染，不用 CSS 隐藏——改选别的 Category 后请求体里
  // 不能再带这些字段）。判断不 trim，与 parsePublishForm / Core 同一口径。
  const isDelivery = categoryId === "delivery";
  // 客户端价格边界提示（#228）：与服务端共用 parsePrice（同一判定、同一
  // 上限常量），提交前后提示的错误码一致；输入 trim 后为空时不判定、
  // 不提示。得到错误码时金额按解析失败处理：汇总卡不照常显示超限金额。
  const parsedPrice =
    price.trim() === "" ? undefined : parsePrice(price);
  // #982：invalidPrice / priceNotPositive 是输入过程会经过的中间态，只在
  // 失焦后显示（visiblePriceError）；priceTooHigh 仍即时显示。
  const clientPriceError = visiblePriceError(price, priceTouched);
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
  // 支付手续费（#2993，ADR 0033 §6）：基数 = 价格 + Service Fee，费率按
  // 所选 Category 的覆盖模式下发（#3044：off 0/0、custom 自己的、跟随
  // 全局用全局生效值）。与服务端 publishJob 用同一个 paymentFeeFor（内部
  // 就是 serviceFeeFor），前端实时算的取整和服务端落库一致；价格无效时
  // 同上不算。
  const paymentFeeCents =
    priceCents !== null && selected !== undefined
      ? paymentFeeFor(priceCents + serviceFeeCents, selected.paymentFeeRate)
      : 0;
  // 显示优先级（#2424 起统一走一套）：客户端错误码优先；服务端的价格
  // 错误经 errorText——价格框 onChange 已 markChanged，改过价格后旧错误
  // 不再挂着（原先另有一份「与 400 回填值比较」的写法，两套叠加会互相
  // 出错，只留这一套）。Field.error 只放一条字符串。
  const priceErrorText =
    clientPriceError !== undefined
      ? t(lang, `requester.postJob.error.${clientPriceError}`)
      : errorText("price");

  // Price Guide（#395）：所选 Category 配了区间时，价格框下方实时显示
  // 区间；低于下限时同处显示偏低提示（含百分比，四舍五入到整数）。价格
  // 无效（为空 / 解析失败）时不判定；判定抽成纯函数与确认步骤共用。
  const guideHint =
    priceCents !== null && selected !== undefined
      ? priceGuideHint(priceCents, selected.priceGuide)
      : undefined;

  const priceLabels = {
    jobPrice: t(lang, "common.term.jobPrice"),
    serviceFee: t(lang, "common.term.serviceFee"),
    paymentFee: t(lang, "common.term.paymentFee"),
    total: t(lang, "common.price.total"),
  };

  // 确认步骤（#395）：review 存在时替代表单（表单值在确认视图里以 hidden
  // 字段保留，「返回修改价格」经 action 的 intent=edit 走 400 同款 values
  // 回填通道回到表单）。
  if (review !== undefined) {
    return (
      <div className="flex flex-col gap-6">
        <PageHeader
          title={t(lang, "requester.postJob.title")}
          description={t(lang, "requester.postJob.description")}
        />
        {/* 网络中断（#3133）：确认步骤的「发布」中断后留在本步骤（组件
            不重挂载、隐藏令牌不变，再点一次即按原令牌重试），提示由
            ReviewStep 紧贴「发布」按钮渲染（手机上按钮在页底，提示放页头
            下点完落在视口外）。 */}
        <ReviewStep
          networkError={networkError}
          lang={lang}
          paymentsAvailable={paymentsAvailable}
          testPaymentMode={testPaymentMode}
          openPhaseConfig={openPhaseConfig}
          now={now}
          candidates={candidates}
          review={review}
          requiredEquipment={checkedEquipment}
          requiredCredentials={checkedCredentials}
          outOfArea={outOfArea}
          feeRatesChanged={feeRatesChanged}
          overLimit={overLimit}
          categories={categories}
          organizations={organizations}
          submitting={submitting}
          priceLabels={priceLabels}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "requester.postJob.title")}
        description={t(lang, "requester.postJob.description")}
      />
      {/* 发布失败提示（#1435，#3415 起含个人名义的限流）：打断性提示在
          页头之下、主表单之上，role="alert" 由 Alert 的 destructive 色调
          给出。确认步骤不渲染它——失败只从 intent=publish 回来，回包里
          没有 review，走不到这个分支。#3309：包一层带 scroll-mt-20 的
          容器，出现时滚进视口，顶部不被顶栏遮住；管理员那套
          noPaymentMethod 文案带「去设置付款方式」入口。 */}
      {publishAlert !== undefined && (
        <div ref={publishAlertRef} className="scroll-mt-20">
          <Alert tone="destructive" title={publishAlert.title}>
            {publishAlert.body}
            {publishAlert.link !== undefined && (
              <Button
                as="link"
                to={publishAlert.link.href}
                variant="secondary"
                className="mt-2"
              >
                {publishAlert.link.label}
              </Button>
            )}
          </Alert>
        </div>
      )}
      {/* 名义已不可用（#2007）：与 403 的 publishAlert 同时出现时两条都保留。 */}
      {unavailableOrgId !== undefined && (
        <Alert
          tone="warning"
          title={t(lang, "requester.postJob.publishAs.unavailable.title")}
        >
          {t(lang, "requester.postJob.publishAs.unavailable.body")}
        </Alert>
      )}
      {/* PC 两栏：左侧表单（≤640px），右侧汇总卡 + 付款区块；手机单栏，
          汇总卡与提交按钮自然落在表单底部（pages/requester.md 第 2 节）。 */}
      <Form
        method="post"
        // 本页专用标识（#3507）：preHydrationValue 惰性初始化时只在主表单
        // 里按 name 找控件，不去确认步骤的表单（没有这些控件）或别的页面
        // 翻同名控件。
        data-form="post-job"
        className="grid items-start gap-6 lg:grid-cols-[minmax(0,640px)_20rem] lg:gap-8"
      >
        {/* 提交令牌（#1433）：只用 loader 本次的新令牌，不用 400 回填的
            fieldValue（那是用户提交的不可信原值，回填后会一直 400）；
            400 与 edit 都没落库，换新令牌没有代价。 */}
        <input type="hidden" name="submissionToken" value={submissionToken} />
        {/* 选中的候选 id（#1833）：只给服务端回查坐标用，不是用户数据。
            手改地址时 onChange 已清空；服务端回查比对不一致也不存坐标。 */}
        <input
          type="hidden"
          name="addressLookupId"
          value={pickupAddress.lookupId}
        />
        <div className="flex flex-col gap-6">
          {/* 照片错误（#2301）：发布请求带的照片不合规时 400 回主表单。
              照片控件在确认步骤、主表单没有照片控件，已选的照片也已丢失
              ——错误文案下补一句回确认步骤重选的提示。写法照字段错误
              （text-destructive），提示是普通帮助文字、不算错误。 */}
          {errorText("photos") !== undefined && (
            <div>
              <p className="mt-1.5 text-[13px] text-destructive">
                {errorText("photos")}
              </p>
              <p className="mt-1.5 text-[13px] text-muted-foreground">
                {t(lang, "requester.postJob.error.photosRetake")}
              </p>
            </div>
          )}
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
                    onChange={(event) => {
                      markChanged("categoryId");
                      setCategoryId(event.target.value);
                    }}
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
                    onChange={() => markChanged("title")}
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
                    onChange={() => markChanged("description")}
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
                    value={date}
                    onChange={(event) => {
                      markChanged("date");
                      setDate(event.target.value);
                    }}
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
                    value={start}
                    onChange={(event) => {
                      markChanged("start");
                      setStart(event.target.value);
                    }}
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
                    onChange={() => markChanged("end")}
                  />
                )}
              </Field>
            </div>
            {/* 地址四字段（#382）：street 占整行，suburb / city / postcode
                一行自适应；maxLength 只是体验提示，边界在服务端
                （MAX_ADDRESS_FIELD_LENGTH 与 core 的 normalizeJobAddress
                共用同一常量）。送货类（#598）时这四字段是取货地址，
                加小标题区分，后面接送达地址与货物信息（#12 的决定 1：
                现有地址四列即取货地址）。 */}
            <div className="mt-4 flex flex-col gap-4">
              {isDelivery && (
                <h3 className="text-sm font-medium">
                  {t(lang, "requester.postJob.section.pickupAddress")}
                </h3>
              )}
              <Field
                label={t(lang, "requester.postJob.field.addressStreet")}
                error={errorText("addressStreet")}
                // 输入说明（#2450）：Field 把 help 渲染成 `${id}-help`
                // 并合进 aria-describedby，经 control 铺到 Input 上。
                help={t(lang, "requester.postJob.address.streetHelp")}
              >
                {(control) => (
                  <Input
                    {...control}
                    name="addressStreet"
                    maxLength={MAX_ADDRESS_FIELD_LENGTH}
                    // 关掉浏览器原生自动填充：两层候选叠在一起会互相挡
                    //（写法同下面的送达地址字段）。
                    autoComplete="off"
                    value={pickupAddress.street}
                    onChange={pickupAddress.onStreetChange}
                    // 候选列表被软键盘 / TabBar 遮住时滚动定位用（#2452）。
                    ref={pickupAddress.streetRef}
                    // combobox 语义（#1071 部分 3）：aria 属性与 control 的
                    // id / aria-describedby / aria-invalid 不冲突，放在
                    // {...control} 之后合进来。
                    role="combobox"
                    aria-expanded={pickupAddress.suggestionsOpen}
                    aria-controls={pickupAddress.listId}
                    aria-autocomplete="list"
                    aria-activedescendant={
                      pickupAddress.activeIndex >= 0
                        ? `${pickupAddress.listId}-option-${pickupAddress.activeIndex}`
                        : undefined
                    }
                    onKeyDown={pickupAddress.onStreetKeyDown}
                    // 失焦（含点外面）关闭；候选的 onMouseDown 有
                    // preventDefault，点候选不会先触发这里。
                    onBlur={pickupAddress.closeSuggestions}
                  />
                )}
              </Field>
              {/* 候选下拉（#830）：容器常驻便于 SSR 断言与样式稳定，没候选或
                  晚到响应被 shouldShowSuggestions 挡掉时 display:none；
                  listbox / option 语义与高亮在 AddressSuggestionList（#1157：
                  候选项里不再嵌套 button）。#1071 部分 3：高亮跟随
                  aria-activedescendant。 */}
              <AddressSuggestionList
                listId={pickupAddress.listId}
                suggestions={pickupAddress.suggestions}
                activeIndex={pickupAddress.activeIndex}
                open={pickupAddress.suggestionsOpen}
                onSelect={pickupAddress.selectSuggestion}
                label={t(lang, "requester.postJob.address.suggestionsLabel")}
              />
              {/* resolve 映射不到 LINZ 规范名或补全缺字段时只提示、不拦发布
                  （#969 部分 2，原 #955：unmatched 回填上游给的街道和邮编，
                  suburb / city 留给手动填；#1156：缺字段挂 incomplete 的
                  文案）。#1071 部分 3：role=status 容器常驻、只切换文字
                  ——条件挂载的 live region 读屏常常不播报。 */}
              <p role="status" className="text-[13px] text-muted-foreground">
                {addressStatusText(lang, pickupAddress)}
              </p>
              <div className="grid gap-4 sm:grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))]">
                <Field
                  label={t(lang, "requester.postJob.field.addressSuburb")}
                  error={errorText("addressSuburb")}
                >
                  {(control) => (
                    <Input
                      {...control}
                      name="addressSuburb"
                      maxLength={MAX_ADDRESS_FIELD_LENGTH}
                      value={pickupAddress.suburb}
                      onChange={pickupAddress.onSuburbChange}
                    />
                  )}
                </Field>
                <Field
                  label={t(lang, "requester.postJob.field.addressCity")}
                  error={errorText("addressCity")}
                >
                  {(control) => (
                    <Input
                      {...control}
                      name="addressCity"
                      maxLength={MAX_ADDRESS_FIELD_LENGTH}
                      value={pickupAddress.city}
                      onChange={pickupAddress.onCityChange}
                    />
                  )}
                </Field>
                <Field
                  label={t(lang, "requester.postJob.field.addressPostcode")}
                  error={errorText("addressPostcode")}
                >
                  {(control) => (
                    <Input
                      {...control}
                      name="addressPostcode"
                      maxLength={4}
                      value={pickupAddress.postcode}
                      onChange={pickupAddress.onPostcodeChange}
                    />
                  )}
                </Field>
              </div>
              {/* 隐私说明（#830，ADR 0011）：输入的地址会发给 AddressFinder
                  用于联想。 */}
              <p className="text-[13px] text-muted-foreground">
                {t(lang, "requester.postJob.address.privacyNote")}
              </p>
              {/* 送货字段（#598，#1834 加联想补全）：送达地址四字段与取货
                  同一套受控 + combobox 写法（useAddressAutocomplete 的第二
                  个实例），label 带 Drop-off 前缀区分，autoComplete 关掉
                  ——浏览器按 street / suburb 一类通用名自动填充会填成取货
                  地址；Pickup Reference 的 64 与重量的 5 只是体验提示，
                  边界在服务端（PICKUP_REFERENCE 的 {1,64}、
                  CARGO_WEIGHT_STRING 的 1–5 位数字）。cargoSize 用单行
                  input 不用 Textarea：不可见字符在 trim 前查，粘贴的结尾
                  换行会被拒（#597 验收）。非送货类整组不渲染（含 hidden
                  的候选 id），请求体不带这组字段。 */}
              {isDelivery && (
                <>
                  {/* 送达候选 id（#1834）：与取货的 addressLookupId 同一口径
                      ——选中候选后随表单提交，发布时服务端按它回查详情、
                      一致才存送达坐标；手改任一送达字段 onChange 已清空。 */}
                  <input
                    type="hidden"
                    name="dropoffLookupId"
                    value={dropoffAddress.lookupId}
                  />
                  <h3 className="text-sm font-medium">
                    {t(lang, "requester.postJob.section.dropoffAddress")}
                  </h3>
                  <Field
                    label={t(lang, "requester.postJob.field.dropoffStreet")}
                    error={errorText("dropoffStreet")}
                    // 输入说明（#2450）：与取货街道共用同一段文案。
                    help={t(lang, "requester.postJob.address.streetHelp")}
                  >
                    {(control) => (
                      <Input
                        {...control}
                        name="dropoffStreet"
                        maxLength={MAX_ADDRESS_FIELD_LENGTH}
                        autoComplete="off"
                        value={dropoffAddress.street}
                        onChange={dropoffAddress.onStreetChange}
                        ref={dropoffAddress.streetRef}
                        // combobox 语义（#1834）：aria 属性与 {...control}
                        // 不冲突，放在它之后；写法与上面的取货街道一致。
                        role="combobox"
                        aria-expanded={dropoffAddress.suggestionsOpen}
                        aria-controls={dropoffAddress.listId}
                        aria-autocomplete="list"
                        aria-activedescendant={
                          dropoffAddress.activeIndex >= 0
                            ? `${dropoffAddress.listId}-option-${dropoffAddress.activeIndex}`
                            : undefined
                        }
                        onKeyDown={dropoffAddress.onStreetKeyDown}
                        onBlur={dropoffAddress.closeSuggestions}
                      />
                    )}
                  </Field>
                  <AddressSuggestionList
                    listId={dropoffAddress.listId}
                    suggestions={dropoffAddress.suggestions}
                    activeIndex={dropoffAddress.activeIndex}
                    open={dropoffAddress.suggestionsOpen}
                    onSelect={dropoffAddress.selectSuggestion}
                    label={t(
                      lang,
                      "requester.postJob.address.dropoffSuggestionsLabel",
                    )}
                  />
                  {/* 补全提示（#1834）：文案与取货共用，role=status 容器
                      常驻、只切换文字。 */}
                  <p
                    role="status"
                    className="text-[13px] text-muted-foreground"
                  >
                    {addressStatusText(lang, dropoffAddress)}
                  </p>
                  <div className="grid gap-4 sm:grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))]">
                    <Field
                      label={t(lang, "requester.postJob.field.dropoffSuburb")}
                      error={errorText("dropoffSuburb")}
                    >
                      {(control) => (
                        <Input
                          {...control}
                          name="dropoffSuburb"
                          maxLength={MAX_ADDRESS_FIELD_LENGTH}
                          autoComplete="off"
                          value={dropoffAddress.suburb}
                          onChange={dropoffAddress.onSuburbChange}
                        />
                      )}
                    </Field>
                    <Field
                      label={t(lang, "requester.postJob.field.dropoffCity")}
                      error={errorText("dropoffCity")}
                    >
                      {(control) => (
                        <Input
                          {...control}
                          name="dropoffCity"
                          maxLength={MAX_ADDRESS_FIELD_LENGTH}
                          autoComplete="off"
                          value={dropoffAddress.city}
                          onChange={dropoffAddress.onCityChange}
                        />
                      )}
                    </Field>
                    <Field
                      label={t(
                        lang,
                        "requester.postJob.field.dropoffPostcode",
                      )}
                      error={errorText("dropoffPostcode")}
                    >
                      {(control) => (
                        <Input
                          {...control}
                          name="dropoffPostcode"
                          maxLength={4}
                          autoComplete="off"
                          value={dropoffAddress.postcode}
                          onChange={dropoffAddress.onPostcodeChange}
                        />
                      )}
                    </Field>
                  </div>
                  <Field
                    label={t(lang, "requester.postJob.field.pickupReference")}
                    help={t(lang, "requester.postJob.field.pickupReference.help")}
                    error={errorText("pickupReference")}
                  >
                    {(control) => (
                      <Input
                        {...control}
                        name="pickupReference"
                        maxLength={64}
                        defaultValue={fieldValue("pickupReference")}
                        onChange={() => markChanged("pickupReference")}
                      />
                    )}
                  </Field>
                  <div className="grid gap-4 sm:grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))]">
                    <Field
                      label={t(lang, "requester.postJob.field.cargoSize")}
                      help={t(lang, "requester.postJob.field.cargoSize.help")}
                      error={errorText("cargoSize")}
                    >
                      {(control) => (
                        <Input
                          {...control}
                          name="cargoSize"
                          maxLength={MAX_CARGO_SIZE_LENGTH}
                          defaultValue={fieldValue("cargoSize")}
                          onChange={() => markChanged("cargoSize")}
                        />
                      )}
                    </Field>
                    <Field
                      label={t(lang, "requester.postJob.field.cargoWeightKg")}
                      help={t(lang, "requester.postJob.field.cargoWeightKg.help")}
                      error={errorText("cargoWeightKg")}
                    >
                      {(control) => (
                        <Input
                          {...control}
                          name="cargoWeightKg"
                          maxLength={5}
                          inputMode="numeric"
                          defaultValue={fieldValue("cargoWeightKg")}
                          onChange={() => markChanged("cargoWeightKg")}
                        />
                      )}
                    </Field>
                  </div>
                </>
              )}
            </div>
            {/* 所需 Equipment（#383）：四项预置 id 的多选复选框，一项都
                不勾也合法（Core 会在 Job 上省略这个键）；显示名在 common
                字典（Worker 设置页之后共用这一份）。仓库里没有 Checkbox
                组件，用原生 input、配色只用语义 token。 */}
            <fieldset className="mt-4">
              <legend className="block text-sm font-medium">
                {t(lang, "common.equipment.label")}
              </legend>
              <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-x-6">
                {EQUIPMENT_IDS.map((id) => (
                  <label
                    key={id}
                    className="flex min-h-11 items-center gap-2 text-sm"
                  >
                    <input
                      type="checkbox"
                      name="requiredEquipment"
                      value={id}
                      defaultChecked={checkedEquipment.includes(id)}
                      onChange={() => markChanged("requiredEquipment")}
                      className="size-4 accent-primary"
                    />
                    {t(lang, `common.equipment.${id}`)}
                  </label>
                ))}
              </div>
              {errorText("requiredEquipment") !== undefined && (
                <p className="mt-1.5 text-[13px] text-destructive">
                  {errorText("requiredEquipment")}
                </p>
              )}
            </fieldset>
            {/* 所需 Credential（#500）：启用中的类型列表（loader 已按
                界面语言取名称），一项都不勾也合法（Core 会在 Job 上省略
                这个键）；类型存在 / 启用由服务端 Core 把关，下拉只是界面。
                名称来自数据库（ADR 0008），不从 i18n 字典取。写法对齐
                上面的 Equipment fieldset。 */}
            <fieldset className="mt-4">
              <legend className="block text-sm font-medium">
                {t(lang, "requester.postJob.field.requiredCredentials")}
              </legend>
              <p className="mt-1.5 text-[13px] text-muted-foreground">
                {t(
                  lang,
                  "requester.postJob.field.requiredCredentials.help",
                )}
              </p>
              <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-x-6">
                {credentialTypes.map((type) => (
                  <label
                    key={type.id}
                    className="flex min-h-11 items-center gap-2 text-sm"
                  >
                    <input
                      type="checkbox"
                      name="requiredCredentials"
                      value={type.id}
                      defaultChecked={checkedCredentials.includes(type.id)}
                      onChange={() => markChanged("requiredCredentials")}
                      className="size-4 accent-primary"
                    />
                    {type.name}
                  </label>
                ))}
              </div>
              {errorText("requiredCredentials") !== undefined && (
                <p className="mt-1.5 text-[13px] text-destructive">
                  {errorText("requiredCredentials")}
                </p>
              )}
            </fieldset>
          </Card>
          {/* 发布名义（#1128 验收 1，#1434）：默认「以个人名义」（空值），
              后面列 loader 下发的、本人有权以其名义发布的 Organization；
              不属于任何可发布的 Organization 时（列表为空）整块不渲染，
              除非带回的名义已不可用（#2007，仍要保留那项不可用选项）。
              选项只是回显：成员关系与授权在发布时由命令层再查库把关。
              单字段区块：Field 的 label 就是标题，不另配 CardTitle。 */}
          {(organizations.length > 0 || unavailableOrgId !== undefined) && (
            <Card>
              <Field label={t(lang, "requester.postJob.publishAs.label")}>
                {(control) => (
                  <Select
                    {...control}
                    name="onBehalfOf"
                    value={publishAs}
                    onChange={(event) => {
                      markChanged("onBehalfOf");
                      setPublishAs(event.target.value);
                    }}
                  >
                    <option value="">
                      {t(lang, "requester.postJob.publishAs.personal")}
                    </option>
                    {organizations.map((organization) => (
                      <option key={organization.id} value={organization.id}>
                        {organization.name}
                      </option>
                    ))}
                    {/* 不能加 disabled：选中的 disabled 选项不会提交，
                        表单就成了个人发布（#2007）。 */}
                    {unavailableOrgId !== undefined && (
                      <option value={unavailableOrgId}>
                        {t(
                          lang,
                          "requester.postJob.publishAs.unavailable.option",
                        )}
                      </option>
                    )}
                  </Select>
                )}
              </Field>
              {/* #3309：所选企业没绑付款方式时提前提示（页面一进入的默认
                  或回填名义同样生效）；管理员给设置入口，成员提示联系
                  管理员。不适用时返回 null，不占位。 */}
              <NoPaymentMethodWarning org={selectedOrg} lang={lang} />
            </Card>
          )}
          <Card>
            <CardTitle>{t(lang, "requester.postJob.section.price")}</CardTitle>
            <div className="mt-4">
              <Field
                label={t(lang, "requester.postJob.field.price")}
                help={t(
                  lang,
                  // 所选 Category 不收支付手续费（费率 0/0，#3142）时提示
                  // 不提支付手续费（#3021）；没选时按默认收取的口径写。
                  selected !== undefined &&
                    selected.paymentFeeRate.bps === 0 &&
                    selected.paymentFeeRate.fixed === 0
                    ? "requester.postJob.field.price.helpNoPaymentFee"
                    : "requester.postJob.field.price.help",
                )}
                error={priceErrorText}
              >
                {(control) => (
                  <MoneyInput
                    {...control}
                    name="price"
                    value={price}
                    onChange={(event) => {
                      markChanged("price");
                      setPrice(event.target.value);
                    }}
                    onBlur={() => setPriceTouched(true)}
                  />
                )}
              </Field>
              {/* 区间与偏低提示挂在输入框正下方（pages/requester.md 第 2 节），
                  样式对齐 Field 的 help / error；偏低只是提醒，不阻止发布。 */}
              {guideHint !== undefined && (
                <p className="mt-1.5 text-[13px] text-muted-foreground">
                  {t(lang, "requester.postJob.priceGuide.rangePrefix")}
                  {formatNzd(guideHint.range.min, lang)}–
                  {formatNzd(guideHint.range.max, lang)}
                </p>
              )}
              {guideHint !== undefined && "belowByPercent" in guideHint && (
                <p className="mt-1.5 text-[13px] text-warning">
                  {t(lang, "requester.postJob.priceGuide.belowPrefix")}
                  {guideHint.belowByPercent}
                  {t(lang, "requester.postJob.priceGuide.belowSuffix")}
                </p>
              )}
            </div>
          </Card>
        </div>
        <div className="flex flex-col gap-4 lg:sticky lg:top-6">
          <Card>
            {/* #3405（PAY-013）：还没选 Category（含 400 回填下拉外的
                值）就没有费率可算，显示待计算文案而不是 NZ$0.00。 */}
            <PriceBreakdown
              audience="requester"
              jobPriceCents={jobPriceCents}
              serviceFeeCents={serviceFeeCents}
              paymentFeeCents={paymentFeeCents}
              serviceFeePending={
                selected === undefined
                  ? t(lang, "requester.postJob.serviceFeePending")
                  : undefined
              }
              labels={priceLabels}
              lang={lang}
            />
          </Card>
          {/* 预计公开时间（#396，#736 起随 Time Window 输入实时变）：
              汇总卡下的一行，写法对齐 PriceBreakdown 的 label / value 行。 */}
          <ExpectedPublicAtRow
            lang={lang}
            date={date}
            start={start}
            config={openPhaseConfig}
            now={now}
          />
          {/* #1181：「测试支付」提示只在测试模式显示（dev，或生产 +
              放行开关的测试密钥）；生产 live 密钥是真实扣款，不提示。 */}
          {paymentsAvailable && testPaymentMode && (
            <Alert
              tone="warning"
              title={t(lang, "requester.postJob.testPayment.title")}
            >
              {t(lang, "requester.postJob.testPayment.body")}
            </Alert>
          )}
          {/* 网络中断（#3133）：第一步「确认并付款」的中断让主表单留在原地
              （受控 / 非受控字段都保留），提示紧贴按钮之上——手机上按钮在
              长表单底部，放页头下点完看不到。确认步骤与主表单互斥渲染，
              两处 testid 相同不会同时出现。 */}
          {networkError && (
            <p
              role="alert"
              data-testid="post-job-network-error"
              className="text-sm text-destructive"
            >
              {t(lang, "common.error.network")}
            </p>
          )}
          {paymentsAvailable ? (
            <Button
              type="submit"
              name="intent"
              value="review"
              disabled={noPaymentMethodSelected}
              loading={submitting}
              loadingLabel={t(lang, "common.ui.loading")}
            >
              {t(lang, "requester.postJob.submit")}
            </Button>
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

/**
 * 街道框下常驻 role=status 的文字（#2451）：resolve 的补全提示（hintKey）
 * 优先——它说的是刚选中的候选，比「没有找到」更具体；其次是 suggest
 * 0 条的「没有找到」；都没有时为空串（容器常驻，只切换文字）。
 */
function addressStatusText(
  lang: Lang,
  address: { hintKey: AddressHintKey | undefined; noMatch: boolean },
): string {
  if (address.hintKey) return t(lang, address.hintKey);
  if (address.noMatch) return t(lang, "requester.postJob.address.noMatch");
  return "";
}

/**
 * 预计公开时间一行（#396，#736 起按开放阶段算）：表单右栏与确认步骤
 * 共用。两个视图都还没发布，发布时刻取 loader 下发的 now（ISO 字符串），
 * 渲染时不再 new Date()——SSR 与 hydration 输出一致；Time Window 取
 * 表单当前值。预计值：确认步骤传 candidates（action 查库下发的实际候选，
 * #1612），表单右栏不传、按两段都有候选算上限（见 expectedPublicAt）；
 * 解析不出开始时刻（输入还没填完 / 不存在）或结果等于发布时刻（距开始
 * 不足 1 小时，或两段都没有候选）时走「立即」分支。
 */
function ExpectedPublicAtRow({
  lang,
  date,
  start,
  config,
  now,
  candidates,
}: {
  lang: Lang;
  date: string;
  start: string;
  config: OpenPhaseConfig;
  now: string;
  /** 确认步骤才传（#1612）：这张单实际会有的两段候选；不传按上限估计。 */
  candidates?: PublicPhaseCandidates;
}) {
  const publishedAt = new Date(now);
  const startAt = nzLocalToUtc(date, start);
  const publicAt =
    startAt === null
      ? publishedAt
      : expectedPublicAt(publishedAt, startAt, config, candidates);
  return (
    <div className="flex items-baseline justify-between gap-4 text-sm">
      <span className="text-muted-foreground">
        {t(lang, "requester.postJob.publicAt.label")}
      </span>
      <span>
        {publicAt.getTime() === publishedAt.getTime()
          ? t(lang, "requester.postJob.publicAt.immediate")
          : formatDateTime(publicAt, lang)}
      </span>
    </div>
  );
}

/** 确认步骤摘要的 label / value 行（#598）：写法对齐 ExpectedPublicAtRow。 */
function ReviewRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span>{value}</span>
    </div>
  );
}

/**
 * 发布确认步骤（#395，原型 C）：汇总 Job 价格、Service Fee 与合计；价格
 * 低于 Price Guide 下限时显示偏低提示和二选一——「仍按此价发布」（intent=
 * publish，扣款发布）或「返回修改价格」（intent=edit，带回原值回表单）。
 * 表单值全部放进 hidden 字段，两个按钮都是 submit、靠自身的 name/value
 * 区分 intent（无 JS 也能用）。支付不可用（生产配置）时不渲染付款按钮
 * （watch-out），「返回修改价格」不受影响。outOfArea（#382）：suburb 查
 * 不到中心点时显示「Worker 可能看不到」提示，发布按钮照常可点（ADR 0009
 * 查不到的 Job 对所有 Worker 不可见——只提示、不拦发布）。
 */
function ReviewStep({
  networkError,
  lang,
  paymentsAvailable,
  testPaymentMode,
  openPhaseConfig,
  now,
  candidates,
  review,
  requiredEquipment,
  requiredCredentials,
  outOfArea,
  feeRatesChanged,
  overLimit,
  categories,
  organizations,
  submitting,
  priceLabels,
}: {
  /** 「发布」网络中断（#3133）：提示紧贴「发布」按钮之上。 */
  networkError: boolean;
  lang: Lang;
  paymentsAvailable: boolean;
  /** 「测试支付」提示只在测试模式显示（#1181，语义同表单页）。 */
  testPaymentMode: boolean;
  /** 预计公开时间用（#736）：与表单右栏同一份配置与发布时刻。 */
  openPhaseConfig: OpenPhaseConfig;
  now: string;
  /**
   * 这张单实际会有的两段候选（#1612，action 的 review 分支查库下发）：
   * ExpectedPublicAtRow 用它按实际候选显示；缺键（静态渲染的旧
   * actionData）时 undefined，按两段都有候选算上限（表单右栏同款）。
   */
  candidates?: PublicPhaseCandidates;
  /** review 的值来自 readPublishFormValues：送货字段（#598）与
   * dropoffLookupId（#1833）只在 delivery 类时有。 */
  review: PublishFormValues;
  /** 勾选的 Equipment（#383）：渲染成 hidden 字段随「仍按此价发布」提交。 */
  requiredEquipment: string[];
  /** 勾选的 Credential（#500）：与 requiredEquipment 同一条 hidden 通道。 */
  requiredCredentials: string[];
  outOfArea: boolean;
  /** 费率已更新（#3425）：确认页停留期间费率排期生效，publish 被服务端
   * 拦下，顶部提示并按 loader 重跑后的新费率展示金额，等再次确认。 */
  feeRatesChanged: boolean;
  /** 单张上限超限（#3722，PAY-027）：action 按「价格 + Service Fee +
   * 支付手续费」合计与本人上限现算的布尔值；上限金额不下发。超限时
   * 顶部提示并禁用发布按钮，发布时命令层照旧拒绝（兜底）。静态渲染的
   * 旧 actionData 缺键按 false 处理。 */
  overLimit?: boolean;
  categories: {
    id: string;
    serviceFeeRate: ServiceFeeRate;
    paymentFeeRate: ServiceFeeRate;
    priceGuide?: PriceGuideRange;
  }[];
  /** 发布名义回显用（#1434）：与 loader 下发的同一份（#3309 起带两个
   * 布尔值，用于没绑付款方式时禁用发布按钮并给出提示）。 */
  organizations: PublishableOrg[];
  submitting: boolean;
  priceLabels: {
    jobPrice: string;
    serviceFee: string;
    paymentFee: string;
    total: string;
  };
}) {
  // review 只在表单解析成功后由 action 返回，这里仍走同一 parsePrice /
  // serviceFeeFor 防御：金额解析不出时汇总按 NZ$0.00、不算偏低（与表单
  // 的回落一致）；categoryId 不在下拉里时 fee 为 0（发布时由 Core 拒绝）。
  const parsedPrice = parsePrice(review.price);
  const priceCents = "cents" in parsedPrice ? parsedPrice.cents : null;
  const selected = categories.find(
    (category) => category.id === review.categoryId,
  );
  const serviceFeeCents =
    priceCents !== null && selected !== undefined
      ? serviceFeeFor(priceCents, selected.serviceFeeRate)
      : 0;
  // 支付手续费（#2993）：与表单右栏同一套——基数 = 价格 + Service Fee，
  // paymentFeeFor 与服务端 publishJob 一致。
  const paymentFeeCents =
    priceCents !== null && selected !== undefined
      ? paymentFeeFor(priceCents + serviceFeeCents, selected.paymentFeeRate)
      : 0;
  const guideHint =
    priceCents !== null
      ? priceGuideHint(priceCents, selected?.priceGuide)
      : undefined;
  const below =
    guideHint !== undefined && "belowByPercent" in guideHint
      ? guideHint
      : undefined;
  // 发布名义回显（#1434）：选了 Organization 时按 id 从 loader 下发的
  // 列表找名称；找不到（提交后列表已变，如被移出）不显示这一行——发布
  // 时命令层仍会查库把关，这里只是确认步骤的回显。
  const publishAsOrg =
    review.onBehalfOf === ""
      ? undefined
      : organizations.find((organization) => organization.id === review.onBehalfOf);
  // #3309：名义企业没绑付款方式时禁用发布按钮并提示（填单后付款方式被
  // 删除、或旧 actionData 带回 review 的情形）；服务端 409 仍是兜底。
  const publishBlocked = publishAsOrg?.hasPaymentMethod === false;

  return (
    // 与表单左栏同宽（640px）的单列：汇总卡 → 偏低警告 → 付款区 → 按钮。
    // 照片（#2301）随这次发布请求一起提交，multipart 不先上传再带 ref。
    <Form
      method="post"
      encType="multipart/form-data"
      className="flex max-w-[40rem] flex-col gap-6"
    >
      {/* 提交令牌为空（review 请求本来就没带，如部署前打开的旧页面）时
          不输出这个 hidden：带空串去 publish 会被当成非法令牌 400，而
          hidden 字段没有错误位、页面没有任何提示；不带则按「缺失 = 不
          去重」照常发布（#1433 验收补充）。 */}
      {PUBLISH_FIELDS.filter(
        (field) =>
          // 提交令牌（#1433）与发布名义（#1434）空串时不输出：带空串去
          // publish 会被表单层按非法 / 个人名义处理——令牌空串 400 且
          // hidden 字段没有错误位，名义空串本来就该按个人发布（不带键）。
          (field !== "submissionToken" && field !== "onBehalfOf") ||
          review[field] !== "",
      ).map((field) => (
        <input
          key={field}
          type="hidden"
          name={field}
          value={review[field]}
        />
      ))}
      {/* 送货字段（#598）：只在 delivery 类输出 hidden，不并进
          PUBLISH_FIELDS——否则所有 Category 的确认请求都带上这组字段，
          非送货类的请求体就不干净了。旧 actionData 缺送货值时按空串
          提交，parsePublishForm 会以 deliveryFieldMissing 拒回表单。 */}
      {review.categoryId === "delivery" &&
        DELIVERY_FIELDS.map((field) => (
          <input
            key={field}
            type="hidden"
            name={field}
            value={review[field] ?? ""}
          />
        ))}
      {/* 地址候选 id（#1833）：原样带回 publish，服务端按它回查坐标。
          addressLookupId 每个 Category 都带；dropoffLookupId 只在 delivery
          类输出（与送货字段同一口径，非送货类的请求体不带这组字段）。
          静态渲染的旧 actionData 缺键时按空串提交，parseLookupId 按
          「没选中」处理。 */}
      {LOOKUP_ID_FIELDS.filter(
        (field) => field !== "dropoffLookupId" || review.categoryId === "delivery",
      ).map((field) => (
        <input
          key={field}
          type="hidden"
          name={field}
          value={review[field] ?? ""}
        />
      ))}
      {/* 勾选的 Equipment（#383）多值同名 hidden：漏了这里，确认发布时
          勾选会丢（review 的 values 通道装的是单值字段）。 */}
      {requiredEquipment.map((id) => (
        <input key={id} type="hidden" name="requiredEquipment" value={id} />
      ))}
      {/* 勾选的 Credential（#500）多值同名 hidden：同上，漏了就丢。 */}
      {requiredCredentials.map((id) => (
        <input key={id} type="hidden" name="requiredCredentials" value={id} />
      ))}
      {/* 引用金额（#3425）：确认页此刻展示的两项费用（分）原样带回，
          publish 时服务端按生效费率重算并比对，不一致拦下提示。金额算
          不出（未选 Category / 价格解析不出）时不输出，服务端跳过比对
          照旧发布（由 Core 拒绝）。不进 PUBLISH_FIELDS：不参与表单校验，
          读取在 fee-quote 的 readQuotedFees。 */}
      {priceCents !== null && selected !== undefined && (
        <>
          <input
            type="hidden"
            name="quotedServiceFee"
            value={serviceFeeCents}
          />
          <input
            type="hidden"
            name="quotedPaymentFee"
            value={paymentFeeCents}
          />
        </>
      )}
      {/* 费率已更新（#3425）：费率排期在停留期间生效，刚才那次发布被
          服务端拦下（不建 Job、不扣款）；下面的金额已按新费率重算
          （loader 重跑带来新 categories），核对后再次发布即可。 */}
      {feeRatesChanged && (
        <Alert
          tone="warning"
          title={t(lang, "requester.postJob.review.feeRatesChanged.title")}
        >
          <p>{t(lang, "requester.postJob.review.feeRatesChanged.body")}</p>
        </Alert>
      )}
      {/* 单张上限超限（#3722，PAY-027）：合计恰等于上限不算超（服务端
          同一口径）；提示沿用 orgError.overLimit 两段文案，发布按钮禁用，
          发布时的命令层拒绝仍是兜底。 */}
      {overLimit && (
        <Alert
          tone="warning"
          title={t(lang, "requester.postJob.orgError.overLimit.title")}
        >
          <p>{t(lang, "requester.postJob.orgError.overLimit.body")}</p>
        </Alert>
      )}
      <Card>
        <CardTitle>{t(lang, "requester.postJob.review.title")}</CardTitle>
        <div className="mt-4">
          {/* #3405：与表单页一致——categoryId 不在下拉里（篡改或已停用）
              同样没有费率可算，显示待计算文案而不是 NZ$0.00。 */}
          <PriceBreakdown
            audience="requester"
            jobPriceCents={priceCents ?? 0}
            serviceFeeCents={serviceFeeCents}
            paymentFeeCents={paymentFeeCents}
            serviceFeePending={
              selected === undefined
                ? t(lang, "requester.postJob.serviceFeePending")
                : undefined
            }
            labels={priceLabels}
            lang={lang}
          />
          {/* 发布名义（#1434，#3693）：以 Organization 名义发布时核对
              名义；值只显示企业名，label 已是「Publish as」。 */}
          {publishAsOrg !== undefined && (
            <div className="mt-4 flex flex-col gap-2">
              <ReviewRow
                label={t(lang, "requester.postJob.publishAs.label")}
                value={publishAsOrg.name}
              />
              {/* #3309：该企业没绑付款方式时确认步骤同样提示（发布按钮
                  已禁用，这里说明原因）。 */}
              <NoPaymentMethodWarning org={publishAsOrg} lang={lang} />
            </div>
          )}
          {/* 送货信息（#598）：确认付款前核对 Pickup reference、送达地址、
              尺寸与重量（Pickup Reference 和送达地址是隐私数据，只回显
              在 Requester 自己的确认步骤，不写日志）。 */}
          {review.categoryId === "delivery" && (
            <div className="mt-4 flex flex-col gap-2">
              <ReviewRow
                label={t(lang, "requester.postJob.field.pickupReference")}
                value={review.pickupReference ?? ""}
              />
              <ReviewRow
                label={t(lang, "requester.postJob.section.dropoffAddress")}
                value={[
                  review.dropoffStreet,
                  review.dropoffSuburb,
                  review.dropoffCity,
                  review.dropoffPostcode,
                ]
                  .map((part) => part ?? "")
                  .join(", ")}
              />
              <ReviewRow
                label={t(lang, "requester.postJob.field.cargoSize")}
                value={review.cargoSize ?? ""}
              />
              <ReviewRow
                label={t(lang, "requester.postJob.field.cargoWeightKg")}
                value={review.cargoWeightKg ?? ""}
              />
            </div>
          )}
        </div>
      </Card>
      {/* 预计公开时间与 72 小时自动 Acceptance 告知（#396）：放在
          paymentsAvailable 两分支之外——有没有支付入口都要让 Requester
          在付款确认前知道。小时数由 Core 的窗口常量换算，不写死。 */}
      <div className="flex flex-col gap-2">
        <ExpectedPublicAtRow
          lang={lang}
          date={review.date}
          start={review.start}
          config={openPhaseConfig}
          now={now}
          candidates={candidates}
        />
        <p className="text-[13px] text-muted-foreground">
          {t(lang, "requester.postJob.review.autoAcceptPrefix")}
          {ACCEPTANCE_WINDOW_MS / 3_600_000}
          {t(lang, "requester.postJob.review.autoAcceptSuffix")}
        </p>
      </div>
      {below !== undefined && (
        <Alert
          tone="warning"
          title={t(lang, "requester.postJob.review.belowTitle")}
        >
          {t(lang, "requester.postJob.priceGuide.belowPrefix")}
          {below.belowByPercent}
          {t(lang, "requester.postJob.priceGuide.belowSuffix")}
        </Alert>
      )}
      {outOfArea && (
        // 地址不在可匹配范围（#382）：提醒而非拦截，「发布」按钮照常可点。
        <Alert
          tone="warning"
          title={t(lang, "requester.postJob.review.outOfAreaTitle")}
        >
          {t(lang, "requester.postJob.review.outOfAreaBody")}
        </Alert>
      )}
      {/* #1181：「测试支付」提示只在测试模式显示，生产 live 密钥不提示；
          付款 / 返回按钮的可用性与提示无关，仍按 paymentsAvailable 走。 */}
      {paymentsAvailable && testPaymentMode && (
        <Alert
          tone="warning"
          title={t(lang, "requester.postJob.testPayment.title")}
        >
          {t(lang, "requester.postJob.testPayment.body")}
        </Alert>
      )}
      {/* 照片（#2301，#1492 评论 Q4/Q5）：0–5 张、JPEG / PNG / WebP、允许
          相册，随发布那次请求一起提交（不先上传再带 ref）；Q5 只提示不
          拍门牌等可定位内容，服务端不识别照片内容。类型不合法、超过 5
          张等由 action 拒回主表单并回显（照片控件只在确认步骤）。 */}
      <Field
        label={t(lang, "requester.postJob.review.photos.label")}
        help={t(lang, "requester.postJob.review.photos.help")}
      >
        {(control) => (
          <Input
            {...control}
            type="file"
            name="photos"
            accept="image/jpeg,image/png,image/webp"
            multiple
          />
        )}
      </Field>
      {networkError && (
        <p
          role="alert"
          data-testid="post-job-network-error"
          className="text-sm text-destructive"
        >
          {t(lang, "common.error.network")}
        </p>
      )}
      {paymentsAvailable ? (
        <>
          <div className="flex flex-col gap-3 sm:flex-row">
            <Button
              type="submit"
              name="intent"
              value="publish"
              disabled={publishBlocked || overLimit === true}
              loading={submitting}
              loadingLabel={t(lang, "common.ui.loading")}
            >
              {feeRatesChanged
                ? t(lang, "requester.postJob.review.publishAtNewTotal")
                : t(lang, "requester.postJob.review.publish")}
            </Button>
            <Button
              type="submit"
              name="intent"
              value="edit"
              variant="secondary"
            >
              {t(lang, "requester.postJob.review.edit")}
            </Button>
          </div>
        </>
      ) : (
        <>
          <Alert
            tone="info"
            title={t(lang, "requester.postJob.paymentsUnavailable.title")}
          >
            {t(lang, "requester.postJob.paymentsUnavailable.body")}
          </Alert>
          <Button type="submit" name="intent" value="edit" variant="secondary">
            {t(lang, "requester.postJob.review.edit")}
          </Button>
        </>
      )}
    </Form>
  );
}
