import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { browserChrome } from '../demos/_frame/wrap.js';
import { chromeArgs } from '../scripts/bake.js';
import { handleIslandsShell } from '../demos/islands-html/shell.js';
import viteConfig from '../vite.config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMOS_DIR = path.join(ROOT, 'demos');

test('browserChrome injects chrome into demo HTML documents', () => {
  const plugin = browserChrome();
  const demoFile = path.join(DEMOS_DIR, 'sample-demo', 'index.html');
  const html = '<!doctype html><html><head><title>Demo</title></head><body><main>Hello</main></body></html>';

  const result = plugin.transformIndexHtml.handler(html, { filename: demoFile });

  assert.match(result, /<style data-browser-chrome>/);
  assert.match(result, /id="browser-chrome"/);
  assert.match(result, /<script data-browser-chrome>/);
  assert.ok(result.indexOf('<style data-browser-chrome>') < result.indexOf('</head>'));
  assert.ok(result.indexOf('<script data-browser-chrome>') < result.indexOf('</body>'));
});

test('browserChrome skips root index, _frame assets, opt-out demos, and already-wrapped HTML', () => {
  const plugin = browserChrome();
  const sampleHtml = '<html><head></head><body><p>Hi</p></body></html>';

  assert.equal(
    plugin.transformIndexHtml.handler(sampleHtml, { filename: path.join(ROOT, 'index.html') }),
    sampleHtml,
  );
  assert.equal(
    plugin.transformIndexHtml.handler(sampleHtml, { filename: path.join(DEMOS_DIR, '_frame', 'frame.html') }),
    sampleHtml,
  );

  const optOutHtml = '<html><head><meta name="frame" content="none"></head><body><p>Bare</p></body></html>';
  assert.equal(
    plugin.transformIndexHtml.handler(optOutHtml, { filename: path.join(DEMOS_DIR, 'boot', 'index.html') }),
    optOutHtml,
  );

  const wrappedHtml = '<html><head></head><body><div id="browser-chrome"></div></body></html>';
  assert.equal(
    plugin.transformIndexHtml.handler(wrappedHtml, { filename: path.join(DEMOS_DIR, 'sample', 'index.html') }),
    wrappedHtml,
  );
});

test('handleIslandsShell serves index.html and passes through vite transformIndexHtml', async () => {
  const headers = new Map();
  let body = '';
  const res = {
    statusCode: 200,
    setHeader(name, value) {
      headers.set(name.toLowerCase(), value);
    },
    end(chunk = '') {
      body += chunk;
    },
  };

  let transformedUrl = null;
  const fakeVite = {
    async transformIndexHtml(url, html) {
      transformedUrl = url;
      return `${html}\n<!-- transformed -->`;
    },
  };

  await handleIslandsShell({ url: '/demos/islands-html/' }, res, fakeVite);

  assert.equal(res.statusCode, 200);
  assert.equal(headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(transformedUrl, '/demos/islands-html/');
  assert.match(body, /<!doctype html>|<html/i);
  assert.match(body, /<!-- transformed -->/);
});

test('vite.config.js auto-discovers all non-internal demo entrypoints', () => {
  const inputs = viteConfig.build.rollupOptions.input;
  assert.equal(inputs.main, './index.html');

  const expectedDemos = readdirSync(DEMOS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_'))
    .filter((entry) => existsSync(path.join(DEMOS_DIR, entry.name, 'index.html')))
    .map((entry) => entry.name);

  assert.ok(expectedDemos.length > 0, 'expected at least one demo under demos/');
  for (const demo of expectedDemos) {
    assert.equal(inputs[`demo-${demo}`], `./demos/${demo}/index.html`);
  }
});

test('all static texture files referenced in src/textures/index.js exist in public/', () => {
  const registrySource = readFileSync(path.join(ROOT, 'src', 'textures', 'index.js'), 'utf8');
  const exportBody = registrySource.slice(registrySource.indexOf('export const textures'));
  const fileMatches = [...exportBody.matchAll(/file:\s*'(\/textures\/[^']+)'/g)].map((m) => m[1]);

  assert.ok(fileMatches.length > 0, 'expected static texture entries in src/textures/index.js');
  for (const relUrl of fileMatches) {
    const assetPath = path.join(ROOT, 'public', relUrl.replace(/^\//, ''));
    assert.ok(existsSync(assetPath), `missing texture asset: ${relUrl}`);
  }
});

test('vite production build emits root index and chrome-wrapped demo pages', async () => {
  const outDir = mkdtempSync(path.join(tmpdir(), '3d-io-demo-26-build-'));
  try {
    const { output } = await build({
      root: ROOT,
      logLevel: 'silent',
      build: {
        outDir,
        emptyOutDir: true,
      },
    });

    // Jelly loads its shaders dynamically, so check the emitted chunks, not just its HTML.
    const jelly = output
      .filter((chunk) => chunk.type === 'chunk' && chunk.moduleIds.some((id) => id.includes('/demos/jelly/')))
      .map((chunk) => chunk.code)
      .join('\n');
    assert.ok(/@compute\s+@workgroup_size\(8,\s*8\)/.test(jelly));
    assert.ok(/@fragment\s+fn\s/.test(jelly));
    assert.ok(/textureSampleLevel\(bezierTexture,/.test(jelly));
    // The WGSL above is literal; only the TypeGPU transform serializes slider locals as strings.
    assert.ok(/["'`]closestSegment["'`]/.test(jelly), 'missing TypeGPU slider metadata');

    const builtIndex = readFileSync(path.join(outDir, 'index.html'), 'utf8');
    assert.doesNotMatch(builtIndex, /id="browser-chrome"/);

    const demoEntries = Object.entries(viteConfig.build.rollupOptions.input).filter(([key]) =>
      key.startsWith('demo-'),
    );
    for (const [, relEntry] of demoEntries) {
      const builtPath = path.join(outDir, relEntry.replace(/^\.\//, ''));
      assert.ok(existsSync(builtPath), `missing built demo entry: ${relEntry}`);
      const srcHtml = readFileSync(path.join(ROOT, relEntry.replace(/^\.\//, '')), 'utf8');
      const builtHtml = readFileSync(builtPath, 'utf8');
      const optedOut = /<meta\s+name=["']frame["']\s+content=["']none["']/i.test(srcHtml);
      if (optedOut) {
        assert.doesNotMatch(builtHtml, /id="browser-chrome"/);
      } else {
        assert.match(builtHtml, /id="browser-chrome"/);
      }
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('texture baking launches Chrome muted, with a mock keychain and an isolated profile', () => {
  const args = chromeArgs('/tmp/profile-dir', 'http://localhost:5199/scripts/bake.html');

  for (const flag of ['--mute-audio', '--use-mock-keychain', '--password-store=basic', '--headless']) {
    assert.ok(args.includes(flag), `missing ${flag}`);
  }
  assert.ok(args.includes('--user-data-dir=/tmp/profile-dir'), 'uses the throwaway profile it is given');
  assert.equal(args.at(-1), 'http://localhost:5199/scripts/bake.html');

  // No other launch path may bypass chromeArgs().
  const source = readFileSync(path.join(ROOT, 'scripts', 'bake.js'), 'utf8');
  assert.equal(source.match(/\bspawn\(/g)?.length, 1);
  assert.match(source, /spawn\(chromePath, chromeArgs\(profileDir, url\)/);
  assert.doesNotMatch(source, /\bexec(File|Sync)?\(/);
});
