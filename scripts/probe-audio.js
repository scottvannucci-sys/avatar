/* Audio verification via CDP with Chrome's fake media device:
 *  - real mic capture through navigator.mediaDevices.getUserMedia
 *  - WebAudio speech synth node graph
 *  - halo square check via screenshot pixel strip
 */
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
  await sleep(2200);

  /* 1. real mic via modern promise API (fake device auto-granted) */
  console.log('gum modern API   :', await evl('(function(){var n=window.navigator;return !!(n.mediaDevices && n.mediaDevices.getUserMedia);})()'));
  await evl('LAC.app.instance().audio.enableRealMic()');
  await sleep(1500);
  console.log('mic state        :', await evl('(function(){var a=LAC.app.instance().audio;return JSON.stringify({available:a.micAvailable(),failed:a.micFailed(),sim:a.isSimulated()});})()'));
  await sleep(800);
  console.log('mic level (tone) :', await evl('(function(){return LAC.app.instance().audio.micLevel.toFixed(3);})()'));

  /* 2. speech synth node graph */
  await evl('LAC.app.instance().audio.simulateSpeech(4)');
  await sleep(900);
  console.log('synth state      :', await evl('(function(){var a=LAC.app.instance().audio;return JSON.stringify({hasSynth:!!a._synth,ctxState:a._ctx?a._ctx.state:"no-ctx",gain:a._synth?a._synth.out.gain.value.toFixed(3):"0",oscFreq:a._synth?a._synth.osc.frequency.value.toFixed(0):"0"});})()'));
  await evl('LAC.app.instance().audio.stopSpeech(true)');
  await sleep(300);
  console.log('synth stopped    :', await evl('(function(){return LAC.app.instance().audio._synth === null;})()'));

  /* 3. halo square check: screenshot, strip below the core at halo edge */
  await sleep(1500);
  var cap = await send(ws, ++i, 'Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('shots/audio-verify.png', Buffer.from(cap.data, 'base64'));
  console.log('saved shots/audio-verify.png');
  ws.close();
  process.exit(0);
}
main().catch(function (e) { console.error(e.message); process.exit(1); });
