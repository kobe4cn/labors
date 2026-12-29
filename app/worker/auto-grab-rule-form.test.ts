// Auto-Grab Rule 表单解析（#1906）的单测：每条校验一个 describe，各有
// 只违反这一条的用例（删掉对应检查就会变红）。恶意输入复用
// app/test/malicious-inputs.ts（不再抄用例）：本票票面指定
// controlChars、slashBackslash、nonAsciiLookalikes、fullWidthDigits、
// emptyAndLong、nonStrings 六类；nonStrings 塞不进 FormData，照
// sms-preferences-form.test.ts 用 File 条目和同名字段提交两次模拟。
// 时间字段另补全角冒号（用例集里没有）。ctx.config 一律走参数：另有一
// 组改过的 config 证明读的不是写死的 DEFAULT_AUTO_GRAB_CONFIG。
import { describe, expect, it } from "vitest";

import { DEFAULT_AUTO_GRAB_CONFIG } from "../core/ports/open-phase";
import { MAX_JOB_PRICE_CENTS } from "../core/money";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  nonAsciiLookalikes,
  slashBackslash,
} from "../test/malicious-inputs";
import { parseAutoGrabRuleForm } from "./auto-grab-rule-form";
import type { AutoGrabRuleFormContext } from "./auto-grab-rule-form";
import type { AutoGrabRule } from "../core/ports/worker-profile";

/** Worker 已获资格的 Category 集合（测试用，"roofing" 存在但没资格）。 */
const QUALIFIED = new Set(["plumbing", "cleaning", "gardening"]);
const DEFAULT_CTX = { config: DEFAULT_AUTO_GRAB_CONFIG, qualifiedCategoryIds: QUALIFIED };

/** 与页面真实提交同形：所有字段都提交（多选逐条 append）。 */
function validForm(): FormData {
  const form = new FormData();
  form.append("categoryIds", "plumbing");
  form.set("areaMode", "serviceArea");
  form.set("minPrice", "25");
  form.set("slotMode", "custom");
  form.append("days", "1");
  form.append("days", "2");
  form.set("startTime", "08:00");
  form.set("endTime", "18:00");
  form.set("dailyCap", "3");
  form.set("minIntervalMinutes", "60");
  return form;
}

/** 库里已有的一条规则（跟随模式取时段原值用的 previous）。 */
function previousRule(): AutoGrabRule {
  return {
    workerId: "worker-1",
    categoryIds: ["plumbing"],
    areaMode: "serviceArea",
    minPriceCents: 2500,
    days: [0, 6],
    startTime: "06:30",
    endTime: "12:00",
    dailyCap: 3,
    minIntervalMinutes: 60,
    enabled: true,
    slotMode: "custom",
  };
}

function parse(form: FormData, ctx: AutoGrabRuleFormContext = DEFAULT_CTX) {
  return parseAutoGrabRuleForm(form, ctx);
}

/** 断言失败且错误挂在指定字段上，返回该错误码供逐条断言。 */
function expectErrorOn(form: FormData, field: string, ctx = DEFAULT_CTX) {
  const result = parse(form, ctx);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.errors[field as keyof typeof result.errors]).toBeDefined();
  }
  return result;
}

describe("parseAutoGrabRuleForm：合法输入", () => {
  it("serviceArea 全字段合法：rule 不带 maxDistanceKm 键（decided 4）", () => {
    const result = parse(validForm());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rule).toStrictEqual({
        categoryIds: ["plumbing"],
        areaMode: "serviceArea",
        minPriceCents: 2500,
        days: [1, 2],
        startTime: "08:00",
        endTime: "18:00",
        dailyCap: 3,
        minIntervalMinutes: 60,
        // slotMode 显式进结果（#3114）：仓储不传会新建写 custom，切不回跟随。
        slotMode: "custom",
      });
      expect(Object.keys(result.rule)).not.toContain("maxDistanceKm");
    }
  });

  it("maxDistance + 距离 200：rule 带 maxDistanceKm", () => {
    const form = validForm();
    form.set("areaMode", "maxDistance");
    form.set("maxDistanceKm", "200");
    const result = parse(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rule.maxDistanceKm).toBe(200);
      expect(result.rule.areaMode).toBe("maxDistance");
    }
  });

  it("边界：dailyCap 等于平台上限、minInterval 等于平台最低且等于 1440、minPrice 0", () => {
    const form = validForm();
    form.set("dailyCap", "3"); // = DEFAULT_AUTO_GRAB_CONFIG.dailyCap
    form.set("minIntervalMinutes", "1440");
    form.set("minPrice", "0");
    form.set("days", "0");
    form.append("days", "6");
    const result = parse(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rule.dailyCap).toBe(3);
      expect(result.rule.minIntervalMinutes).toBe(1440);
      expect(result.rule.minPriceCents).toBe(0);
      expect(result.rule.days).toEqual([0, 6]);
    }
  });

  it("minPrice 两位小数 25.50：2550 分", () => {
    const form = validForm();
    form.set("minPrice", "25.50");
    const result = parse(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rule.minPriceCents).toBe(2550);
    }
  });

  it("多个合格 category：按提交顺序保留", () => {
    const form = validForm();
    form.delete("categoryIds");
    form.append("categoryIds", "gardening");
    form.append("categoryIds", "cleaning");
    form.append("categoryIds", "plumbing");
    const result = parse(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rule.categoryIds).toEqual(["gardening", "cleaning", "plumbing"]);
    }
  });
});

describe("parseAutoGrabRuleForm：slotMode 时段模式（#3114）", () => {
  it("availability：days 与起止时间缺键不报错，规则里写默认时段（周一至五 09:00–17:00）", () => {
    const form = new FormData();
    form.append("categoryIds", "plumbing");
    form.set("areaMode", "serviceArea");
    form.set("minPrice", "25");
    form.set("slotMode", "availability");
    form.set("dailyCap", "3");
    form.set("minIntervalMinutes", "60");
    const result = parse(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rule).toStrictEqual({
        categoryIds: ["plumbing"],
        areaMode: "serviceArea",
        minPriceCents: 2500,
        days: [1, 2, 3, 4, 5],
        startTime: "09:00",
        endTime: "17:00",
        dailyCap: 3,
        minIntervalMinutes: 60,
        slotMode: "availability",
      });
    }
  });

  it("availability：自定义时段填非法值（开始晚于结束、days 越界）也通过，规则里不带表单的值", () => {
    const form = validForm();
    form.set("slotMode", "availability");
    form.delete("days");
    form.append("days", "9");
    form.set("startTime", "18:00");
    form.set("endTime", "08:00");
    const result = parse(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rule.days).toEqual([1, 2, 3, 4, 5]);
      expect(result.rule.startTime).toBe("09:00");
      expect(result.rule.endTime).toBe("17:00");
      expect(result.rule.slotMode).toBe("availability");
    }
  });

  it("availability + previous：days / startTime / endTime 取规则原值（切回 custom 能还原）", () => {
    const form = validForm();
    form.set("slotMode", "availability");
    const result = parse(form, { ...DEFAULT_CTX, previous: previousRule() });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rule.days).toEqual([0, 6]);
      expect(result.rule.startTime).toBe("06:30");
      expect(result.rule.endTime).toBe("12:00");
      expect(result.rule.slotMode).toBe("availability");
    }
  });

  it("availability：categoryIds、dailyCap 等其余字段的校验照旧生效", () => {
    const form = validForm();
    form.set("slotMode", "availability");
    form.set("dailyCap", "99");
    const result = expectErrorOn(form, "dailyCap");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.slotMode).toBeUndefined();
    }
  });

  it("缺 slotMode：invalid（页面 radio 总是提交；跳过时段校验只给显式选「跟随」的表单）", () => {
    const form = validForm();
    form.delete("slotMode");
    const result = expectErrorOn(form, "slotMode");
    if (!result.ok) {
      // days / 时段照 custom 路径解析：合法输入下没有别的错。
      expect(Object.keys(result.errors)).toEqual(["slotMode"]);
    }
  });

  it.each(["Custom", "availability ", "0", "custom availability", "跟随"])(
    "slotMode %s（枚举外值）：invalid",
    (value) => {
      const form = validForm();
      form.set("slotMode", value);
      expectErrorOn(form, "slotMode");
    },
  );

  it("availability 的 400 回填 values：slotMode 与生效时段（默认值）一起回填", () => {
    const form = validForm();
    form.set("slotMode", "availability");
    form.append("categoryIds", "roofing"); // notQualified，整体失败
    const result = parse(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.values.slotMode).toBe("availability");
      expect(result.values.days).toEqual(["1", "2", "3", "4", "5"]);
      expect(result.values.startTime).toBe("09:00");
      expect(result.values.endTime).toBe("17:00");
    }
  });

  it("availability 的 400 回填 values + previous：回填规则原值", () => {
    const form = validForm();
    form.set("slotMode", "availability");
    form.append("categoryIds", "roofing");
    const result = parse(form, { ...DEFAULT_CTX, previous: previousRule() });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.values.slotMode).toBe("availability");
      expect(result.values.days).toEqual(["0", "6"]);
      expect(result.values.startTime).toBe("06:30");
      expect(result.values.endTime).toBe("12:00");
    }
  });
});

describe("parseAutoGrabRuleForm：改过的 config（读参数，不是写死常量）", () => {
  const CONFIG = {
    manualGrabMinutes: 2,
    dailyCap: 5,
    minIntervalMinutes: 30,
    minReliability: 60,
  };
  const ctx = { config: CONFIG, qualifiedCategoryIds: QUALIFIED };

  it("dailyCap 5 = 改过的上限：通过（默认 config 下是 aboveCap）", () => {
    const form = validForm();
    form.set("dailyCap", "5");
    expect(parse(form, ctx).ok).toBe(true);
    expectErrorOn(form, "dailyCap");
  });

  it("minInterval 30 = 改过的最低值：通过（默认 config 下是 belowMin）", () => {
    const form = validForm();
    form.set("minIntervalMinutes", "30");
    expect(parse(form, ctx).ok).toBe(true);
    expectErrorOn(form, "minIntervalMinutes");
  });
});

describe("parseAutoGrabRuleForm：dailyCap 每天上限", () => {
  it("上限 +1（4 > 平台上限 3）：aboveCap", () => {
    const form = validForm();
    form.set("dailyCap", "4");
    const result = expectErrorOn(form, "dailyCap");
    if (!result.ok) {
      expect(result.errors.dailyCap).toBe("aboveCap");
      expect(result.values.dailyCap).toBe("4");
    }
  });

  it("0：outOfRange（本票 decided 1，上限为 0 的规则没意义）", () => {
    const form = validForm();
    form.set("dailyCap", "0");
    const result = expectErrorOn(form, "dailyCap");
    if (!result.ok) {
      expect(result.errors.dailyCap).toBe("outOfRange");
    }
  });

  it("下界 1：通过", () => {
    const form = validForm();
    form.set("dailyCap", "1");
    const result = parse(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rule.dailyCap).toBe(1);
    }
  });

  it.each(["1.5", "1e2", " 3", "１", "99999999999999999999999999"])(
    "非整数形态 %s：invalid（超长串不转成不精确的数）",
    (value) => {
      const form = validForm();
      form.set("dailyCap", value);
      const result = expectErrorOn(form, "dailyCap");
      if (!result.ok) {
        expect(result.errors.dailyCap).toBe("invalid");
      }
    },
  );

  it("-1：outOfRange（负整数与 0 同码，页面按「1 到平台上限」提示，#3310）", () => {
    const form = validForm();
    form.set("dailyCap", "-1");
    const result = expectErrorOn(form, "dailyCap");
    if (!result.ok) {
      expect(result.errors.dailyCap).toBe("outOfRange");
      // 400 回填用户输入。
      expect(result.values.dailyCap).toBe("-1");
    }
  });
});

describe("parseAutoGrabRuleForm：minIntervalMinutes 两单最小间隔", () => {
  it("平台最低 -1（59 < 60）：belowMin", () => {
    const form = validForm();
    form.set("minIntervalMinutes", "59");
    const result = expectErrorOn(form, "minIntervalMinutes");
    if (!result.ok) {
      expect(result.errors.minIntervalMinutes).toBe("belowMin");
      expect(result.values.minIntervalMinutes).toBe("59");
    }
  });

  it("1440：通过（decided 2 的上界）", () => {
    const form = validForm();
    form.set("minIntervalMinutes", "1440");
    expect(parse(form).ok).toBe(true);
  });

  it("1441：outOfRange", () => {
    const form = validForm();
    form.set("minIntervalMinutes", "1441");
    const result = expectErrorOn(form, "minIntervalMinutes");
    if (!result.ok) {
      expect(result.errors.minIntervalMinutes).toBe("outOfRange");
    }
  });

  it.each(["1.5", "abc", "１", " ", "-5"])("非整数形态 %s：invalid", (value) => {
    const form = validForm();
    form.set("minIntervalMinutes", value);
    const result = expectErrorOn(form, "minIntervalMinutes");
    if (!result.ok) {
      expect(result.errors.minIntervalMinutes).toBe("invalid");
    }
  });
});

describe("parseAutoGrabRuleForm：categoryIds 已获资格", () => {
  it("一个合格 id：通过", () => {
    const form = validForm();
    form.delete("categoryIds");
    form.append("categoryIds", "cleaning");
    expect(parse(form).ok).toBe(true);
  });

  it("存在但没资格的 id（roofing）：notQualified", () => {
    const form = validForm();
    form.delete("categoryIds");
    form.append("categoryIds", "roofing");
    const result = expectErrorOn(form, "categoryIds");
    if (!result.ok) {
      expect(result.errors.categoryIds).toBe("notQualified");
    }
  });

  it("不存在的 id：同样 notQualified（只拿到资格集合，区分不出，decided 5）", () => {
    const form = validForm();
    form.delete("categoryIds");
    form.append("categoryIds", "does-not-exist");
    const result = expectErrorOn(form, "categoryIds");
    if (!result.ok) {
      expect(result.errors.categoryIds).toBe("notQualified");
    }
  });

  it("合格与没资格混合：notQualified", () => {
    const form = validForm();
    form.delete("categoryIds");
    form.append("categoryIds", "plumbing");
    form.append("categoryIds", "roofing");
    const result = expectErrorOn(form, "categoryIds");
    if (!result.ok) {
      expect(result.errors.categoryIds).toBe("notQualified");
    }
  });

  it("一个都不选：invalid（decided 3，空规则等于没开）", () => {
    const form = validForm();
    form.delete("categoryIds");
    const result = expectErrorOn(form, "categoryIds");
    if (!result.ok) {
      expect(result.errors.categoryIds).toBe("invalid");
    }
  });

  it("同一合格 id 提交两次：invalid", () => {
    const form = validForm();
    form.delete("categoryIds");
    form.append("categoryIds", "plumbing");
    form.append("categoryIds", "plumbing");
    const result = expectErrorOn(form, "categoryIds");
    if (!result.ok) {
      expect(result.errors.categoryIds).toBe("invalid");
    }
  });

  it("File 条目：invalid", () => {
    const form = validForm();
    form.delete("categoryIds");
    form.append("categoryIds", new File(["x"], "oops.txt"));
    const result = expectErrorOn(form, "categoryIds");
    if (!result.ok) {
      expect(result.errors.categoryIds).toBe("invalid");
      expect(result.values.categoryIds).toEqual([]);
    }
  });
});

describe("parseAutoGrabRuleForm：startTime / endTime 时段", () => {
  it("边界 00:00–23:59 合法", () => {
    const form = validForm();
    form.set("startTime", "00:00");
    form.set("endTime", "23:59");
    const result = parse(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rule.startTime).toBe("00:00");
      expect(result.rule.endTime).toBe("23:59");
    }
  });

  it("开始等于结束：startNotBeforeEnd 挂在 endTime", () => {
    const form = validForm();
    form.set("startTime", "08:00");
    form.set("endTime", "08:00");
    const result = expectErrorOn(form, "endTime");
    if (!result.ok) {
      expect(result.errors.endTime).toBe("startNotBeforeEnd");
      expect(result.errors.startTime).toBeUndefined();
      expect(result.values.endTime).toBe("08:00");
    }
  });

  it("跨午夜（22:00 → 07:00）：startNotBeforeEnd（时段不跨午夜）", () => {
    const form = validForm();
    form.set("startTime", "22:00");
    form.set("endTime", "07:00");
    const result = expectErrorOn(form, "endTime");
    if (!result.ok) {
      expect(result.errors.endTime).toBe("startNotBeforeEnd");
    }
  });

  it.each(["8:00", "24:00", "07:5", "07:05:00", "22：00", "１０:00"])(
    "时刻格式 %s：invalid",
    (value) => {
      const form = validForm();
      form.set("startTime", value);
      const result = expectErrorOn(form, "startTime");
      if (!result.ok) {
        expect(result.errors.startTime).toBe("invalid");
        expect(result.values.startTime).toBe(value);
      }
    },
  );
});

describe("parseAutoGrabRuleForm：minPrice 最低价格", () => {
  it("-1：negative", () => {
    const form = validForm();
    form.set("minPrice", "-1");
    const result = expectErrorOn(form, "minPrice");
    if (!result.ok) {
      expect(result.errors.minPrice).toBe("negative");
      expect(result.values.minPrice).toBe("-1");
    }
  });

  it("-0.01：negative", () => {
    const form = validForm();
    form.set("minPrice", "-0.01");
    const result = expectErrorOn(form, "minPrice");
    if (!result.ok) {
      expect(result.errors.minPrice).toBe("negative");
    }
  });

  it.each(["-abc", "-1.234"])("%s：去掉 - 也不是合法金额，落 invalid 不是 negative", (value) => {
    const form = validForm();
    form.set("minPrice", value);
    const result = expectErrorOn(form, "minPrice");
    if (!result.ok) {
      expect(result.errors.minPrice).toBe("invalid");
    }
  });

  it("等于 MAX_JOB_PRICE_CENTS（1000000 元）：通过", () => {
    const form = validForm();
    form.set("minPrice", "1000000");
    const result = parse(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rule.minPriceCents).toBe(MAX_JOB_PRICE_CENTS);
    }
  });

  it("超过 MAX_JOB_PRICE_CENTS（1000000.01 元）：outOfRange", () => {
    const form = validForm();
    form.set("minPrice", "1000000.01");
    const result = expectErrorOn(form, "minPrice");
    if (!result.ok) {
      expect(result.errors.minPrice).toBe("outOfRange");
    }
  });

  it.each(["abc", "1.5.5", "1,000", "１０", " 25"])("金额格式 %s：invalid", (value) => {
    const form = validForm();
    form.set("minPrice", value);
    const result = expectErrorOn(form, "minPrice");
    if (!result.ok) {
      expect(result.errors.minPrice).toBe("invalid");
    }
  });
});

describe("parseAutoGrabRuleForm：days 星期多选", () => {
  it("07：invalid（只认单个数字 0–6）", () => {
    const form = validForm();
    form.delete("days");
    form.append("days", "07");
    const result = expectErrorOn(form, "days");
    if (!result.ok) {
      expect(result.errors.days).toBe("invalid");
    }
  });

  it("7：invalid", () => {
    const form = validForm();
    form.delete("days");
    form.append("days", "7");
    const result = expectErrorOn(form, "days");
    if (!result.ok) {
      expect(result.errors.days).toBe("invalid");
    }
  });

  it("全角数字 １：invalid", () => {
    const form = validForm();
    form.delete("days");
    form.append("days", "１");
    const result = expectErrorOn(form, "days");
    if (!result.ok) {
      expect(result.errors.days).toBe("invalid");
    }
  });

  it("一天都不选：invalid（至少一天）", () => {
    const form = validForm();
    form.delete("days");
    const result = expectErrorOn(form, "days");
    if (!result.ok) {
      expect(result.errors.days).toBe("invalid");
    }
  });

  it("同一天提交两次：invalid（不重复）", () => {
    const form = validForm();
    form.delete("days");
    form.append("days", "1");
    form.append("days", "1");
    const result = expectErrorOn(form, "days");
    if (!result.ok) {
      expect(result.errors.days).toBe("invalid");
    }
  });

  it("File 条目：invalid", () => {
    const form = validForm();
    form.delete("days");
    form.append("days", new File(["x"], "oops.txt"));
    const result = expectErrorOn(form, "days");
    if (!result.ok) {
      expect(result.errors.days).toBe("invalid");
      expect(result.values.days).toEqual([]);
    }
  });
});

describe("parseAutoGrabRuleForm：areaMode 地区方式", () => {
  it.each(["distance", "", "ServiceArea", "service_area"])(
    "%s：invalid（只能是 serviceArea / maxDistance）",
    (value) => {
      const form = validForm();
      form.set("areaMode", value);
      const result = expectErrorOn(form, "areaMode");
      if (!result.ok) {
        expect(result.errors.areaMode).toBe("invalid");
      }
    },
  );

  it.each(["150", "1.5", "abc"])(
    "serviceArea 时提交距离 %s：忽略，通过且不带 maxDistanceKm（decided 4）",
    (value) => {
      const form = validForm();
      form.set("maxDistanceKm", value);
      const result = parse(form);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(Object.keys(result.rule)).not.toContain("maxDistanceKm");
      }
    },
  );
});

describe("parseAutoGrabRuleForm：maxDistanceKm 最大距离（maxDistance 模式）", () => {
  function maxDistanceForm(): FormData {
    const form = validForm();
    form.set("areaMode", "maxDistance");
    return form;
  }

  it("下界 1 与上界 200：通过", () => {
    for (const value of ["1", "200"]) {
      const form = maxDistanceForm();
      form.set("maxDistanceKm", value);
      const result = parse(form);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.rule.maxDistanceKm).toBe(Number(value));
      }
    }
  });

  it.each(["0", "201"])("%s：outOfRange", (value) => {
    const form = maxDistanceForm();
    form.set("maxDistanceKm", value);
    const result = expectErrorOn(form, "maxDistanceKm");
    if (!result.ok) {
      expect(result.errors.maxDistanceKm).toBe("outOfRange");
      expect(result.values.maxDistanceKm).toBe(value);
    }
  });

  it("1.5：invalid（列是 integer，小数不收）", () => {
    const form = maxDistanceForm();
    form.set("maxDistanceKm", "1.5");
    const result = expectErrorOn(form, "maxDistanceKm");
    if (!result.ok) {
      expect(result.errors.maxDistanceKm).toBe("invalid");
    }
  });

  it("缺键：invalid", () => {
    const form = maxDistanceForm();
    form.delete("maxDistanceKm");
    const result = expectErrorOn(form, "maxDistanceKm");
    if (!result.ok) {
      expect(result.errors.maxDistanceKm).toBe("invalid");
    }
  });

  it.each(["-5", "１００"])("%s：invalid", (value) => {
    const form = maxDistanceForm();
    form.set("maxDistanceKm", value);
    const result = expectErrorOn(form, "maxDistanceKm");
    if (!result.ok) {
      expect(result.errors.maxDistanceKm).toBe("invalid");
    }
  });
});

describe("parseAutoGrabRuleForm：回填 values", () => {
  it("失败时逐字段回填用户填的值（多选回填字符串条目）", () => {
    const form = validForm();
    form.delete("categoryIds");
    form.append("categoryIds", "plumbing");
    form.append("categoryIds", "roofing");
    form.set("dailyCap", "0");
    const result = parse(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.values).toEqual({
        categoryIds: ["plumbing", "roofing"],
        areaMode: "serviceArea",
        maxDistanceKm: "",
        minPrice: "25",
        slotMode: "custom",
        days: ["1", "2"],
        startTime: "08:00",
        endTime: "18:00",
        dailyCap: "0",
        minIntervalMinutes: "60",
      });
    }
  });

  it("字段缺失回填空串 / 空数组", () => {
    const result = parse(new FormData());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.values).toEqual({
        categoryIds: [],
        areaMode: "",
        maxDistanceKm: "",
        minPrice: "",
        slotMode: "",
        days: [],
        startTime: "",
        endTime: "",
        dailyCap: "",
        minIntervalMinutes: "",
      });
      // 除 maxDistanceKm（serviceArea 时忽略，decided 4）外每个字段都有错。
      for (const field of [
        "categoryIds",
        "areaMode",
        "minPrice",
        "slotMode",
        "days",
        "startTime",
        "endTime",
        "dailyCap",
        "minIntervalMinutes",
      ]) {
        expect(result.errors[field as keyof typeof result.errors]).toBeDefined();
      }
    }
  });
});

// 票面指定的六类恶意输入里的字符串类合并（protocolAndAt 是 URL 形态，
// 本表单没有 URL 字段，票面也没点名）。
const STRING_CASES = [
  ...controlChars,
  ...slashBackslash,
  ...nonAsciiLookalikes,
  ...fullWidthDigits,
  ...emptyAndLong,
];

describe("parseAutoGrabRuleForm × 恶意输入用例集", () => {
  describe.each([
    "dailyCap",
    "minIntervalMinutes",
    "minPrice",
    "startTime",
    "endTime",
    "maxDistanceKm",
    "areaMode",
    "slotMode",
  ] as const)("%s", (field) => {
    it.each(STRING_CASES)("$label：校验失败并回填原值", ({ label, value }) => {
      const form = validForm();
      if (field === "maxDistanceKm") {
        // 距离只在 maxDistance 模式下校验（serviceArea 忽略，decided 4）。
        form.set("areaMode", "maxDistance");
      }
      form.set(field, value);
      const result = expectErrorOn(form, field);
      if (!result.ok) {
        expect(result.values[field]).toBe(value);
      }
    });

    it("File 条目（非字符串）：校验失败，回填空串", () => {
      const form = validForm();
      if (field === "maxDistanceKm") {
        form.set("areaMode", "maxDistance");
      }
      form.set(field, new File(["x"], "oops.txt"));
      const result = expectErrorOn(form, field);
      if (!result.ok) {
        expect(result.values[field]).toBe("");
      }
    });

    it("同名字段提交两次：校验失败，不偏袒任何一个值", () => {
      const SECOND_VALUES = {
        dailyCap: "3",
        minIntervalMinutes: "60",
        minPrice: "25",
        startTime: "08:00",
        endTime: "18:00",
        maxDistanceKm: "100",
        areaMode: "serviceArea",
        slotMode: "custom",
      } as const;
      const form = validForm();
      if (field === "maxDistanceKm") {
        form.set("areaMode", "maxDistance");
      }
      // validForm 里没有 maxDistanceKm：先 set 再 append 才是同名两次。
      form.set(field, SECOND_VALUES[field]);
      form.append(field, SECOND_VALUES[field]);
      expectErrorOn(form, field);
    });
  });

  describe.each(["startTime", "endTime"] as const)("%s 的全角冒号", (field) => {
    it("22：00：校验失败", () => {
      const form = validForm();
      form.set(field, "22：00");
      expectErrorOn(form, field);
    });
  });

  describe("categoryIds", () => {
    it.each(STRING_CASES)("条目 $label：校验失败", ({ value }) => {
      const form = validForm();
      form.delete("categoryIds");
      form.append("categoryIds", value);
      expectErrorOn(form, "categoryIds");
    });

    it("File 条目：校验失败", () => {
      const form = validForm();
      form.delete("categoryIds");
      form.append("categoryIds", new File(["x"], "oops.txt"));
      expectErrorOn(form, "categoryIds");
    });

    it("同一条目提交两次：校验失败", () => {
      const form = validForm();
      form.delete("categoryIds");
      form.append("categoryIds", "plumbing");
      form.append("categoryIds", "plumbing");
      expectErrorOn(form, "categoryIds");
    });
  });

  describe("days", () => {
    it.each(STRING_CASES)("条目 $label：校验失败", ({ value }) => {
      const form = validForm();
      form.delete("days");
      form.append("days", value);
      expectErrorOn(form, "days");
    });

    it("File 条目：校验失败", () => {
      const form = validForm();
      form.delete("days");
      form.append("days", new File(["x"], "oops.txt"));
      expectErrorOn(form, "days");
    });

    it("同一条目提交两次：校验失败", () => {
      const form = validForm();
      form.delete("days");
      form.append("days", "1");
      form.append("days", "1");
      expectErrorOn(form, "days");
    });
  });
});

// ---- 启停开关（#1908）：parseAutoGrabEnabled 与 decideAutoGrabEnabled ----

import {
  decideAutoGrabEnabled,
  parseAutoGrabEnabled,
} from "./auto-grab-rule-form";
import type { AutoGrabEligibility } from "../core/auto-grab-eligibility";

describe("parseAutoGrabEnabled：启停开关（#1908）", () => {
  it("字段缺省（checkbox 没勾，不随表单提交）：requested false", () => {
    expect(parseAutoGrabEnabled(validForm())).toEqual({
      ok: true,
      requested: false,
    });
  });

  it("恰好一个 \"on\"：requested true", () => {
    const form = validForm();
    form.set("enabled", "on");
    expect(parseAutoGrabEnabled(form)).toEqual({ ok: true, requested: true });
  });

  it("同名提交两次（File / 非字符串模拟之一，nonStrings 塞不进 FormData）：invalid", () => {
    const form = validForm();
    form.set("enabled", "on");
    form.append("enabled", "on");
    expect(parseAutoGrabEnabled(form)).toEqual({ ok: false });
  });

  it("File 条目（非字符串模拟，写法同本文件的 malicious 输入段）：invalid", () => {
    const form = validForm();
    form.set("enabled", new File(["x"], "oops.txt"));
    expect(parseAutoGrabEnabled(form)).toEqual({ ok: false });
  });

  // 除了恰好一个 "on" 之外的一切字符串都 invalid（照
  // app/test/malicious-inputs.test.ts：每类一个 it.each，不再抄用例）。
  describe.each([
    ["controlChars", controlChars],
    ["slashBackslash", slashBackslash],
    ["nonAsciiLookalikes", nonAsciiLookalikes],
    ["emptyAndLong", emptyAndLong],
  ] as const)("%s", (name, cases) => {
    it.each(cases)("$label：invalid", ({ value }) => {
      const form = validForm();
      form.set("enabled", value);
      expect(parseAutoGrabEnabled(form)).toEqual({ ok: false });
    });
  });

  it("看起来像开的其他写法（true / 1 / ON / 带空白）：invalid", () => {
    for (const value of ["true", "1", "ON", "yes", " on", "on "]) {
      const form = validForm();
      form.set("enabled", value);
      expect(parseAutoGrabEnabled(form)).toEqual({ ok: false });
    }
  });
});

describe("decideAutoGrabEnabled：启停决定（#1908）", () => {
  // requested × stored × {ok, newcomer, reliabilityLow} 全部 12 种组合。
  // 唯一拒绝：没资格 + 要启用 + 原来没启用；其余按表单的值保存
  // （已暂停可停用；已暂停保存其他字段开关保持开）。
  const CASES: {
    name: string;
    requested: boolean;
    stored: boolean;
    eligibility: AutoGrabEligibility;
    expected:
      | { ok: true; enabled: boolean }
      | { ok: false; reason: "newcomer" | "reliabilityLow" };
  }[] = [
    {
      name: "有资格 要开 原来关：开",
      requested: true,
      stored: false,
      eligibility: { ok: true },
      expected: { ok: true, enabled: true },
    },
    {
      name: "有资格 不开 原来关：关",
      requested: false,
      stored: false,
      eligibility: { ok: true },
      expected: { ok: true, enabled: false },
    },
    {
      name: "有资格 要开 原来开：开",
      requested: true,
      stored: true,
      eligibility: { ok: true },
      expected: { ok: true, enabled: true },
    },
    {
      name: "有资格 不开 原来开：关",
      requested: false,
      stored: true,
      eligibility: { ok: true },
      expected: { ok: true, enabled: false },
    },
    {
      name: "newcomer 要开 原来关：拒绝 newcomer",
      requested: true,
      stored: false,
      eligibility: { ok: false, reason: "newcomer" },
      expected: { ok: false, reason: "newcomer" },
    },
    {
      name: "newcomer 不开 原来关：关（没资格也可以保持关）",
      requested: false,
      stored: false,
      eligibility: { ok: false, reason: "newcomer" },
      expected: { ok: true, enabled: false },
    },
    {
      name: "newcomer 要开 原来开：保持开（已暂停保存其他字段）",
      requested: true,
      stored: true,
      eligibility: { ok: false, reason: "newcomer" },
      expected: { ok: true, enabled: true },
    },
    {
      name: "newcomer 不开 原来开：关（已暂停可以停用）",
      requested: false,
      stored: true,
      eligibility: { ok: false, reason: "newcomer" },
      expected: { ok: true, enabled: false },
    },
    {
      name: "reliabilityLow 要开 原来关：拒绝 reliabilityLow",
      requested: true,
      stored: false,
      eligibility: { ok: false, reason: "reliabilityLow" },
      expected: { ok: false, reason: "reliabilityLow" },
    },
    {
      name: "reliabilityLow 不开 原来关：关",
      requested: false,
      stored: false,
      eligibility: { ok: false, reason: "reliabilityLow" },
      expected: { ok: true, enabled: false },
    },
    {
      name: "reliabilityLow 要开 原来开：保持开",
      requested: true,
      stored: true,
      eligibility: { ok: false, reason: "reliabilityLow" },
      expected: { ok: true, enabled: true },
    },
    {
      name: "reliabilityLow 不开 原来开：关",
      requested: false,
      stored: true,
      eligibility: { ok: false, reason: "reliabilityLow" },
      expected: { ok: true, enabled: false },
    },
  ];

  it.each(CASES)("$name", ({ requested, stored, eligibility, expected }) => {
    expect(decideAutoGrabEnabled({ requested, stored, eligibility })).toEqual(
      expected,
    );
  });
});
