# 运维告警（#1739，#1425 拆 1/5）：`[ops-alert]` 日志按 key 区分的指标
# 过滤与告警。应用侧每失败一次打一行 `[ops-alert] <key> [ k=v …]` 日志
# （app/core/ops-alert.ts，多实例进程内不计数），这里给每个 key 在 web
# 和 scheduler 两个日志组各挂一条 metric filter 聚合计数，5 分钟内出现
# 到阈值就经 SNS 发邮件（订阅地址 alert_email，要点确认邮件才生效）。
# 各 key 的含义与第一步处理见 docs/runbook.md「运维告警（ops-alert）」。
# 新加告警 key：同步 locals.ops_alert_keys 与 runbook 一节，
# app/infra-conventions.test.ts 守住代码、terraform、runbook 三方一致。
resource "aws_sns_topic" "alerts" {
  name = "${var.project}-${var.environment}-alerts"
}

resource "aws_sns_topic_subscription" "alerts_email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

locals {
  # 与代码里每个 opsAlert("<key>") 一一对应，一行一个。scheduler-unhealthy
  # / scheduler-health-error 是 #1741 的健康检查打出来的（health CLI）。
  ops_alert_keys = [
    "no-show-auto-cancel-failed",
    "no-show-failed",
    "payment-failed-refund-error",
    "payment-failed-refunded",
    "payment-fallback-mismatch",
    "payment-intent-mismatch",
    "payment-intent-replay-conflict",
    "payment-intent-replay-error",
    "payment-intent-replay-expired",
    "payment-reconcile-amount-mismatch",
    "payment-reconcile-error",
    "payment-reconcile-no-intent",
    "refund-balance-insufficient",
    "refund-failed",
    "refund-reconcile-mismatch",
    "refund-replayed-voided",
    "scheduler-health-error",
    "scheduler-unhealthy",
    "stripe-collection-disabled",
    "stripe-webhook-malformed",
    "stripe-webhook-signature-invalid",
    "topup-intent-mismatch",
    "topup-refund-error",
    "topup-void-failed",
    "variation-topup-cancel-failed",
  ]

  # 公网请求就能触发的 key 提高阈值，扫描器打几行不至于发邮件；其余
  # key 默认 1（lookup 的兜底值）。
  ops_alert_thresholds = {
    "stripe-webhook-signature-invalid" = 10
  }

  # 「连续 2 次不健康才告警」（#1741）只能按 key 覆盖评估次数：rate 调度
  # 有抖动，一个 5 分钟窗口里可能落 0 次或 2 次检查，不能改成 period 600、
  # 阈值 2。其余 key 默认 1（lookup 的兜底值）；datapoints_to_alarm 同源
  # 取值，覆盖的 key 两个窗口都要违规才告警。
  ops_alert_evaluation_periods = {
    "scheduler-unhealthy" = 2
  }

  # oneoff 任务也写 scheduler 组（infra/ecs.tf），不用单独挂。
  ops_alert_log_groups = {
    web       = aws_cloudwatch_log_group.web.name
    scheduler = aws_cloudwatch_log_group.scheduler.name
  }

  # for_each 只吃 map：setproduct 出来的是「key × 日志组短名」的列表，
  # 转成以 "<短名>:<key>" 为键的 map。
  ops_alert_filters = {
    for pair in setproduct(local.ops_alert_keys, keys(local.ops_alert_log_groups)) :
    "${pair[1]}:${pair[0]}" => {
      key         = pair[0]
      group_label = pair[1]
      group_name  = local.ops_alert_log_groups[pair[1]]
    }
  }
}

resource "aws_cloudwatch_log_metric_filter" "ops_alert" {
  for_each = local.ops_alert_filters

  name           = "${var.project}-${var.environment}-ops-alert-${each.value.group_label}-${each.value.key}"
  log_group_name = each.value.group_name

  # pattern 必须是带引号的词组（按子串匹配，key 之间不许有前缀关系，
  # 约定测试守住）：方括号不放进引号，空格分隔的模式会把 [ ] 当成字段
  # 语法；末尾不加空格——无字段的 key（如 stripe-webhook-signature-
  # invalid）整行到 key 就结束。
  pattern = "\"[ops-alert] ${each.value.key}\""

  # 两个日志组发布到同一个指标（namespace 与 metric 名都是 key），
  # 不设 default_value——没有日志就不出数据点，告警靠
  # treat_missing_data = notBreaching 不误报。
  metric_transformation {
    name      = each.value.key
    namespace = "${var.project}/${var.environment}/ops-alert"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "ops_alert" {
  for_each = toset(local.ops_alert_keys)

  alarm_name          = "${var.project}-${var.environment}-ops-alert-${each.key}"
  alarm_description   = "[ops-alert] ${each.key}：含义与第一步处理见 docs/runbook.md「运维告警（ops-alert）」。"
  namespace           = "${var.project}/${var.environment}/ops-alert"
  metric_name         = each.key
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = lookup(local.ops_alert_evaluation_periods, each.key, 1)
  datapoints_to_alarm = lookup(local.ops_alert_evaluation_periods, each.key, 1)
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = lookup(local.ops_alert_thresholds, each.key, 1)
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}
