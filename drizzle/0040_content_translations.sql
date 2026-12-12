CREATE TABLE "content_translations" (
	"source_hash" text NOT NULL,
	"target_lang" text NOT NULL,
	"translated" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "content_translations_source_hash_target_lang_pk" PRIMARY KEY("source_hash","target_lang")
);
