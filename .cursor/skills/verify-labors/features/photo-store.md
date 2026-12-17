# Photo store

There is no upload control that stores a photo. `drive-photo.sh` starts the in-process S3 stub (`scripts/s3-stub.ts`), puts the UTF-8 bytes of `labors-verify-photo` with content type `image/png` through one `S3PhotoStore`, and reads the same bytes back with a second `S3PhotoStore` instance on the same client. The second view is a direct `GET` of the stub. Nothing survives the script: the stub keeps objects in memory and closes with the tsx process.

## Sub-features

- `photo-put` stores bytes and `image/png` in the stub's bucket.
- `photo-readback` reads them with a second `S3PhotoStore` instance; bytes and content type match.
- `photo-reject-traversal` — `../x` returns no data (`isValidPhotoRef` rejects it before any request goes out).

## How to get to it (user POV)

- No page accepts a file. `/dev/ui` draws a camera icon and does not call `PhotoStore`. `/photos/:ref` reads a stored photo back; no page uploads one.
- The S3 entry is `new S3PhotoStore({ client, bucket })` in `app/photos/s3-photo-store.ts`, with the path-style client from `createS3Client` — the same class production uses.
- The stub lives in `scripts/s3-stub.ts`; e2e and `smoke:prod` point the production build's `S3_*` at the same stub.

## Driving it with verify-labors

Preconditions:

- `launch.sh` has created the state directory. The database is not required for the put/get itself; the script still requires a launch so the evidence dir exists.
- The drive does not read `.env` and does not use the dev server's `S3_*` placeholders: the stub is started inside the tsx process.

- **Put and read.** Run `bash .cursor/skills/verify-labors/scripts/drive-photo.sh` once. It runs `node_modules/.bin/tsx .cursor/skills/verify-labors/scripts/drive-photo.ts --out "$OUT/result.json"`. The module starts the stub, puts the UTF-8 bytes of `labors-verify-photo` with content type `image/png` via one `S3PhotoStore`, and reads the ref back with a second instance.
- **Observable result.** `result.json` has `refValid` `true`, `contentType` `image/png`, `text` `labors-verify-photo`, `byteLength` `19`, `readbackBytesMatch` `true`, and `traversalReturned` `null`. `directGet` records the direct `GET` of `<stub endpoint>/<bucket>/<ref>`: status `200`, content type `image/png`, same bytes.
- **Surviving copy.** The module writes the direct-GET bytes to `$OUT/photo.bin`; `sha256sum` of `photo.bin` matches `printf 'labors-verify-photo' | sha256sum`.

## Gotchas

- There is no user-visible upload. Do not report `/dev/ui` as a photo upload.
- Nothing survives the drive or a dev-server restart: the stub holds objects in memory and closes when the tsx process exits. `photo-store/photo.bin` under the evidence directory is the copy that must remain.
- A ref that is not a lowercase uuid, including `../x` and uppercase hex, reads as missing. The store does not throw and sends no request.
- The `S3_*` values `launch.sh` inlines for the dev server are placeholders pointing at no stub, so photo reads through `/photos/:ref` on the dev server fail. Only `drive-photo.sh` starts a real (in-process) stub.
