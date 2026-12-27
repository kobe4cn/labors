// /worker 布局 loader 的契约（#836，站内通知 5a）：每次导航都查当前用户的
// 未读数（unreadCount，一条 count 查询）随布局数据下发——通知页 action 标记
// 一条已读后布局 loader 重跑，未读数少 1，顶栏角标跟着变（#540 验收 2）。
// 只按登录用户自己的 id 数，别人的未读不算。mock 夹具复用
// app/test/worker-routes.ts（写法照 worker.notifications.test.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FakeNotifier } from "../core/fakes";
import type { NotificationEvent } from "../core/ports";
import type { Route } from "./+types/worker";
import {
  resetWorkerRouteState,
  seedWorkerRouteUsers,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

beforeEach(() => {
  resetWorkerRouteState();
});

/** 布局 loader 与通知页 action 要在同一个模块注册表里取（共用 mock 单例）。 */
async function loadLayoutAndNotifications() {
  vi.resetModules();
  const layout = await import("./worker");
  const notifications = await import("./worker.notifications");
  const { commitLogin } = await import("../auth/session.server");
  const { getServerNotifier } = await import("../core/marketplace.server");
  return {
    loader: layout.loader,
    action: notifications.action,
    commitLogin,
    notifier: getServerNotifier() as FakeNotifier,
  };
}

function loaderArgs(headers: Record<string, string> = {}): Route.LoaderArgs {
  return {
    request: new Request("http://x/worker", { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** action 的 args：POST 到通知页，Origin 默认同站。 */
function actionArgs(fd: FormData, headers: Record<string, string> = {}) {
  return {
    request: new Request("http://x/worker/notifications", {
      method: "post",
      headers: { Origin: "http://x", ...headers },
      body: fd,
    }),
    params: {},
    context: {},
  } as Parameters<typeof import("./worker.notifications").action>[0];
}

async function publish(
  notifier: FakeNotifier,
  userId: string,
  event: NotificationEvent,
): Promise<string> {
  await notifier.publish(userId, event);
  return notifier.items[notifier.items.length - 1].id;
}

describe("/worker 布局 loader：未读数（#836）", () => {
  it("通知页标记一条已读后，布局 loader 的 unreadCount 少 1（#540 验收 2）", async () => {
    const { loader, action, commitLogin, notifier } =
      await loadLayoutAndNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await publish(notifier, "worker-1", {
      kind: "jobAccepted",
      jobId: "job-a",
      assignmentId: "asg-a",
      auto: true,
    });
    await publish(notifier, "worker-1", {
      kind: "chatMessage",
      assignmentId: "asg-a",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    expect(await loader(loaderArgs({ Cookie: cookie }))).toMatchObject({
      unreadCount: 2,
    });

    // 通知页点一条通知：标记已读并 302 跳转（照 worker.notifications 的用例）。
    const fd = new FormData();
    fd.set("id", accepted);
    const result = await action(actionArgs(fd, { Cookie: cookie }));
    expect(result.status).toBe(302);

    expect(await loader(loaderArgs({ Cookie: cookie }))).toMatchObject({
      unreadCount: 1,
    });
  });

  it("只数自己的未读：别人的通知不算进 unreadCount", async () => {
    const { loader, commitLogin, notifier } = await loadLayoutAndNotifications();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await publish(notifier, "worker-1", {
      kind: "chatMessage",
      assignmentId: "asg-a",
    });
    await publish(notifier, "worker-1", {
      kind: "chatMessage",
      assignmentId: "asg-b",
    });
    await publish(notifier, "worker-2", {
      kind: "chatMessage",
      assignmentId: "asg-c",
    });
    await publish(notifier, "worker-2", {
      kind: "chatMessage",
      assignmentId: "asg-d",
    });
    await publish(notifier, "worker-2", {
      kind: "chatMessage",
      assignmentId: "asg-e",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    expect(await loader(loaderArgs({ Cookie: cookie }))).toMatchObject({
      unreadCount: 2,
    });
  });
});

// shouldRevalidate（#3133 网络中断）：本区叶子路由（签到页等）的 action
// 中断时 clientAction 返回 { networkError: true }——叶子自己的
// shouldRevalidate 只能挡住叶子，布局 loader（未读数）默认仍会重读，中断
// 还在时这条 .data GET 也失败、整页跳 500。布局这一层同样要跳过。
describe("/worker 布局 shouldRevalidate：网络中断不重读（#3133）", () => {
  const base = {
    defaultShouldRevalidate: false,
  } as Parameters<typeof import("./worker").shouldRevalidate>[0];

  it("中断结果不重读（即使默认要重读）", async () => {
    const { shouldRevalidate } = await import("./worker");

    expect(
      shouldRevalidate({
        ...base,
        actionResult: { networkError: true },
        actionStatus: 200,
        defaultShouldRevalidate: true,
      }),
    ).toBe(false);
  });

  it("其余情况照默认", async () => {
    const { shouldRevalidate } = await import("./worker");

    expect(shouldRevalidate({ ...base })).toBe(false);
    expect(shouldRevalidate({ ...base, defaultShouldRevalidate: true })).toBe(
      true,
    );
  });
});
