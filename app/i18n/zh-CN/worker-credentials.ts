// 简体中文字典，Worker Credential 页面的键（worker.credentials.*），
// 与 en/worker-credentials.ts 的键集合一致（Record 强制齐全）。
// 领域术语按统一译名表（Credential「资质」，见 GLOSSARY）。
import enWorkerCredentials from "../en/worker-credentials";

const zhCN: Record<keyof typeof enWorkerCredentials, string> = {
  "worker.credentials.metaTitle": "我的资质 · Labors",
  "worker.credentials.title": "我的资质",
  "worker.credentials.description": "提交执照与背景审查申请，并留意到期时间。",
  // 空状态
  "worker.credentials.empty.title": "还没有资质记录",
  "worker.credentials.empty.description": "在下方提交第一个申请。",
  // 五种状态（credentialState：审核状态 + 有效性的组合）
  "worker.credentials.state.pending": "待审核",
  "worker.credentials.state.valid": "已核验",
  "worker.credentials.state.expiringSoon": "即将到期",
  "worker.credentials.state.expired": "已过期",
  "worker.credentials.state.rejected": "已驳回",
  // 列表列名
  "worker.credentials.column.licenceNumber": "执照号",
  "worker.credentials.column.expiresOn": "到期日",
  "worker.credentials.column.submittedAt": "提交时间",
  // 到期提醒（#14：只做站内提醒，30 天窗口）：{type} / {date} 由页面替换。
  "worker.credentials.reminderTitle": "即将到期",
  "worker.credentials.reminder": "你的{type}将于{date}到期，请及时提交新的申请。",
  // 申请表单
  "worker.credentials.form.title": "提交申请",
  "worker.credentials.form.type": "资质类型",
  "worker.credentials.form.typePlaceholder": "请选择类型",
  "worker.credentials.form.licenceNumber": "执照号",
  "worker.credentials.form.licenceNumberHelp": "执照上的编号，如 EW 123456。",
  "worker.credentials.form.photo": "证件照片",
  "worker.credentials.form.photoHelp": "一张清晰的照片（JPG 或 PNG）。",
  "worker.credentials.form.submit": "提交申请",
  "worker.credentials.form.submitting": "提交中…",
  // 通用提交失败（逐项错误文案在下一张子票）：不带提交值（隐私数据）。
  "worker.credentials.error.rejected": "申请未通过校验，请检查后重试。",
};

export default zhCN;
