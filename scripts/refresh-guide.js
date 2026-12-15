'use strict';
// node scripts/refresh-guide.js — 只刷新本机导览，不运行收藏或同步脚本。
const fs = require('node:fs');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const root = path.dirname(__dirname);
const guide = '从这里开始.html';
const abs = file => path.join(root, file);
const check = (ok, why) => { if (!ok) throw Error(why); };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const esc = s => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  .replaceAll('"','&quot;').replaceAll("'",'&#39;');
const unesc = s => s.replaceAll('&#39;',"'").replaceAll('&quot;','"').replaceAll('&gt;','>')
  .replaceAll('&lt;','<').replaceAll('&amp;','&');
const url = p => './' + p.split('/').map(x => encodeURIComponent(x).replaceAll("'",'%27')).join('/');
const valid = s => typeof s === 'string' && s.trim() && !/[\x00-\x1f\x7f]/.test(s);
const segment = s => valid(s) && !/[\\/:]/.test(s) && !/[. ]$/.test(s) && s.toLowerCase() !== '.git';
function read(file) {
  const stat = fs.lstatSync(abs(file));
  check(stat.isFile() && !stat.isSymbolicLink(), '无法读取常规文件 ' + file);
  return fs.readFileSync(abs(file));
}
const text = raw => new TextDecoder('utf-8',{fatal:true}).decode(raw);

// 导览的一行就是一条记录。人工条目暂缺时只保留描述和匹配信息，不产生死链接。
function render(r) {
  const meta = ['view','cat','kind','keys','pin','sum','away','auto'].filter(k => r[k])
    .map(k => ` data-${k}="${esc(r[k])}"`).join('');
  const name = r.file ? `<a href="${url(r.file)}">${esc(r.name)}</a>` : `<b>${esc(r.name)}</b>`;
  const archive = r.archive ? `<a href="${url(r.archive)}" class="archive">归档</a>` : '';
  const note = r.desc ? `<span>${esc(r.desc)}</span>` : '';
  return `<li${meta}${r.away?' hidden':''}>${name}${archive}${note}</li>`;
}
function parse(line) {
  const attrs = [...line.split('>')[0].matchAll(/ data-(\w+)="([^"]*)"/g)];
  const r = Object.fromEntries(attrs.map(([,k,v]) => [k,unesc(v)]));
  const files = [...line.matchAll(/<a href="\.\/([^"]+)"/g)].map(m=>decodeURIComponent(m[1]));
  [r.file,r.archive] = files;
  r.name = unesc(line.match(/<(?:a href="[^"]+"|b)>([^<]+)/)?.[1] || '');
  r.desc = unesc(line.match(/<span>([^<]+)<\/span>/)?.[1] || '');
  check(['skill','extra','index','manage','ref'].includes(r.view) && r.kind && r.cat && r.name &&
    render(r) === line && (r.file || r.away || r.view==='index'), '无法识别导览条目');
  return r;
}

function refresh() {
  const original = read(guide), json = read('skills.json');
  let html = text(original).replace(/\r\n/g,'\n');
  const script = html.match(/<script>([\s\S]+?)<\/script>/)?.[1];
  check(html.startsWith('<!doctype html>\n<!-- skill-guide:v1 -->') && html.trimEnd().endsWith('</html>') &&
    script && html.includes("script-src 'sha256-"+createHash('sha256').update(script).digest('base64')+"'") &&
    html.includes('<ul id="items"><!-- refresh:items -->') && html.includes('<!-- /refresh:items --></ul>') && html.includes('id="guide"'), '不认识的导览版本或脚本已改变');
  function block(key, value) {
    const start = `<!-- refresh:${key} -->`, end = `<!-- /refresh:${key} -->`;
    const a = html.indexOf(start), b = html.indexOf(end);
    check(a>=0 && b>a && a===html.lastIndexOf(start) && b===html.lastIndexOf(end), '导览标记异常 '+key);
    if (value===undefined) return html.slice(a+start.length,b);
    html = html.slice(0,a+start.length) + value + html.slice(b);
  }
  const saved = block('items').trim().split('\n').map(parse).filter(r=>!r.auto);
  const order = ['screen','movie','pen','image','edit','puzzle'];
  const pins = order.map(icon=>saved.find(r=>r.pin===icon));
  check(pins.every(r=>r?.view==='skill') && saved.filter(r=>r.pin).length===6, '快捷入口格式不完整');

  const {categories} = JSON.parse(text(json));
  check(Array.isArray(categories) && categories.length, 'skills.json 缺少分类');
  const ids = new Set(), names = new Set(), items = [];
  for (const {id,items:list} of categories) {
    check(segment(id) && !ids.has(id) && Array.isArray(list), '分类格式错误或重复');
    ids.add(id);
    for (const {name,type,url:link,repo} of list) {
      check(valid(name) && !names.has(name.toLowerCase()), '名称为空或重复');
      names.add(name.toLowerCase());
      if (type==='local') {
        check(valid(link) && link.replace(/^\.\//,'').split('/').every(segment) && /\/SKILL\.md$/i.test(link), '本地路径异常');
      } else if (type==='github') {
        check(segment(name) && valid(repo) && /^[^/\\]+\/[^/\\]+$/.test(repo), '仓库条目异常');
      } else check(type==='website' && valid(link) && /^https?:$/.test(new URL(link).protocol), '网站条目异常');
      items.push({name,id,type,link});
    }
  }
  check(items.length,'清单为空');
  const group = type => items.filter(t=>t.type===type);
  const repos = group('github'), locals = group('local'), sites = group('website');

  // 只枚举本机分类、脚本和快照。跳过链接、联接点、版本库和依赖缓存。
  const files = new Set(), dirs = new Set(), git = new Set(), hashes = new Map();
  const skip = new Set(['node_modules','.git','.svn','.hg','.venv','__pycache__','.cache','.next','.chrome-tmp','.ssh','.aws']);
  function scan(dir='') {
    for (const item of fs.readdirSync(abs(dir),{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:1)) {
      const name = item.name, p = dir + name;
      if (item.isSymbolicLink()) continue;
      if (name==='.git' && dir && (item.isDirectory() || item.isFile())) git.add(dir);
      if (skip.has(name.toLowerCase()) || !segment(name)) continue;
      if (item.isDirectory()) {
        if ((!dir && name.startsWith('.')) || dir==='snapshots/' || dir==='scripts/') continue;
        const st = fs.lstatSync(abs(p));
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        dirs.add(p+'/');
        scan(p+'/');
      } else if (item.isFile()) {
        files.add(p);
        if (dir && dir!=='snapshots/' && dir!=='scripts/' && /^skill\.md$/i.test(name)) hashes.set(p,sha(read(p)));
      }
    }
  }
  scan();
  const exists = p => files.has(p) || dirs.has(p);
  const skills = [...hashes.keys()], rows = [], used = new Set();
  const unique = list => list.length===1 ? list[0] : undefined;
  const tail = p => p.slice(p.indexOf('/')+1);
  const reserved = new Set(saved.map(r=>r.file||r.away).filter(exists));
  const resources = [...files,...dirs].filter(p=>p.includes('/') && !p.startsWith('snapshots/') && !p.startsWith('scripts/'));
  function reference(old) {
    if (exists(old)) return old;
    if (!old.includes('/') || old.startsWith('snapshots/') || old.startsWith('scripts/')) return;
    return unique(resources.filter(p=>tail(p)===tail(old) && !reserved.has(p) && !used.has(p)));
  }
  function locate(old, sum) {
    if (exists(old)) return old;
    const free = skills.filter(p=>!used.has(p) && !reserved.has(p));
    return (sum && unique(saved.filter(r=>r.sum===sum)) && unique(free.filter(p=>hashes.get(p)===sum))) ||
      unique(free.filter(p=>tail(p)===tail(old)));
  }
  const roots = [...dirs].filter(p=>p.split('/').length===2 && !['scripts/','snapshots/'].includes(p));
  const projects = [...dirs].filter(p=>p.split('/').length===3);
  for (const repo of repos) {
    repo.expected = repo.id+'/'+repo.name+'/';
    repo.paths = projects.filter(p=>p.split('/')[1]===repo.name);
  }
  const found = repos.filter(r=>r.paths.length);
  const matches = found.filter(r=>git.has(r.expected));
  const moved = found.filter(r=>!r.paths.includes(r.expected));
  const missing = repos.filter(r=>!r.paths.length);
  const slug = n => n.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g,'-').replace(/^-+|-+$/g,'');
  const web = new Map();
  for (const p of files) {
    const m = p.match(/^snapshots\/([^/]+)\.(png|mhtml)$/i);
    if (!m || !fs.lstatSync(abs(p)).size) continue;
    const entry = web.get(m[1]) || {slug:m[1]};
    entry[m[2].toLowerCase()] = p;
    web.set(m[1],entry);
  }
  for (const w of web.values()) {
    w.site = unique(sites.filter(s=>slug(s.name)===w.slug));
    if (w.png && w.mhtml) w.sum = sha(sha(read(w.png))+sha(read(w.mhtml)));
  }
  const unlinked = [
    ...missing, ...locals.filter(t=>!hashes.has(t.link.replace(/^\.\//,''))),
    ...sites.filter(t=>web.get(slug(t.name))?.site!==t)
  ];
  function add(r) {
    if (r.file) { check(exists(r.file) && !used.has(r.file),'条目路径重复或失效'); used.add(r.file); }
    if (r.archive) { check(exists(r.archive),'归档路径失效'); used.add(r.archive); }
    rows.push(r);
  }
  for (const r of saved) {
    const old = r.file || r.away;
    if (r.view==='index') {
      const name = r.name.split(' · ').at(-1);
      const visible = unlinked.some(t=>t.name===name);
      r.away = visible ? '' : name;
    } else {
      const isSkill = ['skill','extra'].includes(r.view);
      const w = old.match(/^snapshots\/(.+)\.png$/)?.[1];
      let file = isSkill ? locate(old,r.sum) : reference(old);
      if (w) {
        const entry = web.get(w);
        file = entry?.sum && r.sum===entry.sum ? entry.png : undefined;
        r.archive = file && entry.mhtml;
      }
      if (isSkill && file) r.sum=hashes.get(file);
      r.away = file ? '' : old;
      r.file = file;
    }
    add(r);
  }
  const auto = (view,cat,kind,name,file,desc='',keys='',archive='') =>
    add({view,cat,kind,name,file,desc,keys,archive,auto:'1'});
  for (const p of skills) {
    if (used.has(p)) continue;
    const extra = /\/(?:\.[^/]+|tests?|fixtures?|examples?|prototypes|registry)\//i.test(p);
    const local = locals.find(t=>t.link.replace(/^\.\//,'')===p);
    const label = local?.name || p.split('/').at(-2);
    auto(extra?'extra':'skill',extra?'其他路径':'新增技能',extra?'附加路径':p.split('/').length>3?'合集子技能':'本地技能',
      label,p,'',local?.id||'');
  }
  for (const t of unlinked) {
    if (!rows.some(r=>r.view==='index' && !r.away && r.name.split(' · ').at(-1)===t.name))
      auto('index',t.id,t.type==='website'?'未见快照':t.type==='local'?'路径缺失':'本机未找到',t.name,'','在 skills.json 中查看原记录。',t.type);
  }
  for (const r of found) for (const d of r.paths)
    if (!skills.some(p=>p.startsWith(d)) && !used.has(d)) auto('ref','仓库目录','无技能说明',r.name,d,'目录内未找到 SKILL.md。',r.id);
  for (const w of web.values()) {
    if (used.has(w.png)) continue;
    auto('ref','待核验',w.sum?'待核验':w.png?'仅有截图':'仅有归档',w.site?.name||w.slug,
      w.png||w.mhtml,'请先核对本地快照内容。','网站 网页 快照 截图 归档',w.png && w.mhtml);
  }
  for (const p of files) {
    if (used.has(p)) continue;
    if (/^custom\/prompts\/.+\.md$/i.test(p)) auto('ref','提示与模板','提示词',path.basename(p),p);
    if (/^design\/references\/.+\.(png|jpe?g|webp)$/i.test(p)) auto('ref','素材','参考图',path.basename(p),p);
    if (/^[^/]+\/[^/]+\/(?:pdf|downloads)\/[^/]+\.(pdf|zip)$/i.test(p)) auto('ref',/\.pdf$/i.test(p)?'教程':'压缩包',path.extname(p).slice(1).toUpperCase(),path.basename(p),p);
  }

  const live = rows.filter(r=>!r.away);
  const count = view => live.filter(r=>r.view===view).length;
  const total = skills.length, main = count('skill'), extra = count('extra');
  check(main+extra===total && skills.every(p=>used.has(p)), '技能计数不符');
  const webCount = kind=>live.filter(r=>r.kind===kind).length;
  const ok=webCount('网页快照'), bad=webCount('归档异常'), pending=web.size-ok-bad;
  const webInfo=`本机有 ${web.size} 组网页文件，${ok} 组有内容，${bad} 组异常`+(pending?'，'+pending+' 组待核验或不完整。':'。');
  block('ref',webInfo+(bad?`<button data-filter="异常归档">看 ${bad} 组异常</button>`:''));
  block('items','\n'+rows.map(render).join('\n')+'\n');
  const link = (p,label) => exists(p) ? `<a href="${url(p)}">${esc(label)}</a>` : esc(label);
  const icon = id => `<svg aria-hidden="true"><use href="#${id}"/></svg>`;
  block('fast','\n'+pins.map(r=>{
    const id = (r.file||r.away).split('/').at(-2);
    const body = `<span class="art">${icon(r.pin)}</span><span><strong>${esc(r.name)}</strong><small>${r.file?'':'本机缺少 · '}${esc(id)}</small></span>`;
    return r.file ? `<a class="short" href="${url(r.file)}" title="${esc(r.file)}">${body}${icon('arrow')}</a>`
      : `<span class="short" aria-disabled="true">${body}</span>`;
  }).join('\n')+'\n');

  const titles = new Map(Object.entries({custom:'自研技能和提示词',design:'海报、原型与参考图',frontend:'网页与界面',ae:'动效、资料和行业原型',writing:'长文、改稿与研究'}));
  function mapRow(d,label,desc) {
    return `<div class="map">${link(d,d)}<b>${esc(label)}</b><span>${desc}</span></div>`;
  }
  const map = [];
  for (const name of new Set([...titles.keys(),...roots.map(p=>p.slice(0,-1))])) {
    const d=name+'/';
    if (!dirs.has(d)) continue;
    const entries = live.filter(r=>r.view==='skill' && r.file.startsWith(d));
    const notes=[];
    for (const r of found) for (const folder of r.paths.filter(p=>p.startsWith(d))) {
      const candidates = entries.filter(e=>e.file.startsWith(folder));
      const preferred = candidates.find(e=>e.kind==='合集主入口') || unique(candidates);
      const sub = dirs.has(folder+'skills/') ? folder+'skills/' : folder;
      notes.push(esc(r.id)+' → '+link(preferred?.file||folder,r.name)+(candidates.length>1?link(sub,'（'+candidates.length+'）'):''));
    }
    if (d==='custom/' && dirs.has(d+'prompts/')) notes.push(link(d+'prompts/','思考提示词'));
    if (d==='design/' && dirs.has(d+'references/')) notes.push(link(d+'references/','参考图'));
    if (entries.length || notes.length || titles.has(name) || skills.some(p=>p.startsWith(d)))
      map.push(mapRow(d,titles.get(name)||'本地收藏',entries.length+' 个入口'+(notes.length?' · '+notes.join('，'):'')));
  }
  if (dirs.has('snapshots/')) map.push(mapRow('snapshots/','网页快照',link('snapshots/README.md','快照清单')+' · '+webInfo));
  map.push(mapRow('scripts/','刷新、同步与归档',[...files].filter(p=>/^scripts\/.*\.(js|ps1)$/.test(p)).length+' 个管理脚本，不计入技能。'));
  block('map','\n'+map.join('\n')+'\n');
  const other = found.length - moved.length - matches.length;
  const hidden = skills.filter(p=>p.includes('/.')).length;
  const missingLinks = count('index');
  block('summary',`
<section class="paper">
<h2>清单 ${items.length} 条，本机找到 ${found.length} 个仓库</h2>
<p>${link('skills.json','skills.json')} 收录 ${locals.length} 个本地条目、${sites.length} 个网站和 ${repos.length} 个第三方仓库。按项目名核对，${matches.length} 个仓库位置吻合，${moved.length} 个放在别处。${other?'另有 '+other+' 个仅见同名目录，未见 .git。':''}</p>
<p><b>同步前先搜项目名。</b>同步脚本只查「分类 ID / 项目名」下的 .git。${moved.length?'全量同步可能另建一份，例如 '+link(moved[0].paths[0],moved[0].paths[0])+' 会被当作缺少 '+esc(moved[0].expected)+'。':''}</p>
<p>第三方仓库分类 ID 有 ${esc([...new Set(repos.map(r=>r.id))].join('、')||'（无）')}。${missing.length?'本机没找到的仓库如下。':''}</p>
<div class="missing">${esc(missing.map(r=>r.name).join(' · '))}</div>
${missingLinks?'<button class="switch" data-page="index">查看 '+missingLinks+' 条缺少本地文件的记录 →</button>':''}
</section>
<section class="paper">
<h2>${total} 份 SKILL.md，先读哪一份？</h2>
<p>包含点目录下的 ${hidden} 份。按 SHA-256 去重有 ${new Set(hashes.values()).size} 种内容。这里只统计文件，不代表已安装或运行过。</p>
<p><b>优先看「找技能」的 ${main} 个入口。</b>合集直接进子目录读 SKILL.md。上表括号内是合集的入口数。impeccable 一般选 plugin 版，按客户端需要再查适配版本。</p>
<p>其他路径按适配、内部技能、区块、原型和样例等分开。HyperFrames 同内容的两份优先读 .agents，广告原型先看 output/SKILL.md。</p>
<button class="switch" data-page="extra">查其他 ${extra} 个路径 →</button>
</section>
`);
  block('readme',link('README.md','原始 README ↗'));
  const now = new Date();
  block('date',new Date(now-now.getTimezoneOffset()*60000).toISOString().slice(0,10));
  for (const [,p] of html.matchAll(/<a [^>]*?href="([^"]+)"/g))
    check(p.startsWith('./') && exists(decodeURIComponent(p.slice(2))),'目标不存在或非本地链接 '+p);
  const out = Buffer.from(original.includes('\r\n') ? html.replaceAll('\n','\r\n') : html);
  if (!out.equals(original)) {
    const temp = abs('.guide-'+randomUUID()+'.tmp');
    const fd = fs.openSync(temp,'wx');
    try {
      try { fs.writeFileSync(fd,out); } finally { fs.closeSync(fd); }
      check(read(guide).equals(original) && read('skills.json').equals(json),'刷新期间导览或清单已变化，请重试');
      fs.renameSync(temp,abs(guide));
    } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  }
  console.log(`${out.equals(original)?'无需更新':'已刷新'} · ${main} 个入口，${extra} 个其他路径，${count('ref')} 项资料。${webInfo}`);
}
try { refresh(); } catch (error) {
  console.error('未更新导览，原件保留。'+error.message);
  process.exitCode=1;
}
