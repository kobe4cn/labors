// 客户端包不含 suburb 大表（#2459）：nz-suburbs 靠所有调用方动态 import 才
// 没进客户端包，把表（或任何引用它的模块）静态 import 进客户端模块时
// smoke:prod 调这里的检查变红。递归扫目录下全部文件（不限 .js：.map、
// .css、.json 等产物一起查），比对两个冷门城区名当特征串——普通的
// 「Auckland」会撞上业务文案。测试见 scripts/client-bundle-leak.test.ts。
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

export const SUBURB_TABLE_MARKERS = ["Manukau Heads", "Conifer Grove"] as const;

/** 返回 root 下含特征串的文件（相对 root、用 / 分隔），按名称排序。 */
export async function findSuburbTableLeaks(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const hits: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const text = await readFile(path, "latin1");
    if (SUBURB_TABLE_MARKERS.some((marker) => text.includes(marker))) {
      hits.push(relative(root, path).split(sep).join("/"));
    }
  }
  return hits.sort();
}
