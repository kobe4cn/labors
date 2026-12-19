import { Client, Pool } from "pg";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { JOB_OPENED_CHANNEL, notifyJobListChanged } from "./job-events";
import { describePg, pgTestUrl } from "./test-db";

// notifyJobListChanged 是 PostgresRepository 与调度进程开放阶段推送规则
// （#1230 / #1231）共用的「列表有变化」信号：真的经 PG 发到 job_opened、
// payload 是 jobId；发送失败只记日志、不抛（不能拖垮调用它的规则 / 业务
// 方法）。只用 pg_notify，不碰任何表，所以不跑迁移、不清表。
describePg("notifyJobListChanged 发出 job_opened NOTIFY（#1231）", () => {
  let pool: Pool;

  beforeAll(() => {
    pool = new Pool({ connectionString: pgTestUrl() });
  });

  afterAll(async () => {
    await pool.end();
  });

  it("另开连接 LISTEN job_opened，收到 payload 为 jobId 的通知", async () => {
    const client = new Client({ connectionString: pgTestUrl() });
    // 不挂 error 监听时连接错误会变成未处理事件、让进程退出。
    client.on("error", () => {});
    const received: { channel: string; payload: string | undefined }[] = [];
    try {
      await client.connect();
      await client.query(`LISTEN ${JOB_OPENED_CHANNEL}`);
      client.on("notification", (message) => {
        received.push({ channel: message.channel, payload: message.payload });
      });
      await notifyJobListChanged(pool, "job-phase-1");
      await vi.waitFor(() =>
        expect(received).toEqual([
          { channel: "job_opened", payload: "job-phase-1" },
        ]),
      );
    } finally {
      await client.end();
    }
  });
});

describe("notifyJobListChanged 发送失败", () => {
  it("query 抛错时只记 jobId 与错误名，不抛给调用方", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      class ConnectionLost extends Error {
        override name = "ConnectionLost";
      }
      // Pool 是惰性连接的：不调真实 query 就不会连库，这条不依赖 PG。
      const pool = new Pool();
      onTestFinished(() => pool.end());
      const query = vi
        .spyOn(pool, "query")
        .mockRejectedValue(new ConnectionLost("detail must not be logged"));
      await expect(
        notifyJobListChanged(pool, "job-phase-2"),
      ).resolves.toBeUndefined();
      expect(query).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledWith("select pg_notify($1, $2)", [
        "job_opened",
        "job-phase-2",
      ]);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        "notify job_opened failed (jobId=job-phase-2): ConnectionLost",
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});
