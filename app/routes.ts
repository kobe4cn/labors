import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("login", "routes/login.tsx"),
  route("lang", "routes/lang.tsx"),
  route("logout", "routes/logout.tsx"),
  route("dev", "routes/dev.tsx"),
  route("dev/session", "routes/dev.session.tsx"),
  route("dev/ui", "routes/dev.ui.tsx"),
  route("photos/:ref", "routes/photos.tsx"),
] satisfies RouteConfig;
