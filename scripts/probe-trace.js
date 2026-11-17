/* Trace the conversation flow: state + speech mode + level every 500ms. */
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
    encodeURIComponent('http://127.0.0.1:8090/?mock=conversation'), { method: 'PUT' });
  var t = await res.json();
  var ws = await connectWs(t.webSocketDebuggerUrl);
  var i = 0;
  await send(ws, ++i, 'Runtime.enable');
  await sleep(500);
  var lastLine = '';
  for (var s = 0; s < 70; s++) {
    var v = await send(ws, ++i, 'Runtime.evaluate', {
      expression: '(function(){var a=LAC.app.instance();var au=a.audio;' +
        'return a.sm.current+"/"+(au.isSpeaking()?au._speechMode:"off")+"/"+au.speechLevel.toFixed(2);})()',
      returnByValue: true
    });
    var line = v.result.value;
    if (line !== lastLine) {
      console.log('t=' + (s * 0.55).toFixed(1) + 's  ' + line);
      lastLine = line;
    }
    if (line.indexOf('idle/off') >= 0 && s > 8) { console.log('FINISHED'); break; }
    await sleep(550);
  }
  ws.close();
  process.exit(0);
}
main().catch(function (e) { console.error(e.message); process.exit(1); });
