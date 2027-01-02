import { existsSync } from "node:fs";

import type { Config } from "@react-router/dev/config";

// 生产在反向代理后面跑自带的 Web 入口（app/web-server-cli.ts，#3987 前是
// react-router-serve：只监听 HTTP、不信任代理头），request.url 是
// http://<Host>，浏览器发来的 Origin 是 https://<Host>。
// React Router 对 UI 路由 action 的 CSRF 检查（先于 action 执行，只比 host）
// 会因此以 400 拒绝 POST /login，所以要把公网 host 列进 allowedActionOrigins。
// 没列进来的跨站 POST 被框架先以 400 拒绝属预期行为（PERM-040/061，
// #3304）：拒绝本身有效、无副作用，不要求改成 403——同源但拿不到来源
// 头的 POST 才由 app/http.server.ts 的 rejectCrossSitePost 回 403。记录
// 在此，避免再被当成问题报上来。
// 这个值在构建时写进 server bundle，取构建时的 APP_ORIGIN（与运行时
// app/http.server.ts 读的是同一个变量）；镜像构建用
// `docker build --build-arg APP_ORIGIN=https://host`（见 Dockerfile）。
// 没设时不加任何额外来源（开发 / 测试 / 门槛构建）。
function buildTimeAllowedActionOrigins(): string[] | undefined {
  if (process.env.APP_ORIGIN === undefined && existsSync(".env")) {
    process.loadEnvFile(".env");
  }
  const value = process.env.APP_ORIGIN;
  if (!value) {
    return undefined;
  }
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    // 落到下面统一报错。
  }
  if (!url || url.origin !== value) {
    throw new Error(
      `APP_ORIGIN 必须是不带路径、查询或 userinfo 的 origin（形如 https://host），当前值：${value}`,
    );
  }
  return [url.host];
}

export default {
  // Server-side render by default, to enable SPA mode set this to `false`
  ssr: true,
  allowedActionOrigins: buildTimeAllowedActionOrigins(),
} satisfies Config;
