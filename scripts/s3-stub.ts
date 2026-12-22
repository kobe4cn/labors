// 进程内 S3 兼容桩（#1356，#1302 的 E1）：e2e/run.ts 与 scripts/smoke-prod.ts
// 在测试 runner 进程里起它，把 S3_* 指过来，让生产构建的照片走真实的
// S3PhotoStore（PutObject / GetObject）——CI 与 Sandcastle 沙箱不需要
// docker / MinIO，沙箱也连不到宿主机上的对象存储。
//
// 只实现 path-style 的 PUT /<bucket>/<key>、GET /<bucket>/<key> 与
// DELETE /<bucket>/<key>：对象存在内存 Map 里，不校验签名、不落盘，
// 桩随 runner 进程退出而消失。这是测试
// runner 进程而不是 Web 进程，进程内状态不受「Web 服务多实例」的约束。
// 测试见 scripts/s3-stub.test.ts。
import { createHash } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

export interface S3Stub {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  close(): Promise<void>;
}

/** 桩不校验签名，但这几个值不能是空串：生产组装把空串当成「没配」。 */
const BUCKET = "labors-test-photos";
const ACCESS_KEY_ID = "s3-stub";
const SECRET_ACCESS_KEY = "s3-stub-secret";

interface StoredObject {
  body: Buffer;
  contentType: string | undefined;
}

/**
 * 把桩的连接信息摊成环境变量：e2e 的构建、服务进程、测试进程和 smoke 起的
 * 每个服务都用这一份，保证指向同一个桩、同一个 bucket（测试进程预置的
 * 照片，服务端才读得到）。S3_REGION 显式给空串：不留 undefined，免得
 * 宿主机 shell 里导出的值或本地 .env 混进来；桩不校验签名，用不到它。
 */
export function s3Env(stub: S3Stub): {
  S3_ENDPOINT: string;
  S3_BUCKET: string;
  S3_ACCESS_KEY_ID: string;
  S3_SECRET_ACCESS_KEY: string;
  S3_REGION: string;
} {
  return {
    S3_ENDPOINT: stub.endpoint,
    S3_BUCKET: stub.bucket,
    S3_ACCESS_KEY_ID: stub.accessKeyId,
    S3_SECRET_ACCESS_KEY: stub.secretAccessKey,
    S3_REGION: "",
  };
}

/**
 * 起桩：监听 127.0.0.1（不对外网暴露），默认随机端口；沙箱浏览器验收用
 * scripts/s3-stub-cli.ts 指定固定端口。close() 由调用方在清理路径上负责
 * 调——包括失败和被信号中断的路径，否则 runner 退不干净。
 */
export function startS3Stub(port = 0): Promise<S3Stub> {
  const objects = new Map<string, StoredObject>();
  const server = createServer((req, res) => {
    void handle(req, res, objects);
  });
  let closing: Promise<void> | undefined;

  return new Promise((resolve, reject) => {
    // 只在 listen 阶段接错误（端口被占等）；起来之后摘掉，真出错就当未捕获
    // 异常暴露出来，不被已经 resolve 的 Promise 吞掉。
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("S3 桩没有拿到监听端口"));
        return;
      }
      resolve({
        endpoint: `http://127.0.0.1:${address.port}`,
        bucket: BUCKET,
        accessKeyId: ACCESS_KEY_ID,
        secretAccessKey: SECRET_ACCESS_KEY,
        // 可以重复调：第二次直接返回第一次的 Promise，不会再碰已经关掉的 server。
        close: () => (closing ??= closeServer(server)),
      });
    });
  });
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  objects: Map<string, StoredObject>,
): Promise<void> {
  if (
    req.method !== "PUT" &&
    req.method !== "GET" &&
    req.method !== "DELETE"
  ) {
    res.writeHead(405, { Allow: "GET, PUT, DELETE" }).end();
    return;
  }
  const key = objectKey(req.url);
  if (key === undefined) {
    res
      .writeHead(400, { "Content-Type": "text/plain" })
      .end("S3 桩只支持 /<bucket>/<key>");
    return;
  }
  if (req.method === "DELETE") {
    // S3 的 DeleteObject 幂等：key 不存在也回成功，桩照这个语义回 204。
    objects.delete(key);
    res.writeHead(204).end();
    return;
  }
  if (req.method === "PUT") {
    let body: Buffer;
    try {
      body = await readBody(req);
    } catch {
      // 请求体没传完连接就断了：这条连接已经不可用，响应发不出去，直接销毁。
      req.destroy();
      return;
    }
    objects.set(key, { body, contentType: req.headers["content-type"] });
    res
      .writeHead(200, { ETag: `"${createHash("sha256").update(body).digest("hex")}"` })
      .end();
    return;
  }
  const object = objects.get(key);
  if (object === undefined) {
    // SDK 从 <Code> 解出错误名 NoSuchKey，S3PhotoStore.get 据此返回 undefined；
    // 换别的 Code 或不回 XML，get 会把「对象不存在」当别的错误抛出去。
    const error =
      '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code>' +
      "<Message>The specified key does not exist.</Message></Error>";
    res
      .writeHead(404, {
        "Content-Type": "application/xml",
        "Content-Length": Buffer.byteLength(error),
      })
      .end(error);
    return;
  }
  const headers: Record<string, string | number> = {
    "Content-Length": object.body.length,
  };
  // Content-Type 原样回传（/photos/:ref 路由靠它设响应头）；PUT 没带就不写这个头。
  if (object.contentType !== undefined) {
    headers["Content-Type"] = object.contentType;
  }
  res.writeHead(200, headers).end(object.body);
}

/** `/<bucket>/<key>` → 对象表的 key；别的形状、或百分号编码不合法时返回 undefined。 */
function objectKey(url: string | undefined): string | undefined {
  if (url === undefined) {
    return undefined;
  }
  // SDK 会在路径后面带 ?x-id=PutObject 一类的查询串，与对象无关。
  const path = url.slice(0, url.indexOf("?") === -1 ? undefined : url.indexOf("?"));
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return undefined;
  }
  return /^\/[^/]+\/.+$/.test(decoded) ? decoded : undefined;
}

/** 把请求体读成一个 Buffer；请求体没传完连接就断开时 reject。 */
function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("error", reject);
    req.on("close", () => {
      // 正常结束时 end 先于 close；没等到 end 连接就关了，不会再有人 resolve / reject。
      if (!req.complete) {
        reject(new Error("S3 桩：请求体没传完连接就断了"));
      }
    });
    req.on("end", () => {
      resolve(Buffer.concat(chunks));
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
    // SDK 的连接池留着 keep-alive 空闲连接时不主动断，不强制关掉，close 的回调
    // 可能一直等不到。
    server.closeAllConnections();
  });
}
