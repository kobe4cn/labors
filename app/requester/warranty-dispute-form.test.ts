// Requester 发起质保期 Dispute 表单的解析（#1978）× 共用恶意输入用例集：
// Core 的 validateDisputeRaiseInput 抛普通 Error，路由不先挡会冒成 500，
// 所以它的每条校验都要在表单层先挡住。写法照 app/worker/dispute-form.test.ts
//（说明与照片的解析包同一层 parseDisputeForm，规则一致：说明可以分行、
// TAB 照旧拒、照片 0–5 张）；claimId 是本模块自有的字段，五个类别加
// 非字符串（File、缺失、重复字段）全过一遍。失败结果只带固定错误码，
// 不回显提交值。
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  parseWarrantyDisputeForm,
  type WarrantyDisputeFormResult,
} from "./warranty-dispute-form";

const CLAIM_ID = randomUUID();

/** 一张合法 jpg（与路由测试的照片夹具同一形状）。 */
function jpeg(bytes: Uint8Array<ArrayBuffer> = new Uint8Array([1, 2, 3])): File {
  return new File([bytes], "a.jpg", { type: "image/jpeg" });
}

/** Dispute 表单：claimId 与说明默认合法（传 null 表示不写该字段）。 */
function disputeForm(
  claimId: string | File | null = CLAIM_ID,
  statement: string | File | null = "The worker refused to fix it.",
): FormData {
  const fd = new FormData();
  fd.append("intent", "raiseWarrantyDispute");
  if (claimId !== null) {
    fd.append("claimId", claimId);
  }
  if (statement !== null) {
    fd.append("statement", statement);
  }
  return fd;
}

async function parse(
  fd: FormData,
): Promise<WarrantyDisputeFormResult> {
  return parseWarrantyDisputeForm(fd, "en");
}

describe("parseWarrantyDisputeForm × 恶意输入用例集（claimId）", () => {
  it.each([
    ...controlChars,
    ...slashBackslash,
    ...nonAsciiLookalikes,
    ...emptyAndLong,
  ])("$label：按 claimId 不合法拒（路由 404），不是字段错误", async ({ value }) => {
    const parsed = await parse(disputeForm(value));
    expect(parsed).toEqual({ ok: false, kind: "claimId" });
  });

  // nonStrings 在表单语境里是「claimId 是 File（篡改）、缺失或重复字段」：
  // FormData 的值只可能是字符串或 File，其余形态到不了解析层；重复字段
  // 用 getAll 挡（只取第一个会让「同一个合法值两遍」落库）。
  it.each([
    { label: "claimId 是 File（篡改的请求体）", form: disputeForm(new File([new Uint8Array([9])], "c.txt")) },
    { label: "claimId 缺失", form: disputeForm(null) },
    {
      label: "claimId 重复字段",
      form: (() => {
        const fd = disputeForm();
        fd.append("claimId", CLAIM_ID);
        return fd;
      })(),
    },
  ])("$label：按 claimId 不合法拒", async ({ form }) => {
    expect(await parse(form)).toEqual({ ok: false, kind: "claimId" });
  });
});

describe("parseWarrantyDisputeForm × 恶意输入用例集（说明）", () => {
  // 说明的规则与 Worker 发起 Dispute 同一套（包同一层 parseDisputeForm）：
  // LF / CR 的换行用例放行（归一成 LF，#1374），其余控制字符拒；
  // 反斜杠、`//` 开头、全角近形字符与中文是正常正文、照原文放行。
  const rejectedControlChars = controlChars.filter(
    ({ value }) => !/[\r\n]/.test(value),
  );
  it("controlChars 过滤掉含换行的用例后仍非空（否则下面的 it.each 空过）", () => {
    expect(rejectedControlChars.length).toBeGreaterThan(0);
    expect(rejectedControlChars.map(({ value }) => value)).toContain("\u0000");
    expect(rejectedControlChars.map(({ value }) => value)).toContain("\t");
    expect(controlChars.length - rejectedControlChars.length).toBeGreaterThan(0);
  });

  it.each(rejectedControlChars)(
    "$label：说明字段错误 invalidCharacters，不冒 Core 的普通 Error",
    async ({ value }) => {
      // 控制字符夹在正常文本中间（单独的空串另由 emptyAndLong 覆盖）。
      const parsed = await parse(disputeForm(CLAIM_ID, `a${value}b`));
      expect(parsed).toEqual({
        ok: false,
        kind: "fields",
        fieldErrors: { disputeStatement: "invalidCharacters" },
      });
    },
  );

  it.each(emptyAndLong)(
    "$label：说明字段错误（required / tooLong）",
    async ({ value }) => {
      const parsed = await parse(disputeForm(CLAIM_ID, value));
      expect(parsed).toEqual({
        ok: false,
        kind: "fields",
        fieldErrors: {
          disputeStatement: value.trim() === "" ? "required" : "tooLong",
        },
      });
    },
  );

  it("说明是 File 或缺失：字段错误 required", async () => {
    expect(await parse(disputeForm(CLAIM_ID, new File([new Uint8Array([9])], "s.txt")))).toEqual({
      ok: false,
      kind: "fields",
      fieldErrors: { disputeStatement: "required" },
    });
    expect(await parse(disputeForm(CLAIM_ID, null))).toEqual({
      ok: false,
      kind: "fields",
      fieldErrors: { disputeStatement: "required" },
    });
  });

  it.each([
    ...slashBackslash,
    ...nonAsciiLookalikes,
    { label: "中文说明", value: "工人拒绝返修，要求退全款" },
  ])("$label：正常正文，照原样放行", async ({ value }) => {
    const parsed = await parse(disputeForm(CLAIM_ID, value));
    expect(parsed).toEqual({
      ok: true,
      value: {
        claimId: CLAIM_ID,
        statement: { text: value, lang: "en" },
        photos: [],
      },
    });
  });
});

describe("parseWarrantyDisputeForm：合法表单", () => {
  it("返回 claimId、说明（记界面语言）与照片；说明可以分行（LF 归一）", async () => {
    const fd = disputeForm(CLAIM_ID, "line one\nline two\r\nline three");
    fd.append("photos", jpeg());
    fd.append("photos", jpeg(new Uint8Array([4])));

    const parsed = await parse(fd);
    expect(parsed).toEqual({
      ok: true,
      value: {
        claimId: CLAIM_ID,
        statement: { text: "line one\nline two\nline three", lang: "en" },
        photos: [
          { data: new Uint8Array([1, 2, 3]), contentType: "image/jpeg" },
          { data: new Uint8Array([4]), contentType: "image/jpeg" },
        ],
      },
    });
  });

  it("zh-CN 阅读者：说明记的原文语言是 zh-CN", async () => {
    const parsed = await parseWarrantyDisputeForm(disputeForm(), "zh-CN");
    expect(parsed).toEqual({
      ok: true,
      value: {
        claimId: CLAIM_ID,
        statement: { text: "The worker refused to fix it.", lang: "zh-CN" },
        photos: [],
      },
    });
  });
});
