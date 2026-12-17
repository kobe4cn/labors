# Labors verification map

This directory is the maintained source for verifying Labors. Read this index, then use the matching feature file.

## Baseline preconditions

- From the repo root, `npm ci` has been run and `bash .cursor/skills/verify-labors/scripts/launch.sh` has printed `launch ready`.
- `bash .cursor/skills/verify-labors/scripts/doctor.sh` has printed `doctor ok`.
- The instance is the one in `${LABORS_VERIFY_ROOT:-/tmp/labors-verify}`. Do not drive any other dev server.
- `launch.sh` does not seed. A fresh database has the seven public tables and no users, jobs, or photos. `npm run db:seed` inserts the four test accounts and is safe to run twice; the phone-login drive does not require it.

## Driving conventions

- Start from the baseline unless a feature names extra state.
- Pages go through `scripts/browser.mjs` (Chrome DevTools) and `curl`. `open` clears Chrome cookies.
- Domain flows that have no page go through the `drive-*.sh` script for that feature. A passing script does not verify a screen that returned 404.
- Keep the commands in the feature file unchanged.
- Do not delete evidence during cleanup.

## Proof and skip reporting

- Capture the action and the resulting state.
- Page proof includes the Chrome JSON snapshot and a PNG, plus the curl body where the feature saves one.
- Domain proof includes the script JSON and a second view: `psql` output, or the direct-GET photo bytes and their sha256.
- Record which feature script ran.
- `GET /dev/requester` is 404. Do not report that screen as verified through `drive-marketplace.sh`. `drive-otp.sh` opens the real `/login` page.

## Feature entry contract

Each feature file has an H1, one paragraph, then the four H2 sections `Sub-features`, `How to get to it (user POV)`, `Driving it with verify-labors`, and `Gotchas`.

## Features

- [Home](./home.md) — `GET /` renders the Labors welcome page with a log-in link.
- [Phone OTP](./phone-otp.md) — `/login` sends a code, registers a new worker, and stores `labors_session`.
- [Marketplace publish and grab](./marketplace.md) — no post-job page; `createMarketplace` can publish and grab on the local verify database.
- [Photo store](./photo-store.md) — no upload page; `S3PhotoStore` round-trips through the in-process S3 stub.

`scripts/drive-dev-ui.sh` opens `/dev/ui` and the discard-draft dialog. It is a component gallery, not one of the four product flows above.
