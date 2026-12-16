// check-legal-final 判定逻辑的单元测试（#1717）：buildDraftReport 是纯函数，
// 这里不跑脚本本身；main 只是把 ok / exitCode / lines 打出来。
// 「有 draft 时输出列出完整文案名」一条是「去掉检查就变红」的哨兵：把
// buildDraftReport 里的 drafts.map 分支删掉，这条用的输入会拿不到文案名，
// 测试随之变红。
import { describe, expect, it } from "vitest";

import { draftLegalDocs } from "../app/legal";
import { buildDraftReport } from "./check-legal-final";

describe("buildDraftReport", () => {
  it("全部 final：ok、退出码 0", () => {
    const report = buildDraftReport([]);
    expect(report).toMatchObject({ ok: true, exitCode: 0 });
  });

  it("有 draft：退出码 1 且输出列出完整文案名", () => {
    const report = buildDraftReport(["privacy.en", "terms.zh-CN"]);
    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(1);
    const output = report.lines.join("\n");
    expect(output).toContain("privacy.en");
    expect(output).toContain("terms.zh-CN");
  });

  it("单份 draft 也照实列出", () => {
    const report = buildDraftReport(["terms.en"]);
    expect(report.exitCode).toBe(1);
    expect(report.lines.join("\n")).toContain("- terms.en");
  });
});

describe("buildDraftReport 接入真实文案", () => {
  it("当前四份文案都是 draft（#1717 占位）：报告不通过并列出全部文案名", () => {
    const drafts = draftLegalDocs();
    const report = buildDraftReport(drafts);
    expect(drafts).toEqual(
      ["privacy.en", "privacy.zh-CN", "terms.en", "terms.zh-CN"].sort(),
    );
    expect(report.ok).toBe(false);
    for (const name of drafts) {
      expect(report.lines.join("\n")).toContain(name);
    }
  });
});
