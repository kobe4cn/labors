// Operator 审核 Credential 页渲染测试（#817，#226 同类问题）：actionData
// 为非对象（"" / null）时渲染不抛错、内容与没有 actionData 时一致。写法照
// app/routes/operator.tiers.render.test.tsx（createRoutesStub + hydrationData
// + renderToStaticMarkup）；组件渲染不碰库，无需 mock。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorCredentialsPage from "./operator.credentials";
import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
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

function renderPage(
  actionData?: unknown,
  rows: typeof ROWS = ROWS,
): string {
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
            rows,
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

  // 理由字段错误（#2800）：三种键各有文案，只落在出错的行。
  it.each([
    {
      label: "reasonMissing",
      copy: "Enter a reason for rejection.",
    },
    {
      label: "reasonTooLong",
      copy: "The reason must be 500 characters or fewer.",
    },
    {
      label: "invalidCharacters",
      copy: "Remove control characters or invisible characters.",
    },
  ])(
    "400（fields.reason = $label）时对应行显示理由字段错误文案",
    ({ label, copy }) => {
      const html = renderPage({
        id: "credential-1",
        fields: { reason: label },
      });

      expect(html).toContain(copy);
    },
  );

  it("理由错误只落在对应行：另一行不出现理由错误文案", () => {
    const html = renderPage(
      { id: "credential-1", fields: { reason: "reasonMissing" } },
      ROWS.concat([
        { ...ROWS[0]!, id: "credential-2", typeName: "Public Liability Insurance" },
      ]),
    );

    const [first, second] = cards(html);
    expect(first).toContain("Enter a reason for rejection.");
    expect(second).not.toContain("Enter a reason for rejection.");
  });

  it("404（notFound）时页面顶部显示记录不存在文案", () => {
    const html = renderPage({ id: "credential-1", error: "notFound" });

    expect(html).toContain("This application no longer exists.");
  });

  // 理由框（#2800）：单行 Input（核心校验拒绝换行，换行会被打回 400）；
  // 不加 required——同一 Form 里还有 Approve，加了会被浏览器挡住通过的
  // 提交，必填由服务端判（写法照 operator.identity.test.ts 的单行控件用例）。
  it("驳回理由是单行 input 控件，maxLength 取 MAX_REJECTION_REASON_LENGTH", () => {
    const html = renderPage();

    // 目标存在且唯一：恰好一个 name="reason" 的控件，且是单行 <input>。
    const controls = html.match(/<(input|textarea)\b[^>]*name="reason"[^>]*>/g);
    expect(controls).toHaveLength(1);
    expect(controls![0]).toMatch(/^<input\b/);
    expect(controls![0]).toContain(
      `maxLength="${MAX_REJECTION_REASON_LENGTH}"`,
    );
    expect(controls![0]).not.toContain("required");
    expect(html).not.toContain("<textarea");
  });
});

/** 每张卡片的原始 HTML（按文档顺序）：卡片之间不嵌套，按开标签切。 */
function cards(html: string): string[] {
  return html
    .split(/(?=<div class="bg-card border border-border rounded-card p-4)/)
    .slice(1);
}

// 名字口径（#1689）：Worker 名（每行 <dl> 的第一个 <dd>）按 loader 下发的
// workerName 渲染——有 displayName 的姓名、非种子无显示名的 id 本身都要
// 原样出现，不出现「Unknown user」。取名顺序的选择逻辑在 loader 测试
//（operator.credentials.test.ts）与 helper 测试覆盖。
describe("/operator/credentials 渲染：名字口径（#1689）", () => {
  /** 去掉标签、还原转义、压缩空白的元素文字。 */
  function text(fragment: string): string {
    return fragment
      .replace(/<[^>]*>/g, "")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&")
      .replaceAll("&#x27;", "'")
      .replace(/\s+/g, " ")
      .trim();
  }

  /** 每张卡片 Worker 名的 <dd>（<dl> 里的第一个）：按元素取，不搜整段 HTML。 */
  function workerNames(html: string): string[] {
    return cards(html).map((card) => {
      const match = card.match(/<dd\b[^>]*>([\s\S]*?)<\/dd>/);
      return match === null ? "" : text(match[1]!);
    });
  }

  it("有 displayName 的 Worker：行的 Worker <dd> 显示 displayName", () => {
    const html = renderPage(
      undefined,
      ROWS.map((row) => ({ ...row, workerName: "王大锤" })),
    );

    // 先断言这一行的卡片在、Worker <dd> 唯一，断言才不是空过。
    expect(workerNames(html)).toEqual(["王大锤"]);
  });

  it("非种子账号没有 displayName：Worker <dd> 显示 id 本身，页面不出现「Unknown user」", () => {
    const html = renderPage(
      undefined,
      ROWS.map((row) => ({ ...row, workerName: "w-x" })),
    );

    expect(workerNames(html)).toEqual(["w-x"]);
    expect(html).not.toContain("Unknown user");
  });
});
