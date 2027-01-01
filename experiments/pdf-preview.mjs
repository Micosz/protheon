// Experiment for #39: tests the strictest CSP + iframe sandbox combinations that render a PDF in WebKit (WKWebView / Safari).
// Usage:
//   node experiments/pdf-preview.mjs             # prints http://127.0.0.1:<port>/ to open in Safari
//   node experiments/pdf-preview.mjs --wkwebview # opens a standalone macOS WKWebView window (same engine as Protheon.app)
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';

const streamObj = (id, body) => `${id} 0 obj\n<< /Length ${Buffer.byteLength(body, 'utf8')} >>\nstream\n${body}endstream\nendobj\n`;

/** Builds a valid 2-page PDF with a visible external URI link and a /JavaScript OpenAction pointing to local canaries. */
function makeTestPdf(canaryUrl) {
  const page1 = [
    'BT /F1 18 Tf 72 728 Td (Page 1 - Protheon PDF CSP test.) Tj ET\n',
    'BT /F1 14 Tf 72 686 Td (Click HERE to test external link -> canary) Tj ET\n',
  ].join('');
  const page2 = 'BT /F1 18 Tf 72 720 Td (Page 2 - Scroll and text selection test.) Tj ET\n';
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R /OpenAction << /S /JavaScript /JS (app.alert("js-ran");) >> >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [7 0 R] >>\nendobj\n',
    streamObj(4, page1),
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    '6 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 8 0 R /Resources << /Font << /F1 5 0 R >> >>\nendobj\n',
    `7 0 obj\n<< /Type /Annot /Subtype /Link /Rect [72 678 380 704] /Border [0 0 1] /A << /S /URI /URI (${canaryUrl}) >> >>\nendobj\n`,
    streamObj(8, page2),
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
  if (url.pathname === '/canary' || url.pathname === '/api/secret') {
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
<p>Check each box in WKWebView / Safari: (a) both pages render & scroll, (b) text can be selected, (c) clicking "Click HERE to test external link" does NOT log a CANARY HIT in Terminal, (d) no JS alert appears.</p>
${cases.map((c) => `<section><h2>${c.label}</h2><p><code>CSP: ${c.csp}</code></p><iframe ${c.sandbox === null ? '' : `sandbox="${c.sandbox}"`} src="/pdf/${c.id}"></iframe></section>`).join('\n')}`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
});

function openWkWebView(targetUrl) {
  const swift = `
import Cocoa
import WebKit
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1000, height: 820),
                   styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
win.title = "Protheon #39 PDF Experiment (WKWebView)"
let web = WKWebView(frame: win.contentView!.bounds)
web.autoresizingMask = [.width, .height]
win.contentView!.addSubview(web)
web.load(URLRequest(url: URL(string: ${JSON.stringify(targetUrl)})!))
win.center()
win.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
app.run()
`;
  const child = spawn('swift', ['-'], { stdio: ['pipe', 'inherit', 'inherit'] });
  child.stdin.end(swift);
  child.on('exit', () => { server.close(); process.exit(0); });
}

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  const targetUrl = `http://127.0.0.1:${port}/`;
  console.log(`PDF experiment listening at: ${targetUrl}`);
  if (process.argv.includes('--wkwebview') && process.platform === 'darwin') {
    console.log('Opening standalone macOS WKWebView window...');
    openWkWebView(targetUrl);
  } else {
    console.log('Run with --wkwebview on macOS to open a WKWebView window, or open the URL in Safari.');
    console.log('Press Ctrl+C when finished.');
  }
});
