// 返修表单解析（#2925，#2803 拆 2b）的契约：照片必填 1–5 张
//（collectPhotos 与完工证据同一套；0 张在 Dispute 合法、在这里不合法），
// 说明选填、填了走 Dispute 说明同一套文本规则（parseDisputeStatementText：
// 空白视同不填，控制字符 / 超长照样拒）；说明语言按内容识别
//（detectContentLang，#2806），不跟提交时的界面语言走（#2803 补充要求）。
// 恶意输入照 app/test/malicious-inputs.ts 的类别逐类接（每类一个
// it.each，#119 约定）。Core 的 validateRepairPhotos 与 submitRepair 都抛
// 普通 Error，这里挡不住就会冒成 500，所以 Core 每条校验都要有对应用例。
// 失败结果只带固定错误码：断言 toEqual 整个 fieldErrors 形状，多一个键
// 都会红。
import { describe, expect, it } from "vitest";

import { MAX_CLAIM_DESCRIPTION_LENGTH, MAX_REPAIR_PHOTOS } from "../core/warranty-claim";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  GIF_BYTES,
  HTML_BYTES,
  isobmffBytes,
  JPEG_BYTES,
  PNG_BYTES,
  SVG_BYTES,
  utf8,
} from "../test/photo-bytes";
import { MAX_PHOTO_BYTES } from "./evidence-form";
import { parseRepairForm, type RepairFormResult } from "./repair-form";

/** 一张合法 jpg（与路由测试的照片夹具同一形状）。 */
function jpeg(bytes: Uint8Array<ArrayBuffer> = JPEG_BYTES): File {
  return new File([bytes], "a.jpg", { type: "image/jpeg" });
}

/** 返修表单：说明默认合法（note 传 null 表示不写该字段）。 */
function repairForm(
  note: string | File | null = "Replaced the leaking tap",
  photoCount = 2,
): FormData {
  const fd = new FormData();
  fd.append("intent", "submitWarrantyRepair");
  fd.append("claimId", "claim-1");
  for (let i = 0; i < photoCount; i += 1) {
    fd.append("repairPhotos", jpeg());
  }
  if (note !== null) {
    fd.append("repairNote", note);
  }
  return fd;
}

/** 断言失败并返回字段错误（整个 fieldErrors 形状，不回显提交值）。 */
async function parseErrors(
  fd: FormData,
): Promise<{ repairPhoto?: string; repairNote?: string }> {
  const parsed = await parseRepairForm(fd, "en");
  expect(parsed).toHaveProperty("ok", false);
  return (
    parsed as {
      ok: false;
      fieldErrors: { repairPhoto?: string; repairNote?: string };
    }
  ).fieldErrors;
}

describe("parseRepairForm：合法输入", () => {
  it("ok：照片字节与魔数识别出的 contentType、按序返回，说明带识别出的语言", async () => {
    const result = await parseRepairForm(repairForm(), "en");

    if (!result.ok) {
      throw new Error("应解析成功");
    }
    expect(result).toEqual({
      ok: true,
      claimId: "claim-1",
      note: { text: "Replaced the leaking tap", lang: "en" },
      photos: [
        { data: JPEG_BYTES, contentType: "image/jpeg" },
        { data: JPEG_BYTES, contentType: "image/jpeg" },
      ],
    });
  });

  it("不带说明：ok 且 note 键不存在（选填，#2802 的 input 每次都传）", async () => {
    const result = await parseRepairForm(repairForm(null), "en");

    if (!result.ok) {
      throw new Error("应解析成功");
    }
    expect(result).toEqual({
      ok: true,
      claimId: "claim-1",
      photos: [
        { data: JPEG_BYTES, contentType: "image/jpeg" },
        { data: JPEG_BYTES, contentType: "image/jpeg" },
      ],
    });
    expect("note" in result).toBe(false);
  });

  it.each([
    { label: "1 张（下限）", count: 1 },
    { label: `${MAX_REPAIR_PHOTOS} 张（上限）`, count: MAX_REPAIR_PHOTOS },
  ])("$label：ok，photos 按序返回", async ({ count }) => {
    const result = await parseRepairForm(repairForm("Fixed.", count), "en");

    if (!result.ok) {
      throw new Error("应解析成功");
    }
    expect(result.photos).toHaveLength(count);
    for (let i = 0; i < count; i += 1) {
      expect(result.photos[i]).toEqual({
        data: JPEG_BYTES,
        contentType: "image/jpeg",
      });
    }
  });

  it("说明语言按内容识别，不跟界面语言走（#2803 补充要求）", async () => {
    const zhNote = await parseRepairForm(repairForm("已更换漏水接头"), "en");
    const enNote = await parseRepairForm(
      repairForm("Replaced the leaking tap"),
      "zh-CN",
    );

    expect(
      zhNote.ok ? zhNote.note : new Error("应解析成功"),
    ).toEqual({ text: "已更换漏水接头", lang: "zh-CN" });
    expect(
      enNote.ok ? enNote.note : new Error("应解析成功"),
    ).toEqual({ text: "Replaced the leaking tap", lang: "en" });
  });
});

describe("parseRepairForm：照片字段（必填 1–5 张）", () => {
  it("0 张：400 repairPhoto required（与 Dispute 的「0 张合法」不同）", async () => {
    const fieldErrors = await parseErrors(repairForm("Fixed.", 0));

    expect(fieldErrors).toEqual({ repairPhoto: "required" });
  });

  it(`${MAX_REPAIR_PHOTOS + 1} 张：400 repairPhoto tooMany`, async () => {
    const fieldErrors = await parseErrors(
      repairForm("Fixed.", MAX_REPAIR_PHOTOS + 1),
    );

    expect(fieldErrors).toEqual({ repairPhoto: "tooMany" });
  });

  it("单张超过 MAX_PHOTO_BYTES：400 repairPhoto tooLarge", async () => {
    const fd = repairForm();
    fd.append(
      "repairPhotos",
      new File([new Uint8Array(MAX_PHOTO_BYTES + 1)], "big.jpg", {
        type: "image/jpeg",
      }),
    );

    const fieldErrors = await parseErrors(fd);
    expect(fieldErrors).toEqual({ repairPhoto: "tooLarge" });
  });

  // 篡改的请求体：字符串条目不是浏览器文件控件能产生的形态。
  it.each([
    { label: '字符串条目 "/"', value: "/" },
    { label: "非 ASCII 近形字符条目", value: "ｓｌａｓｈ" },
  ])("repairPhotos 出现$label：400 repairPhoto invalid", async ({ value }) => {
    const fd = repairForm();
    fd.append("repairPhotos", value);

    const fieldErrors = await parseErrors(fd);
    expect(fieldErrors).toEqual({ repairPhoto: "invalid" });
  });
});

describe("parseRepairForm：照片按魔数校验（ACC-015）", () => {
  it.each([
    { label: "纯文本", bytes: utf8("hello world, definitely not an image") },
    { label: "HTML", bytes: HTML_BYTES },
    { label: "SVG", bytes: SVG_BYTES },
    { label: "GIF（白名单外的图片）", bytes: GIF_BYTES },
    { label: "占位字节", bytes: new Uint8Array([1, 2, 3]) },
  ])(
    "$label + 伪装成 image/png → 400 repairPhoto notImage，不进 Core 命令",
    async ({ bytes }) => {
      const fd = repairForm("Fixed.", 0);
      fd.append("repairPhotos", new File([bytes], "x.png", { type: "image/png" }));

      const fieldErrors = await parseErrors(fd);

      expect(fieldErrors).toEqual({ repairPhoto: "notImage" });
    },
  );

  it("两张里只有一张认不出 → 整单 400 repairPhoto notImage", async () => {
    const fd = repairForm("Fixed.", 0);
    fd.append("repairPhotos", jpeg());
    fd.append(
      "repairPhotos",
      new File([utf8("not an image")], "bad.png", { type: "image/png" }),
    );

    const fieldErrors = await parseErrors(fd);

    expect(fieldErrors).toEqual({ repairPhoto: "notImage" });
  });

  it.each([
    { label: "PNG", bytes: PNG_BYTES, expected: "image/png" },
    { label: "HEIC", bytes: isobmffBytes("heic"), expected: "image/heic" },
  ])(
    "合法的 $label 返修照片照常通过，contentType 是魔数识别出的 $expected",
    async ({ bytes, expected }) => {
      const fd = repairForm("Fixed.", 0);
      fd.append(
        "repairPhotos",
        new File([bytes], "x.bin", { type: "application/octet-stream" }),
      );

      const parsed = await parseRepairForm(fd, "en");

      if (!parsed.ok) {
        throw new Error("应解析成功");
      }
      expect(parsed.photos).toHaveLength(1);
      expect(parsed.photos[0]).toEqual({ data: bytes, contentType: expected });
    },
  );
});

describe("parseRepairForm：claimId（不是页面字段，非法时不带错误码）", () => {
  it.each([
    { label: "缺失", setup: (fd: FormData) => fd.delete("claimId") },
    {
      label: "重复两个",
      setup: (fd: FormData) => fd.append("claimId", "claim-2"),
    },
    {
      label: "带斜杠（形状说不过去）",
      setup: (fd: FormData) => fd.set("claimId", "claim/1"),
    },
  ])("$label：ok=false 且 fieldErrors 为空", async ({ setup }) => {
    const fd = repairForm();
    setup(fd);

    const parsed = await parseRepairForm(fd, "en");
    expect(parsed).toHaveProperty("ok", false);
    expect(
      (parsed as { ok: false; fieldErrors: Record<string, string> }).fieldErrors,
    ).toEqual({});
  });
});

describe("parseRepairForm：说明选填（空白视同不填）", () => {
  it.each([
    { label: "字段缺失", note: null as string | File | null },
    { label: "File 篡改的请求体", note: new File([new Uint8Array([9])], "n.txt") },
  ])("$label：ok 且无 note", async ({ note }) => {
    const result = await parseRepairForm(repairForm(note), "en");

    if (!result.ok) {
      throw new Error("应解析成功");
    }
    expect("note" in result).toBe(false);
  });

  it.each([
    { label: "空串", note: "" },
    { label: "只有空白", note: " \t " },
  ])("$label：ok 且无 note（required 视同不填）", async ({ note }) => {
    const result = await parseRepairForm(repairForm(note), "en");

    if (!result.ok) {
      throw new Error("应解析成功");
    }
    expect("note" in result).toBe(false);
  });

  it(`恰好 ${MAX_CLAIM_DESCRIPTION_LENGTH} 字：ok`, async () => {
    const result = await parseRepairForm(
      repairForm("a".repeat(MAX_CLAIM_DESCRIPTION_LENGTH)),
      "en",
    );

    expect(result).toHaveProperty("ok", true);
  });

  it(`超 ${MAX_CLAIM_DESCRIPTION_LENGTH} 字：400 repairNote tooLong`, async () => {
    const fieldErrors = await parseErrors(
      repairForm("a".repeat(MAX_CLAIM_DESCRIPTION_LENGTH + 1)),
    );

    expect(fieldErrors).toEqual({ repairNote: "tooLong" });
  });
});

describe("parseRepairForm × 恶意输入用例集（说明）", () => {
  // 说明允许换行（parseDisputeStatementText 的规则）：controlChars 里含
  // LF / CR 的几条按新规则放行，由「说明可以分行」的规则覆盖；按 value
  // 过滤并锁住过滤后仍有用例——全被滤掉时 it.each 会空过。
  const rejectedControlChars = controlChars.filter(
    ({ value }) => !/[\r\n]/.test(value),
  );
  it("controlChars 过滤掉含换行的用例后仍非空（否则下面的 it.each 空过）", () => {
    expect(rejectedControlChars.length).toBeGreaterThan(0);
    // TAB 必须还在：表单层不拦它就会冒到核心层成 500（#2619 验收提醒）。
    expect(rejectedControlChars.map(({ value }) => value)).toContain("\t");
    expect(controlChars.length - rejectedControlChars.length).toBeGreaterThan(0);
  });

  it.each(rejectedControlChars)(
    "$label：400 repairNote invalidCharacters，不冒 Core 的普通 Error",
    async ({ value }) => {
      // 控制字符夹在正常文本中间（单独的空串另由「说明选填」覆盖）。
      const fieldErrors = await parseErrors(repairForm(`a${value}b`));
      expect(fieldErrors).toEqual({ repairNote: "invalidCharacters" });
    },
  );

  it.each(emptyAndLong)(
    "$label：空 / 空白视同不填，超长 400 repairNote tooLong",
    async ({ value }) => {
      if (value.trim() === "") {
        const result = await parseRepairForm(repairForm(value), "en");
        if (!result.ok) {
          throw new Error("应解析成功（选填）");
        }
        expect("note" in result).toBe(false);
      } else {
        const fieldErrors = await parseErrors(repairForm(value));
        expect(fieldErrors).toEqual({ repairNote: "tooLong" });
      }
    },
  );

  // FormData 里能出现的非字符串只有 File（append 对数字 / 对象等会经
  // String() 强转成字符串，那是普通正文，不是本类要测的东西；Symbol 强转
  // 直接抛 TypeError）：用 File 代表这一类，照
  // app/worker/credential-form.test.ts 的写法——说明落成 File 视同不填，
  // ok 且没有 note 键，不抛错。
  it.each(nonStrings)(
    "$label（经 FormData 落成 File）：视同不填，ok 且无 note 键",
    async () => {
      const result = await parseRepairForm(
        repairForm(new File([new Uint8Array([1])], "note.txt", { type: "text/plain" })),
        "en",
      );
      if (!result.ok) {
        throw new Error("应解析成功（说明落成 File 视同不填）");
      }
      expect("note" in result).toBe(false);
    },
  );

  // Symbol 到不了解析层：构造表单时 fd.append 就抛 TypeError（上面的
  // it.each 不把原值 append 进去，所以不会因它报错），这里锁住这一点。
  it("Symbol 原值 append 进 FormData：构造时即抛 TypeError，到不了 parseRepairForm", () => {
    const symbolCase = nonStrings.find(({ value }) => typeof value === "symbol");
    expect(symbolCase).toBeDefined();
    const fd = repairForm(null);
    expect(() => fd.append("repairNote", symbolCase!.value as string)).toThrow(TypeError);
  });

  // 反斜杠、全角 / 近形斜杠与中文是正常正文（#657 decided：照原文保存、
  // 渲染时转义），照原样放行（取共用用例集，不另抄一份）；语言仍按内容
  // 识别，断言 text 原样、lang 是支持的两种之一。
  it.each([
    ...slashBackslash,
    ...nonAsciiLookalikes,
    { label: "中文说明", value: "角落的架子已经重新固定" },
  ])("$label：正常正文，照原样放行", async ({ value }) => {
    const result = await parseRepairForm(repairForm(value), "en");

    if (!result.ok) {
      throw new Error("应解析成功");
    }
    expect(result.note).toEqual({
      text: value,
      lang: expect.stringMatching(/^(en|zh-CN)$/),
    });
  });

  // 照片与说明同时非法：两个键同报，不因一个字段失败就跳过另一个的校验。
  it("照片和说明同时非法：两个键同报", async () => {
    const fd = repairForm(`a\tb`, 0);

    const fieldErrors = await parseErrors(fd);
    expect(fieldErrors).toEqual({
      repairPhoto: "required",
      repairNote: "invalidCharacters",
    });
  });
});
