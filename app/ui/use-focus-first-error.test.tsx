// #2465：保存失败时把焦点移到表单里第一个出错字段。node 环境不引入
// jsdom（#52 决定），纯函数用假 DOM 对象测；hook 的接线与页面上的三次
// 调用在源码层锁住（写法同 scroll-reset.test.tsx）。
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { focusFirstError } from "./use-focus-first-error";

describe("focusFirstError", () => {
  it("选择器正好是 [aria-invalid=\"true\"]，先滚后聚焦，各恰好一次", () => {
    const calls: string[] = [];
    const target = {
      scrollIntoView(options?: ScrollIntoViewOptions) {
        calls.push(`scroll:${JSON.stringify(options)}`);
      },
      focus(options?: FocusOptions) {
        calls.push(`focus:${JSON.stringify(options)}`);
      },
    };
    const selectors: string[] = [];
    const root: Pick<ParentNode, "querySelector"> = {
      querySelector<E extends Element>(selector: string): E | null {
        selectors.push(selector);
        return target as unknown as E;
      },
    };

    focusFirstError(root);

    // 选择器字面量写死：改常量时不能顺着常量把测试一起改对。
    expect(selectors).toEqual(['[aria-invalid="true"]']);
    // 顺序先滚后聚焦；focus 带 preventScroll，滚动位置不被 focus 重置。
    expect(calls).toEqual([
      'scroll:{"block":"center"}',
      'focus:{"preventScroll":true}',
    ]);
  });

  it("找不到出错字段时不抛错、不滚动", () => {
    const root: Pick<ParentNode, "querySelector"> = {
      querySelector<E extends Element>(): E | null {
        return null;
      },
    };
    expect(() => focusFirstError(root)).not.toThrow();
  });
});

// node 环境跑不了 effect，这里在源码层锁住两件 e2e 之外没人守的事：
// effect 依赖只放 trigger（放 [trigger, formRef] 会在 ref 变化时重复聚焦）；
// worker.me 的三张表单各调一次，trigger 各自用按 intent 收窄过的变量——
// 传整个 actionData 会让短信表单出错时跳到资料表单（#2465 Watch out）。
describe("useFocusFirstError 接线（#2465）", () => {
  const hookTs = readFileSync(
    new URL("./use-focus-first-error.ts", import.meta.url),
    "utf8",
  );
  const meTsx = readFileSync(
    new URL("../routes/worker.me.tsx", import.meta.url),
    "utf8",
  );

  it("effect 只依赖 trigger，trigger 为空提前返回并聚焦表单第一个出错字段", () => {
    const effect = hookTs.match(
      /useEffect\(\(\) => \{([\s\S]*?)\}, \[([^\]]*)\]\);/,
    );
    expect(effect).not.toBeNull();
    expect(effect![1]).toContain("focusFirstError(formRef.current)");
    expect(effect![1]).toContain("if (!trigger || formRef.current === null) return;");
    expect(effect![2].trim()).toBe("trigger");
  });

  it("worker.me 三张表单各调一次，trigger 分别是各自收窄的 failure 变量", () => {
    const calls = meTsx.match(/useFocusFirstError\((\w+Ref), (\w+)\)/g) ?? [];
    expect(calls).toEqual([
      "useFocusFirstError(profileFormRef, profileFailure)",
      "useFocusFirstError(smsFormRef, smsFailure)",
      "useFocusFirstError(bankFormRef, bankFailure)",
    ]);
  });
});
