// 开发环境浏览器验收取码（#1453，#1355 拆）的单元测试。issueLoginCode 走的是
// 真实的 createOtpService（同一个 Repository、同一套校验、限频和哈希），只是
// 短信出口换成本模块内联的捕获式 SmsSender，把明文码交还给调用方。Repository
// 用 InMemoryRepository，不连库（连库用例只能放在 postgres-repository.test.ts）。
// CLI 的输出与退出码逻辑（runDevLoginCode）不碰进程 I/O，在这里直接测；
// dev-login-code-cli.ts 有顶层 await，由 dev-login-code-cli.test.ts 用子进程测。
// 只有「发码成功却交不出码」的兜底要换掉 createOtpService 才走得到（文件末尾，
// doMock + 动态 import 一份重新加载的模块，不影响上面的用例）。
import { afterEach, describe, expect, it, vi } from "vitest";

import { CODE_TTL_MS, RESEND_INTERVAL_MS } from "../app/auth/otp";
import { createOtpService } from "../app/auth/otp-service";
import { FakeClock, FakeSmsSender, InMemoryRepository } from "../app/core/fakes";
import type { OtpChallenge, Repository } from "../app/core/ports";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../app/test/malicious-inputs";
import { issueLoginCode, runDevLoginCode } from "./dev-login-code";

const NOW = new Date("2026-12-14T08:00:00.000Z");
/** 同一个测试账号的两种写法（worker-1 的虚构号码）。 */
const LOCAL_PHONE = "021 000 0002";
const E164_PHONE = "+64210000002";

/** 6 位数字码（不足 6 位左边补 0）。 */
const SIX_DIGITS = /^\d{6}$/;

/**
 * 记下每次真正写入的挑战：断言「不写任何挑战」不依赖 InMemoryRepository 的
 * 私有存储，也不靠猜恶意输入会被归一化成哪个手机号再去查。限频是原子
 * upsert，被 60 秒限频拦下的调用 saveOtpChallenge 返回 false、没有写入，不算。
 */
class RecordingRepository extends InMemoryRepository {
  readonly savedChallenges: OtpChallenge[] = [];

  override async saveOtpChallenge(
    challenge: OtpChallenge,
    minResendIntervalMs?: number,
  ): Promise<boolean> {
    const saved = await super.saveOtpChallenge(challenge, minResendIntervalMs);
    if (saved) {
      this.savedChallenges.push(challenge);
    }
    return saved;
  }
}

function setup() {
  const clock = new FakeClock(NOW);
  const repo = new RecordingRepository();
  const issue = (phone: string) => issueLoginCode(repo, phone, () => clock.now());
  return { clock, repo, issue };
}

/** 取出 Repository 里这个手机号的挑战；没有就 throws（后面还要读它的字段）。 */
async function storedChallenge(
  repo: Repository,
  phone: string,
): Promise<OtpChallenge> {
  const challenge = await repo.getOtpChallenge(phone);
  if (challenge === undefined) {
    throw new Error(`Repository 里没有 ${phone} 的挑战`);
  }
  return challenge;
}

/** 用同一个 Repository 另建一个验证码服务（短信出口换成别的替身）来验码。 */
function verifierFor(repo: Repository, clock: FakeClock) {
  return createOtpService({ repo, clock, sms: new FakeSmsSender() });
}

describe("issueLoginCode：合法号码", () => {
  it.each([
    ["本地格式 021 000 0002", LOCAL_PHONE],
    ["E.164 +64210000002", E164_PHONE],
  ])("%s：发码成功，返回 ok 和 6 位数字码，挑战写进了 Repository", async (_label, phone) => {
    const { repo, issue } = setup();

    const result = await issue(phone);

    expect(result).toEqual({ ok: true, code: expect.stringMatching(SIX_DIGITS) });
    expect(repo.savedChallenges).toHaveLength(1);
    expect(repo.savedChallenges[0].phone).toBe(E164_PHONE);
  });

  it.each([
    ["本地格式", LOCAL_PHONE],
    ["E.164", E164_PHONE],
  ])("%s 取到的 code：用同一个 Repository 的 verifyCode 能验证通过并登录", async (_label, phone) => {
    const { clock, repo, issue } = setup();
    await repo.createUser({ phone: E164_PHONE, role: "worker" });

    const issued = await issue(phone);
    if (!issued.ok) {
      throw new Error(`发码失败：${issued.reason}`);
    }

    const verified = await verifierFor(repo, clock).verifyCode(phone, issued.code);
    expect(verified).toEqual({
      ok: true,
      user: expect.objectContaining({ phone: E164_PHONE, role: "worker" }),
    });
  });

  it("挑战的有效期和发送时间按传入的 now 计算（5 分钟有效）", async () => {
    const { repo, issue } = setup();

    await issue(LOCAL_PHONE);

    const challenge = await storedChallenge(repo, E164_PHONE);
    expect(challenge.lastSentAt).toEqual(NOW);
    expect(challenge.expiresAt).toEqual(new Date(NOW.getTime() + CODE_TTL_MS));
    expect(challenge.attempts).toBe(0);
  });

  it("不传 now 时用系统时钟：挑战从当前时刻起 5 分钟有效", async () => {
    const repo = new RecordingRepository();

    const result = await issueLoginCode(repo, E164_PHONE);

    expect(result).toEqual({ ok: true, code: expect.stringMatching(SIX_DIGITS) });
    const { lastSentAt, expiresAt } = await storedChallenge(repo, E164_PHONE);
    const remainingMs = expiresAt.getTime() - Date.now();
    expect(remainingMs).toBeGreaterThan(0);
    expect(remainingMs).toBeLessThanOrEqual(CODE_TTL_MS);
    expect(expiresAt.getTime() - lastSentAt.getTime()).toBe(CODE_TTL_MS);
  });
});

describe("issueLoginCode：同一号码 60 秒内只能发一次", () => {
  it("60 秒内再发返回 too_soon，不写第二条挑战，原来发的码仍然有效", async () => {
    const { clock, repo, issue } = setup();
    await repo.createUser({ phone: E164_PHONE, role: "worker" });
    const first = await issue(LOCAL_PHONE);
    if (!first.ok) {
      throw new Error(`发码失败：${first.reason}`);
    }
    clock.advance(RESEND_INTERVAL_MS - 1);

    const second = await issue(LOCAL_PHONE);

    expect(second).toEqual({ ok: false, reason: "too_soon" });
    expect(repo.savedChallenges).toHaveLength(1);
    const verified = await verifierFor(repo, clock).verifyCode(LOCAL_PHONE, first.code);
    expect(verified).toEqual({ ok: true, user: expect.objectContaining({ phone: E164_PHONE }) });
  });

  it.each([
    [LOCAL_PHONE, E164_PHONE],
    [E164_PHONE, LOCAL_PHONE],
  ])("换一种写法也是同一号码：%s 发过后 60 秒内 %s 再发返回 too_soon", async (firstPhone, secondPhone) => {
    const { repo, issue } = setup();
    await issue(firstPhone);

    const second = await issue(secondPhone);

    expect(second).toEqual({ ok: false, reason: "too_soon" });
    expect(repo.savedChallenges).toHaveLength(1);
  });

  it("满 60 秒后可以再发，新码能验证通过", async () => {
    const { clock, repo, issue } = setup();
    await repo.createUser({ phone: E164_PHONE, role: "worker" });
    await issue(LOCAL_PHONE);
    clock.advance(RESEND_INTERVAL_MS);

    const second = await issue(LOCAL_PHONE);

    expect(second).toEqual({ ok: true, code: expect.stringMatching(SIX_DIGITS) });
    expect(repo.savedChallenges).toHaveLength(2);
    if (second.ok) {
      const verified = await verifierFor(repo, clock).verifyCode(E164_PHONE, second.code);
      expect(verified).toEqual({
        ok: true,
        user: expect.objectContaining({ phone: E164_PHONE }),
      });
    }
  });
});

describe("issueLoginCode × 恶意输入用例集", () => {
  // 每个类别一个 it.each：一律 invalid_phone，并且一次挑战都没写过。
  it.each(controlChars)("$label：返回 invalid_phone，不写任何挑战", async ({ value }) => {
    const { repo } = setup();

    const result = await issueLoginCode(repo, value);

    expect(result).toEqual({ ok: false, reason: "invalid_phone" });
    expect(repo.savedChallenges).toEqual([]);
  });

  it.each(slashBackslash)("$label：返回 invalid_phone，不写任何挑战", async ({ value }) => {
    const { repo } = setup();

    const result = await issueLoginCode(repo, value);

    expect(result).toEqual({ ok: false, reason: "invalid_phone" });
    expect(repo.savedChallenges).toEqual([]);
  });

  it.each(protocolAndAt)("$label：返回 invalid_phone，不写任何挑战", async ({ value }) => {
    const { repo } = setup();

    const result = await issueLoginCode(repo, value);

    expect(result).toEqual({ ok: false, reason: "invalid_phone" });
    expect(repo.savedChallenges).toEqual([]);
  });

  it.each(nonAsciiLookalikes)("$label：返回 invalid_phone，不写任何挑战", async ({ value }) => {
    const { repo } = setup();

    const result = await issueLoginCode(repo, value);

    expect(result).toEqual({ ok: false, reason: "invalid_phone" });
    expect(repo.savedChallenges).toEqual([]);
  });

  it.each(emptyAndLong)("$label：返回 invalid_phone，不写任何挑战", async ({ value }) => {
    const { repo } = setup();

    const result = await issueLoginCode(repo, value);

    expect(result).toEqual({ ok: false, reason: "invalid_phone" });
    expect(repo.savedChallenges).toEqual([]);
  });

  it.each(nonStrings)("$label：返回 invalid_phone，不抛错，不写任何挑战", async ({ value }) => {
    const { repo } = setup();

    const result = await issueLoginCode(repo, value);

    expect(result).toEqual({ ok: false, reason: "invalid_phone" });
    expect(repo.savedChallenges).toEqual([]);
  });
});

describe("runDevLoginCode：取码 CLI 的输出与退出码", () => {
  it("发码成功：stdout 只有 6 位验证码加换行，stderr 为空，退出码 0", async () => {
    const output = await runDevLoginCode([LOCAL_PHONE], async () => ({
      ok: true,
      code: "012345",
    }));

    expect(output).toEqual({ exitCode: 0, stdout: "012345\n", stderr: "" });
  });

  it.each([
    [
      "invalid_phone",
      "手机号不合法：只接受 0 开头的本地号码或 + 开头的 E.164 号码（带空格时要加引号）",
    ],
    [
      "too_soon",
      "发码太频繁：同一手机号 60 秒内只能发一次（在页面上点过「Send code」也算），请等 60 秒后再试",
    ],
  ] as const)("发码失败（%s）：stderr 是固定文案，stdout 为空，退出码 1", async (reason, message) => {
    const output = await runDevLoginCode(["021 000 0002"], async () => ({
      ok: false,
      reason,
    }));

    expect(output).toEqual({ exitCode: 1, stdout: "", stderr: `${message}\n` });
  });

  it.each([
    { name: "不带参数", argv: [] },
    { name: "手机号没加引号、被 shell 拆成三段", argv: ["021", "000", "0002"] },
    { name: "带多余参数", argv: [LOCAL_PHONE, "多余参数"] },
  ])("$name：只输出用法、不调用发码，退出码 1", async ({ argv }) => {
    let issueCalls = 0;

    const output = await runDevLoginCode(argv, async () => {
      issueCalls += 1;
      return { ok: true, code: "000000" };
    });

    expect(issueCalls).toBe(0);
    expect(output).toEqual({
      exitCode: 1,
      stdout: "",
      stderr:
        '用法：npx tsx scripts/dev-login-code-cli.ts "<手机号>"（只传一个参数；手机号带空格时要加引号）\n',
    });
  });

  it("发码抛错时原样抛给调用方（由 CLI 统一报「发码失败」）", async () => {
    const failure = new Error("连不上数据库");

    await expect(
      runDevLoginCode([LOCAL_PHONE], async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });
});

describe("issueLoginCode：发码成功但短信内容里取不到 6 位码", () => {
  afterEach(() => {
    vi.doUnmock("../app/auth/otp-service");
    vi.resetModules();
  });

  it("抛错，不返回缺 code 的 ok", async () => {
    // 真实的 createOtpService 发码成功时短信里一定有码，这里换成不发短信、
    // 直接报成功的替身。
    vi.resetModules();
    const requestCode = vi.fn(async () => ({ ok: true as const }));
    vi.doMock("../app/auth/otp-service", () => ({
      createOtpService: () => ({ requestCode }),
    }));
    const { issueLoginCode: freshIssueLoginCode } = await import("./dev-login-code");

    await expect(
      freshIssueLoginCode(new InMemoryRepository(), LOCAL_PHONE),
    ).rejects.toThrow("发码成功，但短信内容里找不到 6 位验证码");
    expect(requestCode).toHaveBeenCalledExactlyOnceWith(LOCAL_PHONE);
  });
});
