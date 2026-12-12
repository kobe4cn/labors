// 未匹配 URL 的兜底 splat 路由（issue 154）：完全未匹配的 URL 不跑任何 loader，
// 框架直接抛 404 ErrorResponse，root loaderData 取不到、错误页语言只能回落
// 英文。挂在路由表末尾后，未匹配 URL 也能匹配到路由、root loader 照常执行
// （界面语言生效），由这条路由的 loader 抛 404 冒泡到 root ErrorBoundary 出
// 正式错误页。写方法（POST / PUT / DELETE，issue 220）也匹配到这里，走下面
// 的 action 抛 405——action 出错时框架不跑 root loader，错误页语言只能从
// 抛出的错误数据里带过去（root 的 Layout / ErrorBoundary 会读）。
import { data } from "react-router";

import { rejectCrossSitePost } from "../http.server";
import { getLang } from "../i18n/lang.server";
import type { Lang } from "../i18n";
import type { Route } from "./+types/not-found";

export async function loader(): Promise<never> {
  throw data(null, { status: 404 });
}

// 写请求到不存在的地址（issue 220）：仍返回 405，但错误页跟随界面语言。
// getLang 会连库读用户偏好，失败（数据库不可用等）时回落英文——错误页
// 不能因为取不到语言就变成 5xx。
export async function action({ request }: Route.ActionArgs) {
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    // 保留 return 而不是 throw（#698 拆 3 的结论）：组件返回 null、不读
    // actionData。return 时 action 正常结束，框架照常跑 loader（含 root
    // loader），本路由 loader 恒抛 404，得到「403 状态码 + 跟随用户语言的
    // 404 页」；改成 throw 时框架不跑 root loader，错误页语言回落 en。
    //（#927 验收用 createStaticHandler 实测。）
    return forbidden;
  }
  let lang: Lang = "en";
  try {
    lang = await getLang(request);
  } catch {
    lang = "en";
  }
  throw data({ lang }, { status: 405 });
}

// loader 恒抛 404，组件永远不会渲染；导出空的 default 只是为了不给
// 「matched route 没有 Component」的 dev 警告（renderMatches 对每个匹配
// 路由都检查，与是否走错误分支无关）。
export default function NotFound(): null {
  return null;
}
