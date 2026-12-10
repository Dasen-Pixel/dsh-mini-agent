const pdfParse = require('pdf-parse');
(async () => {
  const url = 'https://www1.hkexnews.hk/listedco/listconews/sehk/2026/0826/2026082600681_c.pdf';
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  console.log('status', res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  const parsed = await pdfParse(buf, { max: 12 });
  const text = parsed.text.replace(/[ \t]+/g, ' ');
  console.log('pages', parsed.numpages, 'chars', text.length);
  const idx = text.indexOf('上市開支');
  console.log('found 上市開支 at', idx);
  console.log(text.slice(Math.max(0, idx - 200), idx + 200));
})();
