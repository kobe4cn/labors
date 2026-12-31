// 网关外退款登记页渲染测试（#2094，#2196 改）：loader / action 契约在
// operator.jobs.$jobId.refunds.test.ts；这里只测组件把下发数据渲染成什么
// ——分录摘要按来源显示本地化标签（表格与确认框，中英文，不显示账本
// memo 原文）、提交进行中各行「登记退款」按钮禁用、按分录逐条退的提示、
// 空状态。写法照 operator.jobs.$jobId.render.test.tsx（createRoutesStub，
// loaderData 手造，渲染不碰库）；表格与确认框摘要是导出的展示组件，
// 直接 renderToStaticMarkup（仓库没有 jsdom，弹窗与提交要靠浏览器事件）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import {
  default as OperatorRefundRegistrationPage,
  FailedRefundsTable,
  OfflineTransferForm,
  OfflineTransfersSection,
  formErrorMessage,
  offlineTransferErrorMessage,
  offlineTransferFormErrors,
  RegistrationConfirmDetails,
  RegistrationFormSummary,
  registrationFormErrors,
  RegistrationTable,
  ShortfallConfirmDetails,
  VoidConfirmBody,
  VoidConfirmDetails,
  voidFormErrorMessage,
  voidFormErrors,
  type EntryRow,
  type FailedRefundRow,
  type OfflineTransferFormResult,
  type OfflineTransferRow,
} from "./operator.jobs.$jobId.refunds";
import { formatDateTime } from "../i18n/datetime";
import { t } from "../i18n";
import { buttonTagsByName, headingTagsByName, unescapeEntities } from "../test/markup";
import type { Lang } from "../i18n";

const ENTRIES: EntryRow[] = [
  {
    id: "entry-1",
    source: "jobPrice",
    amount: 10_000,
    at: "8 Dec, 8:00 pm",
    path: "original",
    registeredAmount: 0,
    remainingAmount: 10_000,
  },
  {
    id: "entry-2",
    source: "serviceFee",
    amount: 1_100,
    at: "8 Dec, 8:00 pm",
    path: "original",
    registeredAmount: 0,
    remainingAmount: 1_100,
  },
];

/** 拆分路径的分录（#2309）：已在 Top-up 上登记 52.80，剩 97.20。单独放，
 * 不并进 ENTRIES——那边的用例按「Job price 单元格恰好一个」断言。 */
const SPLIT_ENTRY: EntryRow = {
  id: "entry-3",
  source: "jobPrice",
  amount: 15_000,
  at: "9 Dec, 8:00 pm",
  path: "split",
  registeredAmount: 5_280,
  remainingAmount: 9_720,
};

/** 支付手续费分录（#2967）：单独放，不并进 ENTRIES——那边的用例按
 * 「Job price / Service Fee 单元格恰好一个」断言。 */
const PAYMENT_FEE_ENTRY: EntryRow = {
  id: "entry-4",
  source: "paymentFee",
  amount: 370,
  at: "8 Dec, 8:00 pm",
  path: "original",
  registeredAmount: 0,
  remainingAmount: 370,
};

// 失败的退款（#2371）：一条已满 24 小时（按钮可用）、一条未满（按钮禁用
// 且要显示可作废时刻）。voidableAt 定死时刻，期望的可作废时间串用同一个
// formatDateTime 现算，测试不自己拼日期格式。
const VOID_READY: FailedRefundRow = {
  ledgerEntryId: "entry-1",
  refundId: "re_void_ready1",
  amount: 5_000,
  at: "19 Dec, 8:00 pm",
  status: "failed",
  voidable: true,
  voidableAt: "2026-12-19T20:00:00.000Z",
  // SECURED 来源的普通退款：不挂登记表单（#3057）。
  guarantee: false,
};
const VOID_WAIT: FailedRefundRow = {
  ledgerEntryId: "entry-2",
  refundId: "re_void_wait_1",
  amount: 5_000,
  at: "19 Dec, 8:00 pm",
  status: "canceled",
  voidable: false,
  voidableAt: "2026-12-21T09:30:00.000Z",
  guarantee: false,
};
// Guarantee 赔付的失败行（#3057）：操作列在作废按钮下再挂「登记已线下
// 转账」表单。单独放，不并进 VOID_ROWS——那边的用例按「按钮恰好两个」
// 断言，Guarantee 行不合作废数量的口径。
const VOID_GUARANTEE: FailedRefundRow = {
  ledgerEntryId: "entry-g1",
  refundId: "re_guarantee1",
  amount: 12_000,
  at: "19 Dec, 9:00 pm",
  status: "failed",
  voidable: true,
  voidableAt: "2026-12-19T21:00:00.000Z",
  guarantee: true,
};
const VOID_GUARANTEE_SECOND: FailedRefundRow = {
  ...VOID_GUARANTEE,
  ledgerEntryId: "entry-g2",
  refundId: "re_guarantee2",
};
const VOID_ROWS: FailedRefundRow[] = [VOID_READY, VOID_WAIT];

// 一条线下转账登记（#3057）：展示用的完整行，表格用例直接传。
const OFFLINE_TRANSFER_ROW: OfflineTransferRow = {
  ledgerEntryId: "entry-g1",
  amount: 12_000,
  transferDate: "2026-12-01",
  bankReference: "GT-0001",
  note: "Paid via bank branch",
  operatorName: "Operator 1",
  at: formatDateTime(new Date("2026-12-08T08:00:00.000Z"), "en"),
};

const BASE = {
  lang: "en" as Lang,
  jobId: "job-1",
  jobTitle: "Move a fridge",
  entries: ENTRIES,
  // 失败的退款区块（#2371）：页面级用例默认空（空状态），带行的用例
  // 单独传 VOID_ROWS。
  failedRefunds: [] as FailedRefundRow[],
  // 线下转账登记区块（#3057）：页面级用例默认空，带登记的用例单独传。
  offlineTransfers: [] as OfflineTransferRow[],
  savedOfflineTransfer: false,
};

function render(overrides: Partial<typeof BASE> = {}): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.jobs.$jobId.refunds",
      path: "/operator/jobs/:jobId/refunds",
      Component: OperatorRefundRegistrationPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/jobs/job-1/refunds"]}
      hydrationData={{
        loaderData: {
          "routes/operator.jobs.$jobId.refunds": { ...BASE, ...overrides },
        },
      }}
    />,
  );
}

/** 文字正好等于 text 的 <td>：单元格内层去掉标签（#3672 起银行流水号 /
 * 备注列有 DataTable truncate 的 span，#1101 的教训：先定位再谈唯一）再
 * 反转义后与 text 精确比较，返回整段 <td> 标记（调用方只看条数）。 */
function cellTags(html: string, text: string): string[] {
  return [
    ...html.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g),
  ]
    .filter(
      (match) => unescapeEntities(match[1].replace(/<[^>]*>/g, "")) === text,
    )
    .map((match) => match[0]);
}

/** 表格里含 marker 文字的 <tr>（整行标记）。 */
function rowsContaining(html: string, marker: string): string[] {
  return (html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) ?? []).filter((row) =>
    row.includes(marker),
  );
}

// #3305 起双布局：同一批分录在表格（hidden md:block）与手机卡片
//（md:hidden）各渲染一次，整页 HTML 数元素会翻倍——按容器分别定位：
// 表格断言用 tablePartOf（卡片列表之前的段落），卡片断言用 cardListOf
//（列表不存在时断言失败，不会空过）。

/** 卡片列表（md:hidden）之前的整段 HTML（直接渲染 RegistrationTable 时
 * 即表格容器；整页渲染时还含提示区）。 */
function tablePartOf(html: string): string {
  return html.split('<ul class="flex flex-col gap-3 md:hidden">')[0]!;
}

/** md:hidden 卡片列表的内容；列表不存在时断言失败。 */
function cardListOf(html: string): string {
  const ul =
    /<ul class="flex flex-col gap-3 md:hidden">([\s\S]*?)<\/ul>/.exec(html);
  expect(ul, "md:hidden 卡片列表存在").not.toBeNull();
  return ul![1];
}

/** 整页里所有 md:hidden 卡片列表（待登记与失败退款各一份）删掉之后的
 *  剩余部分（#3340 起失败退款表也是双布局，页面级断言只数桌面那份）。 */
function desktopPartOf(html: string): string {
  return html.replace(/<ul class="flex flex-col gap-3 md:hidden">[\s\S]*?<\/ul>/g, "");
}

/** 文字等于 text 的 <dt> 个数。 */
function dtCount(html: string, text: string): number {
  return html.match(new RegExp(`<dt[^>]*>${text}</dt>`, "g"))?.length ?? 0;
}

/** <dt>label</dt> 紧跟的 <dd> 里的文字（去标签）。 */
function ddAfter(html: string, label: string): string | undefined {
  const match = new RegExp(
    `<dt[^>]*>${label}</dt><dd[^>]*>([\\s\\S]*?)</dd>`,
  ).exec(html);
  return match?.[1]!.replace(/<[^>]+>/g, "");
}

/** 页面顶部 info 提示（Alert tone="info" → role="status"）的正文。 */
function statusTexts(html: string): string[] {
  return [
    ...html.matchAll(
      /<div role="status"[^>]*>[\s\S]*?<div class="text-sm">(?:<p class="font-semibold">[\s\S]*?<\/p>)?<div>([\s\S]*?)<\/div>/g,
    ),
  ].map((match) => match[1]!);
}

/** 打断性提示（Alert tone="destructive" → role="alert"）各自的正文。 */
function alertTexts(html: string): string[] {
  return [
    ...html.matchAll(
      /<div role="alert"[^>]*>[\s\S]*?<div class="text-sm">(?:<p class="font-semibold">[\s\S]*?<\/p>)?<div>([\s\S]*?)<\/div>/g,
    ),
  ].map((match) => match[1]!);
}

/** 字段错误（Field 的 error → <p aria-live="polite">）各自的正文。 */
function fieldErrorTexts(html: string): string[] {
  return [
    ...html.matchAll(/<p\b[^>]*aria-live="polite"[^>]*>([\s\S]*?)<\/p>/g),
  ].map((match) => match[1]!);
}

describe("/operator/jobs/:jobId/refunds 渲染（#2094、#2196）", () => {
  it("en：表格摘要列按来源显示 Job price / Service Fee，表头不再是 Memo，金额与返回链接都在", () => {
    const html = render();
    expect(cellTags(html, "Job price")).toHaveLength(1);
    expect(cellTags(html, "Service Fee")).toHaveLength(1);
    expect(html.match(/<th[^>]*>Source<\/th>/)).toHaveLength(1);
    // 单元格已存在且唯一，整页再断言 memo 原文一处都不出现。
    expect(html).not.toContain("Refund Secured Amount");
    expect(html).not.toContain("Refund Service Fee");
    expect(html).toContain("$100.00");
    expect(html).toContain("$11.00");
    expect(html).toContain('href="/operator/jobs/job-1"');
    expect(html).toContain("Back to job");
  });

  it("zh-CN：表格摘要列按来源显示 工单价格 / 平台服务费，不显示账本 memo 原文", () => {
    const html = render({ lang: "zh-CN" });
    expect(cellTags(html, "工单价格")).toHaveLength(1);
    expect(cellTags(html, "平台服务费")).toHaveLength(1);
    expect(html.match(/<th[^>]*>来源<\/th>/)).toHaveLength(1);
    expect(html).not.toContain("Refund Secured Amount");
    expect(html).not.toContain("Refund Service Fee");
  });

  it("en：PAYMENT_FEE 分录的表格摘要列显示 Payment Fee，Job price / Service Fee 两行不受影响（#2967）", () => {
    const html = render({ entries: [...ENTRIES, PAYMENT_FEE_ENTRY] });
    expect(cellTags(html, "Payment Fee")).toHaveLength(1);
    expect(cellTags(html, "Job price")).toHaveLength(1);
    expect(cellTags(html, "Service Fee")).toHaveLength(1);
  });

  it("zh-CN：PAYMENT_FEE 分录的表格摘要列显示 支付手续费，工单价格 / 平台服务费两行不受影响（#2967）", () => {
    const html = render({
      lang: "zh-CN",
      entries: [...ENTRIES, PAYMENT_FEE_ENTRY],
    });
    expect(cellTags(html, "支付手续费")).toHaveLength(1);
    expect(cellTags(html, "工单价格")).toHaveLength(1);
    expect(cellTags(html, "平台服务费")).toHaveLength(1);
  });

  it("金额格不折行（#2992）：待登记与失败退款两表的金额内容都包在 whitespace-nowrap 的 span 里", () => {
    const html = render({
      entries: [...ENTRIES, PAYMENT_FEE_ENTRY],
      failedRefunds: VOID_ROWS,
    });
    // 右对齐的金额格共 5 处（待登记 3 行 + 失败退款 2 行），一律以 nowrap
    // span 开头（#814 同款：只包内容的 span，不给全站共用的 td 加类）。
    // span 被去掉时窄屏下金额会被表格布局挤压折行，这里变红。
    expect(
      html.match(/<td[^>]*text-right[^>]*><span class="whitespace-nowrap">/g),
    ).toHaveLength(5);
  });

  it("拆分分录金额格的 已登记 / 剩余 两行不折行（#2992）", () => {
    const html = render({ entries: [...ENTRIES, SPLIT_ENTRY] });
    // 表格金额格里的 SplitAmounts：拆分分录恰好两行（已登记 / 剩余）。
    // #3305 双布局后手机卡片里还有一份（见下一用例），按容器分别定位。
    expect(
      tablePartOf(html).match(
        /<div class="flex justify-end gap-2 whitespace-nowrap">/g,
      ),
    ).toHaveLength(2);
  });

  it("手机卡片列表：每张卡片显示来源、时间、金额与「登记退款」按钮，拆分分录带 已登记 / 剩余（#3305）", () => {
    const html = render({ entries: [...ENTRIES, SPLIT_ENTRY] });
    const cards = cardListOf(html);
    // 三张卡片各一个登记按钮，都可用。
    const buttons = buttonTagsByName(cards, "Register refund");
    expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      expect(button).not.toMatch(/<button\b[^>]*disabled/);
    }
    // 金额与表格同串（Money 按语言格式化），卡片里不折行。
    expect(cards).toContain("NZ$100.00");
    expect(cards).toContain("NZ$11.00");
    expect(cards).toContain("NZ$150.00");
    expect(
      cards.match(/<div class="flex justify-end gap-2 whitespace-nowrap">/g),
    ).toHaveLength(2);
    // 来源与时间都在卡片里（对照表格列）。
    expect(cards).toContain("Job price");
    expect(cards).toContain("Service Fee");
    expect(cards).toContain("8 Dec, 8:00 pm");
    expect(cards).toContain("9 Dec, 8:00 pm");
  });

  it("手机卡片列表：busy 时每张卡片的「登记退款」按钮都禁用（#2196、#3305）", () => {
    const html = renderToStaticMarkup(
      <RegistrationTable
        entries={[...ENTRIES, SPLIT_ENTRY]}
        lang="en"
        busy
        onSelect={() => {}}
      />,
    );
    const buttons = buttonTagsByName(cardListOf(html), "Register refund");
    expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      expect(button).toMatch(/<button\b[^>]*disabled/);
    }
  });

  it("PAYMENT_FEE 分录的确认框与表单摘要显示 Payment Fee（en）/ 支付手续费（zh-CN），不显示 memo 原文（#2967）", () => {
    const en = renderToStaticMarkup(
      <RegistrationConfirmDetails
        entry={PAYMENT_FEE_ENTRY}
        draft={{ refundId: "re_confirm_3", reason: "Refunded in Stripe" }}
        lang="en"
      />,
    );
    expect(en.match(/<dd[^>]*>Payment Fee<\/dd>/)).toHaveLength(1);
    expect(en).not.toContain("Refund Payment Fee");
    const zh = renderToStaticMarkup(
      <RegistrationFormSummary entry={PAYMENT_FEE_ENTRY} lang="zh-CN" />,
    );
    // 表单摘要容器存在且唯一（来源标签与金额都在），再断言标签正确。
    expect(
      zh.match(/<div class="flex items-baseline justify-between gap-4 text-sm">/g),
    ).toHaveLength(1);
    expect(zh).toContain("支付手续费");
    expect(zh).toContain("NZ$3.70");
  });

  it("en：确认框的分录一项显示 Job price，不显示 memo 原文", () => {
    const html = renderToStaticMarkup(
      <RegistrationConfirmDetails
        entry={ENTRIES[0]!}
        draft={{ refundId: "re_confirm_1", reason: "Refunded in Stripe" }}
        lang="en"
      />,
    );
    expect(html.match(/<dd[^>]*>Job price<\/dd>/)).toHaveLength(1);
    expect(html).not.toContain("Refund Secured Amount");
    // 其余三项照旧：金额、退款号、原因。
    expect(html).toContain("re_confirm_1");
    expect(html).toContain("Refunded in Stripe");
  });

  it("zh-CN：确认框的分录一项显示 平台服务费，不显示 memo 原文", () => {
    const html = renderToStaticMarkup(
      <RegistrationConfirmDetails
        entry={ENTRIES[1]!}
        draft={{ refundId: "re_confirm_2", reason: "Stripe 后台手工退" }}
        lang="zh-CN"
      />,
    );
    expect(html.match(/<dd[^>]*>平台服务费<\/dd>/)).toHaveLength(1);
    expect(html).not.toContain("Refund Service Fee");
  });

  // #2139：提示按分录分别退款；#2309：两种金额口径都讲清，不再笼统写
  // 「退款金额必须与分录完全相等」（只对原路径成立）。
  it("en：页面顶部提示分别讲原路径与拆分路径的应登口径", () => {
    const hints = statusTexts(render());
    expect(hints).toHaveLength(1);
    const hint = hints[0]!;
    // #2967：整单退款多一条支付手续费分录，提示不再写「两条」。
    expect(hint).toContain(
      "A full refund is recorded as up to three entries: one for the job price, one for the service fee, and one for the payment fee if the job was charged one.",
    );
    expect(hint).not.toContain("two entries");
    expect(hint).toContain("Refund each entry separately in the Stripe dashboard.");
    expect(hint).toContain(
      "A regular entry is refunded once on the first payment; the refund amount must not exceed the entry amount, and a smaller refund can be registered only after you confirm the shortfall, which will not be refunded automatically.",
    );
    expect(hint).toContain(
      "each refund must equal the smaller of the amount that payment could still refund at registration time and the entry&#x27;s remaining amount, so the payment you register first changes the amount owed on the next one.",
    );
    expect(hint).not.toContain("must equal the entry amount exactly");
  });

  it("zh-CN：页面顶部提示分别讲原路径与拆分路径的应登口径", () => {
    const hints = statusTexts(render({ lang: "zh-CN" }));
    expect(hints).toHaveLength(1);
    const hint = hints[0]!;
    // #2967：整单退款多一条支付手续费分录，提示不再写「两条」。
    expect(hint).toContain(
      "整单退款在账本里最多记三条分录：工单价格一条、平台服务费一条，收过支付手续费的再加支付手续费一条，请在 Stripe 后台按分录分别退款。",
    );
    expect(hint).not.toContain("两条分录");
    expect(hint).toContain("普通分录一次退在首次付款上，退款金额不能超过分录金额；比分录少时须先确认差额才能登记，差额不会再自动退。");
    expect(hint).not.toContain("完全相等");
    expect(hint).toContain(
      "每笔应等于登记时该笔付款还能退的金额与分录剩余金额中较小的那个，所以先登哪一笔会影响后一笔的应登金额。",
    );
    expect(hint).not.toContain("一条分录对应一笔退款");
  });

  it("en：拆分行的金额格显示已登记 / 剩余金额，原路径行不显示", () => {
    const html = render({ entries: [...ENTRIES, SPLIT_ENTRY] });
    const splitRows = rowsContaining(html, "NZ$150.00");
    expect(splitRows).toHaveLength(1);
    const splitRow = splitRows[0]!;
    expect(ddAfter(splitRow, "Registered")).toBe("NZ$52.80");
    expect(ddAfter(splitRow, "Remaining")).toBe("NZ$97.20");
    // 整张表只有拆分那一行有这两项（#3305 双布局后卡片里还有一份，
    // 数数限定在表格段落）。
    expect(dtCount(tablePartOf(html), "Registered")).toBe(1);
    expect(dtCount(tablePartOf(html), "Remaining")).toBe(1);
    const originalRows = rowsContaining(html, "NZ$100.00");
    expect(originalRows).toHaveLength(1);
    expect(dtCount(originalRows[0]!, "Registered")).toBe(0);
    expect(dtCount(originalRows[0]!, "Remaining")).toBe(0);
  });

  it("zh-CN：拆分行的金额格显示 已登记 / 剩余", () => {
    const html = render({ lang: "zh-CN", entries: [...ENTRIES, SPLIT_ENTRY] });
    const splitRows = rowsContaining(html, "NZ$150.00");
    expect(splitRows).toHaveLength(1);
    expect(ddAfter(splitRows[0]!, "已登记")).toBe("NZ$52.80");
    expect(ddAfter(splitRows[0]!, "剩余")).toBe("NZ$97.20");
    // #3305 双布局后卡片里还有一份，数数限定在表格段落。
    expect(dtCount(tablePartOf(html), "已登记")).toBe(1);
  });

  it("en：拆分分录的确认框显示已登记 / 剩余金额；原路径分录的确认框不显示", () => {
    const split = renderToStaticMarkup(
      <RegistrationConfirmDetails
        entry={SPLIT_ENTRY}
        draft={{ refundId: "re_split_1", reason: "Refunded in Stripe" }}
        lang="en"
      />,
    );
    expect(ddAfter(split, "Entry amount")).toBe("NZ$150.00");
    expect(ddAfter(split, "Registered")).toBe("NZ$52.80");
    expect(ddAfter(split, "Remaining")).toBe("NZ$97.20");

    const original = renderToStaticMarkup(
      <RegistrationConfirmDetails
        entry={ENTRIES[0]!}
        draft={{ refundId: "re_original_1", reason: "Refunded in Stripe" }}
        lang="en"
      />,
    );
    expect(dtCount(original, "Entry amount")).toBe(1);
    expect(dtCount(original, "Registered")).toBe(0);
    expect(dtCount(original, "Remaining")).toBe(0);
  });

  it("zh-CN：拆分分录的确认框显示 已登记 / 剩余", () => {
    const html = renderToStaticMarkup(
      <RegistrationConfirmDetails
        entry={SPLIT_ENTRY}
        draft={{ refundId: "re_split_2", reason: "Stripe 后台手工退" }}
        lang="zh-CN"
      />,
    );
    expect(ddAfter(html, "已登记")).toBe("NZ$52.80");
    expect(ddAfter(html, "剩余")).toBe("NZ$97.20");
  });

  // #2334（#2274）：差额确认第二步的信息——分录来源、分录金额、退款金额
  // 与差额按行显示（Money 组件，字典文案里不写死金额），再加一句「差额
  // 不会再自动退」的警告。文案明确写明差额不会再自动退（票面）。
  it("en：差额确认框按行显示分录 / 分录金额 / 退款金额 / 差额，警告整句在，不显示 memo 原文", () => {
    const html = renderToStaticMarkup(
      <ShortfallConfirmDetails
        entry={ENTRIES[0]!}
        refundAmount={9_900}
        shortfall={100}
        lang="en"
      />,
    );
    expect(html.match(/<dd[^>]*>Job price<\/dd>/)).toHaveLength(1);
    expect(ddAfter(html, "Entry amount")).toBe("NZ$100.00");
    expect(ddAfter(html, "Refund amount")).toBe("NZ$99.00");
    expect(ddAfter(html, "Shortfall")).toBe("NZ$1.00");
    expect(html).toContain(
      "The shortfall will not be refunded automatically.",
    );
    expect(html).not.toContain("Refund Secured Amount");
  });

  it("zh-CN：差额确认框按行显示 工单价格 / 分录金额 / 退款金额 / 差额，警告整句在", () => {
    const html = renderToStaticMarkup(
      <ShortfallConfirmDetails
        entry={ENTRIES[0]!}
        refundAmount={9_900}
        shortfall={100}
        lang="zh-CN"
      />,
    );
    expect(html.match(/<dd[^>]*>工单价格<\/dd>/)).toHaveLength(1);
    expect(ddAfter(html, "分录金额")).toBe("NZ$100.00");
    expect(ddAfter(html, "退款金额")).toBe("NZ$99.00");
    expect(ddAfter(html, "差额")).toBe("NZ$1.00");
    expect(html).toContain("差额不会再自动退。");
  });

  // #2309：core 的 amountMismatch 只有 code，页面按所选分录的 path 选文案。
  it("amountMismatch：拆分分录用拆分口径的文案，原路径为「不能超过分录金额」（en / zh-CN）", () => {
    expect(formErrorMessage("en", "amountMismatch", "split")).toBe(
      "For a split entry, each refund must equal the smaller of the amount that payment could still refund at registration time and the entry's remaining amount. Check the refund against that amount.",
    );
    expect(formErrorMessage("en", "amountMismatch", "original")).toBe(
      "The refund amount must not exceed the selected entry amount.",
    );
    expect(formErrorMessage("zh-CN", "amountMismatch", "split")).toBe(
      "拆分登记的分录，每笔退款应等于登记时该笔付款还能退的金额与分录剩余金额中较小的那个，请按这个金额核对。",
    );
    expect(formErrorMessage("zh-CN", "amountMismatch", "original")).toBe(
      "退款金额不能超过所选分录的金额。",
    );
  });

  // #2320：文案按所选分录 path 选这件事之前只有 e2e 抓得到，补组件层
  // 断言（比对完整固定文案，不用 toContain）。amountMismatch 实际返回
  // 时挂在退款号字段下。
  it("registrationFormErrors：amountMismatch 挂在退款号字段下，path=split 时退款号错误是拆分口径的完整文案（en / zh-CN）", () => {
    const en = registrationFormErrors(
      { error: "amountMismatch", field: "refundId" },
      "split",
      "en",
    );
    expect(en.refundIdError).toBe(
      "For a split entry, each refund must equal the smaller of the amount that payment could still refund at registration time and the entry's remaining amount. Check the refund against that amount.",
    );
    expect(en.reasonError).toBeUndefined();
    expect(en.formError).toBeUndefined();
    const zh = registrationFormErrors(
      { error: "amountMismatch", field: "refundId" },
      "split",
      "zh-CN",
    );
    expect(zh.refundIdError).toBe(
      "拆分登记的分录，每笔退款应等于登记时该笔付款还能退的金额与分录剩余金额中较小的那个，请按这个金额核对。",
    );
  });

  it("registrationFormErrors：同一个 amountMismatch 结果，path=original 时退款号错误是原路径的完整文案（en / zh-CN）", () => {
    const en = registrationFormErrors(
      { error: "amountMismatch", field: "refundId" },
      "original",
      "en",
    );
    expect(en.refundIdError).toBe(
      "The refund amount must not exceed the selected entry amount.",
    );
    expect(en.reasonError).toBeUndefined();
    expect(en.formError).toBeUndefined();
    const zh = registrationFormErrors(
      { error: "amountMismatch", field: "refundId" },
      "original",
      "zh-CN",
    );
    expect(zh.refundIdError).toBe("退款金额不能超过所选分录的金额。");
  });

  // #2334：待确认结果不是错误——registrationFormErrors 收到它时返回全
  // 空错误，页面流程改走差额确认框，不落任何错误文案。
  it("registrationFormErrors：pendingShortfall 的待确认结果返回全空错误（en / zh-CN）", () => {
    for (const lang of ["en", "zh-CN"] as const) {
      const errors = registrationFormErrors(
        { pendingShortfall: true, refundAmount: 9_900, shortfall: 100 },
        "original",
        lang,
      );
      expect(errors.refundIdError).toBeUndefined();
      expect(errors.reasonError).toBeUndefined();
      expect(errors.formError).toBeUndefined();
    }
  });

  // #2320：表单摘要的已登记 / 剩余金额按所选分录 path 选择，补组件层
  // 断言（之前只有 e2e 抓得到）。
  it("RegistrationFormSummary：拆分分录显示已登记 / 剩余各恰好 1 个，金额正确（en / zh-CN）", () => {
    const en = renderToStaticMarkup(
      <RegistrationFormSummary entry={SPLIT_ENTRY} lang="en" />,
    );
    expect(dtCount(en, "Registered")).toBe(1);
    expect(dtCount(en, "Remaining")).toBe(1);
    expect(ddAfter(en, "Registered")).toBe("NZ$52.80");
    expect(ddAfter(en, "Remaining")).toBe("NZ$97.20");
    const zh = renderToStaticMarkup(
      <RegistrationFormSummary entry={SPLIT_ENTRY} lang="zh-CN" />,
    );
    expect(dtCount(zh, "已登记")).toBe(1);
    expect(dtCount(zh, "剩余")).toBe(1);
    expect(ddAfter(zh, "已登记")).toBe("NZ$52.80");
    expect(ddAfter(zh, "剩余")).toBe("NZ$97.20");
  });

  it("RegistrationFormSummary：原路径分录的摘要存在且唯一，但没有已登记 / 剩余", () => {
    const html = renderToStaticMarkup(
      <RegistrationFormSummary entry={ENTRIES[0]!} lang="en" />,
    );
    // 摘要容器存在且唯一（来源标签与金额都在），否定断言才不是空过。
    expect(html.match(/<div class="flex items-baseline justify-between gap-4 text-sm">/g))
      .toHaveLength(1);
    expect(html).toContain("Job price");
    expect(html).toContain("$100.00");
    expect(dtCount(html, "Registered")).toBe(0);
    expect(dtCount(html, "Remaining")).toBe(0);
  });

  it("busy=true：表格与手机卡片里的每个「登记退款」按钮都禁用（#2196、#3305）", () => {
    const html = renderToStaticMarkup(
      <RegistrationTable
        entries={ENTRIES}
        lang="en"
        busy
        onSelect={() => {}}
      />,
    );
    // #3305 双布局：同一批按钮在表格与卡片各渲染一次，按容器分别定位。
    for (const part of [tablePartOf(html), cardListOf(html)]) {
      const buttons = buttonTagsByName(part, "Register refund");
      expect(buttons).toHaveLength(2);
      for (const button of buttons) {
        expect(button).toMatch(/<button\b[^>]*disabled/);
      }
    }
  });

  it("busy=false：表格与手机卡片的行按钮都可用", () => {
    const html = renderToStaticMarkup(
      <RegistrationTable
        entries={ENTRIES}
        lang="en"
        busy={false}
        onSelect={() => {}}
      />,
    );
    for (const part of [tablePartOf(html), cardListOf(html)]) {
      const buttons = buttonTagsByName(part, "Register refund");
      expect(buttons).toHaveLength(2);
      for (const button of buttons) {
        expect(button).not.toMatch(/<button\b[^>]*disabled/);
      }
    }
  });

  it("没有待登记分录：空状态，也没有行按钮", () => {
    const html = render({ entries: [] });
    expect(html).toContain("No refund entries to register");
    expect(buttonTagsByName(html, "Register refund")).toHaveLength(0);
    expect(html).not.toContain("Refund Secured Amount");
  });

  // #2320：空状态不再说「每条分录都已有网关记录」——拆分登记的分录是
  // 登满才算完，两种口径下都成立的说法是「已登记完」。
  it("空状态说明按拆分口径改准：已登记完，不再说都已有网关记录（en / zh-CN）", () => {
    const en = render({ entries: [] });
    expect(en).toContain(
      "Every refund entry of this job has been registered in full.",
    );
    expect(en).not.toContain("already has a gateway record");
    const zh = render({ lang: "zh-CN", entries: [] });
    expect(zh).toContain("本工单的每条退款分录都已登记完。");
    expect(zh).not.toContain("都已有网关记录");
  });

  // #2320：paymentNotOfJob / entryNotRegistrable 不再只对原路径成立
  // （拆分路径可登在已生效的补付上；拆分分录登满也算不可登），比对完整
  // 固定文案。
  it("paymentNotOfJob 与 entryNotRegistrable 的文案按拆分路径口径（en / zh-CN 完整文案）", () => {
    expect(formErrorMessage("en", "paymentNotOfJob", "original")).toBe(
      "This refund is not on a payment this entry can be registered against: a regular entry registers on the job's first payment, a split entry on the first payment or a top-up that has taken effect.",
    );
    expect(formErrorMessage("zh-CN", "paymentNotOfJob", "original")).toBe(
      "这笔退款不在本分录可登记的收款上：普通分录登在本工单的首次付款上，拆分登记的分录登在首次付款或已生效的补付上。",
    );
    expect(formErrorMessage("en", "entryNotRegistrable", "split")).toBe(
      "This entry already has a gateway record, has already been registered in full, or no longer exists. Refresh the list.",
    );
    expect(formErrorMessage("zh-CN", "entryNotRegistrable", "split")).toBe(
      "这条分录已有网关记录、已登记完或已不存在。请刷新列表。",
    );
  });
});

describe("/operator/jobs/:jobId/refunds 渲染：失败的退款区块（#2371）", () => {
  it("en：表头按元素齐（时间 / 退款号 / 金额 / 状态 / 操作），行显示退款号与网关状态；可作废行的按钮可用且不显示时刻", () => {
    const html = renderToStaticMarkup(
      <FailedRefundsTable
        rows={VOID_ROWS}
        lang="en"
        busy={false}
        onVoid={() => {}}
        jobId="job-1"
        offlineTransfer={undefined}
      />,
    );
    // 表头逐个按元素断言（不是整页 contains：漏了一列要能失败）。
    expect(html.match(/<th[^>]*>Recorded at<\/th>/)).toHaveLength(1);
    expect(html.match(/<th[^>]*>Refund id<\/th>/)).toHaveLength(1);
    expect(html.match(/<th[^>]*>Amount<\/th>/)).toHaveLength(1);
    expect(html.match(/<th[^>]*>Status<\/th>/)).toHaveLength(1);
    expect(html.match(/<th[^>]*>Actions<\/th>/)).toHaveLength(1);
    // 行内容：退款号、状态、金额。
    expect(cellTags(html, "re_void_ready1")).toHaveLength(1);
    expect(cellTags(html, "re_void_wait_1")).toHaveLength(1);
    expect(cellTags(html, "Failed")).toHaveLength(1);
    expect(cellTags(html, "Canceled")).toHaveLength(1);
    expect(html).toContain("NZ$50.00");
    // 两条行按钮：可作废的那条可用；未满 24 小时的禁用且带可作废时刻。
    // #3340 起双布局，按钮在桌面表格与手机卡片各渲染一份，表格侧按容器
    // 定位（手机卡片侧的断言在下面的用例里）。
    const buttons = buttonTagsByName(tablePartOf(html), "Void and re-dispatch");
    expect(buttons).toHaveLength(2);
    const readyRows = rowsContaining(html, "re_void_ready1");
    expect(readyRows).toHaveLength(1);
    expect(readyRows[0]!.match(/<button\b[^>]*disabled/g)).toBeNull();
    expect(readyRows[0]!).not.toContain("less than 24 hours ago");
    const waitRows = rowsContaining(html, "re_void_wait_1");
    expect(waitRows).toHaveLength(1);
    expect(waitRows[0]!.match(/<button\b[^>]*disabled/)).toHaveLength(1);
    expect(waitRows[0]!).toContain(
      "The refund was issued less than 24 hours ago.",
    );
    expect(waitRows[0]!).toContain(
      `It can be voided after ${formatDateTime(new Date(VOID_WAIT.voidableAt), "en")}.`,
    );
  });

  it("zh-CN：表头与行内容按中文显示，未满 24 小时的行写明可作废时刻", () => {
    const html = renderToStaticMarkup(
      <FailedRefundsTable
        rows={VOID_ROWS}
        lang="zh-CN"
        busy={false}
        onVoid={() => {}}
        jobId="job-1"
        offlineTransfer={undefined}
      />,
    );
    expect(html.match(/<th[^>]*>记账时间<\/th>/)).toHaveLength(1);
    expect(html.match(/<th[^>]*>退款号<\/th>/)).toHaveLength(1);
    expect(html.match(/<th[^>]*>金额<\/th>/)).toHaveLength(1);
    expect(html.match(/<th[^>]*>状态<\/th>/)).toHaveLength(1);
    expect(html.match(/<th[^>]*>操作<\/th>/)).toHaveLength(1);
    expect(cellTags(html, "失败")).toHaveLength(1);
    expect(cellTags(html, "已取消")).toHaveLength(1);
    const buttons = buttonTagsByName(tablePartOf(html), "作废并重新派发");
    expect(buttons).toHaveLength(2);
    const readyRows = rowsContaining(html, "re_void_ready1");
    expect(readyRows[0]!.match(/<button\b[^>]*disabled/g)).toBeNull();
    const waitRows = rowsContaining(html, "re_void_wait_1");
    expect(waitRows[0]!.match(/<button\b[^>]*disabled/)).toHaveLength(1);
    expect(waitRows[0]!).toContain("退款发出还不到 24 小时，");
    expect(waitRows[0]!).toContain(
      `${formatDateTime(new Date(VOID_WAIT.voidableAt), "zh-CN")} 后可作废。`,
    );
  });

  it("busy=true：作废提交进行中，每行的「作废并重新派发」按钮都禁用", () => {
    const html = renderToStaticMarkup(
      <FailedRefundsTable
        rows={VOID_ROWS}
        lang="en"
        busy
        onVoid={() => {}}
        jobId="job-1"
        offlineTransfer={undefined}
      />,
    );
    // #3340 起双布局：表格与手机卡片各渲染一份，两边各恰好两个、全部禁用。
    for (const part of [tablePartOf(html), cardListOf(html)]) {
      const buttons = buttonTagsByName(part, "Void and re-dispatch");
      expect(buttons).toHaveLength(2);
      for (const button of buttons) {
        expect(button).toMatch(/<button\b[^>]*disabled/);
      }
    }
  });

  it("手机卡片（#3340）：金额、状态、退款号都在；可作废卡按钮可用不带时刻，未满 24 小时卡禁用并写明可作废时刻", () => {
    const html = renderToStaticMarkup(
      <FailedRefundsTable
        rows={VOID_ROWS}
        lang="en"
        busy={false}
        onVoid={() => {}}
        jobId="job-1"
        offlineTransfer={undefined}
      />,
    );
    // 表格五列的字段都进卡片：卡片按 <li> 切开（列表以 <li> 开头，切开
    // 不会带出空首段），逐张断言。
    const cards = cardListOf(html)
      .split(/(?=<li>)/)
      .filter((card) => card.startsWith("<li>"));
    expect(cards).toHaveLength(2);
    const readyCard = cards.find((card) => card.includes("re_void_ready1"));
    const waitCard = cards.find((card) => card.includes("re_void_wait_1"));
    expect(readyCard).toBeDefined();
    expect(waitCard).toBeDefined();
    for (const card of [readyCard!, waitCard!]) {
      // 时间与金额都在卡上（金额整串不折行）。
      expect(card).toContain("19 Dec, 8:00 pm");
      expect(card).toContain("NZ$50.00");
      // 标签 / 值 两行：金额、网关状态。
      expect(dtCount(card, "Amount")).toBe(1);
      expect(ddAfter(card, "Amount")).toBe("NZ$50.00");
      expect(dtCount(card, "Status")).toBe(1);
    }
    expect(ddAfter(readyCard!, "Status")).toBe("Failed");
    expect(ddAfter(waitCard!, "Status")).toBe("Canceled");
    // 可作废卡：按钮可用、卡片按钮整行宽（mt-3 w-full），没有时刻提示。
    const readyButtons = buttonTagsByName(readyCard!, "Void and re-dispatch");
    expect(readyButtons).toHaveLength(1);
    expect(readyButtons[0]!.match(/<button\b[^>]*disabled/g)).toBeNull();
    // 卡片里的按钮整行宽（mt-3 w-full；Button 把 className 拼在基础类名后）。
    expect(readyButtons[0]!).toMatch(/class="[^"]*\bmt-3 w-full\b/);
    expect(readyCard!).not.toContain("less than 24 hours ago");
    // 未满 24 小时卡：按钮禁用、写明可作废时刻（{time} 已替换）。
    const waitButtons = buttonTagsByName(waitCard!, "Void and re-dispatch");
    expect(waitButtons).toHaveLength(1);
    expect(waitButtons[0]!).toMatch(/<button\b[^>]*disabled/);
    expect(waitCard!).toContain(
      "The refund was issued less than 24 hours ago.",
    );
    expect(waitCard!).toContain(
      `It can be voided after ${formatDateTime(new Date(VOID_WAIT.voidableAt), "en")}.`,
    );
  });

  it("手机卡片（#3340）：退款号是无断点长串，span 带 break-all 可折行，不压住右侧时间", () => {
    // 真实 Stripe 退款号（re_ 加一长串字母数字、无连字符）在 393 宽放不下
    // 一行：没有断行点又不折行时会溢出压住 shrink-0 的时间。
    const longId = "re_3QxYzAbCdEfGhIjK1LmNoPqR";
    const html = renderToStaticMarkup(
      <FailedRefundsTable
        rows={[{ ...VOID_ROWS[0]!, refundId: longId }]}
        lang="en"
        busy={false}
        onVoid={() => {}}
        jobId="job-1"
        offlineTransfer={undefined}
      />,
    );
    const card = cardListOf(html);
    const span = card.match(
      new RegExp(`<span class="([^"]*)">${longId}</span>`),
    );
    expect(span).not.toBeNull();
    const classes = span![1]!.split(/\s+/);
    expect(classes).toContain("min-w-0");
    expect(classes).toContain("break-all");
    // 不截断：退款号要整串可读。
    expect(classes).not.toContain("truncate");
  });

  it("手机卡片（#3340）：zh-CN 标签与状态、可作废时刻按中文显示", () => {
    const html = renderToStaticMarkup(
      <FailedRefundsTable
        rows={VOID_ROWS}
        lang="zh-CN"
        busy={false}
        onVoid={() => {}}
        jobId="job-1"
        offlineTransfer={undefined}
      />,
    );
    const cards = cardListOf(html)
      .split(/(?=<li>)/)
      .filter((card) => card.startsWith("<li>"));
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(dtCount(card, "金额")).toBe(1);
      expect(ddAfter(card, "金额")).toBe("NZ$50.00");
      expect(dtCount(card, "状态")).toBe(1);
      expect(buttonTagsByName(card, "作废并重新派发")).toHaveLength(1);
    }
    const readyCard = cards.find((card) => card.includes("re_void_ready1"));
    const waitCard = cards.find((card) => card.includes("re_void_wait_1"));
    expect(ddAfter(readyCard!, "状态")).toBe("失败");
    expect(ddAfter(waitCard!, "状态")).toBe("已取消");
    expect(waitCard!).toContain(
      `${formatDateTime(new Date(VOID_WAIT.voidableAt), "zh-CN")} 后可作废。`,
    );
  });

  it("en / zh-CN：作废确认框的 dl 显示金额、退款号与网关状态", () => {
    const en = renderToStaticMarkup(
      <VoidConfirmDetails target={VOID_READY} lang="en" />,
    );
    expect(dtCount(en, "Entry amount")).toBe(1);
    expect(ddAfter(en, "Entry amount")).toBe("NZ$50.00");
    expect(dtCount(en, "Refund id")).toBe(1);
    expect(ddAfter(en, "Refund id")).toBe("re_void_ready1");
    expect(dtCount(en, "Gateway status")).toBe(1);
    expect(ddAfter(en, "Gateway status")).toBe("Failed");

    const zh = renderToStaticMarkup(
      <VoidConfirmDetails target={VOID_WAIT} lang="zh-CN" />,
    );
    expect(dtCount(zh, "分录金额")).toBe(1);
    expect(ddAfter(zh, "分录金额")).toBe("NZ$50.00");
    expect(dtCount(zh, "退款号")).toBe(1);
    expect(ddAfter(zh, "退款号")).toBe("re_void_wait_1");
    expect(dtCount(zh, "网关状态")).toBe(1);
    expect(ddAfter(zh, "网关状态")).toBe("已取消");
  });

  it.each([
    [
      "en",
      "Reason",
      "This entry has an unrefunded shortfall record; it will not be refunded again after voiding. Please handle it manually according to the runbook.",
    ],
    [
      "zh-CN",
      "原因",
      "这条分录有未退差额记录，作废后不会重新退款，请按 runbook 人工处理。",
    ],
  ] as const)(
    "%s：hasShortfall 在作废确认框里显示为表单级 Alert，完整文案，不落在原因字段下",
    (lang, reasonLabel, message) => {
      const { formError, reasonError } = voidFormErrors(
        { intent: "void", error: "hasShortfall" },
        lang,
      );
      const html = renderToStaticMarkup(
        <VoidConfirmBody
          target={VOID_READY}
          lang={lang}
          formError={formError}
          reasonError={reasonError}
          submitting={false}
        />,
      );
      expect(alertTexts(html)).toEqual([message]);
      // 原因字段确实渲染出来了，再断言它下面没有错误（否定断言先定位）。
      expect(html.match(new RegExp(`<label[^>]*>${reasonLabel}</label>`, "g"))).toHaveLength(1);
      expect(fieldErrorTexts(html)).toEqual([]);
      expect(html.split(message).length - 1).toBe(1);
    },
  );

  it("作废错误码到固定文案：en / zh-CN 完整文案（含 hasShortfall 讲明按 runbook 人工处理）", () => {
    expect(voidFormErrorMessage("en", "unconfirmed")).toBe(
      "Confirm the void before submitting.",
    );
    expect(voidFormErrorMessage("en", "invalidInput")).toBe(
      "Invalid request. Refresh and try again.",
    );
    expect(voidFormErrorMessage("en", "refundNotVoidable")).toBe(
      "This refund can no longer be voided. Refresh the list.",
    );
    const enShortfall = voidFormErrorMessage("en", "hasShortfall");
    expect(enShortfall).toContain("unrefunded shortfall record");
    expect(enShortfall).toContain("runbook");
    expect(voidFormErrorMessage("en", "noRefundEvent")).toBe(
      "No gateway event exists for this refund. Refresh the list.",
    );
    expect(voidFormErrorMessage("en", "refundNotFailed")).toBe(
      "This refund is no longer failed or canceled. Refresh the list.",
    );
    expect(voidFormErrorMessage("en", "tooEarly")).toBe(
      "The refund was issued less than 24 hours ago. It can be voided 24 hours after it was issued.",
    );
    expect(voidFormErrorMessage("en", "alreadyVoided")).toBe(
      "This refund has already been voided.",
    );
    // core 的 invalidReason 与路由层 parseStrictText 的三类原因错误共用
    // 登记页的原因文案。
    expect(voidFormErrorMessage("en", "invalidReason")).toBe(
      "A reason is required.",
    );
    expect(voidFormErrorMessage("en", "required")).toBe(
      "A reason is required.",
    );
    expect(voidFormErrorMessage("en", "invalidCharacters")).toBe(
      "The reason contains characters that are not allowed.",
    );
    expect(voidFormErrorMessage("en", "tooLong")).toBe(
      "The reason is too long.",
    );

    expect(voidFormErrorMessage("zh-CN", "unconfirmed")).toBe(
      "请先确认作废再提交。",
    );
    expect(voidFormErrorMessage("zh-CN", "invalidInput")).toBe(
      "请求不合法。请刷新后重试。",
    );
    expect(voidFormErrorMessage("zh-CN", "refundNotVoidable")).toBe(
      "这笔退款现在不能作废了。请刷新列表。",
    );
    expect(voidFormErrorMessage("zh-CN", "hasShortfall")).toBe(
      "这条分录有未退差额记录，作废后不会重新退款，请按 runbook 人工处理。",
    );
    expect(voidFormErrorMessage("zh-CN", "noRefundEvent")).toBe(
      "查不到这笔退款的网关事件。请刷新列表。",
    );
    expect(voidFormErrorMessage("zh-CN", "refundNotFailed")).toBe(
      "这笔退款已不是失败或已取消状态。请刷新列表。",
    );
    expect(voidFormErrorMessage("zh-CN", "tooEarly")).toBe(
      "退款发出还不到 24 小时，满 24 小时后才能作废。",
    );
    expect(voidFormErrorMessage("zh-CN", "alreadyVoided")).toBe(
      "这笔退款已经作废过了。",
    );
    expect(voidFormErrorMessage("zh-CN", "invalidReason")).toBe(
      "必须填写原因。",
    );
    expect(voidFormErrorMessage("zh-CN", "required")).toBe("必须填写原因。");
    expect(voidFormErrorMessage("zh-CN", "invalidCharacters")).toBe(
      "原因包含不允许的字符。",
    );
    expect(voidFormErrorMessage("zh-CN", "tooLong")).toBe("原因太长了。");
    // 作废成功的提示文案（提交成功后区块顶部的 success Alert）。
    expect(t("en", "operator.refundRegistration.failed.success")).toBe(
      "Voided. The next dispatch round will refund it again.",
    );
    expect(t("zh-CN", "operator.refundRegistration.failed.success")).toBe(
      "已作废，下一轮派发会重新退款。",
    );
  });

  it("空状态不放进表格（#3451）：空表时不渲染 <table>，空态文案恰好一次（en / zh-CN）", () => {
    const en = renderToStaticMarkup(
      <FailedRefundsTable
        rows={[]}
        lang="en"
        busy={false}
        onVoid={() => {}}
        jobId="job-1"
        offlineTransfer={undefined}
      />,
    );
    expect(en.match(/No failed refunds/g)).toHaveLength(1);
    expect(en).not.toContain("<table");
    expect(en).not.toContain("overflow-auto");
    const zh = renderToStaticMarkup(
      <FailedRefundsTable
        rows={[]}
        lang="zh-CN"
        busy={false}
        onVoid={() => {}}
        jobId="job-1"
        offlineTransfer={undefined}
      />,
    );
    expect(zh.match(/没有失败的退款/g)).toHaveLength(1);
    expect(zh).not.toContain("<table");
    expect(zh).not.toContain("overflow-auto");
  });

  it("页面级 en：区块标题与空状态在，没有失败的退款时没有行按钮", () => {
    const html = render();
    expect(html).toContain("Failed refunds");
    expect(html).toContain("No failed refunds");
    expect(buttonTagsByName(html, "Void and re-dispatch")).toHaveLength(0);
  });

  it("页面级 en / zh-CN：带行时区块显示行与按钮，标题按语言显示", () => {
    const en = render({ failedRefunds: VOID_ROWS });
    expect(headingTagsByName(en, 2, "Failed refunds")).toHaveLength(1);
    // #3340 起失败退款表也是双布局，页面级只数桌面那份（手机卡片侧的
    // 断言在失败退款卡片的用例里）。
    expect(buttonTagsByName(desktopPartOf(en), "Void and re-dispatch")).toHaveLength(2);
    const zh = render({ lang: "zh-CN", failedRefunds: VOID_ROWS });
    expect(headingTagsByName(zh, 2, "失败的退款")).toHaveLength(1);
    expect(buttonTagsByName(desktopPartOf(zh), "作废并重新派发")).toHaveLength(2);
    expect(zh).not.toContain("没有失败的退款");
  });

  it("页面级 zh-CN：空状态显示 没有失败的退款", () => {
    const html = render({ lang: "zh-CN" });
    expect(html).toContain("没有失败的退款");
    expect(buttonTagsByName(html, "作废并重新派发")).toHaveLength(0);
  });
});

describe("/operator/jobs/:jobId/refunds 渲染：登记已线下转账表单（#3057）", () => {
  it("en：Guarantee 失败行有登记表单（隐藏 intent / ledgerEntryId、三个字段、提交按钮），非 Guarantee 行没有", () => {
    const html = renderToStaticMarkup(
      <FailedRefundsTable
        rows={[VOID_GUARANTEE, VOID_READY]}
        lang="en"
        busy={false}
        onVoid={() => {}}
        jobId="job-1"
        offlineTransfer={undefined}
      />,
    );
    // #3340 起双布局：表单挂在 Guarantee 行，表格与手机卡片各渲染一份，
    // 两边各恰好一份完整表单（漏一个元素要能失败）。
    for (const part of [tablePartOf(html), cardListOf(html)]) {
      expect(part).toContain('action="/operator/jobs/job-1/refunds"');
      expect(part).toContain('name="intent" value="offlineTransfer"');
      expect(
        part.match(/name="ledgerEntryId" value="entry-g1"/g),
      ).toHaveLength(1);
      // 三个字段按元素断言（漏一个要能失败）；转账日期是日期输入。
      expect(part.match(/<label[^>]*>Transfer date<\/label>/g)).toHaveLength(1);
      expect(part.match(/<label[^>]*>Bank reference<\/label>/g)).toHaveLength(1);
      expect(part.match(/<label[^>]*>Note<\/label>/g)).toHaveLength(1);
      expect(part.match(/name="transferDate"[^>]*type="date"|type="date"[^>]*name="transferDate"/g)).toHaveLength(1);
      expect(part.match(/name="bankReference"/g)).toHaveLength(1);
      expect(part.match(/name="note"/g)).toHaveLength(1);
      expect(part).toContain("Optional");
      expect(buttonTagsByName(part, "Record offline transfer")).toHaveLength(1);
    }
    // 否定断言先定位：SECURED 行存在且唯一，它行内没有登记表单（表格侧）。
    const securedRows = rowsContaining(html, "re_void_ready1");
    expect(securedRows).toHaveLength(1);
    expect(securedRows[0]).not.toContain("Record offline transfer");
    expect(securedRows[0]).not.toContain('name="intent"');
    // 手机卡片侧同样没有：SECURED 行的卡片里既无表单按钮也无 intent。
    const securedCards = cardListOf(html)
      .split(/(?=<li>)/)
      .filter((card) => card.includes("re_void_ready1"));
    expect(securedCards).toHaveLength(1);
    expect(securedCards[0]).not.toContain("Record offline transfer");
    expect(securedCards[0]).not.toContain('name="intent"');
  });

  it("zh-CN：表单字段按中文显示（转账日期 / 银行流水号 / 备注 / 选填），按钮是 登记已线下转账", () => {
    const html = renderToStaticMarkup(
      <FailedRefundsTable
        rows={[VOID_GUARANTEE]}
        lang="zh-CN"
        busy={false}
        onVoid={() => {}}
        jobId="job-1"
        offlineTransfer={undefined}
      />,
    );
    for (const part of [tablePartOf(html), cardListOf(html)]) {
      expect(part.match(/<label[^>]*>转账日期<\/label>/g)).toHaveLength(1);
      expect(part.match(/<label[^>]*>银行流水号<\/label>/g)).toHaveLength(1);
      expect(part.match(/<label[^>]*>备注<\/label>/g)).toHaveLength(1);
      expect(part).toContain("选填");
      expect(buttonTagsByName(part, "登记已线下转账")).toHaveLength(1);
    }
  });

  it("错误只落在提交那一行：alreadyRecorded 显示在 entry-g1 的表单里，entry-g2 的表单没有", () => {
    const result: OfflineTransferFormResult = {
      intent: "offlineTransfer",
      error: "alreadyRecorded",
      ledgerEntryId: "entry-g1",
      values: { transferDate: "", bankReference: "", note: "" },
    };
    const html = renderToStaticMarkup(
      <FailedRefundsTable
        rows={[VOID_GUARANTEE, VOID_GUARANTEE_SECOND]}
        lang="en"
        busy={false}
        onVoid={() => {}}
        jobId="job-1"
        offlineTransfer={result}
      />,
    );
    const first = rowsContaining(html, "re_guarantee1");
    const second = rowsContaining(html, "re_guarantee2");
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(alertTexts(first[0]!)).toEqual([
      "This entry already has an offline transfer record.",
    ]);
    expect(fieldErrorTexts(second[0]!)).toEqual([]);
    expect(second[0]!).not.toContain("already has an offline transfer");
  });

  it("被拒后只有提交那一行回填刚才输入的转账日期、流水号、备注，别的行仍是空表单", () => {
    const result: OfflineTransferFormResult = {
      intent: "offlineTransfer",
      error: "invalidInput",
      field: "transferDate",
      ledgerEntryId: "entry-g1",
      values: {
        transferDate: "2099-01-01",
        bankReference: "GT-0001",
        note: "paid at branch",
      },
    };
    const html = renderToStaticMarkup(
      <FailedRefundsTable
        rows={[VOID_GUARANTEE, VOID_GUARANTEE_SECOND]}
        lang="en"
        busy={false}
        onVoid={() => {}}
        jobId="job-1"
        offlineTransfer={result}
      />,
    );
    const first = rowsContaining(html, "re_guarantee1");
    const second = rowsContaining(html, "re_guarantee2");
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0]!).toMatch(/<input[^>]*name="transferDate"[^>]*value="2099-01-01"/);
    expect(first[0]!).toMatch(/<input[^>]*name="bankReference"[^>]*value="GT-0001"/);
    expect(first[0]!).toMatch(/<input[^>]*name="note"[^>]*value="paid at branch"/);
    expect(second[0]!).toMatch(/<input[^>]*name="bankReference"/);
    expect(second[0]!).not.toContain("GT-0001");
    expect(second[0]!).not.toContain("paid at branch");
    expect(second[0]!).not.toContain("2099-01-01");
  });

  it("invalidInput 按字段分文案：transferDate 的错误挂在转账日期字段下，不出现表单级 Alert", () => {
    const result: OfflineTransferFormResult = {
      intent: "offlineTransfer",
      error: "invalidInput",
      field: "transferDate",
      ledgerEntryId: "entry-g1",
      values: { transferDate: "", bankReference: "", note: "" },
    };
    const html = renderToStaticMarkup(
      <OfflineTransferForm
        row={VOID_GUARANTEE}
        lang="en"
        jobId="job-1"
        result={result}
      />,
    );
    expect(fieldErrorTexts(html)).toEqual([
      "The transfer date must be an existing date not in the future.",
    ]);
    expect(alertTexts(html)).toEqual([]);
  });

  it("错误码到固定文案：en / zh-CN 完整文案（含 invalidInput 按字段分文案），不回显用户输入", () => {
    expect(offlineTransferErrorMessage("en", "notGuarantee")).toBe(
      "This ledger entry is not a guarantee payout of this job. Refresh the list.",
    );
    expect(offlineTransferErrorMessage("en", "notFailed")).toBe(
      "This entry has no failed refund left to record. Refresh the list.",
    );
    expect(offlineTransferErrorMessage("en", "pending")).toBe(
      "A refund of this entry has not settled yet. Wait for it to finish before recording an offline transfer.",
    );
    expect(offlineTransferErrorMessage("en", "alreadyRecorded")).toBe(
      "This entry already has an offline transfer record.",
    );
    expect(offlineTransferErrorMessage("en", "invalidInput")).toBe(
      "Invalid request. Refresh and try again.",
    );
    expect(offlineTransferErrorMessage("en", "invalidInput", "transferDate")).toBe(
      "The transfer date must be an existing date not in the future.",
    );
    expect(offlineTransferErrorMessage("en", "invalidInput", "bankReference")).toBe(
      "A bank reference is required.",
    );
    expect(offlineTransferErrorMessage("en", "invalidInput", "note")).toBe(
      "The note contains characters that are not allowed or is too long.",
    );

    expect(offlineTransferErrorMessage("zh-CN", "notGuarantee")).toBe(
      "这条分录不是本工单的 Guarantee 赔付分录。请刷新列表。",
    );
    expect(offlineTransferErrorMessage("zh-CN", "notFailed")).toBe(
      "这条分录没有可登记的失败退款。请刷新列表。",
    );
    expect(offlineTransferErrorMessage("zh-CN", "pending")).toBe(
      "这条分录还有退款没出结果，等它完成后再登记线下转账。",
    );
    expect(offlineTransferErrorMessage("zh-CN", "alreadyRecorded")).toBe(
      "这条分录已经登记过线下转账。",
    );
    expect(offlineTransferErrorMessage("zh-CN", "invalidInput")).toBe(
      "请求不合法。请刷新后重试。",
    );
    expect(
      offlineTransferErrorMessage("zh-CN", "invalidInput", "transferDate"),
    ).toBe("转账日期必须是存在的日期，且不能晚于今天。");
    expect(
      offlineTransferErrorMessage("zh-CN", "invalidInput", "bankReference"),
    ).toBe("请填写银行流水号。");
    expect(offlineTransferErrorMessage("zh-CN", "invalidInput", "note")).toBe(
      "备注包含不允许的字符或太长了。",
    );
    // 文案里不回显用户输入（银行流水号、备注原文不进错误文案）。
    for (const lang of ["en", "zh-CN"] as const) {
      for (const code of [
        "notGuarantee",
        "notFailed",
        "pending",
        "alreadyRecorded",
        "invalidInput",
      ] as const) {
        expect(offlineTransferErrorMessage(lang, code, "bankReference")).not.toContain(
          "GT-0001",
        );
      }
    }
  });

  it("offlineTransferFormErrors 按字段路由：bankReference / note 各挂各的字段，无 field 时挂表单级", () => {
    const bankReference = offlineTransferFormErrors(
      {
        intent: "offlineTransfer",
        error: "invalidInput",
        field: "bankReference",
        ledgerEntryId: "entry-g1",
        values: { transferDate: "", bankReference: "", note: "" },
      },
      "en",
    );
    expect(bankReference.bankReferenceError).toBe("A bank reference is required.");
    expect(bankReference.transferDateError).toBeUndefined();
    expect(bankReference.noteError).toBeUndefined();
    expect(bankReference.formError).toBeUndefined();

    const note = offlineTransferFormErrors(
      {
        intent: "offlineTransfer",
        error: "invalidInput",
        field: "note",
        ledgerEntryId: "entry-g1",
        values: { transferDate: "", bankReference: "", note: "" },
      },
      "en",
    );
    expect(note.noteError).toBe(
      "The note contains characters that are not allowed or is too long.",
    );
    expect(note.formError).toBeUndefined();

    const formLevel = offlineTransferFormErrors(
      {
        intent: "offlineTransfer",
        error: "notFailed",
        ledgerEntryId: "entry-g1",
        values: { transferDate: "", bankReference: "", note: "" },
      },
      "en",
    );
    expect(formLevel.formError).toBe(
      "This entry has no failed refund left to record. Refresh the list.",
    );
    expect(formLevel.transferDateError).toBeUndefined();
    expect(formLevel.bankReferenceError).toBeUndefined();
    expect(formLevel.noteError).toBeUndefined();
  });
});

describe("/operator/jobs/:jobId/refunds 渲染：线下转账登记区块（#3057）", () => {
  it("提交那一行已离开 Failed refunds 时（双击第二次回 alreadyRecorded）错误挂在本区块", () => {
    const html = renderToStaticMarkup(
      <OfflineTransfersSection
        rows={[OFFLINE_TRANSFER_ROW]}
        lang="zh-CN"
        saved={false}
        error="这条分录已经登记过线下转账。"
      />,
    );
    expect(html.match(/>这条分录已经登记过线下转账。</g)).toHaveLength(1);
    const plain = renderToStaticMarkup(
      <OfflineTransfersSection rows={[OFFLINE_TRANSFER_ROW]} lang="zh-CN" saved={false} />,
    );
    expect(plain).not.toContain("这条分录已经登记过线下转账。");
  });

  it("en：区块标题、六个表头逐个按元素齐，桌面行显示金额、转账日期、参考号、备注、登记人、登记时间（#3345 起双布局，按容器定位）", () => {
    const html = renderToStaticMarkup(
      <OfflineTransfersSection
        rows={[OFFLINE_TRANSFER_ROW]}
        lang="en"
        saved={false}
      />,
    );
    expect(html).toContain("Offline transfer records");
    // #3345 起双布局：桌面表格包进 hidden md:block，同一行在手机卡片里
    // 再渲染一份；表头与 <td> 单元格只在桌面表格里。
    const desktop = tablePartOf(html);
    expect(desktop.match(/<th[^>]*>Amount<\/th>/g)).toHaveLength(1);
    expect(desktop.match(/<th[^>]*>Transfer date<\/th>/g)).toHaveLength(1);
    expect(desktop.match(/<th[^>]*>Bank reference<\/th>/g)).toHaveLength(1);
    expect(desktop.match(/<th[^>]*>Note<\/th>/g)).toHaveLength(1);
    expect(desktop.match(/<th[^>]*>Recorded by<\/th>/g)).toHaveLength(1);
    expect(desktop.match(/<th[^>]*>Recorded at<\/th>/g)).toHaveLength(1);
    // 金额 / 转账日期 / 登记时间外面套了不折行的 span：按 >text< 出现
    // 次数断言（既是唯一性也是存在性）；纯文字单元格用 cellTags。
    expect(desktop.match(/>NZ\$120\.00</g)).toHaveLength(1);
    expect(desktop.match(/>2026-12-01</g)).toHaveLength(1);
    expect(
      desktop.match(
        new RegExp(
          `>${formatDateTime(new Date("2026-12-08T08:00:00.000Z"), "en")}<`,
          "g",
        ),
      ),
    ).toHaveLength(1);
    expect(cellTags(desktop, "GT-0001")).toHaveLength(1);
    expect(cellTags(desktop, "Paid via bank branch")).toHaveLength(1);
    expect(cellTags(desktop, "Operator 1")).toHaveLength(1);
    // 没保存就不显示成功提示。
    expect(html).not.toContain(
      "Offline transfer recorded. The refund is treated as settled.",
    );
  });

  it("zh-CN：表头按中文显示（金额 / 转账日期 / 银行流水号 / 备注 / 登记人 / 登记时间），登记时间按中文格式", () => {
    const row: OfflineTransferRow = {
      ...OFFLINE_TRANSFER_ROW,
      at: formatDateTime(new Date("2026-12-08T08:00:00.000Z"), "zh-CN"),
    };
    const html = renderToStaticMarkup(
      <OfflineTransfersSection rows={[row]} lang="zh-CN" saved={false} />,
    );
    expect(html).toContain("线下转账登记");
    // #3345 起双布局：表头与 <td> 单元格只在桌面表格里。
    const desktop = tablePartOf(html);
    expect(desktop.match(/<th[^>]*>金额<\/th>/g)).toHaveLength(1);
    expect(desktop.match(/<th[^>]*>转账日期<\/th>/g)).toHaveLength(1);
    expect(desktop.match(/<th[^>]*>银行流水号<\/th>/g)).toHaveLength(1);
    expect(desktop.match(/<th[^>]*>备注<\/th>/g)).toHaveLength(1);
    expect(desktop.match(/<th[^>]*>登记人<\/th>/g)).toHaveLength(1);
    expect(desktop.match(/<th[^>]*>登记时间<\/th>/g)).toHaveLength(1);
    expect(cellTags(desktop, "GT-0001")).toHaveLength(1);
    expect(
      desktop.match(
        new RegExp(
          `>${formatDateTime(new Date("2026-12-08T08:00:00.000Z"), "zh-CN")}<`,
          "g",
        ),
      ),
    ).toHaveLength(1);
  });

  it("手机卡片（#3345）：每条登记一张卡，参考号做标题、转账日期同排，金额 dd 不折行加粗，备注 / 登记人 / 登记时间按 dt/dd 配对", () => {
    const rows: OfflineTransferRow[] = [
      OFFLINE_TRANSFER_ROW,
      {
        ...OFFLINE_TRANSFER_ROW,
        ledgerEntryId: "entry-g2",
        bankReference: "GT-0002",
      },
    ];
    const html = renderToStaticMarkup(
      <OfflineTransfersSection rows={rows} lang="en" saved={false} />,
    );
    // 每条登记一张卡片。
    const list = cardListOf(html);
    expect(list.match(/<li>/g)).toHaveLength(2);
    // 卡片标题是参考号（两行各自的），转账日期同排右对齐。
    expect(list).toContain("GT-0001");
    expect(list).toContain("GT-0002");
    expect(list.match(/>2026-12-01</g)).toHaveLength(2);
    // 金额 dd：不折行、加粗（同失败退款卡金额的写法），两行各一份。
    const dds = [
      ...list.matchAll(
        /<dd class="([^"]*)"><span class="tabular-nums">NZ\$120\.00<\/span><\/dd>/g,
      ),
    ];
    expect(dds).toHaveLength(2);
    const amountClasses = dds[0]![1]!.split(/\s+/);
    expect(amountClasses).toContain("whitespace-nowrap");
    expect(amountClasses).toContain("font-semibold");
    // 备注 / 登记人 / 登记时间按 dt/dd 配对（桌面表格是 <td>，卡片是 dl）。
    expect(dtCount(list, "Note")).toBe(2);
    expect(dtCount(list, "Recorded by")).toBe(2);
    expect(dtCount(list, "Recorded at")).toBe(2);
    expect(list).toContain("Paid via bank branch");
    expect(list).toContain("Operator 1");
    expect(list).toContain(
      formatDateTime(new Date("2026-12-08T08:00:00.000Z"), "en"),
    );
  });

  it("手机卡片（#3345）：zh-CN 标签按中文显示（金额 / 备注 / 登记人 / 登记时间）", () => {
    const html = renderToStaticMarkup(
      <OfflineTransfersSection
        rows={[OFFLINE_TRANSFER_ROW]}
        lang="zh-CN"
        saved={false}
      />,
    );
    const list = cardListOf(html);
    expect(dtCount(list, "金额")).toBe(1);
    expect(dtCount(list, "备注")).toBe(1);
    expect(dtCount(list, "登记人")).toBe(1);
    expect(dtCount(list, "登记时间")).toBe(1);
    // 转账日期做卡片标题右侧（不进 dt/dd）。
    expect(list.match(/>2026-12-01</g)).toHaveLength(1);
  });

  it("手机卡片（#3345）：银行流水号是无断点长串，span 带 break-all 可折行，不压住右侧转账日期", () => {
    const longReference = "GT-REF-1234567890ABCDEF1234567890ABCDEF";
    const html = renderToStaticMarkup(
      <OfflineTransfersSection
        rows={[{ ...OFFLINE_TRANSFER_ROW, bankReference: longReference }]}
        lang="en"
        saved={false}
      />,
    );
    const span = cardListOf(html).match(
      new RegExp(`<span class="([^"]*)">${longReference}</span>`),
    );
    expect(span).not.toBeNull();
    const classes = span![1]!.split(/\s+/);
    expect(classes).toContain("min-w-0");
    expect(classes).toContain("break-all");
    // 不截断：流水号要整串可读。
    expect(classes).not.toContain("truncate");
  });

  it("手机卡片（#3345）：备注是无空格长串时 dd 带 wrap-anywhere 折行，不撑出横滚", () => {
    const longNote = "N".repeat(500);
    const html = renderToStaticMarkup(
      <OfflineTransfersSection
        rows={[{ ...OFFLINE_TRANSFER_ROW, note: longNote }]}
        lang="en"
        saved={false}
      />,
    );
    const dd = cardListOf(html).match(
      new RegExp(`<dd class="([^"]*)">${longNote}</dd>`),
    );
    expect(dd).not.toBeNull();
    const classes = dd![1]!.split(/\s+/);
    expect(classes).toContain("min-w-0");
    expect(classes).toContain("wrap-anywhere");
  });

  it("空状态：没有线下转账登记（en / zh-CN），也没有成功提示", () => {
    const en = renderToStaticMarkup(
      <OfflineTransfersSection rows={[]} lang="en" saved={false} />,
    );
    expect(en).toContain("No offline transfer records");
    const zh = renderToStaticMarkup(
      <OfflineTransfersSection rows={[]} lang="zh-CN" saved={false} />,
    );
    expect(zh).toContain("没有线下转账登记");
  });

  it("空状态不放进表格（#3340）：空表时不渲染 <table>，空态文案不随表头一起横滚被裁", () => {
    const html = renderToStaticMarkup(
      <OfflineTransfersSection rows={[]} lang="en" saved={false} />,
    );
    expect(html.match(/No offline transfer records/g)).toHaveLength(1);
    expect(html).not.toContain("<table");
    expect(html).not.toContain("overflow-auto");
  });

  it("saved=true：成功提示出现一次（en / zh-CN 完整文案）", () => {
    const en = renderToStaticMarkup(
      <OfflineTransfersSection
        rows={[OFFLINE_TRANSFER_ROW]}
        lang="en"
        saved
      />,
    );
    expect(en.split("Offline transfer recorded. The refund is treated as settled.").length - 1).toBe(1);
    const zh = renderToStaticMarkup(
      <OfflineTransfersSection
        rows={[OFFLINE_TRANSFER_ROW]}
        lang="zh-CN"
        saved
      />,
    );
    expect(zh.split("已登记线下转账，该笔赔付视为已退。").length - 1).toBe(1);
  });

  it("页面级：默认渲染出空的线下转账登记区块；带登记与 savedOfflineTransfer 时显示登记行与成功提示", () => {
    const empty = render();
    expect(empty).toContain("Offline transfer records");
    expect(empty).toContain("No offline transfer records");
    expect(empty).not.toContain("Record offline transfer");

    const filled = render({
      failedRefunds: [VOID_GUARANTEE],
      offlineTransfers: [OFFLINE_TRANSFER_ROW],
      savedOfflineTransfer: true,
    });
    expect(filled).toContain("Offline transfer records");
    expect(filled).toContain(
      "Offline transfer recorded. The refund is treated as settled.",
    );
    expect(cellTags(filled, "GT-0001")).toHaveLength(1);
    expect(cellTags(filled, "Operator 1")).toHaveLength(1);
    // 失败行同时挂着登记表单（Guarantee 行）；#3340 起失败退款表双布局，
    // 页面级只数桌面那份。
    expect(buttonTagsByName(desktopPartOf(filled), "Record offline transfer")).toHaveLength(1);
  });
});
