// Cloudflare Worker entrypoint (see wrangler.jsonc).
//
// Almost everything this site serves is a plain file from the Vite build in
// dist/, which Cloudflare Workers Static Assets serves directly without ever
// running this code. The Worker only runs for:
//
//   1. The dynamic demo routes listed in `assets.run_worker_first` — the
//      streaming / fetch-backed demos that the Node dev server (server.js)
//      implements with the handlers under demos/*/. Keep the two in sync.
//   2. Requests that match no static asset. Those are either a file that was
//      too big for the 25 MiB per-asset limit and was split at build time by
//      scripts/split-large-assets.js (stitched back together here, with Range
//      support), or a genuine 404.
//
// Run `npm run build` first: the dynamic routes read the chrome-injected demo
// documents out of dist/ through the ASSETS binding.

const HTML = { "content-type": "text/html; charset=utf-8" };
const enc = new TextEncoder();

/** URL prefix for split-file manifests and parts. Must match scripts/split-large-assets.js. */
const LARGE_ASSETS_PREFIX = "/_large-assets";

/** Upper bound on how much of an upstream response the islands demos will buffer. */
const MAX_UPSTREAM_BYTES = 2 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 8_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function logError(message: string, error: unknown, extra: Record<string, unknown> = {}): void {
  console.error(JSON.stringify({
    level: "error",
    message,
    error: error instanceof Error ? error.message : String(error),
    ...extra,
  }));
}

// Read a built (chrome-injected) demo document out of dist/. `dir` must end in
// "/": with the default html_handling, "<dir>/index.html" is a redirect.
async function readDoc(request: Request, env: Env, dir: string): Promise<string> {
  const res = await env.ASSETS.fetch(new URL(dir, request.url));
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`asset ${dir} responded ${res.status}`);
  }
  return res.text();
}

// Read at most `limit` bytes of a response body as text, so a misbehaving
// upstream cannot exhaust the Worker's memory.
async function readTextCapped(res: Response, limit: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > limit) {
      await reader.cancel();
      throw new Error(`upstream body exceeded ${limit} bytes`);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

// --- demos/patching-clock: stream the initial doc, then a <template> patch
//     with the current time every second, holding the connection open. ---
async function clockResponse(request: Request, env: Env): Promise<Response> {
  const doc = await readDoc(request, env, "/demos/patching-clock/");
  let timer: ReturnType<typeof setInterval> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(doc));
      timer = setInterval(() => {
        const time = new Date().toLocaleTimeString();
        controller.enqueue(enc.encode(
          `\n<template for="clock">\n   <?start name="clock">\n      <span>${time}</span>\n   <?end>\n</template>\n`,
        ));
      }, 1000);
    },
    cancel() {
      if (timer !== undefined) clearInterval(timer);
    },
  });
  return new Response(body, { headers: HTML });
}

// --- demos/patching-user-data: stream the initial doc, then a single profile
//     patch after 2.5s, then close. ---
async function userDataResponse(request: Request, env: Env): Promise<Response> {
  const doc = await readDoc(request, env, "/demos/patching-user-data/");
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(enc.encode(doc));
      await sleep(2500);
      controller.enqueue(enc.encode(`
<template for="user-data">
  <div class="product-image">PK</div>
  <div class="product-info">
    <h2>Paul Kinlan</h2>
    <div class="price">$99 / hr</div>
    <div class="role">Chrome Developer Relations</div>
    <p class="bio">Lead for Chrome Developer Relations at Google. Passionate about the web, open standards, and building great developer experiences.</p>
    <button class="buy-btn">Hire Now</button>
  </div>
</template>
`));
      controller.close();
    },
  });
  return new Response(body, { headers: HTML });
}

// --- demos/islands-html/rss: server-side fetch + parse a couple of RSS feeds. ---
async function fetchAndParseRSS(url: string) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
    const text = await readTextCapped(res, MAX_UPSTREAM_BYTES);
    const items: { title: string; link: string }[] = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/g;
    let match: RegExpExecArray | null;
    let count = 0;
    while ((match = itemRegex.exec(text)) !== null && count < 3) {
      const itemContent = match[1];
      const titleMatch = itemContent.match(/<title>(.*?)<\/title>/);
      const linkMatch = itemContent.match(/<link>(.*?)<\/link>/);
      if (titleMatch && linkMatch) {
        const title = titleMatch[1].replace(/<!\[CDATA\[(.*?)\]\]>/, "$1");
        items.push({ title, link: linkMatch[1] });
        count++;
      }
    }
    return items;
  } catch (e) {
    logError("Failed to fetch RSS", e, { url });
    return [];
  }
}

async function rssResponse(): Promise<Response> {
  try {
    const [paulItems, aifocusItems] = await Promise.all([
      fetchAndParseRSS("https://paul.kinlan.me/index.xml"),
      fetchAndParseRSS("https://aifoc.us/index.xml"),
    ]);
    let html = '<div class="island-content"><h4>paul.kinlan.me</h4><ul>';
    for (const item of paulItems) html += `<li><a href="${item.link}">${item.title}</a></li>`;
    html += "</ul><h4>aifoc.us</h4><ul>";
    for (const item of aifocusItems) html += `<li><a href="${item.link}">${item.title}</a></li>`;
    html += "</ul></div>";
    return new Response(html, { headers: HTML });
  } catch {
    return new Response('<div class="island-content">Error loading feeds</div>', { headers: HTML });
  }
}

interface GithubEvent {
  type: string;
  repo: { name: string };
  payload: { action?: string };
}

// --- demos/islands-html/github: server-side fetch of recent GitHub activity. ---
async function githubResponse(): Promise<Response> {
  try {
    const res = await fetch("https://api.github.com/users/paulkinlan/events", {
      headers: { "User-Agent": "3d-io-demo-26 (Cloudflare Workers)" },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const events = JSON.parse(await readTextCapped(res, MAX_UPSTREAM_BYTES)) as GithubEvent[];
    let html = '<div class="island-content"><ul>';
    const count = Math.min(events.length, 3);
    for (let i = 0; i < count; i++) {
      const event = events[i];
      let description: string;
      if (event.type === "PushEvent") description = `Pushed to <code>${event.repo.name}</code>`;
      else if (event.type === "IssuesEvent") description = `${event.payload.action} issue on <code>${event.repo.name}</code>`;
      else if (event.type === "WatchEvent") description = `Starred <code>${event.repo.name}</code>`;
      else description = `${event.type.replace("Event", "")} on <code>${event.repo.name}</code>`;
      html += `<li>${description}</li>`;
    }
    html += "</ul></div>";
    return new Response(html, { headers: HTML });
  } catch (err) {
    logError("Failed to fetch GitHub activity", err);
    return new Response('<div class="island-content">Error loading GitHub activity</div>', { headers: HTML });
  }
}

// --- demos/islands-html/projects: a static fragment, delayed 1s. ---
async function projectsResponse(): Promise<Response> {
  await sleep(1000);
  return new Response(`
  <div class="island-content">
    <ul>
      <li><strong>Web MCP</strong> - Model Context Protocol for Web</li>
      <li><strong>HTML in Canvas</strong> - Native rendering</li>
      <li><strong>WebGPU Demos</strong></li>
    </ul>
  </div>
`, { headers: HTML });
}

// --- Files over the 25 MiB static-asset limit, split at build time. ---------

interface LargeAssetManifest {
  /** Size of the original file in bytes. */
  size: number;
  /** Size of every part except (possibly) the last. */
  partSize: number;
  /** URL paths of the parts, in order. */
  parts: string[];
  contentType: string;
  /** Strong ETag: content hash of the original file. */
  etag: string;
}

function isManifest(value: unknown): value is LargeAssetManifest {
  if (typeof value !== "object" || value === null) return false;
  const m = value as Record<string, unknown>;
  return typeof m.size === "number" && m.size > 0 &&
    typeof m.partSize === "number" && m.partSize > 0 &&
    Array.isArray(m.parts) && m.parts.every((p) => typeof p === "string") &&
    m.parts.length === Math.ceil(m.size / m.partSize) &&
    typeof m.contentType === "string" && typeof m.etag === "string";
}

async function loadManifest(request: Request, env: Env, pathname: string): Promise<LargeAssetManifest | null> {
  if (pathname.endsWith("/") || pathname.startsWith(`${LARGE_ASSETS_PREFIX}/`)) return null;
  const res = await env.ASSETS.fetch(new URL(`${LARGE_ASSETS_PREFIX}${pathname}.json`, request.url));
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  const manifest: unknown = await res.json();
  return isManifest(manifest) ? manifest : null;
}

type ByteRange = { start: number; end: number } | "unsatisfiable" | null;

// Parse a single-range `Range: bytes=...` header. Returns null when the header
// is absent, malformed or multi-range (all of which mean "send the whole file").
export function parseRange(header: string | null, size: number): ByteRange {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (start >= size || start > end) return "unsatisfiable";
  return { start, end };
}

// Pass `length` bytes through after discarding the first `skip`. Only used when
// the asset layer answers a part request with the whole part instead of the
// slice that was asked for.
function sliceBytes(skip: number, length: number, label: string): TransformStream<Uint8Array, Uint8Array> {
  let toSkip = skip;
  let remaining = length;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      let bytes = chunk;
      if (toSkip > 0) {
        if (bytes.byteLength <= toSkip) {
          toSkip -= bytes.byteLength;
          return;
        }
        bytes = bytes.subarray(toSkip);
        toSkip = 0;
      }
      if (bytes.byteLength > remaining) bytes = bytes.subarray(0, remaining);
      remaining -= bytes.byteLength;
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      if (remaining === 0) controller.terminate();
    },
    flush() {
      if (remaining > 0) throw new Error(`${label} ended ${remaining} bytes early`);
    },
  });
}

// Write bytes [start, end] (inclusive) of the original file to `writable` by
// piping, in order, the parts that cover it. Each part body is piped straight
// through (no per-chunk JavaScript in the common case), so nothing is buffered
// and CPU time stays flat regardless of file size.
async function pumpParts(
  request: Request,
  env: Env,
  manifest: LargeAssetManifest,
  start: number,
  end: number,
  writable: WritableStream<Uint8Array>,
): Promise<void> {
  const { size, partSize, parts } = manifest;
  const lastPart = Math.floor(end / partSize);
  for (let index = Math.floor(start / partSize); index <= lastPart; index++) {
    const partStart = index * partSize;
    const partLength = Math.min(partSize, size - partStart);
    const from = Math.max(start, partStart) - partStart;
    const to = Math.min(end, partStart + partLength - 1) - partStart;
    const whole = from === 0 && to === partLength - 1;

    // Ask for just the slice we need; cope if the whole part comes back.
    const headers = new Headers();
    if (!whole) headers.set("range", `bytes=${from}-${to}`);
    const res = await env.ASSETS.fetch(new Request(new URL(parts[index], request.url), { headers }));
    const sliced = res.status === 206 &&
      res.headers.get("content-range") === `bytes ${from}-${to}/${partLength}`;
    if (!res.body || !(sliced || res.status === 200)) {
      await res.body?.cancel();
      throw new Error(`part ${parts[index]} responded ${res.status}`);
    }
    const declared = res.headers.get("content-length");
    const expected = sliced ? to - from + 1 : partLength;
    if (declared !== null && Number(declared) !== expected) {
      await res.body.cancel();
      throw new Error(`part ${parts[index]} is ${declared} bytes, expected ${expected}`);
    }

    const body = whole || sliced
      ? res.body
      : res.body.pipeThrough(sliceBytes(from, to - from + 1, `part ${parts[index]}`));
    await body.pipeTo(writable, { preventClose: index < lastPart });
  }
}

function streamParts(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  manifest: LargeAssetManifest,
  start: number,
  end: number,
  pathname: string,
): ReadableStream<Uint8Array> {
  // Workers only send a Content-Length for a streamed body when it goes
  // through a FixedLengthStream (which also rejects a short or long body).
  // Under Node (unit tests) a plain identity stream stands in.
  const { readable, writable } = typeof FixedLengthStream === "function"
    ? new FixedLengthStream(end - start + 1)
    : new TransformStream<Uint8Array, Uint8Array>();
  ctx.waitUntil(
    pumpParts(request, env, manifest, start, end, writable).catch(async (error: unknown) => {
      // A client that seeks or closes the tab aborts the pipe; that is routine
      // for media. Either way, make sure the response ends rather than hangs.
      console.warn(JSON.stringify({
        level: "warn",
        message: "large asset stream ended early",
        pathname,
        error: error instanceof Error ? error.message : String(error),
      }));
      await writable.abort(error).catch(() => {});
    }),
  );
  return readable;
}

function largeAssetResponse(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  manifest: LargeAssetManifest,
  pathname: string,
): Response {
  const headers = new Headers({
    "content-type": manifest.contentType,
    "accept-ranges": "bytes",
    "etag": manifest.etag,
    // Same policy Workers Static Assets applies to the files it serves itself.
    "cache-control": "public, max-age=0, must-revalidate",
  });

  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  }

  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch && ifNoneMatch.split(",").some((tag) => tag.trim().replace(/^W\//, "") === manifest.etag)) {
    return new Response(null, { status: 304, headers });
  }

  // A stale If-Range validator means "ignore Range, send the whole file".
  const ifRange = request.headers.get("if-range");
  const rangeHeader = ifRange && ifRange !== manifest.etag ? null : request.headers.get("range");
  const range = parseRange(rangeHeader, manifest.size);

  if (range === "unsatisfiable") {
    headers.set("content-range", `bytes */${manifest.size}`);
    return new Response(null, { status: 416, headers });
  }

  const start = range ? range.start : 0;
  const end = range ? range.end : manifest.size - 1;
  const length = end - start + 1;
  headers.set("content-length", String(length));
  if (range) headers.set("content-range", `bytes ${start}-${end}/${manifest.size}`);
  const status = range ? 206 : 200;

  if (request.method === "HEAD") return new Response(null, { status, headers });
  return new Response(streamParts(request, env, ctx, manifest, start, end, pathname), { status, headers });
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    try {
      switch (pathname) {
        case "/demos/patching-clock/":
        case "/demos/patching-clock/index.html":
          return await clockResponse(request, env);
        case "/demos/patching-user-data/":
        case "/demos/patching-user-data/index.html":
          return await userDataResponse(request, env);
        case "/demos/islands-html/rss":
          return await rssResponse();
        case "/demos/islands-html/github":
          return await githubResponse();
        case "/demos/islands-html/projects":
          return await projectsResponse();
      }

      // Not a dynamic route, so the request reached the Worker because no
      // static asset matched. Serve it from parts if it was split at build
      // time; otherwise let the asset layer produce its normal 404.
      const manifest = await loadManifest(request, env, pathname);
      if (manifest) return largeAssetResponse(request, env, ctx, manifest, pathname);
      return await env.ASSETS.fetch(request);
    } catch (error) {
      logError("Unhandled error", error, { pathname, method: request.method });
      return new Response("Internal Server Error", { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
