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
    "Job categories maintained by the platform, shown in list order. Editing comes later.",
  "operator.categories.column.name": "Category",
  "operator.categories.column.callOutFee": "Call-out Fee",
  "operator.categories.column.minPhotos": "Min. photos",
  "operator.categories.column.warrantyDays": "Warranty (days)",
  "operator.categories.column.serviceFee": "Service Fee",
  "operator.categories.column.evidenceType": "Completion evidence",
  "operator.categories.column.priceGuide": "Price Guide",
  "operator.categories.column.status": "Status",
  "operator.categories.empty": "No categories yet.",
  // Completion evidence types per category (#8 decision)
  "operator.evidence.pickup-delivery": "Pickup + delivery photos",
  "operator.evidence.before-after": "Before / after photos",
} as const;
