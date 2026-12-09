import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { closeServerPhotoStore, getServerPhotoStore } from "./photo-store.server";
import { DiskPhotoStore } from "./disk-photo-store";
import { S3PhotoStore } from "./s3-photo-store";

// 复制自 disk-photo-store.test.ts 的 makeTempDir：每个用例独立的临时目录。
let tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "labors-photo-store-server-"));
  tempDirs.push(dir);
  return dir;
}

// 5 个变量都要 stub 成非 undefined：留 undefined 的话 getServerPhotoStore 会
// 从宿主机 .env 读进值（S3_* 设成 ""，空字符串按「没配」处理）。
async function stubDiskEnv(): Promise<string> {
  const photoDir = await makeTempDir();
  vi.stubEnv("S3_ENDPOINT", "");
  vi.stubEnv("S3_BUCKET", "");
  vi.stubEnv("S3_ACCESS_KEY_ID", "");
  vi.stubEnv("S3_SECRET_ACCESS_KEY", "");
  vi.stubEnv("PHOTO_DIR", photoDir);
  return photoDir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeServerPhotoStore();
  await Promise.all(
    tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
  );
  tempDirs = [];
});

describe("getServerPhotoStore", () => {
  it("没配 S3_* 时返回 DiskPhotoStore，写入落在 PHOTO_DIR 指的目录", async () => {
    const photoDir = await stubDiskEnv();

    const store = getServerPhotoStore();

    expect(store).toBeInstanceOf(DiskPhotoStore);
    const ref = await store.put("disk", "text/plain");
    // PHOTO_DIR 生效：文件写在临时目录里，而不是默认的 .data/photos。
    expect(await readdir(photoDir)).toContain(ref);
    const photo = await store.get(ref);
    expect(photo?.data).toEqual(new TextEncoder().encode("disk"));
    expect(photo?.contentType).toBe("text/plain");
  });

  it("4 个 S3_* 都配了时返回 S3PhotoStore（只构造，不发请求）", async () => {
    const photoDir = await makeTempDir();
    vi.stubEnv("S3_ENDPOINT", "http://localhost:9000");
    vi.stubEnv("S3_BUCKET", "labors-photos");
    vi.stubEnv("S3_ACCESS_KEY_ID", "minioadmin");
    vi.stubEnv("S3_SECRET_ACCESS_KEY", "minioadmin");
    vi.stubEnv("PHOTO_DIR", photoDir);

    const store = getServerPhotoStore();

    expect(store).toBeInstanceOf(S3PhotoStore);
  });

  it("只配了一部分 S3_* 时抛错，信息列出缺的变量名", async () => {
    await stubDiskEnv();
    vi.stubEnv("S3_ENDPOINT", "http://localhost:9000");
    vi.stubEnv("S3_BUCKET", "labors-photos");

    let caught: unknown;
    try {
      getServerPhotoStore();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    // 缺的两个要列出来，配了的 S3_ENDPOINT 不能出现在「缺」清单里。
    expect(message).toContain("缺：S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY");
  });

  it("同一进程内是单例，close 后再取是新实例，仍能读到之前 put 的 ref", async () => {
    await stubDiskEnv();

    const first = getServerPhotoStore();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const ref = await first.put(bytes, "image/png");
    expect(getServerPhotoStore()).toBe(first);

    await closeServerPhotoStore();
    const second = getServerPhotoStore();
    expect(second).not.toBe(first);

    const photo = await second.get(ref);
    expect(photo?.data).toEqual(bytes);
    expect(photo?.contentType).toBe("image/png");
  });
});
