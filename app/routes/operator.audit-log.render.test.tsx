// /operator/audit-log 列表页的渲染测试（#3177 列表，#3178 筛选）：中英文
// 七个表头按 <th> 元素断言（漏渲染一列、文案写死都不会漏过）；系统写入
// 的行操作人显示 System / 系统、数据主体为空显示 —、范围为空显示
// Platform / 平台、有 Organization 显示名称，都按单元格内容断言。
// #3178：操作人 / 数据主体名字渲染成带筛选参数的链接、已生效筛选渲染成
// 可清除标签、翻页链接保留筛选、general 下拉框不列资金类动作、「范围」
// 列不折行。写法照 operator.workers.render.test.tsx（createRoutesStub +
// hydrationData，loaderData 直接送进去）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import type { AuditAction } from "../core/audit-log";
import type { Lang } from "../i18n";
import type { ActiveAuditLogFilter } from "../operator/audit-log-filter";
import { unescapeEntities } from "../test/markup";
import OperatorAuditLogPage from "./operator.audit-log";

/** 与 loader 下发一致：行里只有 id / 各列完整 id 和缩短后的展示串（见路由模块）。 */
type Row = {
  id: string;
  occurredAtLabel: string;
  actorUserId: string | null;
  actorLabel: string;
  actionLabel: string;
  subjectId: string | null;
  subjectLabel: string;
  objectId: string | null;
  objectLabel: string;
  scopeLabel: string;
  reasonLabel: string;
};

type LoaderData = {
  lang: Lang;
  rows: Row[];
  page: number;
  total: number;
  pageSize: number;
  active: ActiveAuditLogFilter;
  activeActorName: string | null;
  activeSubjectName: string | null;
  actionOptions: Array<{ value: AuditAction; label: string }>;
};

/** 无筛选时的其余 loaderData 字段（不带筛选的老用例共用）。 */
const BASE: Pick<
  LoaderData,
  "active" | "activeActorName" | "activeSubjectName" | "actionOptions"
> = {
  active: {},
  activeActorName: null,
  activeSubjectName: null,
  actionOptions: [{ value: "worker.ban", label: "Worker banned" }],
};

/** 表头单元格的文字：<th> 内层去掉标签（#3178 起范围列有 nowrap 的 span）再反转义。 */
function thTexts(html: string): string[] {
  return [...html.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map((match) =>
    unescapeEntities(match[1].replace(/<[^>]*>/g, "")),
  );
}

/** 数据单元格的文字：<td> 内层去掉标签（时间 / 对象列里有 span）再反转义。 */
function cellTexts(html: string): string[] {
  return [...html.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((match) =>
    unescapeEntities(match[1].replace(/<[^>]*>/g, "")),
  );
}

/** <option> 的 value 按出现顺序（第 0 个是「全部」的空串）。 */
function optionValues(html: string): string[] {
  return [...html.matchAll(/<option\b[^>]*value="([^"]*)"/g)].map(
    (match) => match[1],
  );
}

function renderPage(input: LoaderData): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.audit-log",
      path: "/operator/audit-log",
      Component: OperatorAuditLogPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/audit-log"]}
      hydrationData={{
        loaderData: { "routes/operator.audit-log": input },
      }}
    />,
  );
}

/** 一条系统写入、主体为空、平台范围、理由为空的记录。 */
const SYSTEM_ROW: Row = {
  id: "audit-1",
  occurredAtLabel: "27 Dec 2026, 18:00",
  actorUserId: null,
  actorLabel: "System",
  actionLabel: "Worker banned",
  subjectId: null,
  subjectLabel: "—",
  objectId: null,
  objectLabel: "—",
  scopeLabel: "Platform",
  reasonLabel: "—",
};

describe("/operator/audit-log 列表页：表头（#3177）", () => {
  it("en：七个表头依次是 Time / Actor / Action / Data subject / Object / Scope / Reason", () => {
    const html = renderPage({
      lang: "en",
      rows: [SYSTEM_ROW],
      page: 1,
      total: 1,
      pageSize: 50,
      ...BASE,
    });

    // 按元素全等断言：多列、少列、顺序错、文案改词都变红。
    expect(thTexts(html)).toEqual([
      "Time",
      "Actor",
      "Action",
      "Data subject",
      "Object",
      "Scope",
      "Reason",
    ]);
  });

  it("zh-CN：七个表头依次是 时间 / 操作人 / 动作 / 数据主体 / 对象 / 范围 / 理由", () => {
    const html = renderPage({
      lang: "zh-CN",
      rows: [SYSTEM_ROW],
      page: 1,
      total: 1,
      pageSize: 50,
      ...BASE,
    });

    expect(thTexts(html)).toEqual([
      "时间",
      "操作人",
      "动作",
      "数据主体",
      "对象",
      "范围",
      "理由",
    ]);
  });
});

describe("/operator/audit-log 列表页：单元格显示（#3177）", () => {
  it("en：系统写入显示 System，数据主体为空 —，范围为空 Platform，理由为空 —", () => {
    const html = renderPage({
      lang: "en",
      rows: [SYSTEM_ROW],
      page: 1,
      total: 1,
      pageSize: 50,
      ...BASE,
    });

    const cells = cellTexts(html);
    expect(cells).toHaveLength(7);
    expect(cells).toEqual([
      "27 Dec 2026, 18:00",
      "System",
      "Worker banned",
      "—",
      "—",
      "Platform",
      "—",
    ]);
  });

  it("zh-CN：系统写入显示 系统，范围为空显示 平台", () => {
    const html = renderPage({
      lang: "zh-CN",
      rows: [{ ...SYSTEM_ROW, actorLabel: "系统", scopeLabel: "平台" }],
      page: 1,
      total: 1,
      pageSize: 50,
      ...BASE,
    });

    const cells = cellTexts(html);
    expect(cells).toHaveLength(7);
    expect(cells[1]).toBe("系统");
    expect(cells[5]).toBe("平台");
  });

  it("数据主体有名字只显示名字（不拼 id），Organization 范围显示名称", () => {
    const html = renderPage({
      lang: "en",
      rows: [
        {
          id: "audit-2",
          occurredAtLabel: "27 Dec 2026, 18:01",
          actorUserId: "operator-hank",
          actorLabel: "Hank",
          actionLabel: "Organization member added",
          subjectId: "org-1",
          subjectLabel: "Auckland Builders",
          objectId: "m-1",
          objectLabel: "membership m-1",
          scopeLabel: "Auckland Builders",
          reasonLabel: "Onboarded by ops",
        },
      ],
      page: 1,
      total: 1,
      pageSize: 50,
      ...BASE,
    });

    const cells = cellTexts(html);
    expect(cells).toHaveLength(7);
    expect(cells).toEqual([
      "27 Dec 2026, 18:01",
      "Hank",
      "Organization member added",
      "Auckland Builders",
      "membership m-1",
      "Auckland Builders",
      "Onboarded by ops",
    ]);
    // 有名字也不出现「名字 (id)」拼串（#3306）。
    expect(html).not.toContain("(org-1)");
  });

  it("没名字的主体与对象只显示缩短 id，页面文本不含完整 UUID，完整 id 在 title（#3306）", () => {
    const UUID = "0f1e2d3c-4b5a-4987-8c9d-0e1f2a3b4c5d";
    const html = renderPage({
      lang: "en",
      rows: [
        {
          ...SYSTEM_ROW,
          id: "audit-3",
          actorUserId: UUID,
          actorLabel: "0f1e2d3c…",
          subjectId: UUID,
          subjectLabel: "0f1e2d3c…",
          objectId: UUID,
          objectLabel: `job 0f1e2d3c…`,
          scopeLabel: "0f1e2d3c…",
        },
      ],
      page: 1,
      total: 1,
      pageSize: 50,
      ...BASE,
    });

    // 先断言目标单元格存在且唯一，再做否定断言（不空过）。
    const cells = cellTexts(html);
    expect(cells).toHaveLength(7);
    expect(cells.filter((text) => text.includes("0f1e2d3c…"))).toHaveLength(4);
    // 缩短 id 的格子里不出现完整 UUID 文本；完整 id 只出现在 title
    //（actor、subject、object 三格）与筛选链接 href（actor、subject）
    // 里，共 5 处。范围列（#3669）的 title 改放完整标签文本（这里就是
    // 缩短 id 本身），完整组织 id 不再放 title。
    expect(html.match(new RegExp(UUID, "g"))).toHaveLength(5);
    expect(html.match(new RegExp(`title="${UUID}"`, "g"))).toHaveLength(3);
    // 链接仍带完整 id（筛选参数照旧）。
    expect(html).toContain(`href="/operator/audit-log?actor=${UUID}"`);
    expect(html).toContain(`href="/operator/audit-log?subject=${UUID}"`);
  });
});

describe("/operator/audit-log 列表页：长文本列截断（#3669，#3645 AUD-008）", () => {
  it("六个文本列由 DataTable 的 truncate 选项截断（128px 上限，7 列表装不下 240px），title 放完整文本；时间列不包截断层", () => {
    const html = renderPage({
      lang: "en",
      rows: [
        {
          id: "audit-3669",
          occurredAtLabel: "27 Dec 2026, 18:02",
          actorUserId: "operator-hank",
          actorLabel: "Hank",
          actionLabel: "Organization member added",
          subjectId: "org-1",
          subjectLabel: "Auckland Builders",
          objectId: "m-1",
          objectLabel: "membership m-1",
          scopeLabel: "Auckland Builders",
          reasonLabel: "Onboarded by ops",
        },
      ],
      page: 1,
      total: 1,
      pageSize: 50,
      ...BASE,
    });

    // 按 td 元素逐格断言（#1101）：列序 时间0 操作人1 动作2 主体3
    // 对象4 范围5 理由6。截断层是 td 内容外层的 span，class 与 title
    // 在同一层（悬停整格出提示）；操作人 / 主体是链接时链接自己的
    // title 仍是完整 id（#3306），截断层 title 是显示名。七列全量
    // 全等断言：上限写错（128 ↔ 240）、哪列漏截 / 多截都会变红。
    const tds = [...html.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map(
      (match) => match[1],
    );
    expect(tds).toHaveLength(7);
    expect(tds[0]).toBe(
      '<span class="whitespace-nowrap tabular-nums">27 Dec 2026, 18:02</span>',
    );
    expect(tds[1]).toBe(
      '<span class="block max-w-[128px] truncate" title="Hank"><a title="operator-hank" class="text-primary hover:underline" href="/operator/audit-log?actor=operator-hank" data-discover="true">Hank</a></span>',
    );
    expect(tds[2]).toBe(
      '<span class="block max-w-[128px] truncate" title="Organization member added">Organization member added</span>',
    );
    expect(tds[3]).toBe(
      '<span class="block max-w-[128px] truncate" title="Auckland Builders"><a title="org-1" class="text-primary hover:underline" href="/operator/audit-log?subject=org-1" data-discover="true">Auckland Builders</a></span>',
    );
    expect(tds[4]).toBe(
      '<span class="block max-w-[128px] truncate"><span class="tabular-nums" title="m-1">membership m-1</span></span>',
    );
    expect(tds[5]).toBe(
      '<span class="block max-w-[128px] truncate" title="Auckland Builders">Auckland Builders</span>',
    );
    expect(tds[6]).toBe(
      '<span class="block max-w-[128px] truncate" title="Onboarded by ops">Onboarded by ops</span>',
    );
  });
});

describe("/operator/audit-log 列表页：翻页（#3177）", () => {
  it("total 超过一页时渲染 Pager，下一页链接是 ?page=2", () => {
    const html = renderPage({
      lang: "en",
      rows: Array.from({ length: 50 }, (_, i) => ({
        ...SYSTEM_ROW,
        id: `audit-${i}`,
      })),
      page: 1,
      total: 55,
      pageSize: 50,
      ...BASE,
    });

    expect(html).toContain('href="/operator/audit-log?page=2"');
  });

  it("只有一页时不渲染 Pager", () => {
    const html = renderPage({
      lang: "en",
      rows: [SYSTEM_ROW],
      page: 1,
      total: 1,
      pageSize: 50,
      ...BASE,
    });

    expect(html).not.toContain("/operator/audit-log?page=");
  });
});

describe("/operator/audit-log 列表页：空态（#3177）", () => {
  it("en：没有记录时空态整行显示提示文案", () => {
    const html = renderPage({
      lang: "en",
      rows: [],
      page: 1,
      total: 0,
      pageSize: 50,
      ...BASE,
    });

    const cells = cellTexts(html);
    expect(cells).toEqual(["No audit records"]);
  });
});

describe("/operator/audit-log 列表页：名字链接（#3178）", () => {
  it("操作人名字是链接：href 带 actor=、保留其他已生效筛选、不带 page", () => {
    const html = renderPage({
      lang: "en",
      rows: [
        { ...SYSTEM_ROW, id: "audit-2", actorUserId: "operator-hank", actorLabel: "Hank" },
      ],
      page: 1,
      total: 1,
      pageSize: 50,
      ...BASE,
      active: { subject: "worker-subject", action: "worker.ban" },
      activeSubjectName: "Sue",
    });

    expect(html).toContain(
      'href="/operator/audit-log?actor=operator-hank&amp;subject=worker-subject&amp;action=worker.ban"',
    );
  });

  it("数据主体名字是链接：href 带 subject=、保留其他已生效筛选", () => {
    const html = renderPage({
      lang: "en",
      rows: [
        {
          ...SYSTEM_ROW,
          id: "audit-3",
          subjectId: "org-1",
          subjectLabel: "Auckland Builders",
        },
      ],
      page: 1,
      total: 1,
      pageSize: 50,
      ...BASE,
      active: { from: "2026-12-01" },
    });

    expect(html).toContain(
      'href="/operator/audit-log?subject=org-1&amp;from=2026-12-01"',
    );
  });

  it("系统操作人（actorUserId 为 null）不是链接，页面上没有 actor= 链接", () => {
    const html = renderPage({
      lang: "en",
      rows: [SYSTEM_ROW],
      page: 1,
      total: 1,
      pageSize: 50,
      ...BASE,
    });

    expect(html).not.toContain("actor=");
    // 数据主体为空同样不是链接。
    expect(html).not.toContain("subject=");
  });
});

describe("/operator/audit-log 列表页：可清除筛选标签（#3178）", () => {
  it("每类已生效筛选渲染成一个标签：内容按元素断言，× 的清除链接去掉对应参数、不带 page", () => {
    const html = renderPage({
      lang: "en",
      rows: [],
      page: 1,
      total: 0,
      pageSize: 50,
      ...BASE,
      active: {
        actor: "operator-hank",
        subject: "worker-subject",
        action: "worker.ban",
        from: "2026-12-01",
        to: "2026-12-07",
      },
      activeActorName: "Hank",
      activeSubjectName: "Sue",
    });

    // 五个标签各一次（先断言存在且唯一，再断言内容）。「>文字<」限定
    // 可见文本节点，不会数到 aria-label 里的同一句。
    expect(html.match(/>Actor: Hank</g)).toHaveLength(1);
    // 有名字的筛选标签只显示名字、不拼 id（#3306）；清除链接仍带完整 id。
    expect(html.match(/>Data subject: Sue</g)).toHaveLength(1);
    expect(html.match(/>Action: Worker banned</g)).toHaveLength(1);
    expect(html.match(/>From: 2026-12-01</g)).toHaveLength(1);
    expect(html.match(/>To: 2026-12-07</g)).toHaveLength(1);
    // 清除链接逐个去掉自己的参数、保留其他筛选（&amp; 为 SSR 转义）。
    expect(html).toContain(
      'href="/operator/audit-log?subject=worker-subject&amp;action=worker.ban&amp;from=2026-12-01&amp;to=2026-12-07"',
    );
    expect(html).toContain(
      'href="/operator/audit-log?actor=operator-hank&amp;action=worker.ban&amp;from=2026-12-01&amp;to=2026-12-07"',
    );
    expect(html).toContain(
      'href="/operator/audit-log?actor=operator-hank&amp;subject=worker-subject&amp;from=2026-12-01&amp;to=2026-12-07"',
    );
    expect(html).toContain(
      'href="/operator/audit-log?actor=operator-hank&amp;subject=worker-subject&amp;action=worker.ban&amp;to=2026-12-07"',
    );
    expect(html).toContain(
      'href="/operator/audit-log?actor=operator-hank&amp;subject=worker-subject&amp;action=worker.ban&amp;from=2026-12-01"',
    );
    // 清除按钮的 aria-label 走字典模板（× 对读屏隐藏）。
    expect(html).toContain('aria-label="Remove filter: Action: Worker banned"');
    expect(html).toContain('<span aria-hidden="true">×</span>');
  });

  it("zh-CN：标签前缀是 操作人 / 数据主体 / 动作 / 起 / 止", () => {
    const html = renderPage({
      lang: "zh-CN",
      rows: [],
      page: 1,
      total: 0,
      pageSize: 50,
      ...BASE,
      active: { actor: "operator-hank", to: "2026-12-07" },
      activeActorName: "Hank",
    });

    expect(html).toContain("操作人：Hank");
    expect(html).toContain("止：2026-12-07");
    expect(html).toContain('aria-label="移除筛选：操作人：Hank"');
  });

  it("没有已生效筛选时不渲染标签，空态仍是「没有记录」", () => {
    const html = renderPage({
      lang: "en",
      rows: [],
      page: 1,
      total: 0,
      pageSize: 50,
      ...BASE,
    });

    expect(html).not.toContain("Remove filter");
    expect(html).toContain("No audit records");
    expect(html).not.toContain("No records match the filters");
  });

  it("筛选后为空：空态换成「没有符合筛选条件」的文案", () => {
    const html = renderPage({
      lang: "en",
      rows: [],
      page: 1,
      total: 0,
      pageSize: 50,
      ...BASE,
      active: { from: "2026-12-01" },
    });

    expect(html).toContain("No records match the filters");
    expect(html).not.toContain("No audit records");
  });
});

describe("/operator/audit-log 列表页：翻页保留筛选（#3178）", () => {
  it("Pager 链接带上已生效筛选参数", () => {
    const html = renderPage({
      lang: "en",
      rows: Array.from({ length: 50 }, (_, i) => ({
        ...SYSTEM_ROW,
        id: `audit-${i}`,
      })),
      page: 1,
      total: 55,
      pageSize: 50,
      ...BASE,
      active: { actor: "operator-hank", action: "worker.ban" },
      activeActorName: "Hank",
    });

    expect(html).toContain(
      'href="/operator/audit-log?actor=operator-hank&amp;action=worker.ban&amp;page=2"',
    );
  });
});

describe("/operator/audit-log 列表页：动作下拉框（#3178）", () => {
  it("finance：选项是「全部」（空串）+ 全部动作码", () => {
    const html = renderPage({
      lang: "en",
      rows: [],
      page: 1,
      total: 0,
      pageSize: 50,
      ...BASE,
      actionOptions: [
        { value: "worker.ban", label: "Worker banned" },
        { value: "payout.run", label: "Payout run" },
      ],
    });

    expect(optionValues(html)).toEqual(["", "worker.ban", "payout.run"]);
  });

  it("general：选项不含资金类动作码", () => {
    const html = renderPage({
      lang: "en",
      rows: [],
      page: 1,
      total: 0,
      pageSize: 50,
      ...BASE,
      actionOptions: [{ value: "worker.ban", label: "Worker banned" }],
    });

    expect(optionValues(html)).toEqual(["", "worker.ban"]);
    expect(html).not.toContain("payout.run");
  });

  it("已生效的动作筛选作为下拉框选中值", () => {
    const html = renderPage({
      lang: "en",
      rows: [],
      page: 1,
      total: 0,
      pageSize: 50,
      ...BASE,
      active: { action: "worker.ban" },
    });

    expect(html).toContain('<option value="worker.ban" selected="">');
    expect(html).not.toContain('<option value="" selected="">');
  });

  it("没有动作筛选时选中「全部」（空串）", () => {
    const html = renderPage({
      lang: "en",
      rows: [],
      page: 1,
      total: 0,
      pageSize: 50,
      ...BASE,
    });

    expect(html).toContain('<option value="" selected="">');
  });
});

describe("/operator/audit-log 列表页：「范围」列不折行（#3178，#3234 审核截图）", () => {
  it("表头包 nowrap 的 span；单元格由 DataTable 的 truncate 选项单行截断，title 放完整文本（#3669）", () => {
    const html = renderPage({
      lang: "en",
      rows: [SYSTEM_ROW],
      page: 1,
      total: 1,
      pageSize: 50,
      ...BASE,
    });

    const thInners = [...html.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map(
      (match) => match[1],
    );
    // 按元素断言第 6 列（范围）的表头是 nowrap 的 span，文案没变。
    expect(thInners[5]).toBe('<span class="whitespace-nowrap">Scope</span>');
    const tdInners = [...html.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map(
      (match) => match[1],
    );
    expect(tdInners[5]).toBe(
      '<span class="block max-w-[128px] truncate" title="Platform">Platform</span>',
    );
  });
});

describe("/operator/audit-log 列表页：长 id 列不折行、显缩短 id（#3306）", () => {
  it("时间、操作人、范围三列表头与单元格带 whitespace-nowrap；数据主体、对象显缩短 id 且同样不折行，完整 id 在 title", () => {
    const LONG = "00000000-0000-4000-8000-000000003246";
    const html = renderPage({
      lang: "zh-CN",
      rows: [
        SYSTEM_ROW,
        {
          ...SYSTEM_ROW,
          id: "audit-2",
          actorUserId: "operator-2",
          actorLabel: "运营 2",
          subjectId: LONG,
          subjectLabel: "00000000…",
          objectId: LONG,
          objectLabel: "job 00000000…",
          scopeLabel: "平台",
        },
      ],
      page: 1,
      total: 2,
      pageSize: 50,
      ...BASE,
    });

    const thInners = [...html.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map(
      (match) => match[1],
    );
    expect(thInners).toHaveLength(7);
    for (const index of [0, 1, 5]) {
      expect(thInners[index]).toMatch(/^<span class="whitespace-nowrap">[^<]+<\/span>$/);
    }
    const rowsHtml = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)].map(
      (match) => [...match[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((cell) => cell[1]),
    ).filter((cells) => cells.length === 7);
    expect(rowsHtml).toHaveLength(2);
    // 系统操作人（纯文本）与用户操作人（链接）都在 128px 截断层里单行
    //（#3669 起单行由截断层保证，单元格不再自带 nowrap）。
    expect(rowsHtml[0]![1]).toBe(
      '<span class="block max-w-[128px] truncate" title="System">System</span>',
    );
    expect(rowsHtml[1]![1]).toBe(
      '<span class="block max-w-[128px] truncate" title="运营 2"><a title="operator-2" class="text-primary hover:underline" href="/operator/audit-log?actor=operator-2" data-discover="true">运营 2</a></span>',
    );
    expect(rowsHtml[1]![0]).toContain("whitespace-nowrap");
    // 范围列（#3669）由 truncate 截断层保证单行（CSS 里含 nowrap）。
    expect(rowsHtml[1]![5]).toContain("truncate");
    // 长 id：数据主体链接与对象显缩短 id、单行截断（#3306 起去掉
    // break-all，#3669 起包进截断层），完整 id 只在 title 属性里，可见
    // 文本不出现。
    expect(rowsHtml[1]![3]).toBe(
      `<span class="block max-w-[128px] truncate" title="00000000…"><a title="${LONG}" class="text-primary hover:underline" href="/operator/audit-log?subject=${LONG}" data-discover="true">00000000…</a></span>`,
    );
    expect(rowsHtml[1]![4]).toBe(
      `<span class="block max-w-[128px] truncate"><span class="tabular-nums" title="${LONG}">job 00000000…</span></span>`,
    );
    // 页面可见文本里没有完整 UUID（td 内层去掉标签再断言，title 与
    // href 里的完整 id 不算可见文本）。
    const visibleText = rowsHtml
      .flat()
      .map((cell) => unescapeEntities(cell.replace(/<[^>]*>/g, "")))
      .join("\n");
    expect(visibleText).not.toContain(LONG);
    expect(visibleText).toContain("00000000…");
  });

  it("数据主体筛选取不到名字（显示名 === id）时，标签显缩短 id，页面上没有完整 UUID", () => {
    const LONG = "00000000-0000-4000-8000-000000003246";
    const html = renderPage({
      lang: "zh-CN",
      rows: [],
      page: 1,
      total: 0,
      pageSize: 50,
      ...BASE,
      active: { subject: LONG },
      activeSubjectName: LONG,
    });

    // 标签存在且唯一，再断言内容：缩短 id、不拼「id (id)」。完整 id
    // 仍出现在表单隐藏字段里（保留筛选），可见文本不再出现。
    expect(html.match(/>数据主体：00000000…</g)).toHaveLength(1);
    expect(html).not.toContain(`数据主体：${LONG}`);
    expect(html).not.toContain(`${LONG} (${LONG})`);
  });
});

describe("/operator/audit-log 列表页：动作列单行、title 全文（#3383）", () => {
  it("表头单行（nowrap 的 span），单元格由 truncate 选项截断，完整文案只在 title", () => {
    const html = renderPage({
      lang: "en",
      rows: [{ ...SYSTEM_ROW, actionLabel: "Identity verification rejected" }],
      page: 1,
      total: 1,
      pageSize: 50,
      ...BASE,
    });

    const thInners = [...html.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map(
      (match) => match[1],
    );
    // 表头照范围列的写法：nowrap 的 span，文案没变。
    expect(thInners[2]).toBe('<span class="whitespace-nowrap">Action</span>');
    const tdInners = [...html.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map(
      (match) => match[1],
    );
    // 单元格按元素全等断言：过长时截断（truncate，#3669 起由 DataTable
    // 统一加，多余的手写 nowrap 已并入 truncate；上限 128px 见路由模块
    // 的 TRUNCATE_CLASS 注释），完整文案只在 title 属性上，可见文本不变。
    expect(tdInners[2]).toBe(
      '<span class="block max-w-[128px] truncate" title="Identity verification rejected">Identity verification rejected</span>',
    );
  });
});
