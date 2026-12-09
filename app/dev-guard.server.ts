// /dev/* 的生产环境保护（#5 决定 4）：生产构建 / 生产模式下一律 404。
// 从 dev-session.server 拆出（#76）：语言等逻辑不再依赖开发会话后，
// #77 删除开发会话模块时 requireDev 留在这里继续给 /dev 路由用。
// 判断用 isProduction()（app/env.server），不能只看构建时的
// import.meta.env.PROD；抛出的 data 会被框架渲染成 404。
import { data } from "react-router";

import { isProduction } from "./env.server";

export function requireDev(): void {
  if (isProduction()) {
    throw data(null, { status: 404 });
  }
}
