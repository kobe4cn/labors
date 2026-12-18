// /operator/workers/:id 详情页的渲染测试（#1940）：页头有返回列表的链接
//（en "Back to workers"、zh-CN「返回列表」，复用 operator.workers.detail.back），
// 链接指向 /operator/workers。行数据已在服务端按语言拼好（loader 契约见
// operator.workers.$id.test.ts），这里手拼 loaderData 直接渲染页面组件，
// 写法照 operator.warranty-claims.$claimId.test.ts 的 createRoutesStub。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import type { Lang } from "../i18n";
import { linkHrefsByName } from "../test/markup";
import OperatorWorkerBanHistoryPage from "./operator.workers.$id";

/** 与 loader 下发一致：行串已拼好，页面上不再取名字或格式化时间。 */
type LoaderData = {
  lang: Lang;
  workerName: string;
  rows: Array<{
    actionLabel: string;
    operatorName: string;
    at: string;
    reason: string;
    expiresLabel: string;
  }>;
};

/** 两条历史：下 Ban（有到期日）与解除（无到期日）。 */
const ROWS: LoaderData["rows"] = [
  {
    actionLabel: "Ban",
    operatorName: "Ban Operator 1940",
    at: "18 Dec 2026, 9:00 pm",
    reason: "测试 Ban",
    expiresLabel: "2026-12-19",
  },
  {
    actionLabel: "Unban",
    operatorName: "Ban Operator 1940",
    at: "18 Dec 2026, 9:30 pm",
    reason: "解除测试",
    expiresLabel: "No expiry",
  },
];

function renderPage(data: LoaderData): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.workers.$id",
      path: "/operator/workers/:id",
      Component: OperatorWorkerBanHistoryPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/workers/w-1"]}
      hydrationData={{
        loaderData: { "routes/operator.workers.$id": data },
      }}
    />,
  );
}

describe("/operator/workers/:id 详情页：返回列表链接（#1940）", () => {
  it("en：页头有唯一「Back to workers」链接，指向 /operator/workers", () => {
    const html = renderPage({ lang: "en", workerName: "Ban Target 1940", rows: ROWS });

    // 断言整个列表：恰好一个、地址是列表页。
    expect(linkHrefsByName(html, "Back to workers")).toEqual(["/operator/workers"]);
  });

  it("zh-CN：同一链接文案是「返回列表」，仍指向 /operator/workers", () => {
    const html = renderPage({
      lang: "zh-CN",
      workerName: "Ban Target 1940",
      rows: ROWS,
    });

    expect(linkHrefsByName(html, "返回列表")).toEqual(["/operator/workers"]);
  });
});
