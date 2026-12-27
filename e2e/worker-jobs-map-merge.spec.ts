// 抢单页地图合并聚合点：iPhone 15 / Pixel 8 场景 e2e 与截图（#2738，
// 父票 #2709 拆 2/2；合并逻辑本身是 #2737 拆 1/2，本文件不改页面代码）。
//
// 场景（照 #2709）：自建 worker-2738（常驻 Ōtāhuhu、全 Category /
// Equipment、半径 50）登录后从底部导航进可抢列表、切「地图」
// （/worker/jobs?view=map），在 iPhone 15（393×852，DPR 3）与 Pixel 8
//（412×915，DPR 2.625）两种视口下选 10 / 20 / 50 km：
//
// 1. 自命中：画布内每个可见聚合点（中心落在缩放控件、署名区矩形之外）
//    中心的 document.elementFromPoint 命中的都是它自己的图标根元素
//   （icon.contains(el)）。合并逻辑把互相盖住的 44px 图标并掉之后中心
//    才点得到：去掉合并（MERGE_MIN_PX 归零）iPhone 15 在 10 km 下
//    Grey Lynn 与 Mount Eden 中心只差约 23px、图标互相盖住，本条变红。
// 2. 合并点（iPhone 15 10 km）：Ellerslie 与 Mount Wellington、Grey Lynn
//    与 Mount Eden 各并成一个合并点；合计单数等于各成员在列表里的单数
//    之和；aria-label 是完整模板——en「{N} jobs in …; …」、zh-CN
//    「…、…共有 {N} 张单」（成员不带单 suburb 标注的「: 大类」）。
// 3. 点开合并点：先放大（data-zoom 变大），成员各自成点、不弹合并列表
//   （还没到 MAX_ZOOM，写法同 main-flow 的 #2737 用例）。
// 4. 截图：两机型 × en / zh-CN 选 10 km 后的地图视口图（物理像素 =
//    视口 × DPR：iPhone 15 1179×2556、Pixel 8 1082×2402），落
//    test-results/baselines/，交付时复制进 docs/baselines/。
//
// 瓦片请求拦下回 1×1 PNG（不访问外网，写法同
// worker-jobs-category-groups-scenario；地图分支由 run.ts 的假 key 打
// 开）。账号本文件专用（worker-2738 / requester-2738，手机号新号段）：
// users.lang 全账号共享，不共用 worker-1。发码 60 秒限频：beforeAll 只
// 登录一次，各用例新开 context 复用 storageState。Mount Wellington /
// Grey Lynn / Ellerslie 可能带有别的 spec 留下的开放单，合并点合计只
// 断言「label 里的数 = 各成员在列表里的计数之和」（成员断言
// arrayContaining 语义），不写死全局总数；Pixel 8 在 10 km（z11）下两
// 对 suburb 相距 45–48px、贴着 44px 合并阈值，不断言它合并与否，只
// 断言自命中。切半径触发半径圈的 fitBounds 动画，每次选完半径都等
// waitForMapIdle 再判断命中或点击。
import { copyFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import {
  expect,
  type BrowserContext,
  type Locator,
  type Page,
  type TestInfo,
  test,
} from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { RADIUS_OPTIONS } from "../app/worker/job-map";
import { t, type Lang } from "../app/i18n";
import { repo } from "./support/db";
import { cancelE2eJob, publishE2eJobStartingSoon } from "./support/flow";
import {
  takeShot,
  TILE_PATTERN,
  TILE_PNG,
  waitForMapIdle,
} from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { clickNav } from "./support/navigation";

const WORKER = {
  id: "worker-2738",
  phone: "+64212738001",
  role: "worker" as const,
};
const REQUESTER = {
  id: "requester-2738",
  phone: "+64212738002",
  role: "requester" as const,
};

// 票面指定的两种真机（同 worker-jobs-category-groups-scenario 的
// DEVICES）。
const DEVICES = [
  {
    key: "iphone15",
    label: "iPhone 15",
    viewport: { width: 393, height: 852 },
    dpr: 3,
  },
  {
    key: "pixel8",
    label: "Pixel 8",
    viewport: { width: 412, height: 915 },
    dpr: 2.625,
  },
] as const;
const LANGS: readonly Lang[] = ["en", "zh-CN"];

// 照 #2709 复现发单的四个 suburb：Ellerslie 1 张、Mount Wellington 2 张、
// Grey Lynn 1 张、Mount Eden 2 张（Category 都用 general-repair；Mount
// Wellington 是 publishE2eJob 的默认地址，显式写全四个）。
const CITY = "Auckland";
const JOBS: readonly { title: string; suburb: string }[] = [
  { title: "E2E 2738 Ellerslie job", suburb: "Ellerslie" },
  { title: "E2E 2738 Mount Wellington job A", suburb: "Mount Wellington" },
  { title: "E2E 2738 Mount Wellington job B", suburb: "Mount Wellington" },
  { title: "E2E 2738 Grey Lynn job", suburb: "Grey Lynn" },
  { title: "E2E 2738 Mount Eden job A", suburb: "Mount Eden" },
  { title: "E2E 2738 Mount Eden job B", suburb: "Mount Eden" },
];

// 标注 aria-label 里的区域文案（areaText：suburb, city，与页面同一份）。
const areaText = (suburb: string): string => `${suburb}, ${CITY}`;
const ELLERSLIE_MW = [areaText("Ellerslie"), areaText("Mount Wellington")];
const GREY_LYNN_EDEN = [areaText("Grey Lynn"), areaText("Mount Eden")];

/** 半径按钮文案（en「10 km」/ zh「10 公里」，与页面同一字典）。 */
const radiusLabel = (lang: Lang, km: number): string =>
  t(lang, "worker.jobs.map.radiusOption").split("{km}").join(String(km));

/** aria-label 拼进正则前转义元字符（区域名是造数，防守性转义）。 */
const escapeRe = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * 合并点 aria-label 的完整模板（mergedClusterHeading：en
 * 「{count} jobs in {areas}」、zh「{areas}共有 {count} 张单」，成员不带
 * 单 suburb 标注的「: 大类」）。lookahead 只要求列出的成员都在、不排斥
 * 别的 spec 留下的邻近开放单并进来的额外成员。
 */
function mergedLabelPattern(lang: Lang, members: readonly string[]): RegExp {
  const lookaheads = members
    .map((area) => `(?=[^：:]*${escapeRe(area)})`)
    .join("");
  return lang === "zh-CN"
    ? new RegExp(`^${lookaheads}[^：]*共有 \\d+ 张单$`)
    : new RegExp(`^\\d+ jobs in ${lookaheads}[^:]*$`);
}

/** 单 suburb 标注的 aria-label 前缀（带「: 大类」/「：大类」）。 */
function singleLabelPattern(lang: Lang, area: string): RegExp {
  return lang === "zh-CN"
    ? new RegExp(`^${escapeRe(area)} 有 \\d+ 张单：`)
    : new RegExp(`^\\d+ jobs? in ${escapeRe(area)}:`);
}

/** 从合并点 aria-label 解析合计数与成员区域列表（en / zh 两种语序）。 */
function parseMergedLabel(
  lang: Lang,
  label: string,
): { total: number; members: string[] } {
  const zh = lang === "zh-CN";
  const match = zh
    ? /^(.+)共有 (\d+) 张单$/.exec(label)
    : /^(\d+) jobs in (.+)$/.exec(label);
  if (match === null) {
    throw new Error(`合并点 aria-label 不是完整模板：${label}`);
  }
  const [totalText, areasText] = zh
    ? [match[2]!, match[1]!]
    : [match[1]!, match[2]!];
  return {
    total: Number(totalText),
    members: areasText.split(zh ? "、" : "; "),
  };
}

/**
 * 画布内可见聚合点的自命中检查（elementFromPoint 量法同
 * worker-jobs-toolbar 的工具行遮挡用例）。excluded：中心出画布、或落在
 * 缩放控件 / 署名区矩形里的边缘点，不参检（票面排除项）。
 */
async function clusterSelfHits(page: Page): Promise<
  Array<{ label: string; excluded: boolean; hit: boolean; hitBy: string }>
> {
  return page.evaluate(() => {
    const describe = (el: Element): string => {
      const label = el.getAttribute("aria-label");
      if (label !== null) {
        return `aria-label=${label}`;
      }
      const cls =
        typeof el.className === "string" && el.className.trim() !== ""
          ? `.${el.className.trim().split(/\s+/).join(".")}`
          : "";
      return el.tagName.toLowerCase() + cls;
    };
    const covers = (el: Element | null, x: number, y: number): boolean => {
      if (el === null) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return (
        x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
      );
    };
    const canvas = document.querySelector(".leaflet-container");
    const zoomControl = document.querySelector(".leaflet-control-zoom");
    const attribution = document.querySelector(
      '[data-testid="job-map-attribution"]',
    );
    return [
      ...document.querySelectorAll<HTMLElement>(
        ".leaflet-marker-icon.job-map-cluster-icon",
      ),
    ].map((icon) => {
      const box = icon.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      const hitEl = document.elementFromPoint(x, y);
      return {
        label:
          icon.querySelector("[aria-label]")?.getAttribute("aria-label") ?? "",
        excluded:
          !covers(canvas, x, y) ||
          covers(zoomControl, x, y) ||
          covers(attribution, x, y),
        hit: hitEl !== null && icon.contains(hitEl),
        hitBy: hitEl === null ? "null" : describe(hitEl),
      };
    });
  });
}

/** 自命中断言：画布内至少有一个可点的聚合点，且全部命中自己。 */
async function assertSelfHits(page: Page): Promise<void> {
  const clusters = await clusterSelfHits(page);
  const checked = clusters.filter((cluster) => !cluster.excluded);
  expect(
    checked.length,
    `画布内应至少有一个可点的聚合点（可见 ${clusters.length} 个）`,
  ).toBeGreaterThan(0);
  for (const cluster of checked) {
    expect(
      cluster.hit,
      `聚合点「${cluster.label}」中心被「${cluster.hitBy}」盖住、点不到`,
    ).toBe(true);
  }
}

/** 选半径（按钮点下去、aria-pressed 变 true；调用方接着等地图停稳）。 */
async function selectRadius(
  frame: Locator,
  lang: Lang,
  km: number,
): Promise<void> {
  const button = frame.getByRole("button", {
    name: radiusLabel(lang, km),
    exact: true,
  });
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
}

/**
 * 视口截图落 test-results/baselines/（交付时复制进 docs/baselines/）：
 * takeShot 按 testInfo 输出目录写文件并挂附件，这里再把文件复制到
 * baselines 目录（写法同 worker-jobs-category-groups-scenario 的 shot）。
 */
async function baselineShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  focus: Locator,
  viewport: { width: number; height: number },
  dpr: number,
): Promise<void> {
  const file = await takeShot(testInfo, name, page, focus, [], {
    viewport,
    dpr,
  });
  await copyFile(file, join("test-results", "baselines", name));
}

let storageState: Awaited<
  ReturnType<BrowserContext["storageState"]>
>;
// 逐张 push：beforeAll 中途失败时已发出的单也能在 afterAll 取消掉。
const publishedJobs: string[] = [];

test.beforeAll(async ({ browser }) => {
  // 建号查重再插：超时重跑 beforeAll 会撞 users 主键（写法同 #2498）。
  if ((await repo.getUser(WORKER.id)) === undefined) {
    await repo.createUser(WORKER);
  }
  if ((await repo.getUser(REQUESTER.id)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  // 常驻 Ōtāhuhu、全 Category / Equipment、半径 50（写法同
  // worker-jobs-map-entry）：发出去的单都在列表与地图上（半径只画圈
  // 不筛单，#2575）。
  await repo.saveWorkerProfile({
    userId: WORKER.id,
    homeSuburb: "Ōtāhuhu",
    homeCity: "Auckland",
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((category) => category.id),
    equipment: [...EQUIPMENT_IDS],
  });
  for (const job of JOBS) {
    // 抢单页分页后（#3089，一页 30 张，默认按开始时间，距离相同也按开始
    // 时间）：本文件要停在第 1 页（列表与地图都只有当前页），发开始时间
    // 约 1 小时后的单排到第 1 页。
    const published = await publishE2eJobStartingSoon(
      REQUESTER.id,
      job.title,
      "general-repair",
      { suburb: job.suburb, city: CITY },
    );
    publishedJobs.push(published.id);
  }
  const loginContext = await browser.newContext();
  try {
    const loginPage = await loginContext.newPage();
    await login(loginPage, WORKER.phone, "/");
    storageState = await loginContext.storageState();
  } finally {
    await loginContext.close();
  }
  // 截图落 test-results/baselines/（Playwright 会清各用例自己的输出目录，
  // 这个目录在 outputDir 根下、跑完还在，交付时复制进 docs/baselines/）。
  mkdirSync(join("test-results", "baselines"), { recursive: true });
});

test.afterAll(async () => {
  // beforeAll 中途失败时可能只发了一部分：能取消多少取消多少（写法同
  // worker-jobs-map-entry）。
  for (const jobId of publishedJobs) {
    try {
      const job = await repo.getJob(jobId);
      if (job?.status === "open") {
        await cancelE2eJob(REQUESTER.id, jobId);
      }
    } catch (error) {
      console.error(`还原 Job 失败：${String(error)}`);
    }
  }
});

/** 拦底图瓦片回 1×1 PNG（不访问外网）。 */
async function stubTiles(context: BrowserContext): Promise<void> {
  await context.route(TILE_PATTERN, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "image/png",
      body: TILE_PNG,
    });
  });
}

for (const device of DEVICES) {
  for (const lang of LANGS) {
    test(`worker-2738 从导航进可抢列表切地图选 10 / 20 / 50 km：聚合点中心全部自命中、合并点合计与完整 aria-label、点开放大分开，两机型中英截图（${device.label} ${device.viewport.width}×${device.viewport.height} DPR ${device.dpr}，${lang}）（#2709）`, async ({ browser }, testInfo) => {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState,
      });
      await stubTiles(context);
      const page = await context.newPage();
      const frame = page.getByTestId("job-map");
      const canvas = frame.getByTestId("job-map-canvas");
      const readZoom = async (): Promise<number> =>
        Number(await canvas.getAttribute("data-zoom"));
      try {
        await page.goto("/");
        // 语言全账号共享（users.lang）：无条件切到本用例的语言，不被上一
        // 条用例残留的语言影响（写法同 worker-jobs-category-groups）。
        await switchLang(page, lang, "/");
        // 入口：底部导航进可抢列表（照 #2709 的 Scenario，不手动输地址）。
        await clickNav(
          page,
          new RegExp(t(lang, "common.devUi.shells.workerNavLabel")),
          new RegExp(`^${t(lang, "common.nav.worker.jobs")}$`),
        );
        await expect(page).toHaveURL(/\/worker\/jobs$/);
        // 造的 6 张单都在列表里（切到地图后列表卸载，这是最后的机会）。
        for (const job of JOBS) {
          await expect(
            page.locator(
              `ul a[href^="/worker/jobs/"]`,
              { hasText: job.title },
            ),
          ).toHaveCount(1);
        }

        // 切地图视图：容器出现、没有「未上图」提示（suburb 都查得到）。
        const viewNav = page.getByRole("navigation", {
          name: t(lang, "worker.jobs.view.label"),
          exact: true,
        });
        await viewNav
          .getByRole("link", {
            name: t(lang, "worker.jobs.view.map"),
            exact: true,
          })
          .click();
        await expect(page).toHaveURL(/\/worker\/jobs\?view=map$/);
        await expect(page.getByTestId("job-map-unavailable")).toHaveCount(0);
        await expect(page.getByTestId("job-map-unplaced")).toHaveCount(0);
        await expect(frame.locator(".leaflet-container")).toBeVisible();
        // 等初始 fitBounds 与瓦片都停稳再选半径（动画中量到半截布局）。
        await waitForMapIdle(frame);

        // 依次选 10 / 20 / 50 km（票面半径档位）：每档都等 fitBounds 与
        // 瓦片停稳再判断命中或点击。10 km 档是合并逻辑的主场（iPhone 15
        // z10 下两对 suburb 互相盖住、靠合并才点得到）；换页后半径回到
        // 20 km，20 档重新选一遍即可。
        for (const km of RADIUS_OPTIONS) {
          await selectRadius(frame, lang, km);
          await waitForMapIdle(frame);
          await assertSelfHits(page);
          if (km !== 10) {
            continue;
          }

          if (device.key === "iphone15") {
            // 两个合并点：唯一、合计数、成员列表完整、成员不再单独成点。
            const facts: Array<{
              merged: Locator;
              total: number;
              members: string[];
            }> = [];
            for (const expected of [ELLERSLIE_MW, GREY_LYNN_EDEN]) {
              const merged = frame.getByRole("img", {
                name: mergedLabelPattern(lang, expected),
              });
              await expect(merged, expected.join(" / ")).toHaveCount(1);
              const label = (await merged.getAttribute("aria-label"))!;
              const { total, members } = parseMergedLabel(lang, label);
              expect(members, label).toEqual(expect.arrayContaining(expected));
              await expect(merged).toHaveText(String(total));
              for (const area of expected) {
                await expect(
                  frame.getByRole("img", {
                    name: singleLabelPattern(lang, area),
                  }),
                  `${area} 在 10 km 应并进合并点、不再单独成点`,
                ).toHaveCount(0);
              }
              facts.push({ merged, total, members });
            }

            // 截图（点开之前：合并状态下的 10 km 视野）。
            await baselineShot(
              testInfo,
              `2709-after-${device.key}-${lang}-map.png`,
              page,
              frame,
              device.viewport,
              device.dpr,
            );

            // 点开 Ellerslie + Mount Wellington 合并点：先放大（data-zoom
            // 变大），成员各自成点、不弹合并列表（还没到 MAX_ZOOM）。
            const zoomBefore = await readZoom();
            await facts[0]!.merged.click();
            await expect.poll(readZoom).toBeGreaterThan(zoomBefore);
            await waitForMapIdle(frame);
            const splitMembers = facts[0]!.members;
            await expect(facts[0]!.merged).toHaveCount(0);
            if (splitMembers.length === 2) {
              // 两成员：splitZoom 找到的最小级别上「>1 簇」就是两个单点。
              for (const area of splitMembers) {
                await expect(
                  frame.getByRole("img", {
                    name: singleLabelPattern(lang, area),
                  }),
                  `${area} 点开合并点后应各自成点`,
                ).toHaveCount(1);
              }
            } else {
              // 别的 spec 的开放单把邻近 suburb 并进来时（成员 > 2），
              // splitZoom 只保证拆成 >1 簇：断言成员出现在 ≥2 个标注里，
              // 不写死粒度。
              const memberMarkers = frame
                .locator(".leaflet-marker-icon")
                .filter({
                  has: page.getByRole("img", {
                    name: new RegExp(splitMembers.map(escapeRe).join("|")),
                  }),
                });
              await expect
                .poll(async () => memberMarkers.count())
                .toBeGreaterThanOrEqual(2);
            }
            await expect(frame.locator(".leaflet-popup")).toHaveCount(0);

            // 合计单数 = 各成员在列表里的单数之和（别的 spec 留在成员
            // suburb 的开放单也计进成员，一起对上；半径不筛单）。
            await page.goto("/worker/jobs");
            for (const fact of facts) {
              let sum = 0;
              for (const area of fact.members) {
                sum += await page
                  .locator("ul a[href^='/worker/jobs/']")
                  .filter({ hasText: area })
                  .count();
              }
              expect(sum, fact.members.join(" / ")).toBe(fact.total);
            }

            // 回地图（换页后半径回到 20 km），循环接着选 20 km。
            await page.goto("/worker/jobs?view=map");
            await expect(frame.locator(".leaflet-container")).toBeVisible();
            await waitForMapIdle(frame);
          } else {
            // Pixel 8：10 km 状态直接截图（合不合并不断言）。
            await baselineShot(
              testInfo,
              `2709-after-${device.key}-${lang}-map.png`,
              page,
              frame,
              device.viewport,
              device.dpr,
            );
          }
        }
      } finally {
        await context.close();
      }
    });
  }
}
