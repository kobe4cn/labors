// Worker 设置页表单解析（#384）的纯函数用例：合法输入原样入库值、
// suburb 查不到、Category 不存在 / 停用 / 重复、Equipment 未知、半径
// 0 / 201 / 1.5 / 非数字，以及共用恶意输入用例集逐类别的接线
// （app/test/malicious-inputs.ts，写法照 app/test/malicious-inputs.test.ts
// 与 app/operator/new-category-form.test.ts：字符串类别 it.each 逐项，
// 非字符串在 FormData 里只有 File / Blob 能原样传到服务端，各字段传一次）。
import { describe, expect, it } from "vitest";

import { PRESET_CATEGORIES } from "../core/category";
import { EQUIPMENT_IDS } from "../core/equipment";
import type { Category } from "../core/ports";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { parseWorkerProfileForm } from "./profile-form";

/** 全部 15 个预置类目都启用的常规入参。 */
function allCategories(): Category[] {
  return PRESET_CATEGORIES.map((category) => ({ ...category }));
}

/** 一份全部合法的表单：Ōtāhuhu / Auckland / 50km / delivery + plumbing / car + ute。 */
function validForm(): FormData {
  const form = new FormData();
  form.set("homeSuburb", "Ōtāhuhu");
  form.set("homeCity", "Auckland");
  form.set("radiusKm", "50");
  form.append("categoryIds", "delivery");
  form.append("categoryIds", "plumbing");
  form.append("equipment", "car");
  form.append("equipment", "ute");
  return form;
}

describe("parseWorkerProfileForm：合法输入", () => {
  it("全部字段合法：value 逐字段对应，半径是数字", async () => {
    const result = await parseWorkerProfileForm(validForm(), allCategories());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
        categoryIds: ["delivery", "plumbing"],
        equipment: ["car", "ute"],
        spokenLanguages: [],
      });
    }
  });

  it("suburb / city 首尾空白 trim 后入库（中心点表归一化不区分大小写）", async () => {
    const form = validForm();
    form.set("homeSuburb", "  Ōtāhuhu  ");
    form.set("homeCity", "auckland");
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.homeSuburb).toBe("Ōtāhuhu");
      expect(result.value.homeCity).toBe("auckland");
    }
  });

  it("Category 与 Equipment 一项都不勾：空数组合法（没资料的 Worker 看不到任何 Job）", async () => {
    const form = new FormData();
    form.set("homeSuburb", "Ōtāhuhu");
    form.set("homeCity", "Auckland");
    form.set("radiusKm", "50");
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.categoryIds).toEqual([]);
      expect(result.value.equipment).toEqual([]);
      expect(result.value.spokenLanguages).toEqual([]);
    }
  });

  it.each(["1", "200"])("半径边界值 %s 合法", async (radiusKm) => {
    const form = validForm();
    form.set("radiusKm", radiusKm);
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.radiusKm).toBe(Number(radiusKm));
    }
  });

  it("停用类目不选、只选启用的：合法", async () => {
    const categories = allCategories().map((category) =>
      category.id === "painting" ? { ...category, active: false } : category,
    );
    const form = validForm();
    const result = await parseWorkerProfileForm(form, categories);
    expect(result.ok).toBe(true);
  });
});

describe("parseWorkerProfileForm：suburb / city 查中心点表", () => {
  it.each([
    { label: "suburb 不存在（Nowhere / Nowhere City）", suburb: "Nowhere", city: "Nowhere City" },
    { label: "suburb 存在但 city 对不上（Ōtāhuhu / Christchurch）", suburb: "Ōtāhuhu", city: "Christchurch" },
  ])("$label：errors.homeSuburb = notFound，city 不另报错", async ({ suburb, city }) => {
    const form = validForm();
    form.set("homeSuburb", suburb);
    form.set("homeCity", city);
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toEqual({ homeSuburb: "notFound" });
    }
  });
});

describe("parseWorkerProfileForm：Category 多选", () => {
  it("不存在的 id：errors.categoryIds = invalid", async () => {
    const form = validForm();
    form.append("categoryIds", "helicopter-repair");
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.categoryIds).toBe("invalid");
    }
  });

  it("已停用的 id 同样 invalid（表单只让选启用的，直发是篡改）", async () => {
    const categories = allCategories().map((category) =>
      category.id === "painting" ? { ...category, active: false } : category,
    );
    const form = validForm();
    form.append("categoryIds", "painting");
    const result = await parseWorkerProfileForm(form, categories);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.categoryIds).toBe("invalid");
    }
  });

  it("白名单外的值：invalid，values.categoryIds 只含白名单内 id，不回显原文（#383）", async () => {
    const form = validForm();
    form.append("categoryIds", "klingon");
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.categoryIds).toBe("invalid");
      // 先断言 values 有合法勾选值（不空过），再断言整包里没有原文。
      expect(result.values.categoryIds).toEqual(["delivery", "plumbing"]);
      expect(JSON.stringify(result.values)).not.toContain("klingon");
    }
  });

  it("同一项提交两次：invalid，values 去重不回显重复条目", async () => {
    const form = validForm();
    form.append("categoryIds", "delivery");
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.categoryIds).toBe("invalid");
      expect(result.values.categoryIds).toEqual(["delivery", "plumbing"]);
    }
  });

  it("File 条目：invalid，values.categoryIds 只含字符串条目", async () => {
    const form = validForm();
    form.append("categoryIds", new File(["x"], "oops.txt"));
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.categoryIds).toBe("invalid");
      expect(result.values.categoryIds).toEqual(["delivery", "plumbing"]);
    }
  });

  it.each(allMaliciousStrings)(
    "恶意字符串作 categoryIds（$label）：invalid",
    async ({ value }) => {
      const form = validForm();
      form.append("categoryIds", value);
      const result = await parseWorkerProfileForm(form, allCategories());
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.categoryIds).toBe("invalid");
      }
    },
  );
});

describe("parseWorkerProfileForm：Equipment 多选", () => {
  it.each([
    { label: "未知值 helicopter", value: "helicopter" },
    { label: "大写近形 CAR", value: "CAR" },
    { label: "带尾随空格的 \"ute \"", value: "ute " },
    { label: "拼在一起的 car,van", value: "car,van" },
  ])("$label：errors.equipment = invalid", async ({ value }) => {
    const form = validForm();
    form.append("equipment", value);
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.equipment).toBe("invalid");
    }
  });

  it("白名单外的值：invalid，values.equipment 只含白名单内 id，不回显原文（#383）", async () => {
    const form = validForm();
    form.append("equipment", "klingon");
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.equipment).toBe("invalid");
      // 先断言 values 有合法勾选值（不空过），再断言整包里没有原文。
      expect(result.values.equipment).toEqual(["car", "ute"]);
      expect(JSON.stringify(result.values)).not.toContain("klingon");
    }
  });

  it("同一项提交两次：invalid，values 去重不回显重复条目", async () => {
    const form = validForm();
    form.append("equipment", "car");
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.equipment).toBe("invalid");
      expect(result.values.equipment).toEqual(["car", "ute"]);
    }
  });

  it.each(["x".repeat(5000), "<script>alert(1)</script>"])(
    "超长 / 脚本片段（Category 和 Equipment）：invalid，values 不回显原文",
    async (raw) => {
      const form = validForm();
      form.append("categoryIds", raw);
      form.append("equipment", raw);
      const result = await parseWorkerProfileForm(form, allCategories());
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors).toMatchObject({ categoryIds: "invalid", equipment: "invalid" });
        expect(result.values.categoryIds).toEqual(["delivery", "plumbing"]);
        expect(result.values.equipment).toEqual(["car", "ute"]);
        expect(JSON.stringify(result.values)).not.toContain(raw);
      }
    },
  );

  it("File 条目：invalid", async () => {
    const form = validForm();
    form.append("equipment", new File(["x"], "oops.txt"));
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.equipment).toBe("invalid");
    }
  });

  it.each(allMaliciousStrings)(
    "恶意字符串作 equipment（$label）：invalid",
    async ({ value }) => {
      const form = validForm();
      form.append("equipment", value);
      const result = await parseWorkerProfileForm(form, allCategories());
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.equipment).toBe("invalid");
      }
    },
  );
});

describe("parseWorkerProfileForm：会说的语言多选（#2814）", () => {
  it.each([
    { label: "未知值 klingon", value: "klingon" },
    { label: "大写近形 EN", value: "EN" },
    { label: "带尾随空格的 \"zh \"", value: "zh " },
    { label: "拼在一起的 en,zh", value: "en,zh" },
  ])("$label：errors.spokenLanguages = invalid", async ({ value }) => {
    const form = validForm();
    form.append("spokenLanguages", value);
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.spokenLanguages).toBe("invalid");
    }
  });

  it("同一项提交两次：invalid", async () => {
    const form = validForm();
    form.append("spokenLanguages", "en");
    form.append("spokenLanguages", "en");
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.spokenLanguages).toBe("invalid");
    }
  });

  it("File 条目：invalid，values 只含字符串条目", async () => {
    const form = validForm();
    form.append("spokenLanguages", "en");
    form.append("spokenLanguages", new File(["x"], "oops.txt"));
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.spokenLanguages).toBe("invalid");
      expect(result.values.spokenLanguages).toEqual(["en"]);
    }
  });

  it.each(allMaliciousStrings)(
    "恶意字符串作 spokenLanguages（$label）：invalid",
    async ({ value }) => {
      const form = validForm();
      form.append("spokenLanguages", value);
      const result = await parseWorkerProfileForm(form, allCategories());
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.spokenLanguages).toBe("invalid");
      }
    },
  );

  it("勾选 en、zh、other：value 按提交顺序入库；一项不勾为空数组（全部取消可清空）", async () => {
    const form = validForm();
    form.append("spokenLanguages", "en");
    form.append("spokenLanguages", "zh");
    form.append("spokenLanguages", "other");
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.spokenLanguages).toEqual(["en", "zh", "other"]);
    }

    const empty = await parseWorkerProfileForm(validForm(), allCategories());
    expect(empty.ok).toBe(true);
    if (empty.ok) {
      expect(empty.value.spokenLanguages).toEqual([]);
    }
  });
});

describe("parseWorkerProfileForm：半径", () => {
  it.each([
    { label: "0", radiusKm: "0" },
    { label: "201", radiusKm: "201" },
    { label: "超长数字", radiusKm: "9".repeat(30) },
  ])("$label：outOfRange", async ({ radiusKm }) => {
    const form = validForm();
    form.set("radiusKm", radiusKm);
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.radiusKm).toBe("outOfRange");
    }
  });

  it.each([
    { label: "小数 1.5", radiusKm: "1.5" },
    { label: "字母 abc", radiusKm: "abc" },
    { label: "负数 -5", radiusKm: "-5" },
    { label: "带单位 50km", radiusKm: "50km" },
    { label: "首尾空白 \" 50 \"", radiusKm: " 50 " },
    { label: "加号 +50", radiusKm: "+50" },
  ])("$label：invalid（只认 ASCII 数字）", async ({ radiusKm }) => {
    const form = validForm();
    form.set("radiusKm", radiusKm);
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.radiusKm).toBe("invalid");
    }
  });

  it.each(fullWidthDigits)("$label：invalid（全角数字不是 ASCII 数字）", async ({ value }) => {
    const form = validForm();
    form.set("radiusKm", value);
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.radiusKm).toBe("invalid");
    }
  });
});

// 恶意输入用例集（#119）逐类别接进 suburb / city / 半径三个单值字段：
// suburb / city 走 parseStrictText（控制字符 → invalidCharacters、空 /
// 空白 → required、超长 → tooLong），斜杠 / 协议 / 近形字符放行文本层、
// 由中心点表查不到拦成 notFound；半径只认 ASCII 数字，一律 invalid。
// 非字符串在 FormData 里只有 File 能原样到服务端，各字段传一次。
describe("parseWorkerProfileForm × 恶意输入用例集", () => {
  const codeForText = (value: string): string =>
    value.trim() === "" ? "required" : "tooLong";

  describe.each(["homeSuburb", "homeCity"] as const)("%s", (field) => {
    it.each(
      emptyAndLong.map(({ label, value }) => ({
        label,
        value,
        code: codeForText(value),
      })),
    )("空 / 超长（$label）→ $code", async ({ value, code }) => {
      const form = validForm();
      form.set(field, value);
      const result = await parseWorkerProfileForm(form, allCategories());
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBe(code);
      }
    });

    it.each(
      controlChars.map(({ label, value }) => ({
        label,
        value,
        code: value.trim() === "" ? "required" : "invalidCharacters",
      })),
    )("控制字符（$label）→ $code", async ({ value, code }) => {
      const form = validForm();
      form.set(field, value);
      const result = await parseWorkerProfileForm(form, allCategories());
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBe(code);
      }
    });

    it("File（非字符串条目）→ invalid，values 里记成空串", async () => {
      const form = validForm();
      form.set(field, new File(["x"], "oops.txt"));
      const result = await parseWorkerProfileForm(form, allCategories());
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBe("invalid");
        expect(result.values[field]).toBe("");
      }
    });

    it("同名字段提交两次 → invalid，不偏袒任何一个值", async () => {
      const form = validForm();
      form.append(field, "Mt Wellington");
      const result = await parseWorkerProfileForm(form, allCategories());
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBe("invalid");
      }
    });
  });

  // 斜杠 / 协议 / 近形字符在文本层放行（suburb 是自由文本，#227 的
  // 决定），由 suburb + city 的组合查表拦成 notFound——错误固定落在
  // homeSuburb（票面 Browser check：「suburb 字段下出现错误提示」），
  // 哪边填了恶意值都一样。
  it.each(["homeSuburb", "homeCity"] as const)(
    "%s 填斜杠 / 协议 / 近形字符 → errors.homeSuburb = notFound",
    async (field) => {
      for (const { value } of [...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes]) {
        const form = validForm();
        form.set(field, value);
        const result = await parseWorkerProfileForm(form, allCategories());
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.errors.homeSuburb).toBe("notFound");
        }
      }
    },
  );

  describe("radiusKm", () => {
    it.each(allMaliciousStrings)("$label：一律 invalid", async ({ value }) => {
      const form = validForm();
      form.set("radiusKm", value);
      const result = await parseWorkerProfileForm(form, allCategories());
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.radiusKm).toBe("invalid");
      }
    });

    it("File（非字符串条目）→ invalid", async () => {
      const form = validForm();
      form.set("radiusKm", new File(["x"], "oops.txt"));
      const result = await parseWorkerProfileForm(form, allCategories());
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.radiusKm).toBe("invalid");
        expect(result.values.radiusKm).toBe("");
      }
    });
  });

  it("全部字段同时恶意：ok: false，文本层能判的字段都有错误", async () => {
    const form = new FormData();
    form.set("homeSuburb", "Nowhere");
    form.set("homeCity", "\u0000Auckland");
    form.set("radiusKm", "1.5");
    form.append("categoryIds", "helicopter-repair");
    form.append("equipment", "helicopter");
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // city 的控制字符错先落，组合查表被跳过（homeSuburb 不再报
      // notFound）：每字段一个错，修好 city 重交时才报 suburb 查不到。
      expect(result.errors).toEqual({
        homeCity: "invalidCharacters",
        radiusKm: "invalid",
        categoryIds: "invalid",
        equipment: "invalid",
      });
    }
  });
});

describe("parseWorkerProfileForm：失败时 values 回填", () => {
  it("values 保留用户原样输入（含多选的勾选值），供表单重新渲染", async () => {
    const form = validForm();
    form.set("radiusKm", "abc");
    form.append("categoryIds", "moving");
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.values.homeSuburb).toBe("Ōtāhuhu");
      expect(result.values.homeCity).toBe("Auckland");
      expect(result.values.radiusKm).toBe("abc");
      expect(result.values.categoryIds).toEqual(["delivery", "plumbing", "moving"]);
      expect(result.values.equipment).toEqual(["car", "ute"]);
    }
  });

  it("四个预置 Equipment id 都能勾上（种子资料形态）", async () => {
    const form = new FormData();
    form.set("homeSuburb", "Ōtāhuhu");
    form.set("homeCity", "Auckland");
    form.set("radiusKm", "50");
    for (const id of EQUIPMENT_IDS) {
      form.append("equipment", id);
    }
    const result = await parseWorkerProfileForm(form, allCategories());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.equipment).toEqual([...EQUIPMENT_IDS]);
    }
  });
});
