// /operator/workers/:id 详情页的渲染测试（#1940）：页头有返回列表的链接
//（en "Back to workers"、zh-CN「返回列表」，复用 operator.workers.detail.back），
// 链接指向 /operator/workers。行数据已在服务端按语言拼好（loader 契约见
// operator.workers.$id.test.ts），这里手拼 loaderData 直接渲染页面组件，
// 写法照 operator.warranty-claims.$claimId.test.ts 的 createRoutesStub。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import type { Lang } from "../i18n";
import type { WorkerIdentityView } from "../operator/worker-identity-section";
import {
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
};

/** 身份核验区块（#2649）不是这里的测点：给一份「未提交」的最小视图。 */
const NO_IDENTITY: WorkerIdentityView = {
  status: "none",
  pendingResubmission: false,
  details: null,
  workRights: { type: null, visaExpiresOn: null, reviewedAt: null },
  hold: null,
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

function renderPage(input: Omit<LoaderData, "identity">): string {
  const data: LoaderData = { ...input, identity: NO_IDENTITY };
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
