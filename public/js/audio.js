/* =========================================================================
 * Local AI Companion — audio.js
 * Single source of two levels the avatar animates to:
 *   micLevel    0..1  — real microphone via getUserMedia + (WebAudio | legacy)
 *                       or a smooth pseudo-random simulation
 *   speechLevel 0..1  — playback amplitude. Real <audio> analysis when the
 *                       platform allows it; otherwise the same envelope the
 *                       eventual TTS stream will produce (syllable bursts).
 *
 * The Fire tablet path: mic only works on HTTPS (secure origin) and its old
 * WebKit lacks MediaStreamAudioSourceNode reliability, so we fall back to a
 * native WebAudioScriptProcessor-free "AnalyserNode" if present, else to
 * simulation — always animating, never erroring.
 * ========================================================================= */

var LAC = (typeof LAC !== 'undefined') ? LAC : {};

LAC.audio = (function (u) {
  'use strict';

  function AudioService(bus) {
    this.bus = bus;

    /* smoothed outputs consumed by the renderer */
    this.micLevel = 0;
    this.speechLevel = 0;

    /* raw instantaneous values (pre-smoothing) */
    this._micRaw = 0;
    this._speechRaw = 0;

    /* simulation state */
    this._simMic = true;         // simulate mic until real capture confirmed
    this._micSimSeed = Math.random() * 100;
    this._speechSimSeed = Math.random() * 100;
    this._speaking = false;      // synthetic speech envelope active
    this._speechBurst = 0;       // current syllable burst energy 0..1
    this._speechBurstTimer = 0;
    this._speechGap = 0;

    /* real capture state */
    this._stream = null;
    this._ctx = null;
    this._analyser = null;
    this._micData = null;
    this._micAvailable = false;
    this._micRequested = false;
    this._micFailed = false;

    /* playback analysis */
    this._audioEl = null;
    this._spAnalyser = null;
    this._spData = null;
    this._speechSourceIsReal = false;

    /* level history ring for the waveform (per source) */
    this._histMic = new Float32Array(96);
    this._histSpeech = new Float32Array(96);
    this._histPos = 0;

    this._devMicSimLevel = 0;    // dev panel override
    this._devMicSim = false;

    /* audible speech synth (WebAudio, optional — no backend needed) */
    this._speechSound = true;
    this._synth = null;

    /* Web Speech API (system TTS) state */
    this._speechMode = 'sim';     // 'sim' = murmur synth, 'tts' = real speech
    this._utt = null;
    this._ttsStarted = false;
    this._ttsKA = null;           // keepalive interval (Chrome 15 s pause bug)
    this._voice = null;
  }

  AudioService.prototype.attachBus = function (bus) { this.bus = bus; };

  /* ---------------- lifecycle ---------------- */

  AudioService.prototype.update = function (dt, clock) {
    var micRaw, speechRaw, k;

    /* ---- microphone ---- */
    if (this._muted) {
      micRaw = 0;
    } else if (this._devMicSim) {
      micRaw = this._devMicSimLevel;
    } else if (this._micAvailable && this._analyser) {
      this._analyser.getByteTimeDomainData(this._micData);
      micRaw = rmsFromBytes(this._micData);
    } else if (this._pttHold) {
      micRaw = 0.35 + 0.65 * u.smoothNoise(clock * 3.1 + 7 + (this._pttSeed || 0));
    } else if (this._simMic) {
      /* organic pseudo speech: layered noise gated into word-ish bursts */
      var n = u.smoothNoise(clock * 0.9 + this._micSimSeed);
      var gate = u.smoothNoise(clock * 2.3 + 50 + this._micSimSeed);
      micRaw = n * (0.25 + 0.75 * u.smoothstep(gate, 0.35, 0.75));
      micRaw *= 0.9;
    } else {
      micRaw = 0;
    }

    /* ---- speech / playback ---- */
    if (this._speaking) {
      if (this._speechSourceIsReal && this._spAnalyser) {
        this._spAnalyser.getByteTimeDomainData(this._spData);
        speechRaw = rmsFromBytes(this._spData) * 2.4;
      } else if (this._speechMode === 'tts') {
        /* real speech: bursts kicked by word-boundary events, with a
         * living floor so the visuals never go flat between words */
        this._speechBurst = Math.max(0, this._speechBurst - dt * 2.4);
        var floor = this._ttsStarted ? 0.22 : 0.05;
        var wobT = 0.82 + 0.18 * u.noise(clock * 11 + this._speechSimSeed);
        speechRaw = Math.max(this._speechBurst, floor) * wobT;
      } else {
        /* syllable envelope: bursts of energy with short gaps */
        this._speechBurstTimer -= dt;
        if (this._speechBurstTimer <= 0) {
          if (this._speechGap > 0) {
            this._speechGap = 0;
            this._speechBurstTimer = u.randRange(0.04, 0.12);
            this._speechBurst = 0;
          } else {
            this._speechGap = u.randRange(0.02, 0.09);
            this._speechBurstTimer = this._speechGap;
            this._speechBurst = u.randRange(0.35, 1.0);
          }
        }
        var wobble = 0.82 + 0.18 * u.noise(clock * 14 + this._speechSimSeed);
        speechRaw = this._speechBurst * wobble;
      }
    } else {
      speechRaw = 0;
    }

    /* ---- smoothing (asymmetric: attack fast, release slower) ---- */
    k = micRaw > this.micLevel ? 18 : 9;      // time-constants per second
    this.micLevel += (micRaw - this.micLevel) * (1 - Math.exp(-k * dt));
    k = speechRaw > this.speechLevel ? 22 : 10;
    this.speechLevel += (speechRaw - this.speechLevel) * (1 - Math.exp(-k * dt));

    this._micRaw = micRaw;
    this._speechRaw = speechRaw;

    /* drive the audible synth with the same envelope the visuals use */
    if (this._synth) {
      this._modSynth(speechRaw, clock);
    }

    /* history ring for waveforms */
    this._histMic[this._histPos] = u.levelCurve(this.micLevel);
    this._histSpeech[this._histPos] = u.levelCurve(this.speechLevel);
    this._histPos = (this._histPos + 1) % 96;

    /* emit throttled events (10 Hz) for HUD meter + future consumers */
    this._emitTimer = (this._emitTimer || 0) + dt;
    if (this._emitTimer >= 0.1) {
      this._emitTimer = 0;
      if (this.bus) {
        this.bus.emit('assistant.audio_level', {
          source: 'mic', level: Math.round(this.micLevel * 100) / 100
        });
        if (this._speaking) {
          this.bus.emit('assistant.audio_level', {
            source: 'speech', level: Math.round(this.speechLevel * 100) / 100
          });
        }
      }
    }
  };

  /* Latest 96 samples of mic history, oldest first. Fills `out`. */
  AudioService.prototype.getWaveform = function (source, out) {
    var src = source === 'speech' ? this._histSpeech : this._histMic;
    var n = src.length;
    for (var i = 0; i < out.length && i < n; i++) {
      out[i] = src[(this._histPos + i) % n];
    }
    return out;
  };

  function rmsFromBytes(bytes) {
    /* bytes are unsigned 8-bit centered at 128 */
    var sum = 0, v;
    /* stride 2: cheaper, perceptually identical */
    for (var i = 0; i < bytes.length; i += 2) {
      v = (bytes[i] - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / (bytes.length / 2)) * 2.2;
  }

  /* ---------------- microphone capture ---------------- */

  /* Returns true if real capture started. Never throws.
   * onReady (optional) fires when the stream is live — used to start a
   * pending recording when permission resolves mid-hold. */
  AudioService.prototype.enableRealMic = function (onReady) {
    if (this._micAvailable) {
      if (onReady) { onReady(); }
      return true;
    }
    if (this._micFailed) { return false; }
    var self = this;
    this._micReadyCb = onReady || this._micReadyCb;
    var nav = window.navigator;
    /* getUserMedia is a SECURE-CONTEXT API: on plain http (except
     * localhost) browsers hide navigator.mediaDevices entirely, which is
     * an origin problem, not a browser-capability problem. */
    var isSecure = (location.protocol === 'https:') ||
                   (location.hostname === 'localhost') ||
                   (location.hostname === '127.0.0.1');
    var modern = nav.mediaDevices && typeof nav.mediaDevices.getUserMedia === 'function';
    var legacy = nav.getUserMedia || nav.webkitGetUserMedia || nav.mozGetUserMedia;
    if (!modern && !legacy) {
      this._micFailed = true;
      if (this.bus) {
        this.bus.emit('assistant.error', {
          message: isSecure
            ? 'Microphone capture not supported by this browser'
            : 'Microphone blocked on insecure origin — open the avatar via https:// (browsers hide mic APIs on plain http)'
        });
      }
      return false;
    }
    this._micRequested = true;
    try {
      if (modern) {
        /* modern browsers (Chrome 53+): promise-based API */
        nav.mediaDevices.getUserMedia({ audio: true, video: false })
          .then(onGumOk, onGumFail);
      } else {
        legacy.call(nav, { audio: true, video: false }, onGumOk, onGumFail);
      }
    } catch (e) {
      onGumFail(e);
    }
    return this._micAvailable;

    function onGumOk(stream) {
      self._stream = stream;
      self._simMic = false;
      self._micAvailable = true;
      try {
        if (self.ensureCtx()) {
          var src = self._ctx.createMediaStreamSource(stream);
          self._analyser = self._ctx.createAnalyser();
          self._analyser.fftSize = 512;
          self._analyser.smoothingTimeConstant = 0.55;
          self._micData = new Uint8Array(self._analyser.fftSize);
          src.connect(self._analyser);   // never connect to destination (no echo)
        } else {
          /* no WebAudio: keep stream alive, simulate level from "activity" */
          self._analyser = null;
        }
      } catch (e2) {
        self._analyser = null;
      }
      if (self.bus) {
        self.bus.emit('assistant.audio_started', { source: 'mic', real: true });
      }
      if (self._micReadyCb) {
        var cb = self._micReadyCb;
        self._micReadyCb = null;
        try { cb(); } catch (eC) {}
      }
    }

    function onGumFail(err) {
      self._micFailed = true;
      self._micRequested = false;
      self._simMic = true;
      if (self.bus) {
        self.bus.emit('assistant.error', {
          message: 'Microphone unavailable (' + ((err && err.name) || 'denied') + ') — using simulated input'
        });
      }
    }
  };

  AudioService.prototype.micAvailable = function () { return this._micAvailable; };
  AudioService.prototype.micFailed = function () { return this._micFailed; };
  AudioService.prototype.isSimulated = function () {
    return !this._micAvailable || this._devMicSim;
  };

  /* Mute control: real mute when possible, else zero the simulation. */
  AudioService.prototype.setMuted = function (muted) {
    this._muted = muted;
    if (this._stream && this._stream.getAudioTracks) {
      var tracks = this._stream.getAudioTracks();
      for (var i = 0; i < tracks.length; i++) {
        try { tracks[i].enabled = !muted; } catch (e) { /* older webkit */ }
      }
    }
    if (this._analyser && muted) {
      /* flush residual energy */
      this._micData && this._analyser.getByteTimeDomainData(this._micData);
    }
  };

  AudioService.prototype.isMuted = function () { return !!this._muted; };

  /* ---------------- audible speech synth (no backend needed) ---------------- */

  /* Shared lazy AudioContext. Must be created from a user gesture on
   * mobile browsers; every entry point is a click/PTT press in practice. */
  AudioService.prototype.ensureCtx = function () {
    if (this._ctx) { return this._ctx; }
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) { return null; }
      this._ctx = new AC();
    } catch (e) {
      this._ctx = null;
    }
    if (this._ctx && this._ctx.state === 'suspended' && this._ctx.resume) {
      try { this._ctx.resume(); } catch (e2) {}
    }
    return this._ctx;
  };

  /* A small vocal synth: sawtooth oscillator through two wandering
   * band-pass "formant" filters plus a breath-noise layer. Gain follows
   * the exact syllable envelope the visual waveform uses, so mouth and
   * light stay in sync. Deliberately robotic — it fits the aesthetic and
   * signals "simulated speech", not fake humanity. */
  AudioService.prototype._startSpeechSynth = function () {
    if (!this._speechSound || this._synth) { return; }
    try {
      var ctx = this.ensureCtx();
      if (!ctx) { return; }
      var out = ctx.createGain();
      out.gain.value = 0;
      out.connect(ctx.destination);

      var osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.value = 130;

      var f1 = ctx.createBiquadFilter();
      f1.type = 'bandpass'; f1.frequency.value = 680; f1.Q.value = 6;
      var f2 = ctx.createBiquadFilter();
      f2.type = 'bandpass'; f2.frequency.value = 1240; f2.Q.value = 8;
      var mix = ctx.createGain();
      mix.gain.value = 0.5;

      osc.connect(f1); f1.connect(mix);
      osc.connect(f2); f2.connect(mix);
      mix.connect(out);

      var noise = null, nf = null, ng = null;
      if (ctx.createBufferSource && ctx.createBuffer) {
        noise = ctx.createBufferSource();
        noise.buffer = whiteNoiseBuffer(ctx, 1.0);
        noise.loop = true;
        nf = ctx.createBiquadFilter();
        nf.type = 'bandpass'; nf.frequency.value = 2400; nf.Q.value = 0.8;
        ng = ctx.createGain(); ng.gain.value = 0.08;
        noise.connect(nf); nf.connect(ng); ng.connect(out);
      }

      osc.start(0);
      if (noise) { try { noise.start(0); } catch (eN) {} }

      this._synth = { out: out, osc: osc, f1: f1, f2: f2, mix: mix, noise: noise, ng: ng };
    } catch (e) {
      this._synth = null;   // synth is strictly optional
    }
  };

  AudioService.prototype._modSynth = function (speechRaw, clock) {
    var s = this._synth;
    try {
      s.out.gain.value = 0.16 * speechRaw;
      s.osc.frequency.value = 105 + 65 * u.noise(clock * 2.1);
      s.f1.frequency.value = 480 + 460 * u.noise(clock * 3.3 + 9);
      s.f2.frequency.value = 950 + 950 * u.noise(clock * 4.1 + 4);
      s.mix.gain.value = 0.4 + 0.25 * u.noise(clock * 1.7 + 31);
      if (s.ng) { s.ng.gain.value = 0.03 + 0.09 * u.noise(clock * 5.7 + 21); }
    } catch (e) { /* param writes can fail on suspended contexts */ }
  };

  AudioService.prototype._stopSpeechSynth = function () {
    var s = this._synth;
    if (!s) { return; }
    this._synth = null;
    try {
      if (s.out && s.out.gain) { s.out.gain.value = 0; }
      if (s.osc) { s.osc.stop(0); }
      if (s.noise) { s.noise.stop(0); }
    } catch (e) { /* already stopped / suspended */ }
    try {
      if (s.osc && s.osc.disconnect) { s.osc.disconnect(); }
      if (s.noise && s.noise.disconnect) { s.noise.disconnect(); }
      if (s.out && s.out.disconnect) { s.out.disconnect(); }
    } catch (e2) {}
  };

  /* Dev panel toggle + future config hook. */
  AudioService.prototype.setSpeechSound = function (on) {
    this._speechSound = !!on;
    if (!on) { this._stopSpeechSynth(); }
  };
  AudioService.prototype.isSpeechSound = function () { return !!this._speechSound; };

  /* 1-second mono white noise buffer, built once per context. */
  var _noiseBuf = null, _noiseBufCtx = null;
  function whiteNoiseBuffer(ctx, seconds) {
    if (_noiseBuf && _noiseBufCtx === ctx) { return _noiseBuf; }
    var len = Math.max(1, Math.floor(ctx.sampleRate * seconds));
    var buf = ctx.createBuffer(1, len, ctx.sampleRate);
    var data = buf.getChannelData(0);
    for (var i = 0; i < len; i++) { data[i] = Math.random() * 2 - 1; }
    _noiseBuf = buf;
    _noiseBufCtx = ctx;
    return buf;
  }

  /* Dev panel hooks */
  AudioService.prototype.setDevMicSim = function (on) { this._devMicSim = on; };
  AudioService.prototype.setDevMicLevel = function (v) { this._devMicSimLevel = u.clamp(v, 0, 1); };

  /* Push-to-talk hold: while held (and no real mic), the simulated mic
   * produces an active speech-like level so LISTENING looks alive. */
  AudioService.prototype.setPushHold = function (on) {
    this._pttHold = on;
    if (on) { this._pttSeed = Math.random() * 100; }
  };

  /* ---------------- recording (v0.2 voice turns) ---------------- */

  /* Start capturing a voice clip from the active mic stream.
   * Prefers MediaRecorder (webm/opus); falls back to raw PCM capture
   * encoded as WAV for old Chromium (Fire OS 5 Silk) — both upload fine.
   * Returns true if capture started. */
  AudioService.prototype.startRecording = function () {
    if (this._recording) { return true; }
    if (!this._stream) { return false; }
    var self = this;
    this._recBlob = null;
    this._recMime = null;

    if (typeof window.MediaRecorder !== 'undefined') {
      try {
        var mr = null;
        var mimes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
        for (var i = 0; i < mimes.length && !mr; i++) {
          try {
            if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(mimes[i])) {
              mr = new MediaRecorder(this._stream, { mimeType: mimes[i] });
            }
          } catch (eM) { mr = null; }
        }
        if (!mr) { mr = new MediaRecorder(this._stream); }
        this._recorder = mr;
        this._recChunks = [];
        mr.ondataavailable = function (e) {
          if (e.data && e.data.size) { self._recChunks.push(e.data); }
        };
        mr.onerror = function () { self._recording = false; };
        mr.start(250);                        // 250ms timeslices
        this._recording = true;
        return true;
      } catch (e2) {
        this._recorder = null;                // fall through to WAV path
      }
    }

    /* WAV fallback: ScriptProcessor taps the raw stream. */
    try {
      var ctx = this.ensureCtx();
      if (!ctx) { return false; }
      var src = ctx.createMediaStreamSource(this._stream);
      var proc = ctx.createScriptProcessor(4096, 1, 1);
      var silent = ctx.createGain();
      silent.gain.value = 0;                  // no echo, but keeps node alive
      this._recBuffers = [];
      this._recRate = ctx.sampleRate;
      proc.onaudioprocess = function (e) {
        if (!self._recording) { return; }
        self._recBuffers.push(new Float32Array(e.inputBuffer.getChannelData(0)));
      };
      src.connect(proc);
      proc.connect(silent);
      silent.connect(ctx.destination);
      this._recNodes = { src: src, proc: proc, silent: silent };
      this._recording = true;
      return true;
    } catch (e3) {
      this._recording = false;
      return false;
    }
  };

  /* Stop capture; delivers (blob, mimeType) to cb when ready. */
  AudioService.prototype.stopRecording = function (cb) {
    var self = this;
    if (!this._recording) {
      if (cb) { cb(null, null); }
      return;
    }
    this._recording = false;

    if (this._recorder) {
      var mr = this._recorder;
      this._recorder = null;
      mr.onstop = function () {
        var type = (mr.mimeType || 'audio/webm').split(';')[0];
        var blob = new Blob(self._recChunks || [], { type: type });
        self._recChunks = null;
        if (cb) { cb(blob.size ? blob : null, blob.size ? type : null); }
      };
      try { mr.stop(); } catch (e) {
        if (cb) { cb(null, null); }
      }
      return;
    }

    /* WAV path */
    var nodes = this._recNodes;
    this._recNodes = null;
    if (nodes) {
      try {
        nodes.proc.disconnect();
        nodes.src.disconnect();
        nodes.silent.disconnect();
      } catch (e2) {}
    }
    var buffers = this._recBuffers || [];
    this._recBuffers = null;
    var blob = encodeWav(buffers, this._recRate || 16000);
    if (cb) { cb(blob, blob ? 'audio/wav' : null); }
  };

  AudioService.prototype.isRecording = function () { return !!this._recording; };

  /* 16-bit mono PCM WAV encoder (fallback path only; small allocations
   * acceptable here — recording is not the 60fps loop). */
  function encodeWav(buffers, sampleRate) {
    var len = 0;
    for (var i = 0; i < buffers.length; i++) { len += buffers[i].length; }
    if (!len) { return null; }
    var buf = new ArrayBuffer(44 + len * 2);
    var v = new DataView(buf);
    function str(off, s) {
      for (var j = 0; j < s.length; j++) { v.setUint8(off + j, s.charCodeAt(j)); }
    }
    str(0, 'RIFF');
    v.setUint32(4, 36 + len * 2, true);
    str(8, 'WAVE');
    str(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    str(36, 'data');
    v.setUint32(40, len * 2, true);
    var off = 44;
    for (var b = 0; b < buffers.length; b++) {
      var ch = buffers[b];
      for (var k = 0; k < ch.length; k++) {
        var s = Math.max(-1, Math.min(1, ch[k]));
        v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
        off += 2;
      }
    }
    return new Blob([buf], { type: 'audio/wav' });
  }

  /* ---------------- speech playback ---------------- */

  /* Call from a user gesture (PTT press): resumes the WebAudio context and
   * primes the <audio> element so later programmatic playback is allowed
   * on mobile autoplay policies (Silk/Chrome). */
  AudioService.prototype.unlockAudio = function () {
    try {
      var ctx = this.ensureCtx();
      if (ctx && ctx.state === 'suspended' && ctx.resume) {
        ctx.resume();
      }
      if (ctx && !this._unlocked) {
        var src = ctx.createBufferSource();
        src.buffer = whiteNoiseBuffer(ctx, 0.005);
        var g = ctx.createGain();
        g.gain.value = 0.0001;                 // effectively silent
        src.connect(g); g.connect(ctx.destination);
        if (src.start) { src.start(0); }
      }
      var a = this._audioEl || (this._audioEl = new Audio());
      a.muted = true;
      if (a.play) {
        var p = a.play();
        if (p && typeof p.then === 'function') {
          p.then(function () {}, function () {});
        }
      }
      var self = this;
      setTimeout(function () {
        try { a.pause(); a.muted = false; } catch (e) {}
      }, 150);
      this._unlocked = true;
    } catch (e) { /* unlock is best-effort */ }
  };

  /* Autoplay rejection: tell the user and replay on the next tap.
   * Guarded by a playback sequence number so a stale pending answer can
   * never hijack a newer turn's tap. */
  AudioService.prototype._handlePlayBlock = function (url, onEnded, intermediate, onFailed) {
    var self = this;
    var seq = this._playSeq;
    this._pendingUrl = url;
    this._pendingEnded = onEnded || null;
    if (this.bus) {
      this.bus.emit('assistant.error', { message: 'Tap the screen once to hear the answer' });
    }
    var retry = function () {
      document.removeEventListener('touchstart', retry);
      document.removeEventListener('mousedown', retry);
      /* only replay if no newer playback started since */
      if (self._pendingUrl && self._playSeq === seq) {
        var u = self._pendingUrl;
        var cb = self._pendingEnded;
        self._pendingUrl = null;
        self._pendingEnded = null;
        self.playSpeech(u, cb, intermediate, onFailed);
      }
    };
    document.addEventListener('touchstart', retry);
    document.addEventListener('mousedown', retry);
  };

  AudioService.prototype.playSpeech = function (url, onEnded, intermediate, onFailed) {
    var self = this;
    this._playSeq = (this._playSeq || 0) + 1;
    /* a newer play cancels any stale tap-retry */
    this._pendingUrl = null;
    this._pendingEnded = null;
    this._speaking = true;
    this._speechSourceIsReal = false;
    if (this.bus) { this.bus.emit('assistant.audio_started', { source: 'speech', real: false }); }
    if (url) {
      try {
        var a = this._audioEl || (this._audioEl = new Audio());
        var seq = this._playSeq;
        a.pause();
        a.onended = null;
        a.onerror = null;
        a.src = url;
        a.onended = function () {
          console.log('[AUDIO] ended', {
            url: url,
            seq: seq,
            currentSeq: self._playSeq,
            duration: a.duration,
            currentTime: a.currentTime
          });

  if (seq !== self._playSeq) { return; }
  self.stopSpeech(!intermediate);
  if (onEnded) { onEnded(); }
};
        a.onerror = function () {
          if (seq !== self._playSeq) { return; }
          if (self.bus) {
            self.bus.emit('assistant.error', { message: 'Speech audio failed to load (check gateway logs)' });
          }
          self.stopSpeech(true);
          if (onFailed) { onFailed(); }
          else if (onEnded) { onEnded(); }
        };
        var p = a.play();
        if (p && typeof p.then === 'function') {
          p.then(function () {
            /* NOTE: deliberately NOT routing the element through WebAudio
             * (createMediaElementSource) for amplitude analysis. Once an
             * element is routed, its sound flows only through the graph —
             * if the AudioContext is suspended (mobile autoplay policies,
             * e.g. Silk), playback advances silently with NO sound. Direct
             * element output is bulletproof; visuals use the envelope. */
          }, function (err) {
            if (seq !== self._playSeq) { return; }
            /* Only retry on gesture-related rejection; report other failures. */
            if (err && err.name === 'NotAllowedError') {
              self._handlePlayBlock(url, onEnded, intermediate, onFailed);
            } else if (self.bus) {
              self.bus.emit('assistant.error', { message: 'Audio playback failed: ' + ((err && err.message) || 'unknown error') });
              self.stopSpeech(true);
              if (onFailed) { onFailed(); }
              else if (onEnded) { onEnded(); }
            }
          });
        }
      } catch (e) {
        if (this.bus) { this.bus.emit('assistant.error', { message: 'Audio element error: ' + e.message }); }
        this.stopSpeech(true);
        if (onFailed) { onFailed(); }
      }
    }
  };


  /* Progressive WAV playback with adaptive startup buffering.
   * URLs are announced only after TTS has generated each WAV. This buffers
   * availability, not media bytes; the existing HTMLAudioElement handles fetch.
   * Older Fire/Silk-compatible ES5 syntax intentionally used throughout. */
  AudioService.prototype.beginSegmentQueue = function (turnId, onComplete) {
    if (this._segmentQueue && this._segmentQueue.id === turnId) { return; }
    this.cancelSegmentQueue();
    var penalty = this._segmentUnderrunPenalty || 0;
    this._segmentQueue = {
      id: turnId, items: {}, next: 0, total: null,
      playing: false, onComplete: onComplete, failed: false,
      started: false, waitTimer: null, waitingSince: 0,
      underruns: 0, initialWaitMs: Math.min(8000, 3000 + penalty * 2000)
    };
    console.log('[AUDIO] BEGIN QUEUE', turnId,
                'startup_wait_ms=', this._segmentQueue.initialWaitMs);
  };

  AudioService.prototype.cancelSegmentQueue = function () {
    var q = this._segmentQueue;
    if (q && q.waitTimer) { clearTimeout(q.waitTimer); q.waitTimer = null; }
    if (q) { console.log('[AUDIO] QUEUE CANCELLED', q.id, 'next=', q.next); }
    this._segmentQueue = null;
    this._playSeq = (this._playSeq || 0) + 1;
    this.stopSpeech(false);
  };

  AudioService.prototype.addSpeechSegment = function (turnId, index, url) {
    var q = this._segmentQueue;
    index = Number(index);
    if (!q || q.id !== turnId || !isFinite(index) || index < 0 ||
        Math.floor(index) !== index || index < q.next ||
        Object.prototype.hasOwnProperty.call(q.items, index) || !url) { return; }
    q.items[index] = url;
    console.log('[AUDIO] SEGMENT READY', turnId, index);
    this._pumpSegmentQueue();
  };

  AudioService.prototype.finishSegmentQueue = function (turnId, total) {
    var q = this._segmentQueue;
    total = Number(total);
    if (!q || q.id !== turnId || !isFinite(total) || total < 0 ||
        Math.floor(total) !== total) { return; }
    q.total = total;
    this._pumpSegmentQueue();
  };

  AudioService.prototype._pumpSegmentQueue = function () {
    var q = this._segmentQueue, self = this;
    if (!q || q.playing) { return; }
    if (q.total !== null && q.next >= q.total) {
      if (q.waitTimer) { clearTimeout(q.waitTimer); q.waitTimer = null; }
      this._segmentQueue = null;
      this._segmentUnderrunPenalty = q.underruns ?
        Math.min(3, (this._segmentUnderrunPenalty || 0) + 1) :
        Math.max(0, (this._segmentUnderrunPenalty || 0) - 1);
      console.log('[AUDIO] QUEUE COMPLETE', q.id,
                  'underruns=', q.underruns,
                  'next_penalty=', this._segmentUnderrunPenalty);
      this.stopSpeech(true);
      if (q.onComplete) { q.onComplete(); }
      return;
    }

    var hasNext = Object.prototype.hasOwnProperty.call(q.items, q.next);
    if (!hasNext) {
      if (q.started && !q.waitingSince) {
        q.waitingSince = Date.now();
        q.underruns++;
        console.warn('[AUDIO] UNDERRUN', q.id, 'waiting_for=', q.next);
      }
      return;
    }
    if (q.waitingSince) {
      console.log('[AUDIO] UNDERRUN RECOVERED', q.id,
                  'wait_ms=', Date.now() - q.waitingSince);
      q.waitingSince = 0;
    }

    if (!q.started) {
      /* With unknown total, a first segment may be the only segment.
       * Give a second segment a bounded chance to arrive; HTTP completion
       * with total=1 bypasses this wait immediately. */
      var secondReady = Object.prototype.hasOwnProperty.call(q.items, 1);
      if (!secondReady && q.total !== 1) {
        if (!q.waitTimer) {
          q.waitTimer = setTimeout(function () {
            if (self._segmentQueue !== q) { return; }
            q.waitTimer = null;
            q.started = true;
            console.log('[AUDIO] STARTUP BUFFER EXPIRED', q.id);
            self._pumpSegmentQueue();
          }, q.initialWaitMs);
        }
        return;
      }
      q.started = true;
      if (q.waitTimer) { clearTimeout(q.waitTimer); q.waitTimer = null; }
      console.log('[AUDIO] START PLAYBACK', q.id,
                  'second_ready=', secondReady);
    }

    var index = q.next;
    var url = q.items[index];
    delete q.items[index];
    q.next++;
    q.playing = true;
    console.log('[AUDIO] PLAY SEGMENT', q.id, index);
    /* Suppress per-clip finished events; only the final clip ends the turn. */
    this.playSpeech(url, function () {
      if (self._segmentQueue !== q) { return; }
      q.playing = false;
      self._pumpSegmentQueue();
    }, true, function () {
      if (self._segmentQueue !== q) { return; }
      self.cancelSegmentQueue();
      if (self.bus) {
        self.bus.emit('assistant.error', {
          message: 'Progressive speech stopped: segment ' + index + ' failed'
        });
      }
    });
  };

  AudioService.prototype.stopSpeech = function (emitFinish) {
    this._speaking = false;
    this._simUntil = 0;
    this._stopSpeechSynth();
    if (this._ttsKA) { clearInterval(this._ttsKA); this._ttsKA = null; }
    if (typeof speechSynthesis !== 'undefined' && speechSynthesis.cancel) {
      try { speechSynthesis.cancel(); } catch (e) {}
    }
    this._utt = null;
    if (this._audioEl) {
      try { this._audioEl.pause(); } catch (e) {}
    }
    if (emitFinish && this.bus) {
      this.bus.emit('assistant.audio_finished', { source: 'speech' });
    }
  };

  /* ---------------- real speech (Web Speech API, system TTS) ---------------- */

  /* Voices we like, in order; falls back to any en-*, then the default. */
  var VOICE_PREFS = [
    'Google US English', 'Microsoft Aria', 'Microsoft Zira', 'Microsoft Michelle',
    'Samantha', 'Google UK English Female', 'Karen', 'Microsoft David', 'Daniel'
  ];

  function pickVoice(synth) {
    var vs = synth.getVoices ? synth.getVoices() : [];
    if (!vs.length) { return null; }
    for (var p = 0; p < VOICE_PREFS.length; p++) {
      for (var i = 0; i < vs.length; i++) {
        if (vs[i].name === VOICE_PREFS[p]) { return vs[i]; }
      }
    }
    for (var j = 0; j < vs.length; j++) {
      if (/^en([-_]|$)/i.test(vs[j].lang || '')) { return vs[j]; }
    }
    return null;
  }

  /* Speak real text. Uses the system TTS voice (actual words, zero
   * backend); the visual envelope is driven by word-boundary events.
   * Falls back to the murmur synth when TTS is unavailable, blocked by
   * the gesture policy, or errors. */
  AudioService.prototype.speak = function (text) {
    var self = this;
    this.stopSpeech(false);
    this._speaking = true;
    this._speechSourceIsReal = false;
    this._ttsStarted = false;
    this._speechBurst = 0;
    this._speechGap = 0;
    this._speechBurstTimer = 0;
    this._simUntil = 0;

    var done = false;
    var timers = [];
    this._ttsTimers = timers;

    function finish(natural) {
      if (done) { return; }
      done = true;
      for (var i = 0; i < timers.length; i++) { clearTimeout(timers[i]); }
      if (self._ttsKA) { clearInterval(self._ttsKA); self._ttsKA = null; }
      self._speechMode = 'sim';
      self.stopSpeech(!!natural);
    }

    function fallbackToMurmur() {
      if (done) { return; }
      self._speechMode = 'sim';
      var words = String(text || '').split(/\s+/).length;
      var dur = Math.max(2, Math.min(12, words * 0.38 + 1.2));
      self._simUntil = u.now() + dur * 1000;
      self._startSpeechSynth();
    }

    var synth = window.speechSynthesis;
    var UT = window.SpeechSynthesisUtterance;
    if (this._speechSound && synth && UT) {
      try {
        var utt = new UT(String(text || ''));
        utt.rate = 1.03;
        utt.pitch = 0.88;
        utt.volume = 1.0;
        var v = pickVoice(synth);
        if (v) { utt.voice = v; this._voice = v.name; }
        utt.onstart = function () {
          self._ttsStarted = true;
          self._speechMode = 'tts';
          self._speechBurst = 0.85;
        };
        utt.onboundary = function () {
          self._speechMode = 'tts';
          self._speechBurst = u.randRange(0.45, 1.0);
        };
        utt.onend = function () { finish(true); };
        utt.onerror = function () { fallbackToMurmur(); };
        this._utt = utt;
        synth.speak(utt);

        /* watchdog: gesture-blocked TTS never fires onstart */
        timers.push(setTimeout(function () {
          if (!done && !self._ttsStarted) {
            try { synth.cancel(); } catch (e) {}
            fallbackToMurmur();
          }
        }, 1700));

        /* Chrome pauses long utterances around 15 s; nudge it alive */
        this._ttsKA = setInterval(function () {
          if (done) { clearInterval(self._ttsKA); self._ttsKA = null; return; }
          try { synth.resume(); } catch (e2) {}
        }, 9000);

        if (this.bus) {
          this.bus.emit('assistant.audio_started', { source: 'speech', real: true, tts: true });
        }
        return;
      } catch (e) {
        /* fall through to murmur */
      }
    }
    fallbackToMurmur();
    if (this.bus && !done) {
      this.bus.emit('assistant.audio_started', { source: 'speech', real: false });
    }
  };

  AudioService.prototype.isSpeaking = function () {
    if (this._speaking && this._simUntil && u.now() > this._simUntil) {
      this.stopSpeech(true);
    }
    return this._speaking;
  };

  return {
    AudioService: AudioService
  };
})(LAC.util);
