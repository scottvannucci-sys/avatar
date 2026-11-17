/* =========================================================================
 * Local AI Companion — server.js (v0.1 static host)
 * Zero-dependency Node static file server for the avatar frontend.
 *
 *   PORT        listen port           (default 8090)
 *   HOST        bind address          (default 0.0.0.0)
 *   TLS         "1" to enable HTTPS   (default off)
 *   TLS_CERT    PEM certificate path  (default ./certs/cert.pem)
 *   TLS_KEY     PEM key path          (default ./certs/key.pem)
 *
 * Endpoints:
 *   GET /            → index.html (frontend)
 *   GET /js|css/*    → static assets
 *   GET /healthz     → { status:"ok" } (docker health check)
 *   GET /*           → 404
 *
 * The FUTURE voice gateway (Whisper / TTS / GLM via ULA) will live behind
 * /api/* — see js/adapters.js. Nothing under /api exists yet by design.
 * ========================================================================= */

'use strict';

var http = require('http');
var https = require('https');
var fs = require('fs');
var path = require('path');

var PORT = parseInt(process.env.PORT, 10) || 8090;
var HOST = process.env.HOST || '0.0.0.0';
var PUBLIC_DIR = path.join(__dirname, 'public');
var START = Date.now();

var MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
  '.woff2':'font/woff2',
  '.pem':  'application/x-pem-file'
};

/* Files are immutable during a container's life; frontend is served with
 * no-cache so tablet browsers pick up updates after a redeploy. */
var HEADERS = {
  'Cache-Control': 'no-cache, must-revalidate',
  'X-Content-Type-Options': 'nosniff'
};

function send(res, code, body, type) {
  res.writeHead(code, {
    'Content-Type': type || 'text/plain; charset=utf-8',
    'Cache-Control': HEADERS['Cache-Control'],
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function handler(req, res) {
  var urlPath;
  try {
    urlPath = decodeURIComponent(req.url.split('?')[0]);
  } catch (e) {
    return send(res, 400, 'bad request');
  }

  if (urlPath === '/healthz') {
    var body = JSON.stringify({
      status: 'ok',
      uptimeSec: Math.round((Date.now() - START) / 1000),
      version: '0.1.0'
    });
    return send(res, 200, body, 'application/json; charset=utf-8');
  }

  /* path traversal guard */
  var safe = path.normalize(urlPath).replace(/^(\.\.[\/\\])+/, '');
  var file = path.join(PUBLIC_DIR, safe);
  if (file.indexOf(PUBLIC_DIR) !== 0) {
    return send(res, 403, 'forbidden');
  }
  /* Directory URLs resolve to index.html. Compare against both separators:
   * path.normalize('/') is '\' on Windows and '/' on Linux. */
  var endsWithSep = file.charAt(file.length - 1) === path.sep;
  if (safe === '/' || safe === '\\' || safe === '' || endsWithSep) {
    file = path.join(PUBLIC_DIR, 'index.html');
  }

  fs.stat(file, function (err, st) {
    if (err || !st.isFile()) {
      return send(res, 404, 'not found');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': HEADERS['Cache-Control'],
      'X-Content-Type-Options': 'nosniff'
    });
    var stream = fs.createReadStream(file);
    stream.pipe(res);
    stream.on('error', function () { try { res.end(); } catch (e) {} });
  });
}

var server;
if (process.env.TLS === '1') {
  var opts = {
    key: fs.readFileSync(process.env.TLS_KEY || path.join(__dirname, 'certs', 'key.pem')),
    cert: fs.readFileSync(process.env.TLS_CERT || path.join(__dirname, 'certs', 'cert.pem'))
  };
  server = https.createServer(opts, handler);
  console.log('[avatar] HTTPS enabled');
} else {
  server = http.createServer(handler);
}

server.listen(PORT, HOST, function () {
  console.log('[avatar] serving ' + PUBLIC_DIR);
  console.log('[avatar] listening on ' + (process.env.TLS === '1' ? 'https' : 'http') +
              '://' + HOST + ':' + PORT + '  (health: /healthz)');
});

server.on('error', function (err) {
  console.error('[avatar] server error:', err.message);
  process.exit(1);
});
