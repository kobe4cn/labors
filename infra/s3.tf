# S3 照片桶（#1423 拆 3c）：私有、四项公网访问全堵、默认 SSE、桶策略
# 拒绝非 TLS 访问，版本化按变量开关。应用读写照片用照片 IAM 用户的静态
# access key（key 由人在控制台生成后填进 secret，不建 aws_iam_access_key
# ——会进 state，理由同 infra/iam.tf 的短信用户）；ECS 任务角色不给照片
# 桶权限（见 infra/iam.tf 的 task 角色）。

resource "aws_s3_bucket" "photos" {
  bucket = var.photo_bucket_name

  tags = {
    Name = var.photo_bucket_name
  }
}

resource "aws_s3_bucket_public_access_block" "photos" {
  bucket = aws_s3_bucket.photos.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "photos" {
  bucket = aws_s3_bucket.photos.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "photos" {
  bucket = aws_s3_bucket.photos.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_versioning" "photos" {
  bucket = aws_s3_bucket.photos.id

  versioning_configuration {
    status = var.photo_bucket_versioning ? "Enabled" : "Suspended"
  }
}

# 桶级兜底：任何明文（aws:SecureTransport = false）请求一律拒绝，
# 包括读桶本身与对象。
resource "aws_s3_bucket_policy" "photos" {
  bucket = aws_s3_bucket.photos.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource = [
          aws_s3_bucket.photos.arn,
          "${aws_s3_bucket.photos.arn}/*",
        ]
        Condition = {
          Bool = {
            "aws:SecureTransport" = "false"
          }
        }
      },
    ]
  })
}

# 照片用户只给本桶对象级读写：上传（app/photos/s3-photo-store.ts 的
# PutObjectCommand）与对外路由的读取（GetObjectCommand）。桶级操作、
# 删除、列出都不给。
resource "aws_iam_user" "photos" {
  name = "${var.project}-${var.environment}-photos"
}

resource "aws_iam_user_policy" "photos_rw" {
  name = "photos-read-write"
  user = aws_iam_user.photos.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject"]
        Resource = "${aws_s3_bucket.photos.arn}/*"
      }
    ]
  })
}
