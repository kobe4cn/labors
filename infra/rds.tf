# RDS PostgreSQL（#1423 拆 3c）：只放私有子网、只收 ECS 安全组的 5432，
# 存储加密、删除保护、自动备份常开；Multi-AZ 由变量按预算决定。主密码
# 由 RDS 托管进 Secrets Manager（manage_master_user_password），不进代码
# 与 state，也不在这里写 password。
#
# 不建自定义参数组：PG 15 起默认参数组 rds.force_ssl = 1，连接强制 TLS
#（应用侧的 TLS 配置现状与后续见 #1716，README 的 DATABASE_URL 一节）。

resource "aws_db_subnet_group" "main" {
  name       = "${var.project}-${var.environment}-db"
  subnet_ids = aws_subnet.private[*].id

  tags = {
    Name = "${var.project}-${var.environment}-db"
  }
}

resource "aws_db_instance" "main" {
  identifier     = "${var.project}-${var.environment}-db"
  engine         = "postgres"
  engine_version = var.db_engine_version
  instance_class = var.db_instance_class
  db_name        = "labors"
  username       = var.db_username

  allocated_storage       = var.db_allocated_storage
  max_allocated_storage   = var.db_max_allocated_storage
  storage_encrypted       = true
  deletion_protection     = true
  publicly_accessible     = false
  multi_az                = var.db_multi_az
  backup_retention_period = var.db_backup_retention_days

  manage_master_user_password = true
  db_subnet_group_name        = aws_db_subnet_group.main.name
  vpc_security_group_ids      = [aws_security_group.rds.id]

  skip_final_snapshot        = false
  final_snapshot_identifier  = "${var.project}-${var.environment}-db-final"
  copy_tags_to_snapshot      = true
  auto_minor_version_upgrade = true

  tags = {
    Name = "${var.project}-${var.environment}-db"
  }
}
