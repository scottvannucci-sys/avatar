/* =========================================================================
 * scripts/make-cert.js
 * Generates a self-signed TLS certificate into ./certs so the tablet can
 * load the avatar over HTTPS — required for real microphone capture on
 * Android 5.1+ browsers (getUserMedia needs a secure origin).
 *
 * Requires the `openssl` binary (present by default on Ubuntu 24.04).
 * LAN testing only — the browser will show a one-time trust warning.
 * ========================================================================= */

'use strict';

var fs = require('fs');
var path = require('path');
var execFile = require('child_process').execFile;

var DIR = path.join(__dirname, '..', 'certs');
var KEY = path.join(DIR, 'key.pem');
var CERT = path.join(DIR, 'cert.pem');

if (fs.existsSync(KEY) && fs.existsSync(CERT)) {
  console.log('[cert] certificates already exist in ' + DIR + ' — delete them to regenerate.');
  process.exit(0);
}

if (!fs.existsSync(DIR)) { fs.mkdirSync(DIR); }

var args = [
  'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '825',
  '-nodes', '-keyout', KEY, '-out', CERT, '-subj',
  '/CN=avatar.local/O=Local AI Companion'
];

execFile('openssl', args, function (err) {
  if (err) {
    console.error('[cert] openssl failed or missing: ' + err.message);
    console.error('[cert] install it with: sudo apt install openssl');
    process.exit(1);
  }
  console.log('[cert] wrote ' + KEY);
  console.log('[cert] wrote ' + CERT);
  console.log('[cert] self-signed, LAN-only. Accept the browser trust warning once.');
});
