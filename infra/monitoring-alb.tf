# ALB 告警（#1740，#1425 拆 2/5）：5xx 比例与目标健康检查，经同一个 SNS
# 主题发邮件（订阅见 docs/runbook.md「运维告警（ops-alert）」，apply 后
# 要点确认邮件才生效）。单独一个文件不并进 monitoring.tf：那边的约定
# 测试单读 monitoring.tf、断言里面 aws_cloudwatch_metric_alarm 只有
# ops_alert 一组。各条告警的含义与第一步处理见 docs/runbook.md
# 「ALB 告警（#1740）」。
resource "aws_cloudwatch_metric_alarm" "alb_5xx_ratio" {
  alarm_name          = "${var.project}-${var.environment}-alb-5xx-ratio"
  alarm_description   = "ALB 5xx 比例超阈值：含义与第一步处理见 docs/runbook.md「ALB 告警（#1740）」。"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  threshold           = var.alb_5xx_ratio_threshold
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]

  # 5xx 分 ELB 自身与 target 两路，合成比例得用 metric_query。没有 5xx
  # 时这两个指标根本没有数据点，不 FILL 相加为空、告警永不触发；没有
  # 流量时 IF 挡住除零（低流量下比例会放大，有意不设最小请求数门槛，
  # 见 runbook）。
  metric_query {
    id = "m1"

    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "HTTPCode_ELB_5XX_Count"
      period      = 300
      stat        = "Sum"

      dimensions = {
        LoadBalancer = aws_lb.app.arn_suffix
      }
    }
  }

  metric_query {
    id = "m2"

    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "HTTPCode_Target_5XX_Count"
      period      = 300
      stat        = "Sum"

      dimensions = {
        LoadBalancer = aws_lb.app.arn_suffix
      }
    }
  }

  metric_query {
    id = "m3"

    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "RequestCount"
      period      = 300
      stat        = "Sum"

      dimensions = {
        LoadBalancer = aws_lb.app.arn_suffix
      }
    }
  }

  metric_query {
    id          = "e1"
    expression  = "IF(m3 > 0, (FILL(m1, 0) + FILL(m2, 0)) / m3, 0)"
    return_data = true
  }
}

# 健康检查打 /healthz（infra/alb.tf）：interval 15、unhealthy_threshold
# 5，单个 target 判定不健康约 75 秒；滚动部署会短暂出现不健康 target，
# 所以「有不健康 target」连续 5 分钟才告警；「健康 target 少于 1」只
# 容忍 2 分钟、缺数据按 breaching 处理。依据见 runbook。
resource "aws_cloudwatch_metric_alarm" "alb_unhealthy_hosts" {
  alarm_name          = "${var.project}-${var.environment}-alb-unhealthy-hosts"
  alarm_description   = "ALB target 持续不健康：含义与第一步处理见 docs/runbook.md「ALB 告警（#1740）」。"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "UnHealthyHostCount"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 5
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]

  dimensions = {
    TargetGroup  = aws_lb_target_group.web.arn_suffix
    LoadBalancer = aws_lb.app.arn_suffix
  }
}

resource "aws_cloudwatch_metric_alarm" "alb_no_healthy_hosts" {
  alarm_name          = "${var.project}-${var.environment}-alb-no-healthy-hosts"
  alarm_description   = "ALB 没有健康 target：含义与第一步处理见 docs/runbook.md「ALB 告警（#1740）」。"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HealthyHostCount"
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 2
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = "breaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]

  dimensions = {
    TargetGroup  = aws_lb_target_group.web.arn_suffix
    LoadBalancer = aws_lb.app.arn_suffix
  }
}
