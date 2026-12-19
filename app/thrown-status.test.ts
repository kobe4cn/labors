import { data } from "react-router";
import { describe, expect, it } from "vitest";

import { isErrorResponse, thrownDataStatus } from "./thrown-status";

describe("isErrorResponse", () => {
  it("Response 与 data() 结果算，普通错误和其他值不算", () => {
    expect(isErrorResponse(new Response(null, { status: 403 }))).toBe(true);
    expect(isErrorResponse(data(null, { status: 409 }))).toBe(true);
    expect(isErrorResponse(new Error("x"))).toBe(false);
    expect(isErrorResponse(null)).toBe(false);
    expect(isErrorResponse("DataWithResponseInit")).toBe(false);
    expect(isErrorResponse({ type: "other" })).toBe(false);
  });
});

describe("thrownDataStatus", () => {
  it("data() 结果返回其状态", () => {
    expect(thrownDataStatus(data(null, { status: 404 }))).toBe(404);
    expect(thrownDataStatus(data(null, 409))).toBe(409);
  });

  it("Response、普通错误、init 形状不对时返回 undefined", () => {
    expect(
      thrownDataStatus(new Response(null, { status: 403 })),
    ).toBeUndefined();
    expect(thrownDataStatus(new Error("x"))).toBeUndefined();
    expect(thrownDataStatus({ type: "DataWithResponseInit" })).toBeUndefined();
    expect(
      thrownDataStatus({ type: "DataWithResponseInit", init: null }),
    ).toBeUndefined();
    expect(
      thrownDataStatus({ type: "DataWithResponseInit", init: "409" }),
    ).toBeUndefined();
    expect(
      thrownDataStatus({
        type: "DataWithResponseInit",
        init: { status: "409" },
      }),
    ).toBeUndefined();
  });
});
