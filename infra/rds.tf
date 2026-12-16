# RDS PostgreSQL（#1423 拆 3c）：只放私有子网、只收 ECS 安全组的 5432，
# 存储加密、删除保护、自动备份常开；Multi-AZ 由变量按预算决定。主密码
# 由 RDS 托管进 Secrets Manager（manage_master_user_password），不进代码
# 与 state，也不在这里写 password。
#
# 托管主密码的自动轮换显式关掉（aws_secretsmanager_secret_rotation，
# rotation_enabled = false）：RDS 默认每 7 天轮换一次，而应用的
# DATABASE_URL 是人拼好写进应用 secret 的副本，轮换后旧密码失效、
# 应用连不上库。要换密码时按 infra/README.md 的说明手动轮换。
#
# 不建自定义参数组：PG 15 起默认参数组 rds.force_ssl = 1，连接强制 TLS
#（应用连接串带 sslmode = no-verify：加密但不校验证书，见 README 的
# DATABASE_URL 一节）。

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

  # 实例被删（误删或事故）时自动备份留在 AWS，恢复步骤见
  # docs/runbook.md「数据库备份与恢复（#1426）」；保留期 > 0 即开着
  # PITR，可恢复到保留窗口内的任意时间点。
  delete_automated_backups = false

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

# 关掉托管主密码的自动轮换（理由见文件头）。secret_id 引用实例属性而
# 不写死 ARN，保证在实例可用之后才生效（provider 文档「Disabling Master
# Password Rotation」）。
resource "aws_secretsmanager_secret_rotation" "db_master" {
  secret_id        = aws_db_instance.main.master_user_secret[0].secret_arn
  rotation_enabled = false
}
