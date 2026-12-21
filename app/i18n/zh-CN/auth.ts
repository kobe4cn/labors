// 简体中文字典，/login 的键（auth.*），与 en/auth.ts 的键集合一致
//（Record<keyof typeof enAuth, string> 强制齐全；en 全量键在 index.ts 合并处校验）。
import enAuth from "../en/auth";

const zhCN: Record<keyof typeof enAuth, string> = {
  "auth.login.metaTitle": "登录 · Labors",
  "auth.login.title": "登录",
  "auth.login.description": "用手机号登录 Labors，发布工单或抢单。",
  "auth.phone.label": "手机号",
  "auth.phone.help": "新西兰手机号，如 021 000 0002",
  "auth.requestCode.submit": "获取验证码",
  "auth.requestCode.sending": "发送中…",
  "auth.code.title": "输入验证码",
  "auth.code.sentTo": "输入发到以下手机号的 6 位验证码",
  "auth.code.devHint": "开发环境：用 npx tsx scripts/dev-login-code-cli.ts \"<手机号>\" 取码。",
  "auth.code.smsFailedDevNotice": "短信没有发出去（开发环境），请用 dev-login-code-cli 取码后填入。",
  "auth.code.submit": "登录",
  "auth.code.changePhone": "换个手机号",
  "auth.role.title": "选择你的角色",
  "auth.role.description": "这个手机号还没注册，你想怎么使用 Labors？",
  "auth.role.requester": "发单方——发布一口价工单",
  "auth.role.worker": "工人——抢单并完成工单",
  "auth.error.invalid_phone": "请输入合法的手机号，如 021 000 0002。",
  "auth.error.too_soon": "验证码刚发过，请等 1 分钟再获取。",
  "auth.error.no_challenge": "没有找到验证码，请重新获取。",
  "auth.error.expired": "验证码已过期，请重新获取。",
  "auth.error.too_many_attempts": "尝试次数过多，请重新获取验证码。",
  "auth.error.wrong_code": "验证码不对，请检查后重试。",
  "auth.error.role_not_allowed": "这个角色不能自助注册。",
  "auth.error.sms_failed": "短信发送失败，请稍后再试。",
};

export default zhCN;
