/* Node harness: boots the real app modules against a functional fake DOM,
 * plays the mock conversation scenario with real timers, and dumps what
 * the bus + DOM actually did. Finds why mock scenarios show nothing. */
'use strict';
var fs = require('fs');

/* ---- minimal but functional fake DOM ---- */
function El(tag) {
  this.tagName = (tag || 'div').toUpperCase();
  this.children = [];
  this.style = {};
  this.className = '';
  this.attributes = {};
  this._text = '';
  this.parentNode = null;
  this.scrollHeight = 0;
}
El.prototype.appendChild = function (c) { c.parentNode = this; this.children.push(c); return c; };
El.prototype.removeChild = function (c) {
  var i = this.children.indexOf(c);
  if (i >= 0) { this.children.splice(i, 1); }
  return c;
};
El.prototype.setAttribute = function (k, v) { this.attributes[k] = v; };
El.prototype.getAttribute = function (k) { return this.attributes[k]; };
Object.defineProperty(El.prototype, 'textContent', {
  get: function () { return this._text; },
  set: function (v) { this._text = String(v); this.children = []; }
});
Object.defineProperty(El.prototype, 'firstChild', {
  get: function () { return this.children[0] || null; }
});
El.prototype.getContext = function () { return stubCtx(); };

/* recording no-op 2D context */
function stubCtx() {
  var grad = { addColorStop: function () {} };
  var ctx = {
    canvas: null,
    globalAlpha: 1, globalCompositeOperation: 'source-over',
    fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: '', font: '',
    setTransform: function () {}, save: function () {}, restore: function () {},
    beginPath: function () {}, closePath: function () {},
    moveTo: function () {}, lineTo: function () {},
    quadraticCurveTo: function () {}, bezierCurveTo: function () {},
    arc: function () {}, rect: function () {},
    fill: function () {}, stroke: function () {},
    fillRect: function () {}, clearRect: function () {},
    drawImage: function () {}, clip: function () {},
    createRadialGradient: function () { return grad; },
    createLinearGradient: function () { return grad; }
  };
  return ctx;
}

var ids = {};
function elById(id) {
  if (!ids[id]) { ids[id] = new El(id === 'cv' ? 'canvas' : 'div'); }
  return ids[id];
}

var listeners = {};
var g = {
  addEventListener: function (t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
  removeEventListener: function () {},
  setTimeout: setTimeout, clearTimeout: clearTimeout,
  setInterval: setInterval, clearInterval: clearInterval,
  location: { protocol: 'http:', search: '?mock=conversation', hostname: 'localhost' },
  navigator: {}, devicePixelRatio: 1, innerWidth: 1920, innerHeight: 1200,
  requestAnimationFrame: function (cb) { return setTimeout(cb, 16); },
  cancelAnimationFrame: function (id) { clearTimeout(id); },
  performance: require('perf_hooks').performance,
  console: console,
  document: {
    readyState: 'complete', hidden: false,
    addEventListener: function () {},
    getElementById: elById,
    createElement: function (t) { return new El(t); },
    body: new El('body'),
    documentElement: new El('html')
  }
};
g.window = g; g.self = g;
Object.defineProperty(global, 'window', { value: g, configurable: true });
Object.defineProperty(global, 'navigator', { value: g.navigator, configurable: true });
Object.defineProperty(global, 'location', { value: g.location, configurable: true });
Object.defineProperty(global, 'performance', { value: g.performance, configurable: true });
global.document = g.document;

/* ---- load modules ---- */
var files = ['util.js', 'events.js', 'audio.js', 'state.js', 'render.js', 'avatar.js', 'mock.js', 'adapters.js', 'dev.js', 'app.js'];
files.forEach(function (f) {
  (0, eval)(fs.readFileSync('js/' + f, 'utf8'));
});

/* wait for boot + scenario, then report */
setTimeout(function () {
  var app = LAC.app.instance();
  if (!app) { console.log('APP NEVER BOOTED'); process.exit(1); }
  console.log('state:', app.sm.current, '| transport:', app.transport.name, '| connected:', app.transport.connected);
  console.log('scenario running:', app.transport.isRunning());
  var box = ids['transcript'];
  console.log('transcript lines:', box ? box.children.length : 'NO BOX');
  if (box) {
    box.children.forEach(function (c) { console.log('  -', c.className, ':', c._text.slice(0, 50)); });
  }
  var toast = ids['toast'];
  console.log('toasts:', toast ? toast.children.length : 0);
  process.exit(0);
}, 3500);
