import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createServer as createViteServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

// Flags every automated Chrome launch must carry:
// - an isolated, throwaway profile, so the user's real profile is never opened;
// - --use-mock-keychain / --password-store=basic, so macOS never prompts for the
//   login keychain password;
// - --mute-audio, so nothing plays out loud.
export function chromeArgs(profileDir, url) {
  return [
    '--headless',
    '--disable-gpu',
    '--mute-audio',
    '--use-mock-keychain',
    '--password-store=basic',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${profileDir}`,
    url,
  ];
}

async function bake() {
  let chrome;
  let profileDir;
  const stopChrome = () => {
    chrome?.kill();
    if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  process.on('exit', stopChrome);

  const vite = await createViteServer({
    root: rootDir,
    server: { port: 5199 },
  });
  await vite.listen();

  // Create a receiver server to get the baked base64 PNGs
  const receiver = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(200);
      res.end();
      return;
    }

    if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const data = JSON.parse(body);
          for (const [relPath, dataUrl] of Object.entries(data)) {
            const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
            const target = path.join(rootDir, 'public', relPath);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, Buffer.from(base64, 'base64'));
            console.log(`Saved ${target} (${fs.statSync(target).size} bytes)`);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          console.log('All textures baked successfully!');
          setTimeout(async () => {
            receiver.close();
            await vite.close();
            process.exit(0);
          }, 500);
        } catch (e) {
          console.error(e);
          res.writeHead(500);
          res.end(e.message);
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  receiver.listen(5200, () => {
    console.log('Receiver listening on port 5200');
    // Launch headless chrome to open http://localhost:5199/scripts/bake.html
    const chromePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const url = 'http://localhost:5199/scripts/bake.html';
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bake-textures-chrome-'));
    chrome = spawn(chromePath, chromeArgs(profileDir, url), { stdio: 'ignore' });
    chrome.on('error', (err) => {
      console.error('Chrome launch error:', err);
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  bake().catch(console.error);
}
