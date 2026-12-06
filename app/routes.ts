import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  // PROTOTYPE：Requester 发布 Job 页面的 UI 方案对比，不要合入 main
  route("prototype/post-job", "routes/prototype-post-job.tsx"),
] satisfies RouteConfig;
