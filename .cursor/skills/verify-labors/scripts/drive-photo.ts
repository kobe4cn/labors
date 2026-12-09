import { mkdirSync, readdirSync, writeFileSync } from "node:fs";

import { DiskPhotoStore } from "../../../../app/photos/disk-photo-store";

const outPath = process.argv[process.argv.indexOf("--out") + 1];
const photoDir = process.argv[process.argv.indexOf("--photo-dir") + 1];
if (!outPath || outPath.startsWith("--") || !photoDir || photoDir.startsWith("--")) {
  throw new Error("usage: drive-photo.ts --out result.json --photo-dir DIR");
}

mkdirSync(photoDir, { recursive: true });
const payload = new TextEncoder().encode("labors-verify-photo");
const ref = await new DiskPhotoStore(photoDir).put(payload, "image/png");
const restarted = new DiskPhotoStore(photoDir);
const got = await restarted.get(ref);
if (got === undefined || got.contentType !== "image/png") {
  throw new Error(`readback failed for ${ref}`);
}
const text = new TextDecoder().decode(got.data);
if (text !== "labors-verify-photo") {
  throw new Error(`readback bytes ${text}`);
}
const traversal = await restarted.get("../x");
if (traversal !== undefined) {
  throw new Error("path traversal ref returned data");
}
const names = readdirSync(photoDir).sort();
if (!names.includes(ref) || !names.includes(`${ref}.json`)) {
  throw new Error(`dir listing ${names.join(",")}`);
}
if (names.some((name) => name.includes(".."))) {
  throw new Error(`unexpected name in ${names.join(",")}`);
}

const evidence = {
  ref,
  contentType: got.contentType,
  byteLength: got.data.byteLength,
  text,
  traversalRef: "../x",
  traversalReturned: traversal ?? null,
  files: names,
  s3: "not called; no S3 endpoint or credentials are used",
};
writeFileSync(outPath, JSON.stringify(evidence, null, 2));
process.stdout.write(`${JSON.stringify({ ref })}\n`);
