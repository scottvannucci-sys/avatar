/* =========================================================================
 * Local AI Companion — util.js
 * Small helpers. Intentionally ES5-only (no arrow functions, let/const,
 * template literals, classes, Promise syntax, Map/Set, Object.assign...).
 * The Android 5.1 / Fire OS 5.7 stock browser is the oldest supported
 * runtime, so nothing in js/ may use ES2015+ syntax.
 * ========================================================================= */

var LAC = (typeof LAC !== 'undefined') ? LAC : {};
LAC.util = (function () {
  'use strict';

  var TAU = Math.PI * 2;
  var DPR_CAP = 2;          // never render above 2x device pixels
  var DPR_CAP_LOW = 1.25;   // tighter cap while in reduced-quality mode

  function clamp(v, min, max) {
    if (v < min) { return min; }
    if (v > max) { return max; }
    return v;
  }

  /* Frame-rate independent smoothing.
   * rate ~ time constant in seconds (0.12 = fast, 3 = very slow). */
  function damp(current, target, rate, dt) {
    var t = 1 - Math.exp(-dt / rate);
    return current + (target - current) * t;
  }

  /* Perceptual-ish curve: small input values stay visible. */
  function levelCurve(x) {
    x = clamp(x, 0, 1);
    return Math.pow(x, 0.62);
  }

  function randRange(min, max) {
    return min + Math.random() * (max - min);
  }

  /* Deterministic 0..1 noise: cheap layered sin hash — smooth enough for
   * "organic" drift, far cheaper than value-noise tables and allocation free. */
  function noise(x) {
    return (Math.sin(x * 1.13) * 0.5 +
            Math.sin(x * 2.71 + 1.7) * 0.3 +
            Math.sin(x * 5.37 + 4.2) * 0.2) * 0.5 + 0.5;
  }

  function smoothNoise(x) {
    return noise(x) * 0.65 + noise(x * 0.5 + 11.3) * 0.35;
  }

  /* HSL string without allocation-heavy join() */
  function hsla(h, s, l, a) {
    return 'hsla(' + (h | 0) + ',' + (s | 0) + '%,' + (l | 0) + '%,' + a + ')';
  }

  function rgba(r, g, b, a) {
    return 'rgba(' + (r | 0) + ',' + (g | 0) + ',' + (b | 0) + ',' + a + ')';
  }

  function hexToRgb(hex) {
    var h = hex.charAt(0) === '#' ? hex.substring(1) : hex;
    return {
      r: parseInt(h.substring(0, 2), 16),
      g: parseInt(h.substring(2, 4), 16),
      b: parseInt(h.substring(4, 6), 16)
    };
  }

  /* Linear interpolation between two hex colors, returns rgb string. */
  function mixHex(a, b, t) {
    var ca = hexToRgb(a);
    var cb = hexToRgb(b);
    return rgba(
      ca.r + (cb.r - ca.r) * t,
      ca.g + (cb.g - ca.g) * t,
      ca.b + (cb.b - ca.b) * t,
      1
    );
  }

  /* Mix two [r,g,b] arrays (used for per-state palette blending). */
  function mixRgb(a, b, t, alpha) {
    return rgba(
      a[0] + (b[0] - a[0]) * t,
      a[1] + (b[1] - a[1]) * t,
      a[2] + (b[2] - a[2]) * t,
      alpha === undefined ? 1 : alpha
    );
  }

  /* Mix two [h,s,l] triples in hue space (handles hue wraparound). */
  function mixHsl(a, b, t) {
    var dh = b[0] - a[0];
    if (dh > 180) { dh -= 360; }
    if (dh < -180) { dh += 360; }
    var h = a[0] + dh * t;
    if (h < 0) { h += 360; }
    if (h >= 360) { h -= 360; }
    return [h, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  }

  function easeInOut(t) {
    return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  }

  function easeOutCubic(t) {
    return 1 - Math.pow(1 - t, 3);
  }

  /* Hermite smoothstep between two edges. */
  function smoothstep(x, edge0, edge1) {
    var t = clamp((x - edge0) / (edge1 - edge0 || 1e-6), 0, 1);
    return t * t * (3 - 2 * t);
  }

  /* DOM shorthand: get element by id, optional create. */
  function el(id, optCreate) {
    var e = document.getElementById(id);
    if (!e && optCreate) {
      e = document.createElement(optCreate.tag || 'div');
      if (optCreate.id) { e.id = optCreate.id; }
      if (optCreate.cls) { e.className = optCreate.cls; }
      (optCreate.parent || document.body).appendChild(e);
    }
    return e;
  }

  function setText(id, text) {
    var e = typeof id === 'string' ? document.getElementById(id) : id;
    if (e && e.firstChild && e.firstChild.nodeType === 3) {
      e.firstChild.nodeValue = text;   // avoids layout churn vs textContent resets
    } else if (e) {
      e.textContent = text;
    }
  }

  /* requestAnimationFrame with a fallback (old WebKit prefixes). */
  var raf = (typeof window !== 'undefined') && (
    window.requestAnimationFrame ||
    window.webkitRequestAnimationFrame ||
    window.mozRequestAnimationFrame ||
    function (cb) { return window.setTimeout(cb, 33); }   // ~30fps fallback
  );
  raf = raf.bind(window);

  var caf = (typeof window !== 'undefined') && (
    window.cancelAnimationFrame ||
    window.webkitCancelAnimationFrame ||
    window.mozCancelAnimationFrame ||
    window.clearTimeout
  );
  caf = caf.bind(window);

  /* Canvas context: try to get a context without alpha for speed. */
  function make2d(canvas) {
    try {
      return canvas.getContext('2d', { alpha: false });
    } catch (e) {
      return canvas.getContext('2d');
    }
  }

  /* Safe rounded rect (old WebKit lacks ctx.roundRect). */
  function roundRectPath(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  /* Cheap number formatting for the dev panel. */
  function fmtMs(ms) {
    if (ms >= 100) { return (ms | 0) + 'ms'; }
    return (ms < 10 ? ms.toFixed(2) : ms.toFixed(1)) + 'ms';
  }

  function now() {
    return (performance && performance.now) ? performance.now() : Date.now();
  }

  return {
    TAU: TAU,
    DPR_CAP: DPR_CAP,
    DPR_CAP_LOW: DPR_CAP_LOW,
    clamp: clamp,
    damp: damp,
    levelCurve: levelCurve,
    randRange: randRange,
    noise: noise,
    smoothNoise: smoothNoise,
    hsla: hsla,
    rgba: rgba,
    hexToRgb: hexToRgb,
    mixHex: mixHex,
    mixRgb: mixRgb,
    mixHsl: mixHsl,
    easeInOut: easeInOut,
    easeOutCubic: easeOutCubic,
    smoothstep: smoothstep,
    el: el,
    setText: setText,
    raf: raf,
    caf: caf,
    make2d: make2d,
    roundRectPath: roundRectPath,
    fmtMs: fmtMs,
    now: now
  };
})();
