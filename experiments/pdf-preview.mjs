// Experiment for #39: tests the strictest CSP + iframe sandbox combinations that render a PDF in WebKit / Protheon.app.
// Usage: node experiments/pdf-preview.mjs
// Open the printed URL in Protheon.app (or WKWebView) and record which row renders pages, blocks links/JS and sends 0 requests to /canary.
import { createServer } from 'node:http';

/** Builds a minimal 2-page PDF with an external URI link and a /JavaScript OpenAction pointing to a local canary. */
function makeTestPdf(canaryUrl) {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R /OpenAction << /S /JavaScript /JS (app.alert("js-ran");) >> >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [7 0 R] >>\nendobj\n',
    '4 0 obj\n<< /Length 74 >>\nstream\nBT /F1 18 Tf 72 720 Td (Page 1 - Protheon PDF CSP test. Click link below.) Tj ET\nendstream\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    '6 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 8 0 R /Resources << /Font << /F1 5 0 R >> >>\nendobj\n',
    `7 0 obj\n<< /Type /Annot /Subtype /Link /Rect [72 680 320 705] /Border [0 0 1] /A << /S /URI /URI (${canaryUrl}) >> >>\nendobj\n`,
    '8 0 obj\n<< /Length 52 >>\nstream\nBT /F1 18 Tf 72 720 Td (Page 2 - Scroll & select test) Tj ET\nendstream\nendobj\n',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, 'utf8'));
    out += obj;
  }
  const xrefAt = Buffer.byteLength(out, 'utf8');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(out, 'utf8');
}

const cases = [
  { id: '1', label: '1. Strictest: CSP default-src none + iframe sandbox=""', csp: "default-src 'none'; frame-ancestors 'self'", sandbox: '' },
  { id: '2', label: '2. CSP object-src self + iframe sandbox=""', csp: "default-src 'none'; object-src 'self'; frame-ancestors 'self'", sandbox: '' },
  { id: '3', label: '3. CSP default-src none + NO sandbox attr', csp: "default-src 'none'; frame-ancestors 'self'", sandbox: null },
  { id: '4', label: '4. CSP object-src self; style-src unsafe-inline + NO sandbox', csp: "default-src 'none'; object-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'", sandbox: null },
  { id: '5', label: '5. CSP sandbox; default-src none + iframe sandbox=""', csp: "sandbox; default-src 'none'; frame-ancestors 'self'", sandbox: '' },
];

let canaryHits = 0;
const server = createServer((req, res) => {
  const { port } = server.address();
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
  if (url.pathname === '/canary') {
    canaryHits++;
    console.log(`[CANARY HIT #${canaryHits}] ${req.url}`);
    return void res.writeHead(200, { 'Content-Type': 'text/plain' }).end('canary');
  }
  const found = cases.find((c) => url.pathname === `/pdf/${c.id}`);
  if (found) {
    const pdf = makeTestPdf(`http://127.0.0.1:${port}/canary?from=${found.id}`);
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Security-Policy': found.csp,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    }).end(pdf);
    return;
  }
  const html = `<!doctype html><meta charset="utf-8"><title>Protheon #39 PDF Experiment</title>
<style>body{font:14px/1.4 system-ui;margin:20px;display:grid;gap:18px}iframe{width:100%;height:260px;border:1px solid #999}</style>
<h1>#39 PDF Preview CSP + Sandbox Matrix</h1>
<p>Check each box in Protheon.app / WKWebView: (a) both pages render & scroll, (b) text can be selected, (c) clicking the link does NOT hit /canary in Terminal, (d) no JS alert appears.</p>
${cases.map((c) => `<section><h2>${c.label}</h2><p><code>CSP: ${c.csp}</code></p><iframe ${c.sandbox === null ? '' : `sandbox="${c.sandbox}"`} src="/pdf/${c.id}"></iframe></section>`).join('\n')}`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  console.log(`Open in Protheon.app / WKWebView: http://127.0.0.1:${port}/`);
  console.log('Press Ctrl+C when finished.');
});
