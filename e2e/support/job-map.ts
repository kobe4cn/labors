// 抢单页地图 e2e 共用的地图 helper（#2448 从 worker-jobs-map.spec.ts 抽出，
// 该 spec 与 worker-jobs-map-scenario.spec.ts 共用；底图口径见 ADR 0020）。
// 瓦片请求一律用 context.route 拦下回 1×1 PNG（TILE_PATTERN / TILE_PNG），
// 不访问外网（沙箱内网隔离，漏拦的请求会挂到超时）；waitForMapIdle 等
// Leaflet 的缩放 / autoPan 动画停稳——动画进行中 Leaflet 会丢「+」的点击，
// 截图也会截到半截动画；takeShot 固定 390×844 视口截图，不走整页截图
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

/** 读 PNG 的 IHDR 宽高：截图必须是 390×844 视口截图，不能被拉成细长条。 */
export async function pngSize(
  file: string,
): Promise<{ width: number; height: number }> {
  const png = await readFile(file);
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/**
 * 390×844 视口截图：按票面命名存进 test-results 并挂成附件。
 * 不走 support/screenshot.ts 的整页截图：它按页面最大溢出量拉高视口，
 * Leaflet 的 pane / 瓦片层溢出量极大，视口会被拉到几万像素、地图跟着拉
 * 长，截出来是一条细长图。这里固定 390×844，先把 focus（地图、聚合点、
 * 弹出框）滚进视口、确认 alsoVisible 也在视口里再截，并断言截图尺寸。
 */
export async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  focus: Locator,
  alsoVisible: Locator[] = [],
): Promise<void> {
  const file = testInfo.outputPath(name);
  await focus.scrollIntoViewIfNeeded();
  for (const locator of [focus, ...alsoVisible]) {
    await expect(locator).toBeInViewport();
  }
  await page.screenshot({ path: file });
  expect(await pngSize(file), name).toEqual(MOBILE_390);
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}
