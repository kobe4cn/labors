CREATE TABLE "categories" (
	"id" text PRIMARY KEY NOT NULL,
	"sort_order" integer NOT NULL,
	"call_out_fee" integer NOT NULL,
	"min_photos" integer NOT NULL,
	"price_guide_min" integer,
	"price_guide_max" integer,
	"warranty_days" integer NOT NULL,
	"fee_bps" integer NOT NULL,
	"fee_fixed" integer NOT NULL,
	"evidence_type" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "category_id" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "category_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- 15 个预置 Category（#173）：数值必须与代码常量 PRESET_CATEGORIES
-- （app/core/category.ts）完全一致——质保期、证据类型、Call-out Fee
-- 分档见那张票；Price Guide 区间占位为空。生产环境 seed() 会抛错，
-- 预置只能放迁移；重放迁移按 id 主键不重复插入（迁移只跑一次）。
INSERT INTO "categories" ("id", "sort_order", "call_out_fee", "min_photos", "price_guide_min", "price_guide_max", "warranty_days", "fee_bps", "fee_fixed", "evidence_type", "active") VALUES
	('delivery', 1, 4000, 2, NULL, NULL, 0, 500, 30, 'pickup-delivery', true),
	('moving', 2, 4000, 2, NULL, NULL, 7, 500, 30, 'pickup-delivery', true),
	('rubbish-removal', 3, 4000, 2, NULL, NULL, 0, 500, 30, 'before-after', true),
	('house-cleaning', 4, 4000, 2, NULL, NULL, 7, 500, 30, 'before-after', true),
	('end-of-tenancy-cleaning', 5, 4000, 2, NULL, NULL, 7, 500, 30, 'before-after', true),
	('carpet-cleaning', 6, 4000, 2, NULL, NULL, 7, 500, 30, 'before-after', true),
	('exterior-washing', 7, 4000, 2, NULL, NULL, 7, 500, 30, 'before-after', true),
	('gardening', 8, 4000, 2, NULL, NULL, 7, 500, 30, 'before-after', true),
	('general-repair', 9, 4000, 2, NULL, NULL, 30, 500, 30, 'before-after', true),
	('assembly-install', 10, 4000, 2, NULL, NULL, 30, 500, 30, 'before-after', true),
	('painting', 11, 4000, 2, NULL, NULL, 30, 500, 30, 'before-after', true),
	('locksmith', 12, 4000, 2, NULL, NULL, 30, 500, 30, 'before-after', true),
	('plumbing', 13, 8000, 2, NULL, NULL, 90, 500, 30, 'before-after', true),
	('electrical', 14, 8000, 2, NULL, NULL, 90, 500, 30, 'before-after', true),
	('gasfitting', 15, 8000, 2, NULL, NULL, 90, 500, 30, 'before-after', true);