// /operator/audit-log 列表页的渲染测试（#3177，Audit Log 10b/11）：中英文
// 七个表头按 <th> 元素断言（漏渲染一列、文案写死都不会漏过）；系统写入
// 的行操作人显示 System / 系统、数据主体为空显示 —、范围为空显示
// Platform / 平台、有 Organization 显示名称，都按单元格内容断言。
// 写法照 operator.workers.render.test.tsx（createRoutesStub +
// hydrationData，loaderData 直接送进去）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import type { Lang } from "../i18n";
import { unescapeEntities } from "../test/markup";
import OperatorAuditLogPage from "./operator.audit-log";

/** 与 loader 下发一致：行里只有 id 和展示串（见 operator.audit-log.tsx）。 */
type Row = {
  id: string;
  occurredAtLabel: string;
  actorLabel: string;
  actionLabel: string;
  subjectLabel: string;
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
};

/** 表头单元格的文字：表头是纯文本节点，取 <th> 内层再反转义。 */
function thTexts(html: string): string[] {
  return [...html.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map((match) =>
    unescapeEntities(match[1]),
  );
}

/** 数据单元格的文字：<td> 内层去掉标签（时间 / 对象列里有 span）再反转义。 */
function cellTexts(html: string): string[] {
  return [...html.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((match) =>
    unescapeEntities(match[1].replace(/<[^>]*>/g, "")),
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
  actorLabel: "System",
  actionLabel: "Worker banned",
  subjectLabel: "—",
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
    });

    const cells = cellTexts(html);
    expect(cells).toHaveLength(7);
    expect(cells[1]).toBe("系统");
    expect(cells[5]).toBe("平台");
  });

  it("数据主体有值显示「名字 (id)」，Organization 范围显示名称", () => {
    const html = renderPage({
      lang: "en",
      rows: [
        {
          id: "audit-2",
          occurredAtLabel: "27 Dec 2026, 18:01",
          actorLabel: "Hank",
          actionLabel: "Organization member added",
          subjectLabel: "Auckland Builders (org-1)",
          objectLabel: "membership m-1",
          scopeLabel: "Auckland Builders",
          reasonLabel: "Onboarded by ops",
        },
      ],
      page: 1,
      total: 1,
      pageSize: 50,
    });

    const cells = cellTexts(html);
    expect(cells).toHaveLength(7);
    expect(cells).toEqual([
      "27 Dec 2026, 18:01",
      "Hank",
      "Organization member added",
      "Auckland Builders (org-1)",
      "membership m-1",
      "Auckland Builders",
      "Onboarded by ops",
    ]);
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
    });

    const cells = cellTexts(html);
    expect(cells).toEqual(["No audit records"]);
  });
});
