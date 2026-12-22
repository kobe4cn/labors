// linkHrefsByName 的契约：按链接自己的文字找（子元素标记不计入、属性
// 顺序不限），同名有多个时都返回，名字要完全相等，找不到是空数组。
import { describe, expect, it } from "vitest";

import {
  buttonTagsByName,
  formTags,
  imgSrcsByName,
  linkHrefsByName,
} from "./markup";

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

describe("buttonTagsByName / formTags", () => {
  // 取自外壳渲染结果的几种形状：退出按钮（文字直接是节点）、只带图标的图标
  // 按钮（没有文字）、名字只是前缀相同的按钮、文字里夹着子元素的按钮。
  const html = [
    '<form method="post" action="/logout"><button type="submit" class="btn">Sign out</button></form>',
    '<button type="button" aria-label="Account menu"><svg></svg><svg></svg></button>',
    '<button type="button">Sign out now</button>',
    '<button class="x" type="submit"><span>Sign</span> <span>out</span></button>',
    '<form method="post" action="/worker/me"></form>',
    "<div><button>Other</button></div>",
  ].join("");

  it("返回文字等于 name 的按钮整段标记：子元素标记不计入文字、属性顺序不限", () => {
    const found = buttonTagsByName(html, "Sign out");
    expect(found).toHaveLength(2);
    expect(found[0]).toBe(
      '<button type="submit" class="btn">Sign out</button>',
    );
    expect(found[1]).toBe(
      '<button class="x" type="submit"><span>Sign</span> <span>out</span></button>',
    );
  });

  it("名字要完全相等：前缀相同的按钮、没有文字的图标按钮都不算，找不到是空数组", () => {
    expect(buttonTagsByName(html, "Sign out now")).toHaveLength(1);
    expect(buttonTagsByName(html, "Sign out ")).toHaveLength(0);
    expect(buttonTagsByName(html, "Account menu")).toHaveLength(0);
    expect(buttonTagsByName(html, "退出登录")).toEqual([]);
    // 先确认标记里有按钮，上面的空数组才不是空过。
    expect(buttonTagsByName(html, "Other")).toHaveLength(1);
  });

  it("formTags 返回全部 form 的开标签，没有 form 时是空数组", () => {
    expect(formTags(html)).toEqual([
      '<form method="post" action="/logout">',
      '<form method="post" action="/worker/me">',
    ]);
    expect(formTags("<div><button type=\"submit\">Go</button></div>")).toEqual(
      [],
    );
  });
});

describe("imgSrcsByName", () => {
  it("按 alt 找 img，返回 src 列表；alt 不同或没有 alt 的不算", () => {
    const html =
      '<div><img src="/photos/a" alt="Worker profile photo" class="x"/>' +
      '<img alt="Other" src="/photos/b">' +
      '<img src="/photos/c"/>' +
      '<img class="y" alt="Worker profile photo" src="/photos/d"></div>';

    expect(imgSrcsByName(html, "Worker profile photo")).toEqual([
      "/photos/a",
      "/photos/d",
    ]);
    expect(imgSrcsByName(html, "Worker")).toEqual([]);
  });

  it("data-alt 之类的属性不当 alt", () => {
    expect(
      imgSrcsByName('<img data-alt="Worker" src="/x"/>', "Worker"),
    ).toEqual([]);
  });
});
