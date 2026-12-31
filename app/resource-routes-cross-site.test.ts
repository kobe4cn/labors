// POST 资源路由的跨站拒绝码统一守卫（#3638）：接受 POST 的资源路由（有
// action、没有默认组件、不在同源豁免名单）跨站 Origin / Origin: null 一律
// 回空体 400（与 React Router 对 UI 路由 action 的 CSRF 检查一致，#3632），
// 外站 Referer、无来源头属「拿不到同源证据」仍 403（app/http.server）。
// 静态扫描挑出这批路由，断言集合恰好等于下面的表：新增 POST 资源路由时
// 这条断言变红，提醒把它加进表里补拒绝码用例；删掉某个路由的跨站拒绝
// （rejectCrossSitePost ），对应用例也会变红。豁免名单与 conventions.test.ts
// 的 SAME_ORIGIN_EXEMPT、ACTION_EXPORT 正则都没导出，各自维护，改一边要改
// 另一边。
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { relative, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { InMemoryRepository } from "./core/fakes";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
}));

// 四个 action 都是先做同源拒绝、再碰会话 / 库 / 上游，跨站用例到不了库；
// 换内存 fake 只是保险（写法同 app/routes/logout.test.ts）。
vi.mock("./db/repository.server", async () => {
  const { InMemoryRepository } = await import("./core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

const appDir = fileURLToPath(new URL("./", import.meta.url));

// 与 app/conventions.test.ts 的 ACTION_EXPORT 相同（那边逐行匹配，这里对
// 整个源文件匹配，所以要带 m）。
const ACTION_EXPORT =
  /^\s*export\s+(?:async\s+)?function\s+action\b|^\s*export\s+const\s+action\b/m;

// 与 app/conventions.test.ts 的 SAME_ORIGIN_EXEMPT 保持一致（key 带 routes/
// 前缀，按相对路径精确匹配）。
const SAME_ORIGIN_EXEMPT = new Map<string, string>([
  [
    "routes/payments.stripe.webhook.ts",
    "Stripe webhook（#860）：由 Stripe 服务器调用，不是浏览器表单，用 STRIPE_WEBHOOK_SECRET 的签名验证代替同源校验",
  ],
]);

function listSourceFiles(subdir: string): string[] {
  const dir = new URL(`./${subdir}/`, import.meta.url);
  return readdirSync(dir, { encoding: "utf8", recursive: true })
    .filter((entry) => /\.(ts|tsx)$/.test(entry) && !/\.(test|spec)\./.test(entry))
    .map((entry) => fileURLToPath(new URL(entry, dir)));
}

function relativeToApp(file: string): string {
  return relative(appDir, file).split(sep).join("/");
}

/** 接受 POST 的资源路由（app/ 下相对路径）：有 action、没有默认组件、不在豁免名单。 */
function listPostResourceRoutes(): string[] {
  return listSourceFiles("routes")
    .filter((file) => {
      const source = readFileSync(file, "utf8");
      return (
        ACTION_EXPORT.test(source) &&
        !/^export default/m.test(source) &&
        !SAME_ORIGIN_EXEMPT.has(relativeToApp(file))
      );
    })
    .map(relativeToApp)
    .sort();
}

// 静态表：每个 POST 资源路由的模块加载器（不按文件名拼路径动态 import）。
type AnyAction = (args: never) => Promise<unknown>;
const POST_RESOURCE_ROUTES = {
  "routes/lang.tsx": () => import("./routes/lang"),
  "routes/logout.tsx": () => import("./routes/logout"),
  "routes/requester.address-lookup.tsx": () =>
    import("./routes/requester.address-lookup"),
  "routes/worker.suburbs.ts": () => import("./routes/worker.suburbs"),
} satisfies Record<string, () => Promise<{ action: AnyAction }>>;

it("接受 POST 的资源路由恰好是表里的这几个（新增时把路由加进表并补跨站用例）", () => {
  expect(listPostResourceRoutes()).toEqual(
    Object.keys(POST_RESOURCE_ROUTES).sort(),
  );
});

// 跨站 Origin / Origin: null 的拒绝码是 400（#3632）；外站 Referer、无
// 来源头属「拿不到同源证据」，不随 crossOriginStatus 放宽，仍 403。请求
// 不带会话 cookie：同源拒绝先于会话 / 角色检查，到不了后续逻辑。
const crossSiteCases: {
  label: string;
  headers: Record<string, string>;
  expectedStatus: number;
}[] = [
  {
    label: "跨站 Origin",
    headers: { Origin: "https://evil.example" },
    expectedStatus: 400,
  },
  {
    label: "Origin: null",
    headers: { Origin: "null" },
    expectedStatus: 400,
  },
  {
    label: "只有外站 Referer",
    headers: { Referer: "https://evil.example/page" },
    expectedStatus: 403,
  },
  {
    label: "无任何来源头",
    headers: {},
    expectedStatus: 403,
  },
];

describe.each(Object.entries(POST_RESOURCE_ROUTES))(
  "POST 资源路由 %s：跨站拒绝码统一",
  (key, load) => {
    // 路由路径只用于可读的请求 URL：rejectCrossSitePost 的站点来源取
    // readAppOrigin() ?? new URL(request.url).origin，测试环境没设
    // APP_ORIGIN 时按请求 URL 的 origin 判，四个用例都期望拒绝，与
    // APP_ORIGIN 的实际值无关。
    function postRequest(headers: Record<string, string>): Request {
      const path = `/${key.replace(/^routes\//, "").replace(/\.(ts|tsx)$/, "").replaceAll(".", "/")}`;
      return new Request(`http://x${path}`, {
        method: "POST",
        body: new URLSearchParams(),
        headers,
      });
    }

    it.each(crossSiteCases)(
      "$label：$expectedStatus，响应体为空",
      async ({ headers, expectedStatus }) => {
        const { action } = await load();

        const response = (await action({
          request: postRequest(headers),
          params: {},
          context: {},
        } as never)) as Response;

        expect(response.status).toBe(expectedStatus);
        expect(await response.text()).toBe("");
      },
    );
  },
);
