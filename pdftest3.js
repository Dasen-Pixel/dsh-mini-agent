const { PDFParse } = require('/root/node_modules/pdf-parse');
(async () => {
  const url = 'https://www1.hkexnews.hk/listedco/listconews/sehk/2026/0826/2026082600681_c.pdf';
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  const buf = Buffer.from(await res.arrayBuffer());
  const p = new PDFParse({ data: buf });
  await p.load();
  const r = await p.getText();
  console.log('total pages:', r.total, 'pages arr:', r.pages && r.pages.length, 'textLen', r.text.length);
  console.log('page lens:', (r.pages || []).map((x) => (x.text || '').length).slice(0, 40).join(','));
  const joined = (r.pages || []).map((x) => x.text || '').join('\n');
  for (const kw of ['5,733', '上市開支', 'Listing expenses', '2,943']) {
    console.log(kw, '->', joined.indexOf(kw));
  }
  await p.destroy();
})();
