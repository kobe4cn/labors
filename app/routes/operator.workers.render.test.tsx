// /operator/workers 列表页的渲染测试（#2847）：行内下 Ban 表单的到期日
// 说明写明含当天（en "(inclusive)"、zh-CN「（含当天）」，口径同 Worker
// 端横幅 worker.ban.until，#2846）。说明经 Field 的 aria-describedby 下
// 发，用 descriptionByLabel 按标签取可访问描述、断言完整固定文案——文案
// 改动或去掉 help 都会变红。写法照 operator.workers.$id.render.test.tsx。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import type { Lang } from "../i18n";
import { descriptionByLabel } from "../test/markup";
import OperatorWorkersPage from "./operator.workers";

/** 与 loader 下发一致：行里只有 id 和展示串（见 operator.workers.tsx）。 */
type LoaderData = {
  lang: Lang;
  rows: Array<{
    id: string;
    name: string;
    banned: boolean;
    statusLabel: string;
    expiresLabel: string;
  }>;
};

/** 一条未被 Ban 的行：行内渲染下 Ban 表单（理由 + 可选到期日）。 */
const NOT_BANNED_ROW: LoaderData["rows"][number] = {
  id: "w-ban-form-2847",
  name: "Ban Form Worker 2847",
  banned: false,
  statusLabel: "Not banned",
  expiresLabel: "—",
};

function renderPage(input: LoaderData): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.workers",
      path: "/operator/workers",
      Component: OperatorWorkersPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/workers"]}
      hydrationData={{
        loaderData: { "routes/operator.workers": input },
      }}
    />,
  );
}

describe("/operator/workers 列表页：Ban 表单到期日说明写明含当天（#2847）", () => {
  it("en：到期日输入的说明是含 (inclusive) 的完整文案", () => {
    const html = renderPage({ lang: "en", rows: [NOT_BANNED_ROW] });

    // descriptionByLabel 取不到 label / 控件时返回 undefined，说明文案被
    // 整个去掉时返回 ""——两种都让下面的全等断言变红。
    expect(
      descriptionByLabel(html, "Expiry date (optional)"),
    ).toBe(
      "The ban lasts through this day (inclusive) in NZ time. Leave empty for a ban without an expiry.",
    );
  });

  it("zh-CN：同一说明是含「（含当天）」的完整文案", () => {
    const html = renderPage({ lang: "zh-CN", rows: [NOT_BANNED_ROW] });

    expect(descriptionByLabel(html, "到期日（可选）")).toBe(
      "Ban 持续到新西兰时间这一天（含当天）。不填则不设到期日，直到解除。",
    );
  });
});
