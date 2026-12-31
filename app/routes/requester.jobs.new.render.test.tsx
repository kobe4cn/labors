// 发布工单页渲染测试（issue 168 打回 3）：支付网关不可用（生产配置）时不渲染
// 「测试支付」提示和「确认并付款」按钮，改显示「在线支付尚未开放」说明；
// dev 配置照常显示两者。写法照 app/routes/requester.jobs.render.test.tsx
// （createRoutesStub + hydrationData，renderToStaticMarkup）。
import { readFileSync } from "node:fs";

import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import RequesterNewJobPage from "./requester.jobs.new";
import { t, type Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import {
  alertTexts,
  buttonTagsByName,
  descriptionByLabel,
  formTags,
  unescapeEntities,
} from "../test/markup";

// 与 requester.jobs.new.tsx loader 下发的结构一致（#305 起含 categories：
// id / 界面语言名称 / Service Fee 费率；#2993 起含支付手续费费率——始终
// 跟随全局；#395 起含 Price Guide——delivery
// 配了 50–100，plumbing 故意不配，覆盖「没配就不显示」；#500 起含
// credentialTypes：id / 界面语言名称，预置五个里的四个——gasfitter 故意
// 不放，覆盖「停用不下发」；#736 起含 openPhaseConfig 与 now——预计公开
// 时间按两者算，渲染时不再取当刻。now 取 2027-01-13T21:00Z（NZDT 之外
// 的 1 月是 NZST +12，即 NZ 2027-01-14 09:00），默认 Time Window
// 2027-01-15 09:00 NZ = 2027-01-14T21:00Z，间隔 24 小时不压缩：30 + 10
// 分钟全额，公开时刻 = now + 40 分钟 = 2027-01-13T21:40Z（NZ 09:40）。
const LOADER_DATA = {
  lang: "en" as Lang,
  paymentsAvailable: true,
  // #1181：只在测试模式（dev，或生产 + 放行开关 + 测试密钥）显示「测试
  // 支付」提示；生产 live 密钥为 false。
  testPaymentMode: true,
  // #637：重新发布预填（?from=本人的单时 loader 下发），没有就 undefined。
  prefill: undefined,
  defaults: { date: "2027-01-15", start: "09:00", end: "11:00" },
  // 提交令牌（#1433）：loader 每次加载生成。夹具值与确认步骤 review 夹具
  // 里「提交上来的」令牌故意不同，两条路径各带各的才断言得出来。
  submissionToken: "5f0a80f6-4d9c-4f27-9a86-8b7e3d21c904",
  openPhaseConfig: { favoriteMinutes: 30, priorityMinutes: 10 },
  now: "2027-01-13T21:00:00.000Z",
  categories: [
    {
      id: "delivery",
      name: "Delivery / pickup",
      serviceFeeRate: { bps: 500, fixed: 30 },
      paymentFeeRate: { bps: 270, fixed: 30 },
      priceGuide: { min: 5000, max: 10000 },
    },
    {
      id: "plumbing",
      name: "Plumbing",
      serviceFeeRate: { bps: 500, fixed: 30 },
      paymentFeeRate: { bps: 270, fixed: 30 },
    },
  ],
  credentialTypes: [
    { id: "electrician", name: "Licensed Electrician" },
    { id: "plumber", name: "Licensed Plumber" },
    { id: "police-vetting", name: "Police Vetting" },
    { id: "public-liability", name: "Public Liability Insurance" },
  ],
  // 发布名义选择器（#1434）：默认空（不属于任何可发布的 Organization，
  // 不渲染选择）；非空用例经 loaderOverrides 覆盖。
  organizations: [],
};

function renderNewJob(
  paymentsAvailable: boolean,
  lang: Lang = "en",
  actionData?: unknown,
  // 覆盖 LOADER_DATA 的个别键（#736：Time Window 很近的用例改 defaults）。
  loaderOverrides?: Record<string, unknown>,
  // #1181：默认 true（dev / 生产放行的测试密钥——显示「测试支付」提示），
  // 生产 live 密钥的用例传 false。
  testPaymentMode = true,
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
          "routes/requester.jobs.new": {
            ...LOADER_DATA,
            lang,
            paymentsAvailable,
            testPaymentMode,
            ...loaderOverrides,
          },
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

  // #1181：收款可用但不是测试模式（生产 live 密钥）——提示不显示，
  // 付款按钮照常（live 模式是真实扣款，不再叫「测试支付」）。
  it("生产 + live 密钥（testPaymentMode: false）：表单页不显示「测试支付」提示，付款按钮照常", () => {
    const html = renderNewJob(true, "en", undefined, {
      testPaymentMode: false,
    });

    expect(html).not.toContain("Test payment");
    // 收款可用：不是「尚未开放」分支，付款入口还在。
    expect(html).not.toContain("Online payments are not available yet");
    expect(html).toContain("Confirm and pay");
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
// #982：invalidPrice / priceNotPositive 改成失焦后才显示（初值算未失焦），
// 静态渲染只能看到 priceTooHigh 与 400 回填的服务端错误。
describe("/requester/jobs/new 渲染：客户端价格边界提示", () => {
  it.each([
    {
      label: "超上限 1000000.01",
      price: "1000000.01",
      // 超限提示即时显示（不是合法输入的中间态）。
      errors: {},
      message: "Enter a job price of NZ$1,000,000 or less.",
      // 汇总卡按无效输入处理：不显示超限金额（错误文案里是不带分的
      // NZ$1,000,000，用带分的金额断言，避免误判）。
      notShown: "NZ$1,000,000.01",
    },
    {
      label: "价格 0（400 回填）",
      price: "0",
      // priceNotPositive 失焦后才提示，静态渲染（未失焦）走服务端错误。
      errors: { price: "priceNotPositive" },
      message: "The job price must be more than NZ$0.",
      notShown: null,
    },
  ])("$label：提交前价格字段旁出现提示", ({ price, errors, message, notShown }) => {
    const html = renderNewJob(true, "en", { errors, values: { price } });

    expect(html).toContain(message);
    // 汇总卡按无效输入处理（与解析失败时一致）：金额回落 NZ$0.00。
    expect(html).toContain("NZ$0.00");
    if (notShown !== null) {
      expect(html).not.toContain(notShown);
    }
  });

  // #982：输入中的中间态（未失焦）不闪 invalidPrice / priceNotPositive。
  it.each([
    { label: "150.（小数点后还没输数字）", price: "150." },
    { label: "0（0.5 先经过 0）", price: "0" },
    { label: "0.5（输完小数）", price: "0.5" },
  ])("$label：未失焦不出现价格错误提示", ({ price }) => {
    const html = renderNewJob(true, "en", { errors: {}, values: { price } });

    expect(html).not.toContain("Enter a valid amount");
    expect(html).not.toContain("must be more than NZ$0");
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

// #983：startInPast 文案改成「开始日期和时间」（错误虽然挂在开始时间
// 字段下，但日期同样可能是错因，文案要引导用户去看整个 Time Window）。
// zh-TW 字典已在 #679 删除，只测 en 和 zh-CN。写法照地址四字段的 400
// 回填用例（错误码 → 文案经组件的 errorText）。
describe("/requester/jobs/new 渲染：startInPast 文案（#983）", () => {
  it("en：显示 The start date and time must not be in the past.", () => {
    const html = renderNewJob(true, "en", {
      errors: { start: "startInPast" },
      values: { date: "2027-01-10", start: "09:00" },
    });

    expect(html).toContain(
      "The start date and time must not be in the past.",
    );
    expect(html).not.toContain("The start time must not be in the past.");
  });

  it("zh-CN：显示「开始日期和时间不能早于现在。」", () => {
    const html = renderNewJob(true, "zh-CN", {
      errors: { start: "startInPast" },
      values: { date: "2027-01-10", start: "09:00" },
    });

    expect(html).toContain("开始日期和时间不能早于现在。");
    expect(html).not.toContain("开始时间不能早于现在。");
  });
});

// #3405：未选 Category 时 Service Fee 与合计行显示的待计算文案（PAY-013）。
const SERVICE_FEE_PENDING_EN = "Calculated after choosing a Category";
const SERVICE_FEE_PENDING_ZH = "选择 Category 后计算";

/** 费用卡（PriceBreakdown 所在的 Card）：按 Job 价格行筛（写法照
 *  requester.jobs.$jobId.render.test.tsx 的 priceCard），恰好一张时返回它
 *  （#1101：否定断言之前先确认目标存在且唯一）。Card 的分段到下一个
 *  Card 为止，后面跟着的行（如预计公开时间）不属于费用卡，截到合计行
 *  （border-t-2）为止。 */
function feeCard(html: string, jobPriceLabel: string): string {
  const cards = html
    .split(/<div class="bg-card /)
    .slice(1)
    .filter((card) =>
      card.includes(
        `<span class="text-muted-foreground">${jobPriceLabel}</span><span class="tabular-nums">`,
      ),
    );
  expect(cards).toHaveLength(1);
  const card = cards[0]!;
  const totalRowStart = card.indexOf("border-t-2");
  const rowEnd = card.indexOf("</div>", totalRowStart);
  return card.slice(0, rowEnd + "</div>".length);
}

/** 费用卡里 PriceBreakdown 的行（写法照 requester.jobs.$jobId.render.test.tsx
 *  的 priceRows，放宽到标签 span 后跟任意 span）：每行是标签 <span> 紧跟值
 *  <span>，成对返回。金额行的值走 tabular-nums，待计算文案（#3405）的值
 *  是 text-muted-foreground 纯文字。 */
function feeRows(card: string): string[][] {
  return [
    ...card.matchAll(
      /<span(?: class="[^"]*")?>([^<]*)<\/span><span(?: class="[^"]*")?>([^<]*)<\/span>/g,
    ),
  ].map((match) => [match[1]!, match[2]!]);
}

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

  it("经 400 回填预选 plumbing + 价格 150：合计卡 Service Fee NZ$7.80、支付手续费 NZ$4.56、合计 NZ$162.36（#2993）", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: { categoryId: "plumbing", price: "150" },
    });

    // 预置费率 5% + $0.30：15000 → 750 + 30 = 780（#8 的决定）。支付
    // 手续费按基数（价格 + Service Fee = 15780 分）走全局 270/30（#2993）：
    // round(15780 × 270‰) = 426 + 30 = 456。
    expect(html).toContain("NZ$7.80");
    expect(html).toContain("Payment Fee");
    expect(html).toContain("NZ$4.56");
    expect(html).toContain("NZ$162.36");
    // 选了 Category：待计算文案不出现（#3405 的对照分支）。
    expect(html).not.toContain(SERVICE_FEE_PENDING_EN);
  });

  it("没选 Category 时价格 150：Service Fee 与合计行都显示待计算文案，没有 NZ$0.00、合计不是 NZ$150.00、没有支付手续费行（#3405）", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: { price: "150" },
    });

    const card = feeCard(html, "Job price");
    // 恰好三行：Job 价格照旧是金额；Service Fee 与合计显示待计算文案——
    // 不显示 NZ$0.00（免得被误解为不收服务费，PAY-013），合计也不是只含
    // Job 价格的 NZ$150.00；支付手续费没有费率可算，整行不渲染。
    expect(feeRows(card)).toEqual([
      ["Job price", "NZ$150.00"],
      ["Service Fee", SERVICE_FEE_PENDING_EN],
      ["Total due", SERVICE_FEE_PENDING_EN],
    ]);
    expect(card).not.toContain("NZ$0.00");
  });

  it("zh-CN 没选 Category 时价格 150：待计算文案是「选择 Category 后计算」（#3405）", () => {
    const html = renderNewJob(true, "zh-CN", {
      errors: {},
      values: { price: "150" },
    });

    expect(feeRows(feeCard(html, "工单价格"))).toEqual([
      ["工单价格", "NZ$150.00"],
      ["平台服务费", SERVICE_FEE_PENDING_ZH],
      ["合计应付", SERVICE_FEE_PENDING_ZH],
    ]);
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

// #395 验收标准 1：价格输入框下方实时显示所选 Category 的 Price Guide
// 区间，低于下限时同处显示偏低提示（含百分比）。静态渲染经 actionData 的
// values 预选（useState 初值取 values），输入改动后的实时联动由浏览器
// 验收与 e2e 覆盖。
describe("/requester/jobs/new 渲染：Price Guide 区间与偏低提示（#395）", () => {
  it("选了配区间的 Category（delivery）+ 价格 30：显示区间和偏低 40% 提示", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: { categoryId: "delivery", price: "30" },
    });

    expect(html).toContain("Suggested price range: NZ$50.00–NZ$100.00");
    expect(html).toContain("This price is 40% below the suggested minimum");
  });

  it("价格等于下限 50：只显示区间，没有偏低提示", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: { categoryId: "delivery", price: "50" },
    });

    expect(html).toContain("Suggested price range: NZ$50.00–NZ$100.00");
    expect(html).not.toContain("below the suggested minimum");
  });

  it("价格高于上限（150 对 50–100）：显示区间，不提示偏高也不提示偏低", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: { categoryId: "delivery", price: "150" },
    });

    expect(html).toContain("Suggested price range: NZ$50.00–NZ$100.00");
    expect(html).not.toContain("below the suggested minimum");
  });

  it("Category 没配 Price Guide（plumbing）：不显示区间也不提示", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: { categoryId: "plumbing", price: "30" },
    });

    expect(html).not.toContain("Suggested price range:");
    expect(html).not.toContain("below the suggested minimum");
  });

  it("没选 Category：不显示区间也不提示", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: { price: "30" },
    });

    expect(html).not.toContain("Suggested price range:");
    expect(html).not.toContain("below the suggested minimum");
  });

  it("zh-CN：区间「建议价格区间：」、偏低提示含「40%」", () => {
    const html = renderNewJob(true, "zh-CN", {
      errors: {},
      values: { categoryId: "delivery", price: "30" },
    });

    expect(html).toContain("建议价格区间：NZ$50.00–NZ$100.00");
    expect(html).toContain("比建议区间下限低 40%");
  });
});

// #395 验收标准 2：actionData.review 存在时渲染确认视图——汇总 Job 价格、
// Service Fee 与合计，价格偏低时显示偏低提示和二选一按钮；表单值放进
// hidden 字段（「返回修改价格」带回原值、「仍按此价发布」重新提交）。
// 确认步骤（#395）与 #396 的告知共用同一份 review 回填值。
const review = {
  title: "Garden tidy-up",
  description: "Mow the lawn.",
  price: "30",
  date: "2027-01-15",
  start: "09:00",
  end: "11:00",
  categoryId: "delivery",
  addressStreet: "1 Main St",
  addressSuburb: "Ōtāhuhu",
  addressCity: "Auckland",
  addressPostcode: "1062",
  // 送货字段（#598）：review 夹具本就 categoryId=delivery，带上合法值后
  // 既有「表单值原样放进 hidden 字段」用例自动覆盖送货 hidden。
  dropoffStreet: "128 Ponsonby Road",
  dropoffSuburb: "Ponsonby",
  dropoffCity: "Auckland",
  dropoffPostcode: "1011",
  pickupReference: "PM-1",
  cargoSize: "2 boxes",
  cargoWeightKg: "20",
  // 提交令牌（#1433）：确认视图的 hidden 带的是「提交上来的」那个（review
  // 的值来自 readPublishFormValues），不是 loader 重跑后新下发的——action
  // 之后 loader 必然 revalidate 换新令牌，确认视图用 loader 值就对不上
  // 第一次提交了。值与 LOADER_DATA.submissionToken 故意不同。
  submissionToken: "01234567-89ab-cdef-0123-456789abcdef",
  // 发布名义（#1434）进了 PUBLISH_FIELDS：个人发布的 review 值是空串。
  // 非空的名义走下面的 #1434 用例（空串不输出 hidden，不进上面的循环）。
  onBehalfOf: "",
};

describe("/requester/jobs/new 渲染：确认步骤（#395）", () => {

  it("汇总四项金额 + 偏低提示 + 二选一按钮；不再渲染表单", () => {
    const html = renderNewJob(true, "en", { review });

    // 汇总：Job 价格 30、Service Fee 5% + $0.30 = 1.80、支付手续费按基数
    // 3180 分走全局 270/30 = round(85.86) + 30 = 116（#2993）、合计 32.96。
    expect(html).toContain("NZ$30.00");
    expect(html).toContain("NZ$1.80");
    expect(html).toContain("Payment Fee");
    expect(html).toContain("NZ$1.16");
    expect(html).toContain("NZ$32.96");
    // 偏低提示（40%）与二选一按钮。
    expect(html).toContain("This price is 40% below the suggested minimum");
    expect(html).toContain("Post at this price");
    expect(html).toContain("Change price");
    // 确认视图替换表单：表单的提交按钮与字段 label 不再出现（表单值
    // 只以 hidden 字段保留，见下一个用例）。
    expect(html).not.toContain("Confirm and pay");
    expect(html).not.toContain(">Job title<");
  });

  it("review.categoryId 不在下拉里（篡改或已停用）：Service Fee 与合计行显示待计算文案（#3405）", () => {
    const html = renderNewJob(true, "en", {
      review: { ...review, categoryId: "cleaning" },
    });

    // 与表单页一致（#3405）：categoryId 不在下拉里就没有费率可算，
    // 不落回 NZ$0.00；Job 价格行照旧是金额。
    expect(feeRows(feeCard(html, "Job price"))).toEqual([
      ["Job price", "NZ$30.00"],
      ["Service Fee", SERVICE_FEE_PENDING_EN],
      ["Total due", SERVICE_FEE_PENDING_EN],
    ]);
  });

  it("表单值原样放进 hidden 字段", () => {
    const html = renderNewJob(true, "en", { review });

    for (const [name, value] of Object.entries(review)) {
      // onBehalfOf（#1434）空串时不输出 hidden（按个人发布），单独在
      // #1434 的 describe 里断言。
      if (name === "onBehalfOf") {
        continue;
      }
      expect(html).toContain(
        `<input type="hidden" name="${name}" value="${value}"`,
      );
    }
  });

  it("「仍按此价发布」带 intent=publish、「返回修改价格」带 intent=edit", () => {
    const html = renderNewJob(true, "en", { review });

    // 属性输出顺序由 React 决定（name 排在 class 之后），不写死顺序。
    const buttons = html.match(/<button[^>]*name="intent"[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(2);
    expect(buttons.some((tag) => tag.includes('type="submit"'))).toBe(true);
    expect(buttons.some((tag) => tag.includes('value="publish"'))).toBe(true);
    expect(buttons.some((tag) => tag.includes('value="edit"'))).toBe(true);
  });

  it("价格不低于下限：确认步骤没有偏低提示，按钮照常", () => {
    const html = renderNewJob(true, "en", {
      review: { ...review, price: "80" },
    });

    expect(html).not.toContain("below the suggested minimum");
    expect(html).toContain("Post at this price");
    expect(html).toContain("Change price");
  });

  it("zh-CN：标题「确认发布」、按钮「仍按此价发布」「返回修改价格」", () => {
    const html = renderNewJob(true, "zh-CN", { review });

    expect(html).toContain("确认发布");
    expect(html).toContain("仍按此价发布");
    expect(html).toContain("返回修改价格");
    expect(html).toContain("比建议区间下限低 40%");
  });

  it("支付不可用（生产配置）：确认步骤不出现付款按钮，显示说明（watch-out）", () => {
    const html = renderNewJob(false, "en", { review });

    expect(html).not.toContain("Post at this price");
    expect(html).not.toContain("Test payment");
    expect(html).toContain("Online payments are not available yet");
    // 「返回修改价格」不受支付开关影响。
    expect(html).toContain("Change price");
  });

  // #1181：生产 + live 密钥（收款可用、非测试模式）——确认步骤同样
  // 不显示「测试支付」提示，发布按钮照常。
  it("生产 + live 密钥（testPaymentMode: false）：确认步骤不显示「测试支付」提示，发布按钮照常", () => {
    const html = renderNewJob(true, "en", { review }, {
      testPaymentMode: false,
    });

    expect(html).not.toContain("Test payment");
    expect(html).not.toContain("Online payments are not available yet");
    expect(html).toContain("Post at this price");
    expect(html).toContain("Change price");
  });

  // #382 验收标准 3：suburb 查不到中心点时确认步骤显示「Worker 可能
  // 看不到」提示，发布按钮照常可点（只提示、不拦发布）。
  it("outOfArea: true：显示不在可匹配范围的提示，发布按钮照常出现", () => {
    const html = renderNewJob(true, "en", { review, outOfArea: true });

    expect(html).toContain("This address may be outside the matching area");
    expect(html).toContain("Workers may not be able to see this job");
    expect(html).toContain("Post at this price");
    expect(html).toContain("Change price");
  });

  it("outOfArea: false 或缺省：没有提示", () => {
    const html = renderNewJob(true, "en", { review });

    expect(html).not.toContain(
      "This address may be outside the matching area",
    );
    expect(html).not.toContain("Workers may not be able to see this job");
  });

  it("zh-CN：outOfArea 提示是「该地址不在可匹配范围内」", () => {
    const html = renderNewJob(true, "zh-CN", { review, outOfArea: true });

    expect(html).toContain("该地址不在可匹配范围内");
    expect(html).toContain("工人可能看不到这一单");
  });

  // 确认步骤 intent=publish 的发布按钮开标签（先断言存在且唯一，后面的
  // contains 才不会空过，#1101）。
  const publishButtonTag = (html: string): string => {
    const tags = html.match(/<button[^>]*value="publish"[^>]*>/g) ?? [];
    expect(tags).toHaveLength(1);
    return tags[0]!;
  };

  // 费率变动后发布按钮改口（#3722，FEE-032）：金额已按新费率重算，
  // 按钮不再说「仍按此价发布」。按按钮元素断言（buttonTagsByName，
  // 相当于 getByRole("button")），不在整页 HTML 里搜字。
  it("feeRatesChanged: true：发布按钮是「Post at the new total」（en）", () => {
    const html = renderNewJob(true, "en", { review, feeRatesChanged: true });

    expect(buttonTagsByName(html, "Post at the new total")).toHaveLength(1);
    expect(buttonTagsByName(html, "Post at this price")).toEqual([]);
    expect(buttonTagsByName(html, "Change price")).toHaveLength(1);
  });

  it("feeRatesChanged: true（zh-CN）：发布按钮是「按新金额发布」", () => {
    const html = renderNewJob(true, "zh-CN", { review, feeRatesChanged: true });

    expect(buttonTagsByName(html, "按新金额发布")).toHaveLength(1);
    expect(buttonTagsByName(html, "仍按此价发布")).toEqual([]);
  });

  it("没有 feeRatesChanged：发布按钮仍是原文案（en 与 zh-CN）", () => {
    const en = renderNewJob(true, "en", { review });
    expect(buttonTagsByName(en, "Post at this price")).toHaveLength(1);
    expect(buttonTagsByName(en, "Post at the new total")).toEqual([]);

    const zh = renderNewJob(true, "zh-CN", { review });
    expect(buttonTagsByName(zh, "仍按此价发布")).toHaveLength(1);
    expect(buttonTagsByName(zh, "按新金额发布")).toEqual([]);
  });

  // 超限提示（#3722，PAY-027）：Review 步骤返回 overLimit 标记时显示
  // orgError.overLimit 两段文案并禁用发布按钮（合计恰等于上限不标记，
  // 服务端兜底在 action 测试）；没有标记时无提示、按钮可用。
  it("overLimit: true：显示超限标题与正文，发布按钮 disabled（en）", () => {
    // testPaymentMode 关掉「测试支付」提示，alerts 只剩被测的两条。
    const html = renderNewJob(
      true,
      "en",
      { review, overLimit: true },
      undefined,
      false,
    );

    // review 夹具价格 30 低于建议区间，偏低提示照旧；超限提示在它之前，
    // 两条提示各是标题加正文，逐条断言（不只搜标题）。
    const alerts = alertTexts(html);
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toEqual({
      title: "This amount is over the Organization's per-job limit for you",
      body: "Post at a lower price, or ask an admin to raise your limit.",
    });
    expect(alerts[1]!.title).toBe("Price below the suggested range");
    expect(publishButtonTag(html)).toContain("disabled");
  });

  it("没有 overLimit 标记：没有超限提示，发布按钮可用", () => {
    const html = renderNewJob(true, "en", { review });

    // 正向对照：偏低提示在（渲染到了 alerts 机制），超限标题不出现。
    const titles = alertTexts(html).map((alert) => alert.title);
    expect(titles).toContain("Price below the suggested range");
    expect(titles).not.toContain(
      "This amount is over the Organization's per-job limit for you",
    );
    expect(publishButtonTag(html)).not.toContain("disabled");
  });
});

// #396（#736 起按开放阶段算）：表单与确认步骤都显示预计公开时间，取
// loader 下发的 now + 30 / 10 分钟（间隔充裕不压缩）= 2027-01-13T21:40Z，
// 即 NZ 2027-01-14 09:40；72 小时自动 Acceptance 告知只在确认步骤出现，
// 且在 paymentsAvailable 两分支之外——两支都显示。小时数由
// ACCEPTANCE_WINDOW_MS 换算，渲染结果即 72。
describe("/requester/jobs/new 渲染：预计公开时间与自动验收告知（#396）", () => {
  it.each([
    {
      label: "en",
      lang: "en" as Lang,
      publicAtLabel: "Expected to go public",
      immediate: "As soon as it",
    },
    {
      label: "zh-CN",
      lang: "zh-CN" as Lang,
      publicAtLabel: "预计公开时间",
      immediate: "发布后立即公开",
    },
  ])("$label：表单右栏显示具体公开时刻（now + 40 分钟），无 72 小时告知", ({ lang, publicAtLabel, immediate }) => {
    const html = renderNewJob(true, lang);

    expect(html).toContain(publicAtLabel);
    expect(html).toContain(
      formatDateTime(new Date("2027-01-13T21:40:00.000Z"), lang),
    );
    // 默认 Time Window（明天 09:00）距 now 充裕：不是「立即」分支。
    expect(html).not.toContain(immediate);
    // 72 小时告知只在确认步骤（付款确认前）出现，表单视图不显示。
    expect(html).not.toContain("72 hours");
    expect(html).not.toContain("72 小时");
  });

  it.each([
    { label: "支付可用（dev）", paymentsAvailable: true },
    { label: "支付不可用（生产配置）", paymentsAvailable: false },
  ])("确认步骤（$label）：显示同一公开时刻与 72 小时自动验收告知", ({ paymentsAvailable }) => {
    const html = renderNewJob(paymentsAvailable, "en", { review });

    expect(html).toContain("Expected to go public");
    expect(html).toContain(
      formatDateTime(new Date("2027-01-13T21:40:00.000Z"), "en"),
    );
    expect(html).not.toContain("As soon as it");
    expect(html).toContain("72 hours");
    expect(html).toContain("automatically accepted");
  });

  it("zh-CN 确认步骤：同一公开时刻（与表单右栏一致）与「72 小时内未处理将自动验收」", () => {
    const html = renderNewJob(true, "zh-CN", { review });

    expect(html).toContain("预计公开时间");
    expect(html).toContain(
      formatDateTime(new Date("2027-01-13T21:40:00.000Z"), "zh-CN"),
    );
    expect(html).not.toContain("发布后立即公开");
    expect(html).toContain("72 小时");
    expect(html).toContain("小时内未处理将自动验收");
  });

  // #736 验收标准 3：Time Window 距发布不足 1 小时（T = 30 分钟）时两段
  // 都压缩为 0，回到「立即」分支。defaults 改成 now 之后 30 分钟
  // （2027-01-14 09:30 NZ = 2027-01-13T21:30Z）。
  it.each([
    {
      label: "en",
      lang: "en" as Lang,
      immediate: "As soon as it",
    },
    {
      label: "zh-CN",
      lang: "zh-CN" as Lang,
      immediate: "发布后立即公开",
    },
  ])("$label：Time Window 很近（不足 1 小时）时显示「立即公开」", ({ lang, immediate }) => {
    const html = renderNewJob(true, lang, undefined, {
      defaults: { date: "2027-01-14", start: "09:30", end: "11:00" },
    });

    expect(html).toContain(immediate);
    expect(html).not.toContain(
      formatDateTime(new Date("2027-01-13T21:40:00.000Z"), lang),
    );
  });

  // #1612：确认步骤按 action 查库下发的实际候选显示。e2e 的种子没有
  // Favorite、平台没有 senior / certified Worker——两段都 false，显示
  // 「发布后立即公开」，不再按上限估计到 now + 40 分钟。值文案按元素
  // 断言：截「Expected to go public」label 之后到行尾的片段，别处碰巧
  // 出现同样字样时漏渲染不会空过（#1101）。
  function publicAtValue(html: string, label: string): string {
    const at = html.indexOf(label);
    return at === -1
      ? ""
      : html.slice(at + label.length, html.indexOf("</div>", at));
  }

  it.each([
    {
      label: "en",
      lang: "en" as Lang,
      publicAtLabel: "Expected to go public",
      immediate: "As soon as it",
    },
    {
      label: "zh-CN",
      lang: "zh-CN" as Lang,
      publicAtLabel: "预计公开时间",
      immediate: "发布后立即公开",
    },
  ])("$label：两段都没有候选时确认步骤显示「发布后立即公开」（按实际候选，#1612）", ({
    lang,
    publicAtLabel,
    immediate,
  }) => {
    const html = renderNewJob(true, lang, {
      review,
      publicPhaseCandidates: { favorite: false, priority: false },
    });

    expect(html).toContain(publicAtLabel);
    const row = publicAtValue(html, publicAtLabel);
    expect(row).toContain(immediate);
    expect(row).not.toContain(
      formatDateTime(new Date("2027-01-13T21:40:00.000Z"), lang),
    );
  });

  it("两段都有候选时确认步骤显示具体公开时刻（同上限估计，#1612）", () => {
    const html = renderNewJob(true, "en", {
      review,
      publicPhaseCandidates: { favorite: true, priority: true },
    });

    const row = publicAtValue(html, "Expected to go public");
    expect(row).toContain(
      formatDateTime(new Date("2027-01-13T21:40:00.000Z"), "en"),
    );
    expect(row).not.toContain("As soon as it");
  });

  // 只有一段有候选：两段时长不同（Favorite 30 分钟、Priority 10 分钟），
  // 组件把 favorite / priority 读反时显示的时刻会对调，这两条就红。
  it.each([
    {
      label: "只有 Favorite",
      candidates: { favorite: true, priority: false },
      at: "2027-01-13T21:30:00.000Z",
      notAt: "2027-01-13T21:10:00.000Z",
    },
    {
      label: "只有 Priority",
      candidates: { favorite: false, priority: true },
      at: "2027-01-13T21:10:00.000Z",
      notAt: "2027-01-13T21:30:00.000Z",
    },
  ])(
    "$label 有候选时确认步骤只计入那一段（#1612）",
    ({ candidates, at, notAt }) => {
      const html = renderNewJob(true, "en", {
        review,
        publicPhaseCandidates: candidates,
      });

      const row = publicAtValue(html, "Expected to go public");
      expect(row).toContain(formatDateTime(new Date(at), "en"));
      expect(row).not.toContain(formatDateTime(new Date(notAt), "en"));
    },
  );
});

// #382 验收标准 2：地址字段渲染成表单输入，400 的 values 回显到对应
// 字段、错误提示落在字段下（错误码 → 文案的映射走组件的 errorText）。
// #1069 部分 1（#969 拆 1/5，原 #1069）：补四个地址框的回显断言（400
// 回填、「返回修改价格」）与补全开启时街道框的 autoComplete="off"。
describe("/requester/jobs/new 渲染：地址四字段（#382）", () => {
  /** 截取某个 name 的第一个 input 标签，断言 value / maxLength 等属性；
   * 属性输出顺序由 React 决定，不写死顺序（写法同送货字段 describe）。 */
  function inputTag(html: string, name: string): string {
    return html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`))?.[0] ?? "";
  }

  it("渲染四个地址输入框（name 与 maxLength）", () => {
    const html = renderNewJob(true);

    expect(html).toContain('name="addressStreet"');
    expect(html).toContain('name="addressSuburb"');
    expect(html).toContain('name="addressCity"');
    expect(html).toContain('name="addressPostcode"');
    // maxLength 只是体验提示（street / suburb / city 与 core 共用同一
    // 上限；postcode 输入收 4 位）。
    expect(inputTag(html, "addressStreet")).toContain('maxLength="200"');
    expect(inputTag(html, "addressSuburb")).toContain('maxLength="200"');
    expect(inputTag(html, "addressCity")).toContain('maxLength="200"');
    expect(inputTag(html, "addressPostcode")).toContain('maxLength="4"');
  });

  it("400 回填：四个地址值都回显到对应字段，invalidPostcode 错误落在 postcode 字段下", () => {
    const html = renderNewJob(true, "en", {
      errors: { addressPostcode: "invalidPostcode" },
      values: {
        addressStreet: "  1 Main St  ",
        addressSuburb: "Ōtāhuhu",
        addressCity: "Auckland",
        addressPostcode: "12a4",
      },
    });

    // values 原样回显（trim 在服务端发布时才做）：四个地址框都回显
    // （#1069 部分 1，拆票前只断言了街道和邮编）。
    expect(inputTag(html, "addressStreet")).toContain('value="  1 Main St  "');
    expect(inputTag(html, "addressSuburb")).toContain('value="Ōtāhuhu"');
    expect(inputTag(html, "addressCity")).toContain('value="Auckland"');
    expect(inputTag(html, "addressPostcode")).toContain('value="12a4"');
    expect(html).toContain("Enter a valid 4-digit postcode");
  });

  // 「返回修改价格」（Change price）后 action 返回 200 {edit: values}
  // （#395）：表单视图渲染回来，values 与 400 回填同一条路进四个地址框
  // 的初值（#1069 部分 1 之前这条路径没有渲染用例）。
  it("「返回修改价格」（edit）：四个地址框回显 edit 值", () => {
    const html = renderNewJob(true, "en", {
      edit: {
        title: "Garden tidy-up",
        description: "Mow the lawn.",
        price: "30",
        date: "2027-01-15",
        start: "09:00",
        end: "11:00",
        categoryId: "plumbing",
        addressStreet: "2 Queen St",
        addressSuburb: "Otahuhu",
        addressCity: "Auckland",
        addressPostcode: "1062",
      },
    });

    expect(inputTag(html, "addressStreet")).toContain('value="2 Queen St"');
    expect(inputTag(html, "addressSuburb")).toContain('value="Otahuhu"');
    expect(inputTag(html, "addressCity")).toContain('value="Auckland"');
    expect(inputTag(html, "addressPostcode")).toContain('value="1062"');
  });

  it("zh-CN：postcode 格式错误显示中文文案", () => {
    const html = renderNewJob(true, "zh-CN", {
      errors: { addressPostcode: "invalidPostcode" },
      values: { addressPostcode: "12a4" },
    });

    expect(html).toContain("请输入 4 位数字的邮编");
  });

  // #830：地址自动补全的地址区有隐私说明（地址会发给 AddressFinder，
  // ADR 0011）与候选下拉容器。#1360 起补全恒开启：loader 不再下发开关，
  // 这里的 LOADER_DATA 也没有 addressAutocomplete 字段。
  it("地址自动补全恒开启（#1360）：地址区显示隐私说明与候选下拉容器", () => {
    const html = renderNewJob(true);

    expect(html).toContain("sent to AddressFinder");
    expect(html).toContain('aria-label="Address suggestions"');
  });

  // 滚动发布时浏览器里可能还是旧 loader 的数据（带 addressAutocomplete:
  // false）：新页面不再读这个字段，补全照常开启。
  it("loader 数据里残留旧的 addressAutocomplete: false：补全照常开启，不再按它切换", () => {
    const html = renderNewJob(true, "en", undefined, {
      addressAutocomplete: false,
    });

    expect(html).toContain("sent to AddressFinder");
    expect(inputTag(html, "addressStreet")).toContain('role="combobox"');
  });

  it("四个地址输入框都在（手填照常）", () => {
    const html = renderNewJob(true);

    expect(inputTag(html, "addressStreet")).not.toBe("");
    expect(inputTag(html, "addressSuburb")).not.toBe("");
    expect(inputTag(html, "addressCity")).not.toBe("");
    expect(inputTag(html, "addressPostcode")).not.toBe("");
  });

  // #1069 部分 1：街道框关掉浏览器原生自动填充（两层候选叠在一起会互相
  // 挡，属性名按 SSR 输出的大小写断言）。
  it("街道框带 autoComplete=\"off\"", () => {
    const html = renderNewJob(true);

    expect(inputTag(html, "addressStreet")).toContain('autoComplete="off"');
  });

  it("zh-CN：隐私说明与下拉 aria-label 是中文（#830）", () => {
    const html = renderNewJob(true, "zh-CN");

    expect(html).toContain("发送给 AddressFinder");
    expect(html).toContain('aria-label="候选地址"');
  });

  // #1071 部分 3（原 #1073，#969 拆 5/5）：街道框是 combobox 语义
  //（role / aria-expanded / aria-controls 指向候选列表），列表是 listbox；
  // unmatched 提示用常驻的 role="status" 容器（条件挂载的 live region 读屏
  // 常常不播报）。SSR 是 idle 态：无候选、无高亮、aria-expanded="false"、
  // 无 aria-activedescendant。
  it("街道框是 combobox，aria-controls 指向 role=listbox 的候选列表", () => {
    const html = renderNewJob(true);

    const street = inputTag(html, "addressStreet");
    expect(street).toContain('role="combobox"');
    expect(street).toContain('aria-expanded="false"');
    expect(street).toContain('aria-autocomplete="list"');
    // 无高亮项：不输出 aria-activedescendant（undefined 的属性不输出）。
    expect(street).not.toContain("aria-activedescendant");

    const listbox = html.match(/<ul[^>]*role="listbox"[^>]*>/)?.[0] ?? "";
    expect(listbox).not.toBe("");
    expect(listbox).toContain('aria-label="Address suggestions"');
    const controls = street.match(/aria-controls="([^"]*)"/)?.[1];
    const listId = listbox.match(/id="([^"]*)"/)?.[1];
    expect(controls).toBeDefined();
    expect(controls).toBe(listId);
  });

  it("补全提示（unmatched / 缺字段）是常驻的 role=status 容器（idle 态为空）", () => {
    const html = renderNewJob(true);

    expect(html).toContain('role="status"');
    // idle 态没有 resolve 结果：容器在、内容为空（两条提示文案都不出现）。
    // 两条文案都含撇号，SSR 会转义成 &#x27;，只比对不含撇号的片段。
    expect(html).not.toContain("recognise the suburb automatically");
    expect(html).not.toContain(
      "complete the address automatically. Please fill in the missing fields.",
    );
  });
});

// #1834：送达地址与取货同一套联想补全（useAddressAutocomplete 的第二个
// 实例）。交互没有 jsdom（#52 决定），只断静态渲染：送达街道也是
// combobox、两组 listbox 的 id 不同；hidden 的 dropoffLookupId 只在
// delivery 类渲染；400 回填带回的 id 原样回显。
describe("/requester/jobs/new 渲染：送达地址联想补全（#1834）", () => {
  /** 截取某个 name 的第一个 input 标签（写法同上面的地址 describe）。 */
  function inputTag(html: string, name: string): string {
    return (
      html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`))?.[0] ?? ""
    );
  }

  it("选 Delivery：送达街道是 combobox，两个 listbox 的 id 不同、aria-label 各自独立", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: { categoryId: "delivery" },
    });

    const dropoffStreet = inputTag(html, "dropoffStreet");
    expect(dropoffStreet).toContain('role="combobox"');
    expect(dropoffStreet).toContain('aria-expanded="false"');
    expect(dropoffStreet).toContain('aria-autocomplete="list"');
    // idle 态无高亮：不输出 aria-activedescendant。
    expect(dropoffStreet).not.toContain("aria-activedescendant");

    const listboxes = [...html.matchAll(/<ul[^>]*role="listbox"[^>]*>/g)].map(
      (match) => match[0],
    );
    expect(listboxes).toHaveLength(2);
    const labels = listboxes.map(
      (tag) => tag.match(/aria-label="([^"]*)"/)?.[1],
    );
    expect(labels).toEqual(["Address suggestions", "Drop-off suggestions"]);
    const listIds = listboxes.map((tag) => tag.match(/id="([^"]*)"/)?.[1]);
    expect(listIds[0]).toBeDefined();
    expect(listIds[0]).not.toBe(listIds[1]);
    // 各自街道框的 aria-controls 指向自己的列表，不串。
    expect(inputTag(html, "addressStreet")).toContain(
      `aria-controls="${listIds[0]}"`,
    );
    expect(dropoffStreet).toContain(`aria-controls="${listIds[1]}"`);
    // 没选候选：hidden 的 dropoffLookupId 空串回显（delivery 类才渲染）。
    expect(html).toContain('<input type="hidden" name="dropoffLookupId"');
    // 送达补全提示也是常驻的 role=status 容器（现在全文有两个）。
    expect(html.split('role="status"').length - 1).toBe(2);
  });

  it("400 回填（delivery）带回 dropoffLookupId：hidden 原样回显", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: {
        categoryId: "delivery",
        dropoffLookupId: "2-.F.1W.p.e2e1833",
      },
    });

    expect(html).toContain(
      '<input type="hidden" name="dropoffLookupId" value="2-.F.1W.p.e2e1833"',
    );
  });

  it("非 delivery：不渲染 dropoffLookupId hidden（请求体不带这组字段）", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: { categoryId: "plumbing" },
    });

    expect(html).not.toContain('name="dropoffLookupId"');
    // 取货的 hidden 与补全照常。
    expect(html).toContain('name="addressLookupId"');
    expect(inputTag(html, "addressStreet")).toContain('role="combobox"');
  });

  it("zh-CN：送达候选列表 aria-label 是「送达地址候选」，全文仍只有一处「候选地址」", () => {
    const html = renderNewJob(true, "zh-CN", {
      errors: {},
      values: { categoryId: "delivery" },
    });

    expect(html).toContain('aria-label="送达地址候选"');
    // 「候选地址」仍只出现在取货列表的 aria-label（送达的词不含它，
    // Playwright 按 name 子串匹配才不会撞上两个）。
    expect(html.split("候选地址").length - 1).toBe(1);
  });
});

// #2450：取货 / 送达两个街道框的输入说明（告诉 Requester 填「门牌号 +
// 街道名」并从列表选，不支持商家名称），中英齐全并经 aria-describedby
// 关联到输入框。断言落在 describedby 指向的元素上（#1101），不在整段
// HTML 里搜字；无错误时 describedby 只指向帮助段落，可以整串相等。
describe("/requester/jobs/new 渲染：街道框输入说明（#2450）", () => {
  const EN_STREET_HELP =
    "Type the street number and name, e.g. 120 Great South Road, then pick from the list. Business names aren't supported.";
  const ZH_STREET_HELP =
    "输入门牌号和街道名，例如 120 Great South Road，然后从列表中选择。不支持商家名称。";

  it("en：取货街道框的帮助文案经 aria-describedby 完整关联", () => {
    const html = renderNewJob(true, "en", { errors: {} });

    expect(
      unescapeEntities(descriptionByLabel(html, "Street address") ?? ""),
    ).toBe(EN_STREET_HELP);
  });

  it("zh-CN：取货街道框的帮助文案是中文", () => {
    const html = renderNewJob(true, "zh-CN", { errors: {} });

    expect(descriptionByLabel(html, "街道地址")).toBe(ZH_STREET_HELP);
  });

  it("选 Delivery（en）：送达街道框带同样的帮助文案", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: { categoryId: "delivery" },
    });

    expect(
      unescapeEntities(
        descriptionByLabel(html, "Drop-off street address") ?? "",
      ),
    ).toBe(EN_STREET_HELP);
  });

  it("选 Delivery（zh-CN）：送达街道框带中文帮助文案", () => {
    const html = renderNewJob(true, "zh-CN", {
      errors: {},
      values: { categoryId: "delivery" },
    });

    expect(descriptionByLabel(html, "送达街道地址")).toBe(ZH_STREET_HELP);
  });
});

// #383：所需 Equipment 多选。四个复选框按 EQUIPMENT_IDS 渲染、显示名走
// common 字典（Worker 设置页之后共用）；400 的勾选值经单独的
// requiredEquipment 通道回显；确认步骤把勾选值渲染成 hidden 字段。
describe("/requester/jobs/new 渲染：所需 Equipment（#383）", () => {
  /** 截取某个 name 的全部 checkbox input 标签，避免 hidden input 干扰。 */
  function checkboxTags(html: string): string[] {
    return html.match(
      /<input[^>]*type="checkbox"[^>]*name="requiredEquipment"[^>]*>/g,
    ) ?? [];
  }

  it.each([
    {
      label: "en",
      lang: "en" as Lang,
      names: ["Car", "Ute", "Van", "Trailer"],
    },
    {
      label: "zh-CN",
      lang: "zh-CN" as Lang,
      names: ["轿车", "Ute", "厢式货车", "Trailer"],
    },
  ])("$label：四个复选框按 EQUIPMENT_IDS 顺序显示名称，都不勾选", ({ lang, names }) => {
    const html = renderNewJob(true, lang);

    expect(html).toContain(
      lang === "en" ? "Required equipment" : "所需设备",
    );
    // checkbox 后紧跟显示名（label 文本）；显示名不含正则特殊字符。
    for (const [id, name] of [
      ["car", names[0]],
      ["ute", names[1]],
      ["van", names[2]],
      ["trailer", names[3]],
    ]) {
      expect(html).toMatch(new RegExp(`value="${id}"[^>]*>\\s*${name}`));
    }
    // 没有勾选值时四个复选框都没有 checked。
    for (const tag of checkboxTags(html)) {
      expect(tag).not.toContain("checked");
    }
  });

  it("400 回填：勾选的 ute / trailer 复选框带 checked，car / van 不带", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: {},
      requiredEquipment: ["ute", "trailer"],
    });

    const tags = checkboxTags(html);
    expect(tags).toHaveLength(4);
    const byValue = (id: string) =>
      tags.find((tag) => tag.includes(`value="${id}"`)) ?? "";
    expect(byValue("ute")).toContain("checked");
    expect(byValue("trailer")).toContain("checked");
    expect(byValue("car")).not.toContain("checked");
    expect(byValue("van")).not.toContain("checked");
  });

  it("errors.requiredEquipment = equipmentInvalid：fieldset 下显示错误文案", () => {
    const html = renderNewJob(true, "en", {
      errors: { requiredEquipment: "equipmentInvalid" },
      values: {},
      requiredEquipment: ["ute"],
    });

    expect(html).toContain(
      "Choose equipment from the list (car, ute, van or trailer).",
    );
  });

  it("确认步骤：勾选值渲染成 hidden 的 requiredEquipment，不再渲染复选框", () => {
    const html = renderNewJob(true, "en", {
      review,
      requiredEquipment: ["ute", "trailer"],
    });

    const hidden = html.match(
      /<input[^>]*type="hidden"[^>]*name="requiredEquipment"[^>]*>/g,
    ) ?? [];
    expect(hidden).toHaveLength(2);
    expect(hidden[0]).toContain('value="ute"');
    expect(hidden[1]).toContain('value="trailer"');
    expect(checkboxTags(html)).toHaveLength(0);
  });

  it("确认步骤没带勾选值（旧 actionData）：没有 hidden 的 requiredEquipment 也不崩", () => {
    const html = renderNewJob(true, "en", { review });

    expect(
      html.match(/name="requiredEquipment"/g) ?? [],
    ).toHaveLength(0);
  });
});

// #598：送货字段只在 Category 选 Delivery 时渲染（条件渲染而非 CSS 隐藏，
// 改选别的 Category 后请求体不带这些字段）；400 的送货值回显到对应字段、
// deliveryFieldMissing / deliveryFieldInvalid 文案落在字段下；确认步骤按
// DELIVERY_FIELDS 输出 hidden 字段并在摘要卡显示送货信息。
describe("/requester/jobs/new 渲染：送货字段（#598）", () => {
  const DELIVERY_INPUT_NAMES = [
    "dropoffStreet",
    "dropoffSuburb",
    "dropoffCity",
    "dropoffPostcode",
    "pickupReference",
    "cargoSize",
    "cargoWeightKg",
  ] as const;

  /** 截取某个 name 的第一个 input 标签，断言 maxLength 等属性。 */
  function inputTag(html: string, name: string): string {
    return (
      html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`))?.[0] ?? ""
    );
  }

  /** 按可见 label 文本找字段控件的 id（Field 的 label for 指向控件 id，
   * 错误段落 id 是 `${id}-error`、help 段落是 `${id}-help`）。找不到直接
   * 抛错，别让后续断言拿 undefined 静默通过。label 先转义再进正则：精确
   * 匹配原文，别让「Weight (kg)」的括号当成分组。 */
  function fieldIdByLabel(html: string, label: string): string {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const id = html.match(
      new RegExp(`<label[^>]*for="([^"]+)"[^>]*>${escaped}</label>`),
    )?.[1];
    if (!id) throw new Error(`label not found in html: ${label}`);
    return id;
  }

  it("选 Delivery：渲染 7 个送货输入框与取货 / 送达地址小标题（属性对齐服务端上限）", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: { categoryId: "delivery" },
    });

    expect(html).toContain("Pickup address");
    expect(html).toContain("Drop-off address");
    for (const name of DELIVERY_INPUT_NAMES) {
      expect(html).toContain(`name="${name}"`);
    }
    // maxLength 只是体验提示（与服务端共用同一上限：地址 200 / 邮编 4 /
    // Pickup Reference 64（PICKUP_REFERENCE 的 {1,64}）/ 尺寸 100 /
    // 重量最多 5 位数字）；送达地址关掉自动填充（浏览器猜的是取货地址
    // 一类的通用字段）。属性输出顺序由 React 决定，不写死顺序。
    expect(inputTag(html, "dropoffStreet")).toContain('maxLength="200"');
    expect(inputTag(html, "dropoffSuburb")).toContain('maxLength="200"');
    expect(inputTag(html, "dropoffCity")).toContain('maxLength="200"');
    expect(inputTag(html, "dropoffPostcode")).toContain('maxLength="4"');
    expect(inputTag(html, "dropoffStreet")).toContain('autoComplete="off"');
    expect(inputTag(html, "dropoffPostcode")).toContain('autoComplete="off"');
    expect(inputTag(html, "pickupReference")).toContain('maxLength="64"');
    expect(inputTag(html, "cargoSize")).toContain('maxLength="100"');
    expect(inputTag(html, "cargoWeightKg")).toContain('maxLength="5"');
    expect(inputTag(html, "cargoWeightKg")).toContain('inputMode="numeric"');
    // 尺寸是单行 input 不是 Textarea（#597 验收：trim 前查不可见字符，
    // 粘贴的结尾换行会被 Textarea 拒）。
    expect(html).not.toMatch(/<textarea[^>]*name="cargoSize"/);
  });

  it("三个送货字段各渲染带必填前缀的格式提示（挂在对应字段的 -help 段落）", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: { categoryId: "delivery" },
    });

    // help 按 Field 的 help 段落（id 后缀 -help）与 label 配对断言（写法
    // 同上面按 -error 段落断言错误文案）：不在整段 HTML 里搜字——别的
    // 字段碰巧出现同样的词时漏渲染也测不出来。文案里的数字与 Core 共用
    // 的常量一致（PICKUP_REFERENCE 的 64、MAX_CARGO_SIZE_LENGTH 的 100、
    // MIN/MAX_CARGO_WEIGHT_KG 的 1–10000）。
    const helpByLabel: Array<[string, string]> = [
      [
        "Pickup reference",
        "Required. Letters, numbers, spaces and . _ # - only (up to 64).",
      ],
      ["Size", "Required. Up to 100 characters."],
      [
        "Weight (kg)",
        "Required. Whole kilograms, 1–10000 (digits only, e.g. 5).",
      ],
    ];
    for (const [label, help] of helpByLabel) {
      const id = fieldIdByLabel(html, label);
      const helpStart = html.indexOf(`<p id="${id}-help"`);
      expect(helpStart).toBeGreaterThanOrEqual(0);
      expect(html.slice(helpStart, html.indexOf("</p>", helpStart))).toContain(
        help,
      );
    }
    // 重量框用数字软键盘（#2424；maxLength 的 5 已在上面断言过）。
    expect(inputTag(html, "cargoWeightKg")).toContain('inputMode="numeric"');
  });

  it("zh-CN：三个送货字段的格式提示是中文；unmatched 文案把城市也写进去", () => {
    const html = renderNewJob(true, "zh-CN", {
      errors: {},
      values: { categoryId: "delivery" },
    });

    expect(html).toContain(
      "必填。只能用字母、数字、空格和 . _ # -，最多 64 个字符。",
    );
    expect(html).toContain("必填。最多 100 个字符。");
    expect(html).toContain("必填。整数公斤，1–10000，只填数字（例如 5）。");
    // unmatched 的提示在地址回查返回后才挂（hook 的 state），静态渲染
    // 到不了：按字典键断言文案内容——suburb 之外城市也要写进去（#2424）。
    expect(t("zh-CN", "requester.postJob.address.unmatched")).toBe(
      "没能自动识别城区或城市，请手动填写。",
    );
    expect(t("en", "requester.postJob.address.unmatched")).toBe(
      "We couldn't recognise the suburb or city automatically. Please fill them in manually.",
    );
  });

  it("选 Plumbing：不渲染送货输入框与两个地址小标题，取货地址四字段照常", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: { categoryId: "plumbing" },
    });

    for (const name of DELIVERY_INPUT_NAMES) {
      expect(html).not.toContain(`name="${name}"`);
    }
    expect(html).not.toContain("Pickup address");
    expect(html).not.toContain("Drop-off address");
    expect(html).toContain('name="addressStreet"');
  });

  it("400 回填：送货值回显到对应字段，deliveryFieldMissing 文案落在 Pickup reference 下", () => {
    const html = renderNewJob(true, "en", {
      errors: { pickupReference: "deliveryFieldMissing" },
      values: {
        categoryId: "delivery",
        dropoffStreet: "128 Ponsonby Road",
        cargoSize: "2 boxes",
        cargoWeightKg: "20",
      },
    });

    expect(html).toContain('value="128 Ponsonby Road"');
    expect(html).toContain('value="2 boxes"');
    expect(html).toContain('value="20"');
    // 错误文案按字段定位（#832）：先按可见 label 找到 Pickup reference 的
    // 控件 id，断言 This field is required. 就在这个字段的错误段落
    // <p id="{id}-error"> 里。useId 的 id 含 «» 等特殊字符，用字符串
    // 包含取段落，不把 id 拼进正则。
    const pickupId = fieldIdByLabel(html, "Pickup reference");
    const errorStart = html.indexOf(`<p id="${pickupId}-error"`);
    expect(errorStart).toBeGreaterThanOrEqual(0);
    expect(html.slice(errorStart, html.indexOf("</p>", errorStart))).toContain(
      "This field is required.",
    );
    // 反证：错误只挂 Pickup reference，另一个送货字段（Drop-off street
    // address）没有错误元素。
    const dropoffId = fieldIdByLabel(html, "Drop-off street address");
    expect(html).not.toContain(`<p id="${dropoffId}-error"`);
  });

  it("zh-CN：小标题是取货 / 送达地址，deliveryFieldInvalid 显示中文文案", () => {
    const html = renderNewJob(true, "zh-CN", {
      errors: { cargoSize: "deliveryFieldInvalid" },
      values: { categoryId: "delivery" },
    });

    expect(html).toContain("取货地址");
    expect(html).toContain("送达地址");
    expect(html).toContain("请输入有效的内容。");
  });

  it("确认步骤（delivery）：送货字段输出 hidden 并在摘要卡显示送货信息", () => {
    const html = renderNewJob(true, "en", { review });

    for (const name of DELIVERY_INPUT_NAMES) {
      expect(html).toContain(`<input type="hidden" name="${name}"`);
    }
    expect(html).toContain(
      '<input type="hidden" name="pickupReference" value="PM-1"',
    );
    // 摘要行（label / value 行的 value 是 <span> 里的文本）：Pickup
    // reference、送达地址四段拼接、尺寸、重量。
    expect(html).toContain(">PM-1</span>");
    expect(html).toContain("128 Ponsonby Road, Ponsonby, Auckland, 1011");
    expect(html).toContain(">2 boxes</span>");
    expect(html).toContain(">20</span>");
  });

  it("确认步骤（plumbing）：不输出送货 hidden 字段，摘要没有送货行", () => {
    const html = renderNewJob(true, "en", {
      review: { ...review, categoryId: "plumbing" },
    });

    for (const name of DELIVERY_INPUT_NAMES) {
      expect(html).not.toContain(`name="${name}"`);
    }
    // 普通字段的 hidden 照常。
    expect(html).toContain('<input type="hidden" name="addressStreet"');
    expect(html).not.toContain("Pickup reference");
    expect(html).not.toContain("128 Ponsonby Road, Ponsonby, Auckland, 1011");
  });
});

// #500：所需 Credential 多选。复选框按 loader 下发的 credentialTypes
// 渲染（名称来自数据库，ADR 0008；标签与说明走 requester 字典）；400 的
// 勾选值经单独的 requiredCredentials 通道回显、credentialInvalid 文案
// 落在 fieldset 下；确认步骤把勾选值渲染成 hidden 字段。
describe("/requester/jobs/new 渲染：所需 Credential（#500）", () => {
  /** 截取某个 name 的全部 checkbox input 标签，避免 hidden input 干扰。 */
  function checkboxTags(html: string): string[] {
    return html.match(
      /<input[^>]*type="checkbox"[^>]*name="requiredCredentials"[^>]*>/g,
    ) ?? [];
  }

  it.each([
    { label: "en", lang: "en" as Lang, label1: "Required credentials" },
    { label: "zh-CN", lang: "zh-CN" as Lang, label1: "所需 Credential" },
  ])(
    "$label：标签与说明显示对应语言，四个复选框按下发顺序显示名称，都不勾选",
    ({ lang, label1 }) => {
      const html = renderNewJob(true, lang);

      expect(html).toContain(label1);
      expect(html).toContain(
        lang === "en"
          ? "Only workers who hold every selected credential can grab this job."
          : "只有持有全部所选 Credential 的工人才能抢这一单",
      );
      // checkbox 后紧跟名称（label 文本）；名称不含正则特殊字符。
      for (const [id, name] of [
        ["electrician", "Licensed Electrician"],
        ["plumber", "Licensed Plumber"],
        ["police-vetting", "Police Vetting"],
        ["public-liability", "Public Liability Insurance"],
      ]) {
        expect(html).toMatch(new RegExp(`value="${id}"[^>]*>\\s*${name}`));
      }
      for (const tag of checkboxTags(html)) {
        expect(tag).not.toContain("checked");
      }
    },
  );

  it("400 回填：勾选的 electrician / police-vetting 复选框带 checked，plumber 不带", () => {
    const html = renderNewJob(true, "en", {
      errors: {},
      values: {},
      requiredCredentials: ["electrician", "police-vetting"],
    });

    const tags = checkboxTags(html);
    expect(tags).toHaveLength(4);
    const byValue = (id: string) =>
      tags.find((tag) => tag.includes(`value="${id}"`)) ?? "";
    expect(byValue("electrician")).toContain("checked");
    expect(byValue("police-vetting")).toContain("checked");
    expect(byValue("plumber")).not.toContain("checked");
    expect(byValue("public-liability")).not.toContain("checked");
  });

  it("errors.requiredCredentials = credentialInvalid：fieldset 下显示错误文案（en / zh-CN）", () => {
    const en = renderNewJob(true, "en", {
      errors: { requiredCredentials: "credentialInvalid" },
      values: {},
      requiredCredentials: ["electrician"],
    });
    expect(en).toContain("Choose credentials from the list.");

    const zh = renderNewJob(true, "zh-CN", {
      errors: { requiredCredentials: "credentialInvalid" },
      values: {},
      requiredCredentials: ["electrician"],
    });
    expect(zh).toContain("请从列表里选择 Credential。");
  });

  it("确认步骤：勾选值渲染成 hidden 的 requiredCredentials，不再渲染复选框", () => {
    const html = renderNewJob(true, "en", {
      review,
      requiredCredentials: ["electrician", "police-vetting"],
    });

    const hidden = html.match(
      /<input[^>]*type="hidden"[^>]*name="requiredCredentials"[^>]*>/g,
    ) ?? [];
    expect(hidden).toHaveLength(2);
    expect(hidden[0]).toContain('value="electrician"');
    expect(hidden[1]).toContain('value="police-vetting"');
    expect(checkboxTags(html)).toHaveLength(0);
  });

  it("确认步骤没带勾选值（旧 actionData）：没有 hidden 的 requiredCredentials 也不崩", () => {
    const html = renderNewJob(true, "en", { review });

    expect(
      html.match(/name="requiredCredentials"/g) ?? [],
    ).toHaveLength(0);
  });
});

// 重新发布预填（#637）：prefill 只进内容字段（标题 / 描述 / Category /
// 价格 / 地址四字段），日期 / 时段仍用 defaults；没有 prefill（别的单、
// 不存在的 id、恶意形状——loader 静默不预填）时输入框为空。输入框的值
// 按元素断言：先定位到带 name 的标签、断言唯一，再查它的 value，不在
// 整段 HTML 里搜字（#1101）。
describe("/requester/jobs/new 渲染：重新发布预填（#637）", () => {
  const PREFILL = {
    title: "Garden tidy-up",
    description: "Mow the lawn",
    categoryId: "plumbing",
    price: "120.00",
    addressStreet: "12 Main Street",
    addressSuburb: "Mt Wellington",
    addressCity: "Auckland",
    addressPostcode: "1060",
  };

  function inputTag(html: string, name: string): string {
    const matches = html.match(
      new RegExp(`<input[^>]*name="${name}"[^>]*>`, "g"),
    );
    expect(matches).toHaveLength(1);
    return matches![0];
  }

  it("prefill：内容字段带原 Job 的值，日期 / 时段仍是 defaults", () => {
    const html = renderNewJob(true, "en", undefined, { prefill: PREFILL });

    expect(inputTag(html, "title")).toContain('value="Garden tidy-up"');
    expect(inputTag(html, "price")).toContain('value="120.00"');
    expect(inputTag(html, "addressStreet")).toContain(
      'value="12 Main Street"',
    );
    expect(inputTag(html, "addressSuburb")).toContain(
      'value="Mt Wellington"',
    );
    expect(inputTag(html, "addressCity")).toContain('value="Auckland"');
    expect(inputTag(html, "addressPostcode")).toContain('value="1060"');
    // 描述是 textarea：预填值作为子内容渲染。
    const description = html.match(
      /<textarea[^>]*name="description"[^>]*>([^]*)<\/textarea>/,
    );
    expect(description).not.toBeNull();
    expect(description![1]).toContain("Mow the lawn");
    // Category 下拉选中预填项。
    const category = html.match(/<option[^>]*value="plumbing"[^>]*>/)?.[0];
    expect(category).toBeDefined();
    expect(category).toContain("selected");
    // 日期 / 时段不预填，仍是 defaults。
    expect(inputTag(html, "date")).toContain('value="2027-01-15"');
    expect(inputTag(html, "start")).toContain('value="09:00"');
  });

  it("没有 prefill：输入框为空，页面照常渲染（不泄露原 Job 内容）", () => {
    const html = renderNewJob(true, "en", undefined, { prefill: undefined });

    expect(inputTag(html, "title")).not.toContain('value="Garden tidy-up"');
    expect(inputTag(html, "price")).not.toContain('value="120.00"');
    expect(html).not.toContain("Mow the lawn");
    expect(html).toContain('name="title"');
  });

  it("prefill 与 400 回填的 actionData.values 同时存在：输入框取 values（含空串）", () => {
    const html = renderNewJob(
      true,
      "en",
      { errors: {}, values: { title: "", price: "88" } },
      { prefill: PREFILL },
    );

    // values 里 title 是空串：用户清空后提交，回填空串、不退回 prefill。
    expect(inputTag(html, "title")).toContain('value=""');
    expect(inputTag(html, "title")).not.toContain('value="Garden tidy-up"');
    // values 里 price 是另一个值：取 values、不取 prefill。
    expect(inputTag(html, "price")).toContain('value="88"');
    expect(inputTag(html, "price")).not.toContain('value="120.00"');
  });
});

// 提交令牌（#1433）：主表单的 hidden 带的是 loader 本次下发的令牌（400
// 回填也不换成提交上来的原值——令牌是不可信输入，回显就会被下一次提交
// 原样带上）；确认步骤（ReviewStep 按 PUBLISH_FIELDS 输出 hidden）带的
// 是提交上来的令牌——action 之后 loader revalidate 换了新令牌，确认视图
// 必须用提交值才能与第一次提交对上。每个视图恰好一个令牌字段：重复的
// hidden 会让请求体带两个同名值，在路由测试里就是 400。
describe("/requester/jobs/new 渲染：提交令牌（#1433）", () => {
  /** 截取页面上全部 submissionToken 的 input 标签。 */
  function tokenTags(html: string): string[] {
    return (
      html.match(/<input[^>]*name="submissionToken"[^>]*>/g) ?? []
    );
  }

  it("表单视图：主表单带恰好一个 hidden 令牌，值是 loader 下发的", () => {
    const html = renderNewJob(true);

    const tags = tokenTags(html);
    expect(tags).toHaveLength(1);
    expect(tags[0]).toContain('type="hidden"');
    expect(tags[0]).toContain(`value="${LOADER_DATA.submissionToken}"`);
  });

  it("400 回填（invalidSubmissionToken）：不回显提交上来的原令牌，hidden 仍是 loader 的", () => {
    const submitted = "tainted-not-a-uuid";
    const html = renderNewJob(true, "en", {
      errors: { submissionToken: "invalidSubmissionToken" },
      values: { submissionToken: submitted },
    });

    // 原值一个字都不出现在页面里（hidden 字段没有错误位，回显只会被
    // 下一次提交原样带上）。
    expect(html).not.toContain(submitted);
    const tags = tokenTags(html);
    expect(tags).toHaveLength(1);
    expect(tags[0]).toContain(`value="${LOADER_DATA.submissionToken}"`);
    expect(tags[0]).not.toContain(`value="${submitted}"`);
  });

  it("确认步骤：hidden 带的是提交上来的令牌，不是 loader 重跑后的新令牌", () => {
    const html = renderNewJob(true, "en", { review });

    const tags = tokenTags(html);
    expect(tags).toHaveLength(1);
    expect(tags[0]).toContain(`value="${review.submissionToken}"`);
    expect(tags[0]).not.toContain(`value="${LOADER_DATA.submissionToken}"`);
  });

  it("确认步骤：review 请求没带令牌（值为空串）时不输出令牌 hidden，publish 按缺失不去重、不会 400（#1433 验收补充）", () => {
    const html = renderNewJob(true, "en", {
      review: { ...review, submissionToken: "" },
    });

    expect(tokenTags(html)).toHaveLength(0);
    // 其余字段照常输出（只跳过空令牌这一个）。
    expect(html).toMatch(/<input type="hidden" name="title"/);
  });
});

// 发布名义选择器（#1128 验收 1，#1434）：列表非空时渲染「以谁的名义
// 发布」下拉（首项空值 = 以个人名义、默认选中），列表为空时整块不渲染；
// 确认步骤的「Publish as」行 label 一次、值只有企业名（#3693，ORG-018/031）。
describe("/requester/jobs/new 渲染：发布名义（#1434）", () => {
  const ORG_ID = "5f0a80f6-4d9c-4f27-9a86-8b7e3d21c904";
  const ORG_ID_2 = "01234567-89ab-cdef-0123-456789abcdef";
  const ORGS = [
    { id: ORG_ID, name: "Kiwi Plumbing Ltd" },
    { id: ORG_ID_2, name: "Demo Organization Ltd" },
  ];

  it("列表非空：下拉按顺序渲染，首项「Personally」默认选中（en）", () => {
    const html = renderNewJob(true, "en", undefined, { organizations: ORGS });

    const selects = html.match(/<select[^>]*name="onBehalfOf"[^>]*>/g) ?? [];
    // 先断言存在且唯一，后面的切片断言才不会空过（#1101）。
    expect(selects).toHaveLength(1);
    // 切片从本 select 起找闭合标签（categoryId 的 select 在页面更前面，
    // 全局第一个 </select> 不是本 select 的）。
    const start = html.indexOf(selects[0]!);
    const body = html.slice(start, html.indexOf("</select>", start));
    // SSR 把 defaultSelected 渲染成 selected="" 属性，顺带断言了默认选中。
    expect(body).toContain('<option value="" selected="">Personally</option>');
    expect(body).toContain(
      `<option value="${ORG_ID}">Kiwi Plumbing Ltd</option>`,
    );
    expect(body).toContain(
      `<option value="${ORG_ID_2}">Demo Organization Ltd</option>`,
    );
    // 顺序：个人名义 → Organization（按 loader 下发顺序）。
    expect(body.indexOf("<option")).toBeLessThan(body.indexOf(ORG_ID));
    expect(body.indexOf(ORG_ID)).toBeLessThan(body.indexOf(ORG_ID_2));
    // 默认选中：首项（空值）带 selected。
    expect(body).toMatch(/<option value=""[^>]*selected[^>]*>Personally<\/option>/);
  });

  it("zh-CN：label「发布名义」、首项「以个人名义」", () => {
    const html = renderNewJob(true, "zh-CN", undefined, {
      organizations: ORGS,
    });

    expect(html).toContain(">发布名义</label>");
    const selects = html.match(/<select[^>]*name="onBehalfOf"[^>]*>/g) ?? [];
    expect(selects).toHaveLength(1);
    const zhStart = html.indexOf(selects[0]!);
    const body = html.slice(zhStart, html.indexOf("</select>", zhStart));
    expect(body).toContain(">以个人名义</option>");
  });

  it("列表为空：整块不渲染（不属于任何可发布的 Organization 时没有这个选择）", () => {
    const html = renderNewJob(true);

    // 正向对照：同页的 Category 下拉在（定位得到页面，断言不空过）。
    expect(html).toMatch(/<select[^>]*name="categoryId"/);
    expect(html).not.toContain('name="onBehalfOf"');
    expect(html).not.toContain("Publish as");
  });

  // ReviewRow 渲染成 <span class="text-muted-foreground">{label}</span>
  // <span>{value}</span>；按整行正则断言，label 与值的边界不空过（#1101）。
  function publishAsRow(html: string, label: string): string[] {
    return html.match(
      new RegExp(
        `<span class="text-muted-foreground">${label}</span><span>([^<]*)</span>`,
        "g",
      ),
    ) ?? [];
  }

  it("确认步骤：「Publish as」行 label 一次、值只有企业名，hidden 带回名义 id（en）", () => {
    const html = renderNewJob(
      true,
      "en",
      { review: { ...review, onBehalfOf: ORG_ID } },
      { organizations: ORGS },
    );

    // 该行存在且唯一，值只有企业名（#3693）：不再回显「Publish as {name}」整句。
    const rows = publishAsRow(html, "Publish as");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toBe(
      '<span class="text-muted-foreground">Publish as</span><span>Kiwi Plumbing Ltd</span>',
    );
    // 整页「Publish as」只出现在 label 上一次。
    expect(html.split("Publish as").length - 1).toBe(1);
    expect(html).toContain(
      `<input type="hidden" name="onBehalfOf" value="${ORG_ID}"`,
    );
  });

  it("确认步骤（zh-CN）：label「发布名义」、值只有企业名", () => {
    const html = renderNewJob(
      true,
      "zh-CN",
      { review: { ...review, onBehalfOf: ORG_ID } },
      { organizations: ORGS },
    );

    const rows = publishAsRow(html, "发布名义");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toBe(
      '<span class="text-muted-foreground">发布名义</span><span>Kiwi Plumbing Ltd</span>',
    );
  });

  it("确认步骤：企业名含 $&、$` 时按字面显示（React 文本节点自动转义）", () => {
    const html = renderNewJob(
      true,
      "en",
      { review: { ...review, onBehalfOf: ORG_ID } },
      { organizations: [{ id: ORG_ID, name: "A$&B$`C Ltd" }] },
    );

    expect(html).toContain("<span>A$&amp;B$`C Ltd</span>");
  });

  it("400 回填：values 带 onBehalfOf 时下拉选中该 Organization（不退回个人名义）", () => {
    const html = renderNewJob(
      true,
      "en",
      { errors: {}, values: { onBehalfOf: ORG_ID_2 } },
      { organizations: ORGS },
    );

    const selects = html.match(/<select[^>]*name="onBehalfOf"[^>]*>/g) ?? [];
    expect(selects).toHaveLength(1);
    const start = html.indexOf(selects[0]!);
    const body = html.slice(start, html.indexOf("</select>", start));
    expect(body).toMatch(
      new RegExp(
        `<option value="${ORG_ID_2}"[^>]*selected[^>]*>Demo Organization Ltd</option>`,
      ),
    );
    expect(body).not.toMatch(/<option value=""[^>]*selected/);
  });

  // #3334：?from=企业单的预填带 onBehalfOf（values 没有时 fieldValue 取
  // prefill），下拉预选该企业，不落回「以个人名义」。
  it("prefill 带 onBehalfOf（?from=企业单）：下拉选中该 Organization", () => {
    const html = renderNewJob(true, "en", undefined, {
      organizations: ORGS,
      prefill: {
        title: "Garden tidy-up",
        description: "Mow the lawn",
        categoryId: "plumbing",
        price: "120.00",
        onBehalfOf: ORG_ID_2,
      },
    });

    const selects = html.match(/<select[^>]*name="onBehalfOf"[^>]*>/g) ?? [];
    expect(selects).toHaveLength(1);
    const start = html.indexOf(selects[0]!);
    const body = html.slice(start, html.indexOf("</select>", start));
    expect(body).toMatch(
      new RegExp(
        `<option value="${ORG_ID_2}"[^>]*selected[^>]*>Demo Organization Ltd</option>`,
      ),
    );
    expect(body).not.toMatch(/<option value=""[^>]*selected/);
  });

  // #2007：带回的名义已不在可发布列表里时给提示、保留并选中不可用选项。
  const STALE_ORG_ID = "9c1d2e3f-4a5b-4c6d-8e7f-a0b1c2d3e4f5";
  const onBehalfOfOptions = (html: string): string[] => {
    const selects = html.match(/<select[^>]*name="onBehalfOf"[^>]*>/g) ?? [];
    expect(selects).toHaveLength(1);
    const start = html.indexOf(selects[0]!);
    const body = html.slice(start, html.indexOf("</select>", start));
    return body.match(/<option[^>]*>[^<]*<\/option>/g) ?? [];
  };

  it.each([
    ["id 不在非空列表里", ORGS],
    ["列表为空", []],
  ])(
    "名义已不可用（%s）：恰好一条提示，下拉选中原 id 的不可用选项，文字不含 id",
    (_label, organizations) => {
      const html = renderNewJob(
        true,
        "en",
        { errors: {}, values: { onBehalfOf: STALE_ORG_ID } },
        { organizations },
        false,
      );

      expect(alertTexts(html)).toEqual([
        {
          title: "You can no longer post under this Organization",
          body: "Your permission may have changed. Choose who to post as again.",
        },
      ]);
      const options = onBehalfOfOptions(html);
      const stale = options.filter((option) =>
        option.startsWith(`<option value="${STALE_ORG_ID}"`),
      );
      expect(stale).toHaveLength(1);
      expect(stale[0]).toMatch(
        /^<option value="[^"]+" selected="">Organization no longer available<\/option>$/,
      );
      expect(stale[0]!.replace(`value="${STALE_ORG_ID}"`, "")).not.toContain(
        STALE_ORG_ID,
      );
      // 只有这一项被选中，没有静默回到「Personally」。
      expect(options.filter((option) => option.includes("selected"))).toEqual(
        stale,
      );
      expect(options[0]).toBe('<option value="">Personally</option>');
      // 不可用选项不能 disabled：选中的 disabled 选项不会随表单提交。
      expect(stale[0]).not.toContain("disabled");
      // 文字与提示里都不出现回显的 id（只在 option 的 value 里出现一次）。
      expect(html.split(STALE_ORG_ID)).toHaveLength(2);
    },
  );

  it("名义已不可用（zh-CN）：提示与不可用选项用中文文案", () => {
    const html = renderNewJob(
      true,
      "zh-CN",
      { errors: {}, values: { onBehalfOf: STALE_ORG_ID } },
      { organizations: ORGS },
      false,
    );

    expect(alertTexts(html)).toEqual([
      {
        title: "你已不能以这个企业的名义发布",
        body: "你的权限可能已变更，请重新选择发布名义。",
      },
    ]);
    expect(onBehalfOfOptions(html)).toContain(
      `<option value="${STALE_ORG_ID}" selected="">已不可用的企业</option>`,
    );
  });

  it("确认步骤「修改」带回（edit）的名义已不可用：同样提示并保持选中", () => {
    const html = renderNewJob(
      true,
      "en",
      { edit: { onBehalfOf: STALE_ORG_ID } },
      { organizations: [] },
      false,
    );

    expect(alertTexts(html).map((alert) => alert.title)).toEqual([
      "You can no longer post under this Organization",
    ]);
    expect(onBehalfOfOptions(html)).toContain(
      `<option value="${STALE_ORG_ID}" selected="">Organization no longer available</option>`,
    );
  });

  it("名义 id 在列表里：没有不可用提示，也没有不可用选项", () => {
    const html = renderNewJob(
      true,
      "en",
      { errors: {}, values: { onBehalfOf: ORG_ID } },
      { organizations: ORGS },
      false,
    );

    const options = onBehalfOfOptions(html);
    expect(options).toHaveLength(3);
    expect(options[1]).toBe(
      `<option value="${ORG_ID}" selected="">Kiwi Plumbing Ltd</option>`,
    );
    expect(alertTexts(html)).toEqual([]);
    expect(html).not.toContain("Organization no longer available");
  });

  it("个人名义（空串）且列表为空：不渲染名义下拉，也没有不可用提示", () => {
    const html = renderNewJob(
      true,
      "en",
      { errors: {}, values: { onBehalfOf: "" } },
      { organizations: [] },
      false,
    );

    expect(html).toContain('name="title"');
    expect(html).not.toContain('name="onBehalfOf"');
    expect(alertTexts(html)).toEqual([]);
  });

  it("与 403 的 orgAlert 同时出现：两条提示都保留", () => {
    const html = renderNewJob(
      true,
      "en",
      { orgError: "forbidden", values: { onBehalfOf: STALE_ORG_ID } },
      { organizations: [] },
      false,
    );

    const titles = alertTexts(html).map((alert) => alert.title);
    expect(titles).toHaveLength(2);
    expect(titles).toContain("You can no longer post under this Organization");
  });

  it("确认步骤：个人名义（空串）不显示名义行、不输出 hidden", () => {
    const html = renderNewJob(true, "en", { review }, { organizations: ORGS });

    expect(html).not.toContain("Publish as");
    expect(html).not.toContain('name="onBehalfOf"');
  });

  it("确认步骤：名义 id 不在列表里（提交后列表已变）不显示名义行，hidden 照带原值", () => {
    const html = renderNewJob(
      true,
      "en",
      { review: { ...review, onBehalfOf: ORG_ID } },
      { organizations: [] },
    );

    expect(html).not.toContain("Publish as");
    expect(html).toContain(
      `<input type="hidden" name="onBehalfOf" value="${ORG_ID}"`,
    );
  });

  // #3309：所选企业没绑付款方式时进入即提示并禁用提交，管理员与成员
  // 文案不同（管理员带设置入口）；绑了付款方式就没有提示、按钮可用。
  // 静态渲染跑不到 effect，滚动行为由浏览器验收覆盖。
  const NO_PM_MEMBER = [
    {
      id: ORG_ID,
      name: "Kiwi Plumbing Ltd",
      hasPaymentMethod: false,
      isAdmin: false,
    },
  ];
  const NO_PM_ADMIN = [
    {
      id: ORG_ID,
      name: "Kiwi Plumbing Ltd",
      hasPaymentMethod: false,
      isAdmin: true,
    },
  ];
  /** 填单步骤 intent=review 的提交按钮开标签（先断言存在且唯一，后面的
   *  contains 才不会空过，#1101）。 */
  const reviewButtonTag = (html: string): string => {
    const tags = html.match(/<button[^>]*value="review"[^>]*>/g) ?? [];
    expect(tags).toHaveLength(1);
    return tags[0]!;
  };
  /** 确认步骤 intent=publish 的发布按钮开标签（同上）。 */
  const publishButtonTag = (html: string): string => {
    const tags = html.match(/<button[^>]*value="publish"[^>]*>/g) ?? [];
    expect(tags).toHaveLength(1);
    return tags[0]!;
  };

  it("没绑付款方式（成员）：回填名义进入即提示「联系管理员」，提交按钮 disabled", () => {
    const html = renderNewJob(
      true,
      "en",
      { errors: {}, values: { onBehalfOf: ORG_ID } },
      { organizations: NO_PM_MEMBER },
      // 关掉「测试支付」提示（也是 warning Alert），「恰好一条」断言得出。
      false,
    );

    expect(alertTexts(html)).toEqual([
      {
        title:
          "This Organization doesn't have a payment method on file yet. Please contact an admin.",
        body: "Once a payment method is added, you can post under this Organization's name.",
      },
    ]);
    // 成员没有设置入口：页面不出现指向付款方式页的链接。
    expect(html).not.toContain("/payment-method");
    expect(reviewButtonTag(html)).toContain("disabled");
  });

  it("没绑付款方式（管理员）：提示带「Set up payment method」链接到该企业的付款方式页，提交按钮 disabled", () => {
    const html = renderNewJob(
      true,
      "en",
      { errors: {}, values: { onBehalfOf: ORG_ID } },
      { organizations: NO_PM_ADMIN },
      false,
    );

    const alerts = alertTexts(html);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.title).toBe("This Organization has no payment method yet");
    // 正文之外还带链接文字，alertTexts 拼在一起，按 contains 断言正文。
    expect(alerts[0]!.body).toContain(
      "Add a payment method to publish on its behalf.",
    );
    // 设置入口按元素断言：指向该企业付款方式页的链接恰好一条。
    const links =
      html.match(
        new RegExp(
          `<a[^>]*href="/requester/organizations/${ORG_ID}/payment-method"[^>]*>`,
          "g",
        ),
      ) ?? [];
    expect(links).toHaveLength(1);
    expect(html).toContain(">Set up payment method</a>");
    expect(reviewButtonTag(html)).toContain("disabled");
  });

  it("绑了付款方式：没有提示、提交按钮可用；默认（个人名义）进入也不提示", () => {
    const bound = [
      {
        id: ORG_ID,
        name: "Kiwi Plumbing Ltd",
        hasPaymentMethod: true,
        isAdmin: false,
      },
    ];
    const backfilled = renderNewJob(
      true,
      "en",
      { errors: {}, values: { onBehalfOf: ORG_ID } },
      { organizations: bound },
      false,
    );
    expect(alertTexts(backfilled)).toEqual([]);
    expect(reviewButtonTag(backfilled)).not.toContain("disabled");

    // 默认进入（没回填名义，选中个人名义）：列表里有没有绑付款方式的
    // 企业都不提示、不禁用——个人发布不受影响。
    const fresh = renderNewJob(
      true,
      "en",
      undefined,
      { organizations: NO_PM_MEMBER },
      false,
    );
    expect(alertTexts(fresh)).toEqual([]);
    expect(reviewButtonTag(fresh)).not.toContain("disabled");
  });

  it("确认步骤：名义企业没绑付款方式时发布按钮 disabled 并提示（成员文案）", () => {
    const html = renderNewJob(
      true,
      "en",
      { review: { ...review, onBehalfOf: ORG_ID } },
      { organizations: NO_PM_MEMBER },
      false,
    );

    expect(alertTexts(html).map((alert) => alert.title)).toContain(
      "This Organization doesn't have a payment method on file yet. Please contact an admin.",
    );
    expect(publishButtonTag(html)).toContain("disabled");
  });

  it("确认步骤：绑了付款方式时发布按钮可用、无付款方式相关提示", () => {
    const html = renderNewJob(
      true,
      "en",
      { review: { ...review, onBehalfOf: ORG_ID } },
      {
        organizations: [
          {
            id: ORG_ID,
            name: "Kiwi Plumbing Ltd",
            hasPaymentMethod: true,
            isAdmin: true,
          },
        ],
      },
      false,
    );

    // 确认步骤另有「低于建议区间」提示（review 夹具价格 30 < 50），这里
    // 只断言付款方式两套文案都不出现。
    const titles = alertTexts(html).map((alert) => alert.title);
    expect(titles).not.toContain("This Organization has no payment method yet");
    expect(titles).not.toContain(
      "This Organization doesn't have a payment method on file yet. Please contact an admin.",
    );
    expect(publishButtonTag(html)).not.toContain("disabled");
  });
});

// Organization 发布失败提示（#1435）：action 以 orgError / orgPaymentFailed
// 回主表单时，页头之下、主表单之上渲染恰好一条打断性 Alert（role="alert"，
// destructive 色调），标题与正文只取字典固定键——细节（付款方式 id、
// 网关的 declineCode / message）不在 actionData 里，页面也没有别的材料
// 可拼。主表单照常回填用户自己填的 values（含名义下拉的选中），hidden
// 令牌仍是 loader 本次下发的——提交上来的原令牌一个字都不回显（同
// #1433：回显只会被下一次提交原样带上）。
describe("/requester/jobs/new 渲染：Organization 发布失败提示（#1435）", () => {
  // 与 orgFailureData 回传的 values 形状一致（readPublishFormValues 的
  // PUBLISH_FIELDS）。提交令牌与 loader 夹具值故意不同，回显才断言得出。
  const SUBMITTED = {
    title: "Org failure keeps my input",
    description: "Still here",
    price: "120.00",
    date: "2027-01-15",
    start: "09:00",
    end: "11:00",
    categoryId: "plumbing",
    addressStreet: "12 Main Street",
    addressSuburb: "Mt Wellington",
    addressCity: "Auckland",
    addressPostcode: "1060",
    submissionToken: "0c1e3f5a-7b9d-4e2f-8a6c-1d3b5f7a9c2e",
    onBehalfOf: "7c2d4e6a-8b0c-4d2e-9a1b-3f5d7a9b1c3e",
  };

  /** orgFailureData 的回包形状 + values / 勾选通道一起渲染成静态标记。
   *  testPaymentMode 传 false（live 密钥）：「测试支付」提示也是 warning
   *  Alert（role="alert"），关掉它「恰好一条」才断言得出——org 的这条
   *  是页面上唯一的打断性提示。 */
  function renderWith(payload: object, lang: Lang = "en"): string {
    return renderNewJob(
      true,
      lang,
      {
        ...payload,
        values: SUBMITTED,
        requiredEquipment: [],
        requiredCredentials: [],
      },
      // onBehalfOf 在选择器列表里：回填后下拉应选中它（失败不丢名义）。
      {
        organizations: [
          { id: SUBMITTED.onBehalfOf, name: "Kiwi Plumbing Ltd" },
        ],
      },
      false,
    );
  }

  // [标签, 回包, title, body]；文案与字典逐字一致（en 是键源）。
  const CASES: [string, object, string, string][] = [
    [
      "orgError=forbidden（403）",
      { orgError: "forbidden" },
      "You don't have permission to post on behalf of this Organization",
      "Ask an admin of this Organization to authorize you, or post under your own name.",
    ],
    [
      "orgError=overLimit（400）",
      { orgError: "overLimit" },
      "This amount is over the Organization's per-job limit for you",
      "Post at a lower price, or ask an admin to raise your limit.",
    ],
    [
      "orgError=noPaymentMethod（409）",
      { orgError: "noPaymentMethod" },
      "This Organization doesn't have a payment method on file yet. Please contact an admin.",
      "Once a payment method is added, you can post under this Organization's name.",
    ],
    [
      "orgPaymentFailed（402）",
      { orgPaymentFailed: true },
      "This Job wasn't posted",
      "You can try again, or post under your own name.",
    ],
    [
      "paymentBusy（503）",
      { paymentBusy: true },
      "Payment service is busy",
      "Please try again in a moment. You have not been charged.",
    ],
  ];

  it.each(CASES)("%s：表单上方恰好一条 Alert，标题与正文取固定字典键", (_label, payload, title, body) => {
    const html = renderWith(payload);

    const alerts = alertTexts(html);
    expect(alerts).toEqual([{ title, body }]);
    // 位置：页头之下、主表单之上（在 <form 开标签之前）。
    expect(html.indexOf('role="alert"')).toBeLessThan(html.indexOf("<form"));
  });

  it.each(CASES)("%s：zh-CN 同一条 Alert，文案逐字对应", (_label, payload, _enTitle, _enBody) => {
    const alerts = alertTexts(renderWith(payload, "zh-CN"));
    const zh = ZH_TEXTS.get(_label);
    expect(zh).toBeDefined();
    expect(alerts).toEqual([{ title: zh![0], body: zh![1] }]);
  });

  // zh 文案（标题照票面原文）与 CASES 一一同键对应。
  const ZH_TEXTS = new Map<string, [string, string]>([
    [
      "orgError=forbidden（403）",
      [
        "你没有以这个企业名义发布的权限",
        "请联系这个企业的管理员，或改用个人名义发布。",
      ],
    ],
    [
      "orgError=overLimit（400）",
      [
        "超过企业给你的单张上限",
        "降低价格后再试，或请联系管理员上调你的上限。",
      ],
    ],
    [
      "orgError=noPaymentMethod（409）",
      [
        "这个企业还没有绑定付款方式，请联系管理员",
        "管理员绑定付款方式后，就能以这个企业的名义发布。",
      ],
    ],
    [
      "orgPaymentFailed（402）",
      [
        "这张工单没有发布成功",
        "你可以直接重试，或改用个人名义发布。",
      ],
    ],
    [
      "paymentBusy（503）",
      [
        "支付服务繁忙",
        "请稍后重试，本次未扣款。",
      ],
    ],
  ]);

  it("回填：values 进主表单、名义下拉仍选中、hidden 令牌是 loader 新令牌", () => {
    const html = renderWith({ orgError: "noPaymentMethod" });

    const title = html.match(/<input[^>]*name="title"[^>]*>/);
    expect(title).not.toBeNull();
    expect(title![0]).toContain(`value="${SUBMITTED.title}"`);
    const selected = html.match(/<option[^>]*selected[^>]*>/g) ?? [];
    expect(
      selected.some((tag) => tag.includes(SUBMITTED.onBehalfOf)),
    ).toBe(true);
    // 令牌：恰好一个 hidden，值是 loader 本次下发的；提交上来的原令牌
    // 一个字都不出现在页面里（不回显）。
    const tags = html.match(/<input[^>]*name="submissionToken"[^>]*>/g) ?? [];
    expect(tags).toHaveLength(1);
    expect(tags[0]).toContain(`value="${LOADER_DATA.submissionToken}"`);
    expect(html).not.toContain(SUBMITTED.submissionToken);
  });

  // 脏 actionData 防线（同 #226 的口径）：未知错误码 / 非 true 标志不渲染
  // alert，页面照常渲染表单。
  it("orgError 是未知值：不渲染 Alert，页面照常", () => {
    const html = renderWith({ orgError: "nonsense" });

    expect(alertTexts(html)).toEqual([]);
    expect(html).toContain('name="title"');
  });

  it("orgPaymentFailed 不是 true：不渲染 Alert，页面照常", () => {
    const html = renderWith({ orgPaymentFailed: "yes" });

    expect(alertTexts(html)).toEqual([]);
    expect(html).toContain('name="title"');
  });

  // #3415：限流（503）提示与 org 失败共用一个渲染块，回填与令牌口径
  // 相同——主表单照常回填，hidden 令牌是 loader 本次的新令牌（
  // shouldRevalidate 强制重跑换来的），提交上来的原令牌不回显。
  it("paymentBusy：表单上方恰好一条 Alert，回填与 hidden 令牌同 org 失败口径", () => {
    const html = renderWith({ paymentBusy: true });

    const alerts = alertTexts(html);
    expect(alerts).toEqual([
      {
        title: "Payment service is busy",
        body: "Please try again in a moment. You have not been charged.",
      },
    ]);
    expect(html.indexOf('role="alert"')).toBeLessThan(html.indexOf("<form"));
    const title = html.match(/<input[^>]*name="title"[^>]*>/);
    expect(title).not.toBeNull();
    expect(title![0]).toContain(`value="${SUBMITTED.title}"`);
    const tags = html.match(/<input[^>]*name="submissionToken"[^>]*>/g) ?? [];
    expect(tags).toHaveLength(1);
    expect(tags[0]).toContain(`value="${LOADER_DATA.submissionToken}"`);
    expect(html).not.toContain(SUBMITTED.submissionToken);
  });

  it("paymentBusy 不是 true：不渲染 Alert，页面照常", () => {
    const html = renderWith({ paymentBusy: "yes" });

    expect(alertTexts(html)).toEqual([]);
    expect(html).toContain('name="title"');
  });

  // #3309：409 的 noPaymentMethod 按提交人角色分两套——管理员换标题并带
  // 「去设置付款方式」入口；名义不在列表里（已不可用）时按成员文案、
  // 不给入口。
  it("orgError=noPaymentMethod（409）且提交人是管理员：换管理员文案，Alert 带「Set up payment method」入口", () => {
    const html = renderNewJob(
      true,
      "en",
      {
        orgError: "noPaymentMethod",
        values: SUBMITTED,
        requiredEquipment: [],
        requiredCredentials: [],
      },
      {
        organizations: [
          {
            id: SUBMITTED.onBehalfOf,
            name: "Kiwi Plumbing Ltd",
            hasPaymentMethod: false,
            isAdmin: true,
          },
        ],
      },
      false,
    );

    // 两条并存：页头下的 orgAlert + 名义卡里的提前提示（回填名义就是该
    // 组织），都是管理员文案，且都带设置入口。
    const alerts = alertTexts(html);
    expect(alerts).toHaveLength(2);
    for (const alert of alerts) {
      expect(alert.title).toBe("This Organization has no payment method yet");
      expect(alert.body).toContain(
        "Add a payment method to publish on its behalf.",
      );
    }
    expect(html).toContain(
      `href="/requester/organizations/${SUBMITTED.onBehalfOf}/payment-method"`,
    );
    expect(html).toContain(">Set up payment method</a>");
  });

  it("orgError=noPaymentMethod（409）且名义已不在列表里：按成员文案，不给设置入口", () => {
    const html = renderNewJob(
      true,
      "en",
      {
        orgError: "noPaymentMethod",
        values: SUBMITTED,
        requiredEquipment: [],
        requiredCredentials: [],
      },
      // 名义已不在可发布列表（如被移出）：找不到提交的名义。
      { organizations: [] },
      false,
    );

    // 两条提示并存（#2007 起的行为）：orgAlert + 名义已不可用。
    const titles = alertTexts(html).map((alert) => alert.title);
    expect(titles).toHaveLength(2);
    expect(titles).toContain(
      "This Organization doesn't have a payment method on file yet. Please contact an admin.",
    );
    expect(titles).toContain("You can no longer post under this Organization");
    // 成员不给设置入口。
    expect(html).not.toContain("/payment-method");
  });
});

// 照片（#2301）：确认步骤的文件控件与 Q5 提示；照片错误 400 回主表单
// 的回显。控件按属性断言（type / name / accept / multiple），提示文案
// 按元素断言（label 的 aria-describedby、text-destructive 的 <p>）。
describe("/requester/jobs/new 渲染：确认步骤照片与照片错误回显（#2301）", () => {
  /** 全页 <p> 的文本列表：按元素断言文案，不做全页子串匹配（#1101）；
   *  文本还原 HTML 转义（文案里可能带撇号等）。 */
  function paragraphTexts(html: string): string[] {
    return [
      ...html.matchAll(/<p(?:\s[^>]*)?>([^<]*)<\/p>/g),
    ].map((match) => unescapeEntities(match[1]!));
  }

  /** 错误文字（text-destructive 的 <p>）的文本列表。 */
  function destructiveTexts(html: string): string[] {
    return [
      ...html.matchAll(
        /<p class="[^"]*text-destructive[^"]*"(?:\s[^>]*)?>([^<]*)<\/p>/g,
      ),
    ].map((match) => unescapeEntities(match[1]!));
  }

  it("确认步骤：唯一的表单带 multipart/form-data，照片控件带 name / accept / multiple", () => {
    const html = renderNewJob(true, "en", { review });

    // 确认视图替换主表单：只有确认步骤这一个表单。
    const forms = formTags(html);
    expect(forms).toHaveLength(1);
    expect(forms[0]).toContain('method="post"');
    expect(forms[0]).toContain('encType="multipart/form-data"');

    // 恰好一个照片文件控件，accept 是精确的三个类型（不抄别处的 image/*）。
    const fileInputs = html.match(/<input[^>]*type="file"[^>]*>/g) ?? [];
    expect(fileInputs).toHaveLength(1);
    expect(fileInputs[0]).toContain('name="photos"');
    expect(fileInputs[0]).toContain('accept="image/jpeg,image/png,image/webp"');
    expect(fileInputs[0]).toContain(' multiple=""');
  });

  it("确认步骤（en）：照片控件 label 与 Q5 提示按元素渲染", () => {
    const html = renderNewJob(true, "en", { review });

    expect(
      unescapeEntities(
        descriptionByLabel(html, "Photos (optional, up to 5)") ?? "",
      ),
    ).toBe(
      "Don't photograph house numbers or anything else that could identify the exact address.",
    );
  });

  it("确认步骤（zh-CN）：照片控件 label 与 Q5 提示是中文", () => {
    const html = renderNewJob(true, "zh-CN", { review });

    expect(descriptionByLabel(html, "照片（选填，最多 5 张）")).toBe(
      "不要拍门牌等能定位到精确地址的内容。",
    );
  });

  it.each([
    {
      lang: "en" as Lang,
      cases: [
        { code: "photosInvalid", text: "This posting can't be submitted. Reload the page and try again." },
        { code: "tooManyPhotos", text: "Attach up to 5 photos." },
        { code: "photoTypeInvalid", text: "Photos must be JPEG, PNG or WebP." },
        { code: "photoEmpty", text: "This photo is empty." },
        { code: "photoTooLarge", text: "Each photo must be 10 MB or smaller." },
      ],
      retake: "Photos are attached at the review step — go to review and choose your photos again.",
    },
    {
      lang: "zh-CN" as Lang,
      cases: [
        { code: "photosInvalid", text: "这张工单暂时无法提交，请刷新页面后重试。" },
        { code: "tooManyPhotos", text: "最多附 5 张照片。" },
        { code: "photoTypeInvalid", text: "照片只支持 JPEG、PNG 或 WebP 格式。" },
        { code: "photoEmpty", text: "这张照片是空的。" },
        { code: "photoTooLarge", text: "单张照片不能超过 10 MB。" },
      ],
      retake: "照片在确认步骤选择——请回到确认步骤重新选择照片。",
    },
  ])(
    "主表单（$lang）：errors.photos 的五个码各自回显对应文案，且都带重选提示",
    ({ lang, cases, retake }) => {
      for (const { code, text } of cases) {
        const html = renderNewJob(true, lang, {
          errors: { photos: code },
          values: { date: "2027-01-10", start: "09:00" },
        });

        expect(destructiveTexts(html)).toEqual([text]);
        // 重选提示是普通帮助文字（muted-foreground），不在错误 <p> 里。
        expect(paragraphTexts(html)).toContain(retake);
        // 主表单在（不是确认视图）：还能继续走确认。
        expect(html).toContain('name="title"');
      }
    },
  );

  it("主表单：没有照片错误时不渲染照片错误与重选提示", () => {
    const html = renderNewJob(true, "en");

    expect(destructiveTexts(html)).toEqual([]);
    expect(paragraphTexts(html)).not.toContain(
      "Photos are attached at the review step — go to review and choose your photos again.",
    );
  });
});

// 价格提示（R5-12，#3021）：价格输入框下方的 help 提示写明 Service Fee
// 与 Payment Fee 都另计——下方合计卡已经把两项费用单列（#2993），提示
// 不再只提 Service Fee。按 Field 的 help 段落（id 后缀 -help）与 label
// 配对断言（写法同送货字段的格式提示）；旧文案整页不再出现。
describe("/requester/jobs/new 渲染：价格提示两项费用另计（R5-12，#3021）", () => {
  /** 按可见 label 文本找字段控件的 id（写法同送货字段的用例）。 */
  function fieldIdByLabel(html: string, label: string): string {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const id = html.match(
      new RegExp(`<label[^>]*for="([^"]+)"[^>]*>${escaped}</label>`),
    )?.[1];
    if (!id) throw new Error(`label not found in html: ${label}`);
    return id;
  }

  /** 价格字段的 help 段落内容：先按 label 找控件 id，再截取
   *  `<p id="{id}-help">` 到 `</p>`。找不到直接抛错。 */
  function priceHelpText(html: string, label: string): string {
    const id = fieldIdByLabel(html, label);
    const helpStart = html.indexOf(`<p id="${id}-help"`);
    expect(helpStart, "价格字段的 help 段落没渲染").toBeGreaterThanOrEqual(0);
    return html.slice(helpStart, html.indexOf("</p>", helpStart));
  }

  it("en：价格 help 写明 Service Fee 与 Payment Fee 都另计，旧文案不再出现", () => {
    const html = renderNewJob(true, "en", { errors: {} });

    expect(priceHelpText(html, "Job price")).toContain(
      "The worker receives this amount. The Service Fee and Payment Fee are charged on top.",
    );
    expect(html).not.toContain("The Service Fee is charged on top");
  });

  it("zh-CN：提示写明平台服务费与支付手续费都另计，旧文案不再出现", () => {
    const html = renderNewJob(true, "zh-CN", { errors: {} });

    expect(priceHelpText(html, "工单价格")).toContain(
      "工人拿到这笔金额，平台服务费和支付手续费在此之上另收。",
    );
    expect(html).not.toContain("平台服务费在此之上另收");
  });

  // 所选 Category 不收支付手续费（#3142 的 off 模式，快照 0/0）：提示
  // 不提支付手续费，回到只提平台服务费的写法。
  const OFF_CATEGORY = {
    categories: [
      {
        id: "plumbing",
        name: "Plumbing",
        serviceFeeRate: { bps: 500, fixed: 30 },
        paymentFeeRate: { bps: 0, fixed: 0 },
      },
    ],
  };

  it("en：所选 Category 不收支付手续费时提示不提 Payment Fee", () => {
    const html = renderNewJob(
      true,
      "en",
      { errors: {}, values: { categoryId: "plumbing", price: "150" } },
      OFF_CATEGORY,
    );

    expect(priceHelpText(html, "Job price")).toContain(
      "The worker receives this amount. The Service Fee is charged on top.",
    );
    expect(html).not.toContain("Payment Fee");
  });

  it("zh-CN：所选 Category 不收支付手续费时提示不提支付手续费", () => {
    const html = renderNewJob(
      true,
      "zh-CN",
      { errors: {}, values: { categoryId: "plumbing", price: "150" } },
      OFF_CATEGORY,
    );

    expect(priceHelpText(html, "工单价格")).toContain(
      "工人拿到这笔金额，平台服务费在此之上另收。",
    );
    expect(html).not.toContain("支付手续费");
  });
});

// 网络中断（#3133，R6 JOB-039）：提交中断后不跳错误页、内容保留、提示
// 可重试。node 环境没有 DOM（#52 决定），renderToStaticMarkup 只有一次
// 渲染：这里锁「单次渲染可观察」的两件事——中断结果本身能渲染（主表单
// + 提示，不 500）；「确认步骤中断后仍以原 review 渲染」依赖跨渲染记住
// 上一次结果的 state 转换，静态渲染跑不出来，在源码层锁住接线（写法同
// use-focus-first-error.test.tsx），浏览器里的完整行为由
// e2e/form-network-error-g3.spec.ts 用 page.route abort 锁。
describe("/requester/jobs/new 渲染：网络中断（#3133）", () => {
  /** <p role="alert"> 的文本（页面级网络提示；Alert 组件是 div，不混）。 */
  function pageAlertTexts(html: string): string[] {
    return Array.from(
      html.matchAll(/<p role="alert"[^>]*>([^<]*)</g),
      (match) => match[1]!,
    );
  }

  it.each([
    [
      "en",
      "Network connection lost. Please check your connection and try again.",
    ],
    ["zh-CN", "网络连接中断，请检查网络后重试"],
  ] as const)("第一步中断（%s）：主表单留在原地、loader 的令牌不变、提示出现", (lang, text) => {
    const html = renderNewJob(true, lang, { networkError: true });

    // 不跳错误页：整页正常渲染，主表单还在（Category 选择器、提交按钮）。
    //（按钮文案本地化，这里按 name 断言，不按文案。）
    expect(html).toContain('name="categoryId"');
    expect(html).toContain('name="intent"');
    // 网络提示恰好一个（role=alert 的 <p>），文案按语言。
    expect(pageAlertTexts(html)).toEqual([text]);
    // 主表单沿用 loader 下发的令牌：这一步还没建过单，重试用它是对的
    //（确认步骤的中断沿用 review 里的令牌，见源码层锁与 e2e）。
    expect(html).toContain(LOADER_DATA.submissionToken);
    // 确认步骤不在：中断结果没有 review，没有隐藏的 review 令牌。
    expect(html).not.toContain(review.submissionToken);
    // 提示紧贴「Confirm and pay」按钮之上（#3133 验收）：手机上按钮在长
    // 表单底部，提示放页头下会落在视口外，用户只觉得点了没反应。
    expect(html).toMatch(
      /data-testid="post-job-network-error"[^>]*>[^<]*<\/p><button[^>]*value="review"/,
    );
  });

  it("确认步骤中断仍渲染原确认步骤（源码层锁住跨渲染的接线）", () => {
    const source = readFileSync(
      new URL("./requester.jobs.new.tsx", import.meta.url),
      "utf8",
    );
    // displayedResult 的 render-phase 更新必须以「非中断结果」为条件：
    // 去掉 isNetworkErrorResult 守卫，中断结果会替换 review、主表单重挂载
    // 丢值（e2e 在浏览器里锁同一行为，这里保证单测也有红线）。
    expect(source).toContain(
      "if (displayedResult !== actionData && !isNetworkErrorResult(actionData))",
    );
    // 页面渲染读的是 formResult（来自 displayedResult），不是直接读
    // actionData——否则 review 还是会被中断结果顶掉。
    expect(source).toContain("const formResult = formResultOf(displayedResult);");
    // 提示插槽两处（确认步骤 + 主表单），同一 testid 互斥渲染。
    expect(source.split("post-job-network-error")).toHaveLength(3);
    // 确认步骤的提示在 ReviewStep 里、紧贴「Post at this price」按钮之上
    //（手机上按钮在页底，提示放页头下点完看不到，#3133 验收）。
    expect(source).toContain("networkError={networkError}");
    const reviewStep = source.slice(source.indexOf("function ReviewStep("));
    const alertAt = reviewStep.indexOf('data-testid="post-job-network-error"');
    const publishAt = reviewStep.indexOf('value="publish"');
    expect(alertAt).toBeGreaterThan(reviewStep.indexOf('name="photos"'));
    expect(alertAt).toBeGreaterThan(-1);
    expect(alertAt).toBeLessThan(publishAt);
  });
});
