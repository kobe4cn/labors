// English dictionary, keys for the Operator back office (operator.*).
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  "operator.shell.navLabel": "Operator main navigation",
  // Preset operator display names (#8: names live in the dictionary, keyed by user id)
  "operator.user.operator-2": "Operator 2",
  // Category list page (#179, read-only)
  "operator.categories.metaTitle": "Categories · Labors",
  "operator.categories.title": "Categories",
  "operator.categories.description":
    "Job categories maintained by the platform, shown in list order.",
  "operator.categories.column.name": "Category",
  "operator.categories.column.callOutFee": "Call-out Fee",
  "operator.categories.column.minPhotos": "Min. photos",
  "operator.categories.column.warrantyDays": "Warranty (days)",
  "operator.categories.column.serviceFee": "Service Fee",
  "operator.categories.column.evidenceType": "Completion evidence",
  "operator.categories.column.priceGuide": "Price Guide",
  "operator.categories.column.status": "Status",
  "operator.categories.column.edit": "Actions",
  "operator.categories.empty": "No categories yet.",
  "operator.categories.edit": "Edit",
  // Category edit page (#180)
  "operator.categoryEdit.metaTitle": "Edit category · Labors",
  "operator.categoryEdit.description":
    "Changes apply to Jobs published after saving; existing Jobs keep the parameters captured when they were published.",
  "operator.categoryEdit.section.parameters": "Parameters",
  "operator.categoryEdit.field.callOutFee": "Call-out Fee",
  "operator.categoryEdit.field.minPhotos": "Min. photos",
  "operator.categoryEdit.field.priceGuideMin": "Price Guide (min)",
  "operator.categoryEdit.field.priceGuideMax": "Price Guide (max)",
  "operator.categoryEdit.field.priceGuideHelp":
    "Leave both ends blank to publish this category without a price guide.",
  "operator.categoryEdit.field.warrantyDays": "Warranty (days)",
  "operator.categoryEdit.field.feePercent": "Service Fee (%)",
  "operator.categoryEdit.field.feeFixed": "Service Fee (fixed)",
  "operator.categoryEdit.field.evidenceType": "Completion evidence",
  "operator.categoryEdit.save": "Save changes",
  "operator.categoryEdit.saving": "Saving…",
  // 停用 / 重新启用（#337）：停用后不能用于发布新 Job，已有 Job 不受影响。
  "operator.categoryEdit.section.status": "Status",
  "operator.categoryEdit.statusHelp":
    "A deactivated category can no longer be selected when publishing new Jobs; existing Jobs are not affected.",
  "operator.categoryEdit.deactivate": "Deactivate",
  "operator.categoryEdit.activate": "Activate",
  "operator.categoryEdit.error.invalid": "Enter a valid value.",
  "operator.categoryEdit.error.outOfRange": "This value is outside the allowed range.",
  "operator.categoryEdit.error.priceGuideIncomplete":
    "Fill in both ends of the range, or leave both blank.",
  "operator.categoryEdit.error.priceGuideOrder":
    "The minimum must not be higher than the maximum.",
  // Completion evidence types per category (#8 decision)
  "operator.evidence.pickup-delivery": "Pickup + delivery photos",
  "operator.evidence.before-after": "Before / after photos",
} as const;
