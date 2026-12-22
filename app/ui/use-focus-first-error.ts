// 保存失败时把焦点移到表单里第一个出错字段（#2465）：手机上点底部
// 保存按钮后不用往回翻找报错。「哪个字段错了」的事实来源是
// aria-invalid（Field 的 error prop、复选框组的组级错误都铺这个属性），
// 这里不认识具体字段，对所有表单通用。
// node 环境不引入 jsdom（#52 决定），测试用假对象与读源码断言
// （写法同 scroll-reset.test.tsx）。
import { useEffect, type RefObject } from "react";

/** 滚动到 root 里第一个带 aria-invalid 的控件并聚焦；找不到就什么都不做。 */
export function focusFirstError(root: Pick<ParentNode, "querySelector">): void {
  const target = root.querySelector<HTMLElement>('[aria-invalid="true"]');
  if (target === null) return;
  target.scrollIntoView({ block: "center" });
  // preventScroll：滚到目标这个动作由 scrollIntoView 负责，focus 自己
  // 不再滚一次（两次滚动会互相覆盖，焦点行的落点不确定）。
  target.focus({ preventScroll: true });
}

/**
 * trigger 变为非空时（400 回显）在 formRef 指向的表单里聚焦第一个出错
 * 字段。trigger 要传按 intent 收窄过的 failure 对象，不能传整个
 * useActionData 结果：一张表单出错会把焦点带去别的表单。useActionData
 * 每次提交都返回新对象，连续两次失败各触发一次；依赖只放 trigger。
 */
export function useFocusFirstError(
  formRef: RefObject<HTMLFormElement | null>,
  trigger: unknown,
): void {
  useEffect(() => {
    if (!trigger || formRef.current === null) return;
    focusFirstError(formRef.current);
  }, [trigger]);
}
