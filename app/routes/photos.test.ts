import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Route } from "./+types/photos";

import { loader } from "./photos";
import { closeServerPhotoStore, getServerPhotoStore } from "../photos/photo-store.server";

// env 设置同 photo-store.server.test.ts：5 个变量都 stub 成非 undefined，
// S3_* 设成 ""（空字符串按「没配」算），PHOTO_DIR 指向临时目录。
let tempDirs: string[] = [];

async function stubDiskEnv(): Promise<string> {
  const photoDir = await mkdtemp(path.join(tmpdir(), "labors-photos-route-"));
  tempDirs.push(photoDir);
  vi.stubEnv("S3_ENDPOINT", "");
  vi.stubEnv("S3_BUCKET", "");
  vi.stubEnv("S3_ACCESS_KEY_ID", "");
  vi.stubEnv("S3_SECRET_ACCESS_KEY", "");
  vi.stubEnv("PHOTO_DIR", photoDir);
  return photoDir;
}

function loadPhoto(ref: string): Route.LoaderArgs {
  return {
    request: new Request(`http://x/photos/${ref}`),
    params: { ref },
    context: {},
  } as Route.LoaderArgs;
}

/** loader 对 404 的表达是 throw data(null, { status: 404 })，捕获后看 init.status。 */
async function catchStatus(ref: string): Promise<number | undefined> {
  let caught: unknown;
  try {
    await loader(loadPhoto(ref));
  } catch (error) {
    caught = error;
  }
  return (caught as { init?: ResponseInit } | undefined)?.init?.status;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeServerPhotoStore();
  await Promise.all(
    tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
  );
  tempDirs = [];
});

describe("photos loader", () => {
  it("已存的照片返回 200、原字节和 contentType，Cache-Control 私有不缓存", async () => {
    await stubDiskEnv();
    const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
    const ref = await getServerPhotoStore().put(bytes, "image/png");

    const response = await loader(loadPhoto(ref));

    expect(response).toBeInstanceOf(Response);
    expect(response!.status).toBe(200);
    expect(response!.headers.get("Content-Type")).toBe("image/png");
    expect(response!.headers.get("Cache-Control")).toBe("private, no-store");
    expect(new Uint8Array(await response!.arrayBuffer())).toEqual(bytes);
  });

  it("没传 contentType 的照片回落到 application/octet-stream", async () => {
    await stubDiskEnv();
    const ref = await getServerPhotoStore().put(new Uint8Array([5, 6]));

    const response = await loader(loadPhoto(ref));

    expect(response!.headers.get("Content-Type")).toBe(
      "application/octet-stream",
    );
  });

  it("未知但格式合法的 ref 返回 404", async () => {
    await stubDiskEnv();

    expect(await catchStatus(randomUUID())).toBe(404);
  });

  it("非法 ref（路径穿越、非 UUID）返回 404", async () => {
    await stubDiskEnv();

    expect(await catchStatus("../x")).toBe(404);
    expect(await catchStatus("not-a-ref")).toBe(404);
  });

  it("生产构建下返回 404（requireDev）", async () => {
    await stubDiskEnv();
    vi.stubEnv("PROD", true);

    expect(await catchStatus(randomUUID())).toBe(404);
  });
});
