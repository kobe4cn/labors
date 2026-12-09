// 未匹配 URL 的兜底 splat 路由（issue 154）：完全未匹配的 URL 不跑任何 loader，
// 框架直接抛 404 ErrorResponse，root loaderData 取不到、错误页语言只能回落
// 英文。挂在路由表末尾后，未匹配 URL 也能匹配到路由、root loader 照常执行
// （界面语言生效），由这条路由的 loader 抛 404 冒泡到 root ErrorBoundary 出
// 正式错误页。
import { data } from "react-router";

export async function loader(): Promise<never> {
  throw data(null, { status: 404 });
}

// loader 恒抛 404，组件永远不会渲染；导出空的 default 只是为了不给
// 「matched route 没有 Component」的 dev 警告（renderMatches 对每个匹配
// 路由都检查，与是否走错误分支无关）。
export default function NotFound(): null {
  return null;
}
