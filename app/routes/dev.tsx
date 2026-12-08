// /dev 首页：显示当前开发用户，并按角色给出对应角色页面的入口。
// 各角色页面路由由后续子票登记；生产构建下这里返回 404（#5 决定 4）。
import type { Route } from "./+types/dev";

import { getDevSession, requireDev, type DevRole } from "../dev-session.server";
import { t, userNameKey } from "../i18n";
import { Button } from "../ui/button";
import { Card, CardHeader, CardTitle } from "../ui/card";

const ENTRY_BY_ROLE: Record<DevRole, { to: string; key: `common.dev.entry.${DevRole}` }> = {
  requester: { to: "/dev/requester", key: "common.dev.entry.requester" },
  worker: { to: "/dev/worker", key: "common.dev.entry.worker" },
  operator: { to: "/dev/operator", key: "common.dev.entry.operator" },
};

export async function loader({ request }: Route.LoaderArgs) {
  requireDev();

  const { user, lang } = await getDevSession(request);
  return { user, lang, entry: ENTRY_BY_ROLE[user.role] };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: `${t(loaderData?.lang ?? "en", "common.dev.title")} · Labors` }];
}

export default function DevHome({ loaderData }: Route.ComponentProps) {
  const { user, lang, entry } = loaderData;

  return (
    <main className="mx-auto max-w-[1200px] p-4">
      <h1 className="text-2xl font-semibold">{t(lang, "common.dev.title")}</h1>
      <Card className="mt-4">
        <CardHeader>
          <CardTitle>{t(lang, "common.dev.currentUser")}</CardTitle>
        </CardHeader>
        <p className="mt-1 text-muted-foreground">
          {t(lang, userNameKey(user.id))}
          {t(lang, "common.punct.openParen")}
          {t(lang, `common.role.${user.role}`)}
          {t(lang, "common.punct.closeParen")}
        </p>
      </Card>
      <div className="mt-4">
        <Button as="link" to={entry.to} variant="primary" size="lg">
          {t(lang, entry.key)}
        </Button>
      </div>
    </main>
  );
}
