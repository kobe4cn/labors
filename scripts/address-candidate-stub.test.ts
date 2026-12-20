// routeLookupIdCandidate 按查询词脚本化候选的契约（#1158 拆 1/2）：慢响应
// （在途时间可控）、缺 postcode、键盘流程 ≥2 条字段完整；没匹配的查询词 /
// pxid 照旧 503（上游不可用）。每条都走真实的 AddressFinder 适配器打到桩
// 上——e2e 配 addressFinderEnv(stub) + 这个辅助后整条链路可用，正式代码
// 里没有 fake（vitest 排除了 e2e/**，所以单测放 scripts/，从 support 导入）。
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createAddressFinderLookup } from "../app/address/addressfinder.server";
import {
  KEYBOARD_CANDIDATES,
  KEYBOARD_QUERY,
  PARTIAL_CANDIDATE,
  PARTIAL_QUERY,
  routeLookupIdCandidate,
  SLOW_CANDIDATE,
  SLOW_DELAY_MS,
  SLOW_QUERY,
} from "../e2e/support/address-candidate";
import {
  startExternalApiStub,
  type ExternalApiStub,
} from "./external-api-stub";

let stub: ExternalApiStub;

beforeEach(async () => {
  stub = await startExternalApiStub();
  routeLookupIdCandidate(stub);
});

afterEach(async () => {
  await stub.close();
});

/** 真实适配器，上游指向本桩（同 address-finder-stub.test.ts 的写法）。 */
function stubbedLookup() {
  return createAddressFinderLookup({
    key: "stub-key",
    secret: "stub-secret",
    apiBase: new URL(stub.baseUrl),
  });
}

describe("routeLookupIdCandidate 的脚本化候选", () => {
  it("慢响应的查询词：适配器等满 SLOW_DELAY_MS 才拿到候选（在途时间可控）", async () => {
    const lookup = stubbedLookup();
    const startedAt = Date.now();

    await expect(lookup.suggest(SLOW_QUERY)).resolves.toEqual({
      ok: true,
      suggestions: [
        { id: SLOW_CANDIDATE.id, label: SLOW_CANDIDATE.label },
      ],
    });

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(SLOW_DELAY_MS);
  });

  it("缺 postcode 的候选：details 解析出空 postcode，其余字段与坐标照常", async () => {
    await expect(stubbedLookup().details(PARTIAL_CANDIDATE.id)).resolves.toEqual(
      {
        ok: true,
        address: {
          street: PARTIAL_CANDIDATE.street,
          suburb: PARTIAL_CANDIDATE.suburb,
          city: PARTIAL_CANDIDATE.city,
          postcode: "",
          coordinates: {
            lat: Number(PARTIAL_CANDIDATE.y),
            lng: Number(PARTIAL_CANDIDATE.x),
          },
        },
      },
    );
  });

  it("键盘流程的查询词：≥2 条候选，每条的 details 字段齐全", async () => {
    const lookup = stubbedLookup();
    const suggest = await lookup.suggest(KEYBOARD_QUERY);

    expect(suggest.ok).toBe(true);
    if (!suggest.ok) return;
    expect(suggest.suggestions.length).toBeGreaterThanOrEqual(2);
    expect(suggest.suggestions).toEqual(
      KEYBOARD_CANDIDATES.map(({ id, label }) => ({ id, label })),
    );

    for (const candidate of KEYBOARD_CANDIDATES) {
      await expect(lookup.details(candidate.id)).resolves.toEqual({
        ok: true,
        address: {
          street: candidate.street,
          suburb: candidate.suburb,
          city: candidate.city,
          postcode: candidate.postcode,
          coordinates: {
            lat: Number(candidate.y),
            lng: Number(candidate.x),
          },
        },
      });
    }
  });

  it("没匹配到的查询词与 pxid 照旧 unavailable（503）", async () => {
    const lookup = stubbedLookup();

    await expect(lookup.suggest("1 Queen")).resolves.toEqual({ ok: false });
    await expect(lookup.suggest("99 Nowhere")).resolves.toEqual({ ok: false });
    await expect(lookup.details("2-.F.1W.p.unknown")).resolves.toEqual({
      ok: false,
    });
  });
});
