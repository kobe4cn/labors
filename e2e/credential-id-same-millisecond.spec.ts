// submitE2eCredential 的回归守卫（#3967）：背靠背造两条 Credential，id 不能
// 撞主键。原实现的 id 取 Date.now() 的毫秒；operator-names-walkthrough 的
// beforeAll 连造两条，中间只隔一次 S3 桩的 put 和一次 insert，两次落在同一
// 毫秒时第二条以 Failed query: insert into "worker_credentials" 失败
// （23505，worker_credentials_pkey），门槛上偶发。
//
// 这里把测试进程的 Date.now() 钉在同一个值上再背靠背调两次：id 一旦改回
// 按毫秒取就必然变红，不靠运气复现。钉住的只是这两次调用，finally 里还原
// Date.now，不留给同一个 worker 进程里后面的用例。
//
// 不开浏览器、不发单。账号是本文件专用的（号码不与别的文件共用），同库
// 重跑时先清掉上一轮留下的 Credential，跑完也不留给后面的 spec。
import { expect, test } from "@playwright/test";

import type { WorkerCredential } from "../app/core/ports";
import { pool, repo } from "./support/db";
import { submitE2eCredential } from "./support/flow";

const WORKER_ID = "worker-cred-id-3967";
const PHONE = "+64210000396";

/**
 * 清掉本文件造的 Credential 行：同库重跑时不会撞「同一 Worker 同一类型
 * 只能一条 pending」的部分唯一索引（那样红的是另一个原因）。
 */
async function deleteCredentials(): Promise<void> {
  await pool.query("delete from worker_credentials where worker_id = $1", [
    WORKER_ID,
  ]);
}

test.beforeAll(async () => {
  // 建号查重再插（写法同 credential-reject-reason-scenario）：测试超时会让
  // Playwright 重启 worker、beforeAll 对同一个库重跑，直接插会撞 users 主键。
  if ((await repo.getUser(WORKER_ID)) === undefined) {
    await repo.createUser({ id: WORKER_ID, phone: PHONE, role: "worker" });
  }
  await deleteCredentials();
});

test.afterAll(deleteCredentials);

test("时钟停在同一个毫秒，背靠背造的两条 Credential 的 id 也不相同", async () => {
  const realNow = Date.now;
  const frozenMs = realNow();
  let electrician: WorkerCredential;
  let plumber: WorkerCredential;
  Date.now = () => frozenMs;
  try {
    electrician = await submitE2eCredential(
      WORKER_ID,
      "electrician",
      "E2E-3967-ELECTRICIAN",
    );
    plumber = await submitE2eCredential(WORKER_ID, "plumber", "E2E-3967-PLUMBER");
  } finally {
    Date.now = realNow;
  }

  // 否定断言之前先确认两个 id 都是拿得到的非空串（#1101）。
  expect(electrician.id.length).toBeGreaterThan(0);
  expect(plumber.id.length).toBeGreaterThan(0);
  expect(plumber.id).not.toBe(electrician.id);
});
