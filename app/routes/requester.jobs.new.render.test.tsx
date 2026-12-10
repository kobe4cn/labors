// 发布工单页渲染测试（issue 168 打回 3）：支付网关不可用（生产配置）时不渲染
// 「测试支付」提示和「确认并付款」按钮，改显示「在线支付尚未开放」说明；
// dev 配置照常显示两者。写法照 app/routes/requester.jobs.render.test.tsx
// （createRoutesStub + hydrationData，renderToStaticMarkup）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import RequesterNewJobPage from "./requester.jobs.new";
import type { Lang } from "../i18n";

// 与 requester.jobs.new.tsx loader 下发的结构一致。
const LOADER_DATA = {
  lang: "en" as Lang,
  paymentsAvailable: true,
  defaults: { date: "2027-01-15", start: "09:00", end: "11:00" },
};

function renderNewJob(
  paymentsAvailable: boolean,
  lang: Lang = "en",
  actionData?: unknown,
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/requester.jobs.new",
      path: "/requester/jobs/new",
      Component: RequesterNewJobPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/requester/jobs/new"]}
      hydrationData={{
        loaderData: {
          "routes/requester.jobs.new": { ...LOADER_DATA, lang, paymentsAvailable },
        },
        actionData:
          actionData === undefined
            ? undefined
            : { "routes/requester.jobs.new": actionData },
      }}
    />,
  );
}

describe("/requester/jobs/new 渲染：支付入口（打回 3）", () => {
  it("支付可用（dev）：显示「测试支付」提示与「确认并付款」按钮", () => {
    const html = renderNewJob(true);

    expect(html).toContain("Test payment");
    expect(html).toContain("Confirm and pay");
  });

  it("支付不可用（生产配置）：不渲染测试支付提示与付款按钮，显示说明", () => {
    const html = renderNewJob(false);

    expect(html).not.toContain("Test payment");
    expect(html).not.toContain("Confirm and pay");
    expect(html).toContain("Online payments are not available yet");
  });

  it("支付不可用（生产配置）：中文显示「在线支付尚未开放」", () => {
    const html = renderNewJob(false, "zh-CN");

    expect(html).not.toContain("测试支付");
    expect(html).not.toContain("确认并付款");
    expect(html).toContain("在线支付尚未开放");
  });
});

// #226
describe("/requester/jobs/new 渲染：actionData 防御", () => {
  // action 返回过裸 Response 一类的非对象值时页面不该崩（现在 action 的 403
  // 已改为 throw，这里是组件层的回归防线：去掉 typeof 判断就会变红）。
  it.each([
    { label: "字符串", actionData: "boom" },
    { label: "null", actionData: null },
  ])("actionData 为非对象（$label）：渲染不抛错、仍出现表单", ({ actionData }) => {
    const html = renderNewJob(true, "en", actionData);

    expect(html).toContain('name="title"');
    expect(html).toContain("Confirm and pay");
  });
});
