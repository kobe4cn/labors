import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { assertExternalServices } from "./external-services";
import { startupEnv } from "./startup-env.server";

describe("startupEnv（#1397 验收：.env 里的开关不能绕过启动判定）", () => {
  const dirs: string[] = [];
  const dotenv = (content: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "startup-env-"));
    dirs.push(dir);
    const path = join(dir, ".env");
    writeFileSync(path, content);
    return path;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
  });

  it("没有 .env：原样返回传入的环境变量", () => {
    const env = { A: "1" };
    expect(startupEnv(env, "/nonexistent/.env")).toBe(env);
  });

  it(".env 只补缺的键，已有的键（包括空串）以传入的为准，同 loadEnvFile", () => {
    const path = dotenv("A=from-file\nB=from-file\nC=from-file\n");
    expect(startupEnv({ A: "from-env", B: "" }, path)).toEqual({
      A: "from-env",
      B: "",
      C: "from-file",
    });
  });

  it("生产 + PAYMENT_GATEWAY 只写在 .env 里：启动判定照样拒绝", () => {
    const path = dotenv("PAYMENT_GATEWAY=fake\n");
    expect(() =>
      assertExternalServices({ production: true, env: startupEnv({}, path) }),
    ).toThrow(/PAYMENT_GATEWAY/);
  });

  it("显式置空的 PAYMENT_GATEWAY（e2e、smoke 的做法）不被 .env 里的值顶掉", () => {
    const path = dotenv("PAYMENT_GATEWAY=fake\n");
    expect(() =>
      assertExternalServices({
        production: true,
        env: startupEnv({ PAYMENT_GATEWAY: "" }, path),
      }),
    ).not.toThrow();
  });
});
