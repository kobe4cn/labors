// 抢单页「使用当前位置」e2e 共用的定位替身与坐标不外泄断言（#2578 从
// worker-jobs-current-location.spec.ts 抽出，#2498 / #2577 / #2578 共用；
// ADR 0020「设备定位不上传服务器」）。stub 的调用计数记在 sessionStorage
// （键 e2e.geoCalls，跨文档持久——往返详情页后仍能断言总次数），不与
// 应用的键冲突。
import {
  expect,
  type BrowserContext,
  type Page,
} from "@playwright/test";

import type { LatLng } from "../../app/core/geo";

/** 伪造定位的坐标形状（写法同 location-mismatch-scenario / main-flow）。 */
export type E2eFix = { latitude: number; longitude: number; accuracy: number };
/** e2e.nextFix 的序列化形状：坐标可写成 "NaN" / "Infinity"（#2577）。 */
export type RawFix = {
  latitude: number | string;
  longitude: number | string;
  accuracy: number | string;
};

/**
 * 伪造定位（写法照 location-mismatch-scenario 的 addInitScript stub）：
 * 按调用次序发 coordsByCall 里的坐标，没配到的那次按 code 1 拒绝。调用
 * 次数记进 sessionStorage（跨文档持久）；点击前往 sessionStorage 放
 * e2e.nextFix 可让下一次调用成功返回这组坐标（模拟「换一个给定位的
 * stub」再点一次）。
 */
export async function stubGeolocation(
  page: Page,
  coordsByCall: Record<number, E2eFix | undefined>,
): Promise<void> {
  await page.addInitScript(
    ({ coordsByCall }: { coordsByCall: Record<number, E2eFix | undefined> }) => {
      Object.defineProperty(Navigator.prototype, "geolocation", {
        configurable: true,
        get: () => ({
          getCurrentPosition(
            success: PositionCallback,
            error?: PositionErrorCallback | null,
          ) {
            const calls =
              Number(sessionStorage.getItem("e2e.geoCalls") ?? "0") + 1;
            sessionStorage.setItem("e2e.geoCalls", String(calls));
            const raw = sessionStorage.getItem("e2e.nextFix");
            sessionStorage.removeItem("e2e.nextFix");
            // e2e.nextFix 由测试自己写入，形状固定（RawFix）；坐标可以是
            // "NaN" / "Infinity" 字符串（JSON 表达不了非有限数），在这里
            // 经 Number() 还原成真正的非有限数字（#2577）。
            const parsed =
              raw === null ? undefined : (JSON.parse(raw) as RawFix);
            const fix: E2eFix | undefined =
              parsed === undefined
                ? coordsByCall[calls]
                : {
                    latitude: Number(parsed.latitude),
                    longitude: Number(parsed.longitude),
                    accuracy: Number(parsed.accuracy),
                  };
            setTimeout(() => {
              if (fix === undefined) {
                error?.({
                  code: 1,
                  message: "denied",
                } as GeolocationPositionError);
              } else {
                success({
                  coords: fix,
                  timestamp: Date.now(),
                } as GeolocationPosition);
              }
            }, 0);
          },
        }),
      });
    },
    { coordsByCall },
  );
}

/** stub 的调用总次数（sessionStorage 持久，跨排序切换与详情往返）。 */
export const geoCalls = (page: Page) =>
  page.evaluate(() => Number(sessionStorage.getItem("e2e.geoCalls") ?? "0"));

/** 「下一次调用给定位」的一次性坐标（stub 读取后即清掉）。 */
export const armNextFix = (page: Page, fix: RawFix): Promise<void> =>
  page.evaluate((next) => {
    sessionStorage.setItem("e2e.nextFix", JSON.stringify(next));
  }, fix);

export interface CollectedRequest {
  url: string;
  postData: string | null;
  headers: Record<string, string>;
}

/** 收集整个 context 的所有请求（不外泄断言的原始材料）。 */
export function collectRequests(
  context: BrowserContext,
  into: CollectedRequest[],
): void {
  context.on("request", (request) => {
    let postData: string | null = null;
    try {
      postData = request.postData();
    } catch {
      postData = "(unreadable body)";
    }
    into.push({
      url: request.url(),
      postData,
      headers: request.headers(),
    });
  });
}

/** 断言用的坐标字符串：lat / lng 的原始字符串与 toFixed(2..6)。 */
function coordNeedles(fix: LatLng): string[] {
  const needles = new Set<string>();
  for (const value of [fix.lat, fix.lng]) {
    needles.add(String(value));
    for (let digits = 2; digits <= 6; digits++) {
      needles.add(value.toFixed(digits));
    }
  }
  return [...needles];
}

/**
 * 坐标不外泄（#2498 验收 2）：所有收集到的请求（URL、POST 数据、每个
 * 头）与 page.url()、页面上的 a[href] / form[action] / input 值都不含
 * 坐标。断言前先确认非空过：请求数 > 0；requireJobsData 时还要求至少
 * 一条列表 .data 请求（客户端导航真的发生过）。
 */
export async function assertNoCoordinateLeak(
  page: Page,
  requests: CollectedRequest[],
  requireJobsData: boolean,
  device: LatLng,
): Promise<void> {
  expect(requests.length).toBeGreaterThan(0);
  const jobsDataCount = requests.filter((request) =>
    request.url.includes("/worker/jobs.data"),
  ).length;
  if (requireJobsData) {
    expect(jobsDataCount).toBeGreaterThanOrEqual(1);
  }
  const needles = coordNeedles(device);
  // 先收集命中项再一次断言（#2576）：地图视图一场有数百个瓦片请求，
  // 逐个 expect 会产生数万个 trace 步骤、拖爆用例超时；命中项里带上
  // 位置与坐标串，失败时一眼看出是哪条请求泄露。
  const requestLeaks: string[] = [];
  for (const request of requests) {
    const fields: Array<[string, string]> = [["url", request.url]];
    if (request.postData !== null) {
      fields.push(["postData", request.postData]);
    }
    for (const [name, value] of Object.entries(request.headers)) {
      fields.push([`header ${name}`, value]);
    }
    for (const [where, value] of fields) {
      for (const needle of needles) {
        if (value.includes(needle)) {
          requestLeaks.push(`${request.url} ${where} 含 ${needle}`);
        }
      }
    }
  }
  expect(requestLeaks).toEqual([]);
  for (const needle of needles) {
    expect(page.url()).not.toContain(needle);
  }
  const leaked = await page.evaluate(
    ({ needles }: { needles: string[] }) =>
      [
        ...document.querySelectorAll("a[href], form[action], input"),
      ]
        .map((el) =>
          [
            el.getAttribute("href"),
            el.getAttribute("action"),
            (el as HTMLInputElement).value,
          ]
            .filter((v): v is string => typeof v === "string")
            .join("\n"),
        )
        .filter((text) => needles.some((needle) => text.includes(needle))),
    { needles },
  );
  expect(leaked).toEqual([]);
}
