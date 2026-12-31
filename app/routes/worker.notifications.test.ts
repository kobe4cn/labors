// /worker/notifications 的 loader / action 契约（#654，站内通知 4b）：
// loader 未登录 302 到 /login、Requester / Operator 403（页面与 .data
// 请求都测）；列表只按登录用户的 id 查。action：跨站 POST 403 且不动
// 数据；别人的通知 / 不存在的 id / 恶意 id（allMaliciousStrings + 同名
// id 重复 + File）一律 404 且不改任何数据；自己的通知标记已读并按
// 跳转表 redirect（jobAccepted / evidenceRejected →
// Assignment 详情，chatMessage → 直达聊天页 /assignments/:id/chat（#1530），
// newJobAvailable → 直达 /worker/jobs/:jobId（#1534 的决定），
// #1778 的六类新事件按票面跳转表，身份核验结果 → /worker/identity（#2516），
// jobGrabbed / evidenceSubmitted → 回
// 本页）。#655（通知
// 页翻页）：满 20 条且还有更早的时给 olderHref（?before=<第 20 条 id>）；
// 非法游标一律回落第一页。#994：翻页中点没有目标页的通知，302 回本页
// 且保留 before；恶意 / 重复 before 回落不带参数的通知页。与
// requester.notifications.test.ts 同构，mock 夹具复用
// app/test/worker-routes.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FakeNotifier } from "../core/fakes";
import { RecordingTranslator } from "../core/fakes/translation";
import type { NotificationEvent, User } from "../core/ports";
import type { WorkerCredential } from "../core/ports/worker-profile";
import { RELIABILITY_CONFIG } from "../core/reliability";
import { t } from "../i18n";
import type { Route } from "./+types/worker.notifications";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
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
import {
  notificationTexts,
  renderNotificationsPage,
} from "../test/notifications-render";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());
vi.mock("../translate/translator.server", () => workerRouteTranslationModule());

beforeEach(() => {
  resetWorkerRouteState();
});

async function loadNotifications() {
  vi.resetModules();
  const route = await import("./worker.notifications");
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
  url: string = "http://x/worker/notifications",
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
    request: new Request("http://x/worker/notifications", {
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

describe("/worker/notifications loader：角色门禁", () => {
  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    const { loader } = await loadNotifications();

    const caught = await catchThrown(() => loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/worker/notifications"),
    );
  });

  it("Requester 登录：403", async () => {
    const { loader, commitLogin } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() => loader(loaderArgs({ Cookie: cookie })));

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Operator 登录：同样 403", async () => {
    const { loader, commitLogin } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const caught = await catchThrown(() => loader(loaderArgs({ Cookie: cookie })));

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester / Operator 用 .data 请求：同样 403", async () => {
    const { loader, commitLogin } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);

    for (const userId of ["requester-1", "operator-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const args = {
        request: new Request("http://x/worker/notifications.data", {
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

describe("/worker/notifications loader：只看到自己的通知", () => {
  it("两个用户各几条：只返回本人的条目和未读数", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await publish(notifier, "worker-1", {
      kind: "jobAccepted",
      jobId: "job-a",
      assignmentId: "asg-a",
      auto: false,
    });
    await publish(notifier, "worker-1", {
      kind: "newJobAvailable",
      jobId: "job-b",
    });
    await publish(notifier, "requester-1", {
      kind: "jobGrabbed",
      jobId: "job-r",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ id: string; text: string; read: boolean }>;
      unread: number;
    };

    expect(data.rows.map((row) => row.id)).toEqual(["2", "1"]);
    expect(data.unread).toBe(2);
    // worker-1 没设语言偏好：默认英文文案。
    expect(data.rows[0].text).toBe("New job \"job-b\" is available to grab.");
    // 别人的通知（编号）不出现。
    expect(JSON.stringify(data)).not.toContain("job-r");
  });

  it("newJobAvailable / jobAccepted 显示 Job 标题，不出现 jobId（#1052）", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "worker-1", {
      kind: "newJobAvailable",
      jobId: job.id,
    });
    await publish(notifier, "worker-1", {
      kind: "jobAccepted",
      jobId: job.id,
      assignmentId: "asg-a",
      auto: false,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ text: string }>;
    };

    // 新的在前；worker-1 没设语言偏好：默认英文文案。newJobAvailable
    // 带城区（#3314，NOTI-006：城区是 Worker 浏览开放 Job 时可见的
    // 字段，ADR 0019）。
    expect(data.rows[0].text).toBe("Job \"Garden tidy-up\" has been accepted.");
    expect(data.rows[1].text).toBe(
      "New job \"Garden tidy-up\" in Mt Wellington is available to grab.",
    );
    expect(JSON.stringify(data)).not.toContain(job.id);
  });

  // #1184：zh-CN 同样插标题，标题用「」括住（引号在字典模板里）。
  it("newJobAvailable / jobAccepted 显示 Job 标题（zh-CN 用「」括住），不出现 jobId（#1052）", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await workerRouteState.repo!.createUser({
      id: "worker-zh",
      phone: "+64219990002",
      role: "worker",
      lang: "zh-CN",
    });
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "worker-zh", {
      kind: "newJobAvailable",
      jobId: job.id,
    });
    await publish(notifier, "worker-zh", {
      kind: "jobAccepted",
      jobId: job.id,
      assignmentId: "asg-a",
      auto: false,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-zh");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ text: string }>;
    };

    // 新的在前；worker-zh 的语言偏好是 zh-CN。newJobAvailable 带城区
    //（#3314，NOTI-006）。
    expect(data.rows[0].text).toBe("工单「Garden tidy-up」已验收。");
    expect(data.rows[1].text).toBe(
      "Mt Wellington 的新工单「Garden tidy-up」可以抢单。",
    );
    expect(JSON.stringify(data)).not.toContain(job.id);
  });

  // #3314（NOTI-006）：Job 没填地址（suburb 为空）时回落不带城区的
  // 原文案，不出现空的「in 」「的」。
  it("newJobAvailable：Job 没有城区时回落不带城区的文案（#3314）", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await workerRouteState.repo!.saveJob({
      requesterId: "requester-1",
      title: "No suburb job",
      description: { text: "Mow the lawn", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
      category: snapshotOfPreset("general-repair"),
    });
    await publish(notifier, "worker-1", {
      kind: "newJobAvailable",
      jobId: job.id,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ text: string }>;
    };

    // 先钉住文案存在，再断言没有城区片段（否定断言不空过，#1101）。
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0].text).toBe(
      'New job "No suburb job" is available to grab.',
    );
    expect(data.rows[0].text).not.toContain("in  ");
  });

  // #3314（NOTI-006）：getJobSuburbs 抛错（查库失败）时整页回落不带
  // 城区的文案，loader 照常返回，整页只 warn 一条固定文案。
  it("newJobAvailable：getJobSuburbs 抛错时回落不带城区的文案，整页只 warn 一条固定文案（#3314）", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "worker-1", {
      kind: "newJobAvailable",
      jobId: job.id,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const spy = vi
      .spyOn(workerRouteState.repo!, "getJobSuburbs")
      .mockRejectedValue(new Error("db down"));
    try {
      const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
        rows: Array<{ text: string }>;
      };
      expect(data.rows[0].text).toBe(
        "New job \"Garden tidy-up\" is available to grab.",
      );
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toBe(
        "[notifications] 取 Job 城区失败，本页文案回落不带城区",
      );
    } finally {
      warn.mockRestore();
      spy.mockRestore();
    }
  });

  // #3314（NOTI-006）：本页多条新单类通知只调一次 getJobSuburbs（jobId
  // 与 getJobTitles 共用去重结果，不是 N+1）。
  it("本页多条 newJobAvailable / autoGrabbed 只调一次 getJobSuburbs（不是 N+1）（#3314）", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const first = await seedOpenJob(workerRouteState.repo!);
    const second = await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 1,
    });
    await publish(notifier, "worker-1", {
      kind: "newJobAvailable",
      jobId: first.id,
    });
    await publish(notifier, "worker-1", {
      kind: "newJobAvailable",
      jobId: second.id,
    });
    await publish(notifier, "worker-1", {
      kind: "autoGrabbed",
      jobId: first.id,
      assignmentId: "asg-ag",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const spy = vi.spyOn(workerRouteState.repo!, "getJobSuburbs");
    try {
      const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
        rows: Array<{ text: string }>;
      };
      expect(data.rows).toHaveLength(3);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0]).toEqual(
        expect.arrayContaining([first.id, second.id]),
      );
      expect(spy.mock.calls[0][0]).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  // #3314：本页没有新单类通知时不查 getJobSuburbs。
  it("本页没有 newJobAvailable / autoGrabbed 时不查 getJobSuburbs（#3314）", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "worker-1", {
      kind: "jobAccepted",
      jobId: job.id,
      assignmentId: "asg-a",
      auto: false,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const spy = vi.spyOn(workerRouteState.repo!, "getJobSuburbs");
    try {
      await loader(loaderArgs({ Cookie: cookie }));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("evidenceRejected 通知（#1175 打回 4-3）", () => {
  /**
   * 共用 loader 直测（绕过 getLang，写法照 requester.notifications 的
   * textsOf）：先造一个 Job，给 worker-1 发 disputed 两种打回通知，
   * 返回文案（新的在前）。两条的 Assignment id 不同只为不撞 id，文案
   * 只插 Job 标题。
   */
  async function textsOf(
    lang: "en" | "zh-CN",
    seedJob: () => Promise<{ id: string }> = async () =>
      seedOpenJob(workerRouteState.repo!),
  ) {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedJob();
    await publish(notifier, "worker-1", {
      kind: "evidenceRejected",
      jobId: job.id,
      assignmentId: "asg-er-plain",
      disputed: false,
    });
    await publish(notifier, "worker-1", {
      kind: "evidenceRejected",
      jobId: job.id,
      assignmentId: "asg-er-disputed",
      disputed: true,
    });
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/worker/notifications"),
    );
    return data.rows.map((row) => row.text).reverse();
  }

  it("en：插 Job 标题；disputed 时说明已转交运营裁决", async () => {
    expect(await textsOf("en")).toEqual([
      "Completion evidence for job \"Garden tidy-up\" was rejected. Please rework the job.",
      "Completion evidence for job \"Garden tidy-up\" was rejected and opened as a Dispute; an Operator will decide.",
    ]);
  });

  it("zh-CN：插 Job 标题；disputed 时说明已转交运营裁决（Dispute 保留英文）", async () => {
    expect(await textsOf("zh-CN")).toEqual([
      "工单「Garden tidy-up」的完工凭证已打回，请返工后再提交。",
      "工单「Garden tidy-up」的完工凭证已打回并转为 Dispute，由运营裁决。",
    ]);
  });

  it("loader：en 文案插 Job 标题，jobId 不出现（#1052）", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "worker-1", {
      kind: "evidenceRejected",
      jobId: job.id,
      assignmentId: "asg-er",
      disputed: false,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ text: string }>;
    };

    expect(data.rows).toHaveLength(1);
    expect(data.rows[0].text).toBe(
      "Completion evidence for job \"Garden tidy-up\" was rejected. Please rework the job.",
    );
    expect(JSON.stringify(data)).not.toContain(job.id);
  });

  it("标题之外的地址字段不进通知文案（#27 / #1056）", async () => {
    // 一张同时带 address 与 dropoff 的 Job（取值照 requester 通知页的
    // 同类用例），打回通知 disputed 两种各一条，地址特征值不出现。
    const texts = await textsOf("en", async () =>
      seedOpenJob(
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
      ),
    );

    // 空列表会让不含断言白白通过，先钉住就是 2 条。
    expect(texts).toHaveLength(2);
    for (const text of texts) {
      expect(text).toContain("Garden tidy-up");
      // address 与 dropoff 的特征值都不出现（Auckland 不当特征串，
      // 容易在别处误命中）；Job 上没有电话，电话只在 users 表。
      expect(text).not.toContain("+64");
      expect(text).not.toContain("Main Street");
      expect(text).not.toContain("Mt Wellington");
      expect(text).not.toContain("1060");
      expect(text).not.toContain("Ponsonby");
      expect(text).not.toContain("PM-48213");
    }
  });
});

describe("新通知 kind（#1778）：Worker 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面的 evidenceRejected textsOf）：造一个
   * 真实 Job（标题 "Garden tidy-up"），发 Worker 收的四类事件、布尔值
   * 两种取值各一条，另发一条 jobId 不存在的 disputeOpened 验证回落
   * 编号，再发一条带 jobId 的 chatMessage（#1785：标题文案与别的通知
   * 一致）。返回文案（新的在前 → reverse 后按 publish 顺序）。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "worker-1", {
      kind: "variationResponded",
      jobId: job.id,
      assignmentId: "asg-var-ok",
      approved: true,
    });
    await publish(notifier, "worker-1", {
      kind: "variationResponded",
      jobId: job.id,
      assignmentId: "asg-var-no",
      approved: false,
    });
    await publish(notifier, "worker-1", {
      kind: "disputeOpened",
      jobId: job.id,
      assignmentId: "asg-do",
    });
    await publish(notifier, "worker-1", {
      kind: "disputeResolved",
      jobId: job.id,
      assignmentId: "asg-dr",
    });
    await publish(notifier, "worker-1", {
      kind: "credentialReviewed",
      credentialId: "cred-ok",
      verified: true,
    });
    await publish(notifier, "worker-1", {
      kind: "credentialReviewed",
      credentialId: "cred-no",
      verified: false,
    });
    // jobId 在库里不存在：文案回落编号（#1052），页面不 500。
    await publish(notifier, "worker-1", {
      kind: "disputeOpened",
      jobId: "job-gone",
      assignmentId: "asg-gone",
    });
    // #1785：chatMessage 自 #1809 起带 jobId，带标题的文案与别的通知一致。
    await publish(notifier, "worker-1", {
      kind: "chatMessage",
      jobId: job.id,
      assignmentId: "asg-chat",
    });
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/worker/notifications"),
    );
    return { texts: data.rows.map((row) => row.text).reverse(), jobId: job.id };
  }

  it("en：逐条完整文案，带 Job 标题、取不到回落编号", async () => {
    const { texts, jobId } = await textsOf("en");
    expect(texts).toEqual([
      'The Variation for job "Garden tidy-up" was approved.',
      'The Variation for job "Garden tidy-up" was rejected.',
      'A Dispute has been opened for job "Garden tidy-up"; an Operator will decide.',
      'The Dispute for job "Garden tidy-up" has been resolved.',
      "Your Credential has been verified.",
      "Your Credential was rejected. Please update it and submit it again.",
      // 取不到标题：回落编号
      'A Dispute has been opened for job "job-gone"; an Operator will decide.',
      'New chat message on job "Garden tidy-up".',
    ]);
    // 文案里是标题，jobId 不出现。
    for (const text of texts) {
      expect(text).not.toContain(jobId);
    }
  });

  it("zh-CN：逐条完整文案（Variation / Dispute / Credential 保留英文），带 Job 标题、取不到回落编号", async () => {
    const { texts, jobId } = await textsOf("zh-CN");
    expect(texts).toEqual([
      "工单「Garden tidy-up」的 Variation 已批准。",
      "工单「Garden tidy-up」的 Variation 已拒绝。",
      "工单「Garden tidy-up」已开 Dispute，由运营裁决。",
      "工单「Garden tidy-up」的 Dispute 已裁决完毕。",
      "你的 Credential 已通过核验。",
      "你的 Credential 已被驳回，请更新后重新提交。",
      "工单「job-gone」已开 Dispute，由运营裁决。",
      "工单「Garden tidy-up」有新的聊天消息。",
    ]);
    for (const text of texts) {
      expect(text).not.toContain(jobId);
      // 全部文案不带电话、地址、金额（#27 红线）。
      expect(text).not.toContain("+64");
      expect(text).not.toContain("Main Street");
      expect(text).not.toContain("$");
    }
  });

  it("credentialReviewed 的完整文案即全部内容：不带类型名、执照号和照片（#1778）", async () => {
    const { texts } = await textsOf("en");
    const credentialTexts = texts.filter((text) => text.includes("Credential"));
    expect(credentialTexts).toEqual([
      "Your Credential has been verified.",
      "Your Credential was rejected. Please update it and submit it again.",
    ]);
  });
});

describe("Credential 驳回通知文案带驳回理由（#3034 1/2）：Worker 一侧的双语文案", () => {
  /**
   * 造一条已驳回、带理由的 Credential（写法照 operator.credentials.test.ts
   * 的 credential 夹具：fake 不查 user / 类型存在性）。先 createWorkerCredential
   * 落一条 pending，再 reviewCredential 驳回——理由走审核写入，与命令层
   * 同一形状；overrides 用来改 workerId（造别人的 Credential）。
   */
  async function seedRejectedCredential(
    id: string,
    reason: string,
    overrides: Partial<WorkerCredential> = {},
  ): Promise<void> {
    const repo = workerRouteState.repo!;
    await repo.createWorkerCredential({
      id,
      workerId: "worker-1",
      typeId: "electrician",
      licenceNumber: "EL-123456",
      photoRef: `photo-${id}`,
      status: "pending",
      submittedAt: new Date("2026-12-01T05:00:00Z"),
      ...overrides,
    });
    const reviewed = await repo.reviewCredential(id, {
      status: "rejected",
      reason,
      reviewedBy: "operator-1",
      reviewedAt: new Date("2026-12-02T05:00:00Z"),
    });
    if (!reviewed.ok) {
      throw new Error(`seedRejectedCredential: ${reviewed.reason}`);
    }
  }

  /** publish 一条被驳回的 credentialReviewed 通知。 */
  async function publishRejection(
    notifier: FakeNotifier,
    credentialId: string,
  ): Promise<void> {
    await publish(notifier, "worker-1", {
      kind: "credentialReviewed",
      credentialId,
      verified: false,
    });
  }

  /**
   * 共用 loader 直测（写法照上面 #1778 describe 的 textsOf）：调
   * loadNotificationsPage，返回文案（新的在前 → reverse 后按 publish
   * 顺序）。
   */
  async function textsOf(lang: "en" | "zh-CN"): Promise<string[]> {
    return (await rowsOf(lang)).map((row) => row.text).reverse();
  }

  /** 共用 loader 直测的完整行（新的在前，不 reverse）：断言 original
   * 与翻译调用用（#3536）。 */
  async function rowsOf(
    lang: "en" | "zh-CN",
  ): Promise<Array<{ id: string; text: string; original?: string }>> {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/worker/notifications"),
    );
    return data.rows;
  }

  it("en：查到理由的驳回通知把理由插进文案", async () => {
    vi.resetModules();
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    await seedRejectedCredential(
      "cred-rej-1",
      "执照照片模糊，请重拍后重新上传",
    );
    await publishRejection(notifier, "cred-rej-1");
    // 加翻译 mock（#3536）后：中文理由、en 阅读者会先机翻再插值，
    // RecordingTranslator 的假译文是「[en] 原文」。
    expect(await textsOf("en")).toEqual([
      "Your Credential was rejected: [en] 执照照片模糊，请重拍后重新上传. Please update it and resubmit.",
    ]);
  });

  it("zh-CN：查到理由的驳回通知把理由插进文案", async () => {
    vi.resetModules();
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    await seedRejectedCredential(
      "cred-rej-2",
      "执照照片模糊，请重拍后重新上传",
    );
    await publishRejection(notifier, "cred-rej-2");
    expect(await textsOf("zh-CN")).toEqual([
      "你的 Credential 已被驳回，理由：执照照片模糊，请重拍后重新上传。请更新后重新提交。",
    ]);
  });

  // #3314：理由末尾自带句末标点时不再另补句号，不与文案模板的句尾
  // 重复（#3648 拆 4：标点原样保留，不去掉也不替换；三种末尾标点，
  // 中英各断言完整文本，都不能出现「。。」「..」「.。」）。
  it("理由以「。」/「.」/「。。」结尾时，中英文案都不出现重复标点（#3314）", async () => {
    vi.resetModules();
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    await seedRejectedCredential(
      "cred-rej-period",
      "执照照片模糊，请重拍后重新上传。",
    );
    await seedRejectedCredential("cred-rej-dot", "照片模糊.");
    await seedRejectedCredential("cred-rej-double", "照片模糊。。");
    await publishRejection(notifier, "cred-rej-period");
    await publishRejection(notifier, "cred-rej-dot");
    await publishRejection(notifier, "cred-rej-double");
    // en 部分走机翻（#3536）：译文原样插值（假译文保留原文标点），同
    // 样不出现重复标点；zh-CN 部分同语言不翻译，插的是原文。
    expect(await textsOf("en")).toEqual([
      "Your Credential was rejected: [en] 执照照片模糊，请重拍后重新上传。 Please update it and resubmit.",
      "Your Credential was rejected: [en] 照片模糊. Please update it and resubmit.",
      "Your Credential was rejected: [en] 照片模糊。。 Please update it and resubmit.",
    ]);
    expect(await textsOf("zh-CN")).toEqual([
      "你的 Credential 已被驳回，理由：执照照片模糊，请重拍后重新上传。请更新后重新提交。",
      "你的 Credential 已被驳回，理由：照片模糊.请更新后重新提交。",
      "你的 Credential 已被驳回，理由：照片模糊。。请更新后重新提交。",
    ]);
  });

  // #3648 拆 4：理由不改原文句末标点。zh-CN Worker 收到英文理由（无
  // 译文——翻译上游失败回落原文）：句末的 "." 原样保留，不换成「。」，
  // 后面也不再补「。」。末尾没有标点的理由照旧补模板语言的句号（上面
  // zh-CN 用例补「。」、en 用例补「.」已覆盖）。
  it("zh-CN：英文理由没有译文时原样插入，句末的 . 不换成「。」也不再补「。」（#3648 拆 4）", async () => {
    vi.resetModules();
    const { getServerNotifier } = await import("../core/marketplace.server");
    workerRouteState.translation.translator = {
      translate: async () => {
        throw new Error("boom");
      },
    };
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const notifier = getServerNotifier() as FakeNotifier;
    const reason = "Gas fitting licence has expired.";
    await seedRejectedCredential("cred-rej-en", reason);
    await publishRejection(notifier, "cred-rej-en");
    try {
      const rows = await rowsOf("zh-CN");
      expect(rows).toHaveLength(1);
      expect(rows[0]!.text).toBe(
        "你的 Credential 已被驳回，理由：Gas fitting licence has expired.请更新后重新提交。",
      );
      // 无译文回落：行不带 original（与 #3536 同口径），恰好一行固定
      // 错误日志。
      expect(rows[0]!.original).toBeUndefined();
      expect(err.mock.calls).toEqual([["内容翻译失败，显示原文（Error）"]]);
    } finally {
      err.mockRestore();
    }
  });

  it("理由超过 140 个码点：按码点截断加 …，不切坏代理对", async () => {
    vi.resetModules();
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    // 141 个非 BMP 码点（每个占 2 个 UTF-16 码元）：按 UTF-16 码元截断
    // 会切出半个代理对、长度也不对，按码点截断应完整保留 140 个字符。
    const reason = "𠀋".repeat(141);
    await seedRejectedCredential("cred-rej-long", reason);
    await publishRejection(notifier, "cred-rej-long");
    // 141 个码点全是汉字，判成中文、先整条机翻（#3536）再按码点截断：
    // 截断的是整条译文（含假译文的「[en] 」前缀，4 个码点），140 个
    // 码点 = 前缀 + 135 个「𠀋」+ …，不切坏代理对。
    expect(await textsOf("en")).toEqual([
      `Your Credential was rejected: [en] ${"𠀋".repeat(135)}…. Please update it and resubmit.`,
    ]);
  });

  it("查不到理由（credentialId 不存在 / 不属于本人）：中英文都回落原文案，页面不报错", async () => {
    vi.resetModules();
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    // 别人的 Credential：listWorkerCredentials 只按 worker-1 查，worker-2
    // 的行不会进理由 Map，文案回落原文案。
    await seedRejectedCredential("cred-other", "别人的理由", {
      workerId: "worker-2",
    });
    await publishRejection(notifier, "cred-gone");
    await publishRejection(notifier, "cred-other");
    expect(await textsOf("en")).toEqual([
      "Your Credential was rejected. Please update it and submit it again.",
      "Your Credential was rejected. Please update it and submit it again.",
    ]);
    expect(await textsOf("zh-CN")).toEqual([
      "你的 Credential 已被驳回，请更新后重新提交。",
      "你的 Credential 已被驳回，请更新后重新提交。",
    ]);
  });

  it("listWorkerCredentials 抛错（查库失败）：中英文都回落原文案，loader 照常返回，整页只 warn 一条固定文案", async () => {
    vi.resetModules();
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    // 一页两条驳回通知：查询失败时也只 warn 一条（整页一次，不是每条
    // 通知一条）。
    await publishRejection(notifier, "cred-rej-a");
    await publishRejection(notifier, "cred-rej-b");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const spy = vi
      .spyOn(workerRouteState.repo!, "listWorkerCredentials")
      .mockRejectedValue(new Error("db down"));
    try {
      expect(await textsOf("en")).toEqual([
        "Your Credential was rejected. Please update it and submit it again.",
        "Your Credential was rejected. Please update it and submit it again.",
      ]);
      expect(await textsOf("zh-CN")).toEqual([
        "你的 Credential 已被驳回，请更新后重新提交。",
        "你的 Credential 已被驳回，请更新后重新提交。",
      ]);
      // 每次 loader 调用 warn 一条（整页一次，不是每条通知一条）。断言
      // 放在 mockRestore 之前：restore 会清掉调用记录。
      expect(warn).toHaveBeenCalledTimes(2);
      // 完整固定文案：不带 credentialId、错误文本和理由（理由是用户内容，
      // 不进日志）。
      expect(warn.mock.calls[0]?.[0]).toBe(
        "[notifications] 取 Credential 驳回理由失败，本页文案回落原文案",
      );
      expect(warn.mock.calls[1]?.[0]).toBe(
        "[notifications] 取 Credential 驳回理由失败，本页文案回落原文案",
      );
    } finally {
      warn.mockRestore();
      spy.mockRestore();
    }
  });

  it("本页多条驳回通知只调一次 listWorkerCredentials（不是 N+1）", async () => {
    vi.resetModules();
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    await seedRejectedCredential("cred-r1", "理由一");
    await seedRejectedCredential("cred-r2", "理由二");
    await publishRejection(notifier, "cred-r1");
    await publishRejection(notifier, "cred-r2");
    const spy = vi.spyOn(workerRouteState.repo!, "listWorkerCredentials");
    try {
      expect(await textsOf("en")).toEqual([
        "Your Credential was rejected: [en] 理由一. Please update it and resubmit.",
        "Your Credential was rejected: [en] 理由二. Please update it and resubmit.",
      ]);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("本页没有被驳回的 Credential 通知（verified: true / 其他 kind）时不查 listWorkerCredentials", async () => {
    vi.resetModules();
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    await publish(notifier, "worker-1", {
      kind: "credentialReviewed",
      credentialId: "cred-ok",
      verified: true,
    });
    const spy = vi.spyOn(workerRouteState.repo!, "listWorkerCredentials");
    try {
      expect(await textsOf("en")).toEqual([
        "Your Credential has been verified.",
      ]);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  // #3536：理由按阅读者语言机翻。en 读中文理由：正文插译文（截断与
  // 句尾口径与原文一致，#3648 拆 4），行带 original（未截断的完整原文）。
  it("中文理由、en 阅读者：正文插英文译文，行带未截断的完整原文（original）", async () => {
    vi.resetModules();
    const { getServerNotifier } = await import("../core/marketplace.server");
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const notifier = getServerNotifier() as FakeNotifier;
    const reason = "执照照片模糊，请重拍后重新上传。";
    await seedRejectedCredential("cred-mt-1", reason);
    await publishRejection(notifier, "cred-mt-1");
    const rows = await rowsOf("en");
    expect(rows).toHaveLength(1);
    // RecordingTranslator 的假译文是「[en] 原文」；译文末尾的「。」
    // 原样保留（#3648 拆 4），不再另补「.」。original 是未截断的完整
    // 原文。
    expect(rows[0]!.text).toBe(
      "Your Credential was rejected: [en] 执照照片模糊，请重拍后重新上传。 Please update it and resubmit.",
    );
    expect(rows[0]!.original).toBe(reason);
    // 送去翻译的是完整原文（不去标点、不截断），与「我的」页共用缓存。
    expect(translator.calls).toEqual([{ text: reason, toLang: "en" }]);
  });

  it("中文理由、zh-CN 阅读者：同语言不翻译，正文不变、行不带 original，Translator 与缓存都不调", async () => {
    vi.resetModules();
    const { getServerNotifier } = await import("../core/marketplace.server");
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const notifier = getServerNotifier() as FakeNotifier;
    await seedRejectedCredential("cred-mt-2", "执照照片模糊，请重拍后重新上传");
    await publishRejection(notifier, "cred-mt-2");
    const rows = await rowsOf("zh-CN");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.text).toBe(
      "你的 Credential 已被驳回，理由：执照照片模糊，请重拍后重新上传。请更新后重新提交。",
    );
    expect(rows[0]!.original).toBeUndefined();
    // 同语言连 Translator 都不调，缓存也一次不查。
    expect(translator.calls).toHaveLength(0);
    expect(workerRouteState.translation.cache!.getManyCalls).toBe(0);
  });

  it("翻译上游失败：loader 照常返回、正文插原文、行不带 original，恰好记一行固定错误日志", async () => {
    vi.resetModules();
    const { getServerNotifier } = await import("../core/marketplace.server");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    workerRouteState.translation.translator = {
      translate: async () => {
        throw new Error("boom");
      },
    };
    const notifier = getServerNotifier() as FakeNotifier;
    const reason = "执照照片模糊，请重拍后重新上传";
    await seedRejectedCredential("cred-mt-3", reason);
    await publishRejection(notifier, "cred-mt-3");
    try {
      const rows = await rowsOf("en");
      expect(rows).toHaveLength(1);
      expect(rows[0]!.text).toBe(
        "Your Credential was rejected: 执照照片模糊，请重拍后重新上传. Please update it and resubmit.",
      );
      expect(rows[0]!.original).toBeUndefined();
      // 一次失败恰好一行固定日志，不带理由正文（理由是用户内容）。
      expect(err.mock.calls).toEqual([["内容翻译失败，显示原文（Error）"]]);
    } finally {
      err.mockRestore();
    }
  });

  it("一页同时有中文驳回理由与中文 Ban 理由：合成一次批量翻译（缓存 getMany 1 次，Translator 收到 2 条完整原文）", async () => {
    vi.resetModules();
    const { getServerNotifier } = await import("../core/marketplace.server");
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const notifier = getServerNotifier() as FakeNotifier;
    const rejectReason = "执照照片模糊，请重拍后重新上传";
    const banReason = "多次接单后无故缺席";
    await seedRejectedCredential("cred-mt-batch", rejectReason);
    // Ban 通知要库里真有这个 Worker（写法照 Ban 期限理由 describe）。
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: banReason,
      expiresAt: null,
      at: new Date("2026-12-29T00:00:00Z"),
    });
    await publishRejection(notifier, "cred-mt-batch");
    await publish(notifier, "worker-1", { kind: "workerBanned" });
    const rows = await rowsOf("en");
    // 两条正文都换成译文，original 各带完整原文（新的在前：先 Ban 后
    // 驳回）。
    expect(rows.map((row) => row.text)).toEqual([
      "The platform has paused you from grabbing new jobs until it lifts the pause. Reason: [en] 多次接单后无故缺席.",
      "Your Credential was rejected: [en] 执照照片模糊，请重拍后重新上传. Please update it and resubmit.",
    ]);
    expect(rows.map((row) => row.original)).toEqual([banReason, rejectReason]);
    // 整页的理由合成一批：缓存 getMany 1 次（不是每条通知一次），缺
    // 译文逐条串行调 Translator，收到的是两条完整原文。
    expect(workerRouteState.translation.cache!.getManyCalls).toBe(1);
    expect(translator.calls.map((call) => call.text).sort()).toEqual(
      [rejectReason, banReason].sort(),
    );
  });
});

describe("通知条目的机器翻译标记与查看原文（#3536）：页面渲染", () => {
  const REASON = "执照照片模糊，请重拍后重新上传";
  const TRANSLATED_ROW_TEXT = `Your Credential was rejected: [en] ${REASON}. Please update it and resubmit.`;

  it("正文用了译文的条目：条目下有「Machine translated」标记，「Show original」展开区里是完整原文", async () => {
    const { Page } = await loadNotifications();
    const html = renderNotificationsPage("/worker/notifications", Page, {
      lang: "en",
      rows: [
        {
          id: "1",
          text: TRANSLATED_ROW_TEXT,
          original: REASON,
          read: false,
          createdAt: "2027/1/12 09:00",
        },
      ],
      unread: 1,
      olderHref: null,
      before: null,
    });
    // 正文按元素恰好一条（先钉住存在且唯一，下面的断言才不空过）。
    expect(notificationTexts(html)).toEqual([TRANSLATED_ROW_TEXT]);
    // 标记是条目层级独立的 span，不在正文 <span class="min-w-0"> 里
    // （notificationTexts 靠它抓正文，新节点不能撞它的选择器）。
    expect(
      html.match(
        /<span class="text-xs text-muted-foreground">Machine translated<\/span>/,
      ),
    ).not.toBeNull();
    // details / summary / 原文按元素断言，恰好一组。
    const details = [
      ...html.matchAll(
        /<details><summary class="min-h-11[^"]*">([^<]*)<\/summary><p class="mt-1[^"]*">([^<]*)<\/p><\/details>/g,
      ),
    ];
    expect(details).toHaveLength(1);
    expect(details[0]![1]).toBe(t("en", "common.translation.showOriginal"));
    // 展开区里是未截断的完整原文。
    expect(details[0]![2]).toBe(REASON);
  });

  it("同语言的条目（没有 original）：正文照旧，没有标记与展开区", async () => {
    const { Page } = await loadNotifications();
    const rowText = "你的 Credential 已被驳回，理由：执照照片模糊，请重拍后重新上传。请更新后重新提交。";
    const html = renderNotificationsPage("/worker/notifications", Page, {
      lang: "zh-CN",
      rows: [
        {
          id: "1",
          text: rowText,
          read: false,
          createdAt: "2027/1/12 09:00",
        },
      ],
      unread: 1,
      olderHref: null,
      before: null,
    });
    expect(notificationTexts(html)).toEqual([rowText]);
    // 正文存在（上面 toEqual），这里的否定断言不是空过：没有 details、
    // 没有「机器翻译」标记。
    expect(html).not.toContain("<details>");
    expect(html).not.toContain(
      t("zh-CN", "common.translation.machineTranslated"),
    );
  });
});

describe("自动抢单通知（#1951）：Worker 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 #1778 describe 的 textsOf）：造一张
   * 默认种子的 Job（标题 "Garden tidy-up"，价 12000 分、地址
   * Mt Wellington），发 autoGrabbed 与 autoGrabPaused 各一条，返回文案
   * （新的在前 → reverse 后按 publish 顺序）与 jobId。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "worker-1", {
      kind: "autoGrabbed",
      jobId: job.id,
      assignmentId: "asg-ag",
    });
    await publish(notifier, "worker-1", { kind: "autoGrabPaused" });
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/worker/notifications"),
    );
    return { texts: data.rows.map((row) => row.text).reverse(), jobId: job.id };
  }

  it("en：逐条完整文案，autoGrabbed 带 Job 标题与城区（#3314）", async () => {
    const { texts } = await textsOf("en");
    expect(texts).toEqual([
      'Your Auto-Grab Rule grabbed job "Garden tidy-up" in Mt Wellington for you.',
      "Your Auto-Grab Rule has been paused because your Reliability fell below the threshold. It takes effect again automatically once your Reliability recovers.",
    ]);
  });

  it("zh-CN：逐条完整文案（Auto-Grab Rule / Reliability 保留英文），autoGrabbed 带 Job 标题与城区（#3314）", async () => {
    const { texts } = await textsOf("zh-CN");
    expect(texts).toEqual([
      "你的 Auto-Grab Rule 已为你抢到 Mt Wellington 的工单「Garden tidy-up」。",
      "你的 Auto-Grab Rule 已暂停：Reliability 低于门槛。Reliability 回到门槛后会自动恢复生效。",
    ]);
  });

  it("autoGrabPaused 与其余文案不含地址、价格、电话这类业务数据（#27 红线）", async () => {
    const { texts, jobId } = await textsOf("en");
    // 空列表会让不含断言白白通过：先钉住两条都在、autoGrabbed 显示标题。
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain("Garden tidy-up");
    // autoGrabPaused 不带业务数据：连 Job 标题与城区也不出现。
    expect(texts[1]).not.toContain("Garden tidy-up");
    expect(texts[1]).not.toContain("Mt Wellington");
    for (const text of texts) {
      expect(text).not.toContain(jobId);
      expect(text).not.toContain("+64");
      expect(text).not.toContain("Main Street");
      expect(text).not.toContain("1060");
      expect(text).not.toContain("$");
    }
  });
});

describe("Ban 通知（#2011）：Worker 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 #1951 describe 的 textsOf）：发
   * workerBanned 与 workerUnbanned 各一条，返回文案（新的在前 →
   * reverse 后按 publish 顺序）。两个事件都不带业务数据，不需要造 Job。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    await publish(notifier, "worker-1", { kind: "workerBanned" });
    await publish(notifier, "worker-1", { kind: "workerUnbanned" });
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/worker/notifications"),
    );
    return { texts: data.rows.map((row) => row.text).reverse() };
  }

  it("en：逐条完整文案", async () => {
    const { texts } = await textsOf("en");
    // workerBanned 渲染时库里没有生效中的 Ban（只发了事件、没下 Ban），
    // 按设计回落 #2011 的旧文案；#3314 的带理由文案见下面专用的 describe。
    expect(texts).toEqual([
      "The platform has paused you from grabbing new jobs. Open to see the reason and end date.",
      "You can grab new jobs again. The platform has lifted the pause.",
    ]);
  });

  it("zh-CN：逐条完整文案（Grab → 抢单）", async () => {
    const { texts } = await textsOf("zh-CN");
    expect(texts).toEqual([
      "平台已暂停你抢新单，点开查看理由和到期时间。",
      "平台已解除暂停，你可以重新抢单。",
    ]);
  });

  it("两种文案都不含理由、日期、电话、地址这类业务数据（#27 红线）", async () => {
    const { texts } = await textsOf("en");
    // 空列表会让不含断言白白通过：先钉住两条都在。
    expect(texts).toHaveLength(2);
    for (const text of texts) {
      expect(text).not.toContain("+64");
      expect(text).not.toContain("Main Street");
      expect(text).not.toContain("Mt Wellington");
      expect(text).not.toContain("Repeated no-shows");
      expect(text).not.toContain("2026");
      expect(text).not.toContain("$");
    }
  });
});

describe("Ban 通知带期限与理由（#3314、#3396）：Worker 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 #2011 describe 的 textsOf）：先用
   * repo.banWorker 给 worker-1 造一个真实的 Ban（理由与到期日来自
   * Ban 事件，渲染时 listWorkerBanEvents 读回），再发一条 workerBanned
   * 通知，返回文案（新的在前 → reverse 后按 publish 顺序）。expiresAt
   * 传 null 表示不设到期（持续到平台解除）。
   */
  async function textsOf(
    lang: "en" | "zh-CN",
    expiresAt: Date | null,
    reason = "Repeated no-shows",
  ) {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    // banWorker 要库里真有这个 Worker（还有下 Ban 的 operator-1）。
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason,
      expiresAt,
      at: new Date("2026-12-29T00:00:00Z"),
    });
    await publish(notifier, "worker-1", { kind: "workerBanned" });
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/worker/notifications"),
    );
    return data.rows.map((row) => row.text).reverse();
  }

  it("en：有到期日时文案含到期日与理由（#3314）", async () => {
    // 到期日写最后生效的奥克兰本地日（22:00Z 即 NZ 2 月 2 日 11:00，含当天，
    // 与「我的」页 Ban 区块同口径），期望值
    // 用同一个函数拼出，测试钉住 {date} 占位符插的是 Ban 的到期时刻。
    const expiresAt = new Date("2099-02-01T22:00:00Z");
    expect(await textsOf("en", expiresAt)).toEqual([
      `The platform has paused you from grabbing new jobs until 2 Feb 2099 (inclusive). Reason: Repeated no-shows. You can grab again automatically after that date; see Me for details.`,
    ]);
  });

  it("zh-CN：有到期日时文案含到期日与理由（#3314）", async () => {
    const expiresAt = new Date("2099-02-01T22:00:00Z");
    expect(await textsOf("zh-CN", expiresAt)).toEqual([
      // 英文理由对 zh-CN 阅读者走机翻（#3536）：RecordingTranslator 的
      // 假译文是「[zh-CN] 原文」。
      `平台已暂停你抢新单，到 2099年2月2日（含当天）为止。理由：[zh-CN] Repeated no-shows。到期后会自动恢复，详情见「我的」页。`,
    ]);
  });

  it("en：不设到期时文案写明持续到平台解除（#3314）", async () => {
    expect(await textsOf("en", null)).toEqual([
      "The platform has paused you from grabbing new jobs until it lifts the pause. Reason: Repeated no-shows.",
    ]);
  });

  it("zh-CN：不设到期时文案写明持续到平台解除（#3314）", async () => {
    expect(await textsOf("zh-CN", null)).toEqual([
      "平台已暂停你抢新单，直到平台解除。理由：[zh-CN] Repeated no-shows。",
    ]);
  });

  // #3648 拆 4：理由句末的 "." 原样保留（不去掉、不替换），末尾不再
  // 另补句号，不与模板的句尾重复（#3314）。
  it("en：理由末尾自带句号时原样保留，不与模板的句号重复（#3648 拆 4）", async () => {
    expect(await textsOf("en", null, "Repeated no-shows.")).toEqual([
      "The platform has paused you from grabbing new jobs until it lifts the pause. Reason: Repeated no-shows.",
    ]);
  });

  // #3648 拆 4：英文理由（句末带 "."）对 zh-CN 阅读者走机翻（#3536，
  // RecordingTranslator 假译文是「[zh-CN] 原文」）——译文末尾的 "."
  // 原样保留，不换成「。」、后面也不再补「。」；两条模板（有到期日 /
  // 无到期日）同样按新规则。
  it("zh-CN：英文理由带句末 . 时原样保留，有到期日的文案不出现「.。」（#3648 拆 4）", async () => {
    const expiresAt = new Date("2099-02-01T22:00:00Z");
    expect(await textsOf("zh-CN", expiresAt, "Repeated no-shows.")).toEqual([
      `平台已暂停你抢新单，到 2099年2月2日（含当天）为止。理由：[zh-CN] Repeated no-shows.到期后会自动恢复，详情见「我的」页。`,
    ]);
  });

  it("zh-CN：英文理由带句末 . 时原样保留，无到期日的文案不出现「.。」（#3648 拆 4）", async () => {
    expect(await textsOf("zh-CN", null, "Repeated no-shows.")).toEqual([
      "平台已暂停你抢新单，直到平台解除。理由：[zh-CN] Repeated no-shows.",
    ]);
  });

  // #3536：中文 Ban 理由、en 阅读者——正文插英文译文，行带完整原文。
  it("中文理由、en 阅读者：正文插英文译文，行带未截断的完整原文（original）", async () => {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const notifier = getServerNotifier() as FakeNotifier;
    const reason = "多次接单后无故缺席";
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason,
      expiresAt: null,
      at: new Date("2026-12-29T00:00:00Z"),
    });
    await publish(notifier, "worker-1", { kind: "workerBanned" });
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      "en",
      new URL("http://x/worker/notifications"),
    );
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]!.text).toBe(
      "The platform has paused you from grabbing new jobs until it lifts the pause. Reason: [en] 多次接单后无故缺席.",
    );
    // original 是未去标点、未截断的完整原文；送去翻译的也是完整原文。
    expect(data.rows[0]!.original).toBe(reason);
    expect(translator.calls).toEqual([{ text: reason, toLang: "en" }]);
  });

  // 查不到生效中的 Ban（已解除 / 已到期 / 未 Ban / 查询失败）回落
  // 原文案（#2011 的旧文案要能单独看懂），理由与日期都不出现。
  it("已解除后回落原文案，不出现理由（#3314）", async () => {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Repeated no-shows",
      expiresAt: new Date("2099-02-01T22:00:00Z"),
      at: new Date("2026-12-29T00:00:00Z"),
    });
    await workerRouteState.repo!.unbanWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Resolved",
      at: new Date("2026-12-29T01:00:00Z"),
    });
    await publish(notifier, "worker-1", { kind: "workerBanned" });
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      "en",
      new URL("http://x/worker/notifications"),
    );
    expect(data.rows.map((row) => row.text)).toEqual([
      "The platform has paused you from grabbing new jobs. Open to see the reason and end date.",
    ]);
  });

  /**
   * 依次下若干次 Ban，每次之后各发一条 workerBanned 通知（#3396）：
   * 每条通知的 createdAt 改成对应那次 Ban 的 at + 1 分钟（FakeNotifier
   * 的 publish 用真实墙钟，不这样改两条通知都会对到时间最近的一次）。
   * beforeBan 在第 index 次 Ban 之前调用（造中间的解除等事件用）。
   * 返回文案（新的在前 → reverse 后按 publish 顺序）。
   */
  async function textsOfBans(
    lang: "en" | "zh-CN",
    bans: Array<{ reason: string; expiresAt: Date | null; at: Date }>,
    beforeBan?: (index: number) => Promise<void>,
  ): Promise<string[]> {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    await seedWorkerRouteUsers(workerRouteState.repo!);
    for (const [index, ban] of bans.entries()) {
      await beforeBan?.(index);
      await workerRouteState.repo!.banWorker({
        workerId: "worker-1",
        operatorId: "operator-1",
        reason: ban.reason,
        expiresAt: ban.expiresAt,
        at: ban.at,
      });
      await publish(notifier, "worker-1", { kind: "workerBanned" });
      notifier.items[notifier.items.length - 1].createdAt = new Date(
        ban.at.getTime() + 60_000,
      );
    }
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/worker/notifications"),
    );
    return data.rows.map((row) => row.text).reverse();
  }

  // #3396：同一工人的两次 Ban，理由与到期日各不相同。第一次 Ban 带到期
  // 日且早于第二次（banWorker 拒绝对生效中的工人再 Ban，两次 Ban 必须
  // 先后不重叠）。
  const BAN_1 = {
    reason: "Repeated no-shows",
    expiresAt: new Date("2026-12-29T01:00:00Z"),
    at: new Date("2026-12-29T00:00:00Z"),
  };
  const BAN_2 = {
    reason: "Third strike",
    expiresAt: null,
    at: new Date("2026-12-29T02:00:00Z"),
  };

  it("先后两次 Ban（en）：两条通知各显示对应那次的理由与到期日（#3396）", async () => {
    expect(await textsOfBans("en", [BAN_1, BAN_2])).toEqual([
      "The platform has paused you from grabbing new jobs until 29 Dec 2026 (inclusive). Reason: Repeated no-shows. You can grab again automatically after that date; see Me for details.",
      "The platform has paused you from grabbing new jobs until it lifts the pause. Reason: Third strike.",
    ]);
  });

  it("先后两次 Ban（zh-CN）：两条通知各显示对应那次的理由与到期日（#3396）", async () => {
    // 第一次 Ban 已到期：它的历史通知仍显示当时的到期日与理由（不
    // 回落原文案、也不显示第二次的理由）。
    expect(await textsOfBans("zh-CN", [BAN_1, BAN_2])).toEqual([
      "平台已暂停你抢新单，到 2026年12月29日（含当天）为止。理由：[zh-CN] Repeated no-shows。到期后会自动恢复，详情见「我的」页。",
      "平台已暂停你抢新单，直到平台解除。理由：[zh-CN] Third strike。",
    ]);
  });

  it("第一次 Ban 解除后再 Ban：第一条通知仍显示当时那次（en）（#3396）", async () => {
    // 解除时第一次 Ban 还没到期：unban 之后旧通知要照样显示当时那次。
    const BAN_1_UNTIL_LIFT = {
      ...BAN_1,
      expiresAt: new Date("2099-02-01T22:00:00Z"),
    };
    expect(
      await textsOfBans("en", [BAN_1_UNTIL_LIFT, BAN_2], async (index) => {
        if (index === 1) {
          await workerRouteState.repo!.unbanWorker({
            workerId: "worker-1",
            operatorId: "operator-1",
            reason: "Resolved",
            at: new Date("2026-12-29T01:00:00Z"),
          });
        }
      }),
    ).toEqual([
      "The platform has paused you from grabbing new jobs until 2 Feb 2099 (inclusive). Reason: Repeated no-shows. You can grab again automatically after that date; see Me for details.",
      "The platform has paused you from grabbing new jobs until it lifts the pause. Reason: Third strike.",
    ]);
  });

  it("对不上 Ban 记录的通知（Ban 事件的 at 晚于通知）回落原文案（#3396）", async () => {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 通知先发（createdAt 固定在 Ban 之前）：即便这次 Ban 当前生效中
    //（#3314 的旧行为按当前 Ban 补全，会把理由插进这条更早的通知），
    // 按时间对不上就是对不上，回落原文案。
    await publish(notifier, "worker-1", { kind: "workerBanned" });
    notifier.items[notifier.items.length - 1].createdAt = new Date(
      "2026-12-29T01:00:00Z",
    );
    await workerRouteState.repo!.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Repeated no-shows",
      expiresAt: new Date("2099-02-01T22:00:00Z"),
      at: new Date("2099-01-01T00:00:00Z"),
    });
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      "en",
      new URL("http://x/worker/notifications"),
    );
    expect(data.rows.map((row) => row.text)).toEqual([
      "The platform has paused you from grabbing new jobs. Open to see the reason and end date.",
    ]);
  });

  it("listWorkerBanEvents 抛错（查询失败）时回落原文案，整页只 warn 一条固定文案（#3314、#3396）", async () => {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    await publish(notifier, "worker-1", { kind: "workerBanned" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const spy = vi
      .spyOn(workerRouteState.repo!, "listWorkerBanEvents")
      .mockRejectedValue(new Error("db down"));
    const activeBanSpy = vi.spyOn(workerRouteState.repo!, "activeBanFor");
    try {
      const user: User = {
        id: "worker-1",
        phone: "+64210000002",
        role: "worker",
        sessionVersion: 0,
        createdAt: new Date(),
      };
      const data = await loadNotificationsPage(
        user,
        "en",
        new URL("http://x/worker/notifications"),
      );
      expect(data.rows.map((row) => row.text)).toEqual([
        "The platform has paused you from grabbing new jobs. Open to see the reason and end date.",
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toBe(
        "[notifications] 取 Ban 期限与理由失败，本页文案回落原文案",
      );
      expect(spy).toHaveBeenCalledTimes(1);
      // #3396 后不再按当前生效中的 Ban 补全：activeBanFor 不应再被调用。
      expect(activeBanSpy).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      spy.mockRestore();
      activeBanSpy.mockRestore();
    }
  });

  it("本页多条 workerBanned 只调一次 listWorkerBanEvents（不是 N+1），且只查本人（#3314、#3396）", async () => {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Repeated no-shows",
      expiresAt: new Date("2099-02-01T22:00:00Z"),
      at: new Date("2026-12-29T00:00:00Z"),
    });
    await publish(notifier, "worker-1", { kind: "workerBanned" });
    await publish(notifier, "worker-1", { kind: "workerBanned" });
    const spy = vi.spyOn(workerRouteState.repo!, "listWorkerBanEvents");
    const activeBanSpy = vi.spyOn(workerRouteState.repo!, "activeBanFor");
    try {
      const user: User = {
        id: "worker-1",
        phone: "+64210000002",
        role: "worker",
        sessionVersion: 0,
        createdAt: new Date(),
      };
      const data = await loadNotificationsPage(
        user,
        "en",
        new URL("http://x/worker/notifications"),
      );
      expect(data.rows).toHaveLength(2);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith("worker-1");
      expect(activeBanSpy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      activeBanSpy.mockRestore();
    }
  });

  it("本页没有 workerBanned 时不查 listWorkerBanEvents（#3314、#3396）", async () => {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    await publish(notifier, "worker-1", { kind: "workerUnbanned" });
    const spy = vi.spyOn(workerRouteState.repo!, "listWorkerBanEvents");
    const activeBanSpy = vi.spyOn(workerRouteState.repo!, "activeBanFor");
    try {
      const user: User = {
        id: "worker-1",
        phone: "+64210000002",
        role: "worker",
        sessionVersion: 0,
        createdAt: new Date(),
      };
      await loadNotificationsPage(
        user,
        "en",
        new URL("http://x/worker/notifications"),
      );
      expect(spy).not.toHaveBeenCalled();
      expect(activeBanSpy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      activeBanSpy.mockRestore();
    }
  });
});

describe("身份核验通知（#2516）：Worker 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 Ban describe 的 textsOf）：发一条
   * 通过、一条驳回，返回文案（新的在前 → reverse 后按 publish 顺序）。
   * 事件只带 verificationId 与 verified，文案里两者都不出现，不需要
   * 造 Job。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    await publish(notifier, "worker-1", {
      kind: "identityVerificationReviewed",
      verificationId: "idv-ok",
      verified: true,
    });
    await publish(notifier, "worker-1", {
      kind: "identityVerificationReviewed",
      verificationId: "idv-no",
      verified: false,
    });
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/worker/notifications"),
    );
    return { texts: data.rows.map((row) => row.text).reverse() };
  }

  it("en：逐条完整文案", async () => {
    const { texts } = await textsOf("en");
    expect(texts).toEqual([
      "Your identity verification has been approved.",
      "Your identity verification was rejected. See the reason and submit again.",
    ]);
  });

  it("zh-CN：逐条完整文案", async () => {
    const { texts } = await textsOf("zh-CN");
    expect(texts).toEqual([
      "你的身份核验已通过。",
      "你的身份核验已被驳回，请查看理由后重新提交。",
    ]);
  });

  it("两种文案都不含驳回理由、verificationId 这类业务数据（#27 红线）", async () => {
    const { texts } = await textsOf("en");
    // 空列表会让不含断言白白通过：先钉住两条都在。
    expect(texts).toHaveLength(2);
    for (const text of texts) {
      expect(text).not.toContain("idv-");
      expect(text).not.toContain("blurry");
      expect(text).not.toContain("+64");
    }
  });

  it("页面组件：通过与驳回两条通知的文案按元素各渲染一次（#1101、#2516）", async () => {
    const { Page } = await loadNotifications();
    const html = renderNotificationsPage("/worker/notifications", Page, {
      lang: "zh-CN",
      rows: [
        {
          id: "2",
          text: "你的身份核验已被驳回，请查看理由后重新提交。",
          read: false,
          createdAt: "2027/1/12 09:00",
        },
        {
          id: "1",
          text: "你的身份核验已通过。",
          read: true,
          createdAt: "2027/1/11 09:00",
        },
      ],
      unread: 1,
      olderHref: null,
      before: null,
    });

    // 按元素（<li> 里的文案 span）取出，恰好两条；每条文案各出现一次
    //（先钉住存在且唯一，漏渲染或重复渲染都会变红）。
    const texts = notificationTexts(html);
    expect(texts).toHaveLength(2);
    expect(
      texts.filter((t) => t === "你的身份核验已通过。"),
    ).toHaveLength(1);
    expect(
      texts.filter((t) => t === "你的身份核验已被驳回，请查看理由后重新提交。"),
    ).toHaveLength(1);
  });
});

describe("工作权利到期通知（#2752）：Worker 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 #2516 describe 的 textsOf）：发一条
   * 到期提醒，返回文案。事件只带签证到期日，文案里不出现签证号码、
   * 证件信息一类的业务数据（#27 的红线，契约测试的 stripped 用例
   * 守住不落库），不需要造 Job。日期固定 2027-03-12（新西兰当地日）。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    await publish(notifier, "worker-1", {
      kind: "workRightsExpired",
      visaExpiresOn: "2027-03-12",
    });
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/worker/notifications"),
    );
    return { texts: data.rows.map((row) => row.text).reverse() };
  }

  it("en：整句文案含按语言格式化的到期日与重新提交提示", async () => {
    const { texts } = await textsOf("en");
    expect(texts).toEqual([
      "Your work rights expired on 12 Mar 2027. Please resubmit your visa details to keep grabbing jobs.",
    ]);
    // 有到期日的通知不含金额（#3314，AC2）。
    expect(texts[0]).not.toContain("NZ$");
    expect(texts[0]).not.toContain("$");
  });

  it("zh-CN：整句文案含按语言格式化的到期日与重新提交提示", async () => {
    const { texts } = await textsOf("zh-CN");
    expect(texts).toEqual([
      "你的工作权利已于 2027年3月12日 到期，请重新提交签证信息后再抢单。",
    ]);
    // 有到期日的通知不含金额（#3314，AC2）。
    expect(texts[0]).not.toContain("NZ$");
    expect(texts[0]).not.toContain("$");
  });

  it("页面组件：文案按元素渲染恰好一次（#1101、#2752）", async () => {
    const { Page } = await loadNotifications();
    const html = renderNotificationsPage("/worker/notifications", Page, {
      lang: "zh-CN",
      rows: [
        {
          id: "1",
          text: "你的工作权利已于 2027年3月12日 到期，请重新提交签证信息后再抢单。",
          read: false,
          createdAt: "2027/1/12 09:00",
        },
      ],
      unread: 1,
      olderHref: null,
      before: null,
    });

    // 按元素（<li> 里的文案 span）取出，恰好一条；先钉住存在且唯一，
    // 漏渲染或重复渲染都会变红。
    const texts = notificationTexts(html);
    expect(texts).toHaveLength(1);
    expect(texts).toEqual([
      "你的工作权利已于 2027年3月12日 到期，请重新提交签证信息后再抢单。",
    ]);
  });
});

describe("收入已转账通知（#2900）：Worker 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 #2752 describe 的 textsOf）：发一条
   * 转账通知，返回文案。事件只带批次行 id，文案里不出现 payoutLineId、
   * 金额、银行账号、流水号（#27 的红线，ADR 0015，契约测试的 stripped
   * 用例守住不落库），不需要造 Job。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    await publish(notifier, "worker-1", {
      kind: "payoutTransferred",
      payoutLineId: "payout-line-1",
    });
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/worker/notifications"),
    );
    return { texts: data.rows.map((row) => row.text).reverse() };
  }

  it("en：整句文案含到账提示", async () => {
    const { texts } = await textsOf("en");
    expect(texts).toEqual([
      "One of your earnings has been transferred to your bank account and usually arrives within 1–2 days.",
    ]);
  });

  it("zh-CN：整句文案含到账提示", async () => {
    const { texts } = await textsOf("zh-CN");
    expect(texts).toEqual(["你的一笔收入已转账到银行账户，通常 1～2 天到账。"]);
  });

  it("页面组件：文案按元素渲染恰好一次，文案与地址都不含 payoutLineId（#1101、#2900）", async () => {
    const { Page } = await loadNotifications();
    const html = renderNotificationsPage("/worker/notifications", Page, {
      lang: "zh-CN",
      rows: [
        {
          id: "1",
          text: "你的一笔收入已转账到银行账户，通常 1～2 天到账。",
          read: false,
          createdAt: "2027/1/12 09:00",
        },
      ],
      unread: 1,
      olderHref: null,
      before: null,
    });

    // 按元素（<li> 里的文案 span）取出，恰好一条；先钉住存在且唯一，
    // 漏渲染或重复渲染都会变红。
    const texts = notificationTexts(html);
    expect(texts).toHaveLength(1);
    expect(texts).toEqual(["你的一笔收入已转账到银行账户，通常 1～2 天到账。"]);
    // 整页 HTML 里也不出现批次行 id（#27 红线）。
    expect(html).not.toContain("payout-line-1");
  });
});

describe("打款失败通知（#2919）：Worker 一侧的双语文案与跳转", () => {
  /**
   * 共用 loader 直测（写法照上面 #2900 describe 的 textsOf）：发一条
   * 打款失败通知（金额 12345 分 = NZ$123.45），返回文案。金额插进句中
   * （#27 红线的例外，票面明确要求），批次行 id 不出现在文案里。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    await publish(notifier, "worker-1", {
      kind: "payoutFailed",
      payoutLineId: "payout-line-2",
      amount: 12345,
    });
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/worker/notifications"),
    );
    return { texts: data.rows.map((row) => row.text).reverse() };
  }

  it("en：整句文案含 NZ$ 金额", async () => {
    const { texts } = await textsOf("en");
    expect(texts).toEqual([
      "A payout of NZ$123.45 to you didn't go through. Please check your bank account details in payout settings; we'll retry once they're confirmed.",
    ]);
  });

  it("zh-CN：整句文案含 NZ$ 金额", async () => {
    const { texts } = await textsOf("zh-CN");
    expect(texts).toEqual([
      "你有一笔 NZ$123.45 的打款未成功，请到收款设置检查银行账户信息，核对后平台会重新打款。",
    ]);
  });

  it("页面组件：文案按元素渲染恰好一次，文案与地址都不含 payoutLineId（#1101、#2919）", async () => {
    const { Page } = await loadNotifications();
    const html = renderNotificationsPage("/worker/notifications", Page, {
      lang: "zh-CN",
      rows: [
        {
          id: "1",
          text: "你有一笔 NZ$123.45 的打款未成功，请到收款设置检查银行账户信息，核对后平台会重新打款。",
          read: false,
          createdAt: "2027/1/12 09:00",
        },
      ],
      unread: 1,
      olderHref: null,
      before: null,
    });

    // 按元素（<li> 里的文案 span）取出，恰好一条；先钉住存在且唯一，
    // 漏渲染或重复渲染都会变红。
    const texts = notificationTexts(html);
    expect(texts).toHaveLength(1);
    expect(texts).toEqual([
      "你有一笔 NZ$123.45 的打款未成功，请到收款设置检查银行账户信息，核对后平台会重新打款。",
    ]);
    // 整页 HTML 里也不出现批次行 id（ADR 0015，金额在文案里是例外）。
    expect(html).not.toContain("payout-line-2");
  });

  it("payoutFailed：302 到 /worker/me#bank-account，仍标记已读（#2919）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "payoutFailed",
      payoutLineId: "payout-line-2",
      amount: 12345,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/me#bank-account");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });
});

describe("No-show 通知（#2612）：Worker 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 #1951 describe 的 textsOf）：造一张
   * 默认种子的 Job（标题 "Garden tidy-up"），发 assignmentNoShowWorker
   * 一条、jobId 不存在的一条（回落编号）。扣分数取自
   * RELIABILITY_CONFIG.deductions.noShow，期望值用该常量拼，改了配置
   * 而文案写死数字时会变红。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "worker-1", {
      kind: "assignmentNoShowWorker",
      jobId: job.id,
      assignmentId: "asg-ns",
    });
    await publish(notifier, "worker-1", {
      kind: "assignmentNoShowWorker",
      jobId: "job-gone",
      assignmentId: "asg-ns-gone",
    });
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/worker/notifications"),
    );
    return data.rows.map((row) => row.text).reverse();
  }

  it("扣分数就是 RELIABILITY_CONFIG.deductions.noShow（40）", () => {
    expect(RELIABILITY_CONFIG.deductions.noShow).toBe(40);
  });

  it("en：完整文案带 Job 标题与扣分数，标题取不到时回落 Job 编号", async () => {
    const points = RELIABILITY_CONFIG.deductions.noShow;
    expect(await textsOf("en")).toEqual([
      `You were marked as a No-show on job "Garden tidy-up". ${points} points were deducted from your Reliability.`,
      `You were marked as a No-show on job "job-gone". ${points} points were deducted from your Reliability.`,
    ]);
  });

  it("zh-CN：完整文案带 Job 标题与扣分数（No-show / Reliability 保留英文）", async () => {
    const points = RELIABILITY_CONFIG.deductions.noShow;
    expect(await textsOf("zh-CN")).toEqual([
      `你在工单「Garden tidy-up」上被判定 No-show，Reliability 扣 ${points} 分。`,
      `你在工单「job-gone」上被判定 No-show，Reliability 扣 ${points} 分。`,
    ]);
  });
});

describe("No-show 申诉裁定通知（#2732）：Worker 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 #2612 describe 的 textsOf）：造一张
   * 默认种子的 Job（标题 "Garden tidy-up"），发 noShowAppealResolved
   * 两条（overturned true / false 各一条，同一 Job）。每条文案恰好出现
   * 一次、两条互不相同（先钉住存在且唯一，漏渲染或重复渲染都会变红）。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "worker-1", {
      kind: "noShowAppealResolved",
      jobId: job.id,
      assignmentId: "asg-nsa",
      overturned: true,
    });
    await publish(notifier, "worker-1", {
      kind: "noShowAppealResolved",
      jobId: job.id,
      assignmentId: "asg-nsb",
      overturned: false,
    });
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/worker/notifications"),
    );
    return data.rows.map((row) => row.text).reverse();
  }

  it("en：overturned true / false 各显示对应文案，各出现一次", async () => {
    const texts = await textsOf("en");
    expect(texts).toHaveLength(2);
    expect(
      texts.filter((t) => t === 'Your No-show appeal for job "Garden tidy-up" was accepted; the deducted Reliability has been restored.'),
    ).toHaveLength(1);
    expect(
      texts.filter((t) => t === 'Your No-show appeal for job "Garden tidy-up" was rejected; the No-show stands.'),
    ).toHaveLength(1);
  });

  it("zh-CN：overturned true / false 各显示对应文案（No-show / Reliability 保留英文）", async () => {
    const texts = await textsOf("zh-CN");
    expect(texts).toHaveLength(2);
    expect(
      texts.filter((t) => t === "你的 No-show 申诉成立，扣掉的 Reliability 已恢复（工单「Garden tidy-up」）。"),
    ).toHaveLength(1);
    expect(
      texts.filter((t) => t === "你的 No-show 申诉未成立，No-show 维持（工单「Garden tidy-up」）。"),
    ).toHaveLength(1);
  });
});

describe("Warranty Claim 通知（#2850）：Worker 一侧的双语文案", () => {
  /**
   * 共用 loader 直测（写法照上面 #2612 describe 的 textsOf）：造一张
   * 默认种子的 Job（标题 "Garden tidy-up"），发 warrantyClaimRaised、
   * warrantyClaimClosed 各两条（一条 jobId 不存在，回落编号）。
   * warrantyClaimClosed 发 assignedRepair 两种取值，文案相同
   * （布尔值只影响跳转目标），一并覆盖。
   */
  async function textsOf(lang: "en" | "zh-CN") {
    vi.resetModules();
    const { loadNotificationsPage } = await import(
      "../notifications/notifications-page.server"
    );
    const { getServerNotifier } = await import("../core/marketplace.server");
    const notifier = getServerNotifier() as FakeNotifier;
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, "worker-1", {
      kind: "warrantyClaimRaised",
      jobId: job.id,
      assignmentId: "asg-wc1",
      claimId: "claim-wc1",
    });
    await publish(notifier, "worker-1", {
      kind: "warrantyClaimRaised",
      jobId: "job-gone",
      assignmentId: "asg-wc2",
      claimId: "claim-wc2",
    });
    await publish(notifier, "worker-1", {
      kind: "warrantyClaimClosed",
      jobId: job.id,
      assignmentId: "asg-wc3",
      claimId: "claim-wc3",
      assignedRepair: false,
    });
    await publish(notifier, "worker-1", {
      kind: "warrantyClaimClosed",
      jobId: "job-gone",
      assignmentId: "asg-wc4",
      claimId: "claim-wc4",
      assignedRepair: true,
    });
    const user: User = {
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: 0,
      createdAt: new Date(),
    };
    const data = await loadNotificationsPage(
      user,
      lang,
      new URL("http://x/worker/notifications"),
    );
    return data.rows.map((row) => row.text).reverse();
  }

  it("en：完整文案带 Job 标题，标题取不到时回落 Job 编号", async () => {
    expect(await textsOf("en")).toEqual([
      'A warranty claim has been raised for job "Garden tidy-up". Please review it.',
      'A warranty claim has been raised for job "job-gone". Please review it.',
      'The repair for job "Garden tidy-up" is confirmed done and the warranty claim is closed.',
      'The repair for job "job-gone" is confirmed done and the warranty claim is closed.',
    ]);
  });

  it("zh-CN：完整文案带 Job 标题（Warranty Claim 照 GLOSSARY 译「返修申请」）", async () => {
    expect(await textsOf("zh-CN")).toEqual([
      "工单「Garden tidy-up」有一张返修申请待你处理。",
      "工单「job-gone」有一张返修申请待你处理。",
      "工单「Garden tidy-up」的返修已确认完成，返修申请已关闭。",
      "工单「job-gone」的返修已确认完成，返修申请已关闭。",
    ]);
  });
});

describe("/worker/notifications loader：翻页（before 游标，#655）", () => {
  /** 给 worker-1 造 count 条通知，返回按发布顺序的 id 数组。 */
  async function seedNotifications(notifier: FakeNotifier, count: number) {
    const ids: string[] = [];
    for (let i = 1; i <= count; i += 1) {
      ids.push(
        await publish(notifier, "worker-1", {
          kind: "newJobAvailable",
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
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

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
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = (await loader(
      loaderArgs({ Cookie: cookie }, "http://x/worker/notifications?before=6"),
    )) as {
      rows: Array<{ id: string }>;
      olderHref: string | null;
      unread: number;
    };

    expect(data.rows.map((row) => row.id)).toEqual(["5", "4", "3", "2", "1"]);
    expect(data.olderHref).toBeNull();
    expect(data.unread).toBe(25);
  });

  it("正好 20 条：第一页不显示「更早的通知」链接", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedNotifications(notifier, 20);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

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
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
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
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const listPageFor = vi.spyOn(notifier, "listPageFor");

      const data = (await loader(
        loaderArgs(
          { Cookie: cookie },
          `http://x/worker/notifications?before=${encodeURIComponent(value)}`,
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
      // 非法游标必须在碰库之前回落：PG 里含 \0 的串会抛编码错误变
      // 500，before 必须是 undefined。
      expect(listPageFor).toHaveBeenCalledTimes(1);
      expect(listPageFor).toHaveBeenCalledWith("worker-1", {
        limit: 20,
        before: undefined,
      });
    },
  );

  it("before 重复出现两次（同一个合法值）：回落第一页", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedNotifications(notifier, 25);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const listPageFor = vi.spyOn(notifier, "listPageFor");

    const data = (await loader(
      loaderArgs(
        { Cookie: cookie },
        "http://x/worker/notifications?before=6&before=6",
      ),
    )) as {
      rows: Array<{ id: string }>;
      olderHref: string | null;
    };

    expect(data.rows.map((row) => row.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => String(25 - i)),
    );
    expect(data.olderHref).toBe("?before=6");
    expect(listPageFor).toHaveBeenCalledWith("worker-1", {
      limit: 20,
      before: undefined,
    });
  });

  it("before 是别人的通知 id 或不存在的 id：回落第一页，不泄露别人的通知", async () => {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedNotifications(notifier, 25);
    // 第 26 条是 requester-1 的：id 形状合法但只能当本人的游标用。
    await publish(notifier, "requester-1", {
      kind: "jobGrabbed",
      jobId: "job-r",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const before of ["26", "999999"]) {
      const data = (await loader(
        loaderArgs(
          { Cookie: cookie },
          `http://x/worker/notifications?before=${before}`,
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
      expect(JSON.stringify(data)).not.toContain("job-r");
    }
  });
});

describe("/worker/notifications action：门禁与归属检查", () => {
  it("跨站 POST（外站 Origin）：抛出 403，不标记已读（#226）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "jobAccepted",
      jobId: "job-a",
      assignmentId: "asg-a",
      auto: false,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 403 是 throw 给 ErrorBoundary 的（#226），不是 return。
    const caught = await catchThrown(() =>
      action(
        actionArgs(idForm(mine), { Cookie: cookie, Origin: "https://evil.example" }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await notifier.unreadCount("worker-1")).toBe(1);
  });

  it("Requester 登录：403 且不标记已读", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "chatMessage",
      assignmentId: "asg-a",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      action(actionArgs(idForm(mine), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await notifier.unreadCount("worker-1")).toBe(1);
  });

  it("别人的通知：404，对方那条仍未读", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const theirs = await publish(notifier, "requester-1", {
      kind: "jobGrabbed",
      jobId: "job-r",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      action(actionArgs(idForm(theirs), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await notifier.unreadCount("requester-1")).toBe(1);
  });

  it("不存在的 id：404", async () => {
    const { action, commitLogin } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      action(actionArgs(idForm("no-such-id"), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  it.each(allMaliciousStrings)("恶意 id（%s）：404 且不改数据", async ({ value }) => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 自己有一条未读：证明挡下的是 id 校验，不是「没有通知」。
    await publish(notifier, "worker-1", {
      kind: "chatMessage",
      assignmentId: "asg-a",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 非法 id 必须在碰库之前挡掉（isPlausibleId）：PG 版拿到含 \0 的
    // 串会抛错变 500，所以 findFor / markRead 一次都不能被调用。
    const findFor = vi.spyOn(notifier, "findFor");
    const markRead = vi.spyOn(notifier, "markRead");
    const caught = await catchThrown(() =>
      action(actionArgs(idForm(value), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await notifier.unreadCount("worker-1")).toBe(1);
    expect(findFor).not.toHaveBeenCalled();
    expect(markRead).not.toHaveBeenCalled();
  });

  it("同名 id 追加两次（数组形态）：404 且不改数据", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "chatMessage",
      assignmentId: "asg-a",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = new FormData();
    fd.append("id", mine);
    fd.append("id", mine);

    const caught = await catchThrown(() =>
      action(actionArgs(fd, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await notifier.unreadCount("worker-1")).toBe(1);
  });

  it("File 值的 id：404 且不改数据", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await publish(notifier, "worker-1", {
      kind: "chatMessage",
      assignmentId: "asg-a",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      action(
        actionArgs(idForm(new File(["x"], "oops.txt")), { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await notifier.unreadCount("worker-1")).toBe(1);
  });
});

describe("/worker/notifications action：标记已读并跳转", () => {
  it("jobAccepted：标记已读，302 到 /worker/assignments/:assignmentId", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "jobAccepted",
      jobId: "job-a",
      assignmentId: "asg-a",
      auto: true,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/assignments/asg-a");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("evidenceRejected：302 到 /worker/assignments/:assignmentId，标记已读（#1175）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "evidenceRejected",
      jobId: "job-a",
      assignmentId: "asg-er",
      disputed: true,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/assignments/asg-er");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("chatMessage：302 直达聊天页 /assignments/:assignmentId/chat（#1530）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "chatMessage",
      assignmentId: "asg-b",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.headers.get("Location")).toBe("/assignments/asg-b/chat");
  });

  it("jobGrabbed / evidenceSubmitted（Worker 没有目的地）：302 回本通知页，仍标记已读", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const grabbed = await publish(notifier, "worker-1", {
      kind: "jobGrabbed",
      jobId: "job-c",
    });
    const submitted = await publish(notifier, "worker-1", {
      kind: "evidenceSubmitted",
      jobId: "job-e",
      assignmentId: "asg-e",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const id of [grabbed, submitted]) {
      const result = await action(actionArgs(idForm(id), { Cookie: cookie }));
      expect(result.headers.get("Location")).toBe("/worker/notifications");
    }
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("newJobAvailable：302 直达 /worker/jobs/:jobId，仍标记已读（#1534 决定，父票 AC6）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const pushed = await publish(notifier, "worker-1", {
      kind: "newJobAvailable",
      jobId: "job-d",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(pushed), { Cookie: cookie }));

    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/jobs/job-d");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  // #1778 的六类新事件里 Worker 收的四类：按票面跳转表 302。
  it("variationResponded：302 到 /worker/assignments/:assignmentId，仍标记已读（#1778）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "variationResponded",
      jobId: "job-v",
      assignmentId: "asg-var",
      approved: false,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/assignments/asg-var");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("disputeOpened：302 到 /worker/assignments/:assignmentId（#1778）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "disputeOpened",
      jobId: "job-do",
      assignmentId: "asg-do",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/assignments/asg-do");
  });

  it("disputeResolved：302 到 /worker/assignments/:assignmentId（#1778）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "disputeResolved",
      jobId: "job-dr",
      assignmentId: "asg-dr",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/assignments/asg-dr");
  });

  it("credentialReviewed：302 到 /worker/credentials#cred-<credentialId>，仍标记已读（#3034）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "credentialReviewed",
      credentialId: "cred-1",
      verified: true,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe(
      "/worker/credentials#cred-cred-1",
    );
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("identityVerificationReviewed：302 到 /worker/identity，仍标记已读（#2516）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "identityVerificationReviewed",
      verificationId: "idv-1",
      verified: false,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/identity");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("workRightsExpired：302 到 /worker/identity，仍标记已读（#2752）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "workRightsExpired",
      visaExpiresOn: "2027-03-12",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/identity");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("payoutTransferred：302 到 /worker/earnings，仍标记已读（#2900）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "payoutTransferred",
      payoutLineId: "payout-line-1",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/earnings");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("autoGrabbed：302 到 /worker/assignments/:assignmentId，仍标记已读（#1951）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "autoGrabbed",
      jobId: "job-ag",
      assignmentId: "asg-ag",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/assignments/asg-ag");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("assignmentNoShowWorker：302 到 /worker/assignments/:assignmentId，仍标记已读（#2612）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "assignmentNoShowWorker",
      jobId: "job-ns",
      assignmentId: "asg-ns",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/assignments/asg-ns");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("noShowAppealResolved：302 到 /worker/assignments/:assignmentId，仍标记已读（#2732）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "noShowAppealResolved",
      jobId: "job-nsa",
      assignmentId: "asg-nsa",
      overturned: true,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/assignments/asg-nsa");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("autoGrabPaused：302 到 /worker/me/auto-grab，仍标记已读（#1951）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "autoGrabPaused",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/me/auto-grab");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("workerBanned：302 到 /worker/me#ban，仍标记已读（#2011）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "workerBanned",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/me#ban");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("workerUnbanned：302 到 /worker/me，仍标记已读（#2011）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "workerUnbanned",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/me");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("warrantyClaimRaised：302 到 /worker/assignments/:assignmentId，仍标记已读（#2850）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "warrantyClaimRaised",
      jobId: "job-wcr",
      assignmentId: "asg-wcr",
      claimId: "claim-wcr",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/assignments/asg-wcr");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("warrantyClaimClosed assignedRepair=false：302 到 /worker/assignments/:assignmentId，仍标记已读（#2850）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "warrantyClaimClosed",
      jobId: "job-wcc",
      assignmentId: "asg-wcc",
      claimId: "claim-wcc",
      assignedRepair: false,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/assignments/asg-wcc");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("warrantyClaimClosed assignedRepair=true：302 到 /worker/warranty-repairs/:claimId（另派返修），仍标记已读（#2850）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "warrantyClaimClosed",
      jobId: "job-wcc2",
      assignmentId: "asg-wcc2",
      claimId: "claim-wcc2",
      assignedRepair: true,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe(
      "/worker/warranty-repairs/claim-wcc2",
    );
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });

  it("paymentVerificationRequired（#1449）：Worker 一侧没有目的地，302 回本通知页，仍标记已读", async () => {
    const { loader, action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "paymentVerificationRequired",
      jobId: job.id,
      orgId: "org-pv",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // Worker 通知页照常渲染这条（文案与 Requester 页共用，插 Job 标题）。
    const data = (await loader(loaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ id: string; text: string; read: boolean }>;
      unread: number;
    };
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]).toMatchObject({
      id: mine,
      text: 'Payment for job "Garden tidy-up" needs verification and the job was not published. Re-add your card under Payment method, then republish the job.',
      read: false,
    });

    // 付款方式页只对该 Organization 的管理员开放：Worker 点它不跳过去。
    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));
    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/worker/notifications");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });
});

describe("/worker/notifications action：翻页中点通知回本页保留 before（#994）", () => {
  it("jobGrabbed：表单带 before 时 302 严格回 ?before=<值>，不带时回不带参数的通知页", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "jobGrabbed",
      jobId: "job-c",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      actionArgs(idBeforeForm(mine, "6"), { Cookie: cookie }),
    );
    expect(result.headers.get("Location")).toBe(
      "/worker/notifications?before=6",
    );
    expect(await notifier.unreadCount("worker-1")).toBe(0);

    // 没有目标页的另一条（newJobAvailable 现在直达 Job 详情，#1534）：
    // 不带 before 时 302 回不带参数的通知页。
    const plain = await publish(notifier, "worker-1", {
      kind: "evidenceSubmitted",
      jobId: "job-d",
      assignmentId: "asg-d",
    });
    const plainResult = await action(
      actionArgs(idForm(plain), { Cookie: cookie }),
    );
    expect(plainResult.headers.get("Location")).toBe("/worker/notifications");
  });

  it("有目标页的通知（chatMessage）：带 before 也不拼，302 仍直达聊天页", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "chatMessage",
      assignmentId: "asg-b",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      actionArgs(idBeforeForm(mine, "6"), { Cookie: cookie }),
    );

    expect(result.headers.get("Location")).toBe("/assignments/asg-b/chat");
  });

  /**
   * 恶意 before 的共同断言：302 回不带参数的通知页（Location 严格相等，
   * 值不会被 encodeURIComponent 后拼进去），已读标记照常生效——before
   * 只决定跳回哪，不影响 action 的副作用语义。
   */
  async function expectMaliciousBeforeFallsBack(value: string): Promise<void> {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "jobGrabbed",
      jobId: "job-c",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      actionArgs(idBeforeForm(mine, value), { Cookie: cookie }),
    );

    expect(result.headers.get("Location")).toBe("/worker/notifications");
    expect(await notifier.unreadCount("worker-1")).toBe(0);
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
    const mine = await publish(notifier, "worker-1", {
      kind: "jobGrabbed",
      jobId: "job-c",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = idBeforeForm(mine, "6");
    fd.append("before", "6");

    const result = await action(actionArgs(fd, { Cookie: cookie }));

    expect(result.headers.get("Location")).toBe("/worker/notifications");
  });
});

describe("发单方取消已被抢的单的通知（#3026，R5-05）：Worker 一侧的双语文案与跳转", () => {
  /**
   * 共用 loader 直测（写法照上面 #2752 describe 的 textsOf）：给 Worker
   * 发一条 jobCancelledByRequester，按登录语言取整句文案。文案插 Job
   * 标题（#1052 的 getJobTitles 复用）；金额不进事件也不进文案（#27 的
   * 红线），callOutPaid 只决定有没有「已计入收入」那一句。
   */
  async function textsOf(
    callOutPaid: boolean,
    lang: "en" | "zh-CN",
  ): Promise<{ texts: string[]; jobId: string }> {
    const { loader, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const userId = lang === "zh-CN" ? "worker-zh-3026" : "worker-1";
    if (lang === "zh-CN") {
      await workerRouteState.repo!.createUser({
        id: "worker-zh-3026",
        phone: "+64219990326",
        role: "worker",
        lang: "zh-CN",
      });
    }
    const job = await seedOpenJob(workerRouteState.repo!);
    await publish(notifier, userId, {
      kind: "jobCancelledByRequester",
      jobId: job.id,
      assignmentId: "asg-cancelled-3026",
      callOutPaid,
    });
    const cookie = await commitLogin(new Request("http://x/"), userId);

    const data = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as unknown as { rows: Array<{ text: string }> };

    return { texts: data.rows.map((row) => row.text), jobId: job.id };
  }

  it("en·签到后取消（callOutPaid=true）：取消句 + Call-out 已计入收入句，插标题不出现 jobId（#3026）", async () => {
    const { texts, jobId } = await textsOf(true, "en");
    expect(texts).toEqual([
      'Job "Garden tidy-up" has been cancelled by the requester. Your Call-out Fee has been credited to your earnings.',
    ]);
    expect(texts.join("\n")).not.toContain(jobId);
    // 金额不进文案（#27 红线）
    expect(texts.join("\n")).not.toContain("NZ$");
  });

  it("en·Grab 后未签到取消（callOutPaid=false）：只有取消句，没有 Call-out 那一句（#3026）", async () => {
    const { texts } = await textsOf(false, "en");
    // 先钉住整句存在，否定断言才不会空过（#1101）
    expect(texts).toEqual([
      'Job "Garden tidy-up" has been cancelled by the requester.',
    ]);
    expect(texts[0]).not.toContain("Call-out Fee");
    expect(texts[0]).not.toContain("credited to your earnings");
  });

  it("zh-CN·签到后取消：取消句 + Call-out Fee 已计入收入，标题用「」括住（#3026）", async () => {
    const { texts, jobId } = await textsOf(true, "zh-CN");
    expect(texts).toEqual([
      "工单「Garden tidy-up」已被发单方取消，Call-out Fee 已计入收入。",
    ]);
    expect(texts.join("\n")).not.toContain(jobId);
  });

  it("zh-CN·Grab 后未签到取消：只有取消句（#3026）", async () => {
    const { texts } = await textsOf(false, "zh-CN");
    expect(texts).toEqual(["工单「Garden tidy-up」已被发单方取消。"]);
    expect(texts[0]).not.toContain("Call-out Fee");
    expect(texts[0]).not.toContain("已计入收入");
  });

  it("action：标记已读，302 到 /worker/assignments/:assignmentId（#3026）", async () => {
    const { action, commitLogin, notifier } = await loadNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const mine = await publish(notifier, "worker-1", {
      kind: "jobCancelledByRequester",
      jobId: "job-a",
      assignmentId: "asg-cancelled-3026",
      callOutPaid: true,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(actionArgs(idForm(mine), { Cookie: cookie }));

    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe(
      "/worker/assignments/asg-cancelled-3026",
    );
    expect(await notifier.unreadCount("worker-1")).toBe(0);
  });
});
