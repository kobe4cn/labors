// 进程内 S3 桩（#1356，#1302 的 E1）的测试。桩是给 e2e 与 smoke:prod 起的
// 生产构建当对象存储用的，所以往返用例走真实的 S3PhotoStore（真 S3Client、
// 真 HTTP），不用假客户端：path-style 寻址、请求头、Content-Type 的解析都以
// SDK 实际发出 / 收到的为准。桩自己的 HTTP 契约另用 fetch 直接断言。
// PhotoStore 契约（app/core/photo-store-contract.ts）也在这里跑一遍
// S3PhotoStore：照片存储只剩 S3 一条路（#1357 删掉了 DiskPhotoStore），
// 真实适配器与 InMemoryPhotoStore（app/core/fakes.test.ts）行为一致由这里守。
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { connect } from "node:net";
import {
  type NetworkInterfaceInfo,
  networkInterfaces,
} from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closeServerPhotoStore,
  getServerPhotoStore,
} from "../app/photos/photo-store.server";
import { photoStoreContract } from "../app/core/photo-store-contract";
import { createS3Client, S3PhotoStore } from "../app/photos/s3-photo-store";
import { s3Env, startS3Stub, type S3Stub } from "./s3-stub";

/** 含非 UTF-8 字节、NUL、CR / LF 的图片字节：中途被当文本转码过就对不上。 */
const BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x0d, 0x0a,
  0x80, 0xc3, 0x28, 0xfe, 0xff, 0x00,
]);

let stub: S3Stub;
let client: ReturnType<typeof createS3Client>;
let store: S3PhotoStore;

beforeEach(async () => {
  stub = await startS3Stub();
  client = createS3Client(stub);
  store = new S3PhotoStore({ client, bucket: stub.bucket });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeServerPhotoStore();
  await client.destroy();
  await stub.close();
});

// 每个用例本来就拿到一个全新的桩和客户端（上面的 beforeEach）：没有上一条
// 用例留下的数据可清，reset 是空的（同 app/core/fakes.test.ts 的写法）。
// unsetContentType：PUT 不带 ContentType 时 SDK（Smithy 序列化器）自己填
// application/octet-stream，桩原样存、原样回，S3PhotoStore 也就读到它。
photoStoreContract("S3PhotoStore（进程内桩）", async () => ({
  store,
  reset: async () => {},
  unsetContentType: "application/octet-stream",
}));

function objectUrl(bucket: string, key: string): string {
  return `${stub.endpoint}/${bucket}/${key}`;
}

/** 本机全部非回环的 IPv4 地址；没有（network none 的容器）时是空数组。 */
function nonLoopbackIPv4(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter(
      (iface): iface is NetworkInterfaceInfo =>
        iface !== undefined && iface.family === "IPv4" && !iface.internal,
    )
    .map((iface) => iface.address);
}

/** host:port 能不能建立 TCP 连接：用来探测桩在哪些地址上监听。 */
function acceptsConnection(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    // 中间有防火墙丢包时会一直等下去：超时按「连不上」算。
    socket.setTimeout(5000, () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      resolve(false);
    });
  });
}

describe("S3 桩：真实的 S3PhotoStore 对它往返", () => {
  it("put 后 get 得到相同的字节与 Content-Type", async () => {
    const ref = await store.put(BYTES, "image/jpeg");

    const photo = await store.get(ref);
    expect(photo?.data).toEqual(BYTES);
    expect(photo?.contentType).toBe("image/jpeg");
  });

  it("get 合法格式但不存在的 ref 得到 undefined", async () => {
    expect(await store.get(randomUUID())).toBeUndefined();
  });
});

describe("S3 桩：HTTP 契约（fetch 直接请求）", () => {
  it("PUT /<bucket>/<key> 回 200 并带 ETag", async () => {
    const response = await fetch(objectUrl(stub.bucket, "photo.bin"), {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: BYTES,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toMatch(/^"[0-9a-f]+"$/);
  });

  it("GET /<bucket>/<key> 原样返回存入的 body 和 Content-Type", async () => {
    await fetch(objectUrl(stub.bucket, "photo.bin"), {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: BYTES,
    });

    const response = await fetch(objectUrl(stub.bucket, "photo.bin"));
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(BYTES);
    expect(response.headers.get("content-type")).toBe("image/png");
  });

  it("PUT 没带 Content-Type 时 GET 也不带（不替调用方编一个）", async () => {
    await fetch(objectUrl(stub.bucket, "photo.bin"), {
      method: "PUT",
      body: BYTES,
    });

    const response = await fetch(objectUrl(stub.bucket, "photo.bin"));
    expect(response.status).toBe(200);
    expect(response.headers.has("content-type")).toBe(false);
  });

  it("对象不存在时回 404、Content-Type 是 application/xml，body 含 <Code>NoSuchKey</Code>", async () => {
    const response = await fetch(objectUrl(stub.bucket, "missing.bin"));

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toBe("application/xml");
    expect(await response.text()).toContain("<Code>NoSuchKey</Code>");
  });

  it("对象按 bucket 隔离：另一个 bucket 下的同名 key 互不可见", async () => {
    await fetch(objectUrl(stub.bucket, "photo.bin"), {
      method: "PUT",
      body: BYTES,
    });
    // 先确认本 bucket 下确实存进去了，否则下面的 404 可能只是根本没存上。
    expect((await fetch(objectUrl(stub.bucket, "photo.bin"))).status).toBe(200);

    expect(
      (await fetch(objectUrl("other-bucket", "photo.bin"))).status,
    ).toBe(404);
  });

  it("DELETE /<bucket>/<key> 回 204，再 GET 回 404", async () => {
    const put = await fetch(objectUrl(stub.bucket, "photo.bin"), {
      method: "PUT",
      body: BYTES,
    });
    expect(put.status).toBe(200);

    const del = await fetch(objectUrl(stub.bucket, "photo.bin"), {
      method: "DELETE",
    });
    expect(del.status).toBe(204);

    expect((await fetch(objectUrl(stub.bucket, "photo.bin"))).status).toBe(404);
  });

  it("DELETE 不存在的 key 也回 204（幂等，S3 DeleteObject 的语义）", async () => {
    const del = await fetch(objectUrl(stub.bucket, "missing.bin"), {
      method: "DELETE",
    });
    expect(del.status).toBe(204);
  });

  it.each([
    ["POST", "/some-bucket/photo.bin", 405],
    ["PATCH", "/some-bucket/photo.bin", 405],
    ["GET", "/some-bucket", 400],
    ["PUT", "/", 400],
  ])("不支持的请求 %s %s 回 %i", async (method, path, status) => {
    const response = await fetch(`${stub.endpoint}${path}`, {
      method,
      body: method === "PUT" ? BYTES : undefined,
    });

    expect(response.status).toBe(status);
    if (status === 405) {
      expect(response.headers.get("allow")).toBe("GET, PUT, DELETE");
    }
  });
});

describe("S3 桩：监听地址、配置与关闭", () => {
  // endpoint 字段是写死的字符串，证明不了实际绑在哪个地址上：改成监听
  // 0.0.0.0 时它照样是 127.0.0.1。所以真连一次。没有非回环地址的环境
  // （network none 的容器）无从验证，显式跳过，不当通过。
  it.skipIf(nonLoopbackIPv4().length === 0)(
    "只监听 127.0.0.1：回环地址连得上，本机的非回环地址连不上",
    async () => {
      expect(stub.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const port = Number(new URL(stub.endpoint).port);
      // 正向对照：回环地址连得上，证明桩在听、探测本身有效。
      expect(await acceptsConnection("127.0.0.1", port)).toBe(true);
      const addresses = nonLoopbackIPv4();
      expect(addresses.length).toBeGreaterThan(0);
      for (const address of addresses) {
        expect(await acceptsConnection(address, port), address).toBe(false);
      }
    },
  );

  it("s3Env 把桩的连接信息摊成 4 个 S3_*，S3_REGION 留空串", () => {
    expect(s3Env(stub)).toEqual({
      S3_ENDPOINT: stub.endpoint,
      S3_BUCKET: stub.bucket,
      S3_ACCESS_KEY_ID: stub.accessKeyId,
      S3_SECRET_ACCESS_KEY: stub.secretAccessKey,
      S3_REGION: "",
    });
  });

  it("按 s3Env 配好后，生产组装 getServerPhotoStore 返回 S3PhotoStore，能对桩往返", async () => {
    // 5 个变量都显式给值：留 undefined 的话 getServerPhotoStore 会去读宿主机 .env。
    for (const [name, value] of Object.entries(s3Env(stub))) {
      vi.stubEnv(name, value);
    }

    const serverStore = getServerPhotoStore();
    expect(serverStore).toBeInstanceOf(S3PhotoStore);

    const ref = await serverStore.put(BYTES, "image/jpeg");
    const photo = await serverStore.get(ref);
    expect(photo?.data).toEqual(BYTES);
    expect(photo?.contentType).toBe("image/jpeg");
  });

  it("close() 之后同一个地址不再有服务：再请求失败", async () => {
    const url = objectUrl(stub.bucket, "photo.bin");
    // 先确认桩在应答（否则下面的「失败」可能只是地址本来就没人听）。
    expect((await fetch(url)).status).toBe(404);

    await stub.close();

    await expect(fetch(url)).rejects.toThrow();
  });
});

describe("S3 桩命令行（沙箱浏览器验收用，#1357）", () => {
  /** 先让系统挑一个空闲端口再关掉，给命令行用。 */
  async function freePort(): Promise<number> {
    const probe = await startS3Stub();
    const port = Number(new URL(probe.endpoint).port);
    await probe.close();
    return port;
  }

  function runCli(args: string[]) {
    // 直接用 node 加载 tsx，不经 npx / tsx 的包装进程：包装进程收到 SIGTERM
    // 时未必转发给子进程，退出码会变成 null（CI 上出现过）。
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "scripts/s3-stub-cli.ts", ...args],
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    const exited = new Promise<number | null>((resolve) =>
      child.once("exit", (code) => resolve(code)),
    );
    return { child, exited, out: () => stdout, err: () => stderr };
  }

  it("监听指定端口、打出 4 个 S3_*，真实的 S3PhotoStore 能往返；SIGTERM 后退出码 0", async () => {
    const port = await freePort();
    const cli = runCli([String(port)]);
    try {
      // 就绪行和 4 行 S3_* 是分几次写出的，管道可能分块送达：等最后一行也到了再读。
      await vi.waitFor(
        () => {
          expect(cli.out()).toContain("S3 桩已就绪");
          expect(cli.out()).toContain("S3_SECRET_ACCESS_KEY=");
        },
        { timeout: 20_000, interval: 100 },
      );
      const env = Object.fromEntries(
        cli
          .out()
          .split("\n")
          .filter((line) => line.startsWith("S3_"))
          .map((line) => line.split("=", 2) as [string, string]),
      );
      expect(Object.keys(env)).toEqual([
        "S3_ENDPOINT",
        "S3_BUCKET",
        "S3_ACCESS_KEY_ID",
        "S3_SECRET_ACCESS_KEY",
      ]);
      expect(env.S3_ENDPOINT).toBe(`http://127.0.0.1:${port}`);

      const cliStore = new S3PhotoStore({
        client: createS3Client({
          endpoint: env.S3_ENDPOINT,
          accessKeyId: env.S3_ACCESS_KEY_ID,
          secretAccessKey: env.S3_SECRET_ACCESS_KEY,
        }),
        bucket: env.S3_BUCKET,
      });
      const ref = await cliStore.put(BYTES, "image/jpeg");
      expect((await cliStore.get(ref))?.data).toEqual(BYTES);
    } finally {
      cli.child.kill("SIGTERM");
    }
    expect(await cli.exited).toBe(0);
  }, 30_000);

  it("端口不合法时退出码 1，stderr 是固定文案", async () => {
    const cli = runCli(["abc"]);
    expect(await cli.exited).toBe(1);
    expect(cli.err()).toContain("端口要是 1–65535 的整数");
    expect(cli.out()).toBe("");
  }, 30_000);
});
