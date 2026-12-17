# RDS 告警（#1743，#1425 拆 5/5）：数据库的存储、CPU、连接数，经同一个
# SNS 主题发邮件（订阅见 docs/runbook.md「运维告警（ops-alert）」，apply
# 后要点确认邮件才生效）。单独一个文件不并进 monitoring.tf：那边的约定
# 测试单读 monitoring.tf、断言里面 aws_cloudwatch_metric_alarm 只有
# ops_alert 一组。各条告警的含义与第一步处理见 docs/runbook.md
# 「RDS 告警（#1743）」，全部告警的索引见「告警总表」。
#
# 三条告警的 treat_missing_data 都用默认的 missing（缺数据不算违规）：
# 实例正常运行时指标一直有数据点；实例停了、删了这三条不会响，那种
# 「整站不可用」由 ALB 的两条健康告警（monitoring-alb.tf）兜住。
locals {
  # FreeStorageSpace 的单位是字节，阈值按初始分配存储的 20% 折成字节。
  # 读变量不读 aws_db_instance.main.allocated_storage：存储开了自动扩容
  # （max_allocated_storage），实际分配会涨，按初始分配算的阈值不随
  # plan 漂移。
  rds_free_storage_threshold_bytes = var.db_allocated_storage * 0.2 * 1024 * 1024 * 1024

  # 连接数阈值：没建参数组，max_connections 是 PG 默认公式
  # LEAST(DBInstanceClassMemory/9531392, 5000)，但 DBInstanceClassMemory
  # 是扣掉操作系统与 RDS 管理进程后的内存，小规格扣得多（2 GiB 规格实测
  # 191，按标称内存算是 225）。代标称内存会高估到阈值高过真实上限、告警
  # 永远不响，所以直接登记各规格的 max_connections：small / medium 取同
  # 内存档 t3 的第三方实测（PG 17、默认参数组），micro 没有实测，按 AWS
  # 文档里 MySQL 例子的扣减量推算约 79。上线后在实例上跑
  # SHOW max_connections; 用实测值回填（见 runbook）。lookup 不给默认
  # 值——换了没登记的规格 plan 直接报错，逼着把新规格补进来。
  rds_max_connections = {
    "db.t4g.micro"  = 79
    "db.t4g.small"  = 191
    "db.t4g.medium" = 402
  }

  rds_connections_threshold = floor(lookup(local.rds_max_connections, var.db_instance_class) * 0.8)
}

# 剩余存储低于初始分配的 20%：快满了。自动扩容要等剩余不足 10% 才触发，
# 这条会先响，留出人工介入的时间。
resource "aws_cloudwatch_metric_alarm" "rds_free_storage_low" {
  alarm_name          = "${var.project}-${var.environment}-rds-free-storage-low"
  alarm_description   = "RDS 剩余存储低于初始分配的 20%：含义与第一步处理见 docs/runbook.md「RDS 告警（#1743）」。"
  namespace           = "AWS/RDS"
  metric_name         = "FreeStorageSpace"
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "LessThanThreshold"
  threshold           = local.rds_free_storage_threshold_bytes
  treat_missing_data  = "missing"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.main.identifier
  }
}

# CPU 平均连续 3 轮（各 5 分钟，共 15 分钟）高于 80%：短尖峰（备份、
# 迁移、一次性批量任务）不告警，持续高负载才响。
resource "aws_cloudwatch_metric_alarm" "rds_cpu_high" {
  alarm_name          = "${var.project}-${var.environment}-rds-cpu-high"
  alarm_description   = "RDS CPU 连续 15 分钟高于 80%：含义与第一步处理见 docs/runbook.md「RDS 告警（#1743）」。"
  namespace           = "AWS/RDS"
  metric_name         = "CPUUtilization"
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 3
  comparison_operator = "GreaterThanThreshold"
  threshold           = 80
  treat_missing_data  = "missing"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.main.identifier
  }
}

# 连接数高于估算 max_connections 的 80%：连接耗尽时新连接直接被拒、
# 应用整站报错，到 80% 就介入。Maximum、1 分钟一轮看 5 轮：短时连接
# 风暴也看得见。
resource "aws_cloudwatch_metric_alarm" "rds_connections_high" {
  alarm_name          = "${var.project}-${var.environment}-rds-connections-high"
  alarm_description   = "RDS 连接数高于估算 max_connections 的 80%：含义与第一步处理见 docs/runbook.md「RDS 告警（#1743）」。"
  namespace           = "AWS/RDS"
  metric_name         = "DatabaseConnections"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 5
  comparison_operator = "GreaterThanThreshold"
  threshold           = local.rds_connections_threshold
  treat_missing_data  = "missing"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.main.identifier
  }
}
