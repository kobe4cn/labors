// 隐私政策（英文，#1717）：结构化占位文案，待律师定稿（status: "draft"）。
// 定稿只改这个文件，页面代码不动。小节按新西兰 Privacy Act 2020 的告知
// 要求列出平台收集的主要个人信息——手机号、定位、照片、银行账号——各自
// 的收集与用途；措辞以律师定稿为准。
import type { LegalDoc } from "./index";

const privacyEn: LegalDoc = {
  status: "draft",
  title: "Privacy Policy",
  updated: "2026-12-22",
  sections: [
    {
      heading: "About this policy",
      paragraphs: [
        "Placeholder text: this draft is awaiting final legal review and will be replaced with the lawyer-approved version.",
        "This policy describes how Worko collects, uses, stores and protects personal information under the New Zealand Privacy Act 2020.",
      ],
    },
    {
      heading: "Mobile number",
      paragraphs: [
        "We collect your mobile number when you register or log in, so that we can create and verify your account.",
        "Your mobile number is used to send verification codes by text message and to contact you about jobs you post or grab.",
      ],
    },
    {
      heading: "Location",
      paragraphs: [
        "We collect the street address of each job, entered by the Requester when posting the job.",
        "Addresses and service areas are used to show you jobs near you, to match Workers to jobs they can reach, and to let the parties meet on site.",
      ],
    },
    {
      heading: "Photos",
      paragraphs: [
        "We collect photos that you upload to the platform, such as photos showing the state of a job.",
        "Photos are stored in our object storage and used as evidence of the work done, for acceptance and for resolving disputes between Requesters and Workers.",
        "To verify a Worker's identity we also collect a photo of their identity document (a New Zealand driver licence or passport), a selfie, and the document's type and expiry date; when a review is approved we also record the legal name and document number shown on the document. We collect these to verify each Worker's identity before they can grab jobs, to prevent impersonation, and to resolve disputes.",
        "Identity document photos, legal names and document numbers can be seen only by our platform operations staff: Requesters and Workers cannot see identity document photos — not even the Worker who submitted one. The selfie is used as the Worker's in-app avatar, and the Requester of that assignment can see it from the moment the assignment is grabbed until 7 days after acceptance; outside that window, nobody outside our operations staff can see it.",
        "We keep identity document photos for as long as a Worker's account exists and remains active, and a scheduled process deletes them 12 months after the Worker's last activity; we do not delete them while the Worker is marked as under investigation, or has an open Dispute or Warranty Claim. The exact retention period will be confirmed by our lawyer before launch. After deletion we keep the verification outcome, the document type and expiry date, the legal name and document number, and the review records; the selfie stays as the Worker's avatar.",
      ],
    },
    {
      heading: "Bank account",
      paragraphs: [
        "Workers provide a bank account number so that we can pay out earnings for completed work.",
        "Bank account details are used only for payouts and the associated record keeping.",
      ],
    },
    {
      heading: "Your rights and contact",
      paragraphs: [
        "Under the New Zealand Privacy Act 2020 you may ask us for access to the personal information we hold about you, and ask us to correct it.",
        "Placeholder text: contact details for privacy requests will be added in the final version.",
      ],
    },
  ],
};

export default privacyEn;
