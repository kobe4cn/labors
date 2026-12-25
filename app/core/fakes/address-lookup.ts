import type {
  AddressDetails,
  AddressLookup,
  AddressSuggestion,
} from "../ports";

/**
 * 地址补全替身（#828）：只给测试用（app/no-fakes-in-production.test.ts
 * 守着正式代码不得引用）。构造时传入候选和详情表；suggest 按 label
 * 子串（大小写不敏感）过滤候选，details 查表。setUnavailable() 切成
 * 「不可用」：两个方法都返回 { ok: false }，模拟没配 Key 或上游故障。
 */
export class FakeAddressLookup implements AddressLookup {
  private unavailable = false;
  /** 记录调用参数，供断言页面传了什么。 */
  readonly suggestQueries: string[] = [];
  /** 每次 suggest 带的 regionCode（没传时是 undefined），与 suggestQueries
   *  一一对应（#2856）：断言路由只推得出大区才传、且不下发浏览器。 */
  readonly suggestRegionCodes: (string | undefined)[] = [];
  readonly detailsIds: string[] = [];

  constructor(
    private readonly suggestions: readonly AddressSuggestion[] = [],
    private readonly addresses: Readonly<Record<string, AddressDetails>> = {},
  ) {}

  /** 切成「不可用」：之后两个方法都返回 { ok: false }。 */
  setUnavailable(): void {
    this.unavailable = true;
  }

  async suggest(
    query: string,
    options?: { regionCode?: string },
  ): Promise<
    { ok: true; suggestions: AddressSuggestion[] } | { ok: false }
  > {
    this.suggestQueries.push(query);
    this.suggestRegionCodes.push(options?.regionCode);
    if (this.unavailable) return { ok: false };
    const needle = query.trim().toLowerCase();
    return {
      ok: true,
      suggestions: this.suggestions.filter((suggestion) =>
        suggestion.label.toLowerCase().includes(needle),
      ),
    };
  }

  async details(
    id: string,
  ): Promise<{ ok: true; address: AddressDetails } | { ok: false }> {
    this.detailsIds.push(id);
    if (this.unavailable) return { ok: false };
    const address = this.addresses[id];
    return address === undefined ? { ok: false } : { ok: true, address };
  }
}
