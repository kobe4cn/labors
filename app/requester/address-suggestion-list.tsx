// 发布页地址候选下拉列表（#1157，#1098 拆 3/4，ADR 0011）：从
// requester.jobs.new 抽出，props 可直接传值，渲染测试不用 jsdom 也能渲染
//（#52 决定）。候选项只有一层 option 语义（#1157）：li 里不嵌套 button、
// 不带 tabIndex——读屏只读到 option，Tab 也不停在候选上；点击选中靠 li 的
// onClick，onMouseDown 只 preventDefault，防止输入框先失焦把下拉关掉
//（#1071 部分 3）。键盘的方向键高亮与 Enter 选中由页面的
// onStreetKeyDown 处理（aria-activedescendant 指向 option 的 id）。
import type { AddressSuggestion } from "../core/ports/address-lookup";

export interface AddressSuggestionListProps {
  /** 页面用 useId 生成的列表 id：街道框的 aria-controls 指向它。 */
  listId: string;
  suggestions: readonly AddressSuggestion[];
  /** 当前高亮项下标，-1 表示无高亮（#1071 部分 3）。 */
  activeIndex: number;
  /** false 时列表 display:none——容器常驻便于 SSR 断言与样式稳定（#830）。 */
  open: boolean;
  /** 选中候选（点击或 Enter 都汇到页面这一个回调）。 */
  onSelect: (suggestion: AddressSuggestion) => void;
  /** 列表的 aria-label，由页面用 t() 取（界面文案不写死在组件里）。 */
  label: string;
}

export function AddressSuggestionList({
  listId,
  suggestions,
  activeIndex,
  open,
  onSelect,
  label,
}: AddressSuggestionListProps) {
  return (
    <ul
      id={listId}
      role="listbox"
      aria-label={label}
      className={`flex flex-col overflow-hidden rounded-control border border-input bg-card ${open ? "" : "hidden"}`}
    >
      {suggestions.map((suggestion, index) => (
        <li
          key={suggestion.id}
          id={`${listId}-option-${index}`}
          role="option"
          aria-selected={index === activeIndex}
          // mousedown 先于 blur：不 preventDefault 的话输入框先失焦把
          // 下拉关掉，click 落空（#1071 部分 3）。
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onSelect(suggestion)}
          // 方向键高亮要看得见（#1071 验收补）：与 hover 同色。
          className={`cursor-pointer px-3 py-2 text-left text-sm hover:bg-muted ${index === activeIndex ? "bg-muted" : ""}`}
        >
          {suggestion.label}
        </li>
      ))}
    </ul>
  );
}
