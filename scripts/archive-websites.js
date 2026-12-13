const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SKILLS_JSON = path.join(ROOT, 'skills.json');
const SNAPSHOTS_DIR = path.join(ROOT, 'snapshots');
const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9229;

function slugify(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForDebugger(port, retries = 20) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return true;
    } catch {}
    await sleep(300);
  }
  throw new Error('Chrome debugger did not start in time');
}

function cdpClient(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    const listeners = new Map();

    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          return new Promise((res, rej) => {
            const msgId = ++id;
            pending.set(msgId, { res, rej });
            ws.send(JSON.stringify({ id: msgId, method, params }));
          });
        },
        once(event, timeoutMs = 15000) {
          return new Promise((res) => {
            const timer = setTimeout(() => {
              listeners.delete(event);
              res(null);
            }, timeoutMs);
            listeners.set(event, (data) => {
              clearTimeout(timer);
              res(data);
            });
          });
        },
        close() {
          ws.close();
        },
      });
    });

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      } else if (msg.method && listeners.has(msg.method)) {
        const fn = listeners.get(msg.method);
        listeners.delete(msg.method);
        fn(msg.params);
      }
    });

    ws.addEventListener('error', reject);
  });
}

async function main() {
  fs.mkdirSync(SNAPSHOTS_DIR, { recursive: true });
  const data = JSON.parse(fs.readFileSync(SKILLS_JSON, 'utf8'));
  const sites = [];
  for (const cat of data.categories) {
    for (const item of cat.items) {
      if (item.type === 'website' && item.url) {
        sites.push({ category: cat.id, name: item.name, url: item.url, description: item.description });
      }
    }
  }

  const force = process.argv.includes('--force');
  const userDataDir = path.join(SNAPSHOTS_DIR, '.chrome-tmp');
  fs.mkdirSync(userDataDir, { recursive: true });

  const chrome = spawn(
    CHROME_PATH,
    [
      '--headless=new',
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${userDataDir}`,
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1440,900',
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  try {
    await waitForDebugger(PORT);
    const results = [];

    for (const site of sites) {
      const slug = slugify(site.name);
      const pngPath = path.join(SNAPSHOTS_DIR, `${slug}.png`);
      const mhtmlPath = path.join(SNAPSHOTS_DIR, `${slug}.mhtml`);

      if (!force && fs.existsSync(pngPath) && fs.existsSync(mhtmlPath)) {
        console.log(`[SKIP] ${site.name}`);
        results.push({ ...site, slug, ok: true });
        continue;
      }

      console.log(`[ARCHIVE] ${site.name} -> ${site.url}`);
      let tab = null;
      let client = null;
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' });
        tab = await res.json();
        client = await cdpClient(tab.webSocketDebuggerUrl);
        await client.send('Page.enable');
        const loadPromise = client.once('Page.loadEventFired', 15000);
        await client.send('Page.navigate', { url: site.url });
        await loadPromise;
        await sleep(2000);

        const shot = await client.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(pngPath, Buffer.from(shot.data, 'base64'));

        const snap = await client.send('Page.captureSnapshot', { format: 'mhtml' });
        fs.writeFileSync(mhtmlPath, snap.data, 'utf8');

        console.log(`  [OK] Saved ${slug}.png & ${slug}.mhtml`);
        results.push({ ...site, slug, ok: true });
      } catch (err) {
        console.error(`  [ERR] ${site.name}: ${err.message}`);
        results.push({ ...site, slug, ok: false, error: err.message });
      } finally {
        if (client) client.close();
        if (tab && tab.id) {
          await fetch(`http://127.0.0.1:${PORT}/json/close/${tab.id}`).catch(() => {});
        }
      }
    }

    // Generate snapshots/README.md
    const lines = [
      '# 网页快照与截图预览 (`snapshots/`)',
      '',
      '为防止收藏的网站失效，本目录保存了 `skills.json` 中所有网页资源的 `.mhtml` 离线归档与 `.png` 首屏截图。',
      '',
    ];
    for (const r of results) {
      lines.push(`## ${r.name}`);
      lines.push(`- 原网址：${r.url}`);
      if (r.ok) {
        lines.push(`- 离线归档：[${r.slug}.mhtml](./${r.slug}.mhtml)`);
        lines.push('');
        lines.push(`![${r.name}](./${r.slug}.png)`);
      } else {
        lines.push(`- 状态：归档失败（${r.error}）`);
      }
      lines.push('');
    }
    fs.writeFileSync(path.join(SNAPSHOTS_DIR, 'README.md'), lines.join('\n'), 'utf8');
    console.log('Done! Generated snapshots/README.md');
  } finally {
    chrome.kill();
    await sleep(500);
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
