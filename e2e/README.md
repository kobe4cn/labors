# e2e

主链路端到端测试。场景在 `e2e/*.spec.ts`（Playwright），编排在 `e2e/run.ts`：服务不由
playwright.config.ts 起，而是 run.ts 一条命令完成全部编排。

## 怎么跑

本地第一次跑之前，先装无头 Chromium（配置没设 channel，无头跑的就是 headless shell，
`--only-shell` 足够）：

```bash
npx playwright install --only-shell chromium
```

然后单跑：

```bash
npm run e2e
```

run.ts 依次完成：建临时 PostgreSQL 库 → 迁移 → seed → `npm run build`（设了
`E2E_SKIP_BUILD=1` 时跳过，见下面「门槛」一条）→ 起自带入口的 Web 服务
（`build/scheduler/web-server-cli.js`，随机端口；#3987 前是 `react-router-serve`）→
跑 `e2e/` 下的 Playwright 场景 → 清理（停服务、DROP 临时库、关进程内
S3 桩和外部服务桩）。失败也要清理，且退出码非 0。照片走真实的
`S3PhotoStore`，存到 run.ts 在本进程起的 S3 桩（`scripts/s3-stub.ts`）里，
CI 和沙箱不需要 docker / MinIO。

地址补全是**开启**的（#1358）：run.ts 给服务进程配假的 `ADDRESSFINDER_KEY` /
`ADDRESSFINDER_SECRET`，`ADDRESSFINDER_API_BASE` 指向它在进程内起的外部服务桩
（`scripts/external-api-stub.ts`）。桩对没注册路由的请求一律 503，CI 和沙箱不连
外网，带假凭据的请求不会真的发给 AddressFinder——所以 e2e 里输入地址没有候选
（补全退回手动输入），手填照常发布。要成功响应的场景（#1158 的补全候选）用桩的
`route(pathname, handler)` 另注册。桩只记录请求的方法、pathname 和请求体（不记查询串
和请求头，里面有 key、secret 和用户输入的地址），spec 经 `EXTERNAL_API_STUB_URL` 读桩的
控制路由来断言请求确实打到了桩：`GET /__stub/requests` 只有 pathname，helper 是
`e2e/support/external-api-stub.ts` 的 `stubRequests()`；`GET /__stub/request-bodies` 带方法
和请求体，退款用 `stubRefundRequests()`（筛出 `POST /v1/refunds`，取 `payment_intent`、
`amount`、`metadata[ledgerEntryId]`）。整场 e2e 共用一个桩、记录跨用例累积，只断言某个
用例前后的增量，或者先按本单的 PaymentIntent 过滤。

内容翻译同理（#1359）：run.ts 给服务进程配假的 `GOOGLE_TRANSLATE_API_KEY`，
`GOOGLE_TRANSLATE_API_BASE` 指向同一个桩。翻译在 e2e 里是开启的，请求打到桩
（一律 503）后页面显示原文，结论和凭据没配时一样；失败不写缓存，每次渲染都会
再请求，所以不对桩收到的翻译请求数做精确断言，只断言增量里有翻译路径。
桩会记录请求体，翻译请求体里是用户原文：断言只用 `stubRequests()`（pathname），
不要把请求体打进断言输出。

Stripe 退款（#1573）：run.ts 用 `routeStripeRefunds(apiStub)` 给桩注册 `POST /v1/refunds`，
按请求体回一笔成功退款。服务进程收款开关关着，现有 e2e 里服务进程唯一的 Stripe 请求是运营端「登记网关外
退款」按退款号的查询（webhook 触发的退款、付款方式 detach 不看收款开关，但现有 e2e 走不到；#2197：`STRIPE_API_BASE` 指向桩，`getRefund` 发
`GET /v1/refunds/<id>`；桩上这笔退款由 spec 经控制路由 `POST /__stub/stripe-refunds`
登记，未登记的退款号回 404 resource_missing）。退款发放本身仍由测试进程的
`advanceRefunds()`（`e2e/support/db.ts`，Stripe 网关指向桩）推进到期规则时发出，场景在
`e2e/refund-flow.spec.ts` 与 `e2e/refund-registration-scenario.spec.ts`。

- Ctrl-C / SIGTERM 中断后同样清理（停服务、DROP 临时库、关 S3 桩和外部服务桩），清理
  完成才退出：SIGINT 退出码 130，SIGTERM 143。清理期间再收到一次信号会直接强退，
  可能留下没清干净的临时库，需要手工处理。
- 测试失败（playwright 退出码非 0，或编排中途出错）时，run.ts 会把服务端日志
  （Web 服务进程的输出）打印到 stderr，方便定位服务端的问题。

- 连接串只从环境变量读（`E2E_DATABASE_URL` 或 `DATABASE_URL`），全程不读本地 `.env`；
  需要的 `APP_ORIGIN`、`SESSION_SECRET` 等由 run.ts 自己生成。
- 传给 `npm run e2e` 的额外参数原样透传给 playwright test，例如只跑名字匹配的场景：

  ```bash
  npm run e2e -- --grep "主链路"
  ```

- CI 里 e2e 是必过步骤（CI 角色能 CREATE DATABASE，走临时库路径，不设
  `E2E_REUSE_DB`）；失败时从 Actions artifact 下载 `test-results/`（trace、截图）
  和 `playwright-report/` 排查。

- 门槛（`scripts/gate-e2e.mjs`）先 `APP_ORIGIN="" npm run build` 一次，4 个分片依次跑、
  都复用这份构建，输出目录按片分开，靠下面三个环境变量。CI 和本地 `npm run e2e` 不设，
  路径不变。

  | 环境变量 | 不设时 | 门槛里 |
  |---|---|---|
  | `E2E_SKIP_BUILD` | run.ts 自己 `npm run build` | `1`：跳过构建，直接起已有的构建（`build/server/index.js` 和起它的 `build/scheduler/web-server-cli.js`）；哪个不在就报错退出（这时还没连库、没清数据） |
  | `E2E_OUTPUT_DIR` | `test-results` | `test-results/shard-<i>`，失败 spec 重跑在 `test-results/rerun` |
  | `E2E_REPORT_DIR` | `playwright-report` | `playwright-report/shard-<i>`，重跑在 `playwright-report/rerun` |

  `E2E_OUTPUT_DIR` 是 Playwright 的输出目录（trace、截图），服务端日志 `server.log` 也写在
  这里；`E2E_REPORT_DIR` 是 html 报告目录，不能放进 `E2E_OUTPUT_DIR` 里面（Playwright
  报目录冲突）。Playwright 开跑会清空输出目录，所以每片、重跑各用一个目录，上一片的
  trace 不会被下一片冲掉。很多 spec 直接把验收截图写到仓库根的 `test-results/`（不随
  `E2E_OUTPUT_DIR` 走），门槛里仍在那里。

  复用构建不影响用例：产物里唯一和实例有关的是 `allowedActionOrigins`（构建时的
  `APP_ORIGIN`），同源 POST 不靠它放行——收款实例（#1994）一直跑在构建时不知道的端口上。
  门槛的构建把 `APP_ORIGIN` 显式给成空串，是因为不设时 `react-router.config.ts` 会读
  本地 `.env`，可能把公网 origin 写进产物。

## 复用库模式（E2E_REUSE_DB）

数据库角色没有 `CREATEDB` 权限（建临时库报 42501）时，可以设置 `E2E_REUSE_DB` 退回
复用连接串指向的当前库：

```bash
E2E_REUSE_DB=1 npm run e2e
```

**复用模式会清空目标库的全部数据（categories 参考数据表除外）**：进入场景前会对
public 下的全部业务表执行 `TRUNCATE ... RESTART IDENTITY CASCADE`。这个操作不可逆，
连接串指错库就会清空真实数据——它不是「不会 DROP 当前库」就安全，清空和 DROP 一样
不可逆。

因此有库名护栏（判定在 `scripts/e2e-guard.ts`，纯函数，有单测）。满足**任一条**才进入
复用模式：

1. 库名匹配 `/(test|e2e|sandbox)/i`（不区分大小写），或
2. `E2E_REUSE_DB` 的值精确等于库名——明确点名要清空的库，例如目标库叫 `labors` 时写
   `E2E_REUSE_DB=labors npm run e2e`。

否则拒绝运行：打印原因、退出码非 0，不 TRUNCATE 任何表。

**流水线沙箱里不用手设**：有 `SANDCASTLE_PROFILE` 或 `SANDCASTLE_RUN_ID`、库名是 sandpipe
的每票测试库（`sp_<哈希>_…`）时，建库报 42501 会自动按 `E2E_REUSE_DB=<库名>` 复用当前库，
直接 `npm run e2e` 即可。`E2E_REUSE_DB` 是空串时按没设处理。

复用模式清空后还会删掉 `categories` 里 `test-` 前缀的行：复用库同时是 Vitest 的测试库，
PG 契约测试建的这些类目不在清表范围内，留着会让类目下拉多出几项。

注意：角色有 `CREATEDB` 时一律建临时库（用完即 DROP），`E2E_REUSE_DB` 不会被用到。
