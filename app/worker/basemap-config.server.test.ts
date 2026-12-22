import { afterEach, describe, expect, it, vi } from "vitest";

import { readBasemapKey } from "./basemap-config.server";

// 让 cwd 下的 .env「存在」：readBasemapKey 只在 .env 存在时才读它，CI 里
// 没有这个文件——不替换的话「读不读 .env」的用例在 CI 里怎么改都不会红。
// loadEnvFile 在每条用例里都被替身接管，不会读到宿主机的 .env。
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) =>
      path === ".env" || actual.existsSync(path),
  };
});

const ENV = "LINZ_BASEMAPS_API_KEY";

function stubLoadEnvFile(dotenvValue?: string) {
  return vi.spyOn(process, "loadEnvFile").mockImplementation(() => {
    if (dotenvValue !== undefined) process.env[ENV] = dotenvValue;
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("readBasemapKey", () => {
  it.each([
    { label: "空串", value: "" },
    { label: "只有空格", value: "   " },
    { label: "只有 TAB 和 LF", value: "\t\n" },
    { label: "CR 与空格混合", value: " \r\n " },
  ])("$label → null（按没配处理）", ({ value }) => {
    vi.stubEnv(ENV, value);
    stubLoadEnvFile();
    expect(readBasemapKey()).toBeNull();
  });

  it("没配（shell 和 .env 都没有）→ null，且去读过一次 .env", () => {
    vi.stubEnv(ENV, undefined);
    const loadEnvFile = stubLoadEnvFile();
    expect(readBasemapKey()).toBeNull();
    expect(loadEnvFile).toHaveBeenCalledOnce();
    expect(loadEnvFile).toHaveBeenCalledWith(".env");
  });

  it("有值 → 返回 trim 后的值", () => {
    vi.stubEnv(ENV, "  abc  ");
    stubLoadEnvFile();
    expect(readBasemapKey()).toBe("abc");
  });

  it("shell 里没有、.env 里有：本地开发从 .env 读到 trim 后的值", () => {
    vi.stubEnv(ENV, undefined);
    stubLoadEnvFile(" dev-key \n");
    expect(readBasemapKey()).toBe("dev-key");
  });

  it("已设置（含空串）时不读 .env：测试或部署设成空串不被本地 .env 覆盖", () => {
    vi.stubEnv(ENV, "");
    const loadEnvFile = stubLoadEnvFile("from-dotenv");
    expect(readBasemapKey()).toBeNull();
    expect(loadEnvFile).not.toHaveBeenCalled();
  });

  it("不缓存：两次调用之间改 process.env，返回跟着变", () => {
    stubLoadEnvFile();
    vi.stubEnv(ENV, "first");
    expect(readBasemapKey()).toBe("first");
    vi.stubEnv(ENV, "second");
    expect(readBasemapKey()).toBe("second");
    vi.stubEnv(ENV, "");
    expect(readBasemapKey()).toBeNull();
  });
});
