# Childhood Bedroom 3D Demo

An interactive, fully procedural 3D scene of a childhood bedroom rendered with Three.js. The room features a corner desk with a glowing CRT monitor, a bed, bookshelf, side table, wall posters, and warm isometric lighting -- all built without external models or textures.

## Features

- **Interactive HTML Textures** -- fully functional iframe web applications mapped onto the 3D CRT monitor screen (play Flopity Gull, view slide decks, browse sites inside the 3D scene)
- **Procedural & Static geometry** -- objects (desk, chair, bed, bookshelf, CRT monitor, lamps, posters) are carefully constructed and pieced together in code
- **Canvas & Image textures** -- custom textures generated procedurally at runtime via the Canvas API with seamless fallbacks to static images
- **Animated CRT glow & Lights** -- the monitor screen flickers with a subtle emissive pulse and system lights blink dynamically
- **Isometric camera** -- orthographic projection with constrained orbit controls
- **Shadows and fog** -- PCF soft shadow maps and distance fog for depth
- **Responsive** -- adapts to any viewport size

## Tech stack

- [Three.js](https://threejs.org/) (experimental dev build, vendored in `vendor/three/`)
- [Vite](https://vitejs.dev/) v8 (dev server and build)
- [Cloudflare Workers](https://developers.cloudflare.com/workers/) with Static Assets (hosting)
- ESLint v10, TypeScript (type-checks the Worker)

## Getting started

Requires Node.js 22.19 or newer.

```bash
npm install
npm run dev
```

Open `http://localhost:5173`.

## Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | Start the Node + Vite dev server (`server.js`) with hot reload |
| `npm run build` | Production build to `dist/`, then split files over 25 MiB for Cloudflare |
| `npm run preview` | Serve the existing `dist/` through the real Worker locally (`wrangler dev`) |
| `npm start` | `build` + `preview` |
| `npm run deploy:dry-run` | Build and validate the Cloudflare bundle without uploading anything |
| `npm run deploy` | Build and deploy to Cloudflare Workers |
| `npm run lint` | Run ESLint |
| `npm run typecheck` | Generate Worker types (`wrangler types`) and type-check `worker/` |
| `npm test` | Run the Node test suite |

## Deployment (Cloudflare Workers)

The site is hosted on [Cloudflare Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/),
configured in [`wrangler.jsonc`](./wrangler.jsonc). With `workers_dev` enabled it
is served from `https://3d-io-demo-26.<your-subdomain>.workers.dev`.

```bash
npx wrangler login        # once
npm run deploy:dry-run    # optional: validate first
npm run deploy
```

How it fits together:

- **Static files** — everything in `dist/` is served directly by Cloudflare
  without running any code.
- **Dynamic demo routes** — [`worker/index.ts`](./worker/index.ts) answers the
  streaming / fetch-backed demos (`/demos/patching-clock/`,
  `/demos/patching-user-data/`, `/demos/islands-html/{rss,github,projects}`).
  These are the same handlers the dev server runs from `demos/*/`; if you change
  one, change the other. The routes are listed in `assets.run_worker_first`.
- **Files over 25 MiB** — Cloudflare rejects any single static asset over
  25 MiB, and two of the `shanghai-io-connect` videos are bigger (40 MiB and
  57 MiB). `npm run build` runs
  [`scripts/split-large-assets.js`](./scripts/split-large-assets.js), which
  replaces each oversized file in `dist/` with byte-exact 16 MiB parts and a
  manifest under `dist/_large-assets/`. The Worker stitches the parts back
  together at the original URL (with `Range` support, so video seeking works).
  Nothing is re-encoded, and the source files in `demos/` are untouched. A new
  oversized file needs no extra work.

Because the split files only exist behind the Worker, use `npm run preview`
(not `vite preview`) to check a production build locally.

> **Local preview and `compatibility_date`.** `wrangler.jsonc` pins
> `compatibility_date` to `2026-11-29`, which is newer than the `workerd` runtime
> bundled with the currently installed Wrangler supports. Cloudflare accepts it
> on deploy, but local `wrangler dev` refuses to start, so `npm run preview`
> passes `--compatibility-date 2026-11-11`. Drop that flag once Wrangler is
> upgraded past the configured date.

## Controls

- **Scroll** to zoom
- **Drag** to orbit
- **Shift+drag** to pan

## Project structure

```text
index.html              Entry point for the 3D scene
src/
  main.js               Scene setup, animation loop, and main orchestrator
  style.css             HUD overlay and layout styles
  models/               3D model builder components (desk, bed, shelf, etc.)
  textures/             Texture registry and procedural Canvas generators
  lib/                  Utility functions and wrappers
worker/
  index.ts              Cloudflare Worker: dynamic demo routes + large-file reassembly
server.js               Node dev server (Vite middleware + dynamic demo routes)
scripts/                Build and tooling scripts (texture baking, large-asset splitting)
demos/                  Internal iframe HTML apps for the 3D computer monitor
  browser/              Chrome-like browser clone
  flappy-bird/          Flopity Gull clone
  slide-deck/           Markdown-based slide presentation framework
  new-tab/              New Tab page clone
public/                 Static assets
  textures/             Static texture images (wood, fabric, posters, etc.)
designs/                Visual direction, moodboards, and reference material
```

## License

Apache License 2.0. See [LICENSE](./LICENSE).
