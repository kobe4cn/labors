---
name: verify-labors
description: Drive the Labors dev server in headless Chrome and curl (home, dev session, dev UI, phone login) and the local Postgres domain flows that have no page yet (marketplace publish and grab, disk photo store). Use when proving Labors behavior or accepting a PR against a disposable local instance.
---

# Verify Labors

Labors is a React Router 8 SSR app (Vite dev server, Tailwind). The routes registered in `app/routes.ts` include `/`, `/login`, `/logout`, `/dev`, `/dev/session`, and `/dev/ui`. Marketplace publish/grab (`app/core/marketplace.ts`) and `DiskPhotoStore` (`app/photos/disk-photo-store.ts`) have no HTTP route. There is no CLI. `npm run db:seed` inserts `requester-1`, `worker-1`, `worker-2`, and `operator-1`. `launch.sh` does not run it. The dev switcher users still live in `app/dev-session.server.ts` and are not those rows.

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
5. `npm run dev -- --host 127.0.0.1 --port "$APP_PORT" --strictPort`. It does not run `npm run db:seed`.
6. Ready when `curl` of `/` returns 200, the body contains `<title>Labors</title>`, and the dev log contains `http://127.0.0.1:$APP_PORT/`.
7. Starts `google-chrome --headless=new --disable-gpu --no-sandbox --disable-dev-shm-usage --remote-debugging-port="$CDP_PORT" --user-data-dir="$STATE/chrome" about:blank`. Ready when `curl` of `/json/version` succeeds.

It prints `launch ready` and the evidence directory. State (pids, ports, database URL, Chrome profile, photo scratch) is `$LABORS_VERIFY_ROOT/state`. Evidence is `$LABORS_VERIFY_ROOT/evidence/$RUN_ID`.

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
- `GET /dev` is 200 and contains `Dev home` (this is the development server; a production build returns 404 for `/dev`).
- `GET /dev/ui` is 200 and contains `UI components`.
- `GET /dev/session` is 302 to `/dev`.
- `GET /login` is 200 and contains `Log in`. `GET /dev/requester` is 404.
- `psql` `current_database()` is `labors_verify` on `127.0.0.1`, and the public tables include `assignments`, `jobs`, `ledger_entries`, `otp_challenges`, `payouts`, `system_state`, `users`.

## Drive

Prefer the browser helper for pages. It talks to the Chrome DevTools port launch started. `open` clears cookies first so a later drive does not inherit a session. Selectors are `#dev-user`, `#dev-lang`, `form[action="/dev/session"] button[type="submit"]`, `h1`, and `dialog`.

```bash
bash .cursor/skills/verify-labors/scripts/drive-home.sh
bash .cursor/skills/verify-labors/scripts/drive-dev-session.sh
bash .cursor/skills/verify-labors/scripts/drive-dev-ui.sh
bash .cursor/skills/verify-labors/scripts/drive-otp.sh
bash .cursor/skills/verify-labors/scripts/drive-marketplace.sh
bash .cursor/skills/verify-labors/scripts/drive-photo.sh
```

`drive-dev-session.sh` is the user-facing session. It is not phone login. The dev cookie is `labors_dev` (HttpOnly, SameSite=Lax, Path=/, unsigned JSON). A missing cookie is `requester-1` and `en`.

`drive-otp.sh` opens `/login` in that Chrome and submits a phone number. The code is the `[sms]` line in the dev log. `drive-marketplace.sh` and `drive-photo.sh` still record that `/dev/requester` is 404. Their service half uses `node_modules/.bin/tsx` to call the public module against the verify database or a scratch directory under `state/`. Payment is `FakePaymentGateway` because the repo has no live payment gateway. S3 is not called. The Service Fee rate is not defined by the app (ADR 0004); the marketplace drive injects `Math.floor(price * 0.1)` and checks the two ledger lines that `publishJob` writes for that function.

Recipes and gotchas: `features/README.md`.

## Evidence

Each drive writes under `$LABORS_VERIFY_ROOT/evidence/$RUN_ID/<feature>/`. Launch writes `launch.log`, `versions.txt`, and `launch-home.html` at the evidence root. Doctor writes `doctor.log` and the response bodies it fetched.

A passing dev-session proof includes `dev-session/before.png`, `dev-session/after.png`, `dev-session/after.json` (`h1` is `开发首页`), and `dev-session/dev-zh.html`. Marketplace proof includes `marketplace/ledger.txt` (Secured Amount and Service Fee). Photo proof includes `photo-store/photo.bin` and `photo-store/sha256.txt`. OTP proof includes `phone-otp/04-role-choice.png` (`Choose your role`), `phone-otp/sms.txt` (masked `[sms]` line), and `phone-otp/users.txt` with `+64210000091` and role `worker`. `result.json` does not include the six-digit code.

```bash
bash .cursor/skills/verify-labors/scripts/evidence.sh
```

That lists the files and writes `manifest.txt` inside the evidence directory.

Standards: drive the page a person uses when one exists. `/login` is that page for phone OTP. For marketplace and photos, a 200 from a service script does not verify a screen. Capture the action and a second view (Chrome plus curl, or the module result plus `psql` / a new `DiskPhotoStore` instance). Do not treat `npm test` as this drive.

## Cleanup

```bash
bash .cursor/skills/verify-labors/scripts/cleanup.sh
```

This signals the dev-server process group and the listener pid recorded at launch, signals the Chrome process group and the Chrome listener pid, runs `pg_ctl -D "$STATE/pgdata" -m fast -w stop`, then deletes the state directory (database files, Chrome profile, photo scratch). It does not delete `$LABORS_VERIFY_ROOT/evidence`. It does not kill processes by name.

Confirm with `find "$LABORS_VERIFY_ROOT/evidence" -type f` after cleanup. `dev-session/after.png` must still be there.

## Helpers

| Script | Role |
| --- | --- |
| `scripts/launch.sh` | Postgres, migrate, dev server, Chrome |
| `scripts/doctor.sh` | Read-only health check |
| `scripts/browser.mjs` | Chrome DevTools: `open`, `read`, `screenshot`, `submit-dev-session`, `click-text` |
| `scripts/drive-home.sh` | Home page |
| `scripts/drive-dev-session.sh` | Dev user and language switch |
| `scripts/drive-dev-ui.sh` | Component gallery and discard dialog |
| `scripts/drive-otp.sh` / `drive-login-page.mjs` | `/login` in Chrome, then curl for invalid phone, resend, and operator |
| `scripts/drive-marketplace.sh` / `drive-marketplace.ts` | Publish and grab plus `psql` |
| `scripts/drive-photo.sh` / `drive-photo.ts` | Disk photo store |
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
- S3 (`createS3Client` in `app/photos/s3-photo-store.ts`) was not called. There is no local S3 endpoint in this run.
- No production database and no `.env` file were used.
