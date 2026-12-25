# 对外 API 通用约定

适用于机构接口 `/api/partner/v1/...`，以后的 Worker API（#29）沿用除鉴权以外的全部约定。背景和理由见 [ADR 0031](../adr/0031-partner-api-integration-webhook-bulk-import.md)。具体端点和事件随功能加入，以 OpenAPI 3.1 文件为准。

## 传输

- 只接受 HTTPS。请求和响应体都是 JSON（`Content-Type: application/json`），字符集 UTF-8。
- 基础路径：`/api/partner/v1`。

## 鉴权

- 每个请求带 `Authorization: Bearer <API Key>`。API Key 属于一个 Integration，前缀 `wk_live_`。
- key 无效、过期、已撤销或 Integration 已停用：401。key 有效但 Integration 的 Organization Role 不含所需 Permission，或对象不在其 Organization 范围内：403；为了不泄露对象是否存在，读不到的单个对象一律返回 404。
- 每个 Integration 最多同时两把有效 key；轮换做法是先生成新 key、切换、再撤销旧 key。key 最长 12 个月到期。

## 字段与取值

- JSON 字段用 camelCase。
- ID 是不透明字符串，调用方不得解析或拼接。
- 时间用 ISO 8601、UTC，带 `Z`，如 `2026-12-25T03:04:05Z`；只有日期的字段用 `YYYY-MM-DD`，并在字段说明里写明时区（默认 Pacific/Auckland）。
- 金额用整数分加币种：`{ "amount": 12345, "currency": "NZD" }`。
- 调用方必须忽略不认识的字段和枚举值。

## 错误

用 RFC 9457 `application/problem+json`，另加稳定的 `code`：

```json
{
  "type": "/api/problems/validation_failed",
  "title": "Validation failed",
  "status": 422,
  "code": "validation_failed",
  "detail": "phone is not a valid NZ mobile number",
  "errors": [{ "field": "phone", "code": "invalid_format" }]
}
```

调用方按 `code` 判断，不按 `title`、`detail` 的文案判断。

| 状态 | 含义 |
|---|---|
| 400 | 请求格式错误，或缺少 `Idempotency-Key` |
| 401 | 鉴权失败 |
| 403 | 无相应 Permission |
| 404 | 对象不存在或不可见 |
| 409 | 与当前状态冲突 |
| 422 | 校验失败，或 `Idempotency-Key` 重复但 body 不同 |
| 429 | 超过限流 |

## 分页

- 列表接口用游标分页：`?limit=50&cursor=<opaque>`。`limit` 默认 50，最大 100。
- 响应：`{ "data": [...], "nextCursor": "<opaque>" | null }`。游标不透明，只在短时间内有效。

## 幂等

- 所有会创建或改变状态的 POST 必须带 `Idempotency-Key`（调用方生成，建议 UUID）。
- 同一个 Integration 用同一个 key 重放，返回第一次的状态码和响应体；key 相同但 body 不同返回 422。key 保存 24 小时。

## 限流

- 默认每个 Integration 每分钟 120 次，可按 Integration 调高。
- 超限返回 429，带 `Retry-After`（秒）。

## 版本

- 主版本在 URL。加字段、加可选参数、加事件类型、加枚举值是兼容变更；删字段、改语义出新主版本。
- 旧版本弃用后至少保留 12 个月，期间响应带 `Deprecation` 和 `Sunset` 头。

## Webhook

- 订阅挂在 Integration 上：登记接收 URL（必须 HTTPS）和事件类型。
- 事件只带引用，不带数据内容；需要数据时回调 API 获取：

  ```json
  {
    "id": "evt_...",
    "type": "referral.accepted",
    "occurredAt": "2026-12-25T03:04:05Z",
    "data": { "object": "referral", "id": "ref_..." }
  }
  ```

  （事件类型名仅为示例，实际清单随功能加入。）
- 签名按 [Standard Webhooks](https://www.standardwebhooks.com/)：请求头 `webhook-id`、`webhook-timestamp`、`webhook-signature`；签名为 HMAC-SHA256(`<id>.<timestamp>.<body>`)，每个接收 URL 一个 secret，可轮换（轮换期间两个签名并列）。接收方应拒绝时间戳偏差超过 5 分钟的请求。
- 至少送达一次，不保证顺序；接收方按 `webhook-id` 去重，以回调 API 取到的当前状态为准。
- 接收方 15 秒内返回 2xx 视为送达。失败按指数退避，约 24 小时内重试 8 次；连续失败满 3 天停用该接收 URL 并通知管理员。
- 投递记录保存 30 天，管理员可以在机构端查看和手动重发。

## 批量导入（机构端页面）

- 文件：CSV，UTF-8（可带 BOM），首行为列名，逗号分隔，RFC 4180 引号规则。每种导入的列定义随功能给出。
- 两步：上传 → 逐行预检报告 → 确认后只导入通过的行；失败行可导出为 CSV（附错误列），修改后重新上传。
- 每行与对应的 API 命令用同一套校验。
- 导入不创建 User，不告诉机构某个手机号是否已在平台上；只生成待本人接受的推荐或邀请。
