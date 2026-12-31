// /login 的 action / loader 与 /logout 的 action 契约（#74）：走公开的
// 表单接口，不发真实短信、不连 PostgreSQL——otp.server 和 repository.server
// 都换成内存 fake 组装的替身（两个 mock 通过共享的 state 用同一个 Repository，
// 与生产里 getOtpService / getCurrentUser 共用 getServerRepository 一致）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Route as LoginRoute } from "./+types/login";
import type { Route as LogoutRoute } from "./+types/logout";
import { FakeClock, FakeSmsSender, InMemoryRepository } from "../core/fakes";
import type { Lang } from "../i18n";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  sms: undefined as FakeSmsSender | undefined,
  clock: undefined as FakeClock | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

vi.mock("../auth/otp.server", async () => {
  const { createOtpService } = await import("../auth/otp-service");
  const { InMemoryRepository, FakeClock, FakeSmsSender } = await import(
    "../core/fakes"
  );
  return {
    getOtpService: () =>
      createOtpService({
        repo: (state.repo ??= new InMemoryRepository()),
        clock: (state.clock ??= new FakeClock(new Date("2026-12-09T08:00:00.000Z"))),
        sms: (state.sms ??= new FakeSmsSender()),
      }),
  };
});

async function loadRoutes() {
  vi.resetModules();
  const login = await import("./login");
  const logout = await import("./logout");
  const { getCurrentUser } = await import("../auth/session.server");
  return { login, logout, getCurrentUser };
}

/** 从最后一条发出的短信里取出 6 位验证码明文（只有 SmsSender 能见到明文）。 */
function lastCode(sms: FakeSmsSender): string {
  const match = sms.sent.at(-1)?.message.match(/(\d{6})/);
  if (!match) {
    throw new Error("短信里找不到 6 位验证码");
  }
  return match[1];
}

// loadRoutes 里 vi.resetModules 会重跑模块图：SmsSendError 必须在
// resetModules 之后动态 import，和路由拿到同一个类对象，instanceof 才成立。
async function loadSmsSendError() {
  return (await import("../sms/aws-sms-sender")).SmsSendError;
}

// body 收宽到 BodyInit：除了表单，还要能发畸形请求体的原始字节（#326）。
// POST 默认带同站 Origin：#1067 起无 Origin/Referer 的 POST 会被 403，
// 正常路径的用例不该撞上它；noOrigin 供「只带外站 Referer」的用例去掉
// 它（headers 展开只能覆盖不能删除）。
function postForm<T>(
  path: string,
  body: BodyInit,
  headers: Record<string, string> = {},
  options: { noOrigin?: boolean } = {},
): T {
  const base: Record<string, string> = options.noOrigin
    ? {}
    : { Origin: "http://x" };
  return {
    request: new Request(`http://x${path}`, {
      method: "POST",
      body,
      headers: { ...base, ...headers },
    }),
    params: {},
    context: {},
  } as T;
}

const WORKER_PHONE = "021 000 0002";

// action 的返回：data() 的是 DataWithResponseInit（data + init），redirect 的是 Response。
type ActionResult = Response | { data: unknown; init: ResponseInit | null };

function dataOf(result: ActionResult): {
  data: unknown;
  init: ResponseInit | null;
} {
  if (result instanceof Response) {
    throw new Error("预期返回 data()，实际是 Response");
  }
  return result;
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
  state.sms = new FakeSmsSender();
  state.clock = new FakeClock(new Date("2026-12-09T08:00:00.000Z"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  // 还原本文件里对 console / fake 短信发送的 spy，不跨用例泄漏静默实现。
  vi.restoreAllMocks();
});

describe("/login action：老号码登录", () => {
  it("请求验证码后提交正确验证码：302 跳角色首页 /worker/jobs，写入 labors_session cookie", async () => {
    const { login, getCurrentUser } = await loadRoutes();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });

    const requested = dataOf(
      await login.action(
        postForm<LoginRoute.ActionArgs>("/login", new URLSearchParams({ intent: "request", phone: WORKER_PHONE })),
      ),
    );
    expect(requested.data).toEqual({
      step: "code",
      phone: WORKER_PHONE,
      redirectTo: "/",
    });

    const verified = (await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({
          intent: "verify",
          phone: WORKER_PHONE,
          code: lastCode(state.sms!),
        }),
      ),
    )) as Response;

    expect(verified.status).toBe(302);
    expect(verified.headers.get("Location")).toBe("/worker/jobs");
    const setCookie = verified.headers.get("Set-Cookie")!;
    expect(setCookie).toContain("labors_session=");
    // 写出的 cookie 能被 getCurrentUser 读回同一个用户。
    const request = new Request("http://x/", { headers: { Cookie: setCookie } });
    const user = await getCurrentUser(request);
    expect(user?.id).toBe("worker-1");
  });

  it("验证码错误：400，错误原样返回给页面", async () => {
    const { login } = await loadRoutes();
    await login.action(
      postForm<LoginRoute.ActionArgs>("/login", new URLSearchParams({ intent: "request", phone: WORKER_PHONE })),
    );

    const verified = dataOf(
      await login.action(
        postForm(
          "/login",
          new URLSearchParams({ intent: "verify", phone: WORKER_PHONE, code: "000000" }),
        ),
      ),
    );

    expect(verified.init!.status).toBe(400);
    expect(verified.data).toEqual({
      step: "code",
      phone: WORKER_PHONE,
      redirectTo: "/",
      error: "wrong_code",
    });
  });

  it("手机号不合法：400 invalid_phone；60 秒内重发：400 too_soon", async () => {
    const { login } = await loadRoutes();

    const invalid = dataOf(
      await login.action(
        postForm<LoginRoute.ActionArgs>("/login", new URLSearchParams({ intent: "request", phone: "123" })),
      ),
    );
    expect(invalid.init!.status).toBe(400);
    expect(invalid.data).toEqual({
      step: "phone",
      redirectTo: "/",
      error: "invalid_phone",
    });

    await login.action(
      postForm<LoginRoute.ActionArgs>("/login", new URLSearchParams({ intent: "request", phone: WORKER_PHONE })),
    );
    const resend = dataOf(
      await login.action(
        postForm<LoginRoute.ActionArgs>("/login", new URLSearchParams({ intent: "request", phone: WORKER_PHONE })),
      ),
    );
    expect(resend.init!.status).toBe(400);
    expect(resend.data).toEqual({
      step: "phone",
      redirectTo: "/",
      error: "too_soon",
    });
  });
});

describe("/login action：发码时短信发送失败，生产环境维持 503（#900、#2418）", () => {
  // FakeSmsSender 没有失败开关，用 spy 让 sendSms 拒绝；spy 的入参里有
  // E.164 号码和含验证码的短信原文，正好当日志断言的敏感数据样本。
  it("SmsSendError：503 + error: sms_failed，日志只打错误名（不含号码和验证码）", async () => {
    // #2418 起开发环境发码失败会进验证码步骤，503 只属于生产分支：
    // 用 NODE_ENV=production 锁住（isProduction() 调用时才读，stub 来得及）。
    // 生产还要求 APP_ORIGIN（同源检查用）和 SESSION_SECRET（OTP 哈希用），
    // 值对齐 postForm 的 Origin，任意非空即可。
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_ORIGIN", "http://x");
    vi.stubEnv("SESSION_SECRET", "test-secret");
    const { login } = await loadRoutes();
    const SmsSendError = await loadSmsSendError();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sendSpy = vi
      .spyOn(state.sms!, "sendSms")
      .mockRejectedValue(new SmsSendError("ThrottlingException", 429));

    const failed = dataOf(
      await login.action(
        postForm<LoginRoute.ActionArgs>(
          "/login",
          new URLSearchParams({ intent: "request", phone: WORKER_PHONE }),
        ),
      ),
    );

    expect(failed.init!.status).toBe(503);
    expect(failed.data).toEqual({
      step: "phone",
      redirectTo: "/",
      error: "sms_failed",
    });

    const [e164Phone, message] = sendSpy.mock.calls[0] as [string, string];
    const codeMatch = message.match(/(\d{6})/);
    if (!codeMatch) {
      throw new Error("短信里找不到 6 位验证码");
    }
    const logged = errorSpy.mock.calls
      .flat()
      .map((part) => (typeof part === "string" ? part : JSON.stringify(part)))
      .join("\n");
    // 只有错误名：手机号（原样 / E.164）、验证码、短信原文都不能出现。
    expect(logged).toContain("SmsSendError");
    expect(logged).not.toContain(WORKER_PHONE);
    expect(logged).not.toContain(e164Phone);
    expect(logged).not.toContain(codeMatch[1]);
    expect(logged).not.toContain(message);
    // 锁住「只打错误名」本身：Error 的 message / stack 不可枚举，上面的
    // JSON.stringify 序列化不出来，打整个 error 或拼 message 都会漏网（#1006 审查）。
    expect(errorSpy.mock.calls).toEqual([["login requestCode: SmsSendError"]]);
  });

  it("SmsSendError 带 AWS Reason：日志是 SmsSendError (REASON)，仍不含号码和验证码（#2468）", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_ORIGIN", "http://x");
    vi.stubEnv("SESSION_SECRET", "test-secret");
    const { login } = await loadRoutes();
    const SmsSendError = await loadSmsSendError();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(state.sms!, "sendSms").mockRejectedValue(
      new SmsSendError(
        "ConflictException",
        409,
        "MONTHLY_SPEND_LIMIT_REACHED_FOR_TEXT",
      ),
    );

    const failed = dataOf(
      await login.action(
        postForm<LoginRoute.ActionArgs>(
          "/login",
          new URLSearchParams({ intent: "request", phone: WORKER_PHONE }),
        ),
      ),
    );

    // 生产行为不变：仍 503 停在手机号步骤。
    expect(failed.init!.status).toBe(503);
    expect(failed.data).toEqual({
      step: "phone",
      redirectTo: "/",
      error: "sms_failed",
    });
    // 完整断言唯一一条日志：错误名后带 AWS Reason 枚举，没有别的字段。
    expect(errorSpy.mock.calls).toEqual([
      ["login requestCode: SmsSendError (MONTHLY_SPEND_LIMIT_REACHED_FOR_TEXT)"],
    ]);
    const logged = errorSpy.mock.calls.flat().join("\n");
    expect(logged).not.toContain(WORKER_PHONE);
  });

  it("失败后挑战保留：同号码 60 秒内重发得到 400 too_soon，不放宽重发限制", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_ORIGIN", "http://x");
    vi.stubEnv("SESSION_SECRET", "test-secret");
    const { login } = await loadRoutes();
    const SmsSendError = await loadSmsSendError();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(state.sms!, "sendSms").mockRejectedValue(
      new SmsSendError("InternalServerException", 500),
    );
    await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({ intent: "request", phone: WORKER_PHONE }),
      ),
    );

    const resend = dataOf(
      await login.action(
        postForm<LoginRoute.ActionArgs>(
          "/login",
          new URLSearchParams({ intent: "request", phone: WORKER_PHONE }),
        ),
      ),
    );

    expect(resend.init!.status).toBe(400);
    expect(resend.data).toEqual({
      step: "phone",
      redirectTo: "/",
      error: "too_soon",
    });
  });

  it("其他异常不转 503：照常抛出，交给 handleError 脱敏", async () => {
    const { login } = await loadRoutes();
    vi.spyOn(state.sms!, "sendSms").mockRejectedValue(new Error("db down"));

    let caught: unknown;
    try {
      await login.action(
        postForm<LoginRoute.ActionArgs>(
          "/login",
          new URLSearchParams({ intent: "request", phone: WORKER_PHONE }),
        ),
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("db down");
  });
});

// 开发环境（#2418）：占位凭据发不出短信是常态，发码失败仍进验证码步骤，
// 让人用 scripts/dev-login-code-cli.ts 取码；生产维持 503（上一个 describe）。
// vitest 默认环境不是 production，正好落在开发分支，不用 stub。
describe("/login action：开发环境发码短信失败仍进验证码步骤（#2418）", () => {
  it("SmsSendError：200 + step code + notice: sms_failed_dev，不带 error，日志仍只打错误名（不含号码和验证码）", async () => {
    const { login } = await loadRoutes();
    const SmsSendError = await loadSmsSendError();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sendSpy = vi
      .spyOn(state.sms!, "sendSms")
      .mockRejectedValue(new SmsSendError("ThrottlingException", 429));

    const failed = dataOf(
      await login.action(
        postForm<LoginRoute.ActionArgs>(
          "/login",
          new URLSearchParams({ intent: "request", phone: WORKER_PHONE }),
        ),
      ),
    );

    expect(failed.init!.status).toBe(200);
    expect(failed.data).toEqual({
      step: "code",
      phone: WORKER_PHONE,
      redirectTo: "/",
      notice: "sms_failed_dev",
    });

    // 日志脱敏对开发分支同样生效（AC：日志仍只打错误名）：spy 入参里有
    // E.164 号码和含验证码的短信原文，都不能出现在日志里。
    const [e164Phone, message] = sendSpy.mock.calls[0] as [string, string];
    const codeMatch = message.match(/(\d{6})/);
    if (!codeMatch) {
      throw new Error("短信里找不到 6 位验证码");
    }
    expect(errorSpy.mock.calls).toEqual([["login requestCode: SmsSendError"]]);
    const logged = errorSpy.mock.calls
      .flat()
      .map((part) => (typeof part === "string" ? part : JSON.stringify(part)))
      .join("\n");
    expect(logged).not.toContain(WORKER_PHONE);
    expect(logged).not.toContain(e164Phone);
    expect(logged).not.toContain(codeMatch[1]);
    expect(logged).not.toContain(message);
  });

  it("SmsNotAllowlistedError（#2471）：名单外号码请求验证码按「未发送」走同一开发分支——200 + step code + notice sms_failed_dev，不带 error，日志只打错误名", async () => {
    const { login } = await loadRoutes();
    // SmsNotAllowlistedError 继承 SmsSendError（#2470），要和路由拿到同
    // 一个类对象 instanceof 才成立：同样在 resetModules 之后动态 import。
    const { SmsNotAllowlistedError } = await import("../sms/sms-allowlist");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sendSpy = vi
      .spyOn(state.sms!, "sendSms")
      .mockRejectedValue(new SmsNotAllowlistedError());

    const failed = dataOf(
      await login.action(
        postForm<LoginRoute.ActionArgs>(
          "/login",
          new URLSearchParams({ intent: "request", phone: WORKER_PHONE }),
        ),
      ),
    );

    // 名单外是「未发送」不是错误：进入填码步骤、带开发提示，挑战照常
    // 落库（60 秒重发限制不变），不用 503 也不报 500。
    expect(failed.init!.status).toBe(200);
    expect(failed.data).toEqual({
      step: "code",
      phone: WORKER_PHONE,
      redirectTo: "/",
      notice: "sms_failed_dev",
    });

    // 日志只打错误名（smsFailureLabel 对子类返回 name）：比对完整文案与
    // 调用次数，号码和验证码不进日志。
    const [e164Phone, message] = sendSpy.mock.calls[0] as [string, string];
    const codeMatch = message.match(/(\d{6})/);
    if (!codeMatch) {
      throw new Error("短信里找不到 6 位验证码");
    }
    expect(errorSpy.mock.calls).toEqual([
      ["login requestCode: SmsNotAllowlistedError"],
    ]);
    const logged = errorSpy.mock.calls
      .flat()
      .map((part) => (typeof part === "string" ? part : JSON.stringify(part)))
      .join("\n");
    expect(logged).not.toContain(WORKER_PHONE);
    expect(logged).not.toContain(e164Phone);
    expect(logged).not.toContain(codeMatch[1]);
    expect(logged).not.toContain(message);
  });

  it("短信失败后挑战已落库：推过 60 秒重发限制再发码（脚本的做法），取得的码能验过并登录", async () => {
    const { login } = await loadRoutes();
    const SmsSendError = await loadSmsSendError();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const sendSpy = vi
      .spyOn(state.sms!, "sendSms")
      .mockRejectedValue(new SmsSendError("InternalServerException", 500));
    await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({ intent: "request", phone: WORKER_PHONE }),
      ),
    );

    // 模拟 dev-login-code-cli 的 issueLoginCode：同一条 Repository 上重新
    // requestCode（短信出口恢复成能交出明文码的 FakeSmsSender），时钟推过
    // 60 秒重发限制，新挑战覆盖发码失败的那条。
    state.clock!.set(new Date("2026-12-09T08:01:01.000Z"));
    sendSpy.mockRestore();
    const reissued = dataOf(
      await login.action(
        postForm<LoginRoute.ActionArgs>(
          "/login",
          new URLSearchParams({ intent: "request", phone: WORKER_PHONE }),
        ),
      ),
    );
    expect(reissued.data).toEqual({
      step: "code",
      phone: WORKER_PHONE,
      redirectTo: "/",
    });

    const verified = (await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({
          intent: "verify",
          phone: WORKER_PHONE,
          code: lastCode(state.sms!),
        }),
      ),
    )) as Response;

    expect(verified.status).toBe(302);
    expect(verified.headers.get("Location")).toBe("/worker/jobs");
  });
});

describe("/login action：新号码注册", () => {
  it("不传 role 先得 400 role_required，选角色后拿同一个码登录成功", async () => {
    const { login, getCurrentUser } = await loadRoutes();
    const phone = "021 000 0099";
    await login.action(
      postForm<LoginRoute.ActionArgs>("/login", new URLSearchParams({ intent: "request", phone })),
    );
    const code = lastCode(state.sms!);

    const noRole = dataOf(
      await login.action(
        postForm<LoginRoute.ActionArgs>("/login", new URLSearchParams({ intent: "verify", phone, code })),
      ),
    );
    expect(noRole.init!.status).toBe(400);
    expect(noRole.data).toEqual({ step: "role", phone, code, redirectTo: "/" });

    const withRole = (await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({ intent: "verify", phone, code, role: "requester" }),
      ),
    )) as Response;
    expect(withRole.status).toBe(302);
    const request = new Request("http://x/", {
      headers: { Cookie: withRole.headers.get("Set-Cookie")! },
    });
    const user = await getCurrentUser(request);
    expect(user?.role).toBe("requester");
    expect(user?.phone).toBe("+64210000099");
  });
});

describe("/login action：登录后回原页面（redirectTo）", () => {
  it("验证码通过后 302 到表单携带的 redirectTo，并写会话 cookie", async () => {
    const { login, getCurrentUser } = await loadRoutes();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login?redirectTo=%2Fdev%2Fui",
        new URLSearchParams({
          intent: "request",
          phone: WORKER_PHONE,
          redirectTo: "/dev/ui",
        }),
      ),
    );

    const verified = (await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login?redirectTo=%2Fdev%2Fui",
        new URLSearchParams({
          intent: "verify",
          phone: WORKER_PHONE,
          code: lastCode(state.sms!),
          redirectTo: "/dev/ui",
        }),
      ),
    )) as Response;

    expect(verified.status).toBe(302);
    expect(verified.headers.get("Location")).toBe("/dev/ui");
    const setCookie = verified.headers.get("Set-Cookie")!;
    expect(setCookie).toContain("labors_session=");
    const user = await getCurrentUser(
      new Request("http://x/", { headers: { Cookie: setCookie } }),
    );
    expect(user?.id).toBe("worker-1");
  });

  it("redirectTo 是外站 URL 时 302 落在角色首页 /worker/jobs（不跳外站）", async () => {
    const { login } = await loadRoutes();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({
          intent: "request",
          phone: WORKER_PHONE,
          redirectTo: "https://example.com",
        }),
      ),
    );

    const verified = (await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({
          intent: "verify",
          phone: WORKER_PHONE,
          code: lastCode(state.sms!),
          redirectTo: "https://example.com",
        }),
      ),
    )) as Response;

    expect(verified.status).toBe(302);
    expect(verified.headers.get("Location")).toBe("/worker/jobs");
  });

  it("redirectTo 斜杠间夹 TAB 时 302 落在角色首页 /worker/jobs（不跳外站），会话 cookie 照常写入", async () => {
    const { login, getCurrentUser } = await loadRoutes();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    // URL 解析剥掉 TAB 后 "/\t/evil.com" 等于 "//evil.com"（外站）。
    const redirectTo = "/\t/evil.com";
    await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({ intent: "request", phone: WORKER_PHONE, redirectTo }),
      ),
    );

    const verified = (await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({
          intent: "verify",
          phone: WORKER_PHONE,
          code: lastCode(state.sms!),
          redirectTo,
        }),
      ),
    )) as Response;

    expect(verified.status).toBe(302);
    expect(verified.headers.get("Location")).toBe("/worker/jobs");
    const setCookie = verified.headers.get("Set-Cookie")!;
    expect(setCookie).toContain("labors_session=");
    const user = await getCurrentUser(
      new Request("http://x/", { headers: { Cookie: setCookie } }),
    );
    expect(user?.id).toBe("worker-1");
  });
});

describe("/login loader", () => {
  it("已登录访问 /login（不带 redirectTo）302 到角色首页 /worker/jobs", async () => {
    const { login } = await loadRoutes();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const setCookie = await (
      await import("../auth/session.server")
    ).commitLogin(new Request("http://x/login"), saved.id);

    let caught: unknown;
    try {
      await login.loader({
        request: new Request("http://x/login", { headers: { Cookie: setCookie } }),
        params: {},
        context: {},
      } as LoginRoute.LoaderArgs);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/worker/jobs");
  });

  it("已登录访问 /login?redirectTo= 跳回站内目标页", async () => {
    const { login } = await loadRoutes();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const { commitLogin } = await import("../auth/session.server");
    const setCookie = await commitLogin(new Request("http://x/login"), saved.id);

    let caught: unknown;
    try {
      await login.loader({
        request: new Request("http://x/login?redirectTo=%2Fdev%2Fui", {
          headers: { Cookie: setCookie },
        }),
        params: {},
        context: {},
      } as LoginRoute.LoaderArgs);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/dev/ui");
  });

  it("已登录访问 /login?redirectTo=<外站> 回落到角色首页 /worker/jobs", async () => {
    const { login } = await loadRoutes();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const { commitLogin } = await import("../auth/session.server");
    const setCookie = await commitLogin(new Request("http://x/login"), saved.id);

    let caught: unknown;
    try {
      await login.loader({
        request: new Request(
          "http://x/login?redirectTo=" + encodeURIComponent("https://example.com"),
          { headers: { Cookie: setCookie } },
        ),
        params: {},
        context: {},
      } as LoginRoute.LoaderArgs);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).headers.get("Location")).toBe("/worker/jobs");
  });

  it("已登录访问 /login?redirectTo=<斜杠间夹 TAB> 302 落在角色首页 /worker/jobs，不是 500", async () => {
    const { login } = await loadRoutes();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const { commitLogin } = await import("../auth/session.server");
    const setCookie = await commitLogin(new Request("http://x/login"), saved.id);

    let caught: unknown;
    try {
      await login.loader({
        // %2F%09%2F 解码是 "/\t/evil.com"：URL 解析剥掉 TAB 后是外站。
        request: new Request("http://x/login?redirectTo=%2F%09%2Fevil.com", {
          headers: { Cookie: setCookie },
        }),
        params: {},
        context: {},
      } as LoginRoute.LoaderArgs);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/worker/jobs");
  });

  it("已登录访问 /login?redirectTo=<点段规范化后成 //host> 302 落在角色首页 /worker/jobs", async () => {
    const { login } = await loadRoutes();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const { commitLogin } = await import("../auth/session.server");
    const setCookie = await commitLogin(new Request("http://x/login"), saved.id);

    let caught: unknown;
    try {
      await login.loader({
        // 解码是 "/..//evil.com"：URL 解析规范化点段后是 "//evil.com"（外站）。
        request: new Request("http://x/login?redirectTo=%2F..%2F%2Fevil.com", {
          headers: { Cookie: setCookie },
        }),
        params: {},
        context: {},
      } as LoginRoute.LoaderArgs);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/worker/jobs");
  });

  it("未登录访问返回 200，redirectTo 缺省回落 /", async () => {
    const { login } = await loadRoutes();

    const data = await login.loader({
      request: new Request("http://x/login"),
      params: {},
      context: {},
    } as LoginRoute.LoaderArgs);

    expect(data).toEqual({ lang: "en", redirectTo: "/", invalidRole: false });
  });

  it("未登录带着 lang cookie（旧值 zh-TW）：loader 按 zh-CN 返回（#505、#584 存量兼容）", async () => {
    const { login } = await loadRoutes();
    const { serializeLangCookie } = await import("../i18n/lang.server");

    const data = await login.loader({
      request: new Request("http://x/login", {
        headers: {
          Cookie: await serializeLangCookie("zh-TW" as unknown as Lang),
        },
      }),
      params: {},
      context: {},
    } as LoginRoute.LoaderArgs);

    expect(data).toEqual({ lang: "zh-CN", redirectTo: "/", invalidRole: false });
  });

  it("未登录访问 /login?redirectTo= 时返回值带上站内目标", async () => {
    const { login } = await loadRoutes();

    const data = await login.loader({
      request: new Request("http://x/login?redirectTo=%2Fdev%2Fui"),
      params: {},
      context: {},
    } as LoginRoute.LoaderArgs);

    expect(data).toEqual({ lang: "en", redirectTo: "/dev/ui", invalidRole: false });
  });
});

describe("/login：登录后落角色首页（#1524）", () => {
  const ROLE_ACCOUNTS = [
    { role: "requester", phone: "+64210000001", home: "/requester/jobs" },
    { role: "worker", phone: "+64210000002", home: "/worker/jobs" },
    { role: "operator", phone: "+64210000004", home: "/operator/jobs" },
  ] as const;

  // 建账号 → 发码 → 提交验证码，两步表单都带上 form（redirectTo 写不写由
  // 调用方决定），返回 verify 那一步 action 的响应。
  async function submitCode(
    account: (typeof ROLE_ACCOUNTS)[number],
    form: Record<string, string>,
  ): Promise<Response> {
    const { login } = await loadRoutes();
    await state.repo!.createUser({
      id: `user-${account.role}`,
      phone: account.phone,
      role: account.role,
    });
    await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({
          intent: "request",
          phone: account.phone,
          ...form,
        }),
      ),
    );
    return (await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({
          intent: "verify",
          phone: account.phone,
          code: lastCode(state.sms!),
          ...form,
        }),
      ),
    )) as Response;
  }

  // 已登录（commitLogin 签发 cookie）访问 path，接住 loader 抛出的重定向。
  async function loadWhileLoggedIn(
    account: (typeof ROLE_ACCOUNTS)[number],
    path: string,
  ): Promise<Response> {
    const { login } = await loadRoutes();
    const saved = await state.repo!.createUser({
      id: `user-${account.role}`,
      phone: account.phone,
      role: account.role,
    });
    const { commitLogin } = await import("../auth/session.server");
    const setCookie = await commitLogin(new Request("http://x/login"), saved.id);
    try {
      await login.loader({
        request: new Request(`http://x${path}`, { headers: { Cookie: setCookie } }),
        params: {},
        context: {},
      } as LoginRoute.LoaderArgs);
    } catch (error) {
      return error as Response;
    }
    throw new Error("预期 loader 抛出重定向，实际正常返回");
  }

  it.each(ROLE_ACCOUNTS)(
    "$role 登录、不带 redirectTo：302 到 $home，写入会话 cookie",
    async (account) => {
      const { getCurrentUser } = await loadRoutes();

      const verified = await submitCode(account, {});

      expect(verified.status).toBe(302);
      expect(verified.headers.get("Location")).toBe(account.home);
      const setCookie = verified.headers.get("Set-Cookie")!;
      expect(setCookie).toContain("labors_session=");
      const user = await getCurrentUser(
        new Request("http://x/", { headers: { Cookie: setCookie } }),
      );
      expect(user?.id).toBe(`user-${account.role}`);
    },
  );

  it.each(ROLE_ACCOUNTS)(
    "$role 登录、redirectTo 显式写 /：和没带一样，302 到 $home",
    async (account) => {
      const verified = await submitCode(account, { redirectTo: "/" });

      expect(verified.status).toBe(302);
      expect(verified.headers.get("Location")).toBe(account.home);
    },
  );

  it.each(ROLE_ACCOUNTS)(
    "$role 登录、带站内 redirectTo：仍去 redirectTo，不被角色首页顶掉",
    async (account) => {
      const verified = await submitCode(account, { redirectTo: "/dev/ui?x=1" });

      expect(verified.status).toBe(302);
      expect(verified.headers.get("Location")).toBe("/dev/ui?x=1");
    },
  );

  it.each(ROLE_ACCOUNTS)(
    "已登录的 $role 打开 /login（不带 redirectTo）：302 到 $home，不再显示登录页",
    async (account) => {
      const response = await loadWhileLoggedIn(account, "/login");

      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe(account.home);
    },
  );

  it.each(ROLE_ACCOUNTS)(
    "已登录的 $role 打开 /login?redirectTo=/：302 到 $home",
    async (account) => {
      const response = await loadWhileLoggedIn(account, "/login?redirectTo=%2F");

      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe(account.home);
    },
  );

  it.each(ROLE_ACCOUNTS)(
    "已登录的 $role 打开 /login?redirectTo=<站内页面>：302 到该页面，不被角色首页顶掉",
    async (account) => {
      const response = await loadWhileLoggedIn(
        account,
        "/login?redirectTo=%2Fdev%2Fui%3Fx%3D1",
      );

      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe("/dev/ui?x=1");
    },
  );
});

describe("跨站防护（Origin / Referer 校验）", () => {
  it("跨站 Origin 的 request：403，没有 Set-Cookie，也没有发出短信", async () => {
    const { login } = await loadRoutes();

    const result = (await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({ intent: "request", phone: WORKER_PHONE }),
        { Origin: "https://evil.example" },
      ),
    )) as Response;

    expect(result.status).toBe(403);
    expect(result.headers.get("Set-Cookie")).toBeNull();
    expect(state.sms!.sent).toEqual([]);
  });

  it("跨站 Origin 的 verify：403，不建立会话", async () => {
    const { login } = await loadRoutes();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await login.action(
      postForm<LoginRoute.ActionArgs>("/login", new URLSearchParams({ intent: "request", phone: WORKER_PHONE })),
    );

    const result = (await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({
          intent: "verify",
          phone: WORKER_PHONE,
          code: lastCode(state.sms!),
        }),
        { Origin: "https://evil.example" },
      ),
    )) as Response;

    expect(result.status).toBe(403);
    expect(result.headers.get("Set-Cookie")).toBeNull();
  });

  it("同站 Origin 照常：request 发短信、verify 302 写入会话", async () => {
    const { login } = await loadRoutes();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });

    const requested = dataOf(
      await login.action(
        postForm<LoginRoute.ActionArgs>("/login", new URLSearchParams({ intent: "request", phone: WORKER_PHONE }), {
          Origin: "http://x",
        }),
      ),
    );
    expect(requested.data).toEqual({
      step: "code",
      phone: WORKER_PHONE,
      redirectTo: "/",
    });
    expect(state.sms!.sent).toHaveLength(1);

    const verified = (await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({
          intent: "verify",
          phone: WORKER_PHONE,
          code: lastCode(state.sms!),
        }),
        { Origin: "http://x" },
      ),
    )) as Response;
    expect(verified.status).toBe(302);
    expect(verified.headers.get("Set-Cookie")).toContain("labors_session=");
  });

  it("没有 Origin 时用 Referer 判断：跨站 Referer 的 request 403 且不发短信", async () => {
    const { login } = await loadRoutes();

    const result = (await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({ intent: "request", phone: WORKER_PHONE }),
        { Referer: "https://evil.example/page" },
        { noOrigin: true },
      ),
    )) as Response;

    expect(result.status).toBe(403);
    expect(state.sms!.sent).toEqual([]);
  });

  it("两个来源头都没有、也没有 Sec-Fetch-Site: same-origin：request 403 且不发短信（#1067）", async () => {
    const { login } = await loadRoutes();

    const result = (await login.action(
      postForm<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({ intent: "request", phone: WORKER_PHONE }),
        {},
        { noOrigin: true },
      ),
    )) as Response;

    expect(result.status).toBe(403);
    expect(state.sms!.sent).toEqual([]);
  });

  it("logout：跨站 Origin 400 且不清 cookie 也不作废会话；同站 Origin 照常 302 清掉并作废", async () => {
    const { logout, getCurrentUser } = await loadRoutes();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const { commitLogin } = await import("../auth/session.server");
    const setCookie = await commitLogin(new Request("http://x/login"), saved.id);

    const rejected = (await logout.action(
      postForm<LogoutRoute.ActionArgs>("/logout", new URLSearchParams(), {
        Cookie: setCookie,
        Origin: "https://evil.example",
      }),
    )) as Response;
    // /logout 是资源路由：跨站 Origin 回 400（app/http.server、#3632）。
    expect(rejected.status).toBe(400);
    expect(rejected.headers.get("Set-Cookie")).toBeNull();
    // 跨站被拒时版本号不能加：退出前的 cookie 仍然有效。
    await expect(
      getCurrentUser(new Request("http://x/", { headers: { Cookie: setCookie } })),
    ).resolves.toEqual(saved);

    const allowed = (await logout.action(
      postForm<LogoutRoute.ActionArgs>("/logout", new URLSearchParams(), {
        Cookie: setCookie,
        Origin: "http://x",
      }),
    )) as Response;
    expect(allowed.status).toBe(302);
    expect(allowed.headers.get("Set-Cookie")).toContain("labors_session=");
    // 同站退出作废会话：旧 cookie（未到期）解析为未登录。
    await expect(
      getCurrentUser(new Request("http://x/", { headers: { Cookie: setCookie } })),
    ).resolves.toBeUndefined();
  });
});

describe("/login action：畸形请求体（#326）", () => {
  /** action 抛出的 400 捕下来，返回抛出的值。 */
  async function catchThrown(fn: () => Promise<unknown>): Promise<unknown> {
    let caught: unknown;
    try {
      await fn();
    } catch (error) {
      caught = error;
    }
    return caught;
  }

  it("Content-Type: application/json：400，不消耗 OTP 也不发短信", async () => {
    const { login } = await loadRoutes();

    const caught = await catchThrown(() =>
      login.action(
        postForm<LoginRoute.ActionArgs>("/login", '{"intent":"request"}', {
          "Content-Type": "application/json",
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
    expect(state.sms!.sent).toEqual([]);
  });
});

describe("反向代理后的 HTTPS 来源（APP_ORIGIN）", () => {
  // 生产用 react-router-serve 只监听 HTTP，request.url 是 http://<Host>，
  // 浏览器发来的 Origin 却是 https://<Host>；站点来源以 APP_ORIGIN 为准。
  function postHttp<T>(path: string, body: URLSearchParams, headers: Record<string, string>): T {
    return {
      request: new Request(`http://app.example.com${path}`, { method: "POST", body, headers }),
      params: {},
      context: {},
    } as T;
  }

  it("Origin 与 APP_ORIGIN 一致：login 照常发短信、verify 写 cookie，logout 清 cookie", async () => {
    vi.stubEnv("APP_ORIGIN", "https://app.example.com");
    const { login, logout } = await loadRoutes();
    await state.repo!.createUser({ id: "worker-1", phone: "+64210000002", role: "worker" });
    const origin = { Origin: "https://app.example.com" };

    const requested = dataOf(
      await login.action(
        postHttp<LoginRoute.ActionArgs>("/login", new URLSearchParams({ intent: "request", phone: WORKER_PHONE }), origin),
      ),
    );
    expect(requested.data).toEqual({
      step: "code",
      phone: WORKER_PHONE,
      redirectTo: "/",
    });
    expect(state.sms!.sent).toHaveLength(1);

    const verified = (await login.action(
      postHttp<LoginRoute.ActionArgs>(
        "/login",
        new URLSearchParams({ intent: "verify", phone: WORKER_PHONE, code: lastCode(state.sms!) }),
        origin,
      ),
    )) as Response;
    expect(verified.status).toBe(302);
    const setCookie = verified.headers.get("Set-Cookie")!;
    expect(setCookie).toContain("labors_session=");

    const loggedOut = (await logout.action(
      postHttp<LogoutRoute.ActionArgs>("/logout", new URLSearchParams(), { ...origin, Cookie: setCookie }),
    )) as Response;
    expect(loggedOut.status).toBe(302);
    expect(loggedOut.headers.get("Set-Cookie")).toContain("labors_session=;");
  });

  it("同样设置下跨站 Origin：/login 仍 403、/logout 回 400（资源路由）：不发短信、没有 Set-Cookie", async () => {
    vi.stubEnv("APP_ORIGIN", "https://app.example.com");
    const { login, logout } = await loadRoutes();
    const evil = { Origin: "https://evil.example" };

    const result = (await login.action(
      postHttp<LoginRoute.ActionArgs>("/login", new URLSearchParams({ intent: "request", phone: WORKER_PHONE }), evil),
    )) as Response;
    expect(result.status).toBe(403);
    expect(result.headers.get("Set-Cookie")).toBeNull();
    expect(state.sms!.sent).toEqual([]);

    const rejected = (await logout.action(
      postHttp<LogoutRoute.ActionArgs>("/logout", new URLSearchParams(), evil),
    )) as Response;
    // /logout 是资源路由：跨站 Origin 回 400（app/http.server、#3632）。
    expect(rejected.status).toBe(400);
    expect(rejected.headers.get("Set-Cookie")).toBeNull();
  });
});

describe("/logout action", () => {
  it("清掉会话并 302 跳首页 /", async () => {
    const { login, logout, getCurrentUser } = await loadRoutes();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const { commitLogin } = await import("../auth/session.server");
    const setCookie = await commitLogin(new Request("http://x/login"), saved.id);
    const cookie = (await getCurrentUser(
      new Request("http://x/", { headers: { Cookie: setCookie } }),
    ))?.id;
    expect(cookie).toBe("worker-1");

    const response = (await logout.action(
      postForm<LogoutRoute.ActionArgs>("/logout", new URLSearchParams(), {
        Cookie: setCookie,
      }),
    )) as Response;

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/");
    const cleared = response.headers.get("Set-Cookie")!;
    expect(cleared).toContain("labors_session=");
    await expect(
      getCurrentUser(new Request("http://x/", { headers: { Cookie: cleared } })),
    ).resolves.toBeUndefined();
  });
});

describe("/logout loader", () => {
  it("GET 不登出，302 重定向到首页", async () => {
    const { logout } = await loadRoutes();

    const thrown = await logout
      .loader({
        request: new Request("http://x/logout"),
        params: {},
        context: {},
      } as LogoutRoute.LoaderArgs)
      .catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(Response);

    const response = thrown as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/");
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });
});
