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
import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  Form,
  data,
  redirect,
  type ShouldRevalidateFunctionArgs,
  useActionData,
  useFetcher,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { Route } from "./+types/requester.jobs.new";
// 只能 import 类型：该模块引用了 .server 依赖（值引用会把它们带进
// 客户端 bundle）。
import type { action as lookupAction } from "./requester.address-lookup";

import { parseLookupId } from "../address/lookup-id";
import { getServerAddressLookup } from "../address/address-lookup.server";
import { verifiedCoordinates } from "../address/verified-coordinates.server";
import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { ACCEPTANCE_WINDOW_MS } from "../core/acceptance";
import { serviceFeeFor } from "../core/category";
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
import type { ServiceFeeRate } from "../core/ports";
import type { AddressSuggestion } from "../core/ports/address-lookup";
import type { OpenPhaseConfig } from "../core/ports/open-phase";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { formResultOf } from "../form-result";
import { categoryDisplayName, t, type Lang } from "../i18n";
import { formatDateTime, localDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import { nzLocalToUtc } from "../i18n/nz-time";
import {
  applyResolvedAddress,
  mergeResolved,
  nextActiveIndex,
  parseSuggestions,
  shouldShowSuggestions,
  shouldSkipNextSuggest,
  type AddressHintKey,
  type ResolvedAddressFields,
} from "../requester/address-autofill";
import { AddressSuggestionList } from "../requester/address-suggestion-list";
import {
  expectedPublicAt,
  type PublicPhaseCandidates,
} from "../requester/expected-public-at";
import { priceGuideHint, type PriceGuideRange } from "../requester/price-guide";
import {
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
  type PublishFormValues,
} from "../requester/publish-form";
import { rejectCrossSitePost } from "../http.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { Field, Input, Select, Textarea } from "../ui/field";
import { MoneyInput } from "../ui/money-input";
import { PageHeader } from "../ui/page-header";
import { PriceBreakdown } from "../ui/price-breakdown";

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "requester");
  const lang = await getLang(request);
  // 下拉只列启用的 Category（#305）：listCategories 已按 sortOrder（同序
  // 按 id）升序返回；名称按界面语言从字典取。格式与可用性由服务端 Core
  // 把关，下拉只是界面。
  const categories = (await getServerRepository().listCategories())
    .filter((category) => category.active)
    .map((category) => ({
      id: category.id,
      name: categoryDisplayName(lang, category),
      serviceFeeRate: category.serviceFeeRate,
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
  // 重新发布预填（#637）：详情页「重新发布」链接带 ?from=<jobId>。from
  // 是不可信输入（parseRepublishFrom 只认恰好一个、形状合法的 id）；读出
  // Job 后还要比对归属，只有本人的单才预填——地址是 Requester 自己的
  // 受限数据，别人的单、不存在的 id 一律静默不预填，页面照常 200，不
  // 泄露 Job 是否存在。只下发 prefill 里的字符串、不整个下发 Job
  //（JOB_IN_BRACES）；日期 / 时段不预填，仍用下面的 defaults。
  const from = parseRepublishFrom(
    new URL(request.url).searchParams.getAll("from"),
  );
  let prefill: RequesterJobPrefill | undefined = undefined;
  if (from !== undefined) {
    // 走门面读（conventions 的 DIRECT_JOB_READ 检查）：Requester 本人
    // 视角 jobViewFor 原样返回完整 Job（含地址四字段），别人的单裁剪后
    // requesterId 仍是 public、归属比对照常生效。
    const source = await commandsFor(
      user,
      getServerMarketplace(),
      getServerOrganizations(),
    ).getJob(from);
    if (source !== undefined && source.requesterId === user.id) {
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
      };
    }
  }
  // #736：预计公开时间按开放阶段配置算，发布时刻用 loader 下发的 now
  //（ISO 字符串，不下发 Date 对象）——渲染时不再取当刻，SSR 与 hydration
  // 输出一致。defaults 的「明天」与 now 取同一时刻。
  const openPhaseConfig = await getServerRepository().getOpenPhaseConfig();
  const now = new Date();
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
    // 发布提交令牌（#1433）：每次进页（含每次 action 后的重跑——
    // shouldRevalidate 不排除本页动作）都换新的。主表单只用这个新令牌，
    // 400 回填的是用户提交的不可信原值、不回填（一个非法令牌被回填后，
    // 之后每次提交都会 400；而 400 与 edit 都没有落库，换新令牌没有代价）。
    submissionToken: crypto.randomUUID(),
    categories,
    credentialTypes,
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
    // 确认步骤下发 outOfArea（#382）：suburb + city 在内置中心点表
    // 查不到时提示「Worker 可能看不到」，查不到的 Job 对所有 Worker
    // 都不可见（ADR 0009）——只提示、不拦发布。lookupSuburb 只在
    // 服务端这里用，动态 import 引入：nz-suburbs 的数据约 234KB 且模块
    // 加载即建索引，不进客户端 bundle、也不在组件里 import。
    const { lookupSuburb } = await import("../core/nz-suburbs");
    // 确认步骤的预计公开时间按这张单实际会有的候选算（#1612）：没有
    // 候选的那一段不计入，两段都没有时显示「发布后立即公开」。候选模块
    // 经 worker-visibility 静态依赖 nz-suburbs（见其头注释），本路由会进
    // 客户端 bundle，同样只在这里动态 import。标志只给页面显示：发布时
    // 仍由 openPhaseForNewJob 按发布当时的候选自己算，不用这里的结果。
    const { hasFavoriteCandidates, hasPriorityCandidates } = await import(
      "../core/marketplace/open-phase-candidates"
    );
    // 表单只有 categoryId（还没有 CategorySnapshot 快照）与地址四字段，
    // 拼候选判定实际用到的子集（CandidateJob）。owner 是 user.id
    // （ADR 0007，本路由不传 onBehalfOf）；候选判断用 action 时刻，预计
    // 公开时间仍用 loader 下发的 now——这是估计值，两者不必对齐。
    const candidateJob = {
      requesterId: user.id,
      category: { categoryId: parsed.input.categoryId },
      requiredEquipment: parsed.input.requiredEquipment,
      addressSuburb: parsed.input.address.suburb,
      addressCity: parsed.input.address.city,
    };
    const repo = getServerRepository();
    // 查库出错不挡确认步骤（口径同发布路径的开放阶段降级）：不下发
    // 候选标志，页面退回上限估计；日志只写错误名，不写个人数据。
    let publicPhaseCandidates: PublicPhaseCandidates | undefined;
    try {
      const [favorite, priority] = await Promise.all([
        hasFavoriteCandidates(repo, candidateJob),
        hasPriorityCandidates(repo, candidateJob, new Date()),
      ]);
      publicPhaseCandidates = { favorite, priority };
    } catch (candidateError) {
      const errorName =
        candidateError instanceof Error
          ? candidateError.name
          : typeof candidateError;
      console.error(`public phase candidates for review: ${errorName}`);
    }
    return data(
      {
        review: values,
        outOfArea:
          lookupSuburb(values.addressSuburb, values.addressCity) === undefined,
        ...(publicPhaseCandidates === undefined
          ? {}
          : { publicPhaseCandidates }),
        // 勾选值（#383 / #500）走单独通道：确认步骤渲染 hidden 字段，否则
        // 「仍按此价发布」提交时勾选会丢。
        requiredEquipment: parsed.requiredEquipment,
        requiredCredentials: parsed.requiredCredentials,
      },
      { status: 200 },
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
    // 本路由目前不传 onBehalfOf（下面的 publishJob 入参没有它，#1125 只
    // 接线）：第三个参数接上 Organizations，发布页「以 Organization 名义
    // 发布」的选择器在 #1128。
    const job = await commandsFor(
      user,
      getServerMarketplace(),
      getServerOrganizations(),
    ).publishJob({
      title: parsed.input.title,
      description: { text: parsed.input.description, lang },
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
      // 提交令牌（#1433）：表单层已按小写 UUID 校验；缺失时没有这个键，
      // 命令层与 Core 按「不去重」处理。
      ...(parsed.input.submissionToken === undefined
        ? {}
        : { submissionToken: parsed.input.submissionToken }),
    });
    // 个人发布（publishedBy 为空）停在了 pendingPayment（生产配齐 Stripe
    // 密钥、等 webhook 确认）：直接进付款页（#1012）。dev 下 instant 付款
    // 已经是 open、Organization 名义的单（本路由不传 onBehalfOf，实际走
    // 不到）都仍回详情页。
    if (job.status === "pendingPayment" && job.publishedBy === undefined) {
      return redirect(`/requester/jobs/${job.id}/pay`);
    }
    return redirect(`/requester/jobs/${job.id}`);
  } catch (error) {
    // Core 因时间窗口不合规（#225）、Category 不可用（#305：不存在 /
    // 已停用 / 格式非法）、requiredEquipment 非法（#381）、送货字段
    // 不合规（#474）或 requiredCredentials 非法（#499：未知 / 已停用 /
    // 格式不合格 / 超过 8 项）拒绝发布：错误落到对应字段、输入原样保留。
    // 规则只在 Core 一处（都在扣款前），这里只做映射；其他错误照常抛。判定用
    // isPublishJobRejectedError（见该函数注释：测试的模块重置会让
    // instanceof 失效，按 name 兜底）。
    if (!isPublishJobRejectedError(error)) {
      throw error;
    }
    const errors: Partial<Record<PublishErrorField, PublishJobRejectedCode>> = {
      [coreFieldToFormField(error.field)]: error.code,
    };
    // 回填值与 parsePublishForm 共用同一份取值逻辑（PR #262 评审后续项）。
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

// 地址补全的 fetcher（#830）每次 POST 到 /requester/address-lookup 返回后，
// React Router 默认会重跑本页 loader（categories、credentialTypes、开放阶段
// 配置都要查库），防抖后每输入一轮就多一轮读库。候选查询不改本页数据，
// 这类提交不重跑；其余提交仍按默认规则。
export function shouldRevalidate({
  formAction,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (formAction === "/requester/address-lookup") {
    return false;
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
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";

  // actionData 是 400（errors + values）、503（paymentsUnavailable）、确认
  // 步骤（review）与返回修改（values，200）的并集，先确认是对象再 in 收窄：
  // 历史上 action 返回过裸 Response / 非对象值，in 对它们抛 TypeError 会把
  // 页面变成 500（#226）。
  const formResult = formResultOf(actionData);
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
  const errorText = (
    field: PublishErrorField,
  ): string | undefined => {
    // 400 的两个来源：表单解析失败的 PublishErrorCode、Core 拒绝发布的
    // PublishJobRejectedCode（#225），都走同一组 requester.postJob.error.* 文案；
    // categoryId 的 required / categoryRequired（#316 Core 必填兜底）用
    // category 字段自己的文案（#305）。
    const code: PublishErrorCode | PublishJobRejectedCode | undefined =
      formResult !== undefined && "errors" in formResult
        ? formResult.errors[field]
        : undefined;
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
  const [price, setPrice] = useState(fieldValue("price"));
  // #982：invalidPrice / priceNotPositive 失焦后才提示，priceTouched 记录
  // 价格框是否失焦过（初值 / 400 回填都算未失焦，中间态不闪错）。
  const [priceTouched, setPriceTouched] = useState(false);
  const [categoryId, setCategoryId] = useState(fieldValue("categoryId"));
  // Time Window 的 date / start（#736）：受控才能让右栏的预计公开时间随
  // 输入实时变（非受控读不到当前值）；初值仍走 fieldValue，400 回填与
  // edit 返回修改的回填不变。
  const [date, setDate] = useState(fieldValue("date", defaults.date));
  const [start, setStart] = useState(fieldValue("start", defaults.start));
  // 地址四字段改受控（#830）：选中候选后要把 resolve 的结果写进 state；初值
  // 仍走 fieldValue，400 回填与 edit 返回修改的回填不变（写法同上面的
  // date / start）。
  const [addressStreet, setAddressStreet] = useState(
    fieldValue("addressStreet"),
  );
  const [addressSuburb, setAddressSuburb] = useState(
    fieldValue("addressSuburb"),
  );
  const [addressCity, setAddressCity] = useState(fieldValue("addressCity"));
  const [addressPostcode, setAddressPostcode] = useState(
    fieldValue("addressPostcode"),
  );
  // 选中的候选 id（#1833）：selectSuggestion 记下，随 hidden 字段提交，
  // 发布时服务端按它回查详情、一致才存坐标。手改街道 / suburb / postcode
  // 任一项就在 onChange 里清空（服务端回查还有比对兜底）；400 回填与
  // edit 返回修改的 values 带回原 id——地址没变就照常回查。prefill
  // （重新发布）不带回 id：旧 Job 不存候选 id，回查不到就不存坐标。
  const [addressLookupId, setAddressLookupId] = useState(
    values?.addressLookupId ?? "",
  );
  // 候选地址下拉（#830，ADR 0011）：suggest / resolve 各用一个 fetcher，
  // POST 到 /requester/address-lookup（#441 人的决定：地址不进 URL）。
  // 只在浏览器里跑：SSR 渲染 idle 态，候选为空、下拉隐藏。
  const suggestFetcher = useFetcher<typeof lookupAction>();
  const resolveFetcher = useFetcher<typeof lookupAction>();
  const [suggestions, setSuggestions] = useState<AddressSuggestion[]>([]);
  // 地址补全提示键（#1156）：unmatched 与 ok 缺字段各有文案，undefined 是
  // 不提示。存键而不是布尔——渲染时按键取 t()。
  const [addressHintKey, setAddressHintKey] = useState<
    AddressHintKey | undefined
  >(undefined);
  // combobox 高亮项（#1071 部分 3）：-1 表示无高亮；候选刷新、重新输入、
  // 选中、Esc、失焦时重置。
  const [activeIndex, setActiveIndex] = useState(-1);
  // 选中候选后 resolve 会改写 addressStreet，别让 suggest 效应立刻拿完整
  // 地址再查一轮候选（下拉刚关上又弹出来）：跳过紧随其后的那一次。
  const skipNextSuggestRef = useRef(false);
  // 发起 suggest 时的 query（#1071 部分 1）：suggest 响应不回带 q，fetcher
  // 加载完也拿不到，只能自己记。晚到的响应回来时，渲染层用「当前街道仍
  // 等于这个 query」决定下拉要不要弹（shouldShowSuggestions）。
  const lastSuggestQueryRef = useRef<string | undefined>(undefined);
  // 点击候选时四个地址字段的快照（#1071 部分 2）：resolve 返回时与当前值
  // 比对（mergeResolved），用户手改过任一字段就整组不回填、不提示。
  const resolveSnapshotRef = useRef<ResolvedAddressFields | undefined>(
    undefined,
  );
  // 输入 3 个以上字符（trim 后）防抖约 300ms 才查候选；更短不发请求、清空
  // 候选。setTimeout 在浏览器端组件里跑，不受多实例部署约束。
  useEffect(() => {
    if (skipNextSuggestRef.current) {
      skipNextSuggestRef.current = false;
      return;
    }
    const query = addressStreet.trim();
    if (query.length < 3) {
      setSuggestions([]);
      setActiveIndex(-1);
      return;
    }
    const timer = setTimeout(() => {
      // 提交时才记 query：防抖期间用户继续输入的话，记的应该是真正发出去
      // 的那一次。
      lastSuggestQueryRef.current = query;
      suggestFetcher.submit(
        { intent: "suggest", q: query },
        { method: "post", action: "/requester/address-lookup" },
      );
    }, 300);
    return () => clearTimeout(timer);
    // suggestFetcher 故意不进依赖：它的对象身份随 fetcher 状态变化，进了
    // 会让每次状态翻动都重置防抖并重复提交（闭包里的 submit 绑定的是同
    // 一个 router 实例，不会过期）。
  }, [addressStreet]);
  // suggest 返回：unavailable / 结构不对时 parseSuggestions 给空数组——
  // 下拉隐藏、不报错，表单照常手动输入（#830 验收标准 2）。晚到的响应
  // 仍会 set 候选，但下拉弹不弹由渲染层的 shouldShowSuggestions 挡
  // （#1071 部分 1：街道删短或已选中候选后不弹）。
  const suggestData = suggestFetcher.data;
  useEffect(() => {
    if (suggestData === undefined) return;
    setSuggestions(parseSuggestions(suggestData));
    setActiveIndex(-1);
  }, [suggestData]);
  // resolve 返回：ok 时把四个字段写进 state（suburb / 城市已是 LINZ 中心点
  // 表的规范名）；unmatched（#969 部分 2，原 #955）时只写上游给的街道和
  // 邮编，suburb / 城市保持用户已填的值、留给手动填，并挂「没能自动识别」
  // 提示；ok 但缺字段（#1156）整组拒收、挂「没能自动补全」提示；
  // unavailable / 结构不对时不动字段也不提示（applyResolvedAddress
  // 的防御见该模块注释）。回填前先与点击时的快照比对（#1071 部分 2，
  // 原 #1072）：返回前用户手改过任一地址框就整组放弃、也不提示，不覆盖
  // 手改的字段。
  const resolveData = resolveFetcher.data;
  useEffect(() => {
    if (resolveData === undefined) return;
    const snapshot = resolveSnapshotRef.current;
    if (snapshot === undefined) return;
    const applied = applyResolvedAddress(resolveData);
    const { fields, hintKey } = mergeResolved(
      snapshot,
      {
        addressStreet,
        addressSuburb,
        addressCity,
        addressPostcode,
      },
      applied,
    );
    if (fields.addressStreet !== undefined) {
      // 回填的街道会触发上面的 suggest effect（拿完整地址再查一轮候选，
      // 下拉刚关上又弹出来）：跳过紧随其后的那一次。只有值真的变了才置：
      // 值相同时 React 不重跑 effect，无脑置 true 会让 ref 卡住、吞掉用户
      // 下一次输入的候选查询（#1071 部分 1）。
      skipNextSuggestRef.current = shouldSkipNextSuggest(
        addressStreet,
        fields.addressStreet,
      );
      setAddressStreet(fields.addressStreet);
    }
    if (fields.addressSuburb !== undefined) {
      setAddressSuburb(fields.addressSuburb);
    }
    if (fields.addressCity !== undefined) {
      setAddressCity(fields.addressCity);
    }
    if (fields.addressPostcode !== undefined) {
      setAddressPostcode(fields.addressPostcode);
    }
    setSuggestions([]);
    setActiveIndex(-1);
    // hintKey 为 undefined（unavailable / 整组放弃）就是清掉提示。
    setAddressHintKey(hintKey);
  }, [resolveData]);
  // 下拉显隐（#1071 部分 1）：不能只看有没有候选——晚到的 suggest 响应
  // 回来时街道可能已删短（<3）或已选中候选，用 shouldShowSuggestions
  // （当前街道 trim 后 ≥3 且等于发起查询的 query）挡掉；键盘导航
  // （#1071 部分 3）也用同一条件。#1098 拆 1（#1155）：新一轮 suggest 在途
  // （fetcher 非 idle）时下拉收起，不显示上一轮的旧候选。ref 只在事件 /
  // 定时器回调里写，渲染读它只为挡晚到的响应。
  const suggestionsListId = useId();
  const suggestionsOpen =
    suggestions.length > 0 &&
    shouldShowSuggestions(
      addressStreet,
      lastSuggestQueryRef.current,
      suggestFetcher.state !== "idle",
    );
  // 用户主动关闭下拉（选中候选、Esc、失焦）：清空候选并让 query 记录
  // 失效——在途的 suggest 返回后 shouldShowSuggestions 不成立，下拉不再
  // 弹出来（#1071 部分 1、3）。suggest / resolve 返回的 effect 不调它，
  // 只清候选：resolve 晚到时不能把用户新一轮输入记下的 query 清掉。
  const closeSuggestions = () => {
    setSuggestions([]);
    setActiveIndex(-1);
    lastSuggestQueryRef.current = undefined;
  };
  // 选中候选（点击或 Enter）：关闭下拉（含 query 失效），同时存四个字段
  // 的快照供 resolve 返回时比对（#1071 部分 2），并记下候选 id（#1833）
  // 供发布时服务端回查。
  const selectSuggestion = (suggestion: AddressSuggestion) => {
    closeSuggestions();
    setAddressLookupId(suggestion.id);
    resolveSnapshotRef.current = {
      addressStreet,
      addressSuburb,
      addressCity,
      addressPostcode,
    };
    resolveFetcher.submit(
      { intent: "resolve", id: suggestion.id },
      { method: "post", action: "/requester/address-lookup" },
    );
  };
  // combobox 键盘（#1071 部分 3）：方向键循环移动高亮（nextActiveIndex），
  // Enter 选中高亮项——只有真有高亮项才 preventDefault，没有时让表单照常
  // 行为（不吞提交）；Esc 关闭。onBlur 关闭即「点外面关闭」，不加
  // document 级监听器。
  const onStreetKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Esc 不看下拉是否已打开：防抖已发出、响应未回时按 Esc，也要让 query
    // 失效，晚到的响应不再把下拉弹出来。
    if (event.key === "Escape") {
      closeSuggestions();
      return;
    }
    if (!suggestionsOpen) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      // 光标别跟着方向键跳到输入首尾。
      event.preventDefault();
      setActiveIndex((index) =>
        nextActiveIndex(event.key, index, suggestions.length),
      );
    } else if (event.key === "Enter") {
      const suggestion = suggestions[activeIndex];
      if (suggestion !== undefined) {
        event.preventDefault();
        selectSuggestion(suggestion);
      }
    }
  };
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
  // 显示优先级：客户端错误码优先；客户端没有错误时，只在输入和 400 回填
  // 值相同（还没改过）时才显示服务端的价格错误——改对价格后旧错误不再
  // 挂着。Field.error 只放一条字符串。
  let priceErrorText: string | undefined;
  if (clientPriceError !== undefined) {
    priceErrorText = t(lang, `requester.postJob.error.${clientPriceError}`);
  } else if (price === fieldValue("price")) {
    priceErrorText = errorText("price");
  }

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
        <ReviewStep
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
          categories={categories}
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
      {/* PC 两栏：左侧表单（≤640px），右侧汇总卡 + 付款区块；手机单栏，
          汇总卡与提交按钮自然落在表单底部（pages/requester.md 第 2 节）。 */}
      <Form
        method="post"
        className="grid items-start gap-6 lg:grid-cols-[minmax(0,640px)_20rem] lg:gap-8"
      >
        {/* 提交令牌（#1433）：只用 loader 本次的新令牌，不用 400 回填的
            fieldValue（那是用户提交的不可信原值，回填后会一直 400）；
            400 与 edit 都没落库，换新令牌没有代价。 */}
        <input type="hidden" name="submissionToken" value={submissionToken} />
        {/* 选中的候选 id（#1833）：只给服务端回查坐标用，不是用户数据。
            手改地址时 onChange 已清空；服务端回查比对不一致也不存坐标。 */}
        <input type="hidden" name="addressLookupId" value={addressLookupId} />
        <div className="flex flex-col gap-6">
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
                    onChange={(event) => setCategoryId(event.target.value)}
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
                    onChange={(event) => setDate(event.target.value)}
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
                    onChange={(event) => setStart(event.target.value)}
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
              >
                {(control) => (
                  <Input
                    {...control}
                    name="addressStreet"
                    maxLength={MAX_ADDRESS_FIELD_LENGTH}
                    // 关掉浏览器原生自动填充：两层候选叠在一起会互相挡
                    //（写法同下面的送达地址字段）。
                    autoComplete="off"
                    value={addressStreet}
                    onChange={(event) => {
                      setAddressStreet(event.target.value);
                      // 手改街道就不再算选中的那个候选（#1833）：候选 id
                      // 一并清空，发布时服务端回查不到一致地址就不存坐标。
                      setAddressLookupId("");
                      // 用户重新输入后旧的补全提示（unmatched / 缺字段）
                      // 不再挂着，高亮也作废（候选列表马上会被新的查询
                      // 替换）。
                      setAddressHintKey(undefined);
                      setActiveIndex(-1);
                    }}
                    // combobox 语义（#1071 部分 3）：aria 属性与 control 的
                    // id / aria-describedby / aria-invalid 不冲突，放在
                    // {...control} 之后合进来。
                    role="combobox"
                    aria-expanded={suggestionsOpen}
                    aria-controls={suggestionsListId}
                    aria-autocomplete="list"
                    aria-activedescendant={
                      activeIndex >= 0
                        ? `${suggestionsListId}-option-${activeIndex}`
                        : undefined
                    }
                    onKeyDown={onStreetKeyDown}
                    // 失焦（含点外面）关闭；候选的 onMouseDown 有
                    // preventDefault，点候选不会先触发这里。
                    onBlur={closeSuggestions}
                  />
                )}
              </Field>
              {/* 候选下拉（#830）：容器常驻便于 SSR 断言与样式稳定，没候选或
                  晚到响应被 shouldShowSuggestions 挡掉时 display:none；
                  listbox / option 语义与高亮在 AddressSuggestionList（#1157：
                  候选项里不再嵌套 button）。#1071 部分 3：高亮跟随
                  aria-activedescendant。 */}
              <AddressSuggestionList
                listId={suggestionsListId}
                suggestions={suggestions}
                activeIndex={activeIndex}
                open={suggestionsOpen}
                onSelect={selectSuggestion}
                label={t(lang, "requester.postJob.address.suggestionsLabel")}
              />
              {/* resolve 映射不到 LINZ 规范名或补全缺字段时只提示、不拦发布
                  （#969 部分 2，原 #955：unmatched 回填上游给的街道和邮编，
                  suburb / city 留给手动填；#1156：缺字段挂 incomplete 的
                  文案）。#1071 部分 3：role=status 容器常驻、只切换文字
                  ——条件挂载的 live region 读屏常常不播报。 */}
              <p role="status" className="text-[13px] text-muted-foreground">
                {addressHintKey ? t(lang, addressHintKey) : ""}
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
                      value={addressSuburb}
                      onChange={(event) => {
                        setAddressSuburb(event.target.value);
                        // 手改 suburb 不再算选中的候选（#1833），候选 id 清空。
                        setAddressLookupId("");
                      }}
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
                      value={addressCity}
                      onChange={(event) => setAddressCity(event.target.value)}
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
                      value={addressPostcode}
                      onChange={(event) => {
                        setAddressPostcode(event.target.value);
                        // 手改 postcode 不再算选中的候选（#1833），候选 id 清空。
                        setAddressLookupId("");
                      }}
                    />
                  )}
                </Field>
              </div>
              {/* 隐私说明（#830，ADR 0011）：输入的地址会发给 AddressFinder
                  用于联想。 */}
              <p className="text-[13px] text-muted-foreground">
                {t(lang, "requester.postJob.address.privacyNote")}
              </p>
              {/* 送货字段（#598）：送达地址照取货地址四字段写（label 带
                  Drop-off 前缀区分），autoComplete 关掉——浏览器按
                  street / suburb 一类通用名自动填充会填成取货地址；
                  Pickup Reference 的 64 与重量的 5 只是体验提示，边界在
                  服务端（PICKUP_REFERENCE 的 {1,64}、CARGO_WEIGHT_STRING
                  的 1–5 位数字）。cargoSize 用单行 input 不用 Textarea：
                  不可见字符在 trim 前查，粘贴的结尾换行会被拒（#597
                  验收）。 */}
              {isDelivery && (
                <>
                  <h3 className="text-sm font-medium">
                    {t(lang, "requester.postJob.section.dropoffAddress")}
                  </h3>
                  <Field
                    label={t(lang, "requester.postJob.field.dropoffStreet")}
                    error={errorText("dropoffStreet")}
                  >
                    {(control) => (
                      <Input
                        {...control}
                        name="dropoffStreet"
                        maxLength={MAX_ADDRESS_FIELD_LENGTH}
                        autoComplete="off"
                        defaultValue={fieldValue("dropoffStreet")}
                      />
                    )}
                  </Field>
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
                          defaultValue={fieldValue("dropoffSuburb")}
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
                          defaultValue={fieldValue("dropoffCity")}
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
                          defaultValue={fieldValue("dropoffPostcode")}
                        />
                      )}
                    </Field>
                  </div>
                  <Field
                    label={t(lang, "requester.postJob.field.pickupReference")}
                    error={errorText("pickupReference")}
                  >
                    {(control) => (
                      <Input
                        {...control}
                        name="pickupReference"
                        maxLength={64}
                        defaultValue={fieldValue("pickupReference")}
                      />
                    )}
                  </Field>
                  <div className="grid gap-4 sm:grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))]">
                    <Field
                      label={t(lang, "requester.postJob.field.cargoSize")}
                      error={errorText("cargoSize")}
                    >
                      {(control) => (
                        <Input
                          {...control}
                          name="cargoSize"
                          maxLength={MAX_CARGO_SIZE_LENGTH}
                          defaultValue={fieldValue("cargoSize")}
                        />
                      )}
                    </Field>
                    <Field
                      label={t(lang, "requester.postJob.field.cargoWeightKg")}
                      error={errorText("cargoWeightKg")}
                    >
                      {(control) => (
                        <Input
                          {...control}
                          name="cargoWeightKg"
                          maxLength={5}
                          inputMode="numeric"
                          defaultValue={fieldValue("cargoWeightKg")}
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
          <Card>
            <CardTitle>{t(lang, "requester.postJob.section.price")}</CardTitle>
            <div className="mt-4">
              <Field
                label={t(lang, "requester.postJob.field.price")}
                help={t(lang, "requester.postJob.field.price.help")}
                error={priceErrorText}
              >
                {(control) => (
                  <MoneyInput
                    {...control}
                    name="price"
                    value={price}
                    onChange={(event) => setPrice(event.target.value)}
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
            <PriceBreakdown
              audience="requester"
              jobPriceCents={jobPriceCents}
              serviceFeeCents={serviceFeeCents}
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
          {paymentsAvailable ? (
            <Button
              type="submit"
              name="intent"
              value="review"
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
  categories,
  submitting,
  priceLabels,
}: {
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
  categories: {
    id: string;
    serviceFeeRate: ServiceFeeRate;
    priceGuide?: PriceGuideRange;
  }[];
  submitting: boolean;
  priceLabels: { jobPrice: string; serviceFee: string; total: string };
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
  const guideHint =
    priceCents !== null
      ? priceGuideHint(priceCents, selected?.priceGuide)
      : undefined;
  const below =
    guideHint !== undefined && "belowByPercent" in guideHint
      ? guideHint
      : undefined;

  return (
    // 与表单左栏同宽（640px）的单列：汇总卡 → 偏低警告 → 付款区 → 按钮。
    <Form method="post" className="flex max-w-[40rem] flex-col gap-6">
      {/* 提交令牌为空（review 请求本来就没带，如部署前打开的旧页面）时
          不输出这个 hidden：带空串去 publish 会被当成非法令牌 400，而
          hidden 字段没有错误位、页面没有任何提示；不带则按「缺失 = 不
          去重」照常发布（#1433 验收补充）。 */}
      {PUBLISH_FIELDS.filter(
        (field) => field !== "submissionToken" || review[field] !== "",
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
      <Card>
        <CardTitle>{t(lang, "requester.postJob.review.title")}</CardTitle>
        <div className="mt-4">
          <PriceBreakdown
            audience="requester"
            jobPriceCents={priceCents ?? 0}
            serviceFeeCents={serviceFeeCents}
            labels={priceLabels}
            lang={lang}
          />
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
      {paymentsAvailable ? (
        <>
          <div className="flex flex-col gap-3 sm:flex-row">
            <Button
              type="submit"
              name="intent"
              value="publish"
              loading={submitting}
              loadingLabel={t(lang, "common.ui.loading")}
            >
              {t(lang, "requester.postJob.review.publish")}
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
