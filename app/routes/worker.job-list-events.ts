// /worker/job-list-events（#2192，#1108 拆 2/5）：Worker 抢单列表实时更新
// 的 SSE 变化信号通道，资源路由、没有页面组件。GET 只有 loader；登记在
// Worker 布局之外（布局 loader 是页面门禁，资源路由不走它）。门禁不用
// requireRole——它对未登录是 302 跳登录页，接口要的是 401；事件只由
// hub 发固定变化信号、不带任何业务数据（PROJECT.md「安全与部署 →
// 推送连接」），谁能看到哪些 Job 仍由 /worker/jobs 的 loader 判断。
import type { Route } from "./+types/worker.job-list-events";

import { getCurrentUser } from "../auth/session.server";
import { getJobListHub } from "../realtime/job-list-events.server";

export async function loader({ request }: Route.LoaderArgs) {
  const user = await getCurrentUser(request);
  // 未登录 401、非 Worker 403：直接抛 Response。资源路由没有 default，
  // 抛出的 4xx 原样返回，不经过 root 的 ErrorBoundary。
  if (user === undefined) {
    throw new Response(null, { status: 401 });
  }
  if (user.role !== "worker") {
    throw new Response(null, { status: 403 });
  }
  // .data 是 single fetch 给页面 loader 的取数入口，对本推送通道没有意义
  // （EventSource 只走页面请求；本路由不在任何布局下，导航也不会取它的
  // .data）。返回流经 single fetch 序列化时要等流结束才发响应头——推流
  // 永不结束，请求会一直挂着（生产实测）。所以挡在登记连接之前，回 404。
  if (new URL(request.url).pathname.endsWith(".data")) {
    throw new Response(null, { status: 404 });
  }
  return new Response(getJobListHub().connect(user.id, request.signal), {
    headers: {
      "Content-Type": "text/event-stream",
      // 不进共享缓存；no-transform 防中间层改写帧（心跳注释帧被改就失效）。
      "Cache-Control": "no-cache, no-transform",
      // 反向代理不缓冲：缓冲会把逐帧推送变成攒满才发。
      "X-Accel-Buffering": "no",
    },
  });
}
