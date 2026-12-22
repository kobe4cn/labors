// 城区 combobox 测试（#2460，资料页城区选择 2/4）：过滤、回填匹配、
// 换城市清空是无 DOM 依赖的纯函数，node 环境直接断言；组件结构
//（combobox / listbox / option 语义、aria 透传）用 renderToStaticMarkup
// 断言 HTML（#52 决定：项目不引入 jsdom，写法同
// app/requester/address-suggestion-list.test.tsx）。方向键移动高亮复用
// address-autofill 的 nextActiveIndex，循环行为已在那个模块测试覆盖。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  SuburbCombobox,
  SuburbOptionList,
  applyCityChange,
  filterSuburbOptions,
  matchOption,
  suburbDropdown,
  suburbKeyAction,
} from "./suburb-combobox";

// Auckland 城区的代表性子集（LINZ 规范名，含 macron）。
const AUCKLAND: readonly string[] = [
  "Grey Lynn",
  "Manukau City Centre",
  "Mount Wellington",
  "Ōtāhuhu",
  "Ōtara",
];
const WELLINGTON: readonly string[] = ["Te Aro", "Thorndon"];

describe("filterSuburbOptions（#2460：可输入过滤）", () => {
  it("输入 manu 只剩名单里包含 manu 的项（验收标准 1）", () => {
    expect(filterSuburbOptions(AUCKLAND, "manu")).toEqual([
      "Manukau City Centre",
    ]);
  });

  it("大小写不敏感：MANU 同样命中", () => {
    expect(filterSuburbOptions(AUCKLAND, "MANU")).toEqual([
      "Manukau City Centre",
    ]);
  });

  it("长音符号不敏感：键盘打不出 ō，输入 ota 也能命中 Ōtāhuhu", () => {
    expect(filterSuburbOptions(AUCKLAND, "ota")).toEqual(["Ōtāhuhu", "Ōtara"]);
  });

  it("空查询返回全名单，顺序不变", () => {
    expect(filterSuburbOptions(AUCKLAND, "")).toEqual(AUCKLAND);
  });

  it("没有匹配返回空列表（由 suburbDropdown 落成无匹配提示）", () => {
    expect(filterSuburbOptions(AUCKLAND, "nowhere")).toEqual([]);
  });

  it("只含名单里有的城区：Wellington 的名单筛不出 Auckland 城区（验收标准 2）", () => {
    expect(filterSuburbOptions(WELLINGTON, "manu")).toEqual([]);
    expect(filterSuburbOptions(WELLINGTON, "te")).toEqual(["Te Aro"]);
  });

  it("返回副本，不改传入名单", () => {
    const list = ["Te Aro"];
    const result = filterSuburbOptions(list, "");
    expect(result).not.toBe(list);
    expect(list).toEqual(["Te Aro"]);
  });
});

describe("suburbDropdown（下拉内容：选项与无匹配提示）", () => {
  it("有选项时不显示无匹配提示", () => {
    expect(suburbDropdown(AUCKLAND, "manu")).toEqual({
      options: ["Manukau City Centre"],
      showNoMatch: false,
    });
  });

  it("输入非空且无选项时显示无匹配提示", () => {
    expect(suburbDropdown(AUCKLAND, "nowhere")).toEqual({
      options: [],
      showNoMatch: true,
    });
  });

  it("空输入只是还没筛，不算无匹配（打开先看到全名单）", () => {
    expect(suburbDropdown(AUCKLAND, "")).toEqual({
      options: AUCKLAND,
      showNoMatch: false,
    });
    expect(suburbDropdown([], "")).toEqual({ options: [], showNoMatch: false });
  });
});

describe("matchOption（#2460：旧资料回填匹配）", () => {
  it("大小写不同匹配到名单里的规范写法", () => {
    expect(matchOption(AUCKLAND, "grey lynn")).toBe("Grey Lynn");
    expect(matchOption(WELLINGTON, "TE ARO")).toBe("Te Aro");
  });

  it("长音符号不同匹配到规范写法（旧资料 otahuhu → Ōtāhuhu）", () => {
    expect(matchOption(AUCKLAND, "otahuhu")).toBe("Ōtāhuhu");
  });

  it("不是名单里的值返回 undefined（原文原样显示在输入框）", () => {
    expect(matchOption(AUCKLAND, "Manukau")).toBeUndefined();
    expect(matchOption([], "Te Aro")).toBeUndefined();
  });

  it("空串返回 undefined", () => {
    expect(matchOption(AUCKLAND, "")).toBeUndefined();
  });
});

describe("applyCityChange（#2460：切换城市清空已选城区）", () => {
  it("换城市清空已选城区（验收标准 2）", () => {
    expect(
      applyCityChange({ city: "Auckland", suburb: "Ōtāhuhu" }, "Wellington"),
    ).toEqual({ city: "Wellington", suburb: "" });
  });

  it("换回没选（空串）也清空", () => {
    expect(
      applyCityChange({ city: "Auckland", suburb: "Ōtāhuhu" }, ""),
    ).toEqual({ city: "", suburb: "" });
  });

  it("重选同一个城市不算切换，保留城区", () => {
    expect(
      applyCityChange({ city: "Auckland", suburb: "Ōtāhuhu" }, "Auckland"),
    ).toEqual({ city: "Auckland", suburb: "Ōtāhuhu" });
  });
});

describe("suburbKeyAction（#2460：键盘选中）", () => {
  it("输入 manu、按下键高亮第一项、回车选中 Manukau City Centre（验收标准 1）", () => {
    const options = filterSuburbOptions(AUCKLAND, "manu");
    expect(options).toEqual(["Manukau City Centre"]);
    const move = suburbKeyAction("ArrowDown", -1, options);
    expect(move).toEqual({ type: "move", index: 0 });
    expect(suburbKeyAction("Enter", 0, options)).toEqual({
      type: "select",
      suburb: "Manukau City Centre",
    });
  });

  it("回车选中的是高亮项，不是第一项", () => {
    expect(suburbKeyAction("Enter", 2, AUCKLAND)).toEqual({
      type: "select",
      suburb: "Mount Wellington",
    });
  });

  it("没有高亮时回车不处理（表单照常提交原文）", () => {
    expect(suburbKeyAction("Enter", -1, AUCKLAND)).toEqual({ type: "none" });
  });

  it("名单变短后旧高亮越界：回车不处理，不选到别的项", () => {
    expect(suburbKeyAction("Enter", 3, ["Te Aro"])).toEqual({ type: "none" });
  });

  it("上键从无高亮落到最后一项；Esc 关闭；其他键不处理", () => {
    expect(suburbKeyAction("ArrowUp", -1, AUCKLAND)).toEqual({
      type: "move",
      index: AUCKLAND.length - 1,
    });
    expect(suburbKeyAction("Escape", 0, AUCKLAND)).toEqual({ type: "close" });
    expect(suburbKeyAction("a", 0, AUCKLAND)).toEqual({ type: "none" });
  });
});

function renderCombobox(
  overrides: Partial<Parameters<typeof SuburbCombobox>[0]> = {},
): string {
  return renderToStaticMarkup(
    createElement(SuburbCombobox, {
      name: "homeSuburb",
      value: "Ōtāhuhu",
      onChange: () => {},
      suburbs: AUCKLAND,
      id: "suburb-input",
      maxLength: 100,
      listLabel: "Suburb options",
      noMatchText: "No matching suburb",
      ...overrides,
    }),
  );
}

describe("SuburbCombobox 渲染（水合后）", () => {
  it("输入框是 role=combobox，带同名字段与 aria-controls，关着时不渲染下拉", () => {
    const html = renderCombobox();

    // 先断言输入框存在且带提交字段名，后面的否定断言才不空过（#1101）。
    expect(html).toContain('role="combobox"');
    expect(html).toContain('name="homeSuburb"');
    expect(html).toContain('value="Ōtāhuhu"');
    expect(html).toContain('aria-expanded="false"');
    const controls = html.match(/aria-controls="([^"]+)"/);
    expect(controls).not.toBeNull();
    // 关着时下拉与提示都不渲染。
    expect(html).not.toContain('role="listbox"');
    expect(html).not.toContain("No matching suburb");
  });

  it("Field 控件属性透传：aria-invalid 与 aria-describedby", () => {
    const html = renderCombobox({
      "aria-invalid": "true",
      "aria-describedby": "suburb-input-error",
    });

    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="suburb-input-error"');
  });
});

function renderOptionList(activeIndex: number): string {
  return renderToStaticMarkup(
    createElement(SuburbOptionList, {
      listId: "suburb-list",
      options: AUCKLAND.slice(0, 3),
      activeIndex,
      onSelect: () => {},
      label: "Suburb options",
    }),
  );
}

describe("SuburbOptionList 渲染", () => {
  it("外层 role=listbox 带 id 与 aria-label，每项一层 role=option，不嵌套 button、不带 tabIndex", () => {
    const html = renderOptionList(-1);

    const listbox = html.match(/<ul[^>]*role="listbox"[^>]*>/)?.[0] ?? "";
    expect(listbox).not.toBe("");
    expect(listbox).toContain('id="suburb-list"');
    expect(listbox).toContain('aria-label="Suburb options"');
    const options = html.match(/role="option"/g) ?? [];
    expect(options).toHaveLength(3);
    expect(html).not.toContain("<button");
    expect(html).not.toContain("tabindex");
    // 文本是城区名本身。
    expect(html).toContain("Manukau City Centre");
  });

  it("高亮项 aria-selected，option id 与 aria-activedescendant 依赖的格式一致", () => {
    const html = renderOptionList(1);

    expect(html).toContain('id="suburb-list-option-1"');
    const selected = html.match(/aria-selected="true"/g) ?? [];
    expect(selected).toHaveLength(1);
    expect(html).toContain('aria-selected="false"');
  });
});
