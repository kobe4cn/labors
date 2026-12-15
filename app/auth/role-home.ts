// 角色首页与登录落点（#1480 拆 1、#1524）：已登录用户没有更具体的目标时
// 落到的页面——访问 /、登录成功且没带 redirectTo（或目标被 safeRedirectTo
// 收口成 /）、已登录再打开 /login 都走这里，结束「已登录点登录又回 /」
// 的循环（/ 原来对已登录用户也显示介绍和登录按钮）。
//
// role 一律收 unknown 而不是 UserRole：users.role 是没有 CHECK 的 text 列
// （app/db/schema.ts 的 users），库里可能有白名单外的脏值。所以逐个列出
// 已知角色，其余一律回落 /——/ 对未知角色渲染介绍页，和 /login 之间不成
// 重定向死循环。加角色时记得补 case。

/** 角色首页路径（三个角色各自的工作台首页）；未知角色回落 /。 */
export function roleHomePath(role: unknown): string {
  switch (role) {
    case "requester":
      return "/requester/jobs";
    case "worker":
      return "/worker/jobs";
    case "operator":
      return "/operator/jobs";
    default:
      return "/";
  }
}

/**
 * 登录后的落点（/login 的 loader 与 action 共用）。redirectTo 必须已经过
 * safeRedirectTo：是别的站内页面就照旧去那里；是 / 表示没带目标，或目标
 * 被收口（safeRedirectTo 对空值、外站地址都回 /，分不出这两种），这时改去
 * 角色首页。未知角色仍回 /。
 */
export function loginRedirectTo(redirectTo: string, role: unknown): string {
  if (redirectTo !== "/") {
    return redirectTo;
  }
  return roleHomePath(role);
}
