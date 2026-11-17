/* Interaction test via CDP Input domain: PTT hold/release, mute click,
 * dev panel state switch. Verifies real DOM event wiring. */
'use strict';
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
var id = 0;
function evl(ws, expr) {
  return send(ws, ++id, 'Runtime.evaluate', { expression: expr, returnByValue: true })
    .then(function (r) { return r.result.value; });
}
function mouse(ws, type, x, y) {
  return send(ws, ++id, 'Input.dispatchMouseEvent', {
    type: type, x: x, y: y, button: 'left', clickCount: type === 'mousePressed' || type === 'mouseReleased' ? 1 : 0
  });
}

async function main() {
  var res = await fetch('http://127.0.0.1:' + PORT + '/json/new?' + encodeURIComponent('http://127.0.0.1:8090/'), { method: 'PUT' });
  var t = await res.json();
  var ws = await connectWs(t.webSocketDebuggerUrl);
  await send(ws, ++id, 'Runtime.enable');
  await send(ws, ++id, 'Page.enable');
  await sleep(2500);

  /* --- 1. push-to-talk --- */
  var rect = JSON.parse(await evl(ws,
    'JSON.stringify(document.getElementById("ptt").getBoundingClientRect())'));
  var px = Math.round(rect.x + rect.width / 2);
  var py = Math.round(rect.y + rect.height / 2);
  await mouse(ws, 'mouseMoved', px, py);
  await mouse(ws, 'mousePressed', px, py);
  await sleep(700);
  var during = JSON.parse(await evl(ws,
    '(function(){var a=LAC.app.instance();return JSON.stringify({state:a.sm.current,hold:a.audio._pttHold,pttCls:document.getElementById("ptt").className});})()'));
  await mouse(ws, 'mouseReleased', px, py);
  await sleep(1200);
  var after = JSON.parse(await evl(ws,
    '(function(){var a=LAC.app.instance();return JSON.stringify({state:a.sm.current,hold:a.audio._pttHold,scenario:a.transport.isRunning()});})()'));
  console.log('PTT during hold:', JSON.stringify(during));
  console.log('PTT after release:', JSON.stringify(after));

  /* --- 2. mute toggle --- */
  var mrect = JSON.parse(await evl(ws,
    'JSON.stringify(document.getElementById("muteBtn").getBoundingClientRect())'));
  await mouse(ws, 'mousePressed', Math.round(mrect.x + mrect.width / 2), Math.round(mrect.y + mrect.height / 2));
  await mouse(ws, 'mouseReleased', Math.round(mrect.x + mrect.width / 2), Math.round(mrect.y + mrect.height / 2));
  await sleep(300);
  var muted = JSON.parse(await evl(ws,
    '(function(){var a=LAC.app.instance();return JSON.stringify({muted:a.audio.isMuted(),cls:document.getElementById("muteBtn").className});})()'));
  console.log('Mute after click:', JSON.stringify(muted));

  /* --- 3. dev panel state switch --- */
  await evl(ws, 'LAC.app.instance().openDev()');
  await sleep(400);
  var srect = JSON.parse(await evl(ws,
    'JSON.stringify(document.querySelector("#devStates button[data-state=thinking]").getBoundingClientRect())'));
  await mouse(ws, 'mousePressed', Math.round(srect.x + srect.width / 2), Math.round(srect.y + srect.height / 2));
  await mouse(ws, 'mouseReleased', Math.round(srect.x + srect.width / 2), Math.round(srect.y + srect.height / 2));
  await sleep(500);
  var switched = JSON.parse(await evl(ws,
    '(function(){var a=LAC.app.instance();return JSON.stringify({state:a.sm.current,panel:document.getElementById("devPanel").className});})()'));
  console.log('Dev panel switch:', JSON.stringify(switched));

  ws.close();
  process.exit(0);
}
main().catch(function (e) { console.error('interaction test failed:', e.message); process.exit(1); });
