// Operator Worker 详情页的「银行账户」区块（#2825，UAT R4 Q2 1/2）：只读。
// 户名、掩码后的账号与最后更新时间（更新时间串已在 loader 按界面语言拼
// 好）。这里只有掩码——ADR 0015：完整账号只在财务的 Payout 页面出现，
// getWorkerBankAccount 的返回类型上就只有掩码；普通运营与财务两档都
// 显示这张卡片。没有填写过时显示「未填写银行账户」。
// 完整账号是隐私数据（ADR 0021）：props 不含完整账号，区块也没有任何
// 通往完整账号的入口。
import { t, type Lang } from "../i18n";
import { Card, CardHeader, CardTitle } from "../ui/card";

/** loader 下发的银行账户视图：只有掩码，没有完整账号（ADR 0015）。 */
export type WorkerBankAccountView = {
  accountName: string;
  accountNumberMasked: string;
  /** 最后更新时间，loader 已按界面语言格式化。 */
  updatedAtLabel: string;
};

/** 纯展示区块：bankAccount 为 null（没填过）显示「未填写银行账户」。 */
export function WorkerBankAccountSection({
  lang,
  bankAccount,
}: {
  lang: Lang;
  bankAccount: WorkerBankAccountView | null;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t(lang, "operator.workers.detail.bank.title")}</CardTitle>
      </CardHeader>
      {bankAccount === null ? (
        <p
          data-testid="operator-worker-bank-account-empty"
          className="mt-4 text-sm text-muted-foreground"
        >
          {t(lang, "operator.workers.detail.bank.empty")}
        </p>
      ) : (
        <dl
          data-testid="operator-worker-bank-account"
          className="mt-4 grid content-start gap-x-6 gap-y-2 text-sm sm:grid-cols-2"
        >
          <div>
            <dt className="text-[13px] font-medium text-muted-foreground">
              {t(lang, "operator.workers.detail.bank.accountName")}
            </dt>
            <dd
              data-testid="operator-worker-bank-account-name"
              className="mt-0.5 break-words"
            >
              {bankAccount.accountName}
            </dd>
          </div>
          <div>
            <dt className="text-[13px] font-medium text-muted-foreground">
              {t(lang, "operator.workers.detail.bank.accountNumber")}
            </dt>
            <dd
              data-testid="operator-worker-bank-account-number"
              className="mt-0.5 tabular-nums"
            >
              {bankAccount.accountNumberMasked}
            </dd>
          </div>
          <div>
            <dt className="text-[13px] font-medium text-muted-foreground">
              {t(lang, "operator.workers.detail.bank.updatedAt")}
            </dt>
            <dd
              data-testid="operator-worker-bank-account-updated-at"
              className="mt-0.5 whitespace-nowrap tabular-nums"
            >
              {bankAccount.updatedAtLabel}
            </dd>
          </div>
        </dl>
      )}
    </Card>
  );
}
