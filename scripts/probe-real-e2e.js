/* Browser-level test: submit a text turn through the REAL gateway
 * (GLM + Qwen), watch the state machine and confirm the <audio> element
 * plays the real synthesized speech. */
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
  await sleep(2500);

  console.log('transport       :', await evl('(function(){var a=LAC.app.instance();return a.transport.name+"/"+a.transport.connected;})()'));
  await evl('LAC.app.instance().transport.submitTextTurn("In one short sentence, tell me something interesting about space.")');

  var seq = [], last = '', audioSeen = false, maxTime = 0;
  for (var s = 0; s < 45; s++) {
    var st = await evl('LAC.app.instance().sm.current');
    if (st !== last) { seq.push(st); last = st; }
    var au = await evl('(function(){var e=LAC.app.instance().audio._audioEl;return e&&e.currentTime>0?(e.currentTime.toFixed(2)+"/"+e.duration.toFixed(2)):"none";})()');
    if (au !== 'none') {
      audioSeen = true;
      var tm = parseFloat(au.split('/')[0]);
      if (tm > maxTime) { maxTime = tm; }
    }
    if (st === 'idle' && s > 3 && audioSeen) { break; }
    await sleep(500);
  }
  console.log('state sequence  :', seq.join(' -> '));
  console.log('audio playback  :', audioSeen ? ('YES, advanced to ' + maxTime + 's of real Qwen speech') : 'NO');
  console.log('transcript shown:', await evl('(function(){var t=document.getElementById("transcript");return t.children.length?true:false;})()'));
  ws.close();
  process.exit(audioSeen ? 0 : 1);
}
main().catch(function (e) { console.error('failed:', e.message); process.exit(1); });
