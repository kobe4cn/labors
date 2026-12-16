DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM "worker_bank_accounts"
     WHERE "account_number_ciphertext" IS NULL
        OR "account_number_ciphertext" = ''
        OR "account_number_masked" IS NULL
        OR "account_number_masked" = ''
  ) THEN
    RAISE EXCEPTION 'worker_bank_accounts 有未加密的行，先运行 npm run db:reencrypt-bank-accounts';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "worker_bank_accounts" ALTER COLUMN "account_number_ciphertext" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "worker_bank_accounts" ALTER COLUMN "account_number_masked" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "worker_bank_accounts" DROP COLUMN "account_number";
