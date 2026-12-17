// routeAddressFinderMetadata 的契约（#1832）：注册后 GET metadata 回带
// x / y 的 AddressFinder 形状详情，pxid 回显查询参数；没调辅助时同一
// 路径仍 503——e2e 的「resolve 返回 unavailable」靠这个默认行为。另有一
// 条让真实的 AddressFinder 适配器打到桩上，证明 e2e / smoke 配上
// addressFinderEnv(stub) + 这个辅助后整条链路解析得出坐标（字段名
// x = 经度、y = 纬度，WGS84，按上游文档核实）。
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createAddressFinderLookup } from "../app/address/addressfinder.server";
import {
  startExternalApiStub,
  type ExternalApiStub,
} from "./external-api-stub";
import { routeAddressFinderMetadata } from "./address-finder-stub";

let stub: ExternalApiStub;

beforeEach(async () => {
  stub = await startExternalApiStub();
});

afterEach(async () => {
  await stub.close();
});

const DETAILS = {
  a: "1 Bayswater Lane, Bayswater, Auckland 0620",
  suburb: "Bayswater",
  city: "Auckland",
  postcode: "0620",
  x: "174.76",
  y: "-36.85",
};

describe("routeAddressFinderMetadata", () => {
  it("注册后 GET /api/nz/address/metadata 回 AddressFinder 形状的详情：pxid 回显查询参数，x / y 原样带出", async () => {
    routeAddressFinderMetadata(stub, DETAILS);
    const response = await fetch(
      `${stub.baseUrl}/api/nz/address/metadata?pxid=pxid-1&format=json&key=stub-key`,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({ ...DETAILS, pxid: "pxid-1", success: true });
  });

  it("查询参数缺 pxid：pxid 回空串，不抛错", async () => {
    routeAddressFinderMetadata(stub, DETAILS);
    const response = await fetch(`${stub.baseUrl}/api/nz/address/metadata`);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ pxid: "" });
  });

  it("没注册时 metadata 仍回 503（默认不可用，e2e 的 unavailable 用例不受影响）", async () => {
    const response = await fetch(`${stub.baseUrl}/api/nz/address/metadata?pxid=p`);

    expect(response.status).toBe(503);
  });

  it("真实的 AddressFinder 适配器打到桩上：coordinates 解析成 { lat: y, lng: x }", async () => {
    routeAddressFinderMetadata(stub, DETAILS);
    const lookup = createAddressFinderLookup({
      key: "stub-key",
      secret: "stub-secret",
      apiBase: new URL(stub.baseUrl),
    });

    await expect(lookup.details("pxid-1")).resolves.toEqual({
      ok: true,
      address: {
        street: "1 Bayswater Lane",
        suburb: "Bayswater",
        city: "Auckland",
        postcode: "0620",
        coordinates: { lat: -36.85, lng: 174.76 },
      },
    });
  });
});
