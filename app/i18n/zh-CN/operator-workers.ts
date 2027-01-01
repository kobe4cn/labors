// 简体中文字典，运营后台 Worker Ban 相关页面的键（operator.workers.*）：
// 只读 Worker 列表（#2013）、列表页的下 Ban / 解除表单（#2014）、单个
// Worker 的 Ban 历史详情页（#2015）。三张票要用的键在 #2013 一次加齐，
// 后面的票不再改文案文件；侧栏标签由 #1940 接线（common.nav.operator.
// workers 暂不进本文件）。术语用「Ban」，不写封号、Suspension、暂停接单
//（GLOSSARY）；Worker 照现有译法「工人」。与 en/operator-workers.ts 的
// 键集合一致（Record<keyof typeof enOperatorWorkers, string> 强制齐全）。
import enOperatorWorkers from "../en/operator-workers";

const zhCN: Record<keyof typeof enOperatorWorkers, string> = {
  // 列表页（#2013）：全部 Worker 的只读表格。
  "operator.workers.metaTitle": "工人 · Worko",
  "operator.workers.title": "工人",
  "operator.workers.description": "平台上的全部工人及其当前 Ban 状态。",
  "operator.workers.column.worker": "工人",
  "operator.workers.column.status": "状态",
  "operator.workers.column.expires": "到期日",
  "operator.workers.status.banned": "已被 Ban",
  "operator.workers.status.notBanned": "未被 Ban",
  "operator.workers.noExpiry": "无到期日",
  "operator.workers.empty": "还没有工人。",
  // 列表页的搜索框（#3806，#3736 拆 3/3）：?q= 按显示名子串或手机号后几位
  // 匹配，手机号本身不显示（ADR 0013）。
  "operator.workers.search.label": "搜索工人",
  "operator.workers.search.placeholder": "显示名或手机号后几位",
  "operator.workers.search.submit": "搜索",
  "operator.workers.search.empty": "没有匹配的工人",
  // 列表页的下 Ban / 解除表单（#2014）；解除表单复用下 Ban 表单的
  // 理由标签与提示。
  "operator.workers.ban.title": "下 Ban",
  "operator.workers.ban.reason": "理由",
  "operator.workers.ban.reasonHelp": "工人会看到这段理由。",
  "operator.workers.ban.expires": "到期日（可选）",
  "operator.workers.ban.expiresHelp":
    "Ban 持续到新西兰时间这一天（含当天）。不填则不设到期日，直到解除。",
  "operator.workers.ban.submit": "下 Ban",
  "operator.workers.ban.submitting": "下 Ban 中…",
  "operator.workers.unban.submit": "解除",
  "operator.workers.unban.submitting": "解除中…",
  // 表单错误（#2014），按 core 的错误码（WorkerBanErrorCode）对应。
  "operator.workers.form.error.invalid_reason":
    "理由不合法：不能为空，也不能包含控制字符。",
  "operator.workers.form.error.invalid_expires_at":
    "到期日不合法：请填写新西兰时间今天之后的日期，或不填。",
  "operator.workers.form.error.invalid_worker": "该工人不存在。",
  "operator.workers.form.error.already_banned": "该工人已被 Ban。",
  "operator.workers.form.error.not_banned": "该工人当前未被 Ban。",
  // Worker 详情页（#2015，标题按 #2699）：页头大标题是 Worker 名字。
  "operator.workers.detail.metaTitle": "Ban 历史 · Worko",
  "operator.workers.detail.fallbackTitle": "工人详情",
  "operator.workers.detail.history.title": "Ban 历史",
  "operator.workers.detail.back": "返回列表",
  "operator.workers.detail.column.action": "动作",
  "operator.workers.detail.column.operator": "操作人",
  "operator.workers.detail.column.at": "时间",
  "operator.workers.detail.column.reason": "理由",
  "operator.workers.detail.column.expires": "到期日",
  "operator.workers.detail.action.ban": "下 Ban",
  "operator.workers.detail.action.unban": "解除",
  "operator.workers.detail.empty": "无历史。",
  // 只读身份核验区块（#2649，15b/15；#2683 并入）：法定姓名与证件号码不在
  // 本页显示（2026-12-23 拍板，ADR 0021）。状态与证件类型的取值文案复用
  // 现有 identity.status.* / identity.documentType.*；照片的标签与替代文本
  // 复用 identity.review.*。
  "operator.workers.detail.identity.title": "身份核验",
  "operator.workers.detail.identity.documentType": "证件类型",
  "operator.workers.detail.identity.expiresOn": "有效期",
  "operator.workers.detail.identity.reviewedAt": "最近审核时间",
  "operator.workers.detail.identity.notReviewed": "尚未审核",
  "operator.workers.detail.identity.rejectReason": "最近一次驳回理由",
  "operator.workers.detail.identity.idPhotoDeleted": "证件照已删除",
  // 工作权利（#2760，ADR 0023）：类型的取值文案复用 identity.workRights
  // .type.*；签证号码不在本页显示。
  "operator.workers.detail.identity.workRightsType": "工作权利类型",
  "operator.workers.detail.identity.visaExpiresOn": "签证到期日",
  // 工作权利证明文件（#2825，UAT R4 Q2）：与证件照同一套 /photos/:ref
  // 访问控制（只有 Operator 能打开，其他人 404）。按保留期删除的显示
  // 「已删除」，没上传或 ref 形状不合格整行不渲染。
  "operator.workers.detail.identity.workRightsProof": "工作权利证明",
  "operator.workers.detail.identity.workRightsProofAlt": "工人提交的工作权利证明",
  "operator.workers.detail.identity.workRightsProofDeleted": "工作权利证明已删除",
  // 「调查中，暂停删除」标记（#2650，15c/15）：标记表单（原因必填）与
  // 标记显示（标记人、时间、原因）。原因可能含个人信息（ADR 0021），
  // 只在本页回显 Operator 填的原文，不进日志。
  "operator.workers.detail.identity.hold.set": "标记调查中",
  "operator.workers.detail.identity.hold.setSubmitting": "标记中…",
  "operator.workers.detail.identity.hold.clear": "取消标记",
  "operator.workers.detail.identity.hold.clearSubmitting": "取消中…",
  "operator.workers.detail.identity.hold.reasonLabel": "原因",
  "operator.workers.detail.identity.hold.banner": "调查中，暂停删除",
  "operator.workers.detail.identity.hold.setBy": "标记人",
  "operator.workers.detail.identity.hold.at": "标记时间",
  "operator.workers.detail.identity.hold.reason": "原因",
  "operator.workers.detail.identity.hold.error.reasonMissing": "标记时必须填写原因。",
  "operator.workers.detail.identity.hold.error.reasonTooLong": "原因不能超过 500 字。",
  "operator.workers.detail.identity.hold.error.invalidCharacters":
    "原因不合法：不能为空，也不能包含控制字符。",
  // 银行账户卡片（#2825，UAT R4 Q2）：只有掩码（ADR 0015：完整账号只在
  // 财务的 Payout 页面出现），general 与 finance 两档都显示；没填过显示
  // 「未填写银行账户」。
  "operator.workers.detail.bank.title": "银行账户",
  "operator.workers.detail.bank.accountName": "户名",
  "operator.workers.detail.bank.accountNumber": "账号",
  "operator.workers.detail.bank.updatedAt": "更新时间",
  "operator.workers.detail.bank.empty": "未填写银行账户",
  // Credential 区块（#2827，UAT R4 Q2）：只读列出该 Worker 的全部
  // Credential——类型名、状态、到期日。状态文案复用 Worker 自己页面的
  // worker.credentials.state.*（本票 decided 决定），保证两页一致；证书
  // 照片与执照号只在 /operator/credentials 显示。空状态文案照票面原文。
  "operator.workers.detail.credentials.title": "Credential",
  "operator.workers.detail.credentials.column.type": "Credential",
  "operator.workers.detail.credentials.column.state": "状态",
  "operator.workers.detail.credentials.column.expiresOn": "到期日",
  "operator.workers.detail.credentials.empty": "尚未提交 Credential",
  // Reliability 区块（#2820，UAT R4 G2-a）：只读，口径与 Worker 自己的
  // /worker/me（worker.me.reliability.*）一致，术语照抄。「已撤销，已还
  // {n} 分」一行是本页新增：Worker 侧按 #2692 直接跳过撤销的 No-show，
  // 这里要列出来并写明还了多少分。分数、门槛与还分值来自 loader 传的
  // RELIABILITY_CONFIG，文案里不写死数字。
  "operator.workers.detail.reliability.section": "Reliability",
  "operator.workers.detail.reliability.score": "Reliability 分数",
  "operator.workers.detail.reliability.threshold": "抢单要求的最低分数",
  "operator.workers.detail.reliability.statusOk": "正常",
  "operator.workers.detail.reliability.statusLow": "分数过低，不能抢单",
  "operator.workers.detail.reliability.statusSuspendedBefore": "停接单至",
  "operator.workers.detail.reliability.column.kind": "类型",
  "operator.workers.detail.reliability.column.day": "日期",
  "operator.workers.detail.reliability.column.points": "分值",
  "operator.workers.detail.reliability.light": "轻度放弃",
  "operator.workers.detail.reliability.heavy": "重度放弃",
  "operator.workers.detail.reliability.afterStart": "开工后放弃",
  "operator.workers.detail.reliability.noShow": "No-show",
  "operator.workers.detail.reliability.disputeLoss": "Dispute 败诉",
  "operator.workers.detail.reliability.recoveryRefused": "拒绝返修",
  "operator.workers.detail.reliability.recoveryTimedOut": "返修超时",
  "operator.workers.detail.reliability.overturned": "已撤销，已还 {n} 分",
  "operator.workers.detail.reliability.overturnedBadge": "已撤销",
  "operator.workers.detail.reliability.empty": "暂无扣分记录。",
  "operator.workers.detail.reliability.lookback": "只统计最近 90 天。",
};

export default zhCN;
