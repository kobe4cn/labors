// 可抢工单卡片（#2575）：从 worker.jobs.tsx 的列表原样抽出，列表和地图
// 弹出框（job-map-view，#2575）共用同一个组件、同一份 located.rows——
// 列表和地图展示同一批开放单、同一套距离口径（#2447 验收 1）。
// 卡片行为不变：整张卡链接到详情页（抢单只在详情页底部操作栏），
// 第二行区 / 城市、大约距离与时间窗口，送货单标明取货 → 送达（#2429，
// ADR 0019），Organization 单带名称行（#748，ADR 0007），第三行
// Requester 评分（#490）。
import { Link } from "react-router";

import type { RoundedDistanceKm } from "../core/distance-rounding";
import { t, type Lang } from "../i18n";
import { formatDistanceKm, formatPickupToDropoffKm } from "../i18n/distance-format";
import { formatRating } from "../i18n/rating-format";
import { minutesUntilOpen } from "../core/open-phase-access";
import type { DistanceBasis } from "./current-location-distance";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { Money } from "../ui/money";

/** loader 下发给组件的行（timeWindow 已在服务端格式化成展示串）。 */
export type OpenJobRow = {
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
   * 预置 Category id（#2724）：地图标注按 Category 归类的大类着色加
   * 图标（app/worker/category-group.ts，GLOSSARY 的 Category Group），
   * 列表卡片不用它。没有 Category 快照的 legacy 单（#387：对 Worker
   * 不可见，只是兜底）是 null。
   */
  categoryId: string | null;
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

/**
 * 一张可抢工单卡：row 用 loader 下发的行（或 useJobListLive 刷新后的
 * located.rows），basis 说明距离口径（current 时距离带「按当前位置」
 * 标注），列表与地图弹出框传同一份。
 */
export function OpenJobCard({
  row,
  lang,
  basis,
}: {
  row: OpenJobRow;
  lang: Lang;
  basis: DistanceBasis;
}) {
  const location = [row.addressSuburb, row.addressCity]
    .filter((part) => part !== null && part !== "")
    .join(", ");
  // 送达区域（#2429）：与地点同一拼法（「suburb, city」，空段过滤），
  // 非送货单（两项都 null）拼出空串，回落显示地点。
  const dropoffArea = [row.dropoffSuburb, row.dropoffCity]
    .filter((part) => part !== null && part !== "")
    .join(", ");
  // 距离文案（#1828 / #2497）：送货单的距离按取货点算，写明「到取货点」；
  // 缺中心点（distanceKm null）整段不渲染。拿到定位时拼上「按当前位置」
  // 标注（同一文本节点，整段不断行）。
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
    basis === "current" ? t(lang, "worker.jobs.distanceBasis.current") : null;
  return (
    // 整张卡是一个链接：卡片上不放抢单按钮，进详情后再抢。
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
          {/* 第二行地点（#235 / #1828 / #2429，ADR 0019）：非送货单显示
              地点；送货单标明「取货：… → 送达：…」，区域串 split/join 填
              进文案（t 不支持插值，写法同列表页的距离说明）。送货行拿不
              到区域（两段全空）时回落显示地点。 */}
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
          {/* 大约距离（#1828 / #2497，design-system/labors/pages/worker.md
              第二行：地点、距离、开始时间）：没有定位时是 suburb 中心点
              估算（loader 已取整），拿到定位后是按当前位置现算的值并带
              「按当前位置」标注；查不到中心点（distanceKm null）整段不
              渲染。「取货到送达」是另一个估算值。nowrap 防止数字与单位
              断行。 */}
          {distanceText !== null && (
            <span data-testid="job-distance" className="whitespace-nowrap tabular-nums">
              {basisText === null ? distanceText : `${distanceText} · ${basisText}`}
            </span>
          )}
          {row.isDelivery && row.pickupToDropoffKm !== null && (
            <span className="whitespace-nowrap tabular-nums">
              {formatPickupToDropoffKm(lang, row.pickupToDropoffKm)}
            </span>
          )}
          <span className="tabular-nums">{row.timeWindowText}</span>
        </p>
        {/* Priority Window（#744）：Tier 不够的 Worker 可见但还不能抢，
            卡片带「X 分钟后开放」。分钟数渲染时现算（loader 只下发
            opensAt，#744 的 decided 评论），suppressHydrationWarning 兜
            跨分钟边界的 ±1 差异。 */}
        {row.opensAt !== null && (
          <p
            suppressHydrationWarning
            className="mt-1 text-sm text-muted-foreground"
          >
            {t(lang, "workerOpenPhase.opensInMinutes")
              .split("{minutes}")
              .join(
                String(minutesUntilOpen(new Date(row.opensAt), new Date())),
              )}
          </p>
        )}
        {/* Organization 名称（#748，ADR 0007）：Organization 名义发布的单
            显示名称、不显示发布的 Member；个人单 organizationName 是
            null，整行不渲染。名称是用户内容原样显示，不加文案键（企业名
            不走译名表）。 */}
        {row.organizationName !== null && (
          <p className="mt-1 text-sm text-muted-foreground">
            <span className="text-foreground">{row.organizationName}</span>
          </p>
        )}
        {/* Requester 评分（#490，卡片第三行，写法同详情页
            worker.jobs.$jobId）：平均分一位小数（formatRating 收 number，
            null 先挡掉）+ 条数；无评分整句「暂无评分」。数字与单位分开
            渲染（t 不支持插值），括号用 common.punct 的语言内标点。 */}
        <p className="mt-1 text-sm text-muted-foreground">
          {t(lang, "worker.jobDetail.requesterRating")}
          {row.requesterRating.average !== null ? (
            <span className="ml-2 text-foreground tabular-nums">
              {formatRating(row.requesterRating.average, lang)}
              {t(lang, "common.punct.openParen")}
              {row.requesterRating.count}{" "}
              {t(
                lang,
                row.requesterRating.count === 1
                  ? "worker.jobDetail.ratingCountUnitOne"
                  : "worker.jobDetail.ratingCountUnit",
              )}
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
  );
}
