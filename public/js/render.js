/* =========================================================================
 * Local AI Companion — render.js
 * Canvas engine: sizing/DPR, the rAF loop, adaptive quality, visibility
 * pause, and the performance governor that watches real frame cost.
 * ========================================================================= */

var LAC = (typeof LAC !== 'undefined') ? LAC : {};

LAC.render = (function (u) {
  'use strict';

  /* Quality presets. level 3 = full, 1 = minimal (auto-selected). */
  var QUALITY = {
    3: { particles: 34, dust: 22, waveSegs: 48, rings: 4, hexRing: true, spriteFade: true, dprCap: u.DPR_CAP },
    2: { particles: 20, dust: 12, waveSegs: 36, rings: 4, hexRing: true, spriteFade: false, dprCap: u.DPR_CAP_LOW },
    1: { particles: 10, dust: 6,  waveSegs: 26, rings: 3, hexRing: false, spriteFade: false, dprCap: 1 }
  };

  function Engine(canvas, bus) {
    this.canvas = canvas;
    this.bus = bus;
    this.ctx = u.make2d(canvas);
    this.w = 1;
    this.h = 1;
    this.dpr = 1;

    this.quality = 3;
    this.qualityManual = false;   // dev panel override stops the governor

    /* perf stats (EMAs, updated per frame) */
    this.fps = 60;
    this.frameMs = 4;
    this._emaFps = 60;
    this._emaCost = 4;
    this._lastQualityChange = 0;
    this._slowFrames = 0;
    this.visible = true;
    this._rafId = 0;
    this._last = 0;
    this._running = false;
    this._cb = null;

    var self = this;
    this._onResize = function () { self.resize(); };
    this._onVis = function () { self._visibility(); };
    window.addEventListener('resize', this._onResize);
    document.addEventListener('visibilitychange', this._onVis);

    /* Size immediately: some environments (kiosk webviews, headless,
     * Fire OS Silk) never fire a resize event after load. */
    this.resize();
  }

  Engine.QUALITY = QUALITY;

  Engine.prototype.destroy = function () {
    window.removeEventListener('resize', this._onResize);
    document.removeEventListener('visibilitychange', this._onVis);
    this.stop();
  };

  Engine.prototype.setQuality = function (q, manual) {
    q = u.clamp(q | 0, 1, 3);
    if (manual !== undefined) { this.qualityManual = !!manual; }
    if (q === this.quality) { return; }
    this.quality = q;
    this._lastQualityChange = u.now();
    this.resize();               // dpr cap may change
    if (this.onQualityChange) { this.onQualityChange(q); }
  };

  Engine.prototype.resize = function () {
    var cap = QUALITY[this.quality].dprCap;
    var dpr = window.devicePixelRatio || 1;
    if (dpr > cap) { dpr = cap; }
    this.dpr = dpr;
    var w = this.canvas.clientWidth || window.innerWidth;
    var h = this.canvas.clientHeight || window.innerHeight;
    if (w < 2) { w = 2; }
    if (h < 2) { h = 2; }
    this.w = w;
    this.h = h;
    var pw = Math.round(w * dpr);
    var ph = Math.round(h * dpr);
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw;
      this.canvas.height = ph;
    }
    /* draw in CSS pixel space regardless of backing resolution */
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  Engine.prototype._visibility = function () {
    if (document.hidden) {
      this.visible = false;
      this.stop();               // zero CPU while backgrounded
    } else {
      this.visible = true;
      if (this._cb) { this.start(this._cb); }
    }
  };

  Engine.prototype.start = function (frameCb) {
    this._cb = frameCb;
    /* catch late layout: canvas may size after boot (fonts, viewport setup) */
    this.resize();
    if (this._running) { return; }
    this._running = true;
    this._last = u.now();
    var self = this;
    function loop(t) {
      if (!self._running) { return; }
      self._rafId = u.raf(loop);
      /* cheap per-frame layout guard (two property reads) */
      if (self.canvas.clientWidth !== self.w || self.canvas.clientHeight !== self.h) {
        self.resize();
      }
      var now = u.now();
      var rawDt = (now - self._last) / 1000;
      self._last = now;
      /* clamp dt: tab switches / GC pauses must not teleport animations */
      var dt = u.clamp(rawDt, 0.001, 0.05);
      if (rawDt > 0.05) { self._slowFrames++; }

      var t0 = u.now();
      frameCb(dt, self);
      var cost = u.now() - t0;

      /* perf EMAs */
      self._emaCost = self._emaCost * 0.92 + cost * 0.08;
      self._emaFps = self._emaFps * 0.95 + (1 / Math.max(dt, 0.001)) * 0.05;
      self.frameMs = self._emaCost;
      self.fps = Math.round(self._emaFps);

      self._govern(now);
    }
    this._rafId = u.raf(loop);
  };

  Engine.prototype.stop = function () {
    this._running = false;
    if (this._rafId) { u.caf(this._rafId); this._rafId = 0; }
  };

  /* Adaptive quality governor: downgrade when frame cost stays high,
   * upgrade again when there is sustained headroom. Cooldown prevents
   * thrashing. Skipped entirely when the user pinned quality. */
  Engine.prototype._govern = function (now) {
    if (this.qualityManual) { return; }
    if (now - this._lastQualityChange < 4000) { return; }
    var cost = this._emaCost;
    if (cost > 24 && this.quality > 1) {
      this.setQuality(this.quality - 1, false);
    } else if (cost < 13 && this.quality < 3 && this._slowFrames < 3) {
      this.setQuality(this.quality + 1, false);
    }
    if (this._slowFrames > 8) { this._slowFrames = 0; }
  };

  return {
    Engine: Engine,
    QUALITY: QUALITY
  };
})(LAC.util);
