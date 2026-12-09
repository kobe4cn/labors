// 简体中文字典，与 en/error.ts 的键集合一致（Record<keyof typeof enError, string> 强制齐全）。
// 403 / 404 / 500 正式错误页（#154）；译名按统一译名表，en 全量键在 index.ts 合并处校验。
import enError from "../en/error";

const zhCN: Record<keyof typeof enError, string> = {
  "error.403.title": "没有权限访问这个页面",
  "error.403.body": "如果你认为这是误判，请联系平台客服。",
  "error.404.title": "页面不存在",
  "error.404.body": "你要访问的页面不存在或已被移动。",
  // 404 以外的 4xx（405 等）：请求本身处理不了，不是权限、也不是页面不存在。
  "error.4xx.title": "无法处理这个请求",
  "error.4xx.body": "这种请求方式或地址不受支持。",
  "error.500.title": "出错了",
  "error.500.body": "服务出了点问题，请稍后再试。",
  "error.backHome": "回到首页",
};

export default zhCN;
