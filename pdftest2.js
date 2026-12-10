const { PDFParse } = require('/root/node_modules/pdf-parse');
(async () => {
  const url = 'https://www1.hkexnews.hk/listedco/listconews/sehk/2026/0826/2026082600681_c.pdf';
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  const buf = Buffer.from(await res.arrayBuffer());
  console.log('bytes', buf.length);
  const p = new PDFParse({ data: buf });
  await p.load();
  const r = await p.getText();
  console.log('keys', Object.keys(r));
  const text = r.text || (r.pages || []).map((x) => x.text || '').join('\n');
  console.log('chars', text.length);
  const i = text.indexOf('上市開支');
  console.log('idx', i);
  console.log(text.slice(Math.max(0, i - 150), i + 150));
  await p.destroy();
})();
