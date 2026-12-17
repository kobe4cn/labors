// 送货字段的校验（#474，恶意输入用例集照 app/test/malicious-inputs.test.ts
// 的结构：每个字段一个 describe、每个类别一个 it.each）：delivery 类 Job
// 的送达地址、Pickup Reference、尺寸、重量在 publishJob 扣款前经
// normalizeDeliveryFields 校验，非法即拒绝、不产生副作用。
import { describe, expect, it } from "vitest";

import { normalizeDeliveryFields } from "./delivery-job";
import { PublishJobRejectedError } from "./publish-job-rejected";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  invisibleFormatting,
  nonAsciiLookalikes,
  nonStrings,
  slashBackslash,
} from "../test/malicious-inputs";

/** 字段齐全的合法输入：逐项替换成恶意值测各字段的校验。 */
const BASE: Record<string, unknown> = {
  dropoff: {
    street: "128 Ponsonby Road",
    suburb: "Ponsonby",
    city: "Auckland",
    postcode: "1011",
  },
  pickupReference: "PM-48213",
  cargoSize: "12 lengths of 4.8 m timber",
  cargoWeightKg: 180,
};

/** 只覆盖一个键的输入构造器。 */
function withField(key: string, value: unknown): unknown {
  return { ...BASE, [key]: value };
}

function expectRejected(input: unknown): void {
  expect(() => normalizeDeliveryFields("delivery", input)).toThrow(
    PublishJobRejectedError,
  );
}

/** 断言拒绝且带对应的 field 与 code（文案按 code 生成，见 jobs.ts）。 */
function expectRejectedWith(input: unknown, field: string, code: string): void {
  let caught: unknown;
  try {
    normalizeDeliveryFields("delivery", input);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PublishJobRejectedError);
  expect(caught).toMatchObject({ field, code });
}

describe("normalizeDeliveryFields 的 Category 判断（#474）", () => {
  it("categoryId 不是 delivery（moving / 别的类）：返回 undefined，不读 input", () => {
    // input 给恶意值也不抛——非 delivery 类根本不读它（#12 决定 7）。
    expect(normalizeDeliveryFields("moving", 42)).toBeUndefined();
    expect(normalizeDeliveryFields("plumbing", BASE)).toBeUndefined();
  });

  it("delivery 但 input 不是对象：按 pickupReference 缺失处理", () => {
    expectRejectedWith(42, "pickupReference", "deliveryFieldMissing");
    expectRejectedWith("PM-48213", "pickupReference", "deliveryFieldMissing");
    expectRejectedWith(null, "pickupReference", "deliveryFieldMissing");
    expectRejectedWith(undefined, "pickupReference", "deliveryFieldMissing");
  });

  it("delivery 但缺 dropoff 子对象：dropoffAddress 缺失", () => {
    expectRejectedWith(
      withField("dropoff", undefined),
      "dropoffAddress",
      "deliveryFieldMissing",
    );
    const { dropoff: _omitted, ...withoutDropoff } = BASE;
    expectRejectedWith(
      withoutDropoff,
      "dropoffAddress",
      "deliveryFieldMissing",
    );
  });

  it("dropoff 交给 normalizeJobAddress：子字段非法按 deliveryFieldInvalid 拒", () => {
    // 邮编不是 4 位 ASCII 数字。
    expectRejectedWith(
      withField("dropoff", {
        street: "128 Ponsonby Road",
        suburb: "Ponsonby",
        city: "Auckland",
        postcode: "101",
      }),
      "dropoffAddress",
      "deliveryFieldInvalid",
    );
    // dropoff 不是对象。
    expectRejectedWith(
      withField("dropoff", "128 Ponsonby Road"),
      "dropoffAddress",
      "deliveryFieldInvalid",
    );
  });

  it("各字段缺失（undefined / null / 空串）都用 deliveryFieldMissing", () => {
    expectRejectedWith(
      withField("pickupReference", null),
      "pickupReference",
      "deliveryFieldMissing",
    );
    expectRejectedWith(
      withField("cargoSize", ""),
      "cargoSize",
      "deliveryFieldMissing",
    );
    expectRejectedWith(
      withField("cargoWeightKg", undefined),
      "cargoWeightKg",
      "deliveryFieldMissing",
    );
  });

  it("报错文案不带输入值（隐私与注入面）", () => {
    for (const input of [
      withField("pickupReference", "https://evil.com/\\x"),
      // cargoSize 是自由文本，得靠控制字符让它非法。
      withField("cargoSize", "secret\u0007cargo"),
      withField("cargoWeightKg", "13579"),
    ]) {
      let caught: unknown;
      try {
        normalizeDeliveryFields("delivery", input);
      } catch (error) {
        caught = error;
      }
      const message = (caught as Error).message;
      expect(message).not.toContain("evil.com");
      expect(message).not.toContain("secret");
      expect(message).not.toContain("13579");
    }
  });

  it("合法输入原样返回（trim 后），重量字符串转成数字", () => {
    expect(
      normalizeDeliveryFields("delivery", {
        dropoff: {
          street: "  128 Ponsonby Road  ",
          suburb: "Ponsonby",
          city: "Auckland",
          postcode: "1011",
        },
        pickupReference: "  PM-48213  ",
        cargoSize: "  12 lengths of 4.8 m timber ",
        cargoWeightKg: "180",
      }),
    ).toEqual({
      dropoffStreet: "128 Ponsonby Road",
      dropoffSuburb: "Ponsonby",
      dropoffCity: "Auckland",
      dropoffPostcode: "1011",
      pickupReference: "PM-48213",
      cargoSize: "12 lengths of 4.8 m timber",
      cargoWeightKg: 180,
    });
  });
});

describe("normalizeDeliveryFields 的 pickupReference（#474）", () => {
  // 白名单正则（#474 的 sandcastle:decided：只允许 ASCII 字母、数字、
  // 空格和 . _ - #），控制字符全部不在白名单里；首尾可 trim 的 TAB
  // 会变空串按缺失拒。
  it.each(controlChars)("$label：拒绝", ({ value }) =>
    expectRejected(withField("pickupReference", value)),
  );

  // 只禁反斜杠拦不住 "//"，必须白名单（见本票 decided 评论）。
  it.each(slashBackslash)("$label：拒绝", ({ value }) =>
    expectRejected(withField("pickupReference", value)),
  );

  it.each(nonAsciiLookalikes)("$label：拒绝", ({ value }) =>
    expectRejected(withField("pickupReference", value)),
  );

  it.each(emptyAndLong)("$label：拒绝", ({ value }) =>
    expectRejected(withField("pickupReference", value)),
  );

  // undefined / null 按缺失拒，其余非字符串（数字、对象、数组、Symbol）
  // 不能靠强转放行。
  it.each(nonStrings)("$label：拒绝", ({ value }) =>
    expectRejected(withField("pickupReference", value)),
  );
});

describe("normalizeDeliveryFields 的 cargoSize（#474）", () => {
  it.each(controlChars)("$label：拒绝", ({ value }) =>
    expectRejected(withField("cargoSize", value)),
  );

  it.each(emptyAndLong)("$label：拒绝", ({ value }) =>
    expectRejected(withField("cargoSize", value)),
  );

  it.each(nonStrings)("$label：拒绝", ({ value }) =>
    expectRejected(withField("cargoSize", value)),
  );

  // #475 审查意见：货物尺寸是 Grab 前公开展示的自由文本，零宽 / 双向
  // 控制字符（渲染时不可见或改变方向）与单独代理字符（PG 静默存成
  // U+FFFD）一律 deliveryFieldInvalid——含开头的 U+FEFF（trim 会当空白
  // 吃掉，校验必须查 trim 前的原串）。
  it.each(invisibleAndBidi)("$label：deliveryFieldInvalid", ({ value }) =>
    expectRejectedWith(withField("cargoSize", value), "cargoSize", "deliveryFieldInvalid"),
  );

  // #1767 部分后半：不可见格式字符与 tag 字符（#1676）与名称字段接同一
  // 份 INVISIBLE_FORMATTING_RE，同样 deliveryFieldInvalid。
  it.each(invisibleFormatting)("$label：deliveryFieldInvalid", ({ value }) =>
    expectRejectedWith(withField("cargoSize", value), "cargoSize", "deliveryFieldInvalid"),
  );

  it.each([
    { label: "英文尺寸 2 boxes", value: "2 boxes" },
    { label: "中文尺寸 两箱", value: "两箱" },
    { label: "混排 2 箱 + 1 pallet", value: "2 箱 + 1 pallet" },
  ])("$label：照常通过（非 ASCII 合法）", ({ value }) => {
    expect(normalizeDeliveryFields("delivery", withField("cargoSize", value))).toMatchObject({
      cargoSize: value,
    });
  });
});

describe("normalizeDeliveryFields 的 dropoff.street（#474）", () => {
  // 送达地址整体交给 normalizeJobAddress（复用 #163 的校验），street
  // 是自由文本：斜杠 / 非 ASCII 原样放行，这里只测它兜得住的类别。
  const withStreet = (value: unknown) =>
    withField("dropoff", {
      street: value,
      suburb: "Ponsonby",
      city: "Auckland",
      postcode: "1011",
    });

  it.each(controlChars)("$label：拒绝", ({ value }) =>
    expectRejected(withStreet(value)),
  );

  it.each(emptyAndLong)("$label：拒绝", ({ value }) =>
    expectRejected(withStreet(value)),
  );

  it.each(nonStrings)("$label：拒绝", ({ value }) =>
    expectRejected(withStreet(value)),
  );
});

describe("normalizeDeliveryFields 的 cargoWeightKg（#474）", () => {
  it.each([
    { label: "0", value: 0 },
    { label: "负数 -1", value: -1 },
    { label: "小数 1.5", value: 1.5 },
    { label: "超过上限 10001", value: 10_001 },
    { label: "NaN", value: Number.NaN },
    { label: "Infinity", value: Number.POSITIVE_INFINITY },
    { label: "非数字字符串 abc", value: "abc" },
    { label: "科学计数 1e3", value: "1e3" },
    { label: "带小数点的字符串 1.5", value: "1.5" },
    { label: "负数字符串 -1", value: "-1" },
    { label: "六位数 100000（超上限形态）", value: "100000" },
    { label: "布尔 true", value: true },
    { label: "对象 {}", value: {} },
  ])("$label：拒绝", ({ value }) =>
    expectRejected(withField("cargoWeightKg", value)),
  );

  // 全角数字是数字近形字符：只认 ASCII 数字的正则必须挡下。
  it.each(fullWidthDigits)("$label：拒绝", ({ value }) =>
    expectRejected(withField("cargoWeightKg", value)),
  );

  it.each([
    { label: "数字 1（下限）", value: 1, expected: 1 },
    { label: "数字 180", value: 180, expected: 180 },
    { label: "数字 10000（上限）", value: 10_000, expected: 10_000 },
    { label: '字符串 "1"（下限）', value: "1", expected: 1 },
    { label: '字符串 "180"', value: "180", expected: 180 },
    // 与其他字段一致先 trim：首尾空白不影响数值本身。
    { label: '字符串 " 180 "（首尾空白）', value: " 180 ", expected: 180 },
    { label: '字符串 "10000"（上限）', value: "10000", expected: 10_000 },
  ])("$label：接受并转成数字", ({ value, expected }) => {
    expect(
      normalizeDeliveryFields("delivery", withField("cargoWeightKg", value)),
    ).toMatchObject({ cargoWeightKg: expected });
  });
});
