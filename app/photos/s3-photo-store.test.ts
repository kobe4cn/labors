import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";

import type { PhotoStore } from "../core/ports";
import {
  S3PhotoStore,
  createS3Client,
  type S3LikeClient,
} from "./s3-photo-store";

/**
 * 假 S3 客户端：记录收到的命令、在内存里存对象（#78：S3 适配器
 * 不连真实服务，沙箱里也连不到宿主机的对象存储）。
 */
class FakeS3Client implements S3LikeClient {
  readonly commands: (
    | PutObjectCommand
    | GetObjectCommand
    | DeleteObjectCommand
  )[] = [];
  private objects = new Map<
    string,
    { body: Uint8Array; contentType?: string }
  >();

  send(
    command: PutObjectCommand | GetObjectCommand | DeleteObjectCommand,
  ): Promise<Record<string, unknown>> {
    this.commands.push(command);
    if (command instanceof PutObjectCommand) {
      const { Bucket, Key, Body, ContentType } = command.input;
      if (Key === undefined) {
        throw new Error("PutObjectCommand 缺 Key");
      }
      this.objects.set(Key, {
        body: toBytes(Body),
        contentType: ContentType,
      });
      return Promise.resolve({ Bucket });
    }
    if (command instanceof DeleteObjectCommand) {
      const { Key } = command.input;
      if (Key === undefined) {
        throw new Error("DeleteObjectCommand 缺 Key");
      }
      this.objects.delete(Key);
      return Promise.resolve({});
    }
    const { Key } = command.input;
    if (Key === undefined) {
      throw new Error("GetObjectCommand 缺 Key");
    }
    const object = this.objects.get(Key);
    if (object === undefined) {
      return Promise.reject(noSuchKey());
    }
    return Promise.resolve({
      Body: {
        transformToByteArray: () => Promise.resolve(object.body),
      },
      ContentType: object.contentType,
    });
  }
}

function toBytes(body: PutObjectCommand["input"]["Body"]): Uint8Array {
  if (typeof body === "string") {
    return new TextEncoder().encode(body);
  }
  if (body instanceof Uint8Array) {
    return body;
  }
  throw new Error(`测试不支持的 Body 类型：${typeof body}`);
}

function noSuchKey(): Error {
  const err = new Error("The specified key does not exist.");
  err.name = "NoSuchKey";
  return err;
}

function makeStore(): {
  store: PhotoStore;
  client: FakeS3Client;
  sent: () => PutObjectCommand[];
} {
  const client = new FakeS3Client();
  const store = new S3PhotoStore({ client, bucket: "photos-test" });
  return {
    store,
    client,
    sent: () => client.commands.filter((c) => c instanceof PutObjectCommand),
  };
}

describe("S3PhotoStore", () => {
  it("put 发 PutObjectCommand：带 Bucket、UUID 形状的 Key、Body 和 ContentType；连续两次 Key 不同", async () => {
    const { store, client, sent } = makeStore();
    const bytes = new Uint8Array([0, 1, 254, 255]);

    const ref = await store.put(bytes, "image/jpeg");
    const secondRef = await store.put(new Uint8Array([1]), "image/png");

    expect(client.commands[0]).toBeInstanceOf(PutObjectCommand);
    const inputs = sent().map((command) => command.input);
    expect(inputs.map((input) => input.Bucket)).toEqual([
      "photos-test",
      "photos-test",
    ]);
    // Key（即返回的 ref）是 UUID 形状且两次不同，重启后也不会撞号
    expect(inputs[0].Key).toBe(ref);
    expect(ref).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(secondRef).not.toBe(ref);
    expect(inputs[0].ContentType).toBe("image/jpeg");
    expect(inputs[0].Body).toEqual(bytes);
  });

  it("put 存字符串时按 UTF-8 编码成字节上传", async () => {
    const { store, sent } = makeStore();
    await store.put("完工证据", "text/plain");
    expect(sent()[0].input.Body).toEqual(
      new TextEncoder().encode("完工证据"),
    );
  });

  it("get 能读回 put 的内容与 contentType；没传 contentType 时是 undefined", async () => {
    const { store } = makeStore();
    const bytes = new Uint8Array([7, 8, 9]);
    const withType = await store.put(bytes, "image/jpeg");
    const withoutType = await store.put(new Uint8Array([1]));

    expect(await store.get(withType)).toEqual({
      data: bytes,
      contentType: "image/jpeg",
    });
    expect(await store.get(withoutType)).toEqual({
      data: new Uint8Array([1]),
      contentType: undefined,
    });
  });

  it("get 用 GetObjectCommand 按同一 Bucket 和 Key 取", async () => {
    const { store, client } = makeStore();
    const ref = await store.put(new Uint8Array([1]));
    client.commands.length = 0;

    await store.get(ref);

    const get = client.commands[0];
    expect(get).toBeInstanceOf(GetObjectCommand);
    expect(get?.input).toEqual({ Bucket: "photos-test", Key: ref });
  });

  it("NoSuchKey（对象不存在）返回 undefined", async () => {
    const { store } = makeStore();
    expect(
      await store.get("00000000-0000-4000-8000-000000000000"),
    ).toBeUndefined();
  });

  it("非法 ref（路径穿越等）返回 undefined，且不发起请求", async () => {
    const { store, client } = makeStore();
    expect(await store.get("../x")).toBeUndefined();
    expect(client.commands).toHaveLength(0);
  });

  it("delete 用 DeleteObjectCommand 按同一 Bucket 和 Key 删，之后 get 返回 undefined", async () => {
    const { store, client } = makeStore();
    const ref = await store.put(new Uint8Array([1]));
    client.commands.length = 0;

    await store.delete(ref);

    const del = client.commands[0];
    expect(del).toBeInstanceOf(DeleteObjectCommand);
    expect(del?.input).toEqual({ Bucket: "photos-test", Key: ref });
    expect(await store.get(ref)).toBeUndefined();
  });

  it("delete 不存在的合法 ref 不报错（DeleteObject 幂等）", async () => {
    const { store } = makeStore();
    await expect(
      store.delete("00000000-0000-4000-8000-000000000000"),
    ).resolves.toBeUndefined();
  });

  it("delete 非法 ref（路径穿越等）不发请求、不抛错", async () => {
    const { store, client } = makeStore();
    await store.delete("../x");
    await store.delete("photo-1/../../etc/passwd");
    expect(client.commands).toHaveLength(0);
  });

  it("NoSuchKey 之外的错误照抛", async () => {
    const client = new FakeS3Client();
    const original = client.send.bind(client);
    client.send = (command) => {
      if (command instanceof GetObjectCommand) {
        const err = new Error("getaddrinfo ENOTFOUND mock-endpoint");
        err.name = "NetworkingError";
        return Promise.reject(err);
      }
      return original(command);
    };
    const store = new S3PhotoStore({ client, bucket: "photos-test" });
    const ref = await store.put(new Uint8Array([1]));

    await expect(store.get(ref)).rejects.toThrow(/ENOTFOUND/);
  });
});

describe("createS3Client", () => {
  it("返回可直接注入 S3PhotoStore 的客户端（path-style），不发任何请求", () => {
    // 只构造不发请求：S3Client 建实例不做网络 I/O。
    const client: S3LikeClient = createS3Client({
      endpoint: "http://127.0.0.1:9000",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
    });
    expect(typeof client.send).toBe("function");
  });
});
