/* =========================================================================
 * Local AI Companion — avatar.js
 * The visual core. Pure Canvas 2D, zero per-frame allocations in steady
 * state, glow via pre-rendered sprites + 'lighter' compositing (no
 * ctx.filter / shadowBlur — both are far too slow on old Android).
 *
 * Layers, back to front:
 *   static nebula bg (cached offscreen) → dust → connection ripples →
 *   audio waveforms → hex containment ring → concentric arc rings →
 *   orbiting particles → core glow → orb → plasma surface → overlays
 *   (thinking spinner / scanline, executing progress ring, error flare)
 * ========================================================================= */

var LAC = (typeof LAC !== 'undefined') ? LAC : {};

LAC.avatar = (function (u) {
  'use strict';

  var HUE_STEPS = 12;              // sprite palette resolution (30° apart)

  /* ---- ring layout (fractions of core radius) ---- */
  var RINGS = [
    { frac: 1.42, speed: 0.32,  dir: 1,  w: 2.0, alpha: 0.50, hueOff: 0,   segs: [[0.00, 1.9], [2.40, 1.0]] },
    { frac: 1.66, speed: -0.21, dir: -1, w: 1.4, alpha: 0.34, hueOff: 16,  segs: [[0.60, 0.9], [2.20, 0.7], [3.60, 1.4]] },
    { frac: 1.92, speed: 0.13,  dir: 1,  w: 3.2, alpha: 0.20, hueOff: -14, segs: [[1.20, 2.6]] },
    { frac: 2.26, speed: -0.09, dir: -1, w: 2.4, alpha: 0.16, hueOff: 28,  segs: [[0.00, 0.5], [2.09, 0.5], [4.19, 0.5]] }
  ];

  /* waveform arcs (fraction of core radius) */
  var WAVES = [2.62, 3.05, 3.48];

  function Avatar(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext ? canvas.getContext('2d') : null;
    this.q = 3;                   // active quality preset
    this.clock = 0;               // persistent animation clock (never reset)
    this.phase = 0;               // accumulated ring rotation
    this.phase2 = 0;
    this.phase3 = 0;
    this.hexPhase = 0;
    this.spinPhase = 0;
    this.scanPhase = 0;

    this._sprites = null;         // lazy sprite palette
    this._bg = null;              // cached background
    this._bgW = 0;
    this._bgH = 0;

    /* particle pool (allocated once, subset active per quality) */
    this.particles = [];
    for (var i = 0; i < 34; i++) {
      this.particles.push({
        a: u.randRange(0, u.TAU),
        r: u.randRange(1.15, 2.55),      // orbit radius in core radii
        rv: u.randRange(0.85, 1.15),     // radius wobble scale
        sp: u.randRange(0.25, 0.85),     // angular speed
        sz: u.randRange(1.6, 4.2),
        hueOff: u.randRange(-30, 30),
        tw: u.randRange(0, u.TAU),       // twinkle phase
        tws: u.randRange(0.6, 2.2)
      });
    }

    /* ambient dust (allocated once) */
    this.dust = [];
    for (var j = 0; j < 22; j++) {
      this.dust.push({
        x: Math.random(), y: Math.random(),
        vx: u.randRange(-0.006, 0.006), vy: u.randRange(-0.004, 0.004),
        s: u.randRange(0.7, 2.0), al: u.randRange(0.04, 0.12), ph: u.randRange(0, u.TAU)
      });
    }

    /* ambient waveform history (synthetic, for IDLE breathing wave) */
    this._amb = new Float32Array(96);
    this._ambPos = 0;

    /* idle energy fluctuation */
    this._fluctTimer = u.randRange(2, 5);
    this._fluctEnv = 0;

    /* connection / completion ripples */
    this.ripples = [];
    for (var k = 0; k < 6; k++) { this.ripples.push({ on: false, r: 0, al: 0, hue: 190 }); }

    /* executing progress (set externally by app via setProgress) */
    this.progress = -1;           // -1 = no active task
    this.taskPulse = 0;

    /* smoothed audio levels (copied from audio service each frame) */
    this.micLevel = 0;
    this.speechLevel = 0;
    this.errorFlash = 0;          // brief flare when entering error
  }

  /* ---------------- quality ---------------- */

  Avatar.prototype.setQuality = function (q) {
    this.q = u.clamp(q | 0, 1, 3);
  };

  /* ---------------- external hooks ---------------- */

  Avatar.prototype.setLevels = function (mic, speech) {
    this.micLevel = mic;
    this.speechLevel = speech;
  };

  Avatar.prototype.setProgress = function (p) {   // -1 hides the progress ring
    this.progress = p;
  };

  Avatar.prototype.spawnRipple = function (hue) {
    for (var i = 0; i < this.ripples.length; i++) {
      var r = this.ripples[i];
      if (!r.on) {
        r.on = true; r.r = 0; r.al = 0.55; r.hue = hue || 190;
        return;
      }
    }
  };

  Avatar.prototype.flashError = function () {
    this.errorFlash = 1;
    this.spawnRipple(14);
  };

  /* ---------------- sprites ---------------- */

  /* Glow blob: soft radial light used for core halo, particles, wave nodes. */
  Avatar.prototype._makeGlow = function (size, hue, sat, hot) {
    var c = document.createElement('canvas');
    c.width = size; c.height = size;
    var g = c.getContext('2d');
    var r = size / 2;
    var gr = g.createRadialGradient(r, r, 0, r, r, r);
    if (hot) {
      gr.addColorStop(0, 'hsla(' + hue + ',55%,97%,0.95)');
      gr.addColorStop(0.14, 'hsla(' + hue + ',' + sat + '%,80%,0.75)');
      gr.addColorStop(0.38, 'hsla(' + hue + ',' + sat + '%,60%,0.30)');
      gr.addColorStop(0.7, 'hsla(' + hue + ',' + sat + '%,50%,0.10)');
      /* must terminate at 0: the sprite is a square bitmap, and any
       * residual edge alpha shows as a pulsating square behind the orb */
      gr.addColorStop(1, 'hsla(' + hue + ',' + sat + '%,50%,0)');
    } else {
      gr.addColorStop(0, 'hsla(' + hue + ',' + sat + '%,78%,0.85)');
      gr.addColorStop(0.35, 'hsla(' + hue + ',' + sat + '%,62%,0.32)');
      gr.addColorStop(1, 'hsla(' + hue + ',' + sat + '%,55%,0)');
    }
    g.fillStyle = gr;
    g.fillRect(0, 0, size, size);
    return c;
  };

  /* Solid orb with hot center (the "core ball" itself). */
  Avatar.prototype._makeOrb = function (size, hue, sat) {
    var c = document.createElement('canvas');
    c.width = size; c.height = size;
    var g = c.getContext('2d');
    var r = size / 2;
    var gr = g.createRadialGradient(r, r * 0.92, r * 0.05, r, r, r);
    gr.addColorStop(0, 'hsla(' + hue + ',50%,99%,1)');
    gr.addColorStop(0.22, 'hsla(' + hue + ',70%,86%,1)');
    gr.addColorStop(0.5, 'hsla(' + hue + ',' + sat + '%,62%,0.96)');
    gr.addColorStop(0.78, 'hsla(' + (hue + 8) + ',' + sat + '%,48%,0.55)');
    gr.addColorStop(1, 'hsla(' + (hue + 12) + ',' + sat + '%,45%,0)');
    g.fillStyle = gr;
    g.fillRect(0, 0, size, size);
    return c;
  };

  Avatar.prototype._buildSprites = function () {
    var glows = [];
    var orbs = [];
    for (var i = 0; i < HUE_STEPS; i++) {
      var h = i * 30;
      glows.push(this._makeGlow(128, h, 85, true));
      orbs.push(this._makeOrb(160, h, 88));
    }
    this._sprites = {
      glows: glows,
      orbs: orbs,
      dot: this._makeGlow(48, 190, 90, false)
    };
  };

  /* ---------------- background ---------------- */

  Avatar.prototype._buildBg = function (w, h, dpr) {
    dpr = Math.min(dpr || 1, 2);
    var pw = Math.max(2, Math.round(w * dpr));
    var ph = Math.max(2, Math.round(h * dpr));
    var c = document.createElement('canvas');
    c.width = pw; c.height = ph;
    var g = c.getContext('2d');
    var W = pw, H = ph;
    /* deep space base */
    var base = g.createLinearGradient(0, 0, W * 0.3, H);
    base.addColorStop(0, '#050a12');
    base.addColorStop(0.55, '#04070d');
    base.addColorStop(1, '#02040a');
    g.fillStyle = base;
    g.fillRect(0, 0, W, H);
    /* nebula blobs */
    blob(W * 0.28, H * 0.30, Math.max(W, H) * 0.45, '188,90%,60%', 0.055);
    blob(W * 0.78, H * 0.24, Math.max(W, H) * 0.40, '265,80%,60%', 0.05);
    blob(W * 0.55, H * 0.95, Math.max(W, H) * 0.5, '200,90%,55%', 0.04);
    blob(W * 0.9, H * 0.85, Math.max(W, H) * 0.35, '215,85%,55%', 0.035);
    /* corner vignette */
    var vig = g.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.35, W / 2, H / 2, Math.max(W, H) * 0.75);
    vig.addColorStop(0, 'rgba(0,0,0,0)');
    vig.addColorStop(1, 'rgba(0,0,0,0.42)');
    g.fillStyle = vig;
    g.fillRect(0, 0, W, H);
    this._bg = c;
    this._bgW = w;
    this._bgH = h;
    this._bgDpr = dpr;

    function blob(x, y, r, hsl, a) {
      var gr = g.createRadialGradient(x, y, 0, x, y, r);
      gr.addColorStop(0, 'hsla(' + hsl + ',' + a + ')');
      gr.addColorStop(1, 'hsla(' + hsl + ',0)');
      g.fillStyle = gr;
      g.fillRect(0, 0, W, H);
    }
  };

  /* ---------------- main render ---------------- */

  Avatar.prototype.render = function (ctx, w, h, dt, snapshot) {
    if (!this._sprites) { this._buildSprites(); }
    if (this._bgW !== w || this._bgH !== h) { this._buildBg(w, h, snapshot.dpr || 1); }

    this.clock += dt;
    var t = this.clock;
    var p = snapshot.profile;           // blended state profile
    var q = this.q;

    /* persistent phase accumulation (rotations survive state changes) */
    this.phase += dt * p.ringSpeed * p.ringDir;
    this.phase2 += dt * p.ringSpeed * 1.53 * p.ringDir;
    this.phase3 += dt * p.ringSpeed * 0.61 * -p.ringDir;
    this.hexPhase += dt * 0.10 * p.ringDir;
    this.spinPhase += dt * (p.name === 'thinking' ? 2.6 : 1.1);
    this.scanPhase += dt * 1.4;

    /* idle fluctuation bursts */
    this._fluctTimer -= dt;
    if (this._fluctTimer <= 0) { this._fluctTimer = u.randRange(3.5, 7); this._fluctEnv = 1; }
    this._fluctEnv = Math.max(0, this._fluctEnv - dt / 1.4);
    var fluct = Math.sin((1 - this._fluctEnv) * Math.PI) * this._fluctEnv;

    var mic = this.micLevel, spc = this.speechLevel;
    var act = Math.max(mic, spc);
    var actL = u.levelCurve(act);

    /* core radius in CSS px */
    var R = Math.min(w, h) * 0.5;
    var breathe = 0.5 + 0.5 * Math.sin(t * 1.37);
    var coreR = R * 0.205 * (1 + p.breathe * 0.055 * breathe + 0.10 * actL + 0.03 * fluct) * (1 + 0.03 * Math.sin(t * 2.1));
    var cx = w * 0.5, cy = h * 0.5;
    if (w > h) { cx = w * 0.5; }        // centered; HUD floats above corners

    var glowA = u.clamp(p.glow * (0.75 + 0.45 * actL + 0.25 * fluct) + this.errorFlash * 0.4, 0, 1.3);

    /* ---- 1. background (built at device-pixel resolution, drawn scaled) ---- */
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    if (this._bgW !== w || this._bgH !== h || this._bgDpr !== snapshot.dpr) {
      this._buildBg(w, h, snapshot.dpr || 1);
    }
    ctx.drawImage(this._bg, 0, 0, this._bg.width, this._bg.height, 0, 0, w, h);

    /* ---- 2. dust ---- */
    ctx.globalCompositeOperation = 'lighter';
    var dot = this._sprites.dot;
    var n = this.q === 3 ? this.dust.length : (this.q === 2 ? 12 : 6);
    for (var i = 0; i < n; i++) {
      var d = this.dust[i];
      d.x += d.vx * dt; d.y += d.vy * dt;
      if (d.x < -0.05) { d.x = 1.05; } else if (d.x > 1.05) { d.x = -0.05; }
      if (d.y < -0.05) { d.y = 1.05; } else if (d.y > 1.05) { d.y = -0.05; }
      var tw = 0.6 + 0.4 * Math.sin(t * 0.9 + d.ph);
      ctx.globalAlpha = d.al * tw;
      var ds = d.s * 6;
      ctx.drawImage(dot, d.x * w - ds / 2, d.y * h - ds / 2, ds, ds);
    }

    /* ---- 3. ripples ---- */
    for (var ri = 0; ri < this.ripples.length; ri++) {
      var rp = this.ripples[ri];
      if (!rp.on) { continue; }
      rp.r += dt * R * 0.55;
      rp.al -= dt * 0.5;
      if (rp.al <= 0 || rp.r > R * 1.6) { rp.on = false; continue; }
      ctx.globalAlpha = rp.al;
      ctx.strokeStyle = 'hsla(' + rp.hue + ',90%,65%,0.8)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cx, cy, rp.r, 0, u.TAU);
      ctx.stroke();
      ctx.globalAlpha = rp.al * 0.4;
      ctx.beginPath();
      ctx.arc(cx, cy, rp.r * 0.86, 0, u.TAU);
      ctx.stroke();
    }

    /* ---- 4. waveforms ---- */
    var segs = q === 3 ? 48 : (q === 2 ? 36 : 26);
    var ampBase = coreR * 0.62 * p.waveAmp;
    var wAlpha = 0.34 + 0.30 * actL;
    this._drawWave(ctx, cx, cy, coreR, snapshot, t, segs, ampBase, wAlpha, mic, spc, p, q);

    /* ---- 5. hex containment ring ---- */
    if (q >= 2 && snapshot.hexRing !== false) {
      this._drawHex(ctx, cx, cy, coreR * 2.10, t, p);
    }

    /* ---- 6. concentric rings ---- */
    this._drawRings(ctx, cx, cy, coreR, p, t, q);

    /* ---- 7. particles ---- */
    this._drawParticles(ctx, cx, cy, coreR, p, t, mic, spc, q, glowA, dt);

    /* ---- 8. core glow + orb ---- */
    this._drawCore(ctx, cx, cy, coreR, p, glowA, actL, t, q);

    /* ---- 9. overlays ---- */
    if (p.name === 'thinking') {
      this._drawThinking(ctx, cx, cy, coreR, t, p);
    }
    if (p.name === 'executing' || (this.progress >= 0 && p.name !== 'error')) {
      this._drawProgress(ctx, cx, cy, coreR, t, p);
    }
    if (p.name === 'error') {
      this._drawError(ctx, cx, cy, coreR, t);
    }

    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;

    /* decay transient */
    this.errorFlash = Math.max(0, this.errorFlash - dt * 1.6);
  };

  /* ---------------- waveform ---------------- */

  Avatar.prototype._drawWave = function (ctx, cx, cy, coreR, snapshot, t, segs, ampBase, alpha, mic, spc, p, q) {
    var sm = snapshot.sm;
    var wListen = sm ? sm.weight('listening') : 0;
    var wSpeak = sm ? sm.weight('speaking') : 0;
    var wIdle = Math.max(0, 1 - wListen - wSpeak);

    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';

    var count = p.waveCount;
    for (var wi = 0; wi < WAVES.length && wi < count; wi++) {
      var baseR = coreR * WAVES[wi];
      var arcSpan = u.TAU * (0.62 + 0.1 * ((wi + 1) % 2));   // open arcs, not circles
      var rot = this.phase * (0.4 + wi * 0.23) + wi * 2.1;

      /* source mixing: mic while listening, speech while speaking, ambient otherwise */
      var hist = snapshot.waveMic;
      var gain = mic;
      var srcA = wListen;
      if (wSpeak > wListen) { hist = snapshot.waveSpeech; gain = spc; srcA = wSpeak; }
      if (wIdle > 0.5) { hist = snapshot.waveAmb; gain = 0; srcA = 0; }

      ctx.strokeStyle = 'hsla(' + (p.hue + wi * 10) + ',90%,68%,1)';
      ctx.globalAlpha = alpha * (0.55 + 0.45 * Math.max(srcA, wIdle * 0.5));
      ctx.lineWidth = wi === 0 ? 2.2 : 1.4;

      ctx.beginPath();
      var step = arcSpan / segs;
      for (var s = 0; s <= segs; s++) {
        var f = s / segs;
        var ang = rot + f * arcSpan - arcSpan / 2;
        var hi = Math.min(95, ((f * 96) | 0));
        var v = hist ? hist[hi] : 0;
        /* idle: gentle synthetic ripple; active: history-driven */
        var env = Math.sin(f * Math.PI);   // fade wave tips
        var rad = baseR * (1 + 0.03 * Math.sin(t * 1.3 + f * 9 + wi))
                + (v * ampBase + (srcA === 0 ? 0.16 * ampBase * (0.5 + 0.5 * Math.sin(t * 0.8 + f * 12 + wi * 2)) : 0)) * env;
        var x = cx + Math.cos(ang) * rad;
        var y = cy + Math.sin(ang) * rad;
        if (s === 0) { ctx.moveTo(x, y); } else { ctx.lineTo(x, y); }
      }
      ctx.stroke();

      /* bright node travelling along the arc */
      if (q >= 2) {
        var nf = 0.5 + 0.5 * Math.sin(t * (0.9 + wi * 0.35) + wi * 3);
        var na = rot + nf * arcSpan - arcSpan / 2;
        var nv = hist ? hist[Math.min(95, ((nf * 96) | 0))] : 0;
        var nr = baseR + (nv * ampBase) * Math.sin(nf * Math.PI);
        var ns = coreR * 0.16;
        ctx.globalAlpha = 0.75;
        ctx.drawImage(this._sprites.dot, cx + Math.cos(na) * nr - ns / 2, cy + Math.sin(na) * nr - ns / 2, ns, ns);
      }
    }
  };

  /* ---------------- hex containment ring ---------------- */

  Avatar.prototype._drawHex = function (ctx, cx, cy, r, t, p) {
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 0.10 + 0.05 * Math.sin(t * 0.9);
    ctx.strokeStyle = 'hsla(' + p.hue2 + ',80%,70%,1)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    var n = 6;
    for (var i = 0; i <= n; i++) {
      var a0 = this.hexPhase + (i - 0.5) * u.TAU / n;
      var a1 = this.hexPhase + (i + 0.5) * u.TAU / n;
      var x0 = cx + Math.cos(a0) * r, y0 = cy + Math.sin(a0) * r;
      var x1 = cx + Math.cos(a1) * r, y1 = cy + Math.sin(a1) * r;
      var mx = (x0 + x1) / 2 + Math.cos((a0 + a1) / 2) * r * 0.16;
      var my = (y0 + y1) / 2 + Math.sin((a0 + a1) / 2) * r * 0.16;
      if (i === 0) { ctx.moveTo(x0, y0); }
      ctx.quadraticCurveTo(mx, my, x1, y1);
    }
    ctx.stroke();

    /* hex vertex nodes */
    for (var v = 0; v < n; v++) {
      var va = this.hexPhase + v * u.TAU / n;
      var vs = 7;
      ctx.globalAlpha = 0.35 + 0.2 * Math.sin(t * 1.7 + v * 1.1);
      ctx.drawImage(this._sprites.dot, cx + Math.cos(va) * r - vs / 2, cy + Math.sin(va) * r - vs / 2, vs, vs);
    }
  };

  /* ---------------- concentric rings ---------------- */

  Avatar.prototype._drawRings = function (ctx, cx, cy, coreR, p, t, q) {
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    var nRings = q === 1 ? 3 : RINGS.length;
    for (var i = 0; i < nRings; i++) {
      var cfg = RINGS[i];
      var ph = [this.phase, this.phase2, this.phase3, this.hexPhase * 4][i % 4];
      var spread = p.ringSpread * (1 + 0.02 * Math.sin(t * 0.9 + i * 1.7));
      var r = coreR * cfg.frac * spread;
      var hue = p.hue + cfg.hueOff;
      ctx.lineWidth = cfg.w;
      ctx.strokeStyle = 'hsla(' + hue + ',85%,64%,1)';
      ctx.globalAlpha = cfg.alpha * (0.8 + 0.2 * Math.sin(t * 1.1 + i));

      var segs = cfg.segs;
      for (var s2 = 0; s2 < segs.length; s2++) {
        ctx.beginPath();
        ctx.arc(cx, cy, r, ph + segs[s2][0], ph + segs[s2][0] + segs[s2][1]);
        ctx.stroke();
      }

      /* faint full circle under the segments (depth) */
      ctx.globalAlpha = cfg.alpha * 0.22;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, u.TAU);
      ctx.stroke();

      /* segment end-caps glow dots */
      if (q >= 2) {
        for (var e = 0; e < segs.length; e++) {
          var ea = ph + segs[e][0] + segs[e][1];
          var ex = cx + Math.cos(ea) * r, ey = cy + Math.sin(ea) * r;
          var es = cfg.w * 3.2;
          ctx.globalAlpha = cfg.alpha * 0.9;
          ctx.drawImage(this._sprites.dot, ex - es / 2, ey - es / 2, es, es);
        }
      }
    }
  };

  /* ---------------- particles ---------------- */

  Avatar.prototype._drawParticles = function (ctx, cx, cy, coreR, p, t, mic, spc, q, glowA, dt) {
    ctx.globalCompositeOperation = 'lighter';
    var maxP = q === 3 ? 34 : (q === 2 ? 20 : 10);
    var orbitBoost = p.orbit * (1 + 0.8 * Math.max(mic, spc));
    var g = this._sprites.glows[this._hueIdx(p.hue2)];
    for (var i = 0; i < maxP; i++) {
      var pt = this.particles[i];
      pt.a += dt * pt.sp * orbitBoost;    // in-place update, no allocation
      var rr = coreR * pt.r * pt.rv * (1 + 0.10 * Math.sin(t * 0.7 + pt.tw));
      var x = cx + Math.cos(pt.a) * rr;
      var y = cy + Math.sin(pt.a) * rr * 0.96;   // slightly elliptical = depth
      var tw = 0.55 + 0.45 * Math.sin(t * pt.tws + pt.tw);
      var s = pt.sz * 5 * (0.8 + 0.4 * tw);
      ctx.globalAlpha = 0.5 * tw * glowA;
      ctx.drawImage(g, x - s / 2, y - s / 2, s, s);
    }
  };

  /* ---------------- core ---------------- */

  Avatar.prototype._hueIdx = function (hue) {
    var h = ((hue % 360) + 360) % 360;
    return Math.round(h / 30) % HUE_STEPS;
  };

  Avatar.prototype._drawCore = function (ctx, cx, cy, coreR, p, glowA, actL, t, q) {
    var spr = this._sprites;
    var hi = this._hueIdx(p.hue);
    var frac = (((p.hue % 360) + 360) % 360) / 30 - Math.floor((((p.hue % 360) + 360) % 360) / 30);
    var hi2 = (hi + 1) % HUE_STEPS;

    ctx.globalCompositeOperation = 'lighter';

    /* halo */
    var halo = coreR * 4.6 * (1 + 0.05 * Math.sin(t * 1.9));
    ctx.globalAlpha = u.clamp(glowA * 0.55, 0, 1);
    ctx.drawImage(spr.glows[hi], cx - halo / 2, cy - halo / 2, halo, halo);
    if (q >= 3 && spr.glows[hi2] && frac > 0.15) {
      ctx.globalAlpha = u.clamp(glowA * 0.55 * frac, 0, 1);
      ctx.drawImage(spr.glows[hi2], cx - halo / 2, cy - halo / 2, halo, halo);
    }

    /* orb body */
    var orbD = coreR * 2.05;
    ctx.globalAlpha = 0.96;
    ctx.drawImage(spr.orbs[hi], cx - orbD / 2, cy - orbD / 2, orbD, orbD);
    if (q >= 3 && frac > 0.15) {
      ctx.globalAlpha = 0.96 * frac;
      ctx.drawImage(spr.orbs[hi2], cx - orbD / 2, cy - orbD / 2, orbD, orbD);
    }

    /* plasma surface: rotating energy bands, clipped to the orb */
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, coreR * 0.97, 0, u.TAU);
    ctx.clip();
    ctx.globalAlpha = 0.30;
    ctx.lineWidth = coreR * 0.10;
    ctx.strokeStyle = 'hsla(' + (p.hue + 14) + ',95%,72%,0.8)';
    for (var b = 0; b < 2; b++) {
      var dir = b === 0 ? 1 : -1;
      var rx = coreR * (1.15 + 0.25 * Math.sin(t * 0.6 + b * 2));
      var ry = coreR * (0.32 + 0.10 * Math.sin(t * 0.83 + b));
      var ra = this.phase * dir * 1.7 + b * 1.8;
      ctx.beginPath();
      ellipsePath(ctx, cx, cy, rx, ry, ra);   // bezier ellipse: old-WebKit safe
      ctx.stroke();
    }
    /* inner swirl arcs */
    ctx.lineWidth = coreR * 0.07;
    ctx.strokeStyle = 'hsla(' + p.hue2 + ',90%,80%,0.7)';
    for (var s3 = 0; s3 < 3; s3++) {
      var a0 = t * 1.9 * (s3 % 2 ? -1 : 1) + s3 * 2.1;
      ctx.globalAlpha = 0.22;
      ctx.beginPath();
      ctx.arc(cx, cy, coreR * (0.38 + s3 * 0.17), a0, a0 + 1.5);
      ctx.stroke();
    }
    ctx.restore();

    /* hot center */
    var hotD = coreR * (1.05 + 0.10 * actL + 0.05 * Math.sin(t * 2.6));
    ctx.globalAlpha = 0.85;
    ctx.drawImage(spr.glows[hi], cx - hotD / 2, cy - hotD / 2, hotD, hotD);
  };

  /* ---------------- overlays ---------------- */

  /* Approximate ellipse from 4 bezier arcs (kappa 0.5523). Old WebKit
   * (Fire OS 5 stock browser) lacks ctx.ellipse, so we never call it. */
  function ellipsePath(ctx, cx, cy, rx, ry, rot) {
    var K = 0.5523;
    var c = Math.cos(rot), s = Math.sin(rot);
    ctx.moveTo(cx + c * rx, cy + s * rx);
    ctx.bezierCurveTo(
      cx + c * rx - s * ry * K, cy + s * rx + c * ry * K,
      cx - c * rx - s * ry * K, cy - s * rx + c * ry * K,
      cx - c * rx, cy - s * rx);
    ctx.bezierCurveTo(
      cx - c * rx + s * ry * K, cy - s * rx - c * ry * K,
      cx + c * rx + s * ry * K, cy + s * rx - c * ry * K,
      cx + c * rx, cy + s * rx);
  }

  /* THINKING: orbiting spinner + scan line + slight core dim */
  Avatar.prototype._drawThinking = function (ctx, cx, cy, coreR, t, p) {
    ctx.globalCompositeOperation = 'lighter';
    var r = coreR * 1.22;
    for (var i = 0; i < 3; i++) {
      var a = this.spinPhase + i * (u.TAU / 3);
      var x = cx + Math.cos(a) * r;
      var y = cy + Math.sin(a) * r;
      var s = coreR * 0.34 * (0.7 + 0.3 * Math.sin(t * 4 + i * 2));
      ctx.globalAlpha = 0.85;
      ctx.drawImage(this._sprites.dot, x - s / 2, y - s / 2, s, s);
    }
    /* scan line sweeping the core */
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, coreR * 0.95, 0, u.TAU);
    ctx.clip();
    var sy = cy + Math.sin(this.scanPhase) * coreR * 0.8;
    var grad = ctx.createLinearGradient(cx - coreR, sy, cx + coreR, sy);
    grad.addColorStop(0, 'hsla(' + p.hue2 + ',90%,75%,0)');
    grad.addColorStop(0.5, 'hsla(' + p.hue2 + ',90%,80%,0.5)');
    grad.addColorStop(1, 'hsla(' + p.hue2 + ',90%,75%,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(cx - coreR, sy - coreR * 0.06, coreR * 2, coreR * 0.12);
    ctx.restore();
  };

  /* EXECUTING: progress ring + orbiting data ticks */
  Avatar.prototype._drawProgress = function (ctx, cx, cy, coreR, t, p) {
    var prog = u.clamp(this.progress, 0, 1);
    var r = coreR * 1.62;
    var a0 = -Math.PI / 2;
    ctx.globalCompositeOperation = 'lighter';
    /* track */
    ctx.globalAlpha = 0.16;
    ctx.lineWidth = 4;
    ctx.strokeStyle = 'hsla(' + p.hue + ',70%,70%,1)';
    ctx.beginPath();
    ctx.arc(cx, cy, r, a0 + 0.26, a0 + u.TAU * 0.75 + 0.26);
    ctx.stroke();
    /* fill */
    if (prog > 0) {
      ctx.globalAlpha = 0.9;
      ctx.lineWidth = 4.5;
      ctx.strokeStyle = 'hsla(168,95%,62%,1)';
      ctx.beginPath();
      ctx.arc(cx, cy, r, a0 + 0.26, a0 + 0.26 + u.TAU * 0.75 * prog);
      ctx.stroke();
      /* head glow */
      var ha = a0 + 0.26 + u.TAU * 0.75 * prog;
      var hs = coreR * 0.5;
      ctx.globalAlpha = 0.9;
      ctx.drawImage(this._sprites.dot, cx + Math.cos(ha) * r - hs / 2, cy + Math.sin(ha) * r - hs / 2, hs, hs);
    }
    /* data ticks orbiting */
    var n = 8;
    for (var i = 0; i < n; i++) {
      var ta = this.phase * 3 + i * u.TAU / n;
      var r1 = r * 1.06, r2 = r * (i % 2 ? 1.13 : 1.10);
      ctx.globalAlpha = 0.35 + 0.25 * Math.sin(t * 3 + i);
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = 'hsla(' + p.hue + ',90%,75%,1)';
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(ta) * r1, cy + Math.sin(ta) * r1);
      ctx.lineTo(cx + Math.cos(ta) * r2, cy + Math.sin(ta) * r2);
      ctx.stroke();
    }
  };

  /* ERROR: slow warning ripple + dimmed flare */
  Avatar.prototype._drawError = function (ctx, cx, cy, coreR, t) {
    ctx.globalCompositeOperation = 'lighter';
    var pulse = 0.5 + 0.5 * Math.sin(t * 2.2);
    ctx.globalAlpha = 0.10 + 0.10 * pulse;
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'hsla(14,90%,60%,1)';
    ctx.beginPath();
    ctx.arc(cx, cy, coreR * 2.4, 0, u.TAU);
    ctx.stroke();
    ctx.globalAlpha = 0.28 + 0.2 * pulse;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(cx, cy, coreR * 1.7, 0, u.TAU);
    ctx.stroke();
  };

  return {
    Avatar: Avatar
  };
})(LAC.util);
