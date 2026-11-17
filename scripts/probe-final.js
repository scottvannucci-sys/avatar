/* Final acceptance probes: keyboard shortcuts, kiosk mode, transcript fade. */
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
    encodeURIComponent('http://127.0.0.1:8090/?kiosk=1'), { method: 'PUT' });
  var t = await res.json();
  var ws = await connectWs(t.webSocketDebuggerUrl);
  var i = 0;
  function evl(expr) {
    return send(ws, ++i, 'Runtime.evaluate', { expression: expr, returnByValue: true }).then(function (r) { return r.result.value; });
  }
  await send(ws, ++i, 'Runtime.enable');
  await send(ws, ++i, 'Page.enable');
  await sleep(2200);

  console.log('kiosk body class :', await evl('document.body.className'));
  console.log('controls hidden  :', await evl('getComputedStyle(document.getElementById("controls")).display'));
  console.log('rotate hidden    :', await evl('getComputedStyle(document.getElementById("rotate")).display'));

  /* keyboard shortcut: press "4" -> speaking */
  await send(ws, ++i, 'Input.dispatchKeyEvent', { type: 'keyDown', key: '4', code: 'Numpad4', windowsVirtualKeyCode: 52 });
  await send(ws, ++i, 'Input.dispatchKeyEvent', { type: 'keyUp', key: '4', code: 'Numpad4', windowsVirtualKeyCode: 52 });
  await sleep(300);
  console.log('after key 4      :', await evl('LAC.app.instance().sm.current'));

  /* dev toggle key */
  await send(ws, ++i, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'd', windowsVirtualKeyCode: 68 });
  await send(ws, ++i, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'd', windowsVirtualKeyCode: 68 });
  await sleep(400);
  console.log('after key D      :', await evl('document.getElementById("devPanel") ? document.getElementById("devPanel").className : "none"'));

  /* transcript fade: inject a line, wait past the 7s fade, check class */
  await evl('LAC.app.instance().addTranscript("assistant", "fade test line")');
  await sleep(7600);
  console.log('transcript faded :', await evl('document.getElementById("transcript").className'));
  ws.close();
  process.exit(0);
}
main().catch(function (e) { console.error(e.message); process.exit(1); });
