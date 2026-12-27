// npm run db:seed 的 CLI 入口（#1455）：SEED_PHONE_* 的覆盖判定在连库之前
// ——不合法、覆盖后重复时报错、退出码 1，不建连接池；合法时把覆盖后的
// 账号列表传给 seed(repo, accounts)，并打印一行固定提示。
// seed-cli.ts 有顶层副作用（import 时就跑完整个流程），分两层测：
// - 进程内：连库和 .env 换成替身，每个用例 resetModules 后重新 import，
//   断言连没连库、seed 收到什么、打印了什么；
// - tsx 子进程（照 app/scheduler-cli.test.ts）：在临时目录里写 .env 真实
//   运行，证明 tsx 下 startupEnv 读得到 .env、.env 里的值在连库之前就被
//   判定。子进程不给数据库，不会写库。
// 号码一律用 021 000 000x 这类虚构号码（真实号码只写在本地 .env，不进仓库）。
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InMemoryRepository } from "../core/fakes";
import type { Repository } from "../core/ports";

import { ACCOUNTS, type SeedAccount } from "./seed";
import type { SeedIdentity } from "./seed-identity";
import { applySeedPhoneOverrides } from "./seed-phone-overrides";

// 连库、读 .env 都换成替身：seed-cli.ts 在 import 时就调它们，替身的引用
// 放在 vi.hoisted 里，mock 工厂和用例拿到的是同一批。
const mocks = vi.hoisted(() => ({
  getServerRepository: vi.fn<() => Repository>(),
  getServerPool: vi.fn<() => object>(),
  closeServerRepository: vi.fn<() => Promise<void>>(),
  startupEnv: vi.fn<
    (env?: Record<string, string | undefined>, dotenvPath?: string) => Record<string, string | undefined>
  >(),
  seed: vi.fn<(repo: Repository, accounts?: SeedAccount[], identity?: SeedIdentity) => Promise<void>>(),
  pgSeedIdentity: vi.fn<(pool: object) => SeedIdentity>(),
}));

vi.mock("./repository.server", () => ({
  getServerRepository: mocks.getServerRepository,
  getServerPool: mocks.getServerPool,
  closeServerRepository: mocks.closeServerRepository,
}));
vi.mock("../config/startup-env.server", () => ({ startupEnv: mocks.startupEnv }));
// seed-identity 也换成替身：断言的是 CLI 的组装（getServerPool 传给了
// pgSeedIdentity、返回值原样传给 seed），不真建 drizzle 实例。
vi.mock("./seed-identity", () => ({ pgSeedIdentity: mocks.pgSeedIdentity }));
// ACCOUNTS 等保持原样，只把 seed 换成替身：这里断言的是 CLI 传给它的参数。
vi.mock("./seed", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./seed")>();
  return { ...actual, seed: mocks.seed };
});

const HINT = "SEED_PHONE_* 只对还没创建的账号生效";
const PRODUCTION_MESSAGE =
  "生产环境禁止运行 seed：会创建固定手机号的测试账号（含 operator）";

/** 同一份 env 交给纯函数时抛出的文案：CLI 负责原样打印，文案本身由 seed-phone-overrides.test.ts 锁住。 */
function overrideErrorOf(env: Record<string, string | undefined>): string {
  try {
    applySeedPhoneOverrides(ACCOUNTS, env);
  } catch (error) {
    if (error instanceof Error) {
      return error.message;
    }
    throw error;
  }
  throw new Error("这份 env 应当让 applySeedPhoneOverrides 报错，却没有");
}

/** 接住 CLI 的全部输出：disableConsoleIntercept: true（vite.config.ts），换成空实现，错误输出不混进测试报告。 */
function spyConsole() {
  return {
    log: vi.spyOn(console, "log").mockImplementation(() => {}),
    error: vi.spyOn(console, "error").mockImplementation(() => {}),
  };
}

/** 重新跑一遍 CLI：先清掉模块缓存，import 时 seed-cli.ts 的顶层流程再走一次。 */
async function runCli(): Promise<void> {
  vi.resetModules();
  await import("./seed-cli");
}

describe("seed-cli：SEED_PHONE_* 覆盖在连库之前判定（进程内，连库和 .env 换成替身）", () => {
  let repo: InMemoryRepository;
  let spies: ReturnType<typeof spyConsole>;
  let previousExitCode: typeof process.exitCode;
  // getServerPool / pgSeedIdentity 的替身返回值：断言 CLI 把前者传给后者、
  // 后者的返回值原样传给 seed 当第三参。
  const poolStub = {};
  const identityStub: SeedIdentity = {
    store: {} as SeedIdentity["store"],
    markIdPhotoDeleted: async () => {},
  };

  beforeEach(() => {
    repo = new InMemoryRepository();
    mocks.getServerRepository.mockReset().mockReturnValue(repo);
    mocks.getServerPool.mockReset().mockReturnValue(poolStub);
    mocks.closeServerRepository.mockReset().mockResolvedValue(undefined);
    mocks.startupEnv.mockReset().mockReturnValue({});
    mocks.seed.mockReset();
    mocks.pgSeedIdentity.mockReset().mockReturnValue(identityStub);
    spies = spyConsole();
    previousExitCode = process.exitCode;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    // CLI 失败时会设 exitCode = 1：恢复成用例之前的值，不留给测试进程。
    process.exitCode = previousExitCode;
  });

  it("一个 SEED_PHONE_* 都没配：从 startupEnv() 取环境，seed 收到连库得到的 Repository 和 ACCOUNTS，不打印提示", async () => {
    await runCli();

    expect(mocks.startupEnv).toHaveBeenCalledTimes(1);
    expect(mocks.startupEnv).toHaveBeenCalledWith();
    expect(mocks.seed).toHaveBeenCalledTimes(1);
    expect(mocks.seed.mock.calls[0]).toEqual([repo, ACCOUNTS, identityStub]);
    // 种子 Worker 的核验记录（#2518）：getServerPool 的池传给了 pgSeedIdentity。
    expect(mocks.pgSeedIdentity).toHaveBeenCalledTimes(1);
    expect(mocks.pgSeedIdentity).toHaveBeenCalledWith(poolStub);
    expect(spies.log).not.toHaveBeenCalled();
    expect(spies.error).not.toHaveBeenCalled();
    expect(process.exitCode).not.toBe(1);
    expect(mocks.closeServerRepository).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: "空串", value: "" },
    { label: "只有空白", value: " \t " },
  ])("SEED_PHONE_WORKER_1 是$label：算没配，seed 收到原号码，不打印提示", async ({ value }) => {
    mocks.startupEnv.mockReturnValue({ SEED_PHONE_WORKER_1: value });

    await runCli();

    expect(mocks.seed).toHaveBeenCalledTimes(1);
    expect(mocks.seed.mock.calls[0]).toEqual([repo, ACCOUNTS, identityStub]);
    expect(spies.log).not.toHaveBeenCalled();
    expect(spies.error).not.toHaveBeenCalled();
  });

  it("合法覆盖：seed 收到覆盖后的列表——worker-1 写成 E.164，其余账号和角色、Operator 权限不变", async () => {
    mocks.startupEnv.mockReturnValue({ SEED_PHONE_WORKER_1: "021 000 0009" });

    await runCli();

    expect(mocks.seed).toHaveBeenCalledTimes(1);
    const [seedRepo, accounts] = mocks.seed.mock.calls[0];
    expect(seedRepo).toBe(repo);
    expect(accounts).toEqual([
      { id: "requester-1", phone: "+64210000001", role: "requester" },
      { id: "worker-1", phone: "+64210000009", role: "worker" },
      { id: "worker-2", phone: "+64210000003", role: "worker" },
      {
        id: "operator-1",
        phone: "+64210000004",
        role: "operator",
        operatorPermission: "finance",
      },
      {
        id: "operator-2",
        phone: "+64210000005",
        role: "operator",
        operatorPermission: "general",
      },
    ]);
    expect(spies.error).not.toHaveBeenCalled();
    expect(process.exitCode).not.toBe(1);
  });

  it("有覆盖生效时恰好打印一行固定提示，不回显号码；提示在连库之前", async () => {
    mocks.startupEnv.mockReturnValue({ SEED_PHONE_WORKER_1: "021 000 0009" });

    await runCli();

    expect(spies.log.mock.calls).toEqual([[HINT]]);
    expect(spies.log.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.getServerRepository.mock.invocationCallOrder[0],
    );
    expect(spies.log.mock.invocationCallOrder[0]).toBeLessThan(mocks.seed.mock.invocationCallOrder[0]);
  });

  it("两个账号各自覆盖：提示仍只打印一行", async () => {
    mocks.startupEnv.mockReturnValue({
      SEED_PHONE_WORKER_1: "021 000 0009",
      SEED_PHONE_OPERATOR_2: "+64210000010",
    });

    await runCli();

    expect(spies.log.mock.calls).toEqual([[HINT]]);
    expect(mocks.seed.mock.calls[0][1]?.map((account) => account.phone)).toEqual([
      "+64210000001",
      "+64210000009",
      "+64210000003",
      "+64210000004",
      "+64210000010",
    ]);
  });

  it("配成本账号自己的原号码：号码不变，但同样算配了覆盖，照样打印提示", async () => {
    mocks.startupEnv.mockReturnValue({ SEED_PHONE_WORKER_1: "021 000 0002" });

    await runCli();

    expect(mocks.seed.mock.calls[0]).toEqual([repo, ACCOUNTS, identityStub]);
    expect(spies.log.mock.calls).toEqual([[HINT]]);
  });

  it.each([
    {
      label: "覆盖值不合法",
      env: { SEED_PHONE_WORKER_1: "seed-cli-test-invalid-marker" },
    },
    {
      label: "覆盖成别的账号的原号码",
      env: { SEED_PHONE_WORKER_1: "021 000 0003" },
    },
  ])(
    "$label：打印纯函数的报错（不含填的号码），退出码 1；不连库、不调 seed、不打印提示",
    async ({ env }) => {
      mocks.startupEnv.mockReturnValue(env);

      await runCli();

      expect(mocks.getServerRepository).not.toHaveBeenCalled();
      expect(mocks.seed).not.toHaveBeenCalled();
      expect(spies.error).toHaveBeenCalledTimes(1);
      expect(spies.error.mock.calls[0][0]).toBe(`seed 失败：${overrideErrorOf(env)}`);
      for (const value of Object.values(env)) {
        expect(spies.error.mock.calls[0][0]).not.toContain(value.replace(/ /g, ""));
      }
      expect(spies.log).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    },
  );

  it("连库失败（比如没配 DATABASE_URL）：提示照样打印；打印报错、退出码 1，seed 不被调用，仍然关闭连接池", async () => {
    mocks.startupEnv.mockReturnValue({ SEED_PHONE_WORKER_1: "021 000 0009" });
    mocks.getServerRepository.mockImplementation(() => {
      throw new Error("未设置 DATABASE_URL");
    });

    await runCli();

    expect(spies.log.mock.calls).toEqual([[HINT]]);
    expect(spies.error.mock.calls).toEqual([["seed 失败：未设置 DATABASE_URL"]]);
    expect(mocks.seed).not.toHaveBeenCalled();
    expect(mocks.closeServerRepository).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  it("seed 自己失败：提示照样打印，报错、退出码 1，连接池关闭", async () => {
    mocks.startupEnv.mockReturnValue({ SEED_PHONE_WORKER_1: "021 000 0009" });
    mocks.seed.mockRejectedValue(new Error("种子账号 worker-1 的手机号不合法"));

    await runCli();

    expect(spies.log.mock.calls).toEqual([[HINT]]);
    expect(spies.error.mock.calls).toEqual([["seed 失败：种子账号 worker-1 的手机号不合法"]]);
    expect(mocks.closeServerRepository).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  it("生产模式：照旧拒绝——不读 .env、不连库、不调 seed、不打印提示，哪怕配了不合法的覆盖", async () => {
    vi.stubEnv("PROD", true);
    mocks.startupEnv.mockReturnValue({ SEED_PHONE_WORKER_1: "seed-cli-test-invalid-marker" });

    await runCli();

    expect(spies.error.mock.calls).toEqual([[PRODUCTION_MESSAGE]]);
    expect(mocks.startupEnv).not.toHaveBeenCalled();
    expect(mocks.getServerRepository).not.toHaveBeenCalled();
    expect(mocks.seed).not.toHaveBeenCalled();
    expect(spies.log).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});

// ---- tsx 子进程：真实读临时目录里的 .env ----

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI = join(ROOT, "app", "db", "seed-cli.ts");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

/** 子进程没有数据库：CLI 停在连库这一步时 stderr 的完整输出。 */
const MISSING_DATABASE_URL =
  "seed 失败：未设置 DATABASE_URL：请配置 PostgreSQL 连接串（本地写在 .env），并先跑 npm run db:migrate 建表\n";

/** 跑一次 CLI，返回退出码、stdout、stderr（子进程起不来或被杀掉都会让用例失败）。 */
function runSeedCli(
  cwd: string,
  env: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(TSX, [CLI], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    // PATH / HOME 之外只给 DATABASE_URL：显式给空串，repository.server 才不去读
    // .env（它只在 undefined 时读），子进程不会连库。
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DATABASE_URL: "", ...env },
  });
  if (result.error) throw result.error;
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

// 负载下 tsx 冷启动会超过 vitest 默认 5 秒：用例超时对齐子进程超时 + 5 秒（#3141）。
describe("seed-cli：tsx 子进程从 .env 读 SEED_PHONE_*", { timeout: 35_000 }, () => {
  let dir: string;

  beforeEach(() => {
    // 在临时目录里跑：startupEnv() 读的是当前目录的 .env，仓库里的（维护者
    // 本地可能写着真实号码）不会被读到，用例不受它影响。
    dir = mkdtempSync(join(tmpdir(), "labors-seed-cli-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it(".env 里的覆盖不合法：退出码 1，stderr 是纯函数的报错（只写变量名），没走到连库", () => {
    writeFileSync(join(dir, ".env"), "SEED_PHONE_WORKER_1=seed-cli-test-invalid-marker\n");

    const output = runSeedCli(dir);

    expect(output).toEqual({
      status: 1,
      stdout: "",
      stderr: `seed 失败：${overrideErrorOf({ SEED_PHONE_WORKER_1: "seed-cli-test-invalid-marker" })}\n`,
    });
    expect(output.stderr).not.toContain("seed-cli-test-invalid-marker");
    expect(output.stderr).not.toContain("未设置 DATABASE_URL");
  });

  it(".env 里的覆盖合法：stdout 只有固定提示（证明 .env 被读到、提示不回显号码），之后才停在连库失败", () => {
    writeFileSync(join(dir, ".env"), 'SEED_PHONE_WORKER_1="021 000 0009"\n');

    const output = runSeedCli(dir);

    expect(output).toEqual({ status: 1, stdout: `${HINT}\n`, stderr: MISSING_DATABASE_URL });
    expect(`${output.stdout}${output.stderr}`).not.toContain("0000009");
  });

  it.each([
    { label: ".env 里配的是空串", envFile: "SEED_PHONE_WORKER_1=\n" },
    { label: ".env 里配的只有空格", envFile: 'SEED_PHONE_WORKER_1="   "\n' },
    { label: "没有 .env 文件", envFile: undefined },
  ])("$label：算没配，不打印提示", ({ envFile }) => {
    if (envFile !== undefined) {
      writeFileSync(join(dir, ".env"), envFile);
    }

    expect(runSeedCli(dir)).toEqual({ status: 1, stdout: "", stderr: MISSING_DATABASE_URL });
  });

  it("生产模式（NODE_ENV=production）：照旧拒绝，.env 里的覆盖不被读取、不被判定", () => {
    writeFileSync(join(dir, ".env"), "SEED_PHONE_WORKER_1=seed-cli-test-invalid-marker\n");

    expect(runSeedCli(dir, { NODE_ENV: "production" })).toEqual({
      status: 1,
      stdout: "",
      stderr: `${PRODUCTION_MESSAGE}\n`,
    });
  });
});
