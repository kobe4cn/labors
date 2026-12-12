// Operator 审核 Credential 页渲染测试（#817，#226 同类问题）：actionData
// 为非对象（"" / null）时渲染不抛错、内容与没有 actionData 时一致。写法照
// app/routes/operator.tiers.render.test.tsx（createRoutesStub + hydrationData
// + renderToStaticMarkup）；组件渲染不碰库，无需 mock。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorCredentialsPage from "./operator.credentials";
import type { Lang } from "../i18n";

// 与 loader 下发的行结构一致（展示串已拼好：Worker 名、类型名、时间）。
const ROWS = [
  {
    id: "credential-1",
    workerName: "Worker 000002",
    typeName: "Licensed Electrician",
    licenceNumber: "EL-1234",
    submittedAt: "2026-12-01 10:00",
    photoUrl: "/photos/credential-1",
  },
];

function renderPage(actionData?: unknown): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.credentials",
      path: "/operator/credentials",
      Component: OperatorCredentialsPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/credentials"]}
      hydrationData={{
        loaderData: {
          "routes/operator.credentials": {
            lang: "en" as Lang,
            rows: ROWS,
          },
        },
        actionData:
          actionData === undefined
            ? undefined
            : { "routes/operator.credentials": actionData },
      }}
    />,
  );
}

describe("/operator/credentials 渲染：actionData 防御（#226）", () => {
  // action 曾 return 裸 403 Response，空 body 被解析成 "" 交给组件（#817
  // 已改成 throw，这里是组件层的回归防线）。reviewErrorOf 只认对象：
  // 去掉它的对象判断，"id" in "" 会抛 TypeError，这里变红。
  it.each([
    { label: "空字符串", actionData: "" },
    { label: "null", actionData: null },
  ])(
    "actionData 为非对象（$label）：渲染不抛错，页面内容和没有 actionData 时一致",
    ({ actionData }) => {
      const html = renderPage(actionData);

      expect(html).toBe(renderPage());
      expect(html).toContain("Licensed Electrician");
      expect(html).toContain("EL-1234");
      expect(html).not.toContain("Enter a future date in YYYY-MM-DD format.");
      expect(html).not.toContain("This application was already reviewed.");
      expect(html).not.toContain("This application no longer exists.");
    },
  );

  // 对照：对象形状的 actionData 正常落到对应行——证明上面的「一致」不是
  // 因为错误文案本来就渲染不出来。
  it("400（expiry.invalid）时对应行显示到期日错误文案", () => {
    const html = renderPage({ id: "credential-1", error: "expiry.invalid" });

    expect(html).toContain("Enter a future date in YYYY-MM-DD format.");
  });

  it("404（notFound）时页面顶部显示记录不存在文案", () => {
    const html = renderPage({ id: "credential-1", error: "notFound" });

    expect(html).toContain("This application no longer exists.");
  });
});
