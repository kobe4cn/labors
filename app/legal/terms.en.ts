// 服务条款（英文，#1717）：结构化占位文案，待律师定稿（status: "draft"）。
// 定稿只改这个文件，页面代码不动。
import type { LegalDoc } from "./index";

const termsEn: LegalDoc = {
  status: "draft",
  title: "Terms of Service",
  updated: "2026-12-16",
  sections: [
    {
      heading: "About these terms",
      paragraphs: [
        "Placeholder text: this draft is awaiting final legal review and will be replaced with the lawyer-approved version.",
        "These terms govern the use of the Labors platform, where Requesters post jobs with a fixed price and Workers grab and complete them.",
      ],
    },
    {
      heading: "Roles on the platform",
      paragraphs: [
        "A Requester posts a job with a fixed price and a time window; a Worker grabs the job and completes it.",
        "The platform holds the job price while the work is under way and pays it out in stages as the work progresses.",
      ],
    },
    {
      heading: "Prices and payments",
      paragraphs: [
        "The job price shown to the Worker is the amount the Worker receives; the platform's service fee is shown separately and never deducted from the job price.",
        "Placeholder text: payment timing, refund handling and taxes will be detailed in the final version.",
      ],
    },
    {
      heading: "Completing a job",
      paragraphs: [
        "A Worker completes a job by finishing the agreed work within the time window and uploading the required completion photos.",
        "A Requester reviews the result and may accept it or raise a warranty claim within the period set out in the final version.",
      ],
    },
    {
      heading: "Acceptable use",
      paragraphs: [
        "You must provide accurate information, keep your account secure, and treat other users with respect.",
        "Placeholder text: prohibited conduct and enforcement actions will be detailed in the final version.",
      ],
    },
    {
      heading: "Changes to these terms",
      paragraphs: [
        "We may update these terms from time to time; the updated date at the top of this page shows when they last changed.",
        "Placeholder text: notice period and continued-use provisions will be detailed in the final version.",
      ],
    },
  ],
};

export default termsEn;
