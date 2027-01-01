import { describe, expect, it } from "vitest";

import { AUDIT_ACTIONS } from "../core/audit-log";
import { dictionaries } from "./index";

// 审计记录页字典（#3176）：AUDIT_ACTIONS 每个码都要有中英文标签。标签
// 直接展示给运营（#3177 渲染），缺了会渲染 undefined，照抄码本身的标签
// 也没有意义，三种情况都挡住。键集合的中英文一致性由 zh-CN 字典的
// Record<keyof typeof en, string> 在编译期保证，这里只锁运行期内容。
describe("operator-audit-log 字典", () => {
  const en = dictionaries.en;
  const zhCN = dictionaries["zh-CN"];

  it("AUDIT_ACTIONS 每个码都有 en / zh-CN 标签，非空且不等于码本身", () => {
    for (const action of AUDIT_ACTIONS) {
      const key = `operator.auditLog.action.${action}`;
      const enLabel = en[key];
      const zhLabel = zhCN[key];
      expect(enLabel, `${key} 缺 en 标签`).toBeTruthy();
      expect(enLabel!.trim().length).toBeGreaterThan(0);
      expect(enLabel).not.toBe(action);
      expect(zhLabel, `${key} 缺 zh-CN 标签`).toBeTruthy();
      expect(zhLabel!.trim().length).toBeGreaterThan(0);
      expect(zhLabel).not.toBe(action);
    }
  });

  it("页面文案键两种语言都齐全：导航、标题、七个表头、「系统」「平台」「—」、筛选（#3178）", () => {
    const keys = [
      "common.nav.operator.auditLog",
      "operator.auditLog.metaTitle",
      "operator.auditLog.title",
      "operator.auditLog.column.occurredAt",
      "operator.auditLog.column.actor",
      "operator.auditLog.column.action",
      "operator.auditLog.column.subject",
      "operator.auditLog.column.object",
      "operator.auditLog.column.scope",
      "operator.auditLog.column.reason",
      "operator.auditLog.actor.system",
      "operator.auditLog.scope.platform",
      "operator.auditLog.none",
      "operator.auditLog.empty",
      "operator.auditLog.filter.title",
      "operator.auditLog.filter.action",
      "operator.auditLog.filter.allActions",
      "operator.auditLog.filter.from",
      "operator.auditLog.filter.to",
      "operator.auditLog.filter.submit",
      "operator.auditLog.filter.actorPrefix",
      "operator.auditLog.filter.subjectPrefix",
      "operator.auditLog.filter.actionPrefix",
      "operator.auditLog.filter.fromPrefix",
      "operator.auditLog.filter.toPrefix",
      "operator.auditLog.filter.removeAria",
      "operator.auditLog.emptyFiltered",
    ] as const;
    for (const key of keys) {
      expect(en[key], `${key} 缺 en 文案`).toBeTruthy();
      expect(zhCN[key], `${key} 缺 zh-CN 文案`).toBeTruthy();
    }
  });

  // #3709：企业单上标记 / 撤销 Worker 的两个动作码。上面的循环只保证
  // 「有标签」，标签直接展示给运营，这里锁住具体文案（中文沿用界面现行
  // 译法「收藏」「拉黑」）。
  it("企业单上标记 / 撤销 Worker 的两个动作码（#3709）中英文标签", () => {
    expect(en["operator.auditLog.action.requesterMark.set"]).toBe(
      "Worker mark set",
    );
    expect(en["operator.auditLog.action.requesterMark.remove"]).toBe(
      "Worker mark removed",
    );
    expect(zhCN["operator.auditLog.action.requesterMark.set"]).toBe(
      "标记工人（收藏 / 拉黑）",
    );
    expect(zhCN["operator.auditLog.action.requesterMark.remove"]).toBe(
      "撤销工人标记",
    );
  });
});
