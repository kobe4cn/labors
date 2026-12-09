# Phone OTP

`/login` asks for a mobile number, then the 6-digit code printed in the dev-server log. A number that is not registered yet stays on the same page and asks for Requester or Worker. The session cookie is `labors_session`.

## Sub-features

- `otp-page` — `GET /login` is 200 and the heading is `Log in`.
- `otp-existing-or-new` — submitting a number shows the code step. The dev log line is `[sms]`, the phone is masked to the last 3 digits, and the message contains the 6-digit code.
- `otp-wrong-code` — `000000` shows `That code is incorrect` and does not log in.
- `otp-register` — a new number shows `Choose your role`. Choosing Worker inserts that user and opens `/`.
- `otp-invalid-phone` — `123` returns 400 and does not send an SMS.
- `otp-resend` — a second request for the same number within 60 seconds is refused and does not send a second SMS.
- `otp-operator` — a crafted `role=operator` post does not insert a user and does not set `labors_session`.
- `otp-logout` — posting `/logout` returns the browser to `/login` and clears the cookie from the browser.

## How to get to it (user POV)

- Open `/login`. There is no link to it from the home page.
- Enter a New Zealand mobile such as `021 000 0091` and press `Send code`.
- Read the code from the dev-server log (`state/dev.log` for this instance). The line looks like `[sms] *********091 Your Labors verification code is <6 digits>`.
- Enter the code and press `Log in`. A new number shows `Choose your role`. Press `Worker — grab and complete jobs`.
- The browser lands on `/`. Post a form to `/logout` to return to `/login`.
- The dev bar is a different feature. It does not ask for a phone or a code.

## Driving it with verify-labors

Preconditions:

- `doctor.sh` printed `doctor ok`.
- `users` has no row for `+64210000091` or `+64210000092`. A database created by `launch.sh` is empty. `npm run db:seed` creates `+64210000001` through `+64210000004` only, so this drive does not need it. Do not point this at any other database.

- **Page.** Run `bash .cursor/skills/verify-labors/scripts/drive-otp.sh` once. It curls `$BASE/login` and records status `200`. It then runs `scripts/drive-login-page.mjs`, which opens `/login` in the Chrome process launch started, submits `021 000 0091`, reads the new `[sms]` line from `$STATE/dev.log`, submits `000000`, submits the real code, clicks Worker, and posts `/logout`.
- **Second view.** The script checks `result.json` (`h2` is `Choose your role`, the cookie is HttpOnly, SameSite Lax, and not Secure), `sms.txt` (masked, last 3 digits `091`, no full number), and `psql` `SELECT phone, role FROM users WHERE phone IN ('+64210000091', '+64210000092')`. The worker row is present. The operator phone is absent.
- **Invalid phone, resend, operator.** The same script curls `phone=123` (400), requests `021 000 0092` twice (the second is 400), then counts the `[sms]` lines for `092` in the dev log: exactly one, or the drive fails — zero lines is retried for up to five seconds, two or more fails at once, because that count is what proves the too_soon refusal sent no second SMS. It then posts `role=operator` with that code and asserts the refusal page itself: 400, the role step (`Choose your role`), no wrong-code copy (`That code is incorrect` absent), and no `labors_session` cookie.

## Gotchas

- `drive-otp.ts` still calls `createOtpService` in-process. It is not this recipe. A passing page drive is the proof that a person can log in.
- `021 000 0091` is a shape the normalizer accepts (leading `0` becomes `+64`). It is not a live handset. Nothing is sent to a network.
- The database stores `hashCode(phone, code)`, not the code. The dev log is how the drive learns the code. `result.json` does not include the six digits.
- The login action only forwards roles `requester` and `worker`. A crafted `operator` value is dropped, so the response is the role step again (`Choose your role`) rather than the `role_not_allowed` copy. The drive asserts that page (plus no session cookie and no user row), so a wrong code — which returns the code step with `That code is incorrect` — fails the check instead of passing it.
- From counting the `092` lines to posting the operator code the script keeps `set -x` off, so the code never reaches `drive.log`. `operator-sms.txt` and `sms.txt` do contain it by design. `operator.html` repeats the code in a hidden input, so a failing assertion there must not print the file.
- Logout removes the cookie from the browser. The value that was issued is a signed `userId` with no server-side id, so presenting that same value again still passes the signature check until it expires (30 days). The drive checks that the browser cookie is gone. It does not claim the old value is revoked.
- Do not import `app/db/repository.server.ts` from this drive. That module reads `.env` when `DATABASE_URL` is unset. This script uses the URL launch wrote.
