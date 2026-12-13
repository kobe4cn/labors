// opsAlert（#1032 运维告警 helper）的契约：输出永远只有一行
// `[ops-alert] event k=v …`。日志平台按前缀和行数告警，字段值里混进
// LF/CR 会把一次告警拆成两行、也能用恶意输入伪造日志行（日志注入），
// 所以控制字符一律换成 ?、超长值截断。用例集接
// app/test/malicious-inputs.ts 的 controlChars 与 emptyAndLong。
import { afterEach, describe, expect, it, vi } from "vitest";

import { opsAlert } from "./ops-alert";
import { controlChars, emptyAndLong } from "../test/malicious-inputs";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("opsAlert", () => {
  it("无字段：一行 [ops-alert] <event>", () => {
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    opsAlert("stripe-webhook-signature-invalid");
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toBe(
      "[ops-alert] stripe-webhook-signature-invalid",
    );
  });

  it("带字段：一行 [ops-alert] <event> k=v k=v", () => {
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    opsAlert("reconcile-timeout", { jobId: "j1", paymentIntentId: "pi_1" });
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toBe(
      "[ops-alert] reconcile-timeout jobId=j1 paymentIntentId=pi_1",
    );
  });

  it("字段值里的控制字符换成 ?（C0 与 DEL 各来一个），不留在输出里", () => {
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    opsAlert("test-event", { field: "a\nb\rc\0d\u007Fe" });
    expect(alert.mock.calls[0][0]).toBe(
      "[ops-alert] test-event field=a?b?c?d?e",
    );
  });

  it.each(controlChars)(
    "字段值含控制字符（$label）：只调一次，输出不含 \\n 和 \\r",
    ({ value }) => {
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});
      opsAlert("test-event", { field: value });
      expect(alert).toHaveBeenCalledTimes(1);
      const line = alert.mock.calls[0].join(" ");
      expect(line.startsWith("[ops-alert] test-event")).toBe(true);
      expect(line).not.toContain("\n");
      expect(line).not.toContain("\r");
    },
  );

  it.each(emptyAndLong)(
    "字段值为空或超长（$label）：只调一次，输出单行且值截到 200 字符",
    ({ value }) => {
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});
      opsAlert("test-event", { field: value });
      expect(alert).toHaveBeenCalledTimes(1);
      const line = alert.mock.calls[0].join(" ");
      expect(line).not.toContain("\n");
      expect(line).not.toContain("\r");
      // 任何值都不会让行超出 前缀 + 200 字符。
      expect(line.length).toBeLessThanOrEqual(
        "[ops-alert] test-event field=".length + 200,
      );
      // 超长串（10k 个 a）截到恰好 200 个连续 a，不含 201 个。
      if (value.length > 200) {
        expect(line).toContain("a".repeat(200));
        expect(line).not.toContain("a".repeat(201));
      }
    },
  );
});
