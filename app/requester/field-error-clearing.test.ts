// clearFieldErrors（#2424）的纯函数单测：改一个字段清掉它自己的错误，
// 地址组任一列改动清掉同组四列；不改动入参。静态渲染测不出交互，交互
// （改字段后红框消失）在 e2e/requester-post-job-field-errors.spec.ts。
import { describe, expect, it } from "vitest";

import {
  clearFieldErrors,
  DROPOFF_ADDRESS_FIELDS,
  PICKUP_ADDRESS_FIELDS,
  type PublishFieldErrors,
} from "./field-error-clearing";

function errorsFixture(): PublishFieldErrors {
  return {
    title: "required",
    addressCity: "required",
    addressStreet: "invalidCharacters",
    dropoffStreet: "deliveryFieldMissing",
    dropoffPostcode: "deliveryFieldInvalid",
    cargoWeightKg: "deliveryFieldInvalid",
  };
}

describe("clearFieldErrors", () => {
  it("两个地址组常量各含取货 / 送达四列", () => {
    expect(PICKUP_ADDRESS_FIELDS).toEqual([
      "addressStreet",
      "addressSuburb",
      "addressCity",
      "addressPostcode",
    ]);
    expect(DROPOFF_ADDRESS_FIELDS).toEqual([
      "dropoffStreet",
      "dropoffSuburb",
      "dropoffCity",
      "dropoffPostcode",
    ]);
  });

  it("改送达街道：送达四列的错误都去掉，title 等其他错误保留", () => {
    const result = clearFieldErrors(errorsFixture(), ["dropoffStreet"]);
    expect(result).toEqual({
      title: "required",
      addressCity: "required",
      addressStreet: "invalidCharacters",
      cargoWeightKg: "deliveryFieldInvalid",
    });
  });

  it("改取货 city：取货四列去掉，送达错误保留", () => {
    const result = clearFieldErrors(errorsFixture(), ["addressCity"]);
    expect(result).toEqual({
      title: "required",
      dropoffStreet: "deliveryFieldMissing",
      dropoffPostcode: "deliveryFieldInvalid",
      cargoWeightKg: "deliveryFieldInvalid",
    });
  });

  it("改 cargoWeightKg：只去掉它自己", () => {
    const result = clearFieldErrors(errorsFixture(), ["cargoWeightKg"]);
    expect(result).toEqual({
      title: "required",
      addressCity: "required",
      addressStreet: "invalidCharacters",
      dropoffStreet: "deliveryFieldMissing",
      dropoffPostcode: "deliveryFieldInvalid",
    });
  });

  it("changed 有多个字段：各组一起清", () => {
    const result = clearFieldErrors(errorsFixture(), [
      "dropoffPostcode",
      "cargoWeightKg",
      "title",
    ]);
    expect(result).toEqual({
      addressCity: "required",
      addressStreet: "invalidCharacters",
    });
  });

  it("入参对象不被改动", () => {
    const errors = errorsFixture();
    clearFieldErrors(errors, ["dropoffStreet"]);
    expect(errors).toEqual(errorsFixture());
  });

  it("changed 为空：错误原样保留", () => {
    const errors = errorsFixture();
    expect(clearFieldErrors(errors, [])).toEqual(errors);
  });
});
