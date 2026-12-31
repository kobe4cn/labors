// English dictionary, keys for the Operator back office (operator.*).
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  "operator.shell.navLabel": "Operator main navigation",
  // Preset operator display names (#8: names live in the dictionary, keyed by user id)
  "operator.user.operator-2": "Operator 2",
  // Category list page (#179, read-only)
  "operator.categories.metaTitle": "Categories · Worko",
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
  // Service Fee 列，跟随全局的 Category（#3028）：显示当前生效的全局费率，
  // 库里残留的列值不透出（供以后切回单独设置时回填）。
  "operator.categories.serviceFee.followsGlobal": "Follows global (currently {rate})",
  // 列表单元格的缩短写法（#3383）：整句放单元格 title，完整说明不丢。
  "operator.categories.feeFollowsGlobalShort": "Global · {rate}",
  // Payment Fee 列（#3046）：实际生效的支付手续费，写法同上面的 Service
  // Fee 列；列名与费率页 operator.feeRates.column.paymentFee 一致；off
  // 显示 operator.feeRates.notCharged（字典全局，直接复用不另抄）。
  "operator.categories.column.paymentFee": "Payment Fee",
  "operator.categories.paymentFee.followsGlobal": "Follows global (currently {rate})",
  // Category edit page (#180)
  "operator.categoryEdit.metaTitle": "Edit category · Worko",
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
  "operator.categoryEdit.field.noShowGraceMinutes": "No-show grace (minutes)",
  // #2666：说明文字写死 0–240（t 不支持插值）；上限在 core/no-show.ts 的
  // MAX_NO_SHOW_GRACE_MINUTES，render 测试断言文案含这个数字防两边漂移。
  "operator.categoryEdit.field.noShowGraceHelp":
    "After a Worker Grabs, if they have not checked in by the Time Window start time plus this many minutes, the Job is judged as a No-show. Allowed range: 0 to 240 minutes.",
  "operator.categoryEdit.field.feePercent": "Service Fee (%)",
  "operator.categoryEdit.field.feeFixed": "Service Fee (fixed)",
  // Service Fee 区块（#2935，ADR 0033 第 7 条）：财务单选「跟随全局 /
  // 自定义 / 不收」（#3426 补不收档），选自定义才显示两个输入框；普通
  // 运营只读当前费率。
  // #3308：选项叫法与支付手续费区块统一（「Custom」，不再叫「Set separately」）。
  "operator.categoryEdit.field.serviceFee": "Service Fee",
  "operator.categoryEdit.feeMode.global": "Follow global rate",
  "operator.categoryEdit.feeMode.custom": "Custom",
  // #3426「不收」档：与支付手续费 off 不同，服务费不收没有「平台承担」
  // 的对方——平台只是不收，措辞用短的。
  "operator.categoryEdit.feeMode.off": "Not charged",
  "operator.categoryEdit.feeMode.globalRatePrefix": "Current global rate: ",
  "operator.categoryEdit.feeReadonly.followsGlobal": "Follows global rate: ",
  "operator.categoryEdit.feeReadonly.custom": "Custom: ",
  "operator.categoryEdit.feeReadonly.off": "Not charged",
  // 支付手续费区块（#3045）：财务单选「跟随全局 / 自定义 / 关闭」，
  // 选自定义才显示两个输入框；普通运营只读实际生效值。
  "operator.categoryEdit.field.paymentFee": "Payment Fee",
  "operator.categoryEdit.field.paymentFeePercent": "Payment Fee (%)",
  "operator.categoryEdit.field.paymentFeeFixed": "Payment Fee (fixed)",
  "operator.categoryEdit.paymentFeeMode.global": "Follow global rate",
  "operator.categoryEdit.paymentFeeMode.custom": "Custom",
  // #3724（#3658 的决定）：与本页只读项 paymentFeeReadonly.off 的措辞统一
  // （不收，平台承担）——单选项不再叫「Don't charge …」。费率页
  // operator-fee-rates 的「Don't charge Service/Payment Fee …」是另一处
  // 界面，不在这次统一范围。
  "operator.categoryEdit.paymentFeeMode.off":
    "Not charged (covered by the platform)",
  "operator.categoryEdit.paymentFeeMode.globalRatePrefix": "Current global rate: ",
  "operator.categoryEdit.paymentFeeReadonly.followsGlobal": "Follows global: ",
  "operator.categoryEdit.paymentFeeReadonly.custom": "Custom: ",
  "operator.categoryEdit.paymentFeeReadonly.off":
    "Not charged (covered by the platform)",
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
  // #2666：No-show 宽限分钟数的 invalid / outOfRange 都用这条，报错写明范围。
  "operator.categoryEdit.error.noShowGraceMinutes":
    "Enter a whole number from 0 to 240.",
  "operator.categoryEdit.error.priceGuideIncomplete":
    "Fill in both ends of the range, or leave both blank.",
  "operator.categoryEdit.error.priceGuideOrder":
    "The minimum must not be higher than the maximum.",
  // 接单所需 Credential（#719）：下拉与 400 固定文案（不带回提交原文）。
  "operator.categoryEdit.field.requiredCredential": "Required credential",
  "operator.categoryEdit.requiredCredential.none": "Not required",
  "operator.categoryEdit.requiredCredential.inactiveSuffix": " (inactive)",
  "operator.categoryEdit.error.requiredCredential":
    "Choose a credential type from the list.",
  // 费率修改记录（#3054，ADR 0033）：编辑页底部的只读历史，只财务可见
  // （loader 只在 finance 时下发 feeChanges）。值写法与支付手续费只读
  // 文案一致，但键另建——旧值也可能是平台服务费，语义是「这一项改前 /
  // 改后的值」，不复用 readonly 的键。
  "operator.categoryEdit.feeHistory.title": "Fee change history",
  "operator.categoryEdit.feeHistory.empty": "No changes yet.",
  "operator.categoryEdit.feeHistory.column.at": "Time",
  "operator.categoryEdit.feeHistory.column.field": "Item",
  "operator.categoryEdit.feeHistory.column.change": "Old → new",
  "operator.categoryEdit.feeHistory.column.operator": "Changed by",
  "operator.categoryEdit.feeHistory.value.global": "Follows global",
  "operator.categoryEdit.feeHistory.value.customPrefix": "Custom: ",
  "operator.categoryEdit.feeHistory.value.off":
    "Not charged (covered by the platform)",
  // Category 新增页（#364）。参数字段的标签和错误码复用
  // operator.categoryEdit.*，这里只有标识部分（id / 名称）的键。
  "operator.categoryNew.metaTitle": "New category · Worko",
  "operator.categoryNew.title": "New category",
  "operator.categoryNew.description":
    "Creates an enabled category listed after the existing ones; it can be selected right away when publishing Jobs.",
  "operator.categoryNew.section.identity": "Identity",
  "operator.categoryNew.field.id": "Key (id)",
  "operator.categoryNew.field.idHelp":
    "Lowercase letters, digits and hyphens, up to 64 characters. Used in the page URL and cannot be changed later.",
  "operator.categoryNew.field.nameEn": "Name (English)",
  "operator.categoryNew.field.nameZhCn": "Name (简体中文)",
  "operator.categoryNew.field.nameHelp": "Fill in at least one language.",
  "operator.categoryNew.create": "Create category",
  "operator.categoryNew.creating": "Creating…",
  "operator.categoryNew.error.invalid":
    "Use lowercase letters, digits and hyphens only (max. 64 characters).",
  "operator.categoryNew.error.reserved": "This key is reserved.",
  "operator.categoryNew.error.duplicate": "This id already exists.",
  "operator.categoryNew.error.nameRequired": "Fill in the name in at least one language.",
  "operator.categoryNew.error.nameInvalid": "Enter a valid name.",
  "operator.categoryNew.error.nameTooLong": "Keep the name within 80 characters.",
  // Credential type maintenance page (#493, Credential 2/11): list, add form
  // and activate / deactivate buttons; the nav entry lands with the last
  // sub-ticket of #14, so keys live under their own prefix.
  "operator.credentialTypes.metaTitle": "Credential types · Worko",
  "operator.credentialTypes.title": "Credential types",
  "operator.credentialTypes.description":
    "Maintains the Credential types Workers can hold; deactivating hides a type from new use without deleting it.",
  "operator.credentialTypes.column.id": "Key (id)",
  "operator.credentialTypes.column.nameEn": "Name (English)",
  "operator.credentialTypes.column.nameZhCn": "Name (简体中文)",
  "operator.credentialTypes.column.status": "Status",
  "operator.credentialTypes.column.actions": "Actions",
  "operator.credentialTypes.empty": "No Credential types yet.",
  "operator.credentialTypes.section.new": "Add a Credential type",
  "operator.credentialTypes.field.id": "Key (id)",
  "operator.credentialTypes.field.idHelp":
    "Lowercase letters, digits and hyphens, up to 64 characters. Used to reference the type and cannot be changed later.",
  "operator.credentialTypes.field.nameEn": "Name (English)",
  "operator.credentialTypes.field.nameZhCn": "Name (简体中文)",
  "operator.credentialTypes.field.nameHelp": "Both languages are required.",
  "operator.credentialTypes.create": "Add type",
  "operator.credentialTypes.creating": "Adding…",
  "operator.credentialTypes.deactivate": "Deactivate",
  "operator.credentialTypes.activate": "Activate",
  "operator.credentialTypes.error.invalid":
    "Use lowercase letters, digits and hyphens only (max. 64 characters).",
  "operator.credentialTypes.error.reserved": "This key is reserved.",
  "operator.credentialTypes.error.duplicate": "This id already exists.",
  "operator.credentialTypes.error.nameRequired": "Fill in the name in both languages.",
  "operator.credentialTypes.error.nameInvalid": "Enter a valid name.",
  "operator.credentialTypes.error.nameTooLong": "Keep the name within 80 characters.",
  // Credential review queue (#497, Credential 6/11): pending applications,
  // approve with an expiry date or reject; the nav entry lands with the last
  // sub-ticket of #14, so keys live under their own prefix.
  "operator.credentials.metaTitle": "Credential review · Worko",
  "operator.credentials.title": "Credential review",
  "operator.credentials.description":
    "Pending Credential applications from Workers, oldest first.",
  "operator.credentials.typesLink": "Credential types",
  "operator.credentials.column.worker": "Worker",
  "operator.credentials.column.type": "Credential",
  "operator.credentials.column.licence": "Licence no.",
  "operator.credentials.column.submittedAt": "Submitted",
  "operator.credentials.column.photo": "Photo",
  "operator.credentials.field.expiry": "Expiry date",
  "operator.credentials.field.expiryHelp":
    "YYYY-MM-DD, New Zealand time; the credential is valid through the end of that day.",
  "operator.credentials.field.reason": "Reason for rejection",
  "operator.credentials.reasonHelp": "The Worker will see this reason.",
  "operator.credentials.approve": "Approve",
  "operator.credentials.approving": "Approving…",
  "operator.credentials.reject": "Reject",
  "operator.credentials.rejecting": "Rejecting…",
  "operator.credentials.empty": "No pending applications.",
  "operator.credentials.emptyDescription":
    "New applications will appear here for review.",
  "operator.credentials.error.expiryInvalid":
    "Enter a future date in YYYY-MM-DD format.",
  "operator.credentials.error.reasonMissing": "Enter a reason for rejection.",
  "operator.credentials.error.reasonTooLong":
    "The reason must be 500 characters or fewer.",
  "operator.credentials.error.invalidCharacters":
    "Remove control characters or invisible characters.",
  "operator.credentials.error.notPending":
    "This application was already reviewed.",
  "operator.credentials.error.notFound": "This application no longer exists.",
  // Completion evidence types per category (#8 decision)
  "operator.evidence.pickup-delivery": "Pickup + delivery photos",
  "operator.evidence.before-after": "Before / after photos",
  // 列表单元格的短标签（#3383）：完整标签放单元格 title，编辑 / 新增页
  // 仍用上面的 operator.evidence.*。
  "operator.categories.evidenceShort.pickup-delivery": "Pickup + delivery",
  "operator.categories.evidenceShort.before-after": "Before / after",
  // Tier rules page (#603, Rating/Tier 6a/11): the form parses in
  // app/operator/tier-form.ts; the page and route land with the next
  // sub-ticket, so only the copy is added here. navLink is for #485
  // (Operator shell navigation).
  "operator.tiers.metaTitle": "Tier rules · Worko",
  "operator.tiers.title": "Tier rules",
  "operator.tiers.description":
    "Sets the promotion thresholds and the concurrent Assignment limit for each Worker tier.",
  "operator.tiers.navLink": "Tier rules",
  "operator.tiers.tier.newcomer": "Newcomer",
  "operator.tiers.tier.skilled": "Skilled",
  "operator.tiers.tier.senior": "Senior",
  "operator.tiers.tier.certified": "Certified",
  "operator.tiers.column.minCompletedJobs": "Min. completed Jobs",
  "operator.tiers.column.minAverageRating": "Min. average rating",
  "operator.tiers.column.requiresCredential": "Credential required",
  "operator.tiers.column.maxConcurrentAssignments": "Max. concurrent Assignments",
  "operator.tiers.field.minAverageRatingHelp":
    "Leave blank if this tier does not look at the average rating.",
  "operator.tiers.error.invalid": "Enter a valid value.",
  "operator.tiers.error.outOfRange": "This value is outside the allowed range.",
  "operator.tiers.error.newcomerLocked":
    "Newcomer is the fallback tier and cannot have requirements.",
  "operator.tiers.error.notMonotonic":
    "A higher tier must not set a lower threshold than the tier below.",
  // Payout page 1/3 (#374): stat cards, history table and the finance gate;
  // the per-batch drawer comes in a later ticket. 2/3 (#375) adds the run
  // button and confirm dialog. 5/10 (#1309, ADR 0015) drops the
  // gateway-unavailable notice and the test-payout badge: Run payout builds
  // a pending-transfer batch in production too, and Workers without a bank
  // account are listed separately.
  "operator.payouts.metaTitle": "Payouts · Worko",
  "operator.payouts.title": "Payouts & reconciliation",
  "operator.payouts.description":
    "Pays every accepted, unpaid Job price to its Worker in one batch.",
  "operator.payouts.stat.payableTotal": "Payable now",
  "operator.payouts.stat.workerCount": "Workers",
  "operator.payouts.stat.lastPayoutAt": "Last payout",
  "operator.payouts.placeholder": "—",
  "operator.payouts.history.title": "Payout history",
  "operator.payouts.column.time": "Time",
  "operator.payouts.column.runBy": "Run by",
  "operator.payouts.column.workers": "Workers",
  // 历史表格原来的「总金额」一列（#1443）拆成已转账、待转账、转账失败
  // 三列，表头直接复用下面 operator.payouts.lineStatus.* 的文案。
  // 行尾的批次链接 P<批次序号>（#1310），点开批次明细页。
  "operator.payouts.column.batch": "Batch",
  "operator.payouts.empty": "No payouts yet.",
  "operator.payouts.emptyDescription":
    "Each payout will be listed here with its time and total.",
  // Run payout (#375): button, confirm dialog and the action error notices.
  // The dialog and confirm button show the actual payout (after Recovery),
  // which equals the batch total (#375 human decision 2). The dialog always
  // shows the payable / recovered / actual rows (#2812); without Recovery
  // the recovered row reads -NZ$0.00.
  "operator.payouts.run": "Run payout",
  "operator.payouts.runLoading": "Running payout…",
  "operator.payouts.nothingToPay": "Nothing to pay out yet.",
  "operator.payouts.confirm.title": "Confirm payout",
  "operator.payouts.confirm.workers": "Workers to pay: ",
  "operator.payouts.confirm.payableTotal": "Payable: ",
  "operator.payouts.confirm.recoveredTotal": "Recovery deducted: ",
  "operator.payouts.confirm.payPrefix": "Actual payout: ",
  "operator.payouts.confirm.buttonPrefix": "Confirm payout ",
  // Per-Worker detail table in the confirm dialog (#3329, POUT-037): display
  // name, entry count (the income entries this batch will cover; payout
  // failure and Recovery reversals don't count, POUT-006) and amount per
  // Worker; the totals line equals the summary above and the confirm button.
  "operator.payouts.confirm.column.worker": "Worker",
  "operator.payouts.confirm.column.entries": "Entries",
  "operator.payouts.confirm.column.amount": "Amount",
  "operator.payouts.confirm.linesTotal": "Total",
  // Workers with money payable but no bank account (ADR 0015): they stay out
  // of this batch and out of the numbers above; only their names are listed.
  "operator.payouts.missingBankAccount.title": "Missing bank account",
  "operator.payouts.missingBankAccount.description":
    "These Workers have money payable but no bank account, so they aren't included in this payout. Their pay stays payable and joins a later payout once they add an account.",
  "operator.payouts.error.nothingToPay":
    "There is nothing to pay out right now. It may already have been paid out — refresh to see the latest batch.",
  "operator.payouts.error.payoutChanged":
    "The payout amount has changed. Please review and confirm again.",
  "operator.payouts.error.payoutFailed":
    "The payout failed. Check the server logs and try again.",
  // Per-batch drawer (#376): paid amounts per Worker and, at the bottom,
  // three totals (#1443, human decision B): "Total paid" counts the lines
  // recorded as transferred only; lines pending transfer and lines whose
  // transfer failed get their own totals, matching the three history
  // columns. The close button reuses common.ui.close.
  "operator.payouts.drawer.title": "Payout detail",
  "operator.payouts.drawer.column.worker": "Worker",
  "operator.payouts.drawer.column.paid": "Paid",
  "operator.payouts.drawer.column.recovered": "Recovered",
  "operator.payouts.drawer.total": "Total paid",
  "operator.payouts.drawer.totalPending": "Total pending transfer",
  "operator.payouts.drawer.totalFailed": "Total failed",
  // Transfer status of a batch line (#1307): pending until finance records
  // the result (#1311). Batches from before #1307 have no status and show
  // an em dash.
  "operator.payouts.lineStatus.header": "Status",
  "operator.payouts.lineStatus.pending": "Pending transfer",
  "operator.payouts.lineStatus.paid": "Transferred",
  "operator.payouts.lineStatus.failed": "Failed",
  // Grant Additional Bonus form (#1020 3/3, #1223): a manual one-off bonus
  // from platform funds, finance Operator only (ADR 0006), kept outside any
  // Job price (ADR 0004 boundary 2). The Worker id is typed in (no worker
  // list endpoint, #161 decided); "Additional Bonus" stays untranslated per
  // the glossary.
  "operator.payouts.bonus.title": "Grant Additional Bonus",
  "operator.payouts.bonus.description":
    "Grant a one-off bonus from platform funds. It doesn't belong to any Job price.",
  "operator.payouts.bonus.workerId": "Worker id",
  "operator.payouts.bonus.workerIdHelp":
    "The Worker's account id, for example worker-1.",
  "operator.payouts.bonus.amount": "Amount (NZD)",
  "operator.payouts.bonus.amountHelp":
    "Between NZ$0.01 and NZ$1,000.",
  "operator.payouts.bonus.reason": "Reason",
  // Character counter and over-limit hint for the reason box (POUT-022,
  // same approach as the payout result reason): {count} / {max} are
  // replaced by the page (t() doesn't interpolate); the count uses the
  // trimmed length, matching the action's reasonTooLong check.
  "operator.payouts.bonus.reasonCount": "{count}/{max} characters",
  "operator.payouts.bonus.reasonTooLongHint":
    "The reason is over the {max}-character limit. Shorten it to grant the bonus.",
  "operator.payouts.bonus.submit": "Grant bonus",
  "operator.payouts.bonus.submitting": "Granting…",
  "operator.payouts.bonus.success": "Additional Bonus granted.",
  "operator.payouts.bonus.error.amount":
    "Enter an amount between NZ$0.01 and NZ$1,000.",
  "operator.payouts.bonus.error.reason": "Enter a reason for this bonus.",
  "operator.payouts.bonus.error.reasonTooLong":
    "The reason is over the {max}-character limit, so the bonus was not granted. Shorten the reason and grant the bonus again.",
  "operator.payouts.bonus.error.workerNotFound":
    "No Worker with this id was found. Check the id and try again.",
  "operator.payouts.bonus.error.invalidIntent":
    "The form wasn't submitted correctly. Refresh the page and try again.",
  "operator.payouts.bonus.error.duplicate":
    "This bonus was already granted. Refresh the page and try again.",
  // Recovery processing page (#1026, ADR 0012): one row per Worker with an
  // outstanding recovery balance; write-off / collection / collecting come
  // from RecoveryActionKind. The drawer holds one form per operation.
  "operator.recoveries.metaTitle": "Recovery · Worko",
  "operator.recoveries.title": "Recovery",
  "operator.recoveries.description":
    "Workers with an outstanding recovery balance and the latest action taken on each.",
  "operator.recoveries.column.worker": "Worker",
  "operator.recoveries.column.outstanding": "Outstanding",
  "operator.recoveries.column.latest": "Latest action",
  "operator.recoveries.column.actions": "Actions",
  "operator.recoveries.placeholder": "—",
  "operator.recoveries.empty": "No outstanding recovery.",
  "operator.recoveries.emptyDescription":
    "Workers appear here once a recovery balance is recorded against them.",
  "operator.recoveries.kind.write_off": "Write-off",
  "operator.recoveries.kind.collection": "Collection",
  "operator.recoveries.kind.collecting": "Collecting",
  "operator.recoveries.action": "Handle",
  "operator.recoveries.drawer.title": "Handle recovery",
  "operator.recoveries.drawer.outstanding": "Outstanding balance: ",
  "operator.recoveries.form.amount": "Amount",
  "operator.recoveries.form.reason": "Reason",
  "operator.recoveries.form.writeOff": "Write off",
  "operator.recoveries.form.collection": "Record collection",
  "operator.recoveries.form.collecting": "Mark as collecting",
  "operator.recoveries.form.saving": "Saving…",
  "operator.recoveries.form.reasonRequired": "Enter a reason.",
  "operator.recoveries.form.reasonInvalidCharacters":
    "The reason contains characters that are not allowed.",
  "operator.recoveries.form.reasonTooLong": "The reason is too long.",
  "operator.recoveries.error.invalid_amount":
    "Enter a positive amount in NZD, e.g. 20.00.",
  "operator.recoveries.error.invalid_reason": "Enter a reason.",
  "operator.recoveries.error.exceeds_outstanding":
    "The amount exceeds the outstanding balance. Refresh and use the latest balance.",
  "operator.recoveries.error.no_outstanding":
    "This worker has no outstanding balance. Refresh the list.",
  "operator.recoveries.error.invalid_worker":
    "No recovery balance found for this worker. Refresh the list.",
  "operator.recoveries.error.invalid_kind":
    "Unknown operation. Refresh and try again.",
  // Sidebar brand badge (#573): the shell only displays what it is given.
  "operator.shell.badge": "Ops",
} as const;
