// 聚合点屏幕距离合并的单测（#2737，父票 #2709）：Web Mercator 44px
// 阈值、形心迭代到稳定（不是对原始点做一遍单链）、成员与单数守恒、
// splitZoom 的最小分开级别与 null、合并点的 en / zh-CN 完整文案。坐标
// 取 nz-suburbs.data.ts 的真实值（与地图上的图钉同源）：z10 下
// Ellerslie–Mount Wellington 约 24px、Grey Lynn–Mount Eden 约 23px
//（合并），z11 约 48px / 45px（不合并）——都贴着 44px 阈值，用真实
// 坐标断言，坐标或阈值改坏就会变红。
import { describe, expect, it } from "vitest";

import type { LatLng } from "../core/distance";
import {
  groupBySuburb,
  mergedClusterHeading,
  type AreaRow,
  type SuburbGroup,
} from "./job-map";
import { mergeClusters, splitZoom } from "./job-map-merge";

const ELLERSLIE: LatLng = { lat: -36.8964, lng: 174.8137 };
const MOUNT_WELLINGTON: LatLng = { lat: -36.9128, lng: 174.8399 };
const GREY_LYNN: LatLng = { lat: -36.8616, lng: 174.7396 };
const MOUNT_EDEN: LatLng = { lat: -36.8836, lng: 174.7542 };

type TestRow = { id: string; pickupCenter?: LatLng };

function row(id: string, center: LatLng): TestRow {
  return { id, pickupCenter: center };
}

/** 直接造一个 suburb 组（不绕 groupBySuburb）。 */
function group(
  key: string,
  center: LatLng,
  count: number,
): SuburbGroup<TestRow> {
  return {
    key,
    center,
    rows: Array.from({ length: count }, (_, index) => row(`${key}#${index}`, center)),
  };
}

/** 把合并点当成组再并一遍：输出两两距离 ≥ minPx 时群数不变。 */
function asGroups(clusters: ReturnType<typeof mergeClusters<TestRow>>): Array<SuburbGroup<TestRow>> {
  return clusters.map((cluster) => ({
    key: cluster.key,
    center: cluster.center,
    rows: [{ id: "probe", pickupCenter: cluster.center }],
  }));
}

describe("mergeClusters", () => {
  it("zoom 10：Ellerslie 与 Mount Wellington（约 24px）并成一个合并点", () => {
    const [cluster] = mergeClusters(
      [group("ellerslie", ELLERSLIE, 1), group("mw", MOUNT_WELLINGTON, 2)],
      10,
    );

    expect(cluster).toBeDefined();
    expect(cluster!.members.map((member) => member.key)).toEqual([
      "ellerslie",
      "mw",
    ]);
    expect(cluster!.count).toBe(3);
    // key 是成员组 key 排序后拼接：弹出框靠它记住开在哪个成员合集上。
    expect(cluster!.key).toBe("ellerslie|mw");
    // 形心按单数加权：Mount Wellington 2 张，形心偏向它。
    expect(cluster!.center.lat).toBeCloseTo(
      (ELLERSLIE.lat + MOUNT_WELLINGTON.lat * 2) / 3,
      12,
    );
  });

  it("zoom 10：Grey Lynn 与 Mount Eden（约 23px）并成一个合并点", () => {
    const clusters = mergeClusters(
      [group("greylynn", GREY_LYNN, 1), group("mteden", MOUNT_EDEN, 1)],
      10,
    );

    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.members.map((member) => member.key)).toEqual([
      "greylynn",
      "mteden",
    ]);
  });

  it("zoom 10：四个 suburb 并成两个合并点，合并后两两距离都 ≥ 44px", () => {
    const clusters = mergeClusters(
      [
        group("ellerslie", ELLERSLIE, 1),
        group("mw", MOUNT_WELLINGTON, 2),
        group("greylynn", GREY_LYNN, 1),
        group("mteden", MOUNT_EDEN, 3),
      ],
      10,
    );

    // 恰好两组：Ellerslie+Mount Wellington、Grey Lynn+Mount Eden。
    expect(clusters).toHaveLength(2);
    expect(clusters.map((cluster) => cluster.key)).toEqual([
      "ellerslie|mw",
      "greylynn|mteden",
    ]);
    // 合并点的两两距离都过阈值：把它们当组再并一遍，不再合并（去掉了
    // 这条保证、形心不再迭代到稳定的话，这里会并成一群、长度变 1）。
    expect(mergeClusters(asGroups(clusters), 10)).toHaveLength(2);
  });

  it("zoom 11：四个 suburb 两两不合并（约 48px / 45px，都过了 44px）", () => {
    const clusters = mergeClusters(
      [
        group("ellerslie", ELLERSLIE, 1),
        group("mw", MOUNT_WELLINGTON, 2),
        group("greylynn", GREY_LYNN, 1),
        group("mteden", MOUNT_EDEN, 3),
      ],
      11,
    );

    expect(clusters.map((cluster) => cluster.key)).toEqual([
      "ellerslie",
      "greylynn",
      "mteden",
      "mw",
    ]);
    for (const cluster of clusters) {
      expect(cluster.members).toHaveLength(1);
      expect(cluster.center).toBe(cluster.members[0]!.center);
    }
  });

  it("三点链式（A-B、B-C 都 < 44px）：并完 A+B 的形心离 C 足够远时 C 不并入", () => {
    // zoom 10 下 1° 经度 = 262144/360 ≈ 728px：A-B、B-C 各隔 30px，
    // A-C 60px。单链一遍会把三个全并了；形心迭代到稳定时 A+B 的形心
    // 离 C 45px ≥ 44px，C 留下。
    const pxToLng = (px: number) => px / (262144 / 360);
    const a = group("a", { lat: -36.9, lng: 174 }, 1);
    const b = group("b", { lat: -36.9, lng: 174 + pxToLng(30) }, 1);
    const c = group("c", { lat: -36.9, lng: 174 + pxToLng(60) }, 1);
    const clusters = mergeClusters([a, b, c], 10);

    expect(clusters).toHaveLength(2);
    expect(clusters[0]!.members.map((member) => member.key)).toEqual(["a", "b"]);
    expect(clusters[1]!.members.map((member) => member.key)).toEqual(["c"]);
    expect(mergeClusters(asGroups(clusters), 10)).toHaveLength(2);
  });

  it("三点链式且形心仍贴着 C：级联并成一个合并点，单数守恒", () => {
    const pxToLng = (px: number) => px / (262144 / 360);
    const a = group("a", { lat: -36.9, lng: 174 }, 1);
    const b = group("b", { lat: -36.9, lng: 174 + pxToLng(15) }, 1);
    const c = group("c", { lat: -36.9, lng: 174 + pxToLng(30) }, 1);
    const clusters = mergeClusters([a, b, c], 10);

    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.count).toBe(3);
    expect(clusters[0]!.key).toBe("a|b|c");
  });

  it("行数守恒：合并点单数之和等于各组单数之和，成员行是同一批对象", () => {
    const rows = [
      row("e1", ELLERSLIE),
      row("m1", MOUNT_WELLINGTON),
      row("m2", MOUNT_WELLINGTON),
      row("g1", GREY_LYNN),
      row("d1", MOUNT_EDEN),
      row("d2", MOUNT_EDEN),
      row("d3", MOUNT_EDEN),
    ];
    const { groups } = groupBySuburb(rows);
    const clusters = mergeClusters(groups, 10);

    const total = clusters.reduce((sum, cluster) => sum + cluster.count, 0);
    expect(total).toBe(rows.length);
    // 每个输入组恰好出现在一个合并点里，行对象原样进组。
    const memberKeys = clusters.flatMap((cluster) =>
      cluster.members.map((member) => member.key),
    );
    expect(memberKeys).toEqual(groups.map((group) => group.key).sort());
    const memberRows = clusters.flatMap((cluster) =>
      cluster.members.flatMap((member) => member.rows),
    );
    // 成员按组 key 排序，行的出场顺序和输入不一致（组按 key 排）：
    // 守恒断言的是同一批行对象各出现一次，按 id 排序后比对。
    expect(memberRows.map((row) => row.id).sort()).toEqual(
      rows.map((row) => row.id).sort(),
    );
  });

  it("输出顺序稳定：按 key 排序，与输入顺序无关", () => {
    const input = [
      group("ellerslie", ELLERSLIE, 1),
      group("mw", MOUNT_WELLINGTON, 2),
      group("greylynn", GREY_LYNN, 1),
      group("mteden", MOUNT_EDEN, 3),
    ];
    const forward = mergeClusters(input, 10);
    const backward = mergeClusters([...input].reverse(), 10);

    expect(backward.map((cluster) => cluster.key)).toEqual(
      forward.map((cluster) => cluster.key),
    );
    expect(forward.map((cluster) => cluster.key)).toEqual([
      "ellerslie|mw",
      "greylynn|mteden",
    ]);
  });

  it("zoom 非有限（视图还没拿到级别）时不合并：每组各自成一个点", () => {
    const clusters = mergeClusters(
      [
        group("ellerslie", ELLERSLIE, 1),
        group("mw", MOUNT_WELLINGTON, 2),
        group("greylynn", GREY_LYNN, 1),
        group("mteden", MOUNT_EDEN, 3),
      ],
      Number.POSITIVE_INFINITY,
    );

    expect(clusters.map((cluster) => cluster.key)).toEqual([
      "ellerslie",
      "greylynn",
      "mteden",
      "mw",
    ]);
  });

  it("单组输入原样成一个合并点：center 严格等于组 center，key 不变", () => {
    const only = group("mw", MOUNT_WELLINGTON, 2);
    const [cluster] = mergeClusters([only], 10);

    expect(cluster).toBeDefined();
    expect(cluster!.key).toBe("mw");
    // 严格相等（本体引用）：单成员的图钉坐标还是 suburb 中心点。
    expect(cluster!.center).toBe(only.center);
    expect(cluster!.count).toBe(2);
  });
});

describe("splitZoom", () => {
  it("zoom 10 合并的 Ellerslie+Mount Wellington：11 就是能分开的最小级别", () => {
    const [cluster] = mergeClusters(
      [group("ellerslie", ELLERSLIE, 1), group("mw", MOUNT_WELLINGTON, 2)],
      10,
    );

    expect(splitZoom(cluster!, 10)).toBe(11);
    // zoom 带小数时从下一个整数级试起。
    expect(splitZoom(cluster!, 10.5)).toBe(11);
  });

  it("zoom 10 合并的 Grey Lynn+Mount Eden：同样返回 11", () => {
    const [cluster] = mergeClusters(
      [group("greylynn", GREY_LYNN, 1), group("mteden", MOUNT_EDEN, 1)],
      10,
    );

    expect(splitZoom(cluster!, 10)).toBe(11);
  });

  it("到 maxZoom 仍分不开：返回 null", () => {
    // 两个组中心点重合（不同 key）：任何级别都并成一群。
    const [cluster] = mergeClusters(
      [
        { key: "a", center: MOUNT_WELLINGTON, rows: [row("x", MOUNT_WELLINGTON)] },
        { key: "b", center: MOUNT_WELLINGTON, rows: [row("y", MOUNT_WELLINGTON)] },
      ],
      10,
    );

    expect(splitZoom(cluster!, 10)).toBeNull();
    // maxZoom 低于下一个级别时没有候选级别，也是 null。
    expect(splitZoom(cluster!, 10, 10)).toBeNull();
  });

  it("maxZoom 只放到 10 时 11 不算候选：Ellerslie+Mount Wellington 返回 null", () => {
    const [cluster] = mergeClusters(
      [group("ellerslie", ELLERSLIE, 1), group("mw", MOUNT_WELLINGTON, 2)],
      10,
    );

    expect(splitZoom(cluster!, 10, 10)).toBeNull();
    expect(splitZoom(cluster!, 10, 11)).toBe(11);
  });
});

describe("mergedClusterHeading", () => {
  const area = (suburb: string, city: string | null): AreaRow => ({
    addressSuburb: suburb,
    addressCity: city,
  });
  const suburbGroup = (
    key: string,
    count: number,
    area: AreaRow,
  ): SuburbGroup<AreaRow> => ({
    key,
    center: MOUNT_WELLINGTON,
    rows: Array.from({ length: count }, () => area),
  });

  it("en：合计单数与成员 suburb 列表（; 连接，成员里已有 , 不混淆）", () => {
    const clusters = [
      suburbGroup("penrose", 2, area("Penrose", "Auckland")),
      suburbGroup("mw", 1, area("Mount Wellington", "Auckland")),
    ];
    expect(mergedClusterHeading(clusters, "en")).toBe(
      "3 jobs in Penrose, Auckland; Mount Wellington, Auckland",
    );
  });

  it("zh-CN：成员 suburb 列表在前（顿号连接）、合计单数在后", () => {
    const clusters = [
      suburbGroup("penrose", 2, area("Penrose", "Auckland")),
      suburbGroup("mw", 1, area("Mount Wellington", "Auckland")),
    ];
    expect(mergedClusterHeading(clusters, "zh-CN")).toBe(
      "Penrose, Auckland、Mount Wellington, Auckland共有 3 张单",
    );
  });

  it("city 为空的成员只显示 suburb，不留多余分隔", () => {
    const clusters = [
      suburbGroup("greylynn", 1, area("Grey Lynn", null)),
      suburbGroup("mteden", 1, area("Mount Eden", "Auckland")),
    ];
    expect(mergedClusterHeading(clusters, "en")).toBe(
      "2 jobs in Grey Lynn; Mount Eden, Auckland",
    );
  });
});
