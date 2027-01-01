// /operator/workers 列表页的渲染测试（#2847）：行内下 Ban 表单的到期日
// 说明写明含当天（en "(inclusive)"、zh-CN「（含当天）」，口径同 Worker
// 端横幅 worker.ban.until，#2846）。说明经 Field 的 aria-describedby 下
// 发，用 descriptionByLabel 按标签取可访问描述、断言完整固定文案——文案
// 改动或去掉 help 都会变红。写法照 operator.workers.$id.render.test.tsx。
// 已 Ban 行解除理由的 400 落回对应行（#3694，ORG-037）：invalid_reason
// 时理由框 aria-invalid="true"、描述里带上与下 Ban 相同的错误提示，错误
// 只落在提交的那一行、不串到别的行。页顶搜索框（#3806，#3736 拆 3/3）：
// GET 表单回显规范化后的 q、特殊字符按文本转义；有搜索词而没有匹配行时
// 空态换成「没有匹配的工人」，不带搜索词时仍是「还没有工人」。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import type { Lang } from "../i18n";
import {
  buttonTagsByName,
  descriptionByLabel,
  formTags,
  inputTagsByName,
  unescapeEntities,
} from "../test/markup";
import OperatorWorkersPage from "./operator.workers";

/** 与 loader 下发一致：行里只有 id 和展示串（见 operator.workers.tsx）。 */
type LoaderData = {
  lang: Lang;
  /** 回显的搜索词：loader 规范化后的值，规范化失败是空串。 */
  q: string;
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
    const html = renderPage({ lang: "en", q: "", rows: [NOT_BANNED_ROW] });

    // descriptionByLabel 取不到 label / 控件时返回 undefined，说明文案被
    // 整个去掉时返回 ""——两种都让下面的全等断言变红。
    expect(
      descriptionByLabel(html, "Expiry date (optional)"),
    ).toBe(
      "The ban lasts through this day (inclusive) in NZ time. Leave empty for a ban without an expiry.",
    );
  });

  it("zh-CN：同一说明是含「（含当天）」的完整文案", () => {
    const html = renderPage({ lang: "zh-CN", q: "", rows: [NOT_BANNED_ROW] });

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
      { lang, q: "", rows },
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
    const html = renderPage({ lang: "en", q: "", rows: [BANNED_ROW] });

    expect(descriptionByLabel(html, "Reason")).toBe(
      "The worker will see this reason.",
    );
    expect(reasonTextareaTag(html)).not.toContain("aria-invalid");
  });
});

describe("/operator/workers 列表页：搜索框回显 q（#3806）", () => {
  const SEARCH_LABEL = { en: "Search workers", "zh-CN": "搜索工人" } as const;
  const PLACEHOLDER = {
    en: "Name or last digits of phone",
    "zh-CN": "显示名或手机号后几位",
  } as const;
  const SUBMIT = { en: "Search", "zh-CN": "搜索" } as const;

  /** 搜索框的 <input> 开标签：页面恰好一个 name="q" 的输入框。 */
  function searchInputTag(html: string): string {
    const tags = inputTagsByName(html, "q");
    expect(tags).toHaveLength(1);
    return tags[0]!;
  }

  /** 文字等于 label 的 <label> 的 for 值：拿不到时断言当场红。 */
  function labelFor(html: string, label: string): string {
    const pattern = new RegExp(
      `<label\\b[^>]*for="([^"]+)"[^>]*>${label}<\\/label>`,
    );
    const match = pattern.exec(html);
    expect(match, `应有文字为「${label}」的 label`).not.toBeNull();
    return match![1]!;
  }

  it.each(["en", "zh-CN"] as const)(
    "%s：GET 表单指向 /operator/workers，输入框回显 q、带 label 与占位提示，提交按钮是 Search",
    (lang) => {
      const html = renderPage({ lang, q: "Aroha", rows: [] });

      // 没有行就没有行内 Ban 表单：页面上唯一的 form 就是搜索条，GET、
      // 只筛数据、没有副作用（同 operator.audit-log 的筛选条）。
      const forms = formTags(html);
      expect(forms).toHaveLength(1);
      expect(forms[0]).toContain('method="get"');
      expect(forms[0]).toContain('action="/operator/workers"');

      const input = searchInputTag(html);
      expect(input).toContain('type="search"');
      expect(input).toContain(`id="${labelFor(html, SEARCH_LABEL[lang])}"`);
      expect(input).toContain(`placeholder="${PLACEHOLDER[lang]}"`);
      expect(input).toContain('value="Aroha"');

      const submit = buttonTagsByName(html, SUBMIT[lang]);
      expect(submit).toHaveLength(1);
      expect(submit[0]).toContain('type="submit"');
    },
  );

  it("规范化失败的空 q 回显成空输入框，不残留上一次的搜索词", () => {
    const html = renderPage({ lang: "en", q: "", rows: [] });

    const input = searchInputTag(html);
    // 服务端渲染的输入框值是空串：规范化失败不把原始串回写到页面。
    expect(input).toContain('value=""');
  });

  it("q 里的 HTML 特殊字符按文本转义回显，不拼进标记", () => {
    const q = '\"><script>alert(1)</script>';
    const html = renderPage({ lang: "en", q, rows: [] });

    // 先确认这段串真的回显进了 value（否则下面的否定断言是空过）。
    const input = searchInputTag(html);
    expect(unescapeEntities(input)).toContain(`value="${q}"`);
    // value 属性是整体转义后的这一段：引号、尖括号都是实体，属性没有被
    // 提前闭合（只转义一部分时这段全等就不成立）。
    expect(input).toContain(
      'value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"',
    );
    expect(html).not.toContain("<script");
  });
});

describe("/operator/workers 列表页：有搜索词而没有匹配行（#3806）", () => {
  /** 表体里每个单元格的文字；空态只有一行一个格。 */
  function cellTexts(html: string): string[] {
    return [...html.matchAll(/<td\b[^>]*>([^<]*)<\/td>/g)].map((match) =>
      unescapeEntities(match[1]!),
    );
  }

  it.each(["en", "zh-CN"] as const)(
    "%s：q 非空且无行，空态是「没有匹配的工人」，不是「还没有工人」",
    (lang) => {
      const html = renderPage({ lang, q: "Nobody", rows: [] });

      expect(cellTexts(html)).toEqual([
        lang === "en" ? "No matching workers" : "没有匹配的工人",
      ]);
      expect(html).not.toContain(
        lang === "en" ? "No workers yet." : "还没有工人。",
      );
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "%s：基线——q 为空且无行，空态仍是「还没有工人」，不出现搜索空态文案",
    (lang) => {
      const html = renderPage({ lang, q: "", rows: [] });

      expect(cellTexts(html)).toEqual([
        lang === "en" ? "No workers yet." : "还没有工人。",
      ]);
      expect(html).not.toContain(
        lang === "en" ? "No matching workers" : "没有匹配的工人",
      );
    },
  );

  it("有搜索词且有匹配行：照常列出行，不出现任何空态文案", () => {
    const html = renderPage({ lang: "en", q: "Ban", rows: [NOT_BANNED_ROW] });

    // 行里还有行内 Ban 表单的输入框；这里只断言行名在、两种空态都不在。
    const nameCells = html.match(
      /<td\b[^>]*>\s*<a\b[^>]*>Ban Form Worker 2847<\/a>/g,
    );
    expect(nameCells).toHaveLength(1);
    expect(html).not.toContain("No matching workers");
    expect(html).not.toContain("No workers yet.");
  });
});
