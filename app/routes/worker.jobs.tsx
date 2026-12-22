// Worker 的可抢工单列表（#235，design-system/labors/pages/worker.md
// 「工单卡片」）：数据经 commandsFor 走查询门面——Grab 前地址按查看者
// 裁剪，只有区 / 城市（#164；送货单的送达 suburb / city 由 ADR 0019
// 放开，#2429 起卡片标明取货 → 送达）。手机优先，一列卡片：标题 + 到手
// 金额，第二行区 / 城市、大约距离（#1828，suburb 中心点估算；送货单
// 写明「到取货点」并另显示「取货到送达」估算）与时间窗口，Organization
// 名义发布的单带 Organization 名称行（#748，ADR 0007，不显示发布的
// Member），第三行 Requester 评分（#490，聚合 { average, count }，
// 无评分显示「暂无评分」）；整张卡链接到详情页，卡片上不放抢单按钮
//（避免误触，抢单只在详情页底部操作栏）。列表上方有按开始时间 / 按
// 距离的排序切换（#1829，选择记在 URL 参数里）与列表 / 地图视图切换
//（#2574，?view=map；地图视图见 worker/job-map-frame），筛选条、标签由后续
// 子票补。
import { useEffect, useMemo, useState } from "react";
import { Link, useLoaderData } from "react-router";
import type { Route } from "./+types/worker.jobs";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { getServerRepository } from "../db/repository.server";
import { loadIdentityStatus } from "../core/identity-verification";
import {
  getServerIdentityVerificationStore,
  getServerMarketplace,
} from "../core/marketplace.server";
import { minutesUntilOpen } from "../core/open-phase-access";
import { t } from "../i18n";
import { formatTimeWindow, localDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { formatRating } from "../i18n/rating-format";
import { formatDistanceKm, formatPickupToDropoffKm } from "../i18n/distance-format";
import {
  roundDistanceKm,
  type RoundedDistanceKm,
} from "../core/distance-rounding";
import { getServerBatchContentTranslator } from "../translate/translator.server";
import { isWorkerProfileComplete } from "../worker/profile-completeness";
import { WorkerBanNotice } from "../worker/ban-notice";
import { WorkerIdentityNotice } from "../worker/identity-notice";
import { parseJobSort, sortOpenJobs } from "../worker/open-job-sort";
import { jobsHref, parseJobView } from "../worker/job-view";
import { JobMapFrame } from "../worker/job-map-frame";
import { readBasemapKey } from "../worker/basemap-config.server";
import { applyCurrentLocation } from "../worker/current-location-distance";
import {
  clearCurrentLocation,
  readCurrentLocation,
  toValidLatLng,
  writeCurrentLocation,
} from "../worker/current-location-store";
import type { LatLng } from "../core/distance";
import { requestLocation } from "../worker/request-location";
import { useJobListLive } from "../worker/use-job-list-live";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Briefcase } from "../ui/icons";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { Money } from "../ui/money";

/** loader 下发给组件的行（timeWindow 已在服务端格式化成展示串）。 */
type OpenJobRow = {
  id: string;
  title: string;
  status: "open";
  priceCents: number;
  timeWindowText: string;
  addressSuburb: string | null;
  addressCity: string | null;
  /**
   * Organization 名义发布时的名称（#748，ADR 0007）：个人 Requester 的
   * 单是 null（页面不渲染名称行）。只下发 name，nzbn / gstNumber 不进
   * loader 数据。
   */
  organizationName: string | null;
  /** Requester 的评分聚合（#490）：键只有 average / count，无评分 null + 0。 */
  requesterRating: { average: number | null; count: number };
  /**
   * 大约距离（#1828，ADR 0009 / ADR 0017）：命令层用 suburb 中心点算的
   * km，loader 在服务端取整后才下发（整公里或「<1」，文案在渲染时做）。
   * 取整只为展示（ADR 0019 起送达 suburb / city 在浏览开放 Job 时对
   * Worker 可见，原始浮点不再有防反推的必要），原始 km 留在服务端。
   * 任一 suburb 查不到中心点时是 null（卡片不渲染距离——这种 Job 本来
   * 不可见，只是兜底）。只带数字，不带地址字段（street / postcode 不
   * 下发；送达 suburb / city 已由 #2429 接上，见下面的 dropoffSuburb /
   * dropoffCity）。
   */
  distanceKm: RoundedDistanceKm | null;
  /** 送货单的取货到送达估算（#1828，同样已取整）：非送货单或查不到中心点是 null。 */
  pickupToDropoffKm: RoundedDistanceKm | null;
  /** 送货单（#1828）：距离按取货点算，卡片写明「到取货点」。 */
  isDelivery: boolean;
  /**
   * 送达区域（#2429，ADR 0019）：Worker 浏览开放 Job 时放开的只有区域
   * 级两列，街道门牌、邮编、Pickup Reference 仍是 restricted，不下发。
   * 逐字段列（conventions：不整体下发 Job）；非送货单或 Job 没有该字段
   * 时是 null——两个键都写、写 null，不省略（行的键集合不随送货与否变化）。
   */
  dropoffSuburb: string | null;
  dropoffCity: string | null;
  /**
   * Priority Window 内 Tier 不够时的开放时刻（#744，ISO 字符串，卡片
   * 显示「X 分钟后开放」）：可抢（含 Favorite / Tier 够 / 公开阶段）是
   * null。只下发时刻，分钟数在渲染时现算；不下发 Favorite 名单或
   * 阶段配置。
   */
  opensAt: string | null;
  /**
   * 标题按阅读者语言的译文（#808）：同语言、翻译失败（记 `console.error`）
   * 都返回 undefined，此时不写这个键，卡片照常显示原标题。
   */
  translatedTitle?: string;
  /**
   * 取货 suburb 的中心点（#2453，ADR 0009 / ADR 0017）：给后面的「使用
   * 当前位置」与地图视图打底。坐标一律来自 suburb 中心点大表，不是 Job
   * 存的门牌坐标（addressLat / addressLng 是 restricted，Grab 前不下发，
   * ADR 0017）。suburb 查不到中心点时不写这个键（写法同 translatedTitle，
   * 不要写 undefined / null）——列表里的单可见性已要求 suburb 查得到，
   * 缺键只是兜底。
   */
  pickupCenter?: { lat: number; lng: number };
  /**
   * 送达 suburb 的中心点（#2455，ADR 0009 / ADR 0017 / ADR 0019）：给
   * 地图弹出卡片与按当前位置算到送达点的距离打底。坐标一律来自 suburb
   * 中心点大表，不是 Job 存的送达门牌坐标（dropoffLat / dropoffLng 是
   * restricted，Grab 前不下发，ADR 0017）。只有送货单有（与 isDelivery
   * 同口径）；送达 suburb 查不到中心点时不写这个键（写法同 pickupCenter，
   * 不要写 undefined / null）。
   */
  dropoffCenter?: { lat: number; lng: number };
};

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  // 排序选择只放 URL（#1829，多实例约定不存 session / cookie）：默认按
  // 开始时间，?sort=distance 按距离由近到远；非法值回落按开始时间。
  const searchParams = new URL(request.url).searchParams;
  const sort = parseJobSort(searchParams.get("sort"));
  // 列表 / 地图视图（#2574）同样只放 URL：只有精确的 ?view=map 是地图。
  const view = parseJobView(searchParams.get("view"));
  // user 已取到，经 opts 传入（不重复读会话），写法同 /worker/assignments。
  const lang = await getLang(request, { user });
  const marketplace = getServerMarketplace();
  // 命令层按 requesterId 去重查评分聚合（#490），loader 不逐卡重复查。
  const jobs = await commandsFor(
    user,
    marketplace,
  ).listOpenJobsWithRequesterRating();
  // Organization 名称（#748，ADR 0007）：Organization 单的 requesterId 就是
  // orgId，照评分聚合的去重写法（#490）按 requesterId 去重查，不逐卡重复
  // 查；查不到（个人 Requester）是 null。直接读 Organization 不违反
  // conventions 的「不直接读 Job」（读的不是 Job，也无地址裁剪问题）。
  const repository = getServerRepository();
  // 资料完整度（#1535）：固定多查 1 次（getWorkerProfile 按 userId 取
  // 一行，不随数据量增长），每次 loader 现算，不在客户端缓存。与 Ban
  // 提示（#2010）并行查：是否被 Ban 由命令层 myActiveBan 按 marketplace
  // 的 clock 判定（不拿本页的时刻，测试才拨得动钟；到期那一刻起不再算
  // Ban），固定多查 1 次，不随 Job 数增长。核验状态（#2520）同样并行：
  // latestFor + verifiedWorkerIds 各 1 次，与核验页同口径。
  const [profile, ban, identity] = await Promise.all([
    repository.getWorkerProfile(user.id),
    commandsFor(user, marketplace).myActiveBan(),
    loadIdentityStatus(
      getServerIdentityVerificationStore(),
      user.id,
      localDayKey(new Date()),
    ),
  ]);
  const profileIncomplete = !isWorkerProfileComplete(profile);
  const organizationNames = new Map(
    await Promise.all(
      [...new Set(jobs.map((entry) => entry.job.requesterId))].map(
        async (requesterId) => {
          const organization = await repository.getOrganization(requesterId);
          return [requesterId, organization?.name ?? null] as const;
        },
      ),
    ),
  );
  // 排序（#1829）在内存里做，查库次数不变：sortOpenJobs 先 slice 复制
  // 再排（不改门面返回的数组），rows 与下面的翻译循环必须用同一个排好
  // 的数组，译文才跟得上行的位置。
  const sorted = sortOpenJobs(jobs, sort);
  // suburb 中心点大表（#2453）带全量 LINZ 数据，只能动态 import，路由
  // 文件不能静态引入（不进客户端 bundle，写法同 requester.jobs.$jobId
  // 的 acceptanceDistanceRow）。查表是纯内存操作，不加查库。
  const { lookupSuburb } = await import("../core/nz-suburbs");
  // loader 数据要过 JSON 序列化：时间窗口在服务端格式化成展示串再下发；
  // 字段逐个列（conventions：不整体下发 Job），requesterRating 只带
  // average / count（不带评分人 id 或单条评分）。
  const rows: OpenJobRow[] = sorted.map((entry) => {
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
  // 标题按阅读者语言带译文（#808）：原文语言沿用描述的语言（与 #807
  // 详情页一致，代拍板）。一页标题的已有译文一次批量取缓存（查库次数
  // 固定为 1，不随行数增长；全部行与阅读者同语言时不查库，#2476），
  // 缺译文的键仍逐条串行调 Google、不占数据库连接（#806 的 decided
  // 评论；#2475 起翻译不再占连接，串行仍保留）。translateMany 不抛错：
  // 同语言、翻译失败（记 `console.error`）对应的结果都是 undefined，
  // 行不写 translatedTitle 键、卡片照常显示原标题。列表卡片不放「查看
  // 原文」（详情页 #807 可看），也不用 TranslatedText 组件（带机器
  // 翻译标记，列表不需要）。
  const translateMany = getServerBatchContentTranslator();
  const translatedTitles = await translateMany(
    sorted.map((entry) => ({
      text: entry.job.title,
      lang: entry.job.description.lang,
    })),
    lang,
  );
  for (const [index, translated] of translatedTitles.entries()) {
    if (translated !== undefined) {
      rows[index].translatedTitle = translated;
    }
  }
  return {
    lang,
    rows,
    profileIncomplete,
    sort,
    view,
    // 底图 key（#2574，ADR 0020）：浏览器可见、绑定域名的公开 key，瓦片
    // URL 必须在浏览器里拼，所以下发；没配为 null，地图视图降级提示。
    // 不写日志，也不下发 LINZ_API_KEY（数据服务 key）。
    basemapKey: readBasemapKey(),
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
    // expiresAt 转 ISO 供组件按界面语言格式化。被 Ban 时列表照常显示
    //（不隐藏 Job；Grab 被拦由 #747 的门面负责）。
    ban:
      ban === null
        ? null
        : {
            reason: ban.reason,
            expiresAt:
              ban.expiresAt === null ? null : ban.expiresAt.toISOString(),
          },
    // 未核验横幅（#2520）：只下发状态字符串，不带记录、照片 ref、驳回
    // 理由。「已通过、重新提交待审核」已归为 verified，不显示横幅。
    identity: identity.status,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: t(loaderData.lang, "worker.jobs.metaTitle") }];
}

/** 排序切换的两个选项（#1829）与视图切换的两个选项（#2574）：href 由
 * jobsHref 按另一项的当前值拼，默认值不写进 URL（避免两个等价 URL）；
 * 当前项的判断见下面的切换条。 */
const SORT_OPTIONS = ["start", "distance"] as const;
const VIEW_OPTIONS = ["list", "map"] as const;

export default function WorkerJobsPage() {
  const {
    lang,
    rows,
    profileIncomplete,
    sort,
    view,
    basemapKey,
    ban,
    identity,
    homeArea,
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
  // memo 依赖 rows 自动重算，不另存算好的副本。
  const located = useMemo(
    () => applyCurrentLocation(rows, position, sort),
    [rows, position, sort],
  );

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
  // 未核验横幅（#2520）：紧跟 Ban 提示，两个分支都在；verified 时为 null。
  const identityNotice = <WorkerIdentityNotice lang={lang} status={identity} />;

  if (rows.length === 0) {
    const emptyKeys = profileIncomplete
      ? {
          title: "worker.jobs.empty.incompleteTitle",
          description: "worker.jobs.empty.incompleteDescription",
        } as const
      : {
          title: "worker.jobs.empty.title",
          description: "worker.jobs.empty.description",
        } as const;
    // 未核验横幅（#2520）与资料提示可能同时出现：包一层 gap-3，提示之间
    // 不贴在一起（与有单分支同一间距）。
    return (
      <div className="flex flex-col gap-3">
        {banNotice}
        {identityNotice}
        {hint}
        <EmptyState
          icon={<Briefcase size={24} />}
          title={t(lang, emptyKeys.title)}
          description={t(lang, emptyKeys.description)}
        />
      </div>
    );
  }

  // 外壳滚动区不是 flex/gap 容器：提示、切换条、列表包一层 gap-3，
  // 切换条和第一张卡片之间的空隙与卡片间距一致（#1829 review）。
  return (
    <div className="flex flex-col gap-3">
      {banNotice}
      {identityNotice}
      {hint}
      {/* 距离说明（#2426 / #2497 / #2577）：拿到定位时换成完整句子「距离
          按你的当前位置估算」（只会在挂载后出现：position 只在 effect 和
          点击回调里置值，SSR 与首帧都是常驻句子），
          没有时照旧注明按常驻区域估算并带上当前常驻区域，「按距离」才
          有可解释的依据；没有常驻区域时列表必为空（isJobVisibleToWorker
          对无资料返回 false）、走不到这里，提示并进上面的 hint。 */}
      {homeArea !== null && (
        <p data-testid="distance-note" className="text-sm text-muted-foreground">
          {located.basis === "current"
            ? t(lang, "worker.jobs.distanceNote.current")
            : t(lang, "worker.jobs.distanceNote")
                .split("{area}")
                .join(`${homeArea.suburb}, ${homeArea.city}`)}
        </p>
      )}
      {/* 「使用当前位置」（#2497，ADR 0020）：Worker 点了按钮浏览器才
          请求定位，按钮只在挂载后渲染（SSR 输出没有它，进页不弹授权）。
          拿不到定位（拒绝 / 不可用 / 超时 / 不支持）回到常驻区域版本——
          之前拿到过的定位也作废，组件状态与 sessionStorage 一并清掉——
          按钮下出一句 info 提示（#2498），页面不报错；拿到后写进
          sessionStorage 保持到会话结束，提示随之消失；从 sessionStorage
          恢复时不出提示。浏览器给的位置也是不可信输入：
          经 toValidLatLng 校验是有限且在范围内的数字才进状态（#2577）；坐标只进组件状态与 sessionStorage，
          不进 URL / 表单 / fetcher / 日志（ADR 0020「设备定位不上传
          服务器」）。requestLocation 的 done 只调一次，晚到的回调不会
          覆盖已更新的状态。 */}
      {mounted && (
        <div>
          {located.basis === "current" ? (
            // 「改回常驻地址」（#2577）：只动浏览器状态——清组件状态和
            // sessionStorage，距离与排序由 applyCurrentLocation(null) 直接
            // 回到服务端下发的常驻版本，不发请求。
            <Button
              type="button"
              variant="secondary"
              size="md"
              data-testid="use-home-location"
              onClick={() => {
                setPosition(null);
                clearCurrentLocation();
                setLocationFailed(false);
              }}
            >
              {t(lang, "worker.jobs.useHomeLocation")}
            </Button>
          ) : (
            <Button
              type="button"
              variant="secondary"
              size="md"
              data-testid="use-current-location"
              onClick={() => {
                requestLocation(navigator.geolocation, (fix) => {
                  // 拿不到定位，或浏览器给的坐标不是有限的、在范围内的
                  // 数字（#2577）：都按失败处理。之前成功过（或从
                  // sessionStorage 恢复）也一并作废：页面回到常驻区域
                  // 估算，和提示「仍按常驻地址估算」一致。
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
              }}
            >
              {t(lang, "worker.jobs.useCurrentLocation")}
            </Button>
          )}
          {/* 失败提示（#2498）：info 用 role="status"，不打断读屏；常驻
              说明（上面 distance-note）与服务端距离照旧。 */}
          {locationFailed && (
            <div className="mt-2" data-testid="location-failed">
              <Alert tone="info">
                {t(lang, "worker.jobs.currentLocationFailed")}
              </Alert>
            </div>
          )}
        </div>
      )}
      {/* 排序切换（#1829）：纯 GET 导航（链接换 ?sort=），当前项高亮 +
          aria-current，写法同 operator.jobs 的筛选条。空列表不渲染（上面
          提前返回）。切到默认项回不带参数的地址，避免两个等价 URL。 */}
      <nav
        aria-label={t(lang, "worker.jobs.sort.label")}
        className="flex flex-wrap gap-2"
      >
        {SORT_OPTIONS.map((option) => (
          <Link
            key={option}
            to={jobsHref({ sort: option, view })}
            aria-current={sort === option ? "page" : undefined}
            className={toggleClass(sort === option)}
          >
            {t(lang, `worker.jobs.sort.${option}`)}
          </Link>
        ))}
      </nav>
      {/* 列表 / 地图切换（#2574）：写法同上面的排序条，切视图保留当前
          sort。地图视图没配底图 key 时，这里的「列表」就是切回去的链接。 */}
      <nav
        aria-label={t(lang, "worker.jobs.view.label")}
        className="flex flex-wrap gap-2"
      >
        {VIEW_OPTIONS.map((option) => (
          <Link
            key={option}
            to={jobsHref({ sort, view: option })}
            aria-current={view === option ? "page" : undefined}
            className={toggleClass(view === option)}
          >
            {t(lang, `worker.jobs.view.${option}`)}
          </Link>
        ))}
      </nav>
      {view === "map" ? (
        <JobMapFrame lang={lang} basemapKey={basemapKey} />
      ) : (
        <ul className="flex flex-col gap-3">
          {located.rows.map((row) => {
            const location = [row.addressSuburb, row.addressCity]
              .filter((part) => part !== null && part !== "")
              .join(", ");
            // 送达区域（#2429）：与地点同一拼法（「suburb, city」，空段
            // 过滤），非送货单（两项都 null）拼出空串，回落显示地点。
            const dropoffArea = [row.dropoffSuburb, row.dropoffCity]
              .filter((part) => part !== null && part !== "")
              .join(", ");
            // 距离文案（#1828 / #2497）：送货单的距离按取货点算，写明
            // 「到取货点」；缺中心点（distanceKm null）整段不渲染。拿到
            // 定位时拼上「按当前位置」标注（同一文本节点，整段不断行）。
            let distanceText: string | null = null;
            if (row.distanceKm !== null) {
              if (row.isDelivery) {
                distanceText = `${formatDistanceKm(lang, row.distanceKm)} ${t(
                  lang,
                  "worker.jobs.distanceToPickup",
                )}`;
              } else {
                distanceText = formatDistanceKm(lang, row.distanceKm);
              }
            }
            const basisText =
              located.basis === "current"
                ? t(lang, "worker.jobs.distanceBasis.current")
                : null;
            return (
              <li key={row.id}>
                {/* 整张卡是一个链接：卡片上不放抢单按钮，进详情后再抢。 */}
                <Link to={`/worker/jobs/${row.id}`} className="block">
                  <Card className="transition-colors hover:border-primary">
                    <CardHeader>
                      {/* 标题带译文时显示译文（#808），原文进详情页（#807）看。 */}
                      <CardTitle className="line-clamp-2">
                        {row.translatedTitle ?? row.title}
                      </CardTitle>
                      <span
                        data-testid="job-price"
                        className="text-base font-semibold tabular-nums"
                      >
                        <Money cents={row.priceCents} lang={lang} />
                      </span>
                    </CardHeader>
                    <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
                      {/* 第二行地点（#235 / #1828 / #2429，ADR 0019）：非
                          送货单显示地点；送货单标明「取货：… → 送达：…」，
                          区域串 split/join 填进文案（t 不支持插值，写法同
                          上面的距离说明）。送货行拿不到区域（两段全空）
                          时回落显示地点。 */}
                      {row.isDelivery && dropoffArea !== "" ? (
                        <>
                          <span>
                            {t(lang, "worker.jobs.pickupArea")
                              .split("{area}")
                              .join(location)}
                          </span>
                          {" → "}
                          <span>
                            {t(lang, "worker.jobs.dropoffArea")
                              .split("{area}")
                              .join(dropoffArea)}
                          </span>
                        </>
                      ) : (
                        location && <span>{location}</span>
                      )}
                      {/* 大约距离（#1828 / #2497，design-system/labors/pages/
                          worker.md 第二行：地点、距离、开始时间）：没有定位
                          时是 suburb 中心点估算（loader 已取整），拿到定位
                          后是按当前位置现算的值并带「按当前位置」标注；查
                          不到中心点（distanceKm null）整段不渲染。「取货到
                          送达」是另一个估算值。nowrap 防止数字与单位断行。 */}
                      {distanceText !== null && (
                        <span
                          data-testid="job-distance"
                          className="whitespace-nowrap tabular-nums"
                        >
                          {basisText === null
                            ? distanceText
                            : `${distanceText} · ${basisText}`}
                        </span>
                      )}
                      {row.isDelivery && row.pickupToDropoffKm !== null && (
                        <span className="whitespace-nowrap tabular-nums">
                          {formatPickupToDropoffKm(lang, row.pickupToDropoffKm)}
                        </span>
                      )}
                      <span className="tabular-nums">{row.timeWindowText}</span>
                    </p>
                    {/* Priority Window（#744）：Tier 不够的 Worker 可见但还
                        不能抢，卡片带「X 分钟后开放」。分钟数渲染时现算
                        （loader 只下发 opensAt，#744 的 decided 评论），
                        suppressHydrationWarning 兜跨分钟边界的 ±1 差异。 */}
                    {row.opensAt !== null && (
                      <p
                        suppressHydrationWarning
                        className="mt-1 text-sm text-muted-foreground"
                      >
                        {t(lang, "workerOpenPhase.opensInMinutes")
                          .split("{minutes}")
                          .join(
                            String(
                              minutesUntilOpen(new Date(row.opensAt), new Date()),
                            ),
                          )}
                      </p>
                    )}
                    {/* Organization 名称（#748，ADR 0007）：Organization 名义
                        发布的单显示名称、不显示发布的 Member；个人单
                        organizationName 是 null，整行不渲染。名称是用户内容
                        原样显示，不加文案键（企业名不走译名表）。 */}
                    {row.organizationName !== null && (
                      <p className="mt-1 text-sm text-muted-foreground">
                        <span className="text-foreground">{row.organizationName}</span>
                      </p>
                    )}
                    {/* Requester 评分（#490，卡片第三行，写法同详情页
                        worker.jobs.$jobId）：平均分一位小数（formatRating 收
                        number，null 先挡掉）+ 条数；无评分整句「暂无评分」。
                        数字与单位分开渲染（t 不支持插值），括号用
                        common.punct 的语言内标点。 */}
                    <p className="mt-1 text-sm text-muted-foreground">
                      {t(lang, "worker.jobDetail.requesterRating")}
                      {row.requesterRating.average !== null ? (
                        <span className="ml-2 text-foreground tabular-nums">
                          {formatRating(row.requesterRating.average, lang)}
                          {t(lang, "common.punct.openParen")}
                          {row.requesterRating.count}{" "}
                          {t(lang, "worker.jobDetail.ratingCountUnit")}
                          {t(lang, "common.punct.closeParen")}
                        </span>
                      ) : (
                        <span className="ml-2 text-foreground">
                          {t(lang, "worker.jobDetail.noRating")}
                        </span>
                      )}
                    </p>
                  </Card>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** 切换条（排序、视图）的链接样式：当前项高亮。 */
function toggleClass(current: boolean): string {
  return `inline-flex min-h-11 items-center rounded-control border px-4 text-sm font-medium ${
    current
      ? "border-primary bg-info-soft text-primary"
      : "border-border text-muted-foreground hover:text-foreground"
  }`;
}
