// English dictionary, keys for the public legal pages /privacy and /terms
// (legal.*, #1717): page meta, "updated" prefix and the pending-legal-review
// banner. The long body text does NOT live here — it comes from app/legal
// (see app/legal/index.ts for why). The entry-link texts for the next ticket
// (#1718: footer + login step) are already included so #1718 does not have to
// touch these files again.
export default {
  "legal.privacy.metaTitle": "Privacy Policy · Labors",
  "legal.privacy.metaDescription":
    "How Labors collects, uses and protects your personal information.",
  "legal.terms.metaTitle": "Terms of Service · Labors",
  "legal.terms.metaDescription":
    "The terms that apply when you use Labors to post or grab jobs.",
  "legal.updated": "Last updated",
  "legal.draftBanner.title": "Awaiting final legal review",
  "legal.draftBanner.body":
    "This text is a placeholder. The lawyer-approved version will replace it before launch.",
  // 入口链接文字（#1718 接线用）：页脚两处 + 登录页选角色步骤的同意文案
  // （前缀 + 服务条款链接 + 中缀 + 隐私政策链接 + 后缀；zh-CN 把书名号放
  // 在前后缀里，链接本身是裸标题）。
  "legal.link.privacy": "Privacy Policy",
  "legal.link.terms": "Terms of Service",
  "legal.login.agreePrefix": "By continuing, you agree to our ",
  "legal.login.agreeMiddle": " and ",
  "legal.login.agreeSuffix": ".",
} as const;
