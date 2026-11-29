// Tests for the Cloudflare deployment path: the build-time splitter for files
// over the 25 MiB static-asset limit (scripts/split-large-assets.js) and the
// Worker that serves them and the dynamic demo routes (worker/index.ts).
//
// The Worker is exercised directly under Node with an in-memory/on-disk stand-in
// for the ASSETS binding. Node >= 22.18 strips the TypeScript types on import.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ASSET_SIZE_LIMIT, LARGE_ASSETS_DIR, PART_SIZE, splitLargeAssets } from '../scripts/split-large-assets.js';
import worker, { parseRange } from '../worker/index.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Minimal stand-in for Workers Static Assets: exact file matches, "<dir>/" ->
// index.html, 404 otherwise. `honourRange` toggles whether part requests get a
// 206 slice or the whole file, so both Worker code paths are covered.
function fakeAssets(dir, { honourRange = false } = {}) {
  const requests = [];
  return {
    requests,
    async fetch(input, init) {
      const request = input instanceof Request ? input : new Request(input, init);
      const { pathname } = new URL(request.url);
      requests.push({ pathname, range: request.headers.get('range') });
      let file = path.join(dir, decodeURIComponent(pathname));
      if (pathname.endsWith('/')) file = path.join(file, 'index.html');
      if (!existsSync(file) || !statSync(file).isFile()) return new Response('Not Found', { status: 404 });
      const bytes = readFileSync(file);
      const range = request.headers.get('range');
      const match = honourRange && range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
      if (match) {
        const [from, to] = [Number(match[1]), Number(match[2])];
        return new Response(bytes.subarray(from, to + 1), {
          status: 206,
          headers: { 'content-range': `bytes ${from}-${to}/${bytes.length}` },
        });
      }
      return new Response(bytes);
    },
  };
}

const ctx = { waitUntil() {}, passThroughOnException() {} };
const call = (assets, url, init) => worker.fetch(new Request(`https://demo.example${url}`, init), { ASSETS: assets }, ctx);
const bytesOf = async (res) => Buffer.from(await res.arrayBuffer());

// A dist-like tree with one "oversized" file, split with tiny limits so the
// test is fast: 2500 bytes -> parts of 1000, 1000, 500.
function makeSplitFixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'io-demo-split-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'assets'));
  mkdirSync(path.join(dir, 'demos', 'small'), { recursive: true });
  const original = randomBytes(2500);
  writeFileSync(path.join(dir, 'assets', 'big-abc123.mp4'), original);
  writeFileSync(path.join(dir, 'assets', 'small.js'), 'export {};\n');
  writeFileSync(path.join(dir, 'demos', 'small', 'index.html'), '<!doctype html><p>small</p>');
  return { dir, original };
}

test('splitLargeAssets splits only oversized files into byte-exact parts with a manifest', async (t) => {
  const { dir, original } = makeSplitFixture(t);

  const split = await splitLargeAssets(dir, { limit: 1200, partSize: 1000 });

  assert.equal(split.length, 1);
  assert.equal(split[0].path, '/assets/big-abc123.mp4');
  assert.ok(!existsSync(path.join(dir, 'assets', 'big-abc123.mp4')), 'original is removed from the build output');
  assert.ok(existsSync(path.join(dir, 'assets', 'small.js')), 'files under the limit are left alone');

  const base = path.join(dir, LARGE_ASSETS_DIR, 'assets');
  assert.deepEqual(readdirSync(base).sort(), [
    'big-abc123.mp4.json',
    'big-abc123.mp4.part-000',
    'big-abc123.mp4.part-001',
    'big-abc123.mp4.part-002',
  ]);
  const manifest = JSON.parse(readFileSync(path.join(base, 'big-abc123.mp4.json'), 'utf8'));
  assert.deepEqual(manifest, {
    size: 2500,
    partSize: 1000,
    parts: [0, 1, 2].map((n) => `/${LARGE_ASSETS_DIR}/assets/big-abc123.mp4.part-00${n}`),
    contentType: 'video/mp4',
    etag: `"sha256-${createHash('sha256').update(original).digest('hex')}"`,
  });
  const joined = Buffer.concat(manifest.parts.map((p) => readFileSync(path.join(dir, p))));
  assert.ok(joined.equals(original), 'concatenated parts equal the original bytes');

  // Running again (e.g. a second `npm run build` step) is a no-op.
  assert.deepEqual(await splitLargeAssets(dir, { limit: 1200, partSize: 1000 }), []);
});

test('splitLargeAssets rejects a part size that would itself exceed the limit', async (t) => {
  const { dir } = makeSplitFixture(t);
  await assert.rejects(splitLargeAssets(dir, { limit: 1000, partSize: 1001 }), RangeError);
  assert.ok(PART_SIZE <= ASSET_SIZE_LIMIT);
  assert.equal(ASSET_SIZE_LIMIT, 25 * 1024 * 1024);
});

test('parseRange handles single ranges and rejects what it cannot serve', () => {
  assert.equal(parseRange(null, 100), null);
  assert.equal(parseRange('bytes=0-9,20-29', 100), null, 'multi-range falls back to the full body');
  assert.equal(parseRange('items=0-9', 100), null);
  assert.equal(parseRange('bytes=-', 100), null);
  assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=90-500', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-500', 100), { start: 0, end: 99 });
  assert.equal(parseRange('bytes=100-', 100), 'unsatisfiable');
  assert.equal(parseRange('bytes=50-10', 100), 'unsatisfiable');
  assert.equal(parseRange('bytes=-0', 100), 'unsatisfiable');
});

for (const honourRange of [false, true]) {
  const mode = honourRange ? 'asset layer honours Range' : 'asset layer ignores Range';

  test(`worker reassembles a split file at its original URL (${mode})`, async (t) => {
    const { dir, original } = makeSplitFixture(t);
    await splitLargeAssets(dir, { limit: 1200, partSize: 1000 });
    const assets = fakeAssets(dir, { honourRange });
    const etag = `"sha256-${createHash('sha256').update(original).digest('hex')}"`;

    const full = await call(assets, '/assets/big-abc123.mp4');
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-type'), 'video/mp4');
    assert.equal(full.headers.get('content-length'), '2500');
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.equal(full.headers.get('etag'), etag);
    assert.ok((await bytesOf(full)).equals(original));

    // Every interesting boundary: inside one part, across one and two part
    // boundaries, exact part edges, single bytes, suffix and open-ended ranges.
    const ranges = [
      ['bytes=0-0', 0, 0],
      ['bytes=10-19', 10, 19],
      ['bytes=999-1000', 999, 1000],
      ['bytes=1000-1999', 1000, 1999],
      ['bytes=500-2400', 500, 2400],
      ['bytes=2499-2499', 2499, 2499],
      ['bytes=1500-', 1500, 2499],
      ['bytes=-700', 1800, 2499],
      ['bytes=2000-999999', 2000, 2499],
    ];
    for (const [header, start, end] of ranges) {
      const res = await call(assets, '/assets/big-abc123.mp4', { headers: { range: header } });
      assert.equal(res.status, 206, header);
      assert.equal(res.headers.get('content-range'), `bytes ${start}-${end}/2500`, header);
      assert.equal(res.headers.get('content-length'), String(end - start + 1), header);
      assert.ok((await bytesOf(res)).equals(original.subarray(start, end + 1)), `${header} returns the exact bytes`);
    }

    // A ranged request only touches the parts that cover it.
    assets.requests.length = 0;
    await bytesOf(await call(assets, '/assets/big-abc123.mp4', { headers: { range: 'bytes=2100-2200' } }));
    assert.deepEqual(
      assets.requests.map((r) => r.pathname),
      [`/${LARGE_ASSETS_DIR}/assets/big-abc123.mp4.json`, `/${LARGE_ASSETS_DIR}/assets/big-abc123.mp4.part-002`],
    );
  });
}

test('worker honours HEAD, validators and bad ranges for split files', async (t) => {
  const { dir, original } = makeSplitFixture(t);
  await splitLargeAssets(dir, { limit: 1200, partSize: 1000 });
  const assets = fakeAssets(dir);
  const etag = `"sha256-${createHash('sha256').update(original).digest('hex')}"`;
  const url = '/assets/big-abc123.mp4';

  const head = await call(assets, url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '2500');
  assert.equal((await bytesOf(head)).length, 0);
  assert.ok(!assets.requests.some((r) => r.pathname.includes('.part-')), 'HEAD reads no parts');

  const notModified = await call(assets, url, { headers: { 'if-none-match': etag } });
  assert.equal(notModified.status, 304);

  const unsatisfiable = await call(assets, url, { headers: { range: 'bytes=2500-' } });
  assert.equal(unsatisfiable.status, 416);
  assert.equal(unsatisfiable.headers.get('content-range'), 'bytes */2500');

  const staleIfRange = await call(assets, url, { headers: { range: 'bytes=0-9', 'if-range': '"stale"' } });
  assert.equal(staleIfRange.status, 200, 'a stale If-Range validator returns the whole file');
  assert.ok((await bytesOf(staleIfRange)).equals(original));

  const freshIfRange = await call(assets, url, { headers: { range: 'bytes=0-9', 'if-range': etag } });
  assert.equal(freshIfRange.status, 206);

  const post = await call(assets, url, { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET, HEAD');
});

test('worker passes genuine misses through to the asset layer 404', async (t) => {
  const { dir } = makeSplitFixture(t);
  await splitLargeAssets(dir, { limit: 1200, partSize: 1000 });
  const assets = fakeAssets(dir);

  assert.equal((await call(assets, '/assets/missing.mp4')).status, 404);
  assert.equal((await call(assets, '/nope/')).status, 404);
  // Manifests are looked up only for the requested path, never recursively.
  assert.equal((await call(assets, `/${LARGE_ASSETS_DIR}/assets/missing.bin`)).status, 404);
});

test('worker fails closed when a part is missing or a manifest is malformed', async (t) => {
  const { dir } = makeSplitFixture(t);
  await splitLargeAssets(dir, { limit: 1200, partSize: 1000 });
  const base = path.join(dir, LARGE_ASSETS_DIR, 'assets');

  rmSync(path.join(base, 'big-abc123.mp4.part-001'));
  const res = await call(fakeAssets(dir), '/assets/big-abc123.mp4');
  await assert.rejects(res.arrayBuffer(), 'a missing part errors the stream instead of sending a short file');

  writeFileSync(path.join(base, 'big-abc123.mp4.json'), JSON.stringify({ size: 2500, partSize: 1000, parts: ['/x'] }));
  assert.equal((await call(fakeAssets(dir), '/assets/big-abc123.mp4')).status, 404);
});

test('worker streams the patching-user-data document followed by its patch', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'io-demo-routes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'demos', 'patching-user-data'), { recursive: true });
  writeFileSync(path.join(dir, 'demos', 'patching-user-data', 'index.html'), '<!doctype html><div id="shell"></div>');
  t.mock.timers.enable({ apis: ['setTimeout'] });

  for (const url of ['/demos/patching-user-data/', '/demos/patching-user-data/index.html']) {
    const res = await call(fakeAssets(dir), url);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
    const reader = res.body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.equal(first, '<!doctype html><div id="shell"></div>', 'the built document is flushed before the patch');
    t.mock.timers.tick(2500);
    const second = new TextDecoder().decode((await reader.read()).value);
    assert.match(second, /<template for="user-data">/);
    assert.match(second, /Paul Kinlan/);
    assert.equal((await reader.read()).done, true);
  }
});

test('worker streams a clock patch every second until the client disconnects', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'io-demo-routes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'demos', 'patching-clock'), { recursive: true });
  writeFileSync(path.join(dir, 'demos', 'patching-clock', 'index.html'), '<!doctype html><span id="clock"></span>');
  t.mock.timers.enable({ apis: ['setInterval'] });

  const res = await call(fakeAssets(dir), '/demos/patching-clock/');
  const reader = res.body.getReader();
  const decode = async () => new TextDecoder().decode((await reader.read()).value);
  assert.equal(await decode(), '<!doctype html><span id="clock"></span>');
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(1000);
    assert.match(await decode(), /<template for="clock">\s+<\?start name="clock">\s+<span>.+<\/span>\s+<\?end>\s+<\/template>/);
  }
  await reader.cancel();
  // After cancel the interval is cleared: ticking must not enqueue into a closed stream.
  assert.doesNotThrow(() => t.mock.timers.tick(5000));
});

test('worker returns 500 for a dynamic route whose built document is missing', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'io-demo-routes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  assert.equal((await call(fakeAssets(dir), '/demos/patching-clock/')).status, 500);
});

test('wrangler.jsonc routes every dynamic demo path to the Worker and serves ./dist', () => {
  const raw = readFileSync(path.join(ROOT, 'wrangler.jsonc'), 'utf8');
  const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ''));
  assert.equal(config.main, 'worker/index.ts');
  assert.equal(config.assets.directory, './dist');
  assert.equal(config.assets.binding, 'ASSETS');
  assert.equal(config.observability.enabled, true);

  const source = readFileSync(path.join(ROOT, 'worker', 'index.ts'), 'utf8');
  const cases = [...source.matchAll(/case "(\/demos\/[^"]+)":/g)].map((m) => m[1]);
  assert.ok(cases.length >= 7, 'found the dynamic routes in worker/index.ts');
  assert.deepEqual([...config.assets.run_worker_first].sort(), [...cases].sort());
});
