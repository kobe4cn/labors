// /operator/workers/:id 详情页的渲染测试（#1940）：页头有返回列表的链接
//（en "Back to workers"、zh-CN「返回列表」，复用 operator.workers.detail.back），
// 链接指向 /operator/workers。行数据已在服务端按语言拼好（loader 契约见
// operator.workers.$id.test.ts），这里手拼 loaderData 直接渲染页面组件，
// 写法照 operator.warranty-claims.$claimId.test.ts 的 createRoutesStub。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import type { Lang } from "../i18n";
import type { WorkerBankAccountView } from "../operator/worker-bank-account-section";
import type { WorkerCredentialRowView } from "../operator/worker-credentials-section";
import type { WorkerIdentityView } from "../operator/worker-identity-section";
import type { WorkerReliabilityView } from "../operator/worker-reliability-section";
import {
  alertTexts,
  headingTagsByName,
  imgSrcsByName,
  linkHrefsByName,
  unescapeEntities,
} from "../test/markup";
import OperatorWorkerBanHistoryPage from "./operator.workers.$id";

/** 渲染结果的可见文本（去掉标签、还原实体）：属性值不算显示出来。 */
function visibleText(html: string): string {
  return unescapeEntities(html.replace(/<[^>]+>/g, " "));
}

/** StatusBadge 渲染出的徽章元素（neutral 色对 + rounded-full 底座是它的
 *  固定签名），按「去标签后的可见文本」挑出整个元素；徽章内不嵌套
 *  span，非贪婪匹配到第一个 </span> 即元素结尾。 */
function badgeSpansByLabel(html: string, label: string): string[] {
  return [
    ...html.matchAll(
      /<span class="bg-muted text-muted-foreground[^"]*rounded-full[^"]*">([\s\S]*?)<\/span>/g,
    ),
  ]
    .filter((match) => visibleText(match[0]!).trim() === label)
    .map((match) => match[0]!);
}

/** 可见文本含指定串的表格行（tr 元素；行内没有嵌套 tr）。 */
function rowHtmlContaining(html: string, text: string): string | undefined {
  return [...html.matchAll(/<tr[\s\S]*?<\/tr>/g)]
    .map((match) => match[0]!)
    .find((tr) => visibleText(tr).includes(text));
}

/** 可见文本恰好等于指定串的 span 的 class（span 内没有嵌套 span 时才
 *  用——非贪婪匹配到第一个 </span>）。 */
function spanClassOf(html: string, text: string): string | undefined {
  const match = [
    ...html.matchAll(/<span class="([^"]*)"[^>]*>([\s\S]*?)<\/span>/g),
  ].find((candidate) => visibleText(candidate[0]!).trim() === text);
  return match?.[1];
}

/** 与 loader 下发一致：行串已拼好，页面上不再取名字或格式化时间。 */
type LoaderData = {
  lang: Lang;
  /** Worker 名字（#2699）：没有名字（会回落成 id）时 loader 下发 null。 */
  workerName: string | null;
  avatarSrc: string | null;
  rows: Array<{
    actionLabel: string;
    operatorName: string;
    at: string;
    reason: string;
    expiresLabel: string;
  }>;
  identity: WorkerIdentityView;
  bankAccount: WorkerBankAccountView | null;
  credentials: WorkerCredentialRowView[];
  reliability: WorkerReliabilityView;
};

/** 身份核验区块（#2649）不是这里的测点：给一份「未提交」的最小视图。 */
const NO_IDENTITY: WorkerIdentityView = {
  status: "none",
  pendingResubmission: false,
  details: null,
  workRights: { type: null, visaExpiresOn: null, reviewedAt: null },
  hold: null,
};

/** 两条历史：下 Ban（有到期日）与解除（到期列不适用，占位符「—」）。 */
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
    expiresLabel: "—",
  },
];

/** Reliability 区块（#2820）不是既有测点：给一份「正常、无明细」的最小
 * 视图；Reliability 用例自己传完整数据。 */
const NO_RELIABILITY: WorkerReliabilityView = {
  score: 100,
  threshold: 60,
  suspendedUntilDay: null,
  factors: [],
};

function renderPage(
  input: Omit<LoaderData, "identity" | "reliability" | "bankAccount" | "credentials"> &
    Partial<
      Pick<LoaderData, "reliability" | "bankAccount" | "credentials">
    >,
): string {
  const data: LoaderData = {
    ...input,
    identity: NO_IDENTITY,
    reliability: input.reliability ?? NO_RELIABILITY,
    // 银行账户区块（#2825）不是这里的测点：默认给「未填写」的 null；
    // 要看卡片渲染的用例自己传（用例在 operator.workers.$id.test.ts）。
    bankAccount: input.bankAccount ?? null,
    // Credential 区块（#2827）同理：默认空列表（显示空态行）；要看表格
    // 渲染的用例自己传。
    credentials: input.credentials ?? [],
  };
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
    const html = renderPage({ lang: "en", workerName: "Ban Target 1940", avatarSrc: null, rows: ROWS });

    // 断言整个列表：恰好一个、地址是列表页。
    expect(linkHrefsByName(html, "Back to workers")).toEqual(["/operator/workers"]);
  });

  it("zh-CN：同一链接文案是「返回列表」，仍指向 /operator/workers", () => {
    const html = renderPage({
      lang: "zh-CN",
      workerName: "Ban Target 1940",
      avatarSrc: null,
      rows: ROWS,
    });

    expect(linkHrefsByName(html, "返回列表")).toEqual(["/operator/workers"]);
  });
});

describe("/operator/workers/:id 详情页：Worker 头像（#2522）", () => {
  const SRC = "/photos/6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

  it.each([
    ["en", "Profile photo of Ban Target 1940"],
    ["zh-CN", "Ban Target 1940 的头像"],
  ] as const)("%s：avatarSrc 有值时有头像 img，alt 带 Worker 名字", (lang, alt) => {
    const html = renderPage({
      lang,
      workerName: "Ban Target 1940",
      avatarSrc: SRC,
      rows: ROWS,
    });

    expect(imgSrcsByName(html, alt)).toEqual([SRC]);
  });

  it("avatarSrc 为 null：页头仍在，没有头像 img", () => {
    const html = renderPage({
      lang: "en",
      workerName: "Ban Target 1940",
      avatarSrc: null,
      rows: ROWS,
    });

    // 页头大标题现在是 Worker 名字（#2699），不再断言「Ban history」h1。
    expect(headingTagsByName(html, 1, "Ban Target 1940")).toHaveLength(1);
    expect(imgSrcsByName(html, "Profile photo of Ban Target 1940")).toEqual([]);
  });
});

describe("/operator/workers/:id 详情页：页头标题与 Ban 历史区块（#2699）", () => {
  it.each([
    ["en", "Ban history"],
    ["zh-CN", "Ban 历史"],
  ] as const)(
    "%s：有名字时 h1 恰好是名字，「Ban 历史」降为 h2 区块标题",
    (lang, historyTitle) => {
      const html = renderPage({
        lang,
        workerName: "Ban Target 1940",
        avatarSrc: null,
        rows: ROWS,
      });

      // h1 恰好 1 个且内容是 Worker 名字；「Ban 历史」不再出现在 h1。
      expect(headingTagsByName(html, 1, "Ban Target 1940")).toHaveLength(1);
      // 区块标题存在且恰好 1 个（先断言存在，再做下面的否定断言）。
      expect(headingTagsByName(html, 2, historyTitle)).toHaveLength(1);
      expect(headingTagsByName(html, 1, historyTitle)).toHaveLength(0);
    },
  );

  it.each([
    ["en", "Worker details"],
    ["zh-CN", "工人详情"],
  ] as const)("%s：没有名字时 h1 是兜底标题，页面不含 worker id", (lang, fallback) => {
    const html = renderPage({
      lang,
      workerName: null,
      avatarSrc: null,
      rows: ROWS,
    });

    expect(headingTagsByName(html, 1, fallback)).toHaveLength(1);
    // id 只用于路由地址（表单 action 等属性），不作为文本显示出来。
    expect(visibleText(html)).not.toContain("w-1");
  });
});

describe("/operator/workers/:id 详情页：Reliability 区块（#2820）", () => {
  // 手拼 loader 下发的视图（行串已按语言拼好，loader 契约见
  // operator.workers.$id.test.ts）：分数过低 + 停接单同时成立（两条状态
  // 都显示，票面决定），明细里有一条已撤销的 No-show。
  const RELIABILITY: WorkerReliabilityView = {
    score: 50,
    threshold: 60,
    suspendedUntilDay: "2026-12-17",
    factors: [
      {
        kind: "noShow",
        overturned: true,
        day: "2026-12-11",
        points: "__OVERTURNED__",
      },
      { kind: "noShow", overturned: false, day: "2026-12-10", points: "−40" },
      {
        kind: "abandonment",
        severity: "light",
        day: "2026-12-09",
        points: "−5",
      },
    ],
  };

  it.each([
    ["en", "Overturned, 40 points refunded", "Can't grab new jobs until"],
    ["zh-CN", "已撤销，已还 40 分", "停接单至"],
  ] as const)(
    "%s：分数与门槛、停接单状态行、撤销行「已撤销已还分」按元素齐全",
    (lang, overturnedPoints, suspendedPrefix) => {
      const html = renderPage({
        lang,
        workerName: "Reliability Target 2820",
        avatarSrc: null,
        rows: ROWS,
        reliability: {
          ...RELIABILITY,
          factors: [
            { ...RELIABILITY.factors[0]!, points: overturnedPoints },
            ...RELIABILITY.factors.slice(1),
          ],
        },
      });

      // 区块标题恰好一个（en 与 zh-CN 文案相同，都是 Reliability）。
      expect(headingTagsByName(html, 2, "Reliability")).toHaveLength(1);
      const text = visibleText(html);
      // 分数与门槛大字（loader 契约：数字直出，不进文案模板）。
      expect(text).toContain("50");
      expect(text).toContain("60");
      // 停接单状态行（warning Alert，role="alert"）：文案 + 日期在一条里。
      const alerts = alertTexts(html);
      expect(
        alerts.filter((alert) =>
          alert.body.startsWith(`${suspendedPrefix} 2026-12-17`),
        ),
      ).toHaveLength(1);
      // 分数过低与停接单同时成立：两条 warning 都在。
      expect(alerts.length).toBe(2);
      // 撤销行的分值列是「已撤销，已还分」文案；计数行的分值列还是 −40。
      expect(text).toContain(overturnedPoints);
      expect(text).toContain("−40");
    },
  );

  it.each([
    ["en", "Overturned", "Overturned, 40 points refunded"],
    ["zh-CN", "已撤销", "已撤销，已还 40 分"],
  ] as const)(
    "%s：已撤销扣分行带「已撤销」徽章（按元素断言）与弱化样式，正常扣分行没有",
    (lang, badgeLabel, overturnedPoints) => {
      const html = renderPage({
        lang,
        workerName: "Reliability Target 2820",
        avatarSrc: null,
        rows: ROWS,
        reliability: {
          ...RELIABILITY,
          factors: [
            { ...RELIABILITY.factors[0]!, points: overturnedPoints },
            ...RELIABILITY.factors.slice(1),
          ],
        },
      });

      // 撤销行的「已撤销」徽章恰好一个（先断言存在且唯一，再做下面的
      // 行级否定断言）。
      expect(badgeSpansByLabel(html, badgeLabel)).toHaveLength(1);
      // 撤销行：种类 / 日期 / 分值三个格都带弱化 token 类。zh-CN 的徽章
      // 文案与分值列前缀相同（「已撤销」），按整元素文本恰好相等挑格，
      // 不会混。
      const overturnedRow = rowHtmlContaining(html, badgeLabel);
      expect(overturnedRow).toBeDefined();
      expect(spanClassOf(overturnedRow!, "2026-12-11")).toBe(
        "tabular-nums text-muted-foreground",
      );
      expect(spanClassOf(overturnedRow!, overturnedPoints)).toBe(
        "tabular-nums text-muted-foreground",
      );

      // 正常 No-show 行（先断言行存在）：没有徽章、没有弱化样式类。
      const normalRow = rowHtmlContaining(html, "2026-12-10");
      expect(normalRow).toBeDefined();
      expect(normalRow).not.toContain("rounded-full");
      expect(normalRow).not.toContain("text-muted-foreground");
      expect(spanClassOf(normalRow!, "2026-12-10")).toBe("tabular-nums");
      expect(spanClassOf(normalRow!, "−40")).toBe("tabular-nums");
    },
  );

  it("zh-CN：没有停接单、分数也不低时只显示「正常」，无扣分时表格空态", () => {
    const html = renderPage({
      lang: "zh-CN",
      workerName: "Reliability Target 2820",
      avatarSrc: null,
      rows: ROWS,
      reliability: {
        score: 100,
        threshold: 60,
        suspendedUntilDay: null,
        factors: [],
      },
    });

    // 「正常」是 success Alert（role="status"），alertTexts 只抓 warning
    //（role="alert"）——没有任何 warning 状态行，且「正常」在页面上。
    expect(alertTexts(html)).toEqual([]);
    expect(visibleText(html)).toContain("正常");
    // 空态文案在表格里。
    expect(visibleText(html)).toContain("暂无扣分记录。");
  });
});

describe("/operator/workers/:id 详情页：Credential 区块（#2827）", () => {
  // 手拼 loader 下发的行（loader 契约见 operator.workers.$id.test.ts）：
  // 三种状态各一条——即将到期、已过期、待审核（无到期日显示「—」）。
  const CREDENTIALS: WorkerCredentialRowView[] = [
    {
      id: "cred-render-expiring",
      typeName: "Licensed Electrician",
      state: "expiringSoon",
      expiresOn: "2026-12-20",
    },
    {
      id: "cred-render-expired",
      typeName: "Licensed Plumber",
      state: "expired",
      expiresOn: "2026-12-04",
    },
    {
      id: "cred-render-pending",
      typeName: "Police Vetting",
      state: "pending",
      expiresOn: null,
    },
  ];

  /** Credential 区块自己的表格（页面还有 Reliability、Ban 历史两张表，
      <th> 断言必须圈在本区块内）。行内徽章与空态行的 testid 都带
      operator-worker-credential 前缀，用它认出本区块的表。 */
  function credentialTableHtml(html: string): string {
    const tables = [...html.matchAll(/<table[\s\S]*?<\/table>/g)].map(
      (match) => match[0]!,
    );
    const table = tables.find((candidate) =>
      candidate.includes("operator-worker-credential"),
    );
    expect(table, "页面没有渲染 Credential 表格").toBeDefined();
    return table!;
  }

  /** 表头单元格的可见文本（按 <th> 元素断言列头，#1101）。 */
  function headerCellTexts(html: string): string[] {
    return [...html.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map((match) =>
      unescapeEntities(match[1]!.replace(/<[^>]+>/g, " ")).trim(),
    );
  }

  /** 某个状态徽章的可见文本（testid 定位，按元素断言）。 */
  function badgeText(html: string, state: string): string | undefined {
    const match = html.match(
      new RegExp(
        `data-testid="operator-worker-credential-state-${state}"[^>]*>([^<]*)<`,
      ),
    );
    return match === null ? undefined : match[1]!.trim();
  }

  it.each([
    [
      "en",
      ["Credential", "Status", "Expires on"],
      "Expiring soon",
      "20 Dec 2026",
      "4 Dec 2026",
    ],
    [
      "zh-CN",
      ["Credential", "状态", "到期日"],
      "即将到期",
      "2026年12月20日",
      "2026年12月4日",
    ],
  ] as const)(
    "%s：列头按元素齐全，「即将到期」徽章、到期日与「—」渲染正确，HTML 不含执照号",
    (lang, headers, expiringLabel, expiringDay, expiredDay) => {
      const html = renderPage({
        lang,
        workerName: "Credential Target 2827",
        avatarSrc: null,
        rows: ROWS,
        credentials: CREDENTIALS,
      });

      // 列头恰好三列、文案逐列相等（表头元素断言，不在整段 HTML 里搜字）。
      expect(headerCellTexts(credentialTableHtml(html))).toEqual(headers);
      // 「即将到期」徽章恰好一个、文案完整；行数与状态一一对应。
      expect(
        html.match(/data-testid="operator-worker-credential-state-expiringSoon"/g),
      ).toHaveLength(1);
      expect(badgeText(html, "expiringSoon")).toBe(expiringLabel);
      expect(badgeText(html, "expired")).toBe(
        lang === "en" ? "Expired" : "已过期",
      );
      expect(badgeText(html, "pending")).toBe(
        lang === "en" ? "Under review" : "待审核",
      );
      // 到期日按界面语言格式化；pending 没有到期日显示「—」。
      const text = visibleText(html);
      expect(text).toContain(expiringDay);
      expect(text).toContain(expiredDay);
      expect(text).toContain("—");
      // 区块标题在页面上（en 与 zh-CN：Credentials / 资质）。
      expect(text).toContain(lang === "en" ? "Credentials" : "Credential");
      // 渲染 HTML 不含执照号（区块不显示证书号，票面要求）。
      expect(html).not.toContain("EW 123456");
    },
  );

  it.each([
    ["en", "No credentials submitted yet."],
    ["zh-CN", "尚未提交 Credential"],
  ] as const)(
    "%s：没有 Credential 时表格空态显示完整文案，状态徽章不出现",
    (lang, emptyText) => {
      const html = renderPage({
        lang,
        workerName: "Credential Target 2827",
        avatarSrc: null,
        rows: ROWS,
        credentials: [],
      });

      // 空态目标存在且唯一，徽章一个都不出现（否定断言不空过，#1101）。
      expect(
        html.match(/data-testid="operator-worker-credentials-empty"/g),
      ).toHaveLength(1);
      expect(visibleText(html)).toContain(emptyText);
      expect(
        html.match(/data-testid="operator-worker-credential-state-/g),
      ).toBeNull();
    },
  );
});
