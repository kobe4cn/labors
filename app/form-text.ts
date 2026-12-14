// 表单文本字段的共用判定的原路径（#320 建，#1131 下沉到 core）：规则与
// parseStrictText / parseFreeText 现在在 app/core/text-fields.ts，Core 的
// publishJob 与表单层用同一份判定。本文件只再导出，表单解析、路由与测试
// 的既有 import 不用改；依赖方向只允许 form → core（core 不 import 这里）。
export { parseFreeText, parseStrictText, type TextErrorCode } from "./core/text-fields";
