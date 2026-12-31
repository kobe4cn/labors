// /requester/notifications 的 loader / action 契约（#654，站内通知 4b）：
// loader 未登录 302 到 /login、Worker / Operator 403（页面与 .data 请求
// 都测）；列表只按登录用户的 id 查（别人的通知不出现），未读数只算
// 本人的；文案在服务端按用户语言算好（en / zh-CN 共用模块直
// 测），带 jobId 的事件插 Job 标题（#1052：取不到回落编号），
// chatMessage 自 #1809 起也带 jobId、查到标题插 Job 标题（#1785），旧行
// 与取不到标题时回落插 Assignment 编号。action：跨站 POST 403 且不动数据；
// 别人的通知 / 不存在的 id / 恶意 id（allMaliciousStrings + 同名 id 重复
// + File）一律 404 且不改任何数据（对方的未读数不变）；自己的通知标记
// 已读并按跳转表 redirect（jobGrabbed / evidenceSubmitted → Job 详情，
// chatMessage → 直达聊天页 /assignments/:id/chat、不查库（#1530），
// #1778 的六类新事件按票面跳转表，「—」格与 newJobAvailable → 回本页）。#655（通知页翻页）：满 20 条且还有更早的
// 时给 olderHref（?before=<第 20 条 id>）；非法游标一律回落第一页。
// #994：翻页中点没有目标页的通知，302 回本页且保留 before；恶意 /
// 重复 before 回落不带参数的通知页。mock 夹具复用 app/test/worker-routes.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentType } from "react";

import type { FakeNotifier } from "../core/fakes";
import type { NotificationEvent, User } from "../core/ports";
import type { Route } from "./+types/requester.notifications";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  notificationTexts,
  renderNotificationsPage as sharedRenderNotificationsPage,
} from "../test/notifications-render";
import {
  catchThrown,
  resetWorkerRouteState,
  seedOpenJob,
  seedWorkerRouteUsers,
  snapshotOfPreset,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
  workerRouteTranslationModule,
} from "../test/worker-routes";
import { RecordingTranslator } from "../core/fakes/translation";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());
vi.mock("../translate/translator.server", () => workerRouteTranslationModule());

beforeEach(() => {
  resetWorkerRouteState();
});

async function loadNotifications() {
  vi.resetModules();
  const route = await import("./requester.notifications");
  const { commitLogin } = await import("../auth/session.server");
  const { getServerNotifier } = await import("../core/marketplace.server");
  return {
    loader: route.loader,
    action: route.action,
    Page: route.default,
    commitLogin,
    notifier: getServerNotifier() as FakeNotifier,
  };
}

function loaderArgs(
  headers: Record<string, string> = {},
  url: string = "http://x/requester/notifications",
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** action 的 args：POST 到本页，Origin 默认同站（跨站用例另传外站 Origin）。 */
function actionArgs(
  fd: FormData,
  headers: Record<string, string> = {},
): Route.ActionArgs {
  return {
    request: new Request("http://x/requester/notifications", {
      method: "post",
      headers: { Origin: "http://x", ...headers },
      body: fd,
    }),
    params: {},
    context: {},
  } as Route.ActionArgs;
}

/** 给 userId publish 一条事件，返回新通知的 id（FakeNotifier 的自增 id）。 */
async function publish(
  notifier: FakeNotifier,
  userId: string,
  event: NotificationEvent,
): Promise<string> {
  await notifier.publish(userId, event);
  return notifier.items[notifier.items.length - 1].id;
}

/** 只带 id 的表单（页面里每条通知的 Form）。 */
function idForm(id: unknown): FormData {
  const fd = new FormData();
  fd.set("id", id as string);
  return fd;
}

/** 翻页中的表单：id 之外再带一个 before（#994 的 hidden 字段）。 */
function idBeforeForm(id: unknown, before: string): FormData {
  const fd = idForm(id);
  fd.set("before", before);
  return fd;
}

describe("/requester/notifications loader：角色门禁", () => {
  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    const { loader } = await loadNotifications();

    const caught = await catchThrown(() => loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/requester/notifications"),
    );
  });

  it("Worker 登录：403", async () => {
    const { loader, commitLogin } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() => loader(loaderArgs({ Cookie: cookie })));

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // #3536：Requester 通知页没有理由可翻，连批量翻译器都不该走到——
  // 一页的通知照常下发，Translator 与译文缓存一次都不调。
  it("通知页不调用翻译（Translator 0 次、缓存 getMany 0 次）", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await publish(notifier, "requester-1", {
      kind: "jobGrabbed",
      jobId: "job-a",
    });
    await publish(notifier, "requester-1", {
      kind: "evidenceSubmitted",
      jobId: "job-b",
      assignmentId: "asg-b",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: unknown[];
    };
    expect(data.rows).toHaveLength(2);
    expect(translator.calls).toHaveLength(0);
    expect(workerRouteState.translation.cache!.getManyCalls).toBe(0);
  });

  it("Operator 登录：同样 403", async () => {
    const { loader, commitLogin } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const caught = await catchThrown(() => loader(loaderArgs({ Cookie: cookie })));

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Worker / Operator 用 .data 请求：同样 403", async () => {
    const { loader, commitLogin } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);

    for (const userId of ["worker-1", "operator-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const args = {
        request: new Request("http://x/requester/notifications.data", {
          headers: { Cookie: cookie },
        }),
        params: {},
        context: {},
      } as Route.LoaderArgs;

      const caught = await catchThrown(() => loader(args));

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

describe("/requester/notifications loader：只看到自己的通知", () => {
  it("两个用户各几条：只返回本人的条目和未读数，已读的 read=true", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "jobGrabbed",
      jobId: "job-a",
    });
    await publish(notifier, "requester-1", {
      kind: "evidenceSubmitted",
      jobId: "job-b",
      assignmentId: "asg-b",
    });
    await publish(notifier, "worker-1", {
      kind: "chatMessage",
      assignmentId: "asg-w",
    });
    // 自己的第一条标成已读：行里 read=true，未读数只剩 1。
    expect(await notifier.markRead("requester-1", mine)).toBe(true);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ id: string; text: string; read: boolean }>;
      unread: number;
    };

    expect(data.rows.map((row) => row.id)).toEqual(["2", "1"]);
    expect(data.unread).toBe(1);
    expect(data.rows[1].read).toBe(true);
    expect(data.rows[0].read).toBe(false);
    // 别人的通知（正文、编号）不出现。
    expect(JSON.stringify(data)).not.toContain("asg-w");
  });

  it("超过第一页条数（20）时只取最新 20 条，新的在前", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    for (let i = 1; i <= 22; i += 1) {
      await publish(notifier, "requester-1", {
        kind: "jobGrabbed",
        jobId: `job-${i}`,
      });
    }
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ id: string; text: string }>;
    };

    expect(data.rows).toHaveLength(20);
    expect(data.rows[0].id).toBe("22");
    expect(data.rows[19].id).toBe("3");
  });

  it("没有通知：空列表、未读数 0", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await publish(notifier, "worker-1", {
      kind: "chatMessage",
      assignmentId: "asg-w",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: unknown[];
      unread: number;
    };

    expect(data.rows).toEqual([]);
    expect(data.unread).toBe(0);
  });

  it("文案按用户语言渲染（users.lang=zh-CN 的 Requester 看到中文）", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "requester-zh",
      phone: "+64219900001",
      role: "requester",
      lang: "zh-CN",
    });
    await publish(notifier, "requester-zh", {
      kind: "jobGrabbed",
      jobId: "job-a",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-zh");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ text: string }>;
    };

    expect(data.rows[0].text).toBe("你的工单「job-a」已被抢单。");
  });
});

describe("/requester/notifications loader：翻页（before 游标，#655）", () => {
  /** 给 requester-1 造 count 条通知，返回按发布顺序的 id 数组。 */
  async function seedNotifications(notifier: FakeNotifier, count: number) {
    const ids: string[] = [];
    for (let i = 1; i <= count; i += 1) {
      ids.push(
        await publish(notifier, "requester-1", {
          kind: "jobGrabbed",
          jobId: `job-${i}`,
        }),
      );
    }
    return ids;
  }

  it("25 条：第一页显示最新 20 条，olderHref 指向本页最后一条", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedNotifications(notifier, 25);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ id: string }>;
      olderHref: string | null;
    };

    expect(data.rows.map((row) => row.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => String(25 - i)),
    );
    expect(data.olderHref).toBe("?before=6");
  });

  it("用 olderHref 取第二页：剩下 5 条、没有更早的链接，未读数不随翻页变化", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedNotifications(notifier, 25);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await loader(
      loaderArgs(
        { Cookie: cookie },
        "http://x/requester/notifications?before=6",
      ),
    )) as {
      rows: Array<{ id: string }>;
      olderHref: string | null;
      unread: number;
    };

    expect(data.rows.map((row) => row.id)).toEqual(["5", "4", "3", "2", "1"]);
    expect(data.olderHref).toBeNull();
    // 未读数始终是全部通知的未读数，不随翻页变化。
    expect(data.unread).toBe(25);
  });

  it("正好 20 条：第一页不显示「更早的通知」链接", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedNotifications(notifier, 20);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ id: string }>;
      olderHref: string | null;
    };

    expect(data.rows).toHaveLength(20);
    expect(data.rows[19].id).toBe("1");
    expect(data.olderHref).toBeNull();
  });

  it("整页坏行（#539）：items 为空、nextCursor 非空时 rows 为空、olderHref 非空", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    // 21 条原始行全是坏行：PG 版 listPageFor 跳过坏行后 items 为空，
    // 但 nextCursor 仍指向第 20 行（坏行 id），翻页不能断（#846 审查
    // 补充）。notifier 与 getServerNotifier 是同一个实例。
    vi.spyOn(notifier, "listPageFor").mockResolvedValue({
      items: [],
      nextCursor: "x",
    });

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: unknown[];
      olderHref: string | null;
    };

    expect(data.rows).toEqual([]);
    expect(data.olderHref).toBe("?before=x");
  });

  it.each(allMaliciousStrings)(
    "恶意 before（%s）：回落第一页，listPageFor 收到 before=undefined",
    async ({ value }) => {
      const { loader, commitLogin, notifier } = await loadNotifications();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      await seedNotifications(notifier, 25);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      // encodeURIComponent 让原始字节原样往返（%00 等），URL 解析层
      // 不会替我们挡掉这些输入。
      const listPageFor = vi.spyOn(notifier, "listPageFor");

      // loader 正常返回（= 200）而不是抛错；列表与第一页相同。
      const data = (await loader(
        loaderArgs(
          { Cookie: cookie },
          `http://x/requester/notifications?before=${encodeURIComponent(value)}`,
        ),
      )) as {
        rows: Array<{ id: string }>;
        olderHref: string | null;
        unread: number;
      };

      expect(data.rows.map((row) => row.id)).toEqual(
        Array.from({ length: 20 }, (_, i) => String(25 - i)),
      );
      expect(data.olderHref).toBe("?before=6");
      expect(data.unread).toBe(25);
      // 非法游标必须在碰库之前回落（isPlausibleId）：fake 遇到非法游标
      // 只返回 []，这条断言保证「回落第一页」不是 fake 恰好这么实现；
      // PG 里含 \0 的串会抛编码错误变 500，before 必须是 undefined。
      expect(listPageFor).toHaveBeenCalledTimes(1);
      expect(listPageFor).toHaveBeenCalledWith("requester-1", {
        limit: 20,
        before: undefined,
      });
    },
  );

  it("before 重复出现两次（同一个合法值）：回落第一页", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedNotifications(notifier, 25);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const listPageFor = vi.spyOn(notifier, "listPageFor");

    const data = (await loader(
      loaderArgs(
        { Cookie: cookie },
        "http://x/requester/notifications?before=6&before=6",
      ),
    )) as {
      rows: Array<{ id: string }>;
      olderHref: string | null;
    };

    expect(data.rows.map((row) => row.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => String(25 - i)),
    );
    expect(data.olderHref).toBe("?before=6");
    expect(listPageFor).toHaveBeenCalledWith("requester-1", {
      limit: 20,
      before: undefined,
    });
  });

  it("before 是别人的通知 id 或不存在的 id：回落第一页，不泄露别人的通知", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedNotifications(notifier, 25);
    // 第 26 条是 worker-1 的：id 形状合法但只能当本人的游标用。
    await publish(notifier, "worker-1", {
      kind: "chatMessage",
      assignmentId: "asg-w",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    for (const before of ["26", "999999"]) {
      const data = (await loader(
        loaderArgs(
          { Cookie: cookie },
          `http://x/requester/notifications?before=${before}`,
        ),
      )) as {
        rows: Array<{ id: string }>;
        before: string | null;
        olderHref: string | null;
      };

      // #3312（NOTI-040）：游标查不到（别人的或不存在的 id）时回落第一
      // 页，不再显示空列表（页头 Unread 数与列表对不上）。
      expect(data.rows.map((row) => row.id)).toEqual(
        Array.from({ length: 20 }, (_, i) => String(25 - i)),
      );
      expect(data.before).toBeNull();
      expect(data.olderHref).toBe("?before=6");
      expect(JSON.stringify(data)).not.toContain("asg-w");
    }
  });
});

describe("loadNotificationsPage：5 种事件的双语文案", () => {
  /** 共用 loader 直测（绕过 getLang；存量 zh-TW 经 resolveStoredLang
   * 按 zh-CN 显示，#678）。jobId 在库里不存在（#1052 取不到标题回落
   * 编号）；chatMessage 不带 jobId，对应 #1809 之前的旧行，回落插
   * Assignment 编号（#1785）。 */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const user: User = {
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    await publish(notifier, "requester-1", {
      kind: "jobGrabbed",
      jobId: "job-1",
    });
    await publish(notifier, "requester-1", {
      kind: "evidenceSubmitted",
      jobId: "job-2",
      assignmentId: "asg-2",
    });
    await publish(notifier, "requester-1", {
      kind: "jobAccepted",
      jobId: "job-3",
      assignmentId: "asg-3",
      auto: false,
    });
    await publish(notifier, "requester-1", {
      kind: "chatMessage",
      assignmentId: "asg-4",
    });
    await publish(notifier, "requester-1", {
      kind: "jobPaymentSucceeded",
      jobId: "job-5",
    });
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/requester/notifications"),
    );
    // 新的在前：倒过来对应 publish 顺序。
    return data.rows.map((row) => row.text).reverse();
  }

  it("en：模板插标题，取不到回落编号", async () => {
    expect(await textsOf("en")).toEqual([
      "Your job \"job-1\" has been grabbed.",
      "Completion evidence has been submitted for job \"job-2\".",
      "Job \"job-3\" has been accepted.",
      "New chat message on assignment asg-4.",
      "Payment for job \"job-5\" succeeded.",
    ]);
  });

  it("zh-CN：模板插标题，取不到回落编号", async () => {
    expect(await textsOf("zh-CN")).toEqual([
      "你的工单「job-1」已被抢单。",
      "工单「job-2」已提交完工凭证。",
      "工单「job-3」已验收。",
      "工单 asg-4 有新的聊天消息。",
      "工单「job-5」支付已成功。",
    ]);
  });

  it("文案不含电话、地址或聊天内容（事件里根本没有，模板也不插）", async () => {
    const texts = await textsOf("en");
    for (const text of texts) {
      expect(text).not.toContain("+64");
      expect(text).not.toContain("Main Street");
      expect(text).not.toContain("hello");
    }
  });
});

describe("loadNotificationsPage：带 jobId 的通知显示 Job 标题（#1052）", () => {
  /** 共用直测：先在 repo 造真实 Job（seedOpenJob 标题 "Garden tidy-up"），
   * 再 publish 带 jobId 的通知；repo 走 workerRouteState（loader 里
   * getServerRepository 的 mock 同一个实例）。 */
  async function setup() {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedOpenJob(workerRouteState.repo!);
    const user: User = {
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    return {
      loadNotificationsPage,
      notifier,
      job,
      /** publish 一条事件并取整页文案（新的在前，与 publish 顺序相反）。 */
      textsOf: async (
        events: NotificationEvent[],
        lang: "en" | "zh-CN" = "en",
      ): Promise<string[]> => {
        for (const event of events) {
          await notifier.publish(user.id, event);
        }
        const data = await loadNotificationsPage(
          user,
          lang,
          new URL("http://x/requester/notifications"),
        );
        return data.rows.map((row) => row.text).reverse();
      },
    };
  }

  it("en：带 jobId 的 4 种事件都插 Job 标题，不出现 jobId", async () => {
    const { job, textsOf } = await setup();
    expect(
      await textsOf([
        { kind: "jobGrabbed", jobId: job.id },
        {
          kind: "evidenceSubmitted",
          jobId: job.id,
          assignmentId: "asg-1",
        },
        { kind: "jobAccepted", jobId: job.id, assignmentId: "asg-1", auto: false },
        { kind: "jobPaymentSucceeded", jobId: job.id },
      ]),
    ).toEqual([
      "Your job \"Garden tidy-up\" has been grabbed.",
      "Completion evidence has been submitted for job \"Garden tidy-up\".",
      "Job \"Garden tidy-up\" has been accepted.",
      "Payment for job \"Garden tidy-up\" succeeded.",
    ]);
  });

  it("zh-CN：带 jobId 的 chatMessage 插 Job 标题，与别的带 jobId 通知一样", async () => {
    const { job, textsOf } = await setup();
    expect(
      await textsOf(
        [
          { kind: "jobGrabbed", jobId: job.id },
          { kind: "chatMessage", jobId: job.id, assignmentId: "asg-2" },
        ],
        "zh-CN",
      ),
    ).toEqual([
      "你的工单「Garden tidy-up」已被抢单。",
      "工单「Garden tidy-up」有新的聊天消息。",
    ]);
  });

  it("en：带 jobId 的 chatMessage 插 Job 标题", async () => {
    const { job, textsOf } = await setup();
    expect(
      await textsOf([
        { kind: "chatMessage", jobId: job.id, assignmentId: "asg-2" },
      ]),
    ).toEqual(['New chat message on job "Garden tidy-up".']);
  });

  it("一页多条不同 jobId 的通知只调一次 getJobTitles（不是 N+1）", async () => {
    const { notifier, job, textsOf } = await setup();
    const second = await seedOpenJob(workerRouteState.repo!, undefined, { slot: 1 });
    const third = await seedOpenJob(workerRouteState.repo!, undefined, { slot: 2 });
    const spy = vi.spyOn(workerRouteState.repo!, "getJobTitles");
    try {
      await textsOf([
        { kind: "jobGrabbed", jobId: job.id },
        { kind: "jobGrabbed", jobId: second.id },
        { kind: "jobPaymentFailed", jobId: third.id },
        // chatMessage 也带 jobId（#1785），与 jobGrabbed 的重复：去重后
        // 仍是 3 个 id。
        { kind: "chatMessage", jobId: job.id, assignmentId: "asg-1" },
      ]);
      expect(spy).toHaveBeenCalledTimes(1);
      // 传给 getJobTitles 的是去重后的本页 jobId。
      expect(spy.mock.calls[0][0]).toEqual(
        expect.arrayContaining([job.id, second.id, third.id]),
      );
      expect(spy.mock.calls[0][0]).toHaveLength(3);
    } finally {
      spy.mockRestore();
    }
    expect(notifier.items).toHaveLength(4);
  });

  it("取不到标题的 jobId（Job 不存在）与取到的混在一页：前者回落编号，页面不 500", async () => {
    const { job, textsOf } = await setup();
    expect(
      await textsOf([
        { kind: "jobGrabbed", jobId: "missing-job" },
        { kind: "jobGrabbed", jobId: job.id },
      ]),
    ).toEqual([
      "Your job \"missing-job\" has been grabbed.",
      "Your job \"Garden tidy-up\" has been grabbed.",
    ]);
  });

  it("chatMessage 的 jobId 取不到标题（Job 不存在）：回落插 Assignment 编号，不回落成 Job 编号", async () => {
    const { job, textsOf } = await setup();
    expect(
      await textsOf([
        { kind: "chatMessage", jobId: "missing-job", assignmentId: "asg-m" },
        { kind: "chatMessage", jobId: job.id, assignmentId: "asg-k" },
      ]),
    ).toEqual([
      "New chat message on assignment asg-m.",
      "New chat message on job \"Garden tidy-up\".",
    ]);
  });

  it("getJobTitles 抛错（查库失败）：整页回落编号，loader 照常返回", async () => {
    const { job, textsOf } = await setup();
    const spy = vi
      .spyOn(workerRouteState.repo!, "getJobTitles")
      .mockRejectedValue(new Error("db down"));
    try {
      expect(await textsOf([{ kind: "jobGrabbed", jobId: job.id }])).toEqual([
        "Your job \"" + job.id + "\" has been grabbed.",
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it("chatMessage：getJobTitles 抛错（查库失败）时也回落插 Assignment 编号，页面不 500", async () => {
    const { job, textsOf } = await setup();
    const spy = vi
      .spyOn(workerRouteState.repo!, "getJobTitles")
      .mockRejectedValue(new Error("db down"));
    try {
      expect(
        await textsOf([
          { kind: "chatMessage", jobId: job.id, assignmentId: "asg-d" },
        ]),
      ).toEqual(["New chat message on assignment asg-d."]);
    } finally {
      spy.mockRestore();
    }
  });

  it("标题与城区之外的地址字段不进通知文案（#27 / #1056）", async () => {
    const { textsOf } = await setup();
    // 一张同时带 address 与 dropoff 的 Job（dropoff 取值照 #689 的用例，
    // 覆盖 street / suburb / postcode / pickupReference），对它把 6 种带
    // jobId 的事件各发一条；第二次 textsOf 传空数组，只换语言不另发。
    const job = await seedOpenJob(
      workerRouteState.repo!,
      snapshotOfPreset("delivery"),
      {
        delivery: {
          dropoff: {
            street: "128 Ponsonby Road",
            suburb: "Ponsonby",
            city: "Auckland",
            postcode: "1011",
          },
          pickupReference: "PM-48213",
          cargoSize: "12 lengths of 4.8 m timber",
          cargoWeightKg: 180,
        },
      },
    );
    const events: NotificationEvent[] = [
      { kind: "jobGrabbed", jobId: job.id },
      { kind: "newJobAvailable", jobId: job.id },
      { kind: "evidenceSubmitted", jobId: job.id, assignmentId: "asg-1" },
      { kind: "jobAccepted", jobId: job.id, assignmentId: "asg-1", auto: false },
      { kind: "jobPaymentFailed", jobId: job.id },
      { kind: "jobPaymentSucceeded", jobId: job.id },
      // #1785：带 jobId 的 chatMessage 排在最后（reverse 后是第 7 行）。
      // 聊天正文本来就不在事件里（#27 红线），这里用一条可识别的正文
      // 钉住「文案永远不含正文」。
      {
        kind: "chatMessage",
        jobId: job.id,
        assignmentId: "asg-chat-9",
      },
    ];
    const chatBody = "leave the key under the mat";
    const textsPerLang = [await textsOf(events), await textsOf([], "zh-CN")];
    for (const texts of textsPerLang) {
      // 空列表会让不含断言白白通过，先钉住就是 7 条。
      expect(texts).toHaveLength(7);
      for (const text of texts) {
        expect(text).toContain("Garden tidy-up");
        // address 与 dropoff 的特征值都不出现（Auckland 不当特征串，
        // 容易在别处误命中）；Job 上没有电话，电话只在 users 表。
        expect(text).not.toContain("+64");
        expect(text).not.toContain("Main Street");
        expect(text).not.toContain("1060");
        expect(text).not.toContain("Ponsonby");
        expect(text).not.toContain("PM-48213");
        expect(text).not.toContain(chatBody);
      }
      // #3314（NOTI-006）：newJobAvailable（texts[1]）的文案带 address
      // 的城区（Worker 浏览开放 Job 时可见的字段，ADR 0019；生产里这条
      // 通知只发给 Worker，这里沿用该事件测渲染）。先钉住存在，其余六
      // 行仍不出现城区。
      expect(texts[1]).toContain("Mt Wellington");
      for (const [index, text] of texts.entries()) {
        if (index !== 1) {
          expect(text).not.toContain("Mt Wellington");
        }
      }
      // chatMessage 那一行：含标题，不含 Assignment UUID 形态的编号。
      const chatRow = texts[6];
      expect(chatRow).toContain("Garden tidy-up");
      expect(chatRow).not.toContain("asg-chat-9");
      expect(chatRow).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    }
  });
});

describe("新通知 kind（#1778）：Requester 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照 worker.notifications 的同类 textsOf）：造一个
   * 真实 Job（标题 "Garden tidy-up"），发 Requester 收的五类事件，
   * assignmentAbandoned 与 assignmentAbandonedExpired 各另发一条
   * jobId 不存在的验证回落编号。返回文案
   * （新的在前 → reverse 后按 publish 顺序）。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "requester-1", {
      kind: "variationProposed",
      jobId: job.id,
      assignmentId: "asg-vp",
    });
    await publish(notifier, "requester-1", {
      kind: "disputeOpened",
      jobId: job.id,
      assignmentId: "asg-do",
    });
    await publish(notifier, "requester-1", {
      kind: "disputeResolved",
      jobId: job.id,
      assignmentId: "asg-dr",
    });
    await publish(notifier, "requester-1", {
      kind: "assignmentAbandoned",
      jobId: job.id,
      assignmentId: "asg-ab",
    });
    // jobId 在库里不存在：文案回落编号（#1052），页面不 500。
    await publish(notifier, "requester-1", {
      kind: "assignmentAbandoned",
      jobId: "job-gone",
      assignmentId: "asg-gone",
    });
    await publish(notifier, "requester-1", {
      kind: "assignmentAbandonedExpired",
      jobId: job.id,
      assignmentId: "asg-abe",
    });
    // jobId 在库里不存在：文案回落编号（#1052），页面不 500。
    await publish(notifier, "requester-1", {
      kind: "assignmentAbandonedExpired",
      jobId: "job-gone",
      assignmentId: "asg-gone-abe",
    });
    const user: User = {
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/requester/notifications"),
    );
    return { texts: data.rows.map((row) => row.text).reverse(), jobId: job.id };
  }

  it("en：逐条完整文案，带 Job 标题、取不到回落编号", async () => {
    const { texts, jobId } = await textsOf("en");
    expect(texts).toEqual([
      'A Variation has been proposed for job "Garden tidy-up". Please review it.',
      'A Dispute has been opened for job "Garden tidy-up"; an Operator will decide.',
      'The Dispute for job "Garden tidy-up" has been resolved.',
      'The assignment for job "Garden tidy-up" was abandoned and the job is open to grab again.',
      // 取不到标题：回落编号
      'The assignment for job "job-gone" was abandoned and the job is open to grab again.',
      'The Worker abandoned job "Garden tidy-up" after the Time Window started. The job has expired and will not reopen for grabbing. The Job price will be refunded to your original payment method; the Service Fee is not refunded.',
      // 取不到标题：回落编号
      'The Worker abandoned job "job-gone" after the Time Window started. The job has expired and will not reopen for grabbing. The Job price will be refunded to your original payment method; the Service Fee is not refunded.',
    ]);
    for (const text of texts) {
      expect(text).not.toContain(jobId);
    }
    // 退款去向只说去向不写金额（#27、#3348）。
    for (const text of texts.filter((t) =>
      t.includes("will not reopen for grabbing"),
    )) {
      expect(text).not.toContain("NZ$");
    }
  });

  it("zh-CN：逐条完整文案（Variation / Dispute 保留英文，不用「争议」），带 Job 标题、取不到回落编号", async () => {
    const { texts, jobId } = await textsOf("zh-CN");
    expect(texts).toEqual([
      "工单「Garden tidy-up」有一项新的 Variation，请查看。",
      "工单「Garden tidy-up」已开 Dispute，由运营裁决。",
      "工单「Garden tidy-up」的 Dispute 已裁决完毕。",
      "工人已放弃承接的工单「Garden tidy-up」，工单重新开放抢单。",
      "工人已放弃承接的工单「job-gone」，工单重新开放抢单。",
      "工人在时间窗口开始后放弃了工单「Garden tidy-up」，工单已过期，不会重新开放抢单。工单价格将原路退回，平台服务费不退。",
      "工人在时间窗口开始后放弃了工单「job-gone」，工单已过期，不会重新开放抢单。工单价格将原路退回，平台服务费不退。",
    ]);
    for (const text of texts) {
      expect(text).not.toContain(jobId);
      // 全部文案不带电话、地址、金额（#27 红线）。
      expect(text).not.toContain("+64");
      expect(text).not.toContain("Main Street");
      expect(text).not.toContain("$");
    }
  });
});

describe("No-show 通知（#2612）：Requester 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 #1778 describe 的 textsOf）：造一个
   * 真实 Job（标题 "Garden tidy-up"），发 assignmentNoShow 一条、
   * jobId 不存在的一条（回落编号）。返回文案（reverse 后按 publish 顺序）。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "requester-1", {
      kind: "assignmentNoShow",
      jobId: job.id,
      assignmentId: "asg-ns",
    });
    await publish(notifier, "requester-1", {
      kind: "assignmentNoShow",
      jobId: "job-gone",
      assignmentId: "asg-ns-gone",
    });
    const user: User = {
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/requester/notifications"),
    );
    return data.rows.map((row) => row.text).reverse();
  }

  it("en：完整文案带 Job 标题，标题取不到时回落 Job 编号", async () => {
    expect(await textsOf("en")).toEqual([
      'The Worker did not arrive on time for job "Garden tidy-up". Please go to the job details to decide what to do.',
      'The Worker did not arrive on time for job "job-gone". Please go to the job details to decide what to do.',
    ]);
  });

  it("zh-CN：完整文案带 Job 标题（Worker 照译名表写「工人」）", async () => {
    expect(await textsOf("zh-CN")).toEqual([
      "工单「Garden tidy-up」的工人未按时到场，请到工单详情处理。",
      "工单「job-gone」的工人未按时到场，请到工单详情处理。",
    ]);
  });
});

describe("No-show 申诉裁定通知（#2732）：Requester 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 #2612 describe 的 textsOf）：造一个
   * 真实 Job（标题 "Garden tidy-up"），发 noShowOverturnedRequester
   * 一条、jobId 不存在的一条（回落编号）。返回文案（reverse 后按
   * publish 顺序）。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "requester-1", {
      kind: "noShowOverturnedRequester",
      jobId: job.id,
      assignmentId: "asg-ns",
    });
    await publish(notifier, "requester-1", {
      kind: "noShowOverturnedRequester",
      jobId: "job-gone",
      assignmentId: "asg-ns-gone",
    });
    const user: User = {
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/requester/notifications"),
    );
    return data.rows.map((row) => row.text).reverse();
  }

  it("en：完整文案带 Job 标题，标题取不到时回落 Job 编号", async () => {
    expect(await textsOf("en")).toEqual([
      'The Worker\'s No-show for job "Garden tidy-up" has been overturned; the refund is not affected.',
      'The Worker\'s No-show for job "job-gone" has been overturned; the refund is not affected.',
    ]);
  });

  it("zh-CN：完整文案带 Job 标题（Worker 照译名表写「工人」）", async () => {
    expect(await textsOf("zh-CN")).toEqual([
      "该工人的 No-show 已撤销，退款不受影响（工单「Garden tidy-up」）。",
      "该工人的 No-show 已撤销，退款不受影响（工单「job-gone」）。",
    ]);
  });
});

describe("Warranty Claim 通知（#2850）：Requester 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 #2732 describe 的 textsOf）：造一张
   * 默认种子的 Job（标题 "Garden tidy-up"），发 warrantyClaimResponded
   * accepted 两种取值、warrantyRepairSubmitted 各一条，再加一条
   * jobId 不存在的（回落编号）。accepted 决定取「已接受」还是
   * 「已拒绝」的文案，两种都要能显示。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "requester-1", {
      kind: "warrantyClaimResponded",
      jobId: job.id,
      claimId: "claim-wc1",
      accepted: true,
    });
    await publish(notifier, "requester-1", {
      kind: "warrantyClaimResponded",
      jobId: "job-gone",
      claimId: "claim-wc2",
      accepted: false,
    });
    await publish(notifier, "requester-1", {
      kind: "warrantyRepairSubmitted",
      jobId: job.id,
      claimId: "claim-wc3",
    });
    const user: User = {
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/requester/notifications"),
    );
    return data.rows.map((row) => row.text).reverse();
  }

  it("en：accepted 两种取值各一条文案，带 Job 标题，标题取不到时回落 Job 编号", async () => {
    expect(await textsOf("en")).toEqual([
      'The Worker accepted the warranty claim for job "Garden tidy-up".',
      'The Worker refused the warranty claim for job "job-gone"; an Operator will decide.',
      'The repair for job "Garden tidy-up" has been submitted. Please review it.',
    ]);
  });

  it("zh-CN：accepted 两种取值各一条文案，带 Job 标题（Warranty Claim 照 GLOSSARY 译「返修申请」）", async () => {
    expect(await textsOf("zh-CN")).toEqual([
      "工人已接受工单「Garden tidy-up」的返修申请。",
      "工人已拒绝工单「job-gone」的返修申请，将由运营处理。",
      "工单「Garden tidy-up」的返修已提交，请确认。",
    ]);
  });
});

describe("jobRefunded 通知（#2885）：Requester 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 Warranty Claim describe 的 textsOf）：
   * 造一张默认种子的 Job（标题 "Garden tidy-up"），发 jobRefunded 两条
   * ——一条 jobId 真实（插标题）、一条 jobId 不存在（回落编号）。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "requester-1", {
      kind: "jobRefunded",
      jobId: job.id,
    });
    await publish(notifier, "requester-1", {
      kind: "jobRefunded",
      jobId: "job-gone",
    });
    const user: User = {
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/requester/notifications"),
    );
    return data.rows.map((row) => row.text).reverse();
  }

  it("en：完整文案带 Job 标题，标题取不到时回落 Job 编号", async () => {
    expect(await textsOf("en")).toEqual([
      'Refund for job "Garden tidy-up" has been issued to your original payment method and usually arrives within a few minutes to a few business days.',
      'Refund for job "job-gone" has been issued to your original payment method and usually arrives within a few minutes to a few business days.',
    ]);
  });

  it("zh-CN：完整文案带 Job 标题（Job 照译名表写「工单」）", async () => {
    expect(await textsOf("zh-CN")).toEqual([
      "工单「Garden tidy-up」的退款已原路退回，通常几分钟到几个工作日到账。",
      "工单「job-gone」的退款已原路退回，通常几分钟到几个工作日到账。",
    ]);
  });
});

describe("jobNoShowAutoCancelled 通知（#2897）：Requester 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 jobRefunded describe 的 textsOf）：
   * 造一张默认种子的 Job（标题 "Garden tidy-up"），发
   * jobNoShowAutoCancelled 两条——一条 jobId 真实（插标题）、一条
   * jobId 不存在（回落编号）。#3312（CAN-020）：自动取消与退款是两条
   * 通知，文案明说「退款到账后会再通知你」，两条有明确关联。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "requester-1", {
      kind: "jobNoShowAutoCancelled",
      jobId: job.id,
    });
    await publish(notifier, "requester-1", {
      kind: "jobNoShowAutoCancelled",
      jobId: "job-gone",
    });
    const user: User = {
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/requester/notifications"),
    );
    return data.rows.map((row) => row.text).reverse();
  }

  it("en：完整文案带 Job 标题，标题取不到时回落 Job 编号", async () => {
    expect(await textsOf("en")).toEqual([
      'The worker didn\'t show up, so job "Garden tidy-up" has been cancelled automatically. We\'ll notify you again once the full refund has been sent.',
      'The worker didn\'t show up, so job "job-gone" has been cancelled automatically. We\'ll notify you again once the full refund has been sent.',
    ]);
  });

  it("zh-CN：完整文案带 Job 标题（Worker 照译名表写「工人」、Job 写「工单」）", async () => {
    expect(await textsOf("zh-CN")).toEqual([
      "工人未到场，工单「Garden tidy-up」已自动取消，全额退款到账后会再通知你。",
      "工人未到场，工单「job-gone」已自动取消，全额退款到账后会再通知你。",
    ]);
  });
});

describe("jobExpiredUnclaimed 通知（#3313）：Requester 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 jobNoShowAutoCancelled describe 的
   * textsOf）：造一张默认种子的 Job（标题 "Garden tidy-up"），发
   * jobExpiredUnclaimed 两条——一条 jobId 真实（插标题）、一条 jobId
   * 不存在（回落编号）。文案末句给「重新发单」入口，金额不进文案
   *（#27 红线）。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "requester-1", {
      kind: "jobExpiredUnclaimed",
      jobId: job.id,
    });
    await publish(notifier, "requester-1", {
      kind: "jobExpiredUnclaimed",
      jobId: "job-gone",
    });
    const user: User = {
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/requester/notifications"),
    );
    return data.rows.map((row) => row.text).reverse();
  }

  it("en：完整文案带 Job 标题，标题取不到时回落 Job 编号", async () => {
    expect(await textsOf("en")).toEqual([
      'No worker grabbed job "Garden tidy-up" before it started, so it has expired and a full refund (including the Service Fee) has been started. Open to publish it again.',
      'No worker grabbed job "job-gone" before it started, so it has expired and a full refund (including the Service Fee) has been started. Open to publish it again.',
    ]);
  });

  it("zh-CN：完整文案带 Job 标题（Worker 照译名表写「工人」、Job 写「工单」）", async () => {
    expect(await textsOf("zh-CN")).toEqual([
      "工单「Garden tidy-up」到开始时间仍无人抢单，已自动过期，款项（含平台服务费）已发起原路退回。点开可按这张单重新发单。",
      "工单「job-gone」到开始时间仍无人抢单，已自动过期，款项（含平台服务费）已发起原路退回。点开可按这张单重新发单。",
    ]);
  });
});

describe("jobExpiringSoon 通知（#3757）：Requester 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 jobExpiredUnclaimed describe 的
   * textsOf）：造一张默认种子的 Job（标题 "Garden tidy-up"），发
   * jobExpiringSoon 两条——一条 jobId 真实（插标题）、一条 jobId
   * 不存在（回落编号）。文案不写金额（#27 红线），加价入口在 Job
   * 详情页。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "requester-1", {
      kind: "jobExpiringSoon",
      jobId: job.id,
    });
    await publish(notifier, "requester-1", {
      kind: "jobExpiringSoon",
      jobId: "job-gone",
    });
    const user: User = {
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/requester/notifications"),
    );
    return data.rows.map((row) => row.text).reverse();
  }

  it("en：完整文案带 Job 标题，标题取不到时回落 Job 编号", async () => {
    expect(await textsOf("en")).toEqual([
      'No worker has grabbed job "Garden tidy-up" yet. It expires within 24 hours; you can raise the price to attract workers.',
      'No worker has grabbed job "job-gone" yet. It expires within 24 hours; you can raise the price to attract workers.',
    ]);
  });

  it("zh-CN：完整文案带 Job 标题（Worker 照译名表写「工人」、Job 写「工单」）", async () => {
    expect(await textsOf("zh-CN")).toEqual([
      "工单「Garden tidy-up」将在 24 小时内过期，还没有人抢单，可以加价吸引工人。",
      "工单「job-gone」将在 24 小时内过期，还没有人抢单，可以加价吸引工人。",
    ]);
  });
});

describe("jobRefundedOffline 通知（#3195）：Requester 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 jobNoShowAutoCancelled describe 的
   * textsOf）：造一张默认种子的 Job（标题 "Garden tidy-up"），发
   * jobRefundedOffline 两条——一条 jobId 真实（插标题）、一条 jobId
   * 不存在（回落编号）。断言用整段固定文案：文案不含金额（#3195 的
   * 事件只带 jobId，金额与状态在 Job 详情页看，#27 红线），整段相等
   * 即证明没有把金额插进文案。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "requester-1", {
      kind: "jobRefundedOffline",
      jobId: job.id,
    });
    await publish(notifier, "requester-1", {
      kind: "jobRefundedOffline",
      jobId: "job-gone",
    });
    const user: User = {
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/requester/notifications"),
    );
    return data.rows.map((row) => row.text).reverse();
  }

  it("en：完整文案带 Job 标题，标题取不到时回落 Job 编号", async () => {
    expect(await textsOf("en")).toEqual([
      'The Guarantee payout for job "Garden tidy-up" has been refunded to you by offline bank transfer.',
      'The Guarantee payout for job "job-gone" has been refunded to you by offline bank transfer.',
    ]);
  });

  it("zh-CN：完整文案带 Job 标题（Job 照译名表写「工单」，Guarantee 保留英文）", async () => {
    expect(await textsOf("zh-CN")).toEqual([
      "工单「Garden tidy-up」的 Guarantee 赔付已通过线下转账退回。",
      "工单「job-gone」的 Guarantee 赔付已通过线下转账退回。",
    ]);
  });
});

describe("jobAutoAcceptedRequester 通知（R5-02）：Requester 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 jobNoShowAutoCancelled describe 的
   * textsOf）：造一张默认种子的 Job（标题 "Garden tidy-up"），发
   * jobAutoAcceptedRequester 两条——带质保期（warrantyEndsOn =
   * 2027-01-10，插标题与日期）与无质保期（warrantyEndsOn = null，
   * 插标题、换不带日期的文案键）；jobId 用 "job-gone" 的那条同时覆盖
   * 标题回落编号。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "requester-1", {
      kind: "jobAutoAcceptedRequester",
      jobId: job.id,
      assignmentId: "asg-auto-1",
      warrantyEndsOn: "2027-01-10",
    });
    await publish(notifier, "requester-1", {
      kind: "jobAutoAcceptedRequester",
      jobId: "job-gone",
      assignmentId: "asg-auto-2",
      warrantyEndsOn: null,
    });
    const user: User = {
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/requester/notifications"),
    );
    return data.rows.map((row) => row.text).reverse();
  }

  it("en：带质保期的完整文案含格式化日期，无质保期的不带日期，标题取不到回落编号", async () => {
    expect(await textsOf("en")).toEqual([
      'Job "Garden tidy-up" was accepted automatically. Warranty ends on 10 Jan 2027.',
      'Job "job-gone" was accepted automatically. This job has no warranty period.',
    ]);
  });

  it("zh-CN：带质保期的完整文案含格式化日期（Job 照译名表写「工单」），无质保期的不带日期", async () => {
    expect(await textsOf("zh-CN")).toEqual([
      "工单「Garden tidy-up」已自动验收，质保至 2027年1月10日。",
      "工单「job-gone」已自动验收，本单没有质保期。",
    ]);
  });
});

describe("/requester/notifications action：门禁", () => {
  it("未登录：302 到 /login", async () => {
    const { action } = await loadNotifications();

    const caught = await catchThrown(() => action(actionArgs(idForm("1"))));

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    expect((caught as Response).headers.get("Location")).toMatch(/^\/login/);
  });

  it("Worker 登录：403 且不标记已读", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "jobGrabbed",
      jobId: "job-a",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      action(actionArgs(idForm(mine), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await notifier.unreadCount("requester-1")).toBe(1);
  });

  it("跨站 POST（外站 Origin）：抛出 403，不标记已读（#226）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "jobGrabbed",
      jobId: "job-a",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // 403 是 throw 给 ErrorBoundary 的（#226），不是 return。
    const caught = await catchThrown(() =>
      action(
        actionArgs(idForm(mine), { Cookie: cookie, Origin: "https://evil.example" }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await notifier.unreadCount("requester-1")).toBe(1);
  });
});

describe("/requester/notifications action：归属检查（一律 404 且不改数据）", () => {
  it("别人的通知：404，对方那条仍未读", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const theirs = await publish(notifier, "worker-1", {
      kind: "chatMessage",
      assignmentId: "asg-w",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      action(actionArgs(idForm(theirs), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await notifier.unreadCount("worker-1")).toBe(1);
  });

  it("不存在的 id：404，响应与别人的通知完全一样", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      action(actionArgs(idForm("no-such-id"), { Cookie: cookie })),
    );

    // data(null)：与上一条同一个响应形状，不泄露「这条通知存在」。
    expect(caught).toEqual(expect.objectContaining({ data: null, init: { status: 404 } }));
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });

  it.each(allMaliciousStrings)("恶意 id（%s）：404 且不改数据", async ({ value }) => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 自己有一条未读：证明挡下的是 id 校验，不是「没有通知」。
    await publish(notifier, "requester-1", {
      kind: "jobGrabbed",
      jobId: "job-a",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // 非法 id 必须在碰库之前挡掉（isPlausibleId）：PG 版拿到含 \0 的
    // 串会抛错变 500，所以 findFor / markRead 一次都不能被调用。
    const findFor = vi.spyOn(notifier, "findFor");
    const markRead = vi.spyOn(notifier, "markRead");
    const caught = await catchThrown(() =>
      action(actionArgs(idForm(value), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await notifier.unreadCount("requester-1")).toBe(1);
    expect(findFor).not.toHaveBeenCalled();
    expect(markRead).not.toHaveBeenCalled();
  });

  it("同名 id 追加两次（数组形态）：404 且不改数据", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "jobGrabbed",
      jobId: "job-a",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const fd = new FormData();
    fd.append("id", mine);
    fd.append("id", mine);

    const caught = await catchThrown(() =>
      action(actionArgs(fd, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await notifier.unreadCount("requester-1")).toBe(1);
  });

  it("File 值的 id：404 且不改数据", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await publish(notifier, "requester-1", {
      kind: "jobGrabbed",
      jobId: "job-a",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      action(
        actionArgs(idForm(new File(["x"], "oops.txt")), { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await notifier.unreadCount("requester-1")).toBe(1);
  });
});

describe("/requester/notifications action：标记已读并跳转", () => {
  it("jobGrabbed：标记已读，302 到 /requester/jobs/:jobId", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "jobGrabbed",
      jobId: "job-a",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/requester/jobs/job-a");
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });

  it("evidenceSubmitted：302 到 /requester/jobs/:jobId", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "evidenceSubmitted",
      jobId: "job-b",
      assignmentId: "asg-b",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.headers.get("Location")).toBe("/requester/jobs/job-b");
  });

  it("jobPaymentFailed（#692 新增的 kind）：列表渲染出带 jobId 的文案，点击 302 到 /requester/jobs/:jobId", async () => {
    const { loader, action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "jobPaymentFailed",
      jobId: "job-pf",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ id: string; text: string }>;
    };
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0].text).toBe(
      'Payment for job "job-pf" failed. This job can\'t continue — publish a new job to try again.',
    );

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));
    expect(result.headers.get("Location")).toBe("/requester/jobs/job-pf");
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });

  it("jobPaymentSucceeded（#858 新增的 kind）：列表渲染出带 jobId 的文案，点击 302 到 /requester/jobs/:jobId", async () => {
    const { loader, action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "jobPaymentSucceeded",
      jobId: "job-ps",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ id: string; text: string }>;
    };
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0].text).toBe("Payment for job \"job-ps\" succeeded.");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));
    expect(result.headers.get("Location")).toBe("/requester/jobs/job-ps");
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });

  it("chatMessage：302 直达聊天页 /assignments/:assignmentId/chat（#1530）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const assignment = await workerRouteState.repo!.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    expect(assignment).toBeDefined();
    const mine = await publish(notifier, "requester-1", {
      kind: "chatMessage",
      assignmentId: assignment!.id,
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.headers.get("Location")).toBe(
      `/assignments/${assignment!.id}/chat`,
    );
  });

  it("chatMessage：Assignment 已不存在（已删除等）也直接 302 到聊天页，不查库（#1530）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "chatMessage",
      assignmentId: "gone-away",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.headers.get("Location")).toBe("/assignments/gone-away/chat");
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });

  it("variationProposed：302 到 /requester/jobs/:jobId#variation，仍标记已读（#1778）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "variationProposed",
      jobId: "job-vp",
      assignmentId: "asg-vp",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe(
      "/requester/jobs/job-vp#variation",
    );
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });

  it("disputeOpened：302 到 /requester/jobs/:jobId（#1778）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "disputeOpened",
      jobId: "job-do",
      assignmentId: "asg-do",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/requester/jobs/job-do");
  });

  it("disputeResolved：302 到 /requester/jobs/:jobId（#1778）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "disputeResolved",
      jobId: "job-dr",
      assignmentId: "asg-dr",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/requester/jobs/job-dr");
  });

  it("assignmentAbandoned：302 到 /requester/jobs/:jobId，仍标记已读（#1778）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "assignmentAbandoned",
      jobId: "job-ab",
      assignmentId: "asg-ab",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/requester/jobs/job-ab");
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });

  it("assignmentAbandonedExpired：302 到 /requester/jobs/:jobId，仍标记已读（#1825）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "assignmentAbandonedExpired",
      jobId: "job-abe",
      assignmentId: "asg-abe",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/requester/jobs/job-abe");
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });

  it("assignmentNoShow：302 到 /requester/jobs/:jobId，仍标记已读（#2612）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "assignmentNoShow",
      jobId: "job-ns",
      assignmentId: "asg-ns",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/requester/jobs/job-ns");
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });

  it("noShowOverturnedRequester：302 到 /requester/jobs/:jobId，仍标记已读（#2732）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "noShowOverturnedRequester",
      jobId: "job-nso",
      assignmentId: "asg-nso",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/requester/jobs/job-nso");
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });

  it("jobAccepted 与 newJobAvailable（Requester 没有目的地）：302 回本通知页，仍标记已读", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await publish(notifier, "requester-1", {
      kind: "jobAccepted",
      jobId: "job-c",
      assignmentId: "asg-c",
      auto: true,
    });
    const pushed = await publish(notifier, "requester-1", {
      kind: "newJobAvailable",
      jobId: "job-d",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    for (const id of [accepted, pushed]) {
      const result = await action(actionArgs(idForm(id), { Cookie: cookie }));
      expect(result.headers.get("Location")).toBe("/requester/notifications");
    }
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });

  it("warrantyClaimResponded：302 到 /requester/jobs/:jobId，accepted 两种取值跳同一个 Job 详情，仍标记已读（#2850）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await publish(notifier, "requester-1", {
      kind: "warrantyClaimResponded",
      jobId: "job-wca",
      claimId: "claim-wca",
      accepted: true,
    });
    const refused = await publish(notifier, "requester-1", {
      kind: "warrantyClaimResponded",
      jobId: "job-wcr",
      claimId: "claim-wcr",
      accepted: false,
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const acceptedResult = await action(
      actionArgs(idForm(accepted), { Cookie: cookie }),
    );
    expect(acceptedResult.status).toBe(302);
    expect(acceptedResult.headers.get("Location")).toBe(
      "/requester/jobs/job-wca",
    );
    const refusedResult = await action(
      actionArgs(idForm(refused), { Cookie: cookie }),
    );
    expect(refusedResult.status).toBe(302);
    expect(refusedResult.headers.get("Location")).toBe(
      "/requester/jobs/job-wcr",
    );
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });

  it("warrantyRepairSubmitted：302 到 /requester/jobs/:jobId，仍标记已读（#2850）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "warrantyRepairSubmitted",
      jobId: "job-wcs",
      claimId: "claim-wcs",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/requester/jobs/job-wcs");
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });

  it("jobRefunded：302 到 /requester/jobs/:jobId，仍标记已读（#2885）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "jobRefunded",
      jobId: "job-jr",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/requester/jobs/job-jr");
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });

  it("jobNoShowAutoCancelled：302 到 /requester/jobs/:jobId，仍标记已读（#2897）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "jobNoShowAutoCancelled",
      jobId: "job-ns",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/requester/jobs/job-ns");
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });

  it("jobAutoAcceptedRequester：302 到 /requester/jobs/:jobId，仍标记已读（R5-02，warrantyEndsOn 两种取值跳同一个详情页）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const withWarranty = await publish(notifier, "requester-1", {
      kind: "jobAutoAcceptedRequester",
      jobId: "job-auto-1",
      assignmentId: "asg-auto-1",
      warrantyEndsOn: "2027-01-10",
    });
    const noWarranty = await publish(notifier, "requester-1", {
      kind: "jobAutoAcceptedRequester",
      jobId: "job-auto-2",
      assignmentId: "asg-auto-2",
      warrantyEndsOn: null,
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    for (const [id, jobId] of [
      [withWarranty, "job-auto-1"],
      [noWarranty, "job-auto-2"],
    ] as const) {
      const result = await action(actionArgs(idForm(id), { Cookie: cookie }));

      expect(result.status).toBe(302);
      expect(result.headers.get("Location")).toBe(`/requester/jobs/${jobId}`);
    }
    // 两条都标记已读
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });
});

describe("paymentVerificationRequired（#1449）：文案插 Job 标题，点击跳付款方式页并标记已读", () => {
  const ORG_ID = "org-pv";

  /**
   * 两种语言各一条：完整固定文案（Job 标题是 seedOpenJob 的
   * "Garden tidy-up"）与票面要求的三层意思——付款需要验证、到付款方式页
   * 重新绑定、提示重新发布。
   */
  const COPY = [
    {
      lang: "en",
      userId: "requester-1",
      phone: "+64210000001",
      text: 'Payment for job "Garden tidy-up" needs verification and the job was not published. Re-add your card under Payment method, then republish the job.',
      mentions: [
        /needs verification/,
        /Re-add your card under Payment method/,
        /republish the job/,
      ],
    },
    {
      lang: "zh-CN",
      userId: "requester-zh",
      phone: "+64219900001",
      text: "工单「Garden tidy-up」付款需要验证，未能发布。请到「付款方式」重新绑定，完成后重新发布工单。",
      mentions: [/付款需要验证/, /「付款方式」重新绑定/, /重新发布/],
    },
  ] as const;

  it.each(COPY)(
    "$lang：通知条目显示完整文案（插 Job 标题），点击 302 到该 Organization 的付款方式页并标记已读",
    async ({ lang, userId, phone, text, mentions }) => {
      const { loader, action, commitLogin, notifier, Page } =
        await loadNotifications();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      if (userId !== "requester-1") {
        await workerRouteState.repo!.createUser({
          id: userId,
          phone,
          role: "requester",
          lang,
        });
      }
      // 真实 Job（标题 "Garden tidy-up"）：文案插标题而不是 jobId。
      const job = await seedOpenJob(workerRouteState.repo!);
      const mine = await publish(notifier, userId, {
        kind: "paymentVerificationRequired",
        jobId: job.id,
        orgId: ORG_ID,
      });
      const cookie = await commitLogin(new Request("http://x/"), userId);

      type LoaderPage = {
        lang: string;
        rows: Array<{ id: string; text: string; read: boolean; createdAt: string }>;
        unread: number;
      };
      const data = (await loader(loaderArgs({ Cookie: cookie }))) as LoaderPage;
      expect(data.lang).toBe(lang);
      expect(data.unread).toBe(1);
      expect(data.rows).toHaveLength(1);
      expect(data.rows[0]).toMatchObject({ id: mine, text, read: false });

      // 按元素：整页恰好一条通知，它的文案就是上面这句（三层意思都在）；
      // 文案里是 Job 标题，不出现 jobId、orgId（orgId 只进跳转地址）。
      const html = renderNotificationsPage(Page, {
        ...data,
        olderHref: null,
        before: null,
      });
      expect(html.match(/<li\b/g)).toHaveLength(1);
      const shown = notificationTexts(html);
      expect(shown).toHaveLength(1);
      expect(shown[0]).toBe(text);
      for (const part of mentions) {
        expect(shown[0]).toMatch(part);
      }
      expect(shown[0]).not.toContain(job.id);
      expect(shown[0]).not.toContain(ORG_ID);

      // 点击：标记已读，302 到该 Organization 的付款方式页。
      const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));
      expect(result.status).toBe(302);
      expect(result.headers.get("Location")).toBe(
        `/requester/organizations/${ORG_ID}/payment-method`,
      );
      expect(await notifier.unreadCount(userId)).toBe(0);

      // 再看通知页：这条已是已读（条目不带 data-unread），文案不变。
      const after = (await loader(loaderArgs({ Cookie: cookie }))) as LoaderPage;
      expect(after.unread).toBe(0);
      expect(after.rows).toHaveLength(1);
      expect(after.rows[0]).toMatchObject({ id: mine, text, read: true });
      const afterHtml = renderNotificationsPage(Page, {
        ...after,
        olderHref: null,
        before: null,
      });
      expect(afterHtml.match(/<li\b/g)).toHaveLength(1);
      expect(afterHtml.match(/data-unread/g)).toBeNull();
    },
  );
});

describe("/requester/notifications action：翻页中点通知回本页保留 before（#994）", () => {
  // chatMessage 改为直达聊天页后（#1530）有了目的地，这一格换成
  // Requester 没有目的地的 evidenceRejected（打回通知只发给 Worker）。
  it("evidenceRejected（Requester 没有目的地）：表单带 before 时 302 严格回 ?before=<值>", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "evidenceRejected",
      jobId: "job-r",
      assignmentId: "asg-r",
      disputed: false,
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(
      actionArgs(idBeforeForm(mine, "6"), { Cookie: cookie }),
    );

    expect(result.headers.get("Location")).toBe(
      "/requester/notifications?before=6",
    );
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  });

  it("jobAccepted / newJobAvailable：表单带 before 时 302 严格回 ?before=<值>，不带时回不带参数的通知页", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await publish(notifier, "requester-1", {
      kind: "jobAccepted",
      jobId: "job-c",
      assignmentId: "asg-c",
      auto: true,
    });
    const pushed = await publish(notifier, "requester-1", {
      kind: "newJobAvailable",
      jobId: "job-d",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    for (const id of [accepted, pushed]) {
      const result = await action(
        actionArgs(idBeforeForm(id, "6"), { Cookie: cookie }),
      );
      expect(result.headers.get("Location")).toBe(
        "/requester/notifications?before=6",
      );
      const plain = await action(actionArgs(idForm(id), { Cookie: cookie }));
      expect(plain.headers.get("Location")).toBe("/requester/notifications");
    }
  });

  it("有目标页的通知（jobGrabbed）：带 before 也不拼，302 仍到 Job 详情", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "jobGrabbed",
      jobId: "job-a",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(
      actionArgs(idBeforeForm(mine, "6"), { Cookie: cookie }),
    );

    expect(result.headers.get("Location")).toBe("/requester/jobs/job-a");
  });

  /**
   * 恶意 before 的共同断言：302 回不带参数的通知页（Location 严格相等，
   * 值不会被 encodeURIComponent 后拼进去），已读标记照常生效——before
   * 只决定跳回哪，不影响 action 的副作用语义。
   */
  async function expectMaliciousBeforeFallsBack(value: string): Promise<void> {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "newJobAvailable",
      jobId: "job-d",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(
      actionArgs(idBeforeForm(mine, value), { Cookie: cookie }),
    );

    expect(result.headers.get("Location")).toBe("/requester/notifications");
    expect(await notifier.unreadCount("requester-1")).toBe(0);
  }

  it.each(controlChars)(
    "恶意 before·控制字符（%s）：302 回不带参数的通知页",
    async ({ value }) => {
      await expectMaliciousBeforeFallsBack(value);
    },
  );

  it.each(slashBackslash)(
    "恶意 before·反斜杠与斜杠（%s）：302 回不带参数的通知页",
    async ({ value }) => {
      await expectMaliciousBeforeFallsBack(value);
    },
  );

  it.each(protocolAndAt)(
    "恶意 before·协议与 @（%s）：302 回不带参数的通知页",
    async ({ value }) => {
      await expectMaliciousBeforeFallsBack(value);
    },
  );

  it.each(nonAsciiLookalikes)(
    "恶意 before·非 ASCII 近形字符（%s）：302 回不带参数的通知页",
    async ({ value }) => {
      await expectMaliciousBeforeFallsBack(value);
    },
  );

  it.each(emptyAndLong)(
    "恶意 before·空串与超长串（%s）：302 回不带参数的通知页",
    async ({ value }) => {
      await expectMaliciousBeforeFallsBack(value);
    },
  );

  it("before 出现两个合法值：回落不带参数的通知页", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "requester-1", {
      kind: "newJobAvailable",
      jobId: "job-d",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const fd = idBeforeForm(mine, "6");
    fd.append("before", "6");

    const result = await action(actionArgs(fd, { Cookie: cookie }));

    expect(result.headers.get("Location")).toBe("/requester/notifications");
  });
});

/** 用 loader 的返回值（或同形的夹具）把通知页组件渲染成 HTML。 */
function renderNotificationsPage(
  Page: ComponentType,
  hydration: {
    lang: string;
    rows: Array<{ id: string; text: string; read: boolean; createdAt: string }>;
    unread: number;
    olderHref: string | null;
    before: string | null;
  },
): string {
  return sharedRenderNotificationsPage(
    "/requester/notifications",
    Page,
    hydration,
  );
}

/**
 * 页面上每条通知卡片自身的布局 class（#1470）：<li> 里按钮的 class 和
 * 时间 span（tabular-nums）的 class，拆成数组逐个断言，不做整段 HTML
 * 搜字（#1101）。时间 span 按类名取出，不与文案前圆点的 shrink-0 混淆。
 * 卡片找不到时是空数组，让比对定义失败而不是空过。
 */
function notificationCardClasses(
  html: string,
): Array<{ button: string[]; time: string[] }> {
  return [...html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((m) => {
    const button = m[1].match(/<button[^>]* class="([^"]*)"/)?.[1] ?? "";
    const time =
      m[1].match(/<span class="([^"]*tabular-nums[^"]*)"/)?.[1] ?? "";
    return { button: button.split(/\s+/), time: time.split(/\s+/) };
  });
}

describe("/requester/notifications 页面组件", () => {
  it("手机上通知卡片纵向排列、时间在文案下方，sm: 起恢复两栏（#1470）", async () => {
    const { Page } = await loadNotifications();
    const html = renderNotificationsPage(Page, {
      lang: "en",
      rows: [
        { id: "2", text: "unread row.", read: false, createdAt: "12 Jan 2027, 9:00 am" },
        { id: "1", text: "read row.", read: true, createdAt: "11 Jan 2027, 9:00 am" },
      ],
      unread: 1,
      olderHref: null,
      before: null,
    });

    const cards = notificationCardClasses(html);
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      // 卡片纵向排列（手机），sm: 起恢复左右两栏；justify-between 只在
      // 两栏时才有意义，不带 sm: 前缀会破坏纵向布局。
      expect(card.button).toContain("flex-col");
      expect(card.button).toContain("sm:flex-row");
      expect(card.button).toContain("sm:justify-between");
      expect(card.button).not.toContain("justify-between");
      // 时间是 14px 辅助文字；shrink-0 只在两栏时生效，手机上要能让
      // 文案占满卡片宽度。
      expect(card.time).toContain("text-sm");
      expect(card.time).toContain("sm:shrink-0");
      expect(card.time).not.toContain("shrink-0");
    }
    // 未读条目文案前有圆点：手机上时间加 pl-4 与文案左对齐，sm: 起取消。
    expect(cards[0]!.time).toContain("pl-4");
    expect(cards[0]!.time).toContain("sm:pl-0");
    // 已读条目没有圆点，不需要缩进。
    expect(cards[1]!.time).not.toContain("pl-4");
  });

  it("每条通知是 POST 表单：未读带 data-unread，已读不带；页头有未读数", async () => {
    const { Page } = await loadNotifications();
    const html = renderNotificationsPage(Page, {
      lang: "zh-CN",
      rows: [
        { id: "2", text: "工单 job-b 已提交完工凭证。", read: false, createdAt: "12 Jan 2027, 9:00 am" },
        { id: "1", text: "你的工单 job-a 已被抢单。", read: true, createdAt: "11 Jan 2027, 9:00 am" },
      ],
      unread: 1,
      olderHref: null,
      before: null,
    });

    expect(html).toContain("未读：1");
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(2);
    expect(html).toContain('data-unread="true"');
    // 只有未读那条带 data-unread。
    expect(html.match(/data-unread/g)).toHaveLength(1);
    expect(html).toContain('name="id"');
    expect(html).toContain('value="2"');
    expect(html).toContain("工单 job-b 已提交完工凭证。");
  });

  it("没有通知时显示空状态", async () => {
    const { Page } = await loadNotifications();
    const html = renderNotificationsPage(Page, {
      lang: "en",
      rows: [],
      unread: 0,
      olderHref: null,
      before: null,
    });

    expect(html).toContain("No notifications");
    expect(html).toContain("Unread: 0");
  });

  it("olderHref 非空时渲染「更早的通知」链接，为空时不渲染（#655）", async () => {
    const { Page } = await loadNotifications();
    const rows = [
      { id: "2", text: "Your job job-b has been grabbed.", read: false, createdAt: "12 Jan 2027, 9:00 am" },
    ];

    const withLink = renderNotificationsPage(Page, {
      lang: "en",
      rows,
      unread: 1,
      olderHref: "?before=6",
      before: null,
    });
    expect(withLink).toContain("Older notifications");
    expect(withLink).toContain('href="/requester/notifications?before=6"');

    const zhWithLink = renderNotificationsPage(Page, {
      lang: "zh-CN",
      rows,
      unread: 1,
      olderHref: "?before=6",
      before: null,
    });
    expect(zhWithLink).toContain("更早的通知");

    const withoutLink = renderNotificationsPage(Page, {
      lang: "en",
      rows,
      unread: 1,
      olderHref: null,
      before: null,
    });
    expect(withoutLink).not.toContain("Older notifications");
  });

  it("before 有值时每个 Form 带隐藏 before 字段，null 时不带（#994）", async () => {
    const { Page } = await loadNotifications();
    const rows = [
      { id: "2", text: "Your job job-b has been grabbed.", read: false, createdAt: "12 Jan 2027, 9:00 am" },
      { id: "1", text: "New job in Delivery.", read: true, createdAt: "11 Jan 2027, 9:00 am" },
    ];

    const withBefore = renderNotificationsPage(Page, {
      lang: "en",
      rows,
      unread: 1,
      olderHref: "?before=6",
      before: "6",
    });
    expect(
      withBefore.match(/<input type="hidden" name="before"/g),
    ).toHaveLength(2);
    expect(withBefore).toContain('name="before"');
    expect(withBefore).toContain('value="6"');

    const withoutBefore = renderNotificationsPage(Page, {
      lang: "en",
      rows,
      unread: 1,
      olderHref: null,
      before: null,
    });
    expect(withoutBefore).not.toContain('name="before"');
  });

  it("rows 为空且 olderHref 非空（整页坏行，#846）：显示空状态，也渲染「更早的通知」链接", async () => {
    const { Page } = await loadNotifications();
    const html = renderNotificationsPage(Page, {
      lang: "en",
      rows: [],
      unread: 0,
      olderHref: "?before=x",
      before: null,
    });

    expect(html).toContain("No notifications");
    expect(html).toContain("Older notifications");
    expect(html).toContain('href="/requester/notifications?before=x"');
  });
});
