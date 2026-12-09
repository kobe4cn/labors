// 发布表单的最小解析（#168）：字段是字符串、非空、价格能解析、日期时间能
// 换算成 UTC。Core 的拒绝（开始时间在过去等）映射到字段归下一张子票，
// 完整的不可信输入校验归第三张子票——这里的用例只锁本票的最小行为。
import { describe, expect, it } from "vitest";

import { MAX_JOB_PRICE_CENTS } from "../core/money";
import { controlChars } from "../test/malicious-inputs";
import { parsePublishForm } from "./publish-form";

function validForm(): FormData {
  const form = new FormData();
  // 2027-01-15 是 NZDT（+13）：09:00 → 前一天 20:00Z，11:00 → 22:00Z。
  form.set("title", "Garden tidy-up");
  form.set("description", "Mow the lawn and trim the edges.");
  form.set("price", "150");
  form.set("date", "2027-01-15");
  form.set("start", "09:00");
  form.set("end", "11:00");
  return form;
}

describe("parsePublishForm：合法输入", () => {
  it("ok: true，价格换成整数 cents，start/end 换成正确的 UTC", () => {
    const result = parsePublishForm(validForm());
    expect(result).toEqual({
      ok: true,
      input: {
        title: "Garden tidy-up",
        description: "Mow the lawn and trim the edges.",
        price: 15000,
        timeWindow: {
          start: new Date("2027-01-14T20:00:00.000Z"),
          end: new Date("2027-01-14T22:00:00.000Z"),
        },
      },
    });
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
      });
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
