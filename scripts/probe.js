/* Probe the live app inside headless Chrome via CDP Runtime.evaluate. */
'use strict';
var PORT = process.argv[2] || '9333';
var TEST_URL = 'http://127.0.0.1:8090/?state=error&mock=agent';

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
        if (msg.error) { reject(new Error(msg.error.message)); } else { resolve(msg.result); }
      }
    }
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id: id, method: method, params: params || {} }));
  });
}

async function main() {
  var res = await fetch('http://127.0.0.1:' + PORT + '/json/new?' + encodeURIComponent(TEST_URL), { method: 'PUT' });
  var target = await res.json();
  var ws = await connectWs(target.webSocketDebuggerUrl);
  var id = 0;
  await send(ws, ++id, 'Page.enable');
  await send(ws, ++id, 'Runtime.enable');
  await sleep(6000);

  var probe = await send(ws, ++id, 'Runtime.evaluate', {
    expression: '(' + function () {
      var app = window.LAC && LAC.app && LAC.app.instance();
      if (!app) { return 'APP NULL'; }
      var cv = document.getElementById('cv');
      return JSON.stringify({
        params: app.params,
        state: app.sm.current,
        blend: Number(app.sm.blend.toFixed(2)),
        clock: Number(app.clock.toFixed(2)),
        connected: app.transport.connected,
        scenarioRunning: app.transport.isRunning(),
        transcriptLines: document.getElementById('transcript').children.length,
        taskVisible: document.getElementById('task').className,
        canvasW: cv.width, canvasH: cv.height,
        canvasClientW: cv.clientWidth,
        engineW: app.engine.w, engineH: app.engine.h, engineDpr: app.engine.dpr,
        engineRunning: app.engine._running,
        fps: app.engine.fps,
        audioMic: Number(app.audio.micLevel.toFixed(3)),
        audioSpeech: Number(app.audio.speechLevel.toFixed(3)),
        profileHue: Number(app.sm.profile().hue.toFixed(1)),
        devPanel: !!app.devPanel
      });
    } + ')()',
    returnByValue: true
  });
  console.log('PROBE:', probe.result.value);
  ws.close();
  process.exit(0);
}
main().catch(function (e) { console.error('probe failed:', e.message); process.exit(1); });
