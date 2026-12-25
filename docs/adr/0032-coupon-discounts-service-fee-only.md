# Coupon 只抵 Service Fee，平台补贴走独立的 COUPON 科目

本决定（2026-12-25，#2534，用户拍板）给 Coupon 模块定下抵扣口径与记账方式。术语见 GLOSSARY「资金」一节的 Coupon、Coupon Template、Coupon Pack。模块暂不实现，本 ADR 先把会影响账本和退款路径的决定固定下来。

## 决定

1. **只抵 Service Fee**：Coupon 在发布 Job 的首次付款中抵扣 Service Fee，最多抵到 0，Job 价格、Secured Amount 和 Worker 到手价格都不受影响。一次付款最多用一张。Top-up 与 Variation 不能用券。通过 Integration（ADR 0031）发的 Job 不自动用券。
2. **记账（总额法）**：用券时记 `REQUESTER→FEE`（fee − d）加 `COUPON→FEE`（d）。`FEE` 收入按全额确认，补贴单独记在新增的平台科目 `COUPON` 上，和 `BONUS`、`GUARANTEE` 一样能直接从账本对出平台花了多少钱。Requester 实际付款（PaymentIntent 金额）为 price + fee − d。
3. **退款**：
   - Service Fee 全额退还时（Grab 前取消或过期、#777 例外、No-show 导致的三种取消），记 `FEE→REQUESTER`（fee − d）退现金，另记 `FEE→COUPON`（d），同时 Coupon 恢复为未用；原有效期已过的，从恢复时起延长 14 天。退款分发规则只处理流向 `REQUESTER` 的分录，不用改。
   - Service Fee 不退时（Grab 后取消、Abandonment 等），Coupon 视为已用，不退回。
   - Grab 前降价导致 Service Fee 低于已抵金额时，抵扣额降到新的 Service Fee，多出来的部分作废，不退现金。
4. **锁定**：选了券并提交后，Coupon 锁定在这张 Job 上；付款成功时核销，付款失败、放弃或过期时解锁，有效期按原来的算。
5. **归属**：Coupon 归 Job 的付款方。以 Organization 名义发的单，券归 Organization，能用该 Organization 付款方式发单的 Member 都能用；Member 的单张 Job 花费上限按抵扣后的金额检查。
6. **发放**：唯一的入口是「给某个 Requester 发某个 Coupon Template 的券」，参数带来源和幂等键，业务模块只调这个入口。第一期有两种来源：
   - **No-show 补偿**：一个 Job 只要被判过 No-show 就发一张（以 Job 为幂等键），三种取消和重新放出后顺利完成的情况都发；之后误判成立也不收回。
   - **运营手动发放**：可以发单张，也可以发 Coupon Pack。Coupon Pack 统一一个有效期，覆盖 Template 上的有效期。
7. **频率上限**：Template 上的「每个 Requester 在 N 天内最多 M 张」只约束系统自动发放，No-show 补偿模板默认 30 天 2 张，超出时静默跳过并写 Audit Log。运营手动发放不受此限制。
8. **权限**：配置 Coupon Template 和 Coupon Pack 需要财务 Operator Duty；发放和作废未用的券需要普通运营的 Permission；全部写 Audit Log。**不走四眼原则**（ADR 0026）。

## 为什么

- **只抵 Service Fee**：抵 Job 价格就要平台补差进 Secured Amount，等于平台替 Requester 支付 Worker 的合同价款。按 ADR 0003 平台只是代理方，这需要律师确认；而且 Grab 后取消、Abandonment、Call-out Fee、Dispute 拆分等每条退还 Secured Amount 的路径，都得先扣掉券的部分，Stripe 退款上限和 shortfall 也会频繁触发。只抵 Service Fee 时，Coupon 的命运和 Service Fee 绑在一起，现有的「以 Grab 为界」规则直接决定券是退回还是用掉。
- **独立 COUPON 科目**：净额记账（只记 fee − d）会让平台补贴只存在于券的核销记录里，账本对不出来。总额法和现有的 Guarantee、Bonus 做法一致。
- **不走四眼**：ADR 0026 的四眼覆盖的是平台单方面把钱给出去、单笔没有上限的操作。Coupon 不付现金，只减少平台自己的 Service Fee 收入，单张最多抵到当单 Service Fee 为 0，有审计就够。

## 考虑过的方案

- **抵付款总额，平台补差到 Secured Amount**：券的吸引力大得多，「$100 的 Coupon Pack」才是真的 $100。没有采用的原因见上文。以后拉新或机构客户确实需要真金白银的折扣时，另写一份 ADR 讨论，需先经律师确认。
- **先抵 Service Fee，剩余再抵 Job 价格**：同时带上两种方案的复杂度。
- **余额式（钱包、Credit）**：一个金额按类别限制单次扣减。需要处理部分扣减、退款时把余额加回去和余额有效期，所以 Coupon Pack 改为一组各自独立的 Coupon。
- **允许叠加**：抵扣计算、部分退款和防刷都会变复杂，第一期不做。

## 后果

- Coupon 面额受当单 Service Fee（费率由财务配置，见 #2876；首发默认 5%，另收的支付手续费不在 Coupon 抵扣范围内）限制，小单实际抵扣有限。运营按类别配置贴近常见单子 Service Fee 的面额（如 $5、$8），券面写「最高抵 $X」，Coupon Pack 只写张数，不标总额。
- 账本新增平台科目 `COUPON`。
- GST 口径待定：平台登记 GST 后，用券减少的是 Service Fee 的对价，应按 fee − d 计 GST，上线前需会计确认。总额法记账能拆出 fee 和 d，不影响到时怎么算。
- 暂不做的：用户输码领券、拉新与召回来源、快过期提醒、叠加用券。以后都作为新的发放来源或功能接入，不改 Coupon 本身的模型。
