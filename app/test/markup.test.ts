// linkHrefsByName 的契约：按链接自己的文字找（子元素标记不计入、属性
// 顺序不限），同名有多个时都返回，名字要完全相等，找不到是空数组。
import { describe, expect, it } from "vitest";

import { linkHrefsByName } from "./markup";

describe("linkHrefsByName", () => {
  // 取自页面渲染结果的几种形状：按钮样式的链接（class 在 href 前 / 后
  // 都有）、带图标的链接、名字只是前缀相同的链接、同名的第二个链接。
  const html = [
    '<div><a href="/worker/assignments" class="btn">Back to my assignments</a>',
    '<a class="btn" href="/assignments/a-1/chat">Chat</a>',
    '<a href="/requester/jobs/j-1"><svg aria-hidden="true"><path d=""/></svg>',
    "<span>Back to details</span></a>",
    '<a href="/chat-log">Chat log</a>',
    '<a href="/other">Chat</a>',
    "</div>",
  ].join("");

  it("返回文字等于 name 的链接的 href：子元素标记不计入文字，属性顺序不限", () => {
    expect(linkHrefsByName(html, "Back to details")).toEqual([
      "/requester/jobs/j-1",
    ]);
    expect(linkHrefsByName(html, "Back to my assignments")).toEqual([
      "/worker/assignments",
    ]);
  });

  it("同名链接有多个时都返回（调用方断言恰好一个）", () => {
    expect(linkHrefsByName(html, "Chat")).toEqual([
      "/assignments/a-1/chat",
      "/other",
    ]);
  });

  it("名字要完全相等：前缀相同的链接不算，找不到是空数组", () => {
    expect(linkHrefsByName(html, "Chat log")).toEqual(["/chat-log"]);
    expect(linkHrefsByName(html, "Chat ")).toEqual([]);
    expect(linkHrefsByName(html, "Back to")).toEqual([]);
    expect(linkHrefsByName(html, "no such link")).toEqual([]);
  });
});
