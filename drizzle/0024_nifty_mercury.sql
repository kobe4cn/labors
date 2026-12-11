CREATE TABLE "credential_types" (
	"id" text PRIMARY KEY NOT NULL,
	"names" jsonb NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"sort_order" integer NOT NULL
);

-- 五个预置 Credential 类型（#492）：参数必须与 app/core/credential-type.ts 的
-- PRESET_CREDENTIAL_TYPES 完全一致（内存 fake 用同一份常量构造）；
-- 写法照 0007 的 INSERT INTO "categories"。
INSERT INTO "credential_types" ("id", "names", "active", "sort_order") VALUES
	('electrician', '{"en":"Licensed Electrician","zh-CN":"持牌电工"}', true, 1),
	('plumber', '{"en":"Licensed Plumber","zh-CN":"持牌水管工"}', true, 2),
	('gasfitter', '{"en":"Licensed Gasfitter","zh-CN":"持牌燃气工"}', true, 3),
	('police-vetting', '{"en":"Police Vetting","zh-CN":"Police Vetting"}', true, 4),
	('public-liability', '{"en":"Public Liability Insurance","zh-CN":"公众责任险"}', true, 5);
