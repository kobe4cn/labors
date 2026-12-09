import {
  type RouteConfig,
  index,
  layout,
  route,
} from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("login", "routes/login.tsx"),
  route("lang", "routes/lang.tsx"),
  route("logout", "routes/logout.tsx"),
  route("dev/ui", "routes/dev.ui.tsx"),
  route("photos/:ref", "routes/photos.tsx"),
  // /requester 本身 302 到 /requester/jobs。这条登记在 Requester 布局之外：
  // 布局 loader（角色门禁）与页面 loader 并行执行，若重定向挂在布局下，
  // 两个 loader 各自抛 redirect / 403 时谁生效取决于完成顺序，行为不确定。
  route("requester", "routes/requester.index.tsx"),
  layout("routes/requester.tsx", [
    route("requester/jobs", "routes/requester.jobs.tsx"),
    route("requester/jobs/new", "routes/requester.jobs.new.tsx"),
    route("requester/jobs/:jobId", "routes/requester.jobs.$jobId.tsx"),
  ]),
] satisfies RouteConfig;
