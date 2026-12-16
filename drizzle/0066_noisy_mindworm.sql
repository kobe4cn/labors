ALTER TABLE "payout_lines" ADD COLUMN "account_number_ciphertext" text;--> statement-breakpoint
ALTER TABLE "payout_lines" ADD COLUMN "account_number_masked" text;