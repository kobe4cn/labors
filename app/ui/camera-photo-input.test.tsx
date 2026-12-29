// CameraPhotoInput 渲染与 mergeFiles 测试（#411）：SSR（hydrate 前）输出
// 带 name、accept、capture 的原生 input，Field 的 label 能关联到它；
// mergeFiles 按序累加、跳过空文件、截到上限、沿用原 File（lastModified
// 不丢）。#3311：一次选择超过上限时页面出现「最多 n 张」提示——判定的
// 纯函数 selectionTruncated 在这里单测；提示的出现 / 消失发生在
// onChange（DataTransfer，Node 没有），没有 jsdom，由 e2e / 浏览器验收
// 覆盖，SSR 只断言初始渲染不带提示。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Field } from "./field";
import {
  CameraPhotoInput,
  mergeFiles,
  selectionTruncated,
} from "./camera-photo-input";

function attr(html: string, name: string): string {
  const match = html.match(new RegExp(`${name}="([^"]+)"`));
  if (!match) throw new Error(`${name} not found in ${html}`);
  return match[1];
}

function renderInput(props?: Partial<Parameters<typeof CameraPhotoInput>[0]>) {
  return renderToStaticMarkup(
    <CameraPhotoInput
      name="photo"
      lang="en"
      id="photo-input"
      aria-describedby={undefined}
      aria-invalid={undefined}
      disabled={false}
      {...props}
    />,
  );
}

describe("mergeFiles", () => {
  it("把新拍的文件按顺序追加到已拍文件后面", () => {
    const first = new File(["a"], "a.jpg", { lastModified: 1000 });
    const second = new File(["b"], "b.jpg", { lastModified: 2000 });
    expect(mergeFiles([first], [second], 10)).toEqual([first, second]);
  });

  it("沿用原来的 File 对象，lastModified 不丢", () => {
    const first = new File(["a"], "a.jpg", { lastModified: 1111111 });
    const second = new File(["b"], "b.jpg", { lastModified: 2222222 });
    const merged = mergeFiles([], [first, second], 10);
    expect(merged.map((file) => file.lastModified)).toEqual([1111111, 2222222]);
    expect(merged[0]).toBe(first);
    expect(merged[1]).toBe(second);
  });

  it("超过上限时截到 max，只用 added 里靠前的文件", () => {
    const files = [1, 2, 3, 4, 5].map((n) => new File([String(n)], `${n}.jpg`));
    expect(mergeFiles([files[0]!], [files[1]!, files[2]!, files[3]!], 3)).toEqual(
      [files[0]!, files[1]!, files[2]!],
    );
    expect(mergeFiles([], files, 3)).toEqual([files[0]!, files[1]!, files[2]!]);
  });

  it("跳过空文件，空文件也不占上限名额", () => {
    const empty = new File([], "empty.jpg", { lastModified: 3000 });
    const real = new File(["b"], "b.jpg", { lastModified: 4000 });
    expect(mergeFiles([], [empty, real], 1)).toEqual([real]);
  });
});

describe("selectionTruncated（#3311：一次选择超过上限时提示）", () => {
  const photos = (count: number) =>
    Array.from({ length: count }, (_, i) => new File([String(i)], `${i}.jpg`));
  const empty = () => new File([], "empty.jpg");

  // 空文件不占名额（mergeFiles 同一约定），非空文件数才和上限比。
  it("非空文件数使总数超过上限时为 true", () => {
    expect(selectionTruncated([], photos(11), 10)).toBe(true);
    // 已有 8 张，再选 4 张非空 → 12 > 10。
    expect(selectionTruncated(photos(8), photos(4), 10)).toBe(true);
    // 混着空文件：3 张非空 + 1 张空，8 + 3 = 11 > 10。
    expect(selectionTruncated(photos(8), [...photos(3), empty()], 10)).toBe(
      true,
    );
  });

  it("恰好到上限或未到上限时为 false", () => {
    expect(selectionTruncated([], photos(10), 10)).toBe(false);
    expect(selectionTruncated(photos(8), photos(2), 10)).toBe(false);
    // 空文件夹在中间不占名额：8 + 2 非空 = 10，恰好满、不算截断。
    expect(
      selectionTruncated(photos(8), [photos(1)[0]!, empty(), photos(1)[0]!], 10),
    ).toBe(false);
  });

  it("已满再选：只看非空文件——全是空文件不算截断", () => {
    expect(selectionTruncated(photos(10), [empty(), empty()], 10)).toBe(false);
    expect(selectionTruncated(photos(10), [empty(), photos(1)[0]!], 10)).toBe(
      true,
    );
  });
});

describe("CameraPhotoInput SSR（hydrate 前）", () => {
  // 签到（photo）与完工（photos）共用这一个组件，两个 name 都要带齐属性。
  it.each([{ name: "photo" }, { name: "photos" }])(
    "$name 的原生 input 带 name、accept=image/*、capture=environment、multiple",
    ({ name }) => {
      const html = renderInput({ name });
      const input = html.slice(0, html.indexOf(">") + 1);
      expect(input).toContain('type="file"');
      expect(input).toContain(`name="${name}"`);
      expect(input).toContain('accept="image/*"');
      expect(input).toContain('capture="environment"');
      expect(input).toContain("multiple");
      expect(input).not.toContain("required");
    },
  );

  it("required 传 true 时原生 input 带 required（关掉 JS 的退路）", () => {
    expect(renderInput({ required: true })).toContain("required");
  });

  // #3311：截断提示只在 hydrate 后 onChange 里截断了选择时出现；初始
  // 渲染（SSR 与 hydrate 前的 markup）不得出现。
  it("初始渲染不出现截断提示", () => {
    expect(renderInput()).not.toContain("Up to 10");
    expect(renderInput({ lang: "zh-CN" })).not.toContain("最多 10 张");
  });

  it("Field 的 label for 等于拍照 input 的 id（e2e 用 getByLabel 断言可见）", () => {
    const html = renderToStaticMarkup(
      <Field label="Photo at pickup">
        {(control) => (
          <CameraPhotoInput name="photo" lang="en" required {...control} />
        )}
      </Field>,
    );
    const inputId = attr(html, "id");
    expect(html).toContain(`for="${inputId}"`);
    expect(html).toContain(">Photo at pickup</label>");
    expect(html).toContain('capture="environment"');
  });
});
