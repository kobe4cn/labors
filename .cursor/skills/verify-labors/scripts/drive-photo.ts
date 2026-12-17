import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { isValidPhotoRef } from "../../../../app/photos/photo-ref";
import {
  createS3Client,
  S3PhotoStore,
} from "../../../../app/photos/s3-photo-store";
import { startS3Stub } from "../../../../scripts/s3-stub";

const outIndex = process.argv.indexOf("--out");
const outPath = process.argv[outIndex + 1];
if (outIndex === -1 || !outPath || outPath.startsWith("--")) {
  throw new Error("usage: drive-photo.ts --out result.json");
}

// Second view lives next to result.json: the bytes a direct GET of the stub
// returns, for the sha256 check the shell does.
const photoBinPath = join(dirname(outPath), "photo.bin");
const payload = new TextEncoder().encode("labors-verify-photo");

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.from(a).equals(Buffer.from(b));
}

const stub = await startS3Stub();
const client = createS3Client(stub);
try {
  // Two stores on one client: the second instance must read what the first
  // put, the way a reader process would. The stub keeps objects in memory and
  // is closed in the finally below, so nothing survives this process.
  const store = new S3PhotoStore({ client, bucket: stub.bucket });
  const reader = new S3PhotoStore({ client, bucket: stub.bucket });

  const ref = await store.put(payload, "image/png");
  const got = await reader.get(ref);
  if (got === undefined) {
    throw new Error(`readback failed for ${ref}`);
  }
  const text = new TextDecoder().decode(got.data);
  if (text !== "labors-verify-photo") {
    throw new Error(`readback bytes ${text}`);
  }
  if (!bytesEqual(got.data, payload)) {
    throw new Error(`readback bytes differ for ${ref}`);
  }
  const traversal = await reader.get("../x");
  if (traversal !== undefined) {
    throw new Error("path traversal ref returned data");
  }

  const directUrl = `${stub.endpoint}/${stub.bucket}/${ref}`;
  const direct = await fetch(directUrl);
  const directBytes = new Uint8Array(await direct.arrayBuffer());
  if (direct.status !== 200) {
    throw new Error(`stub GET ${directUrl} -> ${direct.status}`);
  }
  if (!bytesEqual(directBytes, payload)) {
    throw new Error(`stub GET bytes differ for ${ref}`);
  }
  writeFileSync(photoBinPath, directBytes);

  const evidence = {
    ref,
    refValid: isValidPhotoRef(ref),
    bucket: stub.bucket,
    contentType: got.contentType,
    byteLength: got.data.byteLength,
    text,
    readbackBytesMatch: bytesEqual(got.data, payload),
    traversalRef: "../x",
    traversalReturned: traversal ?? null,
    directGet: {
      url: directUrl,
      status: direct.status,
      contentType: direct.headers.get("content-type"),
      byteLength: directBytes.byteLength,
      bytesMatch: bytesEqual(directBytes, payload),
    },
  };
  writeFileSync(outPath, JSON.stringify(evidence, null, 2));
  process.stdout.write(`${JSON.stringify({ ref })}\n`);
} finally {
  // The SDK keeps keep-alive sockets; destroy the client before closing the
  // stub or the tsx process hangs.
  await client.destroy();
  await stub.close();
}
