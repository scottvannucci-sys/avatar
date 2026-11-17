/* Sample synth gain repeatedly to prove it oscillates with syllables. */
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
  await send(ws, ++i, 'Runtime.enable');
  await sleep(2000);
  await send(ws, ++i, 'Runtime.evaluate', {
    expression: 'LAC.app.instance().audio.simulateSpeech(4)', returnByValue: true
  });
  var maxGain = 0, samples = 0, nonzero = 0;
  for (var s = 0; s < 40; s++) {
    var v = await send(ws, ++i, 'Runtime.evaluate', {
      expression: '(function(){var a=LAC.app.instance().audio;return a._synth?a._synth.out.gain.value:0;})()',
      returnByValue: true
    });
    var g = parseFloat(v.result.value) || 0;
    if (g > maxGain) { maxGain = g; }
    if (g > 0.02) { nonzero++; }
    samples++;
    await sleep(100);
  }
  console.log('gain samples: ' + samples + ', nonzero(>0.02): ' + nonzero + ', max gain: ' + maxGain.toFixed(3));
  ws.close();
  process.exit(0);
}
main().catch(function (e) { console.error(e.message); process.exit(1); });
