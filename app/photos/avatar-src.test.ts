// workerAvatarSrc（#2522）：只有形状合格的 selfieRef 才拼成 /photos/<ref>；
// 没有 verified 记录（null）或 ref 不合格（种子的 seed-selfie-*、路径穿越）
// 都按没有头像处理。
import { describe, expect, it } from "vitest";

import { workerAvatarSrc } from "./avatar-src";

const REF = "0f8fad5b-d9cb-469f-a165-70867728950e";

function storeReturning(ref: string | null) {
  const calls: string[] = [];
  return {
    calls,
    store: {
      currentAvatarRef: async (workerId: string) => {
        calls.push(workerId);
        return ref;
      },
    },
  };
}

describe("workerAvatarSrc", () => {
  it("合格的 UUID ref：返回 /photos/<ref>，按传入的 workerId 查一次", async () => {
    const { store, calls } = storeReturning(REF);
    expect(await workerAvatarSrc(store, "worker-1")).toBe(`/photos/${REF}`);
    expect(calls).toEqual(["worker-1"]);
  });

  it("没有 verified 记录（null）：返回 null", async () => {
    const { store } = storeReturning(null);
    expect(await workerAvatarSrc(store, "worker-1")).toBeNull();
  });

  it.each([
    "seed-selfie-worker-1",
    "../secret",
    `${REF}/../x`,
    REF.toUpperCase(),
    "",
  ])("不合格的 ref %j：返回 null，不拼进链接", async (ref) => {
    const { store } = storeReturning(ref);
    expect(await workerAvatarSrc(store, "worker-1")).toBeNull();
  });
});
