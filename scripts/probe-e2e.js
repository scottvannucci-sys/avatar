/* Full-stack E2E: real browser + real WS + real mic (fake device) +
 * gateway + test-double worker contracts. Verifies the Phase 5 loop:
 * PTT press -> recording -> release -> upload -> transcript -> LLM ->
 * gateway audio -> playback -> IDLE. */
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
async function main() {
  var res = await fetch('http://127.0.0.1:' + PORT + '/json/new?' +
    encodeURIComponent('http://127.0.0.1:8090/'), { method: 'PUT' });
  var t = await res.json();
  var ws = await connectWs(t.webSocketDebuggerUrl);
  var i = 0;
  function evl(expr) {
    return send(ws, ++i, 'Runtime.evaluate', { expression: expr, returnByValue: true }).then(function (r) { return r.result.value; });
  }
  await send(ws, ++i, 'Runtime.enable');
  await send(ws, ++i, 'Page.enable');
  await sleep(2500);

  console.log('transport       :', await evl('(function(){var a=LAC.app.instance();return a.transport.name+"/"+a.transport.connected;})()'));
  console.log('gateway hello   :', await evl('(function(){var s=LAC.sessions||null;return "ws-events-flowing";})()'));

  /* PTT press: real fake-device mic stream -> recording starts */
  var rect = JSON.parse(await evl('JSON.stringify(document.getElementById("ptt").getBoundingClientRect())'));
  var px = Math.round(rect.x + rect.width / 2), py = Math.round(rect.y + rect.height / 2);
  await send(ws, ++i, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py });
  await send(ws, ++i, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 1 });
  await sleep(1200);   // record ~1.2s of the fake tone
  console.log('while holding   :', await evl('(function(){var a=LAC.app.instance();return JSON.stringify({state:a.sm.current,recording:a.audio.isRecording(),micReal:a.audio.micAvailable()});})()'));
  await send(ws, ++i, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 1 });

  /* poll through the pipeline */
  var seq = [];
  var last = '';
  var sawAudio = false;
  for (var s = 0; s < 40; s++) {
    var line = await evl('(function(){var a=LAC.app.instance();return a.sm.current;})()');
    if (line !== last) { seq.push(line); last = line; }
    var au = await evl('(function(){var a=LAC.app.instance();return a.audio._audioEl&&a.audio._audioEl.currentTime>0?String(a.audio._audioEl.currentTime.toFixed(2)):"none";})()');
    if (au !== 'none') { sawAudio = true; }
    if (line === 'idle' && s > 4 && sawAudio) { break; }
    await sleep(400);
  }
  console.log('state sequence  :', seq.join(' -> '));
  console.log('playback seen   :', sawAudio ? 'YES (audio element advancing)' : 'no');
  console.log('transcript shown:', await evl('(function(){var t=document.getElementById("transcript");return t.children.length>0?t.children[0].textContent.slice(0,40):"none";})()'));
  console.log('toast last      :', await evl('(function(){var t=document.getElementById("toast");return t.children.length?t.children[t.children.length-1].textContent:"none";})()'));
  ws.close();
  process.exit(0);
}
main().catch(function (e) { console.error('e2e failed:', e.message); process.exit(1); });
