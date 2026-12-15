# 开发环境外部服务一律用测试 key，不走 fake

本决定（2026-12-14，#1302）定下：开发环境和生产环境的差别**只在 key**。dev 用各外部服务的测试 key（沙箱）或单独申请的 dev key，生产用正式 key，两边走**同一套真实适配器**。以前 dev 用 fake，或者没配 key 就把功能关掉，生产第一次切到真实服务时，整条链路（webhook 时序、金额单位、幂等、错误码）从来没跑过。

本 ADR **取代 [ADR 0011](0011-address-autocomplete-addressfinder.md)「配置」一条的例外**：`ADDRESSFINDER_KEY` / `ADDRESSFINDER_SECRET` 不再允许「全不配时功能关闭、照常发布」。#28 给翻译留的同样退路（`app/translate/translator.server.ts` 的 `getServerTranslator()` 没配 key 时返回 null、只显示原文，当时没有写 ADR）一并取代。ADR 0011 的其余内容（上游选型、隐私、失败处理）不变。

适用范围是全部外部服务：支付（Stripe）、短信（AWS）、地址补全（AddressFinder）、翻译（Google）、照片存储（S3）。

## 规则

- **缺 key 就拒绝启动，开发和生产同一条规则**（#1302 的 Q1、Q4，D3）。服务缺了必需的 key，进程启动时就报错、点名缺哪个变量，不再悄悄退回。被去掉的退路：「功能关闭照常发布」（地址补全）、「显示原文」（翻译的缺 key）、「验证码打印到日志」（短信）、「存本地磁盘」（照片存储）。报错只写变量名和规则，不带变量的值。
- **fake 只留给自动化测试**（Q1，D1）。支付替身 `FakePaymentGateway` 只在 Vitest 里通过显式开关 `PAYMENT_GATEWAY=fake` 选用（由 `vite.config.ts` 的 `test.env` 统一设）；生产环境设了这个开关一律拒绝启动。e2e、`smoke:prod`、CI 跑的都是生产构建，不设开关，走和生产一样的适配器。测试环境不受上一条约束。
- **dev 配了正式 key 拒绝启动**（Q2，D2）。只有 Stripe 能按 key 前缀判断：非生产环境遇到 `sk_live_`、`rk_live_`、`pk_live_` 拒绝启动，和 #1118「生产拒绝测试密钥」对称。AWS、Google 翻译、AddressFinder 的 key 没有前缀可分，代码不判断，改为约定用单独申请、设了用量上限的 dev key（D5：AddressFinder 先按「单独的 dev key」处理，以后确认有测试 key 再改文档）。
- **没有离线开关**（2026-12-14 更正）。dev 运行时不设任何离线开关、替身或打日志的短信（`SMS_SENDER=log`、`EXTERNAL_SERVICES=offline` 一类都不做）。CI、e2e、PR 验收不发短信：登录沿用 `e2e/support/login.ts` 的做法，在测试进程里直接生成验证码，不进应用代码。
- **上游地址可以配，配了必须校验**（E2）。各适配器有一个可选的上游地址变量（`STRIPE_API_BASE`、`ADDRESSFINDER_API_BASE`，翻译的在 #1359），只给测试替身用：e2e 和 `smoke:prod` 的 runner 在进程内起一个本地桩，配上假 key、把上游地址指向桩，CI 不连外网。桩一律返回 503，业务结果和以前一样（没有候选、显示原文）。上游地址只接受 `https://` 或本机 `http://127.0.0.1` / `http://localhost`，不带路径、查询、片段和用户名，配了不合规的值开发和生产都拒绝启动——这些请求带着 key 和用户数据，配错时不能悄悄发到别处（#1302 拆票时 agent 代拍板的局部取舍，人未反对）。
- **调用失败是运行时容错，不是缺配置的退路**（E3）。key 配了但调用失败（网络断、配额用完）时，补全退回手动输入、翻译显示原文并记一条错误日志，不让页面报错。这和「缺 key」是两回事，后者一律启动报错。
- **照片存储不保留本地盘分支**（D3 的补充，E1）。e2e、smoke 和 CI 走真实的 `S3PhotoStore`，指向进程内的 S3 桩。
- **种子账号的手机号可以用环境变量覆盖**（D4）。AWS 短信沙箱只能发给验证过的号码，`db:seed` 允许在本地 `.env` 里用 `SEED_PHONE_<账号>` 逐个换号码，不配时仍用虚构号码；登录和验证码逻辑不动，真实号码不写进仓库。

## 各服务的落点

判定只有一处：`app/config/external-services.ts`（#1352）。是否生产、环境变量都由调用方传入，判定失败进程就起不来——生产 Web 在 `app/entry.server.tsx` 加载时，调度进程在 `app/scheduler-cli.ts`，vite dev server 在 `vite.config.ts` 的 `configureServer`（Vitest 下跳过）。新服务的规则加进这里的 `RULES`，不在别处另写启动校验。

| 服务 | dev 用什么 | 开发和生产都必须配 | 落地 |
| --- | --- | --- | --- |
| 支付（Stripe） | 测试 key（`sk_test_`） | `STRIPE_SECRET_KEY`、`STRIPE_PUBLISHABLE_KEY`、`STRIPE_WEBHOOK_SECRET`（E4） | #1353、#1451、#1452 |
| 短信（AWS） | 沙箱；`AWS_SMS_ORIGINATION_IDENTITY` 可选（新西兰的沙箱阶段没有短代码可填） | `AWS_SMS_REGION`、`AWS_SMS_ACCESS_KEY_ID`、`AWS_SMS_SECRET_ACCESS_KEY` | #1454、#1455 |
| 地址补全（AddressFinder） | 单独的 dev key（D5） | `ADDRESSFINDER_KEY`、`ADDRESSFINDER_SECRET` | #1358、#1360 |
| 翻译（Google） | 单独的、有用量上限的 key | `GOOGLE_TRANSLATE_API_KEY` | 未落地：上游地址在 #1359，缺 key 报错和 E3 在 #1361 |
| 照片存储（S3） | 本地的 S3 兼容存储或单独的 bucket | `S3_ENDPOINT`、`S3_BUCKET`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY` | 未落地：进程内桩已由 #1356 接好，去掉本地盘分支在 #1357 |

翻译和照片存储写这篇 ADR 时还留着原来的退路（没配 key 显示原文、不配 `S3_*` 存本地磁盘），等上面两张票合并；它们合并之前，这两项按原行为运行。

**seed-demo 不在本 ADR 的范围内**。E5 原定「`db:seed-demo` 用 Stripe 测试 API 真实创建并确认 PaymentIntent」，已被推翻：#1354 在 2026-12-15 按 not planned 关闭，原因是流水线沙箱跑在 internal 网络下，出口白名单里没有 `api.stripe.com`，也收不到 webhook。`db:seed-demo` 继续直接用 Fake 网关灌演示数据（`app/db/seed-demo.ts` 在 `app/no-fakes-in-production.test.ts` 的允许名单里）。UAT 时演示数据照旧由它灌入，真实付款在页面上用测试卡新发一单，开着 `stripe listen` 验证。

## 为什么

- dev 和生产走同一套适配器，webhook 时序、金额单位、幂等、错误码这些问题在 dev 就暴露，不会等到生产第一次切到真实服务才发现。
- 缺配置在启动时报错、点名变量，比运行到一半才 500（或者更糟：功能悄悄关掉、短信悄悄进了日志）容易定位，也不会带着一半的配置对外服务。
- 「只在 key 上不同」最简单：部署只换 key，不用记哪些环境有哪些开关。
- 上游地址指向本地桩，让 e2e 和 smoke 按生产构建跑完发布流程里的外部调用，又不用连外网、不产生费用（#441：CI 不依赖外部网络）。

## 考虑过的其他方案

- **dev 继续用 fake，生产才走真实适配器**：整条链路在生产第一次运行前从来没跑过，这正是本决定要去掉的问题。
- **新增 `APP_ENV`（production / test），和 `NODE_ENV` 分开**，让 e2e 能用 fake 开关：多一个部署变量，漏设或设错会让生产的判断出错。
- **每个服务加一个声明变量（如 `AWS_SMS_MODE=sandbox`），dev 下不是 sandbox 就拒绝启动**：变量只是自己声明，防不了填错 key，所以改成只对 Stripe 按 key 前缀判断。
- **e2e 改成跑 dev server**：和 CI 验证生产构建的目的冲突。
- **只在新 ADR 里取代 ADR 0011 在 dev 下的例外、生产维持「缺 key 照常发布」**（prep 的建议）：被否决，改成开发和生产同一条规则，生产也缺 key 就拒绝启动。
- **dev 提供显式的离线开关，让自动化验收和日常开发不调外部服务**（`SMS_SENDER=log`、`EXTERNAL_SERVICES=offline`）：被撤回。dev 一律走真实适配器，「不用每次都跑」指的是自动化验收不必专门测外部接口，不是在代码里加离线模式。
- **e2e 用假 key、接受真实外呼**：违反「CI 不依赖外部网络」，每次 CI 都会调外部服务。
- **CI 配真实的 dev key 当 secret**：同上，而且每次 CI 都产生调用。
- **本地桩返回成功的假数据**：补全会出现候选、翻译会出现「Machine translated」，大量 e2e 断言要改；先一律 503，成功的假响应留给 #1158 在同一个桩上加。
- **不校验上游地址变量**：带着 key 和用户数据的请求，配错时会悄悄发到别处。

## 代价

- 配齐才能启动。这些票合并后，vite dev server、调度进程缺任何一项 key 都起不来；本地开发和自动化沙箱都要给出全部变量（占位值或本地桩）。
- e2e / smoke 的配置变多：每个服务都要有假 key 和对应的本地桩（外部 API 桩 `scripts/external-api-stub.ts`、S3 桩），runner 和 `smoke:prod` 要逐项维护。
- 补全界面在 e2e 里是打开的（以前没配 key 时关闭），填地址的步骤按「候选为 0、手填」走，界面和以前不完全一样。
- 人数少的时候 dev 也会消耗外部服务的额度，所以约定用单独的、有用量上限的 dev key。
- AWS、Google 翻译、AddressFinder 的 key 分不出测试和正式，填错了启动时发现不了，只能靠约定和用量上限兜住。
