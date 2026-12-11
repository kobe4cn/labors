// 展示型名称字段的共用校验常量（#492 从 app/operator/new-category-form.ts
// 搬进 core）：Category 与 Credential 类型的名称共用同一条规则——
// 「同一种校验全仓只有一份」。规则本身见 NAME_INVISIBLE 的注释。

/** 名称长度上限（按 trim 后的长度算）。 */
export const MAX_NAME_LENGTH = 80;

/**
 * 名称里要挡的字符：C0 控制字符与 DEL（PG 的 jsonb 不收 NUL，入库前
 * 必须挡）、C1 控制字符、双向控制符与零宽字符（渲染时不可见或改变
 * 方向，能冒充展示出来的名称——app/test/malicious-inputs.ts 的
 * invisibleAndBidi 注释：名称一类展示型字段必须拒）。
 */
export const NAME_INVISIBLE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
