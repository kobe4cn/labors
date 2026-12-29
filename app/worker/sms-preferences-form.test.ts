// /worker/me 短信推送卡片（#651）的表单解析：三个字段（免打扰开始 /
// 结束、每日上限）都可选，空串一律表示「不限」——成功结果不放对应键
//（WorkerProfile 三个键可选，整行覆盖、缺键写 NULL 即清掉旧值）。这里
// 逐类测恶意输入（复用 app/test/malicious-inputs.ts，不再抄用例）与
// 格式边界：时刻只认 ASCII 的 HH:MM（00:00–23:59），上限只认 0–50 的
// 整数。存储层没有 CHECK 约束，本模块是唯一校验关口——删掉任何一处
// 检查这些用例都会变红。非字符串在 FormData 里只有 File 能原样传到
// 服务端，重复键用 append 造。
import { describe, expect, it } from "vitest";

import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { parseSmsPreferencesForm } from "./sms-preferences-form";

/** 与页面真实提交同形：三个输入框都提交（空输入框提交空串）。 */
function smsForm(): FormData {
  const form = new FormData();
  form.set("quietStart", "");
  form.set("quietEnd", "");
  form.set("dailySmsLimit", "");
  return form;
}

describe("parseSmsPreferencesForm：合法输入", () => {
  it("三个字段都空：不限，value 一个键都不带", () => {
    const result = parseSmsPreferencesForm(smsForm());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({});
    }
  });

  it("22:00 / 07:00 / 5：value 逐字段对应，上限是数字", () => {
    const form = smsForm();
    form.set("quietStart", "22:00");
    form.set("quietEnd", "07:00");
    form.set("dailySmsLimit", "5");
    const result = parseSmsPreferencesForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({
        quietStart: "22:00",
        quietEnd: "07:00",
        dailySmsLimit: 5,
      });
    }
  });

  it("只填上限（时刻都空）：合法，只带 dailySmsLimit", () => {
    const form = smsForm();
    form.set("dailySmsLimit", "3");
    const result = parseSmsPreferencesForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({ dailySmsLimit: 3 });
    }
  });

  it.each(["00:00", "23:59"])("时刻边界 %s 合法", (time) => {
    const form = smsForm();
    form.set("quietStart", time);
    form.set("quietEnd", "12:00");
    const result = parseSmsPreferencesForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.quietStart).toBe(time);
    }
  });

  it.each(["0", "50"])("上限边界 %s 合法（0 表示不发）", (limit) => {
    const form = smsForm();
    form.set("dailySmsLimit", limit);
    const result = parseSmsPreferencesForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.dailySmsLimit).toBe(Number(limit));
    }
  });

  it("跨午夜区间（22:00–07:00）合法：区间语义由 pushNewJob 判定", () => {
    const form = smsForm();
    form.set("quietStart", "22:00");
    form.set("quietEnd", "07:00");
    const result = parseSmsPreferencesForm(form);
    expect(result.ok).toBe(true);
  });
});

describe("parseSmsPreferencesForm：格式错误", () => {
  it.each(["24:00", "7:5", "7:05:00", "22:0"])("%s：invalidTime", (time) => {
    const form = smsForm();
    form.set("quietStart", time);
    form.set("quietEnd", "07:00");
    const result = parseSmsPreferencesForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.quietStart).toBe("invalidTime");
      // 400 回填用户输入。
      expect(result.values.quietStart).toBe(time);
    }
  });

  it.each(["1.5", "1e1", "05a", " 5"])("%s：上限 invalid", (limit) => {
    const form = smsForm();
    form.set("dailySmsLimit", limit);
    const result = parseSmsPreferencesForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.dailySmsLimit).toBe("invalid");
    }
  });

  it("上限 51（过 /^\d{1,2}$/ 但超范围）：limitOutOfRange", () => {
    const form = smsForm();
    form.set("dailySmsLimit", "51");
    const result = parseSmsPreferencesForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.dailySmsLimit).toBe("limitOutOfRange");
    }
  });

  it("上限 -1：limitOutOfRange（负整数落在越界码上，页面按字段级非负提示，#3310）", () => {
    const form = smsForm();
    form.set("dailySmsLimit", "-1");
    const result = parseSmsPreferencesForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.dailySmsLimit).toBe("limitOutOfRange");
      // 400 回填用户输入。
      expect(result.values.dailySmsLimit).toBe("-1");
    }
  });
});

describe("parseSmsPreferencesForm：开始、结束成对", () => {
  it("只填开始：pairRequired 挂在空着的 quietEnd 上（decided 决定 2）", () => {
    const form = smsForm();
    form.set("quietStart", "22:00");
    const result = parseSmsPreferencesForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.quietEnd).toBe("pairRequired");
      expect(result.errors.quietStart).toBeUndefined();
    }
  });

  it("只填结束：pairRequired 挂在空着的 quietStart 上", () => {
    const form = smsForm();
    form.set("quietEnd", "07:00");
    const result = parseSmsPreferencesForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.quietStart).toBe("pairRequired");
      expect(result.errors.quietEnd).toBeUndefined();
    }
  });

  it("开始非法且结束为空：开始 invalidTime、结束 pairRequired，各归各", () => {
    const form = smsForm();
    form.set("quietStart", "25:00");
    const result = parseSmsPreferencesForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.quietStart).toBe("invalidTime");
      expect(result.errors.quietEnd).toBe("pairRequired");
    }
  });
});

describe("parseSmsPreferencesForm × 恶意输入用例集", () => {
  describe.each(["quietStart", "quietEnd"] as const)("%s", (field) => {
    // 时刻字段只认 ASCII 的 HH:MM：这些类别全都不匹配，一律 invalidTime。
    it.each([...controlChars, ...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes, ...fullWidthDigits])(
      "$label：invalidTime",
      ({ value }) => {
        const form = smsForm();
        form.set(field, value);
        const result = parseSmsPreferencesForm(form);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.errors[field]).toBe("invalidTime");
          expect(result.values[field]).toBe(value);
        }
      },
    );

    // 空串是合法的「不限」（另一字段也空时成对合法）；只有空白、超长串
    // 是格式错误——不 trim（decided 决定 4）。
    it.each(emptyAndLong)("$label：空串合法、其余 invalidTime", ({ value }) => {
      const form = smsForm();
      form.set(field, value);
      const result = parseSmsPreferencesForm(form);
      if (value === "") {
        expect(result.ok).toBe(true);
      } else {
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.errors[field]).toBe("invalidTime");
        }
      }
    });

    it("全角冒号（22：00）：invalidTime", () => {
      const form = smsForm();
      form.set(field, "22：00");
      const result = parseSmsPreferencesForm(form);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBe("invalidTime");
      }
    });

    it("File（非字符串条目）：invalid，values 记空串", () => {
      const form = smsForm();
      form.set(field, new File(["x"], "oops.txt"));
      const result = parseSmsPreferencesForm(form);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBe("invalid");
        expect(result.values[field]).toBe("");
      }
    });

    it("同名字段提交两次：invalid，不偏袒任何一个值", () => {
      const form = smsForm();
      form.append(field, "22:00");
      const result = parseSmsPreferencesForm(form);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBe("invalid");
      }
    });
  });

  describe("dailySmsLimit", () => {
    it.each([...controlChars, ...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes, ...fullWidthDigits])(
      "$label：invalid",
      ({ value }) => {
        const form = smsForm();
        form.set("dailySmsLimit", value);
        const result = parseSmsPreferencesForm(form);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.errors.dailySmsLimit).toBe("invalid");
          expect(result.values.dailySmsLimit).toBe(value);
        }
      },
    );

    it.each(emptyAndLong)("$label：空串合法、其余 invalid", ({ value }) => {
      const form = smsForm();
      form.set("dailySmsLimit", value);
      const result = parseSmsPreferencesForm(form);
      if (value === "") {
        expect(result.ok).toBe(true);
      } else {
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.errors.dailySmsLimit).toBe("invalid");
        }
      }
    });

    it("File（非字符串条目）：invalid，values 记空串", () => {
      const form = smsForm();
      form.set("dailySmsLimit", new File(["x"], "oops.txt"));
      const result = parseSmsPreferencesForm(form);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.dailySmsLimit).toBe("invalid");
        expect(result.values.dailySmsLimit).toBe("");
      }
    });

    it("同名字段提交两次：invalid，不偏袒任何一个值", () => {
      const form = smsForm();
      form.append("dailySmsLimit", "5");
      const result = parseSmsPreferencesForm(form);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.dailySmsLimit).toBe("invalid");
      }
    });
  });
});
