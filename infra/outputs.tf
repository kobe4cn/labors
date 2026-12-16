# 给 3b（ECS / ALB）与 3c（RDS / S3）引用的输出（#1423 拆 3a）。

output "vpc_id" {
  description = "VPC id。"
  value       = aws_vpc.main.id
}

output "public_subnet_ids" {
  description = "公有子网 id 列表（ALB 与 NAT 用）。"
  value       = aws_subnet.public[*].id
}

output "private_subnet_ids" {
  description = "私有子网 id 列表（ECS 任务与 RDS 用）。"
  value       = aws_subnet.private[*].id
}

output "alb_security_group_id" {
  description = "ALB 安全组 id。"
  value       = aws_security_group.alb.id
}

output "ecs_security_group_id" {
  description = "ECS 安全组 id。"
  value       = aws_security_group.ecs.id
}

output "rds_security_group_id" {
  description = "RDS 安全组 id。"
  value       = aws_security_group.rds.id
}
