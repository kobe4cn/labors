// 简体中文字典，/account 的键（account.*），与 en/account.ts 的键集合一致
//（Record<keyof typeof enAccount, string> 强制齐全；en 全量键在 index.ts 合并处校验）。
import enAccount from "../en/account";

const zhCN: Record<keyof typeof enAccount, string> = {
  "account.metaTitle": "账号 · Worko",
  "account.title": "账号",
  "account.description": "姓名选填，只有本人和运营人员可以看到。",
  "account.name.label": "姓名",
  "account.name.help": "选填。留空保存即清除姓名。",
  "account.save": "保存",
  "account.saving": "保存中…",
  "account.saved": "已保存。",
  "account.link": "账号",
  "account.error.invalidCharacters": "姓名里有不允许的字符。",
  "account.error.blank": "姓名不能只有空白；留空保存即清除。",
  "account.error.tooLong": "姓名最长 80 个字符。",
  "account.error.invalid": "请输入有效的姓名。",
};

export default zhCN;
