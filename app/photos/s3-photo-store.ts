import { randomUUID } from "node:crypto";

import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

import type { PhotoStore } from "../core/ports";
import { isValidPhotoRef } from "./photo-ref";

/**
 * S3PhotoStore 依赖的 S3 客户端子集：只用到 send，
 * 测试注入假客户端（app/photos/s3-photo-store.test.ts），
 * 生产传 createS3Client 的返回值（#78：S3 兼容、path-style）。
 */
export interface S3LikeClient {
  send(command: unknown): Promise<unknown>;
}

export interface S3ClientOptions {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
}

/**
 * 建 S3 兼容客户端：强制 path-style（自建 MinIO 等兼容存储按路径寻址）。
 * 只在服务端装配时调用，不要在模块顶层建实例（npm run build 会静态执行模块）。
 */
export function createS3Client(options: S3ClientOptions): S3Client {
  return new S3Client({
    endpoint: options.endpoint,
    forcePathStyle: true,
    region: options.region ?? "us-east-1",
    credentials: {
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
    },
  });
}

/**
 * S3 兼容对象存储的照片存储（#78）：Key 即返回给调用方的 ref
 * （randomUUID()；形状由 photo-ref.ts 的 isValidPhotoRef 把关）。
 * 字符串按 UTF-8 编码成 Uint8Array 上传。
 */
export class S3PhotoStore implements PhotoStore {
  constructor(
    private readonly deps: { client: S3LikeClient; bucket: string },
  ) {}

  async put(
    data: Uint8Array | string,
    contentType?: string,
  ): Promise<string> {
    const ref = randomUUID();
    await this.deps.client.send(
      new PutObjectCommand({
        Bucket: this.deps.bucket,
        Key: ref,
        Body: typeof data === "string" ? new TextEncoder().encode(data) : data,
        ContentType: contentType,
      }),
    );
    return ref;
  }

  async get(
    ref: string,
  ): Promise<{ data: Uint8Array; contentType?: string } | undefined> {
    if (!isValidPhotoRef(ref)) {
      return undefined;
    }
    let output: unknown;
    try {
      output = await this.deps.client.send(
        new GetObjectCommand({ Bucket: this.deps.bucket, Key: ref }),
      );
    } catch (err) {
      // 对象不存在是正常的「未知 ref」；其他错误（网络、凭据）照抛。
      if (err instanceof Error && err.name === "NoSuchKey") {
        return undefined;
      }
      throw err;
    }
    if (!hasReadableBody(output)) {
      throw new Error("S3PhotoStore.get: 响应里没有可读的 Body");
    }
    return {
      data: await output.Body.transformToByteArray(),
      contentType: readContentType(output),
    };
  }

  async delete(ref: string): Promise<void> {
    if (!isValidPhotoRef(ref)) {
      return;
    }
    await this.deps.client.send(
      new DeleteObjectCommand({ Bucket: this.deps.bucket, Key: ref }),
    );
  }
}

/** SDK 的 GetObject 响应 Body 形状校验：拿到的毕竟还是外部输入。 */
function hasReadableBody(
  value: unknown,
): value is { Body: { transformToByteArray(): Promise<Uint8Array> } } {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const body: unknown = (value as { Body?: unknown }).Body;
  return (
    typeof body === "object" &&
    body !== null &&
    typeof (body as { transformToByteArray?: unknown })
      .transformToByteArray === "function"
  );
}

function readContentType(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const contentType: unknown = (value as { ContentType?: unknown })
    .ContentType;
  return typeof contentType === "string" ? contentType : undefined;
}
