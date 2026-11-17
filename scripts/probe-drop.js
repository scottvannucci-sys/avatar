/* Connection drop + recovery test via CDP. */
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

var EXPR = '(function(){var a=LAC.app.instance();' +
  'return JSON.stringify({conn:a.transport.connected,state:a.sm.current,' +
  'dot:document.getElementById("dot").className,label:document.getElementById("statusLabel").textContent});})()';

async function main() {
  var res = await fetch('http://127.0.0.1:' + PORT + '/json/new?' + encodeURIComponent('http://127.0.0.1:8090/'), { method: 'PUT' });
  var t = await res.json();
  var ws = await connectWs(t.webSocketDebuggerUrl);
  var i = 0;
  function evl(expr) {
    return send(ws, ++i, 'Runtime.evaluate', { expression: expr, returnByValue: true }).then(function (r) { return r.result.value; });
  }
  await send(ws, ++i, 'Runtime.enable');
  await sleep(2000);
  console.log('t0        :', await evl(EXPR));
  await evl('LAC.app.instance().simulateDrop()');
  await sleep(800);
  console.log('dropped   :', await evl(EXPR));
  await sleep(3300);
  console.log('recovered :', await evl(EXPR));
  ws.close();
  process.exit(0);
}
main().catch(function (e) { console.error(e.message); process.exit(1); });
