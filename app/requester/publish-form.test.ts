// 发布表单解析（#168 最小解析，#170 完整不可信输入校验）：字段是字符串、
// 非空（标题 / 描述按剥掉不可见字符后的值判定，#289）、长度在上限内、无
// 控制字符、价格能解析且大于 0、日期时间能换算成 UTC。Core 的拒绝（开始
// 时间在过去等）映射到字段归 #225。
import { describe, expect, it } from "vitest";

import { MAX_JOB_PRICE_CENTS } from "../core/money";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  invisibleFormatting,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  DELIVERY_FIELDS,
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  parseDeliveryFields,
  parsePrice,
  parsePublishForm,
  visiblePriceError,
  type DeliveryField,
  type PublishField,
} from "./publish-form";

function validForm(): FormData {
  const form = new FormData();
  // 2027-01-15 是 NZDT（+13）：09:00 → 前一天 20:00Z，11:00 → 22:00Z。
  form.set("title", "Garden tidy-up");
  form.set("description", "Mow the lawn and trim the edges.");
  form.set("price", "150");
  form.set("date", "2027-01-15");
  form.set("start", "09:00");
  form.set("end", "11:00");
  form.set("categoryId", "plumbing");
  form.set("addressStreet", "1 Main St");
  form.set("addressSuburb", "Ōtāhuhu");
  form.set("addressCity", "Auckland");
  form.set("addressPostcode", "1062");
  return form;
}

/** 送货字段的合法值（#597，照 app/db/seed-demo.ts 的 delivery 类 Job）。 */
const DELIVERY_VALUES: Record<DeliveryField, string> = {
  dropoffStreet: "128 Ponsonby Road",
  dropoffSuburb: "Ponsonby",
  dropoffCity: "Auckland",
  dropoffPostcode: "1011",
  pickupReference: "PM-48213",
  cargoSize: "12 lengths of 4.8 m timber",
  cargoWeightKg: "180",
};

/** categoryId 为 delivery 的合法发布表单（#597）：送货类 Job 的解析用例底座。 */
function validDeliveryForm(): FormData {
  const form = validForm();
  form.set("categoryId", "delivery");
  for (const [field, value] of Object.entries(DELIVERY_VALUES)) {
    form.set(field, value);
  }
  return form;
}

describe("parsePublishForm：合法输入", () => {
  it("ok: true，价格换成整数 cents，start/end 换成正确的 UTC", () => {
    const result = parsePublishForm(validForm());
    expect(result).toEqual({
      ok: true,
      // 一项 Equipment 都没勾（#383）：input 与结果层都是空数组。
      requiredEquipment: [],
      // 一项 Credential 都没勾（#500）：同上，空数组。
      requiredCredentials: [],
      input: {
        title: "Garden tidy-up",
        description: "Mow the lawn and trim the edges.",
        price: 15000,
        categoryId: "plumbing",
        requiredEquipment: [],
        requiredCredentials: [],
        address: {
          street: "1 Main St",
          suburb: "Ōtāhuhu",
          city: "Auckland",
          postcode: "1062",
        },
        timeWindow: {
          start: new Date("2027-01-14T20:00:00.000Z"),
          end: new Date("2027-01-14T22:00:00.000Z"),
        },
      },
    });
  });

  it("地址四个字段 trim 后入库：首尾空白不算内容（#382）", () => {
    const form = validForm();
    form.set("addressStreet", "  1 Main St  ");
    form.set("addressSuburb", " Ōtāhuhu ");
    form.set("addressCity", "\tAuckland\t");
    form.set("addressPostcode", " 1062 ");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.address).toEqual({
        street: "1 Main St",
        suburb: "Ōtāhuhu",
        city: "Auckland",
        postcode: "1062",
      });
    }
  });

  it("标题 / 描述 trim 后入库：首尾空白不算内容", () => {
    const form = validForm();
    form.set("title", "  Garden tidy-up  ");
    form.set("description", "\tMow the lawn.\n");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.title).toBe("Garden tidy-up");
      expect(result.input.description).toBe("Mow the lawn.");
    }
  });

  it("价格带小数：150.50 → 15050", () => {
    const form = validForm();
    form.set("price", "150.50");
    const result = parsePublishForm(form);
    expect(result.ok && result.input.price).toBe(15050);
  });
});

// #228：价格分支抽成纯函数，发布页客户端提示与服务端走同一个判定，
// 提交前后提示的错误码一致。边界（0、上限、上限 +1 分）在这里直接测。
describe("parsePrice：价格纯函数", () => {
  it.each([
    ["150", { cents: 15000 }],
    ["150.50", { cents: 15050 }],
    // 恰好等于上限：放行（含边界）。
    ["1000000", { cents: MAX_JOB_PRICE_CENTS }],
  ])("parsePrice(%j) → cents", (raw, expected) => {
    expect(parsePrice(raw)).toEqual(expected);
  });

  it.each([
    ["0", "priceNotPositive"],
    ["0.00", "priceNotPositive"],
    ["1000000.01", "priceTooHigh"],
    ["-5", "invalidPrice"],
    // 首部控制字符：长度与控制字符检查用未 trim 原值（#170），不能因
    // trim 变合法金额。
    ["\t150", "invalidPrice"],
    ["abc", "invalidPrice"],
  ])("parsePrice(%j) → %s", (raw, code) => {
    expect(parsePrice(raw)).toEqual({ error: code });
  });
});

// #982：价格错误的显示时机。invalidPrice / priceNotPositive 在输入过程
// 会经过（"150."、"0.5" 先经过 "0"），失焦前不提示，避免闪烁；
// priceTooHigh 超限提示仍即时显示。
describe("visiblePriceError：价格错误的显示时机", () => {
  it.each([
    // 输入中的中间态：未失焦不提示。
    ["150.", false],
    ["0", false],
    ["0.5", false],
    // 空串（还没输入）不判定。
    ["", false],
    ["", true],
  ])("visiblePriceError(%j, touched=%s) → undefined", (raw, touched) => {
    expect(visiblePriceError(raw, touched)).toBeUndefined();
  });

  it.each([
    // 失焦后：中间态照常判定。
    ["150.", true, "invalidPrice"],
    ["0", true, "priceNotPositive"],
    // 超限即时提示，不用等失焦。
    ["1000000.01", false, "priceTooHigh"],
    ["1000000.01", true, "priceTooHigh"],
  ])("visiblePriceError(%j, touched=%s) → %s", (raw, touched, code) => {
    expect(visiblePriceError(raw, touched)).toBe(code);
  });
});

describe("parsePublishForm：字段错误", () => {
  it("空标题 / 只有空白 → required", () => {
    const form = validForm();
    form.set("title", "   ");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.title).toBe("required");
    }
  });

  it("价格 abc → invalidPrice", () => {
    const form = validForm();
    form.set("price", "abc");
    const result = parsePublishForm(form);
    if (!result.ok) {
      expect(result.errors.price).toBe("invalidPrice");
    } else {
      expect.unreachable("价格非法时应返回 ok: false");
    }
  });

  it("价格负数 → invalidPrice（parseNzdToCents 拒绝）", () => {
    const form = validForm();
    form.set("price", "-5");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.price).toBe("invalidPrice");
    }
  });

  it("日期格式不对 → date: invalidDate", () => {
    const form = validForm();
    form.set("date", "2027/01/15");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.date).toBe("invalidDate");
    }
  });

  it("不存在的日期 2027-02-30 → invalidDate（nzLocalToUtc 换不回）", () => {
    const form = validForm();
    form.set("date", "2027-02-30");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.date).toBe("invalidDate");
    }
  });

  it("夏令时跳过的开始时间（2027-09-26 02:30）→ start: invalidTime", () => {
    const form = validForm();
    form.set("date", "2027-09-26");
    form.set("start", "02:30");
    form.set("end", "04:30");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.start).toBe("invalidTime");
      expect(result.errors.end).toBeUndefined();
    }
  });

  it("结束时间格式不对 → end: invalidTime", () => {
    const form = validForm();
    form.set("end", "9am");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.end).toBe("invalidTime");
    }
  });

  it("多个字段同时错：一次全部返回，不短路", () => {
    const form = validForm();
    form.set("title", "");
    form.set("price", "x");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.title).toBe("required");
      expect(result.errors.price).toBe("invalidPrice");
    }
  });
});

describe("parsePublishForm：非字符串值（File 等）", () => {
  it("字段值是 File → required，values 里记成空串", () => {
    const form = validForm();
    form.set("title", new File(["x"], "oops.txt"));
    const result = parsePublishForm(form);
    if (!result.ok) {
      expect(result.errors.title).toBe("required");
      expect(result.values.title).toBe("");
    } else {
      expect.unreachable("File 值应返回 ok: false");
    }
  });

  it("字段缺失（null）→ required", () => {
    const form = new FormData();
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toEqual({
        title: "required",
        description: "required",
        price: "required",
        date: "required",
        start: "required",
        end: "required",
        categoryId: "required",
        addressStreet: "required",
        addressSuburb: "required",
        addressCity: "required",
        addressPostcode: "required",
      });
    }
  });
});

describe("parsePublishForm：失败时 values 回填", () => {
  it("values 保留用户原样输入，供表单重新渲染", () => {
    const form = validForm();
    form.set("title", "");
    form.set("price", "abc");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.values).toEqual({
        title: "",
        description: "Mow the lawn and trim the edges.",
        price: "abc",
        date: "2027-01-15",
        start: "09:00",
        end: "11:00",
        categoryId: "plumbing",
        addressStreet: "1 Main St",
        addressSuburb: "Ōtāhuhu",
        addressCity: "Auckland",
        addressPostcode: "1062",
        // 提交令牌（#1433）与发布名义（#1434）进了 PUBLISH_FIELDS：这份
        // 表单没带它们，回填值取默认的空串。地址候选 id（#1833）这份表单
        // 没带，同样是空串。
        submissionToken: "",
        onBehalfOf: "",
        addressLookupId: "",
      });
    }
  });
});

describe("parsePublishForm：categoryId（#305）", () => {
  // 表单层只管非空（trim 后）；格式与可用性交给 Core 判断
  //（app/core/marketplace.ts 的 CATEGORY_ID 与 loadCategorySnapshot），
  // 表单层不重复校验、不查库。传给 Core 的是未 trim 的原值。
  it.each([
    { label: "空串（未选 Category）", value: "" },
    { label: "只有空白", value: "   " },
    { label: "只有 TAB", value: "\t" },
  ])("categoryId（$label）→ required，values 保留", ({ value }) => {
    const form = validForm();
    form.set("categoryId", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.categoryId).toBe("required");
      expect(result.values.categoryId).toBe(value);
    }
  });

  it("categoryId 是 File → required，values 里记成空串", () => {
    const form = validForm();
    form.set("categoryId", new File(["x"], "oops.txt"));
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.categoryId).toBe("required");
      expect(result.values.categoryId).toBe("");
    }
  });

  it.each([
    { label: "前导空格 \" plumbing\"", value: " plumbing" },
    { label: "前导 TAB \"\\tplumbing\"", value: "\tplumbing" },
  ])("categoryId（$label）：原样进 input，不 trim（篡改值原样交给 Core 拒绝）", ({ value }) => {
    const form = validForm();
    form.set("categoryId", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.categoryId).toBe(value);
    }
  });
});

describe("parsePublishForm：控制字符（#168 打回 2，扣款前拒绝）", () => {
  // 用共用的恶意输入用例集（app/test/malicious-inputs），不另抄一套。
  // 标题按 trim 后的值判定：只有 TAB/LF/CR 的串 trim 后为空 → required；
  // 夹在文本里的控制字符 trim 掉边缘也还在 → invalidCharacters。
  const titleKept = controlChars.filter(({ value }) => value.trim() !== "");
  const titleTrimmedEmpty = controlChars.filter(
    ({ value }) => value.trim() === "",
  );

  it.each(titleKept)("标题含控制字符（$label）→ invalidCharacters", ({ value }) => {
    const form = validForm();
    form.set("title", value);
    const result = parsePublishForm(form);
    if (!result.ok) {
      expect(result.errors.title).toBe("invalidCharacters");
    } else {
      expect.unreachable("含控制字符的标题应返回 ok: false");
    }
  });

  it.each(titleTrimmedEmpty)(
    "标题只有 TAB/LF/CR（$label）→ trim 后为空按 required",
    ({ value }) => {
      const form = validForm();
      form.set("title", value);
      const result = parsePublishForm(form);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.title).toBe("required");
      }
    },
  );

  // 描述是自由文本：TAB/LF/CR 保留（缩进、多行），其余控制字符拒绝。
  it.each([
    { label: "TAB 夹在文本里", value: "Mow\tthe lawn." },
    { label: "LF 夹在文本里（多行）", value: "Mow the lawn.\nTrim the edges." },
    { label: "CR 夹在文本里（CRLF）", value: "Mow the lawn.\r\nTrim the edges." },
  ])("描述里的 TAB/LF/CR（$label）→ 保留，ok: true", ({ value }) => {
    const form = validForm();
    form.set("description", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(true);
  });

  // 描述里真正会被拒的：含 TAB/LF/CR 以外的 C0 或 DEL、且 trim 后非空
  //（单独的 VT/FF trim 后为空，走 required）。
  const descForbiddenChar = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
  const descForbidden = controlChars.filter(
    ({ value }) => value.trim() !== "" && descForbiddenChar.test(value),
  );

  it.each(descForbidden)(
    "描述含其他控制字符（$label）→ invalidCharacters",
    ({ value }) => {
      const form = validForm();
      form.set("description", value);
      const result = parsePublishForm(form);
      if (!result.ok) {
        expect(result.errors.description).toBe("invalidCharacters");
      } else {
        expect.unreachable("含控制字符的描述应返回 ok: false");
      }
    },
  );

  it("描述只有 TAB/LF/CR（trim 后为空）→ required", () => {
    const form = validForm();
    form.set("description", "\t\n");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.description).toBe("required");
    }
  });

  it("描述里的换行和缩进保留：多行描述原样通过", () => {
    const form = validForm();
    form.set("description", "Mow the lawn.\n  Trim the edges.\r\nDone.");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // 内部换行与缩进原样入库（trim 只去首尾；浏览器 textarea 本身会把
      // CRLF 归一成 LF，这里不做二次加工）。
      expect(result.input.description).toBe(
        "Mow the lawn.\n  Trim the edges.\r\nDone.",
      );
    }
  });
});

describe("parsePublishForm：金额精度与上限（#168 打回 1）", () => {
  it.each([
    { label: "90071992547409.93（换算丢 .93 那档）", price: "90071992547409.93" },
    { label: "12345678901234567（超出安全整数）", price: "12345678901234567" },
    { label: "92233720368547758.07（超出 bigint）", price: "92233720368547758.07" },
    { label: "400 位数字", price: "9".repeat(400) },
  ])("不精确的巨额价格 $label → invalidPrice", ({ price }) => {
    const form = validForm();
    form.set("price", price);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.price).toBe("invalidPrice");
      expect(result.values.price).toBe(price);
    }
  });

  it("价格恰好等于上限 NZ$1,000,000：通过", () => {
    const form = validForm();
    form.set("price", "1000000");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.price).toBe(MAX_JOB_PRICE_CENTS);
    }
  });

  it("价格超上限 1 分 → priceTooHigh，values 回填", () => {
    const form = validForm();
    form.set("price", "1000000.01");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.price).toBe("priceTooHigh");
      expect(result.values.price).toBe("1000000.01");
    }
  });
});

describe("parsePublishForm × 恶意输入用例集（#170）", () => {
  // 写法照 app/test/malicious-inputs.test.ts：每个类别一个 it.each，恶意值
  // 放进一个字段、其余字段保持 validForm() 的合法值。同一类别里不同值的
  // 预期码不同时（空 / 空白 → required，其余按字段），先把预期码算进用例，
  // 让 it.each 输出的用例名带上预期。

  it.each(
    emptyAndLong.map(({ label, value }) => ({
      label,
      value,
      code: value.trim() === "" ? "required" : "tooLong",
    })),
  )("标题（$label）→ $code", ({ value, code }) => {
    const form = validForm();
    form.set("title", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.title).toBe(code);
    }
  });

  it.each(
    emptyAndLong.map(({ label, value }) => ({
      label,
      value,
      code: value.trim() === "" ? "required" : "tooLong",
    })),
  )("描述（$label）→ $code", ({ value, code }) => {
    const form = validForm();
    form.set("description", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.description).toBe(code);
    }
  });

  // 近形字符（全角斜杠等）在自由文本里放行并逐字保留（#227 上
  // sandcastle:decided 的决定）：标题、描述不是 URL，不做非 ASCII 过滤。
  // 这两组用例防止以后误加一刀切的非 ASCII 拦截。
  it.each(nonAsciiLookalikes)(
    "标题（$label）→ ok: true，入库值逐字等于输入",
    ({ value }) => {
      const form = validForm();
      form.set("title", value);
      const result = parsePublishForm(form);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.input.title).toBe(value);
      }
    },
  );

  it.each(nonAsciiLookalikes)(
    "描述（$label）→ ok: true，入库值逐字等于输入",
    ({ value }) => {
      const form = validForm();
      form.set("description", value);
      const result = parsePublishForm(form);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.input.description).toBe(value);
      }
    },
  );

  // 价格的长度检查用未 trim 的原值：10k 字符串远超 MAX_PRICE_INPUT_LENGTH
  // → invalidPrice；空 / 只有空白先在 required 一关拦下。
  it.each(
    emptyAndLong.map(({ label, value }) => ({
      label,
      value,
      code: value.trim() === "" ? "required" : "invalidPrice",
    })),
  )("价格（$label）→ $code", ({ value, code }) => {
    const form = validForm();
    form.set("price", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.price).toBe(code);
    }
  });

  it.each(
    emptyAndLong.map(({ label, value }) => ({
      label,
      value,
      code: value.trim() === "" ? "required" : "invalidDate",
    })),
  )("日期（$label）→ $code", ({ value, code }) => {
    const form = validForm();
    form.set("date", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.date).toBe(code);
    }
  });

  // 全角数字是数字近形字符：价格只认 ASCII 数字的金额正则、日期只认
  // ASCII 的 YYYY-MM-DD，都必须挡下。
  it.each(fullWidthDigits)("价格（$label）→ invalidPrice", ({ value }) => {
    const form = validForm();
    form.set("price", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.price).toBe("invalidPrice");
    }
  });

  it.each(fullWidthDigits)("日期（$label）→ invalidDate", ({ value }) => {
    const form = validForm();
    form.set("date", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.date).toBe("invalidDate");
    }
  });

  // 价格的控制字符检查用未 trim 的原值：单独的 TAB/LF/CR/VT/FF trim 后
  // 为空走 required；夹在数字里（含首尾位置，如 "\t150\n"）trim 掉也还在
  // → invalidPrice。
  it.each(
    controlChars.map(({ label, value }) => ({
      label,
      value,
      code: value.trim() === "" ? "required" : "invalidPrice",
    })),
  )("价格（$label）→ $code", ({ value, code }) => {
    const form = validForm();
    form.set("price", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.price).toBe(code);
    }
  });

  // #288：不可见与双向控制字符、单独代理字符、U+FFFD（非法 UTF-8 解码
  // 后的落点）。#289 起用例集按结果分两组：只剩不可见字符（label 以
  //「（单独）」结尾的单字符用例，含 LRM / RLM / ALM / ZWJ——只剩它们同样
  // 显示成空标题）判空剥离后为空，按 required 断言；夹在文字中间的单独高
  // 代理、经 FormData 变成 U+FFFD 的单独低代理仍报 invalidCharacters。
  // 开头的 BOM 被 JS trim 当空白去掉（ok: true），不在任何一组。
  const invisibleOnlyRequired = invisibleAndBidi.filter(({ label }) =>
    label.endsWith("（单独）"),
  );
  const invisibleRejected = invisibleAndBidi.filter(
    ({ label }) => !label.endsWith("（单独）") && !label.includes("BOM"),
  );

  it.each(invisibleOnlyRequired)(
    "标题只剩不可见字符（$label）→ required，values 原样保留",
    ({ value }) => {
      const form = validForm();
      form.set("title", value);
      const result = parsePublishForm(form);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.title).toBe("required");
        expect(result.values.title).toBe(value);
      }
    },
  );

  it.each(invisibleOnlyRequired)(
    "描述只剩不可见字符（$label）→ required，values 原样保留",
    ({ value }) => {
      const form = validForm();
      form.set("description", value);
      const result = parsePublishForm(form);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.description).toBe("required");
        expect(result.values.description).toBe(value);
      }
    },
  );

  it.each(invisibleRejected)(
    "标题（$label）→ invalidCharacters，values 原样保留",
    ({ value }) => {
      const form = validForm();
      form.set("title", value);
      const result = parsePublishForm(form);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.title).toBe("invalidCharacters");
        // 单独代理字符经 undici FormData 存取会变成 U+FFFD，回填值按
        // toWellFormed() 对齐（其余用例它等于原值）。
        expect(result.values.title).toBe(value.toWellFormed());
      }
    },
  );

  it.each(invisibleRejected)(
    "描述（$label）→ invalidCharacters，values 原样保留",
    ({ value }) => {
      const form = validForm();
      form.set("description", value);
      const result = parsePublishForm(form);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.description).toBe("invalidCharacters");
        expect(result.values.description).toBe(value.toWellFormed());
      }
    },
  );

  // 非字符串：FormData 里能原样传到服务端的只有 File / Blob（数字、对象
  // 会被转成字符串），六个字段各传一次 File。
  it.each(
    ["title", "description", "price", "date", "start", "end"] satisfies
      PublishField[],
  )("$field 传 File → required，values 里是空串", (field) => {
    const form = validForm();
    form.set(field, new File(["x"], "oops.txt"));
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[field]).toBe("required");
      expect(result.values[field]).toBe("");
    }
  });
});

describe("parsePublishForm：长度与价格 0 的边界（#170）", () => {
  it(`标题恰好 ${MAX_TITLE_LENGTH} 字符：通过`, () => {
    const form = validForm();
    form.set("title", "a".repeat(MAX_TITLE_LENGTH));
    expect(parsePublishForm(form).ok).toBe(true);
  });

  it(`标题 ${MAX_TITLE_LENGTH + 1} 字符 → tooLong`, () => {
    const form = validForm();
    form.set("title", "a".repeat(MAX_TITLE_LENGTH + 1));
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.title).toBe("tooLong");
    }
  });

  it(`描述恰好 ${MAX_DESCRIPTION_LENGTH} 字符：通过`, () => {
    const form = validForm();
    form.set("description", "a".repeat(MAX_DESCRIPTION_LENGTH));
    expect(parsePublishForm(form).ok).toBe(true);
  });

  it(`描述 ${MAX_DESCRIPTION_LENGTH + 1} 字符 → tooLong`, () => {
    const form = validForm();
    form.set("description", "a".repeat(MAX_DESCRIPTION_LENGTH + 1));
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.description).toBe("tooLong");
    }
  });

  it.each(["0", "0.00", "000"])("价格 %s → priceNotPositive", (price) => {
    const form = validForm();
    form.set("price", price);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.price).toBe("priceNotPositive");
    }
  });

  // 数值很小的超长串："0"×30+"1" 数字上等于 1，金额正则放行——只有长度
  // 检查（未 trim 原值 > 20 字符）能拦下。
  it('价格 "0".repeat(30)+"1" → invalidPrice（长度检查）', () => {
    const form = validForm();
    form.set("price", "0".repeat(30) + "1");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.price).toBe("invalidPrice");
    }
  });

  // 首尾的控制字符不能因 trim 绕过："\t150" trim 后是合法金额。
  it.each([
    { label: "首部 TAB \\t150", price: "\t150" },
    { label: "尾部 LF 150\\n", price: "150\n" },
  ])("价格 $label → invalidPrice（控制字符检查用未 trim 原值）", ({ price }) => {
    const form = validForm();
    form.set("price", price);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.price).toBe("invalidPrice");
    }
  });
});

describe("parsePublishForm：不可见字符夹在文本中间与放行用例（#288）", () => {
  // 夹在文本中间的不可见 / 非法字符不会被 trim 去掉：中间的 U+FEFF 与
  // 开头的 BOM 不同，trim 救不了。
  it.each([
    { label: "中间 BOM Garden\\uFEFFtidy", value: "Garden\uFEFFtidy" },
    { label: "中间 RLO a\\u202Eb", value: "a\u202Eb" },
    { label: "中间 NEL a\\u0085b", value: "a\u0085b" },
    { label: "中间零宽空格 Garden\\u200Btidy", value: "Garden\u200Btidy" },
    { label: "中间 U+FFFD a\\uFFFDb（非法 UTF-8 解码后）", value: "a\uFFFDb" },
  ])("标题 $label → invalidCharacters，values 原样保留", ({ value }) => {
    const form = validForm();
    form.set("title", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.title).toBe("invalidCharacters");
      expect(result.values.title).toBe(value);
    }
  });

  // 防误伤：正常的中文、emoji、ZWJ 序列（👨‍👩‍👧）与夹在文本中间的
  // ZWNJ / ZWJ 放行（#227 上 sandcastle:decided 的决定）。
  it.each([
    { label: "中文与 emoji、ZWJ 序列", value: "花园修剪 \u{1F333} \u{1F468}\u200D\u{1F469}\u200D\u{1F467} 家庭" },
    { label: "中间 ZWNJ a\\u200Cb", value: "a\u200Cb" },
    { label: "中间 ZWJ a\\u200Db", value: "a\u200Db" },
  ])("描述 $label → ok: true", ({ value }) => {
    const form = validForm();
    form.set("description", value);
    expect(parsePublishForm(form).ok).toBe(true);
  });
});

describe("parsePublishForm：只剩不可见字符的标题 / 描述（#289）", () => {
  // 组合形态（多个零宽、零宽夹空白）也按 required：先剥再 trim 才能判出
  // 空。单独的 ZWNJ（U+200C）不在共用用例集里，这里补上。这些值剥掉不可
  // 见字符前都过不了「非空」这关，values 原样回填，不建单。
  it.each([
    { label: "单独 ZWNJ \\u200C", value: "\u200C" },
    { label: "单独 BOM \\uFEFF", value: "\uFEFF" },
    { label: "零宽组合 \\u200B\\u200D", value: "\u200B\u200D" },
    { label: "空白夹词连接符 \" \\u2060 \"", value: " \u2060 " },
    { label: "零宽空格夹空白 \\u200B \\u200B", value: "\u200B \u200B" },
  ])("标题只剩不可见字符（$label）→ required，values 原样保留", ({ value }) => {
    const form = validForm();
    form.set("title", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.title).toBe("required");
      expect(result.values.title).toBe(value);
    }
  });

  it.each([
    { label: "单独 ZWNJ \\u200C", value: "\u200C" },
    { label: "单独 BOM \\uFEFF", value: "\uFEFF" },
    { label: "零宽组合 \\u200B\\u200D", value: "\u200B\u200D" },
    { label: "空白夹词连接符 \" \\u2060 \"", value: " \u2060 " },
    { label: "零宽空格夹空白 \\u200B \\u200B", value: "\u200B \u200B" },
  ])("描述只剩不可见字符（$label）→ required，values 原样保留", ({ value }) => {
    const form = validForm();
    form.set("description", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.description).toBe("required");
      expect(result.values.description).toBe(value);
    }
  });
});

// #310（#308 评审事项，第 1 项 A + 决定 2a）：软连字符、不可见算符、
// 谚文填充、行 / 段分隔符一律 invalidCharacters——不加进判空剥离集，
// 只剩它们（如单独的 U+00AD）不按 required 处理；U+200C / U+200D 只有
// 前后都紧挨可见字符（夹在文本中间）才放行，开头 / 结尾 / 挨着空白、
// 挨着别的不可见字符一律拒绝。
describe("parsePublishForm：不可见格式字符与零宽连接符位置（#310）", () => {
  it.each([
    { label: "软连字符（单独）\\u00AD", value: "\u00AD" },
    { label: "软连字符夹中间 ab\\u00ADcd", value: "ab\u00ADcd" },
    { label: "不可见算符夹中间 a\\u2061b", value: "a\u2061b" },
    { label: "谚文填充夹中间 a\\u3164b", value: "a\u3164b" },
    { label: "行分隔符夹中间 a\\u2028b", value: "a\u2028b" },
    { label: "开头的 ZWJ \\u200Dabc", value: "\u200Dabc" },
    { label: "结尾的 ZWJ abc\\u200D", value: "abc\u200D" },
    { label: "挨着空白的 ZWJ a \\u200D b", value: "a \u200Db" },
    { label: "挨着 LRM 的 ZWJ a\\u200E\\u200Db", value: "a\u200E\u200Db" },
    { label: "开头的 ZWNJ \\u200Cabc", value: "\u200Cabc" },
  ])("标题 $label → invalidCharacters，values 原样保留", ({ value }) => {
    const form = validForm();
    form.set("title", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.title).toBe("invalidCharacters");
      expect(result.values.title).toBe(value);
    }
  });

  // 防误伤（#227 / #288 / #310 第 2 项 C 已定的放行项）：emoji ZWJ 序
  // 列、夹在文本中间的 ZWNJ / ZWJ，以及阿拉伯文 / 希伯来文混排需要的
  // LRM / RLM / ALM 夹在文本中间仍然放行。
  it.each([
    { label: "emoji ZWJ 序列", value: "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}" },
    { label: "中间 ZWNJ a\\u200Cb", value: "a\u200Cb" },
    { label: "中间 ZWJ a\\u200Db", value: "a\u200Db" },
    { label: "中间 LRM שלום\\u200Eabc", value: "שלום\u200Eabc" },
    { label: "中间 RLM a\\u200Fb", value: "a\u200Fb" },
    { label: "中间 ALM a\\u061Cb", value: "a\u061Cb" },
  ])("描述 $label → ok: true", ({ value }) => {
    const form = validForm();
    form.set("description", value);
    expect(parsePublishForm(form).ok).toBe(true);
  });
});

// #382：地址四个字段。street / suburb / city 与标题同一份严格文本判定
//（parseStrictText），postcode 在同一份判定之上另判 4 位 ASCII 数字 →
// invalidPostcode——core 的 normalizeJobAddress 在扣款前还会再校验，但它
// 抛的是普通 Error（路由映射不了、会变 500），core 会拒绝的输入表单层
// 必须全部先挡下（这里比 core 更严：不可见字符也拦）。
describe("parsePublishForm：地址四个字段（#382）", () => {
  // 表单字段名 → input.address 的键；文本三字段与 postcode 预期不同，
  // 矩阵里分开铺。
  const ADDRESS_PARTS = [
    ["addressStreet", "street"],
    ["addressSuburb", "suburb"],
    ["addressCity", "city"],
    ["addressPostcode", "postcode"],
  ] as const;
  const TEXT_PARTS = ADDRESS_PARTS.filter(([, part]) => part !== "postcode");

  function cross(
    parts: typeof ADDRESS_PARTS,
    cases: readonly { label: string; value: string }[],
  ) {
    return parts.flatMap(([field]) =>
      cases.map(({ label, value }) => ({ field, label, value })),
    );
  }

  function expectFieldError(field: string, value: string, code: string) {
    const form = validForm();
    form.set(field, value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[field as PublishField]).toBe(code);
    }
  }

  // 控制字符：单独的 TAB/LF/CR/VT/FF trim 后为空按 required；其余（单独
  // NUL/DEL 不是空白、夹在文本里的）→ invalidCharacters。四个字段一致。
  it.each(
    cross(ADDRESS_PARTS, controlChars).map((testCase) => ({
      ...testCase,
      code: testCase.value.trim() === "" ? "required" : "invalidCharacters",
    })),
  )("地址 $field 含控制字符（$label）→ $code", ({ field, value, code }) => {
    expectFieldError(field, value, code);
  });

  it.each(
    cross(ADDRESS_PARTS, emptyAndLong).map((testCase) => ({
      ...testCase,
      code: testCase.value.trim() === "" ? "required" : "tooLong",
    })),
  )("地址 $field（$label）→ $code", ({ field, value, code }) => {
    expectFieldError(field, value, code);
  });

  // #288 的不可见 / 双向字符，分组写法同标题：只剩不可见字符（label 以
  //「（单独）」结尾）按 required；夹在文本里的单独代理字符报
  // invalidCharacters；开头的 BOM 被 trim 当空白去掉（ok: true）不在两组。
  const invisibleOnlyRequired = invisibleAndBidi.filter(({ label }) =>
    label.endsWith("（单独）"),
  );
  const invisibleRejected = invisibleAndBidi.filter(
    ({ label }) => !label.endsWith("（单独）") && !label.includes("BOM"),
  );

  it.each(cross(ADDRESS_PARTS, invisibleOnlyRequired))(
    "地址 $field 只剩不可见字符（$label）→ required，values 原样保留",
    ({ field, value }) => {
      const form = validForm();
      form.set(field, value);
      const result = parsePublishForm(form);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field as PublishField]).toBe("required");
        expect(result.values[field as PublishField]).toBe(value);
      }
    },
  );

  it.each(cross(ADDRESS_PARTS, invisibleRejected))(
    "地址 $field（$label）→ invalidCharacters，values 原样保留",
    ({ field, value }) => {
      const form = validForm();
      form.set(field, value);
      const result = parsePublishForm(form);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field as PublishField]).toBe("invalidCharacters");
        expect(result.values[field as PublishField]).toBe(value.toWellFormed());
      }
    },
  );

  // 地址是自由文本（normalizeJobAddress 的约定：2/15 Queen St 的斜杠、
  // 反斜杠、@、非 ASCII 的 Ōtāhuhu 都合法）：文本三字段对近形字符 /
  // 斜杠 / 协议形态放行并逐字保留，防以后误加一刀切拦截；postcode 只认
  // 4 位 ASCII 数字，这些类别一律 invalidPostcode。
  const passOrPostcodeCategories = [
    { name: "非 ASCII 近形字符", cases: nonAsciiLookalikes },
    { name: "斜杠与反斜杠", cases: slashBackslash },
    { name: "协议与 @ 形态", cases: protocolAndAt },
    { name: "全角数字", cases: fullWidthDigits },
  ] as const;

  for (const { name, cases } of passOrPostcodeCategories) {
    it.each(
      cross(ADDRESS_PARTS, cases).map((testCase) => ({
        ...testCase,
        code: testCase.field === "addressPostcode" ? "invalidPostcode" : "ok",
      })),
    )(`地址 $field 是${name}（$label）→ $code`, ({ field, value, code }) => {
      if (code === "ok") {
        const form = validForm();
        form.set(field, value);
        const result = parsePublishForm(form);
        expect(result.ok).toBe(true);
        if (result.ok) {
          const part = TEXT_PARTS.find(([name_]) => name_ === field)![1];
          expect(result.input.address[part]).toBe(value);
        }
      } else {
        expectFieldError(field, value, code);
      }
    });
  }

  // 非字符串：FormData 里能原样传到服务端的只有 File / Blob，四个字段
  // 各传一次（数字、对象会被转成字符串，走上面的类别覆盖）。
  it.each(ADDRESS_PARTS.map(([field]) => field))(
    "$field 传 File → required，values 里是空串",
    (field) => {
      const form = validForm();
      form.set(field, new File(["x"], "oops.txt"));
      const result = parsePublishForm(form);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBe("required");
        expect(result.values[field]).toBe("");
      }
    },
  );

  it.each([
    { label: "含字母 12a4", postcode: "12a4" },
    { label: "只有 3 位 106", postcode: "106" },
    { label: "5 位 10624", postcode: "10624" },
    { label: "中间空格 10 62", postcode: "10 62" },
    { label: "带连字符 1-62", postcode: "1-62" },
  ])("postcode $label → invalidPostcode，values 原样保留", ({ postcode }) => {
    const form = validForm();
    form.set("addressPostcode", postcode);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.addressPostcode).toBe("invalidPostcode");
      expect(result.values.addressPostcode).toBe(postcode);
    }
  });
});

// #597：送货字段。规则与 Core 的 normalizeDeliveryFields 用同一组常量
//（PICKUP_REFERENCE 白名单、MAX_CARGO_SIZE_LENGTH、CARGO_WEIGHT_STRING
// 与重量上下限），错误码直接用 Core 的 deliveryFieldMissing /
// deliveryFieldInvalid；只在 categoryId 是 delivery（不 trim，与 Core 同
// 一口径）时读取。Core 在扣款前还会再 normalize 一遍，它拒绝的输入这里
// 必须先挡下。
describe("parsePublishForm：送货字段（#597）", () => {
  it("delivery 且 7 个字段齐全合法：ok: true，input.delivery 形状与 Core 输入一致", () => {
    const result = parsePublishForm(validDeliveryForm());
    expect(result).toEqual({
      ok: true,
      requiredEquipment: [],
      requiredCredentials: [],
      input: {
        title: "Garden tidy-up",
        description: "Mow the lawn and trim the edges.",
        price: 15000,
        categoryId: "delivery",
        requiredEquipment: [],
        requiredCredentials: [],
        address: {
          street: "1 Main St",
          suburb: "Ōtāhuhu",
          city: "Auckland",
          postcode: "1062",
        },
        delivery: {
          dropoff: {
            street: "128 Ponsonby Road",
            suburb: "Ponsonby",
            city: "Auckland",
            postcode: "1011",
          },
          pickupReference: "PM-48213",
          cargoSize: "12 lengths of 4.8 m timber",
          cargoWeightKg: 180,
        },
        timeWindow: {
          start: new Date("2027-01-14T20:00:00.000Z"),
          end: new Date("2027-01-14T22:00:00.000Z"),
        },
      },
    });
  });

  it("送货字段 trim 后入库：重量字符串转成 number", () => {
    const form = validDeliveryForm();
    form.set("dropoffStreet", "  128 Ponsonby Road  ");
    form.set("pickupReference", "  PM-48213  ");
    form.set("cargoSize", "  12 lengths of 4.8 m timber ");
    form.set("cargoWeightKg", " 180 ");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.delivery).toEqual({
        dropoff: {
          street: "128 Ponsonby Road",
          suburb: "Ponsonby",
          city: "Auckland",
          postcode: "1011",
        },
        pickupReference: "PM-48213",
        cargoSize: "12 lengths of 4.8 m timber",
        cargoWeightKg: 180,
      });
    }
  });

  it.each(DELIVERY_FIELDS)(
    "缺 $field（空串）→ deliveryFieldMissing，values 保留已填的送货字段",
    (field) => {
      const form = validDeliveryForm();
      form.set(field, "");
      const result = parsePublishForm(form);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBe("deliveryFieldMissing");
        // 失败时已填的送货字段原样保留，供表单回填。
        for (const other of DELIVERY_FIELDS) {
          expect(result.values[other]).toBe(
            other === field ? "" : DELIVERY_VALUES[other],
          );
        }
      }
    },
  );

  it("多个送货字段同时错：一次全部返回，不短路", () => {
    const form = validDeliveryForm();
    form.set("dropoffCity", "");
    form.set("cargoWeightKg", "0");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.dropoffCity).toBe("deliveryFieldMissing");
      expect(result.errors.cargoWeightKg).toBe("deliveryFieldInvalid");
    }
  });

  it("其他 Category 带了送货字段：不读、不报错、没有 input.delivery", () => {
    const form = validForm();
    for (const [field, value] of Object.entries(DELIVERY_VALUES)) {
      form.set(field, value);
    }
    // 带上非法值也一样不读（#12 的决定 7：非送货类传了不保存）。
    form.set("cargoWeightKg", "not a number");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect("delivery" in result.input).toBe(false);
    }
  });

  it("categoryId 是 ' delivery '（带空白）不读送货字段：与 Core 的未 trim 判断同一口径", () => {
    const form = validDeliveryForm();
    form.set("categoryId", " delivery ");
    // 不读送货字段：cargoWeightKg 留空也不报送货错误（category 本身的
    // 可用性由 Core 拒绝，不归这张票）。
    form.set("cargoWeightKg", "");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect("delivery" in result.input).toBe(false);
    }
  });

  it.each(DELIVERY_FIELDS)(
    "$field 传 File → deliveryFieldMissing，values 里是空串",
    (field) => {
      const form = validDeliveryForm();
      form.set(field, new File(["x"], "oops.txt"));
      const result = parsePublishForm(form);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBe("deliveryFieldMissing");
        expect(result.values[field]).toBe("");
      }
    },
  );
});

// #597：送货字段的逐字段校验抽成了纯函数（parseDeliveryFields），
// nonStrings 不能塞进 FormData（form.set 会把 42、["/"]、[uuid] 强转成
// 合法字符串，Symbol 直接抛 TypeError），全量直喂纯函数断言校验失败。
describe("parseDeliveryFields：非字符串直调（#597）", () => {
  const cases = nonStrings.flatMap((case_) =>
    DELIVERY_FIELDS.map((field) => ({
      field,
      label: case_.label,
      value: case_.value,
      code:
        case_.value === null || case_.value === undefined
          ? "deliveryFieldMissing"
          : "deliveryFieldInvalid",
    })),
  );

  it.each(cases)("$field 传 $label → $code", ({ field, value, code }) => {
    const result = parseDeliveryFields({
      ...DELIVERY_VALUES,
      [field]: value,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[field]).toBe(code);
    }
  });

  // #597 验收的变异缺口：删掉 cargoSize 的 isWellFormed 检查后其余用例
  // 仍全绿（孤立代理字符经 HTTP 表单会变 U+FFFD，直调才是原始代理），
  // 这条单独挡下。
  it("cargoSize 含孤立代理字符（a\\uD800b）→ deliveryFieldInvalid", () => {
    const result = parseDeliveryFields({
      ...DELIVERY_VALUES,
      cargoSize: "a\uD800b",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.cargoSize).toBe("deliveryFieldInvalid");
    }
  });
});

// #597：送货字段 × 恶意输入用例集（写法照地址四字段：字段 × 类别铺开、
// 预期码算进用例）。cargoSize 的零宽检查在 trim 前的原串上，控制字符
// 一律 deliveryFieldInvalid；其余字段可 trim 成空的控制字符
//（TAB/LF/CR/VT/FF）按缺失。
describe("parsePublishForm：送货字段 × 恶意输入用例集（#597）", () => {
  function cross(cases: readonly { label: string; value: string }[]) {
    return DELIVERY_FIELDS.flatMap((field) =>
      cases.map(({ label, value }) => ({ field, label, value })),
    );
  }

  function expectDeliveryError(
    field: DeliveryField,
    value: string,
    code: string,
  ) {
    const form = validDeliveryForm();
    form.set(field, value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[field]).toBe(code);
      // 恶意值原样回到 values（回填通道只收字符串；单独代理字符按
      // toWellFormed 后的形态，与地址字段的写法一致）。
      expect(result.values[field]).toBe(value.toWellFormed());
    }
  }

  it.each(
    cross(controlChars).map((testCase) => ({
      ...testCase,
      code:
        testCase.field === "cargoSize" || testCase.value.trim() !== ""
          ? "deliveryFieldInvalid"
          : "deliveryFieldMissing",
    })),
  )("送货 $field 含控制字符（$label）→ $code", ({ field, value, code }) => {
    expectDeliveryError(field, value, code);
  });

  it.each(
    cross(emptyAndLong).map((testCase) => ({
      ...testCase,
      code:
        testCase.value === "" ||
        (testCase.value.trim() === "" && testCase.field !== "cargoSize")
          ? "deliveryFieldMissing"
          : "deliveryFieldInvalid",
    })),
  )("送货 $field（$label）→ $code", ({ field, value, code }) => {
    expectDeliveryError(field, value, code);
  });

  // Pickup Reference 是 Core 白名单（#474 的 sandcastle:decided）：斜杠 /
  // 反斜杠、非 ASCII 近形字符都拦（只禁反斜杠拦不住 "//"）。
  it.each(
    slashBackslash.map(({ label, value }) => ({
      label,
      value,
      code: "deliveryFieldInvalid",
    })),
  )("pickupReference 是斜杠反斜杠（$label）→ $code", ({ value, code }) => {
    expectDeliveryError("pickupReference", value, code);
  });

  it.each(
    nonAsciiLookalikes.map(({ label, value }) => ({
      label,
      value,
      code: "deliveryFieldInvalid",
    })),
  )("pickupReference 是非 ASCII 近形字符（$label）→ $code", ({ value, code }) => {
    expectDeliveryError("pickupReference", value, code);
  });

  // #475 审查意见：货物尺寸在表单层也拒零宽 / 双向字符（校验查 trim 前
  // 的原串，开头的 U+FEFF 逃不过 trim 判空）与单独代理字符。
  it.each(
    invisibleAndBidi.map(({ label, value }) => ({
      label,
      value,
      code: "deliveryFieldInvalid",
    })),
  )("cargoSize 含不可见 / 双向字符（$label）→ $code", ({ value, code }) => {
    expectDeliveryError("cargoSize", value, code);
  });

  // #1767 部分后半：不可见格式字符与 tag 字符照 Core 的口径拒（表单层
  // 与 Core 同一份 INVISIBLE_FORMATTING_RE）。
  it.each(
    invisibleFormatting.map(({ label, value }) => ({
      label,
      value,
      code: "deliveryFieldInvalid",
    })),
  )("cargoSize 含不可见格式 / tag 字符（$label）→ $code", ({ value, code }) => {
    expectDeliveryError("cargoSize", value, code);
  });

  it.each([
    { label: "0（低于下限）", value: "0" },
    { label: "负数 -1", value: "-1" },
    { label: "小数 1.5", value: "1.5" },
    { label: "科学计数 1e3", value: "1e3" },
    { label: "超上限 10001", value: "10001" },
    { label: "非数字 abc", value: "abc" },
    { label: "全角数字 １８０", value: "１８０" },
  ])("cargoWeightKg 是 $label → deliveryFieldInvalid", ({ value }) => {
    expectDeliveryError("cargoWeightKg", value, "deliveryFieldInvalid");
  });

  it.each([
    { label: "下限 1", value: "1", expected: 1 },
    { label: "180", value: "180", expected: 180 },
    { label: "上限 10000", value: "10000", expected: 10_000 },
  ])("cargoWeightKg 是 $label：通过并转成 number", ({ value, expected }) => {
    const form = validDeliveryForm();
    form.set("cargoWeightKg", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.delivery?.cargoWeightKg).toBe(expected);
    }
  });

  it.each([
    { label: "英文尺寸 2 boxes", value: "2 boxes" },
    { label: "中文尺寸 两箱", value: "两箱" },
    { label: "混排 2 箱 + 1 pallet", value: "2 箱 + 1 pallet" },
  ])("cargoSize 是 $label：照常通过（非 ASCII 合法）", ({ value }) => {
    const form = validDeliveryForm();
    form.set("cargoSize", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.delivery?.cargoSize).toBe(value);
    }
  });

  // dropoff postcode 表单层的 POSTCODE 检查之前没有测试守着（#525 审查
  // 发现，#1436 补测试）：Core 的 normalizeDeliveryFields 用同一份常量兜底，但
  // 这些值要能过 parseStrictText、只在 POSTCODE 正则上失败——废掉
  // publish-form.ts 里的正则检查时这里必须变红。取值照 pickup postcode
  // 的用例（含字母 / 位数不对 / 空格 / 连字符）。
  it.each([
    { label: "含字母 12a4", value: "12a4" },
    { label: "只有 3 位 106", value: "106" },
    { label: "5 位 10624", value: "10624" },
    { label: "中间空格 10 62", value: "10 62" },
    { label: "带连字符 1-62", value: "1-62" },
  ])("dropoffPostcode 是 $label → deliveryFieldInvalid", ({ value }) => {
    expectDeliveryError("dropoffPostcode", value, "deliveryFieldInvalid");
  });
});

// #383：requiredEquipment 多选。值走 form.getAll 另一条通道（不进
// values），每项都必须是 EQUIPMENT_IDS 里的已知 id 且不重复——Core 的
// normalizeRequiredEquipment 遇到重复只会去重，验收要求的 400 只能在
// 表单层给；一项都不勾（FormData 里没有这个键）是合法输入，得到 []。
describe("parsePublishForm：requiredEquipment 多选（#383）", () => {
  it("勾 ute 和 trailer：input.requiredEquipment 值和顺序都对", () => {
    const form = validForm();
    form.append("requiredEquipment", "ute");
    form.append("requiredEquipment", "trailer");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.requiredEquipment).toEqual(["ute", "trailer"]);
      // 结果层带回同一份勾选值（ok 和失败都带），方便调用方回填。
      expect(result.requiredEquipment).toEqual(["ute", "trailer"]);
    }
  });

  it("一项都不勾：input.requiredEquipment 是 []（[] 传给 Core 会省略这个键）", () => {
    const result = parsePublishForm(validForm());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.requiredEquipment).toEqual([]);
    }
  });

  it.each([
    { label: "未知值 helicopter", value: "helicopter" },
    { label: "大写近形 CAR", value: "CAR" },
    { label: "带尾随空格的 \"ute \"", value: "ute " },
  ])("$label：errors.requiredEquipment = equipmentInvalid，勾选值带回", ({ value }) => {
    const form = validForm();
    form.append("requiredEquipment", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.requiredEquipment).toBe("equipmentInvalid");
      expect(result.requiredEquipment).toEqual([value]);
    }
  });

  it("未知值夹在两个合法值中间：不短路，照样 equipmentInvalid", () => {
    const form = validForm();
    form.append("requiredEquipment", "ute");
    form.append("requiredEquipment", "helicopter");
    form.append("requiredEquipment", "van");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.requiredEquipment).toBe("equipmentInvalid");
    }
  });

  it.each([
    { label: "同一项提交两次（ute, ute）", values: ["ute", "ute"] },
    { label: "合法值重复（car, ute, car）", values: ["car", "ute", "car"] },
  ])("$label：重复值 → equipmentInvalid（Core 只去重不拒绝，400 只在这层给）", ({ values }) => {
    const form = validForm();
    for (const value of values) {
      form.append("requiredEquipment", value);
    }
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.requiredEquipment).toBe("equipmentInvalid");
      expect(result.requiredEquipment).toEqual(values);
    }
  });

  it("File（非字符串条目）：equipmentInvalid，结果层不含 File", () => {
    const form = validForm();
    form.append("requiredEquipment", "ute");
    form.append("requiredEquipment", new File(["x"], "oops.txt"));
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.requiredEquipment).toBe("equipmentInvalid");
      // 回填通道只收字符串条目（File 复选不了任何框）。
      expect(result.requiredEquipment).toEqual(["ute"]);
    }
  });

  // 字符串类恶意输入：Equipment id 是白名单值，任何别的字符串（控制
  // 字符、斜杠 / 反斜杠、协议 / @、近形字符、空串 / 超长）都是未知值，
  // 一律 equipmentInvalid。每个类别一个 it.each（共用用例集的约定）。
  it.each(controlChars)(
    "requiredEquipment 是控制字符（$label）→ equipmentInvalid",
    ({ value }) => {
      expectEquipmentInvalid(value);
    },
  );

  it.each(slashBackslash)(
    "requiredEquipment 是斜杠 / 反斜杠（$label）→ equipmentInvalid",
    ({ value }) => {
      expectEquipmentInvalid(value);
    },
  );

  it.each(protocolAndAt)(
    "requiredEquipment 是协议 / @ 形态（$label）→ equipmentInvalid",
    ({ value }) => {
      expectEquipmentInvalid(value);
    },
  );

  it.each(nonAsciiLookalikes)(
    "requiredEquipment 是非 ASCII 近形字符（$label）→ equipmentInvalid",
    ({ value }) => {
      expectEquipmentInvalid(value);
    },
  );

  it.each(emptyAndLong)(
    "requiredEquipment 是空串 / 超长串（$label）→ equipmentInvalid",
    ({ value }) => {
      expectEquipmentInvalid(value);
    },
  );

  it.each(fullWidthDigits)(
    "requiredEquipment 是全角数字（$label）→ equipmentInvalid",
    ({ value }) => {
      expectEquipmentInvalid(value);
    },
  );

  // 单独代理字符进 FormData 时会被换成 U+FFFD，回填值不再等于原串，
  // 这一类只断言错误码。
  it.each(invisibleAndBidi)(
    "requiredEquipment 是不可见 / 双向控制字符（$label）→ equipmentInvalid",
    ({ value }) => {
      const form = validForm();
      form.append("requiredEquipment", value);
      const result = parsePublishForm(form);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.requiredEquipment).toBe("equipmentInvalid");
      }
    },
  );

  function expectEquipmentInvalid(value: string) {
    const form = validForm();
    form.append("requiredEquipment", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.requiredEquipment).toBe("equipmentInvalid");
      expect(result.requiredEquipment).toEqual([value]);
    }
  }
});

// #500：requiredCredentials 多选。表单层只判「是字符串且不重复」——
// 类型是否存在 / 启用、格式是否合法由 Core 在扣款前查库拒绝
//（credentialInvalid），表单层不查库、不做进程内缓存（Web 服务多实例）；
// 一项都不勾（FormData 里没有这个键）是合法输入，得到 []（传给 Core
// 会在 Job 上省略这个键）。
describe("parsePublishForm：requiredCredentials 多选（#500）", () => {
  it("勾 electrician 和 police-vetting：input.requiredCredentials 值和顺序都对", () => {
    const form = validForm();
    form.append("requiredCredentials", "electrician");
    form.append("requiredCredentials", "police-vetting");
    const result = parsePublishForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.requiredCredentials).toEqual([
        "electrician",
        "police-vetting",
      ]);
      // 结果层带回同一份勾选值（ok 和失败都带），方便调用方回填。
      expect(result.requiredCredentials).toEqual([
        "electrician",
        "police-vetting",
      ]);
    }
  });

  it("一项都不勾：input.requiredCredentials 是 []（[] 传给 Core 会省略这个键）", () => {
    const result = parsePublishForm(validForm());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.requiredCredentials).toEqual([]);
    }
  });

  it.each([
    { label: "同一项提交两次（electrician, electrician）", values: ["electrician", "electrician"] },
    {
      label: "合法值重复（electrician, police-vetting, electrician）",
      values: ["electrician", "police-vetting", "electrician"],
    },
  ])("$label：重复值 → credentialInvalid（表单层拒绝，Core 的 400 兜不住重复）", ({ values }) => {
    const form = validForm();
    for (const value of values) {
      form.append("requiredCredentials", value);
    }
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.requiredCredentials).toBe("credentialInvalid");
      expect(result.requiredCredentials).toEqual(values);
    }
  });

  it("File（非字符串条目）：credentialInvalid，结果层不含 File（不能悄悄当成一项都不选发布成功）", () => {
    const form = validForm();
    form.append("requiredCredentials", "electrician");
    form.append("requiredCredentials", new File(["x"], "oops.txt"));
    const result = parsePublishForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.requiredCredentials).toBe("credentialInvalid");
      // 回填通道只收字符串条目（File 复选不了任何框）。
      expect(result.requiredCredentials).toEqual(["electrician"]);
    }
  });

  // 字符串类恶意输入：表单层不查白名单（类型存在 / 启用只交给 Core 查库
  // 判断），这里只保证不崩、原样带给 Core——最终 400 的断言在
  // app/routes/requester.jobs.new.test.ts。每个类别一个 it.each（共用
  // 用例集的约定）。
  it.each(controlChars)(
    "requiredCredentials 是控制字符（$label）→ 表单层放行（Core 拒）",
    ({ value }) => {
      expectPassesToCore(value);
    },
  );

  it.each(slashBackslash)(
    "requiredCredentials 是斜杠 / 反斜杠（$label）→ 表单层放行（Core 拒）",
    ({ value }) => {
      expectPassesToCore(value);
    },
  );

  it.each(protocolAndAt)(
    "requiredCredentials 是协议 / @ 形态（$label）→ 表单层放行（Core 拒）",
    ({ value }) => {
      expectPassesToCore(value);
    },
  );

  it.each(nonAsciiLookalikes)(
    "requiredCredentials 是非 ASCII 近形字符（$label）→ 表单层放行（Core 拒）",
    ({ value }) => {
      expectPassesToCore(value);
    },
  );

  it.each(emptyAndLong)(
    "requiredCredentials 是空串 / 超长串（$label）→ 表单层放行（Core 拒）",
    ({ value }) => {
      expectPassesToCore(value);
    },
  );

  // 单独代理字符进 FormData 时会被换成 U+FFFD，不比对回填值与原串。
  it.each(invisibleAndBidi)(
    "requiredCredentials 是不可见 / 双向控制字符（$label）→ 表单层放行（Core 拒）",
    ({ value }) => {
      const form = validForm();
      form.append("requiredCredentials", value);
      const result = parsePublishForm(form);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.input.requiredCredentials).toHaveLength(1);
      }
    },
  );

  function expectPassesToCore(value: string) {
    const form = validForm();
    form.append("requiredCredentials", value);
    const result = parsePublishForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.requiredCredentials).toEqual([value]);
      expect(result.requiredCredentials).toEqual([value]);
    }
  }
});

describe("parsePublishForm：submissionToken（#1433）", () => {
  const TOKEN = "01234567-89ab-cdef-0123-456789abcdef";

  it("合法小写 UUID → ok，出现在 input.submissionToken", () => {
    const form = validForm();
    form.set("submissionToken", TOKEN);
    const result = parsePublishForm(form);
    if (result.ok) {
      expect(result.input.submissionToken).toBe(TOKEN);
    } else {
      expect.unreachable(`合法令牌应通过：${JSON.stringify(result.errors)}`);
    }
  });

  it("缺失 → ok，input 里没有 submissionToken 键（不去重）", () => {
    const result = parsePublishForm(validForm());
    if (result.ok) {
      expect("submissionToken" in result.input).toBe(false);
    } else {
      expect.unreachable(`缺失令牌应通过：${JSON.stringify(result.errors)}`);
    }
  });

  function expectInvalid(form: FormData) {
    const result = parsePublishForm(form);
    if (!result.ok) {
      expect(result.errors.submissionToken).toBe("invalidSubmissionToken");
    } else {
      expect.unreachable("非法令牌应返回 ok: false");
    }
  }

  it.each([
    { label: "空串", value: "" },
    { label: "只有空白", value: "   " },
    { label: "大写 UUID", value: TOKEN.toUpperCase() },
  ])("$label → invalidSubmissionToken", ({ value }) => {
    const form = validForm();
    form.set("submissionToken", value);
    expectInvalid(form);
  });

  it("两个值 → invalidSubmissionToken", () => {
    const form = validForm();
    form.append("submissionToken", TOKEN);
    form.append("submissionToken", TOKEN);
    expectInvalid(form);
  });

  it("Blob → invalidSubmissionToken", () => {
    const form = validForm();
    form.set("submissionToken", new Blob([TOKEN]));
    expectInvalid(form);
  });
});

describe("parsePublishForm：onBehalfOf（#1434）", () => {
  const ORG_ID = "01234567-89ab-cdef-0123-456789abcdef";
  const TOKEN = "9f8a7b6c-5d4e-3f2a-1b0c-9d8e7f6a5b4c";

  /** 带 onBehalfOf（及可选令牌）的表单。 */
  function formWithOrg(org: string, token?: string): FormData {
    const form = validForm();
    form.set("onBehalfOf", org);
    if (token !== undefined) {
      form.set("submissionToken", token);
    }
    return form;
  }

  it("合法小写 UUID + 令牌 → ok，出现在 input.onBehalfOf", () => {
    const result = parsePublishForm(formWithOrg(ORG_ID, TOKEN));
    if (result.ok) {
      expect(result.input.onBehalfOf).toBe(ORG_ID);
    } else {
      expect.unreachable(`合法名义应通过：${JSON.stringify(result.errors)}`);
    }
  });

  it("缺失 → ok，input 里没有 onBehalfOf 键（个人发布）", () => {
    const result = parsePublishForm(validForm());
    if (result.ok) {
      expect("onBehalfOf" in result.input).toBe(false);
    } else {
      expect.unreachable(`缺失名义应通过：${JSON.stringify(result.errors)}`);
    }
  });

  it("空串 → ok，input 里没有 onBehalfOf 键（「以个人名义」选项的值）", () => {
    const result = parsePublishForm(formWithOrg("", TOKEN));
    if (result.ok) {
      expect("onBehalfOf" in result.input).toBe(false);
    } else {
      expect.unreachable(`空串名义应通过：${JSON.stringify(result.errors)}`);
    }
  });

  it("带 onBehalfOf 但缺 submissionToken → invalidOnBehalfOf（Organization 名义必须带令牌）", () => {
    const result = parsePublishForm(formWithOrg(ORG_ID));
    if (result.ok) {
      expect.unreachable("缺令牌的 Organization 名义应返回 ok: false");
    } else {
      expect(result.errors.onBehalfOf).toBe("invalidOnBehalfOf");
    }
  });

  it("带 onBehalfOf、令牌非法 → invalidSubmissionToken（令牌自己的错误位）", () => {
    const result = parsePublishForm(formWithOrg(ORG_ID, "not-a-token"));
    if (result.ok) {
      expect.unreachable("非法令牌应返回 ok: false");
    } else {
      expect(result.errors.submissionToken).toBe("invalidSubmissionToken");
    }
  });

  function expectInvalid(form: FormData) {
    const result = parsePublishForm(form);
    if (!result.ok) {
      expect(result.errors.onBehalfOf).toBe("invalidOnBehalfOf");
    } else {
      expect.unreachable("非法名义应返回 ok: false");
    }
  }

  it.each(controlChars)(
    "控制字符 $label → invalidOnBehalfOf",
    ({ value }) => expectInvalid(formWithOrg(value, TOKEN)),
  );

  it.each(slashBackslash)(
    "斜杠 / 反斜杠 $label → invalidOnBehalfOf",
    ({ value }) => expectInvalid(formWithOrg(value, TOKEN)),
  );

  it.each(protocolAndAt)(
    "协议与 @ $label → invalidOnBehalfOf",
    ({ value }) => expectInvalid(formWithOrg(value, TOKEN)),
  );

  it.each(nonAsciiLookalikes)(
    "非 ASCII 近形 $label → invalidOnBehalfOf",
    ({ value }) => expectInvalid(formWithOrg(value, TOKEN)),
  );

  it.each(emptyAndLong.filter(({ label }) => !label.includes("空") && !label.includes("空白")))(
    "空串/超长之外的超长串 $label → invalidOnBehalfOf",
    ({ value }) => expectInvalid(formWithOrg(value, TOKEN)),
  );

  it.each([
    { label: "大写 UUID", value: ORG_ID.toUpperCase() },
    { label: "非 UUID 普通串", value: "org-1" },
  ])("$label → invalidOnBehalfOf", ({ value }) => {
    expectInvalid(formWithOrg(value, TOKEN));
  });

  it("两个值 → invalidOnBehalfOf", () => {
    const form = validForm();
    form.append("onBehalfOf", ORG_ID);
    form.append("onBehalfOf", ORG_ID);
    expectInvalid(form);
  });

  it("Blob → invalidOnBehalfOf", () => {
    const form = validForm();
    form.set("onBehalfOf", new Blob([ORG_ID]));
    expectInvalid(form);
  });

  it("非法值不回显：失败时 values.onBehalfOf 保留原样输入供回填，但界面用受控 state（路由层测试覆盖）", () => {
    const form = formWithOrg("not-an-org", TOKEN);
    form.set("title", "");
    const result = parsePublishForm(form);
    if (!result.ok) {
      expect(result.values.onBehalfOf).toBe("not-an-org");
    } else {
      expect.unreachable("应返回 ok: false");
    }
  });
});
