// Worker 外壳渲染测试（#301 验收标准 2、#385 验收标准 1/2、#797 验收标准
// 1/2、#836 顶栏通知铃铛、#910 收入项恢复、#1051 通知页）：底部导航
// 「我的工单」链接到 /worker/assignments；
// /worker/assignments 与 /worker/assignments/:id 都高亮「我的工单」且页头标题
// 切到「我的工单」，/worker/jobs* 高亮「抢单」、标题是 Jobs／可抢工单，
// /worker/me 高亮「我的」且顶栏标题切换，/worker/earnings 高亮「收入」、
// 顶栏显示「收入」（#910），/worker/notifications 顶栏是通知页标题、底栏
// 一项都不高亮（#1051）。路由表里 worker/assignments 与
// worker/assignments/:id 是布局下的平级兄弟（不是父子），高亮只能按
// pathname 前缀判断（判定抽成 worker.tsx 的 workerShellState 纯函数，
// 一并直测）。写法照 app/routes/operator.render.test.tsx（createRoutesStub +
// hydrationData），布局挂进 stub、子路由留空壳。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import WorkerLayout, { workerShellState } from "./worker";
import type { Lang } from "../i18n";

/** 布局的 loaderData：unreadCount 只在铃铛用例里喂（#836），其余靠 ?? 0 兜底。 */
function renderLayout(
  lang: Lang,
  initialEntry: string,
  layoutData: { lang: Lang; unreadCount?: number } = { lang },
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/worker",
      path: "/worker",
      Component: WorkerLayout,
      children: [
        {
          id: "routes/worker.jobs",
          path: "jobs",
          Component: () => null,
          children: [
            {
              id: "routes/worker.jobs.$jobId",
              path: ":jobId",
              Component: () => null,
            },
          ],
        },
        {
          id: "routes/worker.assignments",
          path: "assignments",
          Component: () => null,
          children: [
            {
              id: "routes/worker.assignments.$assignmentId",
              path: ":assignmentId",
              Component: () => null,
            },
          ],
        },
        { id: "routes/worker.me", path: "me", Component: () => null },
        {
          id: "routes/worker.identity",
          path: "identity",
          Component: () => null,
        },
        {
          id: "routes/worker.credentials",
          path: "credentials",
          Component: () => null,
        },
        // #910：收入页也在布局下，stub 里要能匹配到 /worker/earnings。
        {
          id: "routes/worker.earnings",
          path: "earnings",
          Component: () => null,
        },
        // #1051：通知页也在布局下，stub 里要能匹配到 /worker/notifications。
        {
          id: "routes/worker.notifications",
          path: "notifications",
          Component: () => null,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={[initialEntry]}
      hydrationData={{
        loaderData: { "routes/worker": layoutData },
      }}
    />,
  );
}

/** 当前导航项：<a> 标签里同时出现 href 与 aria-current="page"。 */
const currentLink = (href: string) =>
  new RegExp(`<a[^>]*href="${href}"[^>]*aria-current="page"[^>]*>`);

describe("/worker 外壳渲染：底部导航高亮（zh-CN）", () => {
  it("/worker/assignments：「我的工单」是当前项，链接到列表页", () => {
    const html = renderLayout("zh-CN", "/worker/assignments");

    expect(html).toMatch(currentLink("/worker/assignments"));
    expect(html).toContain("我的工单");
    expect(html).not.toMatch(currentLink("/worker/jobs"));
  });

  it("/worker/assignments/a1（详情页）：同样高亮「我的工单」", () => {
    const html = renderLayout("zh-CN", "/worker/assignments/a1");

    expect(html).toMatch(currentLink("/worker/assignments"));
    expect(html).toContain("我的工单");
    expect(html).not.toMatch(currentLink("/worker/jobs"));
  });

  it("/worker/jobs/j1：高亮「抢单」，「我的工单」不高亮", () => {
    const html = renderLayout("zh-CN", "/worker/jobs/j1");

    expect(html).toMatch(currentLink("/worker/jobs"));
    expect(html).toContain("抢单");
    expect(html).not.toMatch(currentLink("/worker/assignments"));
    // 其他 Worker 页面的顶栏标题仍是「可抢工单」（#385 验收标准 2）。
    expect(html).toMatch(/<h1[^>]*>可抢工单<\/h1>/);
  });

  it("/worker/me：「我的」是当前项，「抢单」不高亮，顶栏标题是「我的设置」", () => {
    const html = renderLayout("zh-CN", "/worker/me");

    expect(html).toMatch(currentLink("/worker/me"));
    expect(html).toContain("我的");
    expect(html).not.toMatch(currentLink("/worker/jobs"));
    expect(html).not.toMatch(currentLink("/worker/assignments"));
    expect(html).toMatch(/<h1[^>]*>我的设置<\/h1>/);
  });

  it("/worker/credentials：从「我的」页进入，同样高亮「我的」、顶栏是「我的资质」（#761 #762）", () => {
    const html = renderLayout("zh-CN", "/worker/credentials");

    expect(html).toMatch(currentLink("/worker/me"));
    expect(html).not.toMatch(currentLink("/worker/jobs"));
    expect(html).not.toMatch(currentLink("/worker/assignments"));
    expect(html).toMatch(/<h1[^>]*>我的 Credential<\/h1>/);
  });

  it("/worker/earnings：高亮「收入」，「抢单」与「我的工单」不高亮，顶栏是「收入」（#910）", () => {
    const html = renderLayout("zh-CN", "/worker/earnings");

    expect(html).toMatch(currentLink("/worker/earnings"));
    expect(html).toContain("收入");
    expect(html).not.toMatch(currentLink("/worker/jobs"));
    expect(html).not.toMatch(currentLink("/worker/assignments"));
    expect(html).toMatch(/<h1[^>]*>收入<\/h1>/);
  });

  it("/worker/notifications：底栏没有任何一项带 aria-current，顶栏是「通知」（#1051）", () => {
    const html = renderLayout("zh-CN", "/worker/notifications");

    // 底栏四项里没有通知这一项，所以一项都不高亮。
    expect(html).not.toContain('aria-current="page"');
    expect(html).not.toMatch(currentLink("/worker/jobs"));
    expect(html).not.toMatch(currentLink("/worker/assignments"));
    expect(html).not.toMatch(currentLink("/worker/earnings"));
    expect(html).not.toMatch(currentLink("/worker/me"));
    expect(html).toMatch(/<h1[^>]*>通知<\/h1>/);
  });
});

describe("/worker 外壳渲染：底部导航（en）", () => {
  it("四项导航：Jobs、Assignments、Earnings、Me 都是链接，没有禁用项（#910 恢复收入项）", () => {
    const html = renderLayout("en", "/worker/assignments");

    expect(html).toContain('href="/worker/jobs"');
    expect(html).toContain('href="/worker/assignments"');
    expect(html).toContain('href="/worker/earnings"');
    expect(html).toContain('href="/worker/me"');
    expect(html).toContain("Earnings");
    // 底栏没有禁用项（#797 起的约定保持）。
    expect(html).not.toContain("aria-disabled");
  });
});

// #797 验收标准 2：页头标题按栏目切换——assignments 显示「我的工单」，
// jobs 仍是 Jobs／可抢工单（zh 的 Jobs 标题沿用现有「可抢工单」）；
// #762 起 credentials 显示本页标题（en 覆盖在这里补齐）。
// stub 子路由的 Component 返回 null，整页只有外壳这一个 h1。
describe.each([
  ["en", "/worker/assignments", "Assignments"],
  ["en", "/worker/assignments/a1", "Assignments"],
  ["en", "/worker/credentials", "My credentials"],
  ["en", "/worker/identity", "Identity verification"],
  ["en", "/worker/earnings", "Earnings"],
  ["en", "/worker/notifications", "Notifications"],
  ["en", "/worker/jobs", "Jobs"],
  ["en", "/worker/jobs/j1", "Jobs"],
  ["zh-CN", "/worker/assignments", "我的工单"],
  ["zh-CN", "/worker/assignments/a1", "我的工单"],
  ["zh-CN", "/worker/credentials", "我的 Credential"],
  ["zh-CN", "/worker/identity", "身份核验"],
  ["zh-CN", "/worker/earnings", "收入"],
  ["zh-CN", "/worker/jobs", "可抢工单"],
  ["zh-CN", "/worker/jobs/j1", "可抢工单"],
] as const)("/worker 外壳渲染：页头标题（%s %s）", (lang, path, title) => {
  it(`外壳 h1 是「${title}」`, () => {
    const html = renderLayout(lang, path);

    expect(html).toMatch(new RegExp(`<h1[^>]*>${title}</h1>`));
  });
});

describe("/worker 外壳渲染：顶栏通知铃铛（#836）", () => {
  it("布局数据带 unreadCount: 2 时，顶栏有指向通知页的链接，aria-label 带未读数、角标显示 2", () => {
    const html = renderLayout("en", "/worker/jobs", {
      lang: "en",
      unreadCount: 2,
    });

    expect(html).toContain('href="/worker/notifications"');
    expect(html).toContain('aria-label="Notifications (2 unread)"');
    expect(html).toMatch(/<span[^>]*aria-hidden="true"[^>]*>2<\/span>/);
  });

  it("zh-CN：aria-label 是「通知（2 条未读）」（括号全角）", () => {
    const html = renderLayout("zh-CN", "/worker/jobs", {
      lang: "zh-CN",
      unreadCount: 2,
    });

    expect(html).toContain('aria-label="通知（2 条未读）"');
  });

  it("布局数据没有 unreadCount（只喂 lang）时角标不显示，aria-label 不带数", () => {
    const html = renderLayout("zh-CN", "/worker/jobs");

    expect(html).toContain('href="/worker/notifications"');
    expect(html).toContain('aria-label="通知"');
    // 只看通知链接内部：顶栏品牌 W 方块也用 bg-primary，不能拿整页判断。
    const bell = html.slice(
      html.indexOf('aria-label="通知"'),
      html.indexOf("</a>", html.indexOf('aria-label="通知"')),
    );
    expect(bell).not.toContain("bg-primary");
  });
});

describe("workerShellState：pathname → 当前项与标题键（#797）", () => {
  it("/worker/me 归「我的」，标题是我的设置", () => {
    expect(workerShellState("/worker/me")).toEqual({
      activeKey: "me",
      titleKey: "worker.me.title",
    });
  });

  it("/worker/credentials 归「我的」，标题是我的资质（#762）", () => {
    expect(workerShellState("/worker/credentials")).toEqual({
      activeKey: "me",
      titleKey: "worker.credentials.title",
    });
  });

  it("/worker/identity 归「我的」，标题是身份核验（#2541）", () => {
    expect(workerShellState("/worker/identity")).toEqual({
      activeKey: "me",
      titleKey: "identity.title",
    });
  });

  it("/worker/assignments 前缀（列表与详情）归「我的工单」，标题用导航同款键", () => {
    expect(workerShellState("/worker/assignments")).toEqual({
      activeKey: "assignments",
      titleKey: "common.nav.worker.assignments",
    });
    expect(workerShellState("/worker/assignments/a1")).toEqual({
      activeKey: "assignments",
      titleKey: "common.nav.worker.assignments",
    });
  });

  it("/worker/warranty-repairs/:claimId 归「我的工单」，不落到「抢单」（#1593）", () => {
    expect(workerShellState("/worker/warranty-repairs/c1")).toEqual({
      activeKey: "assignments",
      titleKey: "common.nav.worker.assignments",
    });
  });

  it("/worker/earnings 归「收入」，标题与底栏共用导航键（#910）", () => {
    expect(workerShellState("/worker/earnings")).toEqual({
      activeKey: "earnings",
      titleKey: "common.nav.worker.earnings",
    });
  });

  it("/worker/notifications 归通知页：activeKey 为 null（底栏没有这项），标题是通知页标题（#1051）", () => {
    expect(workerShellState("/worker/notifications")).toEqual({
      activeKey: null,
      titleKey: "common.ui.notifications",
    });
  });

  it("其余（含 /worker/jobs、/worker/jobs/j1 与未列出的页面）归「抢单」", () => {
    for (const pathname of ["/worker/jobs", "/worker/jobs/j1"]) {
      expect(workerShellState(pathname)).toEqual({
        activeKey: "jobs",
        titleKey: "worker.shell.title",
      });
    }
  });
});
