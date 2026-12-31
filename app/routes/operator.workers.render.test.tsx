// /operator/workers 列表页的渲染测试（#2847）：行内下 Ban 表单的到期日
// 说明写明含当天（en "(inclusive)"、zh-CN「（含当天）」，口径同 Worker
// 端横幅 worker.ban.until，#2846）。说明经 Field 的 aria-describedby 下
// 发，用 descriptionByLabel 按标签取可访问描述、断言完整固定文案——文案
// 改动或去掉 help 都会变红。写法照 operator.workers.$id.render.test.tsx。
// 已 Ban 行解除理由的 400 落回对应行（#3694，ORG-037）：invalid_reason
// 时理由框 aria-invalid="true"、描述里带上与下 Ban 相同的错误提示，错误
// 只落在提交的那一行、不串到别的行。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import type { Lang } from "../i18n";
import { buttonTagsByName, descriptionByLabel } from "../test/markup";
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

/** 一条已被 Ban 的行：行内渲染解除表单（只有理由，无到期日）。 */
const BANNED_ROW: LoaderData["rows"][number] = {
  id: "w-unban-hint-3694",
  name: "Unban Hint Worker 3694",
  banned: true,
  statusLabel: "Banned",
  expiresLabel: "No expiry",
};

function renderPage(input: LoaderData, actionData?: unknown): string {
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
        ...(actionData === undefined
          ? {}
          : { actionData: { "routes/operator.workers": actionData } }),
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

describe("/operator/workers 已 Ban 行：解除理由错误的 400 落回对应行（#3694，ORG-037）", () => {
  const REASON_ERROR_EN =
    "The reason is invalid. Enter text that is not empty and contains no control characters.";
  const REASON_ERROR_ZH = "理由不合法：不能为空，也不能包含控制字符。";

  /** 已 Ban 行 + 解除提交的 invalid_reason（action 按 workerId 落回）。 */
  function renderUnbanError(lang: Lang, rows = [BANNED_ROW]): string {
    return renderPage(
      { lang, rows },
      { workerId: BANNED_ROW.id, error: "invalid_reason" },
    );
  }

  /** 理由框的开标签；Field 的 aria-invalid / aria-describedby 都在这里。 */
  function reasonTextareaTag(html: string): string {
    const tag = /<textarea\b[^>]*name="reason"[^>]*>/.exec(html);
    expect(tag).not.toBeNull();
    return tag![0];
  }

  it("en：理由框 aria-invalid=true，描述 = help + 与下 Ban 相同的错误提示", () => {
    const html = renderUnbanError("en");

    // 这一行渲染的是解除表单（Unban 按钮恰好一个），错误挂在它身上。
    expect(buttonTagsByName(html, "Unban")).toHaveLength(1);
    // descriptionByLabel 取不到 label / 控件时 undefined、去掉描述时 ""，
    // 全等断言对 help 或错误提示任何一段缺失都变红。
    expect(descriptionByLabel(html, "Reason")).toBe(
      "The worker will see this reason. " + REASON_ERROR_EN,
    );
    expect(reasonTextareaTag(html)).toContain('aria-invalid="true"');
  });

  it("zh-CN：同一提示挂在理由框的描述里", () => {
    const html = renderUnbanError("zh-CN");

    expect(buttonTagsByName(html, "解除")).toHaveLength(1);
    expect(descriptionByLabel(html, "理由")).toBe(
      "工人会看到这段理由。 " + REASON_ERROR_ZH,
    );
    expect(reasonTextareaTag(html)).toContain('aria-invalid="true"');
  });

  it("错误只落在提交的那一行：另一行的理由框不带 aria-invalid", () => {
    const html = renderUnbanError("en", [BANNED_ROW, NOT_BANNED_ROW]);

    // 两行各一个理由框，只有被提交的（已 Ban）行带 aria-invalid；不带时
    // Field 不下发这个属性，计数对行间串扰（error 按 workerId 对错行）
    // 变红。
    const invalidTextareas =
      html.match(/<textarea\b[^>]*aria-invalid="true"[^>]*>/g) ?? [];
    expect(invalidTextareas).toHaveLength(1);
    expect(buttonTagsByName(html, "Unban")).toHaveLength(1);
    expect(buttonTagsByName(html, "Ban")).toHaveLength(1);
  });

  it("基线：没有 actionData 错误时理由框不带 aria-invalid，描述只有 help", () => {
    const html = renderPage({ lang: "en", rows: [BANNED_ROW] });

    expect(descriptionByLabel(html, "Reason")).toBe(
      "The worker will see this reason.",
    );
    expect(reasonTextareaTag(html)).not.toContain("aria-invalid");
  });
});
