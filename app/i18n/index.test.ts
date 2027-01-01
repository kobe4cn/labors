import { describe, expect, it } from "vitest";

import { PRESET_CATEGORIES } from "~/core/category";
import { ZH_CN_KEPT_ENGLISH } from "./terms";

import { allMaliciousStrings, nonStrings } from "../test/malicious-inputs";
import {
  SUPPORTED_LANGS,
  categoryDisplayName,
  categoryNameKey,
  dictionaries,
  resolveLang,
  resolveStoredLang,
  t,
  type Lang,
  type MessageKey,
} from "./index";
import { ZH_CN_TERM_ALLOWLIST } from "./terms";

describe("i18n 字典", () => {
  // 遍历 SUPPORTED_LANGS 里每种非英文语言（#504）：以后加新语言时
  // 不用改这里，自动纳入检查。
  it.each(SUPPORTED_LANGS.filter((lang) => lang !== "en"))(
    "%s 与 en 的键集合一致",
    (lang) => {
      expect(Object.keys(dictionaries[lang]).sort()).toEqual(
        Object.keys(dictionaries.en).sort(),
      );
    },
  );

  it("每个键在每种语言下都有非空文案", () => {
    for (const lang of SUPPORTED_LANGS) {
      for (const [key, message] of Object.entries(dictionaries[lang])) {
        expect(message, `${lang} 缺少 ${key}`).toMatch(/\S/);
      }
    }
  });

  it("resolveLang 对未知语言回落到 en", () => {
    expect(resolveLang("fr")).toBe("en");
    expect(resolveLang(undefined)).toBe("en");
    // zh-TW 已删除（#584 2/2）：和其他非法值一样回落 en。近似值（大小写、
    // 整字转换、带空白）也都不认，严格匹配。
    expect(resolveLang("zh-TW")).toBe("en");
    expect(resolveLang("zh-tw")).toBe("en");
    expect(resolveLang("zh-Hant")).toBe("en");
    expect(resolveLang(" zh-TW")).toBe("en");
  });

  it("resolveLang 接受支持的语言", () => {
    expect(resolveLang("zh-CN")).toBe("zh-CN");
    expect(resolveLang("en")).toBe("en");
  });

  it("Grab 的 zh-CN 译名是「抢单」", () => {
    expect(t("zh-CN", "common.term.grab")).toBe("抢单");
  });

  // 发单确认页停留期间费率排期生效的提示（#3596）：body 不得重复 title
  // 同一句话，zh 用 GLOSSARY 术语「平台服务费」「支付手续费」，不出现「佣金」。
  it("发单确认页费率已更新提示 body 不重复 title，zh 用 GLOSSARY 术语（#3596）", () => {
    const enTitle = t("en", "requester.postJob.review.feeRatesChanged.title");
    const enBody = t("en", "requester.postJob.review.feeRatesChanged.body");
    expect(enBody).toMatch(/\S/);
    expect(enBody).toBe(
      "The Service Fee or Payment Fee has changed. Please check the new total below and confirm again.",
    );
    expect(enBody).not.toContain(enTitle);

    const zhTitle = t(
      "zh-CN",
      "requester.postJob.review.feeRatesChanged.title",
    );
    const zhBody = t("zh-CN", "requester.postJob.review.feeRatesChanged.body");
    expect(zhBody).toMatch(/\S/);
    expect(zhBody).toBe("平台服务费或支付手续费已调整，请核对下方新金额后再次确认。");
    expect(zhBody).not.toContain(zhTitle);
    expect(zhBody).toContain("平台服务费");
    expect(zhBody).toContain("支付手续费");
    expect(zhBody).not.toContain("佣金");
  });

  // 费率变动后确认步骤的发布按钮（#3722，FEE-032）：新 key 的中英值；
  // 原 key「仍按此价发布」/ "Post at this price" 不动（几十处 e2e 靠它定位）。
  it("费率变动后的发布按钮文案 publishAtNewTotal 中英值（#3722）", () => {
    expect(t("en", "requester.postJob.review.publishAtNewTotal")).toBe(
      "Post at the new total",
    );
    expect(t("zh-CN", "requester.postJob.review.publishAtNewTotal")).toBe(
      "按新金额发布",
    );
  });

  // #3809（I18N-006/008）：发单页设备校验提示的 zh-CN 用词与复选框标签一致——
  // 说「设备」，设备名逐个对照 common.equipment.*（含 GLOSSARY 的「Trailer」），
  // 不再叫「装备」「拖车」。en 不改。
  it("requester.postJob.error.equipmentInvalid 的 zh-CN 说「设备」并列出 common.equipment.* 的每个设备名，en 不改（#3809）", () => {
    const KEY = "requester.postJob.error.equipmentInvalid";
    // 先断言键在两种语言的字典里都在：缺键时 t 会回退，下面的断言才会空过。
    expect(Object.hasOwn(dictionaries["zh-CN"], KEY)).toBe(true);
    expect(Object.hasOwn(dictionaries.en, KEY)).toBe(true);
    expect(t("en", KEY)).toBe(
      "Choose equipment from the list (car, ute, van or trailer).",
    );

    const zh = t("zh-CN", KEY);
    expect(zh).toBe("请从列表里选择所需设备（轿车、Ute、厢式货车或 Trailer）。");
    expect(zh).toContain("设备");
    expect(zh).not.toContain("装备");
    expect(zh).not.toContain("拖车");

    // 复选框标签用的设备名（common.equipment.label 是组标题，不算）：提示里
    // 逐个出现，以后加新设备、提示没跟着列出来时这里变红。
    const equipmentNames = Object.entries(dictionaries["zh-CN"]).flatMap(
      ([key, name]) =>
        key.startsWith("common.equipment.") && key !== "common.equipment.label"
          ? [name]
          : [],
    );
    expect(equipmentNames.length).toBeGreaterThanOrEqual(1);
    expect(equipmentNames).toContain("Trailer");
    for (const name of equipmentNames) {
      expect(zh, name).toContain(name);
    }
  });

  it("费率页 0 费率的叫法与「不收」勾选框文案按列分开（#3723）", () => {
    // 服务费用短叫法（同 operator.categoryEdit.feeMode.off，#3426/#3480），
    // 支付手续费保持长叫法；勾选框文案里保留费用名，两个勾选框的可访问
    // 名称才能区分。
    expect(t("en", "operator.feeRates.form.serviceFeeOff")).toBe(
      "Don't charge Service Fee",
    );
    expect(t("en", "operator.feeRates.form.paymentFeeOff")).toBe(
      "Don't charge Payment Fee (covered by the platform)",
    );
    expect(t("zh-CN", "operator.feeRates.form.serviceFeeOff")).toBe(
      "平台服务费不收",
    );
    expect(t("zh-CN", "operator.feeRates.form.paymentFeeOff")).toBe(
      "支付手续费不收（平台承担）",
    );
    expect(t("en", "operator.feeRates.notCharged")).toBe(
      "Not charged (covered by the platform)",
    );
    expect(t("zh-CN", "operator.feeRates.notCharged")).toBe("不收（平台承担）");
    expect(t("en", "operator.categoryEdit.feeMode.off")).toBe("Not charged");
    expect(t("zh-CN", "operator.categoryEdit.feeMode.off")).toBe("不收");
  });

  it("Grab 拒绝文案 priceChanged 的中英文案（#853）", () => {
    expect(t("en", "worker.jobDetail.grabRejected.priceChanged")).toBe(
      "The price has changed. Please review the new price before grabbing.",
    );
    expect(t("zh-CN", "worker.jobDetail.grabRejected.priceChanged")).toBe(
      "价格已变更，请确认新价格后再抢。",
    );
  });

  it("Worker 侧开放阶段文案 openPhase 的中英文案（#1049），opensInMinutes 两语都保留 {minutes} 占位", () => {
    expect(t("en", "workerOpenPhase.grabRejected")).toBe(
      "This job is open to higher-tier workers first. Try again shortly.",
    );
    expect(t("zh-CN", "workerOpenPhase.grabRejected")).toBe(
      "这张工单目前只对更高 Tier 的工人开放，请稍后再试。",
    );
    // opensInMinutes 本票不使用（#744 的列表 / 详情展示用）：占位符
    // 丢了 split 拼接就会缺数，两语都断言带 {minutes}。
    expect(t("en", "workerOpenPhase.opensInMinutes")).toContain("{minutes}");
    expect(t("zh-CN", "workerOpenPhase.opensInMinutes")).toContain("{minutes}");
  });

  // #1115 拆 3/5（#1170）：Operator Job 列表 / 详情与开放阶段三个字典的
  // zh-CN 值改用既定译名（工单 / 发单方 / 工人），不再出现英文常用术语。
  // 键前缀恰好框住这三份字典（operator.payouts 等仍在等后续拆票，不在
  // 这里检查）；Category、Favorite、Priority Window 等保留的专有词不匹配。
  it("Operator Job 列表 / 详情与开放阶段的 zh-CN 值不含 Job / Worker / Requester（#1170）", () => {
    const scoped = Object.entries(dictionaries["zh-CN"]).filter(([key]) =>
      key.startsWith("operator.jobs.") ||
      key.startsWith("operator.jobDetail.") ||
      key.startsWith("operator.openPhases."),
    );
    expect(scoped.length).toBeGreaterThan(0);
    for (const [key, message] of scoped) {
      expect(message, `${key} 仍含英文术语`).not.toMatch(/Job|Worker|Requester/);
    }
  });

  // #1170：上一条只挡英文残留，这里钉住译名本身（错成别的中文也会红），
  // 并守住保留英文的 Favorite / Priority Window。
  it("Operator Job 列表 / 详情与开放阶段的 zh-CN 译名（#1170）", () => {
    expect(t("zh-CN", "operator.jobs.column.price")).toBe("工单价格");
    expect(t("zh-CN", "operator.jobs.column.worker")).toBe("工人");
    expect(t("zh-CN", "operator.jobDetail.section.worker")).toBe(
      "当前接单工人",
    );
    expect(t("zh-CN", "operator.jobDetail.field.price")).toBe("工单价格");
    expect(t("zh-CN", "operator.openPhases.description")).toBe(
      "设置新发布的工单先只对该发单方收藏的工人开放多久、再只对高等级工人开放多久，之后才对所有人公开。",
    );
    expect(t("zh-CN", "operator.openPhases.field.favoriteHelp")).toBe(
      "工单发布后的这段时间内，只有该发单方收藏的工人可以抢单。",
    );
    expect(t("zh-CN", "operator.openPhases.field.priorityHelp")).toBe(
      "Favorite 专属期过后的这段时间内，只有高等级工人可以抢单。",
    );
    expect(t("zh-CN", "operator.openPhases.field.favorite")).toBe(
      "Favorite 专属期（分钟）",
    );
    expect(t("zh-CN", "operator.openPhases.field.priority")).toBe(
      "Priority Window（分钟）",
    );
  });

  // #1026：Recovery 三种处理类型的 zh-CN 译名钉死（ADR 0012 的
  // 核销 / 收回 / 催收中，"Recovery" 保留英文不译）。
  it("Recovery 处理页三种处理类型的 zh-CN 译名（#1026）", () => {
    expect(t("zh-CN", "operator.recoveries.kind.write_off")).toBe("核销");
    expect(t("zh-CN", "operator.recoveries.kind.collection")).toBe("收回");
    expect(t("zh-CN", "operator.recoveries.kind.collecting")).toBe("催收中");
  });

  // #1163：Requester「我的工单」副标题涵盖 Organization 其他 Member 发的单，
  // 不能再是「你发布的所有工单 / Everything you have posted」的说法。
  it("Requester 我的工单副标题涵盖组织单的中英文案（#1163）", () => {
    expect(t("en", "requester.jobs.description")).toBe(
      "Jobs you and your Organizations have posted, newest first.",
    );
    expect(t("zh-CN", "requester.jobs.description")).toBe(
      "你和所在企业发布的工单，最新的在最前面。",
    );
  });

  // #1169：Operator 主体与评分字典的 zh-CN 译名逐条钉住——改回英文或错成
  // 别的中文都会红（多数页面的 render 测试不断言这些描述）。
  it("Operator 主体与评分的 zh-CN 译名（#1169）", () => {
    const expected: [MessageKey, string][] = [
      ["operator.shell.navLabel", "运营主导航"],
      [
        "operator.categories.description",
        "平台维护的工单 Category，按列表顺序展示。",
      ],
      [
        "operator.categoryEdit.description",
        "修改只影响之后发布的工单；已发布的工单仍按发布时保存的参数计算。",
      ],
      [
        "operator.categoryEdit.statusHelp",
        "停用后不能再选该 Category 发布新工单；已发布的工单不受影响。",
      ],
      [
        "operator.categoryNew.description",
        "新建的 Category 立即启用并排在现有 Category 最后，发布工单时马上可以选中。",
      ],
      [
        "operator.credentialTypes.description",
        "维护工人可以持有的 Credential 类型；停用只是不再被新使用，不会删除。",
      ],
      [
        "operator.credentials.description",
        "工人提交的待审核 Credential 申请，按提交时间从早到晚排。",
      ],
      ["operator.credentials.column.worker", "工人"],
      [
        "operator.tiers.description",
        "设置四个工人 Tier 各自的晋升条件与并发接单上限。",
      ],
      [
        "operator.payouts.description",
        "把所有已验收、未打款的工单价格一次打给对应工人。",
      ],
      ["operator.payouts.stat.workerCount", "待打款工人"],
      ["operator.payouts.column.workers", "工人数"],
      ["operator.payouts.confirm.workers", "打款工人："],
      ["requester.jobDetail.rating.title", "给工人评分"],
    ];
    for (const [key, value] of expected) {
      expect(t("zh-CN", key), key).toBe(value);
    }
  });

  // #1168（术语统一 1/5）：Requester 字典的 zh-CN 值不再出现「译成中文」
  // 栏的英文术语；Dispute、Variation、Call-out Fee、Organization 等保留的
  // 专有词不匹配。键前缀覆盖 requester.ts 与其他字典里 requester. 开头的键。
  // terms.ts 的允许清单（(key, term) 成对、带理由）按对放行：命中的词
  // 减去放行的词之后必须为空——同 key 的其他术语照常报。
  it("Requester 字典的 zh-CN 值不含 Job / Worker / Requester / Operator / Assignment（#1168）", () => {
    const scoped = Object.entries(dictionaries["zh-CN"]).filter(([key]) =>
      key.startsWith("requester."),
    );
    expect(scoped.length).toBeGreaterThan(0);
    for (const [key, message] of scoped) {
      const hits = new Set(
        message.match(/Job|Worker|Requester|Operator|Assignment/g) ?? [],
      );
      const allowed = new Set(
        ZH_CN_TERM_ALLOWLIST.filter((a) => a.key === key).map((a) => a.term),
      );
      const remaining = [...hits].filter((term) => !allowed.has(term));
      expect(remaining, `${key} 仍含英文术语`).toEqual([]);
    }
  });

  // #1168：上一条只挡英文残留，这里钉住 render 测试没断言到的译名（错成
  // 别的中文也会红），以及 Requester / Operator / Worker 三侧共用的徽章
  // common.status.disputed。
  it("Requester 字典与 Dispute 徽章的 zh-CN 译名（#1168）", () => {
    const expected: [MessageKey, string][] = [
      ["requester.shell.navLabel", "发单方主导航"],
      ["requester.shell.mobileNavLabel", "发单方手机导航"],
      ["requester.postJob.review.autoAcceptPrefix", "工人提交完工凭证后，"],
      ["requester.jobDetail.acceptance.payPrefix", "将向工人支付 "],
      [
        "requester.jobDetail.cancelJob.afterGrabBody",
        "工人还未签到，取消将退还这一单已托管的工单价格，平台服务费与支付手续费不退：",
      ],
      [
        "requester.jobDetail.cancelJob.stale",
        "打开页面后工单的状态或价格有变化，取消的金额可能不同。请查看更新后的金额再确认。",
      ],
      ["requester.jobDetail.dispute.resolved.payWorker", "全额付给工人。"],
      [
        "requester.jobDetail.dispute.escalateConflict",
        "这一单已无法在这里交运营终裁，刷新后查看最新状态。",
      ],
      ["requester.jobDetail.workerMark.title", "这位工人"],
      [
        "requester.jobDetail.workerMark.conflict",
        "这位工人已无法在这里标记，刷新后查看最新状态。",
      ],
      ["common.status.disputed", "Dispute 中"],
    ];
    for (const [key, value] of expected) {
      expect(t("zh-CN", key), key).toBe(value);
    }
  });

  // #3725（PAY-043）：补付付款页的失效说明复用 stale 键，新加的只有回
  // Job 详情页的链接文字，钉住中英两份（zh 译名按术语表 Job 写「工单」，
  // 上面的 #1168 扫描挡 requester.* 键里的英文残留）。
  it("requester.pay.topUp.expired.backToJob 的中英文案（#3725）", () => {
    expect(t("en", "requester.pay.topUp.expired.backToJob")).toBe(
      "Back to the Job",
    );
    expect(t("zh-CN", "requester.pay.topUp.expired.backToJob")).toBe(
      "回到工单详情",
    );
  });

  // #1171（术语统一 4/5）：Worker 字典的 zh-CN 值不再出现「译成中文」栏的
  // 英文术语；Dispute、Variation、Tier、Reliability、Credential、Service
  // Area 等保留的专有词不匹配。按词扫描，避免子串误伤（如 Grabed）；
  // 不分大小写、带复数和动词变形（Jobs、job、Grabbed、Check-ins）。
  it("Worker 字典的 zh-CN 值不含 Job / Worker / Requester / Operator / Assignment / Grab / Payout / Check-in（#1171）", () => {
    const scoped = Object.entries(dictionaries["zh-CN"]).filter(([key]) =>
      key.startsWith("worker."),
    );
    expect(scoped.length).toBeGreaterThan(0);
    for (const [key, raw] of scoped) {
      // 保留英文的专有词（terms.ts ZH_CN_KEPT_ENGLISH，如 Auto-Grab Rule）先剔掉再扫。
      const message = ZH_CN_KEPT_ENGLISH.reduce(
        (text, term) => text.split(term).join(" "),
        raw,
      );
      expect(message, `${key} 仍含英文术语`).not.toMatch(
        /\b(jobs?|workers?|requesters?|operators?|assignments?|grab(?:s|bed|bing)?|payouts?|check-?ins?)\b/i,
      );
    }
  });

  // #1171：钉住 Worker 侧 5 个新译名与 Operator 导航的 Dispute（错成别的
  // 中文也会红）。
  it("Worker 字典与 Operator 导航 Dispute 的 zh-CN 译名（#1171）", () => {
    const expected: [MessageKey, string][] = [
      ["worker.shell.navLabel", "工人主导航"],
      [
        "worker.assignment.variation.pending.hint",
        "发单方回应后才能提交完工凭证。",
      ],
      [
        "worker.assignment.variation.rejected.timeoutHint",
        "发单方未在 2 小时内回应，这条 Variation 超时视为拒绝。",
      ],
      [
        "worker.assignment.variation.error.amount.cumulativeCapExceeded",
        "改动太大，请让发单方另发一张工单。",
      ],
      ["worker.me.reliability.disputeLoss", "Dispute 败诉"],
      // #3130 免责退出徽章：Job 按译名表译成「工单」。
      [
        "worker.assignment.status.withdrewPenaltyFree",
        "已免责退出 · 工单已取消",
      ],
      ["common.nav.operator.disputes", "Dispute"],
    ];
    for (const [key, value] of expected) {
      expect(t("zh-CN", key), key).toBe(value);
    }
  });

  // #1171：「争议」一律写 Dispute（#1115 译名表），此后 zh-CN 字典的值里
  // 不再有「争议」。
  it("zh-CN 字典的值不含「争议」（#1171）", () => {
    for (const [key, message] of Object.entries(dictionaries["zh-CN"])) {
      expect(message, `${key} 仍写「争议」`).not.toContain("争议");
    }
  });

  // #2620：Dispute 队列来源列的 No-show 申诉文案。No-show 按 GLOSSARY
  // 保留英文（不译）。
  it("Operator Dispute 队列来源列 No-show 申诉的 en / zh-CN 文案（#2620）", () => {
    expect(t("en", "operator.disputes.origin.noShow")).toBe("No-show appeal");
    expect(t("zh-CN", "operator.disputes.origin.noShow")).toBe("No-show 申诉");
  });

  // #1171 对应验收标准 3：en 字典不受影响，6 个改动的键保持原文。
  it("en 字典的 6 个改动键保持原文（#1171）", () => {
    const expected: [MessageKey, string][] = [
      ["worker.shell.navLabel", "Worker main navigation"],
      [
        "worker.assignment.variation.pending.hint",
        "You can submit completion evidence once the requester responds.",
      ],
      [
        "worker.assignment.variation.rejected.timeoutHint",
        "The requester didn't respond within 2 hours, so this variation is treated as rejected.",
      ],
      [
        "worker.assignment.variation.error.amount.cumulativeCapExceeded",
        "This change is too big. Ask the Requester to post a new Job.",
      ],
      ["worker.me.reliability.disputeLoss", "Dispute lost"],
      ["common.nav.operator.disputes", "Dispute"],
    ];
    for (const [key, value] of expected) {
      expect(t("en", key), key).toBe(value);
    }
  });

  // #3724（#3658 的决定）：Category 编辑页支付手续费 off 的单选项叫法与
  // 只读项统一为「Not charged (covered by the platform)」；服务费 off 的
  // 短叫法与修改记录两个键都不动——修改记录靠这三个键按费用项区分长短
  // 叫法，改错任何一个都会红。
  it("Category 编辑页 feeMode / paymentFeeMode / feeHistory 的 off 文案（#3724）", () => {
    const expected: [MessageKey, string][] = [
      ["operator.categoryEdit.paymentFeeMode.off", "Not charged (covered by the platform)"],
      ["operator.categoryEdit.feeMode.off", "Not charged"],
      ["operator.categoryEdit.feeHistory.value.off", "Not charged (covered by the platform)"],
    ];
    for (const [key, value] of expected) {
      expect(t("en", key), key).toBe(value);
    }
    expect(t("zh-CN", "operator.categoryEdit.paymentFeeMode.off")).toBe(
      "不收（平台承担）",
    );
    expect(t("zh-CN", "operator.categoryEdit.feeMode.off")).toBe("不收");
    expect(t("zh-CN", "operator.categoryEdit.feeHistory.value.off")).toBe(
      "不收（平台承担）",
    );
  });

  // #1178：Worker 设置页短信说明补一句——打回返工通知也会发短信，但在免打扰
  // 时段内或每日上限为 0 时不发（中英文对齐，zh-CN 遵守 #1115 译名表）。
  it("worker.me.sms.description 在 en / zh-CN 下说明打回通知受免打扰与上限为 0 约束（#1178）", () => {
    expect(t("en", "worker.me.sms.description")).toBe(
      "We'll text you when a new job matches you. Set quiet hours (24-hour HH:MM, e.g. 22:00) and a daily cap; leave everything empty for no limits. Rework notices are texted too, except during quiet hours or when your daily cap is 0.",
    );
    expect(t("zh-CN", "worker.me.sms.description")).toBe(
      "有匹配你的新工单时我们会发短信通知。可设置免打扰时段（24 小时制 HH:MM，如 22:00）和每日短信上限，全部留空表示不限。打回返工通知也会发短信，但在免打扰时段内或每日上限为 0 时不发。",
    );
  });

  // #1374：Dispute 说明可以分行写（#1328 用户已决定），invalidCharacters 的
  // 报错不再说「写成一行、不要换行」，只提示特殊字符（中英文对齐）。
  it("Dispute 说明 invalidCharacters 的中英文案只提示特殊字符、不提换行（#1374）", () => {
    expect(
      t(
        "en",
        "worker.assignment.dispute.raise.error.statement.invalidCharacters",
      ),
    ).toBe(
      "The description contains characters that cannot be saved. Remove special characters and try again.",
    );
    expect(
      t(
        "zh-CN",
        "worker.assignment.dispute.raise.error.statement.invalidCharacters",
      ),
    ).toBe("说明里有无法保存的特殊字符，请删掉后再提交。");
  });

  // #1528 聊天入口 1/3：Worker Assignment 详情页的「聊天」入口与聊天页的
  // 返回详情链接。两个 key 放在 chat.*（入口在 Worker 和 Requester 两边的
  // 详情页上，不属于某个角色的字典）；zh-CN 按 GLOSSARY 的统一译名。
  it("chat.open / chat.backToDetail 在 en 和 zh-CN 下都有文案（#1528）", () => {
    expect(t("en", "chat.open")).toBe("Chat");
    expect(t("zh-CN", "chat.open")).toBe("聊天");
    expect(t("en", "chat.backToDetail")).toBe("Back to details");
    expect(t("zh-CN", "chat.backToDetail")).toBe("返回详情");
  });

  it("默认语言是英文", () => {
    expect(t("en", "common.term.grab")).toBe("Grab");
  });

  it("en 的标点键不含全角字符，zh-CN 用全角", () => {
    const fullWidth = /[\uFF00-\uFFEF\u3000-\u303F]/;
    for (const key of [
      "common.punct.colon",
      "common.punct.openParen",
      "common.punct.closeParen",
    ] as const) {
      expect(t("en", key)).not.toMatch(fullWidth);
      expect(t("zh-CN", key)).toMatch(fullWidth);
    }
    expect(t("en", "common.punct.colon")).toBe(": ");
  });

  it.each(PRESET_CATEGORIES.map((category) => category.id))(
    "预置 Category %s 的名称在每种语言下都有非空文案",
    (id) => {
      for (const lang of SUPPORTED_LANGS) {
        const message = t(lang, categoryNameKey(id));
        expect(message, `${lang} 缺少 category.name.${id}`).toMatch(/\S/);
        expect(message).not.toBe(t(lang, "category.unknown"));
      }
    },
  );

  it("指定 Category 的中英文名（#8 的决定译名）", () => {
    expect(t("en", categoryNameKey("plumbing"))).toBe("Plumbing");
    expect(t("zh-CN", categoryNameKey("plumbing"))).toBe("水暖");
    expect(t("en", categoryNameKey("end-of-tenancy-cleaning"))).toBe(
      "End-of-tenancy cleaning",
    );
    expect(t("zh-CN", categoryNameKey("end-of-tenancy-cleaning"))).toBe(
      "退租深度清洁",
    );
  });

  it.each([
    ["未知 id", "no-such-category"],
    ["空串", ""],
    ["原型上的键", "constructor"],
  ])("未知或非法 id（%s）回落到 category.unknown", (_label, id) => {
    expect(categoryNameKey(id)).toBe("category.unknown");
  });
});

describe("resolveStoredLang：读已存储的语言时映射旧值（#584）", () => {
  // 读取已存值（lang cookie、users.lang）的那一侧用 resolveStoredLang：
  // zh-TW 是去掉繁体前的旧存量值，按 zh-CN 显示。POST /lang 的校验不用
  // 它——zh-TW 已不合法，resolveLang 回落 en。
  it("旧值 zh-TW：按 zh-CN 显示；近似值不映射，回落 en", () => {
    expect(resolveStoredLang("zh-TW")).toBe("zh-CN");
    expect(resolveStoredLang("zh-tw")).toBe("en");
    expect(resolveStoredLang(" zh-TW")).toBe("en");
  });

  it("en 和 zh-CN 原样返回", () => {
    expect(resolveStoredLang("en")).toBe("en");
    expect(resolveStoredLang("zh-CN")).toBe("zh-CN");
  });

  it.each(allMaliciousStrings)("$label：非法值回落 en", ({ value }) => {
    expect(resolveStoredLang(value)).toBe("en");
  });

  it.each(nonStrings)("$label：非字符串回落 en", ({ value }) => {
    expect(resolveStoredLang(value)).toBe("en");
  });
});

describe("t：缺失翻译回退英文（#504）", () => {
  it("当前语言字典缺某个键时返回英文文案", () => {
    const key = "common.term.grab" as MessageKey;
    const saved = dictionaries["zh-CN"][key];
    try {
      delete dictionaries["zh-CN"][key];
      expect(t("zh-CN", key)).toBe("Grab");
    } finally {
      dictionaries["zh-CN"][key] = saved;
    }
  });

  it("语言值不在字典里（fr）时按英文返回，不抛错", () => {
    expect(t("fr" as Lang, "common.term.grab")).toBe("Grab");
  });
});

describe("t × 恶意输入用例集", () => {
  // 语言值来自 cookie / users.lang 一类不可信输入的转写（#504）：
  // 未知值、大小写不同、带空格、空串、非字符串时字典里查不到该语言，
  // 一律回退英文文案。去掉回退后这里会 TypeError（dictionaries[lang]
  // 是 undefined）或返回 undefined。
  const key = "common.term.grab" as MessageKey;

  it.each(allMaliciousStrings)("$label：回退英文文案", ({ value }) => {
    expect(t(value as Lang, key)).toBe(t("en", key));
  });

  it.each(nonStrings)("$label：回退英文文案，不抛错", ({ value }) => {
    expect(t(value as Lang, key)).toBe(t("en", key));
  });
});

describe("categoryDisplayName：取名回退 i18n → names → key（#362 / ADR 0008）", () => {
  it("预置 id 走 i18n 文案，即使 names 里另有值", () => {
    expect(
      categoryDisplayName("en", {
        id: "plumbing",
        names: { en: "Custom plumbing", "zh-CN": "自定义水暖" },
      }),
    ).toBe("Plumbing");
    expect(
      categoryDisplayName("zh-CN", {
        id: "plumbing",
        names: { en: "Custom plumbing", "zh-CN": "自定义水暖" },
      }),
    ).toBe("水暖");
  });

  it("names 只有当前语言的名称：用该名称", () => {
    expect(
      categoryDisplayName("en", { id: "test-hvac", names: { en: "HVAC" } }),
    ).toBe("HVAC");
  });

  it("names 只有其他语言的名称：回落到那种语言", () => {
    expect(
      categoryDisplayName("en", { id: "test-hvac", names: { "zh-CN": "暖通空调" } }),
    ).toBe("暖通空调");
    expect(
      categoryDisplayName("zh-CN", { id: "test-hvac", names: { en: "HVAC" } }),
    ).toBe("HVAC");
  });

  it("names 两种语言都有：用当前语言的名称", () => {
    expect(
      categoryDisplayName("en", {
        id: "test-hvac",
        names: { en: "HVAC", "zh-CN": "暖通空调" },
      }),
    ).toBe("HVAC");
    expect(
      categoryDisplayName("zh-CN", {
        id: "test-hvac",
        names: { en: "HVAC", "zh-CN": "暖通空调" },
      }),
    ).toBe("暖通空调");
  });

  it("当前语言的名称是空串时回落到其他语言", () => {
    expect(
      categoryDisplayName("en", {
        id: "test-hvac",
        names: { en: "  ", "zh-CN": "暖通空调" },
      }),
    ).toBe("暖通空调");
  });

  it.each([
    ["names 缺失", { id: "test-hvac" }],
    ["names 为空对象", { id: "test-hvac", names: {} }],
    ["所有语言的值都是空串", { id: "test-hvac", names: { en: "", "zh-CN": " " } }],
  ])("%s：回退到 key（id）", (_label, category) => {
    expect(categoryDisplayName("en", category)).toBe("test-hvac");
  });

  it("names 的值不是字符串：跳过该键，回退到 key", () => {
    expect(
      categoryDisplayName("en", {
        id: "test-hvac",
        names: { en: 42 as unknown as string },
      }),
    ).toBe("test-hvac");
  });

  it("id 是原型键（constructor / __proto__）：不命中原型，回退到 names / key", () => {
    // i18n 字典里没有这些键，不能把 Object.prototype.constructor 之类当文案。
    expect(categoryDisplayName("en", { id: "constructor" })).toBe("constructor");
    expect(categoryDisplayName("en", { id: "__proto__" })).toBe("__proto__");
    expect(
      categoryDisplayName("en", { id: "constructor", names: { en: "Custom" } }),
    ).toBe("Custom");
  });

  it("names 里继承来的原型键不算自有名称（Object.hasOwn）", () => {
    // Object.create 返回 any：显式标成 Record<string, string> 再传入，
    // 模拟「键在原型上、不在自有键里」的畸形输入。
    const inherited: Record<string, string> = Object.create({
      en: "Inherited EN",
      "zh-CN": "继承来的中文",
    });
    expect(categoryDisplayName("en", { id: "test-hvac", names: inherited })).toBe(
      "test-hvac",
    );
  });
});

// #2611：两种 No-show 通知的文案在每种语言下都带渲染时要替换的占位，
// 漏写 {title} / {points} 时通知里会缺 Job 标题或扣分数。
describe("No-show 通知文案（#2611）", () => {
  it.each(SUPPORTED_LANGS)("%s 的 Worker 通知带 {title} 与 {points}", (lang) => {
    const message = dictionaries[lang]["notifications.event.assignmentNoShowWorker"];
    expect(message).toContain("{title}");
    expect(message).toContain("{points}");
  });

  it.each(SUPPORTED_LANGS)("%s 的 Requester 通知带 {title}", (lang) => {
    const message = dictionaries[lang]["notifications.event.assignmentNoShow"];
    expect(message).toContain("{title}");
  });

  it("zh-CN 文案照 GLOSSARY 与译名表写 No-show、Reliability、工人、工单", () => {
    expect(t("zh-CN", "notifications.event.assignmentNoShowWorker")).toBe(
      "你在工单「{title}」上被判定 No-show，Reliability 扣 {points} 分。",
    );
    expect(t("zh-CN", "notifications.event.assignmentNoShow")).toBe(
      "工单「{title}」的工人未按时到场，请到工单详情处理。",
    );
  });
});

// #2732：No-show 申诉裁定通知的文案在每种语言下都带 {title} 占位，漏写
// 时通知里会缺 Job 标题；三条文案不复用 disputeResolved。
describe("No-show 申诉裁定通知文案（#2732）", () => {
  it.each(SUPPORTED_LANGS)("%s 的 Worker 申诉成立文案带 {title}", (lang) => {
    const message =
      dictionaries[lang]["notifications.event.noShowAppealResolved.overturned"];
    expect(message).toContain("{title}");
  });

  it.each(SUPPORTED_LANGS)("%s 的 Worker 申诉未成立文案带 {title}", (lang) => {
    const message =
      dictionaries[lang]["notifications.event.noShowAppealResolved.upheld"];
    expect(message).toContain("{title}");
  });

  it.each(SUPPORTED_LANGS)("%s 的 Requester 撤销文案带 {title}", (lang) => {
    const message = dictionaries[lang]["notifications.event.noShowOverturnedRequester"];
    expect(message).toContain("{title}");
  });

  // #3312（CAN-031）：申诉维持时 Requester 一侧也有一条，同样带 {title}。
  it.each(SUPPORTED_LANGS)("%s 的 Requester 维持文案带 {title}", (lang) => {
    const message = dictionaries[lang]["notifications.event.noShowUpheldRequester"];
    expect(message).toContain("{title}");
  });

  it("zh-CN 文案照 GLOSSARY 与译名表写 No-show、Reliability、工人、工单", () => {
    expect(
      t("zh-CN", "notifications.event.noShowAppealResolved.overturned"),
    ).toBe("你的 No-show 申诉成立，扣掉的 Reliability 已恢复（工单「{title}」）。");
    expect(
      t("zh-CN", "notifications.event.noShowAppealResolved.upheld"),
    ).toBe("你的 No-show 申诉未成立，No-show 维持（工单「{title}」）。");
    expect(t("zh-CN", "notifications.event.noShowOverturnedRequester")).toBe(
      "该工人的 No-show 已撤销，退款不受影响（工单「{title}」）。",
    );
    expect(t("zh-CN", "notifications.event.noShowUpheldRequester")).toBe(
      "该工人的 No-show 申诉未成立，No-show 维持（工单「{title}」）。",
    );
  });
});

// WAR-038（#3328）：Recovery 通知的文案在每种语言下都带渲染时要替换的
// {title} 占位，漏写时通知里会缺 Job 标题；金额不进文案（#27 的红线）。
// #3516 起另派返修确认也复用这条文案，金额红线同样适用。
describe("Recovery 通知文案（#3328）", () => {
  it.each(SUPPORTED_LANGS)("%s 的原工人文案带 {title} 且不带金额", (lang) => {
    const message = dictionaries[lang]["notifications.event.warrantyRecoveryRecorded"];
    expect(message).toContain("{title}");
    // 金额一概不出现（#27 的红线）：没有 {amount} 占位，也没有货币符号
    expect(message).not.toContain("{amount}");
    expect(message).not.toContain("$");
  });

  it("zh-CN 文案照 GLOSSARY 与译名表写工单、Recovery", () => {
    expect(t("zh-CN", "notifications.event.warrantyRecoveryRecorded")).toBe(
      "工单「{title}」的质保赔付已由平台先行支付，并为你记了一笔 Recovery，之后会从你的打款中扣回。",
    );
  });

  it("en 文案写明先行赔付与 Recovery 会从后续打款扣回", () => {
    expect(t("en", "notifications.event.warrantyRecoveryRecorded")).toBe(
      'The platform paid a warranty refund for job "{title}" and recorded a Recovery against you; it will be deducted from your future payouts.',
    );
  });
});

// WAR-046（#3663）：另派返修通知说明平台已安排其他工人返修，不能复用
// Guarantee 赔付文案（「The platform paid a warranty refund…」）。文案
// 带 {title}，退款、金额一概不出现（#27 的红线）。
describe("另派返修通知文案（#3663）", () => {
  it.each(SUPPORTED_LANGS)("%s 文案带 {title} 且不写退款、金额", (lang) => {
    const message =
      dictionaries[lang]["notifications.event.warrantyRepairReassigned"];
    expect(message).toContain("{title}");
    // 金额一概不出现（#27 的红线）：没有 {amount} 占位、amount 字样、
    // 货币符号，也没有任何金额数字（模板里连年份、数量都不带数字）。
    expect(message).not.toContain("{amount}");
    expect(message).not.toContain("amount");
    expect(message).not.toContain("Amount");
    expect(message).not.toContain("$");
    expect(message).not.toMatch(/\d/);
    // 父议题 WAR-046：不能写退款。
    expect(message).not.toContain("refund");
    expect(message).not.toContain("Refund");
    expect(message).not.toContain("退款");
    expect(message).not.toContain("金额");
  });

  it("zh-CN 文案说明平台已安排其他工人返修", () => {
    expect(t("zh-CN", "notifications.event.warrantyRepairReassigned")).toBe(
      "平台已为工单「{title}」安排其他工人返修。",
    );
  });

  it("en 文案说明平台已安排其他工人返修", () => {
    expect(t("en", "notifications.event.warrantyRepairReassigned")).toBe(
      'The platform has arranged another worker to carry out the warranty repair for "{title}".',
    );
  });
});

// VAR-009（#3688 拆 1）：Variation 到期未付款的两个 kind。文案带
// {title}，金额一概不出现（#27 的红线、ADR 0004）：不写金额数字、
// 货币符号，也不写退款（父议题明确不涉及退款）。
describe("Variation 到期未付款通知文案（#3759）", () => {
  it.each(SUPPORTED_LANGS)("%s 两条文案带 {title} 且不写金额、退款", (lang) => {
    for (const key of [
      "notifications.event.variationExpiredUnpaidRequester",
      "notifications.event.variationExpiredUnpaidWorker",
    ] as const) {
      const message = dictionaries[lang][key];
      expect(message).toContain("{title}");
      // 金额一概不出现（#27 的红线）：没有 {amount} 占位、amount 字样、
      // 货币符号，也没有任何金额数字（模板里连年份、数量都不带数字）。
      expect(message).not.toContain("{amount}");
      expect(message).not.toContain("amount");
      expect(message).not.toContain("Amount");
      expect(message).not.toContain("$");
      expect(message).not.toMatch(/\d/);
      // 父议题：不涉及退款。
      expect(message).not.toContain("refund");
      expect(message).not.toContain("Refund");
      expect(message).not.toContain("退款");
      expect(message).not.toContain("退回");
    }
  });

  it("zh-CN 发单方文案说明该 Variation 因未付款已过期", () => {
    expect(t("zh-CN", "notifications.event.variationExpiredUnpaidRequester")).toBe(
      "工单「{title}」的 Variation 因未付款已过期。",
    );
  });

  it("en 发单方文案说明该 Variation 因未付款已过期", () => {
    expect(t("en", "notifications.event.variationExpiredUnpaidRequester")).toBe(
      'The Variation for job "{title}" has expired without payment.',
    );
  });

  it("zh-CN 工人文案说明这部分追加工作不会付款、请勿继续", () => {
    expect(t("zh-CN", "notifications.event.variationExpiredUnpaidWorker")).toBe(
      "工单「{title}」的 Variation 因未付款已过期，这部分追加工作不会付款，请勿继续。",
    );
  });

  it("en 工人文案说明这部分追加工作不会付款、请勿继续", () => {
    expect(t("en", "notifications.event.variationExpiredUnpaidWorker")).toBe(
      'The Variation for job "{title}" has expired without payment; do not continue this additional work.',
    );
  });
});
