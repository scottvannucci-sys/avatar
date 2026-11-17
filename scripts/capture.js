/* =========================================================================
 * scripts/capture.js
 * CDP-driven screenshot capture via Page.startScreencast. Screencast
 * pumps real compositor frames, so rAF runs, timers fire in real time,
 * mock scenarios play out, and the canvas renders — then we grab the
 * latest frame as PNG. No npm deps (Node 18+ fetch/WebSocket).
 *
 * Usage: node scripts/capture.js <outDir> <port>
 * ========================================================================= */
'use strict';

var fs = require('fs');
var path = require('path');

var OUT = process.argv[2] || 'shots';
var PORT = process.argv[3] || '9333';
var BASE = 'http://127.0.0.1:8090';

var SHOTS = [
  { name: 'idle',         url: '/',                    wait: 4000 },
  { name: 'listening',    url: '/?state=listening',    wait: 3500 },
  { name: 'thinking',     url: '/?state=thinking',     wait: 3500 },
  { name: 'speaking',     url: '/?state=speaking',     wait: 3500 },
  { name: 'executing',    url: '/?state=executing',    wait: 3500 },
  { name: 'error',        url: '/?state=error',        wait: 3500 },
  { name: 'conversation', url: '/?mock=conversation',  wait: 9500 },
  { name: 'agent',        url: '/?mock=agent',         wait: 9500 },
  { name: 'devpanel',     url: '/?dev=1',              wait: 2500 }
];

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function connectWs(url) {
  return new Promise(function (resolve, reject) {
    var ws = new WebSocket(url);
    ws.onopen = function () { resolve(ws); };
    ws.onerror = function () { reject(new Error('ws error')); };
  });
}

function send(ws, id, method, params) {
  return new Promise(function (resolve, reject) {
    function onMsg(ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.id === id) {
        ws.removeEventListener('message', onMsg);
        if (msg.error) { reject(new Error(method + ': ' + msg.error.message)); }
        else { resolve(msg.result); }
      }
    }
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id: id, method: method, params: params || {} }));
  });
}

async function main() {
  if (!fs.existsSync(OUT)) { fs.mkdirSync(OUT); }

  var res = await fetch('http://127.0.0.1:' + PORT + '/json/new?' + encodeURIComponent(BASE + SHOTS[0].url), { method: 'PUT' });
  var target = await res.json();
  var ws = await connectWs(target.webSocketDebuggerUrl);
  var msgId = 0;

  var lastFrame = null;
  var consoleErrors = [];
  ws.addEventListener('message', function (ev) {
    var msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (msg.method === 'Page.screencastFrame' && msg.params.data) {
      lastFrame = msg.params.data;
      /* ack so screencast keeps sending */
      ws.send(JSON.stringify({
        id: ++msgId, method: 'Page.screencastFrameAck',
        params: { sessionId: msg.params.sessionId }
      }));
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push((msg.params.args || []).map(function (a) { return a.value || a.description || ''; }).join(' '));
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      var d = msg.params.exceptionDetails;
      consoleErrors.push((d.exception && d.exception.description) || d.text || 'exception');
    }
  });

  await send(ws, ++msgId, 'Page.enable');
  await send(ws, ++msgId, 'Runtime.enable');
  await send(ws, ++msgId, 'Page.startScreencast', {
    format: 'png', everyNthFrame: 1
  });

  for (var i = 0; i < SHOTS.length; i++) {
    var shot = SHOTS[i];
    lastFrame = null;
    await send(ws, ++msgId, 'Page.navigate', { url: BASE + shot.url });
    await sleep(shot.wait);
    if (lastFrame) {
      fs.writeFileSync(path.join(OUT, shot.name + '.png'), Buffer.from(lastFrame, 'base64'));
      console.log('captured ' + shot.name);
    } else {
      console.log('MISSING FRAME for ' + shot.name);
    }
  }

  console.log(consoleErrors.length ? 'CONSOLE ERRORS:' : 'no console errors');
  consoleErrors.slice(0, 10).forEach(function (e) { console.log('  ' + e); });
  ws.close();
  process.exit(0);
}

main().catch(function (e) { console.error('capture failed:', e.message); process.exit(1); });
