// runDevExpireBan（到期 CLI 的输出与退出码）的用例（#2073）：不碰库、
// 不碰进程 I/O，expire 用注入的桩。expireLatestBan 的 PG 用例（追加事件、
// 失败不写库、恶意输入）在 app/db/postgres-repository.test.ts——连测试库的
// 用例只能放在那里（app/db/pg-test-isolation.test.ts 的守卫，#129：多个
// 测试文件并行对同一个库 TRUNCATE 会互相干扰）；CLI 子进程的输出与退出码
// 在 dev-expire-ban-cli.test.ts。
import { describe, expect, it } from "vitest";

import { DEV_EXPIRE_BAN_USAGE, runDevExpireBan } from "./dev-expire-ban";

describe("runDevExpireBan：到期 CLI 的输出与退出码", () => {
  it("到期成功：stdout 一行结果（含新事件的 seq），退出码 0，expire 收到原始参数", async () => {
    const calls: unknown[] = [];

    const output = await runDevExpireBan(["+64219990001"], async (phone) => {
      calls.push(phone);
      return { ok: true, seq: 42 };
    });

    expect(calls).toEqual(["+64219990001"]);
    expect(output).toEqual({
      exitCode: 0,
      stdout: "已让这条 Ban 到期（追加事件 seq 42）：该 Worker 现在视为不在 Ban 中\n",
      stderr: "",
    });
  });

  it.each([
    { name: "不带参数", argv: [] },
    { name: "手机号没加引号、被 shell 拆成三段", argv: ["021", "999", "0001"] },
    { name: "带多余参数", argv: ["+64219990001", "多余参数"] },
  ])("$name：只输出用法、不调用 expire（不连库），退出码 1", async ({ argv }) => {
    let expireCalls = 0;

    const output = await runDevExpireBan(argv, async () => {
      expireCalls += 1;
      return { ok: true, seq: 1 };
    });

    expect(expireCalls).toBe(0);
    expect(output).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: `${DEV_EXPIRE_BAN_USAGE}\n`,
    });
  });

  it.each([
    [
      "invalid_phone",
      "手机号不合法：只接受 0 开头的本地号码或 + 开头的 E.164 号码（带空格时要加引号）",
    ],
    [
      "no_worker",
      "该手机号没有已注册的 Worker：本脚本只让 Worker 的 Ban 到期（未注册或其他角色都不行）",
    ],
    [
      "no_active_expiring_ban",
      "没有可到期的 Ban：该 Worker 最新一条事件不是带未来到期日的 ban（没 Ban 过、已到期、不带到期日或已解除都不行）",
    ],
  ] as const)("到期失败（%s）：stderr 是固定文案、不回显输入，stdout 为空，退出码 1", async (reason, message) => {
    const output = await runDevExpireBan(["+64219990001"], async () => ({
      ok: false,
      reason,
    }));

    expect(output).toEqual({ exitCode: 1, stdout: "", stderr: `${message}\n` });
  });

  it("expire 抛错时原样抛给调用方（由 CLI 统一报「让 Ban 到期失败」）", async () => {
    const failure = new Error("连不上数据库");

    await expect(
      runDevExpireBan(["+64219990001"], async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });
});
