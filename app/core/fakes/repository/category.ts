// 内存 Repository 的 Category 部分（#466 从 fakes.ts 拆出）。

import { PRESET_CATEGORIES } from "../../category";
import type { Category, CategoryRepository, CreateCategoryResult } from "../../ports";
import { InMemoryLedgerStore } from "./ledger";

/** Category 的嵌套结构（费率、Price Guide、names）也要复制，防止外部改到存储。 */
function copyCategory(category: Category): Category {
  return {
    ...category,
    serviceFeeRate: { ...category.serviceFeeRate },
    ...(category.priceGuide === undefined
      ? {}
      : { priceGuide: { ...category.priceGuide } }),
    // names 浅拷贝成新对象：调用方改副本不动存储（ADR 0008）。
    ...(category.names === undefined ? {} : { names: { ...category.names } }),
  };
}

/** Category 层（#466）。 */
export class InMemoryCategoryStore extends InMemoryLedgerStore implements CategoryRepository {
  /**
   * 构造时装入预置 Category 的副本：与迁移后的 PostgreSQL 状态一致，
   * 业务测试不用先 seed 就能读预置（reset 也不清，预置是长期数据）。
   */
  protected readonly categories = new Map<string, Category>(
    PRESET_CATEGORIES.map((category) => [category.id, copyCategory(category)]),
  );

  async listCategories(): Promise<Category[]> {
    // 按 sortOrder 升序、同序按 id 升序（码点比较，对齐 PG 的
    // ORDER BY sort_order, id）；并发 / 乱序写入也不影响列表顺序。
    return [...this.categories.values()]
      .sort((a, b) => {
        if (a.sortOrder !== b.sortOrder) {
          return a.sortOrder - b.sortOrder;
        }
        if (a.id < b.id) return -1;
        if (a.id > b.id) return 1;
        return 0;
      })
      .map(copyCategory);
  }

  async getCategory(id: string): Promise<Category | undefined> {
    const category = this.categories.get(id);
    return category === undefined ? undefined : copyCategory(category);
  }

  async saveCategory(category: Category): Promise<Category> {
    const stored = copyCategory(category);
    this.categories.set(category.id, stored);
    return copyCategory(stored);
  }

  async createCategory(category: Category): Promise<CreateCategoryResult> {
    // 只插入（#363）：id 已存在时不动已有行。
    if (this.categories.has(category.id)) {
      return { ok: false, reason: "duplicate-id" };
    }
    const stored = copyCategory(category);
    this.categories.set(category.id, stored);
    return { ok: true, category: copyCategory(stored) };
  }
}
