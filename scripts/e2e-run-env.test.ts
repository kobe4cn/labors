// e2e/run.ts 给生产服务进程的环境变量的守护测试（#1551）。
//
// 下游模块（translator.server.ts 等）在变量为 undefined 时会读本地 .env；
// 宿主机 .env 配了真 GOOGLE_TRANSLATE_API_KEY 时，e2e 服务会真调 Google
// 翻译，Job 标题被译掉，断言英文原文的用例就挂（也违反 #441「测试和 CI 用
// fake、不依赖外部网络」）。CI 没有 .env，漏设也照样全绿，所以照
// scripts/smoke-prod.test.ts 的做法读源码断言。放在 scripts/ 下：e2e/** 被
// Vitest 的 exclude 排掉了。
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../e2e/run.ts", import.meta.url), "utf8");

/** 起生产服务进程的那次 ProdServer.start 调用的参数：服务进程的 env 只在这里构造。 */
function serverStartCall(): string {
  const start = source.indexOf('ProdServer.start("labors-e2e"');
  // 定位不到就让断言失败：否则 indexOf 返回 -1，下面的断言会空过。
  expect(start).toBeGreaterThan(-1);
  // 以服务就绪日志为终点，不找 "});"：env 对象里以后出现嵌套的 "});" 会提前截断。
  const end = source.indexOf("console.log(`生产服务就绪", start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("e2e 服务进程不读宿主机 .env 里的翻译 Key（#1551）", () => {
  it("GOOGLE_TRANSLATE_API_KEY 显式置空", () => {
    expect(serverStartCall()).toContain('GOOGLE_TRANSLATE_API_KEY: ""');
  });
});
