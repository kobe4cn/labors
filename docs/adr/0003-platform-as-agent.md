# 平台作为代理而非服务主体

> 适用范围（2026-12，#2791）：代理模式目前同时适用于 Outcome-based 与 Hourly（Worker Status 均为 Independent Contractor）；Independent Contractor 以外的 Worker Status 不在本 ADR 内，见 [ADR 0030](0030-engagement-model-hourly-behind-legal-switch.md)。税务发票按 Assignment 开具。

服务合同在 Requester 与 Worker 之间成立，平台只负责撮合、托管资金并收取 Service Fee；税务发票由平台以 Worker 名义自动生成（buyer-created tax invoice），Worker 已注册 GST 时含 GST，否则不含。选择代理而非主体，是为了契合 Worker 作为独立承包人的定位、降低平台被认定为雇主的风险，并避免平台对整单收取 GST、对服务质量承担直接责任。上线前需由新西兰会计或律师确认。
