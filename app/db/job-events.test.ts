import { Pool } from "pg";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { notifyJobListChanged } from "./job-events";

// 真连 PG 发 job_opened 的用例放在 postgres-repository.test.ts（#129 守卫：
// 连测试库的用例只能放那里），这里只留不连库的发送失败用例。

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
