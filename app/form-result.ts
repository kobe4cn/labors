// actionData 的形状收窄（#226、#698）：页面组件只认对象形状的
// actionData。action 曾 return 裸 4xx Response，空 body 会以 "" 交给
// 组件，组件取属性就 500。"" / null / undefined 一律按没有 action 数据
// 处理。纯函数、无 .server 依赖：组件直接调，单测直接锁住判断本身
//（静态渲染测不出「去掉判断」：浅层可选链对 "" 也返回 undefined）。
// #817 在 operator.credential-types.tsx 里首次写出，#816 抽到这里共用。

/** 对象原样返回（同一个引用，key 比较不会误判）；其他值返回 undefined。 */
export function formResultOf<T>(actionData: T): Extract<T, object> | undefined {
  return typeof actionData === "object" && actionData !== null
    ? (actionData as Extract<T, object>)
    : undefined;
}
