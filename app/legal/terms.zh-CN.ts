// 服务条款（简体中文，#1717）：与 terms.en.ts 的小节结构一一对应（同样
// 数量的小节、同样的 status），措辞以律师定稿为准。
import type { LegalDoc } from "./index";

const termsZhCn: LegalDoc = {
  status: "draft",
  title: "服务条款",
  updated: "2026-12-16",
  sections: [
    {
      heading: "关于本条款",
      paragraphs: [
        "占位文案：本稿待律师定稿，定稿后将替换为律师审定的正式版本。",
        "本条款适用于 Labors 平台的使用：Requester 以一口价发布工单，Worker 抢单并完成工单。",
      ],
    },
    {
      heading: "平台中的角色",
      paragraphs: [
        "Requester 以一口价和时间窗口发布工单；Worker 抢单并完成工单。",
        "工单进行期间平台托管工单价格，并随工单推进按阶段打款。",
      ],
    },
    {
      heading: "价格与支付",
      paragraphs: [
        "Worker 看到的工单价格即 Worker 到手的金额；平台的服务费单独展示，绝不从工单价格中扣减。",
        "占位文案：支付时点、退款处理与税费将在正式版本中详述。",
      ],
    },
    {
      heading: "完成工单",
      paragraphs: [
        "Worker 在时间窗口内完成约定工作并上传所需的完工照片，即完成工单。",
        "Requester 查看结果后可以验收，也可以在正式版本载明的期限内发起质保理赔。",
      ],
    },
    {
      heading: "可接受的使用",
      paragraphs: [
        "你必须提供准确的信息、保管好自己的账号，并尊重其他用户。",
        "占位文案：禁止行为与处置措施将在正式版本中详述。",
      ],
    },
    {
      heading: "条款的变更",
      paragraphs: [
        "我们可能不时更新本条款；本页顶部的更新日期显示最近一次变更的时间。",
        "占位文案：通知期限与继续使用视为接受的条款将在正式版本中详述。",
      ],
    },
  ],
};

export default termsZhCn;
