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
  ): Promise<
    { ok: true; suggestions: AddressSuggestion[] } | { ok: false }
  > {
    this.suggestQueries.push(query);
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
