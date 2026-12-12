UPDATE "categories" SET "required_credential" = 'police-vetting' WHERE "id" = 'locksmith' AND "required_credential" IS NULL;
--> statement-breakpoint
UPDATE "categories" SET "required_credential" = 'plumber' WHERE "id" = 'plumbing' AND "required_credential" IS NULL;
--> statement-breakpoint
UPDATE "categories" SET "required_credential" = 'electrician' WHERE "id" = 'electrical' AND "required_credential" IS NULL;
--> statement-breakpoint
UPDATE "categories" SET "required_credential" = 'gasfitter' WHERE "id" = 'gasfitting' AND "required_credential" IS NULL;
