# infra/ 部署说明（#1423）

一次全量 `terraform apply` 建起全套生产资源：网络与安全组（3a）、
ECR / ALB / ACM / ECS 服务 / Secrets Manager（3b）、RDS PostgreSQL 与
S3 照片桶及照片 IAM 用户（3c）。单个资源的设计取舍看各 `.tf` 文件的
头注释；运行层配置（环境变量、12 个 secret 键）见
`.env.production.example`，上线后的日常操作见 `docs/runbook.md`。

## 需要人准备

- **先启用区域**：默认区域 `ap-southeast-6` 需要手动启用（opt-in），
  建 state 桶和 init 之前先在账号里启用，步骤见「区域」一节。
- **AWS 账号**：能建 IAM 用户、能在账号里启用 opt-in 区域（见「区域」
  一节）。手头要不要填别的账号信息？不需要——所有涉及账号 id 的地方
  都由 AWS 返回或用 `<ACCOUNT_ID>` 占位，仓库里不写。
- **域名**：DNS 托管在任意服务商，能加 CNAME 记录。ACM 验证要加一条，
  域名指向 ALB 还要一条（见「首次 apply 顺序」第 2、9 步）。
- **Terraform >= 1.10**（CI 用 1.13.1）：state 锁用 S3 原生锁
  `use_lockfile`（Terraform 1.10 起支持，1.11 起 DynamoDB 锁表已弃用），
  **不需要**建 DynamoDB 锁表。
- **state 桶**：版本化 + 加密 + 阻止公网访问，账号与桶名用你自己的：

  ```sh
  aws s3api create-bucket \
    --bucket <STATE_BUCKET> \
    --region <REGION> \
    --create-bucket-configuration LocationConstraint=<REGION>

  aws s3api put-bucket-versioning \
    --bucket <STATE_BUCKET> \
    --versioning-configuration Status=Enabled

  aws s3api put-bucket-encryption \
    --bucket <STATE_BUCKET> \
    --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'

  aws s3api put-public-access-block \
    --bucket <STATE_BUCKET> \
    --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
  ```

- **变量值**：把 `terraform.tfvars.example` 复制为 `terraform.tfvars`，
  填 `domain_name`、`photo_bucket_name`（全局唯一的桶名）、
  `stripe_publishable_key` 等；敏感值不进仓库。
- **GitHub environment `production`**（部署 4c）：在仓库
  Settings → Environments 建名为 `production` 的 environment，把下面这些
  值配成它的 environment variables（不是 secrets，对照与
  `.github/workflows/deploy.yml` 头注释一致）；部署角色只信任
  `repo:<owner>/<repo>:environment:production`（`infra/github-oidc.tf`），
  environment 名字与 terraform 变量 `github_environment` 不一致时 OIDC
  登录会被拒。

  | environment variable | 值（terraform output / 填法） |
  | --- | --- |
  | `AWS_REGION` | 区域，与 `var.region` 一致（默认 `ap-southeast-6`） |
  | `AWS_DEPLOY_ROLE_ARN` | `deploy_role_arn` |
  | `ECR_REPOSITORY_URL` | `ecr_repository_url` |
  | `ECS_CLUSTER` | `ecs_cluster_name` |
  | `WEB_SERVICE` | `web_service_name` |
  | `SCHEDULER_SERVICE` | `scheduler_service_name` |
  | `ONEOFF_TASK_FAMILY` | `oneoff_task_definition_family` |
  | `APP_ORIGIN` | `https://<domain_name>`，与 `var.domain_name` 一致 |

  environment 的保护规则由人在同一页面配置，两项都要配：
  - **Required reviewers**（必需审核人）：部署要人批准。
  - **Deployment branches and tags** 选 Selected branches，只许 `main`：
    `workflow_dispatch` 可以选任意分支、跑那个分支上的工作流文本，OIDC
    信任条件只看 environment 不看分支；不限分支时，推一个改过的工作流到
    别的分支同样能拿到部署角色。工作流里「只允许从 main 部署」那一步只是
    提示与兜底。

## 远端 state 初始化

`infra/versions.tf` 的 `backend "s3"` 是空块（部分配置），bucket、key
在首次 init 时用 `-backend-config` 传，锁走 S3 原生锁：

```sh
cd infra
terraform init \
  -backend-config="bucket=<STATE_BUCKET>" \
  -backend-config="key=labors/<environment>/terraform.tfstate" \
  -backend-config="region=<REGION>" \
  -backend-config="use_lockfile=true"
```

init 成功后 `infra/` 下会生成 `.terraform.lock.hcl`（`.gitignore` 没有
忽略它）：确认里面 hashicorp/aws 的版本已锁定，并且这个 provider 版本
认识 `ap-southeast-6`（下一步的 plan 不报未知区域错误），然后**把它提交
进仓库**——CI 的 terraform job 用同一份版本锁跑 fmt / validate。

## 首次 apply 顺序

首次部署不能一条 `terraform apply` 跑到底：证书要等 DNS 记录生效，任务
要等镜像和 secret 就绪。按下面顺序：

1. **init**：上一节的 `terraform init`。
2. **两步 apply 建证书**：先
   `terraform apply -target=aws_acm_certificate.app`，从输出
   `acm_validation_records`（或
   `aws acm describe-certificate --certificate-arn <证书 ARN>`）拿 DNS
   验证记录，到域名服务商加上 CNAME；验证生效后（证书状态 ISSUED）再跑
   下一步。`infra/alb.tf` 的注释解释了为什么要拆这一步。
3. **全量 apply**：`terraform apply` 建齐网络、ALB、ECS、RDS、照片桶
   与 IAM 用户。注意记下这些输出：`db_endpoint`、
   `db_master_user_secret_arn`、`photo_iam_user_name`、
   `sms_iam_user_name`、`app_secret_arn`、`ecr_repository_url`、
   `alb_dns_name`、`ecs_cluster_name`、`private_subnet_ids`、
   `ecs_security_group_id`、`web_service_name`、`scheduler_service_name`、
   `oneoff_task_definition_family`、`deploy_role_arn`。
4. **生成 IAM access key**：在控制台给 `sms_iam_user_name`（短信）和
   `photo_iam_user_name`（照片）两个用户各生成一个 access key。Terraform
   不建 `aws_iam_access_key`——key 会进 state，所以由人生成后只填进
   secret。
5. **写 secret**：把 12 个键的 JSON 写进 `app_secret_arn` 指向的 secret
   （键名与 `infra/secrets.tf` 的 `locals.secret_keys` 一致，逐键说明见
   `.env.production.example`）。

   整份 JSON 含全部密钥，不要写在命令行上（会进 shell history）：放进只有
   自己能读的临时文件，用 `file://` 提交，用完删掉（编辑器的交换文件、
   备份一并删掉）：

   ```sh
   (
     umask 077
     f=$(mktemp)
     ${EDITOR:-vi} "$f"   # 照下面的键名填 JSON
     jq -e . "$f" >/dev/null &&   # 需要本机装 jq；JSON 写坏或留空就不提交
       aws secretsmanager put-secret-value \
         --secret-id <app_secret_arn> \
         --secret-string "file://$f"
     rm -f "$f"
   )
   ```

   JSON 的键（值都是占位）：

   ```json
   {"DATABASE_URL":"<见下一节>","SESSION_SECRET":"<随机长串>","S3_ACCESS_KEY_ID":"<照片用户 key id>","S3_SECRET_ACCESS_KEY":"<照片用户 key>","AWS_SMS_ACCESS_KEY_ID":"<短信用户 key id>","AWS_SMS_SECRET_ACCESS_KEY":"<短信用户 key>","BANK_ACCOUNT_ENCRYPTION_KEYS":"<按 runbook 密钥轮换一节>","STRIPE_SECRET_KEY":"<…>","STRIPE_WEBHOOK_SECRET":"<…>","GOOGLE_TRANSLATE_API_KEY":"<…>","ADDRESSFINDER_KEY":"<…>","ADDRESSFINDER_SECRET":"<…>"}
   ```

6. **触发部署工作流（推镜像、迁移、滚动更新）**：先按「需要人准备」一
   节把第 3 步的输出填进 GitHub environment `production` 的 environment
   variables（含 `deploy_role_arn`），再触发。构建推镜像走
   `.github/workflows/deploy.yml`（部署 4c）：在 GitHub 上手动触发
   （`production` environment），输入确认字串 `deploy`，工作流用部署角色
   （OIDC）构建（带 `--build-arg APP_ORIGIN=https://<你的域名>`）并推到
   `ecr_repository_url` 指向的仓库；构建前它会核对三个任务定义里的运行时
   `APP_ORIGIN` 与 environment var `APP_ORIGIN` 一致，不一致直接失败、
   不推镜像。镜像推上去后工作流用新镜像注册 oneoff 新版本、run-task 跑
   迁移（退出码非 0 即整个部署失败、不更新服务），迁移成功后再滚动更新
   Web 与调度两个服务——首次部署的服务到这一步才第一次跑起来。
7. **强制重新部署两个服务**：`--force-new-deployment` 按服务**当前**指
   向的任务定义重新起任务，不换镜像。正常走完第 6 步时工作流已把两个服
   务指向新任务定义，首次部署用不着这一步；它用在服务已经指向可用镜像、
   只是要让任务重新读 secret 的时候（例如下面换数据库密码、runbook 换密
   钥之后）。注意两个服务对 `task_definition` 设了 `ignore_changes`：工
   作流没走到更新服务那步时，服务还停在第 3 步 Terraform 建的版本上，那
   个版本的镜像 tag 是当时的 `var.image_tag`（ECR 里没有这个 tag 就起不
   来），事后改 `image_tag` 再 apply 也不会改服务指向的版本——这种情况
   别用这一步，重新触发第 6 步的工作流。对 Web 和调度两个服务**各**执
   行一次：

   ```sh
   aws ecs update-service \
     --cluster <ecs_cluster_name> \
     --service <web_service_name> \
     --force-new-deployment

   aws ecs update-service \
     --cluster <ecs_cluster_name> \
     --service <scheduler_service_name> \
     --force-new-deployment
   ```

8. **手工补跑迁移**：第 6 步工作流的迁移失败、修好之后想单独重跑
   （不重新触发整条工作流）时手动 run-task。任务定义用那次工作流日志里
   「oneoff 新版本：」打印的完整 ARN，不要只写 family 名：family 名解析
   到最新 ACTIVE 版本，而 `terraform apply` 只要改到 oneoff 的任何输入
   （`image_tag`、`domain_name`、secret 键等）就会注册一个镜像为
   `var.image_tag` 的更新版本，那时最新版本不一定是工作流推的镜像（拿不
   准就先 `aws ecs describe-task-definition --task-definition <ARN>
   --query 'taskDefinition.containerDefinitions[0].image'` 核对镜像）。
   网络配置与工作流里的一样（私有子网 + ECS 安全组，不开公网 IP）：

   ```sh
   aws ecs run-task \
     --cluster <ecs_cluster_name> \
     --task-definition <工作流日志里 oneoff 新版本的完整 ARN> \
     --launch-type FARGATE \
     --network-configuration \
     "awsvpcConfiguration={subnets=[<private_subnet_ids，逗号分隔>],securityGroups=[<ecs_security_group_id>],assignPublicIp=DISABLED}" \
     --overrides '{"containerOverrides":[{"name":"oneoff","command":["node","build/scheduler/migrate-cli.js"]}]}'
   ```

   任务退出码要为 0 才算迁移成功（`aws ecs wait tasks-stopped` 之后
   `describe-tasks` 查 `tasks[0].containers[0].exitCode`，与 deploy.yml
   的做法一致）。手工迁移成功后服务仍停在原来的任务定义上，首次部署时
   还要重新触发第 6 步的工作流让服务换上新镜像（镜像已存在会跳过构建，
   迁移重跑一次无害）。
   建第一个运营账号也用 oneoff 任务定义手动跑，但**不走 `--overrides`
   覆盖命令**：命令参数（手机号）会进 task overrides 和 CloudTrail。改用
   ECS Exec 起一个只 `sleep` 的任务再进容器手动执行。任务定义同样用当前
   线上部署那次工作流注册的完整 ARN（不是某次失败部署的旧 ARN）：

   ```sh
   aws ecs run-task \
     --cluster <ecs_cluster_name> \
     --task-definition <工作流日志里 oneoff 新版本的完整 ARN> \
     --launch-type FARGATE \
     --network-configuration \
     "awsvpcConfiguration={subnets=[<private_subnet_ids，逗号分隔>],securityGroups=[<ecs_security_group_id>],assignPublicIp=DISABLED}" \
     --enable-execute-command \
     --overrides '{"containerOverrides":[{"name":"oneoff","command":["sleep","3600"]}]}' \
     --query 'tasks[0].taskArn' --output text
   aws ecs wait tasks-running --cluster <ecs_cluster_name> --tasks <task ARN>
   aws ecs execute-command \
     --cluster <ecs_cluster_name> \
     --task <task ARN> \
     --container oneoff \
     --interactive \
     --command "env HISTFILE= sh"
   ```

   `env HISTFILE= sh` 让 ash 启动时就不写 shell 历史（进会话后再
   `unset HISTFILE` 不起作用）。进入会话后**手动输入**
   `cd /app && node build/scheduler/operator-create-cli.js
   <手机号> <显示名> <finance|general>`（CLI 的输出与报错见 runbook 同名
   一节），跑完 `aws ecs stop-task --cluster <ecs_cluster_name> --task
   <task ARN>` 停掉任务（忘了 stop 时 `sleep 3600` 到点自然退出）。
   `--command` 里不要带手机号——`--command` 的参数会进 CloudTrail。前置
   条件与「手机号会 / 不会出现在哪」清单见 runbook「创建第一个运营账号
   （#1710）」的「在 ECS 上执行（方案 B）」一节。
   oneoff 任务定义也用来跑恢复后的只读核对：`command` 换成
   `db:restore-check`，run-task 示例与结果查看见 runbook
   「数据库备份与恢复（#1426）」的「连接」一节；也用来跑银行账号密钥轮换
   `db:reencrypt-bank-accounts`，见 runbook「Worker 银行账号加密」。
   恢复后的**资金对账补录不用 oneoff**：用
   `refund_backfill_task_definition_family`（默认 command 固定为
   `db:refund-backfill`），授权走 `refund_backfill_run_task_policy_arn`
   ——默认不挂给任何人，由管理员临时挂给执行人、跑完立即卸下，步骤见
   runbook「数据库备份与恢复（#1426）」的「恢复后的外部资金对账（事故
   切换）」一节。
9. **域名指向**：把域名 CNAME 到 `alb_dns_name` 输出。

### DATABASE_URL 与 TLS

RDS 默认参数组从 PostgreSQL 15 起 `rds.force_ssl = 1`，连接强制 TLS；
生产连接串末尾要带 `?sslmode=no-verify`（加密但不校验服务器证书）。
做法是 #1716 定下的（方案 A）：应用代码不用改——
`createServerPool`（`app/db/repository.server.ts`）把连接串原样交给
`pg`，`sslmode` 全靠连接串本身表达：

```text
postgresql://<DB_USERNAME>:<DB_PASSWORD>@<db_endpoint 输出>:5432/labors?sslmode=no-verify
```

`<DB_USERNAME>` 是 `db_username` 变量的值（默认 `labors_admin`），
`<DB_PASSWORD>` 从 `db_master_user_secret_arn` 指向的 secret 里取（RDS
托管，控制台或 `aws secretsmanager get-secret-value`；RDS 生成的密码可能
含 `#`、`%`、`:` 等字符，拼进连接串前要先做 URL 编码）。`db_endpoint`
输出是不含端口的主机名，端口写一次 `:5432`。

**为什么是 `no-verify` 而不是 `require`**：`pg` 解析连接串用的
`pg-connection-string` 把 `sslmode=require` 当成「校验服务器证书」处理，
Node 自带的信任库里没有 RDS 的 CA，按 `require` 拼出来的连接串连不上
强制 TLS 的 RDS；`no-verify` 才是「加密但不校验」（解析成
`ssl.rejectUnauthorized = false`）。

**风险缓解**：不校验证书，理论上中间人能冒充 RDS 主机名；缓解靠网络
边界——RDS 只放在私有子网，安全组只放行 ECS 任务安全组访问 5432（见
`infra/rds.tf`），公网与同一 VPC 里的其他资源都连不进来。#1716 里的
方案 B（镜像内置 RDS CA、连接串用 `sslmode=verify-full`）留作上线后
的改进。

**主密码不自动轮换**：RDS 托管的主密码默认每 7 天轮换一次，轮换后应用
secret 里的副本就失效了，所以 `infra/rds.tf` 用
`aws_secretsmanager_secret_rotation`（`rotation_enabled = false`）把
自动轮换关掉。要换密码时手动做：执行
`aws rds modify-db-instance --db-instance-identifier <实例名> --rotate-master-user-password --apply-immediately`
让 RDS 生成新密码，从 secret 取出新密码，更新应用 secret 里的 `DATABASE_URL`，再对 Web
和调度两个服务各执行一次 `--force-new-deployment`。

## 预估月成本

按 2026-12 的 AWS 公开价（澳新区档）估算，汇率、促销、账单折扣都不计，
实际以 AWS 账单为准：

| 项目 | 假设 | 月成本（USD） |
| --- | --- | --- |
| NAT 网关 | `single_nat_gateway = true`，1 个 | $32 + $0.045/GB 数据处理 |
| ALB | 1 个，低流量 LCU | $16 – 25 |
| Fargate | Web 2 任务（0.5 vCPU / 1 GiB）+ 调度 1 任务（0.25 vCPU / 0.5 GiB），730 小时满跑 | $60 – 70 |
| RDS 单 AZ | `db.t4g.micro` + 20 GiB 存储 | $32 – 40 |
| RDS Multi-AZ | 同上 + `db_multi_az = true` | 约 ×2（$65 – 80） |
| RDS 自动备份存储 | 保留 14 天；免费额度 = 实例存储大小（20 GiB），超出按 GiB 计 | $0 – 2 |
| S3 照片桶 | 10 GiB + 请求，不开版本化 | < $1 |
| Secrets Manager | 应用 secret 1 个 + RDS 托管主密码 1 个 | < $1 |
| CloudWatch Logs | 30 天保留，每月几 GiB | $1 – 5 |
| ECR | `ecr_keep_images = 20`，镜像约 300 MB | ~$1 |

合计区间：**单 AZ 约 $145 – 180/月，Multi-AZ 约 $180 – 220/月**；不含
出网流量高峰、短信发送费、Stripe 手续费与伸缩到 `web_max_tasks` 的部分。

## 区域

默认 `region = ap-southeast-6`（奥克兰，#1419 定的，数据留在新西兰）。
它是**需要手动启用（opt-in）的区域**：

1. 先在账号里启用：AWS 控制台右上角账号菜单 → Regions → Enable
   ap-southeast-6。
2. 逐项确认要用到的服务都可用：Fargate、RDS 实例类 `db.t4g.micro`、
   RDS 自动备份与 PITR、ACM。首次 init / plan 报区域未知或服务不可用时
   先核这一步。
3. 有不可用的就整体把 `region` 改成 `ap-southeast-2`（悉尼），或个别
   服务单独换。短信本来就在 `ap-southeast-2`（`sms_region` 变量，与
   `region` 无关），换区域不用动它。
4. 照片桶跟着 `region` 建；若把照片桶单独挪去别的区域，注意
   `infra/ecs.tf` 任务定义里的 `S3_ENDPOINT` / `S3_REGION` 都取
   `var.region`，要一起改。

## 本地检查（不需要 AWS 凭证）

与 CI 的 terraform job 一致，改完先本地跑：

```sh
terraform fmt -check -recursive
terraform init -backend=false -input=false
terraform validate
```

约定测试 `app/infra-conventions.test.ts` 随 `npm test` 跑，逐项检查
infra/ 的资源写法（安全组最小放行、加密、密钥不进 state 等）。

## 相关文档

- `docs/runbook.md`「上线配置（#1422）」：环境变量与 12 个 secret 键的
  对照表。
- `docs/runbook.md`「定时推进调度进程（#560）」：调度进程的配置与退出
  行为。
- `docs/runbook.md`「调度进程健康检查（#790）」：容器健康检查命令。
- `docs/runbook.md`「数据库备份与恢复（#1426）」：恢复演练（恢复到临时
  库只核对）与事故切换（停写、改名、恢复、Terraform 接管、换密码）的
  步骤、恢复后的核对清单（行数、账本前缀与平衡，用一次性任务跑
  `db:restore-check` 核对）与照片误删的恢复方式。其「恢复后的外部资金
  对账（事故切换）」一节：资金对账补录用单独的
  `refund_backfill_task_definition_family` 跑，授权走
  `refund_backfill_run_task_policy_arn` 临时挂载与收回（#1827）。
