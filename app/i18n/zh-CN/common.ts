// 简体中文字典，与 en/common.ts 的键集合一致（类型 Record<MessageKey, string> 强制齐全）。
// 译名按 #39 上 sandcastle:decided 评论的统一译名表。
import type { MessageKey } from "../index";

const zhCN: Record<MessageKey, string> = {
  // Dev 切换器
  "common.switcher.user": "用户",
  "common.switcher.lang": "语言",
  "common.switcher.submit": "切换",
  "common.lang.en": "English",
  "common.lang.zh-CN": "简体中文",
  // Punctuation（标点也走字典，避免英文界面出现全角符号）
  "common.punct.colon": "：",
  "common.punct.openParen": "（",
  "common.punct.closeParen": "）",
  // 预置用户
  "common.user.requester-1": "发单方 1",
  "common.user.worker-1": "工人 1",
  "common.user.worker-2": "工人 2",
  "common.user.operator-1": "运营 1",
  "common.user.unknown": "未知用户",
  // 角色
  "common.role.requester": "发单方",
  "common.role.worker": "工人",
  "common.role.operator": "运营",
  // 开发首页
  "common.dev.title": "开发首页",
  "common.dev.currentUser": "当前用户",
  "common.dev.entry.requester": "发单方页面",
  "common.dev.entry.worker": "工人页面",
  "common.dev.entry.operator": "运营页面",
  // 界面共用
  "common.ui.loading": "加载中",
  // 领域术语
  "common.term.job": "工单",
  "common.term.grab": "抢单",
  "common.term.assignment": "我抢到的工单",
  "common.term.checkIn": "到场签到",
  "common.term.beforePhoto": "开工前照片",
  "common.term.completionEvidence": "完工凭证",
  "common.term.acceptance": "验收",
  "common.term.accept": "确认验收",
  "common.term.jobPrice": "工单价格",
  "common.term.serviceFee": "平台服务费",
  "common.term.payout": "打款",
  "common.term.timeWindow": "时间窗口",
  // 工单状态
  "common.status.open": "可抢",
  "common.status.grabbed": "已抢单",
  "common.status.checkedIn": "已签到",
  "common.status.evidenceSubmitted": "已提交完工凭证",
  "common.status.accepted": "已验收",
  "common.status.paidOut": "已打款",
  "common.status.cancelled": "已取消",
  "common.status.rejected": "已拒绝",
  // 价格
  "common.price.total": "合计应付",
  // UI 组件展示页（/dev/ui）
  "common.devUi.title": "UI 组件",
  "common.devUi.section.buttons": "按钮",
  "common.devUi.section.cards": "卡片",
  "common.devUi.section.icons": "图标",
  "common.devUi.section.form": "表单",
  "common.devUi.section.status": "状态",
  "common.devUi.section.money": "金额",
  "common.devUi.sample.save": "保存",
  "common.devUi.sample.cancel": "取消",
  "common.devUi.sample.skip": "跳过",
  "common.devUi.sample.delete": "删除",
  "common.devUi.card.note": "一张卡片一个主题：白底、1px 描边、12px 圆角。",
  "common.devUi.field.jobTitle": "工单标题",
  "common.devUi.field.jobTitle.help": "工人最先看到这一行。",
  "common.devUi.field.suburb": "所在城区",
  "common.devUi.field.suburb.error": "请从列表选择所在城区。",
  "common.devUi.field.phone": "联系电话",
  "common.devUi.field.details": "工单详情",
  "common.devUi.field.category": "类别",
};

export default zhCN;
