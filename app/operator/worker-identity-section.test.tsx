// WorkerIdentitySection 的渲染测试（#2649，15b/15）：证件照未删时渲染
// 证件照与自拍两张 <img>（src 是 /photos/<ref>）、已删时不渲染证件照
// <img> 而显示「已删除」（自拍不受删除规则影响）、解不开的密文显示
// 「无法解密」、没有记录时整个区块只显示「未提交」。服务端渲染断言的
// 写法照 app/routes/requester.jobs.render.test.tsx。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  WorkerIdentitySection,
  type WorkerIdentityView,
} from "./worker-identity-section";

const ID_PHOTO_REF = "0f8fad5b-d9cb-469f-a165-70867728950e";
const SELFIE_REF = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

const view = (overrides?: Partial<WorkerIdentityView>): WorkerIdentityView => ({
  status: "verified",
  pendingResubmission: false,
  details: {
    documentType: "passport",
    expiresOn: "2030-01-01",
    idPhotoDeleted: false,
    idPhotoSrc: `/photos/${ID_PHOTO_REF}`,
    selfieSrc: `/photos/${SELFIE_REF}`,
    legalName: { kind: "text", value: "Serena Worker" },
    idNumber: { kind: "text", value: "E1234567" },
  },
  hold: null,
  ...overrides,
});

describe("WorkerIdentitySection", () => {
  it("证件照未删：渲染证件照与自拍两张 <img>，src 是 /photos/<ref>", () => {
    const html = renderToStaticMarkup(
      <WorkerIdentitySection lang="en" identity={view()} />,
    );

    expect(html).toContain(`src="/photos/${ID_PHOTO_REF}"`);
    expect(html).toContain(`src="/photos/${SELFIE_REF}"`);
    expect(html).toContain("ID photo submitted by the Worker");
    // 已解密的明文与状态、字段标签一起下发（本页就是解密的出口）。
    expect(html).toContain("Serena Worker");
    expect(html).toContain("E1234567");
    expect(html).toContain("Identity verification");
  });

  it("证件照已删：不渲染证件照 <img>、显示「已删除」，自拍 <img> 还在", () => {
    const html = renderToStaticMarkup(
      <WorkerIdentitySection
        lang="en"
        identity={view({
          details: { ...view().details!, idPhotoDeleted: true, idPhotoSrc: null },
        })}
      />,
    );

    // 先断言区块与自拍还在（照片区确实渲染了），再做否定断言。
    expect(html).toContain(`src="/photos/${SELFIE_REF}"`);
    expect(html).toContain("ID photo deleted");
    expect(html).not.toContain(`src="/photos/${ID_PHOTO_REF}"`);
  });

  it("没有核验记录：只显示「未提交」，没有照片与字段", () => {
    const html = renderToStaticMarkup(
      <WorkerIdentitySection
        lang="en"
        identity={view({ status: "none", details: null })}
      />,
    );

    expect(html).toContain("Not submitted");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("Serena Worker");
  });

  it("解不开的密文：该字段显示「无法解密」，不显示明文", () => {
    const html = renderToStaticMarkup(
      <WorkerIdentitySection
        lang="en"
        identity={view({
          details: { ...view().details!, legalName: { kind: "undecryptable" } },
        })}
      />,
    );

    expect(html).toContain("Cannot be decrypted");
    expect(html).not.toContain("Serena Worker");
    // 另一项不受影响。
    expect(html).toContain("E1234567");
  });

  it("中文界面：标题、字段标签与状态是中文", () => {
    const html = renderToStaticMarkup(
      <WorkerIdentitySection lang="zh-CN" identity={view()} />,
    );

    expect(html).toContain("身份核验");
    expect(html).toContain("证件类型");
    expect(html).toContain("有效期");
    expect(html).toContain("法定姓名");
    expect(html).toContain("证件号码");
    expect(html).toContain("已通过");
  });
});
