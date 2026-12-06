import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  // PROTOTYPE：Worker 浏览 Job 并 Grab 的 UI 原型，?variant=A|B|C
  route("prototype/worker-jobs", "routes/prototype.worker-jobs.tsx"),
] satisfies RouteConfig;
