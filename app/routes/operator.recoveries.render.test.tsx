// Recovery 处理页渲染测试（#1689）：列表按 loader 下发的行渲染，Worker
// 名（数据行首格）有 displayName 的姓名、非种子无显示名的 id 本身都要
// 原样出现，不出现「Unknown user」。写法照
// app/routes/operator.payouts.render.test.tsx（createRoutesStub +
// hydrationData）；组件渲染不碰库，无需 mock。
// 仓库没有 testing-library：按元素取表格单元格逐个比对，不在整段 HTML
// 里搜字（#1101）。取名顺序的选择逻辑在 loader 测试
//（operator.recoveries.test.ts）与 helper 测试覆盖。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorRecoveriesPage, { type loader } from "./operator.recoveries";
import type { Lang } from "../i18n";

// 夹具直接用 loader 的返回类型（金额仍为 cents）：loader 改了下发的形状，
// 这里不过类型检查。
type LoaderData = Awaited<ReturnType<typeof loader>>;

const ROWS: LoaderData["rows"] = [
  {
    workerId: "worker-1",
    workerName: "Worker 1",
    outstanding: 5_000,
    latest: null,
  },
  {
    workerId: "worker-3",
    workerName: "王大锤",
    outstanding: 3_000,
    latest: null,
  },
  {
    workerId: "w-x",
    workerName: "w-x",
    outstanding: 1_000,
    latest: null,
  },
];

function renderRecoveries(data: LoaderData): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.recoveries",
      path: "/operator/recoveries",
      Component: OperatorRecoveriesPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/recoveries"]}
      hydrationData={{
        loaderData: { "routes/operator.recoveries": data },
      }}
    />,
  );
}

function stripTags(markup: string): string {
  return markup.replace(/<[^>]+>/g, "");
}

/** 列表表格的数据行：每格去掉标签后的文字，按页面行序。表头行没有 td、
 *  自然被滤掉。 */
function tableRows(html: string): string[][] {
  return [...html.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)]
    .map((row) =>
      [...row[1]!.matchAll(/<td\b[^>]*>(.*?)<\/td>/gs)].map((cell) =>
        stripTags(cell[1]!),
      ),
    )
    .filter((cells) => cells.length > 0);
}

describe("Recovery 处理页：名字口径（#1689）", () => {
  it("有 displayName 的 Worker：行的 Worker 首格显示 displayName", () => {
    const html = renderRecoveries({ lang: "en" as Lang, rows: ROWS });

    // 先断言三行都在，再逐行比对首格（Worker 名列）。
    const rows = tableRows(html);
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row[0])).toEqual([
      "Worker 1",
      "王大锤",
      "w-x",
    ]);
  });

  it("非种子账号没有 displayName：Worker 首格显示 id 本身，页面不出现「Unknown user」", () => {
    const html = renderRecoveries({
      lang: "en" as Lang,
      rows: ROWS.map((row) => ({ ...row, workerName: row.workerId })),
    });

    const rows = tableRows(html);
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row[0])).toEqual([
      "worker-1",
      "worker-3",
      "w-x",
    ]);
    expect(html).not.toContain("Unknown user");
  });
});
