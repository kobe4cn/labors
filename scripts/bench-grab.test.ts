// bench-grab 的纯函数单测（#3752，#3684）：压测脚本本身不跑进 CI，只测
// 纯计算——响应分类、计数汇总与通过判定、命令行参数解析。.data 的响应体
// 是 turbo-stream 编码（不是 JSON），分类只看状态码和键名，不 JSON.parse。
// 验收标准 2 是 runbook 的一节，另有一组守卫：点名要写到的内容删掉任一条
// 就变红。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_CONNECTION_TIMEOUT_MS,
  MAX_CONNECTION_TIMEOUT_MS,
} from "../app/db/pool-config";
import { GRAB_LOCK_TIMEOUT_MS } from "../app/db/postgres-repository";
import { REQUEST_TIMEOUT_MS } from "./bench-worker-jobs";
import {
  benchJobWindow,
  classifyGrabResponse,
  locateResets,
  parseGrabArgs,
  parseListenQueues,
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
  it("无参数：200 workers、2 个服务进程、池上限取环境变量、空闲 6000ms、keep-alive 关（修正后的客户端）", () => {
    expect(parseGrabArgs([], undefined)).toEqual({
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
  });

  it("缺值的参数抛错，值是下一个 flag 也算缺值（不能被后面的「不认识的参数」顶替）", () => {
    expect(() => parseGrabArgs(["--workers"], undefined)).toThrow(
      "参数 --workers 缺少值",
    );
    expect(() =>
      parseGrabArgs(["--workers", "--servers", "2"], undefined),
    ).toThrow("参数 --workers 缺少值");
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
  {
    item: "server keep-alive 的现状",
    text: "server keep-alive 的现状：Node 默认值，约 6 秒关闭空闲连接",
  },
  { item: "server backlog 的现状", text: "server backlog 的现状：Node 默认 511" },
  {
    item: "2 实例的压测命令",
    text: "npx tsx scripts/bench-grab.ts --workers 200 --servers 2",
  },
  {
    item: "连接重置的定位结论",
    text: "重置来自客户端复用了服务端正在关闭的 keep-alive 空闲连接",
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
