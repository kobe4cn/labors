// smoke:prod 的照片存储接线（#1356，#1302 的 E1）的守护测试。
//
// smoke:prod 自己不经过服务进程读写照片：把 spawnServer 里的 S3_* 接线挪到
// ...envOverrides 之后、或让两处预置照片不走同一个桩，冒烟照样全绿，而
// 服务端的 /photos/:ref 读不到预置的照片（浏览器上传照片、/photos/:ref
// 取回的生产构建由 e2e 验证）。接线只在这一个脚本的源码里，脚本一 import
// 就 build、起服务，没法经公开接口观察，所以照 app/conventions.test.ts 的
// 做法读源码断言。#1357 起 DiskPhotoStore 已删、S3_* 是必填项：把 S3_*
// 接线整个删掉时服务进程直接拒绝启动（app/config/external-services.test.ts
// 守这条），「源码里没有磁盘存储」的断言留着当回归守卫。
//
// 地址补全接线（#1358、#1360，#1302 的 E2）同理：冒烟没有用例打地址查询，
// 把 spawnServer 里的 ...addressFinderEnv(apiStub()) 换成不带上游地址的假
// 凭据、或漏起外部服务桩，冒烟照样全绿——而服务进程会带着假 Key 去请求
// 官方地址。（显式置空 ADDRESSFINDER_KEY / ADDRESSFINDER_SECRET 不会全绿：
// #1360 起缺凭据拒绝启动。）
//
// 翻译接线（#1359，#1302 的 E2）同理：冒烟不断言桩收到的翻译请求（可能一条
// 都收不到），把 spawnServer 里的 GOOGLE_TRANSLATE_* 换回显式置空（翻译
// 关闭，#1551 的旧写法）或删掉，冒烟照样全绿——删掉后服务进程会回落去读
// 本地 .env 里的真 Key、真调 Google 翻译。
//
// Web 入口（#3987）同理：新入口是照 @react-router/serve 的 cli.js 搭的，把
// spawnServer 的默认入口换回 react-router-serve、或把 [4/12] 的对照从 main
// 里摘掉，冒烟照样全绿——而它就不再验证 npm run start 实际起的那个入口。
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./smoke-prod.ts", import.meta.url), "utf8");

/** ProdServer.spawnServer 的函数体：服务进程的 env 只在这里构造。 */
function spawnServerBody(): string {
  return sliceOf("private static spawnServer(", "static async start(");
}

/** 源码里从 startMarker 到它之后第一个 endMarker 的一段。 */
function sliceOf(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  // 定位不到就让断言失败：否则 indexOf 在空串上返回 -1，下面的断言会空过。
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf(endMarker, start + startMarker.length);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("smoke:prod 的照片存储接线", () => {
  it("起的服务进程的 env 带指向进程内 S3 桩的 S3_*", () => {
    expect(spawnServerBody()).toContain("...s3Env(stub())");
  });

  it("S3_* 排在 ...envOverrides 之前：个别服务仍能显式改写变量", () => {
    const body = spawnServerBody();
    const s3 = body.indexOf("...s3Env(stub())");
    const overrides = body.indexOf("...envOverrides");
    expect(s3).toBeGreaterThan(-1);
    expect(overrides).toBeGreaterThan(s3);
  });

  it("两处预置照片都走指向同一个桩的 photoStore()；源码里没有磁盘照片存储", () => {
    expect(source).not.toContain("DiskPhotoStore");
    expect(source.match(/photos: photoStore\(\)/g)).toHaveLength(2);
  });
});

describe("smoke:prod 的地址补全接线", () => {
  it("起的服务进程的 env 带指向进程内外部服务桩的 ADDRESSFINDER_*", () => {
    expect(spawnServerBody()).toContain("...addressFinderEnv(apiStub())");
  });

  it("ADDRESSFINDER_* 排在 ...envOverrides 之前：个别服务仍能显式改写变量", () => {
    const body = spawnServerBody();
    const addressFinder = body.indexOf("...addressFinderEnv(apiStub())");
    const overrides = body.indexOf("...envOverrides");
    expect(addressFinder).toBeGreaterThan(-1);
    expect(overrides).toBeGreaterThan(addressFinder);
  });

  it("凭据和上游地址只经 addressFinderEnv(apiStub()) 给一次（显式置空凭据服务起不来，#1360）", () => {
    expect(source).not.toMatch(/ADDRESSFINDER_(KEY|SECRET)\s*:/);
    expect(source.match(/\.\.\.addressFinderEnv\(apiStub\(\)\)/g)).toHaveLength(1);
  });

  it("外部服务桩先于 main() 起、finally 里在停完服务之后关", () => {
    const start = source.indexOf("externalApiStub = await startExternalApiStub();");
    const main = source.indexOf("await main();");
    // 定位不到就让断言失败：否则 indexOf 返回 -1，下面的比较会空过。
    expect(start).toBeGreaterThan(-1);
    expect(main).toBeGreaterThan(start);
    const final = source.indexOf("} finally {", main);
    const close = source.lastIndexOf("await externalApiStub?.close()");
    expect(final).toBeGreaterThan(main);
    expect(close).toBeGreaterThan(final);
  });
});

describe("smoke:prod 的翻译接线（#1359，#1302 的 E2）", () => {
  it("起的服务进程的 env 带指向进程内外部服务桩的 GOOGLE_TRANSLATE_*（#1551：不回落去读本地 .env 的真 Key）", () => {
    expect(spawnServerBody()).toContain("...googleTranslateEnv(apiStub())");
  });

  it("GOOGLE_TRANSLATE_* 排在 ...envOverrides 之前：个别服务仍能显式改写变量", () => {
    const body = spawnServerBody();
    const translate = body.indexOf("...googleTranslateEnv(apiStub())");
    const overrides = body.indexOf("...envOverrides");
    expect(translate).toBeGreaterThan(-1);
    expect(overrides).toBeGreaterThan(translate);
  });

  it("不再显式置空 GOOGLE_TRANSLATE_API_KEY，也不在别处另写 GOOGLE_TRANSLATE_*：置空会把翻译关掉", () => {
    expect(source).not.toMatch(/GOOGLE_TRANSLATE_API_(KEY|BASE)\s*:/);
    expect(source.match(/\.\.\.googleTranslateEnv\(apiStub\(\)\)/g)).toHaveLength(
      1,
    );
  });
});

describe("smoke:prod 的 Web 入口（#3987）", () => {
  it("默认起的是 npm run start 的新入口：build/scheduler/web-server-cli.js 加服务端产物，cwd 是仓库根目录", () => {
    const body = spawnServerBody();
    expect(body).toContain(
      "[launch.entry ?? WEB_SERVER_ENTRY, launch.buildPath ?? SERVER_BUILD]",
    );
    expect(body).toContain("cwd: launch.cwd ?? ROOT");
    expect(source).toContain(
      'const WEB_SERVER_ENTRY = join(ROOT, "build", "scheduler", "web-server-cli.js");',
    );
    expect(source).toContain('const SERVER_BUILD = "./build/server/index.js";');
  });

  it("react-router-serve 的路径只出现一处：[4/12] 对照用的常量", () => {
    expect(source.match(/"serve", "bin\.cjs"/g)).toHaveLength(1);
    expect(source).toContain(
      'const REACT_ROUTER_SERVE = join(ROOT, "node_modules", "@react-router", "serve", "bin.cjs");',
    );
  });

  it("[4/12] 的对照接在 main 里：拿正在跑的那台新入口和同一份构建上的 react-router-serve 比", () => {
    expect(source.match(/await checkMatchesReactRouterServe\(normal, jsAsset\);/g))
      .toHaveLength(1);
    const compare = sliceOf(
      "async function checkMatchesReactRouterServe(",
      "async function main(): Promise<void> {",
    );
    // 对照的那台显式换成旧入口，环境变量和新入口走同一份代码。
    expect(compare).toContain("{ entry: REACT_ROUTER_SERVE }");
    expect(compare).toContain("{ ...inLayout, entry: REACT_ROUTER_SERVE }");
    // 验收标准点名的几项各自断言到具体的值。
    expect(compare).toContain('expected: ["content-encoding", "gzip"]');
    expect(compare).toContain(
      'expected: ["cache-control", "public, max-age=31536000, immutable"]',
    );
    expect(compare).toContain('"public, max-age=3600"');
    expect(compare).toContain("x-powered-by");
    // 访问日志：对照专用地址在两个入口上各恰好一行，格式是 morgan tiny。
    expect(compare).toContain("404 - - \\d+(?:\\.\\d+)? ms$/");
    expect(compare).toContain("恰好一行，是 morgan tiny 的格式");
  });

  it("对照比的是状态码和全部响应头，只放过 date 和 keep-alive", () => {
    const profile = sliceOf("function responseProfile(", "async function loggedLines(");
    expect(profile).toContain("{ ...result.headers }");
    expect(profile).toContain("result.status");
    expect(profile.match(/delete headers[^;]*;/g)).toEqual([
      "delete headers.date;",
      'delete headers["keep-alive"];',
    ]);
  });

  it("[3/12] 查接线：start 脚本、Dockerfile 的 CMD、冒烟起的入口就是 start 里的参数", () => {
    expect(source).toContain("await checkWebServerWiring();");
    const wiring = sliceOf(
      "async function checkWebServerWiring(): Promise<void> {",
      "interface ProdServerLaunch {",
    );
    expect(wiring).toContain(
      'start === "node build/scheduler/web-server-cli.js ./build/server/index.js"',
    );
    expect(wiring).toContain(`'CMD ["npm", "run", "start"]'`);
    expect(wiring).toContain("join(ROOT, entry) === WEB_SERVER_ENTRY");
    expect(wiring).toContain("buildPath === SERVER_BUILD");
  });
});
