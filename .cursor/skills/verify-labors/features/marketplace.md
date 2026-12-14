# Marketplace publish and grab

A requester cannot post a job from the app, and a worker cannot grab one from a page. `createMarketplace` can publish a fixed-price job, charge the injected payment port, write two ledger lines, and let one worker grab it. A second grab fails.

## Sub-features

- `market-no-page` — `/dev/requester` is 404.
- `market-publish` — `publishJob` stores an open job and a Secured Amount plus a Service Fee.
- `market-grab` — the first `grab` sets the job to `grabbed` and creates an assignment.
- `market-second-grab` — the same job throws `no longer open`.

## How to get to it (user POV)

- `/dev/requester` is 404. `/dev/worker` and `/dev/operator` are not registered either.
- There is no form for a title, a price, or a Grab button that creates a job. The Grab button on `/dev/ui` is a styled sample and does not call `createMarketplace`.
- The service entry for this drive is `createMarketplace` in `app/core/marketplace.ts`.

## Driving it with verify-labors

Preconditions:

- `doctor.sh` printed `doctor ok`.
- The clock used by the drive is the real system clock. The time window must start in the future. The script uses one hour and five hours ahead.
- Payment is `FakePaymentGateway` in this process. It must not be a live gateway. The drive fails if `payouts` is non-empty.

- **Absent page.** Run `bash .cursor/skills/verify-labors/scripts/drive-marketplace.sh` once. It curls `$BASE/dev/requester` and records status `404`. Do not report a marketplace screen as verified.
- **Publish and grab.** The script runs `node_modules/.bin/tsx .cursor/skills/verify-labors/scripts/drive-marketplace.ts --out "$OUT/result.json" --photo-dir "$STATE/marketplace-photos"`. The module publishes title `Verify fridge move`, description `搬一台冰箱下楼`, price `10000` cents, requester `requester-verify`, in the `house-cleaning` Category. The Service Fee comes from the rate the app snapshots onto the Job at publish time (Category `house-cleaning`: `500` bps + `30` fixed cents), not from anything the drive injects. It then grabs as `worker-verify` and grabs again.
- **Observable result.** `result.json` has `categoryId` `house-cleaning`, the snapshot `serviceFeeRate` `{ bps: 500, fixed: 30 }`, a `serviceFee` recomputed from that snapshot with `serviceFeeFor` (`10000` cents price → `530`), `jobStatus` `grabbed`, `secondGrab` containing `no longer open`, one payment intent `{ jobId: "<id>", amount: 10000 + serviceFee }` and empty `charges` (#694: publish creates the intent, the ledger lines are written by `confirmJobPayment` inside `withInstantPayment`), no payouts, a ledger line `Secured Amount` of `10000`, and a ledger line `Service Fee` of `serviceFee`. The notification is one item for `requester-verify` whose event is `{ "kind": "jobGrabbed", "jobId": "<id>" }`.
- **Second view.** The script runs three `psql` queries filtered by that job id: `jobs` (`grabbed`, `Verify fridge move`), `assignments` (`worker-verify`), and `ledger_entries` (`Secured Amount`, `Service Fee`).

## Gotchas

- A passing script does not mean `/dev/requester` works. That route still 404s.
- `publishJob` rejects a time window that starts in the past or more than 60 days out, and it rejects a fee that is not integer cents. Do not freeze the clock in the past.
- Publish does not call `charge` (#694): the gateway records one payment intent whose amount is the job price plus the `serviceFee` in `result.json`, and `charges` stays empty. That fee is `serviceFeeFor(price, job.category.serviceFeeRate)`, recomputed by the drive from the stored snapshot. No payout call is part of publish or grab. The fake does not open a socket.
- Check-in, completion evidence, acceptance, and payout are not this drive. The photo directory is only there because `createMarketplace` requires a `PhotoStore`. Publish and grab do not write a photo.
- Ledger rows are append-only. Cleanup drops the whole cluster; do not `DELETE` from `ledger_entries`.
