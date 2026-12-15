// 角色首页与登录落点的纯函数单测（#1480 拆 1、#1524）。users.role 是没有
// CHECK 的 text 列，role 一律按不可信输入对待：三个已知角色各回自己的
// 首页，未知值、大小写不同、空串、非字符串都回落 /——/ 对未知角色渲染
// 介绍页，和 /login 之间不成重定向死循环。恶意输入用共用用例集
// （app/test/malicious-inputs.ts），这里不另抄一套。
import { describe, expect, it } from "vitest";

import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { loginRedirectTo, roleHomePath } from "./role-home";

const KNOWN_ROLES = [
  { role: "requester", home: "/requester/jobs" },
  { role: "worker", home: "/worker/jobs" },
  { role: "operator", home: "/operator/jobs" },
] as const;

// 白名单外的字符串角色值：列上没有 CHECK，这些都写得进去。
const UNKNOWN_ROLES = [
  { label: "白名单外的值 admin", value: "admin" },
  { label: "大小写不同 Worker", value: "Worker" },
  { label: "全大写 REQUESTER", value: "REQUESTER" },
  { label: "首尾带空格", value: " worker " },
  { label: "带路径的角色名", value: "worker/jobs" },
] as const;

describe("roleHomePath", () => {
  it.each(KNOWN_ROLES)("$role → $home", ({ role, home }) => {
    expect(roleHomePath(role)).toBe(home);
  });

  it.each(UNKNOWN_ROLES)("$label：回落 /", ({ value }) => {
    expect(roleHomePath(value)).toBe("/");
  });

  it.each(emptyAndLong)("空串 / 空白 / 超长（$label）：回落 /", ({ value }) => {
    expect(roleHomePath(value)).toBe("/");
  });

  it.each(controlChars)("控制字符（$label）：回落 /", ({ value }) => {
    expect(roleHomePath(value)).toBe("/");
  });

  it.each(slashBackslash)("斜杠与反斜杠（$label）：回落 /", ({ value }) => {
    expect(roleHomePath(value)).toBe("/");
  });

  it.each(protocolAndAt)("协议与 @（$label）：回落 /", ({ value }) => {
    expect(roleHomePath(value)).toBe("/");
  });

  it.each(nonAsciiLookalikes)("非 ASCII 近形字符（$label）：回落 /", ({ value }) => {
    expect(roleHomePath(value)).toBe("/");
  });

  it.each(nonStrings)("非字符串（$label）：回落 /，不抛", ({ value }) => {
    expect(roleHomePath(value)).toBe("/");
  });
});

describe("loginRedirectTo", () => {
  it.each(KNOWN_ROLES)(
    "redirectTo 是 /（没带，或被 safeRedirectTo 收口）：$role 落到 $home",
    ({ role, home }) => {
      expect(loginRedirectTo("/", role)).toBe(home);
    },
  );

  it.each(KNOWN_ROLES)(
    "redirectTo 是别的站内页面：$role 照旧去 redirectTo，不被角色首页顶掉",
    ({ role }) => {
      expect(loginRedirectTo("/dev/ui", role)).toBe("/dev/ui");
    },
  );

  // 站内目标原样透传（路径、查询串、哈希）：它已过 safeRedirectTo，这里
  // 不再改写，也不把 / 开头的别的路径误当成缺省。
  it("站内目标带查询串和哈希时原样返回", () => {
    expect(loginRedirectTo("/requester/jobs?page=2#top", "worker")).toBe(
      "/requester/jobs?page=2#top",
    );
  });

  it.each(UNKNOWN_ROLES)("角色 $label、redirectTo 是 /：回落 /", ({ value }) => {
    expect(loginRedirectTo("/", value)).toBe("/");
  });

  it.each(emptyAndLong)("角色是空串 / 空白 / 超长（$label）：回落 /", ({ value }) => {
    expect(loginRedirectTo("/", value)).toBe("/");
  });

  it.each(controlChars)("角色含控制字符（$label）：回落 /", ({ value }) => {
    expect(loginRedirectTo("/", value)).toBe("/");
  });

  it.each(slashBackslash)("角色是斜杠与反斜杠组合（$label）：回落 /", ({ value }) => {
    expect(loginRedirectTo("/", value)).toBe("/");
  });

  it.each(protocolAndAt)("角色是协议与 @ 形式（$label）：回落 /", ({ value }) => {
    expect(loginRedirectTo("/", value)).toBe("/");
  });

  it.each(nonAsciiLookalikes)("角色是非 ASCII 近形字符（$label）：回落 /", ({ value }) => {
    expect(loginRedirectTo("/", value)).toBe("/");
  });

  it.each(nonStrings)("角色是非字符串（$label）：回落 /，不抛", ({ value }) => {
    expect(loginRedirectTo("/", value)).toBe("/");
  });
});
