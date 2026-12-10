const m = require('/root/node_modules/pdf-parse');
console.log('keys:', Object.keys(m));
console.log('typeof:', typeof m, 'default:', typeof m.default);
console.log('PDFParse:', typeof m.PDFParse);
if (m.PDFParse) console.log('PDFParse proto:', Object.getOwnPropertyNames(m.PDFParse.prototype).slice(0, 20));
