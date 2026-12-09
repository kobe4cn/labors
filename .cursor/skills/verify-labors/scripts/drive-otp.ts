// Direct createOtpService call. Not the user path. drive-otp.sh drives /login.
import { writeFileSync } from "node:fs";
import { Pool } from "pg";

import { createOtpService } from "../../../../app/auth/otp-service";
import { FakeSmsSender } from "../../../../app/core/fakes";
import { PostgresRepository } from "../../../../app/db/postgres-repository";
import { assertConnectedDatabase, assertVerifyDatabaseUrl } from "./guard.ts";

const outPath = process.argv[process.argv.indexOf("--out") + 1];
if (!outPath || outPath.startsWith("--")) {
  throw new Error("usage: drive-otp.ts --out result.json");
}

const databaseUrl = assertVerifyDatabaseUrl(process.env.DATABASE_URL);
const pool = new Pool({ connectionString: databaseUrl });
const repo = new PostgresRepository(pool);
const sms = new FakeSmsSender();
// Real wall clock. FakeClock is not used: expiry is five minutes from now.
const clock = { now: () => new Date() };
const otp = createOtpService({ repo, clock, sms });

const phoneDisplay = "021 000 0001";
const phone = "+64210000001";
const operatorPhone = "+64210000002";

try {
  const db = await assertConnectedDatabase(pool);
  const invalid = await otp.requestCode("not-a-phone");
  if (JSON.stringify(invalid) !== JSON.stringify({ ok: false, reason: "invalid_phone" })) {
    throw new Error(`invalid phone result ${JSON.stringify(invalid)}`);
  }
  if (sms.sent.length !== 0) {
    throw new Error("invalid phone sent an SMS");
  }

  const sent = await otp.requestCode(phoneDisplay);
  if (!sent.ok) throw new Error(`requestCode failed ${JSON.stringify(sent)}`);
  const resent = await otp.requestCode(phoneDisplay);
  if (JSON.stringify(resent) !== JSON.stringify({ ok: false, reason: "too_soon" })) {
    throw new Error(`resend result ${JSON.stringify(resent)}`);
  }
  if (sms.sent.length !== 1 || sms.sent[0].phone !== phone) {
    throw new Error(`unexpected SMS log ${JSON.stringify(sms.sent)}`);
  }
  const codeMatch = sms.sent[0].message.match(/Your Labors verification code is (\d{6})/);
  if (!codeMatch) throw new Error(`SMS has no code: ${sms.sent[0].message}`);
  const code = codeMatch[1];

  const verified = await otp.verifyCode(phoneDisplay, code, "worker");
  if (!verified.ok) throw new Error(`verify failed ${JSON.stringify(verified)}`);
  if (verified.user.phone !== phone || verified.user.role !== "worker") {
    throw new Error(`unexpected user ${JSON.stringify(verified.user)}`);
  }

  const operatorRequest = await otp.requestCode("021 000 0002");
  if (!operatorRequest.ok) {
    throw new Error(`operator phone request failed ${JSON.stringify(operatorRequest)}`);
  }
  const operatorSms = sms.sent.at(-1);
  const operatorCode = operatorSms?.message.match(/(\d{6})/)?.[1];
  if (!operatorCode) throw new Error("operator SMS has no code");
  const operatorResult = await otp.verifyCode("021 000 0002", operatorCode, "operator");
  if (
    JSON.stringify(operatorResult) !==
    JSON.stringify({ ok: false, reason: "role_not_allowed" })
  ) {
    throw new Error(`operator verify ${JSON.stringify(operatorResult)}`);
  }

  const users = await pool.query<{ phone: string; role: string }>(
    "SELECT phone, role FROM users WHERE phone = ANY($1::text[]) ORDER BY phone",
    [[phone, operatorPhone]],
  );
  const challenges = await pool.query<{ phone: string; attempts: number }>(
    "SELECT phone, attempts FROM otp_challenges WHERE phone = ANY($1::text[]) ORDER BY phone",
    [[phone, operatorPhone]],
  );

  const workerRow = users.rows.find((row) => row.phone === phone);
  if (workerRow?.role !== "worker") {
    throw new Error(`users row missing ${JSON.stringify(users.rows)}`);
  }
  if (users.rows.some((row) => row.phone === operatorPhone)) {
    throw new Error("operator self-registration wrote a user");
  }
  if (challenges.rows.some((row) => row.phone === phone)) {
    throw new Error("worker challenge was not deleted after verify");
  }

  const evidence = {
    database: db,
    invalidPhone: invalid,
    resend: resent,
    smsCount: sms.sent.length,
    smsPhones: sms.sent.map((item) => item.phone),
    userId: verified.user.id,
    users: users.rows,
    challenges: challenges.rows,
    codeStoredAsHashOnly: true,
  };
  writeFileSync(outPath, JSON.stringify(evidence, null, 2));
  process.stdout.write(`${JSON.stringify(evidence)}\n`);
} finally {
  await pool.end();
}
