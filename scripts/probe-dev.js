/* Probe the dev panel via CDP. */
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

var EXPR = '(function(){' +
  'var a=window.LAC&&LAC.app&&LAC.app.instance();' +
  'if(!a)return JSON.stringify({boot:false});' +
  'var el=document.getElementById("devPanel");' +
  'var r=el?el.getBoundingClientRect():null;' +
  'return JSON.stringify({boot:true,hasPanel:!!a.devPanel,panelCls:el?el.className:"no-el",' +
  'rect:r?{x:r.x,y:r.y,w:r.width,h:r.height}:null,stats:a.stats()});' +
  '})()';

async function main() {
  var res = await fetch('http://127.0.0.1:' + PORT + '/json/new?' + encodeURIComponent('http://127.0.0.1:8090/?dev=1'), { method: 'PUT' });
  var t = await res.json();
  var ws = await connectWs(t.webSocketDebuggerUrl);
  var i = 0;
  await send(ws, ++i, 'Runtime.enable');
  await sleep(2500);
  var p = await send(ws, ++i, 'Runtime.evaluate', { expression: EXPR, returnByValue: true });
  console.log('DEV PANEL:', p.result.value);
  ws.close();
  process.exit(0);
}
main().catch(function (e) { console.error(e.message); process.exit(1); });
