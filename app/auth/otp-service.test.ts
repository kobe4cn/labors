import { describe, expect, it, vi } from "vitest";

import { FakeClock, FakeSmsSender, InMemoryRepository } from "../core/fakes";
import { PhoneAlreadyRegisteredError } from "../core/ports";
import type { OtpChallenge, User } from "../core/ports";
import { CODE_TTL_MS, MAX_ATTEMPTS, RESEND_INTERVAL_MS, hashCode } from "./otp";
import { createOtpService } from "./otp-service";

const NOW = new Date("2026-12-09T08:00:00.000Z");

function setup() {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  const sms = new FakeSmsSender();
  const otp = createOtpService({ clock, repo, sms });
  return { clock, repo, sms, otp };
}

/** 从最后一条发出的短信里取出 6 位验证码明文（只有 SmsSender 能见到明文）。 */
function lastCode(sms: FakeSmsSender): string {
  const match = sms.sent.at(-1)?.message.match(/(\d{6})/);
  if (!match) {
    throw new Error("短信里找不到 6 位验证码");
  }
  return match[1];
}

/** 一个保证与真码不同的错误码（避免随机撞码让用例偶发失败）。 */
function wrongCode(sms: FakeSmsSender): string {
  return lastCode(sms) === "000000" ? "000001" : "000000";
}

/**
 * 模拟并发首次验证的窗口：本请求查手机号时还没注册；走到 createUser 时
 * 另一个请求刚好抢先注册了（winner），于是抛 createUserError。
 */
class RaceWindowRepository extends InMemoryRepository {
  winner: User | undefined;

  constructor(private readonly createUserError: () => Error) {
    super();
  }

  override async createUser(
    input: Parameters<InMemoryRepository["createUser"]>[0],
  ): Promise<User> {
    this.winner = await super.createUser({ ...input, role: "worker" });
    throw this.createUserError();
  }
}

/** 让下一次 getOtpChallenge 读完后停住，直到测试放行（模拟读后写的窗口）。 */
class PausingOtpReadRepository extends InMemoryRepository {
  private gate: Promise<void> | undefined;
  private onPaused: () => void = () => {};
  readPaused: Promise<void> = Promise.resolve();

  pauseNextRead(): () => void {
    let release: () => void = () => {};
    this.gate = new Promise((resolve) => {
      release = resolve;
    });
    this.readPaused = new Promise((resolve) => {
      this.onPaused = resolve;
    });
    return release;
  }

  override async getOtpChallenge(
    phone: string,
  ): Promise<OtpChallenge | undefined> {
    const challenge = await super.getOtpChallenge(phone);
    const gate = this.gate;
    if (gate !== undefined) {
      this.gate = undefined;
      this.onPaused();
      await gate;
    }
    return challenge;
  }
}

describe("requestCode", () => {
  it("无效手机号拒绝发码，不发短信", async () => {
    const { sms, otp } = setup();
    expect(await otp.requestCode("not-a-phone")).toEqual({
      ok: false,
      reason: "invalid_phone",
    });
    expect(sms.sent).toEqual([]);
  });

  it("恶意输入拒绝发码：invalid_phone、不发短信、不写挑战（#114）", async () => {
    const { repo, sms, otp } = setup();
    const saveOtpChallenge = vi.spyOn(repo, "saveOtpChallenge");
    const malicious: string[] = [
      "021\t0000001", // TAB
      "021\n0000001", // LF
      "021\r0000001", // CR
      "021\x0000001", // NUL
      "021\x7f0000001", // DEL
      "021\\0000001", // 反斜杠
      "//64210000001", // // 开头
      "\uff10\uff12\uff11\uff10\uff10\uff10\uff10\uff10\uff10\uff11", // 全角数字
      "\uff0b64210000001", // 全角加号
      "021\u30000000001", // 全角空格
      "", // 空串
      "1".repeat(10_000), // 超长串
    ];
    for (const raw of malicious) {
      expect(await otp.requestCode(raw)).toEqual({
        ok: false,
        reason: "invalid_phone",
      });
    }
    // 非字符串同样只得到 invalid_phone，不抛 5xx。
    expect(
      await otp.requestCode(undefined as unknown as string),
    ).toEqual({ ok: false, reason: "invalid_phone" });
    expect(sms.sent).toEqual([]);
    expect(saveOtpChallenge).not.toHaveBeenCalled();
  });

  // +640… 是本地写法的前导 0 混进国际格式（#1730）：拒绝发码，和
  // 恶意输入同一待遇——不发短信、不写挑战。
  it("+640 写法拒绝发码：invalid_phone、不发短信、不写挑战（#1730）", async () => {
    const { repo, sms, otp } = setup();
    const saveOtpChallenge = vi.spyOn(repo, "saveOtpChallenge");
    for (const raw of ["+640210000009", "+64 0210000009", "00210000009"]) {
      expect(await otp.requestCode(raw)).toEqual({
        ok: false,
        reason: "invalid_phone",
      });
    }
    expect(sms.sent).toEqual([]);
    expect(saveOtpChallenge).not.toHaveBeenCalled();
  });

  it("发码成功：短信发给归一化后的手机号，消息里有 6 位验证码", async () => {
    const { repo, sms, otp } = setup();
    expect(await otp.requestCode("021 123 4567")).toEqual({ ok: true });
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0].phone).toBe("+64211234567");
    expect(sms.sent[0].message).toMatch(/\d{6}/);
    const challenge = await repo.getOtpChallenge("+64211234567");
    expect(challenge).toBeDefined();
  });

  it("存储里只有验证码哈希：codeHash 等于 hashCode 的 HMAC，不是明文", async () => {
    const { repo, sms, otp } = setup();
    await otp.requestCode("+64211234567");
    const code = lastCode(sms);
    const challenge = await repo.getOtpChallenge("+64211234567");
    expect(challenge?.codeHash).toBe(hashCode("+64211234567", code));
    expect(challenge?.codeHash).not.toContain(code);
  });

  it("60 秒内重发被拒（too_soon），不发新短信", async () => {
    const { sms, otp } = setup();
    await otp.requestCode("+64211234567");
    expect(await otp.requestCode("+64211234567")).toEqual({
      ok: false,
      reason: "too_soon",
    });
    expect(sms.sent).toHaveLength(1);
  });

  it("并发发码绕不过 60 秒限频：同时调两次，恰好一个 ok、一个 too_soon，只发 1 条短信", async () => {
    const { sms, otp } = setup();
    const results = await Promise.all([
      otp.requestCode("+64211234567"),
      otp.requestCode("+64211234567"),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason === "too_soon")).toHaveLength(1);
    expect(sms.sent.length).toBe(1);
  });

  it("满 60 秒后可以重发，新码覆盖旧码", async () => {
    const { clock, repo, sms, otp } = setup();
    await otp.requestCode("+64211234567");
    clock.advance(RESEND_INTERVAL_MS);
    expect(await otp.requestCode("+64211234567")).toEqual({ ok: true });
    expect(sms.sent).toHaveLength(2);

    const code = lastCode(sms);
    const challenge = await repo.getOtpChallenge("+64211234567");
    expect(challenge?.codeHash).toBe(hashCode("+64211234567", code));
    expect(challenge?.attempts).toBe(0);
  });
});

describe("verifyCode 的过期与限次", () => {
  it("超过 5 分钟：正确的码也返回 expired", async () => {
    const { clock, sms, otp } = setup();
    await otp.requestCode("+64211234567");
    clock.advance(CODE_TTL_MS);
    expect(await otp.verifyCode("+64211234567", lastCode(sms))).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("差 1 秒满 5 分钟仍然有效", async () => {
    const { clock, sms, otp } = setup();
    await otp.requestCode("+64211234567");
    clock.advance(CODE_TTL_MS - 1_000);
    const result = await otp.verifyCode(
      "+64211234567",
      lastCode(sms),
      "requester",
    );
    expect(result.ok).toBe(true);
  });

  it("错误尝试计次：每次 wrong_code 后 attempts 递增", async () => {
    const { repo, sms, otp } = setup();
    await otp.requestCode("+64211234567");
    await otp.verifyCode("+64211234567", wrongCode(sms));
    expect((await repo.getOtpChallenge("+64211234567"))?.attempts).toBe(1);
    expect(await otp.verifyCode("+64211234567", wrongCode(sms))).toEqual({
      ok: false,
      reason: "wrong_code",
    });
    expect((await repo.getOtpChallenge("+64211234567"))?.attempts).toBe(2);
  });

  it("5 次错误后验证码作废：第 5 次返回 too_many_attempts 并删掉 challenge，之后正确码也是 no_challenge", async () => {
    const { repo, sms, otp } = setup();
    await otp.requestCode("+64211234567");
    const code = lastCode(sms);

    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      expect(await otp.verifyCode("+64211234567", wrongCode(sms))).toEqual({
        ok: false,
        reason: "wrong_code",
      });
    }
    // 前 4 次错误后 challenge 还在，可以带角色继续试
    expect(await repo.getOtpChallenge("+64211234567")).toBeDefined();

    expect(await otp.verifyCode("+64211234567", wrongCode(sms))).toEqual({
      ok: false,
      reason: "too_many_attempts",
    });
    expect(await repo.getOtpChallenge("+64211234567")).toBeUndefined();

    // 挑战已删：拿到真码再试也只能重新发码
    expect(await otp.verifyCode("+64211234567", code)).toEqual({
      ok: false,
      reason: "no_challenge",
    });
  });
});

describe("verifyCode 的并发", () => {
  it("并发发 10 个错码：至多 4 个 wrong_code，其余 too_many_attempts / no_challenge，之后正确码也是 no_challenge", async () => {
    const { repo, sms, otp } = setup();
    await otp.requestCode("+64211234567");
    const code = lastCode(sms);

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        otp.verifyCode("+64211234567", wrongCode(sms)),
      ),
    );
    const reasons = results.map((r) => (r.ok ? "ok" : r.reason));
    expect(
      reasons.filter((r) => r === "wrong_code").length,
    ).toBeLessThanOrEqual(MAX_ATTEMPTS - 1);
    for (const reason of reasons) {
      expect(["wrong_code", "too_many_attempts", "no_challenge"]).toContain(
        reason,
      );
    }

    expect(await repo.getOtpChallenge("+64211234567")).toBeUndefined();
    expect(await otp.verifyCode("+64211234567", code)).toEqual({
      ok: false,
      reason: "no_challenge",
    });
  });

  it("并发猜码绕不过 5 次上限：大量不同的码（正确码放最后）同时提交，没有一个成功", async () => {
    const { repo, sms, otp } = setup();
    await otp.requestCode("+64211234567");
    const code = lastCode(sms);

    const guesses = Array.from({ length: 2_000 }, (_, i) =>
      String(i).padStart(6, "0"),
    ).filter((guess) => guess !== code);
    guesses.push(code);
    const results = await Promise.all(
      guesses.map((guess) => otp.verifyCode("+64211234567", guess, "worker")),
    );

    expect(results.filter((r) => r.ok)).toEqual([]);
    expect(
      results.filter((r) => !r.ok && r.reason === "wrong_code").length,
    ).toBeLessThanOrEqual(MAX_ATTEMPTS - 1);
    expect(await repo.getUserByPhone("+64211234567")).toBeUndefined();
  });

  it("已用掉的码不会复活：错码请求读到挑战后、正确码先验证成功删掉挑战，错码计次不把挑战写回", async () => {
    const clock = new FakeClock(NOW);
    const sms = new FakeSmsSender();
    const repo = new PausingOtpReadRepository();
    const otp = createOtpService({ clock, repo, sms });
    await otp.requestCode("+64211234567");
    const code = lastCode(sms);

    // 错码请求读出挑战后停住；正确码请求趁这时验证成功、删掉挑战。
    const release = repo.pauseNextRead();
    const wrong = otp.verifyCode("+64211234567", wrongCode(sms), "worker");
    await repo.readPaused;
    const right = await otp.verifyCode("+64211234567", code, "worker");
    expect(right.ok).toBe(true);
    release();

    expect(await wrong).toEqual({ ok: false, reason: "no_challenge" });
    expect(await repo.getOtpChallenge("+64211234567")).toBeUndefined();
    expect(await otp.verifyCode("+64211234567", code)).toEqual({
      ok: false,
      reason: "no_challenge",
    });
  });

  it("并发用同一个正确码注册新用户（带角色）：恰好一次 ok、一次 no_challenge，只建一个用户（#115）", async () => {
    const { repo, sms, otp } = setup();
    await otp.requestCode("+64211234567");
    const code = lastCode(sms);

    const results = await Promise.all([
      otp.verifyCode("+64211234567", code, "worker"),
      otp.verifyCode("+64211234567", code, "worker"),
    ]);
    const okResults = results.filter((r) => r.ok);
    expect(okResults).toHaveLength(1);
    expect(
      results.filter((r) => !r.ok && r.reason === "no_challenge"),
    ).toHaveLength(1);
    if (!okResults[0]?.ok) {
      throw new Error("应当恰好有一个成功结果");
    }
    // 手机号只落一个用户，就是成功那次建的那个。
    expect(await repo.getUserByPhone("+64211234567")).toEqual(
      okResults[0].user,
    );
    expect(await repo.getOtpChallenge("+64211234567")).toBeUndefined();
  });

  it("并发用同一个正确码登录已注册用户：恰好一次 ok、一次 no_challenge（#115）", async () => {
    const { repo, sms, otp } = setup();
    const existing = await repo.createUser({
      phone: "+64211234567",
      role: "requester",
    });
    await otp.requestCode("+64211234567");
    const code = lastCode(sms);

    const results = await Promise.all([
      otp.verifyCode("+64211234567", code),
      otp.verifyCode("+64211234567", code),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(
      results.filter((r) => !r.ok && r.reason === "no_challenge"),
    ).toHaveLength(1);
    const [winner] = results.filter((r) => r.ok);
    expect(winner && winner.ok && winner.user).toEqual(existing);
  });

  it("role_required 不消费验证码：补传角色的同一个码并发提交两次，仍恰好成功一次（#115）", async () => {
    const { repo, sms, otp } = setup();
    await otp.requestCode("+64211234567");
    const code = lastCode(sms);

    expect(await otp.verifyCode("+64211234567", code)).toEqual({
      ok: false,
      reason: "role_required",
    });
    // 没传角色只是回到选角色步骤：挑战还在，码没被消费。
    expect(await repo.getOtpChallenge("+64211234567")).toBeDefined();

    const results = await Promise.all([
      otp.verifyCode("+64211234567", code, "worker"),
      otp.verifyCode("+64211234567", code, "worker"),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(
      results.filter((r) => !r.ok && r.reason === "no_challenge"),
    ).toHaveLength(1);
  });
});

describe("verifyCode 的注册与登录", () => {
  it("新手机号 + 正确码 + requester：注册新用户并返回；challenge 随即删除", async () => {
    const { repo, sms, otp } = setup();
    await otp.requestCode("0211234567");
    const result = await otp.verifyCode(
      "021 123 4567",
      lastCode(sms),
      "requester",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.user.id).toEqual(expect.any(String));
    expect(result.user.phone).toBe("+64211234567");
    expect(result.user.role).toBe("requester");
    expect(result.user.createdAt).toEqual(expect.any(Date));
    expect(await repo.getUserByPhone("+64211234567")).toEqual(result.user);
    expect(await repo.getOtpChallenge("+64211234567")).toBeUndefined();
  });

  it("新手机号 + worker 同样可以注册", async () => {
    const { sms, otp } = setup();
    await otp.requestCode("+64211234567");
    const result = await otp.verifyCode(
      "+64211234567",
      lastCode(sms),
      "worker",
    );
    expect(result.ok && result.user.role).toBe("worker");
  });

  it("新手机号不传 role 返回 role_required，challenge 保留，补传角色后同一个码验证成功", async () => {
    const { repo, sms, otp } = setup();
    await otp.requestCode("+64211234567");
    const code = lastCode(sms);

    expect(await otp.verifyCode("+64211234567", code)).toEqual({
      ok: false,
      reason: "role_required",
    });
    expect(await repo.getOtpChallenge("+64211234567")).toBeDefined();

    const result = await otp.verifyCode("+64211234567", code, "worker");
    expect(result.ok && result.user.role).toBe("worker");
  });

  it("role_required 也算一次尝试：错 4 次后拿到 role_required（第 5 次），再交错码得到 too_many_attempts", async () => {
    const { repo, sms, otp } = setup();
    await otp.requestCode("+64211234567");
    const code = lastCode(sms);

    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      await otp.verifyCode("+64211234567", wrongCode(sms));
    }
    expect(await otp.verifyCode("+64211234567", code)).toEqual({
      ok: false,
      reason: "role_required",
    });
    expect(await otp.verifyCode("+64211234567", wrongCode(sms))).toEqual({
      ok: false,
      reason: "too_many_attempts",
    });
    expect(await repo.getOtpChallenge("+64211234567")).toBeUndefined();
  });

  it("次数用满后正确码 + 角色也被拒：错 4 次、role_required 后补传角色重交同一个码得到 too_many_attempts", async () => {
    const { repo, sms, otp } = setup();
    await otp.requestCode("+64211234567");
    const code = lastCode(sms);

    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      await otp.verifyCode("+64211234567", wrongCode(sms));
    }
    await otp.verifyCode("+64211234567", code);
    expect(await otp.verifyCode("+64211234567", code, "worker")).toEqual({
      ok: false,
      reason: "too_many_attempts",
    });
    expect(await repo.getUserByPhone("+64211234567")).toBeUndefined();
  });

  it("传 operator 被拒（role_not_allowed），不建用户、challenge 保留", async () => {
    const { repo, sms, otp } = setup();
    await otp.requestCode("+64211234567");
    const code = lastCode(sms);

    expect(await otp.verifyCode("+64211234567", code, "operator")).toEqual({
      ok: false,
      reason: "role_not_allowed",
    });
    expect(await repo.getUserByPhone("+64211234567")).toBeUndefined();
    expect(await repo.getOtpChallenge("+64211234567")).toBeDefined();
  });

  it("同一号码的不同写法发码 / 验码：同一条挑战、同一个用户（#114）", async () => {
    const { repo, sms, otp } = setup();
    // 用带空格的本地写法发码：挑战落在规范化后的 +64210000001 上。
    await otp.requestCode("021 000 0001");
    expect(await repo.getOtpChallenge("+64210000001")).toBeDefined();

    // 换无空格写法注册：比对的是同一条挑战（键不同会 no_challenge）。
    const first = await otp.verifyCode("0210000001", lastCode(sms), "worker");
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    expect(first.ok && first.user.phone).toBe("+64210000001");
    expect(await repo.getOtpChallenge("+64210000001")).toBeUndefined();

    // 再换 E.164 写法发码、第三种写法验码：直接登录，还是同一个用户。
    await otp.requestCode("+64210000001");
    const second = await otp.verifyCode("021 000 0001", lastCode(sms));
    expect(second).toEqual({ ok: true, user: first.user });
  });

  it("seed 账号 requester-1 换写法登录：同一条挑战、同一个用户、角色不变（#114）", async () => {
    const { repo, sms, otp } = setup();
    // 与 app/db/seed.ts 的 requester-1 一致。
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });

    await otp.requestCode("0210000001");
    expect(await repo.getOtpChallenge("+64210000001")).toBeDefined();
    const result = await otp.verifyCode("+64 21 000 0001", lastCode(sms));
    expect(result.ok && result.user.id).toBe("requester-1");
    expect(result.ok && result.user.role).toBe("requester");

    // 是登录不是注册：users 里没有新账号，手机号没被改写。
    expect(await repo.getUserByPhone("+64210000001")).toMatchObject({
      id: "requester-1",
    });
  });

  it("已注册的手机号直接登录：返回同一个用户、角色不变，传别的角色也不改", async () => {
    const { sms, otp } = setup();
    await otp.requestCode("+64211234567");
    const first = await otp.verifyCode("+64211234567", lastCode(sms), "worker");
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }

    // 再走一次完整流程：重新拿码、不传角色，直接登录
    await otp.requestCode("+64211234567");
    const second = await otp.verifyCode("+64211234567", lastCode(sms));
    expect(second).toEqual({ ok: true, user: first.user });

    // 传 requester 也只是登录，角色仍是 worker
    await otp.requestCode("+64211234567");
    const third = await otp.verifyCode(
      "+64211234567",
      lastCode(sms),
      "requester",
    );
    expect(third.ok && third.user.role).toBe("worker");
    expect(third.ok && third.user.id).toBe(first.user.id);
  });

  it("无效手机号与从未发码的手机号分别返回 invalid_phone / no_challenge", async () => {
    const { otp } = setup();
    expect(await otp.verifyCode("abc", "123456", "requester")).toEqual({
      ok: false,
      reason: "invalid_phone",
    });
    expect(await otp.verifyCode("+64211234567", "123456", "requester")).toEqual(
      { ok: false, reason: "no_challenge" },
    );
  });

  // +640… 写法在验码时同样拒绝（#1730）：修复后存成 +640… 的号码登不进，
  // 是预期行为（生产预检 SQL 见本票 PR 说明）。
  it("+640 写法验码同样返回 invalid_phone（#1730）", async () => {
    const { otp } = setup();
    expect(
      await otp.verifyCode("+640210000009", "123456", "requester"),
    ).toEqual({ ok: false, reason: "invalid_phone" });
  });

  it("并发首验的兜底：查手机号时还没注册、createUser 撞上唯一约束时回落为登录", async () => {
    const clock = new FakeClock(NOW);
    const sms = new FakeSmsSender();
    const repo = new RaceWindowRepository(
      () => new PhoneAlreadyRegisteredError(),
    );
    const otp = createOtpService({ clock, repo, sms });
    await otp.requestCode("+64211234567");

    const result = await otp.verifyCode(
      "+64211234567",
      lastCode(sms),
      "requester",
    );
    expect(repo.winner).toBeDefined();
    expect(result).toEqual({ ok: true, user: repo.winner });
    expect(await repo.getOtpChallenge("+64211234567")).toBeUndefined();
  });

  it("createUser 抛的不是 PhoneAlreadyRegisteredError 时照常抛出（不按错误文案判断）", async () => {
    const clock = new FakeClock(NOW);
    const sms = new FakeSmsSender();
    const repo = new RaceWindowRepository(
      () => new Error("createUser: phone already registered"),
    );
    const otp = createOtpService({ clock, repo, sms });
    await otp.requestCode("+64211234567");

    await expect(
      otp.verifyCode("+64211234567", lastCode(sms), "requester"),
    ).rejects.toThrow("createUser: phone already registered");
  });
});
