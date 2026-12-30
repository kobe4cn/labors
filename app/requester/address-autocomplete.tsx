// 发布页地址联想补全 hook（#1834，ADR 0011 / 0017）：从
// requester.jobs.new 抽出（原 #830、#1071、#1833 的交互逻辑），取货、送达
// 两组地址各调一次，两组的 fetcher、ref 与 state 完全独立。差异由调用方
// 以参数表达：四个字段的初值（400 回填 / 返回修改 / prefill）、候选 id
// 初值，以及「手改哪个字段要清候选 id」——取货 city 不清是 #1833 起的
// 现有行为（服务端回查比对还有兜底），送达按票要求四个都清。
// 无 .server 依赖，可进客户端 bundle；suggest / resolve 只在浏览器里发
//（POST 到 /requester/address-lookup，#441 人的决定：地址不进 URL），
// SSR 渲染 idle 态，候选为空、下拉隐藏。
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
} from "react";
import { useFetcher } from "react-router";
import type { action as lookupAction } from "../routes/requester.address-lookup";
import type { AddressSuggestion } from "../core/ports/address-lookup";
import {
  applyResolvedAddress,
  mergeResolved,
  nextActiveIndex,
  parseSuggestions,
  shouldShowSuggestions,
  shouldSkipNextSuggest,
  type AddressHintKey,
  type ResolvedAddressFields,
} from "./address-autofill";
import { isNoMatchResult } from "./address-no-match";
import { listBottomHidden } from "./address-list-visibility";

/** 四个地址字段的值（发布页受控 input 的值；键按语义，不绑表单字段名）。 */
export interface AddressFieldValues {
  street: string;
  suburb: string;
  city: string;
  postcode: string;
}

/** 手改哪个字段要清候选 id 的开关（键同 AddressFieldValues）。 */
export type ClearsLookupId = Record<keyof AddressFieldValues, boolean>;

export interface UseAddressAutocompleteOptions {
  /** 四个字段的初值（发布页 fieldValue 的结果）。 */
  initial: AddressFieldValues;
  /** 候选 id 初值（values?.addressLookupId / values?.dropoffLookupId）。 */
  initialLookupId: string;
  /** 手改哪个字段清候选 id（见模块注释：取货与送达不同）。 */
  clearsLookupId: ClearsLookupId;
  /**
   * 用户改了这一组地址（四个字段的 onChange、选中候选）时回调（#2424）：
   * 发布页用它记「改过的字段」，立即清掉这组地址上的提交错误。resolve
   * 回查的自动回填不是用户改动，不调它——那一下不该清错误。
   */
  onEdit?: () => void;
  /**
   * 慢水合读回（#3553）：水合前用户已填的四个地址字段，由发布页的
   * preHydrationValue 从本页表单读回；undefined = 不写回（测试等无表单
   * 场景）。初值仍走 initial（首次渲染必须与 SSR 一致），读回值在水合后
   * 的 layout effect 里写回，见下面的实现。
   */
  preHydration?: AddressFieldValues;
}

/**
 * 一组地址（取货或送达）的联想补全状态与交互。返回值直接喂给发布页：
 * 四个受控值 + 各字段的 onChange（按 clearsLookupId 清 id；street 另清
 * 提示与高亮）、候选 id、street 的 combobox 属性来源（onStreetKeyDown /
 * closeSuggestions）、下拉 props（listId / suggestions / activeIndex /
 * suggestionsOpen / selectSuggestion）、补全提示键，以及要绑到街道框上的
 * streetRef（#2452 键盘下的候选滚动）。
 */
export function useAddressAutocomplete({
  initial,
  initialLookupId,
  clearsLookupId,
  onEdit,
  preHydration,
}: UseAddressAutocompleteOptions) {
  const [street, setStreet] = useState(initial.street);
  const [suburb, setSuburb] = useState(initial.suburb);
  const [city, setCity] = useState(initial.city);
  const [postcode, setPostcode] = useState(initial.postcode);
  // 选中的候选 id（#1833）：selectSuggestion 记下，随 hidden 字段提交，
  // 发布时服务端按它回查详情、一致才存坐标。手改清 id 的范围见参数注释；
  // 服务端回查还有比对兜底。
  const [lookupId, setLookupId] = useState(initialLookupId);
  // 候选地址下拉（#830，ADR 0011）：suggest / resolve 各用一个 fetcher。
  const suggestFetcher = useFetcher<typeof lookupAction>();
  const resolveFetcher = useFetcher<typeof lookupAction>();
  const [suggestions, setSuggestions] = useState<AddressSuggestion[]>([]);
  // 地址补全提示键（#1156）：unmatched 与 ok 缺字段各有文案，undefined 是
  // 不提示。存键而不是布尔——渲染时按键取 t()。
  const [hintKey, setHintKey] = useState<AddressHintKey | undefined>(
    undefined,
  );
  // combobox 高亮项（#1071 部分 3）：-1 表示无高亮；候选刷新、重新输入、
  // 选中、Esc、失焦时重置。
  const [activeIndex, setActiveIndex] = useState(-1);
  // 返回 0 条候选的那次 suggest 的 query（#2451）；undefined 即无提示。
  const [noMatchQuery, setNoMatchQuery] = useState<string | undefined>(
    undefined,
  );
  // 选中候选后 resolve 会改写 street，别让 suggest 效应立刻拿完整地址再
  // 查一轮候选（下拉刚关上又弹出来）：跳过紧随其后的那一次。
  const skipNextSuggestRef = useRef(false);
  // 慢水合写回的街道（#3553）：写回不是用户输入，street ≥3 字时不跳过的
  // 话 suggest 效应会在 300ms 后自己发候选查询、弹出下拉。这里不能沿用
  // 上面的布尔标记：React 会先 flush 挂载 commit 的 passive effects 再做
  // 写回触发的同步重渲染，挂载首跑（street 还是初值）就把标记消费掉，
  // 写回那一次照发请求；无条件置位还会吞掉 400 回填后街道 ≥3 字的自动
  // 联想（#1071 同类的标记卡住）。改记写回值，suggest 效应里跳过
  // 「street 等于写回值」的那一次并当场消费：400 回填 / 客户端导航读回
  // 值等于初值，不记、挂载首跑照旧；写回后用户清空重输同样的街道会经过
  // onStreetChange，值来自用户输入，照常联想。
  const hydratedStreetRef = useRef<string | undefined>(undefined);
  // 发起 suggest 时的 query（#1071 部分 1）：suggest 响应不回带 q，fetcher
  // 加载完也拿不到，只能自己记。晚到的响应回来时，渲染层用「当前街道仍
  // 等于这个 query」决定下拉要不要弹（shouldShowSuggestions）。
  const lastSuggestQueryRef = useRef<string | undefined>(undefined);
  // 点击候选时四个地址字段的快照（#1071 部分 2）：resolve 返回时与当前值
  // 比对（mergeResolved），用户手改过任一字段就整组不回填、不提示。
  const resolveSnapshotRef = useRef<ResolvedAddressFields | undefined>(
    undefined,
  );
  // 慢水合读回（#3553）：只在挂载后的第一个 layout effect 里写回一次，
  // 首次渲染仍用 initial（与 SSR 一致，直接当受控初值会 hydration
  // mismatch）。street 与初值不同才记进 hydratedStreetRef（suggest 效应
  // 据此跳过写回那一次，见上面 ref 的注释），不调 onEdit（不
  // markChanged、不清错误），不动 lookupId（读回值没有候选 id，服务端
  // 照旧按地址文本回查比对兜底）。
  useLayoutEffect(() => {
    if (preHydration === undefined) return;
    if (preHydration.street !== street) {
      hydratedStreetRef.current = preHydration.street;
    }
    setStreet(preHydration.street);
    setSuburb(preHydration.suburb);
    setCity(preHydration.city);
    setPostcode(preHydration.postcode);
  }, [preHydration]);
  // 输入 3 个以上字符（trim 后）防抖约 300ms 才查候选；更短不发请求、清空
  // 候选。setTimeout 在浏览器端组件里跑，不受多实例部署约束。
  useEffect(() => {
    if (skipNextSuggestRef.current) {
      skipNextSuggestRef.current = false;
      return;
    }
    if (
      hydratedStreetRef.current !== undefined &&
      street === hydratedStreetRef.current
    ) {
      hydratedStreetRef.current = undefined;
      return;
    }
    const query = street.trim();
    if (query.length < 3) {
      setSuggestions([]);
      setNoMatchQuery(undefined);
      setActiveIndex(-1);
      return;
    }
    const timer = setTimeout(() => {
      // 提交时才记 query：防抖期间用户继续输入的话，记的应该是真正发出去
      // 的那一次。
      lastSuggestQueryRef.current = query;
      suggestFetcher.submit(
        { intent: "suggest", q: query },
        { method: "post", action: "/requester/address-lookup" },
      );
    }, 300);
    return () => clearTimeout(timer);
    // suggestFetcher 故意不进依赖：它的对象身份随 fetcher 状态变化，进了
    // 会让每次状态翻动都重置防抖并重复提交（闭包里的 submit 绑定的是同
    // 一个 router 实例，不会过期）。
  }, [street]);
  // suggest 返回：unavailable / 结构不对时 parseSuggestions 给空数组——
  // 下拉隐藏、不报错，表单照常手动输入（#830 验收标准 2）。晚到的响应
  // 仍会 set 候选，但下拉弹不弹由渲染层的 shouldShowSuggestions 挡
  //（#1071 部分 1：街道删短或已选中候选后不弹）。
  const suggestData = suggestFetcher.data;
  useEffect(() => {
    if (suggestData === undefined) return;
    setSuggestions(parseSuggestions(suggestData));
    setNoMatchQuery(
      isNoMatchResult(suggestData) ? lastSuggestQueryRef.current : undefined,
    );
    setActiveIndex(-1);
  }, [suggestData]);
  // resolve 返回：ok 时把四个字段写进 state（suburb / 城市已是 LINZ 中心点
  // 表的规范名）；unmatched（#969 部分 2，原 #955）时只写上游给的街道和
  // 邮编，suburb / 城市保持用户已填的值、留给手动填，并挂「没能自动识别」
  // 提示；ok 但缺字段（#1156）整组拒收、挂「没能自动补全」提示；
  // unavailable / 结构不对时不动字段也不提示（applyResolvedAddress
  // 的防御见该模块注释）。回填前先与点击时的快照比对（#1071 部分 2，
  // 原 #1072）：返回前用户手改过任一地址框就整组放弃、也不提示，不覆盖
  // 手改的字段。
  const resolveData = resolveFetcher.data;
  useEffect(() => {
    if (resolveData === undefined) return;
    const snapshot = resolveSnapshotRef.current;
    if (snapshot === undefined) return;
    const applied = applyResolvedAddress(resolveData);
    // 内层 hintKey 与上面的 state 同名（原文如此），解构成 resolvedHintKey
    // 区分，别让遮蔽把两处混起来。
    const { fields, hintKey: resolvedHintKey } = mergeResolved(
      snapshot,
      {
        addressStreet: street,
        addressSuburb: suburb,
        addressCity: city,
        addressPostcode: postcode,
      },
      applied,
    );
    if (fields.addressStreet !== undefined) {
      // 回填的街道会触发上面的 suggest effect（拿完整地址再查一轮候选，
      // 下拉刚关上又弹出来）：跳过紧随其后的那一次。只有值真的变了才置：
      // 值相同时 React 不重跑 effect，无脑置 true 会让 ref 卡住、吞掉用户
      // 下一次输入的候选查询（#1071 部分 1）。
      skipNextSuggestRef.current = shouldSkipNextSuggest(
        street,
        fields.addressStreet,
      );
      setStreet(fields.addressStreet);
    }
    if (fields.addressSuburb !== undefined) {
      setSuburb(fields.addressSuburb);
    }
    if (fields.addressCity !== undefined) {
      setCity(fields.addressCity);
    }
    if (fields.addressPostcode !== undefined) {
      setPostcode(fields.addressPostcode);
    }
    setSuggestions([]);
    setActiveIndex(-1);
    // undefined（unavailable / 整组放弃）就是清掉提示。
    setHintKey(resolvedHintKey);
  }, [resolveData]);
  // 下拉显隐（#1071 部分 1）：不能只看有没有候选——晚到的 suggest 响应
  // 回来时街道可能已删短（<3）或已选中候选，用 shouldShowSuggestions
  // （当前街道 trim 后 ≥3 且等于发起查询的 query）挡掉；键盘导航
  //（#1071 部分 3）也用同一条件。#1098 拆 1（#1155）：新一轮 suggest 在途
  //（fetcher 非 idle）时下拉收起，不显示上一轮的旧候选。ref 只在事件 /
  // 定时器回调里写，渲染读它只为挡晚到的响应。
  const listId = useId();
  const suggestionsOpen =
    suggestions.length > 0 &&
    shouldShowSuggestions(
      street,
      lastSuggestQueryRef.current,
      suggestFetcher.state !== "idle",
    );
  // 「没有找到」提示（#2451）与下拉同一套时效条件（在途、晚到、街道已改
  // 都不显示），但比对的是「返回 0 条的那次 query」而不是
  // lastSuggestQueryRef：失焦 / Esc 会让后者失效，而提示正是叫用户离开
  // 街道框去手动填下面各栏，不能一失焦就没了。
  const noMatch = shouldShowSuggestions(
    street,
    noMatchQuery,
    suggestFetcher.state !== "idle",
  );
  // 街道框 ref（#2452）：候选列表落到软键盘 / TabBar 下面时，滚动用它
  // 定位，调用方把它绑在街道 <Input> 上。
  const streetRef = useRef<HTMLInputElement>(null);
  // 手机软键盘弹出后可见区域只剩上半屏（#2452）：候选下拉从收起变展开的
  // 那一刻，若列表底部已落出可见区（visualViewport 被键盘顶小，或被 main
  // 之外的 TabBar 遮住），把街道框滚到可视区上方，前几条候选就看得见。
  // 焦点留在街道框不劫持，用户继续输入仍落在原处。只在 false→true 判断
  // 一次，免得每输入一个字就跳。列表此前是 display:none（AddressSuggestionList
  // 收起时 hidden），effect 在渲染之后跑才能读到真实的 rect。真正的滚动
  // 容器是内层 <main class="overflow-y-auto">，scrollIntoView 由它接手；
  // window.scrollTo 滚的是外层 document，滚不到。
  const prevSuggestionsOpenRef = useRef(false);
  useEffect(() => {
    const wasOpen = prevSuggestionsOpenRef.current;
    prevSuggestionsOpenRef.current = suggestionsOpen;
    if (wasOpen || !suggestionsOpen) return;
    const list = document.getElementById(listId);
    if (list === null) return;
    // visualViewport 的底边是键盘上方的可见底边（offsetTop + height）；
    // 老浏览器没有它时回落到 innerHeight。再与内层 main 的底边取小：
    // TabBar 在 main 之外，只看视口会漏掉被 TabBar 遮住的列表。
    const viewport = window.visualViewport;
    const visualBottom = viewport
      ? viewport.offsetTop + viewport.height
      : window.innerHeight;
    const main = streetRef.current?.closest("main");
    const mainBottom = main?.getBoundingClientRect().bottom ?? visualBottom;
    const listBottom = list.getBoundingClientRect().bottom;
    if (listBottomHidden(listBottom, Math.min(visualBottom, mainBottom))) {
      streetRef.current?.scrollIntoView({ block: "start" });
    }
  }, [suggestionsOpen, listId]);
  // 用户主动关闭下拉（选中候选、Esc、失焦）：清空候选并让 query 记录
  // 失效——在途的 suggest 返回后 shouldShowSuggestions 不成立，下拉不再
  // 弹出来（#1071 部分 1、3）。suggest / resolve 返回的 effect 不调它，
  // 只清候选：resolve 晚到时不能把用户新一轮输入记下的 query 清掉。
  const closeSuggestions = () => {
    setSuggestions([]);
    setActiveIndex(-1);
    lastSuggestQueryRef.current = undefined;
  };
  // 选中候选（点击或 Enter）：关闭下拉（含 query 失效），同时存四个字段
  // 的快照供 resolve 返回时比对（#1071 部分 2），并记下候选 id（#1833）
  // 供发布时服务端回查。
  const selectSuggestion = (suggestion: AddressSuggestion) => {
    closeSuggestions();
    // 选中候选也算用户改了地址（#2424）：立即清掉这组地址上的提交错误。
    onEdit?.();
    setLookupId(suggestion.id);
    resolveSnapshotRef.current = {
      addressStreet: street,
      addressSuburb: suburb,
      addressCity: city,
      addressPostcode: postcode,
    };
    resolveFetcher.submit(
      { intent: "resolve", id: suggestion.id },
      { method: "post", action: "/requester/address-lookup" },
    );
  };
  // combobox 键盘（#1071 部分 3）：方向键循环移动高亮（nextActiveIndex），
  // Enter 选中高亮项——只有真有高亮项才 preventDefault，没有时让表单照常
  // 行为（不吞提交）；Esc 关闭。onBlur 关闭即「点外面关闭」，不加
  // document 级监听器。
  const onStreetKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Esc 不看下拉是否已打开：防抖已发出、响应未回时按 Esc，也要让 query
    // 失效，晚到的响应不再把下拉弹出来。
    if (event.key === "Escape") {
      closeSuggestions();
      return;
    }
    if (!suggestionsOpen) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      // 光标别跟着方向键跳到输入首尾。
      event.preventDefault();
      setActiveIndex((index) =>
        nextActiveIndex(event.key, index, suggestions.length),
      );
    } else if (event.key === "Enter") {
      const suggestion = suggestions[activeIndex];
      if (suggestion !== undefined) {
        event.preventDefault();
        selectSuggestion(suggestion);
      }
    }
  };
  // 手改字段的 onChange：street 另清提示与高亮（候选列表马上会被新一轮
  // 查询替换）；其余字段照发布页原行为只动值，id 是否清由 clearsLookupId
  // 决定（见模块注释：取货 city 不清、送达四个都清）。每次手改都回调
  // onEdit（#2424：发布页据此立即清掉这组地址的提交错误）。
  const onStreetChange = (event: ChangeEvent<HTMLInputElement>) => {
    setStreet(event.target.value);
    setHintKey(undefined);
    setNoMatchQuery(undefined);
    setActiveIndex(-1);
    if (clearsLookupId.street) setLookupId("");
    onEdit?.();
  };
  const onSuburbChange = (event: ChangeEvent<HTMLInputElement>) => {
    setSuburb(event.target.value);
    if (clearsLookupId.suburb) setLookupId("");
    onEdit?.();
  };
  const onCityChange = (event: ChangeEvent<HTMLInputElement>) => {
    setCity(event.target.value);
    if (clearsLookupId.city) setLookupId("");
    onEdit?.();
  };
  const onPostcodeChange = (event: ChangeEvent<HTMLInputElement>) => {
    setPostcode(event.target.value);
    if (clearsLookupId.postcode) setLookupId("");
    onEdit?.();
  };
  return {
    street,
    suburb,
    city,
    postcode,
    streetRef,
    onStreetChange,
    onSuburbChange,
    onCityChange,
    onPostcodeChange,
    lookupId,
    listId,
    suggestions,
    suggestionsOpen,
    activeIndex,
    hintKey,
    noMatch,
    selectSuggestion,
    onStreetKeyDown,
    closeSuggestions,
  };
}
