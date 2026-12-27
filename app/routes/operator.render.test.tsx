// Operator 外壳渲染测试（#179、#375 导航入口）：财务专属入口
// 「Payouts & reconciliation」只对 finance Operator 显示并链接到
// /operator/payouts；权限标签按 isFinance 显示 Finance / General。
// 写法照 app/routes/requester.jobs.render.test.tsx（createRoutesStub +
// hydrationData），布局挂进 stub、子路由留空壳。#1526 起顶栏有退出登录按钮
//（文字由布局从字典取，两档权限都有）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import { t, type Lang } from "../i18n";
import { buttonTagsByName, formTags } from "../test/markup";
import OperatorLayout from "./operator";

type LayoutData = { lang: Lang; operatorName: string; isFinance: boolean };

function renderLayout(data: LayoutData, initialEntry: string): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator",
      path: "/operator",
      Component: OperatorLayout,
      children: [
        {
          id: "routes/operator.categories",
          path: "categories",
          Component: () => null,
        },
        {
          id: "routes/operator.jobs",
          path: "jobs",
          Component: () => null,
        },
        {
          id: "routes/operator.payouts",
          path: "payouts",
          Component: () => null,
        },
        {
          id: "routes/operator.recoveries",
          path: "recoveries",
          Component: () => null,
        },
        {
          id: "routes/operator.reconciliation",
          path: "reconciliation",
          Component: () => null,
        },
        {
          id: "routes/operator.fee-rates",
          path: "fee-rates",
          Component: () => null,
        },
        {
          id: "routes/operator.credentials",
          path: "credentials",
          Component: () => null,
        },
        {
          id: "routes/operator.credential-types",
          path: "credential-types",
          Component: () => null,
        },
        {
          id: "routes/operator.disputes",
          path: "disputes",
          Component: () => null,
        },
        {
          id: "routes/operator.disputes.$assignmentId",
          path: "disputes/:assignmentId",
          Component: () => null,
        },
        {
          id: "routes/operator.warranty-claims",
          path: "warranty-claims",
          Component: () => null,
        },
        {
          id: "routes/operator.warranty-claims.$claimId",
          path: "warranty-claims/:claimId",
          Component: () => null,
        },
        {
          id: "routes/operator.workers",
          path: "workers",
          Component: () => null,
        },
        {
          id: "routes/operator.workers.$id",
          path: "workers/:id",
          Component: () => null,
        },
        {
          id: "routes/operator.audit-log",
          path: "audit-log",
          Component: () => null,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={[initialEntry]}
      hydrationData={{
        loaderData: { "routes/operator": data },
      }}
    />,
  );
}

/** 当前导航项：<a> 标签里同时出现 href 与 aria-current="page"。 */
const currentLink = (href: string) =>
  new RegExp(`<a[^>]*href="${href}"[^>]*aria-current="page"[^>]*>`);

/** 品牌旁的小标签（#573）：外壳里唯一 rounded-sm 的元素，取其文字。 */
const badgeText = (html: string) =>
  html.match(/<span class="rounded-sm[^"]*">([^<]*)<\/span>/)?.[1];

/** 侧栏 <nav> 里的链接，按元素取出可访问名 / href / aria-current，
 * 不在整段 HTML 上搜字（#1101）。 */
function navLinks(
  html: string,
): { name: string; href: string; current: boolean }[] {
  const nav = html.match(/<nav\b[^>]*>[\s\S]*?<\/nav>/)?.[0] ?? "";
  return [...nav.matchAll(/<a\s([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => ({
    href: m[1].match(/href="([^"]*)"/)?.[1] ?? "",
    name: m[2]
      .replace(/<[^>]*>/g, "")
      .replace(/\s+/g, " ")
      .trim(),
    current: m[1].includes('aria-current="page"'),
  }));
}

/** 按 href 取唯一链接；没有或重复都返回 undefined，让 toBe 定义失败。 */
function navLink(html: string, href: string) {
  const found = navLinks(html).filter((link) => link.href === href);
  return found.length === 1 ? found[0] : undefined;
}

describe("/operator 外壳渲染（en）", () => {
  it("general：导航不含「Payouts & reconciliation」，权限显示 General", () => {
    const html = renderLayout(
      {
        lang: "en",
        operatorName: "operator-2",
        isFinance: false,
      },
      "/operator/categories",
    );

    expect(html).not.toContain("Payouts &amp; reconciliation");
    // 费率入口（#2934）只对 finance 显示：先确认导航确实渲染出了链接，
    // 再断言 fee-rates 不在其中（否定断言不能空过）。
    expect(navLinks(html).length).toBeGreaterThan(0);
    expect(navLink(html, "/operator/fee-rates")).toBeUndefined();
    expect(html).toContain("General");
    // 页头名字元素显示 loader 下发的 operatorName（#1536 3/3）。
    expect(headerNameSpan(html)).toBe("operator-2");
    // 配置入口指向 Category 列表页。
    expect(html).toContain('href="/operator/categories"');
    expect(html).toContain("Settings");
    // 资质审核入口两档 Operator 都显示（#760）。
    expect(html).toContain("Credential review");
    expect(html).toContain('href="/operator/credentials"');
    // Jobs 入口两档 Operator 都显示，链接到 Job 列表页（#840）。
    expect(html).toContain("Jobs");
    expect(html).toContain('href="/operator/jobs"');
    // 品牌旁的小标签走字典（#573）。
    expect(badgeText(html)).toBe("Ops");
  });

  it("finance：导航含「Payouts & reconciliation」链接到 /operator/payouts（#375），权限显示 Finance", () => {
    const html = renderLayout(
      {
        lang: "en",
        operatorName: "operator-1",
        isFinance: true,
      },
      "/operator/categories",
    );

    // 文字里的 & 在静态 markup 里转义成 &amp;。
    expect(html).toContain("Payouts &amp; reconciliation");
    expect(html).toContain('href="/operator/payouts"');
    // 费率入口（#2934）：finance 有「Fee rates」链接，且排在「对账」之后。
    const links = navLinks(html);
    const reconciliationIndex = links.findIndex(
      (link) => link.href === "/operator/reconciliation",
    );
    const feeRatesIndex = links.findIndex(
      (link) => link.href === "/operator/fee-rates",
    );
    expect(reconciliationIndex).toBeGreaterThan(-1);
    expect(navLink(html, "/operator/fee-rates")?.name).toBe("Fee rates");
    expect(feeRatesIndex).toBeGreaterThan(reconciliationIndex);
    // 资质审核入口两档 Operator 都显示（#760）。
    expect(html).toContain("Credential review");
    expect(html).toContain('href="/operator/credentials"');
    // Jobs 入口两档 Operator 都显示（#840）。
    expect(html).toContain("Jobs");
    expect(html).toContain('href="/operator/jobs"');
    expect(html).toContain("Finance");
    expect(headerNameSpan(html)).toBe("operator-1");
  });
});

describe("/operator 外壳渲染：导航高亮（#375）", () => {
  it("/operator/payouts：payouts 项是当前项，config 项不高亮", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/payouts",
    );

    expect(html).toMatch(currentLink("/operator/payouts"));
    expect(html).not.toMatch(currentLink("/operator/categories"));
  });

  // /operator/fee-rates 有自己的高亮分支（#2934），不落进 config 兜底。
  it("/operator/fee-rates：feeRates 项是当前项，config 项不高亮", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/fee-rates",
    );

    expect(html).toMatch(currentLink("/operator/fee-rates"));
    expect(html).not.toMatch(currentLink("/operator/categories"));
  });

  it("/operator/categories：config 项是当前项，payouts 项不高亮", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/categories",
    );

    expect(html).toMatch(currentLink("/operator/categories"));
    expect(html).not.toMatch(currentLink("/operator/payouts"));
    expect(html).not.toMatch(currentLink("/operator/credentials"));
  });

  it("/operator/jobs：jobs 项是当前项，其余项不高亮（#840，general）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-2", isFinance: false },
      "/operator/jobs",
    );

    expect(html).toMatch(currentLink("/operator/jobs"));
    expect(html).not.toMatch(currentLink("/operator/categories"));
    expect(html).not.toMatch(currentLink("/operator/credentials"));
  });

  it("/operator/jobs：jobs 项是当前项，其余项不高亮（#840，finance）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/jobs",
    );

    expect(html).toMatch(currentLink("/operator/jobs"));
    expect(html).not.toMatch(currentLink("/operator/categories"));
    expect(html).not.toMatch(currentLink("/operator/credentials"));
    expect(html).not.toMatch(currentLink("/operator/payouts"));
  });

  it("导航顺序：Jobs 排第一，general 为 jobs → credentials → disputes → warranty-claims → workers → audit-log → categories，finance 在 workers 后多 payouts、recoveries、reconciliation（#946 验收补测、#1027、#1545、#1498、#1940、#3177）", () => {
    const order = (html: string, hrefs: string[]) =>
      hrefs
        .filter((h) => html.includes(`href="${h}"`))
        .sort(
          (a, b) => html.indexOf(`href="${a}"`) - html.indexOf(`href="${b}"`),
        );
    const all = [
      "/operator/jobs",
      "/operator/credentials",
      "/operator/disputes",
      "/operator/warranty-claims",
      "/operator/workers",
      "/operator/audit-log",
      "/operator/payouts",
      "/operator/recoveries",
      "/operator/reconciliation",
      "/operator/categories",
    ];

    const general = renderLayout(
      { lang: "en", operatorName: "operator-2", isFinance: false },
      "/operator/jobs",
    );
    expect(order(general, all)).toEqual([
      "/operator/jobs",
      "/operator/credentials",
      "/operator/disputes",
      "/operator/warranty-claims",
      "/operator/workers",
      "/operator/audit-log",
      "/operator/categories",
    ]);

    const finance = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/jobs",
    );
    expect(order(finance, all)).toEqual([
      "/operator/jobs",
      "/operator/credentials",
      "/operator/disputes",
      "/operator/warranty-claims",
      "/operator/workers",
      "/operator/audit-log",
      "/operator/payouts",
      "/operator/recoveries",
      "/operator/reconciliation",
      "/operator/categories",
    ]);
  });

  it("/operator/credentials：credentials 项是当前项，config 项不高亮（#760）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-2", isFinance: false },
      "/operator/credentials",
    );

    expect(html).toMatch(currentLink("/operator/credentials"));
    expect(html).not.toMatch(currentLink("/operator/categories"));
  });

  it("/operator/credential-types：credentials 项是当前项，config 项不高亮（#760）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/credential-types",
    );

    expect(html).toMatch(currentLink("/operator/credentials"));
    expect(html).not.toMatch(currentLink("/operator/categories"));
    expect(html).not.toMatch(currentLink("/operator/payouts"));
  });
});

describe("/operator 外壳渲染：Recovery 入口（#1027）", () => {
  it("finance：导航有唯一 Recovery 链接，指向 /operator/recoveries（en）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/categories",
    );

    const recovery = navLink(html, "/operator/recoveries");
    expect(recovery).toBeDefined();
    expect(recovery!.name).toBe("Recovery");
    // 不在 Recovery 页时不高亮。
    expect(recovery!.current).toBe(false);
  });

  it("general：先确认 Credential review 在且唯一，再断言没有 Recovery 链接", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-2", isFinance: false },
      "/operator/categories",
    );

    const credential = navLink(html, "/operator/credentials");
    expect(credential).toBeDefined();
    expect(credential!.name).toBe("Credential review");
    // 权限列为空的 Operator 走同一映射（loader 把空权限映射成
    // isFinance=false，见 operator.test.ts），这里同样没有入口。
    expect(
      navLinks(html).some((link) => link.href === "/operator/recoveries"),
    ).toBe(false);
  });

  it("/operator/recoveries：Recovery 项是当前项，payouts 与 config 不高亮", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/recoveries",
    );

    const recovery = navLink(html, "/operator/recoveries");
    expect(recovery).toBeDefined();
    expect(recovery!.current).toBe(true);
    expect(navLink(html, "/operator/payouts")!.current).toBe(false);
    expect(navLink(html, "/operator/categories")!.current).toBe(false);
  });

  it("zh-CN：finance 的入口文案是「Recovery 处理」，general 没有这个入口", () => {
    const finance = renderLayout(
      { lang: "zh-CN", operatorName: "operator-1", isFinance: true },
      "/operator/categories",
    );

    const recovery = navLink(finance, "/operator/recoveries");
    expect(recovery).toBeDefined();
    expect(recovery!.name).toBe("Recovery 处理");

    const general = renderLayout(
      { lang: "zh-CN", operatorName: "operator-2", isFinance: false },
      "/operator/categories",
    );
    // 先确认导航渲染出来了（资质审核在且唯一），否定断言才不会空过。
    expect(navLink(general, "/operator/credentials")?.name).toBe("Credential 审核");
    expect(
      navLinks(general).some((link) => link.href === "/operator/recoveries"),
    ).toBe(false);
  });
});

describe("/operator 外壳渲染：对账入口（#1498）", () => {
  it("finance：导航有唯一 Reconciliation 链接，指向 /operator/reconciliation（en）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/categories",
    );

    const reconciliation = navLink(html, "/operator/reconciliation");
    expect(reconciliation).toBeDefined();
    expect(reconciliation!.name).toBe("Reconciliation");
    expect(
      navLinks(html).filter((link) => link.name === "Reconciliation"),
    ).toHaveLength(1);
    // 不在对账页时不高亮。
    expect(reconciliation!.current).toBe(false);
  });

  it("general：先确认 Credential review 在且唯一，再断言没有对账链接", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-2", isFinance: false },
      "/operator/categories",
    );

    const credential = navLink(html, "/operator/credentials");
    expect(credential).toBeDefined();
    expect(credential!.name).toBe("Credential review");
    expect(
      navLinks(html).some(
        (link) =>
          link.href === "/operator/reconciliation" ||
          link.name === "Reconciliation",
      ),
    ).toBe(false);
  });

  it("/operator/reconciliation：对账项是当前项，payouts 与 config 不高亮", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/reconciliation",
    );

    const reconciliation = navLink(html, "/operator/reconciliation");
    expect(reconciliation).toBeDefined();
    expect(reconciliation!.current).toBe(true);
    expect(navLink(html, "/operator/payouts")!.current).toBe(false);
    expect(navLink(html, "/operator/categories")!.current).toBe(false);
  });

  it("zh-CN：finance 的入口文案按可访问名精确等于「对账」，general 没有这个入口", () => {
    const finance = renderLayout(
      { lang: "zh-CN", operatorName: "operator-1", isFinance: true },
      "/operator/categories",
    );

    const reconciliation = navLink(finance, "/operator/reconciliation");
    expect(reconciliation).toBeDefined();
    expect(reconciliation!.name).toBe("对账");
    // 精确匹配：「打款与对账」也含「对账」，不能被算进来。
    const exact = navLinks(finance).filter((link) => link.name === "对账");
    expect(exact).toHaveLength(1);
    expect(exact[0].href).toBe("/operator/reconciliation");
    expect(navLink(finance, "/operator/payouts")?.name).toBe("打款与对账");

    const general = renderLayout(
      { lang: "zh-CN", operatorName: "operator-2", isFinance: false },
      "/operator/categories",
    );
    // 先确认导航渲染出来了（资质审核在且唯一），否定断言才不会空过。
    expect(navLink(general, "/operator/credentials")?.name).toBe("Credential 审核");
    expect(
      navLinks(general).some(
        (link) =>
          link.href === "/operator/reconciliation" || link.name === "对账",
      ),
    ).toBe(false);
  });
});

describe("/operator 外壳渲染：Dispute 入口（#1292）", () => {
  it("general：导航有唯一 Dispute 链接指向 /operator/disputes，非 Dispute 页不高亮（en）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-2", isFinance: false },
      "/operator/categories",
    );

    const disputes = navLink(html, "/operator/disputes");
    expect(disputes).toBeDefined();
    expect(disputes!.name).toBe("Dispute");
    expect(disputes!.current).toBe(false);
    // 此时当前项是 config（先确认在且唯一，否定断言才不空过）。
    expect(navLink(html, "/operator/categories")!.current).toBe(true);
  });

  it("finance：导航同样有唯一 Dispute 链接，两档权限都可见（en）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/categories",
    );

    const disputes = navLink(html, "/operator/disputes");
    expect(disputes).toBeDefined();
    expect(disputes!.name).toBe("Dispute");
    expect(disputes!.current).toBe(false);
  });

  it("/operator/disputes：Dispute 项是当前项，config 项不高亮", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-2", isFinance: false },
      "/operator/disputes",
    );

    expect(navLink(html, "/operator/disputes")!.current).toBe(true);
    expect(navLink(html, "/operator/categories")).toBeDefined();
    expect(navLink(html, "/operator/categories")!.current).toBe(false);
  });

  it("/operator/disputes/a1：证据页下 Dispute 项仍是当前项，config 项不高亮", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/disputes/a1",
    );

    expect(navLink(html, "/operator/disputes")!.current).toBe(true);
    expect(navLink(html, "/operator/categories")).toBeDefined();
    expect(navLink(html, "/operator/categories")!.current).toBe(false);
  });

  it("zh-CN：两档权限的入口文案都是「Dispute」（沿用译名，不改成「争议」）", () => {
    const general = renderLayout(
      { lang: "zh-CN", operatorName: "operator-2", isFinance: false },
      "/operator/categories",
    );
    // 先确认导航渲染出来了（资质审核在且唯一），否定断言才不会空过。
    expect(navLink(general, "/operator/credentials")?.name).toBe("Credential 审核");
    expect(navLink(general, "/operator/disputes")?.name).toBe("Dispute");

    const finance = renderLayout(
      { lang: "zh-CN", operatorName: "operator-1", isFinance: true },
      "/operator/categories",
    );
    expect(navLink(finance, "/operator/disputes")?.name).toBe("Dispute");
  });
});

describe("/operator 外壳渲染：质保入口（#1545）", () => {
  it("general：导航有唯一质保链接指向 /operator/warranty-claims，非质保页不高亮（en）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-2", isFinance: false },
      "/operator/categories",
    );

    const warranty = navLink(html, "/operator/warranty-claims");
    expect(warranty).toBeDefined();
    expect(warranty!.name).toBe("Warranty claims");
    expect(warranty!.current).toBe(false);
    // 此时当前项是 config（先确认在且唯一，否定断言才不空过）。
    expect(navLink(html, "/operator/categories")!.current).toBe(true);
  });

  it("finance：导航同样有唯一质保链接，两档权限都可见（en）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/categories",
    );

    const warranty = navLink(html, "/operator/warranty-claims");
    expect(warranty).toBeDefined();
    expect(warranty!.name).toBe("Warranty claims");
    expect(warranty!.current).toBe(false);
  });

  it("zh-CN：两档权限的入口文案都是「质保」", () => {
    const general = renderLayout(
      { lang: "zh-CN", operatorName: "operator-2", isFinance: false },
      "/operator/categories",
    );
    expect(navLink(general, "/operator/warranty-claims")?.name).toBe("质保");

    const finance = renderLayout(
      { lang: "zh-CN", operatorName: "operator-1", isFinance: true },
      "/operator/categories",
    );
    expect(navLink(finance, "/operator/warranty-claims")?.name).toBe("质保");
  });

  it("/operator/warranty-claims：质保项是当前项，其余项都不高亮（general）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-2", isFinance: false },
      "/operator/warranty-claims",
    );

    // 侧栏整表按元素比对：当前项恰好一个且是质保，其余项不高亮一并断言到。
    expect(
      navLinks(html).map((link) => [link.href, link.current]),
    ).toEqual([
      ["/operator/jobs", false],
      ["/operator/credentials", false],
      ["/operator/identity", false],
      ["/operator/disputes", false],
      ["/operator/warranty-claims", true],
      ["/operator/workers", false],
      ["/operator/audit-log", false],
      ["/operator/categories", false],
    ]);
  });

  it("/operator/warranty-claims/c1：详情页下质保项仍是当前项，其余项都不高亮（finance）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/warranty-claims/c1",
    );

    expect(
      navLinks(html).map((link) => [link.href, link.current]),
    ).toEqual([
      ["/operator/jobs", false],
      ["/operator/credentials", false],
      ["/operator/identity", false],
      ["/operator/disputes", false],
      ["/operator/warranty-claims", true],
      ["/operator/workers", false],
      ["/operator/audit-log", false],
      ["/operator/payouts", false],
      ["/operator/recoveries", false],
      ["/operator/reconciliation", false],
      ["/operator/fee-rates", false],
      ["/operator/categories", false],
    ]);
  });
});

describe("/operator 外壳渲染：Worker 入口（#1940）", () => {
  it("general：导航有唯一 Workers 链接指向 /operator/workers，非 Worker 页不高亮（en）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-2", isFinance: false },
      "/operator/categories",
    );

    const workers = navLink(html, "/operator/workers");
    expect(workers).toBeDefined();
    expect(workers!.name).toBe("Workers");
    expect(workers!.current).toBe(false);
    // 此时当前项是 config（先确认在且唯一，否定断言才不空过）。
    expect(navLink(html, "/operator/categories")!.current).toBe(true);
  });

  it("finance：导航同样有唯一 Workers 链接，两档权限都可见（en）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/categories",
    );

    const workers = navLink(html, "/operator/workers");
    expect(workers).toBeDefined();
    expect(workers!.name).toBe("Workers");
    expect(workers!.current).toBe(false);
  });

  it("zh-CN：两档权限的入口文案都是「工人」", () => {
    const general = renderLayout(
      { lang: "zh-CN", operatorName: "operator-2", isFinance: false },
      "/operator/categories",
    );
    expect(navLink(general, "/operator/workers")?.name).toBe("工人");

    const finance = renderLayout(
      { lang: "zh-CN", operatorName: "operator-1", isFinance: true },
      "/operator/categories",
    );
    expect(navLink(finance, "/operator/workers")?.name).toBe("工人");
  });

  it("/operator/workers：workers 项是当前项，其余项都不高亮（general）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-2", isFinance: false },
      "/operator/workers",
    );

    // 侧栏整表按元素比对：当前项恰好一个且是 workers，其余项不高亮一并断言到。
    expect(
      navLinks(html).map((link) => [link.href, link.current]),
    ).toEqual([
      ["/operator/jobs", false],
      ["/operator/credentials", false],
      ["/operator/identity", false],
      ["/operator/disputes", false],
      ["/operator/warranty-claims", false],
      ["/operator/workers", true],
      ["/operator/audit-log", false],
      ["/operator/categories", false],
    ]);
  });

  it("/operator/workers/w1：详情页下 workers 项仍是当前项，其余项都不高亮（finance）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/workers/w1",
    );

    expect(
      navLinks(html).map((link) => [link.href, link.current]),
    ).toEqual([
      ["/operator/jobs", false],
      ["/operator/credentials", false],
      ["/operator/identity", false],
      ["/operator/disputes", false],
      ["/operator/warranty-claims", false],
      ["/operator/workers", true],
      ["/operator/audit-log", false],
      ["/operator/payouts", false],
      ["/operator/recoveries", false],
      ["/operator/reconciliation", false],
      ["/operator/fee-rates", false],
      ["/operator/categories", false],
    ]);
  });
});

describe("/operator 外壳渲染：审计记录入口（#3177）", () => {
  it("general：导航有唯一 Audit log 链接指向 /operator/audit-log，非本页不高亮（en）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-2", isFinance: false },
      "/operator/categories",
    );

    const auditLog = navLink(html, "/operator/audit-log");
    expect(auditLog).toBeDefined();
    expect(auditLog!.name).toBe("Audit log");
    expect(auditLog!.current).toBe(false);
    // 此时当前项是 config（先确认在且唯一，否定断言才不空过）。
    expect(navLink(html, "/operator/categories")!.current).toBe(true);
  });

  it("finance：导航同样有唯一 Audit log 链接，两档权限都可见（en）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/categories",
    );

    const auditLog = navLink(html, "/operator/audit-log");
    expect(auditLog).toBeDefined();
    expect(auditLog!.name).toBe("Audit log");
    expect(auditLog!.current).toBe(false);
  });

  it("zh-CN：两档权限的入口文案都是「审计记录」", () => {
    const general = renderLayout(
      { lang: "zh-CN", operatorName: "operator-2", isFinance: false },
      "/operator/categories",
    );
    expect(navLink(general, "/operator/audit-log")?.name).toBe("审计记录");

    const finance = renderLayout(
      { lang: "zh-CN", operatorName: "operator-1", isFinance: true },
      "/operator/categories",
    );
    expect(navLink(finance, "/operator/audit-log")?.name).toBe("审计记录");
  });

  it("/operator/audit-log：audit-log 项是当前项，其余项都不高亮（general）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-2", isFinance: false },
      "/operator/audit-log",
    );

    // 侧栏整表按元素比对：当前项恰好一个且是 audit-log，config 不高亮一并断言到。
    expect(
      navLinks(html).map((link) => [link.href, link.current]),
    ).toEqual([
      ["/operator/jobs", false],
      ["/operator/credentials", false],
      ["/operator/identity", false],
      ["/operator/disputes", false],
      ["/operator/warranty-claims", false],
      ["/operator/workers", false],
      ["/operator/audit-log", true],
      ["/operator/categories", false],
    ]);
  });

  it("/operator/audit-log?page=2：翻页时 audit-log 项仍是当前项（finance）", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "operator-1", isFinance: true },
      "/operator/audit-log?page=2",
    );

    expect(navLink(html, "/operator/audit-log")!.current).toBe(true);
    expect(navLink(html, "/operator/categories")!.current).toBe(false);
  });
});

describe("/operator 外壳渲染（zh-CN）", () => {
  it("general：中文导航与权限标签，无财务入口", () => {
    const html = renderLayout(
      {
        lang: "zh-CN",
        operatorName: "operator-2",
        isFinance: false,
      },
      "/operator/categories",
    );

    expect(html).not.toContain("打款与对账");
    // 费率入口（#2934）只对 finance 显示：先确认导航有链接，再断言不在。
    expect(navLinks(html).length).toBeGreaterThan(0);
    expect(navLink(html, "/operator/fee-rates")).toBeUndefined();
    expect(html).toContain("普通");
    expect(headerNameSpan(html)).toBe("operator-2");
    expect(html).toContain("配置");
    // Jobs 入口两档 Operator 都显示（#840）。
    expect(html).toContain("工单");
    expect(html).toContain('href="/operator/jobs"');
    // 品牌旁的小标签走字典（#573）：中文文案，不再出现写死的 Ops。
    expect(badgeText(html)).toBe("运营");
    expect(html).not.toContain("Ops");
  });

  it("finance：中文财务入口与标签，链接到打款页", () => {
    const html = renderLayout(
      {
        lang: "zh-CN",
        operatorName: "operator-1",
        isFinance: true,
      },
      "/operator/categories",
    );

    expect(html).toContain("打款与对账");
    expect(html).toContain('href="/operator/payouts"');
    // 费率入口（#2934）：中文标签「费率」，同样排在「对账」之后。
    const links = navLinks(html);
    const reconciliationIndex = links.findIndex(
      (link) => link.href === "/operator/reconciliation",
    );
    const feeRatesIndex = links.findIndex(
      (link) => link.href === "/operator/fee-rates",
    );
    expect(reconciliationIndex).toBeGreaterThan(-1);
    expect(navLink(html, "/operator/fee-rates")?.name).toBe("费率");
    expect(feeRatesIndex).toBeGreaterThan(reconciliationIndex);
    // Jobs 入口两档 Operator 都显示（#840）。
    expect(html).toContain("工单");
    expect(html).toContain('href="/operator/jobs"');
    expect(html).toContain("财务");
  });
});

describe("/operator 外壳渲染：顶栏退出登录按钮（#1480 拆 3/4，#1526）", () => {
  // 外壳不 import 字典：布局从字典取 common.ui.signOut 传给外壳；退出入口
  // 不分权限档位，两档各测一种语言。
  it.each([
    ["en", "Sign out", false],
    ["zh-CN", "退出登录", true],
  ] as const)(
    "%s：页头有唯一的「%s」按钮（isFinance=%s），所在表单原生 POST /logout",
    (lang, label, isFinance) => {
      const html = renderLayout(
        { lang, operatorName: isFinance ? "operator-1" : "operator-2", isFinance },
        "/operator/jobs",
      );

      const buttons = buttonTagsByName(html, label);
      expect(buttons).toHaveLength(1);
      expect(buttons[0]).toContain('type="submit"');
      // /logout 是没有组件的 resource route：按钮在原生 <form> 里整页提交，
      // 不是 React Router 的 <Form>（走 fetch，不会整页跳转）。
      const forms = formTags(html);
      expect(forms).toHaveLength(1);
      expect(forms[0]).toContain('method="post"');
      expect(forms[0]).toContain('action="/logout"');
      // 位置：在页头里、权限标签之后。
      const permission = t(
        lang,
        isFinance
          ? "common.operator.permission.finance"
          : "common.operator.permission.general",
      );
      const permissionAt = html.indexOf(`>${permission}</span>`);
      expect(permissionAt).toBeGreaterThan(-1);
      const formAt = html.indexOf('action="/logout"');
      expect(formAt).toBeGreaterThan(permissionAt);
      expect(html.indexOf("</header>")).toBeGreaterThan(formAt);
    },
  );
});

// 顶栏名字（#1536 3/3）：布局 loader 算好 operatorName（displayName → 种子
// 预置名 → id，loader 侧的映射在 operator.test.ts），外壳只负责把它显示在
// 页头。按元素断言：名字是页头里唯一的 span.min-w-0.truncate
//（app/ui/shell-operator.tsx），不在整页 HTML 里搜字。
function headerNameSpan(html: string): string {
  const matches = [...html.matchAll(/<span class="min-w-0 truncate font-medium">([^<]*)<\/span>/g)];
  expect(matches).toHaveLength(1);
  return matches[0][1];
}

describe("/operator 外壳渲染：顶栏 Operator 名字（#1536 3/3）", () => {
  it("有 displayName：页头名字元素原样显示显示名", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "Ops Alice", isFinance: false },
      "/operator/jobs",
    );

    expect(headerNameSpan(html)).toBe("Ops Alice");
  });

  it("非种子账号没有显示名：页头名字元素显示用户 id 本身，不是 Unknown user", () => {
    const html = renderLayout(
      { lang: "en", operatorName: "b7e6a1c2-3d4e-4f5a-9b8c-1a2b3c4d5e6f", isFinance: true },
      "/operator/payouts",
    );

    expect(headerNameSpan(html)).toBe(
      "b7e6a1c2-3d4e-4f5a-9b8c-1a2b3c4d5e6f",
    );
    expect(html).not.toContain("Unknown user");
  });
});
