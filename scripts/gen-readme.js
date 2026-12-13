const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'skills.json'), 'utf8'));
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const idx = readme.indexOf('## 快速使用');
const footer = idx !== -1 ? readme.slice(idx) : '';

const lines = [
  '# Agent Skills 收藏清单',
  '',
  '个人整理的 AI Agent Skills 分类索引，只保留**分类清单 + 同步脚本**，不把庞大的第三方源码直接塞进仓库。需要本地使用时，运行脚本按需浅克隆（`--depth 1`）或更新即可。',
  '',
  '网页快照与截图预览见：[snapshots/README.md](./snapshots/README.md)',
  '',
  '---',
  '',
];

const cn = ['零', '一', '二', '三', '四', '五'];
data.categories.forEach((cat, i) => {
  lines.push(`## ${cn[i] || i}、${cat.name} (\`${cat.id}/\`)`);
  lines.push('');
  lines.push('| 名称 | 仓库 / 链接 | 简介 |');
  lines.push('|---|---|---|');
  for (const it of cat.items) {
    let link;
    if (it.repo) {
      link = `[${it.repo}](${it.url})`;
    } else if (it.url.startsWith('./')) {
      link = `[\`${it.name}\`](${it.url})`;
    } else {
      link = `[${new URL(it.url).hostname.replace(/^www\./, '')}](${it.url})`;
    }
    lines.push(`| **${it.name}** | ${link} | ${it.description} |`);
  }
  lines.push('');
  lines.push('---');
  lines.push('');
});

fs.writeFileSync(path.join(ROOT, 'README.md'), lines.join('\n') + footer, 'utf8');
console.log('Generated README.md');
