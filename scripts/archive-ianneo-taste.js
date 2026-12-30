const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TASTE_DIR = path.join(ROOT, 'ui', 'ianneo-taste');
const README_PATH = path.join(TASTE_DIR, 'README.md');
const MHTML_DIR = path.join(TASTE_DIR, 'mhtml');
const PREVIEW_DIR = path.join(TASTE_DIR, 'previews');
const ASSETS_DIR = path.join(TASTE_DIR, 'assets');
const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9231;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForDebugger(port, retries = 30) {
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
        once(event, timeoutMs = 20000) {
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

function parseDays() {
  const md = fs.readFileSync(README_PATH, 'utf8');
  const days = [];
  const re = /- \[(Day \d+ [^\]]+)\]\((https:\/\/ianneo\.notion\.site\/[^)]+)\)/g;
  let m;
  while ((m = re.exec(md)) !== null) {
    const num = m[1].match(/Day (\d+)/)[1];
    days.push({ num, title: m[1], slug: `day-${num}`, url: m[2] });
  }
  return days;
}

async function downloadFile(url, destPath) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Referer: 'https://ianneo.notion.site/',
      },
    });
    if (!res.ok) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 500) return false;
    fs.writeFileSync(destPath, buf);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  fs.mkdirSync(MHTML_DIR, { recursive: true });
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  fs.mkdirSync(ASSETS_DIR, { recursive: true });

  const days = parseDays();
  const force = process.argv.includes('--force');
  const userDataDir = path.join(TASTE_DIR, '.chrome-tmp');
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

  const manifest = [];

  try {
    await waitForDebugger(PORT);

    for (const day of days) {
      const mhtmlPath = path.join(MHTML_DIR, `${day.slug}.mhtml`);
      const previewPath = path.join(PREVIEW_DIR, `${day.slug}.png`);
      const dayAssetsDir = path.join(ASSETS_DIR, day.slug);
      fs.mkdirSync(dayAssetsDir, { recursive: true });

      const existingImgs = fs.readdirSync(dayAssetsDir).filter((f) => /\.(png|jpe?g|webp|gif|avif)$/i.test(f));
      if (!force && fs.existsSync(mhtmlPath) && fs.existsSync(previewPath) && existingImgs.length > 0) {
        console.log(`[SKIP] ${day.title} (${existingImgs.length} imgs)`);
        manifest.push({ ...day, images: existingImgs.map((f) => `assets/${day.slug}/${f}`), links: [] });
        continue;
      }

      console.log(`[FETCH] ${day.title} -> ${day.url}`);
      let tab = null;
      let client = null;
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' });
        tab = await res.json();
        client = await cdpClient(tab.webSocketDebuggerUrl);
        await client.send('Page.enable');
        await client.send('Runtime.enable');

        const loadPromise = client.once('Page.loadEventFired', 25000);
        await client.send('Page.navigate', { url: day.url });
        await loadPromise;
        await sleep(3500);

        // Scroll through the Notion page to trigger lazy loading
        await client.send('Runtime.evaluate', {
          awaitPromise: true,
          expression: `(async () => {
            const scroller = document.querySelector('.notion-scroller.vertical') || document.scrollingElement;
            for (let i = 0; i < 20; i++) {
              scroller.scrollTop += 700;
              await new Promise(r => setTimeout(r, 250));
            }
            scroller.scrollTop = 0;
            await new Promise(r => setTimeout(r, 1000));
          })()`,
        });

        // Capture preview screenshot
        const shot = await client.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(previewPath, Buffer.from(shot.data, 'base64'));

        // Capture MHTML
        const snap = await client.send('Page.captureSnapshot', { format: 'mhtml' });
        fs.writeFileSync(mhtmlPath, snap.data, 'utf8');

        // Extract images and external links
        const evalRes = await client.send('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => {
            const imgs = Array.from(document.querySelectorAll('img'))
              .map(img => img.currentSrc || img.src)
              .filter(src => src && src.startsWith('http') && !src.includes('notion-emojis') && !src.includes('data:image'));
            const links = Array.from(document.querySelectorAll('a[href]'))
              .map(a => a.href)
              .filter(h => h && h.startsWith('http') && !h.includes('notion.site') && !h.includes('notion.so') && !h.includes('ianneo.xyz'));
            return { imgs: [...new Set(imgs)], links: [...new Set(links)] };
          })()`,
        });

        const { imgs = [], links = [] } = evalRes.result.value || {};
        const savedImgs = [];
        let idx = 1;
        for (const imgUrl of imgs) {
          let ext = '.jpg';
          if (/\.png/i.test(imgUrl)) ext = '.png';
          else if (/\.webp/i.test(imgUrl)) ext = '.webp';
          else if (/\.gif/i.test(imgUrl)) ext = '.gif';
          else if (/\.avif/i.test(imgUrl)) ext = '.avif';
          const fname = `${String(idx).padStart(2, '0')}${ext}`;
          const ok = await downloadFile(imgUrl, path.join(dayAssetsDir, fname));
          if (ok) {
            savedImgs.push(`assets/${day.slug}/${fname}`);
            idx++;
          }
        }

        console.log(`  [OK] ${day.slug}: mhtml + png + ${savedImgs.length} imgs, ${links.length} links`);
        manifest.push({ ...day, images: savedImgs, links });
      } catch (err) {
        console.error(`  [ERR] ${day.title}: ${err.message}`);
        manifest.push({ ...day, images: [], links: [], error: err.message });
      } finally {
        if (client) client.close();
        if (tab && tab.id) {
          await fetch(`http://127.0.0.1:${PORT}/json/close/${tab.id}`).catch(() => {});
        }
      }
    }

    fs.writeFileSync(path.join(TASTE_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    generateHtml(manifest);
    console.log('ALL DONE! Updated ui/ianneo-taste/index.html');
  } finally {
    chrome.kill();
    await sleep(500);
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

function generateHtml(manifest) {
  const navLinks = manifest
    .map((d) => `<a class="pill" href="#${d.slug}">${d.slug.toUpperCase()} (${d.images.length})</a>`)
    .join('\n      ');

  const sections = manifest
    .map((d) => {
      const linkHtml =
        d.links && d.links.length
          ? `<h3>外链 (${d.links.length})</h3><ul>${d.links
              .map((u) => `<li><a href="${u}" target="_blank">${u}</a></li>`)
              .join('')}</ul>`
          : '';
      const imgHtml =
        d.images && d.images.length
          ? `<div class="grid">${d.images
              .map((src) => `<a href="./${src}" target="_blank"><img src="./${src}" loading="lazy" /></a>`)
              .join('')}</div>`
          : `<p class="muted">本页主要为视频素材，请打开本地离线归档查看：<a href="./mhtml/${d.slug}.mhtml">${d.slug}.mhtml</a></p>
             <div class="grid"><a href="./previews/${d.slug}.png" target="_blank"><img src="./previews/${d.slug}.png" loading="lazy" /></a></div>`;

      return `  <section id="${d.slug}">
    <div class="sec-head">
      <h2>${d.title}</h2>
      <div class="actions">
        <a class="btn" href="./mhtml/${d.slug}.mhtml">离线 MHTML</a>
        <a class="btn" href="./previews/${d.slug}.png" target="_blank">页面截图</a>
        <a class="btn" href="${d.url}" target="_blank">Notion 原页</a>
      </div>
    </div>
    ${linkHtml}
    ${imgHtml}
  </section>`;
    })
    .join('\n\n');

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>审美开眼 &amp; @ianneo_ai 本地离线素材库</title>
<style>
  :root { --bg: #0f1115; --card: #171a21; --border: #262b36; --text: #e8ecf1; --muted: #98a2b3; --accent: #7c9cff; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background: var(--bg); color: var(--text); line-height: 1.6; }
  header { padding: 28px 24px 18px; max-width: 1200px; margin: 0 auto; border-bottom: 1px solid var(--border); }
  h1 { margin: 0 0 8px; font-size: 26px; }
  .sub, .muted { color: var(--muted); font-size: 14px; }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  nav { max-width: 1200px; margin: 16px auto 0; padding: 0 24px; display: flex; flex-wrap: wrap; gap: 8px; }
  .pill { padding: 4px 10px; border-radius: 999px; background: var(--card); border: 1px solid var(--border); font-size: 12px; color: var(--text); }
  .pill:hover { border-color: var(--accent); text-decoration: none; }
  main { max-width: 1200px; margin: 0 auto; padding: 20px 24px 48px; }
  section { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 20px; margin-bottom: 20px; }
  .sec-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 12px; }
  h2 { margin: 0; font-size: 20px; }
  h3 { margin: 10px 0 6px; font-size: 14px; color: var(--muted); }
  .actions { display: flex; gap: 8px; }
  .btn { padding: 4px 10px; border-radius: 6px; background: #232a3a; color: #dbe4ff; font-size: 12px; }
  .btn:hover { background: #2e374d; text-decoration: none; }
  ul { margin: 4px 0 12px; padding-left: 20px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; margin-top: 10px; }
  .grid img { width: 100%; height: 170px; object-fit: cover; border-radius: 8px; border: 1px solid var(--border); background: #0b0d12; display: block; }
</style>
</head>
<body>
<header>
  <h1>审美开眼 &amp; @ianneo_ai 本地离线素材库</h1>
  <p class="sub">所有图片与 MHTML 均已下载到本地，离线直接打开即可完整浏览。</p>
</header>
<nav>
  <a class="pill" href="#x-profile">X 汇总</a>
  ${navLinks}
</nav>
<main>
  <section id="x-profile">
    <h2>X (@ianneo_ai) 主页与汇总链接</h2>
    <ul>
      <li>X 主页：<a href="https://x.com/ianneo_ai" target="_blank">https://x.com/ianneo_ai</a></li>
      <li>个人网站：<a href="https://www.ianneo.xyz/" target="_blank">https://www.ianneo.xyz/</a> · 案例合集：<a href="https://ianneo.xyz/showcase" target="_blank">ianneo.xyz/showcase</a></li>
      <li>Design Engineer Notes：<a href="https://denotes.dev/" target="_blank">https://denotes.dev/</a></li>
      <li>设计资源站：<a href="https://topinspo.design/" target="_blank">https://topinspo.design/</a>（Design Systems：<a href="https://topinspo.design/systems" target="_blank">topinspo.design/systems</a>）</li>
      <li>伊恩日刊：<a href="https://iandaily.xyz/" target="_blank">https://iandaily.xyz/</a> · 审美开眼：<a href="https://ianneo.notion.site/taste" target="_blank">ianneo.notion.site/taste</a></li>
      <li>字体推荐：<a href="https://fontsinuse.com/" target="_blank">fontsinuse.com</a> · <a href="https://typewolf.com/" target="_blank">typewolf.com</a> · <a href="https://fontshare.com/" target="_blank">fontshare.com</a></li>
    </ul>
  </section>

${sections}
</main>
</body>
</html>
`;
  fs.writeFileSync(path.join(TASTE_DIR, 'index.html'), html, 'utf8');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
