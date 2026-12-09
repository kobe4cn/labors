// 开发环境的会话工具：预置用户 + 界面语言，存一个 cookie。
// 只是开发工具，不是登录，也不做任何权限判断（依据 #5 决定 4；
// 生产构建下 /dev/* 由 requireDev 返回 404）。
// 界面语言已改存用户偏好 / lang cookie（#76），这个模块留给 /dev 的
// 用户切换用，#77 计划删除。
import { createCookie } from "react-router";

import { resolveLang, type Lang } from "./i18n";

export type DevRole = "requester" | "worker" | "operator";

export interface DevUser {
  id: string;
  role: DevRole;
  name: string;
}

export const DEV_USERS: DevUser[] = [
  { id: "requester-1", role: "requester", name: "Requester 1" },
  { id: "worker-1", role: "worker", name: "Worker 1" },
  { id: "worker-2", role: "worker", name: "Worker 2" },
  { id: "operator-1", role: "operator", name: "Operator 1" },
];

// #39 决定 4：没有 cookie 时默认 requester-1 + en。
const DEFAULT_DEV_USER: DevUser = DEV_USERS[0];

export const devSessionCookie = createCookie("labors_dev", {
  path: "/",
  httpOnly: true,
  sameSite: "lax",
});

interface DevSessionValue {
  userId?: unknown;
  lang?: unknown;
}

export interface DevSession {
  user: DevUser;
  lang: Lang;
}

export async function getDevSession(request: Request): Promise<DevSession> {
  const raw: unknown = await devSessionCookie.parse(request.headers.get("Cookie"));
  const value: DevSessionValue =
    typeof raw === "object" && raw !== null ? raw : {};
  const user =
    DEV_USERS.find((candidate) => candidate.id === value.userId) ??
    DEFAULT_DEV_USER;
  return { user, lang: resolveLang(value.lang) };
}

export async function serializeDevSession(value: {
  userId: string;
  lang: Lang;
}): Promise<string> {
  return devSessionCookie.serialize({ userId: value.userId, lang: value.lang });
}

// 生产保护已拆到独立模块（#76），这里 re-export 保持 dev.tsx /
// dev.session.tsx / photos.tsx 的 import 不变；#77 删本模块时改从
// dev-guard.server 直接引入。
export { requireDev } from "./dev-guard.server";
