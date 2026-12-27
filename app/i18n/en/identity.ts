// English dictionary, keys for Identity Verification (identity.*, #2541).
// 一次预埋身份核验后续子票要用的全部文案（#2514 拆票约定），后续票不再改
// app/i18n/index.ts 与这两个字典文件；区块注释写明由哪张票接上。
// 术语按 GLOSSARY「Identity Verification / 身份核验」，不写 KYC。
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  // ── Worker 核验页 /worker/identity（#2541 状态，#2514 提交表单） ──
  "identity.metaTitle": "Identity verification · Worko",
  "identity.title": "Identity verification",
  "identity.description":
    "Verify your identity once before you grab jobs. Only Operators can see your documents.",
  "identity.status.label": "Current status",
  "identity.status.none": "Not submitted",
  "identity.status.pending": "Under review",
  "identity.status.verified": "Verified",
  "identity.status.verifiedPendingResubmission":
    "Verified · new submission under review",
  "identity.status.rejected": "Rejected",
  "identity.status.expired": "Expired",
  "identity.status.noneHelp":
    "Submit a photo of your ID and a selfie to get verified.",
  "identity.status.pendingHelp":
    "An Operator is reviewing your submission. You'll get a notification when it's done.",
  "identity.status.verifiedHelp": "Your identity is verified. You can grab jobs.",
  "identity.status.verifiedPendingResubmissionHelp":
    "Your current verification stays valid while your new submission is reviewed.",
  "identity.status.rejectedHelp":
    "Your submission was rejected. Fix the issue below and submit again.",
  "identity.status.expiredHelp":
    "Your ID has expired. Submit a valid ID to keep grabbing jobs.",
  // 身份已通过但工作权利过期 / 缺失（#2842，ADR 0023）：不再说可以接单。
  "identity.status.verifiedWorkRightsExpiredHelp":
    "Your identity is verified, but your work rights have expired. You can't grab jobs right now. Submit again to keep grabbing.",
  "identity.status.verifiedWorkRightsMissingHelp":
    "Your identity is verified, but your work rights are missing. You can't grab jobs right now. Submit them to keep grabbing.",
  // 「我的」页身份核验入口旁的状态文字（#2842）。
  "identity.status.workRightsExpired": "Work rights expired, submit again",
  "identity.status.workRightsMissing": "Work rights missing, submit now",
  "identity.status.rejectReason": "Reason",
  "identity.latest.title": "Latest submission",
  "identity.latest.documentType": "Document type",
  "identity.latest.expiresOn": "Expires on",
  "identity.documentType.nz_driver_licence": "NZ driver licence",
  "identity.documentType.passport": "Passport",
  // 提交表单（#2514）
  "identity.form.title": "Submit your ID",
  "identity.form.resubmitTitle": "Submit again",
  "identity.form.documentType": "Document type",
  "identity.form.documentTypePlaceholder": "Select a document type",
  "identity.form.expiresOn": "ID expiry date",
  "identity.form.expiresOnHelp": "As printed on your ID.",
  "identity.form.idPhoto": "Photo of your ID",
  "identity.form.idPhotoHelp":
    "A clear photo of the whole document. Max 10 MB.",
  "identity.form.selfie": "Selfie",
  "identity.form.selfieHelp":
    "A clear photo of your face. It becomes your profile photo once verified.",
  "identity.form.submit": "Submit for review",
  "identity.form.submitting": "Submitting…",
  "identity.form.submitted": "Submitted. We'll review it soon.",
  // 已通过时的重新提交说明（#2665，ADR 0021）
  "identity.form.verifiedResubmitHint":
    "You're already verified. Only resubmit if you're changing your photo or your ID has expired.",
  "identity.form.error.idPhotoMissing": "Add a photo of your ID.",
  "identity.form.error.selfieMissing": "Add a selfie.",
  "identity.form.error.photoTooLarge": "The photo is too large (max 10 MB).",
  "identity.form.error.notImage": "Choose an image file.",
  "identity.form.error.documentTypeInvalid": "Choose a valid document type.",
  "identity.form.error.expiresOnInvalid":
    "Enter a valid expiry date that hasn't passed.",
  "identity.form.error.alreadyPending":
    "You already have a submission under review.",
  // ── 工作权利（#2753，工作权利核验 3/10；ADR 0023）：类型选项、签发国、
  // 证明上传与状态区块。 ──
  "identity.workRights.status.label": "Work rights status",
  "identity.workRights.status.none": "Not submitted",
  "identity.workRights.status.pending": "Under review",
  "identity.workRights.status.verified": "Verified",
  "identity.workRights.status.rejected": "Rejected",
  "identity.workRights.status.expired": "Expired",
  "identity.workRights.expiredHint": "Expired. Submit again to keep working.",
  "identity.workRights.visaExpiresOn": "Visa expires on",
  "identity.workRights.typeLabel": "Work rights type",
  "identity.workRights.type.citizen": "Citizen of New Zealand or Australia",
  "identity.workRights.type.resident_visa":
    "NZ resident visa (incl. permanent resident)",
  "identity.workRights.type.open_work_visa":
    "Open work visa that allows self-employment",
  "identity.workRights.type.other_visa":
    "Other visa (student visa, employer-supported work visa, etc.)",
  "identity.workRights.otherUnsupported":
    "Not supported yet; available once the platform confirms.",
  "identity.workRights.passportCountry": "Passport issuing country",
  "identity.workRights.passportCountryPlaceholder": "Select the issuing country",
  "identity.workRights.country.nz": "New Zealand",
  "identity.workRights.country.au": "Australia",
  "identity.workRights.country.other": "Another country",
  "identity.workRights.proof": "Proof of work rights",
  "identity.workRights.proofHelp":
    "One document: proof of citizenship or your eVisa. Max 10 MB.",
  "identity.workRights.proofExemptHelp":
    "No proof needed for citizens with a NZ or AU passport.",
  "identity.form.error.workRightsTypeInvalid": "Choose your work rights type.",
  "identity.form.error.workRightsTypeUnsupported":
    "Other visas aren't supported yet; available once the platform confirms.",
  "identity.form.error.passportCountryInvalid":
    "Choose the country that issued your passport.",
  "identity.form.error.workRightsProofMissing":
    "Upload proof of your work rights (proof of citizenship or eVisa).",
  // ── Operator 审核队列 /operator/identity（#2517） ──
  "identity.review.metaTitle": "Identity verification queue · Worko",
  "identity.review.title": "Identity verification",
  "identity.review.description":
    "Compare the ID photo with the selfie, then approve or reject.",
  "identity.review.nav": "Identity verification",
  "identity.review.empty.title": "Nothing to review",
  "identity.review.empty.description": "New submissions will show up here.",
  "identity.review.worker": "Worker",
  "identity.review.submittedAt": "Submitted",
  "identity.review.documentType": "Document type",
  "identity.review.idPhoto": "ID photo",
  "identity.review.selfie": "Selfie",
  "identity.review.idPhotoAlt": "ID photo submitted by the Worker",
  "identity.review.selfieAlt": "Selfie submitted by the Worker",
  "identity.review.viewIdPhotoOriginal": "View full-size ID photo",
  "identity.review.viewSelfieOriginal": "View full-size selfie",
  // 重新提交标记与上次驳回理由（#2664）
  "identity.review.resubmitted": "Resubmitted",
  "identity.review.lastRejectReason": "Last rejection reason",
  "identity.review.expiresOn": "Expiry date",
  "identity.review.expiresOnHelp": "Correct it if it doesn't match the ID.",
  "identity.review.workRights.type": "Work rights type",
  "identity.review.workRights.typePlaceholder": "Confirm the work rights type",
  "identity.review.workRights.passportCountry": "Passport issuing country",
  "identity.review.workRights.proof": "Work rights proof",
  "identity.review.workRights.proofAlt": "Work rights proof submitted by the Worker",
  "identity.review.workRights.notSubmitted": "Not submitted",
  "identity.review.workRights.visaExpiresOn": "Visa expiry date",
  "identity.review.workRights.visaExpiresOnHelp":
    "Only required for the open work visa (self-employment allowed).",
  "identity.review.workRights.visaNumber": "Visa number",
  "identity.review.workRights.visaNumberHelp":
    "Only required for the open work visa: 1–32 letters or digits, no spaces or hyphens. Stored encrypted, never shown again.",
  "identity.review.legalName": "Legal name on ID",
  "identity.review.idNumber": "ID number",
  "identity.review.approve": "Approve",
  "identity.review.reason": "Reason for rejection",
  "identity.review.reasonHelp": "The Worker will see this reason.",
  "identity.review.reject": "Reject",
  "identity.review.approved": "Verification approved.",
  "identity.review.rejected": "Verification rejected.",
  "identity.review.error.legalNameMissing": "Enter the legal name on the ID.",
  "identity.review.error.idNumberMissing": "Enter the ID number.",
  "identity.review.error.expiresOnInvalid": "Enter a valid expiry date.",
  "identity.review.error.workRightsTypeInvalid": "Confirm the work rights type.",
  "identity.review.error.visaExpiresOnInvalid":
    "Enter a valid visa expiry date, today or later.",
  "identity.review.error.visaNumberMissing": "Enter the visa number.",
  "identity.review.error.visaNumberInvalid":
    "The visa number must be 1–32 letters or digits.",
  "identity.review.error.reasonMissing": "Enter a reason for rejection.",
  "identity.review.error.reasonTooLong":
    "The reason must be 500 characters or fewer.",
  "identity.review.error.legalNameTooLong":
    "The legal name must be 200 characters or fewer.",
  "identity.review.error.idNumberTooLong":
    "The ID number must be 200 characters or fewer.",
  "identity.review.error.invalidCharacters":
    "Remove control characters or invisible characters.",
  "identity.review.error.notPending":
    "This submission has already been reviewed. Reload to see the latest.",
  // ── Grab 被拒（#2519） ──
  "identity.grab.rejected":
    "Verify your identity before you grab jobs.",
  // 签证到期早于 Time Window 结束（#2757，ADR 0023）：{date} 是签证
  // 到期日，页面按界面语言格式化（fillTemplate）。
  "identity.grab.visaExpiresBeforeJob":
    "Your visa expires on {date}, before this job's time window ends.",
  "identity.grab.link": "Go to identity verification",
  // 工作权利（签证）过期单独成受限原因（#3029，R5-08）：已核验但签证
  // 过期的 Worker 不再提示核验身份；链接去核验页更新工作权利。
  "identity.grab.workRightsExpired":
    "Your work rights have expired. Update your visa information before grabbing jobs.",
  "identity.grab.workRightsLink": "Update your work rights",
  // 签证过期但已有待审的新提交（#3073）：不再给更新的链接（提交已在
  // 排队审，再提交会撞 one_pending_per_worker），照旧拒绝 Grab
  //（ADR 0023：审核通过前不能接单）。
  "identity.grab.workRightsPendingReview":
    "Your new work rights are under review. You can grab jobs once they're approved.",
  // ── 抢单列表横幅与「我的」页入口（#2520） ──
  "identity.banner.none":
    "Verify your identity to start grabbing jobs.",
  "identity.banner.pending":
    "Your identity verification is under review. You can grab jobs once it's approved.",
  "identity.banner.rejected":
    "Your identity verification was rejected. Submit again to grab jobs.",
  "identity.banner.expired":
    "Your ID has expired. Submit a valid ID to keep grabbing jobs.",
  "identity.banner.link": "Verify now",
  // 待审核横幅的链接只是查看进度（#2681）
  "identity.banner.linkPending": "View status",
  "identity.me.entry": "Identity verification",
  // ── 头像替代文本（#2522）：{name} 由页面替换。 ──
  "identity.avatar.alt": "Profile photo of {name}",
  "identity.avatar.altFallback": "Worker profile photo",
  // ── 审核结果站内通知（#2516），不带驳回理由，理由在核验页上看。 ──
  "identity.notification.verified": "Your identity verification has been approved.",
  "identity.notification.rejected":
    "Your identity verification was rejected. See the reason and submit again.",
};
