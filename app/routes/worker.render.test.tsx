// Worker 外壳渲染测试（#301 验收标准 2、#385 验收标准 1/2）：底部导航
//「我的工单」链接到 /worker/assignments；/worker/assignments 与
// /worker/assignments/:id 都高亮「我的工单」，/worker/jobs* 高亮「抢单」，
// /worker/me 高亮「我的」且顶栏标题切换（其余页面是「可抢工单」）。路由表里
// worker/assignments 与 worker/assignments/:id 是布局下的平级兄弟
//（不是父子），高亮只能按 pathname 前缀判断。写法照
// app/routes/operator.render.test.tsx（createRoutesStub + hydrationData），
// 布局挂进 stub、子路由留空壳。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import WorkerLayout from "./worker";
import type { Lang } from "../i18n";

function renderLayout(lang: Lang, initialEntry: string): string {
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
          id: "routes/worker.credentials",
          path: "credentials",
          Component: () => null,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={[initialEntry]}
      hydrationData={{
        loaderData: { "routes/worker": { lang } },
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

  it("/worker/credentials：从「我的」页进入，同样高亮「我的」、顶栏是「我的设置」（#761）", () => {
    const html = renderLayout("zh-CN", "/worker/credentials");

    expect(html).toMatch(currentLink("/worker/me"));
    expect(html).not.toMatch(currentLink("/worker/jobs"));
    expect(html).not.toMatch(currentLink("/worker/assignments"));
    expect(html).toMatch(/<h1[^>]*>我的设置<\/h1>/);
  });
});

describe("/worker 外壳渲染：底部导航（en）", () => {
  it("四项导航：Jobs、Assignments、Me 都是链接，收入仍是禁用项", () => {
    const html = renderLayout("en", "/worker/assignments");

    expect(html).toContain('href="/worker/jobs"');
    expect(html).toContain('href="/worker/assignments"');
    // 「我的」接上 /worker/me 后是链接（#385）；只剩收入未实现，是禁用 span。
    expect(html).toContain('href="/worker/me"');
    expect(html).toMatch(/<span[^>]*aria-disabled="true"[^>]*>.*?Earnings/s);
    // 禁用项只剩一个（收入）：「我的」不再是禁用 span。
    expect(html.match(/<span[^>]*aria-disabled="true"/g)).toHaveLength(1);
  });
});