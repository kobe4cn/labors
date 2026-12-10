// 发布工单页渲染测试（issue 168 打回 3）：支付网关不可用（生产配置）时不渲染
// 「测试支付」提示和「确认并付款」按钮，改显示「在线支付尚未开放」说明；
// dev 配置照常显示两者。写法照 app/routes/requester.jobs.render.test.tsx
// （createRoutesStub + hydrationData，renderToStaticMarkup）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import RequesterNewJobPage from "./requester.jobs.new";
import type { Lang } from "../i18n";

// 与 requester.jobs.new.tsx loader 下发的结构一致（#305 起含 categories：
// id / 界面语言名称 / Service Fee 费率；这里只放断言用到的两项）。
const LOADER_DATA = {
  lang: "en" as Lang,
  paymentsAvailable: true,
  defaults: { date: "2027-01-15", start: "09:00", end: "11:00" },
  categories: [
    {
      id: "delivery",
      name: "Delivery / pickup",
      serviceFeeRate: { bps: 500, fixed: 30 },
    },
    {
      id: "plumbing",
      name: "Plumbing",
      serviceFeeRate: { bps: 500, fixed: 30 },
    },
  ],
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

describe("/requester/jobs/new 渲染：actionData 防御（#226）", () => {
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

// #228：价格越界的客户端提示。useState 初值取自 values.price，静态渲染
// 就能看到提交前的提示（输入改动后的优先级变化由浏览器验收覆盖）。
describe("/requester/jobs/new 渲染：客户端价格边界提示", () => {
  it.each([
    {
      label: "超上限 1000000.01",
      price: "1000000.01",
      message: "Enter a job price of NZ$1,000,000 or less.",
      // 汇总卡按无效输入处理：不显示超限金额（错误文案里是不带分的
      // NZ$1,000,000，用带分的金额断言，避免误判）。
      notShown: "NZ$1,000,000.01",
    },
    {
      label: "价格 0",
      price: "0",
      message: "The job price must be more than NZ$0.",
      notShown: null,
    },
  ])("$label：提交前价格字段旁出现提示", ({ price, message, notShown }) => {
    const html = renderNewJob(true, "en", { errors: {}, values: { price } });

    expect(html).toContain(message);
    // 汇总卡按无效输入处理（与解析失败时一致）：金额回落 NZ$0.00。
    expect(html).toContain("NZ$0.00");
    if (notShown !== null) {
      expect(html).not.toContain(notShown);
    }
  });

  it.each([
    { label: "恰好等于上限 1000000", price: "1000000" },
    { label: "空串（还没输入）", price: "" },
  ])("$label：没有价格错误", ({ price }) => {
    const html = renderNewJob(true, "en", { errors: {}, values: { price } });

    expect(html).not.toContain(
      "Enter a job price of NZ$1,000,000 or less.",
    );
    expect(html).not.toContain("must be more than NZ$0");
  });

  it("恰好等于上限 1000000：汇总卡照常显示 NZ$1,000,000.00", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: { price: "1000000" },
    });

    expect(html).toContain("NZ$1,000,000.00");
  });
});

// #305：Category 选择器（loader 下发的启用项 + 空 placeholder）与按所选
// 费率算的合计卡。静态渲染经 actionData 的 values 预选（useState 初值取
// values.categoryId），选项改动后的联动由浏览器验收覆盖。
describe("/requester/jobs/new 渲染：Category 选择器与合计卡（#305）", () => {
  it("下拉首项是空值 placeholder，选项按 loader 下发顺序渲染", () => {
    const html = renderNewJob(true);
    // 只看 select 这一段，避免别处的文案干扰。
    const select = html.slice(
      html.indexOf("<select"),
      html.indexOf("</select>"),
    );

    // 首项是空值 placeholder（静态渲染时它选中，React 会带 selected 属性，
    // 用正则吸收）。
    expect(select).toMatch(
      /^<select[^>]*name="categoryId"[^>]*><option value=""[^>]*>Select a category<\/option>/,
    );
    expect(select).toContain(
      '<option value="delivery">Delivery / pickup</option>',
    );
    expect(select).toContain('<option value="plumbing">Plumbing</option>');
  });

  it("经 400 回填预选 plumbing + 价格 150：合计卡 Service Fee NZ$7.80、合计 NZ$157.80", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: { categoryId: "plumbing", price: "150" },
    });

    // 预置费率 5% + $0.30：15000 → 750 + 30 = 780（#8 的决定）。
    expect(html).toContain("NZ$7.80");
    expect(html).toContain("NZ$157.80");
  });

  it("没选 Category 时价格 150：Service Fee 与合计都回落 NZ$0.00 / 按原价", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: { price: "150" },
    });

    expect(html).toContain("NZ$0.00");
  });

  it("errors.categoryId = required：Category 字段下显示 category.error.required 文案", () => {
    const html = renderNewJob(true, "en", {
      errors: { categoryId: "required" },
      values: { categoryId: "" },
    });

    expect(html).toContain("Choose a category.");
  });

  it("errors.categoryId = categoryRequired（Core 必填兜底，#316）：显示同样的 category.error.required 文案", () => {
    const html = renderNewJob(true, "en", {
      errors: { categoryId: "categoryRequired" },
      values: { categoryId: "" },
    });

    expect(html).toContain("Choose a category.");
  });

  it("errors.categoryId = categoryUnavailable：显示 requester.postJob.error.categoryUnavailable 文案", () => {
    const html = renderNewJob(true, "en", {
      errors: { categoryId: "categoryUnavailable" },
      values: { categoryId: "plumbing" },
    });

    expect(html).toContain("Please choose an available category.");
  });
});
