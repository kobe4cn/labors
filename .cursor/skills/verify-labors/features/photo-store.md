# Photo store

There is no upload control that stores a photo. `DiskPhotoStore` writes a uuid file plus a content-type sidecar under a directory this drive creates, and a second instance reads the same bytes back. S3 is not used.

## Sub-features

- `photo-put` stores bytes and `image/png`.
- `photo-restart` reads them with a new `DiskPhotoStore` on the same directory.
- `photo-reject-traversal` — `../x` returns no data and creates no file.

## How to get to it (user POV)

- No page accepts a file. `/dev/ui` draws a camera icon and does not call `PhotoStore`.
- The disk entry is `new DiskPhotoStore(dir)` in `app/photos/disk-photo-store.ts`.
- `S3PhotoStore` is a separate class. This drive does not construct it.

## Driving it with verify-labors

Preconditions:

- `launch.sh` has created the state directory. The database is not required for the put/get itself; the script still requires a launch so the scratch dir and evidence dir exist.
- The directory is `$STATE/photos`, which cleanup deletes. Copies of the proof live under the evidence directory.

- **Put and read.** Run `bash .cursor/skills/verify-labors/scripts/drive-photo.sh` once. It runs `node_modules/.bin/tsx .cursor/skills/verify-labors/scripts/drive-photo.ts --out "$OUT/result.json" --photo-dir "$STATE/photos"`. The module puts the UTF-8 bytes of `labors-verify-photo` with content type `image/png`, constructs a second `DiskPhotoStore` on the same directory, and reads the ref.
- **Observable result.** `result.json` has `contentType` `image/png`, `text` `labors-verify-photo`, `byteLength` `19`, and `traversalReturned` `null`. The directory listing contains `<ref>` and `<ref>.json` and no name containing `..`.
- **Surviving copy.** The script copies those two files to `$OUT/photo.bin` and `$OUT/photo.json`, and `sha256sum` of `photo.bin` matches `printf 'labors-verify-photo' | sha256sum`.

## Gotchas

- There is no user-visible upload. Do not report `/dev/ui` as a photo upload.
- Cleanup deletes `$STATE/photos`. `photo-store/photo.bin` under the evidence directory is the copy that must remain.
- A ref that is not a lowercase uuid, including `../x` and uppercase hex, reads as missing. The store does not throw.
- This drive does not set `S3` endpoint, bucket, or keys, and it does not import `s3-photo-store.ts`.
