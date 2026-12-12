// missingCredentials（#624）的单测：按 required 顺序返回 Worker 缺少的
// Credential 类型 id。纯函数，valid 集合来自 validCredentialTypeIdsFor，
// 这里直接构造。
import { describe, expect, it } from "vitest";

import { missingCredentials } from "./credential-requirement";

describe("missingCredentials（#624）", () => {
  it("required 为 undefined（旧 Job 缺键）时不缺任何项", () => {
    expect(missingCredentials(undefined, new Set())).toEqual([]);
  });

  it("required 为空数组（不要求）时不缺任何项", () => {
    expect(missingCredentials([], new Set(["electrician"]))).toEqual([]);
  });

  it("部分缺少：只返回缺的那几项，持有的不出现", () => {
    expect(
      missingCredentials(
        ["electrician", "plumber", "gasfitter"],
        new Set(["plumber"]),
      ),
    ).toEqual(["electrician", "gasfitter"]);
  });

  it("全部持有：返回空数组", () => {
    expect(
      missingCredentials(
        ["electrician", "plumber"],
        new Set(["electrician", "plumber", "police-vetting"]),
      ),
    ).toEqual([]);
  });

  it("全部缺少：保持 required 的顺序", () => {
    expect(
      missingCredentials(
        ["gasfitter", "electrician", "plumber"],
        new Set<string>(),
      ),
    ).toEqual(["gasfitter", "electrician", "plumber"]);
  });

  it("required 里有重复项时：缺的项也只出现一次（按集合语义）", () => {
    expect(
      missingCredentials(["electrician", "electrician"], new Set()),
    ).toEqual(["electrician"]);
  });
});
