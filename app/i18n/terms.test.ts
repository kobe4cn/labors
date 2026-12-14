import { describe, expect, it } from "vitest";

import { dictionaries, t, type MessageKey } from "./index";
import {
  findTermHits,
  ZH_CN_STATUS_TERMS,
  ZH_CN_TERM_ALLOWLIST,
  ZH_CN_TRANSLATED_TERMS,
} from "./terms";

describe("zh-CN 译名表自动检查（#1172）", () => {
  // 主检查：zh-CN 字典的全部值里不允许出现译名表「译成中文」栏的英文术语
  //（词边界、大小写敏感）与中文禁用词。失败时 diff 里就是 key + 命中的词。
  it("zh-CN 字典的值不含译成中文栏的英文术语与中文禁用词", () => {
    expect(
      findTermHits(dictionaries["zh-CN"], ZH_CN_TERM_ALLOWLIST),
      "发现英文常用术语或旧译写回 zh-CN 文案",
    ).toEqual([]);
  });

  // 「去掉检查就变红」的正例：三种写回形态各返回对应的 {key, term}。
  it("英文术语按词边界命中，返回 key 和命中的词", () => {
    expect(findTermHits({ "t.worker": "将向Worker支付" })).toEqual([
      { key: "t.worker", term: "Worker" },
    ]);
    expect(findTermHits({ "t.accept": "确认 Accept" })).toEqual([
      { key: "t.accept", term: "Accept" },
    ]);
  });

  it("中文禁用词命中，返回 key 和旧译", () => {
    expect(findTermHits({ "t.tier": "按档位" })).toEqual([
      { key: "t.tier", term: "档位" },
    ]);
  });

  // 反例（不误伤）：Accept 只在整词出现时报，Acceptance 里不报；
  // Auto-Grab Rule 里的 Grab 被连字符挡住。
  it("词边界不误伤：Acceptance 不报 Accept、Auto-Grab Rule 不报 Grab", () => {
    expect(findTermHits({ "t.acc": "验收 Acceptance" })).toEqual([
      { key: "t.acc", term: "Acceptance" },
    ]);
    expect(findTermHits({ "t.rule": "Auto-Grab Rule" })).toEqual([]);
  });

  // 允许清单按 (key, term) 成对跳过，同 key 的其他术语照常报。
  it("允许清单里的 (key, term) 被跳过", () => {
    const allowlist: { key: string; term: string; reason: string }[] = [
      { key: "t.worker", term: "Worker", reason: "测试用例外" },
    ];
    const hits = findTermHits(
      {
        "t.worker": "将向Worker支付",
        "t.other": "按档位",
      },
      allowlist,
    );
    expect(hits).toEqual([{ key: "t.other", term: "档位" }]);
  });

  // 状态译名钉住：与字典里的 `common.status.*` 一致，改了任何一边都红。
  it("ZH_CN_STATUS_TERMS 每条与 zh-CN 字典的状态文案一致", () => {
    for (const { status, zhCN } of ZH_CN_STATUS_TERMS) {
      const key = `common.status.${status}`;
      expect(Object.hasOwn(dictionaries["zh-CN"], key), `字典缺 ${key}`).toBe(
        true,
      );
      expect(t("zh-CN", key as MessageKey), key).toBe(zhCN);
    }
  });

  // 译名表本体钉两条关键译法，防止表被悄悄改掉（其余由各页面的译名测试
  // 与字典扫描兜住）。
  it("译名表的关键译法与 #1115 定稿一致", () => {
    expect(ZH_CN_TRANSLATED_TERMS).toContainEqual({
      en: "Job",
      zhCN: "工单",
    });
    expect(ZH_CN_TRANSLATED_TERMS).toContainEqual({
      en: "Grab",
      zhCN: "抢单",
    });
  });
});
