import { describe, expect, it } from "vitest";

import { PRESET_CATEGORIES } from "~/core/category";

import { allMaliciousStrings, nonStrings } from "../test/malicious-inputs";
import {
  SUPPORTED_LANGS,
  categoryDisplayName,
  categoryNameKey,
  dictionaries,
  resolveLang,
  resolveStoredLang,
  t,
  type Lang,
  type MessageKey,
} from "./index";

describe("i18n 字典", () => {
  // 遍历 SUPPORTED_LANGS 里每种非英文语言（#504）：以后加新语言时
  // 不用改这里，自动纳入检查。
  it.each(SUPPORTED_LANGS.filter((lang) => lang !== "en"))(
    "%s 与 en 的键集合一致",
    (lang) => {
      expect(Object.keys(dictionaries[lang]).sort()).toEqual(
        Object.keys(dictionaries.en).sort(),
      );
    },
  );

  it("每个键在每种语言下都有非空文案", () => {
    for (const lang of SUPPORTED_LANGS) {
      for (const [key, message] of Object.entries(dictionaries[lang])) {
        expect(message, `${lang} 缺少 ${key}`).toMatch(/\S/);
      }
    }
  });

  it("resolveLang 对未知语言回落到 en", () => {
    expect(resolveLang("fr")).toBe("en");
    expect(resolveLang(undefined)).toBe("en");
    // zh-TW 已删除（#584 2/2）：和其他非法值一样回落 en。近似值（大小写、
    // 整字转换、带空白）也都不认，严格匹配。
    expect(resolveLang("zh-TW")).toBe("en");
    expect(resolveLang("zh-tw")).toBe("en");
    expect(resolveLang("zh-Hant")).toBe("en");
    expect(resolveLang(" zh-TW")).toBe("en");
  });

  it("resolveLang 接受支持的语言", () => {
    expect(resolveLang("zh-CN")).toBe("zh-CN");
    expect(resolveLang("en")).toBe("en");
  });

  it("Grab 的 zh-CN 译名是「抢单」", () => {
    expect(t("zh-CN", "common.term.grab")).toBe("抢单");
  });

  it("Grab 拒绝文案 priceChanged 的中英文案（#853）", () => {
    expect(t("en", "worker.jobDetail.grabRejected.priceChanged")).toBe(
      "The price has changed. Please review the new price before grabbing.",
    );
    expect(t("zh-CN", "worker.jobDetail.grabRejected.priceChanged")).toBe(
      "价格已变更，请确认新价格后再抢。",
    );
  });

  // #1163：Requester「我的工单」副标题涵盖 Organization 其他 Member 发的单，
  // 不能再是「你发布的所有工单 / Everything you have posted」的说法。
  it("Requester 我的工单副标题涵盖组织单的中英文案（#1163）", () => {
    expect(t("en", "requester.jobs.description")).toBe(
      "Jobs you and your Organizations have posted, newest first.",
    );
    expect(t("zh-CN", "requester.jobs.description")).toBe(
      "你和所在 Organization 发布的工单，最新的在最前面。",
    );
  });

  // #1169：Operator 主体与评分字典的 zh-CN 译名逐条钉住——改回英文或错成
  // 别的中文都会红（多数页面的 render 测试不断言这些描述）。
  it("Operator 主体与评分的 zh-CN 译名（#1169）", () => {
    const expected: [MessageKey, string][] = [
      ["operator.shell.navLabel", "运营主导航"],
      [
        "operator.categories.description",
        "平台维护的工单 Category，按列表顺序展示。",
      ],
      [
        "operator.categoryEdit.description",
        "修改只影响之后发布的工单；已发布的工单仍按发布时保存的参数计算。",
      ],
      [
        "operator.categoryEdit.statusHelp",
        "停用后不能再选该 Category 发布新工单；已发布的工单不受影响。",
      ],
      [
        "operator.categoryNew.description",
        "新建的 Category 立即启用并排在现有 Category 最后，发布工单时马上可以选中。",
      ],
      [
        "operator.credentialTypes.description",
        "维护工人可以持有的资质类型；停用只是不再被新使用，不会删除。",
      ],
      [
        "operator.credentials.description",
        "工人提交的待审核资质申请，按提交时间从早到晚排。",
      ],
      ["operator.credentials.column.worker", "工人"],
      [
        "operator.tiers.description",
        "设置四个工人 Tier 各自的晋升条件与并发接单上限。",
      ],
      [
        "operator.payouts.description",
        "把所有已验收、未打款的工单价格一次打给对应工人。",
      ],
      ["operator.payouts.stat.workerCount", "待打款工人"],
      ["operator.payouts.column.workers", "工人数"],
      ["operator.payouts.confirm.workers", "打款工人："],
      ["requester.jobDetail.rating.title", "给工人评分"],
    ];
    for (const [key, value] of expected) {
      expect(t("zh-CN", key), key).toBe(value);
    }
  });

  it("默认语言是英文", () => {
    expect(t("en", "common.term.grab")).toBe("Grab");
  });

  it("en 的标点键不含全角字符，zh-CN 用全角", () => {
    const fullWidth = /[\uFF00-\uFFEF\u3000-\u303F]/;
    for (const key of [
      "common.punct.colon",
      "common.punct.openParen",
      "common.punct.closeParen",
    ] as const) {
      expect(t("en", key)).not.toMatch(fullWidth);
      expect(t("zh-CN", key)).toMatch(fullWidth);
    }
    expect(t("en", "common.punct.colon")).toBe(": ");
  });

  it.each(PRESET_CATEGORIES.map((category) => category.id))(
    "预置 Category %s 的名称在每种语言下都有非空文案",
    (id) => {
      for (const lang of SUPPORTED_LANGS) {
        const message = t(lang, categoryNameKey(id));
        expect(message, `${lang} 缺少 category.name.${id}`).toMatch(/\S/);
        expect(message).not.toBe(t(lang, "category.unknown"));
      }
    },
  );

  it("指定 Category 的中英文名（#8 的决定译名）", () => {
    expect(t("en", categoryNameKey("plumbing"))).toBe("Plumbing");
    expect(t("zh-CN", categoryNameKey("plumbing"))).toBe("水暖");
    expect(t("en", categoryNameKey("end-of-tenancy-cleaning"))).toBe(
      "End-of-tenancy cleaning",
    );
    expect(t("zh-CN", categoryNameKey("end-of-tenancy-cleaning"))).toBe(
      "退租深度清洁",
    );
  });

  it.each([
    ["未知 id", "no-such-category"],
    ["空串", ""],
    ["原型上的键", "constructor"],
  ])("未知或非法 id（%s）回落到 category.unknown", (_label, id) => {
    expect(categoryNameKey(id)).toBe("category.unknown");
  });
});

describe("resolveStoredLang：读已存储的语言时映射旧值（#584）", () => {
  // 读取已存值（lang cookie、users.lang）的那一侧用 resolveStoredLang：
  // zh-TW 是去掉繁体前的旧存量值，按 zh-CN 显示。POST /lang 的校验不用
  // 它——zh-TW 已不合法，resolveLang 回落 en。
  it("旧值 zh-TW：按 zh-CN 显示；近似值不映射，回落 en", () => {
    expect(resolveStoredLang("zh-TW")).toBe("zh-CN");
    expect(resolveStoredLang("zh-tw")).toBe("en");
    expect(resolveStoredLang(" zh-TW")).toBe("en");
  });

  it("en 和 zh-CN 原样返回", () => {
    expect(resolveStoredLang("en")).toBe("en");
    expect(resolveStoredLang("zh-CN")).toBe("zh-CN");
  });

  it.each(allMaliciousStrings)("$label：非法值回落 en", ({ value }) => {
    expect(resolveStoredLang(value)).toBe("en");
  });

  it.each(nonStrings)("$label：非字符串回落 en", ({ value }) => {
    expect(resolveStoredLang(value)).toBe("en");
  });
});

describe("t：缺失翻译回退英文（#504）", () => {
  it("当前语言字典缺某个键时返回英文文案", () => {
    const key = "common.term.grab" as MessageKey;
    const saved = dictionaries["zh-CN"][key];
    try {
      delete dictionaries["zh-CN"][key];
      expect(t("zh-CN", key)).toBe("Grab");
    } finally {
      dictionaries["zh-CN"][key] = saved;
    }
  });

  it("语言值不在字典里（fr）时按英文返回，不抛错", () => {
    expect(t("fr" as Lang, "common.term.grab")).toBe("Grab");
  });
});

describe("t × 恶意输入用例集", () => {
  // 语言值来自 cookie / users.lang 一类不可信输入的转写（#504）：
  // 未知值、大小写不同、带空格、空串、非字符串时字典里查不到该语言，
  // 一律回退英文文案。去掉回退后这里会 TypeError（dictionaries[lang]
  // 是 undefined）或返回 undefined。
  const key = "common.term.grab" as MessageKey;

  it.each(allMaliciousStrings)("$label：回退英文文案", ({ value }) => {
    expect(t(value as Lang, key)).toBe(t("en", key));
  });

  it.each(nonStrings)("$label：回退英文文案，不抛错", ({ value }) => {
    expect(t(value as Lang, key)).toBe(t("en", key));
  });
});

describe("categoryDisplayName：取名回退 i18n → names → key（#362 / ADR 0008）", () => {
  it("预置 id 走 i18n 文案，即使 names 里另有值", () => {
    expect(
      categoryDisplayName("en", {
        id: "plumbing",
        names: { en: "Custom plumbing", "zh-CN": "自定义水暖" },
      }),
    ).toBe("Plumbing");
    expect(
      categoryDisplayName("zh-CN", {
        id: "plumbing",
        names: { en: "Custom plumbing", "zh-CN": "自定义水暖" },
      }),
    ).toBe("水暖");
  });

  it("names 只有当前语言的名称：用该名称", () => {
    expect(
      categoryDisplayName("en", { id: "test-hvac", names: { en: "HVAC" } }),
    ).toBe("HVAC");
  });

  it("names 只有其他语言的名称：回落到那种语言", () => {
    expect(
      categoryDisplayName("en", { id: "test-hvac", names: { "zh-CN": "暖通空调" } }),
    ).toBe("暖通空调");
    expect(
      categoryDisplayName("zh-CN", { id: "test-hvac", names: { en: "HVAC" } }),
    ).toBe("HVAC");
  });

  it("names 两种语言都有：用当前语言的名称", () => {
    expect(
      categoryDisplayName("en", {
        id: "test-hvac",
        names: { en: "HVAC", "zh-CN": "暖通空调" },
      }),
    ).toBe("HVAC");
    expect(
      categoryDisplayName("zh-CN", {
        id: "test-hvac",
        names: { en: "HVAC", "zh-CN": "暖通空调" },
      }),
    ).toBe("暖通空调");
  });

  it("当前语言的名称是空串时回落到其他语言", () => {
    expect(
      categoryDisplayName("en", {
        id: "test-hvac",
        names: { en: "  ", "zh-CN": "暖通空调" },
      }),
    ).toBe("暖通空调");
  });

  it.each([
    ["names 缺失", { id: "test-hvac" }],
    ["names 为空对象", { id: "test-hvac", names: {} }],
    ["所有语言的值都是空串", { id: "test-hvac", names: { en: "", "zh-CN": " " } }],
  ])("%s：回退到 key（id）", (_label, category) => {
    expect(categoryDisplayName("en", category)).toBe("test-hvac");
  });

  it("names 的值不是字符串：跳过该键，回退到 key", () => {
    expect(
      categoryDisplayName("en", {
        id: "test-hvac",
        names: { en: 42 as unknown as string },
      }),
    ).toBe("test-hvac");
  });

  it("id 是原型键（constructor / __proto__）：不命中原型，回退到 names / key", () => {
    // i18n 字典里没有这些键，不能把 Object.prototype.constructor 之类当文案。
    expect(categoryDisplayName("en", { id: "constructor" })).toBe("constructor");
    expect(categoryDisplayName("en", { id: "__proto__" })).toBe("__proto__");
    expect(
      categoryDisplayName("en", { id: "constructor", names: { en: "Custom" } }),
    ).toBe("Custom");
  });

  it("names 里继承来的原型键不算自有名称（Object.hasOwn）", () => {
    // Object.create 返回 any：显式标成 Record<string, string> 再传入，
    // 模拟「键在原型上、不在自有键里」的畸形输入。
    const inherited: Record<string, string> = Object.create({
      en: "Inherited EN",
      "zh-CN": "继承来的中文",
    });
    expect(categoryDisplayName("en", { id: "test-hvac", names: inherited })).toBe(
      "test-hvac",
    );
  });
});
