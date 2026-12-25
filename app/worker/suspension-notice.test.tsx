// WorkerSuspensionNotice 的渲染测试（#2815 X9）：三种暂停原因各断言
// 标题与对应原因的完整正文（含恢复时刻），en 与 zh-CN 各一遍；正文
// 三条键与 Job 详情共用（grabRejected.suspended.*），这里钉住列表横幅
// 选中的是同一条文案。suspension 为 null（没被暂停 / 暂停已到期 /
// 同时被 Ban）时整段输出为空。锚点 id="suspension" 整页只能有一个，
// 由组件自己保证。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { t, type Lang } from "../i18n";
import { fillTemplate } from "../i18n/template";
import {
  WorkerSuspensionNotice,
  type WorkerSuspension,
} from "./suspension-notice";

const UNTIL_TEXT = "17 Jan 2027, 9:00 pm";

const CAUSES: Array<{
  cause: WorkerSuspension["cause"];
  bodyKey: `worker.jobDetail.grabRejected.suspended.${WorkerSuspension["cause"]}`;
}> = [
  {
    cause: "abandonment",
    bodyKey: "worker.jobDetail.grabRejected.suspended.abandonment",
  },
  { cause: "noShow", bodyKey: "worker.jobDetail.grabRejected.suspended.noShow" },
  { cause: "mixed", bodyKey: "worker.jobDetail.grabRejected.suspended.mixed" },
];

const LANGS = ["en", "zh-CN"] as const satisfies readonly Lang[];

describe("WorkerSuspensionNotice", () => {
  for (const lang of LANGS) {
    for (const { cause, bodyKey } of CAUSES) {
      it(`${lang}：${cause}——标题与该原因的完整正文（含恢复时刻）按元素齐全`, () => {
        const html = renderToStaticMarkup(
          <WorkerSuspensionNotice
            lang={lang}
            suspension={{ cause, untilText: UNTIL_TEXT }}
          />,
        );

        // 锚点恰好一处。
        expect(html.match(/id="suspension"/g)).toHaveLength(1);
        // 标题是 Alert 的标题段；正文整段（{until} 位置在内）占一个
        // <p>（不只整页搜字，碰巧出现同样词汇的别处漏渲染要能变红）。
        // en 正文带撇号，React 文本节点转义成 &#x27;，期望值同样转义。
        expect(html).toContain(
          `<p class="font-semibold">${t(lang, "worker.jobs.suspension.title")}</p>`,
        );
        const body = fillTemplate(t(lang, bodyKey), {
          until: UNTIL_TEXT,
        }).replaceAll("'", "&#x27;");
        expect(html).toContain(`<p>${body}</p>`);
      });
    }
  }

  it("suspension 为 null 时输出为空（不渲染锚点）", () => {
    const html = renderToStaticMarkup(
      <WorkerSuspensionNotice lang="en" suspension={null} />,
    );

    expect(html).toBe("");
  });
});
