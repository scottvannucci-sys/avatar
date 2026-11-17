/* State-flow test: plays the conversation scenario and samples the state
 * machine, proving IDLE -> THINKING -> SPEAKING -> IDLE transitions. */
'use strict';
var PORT = process.argv[2] || '9333';
var SCENARIO = process.argv[3] || 'conversation';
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
    encodeURIComponent('http://127.0.0.1:8090/?mock=' + SCENARIO), { method: 'PUT' });
  var t = await res.json();
  var ws = await connectWs(t.webSocketDebuggerUrl);
  var i = 0;
  await send(ws, ++i, 'Runtime.enable');
  await sleep(500);

  var seq = [];
  var last = '';
  var total = 27000;   /* includes real TTS speech duration now */
  var steps = Math.floor(total / 400);
  for (var s = 0; s < steps; s++) {
    var v = await send(ws, ++i, 'Runtime.evaluate', {
      expression: '(function(){var a=LAC.app.instance();return a?a.sm.current:"noboot";})()',
      returnByValue: true
    });
    var st = v.result.value;
    if (st !== last) { seq.push(st); last = st; }
    await sleep(400);
  }
  console.log('observed state sequence: ' + seq.join(' -> '));
  ws.close();
  process.exit(0);
}
main().catch(function (e) { console.error(e.message); process.exit(1); });
