// English dictionary, keys for the Worker credentials page (worker.credentials.*).
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  "worker.credentials.metaTitle": "My credentials · Worko",
  "worker.credentials.title": "My credentials",
  "worker.credentials.description":
    "Submit licence and vetting applications, and keep track of their expiry.",
  // 空状态
  "worker.credentials.empty.title": "No credentials yet",
  "worker.credentials.empty.description":
    "Submit your first application below.",
  // 五种状态（credentialState：审核状态 + 有效性的组合）
  "worker.credentials.state.pending": "Under review",
  "worker.credentials.state.valid": "Verified",
  "worker.credentials.state.expiringSoon": "Expiring soon",
  "worker.credentials.state.expired": "Expired",
  "worker.credentials.state.rejected": "Rejected",
  // 列表列名
  "worker.credentials.column.licenceNumber": "Licence number",
  "worker.credentials.column.expiresOn": "Expires on",
  "worker.credentials.column.rejectReason": "Reason for rejection",
  // 到期提醒（#14：只做站内提醒，30 天窗口）：{type} / {date} 由页面替换。
  "worker.credentials.reminderTitle": "Expiring soon",
  "worker.credentials.reminder":
    "Your {type} expires on {date}. Submit a new application in time.",
  // 申请表单
  "worker.credentials.form.title": "Submit an application",
  "worker.credentials.form.type": "Credential type",
  "worker.credentials.form.typePlaceholder": "Select a type",
  "worker.credentials.form.licenceNumber": "Licence number",
  "worker.credentials.form.licenceNumberHelp":
    "As printed on the licence, e.g. EW 123456.",
  "worker.credentials.form.photo": "ID photo",
  "worker.credentials.form.photoHelp":
    "One clear photo of the document (JPG, PNG, WebP or HEIC).",
  "worker.credentials.form.submit": "Submit application",
  "worker.credentials.form.submitting": "Submitting…",
  // 提交失败的逐项错误文案（#621）：只描述问题，不带提交值（隐私数据）。
  "worker.credentials.error.licenceInvalid":
    "Enter the licence number using letters, numbers, spaces and hyphens only, 64 characters at most.",
  "worker.credentials.error.typeUnknown": "Select a credential type.",
  "worker.credentials.error.typeInactive":
    "This credential type is no longer accepting applications.",
  "worker.credentials.error.photoMissing": "Upload a photo of the document.",
  "worker.credentials.error.photoTooLarge": "The photo must be 10 MB or smaller.",
  "worker.credentials.error.photoNotImage":
    "The file must be a JPG, PNG, WebP or HEIC image.",
  "worker.credentials.error.duplicatePending":
    "You already have an application of this type under review.",
};
