// 隐私政策（简体中文，#1717）：与 privacy.en.ts 的小节结构一一对应（同样
// 数量的小节、同样的 status），措辞以律师定稿为准。
import type { LegalDoc } from "./index";

const privacyZhCn: LegalDoc = {
  status: "draft",
  title: "隐私政策",
  updated: "2026-12-16",
  sections: [
    {
      heading: "关于本政策",
      paragraphs: [
        "占位文案：本稿待律师定稿，定稿后将替换为律师审定的正式版本。",
        "本政策依据新西兰《2020 年隐私法》（Privacy Act 2020）说明 Labors 如何收集、使用、存储和保护个人信息。",
      ],
    },
    {
      heading: "手机号",
      paragraphs: [
        "注册或登录时我们会收集你的手机号，用于建立并验证你的账号。",
        "手机号用于以短信发送验证码，并就你发布或抢单的工单与你联系。",
      ],
    },
    {
      heading: "定位",
      paragraphs: [
        "我们收集每个工单的街道地址，由 Requester 发布工单时填写。",
        "地址与服务范围用于向你展示附近的工单、把 Worker 匹配到能到达的工单，以及便于双方在现场碰面。",
      ],
    },
    {
      heading: "照片",
      paragraphs: [
        "我们收集你上传到平台的照片，例如反映工单状态的照片。",
        "照片存储在我们的对象存储中，用做工单完成情况的证据，用于验收以及处理 Requester 与 Worker 之间的争议。",
      ],
    },
    {
      heading: "银行账号",
      paragraphs: [
        "Worker 提供银行账号，用于我们就完成的工单打款。",
        "银行账号信息只用于打款及相关记录保存。",
      ],
    },
    {
      heading: "你的权利与联系方式",
      paragraphs: [
        "依据新西兰《2020 年隐私法》，你可以向我们申请查阅我们持有的关于你的个人信息，并申请更正。",
        "占位文案：隐私查询的联系方式将在正式版本中补充。",
      ],
    },
  ],
};

export default privacyZhCn;
