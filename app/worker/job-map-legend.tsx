// 地图视图的大类图例与弹出卡片大类小图标（#2725，父票 #2633）：颜色与
// 图标统一取自 category-group.ts 的 groupStyle，与标注同一套；unknown
// （null 或归类表外的 Category）回落中性灰默认样式，页面不报错。单独
// 成文件是因为 job-map-view.tsx 顶层引 leaflet（模块顶层访问 window，
// node 里渲染不了），拆出来组件测试才能 renderToStaticMarkup；整份
// 文件只能被地图 lazy chunk（job-map-view.tsx）静态引用——内联 SVG
// 不能进列表首屏 bundle（守卫见 app/worker/job-map-bundle.test.ts）。
// dangerouslySetInnerHTML 只装 category-group.ts 的常量 SVG，不拼用户数据。
import { t, type Lang } from "../i18n";
import {
  CATEGORY_GROUPS,
  categoryGroupOf,
  groupStyle,
  type GroupKey,
} from "./category-group";

/** 色圆 + 白色图标的小徽标（标注图钉的缩小版）：unknown 灰底中性圆点。 */
function GroupGlyph({
  groupKey,
  dotClassName,
  iconClassName,
  dataCategoryGroup,
}: {
  groupKey: GroupKey | "unknown";
  dotClassName: string;
  iconClassName: string;
  /** 定位钩子（e2e / 单测），与标注 rootHtml 的 data-category-group 同一套取值。 */
  dataCategoryGroup?: GroupKey | "unknown";
}) {
  const { color, icon } = groupStyle(groupKey);
  return (
    <span
      aria-hidden
      data-category-group={dataCategoryGroup}
      className={`flex flex-none items-center justify-center rounded-full text-on-primary ${dotClassName}`}
      style={{ background: color }}
    >
      <span
        className={`${iconClassName} [&_svg]:h-full [&_svg]:w-full`}
        dangerouslySetInnerHTML={{ __html: icon }}
      />
    </span>
  );
}

/**
 * 地图框内顶部的大类图例：5 项（色圆图标 + 名称），按归类表顺序；
 * flex-wrap 换行、不做横向滚动，只占框内自己的高度（画布 flex-1 压缩）。
 */
export function CategoryGroupLegend({ lang }: { lang: Lang }) {
  return (
    <ul
      data-testid="job-map-legend"
      role="list"
      aria-label={t(lang, "worker.jobs.map.legendLabel")}
      className="flex flex-none flex-wrap gap-x-3 gap-y-1 px-2 py-1.5 text-xs text-muted-foreground"
    >
      {CATEGORY_GROUPS.map((group) => (
        <li
          key={group.key}
          role="listitem"
          data-category-group={group.key}
          className="flex items-center gap-1.5"
        >
          <GroupGlyph
            groupKey={group.key}
            dotClassName="h-4 w-4"
            iconClassName="h-2.5 w-2.5"
          />
          <span>{t(lang, group.nameKey)}</span>
        </li>
      ))}
    </ul>
  );
}

/** 弹出卡片里每张工单前的大类小图标：色圆 + 白色图标，与标注同套。 */
export function CategoryGroupIcon({ categoryId }: { categoryId: string | null }) {
  const groupKey = categoryGroupOf(categoryId);
  return (
    <GroupGlyph
      groupKey={groupKey}
      dotClassName="h-5 w-5"
      iconClassName="h-3 w-3"
      dataCategoryGroup={groupKey}
    />
  );
}
