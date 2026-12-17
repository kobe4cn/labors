// verifiedCoordinates（#1833）：按地址 id 回查并核实坐标的纯逻辑。
// 用 FakeAddressLookup（detailsIds 断言调没调、调几次）；{ ok: false }
// 用 setUnavailable()，抛错用手写替身；「没有 id 不调详情」断言
// getLookup 本身没被调。
import { describe, expect, it, vi } from "vitest";

import { verifiedCoordinates } from "./verified-coordinates.server";
import { FakeAddressLookup } from "../core/fakes";
import type { AddressDetails, AddressLookup } from "../core/ports";

/** 提交的地址（与 SELECTED 详情一致的那组，表单里是 LINZ 规范名）。 */
const SUBMITTED = {
  street: "2/15 Queen St",
  suburb: "Mount Wellington",
  city: "Auckland",
  postcode: "1062",
};

/** 上游详情：suburb 是上游写法 Mt Wellington、city 小写，靠 resolveSuburb 映射。 */
const SELECTED: AddressDetails = {
  street: "2/15 Queen St",
  suburb: "Mt Wellington",
  city: "auckland",
  postcode: "1062",
  coordinates: { lat: -36.8985, lng: 174.8865 },
};

function lookupWith(
  addresses: Record<string, AddressDetails>,
): FakeAddressLookup {
  return new FakeAddressLookup(
    [{ id: "pxid-1", label: "2/15 Queen St, Mount Wellington" }],
    addresses,
  );
}

describe("verifiedCoordinates", () => {
  it("一致（suburb 经 resolveSuburb 映射后相等）：返回详情里的坐标", async () => {
    const lookup = lookupWith({ "pxid-1": SELECTED });

    const coordinates = await verifiedCoordinates(
      () => lookup,
      "pxid-1",
      SUBMITTED,
    );

    expect(coordinates).toEqual({ lat: -36.8985, lng: 174.8865 });
    expect(lookup.detailsIds).toEqual(["pxid-1"]);
  });

  it("上游原名与提交一致（不经映射）：同样返回坐标", async () => {
    const lookup = lookupWith({
      "pxid-1": { ...SELECTED, suburb: "Mount Wellington" },
    });

    const coordinates = await verifiedCoordinates(
      () => lookup,
      "pxid-1",
      SUBMITTED,
    );

    expect(coordinates).toEqual({ lat: -36.8985, lng: 174.8865 });
  });

  it("街道大小写不同、其余一致：仍算一致（trim + 不区分大小写）", async () => {
    const lookup = lookupWith({ "pxid-1": SELECTED });

    const coordinates = await verifiedCoordinates(() => lookup, "pxid-1", {
      ...SUBMITTED,
      street: "  2/15 queen st ",
    });

    expect(coordinates).toEqual({ lat: -36.8985, lng: 174.8865 });
  });

  it.each([
    {
      label: "街道不一致（选中后手改）",
      submitted: { ...SUBMITTED, street: "3/15 Queen St" },
    },
    {
      label: "suburb 不一致（选中后手改）",
      submitted: { ...SUBMITTED, suburb: "Remuera" },
    },
    {
      label: "postcode 不一致（选中后手改）",
      submitted: { ...SUBMITTED, postcode: "1010" },
    },
  ])("$label：返回 undefined，详情接口只调了一次", async ({ submitted }) => {
    const lookup = lookupWith({ "pxid-1": SELECTED });

    const coordinates = await verifiedCoordinates(
      () => lookup,
      "pxid-1",
      submitted,
    );

    expect(coordinates).toBeUndefined();
    expect(lookup.detailsIds).toEqual(["pxid-1"]);
  });

  it("回查 { ok: false }（上游不可用）：返回 undefined，不抛出", async () => {
    const lookup = new FakeAddressLookup();
    lookup.setUnavailable();

    const coordinates = await verifiedCoordinates(
      () => lookup,
      "pxid-1",
      SUBMITTED,
    );

    expect(coordinates).toBeUndefined();
  });

  it("详情不带坐标：返回 undefined", async () => {
    const { coordinates: _coordinates, ...withoutCoordinates } = SELECTED;
    const lookup = lookupWith({ "pxid-1": withoutCoordinates });

    const result = await verifiedCoordinates(() => lookup, "pxid-1", SUBMITTED);

    expect(result).toBeUndefined();
    expect(lookup.detailsIds).toEqual(["pxid-1"]);
  });

  it("getLookup() 抛错（缺凭据）：返回 undefined，不抛出", async () => {
    const getLookup = vi.fn(() => {
      throw new Error("地址补全配置缺：ADDRESSFINDER_KEY, ADDRESSFINDER_SECRET");
    });

    const coordinates = await verifiedCoordinates(
      getLookup,
      "pxid-1",
      SUBMITTED,
    );

    expect(coordinates).toBeUndefined();
    expect(getLookup).toHaveBeenCalledTimes(1);
  });

  it("details(id) 抛错：返回 undefined，不抛出", async () => {
    const lookup: AddressLookup = {
      suggest: async () => ({ ok: false }),
      details: async () => {
        throw new Error("upstream boom");
      },
    };

    const coordinates = await verifiedCoordinates(
      () => lookup,
      "pxid-1",
      SUBMITTED,
    );

    expect(coordinates).toBeUndefined();
  });

  it("没有 id：不调 getLookup（缺凭据也不该被拖住）、不调详情", async () => {
    const getLookup = vi.fn(() => {
      throw new Error("must not be built");
    });

    const coordinates = await verifiedCoordinates(
      getLookup,
      undefined,
      SUBMITTED,
    );

    expect(coordinates).toBeUndefined();
    expect(getLookup).not.toHaveBeenCalled();
  });
});
