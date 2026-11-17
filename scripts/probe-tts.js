/* TTS verification via CDP with real user gesture:
 * click PTT, release -> conversation scenario -> speak(response text).
 * Reports which speech path ran (system TTS vs murmur fallback), envelope
 * activity, and the speaking -> idle finish transition. */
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
  await sleep(2200);

  console.log('ttsAvailable     :', await evl('(function(){return !!(window.speechSynthesis && window.SpeechSynthesisUtterance);})()'));
  console.log('voices           :', await evl('(function(){return window.speechSynthesis ? window.speechSynthesis.getVoices().length : 0;})()'));

  /* real gesture: click PTT down/up */
  var rect = JSON.parse(await evl('JSON.stringify(document.getElementById("ptt").getBoundingClientRect())'));
  var px = Math.round(rect.x + rect.width / 2), py = Math.round(rect.y + rect.height / 2);
  await send(ws, ++i, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py });
  await send(ws, ++i, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 1 });
  await sleep(500);
  await send(ws, ++i, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 1 });
  console.log('clicked PTT; waiting for conversation to reach SPEAKING…');

  /* poll until speaking or timeout */
  var st = '', speakingAt = 0;
  for (var s = 0; s < 30; s++) {
    st = await evl('LAC.app.instance().sm.current');
    if (st === 'speaking') { speakingAt = Date.now(); break; }
    await sleep(300);
  }
  console.log('state            :', st);
  if (st !== 'speaking') { console.log('never reached speaking'); ws.close(); process.exit(1); }
  await sleep(2300);   // past the 1.7s watchdog window

  console.log('speech path      :', await evl('(function(){var a=LAC.app.instance().audio;return JSON.stringify({mode:a._speechMode,ttsStarted:a._ttsStarted,voice:a._voice,hasUtt:!!a._utt});})()'));
  var maxLevel = 0;
  for (var s2 = 0; s2 < 20; s2++) {
    var lv = parseFloat(await evl('LAC.app.instance().audio.speechLevel.toFixed(3)'));
    if (lv > maxLevel) { maxLevel = lv; }
    await sleep(150);
  }
  console.log('max speechLevel  :', maxLevel.toFixed(3));

  /* wait for natural finish -> idle */
  var finished = '';
  for (var s3 = 0; s3 < 40; s3++) {
    finished = await evl('(function(){var a=LAC.app.instance();return a.sm.current+"|"+a.audio.isSpeaking();})()');
    if (finished.indexOf('idle|false') >= 0) { break; }
    await sleep(400);
  }
  console.log('final state      :', finished);
  ws.close();
  process.exit(0);
}
main().catch(function (e) { console.error(e.message); process.exit(1); });
