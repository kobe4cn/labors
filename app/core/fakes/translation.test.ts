// RecordingTranslator 的并发计数（#1331，#1330 验收的后续）：calls 只记
// 调用顺序，分不出「先全发出去再挨个 await」和「串行 await」——两条路
// 记下来的顺序一样。替身在每次调用里让出一次 microtask，并记下同时在跑
// 的请求数的最大值，路由测试据此断言翻译是串行的（#806 的决定：翻译
// 缓存在事务里占着连接，不许并发）。

import { describe, expect, it } from "vitest";

import { RecordingTranslator } from "./translation";

describe("RecordingTranslator：同时在跑的翻译请求数（#1331）", () => {
  it("并发调用（Promise.all）两次：maxInFlight 为 2——计数能测出并发，串行断言不是恒真", async () => {
    const translator = new RecordingTranslator();

    await Promise.all([
      translator.translate("Garden tidy-up", "zh-CN"),
      translator.translate("All done.", "zh-CN"),
    ]);

    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
      { text: "All done.", toLang: "zh-CN" },
    ]);
    expect(translator.maxInFlight).toBe(2);
  });

  it("串行 await 两次：maxInFlight 为 1，calls 与返回值照旧", async () => {
    const translator = new RecordingTranslator();

    const first = await translator.translate("Garden tidy-up", "zh-CN");
    const second = await translator.translate("All done.", "zh-CN");

    expect(first).toBe("[zh-CN] Garden tidy-up");
    expect(second).toBe("[zh-CN] All done.");
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
      { text: "All done.", toLang: "zh-CN" },
    ]);
    expect(translator.maxInFlight).toBe(1);
  });

  it("并发之后再串行调用：maxInFlight 保留峰值 2，不随之后的调用回落", async () => {
    const translator = new RecordingTranslator();

    await Promise.all([
      translator.translate("Garden tidy-up", "zh-CN"),
      translator.translate("All done.", "zh-CN"),
    ]);
    await translator.translate("Not clean.", "zh-CN");

    expect(translator.calls).toHaveLength(3);
    expect(translator.maxInFlight).toBe(2);
  });
});
