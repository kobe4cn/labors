DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM "payout_lines"
     WHERE "account_number_ciphertext" IS NULL
        OR "account_number_ciphertext" = ''
        OR "account_number_masked" IS NULL
        OR "account_number_masked" = ''
  ) THEN
    RAISE EXCEPTION 'payout_lines 有未加密或缺掩码的行，先用 0067 之前版本的 npm run db:reencrypt-bank-accounts 回填；有密文但掩码为 NULL 的行先把密文置为 NULL 再重跑，见 docs/runbook.md';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "payout_lines" ALTER COLUMN "account_number_ciphertext" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "payout_lines" ALTER COLUMN "account_number_masked" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "payout_lines" DROP COLUMN "account_number";
