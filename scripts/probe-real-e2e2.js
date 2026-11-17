/* Enhanced browser E2E: logs the raw turn_result, state every second,
 * audio element progress, for up to 75s. */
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

  /* capture the turn_result body in the page */
  await evl('window.__lastTurnResult=null;LAC.app.instance().bus.on("assistant.turn_result",function(b){window.__lastTurnResult=b;});LAC.app.instance().bus.on("assistant.error",function(e){window.__lastError=e;});');
  await evl('LAC.app.instance().transport.submitTextTurn("In one short sentence, tell me something interesting about space.")');

  var seq = [], last = '';
  for (var s = 0; s < 75; s++) {
    var st = await evl('LAC.app.instance().sm.current');
    if (st !== last) { seq.push(st); last = st; }
    var au = await evl('(function(){var e=LAC.app.instance().audio._audioEl;return e?(e.currentTime.toFixed(1)+"/"+(e.duration||0).toFixed(1)):"none";})()');
    var tr = await evl('window.__lastTurnResult?JSON.stringify({audio:window.__lastTurnResult.audio_url,err:window.__lastError?window.__lastError.message:null}):"pending"');
    if (au !== 'none') {
      console.log('t=' + s + 's state=' + st + ' audio=' + au + ' result=' + tr);
    } else if (s % 5 === 0) {
      console.log('t=' + s + 's state=' + st + ' audio=- result=' + tr);
    }
    if (st === 'idle' && s > 5 && au !== 'none') { console.log('DONE with audio'); break; }
    if (st === 'idle' && s > 20) { console.log('idle without audio'); break; }
    await sleep(1000);
  }
  console.log('final states   :', seq.join(' -> '));
  console.log('last result    :', await evl('window.__lastTurnResult?JSON.stringify({audio_url:window.__lastTurnResult.audio_url,timings:window.__lastTurnResult.timings}):"none"'));
  console.log('last error     :', await evl('window.__lastError?window.__lastError.message:"none"'));
  ws.close();
  process.exit(0);
}
main().catch(function (e) { console.error('failed:', e.message); process.exit(1); });
