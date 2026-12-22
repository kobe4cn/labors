// 资料页城区 combobox（#2460，资料页城区选择 2/4）：先选城市、再选城区
// 的下半截——可输入过滤的城区下拉。只在路由水合后渲染，SSR 与未开 JS 的
// 退路是路由里保留的两个原生 Input（同名字段 homeSuburb，服务端校验
// 不变）。名单由路由下发（loader 下发的当前城市名单，换城市后是
// /worker/suburbs 的响应），组件不 import nz-suburbs——约 234KB 的表
// 数据不能进客户端包（smoke:prod 的 bundle 特征串检查）；界面文案全部
// 经 props 传入（写法同 requester/address-suggestion-list，组件里不写
// 死文字）。结构照 ADR 0011 的发布页地址 combobox：input role=combobox +
// role=listbox / role=option + aria-activedescendant，方向键循环移动
// 高亮（复用 address-autofill 的 nextActiveIndex）、Enter 选中高亮项、
// Esc 关闭；点击选中 onMouseDown preventDefault（否则输入框先失焦把
// 下拉关掉，#1071 部分 3）。
// 过滤与回填匹配大小写、长音符号都不敏感：LINZ 规范名带 macron，键盘
// 打不出 ō，输入 otahuhu 也要能搜到并回填成 Ōtāhuhu。
import { useEffect, useId, useState } from "react";
import type { KeyboardEvent } from "react";

import { nextActiveIndex } from "../requester/address-autofill";
import { Input } from "../ui/field";

export interface SuburbComboboxProps {
  /** 提交字段名：与 SSR 退路的 Input 同名（homeSuburb），表单没有 intent。 */
  name: string;
  /** 受控值：回填的规范名、400 回显的用户原文或正在输入的文字。 */
  value: string;
  onChange: (value: string) => void;
  /** 当前城市的城区名单（规范名、已排序），由路由下发。 */
  suburbs: readonly string[];
  /** Field render prop 交出的控件属性，原样展开（同 Input 的 {...control}）。 */
  id: string;
  "aria-describedby"?: string;
  "aria-invalid"?: "true";
  disabled?: boolean;
  maxLength?: number;
  /** 下拉的 aria-label，由路由用 t() 取。 */
  listLabel: string;
  /** 名单里没有匹配项时的提示，由路由用 t() 取。 */
  noMatchText: string;
}

/** 折叠用于比较的名字：NFD 分解后剥掉组合符号（ō→o）再转小写。 */
function foldName(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** 过滤名单：大小写与长音符号不敏感的包含匹配；空查询返回全名单（打开
 *  下拉先看到全部，再输入收窄）。返回副本，不改传入名单。 */
export function filterSuburbOptions(
  suburbs: readonly string[],
  text: string,
): string[] {
  const query = foldName(text);
  if (query === "") return [...suburbs];
  return suburbs.filter((suburb) => foldName(suburb).includes(query));
}

/** 名单里找同值（回填用）：不区分大小写与长音符号，返回名单里的规范
 *  写法；找不到（400 回显的原文不是规范名）返回 undefined，调用方原样
 *  显示原文——服务端校验不变，照样会拦下查不到的组合。 */
export function matchOption(
  list: readonly string[],
  value: string,
): string | undefined {
  const folded = foldName(value);
  return list.find((item) => foldName(item) === folded);
}

/** 换城市后的选中值：城区属于城市，换成别的城市（含换回没选）一律清空
 *  已选城区；重选同一个城市不算切换，保留城区。路由在 onChange 里调用。 */
export function applyCityChange(
  current: { city: string; suburb: string },
  nextCity: string,
): { city: string; suburb: string } {
  return {
    city: nextCity,
    suburb: nextCity === current.city ? current.suburb : "",
  };
}

/** 下拉该显示什么：options 是过滤后的选项；showNoMatch 是「没有选项、
 *  输入非空」时的无匹配提示（空输入只是还没筛，不算无匹配）。 */
export function suburbDropdown(
  suburbs: readonly string[],
  text: string,
): { options: string[]; showNoMatch: boolean } {
  const options = filterSuburbOptions(suburbs, text);
  return {
    options,
    showNoMatch: options.length === 0 && text.trim() !== "",
  };
}

/** 输入框按键要做的事（纯函数，node 环境可测回车选中，#52 不引入
 *  jsdom）：Esc 关闭；方向键打开并循环移动高亮；Enter 只在有高亮项时
 *  选中（没有高亮让表单照常提交）；其他键不处理。 */
export type SuburbKeyAction =
  | { type: "close" }
  | { type: "move"; index: number }
  | { type: "select"; suburb: string }
  | { type: "none" };

export function suburbKeyAction(
  key: string,
  activeIndex: number,
  options: readonly string[],
): SuburbKeyAction {
  switch (key) {
    case "Escape":
      return { type: "close" };
    case "ArrowDown":
    case "ArrowUp":
      return {
        type: "move",
        index: nextActiveIndex(key, activeIndex, options.length),
      };
    case "Enter": {
      const suburb = options[activeIndex];
      return suburb === undefined ? { type: "none" } : { type: "select", suburb };
    }
    default:
      return { type: "none" };
  }
}

export interface SuburbOptionListProps {
  /** 页面用 useId 生成的列表 id：输入框的 aria-controls 指向它。 */
  listId: string;
  options: readonly string[];
  /** 当前高亮项下标，-1 表示无高亮（写法同 AddressSuggestionList）。 */
  activeIndex: number;
  /** 选中候选（点击或 Enter 都汇到调用方这一个回调）。 */
  onSelect: (suburb: string) => void;
  /** 列表的 aria-label，由路由用 t() 取（界面文案不写死在组件里）。 */
  label: string;
}

/** 城区下拉列表（props 全部传入，渲染测试不用 jsdom，写法同
 *  AddressSuggestionList）：候选项只有一层 option 语义——li 里不嵌套
 *  button、不带 tabIndex，Tab 也不停在候选上；方向键高亮与 Enter 选中
 *  由输入框的 onKeyDown 处理（aria-activedescendant 指向 option 的 id）。 */
export function SuburbOptionList({
  listId,
  options,
  activeIndex,
  onSelect,
  label,
}: SuburbOptionListProps) {
  return (
    <ul
      id={listId}
      role="listbox"
      aria-label={label}
      // 限高可滚动：一个城市的城区可达上百项（Auckland 约 175），
      // 不限高会把整页撑开、把下面的字段推出屏幕。
      className="mt-1 flex max-h-64 flex-col overflow-y-auto rounded-control border border-input bg-card"
    >
      {options.map((suburb, index) => (
        <li
          key={suburb}
          id={`${listId}-option-${index}`}
          role="option"
          aria-selected={index === activeIndex}
          // mousedown 先于 blur：不 preventDefault 的话输入框先失焦把
          // 下拉关掉，click 落空（#1071 部分 3）。
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onSelect(suburb)}
          // 方向键高亮要看得见：与 hover 同色（写法同 AddressSuggestionList）。
          // min-h-11：触控目标不低于 44px。
          className={`flex min-h-11 cursor-pointer items-center px-3 py-2 text-left text-sm hover:bg-muted ${index === activeIndex ? "bg-muted" : ""}`}
        >
          {suburb}
        </li>
      ))}
    </ul>
  );
}

export function SuburbCombobox({
  name,
  value,
  onChange,
  suburbs,
  id,
  "aria-describedby": describedBy,
  "aria-invalid": invalid,
  disabled = false,
  maxLength,
  listLabel,
  noMatchText,
}: SuburbComboboxProps) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const { options, showNoMatch } = suburbDropdown(suburbs, value);
  // 列表限高可滚动后，方向键移到视野外的选项要跟着滚进来（jsdom 没有
  // scrollIntoView，用可选调用）。
  useEffect(() => {
    if (!open || activeIndex < 0) return;
    document
      .getElementById(`${listId}-option-${activeIndex}`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex, listId]);

  const select = (suburb: string) => {
    onChange(suburb);
    setActiveIndex(-1);
    setOpen(false);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const action = suburbKeyAction(event.key, activeIndex, options);
    switch (action.type) {
      case "close":
        setOpen(false);
        break;
      case "move":
        // 光标别跟着方向键跳到输入首尾；关着时按方向键先打开。
        event.preventDefault();
        setOpen(true);
        setActiveIndex(action.index);
        break;
      case "select":
        // 只在真有高亮项时吞掉 Enter（写法同发布页地址 combobox）。
        event.preventDefault();
        select(action.suburb);
        break;
      case "none":
        break;
    }
  };

  return (
    <div>
      <Input
        id={id}
        name={name}
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
          setActiveIndex(-1);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        // 失焦（含点外面）关闭；候选的 onMouseDown 有 preventDefault，
        // 点候选不会先触发这里。
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
        // combobox 语义（#1071 部分 3）：aria 属性不与 {...control} 的
        // id / aria-describedby / aria-invalid 冲突。
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={
          open && activeIndex >= 0
            ? `${listId}-option-${activeIndex}`
            : undefined
        }
        aria-describedby={describedBy}
        aria-invalid={invalid}
        disabled={disabled}
        autoComplete="off"
        maxLength={maxLength}
      />
      {open && options.length > 0 && (
        <SuburbOptionList
          listId={listId}
          options={options}
          activeIndex={activeIndex}
          onSelect={select}
          label={listLabel}
        />
      )}
      {open && showNoMatch && (
        <div className="mt-1 rounded-control border border-input bg-card px-3 py-2 text-sm text-muted-foreground">
          {noMatchText}
        </div>
      )}
    </div>
  );
}
