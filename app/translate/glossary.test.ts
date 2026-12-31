// 领域术语表与保留词的单元测试（#3303）：中英两个方向逐词断言固定译法、
// 金额按 NZ$ 口径保护、「元」前没有数字不动、HTML 转义往返不变、长词优先。
import { describe, expect, it } from "vitest";

import {
  controlChars,
  emptyAndLong,
  slashBackslash,
} from "../test/malicious-inputs";
import { protectTerms, unprotect } from "./glossary";

const SPAN_OF = (fixed: string) => `<span translate="no">${fixed}</span>`;

describe("protectTerms：en → zh-CN（领域词，#3303 I18N-017）", () => {
  it.each([
    ["Grab", "抢单"],
    ["grabbed", "抢单"],
    ["grabbing", "抢单"],
    ["open home", "开放看房"],
    ["Mow", "割草"],
    ["mowing", "割草"],
    ["Trim", "修剪"],
    ["trimming", "修剪"],
    ["green waste", "园林垃圾"],
    ["ban", "封禁"],
    ["bans", "封禁"],
    ["banned", "封禁"],
    // #3676：Credential 名称按 credential_types.names 的中文名固定，
    // 机翻不再把 gasfitter licence 翻成「燃气工 licence」。
    ["gasfitter", "持牌燃气工"],
    ["gas fitter", "持牌燃气工"],
    ["Gasfitter Licence", "持牌燃气工"],
    ["Licensed Gasfitter", "持牌燃气工"],
    ["plumber", "持牌水管工"],
    ["Licensed Plumber", "持牌水管工"],
    ["electrician", "持牌电工"],
    ["Licensed Electrician", "持牌电工"],
    ["police vetting", "Police Vetting"],
    ["Police Vetting", "Police Vetting"],
  ])("%s → %s：整词包成一个 translate=no 的 span", (term, fixed) => {
    const { html, protectedCount } = protectTerms(term, "zh-CN");

    expect(html).toBe(SPAN_OF(fixed));
    expect(protectedCount).toBe(1);
  });

  it("大小写不区分：GRAB 也命中", () => {
    const { html, protectedCount } = protectTerms("GRAB the job", "zh-CN");

    expect(html).toBe(`${SPAN_OF("抢单")} the job`);
    expect(protectedCount).toBe(1);
  });

  it("按词边界：grabs、trimmed 不命中（去掉词边界就会误包，测试变红）", () => {
    expect(protectTerms("He grabs and trimmed", "zh-CN")).toEqual({
      html: "He grabs and trimmed",
      protectedCount: 0,
    });
  });

  // #3666：ban 整词命中，banner 不能跟着命中。
  it("按词边界：banner 不命中（去掉词边界就会误包，测试变红）", () => {
    expect(protectTerms("Show the banner", "zh-CN")).toEqual({
      html: "Show the banner",
      protectedCount: 0,
    });
  });

  it("整句多个术语各包各的 span，其余文字保留", () => {
    const { html, protectedCount } = protectTerms(
      "Grab this job to mow and trim the lawn, open home on Sunday",
      "zh-CN",
    );

    expect(protectedCount).toBe(4);
    expect(html).toBe(
      `${SPAN_OF("抢单")} this job to ${SPAN_OF("割草")} and ` +
        `${SPAN_OF("修剪")} the lawn, ${SPAN_OF("开放看房")} on Sunday`,
    );
  });
});

describe("protectTerms：zh → en（领域词，#3303 I18N-017）", () => {
  it.each([
    ["割草", "mow"],
    ["修剪", "trim"],
    ["绿色垃圾", "green waste"],
    ["园林垃圾", "green waste"],
    ["抢单", "grab"],
    ["开放看房", "open home"],
  ])("%s → %s：包成一个 translate=no 的 span", (term, fixed) => {
    const { html, protectedCount } = protectTerms(term, "en");

    expect(html).toBe(SPAN_OF(fixed));
    expect(protectedCount).toBe(1);
  });

  it("一句话里两个术语各包各的 span", () => {
    const { html, protectedCount } = protectTerms("周末抢单，顺便开放看房", "en");

    expect(protectedCount).toBe(2);
    expect(html).toBe(
      `周末${SPAN_OF("grab")}，顺便${SPAN_OF("open home")}`,
    );
  });
});

describe("protectTerms：金额保护（#3303 VAR-005，只做 en 方向）", () => {
  it.each([
    ["五十元", "NZ$50"],
    ["50元", "NZ$50"],
    ["三百块", "NZ$300"],
    ["50块钱", "NZ$50"],
    ["两块", "NZ$2"],
    ["九千九百九十九元", "NZ$9999"],
    ["12.5元", "NZ$12.5"],
    ["1,000元", "NZ$1,000"],
  ])("%s → %s：金额整体包成 span，不做人民币口径", (source, fixed) => {
    const { html, protectedCount } = protectTerms(source, "en");

    expect(html).toBe(SPAN_OF(fixed));
    expect(protectedCount).toBe(1);
  });

  it("「元」前没有数字的不动：元旦不受金额保护影响", () => {
    expect(protectTerms("元旦快乐", "en")).toEqual({
      html: "元旦快乐",
      protectedCount: 0,
    });
  });

  it("超过九千九百九十九的中文数字不支持：一万块不保护", () => {
    expect(protectTerms("一万块", "en").protectedCount).toBe(0);
  });

  it.each(["一万五千元", "1万5千块", "收费一万五千元"])(
    "带「万」的金额超出范围整段不保护，不截出后半段：%s",
    (source) => {
      const { html, protectedCount } = protectTerms(source, "en");

      expect(protectedCount).toBe(0);
      expect(html).not.toContain("NZ$");
      expect(unprotect(html)).toBe(source);
    },
  );

  it("金额与术语同句各包各的 span", () => {
    const { html, protectedCount } = protectTerms("修剪草坪收费五十元", "en");

    expect(protectedCount).toBe(2);
    expect(html).toBe(
      `${SPAN_OF("trim")}草坪收费${SPAN_OF("NZ$50")}`,
    );
  });

  it("目标不是 en 时金额不保护", () => {
    expect(protectTerms("50元", "zh-CN").protectedCount).toBe(0);
  });

  it.each(["清理两块草坪", "一块地", "搬三块木板"])(
    "「块」后紧跟汉字是量词，不当金额：%s 不保护、往返不变",
    (source) => {
      const { html, protectedCount } = protectTerms(source, "en");

      expect(protectedCount).toBe(0);
      expect(html).not.toContain("NZ$");
      expect(unprotect(html)).toBe(source);
    },
  );

  it.each([
    ["三百块", SPAN_OF("NZ$300")],
    ["三百块，给现金", `${SPAN_OF("NZ$300")}，给现金`],
    ["300块。", `${SPAN_OF("NZ$300")}。`],
    ["五块钱", SPAN_OF("NZ$5")],
  ])("「块」后不是汉字或是「块钱」仍算金额：%s", (source, expected) => {
    const { html, protectedCount } = protectTerms(source, "en");

    expect(protectedCount).toBe(1);
    expect(html).toBe(expected);
  });
});

describe("protectTerms / unprotect：HTML 转义往返", () => {
  const SPECIAL = `a<b & "c" 'd'`;

  it("没有术语时只做转义：unprotect 还原原文", () => {
    const { html, protectedCount } = protectTerms(SPECIAL, "zh-CN");

    expect(protectedCount).toBe(0);
    expect(html).toBe("a&lt;b &amp; &quot;c&quot; &#39;d&#39;");
    expect(unprotect(html)).toBe(SPECIAL);
  });

  it("有术语也有特殊字符时：span 内是固定译法、其余转义，往返后特殊字符不变", () => {
    const source = `Grab <lawn> & trim`;
    const { html, protectedCount } = protectTerms(source, "zh-CN");

    expect(protectedCount).toBe(2);
    expect(html).toBe(
      `${SPAN_OF("抢单")} &lt;lawn&gt; &amp; ${SPAN_OF("修剪")}`,
    );
    // 往返后术语按表换成固定译法，特殊字符原样还原。
    expect(unprotect(html)).toBe(`抢单 <lawn> & 修剪`);
  });

  // review：HTML 格式下 Google 把 \n 当普通空白，会合并或去掉；有 span
  // 时换行转成 <br> 送翻，unprotect 再还原成 \n。
  it("多行原文命中术语时：换行转成 <br>，unprotect 往返后换行还在", () => {
    const source = "mow the lawn\ntrim the hedge";
    const { html, protectedCount } = protectTerms(source, "zh-CN");

    expect(protectedCount).toBe(2);
    expect(html).toContain("<br>");
    expect(html).not.toContain("\n");
    expect(unprotect(html)).toBe("割草 the lawn\n修剪 the hedge");
  });

  it("\\r\\n 也转成 <br>；unprotect 认 <br/>、<BR />", () => {
    const { html } = protectTerms("mow\r\ntrim", "zh-CN");

    expect(html).toBe(`${SPAN_OF("割草")}<br>${SPAN_OF("修剪")}`);
    expect(unprotect("a<br/>b<BR />c")).toBe("a\nb\nc");
  });

  it("unescape 支持数字实体（Google html 格式可能返回 &#39; 以外的写法）", () => {
    expect(unprotect(`it&#x27;s &#65;&amp;B`)).toBe("it's A&B");
  });

  it("unprotect 对单引号写法的 span 也生效（上游改写属性引号时兜底）", () => {
    expect(unprotect(`<span translate='no'>抢单</span>这份工`)).toBe(
      "抢单这份工",
    );
  });

  it("上游改写了 span（加属性、换标签）时残留标签被去掉，不漏给用户", () => {
    expect(
      unprotect('<span class="notranslate" translate="no">割草</span>和<font>修剪</font>'),
    ).toBe("割草和修剪");
    expect(unprotect("a &lt;b&gt; <SPAN>mow</SPAN>")).toBe("a <b> mow");
  });

  it("原文里长得很像 span 的文字被转义，unprotect 不会误删", () => {
    const source = `<span translate="no">fake</span>`;
    const { html } = protectTerms(source, "zh-CN");

    expect(html).toBe(
      "&lt;span translate=&quot;no&quot;&gt;fake&lt;/span&gt;",
    );
    expect(unprotect(html)).toBe(source);
  });

  // 恶意输入类别（控制字符、反斜杠、空串、超长串）走转义 / 反转义往返
  // 不变：protectTerms 不拒绝任何输入，但要保证任何字符串送翻前都不会
  // 破坏 HTML 结构、返回后原样还原。
  it.each([
    ...controlChars,
    ...slashBackslash,
    ...emptyAndLong,
  ])("转义往返不变：$label", ({ value }) => {
    const { html, protectedCount } = protectTerms(value, "en");

    expect(protectedCount).toBe(0);
    expect(unprotect(html)).toBe(value);
  });
});

describe("protectTerms：长词优先", () => {
  it("open home 整体命中一个 span，不被拆开", () => {
    const { html, protectedCount } = protectTerms("open home", "zh-CN");

    expect(protectedCount).toBe(1);
    expect(html).toBe(SPAN_OF("开放看房"));
  });

  // #3676：gasfitter licence 整体命中，不能被更短的 gasfitter 拆成
  // 「持牌燃气工 licence」；Credential 英文名 licensed gasfitter 也整体
  // 命中，不出现 licensed 被单独翻成「持牌」拼出「持牌持牌燃气工」。
  it("gasfitter licence 整体命中一个 span，不被 gasfitter 拆开", () => {
    const { html, protectedCount } = protectTerms(
      "He holds a gasfitter licence",
      "zh-CN",
    );

    expect(protectedCount).toBe(1);
    expect(html).toBe(`He holds a ${SPAN_OF("持牌燃气工")}`);
    expect(html).not.toContain("licence");
  });

  it("licensed gasfitter 整体命中，不剩 licensed 单独翻", () => {
    const { html, protectedCount } = protectTerms("Licensed Gasfitter", "zh-CN");

    expect(protectedCount).toBe(1);
    expect(html).toBe(SPAN_OF("持牌燃气工"));
    expect(html).not.toContain("Licensed");
  });
});

describe("protectTerms：其他目标语言不套术语表", () => {
  it("目标 mi 时不保护，只转义", () => {
    const { html, protectedCount } = protectTerms("Grab mow", "mi");

    expect(protectedCount).toBe(0);
    expect(html).toBe("Grab mow");
  });
});
