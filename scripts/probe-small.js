/* Small-screen (7" satellite) layout capture via CDP. */
'use strict';
var fs = require('fs');
var PORT = process.argv[2] || '9333';
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function connectWs(url) {
  return new Promise(function (resolve, reject) {
    var ws = new WebSocket(url);
    ws.onopen = function () { resolve(ws); };
    ws.onerror = function () { reject(new Error('ws')); };
  });
}
function send(ws, id, m, p) {
  return new Promise(function (resolve, reject) {
    function on(ev) {
      var x;
      try { x = JSON.parse(ev.data); } catch (e) { return; }
      if (x.id === id) { ws.removeEventListener('message', on); x.error ? reject(new Error(x.error.message)) : resolve(x.result); }
    }
    ws.addEventListener('message', on);
    ws.send(JSON.stringify({ id: id, method: m, params: p || {} }));
  });
}

async function main() {
  var res = await fetch('http://127.0.0.1:' + PORT + '/json/new?' + encodeURIComponent('http://127.0.0.1:8090/?mock=conversation'), { method: 'PUT' });
  var t = await res.json();
  var ws = await connectWs(t.webSocketDebuggerUrl);
  var i = 0;
  await send(ws, ++i, 'Page.enable');
  await send(ws, ++i, 'Runtime.enable');
  await send(ws, ++i, 'Emulation.setDeviceMetricsOverride', {
    width: 1280, height: 800, deviceScaleFactor: 1, mobile: true
  });
  await sleep(8000);
  var probe = await send(ws, ++i, 'Runtime.evaluate', {
    expression: '(function(){var a=LAC.app.instance();var cv=document.getElementById("cv");' +
      'return JSON.stringify({canvas:cv.width+"x"+cv.height,engine:a.engine.w+"x"+a.engine.h,' +
      'state:a.sm.current,transcript:document.getElementById("transcript").children.length});})()',
    returnByValue: true
  });
  console.log('SMALL SCREEN:', probe.result.value);
  var cap = await send(ws, ++i, 'Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('shots/small-1280.png', Buffer.from(cap.data, 'base64'));
  console.log('captured shots/small-1280.png');
  ws.close();
  process.exit(0);
}
main().catch(function (e) { console.error(e.message); process.exit(1); });
