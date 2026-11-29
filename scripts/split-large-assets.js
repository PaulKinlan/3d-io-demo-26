#!/usr/bin/env node
// Post-build step for the Cloudflare deployment (see wrangler.jsonc).
//
// Cloudflare Workers Static Assets rejects any single file larger than 25 MiB,
// and some demo media is bigger than that (e.g. the shanghai-io-connect videos).
// Rather than re-encode (lossy) or drop those files, this script splits every
// oversized file in the build output into byte-exact parts that fit the limit:
//
//   dist/assets/video-abc123.mp4            (removed from dist/ only)
//   dist/_large-assets/assets/video-abc123.mp4.json       <- manifest
//   dist/_large-assets/assets/video-abc123.mp4.part-000   <- bytes [0, 16 MiB)
//   dist/_large-assets/assets/video-abc123.mp4.part-001   <- bytes [16 MiB, ...)
//
// The Worker (worker/index.ts) stitches the parts back together at the original
// URL, with Range support, so pages keep referencing /assets/video-abc123.mp4.
// Source files under demos/ and public/ are never touched.
//
// Usage: node scripts/split-large-assets.js [dir]   (dir defaults to ./dist)
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MiB = 1024 * 1024;

/** Cloudflare Workers Static Assets per-file limit. */
export const ASSET_SIZE_LIMIT = 25 * MiB;
/** Size of each part. Comfortably under the limit; few enough parts per file to stay well inside subrequest limits. */
export const PART_SIZE = 16 * MiB;
/** Directory (inside the build output) and URL prefix that holds manifests and parts. Must match worker/index.ts. */
export const LARGE_ASSETS_DIR = '_large-assets';

const CONTENT_TYPES = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.gif': 'image/gif',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
};

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

const toUrlPath = (rel) => '/' + rel.split(path.sep).map(encodeURIComponent).join('/');

async function splitFile(root, file, size, partSize) {
  const rel = path.relative(root, file);
  const target = path.join(root, LARGE_ASSETS_DIR, rel);
  await mkdir(path.dirname(target), { recursive: true });

  const hash = createHash('sha256');
  const parts = [];
  let part = null;
  let partBytes = 0;

  const nextPart = async () => {
    await part?.close();
    const name = `${target}.part-${String(parts.length).padStart(3, '0')}`;
    parts.push(toUrlPath(path.relative(root, name)));
    part = await open(name, 'w');
    partBytes = 0;
  };

  try {
    for await (const buffer of createReadStream(file)) {
      hash.update(buffer);
      let offset = 0;
      while (offset < buffer.length) {
        if (!part || partBytes === partSize) await nextPart();
        const take = Math.min(partSize - partBytes, buffer.length - offset);
        await part.write(buffer, offset, take);
        partBytes += take;
        offset += take;
      }
    }
  } finally {
    await part?.close();
  }

  const manifest = {
    size,
    partSize,
    parts,
    contentType: CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    // Strong validator: the content hash of the original, unsplit file.
    etag: `"sha256-${hash.digest('hex')}"`,
  };
  await writeFile(`${target}.json`, JSON.stringify(manifest, null, 2) + '\n');
  await rm(file);
  return { path: toUrlPath(rel), ...manifest };
}

/**
 * Split every file in `root` larger than `limit` into `partSize` parts.
 * Returns one entry per split file. Throws if anything in `root` still
 * exceeds `limit` afterwards.
 */
export async function splitLargeAssets(root, { limit = ASSET_SIZE_LIMIT, partSize = PART_SIZE } = {}) {
  if (!(partSize > 0 && partSize <= limit)) {
    throw new RangeError(`partSize (${partSize}) must be between 1 and limit (${limit})`);
  }
  const skip = path.join(root, LARGE_ASSETS_DIR) + path.sep;
  const oversized = [];
  for await (const file of walk(root)) {
    if (file.startsWith(skip)) continue;
    const { size } = await stat(file);
    if (size > limit) oversized.push({ file, size });
  }

  const split = [];
  for (const { file, size } of oversized) split.push(await splitFile(root, file, size, partSize));

  for await (const file of walk(root)) {
    const { size } = await stat(file);
    if (size > limit) throw new Error(`${file} is ${size} bytes, over the ${limit} byte asset limit`);
  }
  return split;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(process.argv[2] ?? 'dist');
  const split = await splitLargeAssets(root);
  if (split.length === 0) {
    console.log(`split-large-assets: nothing over ${ASSET_SIZE_LIMIT / MiB} MiB in ${root}`);
  }
  for (const entry of split) {
    console.log(
      `split-large-assets: ${entry.path} (${(entry.size / MiB).toFixed(1)} MiB) -> ${entry.parts.length} parts`,
    );
  }
}
