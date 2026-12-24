// 抢单页地图 e2e 共用的地图 helper（#2448 从 worker-jobs-map.spec.ts 抽出，
// 该 spec 与 worker-jobs-map-scenario.spec.ts 共用；底图口径见 ADR 0020）。
// 瓦片请求一律用 context.route 拦下回 1×1 PNG（TILE_PATTERN / TILE_PNG），
// 不访问外网（沙箱内网隔离，漏拦的请求会挂到超时）；waitForMapIdle 等
// Leaflet 的缩放 / autoPan 动画停稳——动画进行中 Leaflet 会丢「+」的点击，
// 截图也会截到半截动画；takeShot 出视口截图（默认 390×844、DPR 1，
// #2738 起可按机型传视口与 DPR），不走整页截图
// （Leaflet 的 pane / 瓦片层溢出量极大，整页截图会把地图拉成细长条）。
import { readFile } from "node:fs/promises";

import {
  expect,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

/** 票面验收的 390px 手机视口（context 与截图尺寸共用）。 */
export const MOBILE_390 = { width: 390, height: 844 };

/** LINZ 底图瓦片请求：e2e 里全部拦下，不访问外网。 */
export const TILE_PATTERN = "https://basemaps.linz.govt.nz/**";

/** 1×1 透明 PNG：拦下的瓦片请求一律回这张图。 */
export const TILE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

/** 两个元素的外框是否相交（聚合点互相盖住时数字就看不见了）。 */
export async function clustersOverlap(a: Locator, b: Locator): Promise<boolean> {
  const boxA = await a.boundingBox();
  const boxB = await b.boundingBox();
  if (boxA === null || boxB === null) {
    throw new Error("聚合点没有外框（不可见）");
  }
  return (
    boxA.x < boxB.x + boxB.width &&
    boxB.x < boxA.x + boxA.width &&
    boxA.y < boxB.y + boxB.height &&
    boxB.y < boxA.y + boxA.height
  );
}

/** 地图当前视野的快照：缩放动画、视野变换、瓦片集合与加载状态。 */
export async function mapSnapshot(
  frame: Locator,
): Promise<{ idle: boolean; key: string }> {
  return frame.evaluate((el) => {
    const tiles = [...el.querySelectorAll<HTMLImageElement>("img.leaflet-tile")];
    const animating = el.querySelectorAll(".leaflet-zoom-anim").length > 0;
    const loaded =
      tiles.length > 0 &&
      tiles.every((tile) => tile.classList.contains("leaflet-tile-loaded"));
    const key = JSON.stringify([
      el.querySelector<HTMLElement>(".leaflet-proxy")?.style.transform,
      el.querySelector<HTMLElement>(".leaflet-map-pane")?.style.transform,
      tiles.map((tile) => new URL(tile.src).pathname).sort(),
    ]);
    return { idle: !animating && loaded, key };
  });
}

/**
 * 等地图停稳：没有缩放动画、瓦片都加载完，并且相隔 300 ms 两次读到的
 * 视野一样（Leaflet 的缩放动画结束靠 250 ms 定时器 + 下一帧，瓦片在
 * moveend 之后才换级别）。动画进行中 Leaflet 会丢掉「+」的点击，截图也
 * 会截到半截动画，所以截图和点缩放之前都要等。changedFrom 给了时还要求
 * 视野和它不同（刚点过缩放，等新视野出来）。
 */
export async function waitForMapIdle(
  frame: Locator,
  changedFrom?: string,
): Promise<string> {
  let last = "";
  await expect
    .poll(
      async () => {
        const { idle, key } = await mapSnapshot(frame);
        const settled = idle && key === last && key !== changedFrom;
        last = key;
        return settled;
      },
      { intervals: [300] },
    )
    .toBe(true);
  return last;
}

/**
 * 点画布左下角「+」放大到 ready 条件成立（#2737）：聚合点按 44px 屏幕
 * 距离合并后，一些 suburb 不再单独成标注（或并进合并点），要放大到
 * 分开才断言得到原来的标注。每步：点「+」、等缩放动画结束（不依赖
 * 瓦片加载——main-flow 把瓦片请求 abort 掉了，waitForMapIdle 会挂死）、
 * 等容器 data-zoom 变化（#2632 decided：矢量底图没有瓦片 img 可读，
 * data-zoom 是 e2e 读缩放级别的统一口径）、再探 ready。maxSteps 内没
 * 达成就把最后一步的失败抛出来（expect.poll 超时报错，带 ready 文本）。
 */
export async function zoomUntil(
  frame: Locator,
  ready: () => Promise<boolean>,
  maxSteps = 5,
): Promise<void> {
  const canvas = frame.locator(".leaflet-container");
  const zoomIn = frame.locator(".leaflet-control-zoom-in");
  // 先等视野定下来：建图后第一次 moveend 之前 data-zoom 不出现、聚合点
  // 还没按缩放级别合并（每个 suburb 各自成标注），这时探 ready 会假成立，
  // 随后半径圈 fitBounds 一停又并回合并点（换页 / 刷新后整跑 main-flow
  // 遇到）。
  await expect(canvas).toHaveAttribute("data-zoom", /^\d+(\.\d+)?$/);
  await expect(frame.locator(".leaflet-zoom-anim")).toHaveCount(0);
  for (let step = 0; step < maxSteps; step += 1) {
    if (await ready()) {
      return;
    }
    // 先等进行中的缩放动画（如换页 / 切语言后半径圈的 fitBounds）结束：
    // Leaflet 在 _animatingZoom 期间会直接丢掉新的缩放请求，这时点「+」
    // 是空操作、data-zoom 不变（#2737 浏览器验收里整跑 main-flow 遇到）。
    await expect(frame.locator(".leaflet-zoom-anim")).toHaveCount(0);
    const before = await canvas.getAttribute("data-zoom");
    await zoomIn.click();
    // 缩放动画结束（leaflet-zoom-anim 摘掉）且级别真的变了才继续；
    // 不用 expect.not（Playwright 的非对称匹配器没有 toEqual），条件
    // 不成立时轮询回 null、断言非空。
    await expect
      .poll(
        async () => {
          const zoom = await canvas.getAttribute("data-zoom");
          const animating = await frame
            .locator(".leaflet-zoom-anim")
            .count();
          return animating === 0 && zoom !== null && zoom !== before
            ? zoom
            : null;
        },
        { intervals: [100, 300] },
      )
      .not.toBeNull();
  }
  expect(await ready(), `放大 ${maxSteps} 级后条件仍不成立`).toBe(true);
}

/** 读 PNG 的 IHDR 宽高：截图必须是 390×844 视口截图，不能被拉成细长条。 */
export async function pngSize(
  file: string,
): Promise<{ width: number; height: number }> {
  const png = await readFile(file);
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** takeShot 的可选口径：视口尺寸与 DPR（截图断言比对物理像素）。 */
export interface ShotOptions {
  viewport?: { width: number; height: number };
  dpr?: number;
}

/**
 * 视口截图：按票面命名存进 test-results 并挂成附件，返回写入的文件
 * 路径（调用方要复制到别处时用，如 #2738 的 test-results/baselines/）。
 * 不走 support/screenshot.ts 的整页截图：它按页面最大溢出量拉高视口，
 * Leaflet 的 pane / 瓦片层溢出量极大，视口会被拉到几万像素、地图跟着拉
 * 长，截出来是一条细长图。默认 390×844、DPR 1（与旧口径一致，现有调用
 * 不传 opts 行为不变）；#2738 起可传 opts 按机型出图，尺寸断言比对
 * 视口 × DPR 的物理像素（412 × 2.625 四舍五入到 1082，同真机像素密度）。
 * 先把 focus（地图、聚合点、弹出框）滚进视口、确认 alsoVisible 也在
 * 视口里再截，并断言截图尺寸。
 */
export async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  focus: Locator,
  alsoVisible: Locator[] = [],
  opts: ShotOptions = {},
): Promise<string> {
  const { viewport = MOBILE_390, dpr = 1 } = opts;
  const file = testInfo.outputPath(name);
  await focus.scrollIntoViewIfNeeded();
  for (const locator of [focus, ...alsoVisible]) {
    await expect(locator).toBeInViewport();
  }
  await page.screenshot({ path: file });
  expect(await pngSize(file), name).toEqual({
    width: Math.round(viewport.width * dpr),
    height: Math.round(viewport.height * dpr),
  });
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
  return file;
}
