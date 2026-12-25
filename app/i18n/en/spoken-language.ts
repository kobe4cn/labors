// 英文字典，Worker「会说的语言」（UAT 第四轮 Q4，#2814）的文案
// namespace：资料页多选区块（section / help / 按语言 id 的显示名）与
// Requester Job 详情页 Worker 卡里的展示行（requesterLabel + separator）。
// 语言 id 见 app/core/spoken-language.ts 的 SPOKEN_LANGUAGE_IDS（ISO 639-1
// 加 other）。English、中文两项在两种界面语言都用本名（#2814 的 e2e 要求
// 英文界面显示「English, 中文」）；Te reo Māori 用毛利语自称。
const en = {
  "spokenLanguage.section": "Languages I speak",
  "spokenLanguage.help": "Shown to the requester after you grab a job.",
  "spokenLanguage.requesterLabel": "Speaks: ",
  "spokenLanguage.separator": ", ",
  "spokenLanguage.en": "English",
  "spokenLanguage.zh": "中文",
  "spokenLanguage.mi": "Te reo Māori",
  "spokenLanguage.sm": "Samoan",
  "spokenLanguage.to": "Tongan",
  "spokenLanguage.hi": "Hindi",
  "spokenLanguage.tl": "Tagalog",
  "spokenLanguage.ko": "Korean",
  "spokenLanguage.other": "Other",
};

export default en;
