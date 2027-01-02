// bench-grab 的纯函数单测（#3752，#3684）：压测脚本本身不跑进 CI，只测
// 纯计算——响应分类、计数汇总与通过判定、命令行参数解析。.data 的响应体
// 是 turbo-stream 编码（不是 JSON），分类只看状态码和键名，不 JSON.parse。
// 验收标准 2 是 runbook 的一节，另有一组守卫：点名要写到的内容删掉任一条
// 就变红。
// 例外（#3989）：--target 模式缺 SESSION_SECRET 的预检写在 main() 里，纯函数
// 测不到，文件末尾起进程跑到那一步就退出；库地址指向没人听的端口，子进程
// 碰不到任何库。
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_CONNECTION_TIMEOUT_MS,
  MAX_CONNECTION_TIMEOUT_MS,
} from "../app/db/pool-config";
import { GRAB_LOCK_TIMEOUT_MS } from "../app/db/postgres-repository";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
} from "../app/test/malicious-inputs";
import { REQUEST_TIMEOUT_MS } from "./bench-worker-jobs";
import {
  acceptQueueLine,
  benchJobWindow,
  classifyGrabResponse,
  grabRequestTarget,
  locateResets,
  parseGrabArgs,
  parseListenQueues,
  probeProblem,
  targetHints,
  TARGET_EXCLUSIVE_FLAGS,
  tallyGrabResults,
} from "./bench-grab";

// 真实响应体（turbo-stream 编码，不是 JSON）：键名单独编成一个字符串，
// 值跟在后面。三条是从压测输出里原样抄的；unavailable / busy 按同一编码
// 形状写（action 里都是 data({ 键: true }, { status })）。
const REDIRECT_BODY =
  '[{"_1":2,"_3":4,"_5":6,"_7":6,"_8":6},"redirect","/worker/assignments/54ffdc29-d6b6-4b56-b30c-b60253c66f74","status",302,"revalidate",false,"reload","replace"]\n';
const TAKEN_BODY = '[{"_1":2},"data",{"_3":4},"taken",true]\n';
const GRAB_REJECTED_BODY =
  '[{"_1":2},"data",{"_3":4},"grabRejected","timeWindowOverlap"]\n';
const UNAVAILABLE_BODY = '[{"_1":2},"data",{"_3":4},"unavailable",true]\n';
const BUSY_BODY = '[{"_1":2},"data",{"_3":4},"busy",true]\n';

describe("classifyGrabResponse（#3752 验收标准 1）", () => {
  it("202 加 /worker/assignments/ 是抢单成功（.data 下的 redirect 是 202，不是 302）", () => {
    expect(
      classifyGrabResponse({ status: 202, body: REDIRECT_BODY }),
    ).toBe("success");
  });

  it("409 按键名区分 taken / grabRejected / unavailable", () => {
    expect(classifyGrabResponse({ status: 409, body: TAKEN_BODY })).toBe(
      "taken",
    );
    expect(
      classifyGrabResponse({ status: 409, body: GRAB_REJECTED_BODY }),
    ).toBe("grabRejected");
    expect(
      classifyGrabResponse({
        status: 409,
        body: '[{"_1":2},"data",{"_3":4},"grabRejected","credentialMissing","missing","scaffolding"]',
      }),
    ).toBe("grabRejected");
    expect(classifyGrabResponse({ status: 409, body: UNAVAILABLE_BODY })).toBe(
      "unavailable",
    );
  });

  it("503 加 busy 是系统繁忙（#3751：池耗尽 / 锁超时的可重试提示）", () => {
    expect(classifyGrabResponse({ status: 503, body: BUSY_BODY })).toBe("busy");
  });

  it("400 / 403 / 500 按状态码分类", () => {
    expect(classifyGrabResponse({ status: 400, body: "" })).toBe("invalidPrice");
    expect(classifyGrabResponse({ status: 403, body: "" })).toBe("forbidden");
    expect(classifyGrabResponse({ status: 500, body: "" })).toBe("serverError");
  });

  it("网络层失败计 0：ECONNRESET、超时、其他网络错误", () => {
    expect(
      classifyGrabResponse({ status: 0, body: "", errorCode: "ECONNRESET" }),
    ).toBe("econnreset");
    expect(classifyGrabResponse({ status: 0, body: "", errorCode: "timeout" })).toBe(
      "timeout",
    );
    expect(classifyGrabResponse({ status: 0, body: "", errorCode: "ETIMEDOUT" })).toBe(
      "timeout",
    );
    expect(
      classifyGrabResponse({ status: 0, body: "", errorCode: "ECONNREFUSED" }),
    ).toBe("otherNetwork");
  });

  it("预期外的响应归到 unexpected，不混进已知类别（否则判定会空过）", () => {
    expect(classifyGrabResponse({ status: 202, body: "[]"})).toBe("unexpected");
    expect(classifyGrabResponse({ status: 404, body: "" })).toBe("unexpected");
    expect(classifyGrabResponse({ status: 302, body: "" })).toBe("unexpected");
    expect(classifyGrabResponse({ status: 409, body: '{"somethingElse":1}' })).toBe(
      "unexpected",
    );
    expect(classifyGrabResponse({ status: 503, body: "" })).toBe("unexpected");
    expect(classifyGrabResponse({ status: 0, body: "" })).toBe("otherNetwork");
  });

  it("状态码优先于键名：taken 出现在 200 里不算已被抢", () => {
    expect(classifyGrabResponse({ status: 200, body: TAKEN_BODY })).toBe(
      "unexpected",
    );
  });

  it("键名要连双引号一起出现才算：原因文案里的、转义后嵌在字符串里的、不带引号的同一个词都不算", () => {
    for (const [status, name, value] of [
      [409, "taken", "true"],
      [409, "grabRejected", '"timeWindowOverlap"'],
      [409, "unavailable", "true"],
      [503, "busy", "true"],
    ] as const) {
      const encoded = `[{"_1":2},"data",{"_3":4},"${name}",${value}]`;
      expect(classifyGrabResponse({ status, body: encoded }), name).toBe(name);
      // 不带引号的同一个词
      expect(classifyGrabResponse({ status, body: name }), name).toBe(
        "unexpected",
      );
      // 整段响应体被转义后嵌在另一个字符串里（比如错误页把响应原样回显）
      expect(
        classifyGrabResponse({ status, body: JSON.stringify(encoded) }),
        name,
      ).toBe("unexpected");
    }
    expect(
      classifyGrabResponse({
        status: 409,
        body: '[{"_1":2},"data",{"_3":4},"grabRejected","taken-by-other-worker"]',
      }),
    ).toBe("grabRejected");
    expect(classifyGrabResponse({ status: 503, body: "Service busy" })).toBe(
      "unexpected",
    );
  });

  it("空串、控制字符、非 ASCII 近形字符、超长响应体都不抛错：对不上就归到 unexpected", () => {
    expect(classifyGrabResponse({ status: 409, body: "" })).toBe("unexpected");
    expect(classifyGrabResponse({ status: 202, body: "" })).toBe("unexpected");
    // TAB / LF / CR / NUL 插在键名里就不是这个键
    expect(
      classifyGrabResponse({
        status: 409,
        body: '[{"_1":2},"data",{"_3":4},"ta\tke\nn\rd"\0,true]',
      }),
    ).toBe("unexpected");
    expect(
      classifyGrabResponse({ status: 503, body: "bu\tsy\n\r\0" }),
    ).toBe("unexpected");
    // 控制字符在键名外面不影响（真实响应体末尾就带 \n）
    expect(
      classifyGrabResponse({ status: 409, body: `\r\n\0${TAKEN_BODY}` }),
    ).toBe("taken");
    // 用转义写的同形字符：\u0455 是西里尔字母 ѕ、\u0430 是西里尔字母 а，长得和
    // s / a 一样，但不是同一个键名
    expect(
      classifyGrabResponse({
        status: 503,
        body: '[{"_1":2},"data",{"_3":4},"bu\u0455y",true]',
      }),
    ).toBe("unexpected");
    expect(
      classifyGrabResponse({
        status: 409,
        body: '[{"_1":2},"data",{"_3":4},"t\u0430ken",true]',
      }),
    ).toBe("unexpected");
    // 2MB：键名在末尾照样认出来，不带引号的照样不认
    const padding = "x".repeat(2 * 1024 * 1024);
    expect(
      classifyGrabResponse({ status: 409, body: padding + TAKEN_BODY }),
    ).toBe("taken");
    expect(classifyGrabResponse({ status: 409, body: `${padding}taken` })).toBe(
      "unexpected",
    );
  });
});

describe("tallyGrabResults（#3752 验收标准 1）", () => {
  const losers = (count: number, outcome: "taken" | "busy") =>
    Array.from({ length: count }, () => outcome);

  it("恰好 1 个 success、其余 taken：通过，每类都有计数（没出现的是 0）", () => {
    const tally = tallyGrabResults(["success", ...losers(199, "taken")]);
    expect(tally.passed).toBe(true);
    expect(tally.failures).toEqual([]);
    expect(tally.counts.success).toBe(1);
    expect(tally.counts.taken).toBe(199);
    expect(tally.counts.busy).toBe(0);
    expect(tally.counts.econnreset).toBe(0);
  });

  it("taken 和 busy 混在一起也通过，busy 单独计数（验收要求分开计数）", () => {
    const tally = tallyGrabResults([
      "success",
      ...losers(150, "taken"),
      ...losers(49, "busy"),
    ]);
    expect(tally.passed).toBe(true);
    expect(tally.counts.taken).toBe(150);
    expect(tally.counts.busy).toBe(49);
  });

  it("2 个 success 不通过（同一张单只能有 1 条 Assignment）", () => {
    const tally = tallyGrabResults(["success", "success", ...losers(198, "taken")]);
    expect(tally.passed).toBe(false);
    expect(tally.failures).toEqual(["抢单成功 2 个（应恰好 1 个）"]);
  });

  it("0 个 success 也不通过", () => {
    const tally = tallyGrabResults(losers(200, "taken"));
    expect(tally.passed).toBe(false);
    expect(tally.failures).toEqual(["抢单成功 0 个（应恰好 1 个）"]);
  });

  it("有 1 个 500 就不通过，500 单独计数", () => {
    const tally = tallyGrabResults(["success", "serverError", ...losers(198, "taken")]);
    expect(tally.passed).toBe(false);
    expect(tally.counts.serverError).toBe(1);
    expect(tally.failures).toEqual(["服务器错误（500） 1 个"]);
  });

  it("有 1 个连接重置就不通过", () => {
    const tally = tallyGrabResults(["success", "econnreset", ...losers(198, "taken")]);
    expect(tally.passed).toBe(false);
    expect(tally.counts.econnreset).toBe(1);
    expect(tally.failures).toEqual(["连接重置（ECONNRESET） 1 个"]);
  });

  it("超时、其他网络错误、409 grabRejected / unavailable、预期外响应都不通过", () => {
    for (const outcome of [
      "timeout",
      "otherNetwork",
      "grabRejected",
      "unavailable",
      "invalidPrice",
      "forbidden",
      "unexpected",
    ] as const) {
      const tally = tallyGrabResults(["success", outcome, ...losers(198, "taken")]);
      expect(tally.passed, outcome).toBe(false);
      expect(tally.counts[outcome], outcome).toBe(1);
      expect(tally.failures, outcome).toHaveLength(1);
    }
  });

  it("多种问题同时出现时逐条列出原因", () => {
    const tally = tallyGrabResults([
      "success",
      "serverError",
      "serverError",
      "econnreset",
      "timeout",
      ...losers(195, "taken"),
    ]);
    expect(tally.passed).toBe(false);
    expect(tally.failures).toEqual([
      "服务器错误（500） 2 个",
      "连接重置（ECONNRESET） 1 个",
      "超时 1 个",
    ]);
  });

  it("空结果不通过（一个请求都没发出去不能算通过）", () => {
    const tally = tallyGrabResults([]);
    expect(tally.passed).toBe(false);
    expect(tally.failures).toEqual(["抢单成功 0 个（应恰好 1 个）"]);
  });
});

describe("locateResets（连接重置落在复用的连接还是新连接上）", () => {
  const request = (
    outcome: "taken" | "success" | "econnreset" | "timeout",
    reusedSocket: boolean,
  ) => ({ outcome, reusedSocket });

  it("没有重置时都是 0", () => {
    expect(
      locateResets([
        request("success", false),
        request("taken", true),
        request("timeout", true),
      ]),
    ).toEqual({ onReused: 0, onNew: 0 });
  });

  it("只数连接重置，按是否复用分开：复用 3、新连接 1", () => {
    expect(
      locateResets([
        request("econnreset", true),
        request("taken", false),
        request("econnreset", false),
        request("econnreset", true),
        request("timeout", true),
        request("econnreset", true),
      ]),
    ).toEqual({ onReused: 3, onNew: 1 });
  });

  it("两种来源分得开：全在复用连接上是 keep-alive 窗口，全在新连接上是服务端 / 内核", () => {
    expect(locateResets([request("econnreset", true)])).toEqual({
      onReused: 1,
      onNew: 0,
    });
    expect(locateResets([request("econnreset", false)])).toEqual({
      onReused: 0,
      onNew: 1,
    });
  });
});

describe("parseListenQueues（accept 队列长度，/proc/net/tcp）", () => {
  // 真实的 /proc/net/tcp 行：服务进程卡住事件循环、60 条连接排队时抄的
  // （端口 0x9C13 = 39955，rx_queue 0x3C = 60）。
  const header =
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode                                                      ";
  const listenWith60Queued =
    "   0: 0100007F:9C13 00000000:0000 0A 00000000:0000003C 00:00000000 00000000  1000        0 1126582 61 00000000bb9fa842 100 0 0 10 0";
  const listenDrained =
    "   0: 0100007F:9C13 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1126582 1 00000000bb9fa842 100 0 0 10 0";
  // 已 accept 的连接（服务端这一侧的本地端口也是 39955）：rx_queue 是还没读完的
  // 请求数据（128 字节），不是 accept 队列
  const established =
    "   1: 0100007F:9C13 0100007F:E4A2 01 00000000:00000080 00:00000000 00000000  1000        0 1126590 1 00000000bb9fa842 20 4 30 10 -1";
  const otherListen =
    "   2: 00000000:006F 00000000:0000 0A 00000000:00000001 00:00000000 00000000     0        0 11000 1 00000000bb9fa842 100 0 0 10 0";

  it("LISTEN 行的 rx_queue 是 accept 队列长度", () => {
    expect(
      parseListenQueues([header, listenWith60Queued, ""].join("\n"), [39955]),
    ).toEqual([{ port: 39955, queued: 60 }]);
  });

  it("队列清空后是 0；表头行、空行、非 LISTEN 行、没要的端口都不算", () => {
    expect(
      parseListenQueues(
        [header, listenDrained, established, otherListen, ""].join("\n"),
        [39955],
      ),
    ).toEqual([{ port: 39955, queued: 0 }]);
  });

  it("多个端口按文件里的顺序各出一行，文件里没有的端口不出现", () => {
    expect(
      parseListenQueues([listenWith60Queued, otherListen].join("\n"), [
        39955, 111, 40000,
      ]),
    ).toEqual([
      { port: 39955, queued: 60 },
      { port: 111, queued: 1 },
    ]);
  });

  it("格式不对的行不抛错也不凑数字：整行乱码、CRLF 行尾、地址缺冒号、端口或队列不是定长十六进制、缺列", () => {
    // 真实行的后面几列（定时器、重传、uid、inode……）照抄，只换要测的前几列
    const row = (sl: number, local: string, state: string, queue: string) =>
      `  ${sl}: ${local} 00000000:0000 ${state} ${queue} 00:00000000 00000000  1000        0 1126582 1 00000000bb9fa842 100 0 0 10 0`;
    const content = [
      header,
      "garbage \\ \0\t\r",
      `${listenWith60Queued}\r`,
      // 地址没有冒号：跳过
      row(3, "0100007F", "0A", "00000000:00000001"),
      // 端口不是十六进制、后面多了字符、小写：都不是要的端口，整行跳过
      row(4, "0100007F:ZZZZ", "0A", "00000000:00000001"),
      row(5, "0100007F:9C13ZZ", "0A", "00000000:00000001"),
      row(6, "0100007f:9c13", "0A", "00000000:00000001"),
      // 队列长度不是十六进制、后面多了字符、整列都没有：按 0 计，不认前半截
      row(7, "0100007F:9C13", "0A", "00000000:zzzz"),
      row(8, "0100007F:9C13", "0A", "00000000:0000003CZZ"),
      "   9: 0100007F:9C13 00000000:0000 0A",
      "",
    ].join("\n");
    // 用 JSON 比对：队列长度要是普通数字，NaN 在 JSON 里会变成 null，藏不住
    expect(JSON.stringify(parseListenQueues(content, [39955]))).toBe(
      '[{"port":39955,"queued":60},{"port":39955,"queued":0},{"port":39955,"queued":0},{"port":39955,"queued":0}]',
    );
    expect(parseListenQueues("", [39955])).toEqual([]);
    const longLine = "x".repeat(1024 * 1024);
    expect(
      parseListenQueues(`${longLine}\n${listenDrained}`, [39955]),
    ).toEqual([{ port: 39955, queued: 0 }]);
  });
});

describe("parseGrabArgs", () => {
  // toStrictEqual：不给 --target 时结果里连 target 这一项都没有，和加这个
  // 参数之前一字不差（#3989 验收标准 1「不给 --target 时行为不变」）。
  it("无参数：200 workers、2 个服务进程、池上限取环境变量、空闲 6000ms、keep-alive 关（修正后的客户端）", () => {
    expect(parseGrabArgs([], undefined)).toStrictEqual({
      workers: 200,
      servers: 2,
      poolMax: 10,
      connTimeoutMs: DEFAULT_CONNECTION_TIMEOUT_MS,
      idleMs: 6000,
      keepAlive: false,
      rounds: 1,
    });
  });

  it("--keep-alive off 是默认值；只有显式 on 才复用上一轮的空闲连接（复现连接重置用）", () => {
    expect(parseGrabArgs(["--keep-alive", "off"], undefined).keepAlive).toBe(
      false,
    );
    expect(parseGrabArgs(["--keep-alive", "on"], undefined).keepAlive).toBe(
      true,
    );
  });

  it("--pool-max 没给时沿用环境变量 PG_POOL_MAX", () => {
    expect(parseGrabArgs([], "16").poolMax).toBe(16);
  });

  it("-w / --servers / --pool-max / --idle-ms / --conn-timeout-ms / --rounds 设各数量", () => {
    expect(
      parseGrabArgs(
        [
          "-w",
          "50",
          "--servers",
          "1",
          "--pool-max",
          "20",
          "--idle-ms",
          "2000",
          "--conn-timeout-ms",
          "7000",
          "--rounds",
          "3",
        ],
        "99",
      ),
    ).toMatchObject({
      workers: 50,
      servers: 1,
      poolMax: 20,
      idleMs: 2000,
      connTimeoutMs: 7000,
      rounds: 3,
    });
  });

  it("--keep-alive 只认 on / off，其他值抛错", () => {
    expect(() => parseGrabArgs(["--keep-alive", "yes"], undefined)).toThrow(
      /--keep-alive/,
    );
  });

  it("--conn-timeout-ms 不能超过 PG_CONNECTION_TIMEOUT_MS 的上限 7000", () => {
    expect(() =>
      parseGrabArgs(
        ["--conn-timeout-ms", String(MAX_CONNECTION_TIMEOUT_MS + 1)],
        undefined,
      ),
    ).toThrow(/7000/);
  });

  it("不认识的参数抛错（拼错静默忽略会跑错场景）", () => {
    expect(() => parseGrabArgs(["--worker", "50"], undefined)).toThrow(
      /--worker/,
    );
    expect(() => parseGrabArgs(["--servers=2"], undefined)).toThrow(
      /--servers=2/,
    );
    // 文案里列全了参数，--target 也要在（拼错的人才知道有这个参数）。
    expect(() => parseGrabArgs(["--traget", "http://127.0.0.1:3000"], undefined)).toThrow(
      /--target/,
    );
  });

  it("缺值的参数抛错，值是下一个 flag 也算缺值（不能被后面的「不认识的参数」顶替）", () => {
    expect(() => parseGrabArgs(["--workers"], undefined)).toThrow(
      "参数 --workers 缺少值",
    );
    expect(() =>
      parseGrabArgs(["--workers", "--servers", "2"], undefined),
    ).toThrow("参数 --workers 缺少值");
  });

  it("-w 和 --workers 同时给时报错，两种顺序的文案相同（以前是静默覆盖，#3900）", () => {
    const message =
      "参数 -w 和 --workers 不能同时给：-w 是 --workers 的短写，后面一次会静默覆盖前面，只保留一个";
    expect(() => parseGrabArgs(["-w", "10", "--workers", "20"], undefined)).toThrow(
      new Error(message),
    );
    expect(() => parseGrabArgs(["--workers", "20", "-w", "10"], undefined)).toThrow(
      new Error(message),
    );
    // 和别的参数混在一起也认得出（不能靠「相邻」才发现）。
    expect(() =>
      parseGrabArgs(
        ["--servers", "1", "-w", "10", "--rounds", "2", "--workers", "20"],
        undefined,
      ),
    ).toThrow(new Error(message));
  });

  it("同一个参数给多次时报错（以前是静默覆盖，#3900）", () => {
    const message = (flag: string): Error =>
      new Error(`参数 ${flag} 给了多次：后面一次会静默覆盖前面，只保留一个`);
    expect(() =>
      parseGrabArgs(["--workers", "1", "--workers", "2"], undefined),
    ).toThrow(message("--workers"));
    expect(() => parseGrabArgs(["-w", "1", "-w", "2"], undefined)).toThrow(
      message("-w"),
    );
    expect(() =>
      parseGrabArgs(["--servers", "1", "--servers", "2"], undefined),
    ).toThrow(message("--servers"));
    expect(() =>
      parseGrabArgs(["--keep-alive", "on", "--keep-alive", "off"], undefined),
    ).toThrow(message("--keep-alive"));
  });

  it("数量类参数必须是正整数", () => {
    for (const bad of ["0", "-1", "1.5", "abc", "", " 5", "5 ", "1e2", "0x10"]) {
      expect(
        () => parseGrabArgs(["--workers", bad], undefined),
        bad,
      ).toThrow(/--workers/);
      expect(() => parseGrabArgs(["--idle-ms", bad], undefined), bad).toThrow(
        /--idle-ms/,
      );
    }
  });

  it("数量类参数里的控制字符、反斜杠、Unicode 空白、近形数字、超长串都不当成数字", () => {
    const bad = [
      "5\t", "5\n", "5\r", "5\0", "5\\", "\\5",
      "\u00a05", "\ufeff5", "5\u200b",
      // U+FF15 是全角的 5，U+0665、U+06F3 是阿拉伯-印度数字：长得是数字，不是 ASCII 的 5
      "\uff15", "\uff150", "\u0665", "\u06f3",
      "1_000", "+5", "0b11", "0o7", "Infinity", "NaN", "5abc",
      "9".repeat(400),
    ];
    for (const value of bad) {
      expect(
        () => parseGrabArgs(["--workers", value], undefined),
        JSON.stringify(value),
      ).toThrow(/--workers/);
      expect(
        () => parseGrabArgs(["--rounds", value], undefined),
        JSON.stringify(value),
      ).toThrow(/--rounds/);
    }
    // 只有空白的值同理
    expect(() => parseGrabArgs(["--servers", "\t \n"], undefined)).toThrow(
      /--servers/,
    );
  });

  it("--keep-alive 只认 on / off：带空白、控制字符、大小写不同、近形字符、超长串都不认", () => {
    expect(() => parseGrabArgs(["--keep-alive", "yes"], undefined)).toThrow(
      /--keep-alive/,
    );
    for (const bad of [
      "on ", " on", "on\n", "on\0", "ON", "Off", "off\\",
      // U+043E 是西里尔字母，长得和 o 一样
      "\u043en",
      "on".repeat(200),
    ]) {
      expect(
        () => parseGrabArgs(["--keep-alive", bad], undefined),
        JSON.stringify(bad),
      ).toThrow(/--keep-alive/);
    }
  });
});

// ---- --target（#3989 验收标准 1）--------------------------------------------

/** --target 不合法时的固定文案：不回显值（地址里可能带着账号密码，报错会进日志）。 */
const TARGET_ERROR =
  "参数 --target 必须是 http:// 或 https:// 开头的绝对地址，只到主机和端口，不带路径、查询、片段或账号密码，也只能有可见 ASCII 字符";
const TARGET_SERVERS_CONFLICT =
  "参数 --target 和 --servers 不能同时给：--target 模式不起服务进程，请求全部打向目标地址";
const TARGET_POOL_MAX_CONFLICT =
  "参数 --target 和 --pool-max 不能同时给：--pool-max 只作用于本脚本起的服务进程";
const TARGET_CONN_TIMEOUT_CONFLICT =
  "参数 --target 和 --conn-timeout-ms 不能同时给：--conn-timeout-ms 只作用于本脚本起的服务进程";

/**
 * 运行时自己不挡的写法：去掉 --target 的前置校验、只靠 new URL，这些都会被
 * WHATWG 悄悄归一化后放行——尾部的换行和首尾空格被剥掉、中间的 TAB 被删、
 * 全角数字按 IDNA 转成 ASCII、省略 // 时「3000」被当成主机（IPv4 数字
 * 3000 = 0.0.11.184）。每条先断言 new URL 确实放行，证明挡住它的是本脚本的
 * 校验而不是 URL 解析器。
 */
const URL_PARSER_ACCEPTS_SILENTLY = [
  ["尾部换行", "http://127.0.0.1:3000\n"],
  ["首尾空格", "  http://127.0.0.1:3000  "],
  ["协议里的 TAB", "ht\ttp://127.0.0.1:3000"],
  ["全角数字的主机（IDNA 转成 127.0.0.1）", "http://１２７.０.０.１:3000"],
  ["省略 //（3000 被当成主机 0.0.11.184）", "http:3000"],
  ["省略 //（主机和端口照常解析）", "http:127.0.0.1:3000"],
] as const;

describe("parseGrabArgs 的 --target（#3989 验收标准 1）", () => {
  it("合法的绝对地址解析成 URL，其余参数取默认值", () => {
    expect(
      parseGrabArgs(["--target", "http://127.0.0.1:3000"], undefined),
    ).toMatchObject({
      workers: 200,
      servers: 2,
      poolMax: 10,
      connTimeoutMs: DEFAULT_CONNECTION_TIMEOUT_MS,
      idleMs: 6000,
      keepAlive: false,
      rounds: 1,
    });
    expect(
      parseGrabArgs(["--target", "http://127.0.0.1:3000"], undefined).target
        ?.origin,
    ).toBe("http://127.0.0.1:3000");
    expect(
      parseGrabArgs(["--target", "https://example.com"], undefined).target
        ?.origin,
    ).toBe("https://example.com");
  });

  it("主机、协议大小写和默认端口按 URL 规则归一化；结尾带 / 也算只到主机和端口", () => {
    expect(
      parseGrabArgs(["--target", "HTTPS://EXAMPLE.COM:443/"], undefined).target
        ?.origin,
    ).toBe("https://example.com");
    expect(
      parseGrabArgs(["--target", "http://[::1]:3000/"], undefined).target
        ?.hostname,
    ).toBe("[::1]");
  });

  // 每个类别一条 it.each：命令行的值全是字符串，nonStrings 不适用。
  for (const [category, cases] of [
    ["控制字符", controlChars],
    ["斜杠和反斜杠", slashBackslash],
    ["协议和 @ 形式", protocolAndAt],
    ["非 ASCII 近形字符", nonAsciiLookalikes],
    ["空串和超长串", emptyAndLong],
  ] as const) {
    it.each(cases)(
      `${category}：$label —— 抛固定文案，不回显`,
      ({ value }) => {
        expect(() => parseGrabArgs(["--target", value], undefined)).toThrow(
          new Error(TARGET_ERROR),
        );
      },
    );
  }

  // 转成对象行，标题里的 $label 才会代入每条的名字（数组行代入不了）。
  it.each(
    URL_PARSER_ACCEPTS_SILENTLY.map(([label, value]) => ({ label, value })),
  )("运行时不挡、本脚本挡：$label", ({ value }) => {
    expect(() => new URL(value), "坏样例要选 URL 解析器放行的写法").not.toThrow();
    expect(() => parseGrabArgs(["--target", value], undefined)).toThrow(
      new Error(TARGET_ERROR),
    );
  });

  it.each([
    ["其他协议 ftp:", "ftp://example.com"],
    ["其他协议 file:", "file:///etc/passwd"],
    ["其他协议 javascript:", "javascript:alert(1)//"],
    ["没有协议", "127.0.0.1:3000"],
    ["没有协议，只有主机", "example.com"],
    ["解析不了的串", "not a url"],
    ["解析不了的串 http://", "http://"],
    ["端口越界", "http://example.com:99999"],
    ["带路径", "https://example.com/worker/jobs"],
    ["带查询", "https://example.com?x=1"],
    ["带片段", "https://example.com#top"],
    ["带账号 https://user@h", "https://user@h"],
    ["带账号密码 https://user:pass@h", "https://user:pass@h"],
    ["只有密码 https://:pass@h", "https://:pass@h"],
  ])("%s —— 抛固定文案，不回显", (_label, value) => {
    expect(() => parseGrabArgs(["--target", value], undefined)).toThrow(
      new Error(TARGET_ERROR),
    );
  });

  it("带账号密码的地址：报错文案里不出现地址的任何一段（目标地址会进日志）", () => {
    for (const bad of [
      "https://user@h",
      "https://user:pass@h",
      "https://:pass@h",
      "https://s3cret:p@ssword@example.com",
    ]) {
      let message = "";
      try {
        parseGrabArgs(["--target", bad], undefined);
      } catch (error) {
        message = String(error);
      }
      expect(message).toBe(`Error: ${TARGET_ERROR}`);
    }
  });

  it("和 --servers 同时给时报错，两种先后顺序的文案相同", () => {
    for (const argv of [
      ["--target", "http://127.0.0.1:3000", "--servers", "2"],
      ["--servers", "2", "--target", "http://127.0.0.1:3000"],
      // 夹在别的参数中间也认得出。
      ["-w", "50", "--servers", "1", "--rounds", "2", "--target", "http://127.0.0.1:3000"],
    ]) {
      expect(() => parseGrabArgs(argv, undefined)).toThrow(
        new Error(TARGET_SERVERS_CONFLICT),
      );
    }
  });

  it("和 --pool-max、--conn-timeout-ms 同时给时报错（它们只作用于本脚本起的服务进程）", () => {
    expect(() =>
      parseGrabArgs(
        ["--target", "http://127.0.0.1:3000", "--pool-max", "20"],
        undefined,
      ),
    ).toThrow(new Error(TARGET_POOL_MAX_CONFLICT));
    expect(() =>
      parseGrabArgs(
        ["--conn-timeout-ms", "6000", "--target", "http://127.0.0.1:3000"],
        undefined,
      ),
    ).toThrow(new Error(TARGET_CONN_TIMEOUT_CONFLICT));
  });

  it("缺值、值是下一个 flag、给多次：走已有的报错", () => {
    expect(() => parseGrabArgs(["--target"], undefined)).toThrow(
      "参数 --target 缺少值",
    );
    expect(() =>
      parseGrabArgs(["--target", "--servers", "2"], undefined),
    ).toThrow("参数 --target 缺少值");
    expect(() =>
      parseGrabArgs(
        ["--target", "http://a", "--target", "http://b"],
        undefined,
      ),
    ).toThrow(
      "参数 --target 给了多次：后面一次会静默覆盖前面，只保留一个",
    );
  });
});

describe("grabRequestTarget（#3989：一个抢单请求打向哪里）", () => {
  it("不给 --target：打本脚本起的服务进程，127.0.0.1:<端口>，走 http", () => {
    expect(grabRequestTarget(undefined, 39_955)).toStrictEqual({
      protocol: "http:",
      hostname: "127.0.0.1",
      port: 39_955,
    });
  });

  it("http 目标：按目标的主机和显式端口走 http", () => {
    expect(
      grabRequestTarget(new URL("http://10.0.0.5:8080"), 39_955),
    ).toStrictEqual({
      protocol: "http:",
      hostname: "10.0.0.5",
      port: 8080,
    });
  });

  it("https 目标：走 https，按协议选 request / Agent 的那一套", () => {
    expect(
      grabRequestTarget(new URL("https://example.com:8443"), 39_955)
        .protocol,
    ).toBe("https:");
  });

  it("端口没写按协议补：http 80、https 443（不会回落到本地服务进程的端口）", () => {
    expect(grabRequestTarget(new URL("http://example.com"), 39_955).port).toBe(
      80,
    );
    expect(
      grabRequestTarget(new URL("https://example.com"), 39_955).port,
    ).toBe(443);
  });

  it("IPv6 主机去掉方括号（node 的 request 要裸地址）", () => {
    expect(
      grabRequestTarget(new URL("http://[::1]:3000"), 39_955).hostname,
    ).toBe("::1");
  });
});

describe("acceptQueueLine（#3989：--target 模式不采样 accept 队列）", () => {
  it("--target 模式写「不采样」，不写误导的「读不到 /proc」", () => {
    const line = acceptQueueLine(undefined, undefined);
    expect(line).toContain("--target 模式不采样");
    expect(line).not.toContain("读不到");
  });

  it("本脚本起服务时照旧：采到了打印峰值，读不到 /proc 才说读不到", () => {
    expect(
      acceptQueueLine({ available: true, peaks: [53, 0] }, "4096"),
    ).toContain("53 / 0");
    expect(
      acceptQueueLine({ available: true, peaks: [53, 0] }, "4096"),
    ).toContain("4096");
    expect(
      acceptQueueLine({ available: false, peaks: [0] }, "4096"),
    ).toContain("读不到 /proc/net/tcp");
  });
});

describe("probeProblem（#3989：--target 的开跑前预检）", () => {
  it("GET /worker/jobs 返回 200：没有问题，继续", () => {
    expect(probeProblem({ status: 200, location: "" })).toBeUndefined();
  });

  it("跳向 /login：目标与脚本不是同一个库或同一个 SESSION_SECRET", () => {
    expect(
      probeProblem({
        status: 302,
        location: "/login?redirectTo=%2Fworker%2Fjobs",
      }),
    ).toBe(
      "--target 预检不过：目标服务把脚本签的会话当成未登录（GET /worker/jobs 跳向 /login）。目标服务要和脚本连同一个库（DATABASE_URL）、用同一个 SESSION_SECRET",
    );
    // .data 请求下未登录是 202 加重定向载荷，不是 3xx；3xx 才是跳转。
    expect(probeProblem({ status: 202, location: "/login" })).not.toBe(
      probeProblem({ status: 302, location: "/login" }),
    );
  });

  it("403：不是 APP_ORIGIN 的事（GET 不过同源校验），指向库不一致或前面的代理", () => {
    expect(probeProblem({ status: 403, location: "" })).toBe(
      "--target 预检不过：目标对 GET /worker/jobs 返回 403。脚本签的会话在目标那边不是 Worker（两边不是同一个库），或者是目标前面的代理拦了这个请求",
    );
  });

  it("其他状态原样报出：状态码和 Location 都带上", () => {
    expect(probeProblem({ status: 503, location: "" })).toBe(
      "--target 预检不过：目标服务对 GET /worker/jobs 返回 503",
    );
    expect(probeProblem({ status: 302, location: "/worker/profile" })).toBe(
      "--target 预检不过：目标服务对 GET /worker/jobs 返回 302（Location: /worker/profile）",
    );
  });
});

describe("targetHints（#3989：轮次不通过时按状态码给 APP_ORIGIN 的提示）", () => {
  it("有 403：目标服务运行时的 APP_ORIGIN 要等于请求带的 Origin", () => {
    const hints = targetHints([202, 403, 403], "http://127.0.0.1:3000");

    expect(hints).toEqual([
      "  → 403：目标服务的 APP_ORIGIN 要等于 http://127.0.0.1:3000（同源校验在运行时读它，对不上就拒绝 POST）",
    ]);
  });

  it("有 400：目标服务在代理或负载均衡后面、构建时的 APP_ORIGIN 对不上", () => {
    const hints = targetHints([400], "https://bench.example.com");

    expect(hints).toEqual([
      "  → 400：目标在代理或负载均衡后面时，它看到的请求来源和脚本发的 Origin 对不上，React Router 的来源检查要求 Origin 的主机在构建时的名单里：目标服务的构建要用 APP_ORIGIN=https://bench.example.com。直连本机的目标不触发这一条",
    ]);
  });

  it("两种都有：403 在前、400 在后，各一条", () => {
    const hints = targetHints([400, 403], "http://127.0.0.1:3000");

    expect(hints).toHaveLength(2);
    expect(hints[0]).toMatch(/^  → 403：/);
    expect(hints[1]).toMatch(/^  → 400：/);
  });

  it("没有 403 / 400 就不给提示：5xx、连接重置、成功都和 APP_ORIGIN 无关", () => {
    expect(targetHints([202, 500, 0], "http://127.0.0.1:3000")).toEqual([]);
    expect(targetHints([], "http://127.0.0.1:3000")).toEqual([]);
  });
});

describe("benchJobWindow（各轮的单互不抢同一个 Worker）", () => {
  const now = new Date("2027-01-01T00:00:00.000Z");

  it("第 0 轮的窗口在一小时后开始，持续 24 小时", () => {
    expect(benchJobWindow(0, now)).toEqual({
      start: new Date("2027-01-01T01:00:00.000Z"),
      end: new Date("2027-01-02T01:00:00.000Z"),
    });
  });

  it("相邻两轮的窗口不重叠、中间留空隙：前一轮的赢家在后一轮能参与抢单", () => {
    for (let index = 0; index < 10; index++) {
      const current = benchJobWindow(index, now);
      const next = benchJobWindow(index + 1, now);
      expect(next.start.getTime(), `第 ${index} 轮`).toBeGreaterThan(
        current.end.getTime(),
      );
    }
  });
});

describe("HTTP 超时预算", () => {
  it("单请求超时大于锁等待加池等待的上限（8s），否则分不清是服务端慢还是网络失败", () => {
    expect(REQUEST_TIMEOUT_MS).toBeGreaterThan(
      GRAB_LOCK_TIMEOUT_MS + MAX_CONNECTION_TIMEOUT_MS,
    );
  });
});

// ---- docs/runbook.md 的「抢单高并发参数（#3684）」（#3752 验收标准 2）------

const GRAB_RUNBOOK_HEADING = "### 抢单高并发参数（#3684）";

function runbookLines(): string[] {
  return readFileSync(
    new URL("../docs/runbook.md", import.meta.url),
    "utf8",
  ).split("\n");
}

function runbookSection(heading: string): string {
  const lines = runbookLines();
  const start = lines.indexOf(heading);
  expect(start, `runbook 里没有「${heading}」这一节`).toBeGreaterThan(-1);
  const end = lines.findIndex(
    (line, index) => index > start && line.startsWith("## "),
  );
  return lines.slice(start, end === -1 ? lines.length : end).join("\n");
}

// runbook 中文段落按固定宽度硬换行，比对前去掉全部空白，换行位置变了不影响。
const squash = (text: string): string => text.replace(/\s+/g, "");

// 验收标准 2 点名要写到的内容。
const GRAB_RUNBOOK_ITEMS = [
  {
    item: "PG_POOL_MAX 的现状和 2 实例取值",
    text: "`PG_POOL_MAX`：2 实例保持默认 10",
  },
  {
    item: "PG_CONNECTION_TIMEOUT_MS 的现状和取值",
    text: "`PG_CONNECTION_TIMEOUT_MS`：保持默认 5000",
  },
  { item: "抢单的 lock_timeout", text: "`lock_timeout`：3000ms" },
  // #3988 起 keep-alive 和 backlog 是入口常量的显式取值，不再是 Node 默认值。
  {
    item: "server keep-alive 的取值和实际关闭时刻",
    text: "server keep-alive：75 秒，实例实际关闭空闲连接的时刻约为",
  },
  { item: "server backlog 的取值", text: "server backlog：511" },
  {
    item: "2 实例的压测命令",
    text: "npx tsx scripts/bench-grab.ts --workers 200 --servers 2",
  },
  {
    item: "连接重置的定位结论",
    text: "重置来自客户端复用了服务端正在关闭的 keep-alive 空闲连接",
  },
  // #3989：--target 的用法和限制（验收标准 2）。
  {
    item: "--target 不构建、不起服务进程",
    text: "给了`--target`，脚本不构建、不起服务进程、不采样accept队列，全部抢单请求打向指定地址",
  },
  { item: "目标服务要连同一个库", text: "目标服务要连同一个库" },
  {
    item: "--target 模式过清库护栏的两道检查，两道都过才用这个库",
    text: "两道都过才用这个库",
  },
  {
    item: "库名像测试库也不能省点名",
    text: "也不能省这一步",
  },
  {
    item: "目标服务要用同一个 SESSION_SECRET",
    text: "目标服务要用同一个`SESSION_SECRET`",
  },
  { item: "APP_ORIGIN 要等于目标的 origin", text: "`APP_ORIGIN`要等于目标的origin" },
  {
    item: "403：目标服务运行时的 APP_ORIGIN 对不上",
    text: "目标服务运行时的`APP_ORIGIN`要等于它，否则抢单的POST被同源校验拒（403）",
  },
  {
    item: "400：只在目标在代理或负载均衡后面时才出",
    text: "ReactRouter的来源检查要求`Origin`的主机在构建时写进去的名单里（取构建时`APP_ORIGIN`的主机），不在就回400",
  },
  {
    item: "直连本机目标时构建时的 APP_ORIGIN 不参与判定",
    text: "直连本机的`http://`目标两边一致，构建时的值不参与判定",
  },
  {
    item: "不带 --target 时脚本自己起的是新入口（#3988 起），--target 用来经代理、负载均衡或打手动起的实例",
    text: "不带`--target`时脚本自己起的是新入口（#3988起）；`--target`用来经代理、负载均衡，或者打一个手动起的实例",
  },
  {
    item: "经新入口复测的命令",
    text: "npx tsx scripts/bench-grab.ts --target http://127.0.0.1:3000 --rounds 3 --keep-alive on --idle-ms 6000",
  },
  {
    item: "命令行内联 SESSION_SECRET 只适用于本地假密钥",
    text: "命令里内联写`SESSION_SECRET=...`只适用于本地假密钥",
  },
  {
    item: "真实密钥先从不进 shell 历史的地方导出再跑脚本",
    text: "read -rs SESSION_SECRET && export SESSION_SECRET",
  },
] as const;

function missingGrabRunbookItems(section: string): string[] {
  const text = squash(section);
  return GRAB_RUNBOOK_ITEMS.filter(
    (entry) => !text.includes(squash(entry.text)),
  ).map((entry) => entry.item);
}

describe("docs/runbook.md 的「抢单高并发参数（#3684）」（#3752 验收标准 2）", () => {
  it("一节在「pg 连接池容量估算」之后，点名的内容都在（删掉任一条就变红）", () => {
    const lines = runbookLines();
    const start = lines.indexOf(GRAB_RUNBOOK_HEADING);
    const after = lines.indexOf("### pg 连接池容量估算（#2463）");
    expect(
      start,
      `runbook 里没有「${GRAB_RUNBOOK_HEADING}」这一节`,
    ).toBeGreaterThan(-1);
    expect(
      after,
      "runbook 里没有「pg 连接池容量估算（#2463）」这一节",
    ).toBeGreaterThan(-1);
    expect(
      start,
      `「${GRAB_RUNBOOK_HEADING}」要排在「pg 连接池容量估算（#2463）」之后`,
    ).toBeGreaterThan(after);
    expect(missingGrabRunbookItems(runbookSection(GRAB_RUNBOOK_HEADING))).toEqual(
      [],
    );
  });

  it("对照表 PG_POOL_MAX 一行写明抢单并发见这一节", () => {
    const row = runbookLines().find((line) =>
      line.startsWith("| `PG_POOL_MAX` |"),
    );
    expect(
      row ?? "",
      "runbook 对照表的 PG_POOL_MAX 一行要写「抢单并发见「抢单高并发参数（#3684）」」",
    ).toContain("抢单并发见「抢单高并发参数（#3684）」");
  });

  it.each(GRAB_RUNBOOK_ITEMS)(
    "坏样例：这一节里删掉「$item」就报缺",
    (entry) => {
      const whole = squash(runbookSection(GRAB_RUNBOOK_HEADING));
      const broken = whole.replaceAll(squash(entry.text), "");
      expect(broken.length, "坏样例没有删掉任何文字").toBeLessThan(
        whole.length,
      );
      expect(missingGrabRunbookItems(broken)).toContain(entry.item);
    },
  );

  it("坏样例：这一节整个不在时报全部缺失", () => {
    expect(missingGrabRunbookItems("")).toEqual(
      GRAB_RUNBOOK_ITEMS.map((entry) => entry.item),
    );
  });
});

// ---- docs/runbook.md 的「清库护栏」（#3900 验收标准 3）----------------------
//
// 「压测命令」原来写「没有时清空当前库的全部业务表」，没提实际护栏。现在
// 「抢单高并发参数」一节末尾有一段「清库护栏」，这里守两件事：点名的说法
// 都在这段里；其中从代码里数出来的清单（保留的参考数据表、本机地址、库名
// 片段）和代码逐项对得上——代码改了而 runbook 没跟着改就变红。

const GUARD_RUNBOOK_MARKER = "**清库护栏**";

/** 「清库护栏」起到这一节结束的文字（去空白）：它排在这一节的最后。 */
function guardRunbookText(): string {
  const section = runbookSection(GRAB_RUNBOOK_HEADING);
  const start = section.indexOf(GUARD_RUNBOOK_MARKER);
  expect(
    start,
    `runbook 的「${GRAB_RUNBOOK_HEADING}」一节里要有「${GUARD_RUNBOOK_MARKER}」一段`,
  ).toBeGreaterThan(-1);
  return squash(section.slice(start));
}

// 点名要写到的说法（对应 #3900 的实施指引 ①–④ 和主机护栏；#3913 把其余
// 两个脚本也接上，并补上纯数字、0x 十六进制单标签的例外）。
const GUARD_RUNBOOK_ITEMS = [
  {
    item: "四个脚本都有这道护栏",
    text: "`bench-grab.ts`、`bench-worker-jobs.ts`、`bench-requester-lists.ts`和`bench-scheduler-bonus.ts`",
  },
  { item: "主机护栏在连库之前", text: "主机**（连库之前" },
  {
    item: "主机护栏的判定位置",
    text: "判定在`scripts/bench-db-guard.ts`",
  },
  {
    item: "本机地址",
    text: "`localhost`、`127.0.0.1`、`::1`或unixsocket",
  },
  {
    item: "沙箱的判定条件",
    text: "设了`SANDCASTLE_PROFILE`或`SANDCASTLE_RUN_ID`",
  },
  {
    item: "沙箱里放行服务主机名",
    text: "只含字母、数字、连字符",
  },
  {
    item: "纯数字、0x 十六进制的单标签不算服务名",
    text: "纯数字、`0x`十六进制除外",
  },
  { item: "被拒不连库", text: "其余一律拒绝，不建连接" },
  {
    item: "pg 解析前会先改写的连接串也拒绝",
    text: "带空格或不完整百分号编码的连接串（pg解析前会先改写它",
  },
  { item: "原因里不带账号密码", text: "最多带主机名，不带账号密码" },
  {
    item: "其余两个压测脚本也先过这道检查（#3913）",
    text: "四个脚本都先过这道检查（#3913起`bench-requester-lists.ts`、`bench-scheduler-bonus.ts`也有",
  },
  { item: "有 CREATEDB 时当前库不动", text: "当前库的数据不动" },
  { item: "只有 42501 才考虑复用", text: "`CREATEDATABASE`报42501" },
  { item: "别的错直接失败", text: "报别的错直接失败" },
  { item: "复用要点名：E2E_REUSE_DB 非空", text: "`E2E_REUSE_DB`非空" },
  { item: "或沙箱里的 sp_ 库名", text: "库名形如`sp_<hex>_…`" },
  { item: "都没点名就抛出原错误", text: "把建库的错误原样抛出" },
  { item: "库名非空", text: "库名非空" },
  { item: "库名等于 E2E_REUSE_DB 的值", text: "等于`E2E_REUSE_DB`的值" },
  { item: "库名片段（不分大小写）", text: "（不分大小写）" },
  { item: "库名护栏不过就退出 1", text: "打印原因、退出码1" },
  { item: "清空不可逆", text: "不可逆" },
  { item: "保留参考数据表", text: "只保留迁移写入的参考数据表" },
] as const;

function missingGuardRunbookItems(text: string): string[] {
  return GUARD_RUNBOOK_ITEMS.filter((entry) => !text.includes(squash(entry.text)))
    .map((entry) => entry.item);
}

/**
 * 读一份源码，取出 declaration 里括号括着的那一截。取不到就报错：写法变
 * 了要同步改这个测试，再核对 runbook 的「清库护栏」。
 */
function declaredIn(
  file: string,
  declaration: RegExp,
  what: string,
): string {
  const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const body = declaration.exec(source)?.[1];
  expect(
    body,
    `${file} 里没找到${what}（写法变了要同步改这里和 runbook 的「清库护栏」）`,
  ).toBeTypeOf("string");
  return body ?? "";
}

/** truncateAllTables 不清的参考数据表（scripts/reuse-db.ts）。 */
function preservedTables(): string[] {
  const body = declaredIn(
    "scripts/reuse-db.ts",
    /const PRESERVED_TABLES = new Set\(\[([\s\S]*?)\]\)/,
    "PRESERVED_TABLES",
  );
  return [...body.matchAll(/"([^"]+)"/g)].map((match) => match[1] ?? "");
}

/** 主机护栏放行的本机地址（scripts/bench-db-guard.ts）。 */
function localHosts(): string[] {
  const body = declaredIn(
    "scripts/bench-db-guard.ts",
    /const LOCAL_HOSTS = new Set\(\[([\s\S]*?)\]\)/,
    "LOCAL_HOSTS",
  );
  return [...body.matchAll(/"([^"]+)"/g)].map((match) => match[1] ?? "");
}

/** 库名护栏认的片段（scripts/e2e-guard.ts 的 /(test|e2e|sandbox)/i）。 */
function reusableNameParts(): string[] {
  const body = declaredIn(
    "scripts/e2e-guard.ts",
    /const REUSABLE_DB_NAME = \/\(([^)]*)\)\/i/,
    "REUSABLE_DB_NAME",
  );
  return body.split("|");
}

/**
 * 取出 runbook「清库护栏」里一份反引号清单：region 的具名分组 list 圈住
 * 的那一段只许是「`a`、`b`」这样的清单，混进别的文字就报错。
 */
function runbookRegion(
  text: string,
  region: RegExp,
  what: string,
): RegExpExecArray | null {
  const match = region.exec(text);
  expect(
    match,
    `runbook 的「清库护栏」里没找到${what}（写法变了要同步改这个测试）`,
  ).not.toBeNull();
  const list = match?.groups?.list ?? "";
  expect(
    [...list.matchAll(/`[^`]+`|、/g)].map((found) => found[0]).join(""),
    `${what}里混进了反引号清单之外的文字`,
  ).toBe(list);
  return match;
}

const backtickItems = (match: RegExpExecArray | null): string[] =>
  [
    ...(match?.groups?.list ?? "").matchAll(/`([^`]+)`/g),
  ].map((found) => found[1] ?? "");

const sorted = (items: readonly string[]): string[] => [...items].sort();

// 四个脚本建库段里依次出现的四句：建库 → 只有 42501 才问库名护栏 → 过了
// 才把连接串换成当前库（复用）。runbook「清库护栏」说的就是这个顺序，四个
// 脚本都点名了，所以四个都查（#3913 接上其余两个）。
const REUSE_PIPELINE = [
  "await admin.query(`CREATE DATABASE ${dbName}`);",
  'isPgErrorCode(error, "42501")',
  "reuseDbAllowed(currentDb, reuseValue)",
  "databaseUrl = adminUrl;",
] as const;

describe("docs/runbook.md 的「清库护栏」（#3900 验收标准 3）", () => {
  it("点名的说法都在这一段里", () => {
    expect(missingGuardRunbookItems(guardRunbookText())).toEqual([]);
  });

  it.each(GUARD_RUNBOOK_ITEMS)(
    "坏样例：这一段里删掉「$item」就报缺",
    (entry) => {
      const whole = guardRunbookText();
      const broken = whole.replaceAll(squash(entry.text), "");
      expect(broken.length, "坏样例没有删掉任何文字").toBeLessThan(
        whole.length,
      );
      expect(missingGuardRunbookItems(broken)).toContain(entry.item);
    },
  );

  it("坏样例：这一段整个不在时报全部缺失", () => {
    expect(missingGuardRunbookItems("")).toEqual(
      GUARD_RUNBOOK_ITEMS.map((entry) => entry.item),
    );
  });

  it("「pg 解析前会先改写的连接串也拒绝」：runbook 和 scripts/bench-db-guard.ts 同进同退", () => {
    const guard = readFileSync(
      new URL("../scripts/bench-db-guard.ts", import.meta.url),
      "utf8",
    );
    const CHECK = "PG_REWRITES_BEFORE_PARSE.test(";
    expect(guard.split(CHECK).length - 1, "护栏里的改写检查要恰好一处").toBe(
      1,
    );
    expect(
      guardRunbookText().includes(squash("pg解析前会先改写它")),
      "护栏拒绝 pg 会先改写的连接串时 runbook 要写上；护栏不再检查时这句要删",
    ).toBe(guard.includes(`${CHECK}url)`));
  });

  it("「纯数字、0x 十六进制的单标签不算服务名」：runbook 和 scripts/bench-db-guard.ts 同进同退", () => {
    const guard = readFileSync(
      new URL("../scripts/bench-db-guard.ts", import.meta.url),
      "utf8",
    );
    const CHECK = "!IPV4_LABEL.test(normalized)";
    expect(
      guard.split(CHECK).length - 1,
      "护栏里的 IPv4 写法排除要恰好一处",
    ).toBe(1);
    expect(
      guardRunbookText().includes(squash("纯数字、`0x`十六进制除外")),
      "护栏在沙箱里也拒绝纯数字、0x 十六进制的单标签时 runbook 要写上；护栏不再排除时这句要删",
    ).toBe(guard.includes(CHECK));
  });

  it("旧说法「没有时清空当前库的全部业务表」不再出现", () => {
    expect(squash(runbookSection(GRAB_RUNBOOK_HEADING))).not.toContain(
      "没有时清空当前库的全部业务表",
    );
  });

  // #3913 之前这一段末尾写的是「bench-requester-lists.ts、
  // bench-scheduler-bonus.ts 还没有这道检查」；两个脚本接上后这句不能再留，
  // 否则和「四个脚本都先过这道检查」自相矛盾。
  it("旧说法「其余两个脚本还没有这道检查」不再出现", () => {
    const text = guardRunbookText();
    expect(text, "新的说法要在，旧说法才谈得上矛盾").toContain(
      "四个脚本都先过这道检查",
    );
    expect(text).not.toContain("还没有这道检查");
  });

  // 下面三条都是两个方向比：代码里多一项、少一项，runbook 没跟着改就变红。
  it("保留的参考数据表和 scripts/reuse-db.ts 逐张对得上，张数也一致", () => {
    const tables = preservedTables();
    expect(tables.length, "没从 PRESERVED_TABLES 里数出表名").toBeGreaterThan(0);
    const written = runbookRegion(
      guardRunbookText(),
      /参考数据表（(?<count>\d+)张）：(?<list>(?:`[^`]+`、?)+)（/,
      "保留的参考数据表清单",
    );
    expect(written?.groups?.count, "runbook 写的张数").toBe(
      String(tables.length),
    );
    expect(sorted(backtickItems(written))).toEqual(sorted(tables));
  });

  it("本机地址和 scripts/bench-db-guard.ts 逐个对得上", () => {
    const hosts = localHosts();
    expect(hosts.length, "没从 LOCAL_HOSTS 里数出地址").toBeGreaterThan(0);
    const written = runbookRegion(
      guardRunbookText(),
      /主机是本机的(?<list>(?:`[^`]+`、?)+)或unixsocket/,
      "本机地址清单",
    );
    expect(sorted(backtickItems(written))).toEqual(sorted(hosts));
  });

  it("库名护栏认的片段和 scripts/e2e-guard.ts 逐个对得上", () => {
    const parts = reusableNameParts();
    expect(parts.length, "没从 REUSABLE_DB_NAME 里数出片段").toBeGreaterThan(0);
    const written = runbookRegion(
      guardRunbookText(),
      /的值，或者含(?<list>(?:`[^`]+`、?)+)之一/,
      "库名片段清单",
    );
    expect(sorted(backtickItems(written))).toEqual(sorted(parts));
  });

  it.each([
    "scripts/bench-grab.ts",
    "scripts/bench-worker-jobs.ts",
    "scripts/bench-requester-lists.ts",
    "scripts/bench-scheduler-bonus.ts",
  ])(
    "%s 的建库段和说法一致：先建库，只有 42501 才问库名护栏，过了才复用当前库",
    (file) => {
      const source = readFileSync(
        new URL(`../${file}`, import.meta.url),
        "utf8",
      );
      let previous = -1;
      for (const step of REUSE_PIPELINE) {
        const at = source.indexOf(step);
        expect(
          at,
          `${file} 里没找到「${step}」：建库段变了要核对 runbook 的「清库护栏」`,
        ).toBeGreaterThan(previous);
        previous = at;
      }
    },
  );
});

// ---- docs/runbook.md 的「经代理或负载均衡压测」（#3989 验收标准 2）--------

const TARGET_RUNBOOK_MARKER = "**经代理或负载均衡压测**";

/** 「经代理或负载均衡压测」起到「清库护栏」之前的文字（去空白）。 */
function targetRunbookText(): string {
  const section = runbookSection(GRAB_RUNBOOK_HEADING);
  const start = section.indexOf(TARGET_RUNBOOK_MARKER);
  const end = section.indexOf(GUARD_RUNBOOK_MARKER);
  expect(
    start,
    `runbook 的「${GRAB_RUNBOOK_HEADING}」一节里要有「${TARGET_RUNBOOK_MARKER}」一段`,
  ).toBeGreaterThan(-1);
  // 「清库护栏」是这一节的最后一段（guardRunbookText 从它取到节末）。
  expect(end).toBeGreaterThan(start);
  return squash(section.slice(start, end));
}

describe("docs/runbook.md 的「经代理或负载均衡压测」（#3989 验收标准 2）", () => {
  it("--target 互斥的参数，runbook 和代码逐个对得上", () => {
    const text = targetRunbookText();

    for (const flag of TARGET_EXCLUSIVE_FLAGS) {
      expect(
        text,
        `runbook 没写 --target 和 ${flag} 不能同时给`,
      ).toContain(squash([ "`", flag, "`" ].join("")));
    }
  });
});

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "scripts", "bench-grab.ts");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

const MISSING_SECRET_MESSAGE =
  "--target 模式要求环境变量 SESSION_SECRET：脚本用它签会话 cookie，要和目标服务的相同";

// PATH / HOME 之外的环境变量一概不继承（写法同 dev-login-code-cli.test.ts）：
// 库地址指向端口 1，没有预检时子进程也连不上任何库。
const CHILD_BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  DATABASE_URL: "postgres://u:p@127.0.0.1:1/x",
};

/**
 * --target 模式下 SESSION_SECRET 缺了、是空串或只有空白时，脚本在连库之前
 * 退出。删掉这一步检查（或去掉 trim），stderr 会变成清库护栏的拒绝文案。
 */
describe("bench-grab 的 --target 模式要求 SESSION_SECRET（#3989）", () => {
  // 负载下 tsx 冷启动会超过 vitest 默认 5 秒：用例超时对齐子进程超时 + 5 秒（#3141）。
  it.each([
    ["没设", undefined],
    ["空串", ""],
    ["只有空白", "   "],
  ] as const)(
    "SESSION_SECRET %s：退出码 1，只有一句固定文案，没走到连库那一步",
    (_label, secret) => {
      const env: Record<string, string> = { ...CHILD_BASE_ENV };
      if (secret !== undefined) {
        env.SESSION_SECRET = secret;
      }
      const result = spawnSync(
        TSX,
        [CLI, "--target", "http://127.0.0.1:3000", "--rounds", "1"],
        { cwd: ROOT, encoding: "utf8", timeout: 30_000, env },
      );
      if (result.error) throw result.error;

      // 先确认确实进了 --target 模式，后面的「不包含」才不是空过。
      expect(result.stdout).toContain(
        "服务：--target http://127.0.0.1:3000（不构建、不起服务进程",
      );
      // 连库之前就退：既没打印「直接用连接串里的库」，也没有护栏的拒绝文案。
      expect(result.stdout).not.toContain("--target 模式：不建临时库");
      expect(result.stderr).not.toContain("拒绝复用当前库");
      expect(result.stderr).toBe(`${MISSING_SECRET_MESSAGE}\n`);
      expect(result.status).toBe(1);
    },
    35_000,
  );
});
