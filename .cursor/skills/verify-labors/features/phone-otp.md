# Phone OTP

A person cannot enter a phone number anywhere in the running app. `createOtpService` can still issue a code, reject a fast resend, and register a worker in the local verify database. The plaintext code exists only in the in-memory SMS sender.

## Sub-features

- `otp-no-page` — `/login` is 404.
- `otp-invalid-phone` — `not-a-phone` does not send an SMS.
- `otp-resend` — a second request for the same number within 60 seconds is `too_soon` and does not send a second SMS.
- `otp-register` — the code from the one SMS plus role `worker` inserts a `users` row and deletes the challenge.
- `otp-operator` — role `operator` is `role_not_allowed` and inserts no user.

## How to get to it (user POV)

- There is no login link. `GET /login` is the 404 page (`The requested page could not be found.`).
- The dev bar is a different feature. It does not ask for a phone or a code.
- The service entry used by this drive is `createOtpService` in `app/auth/otp-service.ts`, with `FakeSmsSender` because the repo has no SMS provider.

## Driving it with verify-labors

Preconditions:

- `doctor.sh` printed `doctor ok`.
- `users` has no row for `+64210000001` or `+64210000002`. A database created by `launch.sh` is empty. Do not point this at any other database.

- **Absent page.** Run `bash .cursor/skills/verify-labors/scripts/drive-otp.sh` once. It curls `$BASE/login` and records status `404`. That is the user path, and it fails closed. Do not describe the rest of the script as that page working.
- **Invalid phone, send, resend, verify.** The script runs `node_modules/.bin/tsx .cursor/skills/verify-labors/scripts/drive-otp.ts --out "$OUT/result.json"`. The module calls `requestCode("not-a-phone")` (`invalid_phone`, no SMS), `requestCode("021 000 0001")` (SMS to `+64210000001` whose text matches `Your Labors verification code is` and six digits), `requestCode("021 000 0001")` again (`too_soon`, still one SMS), then `verifyCode("021 000 0001", code, "worker")`.
- **Operator.** The same process requests a code for `021 000 0002` and calls `verifyCode` with role `operator`. The result is `role_not_allowed`.
- **Second view.** The script runs `psql` `SELECT phone, role FROM users WHERE phone IN ('+64210000001', '+64210000002')` and the same filter on `otp_challenges`. `users.txt` contains `+64210000001` and `worker` and does not contain `+64210000002`. The worker challenge row is gone. `result.json` does not include the six-digit code.

## Gotchas

- A passing `drive-otp.sh` does not mean a person can log in. The screen does not exist.
- `021 000 0001` is a shape the normalizer accepts (leading `0` becomes `+64`). It is not a live handset. Nothing is sent to a network.
- The database stores `hashCode(phone, code)`, not the code. Logging the SMS capture is the only way the drive learns the code, which matches the service: plaintext is only passed to `SmsSender`.
- Operator rejection happens before the challenge is consumed. The challenge for `+64210000002` can remain. The drive does not treat that row as a registered user.
- Do not import `app/db/repository.server.ts` for this. That module reads `.env` when `DATABASE_URL` is unset. `drive-otp.ts` uses the URL launch wrote and exits if it is not local `labors_verify`.
