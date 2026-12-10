const fs = require('fs');
const env = fs.readFileSync('/root/.env', 'utf8');
const key = (env.match(/^FIRECRAWL_API_KEY=(.*)$/m) || [])[1] || '';
if (!key.trim()) { console.log('no key in .env'); process.exit(0); }
(async () => {
  const t0 = Date.now();
  const res = await fetch('https://api.firecrawl.dev/v2/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key.trim() },
    body: JSON.stringify({ query: '赵泠 知乎 回答数 MarryMea', limit: 3, scrapeOptions: { formats: ['markdown'], onlyMainContent: true } }),
  });
  const j = await res.json().catch(() => ({}));
  console.log('status', res.status, 'ms', Date.now() - t0, 'success', j.success, 'docs', j.data && j.data.web && j.data.web.length);
  if (res.status === 401) console.log('KEY 无效或已失效');
  const first = j.data && j.data.web && j.data.web[0];
  if (first) console.log('first:', first.url, '| md chars', (first.markdown || '').length);
})();
