import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("dev", "routes/dev.tsx"),
  route("dev/session", "routes/dev.session.tsx"),
] satisfies RouteConfig;
