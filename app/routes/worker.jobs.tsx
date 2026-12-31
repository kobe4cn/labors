// Worker 的可抢工单列表（#235，design-system/labors/pages/worker.md
// 「工单卡片」）：数据经 commandsFor 走查询门面——Grab 前地址按查看者
// 裁剪，只有区 / 城市（#164；送货单的送达 suburb / city 由 ADR 0019
// 放开，#2429 起卡片标明取货 → 送达）。手机优先，一列卡片：标题 + 到手
// 金额，第二行区 / 城市、大约距离（#1828，suburb 中心点估算；送货单
// 写明「到取货点」并另显示「取货到送达」估算）与时间窗口，Organization
// 名义发布的单带 Organization 名称行（#748，ADR 0007，不显示发布的
// Member），第三行 Requester 评分（#490，聚合 { average, count }，
// 无评分显示「暂无评分」）；整张卡链接到详情页，卡片上不放抢单按钮
//（避免误触，抢单只在详情页底部操作栏，卡片本体在 worker/open-job-card，
// 列表和地图弹出框共用）。列表上方有按开始时间 / 按距离的排序切换
//（#1829，选择记在 URL 参数里）与列表 / 地图视图切换（#2574，?view=map；
// 地图视图见 worker/job-map-frame 与 worker/job-map-view，Leaflet 只在
// 地图视图按需加载，#2575），筛选条、标签由后续子票补。
import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { Link, useLoaderData } from "react-router";
import type { Route } from "./+types/worker.jobs";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { getServerRepository } from "../db/repository.server";
import { identityStatusFromLatest } from "../core/identity-verification";
import {
  getServerIdentityVerificationStore,
  getServerMarketplace,
} from "../core/marketplace.server";
import { t, type MessageKey } from "../i18n";
import { formatDateTime, formatTimeWindow, localDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { operatorTextContent } from "../i18n/content-lang";
import { titleContent } from "../i18n/title-content";
import {
  roundDistanceKm,
  type RoundedDistanceKm,
} from "../core/distance-rounding";
import { getServerBatchContentTranslator } from "../translate/translator.server";
import { isWorkerProfileComplete } from "../worker/profile-completeness";
import { workRightsStatusFrom } from "../worker/work-rights-status";
import { WorkerBanNotice } from "../worker/ban-notice";
import {
  WorkerRestrictionNotice,
  WorkerSuspensionNotice,
} from "../worker/suspension-notice";
import { WorkerIdentityNotice } from "../worker/identity-notice";
import { parseJobSort } from "../worker/open-job-sort";
import { jobsHref, parseJobView } from "../worker/job-view";
import { jobFitsWorkerSchedule } from "../worker/available-jobs";
import { JobMapFrame } from "../worker/job-map-frame";
import { readBasemapKey } from "../worker/basemap-config.server";
import { applyCurrentLocation } from "../worker/current-location-distance";
import { OpenJobCard, type OpenJobRow } from "../worker/open-job-card";
import { mapCenter } from "../worker/job-map";
import {
  clearCurrentLocation,
  readCurrentLocation,
  toValidLatLng,
  writeCurrentLocation,
} from "../worker/current-location-store";
import type { LatLng } from "../core/distance";
import { requestLocation } from "../worker/request-location";
import { useJobListLive } from "../worker/use-job-list-live";
import { JobsLocationRow } from "../worker/jobs-location-row";
import { JobsViewToggle } from "../worker/jobs-view-toggle";
import { JobsSortSelect } from "../worker/jobs-sort-select";
import { Alert } from "../ui/alert";
import { Briefcase, CheckCircle, Circle } from "../ui/icons";
import { EmptyState } from "../ui/empty-state";
import { Pager, parsePage } from "../ui/pager";

// 每页条数（STR-017 2/2）：修前 4001 张开放单全量下发约 4.8MB，收窄到
// 一页（写法同 operator.jobs.tsx 的 OPERATOR_JOBS_PAGE_SIZE）。
const WORKER_JOBS_PAGE_SIZE = 30;

// 行类型 OpenJobRow 在 worker/open-job-card（列表和地图弹出框共用）。
export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  // 排序选择只放 URL（#1829，多实例约定不存 session / cookie）：默认按
  // 开始时间，?sort=distance 按距离由近到远；非法值回落按开始时间。
  const searchParams = new URL(request.url).searchParams;
  const sort = parseJobSort(searchParams.get("sort"));
  // 列表 / 地图视图（#2574）同样只放 URL：只有精确的 ?view=map 是地图。
  const view = parseJobView(searchParams.get("view"));
  // 页码（STR-017 2/2，#3089）：只放 URL（#1829 同款）；null / 非数字 /
  // ≤0 回到第 1 页，数据量上的越界（?page=999）由命令层压回最后一页。
  const page = parsePage(searchParams.get("page"));
  // 「只看我有空的」（#3116，Availability 7/10）：同样只放 URL，只认精确
  // 的 ?available=1（其余值一律当关，与 parseJobView 的精确匹配同口径）。
  const available = searchParams.get("available") === "1";
  // user 已取到，经 opts 传入（不重复读会话），写法同 /worker/assignments。
  const lang = await getLang(request, { user });
  const marketplace = getServerMarketplace();
  // Organization 名称（#748，ADR 0007）：Organization 单的 requesterId 就是
  // orgId，照评分聚合的去重写法（#490）按 requesterId 去重查，不逐卡重复
  // 查；查不到（个人 Requester）是 null。直接读 Organization 不违反
  // conventions 的「不直接读 Job」（读的不是 Job，也无地址裁剪问题）。
  const repository = getServerRepository();
  // 过滤要用的日程数据（#3116）：开关打开时才查——可工作时间与进行中
  // 时间窗各一次（一条查询按 workerId 带回，#3115 的端口），固定 2 次、
  // 不随 Job 数增长（#1101）；开关关闭时不查，不多动数据库。
  const [availability, busy] = available
    ? await Promise.all([
        repository.getWorkerAvailability(user.id),
        repository.listInProgressAssignmentWindows(user.id),
      ])
    : [undefined, []];
  // 命令层分页（#3088）：可见单先过滤、再排序（sortOpenJobs，与原路由
  // 同一份纯函数）、再切页；评分只查本页涉及的 requesterId。返回的 page
  // 是压界后的实际值（?page=999 落在最后一页），total 是可见单总数。
  // filter（#3116）传 jobFitsWorkerSchedule 的判定——过滤在可见性之后、
  // 排序与切页之前，页码和总数都按过滤后的结果算；不能在路由里对切好
  // 的那页再过滤（那样页码和总数会错）。
  const result = await commandsFor(user, marketplace).listOpenJobsPageWithRequesterRating(
    {
      sort,
      page,
      pageSize: WORKER_JOBS_PAGE_SIZE,
      filter: available
        ? (job) =>
            jobFitsWorkerSchedule(
              job.timeWindow,
              availability,
              busy.map((window) => window.timeWindow),
            )
        : undefined,
    },
  );
  // 资料完整度（#1535）：固定多查 1 次（getWorkerProfile 按 userId 取
  // 一行，不随数据量增长），每次 loader 现算，不在客户端缓存。与 Ban
  // 提示（#2010）并行查：是否被 Ban 由命令层 myActiveBan 按 marketplace
  // 的 clock 判定（不拿本页的时刻，测试才拨得动钟；到期那一刻起不再算
  // Ban），固定多查 1 次，不随 Job 数增长。核验状态（#2520）与工作权利
  // 状态（#3030）同样并行：latestFor + latestVerifiedFor +
  // verifiedWorkerIds 各 1 次（#3030 比原来多 1 次 latestVerifiedFor，
  // 不随 Job 数增长），与「我的」页同口径（worker.me.tsx）。Reliability
  // （#2815 X9）也并行：getReliability 只读本人 Assignment
  // （listAssignmentsForWorker 一次，#3299，不再整表读取），再按本人
  // 的每次放弃各查一次 getJob——只随本人放弃数变化，不随 Job 数增长；
  // 每次请求现算，不缓存（多实例约束）。
  // today 用本地日（expiresOn / visaExpiresOn < today 才算过期）。
  const today = localDayKey(new Date());
  const identityStore = getServerIdentityVerificationStore();
  const [profile, ban, latest, latestVerified, verified, reliability] =
    await Promise.all([
      repository.getWorkerProfile(user.id),
      commandsFor(user, marketplace).myActiveBan(),
      identityStore.latestFor(user.id),
      identityStore.latestVerifiedFor(user.id),
      identityStore.verifiedWorkerIds([user.id], today),
      marketplace.getReliability(user.id),
    ]);
  const identity = identityStatusFromLatest(latest, verified.has(user.id));
  // 工作权利状态（#3030）：与核验页同口径（workRightsStatusFrom）；只有
  // 已通过的签证记录到期才算 expired，没提交过（none）不算。
  const workRights = workRightsStatusFrom(latest, latestVerified, today);
  const profileIncomplete = !isWorkerProfileComplete(profile);
  // 本页组织名一条批量查询（#3299）：不再逐个 getOrganization（N+1）。
  // 个人 Requester 的 id 不在返回的 Map 里，取出来落 null（展示不变）。
  const names = await repository.getOrganizationNames([
    ...new Set(result.rows.map((entry) => entry.job.requesterId)),
  ]);
  const organizationNames = new Map(
    result.rows.map((entry) => [
      entry.job.requesterId,
      names.get(entry.job.requesterId) ?? null,
    ] as const),
  );
  // suburb 中心点大表（#2453）带全量 LINZ 数据，只能动态 import，路由
  // 文件不能静态引入（不进客户端 bundle，写法同 requester.jobs.$jobId
  // 的 acceptanceDistanceRow）。查表是纯内存操作，不加查库。
  const { lookupSuburb } = await import("../core/nz-suburbs");
  // loader 数据要过 JSON 序列化：时间窗口在服务端格式化成展示串再下发；
  // 字段逐个列（conventions：不整体下发 Job），requesterRating 只带
  // average / count（不带评分人 id 或单条评分）。rows 与下面的翻译循环
  // 必须用同一个数组（命令层已排序、已切页的 result.rows），译文才跟得
  // 上行的位置。
  const rows: OpenJobRow[] = result.rows.map((entry) => {
    // 取货 suburb 中心点（#2453）：用行上的 suburb / city 查表（就是
    // 可见性判定用的同一对值），查不到不写键（见 OpenJobRow 注释）。
    const pickupCenter = lookupSuburb(
      entry.job.addressSuburb,
      entry.job.addressCity,
    );
    // 送货单与否照命令层的口径（category 是 delivery，见下面 isDelivery）。
    const isDelivery = entry.job.category?.categoryId === "delivery";
    // 送达 suburb 中心点（#2455）：只有送货单查（与 isDelivery 同口径，
    // 非送货单 Job 视图上没有 dropoffSuburb / dropoffCity），用行上放开
    // 的区域两列查表，查不到不写键（见 OpenJobRow 注释）。
    const dropoffCenter = isDelivery
      ? lookupSuburb(entry.job.dropoffSuburb, entry.job.dropoffCity)
      : undefined;
    return {
      id: entry.job.id,
      title: entry.job.title,
      status: "open",
      priceCents: entry.job.price,
      timeWindowText: formatTimeWindow(entry.job.timeWindow, lang),
      addressSuburb: entry.job.addressSuburb ?? null,
      addressCity: entry.job.addressCity ?? null,
      organizationName:
        organizationNames.get(entry.job.requesterId) ?? null,
      requesterRating: {
        average: entry.requesterRating.average,
        count: entry.requesterRating.count,
      },
      // 大约距离（#1828）：命令层在地址裁剪前算好，这里在服务端取整后
      // 才下发（取整只为展示，见 OpenJobRow 注释）；没写的键（suburb 查
      // 不到中心点）落 null，卡片不渲染距离。
      distanceKm:
        entry.toJobKm === undefined ? null : roundDistanceKm(entry.toJobKm),
      pickupToDropoffKm:
        entry.pickupToDropoffKm === undefined
          ? null
          : roundDistanceKm(entry.pickupToDropoffKm),
      isDelivery,
      // Category id（#2724）：地图标注按大类着色（category-group.ts 的
      // 归类表），与上面的 isDelivery 用同一个 Category 快照；没有快照
      // 的 legacy 单是 null。
      categoryId: entry.job.category?.categoryId ?? null,
      // 送达区域（#2429，ADR 0019）：命令层已按浏览视图放开（平铺在
      // job 上，不是嵌套对象），逐字段带上；没有的字段（非送货单）写
      // null，不省略键。
      dropoffSuburb: entry.job.dropoffSuburb ?? null,
      dropoffCity: entry.job.dropoffCity ?? null,
      // waiting 行带开放时刻（#744），其余行 null：ISO 下发（loader 数据
      // 要过 JSON 序列化），分钟数留给组件渲染时现算。
      opensAt: entry.opensAt === undefined ? null : entry.opensAt.toISOString(),
      ...(pickupCenter === undefined ? {} : { pickupCenter }),
      ...(dropoffCenter === undefined ? {} : { dropoffCenter }),
    };
  });
  // 标题按阅读者语言带译文（#808）：原文语言按标题内容识别（#3677，
  // 与 #807 详情页一致）。一页标题的已有译文一次批量取缓存（查库次数
  // 固定为 1，不随行数增长；全部行与阅读者同语言时不查库，#2476），
  // 缺译文的键仍逐条串行调 Google、不占数据库连接（#806 的 decided
  // 评论；#2475 起翻译不再占连接，串行仍保留）。translateMany 不抛错：
  // 同语言、翻译失败（记 `console.error`）对应的结果都是 undefined，
  // 行不写 translatedTitle 键、卡片照常显示原标题。列表卡片不放「查看
  // 原文」（详情页 #807 可看），也不用 TranslatedText 组件（带机器
  // 翻译标记，列表不需要）。
  const translateMany = getServerBatchContentTranslator();
  // Ban 理由并进标题的同一批（#3534，#3533 同口径）：运营写的理由没有
  // 存原文语言，展示时按内容推断；同语言与上游失败对应的结果都是
  // undefined。调用前记下标题数 n，理由追加到末尾——一次 cache.getMany
  // 仍只查 1 次（不随内容数增长），没有 Ban 时不往 contents 加东西。
  const titleCount = result.rows.length;
  const translatedContents = await translateMany(
    [
      // 标题语言按标题内容单独识别（#3677），识别不出回落描述的语言；
      // 一次 map 拼条目，仍走同一次 translateMany（getMany 查 1 次）。
      ...result.rows.map((entry) =>
        titleContent(entry.job.title, entry.job.description.lang),
      ),
      ...(ban === null ? [] : [operatorTextContent(ban.reason, lang)]),
    ],
    lang,
  );
  // 回填只遍历前 n 位；理由译文固定取第 n 位（ban 为 null 时末位是
  // 标题，不能用 .at(-1)）。
  for (const [index, translated] of translatedContents
    .slice(0, titleCount)
    .entries()) {
    if (translated !== undefined) {
      rows[index].translatedTitle = translated;
    }
  }
  const translatedReason =
    ban === null ? undefined : translatedContents[titleCount];
  return {
    lang,
    rows,
    profileIncomplete,
    sort,
    view,
    // 「只看我有空的」（#3116）：开关状态原样下发（组件的开关链接与
    // Pager 都要带上）；noSchedule 是「打开开关但没设置可工作时间」的
    // 提示标记——weekly 空数组与未设置等价（#3110 的口径），此时过滤
    // 只剩与进行中单的冲突检查，组件要说明这一点并给设置页入口。
    // 开关关闭时两项都是 false，不依赖上面没查的 availability。
    available,
    noSchedule:
      available &&
      (availability === undefined || availability.weekly.length === 0),
    // 分页（STR-017 2/2，#3089）：page 用命令层压界后的值（?page=999
    // 落在最后一页），Pager 按它渲染当前页与上一页链接；total 是可见单
    // 总数，pageSize 固定 30。
    page: result.page,
    total: result.total,
    pageSize: result.pageSize,
    // 底图 key（#2574，ADR 0020）：浏览器可见、绑定域名的公开 key，瓦片
    // URL 必须在浏览器里拼，所以下发；只在地图视图下发（#2599 review），
    // 列表视图用不到、不随响应出去；没配为 null，地图视图降级提示。
    // 不写日志，也不下发 LINZ_API_KEY（数据服务 key）。
    basemapKey: view === "map" ? readBasemapKey() : null,
    // 距离说明（#2426）：排序切换上方注明距离按常驻区域估算，带当前
    // 常驻区域。home_suburb 是 notNull，没有资料（undefined）就是没填；
    // trim 后为空的串同样当没填（isWorkerProfileComplete 同一口径）。
    // 只下发给查看者本人的页面（位置隐私数据），不写日志。
    homeArea:
      profile === undefined || profile.homeSuburb.trim() === ""
        ? null
        : { suburb: profile.homeSuburb, city: profile.homeCity },
    // 常驻区域中心点（#2453，ADR 0009 / ADR 0017）：给后面的「使用当前
    // 位置」与地图视图打底。坐标来自 suburb 中心点大表，不是任何门牌
    // 坐标；没存资料、suburb 为空或资料里的 suburb 查不到中心点（表外
    // 地名）时 null。常驻 suburb 属位置隐私，只下发给查看者本人，不写
    // 日志。
    homeCenter:
      profile === undefined || profile.homeSuburb.trim() === ""
        ? null
        : (lookupSuburb(profile.homeSuburb, profile.homeCity) ?? null),
    // 被 Ban 的提示（#2010）：只下发理由与到期（operatorId / bannedAt
    // 是 Operator 侧审计数据，不离开服务端），形状照 /worker/me（#2009），
    // expiresAt 转 ISO 供组件按界面语言格式化。translatedReason 只在真
    // 的拿到译文时才加键（#3534）：同语言与上游失败都不留这个键。被 Ban
    // 时列表照常显示（不隐藏 Job；Grab 被拦由 #747 的门面负责）。
    ban:
      ban === null
        ? null
        : {
            reason: ban.reason,
            expiresAt:
              ban.expiresAt === null ? null : ban.expiresAt.toISOString(),
            ...(translatedReason === undefined
              ? {}
              : { translatedReason }),
          },
    // 受限横幅（#2815 X9）：只有没被 Ban 且 grabBlock 是 suspended 时
    // 才下发——同时被 Ban 时只出 Ban 横幅。判断必须用 grabBlock，不能
    // 只看 suspendedUntil / suspensionCause：暂停过期后这两个字段还在
    // （grabBlock 在到期那一刻起变空）。两个字段各判一次空只是类型收
    // 窄（grabBlock 是 suspended 时必有值）。只下发原因码与按语言格式
    // 化好的恢复时刻，不带分数、事件明细（#898 的隐私口径）。
    suspension:
      ban === null &&
      reliability.grabBlock === "suspended" &&
      reliability.suspendedUntil !== undefined &&
      reliability.suspensionCause !== undefined
        ? {
            cause: reliability.suspensionCause,
            untilText: formatDateTime(reliability.suspendedUntil, lang),
          }
        : null,
    // 工作权利过期的受限横幅（#3030）：只下发布尔，不带记录、签证到期
    // 日（细节在核验页）。同时被 Ban 时只出 Ban 横幅，与 suspension 同
    // 一口径。证件也过期时与服务端 Grab 判定同口径（commands.ts 的
    // workRightsForGrab）：按优先级算 identityUnverified，只出未核验横幅。
    workRightsExpired:
      ban === null &&
      identity.status === "verified" &&
      workRights.status === "expired",
    // 签证过期但已有待审的新提交（#3073）：与详情页 / 服务端 Grab 判定
    // 同口径（commands.ts 的 workRightsForGrab）——最新已通过记录的签证
    // 已过期（workRightsStatusFrom 不看 latest、只按已通过记录判）且证件
    // 仍有效（identity.status 为 verified 即 verifiedWorkerIds 的口径），
    // 同时最新一条是带类型的待审提交（workRights.status 为 pending；不带
    // 类型的存量待审不算，与核验页同口径）。横幅改说「审核中」，不给
    // 更新链接；同时被 Ban 时只出 Ban 横幅。
    workRightsPendingReview:
      ban === null &&
      identity.status === "verified" &&
      workRights.status === "pending" &&
      workRightsStatusFrom(undefined, latestVerified, today).status ===
        "expired",
    // Reliability 过低的受限横幅（#3030）：与抢单资格同一个判定——
    // getReliability 的 grabBlock 就是 reliabilityFor 按
    // minScoreToGrab（60）算出的受限原因，不再单独算分数；只下发布尔，
    // 不带分数（#898 的隐私口径，分数只在「我的」页看）。grabBlock 是
    // suspended 时不会同时是 reliabilityLow（reliabilityFor 的口径），
    // 停接单横幅优先。同时被 Ban 时只出 Ban 横幅。
    reliabilityLow:
      ban === null && reliability.grabBlock === "reliabilityLow",
    // 未核验横幅（#2520）：只下发状态字符串，不带记录、照片 ref、驳回
    // 理由。「已通过、重新提交待审核」已归为 verified，不显示横幅。
    identity: identity.status,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: t(loaderData.lang, "worker.jobs.metaTitle") }];
}

// 地图视图本体（#2575，ADR 0020）：Leaflet 在模块顶层访问 window，SSR
// 时不能求值——只在挂载后渲染，经 lazy 的动态 import 按需拉进来（动态
// import 不进静态依赖图，Leaflet 不进其他 bundle：守卫见
// app/worker/job-map-bundle.test.ts）。加载中显示 loading 占位。
const JobMapView = lazy(() => import("../worker/job-map-view"));

export default function WorkerJobsPage() {
  const {
    lang,
    rows,
    profileIncomplete,
    sort,
    view,
    available,
    noSchedule,
    page,
    total,
    pageSize,
    basemapKey,
    ban,
    suspension,
    workRightsExpired,
    workRightsPendingReview,
    reliabilityLow,
    identity,
    homeArea,
    homeCenter,
  } = useLoaderData<typeof loader>();

  // 实时更新（#2194，#1108 拆 4/5）：浏览器端连变化信号通道（#2192），
  // 收到信号防抖后重跑列表 loader，数据仍由本 loader 判断谁能看到什么。
  // hook 必须在下面的 rows.length === 0 提前 return 之前调用。
  useJobListLive();

  // 「使用当前位置」（#2497，ADR 0020）：定位不上传服务器——不进 URL、
  // 表单、fetcher、日志；组件状态之外只在浏览器端 sessionStorage 里保
  // 一份（#2498，见 current-location-store），同一次会话里切排序、往返
  // 详情页不再重复授权。初始 null：SSR 与客户端首帧都渲染服务端的常驻
  // 区域版本（hydration 一致），进页不弹定位授权。
  const [position, setPosition] = useState<LatLng | null>(null);
  // 拿不到定位（拒绝 / 不可用 / 超时 / 不支持）的一句提示（#2498）：
  // 常驻区域估算照旧；只在点击后的失败回调里置 true，从 sessionStorage
  // 恢复不算失败，成功后清掉。
  const [locationFailed, setLocationFailed] = useState(false);
  // 「使用当前位置」按钮只在挂载后渲染（票面：没开 JS 时页面照常是
  // 服务端渲染的常驻区域版本）；渲染期不读 navigator（SSR 会报错，
  // hydration 也不一致）。
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
    // 会话内保持（#2498）：重新挂载（往返详情页、切排序返回）时从
    // sessionStorage 恢复上次的定位；坏值在这里被当作没有并清掉。
    // 恢复路径不置失败标志——没有发生新的一次失败。
    const saved = readCurrentLocation();
    if (saved !== null) {
      setPosition(saved);
    }
  }, []);
  // 拿到定位后现算距离与排序（#2497）：纯函数见 current-location-distance。
  // SSE 刷新（上面的 useJobListLive）只会整体替换 rows、不卸载组件，
  // memo 依赖 rows 自动重算，不另存算好的副本。#3089 起 rows 只是当前
  // 页（ADR 0020：定位坐标不上传，服务端分页只能按常驻区域切页）——
  // 「使用当前位置」的重排只在本页内生效，不跨页、不改变 URL 页码。
  const located = useMemo(
    () => applyCurrentLocation(rows, position, sort),
    [rows, position, sort],
  );

  // 「改回常驻地址」（#2577）：只动浏览器状态——清组件状态和
  // sessionStorage，距离与排序由 applyCurrentLocation(null) 直接回到
  // 服务端下发的常驻版本，不发请求。
  const handleUseHomeLocation = () => {
    setPosition(null);
    clearCurrentLocation();
    setLocationFailed(false);
  };

  // 「使用当前位置」（#2497，ADR 0020）：Worker 点了按钮浏览器才请求
  // 定位。拿不到定位（拒绝 / 不可用 / 超时 / 不支持）回到常驻区域版本
  // ——之前拿到过的定位也作废，组件状态与 sessionStorage 一并清掉——
  // 位置行下出一句 info 提示（#2498），页面不报错；拿到后写进
  // sessionStorage 保持到会话结束，提示随之消失；从 sessionStorage 恢复
  // 时不出提示。浏览器给的位置也是不可信输入：经 toValidLatLng 校验是
  // 有限且在范围内的数字才进状态（#2577）；坐标只进组件状态与
  // sessionStorage，不进 URL / 表单 / fetcher / 日志（ADR 0020「设备
  // 定位不上传服务器」）。requestLocation 的 done 只调一次，晚到的回调
  // 不会覆盖已更新的状态。状态与副作用都留在页面：位置行组件
  //（JobsLocationRow，#2626）只负责展示，回调从这里传下去。
  const handleUseCurrentLocation = () => {
    requestLocation(navigator.geolocation, (fix) => {
      const fixLatLng =
        fix === undefined
          ? null
          : toValidLatLng({
              lat: fix.coords.latitude,
              lng: fix.coords.longitude,
            });
      if (fixLatLng === null) {
        setPosition(null);
        clearCurrentLocation();
        setLocationFailed(true);
        return;
      }
      setPosition(fixLatLng);
      writeCurrentLocation(fixLatLng);
      setLocationFailed(false);
    });
  };

  // 资料未填全的引导（#1535）：按资料状态显示，不看列表是否为空——
  // 填全前即使列表有单（少见，资料决定可见性）也要提示。链接文字避开
  // 底栏的「Me」/「我的」，避免页面级 exact 定位撞车。
  const hint = profileIncomplete ? (
    <Alert tone="info" title={t(lang, "worker.jobs.profileIncomplete.title")}>
      <p>
        {t(lang, "worker.jobs.profileIncomplete.body")}{" "}
        <Link to="/worker/me" className="text-primary underline">
          {t(lang, "worker.jobs.profileIncomplete.link")}
        </Link>
      </p>
      {/* 没有常驻区域（#2426）：距离说明没法算，提示补一句；链接沿用
          上面那个（不另放第二个指向同一页的链接，#2426 decided）。 */}
      {homeArea === null && (
        <p className="mt-1">
          {t(lang, "worker.jobs.distanceNote.noHomeArea")}
        </p>
      )}
    </Alert>
  ) : null;
  // 被 Ban 的暂停接单提示（#2010）：与「我的」页同一个组件（#2009），
  // 放在页面最顶部（两个分支都在）；ban 为 null（没 Ban / 已解除 /
  // 已到期）时组件返回 null。
  const banNotice = <WorkerBanNotice lang={lang} ban={ban} />;
  // 受限横幅（#2815 X9）：紧挨 Ban 提示，两个分支都在；同时被 Ban 时
  // loader 下发的 suspension 为 null，横幅自然不出现（只出 Ban 横幅）。
  const suspensionNotice = (
    <WorkerSuspensionNotice lang={lang} suspension={suspension} />
  );
  // 工作权利过期的受限横幅（#3030）：紧挨停接单横幅，两个分支都在；
  // 链接去核验页更新（正文不带签证到期日，细节在核验页）。
  const workRightsNotice = workRightsExpired ? (
    <WorkerRestrictionNotice
      id="work-rights-expired"
      title={t(lang, "worker.jobs.suspension.title")}
      body={t(lang, "worker.jobs.notice.workRightsExpired")}
      link={{
        to: "/worker/identity",
        label: t(lang, "worker.jobs.notice.workRightsExpiredLink"),
      }}
    />
  ) : null;
  // 签证过期但已有待审的新提交（#3073）：同一位置只出一条——两个布尔
  // 互斥（workRights.status 一个是 pending 一个是 expired）。正文与 Job
  // 详情的「审核中」文案共用；不链接去重新提交（再提交会撞
  // one_pending_per_worker），进度在核验页看。
  const workRightsPendingReviewNotice = workRightsPendingReview ? (
    <WorkerRestrictionNotice
      id="work-rights-pending-review"
      title={t(lang, "worker.jobs.suspension.title")}
      body={t(lang, "identity.grab.workRightsPendingReview")}
    />
  ) : null;
  // Reliability 过低的受限横幅（#3030）：紧挨工作权利横幅；正文与 Job
  // 详情的拦截文案共用（grabRejected.reliabilityLow），横幅不带分数
  //（#898 的隐私口径，分数只在「我的」页看）。
  const reliabilityLowNotice = reliabilityLow ? (
    <WorkerRestrictionNotice
      id="reliability-low"
      title={t(lang, "worker.jobs.suspension.title")}
      body={t(lang, "worker.jobDetail.grabRejected.reliabilityLow")}
    />
  ) : null;
  // 未核验横幅（#2520）：紧跟 Ban 提示，两个分支都在；verified 时为 null。
  const identityNotice = <WorkerIdentityNotice lang={lang} status={identity} />;

  // 空列表（#2599 review）：不再整体提前返回——排序 / 视图切换条照常
  // 渲染（地图视图没有单时也能切回列表、没配底图 key 时也看得到降级
  // 提示），列表视图才显示空状态；地图块见下面的 view 分支。开着
  // 「只看我有空的」的空列表（#3116）说的是过滤后的空，标题换成过滤
  // 口径的文案；描述沿用默认那句。资料未填全优先（与过滤开关同显时，
  // 资料决定了可见性，先说资料）。
  let emptyTitleKey: MessageKey;
  let emptyDescriptionKey: MessageKey;
  if (profileIncomplete) {
    emptyTitleKey = "worker.jobs.empty.incompleteTitle";
    emptyDescriptionKey = "worker.jobs.empty.incompleteDescription";
  } else if (available) {
    emptyTitleKey = "worker.jobs.onlyAvailableEmpty";
    emptyDescriptionKey = "worker.jobs.empty.description";
  } else {
    emptyTitleKey = "worker.jobs.empty.title";
    emptyDescriptionKey = "worker.jobs.empty.description";
  }
  const emptyState = (
    <EmptyState
      icon={<Briefcase size={24} />}
      title={t(lang, emptyTitleKey)}
      description={t(lang, emptyDescriptionKey)}
    />
  );

  // 切换条下面的主体：地图视图 / 空列表 / 列表三选一（不用嵌套三元）。
  let body: ReactNode;
  if (view === "map") {
    // 地图视图（#2575，ADR 0020）：框架降级（没配 key）与地图本体都
    // 在这里；Leaflet 只在挂载后经上面的 lazy 动态 import 加载，SSR
    // 与首帧渲染空框架（挂载前的占位由框架的高度给足）。弹出卡片与
    // 列表共用同一份 located.rows、同一张卡片组件、同一套距离口径
    //（#2447 验收 1）；中心点有当前位置用当前位置，否则用常驻区域
    //（mapCenter 纯函数）。位置与半径都只在浏览器里，不进 URL。
    body = (
      <JobMapFrame lang={lang} basemapKey={basemapKey}>
        {basemapKey !== null && mounted && (
          <Suspense
            fallback={
              <p className="p-4 text-sm text-muted-foreground">
                {t(lang, "worker.jobs.map.loading")}
              </p>
            }
          >
            <JobMapView
              rows={located.rows}
              basis={located.basis}
              center={mapCenter(position, homeCenter)}
              lang={lang}
              basemapKey={basemapKey}
            />
          </Suspense>
        )}
      </JobMapFrame>
    );
  } else if (rows.length === 0) {
    body = emptyState;
  } else {
    body = (
      <ul className="flex flex-col gap-3">
        {located.rows.map((row) => (
          <li key={row.id}>
            {/* 卡片本体在 worker/open-job-card：列表和地图弹出框共用
                同一个组件、同一份行（#2447 验收 1），距离口径由 basis
                传入（#2497）。 */}
            <OpenJobCard row={row} lang={lang} basis={located.basis} />
          </li>
        ))}
      </ul>
    );
  }

  // 紧凑两行（#2628，#2621 拆 3/4）：外壳滚动区不是 flex/gap 容器，页面
  // 根容器用 gap-1——位置行、工具行、列表互相只留 4px，中英文在 393 /
  // 412 宽都只占两行。工具行必须是根容器的直接子元素：sticky 的活动范围
  // 限于父容器内容框，包进中间容器（只到工具行为止）就滚不动了。提示
  // （Ban / 受限 / 未核验 / 资料引导）之间的间距与到两行的空隙仍按原来的
  // gap-3，由提示块自己的 mb-2 给出。提示组件在无事可提时自己返回
  // null，元素本身总是非空——按数据判断有没有提示，否则会多出一个空块
  // （浏览器验收量到位置行上方多 12px）；六个提示逐个作子元素写，不拼
  // 成数组（数组子元素要 key，dev 下 React 报警告）。
  const hasNotices =
    ban !== null ||
    suspension !== null ||
    workRightsExpired ||
    workRightsPendingReview ||
    reliabilityLow ||
    identity !== "verified" ||
    profileIncomplete;
  return (
    <div className="flex flex-col gap-1">
      {hasNotices && (
        <div className="mb-2 flex flex-col gap-3">
          {banNotice}
          {suspensionNotice}
          {workRightsNotice}
          {workRightsPendingReviewNotice}
          {reliabilityLowNotice}
          {identityNotice}
          {hint}
        </div>
      )}
      {/* 位置行（#2626，#2621 拆 1/4）：距离说明 + 小号切换按钮收进
          JobsLocationRow 一行——左边定位图标 + 当前依据（常驻地址 /
          「当前位置」）单行省略号截断，完整说明句给读屏软件（sr-only）；
          右边小号按钮可见文字用短文案、可访问名称保留完整文案。只在
          列表有单且有常驻区域时渲染（空列表分支只有提示、切换条与
          地图 / 空状态，#2599 review；没有常驻区域时列表必为空，
          isJobVisibleToWorker 对无资料返回 false，走不到这里）；「使用
          当前位置」只在挂载后出现（SSR 与无 JS 没有，进页不弹授权）。
          口径切换的回调在上面：坐标只进组件状态与 sessionStorage，不上传
          （ADR 0020）。 */}
      {rows.length > 0 && homeArea !== null && (
        <JobsLocationRow
          lang={lang}
          homeArea={homeArea}
          basis={located.basis}
          mounted={mounted}
          locationFailed={locationFailed}
          onUseCurrent={handleUseCurrentLocation}
          onUseHome={handleUseHomeLocation}
        />
      )}
      {/* 工具行（#2621 拆 2/4）：左边「列表 / 地图」分段切换（#2574 的
          切换条），右边排序下拉（#1829 的切换条改下拉，无 JS 可用）+
          「只看我有空的」开关链接（#3116）。排序、视图、开关、页码互相
          保留：切排序 / 视图保留 available（两个组件都带上、开关链接也
          拼进 href），切开关不带 page 回到第 1 页；开关链接本身是纯 GET
          导航（无 JS 可用），开时 aria-pressed 高亮、再点即关。空列表也
          渲染（#2599 review）。吸顶（#2628）：滚动到工具行时钉在滚动区
          顶边（外壳头部在滚动区外，贴着顶栏下沿，不遮顶栏）。用 -top-4
          不用 top-0：sticky 的吸附线按滚动区内边距框算，top-0 会停在
          py-4 上内边距下 16px，滚过的卡片从这道缝露出来（浏览器验收）；
          z-[1100] 压过地图框隔离后的整个层叠上下文（见 job-map-frame）。
          负 margin + 同值内边距盖住滚动区的 px-4：不透明背景才铺满滚动
          区宽，滚过的卡片不会从两侧露出。控件里最低 44px（min-h-11），
          行高够触控区；flex-wrap 只在放不下时折行（目标视口放得下，
          e2e 断言单行）。矮视口（LAY-017，short: 见 app.css）：横屏
          高度不足 500px 时吸顶改随滚动收起——钉住的 44px 会把内容区可视
          高度压到视口一半以下；竖屏不触发，吸顶照旧。 */}
      <div
        data-testid="jobs-toolbar"
        className="sticky -top-4 z-[1100] -mx-4 flex flex-wrap items-center justify-between gap-2 bg-background px-4 short:static"
      >
        <JobsViewToggle lang={lang} sort={sort} view={view} available={available} />
        <div className="flex flex-wrap items-center justify-end gap-2">
          <JobsSortSelect lang={lang} sort={sort} view={view} available={available} />
          {/* 开关链接（#3116）：href 按取反后的 available 拼（jobsHref
              只在打开时写 available=1），不带 page 天然回第 1 页。紧凑
              chip（布局修正）：393 / 412 宽、中英文下「列表/地图 + 排序 +
              开关」要挤在一行（#2629 的单行与首卡顶边基线），可见文字用
              短文案，完整含义放 aria-label 与 title；圆圈 / 打勾图标表示
              开关态（不只靠颜色），打开时填充高亮。min-h-11 保 44px 高。 */}
          <Link
            to={jobsHref({ sort, view, available: !available })}
            aria-pressed={available}
            aria-label={t(lang, "worker.jobs.onlyAvailable")}
            title={t(lang, "worker.jobs.onlyAvailable")}
            className={`inline-flex min-h-11 items-center gap-1 whitespace-nowrap rounded-control border px-2.5 text-sm font-medium ${
              available
                ? "border-primary bg-info-soft text-primary"
                : "border-border text-muted-foreground hover:text-foreground"
            }`}
          >
            {available ? <CheckCircle size={16} /> : <Circle size={16} />}
            {t(lang, "worker.jobs.onlyAvailableShort")}
          </Link>
        </div>
      </div>
      {/* 没设置可工作时间（#3116）：开关打开时说明当前过滤口径——没设置
          不等于全隐藏，只隐藏与已接工单时间冲突的单；链接去设置页，链接
          文字复用「我的」页入口的同一句（写法同资料引导 hint 的链接）。 */}
      {noSchedule && (
        <Alert tone="info">
          <p>
            {t(lang, "worker.jobs.onlyAvailableNoSchedule")}{" "}
            <Link to="/worker/me/availability" className="text-primary underline">
              {t(lang, "worker.me.availabilityLink")}
            </Link>
          </p>
        </Alert>
      )}
      {body}
      {/* 分页条（STR-017 2/2，#3089）：两种视图共用同一页 rows，放在
          body 之后、分支之外（写法同 operator.jobs.tsx）。翻页链接经
          hrefFor 保留 sort / view / available（#3116）；切到别的排序、
          视图或开关状态走 JobsViewToggle / JobsSortSelect 的链接与表单、
          开关自己的链接——都不带 page，天然回到第 1 页。 */}
      <Pager
        lang={lang}
        page={page}
        total={total}
        pageSize={pageSize}
        hrefFor={(p) => jobsHref({ sort, view, available, page: p })}
      />
    </div>
  );
}
