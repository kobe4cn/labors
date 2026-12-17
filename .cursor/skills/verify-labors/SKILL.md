---
name: verify-labors
description: Drive the Labors dev server in headless Chrome and curl (home, dev UI, phone login) and the local Postgres domain flows that have no page yet (marketplace publish and grab, the S3 photo store). Use when proving Labors behavior or accepting a PR against a disposable local instance.
---

# Verify Labors

Labors is a React Router 8 SSR app (Vite dev server, Tailwind). The routes registered in `app/routes.ts` include `/`, `/login`, `/logout`, `/dev`, `/dev/ui`, and `photos/:ref` (reads a stored photo back; nothing uploads one). Marketplace publish/grab (`app/core/marketplace.ts`) and photo upload have no HTTP route. There is no CLI. `npm run db:seed` inserts `requester-1`, `worker-1`, `worker-2`, and `operator-1`. `launch.sh` does not run it.

Run every command from the repo root. Do not point `DATABASE_URL` at a database you did not start with `scripts/launch.sh`. The domain scripts refuse any host other than `127.0.0.1` / `localhost` and any database name that does not start with `labors_verify`. They do not read `.env`.

Two instances can run at once only with different `LABORS_VERIFY_ROOT` values (the default is `/tmp/labors-verify`). Do not drive a server whose pid files are not in that state directory.

Keep the map honest with `/maintain-verification-skill` when routes or these commands change.

## Launch

Preconditions that this environment already satisfied before `launch.sh`:

- `npm ci` (installs `react-router`, `tsx`, and `esbuild` from the lockfile).
- Distro PostgreSQL binaries under `/usr/lib/postgresql/*/bin`. This proof used PostgreSQL 16.16 from Ubuntu 24.04 (`postgresql` apt package). `initdb` data lives only under the state directory.
- `google-chrome` on `PATH`.

`launch.sh` does not start Docker. CI (`.github/workflows/ci.yml`) uses `pgvector/pgvector:pg17-trixie` with `postgres://labors:labors@localhost:5432/labors_ci` and Node 26. Those were not what this proof ran. See the end of this file.

```bash
bash .cursor/skills/verify-labors/scripts/launch.sh
```

The script:

1. Refuses to start if `state/dev.pid` is already alive. Set `LABORS_VERIFY_ROOT` to another directory for a second instance.
2. `initdb -D "$STATE/pgdata" --username=labors --auth=trust --encoding=UTF8 --locale=C` and listens only on `127.0.0.1` on a free port. Socket directory is the state dir.
3. `createdb -h 127.0.0.1 -p "$PG_PORT" -U labors labors_verify`.
4. `DATABASE_URL=postgres://labors@127.0.0.1:$PG_PORT/labors_verify npm run db:migrate` (`drizzle-kit migrate`, migrations in `drizzle/`, same path as `app/db/migrate.ts` for tests). It does not run `npm run db:seed`.
5. `npm run dev -- --host 127.0.0.1 --port "$APP_PORT" --strictPort`, with placeholder external-service variables inlined on the command (4 `S3_*`, 4 `AWS_SMS_*`, 3 `STRIPE_*`, 2 `ADDRESSFINDER_*`, `GOOGLE_TRANSLATE_API_KEY`): the dev server refuses to start without them (#1357, #1452, #1360, #1361). They are placeholders pointing at no real service, so address completion and translation fail at runtime; no stub process is started here — drives that need one start their own in-process stub (`drive-photo.sh` uses `scripts/s3-stub.ts`). It does not run `npm run db:seed`.
6. Ready when `curl` of `/` returns 200, the body contains `<title>Labors</title>`, and the dev log contains `http://127.0.0.1:$APP_PORT/`.
7. Starts `google-chrome --headless=new --disable-gpu --no-sandbox --disable-dev-shm-usage --remote-debugging-port="$CDP_PORT" --user-data-dir="$STATE/chrome" about:blank`. Ready when `curl` of `/json/version` succeeds.

It prints `launch ready` and the evidence directory. State (pids, ports, database URL, Chrome profile) is `$LABORS_VERIFY_ROOT/state`. Evidence is `$LABORS_VERIFY_ROOT/evidence/$RUN_ID`.

If launch fails partway, run `scripts/cleanup.sh` before trying again.

## Doctor

Read-only. Run this first whenever the instance looks wrong.

```bash
bash .cursor/skills/verify-labors/scripts/doctor.sh
```

It exits 0 and prints `doctor ok` only when all of these hold:

- The dev, Postgres, and Chrome listener pids recorded at launch are alive and still own their ports (`lsof`).
- `DATABASE_URL` matches `postgres://labors@127.0.0.1:<port>/labors_verify`.
- `GET /` is 200 and contains `<title>Labors</title>`.
- `GET /dev/ui` is 200 and contains `UI components`.
- `GET /login` is 200 and contains `Log in`. `GET /dev/requester` is 404.
- `psql` `current_database()` is `labors_verify` on `127.0.0.1`, and the public tables include `assignments`, `jobs`, `ledger_entries`, `otp_challenges`, `payouts`, `system_state`, `users`.

## Drive

Prefer the browser helper for pages. It talks to the Chrome DevTools port launch started. `open` clears cookies first so a later drive does not inherit a session. Selectors are `#lang`, `h1`, and `dialog`.

```bash
bash .cursor/skills/verify-labors/scripts/drive-home.sh
bash .cursor/skills/verify-labors/scripts/drive-dev-ui.sh
bash .cursor/skills/verify-labors/scripts/drive-otp.sh
bash .cursor/skills/verify-labors/scripts/drive-marketplace.sh
bash .cursor/skills/verify-labors/scripts/drive-photo.sh
```

`drive-otp.sh` opens `/login` in that Chrome and submits a phone number. The code is the `[sms]` line in the dev log. `drive-marketplace.sh` and `drive-photo.sh` still record that `/dev/requester` is 404. Their service half uses `node_modules/.bin/tsx` to call the public module against the verify database or — for the photo drive — against the in-process S3 stub (`scripts/s3-stub.ts`): `drive-photo.sh` puts and reads through two `S3PhotoStore` instances and GETs the stub directly as the second view. The marketplace drive also starts the in-process S3 stub to satisfy `PhotoStore` (`createMarketplace` requires one; publish and grab write no photo). Payment is `FakePaymentGateway` because the repo has no live payment gateway. The marketplace drive publishes the Job in the `house-cleaning` Category; the Service Fee is computed from the rate snapshotted on the Job at publish time (`serviceFeeFor`), and the drive checks the two ledger lines that `publishJob` writes (`Secured Amount` and `Service Fee`).

Recipes and gotchas: `features/README.md`.

## Evidence

Each drive writes under `$LABORS_VERIFY_ROOT/evidence/$RUN_ID/<feature>/`. Launch writes `launch.log`, `versions.txt`, and `launch-home.html` at the evidence root. Doctor writes `doctor.log` and the response bodies it fetched.

A passing marketplace proof includes `marketplace/ledger.txt` (Secured Amount and Service Fee). Photo proof includes `photo-store/photo.bin` and `photo-store/sha256.txt`. OTP proof includes `phone-otp/04-role-choice.png` (`Choose your role`), `phone-otp/sms.txt` (masked `[sms]` line), and `phone-otp/users.txt` with `+64210000091` and role `worker`. `result.json` does not include the six-digit code.

```bash
bash .cursor/skills/verify-labors/scripts/evidence.sh
```

That lists the files and writes `manifest.txt` inside the evidence directory.

Standards: drive the page a person uses when one exists. `/login` is that page for phone OTP. For marketplace and photos, a 200 from a service script does not verify a screen. Capture the action and a second view (Chrome plus curl, or the module result plus `psql` / a direct `GET` of the S3 stub). Do not treat `npm test` as this drive.

## Cleanup

```bash
bash .cursor/skills/verify-labors/scripts/cleanup.sh
```

This signals the dev-server process group and the listener pid recorded at launch, signals the Chrome process group and the Chrome listener pid, runs `pg_ctl -D "$STATE/pgdata" -m fast -w stop`, then deletes the state directory (database files, Chrome profile). It does not delete `$LABORS_VERIFY_ROOT/evidence`. It does not kill processes by name.

Confirm with `find "$LABORS_VERIFY_ROOT/evidence" -type f` after cleanup. `home/home.png` must still be there.

## Helpers

| Script | Role |
| --- | --- |
| `scripts/launch.sh` | Postgres, migrate, dev server, Chrome |
| `scripts/doctor.sh` | Read-only health check |
| `scripts/browser.mjs` | Chrome DevTools: `open`, `read`, `screenshot`, `click-text` |
| `scripts/drive-home.sh` | Home page |
| `scripts/drive-dev-ui.sh` | Component gallery and discard dialog |
| `scripts/drive-otp.sh` / `drive-login-page.mjs` | `/login` in Chrome, then curl for invalid phone, resend, and operator |
| `scripts/drive-marketplace.sh` / `drive-marketplace.ts` | Publish and grab plus `psql` |
| `scripts/drive-photo.sh` / `drive-photo.ts` | S3 photo store via the in-process stub |
| `scripts/evidence.sh` | List proof files |
| `scripts/cleanup.sh` | Stop what launch started |
| `scripts/guard.ts` | Rejects non-local database URLs |
| `scripts/lib.sh` | Repo root, state, evidence paths |

## Unverified against CI

This proof did not do these CI steps, so they stay unverified:

- The GitHub Actions Postgres service image `pgvector/pgvector:pg17-trixie`, user/password/database `labors` / `labors` / `labors_ci`, and port 5432. Migrations here ran on a private PostgreSQL 16.16 cluster with trust auth and database `labors_verify`. The SQL in `drizzle/` does not use pgvector.
- `actions/setup-node` Node 26. This machine's `node -v` was v22.23.5.
- `npm test` and `npm run build` are CI steps. They are not this skill's drive.
- `playwright-cli` is what `/.sandcastle/PROJECT.md` names for browser checks. It is not installed. The driver is headless `google-chrome` on a DevTools port. `@playwright/test` is not a dependency and was not added.
- Photos went through the in-process S3 stub (`scripts/s3-stub.ts` and `S3PhotoStore`), not a live S3-compatible endpoint.
- No production database and no `.env` file were used.
