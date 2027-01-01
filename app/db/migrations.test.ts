import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { forbiddenIn } from "./migration-safety";

/**
 * 迁移的安全底线（验收标准）：只新建表，不删除、不改写数据。
 * 不连数据库，直接扫描 drizzle/ 下的 SQL 文本。扫描逻辑（含 #629
 * 决定 A 的精确白名单）在 ./migration-safety.ts，白名单的精确性也
 * 在本文件单测锁住。
 */
function migrationFiles(): string[] {
  return readdirSync("drizzle")
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

describe("迁移 SQL 只新建、不删除不改写数据", () => {
  it("drizzle 目录里至少有一个迁移文件", () => {
    expect(migrationFiles().length).toBeGreaterThan(0);
  });

  for (const file of migrationFiles()) {
    it(`${file} 不含破坏性语句`, () => {
      const violations = forbiddenIn(
        file,
        readFileSync(`drizzle/${file}`, "utf8"),
      );
      expect(violations, violations.join("；")).toEqual([]);
    });
  }
});

describe("迁移白名单只放行 0030 的那一句 DROP CONSTRAINT（#629 决定 A）", () => {
  const whitelistedSql = [
    'ALTER TABLE "assignments" ADD COLUMN "abandoned_at" timestamp with time zone;--> statement-breakpoint',
    'CREATE UNIQUE INDEX "assignments_job_id_active_unique" ON "assignments" USING btree ("job_id") WHERE abandoned_at IS NULL;--> statement-breakpoint',
    'ALTER TABLE "assignments" DROP CONSTRAINT "assignments_job_id_unique";',
  ].join("\n");

  it("白名单句子在 0030_ 文件里放行（先建索引后删约束）", () => {
    expect(forbiddenIn("0030_anything.sql", whitelistedSql)).toEqual([]);
  });

  it("同一句换一个文件名就失败", () => {
    const violations = forbiddenIn("0031_next_one.sql", whitelistedSql);
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.join("；")).toContain("DROP");
  });

  it("换一个约束名就失败", () => {
    const sql = whitelistedSql.replace(
      "assignments_job_id_unique",
      "jobs_requester_id_unique",
    );
    expect(
      forbiddenIn("0030_anything.sql", sql).length,
    ).toBeGreaterThan(0);
  });

  it("白名单文件里另有一条 DROP 也失败", () => {
    const sql = `${whitelistedSql}\n--> statement-breakpoint\nALTER TABLE "jobs" DROP CONSTRAINT "jobs_pkey";`;
    expect(forbiddenIn("0030_anything.sql", sql).length).toBeGreaterThan(0);
  });

  it("真实的 0030 迁移确实依赖白名单：换个文件名扫就报违规", () => {
    const files = migrationFiles().filter((name) =>
      name.startsWith("0030_"),
    );
    expect(files, "drizzle/ 下应有且只有一个 0030_ 迁移").toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    expect(forbiddenIn(files[0], sql)).toEqual([]);
    // 同一内容换成别的文件名就必须报违规——去掉白名单逻辑时这条变红
    expect(
      forbiddenIn("0099_not_whitelisted.sql", sql).length,
    ).toBeGreaterThan(0);
  });
});

describe("迁移白名单只放行 0031 的那一句 DROP INDEX（#653，PR #780 决定 A）", () => {
  const whitelistedSql = [
    'CREATE INDEX "notifications_user_id_seq_idx" ON "notifications" USING btree ("user_id","seq");--> statement-breakpoint',
    'DROP INDEX "notifications_user_id_idx";',
  ].join("\n");

  it("白名单句子在 0031_ 文件里放行（先建复合索引后删旧索引）", () => {
    expect(forbiddenIn("0031_anything.sql", whitelistedSql)).toEqual([]);
  });

  it("同一句换一个文件名就失败（含 0030_，两条白名单不串用）", () => {
    for (const file of ["0032_next_one.sql", "0030_anything.sql"]) {
      const violations = forbiddenIn(file, whitelistedSql);
      expect(violations.join("；")).toContain("DROP");
    }
  });

  it("换一个索引名、改大小写、加 IF EXISTS 或 CASCADE 都失败", () => {
    for (const sql of [
      whitelistedSql.replace('"notifications_user_id_idx"', '"jobs_pkey"'),
      whitelistedSql.replace("DROP INDEX", "DROP INDEX IF EXISTS"),
      // 大小写不同也不放行：白名单整句精确相等
      whitelistedSql.replace("DROP INDEX", "drop index"),
      whitelistedSql.replace('"notifications_user_id_idx";', '"notifications_user_id_idx" CASCADE;'),
    ]) {
      expect(forbiddenIn("0031_anything.sql", sql).length).toBeGreaterThan(0);
    }
  });

  it("白名单文件里另有一条 DROP TABLE 也失败", () => {
    const sql = `${whitelistedSql}\n--> statement-breakpoint\nDROP TABLE "notifications";`;
    expect(forbiddenIn("0031_anything.sql", sql).length).toBeGreaterThan(0);
  });

  it("真实的 0031 迁移确实依赖白名单，且先建复合索引后删旧索引", () => {
    const files = migrationFiles().filter((name) => name.startsWith("0031_"));
    expect(files, "drizzle/ 下应有且只有一个 0031_ 迁移").toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    expect(forbiddenIn(files[0], sql)).toEqual([]);
    expect(forbiddenIn("0099_not_whitelisted.sql", sql).length).toBeGreaterThan(0);
    expect(sql.indexOf("CREATE INDEX")).toBeLessThan(sql.indexOf("DROP INDEX"));
  });
});

describe("迁移白名单只放行 0032 的那一句 UPDATE users SET lang（#584 存量 zh-TW 改 zh-CN）", () => {
  const whitelistedSql =
    'UPDATE "users" SET "lang" = \'zh-CN\' WHERE "lang" = \'zh-TW\';';

  it("白名单句子在 0032_ 文件里放行", () => {
    expect(forbiddenIn("0032_anything.sql", whitelistedSql)).toEqual([]);
  });

  it("同一句换一个文件名就失败", () => {
    const violations = forbiddenIn("0033_next_one.sql", whitelistedSql);
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.join("；")).toContain("UPDATE");
  });

  it("表名带引号的 UPDATE 也认出来（去掉引号支持就变红）", () => {
    // UPDATE "users" SET 在 PostgreSQL 里与不带引号等价；只认不带引号的
    // 旧正则会被引号绕过整条底线，这条锁住收紧后的正则。
    const sql = 'UPDATE "jobs" SET "status" = \'done\';';
    const violations = forbiddenIn("0033_next_one.sql", sql);
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.join("；")).toContain("UPDATE");
  });

  it("不带引号表名的 UPDATE 仍然认出来", () => {
    const sql = "UPDATE jobs SET status = 'done';";
    const violations = forbiddenIn("0033_next_one.sql", sql);
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.join("；")).toContain("UPDATE");
  });

  it("白名单文件里改了列名或改了值就失败", () => {
    for (const sql of [
      whitelistedSql.replace('"lang" = \'zh-CN\'', '"locale" = \'zh-CN\''),
      whitelistedSql.replace("'zh-TW'", "'zh-tw'"),
    ]) {
      expect(forbiddenIn("0032_anything.sql", sql).length).toBeGreaterThan(0);
    }
  });

  it("白名单文件里另有一句 UPDATE 也失败", () => {
    const sql = `${whitelistedSql}\n--> statement-breakpoint\nUPDATE "users" SET "lang" = 'en';`;
    expect(forbiddenIn("0032_anything.sql", sql).length).toBeGreaterThan(0);
  });

  it("真实的 0032 迁移确实依赖白名单：换个文件名扫就报违规", () => {
    const files = migrationFiles().filter((name) => name.startsWith("0032_"));
    expect(files, "drizzle/ 下应有且只有一个 0032_ 迁移").toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    expect(forbiddenIn(files[0], sql)).toEqual([]);
    // 同一内容换成别的文件名就必须报违规——去掉白名单逻辑时这条变红
    expect(
      forbiddenIn("0099_not_whitelisted.sql", sql).length,
    ).toBeGreaterThan(0);
  });
});

describe("迁移白名单只放行 0037 的四句预置 UPDATE（#183 / #717 持牌类接单门槛）", () => {
  const whitelistedSql = [
    "UPDATE \"categories\" SET \"required_credential\" = 'police-vetting' WHERE \"id\" = 'locksmith' AND \"required_credential\" IS NULL;",
    "UPDATE \"categories\" SET \"required_credential\" = 'plumber' WHERE \"id\" = 'plumbing' AND \"required_credential\" IS NULL;",
    "UPDATE \"categories\" SET \"required_credential\" = 'electrician' WHERE \"id\" = 'electrical' AND \"required_credential\" IS NULL;",
    "UPDATE \"categories\" SET \"required_credential\" = 'gasfitter' WHERE \"id\" = 'gasfitting' AND \"required_credential\" IS NULL;",
  ].join("\n--> statement-breakpoint\n");

  it("四句在 0037_ 文件里放行", () => {
    expect(forbiddenIn("0037_anything.sql", whitelistedSql)).toEqual([]);
  });

  it("同样的 UPDATE 出现在别的文件前缀下仍然被拦", () => {
    for (const file of ["0038_next_one.sql", "0032_anything.sql"]) {
      const violations = forbiddenIn(file, whitelistedSql);
      expect(violations.length).toBeGreaterThan(0);
      expect(violations.join("；")).toContain("UPDATE");
    }
  });

  it("改了类别、Credential 或去掉 IS NULL 条件就失败", () => {
    for (const sql of [
      whitelistedSql.replace("'plumbing'", "'gardening'"),
      whitelistedSql.replace("'plumber'", "'public-liability'"),
      whitelistedSql.replace(" AND \"required_credential\" IS NULL", ""),
    ]) {
      expect(forbiddenIn("0037_anything.sql", sql).length).toBeGreaterThan(0);
    }
  });

  it("白名单文件里另有一句 UPDATE 也失败", () => {
    const sql = `${whitelistedSql}\n--> statement-breakpoint\nUPDATE "jobs" SET "status" = 'open';`;
    expect(forbiddenIn("0037_anything.sql", sql).length).toBeGreaterThan(0);
  });

  it("真实的 0037 迁移确实依赖白名单：换个文件名扫就报违规", () => {
    const files = migrationFiles().filter((name) => name.startsWith("0037_"));
    expect(files, "drizzle/ 下应有且只有一个 0037_ 迁移").toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    expect(forbiddenIn(files[0], sql)).toEqual([]);
    expect(sql.match(/UPDATE/g)).toHaveLength(4);
    // 同一内容换成别的文件名就必须报违规——去掉白名单逻辑时这条变红
    expect(
      forbiddenIn("0099_not_whitelisted.sql", sql).length,
    ).toBeGreaterThan(0);
  });
});

describe("迁移白名单只放行 0063 的那一句 DROP COLUMN（#1379 拆 1/2，删银行账号明文列）", () => {
  const whitelistedSql =
    'ALTER TABLE "worker_bank_accounts" DROP COLUMN "account_number";';

  it("白名单句子在 0063_ 文件里放行", () => {
    expect(forbiddenIn("0063_anything.sql", whitelistedSql)).toEqual([]);
  });

  it("同一句换一个文件名就失败（含 0030_，各条白名单不串用）", () => {
    for (const file of ["0064_next_one.sql", "0030_anything.sql"]) {
      const violations = forbiddenIn(file, whitelistedSql);
      expect(violations.length).toBeGreaterThan(0);
      expect(violations.join("；")).toContain("DROP");
    }
  });

  it("改了表名 / 列名或加了 IF EXISTS、CASCADE 就失败", () => {
    for (const sql of [
      whitelistedSql.replace('"worker_bank_accounts"', '"users"'),
      whitelistedSql.replace('"account_number"', '"account_name"'),
      whitelistedSql.replace("DROP COLUMN", "DROP COLUMN IF EXISTS"),
      whitelistedSql.replace(";", " CASCADE;"),
      whitelistedSql.replace("DROP COLUMN", "drop column"),
    ]) {
      expect(forbiddenIn("0063_anything.sql", sql).length).toBeGreaterThan(0);
    }
  });

  it("白名单文件里另有一句 DROP 也失败", () => {
    const sql = `${whitelistedSql}\n--> statement-breakpoint\nDROP TABLE "worker_bank_accounts";`;
    expect(forbiddenIn("0063_anything.sql", sql).length).toBeGreaterThan(0);
  });

  it("真实的 0063 迁移确实依赖白名单：换个文件名扫就报违规", () => {
    const files = migrationFiles().filter((name) => name.startsWith("0063_"));
    expect(files, "drizzle/ 下应有且只有一个 0063_ 迁移").toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    expect(forbiddenIn(files[0], sql)).toEqual([]);
    // 同一内容换成别的文件名就必须报违规——去掉白名单逻辑时这条变红
    expect(
      forbiddenIn("0099_not_whitelisted.sql", sql).length,
    ).toBeGreaterThan(0);
  });

  it("真实的 0063 迁移按守卫 → SET NOT NULL ×2 → DROP 的顺序排列", () => {
    const files = migrationFiles().filter((name) => name.startsWith("0063_"));
    expect(files).toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    const guardAt = sql.indexOf("RAISE EXCEPTION");
    const notNullAt = sql.indexOf("SET NOT NULL");
    const dropAt = sql.indexOf("DROP COLUMN");
    expect(guardAt).toBeGreaterThan(-1);
    expect(notNullAt).toBeGreaterThan(guardAt);
    expect(dropAt).toBeGreaterThan(notNullAt);
    // 守卫检查的是密文列和掩码列是否还有 NULL（未加密的行）。
    expect(sql).toContain('"account_number_ciphertext" IS NULL');
    expect(sql).toContain('"account_number_masked" IS NULL');
    expect(sql.match(/statement-breakpoint/g)).toHaveLength(3);
  });
});

describe("迁移白名单只放行 0067 的那一句 DROP COLUMN（#1762，删 payout_lines 明文列）", () => {
  const whitelistedSql =
    'ALTER TABLE "payout_lines" DROP COLUMN "account_number";';

  it("白名单句子在 0067_ 文件里放行", () => {
    expect(forbiddenIn("0067_anything.sql", whitelistedSql)).toEqual([]);
  });

  it("同一句换一个文件名就失败（含 0063_，两条 DROP COLUMN 白名单不串用）", () => {
    for (const file of ["0068_next_one.sql", "0063_anything.sql"]) {
      const violations = forbiddenIn(file, whitelistedSql);
      expect(violations.length).toBeGreaterThan(0);
      expect(violations.join("；")).toContain("DROP");
    }
  });

  it("改了表名 / 列名或加了 IF EXISTS、CASCADE 就失败", () => {
    for (const sql of [
      whitelistedSql.replace('"payout_lines"', '"worker_bank_accounts"'),
      whitelistedSql.replace('"account_number"', '"account_name"'),
      whitelistedSql.replace("DROP COLUMN", "DROP COLUMN IF EXISTS"),
      whitelistedSql.replace(";", " CASCADE;"),
      whitelistedSql.replace("DROP COLUMN", "drop column"),
    ]) {
      expect(forbiddenIn("0067_anything.sql", sql).length).toBeGreaterThan(0);
    }
  });

  it("白名单文件里另有一句 DROP 也失败", () => {
    const sql = `${whitelistedSql}\n--> statement-breakpoint\nDROP TABLE "payout_lines";`;
    expect(forbiddenIn("0067_anything.sql", sql).length).toBeGreaterThan(0);
  });

  it("真实的 0067 迁移确实依赖白名单：换个文件名扫就报违规", () => {
    const files = migrationFiles().filter((name) => name.startsWith("0067_"));
    expect(files, "drizzle/ 下应有且只有一个 0067_ 迁移").toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    expect(forbiddenIn(files[0], sql)).toEqual([]);
    // 同一内容换成别的文件名就必须报违规——去掉白名单逻辑时这条变红
    expect(
      forbiddenIn("0099_not_whitelisted.sql", sql).length,
    ).toBeGreaterThan(0);
  });

  it("真实的 0067 迁移按守卫 → SET NOT NULL ×2 → DROP 的顺序排列", () => {
    const files = migrationFiles().filter((name) => name.startsWith("0067_"));
    expect(files).toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    const guardAt = sql.indexOf("RAISE EXCEPTION");
    const notNullAt = sql.indexOf("SET NOT NULL");
    const dropAt = sql.indexOf("DROP COLUMN");
    expect(guardAt).toBeGreaterThan(-1);
    expect(notNullAt).toBeGreaterThan(guardAt);
    expect(dropAt).toBeGreaterThan(notNullAt);
    // 守卫检查的是密文列和掩码列的 NULL 与空串（未加密或缺掩码的行，
    // 空串同 0063 一起拦）。
    expect(sql).toContain('"account_number_ciphertext" IS NULL');
    expect(sql).toContain('"account_number_masked" IS NULL');
    expect(sql).toContain("\"account_number_ciphertext\" = ''");
    expect(sql).toContain("\"account_number_masked\" = ''");
    expect(sql.match(/statement-breakpoint/g)).toHaveLength(3);
  });
});

describe("迁移白名单只放行 0064 的那一句 DROP INDEX（#1685 按新状态集合重建部分唯一索引）", () => {
  const whitelistedSql = [
    'DROP INDEX "warranty_claims_one_open_per_assignment";--> statement-breakpoint',
    "CREATE UNIQUE INDEX \"warranty_claims_one_open_per_assignment\" ON \"warranty_claims\" USING btree (\"assignment_id\") WHERE status in ('open', 'accepted', 'repairSubmitted', 'reassigned');",
  ].join("\n");

  it("白名单句子在 0064_ 文件里放行", () => {
    expect(forbiddenIn("0064_anything.sql", whitelistedSql)).toEqual([]);
  });

  it("同一句换一个文件名就失败（含 0031_，两条 DROP INDEX 白名单不串用）", () => {
    for (const file of ["0065_next_one.sql", "0031_anything.sql"]) {
      const violations = forbiddenIn(file, whitelistedSql);
      expect(violations.join("；")).toContain("DROP");
    }
  });

  it("换一个索引名、改大小写、加 IF EXISTS 或 CASCADE 都失败", () => {
    for (const sql of [
      whitelistedSql.replace(
        'DROP INDEX "warranty_claims_one_open_per_assignment"',
        'DROP INDEX "warranty_claims_pkey"',
      ),
      whitelistedSql.replace("DROP INDEX", "DROP INDEX IF EXISTS"),
      whitelistedSql.replace("DROP INDEX", "drop index"),
      whitelistedSql.replace(
        '"warranty_claims_one_open_per_assignment";--> statement-breakpoint',
        '"warranty_claims_one_open_per_assignment" CASCADE;--> statement-breakpoint',
      ),
    ]) {
      expect(forbiddenIn("0064_anything.sql", sql).length).toBeGreaterThan(0);
    }
  });

  it("白名单文件里另有一条 DROP TABLE 也失败", () => {
    const sql = `${whitelistedSql}\n--> statement-breakpoint\nDROP TABLE "warranty_claims";`;
    expect(forbiddenIn("0064_anything.sql", sql).length).toBeGreaterThan(0);
  });

  it("真实的 0064 迁移依赖白名单，且按守卫 → DROP INDEX → 同名 CREATE UNIQUE INDEX 的顺序排列", () => {
    const files = migrationFiles().filter((name) => name.startsWith("0064_"));
    expect(files, "drizzle/ 下应有且只有一个 0064_ 迁移").toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    expect(forbiddenIn(files[0], sql)).toEqual([]);
    expect(forbiddenIn("0099_not_whitelisted.sql", sql).length).toBeGreaterThan(0);
    const guard = sql.indexOf("RAISE EXCEPTION");
    const drop = sql.indexOf("DROP INDEX");
    const create = sql.indexOf(
      'CREATE UNIQUE INDEX "warranty_claims_one_open_per_assignment"',
    );
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(guard).toBeLessThan(drop);
    expect(drop).toBeLessThan(create);
    expect(sql.slice(create)).toContain("'reassigned'");
    expect(sql.match(/statement-breakpoint/g)).toHaveLength(2);
  });
});

describe("迁移白名单只放行 0085 的那一句 DROP CONSTRAINT（#2342 决定 Q1=b）", () => {
  const whitelistedSql = [
    'ALTER TABLE "gateway_refunds" ADD COLUMN "voided_at" timestamp with time zone;--> statement-breakpoint',
    'CREATE UNIQUE INDEX "gateway_refunds_active_entry_unique" ON "gateway_refunds" USING btree ("ledger_entry_id") WHERE voided_at is null;--> statement-breakpoint',
    'ALTER TABLE "gateway_refunds" DROP CONSTRAINT "gateway_refunds_pkey";',
  ].join("\n");

  it("白名单句子在 0085_ 文件里放行（先建部分唯一索引后删主键）", () => {
    expect(forbiddenIn("0085_anything.sql", whitelistedSql)).toEqual([]);
  });

  it("同一句换一个文件名就失败（含 0030_，两条 DROP CONSTRAINT 白名单不串用）", () => {
    for (const file of ["0086_next_one.sql", "0030_anything.sql"]) {
      const violations = forbiddenIn(file, whitelistedSql);
      expect(violations.length).toBeGreaterThan(0);
      expect(violations.join("；")).toContain("DROP");
    }
  });

  it("换一个约束名、改大小写或加 IF EXISTS 都失败", () => {
    for (const sql of [
      whitelistedSql.replace('"gateway_refunds_pkey"', '"gateway_refunds_fkey"'),
      whitelistedSql.replace("DROP CONSTRAINT", "DROP constraint"),
      whitelistedSql.replace(
        "DROP CONSTRAINT",
        "DROP CONSTRAINT IF EXISTS",
      ),
    ]) {
      expect(forbiddenIn("0085_anything.sql", sql).length).toBeGreaterThan(0);
    }
  });

  it("白名单文件里另有一条 DROP 也失败", () => {
    const sql = `${whitelistedSql}\n--> statement-breakpoint\nDROP TABLE "gateway_refunds";`;
    expect(forbiddenIn("0085_anything.sql", sql).length).toBeGreaterThan(0);
  });

  it("真实的 0085 迁移依赖白名单，且先建部分唯一索引后删主键", () => {
    const files = migrationFiles().filter((name) => name.startsWith("0085_"));
    expect(files, "drizzle/ 下应有且只有一个 0085_ 迁移").toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    expect(forbiddenIn(files[0], sql)).toEqual([]);
    expect(forbiddenIn("0099_not_whitelisted.sql", sql).length).toBeGreaterThan(0);
    // 先接上替代约束（部分唯一索引）再拆旧主键
    const addColumn = sql.indexOf('ADD COLUMN "voided_at"');
    const create = sql.indexOf('CREATE UNIQUE INDEX "gateway_refunds_active_entry_unique"');
    const drop = sql.indexOf('DROP CONSTRAINT "gateway_refunds_pkey"');
    expect(addColumn).toBeGreaterThan(-1);
    expect(addColumn).toBeLessThan(create);
    expect(create).toBeLessThan(drop);
    expect(sql).toContain("gateway_refund_voids is append-only");
  });
});

describe("迁移白名单只放行 0086 的那一句 DROP CONSTRAINT（#2343）", () => {
  const whitelistedSql = [
    'ALTER TABLE "gateway_refund_parts" ADD COLUMN "voided_at" timestamp with time zone;--> statement-breakpoint',
    'CREATE UNIQUE INDEX "gateway_refund_parts_active_unique" ON "gateway_refund_parts" USING btree ("ledger_entry_id","payment_intent_id") WHERE voided_at is null;--> statement-breakpoint',
    'ALTER TABLE "gateway_refund_parts" DROP CONSTRAINT "gateway_refund_parts_ledger_entry_id_payment_intent_id_pk";',
  ].join("\n");

  it("白名单句子在 0086_ 文件里放行（先建部分唯一索引后删复合主键）", () => {
    expect(forbiddenIn("0086_anything.sql", whitelistedSql)).toEqual([]);
  });

  it("同一句换一个文件名就失败（0085_ 的 DROP CONSTRAINT 白名单不串用）", () => {
    for (const file of ["0087_next_one.sql", "0085_anything.sql"]) {
      const violations = forbiddenIn(file, whitelistedSql);
      expect(violations.length).toBeGreaterThan(0);
      expect(violations.join("；")).toContain("DROP");
    }
  });

  it("换一个约束名、改大小写或加 IF EXISTS 都失败", () => {
    for (const sql of [
      whitelistedSql.replace("payment_intent_id_pk", "payment_intent_id_fkey"),
      whitelistedSql.replace("DROP CONSTRAINT", "DROP constraint"),
      whitelistedSql.replace(
        "DROP CONSTRAINT",
        "DROP CONSTRAINT IF EXISTS",
      ),
    ]) {
      expect(forbiddenIn("0086_anything.sql", sql).length).toBeGreaterThan(0);
    }
  });

  it("真实的 0086 迁移依赖白名单，且先建部分唯一索引后删复合主键", () => {
    const files = migrationFiles().filter((name) => name.startsWith("0086_"));
    expect(files, "drizzle/ 下应有且只有一个 0086_ 迁移").toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    expect(forbiddenIn(files[0], sql)).toEqual([]);
    expect(forbiddenIn("0099_not_whitelisted.sql", sql).length).toBeGreaterThan(0);
    // 先加列、接上替代约束（部分唯一索引），最后拆旧主键
    const addColumn = sql.indexOf('ADD COLUMN "voided_at"');
    const create = sql.indexOf('CREATE UNIQUE INDEX "gateway_refund_parts_active_unique"');
    const drop = sql.indexOf(
      'DROP CONSTRAINT "gateway_refund_parts_ledger_entry_id_payment_intent_id_pk"',
    );
    expect(addColumn).toBeGreaterThan(-1);
    expect(addColumn).toBeLessThan(create);
    expect(create).toBeLessThan(drop);
  });
});

describe("迁移白名单只放行 0095 的那一句 DROP INDEX（#2555）", () => {
  const whitelistedSql = [
    'CREATE UNIQUE INDEX "assignments_job_id_live_unique" ON "assignments" USING btree ("job_id") WHERE abandoned_at IS NULL AND no_show_at IS NULL;--> statement-breakpoint',
    'DROP INDEX "assignments_job_id_active_unique";',
  ].join("\n");

  it("白名单句子在 0095_ 文件里放行（先建新索引后删旧索引）", () => {
    expect(forbiddenIn("0095_anything.sql", whitelistedSql)).toEqual([]);
  });

  it("同一句换一个文件名就失败（0064_ 的 DROP INDEX 白名单不串用）", () => {
    for (const file of ["0096_next_one.sql", "0064_anything.sql"]) {
      const violations = forbiddenIn(file, whitelistedSql);
      expect(violations.length).toBeGreaterThan(0);
      expect(violations.join("；")).toContain("DROP");
    }
  });

  it("换一个索引名、改大小写或加 IF EXISTS 都失败", () => {
    for (const sql of [
      whitelistedSql.replace('"assignments_job_id_active_unique"', '"assignments_pkey"'),
      whitelistedSql.replace("DROP INDEX", "drop index"),
      whitelistedSql.replace("DROP INDEX", "DROP INDEX IF EXISTS"),
    ]) {
      expect(forbiddenIn("0095_anything.sql", sql).length).toBeGreaterThan(0);
    }
  });

  it("白名单文件里另有一条 DROP TABLE 也失败", () => {
    const sql = `${whitelistedSql}\n--> statement-breakpoint\nDROP TABLE "assignments";`;
    expect(forbiddenIn("0095_anything.sql", sql).length).toBeGreaterThan(0);
  });

  it("真实的 0095 迁移依赖白名单，新索引带两项条件，且先建新索引后删旧索引", () => {
    const files = migrationFiles().filter((name) => name.startsWith("0095_"));
    expect(files, "drizzle/ 下应有且只有一个 0095_ 迁移").toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    expect(forbiddenIn(files[0], sql)).toEqual([]);
    expect(forbiddenIn("0099_not_whitelisted.sql", sql).length).toBeGreaterThan(0);
    // 新索引的条件是 abandoned_at 与 no_show_at 两项（#2533 D3）
    expect(sql).toContain(
      'CREATE UNIQUE INDEX "assignments_job_id_live_unique"',
    );
    expect(sql).toContain(
      "WHERE abandoned_at IS NULL AND no_show_at IS NULL",
    );
    // 先接上新索引再拆旧索引，唯一性全程不落空
    const create = sql.indexOf('CREATE UNIQUE INDEX "assignments_job_id_live_unique"');
    const drop = sql.indexOf('DROP INDEX "assignments_job_id_active_unique"');
    expect(create).toBeGreaterThan(-1);
    expect(drop).toBeGreaterThan(-1);
    expect(create).toBeLessThan(drop);
  });
});

describe("迁移白名单只放行 0096 的那一句 DROP CONSTRAINT（#2559，#2533 问题 3 决定只新增取值）", () => {
  const whitelistedSql = [
    'ALTER TABLE "disputes" ADD COLUMN "kind" text DEFAULT \'rejection\' NOT NULL;--> statement-breakpoint',
    'ALTER TABLE "disputes" DROP CONSTRAINT "disputes_verdict_kind_check";--> statement-breakpoint',
    'ALTER TABLE "disputes" ADD CONSTRAINT "disputes_verdict_kind_check" CHECK ("disputes"."verdict_kind" in (\'payWorker\', \'refundRequester\', \'split\', \'rework\', \'noShowOverturned\', \'noShowUpheld\'));',
  ].join("\n");

  it("白名单句子在 0096_ 文件里放行（先 DROP 旧约束再同名 ADD 六个取值）", () => {
    expect(forbiddenIn("0096_anything.sql", whitelistedSql)).toEqual([]);
  });

  it("同一句换一个文件名就失败（0085_ 的 DROP CONSTRAINT 白名单不串用）", () => {
    for (const file of ["0097_next_one.sql", "0085_anything.sql"]) {
      const violations = forbiddenIn(file, whitelistedSql);
      expect(violations.length).toBeGreaterThan(0);
      expect(violations.join("；")).toContain("DROP");
    }
  });

  it("换一个约束名、改大小写或加 IF EXISTS 都失败", () => {
    for (const sql of [
      whitelistedSql.replace(
        '"disputes_verdict_kind_check"',
        '"disputes_kind_check"',
      ),
      whitelistedSql.replace("DROP CONSTRAINT", "drop constraint"),
      whitelistedSql.replace("DROP CONSTRAINT", "DROP CONSTRAINT IF EXISTS"),
    ]) {
      expect(forbiddenIn("0096_anything.sql", sql).length).toBeGreaterThan(0);
    }
  });

  it("白名单文件里另有一条 DROP TABLE 也失败", () => {
    const sql = `${whitelistedSql}\n--> statement-breakpoint\nDROP TABLE "disputes";`;
    expect(forbiddenIn("0096_anything.sql", sql).length).toBeGreaterThan(0);
  });

  it("真实的 0096 迁移依赖白名单，同名 DROP 在 ADD 之前，且 kind 列带默认值回填", () => {
    const files = migrationFiles().filter((name) => name.startsWith("0096_"));
    expect(files, "drizzle/ 下应有且只有一个 0096_ 迁移").toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    expect(forbiddenIn(files[0], sql)).toEqual([]);
    expect(forbiddenIn("0099_not_whitelisted.sql", sql).length).toBeGreaterThan(0);
    // kind 列 NOT NULL 带默认值：已有行自动回填 rejection，不写 UPDATE
    expect(
      sql.indexOf('ADD COLUMN "kind" text DEFAULT \'rejection\' NOT NULL'),
    ).toBeGreaterThan(-1);
    // 同一个约束名：先 DROP 旧的四种取值，再 ADD 六个取值的超集
    const drop = sql.indexOf('DROP CONSTRAINT "disputes_verdict_kind_check"');
    const add = sql.indexOf('ADD CONSTRAINT "disputes_verdict_kind_check"');
    expect(drop).toBeGreaterThan(-1);
    expect(add).toBeGreaterThan(drop);
    // 只新增取值：已有四种原样保留，No-show 的两种是追加
    expect(sql).toContain(
      "('payWorker', 'refundRequester', 'split', 'rework', 'noShowOverturned', 'noShowUpheld')",
    );
    // 新审计表带只插入触发器（写法同 0088）
    expect(sql).toContain("no_show_verdict_events is append-only");
  });
});

describe("迁移白名单只放行 0102 的那一句 UPDATE（#2884，仍是默认费率 500/30 的 Category 改跟随全局）", () => {
  const whitelistedSql =
    'UPDATE "categories" SET "fee_follows_global" = true WHERE "fee_bps" = 500 AND "fee_fixed" = 30;';

  it("白名单句子在 0102_ 文件里放行", () => {
    expect(forbiddenIn("0102_anything.sql", whitelistedSql)).toEqual([]);
  });

  it("同一句换一个文件名就失败（0032_ 的 UPDATE 白名单不串用）", () => {
    for (const file of ["0103_next_one.sql", "0032_anything.sql"]) {
      const violations = forbiddenIn(file, whitelistedSql);
      expect(violations.length).toBeGreaterThan(0);
      expect(violations.join("；")).toContain("UPDATE");
    }
  });

  it("放宽 WHERE 条件（去掉任一个等值条件）或改数值都失败", () => {
    for (const sql of [
      whitelistedSql.replace(' AND "fee_fixed" = 30', ""),
      whitelistedSql.replace('WHERE "fee_bps" = 500 AND ', "WHERE "),
      whitelistedSql.replace('"fee_bps" = 500', '"fee_bps" = 600'),
    ]) {
      expect(forbiddenIn("0102_anything.sql", sql).length).toBeGreaterThan(0);
    }
  });

  it("白名单文件里另有一句 UPDATE 也失败", () => {
    const sql = `${whitelistedSql}\n--> statement-breakpoint\nUPDATE "categories" SET "fee_bps" = 500;`;
    expect(forbiddenIn("0102_anything.sql", sql).length).toBeGreaterThan(0);
  });

  it("真实的 0102 迁移确实依赖白名单：UPDATE 只此一句、在加列之后，且加列默认 false", () => {
    const files = migrationFiles().filter((name) => name.startsWith("0102_"));
    expect(files, "drizzle/ 下应有且只有一个 0102_ 迁移").toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    expect(forbiddenIn(files[0], sql)).toEqual([]);
    // 同一内容换成别的文件名就必须报违规——去掉白名单逻辑时这条变红
    expect(
      forbiddenIn("0099_not_whitelisted.sql", sql).length,
    ).toBeGreaterThan(0);
    // 加列默认 false（单独设置）：不能用列默认 true 代替 UPDATE，
    // 那会把改过费率的行一起标成跟随全局
    expect(sql).toContain(
      'ALTER TABLE "categories" ADD COLUMN "fee_follows_global" boolean DEFAULT false NOT NULL;',
    );
    // UPDATE 恰好一句（0037 的四句放行不适用这里），在加列之后
    expect(sql.match(/UPDATE/g)).toHaveLength(1);
    const addColumn = sql.indexOf('ADD COLUMN "fee_follows_global"');
    const update = sql.indexOf('UPDATE "categories" SET "fee_follows_global"');
    expect(update).toBeGreaterThan(addColumn);
    // WHERE 两个条件都查：改过任一项费率的行保持单独设置
    expect(sql).toContain(
      'WHERE "fee_bps" = 500 AND "fee_fixed" = 30',
    );
  });
});

describe("迁移白名单只放行 0113 的两句回填 UPDATE（#3151，边界已过的存量行视为已推）", () => {
  const favorite =
    'UPDATE "job_open_phases" SET "favorite_pushed_at" = "favorite_until" WHERE "favorite_until" <= now();';
  const priority =
    'UPDATE "job_open_phases" SET "priority_pushed_at" = "priority_until" WHERE "priority_until" <= now();';

  it("两句在 0113_ 文件里放行", () => {
    expect(
      forbiddenIn("0113_anything.sql", `${favorite}--> statement-breakpoint\n${priority}`),
    ).toEqual([]);
  });

  it("同一句换一个文件名就失败", () => {
    for (const sql of [favorite, priority]) {
      const violations = forbiddenIn("0114_next_one.sql", sql);
      expect(violations.length).toBeGreaterThan(0);
      expect(violations.join("；")).toContain("UPDATE");
    }
  });

  it("去掉 WHERE、改写别的列或交叉列都失败", () => {
    for (const sql of [
      favorite.replace(' WHERE "favorite_until" <= now()', ""),
      favorite.replace('"favorite_pushed_at" =', '"favorite_until" ='),
      favorite.replace('= "favorite_until" WHERE', '= "priority_until" WHERE'),
    ]) {
      expect(forbiddenIn("0113_anything.sql", sql).length).toBeGreaterThan(0);
    }
  });

  it("真实的 0113 迁移确实依赖白名单：两句 UPDATE 都在加列之后", () => {
    const files = migrationFiles().filter((name) => name.startsWith("0113_"));
    expect(files, "drizzle/ 下应有且只有一个 0113_ 迁移").toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    expect(forbiddenIn(files[0], sql)).toEqual([]);
    expect(
      forbiddenIn("0099_not_whitelisted.sql", sql).length,
    ).toBeGreaterThan(0);
    expect(sql.match(/UPDATE/g)).toHaveLength(2);
    expect(sql.indexOf("UPDATE")).toBeGreaterThan(
      sql.indexOf('ADD COLUMN "priority_pushed_at"'),
    );
  });
});

describe("audit_log 迁移：只插入触发器与保存期限注释（#3098）", () => {
  const files = migrationFiles().filter((name) => name.startsWith("0107_"));

  it("drizzle 下有且只有一个 0107 迁移", () => {
    expect(files, "drizzle/ 下应有且只有一个 0107_ 迁移").toHaveLength(1);
  });

  it("报错文本、COMMENT ON TABLE 与触发器结构都在迁移里（触发器在迁移手写，不进快照，只能这样锁住）", () => {
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    // 只插入触发器的报错文本（PG 用例另行断言 UPDATE / DELETE 都被拒）
    expect(sql).toContain("audit_log is append-only");
    // 保存期限写进表注释
    expect(sql).toContain("COMMENT ON TABLE audit_log");
    expect(sql).toContain("保存 7 年；到期删除不在首发范围");
    // 触发器函数与触发器名，且同时挂在 UPDATE 和 DELETE 上
    expect(sql).toContain("CREATE FUNCTION audit_log_append_only()");
    expect(sql).toMatch(
      /CREATE TRIGGER audit_log_append_only_trigger\s*\n\s*BEFORE UPDATE OR DELETE ON audit_log\s*\n\s*FOR EACH ROW/,
    );
  });
});

describe("fee_rate_schedules 迁移：只追加触发器（#3138，ADR 0033）", () => {
  const files = migrationFiles().filter((name) => name.startsWith("0112_"));

  it("drizzle 下有且只有一个 0112 迁移", () => {
    expect(files, "drizzle/ 下应有且只有一个 0112_ 迁移").toHaveLength(1);
  });

  it("报错文本与触发器结构都在迁移里（触发器在迁移手写，不进快照，只能这样锁住）", () => {
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    // 只追加触发器的报错文本（PG 用例另行断言 UPDATE / DELETE 都被拒）
    expect(sql).toContain("fee_rate_schedules is append-only");
    // 触发器函数与触发器名，且同时挂在 UPDATE 和 DELETE 上
    expect(sql).toContain("CREATE FUNCTION fee_rate_schedules_append_only()");
    expect(sql).toMatch(
      /CREATE TRIGGER fee_rate_schedules_append_only_trigger\s*\n\s*BEFORE UPDATE OR DELETE ON fee_rate_schedules\s*\n\s*FOR EACH ROW/,
    );
  });
});

describe("warranty_dispute_verdict_rejections 迁移：只插入触发器（#3242）", () => {
  const files = migrationFiles().filter((name) => name.startsWith("0114_"));

  it("drizzle 下有且只有一个 0114 迁移", () => {
    expect(files, "drizzle/ 下应有且只有一个 0114_ 迁移").toHaveLength(1);
  });

  it("报错文本与触发器结构都在迁移里（触发器在迁移手写，不进快照，只能这样锁住）", () => {
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    // 只插入触发器的报错文本（PG 用例另行断言 UPDATE / DELETE 都被拒）
    expect(sql).toContain("warranty_dispute_verdict_rejections is append-only");
    // 触发器函数与触发器名，且同时挂在 UPDATE 和 DELETE 上
    expect(sql).toContain(
      "CREATE FUNCTION warranty_dispute_verdict_rejections_append_only()",
    );
    expect(sql).toMatch(
      /CREATE TRIGGER warranty_dispute_verdict_rejections_append_only_trigger\s*\n\s*BEFORE UPDATE OR DELETE ON warranty_dispute_verdict_rejections\s*\n\s*FOR EACH ROW/,
    );
  });
});

describe("warranty_claims 超时时刻迁移：一句 ADD COLUMN，可空不加 CHECK（#3319）", () => {
  const files = migrationFiles().filter((name) => name.startsWith("0118_"));

  it("drizzle 下有且只有一个 0118 迁移", () => {
    expect(files, "drizzle/ 下应有且只有一个 0118_ 迁移").toHaveLength(1);
  });

  it("恰好一句 ADD COLUMN timed_out_at timestamptz，可空、没有 CHECK / NOT NULL / 回填", () => {
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    const statements = sql.split("--> statement-breakpoint").map((s) => s.trim());
    expect(statements).toEqual([
      'ALTER TABLE "warranty_claims" ADD COLUMN "timed_out_at" timestamp with time zone;',
    ]);
    expect(sql).not.toContain("CHECK");
    expect(sql).not.toContain("NOT NULL");
    expect(sql).not.toContain("UPDATE");
  });
});

describe("assignments 验收方式与重新放出时刻迁移：两句 ADD COLUMN，可空不加 CHECK（#3318）", () => {
  const files = migrationFiles().filter((name) => name.startsWith("0117_"));

  it("drizzle 下有且只有一个 0117 迁移", () => {
    expect(files, "drizzle/ 下应有且只有一个 0117_ 迁移").toHaveLength(1);
  });

  it("恰好两句 ADD COLUMN（acceptance_method text、reopened_at timestamptz），都是可空、没有 CHECK", () => {
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    const statements = sql.split("--> statement-breakpoint").map((s) => s.trim());
    expect(statements).toEqual([
      'ALTER TABLE "assignments" ADD COLUMN "acceptance_method" text;',
      'ALTER TABLE "assignments" ADD COLUMN "reopened_at" timestamp with time zone;',
    ]);
    expect(sql).not.toContain("CHECK");
    expect(sql).not.toContain("NOT NULL");
    expect(sql).not.toContain("UPDATE");
  });
});

describe("assignments worker_id + status 组合索引迁移：一句 CREATE INDEX（#3322）", () => {
  const files = migrationFiles().filter((name) => name.startsWith("0119_"));

  it("drizzle 下有且只有一个 0119 迁移", () => {
    expect(files, "drizzle/ 下应有且只有一个 0119_ 迁移").toHaveLength(1);
  });

  it("恰好一句 CREATE INDEX assignments_worker_id_status_idx，列为 (worker_id, status)", () => {
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    const statements = sql.split("--> statement-breakpoint").map((s) => s.trim());
    expect(statements).toEqual([
      'CREATE INDEX "assignments_worker_id_status_idx" ON "assignments" USING btree ("worker_id","status");',
    ]);
  });
});

describe("requester_worker_marks worker_id 索引迁移：一句 CREATE INDEX（#3354）", () => {
  const files = migrationFiles().filter((name) => name.startsWith("0120_"));

  it("drizzle 下有且只有一个 0120 迁移", () => {
    expect(files, "drizzle/ 下应有且只有一个 0120_ 迁移").toHaveLength(1);
  });

  it("恰好一句 CREATE INDEX requester_worker_marks_worker_id_idx，列为 (worker_id)", () => {
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    const statements = sql.split("--> statement-breakpoint").map((s) => s.trim());
    expect(statements).toEqual([
      'CREATE INDEX "requester_worker_marks_worker_id_idx" ON "requester_worker_marks" USING btree ("worker_id");',
    ]);
  });
});

describe("audit_log 迁移：挡全表清空的语句级触发器（#3315，AUD-014）", () => {
  const files = migrationFiles().filter((name) => name.startsWith("0122_"));

  it("drizzle 下有且只有一个 0122 迁移", () => {
    expect(files, "drizzle/ 下应有且只有一个 0122_ 迁移").toHaveLength(1);
  });

  it("报错文本与语句级触发器结构都在迁移里（触发器在迁移手写，不进快照，只能这样锁住）", () => {
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    // 报错文本与 0107 的行级触发器共用同一句（PG 用例另行断言改写、移除
    // 与全表清空都被拒）
    expect(sql).toContain("audit_log is append-only");
    expect(sql).toContain("CREATE FUNCTION audit_log_no_truncate()");
    // 行级触发器（0107）不拦全表清空，所以这里必须是语句级
    expect(sql).toMatch(
      /CREATE TRIGGER audit_log_no_truncate_trigger\s+BEFORE TRUNCATE ON audit_log\s+FOR EACH STATEMENT/,
    );
  });
});

describe("迁移白名单只放行 0122 的挡全表清空触发器（#3315，AUD-014）", () => {
  const triggerStatement =
    "CREATE TRIGGER audit_log_no_truncate_trigger BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION audit_log_no_truncate();";

  it("这句在 0122_ 文件里放行", () => {
    expect(forbiddenIn("0122_anything.sql", triggerStatement)).toEqual([]);
  });

  it("同一句换一个文件名就失败", () => {
    const violations = forbiddenIn("0123_next_one.sql", triggerStatement);
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.join("；")).toContain("TRUNCATE");
  });

  it("换触发器名、换函数名、换表名或改挂载方式都失败", () => {
    for (const sql of [
      triggerStatement.replace(
        "audit_log_no_truncate_trigger",
        "audit_log_other_trigger",
      ),
      triggerStatement.replace(
        "EXECUTE FUNCTION audit_log_no_truncate()",
        "EXECUTE FUNCTION audit_log_append_only()",
      ),
      triggerStatement.replace("ON audit_log", "ON ledger_entries"),
      triggerStatement.replace("FOR EACH STATEMENT", "FOR EACH ROW"),
    ]) {
      expect(forbiddenIn("0122_anything.sql", sql).length).toBeGreaterThan(0);
    }
  });

  it("真实的 0122 迁移确实依赖白名单：触发器语句被放行、换文件就被扫出", () => {
    const files = migrationFiles().filter((name) => name.startsWith("0122_"));
    expect(files, "drizzle/ 下应有且只有一个 0122_ 迁移").toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    expect(forbiddenIn(files[0], sql)).toEqual([]);
    expect(forbiddenIn("0099_not_whitelisted.sql", sql).length).toBeGreaterThan(
      0,
    );
  });
});

describe("ledger_entries job_id 索引迁移：一句 CREATE INDEX（#3513）", () => {
  const files = migrationFiles().filter((name) => name.startsWith("0124_"));

  it("drizzle 下有且只有一个 0124 迁移", () => {
    expect(files, "drizzle/ 下应有且只有一个 0124_ 迁移").toHaveLength(1);
  });

  it("恰好一句 CREATE INDEX ledger_entries_job_id_seq_idx，列为 (job_id, seq)", () => {
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    const statements = sql.split("--> statement-breakpoint").map((s) => s.trim());
    expect(statements).toEqual([
      'CREATE INDEX "ledger_entries_job_id_seq_idx" ON "ledger_entries" USING btree ("job_id","seq");',
    ]);
  });
});

// #3574：按账户读账本分录的两个索引。迁移只许加索引、不许碰已有数据
// 和已有列。
describe("ledger_entries 账户索引迁移：恰好两句 CREATE INDEX（#3574）", () => {
  const files = migrationFiles().filter((name) => name.startsWith("0128_"));

  it("drizzle 下有且只有一个 0128 迁移", () => {
    expect(files, "drizzle/ 下应有且只有一个 0128_ 迁移").toHaveLength(1);
  });

  it("恰好两句 CREATE INDEX（from_account / to_account 各一个 (account, seq)），没有别的语句", () => {
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    const statements = sql.split("--> statement-breakpoint").map((s) => s.trim());
    expect(statements).toEqual([
      'CREATE INDEX "ledger_entries_from_account_seq_idx" ON "ledger_entries" USING btree ("from_account","seq");',
      'CREATE INDEX "ledger_entries_to_account_seq_idx" ON "ledger_entries" USING btree ("to_account","seq");',
    ]);
  });
});

// #3634：退款派发退避状态的新表。迁移只许新增这一张表（建表 + 外键 + 待派发
// 查询 NOT EXISTS 用的 job_id 索引），
// 不改任何已有表、不动已有数据。
describe("refund_dispatch_attempts 迁移：一句 CREATE TABLE、一句外键、一句 job_id 索引（#3634）", () => {
  const files = migrationFiles().filter((name) => name.startsWith("0131_"));

  it("drizzle 下有且只有一个 0131 迁移", () => {
    expect(files, "drizzle/ 下应有且只有一个 0131_ 迁移").toHaveLength(1);
  });

  it("恰好建 refund_dispatch_attempts 一张表（ledger_entry_id 主键外键到 ledger_entries、job_id、attempts 默认 0、next_attempt_at、last_error_kind、updated_at）和 (job_id, next_attempt_at) 索引，没有别的语句", () => {
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    const statements = sql.split("--> statement-breakpoint").map((s) => s.trim());
    expect(statements).toEqual([
      `CREATE TABLE "refund_dispatch_attempts" (
\t"ledger_entry_id" text PRIMARY KEY NOT NULL,
\t"job_id" text NOT NULL,
\t"attempts" integer DEFAULT 0 NOT NULL,
\t"next_attempt_at" timestamp with time zone,
\t"last_error_kind" text,
\t"updated_at" timestamp with time zone NOT NULL
);`,
      'ALTER TABLE "refund_dispatch_attempts" ADD CONSTRAINT "refund_dispatch_attempts_ledger_entry_id_ledger_entries_id_fk" FOREIGN KEY ("ledger_entry_id") REFERENCES "public"."ledger_entries"("id") ON DELETE no action ON UPDATE no action;',
      'CREATE INDEX "refund_dispatch_attempts_job_id_next_attempt_at_idx" ON "refund_dispatch_attempts" USING btree ("job_id","next_attempt_at");',
    ]);
  });
});

// #3707：工人标记加标记人列。只加可空列（可空、无默认值、不回填已有行），
// 不改任何已有列。
describe("requester_worker_marks 加 marked_by 列：一句 ADD COLUMN（#3707）", () => {
  const files = migrationFiles().filter((name) => name.startsWith("0132_"));

  it("drizzle 下有且只有一个 0132 迁移", () => {
    expect(files, "drizzle/ 下应有且只有一个 0132_ 迁移").toHaveLength(1);
  });

  it("恰好一句 ALTER TABLE 加可空列，没有别的语句", () => {
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    const statements = sql.split("--> statement-breakpoint").map((s) => s.trim());
    expect(statements).toEqual([
      'ALTER TABLE "requester_worker_marks" ADD COLUMN "marked_by" text;',
    ]);
  });
});

// #3765（#3690 拆 2）：已作废退款号重放的限频和退避状态的新表。迁移只许
// 新增这一张表（建表 + 指向 ledger_entries 的外键），不改任何已有表、
// 不动已有数据。按内容找迁移而不是按编号：落地前 rebase 后编号可能变。
describe("gateway_refund_replay_holds 迁移：一句 CREATE TABLE、一句外键（#3765）", () => {
  const files = migrationFiles().filter((name) =>
    readFileSync(`drizzle/${name}`, "utf8").includes(
      '"gateway_refund_replay_holds"',
    ),
  );

  it("drizzle 下有且只有一个迁移提到 gateway_refund_replay_holds", () => {
    expect(files, "drizzle/ 下应有且只有一个建 gateway_refund_replay_holds 的迁移").toHaveLength(1);
  });

  it("恰好建 gateway_refund_replay_holds 一张表（ledger_entry_id 主键外键到 ledger_entries、refund_id、alerted_at、next_attempt_at、attempts），没有别的语句", () => {
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    const statements = sql.split("--> statement-breakpoint").map((s) => s.trim());
    expect(statements).toEqual([
      `CREATE TABLE "gateway_refund_replay_holds" (
\t"ledger_entry_id" text PRIMARY KEY NOT NULL,
\t"refund_id" text NOT NULL,
\t"alerted_at" timestamp with time zone NOT NULL,
\t"next_attempt_at" timestamp with time zone NOT NULL,
\t"attempts" integer NOT NULL
);`,
      'ALTER TABLE "gateway_refund_replay_holds" ADD CONSTRAINT "gateway_refund_replay_holds_ledger_entry_id_ledger_entries_id_fk" FOREIGN KEY ("ledger_entry_id") REFERENCES "public"."ledger_entries"("id") ON DELETE no action ON UPDATE no action;',
    ]);
  });
});

// #3779（#3685 拆 1，VAR-015）：top_ups 加可空列 applied_at（补付生效时间）。
// 只加列；存量已生效（status='applied'）的行把 applied_at 回填成 updated_at
// ——top_ups 没有 paid_at，updated_at 就是这些行现在的生效时刻。回填只写本
// 迁移新加的列（原值全是 NULL），pending / void / refunded 的行保持 NULL。
// 按内容找迁移而不是按编号：落地前 rebase 后编号可能变。
describe("top_ups applied_at 迁移：一句 ADD COLUMN 加一句回填 UPDATE（#3779）", () => {
  const files = migrationFiles().filter((name) =>
    readFileSync(`drizzle/${name}`, "utf8").includes(
      'ALTER TABLE "top_ups" ADD COLUMN "applied_at"',
    ),
  );

  it("drizzle 下有且只有一个给 top_ups 加 applied_at 的迁移", () => {
    expect(files, "drizzle/ 下应有且只有一个给 top_ups 加 applied_at 的迁移").toHaveLength(1);
  });

  it("恰好一句 ADD COLUMN applied_at timestamptz（可空）和一句回填 UPDATE，回填在加列之后，没有 CHECK / NOT NULL / DEFAULT", () => {
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    const statements = sql.split("--> statement-breakpoint").map((s) => s.trim());
    expect(statements).toEqual([
      'ALTER TABLE "top_ups" ADD COLUMN "applied_at" timestamp with time zone;',
      'UPDATE "top_ups" SET "applied_at" = "updated_at" WHERE "status" = \'applied\';',
    ]);
    expect(sql).not.toContain("CHECK");
    expect(sql).not.toContain("NOT NULL");
    expect(sql).not.toContain("DEFAULT");
  });
});

describe("迁移白名单只放行 0136 的那一句回填 UPDATE（#3779，存量已生效的 Top-up 回填 applied_at）", () => {
  const backfill =
    'UPDATE "top_ups" SET "applied_at" = "updated_at" WHERE "status" = \'applied\'';

  it("这句在 0136_ 文件里放行", () => {
    expect(forbiddenIn("0136_anything.sql", backfill)).toEqual([]);
  });

  it("同一句换一个文件名就失败（0032_ / 0102_ / 0113_ 的 UPDATE 白名单不串用）", () => {
    for (const file of [
      "0137_next_one.sql",
      "0113_whatever.sql",
      "0102_whatever.sql",
      "0032_whatever.sql",
    ]) {
      const violations = forbiddenIn(file, backfill);
      expect(violations.length).toBeGreaterThan(0);
      expect(violations.join("；")).toContain("UPDATE");
    }
  });

  it("去掉 WHERE、改写别的列、换成别的来源列或放宽到别的状态都失败", () => {
    for (const sql of [
      backfill.replace(' WHERE "status" = \'applied\'', ""),
      backfill.replace('"applied_at" =', '"updated_at" ='),
      backfill.replace('= "updated_at" WHERE', '= "created_at" WHERE'),
      backfill.replace('= \'applied\'', '<> \'pending\''),
    ]) {
      expect(forbiddenIn("0136_anything.sql", sql).length).toBeGreaterThan(0);
    }
  });

  it("白名单文件里另有一句 UPDATE 也失败", () => {
    const violations = forbiddenIn(
      "0136_anything.sql",
      `${backfill}--> statement-breakpoint\nUPDATE "top_ups" SET "applied_at" = now() WHERE "status" = 'refunded'`,
    );
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.join("；")).toContain("UPDATE");
  });

  it("真实的 0136 迁移确实依赖白名单：UPDATE 只此一句、在加列之后", () => {
    const files = migrationFiles().filter((name) => name.startsWith("0136_"));
    expect(files, "drizzle/ 下应有且只有一个 0136_ 迁移").toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    expect(forbiddenIn(files[0], sql)).toEqual([]);
    expect(
      forbiddenIn("0099_not_whitelisted.sql", sql).length,
    ).toBeGreaterThan(0);
    expect(sql.match(/UPDATE/g)).toHaveLength(1);
    expect(sql.indexOf("UPDATE")).toBeGreaterThan(
      sql.indexOf('ADD COLUMN "applied_at"'),
    );
  });
});

// #3796（#3733 拆 2，ACC-021）：assignments 加可空列 accepted_by（验收的
// 操作成员的 userId）。只加列：可空、无默认值、不加约束、不回填已有行，
// 不改任何已有列。按内容找迁移而不是按编号：落地前 rebase 后编号可能变。
describe("assignments accepted_by 迁移：恰好一句可空的 ADD COLUMN，不加约束、不回填（#3796）", () => {
  const files = migrationFiles().filter((name) =>
    readFileSync(`drizzle/${name}`, "utf8").includes(
      'ALTER TABLE "assignments" ADD COLUMN "accepted_by"',
    ),
  );

  it("drizzle 下有且只有一个给 assignments 加 accepted_by 的迁移", () => {
    expect(files, "drizzle/ 下应有且只有一个给 assignments 加 accepted_by 的迁移").toHaveLength(1);
  });

  it("恰好一句 ALTER TABLE assignments ADD COLUMN accepted_by text，没有别的语句", () => {
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    const statements = sql.split("--> statement-breakpoint").map((s) => s.trim());
    expect(statements).toEqual([
      'ALTER TABLE "assignments" ADD COLUMN "accepted_by" text;',
    ]);
  });
});

// #3813（#3673 拆 1）：裁决驳回留痕加可空的 reason 列（驳回原因）。只加
// 列：可空、无默认值、不加约束；已有留痕没有原因，不回填（照 NULL 读，
// 旧记录不带 reason 键）。按内容找迁移而不是按编号：落地前 rebase 后
// 编号可能变。
describe("dispute_verdict_rejections reason 迁移：恰好一句可空的 ADD COLUMN，不加约束、不回填（#3813）", () => {
  const files = migrationFiles().filter((name) =>
    readFileSync(`drizzle/${name}`, "utf8").includes(
      'ALTER TABLE "dispute_verdict_rejections" ADD COLUMN "reason"',
    ),
  );

  it("drizzle 下有且只有一个给 dispute_verdict_rejections 加 reason 的迁移", () => {
    expect(files, "drizzle/ 下应有且只有一个给 dispute_verdict_rejections 加 reason 的迁移").toHaveLength(1);
  });

  it("恰好一句 ALTER TABLE dispute_verdict_rejections ADD COLUMN reason text，没有别的语句（不回填）", () => {
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    const statements = sql.split("--> statement-breakpoint").map((s) => s.trim());
    expect(statements).toEqual([
      'ALTER TABLE "dispute_verdict_rejections" ADD COLUMN "reason" text;',
    ]);
  });
});
